import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  computeJobConfigPatchDigest,
  createPostgresPlatformJobRunLedger,
  readPostgresJobConfig,
} from "@openlup/platform/job-ledger";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
import { createPostgresFulfillmentStockSyncPort } from "@openlup/platform/fulfillment";
import { readRenewalStockProtectionPolicy } from "@openlup/platform/inventory";
import { applyDemoSeed, demonstrationMarker } from "../../examples/neutral-store/installation/install.ts";
import { composeNativeBindings } from "../../examples/neutral-store/host/native-composition.ts";
import { createOriginPolicy } from "../../examples/neutral-store/host/origin-policy.ts";
import { createPrivateCapture } from "../../examples/neutral-store/host/private-capture.ts";
import { runScheduledRenewal } from "../../examples/neutral-store/host/scheduled-renewal.ts";
import { selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import {
  closePostgres,
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from "../helpers/postgresContainer.js";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../..");
const OPENLUP_BIN = resolve(REPO_ROOT, "packages/platform/src/lifecycle/openlup.mjs");
const PASSWORD = "synthetic-conformance";

const installation: PlatformPostgresInstallation = {
  generation: "qualified-v2",
  roleMode: "installer-managed",
  bootstrapLogin: "postgres",
  migrationLogin: "postgres",
  runtimeLogin: "starter_runtime",
  restoreLogin: "starter_restore",
};

async function runOpenlup(
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [OPENLUP_BIN, ...args], {
      cwd: REPO_ROOT,
      maxBuffer: 8 * 1024 * 1024,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

function sha256(value: unknown): string {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, canonical((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

describe("CLI runtime controls, settings CAS, and starter database policy authority", () => {
  let container: PostgresContainer | undefined;
  let owner: Pool;
  let ownerUrl: string;
  let runtimeUrl: string;
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(join(tmpdir(), "openlup-cli-pg-"));
    container = await runPostgresContainer({ name: `cli-cas-${process.pid}`, password: PASSWORD });
    if (!(await waitForPostgresTcpReady(container.connectionString))) {
      throw new Error("CLI CAS PostgreSQL unavailable");
    }
    ownerUrl = container.connectionString;
    owner = new Pool({
      connectionString: ownerUrl,
      options: qualifiedPostgresStartupOptions(installation),
      max: 4,
    });
    for (const role of ["starter_runtime", "starter_restore"]) {
      await owner.query(
        `CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${PASSWORD}'`,
      );
    }
    await owner.query(`COMMENT ON DATABASE postgres IS '${demonstrationMarker}'`);
    await createPlatformPostgresMigrationRunner(
      { connectionString: ownerUrl },
      { installation, poolFactory: () => owner },
    ).apply();

    const rtEndpoint = new URL(ownerUrl);
    rtEndpoint.username = "starter_runtime";
    rtEndpoint.password = PASSWORD;
    runtimeUrl = rtEndpoint.toString();
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    await closePostgres(container, [owner]);
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }, postgresTeardownTimeoutMs);

  beforeEach(async () => {
    await owner.query(
      "DELETE FROM public.platform_job_config_receipts; DELETE FROM public.platform_job_runs; DELETE FROM public.platform_job_controls;",
    );
  });

  it("drives composeStoreJobs controls through diff -> approve -> dry-run -> apply -> TTL revert -> receipt -> --export-sql", async () => {
    const appPath = join(tempDir, "jobs-app.mjs");
    const compositionUrl = pathToFileURL(resolve(REPO_ROOT, "packages/platform/dist/composition/index.js")).href;
    await fs.writeFile(
      appPath,
      [
        `import { composeStoreJobs, createOutboxDispatchStoreJob, createSubscriptionRenewalStoreJob, createPromotionClaimSweepStoreJob, createPlatformWatchdogStoreJob } from ${JSON.stringify(compositionUrl)};`,
        "export function createJobsInput() {",
        "  const composition = composeStoreJobs([",
        "    createOutboxDispatchStoreJob({ requiredEffects: ['email'], budgetMs: 8000, hostTimeoutMs: 60000, runDispatch: async () => {} }),",
        "    createSubscriptionRenewalStoreJob({ population: 'retail', runRenewalGroup: async () => ({ checked: 0 }) }),",
        "    createPromotionClaimSweepStoreJob({ sweep: async () => ({ checked: 0, updated: 0 }) }),",
        "    createPlatformWatchdogStoreJob({ runWatchdog: async () => ({ checked: 0 }) }),",
        "    {",
        "      definitionId: 'erp-sync',",
        "      scope: 'erp',",
        "      owner: 'store',",
        "      editability: 'codeLocked',",
        "      sourcePointer: 'application/erp-sync',",
        "      schedule: { kind: 'cadence_seconds', seconds: 300 },",
        "      fencing: 'outer_lease',",
        "      lease: { seconds: 300 },",
        "      run: async () => {},",
        "    },",
        "  ], { storeId: 'cli-e2e-store', profile: 'native', buildId: 'build-e2e-1', locked: ['erp-sync'] });",
        "  return { composition };",
        "}",
      ].join("\n"),
    );

    await owner.query(
      `INSERT INTO public.platform_job_controls (job_name, enabled, active_driver, allowed_trigger_kinds, base_runtime_config)
       VALUES
         ('outbox-dispatch', true, 'worker', ARRAY['worker','scheduler','operator']::text[], '{"batchSize":10,"maxEventsPerRun":50}'::jsonb),
         ('subscription-renewal:retail', true, 'scheduler', ARRAY['scheduler','operator']::text[], '{}'::jsonb),
         ('erp-sync', true, 'scheduler', ARRAY['scheduler','operator']::text[], '{}'::jsonb)`,
    );

    // 1. jobs diff resolves outbox-dispatch, verifies alias resolution (subscription-renewal), and computes approvalDigest
    const diffOutbox = await runOpenlup([
      "jobs", "diff", "outbox-dispatch", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--runtime-config", '{"batchSize":4}', "--ttl", "10m", "--min-interval-seconds", "30",
      "--database-url", ownerUrl, "--json",
    ]);
    expect(diffOutbox.exitCode).toBe(0);
    const diffBody = JSON.parse(diffOutbox.stdout) as {
      instanceKey: string;
      expectedHead: number;
      approvalDigest: string;
      requiresForceCritical: boolean;
      proposed: { configRevision: number; effectiveRuntimeConfig: Record<string, unknown> };
    };
    expect(diffBody.instanceKey).toBe("outbox-dispatch");
    expect(diffBody.expectedHead).toBe(1);
    expect(diffBody.requiresForceCritical).toBe(false);
    expect(diffBody.proposed.configRevision).toBe(2);
    expect(diffBody.proposed.effectiveRuntimeConfig).toEqual({ batchSize: 4, maxEventsPerRun: 50 });

    // 2. --dry-run executes v4 apply inside ROLLBACK without creating a receipt or bumping revision
    const dryRun = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(diffBody.expectedHead), "--approve-digest", diffBody.approvalDigest,
      "--idempotency-key", "idem-cli-dry-run-1", "--executor", "op-cli-1", "--approved-by", "chg-1",
      "--runtime-config", '{"batchSize":4}', "--ttl", "10m", "--min-interval-seconds", "30",
      "--dry-run", "--database-url", ownerUrl, "--json",
    ]);
    expect(dryRun.exitCode).toBe(0);
    expect(JSON.parse(dryRun.stdout)).toMatchObject({ mode: "dry-run", result: { outcome: "applied", resultingRevision: 2 } });
    expect((await readPostgresJobConfig(owner, "outbox-dispatch"))[0]?.configRevision).toBe(1);

    // 3. live apply commits revision 2, v4 claim receives merged runtimeConfig
    const liveApply = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(diffBody.expectedHead), "--approve-digest", diffBody.approvalDigest,
      "--idempotency-key", "idem-cli-live-1", "--executor", "op-cli-1", "--approved-by", "chg-1",
      "--runtime-config", '{"batchSize":4}', "--ttl", "10m", "--min-interval-seconds", "30",
      "--database-url", ownerUrl, "--json",
    ]);
    expect(liveApply.exitCode).toBe(0);
    expect(JSON.parse(liveApply.stdout)).toMatchObject({ mode: "live", result: { outcome: "applied", replayed: false, resultingRevision: 2 } });

    const v4Ledger = createPostgresPlatformJobRunLedger(owner, {
      releaseCorrelation: () => ({ releaseSha: "test-sha" }),
      defaultFailureReason: "failed",
      protocol: "v4",
    });
    const claimWithOverride = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(claimWithOverride).toMatchObject({
      acquired: true,
      configRevision: 2,
      runtimeConfig: { batchSize: 4, maxEventsPerRun: 50 },
    });
    await v4Ledger.finishJobRun("outbox-dispatch", claimWithOverride.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
      checked: 1,
      updated: 1,
      failures: 0,
      skipped: false,
    });
    await owner.query("UPDATE public.platform_job_runs SET started_at = now() - interval '120 seconds' WHERE id = $1", [claimWithOverride.runId]);

    // 4. Receipt recovery & duplicate idempotency key replay, different-payload conflict, stale revision conflict, not-found branches, and --database-url-file
    const receiptRes = await runOpenlup([
      "jobs", "receipt", "outbox-dispatch", "--key", "idem-cli-live-1", "--database-url", ownerUrl, "--json",
    ]);
    expect(receiptRes.exitCode).toBe(0);
    expect(JSON.parse(receiptRes.stdout).receipt).toMatchObject({
      jobName: "outbox-dispatch",
      resultingRevision: 2,
      payloadDigest: diffBody.approvalDigest,
    });

    const urlFilePath = join(tempDir, "owner-db-url.txt");
    await fs.writeFile(urlFilePath, `${ownerUrl}\n`, { mode: 0o600 });
    const receiptViaFile = await runOpenlup([
      "jobs", "receipt", "outbox-dispatch", "--key", "idem-cli-live-1", "--database-url-file", urlFilePath, "--json",
    ]);
    expect(receiptViaFile.exitCode).toBe(0);

    const missingReceipt = await runOpenlup([
      "jobs", "receipt", "outbox-dispatch", "--key", "idem-does-not-exist", "--database-url-file", urlFilePath, "--json",
    ]);
    expect(missingReceipt.exitCode).toBe(1);
    expect(JSON.parse(missingReceipt.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_RECEIPT_NOT_FOUND");

    const missingControl = await runOpenlup([
      "jobs", "diff", "platform-watchdog", "--app", appPath, "--pause-for", "5m", "--database-url", ownerUrl, "--json",
    ]);
    expect(missingControl.exitCode).toBe(1);
    expect(JSON.parse(missingControl.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_CONTROL_NOT_FOUND");

    const replayApply = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(diffBody.expectedHead), "--approve-digest", diffBody.approvalDigest,
      "--idempotency-key", "idem-cli-live-1", "--executor", "op-cli-1", "--approved-by", "chg-1",
      "--runtime-config", '{"batchSize":4}', "--ttl", "10m", "--min-interval-seconds", "30",
      "--database-url", ownerUrl, "--json",
    ]);
    expect(replayApply.exitCode).toBe(0);
    expect(JSON.parse(replayApply.stdout).result).toMatchObject({ outcome: "replayed", replayed: true, resultingRevision: 2 });

    const conflictDigest = computeJobConfigPatchDigest({ enabled: false });
    const idemConflict = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath,
      "--expected-head", "2", "--approve-digest", conflictDigest,
      "--idempotency-key", "idem-cli-live-1", "--executor", "op-cli-1", "--approved-by", "chg-1",
      "--disable", "--force-critical", "--database-url", ownerUrl, "--json",
    ]);
    expect(idemConflict.exitCode).toBe(1);
    expect(JSON.parse(idemConflict.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_IDEMPOTENCY_CONFLICT");

    const revConflict = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath,
      "--expected-head", "1", "--approve-digest", conflictDigest,
      "--idempotency-key", "idem-cli-rev-conflict", "--executor", "op-cli-1", "--approved-by", "chg-1",
      "--disable", "--force-critical", "--database-url", ownerUrl, "--json",
    ]);
    expect(revConflict.exitCode).toBe(1);
    expect(JSON.parse(revConflict.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_REVISION_CONFLICT");

    // 5. Override expiry auto-reverts to baseRuntimeConfig
    await owner.query("UPDATE public.platform_job_controls SET override_expires_at = '2000-01-01T00:00:00.000Z' WHERE job_name = 'outbox-dispatch'");
    const revertedClaim = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "worker" }, 60);
    expect(revertedClaim).toMatchObject({
      acquired: true,
      configRevision: 2,
      runtimeConfig: { batchSize: 10, maxEventsPerRun: 50 },
      overrideExpiresAt: null,
    });
    await v4Ledger.finishJobRun("outbox-dispatch", revertedClaim.runId!, { triggerKind: "worker", invocationSource: "worker" }, "success", {
      checked: 0,
      updated: 0,
      failures: 0,
      skipped: false,
    });

    // 6. Critical job pause requires --force-critical, and --export-sql SQL executes directly in PG
    const renewalDiff = await runOpenlup([
      "jobs", "diff", "subscription-renewal", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--pause-for", "30m", "--database-url", ownerUrl, "--json",
    ]);
    expect(renewalDiff.exitCode).toBe(0);
    const renewalDiffBody = JSON.parse(renewalDiff.stdout) as {
      instanceKey: string;
      expectedHead: number;
      approvalDigest: string;
      requiresForceCritical: boolean;
    };
    expect(renewalDiffBody.instanceKey).toBe("subscription-renewal:retail");
    expect(renewalDiffBody.requiresForceCritical).toBe(true);

    const exportCritical = await runOpenlup([
      "jobs", "apply", "subscription-renewal", "--app", appPath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(renewalDiffBody.expectedHead), "--approve-digest", renewalDiffBody.approvalDigest,
      "--idempotency-key", "idem-cli-export-renewal-1", "--executor", "op-cli-1", "--approved-by", "chg-2",
      "--pause-for", "30m", "--force-critical", "--export-sql", "--json",
    ]);
    expect(exportCritical.exitCode).toBe(0);
    const exportedSql = (JSON.parse(exportCritical.stdout) as { sql: string }).sql;
    await owner.query(exportedSql);
    expect((await readPostgresJobConfig(owner, "subscription-renewal:retail"))[0]).toMatchObject({
      configRevision: 2,
      pausedUntil: "2099-01-01T00:30:00.000Z",
    });

    // 7. Composition codeLocked AND DB-only code_locked both beat --force-critical
    const lockDigest = computeJobConfigPatchDigest({ enabled: false });
    const lockRefused = await runOpenlup([
      "jobs", "apply", "erp-sync", "--app", appPath,
      "--expected-head", "1", "--approve-digest", lockDigest,
      "--idempotency-key", "idem-cli-locked-1", "--executor", "op-cli-1", "--approved-by", "chg-3",
      "--disable", "--force-critical", "--database-url", ownerUrl, "--json",
    ]);
    expect(lockRefused.exitCode).toBe(1);
    expect(JSON.parse(lockRefused.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_CODE_LOCKED");

    await owner.query("UPDATE public.platform_job_controls SET code_locked = true WHERE job_name = 'outbox-dispatch'");
    const dbLockDiff = await runOpenlup([
      "jobs", "diff", "outbox-dispatch", "--app", appPath,
      "--disable", "--database-url", ownerUrl, "--json",
    ]);
    expect(dbLockDiff.exitCode).toBe(1);
    expect(JSON.parse(dbLockDiff.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_CODE_LOCKED");
    const dbLockApply = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appPath,
      "--expected-head", "2", "--approve-digest", lockDigest,
      "--idempotency-key", "idem-cli-db-lock-1", "--executor", "op-cli-1", "--approved-by", "chg-4",
      "--disable", "--force-critical", "--database-url", ownerUrl, "--json",
    ]);
    expect(dbLockApply.exitCode).toBe(1);
    expect(JSON.parse(dbLockApply.stdout).findings[0]?.code).toBe("OPENLUP_E_JOB_CODE_LOCKED");
  });

  it("enforces settings content-hash CAS and serializes concurrent absent-row inserts under READ COMMITTED", async () => {
    await owner.query("DELETE FROM public.commerce_settings WHERE key = 'shipping_flat_minor'");

    const [raceA, raceB] = await Promise.all([
      runOpenlup([
        "settings", "apply", "shipping_flat_minor", "--value", "625",
        "--expected-digest", "absent", "--database-url", ownerUrl, "--json",
      ]),
      runOpenlup([
        "settings", "apply", "shipping_flat_minor", "--value", "635",
        "--expected-digest", "absent", "--database-url", ownerUrl, "--json",
      ]),
    ]);
    const codes = [raceA.exitCode, raceB.exitCode].sort();
    expect(codes).toEqual([0, 1]);
    const loser = raceA.exitCode === 1 ? raceA : raceB;
    expect(JSON.parse(loser.stdout).refusal.code).toBe("commerce_setting_revision_conflict");

    const installedValue = (await owner.query("SELECT value_minor FROM public.commerce_settings WHERE key = 'shipping_flat_minor'")).rows[0].value_minor;
    const expectedDigest = sha256(Number(installedValue));

    const mismatch = await runOpenlup([
      "settings", "apply", "shipping_flat_minor", "--value", "700",
      "--expected-digest", "0".repeat(64), "--database-url", ownerUrl, "--json",
    ]);
    expect(mismatch.exitCode).toBe(1);
    expect(JSON.parse(mismatch.stdout).refusal.code).toBe("commerce_setting_revision_conflict");

    const matched = await runOpenlup([
      "settings", "apply", "shipping_flat_minor", "--value", "700",
      "--expected-digest", expectedDigest, "--database-url", ownerUrl, "--json",
    ]);
    expect(matched.exitCode).toBe(0);

    // --export-sql --expected-digest absent succeeds once and raises 40001 on replay
    await owner.query("DELETE FROM public.commerce_settings WHERE key = 'shipping_flat_minor'");
    const exported = await runOpenlup([
      "settings", "apply", "shipping_flat_minor", "--value", "680",
      "--expected-digest", "absent", "--export-sql", "--rail", "native", "--json",
    ]);
    expect(exported.exitCode).toBe(0);
    const sql = (JSON.parse(exported.stdout) as { sql: string }).sql;
    await owner.query(sql);
    await expect(owner.query(sql)).rejects.toMatchObject({ code: "40001" });

    // $$ inside JSON payload does not break DO dollar-quoting on --export-sql --expected-digest absent
    await owner.query("DELETE FROM public.commerce_settings WHERE key = 'inventory_renewal_protection'");
    const dollarExport = await runOpenlup([
      "settings", "apply", "inventory_renewal_protection", "--value", '{"revision":"rev$$1","renewalProtectionDays":21}',
      "--expected-digest", "absent", "--export-sql", "--rail", "native", "--json",
    ]);
    expect(dollarExport.exitCode).toBe(0);
    const dollarSql = (JSON.parse(dollarExport.stdout) as { sql: string }).sql;
    await owner.query(dollarSql);
    await expect(owner.query(dollarSql)).rejects.toMatchObject({ code: "40001" });
  });

  it("supports starter policyAuthority: 'database' across seed preservation, startup verification, and renewal cadence", async () => {
    await owner.query(
      "DELETE FROM public.commerce_settings WHERE key IN ('inventory_renewal_protection', 'subscription_retry_schedule', 'checkout_recovery_reminders')",
    );
    const baseConfig = structuredClone(selectConfiguration());
    const dbConfig = {
      ...baseConfig,
      policyAuthority: "database" as const,
      renewal: { ...baseConfig.renewal, enabled: true },
    };
    const captureDir = join(tempDir, "starter-captures");
    const stock = createPostgresFulfillmentStockSyncPort(owner, {
      sourceKey: `starter-demo:${dbConfig.id}`,
      readLocalInventoryStock: async () => [],
    });

    await applyDemoSeed(dbConfig, {
      connection: owner,
      installRole: "postgres",
      runtimeRole: "starter_runtime",
      stock,
      close: async () => {},
    });

    // Fresh install under policyAuthority: 'database' MUST seed inventory_renewal_protection when absent
    expect(await readRenewalStockProtectionPolicy(owner)).toEqual(dbConfig.inventory.renewalProtection);

    const editProtection = await runOpenlup([
      "settings", "apply", "inventory_renewal_protection",
      "--value", '{"revision":"db-ops-2","renewalProtectionDays":21}',
      "--database-url", ownerUrl, "--json",
    ]);
    expect(editProtection.exitCode).toBe(0);

    const editRetry = await runOpenlup([
      "settings", "apply", "subscriptions.retrySchedule",
      "--value", '{"revision":"db-retry-2","backoffHours":[12,36,72]}',
      "--database-url", ownerUrl, "--json",
    ]);
    expect(editRetry.exitCode).toBe(0);

    // Re-running demo seed with policyAuthority: 'database' preserves DB edits
    await applyDemoSeed(dbConfig, {
      connection: owner,
      installRole: "postgres",
      runtimeRole: "starter_runtime",
      stock,
      close: async () => {},
    });

    expect(await readRenewalStockProtectionPolicy(owner)).toEqual({
      revision: "db-ops-2",
      renewalProtectionDays: 21,
    });
    const retryRow = await owner.query("SELECT value_text FROM public.commerce_settings WHERE key = 'subscription_retry_schedule'");
    expect(JSON.parse(retryRow.rows[0].value_text)).toEqual({
      revision: "db-retry-2",
      backoffHours: [12, 36, 72],
    });

    // Startup verification passes under policyAuthority: 'database', while default 'repo' catches drift
    const origin = createOriginPolicy(dbConfig, 0);
    const fixtureKeyring = { current: "fixture-only-acceptance-key-00000000000000" };
    await expect(
      composeNativeBindings(runtimeUrl, origin, baseConfig, fixtureKeyring, undefined, { captureDirectory: captureDir }),
    ).rejects.toThrow("starter_installed_policy_drift");

    const dbBindings = await composeNativeBindings(runtimeUrl, origin, dbConfig, fixtureKeyring, undefined, {
      captureDirectory: captureDir,
    });
    await dbBindings.close();

    // Renewal consumer omits retryCadence under policyAuthority: 'database' and uses DB backoffHours cleanly
    const renewalResult = await runScheduledRenewal(runtimeUrl, dbConfig, {
      diagnostics: true,
      capture: createPrivateCapture(captureDir),
    });
    expect(renewalResult.diagnostics?.state).toBe("idle");
  });
});
