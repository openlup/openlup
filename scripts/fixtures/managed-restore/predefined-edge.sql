GRANT pg_monitor TO service_role WITH INHERIT TRUE, SET FALSE GRANTED BY supabase_admin;
-- next
CREATE ROLE dashboard_user NOLOGIN;
GRANT pg_monitor TO dashboard_user WITH INHERIT TRUE, SET FALSE GRANTED BY supabase_admin;
-- undo
DROP ROLE IF EXISTS dashboard_user;
REVOKE pg_monitor FROM service_role;
