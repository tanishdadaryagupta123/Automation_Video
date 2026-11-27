import { join, dirname, basename } from "node:path";
import type { AlignResult, LineTiming, Word } from "../../types.js";
import { ensureDir } from "../../util/fs.js";
import { logger } from "../../util/log.js";
import { runPythonWorker } from "../../util/python.js";
import { ffmpeg } from "../../video/ffmpeg.js";
import { transferTimings, type TimedToken } from "./match.js";
import { tokenize, type AlignProvider, type AlignRequest } from "./types.js";

const log = logger("align");

/** Whisper is trained on 16 kHz mono; anything else must be resampled first. */
const WHISPER_RATE = 16000;

interface WorkerResponse {
  lines: Array<{ id: string; words: TimedToken[] }>;
}

/**
 * Word timings from faster-whisper, run over the narration we just synthesised.
 *
 * Aligning against the generated audio (rather than estimating from the script)
 * is what makes captions land exactly on the spoken word. The ASR text is then
 * mapped back onto the script's own wording, so captions keep correct spelling
 * and punctuation while using measured timings.
 */
export function whisperAlign(): AlignProvider {
  return {
    name: "whisper",

    async align(req: AlignRequest): Promise<AlignResult> {
      if (!req.lines.length) {
        return { provider: "whisper", words: [], lineTimings: [], totalSeconds: 0 };
      }

      // ffmpeg does the resampling: its resampler is far better than anything
      // available in the worker without pulling in scipy.
      const prepared: Array<{ id: string; file: string; start: number; text: string }> = [];
      for (const line of req.lines) {
        const dir = join(dirname(line.file), "16k");
        await ensureDir(dir);
        const resampled = join(dir, `${basename(line.file, ".wav")}.16k.wav`);
        await ffmpeg(
          ["-i", line.file, "-ac", "1", "-ar", String(WHISPER_RATE), "-c:a", "pcm_s16le", resampled],
          { label: `resample ${line.id}` },
        );
        prepared.push({ id: line.id, file: resampled, start: line.start, text: line.text });
      }

      const response = await runPythonWorker<WorkerResponse>("align.py", {
        model: req.model ?? "base.en",
        language: req.language ?? "en",
        lines: prepared,
      });

      const asrByLine = new Map(response.lines.map((l) => [l.id, l.words]));

      const words: Word[] = [];
      const lineTimings: LineTiming[] = [];

      for (const line of req.lines) {
        lineTimings.push({ lineId: line.id, start: line.start, end: line.end });

        const scriptTokens = tokenize(line.text);
        const asrWords = asrByLine.get(line.id) ?? [];

        if (!asrWords.length) {
          log.warn(`${line.id}: whisper returned no words; falling back to even spacing`);
        }

        const timed = transferTimings(scriptTokens, asrWords, line.start, line.end);
        for (const t of timed) {
          words.push({ text: t.text, start: t.start, end: t.end, lineId: line.id });
        }
      }

      return {
        provider: "whisper",
        words,
        lineTimings,
        totalSeconds: lineTimings.at(-1)?.end ?? 0,
      };
    },
  };
}
