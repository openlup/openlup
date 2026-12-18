-- Additive Round 2 Phase 0 forward: operator & customer-visible order notes rail.
--
-- Keeps commerce_order_operations_operation_type_check and control_plane_v1
-- untouched by placing free-text OMS order notes on a dedicated table with
-- explicit visibility, idempotent replay support, and DSAR redaction timestamp.

CREATE TABLE public.commerce_order_notes (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES public.commerce_orders(id) ON DELETE CASCADE,
  author_actor_id uuid NULL REFERENCES public.commerce_operators(id) ON DELETE SET NULL,
  author_kind text NOT NULL DEFAULT 'operator'
    CHECK (author_kind IN ('operator', 'system')),
  visibility text NOT NULL DEFAULT 'internal'
    CHECK (visibility IN ('internal', 'customer')),
  body text NOT NULL
    CHECK (pg_catalog.btrim(body) <> '' AND pg_catalog.char_length(body) <= 2000),
  idempotency_key text NULL UNIQUE,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  redacted_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.now()
);

CREATE INDEX idx_commerce_order_notes_order
  ON public.commerce_order_notes (order_id, created_at DESC);

ALTER TABLE public.commerce_order_notes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.commerce_order_notes FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.commerce_order_notes FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.commerce_order_notes FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.commerce_order_notes FROM authenticator';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.commerce_order_notes FROM service_role';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.commerce_order_notes TO service_role';
END IF; END; $$;
