SET ROLE postgres;
-- A definer routine whose pinned path ends with pg_temp.
CREATE FUNCTION public.fixture_temp_path() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS 'SELECT 1';
RESET ROLE;
-- undo
DROP FUNCTION public.fixture_temp_path();
