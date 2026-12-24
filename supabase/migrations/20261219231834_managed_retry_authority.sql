CREATE OR REPLACE FUNCTION public.commerce_payment_control_apply_before_sub_lock(
  p_idempotency_key text,
  p_payment_intent_id uuid,
  p_payment_event_id uuid,
  p_result_status text,
  p_occurred_at timestamptz,
  p_failure_reason text,
  p_failure_class text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_result.apply';
  v_request_fingerprint text;
  v_legacy_request_fingerprint text;
  v_existing_failure_class text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_attempt public.commerce_payment_attempts%ROWTYPE;
  v_event public.inbound_provider_events%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_next_cycle_at timestamptz;
  v_lateness_days integer;
  v_retry_attempt integer;
  v_next_retry_at timestamptz;
  v_cycle_status text;
  v_recoverable boolean := false;
  v_response jsonb;
  v_business_kind text := 'state_changed';
  v_refund_snapshot bigint;
  v_previous_refund_snapshot bigint;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_intent_id IS NULL
    OR p_result_status NOT IN ('succeeded', 'failed', 'expired', 'refunded', 'partially_refunded', 'disputed')
    OR p_occurred_at IS NULL
  THEN
    RAISE EXCEPTION 'payment_control_result_invalid_input' USING ERRCODE = '22023';
  END IF;

  v_legacy_request_fingerprint := md5(
    p_payment_intent_id::text || '|' ||
    COALESCE(p_payment_event_id::text, '') || '|' ||
    p_result_status || '|' ||
    p_occurred_at::text || '|' ||
    COALESCE(p_failure_reason, '')
  );
  v_request_fingerprint := md5(
    p_payment_intent_id::text || '|' ||
    COALESCE(p_payment_event_id::text, '') || '|' ||
    p_result_status || '|' ||
    p_occurred_at::text || '|' ||
    COALESCE(p_failure_reason, '') ||
    CASE WHEN p_failure_class IS NULL THEN '' ELSE '|failure_class=' || p_failure_class END
  );

  SELECT *
    INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed' AND v_existing.response_payload IS NOT NULL THEN
      IF v_existing.request_fingerprint = v_request_fingerprint THEN
        RETURN jsonb_set(v_existing.response_payload, '{paymentResult,replayed}', 'true'::jsonb, false);
      END IF;

      -- From 20260806120000 until this migration, the wrapper persisted a
      -- non-NULL failure_class on the attempt but the delegated six-argument
      -- body fingerprinted no class. Admit that exact historical replay only
      -- when the old fingerprint and the durable attempt class both match.
      -- New decisions never enter this branch because their stored fingerprint
      -- includes the class suffix; a different class therefore still conflicts.
      IF p_failure_class IS NOT NULL
        AND v_existing.request_fingerprint = v_legacy_request_fingerprint
      THEN
        SELECT attempt.failure_class
          INTO v_existing_failure_class
          FROM public.commerce_payment_attempts attempt
         WHERE attempt.id = NULLIF(v_existing.metadata ->> 'paymentAttemptId', '')::uuid;
        IF FOUND AND v_existing_failure_class IS NOT DISTINCT FROM p_failure_class THEN
          RETURN jsonb_set(v_existing.response_payload, '{paymentResult,replayed}', 'true'::jsonb, false);
        END IF;
      END IF;
    END IF;

    RAISE EXCEPTION 'payment_control_result_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents
   WHERE id = p_payment_intent_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_result_intent_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_attempt
    FROM public.commerce_payment_attempts
   WHERE id = v_intent.active_attempt_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_result_active_attempt_not_found' USING ERRCODE = '22023';
  END IF;

  IF p_payment_event_id IS NOT NULL THEN
    SELECT *
      INTO v_event
      FROM public.inbound_provider_events
     WHERE id = p_payment_event_id
     FOR UPDATE;
    IF NOT FOUND OR v_event.payment_intent_id IS DISTINCT FROM v_intent.id THEN
      RAISE EXCEPTION 'payment_control_result_event_mismatch' USING ERRCODE = '22023';
    END IF;
    -- The event names its own attempt, and that name wins. `ingest_event`
    -- correlated this row to an attempt by `(provider, provider_attempt_id)`,
    -- so a populated `payment_attempt_id` is the provider's own statement of
    -- which charge this verdict describes. `active_attempt_id` is only the
    -- LATEST charge on the intent, and a delivery that is merely slow is enough
    -- to make the two disagree: attempt one's refusal or capture arriving after
    -- attempt two was recorded would otherwise settle attempt two, silently and
    -- with no anomaly anywhere. A NULL means the correlation found nothing, and
    -- that is left exactly as permissive as it was -- this guard only refuses a
    -- statement the event actually made.
    IF v_event.payment_attempt_id IS NOT NULL
      AND v_event.payment_attempt_id IS DISTINCT FROM v_intent.active_attempt_id
    THEN
      RAISE EXCEPTION 'payment_control_result_attempt_mismatch' USING ERRCODE = '22023';
    END IF;
    -- A provider amount of 0 (or NULL) means "amount not asserted" — most often a
    -- declined/canceled PaymentIntent whose `amount_received` is 0 — and must NOT
    -- be read as a mismatch against the order total, or terminal failures can
    -- never reconcile. Only a POSITIVE provider amount is held to parity.
    IF v_event.amount_cents IS NOT NULL AND v_event.amount_cents > 0
      AND (p_result_status NOT IN ('refunded', 'partially_refunded') OR v_event.provider = 'stripe')
      AND v_event.amount_cents <> v_intent.amount_cents
    THEN
      RAISE EXCEPTION 'payment_control_result_amount_mismatch' USING ERRCODE = '22023';
    END IF;
    IF v_event.currency IS NOT NULL AND v_event.currency <> v_intent.currency THEN
      RAISE EXCEPTION 'payment_control_result_currency_mismatch' USING ERRCODE = '22023';
    END IF;

    IF v_event.provider = 'stripe' AND p_result_status IN ('refunded', 'partially_refunded') THEN
      IF v_event.event_type IS DISTINCT FROM 'payment.refunded'
        OR v_event.payload->>'eventType' IS DISTINCT FROM 'charge.refunded'
        OR v_event.payload->>'providerPaymentId' IS DISTINCT FROM v_event.provider_payment_id
        OR NULLIF(btrim(v_event.payload #>> '{stripeRefundSnapshot,chargeId}'), '') IS NULL
        OR jsonb_typeof(v_event.payload #> '{stripeRefundSnapshot,amountRefundedMinor}') IS DISTINCT FROM 'number'
        OR COALESCE(v_event.payload #>> '{stripeRefundSnapshot,amountRefundedMinor}', '') !~ '^[0-9]{1,10}$'
        OR v_event.amount_cents IS DISTINCT FROM v_intent.amount_cents
        OR v_event.currency IS DISTINCT FROM v_intent.currency
        OR v_event.signature_verified IS DISTINCT FROM true
        OR v_attempt.provider IS DISTINCT FROM 'stripe'
        OR v_attempt.provider_attempt_id IS DISTINCT FROM v_event.provider_payment_id
      THEN
        RAISE EXCEPTION 'payment_control_result_refund_snapshot_unproven' USING ERRCODE = '22023';
      END IF;
      v_refund_snapshot := (v_event.payload #>> '{stripeRefundSnapshot,amountRefundedMinor}')::bigint;
      IF v_refund_snapshot <= 0 OR v_refund_snapshot > v_intent.amount_cents
        OR ((p_result_status = 'refunded') IS DISTINCT FROM (v_refund_snapshot = v_intent.amount_cents))
      THEN
        RAISE EXCEPTION 'payment_control_result_refund_snapshot_unproven' USING ERRCODE = '22023';
      END IF;
      SELECT max(CASE WHEN (prior.payload #>> '{stripeRefundSnapshot,amountRefundedMinor}') ~ '^[0-9]{1,10}$'
                     THEN (prior.payload #>> '{stripeRefundSnapshot,amountRefundedMinor}')::bigint END)
        INTO v_previous_refund_snapshot
        FROM public.inbound_provider_events prior
       WHERE prior.provider = 'stripe' AND prior.event_type = 'payment.refunded'
         AND prior.processing_status = 'processed'
         AND prior.payment_intent_id = v_intent.id AND prior.payment_attempt_id = v_attempt.id
         AND prior.provider_payment_id = v_event.provider_payment_id AND prior.currency = v_intent.currency
         AND prior.payload #>> '{stripeRefundSnapshot,chargeId}' = v_event.payload #>> '{stripeRefundSnapshot,chargeId}';
    END IF;
  END IF;

  SELECT *
    INTO v_order
    FROM public.commerce_orders
   WHERE id = v_intent.order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_result_order_not_found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.commerce_idempotency_keys (
    scope,
    idempotency_key,
    request_fingerprint,
    status,
    metadata
  )
  VALUES (
    v_scope,
    p_idempotency_key,
    v_request_fingerprint,
    'in_progress',
    jsonb_build_object('boundary', 'commerce_payment_control_apply_result')
  );

  IF p_result_status = 'succeeded' THEN
    IF v_intent.status IN ('cancelled', 'refunded', 'partially_refunded', 'disputed') THEN
      RAISE EXCEPTION 'payment_control_result_terminal_intent' USING ERRCODE = '22023';
    END IF;

    UPDATE public.commerce_payment_intents
       SET status = 'succeeded',
           provider_payment_id = COALESCE(v_event.provider_payment_id, provider_payment_id),
           failure_reason = NULL,
           updated_at = now()
     WHERE id = v_intent.id;

    UPDATE public.commerce_payment_attempts
       SET status = 'succeeded',
           failure_reason = NULL,
           updated_at = now()
     WHERE id = v_attempt.id;

    UPDATE public.commerce_payments
       SET status = 'succeeded',
           provider_payment_id = COALESCE(v_event.provider_payment_id, provider_payment_id),
           metadata = metadata || jsonb_build_object('paymentStatus', 'succeeded', 'source', 'payment.control.v0'),
           updated_at = now()
     WHERE id = v_intent.payment_id;

    UPDATE public.commerce_orders
       SET status = 'paid',
           metadata = metadata || jsonb_build_object('paymentStatus', 'succeeded', 'paidAt', p_occurred_at, 'source', 'payment.control.v0'),
           updated_at = now()
     WHERE id = v_order.id;

    IF v_order.mode = 'subscription_cycle' THEN
      SELECT *
        INTO v_cycle
        FROM public.subscription_cycles
       WHERE id = v_order.subscription_cycle_id
       FOR UPDATE;
      SELECT *
        INTO v_subscription
        FROM public.subscriptions
       WHERE id = v_order.subscription_id
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'payment_control_result_subscription_not_found' USING ERRCODE = '22023';
      END IF;

      -- Whole days of PAYMENT LATENESS, then one cadence, then clamped so the anchor can
      -- only ever move later. See this migration's header for why each clamp is here.
      v_lateness_days := GREATEST(0, floor(extract(epoch FROM
        (LEAST(p_occurred_at, now()) - v_cycle.scheduled_at)) / 86400.0)::int);
      v_next_cycle_at := GREATEST(
        v_subscription.next_cycle_at,
        v_cycle.scheduled_at + make_interval(days => v_lateness_days + v_subscription.cadence_days)
      );

      UPDATE public.subscription_cycles
         SET status = 'paid',
             paid_at = p_occurred_at,
             payment_id = v_intent.payment_id,
             next_retry_at = NULL,
             failure_reason = NULL,
             updated_at = now()
       WHERE id = v_cycle.id;

      UPDATE public.subscriptions
         SET next_cycle_at = v_next_cycle_at,
             updated_at = now()
       WHERE id = v_subscription.id;

      -- CJ01-P follow-up: a declined renewal cycle can recover via the renewal CRON
      -- retry path (card re-bound, next cron pass charges it) rather than the customer
      -- redeem path. That success lands here; close any OPEN dunning case for the cycle
      -- at the payment terminal — the single source of truth — so it does not linger
      -- `open` with a stale `next_retry_at`. Only 'open' cases transition ('expired' is
      -- terminal, owned by the customer resume flow). Idempotent: a replayed succeeded
      -- apply finds the case already 'recovered' and no-ops.
      UPDATE public.subscription_dunning_cases
         SET status = 'recovered',
             recovered_at = p_occurred_at,
             next_retry_at = NULL,
             last_event_at = p_occurred_at,
             updated_at = now(),
             metadata = metadata || jsonb_build_object(
               'recoveredVia', 'payment.control.apply_result',
               'recoveredPaymentIntentId', v_intent.id
             )
       WHERE cycle_id = v_cycle.id
         AND status = 'open';

      -- The dispatch claim (subscription_dunning_claim_batch) filters only on the
      -- notification's own status + scheduled_at and does NOT join case/cycle status,
      -- so a still-queued or in-flight `payment_failed` notification would be delivered
      -- for the now-paid cycle. Skip it so no spurious decline email is sent post-recovery.
      UPDATE public.subscription_dunning_notifications
         SET status = 'skipped',
             provider_error = COALESCE(provider_error, 'cycle_recovered'),
             updated_at = now()
       WHERE cycle_id = v_cycle.id
         AND status IN ('queued', 'sending');

      INSERT INTO public.subscription_events (
        subscription_id,
        cycle_id,
        event_type,
        idempotency_key,
        payload,
        occurred_at
      )
      VALUES (
        v_subscription.id,
        v_cycle.id,
        'subscription.cycle_paid',
        p_idempotency_key || ':subscription_event',
        jsonb_build_object(
          'paymentIntentId', v_intent.id,
          'paymentAttemptId', v_attempt.id,
          'paymentId', v_intent.payment_id,
          'orderId', v_order.id,
          'nextCycleAt', v_next_cycle_at,
          'basedOnScheduledAt', v_cycle.scheduled_at,
          'basedOnPaidAt', p_occurred_at,
          'shiftedByDays', v_lateness_days,
          'source', 'payment.control.v0'
        ),
        p_occurred_at
      )
      ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
    END IF;
  ELSIF p_result_status IN ('failed', 'expired') THEN
    IF v_intent.status IN ('succeeded', 'refunded', 'partially_refunded', 'disputed') THEN
      v_business_kind := 'ignored_failure_after_success_or_terminal';
    ELSIF v_intent.status = p_result_status
      AND v_attempt.status = p_result_status
    THEN
      -- Duplicate terminal failure. The intent AND its still-active attempt
      -- already sit at this status, which means nothing has been attempted since
      -- it was recorded: every legitimate ladder step records a FRESH attempt
      -- (that is what stamps active_attempt_id) before applying, so a real retry
      -- can never reach this branch. What does reach it is a second delivery of
      -- the same terminal signal under a different key. Applying it again would
      -- bump retry_attempt a second time for one decline, recompute
      -- next_retry_at off the later instant, and advance the customer's dunning
      -- ladder for an event that already happened. Absorb it exactly the way an
      -- after-success failure is absorbed above: no cycle, dunning, order or
      -- reservation mutation, an 'ignored' stamp on the inbound event, and a
      -- duplicate-marked response the caller can distinguish from a state change.
      --
      -- Deliberately NOT also requiring the failure REASON to match. The whole
      -- point is the cross-writer duplicate, and the writers disagree about
      -- wording for one identical provider event: the renewal cron records its
      -- own classification, the payment webhook applies a generic failed reason,
      -- and reconciliation writes a third. Keying on the reason would let every
      -- real duplicate through and absorb only the case that barely happens.
      -- Status equality is the honest predicate, and it is exactly as safe: a
      -- genuine escalation carries a DIFFERENT status (expired after failed) and
      -- still falls through to be applied.
      v_business_kind := 'ignored_duplicate_terminal_failure';
    ELSE
      -- The provider attempt itself is over either way — record it truthfully on
      -- the attempt, intent, and payment. Whether the ORDER terminalizes is decided
      -- separately below (recoverable decline vs. terminal expiry/renewal-dunning).
      UPDATE public.commerce_payment_intents
         SET status = p_result_status,
             failure_reason = COALESCE(p_failure_reason, p_result_status),
             updated_at = now()
       WHERE id = v_intent.id;

      UPDATE public.commerce_payment_attempts
         SET status = p_result_status,
             failure_reason = COALESCE(p_failure_reason, p_result_status),
             updated_at = now()
       WHERE id = v_attempt.id;

      UPDATE public.commerce_payments
         SET status = CASE WHEN p_result_status = 'expired' THEN 'expired' ELSE 'failed' END,
             metadata = metadata || jsonb_build_object(
               'paymentStatus', p_result_status,
               'failureReason', COALESCE(p_failure_reason, p_result_status),
               'source', 'payment.control.v0'
             ),
             updated_at = now()
       WHERE id = v_intent.payment_id;

      -- Load subscription context up front; recoverability classification needs it,
      -- and both the recoverable and terminal subscription branches reuse it.
      IF v_order.mode = 'subscription_cycle' THEN
        SELECT *
          INTO v_cycle
          FROM public.subscription_cycles
         WHERE id = v_order.subscription_cycle_id
         FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'payment_control_result_cycle_not_found' USING ERRCODE = '22023';
        END IF;

        SELECT *
          INTO v_subscription
          FROM public.subscriptions
         WHERE id = v_order.subscription_id
         FOR UPDATE;
        IF NOT FOUND THEN
          RAISE EXCEPTION 'payment_control_result_subscription_not_found' USING ERRCODE = '22023';
        END IF;
      END IF;

      -- A declined ('failed') INTERACTIVE attempt is recoverable: a one-time order,
      -- or a subscription activation while still provisional. Window 'expired' never
      -- is, and active renewals (subscription already past pending_activation) keep
      -- their dunning path. plpgsql short-circuits the OR, so v_subscription is
      -- only read when the order is a subscription_cycle (where it was loaded above).
      v_recoverable := (
        p_result_status = 'failed'
        AND (
          v_order.mode <> 'subscription_cycle'
          OR v_subscription.status = 'pending_activation'
        )
      );

      IF v_recoverable THEN
        -- Keep the order RE-PAYABLE: status stays pending_payment, the checkout
        -- inventory hold is RETAINED, and (for subscriptions) the provisional stays
        -- pending_activation with its activation cycle re-attemptable. No terminal
        -- transition, no reservation release, and no subscription_events row — there
        -- must be no "activation failed" notification for a retryable decline.
        UPDATE public.commerce_orders
           SET metadata = metadata || jsonb_build_object(
                 'paymentStatus', 'declined',
                 'failureReason', COALESCE(p_failure_reason, p_result_status),
                 'lastDeclineAt', p_occurred_at,
                 'recoverable', true,
                 'source', 'payment.control.v0'
               ),
               updated_at = now()
         WHERE id = v_order.id;

        IF v_order.mode = 'subscription_cycle' THEN
          UPDATE public.subscription_cycles
             SET retry_attempt = v_cycle.retry_attempt + 1,
                 next_retry_at = NULL,
                 failure_reason = COALESCE(p_failure_reason, p_result_status),
                 updated_at = now()
           WHERE id = v_cycle.id;
        ELSE
          -- One-time order: the pre-20260709120000 trigger used to fire here (the
          -- order transitioned straight to 'failed'). It structurally cannot fire
          -- any more since the order stays pending_payment, so emit the same
          -- commerce.payment.failed event/idempotency-key inline instead — the
          -- customer still gets the "retry your payment" nudge immediately, and a
          -- later genuine expiry replays harmlessly onto the same key.
          INSERT INTO public.outbox_events (
            aggregate_type,
            aggregate_id,
            event_type,
            idempotency_key,
            payload,
            metadata
          )
          VALUES (
            'commerce_order',
            v_order.id,
            'commerce.payment.failed',
            'payment_failed:' || v_order.id::text,
            jsonb_build_object(
              'orderId', 'order_' || v_order.id::text,
              'orderUuid', v_order.id,
              'totalCents', v_order.total_cents,
              'currency', v_order.currency,
              'occurredAt', p_occurred_at
            ),
            jsonb_build_object('source', 'commerce_payment_control_apply_result_recoverable_decline')
          )
          ON CONFLICT (event_type, idempotency_key) DO NOTHING;
        END IF;

        v_business_kind := 'recoverable_decline';
      ELSIF v_order.mode = 'subscription_cycle' THEN
        IF v_subscription.status = 'pending_activation' THEN
          -- A2 (terminal): an EXPIRED first charge. The provisional subscription
          -- never activated, so there is nothing to renew. Fail the order, release
          -- the checkout inventory hold, terminalize the provisional, and emit NO
          -- dunning/retry (the active-renewal branch below is left untouched).
          UPDATE public.subscription_cycles
             SET status = 'payment_failed',
                 retry_attempt = v_cycle.retry_attempt + 1,
                 next_retry_at = NULL,
                 failure_reason = COALESCE(p_failure_reason, p_result_status),
                 updated_at = now()
           WHERE id = v_cycle.id;

          UPDATE public.subscriptions
             SET status = 'activation_failed',
                 updated_at = now()
           WHERE id = v_subscription.id;

          UPDATE public.commerce_orders
             SET status = p_result_status,
                 metadata = metadata || jsonb_build_object(
                   'paymentStatus', p_result_status,
                   'failureReason', COALESCE(p_failure_reason, p_result_status),
                   'subscriptionActivation', 'activation_failed',
                   'source', 'payment.control.v0'
                 ),
                 updated_at = now()
           WHERE id = v_order.id;

          PERFORM public.commerce_release_order_reservations(v_order.id, 'subscription_activation_failed');

          INSERT INTO public.subscription_events (
            subscription_id,
            cycle_id,
            event_type,
            idempotency_key,
            payload,
            occurred_at
          )
          VALUES (
            v_subscription.id,
            v_cycle.id,
            'subscription.activation_failed',
            p_idempotency_key || ':subscription_event',
            jsonb_build_object(
              'paymentIntentId', v_intent.id,
              'paymentAttemptId', v_attempt.id,
              'paymentId', v_intent.payment_id,
              'orderId', v_order.id,
              'failureReason', COALESCE(p_failure_reason, p_result_status),
              'source', 'payment.control.v0'
            ),
            p_occurred_at
          )
          ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
        ELSE
          -- A refusal may advance the attempt count without granting another charge.
          IF v_cycle.paid_at IS NOT NULL OR v_cycle.status IN ('paid','cancelled','skipped')
             OR v_subscription.status <> 'active' OR p_failure_reason='provider_execution_indeterminate' THEN
            RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
          END IF;
          v_retry_attempt := v_cycle.retry_attempt + 1;
          v_next_retry_at := CASE
            WHEN (p_failure_class IN ('soft_retryable','soft_retry_delayed')) IS NOT TRUE
              OR p_result_status <> 'failed' OR p_failure_reason IN ('payment_method_revoked',
                'payment_method_requires_action','off_session_sca_required','payment_method_invalid','missing_provider_method_ref')
              THEN NULL
            WHEN v_retry_attempt = 1 THEN p_occurred_at + interval '24 hours'
            WHEN v_retry_attempt = 2 THEN p_occurred_at + interval '72 hours'
            WHEN v_retry_attempt = 3 THEN p_occurred_at + interval '168 hours'
            ELSE NULL
          END;
          IF v_next_retry_at IS NOT NULL THEN
            v_next_retry_at := greatest(v_next_retry_at,v_cycle.next_retry_at,v_cycle.renewal_quarantined_until);
          END IF;
          v_cycle_status := CASE WHEN v_next_retry_at IS NULL THEN 'payment_failed' ELSE 'retry_scheduled' END;

          UPDATE public.subscription_cycles
             SET status = v_cycle_status,
                 retry_attempt = v_retry_attempt,
                 next_retry_at = v_next_retry_at,
                 failure_reason = COALESCE(p_failure_reason, p_result_status),
                 updated_at = now()
           WHERE id = v_cycle.id;

          INSERT INTO public.subscription_events (
            subscription_id,
            cycle_id,
            event_type,
            idempotency_key,
            payload,
            occurred_at
          )
          VALUES (
            v_cycle.subscription_id,
            v_cycle.id,
            CASE WHEN v_next_retry_at IS NULL THEN 'subscription.payment_failed' ELSE 'subscription.retry_scheduled' END,
            p_idempotency_key || ':subscription_event',
            jsonb_build_object(
              'paymentIntentId', v_intent.id,
              'paymentAttemptId', v_attempt.id,
              'paymentId', v_intent.payment_id,
              'failureReason', COALESCE(p_failure_reason, p_result_status),
              'retryAttempt', v_retry_attempt,
              'nextRetryAt', v_next_retry_at,
              'source', 'payment.control.v0'
            ),
            p_occurred_at
          )
          ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
        END IF;
      ELSE
        -- One-time terminal (EXPIRED session). Fail the order and release the
        -- checkout inventory hold inline so stock is not stranded until the expiry
        -- sweep. Idempotent — replays and redeliveries no-op once rows leave
        -- 'reserved'. (A declined one-time order took the recoverable branch above.)
        UPDATE public.commerce_orders
           SET status = p_result_status,
               metadata = metadata || jsonb_build_object(
                 'paymentStatus', p_result_status,
                 'failureReason', COALESCE(p_failure_reason, p_result_status),
                 'source', 'payment.control.v0'
               ),
               updated_at = now()
         WHERE id = v_order.id;

        PERFORM public.commerce_release_order_reservations(v_order.id, 'payment_' || p_result_status);
      END IF;
    END IF;
  ELSIF p_result_status IN ('refunded', 'partially_refunded', 'disputed') THEN
    IF v_intent.status NOT IN ('succeeded', 'partially_refunded', 'refunded', 'disputed') THEN
      RAISE EXCEPTION 'payment_control_result_refund_or_dispute_requires_success' USING ERRCODE = '22023';
    END IF;

    IF v_event.provider = 'stripe' AND p_result_status IN ('refunded', 'partially_refunded')
      AND (v_previous_refund_snapshot >= v_refund_snapshot
           OR (v_intent.status = 'refunded' AND p_result_status = 'partially_refunded'))
    THEN
      -- A Charge cumulative observation is not a new refund. Genuine dispute or
      -- failure facts use their own event families and never enter this guard.
      v_business_kind := 'ignored_stripe_refund_snapshot';
    ELSE
      UPDATE public.commerce_payment_intents
         SET status = p_result_status,
             updated_at = now()
       WHERE id = v_intent.id;

      UPDATE public.commerce_payments
         SET status = p_result_status,
             metadata = metadata || jsonb_build_object('paymentStatus', p_result_status, 'source', 'payment.control.v0'),
             updated_at = now()
       WHERE id = v_intent.payment_id;

      IF p_result_status = 'refunded' THEN
        -- The triggers read accepted evidence. This stamp and every effect commit
        -- together; a later failure rolls all of them back.
        IF v_event.provider = 'stripe' THEN
          UPDATE public.inbound_provider_events SET processed_at = now(), processing_status = 'processed'
           WHERE id = p_payment_event_id;
        END IF;
        UPDATE public.commerce_orders
           SET status = 'refunded',
               metadata = metadata || jsonb_build_object('paymentStatus', 'refunded', 'source', 'payment.control.v0'),
               updated_at = now()
         WHERE id = v_order.id;

        IF v_order.mode = 'one_time' THEN
          PERFORM public.commerce_release_order_reservations(v_order.id, 'one_time_order_refunded');
        END IF;

        -- Full first-cycle refunds keep their existing order-scoped stock release.
        -- Financial reversal does not cancel service or erase paid cycle history;
        -- subscription cancellation requires its own explicit action.
        IF v_order.mode = 'subscription_cycle'
           AND v_order.subscription_cycle_id IS NOT NULL
           AND v_order.subscription_id IS NOT NULL THEN
          SELECT *
            INTO v_cycle
            FROM public.subscription_cycles
           WHERE id = v_order.subscription_cycle_id
           FOR UPDATE;
          SELECT *
            INTO v_subscription
            FROM public.subscriptions
           WHERE id = v_order.subscription_id
           FOR UPDATE;

          IF v_cycle.cycle_number = 1 AND v_subscription.status IN ('active', 'pending_activation') THEN
            PERFORM public.commerce_release_order_reservations(v_order.id, 'subscription_activation_refunded');
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;

  IF p_payment_event_id IS NOT NULL THEN
    UPDATE public.inbound_provider_events
       SET processed_at = now(),
           processing_status = CASE WHEN v_business_kind LIKE 'ignored%' THEN 'ignored' ELSE 'processed' END
     WHERE id = p_payment_event_id;
  END IF;

  INSERT INTO public.commerce_payment_state_transitions (
    payment_intent_id,
    payment_attempt_id,
    provider_event_id,
    transition_kind,
    from_status,
    to_status,
    reason,
    idempotency_key,
    occurred_at,
    payload
  )
  VALUES (
    v_intent.id,
    v_attempt.id,
    p_payment_event_id,
    CASE
      WHEN p_result_status IN ('refunded', 'partially_refunded') THEN 'refund'
      WHEN p_result_status = 'disputed' THEN 'dispute'
      ELSE 'business_result'
    END,
    v_intent.status,
    CASE WHEN v_business_kind = 'ignored_stripe_refund_snapshot' THEN v_intent.status ELSE p_result_status END,
    v_business_kind,
    p_idempotency_key || ':payment_result',
    p_occurred_at,
    jsonb_build_object('orderId', v_order.id, 'resultStatus', p_result_status, 'source', 'payment.control.v0')
  );

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'paymentResult', jsonb_build_object(
      'paymentIntentId', v_intent.id,
      'paymentAttemptId', v_attempt.id,
      'paymentId', v_intent.payment_id,
      'orderId', v_order.id,
      'status', CASE WHEN v_business_kind = 'ignored_stripe_refund_snapshot' THEN v_intent.status ELSE p_result_status END,
      'kind', v_business_kind,
      'idempotencyKey', p_idempotency_key,
      'replayed', false
    )
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('paymentIntentId', v_intent.id, 'paymentAttemptId', v_attempt.id)
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_try_schedule_recovery_retry(p_case_id uuid, p_payment_method_ref text, p_requested_at timestamp with time zone DEFAULT now(), p_entry text DEFAULT 'recovery_redeem'::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $$
DECLARE
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_method public.commerce_payment_method_refs%ROWTYPE;
  v_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_hint uuid;
  v_event_key text;
  v_inserted boolean;
BEGIN
  IF p_case_id IS NULL OR NULLIF(btrim(p_payment_method_ref), '') IS NULL
     OR p_requested_at IS NULL OR p_entry IS NULL
     OR p_entry NOT IN ('recovery_redeem', 'method_ref_webhook') THEN
    RAISE EXCEPTION 'subscription_recovery_retry_invalid_input' USING ERRCODE = '22023';
  END IF;
  SELECT subscription_id INTO v_hint FROM public.subscription_dunning_cases WHERE id=p_case_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('scheduled', false, 'reason', 'case_not_found'); END IF;
  SELECT * INTO v_subscription FROM public.subscriptions WHERE id=v_hint FOR UPDATE;
  SELECT * INTO v_case FROM public.subscription_dunning_cases WHERE id=p_case_id FOR UPDATE;
  IF v_case.status <> 'open' OR v_subscription.status <> 'active' THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready');
  END IF;
  SELECT * INTO v_cycle FROM public.subscription_cycles
   WHERE id=v_case.cycle_id AND subscription_id=v_subscription.id FOR UPDATE;
  IF NOT FOUND OR v_cycle.status NOT IN ('retry_scheduled','payment_failed') THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'cycle_not_retryable');
  END IF;
  SELECT * INTO v_method FROM public.commerce_payment_method_refs
   WHERE subscription_id=v_subscription.id AND client_id=v_subscription.client_id
     AND provider_method_ref=btrim(p_payment_method_ref) AND active AND status='active'
     AND (expires_at IS NULL OR expires_at > now()) ORDER BY updated_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready'); END IF;

  SELECT * INTO v_token FROM public.subscription_payment_recovery_tokens
   WHERE case_id=v_case.id AND subscription_id=v_subscription.id AND client_id=v_subscription.client_id
     AND cycle_id=v_cycle.id AND purpose='repair_payment' AND used_at IS NOT NULL
     AND revoked_at IS NULL AND expires_at > p_requested_at
     AND metadata->>'authorizedRetryAttempt'=v_cycle.retry_attempt::text
     AND metadata->>'authorizedMethodRef'=v_method.provider_method_ref
   ORDER BY used_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF v_cycle.paid_at IS NOT NULL OR v_token.id IS NULL OR v_token.expires_at <= greatest(now(),v_cycle.next_retry_at,v_cycle.renewal_quarantined_until)
     OR v_token.order_id IS DISTINCT FROM v_case.order_id
     OR NOT EXISTS (SELECT FROM public.commerce_payment_attempts a
       JOIN public.commerce_payment_intents i ON i.id=a.payment_intent_id AND i.active_attempt_id=a.id
       WHERE i.subscription_cycle_id=v_cycle.id AND i.status='failed' AND i.order_id=v_case.order_id
         AND a.id=v_case.failed_payment_attempt_id AND a.status='failed'
         AND a.failure_class IN ('soft_retryable','soft_retry_delayed','indeterminate')
         AND v_token.used_at>=a.updated_at) THEN
    RETURN jsonb_build_object('scheduled',false,'reason','recovery_not_ready');
  ELSE
    IF v_method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM v_case.id::text
       OR v_token.metadata ? 'scheduledAt' THEN
      RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready');
    END IF;
  END IF;
  v_event_key := 'payment-recovery-retry:' || v_case.id::text;
  IF v_cycle.status='payment_failed' OR v_cycle.retry_attempt >= 4 THEN
    v_event_key := v_event_key || ':token:' || v_token.id::text;
  END IF;
  -- Receipt precedes every mutation. A replay cannot pull a later failure forward.
  INSERT INTO public.subscription_events(subscription_id,cycle_id,event_type,idempotency_key,payload,occurred_at)
  VALUES(v_subscription.id,v_cycle.id,'subscription.retry_scheduled',v_event_key,
    jsonb_build_object('caseId',v_case.id,'source','subscription.payment_recovery',
      'reason','payment_method_recovered','entry',p_entry,'recoveryTokenId',v_token.id),p_requested_at)
  ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
  v_inserted := FOUND;
  IF NOT v_inserted THEN RETURN jsonb_build_object('scheduled',false,'reason','already_scheduled'); END IF;
  IF v_token.id IS NOT NULL THEN
    UPDATE public.subscription_payment_recovery_tokens SET metadata=metadata ||
      jsonb_build_object('scheduledAt',now(),'authorizedMethodId',v_method.id),updated_at=now() WHERE id=v_token.id;
    UPDATE public.subscription_dunning_cases SET metadata=metadata || jsonb_build_object(
      'recoveryTokenId',v_token.id,'recoveryMethodId',v_method.id,
      'recoveryRetryAttempt',v_cycle.retry_attempt),updated_at=now() WHERE id=v_case.id;
  END IF;
  UPDATE public.subscriptions SET payment_method_ref=v_method.provider_method_ref,
    payment_method_kind=v_method.method_kind,updated_at=now() WHERE id=v_subscription.id;
  UPDATE public.subscription_cycles SET status='retry_scheduled',next_retry_at=greatest(now(),p_requested_at,v_cycle.next_retry_at,v_cycle.renewal_quarantined_until),updated_at=now() WHERE id=v_cycle.id;
  UPDATE public.subscription_dunning_cases SET next_retry_at=greatest(now(),p_requested_at,v_cycle.next_retry_at,v_cycle.renewal_quarantined_until),updated_at=now() WHERE id=v_case.id;
  RETURN jsonb_build_object('scheduled',true,'entry',p_entry,'reason','ready');
END; $$;

CREATE OR REPLACE FUNCTION public.subscription_list_due_for_renewal(p_limit integer DEFAULT 50, p_as_of timestamp with time zone DEFAULT now()) RETURNS TABLE(subscription_id uuid, client_id uuid, next_cycle_at timestamp with time zone, cadence_days integer, template_version integer, currency text, region_code text, provider_kind text, provider_customer_ref text, provider_method_ref text, method_kind text, status text, payer_email text, payer_name text, method_status text, method_active boolean, method_expires_at timestamp with time zone, method_client_id uuid)
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'public'
    AS $$
BEGIN
  IF p_limit IS NULL OR p_limit <= 0 OR p_limit > 500 THEN
    RAISE EXCEPTION 'subscription_list_due_for_renewal: p_limit must be between 1 and 500'
      USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    WITH retry_due AS (
      SELECT
        s.id          AS subscription_id,
        s.client_id   AS client_id,
        c.scheduled_at AS next_cycle_at,
        s.cadence_days,
        s.template_version,
        s.currency,
        s.region_code,
        m.provider_kind,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_customer_ref
          ELSE NULL
        END AS provider_customer_ref,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_method_ref
          ELSE NULL
        END AS provider_method_ref,
        COALESCE(m.method_kind, s.payment_method_kind, '') AS method_kind,
        m.status,
        cl.email AS payer_email,
        NULLIF(btrim(concat_ws(' ', cl.first_name, cl.last_name)), '') AS payer_name,
        m.status AS method_status,
        m.active AS method_active,
        m.expires_at AS method_expires_at,
        m.client_id AS method_client_id
      FROM public.subscriptions s
      JOIN public.clients cl
        ON cl.id = s.client_id
      JOIN public.subscription_cycles c
        ON c.subscription_id = s.id
       AND c.status = 'retry_scheduled'
       AND c.next_retry_at IS NOT NULL
       AND c.next_retry_at <= p_as_of
       -- The invoker can read payment transitions, but not subscription_events.
       -- An operator-cleared absence has no charge and consumes no retry rung.
       AND (EXISTS (
         SELECT FROM public.commerce_payment_intents i
         JOIN public.commerce_payment_attempts a ON a.id=i.active_attempt_id AND a.payment_intent_id=i.id
         JOIN public.commerce_payment_state_transitions e ON e.payment_attempt_id=a.id AND e.payment_intent_id=i.id
         WHERE i.subscription_cycle_id=c.id AND i.subscription_id=s.id AND (
           (c.retry_attempt BETWEEN 1 AND 3 AND i.status='failed' AND a.status='failed'
             AND e.transition_kind='business_result' AND e.to_status='failed' AND e.reason='state_changed'
             AND e.payload->>'source'='payment.control.v0'
             AND a.failure_class IN ('soft_retryable','soft_retry_delayed')
             AND coalesce(a.failure_reason,'') NOT IN ('payment_method_revoked','payment_method_requires_action',
               'off_session_sca_required','payment_method_invalid','missing_provider_method_ref','provider_execution_indeterminate')
             AND c.next_retry_at>=e.occurred_at+(ARRAY[24,72,168])[c.retry_attempt]*interval '1 hour')
           OR (c.retry_attempt=0 AND a.failure_reason='prepared_without_provider_ack_operator_cleared'
             AND a.status='cancelled' AND i.status NOT IN ('succeeded','refunded','partially_refunded','disputed')
             AND e.transition_kind='attempt' AND e.to_status='cancelled' AND e.reason=a.failure_reason
             AND e.payload->>'providerAttemptSequence'=a.metadata->>'providerAttemptSequence')))
         OR EXISTS (
         SELECT 1 FROM public.subscription_dunning_cases dc
         JOIN public.subscription_payment_recovery_tokens rt ON rt.id::text=dc.metadata->>'recoveryTokenId'
         WHERE dc.cycle_id=c.id AND dc.status='open'
           AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text
           AND rt.case_id=dc.id AND rt.subscription_id=s.id AND rt.cycle_id=c.id AND rt.client_id=s.client_id
           AND rt.purpose='repair_payment' AND NOT (rt.metadata ? 'dispatchKey')
           AND rt.metadata->>'authorizedRetryAttempt'=c.retry_attempt::text
           AND rt.used_at IS NOT NULL AND rt.revoked_at IS NULL AND rt.expires_at > p_as_of))
       -- Quarantine skip (retry lane). A bare timestamp comparison, never a
       -- status: an elapsed value re-admits the row on the very next pass with
       -- no unquarantine write required, so a lost clear cannot strand anyone.
       AND (c.renewal_quarantined_until IS NULL OR c.renewal_quarantined_until <= p_as_of)
      LEFT JOIN LATERAL (
        SELECT pm.id, pm.provider_kind, pm.provider_customer_ref, pm.provider_method_ref,
               pm.method_kind, pm.status, pm.active, pm.expires_at, pm.client_id,
               pm.updated_at, pm.created_at
          FROM public.commerce_payment_method_refs pm
         WHERE pm.subscription_id = s.id
           AND (NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases dc
                  WHERE dc.cycle_id=c.id AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text)
             OR EXISTS (SELECT 1 FROM public.subscription_dunning_cases dc
                JOIN public.subscription_payment_recovery_tokens rt ON rt.id::text=dc.metadata->>'recoveryTokenId'
               WHERE dc.cycle_id=c.id AND dc.status='open'
                 AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text
                 AND dc.metadata->>'recoveryMethodId'=pm.id::text
                 AND rt.revoked_at IS NULL AND rt.used_at IS NOT NULL AND rt.expires_at > p_as_of))
         ORDER BY
           (pm.active = true AND pm.status = 'active') DESC,
           pm.active DESC,
           pm.updated_at DESC,
           pm.created_at DESC
         LIMIT 1
      ) m ON true
      WHERE s.status = 'active'
        -- The immutable first refusal can be contradicted by a verified duplicate
        -- or a prior reader that treated an attempt code as terminal. Check all
        -- correlated attempts. Only a scoped replacement can leave an instrument
        -- stop behind. A possible collection follows the payment across methods.
        AND (c.retry_attempt=0 OR NOT EXISTS (
          SELECT FROM public.commerce_payment_intents i
          JOIN public.commerce_payment_attempts a ON a.payment_intent_id=i.id AND a.payment_id=i.payment_id
          CROSS JOIN LATERAL (SELECT a.provider='tpay' AS session_based) rail
          CROSS JOIN LATERAL (SELECT
            a.request_payload->>'paymentMethodRef' IS NULL OR a.request_payload->>'paymentMethodRef'=m.provider_method_ref
              OR NOT EXISTS (SELECT FROM public.subscription_dunning_cases dc
                  WHERE dc.cycle_id=c.id AND dc.status='open' AND dc.metadata->>'recoveryMethodId'=m.id::text
                    AND dc.metadata->>'recoveryRetryAttempt'=c.retry_attempt::text) AS same_instrument,
            rail.session_based, CASE WHEN rail.session_based THEN a.provider_session_id ELSE a.provider_attempt_id END AS poll_ref
          ) binding
          CROSS JOIN LATERAL (SELECT greatest(
            (SELECT max(t.occurred_at) FROM public.commerce_payment_state_transitions t
              WHERE t.payment_intent_id=i.id AND t.payment_attempt_id=a.id AND t.transition_kind='business_result'
                AND t.to_status='failed' AND t.reason='state_changed'),
            (SELECT max(f.checked_at) FROM public.commerce_payment_reconciliation_runs f
              WHERE f.payment_intent_id=i.id AND f.payment_attempt_id=a.id AND f.provider=a.provider
                AND f.provider_payment_id=binding.poll_ref AND f.payload->>'normalizedStatus'='failed')
          ) AS confirmed_at) terminal
          WHERE i.subscription_cycle_id=c.id AND i.subscription_id=s.id AND (
            (binding.same_instrument AND a.failure_class IN ('hard_do_not_retry','mandate_dead'))
            -- The synchronous result can be the only retained refusal. Also
            -- inspect raw diagnostics hidden by an older webhook classifier.
            OR (a.response_payload->>'providerDeclined'='true'
              AND a.response_payload->>'providerStatus' NOT IN ('requires_payment_method','failed','canceled'))
            OR (binding.same_instrument AND EXISTS (
              SELECT FROM (
                SELECT a.response_payload AS payload, NULL::text AS projected_class
                UNION ALL SELECT w.payload,w.payload#>>'{openlupEvidence,refusal,code}' FROM public.inbound_provider_events w
                WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
                  AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
                  AND w.event_type='payment.failed'
              ) retained
              CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
                coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
              WHERE payload ? 'declineEvidence'
                OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus'='canceled')
                OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
                  OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
                  OR diagnostic->>'adviceOrigin'='inferred'))
                OR jsonb_typeof(errors)<>'array'
                OR EXISTS (
                  SELECT FROM jsonb_array_elements_text(
                    CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
                    || jsonb_build_array(nullif(diagnostic->>'code',projected_class),diagnostic->>'declineCode')) codes(value)
                  WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
                    'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                    AND NOT (coalesce(a.failure_class,'')='soft_retry_delayed'
                      AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
            ))
            OR EXISTS (
              SELECT FROM public.inbound_provider_events w
              CROSS JOIN LATERAL (SELECT w.payload#>'{openlupEvidence,refusal}' AS refusal) facts
              WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
                AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
                AND (w.event_type IN ('payment.succeeded','payment.refunded','payment.disputed')
                  OR (w.event_type='payment.requires_action' AND (w.received_at<terminal.confirmed_at) IS NOT TRUE)
                  OR (w.event_type='payment.failed' AND binding.same_instrument AND (
                    refusal->>'code' IN ('soft_retryable','soft_retry_delayed')
                    AND refusal->>'code'=a.failure_class
                    AND w.amount_cents=a.amount_cents AND w.currency=a.currency
                    AND coalesce(w.payload#>>'{openlupEvidence,outcome}','failed')='failed'
                    AND (NOT (w.payload ? 'failureEvidence') OR w.payload#>'{failureEvidence,refusalVerified}'='true'::jsonb)
                    AND coalesce(refusal->>'adviceCode','try_again_later')='try_again_later'
                    AND jsonb_typeof(refusal->'hints')='array' AND refusal->'hints' <@ '["transient","limitExceeded"]'::jsonb
                    AND (refusal->>'code'='soft_retry_delayed' OR NOT coalesce(refusal->'hints' ? 'limitExceeded',false))
                  ) IS NOT TRUE)))
            OR EXISTS (
              SELECT FROM public.commerce_payment_reconciliation_runs r
              CROSS JOIN LATERAL (SELECT r.payload->'providerPayload' AS raw) facts
              WHERE r.payment_intent_id=i.id AND r.payment_attempt_id=a.id AND r.provider=a.provider
                AND r.provider_payment_id=binding.poll_ref AND (r.provider_status<>'claiming' OR r.payload ? 'normalizedStatus')
                AND CASE WHEN r.payload->>'normalizedStatus'='failed' THEN (
                  lower(btrim(r.provider_status)) IN ('requires_payment_method','failed','failure','error','false','declined','rejected')
                  AND r.payload->>'providerStatus'=r.provider_status AND raw->>'status'=r.provider_status
                  AND NOT (raw ? 'reconciliationMismatch')
                  AND coalesce(r.payload->>'currency',a.currency)=a.currency
                  AND coalesce(raw->>'paymentIntentId',raw->>'transactionId',binding.poll_ref)=binding.poll_ref
                  AND coalesce(r.payload->>'resultStatus','failed')='failed'
                  AND (NOT (raw ? 'failureEvidence') OR raw#>'{failureEvidence,refusalVerified}'='true'::jsonb)
                  AND (NOT binding.same_instrument OR (
                    raw->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
                    AND raw->>'failureClass'=a.failure_class
                    -- A previous reader checked only one of the two error fields.
                    -- An unrecognized or more restrictive code cannot confirm its soft label.
                    AND coalesce(raw->>'lastPaymentErrorType','card_error')='card_error'
                    AND NOT EXISTS (
                      SELECT FROM unnest(ARRAY[raw->>'lastPaymentErrorCode',raw->>'declineCode',
                        raw#>>'{failureEvidence,code}',raw#>>'{failureEvidence,declineCode}']) AS codes(code)
                      WHERE code NOT IN ('card_declined','generic_decline','do_not_honor','approve_with_id',
                        'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                        AND NOT (a.failure_class='soft_retry_delayed'
                          AND code IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
                    AND coalesce(raw->>'adviceCode','try_again_later')='try_again_later'
                    AND coalesce(raw#>>'{failureEvidence,adviceCode}','try_again_later')='try_again_later'
                    AND jsonb_typeof(coalesce(raw->'neutralReasonHints','[]'))='array'
                    AND coalesce(raw->'neutralReasonHints','[]') <@ '["transient","limitExceeded"]'::jsonb
                    AND (raw->>'failureClass'='soft_retry_delayed' OR NOT coalesce(raw->'neutralReasonHints' ? 'limitExceeded',false))
                    AND (NOT binding.session_based OR raw->>'declineCode' IS NULL)))
                ) IS NOT TRUE
                ELSE r.payload->>'normalizedStatus' IS DISTINCT FROM 'pending'
                  OR lower(btrim(r.provider_status)) NOT IN ('pending','new','created','processing','in_progress','pending_confirmation')
                  OR coalesce(r.payload->>'providerStatus',r.provider_status)<>r.provider_status
                  OR coalesce(raw->>'status',r.provider_status)<>r.provider_status
                  OR (r.checked_at<terminal.confirmed_at) IS NOT TRUE
                END)
          )
        ))
      ORDER BY c.next_retry_at ASC, s.id ASC
      LIMIT p_limit
      FOR UPDATE OF s SKIP LOCKED
    ),
    normal_due AS (
      SELECT
        s.id          AS subscription_id,
        s.client_id   AS client_id,
        s.next_cycle_at,
        s.cadence_days,
        s.template_version,
        s.currency,
        s.region_code,
        m.provider_kind,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_customer_ref
          ELSE NULL
        END,
        CASE
          WHEN m.client_id = s.client_id AND m.active = true AND m.status = 'active'
          THEN m.provider_method_ref
          ELSE NULL
        END AS provider_method_ref,
        COALESCE(m.method_kind, s.payment_method_kind, '') AS method_kind,
        m.status,
        cl.email AS payer_email,
        NULLIF(btrim(concat_ws(' ', cl.first_name, cl.last_name)), '') AS payer_name,
        m.status AS method_status,
        m.active AS method_active,
        m.expires_at AS method_expires_at,
        m.client_id AS method_client_id
      FROM public.subscriptions s
      JOIN public.clients cl
        ON cl.id = s.client_id
      LEFT JOIN LATERAL (
        SELECT pm.provider_kind, pm.provider_customer_ref, pm.provider_method_ref,
               pm.method_kind, pm.status, pm.active, pm.expires_at, pm.client_id,
               pm.updated_at, pm.created_at
          FROM public.commerce_payment_method_refs pm
         WHERE pm.subscription_id = s.id
         ORDER BY
           (pm.active = true AND pm.status = 'active') DESC,
           pm.active DESC,
           pm.updated_at DESC,
           pm.created_at DESC
         LIMIT 1
      ) m ON true
      WHERE s.status = 'active'
        AND s.next_cycle_at IS NOT NULL
        AND s.next_cycle_at <= p_as_of
        -- Waiting obligations are reconsidered by the fair stock-wait reader.
        AND NOT EXISTS (
          SELECT 1 FROM public.subscription_stock_wait_cases wait_case
           WHERE wait_case.subscription_id=s.id AND wait_case.scheduled_at=s.next_cycle_at
             AND wait_case.state IN ('waiting','stock_secured')
        )
        AND NOT EXISTS (
          SELECT 1
            FROM public.subscription_cycles c
           WHERE c.subscription_id = s.id
             AND c.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
        )
        -- Quarantine skip (normal lane). The open-cycle guard above already
        -- hides the common case, so this covers the row whose cycle left those
        -- statuses while still quarantined; without it the same failing row
        -- would come straight back through the other lane.
        AND NOT EXISTS (
          SELECT 1
            FROM public.subscription_cycles c
           WHERE c.subscription_id = s.id
             AND c.renewal_quarantined_until > p_as_of
        )
      ORDER BY s.next_cycle_at ASC, s.id ASC
      LIMIT p_limit
      FOR UPDATE OF s SKIP LOCKED
    )
    SELECT *
      FROM (
        SELECT * FROM retry_due
        UNION ALL
        SELECT * FROM normal_due
      ) due
     ORDER BY due.next_cycle_at ASC, due.subscription_id ASC
     LIMIT p_limit;
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_payment_control_prepare_provider_attempt(p_idempotency_key text, p_payment_intent_id uuid, p_provider text, p_provider_idempotency_key text, p_provider_request_fingerprint text, p_provider_flow text, p_payment_method_ref text, p_request_payload jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $_$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.prepare_provider';
  v_session_provider constant text := 'tpay';
  v_inline_bank_flow boolean := p_provider = 'tpay';
  v_intent_hint record;
  v_intent_hint_found boolean := false;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_active_attempt public.commerce_payment_attempts%ROWTYPE;
  v_observed_success_attempt public.commerce_payment_attempts%ROWTYPE;
  v_subscription_status text;
  v_recovery_case public.subscription_dunning_cases%ROWTYPE;
  v_recovery_cycle public.subscription_cycles%ROWTYPE;
  v_recovery_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_recovery_method public.commerce_payment_method_refs%ROWTYPE;
  v_inline_retry boolean := COALESCE(p_request_payload->>'source', '') =
    'commerce.checkout-inline-recovery.prepare.v1';
  v_expected_attempt_id uuid;
  v_inline_purchase_context text;
BEGIN
  IF v_inline_retry THEN
    IF COALESCE(p_request_payload->>'expectedPaymentAttemptId', '') !~
         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      OR COALESCE(p_request_payload->>'retryRequestId', '') !~
         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$'
      OR COALESCE(p_request_payload->>'purchaseContext', '') NOT IN ('one_time', 'subscription_initial')
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_invalid_context'
        USING ERRCODE = '22023';
    END IF;
    v_expected_attempt_id := (p_request_payload->>'expectedPaymentAttemptId')::uuid;
    v_inline_purchase_context := p_request_payload->>'purchaseContext';
  END IF;

  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_intent_id IS NULL
    OR p_provider IS NULL OR btrim(p_provider) = ''
    OR p_provider_idempotency_key IS NULL OR btrim(p_provider_idempotency_key) = ''
    OR p_provider_request_fingerprint IS NULL OR btrim(p_provider_request_fingerprint) = ''
    OR p_provider_flow IS NULL OR btrim(p_provider_flow) = ''
    OR p_provider_flow NOT IN (
      'one_time_payment', 'setup_reusable_method', 'off_session_payment',
      'blik_one_time', 'blik_one_click', 'pbl_one_time',
      'blik_recurring_activation', 'recurring_charge'
    )
  THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- Resolve the aggregate without a row lock, then acquire the aggregate root
  -- before any payment row. The intent is re-read under lock below.
  SELECT payment_intent.target_kind, payment_intent.subscription_id,
         payment_intent.order_id
    INTO v_intent_hint
   FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id;
  v_intent_hint_found := FOUND;

  IF v_intent_hint_found AND v_intent_hint.subscription_id IS NOT NULL THEN
    SELECT subscription.status
      INTO v_subscription_status
      FROM public.subscriptions subscription
     WHERE subscription.id = v_intent_hint.subscription_id
     FOR UPDATE;
  END IF;

  -- Inline admission must prove the order is still payable in the same locked
  -- decision as the predecessor CAS. Acquire it before the intent/attempt so
  -- order-first cancellation cannot form an ABBA cycle with this route.
  IF v_intent_hint_found AND v_intent_hint.order_id IS NOT NULL THEN
    SELECT *
      INTO v_order
      FROM public.commerce_orders checkout_order
     WHERE checkout_order.id = v_intent_hint.order_id
     FOR UPDATE;
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  IF v_intent_hint.target_kind IS DISTINCT FROM v_intent.target_kind
    OR v_intent_hint.subscription_id IS DISTINCT FROM v_intent.subscription_id
    OR v_intent_hint.order_id IS DISTINCT FROM v_intent.order_id
  THEN
    RAISE EXCEPTION 'payment_control_intent_aggregate_changed'
      USING ERRCODE = '55000';
  END IF;

  -- Inline cancellation races have a stable winner contract: once the order
  -- root is no longer payable, do not delegate through the legacy terminal-
  -- intent branch and never mint a post-cancel attempt.
  IF v_inline_retry AND (
    v_order.id IS NULL
    OR v_order.status <> 'pending_payment'
    OR COALESCE(v_order.metadata->>'paymentStatus', '') = 'expired'
  ) THEN
    RAISE EXCEPTION 'payment_control_inline_retry_order_not_payable'
      USING ERRCODE = '55000';
  END IF;

  IF v_intent.status IN (
    'succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed'
  ) THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- Preserve exact replay/fingerprint behavior after the aggregate fence.
  IF EXISTS (
    SELECT 1
      FROM public.commerce_idempotency_keys
     WHERE scope = v_scope
       AND idempotency_key = p_idempotency_key
  ) THEN
    RETURN public.commerce_payment_control_prepare_attempt_unguarded(
      p_idempotency_key, p_payment_intent_id, p_provider,
      p_provider_idempotency_key, p_provider_request_fingerprint,
      p_provider_flow, p_payment_method_ref, p_request_payload
    );
  END IF;

  -- A verified provider success can be durable before local result application
  -- converges the attempt and intent. Returning that exact attempt as a replay
  -- keeps every caller behind the existing provider_attempt_in_flight boundary
  -- and prevents not-chargeable cleanup from cancelling an already-paid order.
  SELECT payment_attempt.*
    INTO v_observed_success_attempt
    FROM public.commerce_payment_attempts payment_attempt
   WHERE payment_attempt.payment_intent_id = v_intent.id
     AND payment_attempt.payment_id = v_intent.payment_id
     AND (
       EXISTS (
         SELECT 1
           FROM public.inbound_provider_events provider_event
          WHERE provider_event.payment_intent_id = payment_attempt.payment_intent_id
            AND provider_event.payment_attempt_id = payment_attempt.id
            AND provider_event.provider = payment_attempt.provider
            AND provider_event.provider_payment_id = payment_attempt.provider_attempt_id
            AND provider_event.signature_verified IS TRUE
            AND provider_event.event_type = 'payment.succeeded'
       )
       OR EXISTS (
         SELECT 1
           FROM public.commerce_payment_reconciliation_runs reconciliation
          WHERE reconciliation.payment_intent_id = payment_attempt.payment_intent_id
            AND reconciliation.payment_attempt_id = payment_attempt.id
            AND reconciliation.provider = payment_attempt.provider
            AND reconciliation.provider_payment_id = CASE
              WHEN payment_attempt.provider = v_session_provider
                THEN payment_attempt.provider_session_id
              ELSE payment_attempt.provider_attempt_id
            END
            AND reconciliation.payload->>'normalizedStatus' = 'succeeded'
       )
     )
   ORDER BY payment_attempt.created_at DESC, payment_attempt.id DESC
   LIMIT 1
   FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'paymentAttempt', jsonb_build_object(
        'id', v_observed_success_attempt.id,
        'paymentIntentId', v_observed_success_attempt.payment_intent_id,
        'status', v_observed_success_attempt.status,
        'provider', v_observed_success_attempt.provider,
        'providerAttemptId', v_observed_success_attempt.provider_attempt_id,
        'providerSessionId', v_observed_success_attempt.provider_session_id,
        'nextActionKind', v_observed_success_attempt.next_action_kind,
        'idempotencyKey', v_observed_success_attempt.idempotency_key,
        'replayed', true
      )
    );
  END IF;

  IF v_inline_retry THEN
    IF v_intent.status <> 'failed'
      OR v_intent.active_attempt_id IS DISTINCT FROM v_expected_attempt_id
      OR v_intent.order_id IS DISTINCT FROM v_intent_hint.order_id
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch'
        USING ERRCODE = '55000';
    END IF;

    SELECT *
      INTO v_active_attempt
      FROM public.commerce_payment_attempts payment_attempt
     WHERE payment_attempt.id = v_expected_attempt_id
       AND payment_attempt.payment_intent_id = v_intent.id
       AND payment_attempt.payment_id = v_intent.payment_id
     FOR UPDATE;

    IF NOT FOUND OR v_active_attempt.status <> 'failed' THEN
      RAISE EXCEPTION 'payment_control_inline_retry_predecessor_mismatch'
        USING ERRCODE = '55000';
    END IF;

    IF v_inline_purchase_context = 'subscription_initial' THEN
      IF v_intent.target_kind <> 'subscription_cycle'
        OR v_subscription_status IS DISTINCT FROM 'pending_activation'
        OR NOT (
          (p_provider = 'stripe' AND p_provider_flow = 'one_time_payment')
          OR (v_inline_bank_flow AND p_provider_flow = 'blik_recurring_activation')
        )
      THEN
        RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch'
          USING ERRCODE = '55000';
      END IF;
    ELSIF v_intent.target_kind <> 'one_time_order'
      OR NOT (
        (p_provider = 'stripe' AND p_provider_flow = 'one_time_payment')
        OR (v_inline_bank_flow AND p_provider_flow = 'blik_one_time')
      )
    THEN
      RAISE EXCEPTION 'payment_control_inline_retry_context_mismatch'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  IF v_intent.target_kind = 'subscription_cycle'
    AND (v_subscription_status IS NULL OR v_subscription_status NOT IN ('pending_activation', 'active'))
  THEN
    -- A pause can win after the cron created local artifacts but before the PSP
    -- boundary. Persist a truthful terminal cleanup, then return a typed marker;
    -- raising would roll the cleanup back. Customer cancellation performs the
    -- same cleanup in its own transaction.
    IF NOT EXISTS (
      SELECT 1
        FROM public.commerce_payment_attempts payment_attempt
       WHERE payment_attempt.payment_intent_id = v_intent.id
         AND payment_attempt.status NOT IN (
           'blocked_preflight', 'failed', 'cancelled', 'expired'
         )
    ) THEN
      UPDATE public.commerce_payment_intents
         SET status = 'cancelled',
             failure_reason = 'subscription_not_chargeable',
             updated_at = now()
       WHERE id = v_intent.id
         AND status IN ('created', 'failed');

      UPDATE public.subscription_cycles
         SET status = 'cancelled',
             next_retry_at = NULL,
             failure_reason = 'subscription_not_chargeable',
             updated_at = now()
       WHERE id = v_intent.subscription_cycle_id
         AND subscription_id = v_intent.subscription_id
         AND status IN ('payment_pending', 'retry_scheduled');

      -- The existing order-cancel trigger releases every reserved hold.
      UPDATE public.commerce_orders
         SET status = 'cancelled',
             metadata = metadata || jsonb_build_object(
               'paymentStatus', 'cancelled',
               'cancelReason', 'subscription_not_chargeable',
               'source', 'payment.control.prepare'
             ),
             updated_at = now()
       WHERE id = v_intent.order_id
         AND status = 'pending_payment';
    END IF;

    RETURN jsonb_build_object(
      'contractVersion', 'commerce.v0',
      'paymentAttemptAdmission', jsonb_build_object(
        'status', 'skipped_not_chargeable',
        'reason', 'payment_control_subscription_not_chargeable',
        'paymentIntentId', v_intent.id
      )
    );
  END IF;

  IF v_intent.active_attempt_id IS NOT NULL THEN
    SELECT *
      INTO v_active_attempt
      FROM public.commerce_payment_attempts payment_attempt
     WHERE payment_attempt.id = v_intent.active_attempt_id
     FOR UPDATE;

    IF FOUND AND v_active_attempt.status NOT IN (
      'blocked_preflight', 'failed', 'cancelled', 'expired'
    ) THEN
      RETURN jsonb_build_object(
        'contractVersion', 'commerce.v0',
        'paymentAttempt', jsonb_build_object(
          'id', v_active_attempt.id,
          'paymentIntentId', v_active_attempt.payment_intent_id,
          'status', v_active_attempt.status,
          'provider', v_active_attempt.provider,
          'providerAttemptId', v_active_attempt.provider_attempt_id,
          'providerSessionId', v_active_attempt.provider_session_id,
          'nextActionKind', v_active_attempt.next_action_kind,
          'idempotencyKey', v_active_attempt.idempotency_key,
          'replayed', true
        )
      );
    END IF;
  END IF;

  -- Exhausted repair is admitted only for the method authorized by the token.
  -- Root/order/intent locks above serialize this decision with cancellation.
  SELECT * INTO v_recovery_cycle FROM public.subscription_cycles WHERE id=v_intent.subscription_cycle_id FOR UPDATE;
  SELECT * INTO v_recovery_case FROM public.subscription_dunning_cases WHERE cycle_id=v_recovery_cycle.id;
  IF v_recovery_cycle.paid_at IS NOT NULL OR v_recovery_cycle.status IN ('paid','cancelled','skipped') THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;
  -- Only the validated, customer-initiated activation retry above can
  -- proceed without a renewal schedule after an initial checkout decline.
  IF (v_inline_retry AND v_inline_purchase_context = 'subscription_initial'
      AND v_subscription_status = 'pending_activation') IS NOT TRUE
    AND v_recovery_cycle.retry_attempt>0 AND (v_recovery_cycle.status<>'retry_scheduled'
      OR v_recovery_cycle.next_retry_at IS NULL
      OR v_recovery_cycle.next_retry_at>now() OR v_recovery_cycle.renewal_quarantined_until>now()
      OR v_intent.status<>'failed' OR NOT EXISTS (
        SELECT FROM public.commerce_payment_attempts a JOIN public.subscription_events e
          ON e.cycle_id=v_recovery_cycle.id AND e.payload->>'paymentAttemptId'=a.id::text
        WHERE a.id=v_intent.active_attempt_id AND a.payment_intent_id=v_intent.id AND a.status='failed'
          AND e.payload->>'source'='payment.control.v0' AND e.payload->>'retryAttempt'=v_recovery_cycle.retry_attempt::text
          AND ((a.failure_class IN ('soft_retryable','soft_retry_delayed') AND v_recovery_cycle.retry_attempt BETWEEN 1 AND 3
            AND e.event_type='subscription.retry_scheduled' AND (e.payload->>'nextRetryAt')::timestamptz<=v_recovery_cycle.next_retry_at
            AND v_recovery_cycle.next_retry_at>=e.occurred_at+(ARRAY[24,72,168])[v_recovery_cycle.retry_attempt]*interval '1 hour')
           OR (v_recovery_case.status='open' AND v_recovery_case.failed_payment_attempt_id=a.id
            AND a.failure_class IN ('soft_retryable','soft_retry_delayed','indeterminate')
            AND v_recovery_case.metadata->>'recoveryRetryAttempt'=v_recovery_cycle.retry_attempt::text)))) THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;
  IF v_recovery_case.status='open' AND (v_recovery_cycle.retry_attempt >= 4
      OR v_recovery_case.metadata->>'recoveryRetryAttempt'=v_recovery_cycle.retry_attempt::text) THEN
    SELECT * INTO v_recovery_token FROM public.subscription_payment_recovery_tokens
     WHERE id::text=v_recovery_case.metadata->>'recoveryTokenId' FOR UPDATE;
    IF v_recovery_cycle.status <> 'retry_scheduled' OR v_recovery_cycle.next_retry_at IS NULL
       OR v_recovery_token.purpose IS DISTINCT FROM 'repair_payment'
       OR v_recovery_token.metadata->>'authorizedMethodRef' IS DISTINCT FROM p_payment_method_ref
       OR v_recovery_token.id IS NULL OR v_recovery_token.revoked_at IS NOT NULL
       OR v_recovery_token.used_at IS NULL
       OR v_recovery_token.case_id IS DISTINCT FROM v_recovery_case.id
       OR v_recovery_token.subscription_id IS DISTINCT FROM v_intent.subscription_id
       OR v_recovery_token.cycle_id IS DISTINCT FROM v_recovery_cycle.id
       OR v_recovery_token.client_id IS DISTINCT FROM v_order.client_id
       OR v_recovery_token.order_id IS DISTINCT FROM v_order.id
       OR v_recovery_token.metadata->>'authorizedRetryAttempt' IS DISTINCT FROM v_recovery_cycle.retry_attempt::text
       OR (v_recovery_token.metadata ? 'dispatchKey' AND v_recovery_token.metadata->>'dispatchKey' <> p_idempotency_key) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
    END IF;
  END IF;

  -- Both scheduled retries and scoped repairs must still own the exact
  -- usable method. Rotation can write this row without the subscription
  -- lock. Lock it after any token and hold it through attempt admission.
  IF v_recovery_token.id IS NOT NULL OR (v_recovery_cycle.retry_attempt > 0
      AND v_recovery_cycle.status = 'retry_scheduled' AND NOT v_inline_retry) THEN
    SELECT pm.* INTO v_recovery_method FROM public.commerce_payment_method_refs pm
     WHERE pm.provider_kind=p_provider AND pm.provider_method_ref=p_payment_method_ref FOR SHARE;
    IF v_recovery_method.id IS NULL
       OR (v_recovery_token.id IS NOT NULL AND (v_recovery_token.expires_at <= clock_timestamp()
           OR v_recovery_method.id::text IS DISTINCT FROM v_recovery_case.metadata->>'recoveryMethodId'))
       OR v_recovery_method.subscription_id IS DISTINCT FROM v_intent.subscription_id
       OR v_recovery_method.client_id IS DISTINCT FROM v_order.client_id
       OR v_recovery_method.active IS DISTINCT FROM true OR v_recovery_method.status IS DISTINCT FROM 'active'
       OR (v_recovery_method.expires_at IS NOT NULL AND v_recovery_method.expires_at<=clock_timestamp()) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
    END IF;
  END IF;
  -- Repeat the invoker's evidence veto under intent and attempt locks, before
  -- consuming recovery authority or reserving any new provider operation.
  IF v_recovery_cycle.retry_attempt>0 AND v_subscription_status='active' AND EXISTS (
    SELECT FROM public.commerce_payment_intents i
    JOIN public.commerce_payment_attempts a ON a.payment_intent_id=i.id AND a.payment_id=i.payment_id
    CROSS JOIN LATERAL (SELECT a.provider=v_session_provider AS session_based) rail
    CROSS JOIN LATERAL (SELECT
      a.request_payload->>'paymentMethodRef' IS NULL OR a.request_payload->>'paymentMethodRef'=p_payment_method_ref
        OR v_recovery_token.id IS NULL AS same_instrument,
      rail.session_based, CASE WHEN rail.session_based THEN a.provider_session_id ELSE a.provider_attempt_id END AS poll_ref
    ) binding
    CROSS JOIN LATERAL (SELECT greatest(
      (SELECT max(t.occurred_at) FROM public.commerce_payment_state_transitions t
        WHERE t.payment_intent_id=i.id AND t.payment_attempt_id=a.id AND t.transition_kind='business_result'
          AND t.to_status='failed' AND t.reason='state_changed'),
      (SELECT max(f.checked_at) FROM public.commerce_payment_reconciliation_runs f
        WHERE f.payment_intent_id=i.id AND f.payment_attempt_id=a.id AND f.provider=a.provider
          AND f.provider_payment_id=binding.poll_ref AND f.payload->>'normalizedStatus'='failed')
    ) AS confirmed_at) terminal
    WHERE i.id=v_intent.id AND (
      (binding.same_instrument AND a.failure_class IN ('hard_do_not_retry','mandate_dead'))
      -- The synchronous result can be the only retained refusal. Also
      -- inspect raw diagnostics hidden by an older webhook classifier.
      OR (a.response_payload->>'providerDeclined'='true'
        AND a.response_payload->>'providerStatus' NOT IN ('requires_payment_method','failed','canceled'))
      OR (binding.same_instrument AND EXISTS (
        SELECT FROM (
          SELECT a.response_payload AS payload, NULL::text AS projected_class
          UNION ALL SELECT w.payload,w.payload#>>'{openlupEvidence,refusal,code}' FROM public.inbound_provider_events w
          WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
            AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
            AND w.event_type='payment.failed'
        ) retained
        CROSS JOIN LATERAL (SELECT payload->'failureEvidence' AS diagnostic,
          coalesce(payload->'providerErrorCodes','[]'::jsonb) AS errors) recorded
        WHERE payload ? 'declineEvidence'
          OR (payload->>'providerDeclined'='true' AND payload->>'providerStatus'='canceled')
          OR (diagnostic IS NOT NULL AND (diagnostic->'refusalVerified' IS DISTINCT FROM 'true'::jsonb
            OR diagnostic->>'disposition'='unreadable' OR diagnostic->>'adviceCode'<>'try_again_later'
            OR diagnostic->>'adviceOrigin'='inferred'))
          OR jsonb_typeof(errors)<>'array'
          OR EXISTS (
            SELECT FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(errors)='array' THEN errors ELSE '[]' END
              || jsonb_build_array(nullif(diagnostic->>'code',projected_class),diagnostic->>'declineCode')) codes(value)
            WHERE value NOT IN ('provider_declined','card_declined','generic_decline','do_not_honor','approve_with_id',
              'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
              AND NOT (coalesce(a.failure_class,'')='soft_retry_delayed'
                AND value IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
      ))
      OR EXISTS (
        SELECT FROM public.inbound_provider_events w
        CROSS JOIN LATERAL (SELECT w.payload#>'{openlupEvidence,refusal}' AS refusal) facts
        WHERE w.payment_intent_id=i.id AND w.payment_attempt_id=a.id AND w.provider=a.provider
          AND w.provider_payment_id=a.provider_attempt_id AND w.signature_verified IS TRUE
          AND (w.event_type IN ('payment.succeeded','payment.refunded','payment.disputed')
            OR (w.event_type='payment.requires_action' AND (w.received_at<terminal.confirmed_at) IS NOT TRUE)
            OR (w.event_type='payment.failed' AND binding.same_instrument AND (
              refusal->>'code' IN ('soft_retryable','soft_retry_delayed')
              AND refusal->>'code'=a.failure_class
              AND w.amount_cents=a.amount_cents AND w.currency=a.currency
              AND coalesce(w.payload#>>'{openlupEvidence,outcome}','failed')='failed'
              AND (NOT (w.payload ? 'failureEvidence') OR w.payload#>'{failureEvidence,refusalVerified}'='true'::jsonb)
              AND coalesce(refusal->>'adviceCode','try_again_later')='try_again_later'
              AND jsonb_typeof(refusal->'hints')='array' AND refusal->'hints' <@ '["transient","limitExceeded"]'::jsonb
              AND (refusal->>'code'='soft_retry_delayed' OR NOT coalesce(refusal->'hints' ? 'limitExceeded',false))
            ) IS NOT TRUE)))
      OR EXISTS (
        SELECT FROM public.commerce_payment_reconciliation_runs r
        CROSS JOIN LATERAL (SELECT r.payload->'providerPayload' AS raw) facts
        WHERE r.payment_intent_id=i.id AND r.payment_attempt_id=a.id AND r.provider=a.provider
          AND r.provider_payment_id=binding.poll_ref AND (r.provider_status<>'claiming' OR r.payload ? 'normalizedStatus')
          AND CASE WHEN r.payload->>'normalizedStatus'='failed' THEN (
            lower(btrim(r.provider_status)) IN ('requires_payment_method','failed','failure','error','false','declined','rejected')
            AND r.payload->>'providerStatus'=r.provider_status AND raw->>'status'=r.provider_status
            AND NOT (raw ? 'reconciliationMismatch')
            AND coalesce(r.payload->>'currency',a.currency)=a.currency
            AND coalesce(raw->>'paymentIntentId',raw->>'transactionId',binding.poll_ref)=binding.poll_ref
            AND coalesce(r.payload->>'resultStatus','failed')='failed'
            AND (NOT (raw ? 'failureEvidence') OR raw#>'{failureEvidence,refusalVerified}'='true'::jsonb)
            AND (NOT binding.same_instrument OR (
              raw->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
              AND raw->>'failureClass'=a.failure_class
              -- A previous reader checked only one of the two error fields.
              -- An unrecognized or more restrictive code cannot confirm its soft label.
              AND coalesce(raw->>'lastPaymentErrorType','card_error')='card_error'
              AND NOT EXISTS (
                SELECT FROM unnest(ARRAY[raw->>'lastPaymentErrorCode',raw->>'declineCode',
                  raw#>>'{failureEvidence,code}',raw#>>'{failureEvidence,declineCode}']) AS codes(code)
                WHERE code NOT IN ('card_declined','generic_decline','do_not_honor','approve_with_id',
                  'insufficient_funds','issuer_not_available','processing_error','reenter_transaction','try_again_later')
                  AND NOT (a.failure_class='soft_retry_delayed'
                    AND code IN ('card_velocity_exceeded','withdrawal_count_limit_exceeded')))
              AND coalesce(raw->>'adviceCode','try_again_later')='try_again_later'
              AND coalesce(raw#>>'{failureEvidence,adviceCode}','try_again_later')='try_again_later'
              AND jsonb_typeof(coalesce(raw->'neutralReasonHints','[]'))='array'
              AND coalesce(raw->'neutralReasonHints','[]') <@ '["transient","limitExceeded"]'::jsonb
              AND (raw->>'failureClass'='soft_retry_delayed' OR NOT coalesce(raw->'neutralReasonHints' ? 'limitExceeded',false))
              AND (NOT binding.session_based OR raw->>'declineCode' IS NULL)))
          ) IS NOT TRUE
          ELSE r.payload->>'normalizedStatus' IS DISTINCT FROM 'pending'
            OR lower(btrim(r.provider_status)) NOT IN ('pending','new','created','processing','in_progress','pending_confirmation')
            OR coalesce(r.payload->>'providerStatus',r.provider_status)<>r.provider_status
            OR coalesce(raw->>'status',r.provider_status)<>r.provider_status
            OR (r.checked_at<terminal.confirmed_at) IS NOT TRUE
          END)
    )
  ) THEN
    RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
  END IF;
  IF v_recovery_token.id IS NOT NULL THEN
    UPDATE public.subscription_payment_recovery_tokens SET metadata=metadata ||
      jsonb_build_object('dispatchKey',p_idempotency_key),updated_at=now() WHERE id=v_recovery_token.id;
  END IF;

  RETURN public.commerce_payment_control_prepare_attempt_unguarded(
    p_idempotency_key, p_payment_intent_id, p_provider,
    p_provider_idempotency_key, p_provider_request_fingerprint,
    p_provider_flow, p_payment_method_ref, p_request_payload
  );
END;
$_$;
