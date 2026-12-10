import { createReadStream } from "node:fs";
import { tokenizeSecurityDefinerStatements } from "./migrations/security-definer.ts";
import { extractAclRoles, quoteIdent } from "./public-ci-managed-services.mjs";
import { identified, RestoreFailure } from "./managed-restore-pg.mjs";
import { equal, literal, PRIVILEGES, qualified, trigramGrantOption } from "./managed-restore-catalog.mjs";

const MAX_STATEMENT = 8 * 1024 * 1024;
export const identifier = (token) => token?.kind === "word" ? token.value.toLowerCase() : token?.kind === "quoted" ? token.value : null;
export const word = (token) => token?.kind === "word" ? token.value.toUpperCase() : null;
const symbol = (token, value) => token?.kind === "symbol" && token.value === value;
const isString = (token) => token?.kind === "string" || token?.kind === "escape-string";
const cleanTokens = (tokens) => tokens.map(({ kind, value }) =>
  [kind, kind === "word" ? value.toLowerCase() : value]);
const matchesSql = (tokens, sql, ref) => typeof sql === "string"
  && equal(cleanTokens(tokens), cleanTokens(sqlTokens(sql, ref, { complete: false }).flat()));

// PostgreSQL decodes escape (E'') and Unicode-escape (U&'') literals before
// any comparison sees them. Each decoder returns undefined for an escape
// PostgreSQL rejects: a malformed or out-of-range code point, an unpaired
// surrogate, a NUL character or bytes that are not valid UTF-8.
const ESCAPES = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
const validCodePoint = (value) => value > 0 && value <= 0x10ffff && (value < 0xd800 || value > 0xdfff);
const charAt = (text, index) => String.fromCodePoint(text.codePointAt(index));
const surrogatePair = (high, low) => 0x10000 + ((high - 0xd800) << 10) + (low - 0xdc00);

export function decodeEscapeString(raw) {
  if (typeof raw !== "string") return undefined;
  const bytes = [];
  const append = (text) => bytes.push(...Buffer.from(text, "utf8"));
  for (let index = 0; index < raw.length;) {
    if (raw[index] !== "\\") {
      const ch = charAt(raw, index);
      append(ch);
      index += ch.length;
      continue;
    }
    const rest = raw.slice(index + 1);
    const octal = /^[0-7]{1,3}/u.exec(rest)?.[0];
    const hex = /^x([0-9A-Fa-f]{1,2})/u.exec(rest);
    const unicode = /^(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/u.exec(rest);
    if (octal) {
      bytes.push(Number.parseInt(octal, 8) & 0xff);
      index += 1 + octal.length;
    } else if (hex) {
      bytes.push(Number.parseInt(hex[1], 16));
      index += 1 + hex[0].length;
    } else if (unicode) {
      let value = Number.parseInt(unicode[1] ?? unicode[2], 16);
      index += 1 + unicode[0].length;
      if (value >= 0xd800 && value <= 0xdbff) {
        const low = /^\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8}))/u.exec(raw.slice(index));
        const second = low ? Number.parseInt(low[1] ?? low[2], 16) : -1;
        if (second < 0xdc00 || second > 0xdfff) return undefined;
        value = surrogatePair(value, second);
        index += low[0].length;
      }
      if (!validCodePoint(value)) return undefined;
      append(String.fromCodePoint(value));
    } else if (!rest.length || rest[0] === "u" || rest[0] === "U") {
      return undefined;
    } else {
      const ch = charAt(rest, 0);
      append(ESCAPES[ch] ?? ch);
      index += 1 + ch.length;
    }
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
    return text.includes("\0") ? undefined : text;
  } catch {
    return undefined;
  }
}

export function decodeUnicodeEscape(raw, escape = "\\") {
  if (typeof raw !== "string") return undefined;
  let text = "";
  let high = null;
  for (let index = 0; index < raw.length;) {
    const ch = charAt(raw, index);
    if (ch !== escape || raw[index + 1] === escape) {
      if (high !== null) return undefined;
      text += ch;
      index += ch === escape ? 2 : ch.length;
      continue;
    }
    const code = /^(?:\+([0-9A-Fa-f]{6})|([0-9A-Fa-f]{4}))/u.exec(raw.slice(index + 1));
    if (!code) return undefined;
    const value = Number.parseInt(code[1] ?? code[2], 16);
    index += 1 + code[0].length;
    if (high !== null) {
      if (value < 0xdc00 || value > 0xdfff) return undefined;
      text += String.fromCodePoint(surrogatePair(high, value));
      high = null;
    } else if (value >= 0xd800 && value <= 0xdbff) {
      high = value;
    } else if (validCodePoint(value)) {
      text += String.fromCodePoint(value);
    } else {
      return undefined;
    }
  }
  return high === null ? text : undefined;
}

// The value PostgreSQL gives the literal at tokens[index]: null when the token
// is not a literal, undefined when its escapes cannot be decoded.
export function literalValue(tokens, index) {
  const token = tokens[index];
  if (token?.kind === "string" || token?.kind === "dollar-string") return token.value;
  if (token?.kind === "escape-string") return decodeEscapeString(token.raw);
  if (token?.kind !== "unicode-escape") return null;
  let escape = "\\";
  if (word(tokens[index + 1]) === "UESCAPE") {
    if (!uescapeMarker(tokens[index + 2])) return undefined;
    escape = tokens[index + 2].value;
  }
  return decodeUnicodeEscape(token.raw, escape);
}

// PostgreSQL's UESCAPE marker: one printable byte that is not a hex digit, +, a quote or whitespace.
const uescapeMarker = (marker) => marker?.kind === "string" && /^[\x21-\x7e]$/u.test(marker.value)
  && !/^[0-9A-Fa-f+'"]$/u.test(marker.value);

// A Unicode-escaped quoted identifier (U&"...", optionally with UESCAPE) names
// the same object as its decoded quoted form, so it is folded into one quoted
// token before any rule reads it. One PostgreSQL would reject refuses.
function foldUnicodeIdentifiers(tokens, check, reference) {
  const folded = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.kind !== "unicode-escape" || !token.identifier) {
      folded.push(token);
      continue;
    }
    let escape = "\\";
    let end = token.end;
    if (word(tokens[index + 1]) === "UESCAPE") {
      if (!uescapeMarker(tokens[index + 2])) throw new RestoreFailure(check, reference + " undecodable identifier");
      escape = tokens[index + 2].value;
      end = tokens[index + 2].end;
      index += 2;
    }
    const value = decodeUnicodeEscape(token.raw, escape);
    if (!value) throw new RestoreFailure(check, reference + " undecodable identifier");
    folded.push({ kind: "quoted", value, start: token.start, end });
  }
  return folded;
}

export function sqlTokens(text, reference, { complete = true, check = "stream" } = {}) {
  let statements;
  try {
    statements = tokenizeSecurityDefinerStatements(text, undefined, { requireComplete: complete });
  } catch {
    throw new RestoreFailure(check, reference);
  }
  return statements.map((tokens) => foldUnicodeIdentifiers(tokens, check, reference));
}

function nameAt(tokens, index) {
  const first = identifier(tokens[index]);
  if (first === null) return null;
  if (!symbol(tokens[index + 1], ".")) return { name: first, schema: null, end: index + 1 };
  const second = identifier(tokens[index + 2]);
  return second === null ? null : { schema: first, name: second, end: index + 3 };
}

