-- Check physical purchase coverage before paying or issuing fulfillment effects.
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
  v_checked_at timestamptz;
  v_budget jsonb;
  v_ceiling bigint;
  v_need record;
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

    -- Order lock above fences new reservations. Take the same stock locks as
    -- purchase admission before checking the quantities, even for a live hold.
    IF EXISTS (SELECT 1 FROM public.fulfillment_inventory_reservations
               WHERE purchase_order_id = v_order.id) THEN
      IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'inventory_admission_isolation_unsupported' USING ERRCODE = '22023';
      END IF;
      PERFORM s.sku FROM public.fulfillment_stock_current s
       WHERE (s.source_key, s.sku) IN (
         SELECT r.source_key, l.sku FROM public.fulfillment_inventory_reservations r
         JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id = r.id
         WHERE r.purchase_order_id = v_order.id
       ) ORDER BY s.source_key, s.sku FOR UPDATE OF s;
      PERFORM id FROM public.fulfillment_inventory_reservations
       WHERE purchase_order_id = v_order.id ORDER BY id FOR UPDATE;

      -- A delayed notification can describe a capture before the hold expired.
      -- Use fresh post-lock time, and also honor a later supplied business time.
      v_checked_at := clock_timestamp();
      IF EXISTS (
        SELECT 1 FROM public.fulfillment_inventory_reservations r
         WHERE r.purchase_order_id = v_order.id AND
           (r.status <> 'held' OR r.expires_at IS NULL OR NOT EXISTS (
             SELECT 1 FROM public.fulfillment_inventory_reservation_lines l WHERE l.reservation_id = r.id))
      ) OR EXISTS (
        SELECT 1 FROM public.payment_truth_events t
        JOIN public.commerce_settlement_intents i ON i.id = t.settlement_intent_id
        WHERE i.order_id = v_order.id AND t.review_required_at IS NOT NULL AND t.state = 'open'
      ) THEN
        RAISE EXCEPTION 'commerce_settlement_purchase_stock_review' USING ERRCODE = 'OL001';
      END IF;

      -- ATP already deducts live holds. Only elapsed units need fresh capacity.
      -- Check the unclamped hard total too, since zero ATP can hide an excess.
      FOR v_need IN
        SELECT r.source_key, l.sku, checks.at_time,
               coalesce(sum(l.quantity) FILTER (WHERE r.expires_at <= checks.at_time), 0) AS elapsed
        FROM public.fulfillment_inventory_reservations r
        JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id = r.id
        CROSS JOIN (SELECT v_checked_at AS at_time UNION SELECT greatest(v_checked_at, p_occurred_at)) checks
        WHERE r.purchase_order_id = v_order.id
        GROUP BY r.source_key, l.sku, checks.at_time
      LOOP
        SELECT least(s.for_sale_quantity, s.sale_ceiling) INTO v_ceiling
          FROM public.fulfillment_stock_current s
         WHERE s.source_key = v_need.source_key AND s.sku = v_need.sku;
        v_budget := public.inventory_available_to_promise(v_need.source_key, v_need.sku, v_need.at_time, false);
        IF v_ceiling IS NULL OR (v_budget->>'hard_hold_quantity')::bigint > v_ceiling
           OR v_need.elapsed > (v_budget->>'available_quantity')::bigint THEN
          RAISE EXCEPTION 'commerce_settlement_purchase_stock_review' USING ERRCODE = 'OL001';
        END IF;
      END LOOP;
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

    UPDATE public.fulfillment_inventory_reservations
       SET status = 'committed', expires_at = NULL, terminal_reason = NULL,
           updated_at = COALESCE(p_occurred_at, now())
     WHERE purchase_order_id = v_order.id AND status = 'held';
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

CREATE OR REPLACE FUNCTION public.payment_truth_apply_terminal(
  p_event_id uuid,
  p_idempotency_key text,
  p_outcome text,
  p_occurred_at timestamptz,
  p_failure_class text,
  p_failure_reason text,
  p_source_evidence jsonb,
  p_dunning_template_slug text,
  p_recovery_url_path text,
  p_recovery_template_slug text
)
RETURNS void
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_review boolean;
  v_event public.payment_truth_events%ROWTYPE;
  v_intent public.commerce_settlement_intents%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_settlement jsonb;
  v_dunning jsonb;
  v_accounting jsonb;
  v_positions jsonb;
  v_open_case_id uuid;
  v_transition_id uuid;
  v_dunning_case_id uuid;
  v_accounting_document_id uuid;
