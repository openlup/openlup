ALTER ROLE supabase_auth_admin CREATEROLE;
ALTER ROLE postgres REPLICATION;
-- next
ALTER ROLE supabase_auth_admin CREATEDB;
-- undo
ALTER ROLE supabase_auth_admin NOCREATEROLE NOCREATEDB;
ALTER ROLE postgres NOREPLICATION;
