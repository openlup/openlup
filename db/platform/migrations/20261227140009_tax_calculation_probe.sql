-- A comparison can use an expired calculation. Returning its facts never authorizes a sale.
-- Match the tax store's bounded adapter-money verification. Recompiling the
-- validator for every locked decision can consume the whole dispatch lease.
-- Restore the caller's transaction setting immediately after the sealed read.
CREATE FUNCTION public.tax_calculation_read_probe_v1(p_calculation_id uuid, p_evidence_digest text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  previous_jit text := current_setting('jit');
  verified jsonb;
  request jsonb;
  body jsonb;
BEGIN
  IF p_calculation_id IS NULL OR p_evidence_digest IS NULL
    OR p_evidence_digest COLLATE "C" !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  -- Takes the privacy lock before the second read and verifies the stored money seal.
  PERFORM set_config('jit','off',true);
  verified := public.tax_calculation_read_adapter_money_v1(p_calculation_id);
  PERFORM set_config('jit',previous_jit,true);
  IF verified->>'status' IS DISTINCT FROM 'final' THEN RETURN NULL; END IF;
  SELECT t.pin->'request', public.tax_calculation_terminal_v1(t) INTO request, body
    FROM public.tax_calculations t WHERE t.calculation_id = p_calculation_id
      AND t.pin ? 'composition' AND t.adapter_result_digest=verified->>'sealDigest';
  IF body#>>'{evidence,adapterDigest}' IS DISTINCT FROM p_evidence_digest
    OR body#>>'{outcome,kind}' IS DISTINCT FROM 'final'
    OR request#>'{input,destination,address}' IS NOT NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('request', request, 'result', jsonb_build_object(
    'kind', 'final', 'money', (verified->>'adapterMoneyText')::jsonb,
    'evidence', body#>'{evidence,adapterEvidence}', 'evidenceDigest', p_evidence_digest));
END;
$$;

REVOKE ALL ON FUNCTION public.tax_calculation_read_probe_v1(uuid, text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_probe_v1(uuid, text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_probe_v1(uuid, text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_probe_v1(uuid, text) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.tax_calculation_read_probe_v1(uuid, text) TO service_role';
END IF; END; $$;
