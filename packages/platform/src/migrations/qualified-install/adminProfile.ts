import type { PoolClient } from "pg";
import { checkoutOwnerLogin } from "../catalog.js";
import { rdsAuthorityRoles, rdsControlRoles } from "../rdsControlRoles.js";
import { renderControlRoles } from "../renderControlRoles.js";
import { selectedCatalogRowsPayloadForQualifiedInstall } from "../selectedCatalogProjection.js";
import { checkCheckoutOwner, observeCheckoutCatalog, type CheckedCatalog } from "./checkoutOwner.js";
import {
  ACTOR_GROUPS,
  GROUPS,
  PREDEFINED,
  SAFE_NAME,
  SESSION_FACTS_SQL,
  assertFlags,
  attributes,
  checkoutLoginUnready,
  stable,
  type Applied,
  type CatalogRow,
  type QualifiedAdminPostgresInstallation,
  type SessionFacts,
} from "./shared.js";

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

function refuse(code: string): never {
  throw new Error(`qualified-admin PostgreSQL refused: ${code}`);
}

export function assertQualifiedAdminPostgresSelection(input: QualifiedAdminPostgresInstallation): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) refuse("invalid_selection");
  if (input.generation !== "qualified-admin" || !["installer-managed", "operator-provisioned"].includes(input.roleMode)) refuse("invalid_selection");
  const hasProviderTargetLayout = input.target === "rds" && input.layout === "serial-cluster"
    || isRenderManagedProfile(input);
  const keys = ["generation", "roleMode", "migrationLogin", "bootstrapLogin", "runtimeLogin", "restoreLogin",
    ...(hasProviderTargetLayout ? ["target", "layout"] : []),
    ...(input.roleMode === "operator-provisioned" ? ["operatorLogin"] : []),
    ...(input.trustedControlPlane === undefined ? [] : ["trustedControlPlane"])].sort();
  if (JSON.stringify(Object.keys(input).sort()) !== JSON.stringify(keys)) refuse("invalid_selection_keys");
  const names = [input.migrationLogin, input.bootstrapLogin, input.runtimeLogin, input.restoreLogin,
    ...(input.roleMode === "operator-provisioned" ? [input.operatorLogin] : [])];
  if (names.includes(checkoutOwnerLogin)) checkoutLoginUnready("Use a distinct installation principal.");
  if (names.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u.test(name)
    || name.toUpperCase() === "PUBLIC" || name.startsWith("pg_") || groups.includes(name as typeof groups[number]))) refuse("invalid_principal_name");
  if (new Set(names).size !== names.length) refuse("principal_alias_not_permitted");
  if (isRenderManagedProfile(input) && input.trustedControlPlane === undefined) refuse("invalid_control_plane_declaration");
  if (input.trustedControlPlane !== undefined) {
    const plane = input.trustedControlPlane;
    if (Array.isArray(plane?.roleNames) && plane.roleNames.includes(checkoutOwnerLogin)) checkoutLoginUnready("Use distinct trusted control-plane principals.");
    if (!plane || typeof plane !== "object" || Array.isArray(plane)
      || JSON.stringify(Object.keys(plane)) !== JSON.stringify(["roleNames"])
      || !Array.isArray(plane.roleNames) || plane.roleNames.length === 0 || plane.roleNames.length > 64
      || plane.roleNames.some(name => typeof name !== "string" || !SAFE_NAME.test(name)
        || name.toUpperCase() === "PUBLIC" || name.startsWith("pg_") || groups.includes(name as typeof groups[number])
        || names.includes(name)) || new Set(plane.roleNames).size !== plane.roleNames.length
      || isRenderManagedProfile(input)
        && (!plane.roleNames.includes("postgres") || plane.roleNames.some(name => !renderControlRoles.includes(name)))) refuse("invalid_control_plane_declaration");
  }
}

function isRenderManagedProfile(selection: QualifiedAdminPostgresInstallation): boolean {
  return selection.target === "render" && selection.layout === "managed-pg16";
}

function isRenderStockMonitorMembership(selection: QualifiedAdminPostgresInstallation, clusterRootLogin: string, a: Record<string, unknown>): boolean {
  return isRenderManagedProfile(selection)
    && selection.trustedControlPlane?.roleNames.includes("datadog") === true
    && a.memberRole === "datadog"
    && a.grantorRole === clusterRootLogin
    && a.grantedRole === "pg_monitor"
    && a.adminOption === false
    && a.inheritOption === true
    && a.setOption === true;
}

