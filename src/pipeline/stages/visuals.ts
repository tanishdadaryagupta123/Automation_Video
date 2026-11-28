import { join, relative, extname } from "node:path";
import { copyFile, rm } from "node:fs/promises";
import type {
  AlignResult,
  MediaCandidate,
  SceneAsset,
  SceneResult,
  ScriptResult,
  VisualsResult,
} from "../../types.js";
import type { Providers } from "../../providers/index.js";
import { keywordsFromBrief } from "../../providers/media/types.js";
import { matchSubjects } from "../../providers/media/library.js";
import { paths } from "../../config.js";
import { ensureDir, exists } from "../../util/fs.js";
import { shortId } from "../../util/hash.js";
import { chunkPromptSchema, visualAssignmentSchema } from "../schemas.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * A candidate at or above this is treated as a real match; below it, the search
 * keeps broadening before settling.
 */
const GOOD_ENOUGH = 0.45;

/**
 * Candidates offered to the model per scene.
 *
 * Large enough to show a whole curated subject at once. At six, each scene saw
 * only a rotating window of its subject, and the two paintings that actually
 * depict the Gita dialogue were hidden from the very scenes that needed them.
 */
const SHORTLIST = 14;

interface SceneCandidates {
  sceneIndex: number;
  spoken: string;
  brief: string;
  candidates: MediaCandidate[];
}

/**
 * Chooses and downloads one image per scene.
 *
 * Runs in three phases rather than scene-by-scene: shortlist candidates for
 * every scene, let the model assign them against what is actually being said,
 * then download. Choosing per scene in isolation cannot avoid putting the same
 * picture twice, and cannot weigh "which of these six best fits this line".
 */
export function visualsStage(providers: Providers): StageDef<VisualsResult> {
  return {
    name: "visuals",
    file: "08-visuals.json",
    deps: ["scenes", "script", "align"],
    configKeys: ["media", "imageStyle", "llm"],
    version: 6,

    async run(ctx: StageContext, bag: Bag): Promise<VisualsResult> {
      const { scenes: plannedScenes } = bag["scenes"] as SceneResult;
      const script = bag["script"] as ScriptResult;

      // Pictures painted to order get a description written for each chunk's
      // own words, rather than one brief shared by every chunk of a line.
      const chunkBriefs =
        providers.media.name === "gpu"
          ? await writeChunkPrompts(providers, ctx, plannedScenes, script, bag["align"] as AlignResult)
          : new Map<number, string>();
      const scenes = plannedScenes.map((s) =>
        chunkBriefs.has(s.index) ? { ...s, visualBrief: chunkBriefs.get(s.index)! } : s,
      );

      const assetsDir = ctx.path("08-assets");
      // Clear first: a re-run may pick a file with a different extension, which
      // would otherwise leave the previous image orphaned in the run directory.
      await rm(assetsDir, { recursive: true, force: true });
      await ensureDir(assetsDir);
      await ensureDir(paths.cache);

      const lineById = new Map(script.lines.map((l) => [l.id, l]));

      // What this video is mostly about. An unmatched scene falls back to this
      // rather than to a general pool, so it stays inside the video's own cast.
      const fallbackHint = dominantSubject(scenes.map((s) => s.visualBrief));
      if (fallbackHint) ctx.log.debug(`fallback subject for unmatched scenes: ${fallbackHint}`);

      // --- phase 1: shortlist ------------------------------------------
      const shortlists: SceneCandidates[] = [];

      for (const scene of scenes) {
        // Only a line's first scene takes its chosen picture; a long line
        // split across two scenes would otherwise show it twice in a row.
        const line = lineById.get(scene.lineIds[0] ?? "");
        const previous = scenes.find((s) => s.index === scene.index - 1);
        const firstOfLine = previous?.lineIds[0] !== scene.lineIds[0];
        const pinnedId = firstOfLine ? line?.pictureId : undefined;

        const candidates = await shortlistFor(providers, ctx, scene, script, fallbackHint, pinnedId);
        shortlists.push({
          sceneIndex: scene.index,
          spoken: lineById.get(scene.lineIds[0] ?? "")?.text ?? script.title,
          brief: scene.visualBrief,
          candidates,
        });
      }

      // --- phase 2: assign ---------------------------------------------
      const chosen = await assignByMeaning(providers, ctx, shortlists);

      // Generate every chosen made-to-order frame in one batch before any
      // download. A failure here is not fatal: download() retries per scene
      // and falls back to the next candidate.
      if (providers.media.prepare) {
        await providers.media.prepare([...chosen.values()]).catch((err: unknown) => {
          ctx.log.warn(`batch generation failed, falling back per scene: ${describe(err)}`);
        });
      }

      // --- phase 3: fetch ----------------------------------------------
      const assets: SceneAsset[] = [];
      const rejected: Record<number, MediaCandidate[]> = {};

      for (const entry of shortlists) {
        const preferred = chosen.get(entry.sceneIndex);
        const ordered = [
          ...(preferred ? [preferred] : []),
          ...entry.candidates.filter((c) => c.id !== preferred?.id),
        ];

        if (!ordered.length) {
          throw new Error(
            `scene ${entry.sceneIndex}: no usable image for "${entry.brief.slice(0, 60)}". ` +
              "Try a more concrete visual brief, or run with --providers mock.",
          );
        }

        const asset = await fetchFirstUsable(
          providers, ctx, entry.sceneIndex, assetsDir, ordered, entry.brief,
        );
        rejected[entry.sceneIndex] = entry.candidates
          .filter((c) => c.id !== asset.candidate.id)
          .slice(0, 6);
        assets.push(chunkBriefs.has(entry.sceneIndex) ? { ...asset, brief: entry.brief } : asset);
      }

      const bySource = new Map<string, number>();
      for (const a of assets) {
        const key = a.candidate.source.split("/")[0]!;
        bySource.set(key, (bySource.get(key) ?? 0) + 1);
      }
      ctx.log.info(
        `${assets.length} images: ` + [...bySource].map(([k, v]) => `${v} ${k}`).join(", "),
      );

      return { provider: providers.media.name, assets, rejected };
    },
  };
}

