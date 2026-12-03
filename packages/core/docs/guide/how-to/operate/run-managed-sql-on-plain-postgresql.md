# Run managed SQL on plain PostgreSQL

Run the OpenLup managed SQL migration chain on a plain PostgreSQL 17 server
without granting `SUPERUSER`, `REPLICATION`, or `BYPASSRLS` to the database
administrator role.

This page defines the four executable SQL blocks that prepare a plain
PostgreSQL host, configure non-superuser service roles, add host-level grants
after Supabase Auth migrations, and maintain explicit row-security bypass
policies for administrative roles.

## SQL blocks

Each fenced `sql` block below is preceded by an `<!-- openlup-sql: <name> -->`
marker so automated verification executes the exact bytes shown on this page.

### Host-provided prerequisites

**Precondition:** A self-run cluster must be initialized with a distinct
bootstrap superuser (for example, set the image's `POSTGRES_USER` to another
name such as `ci_bootstrap`, as the managed-services CI lane does) so that
`postgres` is the restricted administrator rather than the cluster's bootstrap
superuser (OID 10). On a managed host, the provider already supplies that split.

Run this block once as the host bootstrap superuser (for example the managed
PostgreSQL provider's initial master role). It refuses early if run as
`postgres` or if `postgres` is the cluster bootstrap superuser (OID 10).
Otherwise it creates or updates the `postgres` administrator role with `LOGIN`,
`CREATEROLE`, and `CREATEDB` — without `SUPERUSER`, `REPLICATION`, or
`BYPASSRLS` — makes `postgres` the owner of the target database, and installs
`pg_trgm` in `public` owned by `postgres`.

<!-- openlup-sql: host-provided -->
```sql
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_catalog.pg_roles
    WHERE rolname = 'postgres'
      AND oid = 10
  ) THEN
    RAISE EXCEPTION 'host_provided_requires_distinct_bootstrap_superuser: postgres is the cluster bootstrap superuser (oid 10); initialize the cluster with a distinct bootstrap superuser';
  END IF;
  IF current_user = 'postgres' THEN
    RAISE EXCEPTION 'host_provided_requires_distinct_bootstrap_superuser: connect as the distinct bootstrap superuser, not postgres';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    CREATE ROLE postgres;
  END IF;
END $$;

ALTER ROLE postgres NOSUPERUSER INHERIT CREATEROLE CREATEDB LOGIN NOREPLICATION NOBYPASSRLS;

DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I OWNER TO postgres', current_database());
  SET LOCAL ROLE postgres;
  CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
  RESET ROLE;
END $$;
```

Set the login password for `postgres` through your host's secret management
after applying `host-provided`.

### Bootstrap service roles

Run this block as the non-superuser `postgres` administrator. It uses only role
attributes, settings, memberships, and schema grants that a non-superuser with
`CREATEROLE` can apply, and it is safe to re-run idempotently. It omits
superuser-only settings (`log_statement`), predefined-role grants, parameter
grants, and roles that migrations create themselves (such as
`openlup_channel_purchase_writer`).

<!-- openlup-sql: bootstrap-roles -->
```sql
DO $$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'anon',
    'authenticated',
    'service_role',
    'authenticator',
    'supabase_auth_admin',
    'openlup_mcp_reader'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      EXECUTE format('CREATE ROLE %I', role_name);
    END IF;
  END LOOP;
END $$;

ALTER ROLE anon INHERIT NOCREATEROLE NOCREATEDB NOLOGIN;
ALTER ROLE authenticated INHERIT NOCREATEROLE NOCREATEDB NOLOGIN;
ALTER ROLE service_role INHERIT NOCREATEROLE NOCREATEDB NOLOGIN;
ALTER ROLE authenticator NOINHERIT NOCREATEROLE NOCREATEDB LOGIN;
ALTER ROLE supabase_auth_admin NOINHERIT NOCREATEROLE NOCREATEDB LOGIN;
ALTER ROLE openlup_mcp_reader NOINHERIT NOCREATEROLE NOCREATEDB NOLOGIN;

ALTER ROLE postgres SET search_path = "\$user", public, extensions;
ALTER ROLE anon SET statement_timeout = '3s';
ALTER ROLE authenticated SET statement_timeout = '8s';
ALTER ROLE authenticator SET statement_timeout = '8s';
ALTER ROLE authenticator SET lock_timeout = '8s';
ALTER ROLE supabase_auth_admin SET search_path = auth;

DO $$
BEGIN
  EXECUTE format('GRANT CREATE ON DATABASE %I TO supabase_auth_admin', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO postgres, anon, authenticated, service_role;

GRANT anon, authenticated, service_role, authenticator, supabase_auth_admin
  TO postgres WITH INHERIT TRUE, SET TRUE;
GRANT anon, authenticated, service_role
  TO authenticator WITH INHERIT FALSE, SET TRUE;

CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION supabase_auth_admin;
ALTER SCHEMA auth OWNER TO supabase_auth_admin;
GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role, postgres;
```

Set strong passwords for the `authenticator` and `supabase_auth_admin` login
roles before starting PostgREST and Supabase Auth.

### Auth host grants

Run Supabase Auth's `auth migrate` command as `supabase_auth_admin` against the
target database with `search_path=auth`. Auth migrations create `auth.uid()`,
`auth.role()`, `auth.email()`, `auth.jwt()`, enable row security on `auth`
tables, and grant `SELECT` on `auth.users` and `auth.identities` to `postgres`.

Run this block as `supabase_auth_admin` immediately after `auth migrate` to add
`REFERENCES` and `TRIGGER` on `auth.users` and the remaining host-level grants
and default privileges in `auth` that `auth migrate` does not create.

<!-- openlup-sql: auth-host-grants -->
```sql
GRANT ALL ON TABLE auth.users, auth.identities TO postgres;
GRANT SELECT ON TABLE auth.users, auth.identities TO postgres WITH GRANT OPTION;
GRANT EXECUTE ON FUNCTION auth.jwt() TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON TABLES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON SEQUENCES TO postgres;
ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON FUNCTIONS TO postgres;
```

### Bypass policies

Because `postgres` and `service_role` do not hold `BYPASSRLS` on plain
PostgreSQL, tables with row security enabled (including `FORCE ROW LEVEL
SECURITY` tables such as `public.notification_recipients`) require explicit
permissive `FOR ALL` bypass policies for each listed administrative role.

Run this block as `postgres`. It creates the non-exposed `openlup_admin` schema,
the `openlup_admin.bypass_role` registry table (restored with its data on plain
PostgreSQL, left empty on a managed source where `BYPASSRLS` is native), and
`openlup_admin.apply_bypass_policies(fix boolean DEFAULT false)` with `EXECUTE`
revoked from `PUBLIC`.

- **Check mode** (`apply_bypass_policies(false)`, the default) raises
  `bypass_roles_empty` when `openlup_admin.bypass_role` is empty. Otherwise it
  raises one exception naming every defect found: each row-secured table in the
  exposed schemas (`public`) and `auth` lacking `openlup_bypass_<role>` for each
  listed role; each existing `openlup_bypass_<role>` policy whose definition is
  malformed (naming the policy, table, and what differs: not `PERMISSIVE`, not
  `FOR ALL`, roles not exactly that role, or `USING`/`WITH CHECK` not literally
  `true`); each `RESTRICTIVE` policy whose target roles include `PUBLIC` or any
  role reachable by a listed role via `pg_has_role(listed, r, 'USAGE')`; and
  each non-superuser, unlisted role `m` with `pg_has_role(m, listed, 'USAGE')`.
- **Fix mode** (`apply_bypass_policies(true)`) returns without changing any
  catalogue row when `openlup_admin.bypass_role` is empty. Otherwise it creates
  each missing `openlup_bypass_<role>` policy (`FOR ALL TO <role> USING (true)
  WITH CHECK (true)`) and then runs check mode. It never drops or alters an
  existing policy; if an existing `openlup_bypass_<role>` policy is malformed,
  fix mode leaves it untouched and still raises in its final check so an
  operator resolves it manually.

<!-- openlup-sql: bypass-policies -->
```sql
CREATE SCHEMA IF NOT EXISTS openlup_admin;
REVOKE ALL ON SCHEMA openlup_admin FROM PUBLIC;

CREATE TABLE IF NOT EXISTS openlup_admin.bypass_role (
  role regrole PRIMARY KEY
);
REVOKE ALL ON TABLE openlup_admin.bypass_role FROM PUBLIC;

INSERT INTO openlup_admin.bypass_role (role)
VALUES ('service_role'::regrole), ('postgres'::regrole)
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION openlup_admin.apply_bypass_policies(fix boolean DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  v_target_schemas constant text[] := ARRAY['public', 'auth'];
  v_role_count integer;
  v_rec record;
  v_diffs text[];
  v_issues text[] := ARRAY[]::text[];
BEGIN
  SELECT count(*) INTO v_role_count FROM openlup_admin.bypass_role;

  IF v_role_count = 0 THEN
    IF fix THEN
      RETURN;
    END IF;
    RAISE EXCEPTION 'bypass_roles_empty';
  END IF;

  IF fix THEN
    FOR v_rec IN
      SELECT
        n.nspname AS schema_name,
        c.relname AS table_name,
        r.rolname AS role_name,
        'openlup_bypass_' || r.rolname AS policy_name
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN openlup_admin.bypass_role b
      JOIN pg_catalog.pg_roles r ON r.oid = b.role
      WHERE n.nspname = ANY (v_target_schemas)
        AND c.relkind IN ('r', 'p')
        AND c.relrowsecurity
        AND NOT EXISTS (
          SELECT 1
          FROM pg_catalog.pg_policy p
          WHERE p.polrelid = c.oid
            AND p.polname = 'openlup_bypass_' || r.rolname
        )
      ORDER BY n.nspname, c.relname, r.rolname
    LOOP
      EXECUTE format(
        'CREATE POLICY %I ON %I.%I AS PERMISSIVE FOR ALL TO %I USING (true) WITH CHECK (true)',
        v_rec.policy_name,
        v_rec.schema_name,
        v_rec.table_name,
        v_rec.role_name
      );
    END LOOP;
  END IF;

  FOR v_rec IN
    SELECT
      n.nspname AS schema_name,
      c.relname AS table_name,
      r.rolname AS role_name,
      b.role::oid AS role_oid,
      'openlup_bypass_' || r.rolname AS policy_name,
      p.oid AS policy_oid,
      p.polpermissive,
      p.polcmd,
      p.polroles,
      pg_catalog.pg_get_expr(p.polqual, p.polrelid) AS qual_expr,
      pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid) AS with_check_expr
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN openlup_admin.bypass_role b
    JOIN pg_catalog.pg_roles r ON r.oid = b.role
    LEFT JOIN pg_catalog.pg_policy p
      ON p.polrelid = c.oid
     AND p.polname = 'openlup_bypass_' || r.rolname
    WHERE n.nspname = ANY (v_target_schemas)
      AND c.relkind IN ('r', 'p')
      AND c.relrowsecurity
    ORDER BY n.nspname, c.relname, r.rolname
  LOOP
    IF v_rec.policy_oid IS NULL THEN
      v_issues := pg_catalog.array_append(
        v_issues,
        format('missing bypass policy %I on %I.%I for role %I', v_rec.policy_name, v_rec.schema_name, v_rec.table_name, v_rec.role_name)
      );
    ELSE
      v_diffs := ARRAY[]::text[];
      IF NOT v_rec.polpermissive THEN
        v_diffs := pg_catalog.array_append(v_diffs, 'not PERMISSIVE');
      END IF;
      IF v_rec.polcmd <> '*' THEN
        v_diffs := pg_catalog.array_append(
          v_diffs,
          format(
            'command is %s, expected ALL',
            CASE v_rec.polcmd
              WHEN 'r' THEN 'SELECT'
              WHEN 'a' THEN 'INSERT'
              WHEN 'w' THEN 'UPDATE'
              WHEN 'd' THEN 'DELETE'
              ELSE v_rec.polcmd::text
            END
          )
        );
      END IF;
      IF v_rec.polroles IS DISTINCT FROM ARRAY[v_rec.role_oid] THEN
        v_diffs := pg_catalog.array_append(v_diffs, format('roles do not match %I', v_rec.role_name));
      END IF;
      IF v_rec.qual_expr IS DISTINCT FROM 'true' THEN
        v_diffs := pg_catalog.array_append(v_diffs, format('USING is %s, expected true', COALESCE(v_rec.qual_expr, '<none>')));
      END IF;
      IF v_rec.with_check_expr IS DISTINCT FROM 'true' THEN
        v_diffs := pg_catalog.array_append(v_diffs, format('WITH CHECK is %s, expected true', COALESCE(v_rec.with_check_expr, '<none>')));
      END IF;
      IF pg_catalog.array_length(v_diffs, 1) IS NOT NULL THEN
        v_issues := pg_catalog.array_append(
          v_issues,
          format(
            'malformed bypass policy %I on %I.%I for role %I (%s)',
            v_rec.policy_name,
            v_rec.schema_name,
            v_rec.table_name,
            v_rec.role_name,
            pg_catalog.array_to_string(v_diffs, ', ')
          )
        );
      END IF;
    END IF;
  END LOOP;

  FOR v_rec IN
    SELECT DISTINCT
      n.nspname AS schema_name,
      c.relname AS table_name,
      p.polname AS policy_name
    FROM pg_catalog.pg_policy p
    JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = ANY (v_target_schemas)
      AND c.relkind IN ('r', 'p')
      AND NOT p.polpermissive
      AND EXISTS (
        SELECT 1
        FROM pg_catalog.unnest(p.polroles) AS pr(role_oid)
        WHERE CASE
          WHEN pr.role_oid = 0::oid THEN true
          ELSE EXISTS (
            SELECT 1
            FROM openlup_admin.bypass_role b
            WHERE pg_catalog.pg_has_role(b.role::oid, pr.role_oid, 'USAGE')
          )
        END
      )
    ORDER BY n.nspname, c.relname, p.polname
  LOOP
    v_issues := pg_catalog.array_append(
      v_issues,
      format('restrictive policy %I on %I.%I blocks a bypass role', v_rec.policy_name, v_rec.schema_name, v_rec.table_name)
    );
  END LOOP;

  FOR v_rec IN
    SELECT
      r.rolname AS member_name,
      lr.rolname AS listed_name
    FROM pg_catalog.pg_roles r
    CROSS JOIN openlup_admin.bypass_role b
    JOIN pg_catalog.pg_roles lr ON lr.oid = b.role
    WHERE NOT r.rolsuper
      AND NOT EXISTS (
        SELECT 1
        FROM openlup_admin.bypass_role listed
        WHERE listed.role = r.oid
      )
      AND pg_catalog.pg_has_role(r.oid, b.role::oid, 'USAGE')
    ORDER BY r.rolname, lr.rolname
  LOOP
    v_issues := pg_catalog.array_append(
      v_issues,
      format('unlisted role %I inherits bypass role %I', v_rec.member_name, v_rec.listed_name)
    );
  END LOOP;

  IF pg_catalog.array_length(v_issues, 1) IS NOT NULL THEN
    RAISE EXCEPTION 'bypass_policy_check_failed: %', pg_catalog.array_to_string(v_issues, '; ');
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION openlup_admin.apply_bypass_policies(boolean) FROM PUBLIC;
```

## Replay without superuser

Apply the full managed chain on a fresh PostgreSQL 17 database in this order:

1. Connect as the host bootstrap superuser and apply `host-provided`.
2. Verify that `postgres` holds none of `rolsuper`, `rolreplication`, or
   `rolbypassrls` (`SELECT rolsuper, rolreplication, rolbypassrls FROM pg_roles
   WHERE rolname = 'postgres';` returns `f, f, f`). Disconnect the bootstrap
   superuser; every remaining step runs as `postgres` or `supabase_auth_admin`.
3. Connect as `postgres` and apply `bootstrap-roles`.
4. Run Supabase Auth migrations (`auth migrate`) as `supabase_auth_admin` with
   `search_path=auth`.
5. Connect as `supabase_auth_admin` and apply `auth-host-grants`.
6. Connect as `postgres` and replay every SQL file in `supabase/migrations/` in
   sorted filename order. In each migration session, call
   `SELECT public.similarity('a', 'a');` once before executing the migration
   file so PostgreSQL loads `pg_trgm` and registers
   `pg_trgm.similarity_threshold` as a user-settable parameter without requiring
   superuser privileges or `GRANT SET ON PARAMETER`.
7. Connect as `postgres`, apply `bypass-policies`, and run:

```sql
SELECT openlup_admin.apply_bypass_policies(true);
NOTIFY pgrst, 'reload schema';
```

Configure PostgREST (`PGRST_DB_SCHEMAS=public`, `PGRST_DB_ANON_ROLE=anon`,
`PGRST_DB_CHANNEL=pgrst`, connected as `authenticator`) and Supabase Auth
(`GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated`, connected as
`supabase_auth_admin`) with your shared JWT signing configuration.
Do not add `openlup_admin` or `private` to `PGRST_DB_SCHEMAS`.

## Keep bypass policies current

Bypass policies must stay aligned with every table that enables row security in
exposed schemas or `auth`:

- **Inside migrations:** Any migration that enables row security on a table
  includes this guarded fix call in the same migration file so it is a no-op
  when `openlup_admin.apply_bypass_policies(boolean)` is not installed (or when
  `openlup_admin.bypass_role` is empty on a managed host) and atomically adds
  missing `openlup_bypass_<role>` policies when the block is installed. On a
  fresh replay, `bypass-policies` stays after the migration chain, and the final
  fix-and-check step after the chain closes every gap across all replayed
  migrations.

<!-- openlup-sql: guarded-fix-call -->
```sql
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('openlup_admin.apply_bypass_policies(boolean)') IS NOT NULL THEN
    PERFORM openlup_admin.apply_bypass_policies(true);
  END IF;
END $$;
```

- **After every migration and Auth image bump, and as a deploy gate:** Run check
  mode as `postgres`:

```sql
SELECT openlup_admin.apply_bypass_policies(false);
```

  If an Auth upgrade introduces a new row-secured table in `auth`, run
  `SELECT openlup_admin.apply_bypass_policies(true);` as `postgres` and re-run
  check mode before opening traffic.
- **After schema or policy changes:** Notify PostgREST to refresh its schema
  cache:

```sql
NOTIFY pgrst, 'reload schema';
```

## Restore a managed dump

Migrating an existing database from a hosted PostgreSQL provider onto plain
PostgreSQL 17 supports **managed-shape dumps only**: archives whose referenced
roles (owners, ACL grantees including default and type ACLs, row-security
policy targets, and role membership endpoints) are all in the managed set —
`postgres`, `anon`, `authenticated`, `service_role`, `authenticator`,
`supabase_auth_admin`, `openlup_mcp_reader`, and
`openlup_channel_purchase_writer` — whose role memberships match what
`bootstrap-roles` grants, and whose installed extensions are limited to
`plpgsql` and `pg_trgm` (with `pg_trgm` owned by `postgres` and living only in
`public` or in a schema named `extensions` owned by `postgres`, the managed
default; `bootstrap-roles` does not create `extensions`). Dumps that reference
any other role, any membership edge outside `bootstrap-roles`, any other
installed extension (in any schema, including excluded schemas — remove such
extensions from the source first or treat the dump as outside this recipe), any
other `pg_trgm` schema or owner, or dumps taken with any other `pg_dump`
options or schema selection are outside this recipe and must be reduced or
handled by the operator. Because a logical dump carries neither cluster globals
nor database creation properties, the restore preflight verifies matching
database creation properties (`encoding`, `datcollate`, `datctype`,
`datlocprovider`, `datlocale`/`daticulocale`, and `datcollversion`), step 5
re-applies database privileges, database settings, and managed-role
`pg_db_role_setting` entries, and step 7 verifies parity across object owners,
privileges, row-security policies, database creation properties, managed-role
globals (`rolinherit`, `rolcanlogin`, `rolconnlimit`, `rolvaliduntil`,
`rolbypassrls` reported and expected `false` on the target, and every
`pg_db_role_setting` row across any database including `0`), `auth`, and
`supabase_migrations` without granting `SUPERUSER`, `REPLICATION`, or
`BYPASSRLS` on the target. Run the restore before the target serves traffic.

### Dump the source database

1. **Connect as a superuser or `BYPASSRLS` role:** `pg_dump` sets
   `row_security = off` and fails on any row-secured table the dumping role
   cannot read in full. Take the custom-format archive (`pg_dump -Fc`) with a
   superuser or `BYPASSRLS` role on the source.
2. **Refresh every materialized view after writes freeze and before the dump:**
   After freezing writes on the source and before running `pg_dump`, run
   `REFRESH MATERIALIZED VIEW` on every materialized view in the included
   schemas. `pg_restore` refreshes populated materialized views from the
   restored base tables, while the row-count parity query in step 7 counts
   materialized views without refreshing them; a stale materialized view on the
   source therefore makes row-count parity differ.
3. **Use the exact schema selection and `pg_dump` command:** Pass the exact
   same excluded hosted platform schema list to both the preflight query and
   `pg_dump` (`storage` is excluded by both), spelling out every
   `--exclude-schema` flag literally on `pg_dump` (no shell variable or word
   splitting) so the command behaves the same in `sh`, `bash`, and `zsh`. Keep
   `public`, `auth`, `private`, `openlup_admin` (if present),
   `supabase_migrations`, and `extensions` (when `pg_trgm` lives there), and
   never omit `pg_trgm` on the target. A dump taken with any other options or
   schema selection is outside this recipe. (Omit hosted platform event
   triggers — along with their `COMMENT`, `SECURITY LABEL`, and `ACL` entries —
   when filtering the `pg_restore` TOC in step 4.)

```sh
# 1. Run restore-preflight.sql (the SQL block below) with the exact same excluded schema list.
#    It must return zero rows; refuse before dumping or restoring if it returns any row.
psql -X -v ON_ERROR_STOP=1 \
  -v excluded_schemas="storage realtime _realtime supabase_functions vault pgsodium cron net graphql graphql_public" \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" \
  -f restore-preflight.sql

# 2. After writes freeze, refresh every materialized view in the included schemas on the source.

# 3. Take the custom-format archive with every --exclude-schema flag spelled out literally.
pg_dump -Fc \
  --exclude-schema=storage \
  --exclude-schema=realtime \
  --exclude-schema=_realtime \
  --exclude-schema=supabase_functions \
  --exclude-schema=vault \
  --exclude-schema=pgsodium \
  --exclude-schema=cron \
  --exclude-schema=net \
  --exclude-schema=graphql \
  --exclude-schema=graphql_public \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" -f source.dump
```

4. **Preflight managed shape before any dump or restore statement:** Run the
   query below (`restore-preflight.sql`) against the source database with the
   exact `-v excluded_schemas="..."` list shown above before any dump or
   restore statement. It uses the exact same excluded schema selection as the
   `pg_dump` command above (so `storage` and the other excluded schemas are
   treated identically by both). It refuses any installed extension other than
   `plpgsql` and `pg_trgm` (in any schema, including excluded schemas, because
   `pg_dump --exclude-schema` still dumps database-level extension definitions),
   listing each unexpected extension's name and schema; remove such extensions
   from the source first or treat the dump as outside this recipe. It accepts
   `pg_trgm` only when owned by `postgres` in `public`, or in `extensions`
   owned by `postgres`, refusing and naming any other schema or owner (or
   missing `pg_trgm`), and it treats `extensions` like any other included schema
   for grants (its grantees must be in the managed set). It excludes predefined
   `pg_` roles (`left(r.rolname, 3) <> 'pg_'`) from the unexpected role list and
   lists every role outside the managed set referenced as an owner (schema,
   relation, function, type, or default-privilege entry, excluding
   extension-owned objects), ACL grantee (schema, relation, column, function,
   type, or default ACL including global default ACLs), row-security policy
   target, or membership endpoint on a managed-role edge. It also computes
   every `pg_auth_members` edge (including edges to or from predefined `pg_`
   roles) that has a managed role at either end and compares it against the exact edge set created by `bootstrap-roles` and the managed chain
   `(role, member, admin_option, inherit_option, set_option)`, refusing and
   listing any extra or missing edge. If the query returns any row, **refuse**
   to proceed with this recipe: such dumps are outside this recipe and must be
   reduced or handled by the operator. This preflight is a fast, advisory early
   refusal; correctness rests on `pg_restore --exit-on-error` plus the
   catalogue and row-count parity check in step 7, so a case that makes the
   restore or the parity check fail loudly is not a defect of this recipe.

<!-- openlup-sql: restore-preflight -->
```sql
WITH managed_roles(rolname) AS (
  VALUES
    ('postgres'),
    ('anon'),
    ('authenticated'),
    ('service_role'),
    ('authenticator'),
    ('supabase_auth_admin'),
    ('openlup_mcp_reader'),
    ('openlup_channel_purchase_writer')
),
expected_memberships(role_name, member_name, admin_option, inherit_option, set_option) AS (
  VALUES
    ('anon', 'postgres', false, true, true),
    ('authenticated', 'postgres', false, true, true),
    ('service_role', 'postgres', false, true, true),
    ('authenticator', 'postgres', false, true, true),
    ('supabase_auth_admin', 'postgres', false, true, true),
    ('anon', 'authenticator', false, false, true),
    ('authenticated', 'authenticator', false, false, true),
    ('service_role', 'authenticator', false, false, true),
    ('anon', 'postgres', true, false, false),
    ('authenticated', 'postgres', true, false, false),
    ('service_role', 'postgres', true, false, false),
    ('authenticator', 'postgres', true, false, false),
    ('supabase_auth_admin', 'postgres', true, false, false),
    ('openlup_mcp_reader', 'postgres', true, false, false),
    ('openlup_channel_purchase_writer', 'postgres', true, false, false)
),
dumped_schemas AS (
  SELECT n.oid, n.nspowner, n.nspacl
  FROM pg_catalog.pg_namespace n
  WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
    AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
    AND left(n.nspname, 8) <> 'pg_temp_'
    AND left(n.nspname, 14) <> 'pg_toast_temp_'
),
dumped_classes AS (
  SELECT c.oid, c.relowner, c.relacl
  FROM pg_catalog.pg_class c
  JOIN dumped_schemas ds ON ds.oid = c.relnamespace
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_depend dep
    WHERE dep.objid = c.oid
      AND dep.deptype = 'e'
  )
),
dumped_procs AS (
  SELECT p.oid, p.proowner, p.proacl
  FROM pg_catalog.pg_proc p
  JOIN dumped_schemas ds ON ds.oid = p.pronamespace
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_depend dep
    WHERE dep.objid = p.oid
      AND dep.deptype = 'e'
  )
),
dumped_types AS (
  SELECT t.oid, t.typowner, t.typacl
  FROM pg_catalog.pg_type t
  JOIN dumped_schemas ds ON ds.oid = t.typnamespace
  WHERE t.typtype IN ('b', 'c', 'd', 'e', 'r', 'm')
    AND NOT EXISTS (
      SELECT 1
      FROM pg_catalog.pg_depend dep
      WHERE dep.objid = t.oid
        AND dep.deptype = 'e'
    )
),
dumped_default_acls AS (
  SELECT d.defaclrole, d.defaclacl
  FROM pg_catalog.pg_default_acl d
  LEFT JOIN dumped_schemas ds ON ds.oid = d.defaclnamespace
  WHERE d.defaclnamespace = 0
     OR ds.oid IS NOT NULL
),
actual_memberships AS (
  SELECT
    r.oid AS role_oid,
    m.oid AS member_oid,
    r.rolname AS role_name,
    m.rolname AS member_name,
    am.admin_option,
    am.inherit_option,
    am.set_option
  FROM pg_catalog.pg_auth_members am
  JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
  JOIN pg_catalog.pg_roles m ON m.oid = am.member
  WHERE EXISTS (SELECT 1 FROM managed_roles mr WHERE mr.rolname = r.rolname)
     OR EXISTS (SELECT 1 FROM managed_roles mr WHERE mr.rolname = m.rolname)
),
referenced_roles AS (
  SELECT nspowner AS role_oid FROM dumped_schemas
  UNION
  SELECT acl.grantee
  FROM dumped_schemas ds, LATERAL pg_catalog.aclexplode(ds.nspacl) AS acl
  UNION
  SELECT relowner FROM dumped_classes
  UNION
  SELECT acl.grantee
  FROM dumped_classes dc, LATERAL pg_catalog.aclexplode(dc.relacl) AS acl
  UNION
  SELECT acl.grantee
  FROM pg_catalog.pg_attribute a
  JOIN dumped_classes dc ON dc.oid = a.attrelid,
  LATERAL pg_catalog.aclexplode(a.attacl) AS acl
  UNION
  SELECT proowner FROM dumped_procs
  UNION
  SELECT acl.grantee
  FROM dumped_procs dp, LATERAL pg_catalog.aclexplode(dp.proacl) AS acl
  UNION
  SELECT typowner FROM dumped_types
  UNION
  SELECT acl.grantee
  FROM dumped_types dt, LATERAL pg_catalog.aclexplode(dt.typacl) AS acl
  UNION
  SELECT defaclrole FROM dumped_default_acls
  UNION
  SELECT acl.grantee
  FROM dumped_default_acls da, LATERAL pg_catalog.aclexplode(da.defaclacl) AS acl
  UNION
  SELECT pr.role_oid
  FROM pg_catalog.pg_policy p
  JOIN dumped_classes dc ON dc.oid = p.polrelid,
  LATERAL pg_catalog.unnest(p.polroles) AS pr(role_oid)
  WHERE pr.role_oid <> 0::oid
  UNION
  SELECT role_oid FROM actual_memberships
  UNION
  SELECT member_oid FROM actual_memberships
),
unexpected_roles AS (
  SELECT 'role'::text AS kind, pg_catalog.quote_ident(r.rolname) AS detail
  FROM referenced_roles rr
  JOIN pg_catalog.pg_roles r ON r.oid = rr.role_oid
  WHERE left(r.rolname, 3) <> 'pg_'
    AND NOT EXISTS (
      SELECT 1
      FROM managed_roles mr
      WHERE mr.rolname = r.rolname
    )
),
extra_memberships AS (
  SELECT
    'extra_membership'::text AS kind,
    pg_catalog.quote_ident(role_name) || ' -> ' || pg_catalog.quote_ident(member_name)
      || ' (admin=' || admin_option::text
      || ', inherit=' || inherit_option::text
      || ', set=' || set_option::text || ')' AS detail
  FROM (
    SELECT role_name, member_name, admin_option, inherit_option, set_option
    FROM actual_memberships
    EXCEPT ALL
    SELECT role_name, member_name, admin_option, inherit_option, set_option
    FROM expected_memberships
  ) extra
),
missing_memberships AS (
  SELECT
    'missing_membership'::text AS kind,
    pg_catalog.quote_ident(role_name) || ' -> ' || pg_catalog.quote_ident(member_name)
      || ' (admin=' || admin_option::text
      || ', inherit=' || inherit_option::text
      || ', set=' || set_option::text || ')' AS detail
  FROM (
    SELECT role_name, member_name, admin_option, inherit_option, set_option
    FROM expected_memberships
    EXCEPT ALL
    SELECT role_name, member_name, admin_option, inherit_option, set_option
    FROM actual_memberships
  ) missing
),
invalid_pg_trgm AS (
  SELECT
    'pg_trgm'::text AS kind,
    'schema=' || pg_catalog.quote_ident(n.nspname)
      || ', schema_owner=' || pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(n.nspowner))
      || ', ext_owner=' || pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(e.extowner)) AS detail
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname = 'pg_trgm'
    AND NOT (
      pg_catalog.pg_get_userbyid(e.extowner) = 'postgres'
      AND (
        n.nspname = 'public'
        OR (n.nspname = 'extensions' AND pg_catalog.pg_get_userbyid(n.nspowner) = 'postgres')
      )
    )
  UNION ALL
  SELECT 'pg_trgm'::text AS kind, 'missing'::text AS detail
  WHERE NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_extension e
    WHERE e.extname = 'pg_trgm'
  )
),
unexpected_extensions AS (
  SELECT
    'extension'::text AS kind,
    'name=' || pg_catalog.quote_ident(e.extname)
      || ', schema=' || pg_catalog.quote_ident(n.nspname) AS detail
  FROM pg_catalog.pg_extension e
  JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
  WHERE e.extname NOT IN ('plpgsql', 'pg_trgm')
)
SELECT kind, detail
FROM (
  SELECT kind, detail FROM unexpected_roles
  UNION ALL
  SELECT kind, detail FROM extra_memberships
  UNION ALL
  SELECT kind, detail FROM missing_memberships
  UNION ALL
  SELECT kind, detail FROM invalid_pg_trgm
  UNION ALL
  SELECT kind, detail FROM unexpected_extensions
) findings
ORDER BY kind, detail;
```

### Restore order on the target

Run step 1's bootstrap-superuser preparation once on a self-run cluster (skip
`host-provided` on a managed PostgreSQL host that already provisions the
non-superuser `postgres` administrator). Every remaining step runs as the
non-superuser administrator `postgres` (or `supabase_auth_admin` in step 6),
before the target serves traffic:

