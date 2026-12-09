CREATE TYPE public.fixture_pair AS (left_value integer, label text COLLATE "C", tags text[]);
ALTER TYPE public.fixture_pair OWNER TO postgres;
-- undo
DROP TYPE public.fixture_pair;
