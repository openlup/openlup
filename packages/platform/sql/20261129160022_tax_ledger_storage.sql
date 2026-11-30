CREATE TABLE public.tax_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL UNIQUE REFERENCES public.commerce_orders(id),
  calculation_id uuid NOT NULL REFERENCES public.tax_calculations(calculation_id),
  settlement_transition_id uuid NOT NULL REFERENCES public.commerce_settlement_transitions(id),
  capture_evidence_ref text NOT NULL,
  installation_ref text NOT NULL,
  scope jsonb,
  disposition text NOT NULL CHECK (disposition IN ('required', 'skip', 'no_provider_posting')),
  state text NOT NULL CHECK (state IN ('pending', 'closed_local')),
  currency text NOT NULL,
  paid_minor integer NOT NULL CHECK (paid_minor BETWEEN 1 AND 2147483647),
  captured_at timestamptz NOT NULL,
  tax_date timestamptz NOT NULL,
  fiscal_valid_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'pending') = (disposition = 'required')),
  CHECK ((scope IS NULL) = (disposition = 'no_provider_posting'))
);

CREATE TABLE public.tax_reporting_cases (
  case_key text PRIMARY KEY,
  order_id uuid REFERENCES public.commerce_orders(id),
  settlement_transition_id uuid REFERENCES public.commerce_settlement_transitions(id),
  calculation_id uuid REFERENCES public.tax_calculations(calculation_id),
  reason text NOT NULL CHECK (reason IN ('binding_conflict', 'coverage_inconsistent', 'capture_time_unproven',
    'expired_at_capture', 'evidence_erased', 'admission_failed')),
  state text NOT NULL CHECK (state IN ('open', 'resolved')),
  resolution text CHECK (resolution IN ('admitted', 'coverage_reconciled')),
  attempts integer NOT NULL CHECK (attempts BETWEEN 0 AND 2147483647),
  revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9223372036854775807),
  next_check_at timestamptz,
  opened_at timestamptz NOT NULL,
  resolved_at timestamptz,
  resolving_calculation_id uuid REFERENCES public.tax_calculations(calculation_id),
  CHECK ((order_id IS NULL) = (settlement_transition_id IS NULL)),
  CHECK ((order_id IS NULL) = (reason = 'coverage_inconsistent')),
  CHECK (order_id IS NOT NULL OR calculation_id IS NOT NULL),
  CHECK (order_id IS NOT NULL OR next_check_at IS NULL),
  CHECK ((state = 'resolved') = (resolution IS NOT NULL)),
  CHECK ((state = 'resolved') = (resolved_at IS NOT NULL)),
  CHECK (state = 'open' OR next_check_at IS NULL),
  CHECK (resolution IS NULL OR (resolution = 'coverage_reconciled') = (order_id IS NULL)),
  CHECK ((resolving_calculation_id IS NOT NULL) = coalesce(resolution = 'coverage_reconciled', false))
);

CREATE TABLE public.tax_ledger_activation (
  activated_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX tax_ledger_activation_singleton ON public.tax_ledger_activation ((true));

CREATE FUNCTION public.tax_ledger_storage_guard_v1() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  token_pattern constant text := '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,127}$';
  scope_tokens constant text[] := ARRAY['adapter', 'adapterVersion', 'accountRef'];
  coordinate text;
  instants timestamptz[];
  instant timestamptz;
  expected_key text;
BEGIN
  IF TG_TABLE_NAME = 'tax_transactions' THEN
    IF NEW.installation_ref COLLATE "C" !~ token_pattern
      OR NEW.capture_evidence_ref COLLATE "C" !~ token_pattern
      OR NEW.currency COLLATE "C" !~ '^[A-Z]{3}$' THEN
      RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
    END IF;
    IF NEW.scope IS NOT NULL THEN
      IF jsonb_typeof(NEW.scope) IS DISTINCT FROM 'object' THEN
        RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
      END IF;
      IF NEW.scope - (scope_tokens || ARRAY['mode']) <> '{}'::jsonb
        OR NOT coalesce(NEW.scope->>'mode' IN ('test', 'live'), false) THEN
        RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
      END IF;
      FOREACH coordinate IN ARRAY scope_tokens LOOP
        IF jsonb_typeof(NEW.scope->coordinate) IS DISTINCT FROM 'string'
          OR NEW.scope->>coordinate COLLATE "C" !~ token_pattern THEN
          RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
        END IF;
      END LOOP;
    END IF;
    instants := ARRAY[NEW.captured_at, NEW.tax_date, NEW.fiscal_valid_until];
  ELSE
    expected_key := CASE WHEN NEW.order_id IS NULL THEN 'tax-coverage.v1.' || NEW.calculation_id::text
      ELSE 'tax-admission.v1.' || NEW.order_id::text END;
    IF NEW.case_key IS DISTINCT FROM expected_key THEN
      RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
    END IF;
    instants := ARRAY[NEW.opened_at, NEW.resolved_at, NEW.next_check_at];
  END IF;
  FOREACH instant IN ARRAY instants LOOP
    IF instant < timestamptz '0001-01-01 00:00:00Z' OR instant >= timestamptz '10000-01-01 00:00:00Z'
      OR instant <> date_trunc('milliseconds', instant) THEN
      RAISE EXCEPTION 'tax_ledger_invalid' USING ERRCODE = '22023', DETAIL = '/input';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;

CREATE TRIGGER tax_transactions_storage_guard BEFORE INSERT OR UPDATE ON public.tax_transactions
FOR EACH ROW EXECUTE FUNCTION public.tax_ledger_storage_guard_v1();
CREATE TRIGGER tax_reporting_cases_storage_guard BEFORE INSERT OR UPDATE ON public.tax_reporting_cases
FOR EACH ROW EXECUTE FUNCTION public.tax_ledger_storage_guard_v1();

CREATE FUNCTION public.tax_ledger_activation_v1() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM public.tax_ledger_activation);
$$;

ALTER TABLE public.tax_transactions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tax_reporting_cases ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tax_ledger_activation ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.tax_transactions FROM PUBLIC;
REVOKE ALL ON TABLE public.tax_reporting_cases FROM PUBLIC;
REVOKE ALL ON TABLE public.tax_ledger_activation FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tax_ledger_storage_guard_v1(), public.tax_ledger_activation_v1() FROM PUBLIC;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.tax_reporting_cases, public.tax_ledger_activation FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.tax_reporting_cases, public.tax_ledger_activation FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.tax_transactions, public.tax_reporting_cases, public.tax_ledger_activation FROM service_role;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_ledger_storage_guard_v1(), public.tax_ledger_activation_v1() FROM anon;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_ledger_storage_guard_v1(), public.tax_ledger_activation_v1() FROM authenticated;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.tax_ledger_storage_guard_v1(), public.tax_ledger_activation_v1() FROM service_role;';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.tax_ledger_activation_v1() TO service_role;';
END IF; END; $$;
