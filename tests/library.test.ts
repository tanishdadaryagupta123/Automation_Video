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
