# Deploy the OpenLup Starter on Railway

This manifest runs the unchanged OpenLup starter container image on Railway using PostgreSQL 16 and the portable `OPENLUP_ROLE` entrypoint (`host/entrypoint.ts`).

Copy [`railway.json`](railway.json) into the root of your extracted starter repository (or point your Railway service's config-as-code path to it). For a thin skeleton extraction, the starter `Dockerfile` automatically invokes `_managed/host/entrypoint.ts`.

## Topology

Build one container image from the starter `Dockerfile` and run three roles against one PostgreSQL 16 service:

| Service / Job | `OPENLUP_ROLE` | Purpose |
| --- | --- | --- |
| One-shot installer / pre-deploy | `install` | Runs `lifecycle.mjs install --json` against external PostgreSQL 16 and exits `0` on success. |
| Web service | `web` | Serves HTTP storefront, account, operator, webhook, and `/healthz` endpoints on `0.0.0.0:$PORT` without an in-process worker. |
| Background worker | `worker` | Runs `host/worker.ts --standalone` for renewals, care, checkout recovery, and scheduled jobs. |

When `OPENLUP_ROLE` is unset (for example in local Docker), the container defaults to `all` (web + supervised worker on port `4319`).

## Required Environment Variables

Set these variables in Railway service settings (never commit secrets into the repository):

### Database and installation

- `DATABASE_URL` — PostgreSQL 16 runtime connection string used by `web` and `worker`.
- `OPENLUP_INSTALL_DATABASE_URL` — PostgreSQL 16 qualified-admin connection string used only by the `install` job (falls back to `DATABASE_URL` when unset).
- `OPENLUP_INSTALL_ROLE_MODE` — `installer-managed` (default) or `external-managed`.
- `OPENLUP_RUNTIME_ROLE`, `OPENLUP_RESTORE_ROLE`, `OPENLUP_OPERATOR_ROLE` — database login roles required by external PostgreSQL installation.

### Store identity, proxy, and persistent state

- `OPENLUP_CONFIGURATION` — store configuration ID declared in `owned/store.config.ts` (for example `supplements`).
- `OPENLUP_PUBLIC_ORIGIN` — canonical external HTTPS origin (for example `https://store.example.com`).
- `OPENLUP_TRUSTED_PROXY` — set to `private-cidr` on the `web` service so Railway's reverse proxy forwards client addresses safely.
- `OPENLUP_DATA_DIR` — set to `/var/data` and attach a Railway Volume mounted at `/var/data` for persistent runtime state.

### Runtime secrets (persist across deploys and host moves)

- `OPENLUP_OTP_SECRET` — strong random secret (>= 32 characters).
- `OPENLUP_OAUTH_COOKIE_SECRET` — strong random secret (>= 32 characters).
- `OPENLUP_QUOTE_ACCEPTANCE_KEY` — strong random secret (>= 32 characters; or JSON keyring in `OPENLUP_QUOTE_ACCEPTANCE_KEYRING`).

### Optional worker and guarded test email variables

- `OPENLUP_RENEWAL_EVERY_SECONDS` — override standalone worker renewal cadence (integer `1`–`86400`).
- `OPENLUP_EMAIL_MODE` — `capture` (default), `disabled`, or `test`.
- `OPENLUP_EMAIL_FROM`, `OPENLUP_EMAIL_TEST_RECIPIENT` (or `OPENLUP_EMAIL_TEST_RECIPIENTS`), `OPENLUP_EMAIL_TEST_WEBHOOK_URL`, `OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN` (or `OPENLUP_EMAIL_API_KEY`) — guarded non-production test email delivery.

## Deployment Sequence

1. Provision a PostgreSQL 16 database in the Railway project.
2. Run the one-shot installation (`OPENLUP_ROLE=install`) before first boot and before schema-changing releases.
3. Deploy the `web` service (`OPENLUP_ROLE=web`, `OPENLUP_TRUSTED_PROXY=private-cidr`) and verify `GET /healthz` returns HTTP 200.
4. Deploy the `worker` service (`OPENLUP_ROLE=worker`) using the same image and shared environment variables.

## Portability

No Railway-specific SDK or application code is used. Moving a store to Render or any other container host requires only migrating the PostgreSQL 16 database, transferring `OPENLUP_DATA_DIR` state, and supplying the same environment variables.
