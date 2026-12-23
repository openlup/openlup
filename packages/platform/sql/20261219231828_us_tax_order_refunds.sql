-- Send refunds of tax-exclusive orders from the operator panel. The refund is
-- reserved only when the sale is recorded at the tax provider. After the signed
-- refund event its tax reversal is posted, and it stays listed until it is.
-- A payout for a return is decided under the same lock that reserves the money.

-- The refund that paid for a received return. Only a reservation, an operator's
-- confirmation and the backfill below write it. A refused refund counts as none.
ALTER TABLE public.commerce_return_receipts ADD COLUMN refund_id uuid;

-- Read how the tax of one order follows its refund, and whether it can now.
-- NULL means that the store sends no refund for this order from the panel.
CREATE FUNCTION public.payment_order_refund_tax(p_order uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('mode',x.mode,'state',CASE
    WHEN t.id IS NULL OR t.status='pending' THEN 'sale_pending'
    -- An earlier release recorded this sale without its posted positions.
    WHEN x.mode='lines' AND t.refund_posting IS NULL THEN 'review'
    WHEN x.mode='lines' AND (t.refund_posting ? 'pending' OR (t.refund_posting->>'reversedMinor')::bigint IS DISTINCT FROM x.settled)
      THEN 'correction_pending'
    WHEN x.mode='full' AND t.status='committed' AND x.settled>0 THEN 'correction_pending'
    ELSE 'ready' END)
  FROM (
    SELECT o.id,o.tax_calculation_id,CASE
        WHEN q->'context' ? 'paymentScope' AND q#>'{context,purchaseSelection,schemaVersion}'='2'::jsonb
          AND q#>>'{context,paymentScope,mode}'='test' AND q#>>'{context,paymentScope,providerKey}'=i.channel_key
          AND EXISTS (SELECT FROM jsonb_array_elements(q#>'{context,purchaseSelection,lines}') l WHERE l->>'mode'='subscription')
          THEN 'lines'
        WHEN q#>>'{context,mode}'='one_time'
          AND NOT q->'context' ?| ARRAY['purchaseSelection','bundleSelection','bundleAllocations','paymentScope']
          -- These orders keep no payment mode. Their signed capture proves the test account.
          AND EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=i.id
            AND e.event_type='payment.succeeded' AND e.signature_verified AND e.payload->'livemode'='false'::jsonb)
          AND NOT EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=i.id
            AND e.payload->'livemode'='true'::jsonb) THEN 'full' END AS mode,
      (SELECT coalesce(sum(r.amount_minor),0) FROM public.payment_order_refund_requests r
        WHERE r.intent_id=i.id AND r.status='settled') AS settled
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    CROSS JOIN LATERAL (SELECT o.metadata#>'{quoteSnapshot,quote}' AS q) quote
    WHERE o.id=p_order AND o.renewal_operation_id IS NULL AND i.channel_key<>'sandbox'
      AND q->'taxIncluded'='false'::jsonb AND q#>'{context,taxPostingSnapshot,reportable}'='true'::jsonb
      AND q#>>'{context,taxPostingSnapshot,scope,mode}'='test'
  ) x LEFT JOIN public.tax_transactions t ON t.order_id=x.id AND t.tax_calculation_id=x.tax_calculation_id
  WHERE x.mode IS NOT NULL;
$$;

-- List refunds that the store sent and settled while their tax reversal is
-- still missing: for one order, or for every order. Oldest increment first.
CREATE FUNCTION public.payment_order_refund_corrections(p_order uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('orderId',i.order_id,'mode',tax->>'mode','id',r.id,'currency',i.currency_code,
      'fromMinor',r.from_minor,'amountMinor',r.amount_minor,'positions',r.positions,'evidenceId',r.evidence_id,
      'operationId',coalesce(e.payload#>>'{openlupEvidence,refund,operationId}',e.provider_event_id),
      'occurredAt',f.created_at) ORDER BY i.order_id,r.from_minor),'[]'::jsonb)
  FROM public.payment_order_refund_requests r
  JOIN public.commerce_settlement_intents i ON i.id=r.intent_id AND i.status='settled'
  JOIN public.payment_refund_evidence f ON f.id=r.evidence_id
  JOIN public.payment_provider_attempt_evidence e ON e.id=f.source_evidence_id
  JOIN public.tax_transactions t ON t.order_id=i.order_id AND t.status='committed'
  CROSS JOIN LATERAL public.payment_order_refund_tax(i.order_id) tax
  WHERE (p_order IS NULL OR i.order_id=p_order) AND r.status='settled' AND r.provider_ref IS NOT NULL
    AND CASE tax->>'mode' WHEN 'lines' THEN NOT coalesce(t.refund_posting->'reversals' ? r.id::text,false)
      WHEN 'full' THEN true ELSE false END;
$$;

CREATE OR REPLACE FUNCTION public.payment_order_refund_positions_after(p_order_id uuid, p_target jsonb, p_prior jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb;
  requested jsonb;
  remaining boolean;
  positions jsonb;
  shipping bigint;
  prior_delivery bigint;
  charge bigint;
  posting jsonb;
  whole boolean;
  delivery jsonb;
BEGIN
  SELECT metadata#>'{quoteSnapshot,quote}',total_amount_minor INTO quote,charge
    FROM public.commerce_orders WHERE id=p_order_id;
  -- An order without a selection keeps one tax reversal for the whole sale.
  -- Only its entire original charge can be returned.
  whole := coalesce(public.payment_order_refund_tax(p_order_id)->>'mode'='full', false);
  IF whole OR quote->'taxIncluded'='false'::jsonb AND (quote#>>'{context,paymentChannel}'='offline_card' OR quote#>'{context,paymentScope}' IS NOT NULL) THEN
    posting := quote#>'{context,taxPostingSnapshot}';
    IF jsonb_typeof(posting->'lines') IS DISTINCT FROM 'array'
      OR (posting->>'payableMinor')::bigint IS DISTINCT FROM charge THEN
      RAISE EXCEPTION 'payment_refund_unsupported_order' USING ERRCODE='22023';
    END IF;
  END IF;
  IF (posting IS NULL AND quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb)
    -- A simple purchase has no selection. Its stored line numbers identify the
    -- paid items. A selection of an unknown version stays unsupported.
    OR (quote->'context' ? 'purchaseSelection'
      AND quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb)
    OR (posting IS NOT NULL AND NOT whole AND quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb)
    OR (whole AND (p_target IS DISTINCT FROM '{"kind":"remaining"}'::jsonb OR p_prior IS DISTINCT FROM '[]'::jsonb))
    OR p_target IS NULL OR jsonb_typeof(p_target) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'payment_refund_unsupported_order' USING ERRCODE='22023';
  END IF;
  remaining := p_target='{"kind":"remaining"}'::jsonb;
  requested := CASE WHEN remaining THEN '[]'::jsonb ELSE p_target->'lines' END;
  IF NOT remaining AND (p_target->>'kind' IS DISTINCT FROM 'lines' OR p_target-ARRAY['kind','lines'] <> '{}'
    OR jsonb_typeof(requested) IS DISTINCT FROM 'array' OR jsonb_array_length(requested) NOT BETWEEN 1 AND 50
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(requested) t
      WHERE t-ARRAY['sourceOrdinal','quantity'] <> '{}' OR jsonb_typeof(t->'sourceOrdinal') IS DISTINCT FROM 'number'
        OR jsonb_typeof(t->'quantity') IS DISTINCT FROM 'number' OR t->>'sourceOrdinal' !~ '^[1-9][0-9]{0,8}$'
        OR t->>'quantity' !~ '^[1-9][0-9]{0,8}$')
    OR (SELECT count(DISTINCT t->>'sourceOrdinal') FROM jsonb_array_elements(requested) t) <> jsonb_array_length(requested)) THEN
    RAISE EXCEPTION 'payment_refund_invalid_target' USING ERRCODE='22023';
  END IF;
  shipping := coalesce((quote#>>'{shippingGross,amountMinor}')::bigint,0)
    - coalesce((quote#>>'{shippingDiscountGross,amountMinor}')::bigint,0);
  -- Exclusive orders retain net item amounts. Allocate the posted tax by cumulative
  -- quantity so separate unit refunds exhaust the original penny exactly.
  IF posting IS NOT NULL THEN
    delivery := posting->'shipping';
    IF (SELECT sum((l->>'netMinor')::bigint+(l->>'taxMinor')::bigint)
        FROM jsonb_array_elements(posting->'lines') l)
        +coalesce((delivery->>'netMinor')::bigint,0)+coalesce((delivery->>'taxMinor')::bigint,0)
        IS DISTINCT FROM charge THEN
      RAISE EXCEPTION 'payment_refund_amount_mismatch' USING ERRCODE='22023';
    END IF;
    WITH previous AS (
      SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int) AS used
      FROM jsonb_array_elements(p_prior) p GROUP BY 1
    ), paid AS (
      SELECT k AS ordinal,l AS position,o.quantity AS qty,coalesce(h.used,0) AS used,
        CASE WHEN remaining THEN o.quantity-coalesce(h.used,0) ELSE (t->>'quantity')::int END AS units,
        (l->>'netMinor')::numeric AS net,(l->>'taxMinor')::numeric AS tax
      FROM jsonb_array_elements(posting->'lines') WITH ORDINALITY AS lines(l,k)
      JOIN LATERAL (SELECT sum(i.quantity)::int AS quantity FROM public.commerce_order_items i
        WHERE i.order_id=p_order_id AND CASE WHEN whole THEN coalesce(i.source_line_ordinal,i.line_ordinal) ELSE i.line_ordinal END=k) o ON o.quantity>0
      LEFT JOIN previous h ON h.ordinal=k
      LEFT JOIN jsonb_array_elements(requested) t ON (t->>'sourceOrdinal')::int=k
    ), deltas AS (
      SELECT *,round(net*(used+units)/qty)-round(net*used/qty) AS n,
        round(tax*(used+units)/qty)-round(tax*used/qty) AS v
      FROM paid WHERE units>0 AND used+units<=qty
    )
    SELECT coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',ordinal,'lineKey',position->>'lineKey',
      'originalPositionRef',position->>'originalPositionRef','quantity',units,'amountMinor',n+v,
      'vatRateBps',quote->'lines'->(ordinal::int-1)#>'{tax,vatRateBps}','netDeltaMinor',-n,
      'taxDeltaMinor',-v) ORDER BY ordinal),'[]'::jsonb) INTO positions FROM deltas;
    IF NOT remaining AND jsonb_array_length(positions)<>jsonb_array_length(requested) THEN
      RAISE EXCEPTION 'payment_refund_quantity_exceeded' USING ERRCODE='22023';
    END IF;
    IF remaining AND shipping>0 THEN
      positions := positions || jsonb_build_array(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery',
        'originalPositionRef',delivery->>'originalPositionRef','quantity',1,
        'amountMinor',shipping+(delivery->>'taxMinor')::bigint,
        'vatRateBps',least(10000,round((delivery->>'taxMinor')::numeric*10000/shipping)),
        'netDeltaMinor',-shipping,'taxDeltaMinor',-(delivery->>'taxMinor')::bigint));
    END IF;
    RETURN positions;
  END IF;
  IF shipping<0 OR charge IS DISTINCT FROM
    (SELECT sum(line_amount_minor)+shipping FROM public.commerce_order_items WHERE order_id=p_order_id) THEN
    RAISE EXCEPTION 'payment_refund_amount_mismatch' USING ERRCODE='22023';
  END IF;
  WITH previous AS (
    SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int) AS used,
      sum((p->>'amountMinor')::bigint) AS gross
    FROM jsonb_array_elements(p_prior) p GROUP BY 1
  ), physical AS (
    SELECT coalesce(source_line_ordinal,line_ordinal) AS ordinal,quantity,unit_amount_minor,
      sum(quantity) OVER (PARTITION BY coalesce(source_line_ordinal,line_ordinal) ORDER BY line_ordinal) AS last_unit
    FROM public.commerce_order_items WHERE order_id=p_order_id
  ), wanted AS (
    SELECT f.*,coalesce(h.used,0) AS used,coalesce(h.gross,0) AS gross,
      CASE WHEN remaining THEN max(last_unit) OVER (PARTITION BY f.ordinal)-coalesce(h.used,0)
        ELSE (t->>'quantity')::int END AS units
    FROM physical f LEFT JOIN previous h USING(ordinal)
    LEFT JOIN jsonb_array_elements(requested) t ON (t->>'sourceOrdinal')::int=f.ordinal
  ), shares AS (
    SELECT ordinal,units,gross,
      sum(unit_amount_minor*greatest(0,least(last_unit,used+units)-greatest(last_unit-quantity,used))) AS amount,
      (quote->'lines'->(ordinal-1)#>>'{tax,vatRateBps}')::int AS rate,
      CASE WHEN quote->'context' ? 'purchaseSelection'
        THEN quote#>'{context,purchaseSelection,lines}'->(ordinal-1)->>'lineKey' ELSE 'line:'||ordinal END AS line_key
    FROM wanted WHERE units>0 GROUP BY ordinal,units,gross,used HAVING used+units<=max(last_unit)
  ), deltas AS (
    SELECT *,round(gross*10000/(10000+rate))-round((gross+amount)*10000/(10000+rate)) AS net_delta FROM shares
    WHERE rate BETWEEN 0 AND 10000 AND nullif(line_key,'') IS NOT NULL
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',ordinal,'lineKey',line_key,
    'quantity',units,'amountMinor',amount,'vatRateBps',rate,'netDeltaMinor',net_delta,
    'taxDeltaMinor',-amount-net_delta) ORDER BY ordinal),'[]'::jsonb) INTO positions FROM deltas;
  IF NOT remaining AND jsonb_array_length(positions)<>jsonb_array_length(requested) THEN
    RAISE EXCEPTION 'payment_refund_quantity_exceeded' USING ERRCODE='22023';
  END IF;

  -- Delivery is refunded once, with the remaining balance. Follow invoice
  -- apportionment by VAT rate, including the all-merchandise-discounted and zero-minor cases.
  IF remaining AND shipping>0 THEN
    SELECT coalesce(sum((p->>'amountMinor')::bigint),0) INTO prior_delivery
      FROM jsonb_array_elements(p_prior) p WHERE p->>'sourceOrdinal'='0';
    IF prior_delivery=0 THEN
      WITH raw_weights AS (
        SELECT (quote->'lines'->(coalesce(source_line_ordinal,line_ordinal)-1)#>>'{tax,vatRateBps}')::int AS rate,
          sum(CASE WHEN charge>shipping THEN line_amount_minor ELSE coalesce(catalog_line_amount_minor,line_amount_minor) END) AS money_weight,
          sum(quantity) AS qty_weight
        FROM public.commerce_order_items WHERE order_id=p_order_id GROUP BY 1
      ), weights AS (
        SELECT rate,
          CASE WHEN sum(money_weight) OVER ()>0 THEN money_weight
            WHEN sum(qty_weight) OVER ()>0 THEN qty_weight
            ELSE 1 END AS weight
        FROM raw_weights
      ), base AS (
        SELECT rate,div(shipping*weight,sum(weight) OVER ()) AS part,mod(shipping*weight,sum(weight) OVER ()) AS rem
        FROM weights WHERE weight>0
      ), amounts AS (
        SELECT rate,part+CASE WHEN row_number() OVER (ORDER BY rem DESC,rate)<=shipping-sum(part) OVER () THEN 1 ELSE 0 END AS amount FROM base
      )
      SELECT positions || coalesce(jsonb_agg(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery:'||rate,
        'quantity',1,'amountMinor',amount,'vatRateBps',rate,'netDeltaMinor',-round(amount*10000/(10000+rate)),
        'taxDeltaMinor',round(amount*10000/(10000+rate))-amount) ORDER BY rate),'[]'::jsonb)
      INTO positions FROM amounts WHERE amount>0 AND rate BETWEEN 0 AND 10000;
    END IF;
  END IF;
  RETURN positions;
