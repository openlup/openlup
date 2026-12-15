// Direct PostgreSQL adapter for the public job-run ledger (claim, finish, backstop, checkpoint).
//
// The RPCs and tables come from the package's job-run ledger SQL. Every claim and finish row
// carries the invocation and the deployment's release correlation in its metadata.

import type { PgQueryExecutor } from "../data/index.js";
import type { PlatformJobClaim, PlatformJobRunLedgerPort } from "./ports.js";
import { plainRecord } from "./rpcRows.js";

const CLAIM_SQL = `
  SELECT acquired, run_id, reason
  FROM public.platform_claim_job_run_v3($1, $2, $3, $4, $5::jsonb)`;

const CLAIM_V4_SQL = `
  SELECT acquired, run_id, reason, runtime_config, config_revision, override_expires_at
  FROM public.platform_claim_job_run_v4($1, $2, $3, $4, $5::jsonb, $6)`;

const FINISH_SQL = `
  SELECT public.platform_finish_job_run_v3(
    $1, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb
  ) AS released`;

const BACKSTOP_SQL = `
  SELECT last_status, last_success_at
  FROM public.platform_job_controls
  WHERE job_name = $1`;

const LATEST_TERMINAL_METADATA_SQL = `
  SELECT metadata
  FROM public.platform_job_runs
  WHERE job_name = $1
    AND status IN ('success', 'failed')
    AND finished_at IS NOT NULL
  ORDER BY started_at DESC
  LIMIT 1`;

export interface PostgresPlatformJobRunLedgerOptions {
  /** Release and deployment identity merged into every claim and finish row's metadata. */
  releaseCorrelation: () => Record<string, string | null>;
  /** Failure reason recorded when a failed run's summary carries none. */
  defaultFailureReason: string;
  /** @experimental Native SQL protocol generation (`"v3"` default for 1.x callers; `"v4"` for runtimeConfig, pause override, and min-interval controls). */
  protocol?: "v3" | "v4";
}

/** Direct PostgreSQL adapter for the public neutral-vocabulary job-control rail. */
export function createPostgresPlatformJobRunLedger(
  executor: PgQueryExecutor,
  options: PostgresPlatformJobRunLedgerOptions,
): PlatformJobRunLedgerPort {
  const protocol = options.protocol ?? "v3";
  return {
    async claimJobRun(jobName, invocation, leaseSeconds = 900, claimOptions) {
      const invocationSource = requiredInvocationSource(invocation.invocationSource);
      if (protocol !== "v4" && claimOptions?.overridePause === true) {
        throw new Error("platform_job_override_pause_requires_v4");
      }
      const metadata = {
        triggerKind: invocation.triggerKind,
        invocationSource,
        ...options.releaseCorrelation(),
      };
      if (protocol === "v4") {
        const result = await executor.query(CLAIM_V4_SQL, [
          jobName,
          invocation.triggerKind,
          invocationSource,
          leaseSeconds,
          metadata,
          claimOptions?.overridePause === true,
        ]);
        return normalizeV4ClaimRow(plainRecord(result.rows[0]));
      }
      const result = await executor.query(CLAIM_SQL, [
        jobName,
        invocation.triggerKind,
        invocationSource,
        leaseSeconds,
        metadata,
      ]);
      const row = plainRecord(result.rows[0]);
      return {
        acquired: row?.acquired === true,
        runId: typeof row?.run_id === "string" ? row.run_id : null,
        reason: typeof row?.reason === "string" ? row.reason : "unknown",
      };
    },

    async finishJobRun(jobName, runId, invocation, status, summary, extraMetadata) {
      const invocationSource = requiredInvocationSource(invocation.invocationSource);
      const result = await executor.query(FINISH_SQL, [
        jobName,
        runId,
        status,
        summary.checked,
        summary.updated,
        status === "failed" ? summary.reason ?? options.defaultFailureReason : null,
        null,
        {
          failures: summary.failures,
          skipped: summary.skipped,
          reason: summary.reason ?? null,
          ...options.releaseCorrelation(),
          ...(extraMetadata ?? {}),
          triggerKind: invocation.triggerKind,
          invocationSource,
          driver: invocationSource,
        },
      ]);
      return plainRecord(result.rows[0])?.released === true;
    },

    async readJobBackstopState(jobName) {
      const result = await executor.query(BACKSTOP_SQL, [jobName]);
      const row = plainRecord(result.rows[0]);
      return row ? {
        lastStatus: typeof row.last_status === "string" ? row.last_status : null,
        lastSuccessAt: timestampString(row.last_success_at),
      } : null;
    },

    async readLatestTerminalRunMetadata(jobName) {
      const result = await executor.query(LATEST_TERMINAL_METADATA_SQL, [jobName]);
      return plainRecord(plainRecord(result.rows[0])?.metadata);
    },
  };
}

function normalizeV4ClaimRow(row: Record<string, unknown> | null): PlatformJobClaim {
  const runtimeConfig = Object.freeze(plainRecord(row?.runtime_config) ?? {});
  const configRevision = typeof row?.config_revision === "number" && Number.isInteger(row.config_revision)
    ? row.config_revision
    : undefined;
  return {
    acquired: row?.acquired === true,
    runId: typeof row?.run_id === "string" ? row.run_id : null,
    reason: typeof row?.reason === "string" ? row.reason : "unknown",
    runtimeConfig,
    ...(configRevision !== undefined ? { configRevision } : {}),
    overrideExpiresAt: timestampString(row?.override_expires_at),
  };
}

function timestampString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return null;
}

function requiredInvocationSource(value: string): string {
  const source = value.trim();
  if (!source) throw new Error("platform_job_invocation_source_required");
  return source;
}