function seekTopLevel(tokens, start, choices) {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (symbol(tokens[index], "(")) depth += 1;
    else if (symbol(tokens[index], ")")) depth -= 1;
    else if (depth === 0 && choices.includes(word(tokens[index]))) return index;
  }
  return -1;
}

const PROLOGUE = new Set([
  "SET statement_timeout = 0;", "SET lock_timeout = 0;", "SET idle_in_transaction_session_timeout = 0;",
  "SET transaction_timeout = 0;", "SET client_encoding = 'UTF8';", "SET standard_conforming_strings = on;",
  "SELECT pg_catalog.set_config('search_path', '', false);", "SET check_function_bodies = false;",
  "SET xmloption = content;", "SET client_min_messages = warning;", "SET row_security = off;",
  "SET default_tablespace = '';", "SET default_table_access_method = heap;",
]);
const SESSION_RESETS = new Set(["RESET SESSION AUTHORIZATION;", "RESET ROLE;", "SET SESSION AUTHORIZATION DEFAULT;"]);
const KINDS = new Map([
  ["SCHEMA", ["schema"]], ["TABLE", ["r", "p", "v", "m"]], ["MATERIALIZED VIEW", ["m"]],
  ["VIEW", ["v"]], ["SEQUENCE", ["S"]], ["FUNCTION", ["routine"]], ["PROCEDURE", ["routine"]],
  ["TYPE", ["type"]], ["DOMAIN", ["type"]], ["INDEX", ["i", "I"]],
]);
const COLUMN_IDENTIFIER = /^[a-z_][a-z0-9_$]*$/u;

// A single literal is the value itself, except for search_path. A literal
// list (pg_dumpall's form for any list-valued setting) is rendered the way
// PostgreSQL stores it, so the catalogue overlap comparison stays exact.
export function readSettingTokens(name, tokens, reference, check) {
  if (!tokens.length || !isString(tokens[0])) throw new RestoreFailure(check, reference);
  const decoded = (index) => literalValue(tokens, index) ?? (() => { throw new RestoreFailure(check, reference); })();
  if (name !== "search_path" && tokens.length === 1) return decoded(0);
  const values = [];
  for (let index = 0; index < tokens.length; index += 2) {
    if (!isString(tokens[index]) || index > 0 && !symbol(tokens[index - 1], ",")) throw new RestoreFailure(check, reference);
    const value = decoded(index);
    values.push(COLUMN_IDENTIFIER.test(value) ? value : quoteIdent(value));
  }
  if (tokens.length % 2 !== 1) throw new RestoreFailure(check, reference);
  return values.join(", ");
}

function checkClientTokens(tokens, refuse) {
  tokens.forEach((token, index) => {
    if (symbol(token, "\\") || token.kind === "unicode-escape") refuse();
    if (symbol(token, ":") && !symbol(tokens[index - 1], ":") && !symbol(tokens[index + 1], ":")) refuse();
  });
}

const PART_KINDS = new Set(["constraint", "policy", "trigger", "rule"]);
function kindAt(tokens, index) {
  if (word(tokens[index]) === "MATERIALIZED" && word(tokens[index + 1]) === "VIEW") return ["MATERIALIZED VIEW", index + 2];
  return [word(tokens[index]), index + 1];
}

const DEFAULT_FAMILIES = new Map([
  ["TABLES", ["r", "table"]], ["SEQUENCES", ["S", "sequence"]], ["FUNCTIONS", ["f", "function"]],
  ["ROUTINES", ["f", "function"]], ["TYPES", ["T", "type"]], ["SCHEMAS", ["n", "schema"]],
]);
const ACL_KINDS = new Map([
  ["TABLE", "table"], ["SEQUENCE", "sequence"], ["SCHEMA", "schema"], ["TYPE", "type"],
  ["FUNCTION", "function"], ["PROCEDURE", "function"],
]);
const ACL_PROOF_FAMILIES = new Map([
  ["TABLE", ["pg_class", "relacl", "relowner", "r", "regclass", ["SELECT", "INSERT", "UPDATE", "DELETE", "REFERENCES", "TRIGGER", "TRUNCATE", "MAINTAIN"]]],
  ["SEQUENCE", ["pg_class", "relacl", "relowner", "s", "regclass", ["SELECT", "UPDATE", "USAGE"]]],
  ["SCHEMA", ["pg_namespace", "nspacl", "nspowner", "n", "regnamespace", ["CREATE", "USAGE"]]],
  ["TYPE", ["pg_type", "typacl", "typowner", "T", "regtype", ["USAGE"]]],
]);

function verifiedImplicitAcl({ statement, kind, operand, privilege, grantee, grantor, grant, grantOption, optionOnly }) {
  const [catalogue, acl, owner, defaultType, regtype, privileges] = ACL_PROOF_FAMILIES.get(kind) ?? [];
  if (!privileges?.includes(privilege)) throw new RestoreFailure("envelope", "implicit ACL form");
  const objectName = kind === "SCHEMA" ? quoteIdent(operand.name) : qualified(operand.schema, operand.name);
  const granteeSql = grantee === null ? "0::oid" : literal(quoteIdent(grantee)) + "::regrole";
  const lookup = `FROM pg_catalog.${catalogue} o
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(o.${acl},pg_catalog.acldefault('${defaultType}',o.${owner}))) a
    WHERE o.oid=${literal(objectName)}::${regtype} AND a.grantor=(SELECT oid FROM pg_catalog.pg_roles WHERE rolname=current_user)
      AND a.grantee=${granteeSql} AND a.privilege_type=${literal(privilege)}`;
  const expected = grant ? `coalesce(prior,false) OR ${grantOption ? "true" : "false"}` : optionOnly ? "false" : "NULL";
  const body = `
    DECLARE prior boolean; actual boolean;
    BEGIN
      IF current_user <> ${literal(grantor)} THEN RAISE EXCEPTION 'restore ACL execution scope'; END IF;
      SELECT a.is_grantable INTO prior ${lookup};
      ${grant ? "" : "IF prior IS NULL THEN RAISE EXCEPTION 'restore ACL revoke baseline'; END IF;"}
      EXECUTE ${literal(statement)};
      SELECT a.is_grantable INTO actual ${lookup};
      IF actual IS DISTINCT FROM (${expected}) THEN RAISE EXCEPTION 'restore ACL grantor readback'; END IF;
    END`;
  return "DO " + literal(body) + ";";
}

