---
kind: fix
audience: npm
---

Support optional `CRON_SECRET_PREVIOUS` secret rotation alongside `CRON_SECRET` across scheduler auth helpers and guards using constant-time comparison, reject non-ASCII and invalid opaque SKU path segments fail-closed in `@openlup/platform/fulfillment/omnipack` `listStockedSkus()`, record per-SKU stage and HTTP status diagnostics in `runFulfillmentProductSyncWorker`, isolate non-handover `state_conflict` errors in `verifyAndNormalizeFulfillmentObservation`, and safely percent-decode paths before sensitive-route checks in `createAnalyticsRoutePolicy`.

Migration: Existing two-argument `cronSecretMatches(presented, expected)` calls and `{ CRON_SECRET }` environments remain source- and runtime-compatible; `cronSecretMatches(presented, expected, previous?)` adds an optional third rotation parameter and `authorizeCron`, `verifyCronAuth`, `createVercelScheduler`, `createDeclarativeHttpScheduler`, `createNodeScheduler`, and `createScheduledJobHttpEntry` accept optional `CRON_SECRET_PREVIOUS?: string` alongside `CRON_SECRET?: string` (before: `cronSecretMatches(token, env.CRON_SECRET)` / `{ CRON_SECRET }`; after: `cronSecretMatches(token, env.CRON_SECRET, env.CRON_SECRET_PREVIOUS)` / `{ CRON_SECRET, CRON_SECRET_PREVIOUS }`). `ProductSyncResult` also adds optional `errors?: ProductSyncFailureDiagnostic[]` with no breaking change to existing callers.
