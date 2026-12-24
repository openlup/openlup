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

## Release held recurring jobs

This section needs starter 1.18.0 or later.

A restored database does not know what happened after its backup. A renewal that was paid in the meantime is still due there, and a cancelled subscription is still active. The starter can therefore hold its recurring jobs. While they are held, no renewal, automatic resume, reminder or order mail runs, also not for new orders. The recurring tax posting waits too, but a signed payment event still posts the tax of its own sale. The worker, the commands and `/api/cron/<instanceKey>` answer `starter_jobs_held`. The shop still sells, and it still takes signed payment events, account actions, `repair-activation` and `renewal-result`. A payment that `renewal-result` records settles its renewal at once. Its mail and its tax posting wait for the release.

1. Stop the original store for good. Stop your own processes that charge, mail or post tax, and every older version of the starter. The hold reaches only this version of the starter and the jobs with a row in `platform_job_controls`.
2. Read the lists. The command changes nothing:

   ```sh
   ./lifecycle jobs
   ```

   It shows when the jobs were held and which renewals the release charges at once. It also shows the orders that were open at the backup, with the payment references of the provider. If a restore put earlier databases aside, it compares with each one that is newer than the backup. The lists hold only what the databases know, so also compare the payments at the provider since the backup. In an older database with two demos, the hold and the release cover both. The due renewals and the tax postings listed are those of the store of the command. `dueRenewalsOfOtherStore` counts the due renewals of the other demo, which its own worker charges after the release. A renewal with `waitsForStock` is charged only if its stock is back. One that a worker had started just before follows when that worker's time is over.
