-- Fix managed job finish lease fencing (v1/v2/v3) and add bounded job-run
-- pruning (`platform_job_runs_prune`) plus owner-only runtime identity fencing
-- (`platform_runtime_identity` and `platform_runtime_identity_matches`).
--
-- Keeps all existing function parameter lists and return types unchanged, pins
-- trailing `pg_temp` search paths on SECURITY DEFINER functions, revokes direct
-- table access from runtime roles, and grants EXECUTE strictly to `service_role`.

CREATE OR REPLACE FUNCTION public.platform_finish_job_run(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked_count integer DEFAULT NULL::integer,
  p_updated_count integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  -- Lock the control row first so claim and finish never race over lease ownership.
  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked_count = NULL,
           updated_count = NULL,
           error = 'job_lease_lost',
           metadata = '{}'::jsonb
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running';
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked_count = p_checked_count,
         updated_count = p_updated_count,
         error = p_error,
         metadata = runs.metadata || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_finish_job_run_v2(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked integer DEFAULT NULL::integer,
  p_updated integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_support_code text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked = NULL,
           updated = NULL,
           checked_count = NULL,
           updated_count = NULL,
           error = 'job_lease_lost',
           support_code = NULL,
           metadata = '{}'::jsonb
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running';
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked = p_checked,
         updated = p_updated,
         checked_count = p_checked,
         updated_count = p_updated,
         error = p_error,
         support_code = p_support_code,
         metadata = runs.metadata || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_until = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_finish_job_run_v3(
  p_job_name text,
  p_run_id uuid,
  p_status text,
  p_checked integer DEFAULT NULL::integer,
  p_updated integer DEFAULT NULL::integer,
  p_error text DEFAULT NULL::text,
  p_support_code text DEFAULT NULL::text,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog, pg_temp
AS $$
DECLARE
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_lease_token uuid;
BEGIN
  IF p_status IS NULL OR p_status NOT IN ('success', 'failed') THEN
    RAISE EXCEPTION 'platform_job_invalid_finish_status' USING ERRCODE = '22023';
  END IF;

  SELECT controls.lease_token
    INTO v_lease_token
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
     FOR NO KEY UPDATE;

  IF v_lease_token IS NULL OR v_lease_token IS DISTINCT FROM p_run_id THEN
    UPDATE public.platform_job_runs AS runs
       SET status = 'skipped',
           finished_at = v_now,
           checked = NULL,
           updated = NULL,
           checked_count = NULL,
           updated_count = NULL,
           error = 'job_lease_lost',
           support_code = NULL,
           metadata = '{}'::jsonb
     WHERE runs.id = p_run_id
       AND runs.job_name = p_job_name
       AND runs.status = 'running'
       AND runs.trigger_kind IS NOT NULL;
    RETURN false;
  END IF;

  UPDATE public.platform_job_runs AS runs
     SET status = p_status,
         finished_at = v_now,
         checked = p_checked,
         updated = p_updated,
         checked_count = p_checked,
         updated_count = p_updated,
         error = p_error,
         support_code = p_support_code,
         metadata = runs.metadata || v_metadata
   WHERE runs.id = p_run_id
     AND runs.job_name = p_job_name
     AND runs.trigger_kind IS NOT NULL;

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = NULL,
         lease_token = NULL,
         lease_until = NULL,
         lease_expires_at = NULL,
         last_finished_at = v_now,
         last_success_at = CASE WHEN p_status = 'success' THEN v_now ELSE controls.last_success_at END,
         last_status = p_status,
         last_run_id = p_run_id
   WHERE controls.job_name = p_job_name
     AND controls.lease_token = p_run_id;

  RETURN true;
END;
$$;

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

CREATE TABLE public.platform_runtime_identity (
  identity_key text PRIMARY KEY,
  environment_class text NOT NULL
    CHECK (environment_class IN ('production', 'staging', 'preview', 'development', 'test')),
  expected_host text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(expected_host)) BETWEEN 1 AND 255
      AND pg_catalog.btrim(expected_host) = expected_host),
  active boolean NOT NULL DEFAULT true,
  armed_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  updated_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  armed_by text,
  notes text,
  CHECK (pg_catalog.length(pg_catalog.btrim(identity_key)) BETWEEN 1 AND 128
    AND pg_catalog.btrim(identity_key) = identity_key),
  CHECK (updated_at >= armed_at)
);

ALTER TABLE public.platform_runtime_identity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_runtime_identity FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_runtime_identity FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_runtime_identity FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_runtime_identity FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_runtime_identity FROM openlup_mcp_reader';
END IF; END; $$;

CREATE FUNCTION public.platform_runtime_identity_matches(
  p_expected_identity_key text,
  p_expected_environment_class text DEFAULT NULL,
  p_expected_host text DEFAULT NULL
)
RETURNS TABLE (
  matched boolean,
  status text,
  active_count integer,
  recorded_environment_class text,
  recorded_host text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_active_count integer := 0;
  v_row public.platform_runtime_identity%ROWTYPE;
  v_expected_key text := pg_catalog.btrim(COALESCE(p_expected_identity_key, ''));
  v_expected_env text := NULLIF(pg_catalog.btrim(COALESCE(p_expected_environment_class, '')), '');
  v_expected_host text := NULLIF(pg_catalog.btrim(COALESCE(p_expected_host, '')), '');
BEGIN
  IF v_expected_key = '' THEN
    RAISE EXCEPTION 'platform_runtime_identity_expected_key_required' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.count(*)::integer
    INTO v_active_count
    FROM public.platform_runtime_identity AS r
   WHERE r.active = true;

  IF v_active_count = 0 THEN
    RETURN QUERY SELECT false, 'unseeded'::text, 0, NULL::text, NULL::text;
    RETURN;
  END IF;

  IF v_active_count > 1 THEN
    RETURN QUERY SELECT false, 'ambiguous'::text, v_active_count, NULL::text, NULL::text;
    RETURN;
  END IF;

  SELECT r.*
    INTO v_row
    FROM public.platform_runtime_identity AS r
   WHERE r.active = true
   LIMIT 1;

  IF v_row.identity_key = v_expected_key
     AND (v_expected_env IS NULL OR v_row.environment_class = v_expected_env)
     AND (v_expected_host IS NULL OR pg_catalog.lower(v_row.expected_host) = pg_catalog.lower(v_expected_host)) THEN
    RETURN QUERY SELECT true, 'matched'::text, 1, v_row.environment_class, v_row.expected_host;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, 'mismatch'::text, 1, v_row.environment_class, v_row.expected_host;
END;
$$;

REVOKE ALL ON FUNCTION public.platform_runtime_identity_matches(text, text, text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_runtime_identity_matches(text, text, text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_runtime_identity_matches(text, text, text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_runtime_identity_matches(text, text, text) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_runtime_identity_matches(text, text, text) TO service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_runtime_identity_matches(text, text, text) FROM openlup_mcp_reader';
END IF; END; $$;
