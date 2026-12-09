ALTER SCHEMA auth OWNER TO supabase_admin;
GRANT USAGE ON SCHEMA auth TO fixture_reader;
-- next
CREATE FUNCTION auth.adopter_fn() RETURNS integer LANGUAGE sql SET search_path TO pg_catalog RETURN 1;
ALTER FUNCTION auth.adopter_fn() OWNER TO postgres;
-- undo
DROP FUNCTION IF EXISTS auth.adopter_fn();
REVOKE USAGE ON SCHEMA auth FROM fixture_reader;
ALTER SCHEMA auth OWNER TO supabase_auth_admin;
UPDATE pg_catalog.pg_namespace SET nspacl = NULL WHERE nspname = 'auth';
