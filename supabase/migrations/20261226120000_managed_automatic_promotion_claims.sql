-- Reserve managed automatic promotion capacity before payment and fold
-- active reservations plus canonical customer aliases into redemption counts.

CREATE TABLE IF NOT EXISTS public.commerce_promotion_claims (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  promotion_id uuid NOT NULL REFERENCES public.promotions(id) ON DELETE RESTRICT,
  family_promotion_id uuid NOT NULL REFERENCES public.promotions(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES public.commerce_orders(id) ON DELETE RESTRICT,
  client_id uuid REFERENCES public.clients(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'reserved',
  amount_off_minor integer NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  redeemed_at timestamptz,
  released_at timestamptz,
  release_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT commerce_promotion_claims_unique_promo_order UNIQUE (promotion_id, order_id),
  CONSTRAINT commerce_promotion_claims_status_check CHECK (status IN ('reserved', 'redeemed', 'released')),
  CONSTRAINT commerce_promotion_claims_amount_check CHECK (amount_off_minor > 0),
  CONSTRAINT commerce_promotion_claims_expiry_check CHECK (expires_at > reserved_at),
  CONSTRAINT commerce_promotion_claims_redeemed_check CHECK ((status = 'redeemed') = (redeemed_at IS NOT NULL)),
  CONSTRAINT commerce_promotion_claims_released_check CHECK ((status = 'released') = (released_at IS NOT NULL)),
  CONSTRAINT commerce_promotion_claims_terminal_excl CHECK (NOT (redeemed_at IS NOT NULL AND released_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_commerce_promotion_claims_capacity
  ON public.commerce_promotion_claims (family_promotion_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_commerce_promotion_claims_customer
  ON public.commerce_promotion_claims (family_promotion_id, client_id, status)
  WHERE client_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_commerce_promotion_claims_order
  ON public.commerce_promotion_claims (order_id);

CREATE INDEX IF NOT EXISTS idx_commerce_promotion_claims_sweep
  ON public.commerce_promotion_claims (status, expires_at, reserved_at, id)
  WHERE status = 'reserved';

ALTER TABLE public.commerce_promotion_claims ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.commerce_promotion_claims FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.commerce_promotion_claims TO service_role;

DROP POLICY IF EXISTS admin_all_commerce_promotion_claims ON public.commerce_promotion_claims;
CREATE POLICY admin_all_commerce_promotion_claims
  ON public.commerce_promotion_claims
  FOR ALL
  TO authenticated
  USING (public.is_human_admin_user())
  WITH CHECK (public.is_human_admin_user());

INSERT INTO public.client_absorption_policy (table_name, disposition)
VALUES ('commerce_promotion_claims', 'block')
ON CONFLICT (table_name) DO UPDATE SET disposition = EXCLUDED.disposition;

CREATE OR REPLACE FUNCTION private.commerce_automatic_promotion_claim_checked(
  p_promotion_id uuid,
  p_order_id uuid,
  p_amount_off_minor integer,
  p_expires_at timestamptz DEFAULT (now() + interval '24 hours')
) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_order public.commerce_orders%ROWTYPE;
  v_promo public.promotions%ROWTYPE;
  v_family public.promotions%ROWTYPE;
  v_claim public.commerce_promotion_claims%ROWTYPE;
  v_family_id uuid;
  v_client_id uuid;
  v_canonical_email text;
  v_global_limit integer;
  v_customer_limit integer;
  v_global_used bigint;
  v_customer_used bigint;
BEGIN
  IF p_promotion_id IS NULL OR p_order_id IS NULL
     OR p_amount_off_minor IS NULL OR p_amount_off_minor <= 0
     OR p_expires_at IS NULL THEN
    RAISE EXCEPTION 'commerce_promotion_claim_invalid_input' USING ERRCODE = '22023';
  END IF;

  SELECT orders.* INTO v_order
    FROM public.commerce_orders orders
   WHERE orders.id = p_order_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_promotion_order_not_found' USING ERRCODE = 'P0002';
  END IF;
  v_client_id := v_order.client_id;

  IF v_client_id IS NOT NULL THEN
    SELECT CASE WHEN pg_catalog.strpos(ce, '@') > 1 THEN ce ELSE NULL::text END
      INTO v_canonical_email
      FROM (SELECT public.commerce_canonical_customer_email(c.email) AS ce
              FROM public.clients c WHERE c.id = v_client_id) q;
  END IF;

  SELECT COALESCE(p.v2_mirror_of, p.id)
    INTO v_family_id
    FROM public.promotions p
   WHERE p.id = p_promotion_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'commerce_promotion_not_active' USING ERRCODE = '40001';
  END IF;

  SELECT p.* INTO v_family FROM public.promotions p WHERE p.id = v_family_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_promotion_not_active' USING ERRCODE = '40001'; END IF;
  IF p_promotion_id <> v_family_id THEN
    SELECT p.* INTO v_promo FROM public.promotions p WHERE p.id = p_promotion_id FOR UPDATE;
  ELSE
    v_promo := v_family;
  END IF;
  IF v_promo.trigger_type <> 'automatic' OR v_family.trigger_type <> 'automatic' THEN
    RAISE EXCEPTION 'commerce_promotion_not_automatic' USING ERRCODE = '22023';
  END IF;
  IF v_client_id IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended('auto-promo-claim:' || v_family_id::text || ':' || COALESCE(v_canonical_email, v_client_id::text), 0)
    );
  END IF;
  SELECT c.* INTO v_claim FROM public.commerce_promotion_claims c
   WHERE c.promotion_id = p_promotion_id AND c.order_id = p_order_id FOR UPDATE;
  IF FOUND AND v_claim.client_id IS DISTINCT FROM v_client_id THEN
    RAISE EXCEPTION 'commerce_promotion_claim_owner_conflict' USING ERRCODE = '23505';
  END IF;
  IF FOUND AND v_claim.status = 'redeemed' THEN
    RETURN jsonb_build_object('claimId', v_claim.id, 'status', v_claim.status, 'idempotent', true);
  END IF;
  IF v_order.status IN ('paid', 'cancelled', 'failed', 'expired', 'refunded', 'fulfillment_pending', 'fulfilled') THEN
    RAISE EXCEPTION 'commerce_promotion_order_not_claimable' USING ERRCODE = '40001';
  END IF;
  IF FOUND AND v_claim.status = 'reserved' THEN
    RETURN jsonb_build_object('claimId', v_claim.id, 'status', v_claim.status, 'idempotent', true);
  END IF;
  IF v_promo.status <> 'active' OR v_family.status <> 'active'
     OR v_promo.valid_from > now() OR (v_promo.valid_to IS NOT NULL AND v_promo.valid_to <= now())
     OR v_family.valid_from > now() OR (v_family.valid_to IS NOT NULL AND v_family.valid_to <= now()) THEN
    RAISE EXCEPTION 'commerce_promotion_not_active' USING ERRCODE = '40001';
  END IF;
  v_global_limit := CASE
    WHEN v_promo.redemption_limit_global IS NOT NULL AND v_family.redemption_limit_global IS NOT NULL
      THEN LEAST(v_promo.redemption_limit_global, v_family.redemption_limit_global)
    ELSE COALESCE(v_promo.redemption_limit_global, v_family.redemption_limit_global)
  END;
  v_customer_limit := CASE
    WHEN v_promo.redemption_limit_per_customer IS NOT NULL AND v_family.redemption_limit_per_customer IS NOT NULL
      THEN LEAST(v_promo.redemption_limit_per_customer, v_family.redemption_limit_per_customer)
    ELSE COALESCE(v_promo.redemption_limit_per_customer, v_family.redemption_limit_per_customer)
  END;
  IF v_customer_limit IS NOT NULL AND v_client_id IS NULL THEN
    RAISE EXCEPTION 'commerce_promotion_client_required' USING ERRCODE = '22023';
  END IF;
  SELECT count(*) INTO v_global_used FROM (
    SELECT claims.order_id FROM public.commerce_promotion_claims claims
     WHERE claims.family_promotion_id = v_family_id AND claims.status IN ('reserved', 'redeemed')
    UNION
    SELECT r.order_id FROM public.promotion_redemptions r
      JOIN public.promotions pr ON pr.id = r.promotion_id
     WHERE COALESCE(pr.v2_mirror_of, r.promotion_id) = v_family_id
       AND NOT EXISTS (SELECT 1 FROM public.commerce_promotion_claims existing
                        WHERE existing.family_promotion_id = v_family_id AND existing.order_id = r.order_id)
  ) used_orders;
  IF v_global_limit IS NOT NULL AND v_global_used >= v_global_limit THEN
    RAISE EXCEPTION 'commerce_promotion_global_limit_reached' USING ERRCODE = '40001';
  END IF;
  IF v_customer_limit IS NOT NULL THEN
    SELECT count(*) INTO v_customer_used FROM (
      SELECT claims.order_id FROM public.commerce_promotion_claims claims
        LEFT JOIN public.clients c ON c.id = claims.client_id
       WHERE claims.family_promotion_id = v_family_id AND claims.status IN ('reserved', 'redeemed')
         AND (claims.client_id = v_client_id
              OR (v_canonical_email IS NOT NULL
                  AND pg_catalog.strpos(public.commerce_canonical_customer_email(c.email), '@') > 1
                  AND public.commerce_canonical_customer_email(c.email) = v_canonical_email))
      UNION
      SELECT r.order_id FROM public.promotion_redemptions r
        JOIN public.promotions pr ON pr.id = r.promotion_id
        LEFT JOIN public.clients c ON c.id = r.client_id
       WHERE COALESCE(pr.v2_mirror_of, r.promotion_id) = v_family_id
         AND (r.client_id = v_client_id
              OR (v_canonical_email IS NOT NULL
                  AND pg_catalog.strpos(public.commerce_canonical_customer_email(c.email), '@') > 1
                  AND public.commerce_canonical_customer_email(c.email) = v_canonical_email))
         AND NOT EXISTS (SELECT 1 FROM public.commerce_promotion_claims existing
                          WHERE existing.family_promotion_id = v_family_id AND existing.order_id = r.order_id)
    ) customer_used_orders;
    IF v_customer_used >= v_customer_limit THEN
      RAISE EXCEPTION 'commerce_promotion_customer_limit_reached' USING ERRCODE = '40001';
    END IF;
  END IF;
  IF v_claim.id IS NULL THEN
    INSERT INTO public.commerce_promotion_claims (promotion_id, family_promotion_id, order_id, client_id, status, amount_off_minor, expires_at)
    VALUES (p_promotion_id, v_family_id, p_order_id, v_client_id, 'reserved', p_amount_off_minor, p_expires_at)
    RETURNING * INTO v_claim;
  ELSE
    UPDATE public.commerce_promotion_claims
       SET status = 'reserved', family_promotion_id = v_family_id, amount_off_minor = p_amount_off_minor,
           reserved_at = now(), expires_at = p_expires_at, redeemed_at = NULL, released_at = NULL, release_reason = NULL, updated_at = now()
     WHERE id = v_claim.id RETURNING * INTO v_claim;
  END IF;
  RETURN jsonb_build_object('claimId', v_claim.id, 'status', 'reserved', 'idempotent', false);
END
$$;

REVOKE ALL ON FUNCTION private.commerce_automatic_promotion_claim_checked(uuid, uuid, integer, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.commerce_automatic_promotion_claim_checked(uuid, uuid, integer, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_claim_order_automatic_promotions() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_elem jsonb;
  v_promo record;
  v_raw_id text;
  v_raw_amount text;
  v_invalid_amount boolean := false;
BEGIN
  IF jsonb_typeof(NEW.metadata#>'{quoteSnapshot,quote,discounts}') IS DISTINCT FROM 'array' THEN
    RETURN NEW;
  END IF;

  FOR v_elem IN
    SELECT value
      FROM jsonb_array_elements(NEW.metadata#>'{quoteSnapshot,quote,discounts}')
     WHERE value->>'reasonCode' IS DISTINCT FROM 'promotion_code_v2'
  LOOP
    v_raw_id := btrim(coalesce(v_elem->>'promotionId', ''));
    IF v_raw_id <> '' THEN
      v_raw_amount := btrim(coalesce(v_elem->>'amountOffMinor', ''));
      IF NOT pg_catalog.pg_input_is_valid(v_raw_id, 'uuid')
         OR NOT pg_catalog.pg_input_is_valid(v_raw_amount, 'int4')
         OR v_raw_amount::integer <= 0 THEN
        v_invalid_amount := true;
      END IF;
    END IF;
  END LOOP;

  IF v_invalid_amount THEN
    RAISE EXCEPTION 'commerce_promotion_snapshot_invalid' USING ERRCODE = '22023';
  END IF;

  -- Pre-lock referenced promotions (roots before mirrors, matching policy/transition triggers).
  PERFORM 1 FROM public.promotions p WHERE p.id IN (
    SELECT DISTINCT ref_id FROM (
      SELECT p2.id AS ref_id FROM jsonb_array_elements(NEW.metadata#>'{quoteSnapshot,quote,discounts}') d
        JOIN public.promotions p2 ON p2.id = btrim(d.value->>'promotionId')::uuid
       WHERE d.value->>'reasonCode' IS DISTINCT FROM 'promotion_code_v2'
         AND btrim(coalesce(d.value->>'promotionId', '')) <> '' AND p2.trigger_type = 'automatic'
      UNION
      SELECT COALESCE(p2.v2_mirror_of, p2.id) AS ref_id
        FROM jsonb_array_elements(NEW.metadata#>'{quoteSnapshot,quote,discounts}') d
        JOIN public.promotions p2 ON p2.id = btrim(d.value->>'promotionId')::uuid
       WHERE d.value->>'reasonCode' IS DISTINCT FROM 'promotion_code_v2'
         AND btrim(coalesce(d.value->>'promotionId', '')) <> '' AND p2.trigger_type = 'automatic'
    ) locked_ids
  ) ORDER BY (p.v2_mirror_of IS NOT NULL), p.id FOR UPDATE;
  FOR v_promo IN
    SELECT p.id AS promotion_id, sum(btrim(d.value->>'amountOffMinor')::bigint) AS total_amount_off_minor
      FROM jsonb_array_elements(NEW.metadata#>'{quoteSnapshot,quote,discounts}') d
      JOIN public.promotions p ON p.id = btrim(d.value->>'promotionId')::uuid
     WHERE d.value->>'reasonCode' IS DISTINCT FROM 'promotion_code_v2'
       AND btrim(coalesce(d.value->>'promotionId', '')) <> '' AND p.trigger_type = 'automatic'
     GROUP BY p.id, p.v2_mirror_of ORDER BY (p.v2_mirror_of IS NOT NULL), p.id
  LOOP
    IF v_promo.total_amount_off_minor > 2147483647 THEN
      RAISE EXCEPTION 'commerce_promotion_snapshot_invalid' USING ERRCODE = '22023';
    END IF;
    PERFORM private.commerce_automatic_promotion_claim_checked(
      v_promo.promotion_id, NEW.id, v_promo.total_amount_off_minor::integer, now() + interval '24 hours');
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.commerce_claim_order_automatic_promotions() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.commerce_sync_order_automatic_promotion_claim_client() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  IF NEW.client_id IS DISTINCT FROM OLD.client_id THEN
    UPDATE public.commerce_promotion_claims
       SET client_id = NEW.client_id, updated_at = now()
     WHERE order_id = NEW.id AND client_id IS DISTINCT FROM NEW.client_id;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.commerce_sync_order_automatic_promotion_claim_client() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.commerce_transition_order_promotion_claims() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE v_code_id uuid; v_family_id uuid; v_paid_at timestamptz;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status NOT IN ('paid', 'cancelled', 'failed', 'expired') THEN
    RETURN NEW;
  END IF;
  FOR v_family_id IN
    SELECT DISTINCT claims.family_promotion_id FROM public.commerce_promotion_claims claims
     WHERE claims.order_id = NEW.id ORDER BY claims.family_promotion_id
  LOOP
    PERFORM 1 FROM public.promotions p WHERE p.id = v_family_id FOR UPDATE;
    PERFORM 1 FROM public.commerce_promotion_claims claims
     WHERE claims.order_id = NEW.id AND claims.family_promotion_id = v_family_id FOR UPDATE;
    IF NEW.status = 'paid' THEN
      v_paid_at := coalesce((NEW.metadata->>'paidAt')::timestamptz, now());
      UPDATE public.commerce_promotion_claims
         SET status = 'redeemed', redeemed_at = v_paid_at, released_at = NULL, release_reason = NULL, updated_at = now()
       WHERE order_id = NEW.id AND family_promotion_id = v_family_id AND status IN ('reserved', 'released');
    ELSE
      UPDATE public.commerce_promotion_claims
         SET status = 'released', released_at = now(), release_reason = 'order_' || NEW.status, updated_at = now()
       WHERE order_id = NEW.id AND family_promotion_id = v_family_id AND status = 'reserved';
    END IF;
  END LOOP;
  FOR v_code_id IN
    SELECT DISTINCT claims.promotion_code_id FROM public.promotion_code_claims claims
     WHERE claims.order_id = NEW.id ORDER BY claims.promotion_code_id
  LOOP
    PERFORM 1 FROM public.promotion_codes codes WHERE codes.id = v_code_id FOR UPDATE;
    PERFORM 1 FROM public.promotion_code_claims claims
     WHERE claims.order_id = NEW.id AND claims.promotion_code_id = v_code_id FOR UPDATE;
    IF NEW.status = 'paid' THEN
      v_paid_at := coalesce((NEW.metadata->>'paidAt')::timestamptz, now());
      UPDATE public.promotion_code_claims
         SET status = 'redeemed', redeemed_at = v_paid_at, released_at = NULL, release_reason = NULL, updated_at = now()
       WHERE order_id = NEW.id AND promotion_code_id = v_code_id AND status IN ('reserved', 'released');
    ELSE
      UPDATE public.promotion_code_claims
         SET status = 'released', released_at = now(), release_reason = 'order_' || NEW.status, updated_at = now()
       WHERE order_id = NEW.id AND promotion_code_id = v_code_id AND status = 'reserved';
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.commerce_transition_order_promotion_claims() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.commerce_promotion_redemption_counts(
  p_client_id uuid DEFAULT NULL
) RETURNS TABLE(promotion_id uuid, global_count bigint, per_customer_count bigint)
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
  WITH target AS (
    SELECT p_client_id AS client_id,
      CASE WHEN p_client_id IS NULL THEN NULL::text
           ELSE (SELECT CASE WHEN pg_catalog.strpos(ce, '@') > 1 THEN ce ELSE NULL::text END
                   FROM (SELECT public.commerce_canonical_customer_email(c.email) AS ce
                           FROM public.clients c WHERE c.id = p_client_id) q)
      END AS canonical_email
  ),
  used AS (
    SELECT DISTINCT claims.family_promotion_id AS promotion_id, claims.order_id, claims.client_id,
      CASE WHEN pg_catalog.strpos(public.commerce_canonical_customer_email(c.email), '@') > 1
           THEN public.commerce_canonical_customer_email(c.email) ELSE NULL::text END AS canonical_email
      FROM public.commerce_promotion_claims claims LEFT JOIN public.clients c ON c.id = claims.client_id
     WHERE claims.status IN ('reserved', 'redeemed')
    UNION
    SELECT DISTINCT COALESCE(p.v2_mirror_of, r.promotion_id) AS promotion_id, r.order_id, r.client_id,
      CASE WHEN pg_catalog.strpos(public.commerce_canonical_customer_email(c.email), '@') > 1
           THEN public.commerce_canonical_customer_email(c.email) ELSE NULL::text END AS canonical_email
      FROM public.promotion_redemptions r
      JOIN public.promotions p ON p.id = r.promotion_id
      LEFT JOIN public.clients c ON c.id = r.client_id
     WHERE NOT EXISTS (
       SELECT 1 FROM public.commerce_promotion_claims existing
        WHERE existing.family_promotion_id = COALESCE(p.v2_mirror_of, r.promotion_id)
          AND existing.order_id = r.order_id
     )
  )
  SELECT used.promotion_id, count(*)::bigint AS global_count,
    count(*) FILTER (
      WHERE target.client_id IS NOT NULL AND (
        used.client_id = target.client_id
        OR (target.canonical_email IS NOT NULL AND used.canonical_email = target.canonical_email)
      )
    )::bigint AS per_customer_count
    FROM used CROSS JOIN target GROUP BY used.promotion_id;
$$;

REVOKE ALL ON FUNCTION public.commerce_promotion_redemption_counts(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_promotion_redemption_counts(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_cancel_unstarted_promotion_order(
  p_idempotency_key text, p_order_id uuid, p_reason text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  v_key public.commerce_idempotency_keys%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_cancelled jsonb;
BEGIN
  IF p_idempotency_key IS NULL OR length(btrim(p_idempotency_key)) < 8 OR p_order_id IS NULL OR p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'promotion_order_cancel_invalid_input' USING ERRCODE = '22023';
  END IF;
  SELECT * INTO v_key FROM public.commerce_idempotency_keys keys
   WHERE keys.scope = 'commerce.order_draft.create' AND keys.idempotency_key = p_idempotency_key FOR UPDATE;
  IF NOT FOUND OR coalesce(v_key.metadata->>'orderId', v_key.response_payload#>>'{orderDraft,orderId}') IS DISTINCT FROM 'order_' || p_order_id::text THEN
    RETURN false;
  END IF;
  SELECT * INTO v_order FROM public.commerce_orders orders WHERE orders.id = p_order_id FOR UPDATE;
  IF NOT FOUND OR v_order.status NOT IN ('draft', 'pending_payment') THEN RETURN false; END IF;
  IF NOT (EXISTS (SELECT 1 FROM public.promotion_code_claims claims WHERE claims.order_id = p_order_id AND claims.status = 'reserved')
       OR EXISTS (SELECT 1 FROM public.commerce_promotion_claims claims WHERE claims.order_id = p_order_id AND claims.status = 'reserved'))
     OR EXISTS (SELECT 1 FROM public.commerce_payment_intents intents WHERE intents.order_id = p_order_id)
     OR EXISTS (SELECT 1 FROM public.commerce_payments payments WHERE payments.order_id = p_order_id)
     OR EXISTS (SELECT 1 FROM public.inventory_reservations reservations WHERE reservations.order_id = p_order_id AND reservations.status = 'reserved') THEN
    RETURN false;
  END IF;
  SELECT public.commerce_cancel_abandoned_checkout('promotion-unstarted:' || p_idempotency_key, p_order_id, left(btrim(p_reason), 120)) INTO v_cancelled;
  IF NOT coalesce((v_cancelled->>'cancelled')::boolean, false) THEN RETURN false; END IF;
  DELETE FROM public.outbox_events WHERE aggregate_id = p_order_id AND event_type = 'commerce.order_draft.created';
  DELETE FROM public.commerce_idempotency_keys WHERE id = v_key.id;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.commerce_cancel_unstarted_promotion_order(text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_cancel_unstarted_promotion_order(text, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.commerce_sweep_stale_promotion_claims(
  p_now timestamptz DEFAULT now(),
  p_limit integer DEFAULT 50,
  p_claim_lease_minutes integer DEFAULT 15,
  p_grace_minutes integer DEFAULT 5
) RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_candidate record;
  v_checked integer := 0;
  v_cancelled integer := 0;
  v_skipped integer := 0;
BEGIN
  IF p_now IS NULL OR p_limit < 1 OR p_limit > 200
     OR p_claim_lease_minutes < 1 OR p_grace_minutes < 0 THEN
    RAISE EXCEPTION 'promotion_claim_sweep_invalid_input' USING ERRCODE = '22023';
  END IF;

  FOR v_candidate IN
    WITH all_claims AS (
      SELECT claims.id AS claim_id, claims.order_id, claims.expires_at, keys.idempotency_key
        FROM public.promotion_code_claims claims
        JOIN public.commerce_orders orders ON orders.id = claims.order_id
        JOIN public.commerce_idempotency_keys keys
          ON keys.scope = 'commerce.order_draft.create'
         AND coalesce(keys.metadata->>'orderId', keys.response_payload#>>'{orderDraft,orderId}') = 'order_' || claims.order_id::text
       WHERE claims.status = 'reserved' AND claims.expires_at <= p_now - make_interval(mins => p_grace_minutes)
         AND claims.reserved_at <= p_now - make_interval(mins => p_claim_lease_minutes) AND orders.status IN ('draft', 'pending_payment')
      UNION ALL
      SELECT claims.id AS claim_id, claims.order_id, claims.expires_at, keys.idempotency_key
        FROM public.commerce_promotion_claims claims
        JOIN public.commerce_orders orders ON orders.id = claims.order_id
        JOIN public.commerce_idempotency_keys keys
          ON keys.scope = 'commerce.order_draft.create'
         AND coalesce(keys.metadata->>'orderId', keys.response_payload#>>'{orderDraft,orderId}') = 'order_' || claims.order_id::text
       WHERE claims.status = 'reserved' AND claims.expires_at <= p_now - make_interval(mins => p_grace_minutes)
         AND claims.reserved_at <= p_now - make_interval(mins => p_claim_lease_minutes) AND orders.status IN ('draft', 'pending_payment')
    ),
    ranked AS (
      SELECT all_claims.*, row_number() OVER (PARTITION BY all_claims.order_id ORDER BY all_claims.expires_at, all_claims.claim_id) AS rn
        FROM all_claims
    )
    SELECT claim_id, order_id, idempotency_key FROM ranked WHERE rn = 1 ORDER BY expires_at, claim_id LIMIT p_limit
  LOOP
    v_checked := v_checked + 1;
    IF public.commerce_cancel_unstarted_promotion_order(v_candidate.idempotency_key, v_candidate.order_id, 'stale_promotion_claim_sweep') THEN
      v_cancelled := v_cancelled + 1;
    ELSE
      v_skipped := v_skipped + 1;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('checked', v_checked, 'cancelled', v_cancelled, 'skipped', v_skipped);
END
$$;

REVOKE ALL ON FUNCTION public.commerce_sweep_stale_promotion_claims(timestamptz, integer, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.commerce_sweep_stale_promotion_claims(timestamptz, integer, integer, integer) TO service_role;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
    EXECUTE 'REVOKE ALL ON TABLE public.commerce_promotion_claims FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION private.commerce_automatic_promotion_claim_checked(uuid, uuid, integer, timestamptz) FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_claim_order_automatic_promotions() FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_sync_order_automatic_promotion_claim_client() FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_transition_order_promotion_claims() FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_promotion_redemption_counts(uuid) FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_cancel_unstarted_promotion_order(text, uuid, text) FROM openlup_mcp_reader';
    EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_sweep_stale_promotion_claims(timestamptz, integer, integer, integer) FROM openlup_mcp_reader';
  END IF;
END
$$;

DO $$
BEGIN
  SET LOCAL lock_timeout = '2s';
  DROP TRIGGER IF EXISTS commerce_claim_order_automatic_promotions_trigger ON public.commerce_orders;
  CREATE TRIGGER commerce_claim_order_automatic_promotions_trigger
    AFTER INSERT ON public.commerce_orders
    FOR EACH ROW
    EXECUTE FUNCTION public.commerce_claim_order_automatic_promotions();

  DROP TRIGGER IF EXISTS commerce_sync_order_automatic_promotion_claim_client_trigger ON public.commerce_orders;
  CREATE TRIGGER commerce_sync_order_automatic_promotion_claim_client_trigger
    AFTER UPDATE OF client_id ON public.commerce_orders
    FOR EACH ROW
    WHEN (NEW.client_id IS DISTINCT FROM OLD.client_id)
    EXECUTE FUNCTION public.commerce_sync_order_automatic_promotion_claim_client();
END
$$;
