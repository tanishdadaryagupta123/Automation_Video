import type { SourceTier, SourceType } from "../../types.js";

export interface SearchHit {
  url: string;
  title: string;
  snippet: string;
  domain: string;
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, limit: number): Promise<SearchHit[]>;
}

interface DomainRule {
  test: (domain: string) => boolean;
  type: SourceType;
  tier: SourceTier;
  reliability: number;
}

/**
 * Source reliability tiers from the product spec. Tier 4 can never on its own
 * support a factual claim; the fact-check stage enforces that.
 */
const RULES: DomainRule[] = [
  { test: (d) => /\.gov(\.|$)/.test(d) || d.endsWith(".mil"), type: "government", tier: 1, reliability: 95 },
  { test: (d) => /\.edu(\.|$)/.test(d) || /\.ac\.[a-z]{2}$/.test(d), type: "university", tier: 1, reliability: 93 },
  {
    test: (d) =>
      ["nasa.gov", "who.int", "noaa.gov", "nih.gov", "esa.int", "cdc.gov", "usgs.gov"].some((x) =>
        d.endsWith(x),
      ),
    type: "government",
    tier: 1,
    reliability: 96,
  },
  {
    test: (d) =>
      ["nature.com", "science.org", "sciencedirect.com", "springer.com", "arxiv.org",
       "pubmed.ncbi.nlm.nih.gov", "europepmc.org", "doi.org", "plos.org", "cell.com"].some((x) =>
        d.endsWith(x),
      ),
    type: "science",
    tier: 1,
    reliability: 94,
  },
  {
    test: (d) =>
      ["si.edu", "nationalgeographic.com", "britannica.com", "smithsonianmag.com",
       "loc.gov", "metmuseum.org"].some((x) => d.endsWith(x)),
    type: "reference",
    tier: 2,
    reliability: 85,
  },
  {
    test: (d) =>
      ["reuters.com", "apnews.com", "bbc.co.uk", "bbc.com", "nytimes.com", "theguardian.com",
       "economist.com", "ft.com", "npr.org"].some((x) => d.endsWith(x)),
    type: "news",
    tier: 2,
    reliability: 80,
  },
  {
    test: (d) => d.endsWith("wikipedia.org") || d.endsWith("wikidata.org"),
    type: "reference",
    tier: 3,
    reliability: 70,
  },
];

export function classifyDomain(domain: string): { type: SourceType; tier: SourceTier; reliability: number } {
  const d = domain.toLowerCase().replace(/^www\./, "");
  for (const rule of RULES) {
    if (rule.test(d)) return { type: rule.type, tier: rule.tier, reliability: rule.reliability };
  }
  return { type: "other", tier: 4, reliability: 35 };
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}
