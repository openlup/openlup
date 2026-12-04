import type { PoolClient } from "pg";
import { checkoutOwnerLogin } from "../catalog.js";
import { selectedCatalogRowsPayloadForQualifiedInstall } from "../selectedCatalogProjection.js";
import { checkCheckoutOwner, observeCheckoutCatalog, type CheckedCatalog } from "./checkoutOwner.js";
import {
  ACQUISITION,
  ACTOR,
  ACTOR_GROUPS,
  BASELINE,
  GROUPS,
  IMPORT,
  PREDEFINED,
  PUBLICATION_FIX,
  PUBLICATION_FORWARD,
  PUBLICATION_LOGIN,
  SAFE_NAME,
  SESSION_FACTS_SQL,
  assertFlags,
  attributes,
  checkoutLoginUnready,
  fail,
  stable,
  type Applied,
  type CatalogRow,
  type QualifiedPostgresInstallation,
  type SessionFacts,
} from "./shared.js";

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

export async function checkedCatalog(client: PoolClient, selection: QualifiedPostgresInstallation, applied: readonly Applied[], lockName: string): Promise<CheckedCatalog> {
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