/**
 * Write one picture description per chunk, from exactly the words spoken
 * during that chunk.
 *
 * Every character is described in full in every prompt (the image model has
 * no memory between frames), using one fixed look per character so Krishna
 * looks like the same Krishna from the first chunk to the last.
 *
 * Falls back to the line's own brief when there is no model or the call fails.
 */
async function writeChunkPrompts(
  providers: Providers,
  ctx: StageContext,
  scenes: SceneResult["scenes"],
  script: ScriptResult,
  align: AlignResult,
): Promise<Map<number, string>> {
  const lineById = new Map(script.lines.map((l) => [l.id, l]));

  const block = scenes
    .map((s) => {
      const spoken = align.words
        .filter((w) => w.start >= s.start - 0.05 && w.start < s.end)
        .map((w) => w.text)
        .join(" ")
        .trim();
      const line = lineById.get(s.lineIds[0] ?? "");
      return (
        `CHUNK ${s.index} (${s.duration.toFixed(1)}s)\n` +
        `  spoken now: "${spoken || line?.text || ""}"\n` +
        `  full line: "${line?.text ?? ""}"\n` +
        `  writer's idea: ${s.visualBrief}`
      );
    })
    .join("\n\n");

  const prompt = `This narrated short video is titled "${script.title}".
Its narration is split into chunks; each chunk gets its own painted picture.

${block}

Write one English picture description per chunk for an image model.

Rules:
- Show what is being said IN THAT CHUNK, as one concrete visible moment:
  who is there, what they are doing, where, the light and mood. The
  narration may be in Hindi; describe the picture in English.
- First define a "cast": one fixed look for every recurring figure (skin
  colour, clothing, crown, ornaments, age, weapon). Then, in every chunk
  prompt where that figure appears, copy their look in full, word for word,
  so every picture shows the same person.
- Follow traditional iconography exactly (for example Krishna: blue skin,
  peacock-feather crown, yellow silk dhoti; Hanuman: monkey face, mace).
- Fully clothed, reverent and dignified. No gore, no nudity.
- Vary the framing between neighbouring chunks (wide shot, medium shot,
  close-up on hands or face, landscape) so the edit does not feel static.
- Describe a single image, not a sequence. No text, letters or captions in it.
- 40 to 90 words per prompt.

Return JSON: {"cast":[{"name":"...","look":"..."}],"chunks":[{"sceneIndex":0,"prompt":"..."}]}`;

  const out = new Map<number, string>();
  try {
    const payload = await providers.llm.json({
      system:
        "You are the art director of a devotional short video. You turn each chunk of " +
        "narration into a precise, consistent picture description for an image model.",
      prompt,
      schema: chunkPromptSchema,
      label: "chunk-prompts",
    });
    const known = new Set(scenes.map((s) => s.index));
    for (const c of payload.chunks) if (known.has(c.sceneIndex)) out.set(c.sceneIndex, c.prompt.trim());
    if (payload.cast?.length) ctx.note("cast", payload.cast);
    ctx.log.info(`wrote ${out.size}/${scenes.length} chunk picture descriptions`);
  } catch (err) {
    ctx.log.warn(`could not write chunk pictures, using each line's brief: ${describe(err)}`);
  }
  return out;
}

