import { quoteIdent } from "./public-ci-managed-services.mjs";
import { aclDefault, canonical, checkSettings, equal, hash, literal, objectLabel, settingIdentity, settingValueAllowed, sortRows, trigramGrantOption } from "./managed-restore-catalog.mjs";
import { sha256Bytes } from "./managed-restore-input.mjs";
import { identified, RestoreFailure } from "./managed-restore-pg.mjs";
import { decodeEscapeString, frameArchive, identifier, literalValue, readSettingTokens, sqlTokens, word } from "./managed-restore-stream.mjs";

export const edgeLabel = ({ role, member, grantor }) => member + " in " + role + " (grantor " + grantor + ")";
export const membershipKey = ({ role, member, grantor }) => JSON.stringify([role, member, grantor]);
const aclKey = ({ grantor, grantee, privilege }) => JSON.stringify([grantor, grantee, privilege]);
const membershipOptions = ({ admin, inherit, set }) => ({ admin, inherit, set });
const aclOptions = ({ grantOption }) => ({ grantOption });

function checkEdits(before, after, edits, key, options, reference) {
  const snapshot = (rows) => new Map(rows.map((row) => [key(row), options(row)]));
  const baseline = snapshot(before);
  const observed = snapshot(after);
  const declared = new Map(edits.map((row) => [key(row), row]));
  for (const id of new Set([...baseline.keys(), ...observed.keys(), ...declared.keys()])) {
    const from = baseline.get(id) ?? null;
    const to = observed.get(id) ?? null;
    const edit = declared.get(id);
    if (edit ? !equal(from, edit.before) || !equal(to, edit.after) : !equal(from, to)) {
      throw new RestoreFailure("authority", reference);
    }
  }
}

// A declared fence change is still a membership: F5 edges pass the same
// classification as F0, so an excluded endpoint refuses.
export function proveFenceDelta(before, after, delta, databaseName, projector, profile) {
  const { memberships: aMembers, database: aDb, effective: _aEffective, ...aRest } = before;
  const { memberships: bMembers, database: bDb, effective: _bEffective, ...bRest } = after;
  if (!equal(aRest, bRest) || aDb.owner !== bDb.owner || aDb.comment !== bDb.comment) {
    throw new RestoreFailure("authority", "baseline inventory");
  }
  if (delta.databaseAcl.some((entry) => entry.database !== databaseName)) {
    throw new RestoreFailure("authority", "database CONNECT");
  }
  checkEdits(aMembers, bMembers, delta.memberships, membershipKey, membershipOptions, "membership delta");
  checkEdits(aDb.acl, bDb.acl, delta.databaseAcl, aclKey, aclOptions, "database CONNECT delta");
  if (aDb.explicit !== bDb.explicit && (aDb.explicit || !bDb.explicit || delta.databaseAcl.length === 0)) {
    throw new RestoreFailure("authority", "database ACL state");
  }
  projectMemberships(after.memberships, projector, profile);
}

export function triggerSignature({ name, owner, event, enabled, tags, routine, extension }) {
  return sha256Bytes(JSON.stringify([name, owner, event, enabled, tags, routine, extension]));
}

export function selectSchemas(schemas, requested, profile, extensions) {
  const selected = new Set(schemas);
  const forbidden = new Set([...profile.excludedSchemas, ...profile.excludedExtensions.flatMap(({ schemas: roots }) => roots)]);
  for (const name of requested) {
    if (!selected.has(name) || forbidden.has(name)) throw new RestoreFailure("selection", "requested schema");
  }
  const defaults = ["public", "private", "auth", "supabase_migrations", "openlup_admin"];
  for (const name of defaults) {
    if (!selected.has(name) && !profile.optionalSchemas.includes(name)) throw new RestoreFailure("selection", "bootstrap schema");
  }
  const trgmSchema = extensions.find(({ name }) => name === "pg_trgm")?.schema;
  return [...new Set([...defaults.filter((name) => selected.has(name)), ...requested, ...(trgmSchema ? [trgmSchema] : [])])].sort();
}

// pg_identify_object quotes a name unless it is a plain lower-case
// identifier; like PostgreSQL's quote_ident it quotes a name containing $.
// A keyword name stays quoted here and so refuses.
const identityName = (name) => /^[a-z_][a-z0-9_]*$/u.test(name) ? name : quoteIdent(name);

export function inspectProfile(catalogue, profile, declarations) {
  const declared = new Set(declarations.targetProvidedExtensions.map(({ extname }) => extname));
  const excludedExtensions = new Map(profile.excludedExtensions.map((entry) => [entry.name, entry]));
  for (const [ordinal, { name, schema, owner, config, version }] of catalogue.extensions.entries()) {
    const excluded = excludedExtensions.get(name);
    // An excluded root may sit in its pinned root namespace; every member must
    // still lie in the excluded member schemas, which selection never reaches.
    if (excluded && (excluded.schemas.includes(schema) || schema === excluded.rootSchema)) {
      const members = (catalogue.extensionMembers ?? []).filter(({ extension }) => extension === name);
      // A namespace-less member passes only as a cast or as one of the excluded
      // schemas, which the extension script itself created. Every other one
      // (event trigger, language, foreign-data wrapper, server, access method,
      // transform) refuses.
      const inside = (member) => member.schema === null
        ? member.type === "cast" || member.type === "schema" && excluded.schemas.some((name) => identityName(name) === member.identity)
        : excluded.schemas.includes(member.schema);
      const outside = members.findIndex((member) => !inside(member));
      if (outside >= 0) {
        throw new RestoreFailure("profile", identified("excluded extension member " + (outside + 1), name + ": " + members[outside].type + " " + members[outside].identity));
      }
      continue;
    }
    if (declared.has(name)) continue;
    // A trusted pg_trgm root is owned by the role that created it: the database owner or the provider bootstrap.
    if (config || !(
      name === "plpgsql" && schema === "pg_catalog" ||
      name === "pg_trgm" && profile.pgTrgmVersions.includes(version) && ["public", "extensions"].includes(schema)
        && [profile.databaseOwner, profile.bootstrapRole].includes(owner)
    )) throw new RestoreFailure("profile", identified("extension " + (ordinal + 1), name));
  }
  for (const [ordinal, entry] of catalogue.eventTriggers.entries()) {
    if (declared.has(entry.extension)) continue;
    const fingerprint = triggerSignature(entry);
    const routine = sha256Bytes(entry.routineDefinition);
    if (!profile.eventTriggers.some((pin) => pin.definitionSha256 === fingerprint && pin.routineSha256 === routine)) {
      // The observed digests let an operator compare signature and body drift with the pins.
      throw new RestoreFailure("profile", identified("event trigger " + (ordinal + 1), entry.name) + " " + fingerprint + " " + routine);
    }
  }
  for (const [ordinal, role] of catalogue.roles.entries()) {
    if (role.super && role.name !== profile.bootstrapRole
      && !(profile.extensionHostRoles?.includes(role.name) && !role.login
        && profile.roles.some(({ name, action }) => name === role.name && action === "exclude"))) {
      throw new RestoreFailure("profile", identified("superuser role " + (ordinal + 1), role.name));
    }
  }
}

// Provider event-trigger handlers that are never restored: the handler of a
// trigger matched to a profile pin in this run, returning event_trigger (so no
// SQL can call it), owned by the bootstrap role and matching the pinned digest.
export function providerSideKeys(catalogue, profile) {
  const keys = new Map();
  for (const trigger of catalogue.eventTriggers) {
    if (trigger.extension || trigger.returnsEventTrigger !== true) continue;
    const fingerprint = triggerSignature(trigger);
    const pin = profile.eventTriggers.find((entry) => entry.definitionSha256 === fingerprint
      && entry.routineSha256 === sha256Bytes(trigger.routineDefinition));
    const handler = pin && catalogue.objects.find(({ key, oid }) => key[0] === "routine" && oid === trigger.handlerOid);
    if (!handler || handler.owner !== profile.bootstrapRole || handler.extension || sha256Bytes(handler.definition?.sql ?? "") !== pin.routineSha256) continue;
    keys.set(canonical(handler.key), handler);
  }
  return keys;
}

// Role-path reach on a membership graph: for each role, the roles it reaches
// through edges whose every step passes `follows` (member -> role).
function reachable(edges, from, follows = () => true) {
  const seen = new Set();
  const queue = [from];
  while (queue.length) {
    const current = queue.shift();
    for (const edge of edges) {
      if (edge.member !== current || !follows(edge) || seen.has(edge.role)) continue;
      seen.add(edge.role);
      queue.push(edge.role);
    }
  }
  return seen;
}

