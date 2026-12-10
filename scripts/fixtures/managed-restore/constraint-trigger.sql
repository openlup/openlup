CREATE FUNCTION public.fixture_deferred_check() RETURNS trigger LANGUAGE plpgsql SET search_path TO pg_catalog AS $$ BEGIN RETURN NULL; END $$;
ALTER FUNCTION public.fixture_deferred_check() OWNER TO postgres;
CREATE CONSTRAINT TRIGGER fixture_deferred AFTER INSERT OR UPDATE ON public.fixture_access DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.fixture_deferred_check();
-- undo
DROP TRIGGER fixture_deferred ON public.fixture_access;
DROP FUNCTION public.fixture_deferred_check();
