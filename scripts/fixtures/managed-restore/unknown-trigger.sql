CREATE EVENT TRIGGER unknown_trigger ON ddl_command_end WHEN TAG IN ('CREATE TABLE') EXECUTE FUNCTION extensions.pgrst_ddl_watch();
-- undo
DROP EVENT TRIGGER unknown_trigger;