3. For each successful payment since the backup, find its order in the panel. If the order is there and unpaid, send the payment event again, then look at the order. Do this before you pause a subscription, because a pause cancels a declined order. If a renewal was paid and its order is not here, follow the row for that case below, also when there is no previous database to compare with.
4. Correct each case in the lists. If a subscription is paused here with an end, resume it before you pause it without an end. If the panel refuses the resume because the card can no longer be charged, cancel the subscription. The customer can order again with another card. After several restores, or after you went back to a newer backup, first settle [which state is right](../../upgrade/database-migrations.md#after-a-restore):

   | In the previous database | In this store |
   | --- | --- |
   | Cancelled | Repeat it. |
   | Paused, with or without an end | Pause without an end. If the pause there has an end, resume the subscription after the release and move its next date to `nextDateAfterPause` at once. Do this while a resume still gives an earlier date than that, also before `resumesAt`, because the panel only moves a date later. If the resume already gives a later date, the next delivery comes on that date. |
   | Cancelled or paused, but that is the older state | Pause without an end. After the release, resume the subscription before its next date, which then stays. After that date, a resume moves it to the next interval, and the customer misses a delivery. |
   | Active, but paused here with an end | Resume it here, then follow the next row. |
   | A later next date | Move the date to the same day or, if the case stays, to the next one. If the panel refuses because the old date is near or the new one is too far away, pause without an end. After the release, resume the subscription and move its date. |
   | A renewal with a payment, and its order is here, also when its payment is still open here | Send the payment event again. If the order stays unpaid or the case stays, record the payment with `./lifecycle renewal-result`. The starter's support exceptions guide describes it. If that refuses too, follow the next row. |
   | A paid renewal, and its order is not here | Pause and resume the subscription, so that it is active with the same next date as there. Without a previous database, the next date must be at least one interval after the day of the payment. If it is earlier, move it. If the case stays, move the date to the next day. If it still stays, the payment was not applied there: pause without an end or cancel, as in the next row. Send the paid parcel from the old order, or refund it, unless one of them is already done. |
   | A renewal sent to the provider without a result, and its order is not here | Pause the subscription without an end, or cancel it. After the release, look the payment up at the provider. Resume the subscription only when the provider has a final result. If it was paid, the next date must be at least one interval after the day of the payment, and the parcel follows the row above. |
   | An erased customer | Cancel the customer's active and paused subscriptions first, because they block the erasure. Then repeat the erasure with the application that did it, because the starter brings none. |

   An entry with `here: null` is a subscription whose number this store does not know. The same purchase can have a new number here, because the payment event that you sent again in step 3 created the subscription again. The release does not stop for it, so find the customer by e-mail and follow the table. Change only the subscription that began with that payment. If there is none here, change nothing.

   If the panel refuses a pause or a cancellation because a payment is open, first send the event with the result of that payment again, also when it was declined. Then repeat the step. If the panel still refuses, record the payment with `renewal-result`, also when its order is already paid, and repeat the step. That command works while the jobs are held.

   If the payment was declined and the panel still refuses, this version cannot record the decline. It cannot cancel the open payment either. In a store that connects its own retries, the first run after the release can read the decline at the provider, and the next one charges the customer again. Do this before the release:

   - Look the payment up at the provider again. If it was paid after all, start again with the event and `renewal-result`, until the panel accepts the pause or the cancellation.
   - Otherwise cancel the payment at the provider, and check there that it is cancelled. It can then never be paid. If the provider cannot cancel it, do not release yet.
   - Check at the provider that no event of this payment still waits to be sent to the store. If one waits, do not release until it has arrived here or the provider has given up on it. If it has given up, run `./lifecycle down` and `./lifecycle up`, so that no earlier request for it is still running here, and send it again. Then repeat the pause or the cancellation. If the panel accepts it now, this payment needs no other step and no rename.
   - If the panel still refuses, remove every saved card of this customer at the provider, so that no retry can charge it. Other subscriptions of the customer then need a new card too.
   - Correct every other case. Then rename the previous database, as shown below, and release.

   After the release, look at the subscription every day, and cancel or pause it as soon as the panel allows it. Do not send an event of this payment again. If the customer was erased in the previous database, repeat the erasure after the cancellation.

   If a next date still has to move after the release, resume the subscription only when it cannot be charged soon:

   - A resume keeps a next date in the future. It moves a past one by whole intervals to the first date in the future. The panel only moves a date later, never back. Only the customer can choose an earlier day, in the account. By default it is at least three days ahead.
   - Resume only when the date after the resume is at least four days away. Otherwise wait until that date has passed. If you made the edit window longer than three days, add a day to your edit window.
   - Move the date at once after the resume, then compare its day and time again. If it is still earlier, move it to the next day, because a move within one day of the store's time zone changes nothing.
   - If the panel refuses the move, pause without an end again and repeat these steps later. An earlier date charges the customer too early.

5. Read `./lifecycle jobs` again. Keep its output until every step after the release is done, because the lists are gone then, and you still need `nextDateAfterPause`. Then use the command that it shows:

   ```sh
   ./lifecycle jobs release <held-since>
   ```

The release refuses with `starter_jobs_release_differences` while a previous database shows that a customer would be charged wrongly, or was erased there and is still in this store. Only the repeated erasure removes that last case. If you restored to undo a wrong erasure, do not repeat it: correct every other case, then rename the previous database as shown below. With several previous databases, the latest date counts. There is no option to release in spite of a case. Where nothing else removes the case of a subscription, pause it without an end, or cancel it. Without a previous database there is nothing to compare, and the release says so. If the shop ran after the backup, its cancellations, pauses and later dates since then are unknown. Pause every subscription without an end before the release, unless another source confirms its state.

A previous database that cannot be read stops the release too. Run `./lifecycle up` once and try again. If it still cannot be read, compare the payments at the provider yourself. The cancellations, pauses, later dates and erasures in that database are unknown too. Pause every subscription without an end, unless another source confirms its state, such as the mails with the customer. Then rename the database, so that the release no longer compares with it. This keeps its data. After the release, resume each paused subscription when the customer confirms it:

```sh
PROJECT=$( (cd .context && cat compose-project) 2>/dev/null) && [ -n "$PROJECT" ] ||
  { printf '%s\n' 'Run ./lifecycle up first.' >&2; exit 1; }
docker compose --project-name "$PROJECT" exec database psql -U starter_install -d neutral_store \
  -c 'ALTER DATABASE <name> RENAME TO <name>_unread'
```

The release charges due renewals at the next pass and sends the waiting order mail and renewal notices. Automatic checkout reminders that are already planned or due are discarded, because their orders can be paid. Of the reminders that are due but not planned yet, it covers those of the 1,000 oldest open orders of the last day, for each reminder and each mail setup. If a step fails, the store stays held.

Release before you go back to an earlier version of the starter. An earlier version ignores the hold for order mail and tax postings, but its other jobs stay paused.

If the record of the hold is damaged, the commands cannot read it, and the jobs stay held. First read the old record:

```sql
SELECT value_text FROM public.commerce_settings WHERE key = 'starter_jobs_hold';
```

Then write a new one with the time under `backupAt` in the old record, also if you have restored a newer backup since. If you cannot read it, use the time of the oldest backup that this store comes from, or an earlier time. With a later time, the release can leave out a previous database. If the old record shows times under `paused`, put that object in place of `{}`. These are the pauses that an operator had set before the hold:

```sql
UPDATE public.commerce_settings SET value_text = json_build_object('backupAt', '2026-12-24T01:00:00Z',
  'heldAt', (to_json(now() AT TIME ZONE 'UTC') #>> '{}') || 'Z', 'reason', 'restored', 'paused', '{}'::json)::text
WHERE key = 'starter_jobs_hold';
```

To open the database for it, use the `docker compose` command above without its last line. Then start again at step 2. If you cannot read the earlier pauses but know of one, write it into the object as `{"<job name>": "<time>"}`, for example with the time `2027-02-01T00:00:00Z`.
