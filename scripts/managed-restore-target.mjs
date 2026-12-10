import {
  assertMatchingDatabaseProperties, buildEnvelopeRoleGrantsSql, buildRestoreEnvelopeRevokesSql, buildPreCreateSchemaSql,
  buildTemporarySchemaCreateGrantSql, buildDatabaseAclSyncSql, DEFAULT_GUARDED_WRITER_ROLE,
  declaredEmptyDatabaseCheckSql, EMPTY_DATABASE_CHECK_SQL, quoteIdent,
} from "./public-ci-managed-services.mjs";
import { canonical, equal, evidence, collectCatalogue, effectiveAuthority, effectiveObjects, extensionFailure, inspectDeclaredExtensions,
  inspectSelection, literal, objectLabel, readData, settingIdentity, sortRows } from "./managed-restore-catalog.mjs";
import { BYPASS_POLICY, edgeLabel, membershipKey, projectAcl, renderSetting, roleGrantSql, roleRevokeSql, createRoleSql } from "./managed-restore-authority.mjs";
import { identified, RestoreFailure } from "./managed-restore-pg.mjs";

const TARGET_ADMIN = `SELECT pg_catalog.json_build_object(
  'name', r.rolname, 'login', r.rolcanlogin, 'super', r.rolsuper, 'replication', r.rolreplication,
  'bypass', r.rolbypassrls, 'createRole', r.rolcreaterole, 'createDb', r.rolcreatedb,
  'session', session_user, 'owner', d.datdba=r.oid, 'bootstrap', b.rolname,
  'bootstrapSuper', b.rolsuper
)::text
  FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_database d ON d.datname=current_database()
  JOIN pg_catalog.pg_roles b ON b.oid=10 WHERE r.rolname=current_user;`;

const EDGE_SELECT = `SELECT pg_catalog.json_build_object(
  'role', r.rolname, 'member', m.rolname, 'grantor', g.rolname,
  'admin', a.admin_option, 'inherit', a.inherit_option, 'set', a.set_option
)::text FROM pg_catalog.pg_auth_members a JOIN pg_catalog.pg_roles r ON r.oid=a.roleid
  JOIN pg_catalog.pg_roles m ON m.oid=a.member JOIN pg_catalog.pg_roles g ON g.oid=a.grantor`;

const ZERO_AUTHORITY = { admin: true, inherit: false, set: false };
// Measured on Cloud SQL for PostgreSQL 17: the admin is a member of the
// provider's own role, granted by the target bootstrap (G1C-35).
const CLOUDSQL_ADMIN_EDGE = { role: "cloudsqlsuperuser", admin: false, inherit: true, set: true };
const isAdminOnly = (edge) => edge?.admin === true && edge.inherit === false && edge.set === false;
const samePair = (left, right) => left.role === right.role && left.member === right.member;
const settingKey = ({ role, database, name }) => JSON.stringify([role, database, name]);

async function pairRows(session, edge) {
  return sortRows(await session.rows(EDGE_SELECT + " WHERE r.rolname=" + literal(edge.role) + " AND m.rolname=" + literal(edge.member) + ";", "envelope"));
}

async function guardedRows(session, role) {
  return sortRows(await session.rows(EDGE_SELECT + " WHERE r.rolname=" + literal(role) + " OR m.rolname=" + literal(role) + ";", "envelope"));
}

async function assertPair(session, edge, expected, reference) {
  if (!equal(await pairRows(session, edge), sortRows(expected))) throw new RestoreFailure("envelope", reference);
}

// The A7 comparator owns the decision: six exact creation fields, stored equal to actual
// collation version on each side, then equal stored versions or exactly the declared pair.
export function admitDatabaseProperties(source, target, collationVersionDelta = null) {
  try {
    assertMatchingDatabaseProperties(source, target, { collationVersionDelta });
  } catch {
    throw new RestoreFailure("target", "creation properties");
  }
}

export async function inspectTarget(session, context, { empty = true } = {}) {
  const signature = await session.value(TARGET_ADMIN, "target");
  if (!(signature.login && signature.createRole && signature.createDb && signature.owner && signature.bootstrapSuper)
    || signature.name !== signature.session || signature.super || signature.replication || signature.bypass
    || context.targetProfile === "cloudsql" && signature.bootstrap !== "cloudsqladmin") {
    throw new RestoreFailure("target", "administrator signature");
  }
  const declaredNames = context.declarations.targetProvidedExtensions.map(({ extname }) => extname);
  if (empty && !declaredNames.length) {
    await session.command(EMPTY_DATABASE_CHECK_SQL, "target", () => { throw new RestoreFailure("target", "empty database"); });
  }
  const catalogue = await collectCatalogue(session, context.schemas, declaredNames);
  const declared = await inspectDeclaredExtensions(session, catalogue, context.declarations, "target");
  admitDatabaseProperties(context.databaseProperties, catalogue.database.properties, context.collationVersionDelta);
  if (!empty && catalogue.eventTriggers.some(({ extension }) => !declaredNames.includes(extension))) {
    throw new RestoreFailure("target", "creation properties");
  }
  const plpgsql = context.extensions.find(({ name }) => name === "plpgsql");
  const targetPlpgsql = catalogue.extensions.find(({ name }) => name === "plpgsql");
  if (!plpgsql || !targetPlpgsql || plpgsql.schema !== targetPlpgsql.schema || plpgsql.version !== targetPlpgsql.version) {
    throw new RestoreFailure("target", "extension version");
  }
  const trgm = context.extensions.find(({ name }) => name === "pg_trgm");
  if (trgm) {
    const available = await session.value(`SELECT pg_catalog.to_json(EXISTS(SELECT FROM pg_catalog.pg_available_extension_versions
      WHERE name='pg_trgm' AND version=${literal(trgm.version)}))::text;`, "target");
    if (!available) throw new RestoreFailure("target", "extension version");
  }
  const stockExtensions = catalogue.extensions.filter(({ name }) => !declaredNames.includes(name));
  if (empty && !declared && stockExtensions.some(({ name }) => name !== "plpgsql")) throw new RestoreFailure("target", "extension inventory");
  if (!empty) {
    const installed = catalogue.extensions.find(({ name }) => name === "pg_trgm");
    if (stockExtensions.length !== (trgm ? 2 : 1)
      || (trgm && (!installed || trgm.schema !== installed.schema || trgm.version !== installed.version || trgm.comment !== installed.comment || installed.owner !== signature.name))) {
      throw new RestoreFailure("parity", "extension inventory");
    }
    await inspectSelection(session, context.schemas, [], declaredNames);
  }
  const settings = context.targetProfile === "cloudsql" && empty ? await session.rows(
    `SELECT pg_catalog.to_json(name)::text FROM pg_catalog.pg_settings
      WHERE context='user' OR (context='superuser' AND pg_catalog.has_parameter_privilege(current_user,name,'SET'))
      ORDER BY name;`, "target") : [];
  return { signature, catalogue, trgm, settings, declared };
}

