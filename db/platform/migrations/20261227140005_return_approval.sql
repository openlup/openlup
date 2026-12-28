CREATE OR REPLACE FUNCTION public.commerce_validate_return_amount(p_request uuid,p_amount bigint,p_correcting boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  available bigint;
  reserved numeric;
  ceiling_minor numeric;
  invalid boolean;
  -- NULL denotes a full line entitlement, never a caller-provided amount.
  full_share boolean := p_amount IS NULL;
  candidates jsonb;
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
    -- Quantity matches may differ by one tax cent. Retain the lowest
    -- UUID per amount (last value wins), then match the computed full share.
    SELECT jsonb_object_agg(x.amount_minor,(SELECT jsonb_object_agg(pos->>'sourceOrdinal',pos->'amountMinor')
      FROM jsonb_array_elements(x.positions) pos) ORDER BY x.id DESC) INTO candidates FROM (
        SELECT id,intent_id,amount_minor,positions FROM public.payment_simulator_refunds
        UNION ALL
        SELECT id,intent_id,amount_minor,positions FROM public.payment_order_refund_requests WHERE status='settled'
      ) x JOIN public.commerce_settlement_intents i ON i.id=x.intent_id
      WHERE i.order_id=purchase.id AND i.status='settled' AND (full_share OR x.amount_minor=p_amount)
        AND NOT EXISTS (SELECT FROM public.commerce_return_receipts h WHERE h.refund_id=x.id)
        AND (SELECT jsonb_object_agg(pos->>'sourceOrdinal',pos->'quantity') FROM jsonb_array_elements(x.positions) pos)
          = (SELECT jsonb_object_agg(ordinal,units) FROM (
              SELECT coalesce(t.source_line_ordinal,t.line_ordinal) AS ordinal,sum(l.quantity) AS units
              FROM public.commerce_return_lines l JOIN public.commerce_order_items t ON t.id=l.order_item_id
              WHERE l.return_request_id=p_request GROUP BY 1
            ) items);
    matched := candidates->p_amount::text;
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
    SELECT *,least(CASE WHEN posted AND NOT full_share AND matched IS NOT NULL AND NOT other_pending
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
      ELSE coalesce((approved_item_shares->>order_item_id::text)::numeric,projected) END AS allowed
    FROM item_limits
  ), shares AS (
    SELECT id,refund_mode,amount,settled,sum(allowed) AS share,
      jsonb_object_agg(order_item_id,allowed) AS allocations,
      -- A receipt without a refund consumes physical units but no tax allocation.
      bool_or(projected IS NULL OR claimed>units
        OR (full_share AND id=p_request AND allowed IS DISTINCT FROM projected) OR (id=p_request AND claimed+coalesce((
        SELECT sum((h.quantities->>order_item_id::text)::int) FROM public.commerce_return_receipts h
        JOIN public.commerce_return_requests sibling ON sibling.id=h.return_request_id
        WHERE sibling.order_id=purchase.id AND sibling.refund_mode='none'),0)>units)) AS bad
    FROM bounded GROUP BY id,refund_mode,amount,settled
  )
  SELECT max(share) FILTER (WHERE id=p_request),
    coalesce(sum(CASE WHEN refund_mode='full' THEN share ELSE amount END) FILTER (WHERE id<>p_request AND NOT settled),0),
    bool_or(bad),(jsonb_agg(allocations) FILTER (WHERE id=p_request))->0
    INTO ceiling_minor,reserved,invalid,entitlements FROM shares;
  IF full_share THEN
    p_amount := ceiling_minor;
    -- A whole-order return can close a confirmed residual or an already
    -- settled order including shipping. No other request can claim these units.
    -- Keep nominal allocations intact and never subsidize a sibling.
    IF balance IS NOT NULL AND reserved=0 AND (balance->>'remainingMinor')::bigint>=0
      AND NOT EXISTS (
        SELECT FROM public.commerce_order_items item
        WHERE item.order_id=purchase.id AND item.quantity IS DISTINCT FROM (
          SELECT sum(line.quantity) FROM public.commerce_return_lines line
          WHERE line.return_request_id=p_request AND line.order_item_id=item.id
        )
      ) THEN
      available := purchase.total_amount_minor;
    END IF;
  END IF;
  IF candidates ? p_amount::text THEN
    available := least(purchase.total_amount_minor::numeric,available::numeric+p_amount);
  END IF;
  IF invalid OR ceiling_minor IS NULL OR p_amount IS NULL OR p_amount>ceiling_minor
    OR p_amount+reserved>available THEN
    RAISE EXCEPTION 'commerce_return_amount_exceeded' USING ERRCODE='22023';
  END IF;
  RETURN entitlements;
END;
$$;

CREATE OR REPLACE FUNCTION public.commerce_check_return_amount()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status='approved' AND NEW.refund_mode='full' THEN
    NEW.approved_item_shares := public.commerce_validate_return_amount(NEW.id,NULL,OLD.status='approved');
  ELSIF NEW.status='approved' AND NEW.refund_mode='partial' THEN
    IF NEW.refund_amount_minor IS NULL OR NEW.refund_amount_minor<0 THEN
      RAISE EXCEPTION 'commerce_return_amount_exceeded' USING ERRCODE='22023';
    END IF;
    NEW.approved_item_shares := public.commerce_validate_return_amount(NEW.id,NEW.refund_amount_minor,OLD.status='approved');
  END IF;
  RETURN NEW;
END;
$$;
