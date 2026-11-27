import type { ResearchResult, Source, TopicInput } from "../../types.js";
import { classifyDomain, domainOf } from "../../providers/search/types.js";
import { isReciteMode, parseVerses, selectEpisode } from "../verses.js";
import type { Providers } from "../../providers/index.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Gathers sources for the topic and scores each one's reliability.
 *
 * v1 scope: the user's own facts plus a Wikipedia sweep, which is enough to give
 * the script writer and fact-checker something concrete to work from. The full
 * discovery engine (Google News, Crossref, Europe PMC, government portals) slots
 * in behind this same interface later.
 */
export function researchStage(providers: Providers): StageDef<ResearchResult> {
  return {
    name: "research",
    file: "02-research.json",
    deps: ["topic"],
    configKeys: ["llm"],
    version: 3,

    async run(ctx: StageContext, bag: Bag): Promise<ResearchResult> {
      const topic = bag["topic"] as TopicInput;
      const sources: Source[] = [];
      const now = new Date().toISOString();

      // In the recite modes the canonical text is the primary source, and the
      // verses are quoted from it rather than asserted, so it is registered
      // first and every quoted line points at it.
      if (isReciteMode(topic.mode)) {
        // Carry this episode's verses, not the opening of the file. The
        // fact-checker verifies each meaning against the verse it renders, and
        // a blind prefix of a long text would not contain episode 7's verses.
        const episode = selectEpisode(
          parseVerses(topic.sourceText),
          topic.episode,
          topic.versesPerEpisode,
        );

        sources.push({
          id: "T1",
          url: "",
          domain: "(supplied text)",
          title: `${topic.sourceTextName || "Supplied canonical text"} (verses ${episode.from}-${episode.to})`,
          sourceType: "user-supplied",
          tier: 1,
          reliability: 100,
          excerpt: episode.verses.join("\n"),
          retrievedAt: now,
        });
      }

      // Facts the user supplied are recorded as sources so that every claim in
      // the script can still be traced to something, and so the fact-checker can
      // tell "the user asserted this" apart from "a document supports this".
      topic.facts.forEach((fact, i) => {
        sources.push({
          id: `U${i + 1}`,
          url: "",
          domain: "(user-supplied)",
          title: `User-supplied fact ${i + 1}`,
          sourceType: "user-supplied",
          // Tier 2: trusted because a human asserted it, but not independently
          // verifiable, so it cannot be the sole support for a surprising claim.
          tier: 2,
          reliability: 75,
          excerpt: fact,
          retrievedAt: now,
        });
      });

      let hits: Awaited<ReturnType<typeof providers.search.search>> = [];
      try {
        hits = await providers.search.search(topic.topic, 5);
      } catch (err) {
        ctx.log.warn(`search failed, continuing with supplied facts only: ${describe(err)}`);
      }

      hits.forEach((hit, i) => {
        const domain = hit.domain || domainOf(hit.url);
        const { type, tier, reliability } = classifyDomain(domain);
        sources.push({
          id: `S${i + 1}`,
          url: hit.url,
          domain,
          title: hit.title,
          sourceType: type,
          tier,
          reliability,
          excerpt: hit.snippet.slice(0, 1500),
          retrievedAt: now,
        });
      });

      if (!sources.length) {
        throw new Error(
          "no sources found. Supply facts with --fact \"...\" or check network access.",
        );
      }

      const summary = sources
        .map((s) => s.excerpt)
        .filter(Boolean)
        .join(" ")
        .slice(0, 4000);

      const candidateClaims = extractClaims(summary, topic.facts);

      ctx.log.info(
        `${sources.length} sources (tier 1-2: ${sources.filter((s) => s.tier <= 2).length})`,
      );

      return { topic: topic.topic, summary, sources, candidateClaims };
    },
  };
}

/**
 * Pull sentences that look like checkable assertions: those containing a number,
 * a superlative, or a "which/that" clause. A rough filter, but it gives the
 * script writer concrete material instead of a wall of prose.
 */
function extractClaims(summary: string, facts: string[]): string[] {
  const sentences = summary
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 30 && s.length < 400);

  const interesting = sentences.filter((s) =>
    /\d|most|first|only|largest|smallest|fastest|oldest|never|always|unique/i.test(s),
  );

  return [...facts, ...interesting].slice(0, 20);
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
