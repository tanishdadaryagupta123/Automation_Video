import { join } from "node:path";
import type {
  AssembleResult,
  CaptionResult,
  FactCheckResult,
  QcCheck,
  QcResult,
  SceneResult,
  ScriptResult,
  TopicInput,
  VisualsResult,
  VoiceResult,
} from "../../types.js";
import { languageProfile } from "../../config.js";
import type { Providers } from "../../providers/index.js";
import { detectBlack, detectSilence, measureLoudness, probe } from "../../video/probe.js";
import {
  checkAssets,
  checkAudioVideoSync,
  checkBlackFrames,
  checkCaptions,
  checkDuration,
  checkFacts,
  checkFormat,
  checkLoudness,
  checkNarrationSilence,
  checkQuotations,
  summarize,
} from "../../qc/checks.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Measures the rendered video and decides whether it is fit to publish.
 *
 * Every check is mechanical: ffprobe and ffmpeg's own analysis filters, plus the
 * fact-check verdicts. The one judgement call -- does the picture match what is
 * being said -- is delegated to the LLM's vision and downgraded to a warning
 * when the provider has no vision support.
 */
export function qcStage(providers: Providers): StageDef<QcResult> {
  return {
    name: "qc",
    file: "12-qc.json",
    deps: ["render", "captions", "factcheck", "visuals", "scenes", "voice", "script", "topic"],
    configKeys: ["llm", "language"],
    version: 3,

    async run(ctx: StageContext, bag: Bag): Promise<QcResult> {
      const render = bag["render"] as AssembleResult;
      const captions = bag["captions"] as CaptionResult;
      const factcheck = bag["factcheck"] as FactCheckResult;
      const visuals = bag["visuals"] as VisualsResult;
      const { scenes } = bag["scenes"] as SceneResult;
      const voice = bag["voice"] as VoiceResult;
      const script = bag["script"] as ScriptResult;

      const videoFile = join(ctx.runDir, render.file);
      const narrationFile = join(ctx.runDir, voice.file);

      const checks: QcCheck[] = [];

      const info = await probe(videoFile);
      checks.push(...checkFormat(info));
      const topic = bag["topic"] as TopicInput | undefined;
      checks.push(checkDuration(info, topic?.targetSeconds));
      checks.push(checkAudioVideoSync(info.durationSeconds, voice.totalSeconds));

      checks.push(checkBlackFrames(await detectBlack(videoFile)));
      checks.push(...checkLoudness(await measureLoudness(videoFile)));
      checks.push(checkNarrationSilence(await detectSilence(narrationFile), voice.totalSeconds));

      checks.push(
        ...checkCaptions(captions.chunks, info.durationSeconds, languageProfile(ctx.providers.language)),
      );
      checks.push(...checkAssets(scenes, visuals.assets));
      checks.push(...checkFacts(factcheck));
      checks.push(...checkQuotations(script.lines, topic?.sourceText ?? ""));

      checks.push(...(await checkVisualMatches(providers, ctx, scenes, visuals, script)));

      const { status, failures, warnings } = summarize(checks);

      for (const c of checks) {
        const line = `${c.status.toUpperCase().padEnd(4)} ${c.label}: ${c.detail}`;
        if (c.status === "fail") ctx.log.error(line);
        else if (c.status === "warn") ctx.log.warn(line);
        else ctx.log.debug(line);
      }

      ctx.log.info(
        `${status} (${checks.filter((c) => c.status === "pass").length} passed, ` +
          `${warnings.length} warnings, ${failures.length} failures)`,
      );

      return { checks, status, failures, warnings };
    },
  };
}

/** Vision calls are independent, so a few run at once to keep QC bearable. */
const VISION_CONCURRENCY = 3;

/**
 * Below this share of scenes matching their narration, the video fails QC.
 * At 0.5 a video with a third of its pictures wrong (6/9) still passed as
 * READY_TO_PUBLISH; viewers notice long before that. 0.8 allows about one
 * odd shot in a short video.
 */
