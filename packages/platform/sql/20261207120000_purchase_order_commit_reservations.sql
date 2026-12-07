-- Commit purchase-order inventory reservations on native settlement, guard paid
-- orders from reservation expiry, and release committed holds on full refund.

CREATE OR REPLACE FUNCTION public.commerce_record_settlement(
  p_idempotency_key text,
  p_intent_id uuid,
  p_outcome text,
  p_external_ref text DEFAULT NULL,
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_occurred_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_intent public.commerce_settlement_intents%ROWTYPE;
  v_from text;
  v_transition public.commerce_settlement_transitions%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
BEGIN
  IF p_idempotency_key IS NULL OR char_length(btrim(p_idempotency_key)) < 8
    OR p_intent_id IS NULL
    OR p_outcome IS NULL OR p_outcome NOT IN ('succeeded', 'failed')
  THEN
    RAISE EXCEPTION 'commerce_settlement_record_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_intent
    FROM public.commerce_settlement_intents WHERE id = p_intent_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_settlement_record_intent_not_found' USING ERRCODE = '22023';
  END IF;

  IF p_outcome='succeeded' THEN
    PERFORM public.payment_provider_lock_aggregate(p_intent_id);
  END IF;

  SELECT * INTO v_order
    FROM public.commerce_orders WHERE id = v_intent.order_id FOR UPDATE;

  SELECT * INTO v_intent
    FROM public.commerce_settlement_intents WHERE id = p_intent_id FOR UPDATE;

  SELECT * INTO v_transition
    FROM public.commerce_settlement_transitions
   WHERE intent_id = p_intent_id AND idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN public.commerce_settlement_response(v_intent, v_transition.id, v_transition.outcome, true);
  END IF;

  IF v_intent.status = 'settled' THEN
    RAISE EXCEPTION 'commerce_settlement_record_intent_already_settled' USING ERRCODE = '22023';
  END IF;

  -- Write-once, and compared rather than overwritten: a channel that hands back a different handle
  -- for the same intent is describing a different payment.
  IF v_intent.external_ref IS NOT NULL AND p_external_ref IS NOT NULL
    AND v_intent.external_ref IS DISTINCT FROM p_external_ref
  THEN
    RAISE EXCEPTION 'commerce_settlement_record_external_reference_immutable' USING ERRCODE = '22023';
  END IF;

  v_from := v_intent.status;

  IF p_outcome = 'succeeded' THEN
    -- An order somebody took off the table between the ask and the answer is not paid into. The
    -- money question then belongs to whoever cancelled it, and this kernel has no refund verb.
    IF v_order.status <> 'pending_payment' THEN
      RAISE EXCEPTION 'commerce_settlement_record_order_not_payable' USING ERRCODE = '22023';
    END IF;

    UPDATE public.commerce_settlement_intents
       SET status = 'settled',
           settled_at = p_occurred_at,
           external_ref = COALESCE(external_ref, p_external_ref),
           failure_reason = NULL,
           updated_at = p_occurred_at
     WHERE id = p_intent_id
     RETURNING * INTO v_intent;

    -- The order transition is the delegation onto the order rail: that rail owns `paid`, owns the
    -- notification it produces, and its emitter fires from this statement without this forward
    -- restating a single line of it.
    UPDATE public.commerce_orders
       SET status = 'paid', paid_at = p_occurred_at, updated_at = p_occurred_at
     WHERE id = v_intent.order_id
     RETURNING * INTO v_order;

    IF v_order.subscription_cycle_id IS NOT NULL THEN
      SELECT * INTO v_cycle
        FROM public.subscription_cycles WHERE id = v_order.subscription_cycle_id FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'commerce_settlement_record_cycle_not_found' USING ERRCODE = '22023';
      END IF;
      IF v_cycle.status NOT IN ('planned', 'payment_pending') THEN
        RAISE EXCEPTION 'commerce_settlement_record_cycle_not_payable' USING ERRCODE = '22023';
      END IF;

      SELECT * INTO v_subscription
        FROM public.subscriptions WHERE id = v_cycle.subscription_id FOR UPDATE;

      UPDATE public.subscription_cycles
         SET status = 'paid', updated_at = p_occurred_at
       WHERE id = v_cycle.id;

      -- Departure 8, revised: one cadence past the cycle that was just paid for PLUS the whole
      -- days the payment itself was late -- so a recovery that took eleven days moves the next
      -- delivery out by eleven days instead of stacking it on top of the parcel just shipped.
      -- Whole days only, so an on-time settlement still lands on the original grid, to the
      -- second. The inner GREATEST refuses a negative shift for an early payment; LEAST bounds a
      -- channel that reports a future instant; the outer GREATEST is the invariant itself -- this
      -- date may extend and may never move earlier, whoever set the value it is replacing. A
      -- subscription nobody is running any more is not slid: settlement truth still applies to a
      -- cancelled subscription, but its schedule is not this function's to revive.
      UPDATE public.subscriptions
         SET next_cycle_at = GREATEST(
               next_cycle_at,
               v_cycle.scheduled_at + make_interval(days =>
                 GREATEST(0, floor(extract(epoch FROM
                   (LEAST(p_occurred_at, now()) - v_cycle.scheduled_at)) / 86400.0)::int)
                 + cadence_days)),
             updated_at = p_occurred_at
       WHERE id = v_subscription.id
         AND status = 'active';

      INSERT INTO public.subscription_events
        (subscription_id, event_type, idempotency_key, payload, occurred_at)
      VALUES (v_subscription.id, 'subscription.cycle_settled',
              p_idempotency_key || ':subscription',
              jsonb_build_object('cycleId', v_cycle.id, 'orderId', v_order.id,
                                 'settlementId', v_intent.id),
              p_occurred_at)
      ON CONFLICT (subscription_id, idempotency_key) DO NOTHING;
    END IF;

    -- Pin paid purchase-order holds so expiry, ATP, stock preview and fulfillment
    -- retain them until pack/handoff consumption or full refund release.
    PERFORM id
      FROM public.fulfillment_inventory_reservations
     WHERE purchase_order_id = v_order.id
       AND status = 'held'
     ORDER BY id
     FOR UPDATE;

    IF FOUND THEN
      UPDATE public.fulfillment_inventory_reservations
         SET status = 'committed',
             expires_at = NULL,
             terminal_reason = NULL,
             updated_at = COALESCE(p_occurred_at, now())
       WHERE purchase_order_id = v_order.id
         AND status = 'held';
    END IF;
  ELSE
    -- Departure 4: the order is untouched, so it stays `pending_payment` and can be settled again.
    UPDATE public.commerce_settlement_intents
       SET status = 'failed',
           external_ref = COALESCE(external_ref, p_external_ref),
           failure_reason = COALESCE(NULLIF(btrim(COALESCE(p_metadata, '{}'::jsonb)->>'reason'), ''),
                                     'declined'),
           updated_at = p_occurred_at
     WHERE id = p_intent_id
     RETURNING * INTO v_intent;
  END IF;

  INSERT INTO public.commerce_settlement_transitions
    (intent_id, from_status, to_status, outcome, idempotency_key, payload, occurred_at)
  VALUES (p_intent_id, v_from, v_intent.status, p_outcome, p_idempotency_key,
          COALESCE(p_metadata, '{}'::jsonb), p_occurred_at)
  RETURNING * INTO v_transition;

  RETURN public.commerce_settlement_response(v_intent, v_transition.id, p_outcome, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.fulfillment_expire_purchase_reservations(p_now timestamptz DEFAULT pg_catalog.now(),p_limit integer DEFAULT 100)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE reservation record; order_status text; count integer:=0;
BEGIN
  IF p_now IS NULL OR NOT pg_catalog.isfinite(p_now) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'fulfillment_purchase_expiry_invalid_input' USING ERRCODE='22023';
  END IF;
  PERFORM public.inventory_admission_try_enter();
  FOR reservation IN SELECT id,purchase_order_id FROM public.fulfillment_inventory_reservations
    WHERE purchase_order_id IS NOT NULL AND status='held' AND expires_at<=p_now
      AND NOT EXISTS (
        SELECT 1 FROM public.commerce_orders o
        WHERE o.id=fulfillment_inventory_reservations.purchase_order_id
          AND o.status IN ('paid','fulfillment_pending','fulfilled')
      )
    ORDER BY expires_at,id LIMIT p_limit LOOP
    SELECT o.status INTO order_status FROM public.commerce_orders o
      WHERE o.id=reservation.purchase_order_id FOR SHARE SKIP LOCKED;
    IF NOT FOUND OR order_status IN ('paid','fulfillment_pending','fulfilled') THEN
      CONTINUE;
    END IF;
    UPDATE public.fulfillment_inventory_reservations SET status='expired',terminal_reason='reservation_expired',updated_at=p_now
      WHERE id=reservation.id AND status='held' AND expires_at<=p_now;
    IF FOUND THEN
      count:=count+1;
    END IF;
  END LOOP;
  RETURN pg_catalog.jsonb_build_object('contractVersion','inventory.v0','expiredCount',count);
END;
$$;

CREATE OR REPLACE FUNCTION public.fulfillment_release_purchase_reservation(
  p_idempotency_key text,p_reservation_id uuid,p_reason text DEFAULT 'released',
  p_metadata jsonb DEFAULT '{}',p_now timestamptz DEFAULT now()
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  receipt public.fulfillment_purchase_reservation_receipts%ROWTYPE;
  reservation public.fulfillment_inventory_reservations%ROWTYPE;
  command jsonb; answer jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR char_length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 200
    OR p_reservation_id IS NULL OR btrim(COALESCE(p_reason,''))='' OR p_now IS NULL OR NOT isfinite(p_now)
    OR p_metadata IS NULL OR jsonb_typeof(p_metadata)<>'object' THEN
    RAISE EXCEPTION 'fulfillment_purchase_release_invalid_input' USING ERRCODE='22023';
  END IF;
  command:=jsonb_build_object('action','release','reservationId',p_reservation_id,'reason',p_reason,'metadata',p_metadata);
  SELECT * INTO receipt FROM public.fulfillment_purchase_reservation_receipts WHERE idempotency_key=p_idempotency_key;
  IF NOT FOUND THEN
    PERFORM public.inventory_admission_try_enter();
    PERFORM pg_advisory_xact_lock(hashtextextended('purchase-reservation:'||p_idempotency_key,0));
    SELECT * INTO receipt FROM public.fulfillment_purchase_reservation_receipts WHERE idempotency_key=p_idempotency_key;
  END IF;
  IF FOUND THEN
    IF receipt.command<>command THEN RAISE EXCEPTION 'fulfillment_purchase_reservation_idempotency_conflict' USING ERRCODE='23505'; END IF;
    RETURN receipt.result||jsonb_build_object('replayed',true);
  END IF;
  SELECT * INTO reservation FROM public.fulfillment_inventory_reservations
    WHERE id=p_reservation_id AND purchase_order_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'inventory_reservation_not_found' USING ERRCODE='22023'; END IF;
  IF reservation.status='held'
    OR (reservation.status='committed' AND NOT EXISTS (
      SELECT 1 FROM public.commerce_orders o
      WHERE o.id=reservation.purchase_order_id
        AND o.status IN ('paid','fulfillment_pending','fulfilled')
    )) THEN
    UPDATE public.fulfillment_inventory_reservations SET status='released',terminal_reason=p_reason,updated_at=p_now
      WHERE id=p_reservation_id RETURNING * INTO reservation;
    answer:=jsonb_build_object('contractVersion','inventory.v0','reservationId',p_reservation_id,'status',reservation.status,'replayed',false);
  ELSE
    answer:=jsonb_build_object('contractVersion','inventory.v0','reservationId',p_reservation_id,'status',reservation.status,'replayed',true);
  END IF;
  INSERT INTO public.fulfillment_purchase_reservation_receipts(idempotency_key,command,result,created_at)
    VALUES(p_idempotency_key,command,answer,p_now);
  RETURN answer;
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_refund_apply_result(
 p_idempotency_key text,p_payment_intent_id uuid,p_payment_event_id uuid,p_result_status text,
 p_occurred_at timestamptz,p_failure_reason text,p_failure_class text,p_failure_class_decided_by text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE i public.commerce_settlement_intents; s public.payment_provider_states; a public.payment_provider_attempts;
 e public.payment_provider_attempt_evidence; purchase public.commerce_orders; held record; accepted jsonb;
 amount bigint; fingerprint text; receipt public.payment_provider_receipts; kind text:='state_changed';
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
 IF p_payment_event_id IS NOT NULL THEN
  SELECT * INTO e FROM public.payment_provider_attempt_evidence WHERE id=p_payment_event_id FOR UPDATE;
  IF e.id IS NULL OR e.settlement_intent_id IS DISTINCT FROM i.id THEN
   RAISE EXCEPTION 'payment_control_result_event_mismatch' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS NULL THEN RAISE EXCEPTION 'payment_control_result_attempt_unresolved' USING ERRCODE='22023'; END IF;
  IF e.payment_attempt_id IS DISTINCT FROM a.id THEN RAISE EXCEPTION 'payment_control_result_attempt_mismatch' USING ERRCODE='22023'; END IF;
  IF e.currency IS NOT NULL AND e.currency<>i.currency_code THEN
   RAISE EXCEPTION 'payment_control_result_currency_mismatch' USING ERRCODE='22023'; END IF;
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
    WHERE activation.order_id=purchase.id AND sub.status IN ('active','pending_activation')) THEN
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
