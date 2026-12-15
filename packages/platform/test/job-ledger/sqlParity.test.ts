import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

import {
  JOB_RUN_LEDGER_MIGRATIONS,
  JOB_RUN_LEDGER_PRUNE_SQL_URL,
  JOB_RUN_LEDGER_SQL_URL,
  JOB_RUN_LEDGER_V3_SQL_URL,
  JOB_RUN_LEDGER_V4_SQL_URL,
  PLATFORM_RUNTIME_IDENTITY_SQL_URL,
} from "../../src/job-ledger/sql.js";
import { createPostgresPlatformJobRunLedger } from "../../src/job-ledger/postgres.js";
import { pruneManagedJobRuns, prunePostgresJobRuns } from "../../src/job-ledger/retention.js";
import { checkManagedRuntimeIdentity, checkPostgresRuntimeIdentity } from "../../src/job-ledger/runtimeIdentity.js";
import {
  createManagedJobRunCalls,
  createSupabasePlatformJobRunLedger,
  type PlatformJobSupabaseClient,
} from "../../src/job-ledger/supabase.js";

// Every managed call and the PostgreSQL ledger name a function the shipped SQL defines and pass
// only its parameters; the v3 entry points delegate to the shipped v2 functions.

function functionParameters(sql: string): Map<string, string[]> {
  const functions = new Map<string, string[]>();
  for (const match of sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(([\s\S]*?)\)\s*RETURNS/g)) {
    const parameters = [...match[2]!.matchAll(/\b(p_\w+)\s+\w/g)].map((parameter) => parameter[1]!);
    functions.set(match[1]!, parameters);
  }
  return functions;
}

const shipped = functionParameters(readFileSync(JOB_RUN_LEDGER_SQL_URL, "utf8"));
const shippedV3 = functionParameters(readFileSync(JOB_RUN_LEDGER_V3_SQL_URL, "utf8"));

function recordingClient() {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return { data: name.startsWith("platform_claim") ? [{ acquired: true, run_id: "run", reason: "acquired" }] : true, error: null };
    }),
  } as unknown as PlatformJobSupabaseClient;
  return { client, calls };
}

const options = {
  releaseCorrelation: () => ({ releaseSha: null }),
  defaultFailureReason: "job_failed",
  backstopReadError: "backstop_read_failed",
  checkpointReadError: "checkpoint_read_failed",
};
const summary = { checked: 1, updated: 1, failures: 0, skipped: false };

describe("managed v2 calls against the shipped job-run ledger SQL", () => {
  it("parses the shipped v2 function signatures", () => {
    expect(shipped.get("platform_claim_job_run")).toEqual(["p_job_name", "p_driver", "p_lease_seconds", "p_metadata"]);
    expect(shipped.get("platform_finish_job_run_v2")).toEqual([
      "p_job_name", "p_run_id", "p_status", "p_checked", "p_updated", "p_error", "p_support_code", "p_metadata",
    ]);
  });

  it("calls only shipped functions with only their parameters, from the port and the compatibility calls", async () => {
    const { client, calls } = recordingClient();
    const ledger = createSupabasePlatformJobRunLedger(client, options);
    const invocation = { triggerKind: "scheduler", invocationSource: "pg_cron" } as const;
    await ledger.claimJobRun("nightly-report", invocation);
    await ledger.finishJobRun("nightly-report", "run", invocation, "failed", summary);
    const managed = createManagedJobRunCalls(options);
    await managed.claimJobRun(client, "nightly-report", "worker");
    await managed.finishJobRun(client, "nightly-report", "run", "success", summary);
    expect(calls.map(({ name }) => name)).toEqual([
      "platform_claim_job_run", "platform_finish_job_run_v2", "platform_claim_job_run", "platform_finish_job_run_v2",
    ]);
    for (const { name, args } of calls) {
      const parameters = shipped.get(name);
      expect(parameters, name).toBeDefined();
      expect(Object.keys(args).every((key) => parameters!.includes(key)), `${name} ${Object.keys(args).join(",")}`).toBe(true);
    }
  });
});

