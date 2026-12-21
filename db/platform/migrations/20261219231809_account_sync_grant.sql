-- Match the account reader's grant version without exposing audit rows to the worker.
CREATE FUNCTION public.customer_account_sync_grant_current_service(p_work_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.customer_account_consent_events a
    JOIN public.communication_native_sync_state s ON s.work_id = a.work_id
      AND s.contact_id = a.recipient_fingerprint AND s.purpose = a.purpose
    JOIN public.communication_recipient_consents c ON c.recipient_fingerprint = a.recipient_fingerprint
      AND c.purpose = a.purpose AND c.state = a.effective_state
      AND c.captured_at = a.consent_captured_at AND c.updated_at = a.consent_updated_at
    WHERE a.work_id = p_work_id AND a.effective_state = 'granted' AND s.event_kind = 'subscribe'
  );
$$;

REVOKE ALL ON FUNCTION public.customer_account_sync_grant_current_service(uuid) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_account_sync_grant_current_service(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.customer_account_sync_grant_current_service(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.customer_account_sync_grant_current_service(uuid) TO service_role';
END IF; END; $$;
