GRANT unknown_role TO fixture_reader WITH INHERIT TRUE, SET FALSE;
GRANT fixture_metadata TO unknown_role WITH INHERIT TRUE, SET FALSE;
-- undo
REVOKE fixture_metadata FROM unknown_role;
REVOKE unknown_role FROM fixture_reader;
