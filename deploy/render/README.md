# Deploy the OpenLup Starter on Render

This guide deploys the unchanged OpenLup starter container image on Render with a web service, a standalone background worker, a persistent disk, and managed PostgreSQL 16.

Two Render deployment paths are supported:

- **Blueprint from a repository (`runtime: docker`):** Copy [`render.yaml`](render.yaml) into the root of your extracted starter repository and create a Blueprint in Render to build `./Dockerfile` from source.
- **Prebuilt starter container image (`runtime: image`):** Deploy a prebuilt starter image directly using the same `env OPENLUP_ROLE=install ...` `preDeployCommand` and environment variable contract below.

Prefix `preDeployCommand` with `env` on both `runtime: docker` and `runtime: image` services: Render executes `preDeployCommand` directly without a shell, so a bare `OPENLUP_ROLE=install ...` assignment fails with exit `128`.

If you extracted a thin skeleton layout (`_managed/`), update `preDeployCommand` to:

```sh
env OPENLUP_ROLE=install OPENLUP_DATA_DIR=/application/.context node --experimental-strip-types _managed/host/entrypoint.ts
```

## Services Declared

- **`openlup-store-web`** (`type: web`, `OPENLUP_ROLE=web`): runs `host/server.ts` on `0.0.0.0:$PORT`, sets `OPENLUP_TRUSTED_PROXY=private-cidr`, mounts a persistent disk at `/var/data` (`OPENLUP_DATA_DIR=/var/data`), checks `GET /healthz`, and runs `env OPENLUP_ROLE=install OPENLUP_DATA_DIR=/application/.context ...` in `preDeployCommand` before traffic cutover. Because Render executes `preDeployCommand` in an ephemeral container without the persistent disk mounted, overriding `OPENLUP_DATA_DIR=/application/.context` keeps installation catalogue-build writes inside the image's writable `.context` directory while the running web service uses `/var/data` for persistent runtime state.
- **`openlup-store-worker`** (`type: worker`, `OPENLUP_ROLE=worker`): runs `host/worker.ts --standalone` against the same PostgreSQL 16 database. It intentionally omits `OPENLUP_DATA_DIR` (defaulting to writable `/application/.context`) because Render disks attach to a single service; attach a dedicated disk to `openlup-store-worker` before setting `OPENLUP_DATA_DIR=/var/data` there.
- **`openlup-store-db`** (`plan: basic-256mb`, `postgresMajorVersion: "16"`): managed PostgreSQL 16 database.

## Environment Variable Contract

Every secret and store-specific value is marked `sync: false` in `render.yaml` and entered in the Render dashboard during Blueprint creation. The variable names match the [Railway deployment guide](../railway/README.md) identically:

- **Database & install:**
  - `OPENLUP_INSTALL_TARGET` is set to `render` in `render.yaml`, selecting the Render `managed-pg16` qualified-admin profile and stock Render control-plane roles automatically.
  - `OPENLUP_BOOTSTRAP_ROLE` (`sync: false`) must be set to the Render-provisioned database owner username (distinct from `postgres`).
  - `OPENLUP_INSTALL_DATABASE_URL` (`sync: false`) must be set to the `openlup_migrator` PostgreSQL 16 connection string for one-shot `preDeployCommand` (`OPENLUP_ROLE=install`). Append `?uselibpqcompat=true&sslmode=require` to Render internal PostgreSQL 16 URLs so Node `pg` negotiates TLS without rejecting Render's internal certificate chain. (Do not wire `OPENLUP_INSTALL_DATABASE_URL` with `fromDatabase`, which connects as the Render bootstrap user without the TLS query string.)
  - `DATABASE_URL` (`sync: false` on both `web` and `worker`) must be set to the restricted `OPENLUP_RUNTIME_ROLE` PostgreSQL 16 login URL (with `?uselibpqcompat=true&sslmode=require` for Render internal URLs) — runtime refuses database-owner connections.
  - `OPENLUP_INSTALL_ROLE_MODE` accepts `installer-managed` (default) or `operator-provisioned`. Set `OPENLUP_RUNTIME_ROLE` and `OPENLUP_RESTORE_ROLE` to distinct non-superuser role names. `OPENLUP_OPERATOR_ROLE` is required only when `OPENLUP_INSTALL_ROLE_MODE=operator-provisioned` and must remain unset when using `installer-managed`.
  - **External CLI access:** Append `?uselibpqcompat=true&sslmode=require` to Render external PostgreSQL 16 URLs as well as internal URLs when running CLI commands (`./lifecycle install`, `backup`, `restore`, `jobs`) so Node `pg` negotiates TLS cleanly without SSL mode warnings. Render PostgreSQL instances created via the Render CLI default to an empty IP allowlist; pass `--ip-allow-list` or add your workstation IP in Render before running external `psql` or `./lifecycle` connections.
