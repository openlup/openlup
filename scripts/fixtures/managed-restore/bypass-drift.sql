ALTER TABLE public.fixture_access NO FORCE ROW LEVEL SECURITY;
-- undo
ALTER TABLE public.fixture_access FORCE ROW LEVEL SECURITY;
