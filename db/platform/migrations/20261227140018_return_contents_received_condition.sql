-- Once received, report the quantities and condition stored with the receipt.
-- The SKU is a display label from the sale, never the caller-supplied return SKU.
CREATE OR REPLACE FUNCTION public.commerce_return_contents(p_request uuid)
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
    'receivedAt',h.received_at,
    'receivedCondition',h.received_condition)
  FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
  LEFT JOIN public.commerce_return_receipts h ON h.return_request_id=r.id WHERE r.id=p_request
$$;
