REVOKE GRANT OPTION FOR SELECT (value) ON public.fixture_access FROM fixture_reader;
-- undo
GRANT SELECT (value) ON public.fixture_access TO fixture_reader WITH GRANT OPTION;
