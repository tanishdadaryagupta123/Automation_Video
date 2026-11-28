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
import { pictureMenu, type PictureChoice } from "../../providers/media/library.js";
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
${RETENTION_RULE}

Tell ONE story, not a list. A video that names five symbols one after another
is a lecture; pick one episode from the tradition and tell it with a character
who wants something, stakes, a turning point and a resolution. If the topic is
broad ("Shiv ji"), choose its single most dramatic, well-known episode.

Write the way a grandparent tells a katha aloud: warm, simple, spoken Hindi
(Hindustani) that a child and an elder both follow at first hearing. Prefer
everyday words over formal Sanskritised ones: "माथे पर" not "मस्तक पर",
"हाथ में रखते हैं" not "धारण करते हैं", "आधा चाँद" not "अर्धचंद्र",
"पहरेदार" not "द्वारपाल". Keep names and mantras as they are.`;

/**
 * Story beats and the ending block. Measured against a reel in this niche that
 * reached 81K likes: a shocking or provocative opening, one narrative with a
 * twist, the source named, and an ending that asks a question people answer in
 * the comments.
 */
const STORY_STRUCTURE = `Write the script as 7 to 9 narration lines following this beat structure:
  hook -> setup -> rising stakes -> turning point -> climax -> resolution -> meaning -> ending

- HOOK (line 1): 5-9 words, under 2 seconds. Drop the viewer into the most
  shocking moment or ask the most provocative concrete question of the story
  (e.g. "यमराज का फंदा, एक बच्चे के गले में..."). Never open with a vague promise:
  BANNED openers include "एक गहरा रहस्य", "छिपा संदेश", "क्या आप जानते हैं",
  "आज हम जानेंगे". End it with "?" or "..." so it hangs.
- SETUP and STAKES: who, what they want, what could be lost. Name the source
  once, naturally ("शिव पुराण में कथा आती है...").
- TURNING POINT and CLIMAX: the moment the divine acts. This is the line the
  whole video builds to.
- RESOLUTION: close every loop the hook opened, with a real answer.
- MEANING: one short line on what devotees take from it. Warm, not preachy.
- ENDING (final line, spoken): a question the viewer can answer in the comments,
  then the call to action, e.g. "आप होते तो क्या करते? कमेंट में लिखिए, हर हर महादेव।"
  Its "onScreenText" is the call to action itself (e.g. "लिखिए: हर हर महादेव").

"onScreenText" for every other line is a curiosity phrase that makes the viewer
want the next line ("मौत आ गई?", "शिवलिंग फटा!"), not a label for what is
shown. Never repeat the same onScreenText twice.

"caption" (in the narration language): two short lines retelling the hook, the
same comment question, and a source line such as "स्रोत: शिव पुराण की कथा".
"hashtags": 8-12 tags, mixing Devanagari and romanised Hindi
(e.g. #महादेव #mahadev #harharmahadev #shivpuran #bholenath).`;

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
    configKeys: ["llm", "language", "media", "imageStyle"],
    version: 5,

    async run(ctx: StageContext, bag: Bag): Promise<ScriptResult> {
      const topic = bag["topic"] as TopicInput;
      const research = bag["research"] as ResearchResult;

      const pictures = await picturesFor(ctx);
      if (pictures.length) ctx.log.info(`writing around ${pictures.length} library pictures`);

      const result = isReciteMode(topic.mode)
        ? await reciteScript(providers, ctx, topic, pictures)
        : await writtenScript(providers, ctx, topic, research, pictures);

      const known = new Set(pictures.map((p) => p.id));
      for (const line of result.lines) {
        // Never trust an id the model made up; the line falls back to search.
        if (line.pictureId && !known.has(line.pictureId)) delete line.pictureId;
      }
      const pinned = result.lines.filter((l) => l.pictureId).length;
      if (pictures.length) ctx.log.info(`${pinned}/${result.lines.length} lines built around a chosen picture`);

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

// --------------------------------------------------------------- pictures

/**
 * The library pictures the writer may build lines around, when the run uses
 * the library at all. Writing to the pictures that exist, rather than hoping
 * a picture exists for whatever was written, is what keeps them in step.
 */
async function picturesFor(ctx: StageContext): Promise<PictureChoice[]> {
  if (!["library", "hybrid"].includes(ctx.providers.media)) return [];
  return pictureMenu(ctx.providers.imageStyle === "devotional" ? { preferArtForm: "painting" } : {});
}

function pictureBlock(pictures: PictureChoice[]): string {
  return pictures.map((p) => `${p.id} [${p.subject}, ${p.form}] ${p.description}`).join("\n");
}

const PICTURE_RULE = `
PICTURES are the only images this video can show. Build the video around them:
- For every line, choose "pictureId" from PICTURES: the picture that shows what
  that line is saying. Copy the id exactly.
- Then make the line fit its picture. If no picture shows what you meant to say,
  say something true that a picture DOES show (a different moment of the same
  story, the deity being described, the place) rather than leaving a line no
  picture can illustrate.
- Never put the same picture on two consecutive lines. Prefer a different
  picture for every line.
- Prefer pictures of the figures this topic is actually about.
- "visualBrief" then describes the chosen picture, in English.`;

// --------------------------------------------------------------- written modes

async function writtenScript(
  providers: Providers,
  ctx: StageContext,
  topic: TopicInput,
  research: ResearchResult,
  pictures: PictureChoice[] = [],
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
${pictures.length ? `\nPICTURES:\n\n${pictureBlock(pictures)}\n${PICTURE_RULE}\n` : ""}
${
    topic.mode === "story"
      ? STORY_STRUCTURE
      : `Write the script as 6 to 9 narration lines following this beat structure:
  hook -> curiosity -> context -> discovery -> emotion -> surprise -> payoff`
  }

Requirements per line:
- "text": the spoken words, in ${profile.name}. Aim for 6-18 words. The FIRST line
  has under 2 seconds: 5-9 words, opening a loop rather than summarising.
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

  const lines = normalizeLines(payload.lines as ScriptPayload["lines"], research);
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
    ...(line.pictureId ? { pictureId: line.pictureId.trim() } : {}),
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
  pictures: PictureChoice[] = [],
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
  imagery, temple settings, natural landscapes. Never depict written text.${
    pictures.length
      ? `
- "pictureId": the picture from PICTURES that best shows what the verse evokes.
  Copy the id exactly. Never the same picture for two consecutive verses.
  "visualBrief" then describes that picture.

PICTURES:

${pictureBlock(pictures)}`
      : ""
  }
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
      ...(note?.pictureId ? { pictureId: note.pictureId.trim() } : {}),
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
