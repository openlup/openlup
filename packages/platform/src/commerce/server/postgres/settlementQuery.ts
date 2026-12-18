import { settlementAdjustmentColumns } from "./settlementAdjustments.js";

// One statement gives the entire batch one MVCC snapshot. Only selected facts
// cross the database boundary. Never return the raw quote or provider payload.
function query(extra: string, checks: string, pending = "") {
  return `
WITH batch AS MATERIALIZED (
 SELECT key.id, o.id IS NOT NULL AS present, o.total_amount_minor AS total, o.currency_code AS currency,
   o.status, o.money_version, o.tax_minor, o.metadata#>'{quoteSnapshot,quote}' AS quote,
   (o.metadata#>>'{quoteSnapshot,contractVersion}'='commerce.v0'
    AND o.metadata#>>'{orderDraftSnapshot,contractVersion}'='commerce.v0'
    AND o.metadata#>>'{orderDraftSnapshot,source}'='commerce.order_draft.bff.v0'
    AND o.metadata#>>'{orderDraftSnapshot,currency}'=o.currency_code
    AND o.metadata#>'{orderDraftSnapshot,taxIncluded}'='false'::jsonb
    AND o.metadata#>>'{orderDraftSnapshot,totals,totalGross,amountMinor}'=o.total_amount_minor::text
    AND o.metadata#>>'{orderDraftSnapshot,totals,taxTotal,amountMinor}'=o.tax_minor::text
    AND o.metadata#>>'{orderDraftSnapshot,context,mode}'=o.metadata#>>'{quoteSnapshot,quote,context,mode}'
    AND o.metadata#>>'{orderDraftSnapshot,totals,discountTotalGross,amountMinor}'
      =o.metadata#>>'{quoteSnapshot,quote,discountTotalGross,amountMinor}') AS draft,
   (SELECT sum(line_amount_minor)::text FROM public.commerce_order_items WHERE order_id=o.id) AS goods,
   coalesce(p.cycle_id,o.subscription_cycle_id) AS cycle_id,
   coalesce(p.operation_id,o.renewal_operation_id) AS renewal_id,
   CASE WHEN p.operation_id IS NULL AND o.metadata->>'source'='subscription.renewal'
    AND op.cycle_snapshot->>'contractVersion'='platform.subscription.renewal.v1'
    AND op.cycle_snapshot->>'frozenRevision'='native.purchase-renewal.v2'
    AND op.cycle_snapshot->>'pricingMode'='net_fixed'
    AND op.cycle_snapshot->>'currency'=o.currency_code
    AND op.cycle_snapshot->>'totalAmountMinor'=o.total_amount_minor::text
    AND op.cycle_snapshot->>'taxMinor'=o.tax_minor::text
    AND op.cycle_snapshot->>'taxCalculationId' IS NOT DISTINCT FROM o.tax_calculation_id::text
    THEN op.cycle_snapshot->'pricingSnapshot' END AS renewal_price,
   EXISTS (SELECT FROM public.subscription_activations a WHERE a.order_id=o.id AND a.state='active') AS activated,
   CASE WHEN o.money_version IS NOT NULL THEN public.commerce_read_paid_order_money_v2(o.id) END AS paid,
   CASE WHEN p.operation_id IS NULL AND o.money_version IS NULL AND op.state='succeeded'
     AND c.renewal_operation_fingerprint=op.operation_fingerprint AND c.scheduled_at=op.scheduled_at
     AND op.terminal_outcome='succeeded' AND op.terminal_at=i.settled_at
     AND i.channel_key='sandbox' AND i.renewal_operation_id=op.id
     AND i.renewal_operation_fingerprint=op.operation_fingerprint AND i.external_ref=op.external_attempt_ref
     AND op.external_attempt_ref LIKE 'sandbox-renewal:'||op.id::text||':%'
     AND op.cycle_snapshot->>'settlementChannelKey'='sandbox'
     AND op.cycle_snapshot->>'totalAmountMinor'=o.total_amount_minor::text
     AND op.cycle_snapshot->>'currency'=o.currency_code
     THEN op.id END AS sandbox_operation,
   op.operation_fingerprint, op.identity_key, i.external_ref, i.settled_at,
   i.id AS intent, i.amount_minor AS due, i.currency_code AS denomination, i.status AS settlement
 FROM unnest($1::uuid[]) key(id)
 LEFT JOIN public.commerce_orders o ON o.id=key.id
 LEFT JOIN public.commerce_settlement_intents i ON i.order_id=o.id
 LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id AND c.renewal_operation_id=o.renewal_operation_id
 LEFT JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id AND op.subscription_id=c.subscription_id
   AND op.operation_fingerprint=o.renewal_operation_fingerprint AND op.cycle_snapshot=o.metadata->'cycleSnapshot'
 LEFT JOIN public.subscription_cycle_preparations p ON p.order_id=o.id
)${pending}
SELECT ${extra} b.id AS "orderId", b.present, b.currency, b.total::text, b.status AS "orderStatus",
 b.intent, b.cycle_id AS "cycleId", b.renewal_id AS "renewalId", b.activated,
 CASE WHEN b.money_version IS NOT NULL THEN b.paid#>>'{money,mode}' ELSE b.quote#>>'{context,mode}' END AS mode, b.money_version AS version,
 b.paid->>'kind' AS "readKind",
 b.paid#>>'{money,taxTotal}' AS "taxV2", b.paid#>>'{money,feeTotal}' AS "feeV2",
 (SELECT sum((part->>'netMinor')::numeric)::text FROM jsonb_array_elements(b.paid#>'{money,deliveryBuckets}') bucket
   CROSS JOIN LATERAL jsonb_array_elements(bucket->'parts') part) AS "deliveryV2",
 CASE WHEN b.renewal_price->>'pricingMode'='net_fixed' AND b.renewal_price->>'currency'=b.currency
   AND b.renewal_price->>'totalAmountMinor'=b.total::text AND b.renewal_price->>'taxAmountMinor'=b.tax_minor::text
   AND b.renewal_price->>'discountAmountMinor'='0' THEN b.renewal_price->>'productSubtotalAmountMinor' END AS "cycleSubtotal",
 b.renewal_price->>'shippingAmountMinor' AS "cycleShipping",
 b.tax_minor::text AS "taxHeader", b.draft, b.goods, b.quote->>'taxIncluded' AS included,
 b.quote->>'currency' AS "quoteCurrency", b.quote#>>'{totalGross,amountMinor}' AS "quoteTotal",
 b.quote#>>'{taxTotal,amountMinor}' AS tax, b.quote#>>'{subtotalGross,amountMinor}' AS subtotal,
 b.quote#>>'{discountTotalGross,amountMinor}' AS discount,
 b.quote#>>'{shippingGross,amountMinor}' AS shipping,
 b.quote#>>'{shippingDiscountGross,amountMinor}' AS "shippingDiscount",
 coalesce(sim.id,e.id,sr.id) AS "evidenceId", t.id AS "truthId", coalesce(sim.attempt_id,e.payment_attempt_id) AS "attemptId",
 to_char(coalesce(t.occurred_at,sr.occurred_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",
 CASE WHEN sim.id IS NOT NULL OR sr.id IS NOT NULL THEN 'test' WHEN e.payload->'livemode'='true'::jsonb THEN 'live'
   WHEN e.payload->'livemode'='false'::jsonb THEN 'test' ELSE 'unknown' END AS environment,
 CASE WHEN sim.id IS NOT NULL OR sr.id IS NOT NULL THEN $2='sandbox' AND $3::text IS NULL
   ELSE e.provider=$2 AND e.payload->'providerAccountRef'=to_jsonb($3::text) END AS scoped,
 b.settlement='settled' AND b.due=b.total AND b.currency=b.denomination AND
  (SELECT count(*) FROM public.commerce_settlement_transitions u WHERE u.intent_id=b.intent AND u.outcome='succeeded')=1 AND
  (sr.id IS NOT NULL OR (
  -- A simulator can co-settle earlier observations on the same transition.
  -- Count its primary capture once, and reject any unrelated capture.
  NOT EXISTS (SELECT FROM public.payment_truth_events v WHERE v.settlement_intent_id=b.intent
    AND v.state='settled' AND v.outcome='captured' AND v.id<>t.id
    AND (sim.id IS NULL OR v.settlement_transition_id IS DISTINCT FROM s.id)) AND
  t.amount_minor=b.total AND t.currency_code=b.currency AND t.review_required_at IS NULL AND
  ((b.money_version IS NOT NULL AND b.paid->>'kind'='paid' AND b.paid#>>'{money,captureEvidenceRef}'=e.id::text)
   OR (b.money_version IS NULL AND sim.id IS NOT NULL)
   OR (b.money_version IS NULL AND e.signature_verified AND e.event_type='payment.succeeded'
    AND e.captured_amount_basis='provider_capture_v1' AND e.amount_minor=b.total AND e.currency=b.currency
    AND t.source_evidence->>'sourceKind'='accepted_event'
    AND t.source_evidence->>'attemptRef'=e.payment_attempt_id::text
    AND t.source_event_id='provider:'||e.id::text
    AND e.event_fingerprint=t.source_evidence->>'payloadFingerprint'
    AND EXISTS (SELECT FROM public.payment_provider_attempts a WHERE a.id=e.payment_attempt_id
      AND a.settlement_intent_id=b.intent AND a.provider=e.provider AND a.provider_attempt_id=e.provider_payment_id))))) AS bound,
 EXISTS(SELECT FROM public.payment_truth_events v WHERE v.settlement_intent_id=b.intent AND v.review_required_at IS NOT NULL) AS review,
 (SELECT jsonb_agg(jsonb_build_object('id',r.source_evidence_id,'amount',r.amount_minor::text,
    'same',r.event_id=t.id AND r.payment_attempt_id=e.payment_attempt_id AND r.currency=b.currency
      AND re.settlement_intent_id=b.intent AND re.payment_attempt_id=e.payment_attempt_id AND re.provider=e.provider ${checks},
    'sameScope',CASE WHEN jsonb_typeof(e.payload->'livemode')='boolean'
      AND jsonb_typeof(re.payload->'livemode')='boolean'
      AND jsonb_typeof(e.payload->'providerAccountRef')='string'
      AND jsonb_typeof(re.payload->'providerAccountRef')='string'
      AND nullif(btrim(e.payload->>'providerAccountRef'),'') IS NOT NULL
      AND nullif(btrim(re.payload->>'providerAccountRef'),'') IS NOT NULL
      THEN re.payload->'livemode'=e.payload->'livemode'
       AND re.payload->'providerAccountRef'=e.payload->'providerAccountRef' END,
    'kind',r.observation_kind,'state',r.status,'ref',r.operation_id,
    -- A legacy snapshot may lack a typed block. A present block must preserve JSON types before text extraction.
    'typedShape',typed.refund IS NULL OR (
      jsonb_typeof(typed.refund->'operationId')='string'
      AND jsonb_typeof(typed.refund#>'{originalPaymentMoney,amountMinor}')='number'
      AND jsonb_typeof(typed.refund#>'{originalPaymentMoney,currency}')='string'
      AND CASE WHEN typed.refund->>'kind'='full-reversal' THEN NOT (typed.refund ? 'refundedMoney')
        ELSE typed.refund->>'kind' IN ('event-delta','cumulative-snapshot')
          AND jsonb_typeof(typed.refund#>'{refundedMoney,amountMinor}')='number'
          AND jsonb_typeof(typed.refund#>'{refundedMoney,currency}')='string' END) IS TRUE,
    'operation',typed.refund->>'operationId',
    'typedKind',typed.refund->>'kind',
    'original',typed.refund#>>'{originalPaymentMoney,amountMinor}',
    'originalCurrency',typed.refund#>>'{originalPaymentMoney,currency}',
    'refund',typed.refund#>>'{refundedMoney,amountMinor}',
    'refundCurrency',typed.refund#>>'{refundedMoney,currency}',
    'reason',typed.refund->>'reason',
    'recordedAt',to_char(r.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')) ORDER BY r.source_evidence_id)
   FROM public.payment_refund_evidence r JOIN public.payment_provider_attempt_evidence re ON re.id=r.source_evidence_id
   CROSS JOIN LATERAL (SELECT re.payload#>'{openlupEvidence,refund}' AS refund) typed
   WHERE r.payment_intent_id=b.intent) AS refunds
FROM batch b
LEFT JOIN public.commerce_settlement_transitions s ON s.intent_id=b.intent AND s.outcome='succeeded'
LEFT JOIN public.payment_truth_events t ON t.settlement_intent_id=b.intent AND t.settlement_transition_id=s.id
 AND t.state='settled' AND t.outcome='captured' AND t.id::text=s.payload->>'paymentTruthEventId'
 AND t.source_evidence=s.payload->'sourceEvidence'
LEFT JOIN public.payment_provider_attempt_evidence e ON e.settlement_intent_id=b.intent
 AND e.id::text=t.source_evidence->>'sourceReference' AND t.source_event_id NOT LIKE 'sandbox:%'
LEFT JOIN public.payment_simulator_observations sim ON sim.id::text=t.source_evidence->>'sourceReference'
 AND t.source_event_id='sandbox:'||sim.id::text AND t.source_evidence->>'sourceKind'='accepted_event'
 AND sim.outcome='captured' AND sim.event_fingerprint=t.source_evidence->>'payloadFingerprint'
 AND sim.attempt_id::text=t.source_evidence->>'attemptRef'
 AND EXISTS (SELECT FROM public.payment_simulator_attempts a WHERE a.id=sim.attempt_id AND a.settlement_intent_id=b.intent
   AND a.state='captured' AND a.last_observation_id=sim.id AND sim.occurred_at=t.occurred_at)
-- The native sandbox renewal rail stores its observation and terminal receipt
-- in the renewal ledger. Neither record alone proves a simulated payment.
LEFT JOIN public.subscription_renewal_outcomes sr ON sr.renewal_operation_id=b.sandbox_operation
 AND sr.event_key='sandbox-observation:'||b.sandbox_operation::text
 AND sr.operation_fingerprint=b.operation_fingerprint AND sr.external_ref=b.external_ref
 AND s.to_status='settled' AND sr.outcome='succeeded' AND sr.occurred_at=s.occurred_at AND s.occurred_at=b.settled_at
 AND s.payload->>'renewalOperationId'=b.sandbox_operation::text
 AND s.payload->>'renewalOperationFingerprint'=b.operation_fingerprint
 AND NOT (s.payload ? 'paymentTruthEventId')
 AND NOT EXISTS (SELECT FROM public.payment_truth_events v WHERE v.settlement_intent_id=b.intent)
 AND EXISTS (SELECT FROM public.subscription_renewal_outcomes terminal
   WHERE terminal.renewal_operation_id=sr.renewal_operation_id
     AND terminal.event_key=b.identity_key||':provider-success:'||sr.external_ref
     AND s.idempotency_key=terminal.event_key||':settlement'
     AND terminal.outcome=sr.outcome AND terminal.external_ref=sr.external_ref
     AND terminal.operation_fingerprint=sr.operation_fingerprint AND terminal.occurred_at=sr.occurred_at)
ORDER BY b.id`;
}

