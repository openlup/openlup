-- Managed SQL Wave 2A:
--   1. Freeze commerce_orders.metadata->'invoiceBuyerSnapshot' on subscription cycle order creation.
--   2. Reject duplicate orderItemId lines, enforce cumulative non-rejected return quantities,
--      and acquire FOR UPDATE locks in commerce_return_request_create / approve / reject.
--   3. Coerce client-supplied company verification claims on public.customer_orderer_profiles
--      when written by anon/authenticated roles.
--   4. Add outbox_events active/terminal retention indexes and preserve failure evidence on
--      job_lease_lost in platform_finish_job_run / _v2 / _v3.

SET LOCAL lock_timeout = '2s';

-- ===========================================================================
-- 1. Renewal cycle-order invoiceBuyerSnapshot freezing
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.subscription_create_cycle_order_with_outbox(
  p_idempotency_key text,
  p_subscription_id uuid,
  p_cycle_number integer,
  p_scheduled_at timestamp with time zone,
  p_template_snapshot jsonb,
  p_pricing_snapshot jsonb,
  p_order_snapshot jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_catalog', 'pg_temp'
AS $_$
DECLARE
  v_scope constant text := 'subscription.cycle_order.create';
  v_payment_event_type constant text := 'commerce.subscription_payment.requested';
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_client public.clients%ROWTYPE;
  v_orderer public.customer_orderer_profiles%ROWTYPE;
  v_billing_address public.addresses%ROWTYPE;
  v_shipping_address public.addresses%ROWTYPE;
  v_buyer_source text;
  v_address_source text;
  v_buyer_name text;
  v_buyer_email text;
  v_company_name text;
  v_tax_id_raw text;
  v_buyer_address jsonb;
  v_invoice_buyer_snapshot jsonb;
  v_cycle_id uuid;
  v_order_id uuid;
  v_payment_id uuid;
  v_response jsonb;
  v_totals jsonb;
  v_order_currencies text[];
  v_currency text;
  v_line jsonb;
  v_line_ordinal integer;
  v_sku_id uuid;
  v_line_total bigint;
  v_line_net bigint;
  v_line_vat bigint;
  v_line_rate integer;
  v_line_sum numeric := 0;
  v_line_net_sum numeric := 0;
  v_frozen_rate integer;
  v_mixed_vat boolean := false;
  v_delivery_net bigint;
  v_quote_expected_net bigint;
  v_expected_net bigint;
  v_line_totals integer[];
  v_allocations integer[];
  v_subtotal bigint;
  v_discount bigint;
  v_shipping bigint;
  v_shipping_discount bigint;
  v_net_total bigint;
  v_tax bigint;
  v_total bigint;
  v_effective integer;
BEGIN
  IF p_idempotency_key IS NULL
    OR btrim(p_idempotency_key) = ''
    OR length(p_idempotency_key) < 8
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_idempotency_key'
      USING ERRCODE = '22023';
  END IF;

  IF p_subscription_id IS NULL
    OR p_cycle_number IS NULL
    OR p_cycle_number < 1
    OR p_scheduled_at IS NULL
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_identity'
      USING ERRCODE = '22023';
  END IF;

  IF p_template_snapshot IS NULL
    OR jsonb_typeof(p_template_snapshot) <> 'object'
    OR p_template_snapshot->>'cadence_days' IS NULL
    OR (p_template_snapshot->>'cadence_days')::integer < 1
    OR jsonb_typeof(p_template_snapshot->'lines') <> 'array'
    OR jsonb_array_length(p_template_snapshot->'lines') = 0
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_template_snapshot'
      USING ERRCODE = '22023';
  END IF;

  IF p_pricing_snapshot IS NULL OR jsonb_typeof(p_pricing_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_pricing_snapshot'
      USING ERRCODE = '22023';
  END IF;

  IF p_order_snapshot IS NULL
    OR jsonb_typeof(p_order_snapshot) <> 'object'
    OR p_order_snapshot->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR p_order_snapshot->>'source' IS DISTINCT FROM 'subscription.own_engine.v0'
    OR p_order_snapshot->>'status' IS DISTINCT FROM 'pending_payment'
    OR p_order_snapshot->>'paymentStatus' IS DISTINCT FROM 'pending'
    OR p_order_snapshot->>'currency' IS NULL
    OR NOT (p_order_snapshot->>'currency') ~ '^[A-Z]{3}$'
    OR p_order_snapshot->>'taxIncluded' IS DISTINCT FROM 'true'
    OR jsonb_typeof(p_order_snapshot->'lines') <> 'array'
    OR jsonb_array_length(p_order_snapshot->'lines') = 0
    OR jsonb_typeof(p_order_snapshot->'totals') <> 'object'
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_order_snapshot'
      USING ERRCODE = '22023';
  END IF;

  SELECT *
    INTO v_subscription
    FROM public.subscriptions
   WHERE id = p_subscription_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_cycle_order_subscription_not_found'
      USING ERRCODE = '22023';
  END IF;

  IF v_subscription.status <> 'active' THEN
    RAISE EXCEPTION 'subscription_cycle_order_subscription_not_active'
      USING ERRCODE = '22023';
  END IF;

  IF v_subscription.payment_method_ref IS NULL OR btrim(v_subscription.payment_method_ref) = '' THEN
    RAISE EXCEPTION 'subscription_cycle_order_missing_payment_method'
      USING ERRCODE = '22023';
  END IF;

  v_request_fingerprint := md5(
    p_subscription_id::text || '|' ||
    p_cycle_number::text || '|' ||
    p_scheduled_at::text || '|' ||
    p_template_snapshot::text || '|' ||
    p_pricing_snapshot::text || '|' ||
    p_order_snapshot::text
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
      RETURN jsonb_set(
        v_existing.response_payload,
        '{subscriptionCycleOrder,replayed}',
        'true'::jsonb,
        false
      );
    END IF;

    RAISE EXCEPTION 'subscription_cycle_order_idempotency_conflict'
      USING ERRCODE = '23505';
  END IF;

  v_totals := p_order_snapshot->'totals';
  IF v_totals#>>'{subtotalGross,amountMinor}' IS NULL
    OR NOT (v_totals#>>'{subtotalGross,amountMinor}') ~ '^[0-9]+$'
    OR v_totals#>>'{discountTotalGross,amountMinor}' IS NULL
    OR NOT (v_totals#>>'{discountTotalGross,amountMinor}') ~ '^[0-9]+$'
    OR v_totals#>>'{netTotal,amountMinor}' IS NULL
    OR NOT (v_totals#>>'{netTotal,amountMinor}') ~ '^[0-9]+$'
    OR v_totals#>>'{taxTotal,amountMinor}' IS NULL
    OR NOT (v_totals#>>'{taxTotal,amountMinor}') ~ '^[0-9]+$'
    OR v_totals#>>'{totalGross,amountMinor}' IS NULL
    OR NOT (v_totals#>>'{totalGross,amountMinor}') ~ '^[0-9]+$'
    OR (v_totals ? 'shippingGross'
      AND NOT COALESCE(v_totals#>>'{shippingGross,amountMinor}', '') ~ '^[0-9]+$')
    OR (v_totals ? 'shippingDiscountGross'
      AND NOT COALESCE(v_totals#>>'{shippingDiscountGross,amountMinor}', '') ~ '^[0-9]+$')
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_invalid_totals'
      USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(
           DISTINCT node.currency_code COLLATE "C"
           ORDER BY node.currency_code COLLATE "C"
         )
    INTO v_order_currencies
    FROM (
      SELECT COALESCE(header.currency_code, '(absent)') AS currency_code
        FROM (
          VALUES
            (true, p_order_snapshot->>'currency'),
            (true, v_totals#>>'{subtotalGross,currency}'),
            (true, v_totals#>>'{discountTotalGross,currency}'),
            (true, v_totals#>>'{netTotal,currency}'),
            (true, v_totals#>>'{taxTotal,currency}'),
            (true, v_totals#>>'{totalGross,currency}'),
            (v_totals ? 'shippingGross',
              v_totals#>>'{shippingGross,currency}'),
            (v_totals ? 'shippingDiscountGross',
              v_totals#>>'{shippingDiscountGross,currency}')
        ) AS header(is_present, currency_code)
       WHERE header.is_present
      UNION ALL
      SELECT COALESCE(line_node.currency_code, '(absent)')
        FROM jsonb_array_elements(p_order_snapshot->'lines') AS order_line(value)
        CROSS JOIN LATERAL (
          VALUES
            (order_line.value#>>'{unitPriceGross,currency}'),
            (order_line.value#>>'{lineSubtotalGross,currency}'),
            (order_line.value#>>'{tax,netAmount,currency}'),
            (order_line.value#>>'{tax,vatAmount,currency}'),
            (order_line.value#>>'{tax,grossAmount,currency}')
        ) AS line_node(currency_code)
    ) AS node;

  IF v_order_currencies IS NULL
    OR array_length(v_order_currencies, 1) <> 1
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_mixed_currency: %',
      array_to_string(v_order_currencies, ', ')
      USING ERRCODE = '22023',
            HINT = 'Every money node of one order must carry the same currency. Requote the cart in a single currency; (absent) marks a money node that carries no currency at all.';
  END IF;

  v_currency := v_order_currencies[1];

  IF v_currency <> public.platform_settlement_currency() THEN
    RAISE EXCEPTION 'subscription_cycle_order_currency_not_accepted: %', v_currency
      USING ERRCODE = '22023',
            HINT = 'This deployment settles in the currency recorded in commerce_settings.settlement_currency. Price the order in that currency, or change the settlement profile first.';
  END IF;

  v_subtotal := (v_totals#>>'{subtotalGross,amountMinor}')::bigint;
  v_discount := (v_totals#>>'{discountTotalGross,amountMinor}')::bigint;
  v_shipping := COALESCE((v_totals#>>'{shippingGross,amountMinor}')::bigint, 0);
  v_shipping_discount := COALESCE(
    (v_totals#>>'{shippingDiscountGross,amountMinor}')::bigint,
    0
  );
  v_net_total := (v_totals#>>'{netTotal,amountMinor}')::bigint;
  v_tax := (v_totals#>>'{taxTotal,amountMinor}')::bigint;
  v_total := (v_totals#>>'{totalGross,amountMinor}')::bigint;

  IF v_subtotal > 2147483647
    OR v_discount > 2147483647
    OR v_shipping > 2147483647
    OR v_shipping_discount > 2147483647
    OR v_net_total > 2147483647
    OR v_tax > 2147483647
    OR v_total > 2147483647
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_money_overflow'
      USING ERRCODE = '22003';
  END IF;

  IF v_discount > v_subtotal OR v_shipping_discount > v_shipping THEN
    RAISE EXCEPTION 'subscription_cycle_order_discount_out_of_range'
      USING ERRCODE = '22023';
  END IF;

  IF v_total <> v_subtotal - v_discount + v_shipping - v_shipping_discount
    OR v_total <> v_net_total + v_tax
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_totals_mismatch'
      USING ERRCODE = '22023';
  END IF;

  FOR v_line, v_line_ordinal IN
    SELECT value, ordinality::integer
      FROM jsonb_array_elements(p_order_snapshot->'lines') WITH ORDINALITY
  LOOP
    IF v_line->>'quantity' IS NULL
      OR NOT (v_line->>'quantity') ~ '^[1-9][0-9]*$'
      OR v_line#>>'{unitPriceGross,amountMinor}' IS NULL
      OR NOT (v_line#>>'{unitPriceGross,amountMinor}') ~ '^[0-9]+$'
      OR v_line#>>'{lineSubtotalGross,amountMinor}' IS NULL
      OR NOT (v_line#>>'{lineSubtotalGross,amountMinor}') ~ '^[0-9]+$'
      OR v_line#>>'{tax,vatRateBps}' IS NULL
      OR NOT (v_line#>>'{tax,vatRateBps}') ~ '^[0-9]+$'
      OR v_line#>>'{tax,netAmount,amountMinor}' IS NULL
      OR NOT (v_line#>>'{tax,netAmount,amountMinor}') ~ '^[0-9]+$'
      OR v_line#>>'{tax,vatAmount,amountMinor}' IS NULL
      OR NOT (v_line#>>'{tax,vatAmount,amountMinor}') ~ '^[0-9]+$'
      OR v_line#>>'{tax,grossAmount,amountMinor}' IS NULL
      OR NOT (v_line#>>'{tax,grossAmount,amountMinor}') ~ '^[0-9]+$'
    THEN
      RAISE EXCEPTION 'subscription_cycle_order_invalid_line: %', v_line_ordinal
        USING ERRCODE = '22023';
    END IF;

    v_line_total := (v_line#>>'{lineSubtotalGross,amountMinor}')::bigint;
    v_line_net := (v_line#>>'{tax,netAmount,amountMinor}')::bigint;
    v_line_vat := (v_line#>>'{tax,vatAmount,amountMinor}')::bigint;
    v_line_rate := (v_line#>>'{tax,vatRateBps}')::integer;

    IF v_frozen_rate IS NULL THEN
      v_frozen_rate := v_line_rate;
    ELSIF v_frozen_rate <> v_line_rate THEN
      IF v_discount <> 0 OR v_totals ?| ARRAY['shippingGross', 'shippingDiscountGross', 'deliveryTotal'] THEN
        RAISE EXCEPTION 'subscription_cycle_order_mixed_vat_rates'
          USING ERRCODE = '22023';
      END IF;
      v_mixed_vat := true;
    END IF;

    IF v_line_total > 2147483647
      OR v_line_net > 2147483647
      OR v_line_vat > 2147483647
      OR v_line_rate > 10000
      OR (v_line#>>'{unitPriceGross,amountMinor}')::numeric
        * (v_line->>'quantity')::numeric <> v_line_total::numeric
      OR (v_line#>>'{tax,grossAmount,amountMinor}')::numeric <> v_line_total::numeric
      OR v_line_net + v_line_vat <> v_line_total
      OR v_line_net <> round(
        v_line_total::numeric * 10000::numeric / (10000 + v_line_rate)::numeric
      )::bigint
    THEN
      RAISE EXCEPTION 'subscription_cycle_order_line_money_mismatch: %', v_line_ordinal
        USING ERRCODE = '22023';
    END IF;

    v_line_sum := v_line_sum + v_line_total::numeric;
    v_line_net_sum := v_line_net_sum + v_line_net::numeric;
  END LOOP;

  IF v_line_sum <> v_subtotal::numeric THEN
    RAISE EXCEPTION 'subscription_cycle_order_line_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(
           (value#>>'{lineSubtotalGross,amountMinor}')::integer
           ORDER BY ordinality
         )
    INTO v_line_totals
    FROM jsonb_array_elements(p_order_snapshot->'lines') WITH ORDINALITY;
  v_allocations := public.commerce_allocate_discount_to_lines(
    v_line_totals,
    v_discount::integer
  );

  IF v_mixed_vat THEN
    v_delivery_net := 0;
    v_expected_net := v_line_net_sum::bigint + v_delivery_net;
    v_quote_expected_net := v_expected_net;
  ELSE
    SELECT COALESCE(sum(round(
             (line_total::bigint - allocated::bigint)::numeric * 10000::numeric
             / (10000 + v_frozen_rate)::numeric
           )), 0)::bigint
      INTO v_expected_net
      FROM unnest(v_line_totals, v_allocations) AS allocation(line_total, allocated);
    v_delivery_net := round(
      (v_shipping - v_shipping_discount)::numeric * 10000::numeric
      / (10000 + v_frozen_rate)::numeric
    )::bigint;
    v_expected_net := v_expected_net + v_delivery_net;
    v_quote_expected_net := v_line_net_sum::bigint
      - round(
        v_discount::numeric * 10000::numeric / (10000 + v_frozen_rate)::numeric
      )::bigint
      + round(
        v_shipping::numeric * 10000::numeric / (10000 + v_frozen_rate)::numeric
      )::bigint
      - round(
        v_shipping_discount::numeric * 10000::numeric
        / (10000 + v_frozen_rate)::numeric
      )::bigint;
  END IF;
  IF v_net_total NOT IN (v_quote_expected_net, v_expected_net)
    OR v_tax <> v_total - v_net_total
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_tax_totals_mismatch'
      USING ERRCODE = '22023';
  END IF;

  -- Freeze invoice buyer facts at cycle-order creation time so later profile
  -- or address mutations never rewrite historical cycle-order invoicing facts.
  SELECT *
    INTO v_client
    FROM public.clients
   WHERE id = v_subscription.client_id;

  SELECT *
    INTO v_orderer
    FROM public.customer_orderer_profiles
   WHERE client_id = v_subscription.client_id
   ORDER BY is_default DESC, updated_at DESC, id
   LIMIT 1;

  IF v_subscription.billing_address_id IS NOT NULL THEN
    SELECT *
      INTO v_billing_address
      FROM public.addresses
     WHERE id = v_subscription.billing_address_id
       AND client_id = v_subscription.client_id
       AND kind IN ('billing', 'both');
  END IF;

  IF v_billing_address.id IS NULL THEN
    SELECT *
      INTO v_billing_address
      FROM public.addresses
     WHERE client_id = v_subscription.client_id
       AND kind IN ('billing', 'both')
     ORDER BY is_default DESC, updated_at DESC, id
     LIMIT 1;
  END IF;

  IF v_subscription.shipping_address_id IS NOT NULL THEN
    SELECT *
      INTO v_shipping_address
      FROM public.addresses
     WHERE id = v_subscription.shipping_address_id
       AND client_id = v_subscription.client_id;
  END IF;

  IF v_shipping_address.id IS NULL THEN
    SELECT *
      INTO v_shipping_address
      FROM public.addresses
     WHERE client_id = v_subscription.client_id
       AND kind IN ('shipping', 'both')
     ORDER BY is_default DESC, updated_at DESC, id
     LIMIT 1;
  END IF;

  IF v_orderer.id IS NOT NULL OR v_billing_address.id IS NOT NULL THEN
    v_buyer_source := CASE
      WHEN v_orderer.id IS NOT NULL THEN 'customer_orderer_profile'
      ELSE 'customer_billing_address'
    END;
    v_address_source := CASE
      WHEN v_billing_address.id IS NOT NULL THEN 'customer_billing_address'
      WHEN v_shipping_address.id IS NOT NULL THEN 'shipping_address_legacy_fallback'
      ELSE NULL
    END;
    v_buyer_name := coalesce(
      NULLIF(v_orderer.full_name, ''),
      NULLIF(v_billing_address.recipient_name, ''),
      NULLIF(concat_ws(' ', v_client.first_name, v_client.last_name), ''),
      v_client.email
    );
    v_buyer_email := coalesce(NULLIF(v_orderer.email, ''), v_client.email);
    v_company_name := coalesce(NULLIF(v_orderer.company_name, ''), NULLIF(v_billing_address.company_name, ''));
    v_tax_id_raw := coalesce(NULLIF(v_orderer.tax_id, ''), NULLIF(v_billing_address.tax_id, ''));
    v_buyer_address := CASE
      WHEN v_billing_address.id IS NOT NULL THEN jsonb_build_object(
        'addressId', v_billing_address.id,
        'line1', v_billing_address.line1,
        'line2', v_billing_address.line2,
        'city', v_billing_address.city,
        'postalCode', v_billing_address.postal_code,
        'country', v_billing_address.country,
        'source', 'customer_billing_address'
      )
      WHEN v_shipping_address.id IS NOT NULL THEN jsonb_build_object(
        'addressId', v_shipping_address.id,
        'line1', v_shipping_address.line1,
        'line2', v_shipping_address.line2,
        'city', v_shipping_address.city,
        'postalCode', v_shipping_address.postal_code,
        'country', v_shipping_address.country,
        'source', 'shipping_address_legacy_fallback'
      )
      ELSE NULL
    END;
  ELSE
    v_buyer_source := 'legacy_shipping_address_fallback';
    v_address_source := CASE
      WHEN v_shipping_address.id IS NOT NULL THEN 'legacy_shipping_address_fallback'
      ELSE NULL
    END;
    v_buyer_name := coalesce(
      NULLIF(v_shipping_address.recipient_name, ''),
      NULLIF(concat_ws(' ', v_client.first_name, v_client.last_name), ''),
      v_client.email
    );
    v_buyer_email := v_client.email;
    v_company_name := NULLIF(v_shipping_address.company_name, '');
    v_tax_id_raw := NULLIF(v_shipping_address.tax_id, '');
    v_buyer_address := CASE
      WHEN v_shipping_address.id IS NOT NULL THEN jsonb_build_object(
        'addressId', v_shipping_address.id,
        'line1', v_shipping_address.line1,
        'line2', v_shipping_address.line2,
        'city', v_shipping_address.city,
        'postalCode', v_shipping_address.postal_code,
        'country', v_shipping_address.country,
        'source', 'legacy_shipping_address_fallback'
      )
      ELSE NULL
    END;
  END IF;

  v_invoice_buyer_snapshot := jsonb_build_object(
    'name', v_buyer_name,
    'email', v_buyer_email,
    'companyName', v_company_name,
    'taxId', v_tax_id_raw,
    'source', v_buyer_source,
    'addressSource', v_address_source,
    'ordererProfileId', v_orderer.id,
    'billingAddressId', v_billing_address.id,
    'shippingAddressId', v_shipping_address.id,
    'address', v_buyer_address
  );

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
    jsonb_build_object('boundary', 'subscription_create_cycle_order_with_outbox')
  );

  INSERT INTO public.subscription_cycles (
    subscription_id,
    cycle_number,
    scheduled_at,
    status,
    template_version,
    template_snapshot,
    pricing_snapshot,
    payment_method_ref,
    engine_idempotency_key
  )
  VALUES (
    p_subscription_id,
    p_cycle_number,
    p_scheduled_at,
    'payment_pending',
    v_subscription.template_version,
    p_template_snapshot,
    p_pricing_snapshot,
    v_subscription.payment_method_ref,
    p_idempotency_key
  )
  RETURNING id INTO v_cycle_id;

  INSERT INTO public.commerce_orders (
    client_id,
    status,
    currency,
    subtotal_cents,
    discount_cents,
    shipping_cents,
    shipping_discount_cents,
    tax_cents,
    total_cents,
    region_code,
    mode,
    size_constraint,
    subscription_id,
    subscription_cycle_id,
    metadata
  )
  VALUES (
    v_subscription.client_id,
    'pending_payment',
    v_currency,
    v_subtotal::integer,
    v_discount::integer,
    v_shipping::integer,
    v_shipping_discount::integer,
    (v_total - v_expected_net)::integer,
    v_total::integer,
    v_subscription.region_code,
    'subscription_cycle',
    v_subscription.size_constraint,
    p_subscription_id,
    v_cycle_id,
    jsonb_build_object(
      'paymentStatus', 'pending',
      'orderSnapshot', p_order_snapshot,
      'pricingSnapshot', p_pricing_snapshot,
      'invoiceBuyerSnapshot', v_invoice_buyer_snapshot,
      'source', 'subscription.own_engine.v0'
    )
  )
  RETURNING id INTO v_order_id;

  FOR v_line, v_line_ordinal IN
    SELECT value, ordinality::integer
      FROM jsonb_array_elements(p_order_snapshot->'lines') WITH ORDINALITY
  LOOP
    SELECT id
      INTO v_sku_id
      FROM public.catalog_skus
     WHERE sku = v_line->>'sku';

    IF v_sku_id IS NULL THEN
      RAISE EXCEPTION 'subscription_cycle_order_unknown_sku: %', v_line->>'sku'
        USING ERRCODE = '22023';
    END IF;

    v_line_total := (v_line#>>'{lineSubtotalGross,amountMinor}')::integer;
    v_effective := v_line_total::integer - v_allocations[v_line_ordinal];
    INSERT INTO public.commerce_order_items (
      order_id,
      sku_id,
      quantity,
      unit_price_cents,
      total_cents,
      discount_allocated_cents,
      effective_total_cents,
      effective_net_cents,
      mode_at_line,
      variant_snapshot,
      size_constraint_contribution,
      vat_rate_bps,
      product_snapshot
    )
    VALUES (
      v_order_id,
      v_sku_id,
      (v_line->>'quantity')::integer,
      (v_line#>>'{unitPriceGross,amountMinor}')::integer,
      v_line_total::integer,
      v_allocations[v_line_ordinal],
      v_effective,
      round(
        v_effective::numeric * 10000::numeric
        / (10000 + (v_line#>>'{tax,vatRateBps}')::integer)::numeric
      )::integer,
      COALESCE(v_line->>'modeAtLine', 'subscription'),
      COALESCE(v_line->'variantSnapshot', '{}'::jsonb),
      COALESCE((v_line->>'sizeConstraintContribution')::numeric, (v_line->>'quantity')::numeric),
      (v_line#>>'{tax,vatRateBps}')::integer,
      jsonb_build_object(
        'sku', v_line->>'sku',
        'productSlug', v_line->>'productSlug',
        'quoteLine', v_line,
        'source', 'subscription.own_engine.v0'
      )
    );
  END LOOP;

  IF (
    SELECT COALESCE(sum(effective_total_cents::numeric), 0)
      FROM public.commerce_order_items
     WHERE order_id = v_order_id
  ) + v_shipping::numeric - v_shipping_discount::numeric <> v_total::numeric THEN
    RAISE EXCEPTION 'subscription_cycle_order_effective_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  IF (
    SELECT COALESCE(sum(effective_net_cents::numeric), 0)
      FROM public.commerce_order_items
     WHERE order_id = v_order_id
  ) + v_delivery_net <> v_expected_net::numeric THEN
    RAISE EXCEPTION 'subscription_cycle_order_effective_net_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.commerce_payments (
    order_id,
    provider,
    status,
    amount_cents,
    currency,
    metadata
  )
  VALUES (
    v_order_id,
    'own_engine_payment',
    'pending',
    v_total::integer,
    v_currency,
    jsonb_build_object(
      'paymentMethodRef', v_subscription.payment_method_ref,
      'subscriptionId', p_subscription_id,
      'subscriptionCycleId', v_cycle_id,
      'idempotencyKey', p_idempotency_key,
      'source', 'subscription.own_engine.v0'
    )
  )
  RETURNING id INTO v_payment_id;

  UPDATE public.subscription_cycles
     SET order_id = v_order_id,
         payment_id = v_payment_id,
         updated_at = now()
   WHERE id = v_cycle_id;

  INSERT INTO public.outbox_events (
    aggregate_type,
    aggregate_id,
    event_type,
    idempotency_key,
    payload,
    metadata
  )
  VALUES (
    'commerce_payment',
    v_payment_id,
    v_payment_event_type,
    p_idempotency_key,
    jsonb_build_object(
      'subscriptionId', p_subscription_id,
      'cycleId', v_cycle_id,
      'cycleNumber', p_cycle_number,
      'orderId', v_order_id,
      'paymentId', v_payment_id,
      'paymentMethodRef', v_subscription.payment_method_ref,
      'amount', jsonb_build_object(
        'amountMinor', v_total::integer,
        'currency', v_currency
      ),
      'source', 'subscription.own_engine.v0'
    ),
    jsonb_build_object('boundary', 'subscription_create_cycle_order_with_outbox')
  );

  INSERT INTO public.subscription_events (
    subscription_id,
    cycle_id,
    event_type,
    idempotency_key,
    payload
  )
  VALUES (
    p_subscription_id,
    v_cycle_id,
    'subscription.payment_requested',
    p_idempotency_key || ':subscription_event',
    jsonb_build_object(
      'orderId', v_order_id,
      'paymentId', v_payment_id,
      'paymentOutboxEventType', v_payment_event_type,
      'source', 'subscription.own_engine.v0'
    )
  );

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'subscriptionCycleOrder', jsonb_build_object(
      'subscriptionId', p_subscription_id,
      'cycleId', v_cycle_id,
      'cycleNumber', p_cycle_number,
      'orderId', 'order_' || v_order_id::text,
      'paymentId', 'payment_' || v_payment_id::text,
      'status', 'payment_pending',
      'outboxEventType', v_payment_event_type,
      'idempotencyKey', p_idempotency_key,
      'replayed', false
    )
  );

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object(
           'subscriptionId', p_subscription_id,
           'cycleId', v_cycle_id,
           'orderId', 'order_' || v_order_id::text,
           'paymentId', 'payment_' || v_payment_id::text
         )
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$_$;

REVOKE ALL ON FUNCTION public.subscription_create_cycle_order_with_outbox(text, uuid, integer, timestamp with time zone, jsonb, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_create_cycle_order_with_outbox(text, uuid, integer, timestamp with time zone, jsonb, jsonb, jsonb) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.subscription_create_cycle_order_with_outbox(text, uuid, integer, timestamp with time zone, jsonb, jsonb, jsonb) TO service_role;

-- ===========================================================================
-- 2. Return-request cumulative quantity cap, duplicate line rejection, FOR UPDATE
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.commerce_return_request_create(
  p_idempotency_key text,
  p_order_id uuid,
  p_lines jsonb,
  p_reason_code text,
  p_customer_note text DEFAULT NULL::text,
  p_requested_by uuid DEFAULT NULL::uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_order public.commerce_orders%ROWTYPE;
  v_request public.commerce_return_requests%ROWTYPE;
  v_item public.commerce_order_items%ROWTYPE;
  v_client_id uuid;
  v_constraint text;
  v_lines jsonb;
  v_fingerprint text;
  v_prior_fingerprint text;
  v_line jsonb;
  v_order_item_id uuid;
  v_seen_item_ids uuid[] := ARRAY[]::uuid[];
  v_prior_returned_qty bigint;
  v_quantity integer;
  v_sku text;
  v_disposition text;
BEGIN
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) < 8
    OR p_order_id IS NULL
    OR p_reason_code NOT IN ('damaged','wrong_item','not_as_described','pet_refused','changed_mind','other')
    OR p_lines IS NULL OR jsonb_typeof(p_lines) <> 'array' OR jsonb_array_length(p_lines) = 0
  THEN
    RAISE EXCEPTION 'commerce_return_request_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT id INTO v_client_id FROM public.clients WHERE auth_user_id = p_requested_by;
  IF v_client_id IS NULL THEN
    RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_order FROM public.commerce_orders
    WHERE id = p_order_id AND client_id = v_client_id FOR UPDATE;
  IF v_order.id IS NULL THEN
    RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_request FROM public.commerce_return_requests
    WHERE idempotency_key = btrim(p_idempotency_key);
  IF FOUND AND (v_request.requested_by IS DISTINCT FROM p_requested_by
    OR v_request.order_id IS DISTINCT FROM p_order_id) THEN
    RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(
    'commerce-return-request:' || v_client_id::text || ':' || btrim(p_idempotency_key), 0));
  SELECT * INTO v_request FROM public.commerce_return_requests
    WHERE idempotency_key = btrim(p_idempotency_key);
  IF FOUND THEN
    IF v_request.requested_by IS DISTINCT FROM p_requested_by
      OR v_request.order_id IS DISTINCT FROM p_order_id THEN
      RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
    END IF;

    SELECT jsonb_agg(line ORDER BY line) INTO v_lines FROM (
      SELECT jsonb_build_object(
        'orderItemId', (value->>'orderItemId')::uuid,
        'quantity', NULLIF(value->>'quantity', '')::integer,
        'sku', COALESCE(NULLIF(btrim(value->>'sku'), ''), item.product_snapshot->>'sku', 'unknown'),
        'restockDisposition', COALESCE(NULLIF(btrim(value->>'restockDisposition'), ''), 'restock')
      ) AS line
      FROM jsonb_array_elements(p_lines)
      LEFT JOIN public.commerce_order_items item
        ON item.id = (value->>'orderItemId')::uuid AND item.order_id = p_order_id
    ) normalized;
    v_fingerprint := encode(sha256(convert_to(jsonb_build_object(
      'orderId', p_order_id, 'requestedBy', p_requested_by, 'reasonCode', p_reason_code,
      'customerNote', NULLIF(btrim(coalesce(p_customer_note, '')), ''),
      'lines', v_lines)::text, 'UTF8')), 'hex');
    SELECT payload->>'commandFingerprint' INTO v_prior_fingerprint
      FROM public.commerce_return_operations
      WHERE return_request_id = v_request.id AND operation_type = 'requested'
        AND idempotency_key = btrim(p_idempotency_key) || ':requested';
    IF v_prior_fingerprint IS NULL THEN
      SELECT jsonb_agg(line ORDER BY line) INTO v_lines FROM (
        SELECT jsonb_build_object(
          'orderItemId', order_item_id, 'quantity', quantity,
          'sku', sku, 'restockDisposition', restock_disposition
        ) AS line
        FROM public.commerce_return_lines WHERE return_request_id = v_request.id
      ) normalized;
      v_prior_fingerprint := encode(sha256(convert_to(jsonb_build_object(
        'orderId', v_request.order_id, 'requestedBy', v_request.requested_by,
        'reasonCode', v_request.reason_code, 'customerNote', v_request.customer_note,
        'lines', v_lines)::text, 'UTF8')), 'hex');
    END IF;
    IF v_prior_fingerprint IS DISTINCT FROM v_fingerprint THEN
      RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
    END IF;
    RETURN jsonb_build_object(
      'contractVersion', 'commerce.returns.v0', 'returnRequestId', v_request.id,
      'status', v_request.status, 'replayed', true
    );
  END IF;

  IF NOT pg_try_advisory_xact_lock(hashtextextended(
    'commerce-return-request-key:' || btrim(p_idempotency_key), 0)) THEN
    RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_order.status NOT IN ('paid','fulfilled') THEN
    RAISE EXCEPTION 'commerce_return_request_order_not_returnable' USING ERRCODE = '22023';
  END IF;

  -- Validate every line, reject duplicate orderItemId entries, and enforce
  -- cumulative returned quantity across prior non-rejected requests before insert.
  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines) LOOP
    IF v_line IS NULL
      OR jsonb_typeof(v_line) <> 'object'
      OR NULLIF(btrim(coalesce(v_line->>'orderItemId', '')), '') IS NULL
      OR NOT ((v_line->>'orderItemId') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
      OR NULLIF(btrim(coalesce(v_line->>'quantity', '')), '') IS NULL
      OR NOT (btrim(v_line->>'quantity') ~ '^-?[0-9]+$')
    THEN
      RAISE EXCEPTION 'commerce_return_request_invalid_line' USING ERRCODE = '22023';
    END IF;

    v_order_item_id := (v_line->>'orderItemId')::uuid;
    v_quantity := btrim(v_line->>'quantity')::integer;
    IF v_quantity IS NULL OR v_quantity <= 0 THEN
      RAISE EXCEPTION 'commerce_return_request_invalid_line' USING ERRCODE = '22023';
    END IF;

    IF v_order_item_id = ANY (v_seen_item_ids) THEN
      RAISE EXCEPTION 'commerce_return_request_duplicate_line' USING ERRCODE = '22023';
    END IF;
    v_seen_item_ids := array_append(v_seen_item_ids, v_order_item_id);

    SELECT * INTO v_item FROM public.commerce_order_items
      WHERE id = v_order_item_id AND order_id = p_order_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'commerce_return_request_line_not_in_order' USING ERRCODE = '22023';
    END IF;

    SELECT COALESCE(sum(rl.quantity), 0)::bigint
      INTO v_prior_returned_qty
      FROM public.commerce_return_lines rl
      JOIN public.commerce_return_requests rr
        ON rr.id = rl.return_request_id
     WHERE rr.order_id = p_order_id
       AND rl.order_item_id = v_item.id
       AND rr.status <> 'rejected';

    IF (v_prior_returned_qty + v_quantity::bigint) > v_item.quantity::bigint THEN
      RAISE EXCEPTION 'commerce_return_request_quantity_exceeds_ordered' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  BEGIN
    INSERT INTO public.commerce_return_requests (
      order_id, status, reason_code, customer_note, requested_by, idempotency_key
    ) VALUES (
      p_order_id, 'requested', p_reason_code, NULLIF(btrim(coalesce(p_customer_note, '')), ''),
      p_requested_by, btrim(p_idempotency_key)
    ) RETURNING * INTO v_request;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'commerce_return_requests_idempotency_key_key' THEN
      RAISE EXCEPTION 'commerce_return_request_order_not_found' USING ERRCODE = '22023';
    END IF;
    RAISE;
  END;

  FOR v_line IN SELECT value FROM jsonb_array_elements(p_lines) LOOP
    v_order_item_id := (v_line->>'orderItemId')::uuid;
    v_quantity := btrim(v_line->>'quantity')::integer;
    v_sku := btrim(coalesce(v_line->>'sku', ''));
    v_disposition := coalesce(NULLIF(btrim(coalesce(v_line->>'restockDisposition', '')), ''), 'restock');

    SELECT * INTO v_item FROM public.commerce_order_items
      WHERE id = v_order_item_id AND order_id = p_order_id;

    INSERT INTO public.commerce_return_lines (
      return_request_id, order_item_id, sku, quantity, restock_disposition
    ) VALUES (
      v_request.id, v_item.id,
      coalesce(NULLIF(v_sku, ''), coalesce(v_item.product_snapshot->>'sku', 'unknown')),
      v_quantity, v_disposition
    );
  END LOOP;

  SELECT jsonb_agg(line ORDER BY line) INTO v_lines FROM (
    SELECT jsonb_build_object(
      'orderItemId', order_item_id, 'quantity', quantity,
      'sku', sku, 'restockDisposition', restock_disposition
    ) AS line
    FROM public.commerce_return_lines WHERE return_request_id = v_request.id
  ) normalized;
  v_fingerprint := encode(sha256(convert_to(jsonb_build_object(
    'orderId', p_order_id, 'requestedBy', p_requested_by, 'reasonCode', p_reason_code,
    'customerNote', v_request.customer_note, 'lines', v_lines)::text, 'UTF8')), 'hex');
  INSERT INTO public.commerce_return_operations (
    return_request_id, actor_user_id, operation_type, source, idempotency_key, payload
  ) VALUES (
    v_request.id, p_requested_by, 'requested', 'customer',
    btrim(p_idempotency_key) || ':requested',
    jsonb_build_object('reasonCode', p_reason_code, 'commandFingerprint', v_fingerprint)
  ) ON CONFLICT (idempotency_key) DO NOTHING;
  RETURN jsonb_build_object(
    'contractVersion', 'commerce.returns.v0', 'returnRequestId', v_request.id,
    'status', v_request.status, 'replayed', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_return_request_create(text,uuid,jsonb,text,text,uuid) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_return_request_create(text,uuid,jsonb,text,text,uuid) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.commerce_return_request_create(text,uuid,jsonb,text,text,uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_return_approve(
  p_idempotency_key text,
  p_return_request_id uuid,
  p_approved_by uuid,
  p_refund_mode text DEFAULT 'full'::text,
  p_refund_amount_cents integer DEFAULT NULL::integer,
  p_admin_note text DEFAULT NULL::text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_request public.commerce_return_requests%ROWTYPE;
  v_op_key text := btrim(coalesce(p_idempotency_key,'')) || ':approved';
BEGIN
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) < 8
    OR p_return_request_id IS NULL
    OR p_refund_mode NOT IN ('full','partial','none')
    OR (p_refund_mode = 'partial' AND (p_refund_amount_cents IS NULL OR p_refund_amount_cents < 0))
  THEN
    RAISE EXCEPTION 'commerce_return_approve_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_request
    FROM public.commerce_return_requests
   WHERE id = p_return_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_return_approve_not_found' USING ERRCODE = '22023';
  END IF;

  -- Idempotent replay: already approved with this operation key.
  IF EXISTS (SELECT 1 FROM public.commerce_return_operations WHERE idempotency_key = v_op_key) THEN
    RETURN jsonb_build_object('contractVersion','commerce.returns.v0','returnRequestId',v_request.id,'status',v_request.status,'replayed',true);
  END IF;
  IF v_request.status <> 'requested' THEN
    RAISE EXCEPTION 'commerce_return_approve_invalid_state' USING ERRCODE = '22023';
  END IF;

  UPDATE public.commerce_return_requests
     SET status = 'approved',
         approved_by = p_approved_by,
         refund_mode = p_refund_mode,
         refund_amount_cents = CASE WHEN p_refund_mode = 'partial' THEN p_refund_amount_cents ELSE refund_amount_cents END,
         admin_note = COALESCE(NULLIF(btrim(coalesce(p_admin_note,'')), ''), admin_note),
         updated_at = now()
   WHERE id = p_return_request_id;

  INSERT INTO public.commerce_return_operations (
    return_request_id, actor_user_id, operation_type, source, idempotency_key, payload
  )
  VALUES (
    p_return_request_id, p_approved_by, 'approved', 'admin', v_op_key,
    jsonb_build_object('refundMode', p_refund_mode)
  );

  RETURN jsonb_build_object('contractVersion','commerce.returns.v0','returnRequestId',p_return_request_id,'status','approved','replayed',false);
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_return_approve(text,uuid,uuid,text,integer,text) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_return_approve(text,uuid,uuid,text,integer,text) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.commerce_return_approve(text,uuid,uuid,text,integer,text) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_return_reject(
  p_idempotency_key text,
  p_return_request_id uuid,
  p_approved_by uuid,
  p_admin_note text DEFAULT NULL::text
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_request public.commerce_return_requests%ROWTYPE;
  v_op_key text := btrim(coalesce(p_idempotency_key,'')) || ':rejected';
BEGIN
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) < 8 OR p_return_request_id IS NULL THEN
    RAISE EXCEPTION 'commerce_return_reject_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_request
    FROM public.commerce_return_requests
   WHERE id = p_return_request_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_return_reject_not_found' USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM public.commerce_return_operations WHERE idempotency_key = v_op_key) THEN
    RETURN jsonb_build_object('contractVersion','commerce.returns.v0','returnRequestId',v_request.id,'status',v_request.status,'replayed',true);
  END IF;
  IF v_request.status <> 'requested' THEN
    RAISE EXCEPTION 'commerce_return_reject_invalid_state' USING ERRCODE = '22023';
  END IF;

  UPDATE public.commerce_return_requests
     SET status = 'rejected',
         approved_by = p_approved_by,
         admin_note = COALESCE(NULLIF(btrim(coalesce(p_admin_note,'')), ''), admin_note),
         updated_at = now()
   WHERE id = p_return_request_id;

  INSERT INTO public.commerce_return_operations (
    return_request_id, actor_user_id, operation_type, source, idempotency_key, payload
  )
  VALUES (p_return_request_id, p_approved_by, 'rejected', 'admin', v_op_key, '{}'::jsonb);

  RETURN jsonb_build_object('contractVersion','commerce.returns.v0','returnRequestId',p_return_request_id,'status','rejected','replayed',false);
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_return_reject(text,uuid,uuid,text) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_return_reject(text,uuid,uuid,text) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.commerce_return_reject(text,uuid,uuid,text) TO service_role;

-- ===========================================================================
-- 3. customer_orderer_profiles browser/SSR verification coercion trigger
-- ===========================================================================

CREATE OR REPLACE FUNCTION public.customer_orderer_profiles_guard_verification()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user IN ('anon', 'authenticated') THEN
    -- Preserve server-verified state when the caller only toggles is_default/updated_at.
    IF TG_OP = 'UPDATE'
       AND (NEW.is_default IS DISTINCT FROM OLD.is_default OR NEW.updated_at IS DISTINCT FROM OLD.updated_at)
       AND NEW.client_id IS NOT DISTINCT FROM OLD.client_id
       AND NEW.label IS NOT DISTINCT FROM OLD.label
       AND NEW.full_name IS NOT DISTINCT FROM OLD.full_name
       AND NEW.email IS NOT DISTINCT FROM OLD.email
       AND NEW.phone IS NOT DISTINCT FROM OLD.phone
       AND NEW.company_name IS NOT DISTINCT FROM OLD.company_name
       AND NEW.tax_id IS NOT DISTINCT FROM OLD.tax_id
       AND NEW.source IS NOT DISTINCT FROM OLD.source
       AND NEW.company_verification_level IS NOT DISTINCT FROM OLD.company_verification_level
       AND NEW.company_identity_source IS NOT DISTINCT FROM OLD.company_identity_source
       AND NEW.company_identity_evidence_hash IS NOT DISTINCT FROM OLD.company_identity_evidence_hash
    THEN
      RETURN NEW;
    END IF;

    IF NEW.company_verification_level IS NOT NULL
       AND NEW.company_verification_level IN ('registry_verified', 'provider_verified')
    THEN
      NEW.company_verification_level := 'manual_unverified';
    END IF;
    NEW.company_identity_source := NULL;
    NEW.company_identity_evidence_hash := NULL;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.customer_orderer_profiles_guard_verification() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_customer_orderer_profiles_guard_verification ON public.customer_orderer_profiles;
CREATE TRIGGER trg_customer_orderer_profiles_guard_verification
  BEFORE INSERT OR UPDATE ON public.customer_orderer_profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.customer_orderer_profiles_guard_verification();

-- ===========================================================================
-- 4. outbox_events active/terminal indexes & job_lease_lost evidence preservation
-- ===========================================================================

CREATE INDEX IF NOT EXISTS idx_outbox_events_active_claim
  ON public.outbox_events (status, available_at, created_at, id)
  WHERE status IN ('pending', 'processing', 'failed');

CREATE INDEX IF NOT EXISTS idx_outbox_events_active_aggregate_order
  ON public.outbox_events (aggregate_type, aggregate_id, created_at, id)
  WHERE status IN ('pending', 'processing', 'failed');

CREATE INDEX IF NOT EXISTS idx_outbox_events_active_event_type
  ON public.outbox_events (event_type)
  WHERE status IN ('pending', 'processing', 'failed');

CREATE INDEX IF NOT EXISTS outbox_events_terminal_retention_scan
  ON public.outbox_events (status, processed_at, created_at, id)
  WHERE status IN ('processed', 'discarded');

CREATE OR REPLACE FUNCTION public.platform_finish_job_run(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked_count integer DEFAULT NULL::integer,
  p_updated_count integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  -- Lock the control row first so claim and finish never race over lease ownership.
  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked_count = NULL,
           updated_count = NULL,
           error = COALESCE(NULLIF(pg_catalog.btrim(p_error), ''), runs.error, 'job_lease_lost'),
           metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata || pg_catalog.jsonb_build_object('leaseLost', true)
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running';
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked_count = p_checked_count,
         updated_count = p_updated_count,
         error = p_error,
         metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_finish_job_run(text, uuid, text, integer, integer, text, jsonb) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run(text, uuid, text, integer, integer, text, jsonb) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.platform_finish_job_run(text, uuid, text, integer, integer, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.platform_finish_job_run_v2(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked integer DEFAULT NULL::integer,
  p_updated integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_support_code text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked = NULL,
           updated = NULL,
           checked_count = NULL,
           updated_count = NULL,
           error = COALESCE(NULLIF(pg_catalog.btrim(p_error), ''), runs.error, 'job_lease_lost'),
           support_code = COALESCE(NULLIF(pg_catalog.btrim(p_support_code), ''), runs.support_code),
           metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata || pg_catalog.jsonb_build_object('leaseLost', true)
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running';
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked = p_checked,
         updated = p_updated,
         checked_count = p_checked,
         updated_count = p_updated,
         error = p_error,
         support_code = p_support_code,
         metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_until = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_finish_job_run_v2(text, uuid, text, integer, integer, text, text, jsonb) FROM PUBLIC, anon, authenticated;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run_v2(text, uuid, text, integer, integer, text, text, jsonb) FROM openlup_mcp_reader';
END IF; END; $$;
GRANT EXECUTE ON FUNCTION public.platform_finish_job_run_v2(text, uuid, text, integer, integer, text, text, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.platform_finish_job_run_v3(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked integer DEFAULT NULL::integer,
  p_updated integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_support_code text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked = NULL,
           updated = NULL,
           checked_count = NULL,
           updated_count = NULL,
           error = COALESCE(NULLIF(pg_catalog.btrim(p_error), ''), runs.error, 'job_lease_lost'),
           support_code = COALESCE(NULLIF(pg_catalog.btrim(p_support_code), ''), runs.support_code),
           metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata || pg_catalog.jsonb_build_object('leaseLost', true)
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running'
       AND runs.trigger_kind IS NOT NULL;
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked = p_checked,
         updated = p_updated,
         checked_count = p_checked,
         updated_count = p_updated,
         error = p_error,
         support_code = p_support_code,
         metadata = COALESCE(runs.metadata, '{}'::jsonb) || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name
     AND runs.trigger_kind IS NOT NULL;

  IF NOT FOUND THEN
    RETURN false;
  END IF;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_until = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) TO service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_finish_job_run_v3(text, uuid, text, integer, integer, text, text, jsonb) FROM openlup_mcp_reader';
END IF; END; $$;
