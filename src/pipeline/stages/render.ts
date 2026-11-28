import { join, relative, basename } from "node:path";
import type { AssembleResult, CaptionResult, CreditEntry, SceneResult, ScriptResult, VisualsResult, VoiceResult } from "../../types.js";
import { languageProfile } from "../../config.js";
import { writeJson } from "../../util/fs.js";
import { stableHash } from "../../util/hash.js";
import { ms } from "../../util/log.js";
import { assembleFinal, pickMusic, renderCover, renderThumbnail } from "../../video/assemble.js";
import { probe } from "../../video/probe.js";
import type { ClipsResult } from "./clips.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

/**
 * Muxes clips, narration, music and captions into the deliverable, in a single
 * encode pass, and writes the asset credits alongside it.
 */
export function renderStage(): StageDef<AssembleResult> {
  return {
    name: "render",
    file: "11-render.json",
    deps: ["scenes", "clips", "captions", "voice", "visuals", "script"],
    configKeys: ["language"],
    version: 3,

    async run(ctx: StageContext, bag: Bag): Promise<AssembleResult> {
      const { scenes } = bag["scenes"] as SceneResult;
      const clips = bag["clips"] as ClipsResult;
      const captions = bag["captions"] as CaptionResult;
      const voice = bag["voice"] as VoiceResult;
      const visuals = bag["visuals"] as VisualsResult;

      const outFile = ctx.path("final.mp4");
      const musicFile = await pickMusic(ctx.runId);

      if (musicFile) ctx.log.info(`music bed: ${basename(musicFile)}`);
      else ctx.log.info("no music in data/music; rendering narration-only");

      const started = Date.now();

      const { plan } = await assembleFinal({
        runDir: ctx.runDir,
        scenes,
        clipFiles: clips.files.map((f) => join(ctx.runDir, f)),
        narrationFile: join(ctx.runDir, voice.file),
        captionsFile: join(ctx.runDir, captions.file),
        musicFile,
        outFile,
      });

      const info = await probe(outFile);

      ctx.log.info(
        `final.mp4 ${info.width}x${info.height} ${info.fps}fps ` +
          `${info.durationSeconds.toFixed(2)}s in ${ms(Date.now() - started)}`,
      );

      // The planner's arithmetic and the actual encode should agree closely; a
      // large gap means the timing model has drifted from what ffmpeg did.
      const drift = Math.abs(info.durationSeconds - plan.totalSeconds);
      if (drift > 0.5) {
        ctx.log.warn(
          `rendered duration ${info.durationSeconds.toFixed(2)}s differs from planned ` +
            `${plan.totalSeconds.toFixed(2)}s by ${drift.toFixed(2)}s`,
        );
      }

      // The cover: the hook's own picture with the title on it. Falls back to a
      // frame from the video if the picture or the font is unavailable.
      const script = bag["script"] as ScriptResult;
      const hookAsset = visuals.assets.find((a) => a.sceneIndex === 0);
      try {
        if (!hookAsset) throw new Error("no picture for the opening scene");
        await renderCover({
          runDir: ctx.runDir,
          imageFile: join(ctx.runDir, hookAsset.file),
          title: script.title,
          fontName: languageProfile(ctx.providers.language).fontName,
          outFile: ctx.path("thumbnail.jpg"),
        });
      } catch (err) {
        ctx.log.warn(`cover not designed, using a frame: ${err instanceof Error ? err.message : String(err)}`);
        await renderThumbnail(outFile, ctx.path("thumbnail.jpg"), Math.min(1.2, info.durationSeconds / 2));
      }

      // Credits are part of the deliverable: every asset is traceable to its
      // source and licence.
      const credits: CreditEntry[] = visuals.assets.map((a) => ({
        sceneIndex: a.sceneIndex,
        title: a.candidate.title,
        creator: a.candidate.creator,
        license: a.candidate.license,
        source: a.candidate.source,
        pageUrl: a.candidate.pageUrl,
      }));
      await writeJson(ctx.path("credits.json"), {
        video: "final.mp4",
        music: musicFile ? basename(musicFile) : null,
        images: credits,
      });

      return {
        file: relative(ctx.runDir, outFile).split("\\").join("/"),
        sceneClips: clips.files,
        durationSeconds: info.durationSeconds,
        width: info.width,
        height: info.height,
        fps: info.fps,
        musicTrack: musicFile ? basename(musicFile) : null,
        fingerprint: stableHash({
          recipes: clips.recipes,
          captions: captions.fingerprint,
          music: musicFile ? basename(musicFile) : null,
        }),
      };
    },
  };
}
