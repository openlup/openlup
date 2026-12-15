// Managed (Supabase) adapter for the job-run ledger, and the managed v2/v3 compatibility calls.
//
// It speaks the managed job-control RPCs (`platform_claim_job_run`, `platform_finish_job_run_v2`
// and their v3 forms) through an injected client. Every claim and finish row carries the
// deployment's release correlation; the default failure reason and the two read-failure messages
// are the deployment's own values.

import type {
  PlatformJobBackstopState,
  PlatformJobClaim,
  PlatformJobClaimOptions,
  PlatformJobFinishStatus,
  PlatformJobFinishSummary,
  PlatformJobInvocation,
  PlatformJobRunLedgerPort,
} from "./ports.js";
import { firstRpcRow, plainRecord } from "./rpcRows.js";

export type PlatformJobDriver = "manual_admin" | "pg_cron" | "vercel_cron" | "worker";

type RpcResult<T> = {
  data: T | null;
  error: { message?: string } | null;
};

type PlatformJobMetadataQuery = {
  select(columns: "metadata"): PlatformJobMetadataQuery;
  eq(column: "job_name", value: string): PlatformJobMetadataQuery;
  in(column: "status", values: readonly ["success", "failed"]): PlatformJobMetadataQuery;
  not(column: "finished_at", operator: "is", value: null): PlatformJobMetadataQuery;
  order(column: "started_at", options: { ascending: false }): PlatformJobMetadataQuery;
  limit(count: 1): PlatformJobMetadataQuery;
  maybeSingle(): PromiseLike<{
    data: { metadata?: unknown } | null;
    error: { message?: string } | null;
  }>;
};

type PlatformJobControlQuery = {
  select(columns: "last_status,last_success_at"): PlatformJobControlQuery;
  eq(column: "job_name", value: string): PlatformJobControlQuery;
  maybeSingle(): PromiseLike<{
    data: { last_status?: string | null; last_success_at?: string | null } | null;
    error: { message?: string } | null;
  }>;
};

export interface PlatformJobSupabaseClient {
  rpc<T = unknown>(name: string, args: Record<string, unknown>): PromiseLike<RpcResult<T>>;
  from(table: "platform_job_runs"): PlatformJobMetadataQuery;
  from(table: "platform_job_controls"): PlatformJobControlQuery;
}

/** Minimal compatibility client for the legacy free-function surface. */
export type PlatformJobClient = Pick<PlatformJobSupabaseClient, "rpc">;

function triggerSourceForDriver(driver: PlatformJobDriver): string {
  switch (driver) {
    case "vercel_cron": return "vercel_cron";
    case "pg_cron": return "pg_cron_scheduler";
    case "worker": return "worker";
    case "manual_admin": return "manual_admin";
  }
}

export function platformJobInvocationForDriver(driver: PlatformJobDriver): PlatformJobInvocation {
  switch (driver) {
    case "manual_admin": return { triggerKind: "operator", invocationSource: driver };
    case "pg_cron":
    case "vercel_cron": return { triggerKind: "scheduler", invocationSource: driver };
    case "worker": return { triggerKind: "worker", invocationSource: driver };
  }
}

function managedDriverForInvocation(invocation: PlatformJobInvocation): PlatformJobDriver {
  if (!(["worker", "scheduler", "operator"] as const).includes(invocation.triggerKind)) {
    throw new Error("platform_job_invalid_trigger_kind");
  }
  const source = invocation.invocationSource.trim();
  const driver = source as PlatformJobDriver;
  const expected = platformJobInvocationForDriver(driver);
  if (!expected || expected.triggerKind !== invocation.triggerKind) {
    throw new Error("platform_job_invalid_invocation");
  }
  return driver;
}

function claimResult(data: unknown): { acquired: boolean; runId: string | null; reason: string } {
  const row = Array.isArray(data) ? data[0] : data;
  const record = plainRecord(row);
  return {
    acquired: record?.acquired === true,
    runId: typeof record?.run_id === "string" ? record.run_id : null,
    reason: typeof record?.reason === "string" ? record.reason : "unknown",
  };
}

