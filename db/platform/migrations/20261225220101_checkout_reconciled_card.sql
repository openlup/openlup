CREATE OR REPLACE FUNCTION public.commerce_checkout_offline_card_method(p_intent uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT min(m.provider_method_ref)
  FROM public.commerce_settlement_intents i
  JOIN public.commerce_orders o ON o.id=i.order_id
  JOIN public.payment_truth_events t ON t.settlement_intent_id=i.id
    AND t.state='settled' AND t.outcome='captured'
  JOIN public.payment_provider_attempt_evidence e ON e.settlement_intent_id=i.id
    AND e.payment_attempt_id::text=t.source_evidence->>'attemptRef' AND e.provider=i.channel_key
    AND e.signature_verified AND e.event_type='payment.succeeded'
  JOIN public.payment_provider_attempts a ON a.id=e.payment_attempt_id AND a.settlement_intent_id=i.id
    AND a.provider=e.provider AND a.provider_attempt_id=e.provider_payment_id
    AND a.request_payload->>'mode'='test' AND a.request_payload->>'purpose'='initial'
  JOIN public.payment_method_ref_receipts r ON r.scope='commerce.payment_method_ref.upsert'
    AND r.idempotency_key='provider-webhook:'||e.provider||':'||e.provider_event_id||':method-ref'
    AND r.response_payload#>>'{paymentMethodRef,clientId}'=o.client_id::text
  JOIN public.payment_method_refs m ON m.id::text=r.response_payload#>>'{paymentMethodRef,id}'
    AND m.provider_kind=i.channel_key AND m.client_id=o.client_id AND m.method_kind='card'
    AND m.status='active' AND m.active AND (m.expires_at IS NULL OR m.expires_at>now())
  WHERE i.id=p_intent AND i.status='settled' AND ((i.channel_key='card_gateway' AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card')
      OR (i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
        AND i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'
        AND a.request_payload->'paymentScope'=o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
        AND e.payload->>'providerAccountRef'=a.request_payload#>>'{paymentScope,accountRef}'
        AND e.payload->'livemode'='false'::jsonb))
    AND o.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL
    AND (t.source_evidence->>'sourceKind'='accepted_event' OR (
      -- A read can settle the order. Only the matching signed event above supplies the card.
      t.source_evidence->>'sourceKind'='reconciliation_read'
      AND t.review_required_at IS NULL AND t.amount_minor=i.amount_minor AND t.currency_code=i.currency_code
      AND a.status='succeeded' AND EXISTS (
        SELECT FROM public.payment_provider_states ps
        WHERE ps.id=i.id AND ps.active_attempt_id=a.id AND ps.payment_status='succeeded'
          AND ps.provider_payment_id=e.provider_payment_id)
      AND a.request_payload->'paymentScope'=o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'
      AND e.payload->>'providerAccountRef'=a.request_payload#>>'{paymentScope,accountRef}'
      AND e.payload->'livemode'='false'::jsonb
      AND e.received_via='payment.control.v0' AND e.captured_amount_basis='provider_capture_v1'
      AND e.amount_minor=i.amount_minor AND e.currency=i.currency_code
      AND EXISTS (
        SELECT FROM public.payment_provider_attempt_evidence c
        WHERE c.settlement_intent_id=i.id AND c.payment_attempt_id=a.id
          AND t.source_event_id='provider:'||c.id::text AND t.source_evidence->>'sourceReference'=c.id::text
          AND t.source_evidence->>'payloadFingerprint'=c.event_fingerprint
          AND c.received_via='reconciliation_read.v1' AND c.signature_verified IS NULL
          AND c.provider=e.provider AND c.provider_payment_id=e.provider_payment_id
          AND c.event_type='payment.succeeded' AND c.captured_amount_basis='provider_capture_v1'
          AND c.amount_minor=i.amount_minor AND c.currency=i.currency_code
      )))
  HAVING count(DISTINCT m.id)=1
$$;
