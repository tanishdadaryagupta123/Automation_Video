import { describe, expect, it } from "vitest";
import { buildXfadeChain, planXfade, type ScenePlanInput } from "../src/video/xfade.js";
import { video } from "../src/config.js";

/**
 * The xfade compensation is the easiest thing in the pipeline to get subtly
 * wrong: each crossfade shortens the result by its own duration, so without
 * compensation the video drifts shorter than the narration, a little more with
 * every cut. These tests pin the arithmetic.
 */

const scene = (duration: number, transition: ScenePlanInput["transition"] = "fade"): ScenePlanInput => ({
  duration,
  transition,
  transitionSeconds: 0.4,
});

describe("planXfade", () => {
  it("preserves total duration across crossfades", () => {
    const scenes = [scene(5, "cut"), scene(4), scene(6), scene(3)];
    const plan = planXfade(scenes);
    const expected = scenes.reduce((sum, s) => sum + s.duration, 0);

    expect(plan.totalSeconds).toBeCloseTo(expected, 5);
  });

  it("extends every clip except the last by the transition that follows it", () => {
    const plan = planXfade([scene(5, "cut"), scene(4), scene(6)]);

    // Clips 0 and 1 are followed by a 0.4s transition; the last one is not.
    expect(plan.clipDurations[0]).toBeCloseTo(5.4, 5);
    expect(plan.clipDurations[1]).toBeCloseTo(4.4, 5);
    expect(plan.clipDurations[2]).toBeCloseTo(6, 5);
  });

  it("starts each transition exactly on its scene boundary", () => {
    const plan = planXfade([scene(5, "cut"), scene(4), scene(6)]);

    expect(plan.steps).toHaveLength(2);
    expect(plan.steps[0]!.offsetSeconds).toBeCloseTo(5, 5);
    expect(plan.steps[1]!.offsetSeconds).toBeCloseTo(9, 5);
  });

  it("keeps totals exact with many short scenes, where drift would accumulate", () => {
    const scenes = Array.from({ length: 12 }, (_, i) => scene(2.5, i === 0 ? "cut" : "dissolve"));
    const plan = planXfade(scenes);

    expect(plan.totalSeconds).toBeCloseTo(30, 5);
  });

  it("renders a cut as a minimal dissolve rather than a zero-length xfade", () => {
    // xfade rejects duration=0, so "cut" becomes the shortest usable blend.
    const plan = planXfade([scene(5, "cut"), scene(4, "cut")]);

    expect(plan.steps[0]!.durationSeconds).toBeCloseTo(2 / video.fps, 5);
    expect(plan.steps[0]!.durationSeconds).toBeGreaterThan(0);
    expect(plan.totalSeconds).toBeCloseTo(9, 5);
  });

  it("never lets a transition outlast the clips it blends", () => {
    // A 0.4s transition cannot sit between two 0.3s scenes.
    const plan = planXfade([scene(0.3, "cut"), scene(0.3), scene(0.3)]);

    for (const step of plan.steps) {
      expect(step.durationSeconds).toBeLessThanOrEqual(0.3);
    }
  });

  it("handles a single scene with no transitions", () => {
    const plan = planXfade([scene(7, "cut")]);

    expect(plan.steps).toHaveLength(0);
    expect(plan.clipDurations).toEqual([7]);
    expect(plan.totalSeconds).toBeCloseTo(7, 5);
  });

  it("returns an empty plan for no scenes", () => {
    expect(planXfade([])).toEqual({ clipDurations: [], steps: [], totalSeconds: 0 });
  });
});

describe("buildXfadeChain", () => {
  it("chains labels so each xfade consumes the previous output", () => {
    const plan = planXfade([scene(5, "cut"), scene(4), scene(6)]);
    const { filter, outLabel } = buildXfadeChain(plan, ["0:v", "1:v", "2:v"]);

    expect(filter).toContain("[0:v][1:v]xfade");
    expect(filter).toContain("[vx0][2:v]xfade");
    expect(outLabel).toBe("vx");
  });

  it("passes a lone input straight through without an xfade", () => {
    const plan = planXfade([scene(7, "cut")]);
    const { filter, outLabel } = buildXfadeChain(plan, ["0:v"]);

    expect(filter).toBe("");
    expect(outLabel).toBe("0:v");
  });

  it("maps transition names ffmpeg understands", () => {
    const plan = planXfade([scene(5, "cut"), scene(4, "smoothleft")]);
    const { filter } = buildXfadeChain(plan, ["0:v", "1:v"]);

    expect(filter).toContain("transition=smoothleft");
  });
});
