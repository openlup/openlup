-- Align native customer e-mail canonicalization with the managed rule. Besides
-- trimming, lowercasing and removing a `+tag`, the function now removes dots
-- from the local part of `gmail.com` and `googlemail.com` mailboxes, folds
-- `googlemail.com` into `gmail.com` and returns NULL for blank input. No index,
-- constraint or generated column depends on the function, so redefining it
-- needs no rebuild or backfill.

CREATE OR REPLACE FUNCTION public.commerce_canonical_customer_email(p_email text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN pg_catalog.btrim(p_email) = '' THEN NULL::text
    WHEN pg_catalog.strpos(pg_catalog.lower(pg_catalog.btrim(p_email)), '@') <= 1
      THEN pg_catalog.lower(pg_catalog.btrim(p_email))
    ELSE (
      SELECT CASE
        WHEN parts.domain IN ('gmail.com', 'googlemail.com')
          THEN pg_catalog.replace(parts.base_local, '.', '') || '@gmail.com'
        ELSE parts.base_local || '@' || parts.domain
      END
      FROM (
        SELECT
          pg_catalog.split_part(pg_catalog.split_part(norm.val, '@', 1), '+', 1) AS base_local,
          pg_catalog.substr(norm.val, pg_catalog.strpos(norm.val, '@') + 1) AS domain
        FROM (SELECT pg_catalog.lower(pg_catalog.btrim(p_email)) AS val) AS norm
      ) AS parts
    )
  END;
$$;