// Archive SQL is checked once before writes and again when it is consumed.
// Mutation permissions and role rewrites come from the same inventory both times.
export function archiveGrammar({ objects, defaults = [], extensions, projectRole, targetProfile, stripGrantor, data,
  preinstalledKeys = new Set(), declaredNames = new Set(), admin, dropGrantee = () => false, bootstrapRole = null, translated = new Map() }) {
  const inventory = new Map();
  for (const entry of objects) {
    const key = JSON.stringify(entry.key.slice(0, 3));
    const entries = inventory.get(key) ?? [];
    entries.push(entry);
    inventory.set(key, entries);
  }
  const lookup = (kind, schema, name) => inventory.get(JSON.stringify([kind, schema, name])) ?? [];
  const find = (kinds, operand) => operand ? kinds.flatMap((kind) =>
    lookup(kind, kind === "schema" ? operand.name : operand.schema, operand.name)).find(Boolean) : undefined;
  let grantContext = null;
  let seenDefinition = false;
  return {
    finish(refuse) { if (grantContext !== null) refuse(); },
    statement(text, reference) {
      const statements = sqlTokens(text, reference);
      const tokens = statements[0] ?? [];
      // The statement kind and operand name the refusal; values never do.
      // A CREATE TABLE refusal also names its failing clause (G1C-38).
      const refuse = (clause) => {
        const identity = statementIdentity(tokens);
        throw new RestoreFailure("stream", identified(reference, identity && clause ? identity + " " + clause : identity));
      };
      if (statements.length !== 1 || !symbol(statements[0].at(-1), ";")) refuse();
      checkClientTokens(tokens, refuse);
      const exact = text.slice(tokens[0].start, tokens.at(-1).end);
      const initial = word(tokens[0]);
      const edits = [];
      // A translated schema's ACL names the provider owner where the source names the bootstrap role (G1C-19).
      let mapRole = projectRole;
      const role = (index, subject = false) => {
        const token = tokens[index];
        if (subject && word(token) === "PUBLIC") return null;
        const source = identifier(token);
        if (source === null) refuse();
        const target = mapRole(source);
        if (!target) refuse();
        if (target !== source) edits.push([token.start, token.end, quoteIdent(target)]);
        return target;
      };
      const object = (kinds, index, mode) => {
        const operand = nameAt(tokens, index);
        let entry = find(kinds, operand);
        if (!entry || kinds.includes("schema") && operand.schema !== null) refuse();
        if (kinds.includes("routine")) {
          const close = closeParen(tokens, operand.end);
          if (close < 0) refuse();
          const args = tokens.slice(operand.end + 1, close);
          entry = lookup("routine", operand.schema, operand.name).find(({ key, definition }) =>
            (mode.kind === "PROCEDURE" ? definition.kind === "p" : ["f", "w"].includes(definition.kind))
            && (mode.create ? [definition.arguments] : [key[3], definition.identityArguments])
              .some((signature) => matchesSql(args, signature, reference)));
          if (!entry) refuse();
          operand.end = close + 1;
        }
        return { ...operand, entry };
      };
      const part = (kind, operand, name) => lookup(kind, operand.schema, operand.name).find(({ key }) => key[3] === name);
      // `unprojected(name)` names grantees that are read but never projected.
      const roleList = (start, end, unprojected = () => false) => {
        if (start >= end || (end - start) % 2 !== 1) refuse();
        const subjects = [];
        for (let index = start; index < end; index += 2) {
          if (index > start && !symbol(tokens[index - 1], ",")) refuse();
          const name = word(tokens[index]) === "PUBLIC" ? null : identifier(tokens[index]);
          subjects.push(name);
          if (!unprojected(name)) role(index, true);
        }
        return subjects;
      };
      const namedPart = (kind, partIndex, relationIndex) => {
        const operand = object(KINDS.get("TABLE"), relationIndex);
        const row = part(kind, operand, identifier(tokens[partIndex]));
        if (!row) refuse();
        return { ...operand, part: row };
      };
      if (PROLOGUE.has(exact)) {
        if (grantContext || (seenDefinition && !exact.startsWith("SET default_"))) refuse();
        return { sql: text };
      }
      if (SESSION_RESETS.has(exact)) {
        if (grantContext === null || !grantContext.used) refuse();
        grantContext = null;
        return { sql: text.slice(0, tokens[0].start) + "RESET ROLE;" };
      }
      if (initial === "SET") {
        const index = word(tokens[1]) === "SESSION" && word(tokens[2]) === "AUTHORIZATION" ? 3 : word(tokens[1]) === "ROLE" ? 2 : -1;
        if (index < 0 || tokens.length !== index + 2 || grantContext !== null) refuse();
        grantContext = { source: identifier(tokens[index]), role: role(index), used: false };
        return { sql: text.slice(0, tokens[0].start) + "SET ROLE " + quoteIdent(grantContext.role) + ";" };
      }
      seenDefinition = true;
      const defaultGrant = initial === "ALTER" && word(tokens[1]) === "DEFAULT" && word(tokens[2]) === "PRIVILEGES";
      const acl = defaultGrant || initial === "GRANT" || initial === "REVOKE";
      if (grantContext && !acl) refuse();
      let copy = false;
      let implicitAcl = null;
      let skip = false;
      if (acl) {
        const op = defaultGrant ? seekTopLevel(tokens, 3, ["GRANT", "REVOKE"]) : 0;
        if (op < 0) refuse();
        const on = seekTopLevel(tokens, op + 1, ["ON"]);
        const to = seekTopLevel(tokens, on + 1, [word(tokens[op]) === "GRANT" ? "TO" : "FROM"]);
        if (on <= op || to <= on) refuse();
        let aclKind;
        let operand;
        let entry;
        let family;
        let bootstrapDefault = false;
        if (defaultGrant) {
          let index = 3;
          let owner = grantContext?.source;
          if (word(tokens[index]) === "FOR" && ["ROLE", "USER"].includes(word(tokens[index + 1]))) {
            owner = identifier(tokens[index + 2]);
            // A bootstrap-owned default ACL row is not restored (G1C-18).
            bootstrapDefault = owner !== null && owner === bootstrapRole && !grantContext;
            if (!bootstrapDefault) role(index + 2);
            index += 3;
          }
          let schema = null;
          if (word(tokens[index]) === "IN" && word(tokens[index + 1]) === "SCHEMA") {
            const scope = object(["schema"], index + 2);
            schema = scope.name;
            index = scope.end;
          }
          const [kind, group] = DEFAULT_FAMILIES.get(word(tokens[on + 1])) ?? [];
          family = group;
          entry = defaults.find((row) => row.kind === kind && row.schema === schema && row.owner === owner);
          if (!entry || index !== op || to !== on + 2) refuse();
        } else {
          const [kind, index] = kindAt(tokens, on + 1);
          aclKind = ACL_KINDS.has(kind) ? kind : "TABLE";
          family = ACL_KINDS.get(aclKind);
          operand = object(KINDS.get(aclKind), aclKind === kind ? index : on + 1, { kind: aclKind });
          entry = operand.entry;
          if (operand.end !== to) refuse();
          if (entry.key[0] === "schema" && translated.has(entry.key[1])) {
            const owner = translated.get(entry.key[1]);
            mapRole = (name) => projectRole(name === bootstrapRole ? owner : name);
          }
        }
        const grant = word(tokens[op]) === "GRANT";
        const optionOnly = !grant && word(tokens[op + 1]) === "GRANT";
        if (optionOnly && tokens.slice(op + 1, op + 4).map(word).join(" ") !== "GRANT OPTION FOR") refuse();
        const tail = seekTopLevel(tokens, to + 1, ["WITH", "GRANTED"]);
        const grantees = roleList(to + 1, tail < 0 ? tokens.length - 1 : tail, (name) => bootstrapDefault || dropGrantee(name));
        // Grants to dropped provider grantees render empty; a list mixing them with others refuses (G1C-17).
        const droppedGrantees = grantees.filter((name) => dropGrantee(name)).length;
        if (droppedGrantees && droppedGrantees !== grantees.length) refuse();
        if (droppedGrantees || bootstrapDefault) skip = true;
        let end = tail < 0 ? tokens.length - 1 : tail;
        const grantOption = grant && tokens.slice(end, end + 3).map(word).join(" ") === "WITH GRANT OPTION";
        if (grantOption) end += 3;
        const by = end;
        const explicit = word(tokens[by]) === "GRANTED" && word(tokens[by + 1]) === "BY";
        const sourceGrantor = explicit ? identifier(tokens[by + 2]) : grantContext?.source ?? entry.owner;
        if (explicit) end += 3;
        if (end !== tokens.length - 1 || !sourceGrantor) refuse();
        const targetGrantor = explicit && !skip ? role(by + 2) : null;
        // compareDeclaredTarget requires a preinstalled member's target ACL to equal the projected
        // source ACL before writes, so a statement only its host grantor could replay changes nothing.
        if (!defaultGrant && preinstalledKeys.has(JSON.stringify(entry.key)) && projectRole(sourceGrantor) !== admin) skip = true;
        const strip = explicit && targetProfile === "cloudsql" && stripGrantor(sourceGrantor, targetGrantor, grantContext?.role);
        if (grantContext && grantContext.source !== sourceGrantor) refuse();
        let privilegeCount = 0;
        for (let index = op + (optionOnly ? 4 : 1); index < on;) {
          const privilege = word(tokens[index++]);
          let rows = [entry];
          let privileges = PRIVILEGES.get(family);
          if (symbol(tokens[index], "(")) {
            if (family !== "table" || defaultGrant) refuse();
            const close = closeParen(tokens, index);
            if (close < 0 || close >= on || (close - index) % 2 !== 0) refuse();
            rows = [];
            for (let field = index + 1; field < close; field += 2) {
              if (field > index + 1 && !symbol(tokens[field - 1], ",")) refuse();
              const column = part("column", operand, identifier(tokens[field]));
              if (!column || rows.includes(column)) refuse();
              rows.push(column);
            }
            index = close + 1;
            privileges = PRIVILEGES.get("column");
          }
          if (privilege !== "ALL" && !privileges.includes(privilege)) refuse();
          privilegeCount += 1;
          for (const row of rows) {
            for (const grantee of grantees) {
              const matches = (acl, name, option) => acl.some((item) => item.grantor === sourceGrantor
                && item.grantee === grantee && (!name || item.privilege === name)
                && (option === undefined || item.grantOption === option));
              const final = row.acl ?? [];
              const initial = row.initialAcl ?? [];
              const admissible = grant ? (privilege === "ALL" ? privileges : [privilege]).every((name) =>
                matches(final, name, grantOption) || matches(initial, name, grantOption))
                : matches([...initial, ...final], privilege === "ALL" ? null : privilege, optionOnly ? true : undefined);
              if (!admissible) refuse();
            }
          }
          if (strip) {
            if (defaultGrant || rows[0] !== entry || grantees.length !== 1 || privilegeCount !== 1 || index !== on) refuse();
            implicitAcl = { kind: aclKind, operand, privilege, grantee: grantees[0] === null ? null : projectRole(grantees[0]),
              grantor: targetGrantor, grant, grantOption, optionOnly };
          }
          if (index < on && (!symbol(tokens[index++], ",") || index === on)) refuse();
        }
        if (!privilegeCount) refuse();
        if (strip) {
          const prev = edits.at(-1);
          if (prev?.[0] === tokens[by + 2].start) edits.pop();
          edits.push([tokens[by].start, tokens[by + 2].end, ""]);
        }
        if (grantContext) grantContext.used = true;
      } else if (initial === "COPY") {
        if (!data) refuse();
        const operand = object(["r"], 1);
        let index = operand.end;
        if (!symbol(tokens[index++], "(")) refuse();
        const seen = new Set();
        const available = lookup("column", operand.schema, operand.name).map(({ key }) => key[3]);
        while (!symbol(tokens[index], ")")) {
          const column = identifier(tokens[index++]);
          if (!available.includes(column) || seen.has(column)) refuse();
          seen.add(column);
          if (!symbol(tokens[index], ",")) break;
          index += 1;
        }
        if (!seen.size || !symbol(tokens[index++], ")") || word(tokens[index++]) !== "FROM" || word(tokens[index++]) !== "STDIN" || tokens.length !== index + 1) refuse();
        copy = true;
      } else if (initial === "SELECT") {
        if (!data || !/^SELECT pg_catalog\.setval\('(?:[^']|'')+', -?\d+, (?:true|false)\);$/u.test(exact)) refuse();
        const [sequence, ...extra] = sqlTokens(tokens[5].value, reference, { complete: false });
        if (extra.length || sequence?.length !== 3 || !find(["S"], nameAt(sequence, 0))) refuse();
      } else if (initial === "CREATE" || initial === "ALTER") {
        let index = 1;
        const modifier = initial === "CREATE" && ["UNIQUE", "UNLOGGED"].includes(word(tokens[index])) ? word(tokens[index++]) : null;
        // CREATE CONSTRAINT TRIGGER is a trigger part matched against pg_get_triggerdef (G1C-27).
        const constraintTrigger = initial === "CREATE" && word(tokens[1]) === "CONSTRAINT" && word(tokens[2]) === "TRIGGER";
        const [kind, afterKind] = constraintTrigger ? ["TRIGGER", 3] : kindAt(tokens, index);
        index = afterKind;
        if (modifier && (modifier === "UNIQUE" ? kind !== "INDEX" : kind !== "TABLE")) refuse();
        if (word(tokens[index]) === "ONLY" && initial === "ALTER" && kind === "TABLE") index += 1;
        if (kind === "EXTENSION") {
          if (initial !== "CREATE" || word(tokens[index]) !== "IF" || word(tokens[index + 1]) !== "NOT" || word(tokens[index + 2]) !== "EXISTS") refuse();
          const extension = extensions.get(identifier(tokens[index + 3]));
          if (!extension || declaredNames.has(extension.name) || word(tokens[index + 4]) !== "WITH" || word(tokens[index + 5]) !== "SCHEMA"
            || identifier(tokens[index + 6]) !== extension.schema || tokens.length !== index + 8) refuse();
          return { sql: text.slice(0, tokens[0].start) };
        }
        if (PART_KINDS.has(kind?.toLowerCase())) {
          if (initial !== "CREATE") refuse();
          const on = seekTopLevel(tokens, index + 1, [kind === "RULE" ? "TO" : "ON"]);
          if (on < 0) refuse();
          const operand = namedPart(kind.toLowerCase(), index, on + 1);
          if (kind === "POLICY") {
            if (on !== index + 1) refuse();
            const to = seekTopLevel(tokens, operand.end, ["TO"]);
            const end = seekTopLevel(tokens, operand.end, ["USING", "WITH"]);
            const roles = to < 0 ? [null] : roleList(to + 1, end < 0 ? tokens.length - 1 : end);
            const { command, permissive, using, check } = operand.part.definition;
            const mode = permissive ? "" : " AS RESTRICTIVE";
            const policyCommand = { r: "SELECT", a: "INSERT", w: "UPDATE", d: "DELETE", "*": "" }[command];
            const action = policyCommand ? " FOR " + policyCommand : "";
            if (!equal([...roles].sort(), [...operand.part.subjects].sort())
              || !matchesSql(tokens.slice(operand.end, to < 0 ? end < 0 ? -1 : end : to), mode + action, reference)
              || !matchesSql(tokens.slice(end < 0 ? -1 : end, -1), (using === null ? "" : "USING (" + using + ") ")
                + (check === null ? "" : "WITH CHECK (" + check + ")"), reference)) refuse();
          } else if (!matchesSql(tokens.slice(0, -1), operand.part.definition.sql.replace(/;\s*$/u, ""), reference)) refuse();
        } else if (kind === "INDEX" && initial === "CREATE") {
          const name = identifier(tokens[index]);
          const on = seekTopLevel(tokens, index + 1, ["ON"]);
          if (on < 0 || on !== index + 1) refuse();
          const operand = object(KINDS.get("TABLE"), word(tokens[on + 1]) === "ONLY" ? on + 2 : on + 1);
          const entry = find(KINDS.get("INDEX"), { schema: operand.schema, name });
          if (!entry || !matchesSql(tokens.slice(0, -1), entry.definition.definition, reference)) refuse();
        } else {
          const kinds = kind === "TABLE" && initial === "CREATE" ? ["r", "p"] : KINDS.get(kind);
          if (!kinds || kind === "DOMAIN") refuse();
          const operand = object(kinds, index, { kind, create: initial === "CREATE" });
          if (operand.entry.extension || preinstalledKeys.has(JSON.stringify(operand.entry.key))) refuse();
          const owner = initial === "ALTER" && word(tokens[operand.end]) === "OWNER";
          if (owner) {
            if (word(tokens[operand.end + 1]) !== "TO" || tokens.length !== operand.end + 4
              || identifier(tokens[operand.end + 2]) !== operand.entry.owner) refuse();
            role(operand.end + 2);
          }
          if (kind === "SCHEMA") {
            if (initial === "CREATE" ? tokens.length !== operand.end + 1 : !owner) refuse();
            return { sql: text.slice(0, tokens[0].start) };
          }
          if (initial === "CREATE") {
            const tail = tokens.slice(operand.end, -1);
            const { definition } = operand.entry;
            if (kind === "TABLE") {
              if ((modifier === "UNLOGGED") !== (definition.persistence === "u")) refuse();
              const clause = refusedTableClause(text, tokens.at(-1).start, tail, operand, part, reference);
              if (clause !== null) refuse(clause);
            }
            if (kind === "VIEW" || kind === "MATERIALIZED VIEW") {
              const view = "AS " + definition.definition.trimEnd().replace(/;$/u, "")
                + (kind === "MATERIALIZED VIEW" ? " WITH NO DATA" : "");
              // pg_dump writes a view's check_option as a trailing WITH LOCAL|CASCADED CHECK OPTION
              // and every other reloption in its WITH (...) list; both must equal the catalogue (G1C-27).
              const catalogue = definition.options ?? [];
              const checks = catalogue.filter((entry) => entry.startsWith("check_option="));
              const check = checks.length === 1 && kind === "VIEW" ? { local: " WITH LOCAL CHECK OPTION", cascaded: " WITH CASCADED CHECK OPTION" }[checks[0].slice(13)] : "";
              const options = kind === "VIEW" ? viewOptions(tail) : { end: 0, entries: [] };
              if (check === undefined || checks.length > 1 || !options
                || !equal(options.entries.sort(), catalogue.filter((entry) => !checks.includes(entry)).sort())
                || !matchesSql(tail.slice(options.end), view + check, reference)) refuse();
            }
            if (kind === "SEQUENCE" && !matchesSql(tail,
              (definition.sequence.type === "bigint" ? "" : "AS " + definition.sequence.type + " ")
              + sequenceOptions(definition.sequence), reference)) refuse();
            if (kind === "TYPE" && !(definition.kind === "e"
              ? matchesSql(tail, "AS ENUM (" + definition.labels.map(literal).join(", ") + ")", reference)
              : definition.kind === "c" && compositeFields(tail, lookup("column", operand.schema, operand.name), reference))) refuse();
            if (kinds.includes("routine") && !matchesSql(tokens.slice(0, -1),
              operand.entry.definition.sql.replace(/^CREATE OR REPLACE /u, "CREATE ").replace(/;\s*$/u, ""), reference)) refuse();
          }
          if (initial === "ALTER" && !owner && !admittedAlter(kind, text, tokens, operand, part, find)) refuse();
        }
      } else if (initial === "COMMENT") {
        if (word(tokens[1]) !== "ON") refuse();
        const [kind, index] = kindAt(tokens, 2);
        const is = seekTopLevel(tokens, index, ["IS"]);
        if (is < 0 || tokens.length !== is + 3 || (!isString(tokens[is + 1]) && word(tokens[is + 1]) !== "NULL")) refuse();
        let entry;
        if (kind === "EXTENSION") {
          entry = extensions.get(identifier(tokens[index]));
          if (!entry || is !== index + 1) refuse();
        } else if (kind === "COLUMN") {
          const operand = object(KINDS.get("TABLE"), index);
          if (!symbol(tokens[operand.end], ".") || is !== operand.end + 2) refuse();
          entry = part("column", operand, identifier(tokens[operand.end + 1]));
        } else if (PART_KINDS.has(kind?.toLowerCase())) {
          if (word(tokens[index + 1]) !== "ON") refuse();
          const operand = namedPart(kind.toLowerCase(), index, index + 2);
          if (operand.end !== is) refuse();
          entry = operand.part;
        } else {
          const operand = object(KINDS.get(kind) ?? [], index, { kind });
          if (operand.end !== is) refuse();
          entry = operand.entry;
        }
        const comment = isString(tokens[is + 1]) ? literalValue(tokens, is + 1) ?? refuse() : null;
        if (!entry || entry.comment !== comment) refuse();
        const declaredRoot = kind === "EXTENSION" && declaredNames.has(entry.name);
        if ((declaredRoot || entry.key && preinstalledKeys.has(JSON.stringify(entry.key))) && projectRole(entry.owner) !== admin) {
          // A root the administrator does not own must already carry the source comment on the
          // target (compareDeclaredTarget), so its control-file comment entry is skipped, not replayed.
          if (!declaredRoot) refuse();
          skip = true;
        }
      } else if (initial === "REFRESH" && word(tokens[1]) === "MATERIALIZED" && word(tokens[2]) === "VIEW") {
        if (!data || tokens.length !== object(["m"], 3).end + 1) refuse();
      } else refuse();

      if (skip) return { sql: text.slice(0, tokens[0].start) };
      let sql = text;
      for (const [start, end, replacement] of edits.sort(([a], [b]) => b - a)) sql = sql.slice(0, start) + replacement + sql.slice(end);
      if (implicitAcl) {
        const start = tokens[0].start;
        sql = sql.slice(0, start) + verifiedImplicitAcl({ statement: sql.slice(start), ...implicitAcl });
      }
      return { sql, copy };
    },
  };
}

