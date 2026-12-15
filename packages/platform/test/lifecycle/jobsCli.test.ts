import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../../..");
const OPENLUP_BIN = resolve(REPO_ROOT, "packages/platform/src/lifecycle/openlup.mjs");

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runCli(
  args: readonly string[],
  options: { readonly cwd?: string } = {},
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [OPENLUP_BIN, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("openlup jobs CLI (read-only list|show|explain|doctor)", () => {
  it("lists all catalogued platform jobs offline and supports --domain filtering", async () => {
    const res = await runCli(["jobs", "list", "--json"]);
    expect(res.exitCode).toBe(0);
    const body = JSON.parse(res.stdout) as {
      formatVersion: number;
      command: string;
      mode: string;
      schemaVersion: number;
      entries: Array<{ definitionId: string; domain: string }>;
    };
    expect(body.formatVersion).toBe(1);
    expect(body.command).toBe("jobs list");
    expect(body.mode).toBe("catalog");
    expect(body.schemaVersion).toBe(1);
    expect(body.entries.length).toBe(9);

    const subs = await runCli(["jobs", "list", "--domain", "subscriptions", "--json"]);
    expect(subs.exitCode).toBe(0);
    const subsBody = JSON.parse(subs.stdout) as { entries: Array<{ definitionId: string }> };
    expect(subsBody.entries.map(e => e.definitionId)).toEqual(["subscription-care", "subscription-renewal"]);
  });

  it("shows a job by definitionId or legacy alias offline and refuses unknown ids with exitCode 1", async () => {
    const byAlias = await runCli(["jobs", "show", "subscriptions-renewal", "--json"]);
    expect(byAlias.exitCode).toBe(0);
    const aliasBody = JSON.parse(byAlias.stdout) as {
      formatVersion: number;
      catalogEntry: { definitionId: string; aliases: string[]; policyRefs: Array<{ key: string }> };
    };
    expect(aliasBody.formatVersion).toBe(1);
    expect(aliasBody.catalogEntry.definitionId).toBe("subscription-renewal");
    expect(aliasBody.catalogEntry.aliases).toContain("subscriptions-renewal");
    expect(aliasBody.catalogEntry.policyRefs.length).toBe(4);

    const missing = await runCli(["jobs", "show", "non-existent-job", "--json"]);
    expect(missing.exitCode).toBe(1);
    const missingBody = JSON.parse(missing.stdout) as { findings: Array<{ code: string }> };
    expect(missingBody.findings[0]?.code).toBe("OPENLUP_E_JOB_UNKNOWN");
  });

  it("explains diagnostic codes and job definitions offline, returning exitCode 2 on unknown targets", async () => {
    const codeExplain = await runCli(["jobs", "explain", "cron_cadence_quantized", "--json"]);
    expect(codeExplain.exitCode).toBe(0);
    const codeBody = JSON.parse(codeExplain.stdout) as {
      kind: string;
      explanation: { code: string; fix: string; recheck: string };
    };
    expect(codeBody.kind).toBe("diagnostic_code");
    expect(codeBody.explanation.code).toBe("cron_cadence_quantized");
    expect(codeBody.explanation.fix).toContain("worker");

    const unsupportedExplain = await runCli(["jobs", "explain", "cron_cadence_unsupported", "--json"]);
    expect(unsupportedExplain.exitCode).toBe(0);
    const unsupportedBody = JSON.parse(unsupportedExplain.stdout) as {
      kind: string;
      explanation: { code: string; severity: string };
    };
    expect(unsupportedBody.kind).toBe("diagnostic_code");
    expect(unsupportedBody.explanation.code).toBe("cron_cadence_unsupported");
    expect(unsupportedBody.explanation.severity).toBe("error");

    const jobExplain = await runCli(["jobs", "explain", "promotion-claim-sweep", "--json"]);
    expect(jobExplain.exitCode).toBe(0);
    const jobBody = JSON.parse(jobExplain.stdout) as {
      kind: string;
      catalogEntry: { constraints: Array<{ kind: string; maxSeconds?: number }> };
    };
    expect(jobBody.kind).toBe("job_definition");
    expect(jobBody.catalogEntry.constraints[0]?.maxSeconds).toBe(900);

    const unknown = await runCli(["jobs", "explain", "totally_unknown_code", "--json"]);
    expect(unknown.exitCode).toBe(2);
    const unknownBody = JSON.parse(unknown.stdout) as { findings: Array<{ code: string }> };
    expect(unknownBody.findings[0]?.code).toBe("OPENLUP_E_JOB_EXPLAIN_UNKNOWN");
  });

  it("returns unknown exitCode 2 from doctor without --app and evaluates --app composition cleanly", async () => {
    const noApp = await runCli(["jobs", "doctor", "--json"]);
    expect(noApp.exitCode).toBe(2);
    const noAppBody = JSON.parse(noApp.stdout) as { state: string; findings: Array<{ code: string }> };
    expect(noAppBody.state).toBe("unknown");
    expect(noAppBody.findings[0]?.code).toBe("OPENLUP_E_JOBS_APP_UNKNOWN");

    const dir = await makeTempDir("openlup-jobs-cli-app-");
    const appPath = join(dir, "jobs-app.mjs");
    const compositionUrl = new URL("../../dist/composition/index.js", import.meta.url).href;
    await fs.writeFile(
      appPath,
      [
        `import { composeStoreJobs, createOutboxDispatchStoreJob, createPromotionClaimSweepStoreJob } from ${JSON.stringify(compositionUrl)};`,
        "export async function createJobsInput() {",
        "  const composition = composeStoreJobs([",
        "    createOutboxDispatchStoreJob({ requiredEffects: ['email'], budgetMs: 8000, hostTimeoutMs: 60000, runDispatch: async () => {} }),",
        "    createPromotionClaimSweepStoreJob({ schedule: { kind: 'cadence_seconds', seconds: 90 }, sweep: async () => ({ checked: 0, updated: 0 }) }),",
        "  ], { storeId: 'cli-test', profile: 'native', buildId: 'build-cli-1' });",
        "  return {",
        "    composition,",
        "    runnerMode: 'http-cron',",
        "    runtimeIdentityStatus: 'matched',",
        "    asOf: '2099-01-01T00:00:00.000Z',",
        "    observations: {",
        "      'outbox-dispatch': { bound: true, proven: true, lastStatus: 'success', lastSuccessAt: '2099-01-01T00:00:00.000Z', jobTimeoutSeconds: 10 },",
        "      'promotion-claim-sweep': { bound: true, proven: true, lastStatus: 'success', lastSuccessAt: '2098-12-31T23:55:00.000Z' },",
        "    },",
        "  };",
        "}",
      ].join("\n"),
    );

    const healthyRun = await runCli([
      "jobs", "doctor", "--app", appPath, "--runner-mode", "http-cron", "--host-timeout-seconds", "60", "--json",
    ]);
    expect(healthyRun.exitCode).toBe(0);
    const docBody = JSON.parse(healthyRun.stdout) as {
      state: string;
      report: { status: string; ok: boolean; findings: Array<{ code: string }> };
      cronManifest: { crons: Array<{ instanceKey: string; effectiveIntervalSeconds: number; quantizedFromSeconds: number | null }> };
    };
    expect(docBody.report.ok).toBe(true);
    expect(docBody.report.status).toBe("degraded");
    expect(docBody.report.findings.map(f => f.code)).toContain("cron_cadence_quantized");
    const sweepEntry = docBody.cronManifest.crons.find(c => c.instanceKey === "promotion-claim-sweep");
    expect(sweepEntry?.quantizedFromSeconds).toBe(90);
    expect(sweepEntry?.effectiveIntervalSeconds).toBe(120);

    const appList = await runCli(["jobs", "list", "--app", appPath, "--json"]);
    expect(appList.exitCode).toBe(0);
    const appListBody = JSON.parse(appList.stdout) as { mode: string; storeId: string; entries: Array<{ instanceKey: string }> };
    expect(appListBody.mode).toBe("app");
    expect(appListBody.storeId).toBe("cli-test");
    expect(appListBody.entries.map(e => e.instanceKey)).toEqual(["outbox-dispatch", "promotion-claim-sweep"]);

    const appShow = await runCli(["jobs", "show", "outbox-dispatch", "--app", appPath, "--json"]);
    expect(appShow.exitCode).toBe(0);
    const appShowBody = JSON.parse(appShow.stdout) as { mode: string; job: { instanceKey: string }; catalogEntry: { definitionId: string } };
    expect(appShowBody.mode).toBe("app");
    expect(appShowBody.job.instanceKey).toBe("outbox-dispatch");
    expect(appShowBody.catalogEntry.definitionId).toBe("outbox-dispatch");

    const appShowMissing = await runCli(["jobs", "show", "missing", "--app", appPath, "--json"]);
    expect(appShowMissing.exitCode).toBe(1);
    const appShowMissingBody = JSON.parse(appShowMissing.stdout) as { findings: Array<{ code: string }> };
    expect(appShowMissingBody.findings[0]?.code).toBe("OPENLUP_E_JOB_UNKNOWN");

    // Tight host budget triggers job_constraint_host_margin_exceeded -> unhealthy -> exitCode 1
    const tightBudget = await runCli([
      "jobs", "doctor", "--app", appPath, "--host-timeout-seconds", "11", "--json",
    ]);
    expect(tightBudget.exitCode).toBe(1);
    const badBody = JSON.parse(tightBudget.stdout) as {
      state: string;
      report: { status: string; findings: Array<{ code: string }> };
    };
    expect(badBody.state).toBe("unhealthy");
    expect(badBody.report.findings.map(f => f.code)).toContain("job_constraint_host_margin_exceeded");
  });

  it("validates CLI syntax cleanly (64) and withholds raw errors from broken --app modules (74)", async () => {
    const badFlag = await runCli(["jobs", "list", "--bogus-flag", "--json"]);
    expect(badFlag.exitCode).toBe(64);

    const blankApp = await runCli(["jobs", "doctor", "--app", "   ", "--json"]);
    expect(blankApp.exitCode).toBe(64);

    const badAsOf = await runCli(["jobs", "doctor", "--as-of", "not-a-date", "--json"]);
    expect(badAsOf.exitCode).toBe(64);

    for (const code of [
      "store_jobs_locked_cannot_unlock",
      "store_jobs_locked_effects_immutable",
      "store_jobs_duplicate_identity",
      "scheduled_job_self_fenced_forbids_lease",
      "scheduled_job_outer_lease_required",
    ]) {
      const explained = await runCli(["jobs", "explain", code, "--json"]);
      expect(explained.exitCode, code).toBe(0);
    }

    const missingApp = await runCli(["jobs", "doctor", "--app", "/nonexistent/app-does-not-exist.mjs", "--json"]);
    expect(missingApp.exitCode).toBe(74);

    const dir = await makeTempDir("openlup-jobs-cli-bad-");
    const badShapeApp = join(dir, "bad-shape.mjs");
    await fs.writeFile(badShapeApp, "export function createJobsInput() { return { composition: { projection: { jobs: 'invalid' } } }; }\n");
    const badShapeRes = await runCli(["jobs", "list", "--app", badShapeApp, "--json"]);
    expect(badShapeRes.exitCode).toBe(74);

    const throwingApp = join(dir, "throws.mjs");
    await fs.writeFile(throwingApp, "export function createJobsInput() { throw new Error('SECRET_DB_URL_LEAK'); }\n");
    const failRes = await runCli(["jobs", "list", "--app", throwingApp, "--json"]);
    expect(failRes.exitCode).toBe(74);
    expect(failRes.stdout).not.toContain("SECRET_DB_URL_LEAK");
  });

  it("explains suffixed runtime errors via colon fallback and covers all publish-gate, job-health, and composition codes", async () => {
    for (const target of [
      "store_job_double_lease_forbidden:outbox-dispatch",
      "email_health_watchdog_breach:stuck_processing",
      "store_jobs_cron_cadence_unsupported:promotion-claim-sweep:90",
    ]) {
      const res = await runCli(["jobs", "explain", target, "--json"]);
      expect(res.exitCode, target).toBe(0);
      const body = JSON.parse(res.stdout) as { kind: string; explanation: { code: string } };
      expect(body.kind).toBe("diagnostic_code");
      expect(body.explanation.code).toBe(target.split(":")[0]);
    }

    const extractCodes = async (relPath: string, ifaceName: string): Promise<string[]> => {
      const src = await fs.readFile(resolve(REPO_ROOT, relPath), "utf8");
      const block = new RegExp(`export interface ${ifaceName} \\{[\\s\\S]*?readonly code:([\\s\\S]*?);`, "u").exec(src)?.[1] ?? "";
      return [...block.matchAll(/\|\s*"([a-z0-9_]+)"/gu)].map((m) => m[1]!);
    };

    const gateCodes = await extractCodes("packages/platform/src/lifecycle/backgroundWorkPublishGate.ts", "BackgroundWorkPublishGateFinding");
    const healthCodes = await extractCodes("packages/platform/src/composition/storeJobsDiagnostics.ts", "JobHealthFinding");
    expect(gateCodes.length).toBe(10);
    expect(healthCodes.length).toBe(11);

    const extraCodes = [
      "store_jobs_cron_cadence_unsupported",
      "store_jobs_cron_invalid",
      "store_jobs_cron_never_fires",
      "store_jobs_invalid_timestamp",
      "store_jobs_tick_granularity_invalid",
      "store_jobs_conflict_include_exclude",
      "store_jobs_conflict_excluded_modified",
      "store_jobs_conflict_override_and_replace",
      "scheduled_job_lease_port_required",
      "email_health_watchdog_breach",
    ];
    const results = await Promise.all(
      [...gateCodes, ...healthCodes, ...extraCodes].map(async (code) => ({
        code,
        res: await runCli(["jobs", "explain", code, "--json"]),
      })),
    );
    for (const { code, res } of results) {
      expect(res.exitCode, code).toBe(0);
      const body = JSON.parse(res.stdout) as { kind: string; explanation: { code: string } };
      expect(body.kind, code).toBe("diagnostic_code");
      expect(body.explanation.code).toBe(code);
    }
  });

  it("handles --help with --app and rejects unknown subcommands with exit 64 before loading --app", async () => {
    const helpWithApp = await runCli(["jobs", "--app", "/nonexistent/app-does-not-exist.mjs", "--help", "--json"]);
    expect(helpWithApp.exitCode).toBe(0);
    const helpBody = JSON.parse(helpWithApp.stdout) as { command: string; state: string; help: string };
    expect(helpBody.command).toBe("jobs help");
    expect(helpBody.state).toBe("complete");
    expect(helpBody.help).toContain("openlup jobs");

    const unknownSub = await runCli(["jobs", "unknown-cmd", "--app", "/nonexistent/app-does-not-exist.mjs", "--json"]);
    expect(unknownSub.exitCode).toBe(64);
    const unknownBody = JSON.parse(unknownSub.stdout) as { state: string; findings: Array<{ code: string }> };
    expect(unknownBody.state).toBe("refused");
    expect(unknownBody.findings[0]?.code).toBe("OPENLUP_E_CLI_INPUT");
  });

  it("rejects disallowed flags per subcommand with exit 64 and catches doctor evaluation errors with exit 74", async () => {
    const disallowedCases: readonly (readonly string[])[] = [
      ["jobs", "list", "--runner-mode", "worker", "--json"],
      ["jobs", "list", "--as-of", "2099-01-01T00:00:00.000Z", "--json"],
      ["jobs", "show", "outbox-dispatch", "--runner-mode", "worker", "--json"],
      ["jobs", "show", "outbox-dispatch", "--as-of", "2099-01-01T00:00:00.000Z", "--json"],
      ["jobs", "explain", "cron_cadence_quantized", "--runner-mode", "worker", "--json"],
      ["jobs", "explain", "cron_cadence_quantized", "--as-of", "2099-01-01T00:00:00.000Z", "--json"],
      ["jobs", "doctor", "--domain", "subscriptions", "--json"],
    ];
    for (const args of disallowedCases) {
      const res = await runCli(args);
      expect(res.exitCode, args.join(" ")).toBe(64);
      const body = JSON.parse(res.stdout) as { state: string; findings: Array<{ code: string }> };
      expect(body.state).toBe("refused");
      expect(body.findings[0]?.code).toBe("OPENLUP_E_CLI_INPUT");
    }

    const dir = await makeTempDir("openlup-jobs-cli-docerr-");
    const badObsApp = join(dir, "bad-obs.mjs");
    const compositionUrl = new URL("../../dist/composition/index.js", import.meta.url).href;
    await fs.writeFile(
      badObsApp,
      [
        `import { composeStoreJobs, createOutboxDispatchStoreJob } from ${JSON.stringify(compositionUrl)};`,
        "export function createJobsInput() {",
        "  const composition = composeStoreJobs([",
        "    createOutboxDispatchStoreJob({ requiredEffects: ['email'], runDispatch: async () => {} }),",
        "  ], { storeId: 'cli-test', profile: 'native', buildId: 'build-err-1' });",
        "  return {",
        "    composition,",
        "    observations: { 'outbox-dispatch': { lastSuccessAt: 'not-a-timestamp' } },",
        "  };",
        "}",
      ].join("\n"),
    );
    const doctorErr = await runCli(["jobs", "doctor", "--app", badObsApp, "--json"]);
    expect(doctorErr.exitCode).toBe(74);
    const errBody = JSON.parse(doctorErr.stdout) as {
      command: string;
      state: string;
      exitCode: number;
      findings: Array<{ code: string }>;
    };
    expect(errBody.command).toBe("jobs doctor");
    expect(errBody.state).toBe("failed");
    expect(errBody.exitCode).toBe(74);
    expect(errBody.findings[0]?.code).toBe("OPENLUP_E_CLI_FAILURE");
  });
});
