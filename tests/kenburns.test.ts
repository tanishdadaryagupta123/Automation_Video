import { describe, expect, it } from "vitest";
import { kenBurnsChain, planCameraMoves } from "../src/video/kenburns.js";
import { video } from "../src/config.js";

const spec = (camera: Parameters<typeof kenBurnsChain>[0]["camera"], seconds = 4) => ({
  camera,
  durationSeconds: seconds,
  width: video.width,
  height: video.height,
  fps: video.fps,
});

describe("kenBurnsChain", () => {
  it("produces exactly the frames the duration implies", () => {
    expect(kenBurnsChain(spec("zoom-in", 4)).frames).toBe(120);
    expect(kenBurnsChain(spec("zoom-in", 2.5)).frames).toBe(75);
  });

  it("always yields at least two frames, since zoompan needs a range", () => {
    expect(kenBurnsChain(spec("zoom-in", 0.001)).frames).toBeGreaterThanOrEqual(2);
  });

  it("outputs at the target resolution", () => {
    expect(kenBurnsChain(spec("zoom-in")).filter).toContain(`s=${video.width}x${video.height}`);
  });

  it("scales to cover and crops, so the picture is never letterboxed or squashed", () => {
    const { filter } = kenBurnsChain(spec("pan-right"));

    expect(filter).toContain("force_original_aspect_ratio=increase");
    expect(filter).toContain("crop=");
  });

  it("crops to an overscanned box with the same 9:16 aspect as the output", () => {
    // Feeding zoompan a frame that already matches the output aspect is what
    // stops the move from subtly stretching the image.
    const { filter } = kenBurnsChain(spec("zoom-in"));
    const crop = filter.match(/crop=(\d+):(\d+)/);

    expect(crop).not.toBeNull();
    const w = Number(crop![1]);
    const h = Number(crop![2]);
    expect(w / h).toBeCloseTo(video.width / video.height, 2);
    expect(w).toBeGreaterThan(video.width);
  });

  it("gives pans more headroom than zooms, or the movement is imperceptible", () => {
    const zoomW = Number(kenBurnsChain(spec("zoom-in")).filter.match(/crop=(\d+):/)![1]);
    const panW = Number(kenBurnsChain(spec("pan-right")).filter.match(/crop=(\d+):/)![1]);

    expect(panW).toBeGreaterThan(zoomW);
  });

  it("emits even dimensions, which libx264 with yuv420p requires", () => {
    const [, w, h] = kenBurnsChain(spec("pan-up")).filter.match(/crop=(\d+):(\d+)/)!;

    expect(Number(w) % 2).toBe(0);
    expect(Number(h) % 2).toBe(0);
  });

  it("drives motion from the frame index rather than accumulating onto zoom", () => {
    // The accumulating form (z='zoom+0.001') visibly judders at 1080x1920.
    const { filter } = kenBurnsChain(spec("zoom-in"));

    expect(filter).toContain("on/");
    expect(filter).not.toMatch(/z='zoom\+/);
  });

  it("zooms in and out between the same bounds, in opposite directions", () => {
    const zoomIn = kenBurnsChain(spec("zoom-in")).filter.match(/z='([^']+)'/)![1]!;
    const zoomOut = kenBurnsChain(spec("zoom-out")).filter.match(/z='([^']+)'/)![1]!;

    expect(zoomIn.startsWith("1+")).toBe(true);
    expect(zoomOut.startsWith("1.2")).toBe(true);
  });

  it("holds a static shot still", () => {
    expect(kenBurnsChain(spec("static")).filter).toContain("z='1'");
  });

  it("pans horizontally without drifting vertically, and vice versa", () => {
    const right = kenBurnsChain(spec("pan-right")).filter;
    const down = kenBurnsChain(spec("pan-down")).filter;

    expect(right).toContain("y='(ih-ih/zoom)/2'");
    expect(down).toContain("x='(iw-iw/zoom)/2'");
  });

  it("ends in a pixel format phones can decode", () => {
    expect(kenBurnsChain(spec("zoom-in")).filter.endsWith("format=yuv420p")).toBe(true);
  });
});

describe("planCameraMoves", () => {
  it("never repeats the same move twice in a row", () => {
    const moves = planCameraMoves(8);

    for (let i = 1; i < moves.length; i++) {
      expect(moves[i]).not.toBe(moves[i - 1]);
    }
  });

  it("returns one move per scene", () => {
    expect(planCameraMoves(5)).toHaveLength(5);
    expect(planCameraMoves(0)).toHaveLength(0);
  });
});