1. **Preflight database creation properties, host prerequisites, and
   `pg_trgm`:** First verify that the target database was created with the
   source's exact database creation properties (`encoding`, `datcollate`,
   `datctype`, `datlocprovider`, `datlocale`/`daticulocale`, and
   `datcollversion`). Run `restore-db-creation-properties.sql` (below) against
   both the source and the target and compare the output **before any restore
   statement**; if they differ, **refuse** to restore and recreate the target
   database with the source's properties (`CREATE DATABASE ... TEMPLATE
   template0 ENCODING ... LOCALE_PROVIDER ... LC_COLLATE ... LC_CTYPE ...
   LOCALE ...`).

```sh
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" \
  -f restore-db-creation-properties.sql > source-db-creation.txt
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -U postgres -d postgres \
  -f restore-db-creation-properties.sql > target-db-creation.txt
diff -u source-db-creation.txt target-db-creation.txt
```

<!-- openlup-sql: restore-db-creation-properties -->
```sql
SELECT
  pg_catalog.pg_encoding_to_char(d.encoding) AS encoding,
  d.datcollate,
  d.datctype,
  d.datlocprovider,
  COALESCE(pg_catalog.to_jsonb(d)->>'datlocale', pg_catalog.to_jsonb(d)->>'daticulocale', '') AS datlocale,
  COALESCE(d.datcollversion, '') AS datcollversion
