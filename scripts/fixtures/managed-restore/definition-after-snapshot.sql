ALTER POLICY allow_reader ON public.fixture_access USING (id = 2);
-- undo
ALTER POLICY allow_reader ON public.fixture_access USING (id = 1);
