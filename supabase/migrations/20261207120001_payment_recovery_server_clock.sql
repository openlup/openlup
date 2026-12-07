-- Enforce the PostgreSQL server transaction clock (`now()`) in payment recovery
-- redemption RPCs so client-supplied `p_requested_at` cannot bypass token or
-- payment-method expiry checks, manipulate `next_cycle_at`, or forge audit
-- timestamps (`used_at`, `occurred_at`). Keep `p_requested_at` in
-- `v_request_fingerprint` so idempotent HTTP retries with the same request body
-- continue to match.

CREATE OR REPLACE FUNCTION public.subscription_record_payment_recovery_before_expired_resume(p_idempotency_key text, p_recovery_token text, p_payment_method_ref text, p_payment_method_kind text, p_requested_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scope constant text := 'subscription.payment_recovery.request';
  v_now constant timestamptz := now();
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_token_hint record;
  v_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_subscription_status text;
  v_retry_attempt integer;
  v_next_action text;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_recovery_token IS NULL OR btrim(p_recovery_token) = ''
    OR p_payment_method_ref IS NULL OR btrim(p_payment_method_ref) = ''
    OR p_payment_method_kind IS NULL OR btrim(p_payment_method_kind) = ''
    OR p_requested_at IS NULL
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_invalid_input' USING ERRCODE = '22023';
  END IF;

  v_request_fingerprint := md5(
    md5(p_recovery_token) || '|' || p_payment_method_ref || '|' ||
    p_payment_method_kind || '|' || p_requested_at::text
  );

  -- Exact replay is read-only and cannot schedule or mutate a cancelled journey.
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
      RETURN jsonb_set(v_existing.response_payload, '{subscriptionPaymentRecovery,replayed}', 'true'::jsonb, false);
    END IF;
    RAISE EXCEPTION 'subscription_payment_recovery_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT token.id, token.subscription_id
    INTO v_token_hint
    FROM public.subscription_payment_recovery_tokens token
   WHERE token.token_hash = encode(sha256(convert_to(p_recovery_token, 'UTF8')), 'hex');
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_payment_recovery_token_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT subscription.status
    INTO v_subscription_status
    FROM public.subscriptions subscription
   WHERE subscription.id = v_token_hint.subscription_id
   FOR UPDATE;

  SELECT *
    INTO v_token
    FROM public.subscription_payment_recovery_tokens token
   WHERE token.id = v_token_hint.id
   FOR UPDATE;
  IF NOT FOUND
    OR v_token.used_at IS NOT NULL
    OR v_token.revoked_at IS NOT NULL
    OR v_token.expires_at <= v_now
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_token_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_case
    FROM public.subscription_dunning_cases dunning_case
   WHERE dunning_case.id = v_token.case_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_payment_recovery_case_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_case.subscription_id IS DISTINCT FROM v_token.subscription_id
    OR v_subscription_status = 'cancelled'
    OR (v_token.purpose = 'repair_payment' AND v_case.status <> 'open')
    OR (v_token.purpose = 'resume_subscription' AND v_case.status <> 'expired')
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_case_state_mismatch' USING ERRCODE = '22023';
  END IF;

  -- Expired-dunning resume requires fresh pricing, ATP, template and order
  -- snapshots through subscription_resume_from_dunning_with_cycle_order. This
  -- generic payment-method redeem boundary has none of them and its historical
  -- resume_requested outbox command has no runtime handler. Fail closed instead
  -- of consuming the token and emitting a false subscription.resumed event.
  IF v_token.purpose = 'resume_subscription' THEN
    RAISE EXCEPTION 'subscription_payment_recovery_resume_not_available'
      USING ERRCODE = '55000';
  END IF;

  INSERT INTO public.commerce_idempotency_keys (
    scope, idempotency_key, request_fingerprint, status, metadata
  )
  VALUES (
    v_scope, p_idempotency_key, v_request_fingerprint, 'in_progress',
    jsonb_build_object('boundary', 'subscription_record_payment_recovery_request')
  );

  UPDATE public.subscriptions
     SET payment_method_ref = p_payment_method_ref,
         payment_method_kind = p_payment_method_kind,
         updated_at = v_now
   WHERE id = v_case.subscription_id;

  SELECT retry_attempt INTO v_retry_attempt FROM public.subscription_cycles
   WHERE id = v_case.cycle_id AND subscription_id = v_case.subscription_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_payment_recovery_case_state_mismatch' USING ERRCODE = '22023';
  END IF;

  UPDATE public.subscription_payment_recovery_tokens
     SET used_at = v_now,
         metadata = metadata || jsonb_build_object('authorizedRetryAttempt', v_retry_attempt,
           'authorizedMethodRef', btrim(p_payment_method_ref)),
         updated_at = v_now
   WHERE id = v_token.id;

  v_next_action := 'retry_existing_cycle';

  INSERT INTO public.outbox_events (
    aggregate_type, aggregate_id, event_type, idempotency_key, payload, metadata
  )
  VALUES (
    'subscription', v_case.subscription_id, 'commerce.subscription_payment.retry_requested', p_idempotency_key,
    jsonb_build_object(
      'caseId', v_case.id,
      'subscriptionId', v_case.subscription_id,
      'cycleId', v_case.cycle_id,
      'orderId', v_case.order_id,
      'paymentIntentId', v_case.payment_intent_id,
      'paymentMethodKind', p_payment_method_kind,
      'nextAction', v_next_action,
      'source', 'subscription.recovery.hidden.v0'
    ),
    jsonb_build_object('boundary', 'subscription_record_payment_recovery_request')
  )
  ON CONFLICT (event_type, idempotency_key) DO NOTHING;

  -- A repair is not a recovered payment. The retry event is emitted only by
  -- subscription_try_schedule_recovery_retry after both redeem and the canonical
  -- method-ref webhook are durable. Actual recovery remains owned by apply_result.
  PERFORM public.subscription_try_schedule_recovery_retry(
    v_case.id, p_payment_method_ref, v_now
  );

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'subscriptionPaymentRecovery', jsonb_build_object(
      'caseId', v_case.id,
      'subscriptionId', v_case.subscription_id,
      'cycleId', v_case.cycle_id,
      'orderId', v_case.order_id,
      'purpose', v_token.purpose,
      'nextAction', v_next_action,
      'replayed', false
    )
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('caseId', v_case.id, 'nextAction', v_next_action)
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_record_payment_recovery_request(p_idempotency_key text, p_recovery_token text, p_payment_method_ref text, p_payment_method_kind text, p_requested_at timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scope constant text := 'subscription.payment_recovery.request';
  v_now constant timestamptz := now();
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_token_id uuid;
  v_token_purpose text;
  v_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_recovery_token IS NULL OR btrim(p_recovery_token) = ''
    OR p_payment_method_ref IS NULL OR btrim(p_payment_method_ref) = ''
    OR p_payment_method_kind IS NULL OR btrim(p_payment_method_kind) = ''
    OR p_requested_at IS NULL
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT token.id, token.purpose
    INTO v_token_id, v_token_purpose
    FROM public.subscription_payment_recovery_tokens token
   WHERE token.token_hash = encode(sha256(convert_to(p_recovery_token, 'UTF8')), 'hex');

  IF NOT FOUND OR v_token_purpose <> 'resume_subscription' THEN
    RETURN public.subscription_record_payment_recovery_before_expired_resume(
      p_idempotency_key, p_recovery_token, p_payment_method_ref, p_payment_method_kind, p_requested_at
    );
  END IF;

  -- The delegate's fingerprint formula and ledger scope, so one key is single
  -- use across both branches and a replay answers from the same row. Keep
  -- p_requested_at in the fingerprint for retry parity while using v_now for
  -- all expiry, chargeability, scheduling, and audit decisions.
  v_request_fingerprint := md5(
    md5(p_recovery_token) || '|' || p_payment_method_ref || '|' ||
    p_payment_method_kind || '|' || p_requested_at::text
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
      RETURN jsonb_set(v_existing.response_payload, '{subscriptionPaymentRecovery,replayed}', 'true'::jsonb, false);
    END IF;
    RAISE EXCEPTION 'subscription_payment_recovery_idempotency_conflict' USING ERRCODE = '23505';
  END IF;

  SELECT *
    INTO v_token
    FROM public.subscription_payment_recovery_tokens token
   WHERE token.id = v_token_id
   FOR UPDATE;
  IF v_token.used_at IS NOT NULL
    OR v_token.revoked_at IS NOT NULL
    OR v_token.expires_at <= v_now
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_token_invalid' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_case
    FROM public.subscription_dunning_cases dunning_case
   WHERE dunning_case.id = v_token.case_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_payment_recovery_case_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_case.subscription_id IS DISTINCT FROM v_token.subscription_id
    OR v_case.status <> 'expired'
  THEN
    RAISE EXCEPTION 'subscription_payment_recovery_case_state_mismatch' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.commerce_idempotency_keys (
    scope, idempotency_key, request_fingerprint, status, metadata
  )
  VALUES (
    v_scope, p_idempotency_key, v_request_fingerprint, 'in_progress',
    jsonb_build_object('boundary', 'subscription_record_payment_recovery_request.expired_resume')
  );

  UPDATE public.subscription_payment_recovery_tokens
     SET used_at = v_now,
         updated_at = v_now
   WHERE id = v_token.id;

  -- Raises rather than resumes when the redeemed method cannot be charged
  -- unattended; the whole redeem, token consumption included, rolls back.
  PERFORM public.subscription_resume_after_expired_dunning(
    p_idempotency_key || ':expired_resume',
    v_case.subscription_id,
    p_payment_method_ref,
    p_payment_method_kind,
    v_now,
    'subscription.recovery.hidden.v0'
  );

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'subscriptionPaymentRecovery', jsonb_build_object(
      'caseId', v_case.id,
      'subscriptionId', v_case.subscription_id,
      'cycleId', v_case.cycle_id,
      'orderId', v_case.order_id,
      'purpose', v_token.purpose,
      'nextAction', 'resume_subscription',
      'replayed', false
    )
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('caseId', v_case.id, 'nextAction', 'resume_subscription')
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;
