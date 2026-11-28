import { join, dirname } from "node:path";
import { paths } from "../../config.js";
import { ensureDir, exists } from "../../util/fs.js";
import { shortId } from "../../util/hash.js";
import { logger } from "../../util/log.js";
import { runPythonWorker } from "../../util/python.js";
import { ffmpeg } from "../../video/ffmpeg.js";
import type { MediaCandidate } from "../../types.js";
import type { MediaProvider, MediaSearchRequest } from "./types.js";

const log = logger("media:local");

export const LOCAL_MODEL_DIR = join(paths.models, "lcm-dreamshaper-ov");
const MODEL_CARD = "https://huggingface.co/OpenVINO/LCM_Dreamshaper_v7-int8-ov";

/** Native size. Larger is far slower on CPU and the model was trained at 512. */
const GEN_WIDTH = 512;
const GEN_HEIGHT = 896;

/** Measured on an i7-8650U: about two minutes a frame. Used only for the ETA. */
const SECONDS_PER_FRAME = 120;

/**
 * Generation-specific style words, placed *before* the brief.
 *
 * The text encoder reads only the first 77 tokens. The full devotional style
 * suffix used for the web generator is longer than that on its own, so putting
 * it after the brief silently dropped the style; putting a long one first would
 * drop the brief. This is the short version that tested well.
 */
const STYLE_PREFIX: Record<string, string> = {
  devotional:
    "traditional Indian devotional oil painting in the style of Raja Ravi Varma",
  cinematic: "cinematic film still, dramatic lighting, highly detailed",
};

const STYLE_SUFFIX: Record<string, string> = {
  devotional: "rich saturated colours, gold ornamentation, soft divine glow, sharp focus, no text",
  cinematic: "sharp focus, no text",
};

export const GENERATED_LICENCE = "Own work (generated locally)";

export interface LocalGenOptions {
  style?: string;
}

interface Pending {
  prompt: string;
  seed: number;
  raw: string;
}

/**
 * Paints each scene on this machine with an open model (LCM Dreamshaper v7,
 * OpenVINO int8, CPU). Free, offline, and made from the scene's own brief, so
 * the picture shows what the line is about rather than the nearest archive
 * match.
 *
 * Slow (~2 min a frame), so frames are generated in one batch by prepare()
 * and cached by prompt: re-running a stage never repaints a finished frame.
 */
export function localGenMedia(opts: LocalGenOptions = {}): MediaProvider {
  const style = opts.style ?? "devotional";
  const pending = new Map<string, Pending>();

  async function generate(items: Pending[]): Promise<void> {
    const todo: Pending[] = [];
    for (const item of items) if (!(await exists(item.raw))) todo.push(item);
    if (!todo.length) return;

    if (!(await exists(join(LOCAL_MODEL_DIR, "model_index.json")))) {
      throw new Error(`local image model missing: ${LOCAL_MODEL_DIR}\nRun \`npm run setup\`.`);
    }

    const minutes = Math.ceil((todo.length * SECONDS_PER_FRAME) / 60);
    log.info(`painting ${todo.length} frame(s) on this computer, about ${minutes} min`);

    await ensureDir(dirname(todo[0]!.raw));
    const started = Date.now();
    await runPythonWorker("local_gen.py", {
      model: LOCAL_MODEL_DIR,
      device: "CPU",
      width: GEN_WIDTH,
      height: GEN_HEIGHT,
      steps: 6,
      guidance: 1.5,
      images: todo.map((t) => ({ prompt: t.prompt, seed: t.seed, out: t.raw })),
    });
    log.info(`painted ${todo.length} frame(s) in ${((Date.now() - started) / 60000).toFixed(1)} min`);
  }

  return {
    name: "local",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const prompt = buildLocalPrompt(req.brief, style);
      // Same brief on two scenes (one long line split in two) must still give
      // two different pictures, so the variant goes into the seed.
      const key = shortId(`${prompt}#${req.variant ?? 0}`);
      const id = `gen:${key}`;
      pending.set(id, {
        prompt,
        seed: parseInt(key.slice(0, 8), 16) % 2_000_000_000,
        raw: join(paths.cache, "generated", `${key}.png`),
      });

      return [
        {
          id,
          url: `generated/${key}.png`,
          pageUrl: MODEL_CARD,
          title: req.brief.slice(0, 120),
          creator: "Generated locally (LCM Dreamshaper v7, OpenVINO)",
          license: GENERATED_LICENCE,
          licenseUrl: MODEL_CARD,
          source: "generated",
          width: GEN_WIDTH * 2,
          height: GEN_HEIGHT * 2,
          score: 0.95,
          madeToOrder: true,
        },
      ];
    },

    async prepare(candidates: MediaCandidate[]): Promise<void> {
      const items = candidates.map((c) => pending.get(c.id)).filter((p): p is Pending => !!p);
      await generate(items);
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      const item = pending.get(candidate.id);
      if (!item) throw new Error(`no prompt recorded for ${candidate.id}; search() first`);
      await generate([item]);

      await ensureDir(dirname(dest));
      // 2x lanczos toward the 1080x1920 frame, with a light sharpen: the Ken
      // Burns move magnifies softness further.
      await ffmpeg(
        [
          "-i", item.raw,
          "-vf", `scale=${GEN_WIDTH * 2}:${GEN_HEIGHT * 2}:flags=lanczos,unsharp=3:3:0.4:3:3:0.0`,
          "-frames:v", "1", "-update", "1",
          dest,
        ],
        { label: "local-gen-upscale" },
      );
    },
  };
}

export function buildLocalPrompt(brief: string, style: string): string {
  const clean = brief.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  return [STYLE_PREFIX[style] ?? STYLE_PREFIX.devotional, clean, STYLE_SUFFIX[style] ?? STYLE_SUFFIX.devotional]
    .join(", ");
}
