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
    CHECK (pg_catalog.char_length(pg_catalog.btrim(body)) BETWEEN 1 AND 2000),
  idempotency_key text NULL UNIQUE,
  metadata jsonb NOT NULL DEFAULT '{}',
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
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'REVOKE ALL ON TABLE public.commerce_order_notes FROM service_role';
END IF; END; $$;

CREATE FUNCTION public.commerce_order_note_add(
  p_order_id uuid,
  p_author_actor_id uuid,
  p_visibility text,
  p_body text,
  p_idempotency_key text,
  p_metadata jsonb
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_id uuid;
  v_order_id uuid;
  v_author_actor_id uuid;
  v_visibility text;
  v_body text;
  v_redacted_at timestamptz;
  v_metadata jsonb;
  v_created_at timestamptz;
  v_replayed boolean;
BEGIN
  INSERT INTO public.commerce_order_notes (
    order_id,
    author_actor_id,
    author_kind,
    visibility,
    body,
    idempotency_key,
    metadata
  )
  VALUES (
    p_order_id,
    p_author_actor_id,
    'operator',
    p_visibility,
    p_body,
    p_idempotency_key,
    COALESCE(p_metadata, '{}'::jsonb)
  )
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id, order_id, author_actor_id, visibility, body, redacted_at, metadata, created_at
  INTO v_id, v_order_id, v_author_actor_id, v_visibility, v_body, v_redacted_at, v_metadata, v_created_at;

  IF NOT FOUND THEN
    v_replayed := true;
    SELECT id, order_id, author_actor_id, visibility, body, redacted_at, metadata, created_at
      INTO v_id, v_order_id, v_author_actor_id, v_visibility, v_body, v_redacted_at, v_metadata, v_created_at
      FROM public.commerce_order_notes
     WHERE idempotency_key = p_idempotency_key;
    IF v_order_id IS DISTINCT FROM p_order_id THEN
      RAISE EXCEPTION 'commerce_order_note_idempotency_conflict' USING ERRCODE = '23505';
    END IF;
  ELSE
    v_replayed := false;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'id', v_id,
    'order_id', v_order_id,
    'author_actor_id', v_author_actor_id,
    'visibility', v_visibility,
    'body', v_body,
    'redacted_at', v_redacted_at,
    'metadata', v_metadata,
    'created_at', v_created_at,
    'replayed', v_replayed
  );
END;
$$;

CREATE FUNCTION public.commerce_order_notes_list(
  p_order_id uuid
) RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT COALESCE(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'id', n.id,
        'order_id', n.order_id,
        'author_actor_id', n.author_actor_id,
        'visibility', n.visibility,
        'body', n.body,
        'redacted_at', n.redacted_at,
        'metadata', n.metadata,
        'created_at', n.created_at
      )
      ORDER BY n.created_at DESC, n.id DESC
    ),
    '[]'::jsonb
  )
  FROM public.commerce_order_notes n
  WHERE n.order_id = p_order_id;
$$;

CREATE FUNCTION public.commerce_order_notes_redact_for_client(
  p_client_id uuid
) RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_count integer;
BEGIN
  UPDATE public.commerce_order_notes AS n
     SET body = '[redacted]',
         redacted_at = pg_catalog.clock_timestamp()
    FROM public.commerce_orders AS o
   WHERE n.order_id = o.id
     AND o.client_id = p_client_id
     AND n.redacted_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.commerce_order_note_add(uuid,uuid,text,text,text,jsonb), public.commerce_order_notes_list(uuid), public.commerce_order_notes_redact_for_client(uuid) FROM PUBLIC;

DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_order_note_add(uuid,uuid,text,text,text,jsonb), public.commerce_order_notes_list(uuid), public.commerce_order_notes_redact_for_client(uuid) FROM anon';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
  EXECUTE 'REVOKE ALL ON FUNCTION public.commerce_order_note_add(uuid,uuid,text,text,text,jsonb), public.commerce_order_notes_list(uuid), public.commerce_order_notes_redact_for_client(uuid) FROM authenticated';
END IF; END; $$;
DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.commerce_order_note_add(uuid,uuid,text,text,text,jsonb), public.commerce_order_notes_list(uuid), public.commerce_order_notes_redact_for_client(uuid) TO service_role';
END IF; END; $$;