function claimV4Result(data: unknown): PlatformJobClaim {
  const record = firstRpcRow(data);
  const configRevision = typeof record?.config_revision === "number" && Number.isInteger(record.config_revision)
    ? record.config_revision
    : undefined;
  return {
    acquired: record?.acquired === true,
    runId: typeof record?.run_id === "string" ? record.run_id : null,
    reason: typeof record?.reason === "string" ? record.reason : "unknown",
    runtimeConfig: Object.freeze(plainRecord(record?.runtime_config) ?? {}),
    ...(configRevision !== undefined ? { configRevision } : {}),
    overrideExpiresAt: typeof record?.override_expires_at === "string" ? record.override_expires_at : null,
  };
}

export interface ManagedJobRunOptions {
  /** Release and deployment identity merged into every claim and finish row's metadata. */
  releaseCorrelation: () => Record<string, string | null>;
  /** Failure reason recorded when a failed run's summary carries none. */
  defaultFailureReason: string;
}

export interface SupabasePlatformJobRunLedgerOptions extends ManagedJobRunOptions {
  /** Message of the error thrown when the backstop state cannot be read. */
  backstopReadError: string;
  /** Message of the error thrown when the latest terminal run cannot be read. */
  checkpointReadError: string;
  /** @experimental Managed RPC protocol generation (`"v2"` default for 1.x compatibility; `"v3"` for fence-checked v3 RPCs; `"v4"` for runtimeConfig/pause-override/min-interval controls). */
  protocol?: "v2" | "v3" | "v4";
}

function validateV3Invocation(invocation: PlatformJobInvocation): { triggerKind: PlatformJobInvocation["triggerKind"]; invocationSource: string } {
  if (!(["worker", "scheduler", "operator"] as const).includes(invocation.triggerKind)) {
    throw new Error("platform_job_invalid_trigger_kind");
  }
  const invocationSource = invocation.invocationSource.trim();
  if (!invocationSource) throw new Error("platform_job_invocation_source_required");
  return { triggerKind: invocation.triggerKind, invocationSource };
}

async function rpcClaimJobRunV3(
  client: PlatformJobClient,
  jobName: string,
  invocation: PlatformJobInvocation,
  leaseSeconds: number,
  options: ManagedJobRunOptions,
) {
  const { triggerKind, invocationSource } = validateV3Invocation(invocation);
  const { data, error } = await client.rpc("platform_claim_job_run_v3", {
    p_job_name: jobName,
    p_trigger_kind: triggerKind,
    p_invocation_source: invocationSource,
    p_lease_seconds: leaseSeconds,
    p_metadata: {
      triggerKind,
      invocationSource,
      ...options.releaseCorrelation(),
    },
  });
  if (error) throw new Error(error.message ?? "platform_claim_job_run_v3 failed");
  return claimResult(data);
}

async function rpcClaimJobRunV4(
  client: PlatformJobClient,
  jobName: string,
  invocation: PlatformJobInvocation,
  leaseSeconds: number,
  options: ManagedJobRunOptions,
  claimOptions?: PlatformJobClaimOptions,
): Promise<PlatformJobClaim> {
  const { triggerKind, invocationSource } = validateV3Invocation(invocation);
  const { data, error } = await client.rpc("platform_claim_job_run_v4", {
    p_job_name: jobName,
    p_trigger_kind: triggerKind,
    p_invocation_source: invocationSource,
    p_lease_seconds: leaseSeconds,
    p_metadata: {
      triggerKind,
      invocationSource,
      ...options.releaseCorrelation(),
    },
    p_override_pause: claimOptions?.overridePause === true,
  });
  if (error) throw new Error(error.message ?? "platform_claim_job_run_v4 failed");
  return claimV4Result(data);
}

