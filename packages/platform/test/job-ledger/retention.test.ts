import { describe, expect, it, vi } from "vitest";
import {
  pruneManagedJobRuns,
  prunePostgresJobRuns,
  type PlatformJobSupabaseClient,
} from "../../src/job-ledger/index.js";

const ID_A = "00000000-0000-4000-8000-000000000001";
const ID_B = "00000000-0000-4000-8000-000000000002";

function managedFixture() {
  const rpc = vi.fn();
  const client = {
    rpc,
    from: vi.fn(),
  } as unknown as PlatformJobSupabaseClient;
  return { client, rpc };
}

describe("job-ledger bounded retention pruning", () => {
  it("normalizes defaults and deduplicates protectedRunIds for Postgres and Managed callers", async () => {
    const query = vi.fn(async () => ({ rows: [{ deleted_count: 5, remaining_eligible: 2 }] }));
    await expect(prunePostgresJobRuns({ query }, {
      protectedRunIds: [` ${ID_A.toUpperCase()} `, ID_B, ID_A],
    })).resolves.toEqual({ deletedCount: 5, remainingEligible: 2 });
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("public.platform_job_runs_prune($1, $2, $3::uuid[])"),
      [30, 1000, [ID_A, ID_B]],
    );

    const { client, rpc } = managedFixture();
    rpc.mockResolvedValueOnce({ data: { deleted_count: 3, remaining_eligible: 0 }, error: null });
    await expect(pruneManagedJobRuns(client, { olderThanDays: 7, batchLimit: 50 })).resolves.toEqual({
      deletedCount: 3,
      remainingEligible: 0,
    });
    expect(rpc).toHaveBeenCalledExactlyOnceWith("platform_job_runs_prune", {
      p_older_than_days: 7,
      p_batch_limit: 50,
      p_protected_run_ids: [],
    });
  });

  it("refuses out-of-range parameters, invalid UUIDs, RPC errors, and malformed rows", async () => {
    const query = vi.fn();
    const { client, rpc } = managedFixture();

    await expect(prunePostgresJobRuns({ query }, { olderThanDays: 0 })).rejects.toThrow("platform_job_runs_prune_invalid_retention_days");
    await expect(prunePostgresJobRuns({ query }, { olderThanDays: 3651 })).rejects.toThrow("platform_job_runs_prune_invalid_retention_days");
    await expect(prunePostgresJobRuns({ query }, { olderThanDays: 1.5 })).rejects.toThrow("platform_job_runs_prune_invalid_retention_days");
    await expect(prunePostgresJobRuns({ query }, { batchLimit: 0 })).rejects.toThrow("platform_job_runs_prune_invalid_batch_limit");
    await expect(prunePostgresJobRuns({ query }, { batchLimit: 10001 })).rejects.toThrow("platform_job_runs_prune_invalid_batch_limit");
    await expect(prunePostgresJobRuns({ query }, { protectedRunIds: ["not-a-uuid"] })).rejects.toThrow("platform_job_runs_prune_invalid_protected_run_id");
    expect(query).not.toHaveBeenCalled();

    rpc.mockResolvedValueOnce({ data: null, error: { message: "rpc_prune_denied" } });
    await expect(pruneManagedJobRuns(client)).rejects.toThrow("rpc_prune_denied");

    rpc.mockResolvedValueOnce({ data: [], error: null });
    await expect(pruneManagedJobRuns(client)).rejects.toThrow("platform_job_runs_prune_invalid_response");

    query.mockResolvedValueOnce({ rows: [{ deleted_count: -1, remaining_eligible: 0 }] });
    await expect(prunePostgresJobRuns({ query })).rejects.toThrow("platform_job_runs_prune_invalid_response");
  });
});
