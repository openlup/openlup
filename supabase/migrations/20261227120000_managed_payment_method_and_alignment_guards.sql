-- Managed Wave 1: payment method event-time ordering, tombstones/CAS, recovery retry
-- token rebinding, delivery-alignment guards, self-service order_now refusal, and
-- parcel-bound tracking reference validation.

ALTER TABLE public.commerce_payment_method_refs ADD COLUMN last_event_at timestamptz;
ALTER TABLE public.commerce_payment_method_refs ADD COLUMN activated_event_at timestamptz;

CREATE TABLE public.commerce_payment_method_ref_tombstones (
  provider_kind text NOT NULL CHECK (char_length(btrim(provider_kind)) > 0),
  provider_method_ref text NOT NULL CHECK (char_length(btrim(provider_method_ref)) > 0),
  revoked_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (char_length(btrim(reason)) > 0),
  provider_event_id text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_kind, provider_method_ref)
);

ALTER TABLE public.commerce_payment_method_ref_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.commerce_payment_method_ref_tombstones FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.commerce_payment_method_ref_record_tombstone(
  p_idempotency_key text,
  p_provider_kind text,
  p_provider_method_ref text,
  p_occurred_at timestamptz,
  p_reason text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_method_ref.tombstone';
  v_provider_kind text := btrim(coalesce(p_provider_kind, ''));
  v_provider_method_ref text := btrim(coalesce(p_provider_method_ref, ''));
  v_occurred_at timestamptz := coalesce(p_occurred_at, now());
  v_reason text := coalesce(nullif(btrim(p_reason), ''), 'method_revoked');
  v_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_event_id text := nullif(btrim(coalesce(v_meta->>'providerEventId', '')), '');
  v_fingerprint text;
  v_is_revoked boolean := v_reason IN ('method_revoked', 'payment_method_detached', 'revoked')
    OR coalesce(v_meta->>'lifecycleKind', '') = 'method_revoked';
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_existing_ref public.commerce_payment_method_refs%ROWTYPE;
  v_deactivated_id uuid;
  v_sub record;
  v_health public.subscription_method_health%ROWTYPE;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = ''
     OR v_provider_kind = '' OR v_provider_method_ref = '' THEN
    RAISE EXCEPTION 'payment_method_ref_tombstone_invalid_input' USING ERRCODE = '22023';
  END IF;

  -- Preserve NULL p_occurred_at in the fingerprint so cross-transaction replays match.
  v_fingerprint := md5(concat_ws('|', v_provider_kind, v_provider_method_ref, coalesce(p_occurred_at::text, ''), v_reason));

  SELECT * INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
      RAISE EXCEPTION 'payment_method_ref_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_set(v_existing.response_payload, '{tombstone,replayed}', 'true'::jsonb, true);
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || v_provider_kind || ':' || v_provider_method_ref, 0)
  );

  INSERT INTO public.commerce_payment_method_ref_tombstones (
    provider_kind, provider_method_ref, revoked_at, reason, provider_event_id, metadata
  )
  VALUES (
    v_provider_kind, v_provider_method_ref, v_occurred_at, v_reason, v_event_id, v_meta
  )
  ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE SET
    revoked_at = GREATEST(public.commerce_payment_method_ref_tombstones.revoked_at, EXCLUDED.revoked_at),
    reason = CASE
      WHEN EXCLUDED.revoked_at >= public.commerce_payment_method_ref_tombstones.revoked_at THEN EXCLUDED.reason
      ELSE public.commerce_payment_method_ref_tombstones.reason
    END,
    provider_event_id = COALESCE(EXCLUDED.provider_event_id, public.commerce_payment_method_ref_tombstones.provider_event_id),
    metadata = public.commerce_payment_method_ref_tombstones.metadata || EXCLUDED.metadata;

  SELECT * INTO v_existing_ref
    FROM public.commerce_payment_method_refs
   WHERE provider_kind = v_provider_kind AND provider_method_ref = v_provider_method_ref
   FOR UPDATE;

  IF FOUND AND (v_existing_ref.last_event_at IS NULL OR v_occurred_at >= v_existing_ref.last_event_at) THEN
    UPDATE public.commerce_payment_method_refs
       SET active = false,
           status = CASE WHEN status IN ('active', 'pending_verification', 'inactive') THEN 'revoked' ELSE status END,
           deactivated_at = COALESCE(deactivated_at, v_occurred_at),
           last_event_at = GREATEST(last_event_at, v_occurred_at),
           metadata = metadata || jsonb_build_object('deactivationReason', v_reason) || v_meta,
           updated_at = now()
     WHERE id = v_existing_ref.id
     RETURNING id INTO v_deactivated_id;

    IF v_deactivated_id IS NOT NULL AND v_is_revoked THEN
      FOR v_sub IN
        SELECT s.id
          FROM public.subscriptions s
         WHERE s.client_id = v_existing_ref.client_id
           AND s.status = 'active'
           AND (v_existing_ref.subscription_id IS NULL OR s.id = v_existing_ref.subscription_id)
      LOOP
        SELECT * INTO v_health
          FROM public.subscription_method_health
         WHERE subscription_id = v_sub.id;
        IF v_health.health_state = 'method_missing'
           AND NOT COALESCE(v_health.narrow_activation_gap, false) THEN
          INSERT INTO public.subscription_events (
            subscription_id, event_type, idempotency_key, payload, occurred_at
          )
          VALUES (
            v_sub.id,
            'subscription.payment_method.revoked',
            'method-revoked:' || v_deactivated_id::text || ':' || v_sub.id::text || ':' || p_idempotency_key,
            jsonb_build_object(
              'methodRefId', v_deactivated_id,
              'providerKind', v_provider_kind,
              'providerMethodRef', v_provider_method_ref,
              'reason', v_reason
            ),
            v_occurred_at
          )
          ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
        END IF;
      END LOOP;
    END IF;
  END IF;

  v_response := jsonb_build_object(
    'tombstone',
    jsonb_build_object(
      'providerKind', v_provider_kind,
      'providerMethodRef', v_provider_method_ref,
      'revokedAt', v_occurred_at,
      'deactivatedMethodId', v_deactivated_id,
      'replayed', false
    )
  );

  INSERT INTO public.commerce_idempotency_keys (
    scope, idempotency_key, request_fingerprint, response_payload, status
  )
  VALUES (v_scope, p_idempotency_key, v_fingerprint, v_response, 'completed');

  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_payment_method_ref_record_tombstone(text, text, text, timestamptz, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_payment_method_ref_record_tombstone(text, text, text, timestamptz, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_payment_method_ref_upsert(
  p_idempotency_key text,
  p_client_id uuid,
  p_subscription_id uuid,
  p_provider_kind text,
  p_method_kind text,
  p_provider_customer_ref text,
  p_provider_method_ref text,
  p_provider_mandate_ref text,
  p_status text,
  p_active boolean,
  p_expires_at timestamptz,
  p_consent_snapshot jsonb,
  p_raw_provider_payload jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_scope constant text := 'commerce.payment_method_ref.upsert';
  v_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_existing_ref public.commerce_payment_method_refs%ROWTYPE;
  v_tombstone public.commerce_payment_method_ref_tombstones%ROWTYPE;
  v_ref public.commerce_payment_method_refs%ROWTYPE;
  v_event_at_text text;
  v_event_at timestamptz;
  v_client_id uuid;
  v_subscription_id uuid;
  v_method_kind text;
  v_customer_ref text;
  v_mandate_ref text;
  v_status text;
  v_active boolean;
  v_expires_at timestamptz;
  v_deactivated_at timestamptz;
  v_raw_payload jsonb;
  v_stale boolean := false;
  v_was_inserted boolean;
  v_response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = ''
    OR p_client_id IS NULL
    OR p_provider_kind IS NULL OR btrim(p_provider_kind) = ''
    OR p_method_kind NOT IN ('card', 'blik_payid', 'wallet', 'alias')
    OR p_provider_method_ref IS NULL OR btrim(p_provider_method_ref) = ''
    OR p_status NOT IN ('pending_verification', 'active', 'inactive', 'expired', 'revoked') THEN
    RAISE EXCEPTION 'payment_method_ref_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF p_active AND p_status <> 'active' THEN
    RAISE EXCEPTION 'payment_method_ref_active_requires_active_status' USING ERRCODE = '22023';
  END IF;

  IF p_active AND p_expires_at IS NOT NULL AND p_expires_at <= now() THEN
    RAISE EXCEPTION 'payment_method_ref_expired_cannot_be_active' USING ERRCODE = '22023';
  END IF;

  v_event_at_text := COALESCE(
    NULLIF(btrim(coalesce(p_consent_snapshot, '{}'::jsonb)->>'eventOccurredAt'), ''),
    NULLIF(btrim(coalesce(p_raw_provider_payload, '{}'::jsonb)->>'_eventOccurredAt'), '')
  );
  IF v_event_at_text IS NOT NULL THEN
    BEGIN
      v_event_at := v_event_at_text::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN
      RAISE EXCEPTION 'payment_method_ref_invalid_input' USING ERRCODE = '22023';
    END;
  END IF;

  v_fingerprint := md5(concat_ws('|',
    p_client_id::text, coalesce(p_subscription_id::text, ''), btrim(p_provider_kind),
    p_method_kind, coalesce(p_provider_customer_ref, ''), btrim(p_provider_method_ref),
    coalesce(p_provider_mandate_ref, ''), p_status, p_active::text, coalesce(p_expires_at::text, '')
  ));

  SELECT * INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope AND idempotency_key = p_idempotency_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.request_fingerprint IS DISTINCT FROM v_fingerprint THEN
      RAISE EXCEPTION 'payment_method_ref_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_set(v_existing.response_payload, '{paymentMethodRef,replayed}', 'true'::jsonb, true);
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || btrim(p_provider_kind) || ':' || btrim(p_provider_method_ref), 0)
  );

  IF p_active AND p_subscription_id IS NULL THEN
    PERFORM 1 FROM public.clients WHERE id = p_client_id FOR NO KEY UPDATE;
  ELSIF p_active AND p_subscription_id IS NOT NULL THEN
    PERFORM 1 FROM public.commerce_payment_method_refs WHERE subscription_id = p_subscription_id ORDER BY id FOR UPDATE;
  END IF;

  SELECT * INTO v_existing_ref
    FROM public.commerce_payment_method_refs
   WHERE provider_kind = btrim(p_provider_kind)
     AND provider_method_ref = btrim(p_provider_method_ref)
   FOR UPDATE;

  SELECT * INTO v_tombstone
    FROM public.commerce_payment_method_ref_tombstones
   WHERE provider_kind = btrim(p_provider_kind)
     AND provider_method_ref = btrim(p_provider_method_ref);

  v_client_id := p_client_id;
  v_subscription_id := p_subscription_id;
  v_method_kind := p_method_kind;
  v_customer_ref := p_provider_customer_ref;
  v_mandate_ref := p_provider_mandate_ref;
  v_status := p_status;
  v_active := p_active;
  v_expires_at := p_expires_at;
  v_raw_payload := coalesce(p_raw_provider_payload, '{}'::jsonb);
  v_deactivated_at := CASE WHEN p_active THEN NULL ELSE coalesce(v_existing_ref.deactivated_at, now()) END;

  -- Stale events short-circuit before tombstone, CAS, sibling, or rotation guards.
  IF v_existing_ref.id IS NOT NULL
     AND v_existing_ref.last_event_at IS NOT NULL
     AND v_event_at IS NOT NULL
     AND v_event_at < v_existing_ref.last_event_at THEN
    v_stale := true;
    v_client_id := v_existing_ref.client_id;
    v_subscription_id := v_existing_ref.subscription_id;
    v_method_kind := v_existing_ref.method_kind;
    v_customer_ref := v_existing_ref.provider_customer_ref;
    v_mandate_ref := v_existing_ref.provider_mandate_ref;
    v_status := v_existing_ref.status;
    v_active := v_existing_ref.active;
    v_expires_at := v_existing_ref.expires_at;
    v_deactivated_at := v_existing_ref.deactivated_at;
    v_raw_payload := v_existing_ref.raw_provider_payload;
  END IF;

  IF NOT v_stale THEN
    IF v_tombstone.provider_method_ref IS NOT NULL
       AND (v_event_at IS NULL OR v_tombstone.revoked_at >= v_event_at) THEN
      v_status := 'revoked';
      v_active := false;
      v_deactivated_at := COALESCE(v_deactivated_at, v_tombstone.revoked_at);
    ELSIF v_existing_ref.id IS NOT NULL
          AND NOT v_existing_ref.active
          AND v_existing_ref.status IN ('revoked', 'inactive')
          AND (v_active OR v_status = 'active') THEN
      v_status := v_existing_ref.status;
      v_active := false;
      v_deactivated_at := COALESCE(v_deactivated_at, now());
    END IF;

    IF v_active AND v_event_at IS NOT NULL THEN
      IF (
        p_subscription_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.commerce_payment_method_refs sibling
           WHERE sibling.id IS DISTINCT FROM v_existing_ref.id
             AND sibling.subscription_id = p_subscription_id
             AND (
               (sibling.active AND sibling.last_event_at IS NOT NULL AND sibling.last_event_at > v_event_at)
               OR (sibling.activated_event_at IS NOT NULL AND sibling.activated_event_at > v_event_at)
             )
        )
      ) OR (
        p_subscription_id IS NULL AND EXISTS (
          SELECT 1 FROM public.commerce_payment_method_refs sibling
           WHERE sibling.id IS DISTINCT FROM v_existing_ref.id
             AND sibling.client_id = p_client_id
             AND sibling.subscription_id IS NULL
             AND (
               (sibling.active AND sibling.last_event_at IS NOT NULL AND sibling.last_event_at > v_event_at)
               OR (sibling.activated_event_at IS NOT NULL AND sibling.activated_event_at > v_event_at)
             )
        )
      ) THEN
        v_status := 'inactive';
        v_active := false;
        v_deactivated_at := COALESCE(v_deactivated_at, now());
      END IF;
    END IF;

    IF v_active AND v_subscription_id IS NOT NULL THEN
      UPDATE public.commerce_payment_method_refs
         SET active = false,
             deactivated_at = COALESCE(deactivated_at, now()),
             updated_at = now()
       WHERE id IS DISTINCT FROM v_existing_ref.id
         AND subscription_id = v_subscription_id
         AND active = true;
    END IF;
  END IF;

  INSERT INTO public.commerce_payment_method_refs (
    client_id, subscription_id, provider_kind, method_kind, provider_customer_ref,
    provider_method_ref, provider_mandate_ref, status, active, expires_at,
    consent_snapshot, raw_provider_payload, deactivated_at, last_event_at, activated_event_at
  )
  VALUES (
    v_client_id, v_subscription_id, btrim(p_provider_kind), v_method_kind, v_customer_ref,
    btrim(p_provider_method_ref), v_mandate_ref, v_status, v_active, v_expires_at,
    coalesce(p_consent_snapshot, '{}'::jsonb), v_raw_payload, v_deactivated_at, v_event_at,
    CASE WHEN NOT v_stale AND v_active THEN v_event_at ELSE NULL END
  )
  ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE
    SET client_id = EXCLUDED.client_id,
        subscription_id = EXCLUDED.subscription_id,
        method_kind = EXCLUDED.method_kind,
        provider_customer_ref = EXCLUDED.provider_customer_ref,
        provider_mandate_ref = EXCLUDED.provider_mandate_ref,
        status = EXCLUDED.status,
        active = EXCLUDED.active,
        expires_at = EXCLUDED.expires_at,
        consent_snapshot = CASE
          WHEN v_stale THEN public.commerce_payment_method_refs.consent_snapshot
          ELSE public.commerce_payment_method_refs.consent_snapshot || EXCLUDED.consent_snapshot
        END,
        raw_provider_payload = EXCLUDED.raw_provider_payload,
        updated_at = now(),
        deactivated_at = CASE
          WHEN EXCLUDED.active THEN NULL
          ELSE COALESCE(public.commerce_payment_method_refs.deactivated_at, EXCLUDED.deactivated_at)
        END,
        last_event_at = GREATEST(public.commerce_payment_method_refs.last_event_at, EXCLUDED.last_event_at),
        activated_event_at = CASE
          WHEN v_stale THEN public.commerce_payment_method_refs.activated_event_at
          WHEN EXCLUDED.active THEN GREATEST(public.commerce_payment_method_refs.activated_event_at, EXCLUDED.activated_event_at)
          ELSE public.commerce_payment_method_refs.activated_event_at
        END
  RETURNING (xmax = 0) INTO v_was_inserted;

  SELECT * INTO v_ref
    FROM public.commerce_payment_method_refs
   WHERE provider_kind = btrim(p_provider_kind)
     AND provider_method_ref = btrim(p_provider_method_ref);

  v_response := jsonb_build_object(
    'paymentMethodRef', jsonb_build_object(
      'id', v_ref.id,
      'clientId', v_ref.client_id,
      'subscriptionId', v_ref.subscription_id,
      'providerKind', v_ref.provider_kind,
      'methodKind', v_ref.method_kind,
      'providerMethodRef', v_ref.provider_method_ref,
      'status', v_ref.status,
      'active', v_ref.active,
      'replayed', NOT v_was_inserted
    )
  );

  INSERT INTO public.commerce_idempotency_keys (
    scope, idempotency_key, request_fingerprint, response_payload, status
  )
  VALUES (v_scope, p_idempotency_key, v_fingerprint, v_response, 'completed');

  IF NOT v_stale AND v_ref.active AND v_ref.subscription_id IS NULL THEN
    UPDATE public.commerce_payment_method_refs
       SET active = false,
           deactivated_at = COALESCE(deactivated_at, now()),
           updated_at = now()
     WHERE id <> v_ref.id
       AND client_id = v_ref.client_id
       AND subscription_id IS NULL
       AND active = true;
  END IF;

  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_payment_method_ref_upsert(text, uuid, uuid, text, text, text, text, text, text, boolean, timestamptz, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_payment_method_ref_upsert(text, uuid, uuid, text, text, text, text, text, text, boolean, timestamptz, jsonb, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_payment_method_ref_deactivate(
  p_idempotency_key text,
  p_method_ref_id uuid,
  p_reason text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_existing public.commerce_payment_method_refs%ROWTYPE;
  v_ref public.commerce_payment_method_refs%ROWTYPE;
  v_current_deactivated_at timestamptz;
  v_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_event_at_text text := nullif(btrim(coalesce(v_meta->>'occurredAt', '')), '');
  v_event_at timestamptz := now();
  v_is_revoked boolean;
  v_event_id text := nullif(btrim(coalesce(v_meta->>'providerEventId', '')), '');
  v_sub record;
  v_health public.subscription_method_health%ROWTYPE;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR p_method_ref_id IS NULL THEN
    RAISE EXCEPTION 'payment_method_ref_deactivate_invalid_input' USING ERRCODE = '22023';
  END IF;

  IF v_event_at_text IS NOT NULL THEN
    BEGIN
      v_event_at := v_event_at_text::timestamptz;
    EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_text_representation THEN
      RAISE EXCEPTION 'payment_method_ref_deactivate_invalid_input' USING ERRCODE = '22023';
    END;
  END IF;

  v_is_revoked := COALESCE(p_reason, '') IN ('method_revoked', 'payment_method_detached', 'revoked')
    OR COALESCE(v_meta->>'lifecycleKind', '') = 'method_revoked';

  SELECT * INTO v_existing
    FROM public.commerce_payment_method_refs
   WHERE id = p_method_ref_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || v_existing.provider_kind || ':' || v_existing.provider_method_ref, 0)
  );

  SELECT deactivated_at INTO v_current_deactivated_at
    FROM public.commerce_payment_method_refs
   WHERE id = p_method_ref_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_is_revoked THEN
    INSERT INTO public.commerce_payment_method_ref_tombstones (
      provider_kind, provider_method_ref, revoked_at, reason, provider_event_id, metadata
    )
    VALUES (
      v_existing.provider_kind, v_existing.provider_method_ref, coalesce(v_current_deactivated_at, v_event_at),
      coalesce(nullif(btrim(p_reason), ''), 'method_revoked'), v_event_id, v_meta
    )
    ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE SET
      revoked_at = GREATEST(public.commerce_payment_method_ref_tombstones.revoked_at, EXCLUDED.revoked_at),
      provider_event_id = COALESCE(EXCLUDED.provider_event_id, public.commerce_payment_method_ref_tombstones.provider_event_id),
      metadata = public.commerce_payment_method_ref_tombstones.metadata || EXCLUDED.metadata;
  END IF;

  UPDATE public.commerce_payment_method_refs
     SET active = false,
         status = CASE
           WHEN v_is_revoked AND status IN ('active', 'pending_verification', 'inactive') THEN 'revoked'
           WHEN status = 'active' THEN 'inactive'
           ELSE status
         END,
         deactivated_at = coalesce(deactivated_at, v_event_at),
         last_event_at = GREATEST(last_event_at, v_event_at),
         metadata = metadata || jsonb_build_object('deactivationReason', coalesce(p_reason, 'unspecified')) || v_meta,
         updated_at = now()
   WHERE id = p_method_ref_id
  RETURNING * INTO v_ref;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_is_revoked THEN
    FOR v_sub IN
      SELECT s.id
        FROM public.subscriptions s
       WHERE s.client_id = v_ref.client_id
         AND s.status = 'active'
         AND (v_ref.subscription_id IS NULL OR s.id = v_ref.subscription_id)
    LOOP
      SELECT * INTO v_health
        FROM public.subscription_method_health
       WHERE subscription_id = v_sub.id;
      IF v_health.health_state = 'method_missing'
         AND NOT COALESCE(v_health.narrow_activation_gap, false) THEN
        INSERT INTO public.subscription_events (
          subscription_id, event_type, idempotency_key, payload, occurred_at
        )
        VALUES (
          v_sub.id,
          'subscription.payment_method.revoked',
          'method-revoked:' || v_ref.id::text || ':' || v_sub.id::text || ':' || p_idempotency_key,
          jsonb_build_object(
            'methodRefId', v_ref.id,
            'providerKind', v_ref.provider_kind,
            'providerMethodRef', v_ref.provider_method_ref,
            'reason', coalesce(p_reason, 'unspecified')
          ),
          v_event_at
        )
        ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object('paymentMethodRef', jsonb_build_object('id', v_ref.id, 'active', v_ref.active, 'status', v_ref.status));
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_payment_method_ref_deactivate(text, uuid, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_payment_method_ref_deactivate(text, uuid, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_try_schedule_recovery_retry(
  p_case_id uuid,
  p_payment_method_ref text,
  p_requested_at timestamptz DEFAULT now(),
  p_entry text DEFAULT 'recovery_redeem'::text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_case public.subscription_dunning_cases%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_method public.commerce_payment_method_refs%ROWTYPE;
  v_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_bound_token public.subscription_payment_recovery_tokens%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_hint uuid;
  v_event_key text;
  v_prior_event_token_id text;
  v_prior_event_exists boolean := false;
  v_inserted boolean;
BEGIN
  IF p_case_id IS NULL OR NULLIF(btrim(p_payment_method_ref), '') IS NULL
     OR p_requested_at IS NULL OR p_entry IS NULL
     OR p_entry NOT IN ('recovery_redeem', 'method_ref_webhook') THEN
    RAISE EXCEPTION 'subscription_recovery_retry_invalid_input' USING ERRCODE = '22023';
  END IF;
  SELECT subscription_id INTO v_hint FROM public.subscription_dunning_cases WHERE id = p_case_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('scheduled', false, 'reason', 'case_not_found'); END IF;
  SELECT * INTO v_subscription FROM public.subscriptions WHERE id = v_hint FOR UPDATE;
  SELECT * INTO v_case FROM public.subscription_dunning_cases WHERE id = p_case_id FOR UPDATE;
  IF v_case.status <> 'open' OR v_subscription.status <> 'active' THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready');
  END IF;
  SELECT * INTO v_cycle FROM public.subscription_cycles
   WHERE id = v_case.cycle_id AND subscription_id = v_subscription.id FOR UPDATE;
  IF NOT FOUND OR v_cycle.status NOT IN ('retry_scheduled', 'payment_failed') THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'cycle_not_retryable');
  END IF;
  SELECT * INTO v_method FROM public.commerce_payment_method_refs
   WHERE subscription_id = v_subscription.id AND client_id = v_subscription.client_id
     AND provider_method_ref = btrim(p_payment_method_ref) AND active AND status = 'active'
     AND (expires_at IS NULL OR expires_at > now()) ORDER BY updated_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready'); END IF;

  SELECT * INTO v_token FROM public.subscription_payment_recovery_tokens
   WHERE case_id = v_case.id AND subscription_id = v_subscription.id AND client_id = v_subscription.client_id
     AND cycle_id = v_cycle.id AND purpose = 'repair_payment' AND used_at IS NOT NULL
     AND revoked_at IS NULL AND expires_at > p_requested_at
     AND metadata->>'authorizedRetryAttempt' = v_cycle.retry_attempt::text
     AND metadata->>'authorizedMethodRef' = v_method.provider_method_ref
   ORDER BY used_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF v_cycle.paid_at IS NOT NULL OR v_token.id IS NULL OR v_token.expires_at <= greatest(now(), v_cycle.next_retry_at, v_cycle.renewal_quarantined_until)
     OR v_token.order_id IS DISTINCT FROM v_case.order_id
     OR NOT EXISTS (SELECT FROM public.commerce_payment_attempts a
       JOIN public.commerce_payment_intents i ON i.id = a.payment_intent_id AND i.active_attempt_id = a.id
       WHERE i.subscription_cycle_id = v_cycle.id AND i.status = 'failed' AND i.order_id = v_case.order_id
         AND a.id = v_case.failed_payment_attempt_id AND a.status = 'failed'
         AND a.failure_class IN ('soft_retryable', 'soft_retry_delayed', 'indeterminate')
         AND v_token.used_at >= a.updated_at) THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready');
  ELSIF v_method.consent_snapshot->>'recoveryCaseId' IS DISTINCT FROM v_case.id::text
     OR v_token.metadata ? 'scheduledAt' THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'recovery_not_ready');
  END IF;

  v_event_key := 'payment-recovery-retry:' || v_case.id::text;
  IF v_cycle.status = 'payment_failed' OR v_cycle.retry_attempt >= 4 THEN
    v_event_key := v_event_key || ':token:' || v_token.id::text;
  ELSE
    SELECT true, payload->>'recoveryTokenId'
      INTO v_prior_event_exists, v_prior_event_token_id
      FROM public.subscription_events
     WHERE idempotency_key = v_event_key;
    IF COALESCE(v_prior_event_exists, false)
       AND v_prior_event_token_id IS DISTINCT FROM v_token.id::text THEN
      IF NULLIF(v_case.metadata->>'recoveryTokenId', '') IS NOT NULL
         AND v_case.metadata->>'recoveryTokenId' IS DISTINCT FROM v_token.id::text THEN
        SELECT * INTO v_bound_token
          FROM public.subscription_payment_recovery_tokens
         WHERE id = (v_case.metadata->>'recoveryTokenId')::uuid
           AND case_id = v_case.id
         FOR UPDATE;
        IF v_bound_token.id IS NULL
           OR v_bound_token.metadata->>'authorizedRetryAttempt' IS DISTINCT FROM v_cycle.retry_attempt::text
           OR NOT (v_bound_token.metadata ? 'dispatchKey') THEN
          v_event_key := v_event_key || ':token:' || v_token.id::text;
        END IF;
      ELSE
        v_event_key := v_event_key || ':token:' || v_token.id::text;
      END IF;
    END IF;
  END IF;

  INSERT INTO public.subscription_events(subscription_id, cycle_id, event_type, idempotency_key, payload, occurred_at)
  VALUES(v_subscription.id, v_cycle.id, 'subscription.retry_scheduled', v_event_key,
    jsonb_build_object('caseId', v_case.id, 'source', 'subscription.payment_recovery',
      'reason', 'payment_method_recovered', 'entry', p_entry, 'recoveryTokenId', v_token.id), p_requested_at)
  ON CONFLICT(idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;
  v_inserted := FOUND;
  IF NOT v_inserted THEN RETURN jsonb_build_object('scheduled', false, 'reason', 'already_scheduled'); END IF;

  UPDATE public.subscription_payment_recovery_tokens
     SET metadata = metadata || jsonb_build_object('scheduledAt', now(), 'authorizedMethodId', v_method.id),
         updated_at = now()
   WHERE id = v_token.id;
  UPDATE public.subscription_dunning_cases
     SET metadata = metadata || jsonb_build_object(
           'recoveryTokenId', v_token.id,
           'recoveryMethodId', v_method.id,
           'recoveryRetryAttempt', v_cycle.retry_attempt
         ),
         next_retry_at = greatest(now(), p_requested_at, v_cycle.next_retry_at, v_cycle.renewal_quarantined_until),
         updated_at = now()
   WHERE id = v_case.id;
  UPDATE public.subscriptions
     SET payment_method_ref = v_method.provider_method_ref,
         payment_method_kind = v_method.method_kind,
         updated_at = now()
   WHERE id = v_subscription.id;
  UPDATE public.subscription_cycles
     SET status = 'retry_scheduled',
         next_retry_at = greatest(now(), p_requested_at, v_cycle.next_retry_at, v_cycle.renewal_quarantined_until),
         updated_at = now()
   WHERE id = v_cycle.id;

  RETURN jsonb_build_object('scheduled', true, 'entry', p_entry, 'reason', 'ready');
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_try_schedule_recovery_retry(uuid, text, timestamptz, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subscription_try_schedule_recovery_retry(uuid, text, timestamptz, text) TO service_role;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_open_exception_case() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_mode text;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_fulfillment public.commerce_fulfillment_orders%ROWTYPE;
  v_has_any_fulfillment boolean := false;
BEGIN
  IF NEW.reason <> 'fulfillment_exception' OR NEW.status <> 'active' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reason = 'fulfillment_exception' AND OLD.status = 'active' THEN
    RETURN NEW;
  END IF;

  SELECT mode INTO v_mode FROM public.subscription_delivery_alignment_control WHERE singleton = true;
  IF COALESCE(v_mode, 'off') = 'off' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_order FROM public.commerce_orders WHERE id = NEW.order_id;
  IF NOT FOUND OR v_order.mode IS DISTINCT FROM 'subscription_cycle' OR v_order.subscription_cycle_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_cycle FROM public.subscription_cycles WHERE id = v_order.subscription_cycle_id;
  SELECT * INTO v_subscription FROM public.subscriptions WHERE id = v_order.subscription_id FOR UPDATE;
  IF NOT FOUND OR v_subscription.status <> 'active' OR v_cycle.status IS DISTINCT FROM 'paid' THEN
    RETURN NEW;
  END IF;

  FOR v_fulfillment IN
    SELECT * FROM public.commerce_fulfillment_orders
     WHERE order_id = v_order.id
     ORDER BY created_at ASC, id ASC
  LOOP
    v_has_any_fulfillment := true;
    IF v_fulfillment.delivered_at IS NULL THEN
      PERFORM public.subscription_delivery_alignment_upsert_case(
        v_fulfillment.id, v_order.id, v_subscription.id, v_cycle.id,
        v_cycle.cycle_number, v_mode, 'fulfillment_exception', v_subscription.next_cycle_at
      );
    END IF;
  END LOOP;
  IF NOT v_has_any_fulfillment THEN
    PERFORM public.subscription_delivery_alignment_upsert_case(
      NULL, v_order.id, v_subscription.id, v_cycle.id,
      v_cycle.cycle_number, v_mode, 'missing_fulfillment',
      v_subscription.next_cycle_at,
      CASE WHEN v_mode = 'shadow' THEN NULL ELSE 'fulfillment_exception_without_fulfillment' END
    );
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_open_exception_case() FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_resolve_case(
  p_case_id uuid,
  p_resolution text,
  p_note text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_case public.subscription_delivery_alignment_cases%ROWTYPE;
  v_subscription_id uuid;
  v_subscription_status text;
BEGIN
  IF p_case_id IS NULL
     OR p_resolution NOT IN ('operator_confirmed', 'retry_succeeded', 'false_positive')
     OR NULLIF(btrim(p_note), '') IS NULL
  THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_invalid_resolution' USING ERRCODE = '22023';
  END IF;

  SELECT subscription_id INTO v_subscription_id
    FROM public.subscription_delivery_alignment_cases
   WHERE id = p_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_case_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT status INTO v_subscription_status
    FROM public.subscriptions
   WHERE id = v_subscription_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_subscription_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case
    FROM public.subscription_delivery_alignment_cases
   WHERE id = p_case_id
   FOR UPDATE;
  IF v_case.state NOT IN ('protected', 'manual_review') THEN
    RETURN jsonb_build_object('caseId', v_case.id, 'state', v_case.state, 'resolved', false, 'reason', 'not_open');
  END IF;

  IF v_subscription_status IN ('active', 'paused')
     AND EXISTS (
       SELECT 1
         FROM public.commerce_fulfillment_orders outstanding
        WHERE outstanding.order_id = v_case.predecessor_order_id
          AND outstanding.delivered_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.commerce_fulfillment_orders successor
             WHERE successor.replaces_fulfillment_order_id = outstanding.id
          )
     )
  THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_release_would_strand' USING ERRCODE = '22023';
  END IF;

  UPDATE public.subscription_delivery_alignment_cases
     SET state = 'released',
         updated_at = now(),
         metadata = metadata || jsonb_build_object(
           'manualResolution',
           jsonb_build_object('code', p_resolution, 'note', p_note, 'resolvedAt', now())
         )
   WHERE id = v_case.id
   RETURNING * INTO v_case;

  RETURN jsonb_build_object('caseId', v_case.id, 'state', v_case.state, 'resolved', true, 'resolution', p_resolution);
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_resolve_case(uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.subscription_delivery_alignment_resolve_case(uuid, text, text) TO service_role;

CREATE OR REPLACE FUNCTION public.customer_self_service_apply_subscription_action(
  p_auth_user_id uuid,
  p_idempotency_key text,
  p_subscription_id uuid,
  p_action text,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_requested_at timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_anchor_before timestamptz;
  v_response jsonb;
BEGIN
  IF p_action = 'set_pause_resume_date' THEN
    RETURN private.customer_set_pause_resume_date(
      p_auth_user_id, p_idempotency_key, p_subscription_id, COALESCE(p_payload, '{}'::jsonb), p_requested_at
    );
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.subscription_events
    WHERE idempotency_key = p_idempotency_key
      AND event_type = 'subscription.customer_self_service.set_pause_resume_date'
  ) AND EXISTS (
    SELECT 1 FROM public.subscriptions s JOIN public.clients c ON c.id = s.client_id
    WHERE s.id = p_subscription_id AND c.auth_user_id = p_auth_user_id
  ) THEN
    RAISE EXCEPTION 'customer_self_service_conflict';
  END IF;

  IF p_action IN ('slide_next_cycle', 'skip_next_cycle', 'order_now') THEN
    SELECT subscription.next_cycle_at
      INTO v_anchor_before
      FROM public.subscriptions subscription
      JOIN public.clients client ON client.id = subscription.client_id
     WHERE subscription.id = p_subscription_id
       AND client.auth_user_id = p_auth_user_id
     FOR UPDATE OF subscription;
  END IF;

  v_response := public.customer_self_service_apply_action_before_anchor_fence(
    p_auth_user_id, p_idempotency_key, p_subscription_id, p_action, p_payload, p_requested_at
  );

  IF v_response #>> '{subscriptionAction,status}' = 'replayed'
    AND EXISTS (
      SELECT 1 FROM public.subscription_events
      WHERE id = (v_response #>> '{subscriptionAction,eventId}')::uuid
        AND event_type = 'subscription.customer_self_service.set_pause_resume_date'
    )
  THEN
    RAISE EXCEPTION 'customer_self_service_conflict';
  END IF;

  IF v_anchor_before IS NOT NULL
    AND EXISTS (
      SELECT 1
        FROM public.subscriptions subscription
       WHERE subscription.id = p_subscription_id
         AND subscription.next_cycle_at IS DISTINCT FROM v_anchor_before
    )
    AND EXISTS (
      SELECT 1
        FROM public.subscription_cycles cycle
       WHERE cycle.subscription_id = p_subscription_id
         AND cycle.scheduled_at = v_anchor_before
         AND cycle.status IN ('retry_scheduled', 'payment_failed')
    )
  THEN
    RAISE EXCEPTION 'customer_self_service_payment_blocked';
  END IF;

  IF p_action = 'order_now'
    AND v_response #>> '{subscriptionAction,status}' = 'applied'
    AND EXISTS (
      SELECT 1
        FROM public.subscription_delivery_alignment_cases alignment_case
       WHERE alignment_case.subscription_id = p_subscription_id
         AND alignment_case.state IN ('protected', 'manual_review')
    )
  THEN
    RAISE EXCEPTION 'customer_self_service_delivery_alignment_blocked';
  END IF;

  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.customer_self_service_apply_subscription_action(uuid, text, uuid, text, jsonb, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.customer_self_service_apply_subscription_action(uuid, text, uuid, text, jsonb, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_fulfillment_record_tracking_event(
  p_idempotency_key text,
  p_fulfillment_order_id uuid,
  p_status text,
  p_provider_tracking_id text DEFAULT NULL::text,
  p_raw_event jsonb DEFAULT '{}'::jsonb,
  p_actor_user_id uuid DEFAULT NULL::uuid,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $_$
DECLARE
  v_fulfillment public.commerce_fulfillment_orders%ROWTYPE;
  v_existing_operation public.commerce_fulfillment_operations%ROWTYPE;
  v_provider_delivery_time timestamptz;
  v_raw_occurred_at text := nullif(btrim(p_raw_event->>'occurredAt'), '');
BEGIN
  IF p_status = 'delivered'
    AND v_raw_occurred_at ~ '^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$'
  THEN
    BEGIN
      v_provider_delivery_time := v_raw_occurred_at::timestamptz;
    EXCEPTION WHEN OTHERS THEN
      v_provider_delivery_time := NULL;
    END;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'commerce-fulfillment-tracking|' || coalesce(p_idempotency_key, ''),
    0
  ));

  SELECT * INTO v_existing_operation
    FROM public.commerce_fulfillment_operations
   WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF v_existing_operation.fulfillment_order_id IS DISTINCT FROM p_fulfillment_order_id
      OR v_existing_operation.payload->>'status' IS DISTINCT FROM p_status
      OR coalesce(v_existing_operation.payload->>'providerTrackingId', '') IS DISTINCT FROM coalesce(p_provider_tracking_id, '')
    THEN
      RAISE EXCEPTION 'commerce_fulfillment_tracking_idempotency_conflict' USING ERRCODE = '23505';
    END IF;

    SELECT * INTO v_fulfillment
      FROM public.commerce_fulfillment_orders
     WHERE id = v_existing_operation.fulfillment_order_id
     FOR UPDATE;

    IF p_status = 'delivered'
      AND v_provider_delivery_time IS NOT NULL
      AND (v_fulfillment.delivered_at IS NULL OR v_provider_delivery_time < v_fulfillment.delivered_at)
    THEN
      UPDATE public.commerce_fulfillment_orders
         SET delivered_at = LEAST(coalesce(v_fulfillment.delivered_at, v_provider_delivery_time), v_provider_delivery_time),
             updated_at = now()
       WHERE id = v_existing_operation.fulfillment_order_id
       RETURNING * INTO v_fulfillment;
    END IF;

    RETURN jsonb_build_object('contractVersion', 'commerce.fulfillment.v0', 'fulfillmentOrderId', v_existing_operation.fulfillment_order_id, 'orderId', v_existing_operation.order_id, 'status', v_fulfillment.status, 'replayed', true);
  END IF;

  SELECT * INTO v_fulfillment
    FROM public.commerce_fulfillment_orders
   WHERE id = p_fulfillment_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_fulfillment_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_status NOT IN ('in_transit', 'delivered', 'exception') THEN
    RAISE EXCEPTION 'commerce_fulfillment_invalid_tracking_status' USING ERRCODE = '22023';
  END IF;

  IF v_fulfillment.status = 'delivered' THEN
    IF p_status = 'delivered' THEN
      IF v_provider_delivery_time IS NOT NULL
        AND (v_fulfillment.delivered_at IS NULL OR v_provider_delivery_time < v_fulfillment.delivered_at)
      THEN
        UPDATE public.commerce_fulfillment_orders
           SET delivered_at = LEAST(coalesce(v_fulfillment.delivered_at, v_provider_delivery_time), v_provider_delivery_time),
               updated_at = now()
         WHERE id = p_fulfillment_order_id;
      END IF;
      RETURN jsonb_build_object('contractVersion', 'commerce.fulfillment.v0', 'fulfillmentOrderId', p_fulfillment_order_id, 'orderId', v_fulfillment.order_id, 'status', 'delivered', 'replayed', true);
    END IF;
    RAISE EXCEPTION 'commerce_fulfillment_tracking_after_delivered_forbidden' USING ERRCODE = '22023';
  END IF;
  IF p_status IN ('in_transit', 'delivered') AND v_fulfillment.status NOT IN ('handed_over', 'in_transit') THEN
    RAISE EXCEPTION 'commerce_fulfillment_tracking_before_handoff_forbidden' USING ERRCODE = '22023';
  END IF;
  IF p_status = 'exception' AND v_fulfillment.status NOT IN ('label_created', 'handed_over', 'in_transit', 'exception') THEN
    RAISE EXCEPTION 'commerce_fulfillment_tracking_before_label_forbidden' USING ERRCODE = '22023';
  END IF;
  IF p_provider_tracking_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
      FROM public.shipment_external_refs
     WHERE order_id = v_fulfillment.order_id
       AND provider_tracking_id = p_provider_tracking_id
       AND active = true
       AND (fulfillment_order_id IS NULL OR fulfillment_order_id = p_fulfillment_order_id)
  ) THEN
    RAISE EXCEPTION 'commerce_fulfillment_tracking_ref_not_active' USING ERRCODE = '22023';
  END IF;

  UPDATE public.commerce_fulfillment_orders
     SET status = p_status,
         delivered_at = CASE WHEN p_status = 'delivered' THEN coalesce(v_provider_delivery_time, now()) ELSE delivered_at END,
         updated_at = now()
   WHERE id = p_fulfillment_order_id;

  INSERT INTO public.commerce_fulfillment_operations (
    fulfillment_order_id, order_id, operation_type, idempotency_key, actor_user_id, payload
  )
  VALUES (
    p_fulfillment_order_id, v_fulfillment.order_id, 'tracking_event_recorded',
    p_idempotency_key, p_actor_user_id,
    jsonb_build_object('status', p_status, 'providerTrackingId', p_provider_tracking_id, 'rawEvent', coalesce(p_raw_event, '{}'::jsonb), 'metadata', coalesce(p_metadata, '{}'::jsonb))
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  RETURN jsonb_build_object('contractVersion', 'commerce.fulfillment.v0', 'fulfillmentOrderId', p_fulfillment_order_id, 'orderId', v_fulfillment.order_id, 'status', p_status, 'replayed', false);
END;
$_$;

REVOKE ALL ON FUNCTION public.commerce_fulfillment_record_tracking_event(text, uuid, text, text, jsonb, uuid, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_fulfillment_record_tracking_event(text, uuid, text, text, jsonb, uuid, jsonb) TO service_role;