/** Collect candidates for one scene, broadening the query until something fits. */
async function shortlistFor(
  providers: Providers,
  ctx: StageContext,
  scene: SceneResult["scenes"][number],
  script: ScriptResult,
  fallbackHint: string | undefined,
  pinnedId?: string,
): Promise<MediaCandidate[]> {
  const queries = buildQueries(scene.visualBrief, script.title);
  const seen = new Map<string, MediaCandidate>();

  for (const keywords of queries) {
    const found = await providers.media
      .search({
        brief: scene.visualBrief,
        keywords,
        limit: SHORTLIST,
        variant: scene.index,
        fallbackHint,
        pinnedId,
      })
      .catch((err: unknown) => {
        ctx.log.warn(`scene ${scene.index} search failed: ${describe(err)}`);
        return [] as MediaCandidate[];
      });

    for (const c of found) if (!seen.has(c.id)) seen.set(c.id, c);

    // Stop broadening once there is something genuinely relevant to offer.
    if (found.some((c) => c.score >= GOOD_ENOUGH)) break;
  }

  // Preserve the provider's own ordering rather than re-sorting by score.
  // The provider has already ranked for relevance *and* visual style, and
  // re-sorting on score alone promoted high-resolution photographs above
  // paintings -- which then reached the model and broke the painted look.
  return [...seen.values()].slice(0, SHORTLIST);
}

/**
 * Ask the model which shortlisted artwork belongs under each line.
 *
 * Falls back to the highest-scoring candidate when there is no model or the
 * call fails, so this improves the result without ever being load-bearing.
 */