export async function compareDeclaredTarget(session, source, target, projector, { addresses, parity = false } = {}) {
  if (!source.declared) return;
  const { declared, catalogue, signature } = target;
  // Preinstalled ACLs naming pg_database_owner reach the same principal only
  // when both databases have the same projected owner.
  if (projector.role(source.catalogue.database.owner, "database owner") !== catalogue.database.owner) {
    extensionFailure("target", "declaration", "database owner");
  }
  if (addresses && !equal(addresses, declared.addresses)) extensionFailure("target", "declaration", "address drift");
  if (source.declared.keys.size !== declared.keys.size) extensionFailure("target", "declaration", "object projection");
  for (const [index, entry] of source.declared.entries.entries()) {
    if (entry.shape !== declared.entries[index].shape) extensionFailure("target", entry.ref, "structure or dependencies");
  }
  const hostOwners = source.declared.entries.some(({ owner }) => owner && !projector.mapping.get(owner));
  if (hostOwners && !await session.value(`SELECT pg_catalog.to_json(NOT
    (pg_catalog.pg_has_role(current_user,${literal(signature.bootstrap)},'SET')
      OR pg_catalog.pg_has_role(current_user,${literal(signature.bootstrap)},'USAGE')))::text;`, "extension", "target host identity")) {
    extensionFailure("target", "host identity", "restore role access");
  }
  const observed = new Map(catalogue.objects.map((row) => [canonical(row.key), row]));
  for (const row of source.catalogue.objects) {
    const key = canonical(row.key);
    const ref = source.declared.keys.get(key);
    if (!ref) continue;
    const current = observed.get(key);
    const role = projector.preinstalledRole?.(row.key) ?? projector.extensionRole;
    if (!current || role(row.owner) !== current.owner) extensionFailure("target", ref, "owner");
    if (!equal(row.definition, current.definition)) extensionFailure("target", ref, "definition");
    if (row.explicit !== current.explicit || !equal(projectAcl(row.acl, role), current.acl)) extensionFailure("target", ref, "privileges");
    if (row.initialPrivilegeType !== current.initialPrivilegeType || !equal(projectAcl(row.initialAcl, role), current.initialAcl)) {
      extensionFailure("target", ref, "initial privileges");
    }
    // The archive omits member comments, so preinstalled members must already match.
    if (row.comment !== current.comment) extensionFailure("target", ref, "comment");
  }
  for (const { name, ref } of source.declared.entries.filter(({ kind }) => kind === "root")) {
    const root = source.catalogue.extensions.find((entry) => entry.name === name);
    const current = catalogue.extensions.find((entry) => entry.name === name);
    if ((parity || root.comment === null || current.owner !== signature.name) && root.comment !== current.comment) {
      extensionFailure("target", ref, "comment");
    }
  }
  if (!parity) {
    const [extra] = await session.rows(declaredEmptyDatabaseCheckSql(declared.addresses), "target", "empty database");
    if (extra) {
      throw new RestoreFailure("target", identified("empty database " + extra.catalogue, extra.identity));
    }
  }
}
function dbAclChanges(expected, current) {
  if (expected.acl.some(({ grantor }) => grantor !== expected.owner)
    || current.acl.some(({ grantor }) => grantor !== current.owner)) throw new RestoreFailure("target", "database grantor");
  const normalize = (entries) => entries.map(({ grantee, privilege, grantOption }) => ({
    grantee: grantee ?? "PUBLIC", privilege, grantable: grantOption,
  }));
  return [normalize(expected.acl), normalize(current.acl)];
}

// Roles `from` reaches through inherit edges on a membership graph.
function inheritReach(edges, from) {
  const seen = new Set([from]);
  for (const queue = [from]; queue.length;) {
    const current = queue.shift();
    for (const edge of edges) {
      if (edge.member !== current || !edge.inherit || seen.has(edge.role)) continue;
      seen.add(edge.role);
      queue.push(edge.role);
    }
  }
  return seen;
}

const policiesOn = (definitions, [, schema, table]) =>
  definitions.filter(({ key: [kind, policySchema, policyTable] }) => kind === "policy" && policySchema === schema && policyTable === table);

// A restrictive policy narrows a role only when one of its subjects is PUBLIC,
// the role itself or a role it inherits on the planned target graph (G1C-24).
function restrictiveReach(policies, subjects, reach) {
  return policies.find(({ key, definition }) => !definition.permissive
    && (subjects.get(canonical(key)) ?? [null]).some((name) => name === null || reach.has(name)));
}

