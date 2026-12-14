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
import { createPostgresOutboxStore } from "@openlup/outbox/postgres";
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
      const store = createPostgresOutboxStore(runtime);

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
          store: createPostgresOutboxStore(runtime),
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

    it("stops cleanly between batches when checkBatchAdmission turns false", async () => {
      const aggA = randomUUID();
      const firstId = await seedEvent({ aggregateId: aggA, eventType: "order.email", key: "pause-1", createdOffsetSeconds: -20 });
      const secondId = await seedEvent({ aggregateId: aggA, eventType: "order.email", key: "pause-2", createdOffsetSeconds: -10 });

      let checks = 0;
      const res = await runImmediateAggregateDrain({
        store: createPostgresOutboxStore(runtime),
        registry: uniqueRegistry([{
          eventType: "order.email",
          timeoutMs: 5_000,
          async handle() { return { kind: "processed" }; },
        }]),
        aggregateType: "order",
        aggregateId: aggA,
        config: { ...BASE_CONFIG, batchSize: 1 },
        checkBatchAdmission: async () => {
          checks += 1;
          return checks === 1 ? { allowed: true } : { allowed: false, reason: "job_paused" };
        },
      });

      expect(checks).toBe(2);
      expect(res).toMatchObject({
        ok: true,
        batches: 1,
        claimed: 1,
        processed: 1,
        skipped: false,
        admissionChecked: true,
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
    });

    it("discards exhausted rows and refuses invalid aggregate scope or allowlist with SQLSTATE 22023", async () => {
      const aggA = randomUUID();
      const exhaustedId = await seedEvent({
        aggregateId: aggA,
        eventType: "order.email",
        key: "exhausted-1",
        attempts: 8,
      });

      const store = createPostgresOutboxStore(runtime);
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
    });
  });
}
