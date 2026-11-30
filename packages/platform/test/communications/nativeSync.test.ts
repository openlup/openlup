import { expect, it, vi } from "vitest";
import { runCommunicationSyncDispatch } from "../../src/communications/communicationSyncWorker.js";
import { createPostgresCommunicationSyncStore, nativeSyncEventType } from "../../src/communications/postgresCommunicationSync.js";

it("owns an exact target namespace and preserves the sole effect executor", async () => {
  expect(nativeSyncEventType("target-a")).not.toBe(nativeSyncEventType("target-b"));
  const effects: string[] = [];
  const result = await runCommunicationSyncDispatch({
    store: { claimBatch: async () => [{ id: "work", claimToken: "claim", contactId: "contact", normalizedEmail: "recipient@example.invalid", eventType: "subscribe", purpose: "marketing_newsletter", payload: {}, attemptCount: 0 }],
      markSent: async input => { effects.push(`settle:${input.claimToken}`); return true; }, markFailed: async () => { throw new Error("unexpected failure"); } },
    provider: { providerKind: "synthetic", capabilities: { subscribe: true, unsubscribe: true, suppress: true, unsuppress: false, doubleOptIn: false, emailChange: false, listMembership: false, webhookIdempotency: false, retryAfter: false }, sync: async () => { effects.push("membership"); return { status: "sent" }; } },
  });
  expect(effects).toEqual(["membership", "settle:claim"]);
  expect(result.sent).toBe(1);
});
it("keeps invalid trusted registration refusal ahead of database construction",async()=>{
 let connections=0;
 const store=createPostgresCommunicationSyncStore({connectionString:"injected"},{binding:"synthetic",providerKind:"synthetic",rail:()=>{throw new Error("unexpected rail");},poolFactory:()=>{connections++;throw new Error("unexpected database construction");}});
 try{await expect(store.registerWork({sourceKey:"synthetic",contactId:"synthetic",normalizedEmail:"invalid",eventType:"subscribe",purpose:"marketing_newsletter"})).rejects.toThrow("native_communications_email_invalid");expect(connections).toBe(0);}finally{await store.close();}
});

it("batches claimBatch sidecar updates and payload reads in O(1) queries with exact claimed order", async () => {
  const runCase = async (count: number, dropSidecar = false) => {
    const work = Array.from({ length: count }, (_, i) => ({
      id: `10000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      attempts: 1,
      metadata: { claimToken: `claim-${i + 1}` },
    }));
    const stateRows = work.slice(dropSidecar ? 1 : 0).reverse().map((row, idx) => ({
      work_id: row.id,
      contact_id: `contact-${idx}`,
      normalized_email: `user-${row.id.slice(-4)}@example.invalid`,
      event_kind: "subscribe",
      purpose: "marketing_newsletter",
      origin_provider_kind: null,
      origin_provider_event_id: null,
      remote_profile_id: null,
      remote_list_id: null,
    }));
    const payloadRows = [...work].reverse().map(row => ({
      id: row.id,
      payload: { seq: row.id.slice(-4) },
    }));
    const querySpy = vi.fn(async (sql: string) => {
      if (sql.includes("AS browser")) return { rows: [{ browser: false, unsafe: false }] };
      if (sql.includes("UPDATE public.communication_native_sync_state")) return { rows: stateRows };
      if (sql.includes("SELECT id,payload FROM public.outbox_events")) return { rows: payloadRows };
      return { rows: [] };
    });
    const store = createPostgresCommunicationSyncStore(
      { connectionString: "postgresql://unused.invalid/synthetic" },
      {
        binding: "synthetic",
        providerKind: "synthetic",
        pool: { connect: vi.fn(async () => ({ query: querySpy, release: vi.fn() })), end: vi.fn(async () => undefined) } as never,
        rail: () => ({
          claimBatch: vi.fn(async () => work),
          markProcessed: vi.fn(async () => ({ applied: true })),
          markFailed: vi.fn(async () => ({ status: "failed" })),
        }),
      },
    );
    try {
      const events = await store.claimBatch({ providerKind: "synthetic", batchSize: Math.max(1, count), visibilitySeconds: 120, maxAttempts: 5 });
      return { events, queryCalls: querySpy.mock.calls.length, sqls: querySpy.mock.calls.map(c => c[0]) };
    } finally {
      await store.close();
    }
  };

  const empty = await runCase(0);
  expect(empty.events).toEqual([]);
  expect(empty.sqls.some(sql => sql.includes("communication_native_sync_state"))).toBe(false);

  const small = await runCase(3);
  const large = await runCase(15);
  expect(small.queryCalls).toBe(large.queryCalls);
  expect(small.events.map(e => e.id)).toEqual([
    "10000000-0000-4000-8000-000000000001",
    "10000000-0000-4000-8000-000000000002",
    "10000000-0000-4000-8000-000000000003",
  ]);
  expect(small.events.map(e => e.payload)).toEqual([{ seq: "0001" }, { seq: "0002" }, { seq: "0003" }]);
  expect(large.events).toHaveLength(15);

  await expect(runCase(3, true)).rejects.toThrow("native_sync_sidecar_missing");
});