async function rpcFinishJobRunV3(
  client: PlatformJobClient,
  jobName: string,
  runId: string,
  status: PlatformJobFinishStatus,
  result: PlatformJobFinishSummary,
  options: ManagedJobRunOptions,
  extraMetadata?: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await client.rpc<boolean>("platform_finish_job_run_v3", {
    p_job_name: jobName,
    p_run_id: runId,
    p_status: status,
    p_checked: result.checked,
    p_updated: result.updated,
    p_error: status === "failed" ? result.reason ?? options.defaultFailureReason : null,
    p_support_code: null,
    p_metadata: {
      failures: result.failures,
      skipped: result.skipped,
      reason: result.reason ?? null,
      ...options.releaseCorrelation(),
      ...(extraMetadata ?? {}),
    },
  });
  if (error) throw new Error(error.message ?? "platform_finish_job_run_v3 failed");
  return data === true;
}

/** The managed v2/v3 compatibility calls, bound to the deployment's release correlation. */
export function createManagedJobRunCalls(options: ManagedJobRunOptions) {
  /** Compatibility surface for existing managed v2 consumers. */
  async function claimJobRun(
    client: PlatformJobClient,
    jobName: string,
    driver: PlatformJobDriver,
    leaseSeconds = 900,
  ) {
    const { data, error } = await client.rpc("platform_claim_job_run", {
      p_job_name: jobName,
      p_driver: driver,
      p_lease_seconds: leaseSeconds,
      p_metadata: {
        driver,
        triggerSource: driver === "vercel_cron" ? "vercel_cron_manual" : driver,
        ...options.releaseCorrelation(),
      },
    });
    if (error) throw new Error(error.message ?? "platform_claim_job_run failed");
    return claimResult(data);
  }

  /** Compatibility surface for existing managed v3 consumers. */
  async function claimJobRunV3(
    client: PlatformJobClient,
    jobName: string,
    invocation: PlatformJobInvocation,
    leaseSeconds = 900,
  ) {
    return rpcClaimJobRunV3(client, jobName, invocation, leaseSeconds, options);
  }

  /** Compatibility surface for existing managed v2 consumers. */
  async function finishJobRun(
    client: PlatformJobClient,
    jobName: string,
    runId: string,
    status: PlatformJobFinishStatus,
    result: PlatformJobFinishSummary,
    extraMetadata?: Record<string, unknown>,
  ) {
    const { data, error } = await client.rpc<boolean>("platform_finish_job_run_v2", {
      p_job_name: jobName,
      p_run_id: runId,
      p_status: status,
      p_checked: result.checked,
      p_updated: result.updated,
      p_error: status === "failed" ? result.reason ?? options.defaultFailureReason : null,
      p_support_code: null,
      p_metadata: {
        driver: "manual_admin",
        failures: result.failures,
        skipped: result.skipped,
        reason: result.reason ?? null,
        ...options.releaseCorrelation(),
        ...(extraMetadata ?? {}),
      },
    });
    if (error) throw new Error(error.message ?? "platform_finish_job_run_v2 failed");
    return data === true;
  }

  /** Compatibility surface for existing managed v3 consumers. */
  async function finishJobRunV3(
    client: PlatformJobClient,
    jobName: string,
    runId: string,
    status: PlatformJobFinishStatus,
    result: PlatformJobFinishSummary,
    extraMetadata?: Record<string, unknown>,
  ) {
    await rpcFinishJobRunV3(client, jobName, runId, status, result, options, extraMetadata);
  }

  return { claimJobRun, claimJobRunV3, finishJobRun, finishJobRunV3 };
}

/** @experimental Managed v3 helpers returning boolean fence application (`finishJobRunV3Checked`) without breaking `createManagedJobRunCalls().finishJobRunV3` (`Promise<void>`). */
export function createManagedJobRunV3Calls(options: ManagedJobRunOptions) {
  return {
    claimJobRunV3(
      client: PlatformJobClient,
      jobName: string,
      invocation: PlatformJobInvocation,
      leaseSeconds = 900,
    ) {
      return rpcClaimJobRunV3(client, jobName, invocation, leaseSeconds, options);
    },
    finishJobRunV3Checked(
      client: PlatformJobClient,
      jobName: string,
      runId: string,
      status: PlatformJobFinishStatus,
      result: PlatformJobFinishSummary,
      extraMetadata?: Record<string, unknown>,
    ): Promise<boolean> {
      return rpcFinishJobRunV3(client, jobName, runId, status, result, options, extraMetadata);
    },
  };
}

