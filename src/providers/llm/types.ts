import type { ZodType } from "zod";

export interface JsonRequest<T> {
  /** Instructions about role and constraints. */
  system?: string;
  prompt: string;
  /** Output is validated against this and retried on failure. */
  schema: ZodType<T>;
  /** Label used in logs. */
  label?: string;
  maxAttempts?: number;
}

export interface TextRequest {
  system?: string;
  prompt: string;
  label?: string;
}

export interface VisionRequest {
  /** Absolute path to a local image. */
  imagePath: string;
  system?: string;
  prompt: string;
  label?: string;
}

export interface LlmProvider {
  readonly name: string;
  /** Structured generation. Implementations must validate against the schema. */
  json<T>(req: JsonRequest<T>): Promise<T>;
  text(req: TextRequest): Promise<string>;
  /**
   * Describe or judge a local image. Optional: providers without vision omit it
   * and callers degrade gracefully (the QC visual check becomes a warning).
   */
  vision?(req: VisionRequest): Promise<string>;
}

/** Pull the first JSON object or array out of a model response. */
export function extractJson(raw: string): unknown {
  const text = raw.trim();

  // Prefer a fenced block when present, since models often wrap JSON in one.
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidates = [fence?.[1], text].filter((s): s is string => Boolean(s));

  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to brace matching.
    }
    const sliced = sliceBalanced(trimmed);
    if (sliced) {
      try {
        return JSON.parse(sliced);
      } catch {
        // Keep trying the next candidate.
      }
    }
  }
  throw new Error(`no parseable JSON in model output: ${text.slice(0, 300)}`);
}

/** Extract the first balanced {...} or [...] run, ignoring braces inside strings. */
function sliceBalanced(text: string): string | null {
  const start = text.search(/[[{]/);
  if (start === -1) return null;

  const open = text[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
