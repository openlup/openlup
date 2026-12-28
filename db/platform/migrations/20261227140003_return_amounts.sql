-- Approval records intent. No reservation here can authorize a payment.
ALTER TABLE public.commerce_return_requests ADD COLUMN approved_item_shares jsonb;
CREATE TABLE public.commerce_return_amount_corrections (
  return_id uuid NOT NULL REFERENCES public.commerce_return_requests(id),
  revision integer NOT NULL,
  command_key text NOT NULL UNIQUE,
  actor_id uuid NOT NULL,
  reason text NOT NULL,
  previous_minor bigint NOT NULL,
  corrected_minor bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(return_id,revision)
);
ALTER TABLE public.commerce_return_amount_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.commerce_return_amount_corrections FROM PUBLIC;

CREATE FUNCTION public.commerce_validate_return_amount(p_request uuid,p_amount bigint,p_correcting boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  available bigint;
  reserved numeric;
  ceiling_minor numeric;
  invalid boolean;
  matched jsonb;
  entitlements jsonb;
  posted boolean;
  balance jsonb;
BEGIN
  IF current_setting('transaction_isolation')<>'read committed' THEN
    RAISE EXCEPTION 'commerce_return_requires_read_committed' USING ERRCODE='22023';
  END IF;
  SELECT * INTO STRICT purchase FROM public.commerce_orders WHERE id=(SELECT order_id FROM public.commerce_return_requests WHERE id=p_request) FOR UPDATE;
  available := purchase.total_amount_minor;
  IF available IS NULL OR purchase.status NOT IN ('paid','fulfillment_pending','fulfilled','refunded') THEN
    RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023';
  END IF;
  balance := public.payment_order_refund_balance(purchase.id);
  IF balance IS NOT NULL THEN
    IF balance->>'status' IS DISTINCT FROM 'confirmed' OR balance->>'remainingMinor' IS NULL
      OR p_correcting THEN
      RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023';
    END IF;
    -- A merchant can name an existing payout after it settled. Only credit
    -- an unlinked settlement with the exact paid amount and returned items.
    available := least(available,(balance->>'remainingMinor')::bigint);
    SELECT (SELECT jsonb_object_agg(pos->>'sourceOrdinal',pos->'amountMinor')
      FROM jsonb_array_elements(x.positions) pos) INTO matched FROM (
        SELECT id,intent_id,amount_minor,positions FROM public.payment_simulator_refunds
        UNION ALL
        SELECT id,intent_id,amount_minor,positions FROM public.payment_order_refund_requests WHERE status='settled'
      ) x JOIN public.commerce_settlement_intents i ON i.id=x.intent_id
      WHERE i.order_id=purchase.id AND i.status='settled' AND x.amount_minor=p_amount
        AND NOT EXISTS (SELECT FROM public.commerce_return_receipts h WHERE h.refund_id=x.id)
        AND (SELECT jsonb_object_agg(pos->>'sourceOrdinal',pos->'quantity') FROM jsonb_array_elements(x.positions) pos)
          = (SELECT jsonb_object_agg(ordinal,units) FROM (
              SELECT coalesce(t.source_line_ordinal,t.line_ordinal) AS ordinal,sum(l.quantity) AS units
              FROM public.commerce_return_lines l JOIN public.commerce_order_items t ON t.id=l.order_item_id
              WHERE l.return_request_id=p_request GROUP BY 1
            ) items)
      ORDER BY x.id LIMIT 1;
    IF matched IS NOT NULL THEN available := least(purchase.total_amount_minor,available+p_amount); END IF;
  ELSIF purchase.status='refunded' THEN
    RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023';
  END IF;

  posted := coalesce(purchase.metadata#>'{quoteSnapshot,quote,taxIncluded}'='false'::jsonb
    AND purchase.metadata#>>'{quoteSnapshot,quote,context,purchaseSelection,schemaVersion}'='2',false);
  -- Settled returns still consume units. Only release the monetary reservation.
  WITH claims AS (
    SELECT r.id,r.status,r.refund_mode,r.refund_amount_minor AS amount,r.approved_item_shares,l.order_item_id,
      sum(l.quantity) AS quantity,coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal,i.unit_amount_minor AS unit_price,i.quantity AS units,
      (SELECT min(op.occurred_at) FROM public.commerce_return_operations op
        WHERE op.return_request_id=r.id AND op.operation_type='approved') AS decided,
      (SELECT h.refund_id FROM public.commerce_return_receipts h WHERE h.return_request_id=r.id) AS linked
    FROM public.commerce_return_requests r JOIN public.commerce_return_lines l ON l.return_request_id=r.id
    LEFT JOIN public.commerce_order_items i ON i.id=l.order_item_id AND i.order_id=r.order_id
    WHERE r.order_id=purchase.id AND (r.id=p_request OR (r.status='approved' AND r.refund_mode<>'none'))
    GROUP BY r.id,l.order_item_id,i.id
  ), payouts AS (
    SELECT id,positions FROM public.payment_simulator_refunds WHERE id IN (SELECT linked FROM claims)
    UNION ALL
    SELECT id,positions FROM public.payment_order_refund_requests WHERE status='settled' AND id IN (SELECT linked FROM claims)
  ), ordered AS (
    SELECT c.*,x.id IS NOT NULL AS settled,count(*) OVER (PARTITION BY c.id) AS lines,
      sum(quantity) OVER (PARTITION BY order_item_id) AS claimed,
      bool_or(c.id<>p_request AND x.id IS NULL) OVER (PARTITION BY order_item_id) AS other_pending,
      coalesce(sum(quantity) OVER (PARTITION BY order_item_id
      ORDER BY status='requested',decided NULLS FIRST,c.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS prior
    FROM claims c LEFT JOIN payouts x ON x.id=c.linked
  ), priced AS (
    SELECT *,
      CASE WHEN unit_price IS NULL OR units<=0 OR prior+quantity>units THEN NULL
        WHEN posted THEN (public.payment_order_refund_positions_after(purchase.id,
          jsonb_build_object('kind','lines','lines',jsonb_build_array(jsonb_build_object('sourceOrdinal',ordinal,'quantity',quantity))),
          jsonb_build_array(jsonb_build_object('sourceOrdinal',ordinal,'quantity',prior)))->0->>'amountMinor')::numeric
        ELSE unit_price::numeric*quantity END AS projected
    FROM ordered
  ), exposure AS (
    -- An approval and its eventual payout may differ by a rounding cent.
    -- Count each linked position once, even when several receipts share it.
    SELECT ordinal,sum((pos->>'amountMinor')::numeric) AS paid
    FROM payouts x CROSS JOIN LATERAL jsonb_array_elements(x.positions) pos
    JOIN (SELECT DISTINCT linked,ordinal FROM claims) c
      ON c.linked=x.id AND c.ordinal=(pos->>'sourceOrdinal')::int
    GROUP BY ordinal
  ), obligations AS (
    -- A historical multi-item excess has no allocation. Reserve it against
    -- every affected item until the old decision is corrected.
    SELECT *,CASE WHEN refund_mode='partial' AND lines=1 THEN amount
      WHEN refund_mode='partial' AND approved_item_shares IS NULL
        THEN projected+greatest(0,amount-sum(projected) OVER (PARTITION BY id))
      ELSE coalesce((approved_item_shares->>order_item_id::text)::numeric,projected) END AS exposure
    FROM priced
  ), limits AS (
    SELECT *,CASE WHEN posted AND id=p_request AND claimed<=units THEN
      (public.payment_order_refund_positions_after(purchase.id,
        jsonb_build_object('kind','lines','lines',jsonb_build_array(jsonb_build_object('sourceOrdinal',ordinal,'quantity',units))),
        '[]'::jsonb)->0->>'amountMinor')::numeric ELSE unit_price::numeric*units END AS gross,
      coalesce(sum(exposure) FILTER (WHERE id<>p_request) OVER item,0) AS approved,
      coalesce(sum(exposure) FILTER (WHERE id<>p_request AND NOT settled)
        OVER (PARTITION BY ordinal),0) AS pending
    FROM obligations WINDOW item AS (PARTITION BY order_item_id)
  ), item_limits AS (
    -- Discounted units can have different prices but one refund ordinal.
    -- Approvals consume their own item. Payouts consume the shared source once.
    SELECT *,least(CASE WHEN posted AND matched IS NOT NULL AND NOT other_pending
        THEN (matched->>ordinal::text)::numeric ELSE projected END,
      greatest(0,gross-approved)) AS item_cap,
      CASE WHEN posted THEN gross ELSE (
        SELECT sum(i.quantity::numeric*i.unit_amount_minor) FROM public.commerce_order_items i
        WHERE i.order_id=purchase.id AND coalesce(i.source_line_ordinal,i.line_ordinal)=limits.ordinal
      ) END - pending - coalesce(paid,0) AS source_remaining
    FROM limits LEFT JOIN exposure USING (ordinal)
  ), bounded AS (
    SELECT *,CASE WHEN id=p_request THEN least(item_cap,greatest(0,source_remaining-
      coalesce(sum(item_cap) OVER (PARTITION BY id,ordinal ORDER BY order_item_id
        ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0)))
      ELSE projected END AS allowed
    FROM item_limits
  ), shares AS (
    SELECT id,refund_mode,amount,settled,sum(allowed) AS share,
      jsonb_object_agg(order_item_id,allowed) AS allocations,
      -- A receipt without a refund consumes physical units but no tax allocation.
      bool_or(projected IS NULL OR claimed>units OR (id=p_request AND claimed+coalesce((
        SELECT sum((h.quantities->>order_item_id::text)::int) FROM public.commerce_return_receipts h
        JOIN public.commerce_return_requests sibling ON sibling.id=h.return_request_id
        WHERE sibling.order_id=purchase.id AND sibling.refund_mode='none'),0)>units)) AS bad
    FROM bounded GROUP BY id,refund_mode,amount,settled
  )
  SELECT max(share) FILTER (WHERE id=p_request),
    coalesce(sum(CASE WHEN refund_mode='full' THEN share ELSE amount END) FILTER (WHERE id<>p_request AND NOT settled),0),
    bool_or(bad),(jsonb_agg(allocations) FILTER (WHERE id=p_request))->0
    INTO ceiling_minor,reserved,invalid,entitlements FROM shares;
  IF invalid OR ceiling_minor IS NULL OR p_amount IS NULL OR p_amount>ceiling_minor
    OR p_amount+reserved>available THEN
    RAISE EXCEPTION 'commerce_return_amount_exceeded' USING ERRCODE='22023';
  END IF;
  RETURN entitlements;
END;
$$;

CREATE FUNCTION public.commerce_check_return_amount()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status='approved' AND NEW.refund_mode='partial' THEN
    NEW.approved_item_shares := public.commerce_validate_return_amount(NEW.id,NEW.refund_amount_minor,OLD.status='approved');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.commerce_check_return_amount() FROM PUBLIC;
CREATE TRIGGER commerce_check_return_amount BEFORE UPDATE OF status,refund_mode,refund_amount_minor
ON public.commerce_return_requests FOR EACH ROW EXECUTE FUNCTION public.commerce_check_return_amount();

CREATE OR REPLACE FUNCTION public.commerce_return_approve(
  p_idempotency_key text,
  p_return_request_id uuid,
  p_approved_by uuid,
  p_refund_mode text,
  p_refund_amount_cents bigint,
  p_admin_note text
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  request public.commerce_return_requests%ROWTYPE;
  command_key text := btrim(p_idempotency_key)||':approved';
  receipt_count integer;
BEGIN
  IF p_idempotency_key IS NULL OR char_length(btrim(p_idempotency_key))<8 OR p_return_request_id IS NULL OR p_approved_by IS NULL
    OR p_refund_mode IS NULL OR p_refund_mode NOT IN ('full','partial','none') OR (p_refund_mode='partial' AND (p_refund_amount_cents IS NULL OR p_refund_amount_cents<0)) THEN
    RAISE EXCEPTION 'commerce_return_approve_invalid_input' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM public.commerce_operators WHERE id=p_approved_by) THEN
    RAISE EXCEPTION 'commerce_return_approve_actor_unknown' USING ERRCODE='23503';
  END IF;
  -- Receipt and refund commands lock the order before the return.
  PERFORM 1 FROM public.commerce_orders o JOIN public.commerce_return_requests r ON r.order_id=o.id
    WHERE r.id=p_return_request_id FOR UPDATE OF o;
  SELECT * INTO request FROM public.commerce_return_requests WHERE id=p_return_request_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_return_approve_not_found' USING ERRCODE='22023'; END IF;
  SELECT count(*) INTO receipt_count FROM public.commerce_return_operations
    WHERE operation_type='approved' AND (
      (idempotency_key=command_key AND command_fingerprint='canonical-v1:decision')
      OR (btrim(idempotency_key)=btrim(p_idempotency_key) AND command_fingerprint ~ '^[0-9a-f]{64}$'));
  IF receipt_count>1 THEN RAISE EXCEPTION 'commerce_return_approve_not_found' USING ERRCODE='22023'; END IF;
  IF receipt_count=1 THEN
    RETURN jsonb_build_object('returnRequestId',request.id,'status',request.status,'replayed',true);
  END IF;
  IF EXISTS(SELECT 1 FROM public.commerce_return_operations WHERE idempotency_key=command_key) THEN
    RAISE EXCEPTION 'commerce_return_approve_not_found' USING ERRCODE='22023';
  END IF;
  IF request.status<>'requested' THEN RAISE EXCEPTION 'commerce_return_approve_invalid_state' USING ERRCODE='22023'; END IF;
  UPDATE public.commerce_return_requests SET status='approved',
    refund_mode=p_refund_mode, refund_amount_minor=CASE WHEN p_refund_mode='partial' THEN p_refund_amount_cents ELSE refund_amount_minor END,
    admin_note=COALESCE(NULLIF(btrim(COALESCE(p_admin_note,'')),''),admin_note),decided_by=p_approved_by,updated_at=now()
    WHERE id=p_return_request_id;
  INSERT INTO public.commerce_return_operations(return_request_id,operation_type,idempotency_key,command_fingerprint,actor_id,occurred_at)
    VALUES(p_return_request_id,'approved',command_key,'canonical-v1:decision',p_approved_by,clock_timestamp());
  RETURN jsonb_build_object('returnRequestId',p_return_request_id,'status','approved','replayed',false);
END;
$$;

CREATE FUNCTION public.commerce_return_amount_state(p_request uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('amountMinor',r.refund_amount_minor,'revision',
    coalesce((SELECT max(revision) FROM public.commerce_return_amount_corrections WHERE return_id=r.id),0))
  FROM public.commerce_return_requests r WHERE r.id=p_request AND r.status='approved' AND r.refund_mode='partial'
$$;

CREATE FUNCTION public.commerce_return_correct_amount(p_key text,p_request uuid,p_actor uuid,
  p_expected bigint,p_revision integer,p_amount bigint,p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prior public.commerce_return_amount_corrections;
BEGIN
  IF p_actor IS NULL OR p_request IS NULL OR coalesce(length(btrim(p_key)),0) NOT BETWEEN 8 AND 200
    OR coalesce(length(btrim(p_reason)),0) NOT BETWEEN 1 AND 500 OR p_expected IS NULL
    OR p_revision IS NULL OR p_revision<0 OR p_amount IS NULL OR p_amount<0 OR p_amount=p_expected THEN
    RAISE EXCEPTION 'commerce_return_correction_invalid' USING ERRCODE='22023';
  END IF;
  IF NOT EXISTS (SELECT FROM public.commerce_operators WHERE id=p_actor) THEN
    RAISE EXCEPTION 'commerce_return_approve_actor_unknown' USING ERRCODE='23503';
  END IF;
  PERFORM 1 FROM public.commerce_orders o JOIN public.commerce_return_requests r ON r.order_id=o.id
    WHERE r.id=p_request FOR UPDATE OF o;
  PERFORM 1 FROM public.commerce_return_requests WHERE id=p_request FOR UPDATE;
  SELECT * INTO prior FROM public.commerce_return_amount_corrections WHERE command_key=btrim(p_key);
  IF FOUND THEN
    IF (prior.return_id,prior.actor_id,prior.previous_minor,prior.revision,prior.corrected_minor,prior.reason)
      IS DISTINCT FROM (p_request,p_actor,p_expected,p_revision+1,p_amount,btrim(p_reason)) THEN
      RAISE EXCEPTION 'commerce_return_correction_conflict' USING ERRCODE='22023';
    END IF;
    RETURN jsonb_build_object('returnRequestId',p_request,'status','approved','replayed',true);
  END IF;
  IF public.commerce_return_amount_state(p_request) IS DISTINCT FROM
    jsonb_build_object('amountMinor',p_expected,'revision',p_revision) THEN
    RAISE EXCEPTION 'commerce_return_correction_stale' USING ERRCODE='22023';
  END IF;
  INSERT INTO public.commerce_return_amount_corrections
    (return_id,revision,command_key,actor_id,reason,previous_minor,corrected_minor)
    VALUES(p_request,p_revision+1,btrim(p_key),p_actor,btrim(p_reason),p_expected,p_amount);
  UPDATE public.commerce_return_requests SET refund_amount_minor=p_amount,updated_at=now() WHERE id=p_request;
  RETURN jsonb_build_object('returnRequestId',p_request,'status','approved','replayed',false);
END;
$$;
REVOKE ALL ON FUNCTION public.commerce_validate_return_amount(uuid,bigint,boolean), public.commerce_return_amount_state(uuid), public.commerce_return_correct_amount(text,uuid,uuid,bigint,integer,bigint,text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_validate_return_amount(uuid,bigint,boolean), public.commerce_return_amount_state(uuid), public.commerce_return_correct_amount(text,uuid,uuid,bigint,integer,bigint,text) TO service_role';
END IF; END; $$;
