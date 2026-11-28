import { spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { CONTENT_MODES, paths } from "../config.js";
import { makeRunId } from "../pipeline/runner.js";
import { STAGE_NAMES } from "../pipeline/stages/index.js";
import { exists } from "../util/fs.js";
import { gpuStatus } from "../video/animate.js";

/**
 * Pipeline jobs started from the dashboard.
 *
 * Each job is the ordinary CLI in a child process, so the dashboard can never
 * drift from what `npm run make` does. One at a time: voice, painting and
 * rendering each use the whole CPU, and two at once only makes both slower.
 */

export interface Job {
  id: string;
  runId: string;
  label: string;
  args: string[];
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  /** Current pipeline stage, parsed from the log. */
  stage?: string;
  log: string[];
}

const MAX_LOG_LINES = 2000;
const jobs: Job[] = [];

export function listJobs(): Omit<Job, "log">[] {
  return jobs.map(({ log: _log, ...rest }) => rest).reverse();
}

export function getJob(id: string): Job | undefined {
  return jobs.find((j) => j.id === id);
}

export function activeJob(): Job | undefined {
  return jobs.find((j) => j.status === "running");
}

export interface NewVideoRequest {
  topic: string;
  mode: string;
  language: string;
  seconds: number;
  facts: string[];
  tone?: string;
  media?: string;
}

const MEDIA = ["gpu", "hybrid", "library", "local", "pd", "ai"];

/** Validate and normalise a request from the browser. Throws a readable message. */
export function parseNewVideo(body: unknown): NewVideoRequest {
  const b = (body ?? {}) as Record<string, unknown>;
  const text = (v: unknown, max: number) => String(v ?? "").trim().slice(0, max);

  const topic = text(b.topic, 120);
  if (!topic) throw new Error("topic is required");

  const mode = text(b.mode, 20) || "story";
  if (!CONTENT_MODES.includes(mode as never)) throw new Error(`unknown mode "${mode}"`);

  const language = text(b.language, 5) || "hi";
  if (!["hi", "en"].includes(language)) throw new Error(`unknown language "${language}"`);

  const seconds = Math.round(Number(b.seconds ?? 45));
  if (!Number.isFinite(seconds) || seconds < 15 || seconds > 75) {
    throw new Error("length must be between 15 and 75 seconds");
  }

  const facts = (Array.isArray(b.facts) ? b.facts : String(b.facts ?? "").split("\n"))
    .map((f) => text(f, 400))
    .filter(Boolean)
    .slice(0, 12);

  const media = text(b.media, 10);
  if (media && !MEDIA.includes(media)) throw new Error(`unknown picture source "${media}"`);

  return { topic, mode, language, seconds, facts, tone: text(b.tone, 80) || undefined, media: media || undefined };
}

export function startNewVideo(req: NewVideoRequest): Job {
  const runId = makeRunId(req.topic);
  const args = [
    "--topic", req.topic,
    "--mode", req.mode,
    "--language", req.language,
    "--seconds", String(req.seconds),
    "--run", runId,
    ...req.facts.flatMap((f) => ["--fact", f]),
    ...(req.tone ? ["--tone", req.tone] : []),
    ...(req.media ? ["--media", req.media] : []),
  ];
  return startJob(runId, `New video: ${req.topic}`, args);
}

/** Re-run an existing video from one stage onward, keeping everything before it. */
export async function startRerun(runId: string, from: string): Promise<Job> {
  if (!STAGE_NAMES.includes(from as never)) throw new Error(`unknown stage "${from}"`);

  const dir = join(paths.runs, runId);
  const topicFile = join(dir, "01-topic.json");
  const manifestFile = join(dir, "manifest.json");
  if (!(await exists(topicFile)) || !(await exists(manifestFile))) {
    throw new Error("that run has no topic or manifest to re-run from");
  }

  const topic = JSON.parse(await readFile(topicFile, "utf8")) as { topic: string; mode?: string };
  const manifest = JSON.parse(await readFile(manifestFile, "utf8")) as {
    providers: { language: string; media: string; imageStyle: string };
  };

  const args = [
    "--topic", topic.topic,
    "--mode", topic.mode ?? "explainer",
    "--language", manifest.providers.language,
    "--media", manifest.providers.media,
    "--imageStyle", manifest.providers.imageStyle,
    "--run", runId,
    "--from", from,
  ];
  return startJob(runId, `Redo from ${from}: ${topic.topic}`, args);
}

function startJob(runId: string, label: string, cliArgs: string[]): Job {
  const running = activeJob();
  if (running) throw new Error(`"${running.label}" is still running; wait for it to finish`);

  const job: Job = {
    id: `job-${Date.now().toString(36)}`,
    runId,
    label,
    args: cliArgs,
    status: "running",
    startedAt: new Date().toISOString(),
    log: [],
  };
  jobs.push(job);

  // Arguments go as an array with no shell, so nothing typed in the browser
  // is ever interpreted as a command.
  const tsxCli = join(paths.root, "node_modules", "tsx", "dist", "cli.mjs");
  const child = spawn(
    process.execPath,
    [tsxCli, "--disable-warning=ExperimentalWarning", join(paths.root, "src", "cli.ts"), "make", ...cliArgs],
    { cwd: paths.root, env: { ...process.env, FORCE_COLOR: "0" }, windowsHide: true },
  );

  const onData = (chunk: Buffer) => {
    for (const raw of chunk.toString("utf8").split(/\r?\n/)) {
      // eslint-disable-next-line no-control-regex
      const line = raw.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();
      if (!line) continue;
      job.log.push(line);
      const stage = /pipeline\s+(\w+)\s+running/.exec(line);
      if (stage) job.stage = stage[1];
    }
    if (job.log.length > MAX_LOG_LINES) job.log.splice(0, job.log.length - MAX_LOG_LINES);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  child.on("close", (code) => {
    job.status = code === 0 ? "done" : "failed";
    job.finishedAt = new Date().toISOString();
    job.stage = undefined;
  });
  child.on("error", (err) => {
    job.log.push(`could not start: ${err.message}`);
    job.status = "failed";
    job.finishedAt = new Date().toISOString();
  });

  return job;
}

export interface SystemCheck {
  id: string;
  label: string;
  ok: boolean;
  detail: string;
  optional?: boolean;
}

/** What is installed. Cheap file checks only, so the dashboard can poll it. */
export async function systemStatus(): Promise<SystemCheck[]> {
  const venvPython = join(paths.venv, process.platform === "win32" ? "Scripts/python.exe" : "bin/python");

  const ffmpeg = await findFfmpeg();
  const kokoro = await exists(join(paths.models, "kokoro-v1.0.onnx"));
  const imageModel = await exists(join(paths.models, "lcm-dreamshaper-ov", "model_index.json"));

  let libraryCount = 0;
  const catalogue = join(paths.data, "devotional", "catalogue.json");
  if (await exists(catalogue)) {
    const parsed = JSON.parse(await readFile(catalogue, "utf8")) as { entries: Array<{ file?: string }> };
    libraryCount = parsed.entries.filter((e) => e.file).length;
  }

  const musicDir = join(paths.data, "music");
  const music = (await exists(musicDir))
    ? (await readdir(musicDir)).filter((f) => /\.(mp3|wav|m4a|ogg)$/i.test(f)).length
    : 0;

  return [
    { id: "ffmpeg", label: "Video engine (ffmpeg)", ok: ffmpeg, detail: ffmpeg ? "installed" : "missing - run npm run setup" },
    { id: "python", label: "Python tools", ok: await exists(venvPython), detail: "voice, timing, painting" },
    { id: "voice", label: "Voice (Kokoro)", ok: kokoro, detail: kokoro ? "Hindi + English voices" : "missing" },
    { id: "library", label: "Painting library", ok: libraryCount > 0, detail: `${libraryCount} images (Wikimedia Commons)` },
    { id: "music", label: "Background music", ok: music > 0, detail: `${music} track(s)` },
    await (async (): Promise<SystemCheck> => {
      const gpu = await gpuStatus();
      return {
        id: "gpu",
        label: "AI animation (GPU)",
        ok: gpu.cuda,
        optional: true,
        detail: gpu.cuda ? `${gpu.gpu}, ${gpu.vramGb} GB - every scene is animated` : "no NVIDIA GPU - scenes use camera moves",
      };
    })(),
    {
      id: "painter",
      label: "Laptop painter",
      ok: imageModel,
      optional: true,
      detail: imageModel ? "installed (optional, offline)" : "not installed (optional)",
    },
  ];
}

async function findFfmpeg(): Promise<boolean> {
  const dir = join(paths.root, "vendor");
  if (!(await exists(dir))) return false;
  const walk = async (d: string, depth: number): Promise<boolean> => {
    if (depth > 4) return false;
    for (const entry of await readdir(d, { withFileTypes: true })) {
      if (entry.isFile() && /^ffmpeg(\.exe)?$/.test(entry.name)) return true;
      if (entry.isDirectory() && entry.name !== "models" && (await walk(join(d, entry.name), depth + 1))) return true;
    }
    return false;
  };
  return walk(dir, 0);
}
