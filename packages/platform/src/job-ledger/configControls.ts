// Direct PostgreSQL and managed (Supabase) control helpers for versioned v4 job
// runtime configuration, TTL overrides, CAS revision updates, and owner-only audit receipts.

import { createHash } from "node:crypto";
import type { PgQueryExecutor } from "../data/index.js";
import type { PlatformJobTriggerKind } from "./ports.js";
import { firstRpcRow, plainRecord } from "./rpcRows.js";
import type { PlatformJobClient } from "./supabase.js";

/** @experimental Mutable patch accepted by `platform_control_set_job_config`. */
export interface PlatformJobConfigPatch {
  enabled?: boolean;
  pausedUntil?: string | null;
  minIntervalSeconds?: number | null;
  baseRuntimeConfig?: Readonly<Record<string, unknown>>;
  overrideRuntimeConfig?: Readonly<Record<string, unknown>> | null;
  overrideExpiresAt?: string | null;
  allowedTriggerKinds?: readonly PlatformJobTriggerKind[];
  codeLocked?: boolean;
}

/** @experimental Control state projected from `platform_control_get_job_config`. */
export interface PlatformJobConfigControlState {
  jobName: string;
  enabled: boolean;
  pausedUntil: string | null;
  minIntervalSeconds: number | null;
  baseRuntimeConfig: Readonly<Record<string, unknown>>;
  overrideRuntimeConfig: Readonly<Record<string, unknown>> | null;
  overrideExpiresAt: string | null;
  effectiveRuntimeConfig: Readonly<Record<string, unknown>>;
  allowedTriggerKinds: readonly PlatformJobTriggerKind[] | null;
  configRevision: number;
  updatedBy: string | null;
  codeLocked: boolean;
  updatedAt: string;
}

/** @experimental Durable audit receipt recorded by `platform_control_set_job_config`. */
export interface PlatformJobConfigReceipt {
  jobName: string;
  idempotencyKey: string;
  payloadDigest: string;
  expectedRevision: number;
  resultingRevision: number;
  executorOperatorId: string;
  approvedByRef: string;
  appliedPatch: Readonly<Record<string, unknown>>;
  resultingState: Readonly<Record<string, unknown>>;
  createdAt: string;
}

/** @experimental Inputs for an idempotent, revision-fenced `v4` job config update. */
export interface PlatformJobConfigApplyInput {
  jobName: string;
  expectedRevision: number;
  idempotencyKey: string;
  patch: PlatformJobConfigPatch;
  executorOperatorId: string;
  approvedByRef: string;
  forceCritical?: boolean;
  /** Optional operator-approved SHA-256 digest checked locally against the canonical patch before applying. */
  expectedDigest?: string;
}

/** @experimental Outcome returned by `applyPostgresJobConfig` / `applyManagedJobConfig`. */
export interface PlatformJobConfigApplyResult {
  outcome: "applied" | "replayed";
  replayed: boolean;
  jobName: string;
  idempotencyKey: string;
  payloadDigest: string;
  expectedRevision: number;
  resultingRevision: number;
  executorOperatorId: string;
  approvedByRef: string;
  resultingState: Readonly<Record<string, unknown>>;
  createdAt: string;
}

const VALID_TRIGGER_KINDS = new Set<PlatformJobTriggerKind>(["worker", "scheduler", "operator"]);
const ALLOWED_PATCH_KEYS = new Set([
  "enabled",
  "pausedUntil",
  "minIntervalSeconds",
  "baseRuntimeConfig",
  "overrideRuntimeConfig",
  "overrideExpiresAt",
  "allowedTriggerKinds",
  "codeLocked",
]);

const GET_CONFIG_SQL = `
  SELECT job_name, enabled, paused_until, min_interval_seconds, base_runtime_config,
         override_runtime_config, override_expires_at, effective_runtime_config,
         allowed_trigger_kinds, config_revision, updated_by, code_locked, updated_at
  FROM public.platform_control_get_job_config($1)`;

const SET_CONFIG_SQL = `
  SELECT outcome, replayed, job_name, idempotency_key, payload_digest,
         expected_revision, resulting_revision, executor_operator_id,
         approved_by_ref, resulting_state, created_at
  FROM public.platform_control_set_job_config($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`;

const GET_RECEIPT_SQL = `
  SELECT job_name, idempotency_key, payload_digest, expected_revision,
         resulting_revision, executor_operator_id, approved_by_ref,
         applied_patch, resulting_state, created_at
  FROM public.platform_control_get_job_receipt($1, $2)`;

/** @experimental Compute the deterministic canonical SHA-256 hex digest for a validated job config patch. */
export function computeJobConfigPatchDigest(patch: PlatformJobConfigPatch): string {
  const normalized = normalizePatch(patch);
  return createHash("sha256").update(canonicalJson(normalized)).digest("hex");
}

/** @experimental Read one or all `v4` job control records through PostgreSQL `platform_control_get_job_config`. */
export async function readPostgresJobConfig(
  executor: PgQueryExecutor,
  jobName?: string,
): Promise<PlatformJobConfigControlState[]> {
  const target = normalizeOptionalJobName(jobName);
  const result = await executor.query(GET_CONFIG_SQL, [target]);
  return result.rows.map((row) => normalizeControlRow(plainRecord(row)));
}

