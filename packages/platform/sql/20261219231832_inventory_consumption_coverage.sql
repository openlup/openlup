-- Provider quantities remain the last observation. Once a unit leaves the
-- reservation budget, a new observation alone cannot make it sellable again.
ALTER TABLE public.fulfillment_stock_current ADD COLUMN pending_consumption bigint NOT NULL DEFAULT 0;
ALTER TABLE public.fulfillment_stock_current ADD COLUMN sale_ceiling integer;
ALTER TABLE public.fulfillment_stock_current ADD COLUMN last_consumed_reservation_id uuid;
ALTER TABLE public.fulfillment_stock_current ADD COLUMN consumption_baseline_key text;

CREATE FUNCTION public.inventory_withhold_consumption() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE changed integer;
BEGIN
 IF NEW.status <> 'consumed' OR OLD.status NOT IN ('held','committed') THEN RETURN NULL; END IF;
 -- A single handoff can update reservations from several sources in any order.
 -- Lock the exact stock pairs for the purchase or current renewal before debiting.
 PERFORM s.sku FROM public.fulfillment_stock_current s
 WHERE (s.source_key,s.sku) IN (
  SELECT r.source_key,l.sku FROM public.fulfillment_inventory_reservation_lines l
  JOIN public.fulfillment_inventory_reservations r ON r.id=l.reservation_id
  WHERE r.id=NEW.id OR r.purchase_order_id=NEW.purchase_order_id
 ) ORDER BY s.source_key,s.sku FOR UPDATE OF s;
 UPDATE public.fulfillment_stock_current s
 SET pending_consumption=s.pending_consumption+l.quantity,
     sale_ceiling=GREATEST(0,COALESCE(s.sale_ceiling,s.for_sale_quantity)-l.quantity),
     last_consumed_reservation_id=NEW.id, consumption_baseline_key=s.idempotency_key
 FROM public.fulfillment_inventory_reservation_lines l
 WHERE l.reservation_id=NEW.id AND s.source_key=NEW.source_key AND s.sku=l.sku;
 GET DIAGNOSTICS changed = ROW_COUNT;
 IF changed <> (SELECT count(*) FROM public.fulfillment_inventory_reservation_lines WHERE reservation_id=NEW.id) THEN
  RAISE EXCEPTION 'inventory_consumption_stock_missing' USING ERRCODE='23514',
   HINT='Restore the missing warehouse count for the reservation source and SKU, then retry the original operation.';
 END IF;
 RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.inventory_withhold_consumption() FROM PUBLIC;
CREATE TRIGGER inventory_withhold_consumption AFTER UPDATE OF status ON public.fulfillment_inventory_reservations FOR EACH ROW EXECUTE FUNCTION public.inventory_withhold_consumption();

-- Collection time is not a warehouse revision. Even a cached zero followed by
-- a positive count must leave the ceiling at zero until explicitly confirmed.
CREATE FUNCTION public.inventory_limit_observed_stock() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
 IF OLD.sale_ceiling IS NOT NULL THEN
  NEW.sale_ceiling:=LEAST(OLD.sale_ceiling,GREATEST(0,NEW.for_sale_quantity-OLD.pending_consumption));
 END IF;
 RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.inventory_limit_observed_stock() FROM PUBLIC;
CREATE TRIGGER inventory_limit_observed_stock BEFORE UPDATE OF for_sale_quantity ON public.fulfillment_stock_current FOR EACH ROW EXECUTE FUNCTION public.inventory_limit_observed_stock();

