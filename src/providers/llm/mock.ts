import type { JsonRequest, LlmProvider, TextRequest, VisionRequest } from "./types.js";

/**
 * Deterministic stand-in for a real model, so the whole pipeline can be run and
 * tested offline at zero cost. It dispatches on `label` rather than pretending
 * to understand arbitrary prompts, which keeps it honest about being a stub.
 */
export function mockLlm(): LlmProvider {
  return {
    name: "mock",

    async json<T>(req: JsonRequest<T>): Promise<T> {
      const topic = extractTopic(req.prompt);
      const payload = build(req.label ?? "", topic, req.prompt);
      // Validate, so a schema change breaks the mock loudly instead of silently
      // producing something the real pipeline would reject.
      const parsed = req.schema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(
          `mock llm output does not satisfy the "${req.label}" schema: ${parsed.error.message}`,
        );
      }
      return parsed.data;
    },

    async text(req: TextRequest): Promise<string> {
      return `[mock] ${req.prompt.slice(0, 120)}`;
    },

    async vision(_req: VisionRequest): Promise<string> {
      return "YES - mock vision provider approves every frame";
    },
  };
}

function build(label: string, topic: string, prompt: string): unknown {
  switch (label) {
    case "script":
      return mockScript(topic);
    case "factcheck":
      return mockFactCheck(prompt);
    case "recite":
      return mockRecite(prompt, topic);
    case "metadata":
      return {
        caption: `${topic} - the part nobody tells you.`,
        hashtags: ["#facts", "#science", "#didyouknow", "#shorts"],
      };
    default:
      throw new Error(
        `mock llm has no canned response for label "${label}". ` +
          "Add one in src/providers/llm/mock.ts, or run with a real provider.",
      );
  }
}

function extractTopic(prompt: string): string {
  const m = prompt.match(/TOPIC:\s*(.+)/) ?? prompt.match(/TEXT:\s*(.+)/);
  return (m?.[1] ?? "this strange fact").trim().replace(/\.$/, "");
}

/**
 * Annotations for a recitation episode. Note it returns no verse text: the
 * real provider must not either, so the stub holds to the same contract.
 */
function mockRecite(prompt: string, topic: string) {
  // The prompt lists the episode's verses as "0. ...", "1. ...".
  const count = [...prompt.matchAll(/^\s*(\d+)\.\s+\S/gm)].length || 4;
  const wantsMeaning = !prompt.includes('Omit "meaning"');

  return {
    title: `${topic} - Day 1`,
    caption: `Day 1 of ${topic}. Follow along.`,
    hashtags: ["#devotional", "#bhakti", "#dailyverse", "#shorts"],
    cta: "Follow for the next verse.",
    verses: Array.from({ length: count }, (_, i) => ({
      index: i,
      visualBrief:
        `serene temple sanctum at dawn with oil lamps and marigold garlands, ` +
        `variation ${i + 1}, traditional devotional artwork`,
      onScreenText: `VERSE ${i + 1}`,
      ...(wantsMeaning ? { meaning: `Mock provider: no real meaning was produced for verse ${i + 1}.` } : {}),
    })),
  };
}

/**
 * A seven-beat script following the hook -> curiosity -> payoff structure, long
 * enough to exercise scene splitting and caption chunking realistically.
 */
function mockScript(topic: string) {
  const lines = [
    {
      id: "L01",
      role: "hook",
      text: `You have believed something about ${topic} your whole life.`,
      onScreenText: "WAIT",
      visualBrief: `Dramatic cinematic establishing shot related to ${topic}, dark moody lighting`,
      sourceIds: [],
      factual: false,
    },
    {
      id: "L02",
      role: "curiosity",
      text: "And almost all of it is wrong.",
      onScreenText: "IT IS WRONG",
      visualBrief: `Close detail shot related to ${topic}, shallow depth of field`,
      sourceIds: [],
      factual: false,
    },
    {
      id: "L03",
      role: "context",
      text: `Scientists studying ${topic} kept running into the same impossible result.`,
      onScreenText: "IMPOSSIBLE",
      visualBrief: "Researcher working in a laboratory at night, warm practical lighting",
      sourceIds: ["S1"],
      factual: true,
    },
    {
      id: "L04",
      role: "discovery",
      text: "The numbers only made sense if the textbooks were wrong.",
      onScreenText: "THE NUMBERS",
      visualBrief: "Old scientific textbook pages and handwritten equations, macro shot",
      sourceIds: ["S1"],
      factual: true,
    },
    {
      id: "L05",
      role: "emotion",
      text: "One researcher spent eleven years being told she had made a mistake.",
      onScreenText: "11 YEARS",
      visualBrief: "Lone figure silhouetted at a window, contemplative mood, cinematic",
      sourceIds: ["S2"],
      factual: true,
    },
    {
      id: "L06",
      role: "surprise",
      text: "She had not.",
      onScreenText: "SHE WAS RIGHT",
      visualBrief: `Striking reveal image of ${topic}, bright dramatic lighting`,
      sourceIds: ["S2"],
      factual: true,
    },
    {
      id: "L07",
      role: "payoff",
      text: `Today ${topic} is in every textbook, and nobody remembers the argument.`,
      onScreenText: "REMEMBER HER",
      visualBrief: `Wide hopeful final shot related to ${topic}, golden light`,
      sourceIds: ["S1", "S2"],
      factual: true,
    },
  ];

  return {
    title: `The truth about ${topic}`,
    lines,
    caption: `${topic} - and the researcher nobody believed.`,
    hashtags: ["#facts", "#science", "#history", "#didyouknow", "#shorts"],
    cta: "Follow for more verified facts.",
    estimatedSeconds: 42,
  };
}

/** Marks every claim verified, which is only acceptable because this is the stub. */
function mockFactCheck(prompt: string) {
  const ids = [...prompt.matchAll(/"lineId":\s*"(L\d+)"/g)].map((m) => m[1]!);
  const unique = ids.length ? [...new Set(ids)] : ["L03", "L04", "L05", "L06", "L07"];
  return {
    verdicts: unique.map((lineId) => ({
      lineId,
      claim: "(mock claim)",
      status: "verified",
      confidence: 90,
      supportingSourceIds: ["S1"],
      reasoning: "Mock provider: no real verification was performed.",
    })),
  };
}
