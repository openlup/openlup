-- Split charged delivery by effective item gross, with catalog gross as the
-- fallback. Keep the quotient and remainder exact before assigning spare units.
CREATE FUNCTION public.commerce_split_vat_delivery(
  p_rates integer[], p_effective integer[], p_catalog integer[], p_delivery integer
) RETURNS TABLE (rate integer, gross integer, net integer)
    LANGUAGE sql IMMUTABLE SECURITY INVOKER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  WITH rate_totals AS (
    SELECT r.rate, sum(r.effective)::numeric AS effective, sum(r.catalog)::numeric AS catalog
    FROM unnest(p_rates, p_effective, p_catalog) AS r(rate, effective, catalog)
    GROUP BY r.rate
  ), weights AS (
    SELECT rate,
      CASE WHEN count(*) OVER () = 1 THEN 1
           WHEN sum(effective) OVER () > 0 THEN effective
           ELSE catalog END AS weight
    FROM rate_totals
  ), scaled AS (
    SELECT rate, weight * p_delivery AS numerator, sum(weight) OVER () AS denominator
    FROM weights
    WHERE weight > 0 AND p_delivery > 0
  ), shares AS (
    SELECT rate, div(numerator, denominator)
      + CASE WHEN row_number() OVER (ORDER BY mod(numerator, denominator) DESC, rate)
                  <= p_delivery - sum(div(numerator, denominator)) OVER ()
             THEN 1 ELSE 0 END AS gross
    FROM scaled
  )
  SELECT rate, gross::integer, round(gross * 10000 / (10000 + rate))::integer
  FROM shares
  WHERE gross > 0
  ORDER BY rate;
$$;

