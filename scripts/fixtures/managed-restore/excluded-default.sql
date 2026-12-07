CREATE EXTENSION hstore WITH SCHEMA extensions;
ALTER TABLE private.empty ADD COLUMN excluded_value extensions.hstore DEFAULT extensions.hstore('key', 'value');
-- undo
ALTER TABLE private.empty DROP COLUMN excluded_value;
DROP EXTENSION hstore;