export const settlementQuery = query("", "");
export const reconciliationQuery = query(
  `${settlementAdjustmentColumns}
   EXISTS (SELECT FROM pending_refunds p WHERE p.provider=e.provider
     AND (p.payment_attempt_id=e.payment_attempt_id OR p.provider_payment_id=e.provider_payment_id)
     AND (jsonb_typeof(p.mode)='boolean' AND p.mode<>e.payload->'livemode') IS NOT TRUE
     AND (jsonb_typeof(p.account)='string' AND nullif(btrim(p.account#>>'{}'),'') IS NOT NULL
       AND p.account<>e.payload->'providerAccountRef') IS NOT TRUE
     AND NOT EXISTS (SELECT FROM public.payment_refund_evidence r
       WHERE r.source_evidence_id=p.id AND r.payment_intent_id=b.intent
         AND r.event_id=t.id AND r.payment_attempt_id=e.payment_attempt_id)) AS "unappliedRefund",
   to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "observedAt",`,
  `AND re.signature_verified AND re.event_type='payment.refunded' AND re.currency=b.currency
      AND re.provider_payment_id=e.provider_payment_id AND r.provider_reference=e.provider_payment_id`,
  // Ingress can commit before application, even before an attempt is bound.
  // Bound the scan by the batch's evidence IDs. Refund intent metadata can contradict the capture.
  `, batch_references AS MATERIALIZED (
    SELECT payment_attempt_id, provider_payment_id FROM public.payment_provider_attempt_evidence
    WHERE provider=$2 AND settlement_intent_id IN (SELECT intent FROM batch)
  ), pending_refunds AS MATERIALIZED (
    SELECT p.id, p.provider, p.payment_attempt_id, p.provider_payment_id,
      p.payload->'livemode' AS mode, p.payload->'providerAccountRef' AS account
    FROM public.payment_provider_attempt_evidence p
    WHERE p.provider=$2 AND p.signature_verified AND p.event_type='payment.refunded'
      AND (p.payment_attempt_id IN (SELECT payment_attempt_id FROM batch_references)
        OR p.provider_payment_id IN (SELECT provider_payment_id FROM batch_references))
  )`,
);
