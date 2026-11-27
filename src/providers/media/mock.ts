import { dirname } from "node:path";
import { ffmpeg } from "../../video/ffmpeg.js";
import { ensureDir } from "../../util/fs.js";
import { shortId } from "../../util/hash.js";
import type { MediaCandidate } from "../../types.js";
import { keywordsFromBrief, scoreCandidate, type MediaProvider, type MediaSearchRequest } from "./types.js";

/**
 * Generates real portrait gradient stills, so the Ken Burns and transition
 * rendering can be developed and tested without any network access.
 *
 * Deliberately avoids drawtext: that needs a font file path, which varies by
 * machine and would make the offline run fragile for no benefit.
 */

/** Distinct, cinematic-looking colour pairs so successive scenes are tellable apart. */
const PALETTE: Array<[string, string]> = [
  ["0x0B2545", "0x8DA9C4"],
  ["0x2D1B2E", "0xC06C84"],
  ["0x1B3A2F", "0x8FC1A9"],
  ["0x3A2E1B", "0xD9A566"],
  ["0x1A1A2E", "0x4A4E8F"],
  ["0x2E1A1A", "0xB85C52"],
  ["0x16302B", "0x5FA8A0"],
  ["0x2B2140", "0x9B8ACB"],
];

export function mockMedia(): MediaProvider {
  return {
    name: "mock",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      const keywords = req.keywords.length ? req.keywords : keywordsFromBrief(req.brief);
      // Include the variant so scenes split from one narration line, which share
      // a brief, still get visually distinct placeholders.
      const seed = shortId(`${req.brief}#${req.variant ?? 0}`);

      return Array.from({ length: Math.max(1, Math.min(req.limit, 3)) }, (_, i) => {
        // Oversized on purpose: the Ken Burns move needs headroom to pan into.
        const base = {
          id: `mock-${seed}-${i}`,
          url: `mock://gradient/${seed}/${i}`,
          pageUrl: "https://example.invalid/mock-asset",
          title: `Mock gradient for: ${keywords.slice(0, 3).join(" ") || "scene"}`,
          creator: "mock provider",
          license: "CC0",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          source: "mock",
          width: 1440,
          height: 2560,
        };
        return { ...base, score: scoreCandidate(base) };
      });
    },

    async download(candidate: MediaCandidate, dest: string): Promise<void> {
      await ensureDir(dirname(dest));

      // Derive a stable palette index from the id so re-runs look identical.
      const n = [...candidate.id].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
      const [c0, c1] = PALETTE[n % PALETTE.length]!;

      await ffmpeg(
        [
          "-f",
          "lavfi",
          "-i",
          `gradients=s=${candidate.width}x${candidate.height}:c0=${c0}:c1=${c1}:` +
            `x0=0:y0=0:x1=${candidate.width}:y1=${candidate.height}:nb_colors=2`,
          "-frames:v",
          "1",
          "-update",
          "1",
          dest,
        ],
        { label: "mock-media" },
      );
    },
  };
}
