import { describe, expect, it } from "vitest";
import type { RequiredSchema } from "@openlup/core/readiness";
import {
  assertHostBudgetMargin,
  composeStoreJobs,
  createCheckoutRecoveryStoreJob,
  createCustomerDiagnosticPruneStoreJob,
  createEmailHealthWatchdogStoreJob,
  createJobRunsPruneStoreJob,
  createOutboxDispatchStoreJob,
  createPlatformWatchdogStoreJob,
  createPromotionClaimSweepStoreJob,
  createSubscriptionCareStoreJob,
  createSubscriptionContribution,
  createSubscriptionRenewalStoreJob,
  evaluateJobHealth,
  projectCronManifest,
} from "../../src/composition/index.js";

const POLICY_REF_KEYS = [
  "author",
  "consumer",
  "effectiveTiming",
  "supportedRails",
  "frozenRecordImpact",
  "deliveryMode",
] as const;

describe("domainStoreJobs", () => {
  it("supports optional scheduleId on createSubscriptionContribution while preserving 1.x default", () => {
    const schema: RequiredSchema = { version: "1", objects: [] };
    const defaultBuilt = createSubscriptionContribution({
      version: "1.14.0",
      requiredSchema: schema,
      cadenceSeconds: 300,
      run: async () => ({ ok: true }),
    });
    expect(defaultBuilt.contributions[0]?.schedules?.map((s) => s.id)).toEqual(["subscriptions-renewal"]);
    expect(Object.keys(defaultBuilt.triggers)).toEqual(["@openlup/platform/subscriptions:subscriptions-renewal"]);

    const scopedBuilt = createSubscriptionContribution({
      version: "1.14.0",
      requiredSchema: schema,
      cadenceSeconds: 300,
      scheduleId: "subscription-renewal:eu-main",
      run: async () => ({ ok: true }),
    });
    expect(scopedBuilt.contributions[0]?.schedules?.map((s) => s.id)).toEqual(["subscription-renewal:eu-main"]);
    expect(Object.keys(scopedBuilt.triggers)).toEqual(["@openlup/platform/subscriptions:subscription-renewal:eu-main"]);

    expect(() =>
      createSubscriptionContribution({
        version: "1.14.0",
        requiredSchema: schema,
        cadenceSeconds: 300,
        scheduleId: "   ",
        run: async () => ({ ok: true }),
      }),
    ).toThrow("subscription_schedule_id_invalid");
  });

  it("enforces at least 2 seconds margin before host timeout across builders", () => {
    expect(() =>
      assertHostBudgetMargin({ timeoutMs: 8_000, hostTimeoutMs: 10_000, jobId: "email-health" }),
    ).not.toThrow();

    expect(() =>
      assertHostBudgetMargin({ timeoutMs: 8_500, hostTimeoutMs: 10_000, jobId: "email-health" }),
    ).toThrow("store_job_host_margin_exceeded:email-health:8500+2000>10000");

    expect(() =>
      createOutboxDispatchStoreJob({
        requiredEffects: ["email"],
        budgetMs: 59_000,
        hostTimeoutMs: 60_000,
        runDispatch: async () => ({ checked: 0, updated: 0, failures: 0, skipped: false }),
      }),
    ).toThrow("store_job_host_margin_exceeded:outbox-dispatch:59000+2000>60000");

    expect(() =>
      createEmailHealthWatchdogStoreJob({
        timeoutMs: 9_000,
        hostTimeoutMs: 10_000,
        readMetrics: async () => ({ attempted: 0 }),
        evaluate: () => ({ healthy: true, breaches: [] }),
      }),
    ).toThrow("store_job_host_margin_exceeded:email-health-watchdog:9000+2000>10000");
  });

  it("enforces single lease owner and non-empty outbox requiredEffects", () => {
    expect(() =>
      createOutboxDispatchStoreJob({
        requiredEffects: [],
        runDispatch: async () => {},
      }),
    ).toThrow("store_job_required_effects_empty:outbox-dispatch");

    expect(() =>
      createSubscriptionRenewalStoreJob({
        population: "eu-main",
        fencing: "self_fenced",
        leaseSeconds: 60,
        runRenewalGroup: async () => ({ checked: 0, updated: 0, failures: 0, skipped: false }),
      }),
    ).toThrow("store_job_double_lease_forbidden:subscription-renewal");

    expect(() =>
      createSubscriptionRenewalStoreJob({
        population: "eu-main",
        fencing: "outer_lease",
        runRenewalGroup: async () => ({ checked: 0, updated: 0, failures: 0, skipped: false }),
      }),
    ).toThrow("store_job_lease_required:subscription-renewal");

    expect(() =>
      createCustomerDiagnosticPruneStoreJob({
        batchSize: 501,
        pruneBatch: async () => ({ eventsDeleted: 0 }),
      }),
    ).toThrow("customer_diagnostic_prune_batch_invalid");
  });

  it("builds all 9 domain definitions with 6-fact policyRefs and evaluates clean store composition", async () => {
    let watchdogResult: unknown = null;
    const definitions = [
      createOutboxDispatchStoreJob({
        requiredEffects: ["email", "erp-export"],
        budgetMs: 40_000,
        hostTimeoutMs: 60_000,
        batchSize: 5,
        maxEventsPerRun: 25,
        runDispatch: async () => ({ checked: 3, updated: 3, failures: 0 }),
      }),
      createSubscriptionRenewalStoreJob({
        population: "eu-main",
        batchLimit: 50,
        runRenewalGroup: async () => ({ checked: 2, updated: 2, failures: 0 }),
      }),
      createSubscriptionCareStoreJob({
        scope: "eu-main",
        batchLimit: 25,
        runCare: async () => ({ checked: 1, updated: 1, failures: 0 }),
      }),
      createCheckoutRecoveryStoreJob({
        scope: "eu-main",
        batchSize: 50,
        leaseSeconds: 300,
        runRecovery: async () => ({ checked: 4, updated: 4, failures: 0 }),
      }),
      createPromotionClaimSweepStoreJob({
        sweep: async () => ({ checked: 2, cancelled: 1 }),
      }),
      createPlatformWatchdogStoreJob({
        runWatchdog: async () => ({ checked: 1, updated: 1, failures: 0 }),
      }),
      createJobRunsPruneStoreJob({
        olderThanDays: 30,
        batchLimit: 200,
        maxBatches: 3,
        prune: async () => ({ deletedCount: 4, remainingEligible: 0 }),
      }),
      createCustomerDiagnosticPruneStoreJob({
        batchSize: 100,
        maxBatches: 2,
        pruneBatch: async () => ({ eventsDeleted: 3, segmentsDeleted: 1, limitsDeleted: 2, accessDeleted: 0 }),
      }),
      createEmailHealthWatchdogStoreJob({
        timeoutMs: 5_000,
        hostTimeoutMs: 10_000,
        readMetrics: async () => ({ attempted: 10, permanentFailures: 2 }),
        evaluate: (metrics) => ({
          healthy: metrics.permanentFailures === 0,
          failureRatio: 0.2,
          breaches: metrics.permanentFailures > 0
            ? [{ code: "permanent_delivery_failure", detail: `${metrics.permanentFailures} failed` }]
            : [],
        }),
        onAssessment: (assessment) => { watchdogResult = assessment; },
      }),
    ];

    const composition = composeStoreJobs(definitions, {
      storeId: "hybrid-coffee-store",
      profile: "native-qualified-v2",
      buildId: "build-2099-05-01",
    });

    expect(composition.projection.jobs).toHaveLength(9);
    for (const entry of composition.projection.jobs) {
      for (const ref of entry.policyRefs) {
        for (const field of POLICY_REF_KEYS) {
          expect(ref[field]).toBeDefined();
        }
      }
    }

    const manifest = projectCronManifest(composition);
    expect(manifest.ok).toBe(true);

    const observations = Object.fromEntries(
      composition.projection.jobs.map((job) => [
        job.instanceKey,
        { bound: true, proven: true, lastStatus: "success" as const, lastSuccessAt: "2099-05-01T11:57:00.000Z" },
      ]),
    );
    const health = evaluateJobHealth({
      composition,
      asOf: "2099-05-01T12:00:00.000Z",
      runnerMode: "http-cron",
      runtimeIdentityStatus: "matched",
      observations,
    });
    expect(health.ok).toBe(true);
    expect(health.status).toBe("healthy");

    // Exercise individual job runners cleanly without database dependencies.
    const outboxSummary = await composition.jobs.find((j) => j.id === "outbox-dispatch")!.run();
    expect(outboxSummary).toEqual({ checked: 3, updated: 3, failures: 0, skipped: false });

    const pruneSummary = await composition.jobs.find((j) => j.id === "platform-job-runs-prune")!.run();
    expect(pruneSummary).toEqual({ checked: 4, updated: 4, failures: 0, skipped: false });

    const diagSummary = await composition.jobs.find((j) => j.id === "customer-diagnostic-prune")!.run();
    expect(diagSummary).toEqual({ checked: 200, updated: 12, failures: 0, skipped: false });

    await expect(composition.jobs.find((j) => j.id === "email-health-watchdog")!.run())
      .rejects.toThrow("email_health_watchdog_breach:permanent_delivery_failure");
    expect(watchdogResult).toMatchObject({ healthy: false });

    const softWatchdog = createEmailHealthWatchdogStoreJob({
      timeoutMs: 5_000,
      hostTimeoutMs: 10_000,
      failOnBreach: false,
      readMetrics: async () => ({ attempted: 10, permanentFailures: 2 }),
      evaluate: (metrics) => ({
        healthy: metrics.permanentFailures === 0,
        failureRatio: 0.2,
        breaches: metrics.permanentFailures > 0
          ? [{ code: "permanent_delivery_failure", detail: `${metrics.permanentFailures} failed` }]
          : [],
      }),
    });
    expect(await softWatchdog.run({ invocation: { triggerKind: "scheduler", invocationSource: "unit" } })).toEqual({
      checked: 10,
      updated: 1,
      failures: 1,
      skipped: false,
      reason: "permanent_delivery_failure",
    });
  });

  it("supports multiple subscription renewal populations, passes ScheduledJobContext, honors abort signals, validates margin/lease, and reuses prunePostgresJobRuns", async () => {
    const defaultRenewal = createSubscriptionRenewalStoreJob({
      population: "default",
      runRenewalGroup: async () => ({ checked: 0 }),
    });
    const euRenewal = createSubscriptionRenewalStoreJob({
      population: "eu-main",
      runRenewalGroup: async () => ({ checked: 0 }),
    });
    const usRenewal = createSubscriptionRenewalStoreJob({
      population: "us-main",
      runRenewalGroup: async () => ({ checked: 0 }),
    });
    expect(defaultRenewal.aliases).toEqual(["subscriptions-renewal"]);
    expect(euRenewal.aliases).toEqual([]);
    expect(usRenewal.aliases).toEqual([]);

    const multiComposition = composeStoreJobs([defaultRenewal, euRenewal, usRenewal], {
      storeId: "multi-pop-store",
      profile: "node-postgres",
      buildId: "b-1",
    });
    expect(multiComposition.projection.jobs.map((j) => j.instanceKey)).toEqual([
      "subscription-renewal:default",
      "subscription-renewal:eu-main",
      "subscription-renewal:us-main",
    ]);

    // Zero minMarginMs omits min_host_margin_seconds so composeStoreJobs stays valid; custom margin interpolates seconds.
    const zeroMarginOutbox = createOutboxDispatchStoreJob({
      requiredEffects: ["email"],
      minMarginMs: 0,
      runDispatch: async () => {},
    });
    expect(zeroMarginOutbox.constraints).toBeUndefined();
    const fiveSecWatchdog = createEmailHealthWatchdogStoreJob({
      minMarginMs: 5_000,
      readMetrics: async () => ({ attempted: 0 }),
      evaluate: () => ({ healthy: true, breaches: [] }),
    });
    expect(fiveSecWatchdog.constraints).toEqual([{
      kind: "min_host_margin_seconds",
      marginSeconds: 5,
      reason: "Email-health watchdog timeout must preserve at least 5 seconds margin before host route timeout.",
    }]);
    expect(() => composeStoreJobs([zeroMarginOutbox, fiveSecWatchdog], {
      storeId: "margin-store",
      profile: "node-postgres",
      buildId: "b-1",
    })).not.toThrow();

    // createPlatformWatchdogStoreJob rejects both `lease` and `leaseSeconds`.
    expect(() =>
      createPlatformWatchdogStoreJob({
        lease: { seconds: 60 },
        runWatchdog: async () => {},
      } as unknown as Parameters<typeof createPlatformWatchdogStoreJob>[0]),
    ).toThrow("store_job_double_lease_forbidden:platform-watchdog");

    // Passes ScheduledJobContext through all builders and checks signal.aborted between prune batches.
    const seenContexts: Array<{ id: string; invocationSource: string; runId?: string; aborted?: boolean }> = [];
    const ctx = {
      invocation: { triggerKind: "worker" as const, invocationSource: "ctx-test" },
      runId: "run-xyz",
      signal: new AbortController().signal,
    };
    const allWithCtx = [
      createOutboxDispatchStoreJob({
        requiredEffects: ["email"],
        runDispatch: async (c) => { seenContexts.push({ id: "outbox", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); },
      }),
      createSubscriptionRenewalStoreJob({
        population: "eu",
        runRenewalGroup: async (c) => { seenContexts.push({ id: "renewal", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); },
      }),
      createSubscriptionCareStoreJob({
        runCare: async (c) => { seenContexts.push({ id: "care", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); },
      }),
      createCheckoutRecoveryStoreJob({
        runRecovery: async (c) => { seenContexts.push({ id: "recovery", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); },
      }),
      createPromotionClaimSweepStoreJob({
        sweep: async (c) => { seenContexts.push({ id: "sweep", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); return { checked: 0 }; },
      }),
      createPlatformWatchdogStoreJob({
        runWatchdog: async (c) => { seenContexts.push({ id: "watchdog", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); },
      }),
      createJobRunsPruneStoreJob({
        prune: async (c) => { seenContexts.push({ id: "prune", invocationSource: c.invocation.invocationSource, runId: c.runId, aborted: c.signal?.aborted }); return { deletedCount: 0, remainingEligible: 0 }; },
      }),
      createCustomerDiagnosticPruneStoreJob({
        pruneBatch: async (_size, c) => { seenContexts.push({ id: "diag", invocationSource: c!.invocation.invocationSource, runId: c!.runId, aborted: c!.signal?.aborted }); return { eventsDeleted: 0 }; },
      }),
      createEmailHealthWatchdogStoreJob({
        readMetrics: async (c) => { seenContexts.push({ id: "email-metrics", invocationSource: c!.invocation.invocationSource, runId: c!.runId, aborted: c!.signal?.aborted }); return { attempted: 0 }; },
        evaluate: (_m, c) => { seenContexts.push({ id: "email-eval", invocationSource: c!.invocation.invocationSource, runId: c!.runId, aborted: c!.signal?.aborted }); return { healthy: true, breaches: [] }; },
        onAssessment: (_a, c) => { seenContexts.push({ id: "email-assess", invocationSource: c!.invocation.invocationSource, runId: c!.runId, aborted: c!.signal?.aborted }); },
      }),
    ];
    for (const def of allWithCtx) {
      await def.run(ctx);
    }
    expect(seenContexts).toHaveLength(11);
    expect(seenContexts.every((entry) => entry.invocationSource === "ctx-test" && entry.runId === "run-xyz" && entry.aborted === false)).toBe(true);

    // Abort stops prune loops between batches.
    const pruneAbort = new AbortController();
    let pruneBatches = 0;
    const abortingPrune = createJobRunsPruneStoreJob({
      maxBatches: 5,
      prune: async () => {
        pruneBatches += 1;
        pruneAbort.abort();
        return { deletedCount: 10, remainingEligible: 50 };
      },
    });
    const abortPruneRes = await abortingPrune.run({ invocation: ctx.invocation, signal: pruneAbort.signal });
    expect(pruneBatches).toBe(1);
    expect(abortPruneRes).toEqual({ checked: 60, updated: 10, failures: 0, skipped: false });

    const diagAbort = new AbortController();
    let diagBatches = 0;
    const abortingDiag = createCustomerDiagnosticPruneStoreJob({
      batchSize: 10,
      maxBatches: 5,
      pruneBatch: async () => {
        diagBatches += 1;
        diagAbort.abort();
        return { eventsDeleted: 3 };
      },
    });
    const abortDiagRes = await abortingDiag.run({ invocation: ctx.invocation, signal: diagAbort.signal });
    expect(diagBatches).toBe(1);
    expect(abortDiagRes).toEqual({ checked: 10, updated: 3, failures: 0, skipped: false });

    // Executor-backed createJobRunsPruneStoreJob delegates to prunePostgresJobRuns and validates UUIDs.
    expect(() => createJobRunsPruneStoreJob({
      protectedRunIds: ["not-a-uuid"],
      prune: async () => ({ deletedCount: 0, remainingEligible: 0 }),
    })).toThrow("platform_job_runs_prune_invalid_protected_run_id");

    const queries: Array<{ text: string; values?: readonly unknown[] }> = [];
    const execPrune = createJobRunsPruneStoreJob({
      olderThanDays: 14,
      batchLimit: 100,
      protectedRunIds: ["01890F7B-0000-7000-8000-000000000001"],
      executor: {
        query: async (text, values) => {
          queries.push({ text, values });
          return { rows: [{ deleted_count: 2, remaining_eligible: 0 }] };
        },
      },
    });
    await expect(execPrune.run(ctx)).resolves.toEqual({ checked: 2, updated: 2, failures: 0, skipped: false });
    expect(queries[0]?.text).toContain("public.platform_job_runs_prune(");
    expect(queries[0]?.values).toEqual([14, 100, ["01890f7b-0000-7000-8000-000000000001"]]);
  });
});