async function assignByMeaning(
  providers: Providers,
  ctx: StageContext,
  shortlists: SceneCandidates[],
): Promise<Map<number, MediaCandidate>> {
  const chosen = new Map<number, MediaCandidate>();
  const byId = new Map(shortlists.flatMap((s) => s.candidates.map((c) => [c.id, c] as const)));

  // A frame painted from the scene's own brief is the intended picture by
  // construction; offering it to the model alongside archive art only invites
  // it to trade the specific moment for a generic portrait.
  for (const s of shortlists) {
    const first = s.candidates[0];
    if (first?.madeToOrder || first?.pinned) chosen.set(s.sceneIndex, first);
  }

  const decidable = shortlists.filter((s) => !chosen.has(s.sceneIndex) && s.candidates.length > 1);

  if (!decidable.length) {
    for (const s of shortlists) {
      if (!chosen.has(s.sceneIndex) && s.candidates[0]) chosen.set(s.sceneIndex, s.candidates[0]);
    }
    return chosen;
  }

  const block = decidable
    .map(
      (s) =>
        `SCENE ${s.sceneIndex}\n` +
        `  narration: "${s.spoken}"\n` +
        `  wanted: ${s.brief}\n` +
        s.candidates.map((c) => `  - ${c.id} :: ${c.title}`).join("\n"),
    )
    .join("\n\n");

  const prompt = `Assign one artwork to each scene.

${block}

Rules:
- Choose the artwork that depicts what the narration is ACTUALLY SAYING at that
  moment, not merely the same character. A picture of a deity performing a
  specific deed does not fit a line that is a prayer or a general description.
- Prefer an artwork whose described scene matches the sense of the line.
- Prefer a different artwork for every scene. But a well-fitting artwork used
  twice is far better than one that does not fit: you MAY reuse a candidateId,
  provided the two scenes are not next to each other.
- Never choose an artwork whose subject is unrelated to the line just to avoid
  repeating one.
- "candidateId" must be copied exactly from the list offered for that scene.

Return JSON: {"assignments":[{"sceneIndex":0,"candidateId":"...","reason":"..."}]}`;

  try {
    const payload = await providers.llm.json({
      system:
        "You are a picture editor choosing artwork for a narrated short video. " +
        "You match images to the meaning of the spoken line.",
      prompt,
      schema: visualAssignmentSchema,
      label: "visual-assign",
    });

    for (const a of [...payload.assignments].sort((x, y) => x.sceneIndex - y.sceneIndex)) {
      const fixed = chosen.get(a.sceneIndex);
      if (fixed?.madeToOrder || fixed?.pinned) continue;
      const candidate = byId.get(a.candidateId);
      const scene = shortlists.find((s) => s.sceneIndex === a.sceneIndex);
      // Only honour a pick that was actually offered for that scene.
      if (!candidate || !scene?.candidates.some((c) => c.id === a.candidateId)) continue;
      // Reuse is allowed, but never back to back: the same picture across a
      // cut reads as a stuck frame.
      if (chosen.get(a.sceneIndex - 1)?.id === candidate.id) continue;
      chosen.set(a.sceneIndex, candidate);
    }

    ctx.log.info(`matched ${chosen.size}/${shortlists.length} scenes to artwork by meaning`);
  } catch (err) {
    ctx.log.warn(`could not match artwork by meaning, using ranking: ${describe(err)}`);
  }

  // Anything the model skipped keeps the best-ranked candidate, preferring one
  // not used anywhere and never repeating the shot on either side of it.
  const used = new Set([...chosen.values()].map((c) => c.id));
  for (const s of shortlists) {
    if (chosen.has(s.sceneIndex)) continue;
    const neighbours = new Set(
      [chosen.get(s.sceneIndex - 1)?.id, chosen.get(s.sceneIndex + 1)?.id].filter(Boolean),
    );
    const pick =
      s.candidates.find((c) => !used.has(c.id)) ??
      s.candidates.find((c) => !neighbours.has(c.id)) ??
      s.candidates[0];
    if (pick) {
      used.add(pick.id);
      chosen.set(s.sceneIndex, pick);
    }
  }

  return chosen;
}

/**
 * Download the first candidate that works.
 *
 * A single rate-limited or dead URL must not throw away a run that has already
 * paid for script, voice and alignment.
 */