/** @experimental Read one or all `v4` job control records through managed RPC `platform_control_get_job_config`. */
export async function readManagedJobConfig(
  client: PlatformJobClient,
  jobName?: string,
): Promise<PlatformJobConfigControlState[]> {
  const target = normalizeOptionalJobName(jobName);
  const { data, error } = await client.rpc("platform_control_get_job_config", { p_job_name: target });
  if (error) throw new Error(error.message ?? "platform_control_get_job_config failed");
  const rows = Array.isArray(data) ? data : data ? [data] : [];
  return rows.map((row) => normalizeControlRow(plainRecord(row)));
}

/** @experimental Apply a CAS-fenced, idempotent `v4` job config update through PostgreSQL `platform_control_set_job_config`. */
export async function applyPostgresJobConfig(
  executor: PgQueryExecutor,
  input: PlatformJobConfigApplyInput,
): Promise<PlatformJobConfigApplyResult> {
  const prepared = prepareApply(input);
  const result = await executor.query(SET_CONFIG_SQL, [
    prepared.jobName,
    prepared.expectedRevision,
    prepared.idempotencyKey,
    prepared.payloadDigest,
    prepared.normalizedPatch,
    prepared.executorOperatorId,
    prepared.approvedByRef,
    prepared.forceCritical,
  ]);
  return normalizeApplyRow(plainRecord(result.rows[0]));
}

/** @experimental Apply a CAS-fenced, idempotent `v4` job config update through managed RPC `platform_control_set_job_config`. */
export async function applyManagedJobConfig(
  client: PlatformJobClient,
  input: PlatformJobConfigApplyInput,
): Promise<PlatformJobConfigApplyResult> {
  const prepared = prepareApply(input);
  const { data, error } = await client.rpc("platform_control_set_job_config", {
    p_job_name: prepared.jobName,
    p_expected_revision: prepared.expectedRevision,
    p_idempotency_key: prepared.idempotencyKey,
    p_payload_digest: prepared.payloadDigest,
    p_patch: prepared.normalizedPatch,
    p_executor_operator_id: prepared.executorOperatorId,
    p_approved_by_ref: prepared.approvedByRef,
    p_force_critical: prepared.forceCritical,
  });
  if (error) throw new Error(error.message ?? "platform_control_set_job_config failed");
  return normalizeApplyRow(firstRpcRow(data));
}

/** @experimental Fetch a stored `v4` job config receipt by `(jobName, idempotencyKey)` from PostgreSQL. */
export async function readPostgresJobConfigReceipt(
  executor: PgQueryExecutor,
  jobName: string,
  idempotencyKey: string,
): Promise<PlatformJobConfigReceipt | null> {
  const result = await executor.query(GET_RECEIPT_SQL, [
    requireNonEmpty("platform_job_name_required", jobName),
    normalizeIdempotencyKey(idempotencyKey),
  ]);
  const row = plainRecord(result.rows[0]);
  return row ? normalizeReceiptRow(row) : null;
}

/** @experimental Fetch a stored `v4` job config receipt by `(jobName, idempotencyKey)` through managed RPC. */
export async function readManagedJobConfigReceipt(
  client: PlatformJobClient,
  jobName: string,
  idempotencyKey: string,
): Promise<PlatformJobConfigReceipt | null> {
  const { data, error } = await client.rpc("platform_control_get_job_receipt", {
    p_job_name: requireNonEmpty("platform_job_name_required", jobName),
    p_idempotency_key: normalizeIdempotencyKey(idempotencyKey),
  });
  if (error) throw new Error(error.message ?? "platform_control_get_job_receipt failed");
  const row = firstRpcRow(data);
  return row ? normalizeReceiptRow(row) : null;
}

function normalizeOptionalJobName(jobName: string | undefined): string | null {
  if (jobName === undefined) return null;
  const trimmed = jobName.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function requireNonEmpty(code: string, value: string, maxLen = 128): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > maxLen) throw new Error(code);
  return trimmed;
}

function normalizeIdempotencyKey(key: string): string {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (trimmed.length < 8 || trimmed.length > 128) {
    throw new Error("platform_job_config_idempotency_key_invalid");
  }
  return trimmed;
}

