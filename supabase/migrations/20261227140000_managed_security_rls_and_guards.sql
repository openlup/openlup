-- Managed SQL Wave 2B:
--   1. Admin role & public.is_admin_user() / admin membership RPC hardening.
--   2. openlup_mcp_reader least-privilege hardening (default privileges + PII/internal table revocations).
--   3. public.commerce_configurator_persist_intent response scrubbing (omit/strip clientMatchReason).
--   4. Saved addresses delete & pets.removed_at / delete subscription guards.
--   5. public.public_record_checkout_attempt global rate cap + unpaid reservation ceiling.

SET LOCAL lock_timeout = '2s';

-- ===========================================================================
-- 1. Admin role & public.is_admin_user() / membership RPC hardening
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.is_admin_user() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
  SELECT auth.uid() IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM public.admin_users
        WHERE admin_users.id = auth.uid()
          AND admin_users.membership_state = 'active'
          AND admin_users.membership_revoked_at IS NULL
          AND COALESCE(admin_users.role, 'admin') = 'admin'
     );
$$;

REVOKE ALL ON FUNCTION public.is_admin_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_admin_user() TO authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.is_admin_user() FROM openlup_mcp_reader';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.is_human_admin_user() RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
  SELECT auth.uid() IS NOT NULL
     AND EXISTS (
       SELECT 1
         FROM public.admin_users
        WHERE admin_users.id = auth.uid()
          AND admin_users.membership_state = 'active'
          AND admin_users.membership_revoked_at IS NULL
          AND COALESCE(admin_users.role, 'admin') = 'admin'
          AND COALESCE(admin_users.is_machine_actor, true) = false
     );
$$;

REVOKE ALL ON FUNCTION public.is_human_admin_user() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_human_admin_user() TO authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.is_human_admin_user() FROM openlup_mcp_reader';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.admin_revoke_admin_user(
  p_target uuid,
  p_reason text DEFAULT NULL::text
) RETURNS public.admin_users
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_target public.admin_users;
  v_reason text := NULLIF(btrim(p_reason), '');
  v_revoked_at timestamptz := clock_timestamp();
BEGIN
  IF v_actor IS NULL OR NOT public.is_human_admin_user() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF p_target IS NULL THEN
    RAISE EXCEPTION 'target_required' USING ERRCODE = '22023';
  END IF;

  IF p_target = v_actor THEN
    RAISE EXCEPTION 'self_revoke_forbidden' USING ERRCODE = 'P0001';
  END IF;

  IF v_reason IS NOT NULL AND char_length(v_reason) > 1000 THEN
    RAISE EXCEPTION 'revocation_reason_too_long' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_target
  FROM public.admin_users
  WHERE id = p_target
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'target_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_target.is_machine_actor IS TRUE THEN
    RAISE EXCEPTION 'machine_actor_revoke_forbidden' USING ERRCODE = 'P0001';
  END IF;

  -- Row locking plus state is the idempotency key: concurrent/replayed revoke
  -- calls return the retained row and cannot append a second audit event.
  IF v_target.membership_state = 'revoked' THEN
    RETURN v_target;
  END IF;

  PERFORM set_config('app.admin_membership_revoke', 'true', true);

  UPDATE public.admin_users
  SET membership_state = 'revoked',
      membership_revoked_at = v_revoked_at,
      membership_revoked_by = v_actor,
      membership_revocation_reason = v_reason
  WHERE id = p_target
  RETURNING * INTO v_target;

  PERFORM public.record_admin_audit_event(
    v_actor,
    'revoke',
    'admin_ui',
    'admin_user_membership',
    p_target::text,
    jsonb_build_object(
      'membershipState', 'active',
      'role', COALESCE(v_target.role, 'admin')
    ),
    jsonb_build_object(
      'membershipState', 'revoked',
      'revokedAt', v_revoked_at,
      'revokedBy', v_actor,
      'revocationReason', v_reason
    ),
    NULL,
    NULL,
    p_target,
    v_target.email
  );

  RETURN v_target;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_revoke_admin_user(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_revoke_admin_user(uuid, text) TO authenticated;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.admin_revoke_admin_user(uuid, text) FROM openlup_mcp_reader';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.admin_update_admin_user_role(
  p_target uuid,
  p_role text
) RETURNS public.admin_users
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
DECLARE
  v_actor uuid := auth.uid();
  v_actor_email text;
  v_old_role text;
  v_target_email text;
  v_target_state text;
  v_result public.admin_users;