async function fetchFirstUsable(
  providers: Providers,
  ctx: StageContext,
  sceneIndex: number,
  assetsDir: string,
  ordered: MediaCandidate[],
  brief: string,
): Promise<SceneAsset> {
  const failures: string[] = [];

  for (const candidate of ordered.slice(0, 5)) {
    const ext = pickExtension(candidate.url);
    const cached = join(paths.cache, `${shortId(candidate.url)}${ext}`);

    try {
      if (!(await exists(cached))) {
        await providers.media.download(candidate, cached);
      }

      // A generated frame was never seen by a human. Check it before it can
      // reach a devotional video: the small local model once painted a nude
      // figure for "a palm-leaf manuscript of the Gita".
      if (candidate.madeToOrder) {
        const verdict = await screenGenerated(providers, cached, brief);
        if (!verdict.ok) {
          await rm(cached, { force: true });
          throw new Error(`generated frame rejected: ${verdict.reason}`);
        }
      }
      // Copy into the run so a run directory is self-contained and the review
      // page can serve it without reaching outside.
      const local = join(assetsDir, `scene-${String(sceneIndex).padStart(2, "0")}${ext}`);
      await copyFile(cached, local);

      ctx.log.debug(
        `scene ${sceneIndex}: ${candidate.source} ${candidate.width}x${candidate.height} ` +
          `[${candidate.license}] ${candidate.title.slice(0, 50)}`,
      );

      return {
        sceneIndex,
        file: relative(ctx.runDir, local).split("\\").join("/"),
        candidate,
      };
    } catch (err) {
      failures.push(`${candidate.id}: ${describe(err)}`);
      ctx.log.warn(
        `scene ${sceneIndex}: ${candidate.id} unavailable (${describe(err).slice(0, 80)}), trying next`,
      );
    }
  }

  throw new Error(
    `scene ${sceneIndex}: every candidate failed to download\n  ${failures.join("\n  ")}`,
  );
}

/**
 * Accept a generated frame only if it is decent and shows the asked-for
 * subject. Without a vision-capable model nothing can be checked, so generated
 * frames are refused outright rather than trusted.
 */
export async function screenGenerated(
  providers: Providers,
  file: string,
  brief: string,
): Promise<{ ok: boolean; reason: string }> {
  const vision = providers.llm.vision?.bind(providers.llm);
  if (!vision) return { ok: false, reason: "no vision model to check generated images" };

  const answer = await vision({
    imagePath: file,
    label: "generated-screen",
    prompt: [
      "This AI-generated image is for a Hindu devotional video. It was asked to show:",
      `"${brief}"`,
      "",
      "Answer REJECT if ANY of these is true:",
      "- any nudity, exposed breasts, sexualised or suggestive depiction",
      "- gore or anything disrespectful",
      "- visible letters, writing, signatures or watermarks",
      "- the main subject is not what was asked (e.g. a woman instead of a warrior, a person instead of an object)",
      "- distorted faces or bodies",
      "Otherwise answer ACCEPT.",
      "",
      "First line: ACCEPT or REJECT. Then one short reason.",
    ].join("\n"),
  }).catch((err: unknown) => `REJECT check failed: ${describe(err)}`);

  const ok = /^\s*accept/i.test(answer.trim());
  return { ok, reason: answer.trim().replace(/\s+/g, " ").slice(0, 160) };
}

/**
 * Progressively broader keyword sets. The first is the full brief; later ones
 * drop to the most distinctive terms, then to the video's subject, so a scene
 * always finds something rather than failing the run.
 */
function buildQueries(brief: string, title: string): string[][] {
  // Four keywords is about the limit before these archives start returning
  // tangential results for an over-specified query.
  const full = keywordsFromBrief(brief, 4);
  const queries: string[][] = [];

  if (full.length) queries.push(full);
  if (full.length > 2) queries.push(full.slice(0, 2));
  if (full.length > 1) queries.push(full.slice(0, 1));

  const titleWords = keywordsFromBrief(title, 3);
  if (titleWords.length) queries.push(titleWords);

  // Deduplicate identical keyword sets so we do not repeat a failed search.
  const seen = new Set<string>();
  return queries.filter((q) => {
    const key = q.join(" ");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The subject named most often across the whole video.
 *
 * Uses the curated library's own vocabulary, since the hint has to name one of
 * its subjects to be useful. Providers that do not recognise it ignore it.
 */
function dominantSubject(briefs: string[]): string | undefined {
  const counts = new Map<string, number>();

  for (const brief of briefs) {
    // Only the most specific match per brief, so settings mentioned in passing
    // do not outvote the deity the video is actually about.
    const [primary] = matchSubjects(brief);
    if (primary) counts.set(primary, (counts.get(primary) ?? 0) + 1);
  }

  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  return ranked[0]?.[0];
}

function pickExtension(url: string): string {
  const ext = extname(url.split("?")[0] ?? "").toLowerCase();
  return /^\.(jpe?g|png|webp)$/.test(ext) ? ext : ".jpg";
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