REVOKE EXECUTE ON FUNCTION public.commerce_split_vat_delivery(integer[], integer[], integer[], integer)
  FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.commerce_create_order_draft_with_outbox(p_idempotency_key text, p_quote_snapshot jsonb, p_order_draft_snapshot jsonb, p_client_id uuid DEFAULT NULL::uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_scope constant text := 'commerce.order_draft.create';
  v_event_type constant text := 'commerce.order_draft.created';
  v_request_fingerprint text;
  v_outbox_idempotency_key text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_order_id uuid;
  v_response jsonb;
  v_totals jsonb;
  v_order_currencies text[];
  v_currency text;
  v_line jsonb;
  v_line_ordinal integer;
  v_line_total bigint;
  v_line_net bigint;
  v_line_vat bigint;
  v_line_rate integer;
  v_line_sum numeric := 0;
  v_line_net_sum numeric := 0;
  v_frozen_rate integer;
  v_mixed_vat boolean := false;
  v_delivery_net bigint;
  v_line_rates integer[] := ARRAY[]::integer[];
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
    RAISE EXCEPTION 'commerce_order_draft_invalid_idempotency_key'
      USING ERRCODE = '22023';
  END IF;

  IF p_quote_snapshot IS NULL OR jsonb_typeof(p_quote_snapshot) <> 'object' THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_quote_snapshot'
      USING ERRCODE = '22023';
  END IF;

  IF p_order_draft_snapshot IS NULL
    OR jsonb_typeof(p_order_draft_snapshot) <> 'object'
    OR p_order_draft_snapshot->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR p_order_draft_snapshot->>'source' IS DISTINCT FROM 'commerce.order_draft.bff.v0'
    OR p_order_draft_snapshot->>'status' IS DISTINCT FROM 'draft'
    OR p_order_draft_snapshot->>'paymentStatus' IS DISTINCT FROM 'not_started'
    OR p_order_draft_snapshot->>'currency' IS NULL
    OR NOT (p_order_draft_snapshot->>'currency') ~ '^[A-Z]{3}$'
    OR p_order_draft_snapshot->>'taxIncluded' IS DISTINCT FROM 'true'
    OR jsonb_typeof(p_order_draft_snapshot->'lines') <> 'array'
    OR jsonb_array_length(p_order_draft_snapshot->'lines') = 0
    OR jsonb_typeof(p_order_draft_snapshot->'totals') <> 'object'
  THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot'
      USING ERRCODE = '22023';
  END IF;

  v_totals := p_order_draft_snapshot->'totals';
  v_request_fingerprint := md5(p_quote_snapshot::text || '|' || p_order_draft_snapshot::text);
  v_outbox_idempotency_key := 'order_draft_saved:' || COALESCE(p_client_id::text, 'anonymous') || ':' || v_request_fingerprint;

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
      RETURN jsonb_set(v_existing.response_payload, '{orderDraft,replayed}', 'true'::jsonb, false);
    END IF;

    RAISE EXCEPTION 'commerce_order_draft_idempotency_conflict'
      USING ERRCODE = '23505';
  END IF;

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
    RAISE EXCEPTION 'commerce_order_draft_invalid_totals'
      USING ERRCODE = '22023';
  END IF;

  -- INVARIANT 1 of 2 - ONE CURRENCY ACROSS EVERY MONEY NODE OF THE ORDER.
  --
  -- Permanent. This is the rule that blocks a mixed-currency cart, and it is
  -- written to survive Stage 3 unchanged: it never names a currency, it only
  -- counts how many distinct ones the order contains. Widening the set of
  -- currencies this deployment accepts cannot weaken it. Removing it later is
  -- removing a named rule, not tidying a refactor.
  --
  -- Every money node this function is about to trust contributes exactly one
  -- row: the snapshot envelope, the five mandatory totals nodes, the two
  -- shipping nodes only when the snapshot carries them (an absent shipping node
  -- is not a node, and must not be read as a disagreement), and all five money
  -- nodes of every line. A node whose `currency` key is missing yields NULL and
  -- is mapped to the '(absent)' sentinel BEFORE aggregation, so a missing key
  -- becomes a second distinct element on its own terms instead of depending on
  -- how array_agg treats NULL - and the refusal message then says which of the
  -- two problems the caller has.
  --
  -- COLLATE "C" is deliberate: the sorted set is rendered into the refusal
  -- message, so an operator comparing two deployments' logs should see the same
  -- text for the same fault rather than whatever order the server's locale
  -- happens to impose on a punctuated sentinel.
  SELECT array_agg(
           DISTINCT node.currency_code COLLATE "C"
           ORDER BY node.currency_code COLLATE "C"
         )
    INTO v_order_currencies
    FROM (
      SELECT COALESCE(header.currency_code, '(absent)') AS currency_code
        FROM (
          VALUES
            (true, p_order_draft_snapshot->>'currency'),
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
        FROM jsonb_array_elements(p_order_draft_snapshot->'lines') AS order_line(value)
        CROSS JOIN LATERAL (
          VALUES
            (order_line.value#>>'{unitPriceGross,currency}'),
            (order_line.value#>>'{lineSubtotalGross,currency}'),
            (order_line.value#>>'{tax,netAmount,currency}'),
            (order_line.value#>>'{tax,vatAmount,currency}'),
            (order_line.value#>>'{tax,grossAmount,currency}')
        ) AS line_node(currency_code)
    ) AS node;

  -- The IS NULL disjunct is load-bearing rather than defensive noise: array_agg
  -- over zero rows returns NULL, array_length(NULL, 1) is NULL, and `NULL <> 1`
  -- is unknown - which IF does not take. Without it this guard would fail OPEN
  -- in exactly the case where it matters most.
  IF v_order_currencies IS NULL
    OR array_length(v_order_currencies, 1) <> 1
  THEN
    RAISE EXCEPTION 'commerce_order_draft_mixed_currency: %',
      array_to_string(v_order_currencies, ', ')
      USING ERRCODE = '22023',
            HINT = 'Every money node of one order must carry the same currency. Requote the cart in a single currency; (absent) marks a money node that carries no currency at all.';
  END IF;

  v_currency := v_order_currencies[1];

  -- INVARIANT 2 of 2 - AND THAT CURRENCY IS ONE THIS DEPLOYMENT SETTLES IN.
  --
  -- Designed to relax. Stage 3 widens the platform to a set of accepted
  -- currencies by rewriting the single IF condition below as
  --   NOT (v_currency = ANY (public.platform_accepted_currencies()))
  -- and changing nothing else in this body. Invariant 1 above is what keeps a
  -- mixed cart refused after that happens, which is the whole reason these are
  -- two separately named checks and not one combined condition.
  --
  -- Neither operand can be NULL: v_currency is the single element of a set
  -- already proven non-empty and sentinel-mapped above, and
  -- platform_settlement_currency() either returns a code or raises 55000. The
  -- comparison therefore has no unknown branch, and a deployment whose
  -- settlement profile is missing refuses the order instead of skipping a check.
  IF v_currency <> public.platform_settlement_currency() THEN
    RAISE EXCEPTION 'commerce_order_draft_currency_not_accepted: %', v_currency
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
    RAISE EXCEPTION 'commerce_order_draft_money_overflow'
      USING ERRCODE = '22003';
  END IF;

  IF v_discount > v_subtotal OR v_shipping_discount > v_shipping THEN
    RAISE EXCEPTION 'commerce_order_draft_discount_out_of_range'
      USING ERRCODE = '22023';
  END IF;

  IF v_total <> v_subtotal - v_discount + v_shipping - v_shipping_discount
    OR v_total <> v_net_total + v_tax
  THEN
    RAISE EXCEPTION 'commerce_order_draft_totals_mismatch'
      USING ERRCODE = '22023';
  END IF;

  FOR v_line, v_line_ordinal IN
    SELECT value, ordinality::integer
      FROM jsonb_array_elements(p_order_draft_snapshot->'lines') WITH ORDINALITY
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
      RAISE EXCEPTION 'commerce_order_draft_invalid_line: %', v_line_ordinal
        USING ERRCODE = '22023';
    END IF;

    v_line_total := (v_line#>>'{lineSubtotalGross,amountMinor}')::bigint;
    v_line_net := (v_line#>>'{tax,netAmount,amountMinor}')::bigint;
    v_line_vat := (v_line#>>'{tax,vatAmount,amountMinor}')::bigint;
    v_line_rate := (v_line#>>'{tax,vatRateBps}')::integer;

    IF v_frozen_rate IS NULL THEN
      v_frozen_rate := v_line_rate;
    ELSIF v_frozen_rate <> v_line_rate THEN
      IF v_discount <> 0 THEN
        RAISE EXCEPTION 'commerce_order_draft_mixed_vat_rates'
          USING ERRCODE = '22023';
      END IF;
      v_mixed_vat := true;
    END IF;
    v_line_rates := array_append(v_line_rates, v_line_rate);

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
      RAISE EXCEPTION 'commerce_order_draft_line_money_mismatch: %', v_line_ordinal
        USING ERRCODE = '22023';
    END IF;

    v_line_sum := v_line_sum + v_line_total::numeric;
    v_line_net_sum := v_line_net_sum + v_line_net::numeric;
  END LOOP;

  IF v_line_sum <> v_subtotal::numeric THEN
    RAISE EXCEPTION 'commerce_order_draft_line_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  SELECT array_agg(
           (value#>>'{lineSubtotalGross,amountMinor}')::integer
           ORDER BY ordinality
         )
    INTO v_line_totals
    FROM jsonb_array_elements(p_order_draft_snapshot->'lines') WITH ORDINALITY;
  v_allocations := public.commerce_allocate_discount_to_lines(
    v_line_totals,
    v_discount::integer
  );

  IF v_mixed_vat THEN
    v_delivery_net := 0;
    IF v_shipping > v_shipping_discount THEN
      SELECT sum(delivery.net) INTO v_delivery_net
      FROM public.commerce_split_vat_delivery(
        v_line_rates, v_line_totals, v_line_totals, (v_shipping - v_shipping_discount)::integer
      ) AS delivery;
      IF v_delivery_net IS NULL THEN
        RAISE EXCEPTION 'commerce_order_draft_mixed_vat_rates'
          USING ERRCODE = '22023';
      END IF;
    END IF;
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
    RAISE EXCEPTION 'commerce_order_draft_tax_totals_mismatch'
      USING ERRCODE = '22023';
  END IF;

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
    jsonb_build_object('boundary', 'commerce_create_order_draft_with_outbox')
  );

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
    metadata
  )
  VALUES (
    p_client_id,
    'draft',
    v_currency,
    v_subtotal::integer,
    v_discount::integer,
    v_shipping::integer,
    v_shipping_discount::integer,
    (v_total - v_expected_net)::integer,
    v_total::integer,
    jsonb_build_object(
      'paymentStatus', 'not_started',
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot
    )
  )
  RETURNING id INTO v_order_id;

  FOR v_line, v_line_ordinal IN
    SELECT value, ordinality::integer
      FROM jsonb_array_elements(p_order_draft_snapshot->'lines') WITH ORDINALITY
  LOOP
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
      vat_rate_bps,
      product_snapshot
    )
    VALUES (
      v_order_id,
      NULL,
      (v_line->>'quantity')::integer,
      (v_line#>>'{unitPriceGross,amountMinor}')::integer,
      v_line_total::integer,
      v_allocations[v_line_ordinal],
      v_effective,
      round(
        v_effective::numeric * 10000::numeric
        / (10000 + (v_line#>>'{tax,vatRateBps}')::integer)::numeric
      )::integer,
      (v_line#>>'{tax,vatRateBps}')::integer,
      jsonb_build_object(
        'sku', v_line->>'sku',
        'productSlug', v_line->>'productSlug',
        'quoteLine', v_line,
        'source', 'commerce.order_draft.bff.v0'
      )
    );
  END LOOP;

  IF (
    SELECT COALESCE(sum(effective_total_cents::numeric), 0)
      FROM public.commerce_order_items
     WHERE order_id = v_order_id
  ) + v_shipping::numeric - v_shipping_discount::numeric <> v_total::numeric THEN
    RAISE EXCEPTION 'commerce_order_draft_effective_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  IF (
    SELECT COALESCE(sum(effective_net_cents::numeric), 0)
      FROM public.commerce_order_items
     WHERE order_id = v_order_id
  ) + v_delivery_net <> v_expected_net::numeric THEN
    RAISE EXCEPTION 'commerce_order_draft_effective_net_sum_mismatch'
      USING ERRCODE = '22023';
  END IF;

  v_response := jsonb_build_object(
    'contractVersion', 'commerce.v0',
    'orderDraft', jsonb_build_object(
      'orderId', 'order_' || v_order_id::text,
      'status', 'draft',
      'paymentStatus', 'not_started',
      'idempotencyKey', p_idempotency_key,
      'quoteSnapshot', p_quote_snapshot,
      'replayed', false
    )
  );

  INSERT INTO public.outbox_events (
    aggregate_type,
    aggregate_id,
    event_type,
    idempotency_key,
    payload,
    metadata
  )
  VALUES (
    'commerce_order',
    v_order_id,
    v_event_type,
    v_outbox_idempotency_key,
    jsonb_build_object(
      'orderId', 'order_' || v_order_id::text,
      'orderUuid', v_order_id,
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot,
      'emailIntent', 'order_draft_saved'
    ),
    jsonb_build_object(
      'boundary', 'commerce_create_order_draft_with_outbox',
      'emailIntent', 'order_draft_saved'
    )
  )
  ON CONFLICT (event_type, idempotency_key) DO NOTHING;

  UPDATE public.commerce_idempotency_keys
     SET status = 'completed',
         response_payload = v_response,
         metadata = metadata || jsonb_build_object('orderId', 'order_' || v_order_id::text)
   WHERE scope = v_scope
     AND idempotency_key = p_idempotency_key;

  RETURN v_response;
END;
$_$;

CREATE OR REPLACE FUNCTION public.subscription_create_cycle_order_with_outbox(p_idempotency_key text, p_subscription_id uuid, p_cycle_number integer, p_scheduled_at timestamp with time zone, p_template_snapshot jsonb, p_pricing_snapshot jsonb, p_order_snapshot jsonb) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $_$
DECLARE
  v_scope constant text := 'subscription.cycle_order.create';
  v_payment_event_type constant text := 'commerce.subscription_payment.requested';
  v_request_fingerprint text;
  v_existing public.commerce_idempotency_keys%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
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

  -- INVARIANT 1 of 2 - ONE CURRENCY ACROSS EVERY MONEY NODE OF THE ORDER.
  --
  -- Permanent. This is the rule that blocks a mixed-currency cart, and it is
  -- written to survive Stage 3 unchanged: it never names a currency, it only
  -- counts how many distinct ones the order contains. Widening the set of
  -- currencies this deployment accepts cannot weaken it. Removing it later is
  -- removing a named rule, not tidying a refactor.
  --
  -- Every money node this function is about to trust contributes exactly one
  -- row: the snapshot envelope, the five mandatory totals nodes, the two
  -- shipping nodes only when the snapshot carries them (an absent shipping node
  -- is not a node, and must not be read as a disagreement), and all five money
  -- nodes of every line. A node whose `currency` key is missing yields NULL and
  -- is mapped to the '(absent)' sentinel BEFORE aggregation, so a missing key
  -- becomes a second distinct element on its own terms instead of depending on
  -- how array_agg treats NULL - and the refusal message then says which of the
  -- two problems the caller has.
  --
  -- COLLATE "C" is deliberate: the sorted set is rendered into the refusal
  -- message, so an operator comparing two deployments' logs should see the same
  -- text for the same fault rather than whatever order the server's locale
  -- happens to impose on a punctuated sentinel.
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

  -- The IS NULL disjunct is load-bearing rather than defensive noise: array_agg
  -- over zero rows returns NULL, array_length(NULL, 1) is NULL, and `NULL <> 1`
  -- is unknown - which IF does not take. Without it this guard would fail OPEN
  -- in exactly the case where it matters most.
  IF v_order_currencies IS NULL
    OR array_length(v_order_currencies, 1) <> 1
  THEN
    RAISE EXCEPTION 'subscription_cycle_order_mixed_currency: %',
      array_to_string(v_order_currencies, ', ')
      USING ERRCODE = '22023',
            HINT = 'Every money node of one order must carry the same currency. Requote the cart in a single currency; (absent) marks a money node that carries no currency at all.';
  END IF;

  v_currency := v_order_currencies[1];

  -- INVARIANT 2 of 2 - AND THAT CURRENCY IS ONE THIS DEPLOYMENT SETTLES IN.
  --
  -- Designed to relax. Stage 3 widens the platform to a set of accepted
  -- currencies by rewriting the single IF condition below as
  --   NOT (v_currency = ANY (public.platform_accepted_currencies()))
  -- and changing nothing else in this body. Invariant 1 above is what keeps a
  -- mixed cart refused after that happens, which is the whole reason these are
  -- two separately named checks and not one combined condition.
  --
  -- Neither operand can be NULL: v_currency is the single element of a set
  -- already proven non-empty and sentinel-mapped above, and
  -- platform_settlement_currency() either returns a code or raises 55000. The
  -- comparison therefore has no unknown branch, and a deployment whose
  -- settlement profile is missing refuses the order instead of skipping a check.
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

CREATE OR REPLACE FUNCTION public.accounting_build_canonical_invoice_lines(p_order_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
  WITH item_positions AS (
    SELECT
      0 AS position_group,
      oi.allocation_ordinal AS position_ordinal,
      oi.created_at AS position_created_at,
      oi.id AS position_id,
      jsonb_build_object(
        'positionKind', 'item',
        'orderItemId', oi.id,
        'allocationOrdinal', oi.allocation_ordinal,
        'name', coalesce(
          oi.product_snapshot->>'title',
          oi.product_snapshot#>>'{quoteLine,title}',
          oi.product_snapshot#>>'{quoteLine,productTitle}',
          oi.product_snapshot#>>'{quoteLine,name}',
          oi.product_snapshot->>'name',
          oi.product_snapshot->>'sku',
          oi.product_snapshot#>>'{quoteLine,sku}',
          oi.product_snapshot->>'productSlug',
          oi.product_snapshot#>>'{quoteLine,productSlug}',
          cs.title,
          cs.sku,
          'openlup product'
        ),
        'quantity', oi.quantity,
        'unitGrossMinor', round(oi.effective_total_cents::numeric / oi.quantity)::integer,
        'totalGrossMinor', oi.effective_total_cents,
        'unitNetMinor', round(oi.effective_net_cents::numeric / oi.quantity)::integer,
        'totalNetMinor', oi.effective_net_cents,
        'vatRate', rtrim(rtrim(to_char(oi.vat_rate_bps::numeric / 100, 'FM990.00'), '0'), '.'),
        'vatRateBps', oi.vat_rate_bps,
        'discountAllocatedMinor', oi.discount_allocated_cents,
        'catalogTotalGrossMinor', oi.total_cents,
        'productSnapshot', oi.product_snapshot
      ) AS position
      FROM public.commerce_order_items oi
      LEFT JOIN public.catalog_skus cs ON cs.id = oi.sku_id
     WHERE oi.order_id = p_order_id
  ), delivery_basis AS (
    SELECT orders.id, orders.created_at, orders.shipping_cents - orders.shipping_discount_cents AS charged,
      orders.shipping_discount_cents AS discount, orders.source_kind,
      min(items.vat_rate_bps) AS min_rate, count(DISTINCT items.vat_rate_bps) AS rate_count,
      array_agg(items.vat_rate_bps) AS rates,
      array_agg(items.effective_total_cents) AS effective,
      array_agg(items.total_cents) AS catalog
    FROM public.commerce_orders orders
    JOIN public.commerce_order_items items ON items.order_id = orders.id
    WHERE orders.id = p_order_id
      AND orders.shipping_cents - orders.shipping_discount_cents > 0
    GROUP BY orders.id
  ), delivery_shares AS (
    SELECT basis.id, basis.created_at, basis.discount, shares.rate, shares.gross, shares.net,
      row_number() OVER (ORDER BY shares.rate) AS ordinal
    FROM delivery_basis basis
    CROSS JOIN LATERAL (
      SELECT basis.min_rate, basis.charged,
        round(basis.charged::numeric * 10000 / (10000 + basis.min_rate))::integer
      WHERE basis.source_kind <> 'storefront' OR basis.rate_count = 1
      UNION ALL
      SELECT split.rate, split.gross, split.net
      FROM public.commerce_split_vat_delivery(basis.rates, basis.effective, basis.catalog, basis.charged) split
      WHERE basis.source_kind = 'storefront' AND basis.rate_count > 1
    ) AS shares(rate, gross, net)
  ), delivery_position AS (
    SELECT
      1 AS position_group,
      ordinal AS position_ordinal,
      created_at AS position_created_at,
      id AS position_id,
      jsonb_build_object(
        'positionKind', 'delivery',
        'orderItemId', NULL,
        'name', 'Dostawa',
        'quantity', 1,
        'unitGrossMinor', gross,
        'totalGrossMinor', gross,
        'unitNetMinor', net,
        'totalNetMinor', net,
        'vatRate', rtrim(rtrim(to_char(rate::numeric / 100, 'FM990.00'), '0'), '.'),
        'vatRateBps', rate,
        'shippingGrossMinor', gross + CASE WHEN ordinal = 1 THEN discount ELSE 0 END,
        'shippingDiscountMinor', CASE WHEN ordinal = 1 THEN discount ELSE 0 END
      ) AS position
    FROM delivery_shares
  ), positions AS (
    SELECT * FROM item_positions
    UNION ALL
    SELECT * FROM delivery_position
  )
  SELECT coalesce(
    jsonb_agg(position ORDER BY position_group, position_ordinal NULLS LAST, position_created_at, position_id),
    '[]'::jsonb
  )
    FROM positions;
$$;

CREATE OR REPLACE FUNCTION public.accounting_invoice_canonical_money_before_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'pg_catalog', 'pg_temp'
    AS $$
DECLARE
  v_order public.commerce_orders%ROWTYPE;
  v_payment jsonb;
  v_lines jsonb;
  v_item_count integer;
  v_gross_sum bigint;
  v_net_sum bigint;
  v_catalog_sum bigint;
  v_allocated_sum bigint;
  v_distinct_vat integer;
  v_delivery_net bigint;
  v_code text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- An invoice cannot change identity between base and correction. This must
    -- run before the correction exclusion or a base row could bypass freezing.
    IF NEW.correction_of_invoice_id IS DISTINCT FROM OLD.correction_of_invoice_id THEN
      RAISE EXCEPTION 'accounting_invoice_correction_identity_immutable'
        USING ERRCODE = '55000';
    END IF;

    -- Draft corrections own an editable fiscal snapshot. Once they leave draft,
    -- apply the same fiscal immutability guarantee as issued base invoices.
    IF OLD.correction_of_invoice_id IS NOT NULL THEN
      IF (OLD.status <> 'draft' OR NEW.status <> 'draft') AND (
        NEW.order_id IS DISTINCT FROM OLD.order_id
        OR NEW.currency IS DISTINCT FROM OLD.currency
        OR NEW.buyer_snapshot IS DISTINCT FROM OLD.buyer_snapshot
        OR NEW.document_kind IS DISTINCT FROM OLD.document_kind
        OR NEW.ksef_required IS DISTINCT FROM OLD.ksef_required
        OR NEW.payment_completed_at IS DISTINCT FROM OLD.payment_completed_at
        OR NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id
        OR (
          OLD.provider_invoice_id IS NOT NULL
          AND (
            NEW.provider_invoice_id IS DISTINCT FROM OLD.provider_invoice_id
            OR NEW.provider_invoice_number IS DISTINCT FROM OLD.provider_invoice_number
          )
        )
        OR NEW.total_net_cents IS DISTINCT FROM OLD.total_net_cents
        OR NEW.total_gross_cents IS DISTINCT FROM OLD.total_gross_cents
        OR NEW.lines_snapshot IS DISTINCT FROM OLD.lines_snapshot
        OR NEW.tax_snapshot IS DISTINCT FROM OLD.tax_snapshot
      ) THEN
        RAISE EXCEPTION 'accounting_invoice_correction_money_immutable'
          USING ERRCODE = '55000';
      END IF;
      RETURN NEW;
    END IF;
  END IF;

  -- Corrections preserve their own fiscal snapshot and remain outside this
  -- base-invoice boundary on INSERT.
  IF NEW.correction_of_invoice_id IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- Once canonicalized (or issued by an older path), money is immutable even
  -- if a caller changes metadata.source or status in the same statement.
  IF TG_OP = 'UPDATE' AND (
    coalesce((OLD.metadata->>'canonicalMoneyVersion')::integer, 0) = 1
    OR OLD.provider_invoice_id IS NOT NULL
    OR OLD.status IN ('issued', 'accepted', 'corrected', 'voided')
  ) THEN
    IF OLD.provider_invoice_id IS NOT NULL AND (
      NEW.provider_invoice_id IS DISTINCT FROM OLD.provider_invoice_id
      OR NEW.provider_invoice_number IS DISTINCT FROM OLD.provider_invoice_number
    ) THEN
      RAISE EXCEPTION 'accounting_invoice_provider_identity_immutable'
        USING ERRCODE = '55000';
    END IF;
    IF OLD.provider_invoice_id IS NOT NULL
      AND NEW.status IS DISTINCT FROM OLD.status
      AND ROW(OLD.status, NEW.status) NOT IN (
        ROW('issued', 'accepted'),
        ROW('issued', 'correction_requested'),
        ROW('accepted', 'correction_requested'),
        ROW('correction_requested', 'corrected')
      )
    THEN
      RAISE EXCEPTION 'accounting_invoice_provider_status_transition_invalid'
        USING ERRCODE = '55000';
    END IF;
    IF NEW.order_id IS DISTINCT FROM OLD.order_id
      OR NEW.currency IS DISTINCT FROM OLD.currency
      OR NEW.buyer_snapshot IS DISTINCT FROM OLD.buyer_snapshot
      OR NEW.document_kind IS DISTINCT FROM OLD.document_kind
      OR NEW.ksef_required IS DISTINCT FROM OLD.ksef_required
      OR NEW.payment_completed_at IS DISTINCT FROM OLD.payment_completed_at
      OR NEW.provider_payment_id IS DISTINCT FROM OLD.provider_payment_id
      OR NEW.total_net_cents IS DISTINCT FROM OLD.total_net_cents
      OR NEW.total_gross_cents IS DISTINCT FROM OLD.total_gross_cents
      OR NEW.lines_snapshot IS DISTINCT FROM OLD.lines_snapshot
      OR NEW.tax_snapshot IS DISTINCT FROM OLD.tax_snapshot
      OR coalesce((NEW.metadata->>'canonicalMoneyVersion')::integer, 0) IS DISTINCT FROM
        coalesce((OLD.metadata->>'canonicalMoneyVersion')::integer, 0)
    THEN
      RAISE EXCEPTION 'accounting_invoice_canonical_money_immutable'
        USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.order_id IS NULL OR NEW.status NOT IN ('issue_requested', 'blocked') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_order
    FROM public.commerce_orders
   WHERE id = NEW.order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'accounting_invoice_order_not_found' USING ERRCODE = '22023';
  END IF;

  v_payment := public.accounting_order_payment_validation(NEW.order_id);
  IF coalesce((v_payment->>'ok')::boolean, false) IS NOT TRUE THEN
    v_code := coalesce(v_payment->>'code', 'accounting_invoice_payment_validation_failed');
    RAISE EXCEPTION '%', v_code USING ERRCODE = '22023', DETAIL = v_payment::text;
  END IF;

  SELECT
    count(*)::integer,
    coalesce(sum(effective_total_cents), 0),
    coalesce(sum(effective_net_cents), 0),
    coalesce(sum(total_cents), 0),
    coalesce(sum(discount_allocated_cents), 0),
    count(DISTINCT vat_rate_bps)::integer
    INTO v_item_count, v_gross_sum, v_net_sum, v_catalog_sum, v_allocated_sum, v_distinct_vat
    FROM public.commerce_order_items
   WHERE order_id = NEW.order_id;

  IF v_item_count = 0 THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_items_missing' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1
      FROM public.commerce_order_items
     WHERE order_id = NEW.order_id
       AND (
         discount_allocated_cents IS NULL
         OR effective_total_cents IS NULL
         OR effective_net_cents IS NULL
         OR vat_rate_bps IS NULL
         OR effective_total_cents + discount_allocated_cents <> total_cents
         OR effective_net_cents <> round(effective_total_cents::numeric * 10000 / (10000 + vat_rate_bps))::integer
       )
  ) THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_item_money_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_order.shipping_cents - v_order.shipping_discount_cents > 0
    AND v_distinct_vat <> 1
  THEN
    IF v_order.source_kind = 'storefront' THEN
      v_lines := public.accounting_build_canonical_invoice_lines(NEW.order_id);
      SELECT sum((position->>'totalNetMinor')::integer) INTO v_delivery_net
      FROM jsonb_array_elements(v_lines) position
      WHERE position->>'positionKind' = 'delivery';
    END IF;
    IF v_delivery_net IS NULL THEN
      RAISE EXCEPTION 'accounting_invoice_canonical_vat_rates_mixed' USING ERRCODE = '22023';
    END IF;
  END IF;
  IF v_catalog_sum IS DISTINCT FROM v_order.subtotal_cents
    OR v_allocated_sum IS DISTINCT FROM v_order.discount_cents
    OR v_gross_sum IS DISTINCT FROM v_order.subtotal_cents - v_order.discount_cents
  THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_item_totals_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_order.total_cents IS DISTINCT FROM
    v_order.subtotal_cents - v_order.discount_cents + v_order.shipping_cents - v_order.shipping_discount_cents
  THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_header_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_gross_sum + v_order.shipping_cents - v_order.shipping_discount_cents IS DISTINCT FROM v_order.total_cents THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_position_gross_mismatch' USING ERRCODE = '22023';
  END IF;
  IF v_net_sum + coalesce(v_delivery_net, round(
    (v_order.shipping_cents - v_order.shipping_discount_cents)::numeric * 10000
    / (10000 + (SELECT min(vat_rate_bps) FROM public.commerce_order_items WHERE order_id = NEW.order_id))
  )::integer) IS DISTINCT FROM v_order.total_cents - v_order.tax_cents THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_position_net_mismatch' USING ERRCODE = '22023';
  END IF;
  IF NEW.currency IS DISTINCT FROM v_order.currency
    OR NEW.total_gross_cents IS DISTINCT FROM v_order.total_cents
    OR NEW.total_net_cents IS DISTINCT FROM v_order.total_cents - v_order.tax_cents
  THEN
    RAISE EXCEPTION 'accounting_invoice_header_order_money_mismatch' USING ERRCODE = '22023';
  END IF;

  v_lines := coalesce(v_lines, public.accounting_build_canonical_invoice_lines(NEW.order_id));
  IF jsonb_typeof(v_lines) IS DISTINCT FROM 'array' OR jsonb_array_length(v_lines) = 0 THEN
    RAISE EXCEPTION 'accounting_invoice_canonical_lines_missing' USING ERRCODE = '22023';
  END IF;

  NEW.lines_snapshot := v_lines;
  NEW.payment_completed_at := (v_payment->>'paymentCompletedAt')::timestamptz;
  NEW.provider_payment_id := v_payment->>'providerPaymentId';
  NEW.tax_snapshot := jsonb_build_object(
    'vatSource', 'commerce_order_canonical_positions',
    'taxCents', v_order.tax_cents
  );
  NEW.metadata := NEW.metadata || jsonb_build_object(
    'canonicalMoneyVersion', 1,
    'paymentIntentId', v_payment->>'intentId',
    'paymentProvider', v_payment->>'provider',
    'localSettlementState', v_payment->>'localSettlementState'
  );
  RETURN NEW;
END;
$$;
