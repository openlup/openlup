// Bounded retention pruning helpers for `public.platform_job_runs` across direct PostgreSQL
// and managed RPC clients, preserving running attempts, latest success/failed anchors, active
// control references, and caller-supplied protected run ids.

import type { PgQueryExecutor } from "../data/index.js";
import { firstRpcRow, plainRecord } from "./rpcRows.js";
import type { PlatformJobSupabaseClient } from "./supabase.js";

/** @experimental Bounded retention pruning options for `platform_job_runs`. */
export interface JobRunPruneOptions {
  /** Minimum age in days before terminal runs become eligible for pruning (`1..3650`, default `30`). */
  olderThanDays?: number;
  /** Maximum rows deleted per bounded call (`1..10000`, default `1000`). */
  batchLimit?: number;
  /** Specific run UUIDs that must never be deleted even when older than `olderThanDays`. */
  protectedRunIds?: readonly string[];
}

/** @experimental Result returned by bounded `platform_job_runs_prune` execution. */
export interface JobRunPruneResult {
  deletedCount: number;
  remainingEligible: number;
}

const PRUNE_SQL = `
  SELECT deleted_count, remaining_eligible
  FROM public.platform_job_runs_prune($1, $2, $3::uuid[])`;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @experimental Normalize and validate bounded `platform_job_runs_prune` options and protected UUIDs. */
export function normalizeJobRunPruneOptions(options?: JobRunPruneOptions): {
  olderThanDays: number;
  batchLimit: number;
  protectedRunIds: string[];
} {
  const olderThanDays = options?.olderThanDays ?? 30;
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1 || olderThanDays > 3650) {
    throw new Error("platform_job_runs_prune_invalid_retention_days");
  }

  const batchLimit = options?.batchLimit ?? 1000;
  if (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 10000) {
    throw new Error("platform_job_runs_prune_invalid_batch_limit");
  }

  const protectedRunIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of options?.protectedRunIds ?? []) {
    const trimmed = raw.trim();
    if (!UUID_PATTERN.test(trimmed)) {
      throw new Error("platform_job_runs_prune_invalid_protected_run_id");
    }
    const normalized = trimmed.toLowerCase();
    if (!seen.has(normalized)) {
      seen.add(normalized);
      protectedRunIds.push(normalized);
    }
  }

  return { olderThanDays, batchLimit, protectedRunIds };
}

function parsePruneRow(row: Record<string, unknown> | null): JobRunPruneResult {
  const deletedCount = row?.deleted_count;
  const remainingEligible = row?.remaining_eligible;
  if (
    typeof deletedCount !== "number" ||
    !Number.isInteger(deletedCount) ||
    deletedCount < 0 ||
    typeof remainingEligible !== "number" ||
    !Number.isInteger(remainingEligible) ||
    remainingEligible < 0
  ) {
    throw new Error("platform_job_runs_prune_invalid_response");
  }
  return { deletedCount, remainingEligible };
}

/**
 * @experimental Prune old terminal `public.platform_job_runs` rows through `platform_job_runs_prune`
 * on a direct PostgreSQL executor (`SECURITY DEFINER`), failing closed on malformed responses.
 */
export async function prunePostgresJobRuns(
  executor: PgQueryExecutor,
  options?: JobRunPruneOptions,
): Promise<JobRunPruneResult> {
  const { olderThanDays, batchLimit, protectedRunIds } = normalizeJobRunPruneOptions(options);
  const result = await executor.query(PRUNE_SQL, [olderThanDays, batchLimit, protectedRunIds]);
  return parsePruneRow(plainRecord(result.rows[0]));
}

/**
 * @experimental Prune old terminal `public.platform_job_runs` rows through `platform_job_runs_prune`
 * on a managed Supabase client, failing closed on RPC errors or malformed responses.
 */
export async function pruneManagedJobRuns(
  client: PlatformJobSupabaseClient,
  options?: JobRunPruneOptions,
): Promise<JobRunPruneResult> {
  const { olderThanDays, batchLimit, protectedRunIds } = normalizeJobRunPruneOptions(options);
  const { data, error } = await client.rpc("platform_job_runs_prune", {
    p_older_than_days: olderThanDays,
    p_batch_limit: batchLimit,
    p_protected_run_ids: protectedRunIds,
  });
  if (error) {
    throw new Error(error.message ?? "platform_job_runs_prune failed");
  }
  return parsePruneRow(firstRpcRow(data));
}
