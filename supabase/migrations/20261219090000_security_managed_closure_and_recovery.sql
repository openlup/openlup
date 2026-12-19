-- Security remediation S01-PR1:
--   [HIGH-02] Verify payment method chargeability / ownership on payment recovery redeem.
--   [HIGH-06] Remove photo_urls overwrite and enforce one-time rating validation in submit_feedback_by_hash.
--   [HIGH-07] Restrict public_record_signup_attempt to service_role and serialize/short-circuit quotas.
--   [HIGH-04] Canonicalize customer email for promotion code per-customer limits and quote checks.
--   [MED-06]  Append pg_temp to SECURITY DEFINER search_path where missing (preserving tighter paths).
--   [MED-07]  Close direct authenticated INSERT and payload SELECT on customer_account_events + idempotency index.
--   [MED-08]  Revoke PUBLIC/openlup_mcp_reader over-grants on legacy feedback/catalog routines and token columns.
--   [MED-12]  Add service-role indexed auth.users lookup RPC (identity_find_auth_user_by_email).
--   [HARD-01] admin_users anon revoke and admin-role RLS on legacy tables.

SET LOCAL lock_timeout = '2s';

-- ============================================================================
-- [HIGH-02] Payment Recovery Redeem Verification
-- ============================================================================

CREATE OR REPLACE FUNCTION public.subscription_resume_after_expired_dunning(
  p_idempotency_key text,
  p_subscription_id uuid,
  p_payment_method_ref text,
  p_payment_method_kind text,
  p_requested_at timestamp with time zone,
  p_source text
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_subscription public.subscriptions%ROWTYPE;
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_verified_method_kind text;
  v_stale_cycle_id uuid;
  v_next_cycle_at timestamptz;
  v_event_id uuid;
BEGIN
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) < 8
    OR p_subscription_id IS NULL
    OR p_requested_at IS NULL
    OR p_source IS NULL OR btrim(p_source) = ''
  THEN
    RAISE EXCEPTION 'subscription_resume_after_expired_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_subscription
    FROM public.subscriptions
   WHERE id = p_subscription_id
   FOR UPDATE;
  IF NOT FOUND OR v_subscription.status <> 'paused' THEN
    RAISE EXCEPTION 'subscription_resume_after_expired_invalid_transition' USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_case
    FROM public.subscription_dunning_cases dunning_case
   WHERE dunning_case.subscription_id = p_subscription_id
   ORDER BY dunning_case.opened_at DESC, dunning_case.id DESC
   LIMIT 1
   FOR UPDATE;
  IF NOT FOUND OR v_case.status <> 'expired' THEN
    RAISE EXCEPTION 'subscription_resume_after_expired_case_not_expired' USING ERRCODE = '22023';
  END IF;

  IF p_payment_method_ref IS NOT NULL AND btrim(p_payment_method_ref) <> '' THEN
    SELECT method_ref.method_kind
      INTO v_verified_method_kind
      FROM public.commerce_payment_method_refs method_ref
     WHERE method_ref.client_id = v_subscription.client_id
       AND method_ref.subscription_id = p_subscription_id
       AND method_ref.provider_method_ref = btrim(p_payment_method_ref)
       AND method_ref.status = 'active'
       AND method_ref.active = true
       AND (
         method_ref.consent_snapshot ->> 'recurringModel' = 'O'
         OR (
           method_ref.consent_snapshot ->> 'recurringModel' IS NULL
           AND method_ref.method_kind = 'card'
         )
       )
       AND (method_ref.expires_at IS NULL OR method_ref.expires_at > p_requested_at)
     ORDER BY method_ref.updated_at DESC, method_ref.created_at DESC
     LIMIT 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'subscription_resume_after_expired_method_not_chargeable' USING ERRCODE = '22023';
    END IF;

    UPDATE public.subscriptions
       SET payment_method_ref = btrim(p_payment_method_ref),
           payment_method_kind = v_verified_method_kind,
           updated_at = p_requested_at
     WHERE id = p_subscription_id
     RETURNING * INTO v_subscription;
  ELSE
    IF NOT public.subscription_method_chargeable_unattended(p_subscription_id, p_requested_at) THEN
      RAISE EXCEPTION 'subscription_resume_after_expired_method_not_chargeable' USING ERRCODE = '22023';
    END IF;
  END IF;

  FOR v_stale_cycle_id IN
    SELECT cycle.id
      FROM public.subscription_cycles cycle
     WHERE cycle.subscription_id = p_subscription_id
       AND cycle.status IN ('payment_pending', 'retry_scheduled', 'payment_failed')
     ORDER BY cycle.cycle_number, cycle.id
  LOOP
    PERFORM public.subscription_terminalize_unpaid_cycle_artifacts(
      p_subscription_id,
      v_stale_cycle_id,
      p_requested_at,
      'subscription_resumed_after_expired_dunning'
    );
  END LOOP;

  UPDATE public.subscription_dunning_cases
     SET status = 'resumed_unpaid',
         next_retry_at = NULL,
         last_event_at = p_requested_at,
         updated_at = p_requested_at,
         metadata = metadata || jsonb_build_object(
           'closedReason', 'subscription_resumed_after_expired_dunning',
           'resumedAt', p_requested_at,
           'resumeSource', p_source
         )
   WHERE id = v_case.id
   RETURNING * INTO v_case;

  UPDATE public.subscription_payment_recovery_tokens token
     SET revoked_at = COALESCE(token.revoked_at, p_requested_at),
         updated_at = p_requested_at
   WHERE token.case_id = v_case.id
     AND token.used_at IS NULL
     AND token.revoked_at IS NULL;

  UPDATE public.subscription_dunning_notifications notification
     SET status = 'skipped',
         recovery_url_path = NULL,
         provider_error = COALESCE(notification.provider_error, 'subscription_resumed'),
         updated_at = p_requested_at
   WHERE notification.case_id = v_case.id
     AND notification.status = 'queued';

  v_next_cycle_at := p_requested_at + interval '2 days';

  UPDATE public.subscriptions
     SET status = 'active',
         next_cycle_at = v_next_cycle_at,
         updated_at = p_requested_at
   WHERE id = p_subscription_id
   RETURNING * INTO v_subscription;

  UPDATE public.subscription_pause_windows
     SET resumed_at = p_requested_at,
         updated_at = p_requested_at
   WHERE subscription_id = p_subscription_id
     AND resumed_at IS NULL;

  INSERT INTO public.subscription_events (
    subscription_id, cycle_id, event_type, idempotency_key, payload, occurred_at
  )
  VALUES (
    p_subscription_id,
    v_case.cycle_id,
    'subscription.customer_self_service.resume',
    p_idempotency_key,
    jsonb_build_object(
      'action', 'resume',
      'caseId', v_case.id,
      'skippedCycleId', v_case.cycle_id,
      'resumedAfterExpiredDunning', true,
      'nextCycleAt', v_next_cycle_at,
      'source', p_source
    ),
    p_requested_at
  )
  RETURNING id INTO v_event_id;

  RETURN jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'subscriptionResumeAfterExpiredDunning', jsonb_build_object(
      'caseId', v_case.id,
      'subscriptionId', p_subscription_id,
      'skippedCycleId', v_case.cycle_id,
      'orderId', v_case.order_id,
      'nextCycleAt', v_next_cycle_at,
      'eventId', v_event_id
    )
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_record_payment_recovery_before_expired_resume(
  p_idempotency_key text,
  p_recovery_token text,
  p_payment_method_ref text,
  p_payment_method_kind text,
  p_requested_at timestamp with time zone
) RETURNS jsonb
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
  v_subscription_client_id uuid;
  v_subscription_status text;
  v_existing_method public.commerce_payment_method_refs%ROWTYPE;
  v_verified_method_kind text;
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

  SELECT subscription.client_id, subscription.status
    INTO v_subscription_client_id, v_subscription_status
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

  IF v_token.purpose = 'resume_subscription' THEN
    RAISE EXCEPTION 'subscription_payment_recovery_resume_not_available'
      USING ERRCODE = '55000';
  END IF;

  -- Preserve the async SetupIntent webhook handshake when no durable row exists yet,
  -- but refuse cross-owner, revoked/inactive, expired, or non-unattended methods immediately.
  SELECT method_ref.*
    INTO v_existing_method
    FROM public.commerce_payment_method_refs method_ref
   WHERE method_ref.provider_method_ref = btrim(p_payment_method_ref)
   ORDER BY (method_ref.client_id = v_subscription_client_id AND method_ref.subscription_id = v_case.subscription_id) DESC,
            method_ref.updated_at DESC,
            method_ref.created_at DESC
   LIMIT 1;
  IF FOUND THEN
    IF v_existing_method.client_id IS DISTINCT FROM v_subscription_client_id
      OR v_existing_method.subscription_id IS DISTINCT FROM v_case.subscription_id
      OR v_existing_method.status <> 'active'
      OR v_existing_method.active IS NOT TRUE
      OR (v_existing_method.expires_at IS NOT NULL AND v_existing_method.expires_at <= v_now)
      OR NOT (
        v_existing_method.consent_snapshot ->> 'recurringModel' = 'O'
        OR (
          v_existing_method.consent_snapshot ->> 'recurringModel' IS NULL
          AND v_existing_method.method_kind = 'card'
        )
      )
    THEN
      RAISE EXCEPTION 'subscription_resume_after_expired_method_not_chargeable' USING ERRCODE = '22023';
    END IF;
    v_verified_method_kind := v_existing_method.method_kind;
  END IF;

  INSERT INTO public.commerce_idempotency_keys (
    scope, idempotency_key, request_fingerprint, status, metadata
  )
  VALUES (
    v_scope, p_idempotency_key, v_request_fingerprint, 'in_progress',
    jsonb_build_object('boundary', 'subscription_record_payment_recovery_request')
  );

  UPDATE public.subscriptions
     SET payment_method_ref = btrim(p_payment_method_ref),
         payment_method_kind = COALESCE(v_verified_method_kind, btrim(p_payment_method_kind)),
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
      'paymentMethodKind', COALESCE(v_verified_method_kind, btrim(p_payment_method_kind)),
      'nextAction', v_next_action,
      'source', 'subscription.recovery.hidden.v0'
    ),
    jsonb_build_object('boundary', 'subscription_record_payment_recovery_request')
  )
  ON CONFLICT (event_type, idempotency_key) DO NOTHING;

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

