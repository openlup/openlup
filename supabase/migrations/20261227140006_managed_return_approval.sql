-- Preserve the existing function identities, triggers and grants.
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
          AND admin_users.role = 'admin'
          AND COALESCE(admin_users.is_machine_actor, true) = false
     );
$$;

CREATE OR REPLACE FUNCTION public.commerce_check_return_amount() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  available bigint;
  reserved numeric;
  decision_minor numeric;
  ceiling_minor numeric;
  invalid boolean;
  conservative_minor numeric;
  residual_minor numeric;
  entitlements jsonb;
BEGIN
  IF NEW.status<>'approved' OR NEW.refund_mode NOT IN ('full','partial') THEN RETURN NEW; END IF;
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'commerce_return_requires_read_committed' USING ERRCODE='22023';
  END IF;
  SELECT * INTO STRICT purchase FROM public.commerce_orders WHERE id=NEW.order_id FOR UPDATE;
  available := purchase.total_cents;
  IF available IS NULL OR purchase.status NOT IN ('paid','fulfilled') THEN
    RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023';
  END IF;
  IF EXISTS (SELECT FROM public.commerce_return_requests sibling WHERE sibling.order_id=purchase.id
      AND sibling.status IN ('refunded','exception'))
    OR EXISTS (SELECT FROM public.commerce_payments p WHERE p.order_id=purchase.id
      AND (p.status IN ('partially_refunded','refunded','disputed')
        OR (p.status='succeeded' AND (p.amount_cents,p.currency) IS DISTINCT FROM (purchase.total_cents,purchase.currency))))
    OR EXISTS (SELECT FROM public.commerce_payment_intents i WHERE i.order_id=purchase.id
      AND (i.status IN ('partially_refunded','refunded','disputed')
        OR (i.status='succeeded' AND (i.amount_cents,i.currency) IS DISTINCT FROM (purchase.total_cents,purchase.currency))))
    OR EXISTS (
      -- A signed event can precede finalization. Do not require the orphan
      -- sweep or the reconciliation worker to have updated the order.
      WITH intents AS (
        SELECT id,provider_payment_id,payment_id FROM public.commerce_payment_intents WHERE order_id=purchase.id
      ), attempts AS (
        SELECT a.id,a.provider,a.provider_attempt_id,a.provider_session_id FROM public.commerce_payment_attempts a
        JOIN intents i ON i.id=a.payment_intent_id
      ), evidence AS (
        SELECT payment_intent_id,payment_attempt_id,provider,provider_payment_id,false AS reconciled
        FROM public.inbound_provider_events
        WHERE signature_verified AND event_type IN ('payment.refunded','payment.disputed')
        UNION ALL
        SELECT payment_intent_id,payment_attempt_id,provider,provider_payment_id,true
        FROM public.commerce_payment_reconciliation_runs
        WHERE lower(btrim(provider_status)) IN ('refunded','partially_refunded','disputed','chargeback')
          OR lower(btrim(payload->>'normalizedStatus')) IN ('refunded','partially_refunded','disputed','chargeback')
      )
      SELECT FROM evidence e WHERE e.payment_intent_id IN (SELECT id FROM intents)
        OR e.payment_attempt_id IN (SELECT id FROM attempts)
        OR (nullif(btrim(e.provider_payment_id),'') IS NOT NULL AND (
          EXISTS (SELECT FROM attempts a WHERE a.provider=e.provider AND
            (a.provider_attempt_id=e.provider_payment_id OR (e.reconciled
              AND a.provider_session_id=e.provider_payment_id)))
          OR EXISTS (SELECT FROM public.commerce_payments p LEFT JOIN intents i ON i.payment_id=p.id
            WHERE p.order_id=purchase.id AND p.provider=e.provider
              AND e.provider_payment_id IN (p.provider_payment_id,i.provider_payment_id))
        ))
    )
  THEN RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023'; END IF;

  -- Price the units of this return and reserve only outstanding sibling decisions.
  WITH grouped AS (
    -- Historic pending requests can repeat an item. Never price each
    -- duplicate independently against the same preceding quantity.
    SELECT r.id,r.refund_mode,r.refund_amount_cents AS amount,r.approved_item_shares,l.order_item_id,
      sum(l.quantity::bigint) AS quantity,i.effective_total_cents AS gross,i.quantity AS units,
      sum(floor(i.effective_total_cents::numeric*l.quantity/i.quantity)) AS conservative
    FROM public.commerce_return_requests r LEFT JOIN public.commerce_return_lines l ON l.return_request_id=r.id
    LEFT JOIN public.commerce_order_items i ON i.id=l.order_item_id AND i.order_id=r.order_id
    WHERE r.order_id=NEW.order_id AND (r.id=NEW.id OR (r.status NOT IN ('requested','rejected','cancelled') AND r.refund_mode<>'none'))
    GROUP BY r.id,l.order_item_id,i.id
  ), allocations AS (
    SELECT grouped.*,count(*) OVER (PARTITION BY id) AS lines,
      sum(conservative) OVER (PARTITION BY id) AS minimum_share
    FROM grouped
  ), claims AS (
    -- An old approval can exceed its item share. Do not assign ambiguous
    -- historical excess to another item or let shipping fund it.
    SELECT allocations.*,coalesce(sum(quantity) FILTER (WHERE id<>NEW.id) OVER item,0) AS prior,
      coalesce(sum(CASE WHEN refund_mode='partial' AND lines=1 THEN amount
        WHEN refund_mode='partial' AND approved_item_shares IS NULL
          THEN conservative+greatest(0,amount-minimum_share)
        ELSE coalesce((approved_item_shares->>order_item_id::text)::numeric,floor(gross::numeric*quantity/units)) END)
        FILTER (WHERE id<>NEW.id) OVER item,0) AS used
    FROM allocations WINDOW item AS (PARTITION BY order_item_id)
  ), priced AS (
    SELECT claims.*,CASE WHEN OLD.status='approved' THEN
      coalesce((OLD.approved_item_shares->>order_item_id::text)::numeric,conservative)
      ELSE floor(gross::numeric*(prior+quantity)/units)-floor(gross::numeric*prior/units) END AS entitlement
    FROM claims
  ), shares AS (
    SELECT id,refund_mode,amount,
      -- Received non-refunding returns consume units, but no money.
      bool_or(gross IS NULL OR units<=0 OR (id<>NEW.id AND refund_mode='partial' AND amount IS NULL)
        OR (id=NEW.id AND prior+quantity+coalesce((
          SELECT sum(l.quantity) FROM public.commerce_return_lines l
          JOIN public.commerce_return_requests sibling ON sibling.id=l.return_request_id
          WHERE sibling.order_id=purchase.id AND sibling.refund_mode='none'
            AND sibling.status IN ('received','restocked') AND l.order_item_id=priced.order_item_id
        ),0)>units)) AS bad,
      sum(CASE WHEN id=NEW.id THEN floor(gross::numeric*(prior+quantity)/units)-floor(gross::numeric*prior/units)
        ELSE coalesce((approved_item_shares->>order_item_id::text)::numeric,floor(gross::numeric*quantity/units)) END) AS share,
      sum(conservative) AS conservative,
      sum(least(greatest(0,gross-used),entitlement)) AS residual,
      jsonb_object_agg(order_item_id,entitlement) FILTER (WHERE order_item_id IS NOT NULL) AS allocations
    FROM priced GROUP BY id,refund_mode,amount
  )
  SELECT max(share) FILTER (WHERE id=NEW.id),
    coalesce(sum(CASE WHEN refund_mode='full' THEN share ELSE amount END) FILTER (WHERE id<>NEW.id),0),
    bool_or(bad),max(conservative) FILTER (WHERE id=NEW.id),max(residual) FILTER (WHERE id=NEW.id),
    (jsonb_agg(allocations) FILTER (WHERE id=NEW.id))->0
    INTO ceiling_minor,reserved,invalid,conservative_minor,residual_minor,entitlements FROM shares;
  NEW.approved_item_shares := entitlements;
  IF OLD.status='approved' THEN
    NEW.approved_share_cents := coalesce(OLD.approved_share_cents,conservative_minor);
  ELSE
    NEW.approved_share_cents := ceiling_minor;
  END IF;
  -- A full decision must fit at the nominal value of all its units.
  -- Never clip it to the remaining balance or overwrite a legacy amount.
  decision_minor := CASE WHEN NEW.refund_mode='full' THEN NEW.approved_share_cents ELSE NEW.refund_amount_cents END;
  IF invalid OR ceiling_minor IS NULL OR decision_minor IS NULL
    OR decision_minor>least(NEW.approved_share_cents,residual_minor)
    OR decision_minor+reserved>available THEN
    RAISE EXCEPTION 'commerce_return_amount_exceeded' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;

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

  IF p_refund_mode IN ('partial','full') THEN
    PERFORM 1 FROM public.commerce_orders o JOIN public.commerce_return_requests r ON r.order_id=o.id
      WHERE r.id=p_return_request_id FOR UPDATE OF o;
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