export function projectRoles(roles, profile, document, { admin, bootstrap, memberships = [], adopterRoles = [], predefinedRoles = [], receipts = [] }) {
  const profileRoles = new Map(profile.roles.map(({ name, action }) => [name, action]));
  const explicit = new Map(document.roles.map((row) => [row.source, row]));
  const mapping = new Map([["pg_database_owner", "pg_database_owner"]]);
  const values = new Set(mapping.values());
  const adopterExcluded = new Set();
  for (const [ordinal, role] of roles.entries()) {
    const { name } = role;
    const entry = explicit.get(name);
    const disposition = entry?.action ?? profileRoles.get(name);
    explicit.delete(name);
    if (!disposition) throw new RestoreFailure("profile", identified("role " + (ordinal + 1), name));
    if (name === profile.bootstrapRole) {
      if (!role.bootstrap || !role.super || entry && entry.action !== "exclude") {
        throw new RestoreFailure("profile", "bootstrap role");
      }
      mapping.set(name, null);
      continue;
    }
    if (disposition === "exclude") {
      // The role map may exclude a role the profile does not list, unless the
      // operator listed it as an adopter role (G1C-16). Profile roles keep their disposition.
      const adopterExclusion = !profileRoles.has(name) && !adopterRoles.includes(name) && !predefinedRoles.includes(name);
      if (profileRoles.get(name) !== "exclude" && !adopterExclusion) {
        throw new RestoreFailure("profile", identified("role exclusion " + (ordinal + 1), name));
      }
      if (adopterExclusion) {
        adopterExcluded.add(name);
        receipts.push("restore/adopter-exclusion " + JSON.stringify({ role: name }));
      }
      mapping.set(name, null);
      continue;
    }
    const target = disposition === "map" ? entry.target : name === profile.databaseOwner ? admin : name;
    if (values.has(target) || target === bootstrap || target.startsWith("pg_") || (name === profile.databaseOwner) !== (target === admin)) {
      throw new RestoreFailure("profile", identified("role mapping " + (ordinal + 1), name));
    }
    mapping.set(name, target);
    values.add(target);
  }
  if (explicit.size || !mapping.has(profile.bootstrapRole) || mapping.get(profile.databaseOwner) !== admin) {
    throw new RestoreFailure("profile", identified("role mapping inventory", [...explicit.keys()][0]));
  }
  const role = (name, reference = "retained role reference", identity = name) => {
    if (name === null) return null;
    const target = mapping.get(name);
    if (!target) throw new RestoreFailure("profile", identified(reference, identity));
    return target;
  };
  const extensionRole = (name, reference, identity) => name === profile.bootstrapRole ? bootstrap : role(name, reference, identity);
  // Declared objects the target admin installs where the source bootstrap role
  // did (G1C-36): sourceProjection fills the keys once their binding is proven.
  const adminInstalled = new Set();
  const adminRole = (name, reference, identity) => name === profile.bootstrapRole ? admin : role(name, reference, identity);
  const preinstalledRole = (key) => adminInstalled.has(canonical(key)) ? adminRole : extensionRole;
  // A grant to a profile-excluded provider role is dropped only while no
  // retained role reaches that role through any membership edge (G1C-17).
  const dropGrantee = (name) => name !== null && name !== profile.bootstrapRole && profileRoles.get(name) === "exclude"
    && ![...mapping.keys()].some((member) => mapping.get(member) && reachable(memberships, member).has(name));
  return {
    mapping, role, extensionRole, adminInstalled, preinstalledRole, admin, bootstrap, roleNames: new Set(mapping.keys()), adopterExcluded, dropGrantee,
    predefined: new Set(predefinedRoles), grantor: (name) => name === profile.bootstrapRole ? bootstrap : role(name, "membership grantor"),
  };
}

// Reach from a retained role to another retained role or a predefined role
// along inherit (USAGE) or set (SET) edges.
function retainedPaths(edges, retained, endpoints, option) {
  const paths = new Set();
  for (const from of retained) {
    for (const to of reachable(edges, from, (edge) => edge[option])) if (endpoints.has(to) && to !== from) paths.add(JSON.stringify([option, from, to]));
  }
  return paths;
}

function projectMemberships(edges, { role, mapping, grantor, predefined = new Set(), adopterExcluded = new Set() }, profile, preconditions = []) {
  const memberships = [];
  const dropped = [];
  for (const edge of edges) {
    if (predefined.has(edge.role) && mapping.has(edge.member) && mapping.has(edge.grantor)) {
      if (mapping.get(edge.member)) {
        // A predefined role is never replayed: the target must already hold the same direct edge (G1C-20).
        preconditions.push({ role: edge.role, member: role(edge.member), admin: edge.admin, inherit: edge.inherit, set: edge.set });
        continue;
      }
      if (!profile.providerMemberships.some((entry) => equal(entry, edge))) {
        throw new RestoreFailure("profile", identified("excluded membership", edgeLabel(edge)));
      }
      dropped.push(edge);
      continue;
    }
    if (![edge.role, edge.member, edge.grantor].every((principal) => mapping.has(principal))) {
      throw new RestoreFailure("profile", identified("membership authority", edgeLabel(edge)));
    }
    if (!mapping.get(edge.role) || !mapping.get(edge.member)) {
      // An adopter-excluded endpoint drops its edges without a pin (G1C-16); provider edges need an exact pin (G1C-21).
      const adopter = adopterExcluded.has(edge.role) || adopterExcluded.has(edge.member);
      if (!adopter && !profile.providerMemberships.some((entry) => equal(entry, edge))) {
        throw new RestoreFailure("profile", identified("excluded membership", edgeLabel(edge)));
      }
      dropped.push(edge);
      continue;
    }
    memberships.push({ ...edge, role: role(edge.role), member: role(edge.member), grantor: grantor(edge.grantor) });
  }
  // Path-closure guard: dropping an edge must not cut a path from a retained
  // role to another retained role or to a predefined role.
  if (dropped.length) {
    const retained = new Set([...mapping].filter(([, target]) => target).map(([name]) => name));
    const endpoints = new Set([...retained, ...predefined]);
    const kept = edges.filter((edge) => !dropped.includes(edge));
    for (const option of ["inherit", "set"]) {
      const before = retainedPaths(edges, retained, endpoints, option);
      const after = retainedPaths(kept, retained, endpoints, option);
      const lost = [...before].filter((path) => !after.has(path)).sort();
      if (lost.length) {
        const [, from, to] = JSON.parse(lost[0]);
        throw new RestoreFailure("profile", identified("dropped membership path " + lost.length, from + " to " + to + " (" + option + ")"));
      }
    }
  }
  return memberships;
}

export const projectAcl = (acl, principal, label = "object") => acl && sortRows(acl.map((entry) => ({
  ...entry, grantor: principal(entry.grantor, "ACL grantor", label + " grantor " + entry.grantor),
  grantee: principal(entry.grantee, "ACL grantee", label + " grantee " + entry.grantee),
})));

const SETTING_RECEIPT = (kind, value) => "restore/" + kind + " " + JSON.stringify(value);

// The single owner of which setting rows are restored. Rows of excluded roles
// are never written and are discarded unparsed. Profile provider settings are
// dropped or replaced by their exact translation, role-map deferred settings
// are withheld for the operator's post-restore step, and every remaining row
// passes the unchanged value grammar of checkSettings.
export function admitSettings(settings, projector, profile, roleMap = {}, receipts = []) {
  const { mapping, role } = projector;
  const provider = profile.providerSettings ?? [];
  const deferredEntries = roleMap.deferredSettings ?? [];
  const deferredRef = (index) => identified("deferred setting " + (index + 1), settingIdentity(deferredEntries[index]));
  for (const [index, entry] of deferredEntries.entries()) {
    if (!mapping.get(entry.role)) throw new RestoreFailure("profile", deferredRef(index));
  }
  const kept = [];
  const ordinals = [];
  const dropped = new Set();
  const droppedRows = [];
  const deferred = [];
  const usedDeferred = new Set();
  let translated = false;
  for (const [ordinal, row] of settings.entries()) {
    if (row.role !== null && !mapping.get(row.role)) continue;
    const sameName = ({ role: owner, name }) => owner === row.role && name === row.name;
    const pin = provider.find((entry) => sameName(entry) && entry.database === row.database
      && (entry.value === null || entry.value === row.value));
    if (pin) {
      const action = Object.hasOwn(pin, "to") ? "translate" : "drop";
      receipts.push(SETTING_RECEIPT("provider-setting", { role: row.role, name: row.name, action }));
      if (action === "drop") {
        dropped.add(row.name);
        droppedRows.push({ ...row, role: role(row.role) });
        continue;
      }
      translated = true;
      kept.push({ ...row, value: pin.to });
      ordinals.push(ordinal);
      continue;
    }
    if (provider.some(sameName)) {
      throw new RestoreFailure("profile", identified("provider setting " + (ordinal + 1), settingIdentity(row)));
    }
    const index = deferredEntries.findIndex((entry) => sameName(entry) && entry.database === row.database);
    if (index >= 0) {
      if (deferredEntries[index].value !== row.value) throw new RestoreFailure("profile", deferredRef(index));
      usedDeferred.add(index);
      receipts.push(SETTING_RECEIPT("deferred-setting", { role: row.role, name: row.name }));
      deferred.push({ ...row, role: role(row.role) });
      continue;
    }
    kept.push(row);
    ordinals.push(ordinal);
  }
  for (const index of deferredEntries.keys()) {
    if (!usedDeferred.has(index)) throw new RestoreFailure("profile", deferredRef(index));
  }
  checkSettings(kept, ordinals);
  return {
    settings: sortRows(kept.map((entry) => ({ ...entry, role: role(entry.role) }))),
    deferred: sortRows(deferred), dropped: [...dropped].sort(), droppedRows: sortRows(droppedRows), translated,
  };
}

