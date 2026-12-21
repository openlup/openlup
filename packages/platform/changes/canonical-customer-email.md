---
kind: action_required
audience: npm
---
Native installations now canonicalize customer e-mail for promotion limits
with the same rule as managed installations. Besides trimming, lowercasing and
removing a `+tag`, `public.commerce_canonical_customer_email` removes dots
from the local part of `gmail.com` and `googlemail.com` addresses, folds
`googlemail.com` into `gmail.com`, and returns NULL for blank input. Dotted
and undotted forms of one Gmail mailbox now count as one customer for
per-customer redemption limits and paid-order counts.
`createPostgresQuoteCustomerEligibility` now asks the database for that key,
so its `plus_normalized` match kind also covers Gmail dot folding; the wire
value is unchanged.

Migration: Native installations apply
`20261219231805_canonical_customer_email_parity.sql`; it needs no backfill.
Customers who previously redeemed under another Gmail spelling may now reach
a per-customer limit sooner.

Before a managed installation upgrades to this release, run this read-only
preflight as the migration role. It reports what
`20261219090000_security_managed_closure_and_recovery.sql` will refuse or
change. The first query lists SECURITY DEFINER routines in `public` and
`private` whose `search_path` does not end in `pg_temp`:

```sql
WITH definer AS (
  SELECT n.nspname AS schema_name, p.proname AS routine_name,
    pg_catalog.pg_get_function_identity_arguments(p.oid) AS identity_args,
    pg_catalog.pg_get_userbyid(p.proowner) AS owner_name,
    (SELECT pg_catalog.substr(cfg, 13) FROM pg_catalog.unnest(p.proconfig) AS cfg
      WHERE cfg LIKE 'search_path=%' LIMIT 1) AS search_path
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname IN ('public', 'private') AND p.prosecdef
    AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend dep
      WHERE dep.classid = 'pg_catalog.pg_proc'::regclass AND dep.objid = p.oid AND dep.deptype = 'e')
), parsed AS (
  SELECT definer.*, ARRAY(
    SELECT token.value
    FROM pg_catalog.unnest(pg_catalog.string_to_array(definer.search_path, ',')) WITH ORDINALITY AS raw(value, ordinal)
    CROSS JOIN LATERAL (SELECT pg_catalog.btrim(pg_catalog.btrim(raw.value), '''') AS value) AS token
    WHERE token.value <> '' ORDER BY raw.ordinal
  ) AS tokens
  FROM definer
)
SELECT schema_name, routine_name, identity_args, owner_name, search_path,
  pg_catalog.cardinality(tokens) = 0 AS no_search_path,
  '""' = ANY (tokens) AS empty_token,
  owner_name <> current_user
    AND NOT (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
    AND NOT pg_catalog.pg_has_role(current_user, owner_name, 'MEMBER WITH ADMIN OPTION') AS owner_not_administered
FROM parsed
WHERE pg_catalog.cardinality(tokens) = 0
  OR pg_catalog.lower(tokens[pg_catalog.cardinality(tokens)]) <> 'pg_temp'
ORDER BY schema_name, routine_name, identity_args;
```

- `no_search_path`: the upgrade sets `pg_catalog, pg_temp`, which breaks
  unqualified references to `public`. Set an explicit `search_path` that
  ends in `pg_temp` first.
- `empty_token`: the upgrade aborts. Replace the empty `''` entry with an
  explicit `search_path` that ends in `pg_temp`.
- `owner_not_administered`: the upgrade aborts. Transfer the routine to the
  migration role, or grant that role ADMIN on the owner.

Rows without a flag are rewritten safely. The second query lists account
events that would abort the new idempotency index:

```sql
SELECT client_id, event_type, payload ->> 'idempotencyKey' AS idempotency_key, count(*) AS row_count
FROM public.customer_account_events
WHERE payload ->> 'idempotencyKey' IS NOT NULL
GROUP BY client_id, event_type, payload ->> 'idempotencyKey'
HAVING count(*) > 1
ORDER BY client_id, event_type, idempotency_key;
```

Keep one row for each listed key and remove the others before upgrading.
