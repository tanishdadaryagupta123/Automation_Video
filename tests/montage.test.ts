import { describe, expect, it } from "vitest";
import { buildMontageFilter, pickMontageImages, planMontage } from "../src/video/montage.js";
import { video } from "../src/config.js";

const images = (n: number) => Array.from({ length: n }, (_, i) => `img${i}.jpg`);

describe("planMontage", () => {
  it("uses exactly the frames the opening scene owns", () => {
    // The montage replaces the opening clip, so a frame more or less would
    // shift every later crossfade against the narration.
    for (const total of [45, 90, 121, 137]) {
      const plan = planMontage(images(6), total);
      const sum = plan.shots.reduce((n, s) => n + s.frames, 0);
      expect(sum).toBe(total);
    }
  });

  it("spreads a remainder rather than dropping it", () => {
    // 18 frames over 4 shots: 4 each, with the 2 left over going to the first two.
    const plan = planMontage(images(4), 18);
    expect(plan.shots.map((s) => s.frames)).toEqual([5, 5, 4, 4]);
  });

  it("uses fewer images when the scene is too short for each to register", () => {
    // 12 frames cannot hold six readable flashes.
    const plan = planMontage(images(6), 12);
    expect(plan.shots.length).toBeLessThan(6);
    for (const shot of plan.shots) expect(shot.frames).toBeGreaterThanOrEqual(4);
  });

  it("returns an empty plan when there is nothing to show", () => {
    expect(planMontage([], 90).shots).toEqual([]);
    expect(planMontage(images(3), 0).shots).toEqual([]);
  });
});

describe("pickMontageImages", () => {
  it("samples across the whole video rather than the first few scenes", () => {
    const picked = pickMontageImages(images(12), 4);
    expect(picked).toHaveLength(4);
    expect(picked[0]).toBe("img0.jpg");
    expect(picked).toContain("img11.jpg");
  });

  it("always ends on the final image, since the payoff is the reason to stay", () => {
    expect(pickMontageImages(images(9), 5).at(-1)).toBe("img8.jpg");
  });

  it("returns everything when there are fewer images than wanted", () => {
    expect(pickMontageImages(images(3), 6)).toEqual(images(3));
  });

  it("never repeats an image", () => {
    const picked = pickMontageImages(images(10), 6);
    expect(new Set(picked).size).toBe(picked.length);
  });
});

describe("buildMontageFilter", () => {
  const plan = planMontage(images(3), 30);
  const filter = buildMontageFilter(plan);

  it("concatenates one stream per shot", () => {
    expect(filter).toContain("concat=n=3:v=1:a=0[mout]");
  });

  it("renders at the output resolution and frame rate", () => {
    expect(filter).toContain(`s=${video.width}x${video.height}`);
    expect(filter).toContain(`fps=${video.fps}`);
  });

  it("gives each shot its planned frame count", () => {
    for (const shot of plan.shots) expect(filter).toContain(`d=${shot.frames}`);
  });
});

describe("buildMontageFilter aspect handling", () => {
  it("normalises sample aspect ratio on every shot", () => {
    // concat refuses inputs whose SAR differs even fractionally, and
    // cover-scaling stills of different shapes leaves exactly that residue.
    const plan = planMontage(images(4), 40);
    const filter = buildMontageFilter(plan);
    const perShot = filter.split(";").filter((part) => part.includes("zoompan"));

    expect(perShot).toHaveLength(4);
    for (const part of perShot) expect(part).toContain("setsar=1");
  });
});