-- The stock authority attests this exact observation covers all consumption
-- through the named reservation, including paid units still awaiting dispatch.
CREATE FUNCTION public.inventory_confirm_stock_count(p_source_key text,p_sku text,p_count_key text,p_consumed_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE stock public.fulfillment_stock_current;
BEGIN
 SELECT * INTO stock FROM public.fulfillment_stock_current WHERE source_key=p_source_key AND sku=p_sku FOR UPDATE;
 IF NOT FOUND OR stock.inventory_class IS DISTINCT FROM 'sellable' OR stock.stale_after<=clock_timestamp()
  OR stock.idempotency_key IS DISTINCT FROM p_count_key OR p_consumed_id IS NULL
  OR stock.last_consumed_reservation_id IS DISTINCT FROM p_consumed_id
  OR stock.consumption_baseline_key=p_count_key THEN
  RAISE EXCEPTION 'inventory_stock_confirmation_stale' USING ERRCODE='23514',
   HINT='Read the current stock and last consumption, verify a fresh warehouse count covering those units and submit that count again.';
 END IF;
 IF stock.pending_consumption=0 AND stock.sale_ceiling=stock.for_sale_quantity THEN RETURN false; END IF;
 UPDATE public.fulfillment_stock_current SET pending_consumption=0,sale_ceiling=for_sale_quantity
 WHERE source_key=p_source_key AND sku=p_sku;
 RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.inventory_confirm_stock_count(text,text,text,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION public.inventory_available_to_promise(
 p_source_key text, p_sku text, p_as_of timestamptz, p_for_subscription_renewal boolean
)
RETURNS jsonb LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
 WITH policy AS MATERIALIZED (
  SELECT public.inventory_renewal_protection_days() days
 ), live_holds AS (
  SELECT r.renewal_operation_id,l.quantity
  FROM public.fulfillment_inventory_reservations r
  JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
  WHERE r.source_key=p_source_key AND l.sku=p_sku
   AND (r.status='committed' OR (r.status='held' AND r.expires_at>p_as_of))
 ), credited AS (
  SELECT op.subscription_id,op.scheduled_at,sum(h.quantity) quantity
  FROM live_holds h
  JOIN public.subscription_renewal_operations op ON op.id=h.renewal_operation_id
  WHERE NOT EXISTS(SELECT 1 FROM public.subscription_cycles c
   WHERE c.renewal_operation_id=op.id AND c.status IN ('paid','skipped','cancelled'))
  GROUP BY op.subscription_id,op.scheduled_at
 ), components AS (
  SELECT COALESCE((SELECT stock.for_sale_quantity FROM public.fulfillment_stock_current stock
    WHERE stock.source_key=p_source_key AND stock.sku=p_sku
     AND stock.inventory_class='sellable' AND stock.stale_after>p_as_of),0)::bigint for_sale,
   (SELECT COALESCE(sum(quantity),0) FROM live_holds)::bigint hard_holds,
   (SELECT COALESCE(sum(GREATEST(0,due.quantity-COALESCE(credited.quantity,0))),0)::bigint
    FROM (
     SELECT s.id,s.next_cycle_at,sum(l.quantity) quantity
     FROM public.subscriptions s
     JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
     JOIN public.subscription_renewal_term_lines l ON l.subscription_id=s.id
     WHERE s.status='active' AND s.next_cycle_at<=p_as_of+make_interval(days => (SELECT days FROM policy))
      AND t.stock_source_key=p_source_key AND l.sku=p_sku
     GROUP BY s.id,s.next_cycle_at
    ) due LEFT JOIN credited
     ON credited.subscription_id=due.id AND credited.scheduled_at=due.next_cycle_at
    ) soft_demand,
   (public.inventory_channel_exposure_quantity(p_source_key,p_sku)#>>'{}')::bigint exposure
  FROM policy
 )
 SELECT jsonb_build_object('available_quantity',GREATEST(0,LEAST(for_sale,
   (SELECT sale_ceiling FROM public.fulfillment_stock_current WHERE source_key=p_source_key AND sku=p_sku))-hard_holds
   -CASE WHEN p_for_subscription_renewal IS TRUE THEN 0 ELSE soft_demand END-exposure),
  'for_sale_quantity',for_sale,'hard_hold_quantity',hard_holds,'safety_quantity',0,
  'soft_subscription_demand_quantity',soft_demand,'channel_exposure_quantity',exposure)
 FROM components;
$$;

CREATE OR REPLACE FUNCTION public.inventory_new_purchase_stock_preview(p_source_key text, p_skus jsonb, p_as_of timestamptz, p_horizon_days jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 v_horizon_days integer;
BEGIN
 v_horizon_days := (public.inventory_renewal_protection_validate(jsonb_build_object(
  'revision','preview','renewalProtectionDays',p_horizon_days))->>'renewalProtectionDays')::integer;
 RETURN (
  SELECT COALESCE(jsonb_agg(jsonb_build_object('sku',requested.sku,'catalogSkuId',sku.id,
   'source',CASE WHEN stock.sku IS NULL THEN 'missing' ELSE 'provider' END,
   'providerForSale',stock.for_sale_quantity,'activeHolds',atp->'hard_hold_quantity',
   'safetyStock',atp->'safety_quantity','available',atp->'available_quantity',
   'stale',stock.sku IS NOT NULL AND stock.stale_after<=p_as_of,
   'renewalDemand',atp->'soft_subscription_demand_quantity',
   'availableForNewPurchases',atp->'available_quantity','excludedOrderHolds',0,
   'channelExposure',atp->'channel_exposure_quantity') ORDER BY requested.sku),'[]'::jsonb)
  FROM (SELECT DISTINCT value sku FROM jsonb_array_elements_text(p_skus)) requested
  LEFT JOIN public.catalog_skus sku ON sku.sku=requested.sku
  LEFT JOIN public.fulfillment_stock_current stock ON stock.source_key=p_source_key AND stock.sku=requested.sku
  CROSS JOIN LATERAL (
   SELECT (
     WITH policy AS MATERIALIZED (
      SELECT v_horizon_days days
     ), live_holds AS (
      SELECT r.renewal_operation_id,l.quantity
      FROM public.fulfillment_inventory_reservations r
      JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
      WHERE r.source_key=p_source_key AND l.sku=requested.sku
       AND (r.status='committed' OR (r.status='held' AND r.expires_at>p_as_of))
     ), credited AS (
      SELECT op.subscription_id,op.scheduled_at,sum(h.quantity) quantity
      FROM live_holds h
      JOIN public.subscription_renewal_operations op ON op.id=h.renewal_operation_id
      WHERE NOT EXISTS(SELECT 1 FROM public.subscription_cycles c
       WHERE c.renewal_operation_id=op.id AND c.status IN ('paid','skipped','cancelled'))
      GROUP BY op.subscription_id,op.scheduled_at
     ), components AS (
      SELECT COALESCE((SELECT stock.for_sale_quantity FROM public.fulfillment_stock_current stock
        WHERE stock.source_key=p_source_key AND stock.sku=requested.sku
         AND stock.inventory_class='sellable' AND stock.stale_after>p_as_of),0)::bigint for_sale,
       (SELECT COALESCE(sum(quantity),0) FROM live_holds)::bigint hard_holds,
       (SELECT COALESCE(sum(GREATEST(0,due.quantity-COALESCE(credited.quantity,0))),0)::bigint
        FROM (
         SELECT s.id,s.next_cycle_at,sum(l.quantity) quantity
         FROM public.subscriptions s
         JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
         JOIN public.subscription_renewal_term_lines l ON l.subscription_id=s.id
         WHERE s.status='active' AND s.next_cycle_at<=p_as_of+make_interval(days => (SELECT days FROM policy))
          AND t.stock_source_key=p_source_key AND l.sku=requested.sku
         GROUP BY s.id,s.next_cycle_at
        ) due LEFT JOIN credited
         ON credited.subscription_id=due.id AND credited.scheduled_at=due.next_cycle_at
        ) soft_demand,
       (public.inventory_channel_exposure_quantity(p_source_key,requested.sku)#>>'{}')::bigint exposure
      FROM policy
     )
     SELECT jsonb_build_object('available_quantity',GREATEST(0,LEAST(for_sale,
       (SELECT sale_ceiling FROM public.fulfillment_stock_current WHERE source_key=p_source_key AND sku=requested.sku))-hard_holds-soft_demand-exposure),
      'for_sale_quantity',for_sale,'hard_hold_quantity',hard_holds,'safety_quantity',0,
      'soft_subscription_demand_quantity',soft_demand,'channel_exposure_quantity',exposure)
     FROM components
   ) atp
  ) promise
 );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_retry_prepare(p_operation_id uuid,p_key text,p_input jsonb,p_now timestamptz DEFAULT now())
RETURNS jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE o public.subscription_retry_obligations; op public.subscription_renewal_operations; r public.subscription_retry_receipts;
 a public.subscription_retry_recovery_authorizations; real_authority public.payment_method_recovery_authorities; real_method boolean; reservation public.fulfillment_inventory_reservations;
 line record; available bigint; committed bigint; result jsonb; method public.payment_method_refs; recovery_token public.commerce_checkout_recovery_tokens;
BEGIN
 PERFORM 1 FROM public.subscriptions WHERE id=(SELECT subscription_id FROM public.subscription_renewal_operations WHERE id=p_operation_id) FOR UPDATE;
 SELECT * INTO op FROM public.subscription_renewal_operations WHERE id=p_operation_id FOR UPDATE;
 SELECT * INTO o FROM public.subscription_retry_obligations WHERE renewal_operation_id=op.id FOR UPDATE;
 SELECT * INTO r FROM public.subscription_retry_receipts WHERE receipt_key=p_key;
 IF r.id IS NOT NULL THEN
  IF r.obligation_id<>o.id OR r.kind<>'prepare' OR r.input<>p_input THEN RAISE EXCEPTION 'subscription_retry_replay_conflict' USING ERRCODE='23505'; END IF;
  RETURN r.result||jsonb_build_object('execute',false,'replayed',true);
 END IF;
 IF o.id IS NULL OR o.state<>'waiting' OR o.next_retry_at IS NULL OR o.next_retry_at>p_now OR o.renewal_quarantined_until>p_now OR
  NOT EXISTS(SELECT 1 FROM public.subscriptions WHERE id=o.subscription_id AND status='active') OR
  NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE id=o.cycle_id AND status='payment_pending') OR
  NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE id=o.settlement_intent_id AND status='failed') OR
  btrim(COALESCE(p_input->>'idempotencyKey',''))='' OR btrim(COALESCE(p_input->>'providerIdempotencyKey',''))='' OR
  COALESCE(p_input->>'providerRequestFingerprint','') !~ '^[0-9a-f]{64}$' OR
  p_input->>'paymentIntentId' IS DISTINCT FROM o.settlement_intent_id::text OR
  p_input->>'orderRef' IS DISTINCT FROM o.order_id::text OR
  (p_input->>'amountMinor')::bigint IS DISTINCT FROM (o.cycle_snapshot->>'totalAmountMinor')::bigint OR
  p_input->>'currency' IS DISTINCT FROM o.cycle_snapshot->>'currency' OR
  EXISTS(SELECT 1 FROM public.subscription_retry_receipts WHERE kind='prepare' AND (input->>'idempotencyKey'=p_input->>'idempotencyKey' OR input->>'providerIdempotencyKey'=p_input->>'providerIdempotencyKey')) OR btrim(COALESCE(p_input->>'paymentMethodRef',''))='' THEN
  RAISE EXCEPTION 'subscription_retry_not_due_or_ambiguous' USING ERRCODE='22023'; END IF;
 real_method:=public.subscription_method_uses_recorded_refs(o.subscription_id);
 IF real_method THEN
  SELECT recorded.* INTO real_authority FROM jsonb_populate_record(NULL::public.payment_method_recovery_authorities,public.payment_method_recovery_authority_read(o.method_recovery_authority_id)) recorded
   WHERE recorded.retry_attempt=o.retry_attempt;
  IF (o.retry_attempt>=4 OR o.failure_class='hard_do_not_retry') AND (real_authority.id IS NULL OR real_authority.retry_attempt<>o.retry_attempt OR real_authority.dispatch_key IS NOT NULL) THEN
   RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
  SELECT * INTO recovery_token FROM public.commerce_checkout_recovery_tokens WHERE id=real_authority.token_id FOR UPDATE;
  SELECT * INTO method FROM jsonb_populate_record(NULL::public.payment_method_refs,
   public.payment_method_ref_for_subscription_read(o.subscription_id,p_input->>'paymentMethodRef',p_now));
  IF method.id IS NULL THEN
   RAISE EXCEPTION 'subscription_missing_payment_method_ref' USING ERRCODE='22023'; END IF;
  IF NOT public.subscription_method_chargeable_unattended(o.subscription_id,p_now) OR
   (real_authority.id IS NOT NULL AND (real_authority.retry_attempt<>o.retry_attempt OR real_authority.dispatch_key IS NOT NULL OR real_authority.method_ref IS DISTINCT FROM p_input->>'paymentMethodRef' OR real_authority.method_id IS DISTINCT FROM method.id OR recovery_token.id IS NULL OR recovery_token.revoked_at IS NOT NULL OR recovery_token.expires_at<=p_now OR real_authority.revoked_at IS NOT NULL)) THEN
   RAISE EXCEPTION 'subscription_retry_method_mismatch'; END IF;
 ELSE
 SELECT * INTO a FROM public.subscription_retry_recovery_authorizations WHERE obligation_id=o.id AND retry_attempt=o.retry_attempt FOR UPDATE;
 IF (o.retry_attempt>=4 OR o.failure_class='hard_do_not_retry') AND (a.id IS NULL OR a.consumed_at IS NOT NULL) THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 IF a.id IS NOT NULL AND (a.method_ref IS DISTINCT FROM p_input->>'paymentMethodRef' OR
  NOT EXISTS(SELECT 1 FROM public.subscription_method_states WHERE subscription_id=o.subscription_id AND health_state='healthy')) THEN RAISE EXCEPTION 'subscription_retry_method_mismatch'; END IF;
 END IF;
 IF (public.subscription_retry_decision(o.id,p_now,p_input->>'paymentMethodRef')->>'route' IN ('retry','authorized')) IS NOT TRUE THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 IF NOT real_method AND p_input ? 'methodEvidenceRef' AND NOT EXISTS (
  SELECT FROM public.subscription_method_states WHERE subscription_id=o.subscription_id AND evidence_ref=p_input->>'methodEvidenceRef') THEN
  RAISE EXCEPTION 'subscription_retry_recovery_not_authorized' USING ERRCODE='22023'; END IF;
 SELECT * INTO reservation FROM public.fulfillment_inventory_reservations WHERE renewal_operation_id=op.id FOR UPDATE;
 IF reservation.id IS NULL OR reservation.operation_fingerprint<>o.operation_fingerprint THEN RAISE EXCEPTION 'subscription_retry_stock_binding_missing'; END IF;
 PERFORM stock.sku FROM public.fulfillment_stock_current stock JOIN public.fulfillment_inventory_reservation_lines l ON l.sku=stock.sku
  WHERE l.reservation_id=reservation.id AND stock.source_key=reservation.source_key ORDER BY stock.sku FOR UPDATE OF stock;
 FOR line IN SELECT * FROM public.fulfillment_inventory_reservation_lines WHERE reservation_id=reservation.id ORDER BY sku LOOP
  SELECT LEAST(for_sale_quantity,sale_ceiling) INTO available FROM public.fulfillment_stock_current WHERE source_key=reservation.source_key AND sku=line.sku
   AND inventory_class='sellable' AND stale_after>p_now;
  SELECT COALESCE(sum(l.quantity),0) INTO committed FROM public.fulfillment_inventory_reservation_lines l
   JOIN public.fulfillment_inventory_reservations rr ON rr.id=l.reservation_id WHERE rr.source_key=reservation.source_key AND l.sku=line.sku
   AND rr.id<>reservation.id AND (rr.status='committed' OR (rr.status='held' AND rr.expires_at>p_now));
  IF available IS NULL OR available-committed<line.quantity THEN RAISE EXCEPTION 'subscription_retry_inventory_unavailable' USING ERRCODE='23514'; END IF;
 END LOOP;
 UPDATE public.fulfillment_inventory_reservations SET status='committed',expires_at=NULL,terminal_reason=NULL,updated_at=p_now WHERE id=reservation.id;
 UPDATE public.subscription_retry_obligations SET state='prepared',attempt_sequence=attempt_sequence+1,next_retry_at=NULL,updated_at=p_now WHERE id=o.id RETURNING * INTO o;
 UPDATE public.subscription_retry_recovery_authorizations SET consumed_at=p_now WHERE id=a.id;
 IF real_authority.id IS NOT NULL THEN PERFORM public.payment_method_recovery_authority_freeze(real_authority.id,p_operation_id,p_key,p_input->>'paymentMethodRef',p_now); END IF;
 result:=jsonb_build_object('execute',true,'replayed',false,'obligationId',o.id,'attemptSequence',o.attempt_sequence,
  'cycleId',o.cycle_id,'orderId',o.order_id,'settlementIntentId',o.settlement_intent_id,'identityKey',o.identity_key,
  'operationFingerprint',o.operation_fingerprint,'snapshot',o.cycle_snapshot,'request',p_input);
 INSERT INTO public.subscription_retry_receipts(obligation_id,receipt_key,kind,attempt_sequence,input,result)
 VALUES(o.id,p_key,'prepare',o.attempt_sequence,p_input,result);
 RETURN result;
END;
$$;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.inventory_withhold_consumption(), public.inventory_limit_observed_stock(), public.inventory_confirm_stock_count(text,text,text,uuid) FROM anon'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.inventory_withhold_consumption(), public.inventory_limit_observed_stock(), public.inventory_confirm_stock_count(text,text,text,uuid) FROM authenticated'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.inventory_withhold_consumption(), public.inventory_limit_observed_stock() FROM service_role'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.inventory_confirm_stock_count(text,text,text,uuid) TO service_role'; END IF; END; $$;
