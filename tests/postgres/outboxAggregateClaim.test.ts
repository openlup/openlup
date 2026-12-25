import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildOutboxEnqueue,
  runImmediateAggregateDrain,
  runOutboxDispatchWorker,
  uniqueRegistry,
  type OutboxDispatchConfig,
  type OutboxHandler,
} from "@openlup/outbox";
import { createPostgresOutboxStore, createPostgresAggregateOutboxStore } from "@openlup/outbox/postgres";
import type { SqlExecutor } from "@openlup/core/readiness";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedAdminPostgresStartupOptions,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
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

const BASE_CONFIG: OutboxDispatchConfig = {
  batchSize: 5,
  maxAttempts: 8,
  visibilitySeconds: 300,
  backoffBaseSeconds: 60,
  backoffCapSeconds: 3600,
  snoozeSeconds: 300,
  maxSnoozes: 48,
  softBudgetMs: 40_000,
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

for (const generation of ["legacy", "qualified-v2"] as const) {
  describe(`outbox aggregate claim: ${generation}`, () => {
    let container: PostgresContainer | undefined;
    let brokerLease: PgTemplateLease | null = null;
    let admin: Pool;
    let runtime: Pool;
    let concurrentWorkerPool: Pool;

    beforeAll(async () => {
      brokerLease = await tryLeaseTemplateDatabase(generation, `outbox-agg-${generation}`);
      let runtimeUrl: string;
      if (brokerLease) {
        admin = new Pool({ connectionString: brokerLease.ownerUrl });
        runtimeUrl = generation === "qualified-v2" ? brokerLease.runtimeUrl : brokerLease.ownerUrl;
      } else {
        container = await runPostgresContainer({ name: `outbox-agg-${generation}-${process.pid}`, password: PASSWORD });
        if (!(await waitForPostgresTcpReady(container.connectionString))) {
          throw new Error("Outbox aggregate claim PostgreSQL unavailable");
        }
        admin = new Pool({ connectionString: container.connectionString });
        let installation: PlatformPostgresInstallation = { generation: "legacy" };
        if (generation === "qualified-v2") {
          for (const role of ["outbox_agg_runtime", "outbox_agg_restore"]) {
            await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`);
          }
          installation = {
            generation,
            roleMode: "installer-managed",
            bootstrapLogin: "postgres",
            migrationLogin: "postgres",
            runtimeLogin: "outbox_agg_runtime",
            restoreLogin: "outbox_agg_restore",
          };
        }
        await install(container.connectionString, installation);
        const endpoint = new URL(container.connectionString);
        if (generation === "qualified-v2") {
          endpoint.username = "outbox_agg_runtime";
          endpoint.password = PASSWORD;
        }
        runtimeUrl = endpoint.toString();
      }
      runtime = new Pool({ connectionString: runtimeUrl });
      concurrentWorkerPool = new Pool({ connectionString: runtimeUrl });
      if (generation === "qualified-v2") {
        const privs = (await runtime.query("SELECT rolsuper OR rolbypassrls AS elevated FROM pg_roles WHERE rolname = current_user")).rows[0];
        expect(privs.elevated).toBe(false);
      }
    }, postgresSetupTimeoutMs);

    afterAll(async () => {
      const lease = brokerLease;
      brokerLease = null;
      await closeLeasedPostgres(container, [concurrentWorkerPool, runtime, admin], lease);
    }, postgresTeardownTimeoutMs);

    beforeEach(async () => {
      await admin.query("DELETE FROM public.outbox_events; DELETE FROM public.outbox_dormant_event_types;");
    });

    async function seedEvent(input: {
      aggregateType?: string;
      aggregateId: string;
      eventType: string;
      key: string;
      createdOffsetSeconds?: number;
      attempts?: number;
    }): Promise<string> {
      const q = buildOutboxEnqueue({
        aggregateType: input.aggregateType ?? "order",
        aggregateId: input.aggregateId,
        eventType: input.eventType,
        idempotencyKey: input.key,
        payload: { key: input.key },
      });
      const res = await admin.query<{ id: string }>(q.text, [...q.values]);
      const id = res.rows[0]!.id;
      if (input.createdOffsetSeconds !== undefined || input.attempts !== undefined) {
        await admin.query(
          `UPDATE public.outbox_events
              SET created_at = now() + make_interval(secs => $2),
                  attempts = COALESCE($3, attempts)
            WHERE id = $1`,
          [id, input.createdOffsetSeconds ?? 0, input.attempts ?? null],
        );
      }
      return id;
    }

    it("isolates target aggregate and preserves unknown-prior vs dormant/known ordering barriers", async () => {
      const aggA = randomUUID();
      const aggB = randomUUID();
      const store = createPostgresAggregateOutboxStore(runtime);

      const unknownPriorId = await seedEvent({ aggregateId: aggA, eventType: "order.unknown_prior", key: "a-0", createdOffsetSeconds: -40 });
      const aEmailId = await seedEvent({ aggregateId: aggA, eventType: "order.email", key: "a-1", createdOffsetSeconds: -30 });
      const aDisabledId = await seedEvent({ aggregateId: aggA, eventType: "order.disabled_known", key: "a-2", createdOffsetSeconds: -20 });
      const aFulfillmentId = await seedEvent({ aggregateId: aggA, eventType: "order.fulfillment", key: "a-3", createdOffsetSeconds: -10 });
      const bEmailId = await seedEvent({ aggregateId: aggB, eventType: "order.email", key: "b-1", createdOffsetSeconds: -35 });

      const seenA: string[] = [];
      const makeHandler = (eventType: string): OutboxHandler => ({
        eventType,
        timeoutMs: 5_000,
        async handle(row) {
          seenA.push(row.id);
          return { kind: "processed", detail: { handledBy: "immediate" } };
        },
      });
      const registry = uniqueRegistry([makeHandler("order.email"), makeHandler("order.fulfillment")]);
      const knownEventTypes = ["order.email", "order.fulfillment", "order.disabled_known"];

      const blocked = await runImmediateAggregateDrain({
        store,
        registry,
        aggregateType: "order",
        aggregateId: aggA,
        config: BASE_CONFIG,
        knownEventTypes,
      });
      expect(blocked).toMatchObject({ ok: true, claimed: 0, processed: 0, skipped: false, admissionChecked: false });
      expect(seenA).toEqual([]);

      await admin.query(
        "INSERT INTO public.outbox_dormant_event_types (event_type, owner, reason) VALUES ('order.unknown_prior', 'test', 'retired type')",
      );

      const drained = await runImmediateAggregateDrain({
        store,
        registry,
        aggregateType: "order",
        aggregateId: aggA,
        config: BASE_CONFIG,
        knownEventTypes,
      });
      expect(drained).toMatchObject({ ok: true, claimed: 2, processed: 2, skipped: false, admissionChecked: false });
      expect(seenA).toEqual([aEmailId, aFulfillmentId]);

      const rows = (await admin.query<{ id: string; status: string; metadata: Record<string, unknown> }>(
        "SELECT id, status, metadata FROM public.outbox_events WHERE id = ANY ($1::uuid[])",
        [[unknownPriorId, aEmailId, aDisabledId, aFulfillmentId, bEmailId]],
      )).rows;
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(unknownPriorId)?.status).toBe("pending");
      expect(byId.get(aEmailId)?.status).toBe("processed");
      expect(byId.get(aEmailId)?.metadata?.claimScope).toBe("aggregate_immediate");
      expect(byId.get(aDisabledId)?.status).toBe("pending");
      expect(byId.get(aFulfillmentId)?.status).toBe("processed");
      expect(byId.get(bEmailId)?.status).toBe("pending");
    });

    it("preserves exact aggregateType matching so whitespace mismatches never claim or discard sibling 'order' rows", async () => {
      const sharedId = randomUUID();
      const readyOrderId = await seedEvent({
        aggregateType: "order",
        aggregateId: sharedId,
        eventType: "order.email",
        key: "sibling-ready",
        createdOffsetSeconds: -30,
      });
      const exhaustedOrderId = await seedEvent({
        aggregateType: "order",
        aggregateId: sharedId,
        eventType: "order.email",
        key: "sibling-exhausted",
        createdOffsetSeconds: -20,
        attempts: 8,
      });
      const spacedOrderId = await seedEvent({
        aggregateType: " order ",
        aggregateId: sharedId,
        eventType: "order.email",
        key: "spaced-ready",
        createdOffsetSeconds: -10,
      });

      const handled: string[] = [];
      const registry = uniqueRegistry([{
        eventType: "order.email",
        timeoutMs: 5_000,
        async handle(row) {
          handled.push(row.id);
          return { kind: "processed" };
        },
      }]);

      const store = createPostgresAggregateOutboxStore(runtime);
      const res = await runImmediateAggregateDrain({
        store,
        registry,
        aggregateType: " order ",
        aggregateId: sharedId,
        config: BASE_CONFIG,
      });

      expect(res).toMatchObject({ ok: true, claimed: 1, processed: 1, admissionChecked: false, admissionChecks: 0 });
      expect(handled).toEqual([spacedOrderId]);

      const rows = (await admin.query<{ id: string; aggregate_type: string; status: string; attempts: number; metadata: Record<string, unknown> }>(
        "SELECT id, aggregate_type, status, attempts, metadata FROM public.outbox_events WHERE id = ANY ($1::uuid[])",
        [[readyOrderId, exhaustedOrderId, spacedOrderId]],
      )).rows;
      const byId = new Map(rows.map((r) => [r.id, r]));
      expect(byId.get(readyOrderId)).toMatchObject({ aggregate_type: "order", status: "pending", attempts: 0, metadata: {} });
      expect(byId.get(exhaustedOrderId)).toMatchObject({ aggregate_type: "order", status: "pending", attempts: 8, metadata: {} });
      expect(byId.get(spacedOrderId)).toMatchObject({ aggregate_type: " order ", status: "processed", attempts: 1 });
    });

    it("reclaims a lost acknowledgement without duplicating a consumer effect or overtaking the first event", async () => {
      const order = randomUUID();
      const first = await seedEvent({ aggregateId: order, eventType: "order.email", key: "first", createdOffsetSeconds: -30 });
      const follower = await seedEvent({ aggregateId: order, eventType: "order.email", key: "next", createdOffsetSeconds: -20 });
      const other = await seedEvent({ aggregateId: randomUUID(), eventType: "order.email", key: "other", createdOffsetSeconds: -10 });
      const immediate = createPostgresAggregateOutboxStore(runtime);
      const worker = createPostgresOutboxStore(concurrentWorkerPool);
      const batch = { ...BASE_CONFIG, eventTypes: ["order.email"] };
      const scope = { ...batch, aggregateType: "order", aggregateId: order };
      const original = await immediate.claimAggregateBatch(scope);
      expect(original).toMatchObject([{ id: first, attempts: 1 }]);

      // The consumer commits its own enqueue before the dispatcher can acknowledge delivery.
      const consume = async (row: typeof original[number]) => {
        const insert = buildOutboxEnqueue({
          aggregateType: "message", aggregateId: row.aggregate_id, eventType: "message.queued",
          idempotencyKey: row.idempotency_key, payload: { source: row.id },
        });
        return (await admin.query(insert.text, [...insert.values])).rowCount;
      };
      expect(await consume(original[0]!)).toBe(1);
      const independent = await worker.claimBatch(batch);
      expect(independent).toMatchObject([{ id: other, attempts: 1 }]);
      expect(await worker.markProcessed({ eventId: other, claimToken: String(independent[0]!.metadata.claimToken) }))
        .toEqual({ applied: true });

      await admin.query("UPDATE public.outbox_events SET available_at=now()-interval '1 second' WHERE id=$1", [first]);
      const reclaimed = await worker.claimBatch(batch);
      expect(reclaimed).toMatchObject([{ id: first, attempts: 2, idempotency_key: "first" }]);
      expect(original[0]!.metadata.claimToken).toEqual(expect.any(String));
      expect(reclaimed[0]!.metadata.claimToken).not.toEqual(original[0]!.metadata.claimToken);
      expect(await immediate.markProcessed({ eventId: first, claimToken: String(original[0]!.metadata.claimToken) }))
        .toEqual({ applied: false });
      expect(await immediate.claimAggregateBatch(scope)).toEqual([]);
      expect(await consume(reclaimed[0]!)).toBe(0);
      expect(await worker.markProcessed({ eventId: first, claimToken: String(reclaimed[0]!.metadata.claimToken) }))
        .toEqual({ applied: true });
      expect(await immediate.claimAggregateBatch(scope)).toMatchObject([{ id: follower, attempts: 1 }]);
      expect((await admin.query("SELECT payload FROM public.outbox_events WHERE event_type='message.queued'")).rows)
        .toEqual([{ payload: { source: first } }]);
    });

    it("produces strictly disjoint claims alongside a concurrent global dispatch worker", async () => {
      const aggA = randomUUID();
      const aggB = randomUUID();
      const allAIds: string[] = [];
      const allBIds: string[] = [];

      for (let i = 0; i < 6; i += 1) {
        allAIds.push(await seedEvent({
          aggregateId: aggA,
          eventType: "order.email",
          key: `concurrent-a-${i}`,
          createdOffsetSeconds: -60 + i,
        }));
      }
      for (let i = 0; i < 4; i += 1) {
        allBIds.push(await seedEvent({
          aggregateId: aggB,
          eventType: "order.email",
          key: `concurrent-b-${i}`,
          createdOffsetSeconds: -60 + i,
        }));
      }

      const immediateHandled: string[] = [];
      const workerHandled: string[] = [];
      const immediateHandler: OutboxHandler = {
        eventType: "order.email",
        timeoutMs: 5_000,
        async handle(row) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          immediateHandled.push(row.id);
          return { kind: "processed" };
        },
      };
      const workerHandler: OutboxHandler = {
        eventType: "order.email",
        timeoutMs: 5_000,
        async handle(row) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          workerHandled.push(row.id);
          return { kind: "processed" };
        },
      };

      const [immRes, workerRes] = await Promise.all([
        runImmediateAggregateDrain({
          store: createPostgresAggregateOutboxStore(runtime),
          registry: uniqueRegistry([immediateHandler]),
          aggregateType: "order",
          aggregateId: aggA,
          config: { ...BASE_CONFIG, batchSize: 5 },
        }),
        runOutboxDispatchWorker({
          store: createPostgresOutboxStore(concurrentWorkerPool),
          registry: uniqueRegistry([workerHandler]),
          config: { ...BASE_CONFIG, batchSize: 1 },
        }),
      ]);

      expect(immRes.processed + workerRes.processed).toBe(10);
      expect(immediateHandled.every((id) => allAIds.includes(id))).toBe(true);
      expect(immediateHandled.some((id) => allBIds.includes(id))).toBe(false);
      const immediateSet = new Set(immediateHandled);
      expect(workerHandled.some((id) => immediateSet.has(id))).toBe(false);
      expect(new Set([...immediateHandled, ...workerHandled]).size).toBe(10);
    });

    it("enforces atomic single-tx admission and batch claim across both two-connection pause commit orders", async () => {
      await admin.query(`
        CREATE TABLE IF NOT EXISTS public.test_immediate_gate (
          job_key text PRIMARY KEY,
          paused boolean NOT NULL DEFAULT false
        );
        GRANT SELECT, UPDATE ON public.test_immediate_gate TO PUBLIC;
      `);
      await admin.query(`
        INSERT INTO public.test_immediate_gate (job_key, paused)
        VALUES ('immediate', false)
        ON CONFLICT (job_key) DO UPDATE SET paused = false
      `);

      const runTx = async <T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> => {
        const client = await runtime.connect();
        try {
          await client.query("BEGIN");
          const out = await fn(client);
          await client.query("COMMIT");
          return out;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => undefined);
          throw err;
        } finally {
          client.release();
        }
      };

      // Case 1: pause commits before admission query starts -> 0 claimed, 0 attempts, 0 handlers.
      const aggPauseFirst = randomUUID();
      const rowPauseFirst = await seedEvent({ aggregateId: aggPauseFirst, eventType: "order.email", key: "race-pause-first", createdOffsetSeconds: -10 });
      let signaledPauseFirst = false;
      const pauseFirstEffects: string[] = [];
      const storePauseFirst = createPostgresAggregateOutboxStore(runtime, {
        withTransaction: runTx,
        checkAdmission: async (tx) => {
          if (!signaledPauseFirst) {
            signaledPauseFirst = true;
            await admin.query("UPDATE public.test_immediate_gate SET paused = true WHERE job_key = 'immediate'");
          }
          const { rows } = await tx.query<{ paused: boolean }>(
            "SELECT paused FROM public.test_immediate_gate WHERE job_key = 'immediate' FOR SHARE",
          );
          return rows[0]?.paused ? { allowed: false, reason: "job_paused" } : { allowed: true };
        },
      });
      const resPauseFirst = await runImmediateAggregateDrain({
        store: storePauseFirst,
        registry: uniqueRegistry([{
          eventType: "order.email",
          timeoutMs: 5_000,
          async handle(row) {
            pauseFirstEffects.push(row.id);
            return { kind: "processed" };
          },
        }]),
        aggregateType: "order",
        aggregateId: aggPauseFirst,
        config: { ...BASE_CONFIG, batchSize: 1 },
      });
      expect(pauseFirstEffects).toEqual([]);
      expect(resPauseFirst).toMatchObject({
        ok: true,
        skipped: true,
        batches: 0,
        claimed: 0,
        processed: 0,
        admissionChecked: true,
        admissionChecks: 1,
        admissionReason: "job_paused",
      });
      expect((await admin.query<{ status: string; attempts: number }>(
        "SELECT status, attempts FROM public.outbox_events WHERE id = $1",
        [rowPauseFirst],
      )).rows[0]).toEqual({ status: "pending", attempts: 0 });

      // Case 2: claim transaction holds FOR SHARE first; concurrent pause UPDATE blocks until batch 1 commits, then stops batch 2.
      await admin.query("UPDATE public.test_immediate_gate SET paused = false WHERE job_key = 'immediate'");
      const aggClaimFirst = randomUUID();
      const firstId = await seedEvent({ aggregateId: aggClaimFirst, eventType: "order.email", key: "race-claim-1", createdOffsetSeconds: -20 });
      const secondId = await seedEvent({ aggregateId: aggClaimFirst, eventType: "order.email", key: "race-claim-2", createdOffsetSeconds: -10 });

      let pauseWriterPromise: Promise<unknown> | undefined;
      let txCount = 0;
      const storeClaimFirst = createPostgresAggregateOutboxStore(runtime, {
        withTransaction: runTx,
        checkAdmission: async (tx) => {
          txCount += 1;
          const { rows } = await tx.query<{ paused: boolean }>(
            "SELECT paused FROM public.test_immediate_gate WHERE job_key = 'immediate' FOR SHARE",
          );
          if (txCount === 1) {
            pauseWriterPromise = admin.query("UPDATE public.test_immediate_gate SET paused = true WHERE job_key = 'immediate'");
            await new Promise((r) => setTimeout(r, 25));
          }
          return rows[0]?.paused ? { allowed: false, reason: "job_paused" } : { allowed: true };
        },
      });
      const resClaimFirst = await runImmediateAggregateDrain({
        store: storeClaimFirst,
        registry: uniqueRegistry([{
          eventType: "order.email",
          timeoutMs: 5_000,
          async handle() {
            await pauseWriterPromise;
            return { kind: "processed" };
          },
        }]),
        aggregateType: "order",
        aggregateId: aggClaimFirst,
        config: { ...BASE_CONFIG, batchSize: 1 },
      });
      await pauseWriterPromise;

      expect(resClaimFirst).toMatchObject({
        ok: true,
        batches: 1,
        claimed: 1,
        processed: 1,
        skipped: false,
        admissionChecked: true,
        admissionChecks: 2,
        admissionReason: "job_paused",
      });
      const states = (await admin.query<{ id: string; status: string; attempts: number }>(
        "SELECT id, status, attempts FROM public.outbox_events WHERE id = ANY ($1::uuid[]) ORDER BY created_at",
        [[firstId, secondId]],
      )).rows;
      expect(states).toEqual([
        { id: firstId, status: "processed", attempts: 1 },
        { id: secondId, status: "pending", attempts: 0 },
      ]);
      await admin.query("DROP TABLE IF EXISTS public.test_immediate_gate");
    });

    it("discards exhausted rows and refuses invalid aggregate scope, allowlist (22023), or 6-arg overload (42883)", async () => {
      const aggA = randomUUID();
      const exhaustedId = await seedEvent({
        aggregateId: aggA,
        eventType: "order.email",
        key: "exhausted-1",
        attempts: 8,
      });

      const store = createPostgresAggregateOutboxStore(runtime);
      const claimed = await store.claimAggregateBatch({
        aggregateType: "order",
        aggregateId: aggA,
        eventTypes: ["order.email"],
        knownEventTypes: ["order.email"],
        batchSize: 5,
        visibilitySeconds: 300,
        maxAttempts: 8,
      });
      expect(claimed).toEqual([]);

      const discarded = (await admin.query<{ status: string; error: string; metadata: Record<string, unknown> }>(
        "SELECT status, error, metadata FROM public.outbox_events WHERE id = $1",
        [exhaustedId],
      )).rows[0]!;
      expect(discarded.status).toBe("discarded");
      expect(discarded.error).toContain("max_attempts_exhausted_at_aggregate_claim");
      expect(discarded.metadata?.discardReason).toBe("max_attempts");

      await expect(runtime.query(
        "SELECT * FROM public.outbox_claim_aggregate_batch('   ', $1::uuid, ARRAY['order.email'])",
        [aggA],
      )).rejects.toMatchObject({ code: "22023", message: expect.stringContaining("outbox_claim_aggregate_scope_required") });

      await expect(runtime.query(
        "SELECT * FROM public.outbox_claim_aggregate_batch('order', $1::uuid, ARRAY[]::text[])",
        [aggA],
      )).rejects.toMatchObject({ code: "22023", message: expect.stringContaining("outbox_claim_allowlist_required") });

      // Simulate legacy 6-arg overload in a rolled-back transaction: adapter fails closed with SQLSTATE 42883.
      const overloadClient = await admin.connect();
      try {
        await overloadClient.query("BEGIN");
        await overloadClient.query("DROP FUNCTION public.outbox_claim_aggregate_batch(text, uuid, text[], text[], integer, integer, integer)");
        await overloadClient.query(`
          CREATE FUNCTION public.outbox_claim_aggregate_batch(
            text, uuid, text[], integer, integer, integer
          ) RETURNS SETOF public.outbox_events LANGUAGE sql AS $$
            SELECT * FROM public.outbox_events WHERE false;
          $$;
        `);
        await expect(createPostgresAggregateOutboxStore(overloadClient).claimAggregateBatch({
          aggregateType: "order",
          aggregateId: aggA,
          eventTypes: ["order.email"],
          knownEventTypes: ["order.email"],
          batchSize: 5,
          visibilitySeconds: 300,
          maxAttempts: 8,
        })).rejects.toMatchObject({ code: "42883" });
      } finally {
        await overloadClient.query("ROLLBACK").catch(() => undefined);
        overloadClient.release();
      }
    });
  });
}
