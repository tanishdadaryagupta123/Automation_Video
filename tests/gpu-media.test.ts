import { describe, expect, it } from "vitest";
import { sceneLimits } from "../src/pipeline/stages/scenes.js";
import { buildGpuPrompt, gpuGenMedia } from "../src/providers/media/gpu.js";
import { timing } from "../src/config.js";

describe("sceneLimits", () => {
  it("keeps chunks within one AI clip when every chunk is painted to order", () => {
    const { min, max } = sceneLimits("gpu");
    expect(min).toBeGreaterThanOrEqual(1.8);
    // Wan makes at most 121 frames at 24fps; the clip also carries the 0.4s crossfade.
    expect(max + timing.transitionSeconds).toBeLessThanOrEqual(121 / 24);
  });

  it("leaves library scenes at the usual lengths", () => {
    expect(sceneLimits("library")).toEqual({ min: timing.minSceneSeconds, max: timing.maxSceneSeconds });
  });
});

describe("gpu media", () => {
  it("puts the style first and the no-text rule last", () => {
    const p = buildGpuPrompt("  Krishna speaks to Arjuna on the chariot. ", "devotional");
    expect(p.startsWith("Traditional Indian devotional painting")).toBe(true);
    expect(p).toContain("Krishna speaks to Arjuna on the chariot. sharp focus");
    expect(p).toMatch(/no text/);
  });

  it("offers two different takes per chunk, so a rejected frame has a fallback", async () => {
    const media = gpuGenMedia({ style: "devotional" });
    const takes = await media.search({ brief: "Arjuna lowers his bow", keywords: [], limit: 5, variant: 0 });
    expect(takes).toHaveLength(2);
    expect(new Set(takes.map((t) => t.id)).size).toBe(2);
    expect(takes.every((t) => t.madeToOrder)).toBe(true);
  });

  it("gives two chunks with the same brief different pictures", async () => {
    const media = gpuGenMedia();
    const a = await media.search({ brief: "same", keywords: [], limit: 5, variant: 0 });
    const b = await media.search({ brief: "same", keywords: [], limit: 5, variant: 1 });
    expect(a[0]!.id).not.toBe(b[0]!.id);
  });
});
