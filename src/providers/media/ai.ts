import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { dirname } from "node:path";
import { rm, rename, open, readFile } from "node:fs/promises";
import type { MediaCandidate } from "../../types.js";
import { imageStyle } from "../../config.js";
import { ensureDir } from "../../util/fs.js";
import { shortId } from "../../util/hash.js";
import { logger } from "../../util/log.js";
import { ffmpeg } from "../../video/ffmpeg.js";
import { probe } from "../../video/probe.js";
import type { MediaProvider, MediaSearchRequest } from "./types.js";

const log = logger("media:ai");

/**
 * Pollinations' keyless tier allows one image per 45s per IP. Leaving headroom
 * avoids burning a generation on a 402 and waiting all over again.
 */
const MIN_INTERVAL_MS = 48_000;

/** Whatever size is requested, the free tier returns about 576x1023. */
const REQUEST_WIDTH = 576;
const REQUEST_HEIGHT = 1024;

/**
 * The service stamps "pollinations.ai" into the bottom-right corner even with
 * nologo=true, so that strip is cropped off before the image is used.
 */
const WATERMARK_STRIP_PX = 52;

const MAX_ATTEMPTS = 4;

/** Shared across scenes so the whole run respects one rate limit. */
let lastRequestAt = 0;

/**
 * Appended to every prompt so scenes share one visual language instead of
 * looking like eight unrelated pictures.
 */
/**
 * Appended to every prompt regardless of style.
 *
 * Note that no style asks for shallow depth of field: at the free tier's ~576px
 * that blurs most of the frame into mush, and the Ken Burns move then magnifies
 * the soft area.
 */
const COMMON_SUFFIX = "no text, no caption, no watermark, no signature, no lettering";

export interface AiMediaOptions {
  /** Makes a run reproducible: the same brief yields the same image. */
  seedBase?: string;
  model?: string;
  /** Styling preset name, e.g. "cinematic" or "devotional". */
  style?: string;
}

/**
 * Flux follows a detailed prompt far more closely than the default model, which
 * matters when the brief names a specific period, place and shot type.
 */
const DEFAULT_MODEL = "flux";

/**
 * Generates scene imagery with Pollinations, which is free and needs no key.
 *
 * This exists because photo archives cannot serve mythology or ancient-history
 * topics -- there is no photograph of Ravana's Lanka -- which is exactly the
 * genre this engine is aimed at.
 *
 * Two costs are inherent to the free tier and handled here rather than hidden:
 * the one-image-per-45s limit, and a baked-in corner watermark.
 */
export function aiMedia(opts: AiMediaOptions = {}): MediaProvider {
  const seedBase = opts.seedBase ?? "automationvideo";
  const style = imageStyle(opts.style ?? "cinematic");

  return {
    name: "ai",

    /**
     * No network call: the image does not exist until it is generated, so this
     * describes what *will* be made. Generation happens in download().
     */
    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const prompt = buildPrompt(req.brief, req.variant ?? 0, style.suffix);
      const id = `ai:${shortId(prompt)}`;

      return [
        {
          id,
          url: endpointFor(prompt, seedFrom(seedBase, prompt), opts.model),
          pageUrl: "https://pollinations.ai/",
          title: req.brief.slice(0, 120),
          creator: "Pollinations (generated)",
          // Pollinations places its output in the public domain.
          license: "CC0",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          source: "pollinations",
          width: REQUEST_WIDTH,
          height: REQUEST_HEIGHT - WATERMARK_STRIP_PX,
          // Generated to order, so it matches the brief by construction.
          score: 0.95,
          madeToOrder: true,
        },
      ];
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      await ensureDir(dirname(dest));
      const raw = `${dest}.raw`;

      await withRateLimit(async () => {
        await fetchWithRetry(candidate.url, raw);
      });

      try {
        const info = await probe(raw);
        if (!info.width || !info.height) throw new Error("no decodable image stream");

        // Crop the watermark strip, then upscale toward the frame. The free tier
        // caps output at roughly 576x1023, so some upscaling is unavoidable;
        // lanczos plus a light unsharp recovers most of the apparent sharpness.
        const keepHeight = Math.max(64, info.height - WATERMARK_STRIP_PX);
        await ffmpeg(
          [
            "-i",
            raw,
            "-vf",
            // Denoise before upscaling: the free tier's output is grainy, and
            // sharpening it first turns that grain into crawling speckle once
            // the Ken Burns move is applied.
            `crop=${info.width}:${keepHeight}:0:0,` +
              "hqdn3d=3:3:6:6," +
              `scale=${info.width * 2}:${keepHeight * 2}:flags=lanczos,` +
              "unsharp=3:3:0.5:3:3:0.0",
            "-frames:v",
            "1",
            "-update",
            "1",
            dest,
          ],
          { label: "ai-postprocess" },
        );
      } finally {
        await rm(raw, { force: true });
      }
    },
  };
}

