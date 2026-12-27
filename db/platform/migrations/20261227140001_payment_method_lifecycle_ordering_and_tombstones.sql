-- Event-time ordering, detach tombstones, CAS anti-revival guards, and
-- event-driven revocation notice scanning for stored payment methods.

ALTER TABLE public.payment_method_refs ADD COLUMN last_event_at timestamptz;
ALTER TABLE public.payment_method_refs ADD COLUMN activated_event_at timestamptz;

CREATE TABLE public.payment_method_ref_tombstones (
  provider_kind text NOT NULL CHECK (char_length(btrim(provider_kind)) BETWEEN 1 AND 2147483647),
  provider_method_ref text NOT NULL CHECK (char_length(btrim(provider_method_ref)) BETWEEN 1 AND 2147483647),
  revoked_at timestamptz NOT NULL,
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 2147483647),
  provider_event_id text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_kind, provider_method_ref)
);

ALTER TABLE public.payment_method_ref_tombstones ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_method_ref_tombstones FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_method_ref_tombstones FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_method_ref_tombstones FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_method_ref_tombstones FROM service_role';
END IF; END; $$;

CREATE FUNCTION public.payment_method_ref_record_tombstone(
  p_idempotency_key text,
  p_provider_kind text,
  p_provider_method_ref text,
  p_occurred_at timestamptz,
  p_reason text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  scope_key constant text := 'commerce.payment_method_ref.tombstone';
  v_provider_kind text := btrim(coalesce(p_provider_kind, ''));
  v_provider_method_ref text := btrim(coalesce(p_provider_method_ref, ''));
  v_occurred_at timestamptz := coalesce(p_occurred_at, now());
  v_reason text := coalesce(nullif(btrim(p_reason), ''), 'method_revoked');
  v_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_event_id text := nullif(btrim(coalesce(v_meta->>'providerEventId', '')), '');
  fingerprint text;
  v_is_revoked boolean := v_reason IN ('method_revoked', 'payment_method_detached', 'revoked')
    OR COALESCE(v_meta->>'lifecycleKind', '') = 'method_revoked';
  receipt public.payment_method_ref_receipts;
  existing public.payment_method_refs;
  deactivated_id uuid;
  v_sub record;
  v_health jsonb;
  response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = ''
     OR v_provider_kind = '' OR v_provider_method_ref = '' THEN
    RAISE EXCEPTION 'payment_method_ref_tombstone_invalid_input' USING ERRCODE = '22023';
  END IF;

  fingerprint := md5(concat_ws('|', v_provider_kind, v_provider_method_ref, coalesce(p_occurred_at::text, ''), v_reason));
  SELECT * INTO receipt
    FROM public.payment_method_ref_receipts
   WHERE scope = scope_key AND idempotency_key = p_idempotency_key
   FOR UPDATE;
  IF FOUND THEN
    IF receipt.request_fingerprint IS DISTINCT FROM fingerprint THEN
      RAISE EXCEPTION 'payment_method_ref_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_set(receipt.response_payload, '{tombstone,replayed}', 'true'::jsonb, true);
  END IF;

  -- Level 2 lifecycle lock precedes row/tombstone mutations for this credential.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || v_provider_kind || ':' || v_provider_method_ref, 0)
  );

  INSERT INTO public.payment_method_ref_tombstones (
    provider_kind, provider_method_ref, revoked_at, reason, provider_event_id, metadata
  )
  VALUES (
    v_provider_kind, v_provider_method_ref, v_occurred_at, v_reason, v_event_id, v_meta
  )
  ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE SET
    revoked_at = GREATEST(public.payment_method_ref_tombstones.revoked_at, EXCLUDED.revoked_at),
    reason = CASE
      WHEN EXCLUDED.revoked_at >= public.payment_method_ref_tombstones.revoked_at THEN EXCLUDED.reason
      ELSE public.payment_method_ref_tombstones.reason
    END,
    provider_event_id = COALESCE(EXCLUDED.provider_event_id, public.payment_method_ref_tombstones.provider_event_id),
    metadata = public.payment_method_ref_tombstones.metadata || EXCLUDED.metadata;

  SELECT * INTO existing
    FROM public.payment_method_refs
   WHERE provider_kind = v_provider_kind AND provider_method_ref = v_provider_method_ref
   FOR UPDATE;
  IF FOUND AND (existing.last_event_at IS NULL OR v_occurred_at >= existing.last_event_at) THEN
    UPDATE public.payment_method_refs
       SET active = false,
           status = CASE WHEN status IN ('active', 'pending_verification', 'inactive') THEN 'revoked' ELSE status END,
           deactivated_at = COALESCE(deactivated_at, v_occurred_at),
           last_event_at = GREATEST(last_event_at, v_occurred_at),
           metadata = metadata || jsonb_build_object('deactivationReason', v_reason) || v_meta,
           updated_at = now()
     WHERE id = existing.id
     RETURNING id INTO deactivated_id;

    IF deactivated_id IS NOT NULL AND v_is_revoked THEN
      FOR v_sub IN
        SELECT s.id
          FROM public.subscriptions s
         WHERE s.client_id = existing.client_id
           AND s.status = 'active'
           AND (existing.subscription_id IS NULL OR s.id = existing.subscription_id)
      LOOP
        v_health := public.subscription_method_health_read(v_sub.id);
        IF v_health->>'health_state' = 'method_missing'
           AND NOT COALESCE((v_health->>'narrow_activation_gap')::boolean, false) THEN
          INSERT INTO public.subscription_events (
            subscription_id, event_type, idempotency_key, payload, occurred_at
          )
          VALUES (
            v_sub.id,
            'subscription.payment_method.revoked',
            'method-revoked:' || deactivated_id::text || ':' || p_idempotency_key,
            jsonb_build_object(
              'methodRefId', deactivated_id,
              'providerKind', v_provider_kind,
              'providerMethodRef', v_provider_method_ref,
              'reason', v_reason
            ),
            v_occurred_at
          )
          ON CONFLICT (subscription_id, idempotency_key) DO NOTHING;
        END IF;
      END LOOP;
    END IF;
  END IF;

  response := jsonb_build_object(
    'tombstone',
    jsonb_build_object(
      'providerKind', v_provider_kind,
      'providerMethodRef', v_provider_method_ref,
      'revokedAt', v_occurred_at,
      'deactivatedMethodId', deactivated_id,
      'replayed', false
    )
  );
  INSERT INTO public.payment_method_ref_receipts (scope, idempotency_key, request_fingerprint, response_payload)
  VALUES (scope_key, p_idempotency_key, fingerprint, response);

  RETURN response;
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_method_ref_upsert(
 p_idempotency_key text,p_client_id uuid,p_subscription_id uuid,p_provider_kind text,p_method_kind text,
 p_provider_customer_ref text,p_provider_method_ref text,p_provider_mandate_ref text,p_status text,p_active boolean,
 p_expires_at timestamptz,p_consent_snapshot jsonb,p_raw_provider_payload jsonb
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  scope_key constant text := 'commerce.payment_method_ref.upsert';
  fingerprint text;
  receipt public.payment_method_ref_receipts;
  existing public.payment_method_refs;
  tombstone public.payment_method_ref_tombstones;
  method public.payment_method_refs;
  v_event_at_text text;
  v_event_at timestamptz;
  v_status text;
  v_active boolean;
  v_expires_at timestamptz;
  v_deactivated_at timestamptz;
  v_client_id uuid;
  v_subscription_id uuid;
  v_method_kind text;
  v_customer_ref text;
  v_mandate_ref text;
  v_raw_payload jsonb;
  v_stale boolean := false;
  v_is_group_method boolean := false;
  v_defer_account_sibling_check boolean := false;
  inserted boolean;
  response jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR btrim(p_idempotency_key) = '' OR p_client_id IS NULL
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

  fingerprint := md5(concat_ws(
    '|',
    p_client_id::text,
    coalesce(p_subscription_id::text, ''),
    btrim(p_provider_kind),
    p_method_kind,
    coalesce(p_provider_customer_ref, ''),
    btrim(p_provider_method_ref),
    coalesce(p_provider_mandate_ref, ''),
    p_status,
    p_active::text,
    coalesce(p_expires_at::text, '')
  ));
  SELECT * INTO receipt
    FROM public.payment_method_ref_receipts
   WHERE scope = scope_key AND idempotency_key = p_idempotency_key
   FOR UPDATE;
  IF FOUND THEN
    IF receipt.request_fingerprint IS DISTINCT FROM fingerprint THEN
      RAISE EXCEPTION 'payment_method_ref_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_set(receipt.response_payload, '{paymentMethodRef,replayed}', 'true'::jsonb, true);
  END IF;

  IF p_active AND p_subscription_id IS NULL THEN
    -- Level 1 scope lock: serialize account rotations and capture binding before method locks.
    PERFORM 1 FROM public.clients WHERE id = p_client_id FOR NO KEY UPDATE;
  ELSIF p_active AND p_subscription_id IS NOT NULL THEN
    -- Level 1 scope lock: serialize concurrent first-time or rotating upserts on the subscription.
    PERFORM pg_advisory_xact_lock(
      hashtextextended('payment-method-subscription:' || p_subscription_id::text, 0)
    );
  END IF;

  -- Level 2 lifecycle lock: serialize with tombstones/deactivations even before a method row exists.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || btrim(p_provider_kind) || ':' || btrim(p_provider_method_ref), 0)
  );

  IF p_active AND p_subscription_id IS NOT NULL THEN
    -- Level 3 row locks: lock existing subscription siblings in primary-key order.
    PERFORM 1 FROM public.payment_method_refs WHERE subscription_id = p_subscription_id ORDER BY id FOR UPDATE;
  END IF;

  SELECT * INTO existing
    FROM public.payment_method_refs
   WHERE provider_kind = btrim(p_provider_kind) AND provider_method_ref = btrim(p_provider_method_ref)
   FOR UPDATE;

  SELECT * INTO tombstone
    FROM public.payment_method_ref_tombstones
   WHERE provider_kind = btrim(p_provider_kind) AND provider_method_ref = btrim(p_provider_method_ref);

  v_client_id := p_client_id;
  v_subscription_id := p_subscription_id;
  v_method_kind := p_method_kind;
  v_customer_ref := p_provider_customer_ref;
  v_mandate_ref := p_provider_mandate_ref;
  v_status := p_status;
  v_active := p_active;
  v_expires_at := p_expires_at;
  v_raw_payload := coalesce(p_raw_provider_payload, '{}'::jsonb);
  v_deactivated_at := CASE WHEN p_active THEN NULL ELSE coalesce(existing.deactivated_at, now()) END;

  -- Event-time monotonicity on the same method row: preserve newer metadata before terminal guards.
  IF existing.id IS NOT NULL
     AND existing.last_event_at IS NOT NULL
     AND v_event_at IS NOT NULL
     AND v_event_at < existing.last_event_at THEN
    v_stale := true;
    v_client_id := existing.client_id;
    v_subscription_id := existing.subscription_id;
    v_method_kind := existing.method_kind;
    v_customer_ref := existing.provider_customer_ref;
    v_mandate_ref := existing.provider_mandate_ref;
    v_status := existing.status;
    v_active := existing.active;
    v_expires_at := existing.expires_at;
    v_deactivated_at := existing.deactivated_at;
    v_raw_payload := existing.raw_provider_payload;
  END IF;

  -- Guards, sibling ordering, and subscription rotation run only when this event is not stale.
  IF NOT v_stale THEN
    -- Tombstone guard: a detach arriving before or after an older registration blocks activation.
    IF tombstone.provider_method_ref IS NOT NULL
       AND (v_event_at IS NULL OR tombstone.revoked_at >= v_event_at) THEN
      v_status := 'revoked';
      v_active := false;
      v_deactivated_at := COALESCE(v_deactivated_at, tombstone.revoked_at);
    -- CAS anti-revival: a revoked or deactivated row cannot be revived by upsert or late metadata refresh.
    ELSIF existing.id IS NOT NULL
          AND NOT existing.active
          AND existing.status IN ('revoked', 'inactive')
          AND (v_active OR v_status = 'active') THEN
      v_status := existing.status;
      v_active := false;
      v_deactivated_at := COALESCE(v_deactivated_at, now());
    END IF;

    -- Sibling event-time ordering: an older setup event must not displace or resurrect after a newer active/activated sibling.
    IF v_active AND v_event_at IS NOT NULL THEN
      IF p_subscription_id IS NULL THEN
        v_is_group_method := existing.id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.subscription_purchase_groups g
           WHERE g.payment_method_ref_id = existing.id
        );
        v_defer_account_sibling_check := NOT v_is_group_method
          AND v_method_kind = 'card'
          AND starts_with(p_idempotency_key, 'provider-webhook:' || btrim(p_provider_kind) || ':')
          AND right(p_idempotency_key, length(':method-ref')) = ':method-ref';
      END IF;
      IF (
        p_subscription_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM public.payment_method_refs sibling
           WHERE sibling.id IS DISTINCT FROM existing.id
             AND sibling.subscription_id = p_subscription_id
             AND (
               (sibling.active AND sibling.last_event_at IS NOT NULL AND sibling.last_event_at > v_event_at)
               OR (sibling.activated_event_at IS NOT NULL AND sibling.activated_event_at > v_event_at)
             )
        )
      ) OR (
        p_subscription_id IS NULL AND NOT v_is_group_method AND NOT v_defer_account_sibling_check AND EXISTS (
          SELECT 1 FROM public.payment_method_refs sibling
           WHERE sibling.id IS DISTINCT FROM existing.id
             AND sibling.client_id = p_client_id
             AND sibling.subscription_id IS NULL
             AND (
               (sibling.active AND sibling.last_event_at IS NOT NULL AND sibling.last_event_at > v_event_at)
               OR (sibling.activated_event_at IS NOT NULL AND sibling.activated_event_at > v_event_at)
             )
             AND NOT EXISTS (
               SELECT 1 FROM public.subscription_purchase_groups g
                WHERE g.payment_method_ref_id = sibling.id
             )
        )
      ) THEN
        v_status := 'inactive';
        v_active := false;
        v_deactivated_at := COALESCE(v_deactivated_at, now());
      END IF;
    END IF;

    IF v_active AND v_subscription_id IS NOT NULL THEN
      -- The unique active subscription index requires rotating before insert.
      UPDATE public.payment_method_refs
         SET active = false,
             deactivated_at = COALESCE(deactivated_at, now()),
             updated_at = now()
       WHERE id IS DISTINCT FROM existing.id
         AND subscription_id = v_subscription_id;
    END IF;
  END IF;

  INSERT INTO public.payment_method_refs (
    client_id, subscription_id, provider_kind, method_kind, provider_customer_ref, provider_method_ref,
    provider_mandate_ref, status, active, expires_at, consent_snapshot, raw_provider_payload,
    deactivated_at, last_event_at, activated_event_at
  )
  VALUES (
    v_client_id, v_subscription_id, btrim(p_provider_kind), v_method_kind, v_customer_ref, btrim(p_provider_method_ref),
    v_mandate_ref, v_status, v_active, v_expires_at, coalesce(p_consent_snapshot, '{}'::jsonb), v_raw_payload,
    v_deactivated_at, v_event_at, CASE WHEN NOT v_stale AND v_active THEN v_event_at ELSE NULL END
  )
  ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE SET
    client_id = excluded.client_id,
    subscription_id = excluded.subscription_id,
    method_kind = excluded.method_kind,
    provider_customer_ref = excluded.provider_customer_ref,
    provider_mandate_ref = excluded.provider_mandate_ref,
    status = excluded.status,
    active = excluded.active,
    expires_at = excluded.expires_at,
    consent_snapshot = CASE
      WHEN v_stale THEN public.payment_method_refs.consent_snapshot
      ELSE public.payment_method_refs.consent_snapshot || excluded.consent_snapshot
    END,
    raw_provider_payload = excluded.raw_provider_payload,
    updated_at = now(),
    deactivated_at = CASE
      WHEN excluded.active THEN NULL
      ELSE COALESCE(public.payment_method_refs.deactivated_at, excluded.deactivated_at)
    END,
    last_event_at = GREATEST(public.payment_method_refs.last_event_at, excluded.last_event_at),
    activated_event_at = CASE
      WHEN v_stale THEN public.payment_method_refs.activated_event_at
      WHEN excluded.active THEN GREATEST(public.payment_method_refs.activated_event_at, excluded.activated_event_at)
      ELSE public.payment_method_refs.activated_event_at
    END
  RETURNING xmax = 0 INTO inserted;

  SELECT * INTO method
    FROM public.payment_method_refs
   WHERE provider_kind = btrim(p_provider_kind) AND provider_method_ref = btrim(p_provider_method_ref);

  response := jsonb_build_object(
    'paymentMethodRef',
    jsonb_build_object(
      'id', method.id,
      'clientId', method.client_id,
      'subscriptionId', method.subscription_id,
      'providerKind', method.provider_kind,
      'methodKind', method.method_kind,
      'providerMethodRef', method.provider_method_ref,
      'status', method.status,
      'active', method.active,
      'replayed', NOT inserted
    )
  );
  INSERT INTO public.payment_method_ref_receipts (scope, idempotency_key, request_fingerprint, response_payload)
  VALUES (scope_key, p_idempotency_key, fingerprint, response);

  IF NOT v_stale AND method.active AND method.subscription_id IS NULL THEN
    -- Bind the captured method in the same transaction as its verified receipt.
    IF method.method_kind = 'card' AND starts_with(p_idempotency_key, 'provider-webhook:' || method.provider_kind || ':')
       AND right(p_idempotency_key, length(':method-ref')) = ':method-ref' THEN
      UPDATE public.subscription_purchase_groups g
         SET payment_method_ref_id = method.id
        FROM public.payment_provider_attempt_evidence e
        JOIN public.commerce_settlement_intents i ON i.id = e.settlement_intent_id
       WHERE e.provider = method.provider_kind
         AND e.provider_event_id = substr(
               left(p_idempotency_key, -length(':method-ref')),
               length('provider-webhook:' || method.provider_kind || ':') + 1
             )
         AND e.signature_verified AND e.event_type = 'payment.succeeded'
         AND i.channel_key = method.provider_kind AND i.order_id = g.order_id
         AND g.payment_method_ref_id IS NULL AND g.purchase_facts IS NULL
         AND public.commerce_checkout_offline_card_method(i.id) = method.provider_method_ref;
    END IF;
    -- A group refresh is independent of the customer's ordinary default.
    IF NOT EXISTS (SELECT 1 FROM public.subscription_purchase_groups WHERE payment_method_ref_id = method.id) THEN
      IF v_defer_account_sibling_check AND v_event_at IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.payment_method_refs sibling
         WHERE sibling.id <> method.id
           AND sibling.client_id = method.client_id
           AND sibling.subscription_id IS NULL
           AND (
             (sibling.active AND sibling.last_event_at IS NOT NULL AND sibling.last_event_at > v_event_at)
             OR (sibling.activated_event_at IS NOT NULL AND sibling.activated_event_at > v_event_at)
           )
           AND NOT EXISTS (
             SELECT 1 FROM public.subscription_purchase_groups g
              WHERE g.payment_method_ref_id = sibling.id
           )
      ) THEN
        UPDATE public.payment_method_refs
           SET status = 'inactive',
               active = false,
               deactivated_at = COALESCE(existing.deactivated_at, now()),
               activated_event_at = existing.activated_event_at,
               updated_at = now()
         WHERE id = method.id
        RETURNING * INTO method;
        response := jsonb_set(
          jsonb_set(response, '{paymentMethodRef,status}', to_jsonb(method.status), true),
          '{paymentMethodRef,active}', to_jsonb(method.active), true
        );
        UPDATE public.payment_method_ref_receipts
           SET response_payload = response
         WHERE scope = scope_key AND idempotency_key = p_idempotency_key;
      ELSE
        UPDATE public.payment_method_refs
           SET active = false,
               deactivated_at = COALESCE(deactivated_at, now()),
               updated_at = now()
         WHERE id <> method.id AND client_id = method.client_id AND subscription_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM public.subscription_purchase_groups g
              WHERE g.payment_method_ref_id = payment_method_refs.id
           );
      END IF;
    END IF;
  END IF;

  RETURN response;
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_method_ref_deactivate(p_idempotency_key text,p_method_ref_id uuid,p_reason text,p_metadata jsonb DEFAULT '{}')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  method public.payment_method_refs;
  v_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
  v_event_at_text text := nullif(btrim(coalesce(v_meta->>'occurredAt', '')), '');
  v_event_at timestamptz := now();
  v_is_revoked boolean;
  v_event_id text := nullif(btrim(coalesce(v_meta->>'providerEventId', '')), '');
  v_sub record;
  v_health jsonb;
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

  SELECT * INTO method
    FROM public.payment_method_refs
   WHERE id = p_method_ref_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE = '22023';
  END IF;

  -- Level 2 lifecycle lock precedes Level 3 UPDATE on payment_method_refs.
  PERFORM pg_advisory_xact_lock(
    hashtextextended('payment-method-lifecycle:' || method.provider_kind || ':' || method.provider_method_ref, 0)
  );

  UPDATE public.payment_method_refs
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
   RETURNING * INTO method;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment_method_ref_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_is_revoked THEN
    INSERT INTO public.payment_method_ref_tombstones (
      provider_kind, provider_method_ref, revoked_at, reason, provider_event_id, metadata
    )
    VALUES (
      method.provider_kind, method.provider_method_ref, coalesce(method.deactivated_at, v_event_at),
      coalesce(nullif(btrim(p_reason), ''), 'method_revoked'), v_event_id, v_meta
    )
    ON CONFLICT (provider_kind, provider_method_ref) DO UPDATE SET
      revoked_at = GREATEST(public.payment_method_ref_tombstones.revoked_at, EXCLUDED.revoked_at),
      provider_event_id = COALESCE(EXCLUDED.provider_event_id, public.payment_method_ref_tombstones.provider_event_id),
      metadata = public.payment_method_ref_tombstones.metadata || EXCLUDED.metadata;

    FOR v_sub IN
      SELECT s.id
        FROM public.subscriptions s
       WHERE s.client_id = method.client_id
         AND s.status = 'active'
         AND (method.subscription_id IS NULL OR s.id = method.subscription_id)
    LOOP
      v_health := public.subscription_method_health_read(v_sub.id);
      IF v_health->>'health_state' = 'method_missing'
         AND NOT COALESCE((v_health->>'narrow_activation_gap')::boolean, false) THEN
        INSERT INTO public.subscription_events (
          subscription_id, event_type, idempotency_key, payload, occurred_at
        )
        VALUES (
          v_sub.id,
          'subscription.payment_method.revoked',
          'method-revoked:' || method.id::text || ':' || p_idempotency_key,
          jsonb_build_object(
            'methodRefId', method.id,
            'providerKind', method.provider_kind,
            'providerMethodRef', method.provider_method_ref,
            'reason', coalesce(p_reason, 'unspecified')
          ),
          v_event_at
        )
        ON CONFLICT (subscription_id, idempotency_key) DO NOTHING;
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'paymentMethodRef',
    jsonb_build_object('id', method.id, 'active', method.active, 'status', method.status)
  );
