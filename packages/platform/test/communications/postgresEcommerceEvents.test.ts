import { describe, expect, it, vi } from "vitest";
import { createPostgresEcommerceEventProjection } from "../../src/communications/postgresEcommerceEvents.js";

const binding = {
  account: "acct-synthetic",
  environment: "test",
  namespace: "ns-synthetic",
  mappingVersion: "v1",
};

const makeSourceRow = (index: number, overrides: Partial<{ reason: string | null; historical: boolean; currency: string }> = {}) => {
  const suffix = String(index + 1).padStart(12, "0");
  return {
    source_key: `order.paid:70000000-0000-4000-8000-${suffix}`,
    reason: overrides.reason ?? null,
    historical: overrides.historical ?? false,
    event: {
      schemaVersion: 1,
      sourceId: `order.paid:70000000-0000-4000-8000-${suffix}`,
      sourceType: "order.paid",
      occurredAt: "2026-11-12T10:00:00Z",
      subject: { clientId: `80000000-0000-4000-8000-${suffix}` },
      data: {
        orderId: `90000000-0000-4000-8000-${suffix}`,
        settlementIntentId: `a0000000-0000-4000-8000-${suffix}`,
        purchaseKind: "one_time",
        amountMinor: 1200,
        currency: overrides.currency ?? "EUR",
        lines: [{ sku: "sku-synthetic", quantity: 1, amountMinor: 1200 }],
      },
    },
  };
};

describe("createPostgresEcommerceEventProjection batching", () => {
  it("batches source_current reads and enqueue writes in O(1) queries with empty-batch short-circuit and exact ordering", async () => {
    const runCase = async (count: number) => {
      const candidateRows = Array.from({ length: count }, (_, i) => makeSourceRow(i));
      const enqueuePayloads: { keys: unknown; requests: unknown; reasons: unknown }[] = [];
      const querySpy = vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes("communication_event_candidates")) return { rows: candidateRows };
        if (sql.includes("communication_event_source_current")) {
          const parsed = JSON.parse(String(values?.[0] ?? "[]")) as unknown[];
          return { rows: parsed.map((_, idx) => ({ value: idx !== 1 })) };
        }
        if (sql.includes("communication_event_enqueue")) {
          const keys = values?.[2] as string[];
          const requests = values?.[3] as (string | null)[];
          const reasons = values?.[4] as (string | null)[];
          enqueuePayloads.push({ keys, requests, reasons });
          return { rows: requests.map(req => ({ value: req ? "pending" : "refused" })) };
        }
        return { rows: [] };
      });
      const projection = createPostgresEcommerceEventProjection({
        binding,
        liveSince: new Date("2026-11-01T00:00:00Z"),
        now: () => new Date("2026-11-12T12:00:00Z"),
        currency: { code: "EUR", exponent: 2, provenance: "settlement_owner" },
        withTransaction: work => work({ query: querySpy }),
        resolveTarget: async event => ({
          subjectReference: event.subject.clientId,
          profileId: `profile-${event.subject.clientId.slice(-4)}`,
          generation: 1,
          authorityReference: "consent-v1",
        }),
      });
      const summary = await projection.project(Math.max(1, count));
      return { summary, queryCalls: querySpy.mock.calls.length, enqueuePayloads };
    };

    const empty = await runCase(0);
    expect(empty.summary).toEqual({ projected: 0, refused: 0, deferred: 0 });
    expect(empty.queryCalls).toBe(1);

    const small = await runCase(3);
    const large = await runCase(20);
    expect(small.queryCalls).toBe(3);
    expect(large.queryCalls).toBe(3);
    expect(small.summary).toEqual({ projected: 2, refused: 1, deferred: 0 });
    expect(large.summary).toEqual({ projected: 19, refused: 1, deferred: 0 });
    expect(small.enqueuePayloads[0]?.keys).toEqual([
      "order.paid:70000000-0000-4000-8000-000000000001",
      "order.paid:70000000-0000-4000-8000-000000000002",
      "order.paid:70000000-0000-4000-8000-000000000003",
    ]);
    expect(small.enqueuePayloads[0]?.reasons).toEqual([null, "source_ineligible", null]);
  });

  it("preserves historical, currency, and missing-target refusal reasons in exact order", async () => {
    const candidateRows = [
      makeSourceRow(0, { historical: true }),
      makeSourceRow(1, { currency: "USD" }),
      makeSourceRow(2),
      makeSourceRow(3),
    ];
    let capturedReasons: (string | null)[] = [];
    const querySpy = vi.fn(async (sql: string, values?: unknown[]) => {
      if (sql.includes("communication_event_candidates")) return { rows: candidateRows };
      if (sql.includes("communication_event_source_current")) {
        const parsed = JSON.parse(String(values?.[0] ?? "[]")) as unknown[];
        return { rows: parsed.map(() => ({ value: true })) };
      }
      if (sql.includes("communication_event_enqueue")) {
        capturedReasons = values?.[4] as (string | null)[];
        const requests = values?.[3] as (string | null)[];
        return { rows: requests.map(req => ({ value: req ? "pending" : "refused" })) };
      }
      return { rows: [] };
    });
    const projection = createPostgresEcommerceEventProjection({
      binding,
      liveSince: new Date("2026-11-01T00:00:00Z"),
      now: () => new Date("2026-11-12T12:00:00Z"),
      currency: { code: "EUR", exponent: 2, provenance: "settlement_owner" },
      withTransaction: work => work({ query: querySpy }),
      resolveTarget: async event => event.sourceId.endsWith("0003") ? null : ({
        subjectReference: event.subject.clientId,
        profileId: "profile-ok",
        generation: 1,
        authorityReference: "consent-v1",
      }),
    });

    const summary = await projection.project(10);
    expect(summary).toEqual({ projected: 1, refused: 3, deferred: 0 });
    expect(capturedReasons).toEqual(["historical_source", "currency_unqualified", "target_unavailable", null]);
    expect(querySpy.mock.calls.length).toBe(3);
  });
});