FROM pg_catalog.pg_database d
WHERE d.datname = current_database();
```

   On the source, record which schema hosts `pg_trgm` (`SELECT n.nspname FROM
   pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname
   = 'pg_trgm';`) and whether `openlup_channel_purchase_writer` already holds
   `CREATE` on `public` (`SELECT
   pg_catalog.has_schema_privilege('openlup_channel_purchase_writer', 'public',
   'CREATE');`, `f` for the standard managed chain — pass this as
   `source_had_create` in step 4). `pg_trgm` must end up in the
   **same schema the source uses** (dumped index definitions are
   schema-qualified); never omit `pg_trgm` on the target. This recipe supports
   only `public`, or `extensions` owned by `postgres` (`bootstrap-roles` does
   not create `extensions`); any other schema or owner is refused by the
   preflight above.
   - **When the source installs `pg_trgm` in `public`:** On a self-run cluster,
     connect as the host bootstrap superuser and apply `host-provided` (which
     installs `pg_trgm` in `public`, provisions the non-superuser `postgres`
     administrator, and transfers database ownership). On a managed PostgreSQL
     host that skips `host-provided` (or any target that does not already
     provide `pg_trgm`), connect as the non-superuser `postgres` administrator
     and install `pg_trgm` in `public` before step 4's preload call (`pg_trgm`
     is a trusted extension and needs no superuser):

```sql
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
```

   - **When the source installs `pg_trgm` in `extensions` (owned by
     `postgres`):** Do **not** precreate `extensions` and do **not** preinstall
     `pg_trgm` before `pg_restore`. On a self-run cluster, provision the
     non-superuser `postgres` administrator and database ownership without
     installing `pg_trgm` in `public` (or create a fresh target database as
     `postgres` with `CREATEDB`). In step 4, the archive's own `CREATE SCHEMA
     extensions` (with its comment and ACL) and `CREATE EXTENSION pg_trgm`
     entries stay in the TOC and `pg_restore` creates them as the non-superuser
     administrator `postgres` (`pg_trgm` is a trusted extension and needs no
     superuser).

   Verify `rolsuper`, `rolreplication`, and `rolbypassrls` are `false` on
   `postgres`, and disconnect the bootstrap superuser.
2. **Bootstrap service roles:** Connect as `postgres` and apply
   `bootstrap-roles`, then set strong passwords for `authenticator` and
   `supabase_auth_admin`.
3. **Create the managed-chain guarded role before any restore statement:**
   Connect as `postgres` and create `openlup_channel_purchase_writer` with its
   non-superuser attributes:

```sql
CREATE ROLE openlup_channel_purchase_writer NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
```

4. **Run one `pg_restore` pass inside a procedure that always revokes the
   guarded role's temporary grants:** Run this step before the target serves
   traffic. Only the guarded role `openlup_channel_purchase_writer` receives
   temporary grants for the duration of the single `pg_restore` pass:
   - `GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET
     TRUE, INHERIT TRUE GRANTED BY postgres;` — because PostgreSQL 17 applies
     `GRANT`/`REVOKE` and `COPY` through inherited privileges and `pg_dump`
     emits ACL entries after ownership moves.
   - `GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer;` — the
     single temporary schema grant, matching the migration around its `ALTER
     FUNCTION ... OWNER TO`. No other temporary schema grant exists. Before
     granting it, record whether `openlup_channel_purchase_writer` already
     holds `CREATE` on `public` on the target (`target_had_create`); after
     `pg_restore`, revoke `CREATE ON SCHEMA public` only if it did not hold it
     before on the target AND (when `pg_restore` succeeds) the source did not
     hold it (`source_had_create`).

   Wrap both grants, the single `pg_restore` pass, and both revocations in a
   single procedure whose final step (`trap ... EXIT`, or a `finally` block)
   **always revokes both temporary grants, including on failure** (subject to
   preserving pre-existing target or source `CREATE ON SCHEMA public` above;
   parity in step 7 catches any remaining difference). A failed
   restore means the target database must be discarded and recreated; do not
   try to repair a half-restored target.

   First list the archive table of contents into `restore.list`, then filter
   `restore.list` as described below before calling `restore_with_temp_grants`:

```sh
pg_restore --list source.dump > restore.list
```

```sh
restore_with_temp_grants() (
  set -euo pipefail
  pg_trgm_schema="${1:-public}"
  source_had_create="${2:-f}"
  case "${pg_trgm_schema}" in
    public|extensions) ;;
    *) echo "unsupported pg_trgm schema: ${pg_trgm_schema}" >&2; exit 1 ;;
  esac
  case "${source_had_create}" in
    t|f) ;;
    *) echo "expected source_had_create t or f, got: ${source_had_create}" >&2; exit 1 ;;
  esac

  target_had_create="$(psql -X -q -t -A -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
    "SELECT pg_catalog.has_schema_privilege('openlup_channel_purchase_writer', 'public', 'CREATE');")"
  restore_ok=0

  revoke_temp_grants() {
    if [ "${target_had_create}" != "t" ] && { [ "${source_had_create}" != "t" ] || [ "${restore_ok}" -ne 1 ]; }; then
      psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
        "REVOKE CREATE ON SCHEMA public FROM openlup_channel_purchase_writer;"
    fi
    psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
      "REVOKE openlup_channel_purchase_writer FROM postgres GRANTED BY postgres;"
  }
  trap revoke_temp_grants EXIT

  psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
    "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;"
  if [ "${target_had_create}" != "t" ]; then
    psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
      "GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer;"
  fi

  # When pg_trgm lives in public on a managed target that skipped host-provided,
  # ensure pg_trgm exists in public as postgres before the preload call below.
  if [ "${pg_trgm_schema}" = "public" ]; then
    psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c \
      "CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;"
  fi

  # Filter restore.list only for excluded items: SCHEMA - auth, publications,
  # subscriptions, platform event triggers (together with any COMMENT,
  # SECURITY LABEL, and ACL entries belonging to those excluded objects), and —
  # only when pg_trgm lives in public and step 1/above already created it —
  # the exact public pg_trgm EXTENSION entry (plus its COMMENT and SECURITY
  # LABEL, matched by exact TOC identity, never by name prefix). When pg_trgm
  # lives in extensions (owned by postgres), do not filter its SCHEMA or
  # EXTENSION entries: pg_restore creates both as postgres in archive
  # dependency order. Keep supabase_migrations, owners, and ACLs in archive
  # dependency order.
  {
    if [ "${pg_trgm_schema}" = "public" ]; then
      printf "SELECT public.similarity('a', 'a');\n"
    fi
    pg_restore --exit-on-error --no-publications --no-subscriptions \
      -L restore.list -f - source.dump
  } | psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres
  restore_ok=1
)
```

   When `pg_trgm` lives in `public` (installed by `host-provided` or by
   `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;` as `postgres`
   above), filter only the public `pg_trgm` `EXTENSION` entry (and its
   `COMMENT` / `SECURITY LABEL`, matched by exact TOC identity, never by name
   prefix) and preload `SELECT public.similarity('a', 'a');` in the restore
   session so `CREATE FUNCTION` statements setting `pg_trgm.similarity_threshold`
   succeed without superuser. When `pg_trgm` lives in `extensions` (owned by
   `postgres`), keep the archive's `CREATE SCHEMA extensions` (with its comment
   and ACL) and `CREATE EXTENSION pg_trgm` entries in `restore.list`:
   `pg_restore` runs `CREATE EXTENSION` as `postgres` before creating
   functions, which registers `pg_trgm.similarity_threshold` in the restore
   session with no preload required. Both temporary grants exist only for the
   duration of `pg_restore` and are revoked in the `EXIT` / `finally` block
   before the target serves traffic. Afterwards, verify
   `pg_has_role('postgres', 'openlup_channel_purchase_writer', 'SET')` and
   `pg_has_role('postgres', 'openlup_channel_purchase_writer', 'USAGE')` are
   `false`, `has_schema_privilege('openlup_channel_purchase_writer', 'public',
   'CREATE')` matches `source_had_create` (`false` for the standard managed
   chain), and the migration's role-safety check for
   `openlup_channel_purchase_writer` passes as `postgres`.
5. **Re-apply database privileges, database settings, and per-role settings:**
   `pg_dump -Fc` without `--create` emits neither database-level
   `GRANT ... ON DATABASE ...` / `ALTER DATABASE ... SET ...` statements nor
   cluster-global per-role settings (`ALTER ROLE ... SET ...` and
   `ALTER ROLE ... IN DATABASE ... SET ...` for any database, including `0`).
   Run `restore-db-properties.sql` (below) against the source database to reset
   target database privileges, target database settings, and managed-role
   settings, then re-apply every source database privilege, database setting,
   and managed-role `pg_db_role_setting` entry on the target as the
   non-superuser administrator `postgres`. Any setting the administrator
   may not set (for example a superuser-only parameter) fails loudly under
   `ON_ERROR_STOP=1` (N2).

```sh
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" \
  -f restore-db-properties.sql > apply-db-properties.sql
psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -f apply-db-properties.sql
```

<!-- openlup-sql: restore-db-properties -->
```sql
SELECT $$DO $db$
DECLARE
  v_role oid;
  v_managed text;
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  FOR v_role IN
    SELECT DISTINCT acl.grantee
    FROM pg_catalog.pg_database d,
    LATERAL pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) AS acl
    WHERE d.datname = current_database()
      AND acl.grantee <> 0::oid
  LOOP
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM %I', current_database(), pg_catalog.pg_get_userbyid(v_role));
  END LOOP;
  EXECUTE format('ALTER DATABASE %I RESET ALL', current_database());
  FOREACH v_managed IN ARRAY ARRAY[
    'postgres', 'anon', 'authenticated', 'service_role',
    'authenticator', 'supabase_auth_admin', 'openlup_mcp_reader',
    'openlup_channel_purchase_writer'
  ] LOOP
    EXECUTE format('ALTER ROLE %I RESET ALL', v_managed);
    EXECUTE format('ALTER ROLE %I IN DATABASE %I RESET ALL', v_managed, current_database());
  END LOOP;
END $db$;$$
UNION ALL
SELECT statement
FROM (
  SELECT
    format(
      'DO %L;',
      format(
        'BEGIN EXECUTE %L || pg_catalog.quote_ident(current_database()) || %L; END;',
        format('GRANT %s ON DATABASE ', acl.privilege_type),
        format(
          ' TO %s%s',
          CASE WHEN acl.grantee = 0::oid THEN 'PUBLIC' ELSE pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) END,
          CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END
        )
      )
    ) AS statement
  FROM pg_catalog.pg_database d,
  LATERAL pg_catalog.aclexplode(COALESCE(d.datacl, pg_catalog.acldefault('d', d.datdba))) AS acl
  WHERE d.datname = current_database()
  ORDER BY acl.grantee, acl.privilege_type
) grants
UNION ALL
SELECT statement
FROM (
  SELECT
    CASE
      WHEN s.setdatabase = 0::oid THEN
        format(
          'ALTER ROLE %I SET %I TO %s;',
          pg_catalog.pg_get_userbyid(s.setrole),
          left(cfg, strpos(cfg, '=') - 1),
          CASE
            WHEN lower(left(cfg, strpos(cfg, '=') - 1)) IN (
              'local_preload_libraries', 'search_path', 'session_preload_libraries',
              'shared_preload_libraries', 'temp_tablespaces'
            ) AND substr(cfg, strpos(cfg, '=') + 1) <> ''
              THEN substr(cfg, strpos(cfg, '=') + 1)
            ELSE pg_catalog.quote_literal(substr(cfg, strpos(cfg, '=') + 1))
          END
        )
      WHEN d.datname = current_database() THEN
        format(
          'DO %L;',
          format(
            'BEGIN EXECUTE %L || pg_catalog.quote_ident(current_database()) || %L; END;',
            CASE WHEN s.setrole = 0::oid
              THEN 'ALTER DATABASE '
              ELSE 'ALTER ROLE ' || pg_catalog.quote_ident(pg_catalog.pg_get_userbyid(s.setrole)) || ' IN DATABASE '
            END,
            format(
              ' SET %I TO %s',
              left(cfg, strpos(cfg, '=') - 1),
              CASE
                WHEN lower(left(cfg, strpos(cfg, '=') - 1)) IN (
                  'local_preload_libraries', 'search_path', 'session_preload_libraries',
                  'shared_preload_libraries', 'temp_tablespaces'
                ) AND substr(cfg, strpos(cfg, '=') + 1) <> ''
                  THEN substr(cfg, strpos(cfg, '=') + 1)
                ELSE pg_catalog.quote_literal(substr(cfg, strpos(cfg, '=') + 1))
              END
            )
          )
        )
      ELSE
        format(
          'ALTER ROLE %I IN DATABASE %I SET %I TO %s;',
          pg_catalog.pg_get_userbyid(s.setrole),
          COALESCE(d.datname, '<missing-db-oid:' || s.setdatabase::text || '>'),
          left(cfg, strpos(cfg, '=') - 1),
          CASE
            WHEN lower(left(cfg, strpos(cfg, '=') - 1)) IN (
              'local_preload_libraries', 'search_path', 'session_preload_libraries',
              'shared_preload_libraries', 'temp_tablespaces'
            ) AND substr(cfg, strpos(cfg, '=') + 1) <> ''
              THEN substr(cfg, strpos(cfg, '=') + 1)
            ELSE pg_catalog.quote_literal(substr(cfg, strpos(cfg, '=') + 1))
          END
        )
    END AS statement
  FROM pg_catalog.pg_db_role_setting s
  LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
  LEFT JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
  CROSS JOIN LATERAL unnest(s.setconfig) AS cfg
  WHERE d.datname = current_database()
     OR r.rolname IN (
       'postgres', 'anon', 'authenticated', 'service_role',
       'authenticator', 'supabase_auth_admin', 'openlup_mcp_reader',
       'openlup_channel_purchase_writer'
     )
  ORDER BY s.setdatabase, s.setrole, cfg
) settings;
```

6. **Apply Auth host grants:** Connect as `supabase_auth_admin` and apply
   `auth-host-grants`.
7. **Verify catalogue and row-count parity across every user schema:** Run the
   two exact parity queries below (`restore-catalogue-snapshot.sql` and
   `restore-row-counts.sql`) against the source (passing the same
   `-v excluded_schemas="..."` list as `pg_dump`) and against the target
   (passing `-v excluded_schemas=""` so every schema on the target except
   `pg_catalog`, `information_schema`, `pg_toast`, and `pg_temp_*` /
   `pg_toast_temp_*` is covered, with no schema allowlist — including schema
   owners and schema ACLs, database creation properties (`encoding`,
   `datcollate`, `datctype`, `datlocprovider`, `datlocale`/`daticulocale`, and
   `datcollversion`), database owner, `datacl`, database `pg_db_role_setting`,
   managed-role globals (`rolinherit`, `rolcanlogin`, `rolconnlimit`,
   `rolvaliduntil`, every `pg_db_role_setting` row for each managed role across
   any database including `0`, and `rolbypassrls` reported in `ROLE_BYPASSRLS`
   and verified `false` for every managed role on the target rather than equal
   to the source), and `pg_extension` name, schema, owner, and version; row
   counts include materialized views without refreshing them). Run
   `restore-catalogue-snapshot.sql` on the target as `postgres` **before**
   step 8/9 (before adding target-only bypass policies). Run
   `restore-row-counts.sql` on the target before step 8 when a `BYPASSRLS`
   role is available, or as `postgres` after step 9
   (`apply_bypass_policies(true)`) on a managed target without `BYPASSRLS`
   (accounting only for `openlup_admin.bypass_role`). **A restore whose parity
   differs from the source is a failed restore: discard and recreate the
   target.**

```sh
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -v excluded_schemas="storage realtime _realtime supabase_functions vault pgsodium cron net graphql graphql_public" \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" \
  -f restore-catalogue-snapshot.sql > source-catalogue.txt
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -v excluded_schemas="" \
  -U postgres -d postgres \
  -f restore-catalogue-snapshot.sql > target-catalogue.txt
