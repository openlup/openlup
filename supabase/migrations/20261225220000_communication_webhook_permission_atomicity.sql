-- Atomic newsletter webhook processing, permission event chronology & tie-breaking,
-- advisory locking for no-row concurrency, and sync outbox pre-dispatch verification.

CREATE OR REPLACE FUNCTION public.communication_record_permission_event(
  p_contact_id uuid,
  p_purpose text,
  p_state text,
  p_source text,
  p_source_ref jsonb DEFAULT '{}'::jsonb,
  p_reason text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_captured_at timestamp with time zone DEFAULT now(),
  p_create_sync_event boolean DEFAULT true
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_existing public.communication_permissions%ROWTYPE;
  v_event_id uuid;
  v_outbox_event text;
  v_is_legacy_backfill boolean;
  v_should_update_current boolean;
  v_source text := btrim(coalesce(p_source, ''));
  v_effective_captured_at timestamptz := LEAST(COALESCE(p_captured_at, now()), now());
  v_origin_provider_kind text := nullif(btrim(coalesce(
    p_metadata->>'originProviderKind',
    p_source_ref->>'providerKind',
    ''
  )), '');
  v_origin_provider_event_id text := nullif(btrim(coalesce(
    p_metadata->>'originProviderEventId',
    p_source_ref->>'providerEventId',
    ''
  )), '');
BEGIN
  IF p_contact_id IS NULL
    OR p_purpose NOT IN ('transactional', 'tester_program', 'marketing_launch_offer', 'marketing_newsletter', 'subscription_dunning', 'admin_notification')
    OR p_state NOT IN ('unknown', 'granted', 'denied', 'suppressed')
    OR v_source = '' THEN
    RAISE EXCEPTION 'communication_invalid_permission_event' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('communication.permission:' || p_contact_id::text || ':' || p_purpose, 0)
  );

  INSERT INTO public.communication_permission_events (
    contact_id, purpose, state, source, source_ref, reason, metadata, captured_at
  )
  VALUES (
    p_contact_id, p_purpose, p_state, v_source, coalesce(p_source_ref, '{}'::jsonb),
    p_reason, coalesce(p_metadata, '{}'::jsonb), v_effective_captured_at
  )
  RETURNING id INTO v_event_id;

  SELECT * INTO v_existing
    FROM public.communication_permissions
   WHERE contact_id = p_contact_id
     AND channel = 'email'
     AND purpose = p_purpose
   FOR UPDATE;

  v_is_legacy_backfill := v_source IN (
    'legacy_testers_backfill',
    'legacy_waitlist_inferred',
    'legacy_client_consents_backfill'
  );

  IF NOT FOUND THEN
    v_should_update_current := true;
  ELSIF v_is_legacy_backfill THEN
    v_should_update_current :=
      public.communication_state_rank(p_state) >= public.communication_state_rank(v_existing.state);
  ELSIF v_source = 'newsletter_provider_webhook'
    AND p_state = 'granted'
    AND v_existing.state = 'suppressed' THEN
    -- A provider webhook subscribe must never lift a durable suppression.
    v_should_update_current := false;
  ELSIF v_effective_captured_at < v_existing.captured_at THEN
    v_should_update_current := false;
  ELSIF v_effective_captured_at = v_existing.captured_at THEN
    -- On equal timestamps, higher precedence (suppressed > denied > granted > unknown) wins.
    v_should_update_current :=
      public.communication_state_rank(p_state) >= public.communication_state_rank(v_existing.state);
  ELSE
    v_should_update_current := true;
  END IF;

  IF v_should_update_current THEN
    INSERT INTO public.communication_permissions (
      contact_id, purpose, state, source, source_ref, reason, metadata, captured_at
    )
    VALUES (
      p_contact_id, p_purpose, p_state, v_source, coalesce(p_source_ref, '{}'::jsonb),
      p_reason, coalesce(p_metadata, '{}'::jsonb), v_effective_captured_at
    )
    ON CONFLICT (contact_id, channel, purpose) DO UPDATE
      SET state = EXCLUDED.state,
          source = EXCLUDED.source,
          source_ref = EXCLUDED.source_ref,
          reason = EXCLUDED.reason,
          metadata = EXCLUDED.metadata,
          captured_at = EXCLUDED.captured_at,
          updated_at = now();

    IF p_create_sync_event
      AND p_purpose IN ('marketing_launch_offer', 'marketing_newsletter')
      AND p_state IN ('granted', 'denied', 'suppressed') THEN
      v_outbox_event := CASE
        WHEN p_state = 'granted' THEN 'subscribe'
        WHEN p_state = 'suppressed' THEN 'suppress'
        ELSE 'unsubscribe'
      END;

      INSERT INTO public.communication_sync_outbox (
        contact_id, event_type, purpose, payload, origin_provider_kind, origin_provider_event_id
      )
      VALUES (
        p_contact_id, v_outbox_event, p_purpose,
        jsonb_build_object(
          'permissionEventId', v_event_id,
          'state', p_state,
          'source', v_source,
          'sourceRef', coalesce(p_source_ref, '{}'::jsonb)
        ),
        v_origin_provider_kind,
        v_origin_provider_event_id
      );
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'permissionEventId', v_event_id,
    'contactId', p_contact_id,
    'applied', v_should_update_current
  );
