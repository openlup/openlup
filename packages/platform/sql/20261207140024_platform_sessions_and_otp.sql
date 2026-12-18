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
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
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
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_sessions FROM authenticator';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.platform_sessions FROM service_role';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.platform_sessions TO service_role';
END IF; END; $$;

ALTER TABLE public.operator_identity_challenges
  ADD COLUMN IF NOT EXISTS otp_code_hash text NULL,
  ADD COLUMN IF NOT EXISTS otp_salt text NULL,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5;

ALTER TABLE public.operator_identity_challenges
  ADD CONSTRAINT operator_identity_challenges_otp_code_hash_check
    CHECK (otp_code_hash IS NULL OR otp_code_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT operator_identity_challenges_attempts_check
    CHECK (attempts >= 0),
  ADD CONSTRAINT operator_identity_challenges_max_attempts_check
    CHECK (max_attempts BETWEEN 1 AND 20);

ALTER TABLE public.customer_identity_challenges
  ADD COLUMN IF NOT EXISTS otp_code_hash text NULL,
  ADD COLUMN IF NOT EXISTS otp_salt text NULL,
  ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS max_attempts integer NOT NULL DEFAULT 5;

ALTER TABLE public.customer_identity_challenges
  ADD CONSTRAINT customer_identity_challenges_otp_code_hash_check
    CHECK (otp_code_hash IS NULL OR otp_code_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT customer_identity_challenges_attempts_check
    CHECK (attempts >= 0),
  ADD CONSTRAINT customer_identity_challenges_max_attempts_check
    CHECK (max_attempts BETWEEN 1 AND 20);
