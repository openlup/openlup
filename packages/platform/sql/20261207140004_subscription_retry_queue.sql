-- Scheduler state only. The original prepare remains the financial dispatch fence.
CREATE TABLE public.subscription_retry_readback_leases (
  obligation_id uuid PRIMARY KEY REFERENCES public.subscription_retry_obligations(id) ON DELETE CASCADE,
  attempt_sequence integer NOT NULL CHECK (attempt_sequence BETWEEN 1 AND 2147483647),
  available_at timestamptz NOT NULL CHECK (available_at NOT IN ('-infinity','infinity'))
);

CREATE TABLE public.subscription_retry_queue_turns (
  population text PRIMARY KEY,
  last_lane integer NOT NULL CHECK (last_lane BETWEEN 0 AND 2)
);

ALTER TABLE public.subscription_retry_readback_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_retry_queue_turns ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscription_retry_readback_leases FROM PUBLIC;
REVOKE ALL ON TABLE public.subscription_retry_queue_turns FROM PUBLIC;

CREATE FUNCTION public.subscription_retry_job_candidates(p_now timestamptz,p_limit integer,p_population text)
RETURNS TABLE (id uuid, renewal_operation_id uuid, state text, attempt_sequence integer, cycle_snapshot jsonb,
  failure_key text, failure_input jsonb, failure_propagation_pending boolean, prepare_key text, preparation jsonb)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  WITH eligible AS (
    SELECT o.id,o.renewal_operation_id,o.state,o.attempt_sequence,o.next_retry_at,op.cycle_snapshot,
      CASE WHEN o.state='prepared' THEN 0 WHEN o.next_retry_at<=p_now THEN 1 ELSE 2 END AS lane,
      poll.available_at AS last_readback_deadline,
      latest.receipt_key AS failure_key,latest.input AS failure_input,
      (latest.receipt_key IS NOT NULL
        AND (c.id IS NULL OR COALESCE(c.retry_attempt<(latest.result->>'retry_attempt')::integer,true))) AS failure_propagation_pending,
      prep.receipt_key AS prepare_key,prep.result AS preparation
    FROM public.subscription_retry_obligations o
    JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
    JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
    JOIN public.subscription_cycles cycle ON cycle.id=o.cycle_id AND cycle.status='payment_pending'
    JOIN public.commerce_settlement_intents intent ON intent.id=o.settlement_intent_id AND intent.status<>'settled'
    LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id
    LEFT JOIN LATERAL (SELECT receipt_key,input,result FROM public.subscription_retry_receipts r
      WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence DESC LIMIT 1) latest ON true
    LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id=o.id
      AND prep.kind='prepare' AND prep.attempt_sequence=o.attempt_sequence
    LEFT JOIN public.subscription_retry_readback_leases poll ON poll.obligation_id=o.id
      AND poll.attempt_sequence=o.attempt_sequence
    WHERE isfinite(p_now) AND p_limit>0 AND p_population IS NOT NULL
      AND (o.renewal_quarantined_until IS NULL OR o.renewal_quarantined_until<=p_now)
      AND COALESCE(op.cycle_snapshot->'pricingSnapshot'->>'pricingMode','gross_fixed')<>'net_fixed'
      AND ((o.state='prepared' AND (poll.available_at IS NULL OR poll.available_at<=p_now))
        OR (o.state='waiting' AND (o.next_retry_at<=p_now
          OR (latest.receipt_key IS NOT NULL AND (c.id IS NULL OR c.retry_attempt<(latest.result->>'retry_attempt')::integer)))))
  ), lanes AS (
    SELECT DISTINCT lane FROM eligible
  ), turn AS (
    INSERT INTO public.subscription_retry_queue_turns AS turns (population,last_lane)
    SELECT p_population,min(lane) FROM lanes HAVING count(*)>p_limit AND p_limit>0
    ON CONFLICT (population) DO UPDATE SET last_lane=(
      SELECT lane FROM lanes ORDER BY (lane-turns.last_lane+2)%3 LIMIT 1
    )
    RETURNING last_lane
  ), ranked AS (
    SELECT eligible.*, row_number() OVER (PARTITION BY lane
      ORDER BY last_readback_deadline NULLS FIRST,next_retry_at NULLS FIRST,eligible.id) AS position
    FROM eligible
  )
  SELECT ranked.id,ranked.renewal_operation_id,ranked.state,ranked.attempt_sequence,ranked.cycle_snapshot,
    ranked.failure_key,ranked.failure_input,ranked.failure_propagation_pending,ranked.prepare_key,ranked.preparation
  FROM ranked LEFT JOIN turn ON true
  ORDER BY position,(ranked.lane-COALESCE(turn.last_lane,0)+3)%3 LIMIT GREATEST(p_limit,0);
$$;
REVOKE ALL ON FUNCTION public.subscription_retry_job_candidates(timestamptz,integer,text) FROM PUBLIC;

CREATE FUNCTION public.subscription_retry_job_claim_readback(p_obligation uuid,p_attempt_sequence integer,p_now timestamptz)
RETURNS timestamptz LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  INSERT INTO public.subscription_retry_readback_leases AS lease (obligation_id,attempt_sequence,available_at)
  SELECT id,attempt_sequence,p_now+interval '30 seconds'
  FROM public.subscription_retry_obligations
  WHERE id=p_obligation AND attempt_sequence=p_attempt_sequence AND state='prepared' AND isfinite(p_now)
  FOR UPDATE SKIP LOCKED
  ON CONFLICT (obligation_id) DO UPDATE SET attempt_sequence=excluded.attempt_sequence,available_at=excluded.available_at
  WHERE lease.attempt_sequence<>excluded.attempt_sequence OR lease.available_at<=p_now
  RETURNING lease.available_at;
$$;
REVOKE ALL ON FUNCTION public.subscription_retry_job_claim_readback(uuid,integer,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.subscription_retry_job_current_deadline(p_obligation uuid,p_attempt_sequence integer)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT available_at FROM public.subscription_retry_readback_leases
  WHERE obligation_id=p_obligation AND attempt_sequence=p_attempt_sequence;
$$;
REVOKE ALL ON FUNCTION public.subscription_retry_job_current_deadline(uuid,integer) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_job_candidates(timestamptz,integer,text), public.subscription_retry_job_claim_readback(uuid,integer,timestamptz), public.subscription_retry_job_current_deadline(uuid,integer) FROM anon'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_job_candidates(timestamptz,integer,text), public.subscription_retry_job_claim_readback(uuid,integer,timestamptz), public.subscription_retry_job_current_deadline(uuid,integer) FROM authenticated'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.subscription_retry_job_candidates(timestamptz,integer,text), public.subscription_retry_job_claim_readback(uuid,integer,timestamptz), public.subscription_retry_job_current_deadline(uuid,integer) FROM service_role'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.subscription_retry_job_candidates(timestamptz,integer,text), public.subscription_retry_job_claim_readback(uuid,integer,timestamptz), public.subscription_retry_job_current_deadline(uuid,integer) TO service_role'; END IF; END; $$;
