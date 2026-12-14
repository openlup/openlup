-- Canonical aggregate-scoped outbox claim forward for bounded immediate drain
-- of a single aggregate without bypassing per-aggregate ordering guarantees,
-- dormant event exemptions, or claim-token fencing.
--
-- Keeps the existing 5-argument global `public.outbox_claim_batch` intact and
-- uses a 7-argument signature (`p_known_event_types` + full batch/visibility/
-- max-attempts bounds) with pinned `pg_catalog, pg_temp` search path and
-- conditional `service_role` execute grant.
CREATE FUNCTION public.outbox_claim_aggregate_batch(
  p_aggregate_type text,
  p_aggregate_id uuid,
  p_event_types text[],
  p_known_event_types text[] DEFAULT ARRAY[]::text[],
  p_batch_size integer DEFAULT 25,
  p_visibility_seconds integer DEFAULT 300,
  p_max_attempts integer DEFAULT 8
)
RETURNS SETOF public.outbox_events
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_batch integer := LEAST(GREATEST(COALESCE(p_batch_size, 25), 1), 100);
  v_visibility integer := LEAST(GREATEST(COALESCE(p_visibility_seconds, 300), 300), 3600);
  v_max integer := LEAST(GREATEST(COALESCE(p_max_attempts, 8), 1), 20);
  v_known text[];
BEGIN
  IF p_aggregate_type IS NULL OR pg_catalog.btrim(p_aggregate_type) = '' OR p_aggregate_id IS NULL THEN
    RAISE EXCEPTION 'outbox_claim_aggregate_scope_required' USING ERRCODE = '22023';
  END IF;

  IF p_event_types IS NULL OR pg_catalog.cardinality(p_event_types) = 0 THEN
    RAISE EXCEPTION 'outbox_claim_allowlist_required' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT event_type)
    INTO v_known
    FROM pg_catalog.unnest(COALESCE(p_known_event_types, ARRAY[]::text[]) || p_event_types) AS known(event_type)
   WHERE event_type IS NOT NULL AND pg_catalog.btrim(event_type) <> '';

  WITH exhausted AS (
    SELECT event.id
      FROM public.outbox_events event
     WHERE event.aggregate_type = p_aggregate_type
       AND event.aggregate_id = p_aggregate_id
       AND event.event_type = ANY (p_event_types)
       AND event.status IN ('pending', 'failed', 'processing')
       AND event.available_at <= pg_catalog.now()
       AND event.attempts >= v_max
     ORDER BY event.created_at, event.id
     LIMIT 100
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outbox_events event
     SET status = 'discarded',
         error = pg_catalog.left(COALESCE(event.error, '') || ' | max_attempts_exhausted_at_aggregate_claim', 2000),
         metadata = event.metadata || pg_catalog.jsonb_build_object(
           'discardReason', 'max_attempts',
           'discardedAt', pg_catalog.now(),
           'finalAttempts', event.attempts)
    FROM exhausted
   WHERE event.id = exhausted.id;

  RETURN QUERY
  WITH candidates AS (
    SELECT event.id
      FROM public.outbox_events event
     WHERE event.aggregate_type = p_aggregate_type
       AND event.aggregate_id = p_aggregate_id
       AND event.event_type = ANY (p_event_types)
       AND event.available_at <= pg_catalog.now()
       AND event.status IN ('pending', 'failed', 'processing')
       AND event.attempts < v_max
       AND NOT EXISTS (
             SELECT 1
               FROM public.outbox_events prior
              WHERE prior.aggregate_type = event.aggregate_type
                AND prior.aggregate_id = event.aggregate_id
                AND prior.status IN ('pending', 'failed', 'processing')
                AND (prior.created_at, prior.id) < (event.created_at, event.id)
                AND (
                  prior.event_type = ANY (p_event_types)
                  OR (
                    prior.event_type <> ALL (COALESCE(v_known, ARRAY[]::text[]))
                    AND NOT EXISTS (
                          SELECT 1
                            FROM public.outbox_dormant_event_types dormant
                           WHERE dormant.event_type = prior.event_type
                        )
                  )
                ))
     ORDER BY event.created_at, event.id
     LIMIT v_batch
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.outbox_events event
     SET status = 'processing',
         attempts = event.attempts + 1,
         available_at = pg_catalog.now() + pg_catalog.make_interval(secs => v_visibility),
         metadata = event.metadata || pg_catalog.jsonb_build_object(
           'lastClaimedAt', pg_catalog.now(),
           'claimToken', pg_catalog.gen_random_uuid()::text,
           'claimScope', 'aggregate_immediate')
    FROM candidates
   WHERE event.id = candidates.id
  RETURNING event.*;
END;
$$;

REVOKE ALL ON FUNCTION public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer) FROM anon'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer) FROM authenticated'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'REVOKE ALL ON FUNCTION public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer) FROM service_role'; END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.outbox_claim_aggregate_batch(text,uuid,text[],text[],integer,integer,integer) TO service_role'; END IF; END; $$;