-- ============================================================================
-- [HIGH-06] submit_feedback_by_hash hardening
-- ============================================================================

CREATE OR REPLACE FUNCTION public.submit_feedback_by_hash(
  p_hash text,
  p_overall_rating integer DEFAULT NULL::integer,
  p_taste_rating integer DEFAULT NULL::integer,
  p_texture_rating integer DEFAULT NULL::integer,
  p_digestion_rating integer DEFAULT NULL::integer,
  p_would_recommend boolean DEFAULT NULL::boolean,
  p_favorite_flavor text DEFAULT NULL::text,
  p_open_feedback text DEFAULT NULL::text,
  p_photo_urls text[] DEFAULT NULL::text[]
) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $$
DECLARE
  v_feedback_id uuid;
  v_submitted_at timestamptz;
BEGIN
  IF (p_overall_rating IS NOT NULL AND (p_overall_rating < 1 OR p_overall_rating > 5))
    OR (p_taste_rating IS NOT NULL AND (p_taste_rating < 1 OR p_taste_rating > 5))
    OR (p_texture_rating IS NOT NULL AND (p_texture_rating < 1 OR p_texture_rating > 5))
    OR (p_digestion_rating IS NOT NULL AND (p_digestion_rating < 1 OR p_digestion_rating > 5))
  THEN
    RAISE EXCEPTION 'feedback_invalid_rating' USING ERRCODE = '22023';
  END IF;

  SELECT id, submitted_at
    INTO v_feedback_id, v_submitted_at
    FROM public.feedback
   WHERE hash = p_hash
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Feedback not found';
  END IF;

  IF v_submitted_at IS NOT NULL THEN
    RAISE EXCEPTION 'feedback_already_submitted' USING ERRCODE = '22023';
  END IF;

  UPDATE public.feedback
     SET overall_rating = COALESCE(p_overall_rating, overall_rating),
         taste_rating = COALESCE(p_taste_rating, taste_rating),
         texture_rating = COALESCE(p_texture_rating, texture_rating),
         digestion_rating = COALESCE(p_digestion_rating, digestion_rating),
         would_recommend = COALESCE(p_would_recommend, would_recommend),
         favorite_flavor = COALESCE(pg_catalog.left(p_favorite_flavor, 200), favorite_flavor),
         open_feedback = COALESCE(pg_catalog.left(p_open_feedback, 4000), open_feedback),
         submitted_at = COALESCE(submitted_at, now()),
         updated_at = now()
   WHERE id = v_feedback_id;

  RETURN 'success';
