SET ROLE postgres;
-- A table of pg_dump's name-column shape: a session default on a name column
-- (collation equal to its type's), a column with its own collation, a JSON
-- path check and a ? operator check.
CREATE TABLE public.fixture_audit_shape (
  at timestamptz NOT NULL DEFAULT current_timestamp,
  actor name NOT NULL DEFAULT session_user,
  code text NOT NULL CHECK (code IN ('a', 'b')),
  label text COLLATE "C",
  doc jsonb NOT NULL CHECK (jsonb_typeof(doc) = 'object'),
  CHECK (NOT jsonb_path_exists(doc, '$.* ? (@.type() == "object" || @.type() == "array")')),
  CHECK (NOT doc ? 'y' OR doc->>'y' IN ('p', 'q'))
);
RESET ROLE;
-- undo
DROP TABLE public.fixture_audit_shape;
