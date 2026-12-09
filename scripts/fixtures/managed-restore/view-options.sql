CREATE VIEW public.fixture_invoker WITH (security_invoker = true, security_barrier = true) AS SELECT id FROM public.fixture_access WITH LOCAL CHECK OPTION;
ALTER VIEW public.fixture_invoker OWNER TO postgres;
-- undo
DROP VIEW public.fixture_invoker;
