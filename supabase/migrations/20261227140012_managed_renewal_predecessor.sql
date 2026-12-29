CREATE OR REPLACE FUNCTION public.commerce_payment_control_prepare_attempt_unguarded(p_idempotency_key text, p_payment_intent_id uuid, p_provider text, p_provider_idempotency_key text, p_provider_request_fingerprint text, p_provider_flow text, p_payment_method_ref text, p_request_payload jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.prepare_provider';
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_attempt public.commerce_payment_attempts%ROWTYPE;
  v_attempt_id uuid;
  v_request_payload jsonb;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_intent_id IS NULL
    OR p_provider IS NULL OR btrim(p_provider) = ''
    OR p_provider_idempotency_key IS NULL OR btrim(p_provider_idempotency_key) = ''
    OR p_provider_request_fingerprint IS NULL OR btrim(p_provider_request_fingerprint) = ''
    OR p_provider_flow IS NULL OR btrim(p_provider_flow) = ''
  THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF p_provider_flow NOT IN (
    'one_time_payment',
    'setup_reusable_method',
    'off_session_payment',
    'blik_one_time',
    'blik_one_click',
    'pbl_one_time',
    'blik_recurring_activation',
    'recurring_charge'
  ) THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_invalid_flow' USING ERRCODE = '22023';
  END IF;

  v_request_payload := COALESCE(p_request_payload, '{}'::jsonb) || jsonb_build_object(
    'providerIdempotencyKey', p_provider_idempotency_key,
    'providerRequestFingerprint', p_provider_request_fingerprint,
    'providerFlow', p_provider_flow,
    'paymentMethodRef', p_payment_method_ref
  );

  v_request_fingerprint := md5(
    p_payment_intent_id::text || '|' ||
    p_provider || '|' ||
    p_provider_idempotency_key || '|' ||
    p_provider_request_fingerprint || '|' ||
    p_provider_flow || '|' ||
    COALESCE(p_payment_method_ref, '') || '|' ||
    v_request_payload::text
  );

  SELECT *
    INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed'
      AND v_existing.request_fingerprint = v_request_fingerprint
      AND v_existing.response_payload IS NOT NULL
    THEN
      v_attempt_id := (v_existing.response_payload -> 'paymentAttempt' ->> 'id')::uuid;
      SELECT *
        INTO v_attempt
        FROM public.commerce_payment_attempts
       WHERE id = v_attempt_id;

      IF FOUND THEN
        RETURN jsonb_build_object(
          'contractVersion', 'commerce.v0',
          'paymentAttempt', jsonb_build_object(
            'id', v_attempt.id,
            'paymentIntentId', v_attempt.payment_intent_id,
            'status', v_attempt.status,
            'provider', v_attempt.provider,
            'providerAttemptId', v_attempt.provider_attempt_id,
            'providerSessionId', v_attempt.provider_session_id,
            'nextActionKind', v_attempt.next_action_kind,
            'idempotencyKey', p_idempotency_key,
            'replayed', true
          )
        );
      END IF;

      RETURN jsonb_set(v_existing.response_payload, '{paymentAttempt,replayed}', 'true'::jsonb, false);
    END IF;

    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents
   WHERE id = p_payment_intent_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_intent_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_intent.status IN ('succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed') THEN
    RAISE EXCEPTION 'payment_control_provider_attempt_prepare_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

  -- The public prepare RPC locks the subscription, order and intent first.
  -- Keep its existing replay receipts. Guard every fresh insert, including
  -- siblings that no longer own the intent's active attempt pointer.
  IF v_intent.target_kind = 'subscription_cycle' THEN
    IF EXISTS (
      SELECT FROM public.commerce_payment_intents sibling
      JOIN public.commerce_payment_attempts a ON a.payment_intent_id = sibling.id
      WHERE sibling.subscription_cycle_id = v_intent.subscription_cycle_id
        AND a.status NOT IN ('blocked_preflight', 'failed', 'cancelled', 'expired')
    ) THEN
      RAISE EXCEPTION 'payment_control_renewal_attempt_unresolved' USING ERRCODE = '55000';
    END IF;

    -- A historical payer failure cannot grant unattended payment authority.
    IF p_provider_flow IN ('off_session_payment','recurring_charge') AND EXISTS (
      SELECT FROM public.subscription_cycles c
      JOIN public.subscriptions s ON s.id=c.subscription_id
      JOIN public.commerce_payment_attempts a ON a.id=v_intent.active_attempt_id
      WHERE c.id=v_intent.subscription_cycle_id AND c.retry_attempt>0 AND s.status='active'
        AND a.status='failed'
        -- Older rows without flow retain the outer RPC's evidence checks.
        AND (a.request_payload->>'providerFlow' NOT IN ('off_session_payment','recurring_charge','renewal_preflight')
          OR EXISTS (SELECT FROM public.commerce_payment_state_transitions t
            WHERE t.payment_intent_id=v_intent.id AND t.payment_attempt_id=a.id AND t.reason='provider_attempt_prepared'
              AND (t.payload->>'providerFlow' IN ('off_session_payment','recurring_charge')) IS NOT TRUE))
    ) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
    END IF;

    -- Payer repair uses the method setup path, never a scheduled charge grant.
    IF p_provider_flow NOT IN ('off_session_payment', 'recurring_charge') AND EXISTS (
      SELECT FROM public.subscription_cycles c
      JOIN public.subscriptions s ON s.id = c.subscription_id
      WHERE c.id = v_intent.subscription_cycle_id AND c.retry_attempt > 0 AND s.status = 'active'
    ) THEN
      RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE = '55000';
    END IF;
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
    jsonb_build_object('boundary', 'commerce_payment_control_prepare_provider_attempt')
  );

  INSERT INTO public.commerce_payment_attempts (
    payment_intent_id,
    payment_id,
    provider,
    provider_attempt_id,
    provider_session_id,
    idempotency_key,
    status,
    amount_cents,
    currency,
    next_action_kind,
    request_payload,
    response_payload
  )
  VALUES (
    v_intent.id,
    v_intent.payment_id,
    p_provider,
    NULL,
    NULL,
    p_idempotency_key,
    'created',
    v_intent.amount_cents,
    v_intent.currency,
    NULL,
    v_request_payload,
    jsonb_build_object('providerCallPlanned', true, 'providerCall', false)
  )
  RETURNING * INTO v_attempt;

  UPDATE public.commerce_payment_intents
     SET active_attempt_id = v_attempt.id,
         status = 'processing',
         updated_at = now()
   WHERE id = v_intent.id;

  UPDATE public.commerce_payments
     SET status = 'pending',
         provider = p_provider,
         metadata = metadata || jsonb_build_object(
           'paymentIntentId', v_intent.id,
           'paymentAttemptId', v_attempt.id,
           'source', 'payment.control.v0'
         ),
         updated_at = now()
   WHERE id = v_intent.payment_id;

  INSERT INTO public.commerce_payment_state_transitions (
    payment_intent_id,
    payment_attempt_id,
    transition_kind,
    from_status,
    to_status,
    reason,
    idempotency_key,
    payload
  )
  VALUES (
    v_intent.id,
    v_attempt.id,
    'attempt',
    'created',
    'created',
    'provider_attempt_prepared',
    p_idempotency_key || ':attempt_prepared',
    jsonb_build_object(
      'provider', p_provider,
      'providerIdempotencyKey', p_provider_idempotency_key,
      'providerRequestFingerprint', p_provider_request_fingerprint,
      'providerFlow', p_provider_flow
    )
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'paymentAttempt', jsonb_build_object(
      'id', v_attempt.id,
      'paymentIntentId', v_intent.id,
      'status', v_attempt.status,
      'provider', v_attempt.provider,
      'providerAttemptId', v_attempt.provider_attempt_id,
      'providerSessionId', v_attempt.provider_session_id,
      'nextActionKind', v_attempt.next_action_kind,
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

CREATE OR REPLACE FUNCTION public.commerce_payment_control_record_attempt(p_idempotency_key text, p_payment_intent_id uuid, p_provider text, p_provider_attempt_id text, p_provider_session_id text, p_attempt_status text, p_next_action_kind text, p_request_payload jsonb, p_response_payload jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.record';
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_intent public.commerce_payment_intents%ROWTYPE;
  v_attempt public.commerce_payment_attempts%ROWTYPE;
  v_intent_status text;
  v_payment_status text;
  v_provider_call boolean;
  v_keep_state boolean := false;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_payment_intent_id IS NULL
    OR p_provider IS NULL OR btrim(p_provider) = ''
    OR p_attempt_status NOT IN ('blocked_preflight', 'sent_to_provider', 'requires_action', 'processing')
  THEN
    RAISE EXCEPTION 'payment_control_attempt_invalid_input' USING ERRCODE = '22023';
  END IF;
  IF p_next_action_kind IS NOT NULL
    AND p_next_action_kind NOT IN ('redirect', '3ds_challenge', 'qr_code', 'blik_code_prompt', 'sca_required')
  THEN
    RAISE EXCEPTION 'payment_control_attempt_invalid_next_action' USING ERRCODE = '22023';
  END IF;
  IF p_attempt_status = 'blocked_preflight'
    AND (p_provider_attempt_id IS NOT NULL OR p_provider_session_id IS NOT NULL OR p_next_action_kind IS NOT NULL)
  THEN
    RAISE EXCEPTION 'payment_control_attempt_preflight_provider_facts' USING ERRCODE = '22023';
  END IF;

  v_provider_call := COALESCE((COALESCE(p_response_payload, '{}'::jsonb)->>'providerCall')::boolean, true);
  IF p_attempt_status = 'blocked_preflight' AND v_provider_call IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'payment_control_attempt_preflight_provider_call' USING ERRCODE = '22023';
  END IF;

  v_request_fingerprint := md5(
    p_payment_intent_id::text || '|' ||
    p_provider || '|' ||
    COALESCE(p_provider_attempt_id, '') || '|' ||
    COALESCE(p_provider_session_id, '') || '|' ||
    p_attempt_status || '|' ||
    COALESCE(p_next_action_kind, '') || '|' ||
    COALESCE(p_request_payload, '{}'::jsonb)::text || '|' ||
    COALESCE(p_response_payload, '{}'::jsonb)::text
  );

  SELECT *
    INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed'
      AND v_existing.request_fingerprint = v_request_fingerprint
      AND v_existing.response_payload IS NOT NULL
    THEN
      RETURN jsonb_set(v_existing.response_payload, '{paymentAttempt,replayed}', 'true'::jsonb, false);
    END IF;

    RAISE EXCEPTION 'payment_control_attempt_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT *
    INTO v_intent
    FROM public.commerce_payment_intents
   WHERE id = p_payment_intent_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_intent.status IN ('succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed') THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

  -- Keep the legacy preflight-only ladder, but never let a payer
  -- import displace an automatic provider attempt under the intent lock.
  IF v_intent.target_kind='subscription_cycle' AND EXISTS (
    SELECT FROM public.subscription_cycles c
    JOIN public.subscriptions s ON s.id=c.subscription_id
    WHERE c.id=v_intent.subscription_cycle_id AND s.status='active'
  ) THEN
    v_keep_state := EXISTS (SELECT FROM public.commerce_payment_attempts a
      WHERE a.payment_intent_id=v_intent.id AND a.request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge'))
      OR EXISTS (SELECT FROM public.commerce_payment_state_transitions t WHERE t.payment_intent_id=v_intent.id
        AND t.reason='provider_attempt_prepared' AND t.payload->>'providerFlow' IN ('off_session_payment','recurring_charge'));
    IF p_attempt_status<>'blocked_preflight' THEN
      IF (p_request_payload->>'providerFlow' IN ('off_session_payment','recurring_charge')) IS NOT TRUE
        AND (v_keep_state OR ((p_request_payload ? 'providerFlow' OR p_next_action_kind IS NOT NULL
          OR p_attempt_status='requires_action') AND EXISTS (SELECT FROM public.subscription_cycles c
          WHERE c.id=v_intent.subscription_cycle_id AND c.retry_attempt>0))) THEN
        RAISE EXCEPTION 'payment_control_recovery_authority_invalid' USING ERRCODE='55000';
      END IF;
      v_keep_state := false;
    END IF;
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
    jsonb_build_object('boundary', 'commerce_payment_control_record_attempt')
  );

  INSERT INTO public.commerce_payment_attempts (
    payment_intent_id,
    payment_id,
    provider,
    provider_attempt_id,
    provider_session_id,
    idempotency_key,
    status,
    amount_cents,
    currency,
    next_action_kind,
    request_payload,
    response_payload
  )
  VALUES (
    v_intent.id,
    v_intent.payment_id,
    p_provider,
    p_provider_attempt_id,
    p_provider_session_id,
    p_idempotency_key,
    p_attempt_status,
    v_intent.amount_cents,
    v_intent.currency,
    p_next_action_kind,
    COALESCE(p_request_payload, '{}'::jsonb),
    COALESCE(p_response_payload, '{}'::jsonb)
  )
  RETURNING * INTO v_attempt;

  v_intent_status := CASE WHEN p_attempt_status = 'requires_action' THEN 'requires_action' ELSE 'processing' END;
  v_payment_status := CASE WHEN p_attempt_status = 'requires_action' THEN 'requires_action' ELSE 'pending' END;

  UPDATE public.commerce_payment_intents
     SET active_attempt_id = v_attempt.id,
         status = v_intent_status,
         updated_at = now()
   WHERE id = v_intent.id AND NOT v_keep_state;

  UPDATE public.commerce_payments
     SET status = v_payment_status,
         provider = p_provider,
         provider_payment_id = COALESCE(p_provider_attempt_id, provider_payment_id),
         metadata = metadata || jsonb_build_object(
           'paymentIntentId', v_intent.id,
           'paymentAttemptId', v_attempt.id,
           'source', 'payment.control.v0'
         ),
         updated_at = now()
   WHERE id = v_intent.payment_id AND NOT v_keep_state;

  INSERT INTO public.outbox_events (
    aggregate_type,
    aggregate_id,
    event_type,
    idempotency_key,
    payload,
    metadata
  )
  VALUES (
    'commerce_payment_intent',
    v_intent.id,
    'commerce.payment_attempt.requested',
    p_idempotency_key,
    jsonb_build_object(
      'paymentIntentId', v_intent.id,
      'paymentAttemptId', v_attempt.id,
      'provider', p_provider,
      'attemptStatus', p_attempt_status,
      'providerCall', v_provider_call,
      'amountCents', v_intent.amount_cents,
      'currency', v_intent.currency
    ),
    jsonb_build_object('boundary', 'commerce_payment_control_record_attempt')
  );

  INSERT INTO public.commerce_payment_state_transitions (
    payment_intent_id,
    payment_attempt_id,
    transition_kind,
    from_status,
    to_status,
    reason,
    idempotency_key,
    payload
  )
  VALUES (
    v_intent.id,
    v_attempt.id,
    'attempt',
    'created',
    p_attempt_status,
    CASE WHEN p_attempt_status = 'blocked_preflight' THEN 'provider_preflight_blocked' ELSE 'provider_attempt_recorded' END,
    p_idempotency_key || ':attempt_recorded',
    jsonb_build_object('provider', p_provider, 'providerAttemptId', p_provider_attempt_id, 'providerCall', v_provider_call)
  );

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'paymentAttempt', jsonb_build_object(
      'id', v_attempt.id,
      'paymentIntentId', v_intent.id,
      'status', p_attempt_status,
      'provider', p_provider,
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

CREATE OR REPLACE FUNCTION public.commerce_payment_control_apply_result(p_idempotency_key text, p_payment_intent_id uuid, p_payment_event_id uuid, p_result_status text, p_occurred_at timestamp with time zone, p_failure_reason text, p_failure_class text DEFAULT NULL::text, p_failure_class_decided_by text DEFAULT NULL::text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_hint record;
  v_hint_found boolean := false;
  v_locked_intent record;
BEGIN
  SELECT payment_intent.subscription_id, payment_intent.order_id
    INTO v_hint
    FROM public.commerce_payment_intents payment_intent
   WHERE payment_intent.id = p_payment_intent_id;
  v_hint_found := FOUND;

  IF v_hint_found AND v_hint.subscription_id IS NOT NULL THEN
    PERFORM 1
      FROM public.subscriptions subscription
     WHERE subscription.id = v_hint.subscription_id
     FOR UPDATE;
  END IF;

  IF v_hint_found AND v_hint.order_id IS NOT NULL THEN
    PERFORM 1
      FROM public.commerce_orders checkout_order
     WHERE checkout_order.id = v_hint.order_id
     FOR UPDATE;
  END IF;

  IF v_hint_found THEN
    SELECT payment_intent.subscription_id, payment_intent.order_id
      INTO v_locked_intent
      FROM public.commerce_payment_intents payment_intent
     WHERE payment_intent.id = p_payment_intent_id
     FOR UPDATE;

    IF NOT FOUND
      OR v_locked_intent.subscription_id IS DISTINCT FROM v_hint.subscription_id
      OR v_locked_intent.order_id IS DISTINCT FROM v_hint.order_id
    THEN
      RAISE EXCEPTION 'payment_control_result_aggregate_changed'
        USING ERRCODE = '55000';
    END IF;
  END IF;

  -- The managed worker pairs :record-attempt and :apply-result. Check
  -- ownership under the same intent lock as application. Completed keys
  -- still go through the sealed fingerprint and replay checks.
  IF p_payment_event_id IS NULL AND p_result_status='failed'
    AND right(p_idempotency_key, length(':apply-result'))=':apply-result'
    AND EXISTS (
      SELECT FROM public.commerce_payment_attempts a
      JOIN public.commerce_payment_intents i ON i.id=a.payment_intent_id
      WHERE i.id=p_payment_intent_id AND i.target_kind='subscription_cycle'
        AND a.idempotency_key=left(p_idempotency_key,-length(':apply-result')) || ':record-attempt'
        AND a.request_payload->>'providerFlow'='renewal_preflight'
        AND i.active_attempt_id IS DISTINCT FROM a.id
        -- A second worker may have completed the real provider call
        -- for this generation. Its failure uses the same apply key.
        AND NOT EXISTS (
          SELECT FROM public.commerce_payment_attempts live
          JOIN public.commerce_payment_state_transitions t
            ON t.payment_attempt_id=live.id AND t.payment_intent_id=i.id
          WHERE live.id=i.active_attempt_id AND live.payment_intent_id=i.id
            AND live.idempotency_key=left(p_idempotency_key,-length(':apply-result')) || ':prepare-attempt'
            AND t.reason='provider_attempt_finalized' AND t.to_status=live.status
            AND t.idempotency_key=left(p_idempotency_key,-length(':apply-result')) || ':finalize-attempt:attempt_finalized'
            AND NULLIF(a.response_payload->>'reason','') <> p_failure_reason
            -- The worker handles a synchronous decline before checking for SCA.
            AND ((live.status IN ('processing','sent_to_provider','requires_action')
              AND p_failure_reason IN ('provider_declined','blik_recurring_unsupported_bank'))
              OR (live.status='requires_action' AND p_failure_reason='off_session_sca_required'))
        )
    ) AND NOT EXISTS (
      SELECT FROM public.commerce_idempotency_keys
      WHERE scope='commerce.payment_result.apply' AND idempotency_key=p_idempotency_key
        AND status='completed' AND response_payload IS NOT NULL
    ) THEN
    RAISE EXCEPTION 'payment_control_preflight_attempt_changed' USING ERRCODE='55000';
  END IF;

  RETURN public.commerce_payment_apply_result_sealed_v1(
    p_idempotency_key,
    p_payment_intent_id,
    p_payment_event_id,
    p_result_status,
    p_occurred_at,
    p_failure_reason,
    p_failure_class,
    p_failure_class_decided_by
  );
END;
$$;
