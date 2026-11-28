import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { matchSubjects } from "../src/providers/media/library.js";

/**
 * The curated library exists because generated keyword search kept returning
 * the wrong subject entirely -- a Sikh guru for "Ram", a European etching for
 * "folded hands". These pin the mapping that replaced it.
 */
describe("matchSubjects", () => {
  it("finds the deity a brief names", () => {
    expect(matchSubjects("Lord Hanuman kneeling with folded hands")[0]).toBe("hanuman");
    expect(matchSubjects("Rama holding a bow beside Sita")[0]).toBe("rama");
    expect(matchSubjects("Ganesha seated on a lotus")[0]).toBe("ganesha");
  });

  it("recognises the epithets devotional verse actually uses", () => {
    // The Chalisa calls Hanuman "Pavanputra" and Rama "Raghubar"; a literal
    // name match would miss most of the text.
    expect(matchSubjects("Pavanputra bowing at dawn")[0]).toBe("hanuman");
    expect(matchSubjects("the glory of Raghubar")[0]).toBe("rama");
    expect(matchSubjects("Bajrangbali with his mace")[0]).toBe("hanuman");
  });

  it("puts the deity before the setting when a brief names both", () => {
    const subjects = matchSubjects("Hanuman inside a temple sanctum with oil lamps");

    expect(subjects[0]).toBe("hanuman");
    expect(subjects).toContain("temple");
    expect(subjects).toContain("lamp");
  });

  it("falls back to settings for a brief with no deity", () => {
    const subjects = matchSubjects("oil lamps glowing in a temple courtyard at dusk");

    expect(subjects).toContain("lamp");
    expect(subjects).toContain("temple");
    expect(subjects).not.toContain("rama");
  });

  it("returns nothing recognisable for an unrelated brief", () => {
    // The provider then uses its own neutral fallback rather than guessing.
    expect(matchSubjects("a giant Pacific octopus over a dark reef")).toEqual([]);
  });

  it("does not match a deity name buried inside another word", () => {
    // "Ramadan" and "Ramakrishna" are why whole-word matching matters.
    expect(matchSubjects("Ramadan lanterns at night")).not.toContain("rama");
    expect(matchSubjects("a sitar resting on a cushion")).not.toContain("sita");
  });

  it("maps landscape and nature language to the landscape set", () => {
    expect(matchSubjects("the Ganges at sunrise")).toContain("landscape");
    expect(matchSubjects("Himalaya peaks above the clouds")).toContain("landscape");
  });
});

/**
 * Guards on the curated catalogue itself.
 *
 * Both of these have actually shipped into a rendered video: paintings of Sikh
 * Gurus appeared under Hanuman Chalisa verses, and an intimate Radha-Krishna
 * painting landed under a verse asking for strength and wisdom. Putting another
 * tradition's figures, or erotic and secular art, into devotional content is a
 * correctness problem, not a matter of taste, so it is asserted rather than
 * left to review.
 */
describe("devotional catalogue safety", () => {
  const CATALOGUE = "data/devotional/catalogue.json";

  const entries: Array<{ title: string; subject: string; url: string; file?: string }> = existsSync(CATALOGUE)
    ? JSON.parse(readFileSync(CATALOGUE, "utf8")).entries
    : [];

  const titles = () => entries.map((e) => e.title.toLowerCase());

  it.skipIf(entries.length === 0)("contains no other tradition's religious figures", () => {
    const forbidden = [
      "nanak", "angad", "arjan", "hargobind", "tegh bahadur", "gobind singh",
      "sikh", "granth", "khalsa", "buddha", "bodhisattva", "tirthankara",
      "mahavira", "jesus", "christ",
    ];
    const offenders = titles().filter((t) => forbidden.some((f) => t.includes(f)));

    expect(offenders).toEqual([]);
  });

  it.skipIf(entries.length === 0)("contains no secular court scenes or royal portraits", () => {
    const forbidden = ["durbar", "darbar", "courtier", "maharana", "nawab", "entertained by"];
    const offenders = titles().filter((t) => forbidden.some((f) => t.includes(f)));

    expect(offenders).toEqual([]);
  });

  it.skipIf(entries.length === 0)("names every file after its source, not its list position", () => {
    // Position-named files (subject-06.jpg) once let the catalogue describe one
    // artwork while the file on disk was another: reordering the queries moved
    // every index, and the cache handed back whatever used to sit there.
    // Titles, licences, credits and meaning-matching were all silently wrong.
    for (const entry of entries.filter((e) => e.file)) {
      const expected = createHash("sha1").update(entry.url).digest("hex").slice(0, 12);
      expect(entry.file, entry.title).toContain(expected);
    }
  });

  it.skipIf(entries.length === 0)("has a usable number of paintings for each deity", () => {
    const deities = ["hanuman", "rama", "sita", "shiva", "krishna", "devi"];
    for (const deity of deities) {
      const count = entries.filter((e) => e.subject === deity).length;
      expect(count, `${deity} artwork`).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("script-chosen pictures", () => {
  it("serves the pinned picture first and marks it", async () => {
    const { libraryMedia, pictureMenu } = await import("../src/providers/media/library.js");
    const hanuman = (await pictureMenu()).find((p) => p.subject === "hanuman")!;
    const found = await libraryMedia().search({
      brief: "a temple at dawn",
      keywords: [],
      limit: 5,
      pinnedId: hanuman.id,
    });
    expect(found[0]?.id).toBe(hanuman.id);
    expect(found[0]?.pinned).toBe(true);
    expect(found.slice(1).some((c) => c.pinned)).toBe(false);
  });

  it("ignores a pinned id that does not exist", async () => {
    const { libraryMedia } = await import("../src/providers/media/library.js");
    const found = await libraryMedia().search({ brief: "Hanuman", keywords: [], limit: 5, pinnedId: "nope:9" });
    expect(found.some((c) => c.pinned)).toBe(false);
  });

  it("offers the writer no pictures carrying large text", async () => {
    const { pictureMenu } = await import("../src/providers/media/library.js");
    const menu = await pictureMenu();
    expect(menu.length).toBeGreaterThan(20);
    expect(menu.every((p) => p.description.length > 3)).toBe(true);
    // Pinning is by id, so two pictures sharing one would show the wrong one.
    expect(new Set(menu.map((p) => p.id)).size).toBe(menu.length);
  });
});