const IDENTITY_MODIFIERS = new Set(["UNIQUE", "UNLOGGED", "OR", "REPLACE", "CONSTRAINT", "ONLY", "IF", "NOT", "EXISTS"]);

export function statementIdentity(tokens) {
  const initial = word(tokens[0]);
  if (!initial) return null;
  let kind = initial;
  let index = 1;
  if (["GRANT", "REVOKE"].includes(initial) || initial === "ALTER" && word(tokens[1]) === "DEFAULT") {
    if (initial === "ALTER") kind = "ALTER DEFAULT PRIVILEGES";
    const on = seekTopLevel(tokens, 1, ["ON"]);
    if (on < 0) return kind;
    const [onKind, after] = kindAt(tokens, on + 1);
    if (DEFAULT_FAMILIES.has(onKind)) return kind + " ON " + onKind;
    kind += " ON " + (ACL_KINDS.has(onKind) ? onKind : "TABLE");
    index = ACL_KINDS.has(onKind) ? after : on + 1;
  } else if (initial === "COMMENT" && word(tokens[1]) === "ON") {
    const [onKind, after] = kindAt(tokens, 2);
    kind += " ON " + onKind;
    index = after;
  } else if (initial === "CREATE" || initial === "ALTER") {
    const words = [];
    while (IDENTITY_MODIFIERS.has(word(tokens[index])) && !["IF", "NOT", "EXISTS", "ONLY"].includes(word(tokens[index]))) words.push(word(tokens[index++]));
    const [objectKind, after] = kindAt(tokens, index);
    kind = [initial, ...words, objectKind].join(" ");
    index = after;
  } else if (initial !== "COPY") return kind;
  while (IDENTITY_MODIFIERS.has(word(tokens[index]))) index += 1;
  const operand = nameAt(tokens, index);
  return operand ? kind + " " + (operand.schema === null ? "" : operand.schema + ".") + operand.name : kind;
}