function isRenderCreatorAdminMembership(selection: QualifiedAdminPostgresInstallation, clusterRootLogin: string, a: Record<string, unknown>): boolean {
  if (!isRenderManagedProfile(selection)) return false;
  const managedLogins = selection.roleMode === "operator-provisioned"
    ? [selection.migrationLogin, selection.runtimeLogin, selection.operatorLogin]
    : [selection.migrationLogin, selection.runtimeLogin];
  return a.memberRole === selection.bootstrapLogin
    && a.grantorRole === clusterRootLogin
    && a.adminOption === true
    && a.inheritOption === false
    && a.setOption === false
    && managedLogins.includes(String(a.grantedRole));
}

const renderDefaultPrivilegeClasses = new Set(["relation", "sequence", "routine", "type"]);

function isRenderStockDefaultPrivilege(selection: QualifiedAdminPostgresInstallation, clusterRootLogin: string, a: Record<string, unknown>): boolean {
  if (!isRenderManagedProfile(selection)) return false;
  if (a.ownerRole !== clusterRootLogin || a.grantor !== clusterRootLogin || a.isGrantable !== false) return false;
  if (a.schema !== null && a.schema !== "public") return false;
  const objectClass = String(a.objectClass);
  if (!renderDefaultPrivilegeClasses.has(objectClass)) return false;
  if (a.grantee === selection.bootstrapLogin || a.grantee === clusterRootLogin) return true;
  return a.grantee === "PUBLIC"
    && (objectClass === "routine" && a.privilege === "execute"
      || objectClass === "type" && a.privilege === "usage");
}

function renderDefaultAclExtensionMembers(
  rows: readonly CatalogRow[],
  selection: QualifiedAdminPostgresInstallation,
  clusterRootLogin: string,
  extensionMembers: ReadonlySet<string>,
): ReadonlySet<string> {
  if (!isRenderManagedProfile(selection) || extensionMembers.size === 0) return new Set();
  const candidates = new Map<string, "function" | "type">();
  const acls = new Map<string, string[]>();
  for (const row of rows) {
    const a = attributes(row);
    if ((row.kind === "function" || row.kind === "type") && row.schema === "public"
      && a.owner === clusterRootLogin && a.aclStored === true) {
      const key = stable([row.kind, row.schema, row.name, row.arguments]);
      if (extensionMembers.has(key)) candidates.set(key, row.kind);
    } else if (row.kind === "acl-grant") {
      const target = a.targetIdentity as Record<string, unknown> | undefined;
      if (!target || typeof target !== "object") continue;
      const key = stable([target.kind, target.schema, target.name, target.arguments]);
      if (!extensionMembers.has(key)) continue;
      const list = acls.get(key) ?? [];
      list.push(stable([a.targetClass, a.grantor, a.grantee, a.privilege, a.isGrantable, a.aclOrigin]));
      acls.set(key, list);
    }
  }
  const normalized = new Set<string>();
  for (const [key, kind] of candidates) {
    const targetClass = kind === "function" ? "routine" : "type";
    const privilege = kind === "function" ? "execute" : "usage";
    const expected = ["PUBLIC", clusterRootLogin, selection.bootstrapLogin]
      .map(grantee => stable([targetClass, clusterRootLogin, grantee, privilege, false, "stored"])).sort();
    const observed = (acls.get(key) ?? []).sort();
    if (stable(observed) === stable(expected)) normalized.add(key);
  }
  return normalized;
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
type AdminCheckedCatalog = CheckedCatalog & { phase: AdminPrefixPhase; clusterRootLogin: string; renderExtensionMembers: ReadonlySet<string> };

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
  return new Set(rows.map(row => stable([row.kind, row.schema, row.name, row.arguments])));
}

