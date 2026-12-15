-- One physical parcel may protect several subscriptions. Missing evidence
-- is likewise an obligation of each subscription sharing the purchase.
CREATE UNIQUE INDEX subscription_delivery_case_parcel_subscription_key
  ON public.subscription_delivery_alignment_cases (shipment_id, subscription_id)
  WHERE shipment_id IS NOT NULL;
CREATE UNIQUE INDEX subscription_delivery_case_missing_subscription_key
  ON public.subscription_delivery_alignment_cases (predecessor_order_id, subscription_id)
  WHERE shipment_id IS NULL;
DROP INDEX public.subscription_delivery_alignment_case_fulfillment_key;
DROP INDEX public.subscription_delivery_alignment_case_missing_fulfillment_key;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_upsert_case(
  p_shipment_id uuid,
  p_predecessor_order_id uuid,
  p_subscription_id uuid,
  p_predecessor_cycle_id uuid,
  p_predecessor_cycle_number integer,
  p_mode text,
  p_evidence_kind text,
  p_observed_next_cycle_at timestamptz,
  p_manual_review_reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_state text;
BEGIN
  IF p_mode NOT IN ('shadow', 'protect', 'auto_align') THEN
    RETURN;
  END IF;

  IF p_mode = 'shadow' THEN
    v_state := 'shadow';
  ELSE
    -- An unordered non-activation cycle cannot authorize automatic alignment.
    IF p_predecessor_cycle_number IS NULL THEN
      p_manual_review_reason := 'missing_renewal_correlation';
    END IF;
    v_state := CASE
      WHEN p_manual_review_reason IS NOT NULL THEN 'manual_review'
      ELSE 'protected'
    END;
  END IF;

  IF p_shipment_id IS NULL THEN
    INSERT INTO public.subscription_delivery_alignment_cases (
      shipment_id, predecessor_order_id, subscription_id,
      predecessor_cycle_id, predecessor_cycle_number, captured_mode, state,
      evidence_kind, observed_next_cycle_at, manual_review_reason, metadata
    ) VALUES (
      NULL, p_predecessor_order_id, p_subscription_id,
      p_predecessor_cycle_id, p_predecessor_cycle_number, p_mode, v_state,
      p_evidence_kind, p_observed_next_cycle_at,
      p_manual_review_reason,
      jsonb_build_object('source', 'subscription_delivery_alignment')
    )
    ON CONFLICT (predecessor_order_id, subscription_id) WHERE shipment_id IS NULL DO UPDATE
      SET updated_at = now(),
          observed_next_cycle_at = EXCLUDED.observed_next_cycle_at,
          evidence_kind = EXCLUDED.evidence_kind,
          state = CASE
            WHEN public.subscription_delivery_alignment_cases.state IN ('aligned', 'released')
              THEN public.subscription_delivery_alignment_cases.state
            ELSE EXCLUDED.state
          END,
          captured_mode = CASE
            WHEN public.subscription_delivery_alignment_cases.state IN ('aligned', 'released')
              THEN public.subscription_delivery_alignment_cases.captured_mode
            ELSE EXCLUDED.captured_mode
          END,
          manual_review_reason = COALESCE(
            public.subscription_delivery_alignment_cases.manual_review_reason,
            EXCLUDED.manual_review_reason
          );
    RETURN;
  END IF;

  INSERT INTO public.subscription_delivery_alignment_cases (
    shipment_id, predecessor_order_id, subscription_id,
    predecessor_cycle_id, predecessor_cycle_number, captured_mode, state,
    evidence_kind, observed_next_cycle_at, manual_review_reason, metadata
  ) VALUES (
    p_shipment_id, p_predecessor_order_id, p_subscription_id,
    p_predecessor_cycle_id, p_predecessor_cycle_number, p_mode, v_state,
    p_evidence_kind, p_observed_next_cycle_at, p_manual_review_reason,
    jsonb_build_object('source', 'subscription_delivery_alignment')
  )
  ON CONFLICT (shipment_id, subscription_id) WHERE shipment_id IS NOT NULL DO UPDATE
    SET updated_at = now(),
        observed_next_cycle_at = EXCLUDED.observed_next_cycle_at,
        evidence_kind = EXCLUDED.evidence_kind,
        state = CASE
          WHEN public.subscription_delivery_alignment_cases.state IN ('aligned', 'released')
            THEN public.subscription_delivery_alignment_cases.state
          WHEN EXCLUDED.state = 'manual_review' THEN 'manual_review'
          WHEN EXCLUDED.state = 'protected' THEN 'protected'
          ELSE public.subscription_delivery_alignment_cases.state
        END,
        captured_mode = CASE
          WHEN public.subscription_delivery_alignment_cases.state IN ('aligned', 'released')
            THEN public.subscription_delivery_alignment_cases.captured_mode
          WHEN EXCLUDED.state IN ('protected', 'manual_review') THEN EXCLUDED.captured_mode
          ELSE public.subscription_delivery_alignment_cases.captured_mode
        END,
        manual_review_reason = COALESCE(
          public.subscription_delivery_alignment_cases.manual_review_reason,
          EXCLUDED.manual_review_reason
        );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_open_exception_case()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_mode text;
  v_order public.commerce_orders%ROWTYPE;
  v_cycle public.subscription_delivery_alignment_cycles%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_fulfillment public.fulfillment_shipments%ROWTYPE;
  v_found boolean;
  v_cycles uuid[];
  v_cycle_id uuid;
BEGIN
  IF NEW.reason <> 'fulfillment_exception' OR NEW.status <> 'active' THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.reason = 'fulfillment_exception' AND OLD.status = 'active' THEN
    RETURN NEW;
  END IF;

  SELECT mode INTO v_mode FROM public.subscription_delivery_alignment_control WHERE singleton = true;
  IF COALESCE(v_mode, 'off') = 'off' THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_order FROM public.commerce_orders WHERE id = NEW.order_id;
  IF NOT FOUND OR v_order.subscription_cycle_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- Keep the original order cycle first. Every shipment command already
  -- locks that subscription before the parcel. Only an activated child can
  -- extend this list, and a later renewal order has no purchase groups.
  v_cycles := ARRAY[v_order.subscription_cycle_id];
  IF v_order.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL THEN
    v_cycles := v_cycles || ARRAY(
      SELECT cycle_id FROM public.subscription_purchase_group_links(v_order.id, NULL)
       WHERE status = 'active' AND cycle_id <> v_order.subscription_cycle_id
       ORDER BY subscription_id
    );
  END IF;
  FOREACH v_cycle_id IN ARRAY v_cycles LOOP
    v_found := false;
    SELECT * INTO v_cycle FROM public.subscription_delivery_alignment_cycles WHERE id = v_cycle_id;
    IF v_cycle_id <> v_order.subscription_cycle_id THEN
      v_cycle.cycle_number := 0;
    END IF;
    SELECT * INTO v_subscription FROM public.subscriptions WHERE id = v_cycle.subscription_id FOR UPDATE;
    IF NOT FOUND OR v_subscription.status <> 'active' OR v_cycle.status IS DISTINCT FROM 'paid' THEN
      CONTINUE;
    END IF;

    FOR v_fulfillment IN
      SELECT * FROM public.fulfillment_shipments
       WHERE order_id = v_order.id
       ORDER BY created_at ASC, id ASC
    LOOP
      v_found := true;
      PERFORM public.subscription_delivery_alignment_upsert_case(
        v_fulfillment.id, v_order.id, v_subscription.id, v_cycle.id,
        v_cycle.cycle_number, v_mode, 'fulfillment_exception', v_subscription.next_cycle_at
      );
    END LOOP;
    IF NOT v_found THEN
      PERFORM public.subscription_delivery_alignment_upsert_case(
        NULL, v_order.id, v_subscription.id, v_cycle.id,
        v_cycle.cycle_number, v_mode, 'missing_fulfillment',
        v_subscription.next_cycle_at,
        CASE WHEN v_mode = 'shadow' THEN NULL ELSE 'fulfillment_exception_without_fulfillment' END
      );
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_admit_renewal(
  p_subscription_id uuid,
  p_scheduled_at timestamptz,
  p_as_of timestamptz DEFAULT now()
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subscription public.subscriptions%ROWTYPE;
  v_predecessor public.subscription_delivery_alignment_cycles%ROWTYPE;
  v_order public.commerce_orders%ROWTYPE;
  v_mode text;
  v_fulfillment public.fulfillment_shipments%ROWTYPE;
  v_has_fulfillment boolean := false;
  v_has_undelivered boolean := false;
  v_has_paid_predecessor boolean := false;
  v_group_cycle uuid;
  v_group_order uuid;
  v_existing_state text;
  v_ledger_state text;
BEGIN
  IF p_subscription_id IS NULL OR p_scheduled_at IS NULL OR p_as_of IS NULL THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_invalid_admission' USING ERRCODE = '22023';
  END IF;

  -- Look up the exact paid activation. This leaves unknown paid history
  -- unnumbered and preserves installations with a narrow legacy login.
  IF has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
    SELECT g.order_id, g.cycle_id INTO v_group_order, v_group_cycle
      FROM public.subscription_purchase_group_links(NULL, p_subscription_id) g
      JOIN public.subscription_cycles c ON c.id = g.cycle_id AND c.subscription_id = g.subscription_id
     WHERE g.subscription_id = p_subscription_id AND g.status = 'active'
       AND c.renewal_operation_id IS NULL AND c.status = 'paid';
    IF FOUND AND NOT EXISTS (
      SELECT 1 FROM public.subscription_delivery_alignment_cycles
       WHERE subscription_id = p_subscription_id AND status = 'paid' AND cycle_number > 0
    ) THEN
      -- Serialize the first admission with the shipment commands before
      -- acquiring a child lock or inserting a case with a parcel FK.
      PERFORM 1 FROM public.subscriptions s
        JOIN public.subscription_cycles c ON c.subscription_id = s.id
        JOIN public.commerce_orders o ON o.subscription_cycle_id = c.id
       WHERE o.id = v_group_order FOR UPDATE OF s;
    END IF;
  END IF;

  SELECT * INTO v_subscription
    FROM public.subscriptions
   WHERE id = p_subscription_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_subscription_not_found' USING ERRCODE = '22023';
  END IF;

  IF v_subscription.status <> 'active' THEN
    RETURN jsonb_build_object('allowed', false, 'state', 'not_active', 'reason', 'subscription_not_active');
  END IF;

  -- D13 native translation note: this entry admits NEW cycles only.
  -- Existing renewal/dunning retries bypass admission and receipts structurally.
  SELECT * INTO v_predecessor
    FROM public.subscription_delivery_alignment_cycles
   WHERE subscription_id = p_subscription_id
     AND status = 'paid'
     AND cycle_number >= 0
   ORDER BY cycle_number DESC NULLS LAST, scheduled_at DESC
   LIMIT 1;
  v_has_paid_predecessor := FOUND;
  IF NOT v_has_paid_predecessor AND v_group_cycle IS NOT NULL THEN
    SELECT * INTO STRICT v_predecessor FROM public.subscription_delivery_alignment_cycles WHERE id = v_group_cycle;
    v_predecessor.cycle_number := 0;
    v_predecessor.order_id := v_group_order;
    v_has_paid_predecessor := true;
  END IF;

  -- A later paid cycle is authoritative proof that an older collision no
  -- longer controls the next renewal. Release it atomically under the same
  -- subscription lock so a completed retry cannot strand future normal cycles.
  IF v_has_paid_predecessor THEN
    UPDATE public.subscription_delivery_alignment_cases
       SET state = 'released',
           updated_at = now()
     WHERE subscription_id = p_subscription_id
       AND state IN ('protected', 'manual_review')
       AND predecessor_cycle_number < v_predecessor.cycle_number;
  END IF;

  SELECT state INTO v_existing_state
    FROM public.subscription_delivery_alignment_cases
   WHERE subscription_id = p_subscription_id
     AND state IN ('protected', 'manual_review')
     AND (NOT v_has_paid_predecessor OR predecessor_cycle_number >= v_predecessor.cycle_number OR predecessor_cycle_number IS NULL)
   ORDER BY predecessor_cycle_number DESC, created_at DESC, id DESC
   LIMIT 1;
  IF v_existing_state IS NOT NULL THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'state', v_existing_state,
      'reason', CASE WHEN v_existing_state = 'protected'
        THEN 'delivery_alignment_protected' ELSE 'delivery_alignment_manual_review' END
    );
  END IF;

  SELECT mode INTO v_mode
    FROM public.subscription_delivery_alignment_control
   WHERE singleton = true;
  IF COALESCE(v_mode, 'off') = 'off' THEN
    RETURN jsonb_build_object('allowed', true, 'state', 'off', 'reason', 'mode_off');
  END IF;
  -- Shadow is observation-only. A stale caller is useful telemetry but it must
  -- never turn this rollout mode into an implicit admission gate or rewrite a
  -- case using a schedule we no longer own.
  IF COALESCE(v_mode, 'off') = 'shadow'
     AND v_subscription.next_cycle_at IS DISTINCT FROM p_scheduled_at THEN
    RETURN jsonb_build_object('allowed', true, 'state', 'shadow', 'reason', 'stale_shadow');
  END IF;
  IF v_subscription.next_cycle_at IS DISTINCT FROM p_scheduled_at THEN
    RETURN jsonb_build_object('allowed', false, 'state', 'stale', 'reason', 'stale_next_cycle_at');
  END IF;
  IF p_scheduled_at > p_as_of THEN
    RETURN jsonb_build_object('allowed', true, 'state', 'none', 'reason', 'not_due');
  END IF;

  -- Unknown paid history cannot outrank a known predecessor, but ignoring it
  -- could admit a charge while an uncorrelated parcel is still outstanding.
  -- Refuse without a receipt; shadow remains observation-only. Do not invent
  -- an ordinal from scheduled_at or silently classify it as activation.
  IF EXISTS (
    SELECT 1 FROM public.subscription_delivery_alignment_cycles
     WHERE subscription_id = p_subscription_id
       AND status = 'paid' AND cycle_number IS NULL AND id IS DISTINCT FROM v_group_cycle
  ) THEN
    RETURN jsonb_build_object(
      'allowed', v_mode = 'shadow',
      'state', CASE WHEN v_mode = 'shadow' THEN 'shadow' ELSE 'manual_review' END,
      'reason', 'missing_renewal_correlation'
    );
  END IF;

  IF NOT v_has_paid_predecessor OR v_predecessor.order_id IS NULL THEN
    PERFORM public.subscription_delivery_alignment_record_allowed_receipt(
      p_subscription_id, p_scheduled_at, v_subscription.next_cycle_at, 'renewal_admission'
    );
    RETURN jsonb_build_object('allowed', true, 'state', 'none', 'reason', 'no_paid_predecessor');
  END IF;

  SELECT * INTO v_order
   FROM public.commerce_orders
   WHERE id = v_predecessor.order_id;
  IF NOT FOUND OR (v_order.subscription_cycle_id IS DISTINCT FROM v_predecessor.id
                    AND v_group_cycle IS DISTINCT FROM v_predecessor.id) THEN
    PERFORM public.subscription_delivery_alignment_record_allowed_receipt(
      p_subscription_id, p_scheduled_at, v_subscription.next_cycle_at, 'renewal_admission'
    );
    RETURN jsonb_build_object('allowed', true, 'state', 'none', 'reason', 'predecessor_not_subscription_cycle');
  END IF;

  FOR v_fulfillment IN
    SELECT *
      FROM public.fulfillment_shipments
     WHERE order_id = v_order.id
     ORDER BY created_at ASC, id ASC
  LOOP
    v_has_fulfillment := true;
    -- Superseded parcels do not count. Without this the lost original would
    -- keep this admission answering `protected` long after its replacement
    -- reached the customer, and the subscription would never renew again.
    IF v_fulfillment.delivered_at IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.fulfillment_shipments successor
          WHERE successor.replaces_shipment_id = v_fulfillment.id
       )
    THEN
      v_has_undelivered := true;
    END IF;
  END LOOP;

  -- Do not open a delivery case merely because a normal parcel exists. It is
  -- delay evidence only once the autonomous renewal is actually overdue.
  IF NOT v_has_fulfillment THEN
    PERFORM public.subscription_delivery_alignment_upsert_case(
      NULL, v_order.id, p_subscription_id, v_predecessor.id,
      v_predecessor.cycle_number, v_mode, 'missing_fulfillment',
      v_subscription.next_cycle_at,
      CASE WHEN v_mode = 'shadow' THEN NULL ELSE 'missing_fulfillment' END
    );
    IF v_mode = 'shadow' THEN
      RETURN jsonb_build_object('allowed', true, 'state', 'shadow', 'reason', 'delivery_alignment_shadow');
    END IF;
    RETURN jsonb_build_object('allowed', false, 'state', 'manual_review', 'reason', 'delivery_alignment_manual_review');
  END IF;
  IF NOT v_has_undelivered THEN
    PERFORM public.subscription_delivery_alignment_record_allowed_receipt(
      p_subscription_id, p_scheduled_at, v_subscription.next_cycle_at, 'renewal_admission'
    );
    RETURN jsonb_build_object('allowed', true, 'state', 'none', 'reason', 'predecessor_delivered');
  END IF;

  FOR v_fulfillment IN
    SELECT *
      FROM public.fulfillment_shipments
     WHERE order_id = v_order.id
     ORDER BY created_at ASC, id ASC
  LOOP
    PERFORM public.subscription_delivery_alignment_upsert_case(
      v_fulfillment.id, v_order.id, p_subscription_id, v_predecessor.id,
      v_predecessor.cycle_number, v_mode, 'overdue_renewal',
      v_subscription.next_cycle_at
    );
  END LOOP;

  IF v_mode = 'shadow' THEN
    RETURN jsonb_build_object('allowed', true, 'state', 'shadow', 'reason', 'delivery_alignment_shadow');
  END IF;

  -- The ledger owns this answer. The upsert above preserves a state an operator
  -- or the delivery path already settled, so reading the row is the only way for
  -- the response to agree with it. A blocking state still refuses; a settled one
  -- is admitted and takes the same one-time receipt the other admitted paths
  -- take, because the cycle-insert backstop would otherwise reject a renewal
  -- this call has just declared allowed. A missing row cannot happen here (the
  -- loop above wrote one for every fulfillment) and is treated as blocking.
  SELECT state INTO v_ledger_state
    FROM public.subscription_delivery_alignment_cases
   WHERE subscription_id = p_subscription_id
     AND predecessor_order_id = v_order.id
   ORDER BY (state IN ('protected', 'manual_review')) DESC, updated_at DESC, id DESC
   LIMIT 1;
  v_ledger_state := COALESCE(v_ledger_state, 'protected');
  IF v_ledger_state IN ('protected', 'manual_review') THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'state', v_ledger_state,
      'reason', CASE WHEN v_ledger_state = 'protected'
        THEN 'delivery_alignment_protected' ELSE 'delivery_alignment_manual_review' END
    );
  END IF;
  PERFORM public.subscription_delivery_alignment_record_allowed_receipt(
    p_subscription_id, p_scheduled_at, v_subscription.next_cycle_at, 'renewal_admission'
  );
  RETURN jsonb_build_object(
    'allowed', true,
    'state', v_ledger_state,
    'reason', 'delivery_alignment_case_settled'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_on_delivery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_case public.subscription_delivery_alignment_cases%ROWTYPE;
  v_inherited_case_id uuid;
  v_order public.commerce_orders%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_open_dunning boolean;
  v_artifact_reason text;
  v_latest_delivered_at timestamptz;
  v_target timestamptz;
  v_predecessor_number integer;
  v_qualified_arrival boolean;
  v_group_cycle uuid;
  v_cycle_id uuid;
  v_cycles uuid[];
BEGIN
  IF NEW.delivered_at IS NULL
     OR (TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT DISTINCT FROM NEW.delivered_at)
  THEN
    RETURN NEW;
  END IF;

  -- Derive the aggregate from the fulfillment's order, then lock it before
  -- examining its ledger. This fence is required even when there is no case
  -- yet: otherwise delivery could return on an empty lookup while concurrent
  -- admission creates protection from the not-yet-committed delivery.
  SELECT * INTO v_order
    FROM public.commerce_orders
   WHERE id = NEW.order_id
     AND subscription_cycle_id IS NOT NULL;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  -- Keep the original order cycle first. Every shipment command already
  -- locks that subscription before the parcel. Only an activated child can
  -- extend this list, and a later renewal order has no purchase groups.
  v_cycles := ARRAY[v_order.subscription_cycle_id];
  IF v_order.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL THEN
    v_cycles := v_cycles || ARRAY(
      SELECT cycle_id FROM public.subscription_purchase_group_links(v_order.id, NULL)
       WHERE status = 'active' AND cycle_id <> v_order.subscription_cycle_id
       ORDER BY subscription_id
    );
  END IF;
  FOREACH v_cycle_id IN ARRAY v_cycles LOOP
    v_qualified_arrival := false;
    SELECT * INTO v_subscription
      FROM public.subscriptions
     WHERE id = (SELECT subscription_id FROM public.subscription_cycles WHERE id = v_cycle_id)
     FOR UPDATE;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    -- The original view numbers only the anchor activation. Exclude the
    -- child's exact first cycle from unknown-history checks on later orders.
    v_group_cycle := NULL;
    IF has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
      SELECT cycle_id INTO v_group_cycle FROM public.subscription_purchase_group_links(NULL, v_subscription.id)
       WHERE status = 'active';
    END IF;

    -- Admission or exception evidence may have changed the case while this
    -- transaction waited for the aggregate, so take the case lock only now.
    SELECT * INTO v_case
      FROM public.subscription_delivery_alignment_cases
     WHERE shipment_id = NEW.id AND subscription_id = v_subscription.id
     FOR UPDATE;

    -- A replacement parcel is created after the case was already open, so it never
    -- carries a case of its own. It is the arrival the customer is actually
    -- waiting for, so it settles the case its predecessor opened on the same
    -- order. An open case is preferred because that is the one holding the
    -- renewal. Ordinary parcels never enter this branch: they replace nothing.
    IF NOT FOUND AND NEW.replaces_shipment_id IS NOT NULL THEN
      SELECT id INTO v_inherited_case_id
        FROM public.subscription_delivery_alignment_cases
       WHERE predecessor_order_id = NEW.order_id AND subscription_id = v_subscription.id
       ORDER BY (state IN ('protected', 'manual_review')) DESC, created_at ASC, id ASC
       LIMIT 1;
      IF v_inherited_case_id IS NOT NULL THEN
        SELECT * INTO v_case
          FROM public.subscription_delivery_alignment_cases
         WHERE id = v_inherited_case_id
         FOR UPDATE;
      END IF;
    END IF;
    IF v_case.id IS NULL OR v_case.state = 'shadow' THEN
      -- A refused claim may have left admission with no case or only shadow cases.
      <<qualify_arrival>>
      BEGIN
        -- Plan the optional fallback only under its existing execution and table
        -- rights. A narrow fulfillment login must still record the arrival.
        IF NOT (
          has_function_privilege('public.subscription_delivery_alignment_get_mode()', 'EXECUTE')
          AND has_function_privilege('public.subscription_delivery_alignment_upsert_case(uuid,uuid,uuid,uuid,integer,text,text,timestamptz,text)', 'EXECUTE')
          AND has_table_privilege('public.subscription_delivery_alignment_control', 'SELECT')
          AND has_table_privilege('public.subscription_renewal_terms', 'SELECT')
          AND has_table_privilege('public.subscription_renewal_operations', 'SELECT')
          AND has_table_privilege('public.subscription_dunning_cases', 'SELECT')
          AND has_table_privilege('public.subscription_delivery_alignment_cycles', 'SELECT')
          AND has_table_privilege('public.fulfillment_shipments', 'SELECT')
          AND has_table_privilege('public.subscription_delivery_alignment_cases', 'SELECT')
          AND NOT EXISTS (
            SELECT FROM unnest(ARRAY['shipment_id', 'predecessor_order_id', 'subscription_id', 'predecessor_cycle_id',
              'predecessor_cycle_number', 'captured_mode', 'state', 'evidence_kind', 'observed_next_cycle_at',
              'manual_review_reason', 'metadata']) AS required(column_name)
            WHERE NOT has_column_privilege('public.subscription_delivery_alignment_cases', column_name, 'INSERT')
          )
          AND NOT EXISTS (
            SELECT FROM unnest(ARRAY['updated_at', 'observed_next_cycle_at', 'evidence_kind', 'state', 'captured_mode',
              'manual_review_reason', 'delivered_at', 'aligned_next_cycle_at', 'aligned_at']) AS required(column_name)
            WHERE NOT has_column_privilege('public.subscription_delivery_alignment_cases', column_name, 'UPDATE')
          )
          AND has_column_privilege('public.subscriptions', 'next_cycle_at', 'UPDATE')
          AND has_column_privilege('public.subscriptions', 'updated_at', 'UPDATE')
        ) THEN
          EXIT qualify_arrival;
        END IF;

        IF (TG_OP = 'UPDATE' AND OLD.delivered_at IS NOT NULL)
          OR v_subscription.status <> 'active'
          OR EXISTS (SELECT 1 FROM public.fulfillment_shipments WHERE replaces_shipment_id = NEW.id)
          OR v_subscription.next_cycle_at IS NULL
          OR public.subscription_delivery_alignment_get_mode() IS DISTINCT FROM 'auto_align'
          OR NOT EXISTS (SELECT 1 FROM public.subscription_renewal_terms
                         WHERE subscription_id = v_subscription.id AND delivery_admission = 'allowed')
          OR EXISTS (SELECT 1 FROM public.subscription_renewal_operations
                     WHERE subscription_id = v_subscription.id AND scheduled_at = v_subscription.next_cycle_at)
          OR EXISTS (SELECT 1 FROM public.subscription_delivery_alignment_cases
                     WHERE predecessor_order_id = v_order.id AND subscription_id = v_subscription.id AND state <> 'shadow')
          OR EXISTS (SELECT 1 FROM public.subscription_dunning_cases
                     WHERE subscription_id = v_subscription.id AND status IN ('open', 'expired'))
        THEN
          EXIT qualify_arrival;
        END IF;

        SELECT CASE WHEN id = v_group_cycle THEN 0 ELSE cycle_number END INTO v_predecessor_number
          FROM public.subscription_delivery_alignment_cycles
         WHERE id = v_cycle_id AND (order_id = v_order.id OR id = v_group_cycle) AND status = 'paid';
        IF v_predecessor_number IS NULL OR EXISTS (
          SELECT 1 FROM public.subscription_delivery_alignment_cycles c
           WHERE c.subscription_id = v_subscription.id
             AND (c.cycle_number > v_predecessor_number
               OR (c.cycle_number IS NULL AND c.id <> v_cycle_id AND c.id IS DISTINCT FROM v_group_cycle)
               OR (c.status = 'paid' AND c.cycle_number = v_predecessor_number AND c.order_id IS DISTINCT FROM v_order.id))
        ) OR EXISTS (
          SELECT 1 FROM public.subscription_delivery_alignment_cases c
           WHERE c.subscription_id = v_subscription.id AND c.state IN ('protected', 'manual_review')
             AND (c.predecessor_cycle_number IS NULL OR c.predecessor_cycle_number >= v_predecessor_number)
        ) THEN
          EXIT qualify_arrival;
        END IF;

        SELECT max(parcel.delivered_at) INTO v_latest_delivered_at
          FROM public.fulfillment_shipments parcel
         WHERE parcel.order_id = v_order.id
           AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments successor
                            WHERE successor.replaces_shipment_id = parcel.id)
        HAVING count(*) = count(parcel.delivered_at);
        IF v_latest_delivered_at IS NULL OR v_latest_delivered_at <= v_subscription.next_cycle_at THEN
          EXIT qualify_arrival;
        END IF;

        PERFORM public.subscription_delivery_alignment_upsert_case(
          COALESCE(v_case.shipment_id, NEW.id), v_order.id, v_subscription.id, v_cycle_id,
          v_predecessor_number, 'auto_align', 'overdue_renewal', v_subscription.next_cycle_at);
        SELECT * INTO v_case FROM public.subscription_delivery_alignment_cases
         WHERE shipment_id = COALESCE(v_case.shipment_id, NEW.id) AND subscription_id = v_subscription.id;
        v_qualified_arrival := true;
      END qualify_arrival;
      IF v_case.id IS NULL THEN
        CONTINUE;
      END IF;
    END IF;

    UPDATE public.subscription_delivery_alignment_cases
       SET delivered_at = LEAST(COALESCE(delivered_at, NEW.delivered_at), NEW.delivered_at),
           updated_at = now()
     WHERE id = v_case.id
     RETURNING * INTO v_case;

    -- Outstanding means the customer is still waiting for it. A parcel that
    -- another row supersedes through replaces_shipment_id has been
    -- answered by that replacement, and when it was lost its delivered_at stays
    -- null for ever - counting it would hold this case open for ever with it.
    IF EXISTS (
      SELECT 1 FROM public.fulfillment_shipments outstanding
       WHERE outstanding.order_id = v_case.predecessor_order_id
         AND outstanding.delivered_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.fulfillment_shipments successor
            WHERE successor.replaces_shipment_id = outstanding.id
         )
    ) THEN
      CONTINUE;
    END IF;

    IF v_subscription.status <> 'active' THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'released' ELSE state END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    SELECT EXISTS (
      SELECT 1 FROM public.subscription_dunning_cases
       WHERE subscription_id = v_subscription.id
         AND status IN ('open', 'expired')
    ) INTO v_open_dunning;
    IF v_open_dunning THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'manual_review' ELSE state END,
             manual_review_reason = CASE WHEN state = 'protected' THEN 'open_dunning' ELSE manual_review_reason END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    SELECT CASE
      WHEN EXISTS (
        SELECT 1 FROM public.subscription_delivery_alignment_cycles successor
        JOIN public.subscription_renewal_operations operation ON operation.id = successor.renewal_operation_id
        WHERE successor.subscription_id = v_subscription.id
          AND (successor.cycle_number > v_case.predecessor_cycle_number OR (successor.cycle_number IS NULL AND successor.id <> v_case.predecessor_cycle_id
               AND successor.id IS DISTINCT FROM v_group_cycle))
          AND operation.attempt_prepared_at IS NOT NULL
      ) THEN 'existing_provider_attempt'
      WHEN EXISTS (
        SELECT 1 FROM public.subscription_delivery_alignment_cycles successor
        WHERE successor.subscription_id = v_subscription.id
          AND (successor.cycle_number > v_case.predecessor_cycle_number
               OR (successor.cycle_number IS NULL AND successor.id <> v_case.predecessor_cycle_id
               AND successor.id IS DISTINCT FROM v_group_cycle))
      ) THEN 'renewal_cycle_already_created'
      ELSE NULL
    END INTO v_artifact_reason;

    IF v_artifact_reason IS NOT NULL THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'manual_review' ELSE state END,
             manual_review_reason = CASE WHEN state = 'protected' THEN v_artifact_reason ELSE manual_review_reason END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;

    IF v_case.state <> 'protected' THEN
      CONTINUE;
    END IF;
    IF v_case.captured_mode = 'protect' THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = CASE WHEN state = 'protected' THEN 'released' ELSE state END,
             updated_at = now()
       WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
      CONTINUE;
    END IF;
    IF v_case.captured_mode <> 'auto_align' THEN
      CONTINUE;
    END IF;

    -- With a split shipment, delivery events can arrive in either chronology.
    -- Preserve the interval from the last parcel delivered, not necessarily from
    -- the final webhook processed by this transaction.
    IF NOT v_qualified_arrival THEN
      SELECT max(delivered_at) INTO v_latest_delivered_at
        FROM public.fulfillment_shipments
       WHERE order_id = v_case.predecessor_order_id;
    END IF;
    v_target := v_latest_delivered_at + make_interval(days => v_subscription.cadence_days);
    UPDATE public.subscriptions
       SET next_cycle_at = CASE
             WHEN next_cycle_at IS NULL THEN v_target
             ELSE GREATEST(next_cycle_at, v_target)
           END,
           updated_at = now()
     WHERE id = v_subscription.id
     RETURNING next_cycle_at INTO v_target;

    UPDATE public.subscription_delivery_alignment_cases
       SET state = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow') THEN 'aligned' ELSE state END,
           aligned_next_cycle_at = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow')
                                       THEN v_target ELSE aligned_next_cycle_at END,
           aligned_at = CASE WHEN state = 'protected' OR (v_qualified_arrival AND state = 'shadow') THEN now() ELSE aligned_at END,
           updated_at = now()
     WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_confirm_replacement(
  p_case_id uuid,
  p_note text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_case public.subscription_delivery_alignment_cases%ROWTYPE;
  v_subscription public.subscriptions%ROWTYPE;
  v_subscription_id uuid;
  v_target timestamptz;
BEGIN
  IF p_case_id IS NULL OR NULLIF(btrim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_invalid_replacement' USING ERRCODE = '22023';
  END IF;

  -- Identity first, then the aggregate lock, then the case lock: the same order
  -- admission, delivery and resolution use, so this cannot deadlock against them.
  SELECT subscription_id INTO v_subscription_id
    FROM public.subscription_delivery_alignment_cases
   WHERE id = p_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_case_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_subscription
    FROM public.subscriptions
   WHERE id = v_subscription_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_subscription_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_case
    FROM public.subscription_delivery_alignment_cases
   WHERE id = p_case_id
   FOR UPDATE;

  -- A case this call already aligned answers with its stored schedule instead of
  -- shifting again. Without this the second call would add another cadence.
  IF v_case.state = 'aligned' THEN
    RETURN jsonb_build_object(
      'caseId', v_case.id,
      'state', v_case.state,
      'confirmed', true,
      'nextCycleAt', v_case.aligned_next_cycle_at
    );
  END IF;
  IF v_case.state NOT IN ('protected', 'manual_review') THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_case_not_open' USING ERRCODE = '22023';
  END IF;

  -- A non-active subscription has no autonomous renewal to align. Confirming a
  -- replacement there would move a schedule nobody is going to read, and would
  -- hide the case from the operator queue on the strength of a schedule shift
  -- that changes nothing.
  IF v_subscription.status <> 'active' THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_replacement_requires_active_subscription' USING ERRCODE = '22023';
  END IF;

  -- The confirmation instant plus the subscription's own cadence, and never
  -- earlier than the schedule already promised. `GREATEST` is what makes this
  -- monotonic: the same one-way rule the delivery path applies.
  v_target := now() + make_interval(days => v_subscription.cadence_days);
  UPDATE public.subscriptions
     SET next_cycle_at = CASE
           WHEN next_cycle_at IS NULL THEN v_target
           ELSE GREATEST(next_cycle_at, v_target)
         END,
         updated_at = now()
   WHERE id = v_subscription.id
   RETURNING next_cycle_at INTO v_target;

  -- This attestation addresses the selected subscription and all of its
  -- split parcels. A peer can have its own manual review, cadence or dunning.
  UPDATE public.subscription_delivery_alignment_cases
     SET state = 'aligned',
         aligned_next_cycle_at = v_target,
         aligned_at = now(),
         updated_at = now(),
         metadata = metadata || jsonb_build_object(
           'replacementConfirmation',
           jsonb_build_object('note', p_note, 'confirmedAt', now(), 'nextCycleAt', v_target)
         )
   WHERE predecessor_order_id = v_case.predecessor_order_id AND subscription_id = v_subscription.id
     AND state IN ('protected', 'manual_review');

  SELECT * INTO v_case
    FROM public.subscription_delivery_alignment_cases
   WHERE id = v_case.id;

  RETURN jsonb_build_object(
    'caseId', v_case.id,
    'state', v_case.state,
    'confirmed', true,
    'nextCycleAt', v_case.aligned_next_cycle_at
  );
END;
$$;

-- A failed activation may be repaired after the shared parcel arrived. Lock
-- the parcels before reading chronology so a racing arrival either sees the
-- active group or is already visible to this transaction.
CREATE FUNCTION public.subscription_delivery_alignment_on_group_activation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_subscription public.subscriptions%ROWTYPE;
  v_shipment uuid;
  v_delivered_at timestamptz;
  v_target timestamptz;
BEGIN
  IF NEW.status <> 'active' OR (TG_OP = 'UPDATE' AND OLD.status = 'active') THEN
    RETURN NEW;
  END IF;
  -- Activation holds the order. A competing delivery can need its FK lock,
  -- so leave the duty pending for retry instead of waiting on that parcel.
  PERFORM 1 FROM public.fulfillment_shipments WHERE order_id = NEW.order_id ORDER BY id FOR UPDATE NOWAIT;
  IF NOT FOUND OR public.subscription_delivery_alignment_get_mode() IS DISTINCT FROM 'auto_align' THEN
    RETURN NEW;
  END IF;
  SELECT * INTO v_subscription FROM public.subscriptions WHERE id = NEW.subscription_id FOR UPDATE;
  IF v_subscription.status <> 'active' OR v_subscription.next_cycle_at IS NULL
    OR NOT EXISTS (SELECT 1 FROM public.subscription_renewal_terms
                    WHERE subscription_id = NEW.subscription_id AND delivery_admission = 'allowed')
    OR EXISTS (SELECT 1 FROM public.fulfillment_shipments p
                WHERE p.order_id = NEW.order_id AND p.delivered_at IS NULL
                  AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id = p.id))
  THEN
    RETURN NEW;
  END IF;
  SELECT id, delivered_at INTO v_shipment, v_delivered_at
    FROM public.fulfillment_shipments p
   WHERE order_id = NEW.order_id AND delivered_at > v_subscription.next_cycle_at
     AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id = p.id)
   ORDER BY delivered_at DESC, id LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  PERFORM public.subscription_delivery_alignment_upsert_case(
    v_shipment, NEW.order_id, NEW.subscription_id, NEW.cycle_id, 0,
    'auto_align', 'overdue_renewal', v_subscription.next_cycle_at
  );
  UPDATE public.subscriptions
     SET next_cycle_at = GREATEST(next_cycle_at, v_delivered_at + make_interval(days => cadence_days)), updated_at = now()
   WHERE id = NEW.subscription_id RETURNING next_cycle_at INTO v_target;
  UPDATE public.subscription_delivery_alignment_cases
     SET state = 'aligned', delivered_at = v_delivered_at, aligned_next_cycle_at = v_target,
         aligned_at = now(), updated_at = now()
   WHERE shipment_id = v_shipment AND subscription_id = NEW.subscription_id AND state = 'protected';
  RETURN NEW;
END;
$$;

CREATE TRIGGER subscription_delivery_alignment_on_group_activation
AFTER INSERT OR UPDATE OF status ON public.subscription_purchase_groups
FOR EACH ROW EXECUTE FUNCTION public.subscription_delivery_alignment_on_group_activation();

REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_on_group_activation() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_on_group_activation() FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_on_group_activation() FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_delivery_alignment_on_group_activation() FROM service_role';
END IF; END; $$;