function closeParen(tokens, start) {
  if (!symbol(tokens[start], "(")) return -1;
  let depth = 1;
  for (let index = start + 1; index < tokens.length; index += 1) {
    if (symbol(tokens[index], "(")) depth += 1;
    if (symbol(tokens[index], ")") && --depth === 0) return index;
  }
  return -1;
}

// Expression operands (defaults, generated columns, constraints, partition keys) must equal the catalogue
// rendering byte for byte; only whitespace at the edges of the statement frame is stripped.
const trimFrame = (sql) => sql.replace(/^[ \t\r\n\f]+|[ \t\r\n\f]+$/gu, "");

// pg_dump's WITH (name=value, ...) on a view: a value is a plain lowercase word
// or a standard string literal. Returns the option entries and the next index.
function viewOptions(tail) {
  if (word(tail[0]) !== "WITH" || !symbol(tail[1], "(")) return { end: 0, entries: [] };
  const close = closeParen(tail, 1);
  if (close < 0 || (close - 1) % 4 !== 0) return null;
  const entries = [];
  for (let index = 2; index < close; index += 4) {
    const name = identifier(tail[index]);
    const value = tail[index + 2];
    const text = value?.kind === "string" ? value.value : value?.kind === "word" && /^[a-z_][a-z0-9_]*$/u.test(value.value) ? value.value : null;
    if (name === null || !symbol(tail[index + 1], "=") || text === null || !(index + 3 === close || symbol(tail[index + 3], ","))) return null;
    entries.push(name + "=" + text);
  }
  return entries.length ? { end: close + 1, entries } : null;
}