function normalizePatch(patch: PlatformJobConfigPatch): Record<string, unknown> {
  const record = plainRecord(patch);
  if (!record) throw new Error("platform_job_config_patch_invalid");
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const val = record[key];
    if (val === undefined) continue;
    if (!ALLOWED_PATCH_KEYS.has(key)) throw new Error("platform_job_config_patch_unknown_key");
    if ((key === "enabled" || key === "codeLocked") && typeof val !== "boolean") {
      throw new Error(`platform_job_config_${key}_invalid`);
    }
    if ((key === "pausedUntil" || key === "overrideExpiresAt") && val !== null && typeof val !== "string") {
      throw new Error(`platform_job_config_${key}_invalid`);
    }
    if (key === "minIntervalSeconds" && val !== null && (!Number.isInteger(val) || (val as number) < 1 || (val as number) > 86400)) {
      throw new Error("platform_job_config_min_interval_invalid");
    }
    if (key === "baseRuntimeConfig" && !plainRecord(val)) {
      throw new Error("platform_job_config_base_runtime_config_invalid");
    }
    if (key === "overrideRuntimeConfig" && val !== null && !plainRecord(val)) {
      throw new Error("platform_job_config_override_runtime_config_invalid");
    }
    if (key === "allowedTriggerKinds") {
      if (!Array.isArray(val) || val.length === 0 || val.some((k) => !VALID_TRIGGER_KINDS.has(k as PlatformJobTriggerKind))) {
        throw new Error("platform_job_config_trigger_kinds_invalid");
      }
      out[key] = [...val];
      continue;
    }
    out[key] = val;
  }
  return out;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const rec = plainRecord(value);
  if (rec) {
    const entries = Object.keys(rec).sort().filter((k) => rec[k] !== undefined);
    return `{${entries.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function prepareApply(input: PlatformJobConfigApplyInput) {
  const jobName = requireNonEmpty("platform_job_name_required", input.jobName);
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new Error("platform_job_config_expected_revision_invalid");
  }
  const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
  const executorOperatorId = requireNonEmpty("platform_job_config_executor_required", input.executorOperatorId);
  const approvedByRef = requireNonEmpty("platform_job_config_approver_required", input.approvedByRef);
  const normalizedPatch = normalizePatch(input.patch);
  const payloadDigest = createHash("sha256").update(canonicalJson(normalizedPatch)).digest("hex");
  if (input.expectedDigest !== undefined && input.expectedDigest.trim() !== payloadDigest) {
    throw new Error("platform_job_config_digest_mismatch");
  }
  return {
    jobName,
    expectedRevision: input.expectedRevision,
    idempotencyKey,
    payloadDigest,
    normalizedPatch,
    executorOperatorId,
    approvedByRef,
    forceCritical: input.forceCritical === true,
  };
}

function timestampString(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  return null;
}

function normalizeControlRow(row: Record<string, unknown> | null): PlatformJobConfigControlState {
  if (!row || typeof row.job_name !== "string") {
    throw new Error("platform_control_get_job_config_invalid_row");
  }
  return {
    jobName: row.job_name,
    enabled: row.enabled === true,
    pausedUntil: timestampString(row.paused_until),
    minIntervalSeconds: typeof row.min_interval_seconds === "number" ? row.min_interval_seconds : null,
    baseRuntimeConfig: Object.freeze(plainRecord(row.base_runtime_config) ?? {}),
    overrideRuntimeConfig: plainRecord(row.override_runtime_config) ? Object.freeze(plainRecord(row.override_runtime_config)!) : null,
    overrideExpiresAt: timestampString(row.override_expires_at),
    effectiveRuntimeConfig: Object.freeze(plainRecord(row.effective_runtime_config) ?? {}),
    allowedTriggerKinds: Array.isArray(row.allowed_trigger_kinds)
      ? Object.freeze(row.allowed_trigger_kinds.filter((k): k is PlatformJobTriggerKind => VALID_TRIGGER_KINDS.has(k as PlatformJobTriggerKind)))
      : null,
    configRevision: typeof row.config_revision === "number" ? row.config_revision : 1,
    updatedBy: typeof row.updated_by === "string" ? row.updated_by : null,
    codeLocked: row.code_locked === true,
    updatedAt: timestampString(row.updated_at) ?? "",
  };
}

function normalizeApplyRow(row: Record<string, unknown> | null): PlatformJobConfigApplyResult {
  if (!row || typeof row.job_name !== "string") {
    throw new Error("platform_control_set_job_config_invalid_row");
  }
  return {
    outcome: row.outcome === "replayed" ? "replayed" : "applied",
    replayed: row.replayed === true,
    jobName: row.job_name,
    idempotencyKey: String(row.idempotency_key ?? ""),
    payloadDigest: String(row.payload_digest ?? ""),
    expectedRevision: Number(row.expected_revision),
    resultingRevision: Number(row.resulting_revision),
    executorOperatorId: String(row.executor_operator_id ?? ""),
    approvedByRef: String(row.approved_by_ref ?? ""),
    resultingState: Object.freeze(plainRecord(row.resulting_state) ?? {}),
    createdAt: timestampString(row.created_at) ?? "",
  };
}

function normalizeReceiptRow(row: Record<string, unknown>): PlatformJobConfigReceipt {
  return {
    jobName: String(row.job_name ?? ""),
    idempotencyKey: String(row.idempotency_key ?? ""),
    payloadDigest: String(row.payload_digest ?? ""),
    expectedRevision: Number(row.expected_revision),
    resultingRevision: Number(row.resulting_revision),
    executorOperatorId: String(row.executor_operator_id ?? ""),
    approvedByRef: String(row.approved_by_ref ?? ""),
    appliedPatch: Object.freeze(plainRecord(row.applied_patch) ?? {}),
    resultingState: Object.freeze(plainRecord(row.resulting_state) ?? {}),
    createdAt: timestampString(row.created_at) ?? "",
  };
}
