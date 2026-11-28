import { z } from "zod";

/**
 * Schemas for every structured LLM response.
 *
 * These are the guardrail between a model and the renderer: a script that does
 * not validate never reaches ffmpeg, and the provider retries with the
 * validation error fed back to it.
 */

export const lineRoleSchema = z.enum([
  "hook",
  "curiosity",
  "context",
  "discovery",
  "emotion",
  "surprise",
  "payoff",
  "ending",
]);

const ROLE_ALIASES: Record<string, string> = {
  setup: "context",
  stakes: "curiosity",
  "rising stakes": "curiosity",
  "turning point": "surprise",
  twist: "surprise",
  climax: "surprise",
  resolution: "payoff",
  meaning: "emotion",
  reflection: "emotion",
  cta: "ending",
};

export const narrationLineSchema = z.object({
  /** Two-digit ids keep lexical and numeric order identical. */
  id: z.string().regex(/^L\d{2}$/, "must look like L01"),
  // Roles only steer scene variety, so a missing or story-beat name ("climax",
  // "setup") is mapped rather than failing a whole script on it.
  role: z.any().transform((v): z.infer<typeof lineRoleSchema> => {
    const raw = String(v ?? "").toLowerCase().trim();
    const parsed = lineRoleSchema.safeParse(ROLE_ALIASES[raw] ?? raw);
    return parsed.success ? parsed.data : "context";
  }),
  // Long sentences are the main cause of captions that cannot keep up.
  text: z.string().min(1).max(280),
  onScreenText: z.string().max(40),
  visualBrief: z.string().min(8).max(400),
  pictureId: z.string().max(60).optional(),
  // Optional rather than defaulted: the caller decides what a missing citation
  // means, and the fact-checker treats "absent" as unsupported rather than empty.
  sourceIds: z.array(z.string()).optional(),
  factual: z.boolean(),
});

export const scriptSchema = z.object({
  title: z.string().min(3).max(140),
  lines: z.array(narrationLineSchema).min(4).max(14),
  caption: z.string().min(1).max(500),
  hashtags: z.array(z.string()).max(15).optional(),
  cta: z.string().max(140).optional(),
  estimatedSeconds: z.number().min(5).max(180),
});

export type ScriptPayload = z.infer<typeof scriptSchema>;

export const claimStatusSchema = z.enum(["verified", "uncertain", "unsupported"]);

export const rawVerdictSchema = z.object({
  lineId: z.string(),
  claim: z.string(),
  status: claimStatusSchema,
  confidence: z.number().min(0).max(100),
  supportingSourceIds: z.array(z.string()).optional(),
  reasoning: z.string().max(1000),
});

export type RawVerdict = z.infer<typeof rawVerdictSchema>;

export const factCheckSchema = z.object({
  verdicts: z.array(rawVerdictSchema),
});

export type FactCheckPayload = z.infer<typeof factCheckSchema>;

/**
 * Annotations for a recitation episode.
 *
 * The verses themselves are never in this schema. Canonical text is copied
 * through verbatim from the source file; the model supplies only the imagery
 * and, where asked, the explanation.
 */
export const reciteAnnotationSchema = z.object({
  title: z.string().min(3).max(140),
  caption: z.string().min(1).max(500),
  hashtags: z.array(z.string()).max(15).optional(),
  cta: z.string().max(140).optional(),
  verses: z
    .array(
      z.object({
        index: z.number().int().min(0),
        /** Always English: it drives image search and generation. */
        visualBrief: z.string().min(8).max(400),
        pictureId: z.string().max(60).optional(),
        onScreenText: z.string().max(40),
        /** Plain-language meaning; only used by recite-explain. */
        meaning: z.string().max(280).optional(),
      }),
    )
    .min(1),
});

export type ReciteAnnotationPayload = z.infer<typeof reciteAnnotationSchema>;

/**
 * Assignment of artwork to scenes.
 *
 * Picking by subject alone puts "Hanuman carrying a mountain" under a line
 * asking for strength and wisdom: the right deity, the wrong moment. This lets
 * the model read what is actually being said and choose the artwork that
 * depicts it, in one call for the whole video.
 */
export const visualAssignmentSchema = z.object({
  assignments: z.array(
    z.object({
      sceneIndex: z.number().int().min(0),
      /** Must be one of the candidate ids offered for that scene. */
      candidateId: z.string(),
      reason: z.string().max(200).optional(),
    }),
  ),
});

export type VisualAssignmentPayload = z.infer<typeof visualAssignmentSchema>;

/** One made-to-order picture description per chunk of narration. */
export const chunkPromptSchema = z.object({
  cast: z
    .array(z.object({ name: z.string(), look: z.string().max(300) }))
    .max(8)
    .optional(),
  chunks: z.array(
    z.object({
      sceneIndex: z.number().int().min(0),
      prompt: z.string().min(10).max(700),
    }),
  ),
});

export type ChunkPromptPayload = z.infer<typeof chunkPromptSchema>;

/** One on-screen action per scene, for the image-to-video model. */
export const sceneActionSchema = z.object({
  actions: z.array(
    z.object({
      sceneIndex: z.number().int().min(0),
      action: z.string().min(5).max(220),
    }),
  ),
});

/**
 * Camera moves and transitions are planned deterministically in the scenes
 * stage rather than asked of a model: alternating them by rule costs nothing,
 * is reproducible, and a model adds no real judgement over a still image.
 */
