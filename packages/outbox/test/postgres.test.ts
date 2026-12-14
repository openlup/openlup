import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import type { OutboxStore } from "../src/index.js";
import {
  createPostgresOutboxStore,
  createPostgresAggregateOutboxStore,
  createPostgresOutboxCompactor,
  POSTGRES_OUTBOX_SCHEMA,
  POSTGRES_OUTBOX_AGGREGATE_SCHEMA,
  resolvePostgresOutboxSchemaVersion,
} from "../src/postgres.js";
import { buildOutboxEnqueue } from "../src/enqueue.js";
it("binds external values instead of interpolating identifiers or payloads",async()=>{
  const query=vi.fn(async()=>({rows:[{value:true}]})),store=createPostgresOutboxStore({query} as never);
  await store.markProcessed({eventId:"synthetic-id",claimToken:"quote'",metadata:{example:"value'"}});
  expect(query.mock.calls[0][0]).not.toContain("quote'");expect(query.mock.calls[0][1]).toEqual(["synthetic-id","quote'",JSON.stringify({example:"value'"})]);
  const enqueue=buildOutboxEnqueue({eventType:"example.created",aggregateType:"example",aggregateId:"id",idempotencyKey:"dedupe",payload:{}});expect(enqueue.text).toContain("on conflict (event_type, idempotency_key) do nothing");
  const claimQuery=vi.fn(async()=>({rows:[]})),claimStore=createPostgresAggregateOutboxStore({query:claimQuery} as never);
  await claimStore.claimAggregateBatch({aggregateType:"order'",aggregateId:"00000000-0000-4000-8000-000000000001",eventTypes:["example.created"],knownEventTypes:["example.created","example.dormant"],batchSize:5,visibilitySeconds:300,maxAttempts:8});
  expect(claimQuery.mock.calls[0][0]).toContain("public.outbox_claim_aggregate_batch($1::text, $2::uuid, $3::text[], $4::text[], $5::integer, $6::integer, $7::integer)");
  expect(claimQuery.mock.calls[0][0]).not.toContain("order'");
  expect(claimQuery.mock.calls[0][1]).toEqual(["order'","00000000-0000-4000-8000-000000000001",["example.created"],["example.created","example.dormant"],5,300,8]);
});
it("refuses malformed acknowledgement/compaction responses",async()=>{
  const store=createPostgresOutboxStore({query:async()=>({rows:[{value:"not-boolean"}]})} as never);
  await expect(store.markProcessed({eventId:"id",claimToken:"token"})).rejects.toThrow("invalid_response");
  await expect(createPostgresOutboxCompactor({query:async()=>({rows:[{value:-1}]})} as never).compact({processedDays:30,discardedDays:90,limit:500})).rejects.toThrow("invalid_response");
});

it("preserves 1.x createPostgresOutboxStore assignability and enforces transactional admission options", async () => {
  const custom: OutboxStore = {
    claimBatch: async () => [],
    markProcessed: async () => ({ applied: true }),
    markFailed: async () => ({ status: "failed" }),
    releaseUnprocessed: async () => 0,
    hasPendingEventType: async () => false,
  };
  const decorate: (db: ReturnType<typeof createPostgresOutboxStore>) => void = () => {};
  decorate(custom);
  const compatFactory: typeof createPostgresOutboxStore = () => custom;
  expect(compatFactory({ query: async () => ({ rows: [] }) })).toBe(custom);

  expect(() => createPostgresAggregateOutboxStore(
    { query: async () => ({ rows: [] }) },
    { withTransaction: undefined as never, checkAdmission: async () => ({ allowed: true }) },
  )).toThrow("outbox_aggregate_admission_requires_transaction");
});

it("resolves outbox-1 and outbox-3 schema versions strictly from sql/manifest.json digests", () => {
  const manifestPath = join(dirname(fileURLToPath(import.meta.url)), "../sql/manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    migrations: Array<{ file: string; sha256: string }>;
  };
  const m1 = manifest.migrations.find((m) => m.file === "0001_outbox.sql")!;
  const m2 = manifest.migrations.find((m) => m.file === "0002_outbox_active_partial_indexes.sql")!;
  const m3 = manifest.migrations.find((m) => m.file === "0003_outbox_claim_aggregate_batch.sql")!;

  const pre0003 = [
    { name: m1.file, sha256: m1.sha256 },
    { name: m2.file, sha256: m2.sha256 },
  ];
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_SCHEMA, pre0003)).toBe("outbox-1");
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_AGGREGATE_SCHEMA, pre0003)).toBe("outbox-1");

  const allApplied = [...pre0003, { name: `sql/${m3.file}`, sha256: m3.sha256 }];
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_SCHEMA, allApplied)).toBe("outbox-1");
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_AGGREGATE_SCHEMA, allApplied)).toBe("outbox-3");

  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_AGGREGATE_SCHEMA, [
    ...pre0003,
    { name: m3.file, sha256: "0".repeat(64) },
  ])).toBe("outbox-1");
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_AGGREGATE_SCHEMA, [
    { name: m1.file, sha256: m1.sha256 },
    { name: m2.file, sha256: "f".repeat(64) },
    { name: m3.file, sha256: m3.sha256 },
  ])).toBeNull();
  expect(resolvePostgresOutboxSchemaVersion(POSTGRES_OUTBOX_SCHEMA, [])).toBeNull();
});
