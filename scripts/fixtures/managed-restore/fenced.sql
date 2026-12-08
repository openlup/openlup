-- Roles are created through the same restricted administrator that will own
-- the destination. PG17 records the expected bootstrap-issued ADMIN rows.
CREATE SCHEMA extensions;
CREATE FUNCTION extensions.pgrst_ddl_watch() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN NULL; END $$;

SET SESSION AUTHORIZATION postgres;
CREATE ROLE before_owner NOLOGIN;
CREATE ROLE fixture_reader NOLOGIN;
CREATE ROLE fixture_loader LOGIN;
CREATE ROLE fixture_fence_only NOLOGIN;
CREATE ROLE openlup_channel_purchase_writer NOLOGIN;
CREATE ROLE fixture_metadata NOLOGIN;
CREATE ROLE supabase_auth_admin LOGIN;
CREATE ROLE service_role NOLOGIN;
COMMENT ON ROLE fixture_metadata IS 'Neutral fixture metadata';
ALTER ROLE fixture_metadata SET statement_timeout TO '5s';
ALTER ROLE fixture_metadata SET "TimeZone" TO 'UTC';
GRANT fixture_reader TO fixture_loader WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
GRANT before_owner TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
CREATE SCHEMA private AUTHORIZATION before_owner;
CREATE EXTENSION pg_trgm VERSION '1.6';
GRANT before_owner TO fixture_loader WITH ADMIN FALSE, INHERIT FALSE, SET FALSE GRANTED BY postgres;
GRANT fixture_loader TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
GRANT CREATE ON SCHEMA public TO fixture_loader;
CREATE TABLE public.loader_owned (id int);
ALTER TABLE public.loader_owned OWNER TO fixture_loader;
REVOKE CREATE ON SCHEMA public FROM fixture_loader;
REVOKE fixture_loader FROM postgres GRANTED BY postgres;
GRANT supabase_auth_admin TO postgres WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
CREATE SCHEMA auth AUTHORIZATION supabase_auth_admin;
REVOKE supabase_auth_admin FROM postgres GRANTED BY postgres;
ALTER DATABASE fixture_source SET statement_timeout TO '15s';
CREATE SEQUENCE public.called START 3;
SELECT nextval('public.called');
CREATE SEQUENCE public.uncalled START 8;
CREATE TABLE public.fixture_access (
  id int DEFAULT 1, value text, threshold boolean DEFAULT (1 >= 2), escaped text DEFAULT E'\\\\141'
);
CREATE FUNCTION public.fixture_fn(integer) RETURNS integer LANGUAGE sql SET search_path TO pg_catalog AS $$ SELECT $1 $$;
CREATE FUNCTION public.atomic_fn(i integer) RETURNS integer LANGUAGE SQL BEGIN ATOMIC SELECT i; END;
CREATE FUNCTION public.pinned_atomic_fn(i integer) RETURNS integer LANGUAGE SQL SET search_path TO pg_catalog BEGIN ATOMIC SELECT i; END;
CREATE TABLE public.generated_ids (id bigint GENERATED ALWAYS AS IDENTITY (START WITH -2 INCREMENT BY -1 CYCLE), serial_id serial);
INSERT INTO public.fixture_access VALUES (1, 'original fixture');
ALTER TABLE public.fixture_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.fixture_access FORCE ROW LEVEL SECURITY;
CREATE POLICY allow_reader ON public.fixture_access TO fixture_reader USING (id = 1) WITH CHECK (id = 1);
GRANT SELECT, INSERT ON public.fixture_access TO fixture_reader;
GRANT SELECT (value) ON public.fixture_access TO fixture_reader WITH GRANT OPTION;
GRANT USAGE ON SEQUENCE public.called, public.uncalled TO fixture_reader;

SET ROLE before_owner;
CREATE TABLE private.partitioned (id int, value text) PARTITION BY RANGE (id);
CREATE TABLE private.alternate (id int, value text) PARTITION BY RANGE (id);
CREATE TABLE private.leaf PARTITION OF private.partitioned FOR VALUES FROM (0) TO (10);
INSERT INTO private.partitioned VALUES (1, 'before_owner');
ALTER TABLE private.leaf ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.leaf FORCE ROW LEVEL SECURITY;
CREATE POLICY reader_has_row ON private.leaf TO before_owner USING (id = 1);
CREATE TABLE private.empty (id int);
CREATE TABLE private."before_owner" (value text);
INSERT INTO private."before_owner" VALUES ('before_owner'), (E'\\echo payload'), ('before_owner');
COMMENT ON TABLE private."before_owner" IS 'Unrelated before_owner marker';
CREATE MATERIALIZED VIEW private.populated AS SELECT count(*) AS count FROM private."before_owner";
GRANT USAGE ON SCHEMA private TO fixture_reader;
GRANT SELECT (value) ON private."before_owner" TO fixture_reader WITH GRANT OPTION;
GRANT SELECT ON private."before_owner" TO fixture_loader;
GRANT SELECT ON private.empty TO fixture_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA private GRANT SELECT ON TABLES TO fixture_reader;
GRANT USAGE ON SCHEMA private TO postgres;
GRANT SELECT ON ALL TABLES IN SCHEMA private TO postgres;
RESET ROLE;

REVOKE before_owner FROM postgres GRANTED BY postgres;
RESET SESSION AUTHORIZATION;
GRANT EXECUTE ON FUNCTION pg_catalog.pg_control_system() TO postgres;
ALTER ROLE service_role BYPASSRLS;
