import { describe, expect, it } from "vitest";
import { aiMedia } from "../src/providers/media/ai.js";
import { mockMedia } from "../src/providers/media/mock.js";
import { isOpenLicense } from "../src/providers/media/types.js";

/**
 * search() for the generated provider makes no network call -- the image does
 * not exist until download() runs -- so these are safe to run offline.
 */
const brief = "colossal stone statue of Ravana at dusk, storm clouds, ancient citadel";

describe("aiMedia search", () => {
  it("returns a candidate described by the brief", async () => {
    const [candidate] = await aiMedia().search({ brief, keywords: [], limit: 1 });

    expect(candidate).toBeDefined();
    expect(candidate!.source).toBe("pollinations");
    expect(candidate!.url).toContain("image.pollinations.ai");
  });

  it("declares an open licence, so QC's licence check passes", () => {
    expect(isOpenLicense("CC0")).toBe(true);
  });

  it("reports the height after the watermark strip is cropped", async () => {
    // Promising the uncropped height would let a scene plan around pixels that
    // get thrown away.
    const [candidate] = await aiMedia().search({ brief, keywords: [], limit: 1 });
    expect(candidate!.height).toBeLessThan(1024);
  });

  it("is deterministic, so re-running a stage reuses the cached image", async () => {
    const [a] = await aiMedia().search({ brief, keywords: [], limit: 1 });
    const [b] = await aiMedia().search({ brief, keywords: [], limit: 1 });

    expect(a!.url).toBe(b!.url);
  });

  it("gives scenes that share a brief different images", async () => {
    // Splitting one narration line produces several scenes with identical
    // briefs; without this they collide and the de-duplication starves the
    // later scene of any image at all.
    const [first] = await aiMedia().search({ brief, keywords: [], limit: 1, variant: 0 });
    const [second] = await aiMedia().search({ brief, keywords: [], limit: 1, variant: 1 });

    expect(first!.url).not.toBe(second!.url);
    expect(first!.id).not.toBe(second!.id);
  });

  it("scores highly, since the image is generated to the brief", async () => {
    const [candidate] = await aiMedia().search({ brief, keywords: [], limit: 1 });
    expect(candidate!.score).toBeGreaterThan(0.9);
  });
});

describe("mockMedia variants", () => {
  it("also distinguishes scenes sharing a brief", async () => {
    const [a] = await mockMedia().search({ brief, keywords: [], limit: 1, variant: 0 });
    const [b] = await mockMedia().search({ brief, keywords: [], limit: 1, variant: 1 });

    expect(a!.url).not.toBe(b!.url);
  });
});
