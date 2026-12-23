-- An operator refund runs through the payment that was captured. Providers keep
-- their request ledger. The built-in simulator moves no money, so its refund
-- and the proof of it commit together here, never as a provider observation.
CREATE TABLE public.payment_simulator_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id uuid NOT NULL REFERENCES public.commerce_settlement_intents(id),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 8 AND 256),
  target jsonb NOT NULL,
  from_minor bigint NOT NULL CHECK (from_minor BETWEEN 0 AND 9007199254740991),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  positions jsonb NOT NULL CHECK (jsonb_typeof(positions)='array'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (intent_id,idempotency_key),
  UNIQUE (intent_id,from_minor)
);
ALTER TABLE public.payment_simulator_refunds ENABLE ROW LEVEL SECURITY;

-- Allocate a refund after the given earlier positions. The ledger passes the
-- settled ones. The price guard passes the ones it has already verified.
CREATE FUNCTION public.payment_order_refund_positions_after(p_order_id uuid, p_target jsonb, p_prior jsonb)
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
  delivery jsonb;
BEGIN
  SELECT metadata#>'{quoteSnapshot,quote}',total_amount_minor INTO quote,charge
    FROM public.commerce_orders WHERE id=p_order_id;
  IF quote->'taxIncluded'='false'::jsonb AND (quote#>>'{context,paymentChannel}'='offline_card' OR quote#>'{context,paymentScope}' IS NOT NULL) THEN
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
    OR (posting IS NOT NULL AND quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb)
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
      JOIN public.commerce_order_items o ON o.order_id=p_order_id AND o.line_ordinal=k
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

CREATE OR REPLACE FUNCTION public.payment_order_refund_positions(p_order_id uuid, p_target jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  prior jsonb;
BEGIN
  SELECT coalesce(jsonb_agg(p),'[]'::jsonb) INTO prior
  FROM public.commerce_settlement_intents i JOIN (
    SELECT intent_id,positions FROM public.payment_order_refund_requests WHERE status='settled'
    UNION ALL
    SELECT intent_id,positions FROM public.payment_simulator_refunds
  ) r ON r.intent_id=i.id CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
  WHERE i.order_id=p_order_id;
  RETURN public.payment_order_refund_positions_after(p_order_id,p_target,prior);
END;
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
BEGIN
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id;
  IF intent.id IS NULL OR p_action IS NULL OR p_action NOT IN ('reserve','accept','refuse','absent','reconcile','external')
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
  SELECT * INTO request FROM public.payment_order_refund_requests WHERE intent_id=intent.id AND idempotency_key=p_key;
  IF request.id IS NOT NULL AND p_action IN ('reserve','external') AND request.target IS DISTINCT FROM p_target THEN
    RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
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
      IF p_action<>'external' OR event.observation_kind IS DISTINCT FROM 'cumulative-snapshot'
        OR NOT EXISTS (SELECT FROM public.payment_provider_transitions x WHERE x.settlement_intent_id=intent.id
          AND x.payment_attempt_id=attempt.id AND x.provider_event_id=event.source_evidence_id
          AND x.transition_kind='refund' AND x.reason='state_changed')
        OR public.payment_provider_capture_review_required(intent.id,attempt.id) THEN
        RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
      END IF;
      IF recorded+increase<>event.amount_minor THEN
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
      dispatch := true;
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
    INSERT INTO public.payment_order_refund_requests(intent_id,idempotency_key,target,status,from_minor,amount_minor,positions,evidence_id,provider_ref)
      VALUES(intent.id,p_key,p_target,CASE WHEN dispatch THEN 'unknown' ELSE 'settled' END,recorded,request.amount_minor,parts,event.id,
        CASE WHEN event.observation_kind='event-delta' THEN operation END)
      RETURNING * INTO request;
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

CREATE OR REPLACE FUNCTION public.payment_order_refunds(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('status',r.status,'amountMinor',r.amount_minor,
    'currency',i.currency_code,'positions',(
      SELECT jsonb_agg(p-'originalPositionRef' ORDER BY n)
      FROM jsonb_array_elements(r.positions) WITH ORDINALITY AS parts(p,n)
    )) ORDER BY r.created_at,r.id)
  FROM public.commerce_settlement_intents i JOIN (
    SELECT id,intent_id,status,amount_minor,positions,created_at FROM public.payment_order_refund_requests
    UNION ALL
    SELECT id,intent_id,'settled',amount_minor,positions,created_at FROM public.payment_simulator_refunds
  ) r ON r.intent_id=i.id
  WHERE i.order_id=p_order_id AND r.status<>'refused'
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

CREATE OR REPLACE FUNCTION public.payment_order_refund_review_orders()
RETURNS TABLE (order_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
WITH candidates AS MATERIALIZED (
  SELECT o.id FROM public.commerce_orders o
  WHERE o.status='refunded'
    OR EXISTS (SELECT FROM public.subscription_purchase_groups g
      WHERE g.order_id=o.id AND g.status IN ('refund_required','refunded') AND g.sandbox_refund IS NULL)
    OR EXISTS (SELECT FROM public.commerce_settlement_intents i
      WHERE i.order_id=o.id AND i.status='settled' AND (
        EXISTS (SELECT FROM public.payment_order_refund_requests r
          WHERE r.intent_id=i.id AND r.status IN ('settled','pending','unknown'))
        OR EXISTS (SELECT FROM public.payment_simulator_refunds r WHERE r.intent_id=i.id)
        OR EXISTS (SELECT FROM public.payment_provider_states s
          WHERE s.id=i.id AND s.status IN ('partially_refunded','refunded','disputed'))
        OR EXISTS (SELECT FROM public.payment_provider_attempt_evidence e
          WHERE e.settlement_intent_id=i.id AND e.signature_verified
            AND e.event_type IN ('payment.disputed','payment.refunded'))
        OR EXISTS (SELECT FROM public.payment_refund_evidence r
          WHERE r.payment_intent_id=i.id AND r.status IN ('accepted','ignored'))))
)
SELECT c.id FROM candidates c
WHERE public.payment_order_refund_balance(c.id)->>'status'='payment_review';
$$;

-- The amount that an operator confirms, before anything is reserved.
CREATE FUNCTION public.payment_order_refund_preview(p_order uuid, p_target jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  intent public.commerce_settlement_intents;
  parts jsonb;
  returned bigint;
  amount bigint;
BEGIN
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order AND status='settled';
  IF intent.id IS NULL THEN RAISE EXCEPTION 'payment_refund_capture_unproven' USING ERRCODE='22023'; END IF;
  SELECT coalesce(sum((r->>'amountMinor')::bigint) FILTER (WHERE r->>'status'='settled'),0) INTO returned
    FROM jsonb_array_elements(coalesce(public.payment_order_refunds(p_order),'[]'::jsonb)) r;
  parts:=public.payment_order_refund_positions(p_order,p_target);
  SELECT coalesce(sum((p->>'amountMinor')::bigint),0) INTO amount FROM jsonb_array_elements(parts) p;
  IF returned+amount>intent.amount_minor
    OR (p_target->>'kind'='remaining' AND returned+amount<>intent.amount_minor) THEN
    RAISE EXCEPTION 'payment_refund_balance_exceeded' USING ERRCODE='22023';
  END IF;
  RETURN jsonb_build_object('refundedMinor',returned,'amountMinor',amount,'currency',intent.currency_code,
    'positions',(SELECT coalesce(jsonb_agg(p-'originalPositionRef' ORDER BY n),'[]'::jsonb)
      FROM jsonb_array_elements(parts) WITH ORDINALITY AS x(p,n)));
END;
$$;

-- Match an open request to a signed refund event that has already been applied.
-- The event can precede the provider's reply, so both sides call this read.
CREATE FUNCTION public.payment_order_refund_settle(p_order uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  request record;
  match record;
BEGIN
  SELECT r.*, a.provider, a.provider_attempt_id, a.id AS attempt_id, i.currency_code INTO request
    FROM public.commerce_settlement_intents i
    JOIN public.payment_provider_states s ON s.id=i.id
    JOIN public.payment_provider_attempts a ON a.id=s.active_attempt_id AND a.settlement_intent_id=i.id
    JOIN public.payment_order_refund_requests r ON r.intent_id=i.id AND r.status IN ('pending','unknown')
    WHERE i.order_id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT x.provider_event_id, CASE x.observation_kind WHEN 'cumulative-snapshot' THEN request.provider_ref ELSE x.operation END AS ref
    INTO match FROM (
      SELECT f.*, e.provider_event_id, e.payload->>'refundIdempotencyKey' AS confirmed,
        coalesce(e.payload#>>'{openlupEvidence,refund,operationId}',e.provider_event_id) AS operation
      FROM public.payment_refund_evidence f JOIN public.payment_provider_attempt_evidence e ON e.id=f.source_evidence_id
      WHERE f.payment_intent_id=request.intent_id AND f.payment_attempt_id=request.attempt_id AND f.status='accepted'
        AND e.provider=request.provider AND e.event_type='payment.refunded' AND e.signature_verified
        AND e.processing_status='processed'
        AND NOT EXISTS (SELECT FROM public.payment_order_refund_requests used WHERE used.evidence_id=f.id)
    ) x
    WHERE CASE x.observation_kind
      WHEN 'cumulative-snapshot' THEN request.status='pending' AND x.amount_minor=request.from_minor+request.amount_minor
      ELSE x.amount_minor=request.amount_minor
        AND (x.operation=request.provider_ref OR (request.provider_ref IS NULL AND x.confirmed=request.id::text)) END
    ORDER BY x.created_at LIMIT 1;
  IF FOUND THEN
    RETURN public.payment_order_refund(p_order,request.idempotency_key,request.provider,'reconcile',NULL,
      match.provider_event_id,match.ref,NULL) || jsonb_build_object('idempotencyKey',request.idempotency_key);
  END IF;
  RETURN jsonb_build_object('id',request.id,'status',request.status,'amountMinor',request.amount_minor,
    'fromMinor',request.from_minor,'currency',request.currency_code,'positions',request.positions,'dispatch',false,
    'providerPaymentRef',request.provider_attempt_id,'replayed',true,'evidenceId',NULL,
    'idempotencyKey',request.idempotency_key);
END;
$$;

-- One transaction: the lock, the allocation, the receipt and the order state.
-- A second click waits for the order lock and gets the first receipt.
CREATE FUNCTION public.payment_simulator_refund_request(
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
BEGIN
  IF nullif(btrim(p_key),'') IS NULL OR length(p_key) NOT BETWEEN 8 AND 256 THEN
    RAISE EXCEPTION 'payment_refund_invalid_request' USING ERRCODE='22023';
  END IF;
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order AND status='settled' FOR UPDATE;
  SELECT * INTO receipt FROM public.payment_simulator_refunds WHERE intent_id=intent.id AND idempotency_key=p_key;
  IF receipt.id IS NOT NULL THEN
    IF receipt.target IS DISTINCT FROM p_target THEN
      RAISE EXCEPTION 'payment_refund_idempotency_conflict' USING ERRCODE='23505';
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
    INSERT INTO public.payment_simulator_refunds(intent_id,idempotency_key,target,from_minor,amount_minor,positions)
      VALUES(intent.id,p_key,p_target,returned,amount,parts) RETURNING * INTO receipt;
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

-- An unrefunded simulator order passes unchanged. A refunded one needs receipts
-- that replay to the same positions without a gap and add up to the order
-- state. A refund recorded by hand has no receipt and stays refused.
CREATE FUNCTION public.catalog_price_setup_simulator_refund_verified(p_order uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale record;
  part public.payment_simulator_refunds;
  expected jsonb;
  prior jsonb := '[]';
  returned bigint := 0;
BEGIN
  SELECT i.id, i.amount_minor, o.status, o.paid_at, o.metadata->>'source' AS source INTO sale
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    WHERE o.id=p_order AND i.channel_key='sandbox';
  IF NOT FOUND THEN RETURN false; END IF;
  FOR part IN SELECT * FROM public.payment_simulator_refunds r WHERE r.intent_id=sale.id ORDER BY r.from_minor LOOP
    IF part.from_minor<>returned OR part.created_at<sale.paid_at THEN RETURN false; END IF;
    BEGIN
      expected := public.payment_order_refund_positions_after(p_order,part.target,prior);
    EXCEPTION WHEN SQLSTATE '22023' THEN RETURN false;
    END;
    IF part.positions IS DISTINCT FROM expected OR part.amount_minor IS DISTINCT FROM
      (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(expected) p) THEN RETURN false; END IF;
    prior := prior || expected;
    returned := returned+part.amount_minor;
  END LOOP;
  RETURN returned<=sale.amount_minor AND (returned=sale.amount_minor)=(sale.status='refunded')
    AND (returned=0 OR sale.source IS DISTINCT FROM 'admin_manual_refund');
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_provider_capture_verified(p_order uuid)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  sale record;
  part record;
  balance jsonb;
  quote jsonb;
  returned bigint := 0;
  expected jsonb;
  verified jsonb := '[]';
  matched integer := 0;
  transitions integer := 0;
  closes boolean;
  extra_events bigint;
BEGIN
  SELECT i.id AS intent, i.amount_minor AS total, i.currency_code AS currency,
    a.id AS attempt, a.provider, a.provider_attempt_id AS remote, s.payment_id, s.status,
    e.id AS capture, e.payload->'providerAccountRef' AS account, c.truth_id,
    o.status AS order_status, o.metadata#>'{quoteSnapshot,quote}' AS frozen
    INTO sale
    FROM public.payment_read_capture_time(p_order,NULL) c
    JOIN public.commerce_orders o ON o.id = c.order_id
    JOIN public.commerce_settlement_intents i ON i.id = c.intent_id AND i.order_id = o.id
    JOIN public.payment_provider_states s ON s.id = i.id AND s.target_kind = 'one_time_order'
    JOIN public.payment_provider_attempts a ON a.id = s.active_attempt_id
      AND a.settlement_intent_id = i.id AND a.payment_id = s.payment_id
    JOIN public.payment_provider_attempt_evidence e ON e.id = c.evidence_id AND e.payment_attempt_id = a.id
    JOIN public.payment_provider_transitions t ON t.settlement_intent_id = i.id
      AND t.payment_attempt_id = a.id AND t.provider_event_id = e.id
      AND t.transition_kind = 'business_result' AND t.reason = 'state_changed' AND t.to_status = 'succeeded'
    JOIN public.payment_provider_receipts r ON r.scope = 'commerce.payment_result.apply'
      AND r.status = 'completed' AND t.idempotency_key = r.idempotency_key || ':payment_result'
    JOIN public.payment_truth_events v ON v.id = c.truth_id AND v.ingest_idempotency_key = r.idempotency_key || ':truth'
    WHERE v.event_fingerprint = encode(sha256(convert_to(jsonb_build_object(
        'eventId',e.id,'intentId',i.id,'attemptId',a.id,'outcome','captured')::text,'UTF8')),'hex')
      AND o.id = p_order AND c.kind = 'authoritative' AND c.route = 'signed_webhook' AND c.payment_mode = 'test'
      AND c.captured_at = o.paid_at AND t.occurred_at = c.captured_at AND e.processed_at IS NOT NULL
      AND i.channel_key = c.provider AND s.provider = c.provider AND a.provider = c.provider
      AND s.provider_payment_id = a.provider_attempt_id AND btrim(a.provider_attempt_id) <> ''
      AND s.status IN ('succeeded','partially_refunded','refunded') AND s.payment_status = s.status AND a.status = 'succeeded'
      AND (a.amount_minor,a.currency) = (i.amount_minor,i.currency_code)
      AND (e.amount_minor,e.currency) = (i.amount_minor,i.currency_code)
      AND a.request_payload @> jsonb_build_object('clientId',o.client_id,'orderRef',o.id,
        'mode','test','purpose','initial','orderMode','one_time','amountMinor',i.amount_minor,'currency',i.currency_code)
      AND NOT a.request_payload ? 'paymentScope'
      AND r.response_payload->'paymentResult' = jsonb_build_object('paymentIntentId',i.id,'paymentAttemptId',a.id,
        'paymentId',s.payment_id,'orderId',o.id,'status','succeeded','kind','state_changed',
        'idempotencyKey',r.idempotency_key,'replayed',false)
      -- A later read can disagree without changing settled truth. Neither
      -- reconciliation store guarantees a verified account and captured money.
      AND NOT EXISTS (SELECT FROM public.payment_truth_reconciliation_evidence x WHERE x.event_id = c.truth_id)
      AND NOT EXISTS (
        SELECT FROM public.payment_provider_reconciliation_runs x
        WHERE x.payment_intent_id = i.id OR x.payment_attempt_id = a.id
          OR (x.provider = a.provider AND x.provider_payment_id = a.provider_attempt_id)
      )
      AND NOT EXISTS (SELECT FROM public.payment_truth_events x WHERE x.settlement_intent_id = i.id AND x.id <> c.truth_id)
      AND NOT EXISTS (SELECT FROM public.payment_provider_attempts x WHERE x.settlement_intent_id = i.id AND x.id <> a.id);
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT count(*) INTO extra_events FROM public.payment_provider_attempt_evidence x
    WHERE x.id <> sale.capture AND (x.settlement_intent_id = sale.intent OR x.payment_attempt_id = sale.attempt
      OR (x.provider = sale.provider AND x.provider_payment_id = sale.remote));
  balance := public.payment_order_refund_balance(p_order);
  IF sale.status = 'succeeded' THEN
    RETURN balance IS NULL AND extra_events = 0 AND NOT sale.frozen->'context' ? 'purchaseSelection';
  END IF;

  -- Only direct gross purchases have this proof. Never infer an allocation
  -- from the order total or a return.
  quote := sale.frozen;
  IF balance->>'status' IS DISTINCT FROM 'confirmed'
    OR (sale.order_status = 'refunded') IS DISTINCT FROM (sale.status = 'refunded')
    OR quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
    OR (quote->'context' ? 'purchaseSelection' AND quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb)
    OR quote->'context' ?| ARRAY['bundleSelection','bundleAllocations','taxPostingSnapshot']
  THEN RETURN false; END IF;

  -- A settled request uniquely owns its refund evidence, which in turn
  -- uniquely owns the signed event. Require the exact attempt and account.
  FOR part IN
    SELECT r.*, e.id AS event_id, e.provider_event_id, e.source_evidence->>'observedAt' AS observed_at,
      f.created_at AS evidence_at, f.observation_kind AS kind
    FROM public.payment_order_refund_requests r
    JOIN public.payment_refund_evidence f ON f.id = r.evidence_id AND f.status = 'accepted'
      AND f.event_id = sale.truth_id AND f.payment_intent_id = sale.intent AND f.payment_attempt_id = sale.attempt
      AND f.provider_reference = sale.remote AND f.currency = sale.currency
      AND f.amount_minor = CASE f.observation_kind WHEN 'event-delta' THEN r.amount_minor ELSE r.from_minor + r.amount_minor END
    JOIN public.payment_provider_attempt_evidence e ON e.id = f.source_evidence_id
      AND e.settlement_intent_id = sale.intent AND e.payment_attempt_id = sale.attempt
      AND e.provider = sale.provider AND e.provider_payment_id = sale.remote
      AND (f.observation_kind = 'cumulative-snapshot' OR e.provider_event_id = f.operation_id)
      AND e.received_via = 'payment.control.v0' AND e.processed_at IS NOT NULL
      AND e.signature_verified AND e.event_type = 'payment.refunded' AND e.processing_status = 'processed'
      -- Verified ingress carries the original charge at the top level.
      AND e.amount_minor = sale.total AND e.currency = sale.currency
      AND e.payload @> jsonb_build_object('providerPaymentId',sale.remote,'amountMinor',sale.total,'currency',sale.currency,
        'openlupEvidence',jsonb_build_object('kind','money','outcome','refunded','provider',sale.provider,
          'providerEventId',e.provider_event_id,'providerPaymentRef',sale.remote,'fingerprint',e.event_fingerprint,
          'money',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency)))
      AND e.event_fingerprint IS NOT NULL AND e.source_evidence @> jsonb_build_object(
        'sourceKind','accepted_event','sourceReference',e.provider_event_id,'observedStatus',e.event_type,
        'observedAt',e.payload#>'{openlupEvidence,providerOccurredAt}')
      AND (NOT e.payload ? 'refundIdempotencyKey' OR e.payload->'refundIdempotencyKey' = to_jsonb(r.id))
      AND e.payload->'livemode' = 'false'::jsonb AND e.payload->'providerAccountRef' = sale.account
      -- The ledger also records a whole refund as one delta. Its signed
      -- full-reversal envelope has no refundedMoney and cannot cover a partial.
      AND CASE f.observation_kind WHEN 'cumulative-snapshot' THEN
        e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','cumulative-snapshot','operationId',f.operation_id,
          'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency),
          'refundedMoney',jsonb_build_object('amountMinor',f.amount_minor,'currency',sale.currency))
      ELSE (
        e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','event-delta','operationId',r.provider_ref,
          'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency),
          'refundedMoney',jsonb_build_object('amountMinor',r.amount_minor,'currency',sale.currency))
        OR (r.from_minor = 0 AND r.amount_minor = sale.total
          AND e.payload#>'{openlupEvidence,refund}' = jsonb_build_object('kind','full-reversal','reason','refund',
            'operationId',r.provider_ref,'originalPaymentMoney',jsonb_build_object('amountMinor',sale.total,'currency',sale.currency)))
      ) END
    WHERE r.intent_id = sale.intent AND r.status = 'settled' AND nullif(btrim(r.provider_ref),'') IS NOT NULL
    ORDER BY r.from_minor
  LOOP
    IF part.from_minor <> returned THEN RETURN false; END IF;
    returned := returned + part.amount_minor;
    -- Ingress classifies each delta on its own. If several deltas exhaust the
    -- charge, reconciliation closes the order with the same event a second time.
    closes := returned = sale.total AND part.from_minor > 0 AND part.kind = 'event-delta';
    IF (SELECT count(*) FROM (VALUES
          ('provider-webhook:' || sale.provider || ':' || part.provider_event_id || ':apply',
            CASE WHEN part.from_minor = 0 THEN 'succeeded' ELSE 'partially_refunded' END,
            CASE WHEN part.amount_minor = sale.total OR (part.kind = 'cumulative-snapshot' AND returned = sale.total)
              THEN 'refunded' ELSE 'partially_refunded' END,
            part.observed_at::timestamptz),
          (CASE WHEN closes THEN 'order-refund-complete:' || part.id END,
            'partially_refunded','refunded',part.evidence_at)
        ) AS step(key,prior,result,at_time)
        JOIN public.payment_provider_transitions t ON t.idempotency_key = step.key || ':payment_result'
          AND t.settlement_intent_id = sale.intent AND t.payment_attempt_id = sale.attempt
          AND t.provider_event_id = part.event_id AND t.transition_kind = 'refund' AND t.reason = 'state_changed'
          AND t.from_status = step.prior AND t.to_status = step.result AND t.occurred_at = step.at_time
        JOIN public.payment_provider_receipts receipt ON receipt.scope = 'commerce.payment_result.apply'
          AND receipt.status = 'completed' AND receipt.idempotency_key = step.key
          AND receipt.response_payload->'paymentResult' = jsonb_build_object('paymentIntentId',sale.intent,
            'paymentAttemptId',sale.attempt,'paymentId',sale.payment_id,'orderId',p_order,
            'status',step.result,'kind','state_changed','idempotencyKey',step.key,'replayed',false)
      ) <> 1 + closes::integer THEN RETURN false; END IF;
    transitions := transitions + 1 + closes::integer;

    -- Replay each interval through the ledger's own allocation, starting from
    -- the positions of the intervals before it.
    IF part.target->>'kind' NOT IN ('remaining','lines') THEN RETURN false; END IF;
    BEGIN
      expected := public.payment_order_refund_positions_after(p_order,part.target,verified);
    EXCEPTION WHEN SQLSTATE '22023' THEN RETURN false;
    END;
    IF part.positions IS DISTINCT FROM expected OR part.amount_minor IS DISTINCT FROM
      (SELECT sum((p->>'amountMinor')::bigint) FROM jsonb_array_elements(expected) p)
    THEN RETURN false; END IF;
    verified := verified || expected;
    matched := matched + 1;
  END LOOP;
  -- Reject unmatched ingress, duplicate allocations, gaps and open reversals.
  RETURN COALESCE(matched = extra_events AND returned BETWEEN 1 AND sale.total
    AND transitions = (SELECT count(*) FROM public.payment_provider_transitions t
      WHERE t.settlement_intent_id = sale.intent AND t.transition_kind IN ('refund','dispute'))
    AND (returned = sale.total) = (sale.status = 'refunded')
    AND balance @> jsonb_build_object('remainingMinor',sale.total - returned,'currency',sale.currency)
    AND public.payment_refund_readback(sale.intent) @> jsonb_build_object('refundCents',returned,'currency',sale.currency), false);
EXCEPTION WHEN data_exception THEN RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION public.catalog_price_setup_order_protection_verified(
  p_order_id uuid, p_claims jsonb, p_truth jsonb, p_acquisition jsonb
) RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o record;
  receipt record;
  intent record;
  settlement record;
  capture record;
  snapshot jsonb;
  quote jsonb;
  draft jsonb;
  context jsonb;
  submit jsonb;
  review jsonb;
  canonical_review text;
  shipping_terms jsonb;
  money jsonb;
  mode text;
  direct_subscription boolean;
  disclosure jsonb;
  subtotal numeric;
  product_discount numeric;
  shipping_discount numeric;
  shipping bigint;
  allocation_fingerprint text;
BEGIN
  SELECT id, client_id, metadata, catalog_acceptance, catalog_receipt_key, subscription_cycle_id,
    renewal_operation_id, recreated_from_order_id, recovery_root_order_id, created_at, paid_at,
    status, currency_code, total_amount_minor
  INTO o FROM public.commerce_orders WHERE id = p_order_id;
  IF NOT FOUND OR NOT COALESCE(isfinite(o.paid_at), false) OR o.status NOT IN ('paid','fulfillment_pending','fulfilled','refunded')
    OR o.catalog_acceptance IS NOT NULL OR o.renewal_operation_id IS NOT NULL
    OR o.recreated_from_order_id IS NOT NULL OR o.recovery_root_order_id IS NOT NULL
    OR o.metadata ? 'renewalOperationId' THEN RETURN false; END IF;

  snapshot := o.metadata->'quoteSnapshot';
  quote := snapshot->'quote';
  draft := o.metadata->'orderDraftSnapshot';
  context := draft->'context';
  submit := o.metadata->'catalogAdmissionSubmit';
  mode := context->>'mode';
  IF snapshot->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR draft->>'contractVersion' IS DISTINCT FROM 'commerce.v0'
    OR draft->>'source' IS DISTINCT FROM 'commerce.order_draft.bff.v0'
    OR draft->>'status' IS DISTINCT FROM 'draft'
    OR draft->>'paymentStatus' IS DISTINCT FROM 'not_started'
    OR jsonb_typeof(context) IS DISTINCT FROM 'object' OR context IS DISTINCT FROM quote->'context'
    OR NOT COALESCE(mode IN ('one_time', 'subscription'), false)
    OR NOT COALESCE(context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v1","promotionEngineVersion":"promotion-engine.v1"}'
      OR context->'pricingPolicy' @> '{"offerPolicyVersion":"commerce.offer-policy.v2","promotionEngineVersion":"promotion-engine.v2"}', false)
    OR context ? 'renewalOperationId'
    OR o.currency_code IS NULL OR quote->>'currency' IS DISTINCT FROM o.currency_code
    OR draft->>'currency' IS DISTINCT FROM o.currency_code
    OR jsonb_typeof(draft->'lines') IS DISTINCT FROM 'array' OR draft->'lines' IS DISTINCT FROM quote->'lines'
    OR jsonb_typeof(draft->'discounts') IS DISTINCT FROM 'array' OR draft->'discounts' IS DISTINCT FROM quote->'discounts'
    OR NOT COALESCE(o.total_amount_minor BETWEEN 1 AND 2147483647, false) THEN RETURN false; END IF;

  SELECT idempotency_key, request_fingerprint, response_payload, created_at, count(*) OVER() AS copies
  INTO receipt FROM public.commerce_order_draft_receipts
  WHERE order_id = o.id AND invalidated_at IS NULL LIMIT 1;
  IF NOT FOUND OR receipt.copies <> 1 OR receipt.created_at IS DISTINCT FROM o.created_at
    OR receipt.idempotency_key LIKE 'checkout-recovery-recreate:%'
    OR (o.catalog_receipt_key IS NOT NULL AND o.catalog_receipt_key <> receipt.idempotency_key)
    OR receipt.request_fingerprint IS DISTINCT FROM md5(snapshot::text || '|' || draft::text || '|' || COALESCE(o.client_id::text, ''))
    OR receipt.response_payload IS DISTINCT FROM jsonb_build_object('contractVersion','commerce.v0',
      'orderDraft',jsonb_build_object('orderId','order_' || o.id::text, 'status','draft', 'paymentStatus','not_started',
        'idempotencyKey',receipt.idempotency_key, 'quoteSnapshot',snapshot, 'replayed',false))
    OR NOT public.catalog_admission_submit_valid(submit, o.client_id, receipt.idempotency_key) THEN RETURN false; END IF;
  direct_subscription := mode = 'subscription' AND NOT context ? 'acquisitionTerms';
  -- The selection review is frozen by the trusted checkout after verification.
  -- Reuse the draft validator without consulting current bundle prices.
  IF mode = 'one_time' THEN
    IF context ? 'subscriptionAcceptanceDigest' OR o.subscription_cycle_id IS NOT NULL
      OR context ?| ARRAY['acquisitionTerms','starterPack','starterRenewalTerms','renewalTerms'] THEN RETURN false; END IF;
    IF context ?| ARRAY['purchaseSelection','bundleAllocations','bundleSelection','selectionAcceptanceDigest'] THEN
      IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
        OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR jsonb_typeof(submit->'acceptanceTokenDigest') IS DISTINCT FROM 'string'
        OR jsonb_typeof(submit->'submitDigest') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
      BEGIN
        -- Match the host's original submit and preserve absent versus null selection fields.
        SELECT jsonb_build_array('selection-acceptance.v1', submit - 'legacyReviewEvidence', jsonb_object_agg(key,value))
        INTO review FROM jsonb_each(context) WHERE key IN ('purchaseSelection','bundleSelection','bundleAllocations');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'selectionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
        IF public.commerce_checkout_purchase_selection_v2(snapshot,draft) IS NULL THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF context ? 'promotionAcceptanceDigest' THEN
      IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
        OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR NOT COALESCE(submit->>'acceptanceTokenDigest' ~ '^[0-9a-f]{64}$', false)
        OR NOT COALESCE(submit->>'submitDigest' ~ '^[0-9a-f]{64}$', false)
        OR NOT COALESCE(context->>'promotionDigest' ~ '^[0-9a-f]{64}$', false)
        OR NULLIF(draft#>>'{discounts,0,code}', '') IS NULL
        OR jsonb_array_length(draft->'discounts') <> 1
        OR context->'promoCodes' IS DISTINCT FROM jsonb_build_array(draft#>'{discounts,0,code}')
        OR draft#>>'{discounts,0,appliesTo}' IS DISTINCT FROM 'order_total'
      THEN RETURN false; END IF;
      BEGIN
        review := jsonb_build_array('promotion-acceptance.v1', submit - 'legacyReviewEvidence',
          context - 'promotionAcceptanceDigest');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'promotionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF submit->'acceptanceTokenDigest' IS DISTINCT FROM 'null'::jsonb THEN RETURN false;
    END IF;
  END IF;

  IF NOT (SELECT count(*) = 1 AND bool_and(e.idempotency_key IS NOT DISTINCT FROM receipt.idempotency_key
    AND e.created_at = o.created_at
    AND (e.metadata->>'boundary') IS NOT DISTINCT FROM 'commerce_create_order_draft_with_outbox'
    AND ((NOT direct_subscription AND (mode <> 'one_time'
        OR NOT context ?| ARRAY['purchaseSelection','promotionAcceptanceDigest']))
      OR e.payload IS NOT DISTINCT FROM jsonb_build_object('orderId','order_' || o.id::text,'orderUuid',o.id,
        'quoteSnapshot',snapshot,'orderDraftSnapshot',draft)
      OR (e.payload = '{}'::jsonb AND e.status IN ('processed','discarded')
        AND e.metadata->>'retentionCompactedBy' = 'commerce_outbox_compact_terminal'
        AND e.metadata->>'retentionCompactedStatus' = e.status::text
        AND e.metadata->>'retentionCompactedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND isfinite(public.commerce_checkout_recovery_try_timestamptz(e.metadata->>'retentionCompactedAt')))) IS TRUE)
    FROM public.outbox_events e
    WHERE e.aggregate_type = 'commerce_order' AND e.aggregate_id = o.id AND e.event_type = 'commerce.order_draft.created')
  THEN RETURN false; END IF;

  IF mode = 'subscription' THEN
    IF context#>>'{pricingPolicy,promotionEngineVersion}' IS DISTINCT FROM 'promotion-engine.v2'
      OR context->>'acquisitionCapability' IS DISTINCT FROM 'subscription-acquisition.v1'
    THEN RETURN false; END IF;
    IF direct_subscription THEN
      -- A plain checkout has no promotion token. The host freezes the disclosure
      -- it verified, including the schedule and legal revisions, with this submit.
      disclosure := context->'termsDisclosure';
      IF p_acquisition IS NOT NULL OR p_claims IS DISTINCT FROM '[]'::jsonb
        OR draft->'discounts' IS DISTINCT FROM '[]'::jsonb OR draft->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
        OR context->'promoCodes' IS DISTINCT FROM '[]'::jsonb
        OR context ?| ARRAY['starterPack','starterRenewalTerms','renewalTerms','purchaseSelection','bundleSelection',
          'bundleAllocations','selectionAcceptanceDigest','renewalGroups','recurringBindings','recurringReview']
        OR submit->'acceptanceTokenDigest' IS DISTINCT FROM 'null'::jsonb
        OR jsonb_typeof(submit->'submitDigest') IS DISTINCT FROM 'string'
        OR NOT COALESCE(context->>'renewalScheduleRevision' ~ '^[0-9a-f]{64}$', false)
        OR NULLIF(btrim(context->>'renewalLegalRevision'),'') IS NULL
        OR disclosure->>'disclosureVersion' IS DISTINCT FROM
          'rosca-arl-v1:' || (context->>'renewalScheduleRevision') || ':' || (context->>'renewalLegalRevision')
        OR disclosure->>'pricingMode' IS DISTINCT FROM 'gross_fixed'
      THEN RETURN false; END IF;
      BEGIN
        review := jsonb_build_array('subscription-acceptance.v1', submit - 'legacyReviewEvidence',
          context - 'subscriptionAcceptanceDigest');
        canonical_review := public.catalog_publication_canonical(review,0);
        IF canonical_review::jsonb IS DISTINCT FROM review
          OR context->'subscriptionAcceptanceDigest' IS DISTINCT FROM
            to_jsonb(encode(sha256(convert_to(canonical_review,'UTF8')), 'hex'))
        THEN RETURN false; END IF;
      EXCEPTION WHEN data_exception OR check_violation THEN RETURN false;
      END;
    ELSIF context ? 'subscriptionAcceptanceDigest'
      OR NOT COALESCE(submit->>'acceptanceTokenDigest' ~ '^[0-9a-f]{64}$', false)
      OR p_acquisition->>'kind' IS DISTINCT FROM 'v2_standalone'
      OR context->'acquisitionTerms' IS DISTINCT FROM
        (p_acquisition - ARRAY['kind','legacyPairCount','standaloneCount','nextBoundaryAt'])
    THEN RETURN false; END IF;
  END IF;

  BEGIN
    money := public.catalog_price_setup_order_inputs(o.id);
  EXCEPTION WHEN SQLSTATE '55000' THEN
    IF SQLERRM <> 'catalog_price_setup_native_order_domain_unverified' THEN RAISE; END IF;
    RETURN false;
  END;
  IF NOT public.catalog_price_setup_frozen_order_money_matches(money, draft->'totals', o.currency_code)
    OR NOT public.catalog_price_setup_frozen_order_money_matches(money, quote, o.currency_code)
    OR draft->'taxIncluded' IS DISTINCT FROM quote->'taxIncluded'
    OR draft#>'{totals,netTotal}' IS DISTINCT FROM quote->'netTotal'
    OR draft#>'{totals,taxTotal}' IS DISTINCT FROM quote->'taxTotal'
  THEN RETURN false; END IF;

  -- Validate JSON amounts before arithmetic or typed expansion.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'lines') l(line)
    CROSS JOIN LATERAL (VALUES (line->'quantity', 1),
      (line#>'{unitPriceGross,amountMinor}', 0), (line#>'{lineSubtotalGross,amountMinor}', 0)
    ) AS field(value, minimum)
    WHERE NOT COALESCE(CASE WHEN jsonb_typeof(value) = 'number'
      THEN value::numeric BETWEEN minimum AND 2147483647 AND trunc(value::numeric) = value::numeric END, false)
      OR jsonb_typeof(line->'sku') IS DISTINCT FROM 'string' OR line->>'sku' = ''
      OR line#>>'{unitPriceGross,currency}' IS DISTINCT FROM o.currency_code
      OR line#>>'{lineSubtotalGross,currency}' IS DISTINCT FROM o.currency_code)
    OR EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d(discount)
      WHERE jsonb_typeof(discount->'promotionId') IS DISTINCT FROM 'string' OR discount->>'promotionId' = ''
        OR NOT COALESCE(discount->>'appliesTo' IN ('order_total','shipping'), false)
        OR NOT COALESCE(CASE WHEN jsonb_typeof(discount->'amountOffMinor') = 'number'
          THEN (discount->'amountOffMinor')::numeric BETWEEN 1 AND 2147483647
            AND trunc((discount->'amountOffMinor')::numeric) = (discount->'amountOffMinor')::numeric END, false))
  THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(draft->'discounts') d
    GROUP BY d->>'promotionId' HAVING count(*) <> 1) THEN RETURN false; END IF;

  SELECT sum((line#>'{lineSubtotalGross,amountMinor}')::numeric) INTO subtotal
  FROM jsonb_array_elements(draft->'lines') l(line);
  SELECT COALESCE(sum((d->'amountOffMinor')::numeric) FILTER (WHERE d->>'appliesTo' = 'order_total'), 0),
    COALESCE(sum((d->'amountOffMinor')::numeric) FILTER (WHERE d->>'appliesTo' = 'shipping'), 0)
  INTO product_discount, shipping_discount FROM jsonb_array_elements(draft->'discounts') d;
  shipping := (money->>'shipping')::bigint;
  IF to_jsonb(subtotal) IS DISTINCT FROM money->'subtotal'
    OR to_jsonb(product_discount) IS DISTINCT FROM money->'discount'
    OR to_jsonb(shipping_discount) IS DISTINCT FROM money->'shippingDiscount'
    OR subtotal - product_discount + shipping - shipping_discount <> o.total_amount_minor
  THEN RETURN false; END IF;

  shipping_terms := context->'shippingTerms';
  IF shipping_terms IS NOT NULL THEN
    IF jsonb_typeof(shipping_terms) IS DISTINCT FROM 'object'
      OR shipping_terms - ARRAY['version','currency','flatMinor','freeThresholdMinor'] <> '{}'::jsonb
      OR shipping_terms->>'version' IS DISTINCT FROM 'shipping-threshold.v1'
      OR shipping_terms->>'currency' IS DISTINCT FROM o.currency_code
      OR EXISTS (SELECT 1 FROM (VALUES (shipping_terms->'flatMinor'), (shipping_terms->'freeThresholdMinor')) field(value)
        WHERE NOT COALESCE(CASE WHEN jsonb_typeof(value) = 'number'
          THEN value::numeric BETWEEN 0 AND 2147483647 AND trunc(value::numeric) = value::numeric END, false))
    THEN RETURN false; END IF;
    -- Shipping is computed after non-shipping discounts.
    IF shipping <> (CASE WHEN subtotal - product_discount >= (shipping_terms->'freeThresholdMinor')::numeric
      THEN 0 ELSE (shipping_terms->'flatMinor')::numeric END) THEN RETURN false; END IF;
  END IF;

  allocation_fingerprint := encode(sha256(convert_to(draft::text || '|effective-line-allocation.v1','UTF8')), 'hex');
  IF EXISTS (
    WITH expected AS (
      SELECT ordinal, line->>'sku' AS sku, (line->'quantity')::numeric AS quantity,
        (line#>'{unitPriceGross,amountMinor}')::numeric AS unit_price,
        (line#>'{lineSubtotalGross,amountMinor}')::numeric AS gross
      FROM jsonb_array_elements(draft->'lines') WITH ORDINALITY AS l(line, ordinal)
    ), stored AS (
      SELECT COALESCE(i.source_line_ordinal, i.line_ordinal) AS ordinal, sku.sku,
        sum(i.quantity) AS quantity, COALESCE(i.catalog_unit_amount_minor, i.unit_amount_minor) AS unit_price,
        sum(COALESCE(i.catalog_line_amount_minor, i.line_amount_minor)) AS gross,
        bool_and(CASE WHEN product_discount = 0 THEN
          (i.source_line_ordinal, i.catalog_unit_amount_minor, i.catalog_line_amount_minor,
            i.promotion_discount_allocated_minor, i.promotion_allocation_fingerprint) IS NULL
          ELSE i.promotion_allocation_fingerprint IS NOT DISTINCT FROM allocation_fingerprint END) AS allocation_valid
      FROM public.commerce_order_items i LEFT JOIN public.catalog_skus sku ON sku.id = i.sku_id
      WHERE i.order_id = o.id GROUP BY 1, 2, 4
    )
    SELECT 1 FROM expected e FULL JOIN stored s USING (ordinal, sku, unit_price)
    WHERE (e.quantity, e.gross) IS DISTINCT FROM (s.quantity, s.gross)
      OR e.gross <> e.unit_price * e.quantity OR s.allocation_valid IS DISTINCT FROM true
  ) THEN RETURN false; END IF;

  IF (SELECT count(*) FROM public.commerce_order_adjustments WHERE order_id = o.id)
      <> jsonb_array_length(draft->'discounts') + (CASE WHEN shipping > 0 THEN 1 ELSE 0 END)
    OR (shipping > 0 AND NOT EXISTS (SELECT 1 FROM public.commerce_order_adjustments
      WHERE order_id = o.id AND kind = 'shipping_charge' AND scope = 'shipping' AND amount_minor = shipping
        AND promotion_id IS NULL AND definition_fingerprint IS NULL))
    OR jsonb_array_length(p_claims) IS DISTINCT FROM jsonb_array_length(draft->'discounts')
  THEN RETURN false; END IF;

  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(draft->'discounts') d
    LEFT JOIN public.commerce_order_adjustments a ON a.order_id = o.id AND a.kind = 'promotion_discount'
      AND a.promotion_id = d->>'promotionId' AND a.scope = d->>'appliesTo'
      AND a.amount_minor = (d->'amountOffMinor')::numeric AND a.definition_fingerprint ~ '^[0-9a-f]{64}$'
    LEFT JOIN jsonb_to_recordset(p_claims) c(adjustment_id uuid, order_id uuid, client_id uuid, promotion_id text,
      definition_fingerprint text, amount_off_minor bigint, status text, reserved_at timestamptz, redeemed_at timestamptz,
      released_at timestamptz, release_reason text, event_count bigint, reserved_count bigint, redeemed_count bigint)
      ON c.adjustment_id = a.id
    WHERE a.id IS NULL OR (c.order_id, c.client_id, c.promotion_id, c.definition_fingerprint, c.amount_off_minor,
      c.status, c.reserved_at, c.redeemed_at, c.event_count, c.reserved_count, c.redeemed_count)
      IS DISTINCT FROM (o.id, o.client_id, a.promotion_id, a.definition_fingerprint, a.amount_minor,
      'redeemed'::text, o.created_at, o.paid_at, 2::bigint, 1::bigint, 1::bigint)
      OR c.released_at IS NOT NULL OR c.release_reason IS NOT NULL
  ) THEN RETURN false; END IF;

  SELECT id, channel_key, external_ref, settled_at, amount_minor, currency_code INTO intent
  FROM public.commerce_settlement_intents WHERE order_id = o.id AND status = 'settled';
  IF NOT FOUND OR (intent.settled_at, intent.amount_minor, intent.currency_code)
    IS DISTINCT FROM (o.paid_at, o.total_amount_minor, o.currency_code) THEN RETURN false; END IF;
  IF intent.channel_key <> 'sandbox' THEN
    RETURN COALESCE(mode = 'one_time' AND draft->'taxIncluded' = 'true'::jsonb
      AND NOT context ? 'paymentScope'
      AND public.catalog_price_setup_provider_capture_verified(o.id), false);
  END IF;
  IF NOT public.catalog_price_setup_simulator_refund_verified(o.id) THEN RETURN false; END IF;
  SELECT id, idempotency_key, payload, occurred_at, count(*) OVER() AS copies INTO settlement
  FROM public.commerce_settlement_transitions WHERE intent_id = intent.id AND to_status = 'settled' AND outcome = 'succeeded'
  LIMIT 1;
  IF NOT FOUND OR settlement.copies <> 1 OR settlement.occurred_at IS DISTINCT FROM o.paid_at THEN RETURN false; END IF;

  SELECT a.id AS attempt_id, e.id AS observation_id, e.created_at,
    a.authorization_ref, a.unattended_charge_authorized_at, a.payer_account_ref, a.method_ref, a.method_evidence_ref
  INTO capture
  FROM public.payment_simulator_attempts a
  JOIN public.payment_simulator_observations e ON e.id = a.last_observation_id AND e.attempt_id = a.id
  WHERE a.settlement_intent_id = intent.id AND a.is_active AND a.state = 'captured'
    AND e.outcome = 'captured' AND e.occurred_at = o.paid_at
    AND settlement.idempotency_key = 'sandbox:ingest:' || e.id::text || ':settlement';
  IF NOT FOUND THEN RETURN false; END IF;

  -- Earlier indeterminate observations can share the terminal transition.
  -- The transition identifies the only primary capture.
  IF NOT (
    SELECT count(*) FILTER (WHERE t.id::text = settlement.payload->>'paymentTruthEventId') = 1
      AND bool_and(COALESCE(
        (t.settlement_intent_id, t.settlement_transition_id, t.state, t.outcome, t.amount_minor, t.currency_code, t.settled_at)
          = (intent.id, settlement.id, 'settled'::text, 'captured'::text, intent.amount_minor, intent.currency_code, intent.settled_at)
        AND t.review_required_at IS NULL
        AND t.source_event_id = 'sandbox:' || e.id::text
        AND t.ingest_idempotency_key = 'sandbox:ingest:' || e.id::text
        AND t.occurred_at = e.occurred_at
        AND t.source_evidence - 'observedAt' = jsonb_build_object('sourceKind','accepted_event', 'sourceReference',e.id,
          'observedStatus',e.outcome, 'payloadFingerprint',e.event_fingerprint, 'attemptRef',capture.attempt_id)
        AND CASE WHEN t.source_evidence->>'observedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
          AND pg_input_is_valid(t.source_evidence->>'observedAt', 'timestamptz')
          THEN (t.source_evidence->>'observedAt')::timestamptz = e.occurred_at END
        -- The truth rail hashes the normalized event, including the observation
        -- fingerprint. A co-settled row keeps the hash of its original outcome.
        AND t.event_fingerprint = encode(sha256(convert_to(format(
          '{"amountMinor":%s,"currency":%s,"evidence":{"attemptRef":%s,"observedAt":%s,"observedStatus":%s,"payloadFingerprint":%s,"sourceKind":"accepted_event","sourceReference":%s},"failure":null,"occurredAt":%s,"outcome":%s,"settlementIntentId":%s,"sourceEventId":%s}',
          t.amount_minor, to_json(t.currency_code), to_json(capture.attempt_id), t.source_evidence->'observedAt',
          to_json(e.outcome), to_json(e.event_fingerprint), to_json(e.id), t.source_evidence->'observedAt',
          to_json(e.outcome), to_json(intent.id), to_json(t.source_event_id)), 'UTF8')), 'hex')
        AND CASE WHEN t.id::text = settlement.payload->>'paymentTruthEventId' THEN
          e.id = capture.observation_id AND t.source_evidence = settlement.payload->'sourceEvidence'
        ELSE e.outcome = 'indeterminate' AND e.created_at <= capture.created_at
          AND e.occurred_at <= intent.settled_at END, false))
    FROM jsonb_to_recordset(p_truth) AS t(id uuid, source_event_id text, event_fingerprint text,
      ingest_idempotency_key text, settlement_intent_id uuid, settlement_transition_id uuid, state text, outcome text,
      amount_minor bigint, currency_code text, source_evidence jsonb, review_required_at timestamptz,
      occurred_at timestamptz, settled_at timestamptz)
    LEFT JOIN public.payment_simulator_observations e
      ON e.attempt_id = capture.attempt_id AND e.id = CASE
        WHEN pg_input_is_valid(t.source_evidence->>'sourceReference', 'uuid') THEN (t.source_evidence->>'sourceReference')::uuid END
    WHERE t.id::text = settlement.payload->>'paymentTruthEventId' OR t.outcome = 'captured'
      OR t.settlement_transition_id = settlement.id OR t.review_required_at IS NOT NULL
  ) THEN RETURN false; END IF;

  IF direct_subscription THEN
    -- Use the immutable registration, never the editable live subscription.
    RETURN EXISTS (SELECT 1 FROM public.subscription_activations a
      JOIN public.subscription_cycles c ON c.id = o.subscription_cycle_id AND c.subscription_id = a.subscription_id
      JOIN public.subscription_terms_acceptances t ON t.order_id = o.id AND t.subscription_id = a.subscription_id
      JOIN public.subscription_renewal_attachments r ON r.order_id = o.id AND r.subscription_id = a.subscription_id
      WHERE a.order_id = o.id AND a.client_id = o.client_id AND a.state = 'active' AND a.activated_at = intent.settled_at
        AND a.payment_fingerprint = encode(sha256(convert_to(COALESCE(intent.external_ref, intent.id::text), 'UTF8')), 'hex')
        AND to_jsonb(a.cadence_days) = context->'cadenceDays' AND c.status = 'paid' AND c.scheduled_at = o.paid_at
        AND t.client_id = o.client_id AND t.pricing_mode = 'gross_fixed'
        AND t.disclosure_version = disclosure->>'disclosureVersion' AND t.rendered_disclosure = disclosure->>'renderedDisclosure'
        AND isfinite(t.accepted_at) AND t.accepted_at <= o.paid_at
        AND t.accepted_at = public.commerce_checkout_recovery_try_timestamptz(disclosure->>'acceptedAt')
        AND isfinite(r.completed_at)
        AND r.purchase_facts->'authorizationRef' = to_jsonb(capture.authorization_ref)
        AND r.purchase_facts->'payerAccountRef' = COALESCE(to_jsonb(capture.payer_account_ref), 'null'::jsonb)
        AND r.purchase_facts->'methodRef' = to_jsonb(capture.method_ref)
        AND r.purchase_facts->'methodEvidenceRef' = to_jsonb(capture.method_evidence_ref)
        AND r.purchase_facts->>'unattendedChargeAuthorizedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$'
        AND public.commerce_checkout_recovery_try_timestamptz(r.purchase_facts->>'unattendedChargeAuthorizedAt')
          = capture.unattended_charge_authorized_at
        AND r.purchase_facts @> jsonb_build_object('settlementChannelKey','sandbox','acquisitionRef',null,
          'currency',o.currency_code,'cadenceDays',a.cadence_days,'shippingAmountMinor',shipping)
        AND r.purchase_facts->'renewalTerms' = jsonb_strip_nulls(jsonb_build_object(
          'version','native.renewal-terms.v1','shippingTerms',shipping_terms))
        AND r.purchase_facts->'lines' = (SELECT jsonb_agg(jsonb_build_object('lineOrdinal',ordinal,
          'sku',line->'sku','quantity',line->'quantity','unitAmountMinor',line#>'{unitPriceGross,amountMinor}') ORDER BY ordinal)
          FROM jsonb_array_elements(draft->'lines') WITH ORDINALITY AS l(line,ordinal)));
  END IF;
  IF mode = 'subscription' THEN
    RETURN EXISTS (SELECT 1 FROM public.subscription_activations a
      JOIN public.subscription_cycles cycle ON cycle.id = o.subscription_cycle_id AND cycle.subscription_id = a.subscription_id
      WHERE a.order_id = o.id AND a.client_id = o.client_id AND a.state = 'active' AND a.activated_at = intent.settled_at)
      AND (SELECT count(*) = 1 FROM jsonb_to_recordset(p_claims) c(promotion_id text, definition_fingerprint text)
        JOIN public.commerce_promotion_definitions p USING (promotion_id, definition_fingerprint)
        WHERE p.promotion_id = p_acquisition->>'sourcePromotionId');
  END IF;
  RETURN true;
END;
$$;

-- A refunded acquisition order keeps the terms it was sold with. The function
-- above still refuses a refund without the store's own proof.
CREATE OR REPLACE FUNCTION public.catalog_price_setup_assert_order_guards(p_at timestamptz) RETURNS void
 LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  o record;
  acquisition jsonb;
BEGIN
  IF p_at IS NULL THEN RAISE EXCEPTION 'catalog_price_setup_native_order_admission_unverified' USING ERRCODE = '55000'; END IF;
  FOR o IN
    WITH candidates AS MATERIALIZED (
      SELECT id, metadata, created_at, status, paid_at, subscription_cycle_id, catalog_acceptance,
        renewal_operation_id, recreated_from_order_id, recovery_root_order_id
      FROM public.commerce_orders WHERE created_at >= p_at - interval '24 hours' AND created_at <= p_at
        AND status IN ('paid','fulfillment_pending','fulfilled','refunded')
    ), claim_rows AS (
      SELECT c.id, c.adjustment_id, c.order_id, c.client_id, c.promotion_id, c.definition_fingerprint, c.amount_off_minor,
        c.status, c.reserved_at, c.redeemed_at, c.released_at, c.release_reason, count(e.claim_id) AS event_count,
        count(*) FILTER (WHERE e.transition = 'reserved' AND e.event_key = 'reserved:' || candidate.id::text
          AND e.occurred_at = candidate.created_at) AS reserved_count,
        count(*) FILTER (WHERE e.transition = 'redeemed' AND e.event_key = 'redeemed:paid') AS redeemed_count
      FROM candidates candidate JOIN public.commerce_promotion_claims c ON c.order_id = candidate.id
      LEFT JOIN public.commerce_promotion_claim_events e ON e.claim_id = c.id
      GROUP BY c.id
    ), claims AS (
      SELECT order_id, jsonb_agg(to_jsonb(claim_rows)) AS data FROM claim_rows GROUP BY order_id
    ), truth_rows AS (
      SELECT i.order_id, t.id, t.source_event_id, t.event_fingerprint, t.ingest_idempotency_key,
        t.settlement_intent_id, t.settlement_transition_id, t.state, t.outcome, t.amount_minor, t.currency_code,
        t.source_evidence, t.review_required_at, t.occurred_at, t.settled_at
      FROM candidates candidate JOIN public.commerce_settlement_intents i ON i.order_id = candidate.id
      JOIN public.payment_truth_events t ON t.settlement_intent_id = i.id
      WHERE i.channel_key = 'sandbox' AND i.status = 'settled'
    ), truth AS (
      SELECT order_id, jsonb_agg(to_jsonb(truth_rows) - 'order_id') AS data FROM truth_rows GROUP BY order_id
    )
    SELECT candidate.*, COALESCE(claims.data,'[]'::jsonb) AS claims, COALESCE(truth.data,'[]'::jsonb) AS truth,
      candidate.metadata#>'{quoteSnapshot,quote,context}' AS context
    FROM candidates candidate LEFT JOIN claims ON claims.order_id = candidate.id LEFT JOIN truth ON truth.order_id = candidate.id
  LOOP
    PERFORM public.catalog_price_setup_order_policy_pair(o.metadata);
    acquisition := NULL;
    IF isfinite(o.paid_at) AND o.subscription_cycle_id IS NOT NULL
      AND o.catalog_acceptance IS NULL AND o.renewal_operation_id IS NULL
      AND o.recreated_from_order_id IS NULL AND o.recovery_root_order_id IS NULL
      AND o.context->>'mode' = 'subscription'
      AND o.context#>>'{pricingPolicy,promotionEngineVersion}' = 'promotion-engine.v2'
      AND o.context->>'acquisitionCapability' = 'subscription-acquisition.v1'
      AND jsonb_typeof(o.context->'acquisitionTerms') = 'object'
      AND o.metadata#>>'{catalogAdmissionSubmit,acceptanceTokenDigest}' ~ '^[0-9a-f]{64}$'
      AND jsonb_array_length(o.claims) > 0 AND jsonb_array_length(o.truth) > 0
    THEN
      BEGIN
        acquisition := public.catalog_price_setup_acquisition_terms(o.created_at);
      EXCEPTION WHEN SQLSTATE '22023' OR SQLSTATE '55000' THEN
        IF NOT ((SQLSTATE = '22023' AND SQLERRM = 'acquisition_terms_invalid')
          OR (SQLSTATE = '55000' AND SQLERRM IN ('acquisition_terms_ambiguous','acquisition_terms_not_effective')))
        THEN RAISE; END IF;
      END;
    END IF;
    IF o.renewal_operation_id IS NOT NULL THEN
      IF o.claims='[]'::jsonb AND public.catalog_price_setup_renewal_verified(o.id) THEN CONTINUE; END IF;
    ELSIF public.catalog_price_setup_order_protection_verified(o.id, o.claims, o.truth, acquisition) THEN CONTINUE;
    END IF;
    IF jsonb_array_length(o.claims) > 0 THEN
      RAISE EXCEPTION 'catalog_price_setup_native_order_claim_guard_unverified' USING ERRCODE = '55000';
    END IF;
    IF o.context#>>'{pricingPolicy,promotionEngineVersion}' = 'promotion-engine.v2' THEN
      RAISE EXCEPTION 'catalog_price_setup_native_order_guard_unverified' USING ERRCODE = '55000';
    END IF;
    RAISE EXCEPTION 'catalog_price_setup_native_order_admission_unverified' USING ERRCODE = '55000';
  END LOOP;
END;
$$;

REVOKE ALL ON TABLE public.payment_simulator_refunds FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_order_refund_positions_after(uuid,jsonb,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_order_refund_preview(uuid,jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_order_refund_settle(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.payment_simulator_refund_request(uuid,text,jsonb,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.catalog_price_setup_simulator_refund_verified(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_simulator_refunds FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_positions_after(uuid,jsonb,jsonb),
    public.payment_order_refund_preview(uuid,jsonb),
    public.payment_order_refund_settle(uuid),
    public.payment_simulator_refund_request(uuid,text,jsonb,bigint,bigint),
    public.catalog_price_setup_simulator_refund_verified(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_simulator_refunds FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_positions_after(uuid,jsonb,jsonb),
    public.payment_order_refund_preview(uuid,jsonb),
    public.payment_order_refund_settle(uuid),
    public.payment_simulator_refund_request(uuid,text,jsonb,bigint,bigint),
    public.catalog_price_setup_simulator_refund_verified(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_simulator_refunds FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refund_positions_after(uuid,jsonb,jsonb),
    public.payment_order_refund_preview(uuid,jsonb),
    public.payment_order_refund_settle(uuid),
    public.payment_simulator_refund_request(uuid,text,jsonb,bigint,bigint),
    public.catalog_price_setup_simulator_refund_verified(uuid) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_order_refund_preview(uuid,jsonb),
    public.payment_order_refund_settle(uuid),
    public.payment_simulator_refund_request(uuid,text,jsonb,bigint,bigint) TO service_role';
END IF; END; $$;