// Translates a source BYPASSRLS role to exact bypass policies. The planned
// target graph is the expected memberships plus the edges the target holds.
function reproduceBypass(expected, existing, sourceProfile, projector, definitions, targetEdges = []) {
  const rls = definitions.filter(({ key: [kind], definition }) => ["r", "p"].includes(kind) && definition.rls);
  const owners = new Map(expected.objects.map(({ key, owner }) => [canonical(key), owner]));
  const subjects = new Map(expected.objects.map(({ key, subjects }) => [canonical(key), subjects]));
  const graph = [...expected.memberships, ...targetEdges];
  const candidates = expected.roles.filter((role) => role.bypass && !existing.get(role.name)?.bypass);
  const attributes = (role, identity) => new RestoreFailure("target", identified("BYPASSRLS attributes", role.name + ": " + identity));
  const own = (role) => {
    const source = sourceProfile.bypassTranslations.find((name) => projector.mapping.get(name) === role.name);
    if (!source) return attributes(role, "not translated");
    const forced = definitions.find(({ definition }) => definition?.force);
    if (forced) return attributes(role, "FORCE RLS on " + objectLabel(forced.key));
    if (expected.settings.some(({ name, value }) => name === "row_security" && value === "off")) return attributes(role, "row_security off");
    const reach = inheritReach(graph, role.name);
    for (const { key } of rls) {
      if (owners.get(canonical(key)) === role.name) continue;
      const policies = policiesOn(definitions, key);
      if (restrictiveReach(policies, subjects, reach)
        || !policies.some(({ key: policy, definition }) => policy[3] === "openlup_bypass_" + source
          && equal(subjects.get(canonical(policy)), [role.name]) && equal(definition, BYPASS_POLICY))) {
        return new RestoreFailure("target", identified("BYPASSRLS behavior", role.name + " on " + objectLabel(key)));
      }
    }
    return null;
  };
  const failures = new Map(candidates.map((role) => [role.name, own(role)]));
  // An inheriting member passes only while it is itself a translated role
  // whose own translation succeeds in this plan (G1C-23).
  const translated = new Set(candidates.filter(({ name }) => !failures.get(name)).map(({ name }) => name));
  const heir = (name) => expected.memberships.find((edge) => edge.role === name && edge.inherit && !translated.has(edge.member));
  for (let changed = true; changed;) {
    changed = false;
    for (const name of [...translated]) {
      if (heir(name)) {
        translated.delete(name);
        changed = true;
      }
    }
  }
  // A role's own failure is the root cause, so it is named before any inheriting member.
  const failure = [...failures.values()].find(Boolean);
  if (failure) throw failure;
  const roles = expected.roles.map((role) => {
    if (!candidates.includes(role)) return role;
    const inheriting = heir(role.name);
    if (inheriting) throw attributes(role, "inheriting member " + inheriting.member);
    return { ...role, bypass: false };
  });
  return { expected: { ...expected, roles: sortRows(roles) }, translated: new Set(candidates.map(({ name }) => name)) };
}

function inspectionEdges(expected, { name: admin, bootstrap }, projector, cloud, preinstalledKeys = new Set()) {
  const owners = [...new Set([
    ...expected.objects.filter(({ key }) => !preinstalledKeys.has(canonical(key)))
      .flatMap(({ owner, acl }) => [owner, ...(acl ?? []).map(({ grantor }) => grantor)]),
    ...expected.memberships.map(({ grantor }) => grantor),
    ...expected.defaults.map(({ owner }) => owner),
  ])].filter((role) => role && ![admin, bootstrap, "pg_database_owner"].includes(role));
  const writer = projector.mapping.get(DEFAULT_GUARDED_WRITER_ROLE);
  if (writer && !owners.includes(writer)) owners.push(writer);
  return { writer, tempEdges: owners.map((role) => ({
    role, member: admin, grantor: cloud ? bootstrap : admin, admin: false, inherit: true, set: true,
  })) };
}

// A retained member's predefined-role edge is a target precondition, never
// replayed (G1C-20): the target must already hold a direct edge with the same
// admin, inherit and set options. The matched rows join the expected memberships.
export function withPredefined(expected, targetMemberships) {
  const { predefinedMemberships: wanted = [], bypassPolicies: _created, ...rest } = expected;
  const matched = wanted.map((edge, index) => {
    const row = targetMemberships.find((existing) => existing.role === edge.role && existing.member === edge.member
      && existing.admin === edge.admin && existing.inherit === edge.inherit && existing.set === edge.set);
    if (!row) throw new RestoreFailure("target", identified("predefined membership " + (index + 1), edge.member + " in " + edge.role));
    return row;
  });
  return { expected: { ...rest, memberships: sortRows([...rest.memberships, ...matched]) }, predefined: matched };
}

// On Cloud SQL the administrator cannot name itself as grantor, and a plain
// GRANT it issues is recorded with the target bootstrap as grantor, in the same
// and in a later transaction (measured on PostgreSQL 17, G1C-28). An expected
// edge the administrator grants therefore carries that recorded grantor;
// `granted` keeps the projected edge for authority and diagnostics.
export function providerRecorded(projected, { name: admin, bootstrap }, cloud) {
  const granted = new Map();
  if (!cloud) return { projected, granted };
  const memberships = projected.memberships.map((edge) => {
    if (edge.grantor !== admin) return edge;
    const recorded = { ...edge, grantor: bootstrap };
    granted.set(recorded, edge);
    return recorded;
  });
  for (const [recorded, edge] of granted) {
    if (memberships.some((other) => other !== recorded && membershipKey(other) === membershipKey(recorded))) {
      throw new RestoreFailure("plan", identified("membership grantor collision", edgeLabel(edge)));
    }
  }
  return { projected: { ...projected, memberships: sortRows(memberships) }, granted };
}

function expectedOnTarget(projected, target, sourceProfile, projector, definitions, cloud) {
  const { projected: recorded, granted } = providerRecorded(projected, target.signature, cloud);
  const existing = new Map(target.catalogue.roles.map((row) => [row.name, row]));
  const { expected: bypass, translated } = reproduceBypass(recorded, existing, sourceProfile, projector, definitions, target.catalogue.memberships);
  return { ...withPredefined(bypass, target.catalogue.memberships), existing, granted, translated };
}

// The Cloud SQL admin's built-in edge is a provider edge: neither refused nor
// replayed, and verify expects it unchanged. Any other flag or grantor refuses.
// Exempt only while the restore neither keeps nor creates the provider role (G1C-35).
export function cloudProviderEdge(edge, { name: admin, bootstrap }, roles, cloud) {
  return cloud && equal(edge, { ...CLOUDSQL_ADMIN_EDGE, member: admin, grantor: bootstrap })
    && !roles.some(({ name }) => name === edge.role);
}

