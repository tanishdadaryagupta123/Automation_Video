import type { CameraMove } from "../types.js";

export interface KenBurnsSpec {
  camera: CameraMove;
  durationSeconds: number;
  width: number;
  height: number;
  fps: number;
}

export interface KenBurnsChain {
  /** Complete -vf chain for one scene, from source still to finished frames. */
  filter: string;
  /** Exact output frame count, passed as -frames:v so the clip length is exact. */
  frames: number;
}

/**
 * Overscan: how much larger than the frame the source is cropped before moving.
 * Zooms need only a little headroom; pans need more or the move is imperceptible.
 */
const OVERSCAN: Record<"zoom" | "pan" | "static", number> = {
  zoom: 1.2,
  pan: 1.35,
  static: 1.0,
};

function kindOf(camera: CameraMove): "zoom" | "pan" | "static" {
  if (camera === "static") return "static";
  return camera.startsWith("zoom") ? "zoom" : "pan";
}

/**
 * Build the filter chain that turns one still into a moving scene clip.
 *
 * The source is first scaled to *cover* an overscanned 9:16 box and cropped to
 * exactly that box. That matters: zoompan scales whatever region it crops to the
 * output size, so feeding it a frame that already matches the output aspect ratio
 * is what keeps the move from subtly stretching the picture.
 *
 * Positions are computed from `on` (the output frame index) rather than by
 * accumulating onto `zoom`, because the accumulating form drifts and visibly
 * judders at 1080x1920.
 */
export function kenBurnsChain(spec: KenBurnsSpec): KenBurnsChain {
  const { camera, width, height, fps } = spec;
  const frames = Math.max(2, Math.round(spec.durationSeconds * fps));

  // Progress 0..1 across the clip, clamped so the last frame lands exactly on 1.
  const last = frames - 1;
  const p = `min(1,on/${last})`;

  const over = OVERSCAN[kindOf(camera)];
  const boxW = even(Math.round(width * over));
  const boxH = even(Math.round(height * over));

  // force_original_aspect_ratio=increase scales to cover, then crop trims the
  // overflow, so the picture is never letterboxed or squashed.
  const cover =
    `scale=${boxW}:${boxH}:force_original_aspect_ratio=increase:flags=lanczos,` +
    `crop=${boxW}:${boxH}`;

  const { z, x, y } = move(camera, over, p);

  const zoompan =
    `zoompan=z='${z}':x='${x}':y='${y}':d=${frames}:s=${width}x${height}:fps=${fps}`;

  // A touch of contrast and saturation reads as "graded" rather than flat, and
  // yuv420p is required for H.264 playback on phones.
  const grade = "eq=contrast=1.05:saturation=1.08:gamma=0.99";

  return {
    filter: [cover, zoompan, grade, "format=yuv420p"].join(","),
    frames,
  };
}

interface MoveExprs {
  z: string;
  x: string;
  y: string;
}

/** Centred crop expressions, used on whichever axis is not being panned. */
const CENTER_X = "(iw-iw/zoom)/2";
const CENTER_Y = "(ih-ih/zoom)/2";

function move(camera: CameraMove, over: number, p: string): MoveExprs {
  // Zoom range runs between 1 (whole overscanned box visible) and `over`
  // (cropping exactly one native frame, so the end of a zoom-in is sharpest).
  const span = (over - 1).toFixed(5);
  const peak = over.toFixed(5);

  switch (camera) {
    case "zoom-in":
      return { z: `1+${span}*${p}`, x: CENTER_X, y: CENTER_Y };
    case "zoom-out":
      return { z: `${peak}-${span}*${p}`, x: CENTER_X, y: CENTER_Y };
    case "pan-right":
      return { z: peak, x: `(iw-iw/zoom)*${p}`, y: CENTER_Y };
    case "pan-left":
      return { z: peak, x: `(iw-iw/zoom)*(1-${p})`, y: CENTER_Y };
    case "pan-down":
      return { z: peak, x: CENTER_X, y: `(ih-ih/zoom)*${p}` };
    case "pan-up":
      return { z: peak, x: CENTER_X, y: `(ih-ih/zoom)*(1-${p})` };
    case "static":
      return { z: "1", x: CENTER_X, y: CENTER_Y };
  }
}

/** libx264 with yuv420p requires even dimensions. */
function even(n: number): number {
  return n % 2 === 0 ? n : n + 1;
}

/**
 * Alternate camera moves so consecutive scenes never repeat the same gesture,
 * which is the clearest visual tell of an automated edit.
 */
export function planCameraMoves(count: number): CameraMove[] {
  const cycle: CameraMove[] = [
    "zoom-in",
    "pan-right",
    "zoom-out",
    "pan-left",
    "zoom-in",
    "pan-up",
    "zoom-out",
    "pan-down",
  ];
  return Array.from({ length: count }, (_, i) => cycle[i % cycle.length]!);
}
