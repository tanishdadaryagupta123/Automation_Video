import type { MediaCandidate } from "../../types.js";

export interface MediaSearchRequest {
  /** Natural-language description of the wanted shot. */
  brief: string;
  /** Extra keywords distilled from the brief, used by keyword-only APIs. */
  keywords: string[];
  limit: number;
  /**
   * Distinguishes scenes that share a brief.
   *
   * Splitting a long narration line produces several scenes from one line, so
   * their briefs are identical. Providers that return a single result per brief
   * must vary on this or the second scene finds only an image already used.
   */
  variant?: number;
  /**
   * Subject to fall back on when the brief names nothing recognisable.
   *
   * Set from the dominant subject of the video as a whole, so an unmatched
   * scene stays inside that video's own cast. A generic fallback pool is not
   * safe for devotional work: "Indian miniature painting" also returns secular
   * court portraits and erotic art, which must never land under a verse.
   */
  fallbackHint?: string;
  /** Catalogue id the script writer chose for this line; served first. */
  pinnedId?: string;
}

export interface MediaProvider {
  readonly name: string;
  search(req: MediaSearchRequest): Promise<MediaCandidate[]>;
  /** Fetch the full-size file to `dest`. */
  download(candidate: MediaCandidate, dest: string): Promise<void>;
  /**
   * Called once with every chosen candidate before any download, so a provider
   * that generates images can do them in one batch instead of one per scene.
   */
  prepare?(candidates: MediaCandidate[]): Promise<void>;
}

/**
 * Licences acceptable for publication. Compared against a form with every
 * separator stripped, so "Public domain", "public-domain" and "PublicDomain"
 * are all the same string by the time they get here.
 */
const OPEN_LICENSES = ["cc0", "pdm", "publicdomain", "by", "bysa", "usgov", "nasa", "ownwork"];

export function isOpenLicense(license: string): boolean {
  // Strip separators rather than normalising them: comparing a dash-normalised
  // value against a list entry containing a space silently rejected every
  // public-domain image, which is the most permissive licence there is.
  const l = license.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!l) return false;
  if (l.includes("noncommercial") || /(^|[^a-z])nc($|[^a-z])/.test(license.toLowerCase())) return false;
  if (l.includes("noderiv") || /(^|[^a-z])nd($|[^a-z])/.test(license.toLowerCase())) return false;
  return OPEN_LICENSES.some((ok) => l.includes(ok));
}

export interface ScoreContext {
  /** Keywords the search was run with. */
  keywords: string[];
  /** Zero-based position in the provider's own relevance ordering. */
  rank: number;
}

/**
 * Rank a candidate for a 9:16 video.
 *
 * Relevance dominates, deliberately. Scoring on picture quality alone lets a
 * crisp portrait photograph of the wrong subject beat a merely adequate
 * photograph of the right one -- which in practice filled an octopus video with
 * fossils and fungi. Image quality is the tie-breaker between relevant options,
 * never a reason to prefer an irrelevant one.
 */
export function scoreCandidate(
  c: Omit<MediaCandidate, "score">,
  context?: ScoreContext,
  targetAspect = 9 / 16,
): number {
  // Too small to fill the frame without visible softness.
  if (c.width < 800 || c.height < 800) return 0.02;

  const pixels = c.width * c.height;
  // 1080x1920 is the target; more detail than that adds nothing.
  const resolution = Math.min(1, pixels / (1080 * 1920));

  const aspect = c.height > 0 ? c.width / c.height : 1;
  // Portrait sources need the least cropping, so penalise distance from 9:16.
  const aspectPenalty = Math.min(1, Math.abs(aspect - targetAspect) / 1.2);

  const l = c.license.toLowerCase();
  const licenseBonus = l.includes("cc0") || l.includes("pdm") || l.includes("public") ? 0.1 : 0;

  const quality = Math.max(
    0,
    Math.min(1, resolution * 0.5 + (1 - aspectPenalty) * 0.4 + licenseBonus),
  );

  if (!context) return quality;

  const relevance = relevanceScore(c.title, context.keywords, context.rank);

  // A candidate sharing no word with the brief is almost certainly the wrong
  // subject, so it is suppressed rather than merely out-ranked.
  if (relevance < 0.12) return Math.min(0.1, quality * 0.1);

  return Math.max(0, Math.min(1, relevance * 0.7 + quality * 0.3));
}

/**
 * How well a result matches what was asked for, combining word overlap with the
 * provider's own ranking (which encodes signals the title alone does not, such
 * as tags and description).
 */
export function relevanceScore(title: string, keywords: string[], rank: number): number {
  const rankScore = 1 / (1 + rank * 0.25);
  if (!keywords.length) return rankScore;

  const titleWords = new Set(
    title
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter(Boolean),
  );

  const hits = keywords.filter(
    (k) => titleWords.has(k) || [...titleWords].some((w) => w.startsWith(k) || k.startsWith(w)),
  ).length;

  // Sharing no word at all means the wrong subject. Rank cannot rescue it:
  // every provider returns *something* at position zero, so trusting rank alone
  // is what let a fossil ammonite lead a search for a swimming octopus.
  if (hits === 0) return Math.min(0.1, rankScore * 0.1);

  // Saturating rather than proportional: matching "octopus" out of
  // "common octopus swimming sandy" is a strong signal, and should not be
  // scored at one quarter just because the modifiers did not also match.
  const overlap = 1 - Math.pow(0.5, hits);

  return Math.min(1, overlap * 0.8 + rankScore * 0.2);
}

/** Strip a visual brief down to search keywords. */
export function keywordsFromBrief(brief: string, limit = 6): string[] {
  // Photographic and lighting vocabulary describes *how* a shot looks, not what
  // is in it. Leaving it in dilutes the query and pulls in unrelated subjects.
  const stop = new Set([
    "a", "an", "the", "of", "in", "on", "at", "to", "with", "and", "or", "for", "from",
    "its", "that", "this", "out", "over", "across", "through", "beneath", "under",
    "cinematic", "shot", "close", "closeup", "up", "wide", "angle", "footage", "photo",
    "photograph", "photography", "documentary", "image", "showing", "shows", "view",
    "scene", "background", "style", "realistic", "detailed", "dramatic", "slow",
    "motion", "camera", "lighting", "light", "lit", "vertical", "composition",
    "natural", "soft", "bright", "dim", "dark", "warm", "cool", "golden", "low", "high",
    "side", "front", "medium", "macro", "depth", "field", "visible", "area", "small",
    "large", "tiny", "narrow", "open", "public", "crew", "taken",
    // Mood adjectives. They describe feeling rather than subject, and in an
    // archive they match people's names and unrelated titles -- "serene" in a
    // brief about Rama matched a photograph of someone called Serene.
    "serene", "calm", "peaceful", "majestic", "gentle", "graceful", "elegant",
    "beautiful", "stunning", "dramatic", "moody", "epic", "divine", "sacred",
    "ancient", "traditional", "classical", "intricate", "ornate", "rich", "deep",
    // Honorifics. They are titles, not subjects, and being very common they
    // swamp the actual name: "Lord Ram" matched "Lord Ward Gallery" and
    // "PAINTING OF LORD BUDDHA" on the word "lord" alone.
    "lord", "shri", "sri", "shree", "god", "goddess", "deity", "devotee",
    "devotees", "holy", "blessed", "saint",
  ]);
  return brief
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !stop.has(w))
    .filter((w, i, arr) => arr.indexOf(w) === i)
    .slice(0, limit);
}
