import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  buildOutboxEnqueue,
  composeHandlers,
  runOutboxDispatchWorker,
  uniqueRegistry,
  type OutboxDispatchConfig,
  type OutboxHandler,
} from "@openlup/outbox";
import { createPostgresOutboxStore } from "@openlup/outbox/postgres";
import { evaluateJobHealth } from "@openlup/platform/composition";
import { createPostgresDeliveryAlignmentPort, createPostgresFulfillmentStockSyncPort } from "@openlup/platform/fulfillment";
import { readRenewalStockProtectionPolicy } from "@openlup/platform/inventory";
import { createPostgresPlatformJobRunLedger } from "@openlup/platform/job-ledger";
import { applyAppUpgrade, planAppUpgrade } from "@openlup/platform/lifecycle";
import {
  createPlatformPostgresMigrationRunner,
  qualifiedPostgresStartupOptions,
  type PlatformPostgresInstallation,
} from "@openlup/platform/migrations";
import { createPollingWorker, runScheduledJob } from "@openlup/platform/scheduler";
import { buildDunningRetryAttemptKeys } from "@openlup/platform/subscriptions";
import { applyDemoSeed, demonstrationMarker } from "../../examples/neutral-store/installation/install.ts";
import { composeNativeBindings } from "../../examples/neutral-store/host/native-composition.ts";
import { createOriginPolicy } from "../../examples/neutral-store/host/origin-policy.ts";
import { createStarterStoreJobs } from "../../examples/neutral-store/host/store-jobs.ts";
import { loadStoreMount } from "../../examples/neutral-store/host/store-operations.ts";
import { createApplication } from "../../examples/neutral-store/host/server.ts";
import { selectConfiguration } from "../../examples/neutral-store/owned/store.config.ts";
import { starterUpgradeSnapshot } from "../../scripts/packages/starter-snapshot.ts";
import { packWorkspaceTarballs } from "../helpers/packWorkspaceTarball.js";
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
const STARTER_ROOT = resolve(REPO_ROOT, "examples/neutral-store");
const OPENLUP_BIN = resolve(REPO_ROOT, "packages/platform/src/lifecycle/openlup.mjs");
const PASSWORD = "synthetic-conformance";

const OUTBOX_CONFIG: OutboxDispatchConfig = {
  batchSize: 5,
  maxEventsPerRun: 10,
  maxAttempts: 5,
  visibilitySeconds: 120,
  backoffBaseSeconds: 1,
  backoffCapSeconds: 60,
  snoozeSeconds: 30,
  maxSnoozes: 10,
  softBudgetMs: 30_000,
};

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
  cwd = REPO_ROOT,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [OPENLUP_BIN, ...args], {
      cwd,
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

async function callSql(db: Pool | PoolClient, fn: string, args: unknown[]) {
  const res = await db.query(
    `SELECT public.${fn}(${args.map((_, idx) => `$${idx + 1}`).join(",")}) AS result`,
    args,
  );
  return res.rows[0]?.result;
}

async function installPackedTarballs(targetDir: string, tarballs: Readonly<Record<string, string>>): Promise<void> {
  const targetModules = join(targetDir, "node_modules");
  const repoModules = join(REPO_ROOT, "node_modules");
  await mkdir(targetModules, { recursive: true });
  for (const entry of await readdir(repoModules)) {
    if (entry === "@openlup") continue;
    await symlink(join(repoModules, entry), join(targetModules, entry), "dir");
  }
  const scopeDir = join(targetModules, "@openlup");
  await mkdir(scopeDir, { recursive: true });
  for (const [pkgShort, tgzPath] of Object.entries(tarballs)) {
    const dest = join(scopeDir, pkgShort);
    await mkdir(dest, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "--strip-components=1", "-C", dest], { stdio: "pipe" });
  }
}

