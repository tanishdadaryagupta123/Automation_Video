import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname } from "node:path";
import { rm } from "node:fs/promises";
import type { MediaCandidate } from "../../types.js";
import { ensureDir } from "../../util/fs.js";
import { logger } from "../../util/log.js";
import { probe } from "../../video/probe.js";
import {
  isOpenLicense,
  keywordsFromBrief,
  scoreCandidate,
  type MediaProvider,
  type MediaSearchRequest,
} from "./types.js";

const log = logger("media:pd");

/**
 * Wikimedia's user-agent policy requires a contact URL or email, and enforces
 * it: a descriptive string without one is answered with 429 on every request,
 * which looks exactly like rate limiting and is easy to misdiagnose as such.
 *
 * Set MEDIA_CONTACT to your own URL or email. The default is an RFC-2606
 * reserved domain, so it impersonates nobody and plainly reads as unset.
 */
const CONTACT = process.env.MEDIA_CONTACT?.trim() || "https://example.invalid/automationvideo";
const USER_AGENT = `automationvideo/0.1 (${CONTACT})`;

let warnedAboutContact = false;

function warnIfContactUnset(): void {
  if (warnedAboutContact || process.env.MEDIA_CONTACT) return;
  warnedAboutContact = true;
  log.warn(
    "MEDIA_CONTACT is not set, so requests identify themselves with a placeholder. " +
      "Set it to your URL or email in .env to comply with Wikimedia's user-agent policy.",
  );
}

const FETCH_TIMEOUT_MS = 20_000;

/** Raster formats ffmpeg decodes reliably. SVG and TIFF are skipped on purpose. */
const USABLE_EXT = /\.(jpe?g|png|webp)$/i;

const MAX_DOWNLOAD_ATTEMPTS = 4;

/** Minimum gap between downloads, to stay under the archives' burst limits. */
const DOWNLOAD_INTERVAL_MS = 800;

let lastDownloadAt = 0;

async function pace(): Promise<void> {
  const waitMs = DOWNLOAD_INTERVAL_MS - (Date.now() - lastDownloadAt);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  lastDownloadAt = Date.now();
}

async function fetchJson<T>(url: string): Promise<T> {
  warnIfContactUnset();
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json" },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`GET ${new URL(url).host} -> ${res.status}`);
  return (await res.json()) as T;
}

// ------------------------------------------------------------- Openverse

interface OpenverseResponse {
  results?: Array<{
    id: string;
    title?: string;
    url?: string;
    creator?: string;
    license?: string;
    license_version?: string;
    license_url?: string;
    foreign_landing_url?: string;
    source?: string;
    width?: number;
    height?: number;
  }>;
}

/**
 * Openverse aggregates CC-licensed and public-domain images across many
 * providers. Keyless, though anonymous requests are rate limited.
 */
async function searchOpenverse(keywords: string[], limit: number): Promise<MediaCandidate[]> {
  const q = encodeURIComponent(keywords.join(" "));
  // license_type=commercial excludes NC; orientation=tall prefers 9:16 sources.
  const url =
    `https://api.openverse.org/v1/images/?q=${q}&page_size=${limit}` +
    `&license_type=commercial&size=large&orientation=tall`;

  const json = await fetchJson<OpenverseResponse>(url);

  return (json.results ?? []).flatMap((r, rank) => {
    if (!r.url || !r.width || !r.height) return [];
    const license = [r.license, r.license_version].filter(Boolean).join(" ").trim();
    const base = {
      id: `openverse:${r.id}`,
      url: r.url,
      pageUrl: r.foreign_landing_url ?? r.url,
      title: r.title ?? "untitled",
      creator: r.creator ?? "unknown",
      license: license || "unknown",
      licenseUrl: r.license_url ?? "",
      source: `openverse/${r.source ?? "unknown"}`,
      width: r.width,
      height: r.height,
    };
    return [{ ...base, score: scoreCandidate(base, { keywords, rank }) }];
  });
}

// ------------------------------------------------------------- Wikimedia

interface WikimediaResponse {
  query?: {
    pages?: Record<
      string,
      {
        title?: string;
        imageinfo?: Array<{
          url?: string;
          width?: number;
          height?: number;
          descriptionurl?: string;
          extmetadata?: Record<string, { value?: string }>;
        }>;
      }
    >;
  };
}

async function searchWikimedia(keywords: string[], limit: number): Promise<MediaCandidate[]> {
  const q = encodeURIComponent(keywords.join(" "));
  const url =
    `https://commons.wikimedia.org/w/api.php?action=query&format=json` +
    `&generator=search&gsrsearch=${q}&gsrnamespace=6&gsrlimit=${limit}` +
    `&prop=imageinfo&iiprop=url%7Csize%7Cextmetadata`;

  const json = await fetchJson<WikimediaResponse>(url);
  const pages = Object.values(json.query?.pages ?? {});

  return pages.flatMap((page, rank) => {
    const info = page.imageinfo?.[0];
    if (!info?.url || !info.width || !info.height) return [];

    const meta = info.extmetadata ?? {};
    const license =
      meta.LicenseShortName?.value ?? meta.License?.value ?? "unknown";

    const base = {
      id: `wikimedia:${page.title ?? info.url}`,
      // Strip the analytics query string so the cache key is the real file.
      url: info.url.split("?")[0]!,
      pageUrl: info.descriptionurl ?? info.url,
      title: stripHtml(meta.ObjectName?.value ?? page.title ?? "untitled").replace(/^File:/, ""),
      creator: stripHtml(meta.Artist?.value ?? "unknown"),
      license: stripHtml(license),
      licenseUrl: "",
      source: "wikimedia-commons",
      width: info.width,
      height: info.height,
    };
    return [{ ...base, score: scoreCandidate(base, { keywords, rank }) }];
  });
}

