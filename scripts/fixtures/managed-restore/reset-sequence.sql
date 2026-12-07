SELECT pg_catalog.setval('public.called', 3, false);
-- next
SELECT pg_catalog.setval('public.called', 22, true);
-- undo
SELECT pg_catalog.setval('public.called', 3, true);
