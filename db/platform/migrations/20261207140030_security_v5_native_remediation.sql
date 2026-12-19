-- S01-PR3 native security remediation: canonical customer promotion email
-- normalization & advisory locking, active reservation counting, communication
-- preferences privacy export/erasure, grant_digest lookup on review access
-- grants, canonical clients.email check, and challenge email_fingerprint binding.

-- [HIGH-04] Canonical email normalization matching TS plusNormalize helper.
CREATE FUNCTION public.commerce_canonical_customer_email(p_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN position('@' IN pg_catalog.lower(pg_catalog.btrim(p_email))) <= 1
      THEN pg_catalog.lower(pg_catalog.btrim(p_email))
    ELSE pg_catalog.regexp_replace(
      pg_catalog.lower(pg_catalog.btrim(p_email)),
      '\+[^@]*(@[^@]*)$',
      '\1'
    )
  END;
$$;

CREATE INDEX clients_email_lower_btrim_idx
  ON public.clients (lower(btrim(email)));

ALTER TABLE public.clients
  ADD CONSTRAINT clients_email_canonical_check
  CHECK (email = lower(btrim(email))) NOT VALID;

CREATE OR REPLACE FUNCTION public.commerce_promotion_paid_order_counts(p_client_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  WITH target AS (
    SELECT id, public.commerce_canonical_customer_email(email) AS canonical_email
    FROM public.clients
    WHERE id = p_client_id
  ),
  family AS (
    SELECT c.id
    FROM public.clients AS c
    JOIN target ON (
      c.id = target.id
      OR (
        target.canonical_email IS NOT NULL
        AND c.email IS NOT NULL
        AND public.commerce_canonical_customer_email(c.email) = target.canonical_email
      )
    )
  )
  SELECT jsonb_build_object(
    'oneTime', count(*) FILTER (WHERE order_row.subscription_cycle_id IS NULL),
    'subscription', count(*) FILTER (WHERE order_row.subscription_cycle_id IS NOT NULL)
  )
  FROM public.commerce_orders AS order_row
  WHERE order_row.client_id IN (SELECT id FROM family)
    AND order_row.status IN ('paid', 'fulfillment_pending', 'fulfilled');
$$;

CREATE OR REPLACE FUNCTION public.commerce_promotion_redemption_counts(p_client_id uuid DEFAULT NULL)
RETURNS TABLE (promotion_id text, global_count bigint, per_customer_count bigint)
LANGUAGE sql
STABLE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT claim.promotion_id,
    count(*) FILTER (
      WHERE claim.status = 'redeemed' OR (claim.status = 'reserved' AND claim.expires_at > now())
    ) AS global_count,
    count(*) FILTER (
      WHERE claim.status = 'redeemed'
        AND p_client_id IS NOT NULL
        AND claim.client_id IN (
          SELECT f.id
          FROM public.clients AS target
          JOIN public.clients AS f
            ON f.id = target.id
            OR (
              target.email IS NOT NULL
              AND f.email IS NOT NULL
              AND public.commerce_canonical_customer_email(f.email) = public.commerce_canonical_customer_email(target.email)
            )
          WHERE target.id = p_client_id
        )
    ) AS per_customer_count
  FROM public.commerce_promotion_claims AS claim
  GROUP BY claim.promotion_id;
$$;

CREATE OR REPLACE FUNCTION public.commerce_create_promoted_order_draft_with_outbox(
  p_idempotency_key text,
  p_quote_snapshot jsonb,
  p_order_draft_snapshot jsonb,
  p_client_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_response jsonb;
  v_order_id uuid;
  v_discount jsonb;
  v_definition public.commerce_promotion_definitions%ROWTYPE;
  v_adjustment public.commerce_order_adjustments%ROWTYPE;
  v_claim public.commerce_promotion_claims%ROWTYPE;
  v_global bigint;
  v_customer bigint;
  v_global_limit integer;
  v_customer_limit integer;
  v_canonical_email text;
  v_lines bigint;
  v_order_discount bigint;
  v_shipping bigint;
  v_shipping_discount bigint;
  v_tax_included boolean := true;
  v_tax_minor bigint := 0;
  v_tax_text text;
  v_total bigint;
  v_shipping_terms jsonb;
  v_allocation_fingerprint text;
  v_extra integer;
BEGIN
  v_response := public.catalog_admission_replay_order_draft(p_idempotency_key, p_client_id, 'native-draft',
    md5(p_quote_snapshot::text || '|' || p_order_draft_snapshot::text || '|' || coalesce(p_client_id::text, '')));
  IF v_response IS NOT NULL THEN RETURN v_response; END IF;
  PERFORM public.catalog_admission_check_legacy_draft(p_idempotency_key,p_order_draft_snapshot,p_client_id,false);

  SELECT COALESCE(sum((line.value#>>'{lineSubtotalGross,amountMinor}')::bigint), 0)
    INTO v_lines
    FROM jsonb_array_elements(p_order_draft_snapshot->'lines') AS line(value);
  SELECT
    COALESCE(sum((discount.value->>'amountOffMinor')::bigint)
      FILTER (WHERE discount.value->>'appliesTo' <> 'shipping'), 0),
    COALESCE(sum((discount.value->>'amountOffMinor')::bigint)
      FILTER (WHERE discount.value->>'appliesTo' = 'shipping'), 0)
    INTO v_order_discount, v_shipping_discount
    FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
      AS discount(value);
  v_shipping := COALESCE((p_order_draft_snapshot#>>'{totals,shippingGross,amountMinor}')::bigint, 0);
  IF v_shipping_discount IS DISTINCT FROM
      COALESCE((p_order_draft_snapshot#>>'{totals,shippingDiscountGross,amountMinor}')::bigint, 0)
    OR v_order_discount IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,discountTotalGross,amountMinor}')::bigint
    OR v_lines IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,subtotalGross,amountMinor}')::bigint THEN
    RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
      AS discount(value)
    WHERE discount.value->>'appliesTo' = 'line'
  ) THEN
    RAISE EXCEPTION 'commerce_promotion_line_allocation_unsupported' USING ERRCODE = '22023';
  END IF;
  v_tax_included := CASE
    WHEN p_order_draft_snapshot->'taxIncluded' = 'false'::jsonb THEN false
    ELSE true
  END;
  IF NOT v_tax_included THEN
    v_tax_text := NULLIF(p_order_draft_snapshot#>>'{totals,taxTotal,amountMinor}', '');
    IF v_tax_text IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(v_tax_text, 'pg_catalog.int4') THEN
        RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
      END IF;
      v_tax_minor := v_tax_text::integer;
      IF v_tax_minor < 0 THEN
        RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  v_shipping_terms := p_order_draft_snapshot#>'{context,shippingTerms}';
  IF v_shipping_terms IS NOT NULL THEN
    IF jsonb_typeof(v_shipping_terms) IS DISTINCT FROM 'object'
      OR v_shipping_terms - ARRAY['version','currency','flatMinor','freeThresholdMinor'] <> '{}'::jsonb
      OR v_shipping_terms->>'version' IS DISTINCT FROM 'shipping-threshold.v1'
      OR v_shipping_terms->>'currency' IS DISTINCT FROM p_order_draft_snapshot->>'currency'
      OR COALESCE(v_shipping_terms->>'flatMinor','') !~ '^[0-9]{1,10}$'
      OR COALESCE(v_shipping_terms->>'freeThresholdMinor','') !~ '^[0-9]{1,10}$' THEN
      RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
    END IF;
    IF (v_shipping_terms->>'flatMinor')::bigint > 2147483647
      OR (v_shipping_terms->>'freeThresholdMinor')::bigint > 2147483647
      OR v_shipping IS DISTINCT FROM (CASE
        WHEN v_lines - v_order_discount >= (v_shipping_terms->>'freeThresholdMinor')::bigint THEN 0
        ELSE (v_shipping_terms->>'flatMinor')::bigint END) THEN
      RAISE EXCEPTION 'commerce_order_draft_money_components_mismatch' USING ERRCODE = '22023';
    END IF;
  END IF;
  v_total := v_lines + v_shipping - v_order_discount - v_shipping_discount + v_tax_minor;
  IF v_total IS DISTINCT FROM
      (p_order_draft_snapshot#>>'{totals,totalGross,amountMinor}')::bigint THEN
    RAISE EXCEPTION 'commerce_order_draft_money_equation_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_total <= 0 THEN
    RAISE EXCEPTION 'commerce_zero_payable_order_unsupported' USING ERRCODE = '22023';
  END IF;

  IF p_client_id IS NOT NULL THEN
    SELECT public.commerce_canonical_customer_email(email) INTO v_canonical_email
    FROM public.clients WHERE id = p_client_id;
  END IF;

  v_response := public.commerce_create_order_draft_with_outbox(
    p_idempotency_key, p_quote_snapshot, p_order_draft_snapshot, p_client_id
  );
  IF (v_response#>>'{orderDraft,replayed}')::boolean THEN RETURN v_response; END IF;
  v_order_id := replace(v_response#>>'{orderDraft,orderId}', 'order_', '')::uuid;
  v_allocation_fingerprint := encode(sha256(convert_to(
    p_order_draft_snapshot::text || '|effective-line-allocation.v1', 'UTF8'
  )), 'hex');

  IF v_order_discount > 0 THEN
    -- The mixed tax quote has already verified one discounted loose position.
    IF NOT v_tax_included AND p_order_draft_snapshot#>'{context,purchaseSelection}' IS NOT NULL THEN
      SELECT n INTO STRICT v_extra FROM jsonb_array_elements(p_order_draft_snapshot#>'{context,purchaseSelection,lines}')
        WITH ORDINALITY AS item(l,n) WHERE l->>'mode'='one_time';
    END IF;
    DELETE FROM public.commerce_order_items WHERE order_id = v_order_id;
    WITH source_lines AS (
      SELECT
        line.ordinality::integer AS source_ordinal,
        line.value->>'sku' AS sku,
        (line.value->>'quantity')::integer AS quantity,
        (line.value#>>'{unitPriceGross,amountMinor}')::bigint AS catalog_unit,
        (line.value#>>'{lineSubtotalGross,amountMinor}')::bigint AS catalog_line
      FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
        WITH ORDINALITY AS line(value, ordinality)
    ), bases AS (
      SELECT source.*,
        CASE WHEN v_extra IS NULL THEN div(v_order_discount::numeric * source.catalog_line, v_lines)::bigint
          WHEN source.source_ordinal=v_extra THEN v_order_discount ELSE 0 END AS discount_base,
        CASE WHEN v_extra IS NULL THEN mod(v_order_discount::numeric * source.catalog_line, v_lines)
          ELSE 0 END AS discount_rem
      FROM source_lines AS source
    ), remainder AS (
      SELECT v_order_discount - sum(discount_base) AS cents FROM bases
    ), allocated_lines AS (
      SELECT base.*,
        base.catalog_line - (
          base.discount_base + CASE WHEN row_number() OVER (
            ORDER BY base.discount_rem DESC, base.source_ordinal
          ) <= remainder.cents THEN 1 ELSE 0 END
        ) AS effective_line
      FROM bases AS base CROSS JOIN remainder
    ), split_lines AS (
      SELECT allocated.*,
        allocated.quantity - (allocated.effective_line % allocated.quantity)::integer AS split_quantity,
        allocated.effective_line / allocated.quantity AS effective_unit
      FROM allocated_lines AS allocated
      UNION ALL
      SELECT allocated.*,
        (allocated.effective_line % allocated.quantity)::integer,
        allocated.effective_line / allocated.quantity + 1
      FROM allocated_lines AS allocated
      WHERE allocated.effective_line % allocated.quantity > 0
    ), prepared AS (
      SELECT split.*, sku_row.id AS sku_id,
        row_number() OVER (
          ORDER BY split.source_ordinal, split.effective_unit, split.split_quantity
        )::integer AS final_ordinal
      FROM split_lines AS split
      JOIN public.catalog_skus AS sku_row ON sku_row.sku = split.sku
      WHERE split.split_quantity > 0
    )
    INSERT INTO public.commerce_order_items (
      order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor,
      source_line_ordinal, catalog_unit_amount_minor, catalog_line_amount_minor,
      promotion_discount_allocated_minor, promotion_allocation_fingerprint
    )
    SELECT
      v_order_id, prepared.sku_id, prepared.final_ordinal,
      prepared.split_quantity, prepared.effective_unit,
      prepared.effective_unit * prepared.split_quantity,
      prepared.source_ordinal, prepared.catalog_unit,
      prepared.catalog_unit * prepared.split_quantity,
      (prepared.catalog_unit - prepared.effective_unit) * prepared.split_quantity,
      v_allocation_fingerprint
    FROM prepared ORDER BY prepared.final_ordinal;
  END IF;

  IF v_shipping > 0 THEN
    INSERT INTO public.commerce_order_adjustments (
      order_id, kind, scope, amount_minor
    ) VALUES (v_order_id, 'shipping_charge', 'shipping', v_shipping);
  END IF;

  FOR v_discount IN
    SELECT value FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb))
    WHERE value ? 'promotionId' AND COALESCE((value->>'amountOffMinor')::bigint, 0) > 0
    ORDER BY value->>'promotionId'
  LOOP
    SELECT * INTO v_definition
    FROM public.commerce_promotion_lock_definition(v_discount->>'promotionId');
    IF v_definition.promotion_id IS NULL OR NOT v_definition.active OR v_definition.definition->>'status' <> 'active' THEN
      RAISE EXCEPTION 'commerce_promotion_definition_not_active' USING ERRCODE = '40001';
    END IF;
    IF v_canonical_email IS NOT NULL THEN
      PERFORM pg_advisory_xact_lock(
        hashtextextended('promo-claim:' || v_definition.promotion_id || '|' || v_canonical_email, 0)
      );
    END IF;
    v_global_limit := NULLIF(v_definition.definition->>'redemption_limit_global', '')::integer;
    v_customer_limit := NULLIF(v_definition.definition->>'redemption_limit_per_customer', '')::integer;
    SELECT
      count(*) FILTER (
        WHERE claim.status = 'redeemed' OR (claim.status = 'reserved' AND claim.expires_at > now())
      ),
      count(*) FILTER (
        WHERE (claim.status = 'redeemed' OR (claim.status = 'reserved' AND claim.expires_at > now()))
          AND p_client_id IS NOT NULL
          AND (
            claim.client_id = p_client_id
            OR (
              v_canonical_email IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM public.clients AS c
                WHERE c.id = claim.client_id
                  AND c.email IS NOT NULL
                  AND public.commerce_canonical_customer_email(c.email) = v_canonical_email
              )
            )
          )
      )
    INTO v_global, v_customer
    FROM public.commerce_promotion_claims AS claim
    WHERE claim.promotion_id = v_definition.promotion_id;
    IF v_global_limit IS NOT NULL AND v_global >= v_global_limit THEN
      RAISE EXCEPTION 'commerce_promotion_global_limit_reached' USING ERRCODE = '40001';
    END IF;
    IF v_customer_limit IS NOT NULL AND p_client_id IS NULL THEN
      RAISE EXCEPTION 'commerce_promotion_client_required' USING ERRCODE = '22023';
    END IF;
    IF v_customer_limit IS NOT NULL AND v_customer >= v_customer_limit THEN
      RAISE EXCEPTION 'commerce_promotion_customer_limit_reached' USING ERRCODE = '40001';
    END IF;
    INSERT INTO public.commerce_order_adjustments (
      order_id, kind, scope, amount_minor, promotion_id, definition_fingerprint
    ) VALUES (
      v_order_id, 'promotion_discount', v_discount->>'appliesTo',
      (v_discount->>'amountOffMinor')::bigint,
      v_definition.promotion_id, v_definition.definition_fingerprint
    ) RETURNING * INTO v_adjustment;
    INSERT INTO public.commerce_promotion_claims (
      promotion_id, definition_fingerprint, adjustment_id,
      order_id, client_id, amount_off_minor, expires_at
    ) VALUES (
      v_definition.promotion_id, v_definition.definition_fingerprint, v_adjustment.id,
      v_order_id, p_client_id, v_adjustment.amount_minor,
      now() + make_interval(hours => public.promotion_claim_hold_hours_read())
    ) RETURNING * INTO v_claim;
    INSERT INTO public.commerce_promotion_claim_events (claim_id, event_key, transition)
    VALUES (v_claim.id, 'reserved:' || v_order_id::text, 'reserved');
  END LOOP;
  RETURN v_response;
END;
$$;

-- [HARD-05] Bind challenge redemption to the issued email_fingerprint.
CREATE OR REPLACE FUNCTION public.customer_identity_challenge_redeem(
  p_token_hash text,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_challenge public.customer_identity_challenges%ROWTYPE;
  v_current_principal uuid;
  v_client_email text;
BEGIN
  IF p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;

  SELECT * INTO v_challenge FROM public.customer_identity_challenges
   WHERE token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR v_challenge.used_at IS NOT NULL OR v_challenge.expires_at <= p_now THEN
    RETURN NULL;
  END IF;

  SELECT email, principal_id INTO v_client_email, v_current_principal FROM public.clients
   WHERE id = v_challenge.client_id FOR UPDATE;
  IF NOT FOUND OR v_client_email IS NULL
     OR v_challenge.email_fingerprint <> encode(sha256(convert_to(lower(btrim(v_client_email)), 'UTF8')), 'hex') THEN
    RETURN NULL;
  END IF;
  IF v_current_principal IS NOT NULL AND v_current_principal <> v_challenge.principal_id THEN
    RAISE EXCEPTION 'customer_identity_principal_conflict' USING ERRCODE = '23505';
  END IF;

  UPDATE public.clients
     SET principal_id = v_challenge.principal_id, updated_at = p_now
   WHERE id = v_challenge.client_id;
  UPDATE public.customer_identity_challenges SET used_at = p_now WHERE id = v_challenge.id;
  RETURN jsonb_build_object(
    'principalId', v_challenge.principal_id,
    'email', lower(v_client_email));
END;
$$;

-- [MED-11] Privacy export & erasure for customer_communication_preferences*.
-- openlup:allow-security-definer: privacy erasure/export wrappers lock and read/delete restricted communication preference tables only on service_role-authorized privacy runs.
CREATE OR REPLACE FUNCTION public.customer_preferences_prepare_erasure()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  LOCK TABLE public.customer_payment_preferences,
    public.customer_delivery_preferences,
    public.customer_communication_preferences,
    public.customer_communication_preference_events
    IN SHARE ROW EXCLUSIVE MODE;
  RETURN true;
END;
$$;

CREATE FUNCTION public.customer_communication_preferences_privacy_export(
  p_client uuid,
  p_principal uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_principal uuid;
BEGIN
  v_principal := COALESCE(
    p_principal,
    (SELECT c.principal_id FROM public.clients c WHERE c.id = p_client)
  );
  IF v_principal IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('state', null, 'events', '[]'::jsonb);
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'state',
    (SELECT pg_catalog.to_jsonb(p) FROM public.customer_communication_preferences p WHERE p.principal_id = v_principal),
    'events',
    COALESCE(
      (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(e) ORDER BY e.revision, e.id)
       FROM public.customer_communication_preference_events e
       WHERE e.principal_id = v_principal),
      '[]'::jsonb
    )
  );
END;
$$;

CREATE FUNCTION public.customer_communication_preferences_privacy_erase(
  p_client uuid,
  p_principal uuid DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_principal uuid;
BEGIN
  v_principal := COALESCE(
    p_principal,
    (SELECT c.principal_id FROM public.clients c WHERE c.id = p_client)
  );
  IF v_principal IS NOT NULL THEN
    DELETE FROM public.customer_communication_preference_events WHERE principal_id = v_principal;
    DELETE FROM public.customer_communication_preferences WHERE principal_id = v_principal;
  END IF;
  RETURN true;
END;
$$;

CREATE FUNCTION public.identity_privacy_clear_client_external_ref(p_client_id uuid)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE public.clients
     SET external_ref = NULL
   WHERE id = p_client_id
     AND external_ref IS NOT NULL;
$$;

-- [MED-08] Store SHA-256 grant_digest on subscriber_review_access_grants and look up by digest.
ALTER TABLE public.subscriber_review_access_grants
  ADD COLUMN grant_digest text;

ALTER TABLE public.subscriber_review_access_grants
  ADD CONSTRAINT subscriber_review_access_grants_grant_digest_check
  CHECK (grant_digest IS NULL OR (octet_length(grant_digest) = 64 AND octet_length(translate(grant_digest, '0123456789abcdef', '')) = 0)) NOT VALID;

CREATE INDEX subscriber_review_access_grants_grant_digest_idx
  ON public.subscriber_review_access_grants (grant_digest);

CREATE OR REPLACE FUNCTION public.subscriber_retention_create_intent(
  p_idempotency_key text,
  p_subject_reference text,
  p_subscription_id uuid,
  p_source_reference text,
  p_kind text,
  p_template_reference text,
  p_fingerprint text,
  p_expected_revision integer,
  p_recipient_fingerprint text,
  p_control_key text,
  p_consent_purpose text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_prior public.subscriber_retention_intents%ROWTYPE;
  v_subscription_status text;
  v_refusal text;
  v_access_grant_reference text;
  v_generated_grant text;
  v_id uuid;
BEGIN
  IF p_idempotency_key IS NULL
     OR p_idempotency_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
     OR p_subject_reference IS NULL
     OR p_subject_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
     OR p_source_reference IS NULL
     OR p_source_reference !~ '^(order|subscription):[a-f0-9-]{36}$'
     OR p_kind IS NULL
     OR p_kind NOT IN ('paid_cycle_recap', 'reorder_reminder', 'review_request', 'review_effects', 'winback')
     OR p_template_reference IS NULL
     OR p_template_reference !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
     OR p_fingerprint IS NULL OR p_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_expected_revision IS NULL OR p_expected_revision < 1
     OR p_recipient_fingerprint IS NULL OR p_recipient_fingerprint !~ '^[a-f0-9]{64}$'
     OR p_control_key IS NULL OR p_control_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$'
     OR (p_consent_purpose IS NOT NULL AND btrim(p_consent_purpose) = '') THEN
    RAISE EXCEPTION 'subscriber_retention_intent_invalid' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_idempotency_key, 0));
  SELECT * INTO v_prior FROM public.subscriber_retention_intents
  WHERE idempotency_key = p_idempotency_key FOR UPDATE;
  IF FOUND THEN
    IF v_prior.fingerprint <> p_fingerprint THEN
      RAISE EXCEPTION 'subscriber_retention_intent_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN public.subscriber_retention_intent_result(v_prior.id, true);
  END IF;

  v_refusal := public.subscriber_retention_source_refusal(
    p_kind, p_source_reference, p_subject_reference, p_recipient_fingerprint,
    p_subscription_id
  );
  IF v_refusal IS NULL THEN
    v_refusal := public.subscriber_retention_contract_refusal(
      p_kind, p_template_reference, p_control_key, p_consent_purpose
    );
  END IF;
  IF v_refusal IS NULL THEN
    v_refusal := public.subscriber_retention_eligibility_refusal(
      p_kind, p_source_reference, now()
    );
  END IF;
  IF v_refusal IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.subscriber_profiles
    WHERE subject_reference = p_subject_reference
  ) THEN
    RAISE EXCEPTION 'subscriber_profile_not_found' USING ERRCODE = 'P0002';
  END IF;

  IF v_refusal IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.subscriber_profiles
    WHERE subject_reference = p_subject_reference AND revision = p_expected_revision
  ) THEN
    v_refusal := 'stale_revision';
  END IF;

  IF p_subscription_id IS NOT NULL THEN
    SELECT status INTO v_subscription_status
    FROM public.subscriptions WHERE id = p_subscription_id;
  END IF;
  IF v_refusal IS NULL AND (
    (p_kind IN ('paid_cycle_recap', 'winback') AND v_subscription_status IS NULL)
    OR (p_kind = 'winback' AND v_subscription_status <> 'cancelled')
    OR (p_kind = 'paid_cycle_recap' AND v_subscription_status <> 'active')
    OR (p_kind IN ('reorder_reminder', 'review_request', 'review_effects')
      AND p_subscription_id IS NOT NULL
      AND v_subscription_status IS DISTINCT FROM 'active')
  ) THEN
    v_refusal := 'subscription_state_ineligible';
  END IF;

  IF v_refusal IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.communication_delivery_controls
    WHERE control_key = p_control_key AND enabled IS TRUE
  ) THEN
    v_refusal := 'control_disabled';
  END IF;

  IF v_refusal IS NULL AND p_consent_purpose IS NOT NULL AND (
    p_kind <> 'winback' OR coalesce((SELECT (value_text::jsonb->>'requireRetentionConsent')::boolean
      FROM public.commerce_settings WHERE key = 'subscriber_winback_policy'), true)
  ) AND NOT EXISTS (
    SELECT 1 FROM public.communication_recipient_consents
    WHERE recipient_fingerprint = p_recipient_fingerprint
      AND purpose = p_consent_purpose
      AND state = 'granted'
  ) THEN
    v_refusal := 'consent_missing';
  END IF;

  IF v_refusal IS NULL AND p_kind = 'review_effects' AND NOT EXISTS (
    SELECT 1 FROM public.subscriber_retention_intents AS request
    WHERE request.kind = 'review_request'
      AND request.status = 'accepted'
      AND request.source_reference = p_source_reference
      AND request.subject_reference = p_subject_reference
      AND request.recipient_fingerprint = p_recipient_fingerprint
  ) THEN
    v_refusal := 'review_request_not_accepted';
  END IF;
  IF v_refusal IS NULL THEN
    v_refusal := public.subscriber_retention_idempotency_refusal(
      p_kind, p_source_reference, p_idempotency_key
    );
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(p_source_reference || '|' || p_kind, 0));
  IF v_refusal IS NULL AND p_kind <> 'winback' AND EXISTS (
    SELECT 1 FROM public.subscriber_retention_intents AS semantic_prior
    WHERE semantic_prior.source_reference = p_source_reference
      AND semantic_prior.kind = p_kind
      AND semantic_prior.status <> 'refused'
  ) THEN
    v_refusal := 'source_kind_already_planned';
  END IF;

  IF v_refusal IS NULL AND p_kind IN ('review_request', 'review_effects') THEN
    v_generated_grant := 'review-grant:' || gen_random_uuid()::text;
    INSERT INTO public.subscriber_review_access_grants(
      order_id, kind, grant_reference, grant_digest, expires_at
    ) VALUES (
      split_part(p_source_reference, ':', 2)::uuid,
      p_kind,
      v_generated_grant,
      encode(sha256(convert_to(v_generated_grant, 'UTF8')), 'hex'),
      now() + interval '30 days'
    )
    ON CONFLICT (order_id, kind) DO UPDATE
      SET grant_digest = COALESCE(
        public.subscriber_review_access_grants.grant_digest,
        encode(sha256(convert_to(public.subscriber_review_access_grants.grant_reference, 'UTF8')), 'hex')
      )
    RETURNING grant_reference INTO v_access_grant_reference;
  END IF;

  INSERT INTO public.subscriber_retention_intents(
    idempotency_key, subject_reference, subscription_id, source_reference, access_grant_reference, kind,
    template_reference, fingerprint, expected_revision, recipient_fingerprint,
    control_key, consent_purpose, status, refusal
  ) VALUES (
    p_idempotency_key, p_subject_reference, p_subscription_id, p_source_reference, v_access_grant_reference, p_kind,
    p_template_reference, p_fingerprint, p_expected_revision, p_recipient_fingerprint,
    p_control_key, p_consent_purpose,
    CASE WHEN v_refusal IS NULL THEN 'planned' ELSE 'refused' END,
    v_refusal
  ) RETURNING id INTO v_id;
  RETURN public.subscriber_retention_intent_result(v_id, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.order_review_resolve_order(p_grant text, p_now timestamptz)
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
  SELECT g.order_id FROM public.subscriber_review_access_grants g
  JOIN public.subscriber_retention_intents i
    ON i.access_grant_reference=g.grant_reference AND i.kind=g.kind
   AND i.source_reference='order:'||g.order_id::text AND i.status='accepted'
  WHERE (g.grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
         OR (g.grant_digest IS NULL AND g.grant_reference = p_grant))
    AND g.revoked_at IS NULL AND g.expires_at>p_now
    AND NOT EXISTS (SELECT 1 FROM public.commerce_order_reviews x
      WHERE x.order_id=g.order_id AND x.access_revoked_at IS NOT NULL)
    AND (g.kind='review_request' OR (g.kind='review_effects' AND EXISTS(
      SELECT 1 FROM public.subscriber_retention_intents r
      WHERE r.kind='review_request' AND r.status='accepted'
        AND r.source_reference=i.source_reference AND r.subject_reference=i.subject_reference
        AND r.recipient_fingerprint=i.recipient_fingerprint)))
  LIMIT 1
$$;

CREATE FUNCTION public.order_review_resolve_order_by_reference(p_grant_ref text, p_now timestamptz)
RETURNS uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
  SELECT g.order_id FROM public.subscriber_review_access_grants g
  JOIN public.subscriber_retention_intents i
    ON i.access_grant_reference=g.grant_reference AND i.kind=g.kind
   AND i.source_reference='order:'||g.order_id::text AND i.status='accepted'
  WHERE g.grant_reference=p_grant_ref AND g.revoked_at IS NULL AND g.expires_at>p_now
    AND NOT EXISTS (SELECT 1 FROM public.commerce_order_reviews x
      WHERE x.order_id=g.order_id AND x.access_revoked_at IS NOT NULL)
    AND (g.kind='review_request' OR (g.kind='review_effects' AND EXISTS(
      SELECT 1 FROM public.subscriber_retention_intents r
      WHERE r.kind='review_request' AND r.status='accepted'
        AND r.source_reference=i.source_reference AND r.subject_reference=i.subject_reference
        AND r.recipient_fingerprint=i.recipient_fingerprint)))
  LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.order_review_read(p_grant text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_grant_ref text; v_review public.commerce_order_reviews%ROWTYPE;
BEGIN
  v_order:=public.order_review_resolve_order(p_grant,p_now); IF v_order IS NULL THEN RETURN NULL; END IF;
  SELECT g.grant_reference INTO v_grant_ref FROM public.subscriber_review_access_grants g
    WHERE (g.grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
           OR (g.grant_digest IS NULL AND g.grant_reference = p_grant))
      AND g.order_id = v_order AND g.revoked_at IS NULL AND g.expires_at > p_now
    LIMIT 1;
  SELECT * INTO v_review FROM public.commerce_order_reviews WHERE order_id=v_order;
  IF NOT FOUND THEN RETURN jsonb_build_object('review',NULL,'media','[]'::jsonb); END IF;
  RETURN jsonb_build_object('review',public.order_review_json(v_review),'media',
    (SELECT COALESCE(jsonb_agg(public.order_review_media_json(m) ORDER BY m.created_at,m.id),'[]'::jsonb)
      FROM public.commerce_order_review_media m WHERE m.review_id=v_review.id
        AND m.authorizing_grant_reference=v_grant_ref AND m.state='confirmed'));
END $$;

CREATE OR REPLACE FUNCTION public.order_review_submit(p_grant text, p_rating integer, p_comment text, p_fingerprint text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_review public.commerce_order_reviews%ROWTYPE;
  v_canonical_fingerprint text;
BEGIN
  IF p_grant IS NULL OR p_rating IS NULL OR p_rating NOT BETWEEN 1 AND 5 OR p_fingerprint IS NULL
     OR p_fingerprint !~ '^[a-f0-9]{64}$' OR p_now IS NULL
     OR (p_comment IS NOT NULL AND (char_length(p_comment)<1 OR char_length(p_comment)>2000))
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  IF p_comment IS NOT NULL AND p_comment<>btrim(p_comment)
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  v_canonical_fingerprint:=encode(sha256(convert_to(p_rating::text||chr(10)||COALESCE(p_comment,''),'UTF8')),'hex');
  IF p_fingerprint<>v_canonical_fingerprint
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  v_order:=public.order_review_resolve_order(p_grant,p_now); IF v_order IS NULL THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.subscriber_review_access_grants
    WHERE (grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
           OR (grant_digest IS NULL AND grant_reference = p_grant))
      AND revoked_at IS NULL AND expires_at>p_now FOR UPDATE;
  IF NOT FOUND OR public.order_review_resolve_order(p_grant,p_now) IS DISTINCT FROM v_order THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('order-review:'||v_order::text,0));
  SELECT * INTO v_review FROM public.commerce_order_reviews WHERE order_id=v_order FOR UPDATE;
  IF FOUND THEN
    IF v_review.submission_fingerprint<>p_fingerprint THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
    RETURN public.order_review_json(v_review,true);
  END IF;
  INSERT INTO public.commerce_order_reviews(order_id,review_reference,rating,comment,submission_fingerprint,created_at,updated_at)
  VALUES(v_order,'order-review:'||gen_random_uuid()::text,p_rating,p_comment,p_fingerprint,p_now,p_now) RETURNING * INTO v_review;
  INSERT INTO public.commerce_order_review_audit(review_id,actor_reference,action,before_state,after_state,command_fingerprint,occurred_at)
  VALUES(v_review.id,'customer-grant','submit','{}',public.order_review_json(v_review),p_fingerprint,p_now);
  RETURN public.order_review_json(v_review,false);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_create_media_intent(p_grant text, p_type text, p_length integer, p_capability_digest text, p_command_key text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_review public.commerce_order_reviews%ROWTYPE; v_media public.commerce_order_review_media%ROWTYPE;
  v_fingerprint text; v_grant_kind text; v_grant_ref text; v_media_id uuid:=gen_random_uuid();
BEGIN
  IF p_grant IS NULL OR p_type IS NULL OR p_type NOT IN ('image/jpeg','image/png','image/webp')
     OR p_length IS NULL OR p_length NOT BETWEEN 1 AND 20971520 OR p_capability_digest IS NULL
     OR p_capability_digest !~ '^[a-f0-9]{64}$' OR p_command_key IS NULL
     OR p_command_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$' OR p_now IS NULL
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  v_fingerprint:=encode(sha256(convert_to(p_type||':'||p_length::text||':'||p_capability_digest,'UTF8')),'hex');
  v_order:=public.order_review_resolve_order(p_grant,p_now); IF v_order IS NULL THEN RETURN NULL; END IF;
  SELECT grant_reference, kind INTO v_grant_ref, v_grant_kind FROM public.subscriber_review_access_grants
    WHERE (grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
           OR (grant_digest IS NULL AND grant_reference = p_grant))
      AND revoked_at IS NULL AND expires_at>p_now FOR UPDATE;
  IF NOT FOUND OR public.order_review_resolve_order(p_grant,p_now) IS DISTINCT FROM v_order THEN RETURN NULL; END IF;
  SELECT * INTO v_review FROM public.commerce_order_reviews WHERE order_id=v_order FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media
    WHERE review_id=v_review.id AND intent_command_key=p_command_key FOR UPDATE;
  IF FOUND THEN
    IF v_media.intent_fingerprint<>v_fingerprint THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
    RETURN jsonb_build_object('media',public.order_review_media_json(v_media),'uploadExpiresAt',v_media.capability_expires_at,'replayed',true);
  END IF;
  IF (SELECT count(*) FROM public.commerce_order_review_media WHERE review_id=v_review.id AND state<>'deleted')>=10
  THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
  INSERT INTO public.commerce_order_review_media(id,review_id,media_reference,declared_content_type,declared_byte_length,
    object_key,authorizing_grant_reference,authorizing_grant_kind,capability_digest,capability_expires_at,
    intent_command_key,intent_fingerprint,created_at,updated_at)
  VALUES(v_media_id,v_review.id,'order-review-media:'||v_media_id::text,p_type,p_length,
    'review/'||v_review.id::text||'/'||v_media_id::text,v_grant_ref,v_grant_kind,p_capability_digest,
    p_now+interval '10 minutes',p_command_key,v_fingerprint,p_now,p_now)
  RETURNING * INTO v_media;
  INSERT INTO public.commerce_order_review_audit(review_id,media_id,actor_reference,action,before_state,after_state,command_fingerprint,idempotency_key,occurred_at)
  VALUES(v_review.id,v_media.id,'customer-grant','media_intent','{}',public.order_review_media_json(v_media),v_fingerprint,p_command_key,p_now);
  RETURN jsonb_build_object('media',public.order_review_media_json(v_media),'uploadExpiresAt',v_media.capability_expires_at,'replayed',false);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_confirm_media(p_grant text, p_media_ref text, p_digest text, p_command_key text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_grant_ref text; v_review public.commerce_order_reviews%ROWTYPE; v_media public.commerce_order_review_media%ROWTYPE;
  v_receipt public.commerce_order_review_command_receipts%ROWTYPE; v_fp text; v_before jsonb;
BEGIN
  IF p_grant IS NULL OR p_media_ref IS NULL OR p_media_ref !~ '^order-review-media:[a-f0-9-]{36}$'
     OR p_digest IS NULL OR p_digest !~ '^[a-f0-9]{64}$' OR p_command_key IS NULL
     OR p_command_key !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$' OR p_now IS NULL
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  v_order:=public.order_review_resolve_order(p_grant,p_now); IF v_order IS NULL THEN RETURN NULL; END IF;
  SELECT grant_reference INTO v_grant_ref FROM public.subscriber_review_access_grants
    WHERE (grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
           OR (grant_digest IS NULL AND grant_reference = p_grant))
      AND revoked_at IS NULL AND expires_at>p_now FOR UPDATE;
  IF NOT FOUND OR public.order_review_resolve_order(p_grant,p_now) IS DISTINCT FROM v_order THEN RETURN NULL; END IF;
  SELECT * INTO v_review FROM public.commerce_order_reviews WHERE order_id=v_order FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media WHERE review_id=v_review.id AND media_reference=p_media_ref FOR UPDATE;
  IF NOT FOUND OR v_media.authorizing_grant_reference<>v_grant_ref THEN RETURN NULL; END IF;
  v_fp:=encode(sha256(convert_to(v_review.review_reference||':'||p_media_ref||':'||p_digest,'UTF8')),'hex');
  SELECT * INTO v_receipt FROM public.commerce_order_review_command_receipts
    WHERE command_kind='media_confirm' AND command_key=p_command_key;
  IF FOUND THEN
    IF v_receipt.fingerprint<>v_fp THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
    RETURN v_receipt.result||jsonb_build_object('replayed',true);
  END IF;
  IF v_media.state NOT IN ('stored','confirmed') OR v_media.observed_digest<>p_digest
  THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
  IF v_media.state='confirmed' THEN RETURN public.order_review_media_json(v_media)||jsonb_build_object('replayed',true); END IF;
  v_before:=public.order_review_media_json(v_media);
  IF v_media.state='stored' THEN
    UPDATE public.commerce_order_review_media SET state='confirmed',reconcile_receipt=NULL,
      reconcile_claimed_at=NULL,reconcile_state_version=NULL,state_version=state_version+1,updated_at=p_now
      WHERE id=v_media.id RETURNING * INTO v_media;
    INSERT INTO public.commerce_order_review_audit(review_id,media_id,actor_reference,action,before_state,after_state,command_fingerprint,idempotency_key,occurred_at)
    VALUES(v_review.id,v_media.id,'customer-grant','media_confirm',v_before,public.order_review_media_json(v_media),v_fp,p_command_key,p_now);
  END IF;
  INSERT INTO public.commerce_order_review_command_receipts(command_kind,command_key,fingerprint,result)
    VALUES('media_confirm',p_command_key,v_fp,public.order_review_media_json(v_media));
  RETURN public.order_review_media_json(v_media)||jsonb_build_object('replayed',false);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_read_media(p_grant text, p_media_ref text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_order uuid; v_grant_ref text; v_media public.commerce_order_review_media%ROWTYPE;
BEGIN
  v_order:=public.order_review_resolve_order(p_grant,p_now); IF v_order IS NULL THEN RETURN NULL; END IF;
  SELECT g.grant_reference INTO v_grant_ref FROM public.subscriber_review_access_grants g
    WHERE (g.grant_digest = encode(sha256(convert_to(p_grant, 'UTF8')), 'hex')
           OR (g.grant_digest IS NULL AND g.grant_reference = p_grant))
      AND g.order_id = v_order AND g.revoked_at IS NULL AND g.expires_at > p_now
    LIMIT 1;
  SELECT m.* INTO v_media FROM public.commerce_order_review_media m
    JOIN public.commerce_order_reviews r ON r.id=m.review_id
    WHERE r.order_id=v_order AND m.media_reference=p_media_ref
      AND m.authorizing_grant_reference=v_grant_ref AND m.state='confirmed';
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('media',public.order_review_media_json(v_media),'objectKey',v_media.object_key);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_admit_media_upload(p_capability text, p_type text, p_length integer, p_writer text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_media public.commerce_order_review_media%ROWTYPE; v_order uuid; v_grant text;
BEGIN
  IF p_capability IS NULL OR p_capability !~ '^[a-f0-9]{64}$' OR p_type IS NULL
     OR p_type NOT IN ('image/jpeg','image/png','image/webp') OR p_length IS NULL
     OR p_length NOT BETWEEN 1 AND 20971520 OR p_writer IS NULL
     OR p_writer !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$' OR p_now IS NULL
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media WHERE capability_digest=p_capability;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT order_id INTO v_order FROM public.commerce_order_reviews WHERE id=v_media.review_id;
  IF v_media.declared_content_type<>p_type OR v_media.declared_byte_length<>p_length
  THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
  v_grant:=v_media.authorizing_grant_reference;
  PERFORM 1 FROM public.subscriber_review_access_grants
    WHERE grant_reference=v_grant AND kind=v_media.authorizing_grant_kind FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF public.order_review_resolve_order_by_reference(v_grant,p_now) IS DISTINCT FROM v_order THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media WHERE capability_digest=p_capability FOR UPDATE;
  IF v_media.state IN ('stored','confirmed') AND v_media.capability_consumed_at IS NOT NULL THEN
    RETURN jsonb_build_object('kind','complete','media',public.order_review_media_json(v_media));
  END IF;
  IF v_media.state<>'pending' OR v_media.capability_consumed_at IS NOT NULL OR v_media.capability_expires_at<=p_now THEN RETURN NULL; END IF;
  IF v_media.writer_reference IS NOT NULL OR v_media.temp_key IS NOT NULL OR v_media.reconcile_receipt IS NOT NULL
  THEN RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
  UPDATE public.commerce_order_review_media SET writer_reference=p_writer,
    writer_lease_version=writer_lease_version+1,writer_lease_expires_at=p_now+interval '2 minutes',
    temp_key='tmp/'||encode(sha256(convert_to(p_writer,'UTF8')),'hex')||'-part',reconcile_receipt=NULL,
    reconcile_claimed_at=NULL,reconcile_state_version=NULL,state_version=state_version+1,updated_at=p_now
    WHERE id=v_media.id RETURNING * INTO v_media;
  RETURN jsonb_build_object('kind','lease','media',public.order_review_media_json(v_media),
    'leaseVersion',v_media.writer_lease_version,'leaseExpiresAt',v_media.writer_lease_expires_at,
    'objectKey',v_media.object_key,'declaredContentType',v_media.declared_content_type,
    'declaredByteLength',v_media.declared_byte_length);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_lock_media_finalize(p_capability text, p_writer text, p_lease bigint, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_media public.commerce_order_review_media%ROWTYPE; v_order uuid; v_grant text;
BEGIN
  IF p_capability IS NULL OR p_writer IS NULL OR p_lease IS NULL OR p_now IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media WHERE capability_digest=p_capability;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT order_id INTO v_order FROM public.commerce_order_reviews WHERE id=v_media.review_id;
  v_grant:=v_media.authorizing_grant_reference;
  PERFORM 1 FROM public.subscriber_review_access_grants
    WHERE grant_reference=v_grant AND kind=v_media.authorizing_grant_kind FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF public.order_review_resolve_order_by_reference(v_grant,p_now) IS DISTINCT FROM v_order THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media WHERE id=v_media.id FOR UPDATE;
  IF v_media.state<>'pending' OR v_media.capability_consumed_at IS NOT NULL
     OR v_media.writer_reference IS DISTINCT FROM p_writer OR v_media.writer_lease_version<>p_lease
     OR v_media.writer_lease_expires_at<=p_now THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('media',public.order_review_media_json(v_media));
END $$;

CREATE OR REPLACE FUNCTION public.order_review_claim_media_reconcile(p_limit integer, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_media public.commerce_order_review_media%ROWTYPE; v_tasks jsonb:='[]'::jsonb;
  v_receipt text; v_order uuid;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_now IS NULL
  THEN RAISE EXCEPTION 'order_review_invalid' USING ERRCODE='22023'; END IF;
  FOR v_media IN SELECT * FROM public.commerce_order_review_media
    WHERE ((state='cleanup_pending' AND next_attempt_at<=p_now)
       OR (state='pending' AND ((writer_reference IS NOT NULL AND writer_lease_expires_at<=p_now)
         OR (writer_reference IS NULL AND capability_expires_at<=p_now))))
      AND (reconcile_claimed_at IS NULL OR reconcile_claimed_at<=p_now-interval '5 minutes')
    ORDER BY COALESCE(next_attempt_at,writer_lease_expires_at,capability_expires_at),id
    FOR UPDATE SKIP LOCKED LIMIT p_limit
  LOOP
    IF v_media.state='pending' AND NOT
       (v_media.writer_reference IS NULL AND v_media.capability_expires_at<=p_now) THEN
      SELECT order_id INTO v_order FROM public.commerce_order_reviews WHERE id=v_media.review_id;
      IF public.order_review_resolve_order_by_reference(v_media.authorizing_grant_reference,p_now) IS DISTINCT FROM v_order THEN
        UPDATE public.commerce_order_review_media SET state='cleanup_pending',writer_reference=NULL,
          writer_lease_expires_at=NULL,next_attempt_at=p_now,state_version=state_version+1,updated_at=p_now
          WHERE id=v_media.id RETURNING * INTO v_media;
      END IF;
    END IF;
    v_receipt:='reconcile:'||gen_random_uuid()::text;
    UPDATE public.commerce_order_review_media SET reconcile_receipt=v_receipt,reconcile_claimed_at=p_now,
      reconcile_state_version=state_version WHERE id=v_media.id;
    v_tasks:=v_tasks||jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('receipt',v_receipt,
      'kind',CASE WHEN v_media.state='cleanup_pending' OR v_media.writer_reference IS NULL THEN 'delete' ELSE 'finalize' END,
      'objectKey',v_media.object_key,'tempKey',v_media.temp_key,
      'expectedDeclaredContentType',v_media.declared_content_type,'expectedDeclaredByteLength',v_media.declared_byte_length)));
  END LOOP;
  RETURN jsonb_build_object('tasks',v_tasks);
END $$;

CREATE OR REPLACE FUNCTION public.order_review_complete_media_reconcile(p_receipt text, p_outcome text, p_type text, p_length integer, p_digest text, p_reason text, p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_catalog, pg_temp AS $$
DECLARE v_media public.commerce_order_review_media%ROWTYPE; v_before jsonb; v_order uuid;
BEGIN
  IF p_receipt IS NULL OR p_outcome IS NULL OR p_now IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media
    WHERE reconcile_receipt=p_receipt AND reconcile_state_version=state_version;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_outcome='stored' THEN
    SELECT order_id INTO v_order FROM public.commerce_order_reviews WHERE id=v_media.review_id;
    PERFORM 1 FROM public.subscriber_review_access_grants
      WHERE grant_reference=v_media.authorizing_grant_reference AND kind=v_media.authorizing_grant_kind FOR UPDATE;
    IF NOT FOUND OR public.order_review_resolve_order_by_reference(v_media.authorizing_grant_reference,p_now) IS DISTINCT FROM v_order THEN
      SELECT * INTO v_media FROM public.commerce_order_review_media
        WHERE reconcile_receipt=p_receipt AND reconcile_state_version=state_version FOR UPDATE;
      IF NOT FOUND THEN RETURN NULL; END IF;
      UPDATE public.commerce_order_review_media SET state='cleanup_pending',writer_reference=NULL,
        writer_lease_expires_at=NULL,next_attempt_at=p_now,reconcile_receipt=NULL,reconcile_claimed_at=NULL,
        reconcile_state_version=NULL,state_version=state_version+1,updated_at=p_now WHERE id=v_media.id;
      RETURN jsonb_build_object('ok',true);
    END IF;
  END IF;
  SELECT * INTO v_media FROM public.commerce_order_review_media
    WHERE reconcile_receipt=p_receipt AND reconcile_state_version=state_version FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF; v_before:=public.order_review_media_json(v_media);
  IF p_outcome='stored' AND v_media.state='pending' AND p_type=v_media.declared_content_type
     AND p_length=v_media.declared_byte_length AND p_digest~'^[a-f0-9]{64}$' THEN
    UPDATE public.commerce_order_review_media SET state='stored',observed_content_type=p_type,observed_byte_length=p_length,
      observed_digest=p_digest,capability_consumed_at=p_now,writer_reference=NULL,writer_lease_expires_at=NULL,temp_key=NULL,
      reconcile_receipt=NULL,reconcile_claimed_at=NULL,reconcile_state_version=NULL,
      state_version=state_version+1,updated_at=p_now WHERE id=v_media.id RETURNING * INTO v_media;
    INSERT INTO public.commerce_order_review_audit(review_id,media_id,actor_reference,action,before_state,after_state,command_fingerprint,occurred_at)
      VALUES(v_media.review_id,v_media.id,'reconciler','media_stored',v_before,public.order_review_media_json(v_media),p_digest,p_now);
  ELSIF p_outcome='deleted' AND (v_media.state='cleanup_pending' OR
        (v_media.state='pending' AND v_media.writer_reference IS NULL AND v_media.capability_expires_at<=p_now)) THEN
    UPDATE public.commerce_order_review_media SET state='deleted',next_attempt_at=NULL,temp_key=NULL,
      writer_reference=NULL,writer_lease_expires_at=NULL,
      reconcile_receipt=NULL,reconcile_claimed_at=NULL,reconcile_state_version=NULL,
      state_version=state_version+1,updated_at=p_now WHERE id=v_media.id RETURNING * INTO v_media;
    INSERT INTO public.commerce_order_review_audit(review_id,media_id,actor_reference,action,before_state,after_state,command_fingerprint,occurred_at)
      VALUES(v_media.review_id,v_media.id,'reconciler','media_cleanup',v_before,public.order_review_media_json(v_media),repeat('0',64),p_now);
  ELSIF p_outcome='retry' AND p_reason='object_absent' AND v_media.state='pending' THEN
    UPDATE public.commerce_order_review_media SET writer_reference=NULL,writer_lease_expires_at=NULL,temp_key=NULL,
      next_attempt_at=NULL,retry_count=retry_count+1,reconcile_receipt=NULL,reconcile_claimed_at=NULL,
      reconcile_state_version=NULL,state_version=state_version+1,updated_at=p_now WHERE id=v_media.id;
  ELSIF p_outcome='retry' AND p_reason IS NOT NULL AND char_length(p_reason) BETWEEN 1 AND 128 THEN
    UPDATE public.commerce_order_review_media SET state='cleanup_pending',writer_reference=NULL,
      writer_lease_expires_at=NULL,next_attempt_at=p_now+make_interval(secs=>LEAST(3600,30*(retry_count+1))),
      retry_count=retry_count+1,reconcile_receipt=NULL,reconcile_claimed_at=NULL,reconcile_state_version=NULL,
      state_version=state_version+1,updated_at=p_now WHERE id=v_media.id;
  ELSE RAISE EXCEPTION 'order_review_conflict' USING ERRCODE='23505'; END IF;
  RETURN jsonb_build_object('ok',true);
END $$;

REVOKE ALL ON FUNCTION public.commerce_canonical_customer_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.customer_communication_preferences_privacy_export(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.customer_communication_preferences_privacy_erase(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.identity_privacy_clear_client_external_ref(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.order_review_resolve_order_by_reference(text, timestamptz) FROM PUBLIC;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_canonical_customer_email(text), public.customer_communication_preferences_privacy_export(uuid, uuid), public.customer_communication_preferences_privacy_erase(uuid, uuid), public.identity_privacy_clear_client_external_ref(uuid), public.order_review_resolve_order_by_reference(text, timestamptz) FROM anon';
  END IF;
END; $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_canonical_customer_email(text), public.customer_communication_preferences_privacy_export(uuid, uuid), public.customer_communication_preferences_privacy_erase(uuid, uuid), public.identity_privacy_clear_client_external_ref(uuid), public.order_review_resolve_order_by_reference(text, timestamptz) FROM authenticated';
  END IF;
END; $$;

DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_canonical_customer_email(text), public.customer_communication_preferences_privacy_export(uuid, uuid), public.customer_communication_preferences_privacy_erase(uuid, uuid), public.identity_privacy_clear_client_external_ref(uuid), public.order_review_resolve_order_by_reference(text, timestamptz) TO service_role';
  END IF;
END; $$;