awk '/^ROLE_BYPASSRLS$/{exit} {print}' source-catalogue.txt > source-catalogue-eq.txt
awk '/^ROLE_BYPASSRLS$/{exit} {print}' target-catalogue.txt > target-catalogue-eq.txt
diff -u source-catalogue-eq.txt target-catalogue-eq.txt
awk '/^ROLE_BYPASSRLS$/{in_sec=1;next} in_sec{count++; if($0 !~ /\|f$/){print; bad=1}} END{if(count != 8 || bad) exit 1}' target-catalogue.txt

psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -v excluded_schemas="storage realtime _realtime supabase_functions vault pgsodium cron net graphql graphql_public" \
  -h "$SOURCE_HOST" -U "$SOURCE_SUPERUSER" -d "$SOURCE_DB" \
  -f restore-row-counts.sql > source-row-counts.txt
psql -X -q -t -A -v ON_ERROR_STOP=1 \
  -v excluded_schemas="" \
  -U postgres -d postgres \
  -f restore-row-counts.sql > target-row-counts.txt
diff -u source-row-counts.txt target-row-counts.txt
```

<!-- openlup-sql: restore-catalogue-snapshot -->
```sql
SELECT 'POLICIES';
SELECT n.nspname, c.relname, p.polname, p.polpermissive, p.polcmd,
       (SELECT array_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END ORDER BY r) FROM unnest(p.polroles) r),
       pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)
