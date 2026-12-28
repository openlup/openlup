import { isDeepStrictEqual } from "node:util";
import { sameCell } from "../contracts/identity.js";
import { checkedProbe } from "../compareProbe.js";
import { object, schema } from "../contracts/decode.js";
import { instant, ref, scope, unsigned } from "../contracts/schemas.js";
import type { TaxCalculationEvidenceV1, TaxQuoteRequestV1, TaxQuoteResultV1, TaxScopeV1 } from "../contracts/types.js";
import { treatmentKind } from "./breakdown.js";
import { id } from "./client.js";
import { supportsRestoredQuote } from "./plan.js";

const providerId = schema(id);
function providerShape(evidence: TaxCalculationEvidenceV1) {
  // The generic verifier already matches each supplied line reference to its map.
  return providerId.safeParse(evidence.calculationRef).success
    && evidence.providerLines?.every(row => providerId.safeParse(row.providerLineRef).success)
    && evidence.positions.tax.every(row => (row.cell.target.kind === "line") === (row.providerLineRef !== undefined))
    && evidence.coverage.vector.every(row => providerId.safeParse(row.registration?.evidenceRef).success)
    && evidence.expiresAt.endsWith(".000Z");
}

// A zero-valued shipping component can lose its tax positions during
// normalization. Both taxable and exempt cells need a retained source.
function completeAssessments({ evidence, money }: { evidence: TaxCalculationEvidenceV1;
  money: Extract<TaxQuoteResultV1, { kind: "final" }>["money"] }) {
  const positions = new Map(evidence.positions.tax.map(row => [row.positionRef, row]));
  return money.components.every(({ ref, initial, allocations, final }) => {
    const cells = evidence.coverage.vector.filter(({ cell: { target } }) => ref.kind === "merchandise"
      ? target.kind === "line" && target.key === ref.lineKey : target.kind === "delivery" && target.key === ref.bucketKey);
    if (!cells.length) return false;
    return [initial, ...allocations.map(row => row.after), final].every(state => cells.every(({ cell, treatment }) => {
      if (!treatment) return false;
      const matching = state.taxPositions.filter(row => {
        const assessment = positions.get(row.positionRef);
        return assessment && sameCell(assessment.cell, cell);
      });
      return matching.length > 0 && matching.every(row => {
        const assessment = positions.get(row.positionRef);
        return assessment?.taxabilityReason === treatment.reason
          && treatmentKind(treatment.reason, row.rateDecimal !== undefined) === treatment.kind;
      });
    }));
  });
}

const attestation = schema(object({
  scope, inputDigest: ref, calculationRef: ref, evidenceDigest: ref, fiscalDigest: ref,
  observedAt: instant, from: instant, until: instant,
}));
const budgets = schema(object({ now: instant, captureMs: unsigned, postingMs: unsigned }));

// A recalculation has new provider line IDs and observes each rate at a new instant.
function sources(evidence: TaxCalculationEvidenceV1) {
  return evidence.positions.tax.map(({ positionRef, ruleRef, taxabilityReason, resolution }) => ({
    positionRef, ruleRef, taxabilityReason, assignment: resolution.assignmentRef, revision: resolution.policyRevision,
    source: resolution.sourceRef, digest: resolution.sourceDigest,
  })).sort((a, b) => a.positionRef < b.positionRef ? -1 : a.positionRef > b.positionRef ? 1 : 0);
}

/**
 * Check the evidence for one US test renewal. Supply an independently authenticated
 * tax-owner attestation for the current inputs. A match never authorizes payment.
 * @beta
 * @experimental
 */
