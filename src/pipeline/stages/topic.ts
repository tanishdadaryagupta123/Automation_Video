import type { TopicInput } from "../../types.js";
import { CONTENT_MODES } from "../../config.js";
import { isReciteMode, parseVerses, selectEpisode } from "../verses.js";
import type { StageDef } from "../runner.js";

/**
 * Normalises and validates the run's input.
 *
 * The recite modes are checked here rather than deep in the script stage, so a
 * missing text file or an out-of-range episode fails in the first second
 * instead of after the research and fact-check calls have been paid for.
 */
export function topicStage(input: TopicInput): StageDef<TopicInput> {
  return {
    name: "topic",
    file: "01-topic.json",
    deps: [],
    configKeys: [],
    version: 2,

    async run(ctx): Promise<TopicInput> {
      const topic = input.topic.trim();
      if (!topic) throw new Error("topic is empty");

      if (!CONTENT_MODES.includes(input.mode)) {
        throw new Error(`unknown mode "${input.mode}". Known: ${CONTENT_MODES.join(", ")}`);
      }

      const normalized: TopicInput = {
        topic,
        facts: input.facts.map((f) => f.trim()).filter(Boolean),
        category: input.category.trim() || "general",
        // Outside 15-90s the short-form story structure stops working.
        targetSeconds: clamp(input.targetSeconds, 15, 90),
        tone: input.tone.trim() || "curious, emotional, documentary",
        mode: input.mode,
        sourceText: input.sourceText,
        sourceTextName: input.sourceTextName.trim(),
        episode: input.episode,
        versesPerEpisode: input.versesPerEpisode,
      };

      if (isReciteMode(normalized.mode)) {
        if (!normalized.sourceText.trim()) {
          throw new Error(
            `mode "${normalized.mode}" needs the text to recite. Pass --text <file>.`,
          );
        }
        // Throws with a clear message when the episode is out of range.
        const verses = parseVerses(normalized.sourceText);
        const episode = selectEpisode(verses, normalized.episode, normalized.versesPerEpisode);
        ctx.log.info(
          `${verses.length} verses in ${normalized.sourceTextName || "the supplied text"}, ` +
            `${episode.episodes} episode(s) at ${normalized.versesPerEpisode} per episode`,
        );
      }

      return normalized;
    },
  };
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(n)));
}
