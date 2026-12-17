-- A host policy can select definitions across regions. Protect even an empty
-- selection against direct writes until the draft transaction ends. Never
-- wait for a writer that might itself be waiting for our definition rows.
CREATE FUNCTION public.commerce_lock_promotion_scope() RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  LOCK TABLE public.commerce_promotion_definitions IN SHARE MODE NOWAIT;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_lock_promotion_scope() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_lock_promotion_scope() FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_lock_promotion_scope() FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_lock_promotion_scope() FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_lock_promotion_scope() TO service_role';
END IF; END; $$;
