import { ffmpeg, ffprobeJson } from "./ffmpeg.js";

interface ProbeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  duration?: string;
}

interface ProbeOutput {
  streams?: ProbeStream[];
  format?: { duration?: string; format_name?: string; bit_rate?: string };
}

export interface MediaInfo {
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
  videoCodec: string | null;
  audioCodec: string | null;
  audioChannels: number;
  audioRate: number;
  formatName: string;
}

export async function probe(file: string): Promise<MediaInfo> {
  const out = await ffprobeJson<ProbeOutput>(["-show_streams", "-show_format", file]);
  const streams = out.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");

  return {
    durationSeconds: Number(out.format?.duration ?? v?.duration ?? 0),
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    fps: parseRate(v?.r_frame_rate),
    videoCodec: v?.codec_name ?? null,
    audioCodec: a?.codec_name ?? null,
    audioChannels: a?.channels ?? 0,
    audioRate: Number(a?.sample_rate ?? 0),
    formatName: out.format?.format_name ?? "",
  };
}

/** Duration of an audio or video file in seconds. */
export async function duration(file: string): Promise<number> {
  const out = await ffprobeJson<ProbeOutput>(["-show_format", file]);
  return Number(out.format?.duration ?? 0);
}

function parseRate(rate: string | undefined): number {
  if (!rate) return 0;
  const [num, den] = rate.split("/").map(Number);
  if (!num || !den) return 0;
  return Math.round((num / den) * 100) / 100;
}

export interface LoudnessInfo {
  integratedLufs: number;
  truePeakDb: number;
  lra: number;
}

/** EBU R128 loudness measurement, used by the QC audio check. */
export async function measureLoudness(file: string): Promise<LoudnessInfo> {
  const { stderr } = await ffmpeg(
    ["-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"],
    { label: "ebur128", logLevel: "info" },
  );
  // ebur128 prints a running measurement per frame and then a Summary block at
  // the end; only the summary is the final, gated reading.
  const marker = stderr.lastIndexOf("Summary:");
  if (marker === -1) {
    return { integratedLufs: NaN, truePeakDb: NaN, lra: NaN };
  }
  const summary = stderr.slice(marker);

  // Patterns are regex literals rather than built from strings: in a template
  // literal "\s" collapses to a bare "s" and silently stops matching.
  const grab = (pattern: RegExp): number => {
    const m = summary.match(pattern);
    return m?.[1] === undefined ? NaN : Number(m[1]);
  };

  return {
    integratedLufs: grab(/^\s*I:\s*(-?[\d.]+)/m),
    truePeakDb: grab(/^\s*Peak:\s*(-?[\d.]+)/m),
    lra: grab(/^\s*LRA:\s*(-?[\d.]+)/m),
  };
}

export interface BlackSpan {
  start: number;
  end: number;
  duration: number;
}

/** Spans where the frame is essentially black, which QC treats as a defect. */
export async function detectBlack(file: string, minDuration = 0.3): Promise<BlackSpan[]> {
  const { stderr } = await ffmpeg(
    [
      "-i",
      file,
      "-vf",
      `blackdetect=d=${minDuration}:pic_th=0.98:pix_th=0.10`,
      "-f",
      "null",
      "-",
    ],
    { label: "blackdetect", logLevel: "info" },
  );
  const spans: BlackSpan[] = [];
  const re = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/g;
  for (const m of stderr.matchAll(re)) {
    spans.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) });
  }
  return spans;
}

/** Spans of near-silence in an audio track, used to catch failed narration. */
export async function detectSilence(file: string, minDuration = 1.0): Promise<BlackSpan[]> {
  const { stderr } = await ffmpeg(
    ["-i", file, "-af", `silencedetect=noise=-45dB:d=${minDuration}`, "-f", "null", "-"],
    { label: "silencedetect", logLevel: "info" },
  );
  const spans: BlackSpan[] = [];
  // The negative lookahead stops an unterminated silence_start (one running to
  // end-of-file) from pairing with the *next* span's silence_end.
  const re =
    /silence_start:\s*([\d.]+)(?:(?!silence_start)[\s\S])*?silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g;
  for (const m of stderr.matchAll(re)) {
    spans.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]) });
  }
  return spans;
}
