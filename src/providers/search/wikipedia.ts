import { domainOf, type SearchHit, type SearchProvider } from "./types.js";

const USER_AGENT = "automationvideo/0.1 (local fact-to-video tool)";
const TIMEOUT_MS = 20_000;

interface WikiSearchResponse {
  query?: {
    search?: Array<{ title?: string; snippet?: string; pageid?: number }>;
  };
}

interface WikiExtractResponse {
  query?: {
    pages?: Record<string, { title?: string; extract?: string; fullurl?: string }>;
  };
}

async function wikiFetch<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`wikipedia ${res.status}`);
  return (await res.json()) as T;
}

/**
 * Wikipedia search plus plain-text intros.
 *
 * Wikipedia is a tier-3 source: useful for orientation and for finding the
 * primary sources that *do* support a claim, but the fact-check stage will not
 * let it carry a factual claim on its own.
 */
export function wikipediaSearch(): SearchProvider {
  return {
    name: "wikipedia",

    async search(query: string, limit: number): Promise<SearchHit[]> {
      const q = encodeURIComponent(query);
      const searchUrl =
        `https://en.wikipedia.org/w/api.php?action=query&format=json&list=search` +
        `&srsearch=${q}&srlimit=${limit}&srprop=snippet`;

      const found = await wikiFetch<WikiSearchResponse>(searchUrl);
      const titles = (found.query?.search ?? [])
        .map((s) => s.title)
        .filter((t): t is string => Boolean(t));

      if (!titles.length) return [];

      // One extra call fetches real intro text for every hit, which is far more
      // useful to the fact-checker than the HTML snippets search returns.
      const titleParam = encodeURIComponent(titles.join("|"));
      const extractUrl =
        `https://en.wikipedia.org/w/api.php?action=query&format=json&prop=extracts|info` +
        `&inprop=url&explaintext=1&exintro=1&titles=${titleParam}`;

      const extracts = await wikiFetch<WikiExtractResponse>(extractUrl).catch(() => null);
      const byTitle = new Map<string, { extract: string; url: string }>();

      for (const page of Object.values(extracts?.query?.pages ?? {})) {
        if (!page.title) continue;
        byTitle.set(page.title, {
          extract: (page.extract ?? "").replace(/\s+/g, " ").trim(),
          url: page.fullurl ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(page.title)}`,
        });
      }

      return titles.map((title) => {
        const detail = byTitle.get(title);
        const url = detail?.url ?? `https://en.wikipedia.org/wiki/${encodeURIComponent(title)}`;
        return {
          url,
          title,
          snippet: detail?.extract.slice(0, 1200) ?? "",
          domain: domainOf(url),
        };
      });
    },
  };
}

/** Offline stand-in so research can run with --providers mock. */
export function mockSearch(): SearchProvider {
  return {
    name: "mock",
    async search(query: string, limit: number): Promise<SearchHit[]> {
      return Array.from({ length: Math.min(limit, 2) }, (_, i) => ({
        url: `https://en.wikipedia.org/wiki/Mock_${i}`,
        title: `Mock source ${i} for ${query}`,
        snippet:
          "Mock provider: no real research was performed. This text exists only so " +
          "downstream stages have something of a realistic shape to work with.",
        domain: "en.wikipedia.org",
      }));
    },
  };
}
