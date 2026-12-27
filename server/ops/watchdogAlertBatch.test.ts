import { describe, expect, it, vi } from "vitest";
import type { AlertDecision, OpenAlert } from "../../src/domains/platform/observabilityContracts.js";
import { createBatchedAlertLedgerPort, type BatchCapableAlertLedgerPort } from "./watchdogAlertBatch.js";

const now = new Date("2024-06-06T10:00:00.000Z");

function decision(dedupeKey: string): AlertDecision {
  return {
    dedupeKey,
    severity: "p1",
    owner: "platform/test",
    runbookUrl: "/docs/platform/RUNTIME_AND_SELF_HOSTING.md",
    title: "Test alert",
    message: `Alert for ${dedupeKey}`,
    channels: ["webhook"],
    payload: { key: dedupeKey },
  };
}

function openAlert(dedupeKey: string): OpenAlert {
  return {
    id: `id-${dedupeKey}`,
    dedupeKey,
    status: "open",
    severity: "p1",
    lastNotifiedAt: null,
  };
}

describe("createBatchedAlertLedgerPort", () => {
  it("batches concurrent microtask upserts through upsertOpenAlerts without dropping peers on partial failure", async () => {
    const failure = new Error("single alert write failed");
    const upsertOpenAlerts = vi.fn(async (inputs: readonly { decision: AlertDecision; now: Date }[]) =>
      inputs.map((item, index) => (
        item.decision.dedupeKey === "bad"
          ? { index, kind: "failed" as const, error: failure }
          : { index, kind: "persisted" as const, alert: openAlert(item.decision.dedupeKey) }
      )),
    );
    const base: BatchCapableAlertLedgerPort = {
      listOpenAlerts: vi.fn(async () => []),
      upsertOpenAlert: vi.fn(),
      upsertOpenAlerts,
      resolveAlert: vi.fn(async () => {}),
      recordNotification: vi.fn(async () => {}),
    };
    const batched = createBatchedAlertLedgerPort(base);

    const d1 = decision("good-1");
    const d2 = decision("bad");
    const d3 = decision("good-2");
    const pending = Promise.allSettled([
      batched.upsertOpenAlert(d1, now),
      batched.upsertOpenAlert(d2, now),
      batched.upsertOpenAlert(d3, now),
    ]);
    // Mutating caller-owned decision after queueing must not affect the detached batch input.
    d1.payload.key = "mutated";

    const results = await pending;
    expect(upsertOpenAlerts).toHaveBeenCalledTimes(1);
    expect(upsertOpenAlerts.mock.calls[0]?.[0].map((item) => item.decision.payload.key)).toEqual([
      "good-1",
      "bad",
      "good-2",
    ]);
    expect(results).toEqual([
      { status: "fulfilled", value: openAlert("good-1") },
      { status: "rejected", reason: failure },
      { status: "fulfilled", value: openAlert("good-2") },
    ]);
  });

  it("falls back to per-item upsertOpenAlert without dropping peers when upsertOpenAlerts is absent", async () => {
    const failure = new Error("fallback write error");
    const base: BatchCapableAlertLedgerPort = {
      listOpenAlerts: vi.fn(async () => []),
      upsertOpenAlert: vi.fn(async (d) => {
        if (d.dedupeKey === "fail") throw failure;
        return openAlert(d.dedupeKey);
      }),
      resolveAlert: vi.fn(async () => {}),
      recordNotification: vi.fn(async () => {}),
    };
    const batched = createBatchedAlertLedgerPort(base);

    const results = await Promise.allSettled([
      batched.upsertOpenAlert(decision("ok"), now),
      batched.upsertOpenAlert(decision("fail"), now),
    ]);
    expect(results).toEqual([
      { status: "fulfilled", value: openAlert("ok") },
      { status: "rejected", reason: failure },
    ]);
  });
});
