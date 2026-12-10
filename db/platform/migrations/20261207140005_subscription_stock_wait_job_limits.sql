-- These two native job entry points have independent mutation budgets. The
-- legacy stock-wait selector remains available for callers that use its
-- projection. Short transactions release their locks before renewal execution.
CREATE FUNCTION public.subscription_stock_wait_job_candidates(p_limit integer,p_now timestamptz)
RETURNS SETOF jsonb LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 candidate record;
 frozen jsonb;
 selected_count integer:=0;
 batch_limit integer:=LEAST(GREATEST(p_limit,1),500);
BEGIN
 IF p_now IS NULL THEN RETURN; END IF;
 FOR candidate IN
  SELECT op.id,op.subscription_id,op.scheduled_at,c.id AS case_id
  FROM public.subscription_renewal_operations op
  JOIN public.subscriptions s ON s.id=op.subscription_id
  LEFT JOIN public.subscription_stock_wait_cases c ON c.renewal_operation_id=op.id
  WHERE s.status='active' AND s.next_cycle_at=op.scheduled_at AND op.lease_expires_at<=p_now
   AND ((op.state='refused' AND op.terminal_reason IN ('inventory_unavailable','reservation_expired'))
    OR (op.state='reserved' AND c.state='stock_secured'))
   AND (c.id IS NULL OR (c.state IN ('waiting','stock_secured') AND c.subscription_id=s.id AND c.client_id=s.client_id
    AND c.scheduled_at=op.scheduled_at AND c.cycle_number=op.cycle_number
    AND c.identity_key=op.identity_key AND c.fingerprint=op.operation_fingerprint
    AND c.cycle_id IS NULL AND c.order_id IS NULL AND c.fulfillment_id IS NULL))
   AND op.attempt_prepared_at IS NULL AND op.external_attempt_ref IS NULL
   AND op.external_attempt_acknowledged_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes o WHERE o.renewal_operation_id=op.id
    AND (o.outcome<>'refused' OR o.reason IS NULL OR o.reason NOT IN ('inventory_unavailable','reservation_expired')
     OR o.external_ref IS NOT NULL OR o.operation_fingerprint<>op.operation_fingerprint
     OR o.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired')))
  ORDER BY CASE WHEN c.id IS NULL THEN op.updated_at ELSE c.last_selected_at END NULLS FIRST,op.scheduled_at,op.id
 LOOP
  -- Roll back this candidate's earlier locks when a later row is unavailable.
  -- Unrelated SQL errors must still abort the pass.
  BEGIN
   PERFORM 1 FROM public.subscriptions s WHERE s.id=candidate.subscription_id
    AND s.status='active' AND s.next_cycle_at=candidate.scheduled_at FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable'; END IF;
   PERFORM 1 FROM public.subscription_renewal_operations op WHERE op.id=candidate.id
    AND op.subscription_id=candidate.subscription_id AND op.scheduled_at=candidate.scheduled_at
    AND op.lease_expires_at<=p_now
    AND ((op.state='refused' AND op.terminal_reason IN ('inventory_unavailable','reservation_expired'))
     OR (op.state='reserved' AND candidate.case_id IS NOT NULL))
    AND op.attempt_prepared_at IS NULL AND op.external_attempt_ref IS NULL
    AND op.external_attempt_acknowledged_at IS NULL
    FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable'; END IF;
   IF candidate.case_id IS NOT NULL THEN
    PERFORM 1 FROM public.subscription_stock_wait_cases c
     JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id
     JOIN public.subscriptions s ON s.id=op.subscription_id
     WHERE c.id=candidate.case_id AND op.id=candidate.id AND c.subscription_id=s.id AND c.client_id=s.client_id
      AND c.scheduled_at=op.scheduled_at AND c.cycle_number=op.cycle_number
      AND c.identity_key=op.identity_key AND c.fingerprint=op.operation_fingerprint AND c.cycle_snapshot=op.cycle_snapshot
      AND c.cycle_id IS NULL AND c.order_id IS NULL AND c.fulfillment_id IS NULL AND (c.state='stock_secured' OR (c.state='waiting' AND op.state='refused'))
     FOR UPDATE OF c SKIP LOCKED;
    IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable'; END IF;
   ELSIF EXISTS(SELECT 1 FROM public.subscription_stock_wait_cases WHERE renewal_operation_id=candidate.id) THEN
    RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable';
   END IF;
   -- Recheck related rows using a fresh snapshot after all owner locks.
   PERFORM 1 FROM public.subscription_renewal_operations op WHERE op.id=candidate.id
   AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes o WHERE o.renewal_operation_id=op.id
    AND (o.outcome<>'refused' OR o.reason IS NULL OR o.reason NOT IN ('inventory_unavailable','reservation_expired')
     OR o.external_ref IS NOT NULL OR o.operation_fingerprint<>op.operation_fingerprint
     OR o.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired')));
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable'; END IF;
   frozen:=public.subscription_stock_wait_frozen(candidate.subscription_id,candidate.scheduled_at);
   IF frozen IS NULL OR (frozen->>'caseId') IS DISTINCT FROM candidate.case_id::text THEN
    RAISE no_data_found USING MESSAGE='stock_wait_job_candidate_unavailable';
   END IF;
   IF candidate.case_id IS NULL THEN
    UPDATE public.subscription_renewal_operations SET updated_at=p_now WHERE id=candidate.id;
   ELSE
    UPDATE public.subscription_stock_wait_cases SET last_selected_at=p_now WHERE id=candidate.case_id;
   END IF;
   selected_count:=selected_count+1;
   RETURN NEXT frozen;
  EXCEPTION WHEN no_data_found THEN
   IF SQLERRM<>'stock_wait_job_candidate_unavailable' THEN RAISE; END IF;
  END;
  EXIT WHEN selected_count>=batch_limit;
 END LOOP;
END;
$$;

CREATE FUNCTION public.subscription_stock_wait_job_close_stale(p_limit integer,p_now timestamptz)
RETURNS integer LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE
 candidate record;
 closed_count integer:=0;
 batch_limit integer:=LEAST(GREATEST(p_limit,1),500);
BEGIN
 IF p_now IS NULL THEN RETURN 0; END IF;
 FOR candidate IN
  SELECT c.id,c.subscription_id,c.renewal_operation_id,c.scheduled_at
  FROM public.subscription_stock_wait_cases c
  JOIN public.subscriptions s ON s.id=c.subscription_id
  JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id AND op.subscription_id=s.id
  WHERE c.state IN ('waiting','stock_secured') AND (s.status='cancelled' OR s.next_cycle_at IS DISTINCT FROM c.scheduled_at)
   AND c.client_id=s.client_id AND c.scheduled_at=op.scheduled_at AND c.cycle_number=op.cycle_number
   AND c.identity_key=op.identity_key AND c.fingerprint=op.operation_fingerprint
   AND c.cycle_id IS NULL AND c.order_id IS NULL AND c.fulfillment_id IS NULL
   AND op.state<>'succeeded' AND op.attempt_prepared_at IS NULL AND op.external_attempt_ref IS NULL
   AND op.external_attempt_acknowledged_at IS NULL
   AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes o WHERE o.renewal_operation_id=op.id
    AND (o.outcome<>'refused' OR o.reason IS NULL OR o.reason NOT IN ('inventory_unavailable','reservation_expired')
     OR o.external_ref IS NOT NULL OR o.operation_fingerprint<>op.operation_fingerprint
     OR o.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired')))
  ORDER BY c.scheduled_at,c.id
 LOOP
  BEGIN
   PERFORM 1 FROM public.subscriptions s WHERE s.id=candidate.subscription_id
    AND (s.status='cancelled' OR s.next_cycle_at IS DISTINCT FROM candidate.scheduled_at) FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_case_unavailable'; END IF;
   PERFORM 1 FROM public.subscription_renewal_operations op WHERE op.id=candidate.renewal_operation_id
    AND op.subscription_id=candidate.subscription_id AND op.state<>'succeeded' AND op.terminal_outcome IS DISTINCT FROM 'succeeded'
    AND op.attempt_prepared_at IS NULL AND op.external_attempt_ref IS NULL AND op.external_attempt_acknowledged_at IS NULL
    FOR UPDATE SKIP LOCKED;
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_case_unavailable'; END IF;
   PERFORM 1 FROM public.subscription_stock_wait_cases c
    JOIN public.subscription_renewal_operations op ON op.id=c.renewal_operation_id
    JOIN public.subscriptions s ON s.id=op.subscription_id
    WHERE c.id=candidate.id AND op.id=candidate.renewal_operation_id AND c.subscription_id=s.id AND c.client_id=s.client_id
     AND c.scheduled_at=candidate.scheduled_at AND c.scheduled_at=op.scheduled_at AND c.cycle_number=op.cycle_number
     AND c.identity_key=op.identity_key AND c.fingerprint=op.operation_fingerprint AND c.cycle_snapshot=op.cycle_snapshot
     AND c.state IN ('waiting','stock_secured') AND c.cycle_id IS NULL AND c.order_id IS NULL AND c.fulfillment_id IS NULL
    FOR UPDATE OF c SKIP LOCKED;
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_case_unavailable'; END IF;
   -- Recheck related rows using a fresh snapshot after all owner locks.
   PERFORM 1 FROM public.subscription_renewal_operations op WHERE op.id=candidate.renewal_operation_id
   AND NOT EXISTS(SELECT 1 FROM public.subscription_cycles WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_orders WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.commerce_settlement_intents WHERE renewal_operation_id=op.id)
   AND NOT EXISTS(SELECT 1 FROM public.subscription_renewal_outcomes o WHERE o.renewal_operation_id=op.id
    AND (o.outcome<>'refused' OR o.reason IS NULL OR o.reason NOT IN ('inventory_unavailable','reservation_expired')
     OR o.external_ref IS NOT NULL OR o.operation_fingerprint<>op.operation_fingerprint
     OR o.event_key NOT IN (op.identity_key||':inventory',op.identity_key||':reservation-expired')));
   IF NOT FOUND THEN RAISE no_data_found USING MESSAGE='stock_wait_job_case_unavailable'; END IF;
   UPDATE public.subscription_stock_wait_cases SET state='closed',closed_at=p_now,block_reason='schedule_superseded'
    WHERE id=candidate.id;
   closed_count:=closed_count+1;
  EXCEPTION WHEN no_data_found THEN
   IF SQLERRM<>'stock_wait_job_case_unavailable' THEN RAISE; END IF;
  END;
  EXIT WHEN closed_count>=batch_limit;
 END LOOP;
 RETURN closed_count;
END;
$$;

REVOKE ALL ON FUNCTION public.subscription_stock_wait_job_candidates(integer,timestamptz), public.subscription_stock_wait_job_close_stale(integer,timestamptz) FROM PUBLIC;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_stock_wait_job_candidates(integer,timestamptz), public.subscription_stock_wait_job_close_stale(integer,timestamptz) FROM anon';
 END IF;
END; $$;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_stock_wait_job_candidates(integer,timestamptz), public.subscription_stock_wait_job_close_stale(integer,timestamptz) FROM authenticated';
 END IF;
END; $$;

DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_stock_wait_job_candidates(integer,timestamptz), public.subscription_stock_wait_job_close_stale(integer,timestamptz) TO service_role';
 END IF;
END; $$;
