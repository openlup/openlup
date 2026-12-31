import type { PoolClient } from "pg";
import {
  ADMIN_FILES as ADMIN_FILES_IMPL,
  assertQualifiedAdminPostgresSelection as assertQualifiedAdminPostgresSelectionImpl,
  assertQualifiedAdminPostgresSession as assertQualifiedAdminPostgresSessionImpl,
  checkedQualifiedAdminCatalog,
  expectedQualifiedAdminMemberships as expectedQualifiedAdminMembershipsImpl,
  qualifiedAdminPostgresCatalogPayload as qualifiedAdminPostgresCatalogPayloadImpl,
  qualifiedAdminPostgresStartupOptions as qualifiedAdminPostgresStartupOptionsImpl,
  qualifiedAdminPrefixPhase as qualifiedAdminPrefixPhaseImpl,
} from "./qualified-install/adminProfile.js";
import { checkoutAclMismatch, checkoutLoginUnready } from "./qualified-install/shared.js";
import {
  assertQualifiedPostgresSelection as assertQualifiedPostgresSelectionImpl,
  assertQualifiedPostgresSession as assertQualifiedPostgresSessionImpl,
  checkedCatalog,
  qualifiedPostgresCatalogPayload as qualifiedPostgresCatalogPayloadImpl,
  qualifiedPostgresStartupOptions as qualifiedPostgresStartupOptionsImpl,
} from "./qualified-install/v2Profile.js";

export interface QualifiedPostgresInstallation {
  generation: "qualified-v2";
  roleMode: "installer-managed" | "operator-provisioned";
  migrationLogin: string;
  bootstrapLogin: string;
  runtimeLogin: string;
  restoreLogin?: string;
}
type Applied = Readonly<{ file: string; sha256: string; position: number }>;

export function assertQualifiedPostgresSelection(value: QualifiedPostgresInstallation): void {
  assertQualifiedPostgresSelectionImpl(value);
}

/** Fixed, identifier-only startup transport. It grants no database capability. */
export function qualifiedPostgresStartupOptions(value: QualifiedPostgresInstallation): string {
  return qualifiedPostgresStartupOptionsImpl(value);
}

/** One read-only admission boundary called by the existing runner while its session lock is held. */
export async function assertQualifiedPostgresSession(client: PoolClient, applied: readonly Applied[], selection: QualifiedPostgresInstallation, lockName: string): Promise<void> {
  await assertQualifiedPostgresSessionImpl(client, applied, selection, lockName);
}

/** A distinct payload format; the issued selected-catalog-v2 payload remains untouched. */
export async function qualifiedPostgresCatalogPayload(client: PoolClient, selection: QualifiedPostgresInstallation, lockName: string): Promise<string> {
  return qualifiedPostgresCatalogPayloadImpl(client, selection, lockName);
}

export type QualifiedAdminPostgresInstallation = {
  generation: "qualified-admin";
  migrationLogin: string;
  bootstrapLogin: string;
  runtimeLogin: string;
  restoreLogin: string;
  /** Existing recipe target/layout carried into provider admission. */
  target?: "rds" | "render";
  layout?: "serial-cluster" | "managed-pg16";
  /** Host-declared trusted provider role inventory; only this bootstrap may join it. */
  trustedControlPlane?: { roleNames: readonly string[] };
} & ({ roleMode: "installer-managed"; operatorLogin?: never }
  | { roleMode: "operator-provisioned"; operatorLogin: string });

export const ADMIN_FILES: {
  readonly baseline: "db/platform/migrations/qa_00000000000000_platform_baseline.sql";
  readonly actor: "db/platform/migrations/qb_20260810180001_self_host_actor_auth.sql";
  readonly acquisition: "db/platform/migrations/qb_20260816140000_acquisition_case_foundation.sql";
  readonly runtime: "db/platform/migrations/qb_20261026130000_runtime_capabilities.sql";
  readonly retainedImport: "db/platform/migrations/qb_20261026140000_retained_client_subscription_import.sql";
  readonly contexts: "db/platform/migrations/q2_20261028100000_runtime_capability_completion.sql";
} = ADMIN_FILES_IMPL;

export function assertQualifiedAdminPostgresSelection(input: QualifiedAdminPostgresInstallation): void {
  assertQualifiedAdminPostgresSelectionImpl(input);
}

/** Identifier-only transport; the selected generation never falls back to v2. */
export function qualifiedAdminPostgresStartupOptions(input: QualifiedAdminPostgresInstallation): string {
  return qualifiedAdminPostgresStartupOptionsImpl(input);
}

export type AdminPrefixPhase = Readonly<{
  actorPresent: boolean;
  acquisitionPresent: boolean;
  acquisitionExecutionOpen: boolean;
  retainedImportPresent: boolean;
  contextsPresent: boolean;
}>;

/** The existing runner proves the exact source prefix before this observation. */
export function qualifiedAdminPrefixPhase(applied: readonly { file: string }[], input: QualifiedAdminPostgresInstallation): AdminPrefixPhase {
  return qualifiedAdminPrefixPhaseImpl(applied, input);
}

export type AdminObservedMembership = Readonly<{
  grantedRole: string; memberRole: string; grantorRole: string;
  adminOption: boolean; inheritOption: boolean; setOption: boolean;
}>;

/** Fixed expected rows for equality checking. This does not synthesize GRANT SQL. */
export function expectedQualifiedAdminMemberships(input: QualifiedAdminPostgresInstallation, phase: AdminPrefixPhase,
  clusterRootLogin = input.bootstrapLogin): readonly AdminObservedMembership[] {
  return expectedQualifiedAdminMembershipsImpl(input, phase, clusterRootLogin);
}

export async function assertQualifiedAdminPostgresSession(client: PoolClient, applied: readonly Applied[], selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<void> {
  await assertQualifiedAdminPostgresSessionImpl(client, applied, selection, lockName);
}

/** Distinct payload; checks above precede all principal field normalization. */
export async function qualifiedAdminPostgresCatalogPayload(client: PoolClient, selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<string> {
  return qualifiedAdminPostgresCatalogPayloadImpl(client, selection, lockName);
}

/** @internal @experimental Verify the fixed role on the selected migration session. */
export async function assertQualifiedCheckoutOwnerState(
  client: PoolClient, applied: readonly Applied[], selection: QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation,
  lockName: string, requirement: "present" | "granted",
): Promise<void> {
  const { checkout } = selection.generation === "qualified-admin"
    ? await checkedQualifiedAdminCatalog(client, selection, applied, lockName)
    : await checkedCatalog(client, selection, applied, lockName);
  if (checkout.state === "absent") checkoutLoginUnready("Prepare the dedicated checkout login and verify the handoff.");
  if (requirement === "granted" && checkout.state !== "granted") checkoutAclMismatch("checkout routines");
}
