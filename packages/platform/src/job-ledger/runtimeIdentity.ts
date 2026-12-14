// Fail-closed runtime identity verification helpers backed by owner-only
// `public.platform_runtime_identity` and `SECURITY DEFINER` RPC `platform_runtime_identity_matches`.

import type { PgQueryExecutor } from "../data/index.js";
import { firstRpcRow, plainRecord } from "./rpcRows.js";
import type { PlatformJobSupabaseClient } from "./supabase.js";

/** @experimental Runtime identity match classification returned by the database check. */
export type PlatformRuntimeIdentityStatus = "matched" | "mismatch" | "unseeded" | "ambiguous";

/** @experimental Supported deployment environment classifications for `platform_runtime_identity`. */
export type PlatformRuntimeIdentityEnvironmentClass = "production" | "staging" | "preview" | "development" | "test";

/** @experimental Expected identity coordinates passed by a runtime process before mutating work. */
export interface PlatformRuntimeIdentityExpectation {
  expectedIdentityKey: string;
  expectedEnvironmentClass?: PlatformRuntimeIdentityEnvironmentClass;
  expectedHost?: string;
}

/** @experimental Result returned by `platform_runtime_identity_matches`. */
export interface PlatformRuntimeIdentityCheck {
  matched: boolean;
  status: PlatformRuntimeIdentityStatus;
  activeCount: number;
  recordedEnvironmentClass: PlatformRuntimeIdentityEnvironmentClass | null;
  recordedHost: string | null;
}

const CHECK_SQL = `
  SELECT matched, status, active_count, recorded_environment_class, recorded_host
  FROM public.platform_runtime_identity_matches($1, $2, $3)`;

const ENVIRONMENT_CLASSES = new Set<PlatformRuntimeIdentityEnvironmentClass>([
  "production",
  "staging",
  "preview",
  "development",
  "test",
]);

const STATUSES = new Set<PlatformRuntimeIdentityStatus>(["matched", "mismatch", "unseeded", "ambiguous"]);

function normalizeExpectation(expectation: PlatformRuntimeIdentityExpectation): {
  expectedIdentityKey: string;
  expectedEnvironmentClass: PlatformRuntimeIdentityEnvironmentClass | null;
  expectedHost: string | null;
} {
  const expectedIdentityKey = expectation.expectedIdentityKey.trim();
  if (!expectedIdentityKey || expectedIdentityKey.length > 128) {
    throw new Error("platform_runtime_identity_expected_key_required");
  }

  let expectedEnvironmentClass: PlatformRuntimeIdentityEnvironmentClass | null = null;
  if (expectation.expectedEnvironmentClass !== undefined) {
    if (!ENVIRONMENT_CLASSES.has(expectation.expectedEnvironmentClass)) {
      throw new Error("platform_runtime_identity_invalid_environment_class");
    }
    expectedEnvironmentClass = expectation.expectedEnvironmentClass;
  }

  let expectedHost: string | null = null;
  if (expectation.expectedHost !== undefined) {
    const trimmedHost = expectation.expectedHost.trim();
    if (!trimmedHost || trimmedHost.length > 255) {
      throw new Error("platform_runtime_identity_invalid_expected_host");
    }
    expectedHost = trimmedHost;
  }

  return { expectedIdentityKey, expectedEnvironmentClass, expectedHost };
}

function parseRuntimeIdentityRow(row: Record<string, unknown> | null): PlatformRuntimeIdentityCheck {
  const matched = row?.matched;
  const status = row?.status;
  const activeCount = row?.active_count;
  const recordedEnv = row?.recorded_environment_class;
  const recordedHost = row?.recorded_host;

  if (
    typeof matched !== "boolean" ||
    typeof status !== "string" ||
    !STATUSES.has(status as PlatformRuntimeIdentityStatus) ||
    typeof activeCount !== "number" ||
    !Number.isInteger(activeCount) ||
    activeCount < 0
  ) {
    throw new Error("platform_runtime_identity_invalid_response");
  }

  let parsedEnv: PlatformRuntimeIdentityEnvironmentClass | null = null;
  if (recordedEnv !== null && recordedEnv !== undefined) {
    if (
      typeof recordedEnv !== "string" ||
      !ENVIRONMENT_CLASSES.has(recordedEnv as PlatformRuntimeIdentityEnvironmentClass)
    ) {
      throw new Error("platform_runtime_identity_invalid_response");
    }
    parsedEnv = recordedEnv as PlatformRuntimeIdentityEnvironmentClass;
  }

  if (recordedHost !== null && recordedHost !== undefined && typeof recordedHost !== "string") {
    throw new Error("platform_runtime_identity_invalid_response");
  }

  return {
    matched,
    status: status as PlatformRuntimeIdentityStatus,
    activeCount,
    recordedEnvironmentClass: parsedEnv,
    recordedHost: typeof recordedHost === "string" ? recordedHost : null,
  };
}

/**
 * @experimental Verify the active database runtime identity against caller expectations via
 * `platform_runtime_identity_matches` on a direct PostgreSQL executor, failing closed on invalid answers.
 */
export async function checkPostgresRuntimeIdentity(
  executor: PgQueryExecutor,
  expectation: PlatformRuntimeIdentityExpectation,
): Promise<PlatformRuntimeIdentityCheck> {
  const { expectedIdentityKey, expectedEnvironmentClass, expectedHost } = normalizeExpectation(expectation);
  const result = await executor.query(CHECK_SQL, [expectedIdentityKey, expectedEnvironmentClass, expectedHost]);
  return parseRuntimeIdentityRow(plainRecord(result.rows[0]));
}

/**
 * @experimental Verify the active database runtime identity against caller expectations via
 * `platform_runtime_identity_matches` on a managed Supabase client, failing closed on errors.
 */
export async function checkManagedRuntimeIdentity(
  client: PlatformJobSupabaseClient,
  expectation: PlatformRuntimeIdentityExpectation,
): Promise<PlatformRuntimeIdentityCheck> {
  const { expectedIdentityKey, expectedEnvironmentClass, expectedHost } = normalizeExpectation(expectation);
  const { data, error } = await client.rpc("platform_runtime_identity_matches", {
    p_expected_identity_key: expectedIdentityKey,
    p_expected_environment_class: expectedEnvironmentClass,
    p_expected_host: expectedHost,
  });
  if (error) {
    throw new Error(error.message ?? "platform_runtime_identity_matches failed");
  }
  return parseRuntimeIdentityRow(firstRpcRow(data));
}
