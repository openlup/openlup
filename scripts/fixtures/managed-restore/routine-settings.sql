SET ROLE postgres;
-- A definer routine whose pinned path ends with pg_temp.
CREATE FUNCTION public.fixture_temp_path() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS 'SELECT 1';
-- An UPDATE assignment to a column named role.
CREATE TABLE public.fixture_members (k integer PRIMARY KEY, role text NOT NULL);
CREATE FUNCTION public.fixture_set_member_role(key integer, value text) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  UPDATE public.fixture_members SET role = value WHERE k = key;
END $$;
RESET ROLE;
-- Routine-level settings from the closed list. A non-superuser may set the
-- trigram name only once the module is loaded in its session.
CREATE FUNCTION public.fixture_bounded() RETURNS integer LANGUAGE sql SET search_path = pg_catalog SET lock_timeout = '5s'
  SET statement_timeout = 30000 SET TimeZone = 'UTC' SET pg_trgm.similarity_threshold = 0.2 SET client_encoding = 'UTF8' AS 'SELECT 1';
ALTER FUNCTION public.fixture_bounded() OWNER TO postgres;
-- undo
DROP FUNCTION public.fixture_bounded();
DROP FUNCTION public.fixture_set_member_role(integer, text);
DROP TABLE public.fixture_members;
DROP FUNCTION public.fixture_temp_path();