// Refuses when a selected definition reads a dropped setting through a string
// literal. Escape and Unicode-escape literals are compared after PostgreSQL's
// decoding; one that cannot be decoded refuses. Routine bodies are tokenized on
// their own: pg_get_functiondef keeps a quoted body in one dollar-quoted token.
// Table data is never scanned.
export function settingReaders(objects, names) {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  if (!wanted.size) return;
  for (const [ordinal, { key, definition }] of objects.entries()) {
    if (!definition) continue;
    const reference = identified("dropped setting reader " + (ordinal + 1), objectLabel(key));
    const texts = ["sql", "definition", "default", "using", "check", "partition", "partitionKey"].map((field) => definition[field]);
    if (key[0] === "routine" && !definition.parsed) texts.push(definition.body);
    for (const text of texts) {
      if (typeof text !== "string") continue;
      const tokens = sqlTokens(text, reference, { complete: false, check: "dependency" }).flat();
      for (const index of tokens.keys()) {
        const value = literalValue(tokens, index);
        if (value === undefined) throw new RestoreFailure("dependency", reference + " undecodable literal");
        if (value !== null && wanted.has(value.toLowerCase())) throw new RestoreFailure("dependency", reference);
        // Under standard_conforming_strings = off a plain literal takes backslash escapes too.
        const legacy = tokens[index].kind === "string" && value.includes("\\") ? decodeEscapeString(value) : undefined;
        if (legacy !== undefined && wanted.has(legacy.toLowerCase())) throw new RestoreFailure("dependency", reference);
      }
    }
  }
}

// PostgreSQL replaces "$user" with current_user, so a translated path keeps
// its meaning only while no restored schema carries the name of a role that
// can be current_user on the target: a restored source role or a target role.
// Unselected source schemas never reach the target; checkSettingGuards checks
// every target schema against every target role.
function checkTranslationNames(authority, projector, existingRoles = []) {
  const selected = authority.objects.filter(({ key: [kind] }) => kind === "schema").map(({ key }) => key[1]);
  const restoredRoles = new Set(authority.roles.map(({ name }) => name).filter((name) => projector.mapping.get(name)));
  // Mapped and projected roles, plus every role that already exists on the target.
  const targetRoles = new Set([...[...projector.mapping.values()].filter(Boolean), ...existingRoles]);
  const clash = selected.find((name) => restoredRoles.has(name) || targetRoles.has(name));
  if (clash !== undefined) throw new RestoreFailure("catalogue", identified("setting translation", "schema " + clash));
}

// The ACL ALTER ... OWNER TO produces: entries of the old owner move to the new one and merge.
function reownedAcl(acl, from, to) {
  const merged = new Map();
  for (const row of acl ?? []) {
    const moved = { ...row, grantor: row.grantor === from ? to : row.grantor, grantee: row.grantee === from ? to : row.grantee };
    const key = JSON.stringify([moved.grantor, moved.grantee, moved.privilege]);
    const prior = merged.get(key);
    merged.set(key, prior ? { ...prior, grantOption: prior.grantOption || moved.grantOption } : moved);
  }
  return sortRows([...merged.values()]);
}

// Schemas owned by the bootstrap role that translate to the profile's provider owner (G1C-19).
export function providerOwnerSchemas(objects, profile) {
  const providerOwner = profile.roles.find((role) => role.providerOwner)?.name;
  const schemas = objects.filter(({ key: [kind], owner }) => kind === "schema" && owner === profile.bootstrapRole);
  if (!providerOwner) return new Map();
  const translated = new Map();
  for (const [ordinal, { key: [, name] }] of schemas.entries()) {
    const owned = objects.filter(({ key: [kind, schema], owner }) => kind !== "schema" && schema === name && owner);
    const foreign = owned.find(({ owner }) => owner !== providerOwner);
    if (foreign) throw new RestoreFailure("profile", identified("provider owner translation " + (ordinal + 1), name + ": " + objectLabel(foreign.key)));
    // An empty schema shows no provider ownership to translate.
    if (!owned.length) throw new RestoreFailure("profile", identified("provider owner translation " + (ordinal + 1), name + ": empty schema"));
    translated.set(name, providerOwner);
  }
  return translated;
}

export const BYPASS_POLICY = { command: "*", permissive: true, using: "true", check: "true" };

// The single record of restore-created bypass policies (G1C-25): the exact
// permissive policy for each selected row-security table owned by the
// profile's provider owner that lacks openlup_bypass_<source> for a source
// BYPASSRLS role the restore translates. A role whose target counterpart
// already holds BYPASSRLS is not translated and gets no policy: its
// inheriting members would gain rows they cannot see on the source.
// The restore creates them while it holds the temporary owner membership;
// F0 binding, apply and verify read them from here, and the archive never carries them.
export function restoreBypassPolicies({ objects, roles }, profile, mapping, targetBypass = new Set()) {
  const owner = profile.roles.find((entry) => entry.providerOwner)?.name;
  if (!owner || !mapping.get(owner)) return [];
  const sources = profile.bypassTranslations.filter((name) => mapping.get(name) && !targetBypass.has(mapping.get(name))
    && roles.some((row) => row.name === name && row.bypass));
  const policies = [];
  for (const { key: [kind, schema, table], owner: tableOwner, definition, extension } of objects) {
    if (!["r", "p"].includes(kind) || !definition?.rls || tableOwner !== owner || extension) continue;
    for (const source of sources) {
      const name = "openlup_bypass_" + source;
      if (objects.some(({ key }) => key[0] === "policy" && key[1] === schema && key[2] === table && key[3] === name)) continue;
      policies.push({ key: ["policy", schema, table, name], owner: null, explicit: false, acl: null, subjects: [mapping.get(source)],
        extension: null, definition: { ...BYPASS_POLICY }, comment: null, tableOwner: mapping.get(owner) });
    }
  }
  return sortRows(policies);
}

