REVOKE fixture_reader FROM fixture_loader GRANTED BY postgres;
-- undo
GRANT fixture_reader TO fixture_loader WITH ADMIN FALSE, INHERIT FALSE, SET TRUE GRANTED BY postgres;