END;
$$;

-- Say what the store can pay for one return now. The panel, both refund commands,
-- the queue and the buyer's notice all read this answer. Only a stored link closes
-- a return, never a similar amount. A whole order that is fully refunded is the
-- one exception, because nothing is left to pay.
CREATE FUNCTION public.payment_return_refund(p_order uuid, p_return uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  approval public.commerce_return_requests;
  receipt public.commerce_return_receipts;
  balance jsonb;
  own jsonb;
  split boolean;
  whole boolean;
  linked record;
  matched boolean;
  candidates jsonb := '[]';
  answer text;
  target jsonb;
BEGIN
  SELECT * INTO approval FROM public.commerce_return_requests WHERE id=p_return AND order_id=p_order;
  IF approval.status IS DISTINCT FROM 'approved' OR approval.refund_mode IS NULL OR approval.refund_mode='none' THEN
    RETURN '{"state":"return_open"}';
  END IF;
  SELECT * INTO receipt FROM public.commerce_return_receipts WHERE return_request_id=p_return;
  IF receipt.return_request_id IS NULL THEN RETURN '{"state":"return_waiting"}'; END IF;
  balance := public.payment_order_refund_balance(p_order);
  SELECT r.id,r.status,r.amount_minor INTO linked FROM (
    SELECT id,status,amount_minor FROM public.payment_order_refund_requests
    UNION ALL SELECT id,'settled',amount_minor FROM public.payment_simulator_refunds
  ) r WHERE r.id=receipt.refund_id;
  -- Units by paid line. A line that was sold at several prices names no price
  -- for a part of it.
  SELECT jsonb_object_agg(x.ordinal,x.units),bool_or(x.items>1 AND x.units<x.paid),bool_and(x.units=x.paid)
    INTO own,split,whole FROM (
      SELECT coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal,count(*) AS items,sum(i.quantity) AS paid,
        coalesce(sum((receipt.quantities->>i.id::text)::int),0) AS units
      FROM public.commerce_order_items i WHERE i.order_id=p_order GROUP BY 1
    ) x;

  IF receipt.refund_id IS NOT NULL AND linked.status IS DISTINCT FROM 'refused' THEN
    answer := CASE WHEN linked.status IN ('pending','unknown') THEN linked.status
      WHEN linked.status='settled' AND balance->>'status'='confirmed' THEN 'refunded' ELSE 'review' END;
  ELSIF whole AND approval.refund_mode='full' THEN
    answer := CASE WHEN balance IS NULL THEN 'payable' WHEN balance->>'status' IS DISTINCT FROM 'confirmed' THEN 'review'
      WHEN balance->'remainingMinor'='0'::jsonb THEN 'refunded' ELSE 'payable' END;
    target := '{"kind":"remaining"}';
  ELSE
    -- Look at each refund by itself. When it covers more units of a returned line
    -- than the returns linked to it, only an operator can say what it paid for.
    WITH refund AS (
      SELECT r.* FROM (
        SELECT id,intent_id,status,amount_minor,positions,created_at FROM public.payment_order_refund_requests
        UNION ALL SELECT id,intent_id,'settled',amount_minor,positions,created_at FROM public.payment_simulator_refunds
      ) r JOIN public.commerce_settlement_intents i ON i.id=r.intent_id WHERE i.order_id=p_order AND r.status<>'refused'
    ), spare AS (
      SELECT r.id,r.status,r.amount_minor,r.created_at,line.units::int AS needed,
        coalesce((SELECT sum((p->>'quantity')::int) FROM jsonb_array_elements(r.positions) p WHERE p->>'sourceOrdinal'=line.ordinal),0)
        -coalesce((SELECT sum((h.quantities->>i.id::text)::int) FROM public.commerce_return_receipts h
          JOIN public.commerce_order_items i ON h.quantities ? i.id::text
          WHERE h.refund_id=r.id AND i.order_id=p_order AND coalesce(i.source_line_ordinal,i.line_ordinal)::text=line.ordinal),0) AS units
      FROM refund r CROSS JOIN jsonb_each_text(own) line(ordinal,units) WHERE line.units<>'0'
    ), found AS (
      SELECT id,status,amount_minor,created_at,bool_and(units>=needed) AS covers FROM spare GROUP BY 1,2,3,4 HAVING bool_or(units>0)
    )
    SELECT count(*)>0,coalesce(jsonb_agg(jsonb_build_object('refundId',id,'amountMinor',amount_minor,'createdAt',created_at)
      ORDER BY created_at,id) FILTER (WHERE covers AND status='settled'),'[]') INTO matched,candidates FROM found;
    answer := CASE WHEN matched THEN 'return_refund_found' WHEN split THEN 'return_items' ELSE 'payable' END;
    SELECT jsonb_build_object('kind','lines','lines',jsonb_agg(jsonb_build_object('sourceOrdinal',key::int,'quantity',value) ORDER BY key::int))
      INTO target FROM jsonb_each(own) WHERE value<>'0';
  END IF;
  RETURN jsonb_strip_nulls(jsonb_build_object('state',answer,'target',CASE WHEN answer='payable' THEN target END,
    'approvedMinor',CASE WHEN approval.refund_mode='partial' THEN approval.refund_amount_minor END,'refundId',receipt.refund_id,
    'refundedMinor',CASE WHEN linked.status='settled' THEN linked.amount_minor END,'refunds',candidates));
END;
$$;

-- The caller names the return. The documented key of a return names it as well,
-- so an earlier host and an adopter's own command get the same decision.
CREATE FUNCTION public.payment_return_refund_named(p_order uuid, p_key text, p_target jsonb)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT coalesce((p_target->>'returnRequestId')::uuid,(SELECT r.id FROM public.commerce_return_requests r
    WHERE r.order_id=p_order AND r.id::text=substring(lower(p_key) from '^return:([0-9a-f-]{36})(?::[0-9]+)?$')))
$$;

-- Decide a new payout. The caller holds the order lock, so this statement reads
-- every earlier decision. It returns the refused refund that the new one replaces.
CREATE FUNCTION public.payment_return_refund_claim(p_order uuid, p_return uuid, p_target jsonb, p_amount bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  decision jsonb;
BEGIN
  decision := public.payment_return_refund(p_order,p_return);
  IF decision->>'state'<>'payable' THEN
    RAISE EXCEPTION 'payment_refund_return_%',regexp_replace(decision->>'state','^return_','') USING ERRCODE='22023';
  -- The caller can name the items in any order. An item named twice still differs.
  ELSIF decision->'target' IS DISTINCT FROM jsonb_strip_nulls(p_target||jsonb_build_object('lines',
    (SELECT jsonb_agg(l ORDER BY (l->>'sourceOrdinal')::int) FROM jsonb_array_elements(p_target->'lines') l))) THEN
    RAISE EXCEPTION 'payment_refund_return_items' USING ERRCODE='22023';
  ELSIF (decision->>'approvedMinor')::bigint<>p_amount THEN
    RAISE EXCEPTION 'payment_refund_return_amount' USING ERRCODE='22023';
  END IF;
  RETURN (decision->>'refundId')::uuid;
END;
$$;

CREATE FUNCTION public.payment_return_refund_store(p_return uuid, p_before uuid, p_refund uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  -- Another level would decide on rows from before the order lock.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'payment_return_refund_requires_read_committed';
  END IF;
  UPDATE public.commerce_return_receipts SET refund_id=p_refund
    WHERE return_request_id=p_return AND refund_id IS NOT DISTINCT FROM p_before;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment_refund_return_changed' USING ERRCODE='22023'; END IF;
END;
$$;

-- An operator confirms that a settled refund paid for this return. No money moves.
CREATE FUNCTION public.payment_return_refund_link(p_return uuid, p_refund uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  parent uuid;
  decision jsonb;
  replay boolean;
BEGIN
  SELECT o.id INTO parent FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
    WHERE r.id=p_return FOR UPDATE OF o;
  decision := public.payment_return_refund(parent,p_return);
  replay := decision ? 'refundedMinor' AND decision->>'refundId'=p_refund::text;
  IF NOT replay THEN
    IF decision->>'state'<>'return_refund_found' THEN
      RAISE EXCEPTION 'payment_refund_return_%',regexp_replace(decision->>'state','^return_','') USING ERRCODE='22023';
    ELSIF NOT EXISTS (SELECT FROM jsonb_array_elements(decision->'refunds') f WHERE f->>'refundId'=p_refund::text) THEN
      RAISE EXCEPTION 'payment_refund_return_not_covered' USING ERRCODE='22023';
    END IF;
    PERFORM public.payment_return_refund_store(p_return,(decision->>'refundId')::uuid,p_refund);
    decision := public.payment_return_refund(parent,p_return);
  END IF;
  RETURN jsonb_build_object('orderId',parent,'refundId',p_refund,'amountMinor',decision->'refundedMinor',
    'approvedMinor',decision->'approvedMinor','replayed',replay);
END;
$$;

-- A simulated refund follows the same decision. The rest of this function is unchanged.
CREATE OR REPLACE FUNCTION public.payment_simulator_refund_request(
  p_order uuid, p_key text, p_target jsonb, p_refunded_minor bigint, p_amount_minor bigint
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  intent public.commerce_settlement_intents;
  receipt public.payment_simulator_refunds;
  held record;
  parts jsonb;
  returned bigint;
  amount bigint;
  at_time timestamptz;
  replay boolean := true;
  return_ref uuid;
  replaced uuid;
BEGIN
  IF nullif(btrim(p_key),'') IS NULL OR length(p_key) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'payment_refund_invalid_request' USING ERRCODE='22023';
  END IF;
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order AND status='settled' FOR UPDATE;
  IF jsonb_typeof(p_target)='object' THEN
    return_ref := public.payment_return_refund_named(p_order,p_key,p_target);
    p_target := p_target-'returnRequestId';
  END IF;
  SELECT * INTO receipt FROM public.payment_simulator_refunds WHERE intent_id=intent.id AND idempotency_key=p_key;
  IF receipt.id IS NOT NULL THEN
    IF receipt.target IS DISTINCT FROM p_target THEN
      RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
    ELSIF return_ref IS NOT NULL AND NOT EXISTS (SELECT FROM public.commerce_return_receipts h
      WHERE h.return_request_id=return_ref AND h.refund_id=receipt.id) THEN
      RAISE EXCEPTION 'payment_refund_return_refund_found' USING ERRCODE='22023';
    END IF;
  ELSE
    replay := false;
    IF intent.id IS NULL OR intent.channel_key<>'sandbox'
      OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
      OR EXISTS (SELECT FROM public.payment_provider_states s WHERE s.id=intent.id)
      OR NOT EXISTS (SELECT FROM public.payment_simulator_attempts a JOIN public.payment_simulator_observations e
        ON e.id=a.last_observation_id AND e.attempt_id=a.id WHERE a.settlement_intent_id=intent.id
          AND a.is_active AND a.state='captured' AND e.outcome='captured') THEN
      RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
    END IF;
    -- A purchase group that waits for activation or has its own refund keeps
    -- its own owner.
    IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR purchase.renewal_operation_id IS NOT NULL
      OR EXISTS (SELECT FROM public.subscription_purchase_groups g WHERE g.order_id=p_order
        AND (g.status<>'active' OR g.sandbox_refund IS NOT NULL)) THEN
      RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
    END IF;
    SELECT coalesce(sum(r.amount_minor),0) INTO returned FROM public.payment_simulator_refunds r WHERE r.intent_id=intent.id;
    parts := public.payment_order_refund_positions(p_order,p_target);
    SELECT sum((p->>'amountMinor')::bigint) INTO amount FROM jsonb_array_elements(parts) p;
    IF coalesce(amount,0)<=0 OR returned+amount>intent.amount_minor
      OR (p_target->>'kind'='remaining' AND returned+amount<>intent.amount_minor) THEN
      RAISE EXCEPTION 'payment_refund_balance_exceeded' USING ERRCODE='22023';
    END IF;
    -- The operator confirmed this amount on top of this earlier total.
    IF (returned,amount) IS DISTINCT FROM (p_refunded_minor,p_amount_minor) THEN
      RAISE EXCEPTION 'payment_refund_amount_changed' USING ERRCODE='22023';
    END IF;
    IF return_ref IS NOT NULL THEN
      replaced := public.payment_return_refund_claim(p_order,return_ref,p_target,amount);
    END IF;
    INSERT INTO public.payment_simulator_refunds(intent_id,idempotency_key,target,from_minor,amount_minor,positions)
      VALUES(intent.id,p_key,p_target,returned,amount,parts) RETURNING * INTO receipt;
    IF return_ref IS NOT NULL THEN PERFORM public.payment_return_refund_store(return_ref,replaced,receipt.id); END IF;
    IF returned+amount=intent.amount_minor THEN
      at_time := receipt.created_at;
      UPDATE public.commerce_orders SET status='refunded',refunded_at=at_time,updated_at=at_time WHERE id=p_order;
      -- As for a provider refund: goods that have not left are free again.
      FOR held IN SELECT id FROM public.fulfillment_inventory_reservations
        WHERE purchase_order_id=p_order AND status IN ('held','committed') ORDER BY id FOR UPDATE LOOP
        PERFORM public.fulfillment_release_purchase_reservation('payment-refund:'||held.id,held.id,
          CASE WHEN purchase.subscription_cycle_id IS NULL THEN 'one_time_order_refunded' ELSE 'subscription_activation_refunded' END,
          '{}'::jsonb,at_time);
      END LOOP;
    END IF;
  END IF;
  RETURN jsonb_build_object('id',receipt.id,'status','settled','amountMinor',receipt.amount_minor,
    'fromMinor',receipt.from_minor,'currency',intent.currency_code,'positions',receipt.positions,'replayed',replay);
END;
$$;

-- Whether the tax calculation of an order decided that its sale is not reported.
CREATE FUNCTION public.tax_calculation_order_exempt(p_order uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT FROM public.commerce_orders o JOIN public.tax_calculations t ON t.calculation_id=o.tax_calculation_id
    WHERE o.id=p_order AND public.tax_calculation_terminal_v1(t)->>'disposition'='skip')
$$;

CREATE OR REPLACE FUNCTION public.payment_order_refund(
  p_order_id uuid, p_key text, p_provider text, p_action text, p_target jsonb,
  p_event text, p_ref text, p_currencies text[]
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent public.commerce_settlement_intents;
  state public.payment_provider_states;
  attempt public.payment_provider_attempts;
  purchase public.commerce_orders;
  request public.payment_order_refund_requests;
  event public.payment_refund_evidence;
  operation text;
  confirmed_key text;
  refund jsonb;
  recorded bigint;
  observed bigint;
  increase bigint;
  pending boolean;
  parts jsonb;
  dispatch boolean := false;
  replay boolean := false;
  taxed boolean := p_action='reserve-taxed';
  return_ref uuid;
  replaced uuid;
BEGIN
  IF taxed THEN p_action := 'reserve'; END IF;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id;
  IF intent.id IS NULL OR p_action IS NULL OR p_action NOT IN ('reserve','accept','refuse','fail','absent','reconcile','external')
    OR nullif(btrim(p_key),'') IS NULL OR length(p_key) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'payment_refund_invalid_request' USING ERRCODE='22023';
  END IF;
  PERFORM public.payment_provider_lock_aggregate(intent.id);
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id;
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id;
  SELECT * INTO state FROM public.payment_provider_states WHERE id=intent.id FOR UPDATE;
  SELECT * INTO attempt FROM public.payment_provider_attempts WHERE id=state.active_attempt_id AND settlement_intent_id=intent.id;
  IF intent.status<>'settled' OR purchase.total_amount_minor<>intent.amount_minor OR purchase.currency_code<>intent.currency_code
    OR state.id IS NULL OR state.status NOT IN ('succeeded','partially_refunded','refunded')
    OR attempt.id IS NULL OR attempt.provider IS DISTINCT FROM p_provider OR nullif(btrim(attempt.provider_attempt_id),'') IS NULL
    OR attempt.currency<>intent.currency_code OR attempt.amount_minor<>intent.amount_minor THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
  END IF;
  -- Ingress commits before application. A signed dispute may still be
  -- awaiting review, e.g. when only part of the charge is disputed.
  IF purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL AND EXISTS (
    SELECT FROM public.payment_provider_attempt_evidence d
    WHERE d.settlement_intent_id=intent.id AND d.payment_attempt_id=attempt.id AND d.signature_verified
      AND d.event_type='payment.disputed' AND d.provider=p_provider AND d.provider_payment_id=attempt.provider_attempt_id
      AND d.payload->'livemode'='false'::jsonb
      AND d.payload->'providerAccountRef'=purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope,accountRef}') THEN
    RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023';
  END IF;
  IF p_action='reserve' AND jsonb_typeof(p_target)='object' THEN
    return_ref := public.payment_return_refund_named(p_order_id,p_key,p_target);
    p_target := p_target-'returnRequestId';
  END IF;
  SELECT * INTO request FROM public.payment_order_refund_requests WHERE intent_id=intent.id AND idempotency_key=p_key;
  IF request.id IS NOT NULL AND p_action IN ('reserve','external') AND request.target IS DISTINCT FROM p_target THEN
    RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
  END IF;
  -- A refund that an earlier version sent for this return waits for the operator.
  IF return_ref IS NOT NULL AND request.id IS NOT NULL AND request.status<>'refused' AND NOT EXISTS (
    SELECT FROM public.commerce_return_receipts h WHERE h.return_request_id=return_ref AND h.refund_id=request.id) THEN
    RAISE EXCEPTION 'payment_refund_return_refund_found' USING ERRCODE='22023';
  END IF;
  IF p_action IN ('external','reconcile') THEN
    SELECT r.* INTO event FROM public.payment_refund_evidence r
      JOIN public.payment_provider_attempt_evidence e ON e.id=r.source_evidence_id
      WHERE r.payment_intent_id=intent.id AND r.payment_attempt_id=attempt.id AND r.status='accepted'
        AND r.currency=intent.currency_code AND r.provider_reference=attempt.provider_attempt_id
        AND e.provider=p_provider AND e.provider_event_id=p_event AND e.event_type='payment.refunded'
        AND e.signature_verified AND e.processing_status='processed';
    IF event.id IS NULL THEN
      RAISE EXCEPTION 'payment_refund_evidence_required' USING ERRCODE='22023';
    END IF;
    SELECT coalesce(e.payload#>>'{openlupEvidence,refund,operationId}',e.provider_event_id),e.payload->>'refundIdempotencyKey',
      e.payload#>'{openlupEvidence,refund}'
      INTO operation,confirmed_key,refund
      FROM public.payment_provider_attempt_evidence e WHERE e.id=event.source_evidence_id;
    -- A full reversal has no refundedMoney. Only a refund of the entire
    -- original charge can represent that observation in the delta ledger.
    IF refund IS NOT NULL AND (
      jsonb_typeof(refund->'operationId')='string' AND btrim(refund->>'operationId')<>''
      AND refund#>'{originalPaymentMoney,amountMinor}'=to_jsonb(intent.amount_minor)
      AND refund#>>'{originalPaymentMoney,currency}'=intent.currency_code
      AND CASE
        WHEN refund->>'kind' IN ('event-delta','cumulative-snapshot') THEN
          refund->>'kind'=event.observation_kind
          AND refund#>'{refundedMoney,amountMinor}'=to_jsonb(event.amount_minor)
          AND refund#>>'{refundedMoney,currency}'=event.currency
        WHEN refund->>'kind'='full-reversal' THEN
          refund->>'reason'='refund' AND NOT (refund ? 'refundedMoney')
          AND event.observation_kind='event-delta' AND event.amount_minor=intent.amount_minor
        ELSE false
      END
    ) IS NOT TRUE THEN RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023'; END IF;
    increase := event.amount_minor;
    IF event.observation_kind='cumulative-snapshot' THEN
      SELECT increase-coalesce(max(amount_minor),0) INTO increase FROM public.payment_refund_evidence
        WHERE payment_intent_id=intent.id AND payment_attempt_id=attempt.id AND operation_id=event.operation_id
          AND status='accepted' AND amount_minor<event.amount_minor;
    END IF;
  END IF;
  IF request.id IS NOT NULL AND (p_action='reserve' OR (p_action IN ('reconcile','external') AND request.status='settled')) THEN
    IF event.id IS NOT NULL AND request.evidence_id IS DISTINCT FROM event.id THEN
      RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
    END IF;
    replay := true;
  ELSIF p_action IN ('accept','refuse') THEN
    IF request.id IS NULL OR (p_action='accept' AND nullif(btrim(p_ref),'') IS NULL) THEN
      RAISE EXCEPTION 'payment_refund_invalid_response' USING ERRCODE='22023';
    END IF;
    IF request.status='unknown' THEN
      UPDATE public.payment_order_refund_requests SET status=CASE WHEN p_action='accept' THEN 'pending' ELSE 'refused' END,
        provider_ref=p_ref WHERE id=request.id RETURNING * INTO request;
    END IF;
  ELSIF p_action='fail' THEN
    -- The provider accepted this refund and now reports that it failed. A signed
    -- refund event that waits, or that no settled refund explains, keeps the hold.
    IF request.id IS NULL OR nullif(btrim(p_ref),'') IS NULL THEN
      RAISE EXCEPTION 'payment_refund_invalid_response' USING ERRCODE='22023';
    END IF;
    IF request.status='pending' AND request.provider_ref=p_ref
      AND NOT EXISTS (SELECT FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=intent.id
        AND e.event_type='payment.refunded' AND e.signature_verified AND e.processing_status NOT IN ('processed','ignored'))
      AND coalesce((public.payment_refund_readback(intent.id)->>'refundCents')::bigint,0)<=(SELECT coalesce(sum(r.amount_minor),0)
        FROM public.payment_order_refund_requests r WHERE r.intent_id=intent.id AND r.status='settled') THEN
      UPDATE public.payment_order_refund_requests SET status='refused',provider_ref='failed:'||p_ref
        WHERE id=request.id RETURNING * INTO request;
    END IF;
  ELSIF p_action='absent' THEN
    -- A lookup that finds nothing can precede a dispatch that is still under
    -- way. Release the balance only after no such call can arrive any more.
    IF request.id IS NULL THEN RAISE EXCEPTION 'payment_refund_invalid_response' USING ERRCODE='22023'; END IF;
    IF request.status='unknown' AND request.created_at<clock_timestamp()-interval '1 hour' THEN
      UPDATE public.payment_order_refund_requests SET status='refused' WHERE id=request.id RETURNING * INTO request;
    END IF;
  ELSIF p_action='reconcile' THEN
    IF request.id IS NULL OR request.status NOT IN ('pending','unknown') OR request.amount_minor<>increase
      OR (CASE event.observation_kind
        WHEN 'event-delta' THEN p_ref IS DISTINCT FROM operation
          OR (request.provider_ref IS NOT NULL AND request.provider_ref<>operation)
          OR (request.status='unknown' AND confirmed_key IS DISTINCT FROM request.id::text)
        -- A running total names no single refund. Require the accepted refund
        -- and the exact step from the total before it to the total with it.
        ELSE request.status<>'pending' OR p_ref IS DISTINCT FROM request.provider_ref
          OR request.from_minor+request.amount_minor<>event.amount_minor
      END) THEN
      RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023';
    END IF;
    UPDATE public.payment_order_refund_requests SET status='settled',evidence_id=event.id,provider_ref=p_ref
      WHERE id=request.id RETURNING * INTO request;
  ELSE
    SELECT coalesce(sum(amount_minor) FILTER (WHERE status='settled'),0),coalesce(bool_or(status IN ('pending','unknown')),false)
      INTO recorded,pending FROM public.payment_order_refund_requests WHERE intent_id=intent.id;
    observed := coalesce((public.payment_refund_readback(intent.id)->>'refundCents')::bigint,0);
    -- The correction interval starts at the preceding verified snapshot.
    -- A later increment cannot consume a position before a missing allocation,
    -- even if the two increments happen to have identical amounts.
    IF purchase.metadata#>'{quoteSnapshot,quote,context,paymentScope}' IS NOT NULL THEN
      IF (p_action='external' AND (event.observation_kind IS DISTINCT FROM 'cumulative-snapshot'
        OR NOT EXISTS (SELECT FROM public.payment_provider_transitions x WHERE x.settlement_intent_id=intent.id
          AND x.payment_attempt_id=attempt.id AND x.provider_event_id=event.source_evidence_id
          AND x.transition_kind='refund' AND x.reason='state_changed')))
        OR public.payment_provider_capture_review_required(intent.id,attempt.id) THEN
        RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
      END IF;
      IF p_action='external' AND recorded+increase<>event.amount_minor THEN
        RAISE EXCEPTION 'payment_refund_increment_out_of_order' USING ERRCODE='22023';
      END IF;
    END IF;
    IF pending OR request.id IS NOT NULL OR observed>intent.amount_minor THEN
      RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
    END IF;
    IF p_action='reserve' THEN
      IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR state.status='refunded'
        OR (intent.currency_code=ANY(p_currencies)) IS NOT TRUE
        OR observed<>recorded OR (state.status='partially_refunded' AND observed=0)
        OR EXISTS (SELECT 1 FROM public.payment_provider_attempt_evidence e WHERE e.settlement_intent_id=intent.id
          AND e.event_type IN ('payment.refunded','payment.disputed') AND e.signature_verified
          AND e.processing_status NOT IN ('processed','ignored')) THEN
        RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
      END IF;
      -- Money must not leave before its tax can follow. The sale is recorded at
      -- the tax provider, and every earlier refund has its own reversal. A host
      -- that does not know this step cannot start such a refund.
      IF purchase.metadata#>'{quoteSnapshot,quote,taxIncluded}'='false'::jsonb
        AND purchase.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}' IS DISTINCT FROM 'offline_card'
        AND (NOT taxed OR public.payment_order_refund_tax(p_order_id)->>'state' IS DISTINCT FROM 'ready') THEN
        RAISE EXCEPTION 'payment_refund_tax_pending' USING ERRCODE='22023';
      END IF;
      dispatch := true;
    END IF;
    -- Another refund of a whole tax-exclusive order already has its full reversal.
    IF p_action='external' AND public.payment_order_refund_tax(p_order_id)->>'mode'='full' THEN
      RAISE EXCEPTION 'payment_refund_unsupported_order' USING ERRCODE='22023';
    END IF;
    parts := public.payment_order_refund_positions(p_order_id,p_target);
    SELECT sum((p->>'amountMinor')::bigint) INTO request.amount_minor FROM jsonb_array_elements(parts) p;
    IF coalesce(request.amount_minor,0)<=0 OR request.amount_minor+recorded>intent.amount_minor
      OR (p_target->>'kind'='remaining' AND request.amount_minor+recorded<>intent.amount_minor) THEN
      RAISE EXCEPTION 'payment_refund_balance_exceeded' USING ERRCODE='22023';
    END IF;
    IF p_action='external' AND (request.amount_minor<>increase OR recorded+increase>observed) THEN
      RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023';
    END IF;
    IF return_ref IS NOT NULL THEN
      replaced := public.payment_return_refund_claim(p_order_id,return_ref,p_target,request.amount_minor);
    END IF;
    INSERT INTO public.payment_order_refund_requests(intent_id,idempotency_key,target,status,from_minor,amount_minor,positions,evidence_id,provider_ref)
      VALUES(intent.id,p_key,p_target,CASE WHEN dispatch THEN 'unknown' ELSE 'settled' END,recorded,request.amount_minor,parts,event.id,
        CASE WHEN event.observation_kind='event-delta' THEN operation END)
      RETURNING * INTO request;
    IF return_ref IS NOT NULL THEN PERFORM public.payment_return_refund_store(return_ref,replaced,request.id); END IF;
  END IF;
  -- Verified event deltas are classified individually. When allocation of the
  -- last delta exactly exhausts capture, close through the existing aggregate
  -- transition so its order, release and notification duties remain atomic.
  IF NOT replay AND event.id IS NOT NULL AND state.status='partially_refunded'
    AND event.observation_kind='event-delta' AND request.from_minor+request.amount_minor=intent.amount_minor
    AND (public.payment_refund_readback(intent.id)->>'refundCents')::bigint=intent.amount_minor THEN
    PERFORM public.payment_refund_apply_result('order-refund-complete:'||request.id,intent.id,
      event.source_evidence_id,'refunded',event.created_at,NULL,NULL,NULL);
  END IF;
  RETURN jsonb_build_object('id',request.id,'status',request.status,'amountMinor',request.amount_minor,
    'fromMinor',request.from_minor,'currency',intent.currency_code,'positions',request.positions,
    'dispatch',dispatch,'providerPaymentRef',attempt.provider_attempt_id,'replayed',replay,'evidenceId',request.evidence_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.payment_order_refund_balance(p_order uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  intent public.commerce_settlement_intents;
  provider_status text;
  settled bigint;
  simulated bigint;
  tax_correction bigint;
  pending boolean;
  uncertain boolean;
  held boolean;
  observed jsonb;
  unmatched boolean;
  progress text;
  remaining bigint;
  positions jsonb;
  balances jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO intent FROM public.commerce_settlement_intents i
    WHERE i.status='settled' AND i.order_id=p_order;
  SELECT s.status INTO provider_status FROM public.payment_provider_states s WHERE s.id=intent.id;
  SELECT coalesce(sum(r.amount_minor) FILTER (WHERE r.status='settled'),0),
    bool_or(r.status='pending'),bool_or(r.status='unknown')
    INTO settled,pending,uncertain FROM public.payment_order_refund_requests r WHERE r.intent_id=intent.id;
  SELECT coalesce(sum(r.amount_minor),0) INTO simulated
    FROM public.payment_simulator_refunds r WHERE r.intent_id=intent.id;
  settled:=settled+simulated;
  SELECT EXISTS (SELECT FROM public.subscription_purchase_groups g
    WHERE g.order_id=p_order AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL) INTO held;
  observed:=public.payment_refund_readback(intent.id);
  -- Signed ingress may have committed even if application was refused.
  SELECT EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
    WHERE e.settlement_intent_id=intent.id AND e.signature_verified AND (e.event_type='payment.disputed'
      OR (e.event_type='payment.refunded' AND (observed->'providerEventIds' ? e.provider_event_id) IS NOT TRUE)))
    INTO unmatched;
  IF NOT (held OR settled>0 OR coalesce(pending,false) OR coalesce(uncertain,false) OR unmatched
    OR observed IS NOT NULL OR purchase.status='refunded'
    OR coalesce(provider_status IN ('partially_refunded','refunded','disputed'),false)) THEN RETURN NULL; END IF;

  IF purchase.renewal_operation_id IS NOT NULL OR unmatched OR uncertain OR intent.id IS NULL
    OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
    OR settled>intent.amount_minor OR settled-simulated<>coalesce((observed->>'refundCents')::bigint,0)
    OR (simulated>0 AND intent.channel_key<>'sandbox')
    OR (purchase.status='refunded' AND settled<>intent.amount_minor)
    OR (intent.channel_key<>'sandbox' AND provider_status IS DISTINCT FROM
      CASE WHEN settled=intent.amount_minor THEN 'refunded' WHEN settled>0 THEN 'partially_refunded' ELSE 'succeeded' END)
  THEN progress:='payment_review';
  ELSIF pending THEN progress:='payment_pending';
  ELSE
    progress:='confirmed';
    remaining:=intent.amount_minor-settled;
    IF held AND remaining>0 THEN
      positions:=public.payment_order_refund_positions(p_order,'{"kind":"remaining"}');
      IF remaining IS DISTINCT FROM (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(positions) p) THEN
        progress:='payment_review';
        remaining:=NULL;
      END IF;
    END IF;
  END IF;

  -- reversedMinor tracks gross money. Count only the tax deltas of
  -- settled positions acknowledged by this sale's reversal receipts.
  IF progress='confirmed' AND settled>0
    AND purchase.metadata#>'{quoteSnapshot,quote,context,taxPostingSnapshot}' IS NOT NULL THEN
    SELECT -sum((p->>'taxDeltaMinor')::bigint) INTO tax_correction
    FROM public.tax_transactions t
    JOIN public.payment_order_refund_requests r ON r.intent_id=intent.id AND r.status='settled'
      AND t.refund_posting->'reversals' ? r.id::text
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE t.order_id=p_order AND t.tax_calculation_id=purchase.tax_calculation_id
      AND (t.refund_posting->>'reversedMinor')::bigint=settled
      AND t.status=CASE WHEN settled=intent.amount_minor THEN 'reversed' ELSE 'committed' END
    HAVING sum((p->>'amountMinor')::bigint)=settled;
    -- A whole refund of an order without a selection has one full reversal.
    IF tax_correction IS NULL AND settled=intent.amount_minor
      AND public.payment_order_refund_tax(p_order)->>'mode'='full' THEN
      SELECT -sum((p->>'taxDeltaMinor')::bigint) INTO tax_correction
      FROM public.tax_transactions t
      JOIN public.payment_order_refund_requests r ON r.intent_id=intent.id AND r.status='settled' AND r.provider_ref IS NOT NULL
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE t.order_id=p_order AND t.tax_calculation_id=purchase.tax_calculation_id AND t.status='reversed'
      HAVING sum((p->>'amountMinor')::bigint)=settled;
    END IF;
    IF tax_correction IS NULL THEN
      progress:='tax_review';
      remaining:=NULL;
    END IF;
  END IF;

  IF held THEN
    SELECT jsonb_agg(jsonb_build_object('cadenceDays',g.cadence_days,'remainingMinor',
      CASE WHEN remaining IS NOT NULL THEN (SELECT coalesce(sum((p->>'amountMinor')::bigint),0)
        FROM jsonb_array_elements(positions) p WHERE (p->>'sourceOrdinal')::int=ANY(g.source_ordinals)) END)
      ORDER BY g.cadence_days) INTO balances
    FROM public.subscription_purchase_groups g WHERE g.order_id=p_order
      AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL;
  END IF;
  RETURN jsonb_build_object('status',progress,'remainingMinor',remaining,'currency',purchase.currency_code,
    'groups',coalesce(balances,'[]'::jsonb))
    || CASE WHEN tax_correction IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('taxCorrectionMinor',tax_correction) END;
END;
$$;

-- Link the pairs that the previous release already showed as settled: one received
-- return with a partial approval and one settled refund of the same units and amount.
UPDATE public.commerce_return_receipts h SET refund_id=pair.refund_id FROM (
  SELECT r.id AS return_id,count(*) OVER (PARTITION BY r.order_id,r.refund_amount_minor,line.units) AS returns,
    (SELECT CASE WHEN count(*)=1 THEN (array_agg(f.id))[1] END FROM (
      SELECT id,intent_id,amount_minor,positions FROM public.payment_order_refund_requests WHERE status='settled'
      UNION ALL SELECT id,intent_id,amount_minor,positions FROM public.payment_simulator_refunds
    ) f JOIN public.commerce_settlement_intents i ON i.id=f.intent_id
      WHERE i.order_id=r.order_id AND i.currency_code=o.currency_code AND f.amount_minor=r.refund_amount_minor
        AND line.units=(SELECT jsonb_object_agg(p->>'sourceOrdinal',p->'quantity') FROM jsonb_array_elements(f.positions) p)) AS refund_id
  FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
  JOIN public.commerce_return_receipts got ON got.return_request_id=r.id
  CROSS JOIN LATERAL (SELECT CASE WHEN bool_and(x.items=1 OR x.units=x.paid) THEN jsonb_object_agg(x.ordinal,x.units) END AS units FROM (
    SELECT coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal,count(*) AS items,sum(i.quantity) AS paid,
      sum((got.quantities->>i.id::text)::int) AS units
    FROM public.commerce_order_items i WHERE i.order_id=r.order_id GROUP BY 1 HAVING count(got.quantities->i.id::text)>0) x) line
  WHERE r.status='approved' AND r.refund_mode='partial'
) pair WHERE h.return_request_id=pair.return_id AND h.refund_id IS NULL AND pair.returns=1 AND pair.refund_id IS NOT NULL
  AND public.payment_order_refund_balance((SELECT order_id FROM public.commerce_return_requests WHERE id=pair.return_id))->>'status'='confirmed';

-- Link the payout that the previous release made for a returned whole order. Its
-- key names the return, so a repeat keeps its receipt. An operator confirms every
-- other earlier refund.
UPDATE public.commerce_return_receipts h SET refund_id=paid.id
FROM public.payment_order_refund_requests paid JOIN public.commerce_settlement_intents i ON i.id=paid.intent_id
  JOIN public.commerce_return_requests r ON r.order_id=i.order_id AND r.status='approved' AND r.refund_mode='full'
WHERE h.return_request_id=r.id AND h.refund_id IS NULL AND paid.status<>'refused'
  AND paid.idempotency_key='return:'||r.id AND paid.target='{"kind":"remaining"}';

REVOKE ALL ON FUNCTION public.payment_order_refund_tax(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_order_refund_corrections(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_return_refund(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_return_refund_named(uuid,text,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_return_refund_claim(uuid,uuid,jsonb,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_return_refund_store(uuid,uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_return_refund_link(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tax_calculation_order_exempt(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_tax(uuid),
    public.payment_order_refund_corrections(uuid),
    public.payment_return_refund(uuid,uuid),
    public.payment_return_refund_named(uuid,text,jsonb),
    public.payment_return_refund_claim(uuid,uuid,jsonb,bigint),
    public.payment_return_refund_store(uuid,uuid,uuid),
    public.payment_return_refund_link(uuid,uuid),
    public.tax_calculation_order_exempt(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_tax(uuid),
    public.payment_order_refund_corrections(uuid),
    public.payment_return_refund(uuid,uuid),
    public.payment_return_refund_named(uuid,text,jsonb),
    public.payment_return_refund_claim(uuid,uuid,jsonb,bigint),
    public.payment_return_refund_store(uuid,uuid,uuid),
    public.payment_return_refund_link(uuid,uuid),
    public.tax_calculation_order_exempt(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_tax(uuid),
    public.payment_order_refund_corrections(uuid),
    public.payment_return_refund(uuid,uuid),
    public.payment_return_refund_named(uuid,text,jsonb),
    public.payment_return_refund_claim(uuid,uuid,jsonb,bigint),
    public.payment_return_refund_store(uuid,uuid,uuid),
    public.payment_return_refund_link(uuid,uuid),
    public.tax_calculation_order_exempt(uuid) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_order_refund_tax(uuid),
    public.payment_order_refund_corrections(uuid),
    public.payment_return_refund(uuid,uuid),
    public.payment_return_refund_link(uuid,uuid),
    public.tax_calculation_order_exempt(uuid) TO service_role';
END IF; END; $$;
