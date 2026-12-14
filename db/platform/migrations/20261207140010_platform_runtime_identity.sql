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
    AND pg_catalog.btrim(identity_key) = identity_key)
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
