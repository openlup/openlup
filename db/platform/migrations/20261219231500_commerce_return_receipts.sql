-- Portable native returns only. Historic notes and approvals are not physical receipts.
CREATE TABLE public.commerce_return_receipts (
  return_request_id uuid PRIMARY KEY REFERENCES public.commerce_return_requests(id),
  received_by uuid NOT NULL REFERENCES public.commerce_operators(id),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  received_condition text NOT NULL CHECK (received_condition IN ('intact','opened','damaged')),
  quantities jsonb NOT NULL CHECK (jsonb_typeof(quantities)='object'),
  idempotency_key text NOT NULL UNIQUE CHECK (length(btrim(idempotency_key)) BETWEEN 8 AND 256)
);

-- Take the same request lock as the decision writer before changing any position.
CREATE FUNCTION public.commerce_return_guard_lines()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  request_status text;
BEGIN
  IF TG_OP='UPDATE' AND NEW.return_request_id<>OLD.return_request_id THEN
    RAISE EXCEPTION 'commerce_return_lines_request_changed';
  END IF;
  SELECT status INTO request_status FROM public.commerce_return_requests
    WHERE id=coalesce(NEW.return_request_id,OLD.return_request_id) FOR UPDATE;
  -- When a parent deletion cascades, there is no remaining request to protect.
  IF NOT FOUND AND TG_OP='DELETE' THEN RETURN OLD; END IF;
  IF request_status IS DISTINCT FROM 'requested' THEN
    RAISE EXCEPTION 'commerce_return_lines_decided';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.commerce_return_guard_lines() FROM PUBLIC;
CREATE TRIGGER commerce_return_guard_lines BEFORE INSERT OR UPDATE OR DELETE ON public.commerce_return_lines
  FOR EACH ROW EXECUTE FUNCTION public.commerce_return_guard_lines();

-- Serialize the cumulative check across different approvals for the same order.
-- The host authenticates the operator. Only this function writes the receipt.
CREATE FUNCTION public.commerce_return_receive(p_request uuid, p_operator uuid, p_condition text, p_quantities jsonb, p_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  target uuid;
  receipt public.commerce_return_receipts%ROWTYPE;
  replayed boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'commerce_return_receive_requires_read_committed';
  END IF;
  SELECT o.id INTO target FROM public.commerce_return_requests r
    JOIN public.commerce_orders o ON o.id=r.order_id
    WHERE r.id=p_request AND r.status='approved' FOR UPDATE OF o,r;
  IF NOT FOUND THEN RAISE EXCEPTION 'commerce_return_receive_not_approved'; END IF;

  SELECT * INTO receipt FROM public.commerce_return_receipts WHERE return_request_id=p_request;
  replayed := FOUND;
  IF replayed THEN
    IF receipt.quantities IS DISTINCT FROM p_quantities OR receipt.received_condition IS DISTINCT FROM p_condition
      OR receipt.received_by IS DISTINCT FROM p_operator
      OR EXISTS (SELECT FROM public.commerce_return_receipts WHERE idempotency_key=btrim(p_key) AND return_request_id<>p_request) THEN
      RAISE EXCEPTION 'commerce_return_receive_conflict';
    END IF;
  ELSE
    IF p_quantities IS NULL OR p_quantities IS DISTINCT FROM (
      SELECT jsonb_object_agg(order_item_id,quantity) FROM public.commerce_return_lines WHERE return_request_id=p_request
    ) THEN RAISE EXCEPTION 'commerce_return_receive_contents'; END IF;
    IF EXISTS (
      SELECT FROM public.commerce_return_lines l
      JOIN public.commerce_order_items i ON i.id=l.order_item_id
      WHERE l.return_request_id=p_request AND (i.order_id<>target OR l.quantity + COALESCE((
        SELECT sum((h.quantities->>i.id::text)::integer) FROM public.commerce_return_receipts h
        JOIN public.commerce_return_requests r ON r.id=h.return_request_id WHERE r.order_id=target
      ),0)>i.quantity)
    ) THEN RAISE EXCEPTION 'commerce_return_receive_quantity'; END IF;
    INSERT INTO public.commerce_return_receipts(return_request_id,received_by,received_condition,quantities,idempotency_key)
      VALUES (p_request,p_operator,p_condition,p_quantities,btrim(p_key)) RETURNING * INTO receipt;
  END IF;
  RETURN jsonb_build_object('returnRequestId',p_request,'status','approved','receivedAt',receipt.received_at,'replayed',replayed);
END;
$$;

-- Once received, report the quantities stored with the receipt.
-- The SKU is a display label from the sale, never the caller-supplied return SKU.
CREATE FUNCTION public.commerce_return_contents(p_request uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('lines',ARRAY(
      SELECT jsonb_build_object('orderItemId',i.id,'quantity',q.value,'sku',
        CASE WHEN o.renewal_operation_id IS NULL THEN o.metadata#>>ARRAY['orderDraftSnapshot','lines',s.idx,'sku']
          WHEN i.source_line_ordinal IS NULL THEN o.metadata#>>ARRAY['cycleSnapshot','lines',s.idx,'sku']
          ELSE (SELECT line->>'sku' FROM jsonb_array_elements(o.metadata#>'{cycleSnapshot,lines}') line
            WHERE line->>'lineOrdinal'=i.source_line_ordinal::text) END)
      FROM jsonb_each(coalesce(h.quantities,(
        SELECT jsonb_object_agg(order_item_id,quantity) FROM public.commerce_return_lines WHERE return_request_id=r.id
      ))) q
      JOIN public.commerce_order_items i ON i.id=q.key::uuid AND i.order_id=r.order_id
      CROSS JOIN LATERAL (SELECT (coalesce(i.source_line_ordinal,i.line_ordinal)-1)::text AS idx) s
      ORDER BY i.line_ordinal,i.id),
    'receivedAt',h.received_at)
  FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
  LEFT JOIN public.commerce_return_receipts h ON h.return_request_id=r.id WHERE r.id=p_request
$$;

REVOKE ALL ON FUNCTION public.commerce_return_receive(uuid,uuid,text,jsonb,text), public.commerce_return_contents(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_return_receive(uuid,uuid,text,jsonb,text), public.commerce_return_contents(uuid) TO service_role'; END IF; END; $$;
