GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN TRUE, INHERIT TRUE, SET FALSE GRANTED BY supabase_admin;
GRANT fixture_reader TO fixture_fence_only WITH ADMIN FALSE, INHERIT TRUE, SET FALSE GRANTED BY supabase_admin;
SET ROLE postgres;
GRANT CONNECT ON DATABASE fixture_source TO fixture_fence_only;
REVOKE CONNECT ON DATABASE fixture_source FROM PUBLIC;
RESET ROLE;
