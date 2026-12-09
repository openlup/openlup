CREATE ROLE dashboard_user NOLOGIN;
ALTER ROLE dashboard_user SET session_preload_libraries TO 'supautils', 'safeupdate';
ALTER ROLE dashboard_user SET pgrst.db_schemas TO 'public';
-- undo
DROP ROLE dashboard_user;
