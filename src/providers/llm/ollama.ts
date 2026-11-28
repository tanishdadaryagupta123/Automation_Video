import { readFile } from "node:fs/promises";
import { logger } from "../../util/log.js";
import {
  extractJson,
  type JsonRequest,
  type LlmProvider,
  type TextRequest,
  type VisionRequest,
} from "./types.js";

const log = logger("llm:ollama");

export interface OllamaOptions {
  host: string;
  model: string;
  /**
   * Open vision model for the picture checks (generated-frame screen and the
   * QC visual match). Empty disables vision, which makes those checks refuse
   * generated frames and downgrade the visual match to a warning.
   */
  visionModel?: string;
  timeoutMs?: number;
}

interface GenerateResponse {
  response?: string;
  error?: string;
}

/**
 * Fully offline open-weights fallback via Ollama.
 *
 * Expect roughly 1-3 minutes per script on a 4-core CPU with a 4B model, and
 * weaker hooks than a frontier model produces. It is here so the pipeline never
 * hard-depends on an account.
 */
export function ollamaLlm(opts: OllamaOptions): LlmProvider {
  const timeoutMs = opts.timeoutMs ?? 600_000;

  async function generate(
    prompt: string,
    system: string | undefined,
    json: boolean,
    vision?: { model: string; imageBase64: string },
  ): Promise<string> {
    const res = await fetch(`${opts.host.replace(/\/$/, "")}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: vision?.model ?? opts.model,
        prompt,
        system,
        ...(vision ? { images: [vision.imageBase64] } : {}),
        stream: false,
        // Free the GPU at once: the image and video models that run next in
        // the pipeline need all of a 16 GB card.
        keep_alive: 0,
        // Reasoning models (qwen3, qwen3.5) otherwise think for a minute per
        // call; these tasks are short and well specified.
        think: false,
        // Ollama's structured-output mode constrains decoding to valid JSON,
        // which small models otherwise struggle to honour.
        ...(json ? { format: "json" } : {}),
        options: { temperature: json ? 0.3 : 0.8, num_ctx: 8192 },
      }),
    }).catch((err: unknown) => {
      throw new Error(
        `cannot reach ollama at ${opts.host}: ${err instanceof Error ? err.message : String(err)}. ` +
          "Is `ollama serve` running?",
      );
    });

    if (!res.ok) {
      throw new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }

    const body = (await res.json()) as GenerateResponse;
    if (body.error) throw new Error(`ollama: ${body.error}`);
    if (!body.response) throw new Error("ollama returned an empty response");
    return body.response;
  }

  return {
    name: `ollama:${opts.model}`,

    async json<T>(req: JsonRequest<T>): Promise<T> {
      const maxAttempts = req.maxAttempts ?? 3;
      let lastError = "";

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const prompt =
          attempt === 1
            ? req.prompt
            : `${req.prompt}\n\nYour previous reply was rejected: ${lastError}\nReturn only corrected JSON.`;

        try {
          const raw = await generate(prompt, req.system, true);
          const parsed = req.schema.safeParse(extractJson(raw));
          if (parsed.success) return parsed.data;
          lastError = parsed.error.issues
            .slice(0, 8)
            .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
            .join("; ");
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
        }

        log.warn(`${req.label ?? "json"} attempt ${attempt}/${maxAttempts} unusable: ${lastError}`);
      }

      throw new Error(`ollama could not produce valid "${req.label}" JSON: ${lastError}`);
    },

    async text(req: TextRequest): Promise<string> {
      return generate(req.prompt, req.system, false);
    },

    ...(opts.visionModel
      ? {
          async vision(req: VisionRequest): Promise<string> {
            const imageBase64 = (await readFile(req.imagePath)).toString("base64");
            return generate(req.prompt, req.system, false, { model: opts.visionModel!, imageBase64 });
          },
        }
      : {}),
  };
}