// A composite type's attributes in catalogue position order, each with the
// catalogue type and, as pg_dump writes it, a COLLATE clause exactly where the
// attribute's collation differs from its type's collation (G1C-27).
function compositeFields(tail, columns, reference) {
  if (word(tail[0]) !== "AS" || closeParen(tail, 1) !== tail.length - 1) return false;
  const ordered = [...columns].sort((a, b) => a.definition.position - b.definition.position);
  // pg_dump writes an attribute-less composite as AS ().
  if (tail.length === 3) return ordered.length === 0;
  const fields = [];
  let start = 2;
  let depth = 0;
  for (let index = 2; index < tail.length; index += 1) {
    if (depth === 0 && (index === tail.length - 1 || symbol(tail[index], ","))) {
      fields.push(tail.slice(start, index));
      start = index + 1;
    } else if (symbol(tail[index], "(") || symbol(tail[index], "[")) depth += 1;
    else if (symbol(tail[index], ")") || symbol(tail[index], "]")) depth -= 1;
  }
  return fields.length === ordered.length && ordered.every(({ key, definition: column }, index) =>
    identifier(fields[index][0]) === key[3] && matchesSql(fields[index].slice(1), dumpedType(column, reference), reference));
}

// A column or attribute type as pg_dump writes it: COLLATE appears exactly where
// the collation differs from the type's collation, schema-qualified. The
// catalogue omits pg_catalog, which is always on the search path. A catalogue
// without the type's collation renders every collation and so refuses.
function dumpedType(column, reference) {
  if (!column.collation || column.collation === column.typeCollation) return column.type;
  const qualified = sqlTokens(column.collation, reference, { complete: false }).flat().some((token) => symbol(token, "."));
  return column.type + " COLLATE " + (qualified ? "" : "pg_catalog.") + column.collation;
}

// The clause of a CREATE TABLE that differs from the catalogue rendering, or
// null when every clause matches. Names only, never values (G1C-38).
function refusedTableClause(text, statementEnd, tail, operand, part, reference) {
  const close = closeParen(tail, 0);
  if (close < 0) return "shape";
  const { partitionKey } = operand.entry.definition;
  if (partitionKey ? close + 1 === tail.length
    || trimFrame(text.slice(tail[close].end, statementEnd)) !== "PARTITION BY " + partitionKey
    : close + 1 !== tail.length) return "partition key";
  let start = 1;
  let depth = 0;
  const seen = new Set();
  for (let index = start; index <= close; index += 1) {
    if (depth === 0 && (index === close || symbol(tail[index], ","))) {
      const field = tail.slice(start, index);
      const fieldEnd = tail[index].start;
      start = index + 1;
      const isConstraint = word(field[0]) === "CONSTRAINT";
      const name = identifier(field[isConstraint ? 1 : 0]);
      const row = part(isConstraint ? "constraint" : "column", operand, name);
      const label = (isConstraint ? "constraint " : "column ") + name;
      if (!row || seen.has(row)) return "unknown " + (name ?? "clause");
      seen.add(row);
      const column = row.definition;
      if (isConstraint) {
        if (field.length < 3 || trimFrame(text.slice(field[1].end, fieldEnd)) !== column.sql) return label;
        continue;
      }
      const type = dumpedType(column, reference);
      const nullability = column.notNull ? ["", " NOT NULL"] : [""];
      // A clause keyword starts only where the catalogue type ends, so a type named "generated" stays a type.
      const at = field.findIndex((token, position) => position > 1 && ["DEFAULT", "GENERATED"].includes(word(token))
        && !symbol(field[position - 1], ".") && matchesSql(field.slice(1, position), type, reference));
      if (at < 0) {
        if (column.generated === "s") return label + " generated";
        if (!nullability.some((notNull) => matchesSql(field.slice(1), type + notNull, reference))) {
          // Only a NOT NULL the catalogue lacks, or lacks where it has one, is a nullability clause; anything else is the type.
          const nullable = [type, type + " NOT NULL"].some((form) => matchesSql(field.slice(1), form, reference));
          return label + (nullable ? " not null" : " type");
        }
        continue;
      }
      const clause = label + (word(field[at]) === "GENERATED" ? " generated" : " default");
      if (column.default === null) return clause;
      const expression = column.generated === "s" ? "GENERATED ALWAYS AS (" + column.default + ") STORED"
        : "DEFAULT " + column.default;
      const operandText = word(field[at]) + " " + trimFrame(text.slice(field[at].end, fieldEnd));
      if (!nullability.some((notNull) => operandText === expression + notNull)) return clause;
    } else if (symbol(tail[index], "(") || symbol(tail[index], "[")) depth += 1;
    else if (symbol(tail[index], ")") || symbol(tail[index], "]")) depth -= 1;
  }
  return null;
}

