-- A captured order buys one shared delivery. Each recurring partition has its
-- own activation duty, subsequent contract and paid first cycle. No backfill.
CREATE TABLE public.subscription_purchase_groups (
  order_id uuid NOT NULL REFERENCES public.commerce_orders(id),
  cadence_days integer NOT NULL CHECK (cadence_days BETWEEN 1 AND 3660),
  source_ordinals integer[] NOT NULL CHECK (NOT source_ordinals='{}'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','refund_required','refunded')),
  acceptance_id uuid REFERENCES public.subscription_terms_acceptances(id),
  purchase_facts jsonb,
  edit_window_hours integer CHECK (edit_window_hours BETWEEN 1 AND 720),
  activation_key text,
  subscription_id uuid UNIQUE REFERENCES public.subscriptions(id),
  cycle_id uuid UNIQUE REFERENCES public.subscription_cycles(id),
  failure_code text,
  sandbox_refund jsonb CHECK (sandbox_refund IS NULL OR status='refunded'),
  PRIMARY KEY (order_id,cadence_days),
  CHECK ((status='active')=(subscription_id IS NOT NULL) AND (status='active')=(cycle_id IS NOT NULL)),
  CHECK ((purchase_facts IS NOT NULL)=(acceptance_id IS NOT NULL)
    AND (purchase_facts IS NOT NULL)=(activation_key IS NOT NULL)
    AND (purchase_facts IS NOT NULL)=(edit_window_hours IS NOT NULL)
    AND (NOT status='active' OR purchase_facts IS NOT NULL))
);
CREATE INDEX subscription_purchase_groups_pending ON public.subscription_purchase_groups(order_id,cadence_days)
  WHERE status IN ('pending','refund_required');
ALTER TABLE public.subscription_purchase_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscription_purchase_groups FROM PUBLIC;

-- Run at order insertion so both draft writers share this check. A partition
-- uses physical keys (including every share of a virtual bundle), never SKU.
CREATE FUNCTION public.subscription_purchase_groups_check() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  draft jsonb:=NEW.metadata->'orderDraftSnapshot';
  context jsonb:=draft->'context';
  plans jsonb:=context->'renewalGroups';
  selection jsonb;
  shipping jsonb:=context->'shippingTerms';
  plan jsonb;
  previous_cadence integer:=0;
  subtotal numeric;
  charge numeric;
BEGIN
  IF plans IS NULL AND NEW.metadata#>'{quoteSnapshot,quote,context,renewalGroups}' IS NULL THEN RETURN NEW; END IF;
  selection:=public.commerce_checkout_purchase_selection_v2(NEW.metadata->'quoteSnapshot',draft);
  IF selection->'subscription' IS NULL OR jsonb_typeof(plans) IS DISTINCT FROM 'array'
    OR jsonb_array_length(plans) NOT BETWEEN 2 AND 50
    OR plans#>'{0,cadenceDays}' IS DISTINCT FROM selection#>'{subscription,cadenceDays}'
    OR coalesce(context->'promoCodes','[]')<>'[]' OR context ?| ARRAY['acquisitionTerms','starterPack']
    OR context#>'{starterRenewalTerms,starterPack}' IS NOT NULL
    OR draft->'discounts' IS DISTINCT FROM '[]'::jsonb
    OR draft#>'{totals,discountTotalGross,amountMinor}' IS DISTINCT FROM '0'::jsonb
    OR coalesce(draft#>'{totals,shippingDiscountGross,amountMinor}','0')<>'0'
    OR (SELECT jsonb_agg(k ORDER BY k) FROM jsonb_array_elements(plans) p
         CROSS JOIN LATERAL jsonb_array_elements(p->'lineKeys') k) IS DISTINCT FROM
       (SELECT jsonb_agg(l->'lineKey' ORDER BY l->'lineKey') FROM jsonb_array_elements(selection->'lines') l
         WHERE l->>'mode'='subscription')
    OR EXISTS (SELECT FROM jsonb_array_elements(context->'bundleAllocations') a
      JOIN jsonb_array_elements(plans) p ON p->'lineKeys' ? (a->>'lineKey')
      GROUP BY a->'bundleLineKey' HAVING count(DISTINCT p->'cadenceDays')>1) THEN
    RAISE EXCEPTION 'commerce_order_draft_invalid_renewal_groups' USING ERRCODE='22023';
  END IF;
  FOR plan IN SELECT value FROM jsonb_array_elements(plans) LOOP
    SELECT sum((q->>'quantity')::numeric*(q#>>'{unitPriceGross,amountMinor}')::numeric) INTO subtotal
      FROM jsonb_array_elements(selection->'lines') WITH ORDINALITY AS selected(l,i)
      JOIN jsonb_array_elements(draft->'lines') WITH ORDINALITY AS priced(q,i) USING(i)
      WHERE plan->'lineKeys' ? (l->>'lineKey');
    charge:=CASE WHEN shipping IS NULL THEN coalesce((draft#>>'{totals,shippingGross,amountMinor}')::numeric,0)
      WHEN subtotal>=(shipping->>'freeThresholdMinor')::numeric THEN 0 ELSE (shipping->>'flatMinor')::numeric END;
    IF jsonb_typeof(plan->'cadenceDays') IS DISTINCT FROM 'number' OR plan->>'cadenceDays' !~ '^[1-9][0-9]{0,3}$'
      OR (plan->>'cadenceDays')::integer NOT BETWEEN previous_cadence+1 AND 3660 OR charge IS NULL OR charge<0
      OR subtotal IS NULL OR subtotal<=0 OR subtotal+charge>9007199254740991
      OR plan IS DISTINCT FROM jsonb_build_object('lineKeys',plan->'lineKeys','cadenceDays',plan->'cadenceDays',
        'productMinor',subtotal,'shippingMinor',charge,'totalMinor',subtotal+charge) THEN
      RAISE EXCEPTION 'commerce_order_draft_invalid_renewal_groups' USING ERRCODE='22023';
    END IF;
    previous_cadence:=(plan->>'cadenceDays')::integer;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscription_purchase_groups_check BEFORE INSERT ON public.commerce_orders
  FOR EACH ROW EXECUTE FUNCTION public.subscription_purchase_groups_check();

-- No host callback or registration is needed for a captured duty to exist.
CREATE FUNCTION public.subscription_capture_purchase_groups(p_order_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE context jsonb;
BEGIN
  SELECT metadata#>'{orderDraftSnapshot,context}' INTO context FROM public.commerce_orders
    WHERE id=p_order_id AND status='paid' FOR UPDATE;
  IF context->'renewalGroups' IS NULL THEN RETURN; END IF;
  INSERT INTO public.subscription_purchase_groups(order_id,cadence_days,source_ordinals)
    SELECT p_order_id,(p->>'cadenceDays')::integer,array_agg(i::integer ORDER BY i)
    FROM jsonb_array_elements(context->'renewalGroups') p
    JOIN jsonb_array_elements(context#>'{purchaseSelection,lines}') WITH ORDINALITY AS selected(l,i)
      ON p->'lineKeys' ? (l->>'lineKey')
    GROUP BY p->>'cadenceDays'
    ON CONFLICT (order_id,cadence_days) DO NOTHING;
END;
$$;
CREATE FUNCTION public.subscription_purchase_groups_capture() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status='paid' AND OLD.status IS DISTINCT FROM NEW.status
    AND NEW.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL THEN
    PERFORM public.subscription_capture_purchase_groups(NEW.id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscription_purchase_groups_capture AFTER UPDATE OF status ON public.commerce_orders
  FOR EACH ROW EXECUTE FUNCTION public.subscription_purchase_groups_capture();

-- The original activation writers always insert an attachment, even when
-- registration failed. Reject both writes and keep legacy repair batches moving.
CREATE FUNCTION public.subscription_reject_group_attachment() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF EXISTS(SELECT FROM public.commerce_orders WHERE id=NEW.order_id
    AND metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL) THEN
    RAISE EXCEPTION 'subscription_purchase_groups_required' USING ERRCODE='22023';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscription_reject_group_attachment BEFORE INSERT ON public.subscription_renewal_attachments
  FOR EACH ROW EXECUTE FUNCTION public.subscription_reject_group_attachment();

CREATE OR REPLACE FUNCTION public.subscription_reconcile_paid_activation_gaps(
  p_limit integer DEFAULT 200,
  p_now timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_limit constant integer := greatest(1, least(COALESCE(p_limit, 200), 1000));
  v_repaired integer := 0;
  v_overdue integer := 0;
  v_activation public.subscription_activations%ROWTYPE;
  v_gap record;
BEGIN
  FOR v_gap IN
    SELECT gap.order_id, gap.paid_at, intent.external_ref, intent.id AS intent_id
      FROM public.subscription_paid_activation_gaps gap
      JOIN public.commerce_settlement_intents intent ON intent.id = gap.settlement_intent_id
      JOIN public.commerce_orders purchase ON purchase.id=gap.order_id
     WHERE purchase.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NULL
     ORDER BY gap.paid_at ASC
     LIMIT v_limit
  LOOP
    SELECT * INTO v_activation FROM public.subscription_activations
     WHERE order_id = v_gap.order_id FOR UPDATE;
    CONTINUE WHEN NOT FOUND OR v_activation.state <> 'provisional';

    PERFORM public.subscription_activation_commit(
      v_activation,
      'subscription-activation-repair:' || v_gap.order_id::text,
      encode(sha256(convert_to(
        COALESCE(v_gap.external_ref, v_gap.intent_id::text), 'UTF8')), 'hex'),
      COALESCE(v_gap.paid_at, p_now),
      true);
    v_repaired := v_repaired + 1;
  END LOOP;

  SELECT count(*) INTO v_overdue FROM public.subscription_paid_activation_gaps;

  RETURN jsonb_build_object('repaired', v_repaired, 'overdue', v_overdue);
END;
$$;

-- Validate the complete receipt once against the original physical purchase.
-- Retain per-group facts before attempting any child. Lost acknowledgements
-- cannot change the payment identity, edit window or registered terms.
CREATE FUNCTION public.subscription_register_purchase_groups(
  p_key text,p_order_id uuid,p_fingerprint text,p_edit_window_hours integer,p_facts jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  activation public.subscription_activations;
  acceptance uuid;
  disclosure jsonb;
  intent public.commerce_settlement_intents;
  attempt public.payment_simulator_attempts;
  duty public.subscription_purchase_groups;
  plan jsonb;
  facts jsonb;
  lines jsonb;
  pricing jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  -- A delayed first callback may arrive after dispatch. The captured intent,
  -- declaration, immutable receipt and method still have to agree.
  SELECT * INTO activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO attempt FROM public.payment_simulator_attempts
    WHERE settlement_intent_id=intent.id AND is_active AND state='captured';
  PERFORM public.subscription_activation__check_edit_window(p_edit_window_hours);
  disclosure:=purchase.metadata#>'{orderDraftSnapshot,context,termsDisclosure}';
  SELECT id INTO acceptance FROM public.subscription_terms_acceptances
    WHERE order_id=p_order_id AND client_id=purchase.client_id AND subscription_id IS NULL AND pricing_mode='gross_fixed'
      AND disclosure_version=disclosure->>'disclosureVersion' AND rendered_disclosure=disclosure->>'renderedDisclosure'
      AND pricing_mode=disclosure->>'pricingMode' AND accepted_at=(disclosure->>'acceptedAt')::timestamptz;
  IF acceptance IS NULL OR activation.id IS NULL
    OR (activation.state='compensated' AND EXISTS (SELECT FROM public.subscription_purchase_groups
      WHERE order_id=p_order_id AND status<>'refunded'))
    OR activation.client_id IS DISTINCT FROM purchase.client_id OR p_key IS NULL OR length(btrim(p_key))<8
    OR purchase.status NOT IN ('paid','fulfillment_pending','fulfilled')
    OR NOT EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id)
    OR intent.status IS DISTINCT FROM 'settled' OR intent.channel_key IS DISTINCT FROM 'sandbox'
    OR (intent.amount_minor,intent.currency_code) IS DISTINCT FROM (purchase.total_amount_minor,purchase.currency_code)
    OR attempt.id IS NULL
    OR p_facts->>'settlementChannelKey' IS DISTINCT FROM 'sandbox'
    OR p_facts->'acquisitionRef' IS DISTINCT FROM 'null'::jsonb OR p_facts#>'{renewalTerms,starterPack}' IS NOT NULL THEN
    RAISE EXCEPTION 'subscription_purchase_groups_not_ready' USING ERRCODE='22023';
  END IF;
  IF p_fingerprint IS DISTINCT FROM encode(sha256(convert_to(coalesce(intent.external_ref,intent.id::text),'UTF8')),'hex') THEN
    RAISE EXCEPTION 'subscription_activation_payment_fingerprint_conflict' USING ERRCODE='23505';
  END IF;
  IF activation.state='provisional' AND EXISTS (SELECT FROM public.subscription_activations
      WHERE activation_idempotency_key=p_key) THEN
    RAISE EXCEPTION 'subscription_activation_key_conflict' USING ERRCODE='23505';
  END IF;
  PERFORM public.subscription_register_renewal_purchase_with_shipping__validate(p_facts,purchase,activation);
  PERFORM public.subscription_validate_purchase_lines(purchase,p_facts);
  p_facts:=public.subscription_register_renewal_purchase_with_shipping__normalize(p_facts,activation);
  IF (p_facts->>'authorizationRef',p_facts->>'methodRef',p_facts->>'methodEvidenceRef',p_facts->>'payerAccountRef',
      (p_facts->>'unattendedChargeAuthorizedAt')::timestamptz) IS DISTINCT FROM
    (attempt.authorization_ref,attempt.method_ref,attempt.method_evidence_ref,attempt.payer_account_ref,attempt.unattended_charge_authorized_at) THEN
    RAISE EXCEPTION 'subscription_renewal_purchase_conflict' USING ERRCODE='23505';
  END IF;
  PERFORM public.subscription_renewal_registration__purchase_selection(purchase,p_facts);
  IF purchase.catalog_acceptance IS NOT NULL THEN PERFORM public.catalog_order_acceptance_final(p_order_id); END IF;
  FOR duty IN SELECT * FROM public.subscription_purchase_groups WHERE order_id=p_order_id ORDER BY cadence_days FOR UPDATE LOOP
    SELECT p INTO STRICT plan FROM jsonb_array_elements(purchase.metadata#>'{orderDraftSnapshot,context,renewalGroups}') p
      WHERE p->'cadenceDays'=to_jsonb(duty.cadence_days);
    SELECT jsonb_agg(l ORDER BY i),jsonb_agg(p ORDER BY i) FILTER (WHERE p IS NOT NULL) INTO lines,pricing
      FROM jsonb_array_elements(p_facts->'lines') WITH ORDINALITY AS purchased(l,i)
      LEFT JOIN jsonb_array_elements(p_facts#>'{renewalTerms,linePricing}') WITH ORDINALITY AS prices(p,i) USING(i)
      WHERE (l->>'lineOrdinal')::integer=ANY(duty.source_ordinals);
    facts:=p_facts||jsonb_build_object('cadenceDays',duty.cadence_days,'shippingAmountMinor',plan->'shippingMinor','lines',lines);
    IF pricing IS NOT NULL THEN facts:=jsonb_set(facts,'{renewalTerms,linePricing}',pricing); END IF;
    IF duty.purchase_facts IS NOT NULL THEN
      IF (duty.purchase_facts,duty.acceptance_id,duty.edit_window_hours) IS DISTINCT FROM
        (facts,acceptance,coalesce(p_edit_window_hours,72)) THEN
        RAISE EXCEPTION 'subscription_renewal_purchase_conflict' USING ERRCODE='23505';
      END IF;
      -- Registration and activation commit separately. If another order won
      -- the key in between, retry only the key after checking the frozen facts.
      IF activation.state='provisional' AND EXISTS (SELECT FROM public.subscription_activations
          WHERE activation_idempotency_key=duty.activation_key) THEN
        UPDATE public.subscription_purchase_groups SET activation_key=p_key
          WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
      END IF;
    ELSIF activation.state<>'compensated' THEN
      UPDATE public.subscription_purchase_groups SET purchase_facts=facts,acceptance_id=acceptance,
        activation_key=p_key,edit_window_hours=coalesce(p_edit_window_hours,72)
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
    END IF;
  END LOOP;
END;
$$;

-- Mask other groups without renumbering the purchased lines. The existing
-- bundle owner retains only recurring components, including their split prices.
CREATE FUNCTION public.subscription_write_purchase_group(
  purchase public.commerce_orders,duty public.subscription_purchase_groups,paid_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  draft jsonb:=purchase.metadata->'orderDraftSnapshot';
  facts jsonb:=duty.purchase_facts;
  template jsonb;
  basket jsonb;
  accepted jsonb;
  contract uuid;
  initial_cycle uuid;
  due_at timestamptz:=paid_at+duty.cadence_days*interval '24 hours';
  event_key text:='purchase:'||purchase.id||':'||duty.cadence_days;
BEGIN
  IF draft#>'{context,bundleAllocations}' IS NOT NULL THEN
    draft:=jsonb_set(draft,'{context,purchaseSelection,subscription,cadenceDays}',to_jsonb(duty.cadence_days));
    SELECT public.subscription_bundle_template(jsonb_set(draft,'{context,purchaseSelection,lines}',
      jsonb_agg(CASE WHEN i=ANY(duty.source_ordinals) THEN item ELSE item||'{"mode":"one_time"}'::jsonb END ORDER BY i)))
      INTO template FROM jsonb_array_elements(draft#>'{context,purchaseSelection,lines}') WITH ORDINALITY AS selected(item,i);
  END IF;
  IF purchase.catalog_acceptance IS NOT NULL THEN
    basket:=public.catalog_retained_basket_v2(facts->'lines',true);
    SELECT CASE WHEN count(*)>0 THEN jsonb_build_object('schemaVersion',2,'lines',jsonb_agg(ref ORDER BY i)) END
      INTO accepted FROM jsonb_array_elements(purchase.catalog_acceptance->'lines') WITH ORDINALITY AS refs(ref,i)
      WHERE basket ? (ref->>'skuCode');
  END IF;
  INSERT INTO public.subscriptions(client_id,status,cadence_days,next_cycle_at,started_at,edit_window_hours)
    VALUES(purchase.client_id,'active',duty.cadence_days,due_at,paid_at,duty.edit_window_hours) RETURNING id INTO contract;
  INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status)
    VALUES(contract,paid_at,'paid') RETURNING id INTO initial_cycle;
  INSERT INTO public.subscription_renewal_terms(subscription_id,currency_code,stock_source_key,settlement_channel_key,
    unattended_charge_authorized_at,authorization_ref,payer_account_ref,catalog_acceptance,bundle_template)
    VALUES(contract,purchase.currency_code,facts->>'stockSourceKey','sandbox',
      (facts->>'unattendedChargeAuthorizedAt')::timestamptz,facts->>'authorizationRef',facts->>'payerAccountRef',accepted,template);
  IF template IS NOT NULL THEN
    PERFORM public.subscription_project_bundle_stock(contract,template);
  ELSE
    INSERT INTO public.subscription_renewal_term_lines(subscription_id,line_ordinal,sku,quantity,unit_amount_minor)
      SELECT contract,(l->>'lineOrdinal')::integer,l->>'sku',(l->>'quantity')::integer,(l->>'unitAmountMinor')::bigint
      FROM jsonb_array_elements(facts->'lines') l;
  END IF;
  IF template IS NULL OR accepted IS NOT NULL THEN
    INSERT INTO public.subscription_lines(subscription_id,variant_id,quantity,sort_order,is_addon,unit_price_minor,currency_code)
      SELECT contract,k.id,l.quantity,l.line_ordinal-1,coalesce((SELECT (p->>'isAddon')::boolean
          FROM jsonb_array_elements(facts#>'{renewalTerms,linePricing}') p WHERE p->>'sku'=l.sku),false),
        l.unit_amount_minor,purchase.currency_code
      FROM public.subscription_renewal_term_lines l JOIN public.catalog_skus k ON k.sku=l.sku
      WHERE l.subscription_id=contract;
    PERFORM public.catalog_bind_template_v2(contract,accepted,basket);
  END IF;
  INSERT INTO public.subscription_method_states(subscription_id,health_state,method_ref,evidence_ref)
    VALUES(contract,'healthy',facts->>'methodRef',facts->>'methodEvidenceRef');
  INSERT INTO public.subscription_method_state_events(event_key,subscription_id,input)
    VALUES(event_key,contract,jsonb_build_object('methodRef',facts->>'methodRef','healthState','healthy',
      'evidenceRef',facts->>'methodEvidenceRef'));
  UPDATE public.subscription_purchase_groups SET status='active',subscription_id=contract,cycle_id=initial_cycle,failure_code=NULL
    WHERE order_id=purchase.id AND cadence_days=duty.cadence_days;
  SELECT next_cycle_at INTO due_at FROM public.subscriptions WHERE id=contract;
  INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload,occurred_at)
    VALUES(contract,'subscription.activated',event_key,jsonb_build_object('orderId',purchase.id,
      'cadenceDays',duty.cadence_days,'nextCycleAt',due_at,'repaired',duty.failure_code IS NOT NULL),paid_at);
  RETURN initial_cycle;
END;
$$;

-- The first success supplies the legacy order anchor. The declaration keeps
-- its original cadence even if that group has to be retried. A subtransaction
-- rolls back all effects of a failed child without undoing sibling contracts.
CREATE FUNCTION public.subscription_resume_purchase_groups(p_order_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  purchase public.commerce_orders;
  activation public.subscription_activations;
  intent public.commerce_settlement_intents;
  duty public.subscription_purchase_groups;
  initial_cycle uuid;
  replay boolean:=true;
  failed_constraint text;
  result jsonb;
BEGIN
  SELECT * INTO purchase FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO activation FROM public.subscription_activations WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id FOR UPDATE;
  IF NOT EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id)
    OR EXISTS(SELECT FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND status<>'refunded'
      AND (purchase_facts IS NULL OR activation.state='compensated'))
    OR activation.id IS NULL OR purchase.client_id IS DISTINCT FROM activation.client_id
    OR intent.status IS DISTINCT FROM 'settled' OR intent.channel_key IS DISTINCT FROM 'sandbox' THEN
    RAISE EXCEPTION 'subscription_purchase_groups_not_ready' USING ERRCODE='22023';
  END IF;
  FOR duty IN SELECT * FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND status='pending'
    ORDER BY (cadence_days=activation.cadence_days) DESC,cadence_days FOR UPDATE LOOP
    IF purchase.status NOT IN ('paid','fulfillment_pending','fulfilled') OR EXISTS(
      SELECT FROM public.payment_order_refund_requests r CROSS JOIN LATERAL jsonb_array_elements(r.positions) pos
      WHERE r.intent_id=intent.id AND r.status<>'refused' AND (pos->>'sourceOrdinal')::integer=ANY(duty.source_ordinals)
    ) THEN
      UPDATE public.subscription_purchase_groups SET failure_code='refund_reconciliation_required'
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
      CONTINUE;
    END IF;
    BEGIN
      initial_cycle:=public.subscription_write_purchase_group(purchase,duty,intent.settled_at);
      IF activation.state='provisional' THEN
        UPDATE public.commerce_orders SET subscription_cycle_id=initial_cycle WHERE id=p_order_id;
        UPDATE public.subscription_activations SET state='active',activated_at=intent.settled_at,
          subscription_id=(SELECT subscription_id FROM public.subscription_cycles WHERE id=initial_cycle),
          activation_idempotency_key=duty.activation_key,repaired=duty.failure_code IS NOT NULL,
          payment_fingerprint=encode(sha256(convert_to(coalesce(intent.external_ref,intent.id::text),'UTF8')),'hex')
          WHERE order_id=p_order_id RETURNING * INTO activation;
      END IF;
      replay:=false;
    EXCEPTION WHEN data_exception OR integrity_constraint_violation OR raise_exception OR lock_not_available THEN
      GET STACKED DIAGNOSTICS failed_constraint=CONSTRAINT_NAME;
      IF failed_constraint='subscription_activations_activation_idempotency_key_key' THEN
        RAISE EXCEPTION 'subscription_activation_key_conflict' USING ERRCODE='23505';
      END IF;
      UPDATE public.subscription_purchase_groups SET failure_code=SQLSTATE
        WHERE order_id=p_order_id AND cadence_days=duty.cadence_days;
    END;
  END LOOP;
  SELECT jsonb_agg(jsonb_build_object('cadenceDays',cadence_days,'status',status,'failureCode',failure_code,
    'subscriptionId',subscription_id,'cycleId',cycle_id,'sourceOrdinals',source_ordinals)
    ORDER BY (cadence_days=activation.cadence_days) DESC,cadence_days)
    INTO result FROM public.subscription_purchase_groups WHERE order_id=p_order_id;
  RETURN jsonb_build_object('activation',public.subscription_activation_answer(activation,replay),'groups',result);
END;
$$;

-- Both refund writers hold the order lock. Only the last settled group can
-- close a provisional declaration. The paid order may include one-time goods.
CREATE FUNCTION public.subscription_close_refunded_groups() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  IF NEW.status='refunded' AND NOT EXISTS (SELECT FROM public.subscription_purchase_groups
      WHERE order_id=NEW.order_id AND status<>'refunded') THEN
    UPDATE public.subscription_activations SET state='compensated',compensated_at=clock_timestamp()
      WHERE order_id=NEW.order_id AND state='provisional';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER subscription_close_refunded_groups AFTER UPDATE OF status ON public.subscription_purchase_groups
  FOR EACH ROW EXECUTE FUNCTION public.subscription_close_refunded_groups();

-- Permanently fence just this unactivated group. Return the outstanding
-- physical units for the existing refund owner. Only settled positions with
-- provider evidence close this duty. Shared first delivery stays on the order.
CREATE FUNCTION public.subscription_purchase_group_refund(p_order_id uuid,p_cadence_days integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  duty public.subscription_purchase_groups;
  remaining jsonb;
  result text;
BEGIN
  PERFORM 1 FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO duty FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND cadence_days=p_cadence_days FOR UPDATE;
  IF NOT FOUND OR duty.status='active' THEN
    RAISE EXCEPTION 'subscription_purchase_group_refund_not_allowed' USING ERRCODE='22023';
  END IF;
  IF duty.status='refunded' THEN RETURN jsonb_build_object('status','refunded','lines','[]'::jsonb); END IF;
  WITH settled AS (
    SELECT (p->>'sourceOrdinal')::integer AS ordinal,sum((p->>'quantity')::integer) AS units
    FROM public.commerce_settlement_intents i JOIN public.payment_order_refund_requests r ON r.intent_id=i.id
    CROSS JOIN LATERAL jsonb_array_elements(r.positions) p
    WHERE i.order_id=p_order_id AND r.status='settled' AND r.evidence_id IS NOT NULL GROUP BY 1
  ), unpaid AS (
    SELECT ordinal,(draft->>'quantity')::integer-coalesce(units,0) AS quantity
    FROM public.commerce_orders o CROSS JOIN LATERAL jsonb_array_elements(o.metadata#>'{orderDraftSnapshot,lines}')
      WITH ORDINALITY AS items(draft,ordinal) LEFT JOIN settled USING(ordinal)
    WHERE o.id=p_order_id AND ordinal=ANY(duty.source_ordinals)
  )
  SELECT jsonb_agg(jsonb_build_object('sourceOrdinal',ordinal,'quantity',quantity) ORDER BY ordinal)
    INTO remaining FROM unpaid WHERE quantity>0;
  result:=CASE WHEN remaining IS NULL THEN 'refunded' ELSE 'refund_required' END;
  UPDATE public.subscription_purchase_groups SET status=result WHERE order_id=p_order_id AND cadence_days=p_cadence_days;
  RETURN jsonb_build_object('status',result,'lines',coalesce(remaining,'[]'::jsonb));
END;
$$;

-- A simulator capture has no provider state. Its explicit test refund is a
-- local receipt only, with the same paid-ordinal and inclusive VAT projection.
-- Never create a provider observation, cash entry or tax posting here.
CREATE FUNCTION public.subscription_simulate_group_refund(p_order_id uuid,p_cadence_days integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  duty public.subscription_purchase_groups;
  intent public.commerce_settlement_intents;
  target jsonb;
  positions jsonb;
  receipt jsonb;
BEGIN
  PERFORM 1 FROM public.commerce_orders WHERE id=p_order_id FOR UPDATE;
  SELECT * INTO intent FROM public.commerce_settlement_intents WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO duty FROM public.subscription_purchase_groups WHERE order_id=p_order_id AND cadence_days=p_cadence_days FOR UPDATE;
  IF duty.sandbox_refund IS NOT NULL THEN RETURN duty.sandbox_refund; END IF;
  IF duty.status IS DISTINCT FROM 'refund_required' OR intent.status IS DISTINCT FROM 'settled'
    OR intent.channel_key IS DISTINCT FROM 'sandbox' OR EXISTS(SELECT FROM public.payment_provider_states WHERE id=intent.id)
    OR NOT EXISTS(SELECT FROM public.payment_simulator_attempts a JOIN public.payment_simulator_observations e
      ON e.id=a.last_observation_id AND e.attempt_id=a.id WHERE a.settlement_intent_id=intent.id
        AND a.is_active AND a.state='captured' AND e.outcome='captured') THEN
    RAISE EXCEPTION 'subscription_simulated_refund_not_allowed' USING ERRCODE='22023';
  END IF;
  target:=public.subscription_purchase_group_refund(p_order_id,p_cadence_days);
  positions:=public.payment_order_refund_positions(p_order_id,jsonb_build_object('kind','lines','lines',target->'lines'));
  SELECT jsonb_build_object('kind','sandbox_group_refund','simulationId',gen_random_uuid(),'simulatedAt',clock_timestamp(),
    'orderId',p_order_id,'cadenceDays',p_cadence_days,'currency',intent.currency_code,'positions',positions,
    'amountMinor',sum((p->>'amountMinor')::bigint)) INTO receipt FROM jsonb_array_elements(positions) p;
  UPDATE public.subscription_purchase_groups SET status='refunded',sandbox_refund=receipt
    WHERE order_id=p_order_id AND cadence_days=p_cadence_days;
  RETURN receipt;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_renewal_purchase_terms(p_subscription_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT jsonb_build_object('templateId',purchase_facts->'templateId','shippingAmountMinor',purchase_facts->'shippingAmountMinor',
    'acquisitionRef',purchase_facts->'acquisitionRef') || CASE WHEN purchase_facts ? 'renewalTerms'
      THEN jsonb_build_object('renewalTerms',purchase_facts->'renewalTerms') ELSE '{}'::jsonb END || lineage
  FROM (
    SELECT purchase_facts, '{}'::jsonb AS lineage FROM public.subscription_renewal_attachments
      WHERE subscription_id=p_subscription_id AND completed_at IS NOT NULL
    UNION ALL SELECT purchase_facts, jsonb_build_object('purchaseGroup',jsonb_build_object('orderId',order_id,'cycleId',cycle_id))
      FROM public.subscription_purchase_groups WHERE subscription_id=p_subscription_id AND status='active'
  ) accepted;
$$;

CREATE OR REPLACE FUNCTION public.subscription_renewal_purchase_facts(p_subscription_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT public.subscription_renewal_purchase_terms(p_subscription_id)-'renewalTerms'-'purchaseGroup';
$$;

CREATE OR REPLACE FUNCTION public.subscription_transition_sandbox_method(p_subscription_id uuid,p_event_key text,
  p_expected_state text,p_health_state text,p_method_ref text,p_evidence_ref text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_input jsonb; v_existing jsonb; v_state text;
BEGIN
  IF p_event_key IS NULL OR char_length(p_event_key) NOT BETWEEN 8 AND 180
    OR p_method_ref IS NULL OR char_length(btrim(p_method_ref)) NOT BETWEEN 1 AND 180
    OR p_evidence_ref IS NULL OR char_length(btrim(p_evidence_ref)) NOT BETWEEN 1 AND 180
    OR p_health_state IS NULL OR p_health_state NOT IN ('healthy','method_missing','mandate_not_chargeable_unattended','pending_activation') THEN
    RAISE EXCEPTION 'subscription_sandbox_method_invalid' USING ERRCODE='22023'; END IF;
  v_input:=jsonb_build_object('expectedState',p_expected_state,'healthState',p_health_state,'methodRef',p_method_ref,'evidenceRef',p_evidence_ref);
  SELECT health_state INTO v_state FROM public.subscription_method_states WHERE subscription_id=p_subscription_id FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM public.subscription_renewal_attachments WHERE subscription_id=p_subscription_id
    AND completed_at IS NOT NULL AND purchase_facts->>'settlementChannelKey'='sandbox'
    UNION ALL SELECT 1 FROM public.subscription_purchase_groups WHERE subscription_id=p_subscription_id
    AND status='active' AND purchase_facts->>'settlementChannelKey'='sandbox') THEN
    RAISE EXCEPTION 'subscription_sandbox_method_missing' USING ERRCODE='22023'; END IF;
  SELECT input INTO v_existing FROM public.subscription_method_state_events WHERE event_key=p_event_key;
  IF FOUND THEN
    IF v_existing IS DISTINCT FROM v_input OR NOT EXISTS(SELECT 1 FROM public.subscription_method_state_events
      WHERE event_key=p_event_key AND subscription_id=p_subscription_id) THEN
      RAISE EXCEPTION 'subscription_sandbox_method_conflict' USING ERRCODE='23505'; END IF;
    RETURN jsonb_build_object('healthState',p_health_state,'replayed',true); END IF;
  IF v_state IS DISTINCT FROM p_expected_state THEN
    RAISE EXCEPTION 'subscription_sandbox_method_stale' USING ERRCODE='40001'; END IF;
  INSERT INTO public.subscription_method_state_events(event_key,subscription_id,input) VALUES(p_event_key,p_subscription_id,v_input);
  UPDATE public.subscription_method_states SET health_state=p_health_state,narrow_activation_gap=(p_health_state='pending_activation'),
    method_ref=p_method_ref,evidence_ref=p_evidence_ref,updated_at=now()
    WHERE subscription_id=p_subscription_id;
  RETURN jsonb_build_object('healthState',p_health_state,'replayed',false);
END; $$;

-- Renewal and delivery readers need lineage, never method or acceptance data.
CREATE FUNCTION public.subscription_purchase_group_links(p_order_id uuid,p_subscription_id uuid)
RETURNS TABLE(order_id uuid,cadence_days integer,source_ordinals integer[],subscription_id uuid,
  cycle_id uuid,status text,failure_code text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT g.order_id,g.cadence_days,g.source_ordinals,g.subscription_id,g.cycle_id,g.status,g.failure_code
  FROM public.subscription_purchase_groups g
  WHERE (p_order_id IS NOT NULL OR p_subscription_id IS NOT NULL)
    AND (p_order_id IS NULL OR g.order_id=p_order_id)
    AND (p_subscription_id IS NULL OR g.subscription_id=p_subscription_id);
$$;

CREATE OR REPLACE FUNCTION public.catalog_bound_obligations_v2(p_sku_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE sku public.catalog_skus%ROWTYPE; obligations jsonb := '[]'; item record;
 marker jsonb; graduation jsonb; line jsonb; basis integer; codes text[]; manifest jsonb;
 basket jsonb; purchase_basket jsonb; unknown boolean := false;
BEGIN
 -- A filtered or non-owner read cannot prove absence.
 IF EXISTS(SELECT 1 FROM pg_class c WHERE c.oid=ANY(ARRAY[
  'public.catalog_products'::regclass,'public.catalog_skus'::regclass,'public.catalog_publications'::regclass,'public.catalog_publication_heads'::regclass,'public.catalog_sku_revisions'::regclass,
  'public.subscriptions'::regclass,'public.subscription_lines'::regclass,'public.subscription_renewal_terms'::regclass,'public.subscription_renewal_term_lines'::regclass,
  'public.subscription_activations'::regclass,'public.subscription_purchase_groups'::regclass,'public.subscription_renewal_attachments'::regclass,'public.subscription_renewal_operations'::regclass,
  'public.subscription_renewal_outcomes'::regclass,'public.subscription_cycles'::regclass,'public.commerce_orders'::regclass,'public.commerce_order_items'::regclass,
  'public.commerce_order_draft_receipts'::regclass,
  'public.commerce_settlement_intents'::regclass,'public.commerce_order_holds'::regclass,'public.fulfillment_inventory_reservations'::regclass,
  'public.fulfillment_shipments'::regclass,'public.fulfillment_parcel_reservation_sets'::regclass,'public.fulfillment_parcel_lines'::regclass,
  'public.subscription_stock_wait_cases'::regclass,'public.subscription_events'::regclass,'public.subscription_edit_quotes'::regclass,
  'public.subscription_quote_previews'::regclass,'public.subscription_command_receipts'::regclass])
  AND (row_security_active(c.oid) OR NOT pg_has_role(current_user,c.relowner,'USAGE'))) THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unavailable','reason','catalog_obligation_evidence_unavailable');
 END IF;
 SELECT * INTO sku FROM public.catalog_skus WHERE id=p_sku_id;
 IF NOT FOUND THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
 END IF;
 SELECT public.catalog_publication_read_manifest(p.product_id,p.canonical_state,p.digest) INTO manifest
 FROM public.catalog_publications p JOIN public.catalog_publication_heads h
  ON (h.product_id,h.publication_id,h.revision)=(p.product_id,p.id,p.revision)
 WHERE p.product_id=sku.product_id;
 IF manifest->'schemaVersion' IS DISTINCT FROM '3'::jsonb
  OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(manifest->'skus') e WHERE e->'skuId'=to_jsonb(sku.id)
   AND public.catalog_publication_read_sku_revision(sku.product_id,e)->>'code'=sku.sku)
 THEN
  RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
 END IF;
 IF EXISTS(SELECT 1 FROM public.subscriptions s
  LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
  WHERE s.status IN ('active','paused') AND (
   (t.subscription_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.subscription_lines l WHERE l.subscription_id=s.id))
   OR (t.subscription_id IS NOT NULL AND (
      NOT EXISTS(SELECT 1 FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id)
      OR EXISTS(SELECT 1 FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id
       AND NOT EXISTS(SELECT 1 FROM public.catalog_skus k WHERE k.sku=l.sku)))))) THEN unknown:=true; END IF;
 FOR item IN
  SELECT s.id,sl.catalog_sku_revision_id AS revision FROM public.subscriptions s JOIN public.subscription_lines sl ON sl.subscription_id=s.id
   WHERE s.status IN ('active','paused') AND sl.variant_id=sku.id
  UNION
  SELECT s.id,NULL::uuid FROM public.subscriptions s JOIN public.subscription_renewal_term_lines tl ON tl.subscription_id=s.id
   WHERE s.status IN ('active','paused') AND tl.sku=sku.sku
 LOOP
  obligations:=obligations||jsonb_build_array(jsonb_build_object('family','template','sourceId',item.id,'subscriptionId',item.id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',item.revision));
 END LOOP;
 -- After capture, groups have independent obligations. The template census
 -- above covers active children. A refund request alone releases nothing.
 FOR item IN SELECT g.*,o.metadata,o.catalog_acceptance,s.template_version,t.bundle_template
  FROM public.subscription_purchase_groups g JOIN public.commerce_orders o ON o.id=g.order_id
  LEFT JOIN public.subscriptions s ON s.id=g.subscription_id
  LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=g.subscription_id
  WHERE g.status<>'refunded'
 LOOP
  IF public.catalog_order_evidence_v2(item.order_id,item.metadata,item.catalog_acceptance,true) IS NULL THEN
   unknown:=true; CONTINUE;
  END IF;
  IF item.status='active' THEN
   purchase_basket:=public.catalog_retained_basket_v2(item.purchase_facts->'lines',true);
   IF item.bundle_template IS NULL THEN
    IF NOT public.subscription_catalog_purchase_handoff(item.subscription_id,item.template_version,purchase_basket) THEN unknown:=true; END IF;
   ELSIF public.catalog_retained_basket_v2(item.bundle_template->'lines',true) IS DISTINCT FROM
    (SELECT jsonb_object_agg(l.sku,l.quantity) FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=item.subscription_id)
   THEN unknown:=true; END IF;
  ELSIF EXISTS(SELECT FROM jsonb_array_elements(item.metadata#>'{orderDraftSnapshot,lines}') WITH ORDINALITY AS lines(l,i)
    WHERE i=ANY(item.source_ordinals) AND l->>'sku'=sku.sku) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','pending_activation','sourceId',item.order_id,
    'subscriptionId',NULL,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 -- The pending order and its activation/attachment are alternative entry points
 -- to the same handoff. An attachment marker alone is insufficient.
 FOR item IN SELECT o.id,o.metadata,o.catalog_acceptance,a.subscription_id,s.template_version,t.purchase_facts,o AS original_order,
  a.state='active' AND t.completed_at IS NOT NULL AND t.subscription_id=a.subscription_id
   AND EXISTS(SELECT 1 FROM public.subscription_renewal_terms r WHERE r.subscription_id=a.subscription_id)
   AS handed_off
  FROM public.commerce_orders o
  LEFT JOIN public.subscription_activations a ON a.order_id=o.id
  LEFT JOIN public.subscription_renewal_attachments t ON t.order_id=o.id
  LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
  WHERE NOT EXISTS(SELECT FROM public.subscription_purchase_groups g WHERE g.order_id=o.id)
   AND ((t.order_id IS NOT NULL AND t.completed_at IS NULL) OR a.state<>'compensated'
   OR (a.order_id IS NULL AND o.renewal_operation_id IS NULL AND o.status='pending_payment'))
 LOOP
  IF item.handed_off AND (item.metadata#>'{orderDraftSnapshot,context,purchaseSelection}' IS NOT NULL
      OR item.metadata#>'{quoteSnapshot,quote,context,purchaseSelection}' IS NOT NULL) THEN
   basket:=public.subscription_renewal_registration__purchase_selection(item.original_order,item.purchase_facts);
  ELSE
   basket:=public.catalog_order_evidence_v2(item.id,item.metadata,item.catalog_acceptance,true);
  END IF;
  IF basket IS NULL THEN unknown:=true; CONTINUE; END IF;
  IF item.handed_off THEN
   purchase_basket:=public.catalog_retained_basket_v2(item.purchase_facts->'lines',true);
   IF purchase_basket IS DISTINCT FROM basket THEN unknown:=true;
   ELSIF NOT public.subscription_catalog_purchase_handoff(item.subscription_id,item.template_version,purchase_basket) THEN unknown:=true;
   END IF;
   CONTINUE;
  END IF;
  IF basket ? sku.sku THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','pending_activation','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id IS NULL
  AND c.status IN ('planned','payment_pending','retry_scheduled')
  AND NOT EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.subscription_cycle_id=c.id AND o.status<>'cancelled'
   AND (o.status<>'pending_payment' OR o.catalog_acceptance IS NOT NULL OR o.metadata#>'{quoteSnapshot,quote,lines}' IS NOT NULL
    OR o.metadata#>'{orderDraftSnapshot,lines}' IS NOT NULL OR o.metadata#>'{orderSnapshot,lines}' IS NOT NULL
    OR EXISTS(SELECT 1 FROM public.commerce_order_draft_receipts r WHERE r.order_id=o.id)))) THEN unknown:=true; END IF;
 FOR item IN SELECT op.id,op.subscription_id,op.cycle_snapshot,op.operation_fingerprint FROM public.subscription_renewal_operations op
  JOIN public.subscriptions s ON s.id=op.subscription_id
  WHERE op.state NOT IN ('succeeded','refused')
   OR EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id=op.id AND c.status IN ('planned','payment_pending','retry_scheduled'))
   OR (op.state='refused' AND op.terminal_reason IN ('inventory_unavailable','reservation_expired')
    AND s.status='active' AND s.next_cycle_at=op.scheduled_at AND op.attempt_prepared_at IS NULL
    AND op.external_attempt_ref IS NULL AND op.external_attempt_acknowledged_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles c WHERE c.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.renewal_operation_id=op.id)
    AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes r WHERE r.renewal_operation_id=op.id
      AND (r.outcome<>'refused' OR r.reason IS NULL OR r.reason NOT IN ('inventory_unavailable','reservation_expired') OR r.external_ref IS NOT NULL
       OR r.operation_fingerprint<>op.operation_fingerprint OR r.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired'))))
 LOOP
  codes:=public.catalog_frozen_basket_codes_v2(item.cycle_snapshot);
 IF codes IS NULL THEN unknown:=true;
  ELSIF sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','frozen_renewal','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF EXISTS(SELECT 1 FROM public.commerce_orders o WHERE o.status IN ('paid','fulfillment_pending','fulfilled')
  AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false) IS NULL) THEN unknown:=true; END IF;
 -- The order item (never order status) owns the unit of discharge.
 FOR item IN SELECT DISTINCT o.id,c.subscription_id FROM public.commerce_orders o
  LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  JOIN public.commerce_order_items i ON i.order_id=o.id
  WHERE o.status IN ('paid','fulfillment_pending','fulfilled') AND i.sku_id=sku.id
   AND i.quantity IS DISTINCT FROM (SELECT sum(l.quantity) FROM public.fulfillment_parcel_lines l
     JOIN public.fulfillment_parcel_reservation_sets b ON b.shipment_id=l.shipment_id AND b.order_id=o.id
     JOIN public.fulfillment_shipments p ON p.id=l.shipment_id AND p.order_id=o.id
     WHERE l.order_item_id=i.id AND l.sku_id=sku.id AND l.sku=sku.sku AND p.delivered_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=p.id))
 LOOP
  obligations:=obligations||jsonb_build_array(jsonb_build_object('family','outstanding_order','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
 END LOOP;
 FOR item IN SELECT p.id,c.subscription_id,
  (SELECT bool_and(coalesce(b.order_id=p.order_id AND i.order_id=p.order_id AND predecessor.order_id=p.order_id AND k.id=i.sku_id AND l.sku_id=k.id
    AND l.sku=k.sku AND l.quantity<=i.quantity,false))
   FROM public.fulfillment_parcel_lines l JOIN public.fulfillment_parcel_reservation_sets b ON b.shipment_id=l.shipment_id
   JOIN public.commerce_order_items i ON i.id=l.order_item_id LEFT JOIN public.catalog_skus k ON k.id=i.sku_id
   WHERE l.shipment_id=p.id) AND NOT EXISTS(
    SELECT 1 FROM public.commerce_order_items i WHERE i.order_id=p.order_id AND i.sku_id IS NOT NULL
     AND i.quantity IS DISTINCT FROM (SELECT sum(l.quantity) FROM public.fulfillment_parcel_lines l
      WHERE l.shipment_id=p.id AND l.order_item_id=i.id)) AS attributed,
  EXISTS(SELECT 1 FROM public.fulfillment_parcel_lines l WHERE l.shipment_id=p.id AND l.sku_id=sku.id) AS matches
  FROM public.fulfillment_shipments p JOIN public.fulfillment_shipments predecessor ON predecessor.id=p.replaces_shipment_id
  JOIN public.commerce_orders o ON o.id=p.order_id LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
  WHERE p.delivered_at IS NULL AND NOT EXISTS(SELECT 1 FROM public.fulfillment_shipments next WHERE next.replaces_shipment_id=p.id)
 LOOP
  IF item.attributed IS DISTINCT FROM true OR NOT EXISTS(
   SELECT 1 FROM public.fulfillment_shipments p JOIN public.commerce_orders o ON o.id=p.order_id
    WHERE p.id=item.id AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false) IS NOT NULL
  ) THEN unknown:=true;
  ELSIF item.matches THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','replacement','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 FOR item IN SELECT w.id,w.subscription_id,w.cycle_snapshot,w.fingerprint,
  op.subscription_id=w.subscription_id AND op.scheduled_at=w.scheduled_at AND op.cycle_number=w.cycle_number
    AND op.cycle_snapshot=w.cycle_snapshot AND op.operation_fingerprint=w.fingerprint AND op.identity_key=w.identity_key AS bound,
  w.state='resumed' AND EXISTS(
   SELECT 1 FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
   JOIN public.fulfillment_shipments p ON p.id=w.fulfillment_id AND p.order_id=o.id AND p.replaces_shipment_id IS NULL
   WHERE o.id=w.order_id AND c.id=w.cycle_id AND c.subscription_id=w.subscription_id AND c.renewal_operation_id=w.renewal_operation_id
    AND o.renewal_operation_id=w.renewal_operation_id AND o.status IN ('paid','fulfillment_pending','fulfilled') AND c.status='paid'
    AND p.status NOT IN ('cancelled','exception')
    AND EXISTS(SELECT 1 FROM public.commerce_settlement_intents i WHERE i.order_id=o.id AND i.status='settled')
    AND EXISTS(SELECT 1 FROM public.fulfillment_inventory_reservations r WHERE r.renewal_operation_id=w.renewal_operation_id AND r.status='consumed')
    AND NOT EXISTS(SELECT 1 FROM public.commerce_order_holds h WHERE h.order_id=o.id AND h.status='active')
    AND public.catalog_order_evidence_v2(o.id,o.metadata,o.catalog_acceptance,false)=public.catalog_retained_basket_v2(w.cycle_snapshot->'lines')) AS handed_off
  FROM public.subscription_stock_wait_cases w LEFT JOIN public.subscription_renewal_operations op ON op.id=w.renewal_operation_id
  WHERE w.state IN ('waiting','stock_secured','resumed')
 LOOP
  codes:=public.catalog_frozen_basket_codes_v2(item.cycle_snapshot);
  IF item.bound IS DISTINCT FROM true OR codes IS NULL THEN unknown:=true;
  ELSIF item.handed_off IS DISTINCT FROM true AND sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','stock_wait','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 FOR item IN SELECT a.order_id AS id,a.subscription_id,a.purchase_facts,s.template_version FROM public.subscription_renewal_attachments a
  JOIN public.subscriptions s ON s.id=a.subscription_id WHERE s.status IN ('active','paused') AND a.purchase_facts#>'{renewalTerms,starterPack}' IS NOT NULL
 LOOP
  marker:=item.purchase_facts#>'{renewalTerms,starterPack}';
  graduation:=marker->'graduation';
  codes:=public.catalog_retained_basket_codes_v2(graduation->'lines');
  IF jsonb_typeof(marker) IS DISTINCT FROM 'object' OR marker->'schemaVersion' IS DISTINCT FROM '"1"'::jsonb
   OR marker - ARRAY['schemaVersion','basisTemplateVersion','starterIntervalDays','delivery2','graduation'] <> '{}'::jsonb
   OR jsonb_typeof(marker->'basisTemplateVersion') IS DISTINCT FROM 'number' OR marker->>'basisTemplateVersion' !~ '^[1-9][0-9]{0,9}$'
   OR jsonb_typeof(marker->'starterIntervalDays') IS DISTINCT FROM 'number' OR marker->>'starterIntervalDays' !~ '^[1-9][0-9]{0,9}$'
   OR jsonb_typeof(graduation) IS DISTINCT FROM 'object' OR graduation - ARRAY['cadenceDays','sizeConstraint','lines'] <> '{}'::jsonb
   OR jsonb_typeof(graduation->'cadenceDays') IS DISTINCT FROM 'number' OR graduation->>'cadenceDays' !~ '^[1-9][0-9]{0,9}$'
   OR (graduation ? 'sizeConstraint' AND jsonb_typeof(graduation->'sizeConstraint') IS DISTINCT FROM 'object')
   OR codes IS NULL OR EXISTS(SELECT FROM unnest(codes) code WHERE NOT EXISTS(SELECT FROM public.catalog_skus k WHERE k.sku=code)) THEN unknown:=true; CONTINUE; END IF;
  IF (marker->>'basisTemplateVersion')::bigint>2147483647 OR (marker->>'starterIntervalDays')::bigint>2147483647
   OR (graduation->>'cadenceDays')::bigint>2147483647 THEN unknown:=true; CONTINUE; END IF;
  FOR line IN SELECT value FROM jsonb_array_elements(graduation->'lines') LOOP
   IF line - ARRAY['sku','qty','sortOrder','isAddon','quoteLine'] <> '{}'::jsonb
    OR jsonb_typeof(line->'sku') IS DISTINCT FROM 'string' OR jsonb_typeof(line->'qty') IS DISTINCT FROM 'number'
    OR line->>'qty' !~ '^[1-9][0-9]?$'
    OR jsonb_typeof(line->'sortOrder') IS DISTINCT FROM 'number' OR line->>'sortOrder' !~ '^(0|[1-9][0-9]{0,15})$'
    OR jsonb_typeof(line->'isAddon') IS DISTINCT FROM 'boolean' OR jsonb_typeof(line->'quoteLine') IS DISTINCT FROM 'object'
    OR ((line->'quoteLine') ? 'sku' AND line#>'{quoteLine,sku}' IS DISTINCT FROM line->'sku')
    OR ((line->'quoteLine') ? 'quantity' AND line#>'{quoteLine,quantity}' IS DISTINCT FROM line->'qty') THEN unknown:=true; EXIT; END IF;
  END LOOP;
  IF unknown THEN CONTINUE; END IF;
  basis:=(marker->>'basisTemplateVersion')::integer;
  IF basis<>item.template_version THEN
   IF basis<item.template_version AND public.subscription_catalog_basis_transition(item.subscription_id,basis)->>'kind' IN ('edit','graduation') THEN CONTINUE; END IF;
   unknown:=true; CONTINUE;
  END IF;
  IF sku.sku=ANY(codes) THEN
   obligations:=obligations||jsonb_build_array(jsonb_build_object('family','graduation','sourceId',item.id,'subscriptionId',item.subscription_id,'skuId',sku.id,'skuCode',sku.sku,'skuRevisionId',NULL));
  END IF;
 END LOOP;
 IF unknown THEN RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown'); END IF;
 RETURN jsonb_build_object('schemaVersion',2,'outcome','complete','obligations',
  (SELECT coalesce(jsonb_agg(value ORDER BY value->>'family',value->>'sourceId',value->>'skuRevisionId'),'[]'::jsonb)
   FROM jsonb_array_elements(obligations)));
EXCEPTION WHEN insufficient_privilege THEN
 RETURN jsonb_build_object('schemaVersion',2,'outcome','unavailable','reason','catalog_obligation_evidence_unavailable');
WHEN data_exception OR check_violation THEN
 RETURN jsonb_build_object('schemaVersion',2,'outcome','unknown','reason','catalog_obligation_evidence_unknown');
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_purchase_groups_check(),
    public.subscription_close_refunded_groups(),
    public.subscription_purchase_groups_capture(),
    public.subscription_reject_group_attachment(),
    public.subscription_write_purchase_group(public.commerce_orders,public.subscription_purchase_groups,timestamptz),
    public.subscription_purchase_group_links(uuid,uuid),
    public.subscription_capture_purchase_groups(uuid),
    public.subscription_register_purchase_groups(text,uuid,text,integer,jsonb),
    public.subscription_resume_purchase_groups(uuid),
    public.subscription_simulate_group_refund(uuid,integer),
    public.subscription_purchase_group_refund(uuid,integer) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.subscription_purchase_groups FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_purchase_groups_check(),
    public.subscription_close_refunded_groups(),
    public.subscription_purchase_groups_capture(),
    public.subscription_reject_group_attachment(),
    public.subscription_write_purchase_group(public.commerce_orders,public.subscription_purchase_groups,timestamptz),
    public.subscription_purchase_group_links(uuid,uuid),
    public.subscription_capture_purchase_groups(uuid),
    public.subscription_register_purchase_groups(text,uuid,text,integer,jsonb),
    public.subscription_resume_purchase_groups(uuid),
    public.subscription_simulate_group_refund(uuid,integer),
    public.subscription_purchase_group_refund(uuid,integer) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.subscription_purchase_groups FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_purchase_groups_check(),
    public.subscription_close_refunded_groups(),
    public.subscription_purchase_groups_capture(),
    public.subscription_reject_group_attachment(),
    public.subscription_write_purchase_group(public.commerce_orders,public.subscription_purchase_groups,timestamptz),
    public.subscription_purchase_group_links(uuid,uuid),
    public.subscription_capture_purchase_groups(uuid),
    public.subscription_register_purchase_groups(text,uuid,text,integer,jsonb),
    public.subscription_resume_purchase_groups(uuid),
    public.subscription_simulate_group_refund(uuid,integer),
    public.subscription_purchase_group_refund(uuid,integer) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.subscription_purchase_groups FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_purchase_groups_check(),
    public.subscription_close_refunded_groups(),
    public.subscription_purchase_groups_capture(),
    public.subscription_reject_group_attachment(),
    public.subscription_write_purchase_group(public.commerce_orders,public.subscription_purchase_groups,timestamptz),
    public.subscription_purchase_group_links(uuid,uuid),
    public.subscription_capture_purchase_groups(uuid),
    public.subscription_register_purchase_groups(text,uuid,text,integer,jsonb),
    public.subscription_resume_purchase_groups(uuid),
    public.subscription_simulate_group_refund(uuid,integer),
    public.subscription_purchase_group_refund(uuid,integer) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_purchase_group_links(uuid,uuid),
    public.subscription_capture_purchase_groups(uuid),
    public.subscription_register_purchase_groups(text,uuid,text,integer,jsonb),
    public.subscription_resume_purchase_groups(uuid),
    public.subscription_simulate_group_refund(uuid,integer),
    public.subscription_purchase_group_refund(uuid,integer) TO service_role';
END IF; END; $$;
