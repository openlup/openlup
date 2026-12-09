GRANT unknown_role TO fixture_reader WITH INHERIT TRUE, SET FALSE GRANTED BY postgres;
GRANT fixture_loader TO unknown_role WITH INHERIT TRUE, SET FALSE GRANTED BY postgres;
-- undo
REVOKE fixture_loader FROM unknown_role GRANTED BY postgres;
REVOKE unknown_role FROM fixture_reader GRANTED BY postgres;
