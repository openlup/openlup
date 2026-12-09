CREATE ROLE dashboard_user NOLOGIN;
GRANT SELECT ON public.fixture_access TO dashboard_user;
GRANT USAGE ON SCHEMA private TO dashboard_user;
GRANT CONNECT ON DATABASE fixture_source TO dashboard_user;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA private GRANT SELECT ON TABLES TO dashboard_user;
-- next
GRANT dashboard_user TO fixture_reader WITH INHERIT FALSE, SET FALSE GRANTED BY postgres;
-- undo
DROP OWNED BY dashboard_user;
DROP ROLE dashboard_user;
UPDATE pg_catalog.pg_database SET datacl = NULL WHERE datname = 'fixture_source';