export function verifyRenewalTaxProbe(
  original: TaxQuoteRequestV1, bound: TaxQuoteResultV1, probe: TaxQuoteRequestV1, fresh: TaxQuoteResultV1,
  proof: Readonly<{ scope: TaxScopeV1; inputDigest: string; calculationRef: string; evidenceDigest: string;
    fiscalDigest: string; observedAt: string; from: string; until: string }> | null,
  limits: Readonly<{ now: string; captureMs: number; postingMs: number }>,
): { kind: "verified"; captureBefore: string; postBefore: string }
  | { kind: "held"; reason: "quote" | "profile" | "coverage" | "validity" | "window" } {
  const checked = checkedProbe(original, bound, probe, fresh);
  if (checked.kind !== "equal") return { kind: "held", reason: "quote" };
  const { input, inputDigest } = checked.fresh;
  const { evidence, evidenceDigest, money } = checked.result;
  const previous = checked.prior.evidence;
  const priorLines = new Set(previous.providerLines?.map(row => row.providerLineRef));
  if (input.market !== "US" || input.scope.adapter !== "stripeTax" || input.scope.adapterVersion !== "1" || input.scope.mode !== "test"
    || input.destination.address.countryCode !== "US" || input.currency !== "USD" || money.payableMinor <= 0
    || !supportsRestoredQuote(input, previous.taxDate)
    || !input.lines.length || input.lines.some(row => row.mode !== "subscription")
    || !providerShape(previous) || !providerShape(evidence) || evidence.calculationRef === previous.calculationRef
    || !previous.providerLines || !evidence.providerLines || evidence.positions.fees.length || money.fees.length
    || evidence.providerLines.some(row => priorLines.has(row.providerLineRef))
    || !isDeepStrictEqual(checked.prior.money, money)) return { kind: "held", reason: "profile" };

  const cells = evidence.coverage.vector;
  if (!cells.length || !completeAssessments(checked.prior) || !completeAssessments(checked.result)
    || !isDeepStrictEqual(previous.coverage, evidence.coverage)
    || !isDeepStrictEqual(sources(previous), sources(evidence))
    || cells.some(row => row.cell.target.kind === "fee" || row.cell.sourcing !== "destination"
      || !["in_scope_taxed", "in_scope_exempt"].includes(row.decision)
      || row.registration?.state !== "active" || row.declaration?.status !== "registered")) {
    return { kind: "held", reason: "coverage" };
  }
  const owner = attestation.safeParse(proof);
  const timing = budgets.safeParse(limits);
  if (!owner.success || !timing.success) return { kind: "held", reason: "validity" };
  const { now, captureMs, postingMs } = timing.data;
  const claim = owner.data;
  if (!isDeepStrictEqual(claim.scope, input.scope) || claim.calculationRef !== evidence.calculationRef
    || claim.inputDigest !== inputDigest || claim.evidenceDigest !== evidenceDigest || claim.fiscalDigest !== evidence.fiscalDigest
    || previous.calculatedAt < previous.taxDate || previous.calculatedAt > input.taxDate
    || input.coverage.declarations.some(row => row.recordedAt > claim.observedAt)
    || claim.from > input.taxDate || input.taxDate > evidence.calculatedAt
    || evidence.calculatedAt > claim.observedAt || claim.observedAt > now) return { kind: "held", reason: "validity" };

  // Provider expiry limits posting. The separate fiscal interval limits capture.
  let captureBefore = claim.until;
  for (const row of cells) {
    for (const interval of [row.registration?.effective, row.declaration?.effective]) {
      if (!interval || interval.from > input.taxDate) return { kind: "held", reason: "coverage" };
      if (interval.until && interval.until < captureBefore) captureBefore = interval.until;
    }
  }
  // The provider requires postedAt >= capturedAt and a whole second strictly before expiry.
  const cutoff = Date.parse(evidence.expiresAt) - Math.max(postingMs, 1000);
  const capture = Date.parse(now) + captureMs;
  if (!captureMs || !postingMs || capture >= Date.parse(captureBefore)
    || capture >= cutoff) return { kind: "held", reason: "window" };
  const lastCapture = new Date(cutoff).toISOString();
  return { kind: "verified", captureBefore: lastCapture < captureBefore ? lastCapture : captureBefore, postBefore: evidence.expiresAt };
}
