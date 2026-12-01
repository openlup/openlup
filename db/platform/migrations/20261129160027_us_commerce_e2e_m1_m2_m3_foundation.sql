CREATE TABLE public.tax_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES public.commerce_orders(id),
  tax_calculation_id uuid REFERENCES public.tax_calculations(calculation_id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'committed', 'reversed')),
  provider_transaction_ref text CHECK (provider_transaction_ref IS NULL OR length(btrim(provider_transaction_ref)) BETWEEN 1 AND 255),
  provider_reversal_ref text CHECK (provider_reversal_ref IS NULL OR length(btrim(provider_reversal_ref)) BETWEEN 1 AND 255),
  committed_at timestamptz,
  reversed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (status = 'pending' AND committed_at IS NULL AND reversed_at IS NULL)
    OR (status = 'committed' AND committed_at IS NOT NULL AND reversed_at IS NULL)
    OR (status = 'reversed' AND committed_at IS NOT NULL AND reversed_at IS NOT NULL)
  )
);
CREATE UNIQUE INDEX tax_transactions_calculation_idx ON public.tax_transactions (tax_calculation_id) WHERE tax_calculation_id IS NOT NULL;
CREATE INDEX tax_transactions_status_idx ON public.tax_transactions (status, updated_at);

CREATE TABLE public.subscription_terms_acceptances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.clients(id),
  subscription_id uuid REFERENCES public.subscriptions(id),
  order_id uuid REFERENCES public.commerce_orders(id),
  disclosure_version text NOT NULL CHECK (length(btrim(disclosure_version)) BETWEEN 1 AND 128),
  rendered_disclosure text NOT NULL CHECK (octet_length(rendered_disclosure) BETWEEN 1 AND 65536),
  pricing_mode text NOT NULL CHECK (pricing_mode IN ('net_fixed', 'gross_fixed')),
  accepted_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (order_id IS NOT NULL OR subscription_id IS NOT NULL)
);
CREATE UNIQUE INDEX subscription_terms_acceptances_order_idx ON public.subscription_terms_acceptances (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX subscription_terms_acceptances_client_idx ON public.subscription_terms_acceptances (client_id, accepted_at DESC);
CREATE INDEX subscription_terms_acceptances_subscription_idx ON public.subscription_terms_acceptances (subscription_id, accepted_at DESC) WHERE subscription_id IS NOT NULL;

ALTER TABLE public.tax_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_terms_acceptances ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tax_transactions FROM PUBLIC;
REVOKE ALL ON TABLE public.subscription_terms_acceptances FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.subscription_terms_acceptances FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.subscription_terms_acceptances FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.subscription_terms_acceptances FROM service_role;';
END IF; END; $$;

INSERT INTO public.client_absorption_policy (table_name, disposition, note) VALUES ('subscription_terms_acceptances', 'block', 'Subscription terms acceptance records stay with their accepting subject.');
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT SELECT (client_id) ON TABLE public.subscription_terms_acceptances TO service_role;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'CREATE POLICY subscription_terms_acceptances_absorption_census ON public.subscription_terms_acceptances FOR SELECT TO service_role USING (true);';
END IF; END; $$;

CREATE OR REPLACE FUNCTION public.commerce_order_assert_line_sum()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_order_id uuid;
  v_declared bigint;
  v_sum bigint;
  v_other_order uuid;
  v_version text;
  v_other_version text;
  v_event_marker boolean := false;
  v_keyed_item boolean := false;
  v_order_event boolean := TG_TABLE_NAME = 'commerce_orders';
  v_owner boolean;
  v_tax_minor integer := 0;
BEGIN
  -- Branching statements rather than one CASE expression on purpose: the procedural language
  -- compiles an expression into a single query, so every record field named in any arm must exist
  -- on every row type the trigger can see, and the two row types here differ.
  IF TG_TABLE_NAME = 'commerce_orders' THEN
    v_order_id := NEW.id;
    PERFORM public.catalog_order_line_sum_acceptance(v_order_id, p_old_header => OLD, p_new_header => NEW);
  ELSIF TG_OP = 'DELETE' THEN
    v_order_id := OLD.order_id;
  ELSE
    v_order_id := NEW.order_id;
    -- Transfer runs under the owning migration login. Ordinary table writers
    -- may not add governed purchase lines outside the native draft owner.
    IF NOT pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid=TG_RELID),'USAGE') THEN
      IF TG_OP='INSERT' THEN PERFORM public.catalog_admission_guard_purchase_item(NEW);
      ELSIF (OLD.order_id,OLD.sku_id,OLD.quantity) IS DISTINCT FROM (NEW.order_id,NEW.sku_id,NEW.quantity) THEN
        PERFORM public.catalog_admission_guard_purchase_item(NEW);
      END IF;
    END IF;
    IF TG_OP = 'UPDATE' THEN
      PERFORM public.catalog_order_line_sum_acceptance(v_order_id, OLD.order_id);
    END IF;
  END IF;

  SELECT money_version INTO v_version FROM public.commerce_orders WHERE id=v_order_id;
  IF v_order_event THEN
    v_event_marker := NEW.money_version IS NOT NULL OR (TG_OP='UPDATE' AND OLD.money_version IS NOT NULL);
  ELSE
    v_keyed_item := (TG_OP<>'DELETE' AND NEW.line_key IS NOT NULL) OR (TG_OP<>'INSERT' AND OLD.line_key IS NOT NULL);
    IF TG_OP='UPDATE' AND OLD.order_id<>NEW.order_id THEN
      v_other_order := OLD.order_id;
      SELECT money_version INTO v_other_version FROM public.commerce_orders WHERE id=v_other_order;
    END IF;
  END IF;
  IF v_event_marker OR v_version IS NOT NULL OR v_other_version IS NOT NULL THEN
    IF v_order_event THEN
      IF TG_OP='UPDATE' AND (OLD.id,OLD.client_id,OLD.money_version) IS DISTINCT FROM (NEW.id,NEW.client_id,NEW.money_version) THEN
        RAISE EXCEPTION 'commerce_order_money_v2_mismatch' USING ERRCODE='23514', COLUMN='/moneyVersion',
          HINT='Keep the accepted facts and use the owning order lifecycle operation.';
      END IF;
    ELSIF TG_OP<>'INSERT' AND
      (TG_OP='DELETE' OR to_jsonb(OLD)-'created_at' IS DISTINCT FROM to_jsonb(NEW)-'created_at') THEN
      RAISE EXCEPTION 'commerce_order_money_v2_mismatch' USING ERRCODE='23514', COLUMN='/lines',
        HINT='Keep the accepted facts and use the owning order lifecycle operation.';
    END IF;
    v_owner := pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid=TG_RELID),'USAGE');
    IF v_other_order IS NOT NULL THEN PERFORM public.commerce_order_money_v2_assert(v_other_order,false,v_owner); END IF;
    IF EXISTS (SELECT FROM public.commerce_orders WHERE id=v_order_id) THEN
      PERFORM public.commerce_order_money_v2_assert(v_order_id,v_order_event AND TG_OP='INSERT',v_owner);
      PERFORM public.catalog_order_line_sum_acceptance(v_order_id);
    END IF;
    RETURN NULL;
  END IF;

  SELECT total_amount_minor INTO v_declared
    FROM public.commerce_orders
   WHERE id = v_order_id;
  -- The order is gone: a cascade took it, and there is nothing left to be consistent with.
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(sum(line_amount_minor), 0) INTO v_sum
    FROM public.commerce_order_items
   WHERE order_id = v_order_id;

  SELECT v_sum + COALESCE(sum(CASE
    WHEN kind = 'shipping_charge' THEN amount_minor
    WHEN kind = 'promotion_discount' AND scope = 'shipping' THEN -amount_minor
    ELSE 0 END), 0) INTO v_sum
    FROM public.commerce_order_adjustments
   WHERE order_id = v_order_id;

  SELECT COALESCE(tax_minor, 0) INTO v_tax_minor FROM public.commerce_orders WHERE id = v_order_id;
  v_sum := v_sum + v_tax_minor;

  IF v_sum IS DISTINCT FROM COALESCE(v_declared, 0) THEN
    RAISE EXCEPTION 'commerce_order_line_sum_mismatch' USING ERRCODE = '23514',
      DETAIL = format('order %s declares %s and its lines sum to %s',
                      v_order_id, COALESCE(v_declared::text, 'nothing'), v_sum);
  END IF;

  PERFORM public.catalog_order_line_sum_acceptance(v_order_id);
  IF v_keyed_item THEN
    IF v_other_order IS NOT NULL THEN PERFORM public.commerce_order_money_v2_assert(v_other_order,false,false); END IF;
    PERFORM public.commerce_order_money_v2_assert(v_order_id,false,false);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_admission_derived_subscription_prices(
  p_list_id uuid, p_currency text, p_variant_id uuid, p_quantity integer, p_at timestamptz
)
RETURNS TABLE (
  base_price_entry_id uuid, base_unit_minor integer, policy_revision_id uuid,
  policy_digest text, unit_price_minor integer
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH policies AS (
    SELECT policy.*, list.amount_basis
    FROM public.subscription_price_policy_revisions policy
    JOIN public.price_lists list ON list.id = policy.price_list_id
    WHERE list.id = p_list_id AND isfinite(p_at)
      AND policy.channel = 'D2C' AND policy.currency = p_currency
      AND policy.effective_from <= p_at AND (policy.effective_to IS NULL OR policy.effective_to > p_at)
      AND list.region_code = policy.region_code AND list.currency = p_currency AND list.status = 'active'
      AND list.valid_from <= p_at AND (list.valid_to IS NULL OR list.valid_to > p_at)
      AND NOT EXISTS (
        SELECT 1 FROM public.price_lists other
        WHERE other.region_code = list.region_code AND other.currency = list.currency AND other.status = 'active'
          AND other.valid_from <= p_at AND (other.valid_to IS NULL OR other.valid_to > p_at)
          AND other.id <> list.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.subscription_price_policy_revisions other
        WHERE other.price_list_id = list.id AND other.region_code = policy.region_code
          AND other.currency = p_currency AND other.channel = 'D2C'
          AND other.effective_from <= p_at AND (other.effective_to IS NULL OR other.effective_to > p_at)
          AND other.id <> policy.id
      )
      AND policy.rounding_rule = 'FLOOR_TO_QUANTUM'
      AND policy.digest = public.catalog_price_setup_policy_digest(
        policy.id, policy.revision_no, policy.price_list_id, policy.region_code, policy.currency, policy.channel,
        policy.effective_from, CASE WHEN policy.closed_from_open THEN NULL ELSE policy.effective_to END,
        policy.discount_bps, policy.rounding_quantum_minor, policy.rounding_rule
      )
  )
  SELECT base.id, base.unit_price_minor, policy.id, policy.digest, price.unit_price_minor
  FROM policies policy
  JOIN public.price_entries base ON base.price_list_id = policy.price_list_id AND base.variant_id = p_variant_id
  JOIN public.catalog_skus sku ON sku.id = base.variant_id
  JOIN public.catalog_products product ON product.id = sku.product_id AND product.status = 'active'
  CROSS JOIN LATERAL (
    SELECT public.catalog_derive_subscription_unit_price(
      base.unit_price_minor, policy.discount_bps, policy.rounding_quantum_minor
    ) AS unit_price_minor
  ) price
  WHERE sku.status = 'active' AND sku.sellable_in_subscription AND p_quantity >= greatest(1, sku.min_order_qty)
    AND COALESCE(product.publication_facts->>'lifecycleState', 'active') = 'active'
    AND COALESCE(sku.publication_facts->>'lifecycleState', 'active') = 'active'
    AND (base.active OR (base.valid_to IS NOT NULL
      AND base.valid_to <= pg_catalog.date_trunc('milliseconds', pg_catalog.now())
      AND EXISTS (SELECT 1 FROM public.price_entries successor
        WHERE successor.price_list_id = base.price_list_id AND successor.variant_id = base.variant_id
          AND successor.mode = 'one_time' AND successor.min_qty = 1
          AND successor.valid_from = base.valid_to))) AND base.mode = 'one_time' AND base.min_qty = 1
    AND base.valid_from <= p_at AND (base.valid_to IS NULL OR base.valid_to > p_at)
    -- Count every effective base candidate before considering its amount kind.
    AND NOT EXISTS (
      SELECT 1 FROM public.price_entries other
      WHERE other.price_list_id = base.price_list_id AND other.variant_id = sku.id
        AND (other.active OR (other.valid_to IS NOT NULL
          AND other.valid_to <= pg_catalog.date_trunc('milliseconds', pg_catalog.now())
          AND EXISTS (SELECT 1 FROM public.price_entries successor
            WHERE successor.price_list_id = other.price_list_id AND successor.variant_id = other.variant_id
              AND successor.mode = 'one_time' AND successor.min_qty = 1
              AND successor.valid_from = other.valid_to))) AND other.mode = 'one_time' AND other.min_qty = 1
        AND other.valid_from <= p_at AND (other.valid_to IS NULL OR other.valid_to > p_at)
        AND other.id <> base.id
    )
    AND base.amount_kind = CASE COALESCE(policy.amount_basis, 'tax_inclusive')
      WHEN 'tax_exclusive' THEN 'net'
      ELSE 'gross'
    END
    AND price.unit_price_minor > 0 AND p_quantity::bigint * price.unit_price_minor <= 2147483647
$$;

CREATE OR REPLACE FUNCTION public.commerce_create_order_draft_with_outbox(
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
  v_fingerprint text;
  v_order_id uuid;
  v_response jsonb;
  v_line jsonb;
  v_line_ordinal integer := 0;
  v_sku_id uuid;
  v_expected_price integer;
  v_quantity integer;
  v_unit_price integer;
  v_line_amount integer;
  v_mode text;
  v_currency text;
  v_total bigint;
  v_pricing_at timestamptz;
  v_derived_prices integer[];
  v_tax_included boolean := true;
  v_tax_minor integer := 0;
  v_tax_text text;
  v_tax_calculation_id uuid;
  v_tax_calc_text text;
BEGIN
  IF p_idempotency_key IS NULL
     OR char_length(btrim(p_idempotency_key)) NOT BETWEEN 8 AND 120 THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_idempotency_key' USING ERRCODE = '22023';
  END IF;
  IF p_quote_snapshot IS NULL OR jsonb_typeof(p_quote_snapshot) <> 'object'
     OR p_order_draft_snapshot IS NULL OR jsonb_typeof(p_order_draft_snapshot) <> 'object'
     OR p_order_draft_snapshot->>'contractVersion' <> 'commerce.v0'
     OR p_order_draft_snapshot->>'source' <> 'commerce.order_draft.bff.v0'
     OR p_order_draft_snapshot->>'status' <> 'draft'
     OR p_order_draft_snapshot->>'paymentStatus' <> 'not_started'
     OR jsonb_typeof(p_order_draft_snapshot->'lines') <> 'array'
     OR jsonb_array_length(p_order_draft_snapshot->'lines') = 0 THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
  END IF;
  IF p_client_id IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM public.clients WHERE id = p_client_id) THEN
    RAISE EXCEPTION 'commerce_order_draft_unknown_client' USING ERRCODE = '22023';
  END IF;

  v_mode := COALESCE(p_order_draft_snapshot#>>'{context,mode}', 'one_time');
  IF v_mode NOT IN ('one_time', 'subscription') THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_mode' USING ERRCODE = '22023';
  END IF;
  v_currency := p_order_draft_snapshot->>'currency';
  v_tax_included := CASE
    WHEN p_order_draft_snapshot->'taxIncluded' = 'false'::jsonb THEN false
    ELSE true
  END;
  IF NOT v_tax_included THEN
    v_tax_text := NULLIF(p_order_draft_snapshot#>>'{totals,taxTotal,amountMinor}', '');
    IF v_tax_text IS NOT NULL THEN
      IF NOT pg_catalog.pg_input_is_valid(v_tax_text, 'pg_catalog.int4') THEN
        RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
      END IF;
      v_tax_minor := v_tax_text::integer;
      IF v_tax_minor < 0 THEN
        RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
      END IF;
    END IF;
  END IF;
  v_tax_calc_text := NULLIF(p_order_draft_snapshot#>>'{context,taxCalculationId}', '');
  IF v_tax_calc_text IS NOT NULL THEN
    IF NOT pg_catalog.pg_input_is_valid(v_tax_calc_text, 'pg_catalog.uuid') THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_snapshot' USING ERRCODE = '22023';
    END IF;
    v_tax_calculation_id := v_tax_calc_text::uuid;
  END IF;

  v_fingerprint := md5(
    p_quote_snapshot::text || '|' || p_order_draft_snapshot::text || '|'
    || COALESCE(p_client_id::text, '')
  );

  v_response := public.catalog_admission_replay_order_draft(p_idempotency_key, p_client_id, 'native-draft', v_fingerprint);
  IF v_response IS NOT NULL THEN RETURN v_response; END IF;
  PERFORM public.catalog_admission_check_legacy_draft(p_idempotency_key,p_order_draft_snapshot,p_client_id,true);

  v_pricing_at := now();
  v_total := (p_order_draft_snapshot#>>'{totals,totalGross,amountMinor}')::bigint;
  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
  LOOP
    v_line_ordinal := v_line_ordinal + 1;
    v_quantity := (v_line->>'quantity')::integer;
    v_unit_price := (v_line#>>'{unitPriceGross,amountMinor}')::integer;
    v_line_amount := (v_line#>>'{lineSubtotalGross,amountMinor}')::integer;
    IF v_quantity <= 0 OR v_unit_price < 0 OR v_line_amount <> v_quantity * v_unit_price THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_line' USING ERRCODE = '22023';
    END IF;

    IF v_mode = 'subscription' THEN
      IF v_line_ordinal = 1 AND (
        (p_order_draft_snapshot->'lines') @> '[{"catalogFacts":{"version":"catalog_facts_v2"}}]'::jsonb
        OR (p_quote_snapshot#>'{quote,lines}') @> '[{"catalogFacts":{"version":"catalog_facts_v2"}}]'::jsonb
      ) THEN
        v_derived_prices := public.catalog_admission_derived_subscription_prices(
          v_currency, p_quote_snapshot, p_order_draft_snapshot, v_pricing_at
        );
      END IF;
      IF v_derived_prices IS NOT NULL AND (
        v_line#>>'{catalogFacts,version}' = 'catalog_facts_v2'
        OR ((p_quote_snapshot#>'{quote,lines}') -> (v_line_ordinal - 1))#>>'{catalogFacts,version}' = 'catalog_facts_v2'
      ) THEN
        IF v_derived_prices[v_line_ordinal] IS NULL OR v_derived_prices[v_line_ordinal] IS DISTINCT FROM v_unit_price
          OR NOT EXISTS (
            SELECT 1 FROM public.price_entries b
            JOIN public.price_lists l ON l.id = b.price_list_id
            WHERE b.id = CASE WHEN pg_catalog.pg_input_is_valid(v_line#>>'{catalogFacts,basePriceEntryId}', 'pg_catalog.uuid')
              THEN (v_line#>>'{catalogFacts,basePriceEntryId}')::uuid END
              AND ((v_tax_included AND COALESCE(l.amount_basis, 'tax_inclusive') = 'tax_inclusive')
                OR (NOT v_tax_included AND l.amount_basis = 'tax_exclusive'))
          ) THEN
          RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE = '22023';
        END IF;
        CONTINUE;
      END IF;
    END IF;

    SELECT sku.id, price.unit_price_minor
      INTO v_sku_id, v_expected_price
      FROM public.catalog_skus AS sku
      JOIN public.catalog_products AS product
        ON product.id = sku.product_id AND product.status = 'active'
      JOIN public.price_entries AS price
        ON price.variant_id = sku.id
       AND price.active
       AND price.mode IN (v_mode, 'any')
       AND price.min_qty <= v_quantity
       AND price.valid_from <= now()
       AND (price.valid_to IS NULL OR price.valid_to > now())
      JOIN public.price_lists AS price_list
        ON price_list.id = price.price_list_id
       AND price_list.status = 'active'
       AND price_list.currency = v_currency
       AND price_list.valid_from <= now()
       AND (price_list.valid_to IS NULL OR price_list.valid_to > now())
       AND price.amount_kind = CASE COALESCE(price_list.amount_basis, 'tax_inclusive')
             WHEN 'tax_exclusive' THEN 'net'
             ELSE 'gross'
           END
       AND (
         (v_tax_included AND COALESCE(price_list.amount_basis, 'tax_inclusive') = 'tax_inclusive')
         OR (NOT v_tax_included AND price_list.amount_basis = 'tax_exclusive')
       )
     WHERE sku.sku = v_line->>'sku'
       AND sku.status = 'active'
       AND COALESCE(product.publication_facts->>'lifecycleState', 'active') = 'active'
       AND COALESCE(sku.publication_facts->>'lifecycleState', 'active') = 'active'
       AND v_quantity >= sku.min_order_qty
       AND (v_mode <> 'subscription' OR sku.sellable_in_subscription)
       AND (v_mode <> 'one_time' OR sku.sellable_standalone)
     ORDER BY (price.mode = v_mode) DESC, price.min_qty DESC, price.id
     LIMIT 1;
    IF NOT FOUND OR v_expected_price <> v_unit_price THEN
      RAISE EXCEPTION 'commerce_order_draft_catalog_price_changed' USING ERRCODE = '22023';
    END IF;
  END LOOP;

  INSERT INTO public.commerce_orders (
    client_id, status, currency_code, total_amount_minor, tax_minor, tax_calculation_id, metadata
  ) VALUES (
    p_client_id, 'pending_payment', v_currency, v_total, v_tax_minor, v_tax_calculation_id,
    jsonb_build_object(
      'paymentStatus', 'not_started',
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot
    )
  ) RETURNING id INTO v_order_id;

  v_line_ordinal := 0;
  FOR v_line IN
    SELECT value FROM jsonb_array_elements(p_order_draft_snapshot->'lines')
  LOOP
    v_line_ordinal := v_line_ordinal + 1;
    SELECT id INTO v_sku_id FROM public.catalog_skus WHERE sku = v_line->>'sku';
    v_quantity := (v_line->>'quantity')::integer;
    v_unit_price := (v_line#>>'{unitPriceGross,amountMinor}')::integer;
    v_line_amount := (v_line#>>'{lineSubtotalGross,amountMinor}')::integer;
    INSERT INTO public.commerce_order_items (
      order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor
    ) VALUES (
      v_order_id, v_sku_id, v_line_ordinal, v_quantity, v_unit_price, v_line_amount
    );
  END LOOP;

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
    aggregate_type, aggregate_id, event_type, idempotency_key, payload, metadata
  ) VALUES (
    'commerce_order', v_order_id, 'commerce.order_draft.created', p_idempotency_key,
    jsonb_build_object(
      'orderId', 'order_' || v_order_id::text,
      'orderUuid', v_order_id,
      'quoteSnapshot', p_quote_snapshot,
      'orderDraftSnapshot', p_order_draft_snapshot
    ),
    jsonb_build_object('boundary', 'commerce_create_order_draft_with_outbox')
  );

  INSERT INTO public.commerce_order_draft_receipts (
    idempotency_key, request_fingerprint, order_id, response_payload
  ) VALUES (
    p_idempotency_key, v_fingerprint, v_order_id, v_response
  );
  RETURN v_response;
END;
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

  v_response := public.commerce_create_order_draft_with_outbox(
    p_idempotency_key, p_quote_snapshot, p_order_draft_snapshot, p_client_id
  );
  IF (v_response#>>'{orderDraft,replayed}')::boolean THEN RETURN v_response; END IF;
  v_order_id := replace(v_response#>>'{orderDraft,orderId}', 'order_', '')::uuid;
  v_allocation_fingerprint := encode(sha256(convert_to(
    p_order_draft_snapshot::text || '|effective-line-allocation.v1', 'UTF8'
  )), 'hex');

  IF v_order_discount > 0 THEN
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
        floor((v_lines - v_order_discount)::numeric * source.catalog_line / v_lines)::bigint AS effective_base,
        ((v_lines - v_order_discount)::numeric * source.catalog_line / v_lines)
          - floor((v_lines - v_order_discount)::numeric * source.catalog_line / v_lines) AS fraction
      FROM source_lines AS source
    ), remainder AS (
      SELECT v_lines - v_order_discount - sum(effective_base) AS cents FROM bases
    ), allocated_lines AS (
      SELECT base.*,
        base.effective_base + CASE WHEN row_number() OVER (
          ORDER BY base.fraction DESC, base.source_ordinal
        ) <= remainder.cents THEN 1 ELSE 0 END AS effective_line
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
    v_global_limit := NULLIF(v_definition.definition->>'redemption_limit_global', '')::integer;
    v_customer_limit := NULLIF(v_definition.definition->>'redemption_limit_per_customer', '')::integer;
    SELECT count(*) FILTER (WHERE status IN ('reserved', 'redeemed')),
      count(*) FILTER (WHERE status IN ('reserved', 'redeemed') AND client_id = p_client_id)
    INTO v_global, v_customer FROM public.commerce_promotion_claims
    WHERE promotion_id = v_definition.promotion_id;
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

CREATE OR REPLACE FUNCTION public.commerce_prepare_subscription_renewal(
  p_operation_id uuid,
  p_claim_token uuid,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_operation public.subscription_renewal_operations%ROWTYPE;
  v_reservation public.fulfillment_inventory_reservations%ROWTYPE;
  v_cycle_id uuid;
  v_order_id uuid;
  v_intent_id uuid;
  v_line jsonb;
  v_line_ordinal integer := 0;
  v_sku_id uuid;
  v_quantity integer;
  v_unit_amount bigint;
  v_total bigint;
  v_currency text;
  v_channel text;
  v_tax_minor integer := 0;
  v_tax_text text;
  v_tax_calculation_id uuid;
  v_tax_calc_text text;
  v_pricing_mode text;
  v_metadata jsonb;
BEGIN
  SELECT subscription_id INTO v_operation.subscription_id
    FROM public.subscription_renewal_operations WHERE id = p_operation_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_renewal_operation_not_found' USING ERRCODE = '22023';
  END IF;
  PERFORM id FROM public.subscriptions
   WHERE id = v_operation.subscription_id FOR UPDATE;

  SELECT * INTO v_operation FROM public.subscription_renewal_operations
   WHERE id = p_operation_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_renewal_operation_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_operation.claim_token <> p_claim_token
    OR v_operation.lease_expires_at <= COALESCE(p_now, now())
  THEN
    RAISE EXCEPTION 'commerce_renewal_stale_claim' USING ERRCODE = '40001';
  END IF;

  SELECT cycle.id, order_row.id, intent.id
    INTO v_cycle_id, v_order_id, v_intent_id
    FROM public.subscription_cycles cycle
    JOIN public.commerce_orders order_row ON order_row.subscription_cycle_id = cycle.id
    JOIN public.commerce_settlement_intents intent ON intent.order_id = order_row.id
   WHERE cycle.renewal_operation_id = p_operation_id;
  IF FOUND THEN
    IF v_operation.state <> 'attempt_prepared' THEN
      RAISE EXCEPTION 'commerce_renewal_artifact_state_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN jsonb_build_object(
      'contractVersion', 'platform.subscription.renewal.v1', 'replayed', true,
      'operationId', p_operation_id, 'operationFingerprint', v_operation.operation_fingerprint,
      'cycleId', v_cycle_id, 'orderId', v_order_id, 'settlementIntentId', v_intent_id,
      'state', v_operation.state);
  END IF;
  IF v_operation.state <> 'reserved' THEN
    RAISE EXCEPTION 'commerce_renewal_reservation_required' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_reservation FROM public.fulfillment_inventory_reservations
   WHERE renewal_operation_id = p_operation_id FOR UPDATE;
  IF NOT FOUND OR v_reservation.status <> 'held'
    OR v_reservation.expires_at <= COALESCE(p_now, now())
    OR v_reservation.operation_fingerprint <> v_operation.operation_fingerprint
  THEN
    RAISE EXCEPTION 'commerce_renewal_active_reservation_required' USING ERRCODE = '22023';
  END IF;

  v_currency := v_operation.cycle_snapshot->>'currency';
  v_channel := v_operation.cycle_snapshot->>'settlementChannelKey';
  v_total := (v_operation.cycle_snapshot->>'totalAmountMinor')::bigint;
  IF v_currency !~ '^[A-Z]{3}$' OR btrim(COALESCE(v_channel, '')) = '' OR v_total < 1 THEN
    RAISE EXCEPTION 'commerce_renewal_invalid_snapshot' USING ERRCODE = '22023';
  END IF;

  v_pricing_mode := COALESCE(
    NULLIF(v_operation.cycle_snapshot->>'pricingMode', ''),
    NULLIF(v_operation.cycle_snapshot#>>'{renewalTerms,pricingMode}', ''),
    NULLIF(public.subscription_renewal_purchase_terms(v_operation.subscription_id)#>>'{renewalTerms,pricingMode}', '')
  );
  IF v_pricing_mode IS NOT NULL AND v_pricing_mode NOT IN ('net_fixed', 'gross_fixed') THEN
    RAISE EXCEPTION 'commerce_renewal_invalid_snapshot' USING ERRCODE = '22023';
  END IF;

  v_tax_text := COALESCE(
    NULLIF(v_operation.cycle_snapshot->>'taxMinor', ''),
    NULLIF(v_operation.cycle_snapshot->>'taxAmountMinor', '')
  );
  IF v_tax_text IS NOT NULL THEN
    IF NOT pg_catalog.pg_input_is_valid(v_tax_text, 'pg_catalog.int4') THEN
      RAISE EXCEPTION 'commerce_renewal_invalid_snapshot' USING ERRCODE = '22023';
    END IF;
    v_tax_minor := v_tax_text::integer;
    IF v_tax_minor < 0 OR (v_pricing_mode = 'gross_fixed' AND v_tax_minor > 0) THEN
      RAISE EXCEPTION 'commerce_renewal_invalid_snapshot' USING ERRCODE = '22023';
    END IF;
  END IF;

  v_tax_calc_text := NULLIF(v_operation.cycle_snapshot->>'taxCalculationId', '');
  IF v_tax_calc_text IS NOT NULL THEN
    IF NOT pg_catalog.pg_input_is_valid(v_tax_calc_text, 'pg_catalog.uuid') THEN
      RAISE EXCEPTION 'commerce_renewal_invalid_snapshot' USING ERRCODE = '22023';
    END IF;
    v_tax_calculation_id := v_tax_calc_text::uuid;
  END IF;

  v_metadata := jsonb_build_object(
    'source', 'subscription.renewal',
    'renewalIdentityKey', v_operation.identity_key,
    'renewalOperationFingerprint', v_operation.operation_fingerprint,
    'cycleSnapshot', v_operation.cycle_snapshot
  ) || CASE WHEN v_pricing_mode IS NOT NULL
    THEN jsonb_build_object('pricingMode', v_pricing_mode)
    ELSE '{}'::jsonb END;

  INSERT INTO public.subscription_cycles (
    subscription_id, scheduled_at, status, renewal_operation_id,
    renewal_operation_fingerprint, updated_at
  ) VALUES (
    v_operation.subscription_id, v_operation.scheduled_at, 'payment_pending', p_operation_id,
    v_operation.operation_fingerprint, COALESCE(p_now, now())
  ) RETURNING id INTO v_cycle_id;

  INSERT INTO public.commerce_orders (
    client_id, subscription_cycle_id, status, currency_code, total_amount_minor,
    tax_minor, tax_calculation_id,
    source_kind, metadata, renewal_operation_id, renewal_operation_fingerprint, catalog_acceptance, updated_at
  ) SELECT subscription.client_id, v_cycle_id, 'pending_payment', v_currency, v_total,
           v_tax_minor, v_tax_calculation_id,
           'storefront', public.customer_renewal_delivery_selection(v_operation.subscription_id, v_metadata),
           p_operation_id, v_operation.operation_fingerprint, v_operation.catalog_acceptance, COALESCE(p_now, now())
      FROM public.subscriptions subscription WHERE subscription.id = v_operation.subscription_id
  RETURNING id INTO v_order_id;

  FOR v_line IN SELECT value FROM jsonb_array_elements(v_operation.cycle_snapshot->'lines')
  LOOP
    v_line_ordinal := v_line_ordinal + 1;
    v_quantity := (v_line->>'quantity')::integer;
    v_unit_amount := (v_line->>'unitAmountMinor')::bigint;
    SELECT id INTO v_sku_id FROM public.catalog_skus WHERE sku = v_line->>'sku';
    IF NOT FOUND OR v_quantity < 1 OR v_unit_amount < 0 THEN
      RAISE EXCEPTION 'commerce_renewal_invalid_line' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.commerce_order_items (
      order_id, sku_id, line_ordinal, quantity, unit_amount_minor, line_amount_minor
    ) VALUES (
      v_order_id, v_sku_id, v_line_ordinal, v_quantity, v_unit_amount,
      v_quantity * v_unit_amount);
  END LOOP;

  PERFORM public.commerce_open_settlement_intent(
    v_operation.identity_key || ':settlement', v_order_id, v_channel, v_total, v_currency,
    jsonb_build_object(
      'renewalOperationId', p_operation_id,
      'renewalOperationFingerprint', v_operation.operation_fingerprint),
    COALESCE(p_now, now()));
  SELECT id INTO v_intent_id FROM public.commerce_settlement_intents WHERE order_id = v_order_id;
  UPDATE public.commerce_settlement_intents
     SET renewal_operation_id = p_operation_id,
         renewal_operation_fingerprint = v_operation.operation_fingerprint,
         updated_at = COALESCE(p_now, now())
   WHERE id = v_intent_id;
  UPDATE public.fulfillment_inventory_reservations
     SET status = 'committed', expires_at = NULL, updated_at = COALESCE(p_now, now())
   WHERE id = v_reservation.id;
  UPDATE public.subscription_renewal_operations
     SET state = 'attempt_prepared', attempt_prepared_at = COALESCE(p_now, now()),
         updated_at = COALESCE(p_now, now())
   WHERE id = p_operation_id RETURNING * INTO v_operation;

  RETURN jsonb_build_object(
    'contractVersion', 'platform.subscription.renewal.v1', 'replayed', false,
    'operationId', p_operation_id, 'operationFingerprint', v_operation.operation_fingerprint,
    'cycleId', v_cycle_id, 'orderId', v_order_id, 'settlementIntentId', v_intent_id,
    'state', v_operation.state);
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_register_renewal_purchase_with_shipping__normalize(p_facts jsonb, v_activation public.subscription_activations)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE CALLED ON NULL INPUT SECURITY INVOKER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  v_terms jsonb;
  v_shipping jsonb;
  v_marker jsonb;
  v_delivery jsonb;
  v_graduation jsonb;
  v_key text;
  v_line jsonb;
BEGIN
  IF p_facts ? 'renewalTerms' THEN
    v_terms:=p_facts->'renewalTerms';
    IF jsonb_typeof(v_terms) IS DISTINCT FROM 'object' OR v_terms->>'version' IS DISTINCT FROM 'native.renewal-terms.v1'
      OR v_terms - ARRAY['version','shippingTerms','starterPack','minimumPayableMinor','normalCadenceDays','linePricing','pricingMode'] <> '{}'::jsonb THEN
      RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
    IF v_terms ? 'pricingMode' AND (jsonb_typeof(v_terms->'pricingMode') IS DISTINCT FROM 'string'
      OR v_terms->>'pricingMode' NOT IN ('net_fixed', 'gross_fixed')) THEN
      RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
    IF v_terms ? 'shippingTerms' THEN
      v_shipping:=v_terms->'shippingTerms';
      IF jsonb_typeof(v_shipping) IS DISTINCT FROM 'object' OR v_shipping->>'version' IS DISTINCT FROM 'shipping-threshold.v1'
        OR v_shipping->>'currency' IS DISTINCT FROM p_facts->>'currency'
        OR v_shipping - ARRAY['version','currency','flatMinor','freeThresholdMinor'] <> '{}'::jsonb THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      FOREACH v_key IN ARRAY ARRAY['flatMinor','freeThresholdMinor'] LOOP
        IF jsonb_typeof(v_shipping->v_key) IS DISTINCT FROM 'number' OR NOT coalesce(v_shipping->>v_key ~ '^[0-9]+$',false)
          OR (v_shipping->>v_key)::numeric > 2147483647 THEN
          RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      END LOOP;
    END IF;
    IF v_terms ? 'minimumPayableMinor' AND (jsonb_typeof(v_terms->'minimumPayableMinor') IS DISTINCT FROM 'number'
      OR NOT coalesce(v_terms->>'minimumPayableMinor' ~ '^[1-9][0-9]*$',false)
      OR (v_terms->>'minimumPayableMinor')::numeric > 9007199254740991) THEN
      RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
    IF v_terms ? 'normalCadenceDays' THEN
      IF jsonb_typeof(v_terms->'normalCadenceDays') IS DISTINCT FROM 'array' OR jsonb_array_length(v_terms->'normalCadenceDays')=0 THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      FOR v_line IN SELECT value FROM jsonb_array_elements(v_terms->'normalCadenceDays') LOOP
        IF jsonb_typeof(v_line) IS DISTINCT FROM 'number' OR NOT coalesce(v_line#>>'{}' ~ '^[1-9][0-9]*$',false)
          OR (v_line#>>'{}')::numeric > 2147483647 THEN
          RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      END LOOP;
    END IF;
    IF v_terms ? 'linePricing' THEN
      IF jsonb_typeof(v_terms->'linePricing') IS DISTINCT FROM 'array' OR jsonb_array_length(v_terms->'linePricing')>100 THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      FOR v_line IN SELECT value FROM jsonb_array_elements(v_terms->'linePricing') LOOP
        IF jsonb_typeof(v_line) IS DISTINCT FROM 'object' OR v_line - ARRAY['sku','quantity','unitAmountMinor','isAddon','quoteLine'] <> '{}'::jsonb
          OR jsonb_typeof(v_line->'sku') IS DISTINCT FROM 'string' OR char_length(btrim(v_line->>'sku')) NOT BETWEEN 1 AND 180
          OR jsonb_typeof(v_line->'isAddon') IS DISTINCT FROM 'boolean' OR jsonb_typeof(v_line->'quoteLine') IS DISTINCT FROM 'object'
          OR jsonb_typeof(v_line->'quantity') IS DISTINCT FROM 'number' OR NOT coalesce(v_line->>'quantity' ~ '^[1-9][0-9]*$',false)
          OR (v_line->>'quantity')::numeric > 2147483647
          OR jsonb_typeof(v_line->'unitAmountMinor') IS DISTINCT FROM 'number' OR NOT coalesce(v_line->>'unitAmountMinor' ~ '^[0-9]+$',false)
          OR (v_line->>'unitAmountMinor')::numeric > 9007199254740991 THEN
          RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      END LOOP;
      IF (SELECT count(DISTINCT value->>'sku') FROM jsonb_array_elements(v_terms->'linePricing')) <> jsonb_array_length(v_terms->'linePricing') THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
    END IF;
    IF v_terms ? 'starterPack' THEN
      v_marker:=v_terms->'starterPack';
      IF jsonb_typeof(v_marker) IS DISTINCT FROM 'object' OR v_marker->>'schemaVersion' IS DISTINCT FROM '1'
        OR v_marker - ARRAY['schemaVersion','starterIntervalDays','basisTemplateVersion','delivery2','graduation'] <> '{}'::jsonb
        OR jsonb_typeof(v_marker->'starterIntervalDays') IS DISTINCT FROM 'number'
        OR NOT coalesce(v_marker->>'starterIntervalDays' ~ '^[1-9][0-9]*$',false)
        OR (v_marker->>'starterIntervalDays')::numeric IS DISTINCT FROM v_activation.cadence_days::numeric
        OR NOT (v_terms ? 'minimumPayableMinor') OR NOT (v_terms ? 'normalCadenceDays') THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      v_delivery:=v_marker->'delivery2';
      IF jsonb_typeof(v_delivery) IS DISTINCT FROM 'object' OR v_delivery - ARRAY['discountBps','discountMinor','basisSubtotalMinor'] <> '{}'::jsonb THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      FOREACH v_key IN ARRAY ARRAY['discountBps','discountMinor','basisSubtotalMinor'] LOOP
        IF jsonb_typeof(v_delivery->v_key) IS DISTINCT FROM 'number' OR NOT coalesce(v_delivery->>v_key ~ '^[0-9]+$',false)
          OR (v_delivery->>v_key)::numeric > 9007199254740991 THEN
          RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      END LOOP;
      IF (v_delivery->>'discountBps')::numeric > 10000
        OR (v_delivery->>'basisSubtotalMinor')::numeric-(v_delivery->>'discountMinor')::numeric < (v_terms->>'minimumPayableMinor')::numeric THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      v_graduation:=v_marker->'graduation';
      IF jsonb_typeof(v_graduation) IS DISTINCT FROM 'object' OR v_graduation - ARRAY['cadenceDays','lines','sizeConstraint'] <> '{}'::jsonb
        OR jsonb_typeof(v_graduation->'cadenceDays') IS DISTINCT FROM 'number'
        OR NOT coalesce(v_graduation->>'cadenceDays' ~ '^[1-9][0-9]*$',false)
        OR NOT (v_terms->'normalCadenceDays' @> jsonb_build_array(v_graduation->'cadenceDays'))
        OR jsonb_typeof(v_graduation->'lines') IS DISTINCT FROM 'array' OR jsonb_array_length(v_graduation->'lines') NOT BETWEEN 1 AND 100
        OR (v_graduation ? 'sizeConstraint' AND jsonb_typeof(v_graduation->'sizeConstraint') IS DISTINCT FROM 'object') THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      FOR v_line IN SELECT value FROM jsonb_array_elements(v_graduation->'lines') LOOP
        IF jsonb_typeof(v_line) IS DISTINCT FROM 'object' OR v_line - ARRAY['sku','qty','sortOrder','isAddon','quoteLine'] <> '{}'::jsonb
          OR jsonb_typeof(v_line->'sku') IS DISTINCT FROM 'string' OR char_length(btrim(v_line->>'sku')) NOT BETWEEN 1 AND 180
          OR jsonb_typeof(v_line->'qty') IS DISTINCT FROM 'number' OR NOT coalesce(v_line->>'qty' ~ '^[1-9][0-9]*$',false)
          OR (v_line->>'qty')::numeric > 99
          OR jsonb_typeof(v_line->'sortOrder') IS DISTINCT FROM 'number' OR NOT coalesce(v_line->>'sortOrder' ~ '^[0-9]+$',false)
          OR jsonb_typeof(v_line->'isAddon') IS DISTINCT FROM 'boolean' OR jsonb_typeof(v_line->'quoteLine') IS DISTINCT FROM 'object'
          OR jsonb_typeof(v_line#>'{quoteLine,unitPriceGross,amountMinor}') IS DISTINCT FROM 'number'
          OR NOT coalesce(v_line#>>'{quoteLine,unitPriceGross,amountMinor}' ~ '^[0-9]+$',false)
          OR (v_line#>>'{quoteLine,unitPriceGross,amountMinor}')::numeric > 9007199254740991
          OR jsonb_typeof(v_line#>'{quoteLine,lineSubtotalGross,amountMinor}') IS DISTINCT FROM 'number'
          OR (v_line#>>'{quoteLine,lineSubtotalGross,amountMinor}')::numeric IS DISTINCT FROM
             (v_line#>>'{quoteLine,unitPriceGross,amountMinor}')::numeric*(v_line->>'qty')::numeric THEN
          RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023'; END IF;
      END LOOP;
      -- The activation writer always creates the acquisition template at version one.
      p_facts:=jsonb_set(p_facts,'{renewalTerms,starterPack,basisTemplateVersion}','1'::jsonb);
    END IF;
  ELSIF (p_facts->>'shippingAmountMinor')::numeric <> 0 THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_invalid' USING ERRCODE='22023';
  END IF;
  p_facts:=jsonb_set(p_facts,'{unattendedChargeAuthorizedAt}',to_jsonb(to_char(
    (p_facts->>'unattendedChargeAuthorizedAt')::timestamptz AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')));
  RETURN p_facts;
END;
$$;

CREATE OR REPLACE FUNCTION public.communication_paid_fact(p_order public.commerce_orders)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_intent_id uuid; matches integer; snapshot jsonb; kind text; lines jsonb; total numeric; op public.subscription_renewal_operations;
BEGIN
 IF p_order.client_id IS NULL OR p_order.paid_at IS NULL OR p_order.source_kind IS DISTINCT FROM 'storefront'
  OR p_order.currency_code !~ '^[A-Z]{3}$' OR p_order.total_amount_minor NOT BETWEEN 0 AND 9007199254740991 THEN
  RETURN jsonb_build_object('state','incomplete','reason','order_evidence'); END IF;
 SELECT count(*),min(i.id::text)::uuid INTO matches,v_intent_id FROM public.commerce_settlement_intents i
 WHERE i.order_id=p_order.id AND i.status='settled' AND i.settled_at=p_order.paid_at
  AND i.currency_code=p_order.currency_code AND i.amount_minor=p_order.total_amount_minor;
 IF matches<>1 THEN RETURN jsonb_build_object('state','incomplete','reason','settlement_evidence'); END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_settlement_transitions WHERE commerce_settlement_transitions.intent_id=v_intent_id AND outcome='succeeded') THEN
  RETURN jsonb_build_object('state','incomplete','reason','paid_boundary_missing'); END IF;
 IF p_order.renewal_operation_id IS NOT NULL THEN
  SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_order.renewal_operation_id;
  IF NOT FOUND OR op.operation_fingerprint IS DISTINCT FROM p_order.renewal_operation_fingerprint
   OR op.cycle_snapshot->>'currency' IS DISTINCT FROM p_order.currency_code
   OR (op.cycle_snapshot->>'totalAmountMinor')::numeric IS DISTINCT FROM p_order.total_amount_minor THEN
   RETURN jsonb_build_object('state','incomplete','reason','renewal_evidence'); END IF;
  kind:='renewal'; snapshot:=op.cycle_snapshot;
 ELSE
  snapshot:=p_order.metadata->'orderDraftSnapshot';
  IF jsonb_typeof(snapshot) IS DISTINCT FROM 'object' OR snapshot->>'currency' IS DISTINCT FROM p_order.currency_code
   OR (snapshot#>>'{totals,totalGross,amountMinor}')::numeric IS DISTINCT FROM p_order.total_amount_minor THEN
   RETURN jsonb_build_object('state','incomplete','reason','acquisition_evidence'); END IF;
  kind:=CASE snapshot#>>'{context,mode}' WHEN 'subscription' THEN 'subscription_initial' WHEN 'one_time' THEN 'one_time' ELSE NULL END;
  IF kind IS NULL OR (kind='subscription_initial' AND NOT EXISTS(SELECT 1 FROM public.subscription_activations a
    WHERE a.order_id=p_order.id AND a.client_id=p_order.client_id AND a.state IN ('provisional','active')))
   OR (kind='one_time' AND EXISTS(SELECT 1 FROM public.subscription_activations a WHERE a.order_id=p_order.id))
   OR p_order.subscription_cycle_id IS NOT NULL THEN
   RETURN jsonb_build_object('state','incomplete','reason','purchase_classification'); END IF;
 END IF;
 IF jsonb_typeof(snapshot->'lines') IS DISTINCT FROM 'array' THEN
  RETURN jsonb_build_object('state','incomplete','reason','line_evidence'); END IF;
 SELECT jsonb_agg(jsonb_build_object('sku',snapshot#>>ARRAY['lines',(coalesce(i.source_line_ordinal,i.line_ordinal)-1)::text,'sku'],
  'quantity',i.quantity,'amountMinor',i.line_amount_minor) ORDER BY i.line_ordinal),sum(i.line_amount_minor)
 INTO lines,total FROM public.commerce_order_items i WHERE i.order_id=p_order.id;
 IF lines IS NULL OR jsonb_array_length(lines) NOT BETWEEN 1 AND 100 OR EXISTS(SELECT 1 FROM jsonb_array_elements(lines) line
  WHERE nullif(line->>'sku','') IS NULL OR length(line->>'sku')>180 OR (line->>'quantity')::numeric<1
   OR (line->>'amountMinor')::numeric NOT BETWEEN 0 AND 9007199254740991) THEN
  RETURN jsonb_build_object('state','incomplete','reason','line_evidence'); END IF;
 SELECT total+coalesce(sum(CASE WHEN a.kind='shipping_charge' THEN a.amount_minor
  WHEN a.kind='promotion_discount' AND a.scope='shipping' THEN -a.amount_minor ELSE 0 END),0)+coalesce(p_order.tax_minor,0)
 INTO total FROM public.commerce_order_adjustments a WHERE a.order_id=p_order.id;
 IF total IS DISTINCT FROM p_order.total_amount_minor THEN RETURN jsonb_build_object('state','incomplete','reason','line_total'); END IF;
 RETURN jsonb_build_object('state','complete','taxMinor',coalesce(p_order.tax_minor,0),'event',jsonb_build_object('schemaVersion',1,'sourceId','paid:'||p_order.id,
  'sourceType','order.paid','occurredAt',to_char(p_order.paid_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
  'subject',jsonb_build_object('clientId',p_order.client_id),'data',jsonb_build_object('orderId',p_order.id,
   'settlementIntentId',v_intent_id,'purchaseKind',kind,'amountMinor',p_order.total_amount_minor,'currency',p_order.currency_code,'lines',lines)));
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN
 RETURN jsonb_build_object('state','incomplete','reason','invalid_source_evidence');
END; $$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_order_inputs(p_order_id uuid) RETURNS jsonb
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE o public.commerce_orders%ROWTYPE; subtotal numeric; discount numeric; shipping numeric; shipping_discount numeric;
 tax_minor numeric; allocated numeric; item_count integer;
BEGIN
 SELECT * INTO o FROM public.commerce_orders WHERE id=p_order_id;
 IF NOT FOUND THEN RAISE EXCEPTION 'catalog_price_setup_native_order_domain_unverified' USING ERRCODE='55000'; END IF;
 -- This pair is required even for a one-time order, before selecting an engine.
 PERFORM public.catalog_price_setup_order_policy_pair(o.metadata);
 SELECT count(*),sum(COALESCE(catalog_line_amount_minor,line_amount_minor)),sum(COALESCE(promotion_discount_allocated_minor,0))
  INTO item_count,subtotal,allocated FROM public.commerce_order_items WHERE order_id=o.id;
 SELECT COALESCE(sum(amount_minor) FILTER(WHERE kind='promotion_discount' AND scope<>'shipping'),0),
  COALESCE(sum(amount_minor) FILTER(WHERE kind='shipping_charge'),0),
  COALESCE(sum(amount_minor) FILTER(WHERE kind='promotion_discount' AND scope='shipping'),0)
  INTO discount,shipping,shipping_discount FROM public.commerce_order_adjustments WHERE order_id=o.id;
 tax_minor:=COALESCE(o.tax_minor,0);
 IF EXISTS(SELECT 1 FROM public.commerce_order_items i WHERE i.order_id=o.id
  AND (i.source_line_ordinal IS NOT NULL OR i.catalog_unit_amount_minor IS NOT NULL OR i.catalog_line_amount_minor IS NOT NULL
   OR i.promotion_discount_allocated_minor IS NOT NULL OR i.promotion_allocation_fingerprint IS NOT NULL)
  AND NOT COALESCE(i.source_line_ordinal>0 AND i.catalog_unit_amount_minor>=0
   AND i.catalog_line_amount_minor=i.catalog_unit_amount_minor::numeric*i.quantity
   AND i.promotion_discount_allocated_minor BETWEEN 0 AND i.catalog_line_amount_minor
   AND i.line_amount_minor::numeric+i.promotion_discount_allocated_minor=i.catalog_line_amount_minor
   AND i.promotion_allocation_fingerprint ~ '^[0-9a-f]{64}$',false)) THEN
  RAISE EXCEPTION 'catalog_price_setup_native_order_domain_unverified' USING ERRCODE='55000';
 END IF;
 IF item_count=0 OR o.currency_code IS NULL OR char_length(o.currency_code)<>3 OR o.total_amount_minor IS NULL
  OR subtotal NOT BETWEEN 0 AND 2147483647 OR discount NOT BETWEEN 0 AND 2147483647
  OR shipping NOT BETWEEN 0 AND 2147483647 OR shipping_discount NOT BETWEEN 0 AND shipping
  OR tax_minor NOT BETWEEN 0 AND 2147483647
  OR o.total_amount_minor NOT BETWEEN 0 AND 2147483647 OR discount>subtotal
  OR allocated<>discount OR o.total_amount_minor<>subtotal-discount+shipping-shipping_discount+tax_minor THEN
  RAISE EXCEPTION 'catalog_price_setup_native_order_domain_unverified' USING ERRCODE='55000';
 END IF;
 RETURN jsonb_build_object('id',o.id,'currency',o.currency_code,'subtotal',subtotal,'discount',discount,
  'shipping',shipping,'shippingDiscount',shipping_discount,'taxMinor',tax_minor,'total',o.total_amount_minor);
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_admission_requires_quote_authority(p_skus text[], p_offer_version text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT false;
$$;

CREATE OR REPLACE FUNCTION public.catalog_admission_guard_purchase_item(p_item public.commerce_order_items) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF pg_trigger_depth()=0 THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM public.commerce_order_items i
    JOIN public.catalog_skus s ON s.id=i.sku_id
    JOIN public.catalog_products p ON p.id=s.product_id
    JOIN public.commerce_orders o ON o.id=i.order_id
    WHERE i.id=p_item.id AND o.renewal_operation_id IS NULL
      AND (p.publication_facts->'schemaVersion' = '3'::jsonb OR s.publication_facts->'schemaVersion' = '3'::jsonb)
      AND (p.status <> 'active' OR s.status <> 'active'
        OR COALESCE(p.publication_facts->>'lifecycleState', 'active') <> 'active'
        OR COALESCE(s.publication_facts->>'lifecycleState', 'active') <> 'active')
  ) THEN
    RAISE EXCEPTION 'catalog_admission_line_ineligible' USING ERRCODE='22023',
      HINT='Use an active published selection on this installation.';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_admission_owner_origin_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE owned boolean; previous uuid; upcoming uuid;
BEGIN
 owned:=pg_catalog.pg_has_role(current_user,(SELECT relowner FROM pg_catalog.pg_class WHERE oid=TG_RELID),'USAGE');
 IF TG_TABLE_NAME='commerce_orders' THEN
  IF TG_OP='INSERT' THEN
   IF NEW.metadata->'catalogAdmissionOwnerOrigin' IS NULL OR
    (owned AND public.catalog_admission_is_governed(NEW.metadata->'catalogAdmissionOwnerOrigin',NEW.catalog_acceptance)
     AND jsonb_typeof(NEW.catalog_acceptance->'admission')='object' AND jsonb_typeof(NEW.metadata->'catalogAdmissionSubmit')='object') THEN RETURN NEW; END IF;
  ELSIF TG_OP='UPDATE' THEN
   IF OLD.metadata->'catalogAdmissionOwnerOrigin' IS NOT DISTINCT FROM NEW.metadata->'catalogAdmissionOwnerOrigin' AND (
    NOT (public.catalog_admission_is_governed(OLD.metadata->'catalogAdmissionOwnerOrigin',OLD.catalog_acceptance)
      OR public.catalog_admission_is_governed(NEW.metadata->'catalogAdmissionOwnerOrigin',NEW.catalog_acceptance))
    OR (OLD.id,OLD.client_id,OLD.currency_code,OLD.total_amount_minor,OLD.tax_minor,OLD.tax_calculation_id,OLD.created_at,OLD.catalog_acceptance,
       OLD.catalog_receipt_key,OLD.catalog_basket,OLD.renewal_operation_id,OLD.renewal_operation_fingerprint,OLD.subscription_cycle_id,
       OLD.metadata->'catalogAdmissionSubmit',OLD.metadata->'quoteSnapshot',OLD.metadata->'orderDraftSnapshot')
      IS NOT DISTINCT FROM
      (NEW.id,NEW.client_id,NEW.currency_code,NEW.total_amount_minor,NEW.tax_minor,NEW.tax_calculation_id,NEW.created_at,NEW.catalog_acceptance,
       NEW.catalog_receipt_key,NEW.catalog_basket,NEW.renewal_operation_id,NEW.renewal_operation_fingerprint,NEW.subscription_cycle_id,
       NEW.metadata->'catalogAdmissionSubmit',NEW.metadata->'quoteSnapshot',NEW.metadata->'orderDraftSnapshot')) THEN RETURN NEW; END IF;
  ELSIF NOT public.catalog_admission_is_governed(OLD.metadata->'catalogAdmissionOwnerOrigin',OLD.catalog_acceptance) THEN RETURN OLD; END IF;
 ELSE
  IF TG_OP<>'INSERT' THEN previous:=OLD.order_id; END IF;
  IF TG_OP<>'DELETE' THEN upcoming:=NEW.order_id; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.commerce_orders WHERE id IN (previous,upcoming)
   AND public.catalog_admission_is_governed(metadata->'catalogAdmissionOwnerOrigin',catalog_acceptance)) OR (TG_OP='INSERT' AND owned) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; END IF;
   RETURN NEW;
  END IF;
  IF TG_TABLE_NAME='commerce_order_draft_receipts' AND TG_OP='UPDATE' THEN
   IF OLD.invalidated_at IS NULL AND NEW.invalidated_at IS NOT NULL AND
      (OLD.idempotency_key,OLD.order_id,OLD.request_fingerprint,OLD.response_payload,OLD.created_at)
      IS NOT DISTINCT FROM (NEW.idempotency_key,NEW.order_id,NEW.request_fingerprint,NEW.response_payload,NEW.created_at)
   THEN RETURN NEW; END IF;
  END IF;
 END IF;
 RAISE EXCEPTION 'catalog_acceptance_immutable' USING ERRCODE='55000', CONSTRAINT='catalog_owner_origin',
  HINT='Replay the owner command with its original acceptance and evidence.';
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_order_acceptance_final(p_order_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE target public.commerce_orders; basket jsonb; submit jsonb; origin jsonb; snapshot jsonb; draft jsonb; fingerprint text;
 mismatch_hint text; expected_tax integer; expected_calc uuid;
BEGIN
 SELECT * INTO target FROM public.commerce_orders WHERE id=p_order_id;
 submit := target.metadata->'catalogAdmissionSubmit';
 origin := target.metadata->'catalogAdmissionOwnerOrigin';
 IF public.catalog_admission_is_governed(origin,target.catalog_acceptance) THEN
  snapshot:=target.metadata->'quoteSnapshot'; draft:=target.metadata->'orderDraftSnapshot';
  fingerprint:=md5(snapshot::text||'|'||draft::text||'|'||target.client_id::text);
  expected_tax:=CASE WHEN draft->'taxIncluded'='false'::jsonb THEN COALESCE(NULLIF(draft#>>'{totals,taxTotal,amountMinor}','')::integer,0) ELSE 0 END;
  expected_calc:=CASE WHEN NULLIF(draft#>>'{context,taxCalculationId}','') IS NOT NULL THEN (draft#>>'{context,taxCalculationId}')::uuid ELSE NULL END;
  IF target.catalog_receipt_key IS NULL OR target.client_id IS NULL OR target.renewal_operation_id IS NOT NULL
   OR target.subscription_cycle_id IS NOT NULL OR target.catalog_acceptance#>>'{admission,quoteDigest}' IS NULL
   OR NOT public.catalog_admission_submit_valid(submit,target.client_id,target.catalog_receipt_key)
   OR origin IS DISTINCT FROM jsonb_build_object('schemaVersion',1,'orderId',p_order_id,
     'receiptKey',target.catalog_receipt_key,'nativeFingerprint',fingerprint,
     'ownerQuoteDigest',target.catalog_acceptance#>'{admission,quoteDigest}')
   OR snapshot#>'{quote,totalGross}' IS DISTINCT FROM jsonb_build_object('currency',target.currency_code,'amountMinor',target.total_amount_minor)
   OR draft#>'{totals,totalGross}' IS DISTINCT FROM snapshot#>'{quote,totalGross}'
   OR target.tax_minor IS DISTINCT FROM expected_tax
   OR target.tax_calculation_id IS DISTINCT FROM expected_calc
   OR (draft->'context',draft->'lines',draft->'discounts') IS DISTINCT FROM
      (snapshot#>'{quote,context}',snapshot#>'{quote,lines}',snapshot#>'{quote,discounts}')
  THEN RAISE EXCEPTION 'catalog_acceptance_snapshot_mismatch' USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin',
    HINT='Use the original acceptance and its frozen snapshot.'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id
   AND r.idempotency_key=target.catalog_receipt_key AND r.request_fingerprint=fingerprint
   AND r.response_payload=jsonb_build_object('contractVersion','commerce.v0','orderDraft',
     jsonb_build_object('orderId','order_'||p_order_id::text,'status','draft','paymentStatus','not_started',
       'idempotencyKey',target.catalog_receipt_key,'quoteSnapshot',snapshot,'replayed',false)))
  THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin',
    HINT='Supply the persisted draft receipt for this order and retry with its original key.'; END IF;
  WITH expected AS MATERIALIZED (
   SELECT * FROM public.catalog_admission_governed_companions(draft,target.catalog_acceptance#>'{admission,lineBindings}')
  ), actual_items AS (SELECT * FROM public.commerce_order_items WHERE order_id=p_order_id),
  actual_adjustments AS (SELECT * FROM public.commerce_order_adjustments WHERE order_id=p_order_id),
  claims AS (SELECT * FROM public.commerce_promotion_claims WHERE order_id=p_order_id)
  SELECT CASE WHEN EXISTS (
   SELECT 1 FROM (SELECT * FROM expected WHERE line_ordinal IS NOT NULL) e FULL JOIN actual_items i USING(line_ordinal)
   WHERE (e.sku_id,e.quantity,e.unit_amount_minor,e.line_amount_minor,e.source_line_ordinal,e.catalog_unit_amount_minor,
     e.catalog_line_amount_minor,e.promotion_discount_allocated_minor,e.promotion_allocation_fingerprint)
    IS DISTINCT FROM (i.sku_id,i.quantity,i.unit_amount_minor,i.line_amount_minor,i.source_line_ordinal,i.catalog_unit_amount_minor,
     i.catalog_line_amount_minor,i.promotion_discount_allocated_minor,i.promotion_allocation_fingerprint)
  ) THEN 'Reconcile the accepted SKU revisions and quantities with the authoritative basket before retrying.'
  WHEN EXISTS (
   SELECT 1 FROM (SELECT * FROM expected WHERE kind IS NOT NULL) e FULL JOIN actual_adjustments a
     ON e.kind=a.kind AND e.scope=a.scope AND coalesce(e.promotion_id,'')=coalesce(a.promotion_id,'')
   WHERE e.amount_minor IS DISTINCT FROM a.amount_minor
      OR (a.promotion_id IS NULL AND a.definition_fingerprint IS NOT NULL)
  ) OR EXISTS (
   SELECT 1 FROM (SELECT * FROM actual_adjustments WHERE promotion_id IS NOT NULL) a FULL JOIN claims c ON a.id=c.adjustment_id
   WHERE (a.promotion_id,a.definition_fingerprint,a.amount_minor,target.client_id)
     IS DISTINCT FROM (c.promotion_id,c.definition_fingerprint,c.amount_off_minor,c.client_id)
  ) THEN 'Recreate the draft from the frozen quote and its promotion records to reconcile adjustments and claims.'
  END INTO mismatch_hint;
  IF mismatch_hint IS NOT NULL THEN RAISE EXCEPTION 'catalog_acceptance_line_mismatch'
   USING ERRCODE='22023', CONSTRAINT='catalog_owner_origin', HINT=mismatch_hint; END IF;
 ELSIF submit IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id
   AND public.catalog_admission_submit_valid(submit,target.client_id,r.idempotency_key)
   AND r.response_payload#>>'{orderDraft,idempotencyKey}'=r.idempotency_key
   AND r.response_payload#>>'{orderDraft,orderId}'='order_'||p_order_id::text
   AND (r.response_payload#>'{orderDraft,quoteSnapshot}'=target.metadata->'quoteSnapshot'
     OR pg_has_role(COALESCE(NULLIF(current_setting('role'),'none'),session_user::text)::name,current_user,'USAGE'))
   AND r.request_fingerprint=md5((r.response_payload#>'{orderDraft,quoteSnapshot}')::text || '|'
    || (target.metadata->'orderDraftSnapshot')::text || '|' || coalesce(target.client_id::text,''))
 ) THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023'; END IF;
 IF target.catalog_acceptance IS NULL THEN RETURN; END IF;
 IF target.renewal_operation_id IS NOT NULL THEN
  IF NOT EXISTS(SELECT 1 FROM public.subscription_renewal_operations op WHERE op.id=target.renewal_operation_id
   AND op.catalog_acceptance=target.catalog_acceptance AND op.catalog_acceptance_fingerprint=target.renewal_operation_fingerprint)
   THEN RAISE EXCEPTION 'catalog_acceptance_snapshot_mismatch' USING ERRCODE='22023',
   HINT='Use the stored renewal operation, its original acceptance and its frozen snapshot.'; END IF;
 ELSIF target.catalog_receipt_key IS NULL OR NOT EXISTS(
   SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=p_order_id AND r.idempotency_key=target.catalog_receipt_key
  ) THEN RAISE EXCEPTION 'catalog_acceptance_receipt_mismatch' USING ERRCODE='22023',
   HINT='Supply the persisted draft receipt for this order and retry with its original key.';
 END IF;
 basket:=public.catalog_order_evidence_v2(p_order_id,target.metadata,target.catalog_acceptance,target.renewal_operation_id IS NULL);
 IF basket IS NULL OR (target.catalog_basket IS NOT NULL AND target.catalog_basket IS DISTINCT FROM basket)
  OR (target.catalog_basket IS NULL AND NOT EXISTS(SELECT 1 FROM public.commerce_order_items WHERE order_id=p_order_id)) THEN
  RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023',
   HINT='Reconcile the accepted SKU revisions and quantities with the authoritative basket before retrying.'; END IF;
 IF target.catalog_acceptance ? 'admission' AND (
  EXISTS (
   WITH expected AS (
    SELECT (line->>'sourceOrdinal')::integer coordinate,(line->>'skuId')::uuid sku_id,(line->>'quantity')::integer quantity
    FROM jsonb_array_elements(target.catalog_acceptance#>'{admission,lineBindings}') line
   ), actual AS (
    SELECT coalesce(source_line_ordinal,line_ordinal) coordinate,sku_id,sum(quantity) quantity
    FROM public.commerce_order_items WHERE order_id=p_order_id GROUP BY 1,2
   )
   SELECT 1 FROM expected FULL JOIN actual USING (coordinate,sku_id) WHERE expected.quantity IS DISTINCT FROM actual.quantity
  )
  OR EXISTS (SELECT 1 FROM jsonb_array_elements(target.metadata#>'{orderDraftSnapshot,lines}') WITH ORDINALITY AS draft(line,coordinate)
   LEFT JOIN LATERAL (SELECT target.catalog_acceptance#>ARRAY['admission','lineBindings',(draft.coordinate-1)::text] AS binding) bound ON true
   WHERE (draft.line->'sku',draft.line->'quantity') IS DISTINCT FROM (bound.binding->'skuCode',bound.binding->'quantity'))
 ) THEN RAISE EXCEPTION 'catalog_acceptance_line_mismatch' USING ERRCODE='22023'; END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_prepare_expired_checkout_recovery(
  p_idempotency_key text,p_source_order_id uuid,p_replacement_order_id uuid,p_recovery_window_ms bigint,p_now timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE source public.commerce_orders%ROWTYPE; replacement public.commerce_orders%ROWTYPE;
 activation public.subscription_activations%ROWTYPE; intent public.commerce_settlement_intents%ROWTYPE;
 attempt public.payment_simulator_attempts%ROWTYPE; root_id uuid; q jsonb; fingerprint jsonb; first_fingerprint jsonb;
BEGIN
 IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key))<8 OR p_source_order_id IS NULL
  OR p_replacement_order_id IS NULL OR p_source_order_id=p_replacement_order_id
  OR p_recovery_window_ms IS NULL OR p_recovery_window_ms<=0 OR p_now IS NULL OR NOT isfinite(p_now) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_invalid_input' USING ERRCODE='22023'; END IF;
 SELECT * INTO source FROM public.commerce_orders WHERE id=p_source_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_expired_recovery_source_not_found' USING ERRCODE='22023'; END IF;
 SELECT * INTO replacement FROM public.commerce_orders WHERE id=p_replacement_order_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'commerce_expired_recovery_replacement_not_found' USING ERRCODE='22023'; END IF;
 -- Linked replay precedes fresh admission, even after compensation or payment.
 IF replacement.recreated_from_order_id=source.id THEN
  IF source.client_id IS NULL OR replacement.client_id IS DISTINCT FROM source.client_id
   OR replacement.metadata->>'recoveryIdempotencyKey' IS DISTINCT FROM p_idempotency_key
   OR NOT EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r
     WHERE r.order_id=replacement.id AND r.idempotency_key=p_idempotency_key) THEN
   RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
  RETURN jsonb_build_object('contractVersion','commerce.v0','replacementOrderId',replacement.id,'replayed',true); END IF;
 -- A linked replacement is permanent, even while its draft remains unstarted.
 IF replacement.recovery_root_order_id IS NOT NULL OR replacement.recreated_from_order_id IS NOT NULL THEN
  RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM public.commerce_orders WHERE recreated_from_order_id=source.id AND id<>replacement.id) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_already_recreated' USING ERRCODE='23505'; END IF;
 IF source.subscription_cycle_id IS NOT NULL OR replacement.subscription_cycle_id IS NOT NULL THEN
  RAISE EXCEPTION 'commerce_expired_recovery_renewal_unsupported' USING ERRCODE='22023'; END IF;
 IF replacement.status<>'pending_payment' OR replacement.client_id IS DISTINCT FROM source.client_id
  OR source.client_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r
    WHERE r.order_id=replacement.id AND r.idempotency_key=p_idempotency_key AND r.invalidated_at IS NULL)
  OR jsonb_typeof(replacement.metadata->'quoteSnapshot') IS DISTINCT FROM 'object'
  OR jsonb_typeof(replacement.metadata->'orderDraftSnapshot') IS DISTINCT FROM 'object'
  OR EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE order_id=replacement.id)
  OR EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=replacement.id)
  OR EXISTS(SELECT 1 FROM public.subscription_activations WHERE order_id=replacement.id) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_replacement_invalid' USING ERRCODE='22023'; END IF;
 -- An authenticated source's retained acceptance stays protected by its owner origin.
 IF source.catalog_acceptance IS NOT NULL THEN
  RAISE EXCEPTION 'catalog_admission_quote_authority_required' USING ERRCODE='55000',
    HINT='Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.'; END IF;
 -- The order locks serialize the binding's foreign key. Read in a fresh snapshot after waiting.
 IF current_setting('transaction_isolation') <> 'read committed' OR EXISTS (
   SELECT FROM public.commerce_destination_v2_order_bindings WHERE order_id IN (source.id,replacement.id)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 -- Take blocking aggregate locks before deciding the current recovery deadline.
 SELECT * INTO activation FROM public.subscription_activations WHERE order_id=source.id FOR UPDATE;
 PERFORM id FROM public.commerce_settlement_intents WHERE order_id=source.id ORDER BY id FOR UPDATE;
 PERFORM a.id FROM public.payment_simulator_attempts a JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id
  WHERE i.order_id=source.id ORDER BY a.id FOR UPDATE OF a;
 PERFORM e.id FROM public.payment_simulator_observations e JOIN public.payment_simulator_attempts a ON a.id=e.attempt_id
  JOIN public.commerce_settlement_intents i ON i.id=a.settlement_intent_id WHERE i.order_id=source.id ORDER BY e.id FOR UPDATE OF e;
 PERFORM e.id FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i ON i.id=e.settlement_intent_id
  WHERE i.order_id=source.id ORDER BY e.id FOR UPDATE OF e;
 IF source.created_at+make_interval(secs=>p_recovery_window_ms::pg_catalog.float8/1000)<GREATEST(p_now,clock_timestamp()) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_window_elapsed' USING ERRCODE='22023'; END IF;
 IF NOT COALESCE(((source.status='expired' AND source.metadata->>'paymentStatus'='expired'
    AND source.metadata->>'source'='checkout_reservation_expiry' AND activation.id IS NULL
    AND COALESCE(source.metadata#>>'{orderDraftSnapshot,context,mode}',source.metadata#>>'{quoteSnapshot,quote,context,mode}','one_time')<>'subscription')
  OR (source.status='cancelled' AND source.metadata->>'subscriptionActivation'='abandoned'
    AND source.metadata->>'source'='initial_checkout_sweep' AND source.metadata->>'paymentStatus'='cancelled'
    AND activation.state='compensated' AND activation.client_id=source.client_id)),false)
  OR source.metadata ? 'manualOrderCancellation' THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 IF jsonb_typeof(source.metadata->'quoteSnapshot') IS DISTINCT FROM 'object'
  OR NOT EXISTS(SELECT 1 FROM public.commerce_destination_bindings b JOIN public.commerce_destinations d ON d.id=b.destination_id
   WHERE b.order_id=source.id AND d.client_id=source.client_id)
  OR EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations WHERE purchase_order_id=source.id AND status IN ('held','committed')) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_source_not_eligible' USING ERRCODE='22023'; END IF;
 SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=source.id;
 IF intent.id IS NOT NULL AND intent.channel_key<>'sandbox' AND NOT EXISTS(SELECT 1 FROM public.payment_provider_states WHERE id=intent.id) THEN
  RAISE EXCEPTION 'native_prepared_attempt_store_unsupported' USING ERRCODE='22023'; END IF;
 IF intent.id IS NOT NULL AND intent.channel_key<>'sandbox' AND NOT EXISTS(
  SELECT 1 FROM public.payment_provider_states s JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id
  JOIN public.payment_provider_attempt_evidence e ON e.payment_attempt_id=a.id AND e.settlement_intent_id=s.id
  WHERE s.id=intent.id AND a.settlement_intent_id=s.id AND a.status IN ('failed','expired') AND e.signature_verified IS TRUE
   AND e.provider=a.provider AND e.provider_payment_id=a.provider_attempt_id AND e.event_type='payment.failed'
   AND (e.amount_minor IS NULL OR e.amount_minor=0 OR e.amount_minor=intent.amount_minor)
   AND (e.currency IS NULL OR e.currency=intent.currency_code)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_payment_unavailable' USING ERRCODE='22023'; END IF;
 IF EXISTS(SELECT 1 FROM public.payment_provider_attempts pa JOIN public.payment_provider_attempt_evidence pe
   ON pe.payment_attempt_id=pa.id AND pe.settlement_intent_id=pa.settlement_intent_id
   WHERE pa.settlement_intent_id=intent.id AND pe.provider=pa.provider AND pe.provider_payment_id=pa.provider_attempt_id
    AND pe.signature_verified IS TRUE AND pe.event_type='payment.succeeded')
  OR intent.status='settled' OR EXISTS(SELECT 1 FROM public.payment_truth_events e JOIN public.commerce_settlement_intents i
   ON i.id=e.settlement_intent_id WHERE i.order_id=source.id AND e.outcome='captured')
  OR EXISTS(SELECT 1 FROM public.payment_simulator_attempts a WHERE a.settlement_intent_id=intent.id AND a.state='captured') THEN
  RAISE EXCEPTION 'commerce_expired_recovery_money_moved' USING ERRCODE='23505'; END IF;
 SELECT * INTO attempt FROM public.payment_simulator_attempts WHERE settlement_intent_id=intent.id AND is_active;
 IF intent.id IS NULL OR (intent.channel_key='sandbox' AND (attempt.id IS NULL OR attempt.state NOT IN ('refused','expired')
  OR attempt.last_observation_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.payment_simulator_observations e
    WHERE e.id=attempt.last_observation_id AND e.attempt_id=attempt.id AND e.outcome=attempt.state)))
  OR intent.amount_minor IS DISTINCT FROM source.total_amount_minor OR intent.currency_code IS DISTINCT FROM source.currency_code
  OR EXISTS(SELECT 1 FROM public.payment_truth_events WHERE settlement_intent_id=intent.id AND outcome='indeterminate' AND state='open' AND review_required_at IS NULL) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_payment_unavailable' USING ERRCODE='22023'; END IF;
 IF (source.currency_code,source.total_amount_minor,source.tax_minor) IS DISTINCT FROM (replacement.currency_code,replacement.total_amount_minor,replacement.tax_minor)
  OR EXISTS((SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=source.id
      EXCEPT SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=replacement.id)
    UNION ALL (SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=replacement.id
      EXCEPT SELECT sku_id,quantity,unit_amount_minor,line_amount_minor FROM public.commerce_order_items WHERE order_id=source.id)) THEN
  RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
 -- Compare the existing commercial fields, excluding transient quote identity.
 FOR q IN SELECT value FROM jsonb_array_elements(jsonb_build_array(
   source.metadata#>'{quoteSnapshot,quote}',replacement.metadata#>'{quoteSnapshot,quote}')) LOOP
  IF jsonb_typeof(q) IS DISTINCT FROM 'object' OR jsonb_typeof(q->'lines') IS DISTINCT FROM 'array' THEN
   RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
  fingerprint:=jsonb_build_object('currency',q->'currency','lines',(
    SELECT jsonb_agg(jsonb_build_object('sku',line->'sku','productSlug',line->'productSlug','quantity',line->'quantity',
     'unitPriceGross',line->'unitPriceGross','lineSubtotalGross',line->'lineSubtotalGross','tax',line->'tax') ORDER BY ordinal)
     FROM jsonb_array_elements(q->'lines') WITH ORDINALITY AS l(line,ordinal)),
   'discounts',q->'discounts','subtotalGross',q->'subtotalGross','discountTotalGross',q->'discountTotalGross',
   'shippingGross',q->'shippingGross','shippingDiscountGross',q->'shippingDiscountGross',
   'shippingTerms',CASE WHEN q#>'{context,shippingTerms}' IS NULL THEN NULL ELSE jsonb_build_object(
     'version',q#>'{context,shippingTerms,version}','currency',q#>'{context,shippingTerms,currency}',
     'flatMinor',q#>'{context,shippingTerms,flatMinor}','freeThresholdMinor',q#>'{context,shippingTerms,freeThresholdMinor}') END,
   'totalGross',q->'totalGross','netTotal',q->'netTotal','taxTotal',q->'taxTotal',
   'mode',q#>'{context,mode}','cadenceDays',q#>'{context,cadenceDays}','sizeConstraint',q#>'{context,sizeConstraint}');
  IF first_fingerprint IS NULL THEN first_fingerprint:=fingerprint;
  ELSIF first_fingerprint IS DISTINCT FROM fingerprint THEN
   RAISE EXCEPTION 'commerce_expired_recovery_order_changed' USING ERRCODE='23505'; END IF;
 END LOOP;
 -- This is a fresh declaration: the locked replacement has no activation and
 -- its client and key were checked above. Stay on the fixed owner search path.
 IF activation.id IS NOT NULL THEN
  INSERT INTO public.subscription_activations(order_id,client_id,cadence_days,state,declare_idempotency_key,declared_at)
   VALUES(replacement.id,replacement.client_id,activation.cadence_days,'provisional',p_idempotency_key||':declare',p_now);
 END IF;
 root_id:=COALESCE(source.recovery_root_order_id,source.id);
 UPDATE public.commerce_orders SET recovery_root_order_id=root_id,recreated_from_order_id=source.id,
  metadata=metadata||jsonb_build_object('recreatedFromOrderId',source.id,'recoveryRootOrderId',root_id,
   'recoveryReason','expired_checkout_recreate','recoveryIdempotencyKey',p_idempotency_key,
   'runtimeFinalize',COALESCE(source.metadata->'runtimeFinalize','{}'::pg_catalog.jsonb))||
   CASE WHEN jsonb_typeof(source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')='object'
    AND source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}'<>'{}'::jsonb
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')
    WHEN source.metadata ? 'invoiceBuyerSnapshot'
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata->'invoiceBuyerSnapshot')
    WHEN jsonb_typeof(source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')='object'
    THEN jsonb_build_object('invoiceBuyerSnapshot',source.metadata#>'{runtimeFinalize,invoiceBuyerSnapshot}')
    ELSE '{}'::pg_catalog.jsonb END,
  updated_at=p_now WHERE id=replacement.id;
 RETURN jsonb_build_object('contractVersion','commerce.v0','replacementOrderId',replacement.id,'replayed',false);
END;
$$;

CREATE FUNCTION public.tax_transaction_record_pending(
  p_order_id uuid,
  p_tax_calculation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_row public.tax_transactions%ROWTYPE;
  v_inserted boolean := false;
BEGIN
  IF p_order_id IS NULL THEN
    RAISE EXCEPTION 'tax_transaction_invalid_input' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.commerce_orders WHERE id = p_order_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tax_transaction_order_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_tax_calculation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.tax_calculations WHERE calculation_id = p_tax_calculation_id) THEN
    RAISE EXCEPTION 'tax_transaction_calculation_not_found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tax_transactions (order_id, tax_calculation_id, status)
  VALUES (p_order_id, p_tax_calculation_id, 'pending')
  ON CONFLICT (order_id) DO NOTHING
  RETURNING * INTO v_row;

  IF FOUND THEN
    v_inserted := true;
  ELSE
    SELECT * INTO v_row FROM public.tax_transactions WHERE order_id = p_order_id FOR UPDATE;
    IF p_tax_calculation_id IS NOT NULL
      AND v_row.tax_calculation_id IS NOT NULL
      AND v_row.tax_calculation_id <> p_tax_calculation_id THEN
      RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE = '23505';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'orderId', v_row.order_id,
    'taxCalculationId', v_row.tax_calculation_id,
    'status', v_row.status,
    'providerTransactionRef', v_row.provider_transaction_ref,
    'providerReversalRef', v_row.provider_reversal_ref,
    'committedAt', v_row.committed_at,
    'reversedAt', v_row.reversed_at,
    'replayed', NOT v_inserted
  );
END;
$$;

CREATE FUNCTION public.tax_transaction_commit(
  p_order_id uuid,
  p_provider_transaction_ref text,
  p_committed_at timestamptz DEFAULT now(),
  p_tax_calculation_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ref text := btrim(COALESCE(p_provider_transaction_ref, ''));
  v_at timestamptz := COALESCE(p_committed_at, now());
  v_row public.tax_transactions%ROWTYPE;
BEGIN
  IF p_order_id IS NULL OR length(v_ref) NOT BETWEEN 1 AND 255 OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'tax_transaction_invalid_input' USING ERRCODE = '22023';
  END IF;
  PERFORM 1 FROM public.commerce_orders WHERE id = p_order_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tax_transaction_order_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_tax_calculation_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.tax_calculations WHERE calculation_id = p_tax_calculation_id) THEN
    RAISE EXCEPTION 'tax_transaction_calculation_not_found' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.tax_transactions (order_id, tax_calculation_id, status)
  VALUES (p_order_id, p_tax_calculation_id, 'pending')
  ON CONFLICT (order_id) DO NOTHING;

  SELECT * INTO v_row FROM public.tax_transactions WHERE order_id = p_order_id FOR UPDATE;
  IF v_row.status = 'committed' THEN
    IF v_row.provider_transaction_ref = v_ref
      AND (p_tax_calculation_id IS NULL OR v_row.tax_calculation_id IS NOT DISTINCT FROM p_tax_calculation_id) THEN
      RETURN jsonb_build_object(
        'id', v_row.id,
        'orderId', v_row.order_id,
        'taxCalculationId', v_row.tax_calculation_id,
        'status', v_row.status,
        'providerTransactionRef', v_row.provider_transaction_ref,
        'providerReversalRef', v_row.provider_reversal_ref,
        'committedAt', v_row.committed_at,
        'reversedAt', v_row.reversed_at,
        'replayed', true
      );
    END IF;
    RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE = '23505';
  END IF;
  IF v_row.status = 'reversed' THEN
    RAISE EXCEPTION 'tax_transaction_invalid_transition' USING ERRCODE = '22023';
  END IF;
  IF p_tax_calculation_id IS NOT NULL
    AND v_row.tax_calculation_id IS NOT NULL
    AND v_row.tax_calculation_id <> p_tax_calculation_id THEN
    RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE = '23505';
  END IF;

  UPDATE public.tax_transactions
     SET status = 'committed',
         provider_transaction_ref = v_ref,
         tax_calculation_id = COALESCE(tax_calculation_id, p_tax_calculation_id),
         committed_at = v_at,
         updated_at = v_at
   WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'orderId', v_row.order_id,
    'taxCalculationId', v_row.tax_calculation_id,
    'status', v_row.status,
    'providerTransactionRef', v_row.provider_transaction_ref,
    'providerReversalRef', v_row.provider_reversal_ref,
    'committedAt', v_row.committed_at,
    'reversedAt', v_row.reversed_at,
    'replayed', false
  );
END;
$$;

CREATE FUNCTION public.tax_transaction_reverse(
  p_order_id uuid,
  p_provider_reversal_ref text,
  p_reversed_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_ref text := btrim(COALESCE(p_provider_reversal_ref, ''));
  v_at timestamptz := COALESCE(p_reversed_at, now());
  v_row public.tax_transactions%ROWTYPE;
BEGIN
  IF p_order_id IS NULL OR length(v_ref) NOT BETWEEN 1 AND 255 OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'tax_transaction_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_row FROM public.tax_transactions WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'tax_transaction_not_found' USING ERRCODE = '22023';
  END IF;
  IF v_row.status = 'reversed' THEN
    IF v_row.provider_reversal_ref = v_ref THEN
      RETURN jsonb_build_object(
        'id', v_row.id,
        'orderId', v_row.order_id,
        'taxCalculationId', v_row.tax_calculation_id,
        'status', v_row.status,
        'providerTransactionRef', v_row.provider_transaction_ref,
        'providerReversalRef', v_row.provider_reversal_ref,
        'committedAt', v_row.committed_at,
        'reversedAt', v_row.reversed_at,
        'replayed', true
      );
    END IF;
    RAISE EXCEPTION 'tax_transaction_conflict' USING ERRCODE = '23505';
  END IF;
  IF v_row.status <> 'committed' THEN
    RAISE EXCEPTION 'tax_transaction_invalid_transition' USING ERRCODE = '22023';
  END IF;

  UPDATE public.tax_transactions
     SET status = 'reversed',
         provider_reversal_ref = v_ref,
         reversed_at = v_at,
         updated_at = v_at
   WHERE id = v_row.id
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'orderId', v_row.order_id,
    'taxCalculationId', v_row.tax_calculation_id,
    'status', v_row.status,
    'providerTransactionRef', v_row.provider_transaction_ref,
    'providerReversalRef', v_row.provider_reversal_ref,
    'committedAt', v_row.committed_at,
    'reversedAt', v_row.reversed_at,
    'replayed', false
  );
END;
$$;

CREATE FUNCTION public.tax_transaction_read(p_order_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'id', t.id,
    'orderId', t.order_id,
    'taxCalculationId', t.tax_calculation_id,
    'status', t.status,
    'providerTransactionRef', t.provider_transaction_ref,
    'providerReversalRef', t.provider_reversal_ref,
    'committedAt', t.committed_at,
    'reversedAt', t.reversed_at,
    'createdAt', t.created_at,
    'updatedAt', t.updated_at
  )
  FROM public.tax_transactions t
  WHERE t.order_id = p_order_id;
$$;

CREATE FUNCTION public.subscription_terms_acceptance_record(
  p_client_id uuid,
  p_order_id uuid,
  p_subscription_id uuid,
  p_disclosure_version text,
  p_rendered_disclosure text,
  p_pricing_mode text,
  p_accepted_at timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_version text := btrim(COALESCE(p_disclosure_version, ''));
  v_at timestamptz := COALESCE(p_accepted_at, now());
  v_row public.subscription_terms_acceptances%ROWTYPE;
BEGIN
  IF p_client_id IS NULL
    OR (p_order_id IS NULL AND p_subscription_id IS NULL)
    OR length(v_version) NOT BETWEEN 1 AND 128
    OR p_rendered_disclosure IS NULL
    OR octet_length(p_rendered_disclosure) NOT BETWEEN 1 AND 65536
    OR p_pricing_mode IS NULL
    OR p_pricing_mode NOT IN ('net_fixed', 'gross_fixed')
    OR NOT isfinite(v_at) THEN
    RAISE EXCEPTION 'subscription_terms_acceptance_invalid_input' USING ERRCODE = '22023';
  END IF;

  PERFORM 1 FROM public.clients WHERE id = p_client_id FOR KEY SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_terms_acceptance_client_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_order_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.commerce_orders WHERE id = p_order_id AND client_id = p_client_id) THEN
    RAISE EXCEPTION 'subscription_terms_acceptance_order_not_found' USING ERRCODE = '22023';
  END IF;
  IF p_subscription_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM public.subscriptions WHERE id = p_subscription_id AND client_id = p_client_id) THEN
    RAISE EXCEPTION 'subscription_terms_acceptance_subscription_not_found' USING ERRCODE = '22023';
  END IF;

  IF p_order_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('subscription_terms_acceptance:' || p_order_id::text, 0));
    SELECT * INTO v_row FROM public.subscription_terms_acceptances WHERE order_id = p_order_id;
    IF FOUND THEN
      IF v_row.client_id = p_client_id
        AND v_row.subscription_id IS NOT DISTINCT FROM p_subscription_id
        AND v_row.disclosure_version = v_version
        AND v_row.rendered_disclosure = p_rendered_disclosure
        AND v_row.pricing_mode = p_pricing_mode THEN
        RETURN jsonb_build_object(
          'id', v_row.id,
          'clientId', v_row.client_id,
          'orderId', v_row.order_id,
          'subscriptionId', v_row.subscription_id,
          'disclosureVersion', v_row.disclosure_version,
          'renderedDisclosure', v_row.rendered_disclosure,
          'pricingMode', v_row.pricing_mode,
          'acceptedAt', v_row.accepted_at,
          'createdAt', v_row.created_at,
          'replayed', true
        );
      END IF;
      RAISE EXCEPTION 'subscription_terms_acceptance_conflict' USING ERRCODE = '23505';
    END IF;
  END IF;

  INSERT INTO public.subscription_terms_acceptances (
    client_id, subscription_id, order_id, disclosure_version,
    rendered_disclosure, pricing_mode, accepted_at
  ) VALUES (
    p_client_id, p_subscription_id, p_order_id, v_version,
    p_rendered_disclosure, p_pricing_mode, v_at
  ) RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'id', v_row.id,
    'clientId', v_row.client_id,
    'orderId', v_row.order_id,
    'subscriptionId', v_row.subscription_id,
    'disclosureVersion', v_row.disclosure_version,
    'renderedDisclosure', v_row.rendered_disclosure,
    'pricingMode', v_row.pricing_mode,
    'acceptedAt', v_row.accepted_at,
    'createdAt', v_row.created_at,
    'replayed', false
  );
END;
$$;

CREATE FUNCTION public.subscription_terms_acceptance_list(
  p_client_id uuid,
  p_order_id uuid DEFAULT NULL,
  p_subscription_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'id', a.id,
        'clientId', a.client_id,
        'orderId', a.order_id,
        'subscriptionId', a.subscription_id,
        'disclosureVersion', a.disclosure_version,
        'renderedDisclosure', a.rendered_disclosure,
        'pricingMode', a.pricing_mode,
        'acceptedAt', a.accepted_at,
        'createdAt', a.created_at
      )
      ORDER BY a.accepted_at DESC, a.id DESC
    ),
    '[]'::jsonb
  )
  FROM public.subscription_terms_acceptances a
  WHERE a.client_id = p_client_id
    AND (p_order_id IS NULL OR a.order_id = p_order_id)
    AND (p_subscription_id IS NULL OR a.subscription_id = p_subscription_id);
$$;

REVOKE ALL ON FUNCTION public.tax_transaction_record_pending(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tax_transaction_commit(uuid,text,timestamptz,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tax_transaction_reverse(uuid,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tax_transaction_read(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.subscription_terms_acceptance_record(uuid,uuid,uuid,text,text,text,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.subscription_terms_acceptance_list(uuid,uuid,uuid) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_transaction_record_pending(uuid,uuid), public.tax_transaction_commit(uuid,text,timestamptz,uuid), public.tax_transaction_reverse(uuid,text,timestamptz), public.tax_transaction_read(uuid), public.subscription_terms_acceptance_record(uuid,uuid,uuid,text,text,text,timestamptz), public.subscription_terms_acceptance_list(uuid,uuid,uuid) FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_transaction_record_pending(uuid,uuid), public.tax_transaction_commit(uuid,text,timestamptz,uuid), public.tax_transaction_reverse(uuid,text,timestamptz), public.tax_transaction_read(uuid), public.subscription_terms_acceptance_record(uuid,uuid,uuid,text,text,text,timestamptz), public.subscription_terms_acceptance_list(uuid,uuid,uuid) FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.tax_transaction_record_pending(uuid,uuid), public.tax_transaction_commit(uuid,text,timestamptz,uuid), public.tax_transaction_reverse(uuid,text,timestamptz), public.tax_transaction_read(uuid), public.subscription_terms_acceptance_record(uuid,uuid,uuid,text,text,text,timestamptz), public.subscription_terms_acceptance_list(uuid,uuid,uuid) TO service_role;';
END IF; END; $$;