function sequenceOptions({ type, start, increment, min, max, cache, cycle }) {
  const limits = { smallint: "32768", integer: "2147483648", bigint: "9223372036854775808" };
  const ascending = BigInt(increment) > 0n;
  const defaultMin = ascending ? "1" : "-" + limits[type];
  const defaultMax = ascending ? String(BigInt(limits[type]) - 1n) : "-1";
  return [
    "START WITH " + start, "INCREMENT BY " + increment, min === defaultMin ? "NO MINVALUE" : "MINVALUE " + min,
    max === defaultMax ? "NO MAXVALUE" : "MAXVALUE " + max, "CACHE " + cache, ...(cycle ? ["CYCLE"] : []),
  ].join("\n    ");
}

function admittedAlter(kind, text, tokens, operand, part, find) {
  const { end: index, schema, name, entry } = operand;
  const next = word(tokens[index]);
  const following = word(tokens[index + 1]);
  const child = nameAt(tokens, index + 2);
  const exactTail = (words) => tokens.slice(index, -1).map(word).join(" ") === words;
  const rawOperand = (start, end = tokens.at(-1)) => trimFrame(text.slice(tokens[start - 1].end, end.start));
  if (kind === "SEQUENCE") {
    return next === "OWNED" && following === "BY" && child?.schema && symbol(tokens[child.end], ".")
      && child.end + 3 === tokens.length
      && equal(entry.definition.ownedBy, [child.schema, child.name, identifier(tokens[child.end + 1])]);
  }
  if (next === "ATTACH" && following === "PARTITION" && ["TABLE", "INDEX"].includes(kind)) {
    const row = find(KINDS.get(kind), child);
    if (!row || !equal(row.definition.parent, [schema, name])) return false;
    return kind === "INDEX" ? tokens.length === child.end + 1
      : rawOperand(child.end) === row.definition.partition;
  }
  if (kind !== "TABLE") return false;
  if (next === "ADD" && following === "CONSTRAINT") {
    const constraint = part("constraint", operand, identifier(tokens[index + 2]));
    return constraint && rawOperand(index + 3) === constraint.definition.sql;
  }
  if (next === "ALTER" && following === "COLUMN") {
    const columnName = identifier(tokens[index + 2]);
    const column = part("column", operand, columnName)?.definition;
    if (!column) return false;
    const tail = tokens.slice(index + 3, -1);
    const [operation, action] = tail.map(word);
    if (operation === "SET" && action === "DEFAULT") return rawOperand(index + 5) === column.default;
    if (operation === "ADD" && action === "GENERATED") {
      const mode = column.identity === "a" ? "ALWAYS" : column.identity === "d" ? "BY DEFAULT" : null;
      const sequenceStart = mode === "ALWAYS" ? 7 : 8;
      if (!mode || tail.slice(0, sequenceStart).map(word).join(" ") !== "ADD GENERATED " + mode + " AS IDENTITY  SEQUENCE"
        || !symbol(tail[sequenceStart - 2], "(") || word(tail[sequenceStart]) !== "NAME") return false;
      const sequence = nameAt(tail, sequenceStart + 1);
      const row = find(["S"], sequence);
      if (!row || !equal(row.definition.ownedBy, [schema, name, columnName]) || !symbol(tail.at(-1), ")")) return false;
      return rawOperand(index + 3 + sequence.end, tail.at(-1)) === sequenceOptions(row.definition.sequence);
    }
    const setting = { STATISTICS: column.statistics, STORAGE: { p: "PLAIN", e: "EXTERNAL", m: "MAIN", x: "EXTENDED" }[column.storage],
      COMPRESSION: { p: "pglz", l: "lz4" }[column.compression] }[action];
    return operation === "SET" && setting != null && rawOperand(index + 5) === String(setting);
  }
  if (next === "REPLICA" && following === "IDENTITY") {
    return exactTail("REPLICA IDENTITY " + { d: "DEFAULT", f: "FULL", n: "NOTHING" }[entry.definition.replicaIdentity]);
  }
  if (exactTail("ENABLE ROW LEVEL SECURITY")) return entry.definition.rls;
  if (exactTail("FORCE ROW LEVEL SECURITY")) return entry.definition.force;
  if (["ENABLE", "DISABLE"].includes(next)) {
    const action = ["REPLICA", "ALWAYS"].includes(following) ? index + 2 : index + 1;
    const member = word(tokens[action])?.toLowerCase();
    const enabled = next === "DISABLE" ? "D" : { REPLICA: "R", ALWAYS: "A" }[following] ?? "O";
    return ["trigger", "rule"].includes(member) && tokens.length === action + 3
      && part(member, operand, identifier(tokens[action + 1]))?.definition.enabled === enabled;
  }
  return false;
}

function advanceSql(line, state, onStatement, refuse) {
  let start = 0;
  for (let index = 0; index < line.length;) {
    const character = line[index];
    if (state.dollar) {
      const close = line.indexOf(state.dollar, index);
      if (close < 0) break;
      index = close + state.dollar.length;
      state.dollar = null;
    } else if (state.quote) {
      if (state.escape && character === "\\") index += 2;
      else if (character !== state.quote) index += 1;
      else if (line[index + 1] === character) index += 2;
      else { state.quote = null; state.escape = false; index += 1; }
    } else if (state.block > 0) {
      if (line.startsWith("/*", index)) { state.block += 1; index += 2; }
      else if (line.startsWith("*/", index)) { state.block -= 1; index += 2; }
      else index += 1;
    } else if (line.startsWith("--", index)) break;
    else if (line.startsWith("/*", index)) { state.block = 1; index += 2; }
    else if (character === "'" || character === '"') {
      state.quote = character;
      state.escape = character === "'" && /(?:^|[^\p{L}\p{N}_$])[eE]$/u.test(line.slice(Math.max(0, index - 2), index));
      state.hasSql = true;
      index += 1;
    } else if (character === "$" && !/[\p{L}\p{N}_$]/u.test(line[index - 1] ?? "")) {
      state.dollar = /^\$(?:[\p{L}_][\p{L}\p{N}_]*)?\$/u.exec(line.slice(index))?.[0] ?? null;
      index += state.dollar?.length ?? 1;
      state.hasSql = true;
    } else if (character === ";" && (!state.atomic || line === "END;\n")) {
      state.atomic = false;
      const frame = onStatement(line.slice(start, index + 1));
      state.hasSql = false;
      start = ++index;
      if (frame.copy && line.slice(start) !== "\n") refuse();
    } else {
      if (character === "\\" || character === "\r" || character === "\u0000") refuse();
      if (!/^[ \t\n]$/u.test(character)) state.hasSql = true;
      index += 1;
    }
  }
  return line.slice(start);
}

