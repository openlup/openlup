import { expect, it, vi } from "vitest";
import { createPostgresDeliveryReconciliationPort } from "../../src/communications/postgresDeliveryReconciliation.js";
import { runDeliveryReconciliation } from "../../src/communications/deliveryReconciliation.js";

it("separates failed reads, fairness attempts and first-only abandonment", async () => {
  const effects: string[] = [];
  const result = await runDeliveryReconciliation({
    port: { findFrozenSends: async () => [404, 401, 0, 500].map(id => ({ id: String(id), messageId: String(id) })),
      recordPollAttempt: async ({ sendId }) => { effects.push(`attempt:${sendId}`); },
      recordSendNotFound: async ({ sendId, threshold }) => { effects.push(`missing:${sendId}:${threshold}`); return { abandoned: true }; },
      applyPolledEvent: async () => { effects.push("delivered"); } },
    readEmail: async id => ({ ok: false, httpStatus: Number(id), recipientEmail: null }),
    observationFor: () => null, now: "2026-10-19T12:00:00Z", graceMinutes: 10, limit: 10,
  });
  expect(effects).toEqual(["missing:404:3", "attempt:401", "attempt:0", "attempt:500"]);
  expect(result).toMatchObject({ abandoned: 1, reconciled: 0, failures: 4 });
});
it("refuses missing configuration and captured registration before database access", async () => {
  expect(() => createPostgresDeliveryReconciliationPort({ connectionString: "" }, { binding: "probe" })).toThrow();
  const store = createPostgresDeliveryReconciliationPort({ connectionString: "postgresql://unused.invalid/synthetic" }, { binding: "probe" });
  await expect(store.registerNetworkTarget({ sourceKey: "capture", messageId: "captured:1", recipientEmail: "recipient@example.invalid", templateReference: "probe", acceptedAt: "2026-10-19T12:00:00Z", evidence: "capture" } as never)).rejects.toThrow();
  await store.close();
});

it("batches listEvidence into one transaction with O(1) queries, deterministic ordering, and empty-batch short-circuit", async () => {
  const runCase = async (count: number) => {
    const sendRows = Array.from({ length: count }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      source_key: `src-${i + 1}`,
      message_id: `msg-${i + 1}`,
      accepted_at: `2026-10-19T12:${String(i).padStart(2, "0")}:00.000000Z`,
      observed_state: i % 2 === 0 ? "delivered" : null,
      observed_at: i % 2 === 0 ? `2026-10-19T12:${String(i).padStart(2, "0")}:05.000000Z` : null,
      last_poll_at: null,
      not_found_count: 0,
      abandoned_at: null,
    }));
    const obsRows = sendRows.flatMap((send, i) => i % 2 === 0
      ? [
          { send_id: send.id, observation_key: `obs-${i + 1}-a`, kind: "sent", occurred_at: `2026-10-19T12:${String(i).padStart(2, "0")}:01.000000Z`, source: "callback" },
          { send_id: send.id, observation_key: `obs-${i + 1}-b`, kind: "delivered", occurred_at: `2026-10-19T12:${String(i).padStart(2, "0")}:05.000000Z`, source: "poll" },
        ]
      : []);
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes("AS browser")) return { rows: [{ browser: false, unsafe: false }] };
      if (sql.includes("FROM public.communication_native_sends")) return { rows: sendRows };
      if (sql.includes("FROM public.communication_native_observations")) return { rows: obsRows };
      return { rows: [] };
    });
    const connectSpy = vi.fn(async () => ({ query: querySpy, release: vi.fn() }));
    const store = createPostgresDeliveryReconciliationPort(
      { connectionString: "postgresql://unused.invalid/synthetic" },
      { binding: "probe", pool: { connect: connectSpy, end: vi.fn(async () => undefined) } as never },
    );
    const evidence = await store.listEvidence({ limit: Math.max(1, count) });
    await store.close();
    return { evidence, queryCalls: querySpy.mock.calls.length, connectCalls: connectSpy.mock.calls.length, sqls: querySpy.mock.calls.map(c => c[0]) };
  };

  const empty = await runCase(0);
  expect(empty.evidence).toEqual([]);
  expect(empty.connectCalls).toBe(1);
  expect(empty.sqls.some(sql => sql.includes("communication_native_observations"))).toBe(false);

  const small = await runCase(3);
  const large = await runCase(15);
  expect(small.connectCalls).toBe(1);
  expect(large.connectCalls).toBe(1);
  expect(small.queryCalls).toBe(large.queryCalls);
  expect(small.evidence.map(e => e.id)).toEqual([
    "00000000-0000-4000-8000-000000000001",
    "00000000-0000-4000-8000-000000000002",
    "00000000-0000-4000-8000-000000000003",
  ]);
  expect(small.evidence[0]?.observations.map(o => o.key)).toEqual(["obs-1-a", "obs-1-b"]);
  expect(small.evidence[1]?.observations).toEqual([]);
  expect(small.evidence[2]?.observations.map(o => o.key)).toEqual(["obs-3-a", "obs-3-b"]);
  expect(large.evidence).toHaveLength(15);
});