BEGIN
  IF v_actor IS NULL OR NOT public.is_human_admin_user() THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  IF p_target IS NULL THEN
    RAISE EXCEPTION 'target_required' USING ERRCODE = '22023';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('admin', 'distributor') THEN
    RAISE EXCEPTION 'invalid_role' USING ERRCODE = '22023';
  END IF;

  IF p_target = v_actor THEN
    RAISE EXCEPTION 'self_role_change_forbidden' USING ERRCODE = 'P0001';
  END IF;

  SELECT email INTO v_actor_email
  FROM public.admin_users
  WHERE id = v_actor
    AND membership_state = 'active'
    AND membership_revoked_at IS NULL
    AND COALESCE(is_machine_actor, true) = false;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  SELECT role, email, membership_state
    INTO v_old_role, v_target_email, v_target_state
  FROM public.admin_users
  WHERE id = p_target
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'target_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_target_state <> 'active' THEN
    RAISE EXCEPTION 'target_membership_inactive' USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.admin_users
  SET role = p_role
  WHERE id = p_target
  RETURNING * INTO v_result;

  INSERT INTO public.admin_audit_events
    (actor_admin_id, actor_email, action, target_admin_id, target_email, old_value, new_value)
  VALUES
    (v_actor, v_actor_email, 'role_change', p_target, v_target_email,
     jsonb_build_object('role', v_old_role),
     jsonb_build_object('role', p_role));

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_admin_user_role(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_admin_user_role(uuid, text) TO authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.admin_update_admin_user_role(uuid, text) FROM openlup_mcp_reader';
  END IF;
END $$;

-- ===========================================================================
-- 2. openlup_mcp_reader least-privilege hardening
-- ===========================================================================

DO $$
DECLARE
  v_rel record;
  v_allowed text[] := ARRAY[
    -- Public/non-PII catalog & pricing (including the 7 catalog tables pinned by catalog_authz_closure_test)
    'catalog_products',
    'catalog_skus',
    'catalog_prices',
    'catalog_bundles',
    'catalog_bundle_components',
    'catalog_bundle_prices',
    'catalog_sku_eans',
    'price_entries',
    'price_lists',
    'variant_formats',
    'variant_unit_forms',
    'shipping_rules',
    'providers',
    'sales_channels',
    'sales_channel_listings',
    'sales_channel_listing_qualifications',
    'sales_channel_listing_approvals',
    -- Public/non-PII postal address canon
    'address_canon_localities',
    'address_canon_postal_localities',
    'address_canon_sources',
    'address_canon_streets',
    -- Non-PII inventory & provider stock reference
    'inventory_balances',
    'inventory_locations',
    'inventory_lots',
    'inventory_supply_plans',
    'fulfillment_provider_stock_current',
    'omnipack_low_stock_evidence',
    'omnipack_product_reconciliation_evidence',
    'omnipack_status_evidence',
    'omnipack_stock_snapshots',
    'omnipack_stock_sync_cursors',
    'outbox_dormant_event_types',
    -- Non-PII promotion definitions & rollout baselines
    'commerce_offer_policy_rollout_baselines',
    'promotions',
    'promotion_codes',
    'promotion_code_bindings',
    -- Non-PII retention outcome & funnel views (pinned by subscription_retention_account_outcomes_test)
    'subscription_retention_outcomes',
    'subscription_save_offer_funnel',
    'subscription_save_retention_90d'
  ];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    RETURN;
  END IF;

  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE SELECT ON TABLES FROM openlup_mcp_reader';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM openlup_mcp_reader';
  EXECUTE 'ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM openlup_mcp_reader';

  FOR v_rel IN
    SELECT c.relname, c.relkind
      FROM pg_catalog.pg_class AS c
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind IN ('r', 'p', 'v', 'm')
       AND c.relname <> ALL(v_allowed)
     ORDER BY c.relname
  LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM openlup_mcp_reader', v_rel.relname);
    IF v_rel.relkind IN ('r', 'p') THEN
      EXECUTE pg_catalog.format('DROP POLICY IF EXISTS openlup_mcp_reader_select ON public.%I', v_rel.relname);
    END IF;
  END LOOP;
END $$;

-- ===========================================================================
-- 3. commerce_configurator_persist_intent response scrubbing
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.commerce_configurator_persist_intent(p_intent jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_scope text := 'commerce_configurator_intent';
  v_key text := p_intent->>'idempotencyKey';
  v_fingerprint text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN md5((p_intent - 'authenticatedUserId')::text) ELSE md5(p_intent::text) END;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_response jsonb;
  v_client_id uuid;
  v_pet_id uuid;
  v_is_neutral boolean := p_intent->>'version' = 'commerce.checkout_command.v1';
  v_first_name text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{customer,firstName}' ELSE p_intent#>>'{contact,firstName}' END;
  v_last_name text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{customer,lastName}' ELSE p_intent#>>'{contact,lastName}' END;
  v_phone text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{customer,phone}' ELSE p_intent#>>'{contact,phone}' END;
  v_pet_referenced text := NULLIF(btrim(p_intent#>>'{petProfile,petId}'), '');
  v_pet_reused_by_key boolean := false;
  v_address_id uuid;
  v_address_key text;
  v_auth_user_id uuid;
  v_client_auth_user_id uuid;
  v_preference_write_allowed boolean := false;
  v_recipient_name text;
  v_email text := lower(btrim(CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{customer,email}' ELSE p_intent#>>'{contact,email}' END));
  v_street text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{shippingAddress,street}' ELSE p_intent#>>'{address,street}' END;
  v_postal_code text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{shippingAddress,postalCode}' ELSE p_intent#>>'{address,postalCode}' END;
  v_city text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{shippingAddress,city}' ELSE p_intent#>>'{address,city}' END;
  v_country text := CASE WHEN p_intent->>'version' = 'commerce.checkout_command.v1'
    THEN p_intent#>>'{shippingAddress,country}' ELSE p_intent#>>'{address,country}' END;
  v_client_match_reason text := 'client_created';
  v_now timestamptz := now();
BEGIN
  IF p_intent->>'version' IS NULL
     OR p_intent->>'version' NOT IN ('commerce.configurator_intent.v1', 'commerce.checkout_command.v1') THEN
    RAISE EXCEPTION 'configurator_intent_invalid_version' USING ERRCODE = '22023';
  END IF;
  IF v_is_neutral AND p_intent ? 'petProfile' THEN
    RAISE EXCEPTION 'configurator_intent_neutral_pet_profile_forbidden' USING ERRCODE = '22023';
  END IF;
  IF v_is_neutral AND coalesce(nullif(btrim(v_country), ''), '') = '' THEN
    RAISE EXCEPTION 'configurator_intent_neutral_country_required' USING ERRCODE = '22023';
  END IF;
  IF v_key IS NULL OR btrim(v_key) = '' OR length(v_key) < 8 THEN
    RAISE EXCEPTION 'configurator_intent_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;

  -- The service port stamps this field from the server-verified request subject.
  -- A missing value represents a guest. A malformed subject cannot proceed.
  BEGIN
    v_auth_user_id := nullif(btrim(p_intent->>'authenticatedUserId'), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RAISE EXCEPTION 'checkout_identity_authorization_required' USING ERRCODE = '42501';
  END;

  SELECT *
    INTO v_existing
    FROM public.commerce_idempotency_keys
   WHERE scope = v_scope
     AND idempotency_key = v_key
   FOR UPDATE;

  IF FOUND THEN
    IF v_existing.status = 'completed' THEN
      -- The stored client may have obtained an owner since the checkout.
      -- Authorize against that client before replaying or reopening the receipt.
      SELECT auth_user_id INTO v_client_auth_user_id
        FROM public.clients
       WHERE id = CASE
         WHEN v_existing.response_payload->>'clientId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           THEN (v_existing.response_payload->>'clientId')::uuid
         END
       FOR UPDATE;
      IF NOT FOUND OR (v_client_auth_user_id IS NOT NULL
          AND v_client_auth_user_id IS DISTINCT FROM v_auth_user_id) THEN
        RAISE EXCEPTION 'checkout_identity_authorization_required' USING ERRCODE = '42501';
      END IF;
      IF v_existing.request_fingerprint = v_fingerprint
         OR (v_is_neutral AND v_existing.request_fingerprint IN (
           md5(p_intent::text),
           md5((p_intent || '{"authenticatedUserId":null}'::jsonb)::text)
         ))
      THEN
        RETURN jsonb_set(v_existing.response_payload - 'clientMatchReason', '{replayed}', 'true'::jsonb, false);
      END IF;
      -- Only legacy receipts have a pet identifier and support same-key edits.
      IF v_is_neutral OR (
        v_existing.response_payload->>'petId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      ) IS NOT TRUE THEN
        RAISE EXCEPTION 'configurator_intent_idempotency_conflict' USING ERRCODE = '23505';
      END IF;
    END IF;
    UPDATE public.commerce_idempotency_keys
       SET request_fingerprint = v_fingerprint,
           status = 'in_progress',
           response_payload = NULL,
           metadata = metadata || jsonb_build_object(
             'boundary', 'commerce_configurator_persist_intent',
             'reopenedForUpdate', true
           )
     WHERE scope = v_scope
       AND idempotency_key = v_key;
  ELSE
    INSERT INTO public.commerce_idempotency_keys (
      scope, idempotency_key, request_fingerprint, status, metadata
    )
    VALUES (
      v_scope, v_key, v_fingerprint, 'in_progress',
      jsonb_build_object('boundary', 'commerce_configurator_persist_intent')
    );
  END IF;
  v_recipient_name := nullif(btrim(concat_ws(' ', v_first_name, v_last_name)), '');
  SELECT id, auth_user_id
    INTO v_client_id, v_client_auth_user_id
    FROM public.clients
   WHERE lower(email) = v_email
   ORDER BY created_at ASC
   LIMIT 1
   FOR UPDATE;

  IF v_client_id IS NOT NULL THEN
    -- Matching a contact e-mail permits reuse of an unlinked guest record.
    -- A linked client requires the same authenticated subject for every write.
    IF v_client_auth_user_id IS NOT NULL
      AND v_client_auth_user_id IS DISTINCT FROM v_auth_user_id THEN
      RAISE EXCEPTION 'checkout_identity_authorization_required' USING ERRCODE = '42501';
    END IF;
    v_client_match_reason := 'client_match_exact_email';
  END IF;

  IF v_client_id IS NULL THEN
    INSERT INTO public.clients (
      email, first_name, last_name, phone, country, lifecycle_stage,
      acquisition_source, metadata
    )
    VALUES (
      v_email,
      v_first_name,
      v_last_name,
      v_phone,
      v_country,
      'lead',
      'hidden_configurator',
      jsonb_build_object('hiddenCommerce', jsonb_build_object(
        'lastIntentIdempotencyKey', v_key,
        'locale', p_intent->>'locale',
        'mode', p_intent->>'mode',
        'clientMatchReason', v_client_match_reason
      ))
    )
    RETURNING id INTO v_client_id;
    v_preference_write_allowed := true;
  ELSE
    v_preference_write_allowed := v_client_auth_user_id IS NOT NULL;
    UPDATE public.clients
       SET first_name = COALESCE(NULLIF(v_first_name, ''), first_name),
           last_name = COALESCE(NULLIF(v_last_name, ''), last_name),
           phone = COALESCE(NULLIF(v_phone, ''), phone),
           country = COALESCE(NULLIF(v_country, ''), country),
           updated_at = v_now,
           metadata = metadata || jsonb_build_object('hiddenCommerce', jsonb_build_object(
             'lastIntentIdempotencyKey', v_key,
             'locale', p_intent->>'locale',
             'mode', p_intent->>'mode',
             'clientMatchReason', v_client_match_reason
           ))
     WHERE id = v_client_id;
  END IF;
  IF NOT v_is_neutral THEN
  IF v_pet_referenced IS NOT NULL
     AND v_pet_referenced ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  THEN
    SELECT id
      INTO v_pet_id
      FROM public.pets
     WHERE id = v_pet_referenced::uuid
       AND client_id = v_client_id
     FOR UPDATE;
  END IF;
  IF v_pet_id IS NULL THEN
    SELECT id
      INTO v_pet_id
      FROM public.pets
     WHERE client_id = v_client_id
       AND metadata->>'configuratorIntentIdempotencyKey' = v_key
     FOR UPDATE;
    IF v_pet_id IS NOT NULL THEN
      v_pet_reused_by_key := true;
    END IF;
  END IF;

  IF v_pet_id IS NULL THEN
    INSERT INTO public.pets (
      client_id, pet_type, name, breed, age_label, weight_kg, metadata
    )
    VALUES (
      v_client_id,
      'dog',
      p_intent#>>'{petProfile,name}',
      p_intent#>>'{petProfile,breed}',
      p_intent#>>'{petProfile,ageBand}',
      NULLIF(p_intent#>>'{petProfile,weightKg}', '')::numeric,
      jsonb_build_object(
        'configuratorIntentIdempotencyKey', v_key,
        'activityLevel', p_intent#>>'{petProfile,activityLevel}',
        'bcs', p_intent#>>'{petProfile,bcs}',
        'allergenSlugs', COALESCE(p_intent#>'{petProfile,allergenSlugs}', '[]'::jsonb),
        'dailyKcalOverride', p_intent#>'{petProfile,dailyKcalOverride}'
      )
    )
    RETURNING id INTO v_pet_id;
  ELSIF v_pet_reused_by_key THEN
    UPDATE public.pets
       SET name = p_intent#>>'{petProfile,name}',
           breed = p_intent#>>'{petProfile,breed}',
           age_label = p_intent#>>'{petProfile,ageBand}',
           weight_kg = NULLIF(p_intent#>>'{petProfile,weightKg}', '')::numeric,
           updated_at = v_now,
           metadata = metadata || jsonb_build_object(
             'configuratorIntentIdempotencyKey', v_key,
             'activityLevel', p_intent#>>'{petProfile,activityLevel}',
             'bcs', p_intent#>>'{petProfile,bcs}',
             'allergenSlugs', COALESCE(p_intent#>'{petProfile,allergenSlugs}', '[]'::jsonb),
             'dailyKcalOverride', p_intent#>'{petProfile,dailyKcalOverride}'
           )
     WHERE id = v_pet_id;
  END IF;
  END IF;

  v_address_key := lower(
    translate(
      regexp_replace(
        concat_ws('|',
          v_client_id::text,
          'shipping',
          coalesce(nullif(btrim(v_country), ''), public.platform_region_code()),
          regexp_replace(btrim(coalesce(v_postal_code, '')), '[\s-]+', '', 'g'),
          regexp_replace(btrim(coalesce(v_city, '')), '\s+', ' ', 'g'),
          regexp_replace(btrim(coalesce(v_street, '')), '\s+', ' ', 'g'),
          ''
        ),
        '^\s+|\s+$',
        '',
        'g'
      ),
      'ąćęłńóśźżĄĆĘŁŃÓŚŹŻ',
      'acelnoszzACELNOSZZ'
    )
  );

  SELECT id
    INTO v_address_id
    FROM public.addresses
   WHERE client_id = v_client_id
     AND canonical_key = v_address_key
   FOR UPDATE;

  IF v_address_id IS NULL THEN
    INSERT INTO public.addresses (
      client_id, kind, label, recipient_name, line1, city, postal_code, country, is_default, last_used_at, canonical_key, metadata
    )
    VALUES (
      v_client_id,
      'shipping',
      NULL,
      v_recipient_name,
      v_street,
      v_city,
      v_postal_code,
      coalesce(nullif(v_country, ''), public.platform_region_code()),
      false,
      v_now,
      v_address_key,
      CASE WHEN v_preference_write_allowed THEN
        jsonb_build_object(
          'configuratorIntentIdempotencyKey', v_key,
          'selectedDelivery', p_intent->'selectedDelivery'
        )
      ELSE
        jsonb_build_object('selectedDelivery', p_intent->'selectedDelivery')
      END
    )
    RETURNING id INTO v_address_id;
  ELSIF v_preference_write_allowed THEN
    UPDATE public.addresses
       SET recipient_name = COALESCE(v_recipient_name, recipient_name),
           last_used_at = v_now,
           updated_at = v_now,
           metadata = metadata || jsonb_build_object(
             'lastConfiguratorIntentIdempotencyKey', v_key,
             'selectedDelivery', p_intent->'selectedDelivery'
           )
     WHERE id = v_address_id;
  END IF;

  IF v_preference_write_allowed THEN
    INSERT INTO public.client_consents (client_id, consent_type, granted, source, metadata)
    VALUES
      (v_client_id, 'gdpr', true, 'hidden_configurator', jsonb_build_object('configuratorIntentIdempotencyKey', v_key)),
      (v_client_id, 'terms', true, 'hidden_configurator', jsonb_build_object('configuratorIntentIdempotencyKey', v_key)),
      (v_client_id, 'marketing', COALESCE((p_intent#>>'{consents,marketing}')::boolean, false), 'hidden_configurator', jsonb_build_object('configuratorIntentIdempotencyKey', v_key));
  ELSE
    INSERT INTO public.client_consents (client_id, consent_type, granted, source, metadata)
    VALUES
      (v_client_id, 'gdpr', true, 'hidden_configurator', jsonb_build_object('configuratorIntentIdempotencyKey', v_key)),
      (v_client_id, 'terms', true, 'hidden_configurator', jsonb_build_object('configuratorIntentIdempotencyKey', v_key));
  END IF;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.configurator_intent_persistence.v1',
    'intentVersion', 'commerce.configurator_intent.v1',
    'idempotencyKey', v_key,
    'clientId', v_client_id,
    'petId', v_pet_id,
    'addressId', v_address_id,
    'replayed', false
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object(
           'clientId', v_client_id,
           'petId', v_pet_id,
           'addressId', v_address_id,
           'clientMatchReason', v_client_match_reason
         )
   WHERE scope = v_scope
     AND idempotency_key = v_key;

  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_configurator_persist_intent(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_configurator_persist_intent(jsonb) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_configurator_persist_intent(jsonb) FROM openlup_mcp_reader';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.commerce_configurator_read_completed_intent(
  p_idempotency_key text,
  p_auth_user_id uuid
) RETURNS TABLE(response_payload jsonb, request_fingerprint text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT receipt.response_payload - 'clientMatchReason', receipt.request_fingerprint
    FROM public.commerce_idempotency_keys AS receipt
    JOIN public.clients AS client ON client.id = CASE
      WHEN receipt.response_payload->>'clientId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN (receipt.response_payload->>'clientId')::uuid
      END
   WHERE receipt.scope = 'commerce_configurator_intent'
     AND receipt.idempotency_key = p_idempotency_key
     AND receipt.status = 'completed'
     AND (client.auth_user_id IS NULL OR client.auth_user_id = p_auth_user_id);
$$;

REVOKE ALL ON FUNCTION public.commerce_configurator_read_completed_intent(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_configurator_read_completed_intent(text, uuid) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_configurator_read_completed_intent(text, uuid) FROM openlup_mcp_reader';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.commerce_configurator_replay_checkout_command(p_command jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_auth_user_id uuid;
  v_response jsonb;
BEGIN
  IF p_command->>'version' IS DISTINCT FROM 'commerce.checkout_command.v1' THEN
    RETURN NULL;
  END IF;

  BEGIN
    v_auth_user_id := nullif(btrim(p_command->>'authenticatedUserId'), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN
    RETURN NULL;
  END;

  -- The subject authorizes the current owner separately from the command bytes.
  -- Older receipts hashed the full command with a verified subject or guest null.
  SELECT jsonb_set(receipt.response_payload - 'clientMatchReason', '{replayed}', 'true'::jsonb, false)
    INTO v_response
    FROM public.commerce_configurator_read_completed_intent(p_command->>'idempotencyKey', v_auth_user_id) AS receipt
   WHERE receipt.request_fingerprint IN (
     md5((p_command - 'authenticatedUserId')::text),
     md5(p_command::text),
     md5((p_command || '{"authenticatedUserId":null}'::jsonb)::text)
   );
  RETURN v_response;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_configurator_replay_checkout_command(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_configurator_replay_checkout_command(jsonb) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_configurator_replay_checkout_command(jsonb) FROM openlup_mcp_reader';
  END IF;
END $$;

-- ===========================================================================
-- 4. Saved addresses delete & pets.removed_at / delete subscription guards
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.addresses_prevent_active_subscription_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM public.subscriptions AS sub
     WHERE sub.status IN ('active', 'paused')
       AND (
         sub.shipping_address_id = OLD.id
         OR sub.billing_address_id = OLD.id
       )
  ) THEN
    RAISE EXCEPTION 'customer_saved_address_in_use' USING ERRCODE = '23514';
  END IF;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.addresses_prevent_active_subscription_delete() FROM PUBLIC, anon, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.addresses_prevent_active_subscription_delete() FROM openlup_mcp_reader';
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_addresses_prevent_active_subscription_delete ON public.addresses;
CREATE TRIGGER trg_addresses_prevent_active_subscription_delete
  BEFORE DELETE ON public.addresses
  FOR EACH ROW
  EXECUTE FUNCTION public.addresses_prevent_active_subscription_delete();

CREATE OR REPLACE FUNCTION public.pets_prevent_active_subscription_removal() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (OLD.removed_at IS NULL AND NEW.removed_at IS NOT NULL) THEN
    IF EXISTS (
      SELECT 1
        FROM public.subscriptions AS sub
       WHERE sub.status IN ('active', 'paused')
         AND sub.pet_id = OLD.id
    ) THEN
      RAISE EXCEPTION 'customer_pet_in_use' USING ERRCODE = '23514';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.pets_prevent_active_subscription_removal() FROM PUBLIC, anon, authenticated, service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.pets_prevent_active_subscription_removal() FROM openlup_mcp_reader';
  END IF;
END $$;

DROP TRIGGER IF EXISTS trg_pets_prevent_active_subscription_removal ON public.pets;
CREATE TRIGGER trg_pets_prevent_active_subscription_removal
  BEFORE UPDATE OR DELETE ON public.pets
  FOR EACH ROW
  EXECUTE FUNCTION public.pets_prevent_active_subscription_removal();

-- ===========================================================================
-- 5. public_record_checkout_attempt global rate cap + unpaid reservation ceiling
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.public_record_checkout_attempt(
  p_ip_hash text,
  p_email_hash text,
  p_attempt_identity_hash text DEFAULT NULL::text,
  p_window_minutes integer DEFAULT 60,
  p_max_per_ip integer DEFAULT 10,
  p_max_per_email integer DEFAULT 5
) RETURNS TABLE(allowed boolean, reason text, attempts_by_ip integer, attempts_by_email integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'public', 'pg_temp'
    AS $_$
DECLARE
  v_window_minutes integer := GREATEST(LEAST(COALESCE(p_window_minutes, 60), 720), 1);
  v_max_per_ip integer := GREATEST(LEAST(COALESCE(p_max_per_ip, 10), 100), 1);
  v_max_per_email integer := GREATEST(LEAST(COALESCE(p_max_per_email, 5), 100), 1);
  v_max_global integer := GREATEST(LEAST(v_max_per_ip * 25, 2500), 250);
  v_max_unpaid_checkout_orders integer := 100;
  v_since timestamptz := now() - make_interval(mins => v_window_minutes);
  v_attempt_identity_hash text;
  v_ip_count integer := 0;
  v_email_count integer := 0;
  v_global_count integer := 0;
  v_unpaid_checkout_orders integer := 0;
  v_lock_a text;
  v_lock_b text;
BEGIN
  IF p_ip_hash IS NULL OR p_ip_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'public_checkout_attempt_invalid_ip_hash'
      USING ERRCODE = '22023';
  END IF;

  IF p_email_hash IS NULL OR p_email_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'public_checkout_attempt_invalid_email_hash'
      USING ERRCODE = '22023';
  END IF;

  -- A caller that predates the exact-attempt identity cannot supply one. Give it
  -- a fresh random identity so the call is counted exactly like the five-argument
  -- limiter did and can never match a later attempt. A supplied identity is still
  -- shape-checked; only absence is tolerated.
  IF p_attempt_identity_hash IS NULL THEN
    v_attempt_identity_hash := encode(sha256(convert_to(gen_random_uuid()::text, 'UTF8')), 'hex');
  ELSIF p_attempt_identity_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'public_checkout_attempt_invalid_attempt_identity_hash'
      USING ERRCODE = '22023';
  ELSE
    v_attempt_identity_hash := p_attempt_identity_hash;
  END IF;

  -- A shared exact attempt serializes first, including callers whose IP/email changed.
  -- The second caller sees the committed ledger row and returns without touching
  -- either quota, so concurrent exact replays count exactly once.
  PERFORM pg_advisory_xact_lock(hashtextextended('checkout-attempt:' || v_attempt_identity_hash, 0));

  DELETE FROM public.public_checkout_attempts
   WHERE created_at < now() - interval '24 hours';

  -- Deliberately unbounded by v_since: the unique index on attempt_identity_hash
  -- spans the whole retained ledger, so any surviving row for this identity is a
  -- replay. Bounding this probe by the quota window is what made an out-of-window
  -- row unreachable here yet fatal at the INSERT below.
  IF EXISTS (
    SELECT 1
      FROM public.public_checkout_attempts
     WHERE attempt_identity_hash = v_attempt_identity_hash
  ) THEN
    SELECT count(*)
      INTO v_ip_count
      FROM public.public_checkout_attempts
     WHERE ip_hash = p_ip_hash
       AND created_at >= v_since;

    SELECT count(*)
      INTO v_email_count
      FROM public.public_checkout_attempts
     WHERE email_hash = p_email_hash
       AND created_at >= v_since;

    RETURN QUERY SELECT true, NULL::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  -- Unique journeys preserve the prior deterministic identity-lock ordering.
  -- Global window and unpaid-reservation checks remain unlocked so concurrent
  -- transactions on distinct identities never serialize behind a global lock.
  v_lock_a := LEAST('email:' || p_email_hash, 'ip:' || p_ip_hash);
  v_lock_b := GREATEST('email:' || p_email_hash, 'ip:' || p_ip_hash);
  PERFORM pg_advisory_xact_lock(hashtextextended(v_lock_a, 0));
  IF v_lock_b <> v_lock_a THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(v_lock_b, 0));
  END IF;

  SELECT count(*)
    INTO v_ip_count
    FROM public.public_checkout_attempts
   WHERE ip_hash = p_ip_hash
     AND created_at >= v_since;

  SELECT count(*)
    INTO v_email_count
    FROM public.public_checkout_attempts
   WHERE email_hash = p_email_hash
     AND created_at >= v_since;

  IF v_ip_count >= v_max_per_ip THEN
    RETURN QUERY SELECT false, 'ip_quota'::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  IF v_email_count >= v_max_per_email THEN
    RETURN QUERY SELECT false, 'email_quota'::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  SELECT count(*)
    INTO v_global_count
    FROM public.public_checkout_attempts
   WHERE created_at >= v_since;

  IF v_global_count >= v_max_global THEN
    RETURN QUERY SELECT false, 'ip_quota'::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  SELECT count(DISTINCT r.order_id)::integer
    INTO v_unpaid_checkout_orders
    FROM public.inventory_reservations AS r
    JOIN public.commerce_orders AS o ON o.id = r.order_id
   WHERE r.status = 'reserved'
     AND r.kind = 'checkout_payment_window'
     AND (r.expires_at IS NULL OR r.expires_at > now())
     AND o.status IN ('draft', 'pending_payment');

  IF v_unpaid_checkout_orders >= v_max_unpaid_checkout_orders THEN
    RETURN QUERY SELECT false, 'ip_quota'::text, v_ip_count, v_email_count;
    RETURN;
  END IF;

  INSERT INTO public.public_checkout_attempts (ip_hash, email_hash, attempt_identity_hash)
  VALUES (p_ip_hash, p_email_hash, v_attempt_identity_hash)
  ON CONFLICT (attempt_identity_hash) DO NOTHING;

  RETURN QUERY SELECT true, NULL::text, v_ip_count + 1, v_email_count + 1;
END;
$_$;

REVOKE ALL ON FUNCTION public.public_record_checkout_attempt(text, text, text, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.public_record_checkout_attempt(text, text, text, integer, integer, integer) TO service_role;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.public_record_checkout_attempt(text, text, text, integer, integer, integer) FROM openlup_mcp_reader';
  END IF;
END $$;
