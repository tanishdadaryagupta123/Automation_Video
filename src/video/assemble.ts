import { join, relative, isAbsolute } from "node:path";
import { readdir, writeFile } from "node:fs/promises";
import { audio, paths, video } from "../config.js";
import type { Scene } from "../types.js";
import { ensureDir, exists } from "../util/fs.js";
import { shortId } from "../util/hash.js";
import { logger } from "../util/log.js";
import { ffmpeg } from "./ffmpeg.js";
import { kenBurnsChain } from "./kenburns.js";
import { buildMontageFilter, planMontage } from "./montage.js";
import { buildXfadeChain, planXfade, type XfadePlan } from "./xfade.js";

const log = logger("assemble");

export interface SceneClipRequest {
  /** Absolute path to the source still. */
  imageFile: string;
  /** Absolute path of the clip to write. */
  outFile: string;
  camera: Scene["camera"];
  durationSeconds: number;
}

/**
 * Render one still into a moving, silent clip.
 *
 * Scenes are rendered individually rather than as one giant filter_complex so
 * that each is cached, inspectable and re-renderable on its own. A single
 * mega-graph makes a fault in scene 5 look like a fault in the whole video.
 */
export async function renderSceneClip(req: SceneClipRequest): Promise<{ frames: number }> {
  const { filter, frames } = kenBurnsChain({
    camera: req.camera,
    durationSeconds: req.durationSeconds,
    width: video.width,
    height: video.height,
    fps: video.fps,
  });

  await ensureDir(join(req.outFile, ".."));

  await ffmpeg(
    [
      // A single-frame input (no -loop) lets zoompan's `d` set the clip length
      // exactly, which keeps clip durations frame-accurate.
      "-i",
      req.imageFile,
      "-vf",
      filter,
      "-frames:v",
      String(frames),
      "-r",
      String(video.fps),
      "-c:v",
      "libx264",
      // Intermediates are re-encoded by the final pass, so favour speed and keep
      // quality headroom with a lower CRF than the final output.
      "-crf",
      "18",
      "-preset",
      "veryfast",
      "-pix_fmt",
      "yuv420p",
      "-an",
      req.outFile,
    ],
    { label: `scene-clip ${req.camera}` },
  );

  return { frames };
}

export interface MontageClipRequest {
  /** Absolute paths to the stills to flash, in order. */
  imageFiles: string[];
  outFile: string;
  durationSeconds: number;
}

/**
 * Render the opening preview montage.
 *
 * Produces exactly the same frame count a normal scene clip of this duration
 * would, so it is a drop-in replacement for the opening shot and the timeline
 * does not move.
 */
export async function renderMontageClip(req: MontageClipRequest): Promise<{ frames: number }> {
  const frames = Math.max(2, Math.round(req.durationSeconds * video.fps));
  const plan = planMontage(req.imageFiles, frames);

  if (!plan.shots.length) throw new Error("montage: no images to show");

  await ensureDir(join(req.outFile, ".."));

  const args: string[] = [];
  for (const shot of plan.shots) args.push("-i", shot.imageFile);

  args.push(
    "-filter_complex",
    buildMontageFilter(plan),
    "-map",
    "[mout]",
    "-frames:v",
    String(frames),
    "-r",
    String(video.fps),
    "-c:v",
    "libx264",
    "-crf",
    "18",
    "-preset",
    "veryfast",
    "-pix_fmt",
    "yuv420p",
    "-an",
    req.outFile,
  );

  await ffmpeg(args, { label: `montage ${plan.shots.length} shots` });
  return { frames };
}

export interface AssembleRequest {
  runDir: string;
  scenes: Scene[];
  /** Absolute paths, one per scene, in scene order. */
  clipFiles: string[];
  /** Absolute path to the narration track. */
  narrationFile: string;
  /** Absolute path to the .ass file, or null to skip captions. */
  captionsFile: string | null;
  /** Absolute path to a music bed, or null for narration-only. */
  musicFile: string | null;
  /** Absolute path of the mp4 to write. */
  outFile: string;
}

export interface AssembleOutput {
  plan: XfadePlan;
  musicTrack: string | null;
}

/**
 * Mux the scene clips, narration, music and captions into the final video.
 *
 * This is one ffmpeg pass so the video is encoded exactly once: re-encoding a
 * concatenated intermediate would throw away quality for no benefit.
 */
