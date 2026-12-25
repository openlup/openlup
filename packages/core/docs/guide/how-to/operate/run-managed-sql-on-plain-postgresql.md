# Run managed SQL on plain PostgreSQL

Run the OpenLup managed SQL migration chain on a plain PostgreSQL 17 server
without granting `SUPERUSER`, `REPLICATION`, or `BYPASSRLS` to the database
administrator role.

This page defines the four executable SQL blocks that prepare a plain
PostgreSQL host, configure non-superuser service roles, add host-level grants
after Supabase Auth migrations, and maintain explicit row-security bypass
policies for administrative roles.

Use the replay, service checks and [managed-dump restore](#restore-a-managed-dump)
to evaluate your own deployment on plain PostgreSQL. The managed-services CI
lane runs these checks on disposable PostgreSQL 17 and exercises Auth and
PostgREST. Use the [Cloud SQL replay profile](#first-target-cloud-sql-and-cloud-storage)
for Cloud SQL role grants and the [Amazon RDS replay profile](#amazon-rds) for
RDS administrator row security. Configure and verify your
[storage binding](self-host.md#supply-configuration-and-storage) separately.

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
Otherwise it installs `pg_trgm` in `public`, creates or updates the `postgres`
administrator role with `LOGIN`, `CREATEROLE`, and `CREATEDB` — without
`SUPERUSER`, `REPLICATION`, or `BYPASSRLS` — and makes `postgres` the owner of
the target database.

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

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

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
  EXECUTE format(
    'REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC, anon, authenticated, openlup_mcp_reader',
    current_database()
  );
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
   `search_path=auth`. The resulting `auth.schema_migrations` versions must equal
   the `migrationVersions` inventory pinned with that image digest in
   `config/ci-images.json`; the managed-services lane checks this on every run.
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

Move an existing managed-Supabase PostgreSQL 17 database onto plain
PostgreSQL 17 using one canonical `pg_dump` archive, single-pass `pg_restore`,
and dump-diff parity.

### Variables and refusal preconditions

The shell commands in this section are **Bash** commands. Run them as one Bash script that starts with the Step 1 setup block, never interactively: `set -euo pipefail` and the `fail` helper stop the sequence at the first failed command and print only a fixed step name and exit status.

- `SOURCE_SERVICE` / `TARGET_SERVICE`: libpq service names (`pg_service.conf` entries) for a superuser or `BYPASSRLS` source role, and for the non-superuser `postgres` role (`CREATEROLE`, `CREATEDB`) on the empty target database. Each entry sets `host`, `port`, `dbname`, `user` and `sslmode`, never a password, and lives in the default service file (`~/.pg_service.conf` or `$PGSYSCONFDIR/pg_service.conf`). Keep the passwords in a regular `PGPASSFILE` with mode `0600`, export it only inside this script, unset `PGPASSWORD` and `PGSERVICEFILE`, and keep shell tracing off. The runner checks refuse unless `PGPASSFILE` is a regular file with mode `0600` (`restore_passfile_invalid`) and clear inherited `PGPASSWORD` and `PGSERVICEFILE` for their clients. Every command passes only the selector `"service=$SOURCE_SERVICE"` or `"service=$TARGET_SERVICE"` and runs non-interactively (`-w`), so it fails instead of prompting when a credential is missing. A `BYPASSRLS` source role that is not a superuser must also be able to `SET ROLE` to the owner of every selected ordinary table (including leaf partitions) with `FORCE ROW LEVEL SECURITY` (for example `postgres` for tables in `private`; partitioned parent tables hold no rows and are not digested, so they need no assumable owner); otherwise the restore refuses before writing to the target.
- `ADOPTER_ROLES`: optional comma-separated adopter roles beyond the OpenLup managed set (`postgres`, `anon`, `authenticated`, `service_role`, `authenticator`, `supabase_auth_admin`, `openlup_mcp_reader`, `openlup_channel_purchase_writer`). An adopter whose migration names the guarded non-login writer role differently substitutes that role name in place of `openlup_channel_purchase_writer` in the commands below.
- Target Auth image: the `managed-services-auth` digest pinned in `config/ci-images.json` of the OpenLup checkout that runs the checks, or a digest qualified under [Qualify an Auth image](#qualify-an-auth-image). Its `migrationVersions` list is the reference for every Auth ledger check below.
- `COLLATION_VERSION_DELTA`: optional `<source-version>:<target-version>` that declares one ordered database collation version change for this restore, for example when the target image ships a newer ICU or glibc. Leave it unset to require equal stored versions. The value is two distinct, nonempty opaque versions separated by one `:`, with no whitespace, wildcards or ranges; copy them from the `datcollversion` values the property check prints. An empty, malformed, equal-ended, reversed or stale declaration refuses. Neither provider profile implies a delta. Declare one only after [Rehearse a collation version change](#rehearse-a-collation-version-change) passes on the same source and target builds.
- `SELECTION`: Bash array built as `SELECTION=(--schema=public --schema=private --schema=auth --schema=supabase_migrations --schema=openlup_admin)` — append `--schema=extensions` only when `pg_trgm` resides in `extensions`, append `--extension=pg_trgm` only when the source has `pg_trgm` installed, and append one array element per adopter-owned schema (for example `SELECTION+=(--schema='adopter app')`, or `--schema='"My*Schema"'` when double-quoting uppercase, wildcard, or quote characters for `pg_dump`). Always expand it as `"${SELECTION[@]}"` (never store flags in an unquoted scalar) identically for transport and schema-only parity dumps.

Stop before writing to the target if any refusal holds: PG major version on source or target is not `17`; source has any non-`pg_*` role outside the managed set plus `ADOPTER_ROLES` (excluding an unreferenced bootstrap superuser), any role referenced by a `pg_shdepend` row of the source database (owner, ACL, policy, initial privilege, any `deptype`) that is not listed, bootstrap-created, or predefined (`pg_*`), any unlisted owner or ACL/`DEFAULT ACL` grantee referenced anywhere in `source.dump` (including entries the restore list drops), any `pg_inherits` edge between a selected relation and a non-selected relation, any `pg_auth_members` edge with one listed endpoint and one unlisted non-`pg_*` endpoint, any membership between `postgres` and another listed role outside the `bootstrap-roles` edges and PG 17's auto-created creator `ADMIN` row, any source database ACL (`datacl`) entry whose grantor is not the database owner or whose grantee (other than `PUBLIC`) or grantor is not a listed role, any extension outside `{plpgsql, pg_trgm}`, `pg_trgm` outside `public`/`extensions` or not owned by `postgres`, a source `pg_trgm` `VERSION` the target cannot install, any event trigger, or a selected ordinary table (including a leaf partition) with `FORCE ROW LEVEL SECURITY` whose owner the source connection cannot assume; target is non-empty (any row with `oid >= 16384` in the user object catalogues); target `postgres` holds `SUPERUSER`, `REPLICATION`, or `BYPASSRLS`; or the database property check refuses. That check compares the six `pg_database` creation properties (`encoding`, `datlocprovider`, `datlocale`, `datcollate`, `datctype`, `daticurules`, read as one `row_to_json` record with no `COALESCE` so `NULL` and `''` differ) exactly (`restore_db_property_mismatch`). It requires each side's stored `datcollversion` to equal that side's `pg_database_collation_actual_version` (`restore_db_collation_version_mismatch` names the side and both values; two `NULL` values pass where PostgreSQL reports no version). It then requires equal stored versions when `COLLATION_VERSION_DELTA` is unset (`restore_db_property_mismatch`), or exactly the declared ordered pair when it is set (`restore_db_collation_delta_mismatch`). A malformed declaration refuses before any database work (`restore_db_collation_delta_invalid`). Never resolve a version refusal with `ALTER DATABASE ... REFRESH COLLATION VERSION` during a restore: re-observe both databases, recreate the target with the exact creation properties, or resolve stale metadata with your DBA and rehearse again. When a managed provider forbids SQL `CREATE DATABASE ... TEMPLATE template0`, a property mismatch remains a hard refusal: recreate the target database through the provider's console or API before retrying. The Auth ledger checks also refuse before any target preparation: the fenced source `auth.schema_migrations` ledger is missing, empty, unreadable or malformed (`restore_auth_ledger_unavailable`); the pin has no valid inventory (`restore_auth_inventory_invalid`); it names an ID the target Auth digest does not know (`restore_auth_unknown_migration`, except the seven pre-squash IDs `20171026211738` to `20180125194653` described under [Qualify an Auth image](#qualify-an-auth-image)); it lacks an earlier migration of that digest at or below the source head (`restore_auth_migration_gap`); the stock CI restore finds pending migrations, which operators gate through the Step 2 rehearsal instead (`restore_auth_pending_unrehearsed`); or the ledger or fence changed during capture (`restore_auth_source_changed`, which needs a new fenced read, capture and recheck). A refusal that occurs before the first target write leaves the target untouched and does not require discarding it.

### Capture, restore, and verify

1. **Freeze and capture source.** Before changing source access, run the database property check from an OpenLup source checkout on the source alone. It also validates `COLLATION_VERSION_DELTA` and its source endpoint, so a stale source or a malformed declaration stops here. Then record the pre-fence database ACL and settings: the writer fence below changes them, and the target must receive the source's values from before the fence:

```bash
set -euo pipefail
set +x
unset PGPASSWORD PGSERVICEFILE
export PGPASSFILE="$PWD/restore.pgpass" # regular file, mode 0600; never print it
fail() { local status=$?; echo "restore_step_failed: $1 (exit $status)" >&2; exit 1; }
[[ -f "$PGPASSFILE" && ! -L "$PGPASSFILE" && "$(stat -c %a "$PGPASSFILE" 2>/dev/null || stat -f %Lp "$PGPASSFILE")" == 600 ]] || fail "passfile check"
node scripts/public-ci-managed-services.mjs --check=database-properties --source-service="$SOURCE_SERVICE" ${COLLATION_VERSION_DELTA+"--collation-version-delta=$COLLATION_VERSION_DELTA"} > source.db-observation.json || fail "source property check"
# Pre-fence database ACL and settings; Step 2 replays these, never the fenced values.
pg_dump -w --schema-only --create --format=plain --encoding=UTF8 --no-publications --no-subscriptions --schema=public "service=$SOURCE_SERVICE" > source.prefence.sql 2>/dev/null || fail "pre-fence database capture"
psql -XAtw "service=$SOURCE_SERVICE" -c "SELECT coalesce(d.datacl::text, '') FROM pg_catalog.pg_database d WHERE d.datname = current_database();" > source.prefence.datacl 2>/dev/null || fail "pre-fence datacl capture"
```

   Now establish the writer fence. As the source administrator, revoke `CONNECT` on the source database from `PUBLIC` and from every application, Auth and `authenticator` role, keeping only the restore role. Stop Auth and its migrator, terminate the remaining sessions of those roles with `pg_terminate_backend`, and confirm that no other client session is connected. A session default such as `default_transaction_read_only` is not a fence: a writer can reconnect and override it. Keep the fence in place until the Auth ledger recheck below passes. If you cannot show that it held throughout (the source restarted, a session reappeared, or a grant came back), discard the capture and start again. The fence is a temporary source change, not source state: lift it on the source afterwards by restoring the `source.prefence.sql` and `source.prefence.datacl` values.

   Then run `REFRESH MATERIALIZED VIEW <schema>.<mv>;` on every populated materialized view in the selected schemas, record installed extensions `(extname, extversion, schema)`, query the source catalogues once (returning exact identifiers and `pg_namespace.oid` as JSON) to plan which listed roles own an object in a schema owned by another role and whether the source schema ACL grants that role `CREATE` directly, and capture the transport archive plus UTF-8 schema and globals parity baselines with the same pinned PostgreSQL 17 client (a hosted source already carries the `auth-host-grants` privileges, so they come through in the dump):

```bash
# Bash: append one array element per adopter-owned schema (for example --schema='adopter app').
SELECTION=(--schema=public --schema=private --schema=auth --schema=supabase_migrations --schema=openlup_admin)
PG_TRGM_SCHEMA="$(psql -XAtw "service=$SOURCE_SERVICE" -c "SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm';" 2>/dev/null)" || fail "pg_trgm schema read"
if [[ "$PG_TRGM_SCHEMA" == "extensions" ]]; then SELECTION+=(--schema=extensions); fi
if [[ -n "$PG_TRGM_SCHEMA" ]]; then SELECTION+=(--extension=pg_trgm); fi
# The writer fence holds from here until the recheck below passes.
node scripts/public-ci-managed-services.mjs --check=auth-ledger --source-service="$SOURCE_SERVICE" > auth-ledger.json || fail "source Auth ledger admission"
pg_dump -w --format=custom --no-publications --no-subscriptions "${SELECTION[@]}" "service=$SOURCE_SERVICE" > source.dump 2>/dev/null || fail "transport archive capture"
pg_dump -w --schema-only --create --format=plain --encoding=UTF8 --no-publications --no-subscriptions "${SELECTION[@]}" "service=$SOURCE_SERVICE" > source.schema.sql 2>/dev/null || fail "schema baseline capture"
pg_dumpall -w --globals-only --no-role-passwords --encoding=UTF8 -d "service=$SOURCE_SERVICE" > source.globals.sql 2>/dev/null || fail "globals baseline capture"
node scripts/public-ci-managed-services.mjs --check=auth-ledger --source-service="$SOURCE_SERVICE" --admitted=auth-ledger.json > auth-ledger.recheck.json || fail "source Auth ledger recheck"
```

   The first Auth ledger check reads the source ledger inside `BEGIN READ ONLY`, admits it against the pin's `migrationVersions`, and records the pin with its exact inventory, the source service and server connection, the source head, pending migrations, versions and full-row digests in `auth-ledger.json`. Both reads require no other client session on the source database. The recheck after capture must use the same service and reach the same server connection, and must report the same ledger; it recomputes head and pending from the current pin and refuses inconsistent saved evidence. Prepare the target only after both pass with the fence held throughout. A saved `auth-ledger.json` is reference evidence for this capture only: a changed source, fence, archive or pin needs a fresh fenced read, capture and recheck. Every Auth ledger and database property check first sets `default_transaction_read_only = on` and `row_security = off` in its own session and reads both back; if the connection does not keep them it refuses with `restore_session_not_read_only` before any other statement. It does not rely on startup options (`PGOPTIONS` or a service's `options`), which a session-mode connection pooler ignores. A transaction-mode pooler does not keep session settings or snapshots; use a direct or session-mode connection.

   Before writing anything to the target, inspect `pg_restore --list source.dump` together with the SQL of every `ACL` and `DEFAULT ACL` entry (`pg_restore -L acl.list -f - source.dump`) across all archive entries including entries the filter drops, refuse any unlisted owner or ACL grantee, and confirm the target can install the source's `pg_trgm` `VERSION`. Filter pre-existing `SCHEMA - auth`, `SCHEMA - public`, and only `EXTENSION - pg_trgm` (keeping `COMMENT - EXTENSION pg_trgm`) into `restore.list`.

2. **Prepare the empty target.** Continue only when `auth-ledger.json` lists no pending Auth migrations. A nonempty `pending` list needs a reviewed disposable restore rehearsal from this same fenced archive with the same qualified Auth digest before the first live target write; carry its exact before and after values into Step 6. Then verify zero catalogue rows with `oid >= 16384`, create the target database from `template0` matching source `ENCODING`, `LOCALE_PROVIDER`, `LC_COLLATE`/`LC_CTYPE` (or `LOCALE`), `ICU_LOCALE`, and `ICU_RULES` (emitting explicit `''` values whenever the source column is `''` and omitting only `NULL`). Run the two-sided property check before any target write: immediately after you create the target, or first on a pre-created target. Keep its output as the admitted observations:

```bash
node -e 'process.exit(JSON.parse(require("node:fs").readFileSync("auth-ledger.json", "utf8")).pending.length === 0 ? 0 : 1)' || fail "pending Auth migrations need the reviewed rehearsal"
node scripts/public-ci-managed-services.mjs --check=database-properties --source-service="$SOURCE_SERVICE" --target-service="$TARGET_SERVICE" ${COLLATION_VERSION_DELTA+"--collation-version-delta=$COLLATION_VERSION_DELTA"} > db-observations.json || fail "two-sided property check"
```

   Confirm that the source values in `db-observations.json` equal `source.db-observation.json`, and confirm `postgres` has `rolsuper = f, rolreplication = f, rolbypassrls = f`. Install `pg_trgm` with the source's exact `VERSION` (in `public` here, or in `extensions` after pre-creating `extensions`, refusing loudly if the target cannot install that version), apply `bootstrap-roles` as `postgres`, create `openlup_channel_purchase_writer` and every role in `ADOPTER_ROLES` with their source attributes, `ALTER ROLE ... SET ...` settings, `COMMENT ON ROLE` statements, and non-`bootstrap-roles` listed-role `GRANT <role> TO <role>` memberships replayed in the exact order `pg_dumpall` emitted them (never from sorted comparison text; omitting `SUPERUSER`, `REPLICATION`, and `BYPASSRLS`), replay the exact `ALTER DATABASE ... SET`, `ALTER ROLE ... IN DATABASE ... SET`, `COMMENT ON DATABASE`, and `GRANT`/`REVOKE ... ON DATABASE` statements from the pre-fence `source.prefence.sql` (never from the fenced `source.schema.sql`) with only the database name token replaced (never re-quoted by hand), and then reconcile the target database `datacl` to match `source.prefence.datacl` exactly via minimal `REVOKE`/`GRANT` computed from `aclexplode` on both sides (removing defaults added by `bootstrap-roles` when source removed them).
3. **Single-pass `pg_restore` with `try`/`finally` envelope.** As `postgres` on `"service=$TARGET_SERVICE"`, run these setup steps in order: (a) grant temporary restore memberships (`WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres`) for `openlup_channel_purchase_writer`, every object-owning role in `ADOPTER_ROLES`, and any non-bootstrap schema owner in the source-catalogue plan; (b) for each schema in that plan that needs a temporary `CREATE` grant and is not created by bootstrap (`auth`) or host-provided (`public`), precreate it with its source owner (`CREATE SCHEMA ... AUTHORIZATION <source owner>`, using the envelope's `SET` membership), remove only that schema's `SCHEMA` entry from `restore.list` by its dump ID (the TOC first field, matching `2615 <schema_oid> SCHEMA`), and keep its `ACL` and `COMMENT` entries; (c) grant temporary `CREATE` on each planned schema to each planned role lacking `CREATE` on target (via `SET ROLE <source owner>` when owned by another role):

```sql
GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;
-- Repeat WITH ADMIN FALSE, SET TRUE, INHERIT TRUE for each object-owning role in ADOPTER_ROLES.
-- Precreate each planned non-bootstrap/non-host-provided schema needing temporary CREATE, removing only its SCHEMA dump ID from restore.list:
-- CREATE SCHEMA "<schema>" AUTHORIZATION "<source_owner>";
-- Then grant temporary CREATE on each planned schema where the role lacks CREATE on target:
GRANT CREATE ON SCHEMA public TO openlup_channel_purchase_writer;
```

   Stream one `pg_restore --exit-on-error --no-publications --no-subscriptions` pass keeping owners, ACLs, and `supabase_migrations` (no `--no-owner`, no `--no-privileges`) directly into `psql` without buffering, preloading `pg_trgm` in the same session when `pg_trgm` is pre-installed in `public`:

```bash
set -euo pipefail
{
  printf '%s\n' "SELECT public.similarity('a', 'a');" # omit if pg_trgm is not pre-installed in public
  pg_restore --exit-on-error --no-publications --no-subscriptions -L restore.list -f - source.dump
} 2>/dev/null | psql -v ON_ERROR_STOP=1 -X -q -w "service=$TARGET_SERVICE" >/dev/null 2>&1 || fail "target archive replay"
```

   Immediately after `pg_restore`, revoke every temporary `CREATE` grant that the source schema ACL does not grant directly (and all of them on failure). Keep the temporary restore memberships only through Step 5's target schema-only dump, globals dump, and data-digest captures (so `pg_dump` can lock adopter-owned relations and adopter-owned tables are hashed via `SET ROLE <owner>` without extra grants to `postgres`), then unconditionally revoke every temporary membership from `postgres` in `finally` and verify revocation and the role-safety block afterwards:

```sql
REVOKE CREATE ON SCHEMA public FROM openlup_channel_purchase_writer;
-- After Step 5 target schema dump, globals dump, and data hashing (and always on failure):
REVOKE openlup_channel_purchase_writer FROM postgres GRANTED BY postgres;
-- Revoke every non-source-granted temporary CREATE above, then every temporary ADOPTER_ROLES membership.
```

4. **Post-restore setup.** Because the source already carries `auth-host-grants`, `pg_restore` restores those privileges directly without re-running `auth-host-grants`. As `postgres` (still inside the Step 3 envelope), install `bypass-policies` if `openlup_admin` was absent on source, populate `openlup_admin.bypass_role` with `service_role` and `postgres`, run `SELECT openlup_admin.apply_bypass_policies(true);`, and execute `NOTIFY pgrst, 'reload schema';`. After capturing the Step 5 target dumps and digests and revoking the Step 3 envelope in `finally`, verify zero temporary envelope memberships remain on `postgres` and assert the role-safety block in `supabase/migrations/20261030122000_channel_purchased_source.sql` (lines 18–31) passes.
5. **Verify dump-diff parity and discard on failure.** Before revoking the Step 3 envelope, capture target `pg_dump -w --schema-only --create --format=plain --encoding=UTF8 --no-publications --no-subscriptions "${SELECTION[@]}" "service=$TARGET_SERVICE"`, `pg_dumpall -w --globals-only --no-role-passwords --encoding=UTF8 -d "service=$TARGET_SERVICE"`, and the target data digests with the same pinned PG 17 client; then revoke the envelope in `finally` and verify revocation before accepting parity. After normalizing both schema dumps (stripping banners and `\restrict`/`\unrestrict`, substituting `__DB__` only in database statements, and sorting only ACL, `CREATE POLICY`, and `ALTER DEFAULT PRIVILEGES` blocks), source and target must be byte-identical outside the closed allowlist (expected `openlup_bypass_<role>` policies and `openlup_admin` DDL when absent on source; zero exemptions on `auth-host-grants`, `ON DATABASE` ACLs, `COMMENT ON DATABASE`, or `CREATE DATABASE`) Compare the database-level statements (`CREATE DATABASE`, `ALTER DATABASE`, `ALTER ROLE ... IN DATABASE`, `COMMENT ON DATABASE`, and `ON DATABASE` ACLs) against `source.prefence.sql`, and the target `datacl` against `source.prefence.datacl`, never against the fenced capture. Filtered managed+adopter globals (retaining `COMMENT ON ROLE` for listed roles and every membership where either endpoint is a listed role, including predefined `pg_*` roles at the other end) must match outside `- BYPASSRLS`/`+ NOBYPASSRLS` on `postgres`/`service_role`, `- REPLICATION`/`+ NOREPLICATION` on `postgres`, any PG 17 bootstrap `GRANTED BY` delta on `openlup_channel_purchase_writer`, and the exact temporary Step 3 envelope `GRANT <role> TO postgres WITH INHERIT TRUE GRANTED BY postgres;` lines verified revoked afterwards (zero exemptions on `ALTER ROLE ... SET ...`). Compare `(extname, extversion, schema)` for every extension on both sides, and compare relation inventory plus pinned-GUC (`search_path = ''`, `timezone = 'UTC'`, `extra_float_digits = 3`, `bytea_output = 'hex'`, `datestyle = 'ISO, MDY'`, `intervalstyle = 'postgres'`) `row_count` and order-independent `content_hash` read `FROM ONLY` across every populated table and materialized view (`relkind IN ('r', 'm')`, including `openlup_admin.bypass_role`, whose expected target set is exactly the source set plus `postgres` and `service_role` so any missing or extra row fails), digesting each relation on source and target as its owner (directly when connected as that owner, or via `SET ROLE <owner>` within the Step 3 envelope on target; refusing loudly before any target write if a forced table's owner cannot be assumed) and temporarily setting `NO FORCE ROW LEVEL SECURITY` and restoring `FORCE ROW LEVEL SECURITY` in the same transaction on every forced table it digests (including `postgres`-owned tables in `private` and every other selected schema). For very large adopter tables approaching ~33M rows (near PostgreSQL's 1 GB `text` cap on `string_agg`), use chunked/streaming per-key-range hashing instead. Last, reread both live database observations with the same declaration and the admitted observations; any change to either side refuses with `restore_db_collation_observation_changed`, even when the new pair would otherwise pass:

```bash
node scripts/public-ci-managed-services.mjs --check=database-properties --source-service="$SOURCE_SERVICE" --target-service="$TARGET_SERVICE" ${COLLATION_VERSION_DELTA+"--collation-version-delta=$COLLATION_VERSION_DELTA"} --admitted=db-observations.json > db-observations.final.json || fail "final property check"
```

   **Discard rule:** discard applies only after the first target write — any failure or diff outside the closed allowlist after the first write to the target is fatal, so drop and discard the target database rather than repairing it in place (pre-write refusals leave the target untouched).

6. **Start Auth on the restored target.** Keep the target sealed to application traffic: no PostgREST, gateway or login probe until this step passes.
   1. Before Auth starts, run `node scripts/public-ci-managed-services.mjs --check=auth-ledger --target-service="$TARGET_SERVICE" --admitted=auth-ledger.json`; the target ledger must equal the admitted source. Keep the Step 5 target schema dump and data digests as the pre-Auth baseline. With the Step 3 envelope revoked, record `pg_dumpall -w --globals-only --no-role-passwords --encoding=UTF8 -d "service=$TARGET_SERVICE"` and every `pg_auth_members` row with grantor and options, and as `supabase_auth_admin` read `last_value::text, is_called` from each `auth` sequence that role owns (`relkind = 'S'`), keyed by its quoted schema-qualified name.
   2. Start only the qualified Auth digest.
   3. At `/health`, before any password or refresh grant, regrant the Step 3 memberships to `postgres` only for the capture. Recapture the schema dump, the data digests and the Auth sequence states, revoke in `finally` and verify the revocation. Then recapture globals and memberships, and run the ledger check again with `--allow-pending`.
   4. With an empty `pending` list in `auth-ledger.json`, the ledger, schema, data, Auth sequence states, globals and memberships must all be unchanged. With pending migrations admitted through the Step 2 rehearsal gate, the ledger may gain exactly those IDs with every existing row unchanged. Every other difference must equal the before/after evidence of a reviewed disposable restore rehearsal for the same source ledger and Auth digest, including any bypass-policy additions; everything else stays equal. If the affected source data, schema or Auth sequence state changed since that rehearsal, repeat it from the fenced archive or refuse.
   5. Rerun the role-safety block and `SELECT openlup_admin.apply_bypass_policies(false);` as `postgres`.
   6. Any unreadable evidence, missing rehearsal or unexpected difference stops qualification: stop Auth and discard the target under the discard rule.

### Qualify an Auth image

Change the Auth image only through this procedure:

1. Take the released GoTrue candidate's immutable digest for the exact target platform. Run `auth migrate` on a fresh disposable PostgreSQL 17 database and read its `auth.schema_migrations` versions. Compare that inventory with the current pin and with the source ledger. Stop if the candidate omits any source ID. A source whose Auth schema predates the squashed initial migration `00` also holds seven original GoTrue IDs (`20171026211738`, `20171026211808`, `20171026211834`, `20180103212743`, `20180108183307`, `20180119214651`, `20180125194653`); `00` creates their objects and a fresh install never records them. The ledger checks admit exactly these IDs, and only when the pin starts with `00` and they sort below its next ID. Any other ID the pin does not know still refuses.
2. Update `tag`, `digest` and `migrationVersions` of `managed-services-auth` in `config/ci-images.json` together, through the existing image resolver and mirror workflow, when the current pin misses a source version. Otherwise keep the pin. Record the tag, digest, fresh replay inventory and expected pending migrations; keep source readbacks in your rehearsal record.
3. Run the managed-services lane on the candidate. Restore a disposable source-shaped copy with the exact candidate before deployment, compare the before/after ledger with the expected pending set and record post-Auth parity. Verify that the deployment uses the qualified digest, and qualify again whenever the digest or the source ledger changes.

### Rehearse a collation version change

Before you declare `COLLATION_VERSION_DELTA`, rehearse the move on the actual source and target builds:

1. Restore the source logically into an isolated, disposable target on the target build with the declared pair. Keep both `db-observations.json` files with the declared pair in the rehearsal record.
2. Let `pg_restore` build every target index from the rows under the target collation. Inventory the collation-dependent indexes and constraints: text keys, expression indexes, unique and exclusion constraints and explicit `COLLATE` clauses. Check that every index is valid (`pg_index.indisvalid`). Where the rehearsal involves existing index storage, run `REINDEX` on the disposable target.
3. Run representative indexed and explicit `ORDER BY` queries on both sides, including pagination boundaries and tie-breakers. Compare the ordering with the source and record approval for every intended difference.
4. Check unique and exclusion constraints on the full restored data and exercise representative accepted and conflicting writes.
5. Any index build failure, constraint collision or unapproved ordering change blocks the move. An order-independent digest alone cannot establish these properties.

### Supported inputs and limits

This recipe supports PostgreSQL 17-to-17 restores of OpenLup managed schemas plus explicitly listed `ADOPTER_ROLES` and adopter schemas. Any input outside this specification is answered by a loud refusal or a limit below, never by ad-hoc expansion:

- **Major version and target state:** refuses any source or target major version other than `17`, any non-empty target database (`oid >= 16384`), any target `postgres` role holding `SUPERUSER`, `REPLICATION`, or `BYPASSRLS`, any `pg_database` creation-property mismatch (`row_to_json` without `COALESCE`), a stored collation version that differs from its actual version on either side, and any stored version difference other than the one declared `COLLATION_VERSION_DELTA`.
- **Source connection:** a non-superuser `BYPASSRLS` source role must be able to `SET ROLE` to the owner of every selected ordinary table (including leaf partitions) with `FORCE ROW LEVEL SECURITY` (for example `postgres` for tables in `private`; partitioned parent tables hold no rows and are not digested, so they need no assumable owner); otherwise the restore refuses before writing to the target.
- **Roles and memberships:** refuses any unlisted non-`pg_*` role referenced via `pg_shdepend` (owner, ACL, policy, initial privilege, any `deptype`), any unlisted non-superuser role, any unlisted archive owner/ACL grantee, any `pg_auth_members` edge linking a listed role to an unlisted non-`pg_*` role (the fenced restore drops such an edge when the role map excludes that role and no inherit or set path from a retained role to another retained role or to a predefined role is lost), any non-bootstrap membership involving `postgres`, any source `BYPASSRLS` role that lacks `BYPASSRLS` on the target unless the source profile translates it, and any role inheriting a translated `BYPASSRLS` role unless that member is itself translated. With `--provider-profile cloudsql`, an edge the administrator grants needs a role the restore creates or a direct `ADMIN` edge, and the administrator's built-in membership in `cloudsqlsuperuser`, granted by `cloudsqladmin` with `INHERIT` and `SET` and without `ADMIN`, stays in place: the restore neither refuses nor replays it, unless the restore keeps or creates a role named `cloudsqlsuperuser`, which refuses that edge as a preexisting membership. Any other options or grantor on that edge refuse.
- **Database ACLs and policies:** refuses any source `datacl` entry whose grantor is not `datdba` or whose grantor/non-`PUBLIC` grantee is unlisted. A `BYPASSRLS` translation refuses `FORCE ROW LEVEL SECURITY` on any selected table, a restored `row_security = off` setting, and, on any selected row-security table the translated role does not own, a `RESTRICTIVE` policy targeting `PUBLIC`, that role, or a role it inherits on the target, or a missing exact `openlup_bypass_<role>` policy; the restore creates that policy itself only for a translated role and only on a table the profile's provider owner owns.
- **Extensions, triggers, and selection boundaries:** refuses extensions outside `{plpgsql, pg_trgm}`, `pg_trgm` outside `public`/`extensions` or not owned by `postgres`, any source `pg_trgm` `VERSION` unavailable on target, any event trigger, any `pg_inherits` edge crossing the selected-schema boundary, and logical replication publications/subscriptions (`--no-publications --no-subscriptions`). The fenced restore also admits the profile's excluded extensions, declared target-provided extensions, a `pg_trgm` root owned by the bootstrap role, and event triggers that match a profile pin or belong to a declared extension.
- **Settings and routine bodies (fenced restore):** the tool checks only the role settings it restores; rows of excluded roles are discarded unread. It drops or translates only the provider settings the source profile pins exactly, and refuses a restored setting outside its value grammar unless the role map defers it. Routine bodies always refuse `DO` blocks other than an `ON CONFLICT ... DO` action and any `SET`, `RESET` or `pg_settings` write of a denied setting. They refuse dynamic SQL and `set_config` on a name outside the custom-placeholder rule unless the role map lists a reviewed exception for that exact body. See [Settings, routine exceptions and refusals](#settings-routine-exceptions-and-refusals).
- **Provider-side objects (fenced restore):** the source profile alone admits excluded extension roots in a pinned root namespace, bootstrap-owned `pg_trgm` roots with default member ACLs (with `--provider-profile cloudsql`, a member ACL may also carry exactly the database owner's `EXECUTE WITH GRANT OPTION` granted by the bootstrap role, which is not reproduced because the administrator installs and owns the members there; verify expects the administrator as their owner and leaves them out of the effective-privilege comparison, since their owner and ACL are compared exactly), pinned event-trigger handlers, grants to unreachable excluded provider roles, bootstrap-owned default ACLs, a non-empty bootstrap-owned schema owned entirely by the provider owner, listed provider role attributes, exact provider membership pins and predefined-role edges the target already holds; the role map may exclude an unlisted application role. See [Fenced restore from a checkout](#fenced-restore-from-a-checkout).
- **Large tables and external cluster state:** tables near ~33M rows require chunked per-key-range hashing instead of single-query `string_agg`; cluster objects outside the selected schemas and listed roles (other databases, tablespaces, passwords) are out of scope.

### Fenced restore from a checkout

Run at the repository root with pinned PostgreSQL 17 tools. Seal an empty target
on a separate disposable instance with the properties above. Both logins need
`pg_control_system()` access. Give the source full visibility through FORCE RLS.
Refresh materialized views and check metadata for secrets before capture.

Set `SOURCE_PGHOST`, `SOURCE_PGPORT`, `SOURCE_PGUSER`, `SOURCE_PGDATABASE` and
`SOURCE_PGSSLMODE` and their `TARGET_PG*` counterparts. Use literal names and one
scoped `PGPASSFILE` or `PGPASSWORD` per endpoint. Use `PGSSLROOTCERT` for TLS verification.

Each `psql` session sets `default_transaction_read_only` (`on` for every source
session) and `row_security = off` itself and reads both back before any other
statement, so a session-mode pooler that ignores `PGOPTIONS` still yields a
read-only source session; a connection that does not keep them refuses as
`restore/session`. `pg_dump` sets `row_security = off` and runs in a
`REPEATABLE READ, READ ONLY` transaction on its own. The `pg_dumpall` globals
dump only reads shared catalogues, which have no row security.

Map every role except listed provider roles and the database owner. Capture
checks the pinned provider triggers and their routines. Use `plpgsql`, optional
`pg_trgm` 1.6 and explicitly declared
[target-provided extensions](#target-provided-extensions). The source profile
classifies provider-side objects as follows; every other case refuses:

- **Excluded extensions:** a root may sit in one of its excluded schemas or in
  its pinned `rootSchema`, but every member must lie in the excluded schemas.
  Of the members without a schema, a cast passes, and so does an excluded
  schema the install script created; an event trigger, language,
  foreign-data wrapper, server, access method or transform refuses. Otherwise the restore refuses
  `restore/profile (excluded extension member N <extension>: <member>)`.
- **`pg_trgm`:** the root may be owned by the database owner or the bootstrap
  role. Members must keep default ACLs; any explicit member ACL refuses as
  `trusted extension member authority`.
- **Event-trigger handlers:** the routine of a trigger matched to a profile pin,
  returning `event_trigger`, owned by the bootstrap role and matching the pinned
  digest, is never scanned, restored or compared.
- **Grants to excluded provider roles:** an ACL entry naming a role the profile
  excludes is dropped when no retained role reaches that role through any
  membership. A dropped grant prints one `restore/dropped-grantee` line per
  role; a statement mixing dropped and retained grantees refuses. A
  bootstrap-owned default ACL row is dropped with one
  `restore/bootstrap-default-acl` line.
- **Provider owner:** a selected schema owned by the bootstrap role is restored
  as owned by the profile's `providerOwner` role when that role owns every
  owned object in the schema and at least one exists; otherwise it refuses
  `restore/profile (provider owner translation N <schema>: <object>)`, or
  `... <schema>: empty schema)`. Its ACL
  is what `ALTER SCHEMA ... OWNER TO` produces. Effective privileges on that
  schema must equal the pre-fence capture for every role except the provider
  owner and the retained roles that inherited it at capture, which must hold
  every right. A pre-fence capture without those cells refuses as a
  `restore/authority` effective-privileges failure. Each translation prints one
  `restore/provider-owner` line.
- **Provider attributes:** `providerAttributes` on a profile role lists
  attributes the restore does not reproduce (`createRole`, `createDb` or
  `replication`); each removed attribute prints one
  `restore/provider-attribute` line.
- **Memberships:** an edge with an excluded endpoint must match a
  `providerMemberships` pin exactly, or refuses `excluded membership`. An edge
  from a predefined role (`pg_*`) to a retained role is never replayed: the
  target must already hold the same direct edge with equal admin, inherit and
  set options, or the restore refuses
  `restore/target (predefined membership N <member> in <role>)`. Dropping an
  edge must not remove an inherit or set path from a retained role to another
  retained role or to a predefined role, or
  the restore refuses `restore/profile (dropped membership path N <from> to
  <to> (<option>))`, where N counts the lost paths.

The role map may also exclude an application role the profile does not list:
add `{"source":"<role>","action":"exclude"}`. The role must not be the
bootstrap role, a predefined role or a role named in `--adopter-roles`, and a
profile `preserve` role cannot be excluded. Its edges are dropped without a
pin, subject to the path guard; any reference to it from a selected object
still refuses. Each exclusion prints one `restore/adopter-exclusion` line. Domains and
ordinary inheritance refuse. Select both partition endpoints. Match catalogue
bounds and `ALTER TABLE` expression bytes. Pin routine `search_path` to retained
schemas or use SQL-standard bodies with catalogue dependencies. Bodies that
change the path refuse. Comments and string literals in a body carry no schema
reference. A `DO` keyword passes only as the action of an earlier
`ON CONFLICT` in the same statement. A composite type, a view's options and a constraint
trigger pass only in the form `pg_dump` 17 writes from the catalogue: a view's check option as
its trailing `WITH LOCAL CHECK OPTION` or `WITH CASCADED CHECK OPTION` and every other option in
its `WITH (...)` list, and a composite attribute's `COLLATE` exactly where its collation differs
from its type's collation.

The pinned `BYPASSRLS` translation applies only to a source `BYPASSRLS` role whose target
role lacks `BYPASSRLS`; a role the target already holds with `BYPASSRLS` needs no policy, and
the restore creates none for it. The translation refuses FORCE RLS and `row_security=off`. In every
selected schema each row-security table needs an exact `openlup_bypass_<role>` policy unless
the translated role owns it. A role that inherits a translated role refuses unless it is
translated too. For a source table owned by the profile's provider owner the restore creates
the missing policy itself, after the archive and before it drops the temporary owner edge, and
prints `restore/bypass-policies`; verify demands those policies. Creating a policy needs the
owner's privileges, so that edge carries `INHERIT`.

Stock role creation needs a pre-fence bootstrap grant to the admin with
`ADMIN TRUE, INHERIT FALSE, SET FALSE`. Temporary schema `CREATE` needs an
explicit source ACL. With `--provider-profile cloudsql` check SET authority and
grantor role scopes with direct ADMIN edges. On that profile an edge the administrator
grants is expected with `cloudsqladmin` as grantor and needs a role the restore creates or a
direct ADMIN edge. The administrator writes the comment and settings of a role it creates.

Keep the role map and fence delta files outside the capture directory. A null side means absence.
A null grantee is `PUBLIC`. Use empty arrays for no edits.

```json
{"version":1,"roles":[{"source":"before_owner","action":"map","target":"after_owner"}]}
```

```json
{"version":1,"memberships":[{"role":"reader","member":"loader","grantor":"installer",
  "before":null,"after":{"admin":false,"inherit":true,"set":false}}],
 "databaseAcl":[{"database":"source_db","grantor":"owner","grantee":null,"privilege":"CONNECT",
  "before":{"grantOption":false},"after":null}]}
```

Keep `--schema`, `--adopter-roles` and profile fixed.

```bash
mkdir -m 700 ./restore-capture
RESTORE=(node scripts/public-ci-managed-services.mjs --restore
  --source-profile hosted-supabase-v1 --provider-profile stock
  --capture-dir ./restore-capture --role-map ./role-map.json)
DELTA=(--temporary-source-grants ./temporary-source-grants.json)
COLLATION=(${COLLATION_VERSION_DELTA+"--collation-version-delta=$COLLATION_VERSION_DELTA"})

"${RESTORE[@]}" --preflight-only "${COLLATION[@]}"
"${RESTORE[@]}" --pre-fence-capture
# Quiesce writers and complete the final fence probes.
"${RESTORE[@]}" --capture-fence-baseline "${DELTA[@]}"
"${RESTORE[@]}" --preflight-only "${DELTA[@]}" "${COLLATION[@]}"
"${RESTORE[@]}" "${DELTA[@]}" "${COLLATION[@]}"
# While sealed, set the Auth login password, start pinned Auth and wait for health.
"${RESTORE[@]}" --verify-only "${DELTA[@]}" "${COLLATION[@]}"
```

`--collation-version-delta` takes the same `COLLATION_VERSION_DELTA` value as the
database property check. Pass it to preflight, apply and verify, never to capture.
Every target admission applies the property check: the six creation properties
stay exact, each side's stored version must equal its actual version, and the
stored versions must be equal or exactly the declared pair. A malformed
declaration refuses before any connection. Any other difference, including a
declaration while the versions are equal, refuses as `restore/target (creation properties)`.

Preflight reads both endpoints, reports selection and role dispositions, and takes
the delta once `f5.json` exists. Capture reads only the source. Apply admits the
archive before writing and publishes `restored.json` after COMMIT. Leave space
beside the capture directory for the archive and SQL spool. Give Auth its own
target login and JWT. Verify uses rollback-only inspection before traffic or login.

On drift, quiesce writers, copy `f0.json` byte for byte to a new private directory
and recapture with the original options and delta, or undo the fence and restart.
Reuse an empty target after pre-write refusal. Discard failed or uncertain writes.
A capture taken with an older version of the tool must be taken again: its
definition fingerprint or effective-privilege record no longer matches, and the
run refuses with a `restore/definition` or `restore/authority` refusal that
names the capture fingerprint or its effective privileges.

After every Auth upgrade on the target, run the bypass check
`SELECT openlup_admin.apply_bypass_policies(false);` as `postgres`. A new Auth
table with row security and no bypass policy returns no rows to the service
role until `apply_bypass_policies(true)` creates its policy.

#### Settings, routine exceptions and refusals

The restore copies role and database settings only for roles it restores:
database-wide rows and rows of preserved or mapped roles. It discards the rows
of excluded roles without reading them. Each restored row must match the
setting value grammar or refuse as `restore/catalogue (setting N <role>: <name>)`.

The source profile pins provider settings by role, scope, name and value in
`providerSettings`. A pinned row is dropped, or replaced by exactly its `to`
value, and prints one `restore/provider-setting` receipt line. A row with a
pinned role and name but another scope or value refuses as
`restore/profile (provider setting N <role>: <name>)`. A role-scoped row in
one database prints `<role> in database: <name>`, and a database-wide row
prints `database: <name>`. The hosted profile drops the API login
role's preload libraries, the legacy database-wide JWT expiry and the Auth
role's `log_statement`, and translates the database owner's legacy
`search_path` to `public, extensions`. The pin compares the value as the
provider stores it, `"\$user", public, extensions` with a literal backslash,
byte for byte.

- **Readers of dropped settings:** a selected routine, view, default, policy or
  constraint that names a dropped setting in a string literal refuses as
  `restore/dependency (dropped setting reader N <object>)`. Escape (`E'...'`)
  and Unicode-escape (`U&'...'`) literals are compared after PostgreSQL decodes
  them; one PostgreSQL would reject refuses with `undecodable literal`. A plain
  literal containing a backslash is also compared as it reads with
  `standard_conforming_strings = off`. Literals separated by whitespace that
  includes a newline are joined, as PostgreSQL 17 joins them. Move the value
  into a table or configuration your application owns before capture.
- **Translated path:** the legacy path names `"$user"`. The translation holds
  only while no restored schema has the name of a role that can be the
  current user on the target. Preflight refuses
  `restore/catalogue (setting translation schema <name>)` when a selected
  source schema has the name of a restored source role, a mapped target role
  or a role that already exists on the target, and
  preflight and verify refuse when any target schema has the name of a target
  role. Unselected source schemas are not compared.
- **`log_statement`:** without the dropped Auth role row, Auth statements use
  the target's server and database values. Preflight, apply and verify refuse
  `restore/target (provider setting log_statement <scope>)` unless the server
  value, any database-wide row and any Auth role row are `none` or `ddl`, and
  the server value comes from the configuration rather than a session or role.
  Do not raise `log_statement` to `mod` or `all` while Auth runs; use
  role-scoped audit settings instead.
- **Unfiltered writes:** the target has no equivalent of the provider's
  `safeupdate` preload, which refused unfiltered `UPDATE` and `DELETE` from API
  connections. Keep an equivalent guard in your API layer.

Adopter settings that the target can apply only after restore, such as an
audit setting whose extension the target provides, go in the role map's
`deferredSettings`. A deferred row is withheld from apply and prints one
`restore/deferred-setting` receipt line. Every entry must match one restored
source row exactly by role, scope, name and value, or it refuses as
`restore/profile (deferred setting N <role>: <name>)`.

The source profile pins the Auth helper routines `auth.uid()`, `auth.role()`,
`auth.email()` and `auth.jwt()`, which have no configured path, by the SHA-256
of their `pg_get_functiondef` text for each supported Auth release, so they need
no role-map entry; a helper whose body differs from every pin refuses as
`unpinned search_path`. Role-map `routineExceptions` waive only the listed rules for one routine whose
`pg_get_functiondef` text has the given SHA-256 digest, as printed by the
routine's refusal. The rules are `EXECUTE`, `set_config` for a name outside
the denied list, and `unpinned-search-path` for a non-`SECURITY DEFINER`
routine with no configured path. Changing roles, row security, replication
role, `search_path`, string-literal settings or any `log_*` setting is never
waived. An entry that
matches no routine refuses, and each used entry prints one
`restore/routine-exception` receipt line. The role map is bound into `f0.json`,
so edit it before the pre-fence capture.

```json
{"version":1,
 "roles":[{"source":"app_owner","action":"preserve"}],
 "deferredSettings":[{"role":"app_owner","database":false,"name":"pgaudit.log","value":"all"}],
 "routineExceptions":[{"key":["routine","app","refresh_reports",""],
   "definitionSha256":"<64 hex digits from the refusal>","waive":["EXECUTE"],"reviewRef":"review-12"}]}
```

A routine may call `set_config` without an exception only with a custom
placeholder name: one string literal of dotted identifiers whose prefix is not
reserved by PostgreSQL modules, the source profile's provider modules, or any
extension or preloaded library on either side. When either side's preload
library list is unreadable, every name refuses. A `set_config` call with any
other plain name, such as `statement_timeout`, needs a `set_config` exception.

`SET`, `SET LOCAL`, `SET SESSION`, `RESET` and `ALTER SYSTEM` in a routine
body, and `UPDATE pg_settings SET setting = ... WHERE name = '<name>'`, take
only the refusing half of that rule: a denied name or a dotted name with a
reserved prefix refuses and is never waived, and any other name passes
without an exception. Any other `UPDATE`, `INSERT` or `MERGE` on
`pg_settings` refuses. The scanner reads
a Unicode-escaped identifier (`U&"..."`, with or without `UESCAPE`) by its
decoded name for every rule, and refuses one PostgreSQL would reject as
`undecodable identifier`. Functions that run a query given as text, a cursor, or a table, schema or
database name, `query_to_xml`, `query_to_xml_and_xmlschema`,
`query_to_xmlschema`, `cursor_to_xml`, `cursor_to_xmlschema`, `ts_stat`,
`ts_rewrite`, and the `table_to_xml*`, `schema_to_xml*` and
`database_to_xml*` families, refuse as
`dynamic SQL <name>` in a body or argument default and are never waived. A
denied name, such as a role, row security, replication role, `search_path`,
`standard_conforming_strings`, `escape_string_warning`, `backslash_quote`,
`log_*` or a reserved prefix, refuses and is never waived. An `UPDATE` that assigns a column named `role` is
read as a column assignment, not a role change. A column named `search_path`
still refuses, because the path guard also reads dynamic SQL text. Each routine admitted with an `ON CONFLICT ... DO` action prints
one `restore/routine-on-conflict` receipt line, and each routine that sets a
custom placeholder prints one `restore/routine-placeholder` line with the
placeholder names, never their values.

A routine's own `SET` clauses may pin one `search_path` of restored schemas,
optionally ending with `pg_temp`, which PostgreSQL recommends for
`SECURITY DEFINER` routines. `pg_temp` in any other position refuses as
`unpinned search_path`. Besides the path, a routine may set only
`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`,
`TimeZone`, `client_encoding` and `pg_trgm.similarity_threshold`. The first four
take the role setting value grammar. `client_encoding` passes only as `UTF8`:
the archive is streamed in UTF8 and the target database encoding must equal the
source's, so the clause keeps the source behaviour. The trigram threshold must be a number from 0 to 1 and
passes only when the restore itself creates `pg_trgm`, because a non-superuser
can set that name only after the module is loaded; with a declared
target-provided `pg_trgm` it refuses. Any other name or value
refuses as `settings`. Each routine admitted with such settings prints one
`restore/routine-setting` line with the setting names, never their values.

After verify passes, apply each deferred setting with the audit extension
active, for example `ALTER ROLE app_owner SET pgaudit.log = 'all';` (add
`IN DATABASE` when `database` is `true`). Accept it when this query returns
`true` for each entry, then run the known-audited positive control described
under [Target-provided extensions](#target-provided-extensions). Verify may
run again afterwards: it accepts a deferred setting that is absent or exactly
equal to its entry.

```sql
SELECT EXISTS (SELECT FROM pg_catalog.pg_db_role_setting s
  JOIN pg_catalog.pg_roles r ON r.oid = s.setrole
  WHERE r.rolname = 'app_owner'
    AND s.setdatabase = 0 -- for IN DATABASE: the oid of current_database()
    AND 'pgaudit.log=all' = ANY (s.setconfig));
```

Every refusal names its object when the name uses only letters, digits,
underscores, dots, quotes, spaces, parentheses, brackets, commas, colons or
hyphens. It never prints a setting value, literal or comment text. A routine
refusal ends with the rule and the digest of the routine definition. A comment
refusal names the matched class: `url`, `bearer`, `pem` or `keyword`. An
archive `CREATE TABLE` refusal names the clause that differs from the
catalogue rendering: `column <name> type`, `default`, `generated` or
`not null`, `constraint <name>`, `unknown <name>`, `partition key` or
`shape`. A column's `COLLATE` must appear exactly where its collation differs
from its type's collation, as `pg_dump` writes it; a `name` column therefore
has none.

#### Target-provided extensions

Install the selected build on the sealed target before preflight. Keep the
declaration outside the capture directory and pass it to every fenced phase.
The runner binds the exact file bytes to
the pre-fence capture, the fenced baseline and the accepted restore. Changing
even the formatting requires a new pre-fence capture. The installed versions
must match by default.
An omitted file or an empty declaration adds zero extensions to the selection.
The stock `pg_trgm` install always uses the source version and schema.

```json
{
  "version": 1,
  "targetProvidedExtensions": [{
    "extname": "empty_probe",
    "schema": "public",
    "extversion": "1.0",
    "targetOwner": "fixture_owner",
    "members": []
  }]
}
```

Read `pg_extension` joined to `pg_namespace` and `pg_roles` for the installed
name, schema, version and owner. Collect the complete direct member set using the
extension's OID in each database. Run these reads in a read-only transaction with
only `pg_catalog` on the search path and the serialization settings in
`scripts/managed-restore-catalog.mjs`.

```sql
SELECT i.type, i.identity, i.schema, d.classid, d.objid, d.objsubid
FROM pg_catalog.pg_extension e
JOIN pg_catalog.pg_depend d ON d.refobjid = e.oid
CROSS JOIN LATERAL pg_catalog.pg_identify_object(d.classid, d.objid, d.objsubid) i
WHERE e.extname = 'empty_probe'
  AND d.refclassid = 'pg_catalog.pg_extension'::regclass
  AND d.refobjsubid = 0 AND d.deptype = 'e';
```

- Members can be functions, procedures, views and event triggers. Any other
  member kind refuses with `unsupported member kind`.
- Each member pins `type`, `identity`, `schema` (JSON null for objects without
  a namespace) and `targetOwner`. Use the catalogue's exact identity, including
  case and routine signature. Add top-level `namespaces` entries with `schema`
  and `targetOwner` for every user-created schema used by a root, member or
  companion. The runner selects those schemas and checks other objects in them
  under the ordinary restore rules.
- For functions and procedures, set `definitionSha256` to the lowercase SHA-256
  of the exact UTF-8 bytes from `pg_get_functiondef(objid)`. PostgreSQL can
  compute this with `encode(sha256(convert_to(pg_get_functiondef(objid), 'UTF8')), 'hex')`.
- For an ordinary view, hash the UTF-8 bytes of a compact JSON array containing
  `pg_get_viewdef(objid, false)`, the columns in `attnum` order, and the relation
  options sorted under the C collation. Encode each column as an array of name,
  `atttypid::regtype::text`, `atttypmod`, and `attcollation::regcollation::text`
  (JSON null for zero). Use `[]` for absent relation options. Walk the internal
  dependencies in `pg_depend` to identify the generated `_RETURN` rule and any
  row and array types. Pin them in the root's `companions` array with `type`,
  `identity`, `schema`, `targetOwner` where present, `dependencyType` and
  `dependsOn` containing the view's `type` and `identity`. Verify the generated
  array type through its dependency on the view's row type. Set
  `extensionMember: true` for companions that also appear in the direct
  membership query, and list them once in `companions`.
- For an event trigger, pin `name`, `event` (`evtevent`), `enabled`
  (`evtenabled`), `tags` (`evttags` sorted under the C collation, preserving
  null), and `handler` (the canonical identity of `evtfoid`). Pin the handler
  as a function member of the same root. Use readback of `pg_proc.proowner`,
  `pg_class.relowner`, `pg_type.typowner` and `pg_event_trigger.evtowner` for
  the owner pins, as applicable.

Both databases must have the same projected owner. Preinstalled objects must
match the admitted owner, comments and member privileges,
including the underlying extension ACL and effective privileges after replay.
A privileged source bootstrap owner can bind to the target's provisioned
bootstrap identity. The restricted writer receives no role grant for it.
With `--provider-profile cloudsql`, a declared `pgaudit` root whose
`targetOwner` is the restore administrator binds its source bootstrap-owned
entries to the administrator instead, as Cloud SQL installs it, but only when
every bootstrap-owned function member matches the pinned handler inventory
below. Those entries then declare the administrator as `targetOwner`, and
the run prints one `restore/admin-installed-extension` line. Verify leaves
the members of such an extension out of the effective-privilege comparison,
since their owner, definition and ACL are compared exactly.
When the restore administrator does not own a root, the target must already
carry the source extension comment, and the runner skips the archive's comment
for that root. It also skips member privilege statements whose source grantor
does not map to the restore administrator, because member privileges must
already match.
Stored-data members, extension configuration relations, security labels,
view defaults, additional attached objects, native routines outside the
pinned stock inventories and metadata operations outside the writer's
authority cause pre-write refusal. The runner pins the PostgreSQL 17 stock
native routines of `pgcrypto` 1.3, `uuid-ossp` 1.1 and `pg_stat_statements`
1.11, and the two `pgaudit` 17.0 and 17.1 event-trigger handlers, by the
SHA-256 of their definitions; only the `pg_stat_statements` pins admit
argument defaults, and only the `pgaudit` handler pins admit routine
settings. Any other version, routine or byte difference refuses.

Only one root per file can carry a directed version pair. Add the
`versionPair` block to that root and keep the source version in `extversion`.

```json
{"versionPair":{"targetExtversion":"2.0","ownerDecisionRef":"OD-example-1"}}
```

Keep the approval and evidence in your controlled change record. Record the
declaration digest, directional versions, schema and footprint, exact server
and package builds, dated approval, catalogue readbacks and upstream SQL
comparison where available. Exercise the workload and applicable fixes against
the packaged target build. For an audit extension, check effective preload and
settings and match unique CREATE, DROP and required read probes to delivered
audit records. Run reads with the deployed login and role changes and include
a known-audited positive control. Requalify when the tuple, package build,
footprint or required evidence changes.

Add the option to the `RESTORE` command above before running any phase.

```bash
RESTORE+=(--target-extension-declarations ./target-extensions.json)
"${RESTORE[@]}" --preflight-only
# Complete the pre-fence and fenced-baseline captures above.
"${RESTORE[@]}" "${DELTA[@]}"
# Start Auth on the sealed target and wait for health.
"${RESTORE[@]}" --verify-only "${DELTA[@]}"
```

Extension refusals give the endpoint, declaration entry and failed field.
Use the pinned installation or qualify an updated declaration and repeat
capture and preflight. Successful pair restores report both installed versions
and the approval reference.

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
under the [install support policy](https://github.com/openlup/openlup/blob/openlup-core-v1.17.1/.github/INSTALL_SUPPORT_POLICY.md).

- **Edition:** Cloud SQL Enterprise or Enterprise Plus (standard PostgreSQL
  wire protocol; neither edition grants `SUPERUSER`).
- **Major version:** PostgreSQL 17, matching the managed chain verified by
  `scripts/public-ci-managed-services.mjs`.
- **Replay profile (`--provider-profile cloudsql`):** On measured Cloud SQL for
  PostgreSQL 17 Enterprise instances, `cloudsqladmin` is OID 10, `CREATE ROLE`
  by `postgres` leaves no creator `ADMIN` row in `pg_auth_members`, explicit
  `GRANT ... GRANTED BY postgres` fails (`42501`), and plain `GRANT`/`REVOKE`
  without `GRANTED BY` succeed with `cloudsqladmin` (OID 10) as grantor, in the
  same and in a later transaction. `postgres` may run `ALTER ROLE ... SET`,
  including `IN DATABASE`, on a role it created, except for `log_statement`.
  `CREATE POLICY` and `ENABLE ROW LEVEL SECURITY` on a table another role owns
  need a membership in that owner with `INHERIT`; a `NOINHERIT` or creator-only
  membership is refused with "must be owner". Pass
  `--provider-profile cloudsql` together with `--database-url <admin-url>` to
  `scripts/public-ci-managed-services.mjs` (refused without `--database-url`;
  default `stock` sends committed SQL unchanged without Cloud SQL digest
  checks). The adaptation exists only
  for the single installer envelope in
  `supabase/migrations/20261030122000_channel_purchased_source.sql` (leaving its
  entry guard untouched, verifying exact source/derived SHA-256 digests and
  replacement count before any write, asserting the exact single OID-10 grant
  edge after plain `GRANT`, and asserting zero writer edges plus no effective
  `SET`/`USAGE` path after plain `REVOKE`).
- **Administrator attributes:** Cloud SQL's `postgres` user has the `LOGIN`,
  `CREATEROLE`, and `CREATEDB` role attributes directly — without `SUPERUSER`,
  `REPLICATION`, or `BYPASSRLS` (`f, f, f`). Its membership in
  `cloudsqlsuperuser` is a separate fact (role attributes such as `LOGIN`,
  `CREATEROLE`, and `CREATEDB` are not inherited through role membership).
  Against a fresh empty Cloud SQL database, skip `host-provided`; to verify
  with `node scripts/public-ci-managed-services.mjs --database-url <admin-url> --provider-profile cloudsql`,
  run it before creating any user object or extension (the runner refuses any
  user object, any existing managed cluster role, or unexpected administrator
  attributes before resolving Auth/PostgREST images, installing `pg_trgm`, or
  creating roles, and installs `pg_trgm` in `public` itself). For manual replay,
  assert `rolsuper`, `rolreplication`, and `rolbypassrls` are `false` and
  `rolcreaterole` and `rolcreatedb` are `true`, run
  `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;` as `postgres`,
  and then apply `bootstrap-roles`. Outside the stock `rolbypassrls = false`
  verification profile, a Cloud SQL operator whose `cloudsqlsuperuser`
  administrator can grant `BYPASSRLS` may grant it to `service_role` and
  `postgres` instead of installing `openlup_admin` bypass policies.
- **Connector:** Use the Cloud SQL Auth Proxy on loopback (recommended for
  runtime services — `authenticator`, `supabase_auth_admin`, server runtime —
  and administrative sessions, including local `--database-url` verification
  with `sslmode=disable`): the proxy handles IAM authentication and encrypts the
  connection to Cloud SQL. Where a sidecar proxy is not used in runtime
  deployments, Private IP or Private Service Connect with TLS enforced is an
  alternative.
- **XML endpoint:** Use Cloud Storage's S3-compatible XML API endpoint for the
  `@openlup/platform` `s3` blob adapter: set
  `BLOB_S3_ENDPOINT=https://storage.googleapis.com`, `BLOB_S3_BUCKET=<bucket>`,
  and `BLOB_S3_REGION=auto` (or the bucket's region); set
  `BLOB_S3_FORCE_PATH_STYLE=true` when path-style addressing is required. For
  create-only, exact-length and capped signed PUTs, see
  [Constrain signed Cloud Storage uploads](self-host.md#constrain-signed-cloud-storage-uploads).
- **HMAC keys:** Create a dedicated service-account HMAC key pair and pass it
  via `BLOB_S3_ACCESS_KEY_ID` and `BLOB_S3_SECRET_ACCESS_KEY` (avoid
  user-account HMAC keys). The HMAC key inherits the service account's IAM
  grants, so bucket scope comes from a bucket-level IAM binding on the target
  bucket rather than a project-wide storage role.
- **`BLOB_S3_CHECKSUMS`:** Set `BLOB_S3_CHECKSUMS=when_required` so direct S3
  client calls use `WHEN_REQUIRED` checksum calculation and validation
  compatible with the Cloud Storage XML API (presigned uploads already force
  `WHEN_REQUIRED`).
- **Signed upload constraints.** Cloud Storage's XML API ignores
  `If-None-Match: *` on signed `PUT` requests. On 2026-12-06, an overwrite
  returned HTTP `200` and `content_length` passed. Enable only `content_length`
  in `BLOB_S3_SIGNED_UPLOAD_CONSTRAINTS` for this endpoint. Leave `no_overwrite`
  disabled.
- **Bucket CORS:** Configure a CORS policy on the Cloud Storage bucket for your
  storefront and admin origins allowing the methods (`GET`, `HEAD`, `PUT`) and
  headers (such as `Content-Type`) required by signed reads and signed browser
  uploads. Do not list `OPTIONS`; Cloud Storage answers the preflight itself and
  matches the requested method.

## Amazon RDS

On 2026-12-06, Amazon RDS for PostgreSQL 17.12 (`db.t4g.micro`, `eu-central-1`)
replayed all 39 managed migrations from `openlup-core-v1.6.0` as the `postgres`
master user. The `rds` profile is a source-checkout verification tool subject to
the [install support policy](https://github.com/openlup/openlup/blob/openlup-core-v1.6.0/.github/INSTALL_SUPPORT_POLICY.md).

From the repository root with Docker running, point `ADMIN_DATABASE_URL` at a
fresh, empty database on a disposable RDS instance. The replay creates an
extension, cluster roles and database objects. It requires `--database-url`.

```bash
node scripts/public-ci-managed-services.mjs --database-url "$ADMIN_DATABASE_URL" --provider-profile rds
```

RDS exempts the master user from row-level security (RLS) through
`rds_superuser` membership, even on tables with forced RLS. Bypass policies
are optional for the master user. RLS still governs `authenticator`, `anon`,
`authenticated`, `service_role`, and `supabase_auth_admin`. Never grant these
runtime roles direct or indirect membership in `rds_superuser`. The replay
checks for those memberships and still verifies the `service_role` bypass policy.

Amazon S3 met the blob contract in the 2026-12-06 measurement, including both
signed upload constraints. With `no_overwrite`, S3 refused an overwrite with
HTTP `412`. With `content_length`, it refused an upload of the wrong length
with HTTP `403`.
