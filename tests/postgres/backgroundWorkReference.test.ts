import { createHash, randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildOutboxEnqueue,
  composeHandlers,
  runOutboxDispatchWorker,
  uniqueRegistry,
  type OutboxDispatchConfig,
  type OutboxHandler,
} from "@openlup/outbox";
import { createPostgresOutboxStore } from "@openlup/outbox/postgres";
import {
  composeStoreJobs,
  createCheckoutRecoveryStoreJob,
  createCustomerDiagnosticPruneStoreJob,
  createEmailHealthWatchdogStoreJob,
  createJobRunsPruneStoreJob,
  createOutboxDispatchStoreJob,
  createPlatformWatchdogStoreJob,
  createPromotionClaimSweepStoreJob,
  createSubscriptionCareStoreJob,
  createSubscriptionRenewalStoreJob,
  evaluateJobHealth,
  projectCronManifest,
} from "@openlup/platform/composition";
import { createPostgresPlatformJobRunLedger } from "@openlup/platform/job-ledger";
import {
  evaluateBackgroundWorkPublishGate,
  type BackgroundWorkVerdict,
} from "@openlup/platform/lifecycle";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedAdminPostgresStartupOptions,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
import { createPostgresPromotionClaimSweepPort } from "@openlup/platform/promotions";
import { runScheduledJob } from "@openlup/platform/scheduler";
import {
  buildDunningRetryAttemptKeys,
  classifyDunningRetryPrepareTransition,
} from "@openlup/platform/subscriptions";
import {
  closePostgres,
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from "../helpers/postgresContainer.js";
import { tryLeaseTemplateDatabase, type PgTemplateLease } from "../helpers/pgTemplateBroker.js";

const PASSWORD = "synthetic-conformance";
const INVOCATION = { triggerKind: "scheduler", invocationSource: "reference-proof" } as const;
const WORKER_INVOCATION = { triggerKind: "worker", invocationSource: "reference-proof" } as const;
const BUILD_AT = "2099-05-01T12:00:00.000Z";
const CYCLE_AT = "2099-05-01T00:00:00.000Z";

const OUTBOX_CONFIG: OutboxDispatchConfig = {
  batchSize: 5,
  maxAttempts: 5,
  visibilitySeconds: 120,
  backoffBaseSeconds: 1,
  backoffCapSeconds: 60,
  snoozeSeconds: 30,
  maxSnoozes: 10,
  softBudgetMs: 30_000,
};

async function install(connectionString: string, installation: PlatformPostgresInstallation): Promise<void> {
  const pool = new Pool({
    connectionString,
    options: installation.generation === "qualified-v2"
      ? qualifiedPostgresStartupOptions(installation)
      : installation.generation === "qualified-admin"
        ? qualifiedAdminPostgresStartupOptions(installation)
        : undefined,
  });
  try {
    await createPlatformPostgresMigrationRunner({ connectionString }, { installation, poolFactory: () => pool }).apply();
  } finally {
    await pool.end();
  }
}

async function closeLeasedPostgres(
  container: PostgresContainer | undefined,
  pools: readonly (Pool | undefined)[],
  lease: PgTemplateLease | null,
): Promise<void> {
  const activePools = pools.filter((pool): pool is Pool => Boolean(pool));
  for (const pool of activePools) pool.on("error", () => {});
  let closeError: unknown;
  try {
    await closePostgres(container, activePools);
  } catch (error) {
    closeError = error;
  }
  let releaseError: unknown;
  if (lease) {
    try {
      await lease.release();
    } catch (error) {
      releaseError = error;
    }
  }
  if (closeError !== undefined) throw closeError;
  if (releaseError !== undefined) throw releaseError;
}

async function callSql(db: Pool | PoolClient, fn: string, args: unknown[]) {
  const res = await db.query(
    `SELECT public.${fn}(${args.map((_, idx) => `$${idx + 1}`).join(",")}) AS result`,
    args,
  );
  return res.rows[0]?.result;
}

function makeTrustedVerdict(input: {
  tier: "fixture_preview" | "postgres_sandbox";
  observer: "fixture" | "package";
  scenario: string;
  passed: boolean;
  negativeControlPassed?: boolean;
  storeId: string;
  buildId: string;
  configDigest: string;
  profile: string;
  observedEffects?: readonly string[];
}): BackgroundWorkVerdict {
  return {
    formatVersion: 1,
    storeId: input.storeId,
    profile: input.profile,
    buildId: input.buildId,
    configDigest: input.configDigest,
    build: {
      source: "ci-build",
      proofFile: null,
      packages: [{ name: "@openlup/platform", version: "1.14.0" }],
      clients: [{ name: "storefront", digest: "a".repeat(64) }],
    },
    provenance: "ci",
    tier: input.tier,
    observer: input.observer,
    scenario: input.scenario,
    passed: input.passed,
    completedAt: "2099-05-01T12:00:00.000Z",
    durationMs: 250,
    negativeControlPassed: input.negativeControlPassed ?? true,
    ...(input.observedEffects ? { requiredEffectsVerified: [...input.observedEffects] } : {}),
  };
}

for (const generation of ["legacy", "qualified-v2"] as const) {
  describe(`background work Two-Store reference proof: ${generation}`, () => {
    let container: PostgresContainer | undefined;
    let brokerLease: PgTemplateLease | null = null;
    let admin: Pool;
    let runtime: Pool;
    let peerRuntime: Pool;

    beforeAll(async () => {
      brokerLease = await tryLeaseTemplateDatabase(generation, `bw-ref-${generation}`);
      let runtimeUrl: string;
      if (brokerLease) {
        admin = new Pool({ connectionString: brokerLease.ownerUrl });
        runtimeUrl = generation === "qualified-v2" ? brokerLease.runtimeUrl : brokerLease.ownerUrl;
      } else {
        container = await runPostgresContainer({ name: `bw-ref-${generation}-${process.pid}`, password: PASSWORD });
        if (!(await waitForPostgresTcpReady(container.connectionString))) {
          throw new Error("Background work reference PostgreSQL unavailable");
        }
        admin = new Pool({ connectionString: container.connectionString });
        let installation: PlatformPostgresInstallation = { generation: "legacy" };
        if (generation === "qualified-v2") {
          for (const role of ["bw_ref_runtime", "bw_ref_restore"]) {
            await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`);
          }
          installation = {
            generation,
            roleMode: "installer-managed",
            bootstrapLogin: "postgres",
            migrationLogin: "postgres",
            runtimeLogin: "bw_ref_runtime",
            restoreLogin: "bw_ref_restore",
          };
        }
        await install(container.connectionString, installation);
        const endpoint = new URL(container.connectionString);
        if (generation === "qualified-v2") {
          endpoint.username = "bw_ref_runtime";
          endpoint.password = PASSWORD;
        }
        runtimeUrl = endpoint.toString();
      }
      runtime = new Pool({ connectionString: runtimeUrl });
      peerRuntime = new Pool({ connectionString: runtimeUrl });

      await admin.query(`
        CREATE TABLE IF NOT EXISTS public.test_bw_effect_receipts (
          event_id uuid NOT NULL,
          effect_key text NOT NULL,
          recorded_at timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY (event_id, effect_key)
        );
        GRANT SELECT, INSERT, DELETE ON public.test_bw_effect_receipts TO PUBLIC;
      `);
    }, postgresSetupTimeoutMs);

    afterAll(async () => {
      const lease = brokerLease;
      brokerLease = null;
      await closeLeasedPostgres(container, [peerRuntime, runtime, admin], lease);
    }, postgresTeardownTimeoutMs);

    beforeEach(async () => {
      await admin.query(`
        DELETE FROM public.test_bw_effect_receipts;
        DELETE FROM public.outbox_events;
        DELETE FROM public.outbox_dormant_event_types;
        DELETE FROM public.platform_job_runs;
        DELETE FROM public.platform_job_controls WHERE job_name NOT IN ('customer-diagnostic-prune', 'channel-order-pull');
      `);
    });

    it("Store A (One-Time Store): composes non-subscription jobs, quantizes cron, and executes sweep, retention & diagnostic prune on PG", async () => {
      const ledger = createPostgresPlatformJobRunLedger(runtime, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "store_a_job_failed",
      });

      const staleAnchorRunId = randomUUID();
      const stalePrunableRunId = randomUUID();
      await admin.query(
        `INSERT INTO public.platform_job_controls (job_name, enabled, active_driver)
         VALUES ('stale-prunable-job', true, 'scheduler') ON CONFLICT (job_name) DO NOTHING`,
      );
      await admin.query(
        `INSERT INTO public.platform_job_runs (id, job_name, driver, status, created_at, started_at, finished_at)
         VALUES
           ($1::uuid, 'stale-prunable-job', 'scheduler', 'success', now() - interval '95 days', now() - interval '95 days', now() - interval '95 days'),
           ($2::uuid, 'stale-prunable-job', 'scheduler', 'success', now() - interval '90 days', now() - interval '90 days', now() - interval '90 days')`,
        [stalePrunableRunId, staleAnchorRunId],
      );

      const segmentId = randomUUID();
      await admin.query(
        `INSERT INTO public.customer_diagnostic_segments
           (id, credential_hash, started_at, last_seen_at, expires_at)
         VALUES ($1::uuid, $2, now() - interval '2 days', now() - interval '2 days', now() - interval '1 hour')`,
        [segmentId, "c".repeat(64)],
      );
      await admin.query(
        `INSERT INTO public.customer_diagnostic_events
           (segment_id, client_event_key, payload_fingerprint, action, phase, code, ingest_request_id, received_at, expires_at)
         VALUES ($1::uuid, $2::uuid, $3, 'checkout', 'submit', 'ok', 'req-1', now() - interval '2 days', now() - interval '1 hour')`,
        [segmentId, randomUUID(), "d".repeat(64)],
      );

      let emailMetricsHealthy = true;
      const storeA = composeStoreJobs([
        createOutboxDispatchStoreJob({
          requiredEffects: ["email"],
          budgetMs: 30_000,
          hostTimeoutMs: 60_000,
          runDispatch: async () => ({ checked: 0, updated: 0, failures: 0 }),
        }),
        createCheckoutRecoveryStoreJob({
          scope: "one-time-main",
          schedule: { kind: "cadence_seconds", seconds: 90 },
          leaseSeconds: 300,
          runRecovery: async () => ({ checked: 0, updated: 0, failures: 0 }),
        }),
        createPromotionClaimSweepStoreJob({
          sweep: (input) => createPostgresPromotionClaimSweepPort(runtime).sweep(input),
        }),
        createPlatformWatchdogStoreJob({
          runWatchdog: async () => ({ checked: 1, updated: 1, failures: 0 }),
        }),
        createJobRunsPruneStoreJob({
          executor: runtime,
          olderThanDays: 30,
          batchLimit: 100,
          maxBatches: 2,
        }),
        createCustomerDiagnosticPruneStoreJob({
          executor: runtime,
          batchSize: 50,
          maxBatches: 2,
        }),
        createEmailHealthWatchdogStoreJob({
          timeoutMs: 5_000,
          hostTimeoutMs: 10_000,
          readMetrics: async () => (
            emailMetricsHealthy
              ? { attempted: 10, sent: 10, permanentFailures: 0 }
              : { attempted: 10, sent: 9, permanentFailures: 1 }
          ),
          evaluate: (metrics) => ({
            healthy: metrics.permanentFailures === 0,
            breaches: metrics.permanentFailures > 0
              ? [{ code: "permanent_delivery_failure", detail: "1 lost email" }]
              : [],
          }),
        }),
      ], {
        storeId: "one-time-roasters",
        profile: generation === "qualified-v2" ? "native-qualified-v2" : "native-legacy",
        buildId: "build-one-time-1",
      });

      expect(storeA.projection.jobs.some((j) => j.definitionId.startsWith("subscription-"))).toBe(false);

      const manifest = projectCronManifest(storeA);
      expect(manifest.ok).toBe(true);
      const recoveryCron = manifest.crons.find((c) => c.instanceKey === "checkout-recovery:one-time-main");
      expect(recoveryCron?.quantizedFromSeconds).toBe(90);
      expect(recoveryCron?.effectiveIntervalSeconds).toBe(120);
      expect(recoveryCron?.schedule).toBe("*/2 * * * *");

      const sweepJob = storeA.jobs.find((j) => j.id === "promotion-claim-sweep")!;
      expect(await runScheduledJob(sweepJob, { invocation: INVOCATION, lease: ledger })).toMatchObject({
        status: "completed",
      });

      const jobRunsPrune = storeA.jobs.find((j) => j.id === "platform-job-runs-prune")!;
      const pruneRun = await runScheduledJob(jobRunsPrune, { invocation: INVOCATION, lease: ledger });
      expect(pruneRun.status).toBe("completed");
      expect((await admin.query("SELECT 1 FROM public.platform_job_runs WHERE id = $1::uuid", [stalePrunableRunId])).rows).toHaveLength(0);
      expect((await admin.query("SELECT 1 FROM public.platform_job_runs WHERE id = $1::uuid", [staleAnchorRunId])).rows).toHaveLength(1);

      const diagJob = storeA.jobs.find((j) => j.id === "customer-diagnostic-prune")!;
      const disabledDiag = await runScheduledJob(diagJob, { invocation: WORKER_INVOCATION, lease: ledger });
      expect(disabledDiag).toEqual({ status: "skipped", reason: "job_disabled" });

      await admin.query("UPDATE public.platform_job_controls SET enabled = true WHERE job_name = 'customer-diagnostic-prune'");
      const enabledDiag = await runScheduledJob(diagJob, { invocation: WORKER_INVOCATION, lease: ledger });
      expect(enabledDiag).toMatchObject({ status: "completed", summary: { updated: 2, failures: 0 } });
      expect((await admin.query("SELECT 1 FROM public.customer_diagnostic_segments WHERE id = $1::uuid", [segmentId])).rows).toHaveLength(0);

      const emailJob = storeA.jobs.find((j) => j.id === "email-health-watchdog")!;
      expect(await runScheduledJob(emailJob, { invocation: INVOCATION, lease: ledger })).toMatchObject({
        status: "completed",
        summary: { failures: 0 },
      });
      emailMetricsHealthy = false;
      await expect(runScheduledJob(emailJob, { invocation: INVOCATION, lease: ledger }))
        .rejects.toThrow("email_health_watchdog_breach:permanent_delivery_failure");
      expect((await admin.query<{ last_status: string }>(
        "SELECT last_status FROM public.platform_job_controls WHERE job_name = 'email-health-watchdog'",
      )).rows[0]?.last_status).toBe("failed");

      const observations = Object.fromEntries(
        storeA.projection.jobs.map((job) => [
          job.instanceKey,
          { bound: true, proven: true, lastStatus: "success" as const, lastSuccessAt: "2099-05-01T11:58:00.000Z" },
        ]),
      );
      const health = evaluateJobHealth({
        composition: storeA,
        asOf: BUILD_AT,
        runnerMode: "http-cron",
        runtimeIdentityStatus: "matched",
        observations,
      });
      expect(health.ok).toBe(true);
      expect(health.status).toBe("degraded");
      expect(health.findings.map((f) => f.code)).toEqual(["cron_cadence_quantized"]);
    });

    it("Store B (Hybrid Store): proves alias migration, shared outbox ERP deduplication, negative gate control, dunning attempt separation & 2-session renewal exclusivity", async () => {
      const ledgerA = createPostgresPlatformJobRunLedger(runtime, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "hybrid_job_failed",
      });
      const ledgerB = createPostgresPlatformJobRunLedger(peerRuntime, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "hybrid_job_failed",
      });

      const aggregateId = randomUUID();
      const enqueue = buildOutboxEnqueue({
        aggregateType: "order",
        aggregateId,
        eventType: "order.paid",
        idempotencyKey: `order-paid:${aggregateId}`,
        payload: { orderId: aggregateId },
      });
      const eventId = (await admin.query<{ id: string }>(enqueue.text, [...enqueue.values])).rows[0]!.id;

      let erpShouldFail = true;
      let runEmailExecutions = 0;
      let runErpExecutions = 0;

      const buildSharedOrderPaidRegistry = () => {
        const recordEffect = async (id: string, effectKey: string): Promise<boolean> => {
          const res = await admin.query(
            `INSERT INTO public.test_bw_effect_receipts (event_id, effect_key)
             VALUES ($1::uuid, $2) ON CONFLICT (event_id, effect_key) DO NOTHING RETURNING event_id`,
            [id, effectKey],
          );
          return res.rowCount === 1;
        };

        const emailHandler: OutboxHandler = {
          eventType: "order.paid",
          timeoutMs: 5_000,
          async handle(row) {
            const firstTime = await recordEffect(row.id, "email");
            if (firstTime) runEmailExecutions += 1;
            return { kind: "processed", detail: { emailSent: firstTime } };
          },
        };
        const erpHandler: OutboxHandler = {
          eventType: "order.paid",
          timeoutMs: 5_000,
          async handle(row) {
            if (erpShouldFail) {
              throw new Error("erp_transient_unavailable");
            }
            const firstTime = await recordEffect(row.id, "erp-export");
            if (firstTime) runErpExecutions += 1;
            return { kind: "processed", detail: { erpExported: firstTime } };
          },
        };
        return uniqueRegistry([composeHandlers(emailHandler, erpHandler)]);
      };

      const dispatchSharedOutbox = () => runOutboxDispatchWorker({
        store: createPostgresOutboxStore(runtime),
        registry: buildSharedOrderPaidRegistry(),
        config: OUTBOX_CONFIG,
      });

      let renewalGroupStarted!: () => void;
      const onRenewalGroupStarted = new Promise<void>((resolve) => { renewalGroupStarted = resolve; });
      let releaseRenewalGroup!: () => void;
      const allowRenewalFinish = new Promise<void>((resolve) => { releaseRenewalGroup = resolve; });
      let renewalRuns = 0;

      const runSelfFencedRenewal = async (runLedger: typeof ledgerA, holdOpen: boolean) => {
        const claim = await runLedger.claimJobRun("subscription-renewal:eu-main", INVOCATION, 60);
        if (!claim.acquired || !claim.runId) {
          return { checked: 0, updated: 0, failures: 0, skipped: true, reason: claim.reason };
        }
        try {
          renewalRuns += 1;
          if (holdOpen) {
            renewalGroupStarted();
            await allowRenewalFinish;
          }
          const applied = await runLedger.finishJobRun(
            "subscription-renewal:eu-main",
            claim.runId,
            INVOCATION,
            "success",
            { checked: 1, updated: 1, failures: 0, skipped: false },
          );
          if (!applied) throw new Error("renewal_finish_refused");
          return { checked: 1, updated: 1, failures: 0, skipped: false };
        } catch (error) {
          await runLedger.finishJobRun(
            "subscription-renewal:eu-main",
            claim.runId,
            INVOCATION,
            "failed",
            { checked: 0, updated: 0, failures: 1, skipped: false },
          ).catch(() => undefined);
          throw error;
        }
      };

      const hybridStore = composeStoreJobs([
        createOutboxDispatchStoreJob({
          requiredEffects: ["email", "erp-export"],
          budgetMs: OUTBOX_CONFIG.softBudgetMs,
          hostTimeoutMs: 60_000,
          batchSize: OUTBOX_CONFIG.batchSize,
          runDispatch: async () => {
            const res = await dispatchSharedOutbox();
            return {
              checked: res.claimed,
              updated: res.processed,
              failures: res.failures,
              skipped: res.skipped,
            };
          },
        }),
        createSubscriptionRenewalStoreJob({
          population: "eu-main",
          aliases: ["subscriptions-renewal"],
          runRenewalGroup: () => runSelfFencedRenewal(ledgerA, true),
        }),
        createSubscriptionCareStoreJob({
          scope: "eu-main",
          runCare: async () => ({ checked: 0, updated: 0, failures: 0 }),
        }),
      ], {
        storeId: "hybrid-coffee-store",
        profile: generation === "qualified-v2" ? "native-qualified-v2" : "native-legacy",
        buildId: "build-hybrid-1",
      });

      expect(hybridStore.projection.aliasIndex["subscriptions-renewal"]).toBe("subscription-renewal:eu-main");
      expect(hybridStore.resolveInstanceKey("subscriptions-renewal")).toBe("subscription-renewal:eu-main");
      expect(hybridStore.jobs.filter((j) => j.id.includes("renewal"))).toHaveLength(1);

      // Run 1: email receipt commits, ERP fails transiently -> outbox reschedules event.
      const outboxJob = hybridStore.jobs.find((j) => j.id === "outbox-dispatch")!;
      const run1 = await runScheduledJob(outboxJob, { invocation: INVOCATION });
      expect(run1).toMatchObject({ status: "completed", summary: { checked: 1, updated: 0, failures: 1 } });
      expect(runEmailExecutions).toBe(1);
      expect(runErpExecutions).toBe(0);

      // Simulate restart with fresh counters & retry due time reached:
      // email sees its durable PG receipt (0 duplicate email sends); ERP runs once and completes event.
      runEmailExecutions = 0;
      erpShouldFail = false;
      await admin.query(
        "UPDATE public.outbox_events SET available_at = now() - interval '1 second' WHERE id = $1::uuid",
        [eventId],
      );
      const run2 = await runScheduledJob(outboxJob, { invocation: INVOCATION });
      expect(run2).toMatchObject({ status: "completed", summary: { checked: 1, updated: 1, failures: 0 } });
      expect(runEmailExecutions).toBe(0);
      expect(runErpExecutions).toBe(1);

      const receipts = (await admin.query<{ effect_key: string }>(
        "SELECT effect_key FROM public.test_bw_effect_receipts WHERE event_id = $1::uuid ORDER BY effect_key",
        [eventId],
      )).rows.map((r) => r.effect_key);
      expect(receipts).toEqual(["email", "erp-export"]);
      expect((await admin.query<{ status: string }>("SELECT status FROM public.outbox_events WHERE id = $1::uuid", [eventId])).rows[0]?.status)
        .toBe("processed");

      // Publish gate + negative control proof when ERP effect is missing.
      const requiredEffects = hybridStore.byInstanceKey["outbox-dispatch"]!.requiredEffects;
      const profile = generation === "qualified-v2" ? "native-qualified-v2" : "native-legacy";
      const expectedStorefrontBuild = {
        source: "ci-build",
        proofFile: null,
        packages: [{ name: "@openlup/platform", version: "1.14.0" }],
        clients: [{ name: "storefront", digest: "a".repeat(64) }],
      };
      const commonVerdicts = (observedEffects: readonly string[]) => [
        makeTrustedVerdict({
          tier: "fixture_preview",
          observer: "fixture",
          scenario: "hybrid-outbox-erp",
          passed: true,
          storeId: "hybrid-coffee-store",
          buildId: "build-hybrid-1",
          configDigest: hybridStore.projection.definitionDigest,
          profile,
        }),
        makeTrustedVerdict({
          tier: "postgres_sandbox",
          observer: "package",
          scenario: "hybrid-outbox-erp",
          passed: true,
          storeId: "hybrid-coffee-store",
          buildId: "build-hybrid-1",
          configDigest: hybridStore.projection.definitionDigest,
          profile,
          observedEffects,
        }),
      ];

      expect(evaluateBackgroundWorkPublishGate({
        expectedStoreId: "hybrid-coffee-store",
        expectedBuildId: "build-hybrid-1",
        configuration: profile,
        expectedConfigDigest: hybridStore.projection.definitionDigest,
        expectedStorefrontBuild,
        tiers: ["fixture_preview", "postgres_sandbox"],
        requiredScenarios: ["hybrid-outbox-erp"],
        requiredEffects,
        requireNegativeControl: true,
        verdicts: commonVerdicts(["email", "erp-export"]),
      }).ok).toBe(true);

      const missingErpGate = evaluateBackgroundWorkPublishGate({
        expectedStoreId: "hybrid-coffee-store",
        expectedBuildId: "build-hybrid-1",
        configuration: profile,
        expectedConfigDigest: hybridStore.projection.definitionDigest,
        expectedStorefrontBuild,
        tiers: ["fixture_preview", "postgres_sandbox"],
        requiredScenarios: ["hybrid-outbox-erp"],
        requiredEffects,
        requireNegativeControl: true,
        verdicts: commonVerdicts(["email"]),
      });
      expect(missingErpGate.ok).toBe(false);
      expect(missingErpGate.findings.some((f) => f.code === "background_work_gate_effect_unproven")).toBe(true);

      // 2-session concurrency exclusivity on subscription-renewal:eu-main
      const renewalJobA = hybridStore.jobs.find((j) => j.id === "subscription-renewal:eu-main")!;
      const renewalJobB = {
        ...renewalJobA,
        run: () => runSelfFencedRenewal(ledgerB, false),
      };
      const firstRenewalPromise = runScheduledJob(renewalJobA, { invocation: INVOCATION });
      await onRenewalGroupStarted;
      const concurrentSecond = await runScheduledJob(renewalJobB, { invocation: INVOCATION });
      expect(concurrentSecond).toEqual({ status: "skipped", reason: "lease_active" });
      expect(renewalRuns).toBe(1);
      releaseRenewalGroup();
      await expect(firstRenewalPromise).resolves.toMatchObject({
        status: "completed",
        summary: { checked: 1, updated: 1, failures: 0, skipped: false },
      });

      // Dunning same-attempt replay vs next-attempt separation against real PG subscription_retry_prepare
      await callSql(admin, "subscription_delivery_alignment_set_mode", ["off"]);
      const subId = randomUUID();
      const clientId = randomUUID();
      const sourceKey = randomUUID();
      const skuId = randomUUID();
      const skuCode = `SKU-${skuId}`;
      await admin.query("INSERT INTO public.catalog_products (id, slug, name) VALUES ($1::uuid, $2, 'Coffee')", [skuId, skuCode]);
      await admin.query("INSERT INTO public.catalog_skus (id, product_id, sku, title) VALUES ($1::uuid, $1::uuid, $2, 'Coffee')", [skuId, skuCode]);
      await admin.query(
        `INSERT INTO public.fulfillment_stock_current
           (source_key, sku, total_quantity, for_sale_quantity, reserved_unavailable_quantity,
            inventory_class, last_synced_at, stale_after, sync_run_id, idempotency_key, operation_fingerprint)
         VALUES ($1, $2, 10, 10, 0, 'sellable', $3::timestamptz, $3::timestamptz + interval '1 year', 'ref', $2, $4)`,
        [sourceKey, skuCode, CYCLE_AT, "a".repeat(64)],
      );
      await admin.query("INSERT INTO public.clients (id, email) VALUES ($1::uuid, $2)", [clientId, `${clientId}@example.invalid`]);
      await admin.query(
        "INSERT INTO public.subscriptions (id, client_id, cadence_days, next_cycle_at) VALUES ($1::uuid, $2::uuid, 28, $3)",
        [subId, clientId, CYCLE_AT],
      );
      await admin.query(
        `INSERT INTO public.subscription_renewal_terms
           (subscription_id, next_cycle_number, currency_code, stock_source_key,
            settlement_channel_key, unattended_charge_authorized_at, authorization_ref)
         VALUES ($1::uuid, 2, 'XXX', $2, 'sandbox', $3, 'frozen-mandate')`,
        [subId, sourceKey, CYCLE_AT],
      );
      await admin.query(
        `INSERT INTO public.subscription_renewal_term_lines
           (subscription_id, line_ordinal, sku, quantity, unit_amount_minor)
         VALUES ($1::uuid, 1, $2, 2, 100)`,
        [subId, skuCode],
      );
      const cycleSnapshot = {
        contractVersion: "platform.subscription.renewal.v1",
        subscriptionId: subId,
        clientId,
        scheduledAt: CYCLE_AT,
        cycleNumber: 2,
        currency: "XXX",
        stockSourceKey: sourceKey,
        settlementChannelKey: "sandbox",
        authorizationRef: "frozen-mandate",
        payerAccountRef: null,
        totalAmountMinor: 200,
        lines: [{ lineOrdinal: 1, sku: skuCode, quantity: 2, unitAmountMinor: 100 }],
      };
      const opFingerprint = createHash("sha256").update(JSON.stringify(cycleSnapshot)).digest("hex");
      const opIdentity = await callSql(admin, "subscription_renewal_identity", [subId, CYCLE_AT]) as string;
      const claimed = await callSql(admin, "subscription_claim_due_renewal", [opIdentity, opFingerprint, cycleSnapshot, "ref", 300, CYCLE_AT]) as {
        operationId: string;
        claimToken: string;
      };
      await callSql(admin, "fulfillment_reserve_subscription_renewal", [claimed.operationId, claimed.claimToken, 900, CYCLE_AT]);
      const originalPrepared = await callSql(admin, "commerce_prepare_subscription_renewal", [claimed.operationId, claimed.claimToken, CYCLE_AT]) as {
        settlementIntentId: string;
        orderId: string;
      };
      await callSql(admin, "commerce_acknowledge_subscription_renewal_attempt", [claimed.operationId, opFingerprint, "original-ack", CYCLE_AT]);
      await callSql(admin, "subscription_retry_apply_failure", [
        claimed.operationId,
        `failure-${claimed.operationId}-0`,
        {
          attemptSequence: 0,
          logicalCycleNumber: 3,
          occurredAt: CYCLE_AT,
          failureClass: "soft_retryable",
          reason: "declined",
          externalRef: "attempt-0",
          evidenceKey: "decline-0",
          firstRecordedAt: CYCLE_AT,
        },
      ]);
      await callSql(admin, "subscription_retry_open_case", [claimed.operationId, "failed", "/recover"]);

      const attempt1Keys = buildDunningRetryAttemptKeys({
        operationIdentityKey: opIdentity,
        logicalCycleNumber: 3,
        attemptSequence: 1,
        settlementChannelKey: "sandbox",
      });
      const attempt1Input = {
        paymentIntentId: originalPrepared.settlementIntentId,
        orderRef: originalPrepared.orderId,
        amountMinor: 200,
        currency: "XXX",
        idempotencyKey: attempt1Keys.executionIdempotencyKey,
        providerIdempotencyKey: attempt1Keys.externalIdempotencyKey,
        providerRequestFingerprint: "f".repeat(64),
        paymentMethodRef: "method-1",
      };
      const attempt1DueAt = "2099-05-02T01:00:00.000Z";
      const prep1 = await callSql(runtime, "subscription_retry_prepare", [
        claimed.operationId,
        attempt1Keys.executionIdempotencyKey,
        attempt1Input,
        attempt1DueAt,
      ]);
      expect(prep1).toMatchObject({ execute: true, attemptSequence: 1 });

      // Same-attempt replay uses the identical key and must return execute=false, replayed=true.
      expect(classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1Keys.executionIdempotencyKey,
        incomingAttemptSequence: 1,
        incomingExecutionKey: attempt1Keys.executionIdempotencyKey,
      })).toBe("same_attempt_replay");
      const replay1 = await callSql(runtime, "subscription_retry_prepare", [
        claimed.operationId,
        attempt1Keys.executionIdempotencyKey,
        attempt1Input,
        attempt1DueAt,
      ]);
      expect(replay1).toMatchObject({ execute: false, replayed: true, attemptSequence: 1 });

      // Attempt 1 declines -> schedule attempt 2, verify key-reuse is rejected while distinct attempt 2 key executes cleanly.
      await callSql(runtime, "subscription_retry_apply_failure", [
        claimed.operationId,
        `failure-${claimed.operationId}-1`,
        {
          attemptSequence: 1,
          logicalCycleNumber: 3,
          occurredAt: "2099-05-02T02:00:00.000Z",
          failureClass: "soft_retryable",
          reason: "declined",
          externalRef: "attempt-1",
          evidenceKey: "decline-1",
          firstRecordedAt: "2099-05-02T02:00:00.000Z",
        },
      ]);
      await callSql(runtime, "subscription_retry_open_case", [claimed.operationId, "failed", "/recover"]);

      const attempt2Keys = buildDunningRetryAttemptKeys({
        operationIdentityKey: opIdentity,
        logicalCycleNumber: 3,
        attemptSequence: 2,
        settlementChannelKey: "sandbox",
      });
      expect(classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1Keys.executionIdempotencyKey,
        incomingAttemptSequence: 2,
        incomingExecutionKey: attempt1Keys.executionIdempotencyKey,
      })).toBe("key_reuse_conflict");
      await expect(
        callSql(runtime, "subscription_retry_prepare", [
          claimed.operationId,
          attempt2Keys.executionIdempotencyKey,
          attempt1Input,
          "2099-05-05T03:00:00.000Z",
        ]),
      ).rejects.toThrow("not_due_or_ambiguous");

      expect(classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1Keys.executionIdempotencyKey,
        incomingAttemptSequence: 2,
        incomingExecutionKey: attempt2Keys.executionIdempotencyKey,
      })).toBe("next_attempt_allowed");
      const prep2 = await callSql(runtime, "subscription_retry_prepare", [
        claimed.operationId,
        attempt2Keys.executionIdempotencyKey,
        {
          ...attempt1Input,
          idempotencyKey: attempt2Keys.executionIdempotencyKey,
          providerIdempotencyKey: attempt2Keys.externalIdempotencyKey,
        },
        "2099-05-05T03:00:00.000Z",
      ]);
      expect(prep2).toMatchObject({ execute: true, attemptSequence: 2 });
    });
  });
}