// The applied record must hold exactly the roles, memberships and settings this
// verify run expects. Foreign edges the plan kept unchanged, the provider edge
// included, are outside the binding (G1C-35). A refusal names the first
// mismatching role, membership or setting.
export function checkRoleBinding(recorded, wanted, signature, cloud) {
  const names = new Set(wanted.roles.map(({ name }) => name));
  const mismatch = (label, identity) => { throw new RestoreFailure("parity", identified("restored role binding " + label, identity)); };
  const recordedRoles = recorded?.roles?.filter(({ name }) => names.has(name)) ?? [];
  for (const name of [...names, ...recordedRoles.map((row) => row.name)].sort()) {
    const [want, have] = [wanted.roles.find((row) => row.name === name), recordedRoles.find((row) => row.name === name)];
    if (!equal(want, have)) mismatch("role", name);
  }
  if (recordedRoles.length !== wanted.roles.length) mismatch("role inventory");
  const recordedEdges = recorded?.memberships?.filter((edge) => (names.has(edge.role) || names.has(edge.member))
    && !cloudProviderEdge(edge, signature, wanted.roles, cloud)) ?? [];
  const extra = recordedEdges.find((edge) => !wanted.memberships.some((row) => equal(row, edge)));
  if (extra) mismatch("unexpected membership", edgeLabel(extra));
  const missing = wanted.memberships.find((edge) => !recordedEdges.some((row) => equal(row, edge)));
  if (missing) mismatch("missing membership", edgeLabel(missing));
  if (!equal(recordedEdges, wanted.memberships)) mismatch("membership options");
  const setting = wanted.settings.find((entry) => !recorded?.settings?.some((stored) => equal(entry, stored)));
  if (setting) mismatch("setting", (setting.role ?? "database") + ": " + setting.name);
}

export function assertVerifyExpectation(record, projected, target, definitions, sourceProfile, projector, context, effective, data) {
  if (!equal(record.authority?.deferredSettings ?? [], projected.deferredSettings ?? [])) {
    throw new RestoreFailure("parity", "restored role binding deferred settings");
  }
  const cloud = context.targetProfile === "cloudsql";
  const { expected: wanted } = expectedOnTarget(projected, target, sourceProfile, projector, definitions, cloud);
  const { name: admin, bootstrap } = target.signature;
  const { tempEdges } = inspectionEdges(wanted, target.signature, projector, cloud, context.preinstalledKeys);
  if (!equal(record.sourceDefinitions, sortRows(definitions.filter(({ key }) => !context.preinstalledKeys?.has(canonical(key)))
    .map(({ key, definition, comment, extension }) => ({ key, definition, comment, extension }))))
    || !equal(record.data, data) || !equal(record.effective, effective) || !equal(record.inspection, { admin, bootstrap, cloud, tempEdges })) {
    throw new RestoreFailure("parity", "restored expectation binding");
  }
  for (const key of ["database", "objects", "defaults"]) {
    if (!equal(record.authority?.[key], wanted[key])) throw new RestoreFailure("parity", "restored authority binding");
  }
  checkRoleBinding(record.authority, wanted, target.signature, cloud);
}

// Restore-created bypass policies are created as the table owner through the
// temporary INHERIT edge: CREATE POLICY needs the owner's privileges, which a
// NOINHERIT or creator-only membership does not give (measured on PostgreSQL 17).
// Each subject must be a role this plan translates, whose inheriting members
// were checked (G1C-23); each table must have no FORCE, no malformed
// openlup_bypass_* policy and no restrictive policy that reaches the subject (G1C-25).
function scheduleBypassPolicies(records, expected, definitions, tempEdges, targetEdges, translated) {
  const subjects = new Map(expected.objects.map(({ key, subjects }) => [canonical(key), subjects]));
  const graph = [...expected.memberships, ...targetEdges];
  for (const record of records) {
    const table = ["r", record.key[1], record.key[2], ""];
    const label = record.subjects[0] + " on " + objectLabel(table);
    const relation = definitions.find(({ key }) => equal(key, table)) ?? definitions.find(({ key }) => equal(key, ["p", ...table.slice(1)]));
    const policies = policiesOn(definitions, table);
    if (!translated.has(record.subjects[0])
      || !tempEdges.some(({ role, inherit }) => role === record.tableOwner && inherit)
      || relation?.definition?.force
      || policies.some(({ key, definition }) => key[3].startsWith("openlup_bypass_")
        && !(equal(definition, BYPASS_POLICY) && subjects.get(canonical(key))?.length === 1))
      || restrictiveReach(policies, subjects, inheritReach(graph, record.subjects[0]))) {
      throw new RestoreFailure("plan", identified("bypass policy authority", label));
    }
  }
  return records;
}

