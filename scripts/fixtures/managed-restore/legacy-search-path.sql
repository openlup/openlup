-- Source settings the hosted profile drops or translates, and one adopter
-- setting the role map defers to the post-restore step. The owner path is
-- written as the hosted provider stores it, with a literal backslash.
ALTER ROLE postgres SET search_path TO "\$user", public, extensions;
ALTER DATABASE fixture_source SET app.settings.jwt_exp TO '3600';
ALTER ROLE supabase_auth_admin SET log_statement TO 'none';
ALTER ROLE fixture_metadata SET pgaudit.log TO 'all';