async function* lines(source) {
  for await (const chunk of source) {
    let start = 0;
    for (let end = chunk.indexOf(10, start); end >= 0; end = chunk.indexOf(10, start)) {
      yield { bytes: chunk.subarray(start, end + 1), finished: true };
      start = end + 1;
    }
    if (start < chunk.length) yield { bytes: chunk.subarray(start), finished: false };
  }
}

const COPY_END = Buffer.from("\\.\n");
export async function* frameArchive(source, grammar, observe = () => {}) {
  const state = { hasSql: false, block: 0, quote: null, dollar: null, escape: false };
  let ordinal = 0;
  let wrapper = null;
  let closed = false;
  let copy = false;
  let continued = false;
  let parts = [];
  let length = 0;
  let sql = "";
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const refuse = () => { throw new RestoreFailure("stream", "statement " + (ordinal + 1)); };
  for await (const { bytes, finished } of lines(source)) {
    observe(bytes);
    if (copy && (bytes.includes(0) || bytes.includes(13))) refuse();
    if (copy && (continued || length + bytes.length > COPY_END.length)) {
      if (!continued && Buffer.concat([...parts, bytes.subarray(0, 2)]).subarray(0, 2).equals(COPY_END.subarray(0, 2))) refuse();
      for (const part of parts) yield part;
      parts = [];
      length = 0;
      yield bytes;
      continued = !finished;
      continue;
    }
    if (length + bytes.length > MAX_STATEMENT) refuse();
    parts.push(bytes);
    length += bytes.length;
    if (!finished) continue;
    const assembled = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
    parts = [];
    length = 0;
    if (copy) {
      if (assembled.equals(COPY_END)) copy = false;
      yield assembled;
      continue;
    }
    let line;
    try { line = decoder.decode(assembled); } catch { refuse(); }
    if (!state.hasSql && !state.block && !state.quote && !state.dollar && line.startsWith("\\")) {
      const match = /^\\(restrict|unrestrict) ([A-Za-z0-9]{1,128})\n$/u.exec(line);
      if (!match || closed) refuse();
      if (match[1] === "restrict") {
        if (wrapper || ordinal) refuse();
        wrapper = match[2];
      } else {
        if (!wrapper || match[2] !== wrapper) refuse();
        closed = true;
      }
      continue;
    }
    if (state.hasSql && !state.quote && !state.dollar && !state.block && /^ +BEGIN ATOMIC\n$/u.test(line)) state.atomic = true;
    const frames = [];
    const remainder = advanceSql(line, state, (fragment) => {
      if (closed) refuse();
      ordinal += 1;
      const frame = grammar.statement(sql + fragment, "statement " + ordinal);
      sql = "";
      frames.push(frame);
      return frame;
    }, refuse);
    for (const frame of frames) {
      yield Buffer.from(frame.sql + (frame.copy ? "\n" : ""));
      copy = Boolean(frame.copy);
    }
    if (!copy) sql += remainder;
    if (Buffer.byteLength(sql) > MAX_STATEMENT || closed && state.hasSql) refuse();
  }
  if (length || copy || state.hasSql || state.atomic || state.block || state.quote || state.dollar || wrapper && !closed) refuse();
  grammar.finish(refuse);
  if (sql.trim()) yield Buffer.from(sql);
}

export function readArchive(path, grammar, observe) {
  return frameArchive(createReadStream(path), grammar, observe);
}

export function archiveToc(toc, roles, profile, objects, declared, providerSide = []) {
  // Provider event-trigger handlers: the FUNCTION entry by class:oid, ACL and COMMENT by exact description (G1C-15).
  const handlerIds = new Set(providerSide.map(({ oid }) => "1255:" + oid));
  const handlerEntries = new Set(providerSide.flatMap(({ key: [, schema, name, signature], owner }) =>
    ["ACL", "COMMENT"].map((kind) => kind + " " + schema + " FUNCTION " + name + "(" + signature + ") " + owner)));
  // The admitted trigram grant-option entry is not reproduced: its ACL entry is skipped (G1C-37).
  // Off Cloud SQL the authority projection refuses that ACL before transport.
  for (const { key: [, schema, name, signature], owner } of objects.filter((row) => trigramGrantOption(row, profile))) {
    handlerEntries.add("ACL " + schema + " FUNCTION " + name + "(" + signature + ") " + owner);
  }
  const allowed = [...roles, "-", "pg_database_owner"].sort((a, b) => b.length - a.length);
  const schemaIds = new Set(objects.filter(({ key }) => key[0] === "schema").map(({ oid }) => String(oid)));
  const keep = [];
  const selected = new Map((declared?.entries ?? []).map((entry) => [entry.address.slice(0, 2).join(":"), entry]));
  const triggerComments = new Set((declared?.entries ?? []).filter(({ triggerName }) => triggerName)
    .map(({ triggerName, owner }) => "COMMENT - EVENT TRIGGER " + triggerName + " " + owner));
  const removed = new Set();
  const dumpIds = new Set();
  const parsed = toc.split("\n").filter((line) => line && !line.startsWith(";")).map((line) => {
    const match = /^(\d+); (\d+) (\d+) (\S.*)$/u.exec(line);
    if (!match || !line.endsWith(" ") && !allowed.some((owner) => line.endsWith(" " + owner))) {
      throw new RestoreFailure("profile", "archive inventory");
    }
    return { line, match };
  });
  for (const { line, match } of parsed) {
    const [, dumpId, classId, oid, description] = match;
    if (declared && dumpIds.has(dumpId)) throw new RestoreFailure("extension", "source archive duplicate dump ID");
    dumpIds.add(dumpId);
    const address = classId + ":" + oid;
    const entry = selected.get(address);
    if (entry) {
      const creation = entry.kind === "root" ? "EXTENSION - " + entry.name + " "
        : entry.kind === "namespace" ? "SCHEMA - " + entry.name + " " + entry.owner : null;
      if (creation !== description || removed.has(address)) {
        throw new RestoreFailure("extension", "source archive " + entry.ref + " unexpected entry");
      }
      removed.add(address);
      continue;
    }
    if (declared && description.startsWith("TABLE DATA ") && selected.has("1259:" + oid)) {
      throw new RestoreFailure("extension", "source archive configuration data");
    }
    if (triggerComments.has(description)) throw new RestoreFailure("extension", "source archive event trigger comment authority");
    if (/^(?:COMMENT - )?EXTENSION - /u.test(match[4])) {
      const extension = match[4].split(" - ").at(-1).trimEnd();
      if (profile.excludedExtensions.some(({ name }) => name === extension)) continue;
    }
    if (/^(?:EVENT TRIGGER|COMMENT - EVENT TRIGGER)\b/u.test(match[4])) continue;
    if (handlerIds.has(address) || handlerEntries.has(description.trimEnd())) continue;
    if (match[2] === "2615" && schemaIds.has(match[3]) && match[4].startsWith("SCHEMA - ")) continue;
    keep.push(line);
  }
  if ([...selected].some(([address, { kind }]) => ["root", "namespace"].includes(kind) && !removed.has(address))) {
    throw new RestoreFailure("extension", "source archive missing creation entry");
  }
  return { keep };
}

export function inspectArchiveAcl(text, roles) {
  if (extractAclRoles(text).some((role) => !roles.has(role))) throw new RestoreFailure("profile", "archive ACL");
}