END;
$$;

-- Keyset-paged service scan for active method-missing subscriptions whose payment
-- method was revoked via event, including renewals inside or outside the normal window.
CREATE FUNCTION public.dunning_lifecycle_scan_revoked_method_notices_service(
  p_limit integer,
  p_after_next_cycle_at timestamptz,
  p_after_subscription_id uuid
)
RETURNS TABLE (
  subscription_id uuid,
  client_id uuid,
  next_cycle_at timestamptz,
  health_state text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.id AS subscription_id, s.client_id, s.next_cycle_at, m.health_state
    FROM public.subscriptions s
    JOIN LATERAL pg_catalog.jsonb_to_record(
      CASE
        WHEN public.subscription_method_uses_recorded_refs(s.id) THEN public.subscription_method_health_read(s.id)
        ELSE (SELECT pg_catalog.to_jsonb(legacy) FROM public.subscription_method_states legacy WHERE legacy.subscription_id = s.id)
      END
    ) m(health_state text, narrow_activation_gap boolean) ON true
   WHERE s.status = 'active'
     AND NOT m.narrow_activation_gap
     AND m.health_state = 'method_missing'
     AND s.next_cycle_at > pg_catalog.now()
     AND NOT EXISTS (
       SELECT 1 FROM public.subscription_dunning_cases d
        WHERE d.subscription_id = s.id AND d.status = 'open'
     )
     AND EXISTS (
       SELECT 1 FROM public.subscription_events e
        WHERE e.subscription_id = s.id AND e.event_type = 'subscription.payment_method.revoked'
     )
     AND (p_after_next_cycle_at IS NULL OR (s.next_cycle_at, s.id) > (p_after_next_cycle_at, p_after_subscription_id))
   ORDER BY s.next_cycle_at, s.id
   LIMIT least(greatest(coalesce(p_limit, 1), 1), 100);
$$;

REVOKE ALL ON FUNCTION public.payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.dunning_lifecycle_scan_revoked_method_notices_service(integer,timestamptz,uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb), public.dunning_lifecycle_scan_revoked_method_notices_service(integer,timestamptz,uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb), public.dunning_lifecycle_scan_revoked_method_notices_service(integer,timestamptz,uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_method_ref_record_tombstone(text,text,text,timestamptz,text,jsonb), public.dunning_lifecycle_scan_revoked_method_notices_service(integer,timestamptz,uuid) TO service_role';
END IF; END; $$;