export function targetPlan(target, projected, ordered, sourceProfile, projector, context, definitions) {
  const { signature: { name: admin, bootstrap }, catalogue } = target;
  const { targetProfile } = context;
  const cloud = targetProfile === "cloudsql";
  const { expected, predefined, existing, granted, translated } = expectedOnTarget(projected, target, sourceProfile, projector, definitions, cloud);
  const persistent = expected.memberships;
  const replayed = persistent.filter((edge) => !predefined.includes(edge));
  const unrelated = (edge) => cloudProviderEdge(edge, target.signature, expected.roles, cloud) || !expected.roles.some(({ name }) => name === edge.role || name === edge.member);
  const oldForeignEdges = catalogue.memberships.filter(unrelated);
  const preexisting = catalogue.memberships.find((edge) => !unrelated(edge) && !persistent.some((wanted) => equal(wanted, edge)));
  if (preexisting) throw new RestoreFailure("target", identified("preexisting membership", edgeLabel(preexisting)));
  const creation = expected.roles.filter(({ name }) => !existing.has(name));
  for (const role of expected.roles) {
    const old = existing.get(role.name);
    // Attribute names only, never values such as a connection limit or expiry.
    const differing = old ? [...new Set([...Object.keys(old), ...Object.keys(role)])]
      .filter((field) => field !== "comment" && !equal(old[field], role[field])) : [];
    for (const [field, refused] of [["super", role.super], ["replication", role.replication], ["bypass", role.bypass && !old?.bypass]]) {
      if (refused && !differing.includes(field)) differing.push(field);
    }
    if (differing.length) throw new RestoreFailure("target", identified("role attributes", role.name + " (" + differing.join(", ") + ")"));
    if (old?.comment != null && role.comment === null) throw new RestoreFailure("target", identified("unexpected role comment", role.name));
  }
  for (const role of creation) {
    const granted = ["createRole", "createDb"].filter((field) => role[field]);
    if (granted.length) throw new RestoreFailure("target", identified("new role attributes", role.name + " (" + granted.join(", ") + ")"));
    if (!cloud && !persistent.some((entry) => entry.role === role.name && entry.member === admin && entry.grantor === bootstrap && isAdminOnly(entry))) {
      throw new RestoreFailure("plan", identified("stock creator membership", role.name));
    }
  }
  if (!cloud && persistent.some((edge) => edge.grantor === bootstrap
    && !catalogue.memberships.some((existing) => equal(existing, edge))
    && !creation.some(({ name }) => name === edge.role && edge.member === admin && isAdminOnly(edge)))) {
    throw new RestoreFailure("plan", "stock bootstrap grantor");
  }
  const { writer, tempEdges } = inspectionEdges(expected, target.signature, projector, cloud, context.preinstalledKeys);
  if (writer && persistent.some((edge) => (edge.role === writer || edge.member === writer)
    && !(edge.role === writer && edge.member === admin && edge.grantor === bootstrap && isAdminOnly(edge)))) {
    throw new RestoreFailure("plan", "guarded writer baseline");
  }
  const deferred = persistent.filter((edge) => tempEdges.some((temp) => membershipKey(temp) === membershipKey(edge)));
  if (deferred.some((edge) => !cloud || !isAdminOnly(edge))) throw new RestoreFailure("plan", "membership collision");
  if (deferred.some((edge) => catalogue.memberships.some((old) => equal(old, edge)))) throw new RestoreFailure("plan", "occupied scratch membership");

  const settings = expected.settings;
  if (cloud) {
    const settable = new Set(target.settings.map((name) => name.toLowerCase()));
    const unsettable = settings.find(({ name }) => !settable.has(name.toLowerCase()));
    if (unsettable) throw new RestoreFailure("plan", identified("role setting authority", settingIdentity(unsettable)));
  }
  const retainedRoles = new Set(expected.roles.map(({ name }) => name));
  const retainedSettings = new Set(settings.map(settingKey));
  const unexpected = catalogue.settings.find((entry) => (entry.database || retainedRoles.has(entry.role)) && !retainedSettings.has(settingKey(entry)));
  if (unexpected) throw new RestoreFailure("target", identified("unexpected retained setting", settingIdentity(unexpected)));
  const adminEdge = (name) => name === admin
    || persistent.some((edge) => edge.role === name && edge.member === admin && edge.grantor === bootstrap && isAdminOnly(edge));
  // On Cloud SQL the administrator sets role settings on a role it created, in
  // the same and in a later transaction (measured on PostgreSQL 17, G1C-29);
  // log_statement stays refused through the settable-parameter check above.
  const creationMetadata = new Set(cloud ? creation.map(({ name }) => name).filter((name) => !adminEdge(name)) : []);
  const canWriteMetadata = (name) => adminEdge(name) || creationMetadata.has(name);
  for (const { name } of expected.roles.filter(({ comment }) => comment !== null)) {
    if (!canWriteMetadata(name)) throw new RestoreFailure("plan", identified("role metadata authority", name));
  }
  for (const entry of settings.filter(({ role }) => role !== null)) {
    if (!canWriteMetadata(entry.role)) throw new RestoreFailure("plan", identified("role metadata authority", settingIdentity(entry)));
  }

  const schemas = expected.objects.filter(({ key: [kind] }) => kind === "schema").map(({ key: [, name], ...row }) => ({ name, ...row }));
  const preinstalledSchemas = new Set((context.declarations?.namespaces ?? []).map(({ schema }) => schema));
  for (const row of schemas.filter(({ name }) => preinstalledSchemas.has(name))) {
    const old = catalogue.objects.find(({ key }) => key[0] === "schema" && key[1] === row.name);
    if (old.explicit && (!row.explicit || !equal(old.acl, row.acl))
      || old.comment !== null && definitions.find(({ key }) => key[0] === "schema" && key[1] === row.name)?.comment === null) {
      extensionFailure("target", "preinstalled namespace", "metadata baseline");
    }
  }
  const schemaOwners = new Map(schemas.map(({ name, owner }) => [name, owner === "pg_database_owner" ? admin : owner]));
  if (schemas.some(({ name, owner }) => name === "public" && owner !== catalogue.objects.find(({ key }) => key[0] === "schema" && key[1] === "public")?.owner)) {
    throw new RestoreFailure("target", "public schema owner");
  }
  const temporary = new Map();
  for (const { key, owner, extension } of expected.objects) {
    const [kind, schema] = key;
    if (extension || context.preinstalledKeys?.has(canonical(key)) || !owner || !["r", "p", "v", "m", "S", "routine", "type"].includes(kind)
      || owner === schemaOwners.get(schema) || owner === "pg_database_owner") continue;
    const row = schemas.find(({ name }) => name === schema);
    if (!row?.explicit) throw new RestoreFailure("target", identified("temporary CREATE with default schema ACL", objectLabel(key)));
    temporary.set(JSON.stringify([schema, owner]), { schema, role: owner, schemaOwner: schemaOwners.get(schema) });
  }
  dbAclChanges(expected.database, catalogue.database);
  if (!expected.database.explicit && catalogue.database.explicit) throw new RestoreFailure("target", "database ACL state");
  const recordedGrantor = (grantor) => cloud && grantor === admin ? bootstrap : grantor;
  const bySourceKey = new Map(replayed.map((edge) => [membershipKey(edge), edge]));
  const replay = ordered.map(({ role, member, grantor }) =>
    bySourceKey.get(membershipKey({ role: projector.role(role), member: projector.role(member), grantor: recordedGrantor(projector.grantor(grantor)) })));
  if (replay.some((edge) => !edge) || new Set(replay.map(membershipKey)).size !== replayed.length || replay.length !== replayed.length) {
    throw new RestoreFailure("authority", "membership replay order");
  }
  // Scratch SET/INHERIT does not authorize role grants. A user grantor
  // needs a surviving direct ADMIN edge before replaying its own grant.
  const scheduled = catalogue.memberships.concat(persistent.filter((edge) => !cloud && edge.grantor === bootstrap
    && creation.some(({ name }) => name === edge.role) && edge.member === admin && isAdminOnly(edge)));
  const remaining = replay.filter((edge) => !scheduled.some((row) => equal(row, edge)));
  const holdsAdmin = (role, member) => scheduled.some((row) => row.role === role && row.member === member && row.admin);
  // An edge the administrator grants on Cloud SQL needs a role it created or a direct ADMIN edge (G1C-28).
  const hasAuthority = (edge) => granted.has(edge) ? creation.some(({ name }) => name === edge.role) || holdsAdmin(edge.role, admin)
    : edge.grantor === bootstrap || holdsAdmin(edge.role, edge.grantor);
  const canSetGrantor = (edge) => edge.grantor === admin || edge.grantor === bootstrap
    || scheduled.some((row) => row.role === edge.grantor && row.member === admin && row.set);
  const schedule = (early) => {
    const ordered = [];
    const ready = (edge) => hasAuthority(edge) && (early ? !deferred.includes(edge) : canSetGrantor(edge));
    for (let index = remaining.findIndex(ready); index >= 0; index = remaining.findIndex(ready)) {
      const [edge] = remaining.splice(index, 1);
      if (early && edge.grantor !== admin && edge.grantor !== bootstrap && !tempEdges.some(({ role }) => role === edge.grantor)) {
        throw new RestoreFailure("plan", "membership grantor scope");
      }
      scheduled.push(edge);
      ordered.push(edge);
    }
    return ordered;
  };
  const earlyReplay = schedule(true);
  const lateReplay = schedule(false);
  if (remaining.length) throw new RestoreFailure("plan", identified("membership grant authority", edgeLabel(granted.get(remaining[0]) ?? remaining[0])));
  const laterMetadata = new Set(deferred.map(({ role }) => role));
  const bypassPolicies = scheduleBypassPolicies(projected.bypassPolicies ?? [], expected, definitions, tempEdges, catalogue.memberships, translated);
  return {
    admin, bootstrap, cloud, expected, targetDb: catalogue.database.name, creation, oldForeignEdges, writer, tempEdges, deferred,
    schemas, preinstalledSchemas, temporary: [...temporary.values()], dbBefore: catalogue.database, targetRoles: catalogue.roles,
    baseSettings: catalogue.settings, laterMetadata, creationMetadata, earlyReplay, lateReplay, initial: catalogue, trgm: target.trgm,
    sourceProfile, bypassPolicies,
  };
}

