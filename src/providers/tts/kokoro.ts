import { join, dirname } from "node:path";
import { paths } from "../../config.js";
import { ensureDir, exists } from "../../util/fs.js";
import { runPythonWorker } from "../../util/python.js";
import type {
  BatchItem,
  BatchOptions,
  BatchResult,
  SynthesizeRequest,
  SynthesizeResult,
  TtsProvider,
} from "./types.js";

const MODEL = join(paths.models, "kokoro-v1.0.onnx");
const VOICES = join(paths.models, "voices-v1.0.bin");

interface WorkerResponse {
  sampleRate: number;
  lines: Array<{ id: string; seconds: number; out: string }>;
}

/**
 * Kokoro-82M via ONNX Runtime on CPU. Apache-2.0 for both code and weights,
 * which is why it is the default voice rather than Piper (GPL-3.0-or-later
 * engine, plus per-voice training-data licences to audit).
 */
export function kokoroTts(): TtsProvider {
  return {
    name: "kokoro",

    async synthesize(req: SynthesizeRequest): Promise<SynthesizeResult> {
      const [only] = await synthesizeMany(
        [{ id: "single", text: req.text, outFile: req.outFile }],
        { voice: req.voice, speed: req.speed, lang: req.lang },
      );
      if (!only) throw new Error("kokoro returned no audio");
      return { seconds: only.seconds, outFile: only.outFile };
    },

    synthesizeBatch: synthesizeMany,

    async voices(): Promise<string[]> {
      // The voice pack is a binary blob, so the common ids are listed here
      // rather than parsed out of it.
      return [
        "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
        "am_michael", "am_adam", "am_echo", "am_eric", "am_liam", "am_onyx",
        "bf_emma", "bf_isabella", "bm_george", "bm_lewis",
      ];
    },
  };
}

async function synthesizeMany(items: BatchItem[], opts: BatchOptions): Promise<BatchResult[]> {
  if (!items.length) return [];

  for (const file of [MODEL, VOICES]) {
    if (!(await exists(file))) {
      throw new Error(`Kokoro model missing: ${file}\nRun \`npm run setup\` to download it.`);
    }
  }

  for (const item of items) await ensureDir(dirname(item.outFile));

  const result = await runPythonWorker<WorkerResponse>("kokoro_tts.py", {
    model: MODEL,
    voices: VOICES,
    voice: opts.voice,
    speed: opts.speed ?? 1.0,
    lang: opts.lang ?? "en-us",
    lines: items.map((i) => ({ id: i.id, text: i.text, out: i.outFile })),
  });

  const byId = new Map(result.lines.map((l) => [l.id, l]));

  return items.map((item) => {
    const line = byId.get(item.id);
    if (!line) throw new Error(`kokoro did not return audio for line ${item.id}`);
    return { id: item.id, seconds: line.seconds, outFile: item.outFile };
  });
}
