-- Outbound refunds for native, tax-inclusive purchase selections. Only a
-- verified provider observation settles a reservation. Goods receipt is separate.
CREATE TABLE public.payment_order_refund_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  intent_id uuid NOT NULL REFERENCES public.payment_provider_states(id),
  idempotency_key text NOT NULL CHECK (length(btrim(idempotency_key)) BETWEEN 8 AND 256),
  target jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('unknown','pending','refused','settled')),
  from_minor bigint NOT NULL CHECK (from_minor BETWEEN 0 AND 9007199254740991),
  amount_minor bigint NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
  positions jsonb NOT NULL CHECK (jsonb_typeof(positions)='array'),
  provider_ref text,
  evidence_id uuid UNIQUE REFERENCES public.payment_refund_evidence(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (intent_id,idempotency_key),
  UNIQUE (intent_id,provider_ref),
  CHECK ((status='settled')=(evidence_id IS NOT NULL))
);
CREATE UNIQUE INDEX payment_order_refund_open ON public.payment_order_refund_requests(intent_id)
  WHERE status IN ('unknown','pending');
ALTER TABLE public.payment_order_refund_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.payment_order_refund_requests FROM PUBLIC;

-- The same redacted projection serves an owned customer order and authorized OMS detail.
CREATE FUNCTION public.payment_order_refunds(p_order_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_agg(jsonb_build_object('status',r.status,'amountMinor',r.amount_minor,
    'currency',i.currency_code,'positions',r.positions) ORDER BY r.created_at,r.id)
  FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
  WHERE i.order_id=p_order_id AND r.status<>'refused'
$$;
REVOKE ALL ON FUNCTION public.payment_order_refunds(uuid) FROM PUBLIC;

-- Consume the stored, post-discount item splits in physical ordinal order.
-- Net deltas telescope at the source line's captured VAT rate, so refunding
-- units separately reverses the same cents as the inclusive invoice position.
CREATE FUNCTION public.payment_order_refund_positions(p_order_id uuid, p_target jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  quote jsonb;
  requested jsonb;
  remaining boolean;
  positions jsonb;
  shipping bigint;
  prior_delivery bigint;
  charge bigint;
BEGIN
  SELECT metadata#>'{quoteSnapshot,quote}',total_amount_minor INTO quote,charge
    FROM public.commerce_orders WHERE id=p_order_id;
  IF quote->'taxIncluded' IS DISTINCT FROM 'true'::jsonb
    OR quote#>'{context,purchaseSelection,schemaVersion}' IS DISTINCT FROM '2'::jsonb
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
  IF shipping<0 OR charge IS DISTINCT FROM
    (SELECT sum(line_amount_minor)+shipping FROM public.commerce_order_items WHERE order_id=p_order_id) THEN
    RAISE EXCEPTION 'payment_refund_amount_mismatch' USING ERRCODE='22023';
  END IF;
  WITH previous AS (
    SELECT (p->>'sourceOrdinal')::int AS ordinal,sum((p->>'quantity')::int) AS used,
      sum((p->>'amountMinor')::bigint) AS gross
    FROM public.commerce_settlement_intents i
    JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE i.order_id=p_order_id AND r.status='settled' GROUP BY 1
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
      quote#>'{context,purchaseSelection,lines}'->(ordinal-1)->>'lineKey' AS line_key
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
  -- apportionment by VAT rate, including the all-merchandise-discounted case.
  IF remaining AND shipping>0 THEN
    SELECT coalesce(sum((p->>'amountMinor')::bigint),0) INTO prior_delivery
      FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
      CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
      WHERE i.order_id=p_order_id AND r.status='settled' AND p->>'sourceOrdinal'='0';
    IF prior_delivery=0 THEN
      WITH weights AS (
        SELECT (quote->'lines'->(coalesce(source_line_ordinal,line_ordinal)-1)#>>'{tax,vatRateBps}')::int AS rate,
          sum(CASE WHEN charge>shipping THEN line_amount_minor ELSE coalesce(catalog_line_amount_minor,line_amount_minor) END) AS weight
        FROM public.commerce_order_items WHERE order_id=p_order_id GROUP BY 1
      ), base AS (
        SELECT rate,div(shipping*weight,sum(weight) OVER ()) AS part,mod(shipping*weight,sum(weight) OVER ()) AS rem
        FROM weights WHERE weight>0
      ), amounts AS (
        SELECT rate,part+CASE WHEN row_number() OVER (ORDER BY rem DESC,rate)<=shipping-sum(part) OVER () THEN 1 ELSE 0 END AS amount FROM base
      )
      SELECT positions || jsonb_agg(jsonb_build_object('sourceOrdinal',0,'lineKey','delivery:'||rate,
        'quantity',1,'amountMinor',amount,'vatRateBps',rate,'netDeltaMinor',-round(amount*10000/(10000+rate)),
        'taxDeltaMinor',round(amount*10000/(10000+rate))-amount) ORDER BY rate)
      INTO positions FROM amounts WHERE amount>0 AND rate BETWEEN 0 AND 10000;
    END IF;
  END IF;
  RETURN positions;
END;
$$;
REVOKE ALL ON FUNCTION public.payment_order_refund_positions(uuid,jsonb) FROM PUBLIC;

-- Lock in the provider ingress order. One unresolved effect per payment makes
-- even a lost dispatch response a durable barrier to a competing whole refund.
CREATE FUNCTION public.payment_order_refund(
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
  IF intent.id IS NULL OR p_action IS NULL OR p_action NOT IN ('reserve','accept','refuse','reconcile','external')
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
  ELSIF p_action='reconcile' THEN
    IF request.id IS NULL OR request.status NOT IN ('pending','unknown') OR request.amount_minor<>increase
      OR p_ref IS DISTINCT FROM operation OR (request.provider_ref IS NOT NULL AND request.provider_ref<>operation)
      OR (request.status='unknown' AND confirmed_key IS DISTINCT FROM request.id::text)
      OR event.observation_kind<>'event-delta' THEN
      RAISE EXCEPTION 'payment_refund_evidence_mismatch' USING ERRCODE='22023';
    END IF;
    UPDATE public.payment_order_refund_requests SET status='settled',evidence_id=event.id,provider_ref=operation
      WHERE id=request.id RETURNING * INTO request;
  ELSE
    SELECT coalesce(sum(amount_minor) FILTER (WHERE status='settled'),0),coalesce(bool_or(status IN ('pending','unknown')),false)
      INTO recorded,pending FROM public.payment_order_refund_requests WHERE intent_id=intent.id;
    observed := coalesce((public.payment_refund_readback(intent.id)->>'refundCents')::bigint,0);
    IF pending OR request.id IS NOT NULL OR observed>intent.amount_minor THEN
      RAISE EXCEPTION 'payment_refund_reconciliation_required' USING ERRCODE='22023';
    END IF;
    IF p_action='reserve' THEN
      IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR state.status='refunded'
        OR (intent.currency_code=ANY(p_currencies)) IS NOT TRUE
        OR (SELECT refund_kind FROM public.payment_provider_profile(p_provider))='cumulative-snapshot'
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
REVOKE ALL ON FUNCTION public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[]) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_order_refund_requests FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refunds(uuid),
    public.payment_order_refund_positions(uuid,jsonb),
    public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[]) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_order_refund_requests FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refunds(uuid),
    public.payment_order_refund_positions(uuid,jsonb),
    public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[]) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.payment_order_refund_requests FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.payment_order_refunds(uuid),
    public.payment_order_refund_positions(uuid,jsonb),
    public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[]) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.payment_order_refunds(uuid),
    public.payment_order_refund(uuid,text,text,text,jsonb,text,text,text[]) TO service_role';
END IF; END; $$;
