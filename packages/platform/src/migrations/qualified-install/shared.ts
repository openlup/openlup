import type { readQualifiedCatalogWithCheckoutAccess } from "../selectedCatalogProjection.js";
import { checkoutOwnerLogin } from "../catalog.js";

export interface QualifiedPostgresInstallation {
  generation: "qualified-v2";
  roleMode: "installer-managed" | "operator-provisioned";
  migrationLogin: string;
  bootstrapLogin: string;
  runtimeLogin: string;
  restoreLogin?: string;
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

export type Applied = Readonly<{ file: string; sha256: string; position: number }>;
export type CheckoutObservation = Awaited<ReturnType<typeof readQualifiedCatalogWithCheckoutAccess>>;
export type CatalogRow = CheckoutObservation["catalog"][number];
export type Attributes = Record<string, unknown>;

export const BASELINE = "db/platform/migrations/q2_00000000000000_platform_baseline.sql";
export const ACTOR = "db/platform/migrations/q2_20260810180001_self_host_actor_auth.sql";
export const ACQUISITION = "db/platform/migrations/q2_20260816140000_acquisition_case_foundation.sql";
export const IMPORT = "db/platform/migrations/q2_20261026140000_retained_client_subscription_import.sql";
export const PUBLICATION_FORWARD = "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql";
export const PUBLICATION_LOGIN = "openlup_catalog_publication";
export const PUBLICATION_FIX = "Provision openlup_catalog_publication as LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS with no memberships or owned objects.";
export const ACTOR_GROUPS = ["anon", "authenticated", "service_role"];
export const ACQUISITION_GROUPS = ["platform_acquisition_owner", "platform_acquisition_runtime", "openlup_retained_import_owner"];
export const GROUPS = [...ACTOR_GROUPS, ...ACQUISITION_GROUPS];
// PostgreSQL 16 predefined roles are a fixed host profile, not names supplied by the caller.
// https://www.postgresql.org/docs/16/predefined-roles.html
export const PREDEFINED = ["pg_database_owner", "pg_read_all_data", "pg_write_all_data", "pg_read_all_settings", "pg_read_all_stats", "pg_stat_scan_tables", "pg_monitor", "pg_signal_backend", "pg_read_server_files", "pg_write_server_files", "pg_execute_server_program", "pg_checkpoint", "pg_use_reserved_connections", "pg_create_subscription"];
export const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;

export function fail(code: string, options?: ErrorOptions): never {
  throw new Error(`qualified PostgreSQL installation refused: ${code}`, options);
}

export function checkoutLoginUnready(reason: string, diagnostic?: string): never {
  return fail(`checkout_owner_login_unready: ${checkoutOwnerLogin}. ${reason}`,
    diagnostic === undefined ? undefined : { cause: new Error(diagnostic) });
}

export function checkoutAclMismatch(subject: string): never {
  return fail(`checkout_owner_acl_mismatch: ${subject}. Restore the issued owner and ACL, then verify catalog readback.`);
}

export function attributes(row: CatalogRow): Attributes {
  const value: unknown = JSON.parse(row.attributes);
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("malformed_catalog_attributes");
  return value as Attributes;
}

export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function assertFlags(row: CatalogRow | undefined, expected: { login: boolean; inherit: boolean; superuser: boolean; elevated: boolean }): void {
  if (!row) return fail("required_role_missing");
  const a = attributes(row);
  if (a.login !== expected.login || a.inherit !== expected.inherit || a.superuser !== expected.superuser
    || ["createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== expected.elevated)
    || a.connectionLimit !== -1 || a.validUntil !== null) fail("role_flags_differ_from_qualified_profile");
}

export const SESSION_FACTS_SQL = String.raw`
WITH unsafe_replication_defaults AS (
  SELECT s.setrole FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) setting
  WHERE (s.setdatabase OPERATOR(pg_catalog.=) 0 OR s.setdatabase OPERATOR(pg_catalog.=)
    (SELECT oid FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database()))
    AND setting OPERATOR(pg_catalog.~~) 'session_replication_role=%' AND setting OPERATOR(pg_catalog.<>) 'session_replication_role=origin'
)
SELECT current_user::pg_catalog.text AS current_user,session_user::pg_catalog.text AS session_user,
  pg_catalog.current_schemas(true)::pg_catalog.text[] AS effective_search_path,
  (SELECT rolname::pg_catalog.text FROM pg_catalog.pg_roles WHERE oid OPERATOR(pg_catalog.=) 10) AS bootstrap_login,
  (SELECT pg_catalog.pg_get_userbyid(datdba) FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database()) AS database_owner,
  pg_catalog.current_setting('server_version_num')::pg_catalog.int4 AS server_version_num,
  pg_catalog.current_setting('session_replication_role') AS replication_role,
  pg_catalog.current_setting('openlup.qualified.runtime_login',true) AS runtime_setting,
  pg_catalog.current_setting('openlup.qualified.restore_login',true) AS restore_setting,
  pg_catalog.current_setting('openlup.qualified.role_mode',true) AS mode_setting,
  pg_catalog.to_regclass('public.platform_schema_migrations') IS NOT NULL AS ledger_exists,
  (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid OPERATOR(pg_catalog.=) pg_catalog.to_regclass('public.platform_schema_migrations')) AS ledger_owner,
  EXISTS (SELECT 1 FROM pg_catalog.pg_locks WHERE pid OPERATOR(pg_catalog.=) pg_catalog.pg_backend_pid()
    AND locktype OPERATOR(pg_catalog.=) 'advisory' AND granted AND objsubid OPERATOR(pg_catalog.=) 1
    AND classid OPERATOR(pg_catalog.=) ((pg_catalog.hashtextextended($3,0) OPERATOR(pg_catalog.>>) 32) OPERATOR(pg_catalog.&) 4294967295)::pg_catalog.oid
    AND objid OPERATOR(pg_catalog.=) (pg_catalog.hashtextextended($3,0) OPERATOR(pg_catalog.&) 4294967295)::pg_catalog.oid
    AND database OPERATOR(pg_catalog.=) (SELECT oid FROM pg_catalog.pg_database WHERE datname OPERATOR(pg_catalog.=) pg_catalog.current_database())) AS session_lock_held,
  EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl) AS default_privileges_exist,
  -- The exact admitted membership graph permits these SET targets even when
  -- INHERIT is false. Their capabilities must be denied before normalization.
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE
    (r.rolname OPERATOR(pg_catalog.=) $1 OR r.rolname OPERATOR(pg_catalog.=) ANY(ARRAY['anon','authenticated','service_role','platform_acquisition_runtime']::pg_catalog.name[])) AND
    (pg_catalog.has_database_privilege(r.oid,pg_catalog.current_database(),'CREATE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE pg_catalog.left(n.nspname,3) OPERATOR(pg_catalog.<>) 'pg_' AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema' AND pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
    OR pg_catalog.has_parameter_privilege(r.oid,'session_replication_role','SET,ALTER SYSTEM'))) AS runtime_unsafe,
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) 'openlup_catalog_publication' AND
    (pg_catalog.has_database_privilege(r.oid,pg_catalog.current_database(),'CREATE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
    OR pg_catalog.has_parameter_privilege(r.oid,'session_replication_role','SET,ALTER SYSTEM'))) AS publication_unsafe,
  EXISTS (SELECT 1 FROM pg_catalog.pg_shdepend d JOIN pg_catalog.pg_roles r ON d.refobjid OPERATOR(pg_catalog.=) r.oid
    WHERE d.refclassid OPERATOR(pg_catalog.=) 'pg_catalog.pg_authid'::pg_catalog.regclass AND d.deptype OPERATOR(pg_catalog.=) 'o'
      AND r.rolname OPERATOR(pg_catalog.=) 'openlup_catalog_publication') AS publication_owns,
  CASE WHEN $2::pg_catalog.text IS NULL THEN false ELSE COALESCE((SELECT pg_catalog.has_database_privilege(r.oid,pg_catalog.current_database(),'CREATE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE pg_catalog.left(n.nspname,3) OPERATOR(pg_catalog.<>) 'pg_' AND n.nspname OPERATOR(pg_catalog.<>) 'information_schema' AND pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
    OR pg_catalog.has_parameter_privilege(r.oid,'session_replication_role','SET,ALTER SYSTEM')
    FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) $2),true) END AS restore_unsafe,
  EXISTS (SELECT 1 FROM unsafe_replication_defaults
    WHERE setrole OPERATOR(pg_catalog.=) 0 OR setrole OPERATOR(pg_catalog.=) ANY(SELECT oid FROM pg_catalog.pg_roles
      WHERE rolname OPERATOR(pg_catalog.=) $1 OR rolname OPERATOR(pg_catalog.=) $2)) AS unsafe_replication_default,
  EXISTS (SELECT 1 FROM unsafe_replication_defaults WHERE setrole OPERATOR(pg_catalog.=)
    (SELECT oid FROM pg_catalog.pg_roles WHERE rolname OPERATOR(pg_catalog.=) 'openlup_catalog_publication')) AS publication_replication_default_unsafe`;

export type SessionFacts = {
  current_user: unknown; session_user: unknown; bootstrap_login: unknown; database_owner: unknown;
  server_version_num: unknown; replication_role: unknown; runtime_setting: unknown; restore_setting: unknown;
  mode_setting: unknown; ledger_exists: unknown; ledger_owner: unknown; session_lock_held: unknown;
  runtime_unsafe: unknown; restore_unsafe: unknown; unsafe_replication_default: unknown; default_privileges_exist: unknown;
  effective_search_path: unknown; publication_unsafe: unknown; publication_owns: unknown; publication_replication_default_unsafe: unknown;
};
