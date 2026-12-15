-- Job-ledger v4 controls, pause enforcement on claim v2/v3/v4, TTL runtime config,
-- owner-only config receipts (`platform_job_config_receipts`), and serialized
-- idempotency-before-CAS mutation/read RPCs (`platform_control_set_job_config` / `_get_job_receipt`).
--
-- Keeps all existing v2/v3 parameter lists and return types unchanged, pins trailing
-- `pg_temp` search paths on SECURITY DEFINER functions, revokes direct table access
-- from runtime roles including `openlup_mcp_reader`, and grants EXECUTE strictly to `service_role`.

ALTER TABLE public.platform_job_controls
  ADD COLUMN IF NOT EXISTS paused_until timestamptz,
  ADD COLUMN IF NOT EXISTS min_interval_seconds integer
    CHECK (min_interval_seconds IS NULL OR (min_interval_seconds >= 1 AND min_interval_seconds <= 86400)),
  ADD COLUMN IF NOT EXISTS base_runtime_config jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (pg_catalog.jsonb_typeof(base_runtime_config) = 'object'),
  ADD COLUMN IF NOT EXISTS override_runtime_config jsonb
    CHECK (override_runtime_config IS NULL OR pg_catalog.jsonb_typeof(override_runtime_config) = 'object'),
  ADD COLUMN IF NOT EXISTS override_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS config_revision integer NOT NULL DEFAULT 1
    CHECK (config_revision >= 1 AND config_revision <= 2147483647),
  ADD COLUMN IF NOT EXISTS updated_by text,
  ADD COLUMN IF NOT EXISTS code_locked boolean NOT NULL DEFAULT false;

ALTER TABLE public.platform_job_runs
  ADD COLUMN IF NOT EXISTS config_revision integer
    CHECK (config_revision IS NULL OR (config_revision >= 1 AND config_revision <= 2147483647));

