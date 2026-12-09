SET ROLE postgres;
CREATE FUNCTION public.upsert_value(key integer, value integer) RETURNS void LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.upsert_target (k, v) VALUES (key, value) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v;
  INSERT INTO public.upsert_target (k, v) VALUES (key, value) ON CONFLICT ON CONSTRAINT upsert_target_pkey DO NOTHING;
END $$;
RESET ROLE;
-- undo
DROP FUNCTION public.upsert_value(integer, integer);