FROM pg_catalog.pg_policy p
JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
ORDER BY 1, 2, 3;
SELECT 'OWNERS_SCHEMA';
SELECT n.nspname, pg_get_userbyid(n.nspowner)
FROM pg_catalog.pg_namespace n
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
ORDER BY 1;
SELECT 'OWNERS_REL';
SELECT n.nspname, c.relkind, c.relname, pg_get_userbyid(c.relowner), c.relrowsecurity, c.relforcerowsecurity
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'OWNERS_PROC';
SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), pg_get_userbyid(p.proowner)
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'OWNERS_TYPE';
SELECT n.nspname, t.typname, t.typtype, pg_get_userbyid(t.typowner)
FROM pg_catalog.pg_type t
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE t.typtype IN ('c', 'd', 'e', 'r', 'm')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'ACL_SCHEMA';
SELECT n.nspname, (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a)
FROM pg_catalog.pg_namespace n
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
ORDER BY 1;
SELECT 'ACL_REL';
SELECT n.nspname, c.relkind, c.relname,
       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner))) a)
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'ACL_COL';
SELECT n.nspname, c.relname, a.attname, (SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(a.attacl) x)
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND a.attacl IS NOT NULL
ORDER BY 1, 2, 3;
SELECT 'ACL_PROC';
SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),
       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(p.proacl, acldefault('f', p.proowner))) a)
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'ACL_TYPE';
SELECT n.nspname, t.typname, t.typtype,
       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(t.typacl, acldefault('T', t.typowner))) a)
