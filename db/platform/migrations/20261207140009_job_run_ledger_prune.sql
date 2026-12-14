CREATE FUNCTION public.platform_job_runs_prune(
  p_older_than_days integer DEFAULT 30,
  p_batch_limit integer DEFAULT 1000,
  p_protected_run_ids uuid[] DEFAULT ARRAY[]::uuid[]
)
RETURNS TABLE (
  deleted_count integer,
  remaining_eligible integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_cutoff timestamptz;
  v_protected uuid[] := pg_catalog.array_remove(COALESCE(p_protected_run_ids, ARRAY[]::uuid[]), NULL);
  v_deleted integer := 0;
  v_remaining integer := 0;
BEGIN
  IF p_older_than_days IS NULL OR p_older_than_days < 1 OR p_older_than_days > 3650 THEN
    RAISE EXCEPTION 'platform_job_runs_prune_invalid_retention_days' USING ERRCODE = '22023';
  END IF;

  IF p_batch_limit IS NULL OR p_batch_limit < 1 OR p_batch_limit > 10000 THEN
    RAISE EXCEPTION 'platform_job_runs_prune_invalid_batch_limit' USING ERRCODE = '22023';
  END IF;

  v_cutoff := pg_catalog.now() - pg_catalog.make_interval(days => p_older_than_days);

  WITH candidate_ids AS (
    SELECT r.id
      FROM public.platform_job_runs AS r
     WHERE r.status IN ('success', 'failed', 'skipped')
       AND r.started_at < v_cutoff
       AND NOT (r.id = ANY (v_protected))
       AND NOT EXISTS (
         SELECT 1
           FROM public.platform_job_controls AS c
          WHERE c.job_name = r.job_name
            AND (c.last_run_id = r.id OR c.lease_token = r.id)
       )
       AND NOT EXISTS (
         SELECT 1
           FROM (
             SELECT latest_s.id
               FROM public.platform_job_runs AS latest_s
              WHERE latest_s.job_name = r.job_name
                AND latest_s.status = 'success'
              ORDER BY latest_s.started_at DESC, latest_s.id DESC
              LIMIT 1
           ) AS keep_success
          WHERE keep_success.id = r.id
       )
       AND NOT EXISTS (
         SELECT 1
           FROM (
             SELECT latest_f.id
               FROM public.platform_job_runs AS latest_f
              WHERE latest_f.job_name = r.job_name
                AND latest_f.status = 'failed'
              ORDER BY latest_f.started_at DESC, latest_f.id DESC
              LIMIT 1
           ) AS keep_failed
          WHERE keep_failed.id = r.id
       )
     ORDER BY r.started_at ASC, r.id ASC
     LIMIT p_batch_limit
     FOR UPDATE OF r SKIP LOCKED
  ),
  deleted_rows AS (
    DELETE FROM public.platform_job_runs AS target
     USING candidate_ids
     WHERE target.id = candidate_ids.id
     RETURNING target.id
  )
  SELECT pg_catalog.count(*)::integer
    INTO v_deleted
    FROM deleted_rows;

  SELECT pg_catalog.count(*)::integer
    INTO v_remaining
    FROM public.platform_job_runs AS r
   WHERE r.status IN ('success', 'failed', 'skipped')
     AND r.started_at < v_cutoff
     AND NOT (r.id = ANY (v_protected))
     AND NOT EXISTS (
       SELECT 1
         FROM public.platform_job_controls AS c
        WHERE c.job_name = r.job_name
          AND (c.last_run_id = r.id OR c.lease_token = r.id)
     )
     AND NOT EXISTS (
       SELECT 1
         FROM (
           SELECT latest_s.id
             FROM public.platform_job_runs AS latest_s
            WHERE latest_s.job_name = r.job_name
              AND latest_s.status = 'success'
            ORDER BY latest_s.started_at DESC, latest_s.id DESC
            LIMIT 1
         ) AS keep_success
        WHERE keep_success.id = r.id
     )
     AND NOT EXISTS (
       SELECT 1
         FROM (
           SELECT latest_f.id
             FROM public.platform_job_runs AS latest_f
            WHERE latest_f.job_name = r.job_name
              AND latest_f.status = 'failed'
            ORDER BY latest_f.started_at DESC, latest_f.id DESC
            LIMIT 1
         ) AS keep_failed
        WHERE keep_failed.id = r.id
     );

  RETURN QUERY SELECT v_deleted, v_remaining;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_job_runs_prune(integer, integer, uuid[]) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_job_runs_prune(integer, integer, uuid[]) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_job_runs_prune(integer, integer, uuid[]) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_job_runs_prune(integer, integer, uuid[]) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_job_runs_prune(integer, integer, uuid[]) TO service_role';
END IF; END; $$;
