import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  checkManagedRuntimeIdentity,
  checkPostgresRuntimeIdentity,
  createManagedJobRunV3Calls,
  createPostgresPlatformJobRunLedger,
  pruneManagedJobRuns,
  prunePostgresJobRuns,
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

for (const generation of ["legacy", "qualified-v2"] as const) {
  describe(`job-ledger prune & runtime identity: ${generation}`, () => {
    let container: PostgresContainer | undefined;
    let brokerLease: PgTemplateLease | null = null;
    let owner: Pool;
    let runtime: Pool;

    beforeAll(async () => {
      brokerLease = await tryLeaseTemplateDatabase(generation, `job-prune-id-${generation}`);
      let runtimeUrl: string;
      if (brokerLease) {
        owner = new Pool({ connectionString: brokerLease.ownerUrl });
        runtimeUrl = generation === "qualified-v2" ? brokerLease.runtimeUrl : brokerLease.ownerUrl;
      } else {
        container = await runPostgresContainer({ name: `job-prune-id-${generation}-${process.pid}`, password: PASSWORD });
        if (!(await waitForPostgresTcpReady(container.connectionString))) {
          throw new Error("Job prune/identity PostgreSQL unavailable");
        }
        owner = new Pool({ connectionString: container.connectionString });
        let installation: PlatformPostgresInstallation = { generation: "legacy" };
        if (generation === "qualified-v2") {
          for (const role of ["job_prune_runtime", "job_prune_restore"]) {
            await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`);
          }
          installation = {
            generation,
            roleMode: "installer-managed",
            bootstrapLogin: "postgres",
            migrationLogin: "postgres",
            runtimeLogin: "job_prune_runtime",
            restoreLogin: "job_prune_restore",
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
          endpoint.username = "job_prune_runtime";
          endpoint.password = PASSWORD;
        }
        runtimeUrl = endpoint.toString();
      }
      runtime = new Pool({ connectionString: runtimeUrl });
    }, postgresSetupTimeoutMs);

    afterAll(async () => {
      const lease = brokerLease;
      brokerLease = null;
      await closeLeasedPostgres(container, [runtime, owner], lease);
    }, postgresTeardownTimeoutMs);

    beforeEach(async () => {
      await owner.query("DELETE FROM public.platform_job_runs; DELETE FROM public.platform_job_controls; DELETE FROM public.platform_runtime_identity;");
    });

    it("prunes only eligible terminal rows in bounded batches through the SECURITY DEFINER RPC while protecting runtime anchors", async () => {
      if (generation === "qualified-v2") {
        await expect(runtime.query("DELETE FROM public.platform_job_runs")).rejects.toMatchObject({ code: "42501" });
      }

      const oldSuccessOlder = randomUUID();
      const oldSuccessLatest = randomUUID();
      const oldFailedOlder = randomUUID();
      const oldFailedLatest = randomUUID();
      const oldSkippedProtected = randomUUID();
      const oldSkippedPruneable = randomUUID();
      const oldLastRun = randomUUID();
      const oldRunning = randomUUID();
      const recentSkipped = randomUUID();

      await owner.query(
        "INSERT INTO public.platform_job_controls (job_name, active_driver, last_run_id, lease_token) VALUES ('prune-target', 'worker', $1, $2)",
        [oldLastRun, oldRunning],
      );
      await owner.query(
        `INSERT INTO public.platform_job_runs (id, job_name, status, driver, started_at, finished_at) VALUES
          ($1, 'prune-target', 'success', 'worker', now() - interval '60 days', now() - interval '60 days'),
          ($2, 'prune-target', 'success', 'worker', now() - interval '45 days', now() - interval '45 days'),
          ($3, 'prune-target', 'failed', 'worker', now() - interval '58 days', now() - interval '58 days'),
          ($4, 'prune-target', 'failed', 'worker', now() - interval '40 days', now() - interval '40 days'),
          ($5, 'prune-target', 'skipped', 'worker', now() - interval '54 days', now() - interval '54 days'),
          ($6, 'prune-target', 'skipped', 'worker', now() - interval '52 days', now() - interval '52 days'),
          ($7, 'prune-target', 'skipped', 'worker', now() - interval '56 days', now() - interval '56 days'),
          ($8, 'prune-target', 'running', 'worker', now() - interval '59 days', NULL),
          ($9, 'prune-target', 'skipped', 'worker', now() - interval '5 days', now() - interval '5 days')`,
        [
          oldSuccessOlder,
          oldSuccessLatest,
          oldFailedOlder,
          oldFailedLatest,
          oldSkippedProtected,
          oldSkippedPruneable,
          oldLastRun,
          oldRunning,
          recentSkipped,
        ],
      );

      const firstBatch = await prunePostgresJobRuns(runtime, {
        olderThanDays: 30,
        batchLimit: 2,
        protectedRunIds: [oldSkippedProtected],
      });
      expect(firstBatch).toEqual({ deletedCount: 2, remainingEligible: 1 });

      const secondBatch = await prunePostgresJobRuns(runtime, {
        olderThanDays: 30,
        batchLimit: 10,
        protectedRunIds: [oldSkippedProtected],
      });
      expect(secondBatch).toEqual({ deletedCount: 1, remainingEligible: 0 });

      const surviving = (await owner.query("SELECT id FROM public.platform_job_runs WHERE job_name = 'prune-target'"))
        .rows.map((row) => row.id as string);
      expect(new Set(surviving)).toEqual(new Set([
        oldSuccessLatest,
        oldFailedLatest,
        oldSkippedProtected,
        oldLastRun,
        oldRunning,
        recentSkipped,
      ]));

      // Confirm active lease-held rows stay untouched by ledger operations post-prune
      const ledger = createPostgresPlatformJobRunLedger(runtime, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "failed",
      });
      await expect(ledger.readJobBackstopState("prune-target")).resolves.not.toBeNull();
    });

    it("installs idx_platform_job_runs_prune_keep and prunes across multiple jobs while keeping latest success/failed per job", async () => {
      const idx = await owner.query<{ indexdef: string }>(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'platform_job_runs' AND indexname = 'idx_platform_job_runs_prune_keep'",
      );
      expect(idx.rows).toHaveLength(1);
      expect(idx.rows[0]!.indexdef).toContain("WHERE (status = ANY (ARRAY['success'::text, 'failed'::text]))");

      const aOldSuccess = randomUUID(), aKeepSuccess = randomUUID(), aOldFailed = randomUUID(), aKeepFailed = randomUUID();
      const bOldSuccess = randomUUID(), bKeepSuccess = randomUUID(), bOldSkipped = randomUUID();
      await owner.query(
        "INSERT INTO public.platform_job_controls (job_name, active_driver) VALUES ('prune-job-a', 'worker'), ('prune-job-b', 'scheduler')",
      );
      await owner.query(
        `INSERT INTO public.platform_job_runs (id, job_name, status, driver, started_at, finished_at) VALUES
          ($1, 'prune-job-a', 'success', 'worker', now() - interval '90 days', now() - interval '90 days'),
          ($2, 'prune-job-a', 'success', 'worker', now() - interval '40 days', now() - interval '40 days'),
          ($3, 'prune-job-a', 'failed', 'worker', now() - interval '80 days', now() - interval '80 days'),
          ($4, 'prune-job-a', 'failed', 'worker', now() - interval '35 days', now() - interval '35 days'),
          ($5, 'prune-job-b', 'success', 'scheduler', now() - interval '70 days', now() - interval '70 days'),
          ($6, 'prune-job-b', 'success', 'scheduler', now() - interval '50 days', now() - interval '50 days'),
          ($7, 'prune-job-b', 'skipped', 'scheduler', now() - interval '60 days', now() - interval '60 days')`,
        [aOldSuccess, aKeepSuccess, aOldFailed, aKeepFailed, bOldSuccess, bKeepSuccess, bOldSkipped],
      );

      expect(await prunePostgresJobRuns(runtime, { olderThanDays: 30, batchLimit: 2 })).toEqual({
        deletedCount: 2,
        remainingEligible: 2,
      });
      expect(await prunePostgresJobRuns(runtime, { olderThanDays: 30, batchLimit: 10 })).toEqual({
        deletedCount: 2,
        remainingEligible: 0,
      });
      const kept = new Set((await owner.query("SELECT id FROM public.platform_job_runs")).rows.map((r) => r.id as string));
      expect(kept).toEqual(new Set([aKeepSuccess, aKeepFailed, bKeepSuccess]));
    });

    it("reads active count and identity row atomically under READ COMMITTED rotation", async () => {
      await owner.query(
        "INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active) VALUES ('rot-a', 'production', 'a.example.com', true), ('rot-b', 'staging', 'b.example.com', false)",
      );
      let stop = false;
      const rotator = (async () => {
        const client = await owner.connect();
        try {
          let toggle = false;
          while (!stop) {
            toggle = !toggle;
            await client.query("BEGIN");
            await client.query("UPDATE public.platform_runtime_identity SET active = false WHERE active = true");
            await client.query("UPDATE public.platform_runtime_identity SET active = true WHERE identity_key = $1", [toggle ? "rot-b" : "rot-a"]);
            await client.query("COMMIT");
          }
        } finally {
          client.release();
        }
      })();
      try {
        for (let i = 0; i < 40; i++) {
          const res = await checkPostgresRuntimeIdentity(runtime, {
            expectedIdentityKey: "rot-a",
            expectedEnvironmentClass: "production",
            expectedHost: "a.example.com",
          });
          if (res.activeCount === 1) {
            expect(res.recordedEnvironmentClass).not.toBeNull();
            expect(res.recordedHost).not.toBeNull();
          }
          expect(["matched", "mismatch", "unseeded"]).toContain(res.status);
        }
      } finally {
        stop = true;
        await rotator;
      }
    });

    it("enforces owner-only platform_runtime_identity table access and handles unseeded/matched/mismatch/ambiguous", async () => {
      if (generation === "qualified-v2") {
        await expect(runtime.query("SELECT * FROM public.platform_runtime_identity")).rejects.toMatchObject({ code: "42501" });
        await expect(runtime.query(
          "INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host) VALUES ('x', 'test', 'localhost')",
        )).rejects.toMatchObject({ code: "42501" });
      }

      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "prod-main",
        expectedEnvironmentClass: "production",
        expectedHost: "shop.example.com",
      })).resolves.toEqual({
        matched: false,
        status: "unseeded",
        activeCount: 0,
        recordedEnvironmentClass: null,
        recordedHost: null,
      });

      await owner.query(
        "INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active, armed_by) VALUES ('prod-main', 'production', 'shop.example.com', true, 'installer')",
      );

      // Case-insensitive host match succeeds
      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "prod-main",
        expectedEnvironmentClass: "production",
        expectedHost: "SHOP.EXAMPLE.COM",
      })).resolves.toEqual({
        matched: true,
        status: "matched",
        activeCount: 1,
        recordedEnvironmentClass: "production",
        recordedHost: "shop.example.com",
      });

      // Cloned database running under preview expectations fails closed as mismatch
      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "preview-pr-42",
        expectedEnvironmentClass: "preview",
        expectedHost: "pr-42.preview.example.com",
      })).resolves.toEqual({
        matched: false,
        status: "mismatch",
        activeCount: 1,
        recordedEnvironmentClass: "production",
        recordedHost: "shop.example.com",
      });

      // Operator re-arms cloned environment for preview: preview matches, stale prod runner becomes mismatch
      await owner.query("UPDATE public.platform_runtime_identity SET active = false WHERE identity_key = 'prod-main'");
      await owner.query(
        "INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active, armed_by) VALUES ('preview-pr-42', 'preview', 'pr-42.preview.example.com', true, 'operator')",
      );
      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "preview-pr-42",
        expectedEnvironmentClass: "preview",
        expectedHost: "pr-42.preview.example.com",
      })).resolves.toMatchObject({ matched: true, status: "matched", activeCount: 1 });
      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "prod-main",
        expectedEnvironmentClass: "production",
      })).resolves.toMatchObject({ matched: false, status: "mismatch", activeCount: 1 });

      // Two concurrent active rows fail closed as ambiguous
      await owner.query("UPDATE public.platform_runtime_identity SET active = true WHERE identity_key = 'prod-main'");
      await expect(checkPostgresRuntimeIdentity(runtime, {
        expectedIdentityKey: "prod-main",
        expectedEnvironmentClass: "production",
      })).resolves.toEqual({
        matched: false,
        status: "ambiguous",
        activeCount: 2,
        recordedEnvironmentClass: null,
        recordedHost: null,
      });
    });
  });
}

describe("managed SQL job finish lease fence, prune, and runtime identity parity", () => {
  let container: PostgresContainer | undefined;
  let adminPool: Pool;
  let ownerPool: Pool;
  let runtimePool: Pool;

  beforeAll(async () => {
    container = await runManagedCompatPostgres({ name: `managed-job-fence-${process.pid}`, password: PASSWORD });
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
    runtimePool = new Pool({ connectionString: rtUrl.toString(), max: 2 });
    const warm = await runtimePool.connect();
    warm.release();
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    await closePostgres(container, [runtimePool, ownerPool, adminPool]);
  }, postgresTeardownTimeoutMs);

  function managedClient(): PlatformJobSupabaseClient {
    return {
      async rpc<T = unknown>(name: string, args: Record<string, unknown>) {
        const client = await runtimePool.connect();
        try {
          await client.query("SET ROLE service_role");
          const entries = Object.entries(args);
          const placeholders = entries.map(([key], idx) => `${key} => $${idx + 1}`).join(", ");
          const values = entries.map(([, val]) => val);
          const res = await client.query(`SELECT * FROM public.${name}(${placeholders})`, values);
          const firstVal = res.rows[0] ? Object.values(res.rows[0])[0] : null;
          if (res.rows.length === 1 && Object.keys(res.rows[0]!).length === 1 && name.startsWith("platform_finish_job_run")) {
            return { data: firstVal as T, error: null };
          }
          return { data: res.rows as unknown as T, error: null };
        } catch (error) {
          return { data: null, error: { message: error instanceof Error ? error.message : String(error) } };
        } finally {
          client.release();
        }
      },
      from() {
        throw new Error("unexpected direct table read");
      },
    } as unknown as PlatformJobSupabaseClient;
  }

  it("blocks stale v1/v2/v3 finishes from stealing controls or writing terminal success and closes openlup_mcp_reader table default", async () => {
    const readerPriv = await ownerPool.query(
      "SELECT has_table_privilege('openlup_mcp_reader', 'public.platform_runtime_identity', 'SELECT,INSERT,UPDATE,DELETE') AS ok",
    );
    expect(readerPriv.rows[0]!.ok).toBe(false);

    const client = managedClient();

    // v1 stale finish
    const c1 = await ownerPool.query("SELECT * FROM public.platform_begin_job_run('managed-v1', 'worker-a', 'owner-a', 60, '{}'::jsonb)");
    const r1a = c1.rows[0]!.run_id as string;
    const r1b = randomUUID();
    await ownerPool.query("INSERT INTO public.platform_job_runs (id, job_name, status, trigger_source) VALUES ($1, 'managed-v1', 'running', 'worker-b')", [r1b]);
    await ownerPool.query("UPDATE public.platform_job_controls SET lease_token = $1, lease_owner = 'owner-b' WHERE job_name = 'managed-v1'", [r1b]);
    const f1 = await client.rpc<boolean>("platform_finish_job_run", {
      p_job_name: "managed-v1",
      p_run_id: r1a,
      p_status: "success",
      p_checked_count: 1,
      p_updated_count: 1,
    });
    expect(f1).toEqual({ data: false, error: null });
    expect((await ownerPool.query("SELECT status, error FROM public.platform_job_runs WHERE id = $1", [r1a])).rows[0]).toEqual({
      status: "skipped",
      error: "job_lease_lost",
    });
    expect((await ownerPool.query("SELECT lease_token, last_status FROM public.platform_job_controls WHERE job_name = 'managed-v1'")).rows[0]).toEqual({
      lease_token: r1b,
      last_status: "running",
    });

    // v2 stale finish + active finish
    const c2a = await client.rpc<Array<{ acquired: boolean; run_id: string }>>("platform_claim_job_run", {
      p_job_name: "managed-v2",
      p_driver: "pg_cron",
      p_lease_seconds: 60,
    });
    const r2a = c2a.data![0]!.run_id;
    await ownerPool.query("UPDATE public.platform_job_controls SET lease_until = now() - interval '5 minutes', lease_expires_at = now() - interval '5 minutes' WHERE job_name = 'managed-v2'");
    const c2b = await client.rpc<Array<{ acquired: boolean; run_id: string }>>("platform_claim_job_run", {
      p_job_name: "managed-v2",
      p_driver: "pg_cron",
      p_lease_seconds: 60,
    });
    const r2b = c2b.data![0]!.run_id;
    const f2stale = await client.rpc<boolean>("platform_finish_job_run_v2", {
      p_job_name: "managed-v2",
      p_run_id: r2a,
      p_status: "success",
      p_checked: 5,
      p_updated: 5,
    });
    expect(f2stale).toEqual({ data: false, error: null });
    expect((await ownerPool.query("SELECT status, error FROM public.platform_job_runs WHERE id = $1", [r2a])).rows[0]).toEqual({
      status: "skipped",
      error: "job_lease_lost",
    });
    const f2ok = await client.rpc<boolean>("platform_finish_job_run_v2", {
      p_job_name: "managed-v2",
      p_run_id: r2b,
      p_status: "success",
      p_checked: 2,
      p_updated: 2,
    });
    expect(f2ok).toEqual({ data: true, error: null });

    // v3 stale finish + active finish through createManagedJobRunV3Calls
    await ownerPool.query("INSERT INTO public.platform_job_controls (job_name, allowed_trigger_kinds) VALUES ('managed-v3', ARRAY['worker'])");
    const v3Calls = createManagedJobRunV3Calls({
      releaseCorrelation: () => ({}),
      defaultFailureReason: "v3_failed",
    });
    const c3a = await v3Calls.claimJobRunV3(client, "managed-v3", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(c3a.acquired).toBe(true);
    await ownerPool.query("UPDATE public.platform_job_controls SET lease_until = now() - interval '5 minutes', lease_expires_at = now() - interval '5 minutes' WHERE job_name = 'managed-v3'");
    const c3b = await v3Calls.claimJobRunV3(client, "managed-v3", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(c3b.acquired).toBe(true);
    await expect(v3Calls.finishJobRunV3Checked(client, "managed-v3", c3a.runId!, "success", { checked: 1, updated: 1, failures: 0, skipped: false })).resolves.toBe(false);
    expect((await ownerPool.query("SELECT status, error FROM public.platform_job_runs WHERE id = $1", [c3a.runId])).rows[0]).toEqual({
      status: "skipped",
      error: "job_lease_lost",
    });
    await expect(v3Calls.finishJobRunV3Checked(client, "managed-v3", c3b.runId!, "success", { checked: 3, updated: 3, failures: 0, skipped: false })).resolves.toBe(true);

    // Managed prune + runtime identity parity
    const oldSkipped = randomUUID();
    await ownerPool.query(
      "INSERT INTO public.platform_job_runs (id, job_name, status, trigger_source, started_at, finished_at) VALUES ($1, 'managed-v3', 'skipped', 'worker', now() - interval '45 days', now() - interval '45 days')",
      [oldSkipped],
    );
    await expect(pruneManagedJobRuns(client, { olderThanDays: 30, batchLimit: 10 })).resolves.toEqual({
      deletedCount: 1,
      remainingEligible: 0,
    });

    await ownerPool.query("INSERT INTO public.platform_runtime_identity (identity_key, environment_class, expected_host, active) VALUES ('managed-prod', 'production', 'managed.example.com', true)");
    await expect(checkManagedRuntimeIdentity(client, {
      expectedIdentityKey: "managed-prod",
      expectedEnvironmentClass: "production",
      expectedHost: "managed.example.com",
    })).resolves.toEqual({
      matched: true,
      status: "matched",
      activeCount: 1,
      recordedEnvironmentClass: "production",
      recordedHost: "managed.example.com",
    });
  });
});
