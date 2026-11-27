import type {
  LineRole,
  NarrationLine,
  ResearchResult,
  ScriptResult,
  TopicInput,
} from "../../types.js";
import type { Providers } from "../../providers/index.js";
import { estimateTotalSeconds, WORDS_PER_SECOND } from "../../providers/tts/timing.js";
import { languageProfile, timing } from "../../config.js";
import { reciteAnnotationSchema, scriptSchema, type ScriptPayload } from "../schemas.js";
import { isReciteMode, parseVerses, selectEpisode } from "../verses.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

const RETENTION_RULE = `
Retention is won or lost in the first two seconds. The opening line must create an
open loop -- a reason to keep watching -- and the answer must not arrive until the
final beat. Every line should make the next line feel necessary.`;

const VISUAL_RULE = `
"visualBrief" must ALWAYS be written in English, whatever the narration language,
because it drives an image search and an image generator that both work best in
English. Describe one concrete image: visible subjects, setting, time of day,
lighting and shot type. Never an abstract idea, a graph, or text on screen.
Keep recurring figures, places and objects described consistently across lines so
the scenes look like one film.`;

const SYSTEM_EXPLAINER = `You write short-form vertical video scripts about verified facts.

You are writing for a faceless documentary channel. Your scripts are narrated by a
text-to-speech voice and shown with large word-by-word captions over cinematic
still images.

Hard rules:
- Never state a fact that the supplied sources do not support. If the material is
  thin, write around it or qualify it ("researchers think", "the records suggest").
- Every line that asserts something checkable must cite the source ids backing it.
- Short sentences. One idea per line. The captions cannot keep up otherwise.
- No greetings, no "in this video", no sign-off chatter.
- Write the way people speak, not the way people write.
${RETENTION_RULE}`;

/**
 * Devotional retelling sits between two failure modes: presenting miracles as
 * documented history, and talking down to the audience about their own
 * tradition. Attribution is what avoids both -- "the Ramayana tells" is
 * accurate and respectful at the same time.
 */
const SYSTEM_STORY = `You retell stories from scripture and tradition for a devotional audience.

You are writing for a faceless devotional channel. Your scripts are narrated by a
text-to-speech voice over traditional devotional artwork.

Hard rules:
- Attribute, do not assert. Say "the Ramayana tells", "the Chalisa describes",
  "tradition holds". Never present a miracle or a divine act as a documented
  historical fact, and never debunk, rationalise or editorialise about it either.
  Present the tradition faithfully, on its own terms, and let it speak.
- Where you give a checkable detail about a text, a place or a date, cite the
  source ids backing it.
- Be warm and reverent. Never flippant, never sensational, never clickbait about
  deities or devotion.
- Short sentences. One idea per line.
- No greetings, no "in this video", no sign-off chatter.
${RETENTION_RULE}`;

const SYSTEM_RECITE = `You prepare the artwork and explanation for a verse-by-verse devotional recitation video.

You never alter, translate, re-order, correct or paraphrase the verses themselves.
They are quoted verbatim from a canonical text and are supplied to you only so you
can picture them. Your entire output is imagery, short on-screen phrases, titles
and, where asked, plain-language meanings.

Be warm and reverent. Never flippant and never sensational.`;

/**
 * Produces the narration script.
 *
 * Where the words come from depends on the content mode. The explainer and
 * story modes have the model write them; the recite modes copy them verbatim
 * from a canonical source text and ask the model only for imagery and meaning.
 */
