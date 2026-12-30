# Deploy the OpenLup Starter on Render

This Render Blueprint deploys the unchanged OpenLup starter container image with a web service, a standalone background worker, a persistent disk, and managed PostgreSQL 16.

Copy [`render.yaml`](render.yaml) into the root of your extracted starter repository and create a Blueprint in Render. If you extracted a thin skeleton layout (`_managed/`), update `preDeployCommand` in `render.yaml` to:

```sh
OPENLUP_ROLE=install node --experimental-strip-types _managed/host/entrypoint.ts
```

## Services Declared

- **`openlup-store-web`** (`type: web`, `OPENLUP_ROLE=web`): runs `host/server.ts` on `0.0.0.0:$PORT`, sets `OPENLUP_TRUSTED_PROXY=private-cidr`, mounts a persistent disk at `/var/data` (`OPENLUP_DATA_DIR=/var/data`), checks `GET /healthz`, and runs `OPENLUP_ROLE=install` in `preDeployCommand` before traffic cutover.
- **`openlup-store-worker`** (`type: worker`, `OPENLUP_ROLE=worker`): runs `host/worker.ts --standalone` against the same PostgreSQL 16 database.
- **`openlup-store-db`** (`postgresMajorVersion: "16"`): managed PostgreSQL 16 database.

## Environment Variable Contract

Every secret and store-specific value is marked `sync: false` in `render.yaml` and entered in the Render dashboard during Blueprint creation. The variable names match the [Railway deployment guide](../railway/README.md) identically:

- **Database & install:** `DATABASE_URL` (override with your restricted runtime login URL when using separated roles), `OPENLUP_INSTALL_DATABASE_URL`, `OPENLUP_INSTALL_ROLE_MODE`, `OPENLUP_RUNTIME_ROLE`, `OPENLUP_RESTORE_ROLE`, `OPENLUP_OPERATOR_ROLE`.
- **Store identity & proxy:** `OPENLUP_CONFIGURATION`, `OPENLUP_PUBLIC_ORIGIN` (canonical `https://...`), `OPENLUP_TRUSTED_PROXY=private-cidr`, `OPENLUP_DATA_DIR=/var/data`.
- **Persisted secrets (>= 32 chars):** `OPENLUP_OTP_SECRET`, `OPENLUP_OAUTH_COOKIE_SECRET`, `OPENLUP_QUOTE_ACCEPTANCE_KEY` (or `OPENLUP_QUOTE_ACCEPTANCE_KEYRING`).
- **Worker & guarded test email:** `OPENLUP_RENEWAL_EVERY_SECONDS`, `OPENLUP_EMAIL_MODE`, `OPENLUP_EMAIL_FROM`, `OPENLUP_EMAIL_TEST_RECIPIENT`, `OPENLUP_EMAIL_TEST_WEBHOOK_URL`, `OPENLUP_EMAIL_TEST_WEBHOOK_TOKEN`.

## Cross-Host Transfer

Because `render.yaml` uses only standard Docker and environment variables:

1. Back up PostgreSQL 16 and restore it on the target host.
2. Copy the contents of `OPENLUP_DATA_DIR` (`/var/data`) if needed.
3. Carry over the same environment variables (especially `OPENLUP_OTP_SECRET`, `OPENLUP_OAUTH_COOKIE_SECRET`, and `OPENLUP_QUOTE_ACCEPTANCE_KEY`) and point `OPENLUP_PUBLIC_ORIGIN` / DNS to the new host.
4. Start the same starter container image on Railway or any container host with `OPENLUP_ROLE=web` and `OPENLUP_ROLE=worker`.
