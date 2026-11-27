import { join, relative } from "node:path";
import type { SceneResult, VisualsResult } from "../../types.js";
import { ensureDir } from "../../util/fs.js";
import { montage } from "../../config.js";
import { renderMontageClip, renderSceneClip } from "../../video/assemble.js";
import { pickMontageImages } from "../../video/montage.js";
import { planXfade } from "../../video/xfade.js";
import { ms } from "../../util/log.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

export interface ClipsResult {
  /** Paths relative to the run directory, in scene order. */
  files: string[];
  frames: number[];
  /**
   * How each clip was made: its source images and treatment.
   *
   * The render stage keys its cache on this stage's output. File names, frame
   * counts and durations are identical whether the opening is a montage or a
   * single still, so without this a changed clip left the key untouched and
   * the old video was silently kept.
   */
  recipes: string[];
  /** Length each clip was rendered at, including its transition overlap. */
  durations: number[];
}

/**
 * Renders each scene still into a moving clip.
 *
 * Separate from the final mux on purpose: this is the slow part, so re-rendering
 * only the mux after a caption or audio change saves minutes per iteration.
 */
export function clipsStage(): StageDef<ClipsResult> {
  return {
    name: "clips",
    file: "10-clips.json",
    deps: ["scenes", "visuals"],
    configKeys: [],
    version: 3,

    async run(ctx: StageContext, bag: Bag): Promise<ClipsResult> {
      const { scenes } = bag["scenes"] as SceneResult;
      const { assets } = bag["visuals"] as VisualsResult;

      const dir = ctx.path("10-clips");
      await ensureDir(dir);

      const assetBySceneIndex = new Map(assets.map((a) => [a.sceneIndex, a]));

      // Clip lengths must come from the same planner the mux uses, or the
      // crossfades will not line up with the audio.
      const plan = planXfade(scenes);

      const files: string[] = [];
      const frames: number[] = [];
      const recipes: string[] = [];
      const started = Date.now();

      // Images from across the whole video, for the opening preview.
      const allImages = scenes
        .map((s) => assetBySceneIndex.get(s.index))
        .filter((a): a is NonNullable<typeof a> => Boolean(a))
        .map((a) => join(ctx.runDir, a.file));

      for (const scene of scenes) {
        const asset = assetBySceneIndex.get(scene.index);
        if (!asset) throw new Error(`scene ${scene.index} has no image`);

        const outFile = join(dir, `scene-${String(scene.index).padStart(2, "0")}.mp4`);
        const clipDuration = plan.clipDurations[scene.index]!;

        // The opening shot becomes a rapid preview of the whole video.
        const openWithMontage =
          montage.enabled &&
          scene.index === 0 &&
          scene.duration >= montage.minSceneSeconds &&
          allImages.length >= 3;

        const { frames: n } = openWithMontage
          ? await renderMontageClip({
              imageFiles: pickMontageImages(allImages, montage.shots),
              outFile,
              durationSeconds: clipDuration,
            })
          : await renderSceneClip({
              imageFile: join(ctx.runDir, asset.file),
              outFile,
              camera: scene.camera,
              durationSeconds: clipDuration,
            });

        if (openWithMontage) {
          ctx.log.info(
            `opening preview: ${Math.min(montage.shots, allImages.length)} flashes ` +
              `over ${clipDuration.toFixed(1)}s`,
          );
        }

        files.push(relative(ctx.runDir, outFile).split("\\").join("/"));
        frames.push(n);
        recipes.push(
          openWithMontage
            ? `montage:${pickMontageImages(allImages, montage.shots).map((f) => relative(ctx.runDir, f)).join("|")}`
            : `${scene.camera}:${asset.file}`,
        );

        ctx.log.debug(
          `scene ${scene.index} ${scene.camera} ${clipDuration.toFixed(2)}s (${n} frames)`,
        );
      }

      ctx.log.info(`${files.length} scene clips rendered in ${ms(Date.now() - started)}`);

      return { files, frames, durations: plan.clipDurations, recipes };
    },
  };
}