- **Store identity, operator bootstrap & proxy:** `OPENLUP_CONFIGURATION`, `OPENLUP_PUBLIC_ORIGIN` (canonical `https://...`), `OPENLUP_INITIAL_ADMIN_EMAIL` (initial operator OTP email), `OPENLUP_TRUSTED_PROXY=private-cidr`, `OPENLUP_DATA_DIR=/var/data` (on `web` with its mounted disk).
- **Persisted secrets (>= 32 chars):** `OPENLUP_OTP_SECRET`, `OPENLUP_OAUTH_COOKIE_SECRET`, `OPENLUP_QUOTE_ACCEPTANCE_KEY` (or `OPENLUP_QUOTE_ACCEPTANCE_KEYRING`).
- **Worker & guarded test email:** `OPENLUP_RENEWAL_EVERY_SECONDS`, `OPENLUP_EMAIL_MODE`, `OPENLUP_EMAIL_FROM`, `OPENLUP_EMAIL_TEST_RECIPIENT`, `OPENLUP_EMAIL_TEST_RECIPIENTS` (comma-separated allowlist), `OPENLUP_EMAIL_TEST_WEBHOOK_URL`, `OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN`.

## Operational Notes

- `psql` rejects `uselibpqcompat=true`: use `?sslmode=require` with `psql`, and `?uselibpqcompat=true&sslmode=require` with Node `pg` and `./lifecycle` commands.
- `OPENLUP_EMAIL_FROM` expects a bare email address (for example `store@example.com`), not a display-name form like `Name <addr>`.
- `./lifecycle jobs status` requires the migrator/owner database URL, not the restricted runtime `DATABASE_URL`.

## Non-Superuser Render PostgreSQL 16 Role Bootstrap

Connect to `openlup-store-db` as the Render-provisioned database owner role (set that username in `OPENLUP_BOOTSTRAP_ROLE`) and run:

```sql
CREATE ROLE openlup_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<migrator-password>';
CREATE ROLE openlup_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<runtime-password>';
CREATE ROLE openlup_restore_provisioner NOLOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
GRANT openlup_restore_provisioner TO CURRENT_USER WITH SET TRUE;
SET ROLE openlup_restore_provisioner;
CREATE ROLE openlup_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<restore-password>';
RESET ROLE;
REVOKE openlup_restore_provisioner FROM CURRENT_USER GRANTED BY CURRENT_USER;
DROP ROLE openlup_restore_provisioner;
ALTER SCHEMA public OWNER TO pg_database_owner;
GRANT openlup_migrator TO CURRENT_USER WITH SET TRUE;
ALTER DATABASE <database_name> OWNER TO openlup_migrator;
REVOKE openlup_migrator FROM CURRENT_USER GRANTED BY CURRENT_USER;
```

Transferring `SCHEMA public` to `pg_database_owner` before transferring database ownership restores standard PostgreSQL 16 `public` schema ownership so `openlup_migrator` has `CREATE` on `public`. Using the transient `NOLOGIN CREATEROLE` provisioner ensures `openlup_restore` carries zero `pg_auth_members` edges without superuser privileges. Point `OPENLUP_INSTALL_DATABASE_URL` at `openlup_migrator` (with `?uselibpqcompat=true&sslmode=require` on Render internal and external URLs) and `DATABASE_URL` at `openlup_runtime`.

If you already ran `ALTER DATABASE <database_name> OWNER TO openlup_migrator;` before transferring `SCHEMA public`, a direct `ALTER SCHEMA public OWNER TO pg_database_owner;` fails with `must be able to SET ROLE "pg_database_owner"`. Recover as the Render-provisioned database owner role using:

```sql
GRANT openlup_migrator TO CURRENT_USER WITH SET TRUE;
ALTER SCHEMA public OWNER TO openlup_migrator;
SET ROLE openlup_migrator;
ALTER SCHEMA public OWNER TO pg_database_owner;
RESET ROLE;
REVOKE openlup_migrator FROM CURRENT_USER GRANTED BY CURRENT_USER;
```

## Cross-Host Transfer

Because `render.yaml` uses only standard Docker and environment variables:

1. On a brand-new target Render PostgreSQL 16 cluster, run the role bootstrap SQL above (including `ALTER SCHEMA public OWNER TO pg_database_owner;`) first, then restore the backup with `./lifecycle restore <archive> --database-url <target-url> --runtime-role <runtime-role>`. Using a database login with `CREATEROLE` (such as `openlup_migrator`) — or pre-creating the platform `NOLOGIN` group roles with `ADMIN OPTION` for the restore login — creates any missing cluster-global group roles and reconciles runtime memberships automatically. Keeping the same `OPENLUP_RESTORE_ROLE` name across source and target clusters preserves retained-import execute grants.
2. Copy the contents of `OPENLUP_DATA_DIR` (`/var/data`) if needed.
3. Carry over the same environment variables (especially `OPENLUP_OTP_SECRET`, `OPENLUP_OAUTH_COOKIE_SECRET`, and `OPENLUP_QUOTE_ACCEPTANCE_KEY`) and point `OPENLUP_PUBLIC_ORIGIN` / DNS to the new host.
4. Start the same starter container image on Railway or any container host with `OPENLUP_ROLE=web` and `OPENLUP_ROLE=worker`.
