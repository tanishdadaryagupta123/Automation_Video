import { describe, expect, it } from "vitest";
import { fitFilter, motionConfig, motionPrompt, NEGATIVE_PROMPT } from "../src/video/animate.js";

describe("motionConfig", () => {
  it("defaults to automatic Wan animation", () => {
    expect(motionConfig({})).toEqual({ mode: "auto", model: "wan", steps: 30 });
  });
  it("rejects unknown values", () => {
    expect(() => motionConfig({ MOTION: "fast" })).toThrow();
    expect(() => motionConfig({ ANIMATE_MODEL: "sora" })).toThrow();
  });
});

describe("motionPrompt", () => {
  it("keeps the brief first and asks for gentle motion", () => {
    const p = motionPrompt("Krishna driving the chariot at dawn.");
    expect(p.startsWith("Krishna driving the chariot at dawn")).toBe(true);
    expect(p).toMatch(/gently/);
    expect(NEGATIVE_PROMPT).toMatch(/nudity/);
  });
});

describe("fitFilter", () => {
  it("covers the vertical frame and holds the last frame", () => {
    const f = fitFilter(1.2, 4.5);
    expect(f).toContain("setpts=1.2000*PTS");
    expect(f).toContain("crop=1080:1920");
    expect(f).toContain("tpad=stop_mode=clone:stop_duration=6");
  });
});
