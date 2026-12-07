ALTER ROLE fixture_metadata SET statement_timeout TO '7s';
-- undo
ALTER ROLE fixture_metadata SET statement_timeout TO '5s';