describe("v3 calls against the shipped v3 SQL", () => {
  it("orders the shipped migrations and defines the v3 and prune entry points", async () => {
    expect(JOB_RUN_LEDGER_MIGRATIONS.map(({ id }) => id)).toEqual([
      "20260809150000_job_run_ledger",
      "20260809150001_job_run_ledger_v3",
      "20261125070000_job_run_finish_lease_fence",
      "20261207140009_job_run_ledger_prune",
      "20261207140010_platform_runtime_identity",
      "20261207140017_job_ledger_v4_controls_receipts",
    ]);
    const v4 = functionParameters(readFileSync(JOB_RUN_LEDGER_V4_SQL_URL, "utf8"));
    expect([...v4.keys()]).toEqual([
      "platform_claim_job_run",
      "platform_claim_job_run_v4",
      "platform_control_set_job_config",
      "platform_control_get_job_receipt",
      "platform_control_get_job_config",
    ]);
    expect([...shippedV3.keys()]).toEqual(["platform_claim_job_run_v3", "platform_finish_job_run_v3"]);
    const v3 = readFileSync(JOB_RUN_LEDGER_V3_SQL_URL, "utf8");
    expect(v3).toContain("FROM public.platform_claim_job_run(");
    expect(v3).toContain("SELECT public.platform_finish_job_run_v2(");
    const fence = functionParameters(readFileSync(JOB_RUN_LEDGER_MIGRATIONS[2]!.url, "utf8"));
    expect([...fence]).toEqual([["platform_finish_job_run_v2", shipped.get("platform_finish_job_run_v2")]]);
    const prune = functionParameters(readFileSync(JOB_RUN_LEDGER_PRUNE_SQL_URL, "utf8"));
    expect([...prune]).toEqual([["platform_job_runs_prune", ["p_older_than_days", "p_batch_limit", "p_protected_run_ids"]]]);
    const identity = functionParameters(readFileSync(PLATFORM_RUNTIME_IDENTITY_SQL_URL, "utf8"));
    expect([...identity]).toEqual([[
      "platform_runtime_identity_matches",
      ["p_expected_identity_key", "p_expected_environment_class", "p_expected_host"],
    ]]);
    expect(JOB_RUN_LEDGER_MIGRATIONS[4]!.url.href).toBe(PLATFORM_RUNTIME_IDENTITY_SQL_URL.href);

    const { client, calls } = recordingClient();
    (client.rpc as ReturnType<typeof vi.fn>).mockImplementationOnce(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return {
        data: [{ matched: true, status: "matched", active_count: 1, recorded_environment_class: "test", recorded_host: "localhost" }],
        error: null,
      };
    });
    await checkManagedRuntimeIdentity(client, { expectedIdentityKey: "local-test" });
    expect(Object.keys(calls[0]!.args)).toEqual(identity.get("platform_runtime_identity_matches"));

    const pgQuery = vi.fn(async () => ({
      rows: [{ matched: true, status: "matched", active_count: 1, recorded_environment_class: "test", recorded_host: "localhost" }],
    }));
    await checkPostgresRuntimeIdentity({ query: pgQuery }, { expectedIdentityKey: "local-test" });
    expect(pgQuery.mock.calls[0]![1]).toHaveLength(identity.get("platform_runtime_identity_matches")!.length);
  });

  it("passes only declared parameters from prunePostgresJobRuns and pruneManagedJobRuns", async () => {
    const pruneParams = functionParameters(readFileSync(JOB_RUN_LEDGER_PRUNE_SQL_URL, "utf8")).get("platform_job_runs_prune")!;
    const { client, calls } = recordingClient();
    (client.rpc as ReturnType<typeof vi.fn>).mockImplementationOnce(async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return { data: [{ deleted_count: 2, remaining_eligible: 0 }], error: null };
    });
    await pruneManagedJobRuns(client, { olderThanDays: 14, batchLimit: 250 });
    expect(calls[0]!.name).toBe("platform_job_runs_prune");
    expect(Object.keys(calls[0]!.args)).toEqual(pruneParams);

    const query = vi.fn(async (_text: string, _values?: unknown[]) => ({
      rows: [{ deleted_count: 1, remaining_eligible: 3 }],
    }));
    await prunePostgresJobRuns({ query }, { olderThanDays: 30, batchLimit: 100 });
    expect(query.mock.calls[0]![0]).toContain("public.platform_job_runs_prune(");
    expect(query.mock.calls[0]![1]).toHaveLength(pruneParams.length);
  });

  it("passes only declared parameters from the managed v3 calls", async () => {
    const { client, calls } = recordingClient();
    const managed = createManagedJobRunCalls(options);
    await managed.claimJobRunV3(client, "nightly-report", { triggerKind: "worker", invocationSource: "worker" });
    await managed.finishJobRunV3(client, "nightly-report", "run", "failed", summary);
    expect(calls.map(({ name }) => name)).toEqual(["platform_claim_job_run_v3", "platform_finish_job_run_v3"]);
    for (const { name, args } of calls) {
      expect(Object.keys(args).filter((key) => !shippedV3.get(name)!.includes(key)), name).toEqual([]);
    }
  });

  it("passes one positional argument per declared parameter from the PostgreSQL ledger", async () => {
    const query = vi.fn(async (_text: string, _values?: unknown[]) => ({ rows: [{ acquired: true, run_id: "run", reason: "acquired", released: true }] }));
    const ledger = createPostgresPlatformJobRunLedger({ query }, { releaseCorrelation: () => ({}), defaultFailureReason: "job_failed" });
    const invocation = { triggerKind: "worker", invocationSource: "worker" } as const;
    await ledger.claimJobRun("nightly-report", invocation);
    await ledger.finishJobRun("nightly-report", "run", invocation, "success", summary);
    const [claim, finish] = query.mock.calls;
    expect(claim![0]).toContain("public.platform_claim_job_run_v3(");
    expect(claim![1]).toHaveLength(shippedV3.get("platform_claim_job_run_v3")!.length);
    expect(finish![0]).toContain("public.platform_finish_job_run_v3(");
    expect(finish![1]).toHaveLength(shippedV3.get("platform_finish_job_run_v3")!.length);
  });
});