CREATE OR REPLACE FUNCTION public.platform_claim_job_run(
  p_job_name text,
  p_driver text,
  p_lease_seconds integer DEFAULT 900,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS TABLE(acquired boolean, run_id uuid, reason text, lease_until timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_control public.platform_job_controls%ROWTYPE;
  v_driver text := COALESCE(NULLIF(pg_catalog.btrim(p_driver), ''), 'pg_cron');
  v_lease_seconds integer;
  v_run_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_active_lease_until timestamptz;
BEGIN
  IF p_job_name IS NULL OR pg_catalog.btrim(p_job_name) = '' THEN
    RAISE EXCEPTION 'platform_job_name_required' USING ERRCODE = '22023';
  END IF;

  IF v_driver NOT IN ('pg_cron', 'vercel_cron', 'manual_admin', 'worker') THEN
    RAISE EXCEPTION 'platform_job_invalid_driver' USING ERRCODE = '22023';
  END IF;

  v_lease_seconds := LEAST(GREATEST(COALESCE(p_lease_seconds, 900), 60), 3600);

  INSERT INTO public.platform_job_controls (job_name, active_driver)
  VALUES (p_job_name, 'pg_cron')
  ON CONFLICT (job_name) DO NOTHING;

  SELECT controls.*
    INTO v_control
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
   FOR UPDATE;

  IF NOT v_control.enabled THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, driver, lease_owner,
      started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_driver, v_driver, v_driver,
      v_now, v_now, 'job_disabled', v_control.config_revision, v_metadata
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_disabled', NULL::timestamptz;
    RETURN;
  END IF;

  IF v_control.paused_until IS NOT NULL AND v_control.paused_until > v_now THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, driver, lease_owner,
      started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_driver, v_driver, v_driver,
      v_now, v_now, 'job_paused', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('pausedUntil', v_control.paused_until)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_paused', NULL::timestamptz;
    RETURN;
  END IF;

  IF v_driver <> 'manual_admin' AND v_control.active_driver <> v_driver THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, driver, lease_owner,
      started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_driver, v_driver, v_driver,
      v_now, v_now, 'inactive_driver', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('activeDriver', v_control.active_driver)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'inactive_driver', NULL::timestamptz;
    RETURN;
  END IF;

  v_active_lease_until := COALESCE(v_control.lease_until, v_control.lease_expires_at);
  IF v_active_lease_until IS NOT NULL AND v_active_lease_until > v_now THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, driver, lease_owner,
      started_at, finished_at, lease_expires_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_driver, v_driver, v_driver,
      v_now, v_now, v_active_lease_until, 'lease_active', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('activeLeaseOwner', v_control.lease_owner)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'lease_active', v_active_lease_until;
    RETURN;
  END IF;

  v_run_id := pg_catalog.gen_random_uuid();

  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = v_driver,
         lease_token = v_run_id,
         lease_until = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         lease_expires_at = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         last_started_at = v_now,
         last_status = 'running',
         last_run_id = v_run_id
   WHERE controls.job_name = p_job_name
   RETURNING controls.* INTO v_control;

  INSERT INTO public.platform_job_runs (
    id, job_name, status, trigger_source, driver, lease_owner,
    started_at, lease_expires_at, config_revision, metadata
  ) VALUES (
    v_run_id, p_job_name, 'running', v_driver, v_driver, v_driver,
    v_now, v_control.lease_until, v_control.config_revision, v_metadata
  );

  RETURN QUERY SELECT true, v_run_id, 'acquired', v_control.lease_until;
END;
$$;

CREATE OR REPLACE FUNCTION public.platform_claim_job_run_v3(
  p_job_name text,
  p_trigger_kind text,
  p_invocation_source text,
  p_lease_seconds integer DEFAULT 900,
  p_metadata jsonb DEFAULT '{}'::jsonb
) RETURNS TABLE(acquired boolean, run_id uuid, reason text, lease_until timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_control public.platform_job_controls%ROWTYPE;
  v_trigger_kind text := COALESCE(NULLIF(pg_catalog.btrim(p_trigger_kind), ''), '');
  v_invocation_source text := COALESCE(NULLIF(pg_catalog.btrim(p_invocation_source), ''), '');
  v_lease_seconds integer;
  v_run_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_active_lease_until timestamptz;
  v_lease_owner text;
BEGIN
  IF p_job_name IS NULL OR pg_catalog.btrim(p_job_name) = '' THEN
    RAISE EXCEPTION 'platform_job_name_required' USING ERRCODE = '22023';
  END IF;

  IF v_trigger_kind NOT IN ('worker', 'scheduler', 'operator') THEN
    RAISE EXCEPTION 'platform_job_invalid_trigger_kind' USING ERRCODE = '22023';
  END IF;

  IF v_invocation_source = '' OR pg_catalog.length(v_invocation_source) > 128 THEN
    RAISE EXCEPTION 'platform_job_invocation_source_required' USING ERRCODE = '22023';
  END IF;

  v_lease_seconds := LEAST(GREATEST(COALESCE(p_lease_seconds, 900), 60), 3600);
  v_lease_owner := v_trigger_kind || ':' || v_invocation_source;

  SELECT controls.*
    INTO v_control
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
   FOR UPDATE;

  IF NOT FOUND OR v_control.allowed_trigger_kinds IS NULL THEN
    RAISE EXCEPTION 'platform_job_v3_control_not_configured' USING ERRCODE = '22023';
  END IF;

  IF NOT v_control.enabled THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'job_disabled', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('triggerKind', v_trigger_kind, 'invocationSource', v_invocation_source)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now, last_started_at = v_now, last_finished_at = v_now,
           last_status = 'skipped', last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_disabled', NULL::timestamptz;
    RETURN;
  END IF;

  IF v_control.paused_until IS NOT NULL AND v_control.paused_until > v_now THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'job_paused', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object(
        'triggerKind', v_trigger_kind,
        'invocationSource', v_invocation_source,
        'pausedUntil', v_control.paused_until
      )
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now, last_started_at = v_now, last_finished_at = v_now,
           last_status = 'skipped', last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_paused', NULL::timestamptz;
    RETURN;
  END IF;

  IF NOT (v_trigger_kind = ANY(v_control.allowed_trigger_kinds)) THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'trigger_kind_not_allowed', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('triggerKind', v_trigger_kind, 'invocationSource', v_invocation_source, 'allowedTriggerKinds', v_control.allowed_trigger_kinds)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now, last_started_at = v_now, last_finished_at = v_now,
           last_status = 'skipped', last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'trigger_kind_not_allowed', NULL::timestamptz;
    RETURN;
  END IF;

  v_active_lease_until := COALESCE(v_control.lease_until, v_control.lease_expires_at);
  IF v_active_lease_until IS NOT NULL AND v_active_lease_until > v_now THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, lease_expires_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, v_active_lease_until, 'lease_active', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('triggerKind', v_trigger_kind, 'invocationSource', v_invocation_source, 'activeLeaseOwner', v_control.lease_owner)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now, last_started_at = v_now, last_finished_at = v_now,
           last_status = 'skipped', last_run_id = v_run_id
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'lease_active', v_active_lease_until;
    RETURN;
  END IF;

  v_run_id := pg_catalog.gen_random_uuid();
  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = v_lease_owner,
         lease_token = v_run_id,
         lease_until = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         lease_expires_at = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         last_started_at = v_now,
         last_status = 'running',
         last_run_id = v_run_id
   WHERE controls.job_name = p_job_name
   RETURNING controls.* INTO v_control;

  INSERT INTO public.platform_job_runs (
    id, job_name, status, trigger_source, trigger_kind, invocation_source,
    lease_owner, started_at, lease_expires_at, config_revision, metadata
  ) VALUES (
    v_run_id, p_job_name, 'running', v_invocation_source, v_trigger_kind, v_invocation_source,
    v_lease_owner, v_now, v_control.lease_until, v_control.config_revision,
    v_metadata || pg_catalog.jsonb_build_object('triggerKind', v_trigger_kind, 'invocationSource', v_invocation_source)
  );

  RETURN QUERY SELECT true, v_run_id, 'acquired', v_control.lease_until;
END;
$$;

CREATE FUNCTION public.platform_claim_job_run_v4(
  p_job_name text,
  p_trigger_kind text,
  p_invocation_source text,
  p_lease_seconds integer DEFAULT 900,
  p_metadata jsonb DEFAULT '{}'::jsonb,
  p_override_pause boolean DEFAULT false
)
RETURNS TABLE(
  acquired boolean,
  run_id uuid,
  reason text,
  lease_until timestamptz,
  runtime_config jsonb,
  config_revision integer,
  override_expires_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_control public.platform_job_controls%ROWTYPE;
  v_trigger_kind text := COALESCE(NULLIF(pg_catalog.btrim(p_trigger_kind), ''), '');
  v_invocation_source text := COALESCE(NULLIF(pg_catalog.btrim(p_invocation_source), ''), '');
  v_lease_seconds integer;
  v_run_id uuid;
  v_now timestamptz := pg_catalog.now();
  v_metadata jsonb := COALESCE(p_metadata, '{}'::jsonb);
  v_active_lease_until timestamptz;
  v_lease_owner text;
  v_last_active_started_at timestamptz;
  v_effective_runtime_config jsonb;
  v_effective_expires_at timestamptz;
  v_ttl_expired boolean := false;
BEGIN
  IF p_job_name IS NULL OR pg_catalog.btrim(p_job_name) = '' THEN
    RAISE EXCEPTION 'platform_job_name_required' USING ERRCODE = '22023';
  END IF;

  IF v_trigger_kind NOT IN ('worker', 'scheduler', 'operator') THEN
    RAISE EXCEPTION 'platform_job_invalid_trigger_kind' USING ERRCODE = '22023';
  END IF;

  IF v_invocation_source = '' OR pg_catalog.length(v_invocation_source) > 128 THEN
    RAISE EXCEPTION 'platform_job_invocation_source_required' USING ERRCODE = '22023';
  END IF;

  IF COALESCE(p_override_pause, false) AND v_trigger_kind <> 'operator' THEN
    RAISE EXCEPTION 'platform_job_override_pause_requires_operator' USING ERRCODE = '42501';
  END IF;

  v_lease_seconds := LEAST(GREATEST(COALESCE(p_lease_seconds, 900), 60), 3600);
  v_lease_owner := v_trigger_kind || ':' || v_invocation_source;

  SELECT controls.*
    INTO v_control
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = p_job_name
   FOR UPDATE;

  IF NOT FOUND OR v_control.allowed_trigger_kinds IS NULL THEN
    RAISE EXCEPTION 'platform_job_v4_control_not_configured' USING ERRCODE = '22023';
  END IF;

  IF v_control.override_runtime_config IS NOT NULL
     AND v_control.override_expires_at IS NOT NULL
     AND v_control.override_expires_at <= v_now THEN
    v_effective_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb);
    v_effective_expires_at := NULL;
    v_ttl_expired := true;
  ELSIF v_control.override_runtime_config IS NOT NULL THEN
    v_effective_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb) || v_control.override_runtime_config;
    v_effective_expires_at := v_control.override_expires_at;
  ELSE
    v_effective_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb);
    v_effective_expires_at := NULL;
  END IF;

  IF NOT v_control.enabled THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'job_disabled', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object('triggerKind', v_trigger_kind, 'invocationSource', v_invocation_source)
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id,
           override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
           override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_disabled', NULL::timestamptz, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
    RETURN;
  END IF;

  IF v_control.paused_until IS NOT NULL
     AND v_control.paused_until > v_now
     AND NOT (COALESCE(p_override_pause, false) AND v_trigger_kind = 'operator') THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'job_paused', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object(
        'triggerKind', v_trigger_kind,
        'invocationSource', v_invocation_source,
        'pausedUntil', v_control.paused_until
      )
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id,
           override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
           override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'job_paused', NULL::timestamptz, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
    RETURN;
  END IF;

  IF NOT (v_trigger_kind = ANY(v_control.allowed_trigger_kinds)) THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, 'trigger_kind_not_allowed', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object(
        'triggerKind', v_trigger_kind,
        'invocationSource', v_invocation_source,
        'allowedTriggerKinds', v_control.allowed_trigger_kinds
      )
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id,
           override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
           override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'trigger_kind_not_allowed', NULL::timestamptz, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
    RETURN;
  END IF;

  v_active_lease_until := COALESCE(v_control.lease_until, v_control.lease_expires_at);
  IF v_active_lease_until IS NOT NULL AND v_active_lease_until > v_now THEN
    INSERT INTO public.platform_job_runs (
      job_name, status, trigger_source, trigger_kind, invocation_source,
      lease_owner, started_at, finished_at, lease_expires_at, error, config_revision, metadata
    ) VALUES (
      p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
      v_lease_owner, v_now, v_now, v_active_lease_until, 'lease_active', v_control.config_revision,
      v_metadata || pg_catalog.jsonb_build_object(
        'triggerKind', v_trigger_kind,
        'invocationSource', v_invocation_source,
        'activeLeaseOwner', v_control.lease_owner
      )
    ) RETURNING id INTO v_run_id;

    UPDATE public.platform_job_controls AS controls
       SET updated_at = v_now,
           last_started_at = v_now,
           last_finished_at = v_now,
           last_status = 'skipped',
           last_run_id = v_run_id,
           override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
           override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
     WHERE controls.job_name = p_job_name;

    RETURN QUERY SELECT false, v_run_id, 'lease_active', v_active_lease_until, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
    RETURN;
  END IF;

  IF v_control.min_interval_seconds IS NOT NULL AND v_trigger_kind <> 'operator' THEN
    SELECT runs.started_at
      INTO v_last_active_started_at
      FROM public.platform_job_runs AS runs
     WHERE runs.job_name = p_job_name
       AND runs.status IN ('running', 'success', 'failed')
     ORDER BY runs.started_at DESC, runs.id DESC
     LIMIT 1;

    IF v_last_active_started_at IS NOT NULL
       AND (v_last_active_started_at + pg_catalog.make_interval(secs => v_control.min_interval_seconds)) > v_now THEN
      INSERT INTO public.platform_job_runs (
        job_name, status, trigger_source, trigger_kind, invocation_source,
        lease_owner, started_at, finished_at, error, config_revision, metadata
      ) VALUES (
        p_job_name, 'skipped', v_invocation_source, v_trigger_kind, v_invocation_source,
        v_lease_owner, v_now, v_now, 'min_interval_not_elapsed', v_control.config_revision,
        v_metadata || pg_catalog.jsonb_build_object(
          'triggerKind', v_trigger_kind,
          'invocationSource', v_invocation_source,
          'minIntervalSeconds', v_control.min_interval_seconds,
          'lastActiveStartedAt', v_last_active_started_at
        )
      ) RETURNING id INTO v_run_id;

      UPDATE public.platform_job_controls AS controls
         SET updated_at = v_now,
             last_started_at = v_now,
             last_finished_at = v_now,
             last_status = 'skipped',
             last_run_id = v_run_id,
             override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
             override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
       WHERE controls.job_name = p_job_name;

      RETURN QUERY SELECT false, v_run_id, 'min_interval_not_elapsed', NULL::timestamptz, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
      RETURN;
    END IF;
  END IF;

  v_run_id := pg_catalog.gen_random_uuid();
  UPDATE public.platform_job_controls AS controls
     SET updated_at = v_now,
         lease_owner = v_lease_owner,
         lease_token = v_run_id,
         lease_until = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         lease_expires_at = v_now + pg_catalog.make_interval(secs => v_lease_seconds),
         last_started_at = v_now,
         last_status = 'running',
         last_run_id = v_run_id,
         override_runtime_config = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_runtime_config END,
         override_expires_at = CASE WHEN v_ttl_expired THEN NULL ELSE controls.override_expires_at END
   WHERE controls.job_name = p_job_name
   RETURNING controls.* INTO v_control;

  INSERT INTO public.platform_job_runs (
    id, job_name, status, trigger_source, trigger_kind, invocation_source,
    lease_owner, started_at, lease_expires_at, config_revision, metadata
  ) VALUES (
    v_run_id, p_job_name, 'running', v_invocation_source, v_trigger_kind, v_invocation_source,
    v_lease_owner, v_now, v_control.lease_until, v_control.config_revision,
    v_metadata || pg_catalog.jsonb_build_object(
      'triggerKind', v_trigger_kind,
      'invocationSource', v_invocation_source,
      'overridePause', COALESCE(p_override_pause, false),
      'configRevision', v_control.config_revision
    )
  );

  RETURN QUERY SELECT true, v_run_id, 'acquired', v_control.lease_until, v_effective_runtime_config, v_control.config_revision, v_effective_expires_at;
END;
$$;

CREATE TABLE public.platform_job_config_receipts (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  job_name text NOT NULL REFERENCES public.platform_job_controls(job_name),
  idempotency_key text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(idempotency_key)) BETWEEN 8 AND 128
      AND pg_catalog.btrim(idempotency_key) = idempotency_key),
  payload_digest text NOT NULL
    CHECK (pg_catalog.length(payload_digest) = 64
      AND pg_catalog.translate(payload_digest, 'abcdef0123456789', '') = ''),
  expected_revision integer NOT NULL
    CHECK (expected_revision >= 1 AND expected_revision <= 2147483647),
  resulting_revision integer NOT NULL
    CHECK (resulting_revision >= 1 AND resulting_revision <= 2147483647),
  executor_operator_id text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(executor_operator_id)) BETWEEN 1 AND 128
      AND pg_catalog.btrim(executor_operator_id) = executor_operator_id),
  approved_by_ref text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(approved_by_ref)) BETWEEN 1 AND 128
      AND pg_catalog.btrim(approved_by_ref) = approved_by_ref),
  applied_patch jsonb NOT NULL
    CHECK (pg_catalog.jsonb_typeof(applied_patch) = 'object'),
  resulting_state jsonb NOT NULL
    CHECK (pg_catalog.jsonb_typeof(resulting_state) = 'object'),
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  UNIQUE (job_name, idempotency_key)
);

