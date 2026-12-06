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
  v_effective_totals integer[];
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

  IF v_mixed_vat AND (
    EXISTS (
      SELECT 1
        FROM jsonb_array_elements(COALESCE(p_order_draft_snapshot->'discounts', '[]'::jsonb)) AS d(value)
       WHERE d.value->>'appliesTo' = 'line'
    )
    OR EXISTS (
      SELECT 1
        FROM jsonb_array_elements(COALESCE(p_quote_snapshot#>'{quote,discounts}', '[]'::jsonb)) AS d(value)
       WHERE d.value->>'appliesTo' = 'line'
    )
  ) THEN
    RAISE EXCEPTION 'commerce_order_draft_mixed_vat_rates'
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
    SELECT array_agg((line_total - allocated)::integer ORDER BY ord)
      INTO v_effective_totals
      FROM unnest(v_line_totals, v_allocations) WITH ORDINALITY AS t(line_total, allocated, ord);
    v_delivery_net := 0;
    IF v_shipping > v_shipping_discount THEN
      SELECT sum(delivery.net) INTO v_delivery_net
      FROM public.commerce_split_vat_delivery(
        v_line_rates, v_effective_totals, v_line_totals, (v_shipping - v_shipping_discount)::integer
      ) AS delivery;
      IF v_delivery_net IS NULL THEN
        RAISE EXCEPTION 'commerce_order_draft_mixed_vat_rates'
          USING ERRCODE = '22023';
      END IF;
    END IF;
    SELECT COALESCE(sum(round(
             eff::numeric * 10000::numeric / (10000 + rate)::numeric
           )), 0)::bigint + v_delivery_net
      INTO v_expected_net
      FROM unnest(v_effective_totals, v_line_rates) AS m(eff, rate);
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
