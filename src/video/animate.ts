import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { paths, video } from "../config.js";
import { ensureDir, exists } from "../util/fs.js";
import { logger } from "../util/log.js";
import { runPythonWorker } from "../util/python.js";
import { withLock } from "../util/lock.js";
import { ffmpeg } from "./ffmpeg.js";
import { probe } from "./probe.js";

const log = logger("animate");

/** Fresh workers to try when one dies, e.g. on a CUDA out-of-memory. */
const WORKER_ATTEMPTS = 3;

export type MotionMode = "auto" | "ai" | "kenburns";
export type AnimateModel = "wan" | "ltx";

export interface MotionConfig {
  mode: MotionMode;
  model: AnimateModel;
  steps: number;
}

/** From the environment, so the same project runs on both machines unchanged. */
export function motionConfig(env: NodeJS.ProcessEnv = process.env): MotionConfig {
  const mode = (env.MOTION ?? "auto") as MotionMode;
  const model = (env.ANIMATE_MODEL ?? "wan") as AnimateModel;
  const steps = Number(env.ANIMATE_STEPS ?? (model === "ltx" ? 40 : 30));
  if (!["auto", "ai", "kenburns"].includes(mode)) throw new Error(`MOTION must be auto, ai or kenburns`);
  if (!["wan", "ltx"].includes(model)) throw new Error(`ANIMATE_MODEL must be wan or ltx`);
  return { mode, model, steps: Number.isFinite(steps) && steps > 0 ? steps : 30 };
}

export interface GpuProbe {
  cuda: boolean;
  gpu: string | null;
  vramGb: number;
  reason?: string | null;
}

let probed: GpuProbe | null = null;

/** Whether this machine can animate. Cached: the probe imports torch. */
export async function gpuStatus(): Promise<GpuProbe> {
  if (probed) return probed;
  try {
    probed = await runPythonWorker<GpuProbe>("animate.py", { probe: true }, { timeoutMs: 120_000 });
  } catch (err) {
    probed = { cuda: false, gpu: null, vramGb: 0, reason: err instanceof Error ? err.message : String(err) };
  }
  return probed;
}

/**
 * Asks for motion that suits a painting without changing what it shows. Large
 * motion is where these models invent extra limbs and melt faces, and on a
 * devotional image that is far worse than too little movement.
 */
export function motionPrompt(brief: string, action?: string): string {
  const scene = brief.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "");
  if (!action) {
    // Unchanged wording: clips are cached by prompt text.
    return [
      scene,
      "the painting comes gently to life: slow cinematic camera push-in, softly flowing garments and hair, " +
        "flickering lamp light, drifting clouds and mist, subtle natural movement",
      "faces, figures and colours stay exactly as painted, steady and serene",
    ].join(". ");
  }
  return [
    scene,
    `${action.trim().replace(/[.\s]+$/, "")}, smooth and graceful movement; softly flowing garments and hair, ` +
      "flickering lamp light, drifting clouds and mist, slow cinematic camera",
    "faces, figures and colours stay exactly as painted, the same people throughout, steady and serene",
  ].join(". ");
}

export const NEGATIVE_PROMPT =
  "distorted face, morphing, melting, extra limbs, extra fingers, deformed hands, flicker, " +
  "text, letters, watermark, subtitles, blurry, low quality, nudity, violence, fast motion, camera shake, " +
  // Seen in the first runs: a real hand reached in to point at a museum photo
  // of a painting, and a silver object grew into an empty corner.
  "real human hand, person entering the frame, pointing finger, museum visitor, picture frame, " +
  "new objects appearing";

export interface AnimateJob {
  sceneIndex: number;
  imageFile: string;
  brief: string;
  /** What the figures do in this chunk, acting out the narration. */
  action?: string;
  seconds: number;
}

/**
 * Generate an AI clip per scene, batched in one model load. Returns the raw
 * clip for each scene that succeeded; scenes missing from the map keep the
 * Ken Burns treatment, so a failure never loses the video.
 *
 * Cached by image content, prompt, model, steps and length: re-running a later
 * stage never re-animates.
 */