function stockGrant(edge) {
  return edge.member === "postgres" ? buildEnvelopeRoleGrantsSql([edge.role]) : roleGrantSql(edge, false);
}

function stockRevoke(edge) {
  return edge.member === "postgres"
    ? buildRestoreEnvelopeRevokesSql({ tempCreates: [], envelopeRoles: [edge.role], restoreSucceeded: true }) : roleRevokeSql(edge, false);
}

async function roleOperation(session, plan, options, sql, operation) {
  if (plan.cloud && options.oid10) await options.oid10(session, sql, operation);
  else await session.command(sql, "envelope");
}

async function setupTemporary(session, plan, options, baseline) {
  for (const edge of plan.tempEdges) {
    const oldRows = baseline.filter((row) => samePair(row, edge));
    await assertPair(session, edge, oldRows, "before scratch grant");
    if (edge.role === plan.writer && !equal(await guardedRows(session, edge.role), sortRows(oldRows))) {
      throw new RestoreFailure("envelope", "guarded writer before grant");
    }
    await roleOperation(session, plan, options, plan.cloud ? roleGrantSql(edge, true) : stockGrant(edge), "grant");
    await options.checkpoint?.("scratch-granted", { session, edge, plan });
    await assertPair(session, edge, [...oldRows, edge], "scratch grant readback");
    if (edge.role === plan.writer && !equal(await guardedRows(session, edge.role), sortRows([...oldRows, edge]))) {
      throw new RestoreFailure("envelope", "guarded writer after grant");
    }
    await options.checkpoint?.("scratch-readback", { session, edge, plan });
  }
}

async function replayRoleEdges(session, plan, options, edges, present) {
  for (const edge of edges) {
    if (present.some((row) => equal(row, edge))) continue;
    const isProvider = plan.cloud && edge.grantor === plan.bootstrap;
    const sql = roleGrantSql(edge, isProvider);
    if (isProvider || edge.grantor === plan.admin) {
      await roleOperation(session, plan, isProvider ? options : {}, sql, "grant");
    } else {
      await session.command("SET LOCAL ROLE " + quoteIdent(edge.grantor) + ";\n" + sql + "\nRESET ROLE;", "envelope");
    }
    const matches = await pairRows(session, edge);
    if (!matches.some((row) => equal(row, edge))) throw new RestoreFailure("envelope", "persistent membership readback");
    present.push(edge);
  }
}

// Metadata of a role the administrator created on Cloud SQL is written as the
// administrator under the provider's authority over that role (G1C-29).
async function roleMetadata(session, plan, options, deferred) {
  const write = (role, sql) => plan.creationMetadata?.has(role) ? roleOperation(session, plan, options, sql, "metadata") : session.command(sql, "envelope");
  for (const row of plan.expected.roles) {
    if (row.comment === null || plan.laterMetadata.has(row.name) !== deferred) continue;
    await write(row.name, "COMMENT ON ROLE " + quoteIdent(row.name) + " IS " + literal(row.comment) + ";");
  }
  for (const entry of plan.expected.settings) {
    if (plan.laterMetadata.has(entry.role) !== deferred) continue;
    await write(entry.role, renderSetting(entry, plan.targetDb));
  }
}

async function createBypassPolicies(session, plan) {
  for (const { key: [, schema, table, name], subjects: [role] } of plan.bypassPolicies ?? []) {
    await session.command("CREATE POLICY " + quoteIdent(name) + " ON " + quoteIdent(schema) + "." + quoteIdent(table)
      + " AS PERMISSIVE FOR ALL TO " + quoteIdent(role) + " USING (true) WITH CHECK (true);", "envelope", undefined, "bypass policy");
  }
}

function asSchemaOwner(entry, sql, admin) {
  return entry.schemaOwner === admin ? sql : "SET LOCAL ROLE " + quoteIdent(entry.schemaOwner) + "; " + sql + " RESET ROLE;";
}

