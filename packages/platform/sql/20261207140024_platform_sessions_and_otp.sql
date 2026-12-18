-- Additive Wave 0 forward: persistent platform sessions and salted HMAC-SHA256 6-digit OTP hardening.
--
-- Keeps existing 43-character token challenges and uniqueness constraints intact while
-- adding salted HMAC-SHA256 verification columns and attempt counters for both
-- customer and operator one-time codes, plus revocable server-backed sessions.

CREATE TABLE public.platform_sessions (
  session_id text PRIMARY KEY,
  actor_kind text NOT NULL
    CHECK (actor_kind IN ('customer', 'operator')),
  principal_id text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(principal_id)) BETWEEN 1 AND 256),
  role text NULL,
  auth_method text NOT NULL
    CHECK (pg_catalog.length(pg_catalog.btrim(auth_method)) BETWEEN 1 AND 64),
  csrf_token text NOT NULL
    CHECK (pg_catalog.length(csrf_token) BETWEEN 16 AND 256),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX platform_sessions_principal_active_idx
  ON public.platform_sessions (principal_id, revoked_at);

CREATE INDEX platform_sessions_expires_at_idx
  ON public.platform_sessions (expires_at);

ALTER TABLE public.platform_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.platform_sessions FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_sessions FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_sessions FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_sessions FROM service_role';
END IF; END; $$;

ALTER TABLE public.operator_identity_challenges
  ADD COLUMN IF NOT EXISTS otp_code_hash text NULL,
  ADD COLUMN IF NOT EXISTS otp_salt text NULL,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5;

ALTER TABLE public.operator_identity_challenges
  ADD CONSTRAINT operator_identity_challenges_otp_code_hash_check
    CHECK (otp_code_hash IS NULL OR (pg_catalog.length(otp_code_hash) BETWEEN 64 AND 64 AND pg_catalog.translate(otp_code_hash, '0123456789abcdef', '') IN (''))),
  ADD CONSTRAINT operator_identity_challenges_attempts_check
    CHECK (attempts BETWEEN 0 AND 2147483647),
  ADD CONSTRAINT operator_identity_challenges_max_attempts_check
    CHECK (max_attempts BETWEEN 1 AND 20);

ALTER TABLE public.customer_identity_challenges
  ADD COLUMN IF NOT EXISTS otp_code_hash text NULL,
  ADD COLUMN IF NOT EXISTS otp_salt text NULL,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5;

ALTER TABLE public.customer_identity_challenges
  ADD CONSTRAINT customer_identity_challenges_otp_code_hash_check
    CHECK (otp_code_hash IS NULL OR (pg_catalog.length(otp_code_hash) BETWEEN 64 AND 64 AND pg_catalog.translate(otp_code_hash, '0123456789abcdef', '') IN (''))),
  ADD CONSTRAINT customer_identity_challenges_attempts_check
    CHECK (attempts BETWEEN 0 AND 2147483647),
  ADD CONSTRAINT customer_identity_challenges_max_attempts_check
    CHECK (max_attempts BETWEEN 1 AND 20);

CREATE FUNCTION public.platform_session_issue(
  p_session_id text,
  p_actor_kind text,
  p_principal_id text,
  p_role text,
  p_auth_method text,
  p_csrf_token text,
  p_expires_at timestamptz,
  p_created_at timestamptz
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  INSERT INTO public.platform_sessions (
    session_id,
    actor_kind,
    principal_id,
    role,
    auth_method,
    csrf_token,
    expires_at,
    created_at
  )
  VALUES (
    p_session_id,
    p_actor_kind,
    p_principal_id,
    p_role,
    p_auth_method,
    p_csrf_token,
    p_expires_at,
    p_created_at
  );
$$;

CREATE FUNCTION public.platform_session_read(
  p_session_id text,
  p_now timestamptz
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT pg_catalog.jsonb_build_object(
    'session_id', s.session_id,
    'actor_kind', s.actor_kind,
    'principal_id', s.principal_id,
    'role', s.role,
    'auth_method', s.auth_method,
    'expires_at', s.expires_at
  )
  FROM public.platform_sessions s
  WHERE s.session_id = p_session_id
    AND s.revoked_at IS NULL
    AND s.expires_at > p_now
  LIMIT 1;
$$;

CREATE FUNCTION public.platform_session_revoke(
  p_session_id text,
  p_now timestamptz
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE public.platform_sessions
     SET revoked_at = COALESCE(revoked_at, p_now)
   WHERE session_id = p_session_id;
$$;

CREATE FUNCTION public.platform_session_revoke_by_principal(
  p_principal_id text,
  p_now timestamptz
) RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  UPDATE public.platform_sessions
     SET revoked_at = COALESCE(revoked_at, p_now)
   WHERE principal_id = p_principal_id
     AND revoked_at IS NULL;
$$;

CREATE FUNCTION public.customer_payment_method_refs_list(
  p_client_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', sub.id,
        'method_kind', sub.method_kind,
        'expires_at', sub.expires_at,
        'metadata', sub.metadata
      )
      ORDER BY sub.updated_at DESC, sub.id DESC
    ),
    '[]'::jsonb
  )
  FROM (
    SELECT r.id, r.method_kind, r.expires_at, r.metadata, r.updated_at
      FROM public.payment_method_refs r
     WHERE r.client_id = p_client_id
       AND r.active = true
       AND r.status = 'active'
     ORDER BY r.updated_at DESC, r.id DESC
     LIMIT 20
  ) sub;
$$;

REVOKE ALL ON FUNCTION public.platform_session_issue(text,text,text,text,text,text,timestamptz,timestamptz), public.platform_session_read(text,timestamptz), public.platform_session_revoke(text,timestamptz), public.platform_session_revoke_by_principal(text,timestamptz), public.customer_payment_method_refs_list(uuid) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_session_issue(text,text,text,text,text,text,timestamptz,timestamptz), public.platform_session_read(text,timestamptz), public.platform_session_revoke(text,timestamptz), public.platform_session_revoke_by_principal(text,timestamptz), public.customer_payment_method_refs_list(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.platform_session_issue(text,text,text,text,text,text,timestamptz,timestamptz), public.platform_session_read(text,timestamptz), public.platform_session_revoke(text,timestamptz), public.platform_session_revoke_by_principal(text,timestamptz), public.customer_payment_method_refs_list(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.platform_session_issue(text,text,text,text,text,text,timestamptz,timestamptz), public.platform_session_read(text,timestamptz), public.platform_session_revoke(text,timestamptz), public.platform_session_revoke_by_principal(text,timestamptz), public.customer_payment_method_refs_list(uuid), public.subscription_delivery_alignment_confirm_replacement(uuid,text) TO service_role';
END IF; END; $$;
