type Dispute = { evidenceId: string; kind: "dispute" | "chargeback"; amountMinor: string | null };
type Allocation = { requestId: string; evidenceId: string; amountMinor: string };
export type AdjustmentFact = {
  bound: boolean | null; review: boolean;
  disputes: Dispute[] | null;
  refunds: { id: string; kind: string }[] | null;
  allocations: (Allocation & { valid: boolean | null; fromMinor: string })[] | null;
};

// A dispute is a provider transition, not a payment_refund_evidence row.
// Only a typed full chargeback proves the disputed value. A generic dispute
// may carry the original charge amount even when its actual value is unknown.
export const settlementAdjustmentColumns = `
 (SELECT jsonb_agg(jsonb_build_object('evidenceId',d.id,
    'kind',CASE WHEN proof.full_chargeback THEN 'chargeback' ELSE 'dispute' END,
    'amountMinor',CASE WHEN proof.full_chargeback THEN b.total::text END) ORDER BY d.id)
  FROM public.payment_provider_attempt_evidence d
  CROSS JOIN LATERAL (SELECT d.payload#>'{openlupEvidence,refund}' AS refund) typed
  CROSS JOIN LATERAL (SELECT d.amount_minor=b.total AND typed.refund->>'kind'='full-reversal'
    AND typed.refund->>'reason'='chargeback' AND NOT (typed.refund ? 'refundedMoney')
    AND jsonb_typeof(typed.refund->'operationId')='string' AND btrim(typed.refund->>'operationId')<>''
    AND typed.refund#>'{originalPaymentMoney,amountMinor}'=to_jsonb(b.total)
    AND typed.refund#>'{originalPaymentMoney,currency}'=to_jsonb(b.currency) AS full_chargeback) proof
  WHERE d.settlement_intent_id=b.intent AND d.payment_attempt_id=e.payment_attempt_id
    AND d.event_type='payment.disputed' AND d.processing_status='processed' AND d.signature_verified
    AND d.currency=b.currency AND d.provider=e.provider AND d.provider_payment_id=e.provider_payment_id
    AND jsonb_typeof(d.payload->'livemode')='boolean' AND d.payload->'livemode'=e.payload->'livemode'
    AND jsonb_typeof(d.payload->'providerAccountRef')='string' AND btrim(d.payload->>'providerAccountRef')<>''
    AND d.payload->'providerAccountRef'=e.payload->'providerAccountRef'
    AND EXISTS (SELECT FROM public.payment_provider_transitions x WHERE x.settlement_intent_id=b.intent
      AND x.payment_attempt_id=d.payment_attempt_id AND x.provider_event_id=d.id
      AND x.transition_kind='dispute' AND x.to_status='disputed')) AS disputes,
 (SELECT jsonb_agg(jsonb_build_object('requestId',a.id,'evidenceId',r.source_evidence_id,
    'fromMinor',a.from_minor::text,'amountMinor',a.amount_minor::text,
    'valid',r.payment_intent_id=b.intent AND r.event_id=t.id AND r.payment_attempt_id=e.payment_attempt_id
      AND r.status='accepted' AND r.currency=b.currency AND r.provider_reference=e.provider_payment_id
      AND re.event_type='payment.refunded' AND re.signature_verified AND re.processing_status='processed'
      AND re.provider_payment_id=e.provider_payment_id AND re.provider=e.provider
      AND re.payment_attempt_id=e.payment_attempt_id AND re.settlement_intent_id=b.intent
      -- UNIQUE(intent_id,provider_ref) makes a replay under a different envelope
      -- non-additive. Snapshots can explain many distinct increments of one operation.
      AND CASE WHEN r.observation_kind='event-delta' THEN
        a.provider_ref=coalesce(re.payload#>>'{openlupEvidence,refund,operationId}',re.provider_event_id)
        -- A refund that the store sent keeps its own reference beside the running total.
        ELSE a.provider_ref IS NULL OR a.from_minor+a.amount_minor=r.amount_minor END
      AND a.amount_minor=CASE WHEN r.observation_kind='cumulative-snapshot' THEN
        r.amount_minor-(SELECT coalesce(max(prior.amount_minor),0) FROM public.payment_refund_evidence prior
          WHERE prior.payment_intent_id=r.payment_intent_id AND prior.payment_attempt_id=r.payment_attempt_id
            AND prior.operation_id=r.operation_id AND prior.status='accepted' AND prior.amount_minor<r.amount_minor)
        WHEN r.observation_kind='event-delta' THEN r.amount_minor END
      AND (SELECT sum(CASE WHEN jsonb_typeof(p->'amountMinor')='number' THEN (p->>'amountMinor')::numeric END)
          =a.amount_minor AND bool_and(jsonb_typeof(p->'amountMinor') IS NOT DISTINCT FROM 'number'
            AND p->>'amountMinor' ~ '^[0-9]+$') FROM jsonb_array_elements(a.positions) p))
      ORDER BY a.from_minor,a.id)
  FROM public.payment_order_refund_requests a
  JOIN public.payment_refund_evidence r ON r.id=a.evidence_id
  JOIN public.payment_provider_attempt_evidence re ON re.id=r.source_evidence_id
  WHERE a.intent_id=b.intent AND a.status='settled') AS allocations,`;

// The refund balance has already checked provider scope and typed evidence.
// Allocations explain that amount and must never increase it.
export function projectSettlementAdjustments(f: AdjustmentFact, refundedMinor: string | null) {
  const refundAllocations: Allocation[] = [];
  const observed = f.bound && !f.review;
  const disputeObservations = observed ? f.disputes ?? [] : [];
  const empty = { disputeObservations, refundAllocations, allocationStatus: "unknown" as const };
  if (!observed || refundedMinor === null || !f.allocations?.length) return empty;
  // A delta can also be inside an allocated snapshot increment. A monetary cap
  // alone cannot establish disjoint positions across the two allocation models.
  const kinds = new Map(f.refunds?.map(r => [r.id, r.kind]));
  const model = kinds.get(f.allocations[0]!.evidenceId);
  let allocated = 0n;
  for (const { valid, fromMinor, requestId, evidenceId, amountMinor } of f.allocations) {
    if (!valid || !model || kinds.get(evidenceId) !== model ||
        fromMinor !== String(allocated) || allocated + BigInt(amountMinor) > BigInt(refundedMinor)) {
      return { disputeObservations, refundAllocations: [], allocationStatus: "conflict" as const };
    }
    refundAllocations.push({ requestId, evidenceId, amountMinor });
    allocated += BigInt(amountMinor);
  }
  return { disputeObservations, refundAllocations,
    allocationStatus: allocated === BigInt(refundedMinor) ? "complete" as const : "partial" as const };
}