END;
$$;

-- ============================================================================
-- [HIGH-07] public_record_signup_attempt serialization + ACL closure
-- ============================================================================

CREATE OR REPLACE FUNCTION public.public_record_signup_attempt(
  p_endpoint text,
  p_ip_hash text,
  p_email_hash text,
  p_window_minutes integer DEFAULT 60,
  p_max_per_ip integer DEFAULT 5,
  p_max_per_email integer DEFAULT 3
) RETURNS TABLE(allowed boolean, reason text, attempts_by_ip integer, attempts_by_email integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $$
DECLARE
  v_window_minutes integer := GREATEST(LEAST(COALESCE(p_window_minutes, 60), 720), 1);
  v_max_per_ip integer := GREATEST(LEAST(COALESCE(p_max_per_ip, 5), 100), 1);
  v_max_per_email integer := GREATEST(LEAST(COALESCE(p_max_per_email, 3), 100), 1);
  v_since timestamptz := now() - make_interval(mins => v_window_minutes);
  v_ip_count integer := 0;
  v_email_count integer := 0;
BEGIN
  IF p_endpoint NOT IN ('waitlist', 'tester_signup') THEN
    RAISE EXCEPTION 'public_signup_attempt_invalid_endpoint'
      USING ERRCODE = '22023';
  END IF;

  IF p_ip_hash IS NULL OR length(p_ip_hash) = 0 THEN
    RAISE EXCEPTION 'public_signup_attempt_missing_ip_hash'
      USING ERRCODE = '22023';
  END IF;

  IF p_email_hash IS NULL OR length(p_email_hash) = 0 THEN
    RAISE EXCEPTION 'public_signup_attempt_missing_email_hash'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public-signup:ip:' || p_endpoint || ':' || p_ip_hash, 0)
  );
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('public-signup:email:' || p_endpoint || ':' || p_email_hash, 0)
  );

  SELECT count(*)::integer
    INTO v_ip_count
    FROM public.public_signup_attempts
   WHERE endpoint = p_endpoint
     AND ip_hash = p_ip_hash
     AND created_at >= v_since;

  IF v_ip_count >= v_max_per_ip THEN
    RETURN QUERY SELECT false, 'ip_quota'::text, v_ip_count, 0;
    RETURN;
  END IF;

  SELECT count(*)::integer
    INTO v_email_count
    FROM public.public_signup_attempts
   WHERE endpoint = p_endpoint
     AND email_hash = p_email_hash
     AND created_at >= v_since;

  IF v_email_count >= v_max_per_email THEN
    RETURN QUERY SELECT false, 'email_quota'::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  INSERT INTO public.public_signup_attempts (endpoint, ip_hash, email_hash)
  VALUES (p_endpoint, p_ip_hash, p_email_hash);

  RETURN QUERY SELECT true, NULL::text, v_ip_count + 1, v_email_count + 1;
END;
$$;