ALTER TABLE public.platform_job_config_receipts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_job_config_receipts FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_job_config_receipts FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_job_config_receipts FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_job_config_receipts FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_job_config_receipts FROM openlup_mcp_reader';
END IF; END; $$;

CREATE FUNCTION public.platform_control_set_job_config(
  p_job_name text,
  p_expected_revision integer,
  p_idempotency_key text,
  p_payload_digest text,
  p_patch jsonb,
  p_executor_operator_id text,
  p_approved_by_ref text,
  p_force_critical boolean DEFAULT false
)
RETURNS TABLE(
  outcome text,
  replayed boolean,
  job_name text,
  idempotency_key text,
  payload_digest text,
  expected_revision integer,
  resulting_revision integer,
  executor_operator_id text,
  approved_by_ref text,
  resulting_state jsonb,
  created_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_job_name text := pg_catalog.btrim(COALESCE(p_job_name, ''));
  v_idempotency_key text := pg_catalog.btrim(COALESCE(p_idempotency_key, ''));
  v_payload_digest text := pg_catalog.btrim(COALESCE(p_payload_digest, ''));
  v_executor text := pg_catalog.btrim(COALESCE(p_executor_operator_id, ''));
  v_approved_by text := pg_catalog.btrim(COALESCE(p_approved_by_ref, ''));
  v_now timestamptz := pg_catalog.now();
  v_control public.platform_job_controls%ROWTYPE;
  v_receipt public.platform_job_config_receipts%ROWTYPE;
  v_unknown_key text;
  v_enabled boolean;
  v_paused_until timestamptz;
  v_min_interval integer;
  v_base_runtime_config jsonb;
  v_override_runtime_config jsonb;
  v_override_expires_at timestamptz;
  v_allowed_triggers text[];
  v_code_locked boolean;
  v_next_revision integer;
  v_effective_runtime_config jsonb;
  v_state jsonb;
BEGIN
  IF v_job_name = '' THEN
    RAISE EXCEPTION 'platform_job_name_required' USING ERRCODE = '22023';
  END IF;
  IF p_expected_revision IS NULL OR p_expected_revision < 1 THEN
    RAISE EXCEPTION 'platform_job_config_expected_revision_invalid' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_idempotency_key) < 8 OR pg_catalog.length(v_idempotency_key) > 128 THEN
    RAISE EXCEPTION 'platform_job_config_idempotency_key_invalid' USING ERRCODE = '22023';
  END IF;
  IF pg_catalog.length(v_payload_digest) <> 64 OR pg_catalog.translate(v_payload_digest, 'abcdef0123456789', '') <> '' THEN
    RAISE EXCEPTION 'platform_job_config_payload_digest_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_patch IS NULL OR pg_catalog.jsonb_typeof(p_patch) <> 'object' THEN
    RAISE EXCEPTION 'platform_job_config_patch_invalid' USING ERRCODE = '22023';
  END IF;
  IF v_executor = '' OR pg_catalog.length(v_executor) > 128 THEN
    RAISE EXCEPTION 'platform_job_config_executor_required' USING ERRCODE = '22023';
  END IF;
  IF v_approved_by = '' OR pg_catalog.length(v_approved_by) > 128 THEN
    RAISE EXCEPTION 'platform_job_config_approver_required' USING ERRCODE = '22023';
  END IF;

  SELECT key_name
    INTO v_unknown_key
    FROM pg_catalog.jsonb_object_keys(p_patch) AS key_name
    WHERE key_name NOT IN (
      'enabled', 'pausedUntil', 'minIntervalSeconds', 'baseRuntimeConfig',
      'overrideRuntimeConfig', 'overrideExpiresAt', 'allowedTriggerKinds', 'codeLocked'
    )
   LIMIT 1;
  IF v_unknown_key IS NOT NULL THEN
    RAISE EXCEPTION 'platform_job_config_patch_unknown_key' USING ERRCODE = '22023';
  END IF;

  -- Serialize same-(job_name, idempotency_key) apply attempts so concurrent duplicates
  -- re-read the committed receipt before CAS can raise a spurious revision conflict.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_job_name || ':' || v_idempotency_key, 0));

  SELECT controls.*
    INTO v_control
    FROM public.platform_job_controls AS controls
   WHERE controls.job_name = v_job_name
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'platform_job_control_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT receipts.*
    INTO v_receipt
    FROM public.platform_job_config_receipts AS receipts
   WHERE receipts.job_name = v_job_name
     AND receipts.idempotency_key = v_idempotency_key;

  IF FOUND THEN
    IF v_receipt.payload_digest <> v_payload_digest THEN
      RAISE EXCEPTION 'platform_job_config_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
    RETURN QUERY SELECT
      'replayed'::text,
      true,
      v_receipt.job_name,
      v_receipt.idempotency_key,
      v_receipt.payload_digest,
      v_receipt.expected_revision,
      v_receipt.resulting_revision,
      v_receipt.executor_operator_id,
      v_receipt.approved_by_ref,
      v_receipt.resulting_state,
      v_receipt.created_at;
    RETURN;
  END IF;

  IF v_control.code_locked THEN
    RAISE EXCEPTION 'platform_job_config_code_locked' USING ERRCODE = '42501';
  END IF;

  IF v_control.config_revision <> p_expected_revision THEN
    RAISE EXCEPTION 'platform_job_config_revision_conflict' USING ERRCODE = '40001';
  END IF;

  IF p_patch ? 'enabled' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'enabled') <> 'boolean' THEN
      RAISE EXCEPTION 'platform_job_config_enabled_invalid' USING ERRCODE = '22023';
    END IF;
    v_enabled := (p_patch->>'enabled')::boolean;
  ELSE
    v_enabled := v_control.enabled;
  END IF;

  IF p_patch ? 'pausedUntil' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'pausedUntil') = 'null' THEN
      v_paused_until := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch->'pausedUntil') <> 'string' THEN
      RAISE EXCEPTION 'platform_job_config_paused_until_invalid' USING ERRCODE = '22023';
    ELSE
      v_paused_until := (p_patch->>'pausedUntil')::timestamptz;
    END IF;
  ELSE
    v_paused_until := v_control.paused_until;
  END IF;

  IF p_patch ? 'minIntervalSeconds' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'minIntervalSeconds') = 'null' THEN
      v_min_interval := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch->'minIntervalSeconds') <> 'number'
          OR NOT ((p_patch->>'minIntervalSeconds') ~ '^[0-9]+$') THEN
      RAISE EXCEPTION 'platform_job_config_min_interval_invalid' USING ERRCODE = '22023';
    ELSE
      v_min_interval := (p_patch->>'minIntervalSeconds')::integer;
      IF v_min_interval < 1 OR v_min_interval > 86400 THEN
        RAISE EXCEPTION 'platform_job_config_min_interval_invalid' USING ERRCODE = '22023';
      END IF;
    END IF;
  ELSE
    v_min_interval := v_control.min_interval_seconds;
  END IF;

  IF p_patch ? 'baseRuntimeConfig' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'baseRuntimeConfig') <> 'object' THEN
      RAISE EXCEPTION 'platform_job_config_base_runtime_config_invalid' USING ERRCODE = '22023';
    END IF;
    v_base_runtime_config := p_patch->'baseRuntimeConfig';
  ELSE
    v_base_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb);
  END IF;

  IF p_patch ? 'overrideRuntimeConfig' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'overrideRuntimeConfig') = 'null' THEN
      v_override_runtime_config := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch->'overrideRuntimeConfig') <> 'object' THEN
      RAISE EXCEPTION 'platform_job_config_override_runtime_config_invalid' USING ERRCODE = '22023';
    ELSE
      v_override_runtime_config := p_patch->'overrideRuntimeConfig';
    END IF;
  ELSE
    v_override_runtime_config := v_control.override_runtime_config;
  END IF;

  IF p_patch ? 'overrideExpiresAt' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'overrideExpiresAt') = 'null' THEN
      v_override_expires_at := NULL;
    ELSIF pg_catalog.jsonb_typeof(p_patch->'overrideExpiresAt') <> 'string' THEN
      RAISE EXCEPTION 'platform_job_config_override_expires_at_invalid' USING ERRCODE = '22023';
    ELSE
      v_override_expires_at := (p_patch->>'overrideExpiresAt')::timestamptz;
    END IF;
  ELSIF p_patch ? 'overrideRuntimeConfig' AND v_override_runtime_config IS NULL THEN
    v_override_expires_at := NULL;
  ELSIF p_patch ? 'overrideRuntimeConfig'
        AND v_control.override_expires_at IS NOT NULL
        AND v_control.override_expires_at <= v_now THEN
    v_override_expires_at := NULL;
  ELSE
    v_override_expires_at := v_control.override_expires_at;
  END IF;

  IF v_override_runtime_config IS NULL AND v_override_expires_at IS NOT NULL THEN
    RAISE EXCEPTION 'platform_job_config_override_expiry_without_override' USING ERRCODE = '22023';
  END IF;

  IF p_patch ? 'allowedTriggerKinds' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'allowedTriggerKinds') <> 'array' THEN
      RAISE EXCEPTION 'platform_job_config_trigger_kinds_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT pg_catalog.array_agg(elem)
      INTO v_allowed_triggers
      FROM pg_catalog.jsonb_array_elements_text(p_patch->'allowedTriggerKinds') AS elem;
    IF v_allowed_triggers IS NULL
       OR pg_catalog.cardinality(v_allowed_triggers) = 0
       OR NOT (v_allowed_triggers <@ ARRAY['worker', 'scheduler', 'operator']::text[]) THEN
      RAISE EXCEPTION 'platform_job_config_trigger_kinds_invalid' USING ERRCODE = '22023';
    END IF;
  ELSE
    v_allowed_triggers := v_control.allowed_trigger_kinds;
  END IF;

  IF p_patch ? 'codeLocked' THEN
    IF pg_catalog.jsonb_typeof(p_patch->'codeLocked') <> 'boolean' THEN
      RAISE EXCEPTION 'platform_job_config_code_locked_invalid' USING ERRCODE = '22023';
    END IF;
    v_code_locked := (p_patch->>'codeLocked')::boolean;
  ELSE
    v_code_locked := v_control.code_locked;
  END IF;

  v_next_revision := v_control.config_revision + 1;

  UPDATE public.platform_job_controls AS controls
     SET enabled = v_enabled,
         paused_until = v_paused_until,
         min_interval_seconds = v_min_interval,
         base_runtime_config = v_base_runtime_config,
         override_runtime_config = v_override_runtime_config,
         override_expires_at = v_override_expires_at,
         allowed_trigger_kinds = v_allowed_triggers,
         code_locked = v_code_locked,
         config_revision = v_next_revision,
         updated_by = v_executor,
         updated_at = v_now
   WHERE controls.job_name = v_job_name
     AND controls.config_revision = p_expected_revision
   RETURNING controls.* INTO v_control;

  IF v_control.override_runtime_config IS NOT NULL
     AND (v_control.override_expires_at IS NULL OR v_control.override_expires_at > v_now) THEN
    v_effective_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb) || v_control.override_runtime_config;
  ELSE
    v_effective_runtime_config := COALESCE(v_control.base_runtime_config, '{}'::jsonb);
  END IF;

  v_state := pg_catalog.jsonb_build_object(
    'jobName', v_control.job_name,
    'enabled', v_control.enabled,
    'pausedUntil', v_control.paused_until,
    'minIntervalSeconds', v_control.min_interval_seconds,
    'baseRuntimeConfig', v_control.base_runtime_config,
    'overrideRuntimeConfig', v_control.override_runtime_config,
    'overrideExpiresAt', v_control.override_expires_at,
    'effectiveRuntimeConfig', v_effective_runtime_config,
    'allowedTriggerKinds', v_control.allowed_trigger_kinds,
    'codeLocked', v_control.code_locked,
    'configRevision', v_control.config_revision,
    'updatedBy', v_control.updated_by,
    'forceCritical', COALESCE(p_force_critical, false)
  );

  INSERT INTO public.platform_job_config_receipts (
    job_name, idempotency_key, payload_digest, expected_revision, resulting_revision,
    executor_operator_id, approved_by_ref, applied_patch, resulting_state
  ) VALUES (
    v_job_name, v_idempotency_key, v_payload_digest, p_expected_revision, v_next_revision,
    v_executor, v_approved_by, p_patch, v_state
  )
  RETURNING public.platform_job_config_receipts.* INTO v_receipt;

  RETURN QUERY SELECT
    'applied'::text,
    false,
    v_receipt.job_name,
    v_receipt.idempotency_key,
    v_receipt.payload_digest,
    v_receipt.expected_revision,
    v_receipt.resulting_revision,
    v_receipt.executor_operator_id,
    v_receipt.approved_by_ref,
    v_receipt.resulting_state,
    v_receipt.created_at;
