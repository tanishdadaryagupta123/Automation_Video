import { join } from "node:path";
import { paths } from "../config.js";
import { exists } from "../util/fs.js";
import { run, canRun, type RunResult } from "../util/exec.js";
import { logger } from "../util/log.js";

const log = logger("ffmpeg");
const exe = process.platform === "win32" ? ".exe" : "";

let cached: { ffmpeg: string; ffprobe: string } | null = null;

/**
 * Prefer the vendored static build so behaviour is identical on every machine,
 * and fall back to whatever is on PATH.
 */
export async function resolveFfmpeg(): Promise<{ ffmpeg: string; ffprobe: string }> {
  if (cached) return cached;

  const vendored = {
    ffmpeg: join(paths.ffmpegDir, "bin", `ffmpeg${exe}`),
    ffprobe: join(paths.ffmpegDir, "bin", `ffprobe${exe}`),
  };
  if ((await exists(vendored.ffmpeg)) && (await exists(vendored.ffprobe))) {
    cached = vendored;
    return cached;
  }

  if ((await canRun("ffmpeg")) && (await canRun("ffprobe"))) {
    log.warn("using ffmpeg from PATH; run `npm run setup` to vendor a known-good build");
    cached = { ffmpeg: "ffmpeg", ffprobe: "ffprobe" };
    return cached;
  }

  throw new Error(
    "ffmpeg not found. Run `npm run setup` to download a static build into vendor/ffmpeg.",
  );
}

export interface FfmpegOptions {
  /** Label used in progress logging. */
  label?: string;
  timeoutMs?: number;
  /** Receives 0..1 progress when `totalSeconds` is known. */
  onProgress?: (fraction: number) => void;
  totalSeconds?: number;
  /**
   * Working directory. Filter arguments that reference files (libass) use
   * cwd-relative paths, which sidesteps escaping a Windows drive colon.
   */
  cwd?: string;
  /**
   * ffmpeg log level. Defaults to "error" to keep render output quiet, but the
   * analysis filters (ebur128, blackdetect, silencedetect) report their findings
   * on stderr at "info" -- at "error" their output is silently empty, which
   * would make those QC checks pass without any data behind them.
   */
  logLevel?: "error" | "warning" | "info";
}

/** Run ffmpeg with sane defaults: no banner, overwrite output, error-level logs. */
export async function ffmpeg(args: string[], opts: FfmpegOptions = {}): Promise<RunResult> {
  const { ffmpeg: bin } = await resolveFfmpeg();
  const full = ["-hide_banner", "-nostdin", "-loglevel", opts.logLevel ?? "error", "-y", ...args];
  const started = Date.now();

  // Quoted so the line can be pasted into a shell to reproduce a bad render.
  log.debug(
    `[${opts.label ?? "render"}] cwd=${opts.cwd ?? process.cwd()}\n  ${bin} ` +
      full.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a)).join(" "),
  );

  const result = await run(bin, full, {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs ?? 0,
    onStderr: opts.onProgress && opts.totalSeconds ? makeProgressReader(opts) : undefined,
  });

  log.debug(`${opts.label ?? "render"} done in ${Date.now() - started}ms`);
  return result;
}

/** Parses ffmpeg's `-progress` output on stderr into a 0..1 fraction. */
function makeProgressReader(opts: FfmpegOptions) {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk;
    const matches = buffer.match(/out_time_ms=(\d+)/g);
    const last = matches?.at(-1);
    if (!last || !opts.totalSeconds) return;
    const us = Number(last.split("=")[1]);
    opts.onProgress?.(Math.min(1, us / 1_000_000 / opts.totalSeconds));
    buffer = buffer.slice(-200);
  };
}

/** Run ffprobe and return parsed JSON. */
export async function ffprobeJson<T>(args: string[]): Promise<T> {
  const { ffprobe } = await resolveFfmpeg();
  const { stdout } = await run(ffprobe, [
    "-hide_banner",
    "-loglevel",
    "error",
    "-print_format",
    "json",
    ...args,
  ]);
  return JSON.parse(stdout) as T;
}