export function projectAuthority(authority, projector, profile,
  { preinstalledKeys = new Set(), roleMap = {}, definitions = [], receipts = [], facts = {}, existingRoles = [], targetBypass = new Set(), cloud = false } = {}) {
  const { role, mapping, dropGrantee = () => false } = projector;
  const dropped = new Map();
  // Grants to a dropped provider grantee vanish (G1C-17); `explicit` follows what remains.
  const keepAcl = (acl) => acl && acl.filter((entry) => {
    if (!dropGrantee(entry.grantee)) return true;
    dropped.set(entry.grantee, (dropped.get(entry.grantee) ?? 0) + 1);
    return false;
  });
  const settle = (row, kind, owner, fallback) => {
    const acl = keepAcl(row.acl);
    if (!acl || acl.length === (row.acl ?? []).length) return { explicit: row.explicit, acl: row.acl };
    return { explicit: !equal(sortRows(acl), fallback ?? aclDefault(kind, owner)), acl };
  };
  const preconditions = [];
  const memberships = projectMemberships(authority.memberships, projector, profile, preconditions);
  const settings = admitSettings(authority.settings, projector, profile, roleMap, receipts);
  if (settings.translated) checkTranslationNames(authority, projector, existingRoles);
  // Target-side guards for the runtime effect of a drop or translation.
  facts.translated = settings.translated;
  facts.logStatementRoles = settings.droppedRows.filter(({ role: name, name: setting }) => name !== null && setting === "log_statement")
    .map(({ role: name }) => name);
  settingReaders(definitions, settings.dropped);
  const translatedSchemas = providerOwnerSchemas(authority.objects, profile);
  facts.translatedSchemas = translatedSchemas;
  for (const schema of [...translatedSchemas.keys()].sort()) receipts.push("restore/provider-owner " + JSON.stringify({ schema }));
  // Provider attributes the restore does not reproduce (G1C-30).
  const stripped = new Map(profile.roles.filter(({ providerAttributes }) => providerAttributes).map(({ name, providerAttributes }) => [name, providerAttributes]));
  const roles = authority.roles.filter(({ name }) => mapping.get(name)).map((entry) => {
    const strip = stripped.get(entry.name) ?? [];
    for (const attribute of strip.filter((name) => entry[name])) receipts.push("restore/provider-attribute " + JSON.stringify({ role: entry.name, attribute }));
    return { ...entry, ...Object.fromEntries(strip.map((name) => [name, false])), name: role(entry.name) };
  });
  const database = settle(authority.database, "database", authority.database.owner);
  let trigramGrants = 0;
  const objects = authority.objects.map((entry) => {
    const label = objectLabel(entry.key) + (entry.extension ? " [member of " + entry.extension + "]" : "");
    // On Cloud SQL the admin installs and owns the trigram members, so it already holds
    // EXECUTE with grant option: the provider's entry is admitted and not reproduced (G1C-37).
    if (cloud && trigramGrantOption(entry, profile)) {
      entry = { ...entry, explicit: false, acl: null };
      trigramGrants += 1;
    }
    if (entry.extension === "pg_trgm" && (entry.owner !== profile.bootstrapRole || entry.explicit)) {
      throw new RestoreFailure("profile", identified("trusted extension member authority", label));
    }
    const providerOwner = entry.key[0] === "schema" && translatedSchemas.get(entry.key[1]);
    if (providerOwner) entry = { ...entry, owner: providerOwner, acl: reownedAcl(entry.acl, profile.bootstrapRole, providerOwner) };
    // The restore creates pg_trgm as the administrator. A stock target gives the members to its
    // bootstrap superuser; Cloud SQL leaves them with the administrator (measured, G1C-39).
    const trigramOwner = cloud ? projector.admin : projector.bootstrap;
    const owner = entry.extension === "pg_trgm"
      ? (name, ref, identity) => name === profile.bootstrapRole ? trigramOwner : role(name, ref, identity)
      : preinstalledKeys.has(JSON.stringify(entry.key)) ? projector.preinstalledRole?.(entry.key) ?? projector.extensionRole : role;
    const { explicit, acl } = settle(entry, entry.key[0], entry.owner);
    return { ...entry, explicit, owner: owner(entry.owner, "retained object owner", label + " owner " + entry.owner), acl: projectAcl(acl, owner, label),
      subjects: entry.subjects && sortRows(entry.subjects.map((principal) => role(principal, "policy subject", label + " subject " + principal))) };
  });
  if (trigramGrants) receipts.push("restore/trigram-grant-option " + JSON.stringify({ members: trigramGrants }));
  // Default ACLs the bootstrap role owns only shape objects it would create on the source (G1C-18).
  const bootstrapDefaults = authority.defaults.filter(({ owner }) => owner === profile.bootstrapRole);
  if (bootstrapDefaults.length) receipts.push("restore/bootstrap-default-acl " + JSON.stringify({ rows: bootstrapDefaults.length }));
  const defaults = authority.defaults.filter(({ owner }) => owner !== profile.bootstrapRole).flatMap((entry) => {
    const label = "default ACL " + (entry.schema ?? "global") + " " + entry.kind;
    const fallback = entry.schema === null ? aclDefault(entry.kind, entry.owner) : [];
    const { explicit, acl } = settle({ ...entry, explicit: true }, entry.kind, entry.owner, fallback);
    // A row whose remainder is the default would not exist on the target.
    if (!explicit) return [];
    return [{ ...entry, owner: role(entry.owner, "default ACL owner", label + " owner " + entry.owner), acl: projectAcl(acl, role, label) }];
  });
  for (const [grantee, count] of [...dropped].sort(([a], [b]) => a.localeCompare(b))) {
    receipts.push("restore/dropped-grantee " + JSON.stringify({ role: grantee, entries: count }));
  }
  const created = restoreBypassPolicies({ objects: definitions, roles: authority.roles }, profile, mapping, targetBypass);
  if (created.length) {
    receipts.push("restore/bypass-policies " + JSON.stringify({ owner: created[0].tableOwner, count: created.length }));
    for (const { key, owner, explicit, acl, subjects, extension } of created) objects.push({ key, owner, explicit, acl, subjects, extension });
  }
  return {
    database: { ...authority.database, ...database, owner: role(authority.database.owner, "database owner"), acl: projectAcl(database.acl, role, "database") },
    roles: sortRows(roles),
    memberships: sortRows(memberships),
    settings: settings.settings,
    objects: sortRows(objects),
    defaults: sortRows(defaults),
    // Projected rows the operator applies after verify; not part of the authority digest.
    ...(settings.deferred.length ? { deferredSettings: settings.deferred } : {}),
    // Target preconditions for retained predefined-role edges (G1C-20); never replayed.
    ...(preconditions.length ? { predefinedMemberships: sortRows(preconditions) } : {}),
    // Restore-created bypass policies (G1C-25); their authority rows are already in objects.
    ...(created.length ? { bypassPolicies: created } : {}),
  };
}

const GLOBALS_PROLOGUE = new Set([
  "SET default_transaction_read_only = off;", "SET client_encoding = 'UTF8';", "SET standard_conforming_strings = on;",
]);
const ROLE_OPTIONS = [
  ["SUPERUSER", "NOSUPERUSER", "super"], ["INHERIT", "NOINHERIT", "inherit"],
  ["CREATEROLE", "NOCREATEROLE", "createRole"], ["CREATEDB", "NOCREATEDB", "createDb"],
  ["LOGIN", "NOLOGIN", "login"], ["REPLICATION", "NOREPLICATION", "replication"], ["BYPASSRLS", "NOBYPASSRLS", "bypass"],
];
const ALLOWED_MEMBERSHIP_OPTIONS = new Map([["ADMIN", "admin"], ["INHERIT", "inherit"], ["SET", "set"]]);

function globalsParser(predefined = new Set()) {
  const roles = new Map();
  const attributes = new Set();
  const settings = [];
  const memberships = [];
  const globals = [];
  return {
    roles, attributes, settings, memberships, globals,
    finish() {},
    statement(text, reference) {
      const bad = () => { throw new RestoreFailure("globals", reference); };
      const [parsed, ...more] = sqlTokens(text, reference, { check: "globals" });
      if (more.length || !parsed || parsed.at(-1)?.value !== ";") bad();
      const tokens = parsed.slice(0, -1);
      const at = (index) => word(tokens[index]);
      const nameAt = (index) => identifier(tokens[index]) ?? bad();
      const clean = text.slice(tokens[0].start, parsed.at(-1).end);
      if (GLOBALS_PROLOGUE.has(clean)) return { sql: "" };
      if (at(0) === "CREATE" && at(1) === "ROLE" && tokens.length === 3) {
        const name = nameAt(2);
        if (roles.has(name)) bad();
        roles.set(name, { name, comment: null, validUntil: null, connectionLimit: -1 });
      } else if (at(0) === "ALTER" && at(1) === "ROLE") {
        const name = nameAt(2);
        const role = roles.get(name);
        if (!role) bad();
        if (at(3) === "WITH") {
          if (attributes.has(name)) bad();
          attributes.add(name);
          let index = 4;
          for (const [yes, no, attribute] of ROLE_OPTIONS) {
            if (![yes, no].includes(at(index))) bad();
            role[attribute] = at(index++) === yes;
          }
          if (at(index) === "CONNECTION" && at(index + 1) === "LIMIT") {
            if (tokens[index + 2]?.kind !== "number" || !/^\d+$/u.test(tokens[index + 2].value)) bad();
            role.connectionLimit = Number(tokens[index + 2].value);
            index += 3;
          }
          if (at(index) === "VALID" && at(index + 1) === "UNTIL" && tokens[index + 2]?.kind === "string") {
            role.validUntil = tokens[index + 2].value;
            index += 3;
          }
          if (index !== tokens.length) bad();
        } else if (at(3) === "SET" && at(5) === "TO") {
          const setting = tokens[4]?.value;
          if (!setting) bad();
          settings.push({ database: false, role: name, name: setting, value: readSettingTokens(setting, tokens.slice(6), reference, "globals") });
        } else bad();
      } else if (at(0) === "COMMENT" && at(1) === "ON" && at(2) === "ROLE" && at(4) === "IS"
        && tokens.length === 6 && ["string", "escape-string"].includes(tokens[5].kind)) {
        const role = roles.get(nameAt(3));
        if (!role || role.comment !== null) bad();
        role.comment = literalValue(tokens, 5) ?? bad();
      } else if (at(0) === "GRANT" && at(2) === "TO") {
        const roleName = nameAt(1);
        const role = roles.get(roleName);
        // A predefined role has no CREATE ROLE row; its grants are admitted by name (G1C-20).
        if (!role && !predefined.has(roleName)) bad();
        const member = nameAt(3);
        const edge = { role: roleName, member, admin: false, inherit: roles.get(member)?.inherit ?? role?.inherit ?? bad(), set: true };
        let index = 4;
        if (at(index) === "WITH") {
          index += 1;
          const seen = new Set();
          while (ALLOWED_MEMBERSHIP_OPTIONS.has(at(index))) {
            const field = ALLOWED_MEMBERSHIP_OPTIONS.get(at(index));
            const value = at(index + 1);
            if (seen.has(field) || !["OPTION", "TRUE", "FALSE"].includes(value) || value === "OPTION" && field !== "admin") bad();
            seen.add(field);
            edge[field] = value !== "FALSE";
            index += 2;
            if (tokens[index]?.value !== ",") break;
            index += 1;
          }
          if (!seen.size) bad();
        }
        if (at(index) !== "GRANTED" || at(index + 1) !== "BY" || index + 3 !== tokens.length) bad();
        edge.grantor = nameAt(index + 2);
        memberships.push(edge);
      } else bad();
      globals.push(clean);
      return { sql: "" };
    },
  };
}

