import { quoteIdent } from "./public-ci-managed-services.mjs";
import { equal, hash, literal, sortRows } from "./managed-restore-catalog.mjs";
import { sha256Bytes } from "./managed-restore-input.mjs";
import { RestoreFailure } from "./managed-restore-pg.mjs";
import { frameArchive, identifier, readSettingTokens, sqlTokens, word } from "./managed-restore-stream.mjs";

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

export function inspectProfile(catalogue, profile, declarations) {
  const declared = new Set(declarations.targetProvidedExtensions.map(({ extname }) => extname));
  const excludedExtensions = new Map(profile.excludedExtensions.map((entry) => [entry.name, entry.schemas]));
  for (const [ordinal, { name, schema, owner, config, version }] of catalogue.extensions.entries()) {
    const excluded = excludedExtensions.get(name);
    if (excluded?.includes(schema) || declared.has(name)) continue;
    if (config || !(
      name === "plpgsql" && schema === "pg_catalog" ||
      name === "pg_trgm" && profile.pgTrgmVersions.includes(version) && ["public", "extensions"].includes(schema) && owner === profile.databaseOwner
    )) throw new RestoreFailure("profile", "extension " + (ordinal + 1));
  }
  for (const [ordinal, entry] of catalogue.eventTriggers.entries()) {
    if (declared.has(entry.extension)) continue;
    const fingerprint = triggerSignature(entry);
    if (!profile.eventTriggers.some((pin) => pin.definitionSha256 === fingerprint && pin.routineSha256 === sha256Bytes(entry.routineDefinition))) {
      throw new RestoreFailure("profile", "event trigger " + (ordinal + 1));
    }
  }
  for (const [ordinal, role] of catalogue.roles.entries()) {
    if (role.super && role.name !== profile.bootstrapRole
      && !(profile.extensionHostRoles?.includes(role.name) && !role.login
        && profile.roles.some(({ name, action }) => name === role.name && action === "exclude"))) {
      throw new RestoreFailure("profile", "superuser role " + (ordinal + 1));
    }
  }
}

export function projectRoles(roles, profile, document, { admin, bootstrap }) {
  const profileRoles = new Map(profile.roles.map(({ name, action }) => [name, action]));
  const explicit = new Map(document.roles.map((row) => [row.source, row]));
  const mapping = new Map([["pg_database_owner", "pg_database_owner"]]);
  const values = new Set(mapping.values());
  for (const [ordinal, role] of roles.entries()) {
    const { name } = role;
    const entry = explicit.get(name);
    const disposition = entry?.action ?? profileRoles.get(name);
    explicit.delete(name);
    if (!disposition) throw new RestoreFailure("profile", "role " + (ordinal + 1));
    if (name === profile.bootstrapRole) {
      if (!role.bootstrap || !role.super || entry && entry.action !== "exclude") {
        throw new RestoreFailure("profile", "bootstrap role");
      }
      mapping.set(name, null);
      continue;
    }
    if (disposition === "exclude") {
      if (profileRoles.get(name) !== "exclude") throw new RestoreFailure("profile", "role exclusion " + (ordinal + 1));
      mapping.set(name, null);
      continue;
    }
    const target = disposition === "map" ? entry.target : name === profile.databaseOwner ? admin : name;
    if (values.has(target) || target === bootstrap || target.startsWith("pg_") || (name === profile.databaseOwner) !== (target === admin)) {
      throw new RestoreFailure("profile", "role mapping " + (ordinal + 1));
    }
    mapping.set(name, target);
    values.add(target);
  }
  if (explicit.size || !mapping.has(profile.bootstrapRole) || mapping.get(profile.databaseOwner) !== admin) {
    throw new RestoreFailure("profile", "role mapping inventory");
  }
  const role = (name, reference = "retained role reference") => {
    if (name === null) return null;
    const target = mapping.get(name);
    if (!target) throw new RestoreFailure("profile", reference);
    return target;
  };
  const extensionRole = (name, reference) => name === profile.bootstrapRole ? bootstrap : role(name, reference);
  return { mapping, role, extensionRole, bootstrap, roleNames: new Set(mapping.keys()), grantor: (name) => name === profile.bootstrapRole ? bootstrap : role(name, "membership grantor") };
}

function projectMemberships(edges, { role, mapping, grantor }, profile) {
  const memberships = [];
  for (const edge of edges) {
    if (![edge.role, edge.member, edge.grantor].every((principal) => mapping.has(principal))) {
      throw new RestoreFailure("profile", "membership authority");
    }
    if (!mapping.get(edge.role) || !mapping.get(edge.member)) {
      if (!profile.providerMemberships.some((entry) => equal(entry, edge))) throw new RestoreFailure("profile", "excluded membership");
      continue;
    }
    memberships.push({ ...edge, role: role(edge.role), member: role(edge.member), grantor: grantor(edge.grantor) });
  }
  return memberships;
}

