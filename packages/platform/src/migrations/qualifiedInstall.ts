import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { checkoutOwnerDefinitionPath, checkoutOwnerGrantDigest, checkoutOwnerGrantPath, checkoutOwnerLogin, checkoutOwnerRoutines } from "./catalog.js";
import { rdsAuthorityRoles, rdsControlRoles } from "./rdsControlRoles.js";
import {
  readQualifiedCatalogWithCheckoutAccess,
  selectedCatalogRowsPayloadForQualifiedInstall,
} from "./selectedCatalogProjection.js";

export interface QualifiedPostgresInstallation {
  generation: "qualified-v2";
  roleMode: "installer-managed" | "operator-provisioned";
  migrationLogin: string;
  bootstrapLogin: string;
  runtimeLogin: string;
  restoreLogin?: string;
}
type Applied = Readonly<{ file: string; sha256: string; position: number }>;
type CheckoutObservation = Awaited<ReturnType<typeof readQualifiedCatalogWithCheckoutAccess>>;
type CatalogRow = CheckoutObservation["catalog"][number];
type Attributes = Record<string, unknown>;
const BASELINE = "db/platform/migrations/q2_00000000000000_platform_baseline.sql";
const ACTOR = "db/platform/migrations/q2_20260810180001_self_host_actor_auth.sql";
const ACQUISITION = "db/platform/migrations/q2_20260816140000_acquisition_case_foundation.sql";
const IMPORT = "db/platform/migrations/q2_20261026140000_retained_client_subscription_import.sql";
const PUBLICATION_FORWARD = "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql";
const PUBLICATION_LOGIN = "openlup_catalog_publication";
const PUBLICATION_FIX = "Provision openlup_catalog_publication as LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS with no memberships or owned objects.";
const ACTOR_GROUPS = ["anon", "authenticated", "service_role"];
const ACQUISITION_GROUPS = ["platform_acquisition_owner", "platform_acquisition_runtime", "openlup_retained_import_owner"];
const GROUPS = [...ACTOR_GROUPS, ...ACQUISITION_GROUPS];
// PostgreSQL 16 predefined roles are a fixed host profile, not names supplied by the caller.
// https://www.postgresql.org/docs/16/predefined-roles.html
const PREDEFINED = ["pg_database_owner", "pg_read_all_data", "pg_write_all_data", "pg_read_all_settings", "pg_read_all_stats", "pg_stat_scan_tables", "pg_monitor", "pg_signal_backend", "pg_read_server_files", "pg_write_server_files", "pg_execute_server_program", "pg_checkpoint", "pg_use_reserved_connections", "pg_create_subscription"];
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u;
function fail(code: string, options?: ErrorOptions): never { throw new Error(`qualified PostgreSQL installation refused: ${code}`, options); }
function checkoutLoginUnready(reason: string, diagnostic?: string): never {
  return fail(`checkout_owner_login_unready: ${checkoutOwnerLogin}. ${reason}`,
    diagnostic === undefined ? undefined : { cause: new Error(diagnostic) });
}
function checkoutAclMismatch(subject: string): never {
  return fail(`checkout_owner_acl_mismatch: ${subject}. Restore the issued owner and ACL, then verify catalog readback.`);
}
function attributes(row: CatalogRow): Attributes {
  const value: unknown = JSON.parse(row.attributes);
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("malformed_catalog_attributes");
  return value as Attributes;
}
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`).join(",")}}`;
  return JSON.stringify(value);
}

export function assertQualifiedPostgresSelection(value: QualifiedPostgresInstallation): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("invalid_selection");
  const keys = Object.keys(value).sort();
  const expected = ["generation", "roleMode", "migrationLogin", "bootstrapLogin", "runtimeLogin", ...(value.restoreLogin === undefined ? [] : ["restoreLogin"])].sort();
  if (JSON.stringify(keys) !== JSON.stringify(expected) || value.generation !== "qualified-v2"
    || !["installer-managed", "operator-provisioned"].includes(value.roleMode)) fail("invalid_selection");
  const names = [value.migrationLogin, value.bootstrapLogin, value.runtimeLogin, ...(value.restoreLogin === undefined ? [] : [value.restoreLogin])];
  if (names.includes(checkoutOwnerLogin)) checkoutLoginUnready("Use a distinct installation principal.");
  if (names.some(name => typeof name !== "string" || !SAFE_NAME.test(name) || name.toUpperCase() === "PUBLIC" || name === PUBLICATION_LOGIN || GROUPS.includes(name) || PREDEFINED.includes(name))) fail("invalid_principal_name");
  if (value.runtimeLogin === value.migrationLogin || value.runtimeLogin === value.bootstrapLogin
    || value.restoreLogin !== undefined && [value.runtimeLogin, value.migrationLogin, value.bootstrapLogin].includes(value.restoreLogin)) fail("principal_alias_not_permitted");
}

/** Fixed, identifier-only startup transport. It grants no database capability. */
export function qualifiedPostgresStartupOptions(value: QualifiedPostgresInstallation): string {
  assertQualifiedPostgresSelection(value);
  return `-c openlup.qualified.runtime_login=${value.runtimeLogin} -c openlup.qualified.role_mode=${value.roleMode}${value.restoreLogin === undefined ? "" : ` -c openlup.qualified.restore_login=${value.restoreLogin}`}`;
}