export async function checkedQualifiedAdminCatalog(client: PoolClient, selection: QualifiedAdminPostgresInstallation, applied: readonly Applied[], lockName: string): Promise<AdminCheckedCatalog> {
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
  if (facts.default_privileges_exist !== false && !isRenderManagedProfile(selection)) refuse("canonical_default_privileges_required");
  if (facts.runtime_setting !== selection.runtimeLogin || facts.restore_setting !== selection.restoreLogin
    || facts.mode_setting !== selection.roleMode) refuse("startup_binding_mismatch");
  const operator = selection.roleMode === "operator-provisioned" ? selection.operatorLogin : "";
  const extra = (await client.query<{ operator_setting: string | null; acquisition_public_create: boolean; import_unsafe: boolean; outside_default_acl: boolean; public_schema_owner: string | null; public_schema_create: boolean }>(String.raw`
    SELECT pg_catalog.current_setting('openlup.qualified.operator_login',true) AS operator_setting,
      COALESCE((SELECT pg_catalog.has_schema_privilege(r.oid,'public','CREATE') FROM pg_catalog.pg_roles r
        WHERE r.rolname OPERATOR(pg_catalog.=) 'platform_acquisition_owner'),false) AS acquisition_public_create,
      COALESCE((SELECT pg_catalog.has_database_privilege(r.oid,pg_catalog.current_database(),'CREATE')
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE pg_catalog.has_schema_privilege(r.oid,n.oid,'CREATE'))
        OR pg_catalog.has_parameter_privilege(r.oid,'session_replication_role','SET,ALTER SYSTEM')
        FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) 'openlup_retained_import_owner'),false) AS import_unsafe,
      EXISTS (SELECT 1 FROM pg_catalog.pg_default_acl d LEFT JOIN pg_catalog.pg_namespace n ON n.oid OPERATOR(pg_catalog.=) d.defaclnamespace
        WHERE d.defaclrole OPERATOR(pg_catalog.<>) 10
          OR d.defaclnamespace OPERATOR(pg_catalog.<>) 0 AND (n.nspname IS NULL OR n.nspname OPERATOR(pg_catalog.<>) 'public')
          OR d.defaclobjtype OPERATOR(pg_catalog.<>) ALL(ARRAY['r','S','f','T']::pg_catalog."char"[])
          OR pg_catalog.cardinality(d.defaclacl) OPERATOR(pg_catalog.=) 0) AS outside_default_acl,
      (SELECT pg_catalog.pg_get_userbyid(nspowner)::pg_catalog.text FROM pg_catalog.pg_namespace WHERE nspname OPERATOR(pg_catalog.=) 'public') AS public_schema_owner,
      COALESCE((SELECT pg_catalog.has_schema_privilege(current_user,n.oid,'CREATE') FROM pg_catalog.pg_namespace n WHERE n.nspname OPERATOR(pg_catalog.=) 'public'),false) AS public_schema_create`)).rows[0];
  if (!extra || (extra.operator_setting ?? "") !== operator || extra.acquisition_public_create !== phase.acquisitionExecutionOpen
    || extra.import_unsafe !== false) refuse("owner_window_or_operator_transport_invalid");
  if (extra.outside_default_acl !== false) refuse("canonical_default_privileges_required");
  if (extra.public_schema_owner !== "pg_database_owner" || extra.public_schema_create !== true) refuse("public_schema_owner_required");
  if (facts.ledger_exists !== true && facts.ledger_exists !== false) refuse("malformed_ledger_observation");
  if (facts.ledger_exists === true && (applied.length === 0 || facts.ledger_owner !== selection.migrationLogin)) refuse("empty_or_differently_owned_ledger");
  const observation = await observeCheckoutCatalog(client, selection);
  const { catalog: rows } = observation;
  const clusterRootLogin = String(facts.bootstrap_login);
  if (isRenderManagedProfile(selection) && clusterRootLogin !== "postgres") refuse("control_plane_root_undeclared");
  const extensionMembers = selection.trustedControlPlane ? await trustedExtensionMembers(client) : new Set<string>();
  const renderExtensionMembers = renderDefaultAclExtensionMembers(rows, selection, clusterRootLogin, extensionMembers);
  const renderExtensionRoutines = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "function" || row.schema !== "public") continue;
    const a = attributes(row);
    if (a.securityDefiner !== false) continue;
    if (renderExtensionMembers.has(stable([row.kind, row.schema, row.name, row.arguments]))) {
      renderExtensionRoutines.add(`${row.schema}.${row.name}(${row.arguments.join(",")})`);
    }
  }
  const checkout = checkCheckoutOwner(observation, applied, selection.migrationLogin, renderExtensionRoutines);
  if (facts.replication_role !== "origin" || facts.runtime_unsafe !== false || facts.restore_unsafe !== false
    || facts.unsafe_replication_default !== false) refuse("runtime_persistent_ddl_or_replication_unsafe");
  selectedCatalogRowsPayloadForQualifiedInstall(rows);
  const roles = new Map(rows.filter(row => row.kind === "role").map(row => [row.name, row]));
  if (selection.trustedControlPlane === undefined) assertFlags(roles.get(selection.bootstrapLogin), { login: true, inherit: true, superuser: true, elevated: true });
  else assertTrustedBootstrapFlags(roles.get(selection.bootstrapLogin));
  assertAdminFlags(roles.get(selection.migrationLogin), selection.roleMode === "installer-managed");
  if (selection.roleMode === "operator-provisioned") assertAdminFlags(roles.get(selection.operatorLogin), true);
  for (const name of [selection.runtimeLogin, selection.restoreLogin]) assertFlags(roles.get(name), { login: true, inherit: false, superuser: false, elevated: false });
  for (const name of GROUPS) {
    const present = ACTOR_GROUPS.includes(name) ? phase.actorPresent : phase.acquisitionPresent;
    if (present) assertFlags(roles.get(name), { login: false, inherit: false, superuser: false, elevated: false });
    else if (roles.has(name)) refuse("installer_managed_role_preexists");
  }
  for (const name of PREDEFINED) {
    const row = roles.get(name); if (!row) refuse("predefined_role_missing");
    const a = attributes(row);
    if (a.login !== false || a.superuser !== false || ["createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== false)) refuse("predefined_role_elevated");
  }
  const protectedNames = new Set([...GROUPS, ...PREDEFINED, selection.migrationLogin, selection.bootstrapLogin, selection.runtimeLogin, selection.restoreLogin,
    ...(operator ? [operator] : []), ...(checkout.state !== "absent" ? [checkoutOwnerLogin] : [])]);
  const controlPlaneNames = new Set(selection.trustedControlPlane?.roleNames ?? []);
  if (selection.trustedControlPlane && facts.bootstrap_login !== selection.bootstrapLogin
    && !controlPlaneNames.has(clusterRootLogin)) refuse("control_plane_root_undeclared");
  for (const name of controlPlaneNames) if (!roles.has(name)) refuse("control_plane_role_missing");
  const elevatedControlPlaneNames = new Set([...controlPlaneNames].filter(name => {
    const a = attributes(roles.get(name)!);
    return ["superuser", "createRole", "createDb", "replication", "bypassRls"].some(key => a[key] === true);
  }));
  for (const [name, row] of roles) if (!protectedNames.has(name)) {
    if (controlPlaneNames.has(name)) continue;
    const a = attributes(row);
    if (name.startsWith("pg_") || ["superuser", "createRole", "createDb", "replication", "bypassRls"].some(key => a[key] !== false)) refuse("outside_role_has_host_authority");
  }
  const expected = expectedQualifiedAdminMemberships(selection, phase,
    selection.trustedControlPlane ? clusterRootLogin : selection.bootstrapLogin);
  const actual: AdminObservedMembership[] = [];
  let trustedBootstrapMemberships = 0;
  for (const row of rows.filter(row => row.kind === "role-membership")) {
    const a = attributes(row);
    if (controlPlaneNames.has(String(a.grantedRole)) && a.memberRole === selection.bootstrapLogin) {
      if (a.grantorRole !== selection.bootstrapLogin && !controlPlaneNames.has(String(a.grantorRole))) refuse("control_plane_grantor_undeclared");
      if (elevatedControlPlaneNames.has(String(a.grantedRole)) || isRdsAuthorityRole(selection, String(a.grantedRole))) trustedBootstrapMemberships++;
      continue;
    }
    if (isRdsStockControlPlaneRole(selection, String(a.memberRole)) && isRdsStockControlPlaneRole(selection, String(a.grantorRole))
      && PREDEFINED.includes(String(a.grantedRole))) continue;
    if (isRenderStockMonitorMembership(selection, clusterRootLogin, a)) continue;
    if (isRenderCreatorAdminMembership(selection, clusterRootLogin, a)) continue;
    if (protectedNames.has(String(a.grantedRole)) || protectedNames.has(String(a.memberRole))) actual.push({
      grantedRole: String(a.grantedRole), memberRole: String(a.memberRole), grantorRole: String(a.grantorRole),
      adminOption: a.adminOption as boolean, inheritOption: a.inheritOption as boolean, setOption: a.setOption as boolean,
    });
    else if (protectedNames.has(String(a.grantorRole)) && a.grantorRole !== selection.bootstrapLogin
      && a.grantorRole !== selection.migrationLogin && a.grantorRole !== operator) refuse("protected_grantor_has_outside_edge");
  }
  if (selection.trustedControlPlane && !isRenderManagedProfile(selection) && trustedBootstrapMemberships === 0) refuse("control_plane_membership_missing");
  if (stable(actual.map(stable).sort()) !== stable(expected.map(stable).sort())) refuse("protected_membership_graph_differs");
  for (const row of rows) {
    if (row.kind === "role" || row.kind === "role-membership") continue;
    const a = attributes(row);
    if (row.kind === "default-privilege") {
      if (isRenderStockDefaultPrivilege(selection, clusterRootLogin, a)) continue;
      refuse("canonical_default_privileges_required");
    }
    const principals = [a.owner, a.ownerRole, a.grantor, a.grantee, ...(row.kind === "policy" && Array.isArray(a.roles) ? a.roles : [])];
    const trustedBuiltinOwner = row.kind === "extension" && row.name === "plpgsql"
      && controlPlaneNames.has(String(a.owner)) && a.owner === facts.bootstrap_login;
    const identity = row.kind === "acl-grant" ? a.targetIdentity as Record<string, unknown> : row;
    const targetKey = identity && typeof identity === "object"
      ? stable([identity.kind, identity.schema, identity.name, identity.arguments]) : "";
    const extensionMember = extensionMembers.has(targetKey);
    const renderDefaultExtensionAcl = row.kind === "acl-grant" && renderExtensionMembers.has(targetKey);
    const trustedExtensionReference = extensionMember && row.schema === "public"
      && (row.kind === "function" || row.kind === "type" ? a.owner === facts.bootstrap_login
        : row.kind === "acl-grant" && a.grantor === facts.bootstrap_login
          && (a.grantee !== facts.bootstrap_login || renderDefaultExtensionAcl));
    if (principals.some(name => typeof name === "string" && name !== "PUBLIC" && !protectedNames.has(name)
      && !(trustedBuiltinOwner && name === a.owner)
      && !(trustedExtensionReference && (name === (row.kind === "acl-grant" ? a.grantor : a.owner)
        || renderDefaultExtensionAcl && name === a.grantee)))) refuse("outside_principal_references_selected_catalog");
    if (typeof a.owner === "string" && ![selection.migrationLogin, selection.bootstrapLogin, "pg_database_owner", "platform_acquisition_owner", "openlup_retained_import_owner"].includes(a.owner)
      && !trustedBuiltinOwner && !trustedExtensionReference) refuse("runtime_operator_or_actor_owns_selected_object");
    if (a.owner === "openlup_retained_import_owner" && (!phase.retainedImportPresent || row.kind !== "function" || row.schema !== "public"
      || !["client_import_retained_row", "subscription_cycle_import_retained_row"].includes(row.name))) refuse("unexpected_import_owner_object");
    if (row.kind === "schema" && !["public", "auth", "acquisition_private"].includes(row.name)) refuse("unsupported_selected_schema");
  }
  if (facts.ledger_exists === false) for (const row of rows) {
    const a = attributes(row);
    if (row.kind === "role" || row.kind === "role-membership" || row.kind === "extension" && row.name === "plpgsql"
      || row.kind === "schema" && row.name === "public"
      || row.kind === "acl-grant" && a.targetClass === "schema" && row.name === "public"
      || row.kind === "default-privilege" && isRenderStockDefaultPrivilege(selection, clusterRootLogin, a)) continue;
    refuse("fresh_generation_requires_empty_database");
  }
  return { rows, protectedNames, checkout, phase, clusterRootLogin, renderExtensionMembers };
}

export async function assertQualifiedAdminPostgresSession(client: PoolClient, applied: readonly Applied[], selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<void> {
  await checkedQualifiedAdminCatalog(client, selection, applied, lockName);
}

/** Distinct payload; checks above precede all principal field normalization. */
export async function qualifiedAdminPostgresCatalogPayload(client: PoolClient, selection: QualifiedAdminPostgresInstallation, lockName: string): Promise<string> {
  const applied = (await client.query<{ file: string; sha256: string; position: number }>("SELECT catalog_path AS file,sha256,position FROM ONLY public.platform_schema_migrations ORDER BY position")).rows;
  const { rows, protectedNames, checkout, clusterRootLogin, renderExtensionMembers } = await checkedQualifiedAdminCatalog(client, selection, applied, lockName);
  const bindings = new Map<string, string>([
    [selection.migrationLogin, "@qa:migrator"], [selection.bootstrapLogin, "@qa:bootstrap"],
    [selection.runtimeLogin, "@qa:runtime"], [selection.restoreLogin, "@qa:restore"],
    ...(selection.roleMode === "operator-provisioned" ? [[selection.operatorLogin, "@qa:operator"] as [string, string]] : []),
    ...(selection.trustedControlPlane && clusterRootLogin !== selection.bootstrapLogin
      ? [[clusterRootLogin, "@qa:bootstrap"] as [string, string]] : []),
  ]);
  const principal = (value: unknown): unknown => typeof value === "string" ? bindings.get(value) ?? value : value;
  const normalized: CatalogRow[] = [];
  for (const row of rows) {
    if (checkout.omitted.has(row)) continue;
    const a = attributes(row);
    if (row.kind === "role" && !protectedNames.has(row.name)) continue;
    if (row.kind === "role-membership" && selection.trustedControlPlane?.roleNames.includes(String(a.grantedRole))
      && a.memberRole === selection.bootstrapLogin) continue;
    if (row.kind === "role-membership" && isRdsStockControlPlaneRole(selection, String(a.memberRole))
      && isRdsStockControlPlaneRole(selection, String(a.grantorRole)) && PREDEFINED.includes(String(a.grantedRole))) continue;
    if (row.kind === "role-membership" && isRenderStockMonitorMembership(selection, clusterRootLogin, a)) continue;
    if (row.kind === "role-membership" && isRenderCreatorAdminMembership(selection, clusterRootLogin, a)) continue;
    if (row.kind === "role-membership" && !protectedNames.has(String(a.grantedRole)) && !protectedNames.has(String(a.memberRole))) continue;
    if (row.kind === "default-privilege" && isRenderStockDefaultPrivilege(selection, clusterRootLogin, a)) continue;
    let name = row.name; const args = [...row.arguments];
    if (typeof a.owner === "string") a.owner = principal(a.owner);
    if ((row.kind === "function" || row.kind === "type")
      && renderExtensionMembers.has(stable([row.kind, row.schema, row.name, row.arguments]))) {
      a.aclStored = false;
    }
    if (row.kind === "role") name = String(principal(name));
    if (row.kind === "role" && row.name === selection.bootstrapLogin && selection.trustedControlPlane) {
      // The trusted external control plane occupies the canonical bootstrap
      // slot; its actual flags were checked above before this comparison.
      Object.assign(a, { superuser: true, createRole: true, createDb: true, replication: true, bypassRls: true, validUntil: null });
    }
    if (row.kind === "role-membership") {
      name = String(principal(name)); args[0] = String(principal(args[0])); args[1] = String(principal(args[1]));
      a.grantedRole = principal(a.grantedRole); a.memberRole = principal(a.memberRole); a.grantorRole = principal(a.grantorRole);
    } else if (row.kind === "acl-grant") {
      const target = a.targetIdentity as Record<string, unknown> | undefined;
      if (target && typeof target === "object"
        && renderExtensionMembers.has(stable([target.kind, target.schema, target.name, target.arguments]))) {
        if (a.grantee === clusterRootLogin || a.grantee === selection.bootstrapLogin) continue;
        if (a.grantee === "PUBLIC") {
          a.aclOrigin = "built-in-default";
          args[args.length - 1] = "built-in-default";
        }
      }
      args[args.length - 5] = String(principal(args[args.length - 5])); args[args.length - 4] = String(principal(args[args.length - 4]));
      a.grantor = principal(a.grantor); a.grantee = principal(a.grantee);
    } else if (row.kind === "default-privilege") {
      name = String(principal(name)); args[1] = String(principal(args[1])); args[2] = String(principal(args[2]));
      a.ownerRole = principal(a.ownerRole); a.grantor = principal(a.grantor); a.grantee = principal(a.grantee);
    } else if (row.kind === "policy") {
      if (!Array.isArray(a.roles) || !a.roles.every(role => typeof role === "string")) refuse("malformed_policy_principals");
      a.roles = a.roles.map(principal).sort();
    }
    normalized.push({ ...row, name, arguments: args, attributes: stable(a) });
  }
  return stable({ format: "qualified-admin-catalog-v1", bindingShape: { roleMode: selection.roleMode, hasRestore: true },
    criticalSession: { replicationRole: "origin", runtimeReplicationCapability: false, restoreReplicationCapability: false },
    catalog: JSON.parse(selectedCatalogRowsPayloadForQualifiedInstall(normalized)) as unknown });
}