export async function inspectGlobals(postgres, authority, mapping, predefined = new Set()) {
  const { process, completion } = postgres.child("pg_dumpall", ["-w", "--globals-only", "--no-role-passwords", "--encoding=UTF8"], "source", ["ignore", "pipe", "ignore"]);
  const grammar = globalsParser(predefined);
  try {
    for await (const _frame of frameArchive(process.stdout, grammar)) { /* admission only */ }
  } catch {
    process.kill();
    await completion;
    throw new RestoreFailure("globals", "independent dump");
  }
  const { code } = await completion;
  if (code !== 0) throw new RestoreFailure("globals", "independent dump", code == null ? "unavailable" : "exit " + code);
  const catalogueRoles = authority.roles.map(({ bootstrap: _bootstrap, ...role }) => role);
  if (!equal(sortRows(catalogueRoles), sortRows([...grammar.roles.values()]))
    || !equal(sortRows(authority.settings.filter(({ database }) => !database)), sortRows(grammar.settings))
    || !equal(sortRows(authority.memberships), sortRows(grammar.memberships))) {
    throw new RestoreFailure("globals", "catalogue overlap");
  }
  // The parsed SQL was reconciled in full, including excluded roles. Keep
  // admitted rows in their original order and omit excluded role metadata.
  const globals = grammar.globals.filter((sql) => {
    const [tokens] = sqlTokens(sql, "admitted statement", { check: "globals" });
    if (word(tokens[0]) === "GRANT") return mapping.get(identifier(tokens[1])) && mapping.get(identifier(tokens[3]));
    const index = word(tokens[0]) === "COMMENT" ? 3 : 2;
    return mapping.get(identifier(tokens[index]));
  });
  return { globals, orderedMemberships: grammar.memberships };
}

const SEARCH_PATH_MUTATION = /\b(?:SET\s+(?:(?:LOCAL|SESSION)\s+)?"?search_path"?\b|RESET\s+(?:"?search_path"?\b|ALL\b)|DISCARD\s+ALL\b|set_config\s*\(\s*'search_path')/iu;

// The complete native inventory of stock pgcrypto 1.3 on PostgreSQL 17. Each
// SHA-256 covers the pg_get_functiondef bytes after the schema qualifier:
// name, arguments and defaults, result, volatility, strictness, parallel
// safety, security mode, settings, library and symbol. Every other native
// routine, or any byte difference, takes the routine policy and refuses.
const PGCRYPTO_VERSION = "1.3";
const PGCRYPTO_NATIVE_ROUTINES = new Map([
  ["digest(text, text)", "15f74ebd16b09d17039edb6efd0ddadb6a976332d20611abdd9cc9ab1afbcd2d"],
  ["digest(bytea, text)", "3566611f7fdabb5af3b29820dc48a199c2f79cad5bdf753f39668a03e10f1005"],
  ["hmac(text, text, text)", "7d2a427ccbfdd4b5e3d3266c4cdbf82e3e3de3c5d98e44edf65308419ceb4681"],
  ["hmac(bytea, bytea, text)", "0e6582007aab818821c25b4ff1ed70598338563115b31086f7152c0e1d2a456f"],
  ["crypt(text, text)", "a64d8e9613a202afe0d39154e7943cec607006f85785a62fbc6bba503fee87c8"],
  ["gen_salt(text)", "9bc3608c3323f602d9eb9434e0e4fc73e1e8786e8d09bd6a0434f77e56423d01"],
  ["gen_salt(text, integer)", "cde741b6fa32eb8f189340d959dedffbb851b4040f5beb11452b642a4ec092b9"],
  ["encrypt(bytea, bytea, text)", "2366efc7133fb8792095e4d707bd3a7b6395e303f68f2076e3f55d5e3153cff5"],
  ["decrypt(bytea, bytea, text)", "c4a5b1a1d3ae7cd07ee7b28383944216a6c66aa59a1c1e607c7865911ea2aea5"],
  ["encrypt_iv(bytea, bytea, bytea, text)", "f24a641b6ab8cbf89912c2a0570cb28821e91f1602c17bd2df1ad537f8045244"],
  ["decrypt_iv(bytea, bytea, bytea, text)", "a5508fc48d4a3aaa300220b7b689d6a2486010304ccd6d7d0ed1abaabe2a5339"],
  ["gen_random_bytes(integer)", "db15ae22eb5aa1fb3bfa0fb730528eff14ef755872f62ba48f04291eb66df8c8"],
  ["gen_random_uuid()", "99a544f92fae8ec8a2bc0d434383ec90d6bd79970299256fb5a216829fe2f26d"],
  ["pgp_sym_encrypt(text, text)", "fb37630f1756aad854493866cdac972c2b778aa6f0780ca06522e66df11e21f7"],
  ["pgp_sym_encrypt_bytea(bytea, text)", "5045290acde4ec7ab65f4cfb8a293f3044fb6854d5603b44b58b276c9828e7f6"],
  ["pgp_sym_encrypt(text, text, text)", "9d1ec501921f04f342f8568f9fb3ffba22e57da5f2c74269bf836568756bce41"],
  ["pgp_sym_encrypt_bytea(bytea, text, text)", "7d213a7fd13ad26ebf87b7c557b43cd109a45053d91eca463869547feaf33c0f"],
  ["pgp_sym_decrypt(bytea, text)", "0183fbd7bc1253768a2887f8b16f0cacc0069253442107c2e3206000f7cf1a57"],
  ["pgp_sym_decrypt_bytea(bytea, text)", "76ac930b2d4d7da49b05dd7f5b4e15a0c3e9ec06cd26d714bc6cafe3e269559b"],
  ["pgp_sym_decrypt(bytea, text, text)", "e3378dae607df60f0e36300176e95da8e134359dff05040d10a97310fa67e7ca"],
  ["pgp_sym_decrypt_bytea(bytea, text, text)", "d5cb86d3a51fc5c985593c91cffc635b5ae4240c9ec47efd37985b87d9f5de41"],
  ["pgp_pub_encrypt(text, bytea)", "d5d1607944f27bc3c6e846852a9d8838c1d8fd27ac32ce0f1c7225c9c43a99d3"],
  ["pgp_pub_encrypt_bytea(bytea, bytea)", "4a50f87ca056d78ec34e29ea3cde7044671f74b3076dfa044a9abbc77551250f"],
  ["pgp_pub_encrypt(text, bytea, text)", "01c90d382439cfaee7a8424b9b85b953b8589b7c05e2409a76138dd8a4c807e2"],
  ["pgp_pub_encrypt_bytea(bytea, bytea, text)", "eefb95ee0403ae59674e3eae6cbd66656d02d9ce8a348fa739efe69d1fac4931"],
  ["pgp_pub_decrypt(bytea, bytea)", "14f2c2ef8ec17897b1fc27ffd756228f03f82d7338ee38b2e7f40a34f49b91dc"],
  ["pgp_pub_decrypt_bytea(bytea, bytea)", "2404159a5631d41dfdcafd99d09b2cbb5043c6abf8b52c2fea667e7d6ac8572d"],
  ["pgp_pub_decrypt(bytea, bytea, text)", "c29d3a902f931cdd4d3df170775152c221a3c94ac92b70ce28d1ff0f628407d7"],
  ["pgp_pub_decrypt_bytea(bytea, bytea, text)", "9f34d38b753e039f5201ead6f99000d8f13c1fbc286f3fc607868fe65bc4c2ac"],
  ["pgp_pub_decrypt(bytea, bytea, text, text)", "3583d0240635fd4d7efe1635668173f6c4efd50c7cbf30f3f760fdd7d65a9a4e"],
  ["pgp_pub_decrypt_bytea(bytea, bytea, text, text)", "eedc89c2e944d4a5bf78e608645505222f39b867ce9eda1a961466e1defab2dd"],
  ["pgp_key_id(bytea)", "277a1539616c67061c63098eebfb6a71d692b3144cdc7be80371bdc3d9491299"],
  ["armor(bytea)", "656215e3a1bf8b80fbb96c82c4fa29518ce7bdb77467a5e8140a10fc60d2c00a"],
  ["armor(bytea, text[], text[])", "ea7dc2443423097d85ae549af39af57abbf6cde0df075786772193f3556b96ba"],
  ["dearmor(text)", "bcf6db1e865e023568a80003b815c1fbc7983d366cd126d31b0098ffdf26a169"],
  ["pgp_armor_headers(text)", "1315596bc7c89ba7333b940c1bda94b35a47a68bd96d550d82ed4fb97e458082"],
]);

// Stock native inventories of other declared extensions on PostgreSQL 17,
// computed by the same rule from the pinned postgres:17 image (17.11).
// `defaults` lifts the DEFAULT refusal for that pinned entry only.
const UUID_OSSP_NATIVE_ROUTINES = new Map([
  ["uuid_generate_v1()", "bd47d00c7d02f4363d179f3d7a4851647e136ec4740b1e76f7aa1ad35b16926c"],
  ["uuid_generate_v1mc()", "a1c47f63c410aa15fc5c759556b705f9d708fdfa17a6c779404ca656919696df"],
  ["uuid_generate_v3(uuid, text)", "8a844c40cc0a4b64d05b54c2939f4323d83bc0d195680cf9fe1b86b09ea762ce"],
  ["uuid_generate_v4()", "11c0727987084697b1451267d0ad68c2b19ff2a39a600c0a980a4acdae4cc7bd"],
  ["uuid_generate_v5(uuid, text)", "effebbcf6d91b7d7c2aded47f0f22b8cd76423cafff0310a19b6b0208b93b13c"],
  ["uuid_nil()", "454d47dda4418e5bc20fe16049d10e2f1d36732a76f60b9a1809dc7379d7120c"],
  ["uuid_ns_dns()", "a314bff7047a5025ac98644a2709d545fa57d087612276f6f3e6860cefaeded6"],
  ["uuid_ns_oid()", "8c1f864ea3f95ad405fca5013756b374c23d7875e5b5f12ca602016be3337b84"],
  ["uuid_ns_url()", "7ad6bd172e1a913a430d56b4f86e0b4d628428cefe94d5fcc02b29b5dd1a20de"],
  ["uuid_ns_x500()", "226fa47aa88fb67af8466725bd5ce9e1b54d38e7f4c86dc5e6dfb7555dcfffb3"],
]);
const PG_STAT_STATEMENTS_NATIVE_ROUTINES = new Map([
  ["pg_stat_statements(boolean)", "49497b4017a91dde9a5c776f8d17e47d9953d7ad9b8ad3e04791574aa8af66f9"],
  ["pg_stat_statements_info()", "ab9170263335f750d63e98ddd40bbeb9df39344846319769f75398e8ac0794c1"],
  ["pg_stat_statements_reset(oid, oid, bigint, boolean)", "a4354626858cb8f8345defd483825f7f5598986db3ecf8b77d89e8780c2eb0eb"],
]);
// pgaudit's two C event-trigger handlers ($libdir/pgaudit, symbols equal to
// the routine names), measured on a 17.0 target. Their bytes, including
// SECURITY DEFINER and SET search_path, equal the measured 17.1 provider
// handlers, so both versions share the pins.
const PGAUDIT_NATIVE_HANDLERS = new Map([
  ["pgaudit_ddl_command_end()", "fc2aacf611384d74766c48e32bd042a253e3e584c9f2b6976a20694e51ad14e8"],
  ["pgaudit_sql_drop()", "c8df6cf37145397527b7d6ae57321c7cc484490c013920e4116f1c5eb6c41539"],
]);
// `defaults` lifts the DEFAULT refusal; `handlers` admits the pinned routine
// settings, which the hash covers, for event-trigger handlers only.
const NATIVE_INVENTORIES = new Map([
  [JSON.stringify(["pgcrypto", PGCRYPTO_VERSION]), { routines: PGCRYPTO_NATIVE_ROUTINES }],
  [JSON.stringify(["uuid-ossp", "1.1"]), { routines: UUID_OSSP_NATIVE_ROUTINES }],
  [JSON.stringify(["pg_stat_statements", "1.11"]), { routines: PG_STAT_STATEMENTS_NATIVE_ROUTINES, defaults: true }],
  [JSON.stringify(["pgaudit", "17.0"]), { routines: PGAUDIT_NATIVE_HANDLERS, handlers: true }],
  [JSON.stringify(["pgaudit", "17.1"]), { routines: PGAUDIT_NATIVE_HANDLERS, handlers: true }],
]);

export const stockNativeRoutine = ({ key, definition, extension }, preinstalledKeys, extensions) => {
  const installed = extensions.find(({ name }) => name === extension);
  const inventory = installed && NATIVE_INVENTORIES.get(JSON.stringify([installed.name, installed.version]));
  const pinned = inventory?.routines.get(key[2] + "(" + key[3] + ")");
  // pg_get_functiondef renders the schema bare or double-quoted; the pinned hash covers the rest.
  const head = /^CREATE OR REPLACE FUNCTION ([a-z_][a-z0-9_$]*|"(?:[^"]|"")+")\./u.exec(definition.sql);
  const schema = head?.[1].startsWith('"') ? head[1].slice(1, -1).replaceAll('""', '"') : head?.[1];
  return Boolean(pinned) && preinstalledKeys.has(JSON.stringify(key)) && schema === key[1]
    && definition.language === "c" && definition.kind === "f"
    && (definition.settings === null || inventory.handlers && /\n RETURNS event_trigger\n/u.test(definition.sql))
    && (inventory.defaults || !/\bDEFAULT\b/iu.test(definition.arguments ?? "DEFAULT"))
    && sha256Bytes(definition.sql.slice(head[0].length)) === pinned;
};