REVOKE ALL ON FUNCTION public.public_record_signup_attempt(text, text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_record_signup_attempt(text, text, text, integer, integer, integer) TO service_role;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.public_record_signup_attempt(text, text, text, integer, integer, integer) FROM openlup_mcp_reader';
END IF; END; $$;

-- ============================================================================
-- [HIGH-04] Canonical Customer Email for Promotion Codes
-- ============================================================================

CREATE OR REPLACE FUNCTION public.commerce_canonical_customer_email(p_email text) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path = pg_catalog, public, pg_temp
    AS $$
  SELECT CASE
    WHEN p_email IS NULL OR pg_catalog.btrim(p_email) = '' THEN NULL::text
    WHEN pg_catalog.strpos(pg_catalog.lower(pg_catalog.btrim(p_email)), '@') <= 1 THEN pg_catalog.lower(pg_catalog.btrim(p_email))
    ELSE (
      SELECT CASE
        WHEN parts.domain IN ('gmail.com', 'googlemail.com')
          THEN pg_catalog.replace(parts.base_local, '.', '') || '@gmail.com'
        ELSE parts.base_local || '@' || parts.domain
      END
      FROM (
        SELECT
          pg_catalog.split_part(pg_catalog.split_part(norm.val, '@', 1), '+', 1) AS base_local,
          pg_catalog.substr(norm.val, pg_catalog.strpos(norm.val, '@') + 1) AS domain
        FROM (SELECT pg_catalog.lower(pg_catalog.btrim(p_email)) AS val) AS norm
      ) AS parts
    )
  END
$$;

REVOKE ALL ON FUNCTION public.commerce_canonical_customer_email(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_canonical_customer_email(text) TO service_role;

CREATE OR REPLACE FUNCTION private.commerce_promotion_code_claim_checked(
  p_code_id uuid,
  p_order_id uuid,
  p_expected_revision integer,
  p_expires_at timestamp with time zone DEFAULT (now() + '24:00:00'::interval)
) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, public, pg_temp
    AS $$
DECLARE
  v_order public.commerce_orders%ROWTYPE;
  v_code public.promotion_codes%ROWTYPE;
  v_claim public.promotion_code_claims%ROWTYPE;
  v_client_id uuid;
  v_canonical_email text;
  v_global bigint;
  v_customer bigint;
BEGIN
  SELECT orders.* INTO v_order
    FROM public.commerce_orders orders
   WHERE orders.id = p_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'promotion_code_order_not_found' USING ERRCODE = 'P0002';
  END IF;
  v_client_id := v_order.client_id;

  IF v_client_id IS NOT NULL THEN
    SELECT public.commerce_canonical_customer_email(c.email)
      INTO v_canonical_email
      FROM public.clients c
     WHERE c.id = v_client_id;

    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(
        'promo-claim:' || p_code_id::text || ':' || COALESCE(v_canonical_email, v_client_id::text),
        0
      )
    );
  END IF;

  SELECT * INTO v_code
    FROM public.promotion_codes codes
   WHERE codes.id = p_code_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'promotion_code_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF p_expected_revision IS NOT NULL AND v_code.revision <> p_expected_revision THEN
    RAISE EXCEPTION 'promotion_code_definition_changed' USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_claim
    FROM public.promotion_code_claims claims
   WHERE claims.promotion_code_id = p_code_id
     AND claims.order_id = p_order_id
   FOR UPDATE;
  IF FOUND AND v_claim.client_id IS DISTINCT FROM v_client_id THEN
    RAISE EXCEPTION 'promotion_code_claim_owner_conflict' USING ERRCODE = '23505';
  END IF;
  IF FOUND AND v_claim.status = 'redeemed' THEN
    RETURN jsonb_build_object('claimId', v_claim.id, 'status', v_claim.status, 'idempotent', true);
  END IF;
  IF v_order.status IN ('paid', 'cancelled', 'failed', 'expired', 'refunded',
    'fulfillment_pending', 'fulfilled') THEN
    RAISE EXCEPTION 'promotion_code_order_not_claimable' USING ERRCODE = '40001';
  END IF;
  IF FOUND AND v_claim.status = 'reserved' THEN
    RETURN jsonb_build_object('claimId', v_claim.id, 'status', v_claim.status, 'idempotent', true);
  END IF;

  IF v_code.status <> 'active' OR v_code.valid_from > now()
    OR (v_code.valid_to IS NOT NULL AND v_code.valid_to <= now()) THEN
    RAISE EXCEPTION 'promotion_code_not_active' USING ERRCODE = '40001';
  END IF;
  IF v_code.redemption_limit_per_customer IS NOT NULL AND v_client_id IS NULL THEN
    RAISE EXCEPTION 'promotion_code_client_required' USING ERRCODE = '22023';
  END IF;

  SELECT count(*) INTO v_global
    FROM public.promotion_code_claims claims
   WHERE claims.promotion_code_id = p_code_id
     AND claims.status IN ('reserved', 'redeemed');
  IF v_code.redemption_limit_global IS NOT NULL AND v_global >= v_code.redemption_limit_global THEN
    RAISE EXCEPTION 'promotion_code_global_limit_reached' USING ERRCODE = '40001';
  END IF;

  IF v_canonical_email IS NOT NULL THEN
    SELECT count(*) INTO v_customer
      FROM public.promotion_code_claims claims
      LEFT JOIN public.clients c ON c.id = claims.client_id
     WHERE claims.promotion_code_id = p_code_id
       AND claims.status IN ('reserved', 'redeemed')
       AND (
         claims.client_id = v_client_id
         OR public.commerce_canonical_customer_email(c.email) = v_canonical_email
       );
  ELSE
    SELECT count(*) INTO v_customer
      FROM public.promotion_code_claims claims
     WHERE claims.promotion_code_id = p_code_id
       AND claims.client_id = v_client_id
       AND claims.status IN ('reserved', 'redeemed');
  END IF;

  IF v_code.redemption_limit_per_customer IS NOT NULL
    AND v_customer >= v_code.redemption_limit_per_customer THEN
    RAISE EXCEPTION 'promotion_code_customer_limit_reached' USING ERRCODE = '40001';
  END IF;

  IF v_claim.id IS NULL THEN
    INSERT INTO public.promotion_code_claims (
      promotion_code_id, order_id, client_id, status, expires_at
    ) VALUES (
      p_code_id, p_order_id, v_client_id, 'reserved', p_expires_at
    ) RETURNING * INTO v_claim;
  ELSE
    UPDATE public.promotion_code_claims
       SET status = 'reserved', reserved_at = now(), expires_at = p_expires_at,
           redeemed_at = NULL, released_at = NULL, release_reason = NULL,
           updated_at = now()
     WHERE id = v_claim.id
     RETURNING * INTO v_claim;
  END IF;
  RETURN jsonb_build_object('claimId', v_claim.id, 'status', 'reserved', 'idempotent', false);
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_promotion_codes_quote_candidates(
  p_codes text[],
  p_client_id uuid,
  p_scope text,
  p_reference_product_minor integer,
  p_at timestamp with time zone DEFAULT now()
) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
  WITH req_identity AS (
    SELECT public.commerce_canonical_customer_email(c.email) AS canonical_email
      FROM public.clients c
     WHERE c.id = p_client_id
  ), submitted_input AS (
    SELECT code AS submitted_code, upper(btrim(code)) AS normalized, ordinality
      FROM unnest(coalesce(p_codes, ARRAY[]::text[])) WITH ORDINALITY AS input(code, ordinality)
     WHERE code IS NOT NULL AND btrim(code) <> ''
  ), submitted AS (
    SELECT normalized,
      (array_agg(submitted_code ORDER BY ordinality))[1] AS submitted_code,
      min(ordinality)::integer AS ordinal
      FROM submitted_input
     GROUP BY normalized
  ), resolved AS (
    SELECT submitted.submitted_code, submitted.normalized, submitted.ordinal,
      pc.id AS code_id, pc.code AS canonical_code, pc.scopes, pc.valid_from,
      pc.valid_to, pc.minimum_reference_minor, pc.redemption_limit_global,
      pc.redemption_limit_per_customer, pc.status, pc.revision,
      EXISTS (
        SELECT 1
          FROM public.promotion_code_bindings binding
          JOIN public.promotions promotion ON promotion.id = binding.promotion_id
         WHERE binding.promotion_code_id = pc.id
           AND promotion.promotion_engine_version = 'promotion-engine.v2'
      ) AS has_v2,
      (SELECT count(*)
         FROM public.promotion_code_claims claim
        WHERE claim.promotion_code_id = pc.id
          AND claim.status IN ('reserved', 'redeemed')) AS capacity_used,
      (SELECT count(*)
         FROM public.promotion_code_claims claim
         LEFT JOIN public.clients claim_client ON claim_client.id = claim.client_id
        WHERE claim.promotion_code_id = pc.id
          AND claim.status IN ('reserved', 'redeemed')
          AND (
            claim.client_id = p_client_id
            OR (
              (SELECT canonical_email FROM req_identity) IS NOT NULL
              AND public.commerce_canonical_customer_email(claim_client.email) = (SELECT canonical_email FROM req_identity)
            )
          )) AS customer_used
      FROM submitted
      LEFT JOIN public.promotion_codes pc ON pc.code_normalized = submitted.normalized
  ), classified AS (
    SELECT resolved.*,
      CASE
        WHEN code_id IS NULL THEN 'not_recognized'
        WHEN NOT has_v2 THEN NULL
        WHEN status <> 'active' THEN 'not_recognized'
        WHEN valid_to IS NOT NULL AND valid_to <= p_at THEN 'expired'
        WHEN valid_from > p_at THEN 'not_eligible'
        WHEN NOT (p_scope = ANY(scopes)) THEN 'not_eligible'
        WHEN p_reference_product_minor < minimum_reference_minor THEN 'not_eligible'
        WHEN redemption_limit_per_customer IS NOT NULL
          AND customer_used >= redemption_limit_per_customer THEN 'already_used'
        WHEN redemption_limit_global IS NOT NULL
          AND capacity_used >= redemption_limit_global THEN 'not_eligible'
        ELSE NULL
      END AS rejection_reason
      FROM resolved
  ), candidates AS (
    SELECT classified.ordinal, binding.lane, promotion.id AS promotion_id,
      jsonb_strip_nulls(jsonb_build_object(
        'promotionId', promotion.id,
        'codeId', classified.code_id,
        'code', classified.canonical_code,
        'codeRevision', classified.revision,
        'definitionFingerprint', private.commerce_promotion_definition_fingerprint(
          classified.code_id, promotion.id
        ),
        'minimumReferenceMinor', classified.minimum_reference_minor,
        'validTo', classified.valid_to,
        'name', promotion.name,
        'source', 'code',
        'scopes', classified.scopes,
        'lane', promotion.benefit_lane,
        'kind', promotion.benefit_kind,
        'valueBps', promotion.benefit_value_bps::integer,
        'valueMinor', promotion.benefit_value_minor::integer
      )) AS candidate
      FROM classified
      JOIN public.promotion_code_bindings binding ON binding.promotion_code_id = classified.code_id
      JOIN public.promotions promotion ON promotion.id = binding.promotion_id
     WHERE classified.has_v2
       AND classified.rejection_reason IS NULL
       AND promotion.promotion_engine_version = 'promotion-engine.v2'
  ), rejections AS (
    SELECT jsonb_build_object('code', submitted_code, 'reason', rejection_reason) AS rejection, ordinal
      FROM classified
     WHERE rejection_reason IS NOT NULL
  )
  SELECT jsonb_build_object(
    'candidates', coalesce((
      SELECT jsonb_agg(candidate ORDER BY ordinal, lane, promotion_id) FROM candidates
    ), '[]'::jsonb),
    'codeRejections', coalesce((
      SELECT jsonb_agg(rejection ORDER BY ordinal) FROM rejections
    ), '[]'::jsonb)
  )
$$;

CREATE OR REPLACE FUNCTION public.commerce_promotion_codes_quote_candidates_v2(
  p_codes text[],
  p_client_id uuid,
  p_scope text,
  p_reference_product_minor integer,
  p_at timestamp with time zone DEFAULT now()
) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
  WITH req_identity AS (
    SELECT public.commerce_canonical_customer_email(c.email) AS canonical_email
      FROM public.clients c
     WHERE c.id = p_client_id
  ), submitted_input AS (
    SELECT code AS submitted_code, upper(btrim(code)) AS normalized, ordinality
      FROM unnest(coalesce(p_codes, ARRAY[]::text[])) WITH ORDINALITY AS input(code, ordinality)
     WHERE code IS NOT NULL AND btrim(code) <> ''
  ), submitted AS (
    SELECT normalized,
      (array_agg(submitted_code ORDER BY ordinality))[1] AS submitted_code,
      min(ordinality)::integer AS ordinal
      FROM submitted_input
     GROUP BY normalized
  ), resolved AS (
    SELECT submitted.submitted_code, submitted.normalized, submitted.ordinal,
      pc.id AS code_id, pc.code AS canonical_code, pc.scopes, pc.valid_from,
      pc.valid_to, pc.minimum_reference_minor, pc.redemption_limit_global,
      pc.redemption_limit_per_customer, pc.status, pc.revision,
      EXISTS (
        SELECT 1
          FROM public.promotion_code_bindings binding
          JOIN public.promotions promotion ON promotion.id = binding.promotion_id
         WHERE binding.promotion_code_id = pc.id
           AND promotion.promotion_engine_version = 'promotion-engine.v2'
      ) AS has_v2,
      EXISTS (
        SELECT 1
          FROM public.promotion_code_bindings binding
          JOIN public.promotions promotion ON promotion.id = binding.promotion_id
         WHERE binding.promotion_code_id = pc.id
           AND promotion.promotion_engine_version = 'promotion-engine.v1'
      ) AS has_legacy,
      legacy_scope.allowed_scopes AS legacy_allowed_scopes,
      (SELECT count(*)
         FROM public.promotion_code_claims claim
        WHERE claim.promotion_code_id = pc.id
          AND claim.status IN ('reserved', 'redeemed')) AS capacity_used,
      (SELECT count(*)
         FROM public.promotion_code_claims claim
         LEFT JOIN public.clients claim_client ON claim_client.id = claim.client_id
        WHERE claim.promotion_code_id = pc.id
          AND claim.status IN ('reserved', 'redeemed')
          AND (
            claim.client_id = p_client_id
            OR (
              (SELECT canonical_email FROM req_identity) IS NOT NULL
              AND public.commerce_canonical_customer_email(claim_client.email) = (SELECT canonical_email FROM req_identity)
            )
          )) AS customer_used
      FROM submitted
      LEFT JOIN public.promotion_codes pc ON pc.code_normalized = submitted.normalized
      LEFT JOIN LATERAL (
        SELECT CASE
          WHEN count(*) <> 1 THEN NULL
          WHEN max(promotion.applies_to_payload->>'cart_mode') = 'one_time' THEN ARRAY['one_time']::text[]
          WHEN max(promotion.applies_to_payload->>'cart_mode') = 'subscription' THEN ARRAY['subscription_initial']::text[]
          WHEN max(promotion.applies_to_payload->>'cart_mode') IS NULL THEN ARRAY['one_time', 'subscription_initial']::text[]
          ELSE NULL
        END AS allowed_scopes
          FROM public.promotion_code_bindings binding
          JOIN public.promotions promotion ON promotion.id = binding.promotion_id
         WHERE binding.promotion_code_id = pc.id
           AND promotion.promotion_engine_version = 'promotion-engine.v1'
      ) legacy_scope ON true
  ), classified AS (
    SELECT resolved.*,
      CASE
        WHEN code_id IS NULL THEN 'not_recognized'
        WHEN NOT has_v2 AND NOT has_legacy THEN NULL
        WHEN status <> 'active' THEN 'not_recognized'
        WHEN valid_to IS NOT NULL AND valid_to <= p_at THEN 'expired'
        WHEN valid_from > p_at THEN 'not_eligible'
        WHEN NOT (p_scope = ANY(CASE
          WHEN has_v2 OR legacy_allowed_scopes IS NULL THEN scopes
          ELSE legacy_allowed_scopes
        END)) THEN 'not_eligible'
        WHEN p_reference_product_minor < minimum_reference_minor THEN 'not_eligible'
        WHEN redemption_limit_per_customer IS NOT NULL
          AND customer_used >= redemption_limit_per_customer THEN 'already_used'
        WHEN redemption_limit_global IS NOT NULL
          AND capacity_used >= redemption_limit_global THEN 'not_eligible'
        ELSE NULL
      END AS rejection_reason,
      CASE
        WHEN code_id IS NULL OR (NOT has_v2 AND NOT has_legacy) OR status <> 'active' THEN NULL
        WHEN has_legacy AND NOT has_v2 AND legacy_allowed_scopes IS NULL THEN NULL
        WHEN valid_to IS NOT NULL AND valid_to <= p_at THEN NULL
        WHEN valid_from > p_at THEN 'not_yet_active'
        WHEN NOT (p_scope = ANY(CASE
          WHEN has_v2 THEN scopes
          ELSE legacy_allowed_scopes
        END)) THEN 'scope_not_applicable'
        WHEN p_reference_product_minor < minimum_reference_minor THEN 'minimum_not_met'
        WHEN redemption_limit_global IS NOT NULL
          AND capacity_used >= redemption_limit_global THEN 'global_limit_reached'
        ELSE NULL
      END AS rejection_detail_reason
      FROM resolved
  ), candidates AS (
    SELECT classified.ordinal, binding.lane, promotion.id AS promotion_id,
      jsonb_strip_nulls(jsonb_build_object(
        'promotionId', promotion.id,
        'codeId', classified.code_id,
        'code', classified.canonical_code,
        'codeRevision', classified.revision,
        'definitionFingerprint', private.commerce_promotion_definition_fingerprint(
          classified.code_id, promotion.id
        ),
        'minimumReferenceMinor', classified.minimum_reference_minor,
        'validTo', classified.valid_to,
        'name', promotion.name,
        'source', 'code',
        'scopes', classified.scopes,
        'lane', promotion.benefit_lane,
        'kind', promotion.benefit_kind,
        'valueBps', promotion.benefit_value_bps::integer,
        'valueMinor', promotion.benefit_value_minor::integer
      )) AS candidate
      FROM classified
      JOIN public.promotion_code_bindings binding ON binding.promotion_code_id = classified.code_id
      JOIN public.promotions promotion ON promotion.id = binding.promotion_id
     WHERE classified.has_v2
       AND classified.rejection_reason IS NULL
       AND promotion.promotion_engine_version = 'promotion-engine.v2'
  ), rejections AS (
    SELECT jsonb_build_object('code', submitted_code, 'reason', rejection_reason) AS rejection, ordinal
      FROM classified
     WHERE rejection_reason IS NOT NULL
  ), rejection_details AS (
    SELECT CASE rejection_detail_reason
      WHEN 'scope_not_applicable' THEN jsonb_build_object(
        'code', submitted_code,
        'reason', rejection_detail_reason,
        'allowedScopes', CASE WHEN has_v2 THEN scopes ELSE legacy_allowed_scopes END
      )
      WHEN 'minimum_not_met' THEN jsonb_build_object(
        'code', submitted_code,
        'reason', rejection_detail_reason,
        'minimumReferenceMinor', minimum_reference_minor
      )
      WHEN 'not_yet_active' THEN jsonb_build_object(
        'code', submitted_code,
        'reason', rejection_detail_reason,
        'validFrom', valid_from
      )
      WHEN 'global_limit_reached' THEN jsonb_build_object(
        'code', submitted_code,
        'reason', rejection_detail_reason
      )
    END AS detail, ordinal
      FROM classified
     WHERE rejection_detail_reason IS NOT NULL
  )
  SELECT jsonb_build_object(
    'candidates', coalesce((
      SELECT jsonb_agg(candidate ORDER BY ordinal, lane, promotion_id) FROM candidates
    ), '[]'::jsonb),
    'codeRejections', coalesce((
      SELECT jsonb_agg(rejection ORDER BY ordinal) FROM rejections
    ), '[]'::jsonb),
    'codeRejectionDetails', coalesce((
      SELECT jsonb_agg(detail ORDER BY ordinal) FROM rejection_details
    ), '[]'::jsonb)
  )
$$;

-- ============================================================================
-- [MED-07] customer_account_events privilege narrowing + idempotency index
-- ============================================================================

REVOKE INSERT, SELECT ON TABLE public.customer_account_events FROM authenticated;
DROP POLICY IF EXISTS customer_insert_own_account_events ON public.customer_account_events;
GRANT SELECT (id, client_id, event_type, entity_type, entity_id, occurred_at, created_at)
  ON TABLE public.customer_account_events TO authenticated;

CREATE UNIQUE INDEX IF NOT EXISTS idx_customer_account_events_idempotency
  ON public.customer_account_events (client_id, event_type, (payload ->> 'idempotencyKey'))
  WHERE (payload ->> 'idempotencyKey') IS NOT NULL;

-- ============================================================================
-- [MED-08] Revoke PUBLIC and openlup_mcp_reader over-grants
-- ============================================================================

REVOKE ALL ON FUNCTION
  public.submit_package_ratings_by_hash(text, smallint, smallint, smallint),
  public.submit_package_ratings_by_hash(text, smallint, smallint, smallint, text),
  public.get_feedback_by_hash(text),
  public.catalog_publication_require_human_admin()
FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.submit_package_ratings_by_hash(text, smallint, smallint, smallint),
  public.submit_package_ratings_by_hash(text, smallint, smallint, smallint, text),
  public.get_feedback_by_hash(text),
  public.catalog_publication_require_human_admin()
TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION
      public.submit_feedback_by_hash(text, integer, integer, integer, integer, boolean, text, text, text[]),
      public.submit_package_ratings_by_hash(text, smallint, smallint, smallint),
      public.submit_package_ratings_by_hash(text, smallint, smallint, smallint, text),
      public.get_feedback_by_hash(text),
      public.catalog_publication_require_human_admin()
      FROM openlup_mcp_reader';

    EXECUTE 'REVOKE SELECT ON TABLE public.commerce_order_feedback, public.feedback FROM openlup_mcp_reader';

    EXECUTE 'GRANT SELECT (
      id, order_id, rating, comment, submitted_at, created_at,
      effect_rating, effect_comment, effect_submitted_at
    ) ON TABLE public.commerce_order_feedback TO openlup_mcp_reader';

    EXECUTE 'GRANT SELECT (
      id, tester_id, overall_rating, taste_rating, texture_rating, digestion_rating,
      would_recommend, favorite_flavor, open_feedback, photo_urls, submitted_at,
      created_at, updated_at, surprise_text, current_food_brand, monthly_food_spend_pln,
      purchase_drivers, heard_about_openlup, nps_rating, calendly_clicked_at,
      section_b_submitted_at, section_c_submitted_at, packaging_rating, label_rating,
      unboxing_rating, instagram_handle
    ) ON TABLE public.feedback TO openlup_mcp_reader';
  END IF;