export async function assembleFinal(req: AssembleRequest): Promise<AssembleOutput> {
  if (req.clipFiles.length !== req.scenes.length) {
    throw new Error(
      `assemble: ${req.clipFiles.length} clips for ${req.scenes.length} scenes`,
    );
  }
  if (req.clipFiles.length === 0) throw new Error("assemble: nothing to assemble");

  const plan = planXfade(req.scenes);

  const args: string[] = [];
  for (const clip of req.clipFiles) args.push("-i", clip);

  const narrationIndex = req.clipFiles.length;
  args.push("-i", req.narrationFile);

  let musicIndex = -1;
  if (req.musicFile) {
    musicIndex = narrationIndex + 1;
    // Loop the bed so a short track still covers the whole video.
    args.push("-stream_loop", "-1", "-i", req.musicFile);
  }

  const filters: string[] = [];

  // --- video -------------------------------------------------------------
  const videoLabels = req.clipFiles.map((_, i) => `${i}:v`);
  const { filter: xfadeFilter, outLabel } = buildXfadeChain(plan, videoLabels);
  if (xfadeFilter) filters.push(xfadeFilter);

  let videoOut = outLabel;
  if (req.captionsFile) {
    // libass is given a path relative to ffmpeg's cwd. An absolute Windows path
    // would need its drive colon escaped inside the filter argument, which is a
    // reliable source of breakage; running from the run directory avoids it.
    const rel = toFilterPath(req.runDir, req.captionsFile);
    filters.push(`[${videoOut}]ass=filename=${rel}[vout]`);
    videoOut = "vout";
  } else if (!xfadeFilter) {
    // Single scene, no captions: still needs a label ffmpeg can map.
    filters.push(`[${videoOut}]null[vout]`);
    videoOut = "vout";
  }

  // --- audio -------------------------------------------------------------
  const loudnorm = `loudnorm=I=${audio.targetLufs}:TP=${audio.truePeakDb}:LRA=11`;

  if (musicIndex >= 0) {
    filters.push(
      `[${musicIndex}:a]volume=${audio.musicGainDb}dB,aformat=sample_fmts=fltp:sample_rates=${video.audioRate}:channel_layouts=stereo[mus]`,
      `[${narrationIndex}:a]aformat=sample_fmts=fltp:sample_rates=${video.audioRate}:channel_layouts=stereo,asplit=2[narr][key]`,
      // sidechaincompress takes the signal to duck first and the trigger second,
      // so the music dips whenever the narration is speaking.
      `[mus][key]sidechaincompress=threshold=0.03:ratio=${audio.duckRatio}:attack=20:release=400[ducked]`,
      `[narr][ducked]amix=inputs=2:duration=first:dropout_transition=0,${loudnorm}[aout]`,
    );
  } else {
    filters.push(
      `[${narrationIndex}:a]aformat=sample_fmts=fltp:sample_rates=${video.audioRate}:channel_layouts=stereo,${loudnorm}[aout]`,
    );
  }

  args.push(
    "-filter_complex",
    filters.join(";"),
    "-map",
    `[${videoOut}]`,
    "-map",
    "[aout]",
    "-c:v",
    "libx264",
    "-crf",
    String(video.crf),
    "-preset",
    video.preset,
    "-pix_fmt",
    "yuv420p",
    "-r",
    String(video.fps),
    "-g",
    String(video.gop),
    "-c:a",
    "aac",
    "-b:a",
    video.audioBitrate,
    "-ar",
    String(video.audioRate),
    "-ac",
    "2",
    // Cut on the shorter of video/audio so a looped music bed cannot extend it.
    "-shortest",
    "-movflags",
    "+faststart",
    req.outFile,
  );

  log.debug(`filter_complex: ${filters.join(";").slice(0, 400)}...`);

  await ffmpeg(args, {
    label: "final",
    cwd: req.runDir,
    totalSeconds: plan.totalSeconds,
  });

  return { plan, musicTrack: req.musicFile };
}

/** Path for use inside a filter argument: cwd-relative, forward slashes. */
function toFilterPath(cwd: string, file: string): string {
  const rel = isAbsolute(file) ? relative(cwd, file) : file;
  return rel.split("\\").join("/");
}

/**
 * Choose a music bed from data/music, deterministically per run so re-renders
 * keep the same track. Returns null when the folder has no audio.
 */
export async function pickMusic(runId: string): Promise<string | null> {
  const entries = await readdir(paths.music).catch(() => []);
  const tracks = entries.filter((f) => /\.(mp3|wav|m4a|ogg|flac)$/i.test(f)).sort();
  if (!tracks.length) return null;

  const n = parseInt(shortId(runId).slice(0, 8), 16);
  const chosen = tracks[n % tracks.length]!;
  return join(paths.music, chosen);
}

/**
 * A designed cover: the hook scene's picture, slightly darkened, with the title
 * in large type across the upper third. A frame grabbed from the video caught
 * a half-sentence caption and a busy montage instead.
 *
 * Drawn with libass, like the captions, because it shapes Devanagari
 * correctly; ffmpeg's drawtext does not on every build.
 */
export async function renderCover(opts: {
  runDir: string;
  imageFile: string;
  title: string;
  fontName: string;
  outFile: string;
}): Promise<void> {
  const assName = "cover.ass";
  // Wrap long titles at a word boundary near the middle.
  const words = opts.title.trim().split(/\s+/);
  const title =
    opts.title.length > 16 && words.length > 2
      ? `${words.slice(0, Math.ceil(words.length / 2)).join(" ")}\\N${words.slice(Math.ceil(words.length / 2)).join(" ")}`
      : opts.title.trim();
  const ass = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${video.width}`,
    `PlayResY: ${video.height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Cover,${opts.fontName},118,&H0000E5FF,&H000000FF,&H00000000,&H96000000,-1,0,0,0,100,100,0,0,1,9,4,8,80,80,360,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    `Dialogue: 0,0:00:00.00,0:00:05.00,Cover,,0,0,0,,${title}`,
    "",
  ].join("\n");
  await writeFile(join(opts.runDir, assName), ass, "utf8");
  await ffmpeg(
    [
      "-loop", "1", "-i", opts.imageFile,
      "-vf",
      `scale=${video.width}:${video.height}:force_original_aspect_ratio=increase:flags=lanczos,` +
        `crop=${video.width}:${video.height},eq=brightness=-0.06:saturation=1.15,` +
        `ass=filename=${assName}`,
      "-frames:v", "1", "-q:v", "2",
      opts.outFile,
    ],
    { label: "cover", cwd: opts.runDir },
  );
}

/** Render a still thumbnail for the review page. */
export async function renderThumbnail(videoFile: string, outFile: string, atSeconds = 1): Promise<void> {
  if (!(await exists(videoFile))) throw new Error(`cannot thumbnail missing file: ${videoFile}`);
  await ensureDir(join(outFile, ".."));
  await ffmpeg(
    ["-ss", atSeconds.toFixed(2), "-i", videoFile, "-frames:v", "1", "-q:v", "3", outFile],
    { label: "thumbnail" },
  );
}
