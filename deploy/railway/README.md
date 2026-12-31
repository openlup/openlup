# Deploy the OpenLup Starter on Railway

This manifest runs the unchanged OpenLup starter container image on Railway using PostgreSQL 16 and the portable `OPENLUP_ROLE` entrypoint (`host/entrypoint.ts`).

[`railway.json`](railway.json) is scoped specifically to the HTTP `web` service because it sets `"healthcheckPath": "/healthz"`. Configure **only** the `web` service's Railway Config-as-Code path to `deploy/railway/railway.json` (or copy it for the `web` service only). Do **not** apply `/healthz` to the HTTP-less `worker` or `install` services (or explicitly clear `healthcheckPath` on those services), otherwise Railway healthchecks will time out and fail those deploys. For a thin skeleton extraction, the starter `Dockerfile` automatically invokes `_managed/host/entrypoint.ts`.

## Topology

Build one container image from the starter `Dockerfile` and run three roles against one PostgreSQL 16 service:

| Service / Job | `OPENLUP_ROLE` | Purpose |
| --- | --- | --- |
| One-shot installer / pre-deploy | `install` | Runs `lifecycle.mjs install --json` against external PostgreSQL 16 and exits `0` on success (no HTTP `/healthz` healthcheck). |
| Web service | `web` | Serves HTTP storefront, account, operator, webhook, and `/healthz` endpoints on `0.0.0.0:$PORT` without an in-process worker. |
| Background worker | `worker` | Runs `host/worker.ts --standalone` for renewals, care, checkout recovery, and scheduled jobs (no HTTP `/healthz` healthcheck). |

When `OPENLUP_ROLE` is unset (for example in local Docker), the container defaults to `all` (web + supervised worker on port `4319`).

## Required Environment Variables

Set these variables in Railway service settings (never commit secrets into the repository):

### Database and installation

- `DATABASE_URL` — restricted PostgreSQL 16 runtime connection string for `OPENLUP_RUNTIME_ROLE`, used by `web` and `worker` (runtime refuses database-owner connections).
- `OPENLUP_INSTALL_DATABASE_URL` — PostgreSQL 16 qualified-admin connection string used only by the `install` job (falls back to `DATABASE_URL` when unset).
- `OPENLUP_INSTALL_ROLE_MODE` — `installer-managed` (default) or `operator-provisioned`.
- `OPENLUP_RUNTIME_ROLE`, `OPENLUP_RESTORE_ROLE` — distinct non-superuser database login roles required by external PostgreSQL installation.
- `OPENLUP_OPERATOR_ROLE` — required **only** when `OPENLUP_INSTALL_ROLE_MODE=operator-provisioned`; must remain **unset** when `OPENLUP_INSTALL_ROLE_MODE=installer-managed`.

### Store identity, proxy, and persistent state

- `OPENLUP_CONFIGURATION` — store configuration ID declared in `owned/store.config.ts` (for example `supplements`).
- `OPENLUP_PUBLIC_ORIGIN` — canonical external HTTPS origin (for example `https://store.example.com`).
- `OPENLUP_TRUSTED_PROXY` — set to `private-cidr` on the `web` service so Railway's reverse proxy forwards client addresses safely.
- `OPENLUP_DATA_DIR` — set to `/var/data` **only** on a service with its own Railway Volume mounted at `/var/data` (typically `web`). Because Railway Volumes attach to a single service only and the image runs as `USER node`, omit `OPENLUP_DATA_DIR` on `worker` and `install` (so they use writable `/application/.context`) unless you attach a dedicated volume to that service.
- `RAILWAY_RUN_UID` — set to `0` on any service with a Railway Volume attached at `/var/data`, because Railway mounts volumes owned by `root:root` while the starter container runs as `USER node`. Omit `OPENLUP_DATA_DIR` on services without a volume.
- `OPENLUP_INITIAL_ADMIN_EMAIL` — optional initial operator OTP email address bootstrapped on startup.

### Runtime secrets (persist across deploys and host moves)

- `OPENLUP_OTP_SECRET` — strong random secret (>= 32 characters).
- `OPENLUP_OAUTH_COOKIE_SECRET` — strong random secret (>= 32 characters).
- `OPENLUP_QUOTE_ACCEPTANCE_KEY` — strong random secret (>= 32 characters; or JSON keyring in `OPENLUP_QUOTE_ACCEPTANCE_KEYRING`).

### Optional worker and guarded test email variables

- `OPENLUP_RENEWAL_EVERY_SECONDS` — override standalone worker renewal cadence (integer `1`–`86400`).
- `OPENLUP_EMAIL_MODE` — `capture` (default), `disabled`, or `test`.
- `OPENLUP_EMAIL_FROM`, `OPENLUP_EMAIL_TEST_RECIPIENT`, `OPENLUP_EMAIL_TEST_RECIPIENTS` (comma-separated recipient allowlist), `OPENLUP_EMAIL_TEST_WEBHOOK_URL`, `OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN` (or `OPENLUP_EMAIL_API_KEY`) — guarded non-production test email delivery.

## External PostgreSQL 16 Role Bootstrap

> **Warning:** Railway's default PostgreSQL template may provision PostgreSQL 18, which is refused by the qualified-admin PostgreSQL 16 schema. Provision PostgreSQL 16 explicitly (for example using `ghcr.io/railwayapp-templates/postgres-ssl:16`).

Before running `OPENLUP_ROLE=install`, connect as the PostgreSQL 16 superuser and create the distinct non-superuser logins and target database:

```sql
CREATE ROLE openlup_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<migrator-password>';
CREATE ROLE openlup_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<runtime-password>';
CREATE ROLE openlup_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '<restore-password>';
CREATE DATABASE openlup_store OWNER openlup_migrator;
```

## Deployment Sequence

1. Provision a PostgreSQL 16 database in the Railway project (using a PostgreSQL 16 image such as `ghcr.io/railwayapp-templates/postgres-ssl:16`, not Railway's default PostgreSQL 18 template) and run the role bootstrap SQL above.
2. Run the one-shot installation (`OPENLUP_ROLE=install`, without `/healthz` healthcheck) before first boot and before schema-changing releases.
3. Deploy the `web` service (`OPENLUP_ROLE=web`, `OPENLUP_TRUSTED_PROXY=private-cidr`, Config-as-Code path set to `deploy/railway/railway.json`, volume mounted at `/var/data` with `OPENLUP_DATA_DIR=/var/data` and `RAILWAY_RUN_UID=0`) and verify `GET /healthz` returns HTTP 200.
4. Deploy the `worker` service (`OPENLUP_ROLE=worker`, without `/healthz` healthcheck and without `OPENLUP_DATA_DIR=/var/data` unless it has its own volume) using the same image and restricted `DATABASE_URL`.

## Portability

No Railway-specific SDK or application code is used. Moving a store to Render or any other container host requires only backing up and restoring the PostgreSQL 16 database (using `./lifecycle restore <archive> --database-url <target-url> --runtime-role <runtime-role>` with a login that has `CREATEROLE`, such as `openlup_migrator`, or pre-created platform `NOLOGIN` group roles with `ADMIN OPTION` for the restore login so cluster-global group roles and runtime memberships are created and reconciled automatically on a brand-new PostgreSQL 16 cluster; keeping the same `OPENLUP_RESTORE_ROLE` name across source and target clusters preserves retained-import execute grants), transferring `OPENLUP_DATA_DIR` state, and supplying the same environment variables.