async function schemaSetup(session, plan) {
  for (const schema of plan.schemas) {
    if (schema.name === "public" || plan.preinstalledSchemas?.has(schema.name)) continue;
    await session.command(buildPreCreateSchemaSql(schema.name, schema.owner), "envelope");
  }
  if (plan.trgm) await session.command("CREATE EXTENSION pg_trgm WITH SCHEMA " + quoteIdent(plan.trgm.schema)
    + " VERSION " + literal(plan.trgm.version) + ";", "envelope");
  const active = [];
  for (const entry of plan.temporary) {
    const needed = !await session.value(`SELECT pg_catalog.to_json(pg_catalog.has_schema_privilege(
      ${literal(entry.role)},${literal(entry.schema)},'CREATE'))::text;`, "envelope");
    if (!needed) continue;
    const sql = plan.admin === "postgres" ? buildTemporarySchemaCreateGrantSql(entry)
      : asSchemaOwner(entry, "GRANT CREATE ON SCHEMA " + quoteIdent(entry.schema) + " TO " + quoteIdent(entry.role) + ";", plan.admin);
    await session.command(sql, "envelope");
    const granted = await session.value(`SELECT pg_catalog.to_json(pg_catalog.has_schema_privilege(
      ${literal(entry.role)},${literal(entry.schema)},'CREATE'))::text;`, "envelope");
    if (!granted) throw new RestoreFailure("envelope", "temporary CREATE readback");
    active.push(entry);
  }
  return active;
}

async function databaseAuthority(session, plan) {
  if (plan.expected.database.comment !== plan.dbBefore.comment) {
    const comment = plan.expected.database.comment;
    await session.command("COMMENT ON DATABASE " + quoteIdent(plan.targetDb) + " IS " + (comment === null ? "NULL" : literal(comment)) + ";", "envelope");
  }
  const [expected, current] = dbAclChanges(plan.expected.database, plan.dbBefore);
  let sql = buildDatabaseAclSyncSql(plan.targetDb, expected, current);
  if (plan.expected.database.explicit && !plan.dbBefore.explicit && !sql) {
    // Materialize the source's explicit, semantically default ACL.
    sql = "GRANT CONNECT ON DATABASE " + quoteIdent(plan.targetDb) + " TO PUBLIC;";
  }
  if (sql) await session.command(sql, "envelope");
}

async function closeTemporary(session, plan, options, activeCreates) {
  for (const entry of activeCreates) {
    const schema = plan.schemas.find(({ name }) => name === entry.schema);
    const keep = schema.acl.some(({ grantee, privilege }) => grantee === entry.role && privilege === "CREATE");
    if (!keep) {
      const sql = "REVOKE CREATE ON SCHEMA " + quoteIdent(entry.schema) + " FROM " + quoteIdent(entry.role) + ";";
      await session.command(!plan.cloud && plan.admin === "postgres"
        ? buildRestoreEnvelopeRevokesSql({ tempCreates: [entry], envelopeRoles: [], restoreSucceeded: true })
        : asSchemaOwner(entry, sql, plan.admin), "envelope");
    }
  }
  for (const edge of plan.cloud ? [...plan.tempEdges].reverse() : plan.tempEdges) {
    await roleOperation(session, plan, options, plan.cloud ? roleRevokeSql(edge, true) : stockRevoke(edge), "revoke");
    await options.checkpoint?.("scratch-revoked", { session, edge, plan });
    const planned = plan.expected.memberships.filter((row) => samePair(row, edge) && !plan.deferred.includes(row));
    await assertPair(session, edge, planned, "scratch revoke readback");
    if (edge.role === plan.writer && !equal(await guardedRows(session, edge.role), sortRows(planned))) {
      throw new RestoreFailure("envelope", "guarded writer after revoke");
    }
    if (!planned.some(({ inherit, set }) => inherit || set)) {
      const effective = await session.value(`SELECT pg_catalog.to_json(
        pg_catalog.pg_has_role(${literal(plan.admin)},${literal(edge.role)},'SET')
        OR pg_catalog.pg_has_role(${literal(plan.admin)},${literal(edge.role)},'USAGE'))::text;`, "envelope");
      if (effective && edge.role === plan.writer) throw new RestoreFailure("envelope", "guarded writer access");
    }
  }
}

export async function applyTarget(session, plan, stream, options) {
  const present = [...plan.initial.memberships];
  for (const row of plan.creation) {
    await roleOperation(session, plan, options, createRoleSql(row), "create");
    const role = { role: row.name, member: plan.admin };
    const expected = plan.cloud ? [] : [{ ...role, grantor: plan.bootstrap, ...ZERO_AUTHORITY }];
    await options.checkpoint?.("role-created", { session, edge: role, plan });
    await assertPair(session, role, expected, "creator membership");
    present.push(...expected);
  }
  await setupTemporary(session, plan, options, present);
  await replayRoleEdges(session, plan, options, plan.earlyReplay, present);
  await options.checkpoint?.("before-role-metadata", { session, plan });
  await roleMetadata(session, plan, options, false);
  await options.checkpoint?.("after-role-metadata", { session, plan });
  await databaseAuthority(session, plan);
  const activeCreates = await schemaSetup(session, plan);
  await options.checkpoint?.("schema-create-readback", { session, plan, activeCreates });
  await session.command(stream, "stream");
  await options.checkpoint?.("archive-applied", { session, plan });
  // Restore-created bypass policies need the temporary owner edge (G1C-25).
  await options.checkpoint?.("before-bypass-policies", { session, plan });
  await createBypassPolicies(session, plan);
  await closeTemporary(session, plan, options, activeCreates);
  await replayRoleEdges(session, plan, options, plan.lateReplay, present);
  await roleMetadata(session, plan, options, true);
}

function targetAuthority(plan) {
  const wantedRoles = new Set(plan.expected.roles.map(({ name }) => name));
  const wantedSettings = new Set(plan.expected.settings.map(settingKey));
  return {
    ...plan.expected,
    roles: sortRows([...plan.expected.roles, ...plan.targetRoles.filter(({ name }) => !wantedRoles.has(name))]),
    settings: sortRows([...plan.expected.settings, ...plan.baseSettings.filter((entry) => !wantedSettings.has(settingKey(entry)))]),
    memberships: sortRows([...plan.expected.memberships, ...plan.oldForeignEdges]),
  };
}

export function expectedTarget(plan, sourceDefinitions, stability, effective) {
  return {
    authority: targetAuthority(plan), sourceDefinitions, data: stability.data, effective,
    inspection: { admin: plan.admin, bootstrap: plan.bootstrap, cloud: plan.cloud, tempEdges: plan.tempEdges },
  };
}

