-- Revoke default browser SELECT privileges on newly created tables in public.
-- Existing tables retain their explicit grants; future tables requiring direct
-- browser reads must declare explicit GRANT SELECT alongside RLS policies.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE SELECT ON TABLES FROM anon, authenticated;
