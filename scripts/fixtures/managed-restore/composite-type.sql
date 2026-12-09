CREATE TYPE public.fixture_pair AS (left_value integer, label text COLLATE "C", tags text[], owner_name name, loose name COLLATE "default");
ALTER TYPE public.fixture_pair OWNER TO postgres;
CREATE TYPE public.fixture_empty AS ();
ALTER TYPE public.fixture_empty OWNER TO postgres;
-- undo
DROP TYPE public.fixture_empty;
DROP TYPE public.fixture_pair;
