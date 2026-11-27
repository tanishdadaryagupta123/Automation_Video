import { createHash } from "node:crypto";

/**
 * Stable hash of arbitrary JSON-ish input. Object keys are sorted recursively so
 * that logically identical stage inputs always produce the same cache key.
 */
export function stableHash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex").slice(0, 16);
}

export function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
}

/** Short deterministic id for cache filenames derived from a URL or prompt. */
export function shortId(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 12);
}