export async function animateScenes(jobs: AnimateJob[], cfg: MotionConfig): Promise<Map<number, string>> {
  const dir = join(paths.cache, "animate");
  await ensureDir(dir);

  const planned = await Promise.all(
    jobs.map(async (j) => {
      const prompt = motionPrompt(j.brief, j.action);
      const imageHash = createHash("sha1").update(await readFile(j.imageFile)).digest("hex");
      const key = createHash("sha1")
        .update([imageHash, prompt, cfg.model, cfg.steps, j.seconds.toFixed(1)].join("|"))
        .digest("hex")
        .slice(0, 16);
      return { ...j, prompt, key, out: join(dir, `${key}.mp4`) };
    }),
  );

  const missing: typeof planned = [];
  for (const p of planned) if (!(await exists(p.out))) missing.push(p);

  if (missing.length) {
    log.info(`animating ${missing.length} scene(s) with ${cfg.model} on the GPU (${cfg.steps} steps)`);
    const started = Date.now();

    // Wan peaks at ~15.9 GB on a 16 GB card, so a CUDA out-of-memory can kill
    // the worker part-way. Every finished clip is already on disk; a fresh
    // worker (clean GPU) picks up only what is still missing.
    for (let attempt = 1; attempt <= WORKER_ATTEMPTS; attempt++) {
      const todo: typeof missing = [];
      for (const p of missing) if (!(await exists(p.out))) todo.push(p);
      if (!todo.length) break;
      try {
        const result = await withGpu(() =>
          runPythonWorker<{ failed: Array<{ out: string; error: string }> }>("animate.py", {
            model: cfg.model,
            steps: cfg.steps,
            width: 480,
            height: 832,
            jobs: todo.map((p) => ({
              image: p.imageFile,
              prompt: p.prompt,
              negative: NEGATIVE_PROMPT,
              seconds: p.seconds,
              seed: parseInt(p.key.slice(0, 8), 16) % 2_000_000_000,
              out: p.out,
            })),
          }),
        );
        for (const f of result.failed) log.warn(`clip failed: ${f.error.slice(0, 160)}`);
        if (!result.failed.some((f) => /out of memory|CUDA/i.test(f.error))) break;
      } catch (err) {
        log.warn(
          `animation worker stopped (attempt ${attempt}/${WORKER_ATTEMPTS}): ` +
            `${(err instanceof Error ? err.message : String(err)).split(String.fromCharCode(10))[0]!.slice(0, 160)}`,
        );
      }
    }
    log.info(`animation took ${((Date.now() - started) / 60000).toFixed(1)} min`);
  }

  const done = new Map<number, string>();
  for (const p of planned) if (await exists(p.out)) done.set(p.sceneIndex, p.out);
  return done;
}

/**
 * Fit a generated clip to the scene exactly: full frame, project frame rate,
 * and precisely the frame count the timeline expects.
 *
 * A clip that comes out short is slowed down a little (up to 1.5x, which reads
 * as calm rather than slow-motion) and then holds its last frame; one that is
 * long is trimmed. The timeline never moves, so captions and voice stay synced.
 */
export async function fitAnimatedClip(raw: string, outFile: string, durationSeconds: number): Promise<{ frames: number }> {
  const frames = Math.max(2, Math.round(durationSeconds * video.fps));
  const info = await probe(raw);
  const rawSeconds = info.durationSeconds || durationSeconds;
  const stretch = Math.min(1.5, Math.max(1, durationSeconds / rawSeconds));

  await ffmpeg(
    [
      "-i", raw,
      "-vf",
      fitFilter(stretch, durationSeconds),
      "-frames:v", String(frames),
      "-r", String(video.fps),
      "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-an",
      outFile,
    ],
    { label: "fit-animated-clip" },
  );
  return { frames };
}

export function fitFilter(stretch: number, durationSeconds: number): string {
  return [
    `setpts=${stretch.toFixed(4)}*PTS`,
    `fps=${video.fps}`,
    `scale=${video.width}:${video.height}:force_original_aspect_ratio=increase:flags=lanczos`,
    `crop=${video.width}:${video.height}`,
    "setsar=1",
    // Hold the last frame for whatever the stretch could not cover.
    `tpad=stop_mode=clone:stop_duration=${Math.ceil(durationSeconds + 1)}`,
    "format=yuv420p",
  ].join(",");
}

/**
 * Run a GPU model holding the machine-wide GPU lock. A second job waits rather
 * than loading another model beside the first: together they overflow 16 GB,
 * Windows spills into system RAM, and both crawl (seen: 45 min, zero clips).
 */
export function withGpu<T>(fn: () => Promise<T>): Promise<T> {
  return withLock(join(paths.cache, "gpu.lock"), fn, (pid) =>
    log.info(`GPU busy with process ${pid}; waiting for it to finish`),
  );
}
