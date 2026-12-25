-- An exchange after a completed delivery is a distinct obligation.
CREATE OR REPLACE FUNCTION public.subscription_delivery_alignment_on_delivery()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_case public.subscription_delivery_alignment_cases%ROWTYPE;
  v_inherited_case_id uuid;
  v_confirmed_parcels uuid[];
  v_missing_case_id uuid;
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
  IF v_order.metadata#>'{orderDraftSnapshot,context,renewalGroups}' IS NOT NULL
     AND has_function_privilege('public.subscription_purchase_group_links(uuid,uuid)', 'EXECUTE') THEN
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

    -- A case opened before any parcel existed waits for exactly this arrival.
    -- From here it follows the rules of a protected case. Other review reasons
    -- (unknown history, dunning, an existing successor) still need an operator.
    v_missing_case_id := NULL;
    SELECT id INTO v_missing_case_id
      FROM public.subscription_delivery_alignment_cases
     WHERE predecessor_order_id = NEW.order_id AND subscription_id = v_subscription.id
       AND shipment_id IS NULL AND predecessor_cycle_number IS NOT NULL
       AND (state = 'protected' OR (state = 'manual_review'
         AND manual_review_reason IN ('missing_fulfillment', 'fulfillment_exception_without_fulfillment')))
     FOR UPDATE;
    IF v_missing_case_id IS NOT NULL THEN
      UPDATE public.subscription_delivery_alignment_cases
         SET state = 'protected', updated_at = now()
       WHERE id = v_missing_case_id;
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
    -- renewal. An ordinary parcel replaces nothing: it settles only the case
    -- that was opened while its order had no parcel, unless its own case is open.
    IF v_missing_case_id IS NOT NULL AND (v_case.id IS NULL OR v_case.state NOT IN ('protected', 'manual_review')) THEN
      SELECT * INTO v_case
        FROM public.subscription_delivery_alignment_cases
       WHERE id = v_missing_case_id;
    ELSIF v_case.id IS NULL AND NEW.replaces_shipment_id IS NOT NULL THEN
      SELECT id INTO v_inherited_case_id
        FROM public.subscription_delivery_alignment_cases
       WHERE predecessor_order_id = NEW.order_id AND subscription_id = v_subscription.id
       ORDER BY CASE state WHEN 'manual_review' THEN 0 WHEN 'protected' THEN 1 WHEN 'aligned' THEN 2 ELSE 3 END,
                aligned_at DESC NULLS LAST, created_at ASC, id ASC
       LIMIT 1;
      IF v_inherited_case_id IS NOT NULL THEN
        SELECT * INTO v_case
          FROM public.subscription_delivery_alignment_cases
         WHERE id = v_inherited_case_id
         FOR UPDATE;
      END IF;
    END IF;
    -- A confirmation covers that subscription's parcels at the time of
    -- attestation. Older records cover only their own shipment. Transaction
    -- start times cannot establish which parcels the operator saw.
    v_confirmed_parcels := ARRAY(
      SELECT parcel.id FROM public.fulfillment_shipments parcel
       WHERE parcel.order_id = NEW.order_id AND EXISTS (
         SELECT 1 FROM public.subscription_delivery_alignment_cases confirmed
          WHERE confirmed.predecessor_order_id = NEW.order_id
            AND confirmed.subscription_id = v_subscription.id AND confirmed.state = 'aligned'
            AND confirmed.metadata ? 'replacementConfirmation'
            AND COALESCE((confirmed.metadata #> '{replacementConfirmation,parcelIds}') ? parcel.id::text,
                         confirmed.shipment_id = parcel.id)
       )
    );
    IF v_case.id IS NULL OR v_case.state = 'shadow'
       OR (v_case.state = 'aligned' AND v_case.shipment_id IS DISTINCT FROM NEW.id
           AND NEW.replaces_shipment_id IS NOT NULL AND NOT (NEW.id = ANY(v_confirmed_parcels))) THEN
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
        THEN
          EXIT qualify_arrival;
        END IF;

        -- The prior arrival already established the paid cycle. Keep its
        -- decision and give this successor its own case, just as overdue
        -- admission would. The shared dunning and successor guards below
        -- still decide whether the new case can settle.
        IF v_case.state = 'aligned' THEN
          PERFORM public.subscription_delivery_alignment_upsert_case(
            NEW.id, v_order.id, v_subscription.id, v_cycle_id, v_case.predecessor_cycle_number,
            'auto_align', 'overdue_renewal', v_subscription.next_cycle_at);
          SELECT * INTO STRICT v_case FROM public.subscription_delivery_alignment_cases
           WHERE shipment_id = NEW.id AND subscription_id = v_subscription.id;
          EXIT qualify_arrival;
        END IF;

        IF NOT EXISTS (SELECT 1 FROM public.subscription_renewal_terms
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
         AND NOT (outstanding.id = ANY(v_confirmed_parcels))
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
      SELECT max(parcel.delivered_at) INTO v_latest_delivered_at
        FROM public.fulfillment_shipments parcel
       WHERE parcel.order_id = v_case.predecessor_order_id
         AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments successor
                          WHERE successor.replaces_shipment_id = parcel.id);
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
  v_order_id uuid;
  v_target timestamptz;
  v_parcel_ids uuid[];
BEGIN
  IF p_case_id IS NULL OR NULLIF(btrim(p_note), '') IS NULL THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_invalid_replacement' USING ERRCODE = '22023';
  END IF;

  -- Identity first, then the aggregate lock, then the case lock: the same order
  -- admission, delivery and resolution use, so this cannot deadlock against them.
  SELECT subscription_id, predecessor_order_id INTO v_subscription_id, v_order_id
    FROM public.subscription_delivery_alignment_cases
   WHERE id = p_case_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'subscription_delivery_alignment_case_not_found' USING ERRCODE = '22023';
  END IF;

  -- Match grouped renewal admission and the carrier command. A missing
  -- sibling case takes a shipment FK lock, so serialize on the order's
  -- anchor before locking the selected child or its case.
  PERFORM 1 FROM public.subscriptions s
    JOIN public.subscription_cycles c ON c.subscription_id = s.id
    JOIN public.commerce_orders o ON o.subscription_cycle_id = c.id
   WHERE o.id = v_order_id AND s.id <> v_subscription_id
   FOR UPDATE OF s;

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

  -- A later replacement must not inherit confirmation merely because
  -- both writes share a transaction timestamp or a clamped renewal date.
  v_parcel_ids := ARRAY(SELECT id FROM public.fulfillment_shipments
                        WHERE order_id = v_case.predecessor_order_id ORDER BY id);

  -- Admission checks every shipment if a carrier signal is missing. Give
  -- each attested parcel a ledger row before settling this snapshot so a
  -- sibling without a prior exception cannot reopen the confirmed delivery.
  PERFORM public.subscription_delivery_alignment_upsert_case(
    parcel.id, v_case.predecessor_order_id, v_case.subscription_id,
    v_case.predecessor_cycle_id, v_case.predecessor_cycle_number,
    v_case.captured_mode, v_case.evidence_kind, v_case.observed_next_cycle_at
  )
    FROM unnest(v_parcel_ids) AS parcel(id)
   WHERE NOT EXISTS (
     SELECT 1 FROM public.subscription_delivery_alignment_cases prior
      WHERE prior.subscription_id = v_case.subscription_id AND prior.shipment_id = parcel.id
   );

  -- This attestation addresses the selected subscription and all of its
  -- split parcels. A peer can have its own manual review, cadence or dunning.
  UPDATE public.subscription_delivery_alignment_cases
     SET state = 'aligned',
         aligned_next_cycle_at = v_target,
         aligned_at = now(),
         updated_at = now(),
         metadata = metadata || jsonb_build_object(
           'replacementConfirmation',
           jsonb_build_object('note', p_note, 'confirmedAt', now(), 'nextCycleAt', v_target, 'parcelIds', v_parcel_ids)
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