// Runtime guards for provider settings the restore drops or translates.
// A translated "$user" path keeps its meaning only while no target schema has
// a role's name. A dropped Auth-role log_statement must not let the target
// log Auth statements: the server value, any database-wide row and any row of
// the role in either scope must stay none or ddl.
export async function checkSettingGuards(session, { translated = false, logStatementRoles = [] } = {}) {
  if (translated) {
    const [clash] = await session.value(`SELECT pg_catalog.to_json(ARRAY(SELECT n.nspname FROM pg_catalog.pg_namespace n
      JOIN pg_catalog.pg_roles r ON r.rolname=n.nspname ORDER BY 1 LIMIT 1))::text;`, "catalogue", "setting translation");
    if (clash !== undefined) throw new RestoreFailure("catalogue", identified("setting translation", "schema " + clash));
  }
  if (!logStatementRoles.length) return;
  const observed = await session.value(`SELECT pg_catalog.json_build_object(
    'server',(SELECT pg_catalog.json_build_object('value',setting,'source',source) FROM pg_catalog.pg_settings WHERE name='log_statement'),
    'rows',(SELECT coalesce(pg_catalog.json_agg(pg_catalog.json_build_array(coalesce(r.rolname,''),pg_catalog.substr(e,15))),'[]')
      FROM pg_catalog.pg_db_role_setting s LEFT JOIN pg_catalog.pg_roles r ON r.oid=s.setrole
      CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) e
      WHERE pg_catalog.split_part(e,'=',1)='log_statement'
        AND s.setdatabase IN (0,(SELECT oid FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database()))
        AND (s.setrole=0 OR r.rolname=ANY(${"ARRAY[" + logStatementRoles.map(literal).join(",") + "]::text[]"}))))::text;`,
  "target", "provider setting log_statement");
  const quiet = (value) => ["none", "ddl"].includes(value);
  const refuse = (identity) => { throw new RestoreFailure("target", identified("provider setting log_statement", identity)); };
  // A role-level source masks the server value, which then cannot be shown to be quiet.
  if (!quiet(observed?.server?.value) || ["user", "database user", "session", "client"].includes(observed.server.source)) refuse("server");
  for (const [role, value] of observed.rows ?? []) if (!quiet(value)) refuse(role || "database");
}

// A translated schema's cells must equal the F0 cells, except the provider
// owner and the roles frozen in F0 as inheriting it, which hold every right (G1C-19).
export function checkTranslatedCells(observed, translated) {
  for (const { key, cells } of translated?.cells ?? []) {
    const actual = observed.find((row) => equal(row.key, key));
    if (!actual || actual.cells.length !== cells.length) throw new RestoreFailure("parity", "effective privileges");
    for (const [index, [principal, bits]] of cells.entries()) {
      const [name, seen] = actual.cells[index];
      const wanted = principal !== null && translated.owners.includes(principal) ? bits.replace(/0/gu, "1") : bits;
      if (name !== principal || seen !== wanted) {
        throw new RestoreFailure("parity", identified("translated schema privileges", key[1] + " " + (principal ?? "PUBLIC")));
      }
    }
  }
}

export async function verifyTarget(session, target, expected, options) {
  const { authority } = evidence(target.catalogue);
  // A deferred setting may be absent or exactly equal; the operator sets it after verify.
  const deferred = expected.authority.deferredSettings ?? [];
  authority.settings = authority.settings.filter((row) => !deferred.some((entry) => equal(entry, row)));
  for (const key of ["database", "roles", "memberships", "settings", "objects", "defaults"]) {
    if (!equal(authority[key], expected.authority[key])) throw new RestoreFailure("parity", key);
  }
  const actual = new Map(target.catalogue.objects.map(({ key, definition, comment, extension }) =>
    [canonical(key), { definition, comment, extension }]).filter(([key]) => !target.declared?.keys.has(key)));
  if (actual.size !== expected.sourceDefinitions.length) throw new RestoreFailure("parity", "definition inventory");
  for (const [ordinal, { key, ...definition }] of expected.sourceDefinitions.entries()) {
    const observed = actual.get(canonical(key));
    if (!equal(observed, definition)) {
      const field = ["comment", "extension", "definition"].find((name) => !equal(observed?.[name], definition[name]));
      const detail = ["rls", "force", "sql", "validated", "type", "position", "options", "default", "am", "definition", "notNull", "storage", "compression", "collation", "populated", "statistics", "partition", "sequence", "identity"]
        .find((name) => !equal(observed?.definition?.[name], definition.definition?.[name]));
      throw new RestoreFailure("parity", "definition " + (ordinal + 1) + " " + (detail ?? field));
    }
  }
  const translated = expected.effective.translated;
  const keys = new Set((translated?.cells ?? []).map(({ key }) => canonical(key)));
  const observed = await effectiveAuthority(session, effectiveObjects(target.catalogue.objects, expected.inspection.cloud,
    expected.effective.adminExtensions),
    expected.effective.roles, keys);
  if (observed.digest !== expected.effective.digest) throw new RestoreFailure("parity", "effective privileges");
  checkTranslatedCells(observed.translated, translated);
  const { inspection } = expected;
  await session.command("SAVEPOINT restore_inspection;", "parity");
  for (const edge of inspection.tempEdges) {
    // A surviving bootstrap ADMIN row can alias the inspection edge on Cloud
    // SQL. The enclosing savepoint rolls this replacement back as a unit.
    await roleOperation(session, inspection, options, inspection.cloud ? roleGrantSql(edge, true) : stockGrant(edge), "grant");
  }
  const data = await readData(session, target.catalogue.objects, { asOwner: true, admin: inspection.admin });
  await session.command("ROLLBACK TO SAVEPOINT restore_inspection; RELEASE SAVEPOINT restore_inspection;", "parity");
  if (!equal(data.sequences, expected.data.sequences)) throw new RestoreFailure("parity", "sequence states");
  const ledger = (tables) => tables.find(({ schema, name }) => schema === "auth" && name === "schema_migrations");
  if (!equal(ledger(data.tables), ledger(expected.data.tables))) throw new RestoreFailure("parity", "Auth ledger");
  if (!equal(data.tables, expected.data.tables)) throw new RestoreFailure("parity", "relation data");
  const cleanEdges = await session.rows(EDGE_SELECT + " WHERE a.oid>=16384 OR r.oid>=16384 OR m.oid>=16384;", "parity");
  if (!equal(sortRows(cleanEdges), expected.authority.memberships)) throw new RestoreFailure("parity", "inspection cleanup");
}
