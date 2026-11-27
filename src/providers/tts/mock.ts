import { dirname } from "node:path";
import { ffmpeg } from "../../video/ffmpeg.js";
import { ensureDir } from "../../util/fs.js";
import { estimateSpokenSeconds } from "./timing.js";
import type { SynthesizeRequest, SynthesizeResult, TtsProvider } from "./types.js";

/**
 * Writes a real wav of a realistic length for the text, so downstream stages
 * (alignment, assembly, loudness QC) all operate on genuine audio offline.
 *
 * The signal is a quiet, slowly wobbling tone rather than silence, because
 * silence would trip the QC silence check and hide real failures.
 */
export function mockTts(): TtsProvider {
  return {
    name: "mock",

    async synthesize(req: SynthesizeRequest): Promise<SynthesizeResult> {
      const seconds = estimateSpokenSeconds(req.text, req.speed ?? 1);
      await ensureDir(dirname(req.outFile));

      const fadeOutStart = Math.max(0, seconds - 0.08).toFixed(3);

      await ffmpeg(
        [
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=180:sample_rate=24000:duration=${seconds.toFixed(3)}`,
          "-af",
          // Tremolo plus gentle fades make this read as "speech-shaped" to the
          // loudness and silence checks without being unpleasant to listen to.
          "tremolo=f=5.5:d=0.7,volume=-16dB,afade=t=in:d=0.05," +
            `afade=t=out:st=${fadeOutStart}:d=0.08`,
          "-ac",
          "1",
          "-ar",
          "24000",
          "-c:a",
          "pcm_s16le",
          req.outFile,
        ],
        { label: "mock-tts" },
      );

      return { seconds, outFile: req.outFile };
    },

    async voices() {
      return ["mock"];
    },
  };
}
