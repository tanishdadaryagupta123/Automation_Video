import { logger } from "../../util/log.js";
import { extractJson, type JsonRequest, type LlmProvider, type TextRequest } from "./types.js";

const log = logger("llm:ollama");

export interface OllamaOptions {
  host: string;
  model: string;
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

  async function generate(prompt: string, system: string | undefined, json: boolean): Promise<string> {
    const res = await fetch(`${opts.host.replace(/\/$/, "")}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model: opts.model,
        prompt,
        system,
        stream: false,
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

    // No vision: the QC visual-match check degrades to a warning instead.
  };
}
