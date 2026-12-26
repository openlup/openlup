CREATE OR REPLACE FUNCTION public.payment_refund_apply_result(
 p_idempotency_key text,p_payment_intent_id uuid,p_payment_event_id uuid,p_result_status text,
 p_occurred_at timestamptz,p_failure_reason text,p_failure_class text,p_failure_class_decided_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE i public.commerce_settlement_intents; s public.payment_provider_states; a public.payment_provider_attempts;
 e public.payment_provider_attempt_evidence; purchase public.commerce_orders; held record; accepted jsonb;
 amount bigint; fingerprint text; receipt public.payment_provider_receipts; kind text:='state_changed';
 payment_scope jsonb; capture_charge jsonb;
 target_status text; answer jsonb; financial jsonb;
BEGIN
 IF p_idempotency_key IS NULL OR length(p_idempotency_key)<8 OR btrim(p_idempotency_key)=''
  OR p_payment_intent_id IS NULL OR p_result_status IS NULL OR p_result_status NOT IN ('refunded','partially_refunded','disputed')
  OR p_occurred_at IS NULL THEN RAISE EXCEPTION 'payment_control_result_invalid_input' USING ERRCODE='22023'; END IF;
 PERFORM public.payment_provider_lock_aggregate(p_payment_intent_id);
 fingerprint:=md5(p_payment_intent_id::text||'|'||COALESCE(p_payment_event_id::text,'')||'|'||p_result_status||'|'||p_occurred_at::text||'|'||COALESCE(p_failure_reason,'')||CASE WHEN p_failure_class IS NULL THEN '' ELSE '|failure_class='||p_failure_class END);
 SELECT * INTO receipt FROM public.payment_provider_receipts WHERE scope='commerce.payment_result.apply' AND idempotency_key=p_idempotency_key FOR UPDATE;
 IF FOUND THEN
  IF receipt.status='completed' AND receipt.request_fingerprint=fingerprint AND receipt.response_payload IS NOT NULL THEN
   RETURN jsonb_set(receipt.response_payload,'{paymentResult,replayed}','true'::jsonb,false); END IF;
  RAISE EXCEPTION 'payment_control_result_idempotency_conflict' USING ERRCODE='23505'; END IF;
 SELECT * INTO i FROM public.commerce_settlement_intents WHERE id=p_payment_intent_id;
 SELECT * INTO s FROM public.payment_provider_states WHERE id=p_payment_intent_id FOR UPDATE;
 SELECT * INTO a FROM public.payment_provider_attempts WHERE id=s.active_attempt_id AND settlement_intent_id=i.id FOR UPDATE;
 IF a.id IS NULL THEN RAISE EXCEPTION 'payment_control_result_active_attempt_not_found' USING ERRCODE='22023'; END IF;
 IF s.status NOT IN ('succeeded','partially_refunded','refunded','disputed') THEN
  RAISE EXCEPTION 'payment_control_result_refund_or_dispute_requires_success' USING ERRCODE='22023'; END IF;
 SELECT * INTO purchase FROM public.commerce_orders WHERE id=i.order_id;
 payment_scope:=public.commerce_checkout_payment_scope_v1(i.id);
 -- Renewal cycle snapshots do not carry the initial order's refundable positions.
 IF payment_scope IS NOT NULL AND s.target_kind='subscription_cycle' AND p_result_status<>'disputed' THEN
  RAISE EXCEPTION 'payment_renewal_refund_positions_required' USING ERRCODE='22023'; END IF;
 IF payment_scope IS NOT NULL AND p_payment_event_id IS NULL THEN
  RAISE EXCEPTION 'payment_refund_evidence_required' USING ERRCODE='22023'; END IF;
 IF p_payment_event_id IS NOT NULL THEN
  SELECT * INTO e FROM public.payment_provider_attempt_evidence WHERE id=p_payment_event_id FOR UPDATE;
  IF e.id IS NULL OR e.settlement_intent_id IS DISTINCT FROM i.id THEN
   RAISE EXCEPTION 'payment_control_result_event_mismatch' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS NULL THEN RAISE EXCEPTION 'payment_control_result_attempt_unresolved' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS DISTINCT FROM a.id THEN RAISE EXCEPTION 'payment_control_result_attempt_mismatch' USING ERRCODE='22023'; END IF;
  IF e.currency IS NOT NULL AND e.currency<>i.currency_code THEN
   RAISE EXCEPTION 'payment_control_result_currency_mismatch' USING ERRCODE='22023'; END IF;
  -- A scoped checkout needs the signed capture for this exact payment. A
  -- snapshot on a different charge cannot start a second cumulative series.
  IF payment_scope IS NOT NULL THEN
   IF i.status<>'settled' OR i.channel_key IS DISTINCT FROM a.provider
    OR payment_scope->>'providerKey' IS DISTINCT FROM a.provider
    OR payment_scope->>'mode' IS DISTINCT FROM 'test'
    OR jsonb_typeof(payment_scope->'accountRef') IS DISTINCT FROM 'string'
    OR nullif(btrim(payment_scope->>'accountRef'),'') IS NULL
    OR e.provider IS DISTINCT FROM a.provider OR e.provider_payment_id IS DISTINCT FROM a.provider_attempt_id
    OR e.signature_verified IS NOT TRUE OR e.currency IS DISTINCT FROM i.currency_code
    OR e.payload->'livemode' IS DISTINCT FROM 'false'::jsonb
    OR e.payload->'providerAccountRef' IS DISTINCT FROM payment_scope->'accountRef'
    OR e.event_type IS DISTINCT FROM (CASE WHEN p_result_status='disputed' THEN 'payment.disputed' ELSE 'payment.refunded' END)
    OR public.payment_provider_capture_review_required(i.id,a.id) THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
   END IF;
   -- Direct retries of retained disputes must respect the same full-amount
   -- boundary as webhook processing, regardless of which capture settled first.
   IF p_result_status='disputed' AND a.request_payload->>'purpose'='initial'
      AND e.amount_minor IS DISTINCT FROM i.amount_minor THEN
    RAISE EXCEPTION 'payment_control_result_amount_mismatch' USING ERRCODE='22023';
   END IF;
   SELECT c.payload->'providerChargeId' INTO capture_charge
    FROM public.payment_truth_events t JOIN public.payment_provider_attempt_evidence c
      ON c.settlement_intent_id=t.settlement_intent_id AND t.source_event_id='provider:'||c.id::text
      AND t.source_evidence->>'sourceKind'='accepted_event' AND t.source_evidence->>'sourceReference'=c.id::text
      AND t.source_evidence->>'attemptRef'=a.id::text AND t.source_evidence->>'payloadFingerprint'=c.event_fingerprint
    WHERE t.settlement_intent_id=i.id AND t.state='settled' AND t.outcome='captured' AND t.review_required_at IS NULL
      AND t.amount_minor=i.amount_minor AND t.currency_code=i.currency_code
      AND c.payment_attempt_id=a.id AND c.provider=e.provider AND c.provider_payment_id=e.provider_payment_id
      AND c.signature_verified AND c.event_type='payment.succeeded' AND c.captured_amount_basis='provider_capture_v1'
      AND c.amount_minor=i.amount_minor AND c.currency=i.currency_code
      AND c.payload->'livemode'=e.payload->'livemode' AND c.payload->'providerAccountRef'=e.payload->'providerAccountRef';
   IF NOT FOUND THEN
    -- A reconciliation read proves settlement, but only a signed capture
    -- identifies the charge. Resolve ambiguity before comparing a refund.
    SELECT to_jsonb(min(c.payload->>'providerChargeId')) INTO capture_charge
    FROM public.payment_truth_events t
    JOIN public.payment_provider_attempt_evidence r ON r.settlement_intent_id=t.settlement_intent_id
      AND t.source_event_id='provider:'||r.id::text AND t.source_evidence->>'sourceKind'='reconciliation_read'
      AND t.source_evidence->>'sourceReference'=r.id::text AND t.source_evidence->>'attemptRef'=a.id::text
      AND t.source_evidence->>'payloadFingerprint'=r.event_fingerprint
    JOIN public.payment_provider_attempt_evidence c ON c.settlement_intent_id=t.settlement_intent_id
      AND c.payment_attempt_id=a.id AND c.provider=e.provider AND c.provider_payment_id=e.provider_payment_id
      AND c.received_via='payment.control.v0' AND c.signature_verified AND c.event_type='payment.succeeded'
      AND c.captured_amount_basis='provider_capture_v1' AND c.amount_minor=i.amount_minor AND c.currency=i.currency_code
      AND c.payload->'livemode'=e.payload->'livemode' AND c.payload->'providerAccountRef'=e.payload->'providerAccountRef'
    WHERE t.settlement_intent_id=i.id AND t.state='settled' AND t.outcome='captured' AND t.review_required_at IS NULL
      AND t.amount_minor=i.amount_minor AND t.currency_code=i.currency_code
      AND a.status='succeeded' AND s.provider_payment_id=e.provider_payment_id
      AND a.request_payload->>'mode'='test' AND a.request_payload->>'purpose'='initial'
      AND a.request_payload->'paymentScope'=payment_scope
      AND r.payment_attempt_id=a.id AND r.provider=e.provider AND r.provider_payment_id=e.provider_payment_id
      AND r.received_via='reconciliation_read.v1' AND r.signature_verified IS NULL
      AND r.event_type='payment.succeeded' AND r.captured_amount_basis='provider_capture_v1'
      AND r.amount_minor=i.amount_minor AND r.currency=i.currency_code
    HAVING count(DISTINCT c.payload->'providerChargeId')=1
      AND bool_and(coalesce(jsonb_typeof(c.payload->'providerChargeId')='string'
        AND btrim(c.payload->>'providerChargeId')<>'',false));
   END IF;
   IF NOT FOUND OR (p_result_status<>'disputed' AND (
      s.status='disputed' OR EXISTS (
        SELECT FROM public.payment_provider_attempt_evidence d
        WHERE d.settlement_intent_id=i.id AND d.payment_attempt_id=a.id AND d.signature_verified
          AND d.event_type='payment.disputed' AND d.provider=e.provider AND d.provider_payment_id=e.provider_payment_id
          AND d.payload->'livemode'=e.payload->'livemode' AND d.payload->'providerAccountRef'=e.payload->'providerAccountRef')
      OR jsonb_typeof(capture_charge) IS DISTINCT FROM 'string'
      OR nullif(btrim(capture_charge#>>'{}'),'') IS NULL
      OR e.payload#>'{openlupEvidence,refund,operationId}' IS DISTINCT FROM capture_charge
      OR e.payload#>(SELECT refund_operation_path FROM public.payment_provider_profile(e.provider)) IS DISTINCT FROM capture_charge
      OR e.payload#>>'{openlupEvidence,refund,kind}' IS DISTINCT FROM 'cumulative-snapshot'
      OR e.payload#>'{openlupEvidence,refund,originalPaymentMoney}' IS DISTINCT FROM
        jsonb_build_object('amountMinor',i.amount_minor,'currency',i.currency_code)
      OR e.payload#>'{openlupEvidence,refund,refundedMoney}' IS DISTINCT FROM
        jsonb_build_object('amountMinor',e.payload#>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)),
          'currency',i.currency_code))) THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
   END IF;
  END IF;
  IF p_result_status IN ('refunded','partially_refunded') THEN
   amount:=CASE WHEN (SELECT refund_kind FROM public.payment_provider_profile(e.provider))='cumulative-snapshot' AND e.payload#>>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)) ~ '^[0-9]{1,10}$'
    THEN (e.payload#>>(SELECT refund_amount_path FROM public.payment_provider_profile(e.provider)))::bigint
    WHEN e.payload#>>'{openlupEvidence,refund,kind}'='event-delta' THEN
     CASE WHEN e.payload#>>'{openlupEvidence,refund,refundedMoney,amountMinor}' ~ '^[0-9]{1,10}$'
      THEN (e.payload#>>'{openlupEvidence,refund,refundedMoney,amountMinor}')::bigint END
    ELSE e.amount_minor END;
   IF (SELECT refund_status_match FROM public.payment_provider_profile(e.provider)) AND ((p_result_status='refunded') IS DISTINCT FROM (amount=i.amount_minor)) THEN
    RAISE EXCEPTION 'payment_control_result_refund_snapshot_unproven' USING ERRCODE='22023'; END IF;
   accepted:=public.payment_refund_evidence_record(e.id,e.provider_payment_id,amount,e.currency);
   IF (SELECT refund_ignore_old FROM public.payment_provider_profile(e.provider)) AND (accepted->>'status'='ignored' OR (s.status='refunded' AND p_result_status='partially_refunded')) THEN
    kind:=(SELECT refund_ignored_kind FROM public.payment_provider_profile(e.provider)); END IF;
  END IF;
 END IF;
 target_status:=CASE WHEN kind LIKE 'ignored%' THEN s.status ELSE p_result_status END;
 IF kind='state_changed' THEN
  UPDATE public.payment_provider_states SET status=p_result_status,payment_status=p_result_status,
   metadata=metadata||jsonb_build_object('paymentStatus',p_result_status,'source','payment.control.v0'),updated_at=now() WHERE id=s.id;
  IF p_result_status='refunded' THEN
   IF e.id IS NOT NULL THEN UPDATE public.payment_provider_attempt_evidence SET processed_at=now(),processing_status='processed' WHERE id=e.id; END IF;
   UPDATE public.commerce_orders SET status='refunded',metadata=metadata||jsonb_build_object(
    'paymentStatus','refunded','source','payment.control.v0'),updated_at=now() WHERE id=purchase.id;
   IF purchase.subscription_cycle_id IS NULL OR EXISTS(SELECT 1 FROM public.subscription_activations activation
    JOIN public.subscriptions sub ON sub.id=activation.subscription_id
    WHERE activation.order_id=purchase.id) THEN
    FOR held IN SELECT id FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=purchase.id AND status IN ('held','committed') ORDER BY id FOR UPDATE LOOP
     PERFORM public.fulfillment_release_purchase_reservation('payment-refund:'||held.id,held.id,
      CASE WHEN purchase.subscription_cycle_id IS NULL THEN 'one_time_order_refunded' ELSE 'subscription_activation_refunded' END,'{}'::jsonb,p_occurred_at);
    END LOOP;
   END IF;
   financial:=public.commerce_order_provider_refund_evidence(purchase.id);
   IF financial IS NOT NULL AND financial->>'currency'=purchase.currency_code AND purchase.metadata->>'source' IS DISTINCT FROM 'admin_manual_refund' THEN
    INSERT INTO public.outbox_events(aggregate_type,aggregate_id,event_type,idempotency_key,payload,metadata)
    VALUES('commerce_order',purchase.id,'commerce.order.refund_processed','order_refund_processed:'||purchase.id,
     financial||jsonb_build_object('orderId','order_'||purchase.id,'orderUuid',purchase.id,'occurredAt',p_occurred_at),
     jsonb_build_object('source','payment_refund_apply_result')) ON CONFLICT(event_type,idempotency_key) DO NOTHING;
   END IF;
  END IF;
 END IF;
 IF e.id IS NOT NULL THEN UPDATE public.payment_provider_attempt_evidence SET processed_at=now(),
  processing_status=CASE WHEN kind LIKE 'ignored%' THEN 'ignored' ELSE 'processed' END WHERE id=e.id; END IF;
 IF p_failure_class IS NOT NULL THEN UPDATE public.payment_provider_attempts SET failure_class=p_failure_class,
  response_payload=response_payload||CASE WHEN p_failure_class_decided_by IS NULL THEN '{}'::jsonb
   ELSE jsonb_build_object('failureClassDecidedBy',p_failure_class_decided_by) END WHERE id=a.id; END IF;
 INSERT INTO public.payment_provider_transitions(settlement_intent_id,payment_attempt_id,provider_event_id,transition_kind,
  from_status,to_status,reason,idempotency_key,occurred_at,payload)
 VALUES(i.id,a.id,e.id,CASE WHEN p_result_status='disputed' THEN 'dispute' ELSE 'refund' END,s.status,target_status,kind,
  p_idempotency_key||':payment_result',p_occurred_at,jsonb_build_object('orderId',purchase.id,'resultStatus',p_result_status,'source','payment.control.v0'));
 answer:=jsonb_build_object('contractVersion','commerce.v0','paymentResult',jsonb_build_object('paymentIntentId',i.id,
  'paymentAttemptId',a.id,'paymentId',s.payment_id,'orderId',purchase.id,'status',target_status,'kind',kind,'idempotencyKey',p_idempotency_key,'replayed',false));
 INSERT INTO public.payment_provider_receipts(scope,idempotency_key,request_fingerprint,status,response_payload,metadata)
 VALUES('commerce.payment_result.apply',p_idempotency_key,fingerprint,'completed',answer,jsonb_build_object('paymentIntentId',i.id,'paymentAttemptId',a.id));
 RETURN answer;
END;
$$;
