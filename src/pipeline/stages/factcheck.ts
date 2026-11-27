import type { ClaimVerdict, FactCheckResult, ResearchResult, ScriptResult, Source } from "../../types.js";
import type { Providers } from "../../providers/index.js";
import { factCheckSchema, type RawVerdict } from "../schemas.js";
import type { Bag, StageContext, StageDef } from "../runner.js";

const SYSTEM = `You are a strict fact-checker for a documentary channel.

You are given narration lines and the sources available to support them. For each
line, decide whether the SOURCES AS WRITTEN support the claim.

- "verified": a source directly states or plainly implies the claim.
- "uncertain": the sources are related but do not actually establish the claim, or
  they only partly support it.
- "unsupported": no source supports the claim, or a source contradicts it.

Judge only what the source text says. Do not use your own knowledge to fill gaps:
a claim you personally believe but that the sources do not state is "uncertain",
not "verified". Being wrong in the lenient direction is the failure mode that
matters here.

For religious and traditional material, check the ATTRIBUTION, not the theology.
"The Ramayana tells that Hanuman carried the mountain" is verified when the
sources show the text says so. You are not being asked whether it happened, and
a claim of faith is not "unsupported" merely for being a claim of faith. What IS
unsupported is presenting such an account as documented secular history, or
attributing it to a text that does not contain it.

Where a line gives the meaning of a quoted verse, check it as a translation: is
this a faithful rendering of that verse, or has something been added, dropped or
altered?`;

export interface FactCheckOptions {
  /** Abort the run when a claim is unsupported, instead of flagging it for QC. */
  strict: boolean;
}

/**
 * Checks every factual line against the gathered sources.
 *
 * The model's verdict is then tightened mechanically, so the content rule does
 * not depend on the model having obeyed the prompt: a claim supported only by
 * tier-4 material, or citing no source at all, cannot come out "verified"
 * whatever the model said.
 */
export function factCheckStage(
  providers: Providers,
  options: FactCheckOptions,
): StageDef<FactCheckResult> {
  return {
    name: "factcheck",
    file: "04-factcheck.json",
    deps: ["script", "research"],
    configKeys: ["llm"],
    version: 2,

    async run(ctx: StageContext, bag: Bag): Promise<FactCheckResult> {
      const script = bag["script"] as ScriptResult;
      const research = bag["research"] as ResearchResult;

      // A verbatim quotation asserts nothing of its own, so it is never
      // fact-checked as a claim. Its provenance is the source text it came from.
      const quoted = script.lines.filter((l) => l.quoted);
      const factualLines = script.lines.filter((l) => l.factual && !l.quoted);

      if (quoted.length) {
        ctx.log.info(`${quoted.length} quoted line(s) carried through verbatim, not fact-checked`);
      }

      if (!factualLines.length) {
        ctx.log.info("no asserted claims to verify in this script");
        return { verdicts: [], passed: true, blocking: [] };
      }

      const sourcesById = new Map(research.sources.map((s) => [s.id, s]));

      const sourceBlock = research.sources
        .map((s) => `[${s.id}] tier ${s.tier} ${s.title}\n    ${s.excerpt.slice(0, 900)}`)
        .join("\n\n");

      const claimsBlock = factualLines
        .map((l) => `{"lineId": "${l.id}", "claim": ${JSON.stringify(l.text)}, "cites": ${JSON.stringify(l.sourceIds)}}`)
        .join("\n");

      const prompt = `SOURCES:

${sourceBlock}

CLAIMS TO CHECK:

${claimsBlock}

Return JSON: {"verdicts": [{"lineId", "claim", "status", "confidence", "supportingSourceIds", "reasoning"}]}

One verdict per claim, same lineIds. "confidence" is 0-100. "supportingSourceIds"
lists only ids that genuinely support the claim. Keep "reasoning" to one sentence.`;

      const payload = await providers.llm.json({
        system: SYSTEM,
        prompt,
        schema: factCheckSchema,
        label: "factcheck",
      });

      const byLine = new Map(payload.verdicts.map((v) => [v.lineId, v]));
      const verdicts: ClaimVerdict[] = [];

      for (const line of factualLines) {
        const raw = byLine.get(line.id);

        if (!raw) {
          verdicts.push({
            lineId: line.id,
            claim: line.text,
            status: "uncertain",
            confidence: 0,
            supportingSourceIds: [],
            reasoning: "The fact-checker returned no verdict for this line.",
          });
          continue;
        }

        verdicts.push(tighten(raw, line.sourceIds, sourcesById));
      }

      const blocking = verdicts
        .filter((v) => v.status === "unsupported")
        .map((v) => `${v.lineId}: ${v.reasoning} -- "${v.claim}"`);

      const uncertain = verdicts.filter((v) => v.status === "uncertain");
      const passed = blocking.length === 0;

      ctx.log.info(
        `${verdicts.filter((v) => v.status === "verified").length} verified, ` +
          `${uncertain.length} uncertain, ${blocking.length} unsupported`,
      );

      for (const v of verdicts.filter((x) => x.status !== "verified")) {
        ctx.log.warn(`${v.lineId} ${v.status}: ${v.reasoning}`);
      }

      if (!passed && options.strict) {
        throw new Error(
          `fact check failed with --strict:\n  ${blocking.join("\n  ")}\n` +
            "Supply better sources, reword the claim, or drop --strict to render it for review.",
        );
      }

      return { verdicts, passed, blocking };
    },
  };
}

/**
 * Apply the rules that must not be left to the model's judgement:
 * a claim citing nothing is unsupported, and tier-4 material alone is never
 * sufficient proof.
 */
function tighten(
  verdict: RawVerdict,
  citedByScript: string[],
  sourcesById: Map<string, Source>,
): ClaimVerdict {
  const supporting = (verdict.supportingSourceIds ?? []).filter((id) => sourcesById.has(id));

  if (!supporting.length && !citedByScript.length) {
    return {
      ...verdict,
      status: "unsupported",
      confidence: 0,
      supportingSourceIds: [],
      reasoning: "No source is cited for this claim.",
    };
  }

  const effective = supporting.length ? supporting : citedByScript;
  const tiers = effective
    .map((id) => sourcesById.get(id)?.tier)
    .filter((t): t is 1 | 2 | 3 | 4 => t !== undefined);

  const best = tiers.length ? Math.min(...tiers) : 4;

  if (verdict.status === "verified" && best >= 4) {
    return {
      ...verdict,
      status: "uncertain",
      confidence: Math.min(verdict.confidence, 50),
      supportingSourceIds: effective,
      reasoning: `${verdict.reasoning} (downgraded: only tier-4 sources support this)`,
    };
  }

  return { ...verdict, supportingSourceIds: effective };
}