FROM pg_catalog.pg_type t
JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
WHERE t.typtype IN ('c', 'd', 'e', 'r', 'm')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
  AND left(n.nspname, 8) <> 'pg_temp_'
  AND left(n.nspname, 14) <> 'pg_toast_temp_'
  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')
ORDER BY 1, 2, 3;
SELECT 'ACL_DEFAULT';
SELECT COALESCE(n.nspname, '<global>'), pg_get_userbyid(d.defaclrole), d.defaclobjtype,
       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(d.defaclacl) a)
FROM pg_catalog.pg_default_acl d
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
WHERE d.defaclnamespace = 0
   OR (
     n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
     AND NOT (n.nspname = ANY(pg_catalog.string_to_array(:'excluded_schemas', ' ')))
     AND left(n.nspname, 8) <> 'pg_temp_'
     AND left(n.nspname, 14) <> 'pg_toast_temp_'
   )
ORDER BY 1, 2, 3;
SELECT 'MEMBERSHIPS';
SELECT r.rolname, m.rolname, g.rolname, am.admin_option, am.inherit_option, am.set_option
FROM pg_catalog.pg_auth_members am
JOIN pg_catalog.pg_roles r ON r.oid = am.roleid
JOIN pg_catalog.pg_roles m ON m.oid = am.member
JOIN pg_catalog.pg_roles g ON g.oid = am.grantor
WHERE NOT (left(r.rolname, 3) = 'pg_' AND left(m.rolname, 3) = 'pg_')
ORDER BY 1, 2, 3;
SELECT 'DATABASE_CREATION';
SELECT pg_catalog.pg_encoding_to_char(d.encoding),
       d.datcollate,
       d.datctype,
       d.datlocprovider,
       COALESCE(pg_catalog.to_jsonb(d)->>'datlocale', pg_catalog.to_jsonb(d)->>'daticulocale', ''),
       COALESCE(d.datcollversion, '')
FROM pg_catalog.pg_database d
WHERE d.datname = current_database();
SELECT 'DATABASE';
SELECT pg_get_userbyid(d.datdba),
       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(d.datacl, acldefault('d', d.datdba))) a)
FROM pg_catalog.pg_database d
WHERE d.datname = current_database();
SELECT 'DB_SETTINGS';
SELECT CASE WHEN s.setrole = 0 THEN '<all>' ELSE pg_get_userbyid(s.setrole) END,
       cfg