// Setting prefixes a routine may never set without review: PostgreSQL and
// target modules whose configuration a placeholder name could otherwise reach.
const RESERVED_SETTING_PREFIXES = ["plpgsql", "pgaudit", "pg_stat_statements", "auto_explain", "cloudsql"];
// Settings that change identity, switch off triggers, row security or auditing,
// or change how later string literals are read.
const SET_CONFIG_DENYLIST = new Set(["role", "session_authorization", "search_path", "session_replication_role", "row_security",
  "standard_conforming_strings", "escape_string_warning", "backslash_quote"]);
const PLAIN_SETTING = /^[A-Za-z_][A-Za-z0-9_.]*$/u;
const DOTTED_SETTING = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)+$/iu;
const isSymbol = (token, value) => token?.kind === "symbol" && token.value === value;

// Returns the refused prefixes, or null when either side cannot read its
// preload libraries, in which case every dotted name refuses.
export function settingPrefixDenylist(profile, sides) {
  if (!sides.length || sides.some(({ libraries }) => libraries?.readable !== true)) return null;
  return new Set([
    ...RESERVED_SETTING_PREFIXES,
    ...(profile.settingPrefixes ?? []).flatMap(({ prefix, module }) => [prefix, module]),
    ...sides.flatMap(({ extensions, libraries }) => [...extensions, ...libraries.names]),
  ].map((name) => name.toLowerCase()));
}

// `admit`: a custom placeholder name outside every refused prefix.
// `waivable`: a plain name a role-map set_config waiver may admit.
// `refuse`: a denied name or anything that is not a plain name.
function settingVerdict(value, reserved) {
  if (typeof value !== "string" || !PLAIN_SETTING.test(value)) return "refuse";
  const name = value.toLowerCase();
  if (DOTTED_SETTING.test(name)) return reserved && !reserved.has(name.split(".")[0]) ? "admit" : "refuse";
  return name.includes(".") || SET_CONFIG_DENYLIST.has(name) || name.startsWith("log_") ? "refuse" : "waivable";
}

// set_config takes the name rule only for a standard literal; any other
// literal kind or a non-literal argument refuses.
function setConfigCall(tokens, index, reserved) {
  if (isSymbol(tokens[index - 1], ".") && identifier(tokens[index - 2]) !== "pg_catalog") return { verdict: "refuse" };
  const argument = tokens[index + 2];
  if (!isSymbol(tokens[index + 1], "(") || argument?.kind !== "string" || !isSymbol(tokens[index + 3], ",")) return { verdict: "refuse" };
  return { verdict: settingVerdict(argument.value, reserved), name: argument.value };
}

