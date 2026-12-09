SET ROLE postgres;
CREATE FUNCTION public.jwt_exp_reader() RETURNS text LANGUAGE plpgsql SET search_path = ''
  AS $$ BEGIN RETURN pg_catalog.current_setting('app.settings.jwt_exp', true); END $$;
RESET ROLE;
-- next
SET ROLE postgres;
CREATE FUNCTION public.jwt_exp_sql() RETURNS text LANGUAGE sql RETURN pg_catalog.current_setting('app.settings.jwt_exp', true);
RESET ROLE;
-- next
SET ROLE postgres;
CREATE POLICY jwt_exp_reader ON public.fixture_access TO fixture_reader
  USING (pg_catalog.current_setting('app.settings.jwt_exp', true) IS NOT NULL);
RESET ROLE;
-- undo
DROP FUNCTION IF EXISTS public.jwt_exp_reader();
DROP FUNCTION IF EXISTS public.jwt_exp_sql();
DROP POLICY IF EXISTS jwt_exp_reader ON public.fixture_access;
