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
});
