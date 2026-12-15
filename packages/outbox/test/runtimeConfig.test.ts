import { describe, expect, it, vi } from "vitest";
import type { JobLeasePort, PlatformJobClaim } from "@openlup/core/platform-runtime";
import {
  createOutbox,
  readOutboxDispatchConfig,
  resolveImmediateRunConfig,
  resolveOutboxRunConfig,
  runImmediateAggregateDrain,
  type AggregateOutboxStore,
  type OutboxEventRow,
  type OutboxHandlerRegistry,
  type OutboxStore,
} from "../src/index.js";

function makeEventRow(index: number): OutboxEventRow {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    event_type: "order.email",
    aggregate_type: "order",
    aggregate_id: `agg-${index}`,
    payload: { index },
    metadata: { claimToken: `token-${index}` },
    attempts: 1,
    created_at: `2026-12-15T00:00:${String(index).padStart(2, "0")}.000Z`,
  };
}

describe("@openlup/outbox live runtimeConfig, maxEventsPerRun, and per-batch admission", () => {
  it("applies immutable per-run runtimeConfig (25 -> 5 -> 3 -> reverted 25), keeps batchSize per-batch with maxEventsPerRun, halts on pause, and refuses invalid overrides before effects", async () => {
    const baseConfig = readOutboxDispatchConfig({});
    expect(baseConfig.batchSize).toBe(25);

    let pendingQueue: OutboxEventRow[] = [];
    const observedBatchSizes: number[] = [];
    const processedIds: string[] = [];
    const buildHandlersCalls: Array<Record<string, unknown> | undefined> = [];
    const beforeDispatchCalls: Array<Record<string, unknown> | undefined> = [];
    const finishCalls: Array<{ status: string; metadata?: Record<string, unknown> }> = [];
    const claimQueue: PlatformJobClaim[] = [];
    let admissionPlan: Array<{ allowed: true } | { allowed: false; reason: string }> = [];

    const store: OutboxStore = {
      async claimBatch(input) {
        observedBatchSizes.push(input.batchSize);
        return pendingQueue.splice(0, input.batchSize);
      },
      async markProcessed(input) {
        processedIds.push(input.eventId);
        return { applied: true };
      },
      async markFailed() {
        return { status: "failed" };
      },
      async releaseUnprocessed() {
        return 0;
      },
    };

    const lease: JobLeasePort = {
      async claimJobRun() {
        const next = claimQueue.shift();
        if (!next) throw new Error("unexpected_extra_claim");
        return next;
      },
      async finishJobRun(_jobName, _runId, _invocation, status, _summary, extraMetadata) {
        finishCalls.push({ status, metadata: extraMetadata });
        return true;
      },
    };

    const contribution = createOutbox(
      {
        store,
        lease,
        descriptors: [{ eventType: "order.email", timeoutMs: 5000 }],
        beforeDispatch(ctx) {
          beforeDispatchCalls.push(ctx.runtimeConfig);
          return Promise.resolve({ hook: true });
        },
        buildHandlers(ctx) {
          buildHandlersCalls.push(ctx.runtimeConfig);
          const handlers: OutboxHandlerRegistry = new Map([
            [
              "order.email",
              {
                eventType: "order.email",
                timeoutMs: 5000,
                handle: async () => ({ kind: "processed" }),
              },
            ],
          ]);
          return handlers;
        },
        async checkBatchAdmission() {
          return admissionPlan.shift() ?? { allowed: true };
        },
      },
      {
        config: baseConfig,
        knownEventTypes: ["order.email"],
        hostLimitSeconds: 60,
        leaseSeconds: 60,
        cadenceSeconds: 60,
        requiredSchema: { schema: "public", objects: [] },
      },
    );

    const schedule = contribution.schedules[0]!;
    const invocation = { triggerKind: "scheduler", invocationSource: "node_cron" } as const;

    // Run 1: override batchSize -> 5, rev 2
    pendingQueue = [makeEventRow(1), makeEventRow(2)];
    claimQueue.push({ acquired: true, runId: "run-1", reason: "acquired", runtimeConfig: { batchSize: 5 }, configRevision: 2 });
    const run1 = await schedule.run(invocation);
    expect(run1.outcome).toBe("success");
    expect(run1.detail.configRevision).toBe(2);
    expect(observedBatchSizes.slice(-1)).toEqual([5]);
    expect(baseConfig.batchSize).toBe(25);

    // Run 2: override batchSize -> 3, rev 3 (no restart of factory)
    pendingQueue = [makeEventRow(3)];
    claimQueue.push({ acquired: true, runId: "run-2", reason: "acquired", runtimeConfig: { batchSize: 3 }, configRevision: 3 });
    const run2 = await schedule.run(invocation);
    expect(run2.outcome).toBe("success");
    expect(run2.detail.configRevision).toBe(3);
    expect(observedBatchSizes.slice(-1)).toEqual([3]);

    // Run 3: batchSize = 5 per batch, maxEventsPerRun = 7 caps total claimed across 2 batches (5 -> 2)
    pendingQueue = Array.from({ length: 9 }, (_, i) => makeEventRow(10 + i));
    claimQueue.push({
      acquired: true,
      runId: "run-3",
      reason: "acquired",
      runtimeConfig: { batchSize: 5, maxEventsPerRun: 7 },
      configRevision: 4,
    });
    const run3 = await schedule.run(invocation);
    expect(run3.outcome).toBe("success");
    expect(run3.detail.checked).toBe(7);
    expect(run3.detail.updated).toBe(7);
    expect(run3.detail.configRevision).toBe(4);
    expect(observedBatchSizes.slice(-2)).toEqual([5, 2]);
    expect(pendingQueue).toHaveLength(2);

    // Run 4: per-batch admission check lets batch 1 finish cleanly then stops before batch 2 when paused
    pendingQueue = Array.from({ length: 5 }, (_, i) => makeEventRow(30 + i));
    admissionPlan = [{ allowed: true }, { allowed: false, reason: "job_paused" }];
    claimQueue.push({ acquired: true, runId: "run-4", reason: "acquired", runtimeConfig: { batchSize: 2 }, configRevision: 5 });
    const run4 = await schedule.run(invocation);
    expect(run4.outcome).toBe("success");
    expect(run4.detail.skipped).toBe(false);
    expect(run4.detail.checked).toBe(2);
    expect(run4.detail.updated).toBe(2);
    expect(run4.detail.reason).toBe("job_paused");
    expect(run4.detail.configRevision).toBe(5);
    expect(pendingQueue).toHaveLength(3);

    // Pre-batch-1 refusal marks outcome as skipped with zero claimed rows
    admissionPlan = [{ allowed: false, reason: "job_paused" }];
    claimQueue.push({ acquired: true, runId: "run-4b", reason: "acquired", runtimeConfig: { batchSize: 2 }, configRevision: 5 });
    const run4b = await schedule.run(invocation);
    expect(run4b.outcome).toBe("skipped");
    expect(run4b.detail.checked).toBe(0);
    expect(run4b.detail.reason).toBe("job_paused");

    // Run 5: TTL expiry returns base empty override -> reverts cleanly to base batchSize 25
    pendingQueue = [makeEventRow(40)];
    claimQueue.push({ acquired: true, runId: "run-5", reason: "acquired", runtimeConfig: {}, configRevision: 5, overrideExpiresAt: null });
    const run5 = await schedule.run(invocation);
    expect(run5.outcome).toBe("success");
    expect(observedBatchSizes.slice(-1)).toEqual([25]);

    // Run 6: Invalid runtimeConfig rejected BEFORE beforeDispatch, buildHandlers, or claimBatch executes
    const beforeCount = beforeDispatchCalls.length;
    const handlerBuildCount = buildHandlersCalls.length;
    const claimCallCount = observedBatchSizes.length;
    const processedBefore = processedIds.length;
    claimQueue.push({
      acquired: true,
      runId: "run-6",
      reason: "acquired",
      runtimeConfig: { batchSize: 0 },
      configRevision: 6,
    });
    const run6 = await schedule.run(invocation);
    expect(run6.outcome).toBe("failed");
    expect(run6.detail.reason).toContain("batchSize");
    expect(beforeDispatchCalls.length).toBe(beforeCount);
    expect(buildHandlersCalls.length).toBe(handlerBuildCount);
    expect(observedBatchSizes.length).toBe(claimCallCount);
    expect(processedIds.length).toBe(processedBefore);
    expect(finishCalls.at(-1)?.status).toBe("failed");
    expect(finishCalls.at(-1)?.metadata?.configRevision).toBe(6);
  });

  it("enforces immutable runtimeConfig and maxEventsPerRun in runImmediateAggregateDrain before first claim", async () => {
    const baseConfig = readOutboxDispatchConfig({});
    const batchRequests: number[] = [];
    const queue = [makeEventRow(1), makeEventRow(2), makeEventRow(3), makeEventRow(4)];
    const handle = vi.fn(async () => ({ kind: "processed" as const }));
    const registry: OutboxHandlerRegistry = new Map([
      ["order.email", { eventType: "order.email", timeoutMs: 5000, handle }],
    ]);

    const store: AggregateOutboxStore = {
      async claimAggregateBatch(input) {
        batchRequests.push(input.batchSize);
        return queue.splice(0, input.batchSize);
      },
      async admitAndClaimAggregateBatch(input) {
        batchRequests.push(input.batchSize);
        const rows = queue.splice(0, input.batchSize);
        return rows.length === 0 ? { kind: "empty" } : { kind: "claimed", rows };
      },
      async markProcessed() {
        return { applied: true };
      },
      async markFailed() {
        return { status: "failed" };
      },
      async releaseUnprocessed() {
        return 0;
      },
    };

    await expect(
      runImmediateAggregateDrain({
        store,
        registry,
        aggregateType: "order",
        aggregateId: "ord-1",
        config: baseConfig,
        runtimeConfig: { unsupportedKey: true },
        configRevision: 9,
      }),
    ).rejects.toThrow("unsupported runtime config override");
    expect(batchRequests).toEqual([]);
    expect(handle).not.toHaveBeenCalled();

    const drained = await runImmediateAggregateDrain({
      store,
      registry,
      aggregateType: "order",
      aggregateId: "ord-1",
      config: baseConfig,
      runtimeConfig: { batchSize: 2, maxEventsPerRun: 3 },
      configRevision: 9,
    });

    expect(batchRequests).toEqual([2, 1]);
    expect(drained.checked).toBe(3);
    expect(drained.processed).toBe(3);
    expect(drained.configRevision).toBe(9);
    expect(queue).toHaveLength(1);
    expect(Object.isFrozen(resolveImmediateRunConfig(baseConfig, { batchSize: 2 }))).toBe(true);
    expect(Object.isFrozen(resolveOutboxRunConfig(baseConfig, { batchSize: 2 }, 60, [5000]))).toBe(true);
  });
});
