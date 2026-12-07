CREATE FUNCTION private.opaque() RETURNS text LANGUAGE plpgsql SET search_path = '' AS $body$
DECLARE value text;
BEGIN
  -- The word EXECUTE in a comment carries no authority.
  value := 'EXECUTE';
  PERFORM 1;
  EXECUTE 'SELECT ' || pg_catalog.quote_literal(value) INTO value;
  RETURN value;
END
$body$;
-- undo
DROP FUNCTION private.opaque();
