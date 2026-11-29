CREATE OR REPLACE FUNCTION public.payment_provider_attempt_record(
  p_idempotency_key text,
  p_settlement_intent_id uuid,
  p_provider text,
  p_provider_attempt_id text,
  p_provider_session_id text,
  p_attempt_status text,
  p_next_action_kind text,
  p_request_payload jsonb,
  p_response_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_attempt.record';
  v_request_fingerprint text;
  v_existing public.payment_provider_receipts%ROWTYPE;
  v_intent record;
  v_attempt public.payment_provider_attempts%ROWTYPE;
  v_intent_status text;
  v_payment_status text;
  v_provider_call boolean;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR length(p_idempotency_key) < 8
    OR p_settlement_intent_id IS NULL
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
    p_settlement_intent_id::text || '|' ||
    p_provider || '|' ||
    COALESCE(p_provider_attempt_id, '') || '|' ||
    COALESCE(p_provider_session_id, '') || '|' ||
    p_attempt_status || '|' ||
    COALESCE(p_next_action_kind, '') || '|' ||
    COALESCE(p_request_payload, '{}'::jsonb)::text || '|' ||
    COALESCE(p_response_payload, '{}'::jsonb)::text
  );

  PERFORM public.payment_provider_lock_aggregate(p_settlement_intent_id);

  SELECT *
    INTO v_existing
    FROM public.payment_provider_receipts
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

  SELECT ps.*,i.amount_minor,i.currency_code AS currency,i.order_id
    INTO v_intent FROM public.payment_provider_states ps
    JOIN public.commerce_settlement_intents i ON i.id=ps.id
    WHERE ps.id=p_settlement_intent_id FOR UPDATE OF ps;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_intent.status IN ('succeeded', 'cancelled', 'refunded', 'partially_refunded', 'disputed') THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.commerce_settlement_intents i
     WHERE i.id = p_settlement_intent_id
       AND (i.status = 'cancelled' OR (i.status <> 'settled'
         AND v_intent.target_kind = 'subscription_cycle'
         AND EXISTS (
           SELECT 1 FROM public.subscriptions s
            WHERE s.id = v_intent.subscription_id AND s.status = 'cancelled'
         )))
  ) THEN
    RAISE EXCEPTION 'payment_control_attempt_intent_not_retryable' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.payment_provider_receipts (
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
    jsonb_build_object('boundary', 'payment_provider_attempt_record')
  );

  INSERT INTO public.payment_provider_attempts (
    settlement_intent_id,
    payment_id,
    provider,
    provider_attempt_id,
    provider_session_id,
    idempotency_key,
    status,
    amount_minor,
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
    v_intent.amount_minor,
    v_intent.currency,
    p_next_action_kind,
    COALESCE(p_request_payload, '{}'::jsonb),
    COALESCE(p_response_payload, '{}'::jsonb)
  )
  RETURNING * INTO v_attempt;

  v_intent_status := CASE WHEN p_attempt_status = 'requires_action' THEN 'requires_action' ELSE 'processing' END;
  v_payment_status := CASE WHEN p_attempt_status = 'requires_action' THEN 'requires_action' ELSE 'pending' END;

  UPDATE public.payment_provider_states
     SET active_attempt_id = v_attempt.id,
         status = v_intent_status,
         updated_at = now()
   WHERE id = v_intent.id;

  UPDATE public.payment_provider_states
     SET payment_status = v_payment_status,
         provider = p_provider,
         provider_payment_id = COALESCE(p_provider_attempt_id, provider_payment_id),
         metadata = metadata || jsonb_build_object(
           'paymentIntentId', v_intent.id,
           'paymentAttemptId', v_attempt.id,
           'source', 'payment.control.v0'
         ),
         updated_at = now()
   WHERE payment_id = v_intent.payment_id;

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
      'amountCents', v_intent.amount_minor,
      'currency', v_intent.currency
    ),
    jsonb_build_object('boundary', 'payment_provider_attempt_record')
  );

  INSERT INTO public.payment_provider_transitions (
    settlement_intent_id,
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

  UPDATE public.payment_provider_receipts
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('paymentIntentId', v_intent.id, 'paymentAttemptId', v_attempt.id)
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$$;
