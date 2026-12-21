-- Service read after host authorization. Pages the at-risk renewal scan by
-- (next_cycle_at, id) and removes subscriptions with an open dunning case
-- before the limit, so occupied rows cannot hide later candidates. The
-- candidate rules repeat public.dunning_lifecycle_scan_at_risk(integer,integer,integer)
-- in 20261114110000_payment_method_refs.sql, which keeps its limit-before-filter
-- order for existing callers. Keep both candidate lists in step.
CREATE FUNCTION public.dunning_lifecycle_scan_at_risk_page_service(
  p_min_days integer,
  p_max_days integer,
  p_limit integer,
  p_after_next_cycle_at timestamptz,
  p_after_subscription_id uuid
)
RETURNS TABLE (
  subscription_id uuid,
  client_id uuid,
  next_cycle_at timestamptz,
  health_state text
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
SELECT s.id AS subscription_id,s.client_id,s.next_cycle_at,m.health_state FROM public.subscriptions s
JOIN LATERAL pg_catalog.jsonb_to_record(CASE WHEN public.subscription_method_uses_recorded_refs(s.id) THEN public.subscription_method_health_read(s.id) ELSE (SELECT pg_catalog.to_jsonb(legacy) FROM public.subscription_method_states legacy WHERE legacy.subscription_id=s.id) END) m(health_state text,narrow_activation_gap boolean) ON true
WHERE s.status='active' AND NOT m.narrow_activation_gap AND m.health_state IN ('mandate_not_chargeable_unattended','method_missing')
  AND s.next_cycle_at>=pg_catalog.now()+pg_catalog.make_interval(hours=>24*coalesce(p_min_days,0)) AND s.next_cycle_at<=pg_catalog.now()+pg_catalog.make_interval(hours=>24*coalesce(p_max_days,0))
  AND NOT EXISTS(SELECT 1 FROM public.subscription_dunning_cases d WHERE d.subscription_id=s.id AND d.status='open')
  AND (p_after_next_cycle_at IS NULL OR (s.next_cycle_at,s.id)>(p_after_next_cycle_at,p_after_subscription_id))
ORDER BY s.next_cycle_at,s.id LIMIT least(greatest(coalesce(p_limit,1),1),100);
$$;

REVOKE ALL ON FUNCTION public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.dunning_lifecycle_scan_at_risk_page_service(integer,integer,integer,timestamptz,uuid) TO service_role';
END IF; END; $$;
