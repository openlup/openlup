INSERT INTO public.fixture_access VALUES (1, 'fence drift');
-- next
UPDATE public.fixture_access SET value='same count drift' WHERE id=1;
-- next
SELECT pg_catalog.setval('public.called', 19, true);
-- undo
DELETE FROM public.fixture_access WHERE value='fence drift';
UPDATE public.fixture_access SET value='original fixture' WHERE id=1;
SELECT pg_catalog.setval('public.called', 3, true);
