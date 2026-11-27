import { video } from "../config.js";

export interface MontageShot {
  /** Absolute path to the still. */
  imageFile: string;
  frames: number;
}

export interface MontagePlan {
  shots: MontageShot[];
  totalFrames: number;
}

/**
 * Minimum frames per flash. Below about 4 frames at 30fps a shot reads as a
 * glitch rather than an image, and heavy compression smears it anyway.
 */
const MIN_SHOT_FRAMES = 4;

/**
 * Plan an opening montage: a fast preview of the whole video, so a viewer sees
 * what is coming before deciding to scroll on.
 *
 * The montage occupies exactly the opening scene's own duration rather than
 * being prepended. That keeps every downstream timing untouched -- xfade
 * offsets, caption times and the narration track are all computed against a
 * timeline this must not move.
 */
export function planMontage(images: string[], totalFrames: number): MontagePlan {
  if (images.length === 0 || totalFrames <= 0) return { shots: [], totalFrames: 0 };

  // Use as many images as will each get a readable hold, newest ideas first.
  const maxShots = Math.max(1, Math.floor(totalFrames / MIN_SHOT_FRAMES));
  const chosen = images.slice(0, Math.min(images.length, maxShots));

  const base = Math.floor(totalFrames / chosen.length);
  const remainder = totalFrames - base * chosen.length;

  // Spread the remainder over the first shots so the total is exact: the clip
  // has to be frame-for-frame the length the timeline expects.
  const shots = chosen.map((imageFile, i) => ({
    imageFile,
    frames: base + (i < remainder ? 1 : 0),
  }));

  return { shots, totalFrames };
}

/**
 * Build the filter_complex for the montage.
 *
 * Each shot is scaled to cover the frame and given a small push-in, so the
 * sequence has motion rather than reading as a slideshow of stills.
 */
export function buildMontageFilter(plan: MontagePlan): string {
  const { width, height, fps } = video;

  // A little overscan to push into; less than a normal Ken Burns move because
  // these shots are far too short for a large gesture to register.
  const boxW = even(Math.round(width * 1.12));
  const boxH = even(Math.round(height * 1.12));

  const parts = plan.shots.map((shot, i) => {
    const last = Math.max(1, shot.frames - 1);
    return (
      `[${i}:v]scale=${boxW}:${boxH}:force_original_aspect_ratio=increase:flags=lanczos,` +
      // Cover-scaling leaves each still with a fractionally different sample
      // aspect ratio, and concat rejects inputs whose SAR differs at all.
      `crop=${boxW}:${boxH},setsar=1,` +
      `zoompan=z='1+0.06*min(1,on/${last})':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2'` +
      `:d=${shot.frames}:s=${width}x${height}:fps=${fps},` +
      `eq=contrast=1.06:saturation=1.1,setsar=1,format=yuv420p[m${i}]`
    );
  });

  const inputs = plan.shots.map((_, i) => `[m${i}]`).join("");
  parts.push(`${inputs}concat=n=${plan.shots.length}:v=1:a=0[mout]`);

  return parts.join(";");
}

/** libx264 with yuv420p requires even dimensions. */
function even(n: number): number {
  return n % 2 === 0 ? n : n + 1;
}

/**
 * Choose which images preview the video.
 *
 * Takes them spread across the running order rather than the first few, so the
 * flash shows the whole story -- including its ending -- which is the point of
 * previewing it at all.
 */
export function pickMontageImages(allSceneImages: string[], want: number): string[] {
  if (allSceneImages.length <= want) return [...allSceneImages];

  const step = allSceneImages.length / want;
  const picked: string[] = [];

  for (let i = 0; i < want; i++) {
    const image = allSceneImages[Math.floor(i * step)];
    if (image && !picked.includes(image)) picked.push(image);
  }

  // Always end the preview on the final image: the payoff is the strongest
  // reason to keep watching.
  const lastImage = allSceneImages.at(-1);
  if (lastImage && !picked.includes(lastImage)) picked[picked.length - 1] = lastImage;

  return picked;
}