END;
$$;

REVOKE ALL ON FUNCTION public.communication_record_permission_event(
  uuid, text, text, text, jsonb, text, jsonb, timestamp with time zone, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.communication_record_permission_event(
  uuid, text, text, text, jsonb, text, jsonb, timestamp with time zone, boolean
) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.communication_record_permission_event(uuid, text, text, text, jsonb, text, jsonb, timestamp with time zone, boolean) FROM openlup_mcp_reader';
  END IF;
END; $$;

CREATE OR REPLACE FUNCTION public.communication_process_newsletter_webhook_event(
  p_provider_kind text,
  p_provider_event_id text,
  p_event_type text,
  p_email text DEFAULT NULL::text,
  p_remote_profile_id text DEFAULT NULL::text,
  p_remote_list_id text DEFAULT NULL::text,
  p_purpose text DEFAULT NULL::text,
  p_purposes text[] DEFAULT NULL::text[],
  p_state text DEFAULT NULL::text,
  p_reason text DEFAULT NULL::text,
  p_occurred_at timestamp with time zone DEFAULT NULL::timestamp with time zone,
  p_payload jsonb DEFAULT '{}'::jsonb,
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_processing_status text DEFAULT 'received'::text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_provider_kind text := btrim(coalesce(p_provider_kind, ''));
  v_provider_event_id text := btrim(coalesce(p_provider_event_id, ''));
  v_email text := nullif(public.communication_normalize_email(p_email), '');
  v_remote_profile_id text := nullif(btrim(coalesce(p_remote_profile_id, '')), '');
  v_remote_list_id text := nullif(btrim(coalesce(p_remote_list_id, '')), '');
  v_existing_event public.communication_provider_events%ROWTYPE;
  v_event_id uuid;
  v_contact_id uuid;
  v_purposes text[];
  v_target_purpose text;
  v_ignore_reason text;
  v_effective_at timestamptz;
  v_perm_result jsonb;
  v_perm_applied boolean;
  v_profile_status text;
  v_event_meta jsonb := coalesce(p_metadata, '{}'::jsonb);
BEGIN
  IF v_provider_kind = ''
    OR v_provider_event_id = ''
    OR p_event_type NOT IN ('subscribe', 'unsubscribe', 'suppress', 'complaint', 'bounce', 'email_change', 'profile_update', 'ignored')
    OR (p_purpose IS NOT NULL AND p_purpose NOT IN ('marketing_launch_offer', 'marketing_newsletter'))
    OR (p_state IS NOT NULL AND p_state NOT IN ('unknown', 'granted', 'denied', 'suppressed'))
    OR p_processing_status NOT IN ('received', 'processed', 'ignored', 'failed') THEN
    RAISE EXCEPTION 'communication_invalid_provider_event' USING ERRCODE = '22023';
  END IF;

  IF p_purposes IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
        FROM unnest(p_purposes) AS item(purpose)
       WHERE item.purpose IS NULL
          OR item.purpose NOT IN ('marketing_launch_offer', 'marketing_newsletter')
    ) THEN
      RAISE EXCEPTION 'communication_invalid_provider_event' USING ERRCODE = '22023';
    END IF;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtextextended('communication.provider_event:' || v_provider_kind || ':' || v_provider_event_id, 0)
  );

  SELECT *
    INTO v_existing_event
    FROM public.communication_provider_events
   WHERE provider_kind = v_provider_kind
     AND provider_event_id = v_provider_event_id
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing_event.processing_status IN ('processed', 'ignored') THEN
      RETURN jsonb_build_object(
        'providerEventId', v_existing_event.id,
        'contactId', v_existing_event.contact_id,
        'replayed', true,
        'status', v_existing_event.processing_status
      );
    END IF;
    v_event_id := v_existing_event.id;
    v_contact_id := v_existing_event.contact_id;
  END IF;

  IF v_contact_id IS NULL THEN
    IF v_email IS NOT NULL THEN
      v_contact_id := public.communication_touch_contact(
        v_email,
        NULL,
        NULL,
        'active',
        jsonb_build_object('source', 'provider_event', 'providerKind', v_provider_kind)
      );
    ELSIF v_remote_profile_id IS NOT NULL THEN
      SELECT profile.contact_id INTO v_contact_id
        FROM public.communication_provider_profiles profile
       WHERE profile.provider_kind = v_provider_kind
         AND profile.remote_profile_id = v_remote_profile_id
       ORDER BY profile.updated_at DESC
       LIMIT 1;
    END IF;
  END IF;

  IF v_event_id IS NULL THEN
    INSERT INTO public.communication_provider_events (
      provider_kind, provider_event_id, event_type, contact_id, normalized_email,
      remote_profile_id, purpose, state, processing_status, raw_payload, metadata
    )
    VALUES (
      v_provider_kind, v_provider_event_id, p_event_type, v_contact_id, v_email,
      v_remote_profile_id, p_purpose, p_state,
      'received', coalesce(p_payload, '{}'::jsonb), v_event_meta
    )
    RETURNING id INTO v_event_id;
  ELSIF v_existing_event.contact_id IS NULL AND v_contact_id IS NOT NULL THEN
    UPDATE public.communication_provider_events
       SET contact_id = v_contact_id
     WHERE id = v_event_id;
  END IF;

  IF p_state = 'granted' AND (p_occurred_at IS NULL OR p_occurred_at > now()) THEN
    v_ignore_reason := 'provider_subscribe_missing_or_future_timestamp';
  END IF;

  IF p_processing_status = 'ignored'
    OR p_state IS NULL
    OR v_contact_id IS NULL
    OR v_ignore_reason IS NOT NULL THEN
    UPDATE public.communication_provider_events
       SET processing_status = 'ignored',
           processed_at = now(),
           metadata = public.communication_provider_events.metadata
             || jsonb_build_object('reason', coalesce(v_ignore_reason, p_reason, 'ignored'))
     WHERE id = v_event_id;

    RETURN jsonb_build_object(
      'providerEventId', v_event_id,
      'contactId', v_contact_id,
      'replayed', false,
      'status', 'ignored',
      'reason', coalesce(v_ignore_reason, p_reason)
    );
  END IF;

  IF p_purposes IS NOT NULL AND cardinality(p_purposes) > 0 THEN
    SELECT array_agg(elem ORDER BY ord)
      INTO v_purposes
      FROM (
        SELECT DISTINCT ON (val) val AS elem, min(idx) AS ord
          FROM unnest(p_purposes) WITH ORDINALITY AS t(val, idx)
         GROUP BY val
      ) dedup;
  ELSIF p_purpose IS NOT NULL THEN
    v_purposes := ARRAY[p_purpose];
  ELSE
    v_purposes := ARRAY['marketing_launch_offer', 'marketing_newsletter'];
  END IF;

  v_effective_at := LEAST(COALESCE(p_occurred_at, now()), now());

  FOREACH v_target_purpose IN ARRAY v_purposes LOOP
    v_perm_result := public.communication_record_permission_event(
      v_contact_id,
      v_target_purpose,
      p_state,
      'newsletter_provider_webhook',
      jsonb_build_object(
        'providerKind', v_provider_kind,
        'providerEventId', v_provider_event_id
      ),
      p_reason,
      v_event_meta || jsonb_build_object(
        'source', 'newsletter_provider_webhook',
        'actorType', 'provider_webhook',
        'captureMethod', 'newsletter_webhook',
        'originProviderKind', v_provider_kind,
        'originProviderEventId', v_provider_event_id,
        'providerKind', v_provider_kind,
        'providerEventId', v_provider_event_id,
        'remoteProfileId', v_remote_profile_id,
        'remoteListId', v_remote_list_id
      ),
      v_effective_at,
      true
    );

    v_perm_applied := coalesce((v_perm_result->>'applied')::boolean, false);
    IF v_remote_profile_id IS NOT NULL AND v_perm_applied THEN
      v_profile_status := CASE
        WHEN p_state = 'suppressed' THEN 'suppressed'
        WHEN p_state = 'denied' THEN 'unsubscribed'
        ELSE 'active'
      END;

      INSERT INTO public.communication_provider_profiles (
        contact_id, provider_kind, purpose, remote_profile_id, remote_list_id, remote_email, status, metadata
      )
      VALUES (
        v_contact_id, v_provider_kind, v_target_purpose, v_remote_profile_id, v_remote_list_id,
        v_email, v_profile_status, v_event_meta
      )
      ON CONFLICT (
        provider_kind,
        remote_profile_id,
        purpose,
        (coalesce(remote_list_id, ''))
      ) WHERE remote_profile_id IS NOT NULL DO UPDATE
        SET contact_id = EXCLUDED.contact_id,
            remote_email = EXCLUDED.remote_email,
            status = EXCLUDED.status,
            metadata = public.communication_provider_profiles.metadata || EXCLUDED.metadata,
            updated_at = now();
    END IF;
  END LOOP;

  UPDATE public.communication_provider_events
     SET processing_status = 'processed',
         processed_at = now(),
         metadata = public.communication_provider_events.metadata
           || jsonb_build_object('localState', p_state, 'reason', p_reason)
   WHERE id = v_event_id;

  RETURN jsonb_build_object(
    'providerEventId', v_event_id,
    'contactId', v_contact_id,
    'replayed', false,
    'status', 'processed',
    'localState', p_state
  );