// ------------------------------------------------------------- NASA

interface NasaResponse {
  collection?: {
    items?: Array<{
      data?: Array<{ nasa_id?: string; title?: string; secondary_creator?: string; center?: string }>;
      links?: Array<{ href?: string; rel?: string; width?: number; height?: number }>;
    }>;
  };
}

/** NASA imagery is public domain (barring logos and identifiable people). */
async function searchNasa(keywords: string[], limit: number): Promise<MediaCandidate[]> {
  const q = encodeURIComponent(keywords.join(" "));
  const url = `https://images-api.nasa.gov/search?q=${q}&media_type=image&page_size=${limit}`;

  const json = await fetchJson<NasaResponse>(url);
  const items = json.collection?.items ?? [];

  return items.flatMap((item, rank) => {
    const data = item.data?.[0];
    // rel=canonical is the full-resolution original and carries its dimensions.
    const canonical = item.links?.find((l) => l.rel === "canonical" && l.href);
    if (!data?.nasa_id || !canonical?.href || !canonical.width || !canonical.height) return [];

    const base = {
      id: `nasa:${data.nasa_id}`,
      url: canonical.href,
      pageUrl: `https://images.nasa.gov/details-${data.nasa_id}`,
      title: data.title ?? data.nasa_id,
      creator: data.secondary_creator ?? data.center ?? "NASA",
      license: "Public Domain (NASA)",
      licenseUrl: "https://www.nasa.gov/multimedia/guidelines/index.html",
      source: "nasa",
      width: canonical.width,
      height: canonical.height,
    };
    return [{ ...base, score: scoreCandidate(base, { keywords, rank }) }];
  });
}

// ------------------------------------------------------------- composite

type SourceFn = (keywords: string[], limit: number) => Promise<MediaCandidate[]>;

const SOURCES: Array<{ name: string; fn: SourceFn }> = [
  { name: "openverse", fn: searchOpenverse },
  { name: "wikimedia", fn: searchWikimedia },
  { name: "nasa", fn: searchNasa },
];

/**
 * Searches every keyless public-domain source in parallel and returns a single
 * ranked list.
 *
 * One source being down or rate limited must not fail the video, so failures are
 * logged and the remaining sources still contribute.
 */
export function pdMedia(): MediaProvider {
  return {
    name: "pd",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const keywords = req.keywords.length ? req.keywords : keywordsFromBrief(req.brief);
      if (!keywords.length) return [];

      const perSource = Math.max(4, Math.ceil(req.limit));

      const settled = await Promise.allSettled(
        SOURCES.map(async (s) => ({ name: s.name, items: await s.fn(keywords, perSource) })),
      );

      const all: MediaCandidate[] = [];
      for (const [i, result] of settled.entries()) {
        const sourceName = SOURCES[i]!.name;
        if (result.status === "rejected") {
          log.warn(`${sourceName} unavailable: ${describe(result.reason)}`);
          continue;
        }
        log.debug(`${sourceName}: ${result.value.items.length} candidates`);
        all.push(...result.value.items);
      }

      const usable = all.filter(
        (c) =>
          USABLE_EXT.test(stripQuery(c.url)) &&
          isOpenLicense(c.license) &&
          c.width >= 800 &&
          c.height >= 800,
      );

      // Dedupe on the file URL: Openverse frequently mirrors Commons files.
      const seen = new Set<string>();
      const unique = usable.filter((c) => {
        const key = stripQuery(c.url).toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      return unique.sort((a, b) => b.score - a.score).slice(0, req.limit);
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      await ensureDir(dirname(dest));

      // Space requests out. These archives throttle bursts, and tripping the
      // limit then burning through fallback candidates turns one slow download
      // into a failed scene.
      await pace();

      // A 429 means "wait", not "dead link", so it is retried patiently on the
      // same candidate rather than counted against it.
      let res: Response | null = null;
      for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt++) {
        res = await fetch(candidate.url, {
          headers: { "user-agent": USER_AGENT },
          redirect: "follow",
          signal: AbortSignal.timeout(60_000),
        });
        if (res.ok) break;

        const transient = res.status === 429 || res.status >= 500;
        if (!transient) break;

        if (attempt < MAX_DOWNLOAD_ATTEMPTS) {
          const retryAfter = Number(res.headers.get("retry-after")) * 1000;
          const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(retryAfter, 15_000)
            : 2000 * 2 ** (attempt - 1);
          log.debug(`${candidate.id} -> ${res.status}, waiting ${waitMs}ms`);
          await new Promise((r) => setTimeout(r, waitMs));
        }
      }

      if (!res?.ok || !res.body) {
        throw new Error(`download ${candidate.id} -> ${res?.status ?? "no response"}`);
      }

      await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));

      // Verify it actually decodes. A truncated or mislabelled file would
      // otherwise fail much later, inside scene rendering.
      try {
        const info = await probe(dest);
        if (!info.width || !info.height) throw new Error("no decodable image stream");
      } catch (err) {
        await rm(dest, { force: true });
        throw new Error(`${candidate.id} downloaded but is not a usable image: ${describe(err)}`);
      }
    },
  };
}

function stripQuery(url: string): string {
  return url.split("?")[0] ?? url;
}

function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
