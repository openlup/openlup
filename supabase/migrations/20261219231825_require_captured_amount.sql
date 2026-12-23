-- Require a captured amount before a provider event marks an order paid.
CREATE OR REPLACE FUNCTION public.commerce_payment_apply_result_sealed_v1(p_idempotency_key text, p_payment_intent_id uuid, p_payment_event_id uuid, p_result_status text, p_occurred_at timestamp with time zone, p_failure_reason text, p_failure_class text DEFAULT NULL::text, p_failure_class_decided_by text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_event_intent_id uuid;
  v_event_attempt_id uuid;
  v_subscription_id uuid;
  v_result jsonb;
  v_attempt_id uuid;
BEGIN
  IF p_payment_event_id IS NOT NULL THEN
    SELECT payment_event.payment_intent_id,
           payment_event.payment_attempt_id
      INTO v_event_intent_id,
           v_event_attempt_id
      FROM public.inbound_provider_events payment_event
     WHERE payment_event.id = p_payment_event_id;

    -- Preserve the delegated body's existing event-not-found and wrong-intent
    -- reasons. This guard owns only the newly-forbidden NULL correlation. It
    -- deliberately takes no row lock: the delegated body retains the canonical
    -- subscription -> intent -> attempt -> event order and rechecks populated
    -- attempt identities under those locks.
    IF FOUND
      AND v_event_intent_id = p_payment_intent_id
      AND v_event_attempt_id IS NULL
    THEN
      RAISE EXCEPTION 'payment_control_result_attempt_unresolved'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  SELECT payment_intent.subscription_id
    INTO v_subscription_id
    FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id
     AND payment_intent.target_kind = 'subscription_cycle';

  IF v_subscription_id IS NOT NULL THEN
    -- Provider truth must still apply after cancellation; this is serialization,
    -- not a lifecycle rejection.
    PERFORM 1
      FROM public.subscriptions subscription
     WHERE subscription.id = v_subscription_id
     FOR UPDATE;
  END IF;

  -- Named notation keeps future parameter additions fail-closed rather than
  -- shifting values positionally.
  v_result := public.commerce_payment_control_apply_before_sub_lock(
    p_idempotency_key := p_idempotency_key,
    p_payment_intent_id := p_payment_intent_id,
    p_payment_event_id := p_payment_event_id,
    p_result_status := p_result_status,
    p_occurred_at := p_occurred_at,
    p_failure_reason := p_failure_reason,
    p_failure_class := p_failure_class
  );

  -- A success applied from a provider event needs a positive captured amount that
  -- equals the intent, as on the native path. The check follows the delegated body:
  -- its locks are held, its own refusals keep their names, and a completed result
  -- still replays. Raising undoes every write of this call and leaves the event
  -- 'received' for review. Results without an event keep their own evidence rules.
  IF p_result_status = 'succeeded' AND p_payment_event_id IS NOT NULL
    AND v_result -> 'paymentResult' ->> 'replayed' IS DISTINCT FROM 'true'
    AND NOT EXISTS (
      SELECT 1
        FROM public.inbound_provider_events payment_event
        JOIN public.commerce_payment_intents payment_intent
          ON payment_intent.id = payment_event.payment_intent_id
       WHERE payment_event.id = p_payment_event_id
         AND payment_intent.id = p_payment_intent_id
         AND payment_event.amount_cents > 0
         AND payment_event.amount_cents = payment_intent.amount_cents
    )
  THEN
    RAISE EXCEPTION 'payment_control_result_success_evidence_required'
      USING ERRCODE = '22023';
  END IF;

  -- Retain the existing post-delegation failure-class evidence stamp. Replays
  -- preserve the first decision and callers without a class leave the row as-is.
  IF p_failure_class IS NOT NULL
    AND v_result -> 'paymentResult' ->> 'replayed' IS DISTINCT FROM 'true'
  THEN
    v_attempt_id := NULLIF(v_result -> 'paymentResult' ->> 'paymentAttemptId', '')::uuid;
    IF v_attempt_id IS NOT NULL THEN
      UPDATE public.commerce_payment_attempts payment_attempt
         SET failure_class = p_failure_class,
             response_payload = CASE
               WHEN p_failure_class_decided_by IS NULL THEN payment_attempt.response_payload
               ELSE payment_attempt.response_payload
                 || jsonb_build_object('failureClassDecidedBy', p_failure_class_decided_by)
             END
       WHERE payment_attempt.id = v_attempt_id;
    END IF;
  END IF;

  RETURN v_result;
END;
$$;
