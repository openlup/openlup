import { describe, expect, it, vi } from "vitest";
import type { PgQueryExecutor } from "../../src/data/index.js";
import {
  applyManagedJobConfig,
  applyPostgresJobConfig,
  computeJobConfigPatchDigest,
  createManagedJobRunV4Calls,
  createPostgresPlatformJobRunLedger,
  createSupabasePlatformJobRunLedger,
  readManagedJobConfig,
  readManagedJobConfigReceipt,
  readPostgresJobConfig,
  readPostgresJobConfigReceipt,
  type PlatformJobSupabaseClient,
} from "../../src/job-ledger/index.js";

const BASE_LEDGER_OPTIONS = {
  releaseCorrelation: () => ({ releaseSha: "abc123" }),
  defaultFailureReason: "job_failed",
  backstopReadError: "backstop_failed",
  checkpointReadError: "checkpoint_failed",
};

describe("job-ledger v4 controls, receipts & adapters", () => {
  it("computes deterministic canonical patch digests regardless of property order and rejects unknown keys", () => {
    const d1 = computeJobConfigPatchDigest({
      minIntervalSeconds: 60,
      baseRuntimeConfig: { maxEventsPerRun: 20, batchSize: 5 },
      enabled: true,
    });
    const d2 = computeJobConfigPatchDigest({
      enabled: true,
      baseRuntimeConfig: { batchSize: 5, maxEventsPerRun: 20 },
      minIntervalSeconds: 60,
    });
    expect(d1).toBe(d2);
    expect(d1).toHaveLength(64);
    expect(() => computeJobConfigPatchDigest({ bogus: 1 } as never)).toThrow("platform_job_config_patch_unknown_key");
  });

  it("supports protocol v4 claim options and config/receipt helpers on Postgres and Managed adapters", async () => {
    const pgQueries: Array<{ sql: string; values: readonly unknown[] }> = [];
    const pgExecutor: PgQueryExecutor = {
      async query(sql, values = []) {
        pgQueries.push({ sql, values });
        if (sql.includes("platform_claim_job_run_v4")) {
          return {
            rows: [
              {
                acquired: true,
                run_id: "run-v4-pg",
                reason: "acquired",
                runtime_config: { batchSize: 5 },
                config_revision: 3,
                override_expires_at: null,
              },
            ],
          };
        }
        if (sql.includes("platform_control_get_job_config")) {
          return {
            rows: [
              {
                job_name: "outbox-dispatch",
                enabled: true,
                paused_until: null,
                min_interval_seconds: 60,
                base_runtime_config: { batchSize: 25 },
                override_runtime_config: { batchSize: 5 },
                override_expires_at: "2099-01-01T00:00:00.000Z",
                effective_runtime_config: { batchSize: 5 },
                allowed_trigger_kinds: ["worker", "scheduler", "operator"],
                config_revision: 3,
                updated_by: "op-1",
                code_locked: false,
                updated_at: "2026-12-15T15:00:00.000Z",
              },
            ],
          };
        }
        if (sql.includes("platform_control_set_job_config")) {
          return {
            rows: [
              {
                outcome: "applied",
                replayed: false,
                job_name: values[0],
                idempotency_key: values[2],
                payload_digest: values[3],
                expected_revision: values[1],
                resulting_revision: Number(values[1]) + 1,
                executor_operator_id: values[5],
                approved_by_ref: values[6],
                resulting_state: { configRevision: Number(values[1]) + 1 },
                created_at: "2026-12-15T15:01:00.000Z",
              },
            ],
          };
        }
        return {
          rows: [
            {
              job_name: "outbox-dispatch",
              idempotency_key: "idem-0001",
              payload_digest: computeJobConfigPatchDigest({ minIntervalSeconds: 60 }),
              expected_revision: 2,
              resulting_revision: 3,
              executor_operator_id: "op-1",
              approved_by_ref: "approval-1",
              applied_patch: { minIntervalSeconds: 60 },
              resulting_state: { configRevision: 3 },
              created_at: "2026-12-15T15:01:00.000Z",
            },
          ],
        };
      },
    };

    const pgV3 = createPostgresPlatformJobRunLedger(pgExecutor, BASE_LEDGER_OPTIONS);
    await expect(
      pgV3.claimJobRun("outbox-dispatch", { triggerKind: "operator", invocationSource: "manual_admin" }, 60, { overridePause: true }),
    ).rejects.toThrow("platform_job_override_pause_requires_v4");

    const pgV4 = createPostgresPlatformJobRunLedger(pgExecutor, { ...BASE_LEDGER_OPTIONS, protocol: "v4" });
    const claimedPg = await pgV4.claimJobRun(
      "outbox-dispatch",
      { triggerKind: "operator", invocationSource: "manual_admin" },
      120,
      { overridePause: true },
    );
    expect(claimedPg).toEqual({
      acquired: true,
      runId: "run-v4-pg",
      reason: "acquired",
      runtimeConfig: { batchSize: 5 },
      configRevision: 3,
      overrideExpiresAt: null,
    });
    expect(Object.isFrozen(claimedPg.runtimeConfig)).toBe(true);
    expect(pgQueries.at(-1)?.values[5]).toBe(true);

    const cfgPg = await readPostgresJobConfig(pgExecutor, "outbox-dispatch");
    expect(cfgPg[0]?.effectiveRuntimeConfig).toEqual({ batchSize: 5 });

    const digest = computeJobConfigPatchDigest({ minIntervalSeconds: 60 });
    await expect(
      applyPostgresJobConfig(pgExecutor, {
        jobName: "outbox-dispatch",
        expectedRevision: 3,
        idempotencyKey: "idem-0001",
        patch: { minIntervalSeconds: 60 },
        executorOperatorId: "op-1",
        approvedByRef: "approval-1",
        expectedDigest: "0".repeat(64),
      }),
    ).rejects.toThrow("platform_job_config_digest_mismatch");

    const appliedPg = await applyPostgresJobConfig(pgExecutor, {
      jobName: "outbox-dispatch",
      expectedRevision: 3,
      idempotencyKey: "idem-0001",
      patch: { minIntervalSeconds: 60 },
      executorOperatorId: "op-1",
      approvedByRef: "approval-1",
      expectedDigest: digest,
    });
    expect(appliedPg.outcome).toBe("applied");
    expect(appliedPg.resultingRevision).toBe(4);
    expect((await readPostgresJobConfigReceipt(pgExecutor, "outbox-dispatch", "idem-0001"))?.resultingRevision).toBe(3);

    const rpcCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const client = {
      rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
        rpcCalls.push({ name, args });
        if (name === "platform_claim_job_run_v4") {
          return {
            data: [
              {
                acquired: true,
                run_id: "run-v4-sb",
                reason: "acquired",
                runtime_config: { batchSize: 4 },
                config_revision: 7,
                override_expires_at: "2099-01-01T00:00:00.000Z",
              },
            ],
            error: null,
          };
        }
        if (name === "platform_finish_job_run_v3") return { data: true, error: null };
        if (name === "platform_control_get_job_config") return { data: [], error: null };
        if (name === "platform_control_get_job_receipt") return { data: [], error: null };
        return {
          data: [
            {
              outcome: "replayed",
              replayed: true,
              job_name: args.p_job_name,
              idempotency_key: args.p_idempotency_key,
              payload_digest: args.p_payload_digest,
              expected_revision: args.p_expected_revision,
              resulting_revision: 8,
              executor_operator_id: args.p_executor_operator_id,
              approved_by_ref: args.p_approved_by_ref,
              resulting_state: { configRevision: 8 },
              created_at: "2026-12-15T15:01:00.000Z",
            },
          ],
          error: null,
        };
      }),
    } as unknown as PlatformJobSupabaseClient;

    const sbV4 = createSupabasePlatformJobRunLedger(client, { ...BASE_LEDGER_OPTIONS, protocol: "v4" });
    const claimedSb = await sbV4.claimJobRun("outbox-dispatch", { triggerKind: "scheduler", invocationSource: "cron" }, 90);
    expect(claimedSb.configRevision).toBe(7);
    await expect(
      sbV4.finishJobRun("outbox-dispatch", "run-v4-sb", { triggerKind: "scheduler", invocationSource: "cron" }, "success", {
        checked: 1,
        updated: 1,
        failures: 0,
        skipped: false,
      }),
    ).resolves.toBe(true);

    const v4Helpers = createManagedJobRunV4Calls(BASE_LEDGER_OPTIONS);
    expect((await v4Helpers.claimJobRunV4(client, "outbox-dispatch", { triggerKind: "operator", invocationSource: "cli" }, 60, { overridePause: true })).runId).toBe("run-v4-sb");
    await expect(readManagedJobConfig(client)).resolves.toEqual([]);
    await expect(readManagedJobConfigReceipt(client, "outbox-dispatch", "idem-0001")).resolves.toBeNull();
    const appliedSb = await applyManagedJobConfig(client, {
      jobName: "outbox-dispatch",
      expectedRevision: 7,
      idempotencyKey: "idem-0002",
      patch: { enabled: true },
      executorOperatorId: "op-1",
      approvedByRef: "app-2",
    });
    expect(appliedSb.outcome).toBe("replayed");
    expect(appliedSb.replayed).toBe(true);
    expect(rpcCalls.map((c) => c.name)).toEqual([
      "platform_claim_job_run_v4",
      "platform_finish_job_run_v3",
      "platform_claim_job_run_v4",
      "platform_control_get_job_config",
      "platform_control_get_job_receipt",
      "platform_control_set_job_config",
    ]);
  });
});