/** @experimental Managed v4 helpers returning effective `runtimeConfig`, `configRevision`, and boolean finish fence status without altering `createManagedJobRunCalls()`. */
export function createManagedJobRunV4Calls(options: ManagedJobRunOptions) {
  return {
    claimJobRunV4(
      client: PlatformJobClient,
      jobName: string,
      invocation: PlatformJobInvocation,
      leaseSeconds = 900,
      claimOptions?: PlatformJobClaimOptions,
    ) {
      return rpcClaimJobRunV4(client, jobName, invocation, leaseSeconds, options, claimOptions);
    },
    finishJobRunV3Checked(
      client: PlatformJobClient,
      jobName: string,
      runId: string,
      status: PlatformJobFinishStatus,
      result: PlatformJobFinishSummary,
      extraMetadata?: Record<string, unknown>,
    ): Promise<boolean> {
      return rpcFinishJobRunV3(client, jobName, runId, status, result, options, extraMetadata);
    },
  };
}

/** Managed adapter for the semantic job-run port. */
export function createSupabasePlatformJobRunLedger(
  client: PlatformJobSupabaseClient,
  options: SupabasePlatformJobRunLedgerOptions,
): PlatformJobRunLedgerPort {
  const protocol = options.protocol ?? "v2";
  return {
    async claimJobRun(jobName, invocation, leaseSeconds = 900, claimOptions) {
      if (protocol === "v4") {
        return rpcClaimJobRunV4(client, jobName, invocation, leaseSeconds, options, claimOptions);
      }
      if (claimOptions?.overridePause === true) {
        throw new Error("platform_job_override_pause_requires_v4");
      }
      if (protocol === "v3") {
        return rpcClaimJobRunV3(client, jobName, invocation, leaseSeconds, options);
      }
      const driver = managedDriverForInvocation(invocation);
      const { data, error } = await client.rpc("platform_claim_job_run", {
        p_job_name: jobName,
        p_driver: driver,
        p_lease_seconds: leaseSeconds,
        p_metadata: {
          driver,
          triggerSource: triggerSourceForDriver(driver),
          ...options.releaseCorrelation(),
        },
      });
      if (error) throw new Error(error.message ?? "platform_claim_job_run failed");
      return claimResult(data);
    },

    async finishJobRun(jobName, runId, invocation, status, result, extraMetadata) {
      if (protocol === "v3" || protocol === "v4") {
        const { triggerKind, invocationSource } = validateV3Invocation(invocation);
        return rpcFinishJobRunV3(client, jobName, runId, status, result, options, {
          ...(extraMetadata ?? {}),
          triggerKind,
          invocationSource,
        });
      }
      const driver = managedDriverForInvocation(invocation);
      const { data, error } = await client.rpc<boolean>("platform_finish_job_run_v2", {
        p_job_name: jobName,
        p_run_id: runId,
        p_status: status,
        p_checked: result.checked,
        p_updated: result.updated,
        p_error: status === "failed" ? result.reason ?? options.defaultFailureReason : null,
        p_support_code: null,
        p_metadata: {
          failures: result.failures,
          skipped: result.skipped,
          reason: result.reason ?? null,
          ...options.releaseCorrelation(),
          ...(extraMetadata ?? {}),
          driver,
        },
      });
      if (error) throw new Error(error.message ?? "platform_finish_job_run_v2 failed");
      return data === true;
    },

    async readJobBackstopState(jobName): Promise<PlatformJobBackstopState | null> {
      const { data, error } = await client
        .from("platform_job_controls")
        .select("last_status,last_success_at")
        .eq("job_name", jobName)
        .maybeSingle();
      if (error) throw new Error(options.backstopReadError);
      return data ? {
        lastStatus: data.last_status ?? null,
        lastSuccessAt: data.last_success_at ?? null,
      } : null;
    },

    async readLatestTerminalRunMetadata(jobName) {
      const { data, error } = await client
        .from("platform_job_runs")
        .select("metadata")
        .eq("job_name", jobName)
        .in("status", ["success", "failed"])
        .order("started_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw new Error(options.checkpointReadError);
      return plainRecord(data?.metadata);
    },
  };
}