END;
$$;

CREATE FUNCTION public.platform_control_get_job_receipt(
  p_job_name text,
  p_idempotency_key text
)
RETURNS TABLE(
  job_name text,
  idempotency_key text,
  payload_digest text,
  expected_revision integer,
  resulting_revision integer,
  executor_operator_id text,
  approved_by_ref text,
  applied_patch jsonb,
  resulting_state jsonb,
  created_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT r.job_name, r.idempotency_key, r.payload_digest, r.expected_revision,
         r.resulting_revision, r.executor_operator_id, r.approved_by_ref,
         r.applied_patch, r.resulting_state, r.created_at
    FROM public.platform_job_config_receipts AS r
   WHERE r.job_name = pg_catalog.btrim(COALESCE(p_job_name, ''))
     AND r.idempotency_key = pg_catalog.btrim(COALESCE(p_idempotency_key, ''))
   LIMIT 1;
$$;

CREATE FUNCTION public.platform_control_get_job_config(
  p_job_name text DEFAULT NULL
)
RETURNS TABLE(
  job_name text,
  enabled boolean,
  paused_until timestamptz,
  min_interval_seconds integer,
  base_runtime_config jsonb,
  override_runtime_config jsonb,
  override_expires_at timestamptz,
  effective_runtime_config jsonb,
  allowed_trigger_kinds text[],
  config_revision integer,
  updated_by text,
  code_locked boolean,
  updated_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT c.job_name,
         c.enabled,
         c.paused_until,
         c.min_interval_seconds,
         c.base_runtime_config,
         c.override_runtime_config,
         c.override_expires_at,
         CASE
           WHEN c.override_runtime_config IS NOT NULL
                AND (c.override_expires_at IS NULL OR c.override_expires_at > pg_catalog.now())
             THEN COALESCE(c.base_runtime_config, '{}'::jsonb) || c.override_runtime_config
           ELSE COALESCE(c.base_runtime_config, '{}'::jsonb)
         END AS effective_runtime_config,
         c.allowed_trigger_kinds,
         c.config_revision,
         c.updated_by,
         c.code_locked,
         c.updated_at
    FROM public.platform_job_controls AS c
   WHERE NULLIF(pg_catalog.btrim(COALESCE(p_job_name, '')), '') IS NULL
      OR c.job_name = pg_catalog.btrim(p_job_name)
   ORDER BY c.job_name ASC;
$$;

REVOKE ALL ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_control_get_job_receipt(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.platform_control_get_job_config(text) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_receipt(text, text) FROM anon';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_config(text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) FROM authenticated';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) FROM authenticated';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) FROM authenticated';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) FROM authenticated';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_receipt(text, text) FROM authenticated';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_config(text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'openlup_mcp_reader') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) FROM openlup_mcp_reader';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) FROM openlup_mcp_reader';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) FROM openlup_mcp_reader';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) FROM openlup_mcp_reader';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_receipt(text, text) FROM openlup_mcp_reader';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_config(text) FROM openlup_mcp_reader';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) FROM service_role';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) FROM service_role';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) FROM service_role';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) FROM service_role';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_receipt(text, text) FROM service_role';
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_control_get_job_config(text) FROM service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_claim_job_run(text, text, integer, jsonb) TO service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_claim_job_run_v3(text, text, text, integer, jsonb) TO service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean) TO service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean) TO service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_control_get_job_receipt(text, text) TO service_role';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_control_get_job_config(text) TO service_role';
END IF; END; $$;
