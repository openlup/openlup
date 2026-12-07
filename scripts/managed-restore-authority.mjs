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

export function proveFenceDelta(before, after, delta, databaseName) {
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

export function inspectProfile(catalogue, profile) {
  const excludedExtensions = new Map(profile.excludedExtensions.map((entry) => [entry.name, entry.schemas]));
  for (const [ordinal, { name, schema, owner, config }] of catalogue.extensions.entries()) {
    const excluded = excludedExtensions.get(name);
    if (excluded?.includes(schema)) continue;
    if (config || !(
      name === "plpgsql" && schema === "pg_catalog" ||
      name === "pg_trgm" && ["public", "extensions"].includes(schema) && owner === profile.databaseOwner
    )) throw new RestoreFailure("profile", "extension " + (ordinal + 1));
  }
  for (const [ordinal, entry] of catalogue.eventTriggers.entries()) {
    const fingerprint = triggerSignature(entry);
    if (!profile.eventTriggers.some(({ definitionSha256 }) => definitionSha256 === fingerprint)) {
      throw new RestoreFailure("profile", "event trigger " + (ordinal + 1));
    }
  }
  for (const [ordinal, role] of catalogue.roles.entries()) {
    if (role.super && role.name !== profile.bootstrapRole) throw new RestoreFailure("profile", "superuser role " + (ordinal + 1));
  }
}

export function projectRoles(roles, options, profile, document, { admin, bootstrap }) {
  const profileRoles = new Map(profile.roles.map(({ name, action }) => [name, action]));
  const explicit = new Map(document.roles.map((row) => [row.source, row]));
  const extra = new Set(options.adopterRoles);
  const mapping = new Map([["pg_database_owner", "pg_database_owner"]]);
  const values = new Set(mapping.values());
  for (const [ordinal, role] of roles.entries()) {
    const { name } = role;
    const entry = explicit.get(name);
    const disposition = entry?.action ?? profileRoles.get(name) ?? (extra.has(name) ? "preserve" : null);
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
  return { mapping, role, roleNames: new Set(mapping.keys()), grantor: (name) => name === profile.bootstrapRole ? bootstrap : role(name, "membership grantor") };
}

export function projectAuthority(authority, projector, profile) {
  const { role, mapping, grantor } = projector;
  const mapAcl = (acl) => acl && sortRows(acl.map((entry) => ({ ...entry, grantor: role(entry.grantor, "ACL grantor"), grantee: role(entry.grantee, "ACL grantee") })));
  const memberships = [];
  for (const edge of authority.memberships) {
    if (![edge.role, edge.member, edge.grantor].every((principal) => mapping.has(principal))) {
      throw new RestoreFailure("profile", "membership authority");
    }
    if (!mapping.get(edge.role) || !mapping.get(edge.member)) {
      if (!profile.providerMemberships.some((entry) => equal(entry, edge))) throw new RestoreFailure("profile", "excluded membership");
      continue;
    }
    memberships.push({ ...edge, role: role(edge.role), member: role(edge.member), grantor: grantor(edge.grantor) });
  }
  return {
    database: { ...authority.database, owner: role(authority.database.owner, "database owner"), acl: mapAcl(authority.database.acl) },
    roles: sortRows(authority.roles.filter(({ name }) => mapping.get(name)).map((entry) => ({ ...entry, name: role(entry.name) }))),
    memberships: sortRows(memberships),
    settings: sortRows(authority.settings.filter((entry) => entry.role === null || mapping.get(entry.role))
      .map((entry) => ({ ...entry, role: role(entry.role) }))),
    objects: sortRows(authority.objects.map((entry) => ({ ...entry, owner: role(entry.owner, "retained object owner"), acl: mapAcl(entry.acl),
      subjects: entry.subjects && sortRows(entry.subjects.map((principal) => role(principal, "policy subject"))) }))),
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

export function inspectRoutineBodies(objects, projector, profile) {
  const excludedSchemas = new Set([...profile.excludedSchemas, ...profile.excludedExtensions.flatMap(({ schemas }) => schemas)]);
  const resolvedSchemas = new Set(["pg_catalog", "pg_temp", ...objects.filter(({ key: [kind] }) => kind === "schema").map(({ key }) => key[1])]);
  for (const [ordinal, { key, definition, extension }] of objects.entries()) {
    if (key[0] !== "routine" || extension === "pg_trgm") continue;
    const reference = "routine " + (ordinal + 1);
    if (!["sql", "plpgsql"].includes(definition.language) || definition.kind === "a") {
      throw new RestoreFailure("dependency", reference);
    }
    const inspect = (sql, depth) => {
      if (depth > 8) throw new RestoreFailure("dependency", reference);
      const statements = sqlTokens(sql, reference, { complete: false, check: "dependency" });
      for (const tokens of statements) {
        for (const [index, token] of tokens.entries()) {
          if (token.kind === "dollar-string") {
            // Nested strings have no execution authority unless passed to an
            // executable body or along a dynamic execution path.
            if (["DO", "AS"].includes(word(tokens[index - 1]))) inspect(token.value, depth + 1);
            continue;
          }
          const name = identifier(token);
          if (excludedSchemas.has(name) && tokens[index + 1]?.value === ".") {
            throw new RestoreFailure("dependency", reference);
          }
          if (["DO", "EXECUTE", "CALL", "PREPARE"].includes(word(token))) {
            throw new RestoreFailure("dependency", reference);
          }
          const projected = projector.mapping.get(name);
          if (projected !== undefined && projected !== name && ["ROLE", "AUTHORIZATION"].includes(word(tokens[index - 1]))) {
            throw new RestoreFailure("dependency", reference);
          }
          if (token.kind === "string" && projector.mapping.has(token.value)
            && projector.mapping.get(token.value) !== token.value
            && tokens.slice(index + 1, index + 4).some((next) => word(next) === "REGROLE")) {
            throw new RestoreFailure("dependency", reference);
          }
        }
      }
    };
    for (const setting of definition.settings ?? []) {
      if (!setting.startsWith("search_path=")) throw new RestoreFailure("dependency", reference);
      const path = setting.slice("search_path=".length).split(",").map((name) => name.trim());
      if (!(path.length === 1 && (path[0] === "" || path[0] === '\"\"'))
        && path.some((name, index) => !resolvedSchemas.has(name) || name === "pg_temp" && index !== path.length - 1)) {
        throw new RestoreFailure("dependency", reference);
      }
    }
    inspect(definition.body || definition.sql, 0);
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
