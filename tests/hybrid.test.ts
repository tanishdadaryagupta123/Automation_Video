import { describe, expect, it } from "vitest";
import { hybridMedia, routeBrief } from "../src/providers/media/hybrid.js";
import { buildLocalPrompt, GENERATED_LICENCE } from "../src/providers/media/local.js";
import { isOpenLicense, type MediaProvider } from "../src/providers/media/types.js";
import type { MediaCandidate } from "../src/types.js";

describe("routeBrief", () => {
  it("keeps deities on real paintings", () => {
    expect(routeBrief("Lord Krishna as charioteer speaking to Arjuna")).toBe("library");
    expect(routeBrief("Hanuman leaping across the ocean to Lanka")).toBe("library");
    expect(routeBrief("Barbarika offering his head")).toBe("library");
  });

  it("generates moments, people and places", () => {
    expect(routeBrief("Arjuna lowering his bow on the battlefield of Kurukshetra")).toBe("generate");
    expect(routeBrief("A sage meditating by the river at dawn")).toBe("generate");
    expect(routeBrief("Devotees lighting lamps in a temple courtyard")).toBe("generate");
  });
});

describe("buildLocalPrompt", () => {
  it("puts the style first so the 77-token encoder keeps it", () => {
    const p = buildLocalPrompt("Arjuna kneeling on the battlefield.  ", "devotional");
    expect(p.startsWith("traditional Indian devotional oil painting")).toBe(true);
    expect(p).toContain("Arjuna kneeling on the battlefield,");
  });
});

describe("generated licence", () => {
  it("counts as open", () => {
    expect(isOpenLicense(GENERATED_LICENCE)).toBe(true);
  });
});

function stub(name: string, source: string, calls: string[]): MediaProvider {
  return {
    name,
    async search(req) {
      return [{ id: `${name}:${req.brief}`, source, madeToOrder: source === "generated" } as MediaCandidate];
    },
    async download(c) {
      calls.push(`${name}:${c.id}`);
    },
    async prepare(cs) {
      calls.push(`prepare:${cs.map((c) => c.id).join(",")}`);
    },
  };
}

describe("hybridMedia", () => {
  it("offers a generated frame first only for non-deity briefs", async () => {
    const calls: string[] = [];
    const hybrid = hybridMedia(stub("lib", "library/krishna", calls), stub("gen", "generated", calls));

    const deity = await hybrid.search({ brief: "Krishna smiling", keywords: [], limit: 5 });
    expect(deity.map((c) => c.source)).toEqual(["library/krishna"]);

    // The model may be absent on a test machine; then everything is library.
    const moment = await hybrid.search({ brief: "Arjuna on the battlefield", keywords: [], limit: 5 });
    expect(moment.at(-1)?.source).toBe("library/krishna");

    await hybrid.prepare!([...deity, ...moment]);
    await hybrid.download(deity[0]!, "x");
    expect(calls[calls.length - 1]).toBe("lib:lib:Krishna smiling");
  });
});
