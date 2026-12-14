import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPostgresPlatformJobRunLedger } from "@openlup/platform/job-ledger";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedAdminPostgresStartupOptions,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
import {
  runScheduledJob,
  scheduledJobsFromContribution,
} from "@openlup/platform/scheduler";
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
const INVOCATION = { triggerKind: "scheduler", invocationSource: "hosted_cron" } as const;
const EMPTY_SUMMARY = { checked: 1, updated: 1, failures: 0, skipped: false };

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
  describe(`scheduled job lease ownership: ${generation}`, () => {
    let container: PostgresContainer | undefined;
    let brokerLease: PgTemplateLease | null = null;
    let admin: Pool;
    let sessionAPool: Pool;
    let sessionBPool: Pool;

    beforeAll(async () => {
      brokerLease = await tryLeaseTemplateDatabase(generation, `job-lease-${generation}`);
      let runtimeUrl: string;
      if (brokerLease) {
        admin = new Pool({ connectionString: brokerLease.ownerUrl });
        runtimeUrl = generation === "qualified-v2" ? brokerLease.runtimeUrl : brokerLease.ownerUrl;
      } else {
        container = await runPostgresContainer({ name: `job-lease-${generation}-${process.pid}`, password: PASSWORD });
        if (!(await waitForPostgresTcpReady(container.connectionString))) {
          throw new Error("Scheduled job lease PostgreSQL unavailable");
        }
        admin = new Pool({ connectionString: container.connectionString });
        let installation: PlatformPostgresInstallation = { generation: "legacy" };
        if (generation === "qualified-v2") {
          for (const role of ["job_lease_runtime", "job_lease_restore"]) {
            await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`);
          }
          installation = {
            generation,
            roleMode: "installer-managed",
            bootstrapLogin: "postgres",
            migrationLogin: "postgres",
            runtimeLogin: "job_lease_runtime",
            restoreLogin: "job_lease_restore",
          };
        }
        await install(container.connectionString, installation);
        const endpoint = new URL(container.connectionString);
        if (generation === "qualified-v2") {
          endpoint.username = "job_lease_runtime";
          endpoint.password = PASSWORD;
        }
        runtimeUrl = endpoint.toString();
      }
      sessionAPool = new Pool({ connectionString: runtimeUrl });
      sessionBPool = new Pool({ connectionString: runtimeUrl });
    }, postgresSetupTimeoutMs);

    afterAll(async () => {
      const lease = brokerLease;
      brokerLease = null;
      await closeLeasedPostgres(container, [sessionBPool, sessionAPool, admin], lease);
    }, postgresTeardownTimeoutMs);

    beforeEach(async () => {
      await admin.query("DELETE FROM public.platform_job_runs; DELETE FROM public.platform_job_controls;");
    });

    it("enforces outer_lease single claim/work/finish across two sessions and refuses late finish after expiry takeover", async () => {
      const jobId = `outer-sweep-${generation}`;
      const ledgerA = createPostgresPlatformJobRunLedger(sessionAPool, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "outer_sweep_failed",
      });
      const ledgerB = createPostgresPlatformJobRunLedger(sessionBPool, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "outer_sweep_failed",
      });

      let enteredA!: () => void;
      const aInFlight = new Promise<void>((resolve) => { enteredA = resolve; });
      let releaseA!: () => void;
      const allowAComplete = new Promise<void>((resolve) => { releaseA = resolve; });

      let workCalls = 0;
      const runFirst = runScheduledJob({
        id: jobId,
        schedule: "*/5 * * * *",
        fencing: "outer_lease",
        lease: { seconds: 60 },
        async run() {
          workCalls += 1;
          enteredA();
          await allowAComplete;
          return EMPTY_SUMMARY;
        },
      }, { invocation: INVOCATION, lease: ledgerA });

      await aInFlight;
      const concurrentB = await runScheduledJob({
        id: jobId,
        schedule: "*/5 * * * *",
        fencing: "outer_lease",
        lease: { seconds: 60 },
        async run() {
          workCalls += 1;
          return EMPTY_SUMMARY;
        },
      }, { invocation: INVOCATION, lease: ledgerB });
      expect(concurrentB).toEqual({ status: "skipped", reason: "lease_active" });
      expect(workCalls).toBe(1);

      releaseA();
      await expect(runFirst).resolves.toEqual({ status: "completed", summary: EMPTY_SUMMARY });

      // Simulate lease expiry during a stalled run A: session B acquires and finishes, so A's late finish is refused.
      let enteredStalledA!: () => void;
      const stalledReady = new Promise<void>((resolve) => { enteredStalledA = resolve; });
      let releaseStalledA!: () => void;
      const allowStalledComplete = new Promise<void>((resolve) => { releaseStalledA = resolve; });

      const stalledA = runScheduledJob({
        id: jobId,
        schedule: "*/5 * * * *",
        fencing: "outer_lease",
        lease: { seconds: 60 },
        async run() {
          enteredStalledA();
          await allowStalledComplete;
          return EMPTY_SUMMARY;
        },
      }, { invocation: INVOCATION, lease: ledgerA });

      await stalledReady;
      await admin.query("UPDATE public.platform_job_controls SET lease_until = now() - interval '1 second', updated_at = now() WHERE job_name = $1", [jobId]);
      const takeoverB = await runScheduledJob({
        id: jobId,
        schedule: "*/5 * * * *",
        fencing: "outer_lease",
        lease: { seconds: 60 },
        async run() {
          return EMPTY_SUMMARY;
        },
      }, { invocation: INVOCATION, lease: ledgerB });
      expect(takeoverB).toEqual({ status: "completed", summary: EMPTY_SUMMARY });

      releaseStalledA();
      await expect(stalledA).rejects.toThrow(`scheduled_job_finish_refused:${jobId}`);
    });

    it("rolls back transactional self_fenced watchdog state cleanly when finishJobRun is refused", async () => {
      const jobId = `self-watchdog-${generation}`;
      await admin.query(`
        CREATE TABLE IF NOT EXISTS public.test_watchdog_heartbeats (
          marker text PRIMARY KEY
        );
        GRANT SELECT, INSERT ON public.test_watchdog_heartbeats TO PUBLIC;
        DELETE FROM public.test_watchdog_heartbeats;
      `);

      const ledgerB = createPostgresPlatformJobRunLedger(sessionBPool, {
        releaseCorrelation: () => ({}),
        defaultFailureReason: "watchdog_failed",
      });

      const runTransactionalWatchdog = async (pool: Pool, marker: string, pauseBeforeCommit?: () => Promise<void>) => {
        const client = await pool.connect();
        try {
          const ledger = createPostgresPlatformJobRunLedger(client, {
            releaseCorrelation: () => ({}),
            defaultFailureReason: "watchdog_failed",
          });
          return await runScheduledJob({
            id: jobId,
            schedule: "*/5 * * * *",
            fencing: "self_fenced",
            async run() {
              const claim = await ledger.claimJobRun(jobId, INVOCATION, 60);
              if (!claim.acquired || !claim.runId) {
                return { ...EMPTY_SUMMARY, checked: 0, updated: 0, skipped: true, reason: claim.reason };
              }
              await client.query("BEGIN");
              try {
                await client.query("INSERT INTO public.test_watchdog_heartbeats (marker) VALUES ($1)", [marker]);
                if (pauseBeforeCommit) await pauseBeforeCommit();
                const applied = await ledger.finishJobRun(jobId, claim.runId, INVOCATION, "success", EMPTY_SUMMARY);
                if (!applied) {
                  throw new Error(`watchdog_finish_refused:${marker}`);
                }
                await client.query("COMMIT");
                return EMPTY_SUMMARY;
              } catch (err) {
                await client.query("ROLLBACK").catch(() => undefined);
                throw err;
              }
            },
          }, { invocation: INVOCATION });
        } finally {
          client.release();
        }
      };

      const okRes = await runTransactionalWatchdog(sessionAPool, "beat-1");
      expect(okRes).toEqual({ status: "completed", summary: EMPTY_SUMMARY });

      // Simulate expiry before Session A calls finishJobRun -> Session B takes over; Session A must fail and roll back beat-stale.
      await expect(runTransactionalWatchdog(sessionAPool, "beat-stale", async () => {
        await admin.query("UPDATE public.platform_job_controls SET lease_until = now() - interval '1 second', updated_at = now() WHERE job_name = $1", [jobId]);
        const takeover = await runScheduledJob({
          id: jobId,
          schedule: "*/5 * * * *",
          fencing: "outer_lease",
          lease: { seconds: 60 },
          async run() { return EMPTY_SUMMARY; },
        }, { invocation: INVOCATION, lease: ledgerB });
        expect(takeover.status).toBe("completed");
      })).rejects.toThrow("watchdog_finish_refused:beat-stale");

      const markers = (await admin.query<{ marker: string }>("SELECT marker FROM public.test_watchdog_heartbeats ORDER BY marker"))
        .rows.map((r) => r.marker);
      expect(markers).toEqual(["beat-1"]);
      await admin.query("DROP TABLE IF EXISTS public.test_watchdog_heartbeats");
    });

    it("preserves busy skip across two sessions for self_fenced session-locked contributions", async () => {
      const jobId = `self-locked-group-${generation}`;
      let workCalls = 0;
      let acquiredA!: () => void;
      const aHoldsLock = new Promise<void>((resolve) => { acquiredA = resolve; });
      let releaseA!: () => void;
      const allowARelease = new Promise<void>((resolve) => { releaseA = resolve; });

      const runWithSessionLock = async (pool: Pool, hold?: () => Promise<void>) => {
        const [job] = scheduledJobsFromContribution([{
          id: jobId,
          cadenceSeconds: 300,
          async run(invocation) {
            const client = await pool.connect();
            try {
              const lockRes = await client.query<{ acquired: boolean }>(
                "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired",
                [jobId],
              );
              if (lockRes.rows[0]?.acquired !== true) {
                return { kind: "refused", code: "busy" };
              }
              try {
                const ledger = createPostgresPlatformJobRunLedger(client, {
                  releaseCorrelation: () => ({}),
                  defaultFailureReason: "group_failed",
                });
                const claim = await ledger.claimJobRun(jobId, invocation, 60);
                if (!claim.acquired || !claim.runId) {
                  return { kind: "refused", code: claim.reason };
                }
                workCalls += 1;
                if (hold) await hold();
                const applied = await ledger.finishJobRun(jobId, claim.runId, invocation, "success", EMPTY_SUMMARY);
                if (!applied) return { outcome: "failed" };
                return EMPTY_SUMMARY;
              } finally {
                await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [jobId]).catch(() => undefined);
              }
            } finally {
              client.release();
            }
          },
        }], { preserveOutcome: true });
        return runScheduledJob(job!, { invocation: INVOCATION });
      };

      const sessionARun = runWithSessionLock(sessionAPool, async () => {
        acquiredA();
        await allowARelease;
      });
      await aHoldsLock;

      const sessionBRun = await runWithSessionLock(sessionBPool);
      expect(sessionBRun).toEqual({ status: "skipped", reason: "busy" });
      expect(workCalls).toBe(1);

      releaseA();
      await expect(sessionARun).resolves.toEqual({ status: "completed", summary: EMPTY_SUMMARY });

      const acquiredRuns = (await admin.query<{ status: string }>(
        "SELECT status FROM public.platform_job_runs WHERE job_name = $1",
        [jobId],
      )).rows;
      expect(acquiredRuns).toEqual([{ status: "success" }]);
    });
  });
}