BEGIN
  SELECT * INTO v_event FROM public.payment_truth_events WHERE id = p_event_id;
  PERFORM public.payment_provider_lock_aggregate(v_event.settlement_intent_id);
  PERFORM 1 FROM public.commerce_orders WHERE id=(SELECT order_id FROM public.commerce_settlement_intents WHERE id=v_event.settlement_intent_id) FOR UPDATE;
  PERFORM 1 FROM public.commerce_settlement_intents WHERE id=v_event.settlement_intent_id FOR UPDATE;
  SELECT * INTO v_event FROM public.payment_truth_events WHERE id = p_event_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment_truth_event_not_found' USING ERRCODE = '22023'; END IF;
  IF v_event.state = 'settled' OR v_event.review_required_at IS NOT NULL THEN RETURN; END IF;
  IF p_outcome NOT IN ('captured', 'refused') THEN
    RAISE EXCEPTION 'payment_truth_terminal_outcome_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_outcome = 'refused' AND p_failure_class IS NULL THEN
    RAISE EXCEPTION 'payment_truth_refusal_classification_required' USING ERRCODE = '22023';
  END IF;
  IF p_failure_class IS NOT NULL AND p_failure_class NOT IN (
    'authorization_refused', 'insufficient_funds', 'method_unavailable',
    'risk_refused', 'unknown_refusal'
  ) THEN
    RAISE EXCEPTION 'payment_truth_failure_class_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_intent
    FROM public.commerce_settlement_intents WHERE id = v_event.settlement_intent_id;
  SELECT * INTO v_order FROM public.commerce_orders WHERE id = v_intent.order_id;
  IF v_intent.amount_minor IS DISTINCT FROM v_event.amount_minor
    OR v_intent.currency_code IS DISTINCT FROM v_event.currency_code
  THEN
    RAISE EXCEPTION 'payment_truth_settlement_money_mismatch' USING ERRCODE = '22023';
  END IF;

  IF v_intent.channel_key='sandbox' THEN
    PERFORM public.payment_simulator_assert_truth(v_intent.id,p_outcome,v_event.amount_minor,v_event.currency_code,p_occurred_at,p_source_evidence);
  END IF;
  PERFORM public.payment_provider_assert_truth(v_intent.id,p_outcome,v_event.amount_minor,v_event.currency_code,p_occurred_at,p_source_evidence);
  v_review := p_outcome='captured' AND (
    v_order.status='cancelled' OR public.payment_provider_capture_requires_review(v_intent.id)
  );

  -- An original renewal refusal can have committed under another event key
  -- before its provider result arrives. Its attempt-bound rung receipt admits
  -- reuse of that exact financial transition; later retry attempts settle their
  -- own keys below.
  IF p_outcome='refused' AND public.payment_provider_retry_failure_recorded(
    v_intent.id,p_idempotency_key,p_source_evidence->>'attemptRef') THEN
    SELECT transition.id INTO v_transition_id
    FROM public.subscription_retry_receipts receipt
    JOIN public.subscription_retry_obligations obligation ON obligation.id=receipt.obligation_id
    JOIN public.subscription_renewal_outcomes outcome ON outcome.renewal_operation_id=obligation.renewal_operation_id
    JOIN public.commerce_settlement_transitions transition ON transition.intent_id=v_intent.id
      AND transition.idempotency_key=outcome.event_key||':settlement' AND transition.outcome='failed'
    WHERE receipt.receipt_key=p_idempotency_key AND receipt.kind='failure' AND receipt.attempt_sequence=0
      AND obligation.renewal_operation_id=v_intent.renewal_operation_id AND outcome.outcome='refused';
  END IF;
  IF v_transition_id IS NULL AND NOT v_review THEN
    BEGIN
      v_settlement := public.commerce_record_settlement(
       p_idempotency_key || ':settlement',
       v_event.settlement_intent_id,
       CASE WHEN p_outcome = 'captured' THEN 'succeeded' ELSE 'failed' END,
       NULL,
       jsonb_build_object(
         'paymentTruthEventId', v_event.id,
         'sourceEvidence', COALESCE(p_source_evidence, '{}'::jsonb),
         'reason', p_failure_reason,
         'failureClass', p_failure_class
       ),
       p_occurred_at
     );
    EXCEPTION WHEN SQLSTATE 'OL001' THEN
      -- Preserve the verified capture through the existing review path.
      v_review := true;
    END;
    v_transition_id := (v_settlement->>'transitionId')::uuid;
  END IF;

  IF v_review THEN
    UPDATE public.payment_truth_events SET outcome='captured',failure_class=NULL,failure_reason=NULL,
      review_required_at=now(),updated_at=now()
    WHERE id=v_event.id OR (v_intent.channel_key='sandbox' AND settlement_intent_id=v_intent.id
      AND state='open' AND review_required_at IS NULL AND outcome='indeterminate'
      AND source_evidence->>'attemptRef'=p_source_evidence->>'attemptRef');
    RETURN;
  END IF;

  IF p_outcome = 'captured' THEN
    -- Capture owed work only; no document construction or accounting call here.
    DECLARE v_capture_timeout text := current_setting('lock_timeout');
    BEGIN
      PERFORM set_config('lock_timeout', '100ms', true);
      PERFORM public.invoicing_capture_duty(
        p_idempotency_key || ':accounting', 'paid', v_transition_id, v_order.id,
        jsonb_build_object('settlementIntentId', v_intent.id, 'amountMinor', v_intent.amount_minor, 'currency', v_intent.currency_code),
        p_occurred_at
      );
      PERFORM set_config('lock_timeout', v_capture_timeout, true);
    EXCEPTION WHEN OTHERS OR query_canceled THEN
      -- query_canceled during capture is absorbed so settlement/recovery commit.
      -- Append-only, no FK locks or conflicting unique key. The retained paid
      -- transition is also durable retry evidence if host ACLs deny this marker.
      BEGIN
        PERFORM set_config('lock_timeout','100ms',true);
        INSERT INTO public.invoicing_capture_faults(order_id,source_kind,source_id,attempts,state,available_at)
          VALUES(v_order.id,'paid',v_transition_id,1,'retryable',now());
        PERFORM set_config('lock_timeout',v_capture_timeout,true);
      EXCEPTION WHEN OTHERS OR query_canceled THEN NULL;
      END;
    END;

    IF v_order.subscription_cycle_id IS NOT NULL THEN
      SELECT id INTO v_open_case_id
      FROM public.subscription_dunning_cases
      WHERE cycle_id = v_order.subscription_cycle_id AND status = 'open'
      FOR UPDATE;
      IF v_open_case_id IS NOT NULL THEN
        PERFORM public.dunning_lifecycle_record_recovery(
          v_open_case_id, p_occurred_at, p_recovery_template_slug
        );
      END IF;
      -- Recovery also withdraws a decline notice already claimed by dispatch.
      UPDATE public.subscription_dunning_notifications
      SET status='skipped',error=COALESCE(error,'cycle_recovered'),settled_at=p_occurred_at,
        claim_token=NULL,lease_expires_at=NULL,updated_at=p_occurred_at
      WHERE case_id IN (SELECT id FROM public.subscription_dunning_cases WHERE cycle_id=v_order.subscription_cycle_id)
        AND notification_kind='payment_failed'
        AND status IN ('queued','sending');
    END IF;
  ELSE
    IF v_order.subscription_cycle_id IS NOT NULL AND NOT public.payment_provider_retry_failure_recorded(
      v_intent.id,p_idempotency_key,p_source_evidence->>'attemptRef'
    ) THEN
      SELECT * INTO v_cycle
        FROM public.subscription_cycles WHERE id = v_order.subscription_cycle_id;
      SELECT * INTO v_subscription
        FROM public.subscriptions WHERE id = v_cycle.subscription_id;
      v_dunning := public.dunning_lifecycle_open_case(
        'payment-truth:dunning:' || v_cycle.id::text,
        v_subscription.id,
        v_cycle.id,
        v_subscription.client_id,
        1,
        NULL,
        p_failure_class,
        p_failure_reason,
        p_occurred_at,
        v_event.amount_minor,
        v_event.currency_code,
        p_dunning_template_slug,
        p_recovery_url_path
      );
      v_dunning_case_id := (v_dunning->>'caseId')::uuid;
    END IF;
  END IF;

  UPDATE public.payment_truth_events
  SET state = 'settled',
      outcome = p_outcome,
      failure_class = CASE WHEN p_outcome = 'refused' THEN p_failure_class ELSE NULL END,
      failure_reason = CASE WHEN p_outcome = 'refused' THEN p_failure_reason ELSE NULL END,
      settlement_transition_id = v_transition_id,
      dunning_case_id = v_dunning_case_id,
      accounting_document_id = v_accounting_document_id,
      settled_at = p_occurred_at,
      updated_at = p_occurred_at
  WHERE id = v_event.id;

  -- One verified terminal fact resolves older unknown facts for this same attempt.
  -- Share the transition; do not settle, notify or invoice a second time.
  IF v_intent.channel_key='sandbox' THEN
    UPDATE public.payment_truth_events
    SET state='settled',outcome=p_outcome,
      failure_class=CASE WHEN p_outcome='refused' THEN p_failure_class ELSE NULL END,
      failure_reason=CASE WHEN p_outcome='refused' THEN p_failure_reason ELSE NULL END,
      settlement_transition_id=v_transition_id,dunning_case_id=v_dunning_case_id,
      accounting_document_id=v_accounting_document_id,settled_at=p_occurred_at,updated_at=p_occurred_at
    WHERE id<>v_event.id AND settlement_intent_id=v_intent.id AND state='open'
      AND review_required_at IS NULL AND outcome='indeterminate'
      AND source_evidence->>'attemptRef'=p_source_evidence->>'attemptRef';
  END IF;
END;
$$;