FROM pg_catalog.pg_db_role_setting s
JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase,
LATERAL unnest(s.setconfig) AS cfg
WHERE d.datname = current_database()
ORDER BY 1, 2;
SELECT 'ROLES';
SELECT r.rolname,
       r.rolinherit,
       r.rolcanlogin,
       r.rolconnlimit,
       CASE
         WHEN r.rolvaliduntil IS NULL THEN ''
         WHEN r.rolvaliduntil IN ('infinity'::timestamptz, '-infinity'::timestamptz) THEN r.rolvaliduntil::text
         ELSE to_char(r.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
       END
FROM pg_catalog.pg_roles r
WHERE r.rolname IN (
  'postgres', 'anon', 'authenticated', 'service_role',
  'authenticator', 'supabase_auth_admin', 'openlup_mcp_reader',
  'openlup_channel_purchase_writer'
)
ORDER BY 1;
SELECT 'ROLE_SETTINGS';
SELECT r.rolname,
       CASE
         WHEN s.setdatabase = 0 THEN '<all>'
         WHEN d.datname = current_database() THEN '<current>'
         ELSE COALESCE(d.datname, '<oid:' || s.setdatabase::text || '>')
       END,
       cfg
FROM pg_catalog.pg_db_role_setting s
JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
LEFT JOIN pg_catalog.pg_database d ON d.oid = s.setdatabase
CROSS JOIN LATERAL unnest(s.setconfig) AS cfg
WHERE r.rolname IN (
  'postgres', 'anon', 'authenticated', 'service_role',
  'authenticator', 'supabase_auth_admin', 'openlup_mcp_reader',
  'openlup_channel_purchase_writer'
)
ORDER BY 1, 2, 3;
SELECT 'EXTENSIONS';
SELECT e.extname, n.nspname, pg_get_userbyid(e.extowner), e.extversion
FROM pg_catalog.pg_extension e
JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
ORDER BY 1;
SELECT 'ROLE_BYPASSRLS';
SELECT r.rolname, r.rolbypassrls
FROM pg_catalog.pg_roles r
WHERE r.rolname IN (
  'postgres', 'anon', 'authenticated', 'service_role',
  'authenticator', 'supabase_auth_admin', 'openlup_mcp_reader',
  'openlup_channel_purchase_writer'
)
ORDER BY 1;
```

<!-- openlup-sql: restore-row-counts -->
```sql
CREATE TEMP TABLE _parity_excluded (nspname text);
INSERT INTO _parity_excluded (nspname)
SELECT unnest(pg_catalog.string_to_array(:'excluded_schemas', ' '));

CREATE TEMP TABLE _row_counts (rel text PRIMARY KEY, cnt text NOT NULL);
DO $$
DECLARE
  v_rec record;
  v_cnt bigint;
BEGIN
  FOR v_rec IN
    SELECT n.nspname, c.relname, c.relkind, c.relispopulated
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
      AND NOT EXISTS (SELECT 1 FROM _parity_excluded e WHERE e.nspname = n.nspname)
      AND left(n.nspname, 8) <> 'pg_temp_'
      AND left(n.nspname, 14) <> 'pg_toast_temp_'
      AND c.relkind IN ('r', 'p', 'm')
      AND NOT c.relispartition
    ORDER BY n.nspname, c.relname
  LOOP
    IF v_rec.relkind = 'm' AND NOT v_rec.relispopulated THEN
      INSERT INTO _row_counts (rel, cnt)
      VALUES (format('%I.%I', v_rec.nspname, v_rec.relname), 'unpopulated');
    ELSE
      EXECUTE format('SELECT count(*) FROM %I.%I', v_rec.nspname, v_rec.relname) INTO v_cnt;
      INSERT INTO _row_counts (rel, cnt)
      VALUES (format('%I.%I', v_rec.nspname, v_rec.relname), v_cnt::text);
    END IF;
  END LOOP;
END $$;
SELECT rel || '=' || cnt FROM _row_counts ORDER BY rel;
```

8. **Populate `openlup_admin.bypass_role`:** Connect as `postgres`. If the
   source database did not already include `openlup_admin`, apply
   `bypass-policies` now; otherwise insert the administrative roles into the
   restored empty `openlup_admin.bypass_role` table:

```sql
INSERT INTO openlup_admin.bypass_role (role)
VALUES ('service_role'::regrole), ('postgres'::regrole)
ON CONFLICT DO NOTHING;
```

9. **Apply and verify bypass policies, then reload PostgREST:** Connect as
   `postgres` and run:

```sql
SELECT openlup_admin.apply_bypass_policies(true);
SELECT openlup_admin.apply_bypass_policies(false);
NOTIFY pgrst, 'reload schema';
```

### Subsequent logical dumps on the target

Back up with the provider's backups; a complete logical dump needs a role that
bypasses row security, which the target administrator is not.

## Parity checklist

Before routing production traffic to standalone PostgreSQL, PostgREST, and
Supabase Auth, verify parity across the gateway, services, and operational
controls that a hosted project previously bundled:

- **`apikey` enforcement:** Enforce any expected `apikey` header at the reverse
  proxy or API gateway; standalone PostgREST and Auth do not require a gateway
  API key on their own.
- **CORS:** Configure allowed origins, methods, headers, credentials, and
  preflight responses at the gateway (and Auth/PostgREST where exposed) to
  match storefront and admin origins.
- **PostgREST `max_rows`:** Set `PGRST_DB_MAX_ROWS` explicitly so unpaginated
  queries match your hosted cap instead of returning unbounded result sets.
- **Search path:** Align `PGRST_DB_EXTRA_SEARCH_PATH` and role `search_path`
  settings (`postgres` with `public, extensions`, `supabase_auth_admin` with
  `auth`).
- **Pool:** Size `PGRST_DB_POOL`, `PGRST_DB_POOL_ACQUISITION_TIMEOUT`, and
  Auth's database connection pool (`GOTRUE_DB_MAX_POOL_SIZE`) for your
  workload.
- **Schemas:** Restrict `PGRST_DB_SCHEMAS` to `public` (never expose
  `openlup_admin`, `private`, `auth`, or `supabase_migrations`).
- **Path prefixes:** Route `/rest/v1/*` to PostgREST and `/auth/v1/*` to
  Supabase Auth at the reverse proxy if clients expect standard prefixed paths.
- **Auth external URL:** Set `API_EXTERNAL_URL` to the public base URL used in
  verification links, OAuth callbacks, and redirects.
- **Rate limits including OTP:** Configure Auth rate limits for signup,
  verification, token refresh, email, SMS, and OTP flows alongside edge rate
  limits.
- **Redirects:** Configure `GOTRUE_URI_ALLOW_LIST` with every allowed
  post-auth redirect target.
- **Site URL:** Set `GOTRUE_SITE_URL` to the canonical application origin.
- **Send-email hook:** Configure `GOTRUE_HOOK_SEND_EMAIL_ENABLED`,
  `GOTRUE_HOOK_SEND_EMAIL_URI`, and `GOTRUE_HOOK_SEND_EMAIL_SECRETS` if auth
  emails route through your application hook.
- **SMTP:** Configure SMTP host, port, credentials, and sender identity if Auth
  delivers mail directly or falls back from the send-email hook.
- **Issuer:** Align `GOTRUE_JWT_ISSUER` (the `iss` claim) with PostgREST and
  server-side token verification.
- **Signing keys:** Share the JWT signing secret or asymmetric JWKS key set
  across Auth, PostgREST, and server runtime, with a documented rotation path.
- **Token rotation:** Enable refresh token rotation and set the refresh token
  reuse interval in Auth.
- **MFA secrets:** Configure Auth MFA factor settings and encryption keys when
  multi-factor authentication is enabled.
- **Session storage key:** Confirm client session storage keys when changing
  the auth base URL so browser sessions migrate or re-authenticate cleanly.
- **Schema reload:** Keep `PGRST_DB_CHANNEL=pgrst` active and issue
  `NOTIFY pgrst, 'reload schema';` after every schema or policy migration.
- **Connection budget:** Partition PostgreSQL `max_connections` across
  PostgREST, Auth, server runtime, background jobs, migrations, and emergency
  admin headroom.
- **Backups:** Enable automated provider snapshots / point-in-time recovery and
  regularly test restores; back up with the provider's backups, because a
  complete logical dump needs a role that bypasses row security, which the
  target administrator is not.
- **Logs:** Collect structured logs from PostgreSQL, PostgREST, Auth, and the
  reverse proxy with retention controls and secret/PII redaction.
- **Alerts:** Alert on connection exhaustion, backup failures, Auth/PostgREST
  health or 5xx spikes, and `openlup_admin.apply_bypass_policies(false)`
  failures.
- **Dashboard workflows:** Replace hosted dashboard tasks (user lookup, SQL
  inspection, role/secret rotation, log inspection) with audited CLI runbooks.
- **CI tied to a project reference:** Replace CI jobs that depend on a hosted
  project reference (linked migrations, type generation, remote deploys) with
  direct PostgreSQL workflows and `--database-url` verification against
  disposable empty databases.

## First target: Cloud SQL and Cloud Storage

This section records operational configuration notes for operators who choose
Google Cloud SQL for PostgreSQL and Google Cloud Storage as a first
plain-PostgreSQL deployment target. It is **not** a support claim and does not
make Cloud SQL or Cloud Storage an officially supported installation profile
under the [install support policy](https://github.com/openlup/openlup/blob/openlup-core-v1.5.1/.github/INSTALL_SUPPORT_POLICY.md).

- **Edition:** Cloud SQL Enterprise or Enterprise Plus (standard PostgreSQL
  wire protocol; neither edition grants `SUPERUSER`).
- **Major version:** PostgreSQL 17, matching the managed chain verified by
  `scripts/public-ci-managed-services.mjs`.
- **Administrator attributes:** Cloud SQL's `postgres` role inherits
  `cloudsqlsuperuser`, which provides `LOGIN`, `CREATEROLE`, and `CREATEDB`
  without `SUPERUSER`, `REPLICATION`, or `BYPASSRLS` (`f, f, f`). Against a
  fresh empty Cloud SQL database, skip `host-provided`; to verify with
  `node scripts/public-ci-managed-services.mjs --database-url <admin-url>`, run
  it before creating any user object or extension (the runner refuses any user
  object or existing bootstrap roles before running another statement and
  installs `pg_trgm` in `public` itself). For manual replay, run
  `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;` as `postgres`
  and assert `rolsuper`, `rolreplication`, and `rolbypassrls` are `false`
  before applying `bootstrap-roles`.
- **Connector:** Route runtime services (`authenticator`, `supabase_auth_admin`,
  server runtime) and administrative sessions through the Cloud SQL Auth Proxy
  or Private IP / Private Service Connect with TLS enforced.
- **XML endpoint:** Use Cloud Storage's S3-compatible XML API endpoint for the
  `@openlup/platform` `s3` blob adapter: set
  `BLOB_S3_ENDPOINT=https://storage.googleapis.com`, `BLOB_S3_BUCKET=<bucket>`,
  and `BLOB_S3_REGION=auto` (or the bucket's region); set
  `BLOB_S3_FORCE_PATH_STYLE=true` when path-style addressing is required.
- **HMAC keys:** Create a dedicated service-account HMAC key pair scoped to the
  target bucket and pass it via `BLOB_S3_ACCESS_KEY_ID` and
  `BLOB_S3_SECRET_ACCESS_KEY` (avoid user-account HMAC keys).
- **`BLOB_S3_CHECKSUMS`:** Set `BLOB_S3_CHECKSUMS=when_required` so direct S3
  client calls use `WHEN_REQUIRED` checksum calculation and validation
  compatible with the Cloud Storage XML API (presigned uploads already force
  `WHEN_REQUIRED`).
- **Bucket CORS:** Configure a CORS policy on the Cloud Storage bucket for your
  storefront and admin origins allowing the methods (`GET`, `HEAD`, `PUT`) and
  headers (such as `Content-Type`) required by signed reads and signed browser
  uploads. Do not list `OPTIONS`; Cloud Storage answers the preflight itself and
  matches the requested method.
