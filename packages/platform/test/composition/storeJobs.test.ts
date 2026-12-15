import { describe, expect, it } from "vitest";
import {
  composeStoreJobs,
  evaluateJobHealth,
  projectCronManifest,
  projectStoreJobsDeployment,
} from "../../src/composition/index.js";
import {
  composeExistingStoreMigrationFixture,
  composeNewStoreFixture,
  createBasePlatformStoreJobDefinitions,
} from "./storeJobs.testFixtures.js";

describe("composeStoreJobs & store projection fixtures", () => {
  it("composes both new-store and existing-store-migration fixtures without invoking handlers", () => {
    const newStore = composeNewStoreFixture();
    expect(newStore.projection.schemaVersion).toBe(1);
    expect(newStore.projection.storeId).toBe("store-coffee-new");
    expect(newStore.projection.jobs.map((j) => j.instanceKey)).toEqual([
      "outbox-dispatch",
      "platform-watchdog",
      "promotion-claim-sweep",
      "subscription-renewal:default",
    ]);
    expect(newStore.resolveInstanceKey("subscriptions-renewal")).toBe("subscription-renewal:default");
    expect(newStore.byInstanceKey["subscription-renewal:default"]?.httpPath).toBe("/api/cron/subscription-renewal:default");
    expect(newStore.jobs.map((j) => j.id)).toEqual(newStore.projection.jobs.map((j) => j.instanceKey));

    const existing = composeExistingStoreMigrationFixture();
    expect(existing.projection.jobs.map((j) => j.instanceKey)).toEqual([
      "erp-reconciliation-sync",
      "outbox-dispatch",
      "platform-watchdog",
      "promotion-claim-sweep",
      "subscription-renewal:primary",
    ]);

    // Shared outbox carries both email and custom ERP effect; alias migration retains old keys without duplicating schedules.
    expect(existing.byInstanceKey["outbox-dispatch"]?.requiredEffects).toEqual(["email", "erp-order-sync"]);
    expect(existing.byInstanceKey["subscription-renewal:primary"]?.aliases).toEqual([
      "legacy-renewal-cron",
      "subscription-renewal:default",
      "subscriptions-renewal",
    ]);
    expect(existing.resolveInstanceKey("subscriptions-renewal")).toBe("subscription-renewal:primary");
    expect(existing.resolveInstanceKey("subscription-renewal:default")).toBe("subscription-renewal:primary");
    expect(existing.byInstanceKey["erp-reconciliation-sync"]?.editability).toBe("codeLocked");
  });

  it("resolves overrides by legacy alias and lets locked reference custom jobs", () => {
    const base = createBasePlatformStoreJobDefinitions();
    const composed = composeStoreJobs(base, {
      storeId: "s-alias",
      profile: "node-postgres",
      buildId: "b-1",
      overrides: {
        "subscriptions-renewal": { runtimeDefaults: { batchSize: 12 } },
      },
      custom: [
        {
          definitionId: "custom-sync",
          owner: "store",
          sourcePointer: "owned/jobs/customSync.ts",
          schedule: { kind: "cron", expression: "0 * * * *" },
          fencing: "self_fenced",
          run: () => undefined,
        },
      ],
      locked: ["custom-sync"],
    });
    expect(composed.byInstanceKey["subscription-renewal:default"]?.runtimeDefaults).toEqual({ batchSize: 12 });
    expect(composed.byInstanceKey["custom-sync"]?.editability).toBe("codeLocked");
  });

  it("keeps definitionDigest static across asOf timestamps and code build changes while invalidating codeIdentityDigest", () => {
    const compA = composeNewStoreFixture({ buildId: "build-100", artifactDigest: "sha256:111" });
    const compB = composeNewStoreFixture({ buildId: "build-101", artifactDigest: "sha256:222" });

    expect(compA.projection.definitionDigest).toBe(compB.projection.definitionDigest);
    expect(compA.projection.buildIdentity.codeIdentityDigest).not.toBe(compB.projection.buildIdentity.codeIdentityDigest);

    const deployT1 = projectStoreJobsDeployment(compA, {
      asOf: "2099-01-15T10:00:00.000Z",
      runnerMode: "worker",
      runtimeIdentity: "prod-east",
      liveStateByInstanceKey: {
        "outbox-dispatch": { pausedUntil: "2099-01-15T10:05:00.000Z", configRevision: 3 },
      },
    });
    const deployT2 = projectStoreJobsDeployment(compA, {
      asOf: "2099-01-15T12:00:00.000Z",
      runnerMode: "worker",
      runtimeIdentity: "prod-east",
      liveStateByInstanceKey: {
        "outbox-dispatch": { pausedUntil: "2099-01-15T10:05:00.000Z", configRevision: 3 },
      },
    });

    expect(deployT1.definitionDigest).toBe(deployT2.definitionDigest);
    expect(deployT1.entries.find((e) => e.instanceKey === "outbox-dispatch")?.paused).toBe(true);
    expect(deployT2.entries.find((e) => e.instanceKey === "outbox-dispatch")?.paused).toBe(false);
    expect(deployT1.unknowns).toContain("live_state_missing:promotion-claim-sweep");

    const serialized = JSON.stringify(compA.projection);
    expect(serialized).not.toContain("handler_must_not_run_during_composition");
  });

  it("applies active deployment overrides cleanly and drops expired overrides", () => {
    const comp = composeNewStoreFixture();
    const deployed = projectStoreJobsDeployment(comp, {
      asOf: "2099-01-15T10:00:00.000Z",
      runnerMode: "worker",
      runtimeIdentity: "prod-1",
      liveStateByInstanceKey: {
        "outbox-dispatch": {
          configRevision: 4,
          activeOverride: { batchSize: 10 },
          overrideExpiresAt: "2099-01-15T11:00:00.000Z",
        },
        "subscription-renewal:default": {
          configRevision: 2,
          activeOverride: { batchSize: 5 },
          overrideExpiresAt: "2099-01-15T09:00:00.000Z",
        },
      },
    });

    const outbox = deployed.entries.find((e) => e.instanceKey === "outbox-dispatch");
    expect(outbox?.effectiveRuntimeConfig).toEqual({ batchSize: 10, maxEventsPerRun: 100 });
    expect(outbox?.overrideExpiresAt).toBe("2099-01-15T11:00:00.000Z");

    const renewal = deployed.entries.find((e) => e.instanceKey === "subscription-renewal:default");
    expect(renewal?.effectiveRuntimeConfig).toEqual({ batchSize: 50 });
    expect(renewal?.overrideExpiresAt).toBeNull();
  });

  it("refuses conflicting options, unknown targets, duplicates, locked unlocks, and invalid fencing", () => {
    const base = createBasePlatformStoreJobDefinitions();
    const common = { storeId: "s1", profile: "p1", buildId: "b1" };

    expect(() => composeStoreJobs(base, { ...common, include: ["outbox-dispatch"], exclude: ["outbox-dispatch"] }))
      .toThrow(/store_jobs_conflict_include_exclude/);
    expect(() => composeStoreJobs(base, { ...common, exclude: ["outbox-dispatch"], overrides: { "outbox-dispatch": { critical: false } } }))
      .toThrow(/store_jobs_conflict_excluded_modified/);
    expect(() => composeStoreJobs(base, { ...common, overrides: { "outbox-dispatch": { critical: false } }, replace: { "outbox-dispatch": base[0]! } }))
      .toThrow(/store_jobs_conflict_override_and_replace/);
    expect(() => composeStoreJobs(base, { ...common, exclude: ["missing-job"] }))
      .toThrow(/store_jobs_unknown_target/);
    expect(() => composeStoreJobs([base[0]!, base[0]!], common))
      .toThrow(/store_jobs_duplicate_identity/);

    expect(() => composeStoreJobs(base, {
      storeId: "s1",
      profile: "p1",
      buildId: "b1",
      overrides: { "erp-sync": { editability: "editable" } },
      custom: [],
    })).toThrow(/store_jobs_unknown_target/);

    const lockedBase = [{ ...base[0]!, editability: "codeLocked" as const }];
    expect(() => composeStoreJobs(lockedBase, {
      ...common,
      overrides: { "outbox-dispatch": { editability: "editable" } },
    })).toThrow(/store_jobs_locked_cannot_unlock/);
    expect(() => composeStoreJobs(lockedBase, {
      ...common,
      overrides: { "outbox-dispatch": { requiredEffects: [] } },
    })).toThrow(/store_jobs_locked_effects_immutable/);

    expect(() => composeStoreJobs([{ ...base[0]!, fencing: "self_fenced", lease: { seconds: 30 } }], common))
      .toThrow(/scheduled_job_self_fenced_forbids_lease/);
    expect(() => composeStoreJobs([{ ...base[2]!, fencing: "outer_lease", lease: undefined }], common))
      .toThrow(/scheduled_job_outer_lease_required/);

    // Replacing a codeLocked base job must preserve codeLocked and requiredEffects.
    expect(() => composeStoreJobs(lockedBase, {
      ...common,
      replace: {
        "outbox-dispatch": { ...base[0]!, editability: undefined, requiredEffects: ["email"] },
      },
    })).toThrow(/store_jobs_locked_cannot_unlock/);
    expect(() => composeStoreJobs(lockedBase, {
      ...common,
      replace: {
        "outbox-dispatch": { ...base[0]!, editability: "codeLocked", requiredEffects: [] },
      },
    })).toThrow(/store_jobs_locked_effects_immutable/);
    const validReplace = composeStoreJobs(lockedBase, {
      ...common,
      replace: {
        "outbox-dispatch": {
          ...base[0]!,
          editability: "codeLocked",
          requiredEffects: ["email", "audit-log"],
        },
      },
    });
    expect(validReplace.byInstanceKey["outbox-dispatch"]?.requiredEffects).toEqual(["audit-log", "email"]);

    // Whitespace override.instanceKey and non-finite live.minIntervalSeconds are refused.
    expect(() => composeStoreJobs(base, {
      ...common,
      overrides: { "outbox-dispatch": { instanceKey: "   " } },
    })).toThrow(/store_jobs_instance_key_invalid/);
    const deployComp = composeNewStoreFixture();
    expect(() => projectStoreJobsDeployment(deployComp, {
      asOf: "2099-01-15T10:00:00.000Z",
      runnerMode: "worker",
      liveStateByInstanceKey: { "outbox-dispatch": { minIntervalSeconds: Number.POSITIVE_INFINITY } },
    })).toThrow(/store_jobs_min_interval_invalid/);
  });

  it("handles midnight 23:59 previews, annual Mar-Dec crons, Feb-29 previews, and custom tick quantization", () => {
    const base = createBasePlatformStoreJobDefinitions();
    const midnightStore = composeStoreJobs(
      [
        {
          ...base[0]!,
          schedule: { kind: "cron", expression: "* * * * *" },
        },
        {
          definitionId: "annual-june-check",
          owner: "store",
          sourcePointer: "owned/jobs/annualJune.ts",
          schedule: { kind: "cron", expression: "0 0 1 6 *" },
          fencing: "self_fenced",
          run: () => undefined,
        },
        {
          definitionId: "leap-day-audit",
          owner: "store",
          sourcePointer: "owned/jobs/leapAudit.ts",
          schedule: { kind: "cron", expression: "0 0 29 2 *" },
          fencing: "self_fenced",
          run: () => undefined,
        },
      ],
      { storeId: "s-cron", profile: "p-cron", buildId: "b-cron" },
    );

    const midnightDeploy = projectStoreJobsDeployment(midnightStore, {
      asOf: "2099-01-15T23:58:30.000Z",
      runnerMode: "http-cron",
      previewCount: 2,
    });
    const outboxPreview = midnightDeploy.entries.find((e) => e.instanceKey === "outbox-dispatch")?.schedulePreview;
    expect(outboxPreview).toEqual(["2099-01-15T23:59:00.000Z", "2099-01-16T00:00:00.000Z"]);

    const leapPreview = midnightDeploy.entries.find((e) => e.instanceKey === "leap-day-audit")?.schedulePreview;
    expect(leapPreview?.[0]).toBe("2104-02-29T00:00:00.000Z");

    const customTickManifest = projectCronManifest(midnightStore, { tickGranularitySeconds: 300 });
    const juneEntry = customTickManifest.crons.find((c) => c.instanceKey === "annual-june-check");
    expect(juneEntry?.effectiveIntervalSeconds).toBe(366 * 86_400);
    const leapEntry = customTickManifest.crons.find((c) => c.instanceKey === "leap-day-audit");
    expect(leapEntry?.effectiveIntervalSeconds).toBe(1461 * 86_400);

    const cadenceManifest = projectCronManifest(composeNewStoreFixture(), { tickGranularitySeconds: 300 });
    const quantizedOutbox = cadenceManifest.crons.find((c) => c.instanceKey === "outbox-dispatch");
    expect(quantizedOutbox?.declaredIntervalSeconds).toBe(60);
    expect(quantizedOutbox?.effectiveIntervalSeconds).toBe(300);
    expect(quantizedOutbox?.schedule).toBe("*/5 * * * *");
  });

  it("quantizes 90s cadence to 120s on a 60s HTTP cron tick and refuses strictCron", () => {
    const existing = composeExistingStoreMigrationFixture();
    const manifest = projectCronManifest(existing);

    const erpEntry = manifest.crons.find((c) => c.instanceKey === "erp-reconciliation-sync");
    expect(erpEntry?.declaredIntervalSeconds).toBe(90);
    expect(erpEntry?.effectiveIntervalSeconds).toBe(120);
    expect(erpEntry?.schedule).toBe("*/2 * * * *");
    expect(manifest.findings.some((f) => f.code === "cron_cadence_quantized" && f.instanceKey === "erp-reconciliation-sync")).toBe(true);

    expect(() => projectCronManifest(existing, { strictCron: true }))
      .toThrow(/store_jobs_cron_cadence_unsupported:erp-reconciliation-sync:90|store_jobs_cron_cadence_unsupported:subscription-renewal:primary:90/);
  });

  it("evaluates SQL gaps (including queue + run duration + running), 2s host margin, identity, lock overrides, pauses, and 3-level readiness", () => {
    const baseStore = composeNewStoreFixture();
    const queueGapReport = evaluateJobHealth({
      composition: baseStore,
      asOf: "2099-01-15T10:05:00.000Z",
      runnerMode: "http-cron",
      runtimeIdentityStatus: "matched",
      observations: {
        "promotion-claim-sweep": {
          bound: true,
          proven: true,
          queueDelaySeconds: 15,
          estimatedRunDurationSeconds: 10,
        },
      },
    });
    expect(queueGapReport.ok).toBe(false);
    const sweepQueueEntry = queueGapReport.jobs.find((j) => j.instanceKey === "promotion-claim-sweep");
    expect(sweepQueueEntry?.projectedMaxGapSeconds).toBe(925);
    expect(queueGapReport.findings.some((f) => f.code === "job_constraint_max_gap_exceeded" && f.instanceKey === "promotion-claim-sweep")).toBe(true);

    const existing = composeExistingStoreMigrationFixture({
      overrides: {
        "outbox-dispatch": { addRequiredEffects: ["erp-order-sync"] },
        "promotion-claim-sweep": { schedule: { kind: "cron", expression: "*/30 * * * *" } },
      },
    });

    const report = evaluateJobHealth({
      composition: existing,
      asOf: "2099-01-15T10:30:00.000Z",
      runnerMode: "http-cron",
      hostTimeoutBudgetSeconds: 10,
      runtimeIdentityStatus: "mismatch",
      observations: {
        "outbox-dispatch": {
          bound: true,
          proven: true,
          jobTimeoutSeconds: 10,
          pausedUntil: "2099-01-15T10:45:00.000Z",
        },
        "promotion-claim-sweep": {
          bound: false,
          proven: false,
          lastSuccessAt: "2099-01-15T10:14:00.000Z",
          lastStatus: "running",
          isRunning: true,
          estimatedRunDurationSeconds: 120,
        },
        "erp-reconciliation-sync": {
          bound: true,
          proven: true,
          hasActiveDbOverride: true,
        },
      },
    });

    expect(report.ok).toBe(false);
    expect(report.status).toBe("unhealthy");
    const codes = new Set(report.findings.map((f) => f.code));
    expect(codes.has("job_runtime_identity_mismatch")).toBe(true);
    expect(codes.has("job_constraint_max_gap_exceeded")).toBe(true);
    expect(codes.has("job_constraint_host_margin_exceeded")).toBe(true);
    expect(codes.has("job_code_locked_override_detected")).toBe(true);
    expect(codes.has("job_paused")).toBe(true);
    expect(codes.has("job_binding_missing")).toBe(true);
    expect(codes.has("job_proof_missing")).toBe(true);

    for (const finding of report.findings) {
      expect(finding.observed.length).toBeGreaterThan(0);
      expect(finding.cause.length).toBeGreaterThan(0);
      expect(finding.fix.length).toBeGreaterThan(0);
      expect(finding.recheck.length).toBeGreaterThan(0);
    }

    const sweep = report.jobs.find((j) => j.instanceKey === "promotion-claim-sweep");
    expect(sweep?.supported).toBe("met");
    expect(sweep?.bound).toBe("unmet");
    expect(sweep?.proven).toBe("unmet");
    expect(sweep?.observedGapSeconds).toBe(1080);

    expect(() => evaluateJobHealth({
      composition: baseStore,
      asOf: "2099-01-15T10:30:00.000Z",
      runnerMode: "worker",
      observations: { "outbox-dispatch": { lastSuccessAt: "not-a-date" } },
    })).toThrow(/store_jobs_invalid_timestamp/);
  });

  it("keys composition by instanceKey, resolves unambiguous definitionId shorthands, and refuses ambiguity, unincluded targets, and duplicate aliases", () => {
    const base = createBasePlatformStoreJobDefinitions();
    const multiPopulationBase = [
      ...base,
      {
        definitionId: "subscriptions-renewal",
        instanceKey: "subscription-renewal:eu",
        scope: "eu",
        owner: "platform" as const,
        sourcePointer: "packages/platform/src/subscriptions",
        schedule: { kind: "cron" as const, expression: "*/5 * * * *" },
        fencing: "self_fenced" as const,
        run: () => undefined,
      },
    ];
    const common = { storeId: "s-multi", profile: "p1", buildId: "b1" };

    // Multiple instances share definitionId="subscriptions-renewal": targeting by instanceKey or explicit alias works.
    const composedMulti = composeStoreJobs(multiPopulationBase, {
      ...common,
      overrides: {
        "subscription-renewal:eu": { runtimeDefaults: { region: "eu" } },
        "subscriptions-renewal": { critical: false },
      },
    });
    expect(composedMulti.byInstanceKey["subscription-renewal:eu"]?.runtimeDefaults).toEqual({ region: "eu" });
    expect(composedMulti.byInstanceKey["subscription-renewal:default"]?.runtimeDefaults).toEqual({ batchSize: 50 });
    expect(composedMulti.byInstanceKey["subscription-renewal:default"]?.critical).toBe(false);

    // Pure bare definitionId shorthand without an explicit alias refuses when multiple instances share that definitionId.
    const twoWithoutAlias = [
      {
        definitionId: "subscription-renewal",
        instanceKey: "subscription-renewal:eu",
        owner: "platform" as const,
        sourcePointer: "p/sub",
        schedule: { kind: "cron" as const, expression: "*/5 * * * *" },
        fencing: "self_fenced" as const,
        run: () => undefined,
      },
      {
        definitionId: "subscription-renewal",
        instanceKey: "subscription-renewal:us",
        owner: "platform" as const,
        sourcePointer: "p/sub",
        schedule: { kind: "cron" as const, expression: "*/5 * * * *" },
        fencing: "self_fenced" as const,
        run: () => undefined,
      },
    ];
    expect(() => composeStoreJobs(twoWithoutAlias, {
      ...common,
      overrides: { "subscription-renewal": { critical: false } },
    })).toThrow("store_jobs_ambiguous_target:subscription-renewal");
    expect(() => composeStoreJobs(twoWithoutAlias, {
      ...common,
      include: ["subscription-renewal"],
    })).toThrow("store_jobs_ambiguous_target:subscription-renewal");

    // Unambiguous definitionId shorthand works when only one instance has that definitionId.
    const singleAliased = composeStoreJobs([twoWithoutAlias[0]!], {
      ...common,
      overrides: { "subscription-renewal": { critical: true } },
    });
    expect(singleAliased.byInstanceKey["subscription-renewal:eu"]?.critical).toBe(true);

    // Refuses overrides/replace/locked targeting base jobs absent from include, while allowing locked on custom.
    expect(() => composeStoreJobs(base, {
      ...common,
      include: ["outbox-dispatch"],
      overrides: { "platform-watchdog": { critical: false } },
    })).toThrow("store_jobs_conflict_unincluded_modified:platform-watchdog");
    expect(() => composeStoreJobs(base, {
      ...common,
      include: ["outbox-dispatch"],
      replace: { "platform-watchdog": base[3]! },
    })).toThrow("store_jobs_conflict_unincluded_modified:platform-watchdog");
    expect(() => composeStoreJobs(base, {
      ...common,
      include: ["outbox-dispatch"],
      locked: ["platform-watchdog"],
    })).toThrow("store_jobs_conflict_unincluded_modified:platform-watchdog");

    const customLockedWithInclude = composeStoreJobs(base, {
      ...common,
      include: ["outbox-dispatch"],
      custom: [{
        definitionId: "custom-job",
        owner: "store",
        sourcePointer: "owned/custom.ts",
        schedule: { kind: "cron", expression: "0 * * * *" },
        fencing: "self_fenced",
        run: () => undefined,
      }],
      locked: ["custom-job"],
    });
    expect(customLockedWithInclude.byInstanceKey["custom-job"]?.editability).toBe("codeLocked");

    // Refuses duplicate alias-resolved targets in overrides and replace.
    expect(() => composeStoreJobs(base, {
      ...common,
      overrides: {
        "subscription-renewal:default": { critical: false },
        "subscriptions-renewal": { critical: true },
      },
    })).toThrow("store_jobs_duplicate_override_target:subscription-renewal:default");
    expect(() => composeStoreJobs(base, {
      ...common,
      replace: {
        "subscription-renewal:default": base[1]!,
        "subscriptions-renewal": base[1]!,
      },
    })).toThrow("store_jobs_duplicate_replace_target:subscription-renewal:default");
  });

  it("emits cron_cadence_unsupported for non-divisor cadences >= 60s, rejects NaN/negative observations, and ignores DB activeOverride on codeLocked jobs", () => {
    for (const seconds of [420, 18_000, 172_800]) {
      const comp = composeStoreJobs([
        {
          definitionId: `non-divisor-${seconds}`,
          owner: "store",
          editability: "codeLocked",
          sourcePointer: "owned/nonDivisor.ts",
          schedule: { kind: "cadence_seconds", seconds },
          fencing: "self_fenced",
          runtimeDefaults: { mode: "safe" },
          run: () => undefined,
        },
      ], { storeId: "s-cron-err", profile: "p1", buildId: "b1" });

      const manifest = projectCronManifest(comp);
      expect(manifest.ok).toBe(false);
      expect(manifest.findings.some((f) => f.severity === "error" && f.code === "cron_cadence_unsupported")).toBe(true);

      const httpHealth = evaluateJobHealth({
        composition: comp,
        asOf: "2099-01-15T10:00:00.000Z",
        runnerMode: "http-cron",
        runtimeIdentityStatus: "matched",
      });
      expect(httpHealth.ok).toBe(false);
      expect(httpHealth.findings.some((f) => f.severity === "error" && f.code === "cron_cadence_unsupported")).toBe(true);

      const workerHealth = evaluateJobHealth({
        composition: comp,
        asOf: "2099-01-15T10:00:00.000Z",
        runnerMode: "worker",
        runtimeIdentityStatus: "matched",
      });
      expect(workerHealth.ok).toBe(true);

      const deployed = projectStoreJobsDeployment(comp, {
        asOf: "2099-01-15T10:00:00.000Z",
        runnerMode: "worker",
        runtimeIdentity: "prod-1",
        liveStateByInstanceKey: {
          [`non-divisor-${seconds}`]: {
            activeOverride: { mode: "unsafe" },
            overrideExpiresAt: "2099-01-15T12:00:00.000Z",
          },
        },
      });
      expect(deployed.entries[0]?.effectiveRuntimeConfig).toEqual({ mode: "safe" });
      expect(deployed.entries[0]?.overrideExpiresAt).toBeNull();
    }

    const baseStore = composeNewStoreFixture();
    for (const badObs of [
      { queueDelaySeconds: Number.NaN },
      { queueDelaySeconds: -1 },
      { estimatedRunDurationSeconds: -5 },
      { jobTimeoutSeconds: Number.POSITIVE_INFINITY },
    ]) {
      expect(() => evaluateJobHealth({
        composition: baseStore,
        asOf: "2099-01-15T10:00:00.000Z",
        runnerMode: "worker",
        observations: { "outbox-dispatch": badObs },
      })).toThrow(/store_jobs_invalid_observation/);
    }
    expect(() => evaluateJobHealth({
      composition: baseStore,
      asOf: "2099-01-15T10:00:00.000Z",
      runnerMode: "worker",
      hostTimeoutBudgetSeconds: -10,
    })).toThrow(/store_jobs_invalid_observation:hostTimeoutBudgetSeconds/);
  });
});