END;
$$;

REVOKE ALL ON FUNCTION public.communication_process_newsletter_webhook_event(
  text, text, text, text, text, text, text, text[], text, text, timestamp with time zone, jsonb, jsonb, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.communication_process_newsletter_webhook_event(
  text, text, text, text, text, text, text, text[], text, text, timestamp with time zone, jsonb, jsonb, text
) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.communication_process_newsletter_webhook_event(text, text, text, text, text, text, text, text[], text, text, timestamp with time zone, jsonb, jsonb, text) FROM openlup_mcp_reader';
  END IF;
END; $$;

CREATE OR REPLACE FUNCTION public.communication_can_dispatch_marketing_sync(
  p_outbox_id uuid,
  p_claim_token uuid
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.communication_sync_outbox outbox
      JOIN public.communication_permissions perms
        ON perms.contact_id = outbox.contact_id
       AND perms.channel = 'email'
       AND perms.purpose = outbox.purpose
     WHERE outbox.id = p_outbox_id
       AND outbox.claim_token = p_claim_token
       AND outbox.status = 'processing'
       AND perms.state = 'granted'
  );
$$;

REVOKE ALL ON FUNCTION public.communication_can_dispatch_marketing_sync(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.communication_can_dispatch_marketing_sync(uuid, uuid)
  TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.communication_can_dispatch_marketing_sync(uuid, uuid) FROM openlup_mcp_reader';
  END IF;
END; $$;
