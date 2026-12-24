-- A buyer who never signed in keeps the stage 'lead', also with an active
-- subscription. An operator can now send this buyer a payment link too, but only
-- for the buyer's own open case, active subscription and unpaid renewal order.
-- Everything else of the function, its rights and its ACL stay as they were.
CREATE OR REPLACE FUNCTION public.customer_support_issue_recovery(
  p_operator_id uuid,
  p_client_id uuid,
  p_case_id uuid,
  p_idempotency_key text,
  p_command_fingerprint text,
  p_token_hash text,
  p_expires_at timestamptz,
  p_recovery_url_path text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_existing public.customer_recovery_commands%ROWTYPE;
  v_client public.clients%ROWTYPE;
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_issue_result jsonb;
  v_notice_attempt integer;
  v_notice_id uuid;
  v_audit_id uuid := gen_random_uuid();
  v_recorded_at timestamptz := clock_timestamp();
  v_response jsonb;
  v_refusal_code text;
BEGIN
  PERFORM public.communications_require_active_operator(p_operator_id);
  IF EXISTS (SELECT 1 FROM public.platform_control_operators WHERE principal_id = p_operator_id) THEN
    RAISE EXCEPTION 'customer_support_command_requires_human' USING ERRCODE = '42501';
  END IF;
  IF p_client_id IS NULL OR p_case_id IS NULL
    OR char_length(btrim(COALESCE(p_idempotency_key, ''))) NOT BETWEEN 8 AND 200
    OR COALESCE(p_command_fingerprint, '') !~ '^[0-9a-f]{64}$'
    OR COALESCE(p_token_hash, '') !~ '^[0-9a-f]{64}$'
    OR p_expires_at IS NULL OR p_expires_at <= now()
    OR p_recovery_url_path IS NULL OR p_recovery_url_path !~ '^/[^[:cntrl:]]+$'
  THEN
    RAISE EXCEPTION 'customer_support_recovery_command_invalid' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('customer-support-recovery:' || p_idempotency_key, 0)
  );
  SELECT * INTO v_existing
  FROM public.customer_recovery_commands AS command_row
  WHERE command_row.idempotency_key = p_idempotency_key
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.command_fingerprint <> p_command_fingerprint
      OR v_existing.operator_id <> p_operator_id
      OR v_existing.client_id <> p_client_id
      OR v_existing.case_id <> p_case_id
    THEN
      RAISE EXCEPTION 'customer_support_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    IF v_existing.response->>'outcome' = 'refused' THEN
      RETURN v_existing.response;
    END IF;
    RETURN jsonb_set(v_existing.response, '{outcome}', '"replayed"'::jsonb, true);
  END IF;

  SELECT * INTO v_client FROM public.clients AS client_row
  WHERE client_row.id = p_client_id;
  IF NOT FOUND THEN
    v_refusal_code := 'subject_not_found';
  ELSIF v_client.lifecycle_stage <> 'customer' AND NOT (v_client.lifecycle_stage = 'lead' AND EXISTS (
    SELECT FROM public.subscription_dunning_cases AS own_case
    JOIN public.subscriptions AS own_subscription ON own_subscription.id = own_case.subscription_id
      AND own_subscription.client_id = own_case.client_id AND own_subscription.status = 'active'
    JOIN public.subscription_cycles AS own_cycle ON own_cycle.id = own_case.cycle_id
      AND own_cycle.subscription_id = own_subscription.id
    JOIN public.commerce_orders AS own_order ON own_order.subscription_cycle_id = own_cycle.id
      AND own_order.client_id = own_case.client_id AND own_order.status = 'pending_payment'
    WHERE own_case.id = p_case_id AND own_case.client_id = p_client_id AND own_case.status = 'open'
  )) THEN
    v_refusal_code := 'lifecycle_not_eligible';
  END IF;

  IF v_refusal_code IS NULL THEN
    SELECT * INTO v_case FROM public.subscription_dunning_cases AS case_row
    WHERE case_row.id = p_case_id
    FOR UPDATE;
    IF NOT FOUND OR v_case.client_id <> p_client_id THEN
      v_refusal_code := 'case_not_found';
    ELSIF v_case.status <> 'open' THEN
      v_refusal_code := 'case_not_open';
    END IF;
  END IF;

  IF v_refusal_code IS NULL THEN
    SELECT * INTO v_order FROM public.commerce_orders AS order_row
    WHERE order_row.subscription_cycle_id = v_case.cycle_id
      AND order_row.client_id = p_client_id
      AND order_row.status = 'pending_payment'
    ORDER BY order_row.created_at DESC, order_row.id DESC
    LIMIT 1
    FOR UPDATE;
    IF NOT FOUND THEN
      v_refusal_code := 'recoverable_order_unavailable';
    END IF;
  END IF;

  IF v_refusal_code IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.subscription_dunning_notifications AS notice_row
    WHERE notice_row.case_id = p_case_id
      AND notice_row.recipient_kind = 'customer'
      AND notice_row.notification_kind = 'payment_failed'
  ) THEN
    v_refusal_code := 'dunning_authority_unavailable';
  END IF;

  IF v_refusal_code IS NOT NULL THEN
    INSERT INTO public.customer_support_audit_events (
      id, operator_id, client_id, case_id, event_type, outcome, command_key, occurred_at
    ) VALUES (
      v_audit_id, p_operator_id, p_client_id, p_case_id,
      'issue_recovery', 'refused', p_idempotency_key, v_recorded_at
    );
    v_response := jsonb_build_object(
      'outcome', 'refused', 'refusalCode', v_refusal_code, 'auditEventId', v_audit_id
    );
    INSERT INTO public.customer_recovery_commands (
      idempotency_key, command_fingerprint, operator_id, client_id, case_id,
      response, created_at
    ) VALUES (
      p_idempotency_key, p_command_fingerprint, p_operator_id, p_client_id, p_case_id,
      v_response, v_recorded_at
    );
    RETURN v_response;
  END IF;

  v_issue_result := public.dunning_lifecycle_issue_recovery_token(
    p_case_id, p_token_hash, p_expires_at
  );
  IF COALESCE((v_issue_result->>'issued')::boolean, false) IS NOT TRUE THEN
    INSERT INTO public.customer_support_audit_events (
      id, operator_id, client_id, case_id, event_type, outcome, command_key, occurred_at
    ) VALUES (
      v_audit_id, p_operator_id, p_client_id, p_case_id,
      'issue_recovery', 'refused', p_idempotency_key, v_recorded_at
    );
    v_response := jsonb_build_object(
      'outcome', 'refused', 'refusalCode', 'recoverable_order_unavailable',
      'auditEventId', v_audit_id
    );
    INSERT INTO public.customer_recovery_commands (
      idempotency_key, command_fingerprint, operator_id, client_id, case_id,
      response, created_at
    ) VALUES (
      p_idempotency_key, p_command_fingerprint, p_operator_id, p_client_id, p_case_id,
      v_response, v_recorded_at
    );
    RETURN v_response;
  END IF;

  -- D15 predates this command fence and reports issued even when its token-hash
  -- conflict branch inserts nothing. Verify the same active capability exists
  -- for the locked order; failure aborts the transaction and restores any token
  -- D15 revoked, so no notice can carry an unusable link.
  IF NOT EXISTS (
    SELECT 1 FROM public.commerce_checkout_recovery_tokens AS recovery_token
    WHERE recovery_token.order_id = v_order.id
      AND recovery_token.client_id = p_client_id
      AND recovery_token.token_hash = p_token_hash
      AND recovery_token.revoked_at IS NULL
      AND recovery_token.expires_at = p_expires_at
  ) THEN
    RAISE EXCEPTION 'customer_support_recovery_token_not_persisted' USING ERRCODE = '55000';
  END IF;

  SELECT COALESCE(max(notice_row.retry_attempt), 0) + 1 INTO v_notice_attempt
  FROM public.subscription_dunning_notifications AS notice_row
  WHERE notice_row.case_id = p_case_id
    AND notice_row.notification_kind = 'payment_recovery';
  v_notice_id := public.dunning_lifecycle_queue_notice(
    p_case_id, 'payment_recovery', 'payment_recovery', v_notice_attempt,
    p_recovery_url_path
  );

  INSERT INTO public.customer_support_audit_events (
    id, operator_id, client_id, case_id, event_type, outcome, command_key, occurred_at
  ) VALUES (
    v_audit_id, p_operator_id, p_client_id, p_case_id,
    'issue_recovery', 'issued', p_idempotency_key, v_recorded_at
  );

  v_response := jsonb_build_object(
    'outcome', 'issued',
    'deliveryStatus', 'queued',
    'auditEventId', v_audit_id
  );
  INSERT INTO public.customer_recovery_commands (
    idempotency_key, command_fingerprint, operator_id, client_id, case_id,
    response, created_at
  ) VALUES (
    p_idempotency_key, p_command_fingerprint, p_operator_id, p_client_id, p_case_id,
    v_response, v_recorded_at
  );

  RETURN v_response;
END;
$$;
