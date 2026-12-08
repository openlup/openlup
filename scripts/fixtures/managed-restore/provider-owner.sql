ALTER TABLE private.empty OWNER TO supabase_admin;
-- undo
ALTER TABLE private.empty OWNER TO before_owner;