// Words that cannot name an unquoted UPDATE target or alias: PostgreSQL
// reserved keywords and plpgsql statement keywords.
const NOT_A_TARGET = new Set(("ALL ANALYSE ANALYZE AND ANY ARRAY AS ASC ASYMMETRIC BEGIN BOTH BY CASE CAST CHECK COLLATE COLUMN "
  + "CONSTRAINT CREATE CURRENT_CATALOG CURRENT_DATE CURRENT_ROLE CURRENT_TIME CURRENT_TIMESTAMP CURRENT_USER DECLARE DEFAULT "
  + "DEFERRABLE DESC DISTINCT DO ELSE ELSIF END EXCEPT EXCEPTION EXECUTE FALSE FETCH FOR FOREACH FOREIGN FROM GRANT GROUP HAVING "
  + "IF IN INITIALLY INTERSECT INTO LATERAL LEADING LIMIT LOCALTIME LOCALTIMESTAMP LOOP NOT NULL OFFSET ON ONLY OR ORDER PLACING "
  + "PRIMARY REFERENCES RETURN RETURNING SELECT SESSION_USER SOME STRICT SYMMETRIC SYSTEM_USER TABLE THEN TO TRAILING TRUE UNION "
  + "UNIQUE USER USING VARIADIC WHEN WHERE WHILE WINDOW WITH").split(" "));
const targetName = (token) => identifier(token) !== null && !NOT_A_TARGET.has(word(token));

// True when the SET at tokens[index] opens the assignment list of an UPDATE:
// `UPDATE [ONLY] name [*] [[AS] alias] SET` or `DO UPDATE SET`.
function updateAssignment(tokens, index) {
  if (word(tokens[index - 1]) === "UPDATE") return true;
  for (let start = index - 2; start >= Math.max(0, index - 8); start -= 1) {
    if (word(tokens[start]) !== "UPDATE") continue;
    let at = start + 1;
    if (word(tokens[at]) === "ONLY") at += 1;
    if (!targetName(tokens[at])) return false;
    at += 1;
    if (isSymbol(tokens[at], ".")) {
      if (!targetName(tokens[at + 1])) return false;
      at += 2;
    }
    if (isSymbol(tokens[at], "*")) at += 1;
    if (word(tokens[at]) === "AS") at += 1;
    if (at < index && targetName(tokens[at])) at += 1;
    return at === index;
  }
  return false;
}

// The setting a SET or RESET statement at tokens[index] names: SET [LOCAL |
// SESSION] name {TO | = | FROM CURRENT}, the keyword forms ROLE, SESSION
// AUTHORIZATION and SCHEMA '<path>', and RESET name. Returns null for any
// other SET, such as an ALTER TABLE ... SET DEFAULT or SET (option) clause,
// and "" for a name the scanner cannot read.
function statementSetting(tokens, index) {
  const reset = word(tokens[index]) === "RESET";
  let at = index + 1;
  let scoped = false;
  if (["LOCAL", "SESSION"].includes(word(tokens[at])) && word(tokens[at + 1]) !== "AUTHORIZATION"
    && ["word", "quoted", "unicode-escape"].includes(tokens[at + 1]?.kind)) {
    at += 1;
    scoped = true;
  }
  if (word(tokens[at]) === "SESSION" && word(tokens[at + 1]) === "AUTHORIZATION") return "session_authorization";
  if (word(tokens[at]) === "ROLE") return "role";
  if (word(tokens[at]) === "SCHEMA" && literalValue(tokens, at + 1) !== null) return "search_path";
  if (tokens[at]?.kind === "unicode-escape") return "";
  const parts = [];
  for (;;) {
    const part = identifier(tokens[at]);
    if (part === null) {
      if (parts.length) return "";
      break;
    }
    parts.push(part);
    at += 1;
    if (!isSymbol(tokens[at], ".")) break;
    at += 1;
  }
  if (!parts.length) return scoped ? "" : null;
  const operator = word(tokens[at]) === "TO" || isSymbol(tokens[at], "=") || word(tokens[at]) === "FROM" && word(tokens[at + 1]) === "CURRENT";
  return reset || scoped || operator ? parts.join(".") : null;
}

// A write to pg_settings is set_config under another name. Only
// UPDATE [pg_catalog.]pg_settings SET setting = ... WHERE name = '<literal>'
// names its setting; every other write returns "". Null when tokens[index]
// is not the target of an UPDATE, INSERT or MERGE.
function settingsTableWrite(tokens, index) {
  if (identifier(tokens[index]) !== "pg_settings") return null;
  const qualified = isSymbol(tokens[index - 1], ".");
  if (qualified && identifier(tokens[index - 2]) !== "pg_catalog") return null;
  let before = qualified ? index - 3 : index - 1;
  if (word(tokens[before]) === "ONLY") before -= 1;
  const verb = word(tokens[before]);
  if (verb === "INTO") return "";
  if (verb !== "UPDATE") return null;
  if (word(tokens[index + 1]) !== "SET" || identifier(tokens[index + 2]) !== "setting" || !isSymbol(tokens[index + 3], "=")) return "";
  let depth = 0;
  let where = -1;
  for (let at = index + 4; at < tokens.length && where < 0; at += 1) {
    if (isSymbol(tokens[at], "(")) depth += 1;
    else if (isSymbol(tokens[at], ")")) depth -= 1;
    else if (depth === 0 && word(tokens[at]) === "WHERE") where = at;
  }
  const rest = where < 0 ? [] : tokens.slice(where + 1).filter((token, at, all) => !(at === all.length - 1 && isSymbol(token, ";")));
  return rest.length === 3 && identifier(rest[0]) === "name" && isSymbol(rest[1], "=") && rest[2].kind === "string" ? rest[2].value : "";
}

// The rule a denied setting change refuses with; changes of role or path keep their own rules.
const settingRule = (name) => ["role", "session_authorization"].includes(name.toLowerCase()) ? "role change"
  : name.toLowerCase() === "search_path" ? "search_path change" : identified("setting change", name);

// Functions that run a query given as text or a cursor: dynamic SQL without an
// EXECUTE token. Never waivable, unlike EXECUTE.
// PostgreSQL 17 core functions that run a query given as text or chosen by a
// runtime cursor, table, schema or database name.
const DYNAMIC_SQL_FUNCTIONS = new Set([
  "query_to_xml", "query_to_xml_and_xmlschema", "query_to_xmlschema", "cursor_to_xml", "cursor_to_xmlschema", "ts_stat", "ts_rewrite",
  "table_to_xml", "table_to_xml_and_xmlschema", "table_to_xmlschema", "schema_to_xml", "schema_to_xml_and_xmlschema", "schema_to_xmlschema",
  "database_to_xml", "database_to_xml_and_xmlschema", "database_to_xmlschema",
]);
const dynamicCall = (tokens, index) => DYNAMIC_SQL_FUNCTIONS.has(identifier(tokens[index])) && isSymbol(tokens[index + 1], "(");

// Routine-level settings besides search_path, by stored name (TimeZone in its
// canonical case). Built-in names take the role-setting value grammar. The
// trigram threshold is a number in [0, 1] and passes only while the restore
// itself creates pg_trgm: a non-superuser may set the name on a routine only
// once the module is loaded, which CREATE EXTENSION does in the apply session
// before the archive stream (measured on PostgreSQL 17, G1C-33). A routine may
// pin client_encoding only to UTF8: the archive is streamed in UTF8 and the
// target database encoding must equal the source's, so the clause restores the
// source behaviour unchanged.
const ROUTINE_SETTINGS = new Map([
  ...["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout", "TimeZone"]
    .map((name) => [name, (value) => settingValueAllowed(name, value)]),
  ["client_encoding", (value) => /^utf-?8$/iu.test(value)],
  ["pg_trgm.similarity_threshold", (value, restoredTrigram) => /^(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+)$/u.test(value) && restoredTrigram],
]);

// `DO` passes only as the action of an INSERT ... ON CONFLICT clause.
const conflictAction = (tokens, index) => ["NOTHING", "UPDATE"].includes(word(tokens[index + 1]))
  && tokens.slice(0, index).some((token, at) => word(token) === "ON" && word(tokens[at + 1]) === "CONFLICT");