/**
 * Camera variations applied to repeated briefs, so two scenes cut from the same
 * narration line get genuinely different shots of the same subject rather than
 * the same picture twice.
 */
const VARIATIONS = [
  "",
  "closer framing, different camera angle",
  "wider establishing framing, different vantage point",
  "low angle looking upward",
  "high angle looking down",
];

function buildPrompt(brief: string, variant: number, styleSuffix: string): string {
  const base = brief.replace(/\s+/g, " ").trim();
  const variation = VARIATIONS[variant % VARIATIONS.length] ?? "";
  return [base, variation, styleSuffix, COMMON_SUFFIX].filter(Boolean).join(". ");
}

function endpointFor(prompt: string, seed: number, model?: string): string {
  const params = new URLSearchParams({
    width: String(REQUEST_WIDTH),
    height: String(REQUEST_HEIGHT),
    nologo: "true",
    seed: String(seed),
  });
  params.set("model", model ?? DEFAULT_MODEL);
  return `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?${params}`;
}

/** Stable per-prompt seed, so re-running a stage reproduces the same imagery. */
function seedFrom(base: string, prompt: string): number {
  return parseInt(shortId(`${base}:${prompt}`).slice(0, 8), 16) % 2_000_000_000;
}

/** Serialise generations and keep them at least MIN_INTERVAL_MS apart. */
async function withRateLimit<T>(fn: () => Promise<T>): Promise<T> {
  const waitMs = lastRequestAt === 0 ? 0 : MIN_INTERVAL_MS - (Date.now() - lastRequestAt);
  if (waitMs > 0) {
    log.info(`waiting ${(waitMs / 1000).toFixed(0)}s for the free-tier rate limit`);
    await delay(waitMs);
  }
  try {
    return await fn();
  } finally {
    lastRequestAt = Date.now();
  }
}

/**
 * The keyless tier returns 402 when the per-IP window has not elapsed and 503
 * when the shared service is saturated. Both are transient, so both are retried
 * with growing backoff rather than failing the video.
 *
 * A non-2xx response is always a failure, even when it carries a valid JPEG.
 * When the service is saturated it answers 503 with a "Busy right now"
 * placeholder picture, which passes every format check and would drop a
 * pixel-art cartoon into the middle of a documentary. The status line is the
 * only reliable way to tell that apart from a real generation.
 */
async function fetchWithRetry(url: string, dest: string): Promise<void> {
  let lastError = "";

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const res = await fetch(url, {
      headers: { accept: "image/*" },
      redirect: "follow",
      signal: AbortSignal.timeout(180_000),
    }).catch((err: unknown) => {
      lastError = err instanceof Error ? err.message : String(err);
      return null;
    });

    if (res?.body) {
      const tmp = `${dest}.part`;
      await pipeline(Readable.fromWeb(res.body), createWriteStream(tmp));

      if (res.ok && (await looksLikeImage(tmp))) {
        await rename(tmp, dest);
        return;
      }

      lastError = res.ok
        ? `200 but not an image: ${(await readSnippet(tmp)).slice(0, 120)}`
        : `HTTP ${res.status}${(await looksLikeImage(tmp)) ? " (busy placeholder image)" : `: ${(await readSnippet(tmp)).slice(0, 120)}`}`;
      await rm(tmp, { force: true });
    }

    if (attempt < MAX_ATTEMPTS) {
      const backoff = MIN_INTERVAL_MS * attempt;
      log.warn(
        `generation attempt ${attempt}/${MAX_ATTEMPTS} failed (${lastError.slice(0, 90)}); ` +
          `retrying in ${(backoff / 1000).toFixed(0)}s`,
      );
      await delay(backoff);
    }
  }

  throw new Error(`pollinations failed after ${MAX_ATTEMPTS} attempts: ${lastError}`);
}

/** Magic-byte sniff for the formats the service returns. */
async function looksLikeImage(file: string): Promise<boolean> {
  const handle = await open(file, "r").catch(() => null);
  if (!handle) return false;
  try {
    const buf = Buffer.alloc(8);
    const { bytesRead } = await handle.read(buf, 0, 8, 0);
    if (bytesRead < 4) return false;
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8;
    const png = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
    const webp = buf.subarray(0, 4).toString("ascii") === "RIFF";
    return jpeg || png || webp;
  } finally {
    await handle.close();
  }
}

async function readSnippet(file: string): Promise<string> {
  return readFile(file, "utf8").catch(() => "(unreadable body)");
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