export const projectAcl = (acl, principal) => acl && sortRows(acl.map((entry) => ({
  ...entry, grantor: principal(entry.grantor, "ACL grantor"), grantee: principal(entry.grantee, "ACL grantee"),
})));

export function projectAuthority(authority, projector, profile, preinstalledKeys = new Set()) {
  const { role, mapping } = projector;
  const mapAcl = (acl, principal = role) => projectAcl(acl, principal);
  const memberships = projectMemberships(authority.memberships, projector, profile);
  return {
    database: { ...authority.database, owner: role(authority.database.owner, "database owner"), acl: mapAcl(authority.database.acl) },
    roles: sortRows(authority.roles.filter(({ name }) => mapping.get(name)).map((entry) => ({ ...entry, name: role(entry.name) }))),
    memberships: sortRows(memberships),
    settings: sortRows(authority.settings.filter((entry) => entry.role === null || mapping.get(entry.role))
      .map((entry) => ({ ...entry, role: role(entry.role) }))),
    objects: sortRows(authority.objects.map((entry) => {
      if (entry.extension === "pg_trgm" && (entry.owner !== profile.bootstrapRole || entry.explicit)) {
        throw new RestoreFailure("profile", "trusted extension member authority");
      }
      const owner = entry.extension === "pg_trgm"
        ? (name, ref) => name === profile.bootstrapRole ? projector.bootstrap : role(name, ref)
        : preinstalledKeys.has(JSON.stringify(entry.key)) ? projector.extensionRole : role;
      return { ...entry, owner: owner(entry.owner, "retained object owner"), acl: mapAcl(entry.acl, owner),
        subjects: entry.subjects && sortRows(entry.subjects.map((principal) => role(principal, "policy subject"))) };
    })),
    defaults: sortRows(authority.defaults.map((entry) => ({ ...entry, owner: role(entry.owner, "default ACL owner"), acl: mapAcl(entry.acl) }))),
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

function globalsParser() {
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
        role.comment = tokens[5].value;
      } else if (at(0) === "GRANT" && at(2) === "TO") {
        const roleName = nameAt(1);
        const role = roles.get(roleName);
        if (!role) bad();
        const member = nameAt(3);
        const edge = { role: roleName, member, admin: false, inherit: roles.get(member)?.inherit ?? role.inherit, set: true };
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

export async function inspectGlobals(postgres, authority, mapping) {
  const { process, completion } = postgres.child("pg_dumpall", ["-w", "--globals-only", "--no-role-passwords", "--encoding=UTF8"], "source", ["ignore", "pipe", "ignore"]);
  const grammar = globalsParser();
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

// The complete native inventory of stock pgcrypto 1.3 on PostgreSQL 17, by
// signature and C symbol. Every other native routine refuses below.
const PGCRYPTO_NATIVE_ROUTINES = new Map([
  ["digest(text, text)", "pg_digest"], ["digest(bytea, text)", "pg_digest"],
  ["hmac(text, text, text)", "pg_hmac"], ["hmac(bytea, bytea, text)", "pg_hmac"],
  ["crypt(text, text)", "pg_crypt"], ["gen_salt(text)", "pg_gen_salt"], ["gen_salt(text, integer)", "pg_gen_salt_rounds"],
  ["encrypt(bytea, bytea, text)", "pg_encrypt"], ["decrypt(bytea, bytea, text)", "pg_decrypt"],
  ["encrypt_iv(bytea, bytea, bytea, text)", "pg_encrypt_iv"], ["decrypt_iv(bytea, bytea, bytea, text)", "pg_decrypt_iv"],
  ["gen_random_bytes(integer)", "pg_random_bytes"], ["gen_random_uuid()", "pg_random_uuid"],
  ["pgp_sym_encrypt(text, text)", "pgp_sym_encrypt_text"], ["pgp_sym_encrypt(text, text, text)", "pgp_sym_encrypt_text"],
  ["pgp_sym_encrypt_bytea(bytea, text)", "pgp_sym_encrypt_bytea"], ["pgp_sym_encrypt_bytea(bytea, text, text)", "pgp_sym_encrypt_bytea"],
  ["pgp_sym_decrypt(bytea, text)", "pgp_sym_decrypt_text"], ["pgp_sym_decrypt(bytea, text, text)", "pgp_sym_decrypt_text"],
  ["pgp_sym_decrypt_bytea(bytea, text)", "pgp_sym_decrypt_bytea"], ["pgp_sym_decrypt_bytea(bytea, text, text)", "pgp_sym_decrypt_bytea"],
  ["pgp_pub_encrypt(text, bytea)", "pgp_pub_encrypt_text"], ["pgp_pub_encrypt(text, bytea, text)", "pgp_pub_encrypt_text"],
  ["pgp_pub_encrypt_bytea(bytea, bytea)", "pgp_pub_encrypt_bytea"], ["pgp_pub_encrypt_bytea(bytea, bytea, text)", "pgp_pub_encrypt_bytea"],
  ["pgp_pub_decrypt(bytea, bytea)", "pgp_pub_decrypt_text"], ["pgp_pub_decrypt(bytea, bytea, text)", "pgp_pub_decrypt_text"],
  ["pgp_pub_decrypt(bytea, bytea, text, text)", "pgp_pub_decrypt_text"],
  ["pgp_pub_decrypt_bytea(bytea, bytea)", "pgp_pub_decrypt_bytea"], ["pgp_pub_decrypt_bytea(bytea, bytea, text)", "pgp_pub_decrypt_bytea"],
  ["pgp_pub_decrypt_bytea(bytea, bytea, text, text)", "pgp_pub_decrypt_bytea"],
  ["pgp_key_id(bytea)", "pgp_key_id_w"], ["armor(bytea)", "pg_armor"], ["armor(bytea, text[], text[])", "pg_armor"],
  ["dearmor(text)", "pg_dearmor"], ["pgp_armor_headers(text)", "pgp_armor_headers"],
]);

const stockNativeRoutine = ({ key, definition, extension }, preinstalledKeys) => {
  const symbol = extension === "pgcrypto" && PGCRYPTO_NATIVE_ROUTINES.get(key[2] + "(" + key[3] + ")");
  return Boolean(symbol) && preinstalledKeys.has(JSON.stringify(key)) && definition.language === "c" && definition.kind === "f"
    && definition.settings === null && definition.body === symbol
    && definition.sql.endsWith("\nAS '$libdir/pgcrypto', $function$" + symbol + "$function$\n");
};

export function inspectRoutineBodies(objects, projector, profile, namespaces = [], preinstalledKeys = new Set()) {
  const excludedSchemas = new Set([...profile.excludedSchemas, ...profile.excludedExtensions.flatMap(({ schemas }) => schemas)]);
  const retained = new Set(["pg_catalog", ...objects.filter(({ key: [kind] }) => kind === "schema").map(({ key }) => key[1])]);
  for (const name of namespaces) if (!retained.has(name)) excludedSchemas.add(name);
  for (const [ordinal, object] of objects.entries()) {
    const { key, definition, extension } = object;
    if (key[0] !== "routine" || extension === "pg_trgm" || stockNativeRoutine(object, preinstalledKeys)) continue;
    const reference = "routine " + (ordinal + 1);
    const refuse = () => { throw new RestoreFailure("dependency", reference); };
    const mappedLiteral = (token) => ["string", "escape-string", "dollar-string"].includes(token.kind)
      && projector.mapping.has(token.value) && projector.mapping.get(token.value) !== token.value;
    if (!["sql", "plpgsql"].includes(definition.language) || definition.kind === "a") refuse();
    const settings = definition.settings ?? [];
    const searchPath = settings[0]?.startsWith("search_path=") ? settings[0].slice("search_path=".length) : null;
    if (settings.length > 1 || settings.length && searchPath === null) refuse();
    const pinnedPath = searchPath !== null && (searchPath === "" || searchPath === '""'
      || searchPath.split(",").every((name) => retained.has(name.trim()) && /^[a-z_][a-z0-9_]*$/u.test(name.trim())));
    if (!pinnedPath && (searchPath !== null || !definition.parsed) && !profile.routineExceptions.some((entry) =>
      equal(key, entry.key) && searchPath === entry.searchPath && sha256Bytes(definition.sql) === entry.definitionSha256)) refuse();

    // pg_get_functiondef renders a SQL-standard body at the start of its own
    // line, after any routine-level SET clauses.
    const body = definition.parsed ? /^(?:BEGIN ATOMIC|RETURN)\b[\s\S]*/mu.exec(definition.sql)?.[0] : definition.body;
    if (body === undefined) refuse();
    if (SEARCH_PATH_MUTATION.test(body)) refuse();
    const statements = sqlTokens(body, reference, { complete: false, check: "dependency" });
    for (const tokens of statements) {
      for (const [index, token] of tokens.entries()) {
        const name = identifier(token);
        const previous = word(tokens[index - 1]);
        if (excludedSchemas.has(name) && tokens[index + 1]?.value === "."
          || ["DO", "EXECUTE", "CALL", "PREPARE"].includes(word(token)) || name === "set_config"
          || word(token) === "CREATE"
          || ["role", "authorization"].includes(name) && ["SET", "RESET"].includes(previous)
          || name?.toLowerCase() === "search_path" && (["SET", "RESET"].includes(previous)
            || ["LOCAL", "SESSION"].includes(previous) && word(tokens[index - 2]) === "SET")
          || name === "all" && ["RESET", "DISCARD"].includes(previous)) refuse();
        if (mappedLiteral(token)) refuse();
      }
    }
    // Argument defaults live in the rendered header, outside the body. A
    // SQL-standard body is the suffix of the rendering; a quoted body is one token.
    const header = definition.parsed ? definition.sql.slice(0, definition.sql.length - body.length) : definition.sql;
    if (sqlTokens(header, reference, { complete: false, check: "dependency" }).flat().some(mappedLiteral)) refuse();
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