export function scriptStage(providers: Providers): StageDef<ScriptResult> {
  return {
    name: "script",
    file: "03-script.json",
    deps: ["topic", "research"],
    configKeys: ["llm", "language"],
    version: 3,

    async run(ctx: StageContext, bag: Bag): Promise<ScriptResult> {
      const topic = bag["topic"] as TopicInput;
      const research = bag["research"] as ResearchResult;

      const result = isReciteMode(topic.mode)
        ? await reciteScript(providers, ctx, topic)
        : await writtenScript(providers, ctx, topic, research);

      const estimated = estimateTotalSeconds(
        result.lines.map((l) => l.text),
        timing.lineGapSeconds,
      );

      ctx.log.info(
        `${result.lines.length} lines, ~${estimated.toFixed(1)}s estimated ` +
          `(target ${topic.targetSeconds}s, mode ${topic.mode})`,
      );

      if (estimated > timing.maxTotalSeconds) {
        ctx.log.warn(
          `script is long (~${estimated.toFixed(0)}s); QC will flag it if the render exceeds ` +
            `${timing.maxTotalSeconds}s` +
            (isReciteMode(topic.mode) ? ". Lower --verses-per-episode to shorten it." : ""),
        );
      }

      return { ...result, estimatedSeconds: estimated };
    },
  };
}

// --------------------------------------------------------------- written modes

async function writtenScript(
  providers: Providers,
  ctx: StageContext,
  topic: TopicInput,
  research: ResearchResult,
): Promise<ScriptResult> {
  const profile = languageProfile(ctx.providers.language);
  const wordBudget = Math.round(topic.targetSeconds * WORDS_PER_SECOND);

  const sourceBlock = research.sources
    .map(
      (s) =>
        `[${s.id}] tier ${s.tier} (${s.sourceType}, reliability ${s.reliability}) ` +
        `${s.title}${s.url ? ` <${s.url}>` : ""}\n    ${s.excerpt.slice(0, 700)}`,
    )
    .join("\n\n");

  const prompt = `TOPIC: ${topic.topic}

CATEGORY: ${topic.category}
TONE: ${topic.tone}
NARRATION LANGUAGE: ${profile.name}
TARGET LENGTH: ${topic.targetSeconds} seconds, about ${wordBudget} spoken words TOTAL.

SOURCES AVAILABLE:

${sourceBlock}

Write the script as 6 to 9 narration lines following this beat structure:
  hook -> curiosity -> context -> discovery -> emotion -> surprise -> payoff

Requirements per line:
- "text": the spoken words, in ${profile.name}. Aim for 6-18 words. The FIRST line
  has under 2 seconds: about 10 words, opening a loop rather than summarising.
- "onScreenText": 1-3 words in ${profile.name}, max 20 characters.
${VISUAL_RULE}
- "sourceIds": ids (e.g. ["S1","U2"]) supporting this line. Required and non-empty
  whenever "factual" is true.
- "factual": true if the line asserts something checkable; false for framing,
  questions and transitions.

Also return "title", "caption", "hashtags", "cta" and "estimatedSeconds", with
title, caption and cta in ${profile.name}.

Line ids must be "L01", "L02", ... in spoken order. Return ONLY the JSON object.`;

  const payload = await providers.llm.json({
    system: topic.mode === "story" ? SYSTEM_STORY : SYSTEM_EXPLAINER,
    prompt,
    schema: scriptSchema,
    label: "script",
  });

  const lines = normalizeLines(payload.lines, research);
  if (!lines.length) throw new Error("script contained no usable lines");

  return {
    title: payload.title,
    lines,
    caption: payload.caption,
    hashtags: payload.hashtags ?? [],
    cta: payload.cta ?? "",
    estimatedSeconds: 0,
  };
}

/**
 * Renumber ids into spoken order and drop references to sources that do not
 * exist. Models occasionally invent a source id, and an invented citation is
 * worse than a missing one because the fact-checker would treat it as support.
 */
function normalizeLines(lines: ScriptPayload["lines"], research: ResearchResult): NarrationLine[] {
  const knownIds = new Set(research.sources.map((s) => s.id));

  return lines.map((line, i) => ({
    id: `L${String(i + 1).padStart(2, "0")}`,
    role: line.role,
    text: collapse(line.text),
    onScreenText: collapse(line.onScreenText).slice(0, 20),
    visualBrief: collapse(line.visualBrief),
    sourceIds: (line.sourceIds ?? []).filter((id) => knownIds.has(id)),
    factual: line.factual,
  }));
}

