import { createReadStream } from "node:fs";
import { tokenizeSecurityDefinerStatements } from "./migrations/security-definer.ts";
import { extractAclRoles, extractAclTocLines, quoteIdent } from "./public-ci-managed-services.mjs";
import { RestoreFailure } from "./managed-restore-pg.mjs";
import { literal, qualified } from "./managed-restore-catalog.mjs";

const MAX_STATEMENT = 8 * 1024 * 1024;
export const identifier = (token) => token?.kind === "word" ? token.value.toLowerCase() : token?.kind === "quoted" ? token.value : null;
export const word = (token) => token?.kind === "word" ? token.value.toUpperCase() : null;
const symbol = (token, value) => token?.kind === "symbol" && token.value === value;
const isString = (token) => token?.kind === "string" || token?.kind === "escape-string";
const isRoleSubject = (token) => word(token) === "PUBLIC" || identifier(token) !== null;

export function sqlTokens(text, reference, { complete = true, check = "stream" } = {}) {
  try {
    return tokenizeSecurityDefinerStatements(text, undefined, { requireComplete: complete });
  } catch {
    throw new RestoreFailure(check, reference);
  }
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

export function readSettingTokens(name, tokens, reference, check) {
  if (!tokens.length || !isString(tokens[0])) throw new RestoreFailure(check, reference);
  if (name !== "search_path") {
    if (tokens.length !== 1) throw new RestoreFailure(check, reference);
    return tokens[0].value;
  }
  const values = [];
  for (let index = 0; index < tokens.length; index += 2) {
    if (!isString(tokens[index]) || index > 0 && !symbol(tokens[index - 1], ",")) throw new RestoreFailure(check, reference);
    const value = tokens[index].value;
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
export function archiveGrammar({ objects, extensions, projectRole, targetProfile, stripGrantor, data, aclOnly = false }) {
  const byKind = new Map();
  for (const { key: [kind, schema, name, signature] } of objects) {
    const key = JSON.stringify([kind, schema, name]);
    const entries = byKind.get(key) ?? [];
    entries.push(signature);
    byKind.set(key, entries);
  }
  const has = (kind, schema, name) => byKind.has(JSON.stringify([kind, schema, name]));
  const objectFound = (kinds, operand) => operand && kinds.some((kind) => {
    const schema = kind === "schema" ? operand.name : operand.schema;
    return schema !== null && has(kind, schema, operand.name);
  });
  let grantContext = null;
  let seenDefinition = false;
  return {
    finish(refuse) { if (grantContext !== null) refuse(); },
    statement(text, reference) {
      const refuse = () => { throw new RestoreFailure("stream", reference); };
      const statements = sqlTokens(text, reference);
      if (statements.length !== 1 || !symbol(statements[0].at(-1), ";")) refuse();
      const tokens = statements[0];
      checkClientTokens(tokens, refuse);
      const exact = text.slice(tokens[0].start, tokens.at(-1).end);
      const initial = word(tokens[0]);
      const edits = [];
      const role = (index, subject = false) => {
        const token = tokens[index];
        if (subject && word(token) === "PUBLIC") return null;
        const source = identifier(token);
        if (source === null) refuse();
        const target = projectRole(source);
        if (!target) refuse();
        if (target !== source) edits.push([token.start, token.end, quoteIdent(target)]);
        return target;
      };
      const object = (kinds, index) => {
        const operand = nameAt(tokens, index);
        if (!objectFound(kinds, operand)) refuse();
        return operand;
      };
      const roleList = (start, end) => {
        if (start >= end) refuse();
        for (let index = start; index < end; index += 2) {
          if (!isRoleSubject(tokens[index]) || index > start && !symbol(tokens[index - 1], ",")) refuse();
          role(index, true);
        }
        if ((end - start) % 2 !== 1) refuse();
      };
      const namedPart = (kind, partIndex, relationIndex) => {
        const part = identifier(tokens[partIndex]);
        const operand = object(KINDS.get("TABLE"), relationIndex);
        if (!byKind.get(JSON.stringify([kind, operand.schema, operand.name]))?.includes(part)) refuse();
        return operand;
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
        grantContext = { role: role(index), used: false };
        return { sql: text.slice(0, tokens[0].start) + "SET ROLE " + quoteIdent(grantContext.role) + ";" };
      }
      seenDefinition = true;
      const defaultGrant = initial === "ALTER" && word(tokens[1]) === "DEFAULT" && word(tokens[2]) === "PRIVILEGES";
      const acl = defaultGrant || initial === "GRANT" || initial === "REVOKE";
      if (grantContext && !acl || aclOnly && !acl) refuse();
      let copy = false;
      let implicitAcl = null;
      if (acl) {
        const op = defaultGrant ? seekTopLevel(tokens, 3, ["GRANT", "REVOKE"]) : 0;
        if (op < 0) refuse();
        const on = seekTopLevel(tokens, op + 1, ["ON"]);
        const to = seekTopLevel(tokens, on + 1, [word(tokens[op]) === "GRANT" ? "TO" : "FROM"]);
        if (on <= op || to <= on) refuse();
        let aclKind;
        let aclOperand;
        if (defaultGrant) {
          let index = 3;
          if (word(tokens[index]) === "FOR" && ["ROLE", "USER"].includes(word(tokens[index + 1]))) { role(index + 2); index += 3; }
          if (word(tokens[index]) === "IN" && word(tokens[index + 1]) === "SCHEMA") { object(["schema"], index + 2); index += 3; }
          if (index !== op || to !== on + 2 || !["TABLES", "SEQUENCES", "FUNCTIONS", "ROUTINES", "TYPES", "SCHEMAS"].includes(word(tokens[on + 1]))) refuse();
        } else {
          const [kind, index] = kindAt(tokens, on + 1);
          const explicit = KINDS.get(kind);
          const operand = object(explicit ?? KINDS.get("TABLE"), explicit ? index : on + 1);
          aclKind = explicit ? kind : "TABLE";
          aclOperand = operand;
          if (!explicit || !explicit.includes("routine")) {
            if (operand.end !== to) refuse();
          } else if (!symbol(tokens[operand.end], "(") || !symbol(tokens[to - 1], ")")) refuse();
        }
        const tail = seekTopLevel(tokens, to + 1, ["WITH", "GRANTED", "CASCADE", "RESTRICT"]);
        roleList(to + 1, tail < 0 ? tokens.length - 1 : tail);
        const by = seekTopLevel(tokens, to + 1, ["GRANTED"]);
        if (by >= 0) {
          if (word(tokens[by + 1]) !== "BY" || !identifier(tokens[by + 2])) refuse();
          const sourceGrantor = identifier(tokens[by + 2]);
          const targetGrantor = role(by + 2);
          if (targetProfile === "cloudsql" && stripGrantor(sourceGrantor, targetGrantor, grantContext?.role)) {
            const optionOnly = word(tokens[op]) === "REVOKE" && word(tokens[op + 1]) === "GRANT";
            const privilegeIndex = optionOnly ? op + 4 : op + 1;
            const grantOption = word(tokens[tail]) === "WITH";
            if (defaultGrant || on !== privilegeIndex + 1 || by + 3 !== tokens.length - 1
              || (grantOption ? by !== to + 5 || word(tokens[tail + 1]) !== "GRANT" || word(tokens[tail + 2]) !== "OPTION" : by !== to + 2)
              || optionOnly && (word(tokens[op + 2]) !== "OPTION" || word(tokens[op + 3]) !== "FOR")) refuse();
            implicitAcl = { kind: aclKind, operand: aclOperand, privilege: word(tokens[privilegeIndex]),
              grantee: word(tokens[to + 1]) === "PUBLIC" ? null : projectRole(identifier(tokens[to + 1])),
              grantor: targetGrantor, grant: word(tokens[op]) === "GRANT", grantOption, optionOnly };
            const prev = edits.at(-1);
            if (prev?.[0] === tokens[by + 2].start) edits.pop();
            edits.push([tokens[by].start, tokens[by + 2].end, ""]);
          }
        }
        if (grantContext) grantContext.used = true;
      } else if (initial === "COPY") {
        if (!data) refuse();
        const operand = object(["r"], 1);
        let index = operand.end;
        if (!symbol(tokens[index++], "(")) refuse();
        const seen = new Set();
        const available = byKind.get(JSON.stringify(["column", operand.schema, operand.name])) ?? [];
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
        if (extra.length || sequence?.length !== 3 || !objectFound(["S"], nameAt(sequence, 0))) refuse();
      } else if (initial === "CREATE" || initial === "ALTER") {
        let index = 1;
        if (initial === "CREATE" && ["UNIQUE", "UNLOGGED"].includes(word(tokens[index]))) index += 1;
        const [kind, afterKind] = kindAt(tokens, index);
        index = afterKind;
        if (word(tokens[index]) === "ONLY" && initial === "ALTER" && kind === "TABLE") index += 1;
        if (kind === "EXTENSION") {
          if (initial !== "CREATE" || word(tokens[index]) !== "IF" || word(tokens[index + 1]) !== "NOT" || word(tokens[index + 2]) !== "EXISTS") refuse();
          const extension = extensions.get(identifier(tokens[index + 3]));
          if (!extension || word(tokens[index + 4]) !== "WITH" || word(tokens[index + 5]) !== "SCHEMA"
            || identifier(tokens[index + 6]) !== extension.schema || tokens.length !== index + 8) refuse();
          return { sql: text.slice(0, tokens[0].start) };
        }
        if (PART_KINDS.has(kind?.toLowerCase())) {
          if (initial !== "CREATE") refuse();
          const on = seekTopLevel(tokens, index + 1, ["ON", "TO"]);
          if (on < 0) refuse();
          namedPart(kind.toLowerCase(), index, on + 1);
          if (kind === "POLICY") {
            const to = seekTopLevel(tokens, on + 1, ["TO"]);
            if (to >= 0) {
              const end = seekTopLevel(tokens, to + 1, ["USING", "WITH"]);
              roleList(to + 1, end < 0 ? tokens.length - 1 : end);
            }
          }
        } else if (kind === "INDEX" && initial === "CREATE") {
          const name = identifier(tokens[index]);
          const on = seekTopLevel(tokens, index + 1, ["ON"]);
          if (on < 0 || on !== index + 1) refuse();
          const operand = object(KINDS.get("TABLE"), word(tokens[on + 1]) === "ONLY" ? on + 2 : on + 1);
          if (!KINDS.get("INDEX").some((k) => has(k, operand.schema, name))) refuse();
        } else {
          const kinds = KINDS.get(kind);
          if (!kinds) refuse();
          const operand = object(kinds, index);
          const owner = seekTopLevel(tokens, operand.end, ["OWNER"]);
          if (owner >= 0 && initial === "ALTER") {
            if (word(tokens[owner + 1]) !== "TO" || tokens.length !== owner + 4) refuse();
            role(owner + 2);
          }
          if (kind === "SCHEMA") {
            if (initial === "CREATE" && tokens.length !== operand.end + 1 || initial === "ALTER" && owner !== operand.end) refuse();
            return { sql: text.slice(0, tokens[0].start) };
          }
          if (initial === "CREATE") {
            if (kind === "TABLE" && !symbol(tokens[operand.end], "(")) refuse();
            if (kind === "MATERIALIZED VIEW" && tokens.slice(-4, -1).map(word).join(" ") !== "WITH NO DATA") refuse();
          }
          if (initial === "ALTER" && owner < 0 && !admittedAlter(kind, tokens, operand, byKind, objectFound)) refuse();
        }
      } else if (initial === "COMMENT") {
        if (word(tokens[1]) !== "ON") refuse();
        const [kind, index] = kindAt(tokens, 2);
        const is = seekTopLevel(tokens, index, ["IS"]);
        if (is < 0 || tokens.length !== is + 3 || (!isString(tokens[is + 1]) && word(tokens[is + 1]) !== "NULL")) refuse();
        if (kind === "EXTENSION") {
          if (!extensions.has(identifier(tokens[index])) || is !== index + 1) refuse();
        } else if (kind === "COLUMN") {
          const operand = object(KINDS.get("TABLE"), index);
          if (!symbol(tokens[operand.end], ".") || is !== operand.end + 2
            || !byKind.get(JSON.stringify(["column", operand.schema, operand.name]))?.includes(identifier(tokens[operand.end + 1]))) refuse();
        } else if (PART_KINDS.has(kind?.toLowerCase())) {
          if (word(tokens[index + 1]) !== "ON") refuse();
          namedPart(kind.toLowerCase(), index, index + 2);
        } else object(KINDS.get(kind) ?? [], index);
      } else if (initial === "REFRESH" && word(tokens[1]) === "MATERIALIZED" && word(tokens[2]) === "VIEW") {
        if (!data || tokens.length !== object(["m"], 3).end + 1) refuse();
      } else refuse();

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

function admittedAlter(kind, tokens, operand, byKind, objectFound) {
  const { end: index, schema, name } = operand;
  const next = word(tokens[index]);
  const following = word(tokens[index + 1]);
  const part = nameAt(tokens, index + 2);
  const exactTail = (words) => tokens.slice(index, -1).map(word).join(" ") === words;
  if (kind === "SEQUENCE") {
    if (next !== "OWNED" || following !== "BY" || !objectFound(["r", "p"], part)) return false;
    return symbol(tokens[part.end], ".") && part.end + 3 === tokens.length
      && byKind.get(JSON.stringify(["column", part.schema, part.name]))?.includes(identifier(tokens[part.end + 1]));
  }
  if (kind === "INDEX") return next === "ATTACH" && following === "PARTITION" && objectFound(["i", "I"], part)
    && tokens.length === part.end + 1;
  if (kind !== "TABLE") return false;
  if (next === "ADD" && following === "CONSTRAINT") {
    return byKind.get(JSON.stringify(["constraint", schema, name]))?.includes(identifier(tokens[index + 2]));
  }
  if (next === "ALTER" && following === "COLUMN") {
    if (!byKind.get(JSON.stringify(["column", schema, name]))?.includes(identifier(tokens[index + 2]))) return false;
    const operation = word(tokens[index + 3]);
    const action = word(tokens[index + 4]);
    return operation === "SET" && ["DEFAULT", "STATISTICS", "STORAGE", "COMPRESSION"].includes(action)
      || operation === "ADD" && action === "GENERATED";
  }
  if (next === "ATTACH" && following === "PARTITION") return objectFound(["r", "p"], part);
  if (next === "REPLICA" && following === "IDENTITY") return ["DEFAULT", "FULL", "NOTHING", "USING"].includes(word(tokens[index + 2]));
  if (["ENABLE", "DISABLE", "FORCE"].some((action) => exactTail(action + " ROW LEVEL SECURITY"))
    || exactTail("NO FORCE ROW LEVEL SECURITY")) return true;
  if (["ENABLE", "DISABLE"].includes(next)) {
    const action = ["REPLICA", "ALWAYS"].includes(following) ? index + 2 : index + 1;
    const member = word(tokens[action])?.toLowerCase();
    return ["trigger", "rule"].includes(member) && tokens.length === action + 3
      && byKind.get(JSON.stringify([member, schema, name]))?.includes(identifier(tokens[action + 1]));
  }
  return next === "CLUSTER" && following === "ON" && tokens.length === index + 4
    && objectFound(["i", "I"], { schema, name: identifier(tokens[index + 2]) });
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
    } else if (character === ";") {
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
  if (length || copy || state.hasSql || state.block || state.quote || state.dollar || wrapper && !closed) refuse();
  grammar.finish(refuse);
  if (sql.trim()) yield Buffer.from(sql);
}

export function readArchive(path, grammar, observe) {
  return frameArchive(createReadStream(path), grammar, observe);
}

export function archiveToc(toc, roles, profile, objects) {
  const allowed = [...roles, "-", "pg_database_owner"].sort((a, b) => b.length - a.length);
  const schemaIds = new Set(objects.filter(({ key }) => key[0] === "schema").map(({ oid }) => String(oid)));
  const keep = [];
  const acls = extractAclTocLines(toc);
  for (const line of toc.split("\n")) {
    if (!line || line.startsWith(";")) continue;
    const match = /^(\d+); (\d+) (\d+) (\S.*)$/u.exec(line);
    if (!match || !line.endsWith(" ") && !allowed.some((owner) => line.endsWith(" " + owner))) {
      throw new RestoreFailure("profile", "archive inventory");
    }
    if (/^(?:COMMENT - )?EXTENSION - /u.test(match[4])) {
      const extension = match[4].split(" - ").at(-1).trimEnd();
      if (profile.excludedExtensions.some(({ name }) => name === extension)) continue;
    }
    if (/^(?:EVENT TRIGGER|COMMENT - EVENT TRIGGER)\b/u.test(match[4])) continue;
    if (match[2] === "2615" && schemaIds.has(match[3]) && match[4].startsWith("SCHEMA - ")) continue;
    keep.push(line);
  }
  return { keep, acls };
}

export function inspectArchiveAcl(text, roles) {
  if (extractAclRoles(text).some((role) => !roles.has(role))) throw new RestoreFailure("profile", "archive ACL");
}
