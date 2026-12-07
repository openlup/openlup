CREATE ROLE unknown_role NOLOGIN;
GRANT USAGE ON SCHEMA extensions TO unknown_role;
-- undo
REVOKE USAGE ON SCHEMA extensions FROM unknown_role;
DROP ROLE unknown_role;