// --------------------------------------------------------------- recite modes

/** Beat roles cycled over verses purely so scene planning stays varied. */
const VERSE_ROLES: LineRole[] = ["hook", "context", "discovery", "emotion", "surprise", "payoff"];

async function reciteScript(
  providers: Providers,
  ctx: StageContext,
  topic: TopicInput,
): Promise<ScriptResult> {
  const profile = languageProfile(ctx.providers.language);

  const all = parseVerses(topic.sourceText);
  const episode = selectEpisode(all, topic.episode, topic.versesPerEpisode);
  const withMeaning = topic.mode === "recite-explain";

  ctx.log.info(
    `episode ${episode.episode}/${episode.episodes}: verses ${episode.from}-${episode.to} ` +
      `of ${episode.total} from ${topic.sourceTextName}`,
  );

  const verseBlock = episode.verses
    .map((v, i) => `${i}. ${v}`)
    .join("\n");

  const prompt = `TEXT: ${topic.sourceTextName}
EPISODE: ${episode.episode} of ${episode.episodes} (verses ${episode.from}-${episode.to} of ${episode.total})
DISPLAY LANGUAGE: ${profile.name}

VERSES IN THIS EPISODE (quoted verbatim; do NOT reproduce, translate or change them):

${verseBlock}

For each verse, by its index, return:
- "visualBrief": the devotional artwork to show behind it.
${VISUAL_RULE}
  Depict the deity, scene or symbol the verse evokes. Traditional devotional
  imagery, temple settings, natural landscapes. Never depict written text.
- "onScreenText": a 1-3 word phrase in ${profile.name}, max 20 characters, naming
  what is pictured. Not a translation of the verse.
${
  withMeaning
    ? `- "meaning": one sentence in ${profile.name} giving the plain-language sense of
  the verse, for a listener who does not know the language it is written in.
  Faithful and plain; no embellishment.`
    : `- Omit "meaning" entirely for this episode.`
}

Also return "title", "caption", "hashtags" and "cta" in ${profile.name}. The title
should make the series position clear, like "Day ${episode.episode}".

Return ONLY the JSON object.`;

  const payload = await providers.llm.json({
    system: SYSTEM_RECITE,
    prompt,
    schema: reciteAnnotationSchema,
    label: "recite",
  });

  const byIndex = new Map(payload.verses.map((v) => [v.index, v]));
  const lines: NarrationLine[] = [];

  episode.verses.forEach((verse, i) => {
    const note = byIndex.get(i);
    const number = episode.from + i;

    // The verse itself, copied through untouched.
    lines.push({
      id: `L${String(lines.length + 1).padStart(2, "0")}`,
      role: VERSE_ROLES[i % VERSE_ROLES.length]!,
      text: verse,
      quoted: true,
      onScreenText: collapse(note?.onScreenText ?? `${number}`).slice(0, 20),
      visualBrief: collapse(note?.visualBrief ?? `${topic.topic}, traditional devotional artwork`),
      sourceIds: ["T1"],
      // A quotation asserts nothing of its own; provenance is the source text.
      factual: false,
    });

    if (withMeaning && note?.meaning) {
      lines.push({
        id: `L${String(lines.length + 1).padStart(2, "0")}`,
        role: "context",
        text: collapse(note.meaning),
        onScreenText: "",
        visualBrief: collapse(note.visualBrief ?? topic.topic),
        sourceIds: ["T1"],
        // An interpretation of the text, checkable against the text itself.
        factual: true,
      });
    }
  });

  if (!lines.length) throw new Error("the selected episode produced no lines");

  return {
    title: payload.title,
    lines,
    caption: payload.caption,
    hashtags: payload.hashtags ?? [],
    cta: payload.cta ?? "",
    estimatedSeconds: 0,
  };
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
