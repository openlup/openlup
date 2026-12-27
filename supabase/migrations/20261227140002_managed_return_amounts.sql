-- Approval records intent. No reservation here can authorize a payment.
-- Assign rounding remainders only once. Older rows have no recorded allocation.
ALTER TABLE public.commerce_return_requests ADD COLUMN approved_share_cents bigint;
CREATE TABLE public.commerce_return_amount_corrections (
  return_id uuid NOT NULL REFERENCES public.commerce_return_requests(id),
  revision integer NOT NULL CHECK (revision>0),
  command_key text NOT NULL UNIQUE,
  actor_id uuid NOT NULL,
  reason text NOT NULL,
  previous_minor bigint NOT NULL,
  corrected_minor bigint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(return_id,revision)
);
ALTER TABLE public.commerce_return_amount_corrections ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.commerce_return_amount_corrections FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.commerce_check_return_amount() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  available bigint;
  reserved numeric;
  ceiling_minor numeric;
  invalid boolean;
  conservative_minor numeric;
BEGIN
  IF NEW.status<>'approved' OR NEW.refund_mode IS DISTINCT FROM 'partial' THEN RETURN NEW; END IF;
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
        OR EXISTS (SELECT FROM public.inbound_provider_events e WHERE
          (e.payment_intent_id=i.id OR EXISTS (SELECT FROM public.commerce_payment_attempts a
            WHERE a.id=e.payment_attempt_id AND a.payment_intent_id=i.id))
          AND e.event_type IN ('payment.refunded','payment.disputed') AND e.signature_verified)))
  THEN RAISE EXCEPTION 'commerce_return_payment_review' USING ERRCODE='22023'; END IF;

  -- Price the units of this return and reserve only outstanding sibling decisions.
  WITH claims AS (
    SELECT r.id,r.refund_mode,r.refund_amount_cents AS amount,l.order_item_id,l.quantity,
      i.effective_total_cents AS gross,i.quantity AS units,
      coalesce(sum(l.quantity) FILTER (WHERE r.id<>NEW.id) OVER (PARTITION BY l.order_item_id),0) AS prior
    FROM public.commerce_return_requests r JOIN public.commerce_return_lines l ON l.return_request_id=r.id
    LEFT JOIN public.commerce_order_items i ON i.id=l.order_item_id AND i.order_id=r.order_id
    WHERE r.order_id=NEW.order_id AND (r.id=NEW.id OR (r.status NOT IN ('requested','rejected','cancelled') AND r.refund_mode<>'none'))
  ), shares AS (
    SELECT id,refund_mode,amount,
      bool_or(gross IS NULL OR units<=0 OR prior+CASE WHEN id=NEW.id THEN quantity ELSE 0 END>units) AS bad,
      sum(CASE WHEN id=NEW.id THEN floor(gross::numeric*(prior+quantity)/units)-floor(gross::numeric*prior/units)
        ELSE floor(gross::numeric*quantity/units) END) AS share,
      sum(floor(gross::numeric*quantity/units)) AS conservative
    FROM claims GROUP BY id,refund_mode,amount
  )
  SELECT max(share) FILTER (WHERE id=NEW.id),
    coalesce(sum(CASE WHEN refund_mode='full' THEN share ELSE amount END) FILTER (WHERE id<>NEW.id),0),
    bool_or(bad),max(conservative) FILTER (WHERE id=NEW.id)
    INTO ceiling_minor,reserved,invalid,conservative_minor FROM shares;
  IF OLD.status='approved' THEN
    NEW.approved_share_cents := coalesce(OLD.approved_share_cents,conservative_minor);
  ELSE
    NEW.approved_share_cents := ceiling_minor;
  END IF;
  IF invalid OR ceiling_minor IS NULL OR NEW.refund_amount_cents IS NULL OR NEW.refund_amount_cents>NEW.approved_share_cents
    OR NEW.refund_amount_cents+reserved>available THEN
    RAISE EXCEPTION 'commerce_return_amount_exceeded' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.commerce_check_return_amount() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER commerce_check_return_amount BEFORE UPDATE OF status,refund_mode,refund_amount_cents
ON public.commerce_return_requests FOR EACH ROW EXECUTE FUNCTION public.commerce_check_return_amount();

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

  -- Receipt and refund commands lock the order before the return.
  PERFORM 1 FROM public.commerce_orders o JOIN public.commerce_return_requests r ON r.order_id=o.id
    WHERE r.id=p_return_request_id FOR UPDATE OF o;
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

CREATE FUNCTION public.commerce_return_amount_state(p_request uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('amountMinor',r.refund_amount_cents,'revision',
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
  UPDATE public.commerce_return_requests SET refund_amount_cents=p_amount,updated_at=now() WHERE id=p_request;
  RETURN jsonb_build_object('returnRequestId',p_request,'status','approved','replayed',false);
END;
$$;
REVOKE ALL ON FUNCTION public.commerce_return_amount_state(uuid) FROM PUBLIC, anon, authenticated, service_role;
DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_return_amount_state(uuid) TO service_role';
END IF; END; $$;
REVOKE ALL ON FUNCTION public.commerce_return_correct_amount(text,uuid,uuid,bigint,integer,bigint,text) FROM PUBLIC, anon, authenticated, service_role;
DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_return_correct_amount(text,uuid,uuid,bigint,integer,bigint,text) TO service_role';
END IF; END; $$;