END $$;

-- ============================================================================
-- [MED-12] Indexed auth.users lookup RPC (service_role only)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.identity_find_auth_user_by_email(p_email text)
RETURNS TABLE(id uuid, email text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    AS $$
  SELECT u.id, u.email::text
    FROM auth.users AS u
   WHERE p_email IS NOT NULL
     AND pg_catalog.btrim(p_email) <> ''
     AND pg_catalog.lower(pg_catalog.btrim(u.email::text)) = pg_catalog.lower(pg_catalog.btrim(p_email))
   ORDER BY u.id
   LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.identity_find_auth_user_by_email(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.identity_find_auth_user_by_email(text) TO service_role;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.identity_find_auth_user_by_email(text) FROM openlup_mcp_reader';
END IF; END; $$;

-- ============================================================================
-- [HARD-01] admin_users anon revoke and admin-role RLS on legacy tables
-- ============================================================================

REVOKE SELECT, INSERT ON TABLE public.admin_users FROM anon;

DROP POLICY IF EXISTS admin_full_access ON public.testers;
CREATE POLICY admin_full_access ON public.testers
  FOR ALL TO authenticated
  USING (public.is_admin_user())
  WITH CHECK (public.is_admin_user());

DROP POLICY IF EXISTS admin_select_waitlist ON public.waitlist;
CREATE POLICY admin_select_waitlist ON public.waitlist
  FOR SELECT TO authenticated
  USING (public.is_admin_user());

DROP POLICY IF EXISTS admin_delete_waitlist ON public.waitlist;
CREATE POLICY admin_delete_waitlist ON public.waitlist
  FOR DELETE TO authenticated
  USING (public.is_admin_user());

DROP POLICY IF EXISTS admin_select_b2b_inquiries ON public.b2b_inquiries;
CREATE POLICY admin_select_b2b_inquiries ON public.b2b_inquiries
  FOR SELECT TO authenticated
  USING (public.is_admin_user());

DROP POLICY IF EXISTS admin_update_b2b_inquiries ON public.b2b_inquiries;
CREATE POLICY admin_update_b2b_inquiries ON public.b2b_inquiries
  FOR UPDATE TO authenticated
  USING (public.is_admin_user())
  WITH CHECK (public.is_admin_user());

DROP POLICY IF EXISTS admin_select_email_webhook_attempts ON public.email_webhook_attempts;
CREATE POLICY admin_select_email_webhook_attempts ON public.email_webhook_attempts
  FOR SELECT TO authenticated
  USING (public.is_admin_user());

DROP POLICY IF EXISTS admin_select_pet_personalizer_events ON public.pet_personalizer_events;
CREATE POLICY admin_select_pet_personalizer_events ON public.pet_personalizer_events
  FOR SELECT TO authenticated
  USING (public.is_admin_user());

-- ============================================================================
-- [MED-06] Bulk pg_temp search_path closure for SECURITY DEFINER routines
-- ============================================================================

DO $$
DECLARE
  rec record;
  v_installer name := current_user;
  v_is_super boolean;
  v_sp text;
  v_raw text;
  v_tokens text[];
  v_token text;
  v_out text[];
  v_has_catalog boolean;
  v_target text;
BEGIN
  SELECT rolsuper INTO v_is_super FROM pg_catalog.pg_roles WHERE rolname = v_installer;

  FOR rec IN
    SELECT
      n.nspname,
      p.proname,
      p.prokind,
      pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
      pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
      p.proconfig
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('public', 'private')
      AND p.prosecdef
      AND NOT EXISTS (
        SELECT 1
        FROM pg_catalog.pg_depend dep
        WHERE dep.classid = 'pg_catalog.pg_proc'::regclass
          AND dep.objid = p.oid
          AND dep.deptype = 'e'
      )
    ORDER BY n.nspname, p.proname, pg_catalog.pg_get_function_identity_arguments(p.oid)
  LOOP
    SELECT cfg
      INTO v_sp
      FROM pg_catalog.unnest(COALESCE(rec.proconfig, ARRAY[]::text[])) AS cfg
     WHERE cfg LIKE 'search_path=%'
     LIMIT 1;

    IF v_sp IS NULL THEN
      v_target := 'pg_catalog, pg_temp';
    ELSE
      v_raw := pg_catalog.substr(v_sp, 13);
      v_tokens := pg_catalog.string_to_array(v_raw, ',');
      v_out := ARRAY[]::text[];
      v_has_catalog := false;

      IF v_tokens IS NOT NULL THEN
        FOREACH v_token IN ARRAY v_tokens LOOP
          v_token := pg_catalog.btrim(pg_catalog.btrim(v_token), '''');
          IF v_token = '' THEN
            CONTINUE;
          END IF;
          IF pg_catalog.lower(v_token) = 'pg_catalog' THEN
            v_has_catalog := true;
          END IF;
          v_out := array_append(v_out, v_token);
        END LOOP;
      END IF;

      IF pg_catalog.array_length(v_out, 1) IS NULL THEN
        v_target := 'pg_catalog, pg_temp';
      ELSIF pg_catalog.lower(v_out[pg_catalog.array_upper(v_out, 1)]) = 'pg_temp' THEN
        CONTINUE;
      ELSE
        -- Remove any misplaced pg_temp before appending it at the end.
        v_out := pg_catalog.array_remove(v_out, 'pg_temp');
        IF NOT v_has_catalog THEN
          v_out := array_prepend('pg_catalog', v_out);
        END IF;
        v_out := array_append(v_out, 'pg_temp');
        v_target := pg_catalog.array_to_string(v_out, ', ');
      END IF;
    END IF;

    IF rec.owner_name IS DISTINCT FROM v_installer THEN
      IF NOT v_is_super THEN
        EXECUTE pg_catalog.format(
          'GRANT %I TO %I WITH ADMIN FALSE, SET TRUE, INHERIT FALSE GRANTED BY %I',
          rec.owner_name,
          v_installer,
          v_installer
        );
      END IF;
      EXECUTE pg_catalog.format('SET LOCAL ROLE %I', rec.owner_name);
    END IF;

    EXECUTE pg_catalog.format(
      'ALTER %s %I.%I(%s) SET search_path = %s',
      CASE WHEN rec.prokind = 'p' THEN 'PROCEDURE' ELSE 'FUNCTION' END,
      rec.nspname,
      rec.proname,
      rec.identity_args,
      v_target
    );

    IF rec.owner_name IS DISTINCT FROM v_installer THEN
      EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_installer);
      IF NOT v_is_super THEN
        EXECUTE pg_catalog.format(
          'REVOKE %I FROM %I GRANTED BY %I',
          rec.owner_name,
          v_installer,
          v_installer
        );
      END IF;
    END IF;
  END LOOP;
END $$;
