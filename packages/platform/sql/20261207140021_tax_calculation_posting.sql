-- A restarted server has a sealed quote but no in-memory provider calculation.
-- The established verification and erasure checks must pass before reading its posting references.
CREATE FUNCTION public.tax_calculation_read_posting_v1(p_calculation_id uuid, p_quote_digest text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  body jsonb;
  evidence jsonb;
BEGIN
  IF p_quote_digest IS NULL OR p_quote_digest COLLATE "C" !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  IF public.tax_calculation_read_adapter_money_v1(p_calculation_id)->>'status' IS DISTINCT FROM 'final' THEN
    RETURN NULL;
  END IF;
  SELECT public.tax_calculation_terminal_v1(t) INTO body
    FROM public.tax_calculations t WHERE t.calculation_id = p_calculation_id;
  IF body#>>'{outcome,quote,quoteDigest}' IS DISTINCT FROM p_quote_digest THEN RETURN NULL; END IF;
  evidence := body#>'{evidence,adapterEvidence}';
  RETURN jsonb_build_object(
    'scope', evidence->'scope', 'calculationRef', evidence->'calculationRef',
    'evidenceDigest', body#>'{evidence,adapterDigest}', 'taxDate', evidence->'taxDate',
    'calculatedAt', evidence->'calculatedAt', 'expiresAt', evidence->'expiresAt',
    'providerLines', coalesce(evidence->'providerLines','[]'::jsonb),
    'reportable', EXISTS (
      SELECT 1 FROM jsonb_array_elements(evidence#>'{coverage,vector}') item
      WHERE item->>'decision' IN ('in_scope_taxed','in_scope_exempt')
    ) AND evidence#>'{positions,fees}' = '[]'::jsonb AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(evidence#>'{coverage,vector}') item
      WHERE item#>>'{cell,target,kind}' = 'fee' AND item->>'decision' <> 'out_of_scope'
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.tax_calculation_read_posting_v1(uuid, text) FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_posting_v1(uuid, text) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_posting_v1(uuid, text) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_calculation_read_posting_v1(uuid, text) FROM service_role';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.tax_calculation_read_posting_v1(uuid, text) TO service_role';
END IF; END; $$;
