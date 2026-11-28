import { join, dirname } from "node:path";
import { paths } from "../../config.js";
import { ensureDir, exists } from "../../util/fs.js";
import { shortId } from "../../util/hash.js";
import { logger } from "../../util/log.js";
import { runPythonWorker } from "../../util/python.js";
import { ffmpeg } from "../../video/ffmpeg.js";
import type { MediaCandidate } from "../../types.js";
import type { MediaProvider, MediaSearchRequest } from "./types.js";

const log = logger("media:gpu");

export const GPU_IMAGE_MODEL = "black-forest-labs/FLUX.1-schnell";
const MODEL_CARD = `https://huggingface.co/${GPU_IMAGE_MODEL}`;

/** 9:16-ish and a multiple of 16, which FLUX requires. */
const GEN_WIDTH = 768;
const GEN_HEIGHT = 1344;

/**
 * Two seeds per chunk. The safety screen rejects a frame outright, and with
 * only one candidate a single bad frame would fail the whole run.
 */
const TAKES = 2;

/**
 * Placed before the chunk's own description. FLUX reads up to 256 tokens, so
 * unlike the small CPU model there is room for both style and a full scene.
 */
const STYLE_PREFIX: Record<string, string> = {
  devotional:
    "Traditional Indian devotional painting in the style of Raja Ravi Varma, " +
    "rich saturated colours, gold ornamentation, soft divine glow, cinematic vertical composition",
  cinematic: "Cinematic film still, dramatic natural lighting, highly detailed, vertical composition",
};

const SUFFIX = "sharp focus, no text, no letters, no watermark, no signature";

export const GPU_LICENCE = "Own work (generated locally, FLUX.1-schnell, Apache-2.0)";

interface Pending {
  prompt: string;
  seed: number;
  raw: string;
}

/**
 * Paints every script chunk to order on this machine's NVIDIA GPU, so each
 * picture shows what is being said at that moment rather than the nearest
 * painting in the library.
 *
 * Frames are cached by prompt and seed: re-running a stage never repaints.
 */
export function gpuGenMedia(opts: { style?: string } = {}): MediaProvider {
  const style = opts.style ?? "devotional";
  const pending = new Map<string, Pending>();

  async function generate(items: Pending[]): Promise<void> {
    const todo: Pending[] = [];
    for (const item of items) if (!(await exists(item.raw))) todo.push(item);
    if (!todo.length) return;

    log.info(`painting ${todo.length} frame(s) on the GPU with FLUX.1-schnell`);
    await ensureDir(dirname(todo[0]!.raw));
    const started = Date.now();
    const result = await runPythonWorker<{ failed: Array<{ out: string; error: string }> }>(
      "gpu_gen.py",
      {
        model: GPU_IMAGE_MODEL,
        width: GEN_WIDTH,
        height: GEN_HEIGHT,
        steps: 4,
        images: todo.map((t) => ({ prompt: t.prompt, seed: t.seed, out: t.raw })),
      },
      // The first run downloads the model; later frames take seconds each.
      { timeoutMs: 3 * 60 * 60 * 1000 },
    );
    for (const f of result.failed) log.warn(`frame failed: ${f.error.slice(0, 160)}`);
    log.info(`painted ${todo.length - result.failed.length} frame(s) in ${((Date.now() - started) / 60000).toFixed(1)} min`);
  }

  return {
    name: "gpu",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const prompt = buildGpuPrompt(req.brief, style);
      const out: MediaCandidate[] = [];
      for (let take = 0; take < TAKES; take++) {
        // The variant goes into the key so two chunks with the same brief
        // still get different pictures.
        const key = shortId(`${prompt}#${req.variant ?? 0}#${take}`);
        const id = `gpu:${key}`;
        pending.set(id, {
          prompt,
          seed: parseInt(key.slice(0, 8), 16) % 2_000_000_000,
          raw: join(paths.cache, "gpu-generated", `${key}.png`),
        });
        out.push({
          id,
          url: `gpu-generated/${key}.png`,
          pageUrl: MODEL_CARD,
          title: req.brief.slice(0, 120),
          creator: "Generated locally (FLUX.1-schnell)",
          license: GPU_LICENCE,
          licenseUrl: MODEL_CARD,
          source: "generated",
          width: 1080,
          height: Math.round((1080 * GEN_HEIGHT) / GEN_WIDTH),
          score: 0.95 - take * 0.01,
          madeToOrder: true,
        });
      }
      return out;
    },

    async prepare(candidates: MediaCandidate[]): Promise<void> {
      await generate(candidates.map((c) => pending.get(c.id)).filter((p): p is Pending => !!p));
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      const item = pending.get(candidate.id);
      if (!item) throw new Error(`no prompt recorded for ${candidate.id}; search() first`);
      await generate([item]);
      if (!(await exists(item.raw))) throw new Error("the GPU did not produce this frame");

      await ensureDir(dirname(dest));
      await ffmpeg(
        ["-i", item.raw, "-vf", "scale=1080:-2:flags=lanczos", "-frames:v", "1", "-update", "1", dest],
        { label: "gpu-gen-scale" },
      );
    },
  };
}

export function buildGpuPrompt(brief: string, style: string): string {
  const clean = brief.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  return `${STYLE_PREFIX[style] ?? STYLE_PREFIX.devotional}. ${clean}. ${SUFFIX}`;
}
