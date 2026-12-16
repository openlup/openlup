# Background jobs

Requires starter 1.6.0 or later; check `.starter-origin.json`.

Compose, inspect, and diagnose a store's scheduled and asynchronous background work from `@openlup/platform/composition` without duplicating platform internals or introducing double leases.

Use this guide alongside the [Jobs catalogue](jobs-catalogue.md), [Self-host background work](self-host.md#select-background-work), and [Diagnostics and retention](diagnostics-and-retention.md).

## Inspect jobs from the CLI

Query built-in job definitions offline or evaluate a store's composed job graph read-only before deploying:

```sh
npx openlup jobs list --json
npx openlup jobs show subscription-renewal --json
npx openlup jobs explain cron_cadence_quantized --json
npx openlup jobs doctor --app ./jobs-observations.mjs --runner-mode http-cron --json
```

Pass `--app <module>` exporting `createJobsInput()` (returning a `StoreJobsComposition` or `{ composition, runnerMode, hostTimeoutBudgetSeconds, runtimeIdentityStatus, observations }`) to run read-only diagnostics without starting a server or mutating database state.

## Choose a platform builder or custom job

Every platform-owned recurring workflow ships a typed thin builder in `@openlup/platform/composition`:

- **Transactional dispatch:** `createOutboxDispatchStoreJob` drains outbox events with `fencing: "self_fenced"`, enforces non-empty `requiredEffects`, and checks `assertHostBudgetMargin`.
- **Subscription lifecycle:** `createSubscriptionRenewalStoreJob` binds the whole renewal process (`expire -> retry -> stock-wait -> due`) for one `population` (default instance key `subscription-renewal:<population>`, legacy alias `subscriptions-renewal`, `self_fenced`); `createSubscriptionCareStoreJob` handles auto-resume, lifecycle notices, and bounded win-back episodes (`self_fenced`).
- **Checkout and promotions:** `createCheckoutRecoveryStoreJob` runs reminder waves (`outer_lease`, default 300 s); `createPromotionClaimSweepStoreJob` sweeps expired reservation holds (`outer_lease`, default 300 s) inside the SQL catalog-promotion readiness freshness window.
- **Health and bounded retention:** `createPlatformWatchdogStoreJob` (`self_fenced`), `createEmailHealthWatchdogStoreJob` (`outer_lease`), `createJobRunsPruneStoreJob` (`outer_lease`), and `createCustomerDiagnosticPruneStoreJob` (`outer_lease`, bounded batch size `1..500`).

See every default schedule, runtime parameter, SQL constraint, and 6-fact `policyRefs` link in the [Jobs catalogue](jobs-catalogue.md).

## Compose store jobs and custom extensions

Pin your store's exact job list and custom store-owned extensions with `composeStoreJobs`:

```ts nocheck
// Conceptual snippet illustrating @openlup/platform/composition imports in an application module.
import {
  composeStoreJobs,
  createOutboxDispatchStoreJob,
  createSubscriptionRenewalStoreJob,
} from "@openlup/platform/composition";

export const storeJobs = composeStoreJobs(
  [
    createOutboxDispatchStoreJob({
      requiredEffects: ["email"],
      budgetMs: 8000,
      hostTimeoutMs: 15000,
      runDispatch: async () => drainOutbox(),
    }),
    createSubscriptionRenewalStoreJob({
      population: "retail",
      runRenewalGroup: async ({ population }) => runRenewals(population),
    }),
    {
      definitionId: "erp-sync",
      scope: "erp",
      owner: "store",
      editability: "codeLocked",
      sourcePointer: "application/erp-sync",
      schedule: { kind: "cron", expression: "*/10 * * * *" },
      fencing: "outer_lease",
      lease: { seconds: 300 },
      run: async () => syncOrdersToErp(),
    },
  ],
  {
    storeId: "my-store",
    profile: "native",
    buildId: "release-build",
    locked: ["erp-sync"],
  },
);
```

- Pass `() => storeJobs.jobs` to `createNodeHost({ scheduledJobs, jobLease, ... })` to execute composed `ScheduledJob[]` entries in-process via `runScheduledJob`; or map `projectCronManifest(storeJobs).crons` entries (`{ jobId: cron.instanceKey, schedule: cron.schedule, path: cron.path }`) into `serveNode({ schedulerJobs, scheduledJobHandlers })` when hosting `ScheduledJobDeclaration[]` routes — see [Self-host background work](self-host.md#select-background-work).
- `composeStoreJobs` produces a static JSON-safe `projection` and deterministic `definitionDigest` independent of wall-clock timestamps. Keep time-dependent state (`asOf`, `pausedUntil`, active overrides, live schedule previews) in `projectStoreJobsDeployment`.
- Marking a custom job `editability: "codeLocked"` (or listing it in `locked`) prevents overrides in `composeStoreJobs` (`store_jobs_locked_cannot_unlock` / `store_jobs_locked_effects_immutable`) and surfaces `job_code_locked_override_detected` if a stale database override exists.

## Enforce fencing, outbox effects, and host margins

- **Never double-lease a self-fenced job:** `outbox-dispatch`, `subscription-renewal`, `subscription-care`, and `platform-watchdog` own internal SQL locks (`fencing: "self_fenced"`). Supplying an outer `leaseSeconds` on domain builders throws `store_job_double_lease_forbidden`, and attaching an outer `lease` to a `self_fenced` definition in `composeStoreJobs` throws `scheduled_job_self_fenced_forbids_lease`. Conversely, `outer_lease` jobs without internal SQL locks require an explicit positive `lease` duration (`store_job_lease_required` / `scheduled_job_outer_lease_required`).
- **Keep one admission gate and shared effect handlers on outbox:** Runtime pause and dispatch controls gate both scheduled cron drains and immediate post-commit drains. Register all required downstream handlers (for example email plus ERP or CRM sync) together via `requiredEffects` so one worker path cannot mark an outbox row complete before a sibling handler runs.
- **Leave host margin headroom:** Call `assertHostBudgetMargin` (or pass `hostTimeoutMs` to builders) so `softBudgetMs` / `timeoutMs` leaves at least `DEFAULT_HOST_MARGIN_MS` (2000 ms) before serverless or HTTP route timeouts abort an in-flight batch.

## Account for cron quantization and SQL readiness windows

- **Discrete cron ticks quantize intervals:** On a 60 s HTTP cron clock, a `90 s` `cadence_seconds` gate skips every second 60 s tick and fires every `120 s` in the worst case. `projectCronManifest` and `evaluateJobHealth` compute `projectedMaxGapSeconds` (`effectiveIntervalSeconds + queueDelaySeconds + estimatedRunDurationSeconds`), include active `isRunning` duration in `observedGapSeconds`, and emit `cron_cadence_quantized` or `job_constraint_max_gap_exceeded`.
- **Honor SQL freshness constraints:** Catalog promotion readiness SQL checks require `promotion-claim-sweep` success within `15 minutes` (900 s) and `platform-watchdog` `promotionReady=true` within `6 hours` (21600 s). Widening their schedules past those thresholds triggers `job_constraint_max_gap_exceeded` in `projectCronManifest` and `openlup jobs doctor`.
- **Verify runtime identity before scheduling:** Ensure environment runtime identity is seeded (`job_runtime_identity_unseeded`) and matches the deployed host (`job_runtime_identity_mismatch`) before enabling cron dispatch, especially after database clones or restores.

## Manage runtime job controls and settings CAS

Apply audited runtime control updates against `v4` job controls and `commerce_settings` with compare-and-set guards:

```sh
npx openlup jobs diff subscription-renewal --app ./jobs-app.mjs --pause-for 30m --database-url "$DATABASE_URL" --json
npx openlup jobs apply subscription-renewal --app ./jobs-app.mjs --expected-head 1 --approve-digest <sha256> --idempotency-key <key> --executor op-1 --approved-by ticket-1 --pause-for 30m --force-critical --database-url "$DATABASE_URL" --json
npx openlup jobs receipt subscription-renewal --key <key> --database-url "$DATABASE_URL" --json
npx openlup settings apply <key> --value '<json>' --expected-digest <sha256|absent> --database-url "$DATABASE_URL" --json
```

- `openlup jobs diff` resolves a single composed `instanceKey`, computes the canonical `approvalDigest`, and refuses `codeLocked` jobs (`--force-critical` cannot unlock `codeLocked`).
- `openlup jobs apply` requires `--expected-head`, `--approve-digest`, `--idempotency-key`, `--executor`, `--approved-by`, `--ttl <duration>` (or `--permanent-base`) on `--runtime-config`, and `--force-critical` when disabling or pausing critical jobs; use `--dry-run` to preview in a rolled-back transaction or `--export-sql` for offline execution, then recover uncertain network outcomes with `openlup jobs receipt`.
- `openlup settings apply --expected-digest <sha256|absent>` binds writes to the digest reported by `openlup settings diff` (`absent` serializes new rows atomically under `READ COMMITTED`, including with `--export-sql --expected-digest absent`).

## Mount store jobs in the neutral starter

In the neutral-store application, export an optional `storeJobs` binding (a `composeStoreJobs(...)` result or `{ composition, runnerMode, cronSecretEnv, lease }`) from `owned/host-mount.ts`. Omitting `storeJobs` keeps `/api/cron/*` disabled across upgrades; exporting it registers `CRON_SECRET`-authenticated `/api/cron/<instanceKey>` handlers on the starter server and exposes the managed starter jobs entrypoint for `openlup jobs doctor|diff|apply` (see the extracted starter's customization guide for full and thin-skeleton `--app` paths).