const MIN_VISUAL_MATCH = 0.8;

/**
 * Ask the model whether each scene's image actually illustrates what is being
 * said over it.
 *
 * This is the backstop for the one thing keyword relevance cannot judge: an
 * image whose title matches perfectly but whose content does not. A search for
 * a swimming octopus returned a market tray of dead ones, and a title match on
 * "octopus" returned a yacht of that name; both passed every mechanical check
 * and only this caught them.
 *
 * Reported per scene rather than aggregated, so the review page points at the
 * exact shot to replace.
 */
async function checkVisualMatches(
  providers: Providers,
  ctx: StageContext,
  scenes: SceneResult["scenes"],
  visuals: VisualsResult,
  script: ScriptResult,
): Promise<QcCheck[]> {
  const vision = providers.llm.vision?.bind(providers.llm);

  if (!vision) {
    return [
      {
        id: "visual.match",
        label: "Visuals match narration",
        status: "warn",
        detail: `not checked: the ${providers.llm.name} provider has no vision support`,
      },
    ];
  }

  const jobs = scenes.flatMap((scene) => {
    const asset = visuals.assets.find((a) => a.sceneIndex === scene.index);
    if (!asset) return [];
    const line = script.lines.find((l) => l.id === scene.lineIds[0]);
    return [{ scene, asset, spoken: line?.text ?? script.title }];
  });

  if (!jobs.length) {
    return [
      { id: "visual.match", label: "Visuals match narration", status: "warn", detail: "no scenes to check" },
    ];
  }

  const results = await mapWithConcurrency(jobs, VISION_CONCURRENCY, async (job): Promise<QcCheck> => {
    const id = `visual.scene.${job.scene.index}`;
    const label = `Scene ${job.scene.index} matches narration`;

    try {
      const answer = await vision({
        imagePath: join(ctx.runDir, job.asset.file),
        prompt:
          `This image is on screen while the narrator says: "${job.spoken}"\n\n` +
          `For reference, the shot was requested as: "${job.scene.visualBrief}"\n\n` +
          "Judge only whether an ordinary viewer would accept this image over that " +
          "narration without being confused or misled.\n\n" +
          "Answer NO only for a real problem: the wrong subject, the wrong period or " +
          "place, unreadable or garbled content, or visible text and watermarks.\n" +
          "Answer YES if it works for the line, even when it differs from the " +
          "requested framing, lighting, composition or incidental details. The brief " +
          "is a starting point, not a specification.\n\n" +
          "Reply YES or NO on the first line, then one short sentence of reasoning.",
        label: `visual-match-${job.scene.index}`,
      });

      const negative = /^\s*no\b/i.test(answer.trim());
      return {
        id,
        label,
        status: negative ? "warn" : "pass",
        detail: answer.trim().slice(0, 240).replace(/\s+/g, " "),
      };
    } catch (err) {
      return {
        id,
        label,
        status: "warn",
        detail: `check failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  });

  const mismatched = results.filter((r) => r.status === "warn").length;
  const matched = results.length - mismatched;
  ctx.log.info(`visual match: ${matched}/${results.length} scenes look right`);

  // One odd shot is a judgement call for the reviewer. Most of the video
  // showing the wrong thing is not: a render scored 0 of 9 was once stamped
  // READY_TO_PUBLISH because every mismatch was only a warning.
  const failing = results.length >= 3 && matched / results.length < MIN_VISUAL_MATCH;
  const overall: QcCheck = {
    id: "visual.overall",
    label: "Pictures follow the narration",
    status: failing ? "fail" : "pass",
    detail: failing
      ? `only ${matched} of ${results.length} scenes illustrate what is being said`
      : `${matched} of ${results.length} scenes`,
  };

  return [...results, overall];
}

/** Run an async mapper over items, at most `limit` in flight, preserving order. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await fn(items[index]!);
    }
  });

  await Promise.all(workers);
  return results;
}
