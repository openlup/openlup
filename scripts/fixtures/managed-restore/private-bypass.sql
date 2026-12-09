ALTER TABLE public.fixture_access NO FORCE ROW LEVEL SECURITY;
ALTER TABLE private.leaf NO FORCE ROW LEVEL SECURITY;
CREATE POLICY openlup_bypass_service_role ON public.fixture_access AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
CREATE POLICY openlup_bypass_service_role ON private.leaf AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
-- next
DROP POLICY openlup_bypass_service_role ON private.leaf;
-- next
CREATE POLICY openlup_bypass_service_role ON private.leaf AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);
ALTER TABLE auth.provider_rls OWNER TO fixture_reader;
-- next
ALTER TABLE auth.provider_rls OWNER TO supabase_auth_admin;
SET SESSION AUTHORIZATION postgres;
GRANT service_role TO fixture_reader WITH INHERIT TRUE, SET FALSE GRANTED BY postgres;
RESET SESSION AUTHORIZATION;
-- next
REVOKE service_role FROM fixture_reader GRANTED BY postgres;
ALTER ROLE postgres BYPASSRLS;
CREATE POLICY openlup_bypass_postgres ON private.leaf AS PERMISSIVE FOR ALL TO postgres USING (true) WITH CHECK (true);
SET SESSION AUTHORIZATION postgres;
GRANT service_role TO postgres WITH INHERIT TRUE, SET FALSE GRANTED BY postgres;
RESET SESSION AUTHORIZATION;
-- undo
REVOKE service_role FROM postgres GRANTED BY postgres;
REVOKE service_role FROM fixture_reader GRANTED BY postgres;
ALTER ROLE postgres NOBYPASSRLS;
DROP POLICY IF EXISTS openlup_bypass_postgres ON private.leaf;
DROP POLICY IF EXISTS openlup_bypass_service_role ON private.leaf;
DROP POLICY IF EXISTS openlup_bypass_service_role ON public.fixture_access;
ALTER TABLE auth.provider_rls OWNER TO supabase_auth_admin;
ALTER TABLE public.fixture_access FORCE ROW LEVEL SECURITY;
ALTER TABLE private.leaf FORCE ROW LEVEL SECURITY;