describe("Coffee Store North Star E2E & Verified Upgrade Survival", () => {
  let container: PostgresContainer | undefined;
  let owner: Pool;
  let runtime: Pool;
  let ownerUrl: string;
  let runtimeUrl: string;
  let tempDir: string;
  let tarballs: Record<string, string>;

  beforeAll(async () => {
    tempDir = await realpath(await mkdtemp(join(tmpdir(), "openlup-coffee-north-star-")));
    const packDir = join(tempDir, "packs");
    const packages = ["core", "outbox", "platform"] as const;
    // The test runner builds these packages before starting workers. Packing must not rebuild their shared dist trees.
    const packed = await packWorkspaceTarballs(packages.map(name => join(REPO_ROOT, "packages", name)), packDir);
    tarballs = Object.fromEntries(packages.map((name, index) => [name, packed[index]!]));

    container = await runPostgresContainer({ name: `coffee-north-star-${process.pid}`, password: PASSWORD });
    if (!(await waitForPostgresTcpReady(container.connectionString))) {
      throw new Error("Coffee Store PostgreSQL unavailable");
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

    await owner.query(`
      CREATE TABLE IF NOT EXISTS public.test_coffee_effect_receipts (
        event_id uuid NOT NULL,
        effect_key text NOT NULL,
        recorded_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (event_id, effect_key)
      );
      GRANT SELECT, INSERT, DELETE ON public.test_coffee_effect_receipts TO PUBLIC;
    `);

    const rt = new URL(ownerUrl);
    rt.username = "starter_runtime";
    rt.password = PASSWORD;
    runtimeUrl = rt.toString();
    runtime = new Pool({ connectionString: runtimeUrl, max: 4 });
  }, postgresSetupTimeoutMs);

  afterAll(async () => {
    await closePostgres(container, [runtime, owner]);
    await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
  }, postgresTeardownTimeoutMs);

  beforeEach(async () => {
    await owner.query(`
      DELETE FROM public.test_coffee_effect_receipts;
      DELETE FROM public.outbox_events;
      DELETE FROM public.platform_job_config_receipts;
      DELETE FROM public.platform_job_runs;
      DELETE FROM public.platform_job_controls;
    `);
  });

  it("proves Coffee Store lifecycle, shared outbox ERP dedup, late delivery alignment, pause/TTL/receipt controls, and runner switch", async () => {
    const implStartedAt = performance.now();
    const baseConfig = structuredClone(selectConfiguration());
    const coffeeConfig = {
      ...baseConfig,
      policyAuthority: "database" as const,
      renewal: { ...baseConfig.renewal, enabled: true },
    };
    const captureDir = join(tempDir, "coffee-captures");
    const stock = createPostgresFulfillmentStockSyncPort(owner, {
      sourceKey: `starter-demo:${coffeeConfig.id}`,
      readLocalInventoryStock: async () => [],
    });

    await applyDemoSeed(coffeeConfig, {
      connection: owner,
      installRole: "postgres",
      runtimeRole: "starter_runtime",
      stock,
      close: async () => {},
    });

    // Seed an active database policy edit and prove survival under re-seed
    const editRes = await runOpenlup([
      "settings", "apply", "inventory_renewal_protection",
      "--value", '{"revision":"coffee-db-2","renewalProtectionDays":21}',
      "--database-url", ownerUrl, "--json",
    ]);
    expect(editRes.exitCode).toBe(0);
    await applyDemoSeed(coffeeConfig, {
      connection: owner,
      installRole: "postgres",
      runtimeRole: "starter_runtime",
      stock,
      close: async () => {},
    });
    expect(await readRenewalStockProtectionPolicy(owner)).toEqual({
      revision: "coffee-db-2",
      renewalProtectionDays: 21,
    });
    const nativeBindings = await composeNativeBindings(
      runtimeUrl,
      createOriginPolicy(coffeeConfig, 0),
      coffeeConfig,
      { current: "fixture-only-acceptance-key-00000000000000" },
      undefined,
      { captureDirectory: captureDir },
    );
    await nativeBindings.close();

    // Shared outbox composition (email + ERP sync) with durable per-(event_id, effect) dedup receipts
    let emailExecutions = 0;
    let erpExecutions = 0;
    let failErpOnce = true;
    const effectHandler = (effectKey: "email" | "erp_sync"): OutboxHandler => ({
      eventType: "order.coffee.paid",
      timeoutMs: 2_000,
      async handle(event) {
        if (effectKey === "erp_sync" && failErpOnce) {
          failErpOnce = false;
          return { kind: "retry", reason: "erp_transient_outage" };
        }
        const inserted = await runtime.query(
          "INSERT INTO public.test_coffee_effect_receipts (event_id, effect_key) VALUES ($1::uuid, $2) ON CONFLICT DO NOTHING RETURNING event_id",
          [event.id, effectKey],
        );
        if (inserted.rows.length > 0) {
          if (effectKey === "email") emailExecutions += 1;
          else erpExecutions += 1;
        }
        return { kind: "processed", detail: { effectKey } };
      },
    });
    const sharedHandler = composeHandlers(effectHandler("email"), effectHandler("erp_sync"));
    const outboxStore = createPostgresOutboxStore(runtime);
    const registry = uniqueRegistry([sharedHandler]);
    const v4Ledger = createPostgresPlatformJobRunLedger(runtime, {
      releaseCorrelation: () => ({ releaseSha: "coffee-sha" }),
      defaultFailureReason: "coffee_job_failed",
      protocol: "v4",
    });

    await owner.query(
      `INSERT INTO public.platform_job_controls (job_name, enabled, active_driver, allowed_trigger_kinds, base_runtime_config)
       VALUES
         ('outbox-dispatch', true, 'worker', ARRAY['worker','scheduler','operator']::text[], '{"batchSize":5}'::jsonb),
         ('coffee-roast-reminder', true, 'scheduler', ARRAY['scheduler','worker','operator']::text[], '{}'::jsonb)`,
    );
    let reminderRuns = 0;
    const customReminderJob = {
      definitionId: "coffee-roast-reminder",
      scope: "coffee",
      owner: "store" as const,
      editability: "editable" as const,
      sourcePointer: "owned/host-mount.ts#coffeeReminder",
      schedule: { kind: "cadence_seconds" as const, seconds: 300 },
      fencing: "outer_lease" as const,
      lease: { seconds: 120 },
      run: async () => {
        reminderRuns += 1;
        return { checked: 1, updated: 1, failures: 0, skipped: false };
      },
    };
    const lockedErpJob = {
      definitionId: "erp-inventory-sync",
      scope: "erp",
      owner: "store" as const,
      editability: "codeLocked" as const,
      sourcePointer: "owned/host-mount.ts#erpSync",
      schedule: { kind: "cadence_seconds" as const, seconds: 300 },
      fencing: "outer_lease" as const,
      lease: { seconds: 120 },
      run: async () => ({ checked: 0, updated: 0, failures: 0, skipped: false }),
    };
    const coffeeJobs = createStarterStoreJobs({
      storeId: "coffee-north-star",
      profile: "native-qualified-v2",
      buildId: "coffee-v1",
      locked: ["erp-inventory-sync"],
      outboxDispatch: {
        requiredEffects: ["email", "erp_sync"],
        budgetMs: 10_000,
        hostTimeoutMs: 30_000,
        runDispatch: async () => {
          const res = await runOutboxDispatchWorker({
            store: outboxStore,
            registry,
            config: OUTBOX_CONFIG,
          });
          return {
            checked: res.checked,
            updated: res.updated,
            failures: res.failures,
            skipped: res.skipped,
          };
        },
      },
      customJobs: [customReminderJob, lockedErpJob],
    });

    const appModulePath = join(tempDir, "coffee-jobs-app.mjs");
    await writeFile(
      appModulePath,
      [
        `import { createStarterStoreJobs } from ${JSON.stringify(pathToFileURL(resolve(STARTER_ROOT, "host/store-jobs.ts")).href)};`,
        "export function createJobsInput() {",
        "  const composition = createStarterStoreJobs({",
        "    storeId: 'coffee-north-star',",
        "    profile: 'native-qualified-v2',",
        "    buildId: 'coffee-v1',",
        "    locked: ['erp-inventory-sync'],",
        "    outboxDispatch: { requiredEffects: ['email', 'erp_sync'], budgetMs: 10000, hostTimeoutMs: 30000, runDispatch: async () => {} },",
        "    customJobs: [",
        "      { definitionId: 'coffee-roast-reminder', scope: 'coffee', owner: 'store', editability: 'editable', sourcePointer: 'owned/host-mount.ts', schedule: { kind: 'cadence_seconds', seconds: 300 }, fencing: 'outer_lease', lease: { seconds: 120 }, run: async () => {} },",
        "      { definitionId: 'erp-inventory-sync', scope: 'erp', owner: 'store', editability: 'codeLocked', sourcePointer: 'owned/host-mount.ts', schedule: { kind: 'cadence_seconds', seconds: 300 }, fencing: 'outer_lease', lease: { seconds: 120 }, run: async () => {} },",
        "    ],",
        "  });",
        "  return { composition, runnerMode: 'http-cron', runtimeIdentityStatus: 'matched' };",
        "}",
      ].join("\n"),
    );

    // Enqueue one paid order event; 1st drain email runs & ERP fails, 2nd drain ERP retries without re-sending email
    const orderId = randomUUID();
    const enqueueQuery = buildOutboxEnqueue({
      aggregateType: "coffee_orders",
      aggregateId: orderId,
      eventType: "order.coffee.paid",
      idempotencyKey: `coffee-paid:${orderId}`,
      payload: { orderId },
    });
    const insertedOutbox = await owner.query(enqueueQuery.text, [...enqueueQuery.values]);
    const outboxEventId = String(insertedOutbox.rows[0].id);

    await runScheduledJob(coffeeJobs.jobs.find(j => j.id === "outbox-dispatch")!, {
      invocation: { triggerKind: "worker", invocationSource: "coffee-worker" },
    });
    expect(emailExecutions).toBe(1);
    expect(erpExecutions).toBe(0);
    await owner.query("UPDATE public.outbox_events SET available_at = now() - interval '5 seconds' WHERE id = $1::uuid", [outboxEventId]);

    await runScheduledJob(coffeeJobs.jobs.find(j => j.id === "outbox-dispatch")!, {
      invocation: { triggerKind: "worker", invocationSource: "coffee-worker" },
    });
    expect(emailExecutions).toBe(1);
    expect(erpExecutions).toBe(1);
    expect((await owner.query("SELECT status FROM public.outbox_events WHERE id = $1::uuid", [outboxEventId])).rows[0].status).toBe("processed");

    // Live TTL override + simulated lost response recovery via openlup jobs receipt + emergency pause + operator override
    const diffRes = await runOpenlup([
      "jobs", "diff", "outbox-dispatch", "--app", appModulePath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--runtime-config", '{"batchSize":3}', "--ttl", "15m", "--database-url", ownerUrl, "--json",
    ]);
    expect(diffRes.exitCode).toBe(0);
    const diffJson = JSON.parse(diffRes.stdout) as { approvalDigest: string; expectedHead: number };

    const applyRes = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appModulePath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(diffJson.expectedHead), "--approve-digest", diffJson.approvalDigest,
      "--idempotency-key", "idem-coffee-ttl-1", "--executor", "op-coffee", "--approved-by", "chg-coffee-1",
      "--runtime-config", '{"batchSize":3}', "--ttl", "15m", "--database-url", ownerUrl, "--json",
    ]);
    expect(applyRes.exitCode).toBe(0);

    // Lost response recovery: receipt lookup + idempotent retry replay of apply
    const receiptCheck = await runOpenlup([
      "jobs", "receipt", "outbox-dispatch", "--key", "idem-coffee-ttl-1", "--database-url", ownerUrl, "--json",
    ]);
    expect(receiptCheck.exitCode).toBe(0);
    expect(JSON.parse(receiptCheck.stdout).receipt).toMatchObject({ resultingRevision: 2 });
    const replayApplyRes = await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appModulePath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(diffJson.expectedHead), "--approve-digest", diffJson.approvalDigest,
      "--idempotency-key", "idem-coffee-ttl-1", "--executor", "op-coffee", "--approved-by", "chg-coffee-1",
      "--runtime-config", '{"batchSize":3}', "--ttl", "15m", "--database-url", ownerUrl, "--json",
    ]);
    expect(replayApplyRes.exitCode).toBe(0);
    expect(JSON.parse(replayApplyRes.stdout).result).toMatchObject({
      replayed: true,
      resultingRevision: 2,
    });

    // Emergency pause stops worker claim and permits explicit operator override
    const pauseDiff = JSON.parse((await runOpenlup([
      "jobs", "diff", "outbox-dispatch", "--app", appModulePath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--pause-for", "30m", "--database-url", ownerUrl, "--json",
    ])).stdout) as { approvalDigest: string; expectedHead: number };
    expect((await runOpenlup([
      "jobs", "apply", "outbox-dispatch", "--app", appModulePath, "--as-of", "2099-01-01T00:00:00.000Z",
      "--expected-head", String(pauseDiff.expectedHead), "--approve-digest", pauseDiff.approvalDigest,
      "--idempotency-key", "idem-coffee-pause-2", "--executor", "op-coffee", "--approved-by", "chg-coffee-2",
      "--pause-for", "30m", "--force-critical", "--database-url", ownerUrl, "--json",
    ])).exitCode).toBe(0);

    expect(await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "worker", invocationSource: "coffee-worker" }, 60)).toMatchObject({
      acquired: false,
      reason: "job_paused",
    });
    const opClaim = await v4Ledger.claimJobRun("outbox-dispatch", { triggerKind: "operator", invocationSource: "manual_admin" }, 60, {
      overridePause: true,
    });
    expect(opClaim.acquired).toBe(true);
    await v4Ledger.finishJobRun("outbox-dispatch", opClaim.runId!, { triggerKind: "operator", invocationSource: "manual_admin" }, "success", {
      checked: 0, updated: 0, failures: 0, skipped: false,
    });

    // Switch between HTTP cron (/api/cron/coffee-roast-reminder) and worker (createPollingWorker)
    const cronBindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(coffeeConfig, 0), coffeeConfig, { current: "fixture-only-acceptance-key-00000000000000" }, undefined, { captureDirectory: captureDir });
    const cronServer = createApplication(
      cronBindings,
      coffeeConfig,
      0,
      { dataMode: "preview" },
      {
        storeOperations: [],
        storeJobs: {
          composition: coffeeJobs,
          cronSecretEnv: () => ({ CRON_SECRET: "coffee-secret" }),
          lease: v4Ledger,
        },
      },
    ).listen(0, "127.0.0.1");
    try {
      await new Promise<void>(ok => cronServer.once("listening", ok));
      const port = (cronServer.address() as { port: number }).port;
      const httpCronRes = await fetch(`http://127.0.0.1:${port}/api/cron/coffee-roast-reminder`, {
        method: "POST",
        headers: { authorization: "Bearer coffee-secret" },
      });
      expect(httpCronRes.status).toBe(200);
    } finally {
      cronServer.closeAllConnections?.();
      await new Promise<void>((ok, fail) => cronServer.close(err => (err ? fail(err) : ok()))).catch(() => undefined);
      await cronBindings.close();
    }

    const worker = createPollingWorker({
      jobs: [{ ...coffeeJobs.jobs.find(j => j.id === "coffee-roast-reminder")!, intervalMs: 60_000 }],
      lease: v4Ledger,
      invocationSource: "coffee-worker",
    });
    try {
      const job = "coffee-roast-reminder";
      const cron = { triggerKind: "scheduler" as const, invocationSource: "starter-http-cron" };
      const successor = { triggerKind: "worker" as const, invocationSource: "coffee-worker" };
      const summary = { checked: 0, updated: 0, failures: 0, skipped: false };
      const held = await v4Ledger.claimJobRun(job, cron, 120);
      expect(held.acquired).toBe(true);
      expect(await worker.runOnce(job)).toEqual({ status: "skipped", reason: "lease_active" });
      expect(reminderRuns).toBe(1);

      // Simulate the old host disappearing. Only the fixture owner advances the lease past expiry.
      expect((await owner.query(`UPDATE public.platform_job_controls SET lease_until = now() - interval '1 second'
        WHERE job_name = $1 AND lease_token = $2`, [job, held.runId])).rowCount).toBe(1);
      const next = await v4Ledger.claimJobRun(job, successor, 120);
      expect(next.acquired).toBe(true);
      // A late finish from the old host must leave the new lease intact.
      expect(await v4Ledger.finishJobRun(job, held.runId!, cron, "success", summary)).toBe(false);
      expect(await worker.runOnce(job)).toEqual({ status: "skipped", reason: "lease_active" });
      expect(reminderRuns).toBe(1);
      expect(await v4Ledger.finishJobRun(job, next.runId!, successor, "success", summary)).toBe(true);
      expect(await worker.runOnce(job)).toMatchObject({ status: "completed" });
    } finally {
      await worker.stop();
    }
    expect(reminderRuns).toBe(2);

    const doctorWorker = await runOpenlup([
      "jobs", "doctor", "--app", appModulePath, "--runner-mode", "worker", "--json",
    ]);
    expect([0, 1]).toContain(doctorWorker.exitCode);
    expect(evaluateJobHealth({ composition: coffeeJobs, runnerMode: "http-cron", asOf: "2099-01-01T00:00:00.000Z" }).jobs.length).toBeGreaterThanOrEqual(2);

    // Purchase -> payment decline -> recovery -> renewal -> late delivery alignment (monotonic cycle extension)
    const verifyStartedAt = performance.now();
    const subId = randomUUID();
    const clientId = randomUUID();
    const sourceKey = randomUUID();
    const skuCode = "ASTER-DAWN-60";
    const cycleAt = "2099-05-01T00:00:00.000Z";
    await owner.query("INSERT INTO public.fulfillment_ports (port_key, provider_type, routable) VALUES ('fixture-port', '3pl', true) ON CONFLICT DO NOTHING");
    await owner.query(
      `INSERT INTO public.fulfillment_stock_current
         (source_key, sku, total_quantity, for_sale_quantity, reserved_unavailable_quantity,
          inventory_class, last_synced_at, stale_after, sync_run_id, idempotency_key, operation_fingerprint)
       VALUES ($1, $2, 10, 10, 0, 'sellable', $3::timestamptz, $3::timestamptz + interval '1 year', 'ref', $2, $4)`,
      [sourceKey, skuCode, cycleAt, "a".repeat(64)],
    );
    await owner.query("INSERT INTO public.clients (id, email) VALUES ($1::uuid, $2)", [clientId, `${clientId}@coffee.invalid`]);
    await owner.query("INSERT INTO public.subscriptions (id, client_id, cadence_days, next_cycle_at) VALUES ($1::uuid, $2::uuid, 30, $3::timestamptz)", [subId, clientId, cycleAt]);
    await owner.query(
      `INSERT INTO public.subscription_renewal_terms
         (subscription_id, next_cycle_number, currency_code, stock_source_key, settlement_channel_key, unattended_charge_authorized_at, authorization_ref)
       VALUES ($1::uuid, 2, 'XXX', $2, 'sandbox', $3::timestamptz, 'coffee-mandate')`,
      [subId, sourceKey, cycleAt],
    );
    await owner.query(
      "INSERT INTO public.subscription_renewal_term_lines (subscription_id, line_ordinal, sku, quantity, unit_amount_minor) VALUES ($1::uuid, 1, $2, 1, 1500)",
      [subId, skuCode],
    );

    const cycleSnapshot = {
      contractVersion: "platform.subscription.renewal.v1",
      subscriptionId: subId,
      clientId,
      scheduledAt: cycleAt,
      cycleNumber: 2,
      currency: "XXX",
      stockSourceKey: sourceKey,
      settlementChannelKey: "sandbox",
      authorizationRef: "coffee-mandate",
      payerAccountRef: null,
      totalAmountMinor: 1500,
      lines: [{ lineOrdinal: 1, sku: skuCode, quantity: 1, unitAmountMinor: 1500 }],
    };
    const opFp = createHash("sha256").update(JSON.stringify(cycleSnapshot)).digest("hex");
    const opKey = await callSql(owner, "subscription_renewal_identity", [subId, cycleAt]) as string;
    const claimed = await callSql(owner, "subscription_claim_due_renewal", [opKey, opFp, cycleSnapshot, "coffee", 300, cycleAt]) as {
      operationId: string;
      claimToken: string;
    };
    await callSql(owner, "fulfillment_reserve_subscription_renewal", [claimed.operationId, claimed.claimToken, 900, cycleAt]);
    const prep = await callSql(owner, "commerce_prepare_subscription_renewal", [claimed.operationId, claimed.claimToken, cycleAt]) as {
      settlementIntentId: string;
      orderId: string;
    };
    await callSql(owner, "commerce_acknowledge_subscription_renewal_attempt", [claimed.operationId, opFp, "coffee-ack", cycleAt]);
    await callSql(owner, "subscription_retry_apply_failure", [
      claimed.operationId,
      `coffee-fail-${claimed.operationId}-0`,
      {
        attemptSequence: 0,
        logicalCycleNumber: 3,
        occurredAt: cycleAt,
        failureClass: "soft_retryable",
        reason: "declined",
        externalRef: "attempt-0",
        evidenceKey: "decline-0",
        firstRecordedAt: cycleAt,
      },
    ]);
    await callSql(owner, "subscription_retry_open_case", [claimed.operationId, "failed", "/recover"]);
    const keys = buildDunningRetryAttemptKeys({ operationIdentityKey: opKey, logicalCycleNumber: 3, attemptSequence: 1, settlementChannelKey: "sandbox" });
    await callSql(runtime, "subscription_retry_prepare", [
      claimed.operationId,
      keys.executionIdempotencyKey,
      {
        paymentIntentId: prep.settlementIntentId,
        orderRef: prep.orderId,
        amountMinor: 1500,
        currency: "XXX",
        idempotencyKey: keys.executionIdempotencyKey,
        providerIdempotencyKey: keys.externalIdempotencyKey,
        providerRequestFingerprint: "b".repeat(64),
        paymentMethodRef: "card-recovered",
      },
      "2099-05-02T01:00:00.000Z",
    ]);
    const recoverAt = "2099-05-02T01:05:00.000Z";
    const simFp = "e".repeat(64);
    const simAttempt = await callSql(owner, "payment_simulator_begin_attempt", [
      `coffee-capture:${claimed.operationId}`,
      prep.settlementIntentId,
      simFp,
      {},
      recoverAt,
    ]) as { id: string };
    const simObs = await callSql(owner, "payment_simulator_record_observation", [
      simAttempt.id,
      `coffee-capture-obs:${claimed.operationId}`,
      simFp,
      "captured",
      recoverAt,
    ]) as { id: string };
    await callSql(runtime, "subscription_retry_record_recovery", [
      claimed.operationId,
      `coffee-recover-${claimed.operationId}`,
      {
        attemptSequence: 1,
        logicalCycleNumber: 3,
        occurredAt: recoverAt,
        amountMinor: 1500,
        currency: "XXX",
        prepareKey: keys.executionIdempotencyKey,
        externalRef: "attempt-1-ok",
        evidenceKey: `sandbox:${simObs.id}`,
        sourceKind: "accepted_event",
        sourceReference: simObs.id,
        attemptRef: simAttempt.id,
        observedStatus: "captured",
        observedAt: recoverAt,
        payloadFingerprint: simFp,
        firstRecordedAt: recoverAt,
        template: "recovered",
      },
    ]);

    // Delivery alignment monotonic check: late arrival pushes next_cycle_at forward and never earlier on replay
    const shipmentId = randomUUID();
    await owner.query("INSERT INTO public.fulfillment_shipments (id, order_id, port_key, provider_type, create_idempotency_key) VALUES ($1::uuid, $2::uuid, 'fixture-port', '3pl', $3)", [shipmentId, prep.orderId, `ship-${shipmentId}`]);
    await callSql(owner, "subscription_delivery_alignment_set_mode", ["auto_align"]);
    await owner.query("INSERT INTO public.commerce_order_holds (order_id, reason, status, idempotency_key) VALUES ($1::uuid, 'fulfillment_exception', 'active', $2)", [prep.orderId, `hold-${prep.orderId}`]);

    const alignmentPort = createPostgresDeliveryAlignmentPort(owner);
    const lateArrival = await alignmentPort.recordArrival({
      requestKey: `late-arrival-${shipmentId}`,
      parcelRef: shipmentId,
      deliveredAt: "2099-05-20T12:00:00.000Z",
      evidenceRef: `evidence:${shipmentId}`,
    });
    expect(lateArrival.disposition).toBe("aligned");
    expect(Date.parse(lateArrival.nextCycleAt!)).toBeGreaterThan(Date.parse("2099-06-01T01:05:00.000Z"));
    const replayedArrival = await alignmentPort.recordArrival({
      requestKey: `late-arrival-${shipmentId}`,
      parcelRef: shipmentId,
      deliveredAt: "2099-05-20T12:00:00.000Z",
      evidenceRef: `evidence:${shipmentId}`,
    });
    expect(replayedArrival.replayed).toBe(true);
    expect(replayedArrival.nextCycleAt).toBe(lateArrival.nextCycleAt);
    const verifyMs = Math.round(performance.now() - verifyStartedAt);
    const implMs = Math.round(verifyStartedAt - implStartedAt);
    const starterJobsSource = await readFile(resolve(STARTER_ROOT, "host/store-jobs.ts"), "utf8");
    expect(starterJobsSource).not.toMatch(/from\s+['"]\.\.\/owned\/host-mount|@openlup\/platform\/subscriptions/u);
    console.info(`coffee-north-star metrics implMs=${implMs} verifyMs=${verifyMs}`);
  });

  it("proves Upgrade Survival (1.14->1.15 no auto-activation, 1.15-rc1->rc2 full & thin skeleton storeJobs preservation)", async () => {
    const skeletonMod = await import(pathToFileURL(resolve(STARTER_ROOT, "skeleton-extract.mjs")).href) as {
      projectToSkeletonSnapshot(snapshot: { version: string; files: Record<string, string>; regions?: Record<string, string> }): {
        version: string;
        files: Record<string, string>;
        regions?: Record<string, string>;
      };
    };

    // A. 1.14 -> 1.15 on full layout with 1.14-style owned/host-mount.ts (no storeJobs): stays unmounted & cron disabled
    const full14Dir = join(tempDir, "store-full-14-to-15");
    execFileSync(process.execPath, [resolve(STARTER_ROOT, "extract.mjs"), full14Dir], { stdio: "pipe" });
    await installPackedTarballs(full14Dir, tarballs);

    const mount14Bytes = "export const storeOperations = [];\nexport const providerBindings = undefined;\nexport const providerWebhookRoutes = [];\n";
    await writeFile(join(full14Dir, "owned/host-mount.ts"), mount14Bytes);
    const to15 = starterUpgradeSnapshot(full14Dir, "1.15.0");
    const editedServer = `${to15.files["host/server.ts"]}\n// 1.14 server stub.\n`;
    const from14 = { ...to15, version: "1.14.0", files: { ...to15.files, "host/server.ts": editedServer } };
    await writeFile(join(full14Dir, "host/server.ts"), editedServer);

    const plan14 = await planAppUpgrade({ root: full14Dir, from: from14, to: to15, schemaVersion: 0 });
    expect(plan14.conflicts).toEqual([]);
    await applyAppUpgrade({ root: full14Dir, from: from14, to: to15, schemaVersion: 0 });
    expect(await readFile(join(full14Dir, "owned/host-mount.ts"), "utf8")).toBe(mount14Bytes);
    const loaded14 = await loadStoreMount(() => import(pathToFileURL(join(full14Dir, "owned/host-mount.ts")).href));
    expect(loaded14.storeJobs).toBeUndefined();
    const srv14Mod = await import(pathToFileURL(join(full14Dir, "host/server.ts")).href) as {
      createApplication: typeof createApplication;
    };
    const srv14 = srv14Mod.createApplication(undefined, selectConfiguration(), 0, { dataMode: "preview" }, loaded14).listen(0, "127.0.0.1");
    try {
      await new Promise<void>(ok => srv14.once("listening", ok));
      const port14 = (srv14.address() as { port: number }).port;
      expect((await fetch(`http://127.0.0.1:${port14}/api/cron/outbox-dispatch`)).status).toBe(404);
    } finally {
      srv14.closeAllConnections?.();
      await new Promise<void>((ok, fail) => srv14.close(err => (err ? fail(err) : ok()))).catch(() => undefined);
    }

    // B. 1.15-rc1 -> 1.15-rc2 on BOTH full and 8-file thin skeleton layouts with active coffee storeJobs
    const fullDir = join(tempDir, "store-full-rc");
    const skelDir = join(tempDir, "store-skel-rc");
    execFileSync(process.execPath, [resolve(STARTER_ROOT, "extract.mjs"), fullDir], { stdio: "pipe" });
    execFileSync(process.execPath, [resolve(STARTER_ROOT, "extract.mjs"), skelDir, "--skeleton"], { stdio: "pipe" });
    await installPackedTarballs(fullDir, tarballs);
    await installPackedTarballs(skelDir, tarballs);

    const coffeeMountSource = [
      "import { composeStoreJobs } from '@openlup/platform/composition';",
      "export const storeOperations = [];",
      "export const providerBindings = undefined;",
      "export const providerWebhookRoutes = [];",
      "export const storeJobs = {",
      "  runnerMode: 'http-cron',",
      "  runtimeIdentityStatus: 'matched',",
      "  cronSecretEnv: () => ({ CRON_SECRET: 'coffee-upgrade-secret' }),",
      "  lease: {",
      "    async claimJobRun() { return { acquired: true, runId: 'coffee-upgrade-run' }; },",
      "    async finishJobRun() { return true; },",
      "  },",
      "  composition: composeStoreJobs([",
      "    {",
      "      definitionId: 'coffee-roast-reminder',",
      "      scope: 'coffee',",
      "      owner: 'store',",
      "      editability: 'editable',",
      "      sourcePointer: 'owned/host-mount.ts',",
      "      schedule: { kind: 'cadence_seconds', seconds: 300 },",
      "      fencing: 'outer_lease',",
      "      lease: { seconds: 120 },",
      "      run: async () => ({ checked: 1, updated: 1, failures: 0, skipped: false }),",
      "    },",
      "  ], { storeId: 'coffee-upgrade-store', profile: 'native', buildId: 'coffee-rc-1' }),",
      "};",
      "",
    ].join("\n");

    for (const [label, dir, jobsRel, serverRel] of [
      ["full", fullDir, "host/store-jobs.ts", "host/server.ts"],
      ["skeleton", skelDir, "_managed/host/store-jobs.ts", "_managed/host/server.ts"],
    ] as const) {
      await writeFile(join(dir, "owned/host-mount.ts"), coffeeMountSource);
      const rc2Raw = starterUpgradeSnapshot(dir, "1.15.0");
      const rc2 = label === "skeleton"
        ? { ...rc2Raw, version: "1.15.2" }
        : rc2Raw;
      const rc1Server = `${rc2.files[serverRel]}\n// rc1 managed comment\n`;
      const rc1 = { ...rc2, version: "1.15.1", files: { ...rc2.files, [serverRel]: rc1Server } };
      await writeFile(join(dir, serverRel), rc1Server);

      const plan = await planAppUpgrade({ root: dir, from: rc1, to: rc2, schemaVersion: 0 });
      expect(plan.conflicts, label).toEqual([]);
      const applied = await applyAppUpgrade({ root: dir, from: rc1, to: rc2, schemaVersion: 0 });
      expect(applied.applied, label).toContain(serverRel);
      expect(await readFile(join(dir, "owned/host-mount.ts"), "utf8"), label).toBe(coffeeMountSource);

      const doctor = await runOpenlup(["jobs", "doctor", "--app", join(dir, jobsRel), "--runner-mode", "http-cron", "--json"], dir);
      expect(doctor.exitCode, `${label}: ${doctor.stdout} ${doctor.stderr}`).toBe(0);
      const docBody = JSON.parse(doctor.stdout) as { report: { jobs: Array<{ instanceKey: string }> } };
      expect(docBody.report.jobs.map(j => j.instanceKey)).toEqual(["coffee-roast-reminder"]);

      await mkdir(join(dir, "dist"), { recursive: true });
      await writeFile(join(dir, "dist/index.html"), "<!doctype html><html><body></body></html>\n");
      if (label === "skeleton") {
        await mkdir(join(dir, "owned/client/dist"), { recursive: true });
        await writeFile(join(dir, "owned/client/dist/index.html"), "<!doctype html><html><body></body></html>\n");
      }

      // Verify upgraded HTTP /api/cron/coffee-roast-reminder serves 200 through host/server.ts or _managed/host/server.ts
      const srvMod = await import(pathToFileURL(join(dir, serverRel)).href) as {
        createApplication: typeof createApplication;
        starterArtifacts: typeof import("../../examples/neutral-store/host/server.ts").starterArtifacts;
      };
      const mountMod = await import(pathToFileURL(join(dir, "owned/host-mount.ts")).href);
      const adapterRel = label === "skeleton" ? "owned/adapters.ts" : "owned/fulfillment-adapter.ts";
      const carrier = await import(pathToFileURL(join(dir, adapterRel)).href);
      let rates = 0;
      const recipe = {
        providerRef: "carrier", country: "US", currency: "USD",
        packageFor: (grams: number) => grams > 1000 ? "box" : "mailer",
        rate: async () => { rates++; return { currency: "USD", amountMinor: 500 }; },
      };
      for (const grams of [999, 1000, 1001]) {
        await expect(carrier.quoteCarrierParcel(recipe, { country: "US", currency: "USD", grams }))
          .resolves.toMatchObject({ packaging: grams > 1000 ? "box" : "mailer", amountMinor: 500 });
      }
      await expect(carrier.quoteCarrierParcel(recipe, { country: "CA", currency: "USD", grams: 1000 }))
        .rejects.toThrow("carrier_route_unsupported");
      expect(rates).toBe(3);
      await expect(carrier.quoteCarrierParcel({ ...recipe, rate: async () => ({ currency: "CAD", amountMinor: 500 }) },
        { country: "US", currency: "USD", grams: 1000 })).rejects.toThrow("carrier_rate_invalid");
      const artifacts = srvMod.starterArtifacts();
      const cutover = { storeId: "coffee-upgrade-store", buildId: "coffee-rc-1",
        requiredJobIds: ["coffee-roast-reminder"], artifacts };
      const configuration = (await import(pathToFileURL(join(dir, "owned/store.config.ts")).href)).selectConfiguration().id;
      const launch = async (expected: typeof cutover, code: string) => {
        await writeFile(join(dir, "release.json"), JSON.stringify({ configuration, ...expected }));
        await expect(execFileAsync(process.execPath, [serverRel, "--managed-cutover-file", "release.json",
          "--database-url-file", "absent-url"], { cwd: dir, timeout: 15000 }))
          .rejects.toMatchObject({ stderr: expect.stringContaining(`Error: ${code}`) });
      };
      await launch({ ...cutover, requiredJobIds: ["removed"] }, "starter_cutover_job_missing");
      await launch({ ...cutover, artifacts: { ...artifacts, clients: {} } }, "starter_cutover_artifact_mismatch");
      // A matched launch advances to credential loading without a real runtime target.
      await launch(cutover, "starter_database_url_file_unreadable");
      const start = (expected: typeof cutover) => srvMod.createApplication(undefined, selectConfiguration(), 0,
        { dataMode: "preview", cutover: expected }, mountMod);
      expect(() => start({ ...cutover, storeId: "another" })).toThrow("starter_cutover_identity_mismatch");
      expect(() => start({ ...cutover, requiredJobIds: [...cutover.requiredJobIds, "removed"] }))
        .toThrow("starter_cutover_job_missing");
      expect(() => start({ ...cutover, artifacts: { ...artifacts, clients: {} } })).toThrow("starter_cutover_artifact_mismatch");
      await writeFile(join(dir, serverRel), rc1Server);
      expect(() => start(cutover)).toThrow("starter_cutover_artifact_mismatch");
      await writeFile(join(dir, serverRel), rc2.files[serverRel]!);
      const server = start(cutover).listen(0, "127.0.0.1");
      try {
        await new Promise<void>(ok => server.once("listening", ok));
        const port = (server.address() as { port: number }).port;
        const cronRes = await fetch(`http://127.0.0.1:${port}/api/cron/coffee-roast-reminder`, {
          method: "POST",
          headers: { authorization: "Bearer coffee-upgrade-secret" },
        });
        expect(cronRes.status, label).toBe(200);
        expect(await cronRes.json()).toEqual({ ok: true, result: { checked: 1, updated: 1, failures: 0, skipped: false } });
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((ok, fail) => server.close(err => (err ? fail(err) : ok()))).catch(() => undefined);
      }
    }

    // Confirm projectToSkeletonSnapshot carries _managed/host/store-jobs.ts
    const skelProjection = skeletonMod.projectToSkeletonSnapshot(starterUpgradeSnapshot(fullDir, "1.15.0"));
    expect(skelProjection.files["_managed/host/store-jobs.ts"]).toBeTruthy();
  });
});