export function inspectRoutineBodies(objects, projector, profile, namespaces = [], preinstalledKeys = new Set(), extensions = [],
  { routineExceptions = [], settingPrefixes = null, receipts = [] } = {}) {
  const excludedSchemas = new Set([...profile.excludedSchemas, ...profile.excludedExtensions.flatMap(({ schemas }) => schemas)]);
  const retained = new Set(["pg_catalog", ...objects.filter(({ key: [kind] }) => kind === "schema").map(({ key }) => key[1])]);
  for (const name of namespaces) if (!retained.has(name)) excludedSchemas.add(name);
  const used = new Set();
  const restoredTrigram = extensions.some(({ name }) => name === "pg_trgm")
    && !objects.some(({ key, extension }) => extension === "pg_trgm" && preinstalledKeys.has(JSON.stringify(key)));
  for (const [ordinal, object] of objects.entries()) {
    const { key, definition, extension } = object;
    if (key[0] !== "routine" || extension === "pg_trgm" || stockNativeRoutine(object, preinstalledKeys, extensions)) continue;
    const digest = typeof definition.sql === "string" ? sha256Bytes(definition.sql) : null;
    const reference = identified("routine " + (ordinal + 1), key[1] + "." + key[2] + "(" + key[3] + ")");
    // The rule and body digest let an operator write a reviewed exception without another query.
    const refuse = (rule) => { throw new RestoreFailure("dependency", reference + " " + rule + (digest ? " " + digest : "")); };
    const exception = routineExceptions.findIndex((entry) => equal(entry.key, key) && entry.definitionSha256 === digest);
    const waived = new Set(exception >= 0 ? routineExceptions[exception].waive : []);
    if (exception >= 0) used.add(exception);
    // Escape and Unicode-escape literals are compared after PostgreSQL's decoding.
    const mappedLiteral = (tokens, index) => {
      const value = literalValue(tokens, index);
      if (value === undefined) refuse("undecodable literal");
      return value !== null && projector.mapping.has(value) && projector.mapping.get(value) !== value;
    };
    let upsert = false;
    const placeholders = new Set();
    if (!["sql", "plpgsql"].includes(definition.language) || definition.kind === "a") refuse("language");
    // Routine-level SET clauses: one search_path plus the closed list of ROUTINE_SETTINGS (G1C-33).
    let searchPath = null;
    const routineSettings = [];
    for (const entry of definition.settings ?? []) {
      const [name, value] = [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)];
      if (name === "search_path" && searchPath === null) searchPath = value;
      else if (ROUTINE_SETTINGS.get(name)?.(value, restoredTrigram)) routineSettings.push(name);
      else refuse("settings");
    }
    // pg_get_functiondef renders a SQL-standard body at the start of its own
    // line, after any routine-level SET clauses.
    const body = definition.parsed ? /^(?:BEGIN ATOMIC|RETURN)\b[\s\S]*/mu.exec(definition.sql)?.[0] : definition.body;
    if (body === undefined) refuse("syntax");
    // Argument defaults live in the rendered header, outside the body. A
    // SQL-standard body is the suffix of the rendering; a quoted body is one token.
    const header = sqlTokens(definition.parsed ? definition.sql.slice(0, definition.sql.length - body.length) : definition.sql,
      reference, { complete: false, check: "dependency" }).flat();
    const definer = header.some((token, index) => word(token) === "SECURITY" && word(header[index + 1]) === "DEFINER");
    // pg_temp may close the list (also alone): listed last, temporary objects cannot shadow the pinned schemas.
    const pinnedPath = searchPath !== null && (searchPath === "" || searchPath === '""'
      || searchPath.split(",").every((name, index, all) => /^[a-z_][a-z0-9_]*$/u.test(name.trim())
        && (retained.has(name.trim()) || name.trim() === "pg_temp" && index === all.length - 1)));
    if (!pinnedPath && (searchPath !== null || !definition.parsed) && !profile.routineExceptions.some((entry) =>
      equal(key, entry.key) && searchPath === entry.searchPath && sha256Bytes(definition.sql) === entry.definitionSha256)
      // A definer routine without a pinned path keeps its path-hijack exposure.
      && !(searchPath === null && !definer && waived.has("unpinned-search-path"))) refuse("unpinned search_path");

    if (SEARCH_PATH_MUTATION.test(body)) refuse("search_path change");
    const statements = sqlTokens(body, reference, { complete: false, check: "dependency" });
    for (const tokens of statements) {
      for (const [index, token] of tokens.entries()) {
        const name = identifier(token);
        const keyword = word(token);
        const previous = word(tokens[index - 1]);
        if (excludedSchemas.has(name) && isSymbol(tokens[index + 1], ".")) refuse(identified("excluded schema", name));
        if (keyword === "DO") {
          if (!conflictAction(tokens, index)) refuse("DO");
          upsert = true;
        }
        if (keyword === "EXECUTE" && !waived.has("EXECUTE")) refuse("EXECUTE");
        if (dynamicCall(tokens, index)) refuse("dynamic SQL " + name);
        if (["CALL", "PREPARE", "CREATE"].includes(keyword)) refuse(keyword);
        if (name === "set_config") {
          const call = setConfigCall(tokens, index, settingPrefixes);
          if (call.verdict === "refuse" || call.verdict === "waivable" && !waived.has("set_config")) refuse("set_config");
          if (call.verdict === "admit") placeholders.add(call.name.toLowerCase());
        }
        // SET, RESET, ALTER SYSTEM and pg_settings writes take the set_config
        // name rule: a denied name refuses and no waiver applies.
        const changed = keyword === "RESET" || keyword === "SET" && !updateAssignment(tokens, index)
          ? statementSetting(tokens, index) : settingsTableWrite(tokens, index);
        if (changed === "") refuse(keyword === "SET" || keyword === "RESET" ? "setting change" : "pg_settings write");
        if (changed !== null) {
          const verdict = settingVerdict(changed, settingPrefixes);
          if (verdict === "refuse") refuse(settingRule(changed));
          if (verdict === "admit") placeholders.add(changed.toLowerCase());
        }
        // A column assignment of an UPDATE (`UPDATE t SET role = x`) names a column, not a SET command.
        const command = previous === "RESET" || previous === "SET" && !updateAssignment(tokens, index - 1);
        if (["role", "authorization"].includes(name) && command) refuse("role change");
        if (name?.toLowerCase() === "search_path" && (command
            || ["LOCAL", "SESSION"].includes(previous) && word(tokens[index - 2]) === "SET")
          || name === "all" && ["RESET", "DISCARD"].includes(previous)) refuse("search_path change");
        if (mappedLiteral(tokens, index)) refuse("mapped role literal");
      }
    }
    // The routine's own name precedes the first parenthesis of the rendered header.
    const open = header.findIndex((token) => isSymbol(token, "("));
    const headerCall = header.findIndex((_token, index) => index > open && dynamicCall(header, index));
    if (headerCall >= 0) refuse("dynamic SQL " + identifier(header[headerCall]));
    if (header.some((_token, index) => mappedLiteral(header, index))) refuse("mapped role literal");
    // Admissions without a waiver still print what they let through: names only, never values.
    if (upsert) receipts.push("restore/routine-on-conflict " + JSON.stringify({ key }));
    if (placeholders.size) receipts.push("restore/routine-placeholder " + JSON.stringify({ key, names: [...placeholders].sort() }));
    if (routineSettings.length) receipts.push("restore/routine-setting " + JSON.stringify({ key, names: routineSettings.sort() }));
  }
  for (const [index, entry] of routineExceptions.entries()) {
    if (!used.has(index)) {
      throw new RestoreFailure("dependency", identified("unused routine exception " + (index + 1), entry.key[1] + "." + entry.key[2] + "(" + entry.key[3] + ")"));
    }
    receipts.push("restore/routine-exception " + JSON.stringify({ key: entry.key, waive: entry.waive, reviewRef: entry.reviewRef }));
  }
}

export function createRoleSql(row) {
  const attributes = ROLE_OPTIONS.map(([yes, no, field]) => row[field] ? yes : no);
  return "CREATE ROLE " + quoteIdent(row.name) + " WITH " + attributes.join(" ")
    + " CONNECTION LIMIT " + row.connectionLimit + (row.validUntil === null ? "" : " VALID UNTIL " + literal(row.validUntil)) + ";";
}

export function roleGrantSql(edge, implicit) {
  return "GRANT " + quoteIdent(edge.role) + " TO " + quoteIdent(edge.member)
    + ` WITH ADMIN ${edge.admin ? "TRUE" : "FALSE"}, SET ${edge.set ? "TRUE" : "FALSE"}, INHERIT ${edge.inherit ? "TRUE" : "FALSE"}`
    + (implicit ? "" : " GRANTED BY " + quoteIdent(edge.grantor)) + ";";
}

export function roleRevokeSql(edge, implicit) {
  return "REVOKE " + quoteIdent(edge.role) + " FROM " + quoteIdent(edge.member)
    + (implicit ? "" : " GRANTED BY " + quoteIdent(edge.grantor)) + ";";
}

export function renderSetting({ database, role, name, value }, targetDatabase) {
  const where = database ? " IN DATABASE " + quoteIdent(targetDatabase) : "";
  const subject = role === null ? "ALTER DATABASE " + quoteIdent(targetDatabase) : "ALTER ROLE " + quoteIdent(role) + where;
  const operand = name === "search_path" ? value : literal(value);
  return subject + " SET " + quoteIdent(name) + " TO " + (operand || "''") + ";";
}

export function authorityDigest(authority) {
  return hash(authority);
}

export function orderedMemberships(globals, authoritative) {
  const grammar = globalsParser();
  for (const [ordinal, statement] of globals.entries()) grammar.statement(statement, "statement " + (ordinal + 1));
  const inventory = new Map(authoritative.map((edge) => [membershipKey(edge), edge]));
  return grammar.memberships.map((edge) => {
    const membership = inventory.get(membershipKey(edge));
    if (!equal(membership, edge)) throw new RestoreFailure("globals", "record membership");
    return membership;
  });
}
