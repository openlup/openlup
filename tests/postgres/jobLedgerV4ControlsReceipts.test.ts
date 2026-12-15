import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  applyManagedJobConfig,
  applyPostgresJobConfig,
  computeJobConfigPatchDigest,
  createManagedJobRunV3Calls,
  createManagedJobRunV4Calls,
  createPostgresPlatformJobRunLedger,
  readManagedJobConfig,
  readManagedJobConfigReceipt,
  readPostgresJobConfig,
  readPostgresJobConfigReceipt,
  type PlatformJobSupabaseClient,
} from "@openlup/platform/job-ledger";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
import { runManagedCompatPostgres } from "../helpers/managedCompatPostgres.js";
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

const nativeLedgerOpts = {
  releaseCorrelation: () => ({ releaseSha: "test-sha" }),
  defaultFailureReason: "failed",
};

for (const generation of ["legacy", "qualified-v2"] as const) {
  describe(`job-ledger v4 controls, pause, TTL config, and receipts: ${generation}`, () => {
    let container: PostgresContainer | undefined;
    let brokerLease: PgTemplateLease | null = null;
    let owner: Pool;
    let runtime: Pool;
    let runtimePeer: Pool;

    beforeAll(async () => {
      brokerLease = await tryLeaseTemplateDatabase(generation, `job-v4-${generation}`);
      let runtimeUrl: string;
      if (brokerLease) {
        owner = new Pool({ connectionString: brokerLease.ownerUrl });
        runtimeUrl = generation === "qualified-v2" ? brokerLease.runtimeUrl : brokerLease.ownerUrl;
      } else {
        container = await runPostgresContainer({ name: `job-v4-${generation}-${process.pid}`, password: PASSWORD });
        if (!(await waitForPostgresTcpReady(container.connectionString))) {
          throw new Error("Job v4 PostgreSQL unavailable");
        }
        owner = new Pool({ connectionString: container.connectionString });
        let installation: PlatformPostgresInstallation = { generation: "legacy" };
        if (generation === "qualified-v2") {
          for (const role of ["job_v4_runtime", "job_v4_restore"]) {
            await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`);
          }
          installation = {
            generation,
            roleMode: "installer-managed",
            bootstrapLogin: "postgres",
            migrationLogin: "postgres",
            runtimeLogin: "job_v4_runtime",
            restoreLogin: "job_v4_restore",
          };
        }
        const installPool = new Pool({
          connectionString: container.connectionString,
          options: installation.generation === "qualified-v2" ? qualifiedPostgresStartupOptions(installation) : undefined,
        });
        try {
          await createPlatformPostgresMigrationRunner(
            { connectionString: container.connectionString },
            { installation, poolFactory: () => installPool },
          ).apply();
        } finally {
          await installPool.end();
        }
        const endpoint = new URL(container.connectionString);
        if (generation === "qualified-v2") {
          endpoint.username = "job_v4_runtime";
          endpoint.password = PASSWORD;
        }
        runtimeUrl = endpoint.toString();
      }
      runtime = new Pool({ connectionString: runtimeUrl, max: 4 });
      runtimePeer = new Pool({ connectionString: runtimeUrl, max: 4 });
    }, postgresSetupTimeoutMs);

    afterAll(async () => {
      const lease = brokerLease;
      brokerLease = null;
      await closeLeasedPostgres(container, [runtimePeer, runtime, owner], lease);
    }, postgresTeardownTimeoutMs);

    beforeEach(async () => {
      await owner.query("DELETE FROM public.platform_job_config_receipts; DELETE FROM public.platform_job_runs; DELETE FROM public.platform_job_controls;");
    });

    it("interleaves old v3 clients with new v4 clients, enforces pause/TTL/min-interval/receipts, and protects unconfigured jobs", async () => {
      if (generation === "qualified-v2") {
        await expect(runtime.query("SELECT * FROM public.platform_job_config_receipts")).rejects.toMatchObject({ code: "42501" });
        await expect(
          runtime.query(
            "INSERT INTO public.platform_job_config_receipts (job_name, idempotency_key, payload_digest, expected_revision, resulting_revision, executor_operator_id, approved_by_ref, applied_patch, resulting_state) VALUES ('x','idem-1234',repeat('a',64),1,2,'op','app','{}','{}')",
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }

      const v3Ledger = createPostgresPlatformJobRunLedger(runtime, nativeLedgerOpts);
      const v4Ledger = createPostgresPlatformJobRunLedger(runtime, { ...nativeLedgerOpts, protocol: "v4" });

      // Fail closed on unconfigured v4 control row (protects pre-existing channel-order-pull seeds)
      await owner.query(
        "INSERT INTO public.platform_job_controls (job_name, enabled, active_driver) VALUES ('channel-order-pull', true, 'scheduler') ON CONFLICT (job_name) DO NOTHING",
      );
      await expect(
        v4Ledger.claimJobRun("channel-order-pull", { triggerKind: "scheduler", invocationSource: "cron" }, 60),
      ).rejects.toThrow("platform_job_v4_control_not_configured");

      // Old v3 client runs before AND after schema upgrade, stamping config_revision
      const preV3 = await v3Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(preV3.acquired).toBe(true);
      await expect(
        v3Ledger.finishJobRun("outbox-dispatch", preV3.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
          checked: 1,
          updated: 1,
          failures: 0,
          skipped: false,
        }),
      ).resolves.toBe(true);
      const preRow = await owner.query("SELECT config_revision FROM public.platform_job_runs WHERE id = $1", [preV3.runId]);
      expect(preRow.rows[0].config_revision).toBe(1);

      // Concurrent duplicate apply on two independent connections -> single revision bump (applied + replayed)
      const patch = {
        allowedTriggerKinds: ["worker", "scheduler", "operator"] as const,
        baseRuntimeConfig: { batchSize: 10, maxEventsPerRun: 50 },
        overrideRuntimeConfig: { batchSize: 4 },
        overrideExpiresAt: "2099-01-01T00:00:00.000Z",
        minIntervalSeconds: 60,
      };
      const digest = computeJobConfigPatchDigest(patch);
      const [resA, resB] = await Promise.all([
        applyPostgresJobConfig(runtime, {
          jobName: "outbox-dispatch",
          expectedRevision: 1,
          idempotencyKey: "idem-concurrent-native-1",
          patch,
          executorOperatorId: "op-exec-1",
          approvedByRef: "approval-native-1",
          expectedDigest: digest,
        }),
        applyPostgresJobConfig(runtimePeer, {
          jobName: "outbox-dispatch",
          expectedRevision: 1,
          idempotencyKey: "idem-concurrent-native-1",
          patch,
          executorOperatorId: "op-exec-1",
          approvedByRef: "approval-native-1",
          expectedDigest: digest,
        }),
      ]);
      expect([resA.outcome, resB.outcome].sort()).toEqual(["applied", "replayed"]);
      expect(resA.resultingRevision).toBe(2);
      expect(resB.resultingRevision).toBe(2);

      // Stale expectedRevision + same idempotencyKey replays safely; digest mismatch or stale new key conflicts
      const staleReplay = await applyPostgresJobConfig(runtime, {
        jobName: "outbox-dispatch",
        expectedRevision: 1,
        idempotencyKey: "idem-concurrent-native-1",
        patch,
        executorOperatorId: "op-exec-1",
        approvedByRef: "approval-native-1",
      });
      expect(staleReplay.replayed).toBe(true);
      await expect(
        applyPostgresJobConfig(runtime, {
          jobName: "outbox-dispatch",
          expectedRevision: 2,
          idempotencyKey: "idem-concurrent-native-1",
          patch: { enabled: false },
          executorOperatorId: "op-exec-1",
          approvedByRef: "approval-native-1",
        }),
      ).rejects.toThrow("platform_job_config_idempotency_conflict");
      await expect(
        applyPostgresJobConfig(runtime, {
          jobName: "outbox-dispatch",
          expectedRevision: 1,
          idempotencyKey: "idem-stale-0001",
          patch: { enabled: false },
          executorOperatorId: "op-exec-1",
          approvedByRef: "approval-native-1",
        }),
      ).rejects.toThrow("platform_job_config_revision_conflict");

      // v4 claim gets shallow-merged base + override and config_revision 2 (after backdating prior v3 run past minIntervalSeconds)
      await owner.query("UPDATE public.platform_job_runs SET started_at = now() - interval '120 seconds' WHERE id = $1", [preV3.runId]);
      const cfgNow = await readPostgresJobConfig(runtime, "outbox-dispatch");
      expect(cfgNow[0]?.effectiveRuntimeConfig).toEqual({ batchSize: 4, maxEventsPerRun: 50 });

      const v4Claim = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(v4Claim).toMatchObject({
        acquired: true,
        runtimeConfig: { batchSize: 4, maxEventsPerRun: 50 },
        configRevision: 2,
      });
      await v4Ledger.finishJobRun("outbox-dispatch", v4Claim.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
        checked: 2,
        updated: 2,
        failures: 0,
        skipped: false,
      });
      await owner.query("UPDATE public.platform_job_runs SET started_at = now() - interval '120 seconds' WHERE id = $1", [v4Claim.runId]);

      // Pause blocks old v3 client AND v4 worker, while v4 operator overridePause succeeds and non-operator overridePause rejects
      await applyPostgresJobConfig(runtime, {
        jobName: "outbox-dispatch",
        expectedRevision: 2,
        idempotencyKey: "idem-pause-native-2",
        patch: { pausedUntil: "2099-01-01T00:00:00.000Z" },
        executorOperatorId: "op-exec-1",
        approvedByRef: "approval-native-2",
      });
      const pausedV3 = await v3Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(pausedV3).toMatchObject({ acquired: false, reason: "job_paused" });
      const pausedV4 = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(pausedV4).toMatchObject({ acquired: false, reason: "job_paused", configRevision: 3 });
      await expect(
        v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60, { overridePause: true }),
      ).rejects.toThrow("platform_job_override_pause_requires_operator");

      const overrideOp = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "operator", invocationSource: "manual_admin" }, 60, {
        overridePause: true,
      });
      expect(overrideOp.acquired).toBe(true);
      await v4Ledger.finishJobRun("outbox-dispatch", overrideOp.runId!, { triggerKind: "operator", invocationSource: "manual_admin" }, "success", {
        checked: 0,
        updated: 0,
        failures: 0,
        skipped: false,
      });
      await owner.query("UPDATE public.platform_job_runs SET started_at = now() - interval '120 seconds' WHERE id = $1", [overrideOp.runId]);

      // code_locked beats forceCritical = true
      await applyPostgresJobConfig(runtime, {
        jobName: "outbox-dispatch",
        expectedRevision: 3,
        idempotencyKey: "idem-lock-native-3",
        patch: { codeLocked: true, pausedUntil: null },
        executorOperatorId: "op-exec-1",
        approvedByRef: "approval-native-3",
      });
      await expect(
        applyPostgresJobConfig(runtime, {
          jobName: "outbox-dispatch",
          expectedRevision: 4,
          idempotencyKey: "idem-force-after-lock",
          patch: { pausedUntil: "2099-01-01T00:00:00.000Z" },
          executorOperatorId: "op-exec-1",
          approvedByRef: "approval-native-4",
          forceCritical: true,
        }),
      ).rejects.toThrow("platform_job_config_code_locked");

      // Expired override reverts to baseRuntimeConfig (NOT {}) on read and claim, and skipped runs do not advance min_interval
      await owner.query("UPDATE public.platform_job_controls SET override_expires_at = '2000-01-01T00:00:00.000Z' WHERE job_name = 'outbox-dispatch'");
      const cfgExpired = await readPostgresJobConfig(runtime, "outbox-dispatch");
      expect(cfgExpired[0]?.effectiveRuntimeConfig).toEqual({ batchSize: 10, maxEventsPerRun: 50 });

      const v4AfterExpiry = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(v4AfterExpiry).toMatchObject({
        acquired: true,
        runtimeConfig: { batchSize: 10, maxEventsPerRun: 50 },
        overrideExpiresAt: null,
        configRevision: 4,
      });
      await v4Ledger.finishJobRun("outbox-dispatch", v4AfterExpiry.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
        checked: 1,
        updated: 1,
        failures: 0,
        skipped: false,
      });

      const rateLimited = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(rateLimited).toMatchObject({ acquired: false, reason: "min_interval_not_elapsed" });

      // Old v3 client continues working post-v4 upgrade with stamped config_revision
      const postV3 = await v3Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
      expect(postV3.acquired).toBe(true);
      await v3Ledger.finishJobRun("outbox-dispatch", postV3.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
        checked: 0,
        updated: 0,
        failures: 0,
        skipped: false,
      });

      const receipt = await readPostgresJobConfigReceipt(runtime, "outbox-dispatch", "idem-concurrent-native-1");
      expect(receipt?.resultingRevision).toBe(2);
    });
  });
}

describe("managed SQL job-ledger v4 parity @managedCompat", () => {
  let container: PostgresContainer | undefined;
  let adminPool: Pool;
  let ownerPool: Pool;
  let runtimePool: Pool;

  beforeAll(async () => {
    container = await runManagedCompatPostgres({ name: `managed-job-v4-${process.pid}`, password: PASSWORD });
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    adminPool = new Pool({ connectionString: container.connectionString.replace("postgres://postgres:", "postgres://supabase_admin:"), max: 2 });
    const db = await adminPool.connect();
    try {
      await db.query(readFileSync("scripts/public-reference/subscription-prereqs.sql", "utf8"));
      for (const role of ["postgres", "supabase_admin"]) {
        for (const scope of ["", " IN SCHEMA public"]) {
          for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
            await db.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE ALL ON ${kind} FROM PUBLIC, anon, authenticated, service_role`);
          }
        }
      }
      await db.query("SET ROLE postgres");
      const migDir = "supabase/migrations";
      await db.query(readFileSync(join(migDir, "00000000000000_platform_schema_baseline.sql"), "utf8").replace(/^\\(?:un)?restrict [A-Za-z0-9]+\r?$/gmu, ""));
      for (const name of readdirSync(migDir).filter((f) => f.endsWith(".sql") && f !== "00000000000000_platform_schema_baseline.sql").sort()) {
        await db.query(readFileSync(join(migDir, name), "utf8"));
      }
      await db.query(`CREATE ROLE managed_service LOGIN PASSWORD '${PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`);
      await db.query("GRANT service_role TO managed_service");
    } finally {
      db.release();
    }
    ownerPool = new Pool({ connectionString: container.connectionString, max: 2 });
    const rtUrl = new URL(container.connectionString);
    rtUrl.username = "managed_service";
    rtUrl.password = PASSWORD;
    runtimePool = new Pool({ connectionString: rtUrl.toString(), max: 4 });
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    await closePostgres(container, [runtimePool, ownerPool, adminPool]);
  }, postgresTeardownTimeoutMs);

  it("enforces zero reader privileges, v2/v3/v4 parity, serialized apply idempotency, pause override, and baseRuntimeConfig reversion", async () => {
    expect(
      (await ownerPool.query("SELECT has_table_privilege('openlup_mcp_reader', 'public.platform_job_config_receipts', 'SELECT,INSERT,UPDATE,DELETE') AS ok")).rows[0].ok,
    ).toBe(false);
    for (const sig of [
      "public.platform_claim_job_run(text, text, integer, jsonb)",
      "public.platform_claim_job_run_v3(text, text, text, integer, jsonb)",
      "public.platform_claim_job_run_v4(text, text, text, integer, jsonb, boolean)",
      "public.platform_control_set_job_config(text, integer, text, text, jsonb, text, text, boolean)",
      "public.platform_control_get_job_receipt(text, text)",
      "public.platform_control_get_job_config(text)",
    ]) {
      expect((await ownerPool.query("SELECT has_function_privilege('openlup_mcp_reader', $1, 'EXECUTE') AS ok", [sig])).rows[0].ok).toBe(false);
    }

    const rpcClient = (): PlatformJobSupabaseClient => ({
      async rpc<T = unknown>(name: string, args: Record<string, unknown>) {
        const client = await runtimePool.connect();
        try {
          await client.query("SET ROLE service_role");
          const entries = Object.entries(args);
          const cols = entries.map(([k], idx) => `${k} => $${idx + 1}`).join(", ");
          const res = await client.query(`SELECT * FROM public.${name}(${cols})`, entries.map(([, v]) => v));
          if (name.startsWith("platform_finish_job_run")) {
            return { data: (Object.values(res.rows[0] ?? {})[0] === true) as T, error: null };
          }
          return { data: res.rows as T, error: null };
        } catch (error) {
          return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
        } finally {
          client.release();
        }
      },
      from: (() => {
        throw new Error("unused_table_read");
      }) as never,
    });

    await ownerPool.query(
      "INSERT INTO public.platform_job_controls (job_name, active_driver, allowed_trigger_kinds) VALUES ('outbox-dispatch', 'worker', ARRAY['worker','scheduler','operator']::text[])",
    );

    const sbA = rpcClient();
    const sbB = rpcClient();
    const patch = {
      baseRuntimeConfig: { batchSize: 12, maxEventsPerRun: 60 },
      overrideRuntimeConfig: { batchSize: 4 },
      overrideExpiresAt: "2099-01-01T00:00:00.000Z",
      minIntervalSeconds: 60,
    };
    const [a, b] = await Promise.all([
      applyManagedJobConfig(sbA, {
        jobName: "outbox-dispatch",
        expectedRevision: 1,
        idempotencyKey: "idem-managed-concurrent-1",
        patch,
        executorOperatorId: "op-sb-1",
        approvedByRef: "app-sb-1",
      }),
      applyManagedJobConfig(sbB, {
        jobName: "outbox-dispatch",
        expectedRevision: 1,
        idempotencyKey: "idem-managed-concurrent-1",
        patch,
        executorOperatorId: "op-sb-1",
        approvedByRef: "app-sb-1",
      }),
    ]);
    expect([a.outcome, b.outcome].sort()).toEqual(["applied", "replayed"]);

    const v3 = createManagedJobRunV3Calls(nativeLedgerOpts);
    const v4 = createManagedJobRunV4Calls(nativeLedgerOpts);
    await applyManagedJobConfig(sbA, {
      jobName: "outbox-dispatch",
      expectedRevision: 2,
      idempotencyKey: "idem-managed-pause-2",
      patch: { pausedUntil: "2099-01-01T00:00:00.000Z" },
      executorOperatorId: "op-sb-1",
      approvedByRef: "app-sb-2",
    });

    const v3Skipped = await v3.claimJobRunV3(sbA, "outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(v3Skipped).toMatchObject({ acquired: false, reason: "job_paused" });

    const v4Op = await v4.claimJobRunV4(sbA, "outbox-dispatch", { triggerKind: "operator", invocationSource: "manual_admin" }, 60, {
      overridePause: true,
    });
    expect(v4Op).toMatchObject({
      acquired: true,
      configRevision: 3,
      runtimeConfig: { batchSize: 4, maxEventsPerRun: 60 },
    });
    expect(
      await v4.finishJobRunV3Checked(sbA, "outbox-dispatch", v4Op.runId!, "success", { checked: 0, updated: 0, failures: 0, skipped: false }),
    ).toBe(true);

    await ownerPool.query(
      "UPDATE public.platform_job_controls SET paused_until = NULL, override_expires_at = '2000-01-01T00:00:00.000Z' WHERE job_name = 'outbox-dispatch'",
    );
    await ownerPool.query("UPDATE public.platform_job_runs SET started_at = now() - interval '120 seconds' WHERE id = $1", [v4Op.runId]);
    expect((await readManagedJobConfig(sbA, "outbox-dispatch"))[0]?.effectiveRuntimeConfig).toEqual({
      batchSize: 12,
      maxEventsPerRun: 60,
    });

    const v4Reverted = await v4.claimJobRunV4(sbA, "outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(v4Reverted).toMatchObject({
      acquired: true,
      runtimeConfig: { batchSize: 12, maxEventsPerRun: 60 },
      overrideExpiresAt: null,
    });
    expect((await readManagedJobConfigReceipt(sbA, "outbox-dispatch", "idem-managed-concurrent-1"))?.resultingRevision).toBe(2);
  });
});
