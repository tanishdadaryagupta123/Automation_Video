import { join } from "node:path";
import { exists } from "../../util/fs.js";
import { logger } from "../../util/log.js";
import type { MediaCandidate } from "../../types.js";
import { matchSubjects } from "./library.js";
import { LOCAL_MODEL_DIR } from "./local.js";
import type { MediaProvider, MediaSearchRequest } from "./types.js";

const log = logger("media:hybrid");

/**
 * Subjects that always come from real paintings.
 *
 * A deity has a fixed iconography -- Krishna is blue, Hanuman carries the
 * mace, Shiva wears the crescent -- and the small local model gets it wrong
 * often enough (it painted Krishna pale) that showing a generated deity is a
 * real risk to the video's credibility. Everything else -- Arjuna, battle,
 * sages, devotees, temples, rivers -- is a moment or a place, which is exactly
 * what an archive cannot depict and the generator can.
 */
export const PAINTED_ONLY = [
  "hanuman", "rama", "sita", "shiva", "ganesha", "krishna", "khatushyam", "devi",
];

/** Which source a brief should be drawn from. Pure, so it can be tested. */
export function routeBrief(brief: string): "library" | "generate" {
  return matchSubjects(brief).some((s) => PAINTED_ONLY.includes(s)) ? "library" : "generate";
}

/**
 * Curated paintings for deities, locally generated frames for everything else.
 *
 * Generated candidates are offered first with the library behind them, so a
 * failed generation still leaves the scene a picture.
 */
export function hybridMedia(
  library: MediaProvider,
  generator: MediaProvider,
  opts: { needsLocalModel?: boolean } = {},
): MediaProvider {
  let modelPresent: boolean | null = null;

  const owner = (c: MediaCandidate) => (c.madeToOrder ? generator : library);

  return {
    name: "hybrid",

    async search(req: MediaSearchRequest): Promise<MediaCandidate[]> {
      if (modelPresent === null) {
        modelPresent =
          !opts.needsLocalModel || (await exists(join(LOCAL_MODEL_DIR, "model_index.json")));
        if (!modelPresent) {
          log.warn("local image model not installed; using the painting library for every scene");
        }
      }
      const fromLibrary = await library.search(req);

      if (req.pinnedId && fromLibrary[0]?.pinned) return fromLibrary;
      if (routeBrief(req.brief) === "library") return fromLibrary;
      if (!modelPresent) return fromLibrary;

      return [...(await generator.search(req)), ...fromLibrary];
    },

    async prepare(candidates: MediaCandidate[]): Promise<void> {
      const generated = candidates.filter((c) => c.madeToOrder);
      if (generated.length) await generator.prepare?.(generated);
    },

    download(candidate: MediaCandidate, dest: string): Promise<void> {
      return owner(candidate).download(candidate, dest);
    },
  };
}