const SESSION_FACTS_SQL = String.raw`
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

type SessionFacts = {
  current_user: unknown; session_user: unknown; bootstrap_login: unknown; database_owner: unknown;
  server_version_num: unknown; replication_role: unknown; runtime_setting: unknown; restore_setting: unknown;
  mode_setting: unknown; ledger_exists: unknown; ledger_owner: unknown; session_lock_held: unknown;
  runtime_unsafe: unknown; restore_unsafe: unknown; unsafe_replication_default: unknown; default_privileges_exist: unknown;
  effective_search_path: unknown; publication_unsafe: unknown; publication_owns: unknown; publication_replication_default_unsafe: unknown;
};
type CheckedCatalog = { checkout: ReturnType<typeof checkCheckoutOwner>; rows: readonly CatalogRow[]; protectedNames: ReadonlySet<string> };

function assertFlags(row: CatalogRow | undefined, expected: { login: boolean; inherit: boolean; superuser: boolean; elevated: boolean }): void {
  if (!row) return fail("required_role_missing");
  const a = attributes(row);
  if (a.login !== expected.login || a.inherit !== expected.inherit || a.superuser !== expected.superuser
    || ["createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== expected.elevated)
    || a.connectionLimit !== -1 || a.validUntil !== null) fail("role_flags_differ_from_qualified_profile");
}

const checkoutRoutines = new Set<string>(checkoutOwnerRoutines);
type CheckoutState = "absent" | "dormant" | "granted";
const checkoutRoutineIdentity = (row: CatalogRow, args: readonly string[]) => `${row.schema}.${row.name}(${args.join(",")})`;

// PostgreSQL 16 pg_get_functiondef output for the three issued definitions, in grant order.
const checkoutDefinitions = [
  "989d996f6a73f76d927713f22f6d72f844fd17c2d4ae4a8e6c4945e8cbdb5baf",
  "4a073da35fc20740ac14ac5ce6ba3d63b174cd363f2a069f97765ff2b5131fd1",
  "d25b8925293e57aba6e44d4ee18883c66334e5abf7dd9701751752304088a4f6",
];
const checkoutBodyDigest = (definition: string) => createHash("sha256").update(definition).digest("hex");
const checkoutPredecessorUnverified = () => fail("checkout_owner_predecessor_unverified. Restore the approved checkout definition and verify the installation.");

async function observeCheckoutCatalog(client: PoolClient, selection: QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation) {
  return readQualifiedCatalogWithCheckoutAccess(client, [
    selection.migrationLogin, selection.runtimeLogin, ...(selection.restoreLogin ? [selection.restoreLogin] : []),
  ]);
}

function checkCheckoutOwner(
  { catalog: rows, checkout: facts, checkoutPaths }: CheckoutObservation,
  applied: readonly Applied[],
  migrationLogin: string,
) {
  const grants = applied.filter(row => checkoutOwnerGrantPath.test(row.file));
  const definitions = applied.filter(row => checkoutOwnerDefinitionPath.test(row.file));
  const [grant] = grants, [definition] = definitions;
  if (definitions.length > 1) checkoutPredecessorUnverified();
  if (grant && (grants.length > 1 || !definition || definition.position <= 0 || definition.position >= grant.position
    || grant.sha256 !== checkoutOwnerGrantDigest(definition.file, definition.sha256))) checkoutAclMismatch(grant.file);
  // Later approved replacements are attested by the complete inventory pin.
  // Before and during the grant unit the immutable issued definitions are required.
  const requireIssuedBody = !grant || applied.at(-1)!.position === grant.position;

  const login = rows.find(row => row.kind === "role" && row.name === checkoutOwnerLogin);
  const found = new Set<string>(), ownerAcls = new Set<string>(), granted = new Set<string>();
  const omitted = new Set<CatalogRow>(login ? [login] : []);
  for (const row of rows) {
    if (row.kind === "role") continue;
    const a = attributes(row);
    if (row.kind === "role-membership" && [a.grantedRole, a.memberRole, a.grantorRole].includes(checkoutOwnerLogin)) {
      checkoutLoginUnready("Remove all membership and grantor edges for the checkout login.",
        `Membership of ${String(a.memberRole)} in ${String(a.grantedRole)} issued by ${String(a.grantorRole)}.`);
    }
    if (row.kind === "function") {
      const signature = checkoutRoutineIdentity(row, row.arguments);
      if (checkoutRoutines.has(signature)) {
        const expected = checkoutDefinitions[checkoutOwnerRoutines.findIndex(routine => routine === signature)];
        if (!definition || a.kind !== "f" || a.owner !== migrationLogin || a.securityDefiner !== true
          || !checkoutPaths.includes(signature) || row.definition === null
          || requireIssuedBody && checkoutBodyDigest(row.definition) !== expected) checkoutPredecessorUnverified();
        if (a.aclStored !== true) checkoutAclMismatch(signature);
        found.add(signature);
      }
    }
    if (row.kind === "acl-grant" && a.targetClass === "routine") {
      const signature = checkoutRoutineIdentity(row, row.arguments.slice(1, -5));
      if (checkoutRoutines.has(signature)) {
        if (a.grantor !== migrationLogin || a.aclOrigin !== "stored" || a.privilege !== "execute"
          || a.isGrantable !== false) checkoutAclMismatch(signature);
        if (a.grantee === migrationLogin && !ownerAcls.has(signature)) {
          ownerAcls.add(signature);
        } else if (login && grant && a.grantee === checkoutOwnerLogin && !granted.has(signature)) {
          granted.add(signature);
          omitted.add(row);
        } else checkoutAclMismatch(signature);
        continue;
      }
    }
    if ([a.owner, a.ownerRole, a.grantor, a.grantee].includes(checkoutOwnerLogin)
      || row.kind === "policy" && Array.isArray(a.roles) && a.roles.includes(checkoutOwnerLogin)) {
      const [kind, args] = row.kind === "acl-grant"
        ? [String(a.targetClass), row.arguments.slice(1, -5)] : [row.kind, row.arguments];
      const name = row.schema === null ? row.name : `${row.schema}.${row.name}`;
      checkoutLoginUnready("Remove additional catalog access for the checkout login.",
        `Additional catalog access on ${kind} ${name}${args.length ? `(${args.join(", ")})` : ""}.`);
    }
  }
  if (definition && found.size !== checkoutRoutines.size) checkoutPredecessorUnverified();
  if (found.size !== ownerAcls.size || granted.size !== 0 && granted.size !== checkoutRoutines.size) checkoutAclMismatch("checkout routines");
  if (login) {
    try { assertFlags(login, { login: true, inherit: false, superuser: false, elevated: false }); }
    catch { checkoutLoginUnready("Correct the login flags and verify the handoff."); }
    if (!facts || facts.owns_objects !== false) checkoutLoginUnready("Transfer every object owned by the login across the cluster.");
    if (facts.has_defaults !== false) checkoutLoginUnready("Reset role and per-database startup defaults for the login.");
    if (facts.can_connect !== true) checkoutLoginUnready("Restore effective CONNECT without grant option and public schema USAGE.");
    if (facts.has_ddl !== false) checkoutLoginUnready("Remove effective database TEMP or CREATE, schema CREATE, and other protected schema access.");
    if (facts.missing_supported_temp !== false) checkoutLoginUnready("Preserve effective TEMP for the installation roles that use it.");
    if (facts.has_data !== false || facts.has_parameter_access !== false) checkoutLoginUnready("Revoke effective data and privileged parameter access, including PUBLIC grants.");
  }
  if (facts?.routines.some(signature => !checkoutRoutines.has(signature))) {
    checkoutLoginUnready("Remove effective EXECUTE on other definer or explicitly granted routines.");
  }
  if ((facts?.routines.length ?? 0) !== granted.size || facts?.routines.some(signature => !granted.has(signature))) {
    checkoutAclMismatch("checkout routines");
  }
  const state: CheckoutState = granted.size > 0 ? "granted" : login ? "dormant" : "absent";
  return { state, omitted };
}

async function checkedCatalog(client: PoolClient, selection: QualifiedPostgresInstallation, applied: readonly Applied[], lockName: string): Promise<CheckedCatalog> {
  assertQualifiedPostgresSelection(selection);
  const facts = (await client.query<SessionFacts>(SESSION_FACTS_SQL, [selection.runtimeLogin, selection.restoreLogin ?? null, lockName])).rows[0];
  // The bound observation is safe before this check. Canonical visibility also
  // keeps reg* casts and PostgreSQL deparser output aligned with the fixed pins.
  if (!facts || !Array.isArray(facts.effective_search_path)
    || facts.effective_search_path.length !== 2 || facts.effective_search_path[0] !== "pg_catalog"
    || facts.effective_search_path[1] !== "public") fail("qualified_profile_requires_canonical_search_path");
  if (facts.publication_owns === true)
    fail("catalog_publication_login_invalid. Transfer or drop objects owned by openlup_catalog_publication in every database.");
  if (facts.publication_replication_default_unsafe === true)
    fail("catalog_publication_login_invalid. Use ALTER ROLE to reset session_replication_role for openlup_catalog_publication.");
  if (!facts || facts.current_user !== selection.migrationLogin || facts.session_user !== selection.migrationLogin
    || facts.bootstrap_login !== selection.bootstrapLogin || facts.database_owner !== selection.migrationLogin) fail("actual_login_or_database_owner_mismatch");
  if (typeof facts.server_version_num !== "number" || Math.trunc(facts.server_version_num / 10_000) !== 16) fail("requires_qualified_postgresql_16_profile");
  if (facts.session_lock_held !== true) fail("migration_session_lock_not_held");
  if (facts.default_privileges_exist !== false) fail("qualified_profile_requires_canonical_default_privileges");
  if (facts.runtime_setting !== selection.runtimeLogin || facts.mode_setting !== selection.roleMode
    || (facts.restore_setting ?? "") !== (selection.restoreLogin ?? "")) fail("startup_binding_transport_mismatch");
  if (facts.ledger_exists !== true && facts.ledger_exists !== false) fail("malformed_ledger_observation");
  if (facts.ledger_exists === true && (applied.length === 0 || facts.ledger_owner !== selection.migrationLogin)) fail("empty_or_differently_owned_ledger");
  if (applied.length > 0 && applied[0]!.file !== BASELINE) fail("wrong_generation_prefix");
  if (applied.some(({ file }) => file === IMPORT) && selection.restoreLogin === undefined) fail("retained_import_requires_restore_login");
  const observation = await observeCheckoutCatalog(client, selection);
  const { catalog: rows } = observation;
  const checkout = checkCheckoutOwner(observation, applied, selection.migrationLogin);
  if (facts.replication_role !== "origin" || facts.runtime_unsafe !== false || facts.restore_unsafe !== false || facts.unsafe_replication_default !== false) fail("runtime_ddl_or_replication_capability_unsafe");
  // Preserve the existing catalog parser's identity/ACL/role consistency checks.
  selectedCatalogRowsPayloadForQualifiedInstall(rows);
  const roles = new Map(rows.filter(row => row.kind === "role").map(row => [row.name, row]));
  assertFlags(roles.get(selection.bootstrapLogin), { login: true, inherit: true, superuser: true, elevated: true });
  if (selection.migrationLogin !== selection.bootstrapLogin) assertFlags(roles.get(selection.migrationLogin), { login: true, inherit: true, superuser: true, elevated: false });
  for (const name of [selection.runtimeLogin, ...(selection.restoreLogin === undefined ? [] : [selection.restoreLogin])]) assertFlags(roles.get(name), { login: true, inherit: false, superuser: false, elevated: false });
  const publication = roles.get(PUBLICATION_LOGIN);
  const publicationInstalled = applied.some(({ file }) => file === PUBLICATION_FORWARD);
  if (publicationInstalled && !publication) fail(`catalog_publication_login_missing. ${PUBLICATION_FIX}`);
  if (publication) {
    if (!publicationInstalled && selection.roleMode === "installer-managed")
      fail("catalog_publication_login_preexisting. Use operator-provisioned mode or remove the unused pre-existing publication role.");
    try { assertFlags(publication, { login: true, inherit: false, superuser: false, elevated: false }); }
    catch { fail(`catalog_publication_login_invalid. ${PUBLICATION_FIX}`); }
    if (facts.publication_unsafe !== false) fail("catalog_publication_login_invalid. Revoke publication login schema creation and replication privileges.");
  }
  const actorPresent = selection.roleMode === "operator-provisioned" || applied.some(({ file }) => file === ACTOR);
  const acquisitionPresent = selection.roleMode === "operator-provisioned" || applied.some(({ file }) => file === ACQUISITION);
  for (const name of GROUPS) {
    const present = ACTOR_GROUPS.includes(name) ? actorPresent : acquisitionPresent;
    if (present) assertFlags(roles.get(name), { login: false, inherit: false, superuser: false, elevated: false });
    else if (roles.has(name)) fail("installer_managed_role_preexists");
  }
  for (const name of PREDEFINED) {
    const role = roles.get(name);
    if (!role) fail("predefined_role_missing");
    const a = attributes(role);
    if (a.login !== false || a.superuser !== false || ["createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== false)) fail("predefined_role_elevated");
  }
  const protectedNames = new Set([...GROUPS, ...PREDEFINED, ...(publicationInstalled ? [PUBLICATION_LOGIN] : []),
    ...(checkout.state !== "absent" ? [checkoutOwnerLogin] : []), selection.migrationLogin, selection.bootstrapLogin, selection.runtimeLogin,
    ...(selection.restoreLogin === undefined ? [] : [selection.restoreLogin])]);
  for (const [name, role] of roles) if (!protectedNames.has(name)) {
    const a = attributes(role);
    if (name.startsWith("pg_")) fail("unsupported_predefined_role");
    if (["superuser", "createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== false)) fail("outside_role_has_host_authority");
  }
  const expectedEdges = ["pg_read_all_settings", "pg_read_all_stats", "pg_stat_scan_tables"].map(role => [role, "pg_monitor", selection.bootstrapLogin, false, true, true]);
  for (const name of actorPresent ? ACTOR_GROUPS : []) expectedEdges.push([name, selection.runtimeLogin, selection.bootstrapLogin, false, name === "service_role", true]);
  if (acquisitionPresent) expectedEdges.push(["platform_acquisition_runtime", selection.runtimeLogin, selection.bootstrapLogin, false, false, true]);
  const actualEdges: unknown[][] = [];
  for (const row of rows.filter(row => row.kind === "role-membership")) {
    const a = attributes(row);
    const edge = [a.grantedRole, a.memberRole, a.grantorRole, a.adminOption, a.inheritOption, a.setOption];
    if (a.grantedRole === PUBLICATION_LOGIN || a.memberRole === PUBLICATION_LOGIN)
      fail(`catalog_publication_login_invalid. ${PUBLICATION_FIX}`);
    if (protectedNames.has(String(a.grantedRole)) || protectedNames.has(String(a.memberRole))) actualEdges.push(edge);
    else if (protectedNames.has(String(a.grantorRole)) && a.grantorRole !== selection.bootstrapLogin && a.grantorRole !== selection.migrationLogin) fail("protected_grantor_has_outside_edge");
  }
  if (stable(actualEdges.map(stable).sort()) !== stable(expectedEdges.map(stable).sort())) fail("protected_membership_graph_differs");
  for (const row of rows) {
    if (row.kind === "role" || row.kind === "role-membership") continue;
    const a = attributes(row);
    if (row.kind === "default-privilege") fail("qualified_profile_requires_canonical_default_privileges");
    if (a.owner === PUBLICATION_LOGIN || a.ownerRole === PUBLICATION_LOGIN) fail(`catalog_publication_login_invalid. ${PUBLICATION_FIX}`);
    const principals = [a.owner, a.ownerRole, a.grantor, a.grantee,
      ...(row.kind === "policy" && Array.isArray(a.roles) ? a.roles : [])];
    if (principals.some(name => typeof name === "string" && name !== "PUBLIC" && !protectedNames.has(name))) fail("outside_principal_references_selected_catalog");
    if (typeof a.owner === "string" && ![selection.migrationLogin, selection.bootstrapLogin, "pg_database_owner", "platform_acquisition_owner", "openlup_retained_import_owner"].includes(a.owner)) fail("runtime_or_actor_owns_selected_object");
    if (a.owner === "openlup_retained_import_owner" && (!applied.some(({ file }) => file === IMPORT)
      || row.kind !== "function" || row.schema !== "public" || !["client_import_retained_row", "subscription_cycle_import_retained_row"].includes(row.name))) fail("unexpected_import_owner_object");
    if (row.kind === "schema" && !["public", "auth", "acquisition_private"].includes(row.name)) fail("unsupported_selected_schema");
  }
  if (facts.ledger_exists === false) {
    for (const row of rows) {
      const a = attributes(row);
      if (row.kind === "role" || row.kind === "role-membership"
        || row.kind === "extension" && row.name === "plpgsql"
        || row.kind === "schema" && row.name === "public"
        || row.kind === "acl-grant" && a.targetClass === "schema" && row.name === "public") continue;
      fail("fresh_generation_requires_empty_database");
    }
  }
  return { rows, protectedNames, checkout };
}

/** One read-only admission boundary called by the existing runner while its session lock is held. */
export async function assertQualifiedPostgresSession(client: PoolClient, applied: readonly Applied[], selection: QualifiedPostgresInstallation, lockName: string): Promise<void> {
  await checkedCatalog(client, selection, applied, lockName);
}

/** A distinct payload format; the issued selected-catalog-v2 payload remains untouched. */
export async function qualifiedPostgresCatalogPayload(client: PoolClient, selection: QualifiedPostgresInstallation, lockName: string): Promise<string> {
  const applied = (await client.query<{ file: string; sha256: string; position: number }>("SELECT catalog_path AS file,sha256,position FROM ONLY public.platform_schema_migrations ORDER BY position")).rows;
  const { rows, protectedNames, checkout } = await checkedCatalog(client, selection, applied, lockName);
  const sameRoot = selection.migrationLogin === selection.bootstrapLogin;
  const bindings = new Map<string, string>([
    [selection.migrationLogin, sameRoot ? "@q2:migrator-bootstrap" : "@q2:migrator"],
    [selection.bootstrapLogin, sameRoot ? "@q2:migrator-bootstrap" : "@q2:bootstrap"],
    [selection.runtimeLogin, "@q2:runtime"],
    ...(selection.restoreLogin === undefined ? [] : [[selection.restoreLogin, "@q2:restore"] as [string, string]]),
  ]);
  const principal = (value: unknown): unknown => typeof value === "string" ? bindings.get(value) ?? value : value;
  const normalized: CatalogRow[] = [];
  for (const row of rows) {
    if (checkout.omitted.has(row)) continue;
    const a = attributes(row);
    if (row.kind === "role" && !protectedNames.has(row.name)) continue;
    if (row.kind === "role-membership" && !protectedNames.has(String(a.grantedRole)) && !protectedNames.has(String(a.memberRole))) continue;
    let name = row.name;
    const args = [...row.arguments];
    if (typeof a.owner === "string") a.owner = principal(a.owner);
    if (row.kind === "role") name = String(principal(name));
    if (row.kind === "role-membership") {
      name = String(principal(name));
      args[0] = String(principal(args[0])); args[1] = String(principal(args[1]));
      a.grantedRole = principal(a.grantedRole); a.memberRole = principal(a.memberRole); a.grantorRole = principal(a.grantorRole);
    } else if (row.kind === "acl-grant") {
      args[args.length - 5] = String(principal(args[args.length - 5]));
      args[args.length - 4] = String(principal(args[args.length - 4]));
      a.grantor = principal(a.grantor); a.grantee = principal(a.grantee);
    } else if (row.kind === "default-privilege") {
      name = String(principal(name));
      args[1] = String(principal(args[1])); args[2] = String(principal(args[2]));
      a.ownerRole = principal(a.ownerRole); a.grantor = principal(a.grantor); a.grantee = principal(a.grantee);
    } else if (row.kind === "policy") {
      if (!Array.isArray(a.roles) || !a.roles.every(role => typeof role === "string")) fail("malformed_policy_principals");
      a.roles = a.roles.map(principal).sort();
    }
    normalized.push({ ...row, name, arguments: args, attributes: stable(a) });
  }
  const catalog: unknown = JSON.parse(selectedCatalogRowsPayloadForQualifiedInstall(normalized));
  return stable({ format: "qualified-catalog-v1", bindingShape: { migrationIsBootstrap: sameRoot, hasRestore: selection.restoreLogin !== undefined },
    criticalSession: { replicationRole: "origin", runtimeReplicationCapability: false, restoreReplicationCapability: false }, catalog });
}
export type QualifiedAdminPostgresInstallation = {
  generation: "qualified-admin";
  migrationLogin: string;
  bootstrapLogin: string;
  runtimeLogin: string;
  restoreLogin: string;
  /** Existing recipe target/layout carried into provider admission. */
  target?: "rds";
  layout?: "serial-cluster";
  /** Host-declared trusted provider role inventory; only this bootstrap may join it. */
  trustedControlPlane?: { roleNames: readonly string[] };
} & ({ roleMode: "installer-managed"; operatorLogin?: never }
  | { roleMode: "operator-provisioned"; operatorLogin: string });

export const ADMIN_FILES = {
  baseline: "db/platform/migrations/qa_00000000000000_platform_baseline.sql",
  actor: "db/platform/migrations/qb_20260810180001_self_host_actor_auth.sql",
  acquisition: "db/platform/migrations/qb_20260816140000_acquisition_case_foundation.sql",
  runtime: "db/platform/migrations/qb_20261026130000_runtime_capabilities.sql",
  retainedImport: "db/platform/migrations/qb_20261026140000_retained_client_subscription_import.sql",
  contexts: "db/platform/migrations/q2_20261028100000_runtime_capability_completion.sql",
} as const;
const actorGroups = ["anon", "authenticated", "service_role"] as const;
const acquisitionGroups = ["platform_acquisition_owner", "platform_acquisition_runtime", "openlup_retained_import_owner"] as const;
const groups = [...actorGroups, ...acquisitionGroups];
function refuse(code: string): never { throw new Error(`qualified-admin PostgreSQL refused: ${code}`); }
export function assertQualifiedAdminPostgresSelection(input: QualifiedAdminPostgresInstallation): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) refuse("invalid_selection");
  if (input.generation !== "qualified-admin" || !["installer-managed", "operator-provisioned"].includes(input.roleMode)) refuse("invalid_selection");
  const keys = ["generation", "roleMode", "migrationLogin", "bootstrapLogin", "runtimeLogin", "restoreLogin",
    ...(input.target === "rds" && input.layout === "serial-cluster" ? ["target", "layout"] : []),
    ...(input.roleMode === "operator-provisioned" ? ["operatorLogin"] : []),
    ...(input.trustedControlPlane === undefined ? [] : ["trustedControlPlane"])].sort();
  if (JSON.stringify(Object.keys(input).sort()) !== JSON.stringify(keys)) refuse("invalid_selection_keys");
  const names = [input.migrationLogin, input.bootstrapLogin, input.runtimeLogin, input.restoreLogin,
    ...(input.roleMode === "operator-provisioned" ? [input.operatorLogin] : [])];
  if (names.includes(checkoutOwnerLogin)) checkoutLoginUnready("Use a distinct installation principal.");
  if (names.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(name)
    || name.toUpperCase() === "PUBLIC" || name.startsWith("pg_") || groups.includes(name as typeof groups[number]))) refuse("invalid_principal_name");
  if (new Set(names).size !== names.length) refuse("principal_alias_not_permitted");
  if (input.trustedControlPlane !== undefined) {
    const plane = input.trustedControlPlane;
    if (Array.isArray(plane?.roleNames) && plane.roleNames.includes(checkoutOwnerLogin)) checkoutLoginUnready("Use distinct trusted control-plane principals.");
    if (!plane || typeof plane !== "object" || Array.isArray(plane)
      || JSON.stringify(Object.keys(plane)) !== JSON.stringify(["roleNames"])
      || !Array.isArray(plane.roleNames) || plane.roleNames.length === 0 || plane.roleNames.length > 64
      || plane.roleNames.some(name => typeof name !== "string" || !SAFE_NAME.test(name)
        || name.toUpperCase() === "PUBLIC" || name.startsWith("pg_") || groups.includes(name as typeof groups[number])
        || names.includes(name)) || new Set(plane.roleNames).size !== plane.roleNames.length) refuse("invalid_control_plane_declaration");
  }
}
function isRdsStockControlPlaneRole(selection: QualifiedAdminPostgresInstallation, name: string): boolean {
  return selection.target === "rds" && selection.layout === "serial-cluster"
    && rdsControlRoles.includes(name) && selection.trustedControlPlane?.roleNames.includes(name) === true;
}
function isRdsAuthorityRole(selection: QualifiedAdminPostgresInstallation, name: string): boolean {
  return selection.target === "rds" && selection.layout === "serial-cluster"
    && rdsAuthorityRoles.includes(name) && selection.trustedControlPlane?.roleNames.includes(name) === true;
}
/** Identifier-only transport; the selected generation never falls back to v2. */
export function qualifiedAdminPostgresStartupOptions(input: QualifiedAdminPostgresInstallation): string {
  assertQualifiedAdminPostgresSelection(input);
  return `-c openlup.qualified.runtime_login=${input.runtimeLogin} -c openlup.qualified.restore_login=${input.restoreLogin} -c openlup.qualified.role_mode=${input.roleMode}`
    + (input.roleMode === "operator-provisioned" ? ` -c openlup.qualified.operator_login=${input.operatorLogin}` : "");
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
  assertQualifiedAdminPostgresSelection(input);
  const present = new Set(applied.map(row => row.file));
  if (applied.length > 0 && applied[0]?.file !== ADMIN_FILES.baseline) refuse("wrong_generation_prefix");
  const actor = present.has(ADMIN_FILES.actor), acquisition = present.has(ADMIN_FILES.acquisition);
  const runtime = present.has(ADMIN_FILES.runtime), retained = present.has(ADMIN_FILES.retainedImport), contexts = present.has(ADMIN_FILES.contexts);
  if (acquisition && !actor || runtime && !acquisition || retained && !runtime || contexts && !retained) refuse("invalid_installation_phase");
  return {
    actorPresent: input.roleMode === "operator-provisioned" || actor,
    acquisitionPresent: input.roleMode === "operator-provisioned" || acquisition,
    acquisitionExecutionOpen: acquisition && !runtime,
    retainedImportPresent: retained,
    contextsPresent: contexts,
  };
}
export type AdminObservedMembership = Readonly<{
  grantedRole: string; memberRole: string; grantorRole: string;
  adminOption: boolean; inheritOption: boolean; setOption: boolean;
}>;
/** Fixed expected rows for equality checking. This does not synthesize GRANT SQL. */
export function expectedQualifiedAdminMemberships(input: QualifiedAdminPostgresInstallation, phase: AdminPrefixPhase,
  clusterRootLogin = input.bootstrapLogin): readonly AdminObservedMembership[] {
  assertQualifiedAdminPostgresSelection(input);
  const rows: AdminObservedMembership[] = ["pg_read_all_settings", "pg_read_all_stats", "pg_stat_scan_tables"].map(grantedRole => ({
    grantedRole, memberRole: "pg_monitor", grantorRole: clusterRootLogin,
    adminOption: false, inheritOption: true, setOption: true,
  }));
  for (const role of [...(phase.actorPresent ? actorGroups : []), ...(phase.acquisitionPresent ? acquisitionGroups : [])]) {
    if (input.roleMode === "installer-managed") rows.push({ grantedRole: role, memberRole: input.migrationLogin, grantorRole: clusterRootLogin,
      adminOption: true, inheritOption: false, setOption: false });
    else {
      rows.push({ grantedRole: role, memberRole: input.operatorLogin, grantorRole: clusterRootLogin,
        adminOption: true, inheritOption: false, setOption: false });
      rows.push({ grantedRole: role, memberRole: input.migrationLogin, grantorRole: input.operatorLogin,
        adminOption: true, inheritOption: false, setOption: false });
    }
    if ([...actorGroups, "platform_acquisition_runtime"].includes(role)) rows.push({
      grantedRole: role, memberRole: input.runtimeLogin,
      grantorRole: input.roleMode === "installer-managed" ? input.migrationLogin : input.operatorLogin,
      adminOption: false, inheritOption: role === "service_role", setOption: true,
    });
  }
  if (phase.acquisitionExecutionOpen) rows.push({ grantedRole: "platform_acquisition_owner", memberRole: input.migrationLogin,
    grantorRole: input.migrationLogin, adminOption: false, inheritOption: true, setOption: true });
  return rows;
}
// The new strict session/projector uses these rows only after actual role flags,
// owner, lock, defaults, DDL/replication and canonical visibility have been checked.
// The importer temporary edge is never a committed-prefix state: its unit is atomic.
type AdminCheckedCatalog = CheckedCatalog & { phase: AdminPrefixPhase; clusterRootLogin: string };
function assertAdminFlags(row: CatalogRow | undefined, createRole: boolean): void {
  if (!row) refuse("required_role_missing");
  const a = attributes(row);
  if (a.login !== true || a.inherit !== false || a.superuser !== false || a.createRole !== createRole
    || ["createDb", "replication", "bypassRls"].some(key => a[key] !== false)
    || a.connectionLimit !== -1 || a.validUntil !== null) refuse("admin_role_flags_differ");
}
function assertTrustedBootstrapFlags(row: CatalogRow | undefined): void {
  if (!row) refuse("required_role_missing");
  const a = attributes(row);
  if (a.login !== true || a.inherit !== true || a.superuser !== false
    || a.createRole !== true || a.createDb !== true || a.bypassRls !== false
    || typeof a.replication !== "boolean" || a.connectionLimit !== -1
    || a.validUntil !== null && a.validUntil !== "infinity") refuse("control_plane_bootstrap_flags_differ");
}
async function trustedExtensionMembers(client: PoolClient): Promise<ReadonlySet<string>> {
  // A trusted extension executes its script as the cluster root on stock PG16.
  // Limit that root's selected-catalog references to actual pg_trgm members;
  // the final pinned inventory still compares every definition and ACL.
  const rows = (await client.query<{ kind: string; schema: string; name: string; arguments: string[] }>(String.raw`
    SELECT 'function'::pg_catalog.text AS kind,n.nspname::pg_catalog.text AS schema,p.proname::pg_catalog.text AS name,
      ARRAY(SELECT pg_catalog.format_type(input_type,NULL) FROM pg_catalog.unnest(p.proargtypes::pg_catalog.oid[])
        WITH ORDINALITY AS input_arguments(input_type,ordinal) ORDER BY ordinal) AS arguments
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_proc p ON d.classid='pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid=p.oid
      JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
    WHERE d.refclassid='pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype='e' AND e.extname='pg_trgm'
    UNION ALL
    SELECT 'type',n.nspname::pg_catalog.text,t.typname::pg_catalog.text,ARRAY[]::pg_catalog.text[]
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_type t ON d.classid='pg_catalog.pg_type'::pg_catalog.regclass AND d.objid=t.oid
      JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
    WHERE d.refclassid='pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype='e' AND e.extname='pg_trgm'
    UNION ALL
    SELECT 'type',n.nspname::pg_catalog.text,a.typname::pg_catalog.text,ARRAY[]::pg_catalog.text[]
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_type t ON d.classid='pg_catalog.pg_type'::pg_catalog.regclass AND d.objid=t.oid
      JOIN pg_catalog.pg_type a ON a.oid=t.typarray
      JOIN pg_catalog.pg_namespace n ON n.oid=a.typnamespace JOIN pg_catalog.pg_extension e ON e.oid=d.refobjid
    WHERE d.refclassid='pg_catalog.pg_extension'::pg_catalog.regclass AND d.deptype='e' AND e.extname='pg_trgm'`)).rows;
  return new Set(rows.map(row => stable([row.kind,row.schema,row.name,row.arguments])));
}
async function checkedQualifiedAdminCatalog(client: PoolClient, selection: QualifiedAdminPostgresInstallation, applied: readonly Applied[], lockName: string): Promise<AdminCheckedCatalog> {
  assertQualifiedAdminPostgresSelection(selection);
  const phase = qualifiedAdminPrefixPhase(applied, selection);
  const facts = (await client.query<SessionFacts>(SESSION_FACTS_SQL, [selection.runtimeLogin, selection.restoreLogin, lockName])).rows[0];
  if (!facts || !Array.isArray(facts.effective_search_path) || facts.effective_search_path.length !== 2
    || facts.effective_search_path[0] !== "pg_catalog" || facts.effective_search_path[1] !== "public") refuse("canonical_search_path_required");
  if (facts.current_user !== selection.migrationLogin || facts.session_user !== selection.migrationLogin
    || facts.database_owner !== selection.migrationLogin
    || selection.trustedControlPlane === undefined && facts.bootstrap_login !== selection.bootstrapLogin) refuse("actual_login_or_owner_mismatch");
  if (typeof facts.server_version_num !== "number" || Math.trunc(facts.server_version_num / 10_000) !== 16) refuse("postgresql_16_required");
  if (facts.session_lock_held !== true) refuse("migration_session_lock_not_held");
  if (facts.default_privileges_exist !== false) refuse("canonical_default_privileges_required");
  if (facts.runtime_setting !== selection.runtimeLogin || facts.restore_setting !== selection.restoreLogin
    || facts.mode_setting !== selection.roleMode) refuse("startup_binding_mismatch");
  const operator = selection.roleMode === "operator-provisioned" ? selection.operatorLogin : "";
  const extra = (await client.query<{ operator_setting: string | null; acquisition_public_create: boolean; import_unsafe: boolean }>(String.raw`
    SELECT pg_catalog.current_setting('openlup.qualified.operator_login',true) AS operator_setting,
      COALESCE((SELECT pg_catalog.has_schema_privilege(r.oid,'public','CREATE') FROM pg_catalog.pg_roles r
        WHERE r.rolname OPERATOR(pg_catalog.=) 'platform_acquisition_owner'),false) AS acquisition_public_create,
      COALESCE((SELECT pg_catalog.has_database_privilege(r.oid,pg_catalog.current_database(),'CREATE')
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
        OR pg_catalog.has_parameter_privilege(r.oid,'session_replication_role','SET,ALTER SYSTEM')
        FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) 'openlup_retained_import_owner'),false) AS import_unsafe`)).rows[0];
  if (!extra || (extra.operator_setting ?? "") !== operator || extra.acquisition_public_create !== phase.acquisitionExecutionOpen
    || extra.import_unsafe !== false) refuse("owner_window_or_operator_transport_invalid");
  if (facts.ledger_exists !== true && facts.ledger_exists !== false) refuse("malformed_ledger_observation");
  if (facts.ledger_exists === true && (applied.length === 0 || facts.ledger_owner !== selection.migrationLogin)) refuse("empty_or_differently_owned_ledger");
  const observation = await observeCheckoutCatalog(client, selection);
  const { catalog: rows } = observation;
  const checkout = checkCheckoutOwner(observation, applied, selection.migrationLogin);
  if (facts.replication_role !== "origin" || facts.runtime_unsafe !== false || facts.restore_unsafe !== false
    || facts.unsafe_replication_default !== false) refuse("runtime_persistent_ddl_or_replication_unsafe");
  selectedCatalogRowsPayloadForQualifiedInstall(rows);
  const roles = new Map(rows.filter(row => row.kind === "role").map(row => [row.name,row]));
  if (selection.trustedControlPlane === undefined) assertFlags(roles.get(selection.bootstrapLogin), {login:true,inherit:true,superuser:true,elevated:true});
  else assertTrustedBootstrapFlags(roles.get(selection.bootstrapLogin));
  assertAdminFlags(roles.get(selection.migrationLogin),selection.roleMode === "installer-managed");
  if (selection.roleMode === "operator-provisioned") assertAdminFlags(roles.get(selection.operatorLogin),true);
  for (const name of [selection.runtimeLogin,selection.restoreLogin]) assertFlags(roles.get(name), {login:true,inherit:false,superuser:false,elevated:false});
  for (const name of GROUPS) {
    const present = ACTOR_GROUPS.includes(name) ? phase.actorPresent : phase.acquisitionPresent;
    if (present) assertFlags(roles.get(name), {login:false,inherit:false,superuser:false,elevated:false});
    else if (roles.has(name)) refuse("installer_managed_role_preexists");
  }
  for (const name of PREDEFINED) {
    const row = roles.get(name); if (!row) refuse("predefined_role_missing");
    const a = attributes(row);
    if (a.login !== false || a.superuser !== false || ["createRole","createDb","replication","bypassRls"].some(key => a[key] !== false)) refuse("predefined_role_elevated");
  }
  const protectedNames = new Set([...GROUPS,...PREDEFINED,selection.migrationLogin,selection.bootstrapLogin,selection.runtimeLogin,selection.restoreLogin,
    ...(operator ? [operator] : []), ...(checkout.state !== "absent" ? [checkoutOwnerLogin] : [])]);
  const controlPlaneNames = new Set(selection.trustedControlPlane?.roleNames ?? []);
  if (selection.trustedControlPlane && facts.bootstrap_login !== selection.bootstrapLogin
    && !controlPlaneNames.has(String(facts.bootstrap_login))) refuse("control_plane_root_undeclared");
  for (const name of controlPlaneNames) if (!roles.has(name)) refuse("control_plane_role_missing");
  const elevatedControlPlaneNames = new Set([...controlPlaneNames].filter(name => {
    const a = attributes(roles.get(name)!);
    return ["superuser", "createRole", "createDb", "replication", "bypassRls"].some(key => a[key] === true);
  }));
  for (const [name,row] of roles) if (!protectedNames.has(name)) {
    if (controlPlaneNames.has(name)) continue;
    const a = attributes(row);
    if (name.startsWith("pg_") || ["superuser","createRole","createDb","replication","bypassRls"].some(key => a[key] !== false)) refuse("outside_role_has_host_authority");
  }
  const expected = expectedQualifiedAdminMemberships(selection,phase,
    selection.trustedControlPlane ? String(facts.bootstrap_login) : selection.bootstrapLogin);
  const actual: AdminObservedMembership[] = [];
  let trustedBootstrapMemberships = 0;
  for (const row of rows.filter(row => row.kind === "role-membership")) {
    const a = attributes(row);
    if (controlPlaneNames.has(String(a.grantedRole)) && a.memberRole === selection.bootstrapLogin) {
      if (a.grantorRole !== selection.bootstrapLogin && !controlPlaneNames.has(String(a.grantorRole))) refuse("control_plane_grantor_undeclared");
      if (elevatedControlPlaneNames.has(String(a.grantedRole)) || isRdsAuthorityRole(selection,String(a.grantedRole))) trustedBootstrapMemberships++;
      continue;
    }
    if (isRdsStockControlPlaneRole(selection,String(a.memberRole)) && isRdsStockControlPlaneRole(selection,String(a.grantorRole))
      && PREDEFINED.includes(String(a.grantedRole))) continue;
    if (protectedNames.has(String(a.grantedRole)) || protectedNames.has(String(a.memberRole))) actual.push({
      grantedRole:String(a.grantedRole),memberRole:String(a.memberRole),grantorRole:String(a.grantorRole),
      adminOption:a.adminOption as boolean,inheritOption:a.inheritOption as boolean,setOption:a.setOption as boolean,
    });
    else if (protectedNames.has(String(a.grantorRole)) && a.grantorRole !== selection.bootstrapLogin
      && a.grantorRole !== selection.migrationLogin && a.grantorRole !== operator) refuse("protected_grantor_has_outside_edge");
  }
  if (selection.trustedControlPlane && trustedBootstrapMemberships === 0) refuse("control_plane_membership_missing");
  if (stable(actual.map(stable).sort()) !== stable(expected.map(stable).sort())) refuse("protected_membership_graph_differs");
  const extensionMembers = selection.trustedControlPlane ? await trustedExtensionMembers(client) : new Set<string>();
  for (const row of rows) {
    if (row.kind === "role" || row.kind === "role-membership") continue;
    const a = attributes(row);
    if (row.kind === "default-privilege") refuse("canonical_default_privileges_required");
    const principals = [a.owner,a.ownerRole,a.grantor,a.grantee,...(row.kind === "policy" && Array.isArray(a.roles) ? a.roles : [])];
    const trustedBuiltinOwner = row.kind === "extension" && row.name === "plpgsql"
      && controlPlaneNames.has(String(a.owner)) && a.owner === facts.bootstrap_login;
    const identity = row.kind === "acl-grant" ? a.targetIdentity as Record<string, unknown> : row;
    const extensionMember = identity && typeof identity === "object"
      && extensionMembers.has(stable([identity.kind,identity.schema,identity.name,identity.arguments]));
    const trustedExtensionReference = extensionMember && row.schema === "public"
      && (row.kind === "function" || row.kind === "type" ? a.owner === facts.bootstrap_login
        : row.kind === "acl-grant" && a.grantor === facts.bootstrap_login && a.grantee !== facts.bootstrap_login);
    if (principals.some(name => typeof name === "string" && name !== "PUBLIC" && !protectedNames.has(name)
      && !(trustedBuiltinOwner && name === a.owner)
      && !(trustedExtensionReference && name === (row.kind === "acl-grant" ? a.grantor : a.owner)))) refuse("outside_principal_references_selected_catalog");
    if (typeof a.owner === "string" && ![selection.migrationLogin,selection.bootstrapLogin,"pg_database_owner","platform_acquisition_owner","openlup_retained_import_owner"].includes(a.owner)
      && !trustedBuiltinOwner && !trustedExtensionReference) refuse("runtime_operator_or_actor_owns_selected_object");
    if (a.owner === "openlup_retained_import_owner" && (!phase.retainedImportPresent || row.kind !== "function" || row.schema !== "public"
      || !["client_import_retained_row","subscription_cycle_import_retained_row"].includes(row.name))) refuse("unexpected_import_owner_object");
    if (row.kind === "schema" && !["public","auth","acquisition_private"].includes(row.name)) refuse("unsupported_selected_schema");
  }
  if (facts.ledger_exists === false) for (const row of rows) {
    const a = attributes(row);
    if (row.kind === "role" || row.kind === "role-membership" || row.kind === "extension" && row.name === "plpgsql"
      || row.kind === "schema" && row.name === "public"
      || row.kind === "acl-grant" && a.targetClass === "schema" && row.name === "public") continue;
    refuse("fresh_generation_requires_empty_database");
  }
  return {rows,protectedNames,checkout,phase,clusterRootLogin:String(facts.bootstrap_login)};
}
export async function assertQualifiedAdminPostgresSession(client: PoolClient, applied: readonly Applied[], selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<void> {
  await checkedQualifiedAdminCatalog(client,selection,applied,lockName);
}
/** Distinct payload; checks above precede all principal field normalization. */
export async function qualifiedAdminPostgresCatalogPayload(client: PoolClient, selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<string> {
  const applied = (await client.query<{file:string;sha256:string;position:number}>("SELECT catalog_path AS file,sha256,position FROM ONLY public.platform_schema_migrations ORDER BY position")).rows;
  const {rows,protectedNames,checkout,clusterRootLogin} = await checkedQualifiedAdminCatalog(client,selection,applied,lockName);
  const bindings = new Map<string,string>([
    [selection.migrationLogin,"@qa:migrator"],[selection.bootstrapLogin,"@qa:bootstrap"],
    [selection.runtimeLogin,"@qa:runtime"],[selection.restoreLogin,"@qa:restore"],
    ...(selection.roleMode === "operator-provisioned" ? [[selection.operatorLogin,"@qa:operator"] as [string,string]] : []),
    ...(selection.trustedControlPlane && clusterRootLogin !== selection.bootstrapLogin
      ? [[clusterRootLogin,"@qa:bootstrap"] as [string,string]] : []),
  ]);
  const principal = (value: unknown): unknown => typeof value === "string" ? bindings.get(value) ?? value : value;
  const normalized: CatalogRow[] = [];
  for (const row of rows) {
    if (checkout.omitted.has(row)) continue;
    const a = attributes(row);
    if (row.kind === "role" && !protectedNames.has(row.name)) continue;
    if (row.kind === "role-membership" && selection.trustedControlPlane?.roleNames.includes(String(a.grantedRole))
      && a.memberRole === selection.bootstrapLogin) continue;
    if (row.kind === "role-membership" && isRdsStockControlPlaneRole(selection,String(a.memberRole))
      && isRdsStockControlPlaneRole(selection,String(a.grantorRole)) && PREDEFINED.includes(String(a.grantedRole))) continue;
    if (row.kind === "role-membership" && !protectedNames.has(String(a.grantedRole)) && !protectedNames.has(String(a.memberRole))) continue;
    let name = row.name; const args = [...row.arguments];
    if (typeof a.owner === "string") a.owner = principal(a.owner);
    if (row.kind === "role") name = String(principal(name));
    if (row.kind === "role" && row.name === selection.bootstrapLogin && selection.trustedControlPlane) {
      // The trusted external control plane occupies the canonical bootstrap
      // slot; its actual flags were checked above before this comparison.
      Object.assign(a, {superuser:true,createRole:true,createDb:true,replication:true,bypassRls:true,validUntil:null});
    }
    if (row.kind === "role-membership") {
      name=String(principal(name)); args[0]=String(principal(args[0])); args[1]=String(principal(args[1]));
      a.grantedRole=principal(a.grantedRole); a.memberRole=principal(a.memberRole); a.grantorRole=principal(a.grantorRole);
    } else if (row.kind === "acl-grant") {
      args[args.length-5]=String(principal(args[args.length-5])); args[args.length-4]=String(principal(args[args.length-4]));
      a.grantor=principal(a.grantor); a.grantee=principal(a.grantee);
    } else if (row.kind === "default-privilege") {
      name=String(principal(name)); args[1]=String(principal(args[1])); args[2]=String(principal(args[2]));
      a.ownerRole=principal(a.ownerRole); a.grantor=principal(a.grantor); a.grantee=principal(a.grantee);
    } else if (row.kind === "policy") {
      if (!Array.isArray(a.roles) || !a.roles.every(role => typeof role === "string")) refuse("malformed_policy_principals");
      a.roles=a.roles.map(principal).sort();
    }
    normalized.push({...row,name,arguments:args,attributes:stable(a)});
  }
  return stable({format:"qualified-admin-catalog-v1",bindingShape:{roleMode:selection.roleMode,hasRestore:true},
    criticalSession:{replicationRole:"origin",runtimeReplicationCapability:false,restoreReplicationCapability:false},
    catalog:JSON.parse(selectedCatalogRowsPayloadForQualifiedInstall(normalized)) as unknown});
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

/** Recheck authority whose catalogues are outside the cutover's relation locks. */
export async function assertGovernedOriginCutoverAuthority(
  client: PoolClient, installation: { generation: "legacy" } | QualifiedPostgresInstallation | QualifiedAdminPostgresInstallation,
): Promise<void> {
  const trusted = installation.generation === "legacy" ? [] : [installation.bootstrapLogin,
    ...(installation.generation === "qualified-admin" ? installation.trustedControlPlane?.roleNames ?? [] : [])];
  // The installed relation grants belong to service_role and its selected runtime login.
  const runtimeWriters = installation.generation === "legacy" ? ["service_role"] : ["service_role", installation.runtimeLogin];
  await client.query("SET LOCAL search_path = pg_catalog, pg_temp");
  const { rows: [authority] } = await client.query<{
    unsafe: boolean;
    subscription: { name: string; relation: string } | null;
  }>(`
    WITH database_scope AS (
      SELECT oid, datdba FROM pg_database WHERE datname = current_database()
    ), untrusted AS (
      SELECT r.* FROM pg_roles r
      -- PostgreSQL grants this built-in role implicitly to the database owner,
      -- whose identity is checked by the selected profile or below.
      WHERE r.oid <> 10 AND r.rolname NOT IN (current_user, 'pg_database_owner')
        AND r.rolname <> ALL($1::name[])
    ), guarded AS (
      SELECT unnest(ARRAY['public.commerce_orders'::regclass, 'public.commerce_order_items'::regclass,
        'public.commerce_order_adjustments'::regclass, 'public.commerce_promotion_claims'::regclass,
        'public.outbox_events'::regclass, 'public.commerce_order_draft_receipts'::regclass]) AS relation
    ), writers AS (
      SELECT r.oid FROM pg_roles r WHERE EXISTS (SELECT 1 FROM guarded g WHERE
        has_table_privilege(r.oid, g.relation, 'INSERT,UPDATE,DELETE')
        OR has_any_column_privilege(r.oid, g.relation, 'INSERT,UPDATE'))
    )
    SELECT EXISTS (SELECT 1 FROM untrusted r CROSS JOIN database_scope d WHERE
        r.rolsuper OR r.rolreplication
        OR ($2 AND (r.rolcreaterole OR r.oid = d.datdba))
        OR pg_has_role(r.oid, current_user, 'MEMBER')
        OR ($2 AND pg_has_role(r.oid, 10::oid, 'MEMBER'))
        OR EXISTS (SELECT 1 FROM pg_roles control WHERE control.rolname = ANY($1::name[])
          AND (pg_has_role(r.oid, control.oid, 'SET,USAGE')
            OR pg_has_role(r.oid, control.oid, 'MEMBER WITH ADMIN OPTION')))
        OR (r.oid >= 16384 AND EXISTS (SELECT 1 FROM pg_roles elevated
          WHERE elevated.rolname IN ('pg_read_server_files', 'pg_write_server_files',
            'pg_execute_server_program', 'pg_create_subscription')
          AND pg_has_role(r.oid, elevated.oid, 'MEMBER')))
        OR has_parameter_privilege(r.oid, 'session_replication_role', 'SET,ALTER SYSTEM')
        OR has_database_privilege(r.oid, d.oid, 'CREATE')
        OR ($2 AND EXISTS (SELECT 1 FROM pg_roles owned
          WHERE owned.rolname IN ('platform_acquisition_owner', 'openlup_retained_import_owner')
            AND owned.oid <> r.oid AND pg_has_role(r.oid, owned.oid, 'MEMBER')))
        OR EXISTS (SELECT 1 FROM pg_namespace n WHERE (n.nspname IN ('public','auth')
          OR n.nspname = 'acquisition_private' AND r.rolname <> 'platform_acquisition_owner')
          AND has_schema_privilege(r.oid, n.oid, 'CREATE'))
        OR EXISTS (SELECT 1 FROM guarded g WHERE has_table_privilege(r.oid, g.relation,
          'TRIGGER,TRUNCATE,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION,DELETE WITH GRANT OPTION')
          OR has_any_column_privilege(r.oid, g.relation, 'INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION'))
        OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.oid >= 16384 AND n.nspname NOT IN ('public','auth','acquisition_private') AND p.prosecdef
            AND has_schema_privilege(r.oid,n.oid,'USAGE') AND has_function_privilege(r.oid,p.oid,'EXECUTE')))
      OR EXISTS (SELECT 1 FROM untrusted r JOIN writers w ON r.oid = w.oid OR pg_has_role(r.oid, w.oid, 'SET')
        -- The predefined role's DML is intrinsic. Check principals that can use it.
        WHERE r.rolname <> 'pg_write_all_data' AND r.rolname <> ALL($3::name[]))
      OR EXISTS (SELECT 1 FROM pg_db_role_setting s CROSS JOIN database_scope d
        CROSS JOIN LATERAL unnest(s.setconfig) v
        WHERE s.setdatabase IN (0, d.oid) AND v LIKE 'session_replication_role=%'
          AND v <> 'session_replication_role=origin')
      OR EXISTS (SELECT 1 FROM pg_settings WHERE name = 'session_replication_role' AND reset_val <> 'origin')
      OR ($2 AND EXISTS (SELECT 1 FROM pg_default_acl d CROSS JOIN LATERAL aclexplode(d.defaclacl) a
        WHERE d.defaclrole = current_user::regrole AND d.defaclobjtype IN ('r','f') AND a.grantee <> d.defaclrole
          AND (d.defaclobjtype = 'r' OR d.defaclnamespace <> 0 OR a.grantee <> 0))) AS unsafe,
      (SELECT json_build_object('name', s.subname, 'relation', g.relation::text)
        FROM pg_subscription s JOIN pg_subscription_rel sr ON sr.srsubid = s.oid
        JOIN guarded g ON g.relation = sr.srrelid JOIN database_scope d ON d.oid = s.subdbid
        WHERE s.subenabled ORDER BY s.oid, sr.srrelid LIMIT 1) AS subscription
  `, [trusted, installation.generation === "legacy", runtimeWriters]);
  if (authority?.unsafe !== false) {
    throw new Error("catalog_origin_cutover_authority_unverified. Restore the approved role bindings, grants and replication defaults before retrying.");
  }
  if (authority.subscription) {
    const { name, relation } = authority.subscription;
    throw new Error(`catalog_origin_cutover_subscription_enabled. Logical subscription ${JSON.stringify(name)} is enabled for ${relation}. Have the host administrator disable this subscription, or remove the guarded relations from its publications and refresh the subscription, before retrying.`);
  }
}
