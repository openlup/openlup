// Replays the shipped managed SQL chain without PostgreSQL superuser using the
// exact fenced SQL blocks from the plain-PostgreSQL reader guide, verifies the
// bypass-policy and RLS witnesses, and exercises pinned Supabase Auth + PostgREST.
import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";

import { pullWithRetry, readCiImage } from "./ci-image-pull.mjs";
import { resolveGitExecutable } from "./ci-test-scope.mjs";
import { disposableLabelArgs } from "./disposable-docker.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GUIDE_PAGE_RELATIVE_PATH = "packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md";
export const SQL_BLOCK_NAMES = Object.freeze([
  "host-provided",
  "bootstrap-roles",
  "auth-host-grants",
  "bypass-policies",
]);
export const GUARDED_FIX_CALL_BLOCK = "guarded-fix-call";

const MARKER_PATTERN = /^<!-- openlup-sql: ([a-z0-9-]+) -->$/u;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const FENCE = "```";

export const DEFAULT_GUARDED_WRITER_ROLE = "openlup_channel_purchase_writer";
export const OPENLUP_BASE_ROLES = Object.freeze(["postgres", "anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin", "openlup_mcp_reader"]);
export const BASE_SELECTED_SCHEMAS = Object.freeze(["public", "private", "auth", "supabase_migrations", "openlup_admin"]);
export const ROLE_SAFETY_MIGRATION = "20261030122000_channel_purchased_source.sql";
export const DB_PROPERTY_KEYS = Object.freeze(["encoding", "datlocprovider", "datcollate", "datctype", "datlocale", "daticurules", "datcollversion"]);
export const EMPTY_DATABASE_CATALOGUES = Object.freeze([
  "pg_class", "pg_proc", "pg_type", "pg_namespace", "pg_collation", "pg_operator", "pg_opclass", "pg_opfamily",
  "pg_amop", "pg_amproc", "pg_conversion", "pg_extension", "pg_language", "pg_cast", "pg_ts_config", "pg_ts_dict",
  "pg_ts_parser", "pg_ts_template", "pg_foreign_data_wrapper", "pg_foreign_server", "pg_user_mapping",
  "pg_event_trigger", "pg_publication", "pg_subscription", "pg_default_acl", "pg_policy", "pg_trigger", "pg_rewrite",
  "pg_constraint", "pg_statistic_ext", "pg_transform", "pg_largeobject_metadata",
]);
export const EMPTY_DATABASE_CHECK_SQL = `SELECT catalogue FROM (${EMPTY_DATABASE_CATALOGUES.map((c) => (
  c === "pg_user_mapping" ? `SELECT '${c}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_user_mappings WHERE umid >= 16384)`
    : c === "pg_subscription" ? `SELECT '${c}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_subscription WHERE oid >= 16384 AND subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))`
      : `SELECT '${c}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.${c} WHERE oid >= 16384)`
)).join(" UNION ALL ")}) non_empty ORDER BY catalogue;${NL}`;

const VALID_ROLE_IDENT = /^[a-z_][a-z0-9_$-]{0,62}$/u;
const quoteIdent = (id) => `"${String(id).replaceAll('"', '""')}"`;
const quoteLit = (val) => `'${String(val).replaceAll("'", "''")}'`;
const pgIdent = (id) => (/^[a-z_][a-z0-9_$]*$/u.test(id) ? id : quoteIdent(id));
const unquoteIdent = (tok) => (tok.startsWith('"') && tok.endsWith('"') ? tok.slice(1, -1).replaceAll('""', '"') : tok);
const lexSort = (arr) => arr.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function parseCliArgs(argv) {
  let adopterRoles = [], guardedWriterRole = DEFAULT_GUARDED_WRITER_ROLE;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], read = (f) => (a === f ? argv[++i] : a.startsWith(`${f}=`) ? a.slice(f.length + 1) : null);
    const ad = read("--adopter-roles"), wr = read("--guarded-writer-role");
    if (ad !== null) {
      if (!ad || ad.startsWith("--")) throw new Error("missing value for --adopter-roles");
      adopterRoles = ad.split(",").map((r) => r.trim()).filter(Boolean);
      for (const r of adopterRoles) if (!VALID_ROLE_IDENT.test(r)) throw new Error(`invalid role name in --adopter-roles: ${r}`);
    } else if (wr !== null) {
      if (!wr || wr.startsWith("--") || !VALID_ROLE_IDENT.test(wr)) throw new Error(`invalid --guarded-writer-role: ${wr}`);
      guardedWriterRole = wr;
    } else throw new Error(`unknown argument: ${a}`);
  }
  return { adopterRoles: [...new Set(adopterRoles)], guardedWriterRole };
}

export const buildManagedRoleSet = ({ guardedWriterRole = DEFAULT_GUARDED_WRITER_ROLE, adopterRoles = [] } = {}) => [...new Set([...OPENLUP_BASE_ROLES, guardedWriterRole, ...adopterRoles])];
export const buildSelectionFlags = ({ schemas = BASE_SELECTED_SCHEMAS, includePgTrgm = true } = {}) => [...new Set(schemas)].map((s) => `--schema=${s}`).concat(includePgTrgm ? ["--extension=pg_trgm"] : []);

export function extractRoleSafetyBlock(migrations, guardedWriterRole = DEFAULT_GUARDED_WRITER_ROLE) {
  const migration = migrations.find((e) => e.name === ROLE_SAFETY_MIGRATION);
  if (!migration) throw new Error(`missing committed migration ${ROLE_SAFETY_MIGRATION}`);
  const slice = migration.sql.split(NL).slice(17, 32).join(NL);
  if (!slice.startsWith("DO $$ DECLARE installer oid; owner_id oid; BEGIN") || !slice.includes("channel_purchase_writer_role_unsafe") || !slice.trimEnd().endsWith("END; $$;")) {
    throw new Error(`unexpected role-safety block layout in ${ROLE_SAFETY_MIGRATION}`);
  }
  return `${guardedWriterRole === DEFAULT_GUARDED_WRITER_ROLE ? slice : slice.replaceAll(DEFAULT_GUARDED_WRITER_ROLE, guardedWriterRole)}${NL}`;
}

export function splitSqlStatements(sql) {
  const statements = [];
  let buf = "", i = 0;
  const flush = () => { const t = buf.trim(); if (t) statements.push(t); buf = ""; };
  while (i < sql.length) {
    const ch = sql[i];
    if ((i === 0 || sql[i - 1] === NL) && ch === "\\" && !buf.trim()) {
      const end = sql.indexOf(NL, i), line = (end === -1 ? sql.slice(i) : sql.slice(i, end)).trim();
      i = end === -1 ? sql.length : end + 1;
      if (!/^\\(?:un)?restrict\b/u.test(line)) statements.push(line);
    } else if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf(NL, i); i = end === -1 ? sql.length : end + 1;
    } else if (ch === "/" && sql[i + 1] === "*") {
      let d = 1; i += 2;
      while (i < sql.length && d > 0) { if (sql[i] === "/" && sql[i + 1] === "*") { d++; i += 2; } else if (sql[i] === "*" && sql[i + 1] === "/") { d--; i += 2; } else i++; }
    } else if (ch === "'" || ((ch === "E" || ch === "e") && sql[i + 1] === "'")) {
      const esc = ch !== "'"; if (esc) buf += sql[i++];
      buf += sql[i++];
      while (i < sql.length) { const c = sql[i++]; buf += c; if (esc && c === "\\" && i < sql.length) buf += sql[i++]; else if (c === "'") { if (sql[i] === "'") buf += sql[i++]; else break; } }
    } else if (ch === '"') {
      buf += sql[i++];
      while (i < sql.length) { const c = sql[i++]; buf += c; if (c === '"') { if (sql[i] === '"') buf += sql[i++]; else break; } }
    } else if (ch === "$" && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.test(sql.slice(i))) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(sql.slice(i))[0];
      const close = sql.indexOf(tag, i + tag.length), end = close === -1 ? sql.length : close + tag.length;
      buf += sql.slice(i, end); i = end;
    } else if (ch === ";") { buf += ";"; i++; flush(); } else { buf += ch; i++; }
  }
  flush();
  return statements;
}

function replaceDbTokenInStatement(stmt, dbName) {
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"), pat = `(?:${esc(quoteIdent(dbName))}|\\b${esc(dbName)}\\b)`;
  if (/^\\connect\s+/u.test(stmt)) return stmt.replace(new RegExp(`^(\\\\connect\\s+(?:-reuse-previous=\\S+\\s+)?)${pat}`, "u"), "$1__DB__");
  if (/^(?:CREATE|ALTER)\s+DATABASE\s+/u.test(stmt)) return stmt.replace(new RegExp(`^((?:CREATE|ALTER)\\s+DATABASE\\s+)${pat}`, "u"), "$1__DB__");
  if (/^(?:GRANT|REVOKE)\s+[\s\S]+?\s+ON\s+DATABASE\s+/u.test(stmt)) return stmt.replace(new RegExp(`(\\bON\\s+DATABASE\\s+)${pat}`, "u"), "$1__DB__");
  if (/^ALTER\s+ROLE\s+\S+\s+IN\s+DATABASE\s+/u.test(stmt)) return stmt.replace(new RegExp(`(\\bIN\\s+DATABASE\\s+)${pat}`, "u"), "$1__DB__");
  return stmt;
}

function normalizeCheckConstraints(stmt) {
  if (!/^(?:CREATE|ALTER)\s+TABLE\b/u.test(stmt) || !stmt.includes(" CHECK (")) return stmt;
  const scan = (s, fn) => {
    let d = 0, q = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (q) { if (c === "'") { if (s[i + 1] === "'") i++; else q = false; } continue; }
      if (c === "'") { q = true; continue; }
      if (c === "(") d++; else if (c === ")") d--;
      const r = fn(i, d); if (r === false) return false; if (typeof r === "number") i += r;
    }
    return true;
  };
  const splitAnd = (s) => { const p = []; let st = 0; scan(s, (i, d) => { if (d === 0 && s.startsWith(" AND ", i)) { p.push(s.slice(st, i)); st = i + 5; return 4; } }); p.push(s.slice(st)); return p; };
  const strip = (s) => { let c = s.trim(); while (c.startsWith("(") && c.endsWith(")") && scan(c, (i, d) => !(d === 0 && i < c.length - 1))) c = c.slice(1, -1).trim(); return c; };
  const canon = (raw) => { const inn = strip(raw), ps = splitAnd(inn); return ps.length === 1 ? inn : ps.flatMap((p) => { const sb = strip(p), sp = splitAnd(sb); return (sp.length > 1 ? sp : [sb]).map((x) => `(${canon(x)})`); }).join(" AND "); };
  let out = "", pos = 0;
  while (pos < stmt.length) {
    const idx = stmt.indexOf(" CHECK (", pos);
    if (idx === -1) { out += stmt.slice(pos); break; }
    out += stmt.slice(pos, idx);
    let end = idx + 7, d = 0, q = false;
    for (; end < stmt.length; end++) {
      const c = stmt[end];
      if (q) { if (c === "'") { if (stmt[end + 1] === "'") end++; else q = false; } continue; }
      if (c === "'") { q = true; continue; }
      if (c === "(") d++; else if (c === ")" && --d === 0) break;
    }
    out += ` CHECK ((${canon(stmt.slice(idx + 8, end))}))`;
    pos = end + 1;
  }
  return out;
}

export function normalizeSchemaDump(dumpText, { databaseName }) {
  const stmts = splitSqlStatements(dumpText).map((s) => normalizeCheckConstraints(replaceDbTokenInStatement(s, databaseName).replace(/\r\n/gu, NL)));
  const kindOf = (s) => (/^(?:GRANT|REVOKE)\s+/u.test(s) ? "acl" : /^CREATE\s+POLICY\s+/u.test(s) ? "pol" : /^ALTER\s+DEFAULT\s+PRIVILEGES\s+/u.test(s) ? "def" : null);
  const out = [];
  for (let i = 0; i < stmts.length;) {
    const k = kindOf(stmts[i]);
    if (!k) { out.push(stmts[i++]); continue; }
    const start = i; while (i < stmts.length && kindOf(stmts[i]) === k) i++;
    out.push(...lexSort(stmts.slice(start, i)));
  }
  return out;
}

function canonicalizeAlterRoleWith(stmt) {
  const m = /^(ALTER\s+ROLE\s+\S+\s+WITH\s+)([\s\S]+);$/u.exec(stmt);
  if (!m) return stmt;
  const tokens = [], rest = m[2].trim();
  for (let i = 0; i < rest.length;) {
    while (i < rest.length && /\s/u.test(rest[i])) i++;
    if (i >= rest.length) break;
    const t = /^(?:CONNECTION\s+LIMIT\s+-?\d+|VALID\s+UNTIL\s+'(?:''|[^'])*'|\S+)/iu.exec(rest.slice(i))[0];
    tokens.push(t.replace(/^CONNECTION\s+LIMIT\s+/iu, "CONNECTION LIMIT ").replace(/^VALID\s+UNTIL\s+/iu, "VALID UNTIL "));
    i += t.length;
  }
  return `${m[1]}${lexSort(tokens).join(" ")};`;
}

export function normalizeGlobalsDump(dumpText, allowedRoles) {
  const allowed = new Set(allowedRoles);
  return lexSort(splitSqlStatements(dumpText).filter((s) => {
    const cr = /^(?:CREATE|ALTER)\s+ROLE\s+("(?:""|[^"])+"|[^\s;]+)/u.exec(s);
    if (cr) return allowed.has(unquoteIdent(cr[1]));
    const gr = /^GRANT\s+("(?:""|[^"])+"|[^\s;]+)\s+TO\s+("(?:""|[^"])+"|[^\s;]+)/u.exec(s);
    return Boolean(gr && allowed.has(unquoteIdent(gr[1])) && allowed.has(unquoteIdent(gr[2])));
  }).map((s) => canonicalizeAlterRoleWith(s.replace(/\r\n/gu, NL))));
}

export function buildClosedSchemaAllowlist({ bypassRoles = [], rowSecuredTables = [], openlupAdminStatements = [], authHostGrantStatements = [] } = {}) {
  const requiredTargetStatements = [], targetOnly = new Set([...openlupAdminStatements, ...authHostGrantStatements]);
  for (const { schema, table } of rowSecuredTables) {
    for (const role of bypassRoles) {
      const stmt = `CREATE POLICY ${pgIdent(`openlup_bypass_${role}`)} ON ${pgIdent(schema)}.${pgIdent(table)} TO ${pgIdent(role)} USING (true) WITH CHECK (true);`;
      targetOnly.add(stmt); requiredTargetStatements.push(stmt);
    }
  }
  return { sourceOnly: new Set(), targetOnly, requiredTargetStatements };
}

export function buildClosedGlobalsAllowlist({ sourceGlobals, guardedWriterRole = DEFAULT_GUARDED_WRITER_ROLE, sourceGrantor = null, targetGrantor = null }) {
  const sourceOnly = new Set(), targetOnly = new Set();
  for (const stmt of sourceGlobals) {
    const m = /^ALTER\s+ROLE\s+(postgres|service_role)\s+WITH\s+([\s\S]+);$/u.exec(stmt);
    if (!m) continue;
    const next = canonicalizeAlterRoleWith(`ALTER ROLE ${m[1]} WITH ${m[2].split(/\s+/u).map((t) => (t === "BYPASSRLS" ? "NOBYPASSRLS" : m[1] === "postgres" && t === "REPLICATION" ? "NOREPLICATION" : t)).join(" ")};`);
    if (next !== stmt) { sourceOnly.add(stmt); targetOnly.add(next); }
  }
  if (sourceGrantor && targetGrantor && sourceGrantor !== targetGrantor) {
    const w = pgIdent(guardedWriterRole);
    sourceOnly.add(`GRANT ${w} TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY ${pgIdent(sourceGrantor)};`);
    targetOnly.add(`GRANT ${w} TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY ${pgIdent(targetGrantor)};`);
  }
  return { sourceOnly, targetOnly, requiredTargetStatements: [] };
}

export function diffNormalizedStatements(sourceStatements, targetStatements, allowlist, label) {
  const count = (l) => l.reduce((m, s) => m.set(s, (m.get(s) ?? 0) + 1), new Map());
  const srcC = count(sourceStatements), dstC = count(targetStatements), diffs = [];
  for (const [s, n] of srcC) if (n - (dstC.get(s) ?? 0) > 0 && !(n - (dstC.get(s) ?? 0) === 1 && allowlist.sourceOnly.has(s))) diffs.push(`- ${s}`);
  for (const [s, n] of dstC) if (n - (srcC.get(s) ?? 0) > 0 && !(n - (srcC.get(s) ?? 0) === 1 && allowlist.targetOnly.has(s))) diffs.push(`+ ${s}`);
  for (const s of allowlist.requiredTargetStatements ?? []) if (!dstC.has(s)) diffs.push(`! missing expected target statement: ${s}`);
  if (diffs.length) throw new Error(`parity_diff_failed (${label}):${NL}${diffs.slice(0, 30).join(NL)}`);
  const remS = sourceStatements.filter((s) => !(allowlist.sourceOnly.has(s) && !dstC.has(s)));
  const remD = targetStatements.filter((s) => !(allowlist.targetOnly.has(s) && !srcC.has(s)));
  if (remS.join(NL) !== remD.join(NL)) {
    const idx = remS.findIndex((s, p) => remD[p] !== s);
    throw new Error(`parity_order_mismatch (${label}) at #${idx}:${NL}- ${remS[idx] ?? "<eof>"}${NL}+ ${remD[idx] ?? "<eof>"}`);
  }
}

export function buildOpenlupAdminAllowlistStatements(bypassPoliciesSql, targetAdmin = "postgres") {
  const fnMatch = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+openlup_admin\.apply_bypass_policies\([\s\S]+?\$\$([\s\S]+?)\$\$\s*;/u.exec(bypassPoliciesSql);
  if (!fnMatch) throw new Error("cannot extract apply_bypass_policies body from bypass-policies SQL block");
  const a = pgIdent(targetAdmin);
  return [
    "CREATE SCHEMA openlup_admin;", `ALTER SCHEMA openlup_admin OWNER TO ${a};`,
    `CREATE FUNCTION openlup_admin.apply_bypass_policies(fix boolean DEFAULT false) RETURNS void${NL}    LANGUAGE plpgsql${NL}    SET search_path TO 'pg_catalog'${NL}    AS $$${fnMatch[1]}$$;`,
    `ALTER FUNCTION openlup_admin.apply_bypass_policies(fix boolean) OWNER TO ${a};`,
    `CREATE TABLE openlup_admin.bypass_role (${NL}    role regrole NOT NULL${NL});`,
    `ALTER TABLE openlup_admin.bypass_role OWNER TO ${a};`,
    `ALTER TABLE ONLY openlup_admin.bypass_role${NL}    ADD CONSTRAINT bypass_role_pkey PRIMARY KEY (role);`,
    "REVOKE ALL ON FUNCTION openlup_admin.apply_bypass_policies(fix boolean) FROM PUBLIC;",
    `GRANT ALL ON FUNCTION openlup_admin.apply_bypass_policies(fix boolean) TO ${a};`,
  ];
}

export const buildAuthHostGrantAllowlistStatements = (targetAdmin = "postgres") => {
  const a = pgIdent(targetAdmin);
  return [
    `GRANT ALL ON TABLE auth.identities TO ${a};`, `GRANT SELECT ON TABLE auth.identities TO ${a} WITH GRANT OPTION;`,
    `GRANT ALL ON TABLE auth.users TO ${a};`, `GRANT SELECT ON TABLE auth.users TO ${a} WITH GRANT OPTION;`,
    `GRANT ALL ON FUNCTION auth.jwt() TO ${a};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON SEQUENCES TO ${a};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON FUNCTIONS TO ${a};`,
    `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_auth_admin IN SCHEMA auth GRANT ALL ON TABLES TO ${a};`,
  ];
};

export function assertMatchingDatabaseProperties(srcProps, dstProps) {
  const diffs = DB_PROPERTY_KEYS.filter((k) => String(srcProps[k] ?? "") !== String(dstProps[k] ?? "")).map((k) => `${k}: source=${srcProps[k] ?? ""} vs target=${dstProps[k] ?? ""}`);
  if (diffs.length) throw new Error(`restore_db_property_mismatch: ${diffs.join("; ")}`);
}

export function assertMatchingDataDigests(srcDigests, dstDigests, label) {
  const sk = [...srcDigests.keys()].sort(), dk = [...dstDigests.keys()].sort();
  if (sk.join(NL) !== dk.join(NL)) throw new Error(`data_parity_inventory_mismatch (${label}): source=[${sk.join(",")}] vs target=[${dk.join(",")}]`);
  const diffs = sk.filter((k) => { const a = srcDigests.get(k), b = dstDigests.get(k); return a.relkind !== b.relkind || a.populated !== b.populated || a.rowCount !== b.rowCount || a.contentHash !== b.contentHash; })
    .map((k) => `${k}: source=${JSON.stringify(srcDigests.get(k))} vs target=${JSON.stringify(dstDigests.get(k))}`);
  if (diffs.length) throw new Error(`data_parity_mismatch (${label}):${NL}${diffs.join(NL)}`);
}

export function filterRestoreToc(tocText, { allowedRoles, excludeHostProvidedPgTrgm = false } = {}) {
  const allowed = new Set([...(allowedRoles ?? []), "pg_database_owner", "PUBLIC", "-"]), kept = [], disallowed = new Set();
  for (const line of tocText.split(NL)) {
    if (!line || line.startsWith(";")) continue;
    if (/^\d+; \d+ \d+ SCHEMA - (?:auth|public) \S+$/u.test(line)) continue;
    if (/^\d+; \d+ \d+ (?:(?:COMMENT|SECURITY LABEL|ACL) - )?(?:EVENT TRIGGER|PUBLICATION|SUBSCRIPTION)\b/u.test(line)) continue;
    if (excludeHostProvidedPgTrgm && /^\d+; \d+ \d+ (?:EXTENSION - |(?:COMMENT|SECURITY LABEL) - EXTENSION )pg_trgm ?$/u.test(line)) continue;
    const owner = /\s([^\s]+)$/u.exec(line)?.[1] ?? "";
    if (allowedRoles && owner && !/^\d+; \d+ \d+ (?:EXTENSION|COMMENT|ACL|DEFAULT ACL|SEQUENCE SET)\b/u.test(line) && !allowed.has(owner)) disallowed.add(owner);
    kept.push(line);
  }
  if (disallowed.size) throw new Error(`restore_archive_unlisted_roles: ${[...disallowed].sort().join(", ")}`);
  return kept;
}

// Extract every `<!-- openlup-sql: <name> -->` fenced SQL block byte-for-byte.
export function extractSqlBlocks(markdown, requiredNames = SQL_BLOCK_NAMES) {
  if (typeof markdown !== "string") throw new Error("guide markdown must be a string");
  const lines = markdown.split(NL);
  const blocks = new Map();

  for (let i = 0; i < lines.length; i++) {
    const marker = MARKER_PATTERN.exec(lines[i]);
    if (!marker) continue;
    const name = marker[1];
    if (blocks.has(name)) throw new Error(`duplicate openlup-sql block: ${name}`);
    if (lines[i + 1] !== `${FENCE}sql`) {
      throw new Error(`openlup-sql block ${name} must be immediately followed by a ${FENCE}sql fence`);
    }
    const body = [];
    let closed = false;
    for (let j = i + 2; j < lines.length; j++) {
      if (lines[j] === FENCE) {
        closed = true;
        i = j;
        break;
      }
      body.push(lines[j]);
    }
    if (!closed) throw new Error(`unterminated sql fence for openlup-sql block: ${name}`);
    blocks.set(name, body.length ? `${body.join(NL)}${NL}` : "");
  }

  for (const name of requiredNames) {
    if (!blocks.has(name)) throw new Error(`missing required openlup-sql block: ${name}`);
  }
  return Object.fromEntries(blocks);
}

export function readGuideSqlBlocks(checkout = root, requiredNames = SQL_BLOCK_NAMES) {
  const guidePath = join(checkout, GUIDE_PAGE_RELATIVE_PATH);
  return extractSqlBlocks(readFileSync(guidePath, "utf8"), requiredNames);
}

// Bind replay to committed migration bytes before starting any disposable container.
export function readManagedMigrationChain(checkout = root) {
  const folder = join(checkout, "supabase/migrations");
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) {
    throw new Error("invalid managed migration directory");
  }
  const { binary, path: gitPath } = resolveGitExecutable();
  const result = spawnSync(
    binary,
    ["--no-replace-objects", "-C", checkout, "ls-tree", "-r", "-z", "HEAD", "--", "supabase/migrations"],
    { encoding: "utf8", env: { ...processEnvironment, PATH: gitPath } },
  );
  if (result.error || result.status !== 0) throw new Error("cannot read committed supabase/migrations");
  const files = result.stdout
    .split(NUL)
    .filter(Boolean)
    .map((entry) => {
      const [meta, path] = entry.split(TAB);
      const [mode, type, oid] = meta.split(" ");
      if (mode !== "100644" || type !== "blob") throw new Error(`invalid migration entry: ${path}`);
      const name = path.slice("supabase/migrations/".length);
      if (name.includes("/") || !name.endsWith(".sql")) throw new Error(`unexpected migration path: ${path}`);
      return { name, oid };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (!files.length) throw new Error("no managed migrations found in HEAD");
  return files.map(({ name, oid }) => {
    const blob = spawnSync(binary, ["--no-replace-objects", "-C", checkout, "cat-file", "blob", oid], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...processEnvironment, PATH: gitPath },
    });
    if (blob.error || blob.status !== 0) throw new Error(`cannot read committed migration ${name}`);
    return { name, sql: blob.stdout };
  });
}

function signHs256Jwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}

function redactArgs(args) {
  return args.map((arg) => arg.replace(/((?:PGPASSWORD|POSTGRES_PASSWORD|GOTRUE_JWT_SECRET|PGRST_JWT_SECRET|GOTRUE_DB_DATABASE_URL|PGRST_DB_URI)=).*/u, "$1<redacted>"));
}

function must(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${redactArgs(args).join(" ")} exited ${result.status}${NL}${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function readJsonOk(response, label) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${label} failed: HTTP ${response.status} ${text}`);
  return JSON.parse(text);
}

function psql(container, { user, password, input, database = "postgres", singleTransaction = false, tuplesOnly = false }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  args.push(container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1");
  if (tuplesOnly) args.push("-t", "-A");
  if (singleTransaction) args.push("-1");
  args.push("-h", "127.0.0.1", "-U", user, "-d", database);
  return must("docker", args, { input });
}

function psqlExpectFail(container, { user, password, input, database = "postgres" }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  args.push(container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", user, "-d", database);
  const result = run("docker", args, { input });
  if (result.error) throw result.error;
  if (result.status === 0) throw new Error("expected psql statement to fail, but it succeeded");
  return `${result.stderr}${NL}${result.stdout}`;
}

async function waitForHttp(url, { timeoutMs = 45_000, headers = {} } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers });
      if (response.ok) return response;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  throw new Error(`timed out waiting for ${url} (${lastError})`);
}

function publishedPort(container, internalPort) {
  const out = must("docker", ["port", container, `${internalPort}/tcp`]).trim();
  const match = /:(\d+)$/u.exec(out.split(NL)[0] ?? "");
  if (!match) throw new Error(`cannot parse published port for ${container}:${internalPort}: ${out}`);
  return Number(match[1]);
}

function assertNoVolumeMounts(container, label) {
  const raw = must("docker", ["inspect", "-f", "{{json .Mounts}}", container]).trim();
  const mounts = JSON.parse(raw || "[]");
  const volumes = mounts.filter((mount) => mount?.Type === "volume");
  assert(
    volumes.length === 0,
    `expected zero Docker volumes on ${label} container ${container}, found: ${JSON.stringify(volumes)}`,
  );
}

const captureError = (fn) => { try { fn(); return null; } catch (error) { return error instanceof Error ? error : new Error(String(error)); } };
const dbExec = (container, database, user, password) => (sql, opts = {}) => psql(container, { database, user, password, input: `${sql}${NL}`, ...opts });
const authEnvArgs = (dbUrl, jwtSecret, extra = []) => [
  "-e", "GOTRUE_DB_DRIVER=postgres", "-e", `GOTRUE_DB_DATABASE_URL=${dbUrl}`,
  "-e", "GOTRUE_API_HOST=0.0.0.0", "-e", "GOTRUE_API_PORT=9999",
  "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999", "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
  "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`, ...extra,
];

async function startPostgresContainer({ name, alias, network, bootstrapPassword, postgresImage, labels, containers }) {
  containers.push(name);
  must("docker", ["run", "-d", "--name", name, "--pull=never", ...labels, "--tmpfs", "/var/lib/postgresql/data", "--network", network, "--network-alias", alias, "-e", "POSTGRES_USER=ci_bootstrap", "-e", `POSTGRES_PASSWORD=${bootstrapPassword}`, "-e", "POSTGRES_DB=postgres", postgresImage]);
  assertNoVolumeMounts(name, alias);
  for (let i = 0; i < 120; i++) {
    if (run("docker", ["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", "postgres"]).status === 0) return;
    if (must("docker", ["inspect", "-f", "{{.State.Running}}", name]).trim() !== "true") break;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error(`PostgreSQL ${name} did not become ready:${NL}${run("docker", ["logs", "--tail", "40", name]).stderr}`);
}

function queryDbProperties(exec) {
  return JSON.parse(exec(
    "SELECT json_build_object('encoding', pg_encoding_to_char(encoding), 'datlocprovider', datlocprovider::text, 'datcollate', coalesce(datcollate, ''), 'datctype', coalesce(datctype, ''), 'datlocale', coalesce(datlocale, ''), 'daticurules', coalesce(daticurules, ''), 'datcollversion', coalesce(datcollversion, ''))::text FROM pg_catalog.pg_database WHERE datname = current_database();",
    { tuplesOnly: true },
  ).trim());
}

function buildCreateDatabaseSql(targetDb, p, owner = "postgres") {
  const opts = [`OWNER ${pgIdent(owner)}`, "TEMPLATE template0", `ENCODING ${quoteLit(p.encoding)}`];
  if (p.datlocprovider === "i") {
    opts.push("LOCALE_PROVIDER 'icu'");
    if (p.datlocale) opts.push(`ICU_LOCALE ${quoteLit(p.datlocale)}`);
    if (p.daticurules) opts.push(`ICU_RULES ${quoteLit(p.daticurules)}`);
  } else {
    opts.push(`LOCALE_PROVIDER ${p.datlocprovider === "b" ? "'builtin'" : "'libc'"}`);
    if (p.datlocale && p.datlocprovider === "b") opts.push(`LOCALE ${quoteLit(p.datlocale)}`);
  }
  if (p.datcollate) opts.push(`LC_COLLATE ${quoteLit(p.datcollate)}`);
  if (p.datctype) opts.push(`LC_CTYPE ${quoteLit(p.datctype)}`);
  return `CREATE DATABASE ${pgIdent(targetDb)} WITH ${opts.join(" ")};`;
}

function captureDbSettingsAndAclsSql(exec, targetDb) {
  const tLit = quoteLit(targetDb), tId = pgIdent(targetDb);
  return exec([
    `SELECT format('ALTER DATABASE %I SET %s;', ${tLit}, split_part(s, '=', 1) || ' = ' || quote_literal(substr(s, strpos(s, '=') + 1))) FROM pg_catalog.pg_db_role_setting rs JOIN pg_catalog.pg_database d ON d.oid = rs.setdatabase CROSS JOIN LATERAL unnest(rs.setconfig) AS s WHERE d.datname = current_database() AND rs.setrole = 0`,
    `UNION ALL SELECT format('ALTER ROLE %I IN DATABASE %I SET %s;', r.rolname, ${tLit}, split_part(s, '=', 1) || ' = ' || quote_literal(substr(s, strpos(s, '=') + 1))) FROM pg_catalog.pg_db_role_setting rs JOIN pg_catalog.pg_database d ON d.oid = rs.setdatabase JOIN pg_catalog.pg_roles r ON r.oid = rs.setrole CROSS JOIN LATERAL unnest(rs.setconfig) AS s WHERE d.datname = current_database() AND rs.setrole <> 0`,
    `UNION ALL SELECT 'REVOKE ALL ON DATABASE ${tId} FROM PUBLIC;' FROM pg_catalog.pg_database d WHERE d.datname = current_database() AND d.datacl IS NOT NULL`,
    `UNION ALL SELECT format('GRANT %s ON DATABASE %I TO %s%s;', a.privilege_type, ${tLit}, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END, CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END) FROM pg_catalog.pg_database d CROSS JOIN LATERAL aclexplode(d.datacl) AS a LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee WHERE d.datname = current_database() AND d.datacl IS NOT NULL AND a.grantee <> d.datdba;`,
  ].join(NL), { tuplesOnly: true }).trim();
}

function preflightSourceDatabase(exec, { allowedRoles, selectedSchemas, targetMajorVersion = 17 }) {
  const major = Math.floor(Number(exec("SHOW server_version_num;", { tuplesOnly: true }).trim()) / 10000);
  if (major !== targetMajorVersion) throw new Error(`restore_pg_major_mismatch: source=${major} target=${targetMajorVersion}`);
  const roleArr = `ARRAY[${allowedRoles.map(quoteLit).join(",")}]::text[]`;
  const schemaArr = `ARRAY[${selectedSchemas.map(quoteLit).join(",")}]::text[]`;
  const findings = exec([
    "SELECT kind || ': ' || detail FROM (",
    `  SELECT 'unmanaged_role' AS kind, r.rolname AS detail FROM pg_catalog.pg_roles r WHERE r.rolname NOT LIKE 'pg\\_%' ESCAPE '\\' AND NOT (r.rolname = ANY(${roleArr}))`,
    `    AND (NOT r.rolsuper OR EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY(${schemaArr}) AND c.relowner = r.oid)`,
    `      OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = ANY(${schemaArr}) AND p.proowner = r.oid AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'))`,
    `      OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n WHERE n.nspname = ANY(${schemaArr}) AND n.nspowner = r.oid))`,
    "  UNION ALL SELECT 'disallowed_extension', e.extname || '@' || n.nspname || ':' || r.rolname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace JOIN pg_catalog.pg_roles r ON r.oid = e.extowner WHERE e.extname NOT IN ('plpgsql', 'pg_trgm') OR (e.extname = 'pg_trgm' AND (n.nspname NOT IN ('public', 'extensions') OR r.rolname <> 'postgres'))",
    "  UNION ALL SELECT 'event_trigger', evtname FROM pg_catalog.pg_event_trigger",
    "  UNION ALL SELECT 'restrictive_policy', n.nspname || '.' || c.relname || '.' || p.polname FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth') AND NOT p.polpermissive AND EXISTS (SELECT 1 FROM unnest(p.polroles) AS pr(oid) WHERE pr.oid = 0::oid OR pg_has_role('postgres', pr.oid, 'USAGE') OR pg_has_role('service_role', pr.oid, 'USAGE'))",
    "  UNION ALL SELECT 'unlisted_bypass_inheritor', r.rolname || '->' || b.rolname FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_roles b ON b.rolname IN ('postgres', 'service_role') WHERE NOT r.rolsuper AND r.rolname NOT IN ('postgres', 'service_role') AND pg_has_role(r.oid, b.oid, 'USAGE')",
    ") f ORDER BY kind, detail;",
  ].join(NL), { tuplesOnly: true }).trim().split(NL).filter(Boolean);
  if (findings.length) throw new Error(`restore_preflight_refused: ${findings.join("; ")}`);
  const pgTrgmSchema = exec("SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm';", { tuplesOnly: true }).trim() || null;
  const openlupAdminPresent = exec("SELECT pg_catalog.to_regnamespace('openlup_admin') IS NOT NULL;", { tuplesOnly: true }).trim() === "t";
  return { pgTrgmSchema, openlupAdminPresent };
}

function captureDataDigests(exec, schemas) {
  const schemaArr = `ARRAY[${schemas.map(quoteLit).join(",")}]::text[]`;
  const invRows = exec(
    `SELECT n.nspname || '|' || c.relname || '|' || c.relkind::text || '|' || c.relispopulated::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY(${schemaArr}) AND c.relkind IN ('r', 'm') AND NOT (n.nspname = 'openlup_admin' AND c.relname = 'bypass_role') ORDER BY n.nspname, c.relname;`,
    { tuplesOnly: true },
  ).trim().split(NL).filter(Boolean);
  const gucs = ["SET search_path = '';", "SET timezone = 'UTC';", "SET extra_float_digits = 0;", "SET bytea_output = 'hex';", "SET datestyle = 'ISO, MDY';", "SET intervalstyle = 'postgres';"];
  const meta = invRows.map((line) => { const [schema, rel, relkind, pop] = line.split("|"); return { key: `${schema}.${rel}`, schema, rel, relkind, populated: pop === "true" || pop === "t" }; });
  const hashSql = meta.filter((m) => m.populated).map((m) => `SELECT ${quoteLit(m.key)} || '|' || count(*)::bigint::text || '|' || coalesce(md5(string_agg(h, '' ORDER BY h COLLATE "C")), md5('')) FROM (SELECT md5(t::text) AS h FROM ${quoteIdent(m.schema)}.${quoteIdent(m.rel)} AS t) AS rows;`);
  const byKey = new Map();
  if (hashSql.length) {
    for (const dl of exec([...gucs, ...hashSql].join(NL), { tuplesOnly: true, singleTransaction: true }).trim().split(NL).filter(Boolean)) {
      const [k, rowCount, contentHash] = dl.split("|");
      byKey.set(k, { rowCount, contentHash });
    }
  }
  return new Map(meta.map((m) => [m.key, { relkind: m.relkind, populated: m.populated, ...(byKey.get(m.key) ?? { rowCount: "0", contentHash: "" }) }]));
}

function runPgDump(container, { database, user, password, args, binary = false }) {
  const res = spawnSync("docker", ["exec", "-e", `PGPASSWORD=${password}`, container, "pg_dump", ...args, "-h", "127.0.0.1", "-U", user, "-d", database], { maxBuffer: 128 * 1024 * 1024, encoding: binary ? undefined : "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`pg_dump failed: ${res.stderr?.toString("utf8")}`);
  return res.stdout;
}

function applyManagedRolesFromGlobals(dstAdmin, { sourceGlobals, allowedRoles, blocks, authenticatorPassword, authAdminPassword }) {
  dstAdmin(blocks["bootstrap-roles"]);
  dstAdmin(`ALTER ROLE authenticator PASSWORD ${quoteLit(authenticatorPassword)};${NL}ALTER ROLE supabase_auth_admin PASSWORD ${quoteLit(authAdminPassword)};`);
  const allowed = new Set(allowedRoles), superOnly = new Set(["SUPERUSER", "NOSUPERUSER", "BYPASSRLS", "NOBYPASSRLS", "REPLICATION", "NOREPLICATION"]);
  const createSql = [], alterSql = [];
  for (const stmt of sourceGlobals) {
    const cr = /^CREATE\s+ROLE\s+("(?:""|[^"])+"|[^\s;]+);$/u.exec(stmt);
    if (cr) { const r = unquoteIdent(cr[1]); if (allowed.has(r) && r !== "postgres") createSql.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(r)}) THEN CREATE ROLE ${pgIdent(r)}; END IF; END $$;`); continue; }
    const aw = /^ALTER\s+ROLE\s+("(?:""|[^"])+"|\S+)\s+WITH\s+([\s\S]+);$/u.exec(stmt);
    if (aw) {
      const r = unquoteIdent(aw[1]);
      if (!allowed.has(r) || r === "postgres") continue;
      const safe = aw[2].split(/\s+/u).filter((t) => !superOnly.has(t));
      if (safe.length) alterSql.push(`ALTER ROLE ${pgIdent(r)} WITH ${safe.join(" ")};`);
      continue;
    }
    if (/^ALTER\s+ROLE\s+\S+\s+SET\s+/u.test(stmt)) alterSql.push(stmt);
  }
  if (createSql.length || alterSql.length) dstAdmin([...createSql, ...alterSql].join(NL));
}

function restoreAndVerifyDatabase({
  srcContainer, dstContainer, srcDb, dstDb, srcBootstrapPassword, dstBootstrapPassword, dstAdminPassword,
  dstAuthenticatorPassword, dstAuthAdminPassword, blocks, migrations, allowedRoles, adopterRoles = [],
  guardedWriterRole = DEFAULT_GUARDED_WRITER_ROLE, extraSchemas = [], label, skipSourceMvRefresh = false,
  targetCreateSqlOverride = null, preExistingTargetDb = false, injectTargetFaultAfterRestore = null, injectRestoreFailure = false,
}) {
  const srcBoot = dbExec(srcContainer, srcDb, "ci_bootstrap", srcBootstrapPassword);
  const dstBootRoot = dbExec(dstContainer, "postgres", "ci_bootstrap", dstBootstrapPassword);
  const dstBoot = dbExec(dstContainer, dstDb, "ci_bootstrap", dstBootstrapPassword);
  const dstAdmin = dbExec(dstContainer, dstDb, "postgres", dstAdminPassword);

  const baseSchemas = [...new Set([...BASE_SELECTED_SCHEMAS, ...extraSchemas])];
  const { pgTrgmSchema, openlupAdminPresent } = preflightSourceDatabase(srcBoot, { allowedRoles, selectedSchemas: baseSchemas });
  const selectedSchemas = pgTrgmSchema === "extensions" ? [...new Set([...baseSchemas, "extensions"])] : baseSchemas;
  const selectionFlags = buildSelectionFlags({ schemas: selectedSchemas, includePgTrgm: Boolean(pgTrgmSchema) });

  if (!skipSourceMvRefresh) {
    const schemaArr = `ARRAY[${selectedSchemas.map(quoteLit).join(",")}]::text[]`;
    const mvs = srcBoot(`SELECT format('%I.%I', n.nspname, c.relname) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY(${schemaArr}) AND c.relkind = 'm' AND c.relispopulated ORDER BY 1;`, { tuplesOnly: true }).trim().split(NL).filter(Boolean);
    if (mvs.length) srcBoot(mvs.map((mv) => `REFRESH MATERIALIZED VIEW ${mv};`).join(NL));
  }

  const srcProps = queryDbProperties(srcBoot);
  const dbSettingsAndAclsSql = captureDbSettingsAndAclsSql(srcBoot, dstDb);
  const dumpBytes = runPgDump(srcContainer, { database: srcDb, user: "ci_bootstrap", password: srcBootstrapPassword, args: ["--format=custom", "--no-publications", "--no-subscriptions", ...selectionFlags], binary: true });
  const srcSchemaDump = runPgDump(srcContainer, { database: srcDb, user: "ci_bootstrap", password: srcBootstrapPassword, args: ["--schema-only", "--create", "--format=plain", "--no-publications", "--no-subscriptions", ...selectionFlags] });
  const srcGlobals = normalizeGlobalsDump(must("docker", ["exec", "-e", `PGPASSWORD=${srcBootstrapPassword}`, srcContainer, "pg_dumpall", "--globals-only", "--no-role-passwords", "-h", "127.0.0.1", "-U", "ci_bootstrap"]), allowedRoles);
  const srcDigests = captureDataDigests(srcBoot, selectedSchemas);

  let createdTargetDb = false;
  try {
    if (!preExistingTargetDb) { dstBootRoot(targetCreateSqlOverride ?? buildCreateDatabaseSql(dstDb, srcProps, "postgres")); createdTargetDb = true; }
    const nonEmpty = dstAdmin(EMPTY_DATABASE_CHECK_SQL, { tuplesOnly: true }).trim().split(NL).filter(Boolean);
    if (nonEmpty.length) throw new Error(`database_not_empty: ${nonEmpty.join(", ")}`);
    assertMatchingDatabaseProperties(srcProps, queryDbProperties(dstAdmin));
    const adminFlags = dstBoot("SELECT rolsuper, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = 'postgres';", { tuplesOnly: true }).trim();
    assert(adminFlags === "f|f|f", `[${label}] target postgres holds disallowed privileges: ${adminFlags}`);

    if (pgTrgmSchema === "public") dstAdmin("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;");
    applyManagedRolesFromGlobals(dstAdmin, { sourceGlobals: srcGlobals, allowedRoles, blocks, authenticatorPassword: dstAuthenticatorPassword, authAdminPassword: dstAuthAdminPassword });
    if (dbSettingsAndAclsSql) dstAdmin(dbSettingsAndAclsSql);

    // Step 4: Single-pass pg_restore inside guarded-role & adopter-owner try/finally envelope.
    const stem = `/tmp/${label.replace(/[^a-z0-9]/giu, "_")}`;
    must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${stem}.dump`], { input: dumpBytes });
    const tocLines = filterRestoreToc(must("docker", ["exec", dstContainer, "pg_restore", "--list", `${stem}.dump`]), { allowedRoles, excludeHostProvidedPgTrgm: pgTrgmSchema === "public" });
    must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${stem}.list`], { input: `${tocLines.join(NL)}${NL}` });

    const envelopeRoles = [...new Set([guardedWriterRole, ...adopterRoles])].filter((r) => dstAdmin(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(r)});`, { tuplesOnly: true }).trim() === "t");
    const writerExists = envelopeRoles.includes(guardedWriterRole);
    const hadCreate = writerExists && dstAdmin(`SELECT pg_catalog.has_schema_privilege(${quoteLit(guardedWriterRole)}, 'public', 'CREATE');`, { tuplesOnly: true }).trim() === "t";
    try {
      const grants = [...envelopeRoles.map((r) => `GRANT ${pgIdent(r)} TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;`), ...(writerExists && !hadCreate ? [`GRANT CREATE ON SCHEMA public TO ${pgIdent(guardedWriterRole)};`] : [])];
      if (grants.length) dstAdmin(grants.join(NL));
      if (injectRestoreFailure) throw new Error("planted_restore_failure");
      const restoreSql = must("docker", ["exec", dstContainer, "pg_restore", "--exit-on-error", "--no-publications", "--no-subscriptions", "-L", `${stem}.list`, "-f", "-", `${stem}.dump`]);
      dstAdmin(`${pgTrgmSchema === "public" ? `SELECT public.similarity('a', 'a');${NL}` : ""}${restoreSql}`);
    } finally {
      const revokes = [...(writerExists && !hadCreate ? [`REVOKE CREATE ON SCHEMA public FROM ${pgIdent(guardedWriterRole)};`] : []), ...envelopeRoles.map((r) => `REVOKE ${pgIdent(r)} FROM postgres GRANTED BY postgres;`)];
      if (revokes.length) dstAdmin(revokes.join(NL));
      run("docker", ["exec", dstContainer, "rm", "-f", `${stem}.dump`, `${stem}.list`]);
    }

    // Step 5: Post-restore setup.
    if (dstAdmin("SELECT to_regclass('auth.users') IS NOT NULL;", { tuplesOnly: true }).trim() === "t") {
      dbExec(dstContainer, dstDb, "supabase_auth_admin", dstAuthAdminPassword)(blocks["auth-host-grants"]);
    }
    if (!openlupAdminPresent) dstAdmin(blocks["bypass-policies"]);
    dstAdmin("INSERT INTO openlup_admin.bypass_role (role) VALUES ('service_role'::regrole), ('postgres'::regrole) ON CONFLICT DO NOTHING;\nSELECT openlup_admin.apply_bypass_policies(true);\nNOTIFY pgrst, 'reload schema';");
    if (writerExists) {
      dstAdmin(extractRoleSafetyBlock(migrations, guardedWriterRole));
      const leak = dstAdmin(`SELECT pg_has_role('postgres', ${quoteLit(guardedWriterRole)}, 'SET'), pg_has_role('postgres', ${quoteLit(guardedWriterRole)}, 'USAGE'), has_schema_privilege(${quoteLit(guardedWriterRole)}, 'public', 'CREATE');`, { tuplesOnly: true }).trim();
      assert(leak === "f|f|f", `[${label}] guarded role privilege leak after finally: ${leak}`);
    }
    for (const r of adopterRoles) {
      assert(dstAdmin(`SELECT pg_has_role('postgres', ${quoteLit(r)}, 'SET'), pg_has_role('postgres', ${quoteLit(r)}, 'USAGE');`, { tuplesOnly: true }).trim() === "f|f", `[${label}] adopter role ${r} leaked on postgres`);
    }
    if (injectTargetFaultAfterRestore) injectTargetFaultAfterRestore();

    // Step 6: Schema, globals, and data dump-diff parity.
    const dstSchemaDump = runPgDump(dstContainer, { database: dstDb, user: "ci_bootstrap", password: dstBootstrapPassword, args: ["--schema-only", "--create", "--format=plain", "--no-publications", "--no-subscriptions", ...selectionFlags] });
    const rowSecuredTables = dstAdmin("SELECT n.nspname || '|' || c.relname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth') AND c.relkind IN ('r', 'p') AND c.relrowsecurity ORDER BY 1;", { tuplesOnly: true }).trim().split(NL).filter(Boolean).map((l) => { const [schema, table] = l.split("|"); return { schema, table }; });
    diffNormalizedStatements(
      normalizeSchemaDump(srcSchemaDump, { databaseName: srcDb }),
      normalizeSchemaDump(dstSchemaDump, { databaseName: dstDb }),
      buildClosedSchemaAllowlist({ bypassRoles: ["postgres", "service_role"], rowSecuredTables, openlupAdminStatements: openlupAdminPresent ? [] : buildOpenlupAdminAllowlistStatements(blocks["bypass-policies"]) }),
      `${label}:schema`,
    );
    const dstGlobals = normalizeGlobalsDump(must("docker", ["exec", "-e", `PGPASSWORD=${dstBootstrapPassword}`, dstContainer, "pg_dumpall", "--globals-only", "--no-role-passwords", "-h", "127.0.0.1", "-U", "ci_bootstrap"]), allowedRoles);
    const grantorQ = `SELECT g.rolname FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles mem ON mem.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.grantor WHERE r.rolname = ${quoteLit(guardedWriterRole)} AND mem.rolname = 'postgres' AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option LIMIT 1;`;
    diffNormalizedStatements(srcGlobals, dstGlobals, buildClosedGlobalsAllowlist({
      sourceGlobals: srcGlobals, guardedWriterRole,
      sourceGrantor: writerExists ? srcBoot(grantorQ, { tuplesOnly: true }).trim() || null : null,
      targetGrantor: writerExists ? dstBoot(grantorQ, { tuplesOnly: true }).trim() || null : null,
    }), `${label}:globals`);
    assertMatchingDataDigests(srcDigests, captureDataDigests(dstAdmin, selectedSchemas), `${label}:data`);
  } catch (error) {
    if (createdTargetDb) dstBootRoot(`DROP DATABASE IF EXISTS ${pgIdent(dstDb)} WITH (FORCE);`);
    throw error;
  }
}

async function runRestoreLeg({ runToken, network, labels, containers, blocks, migrations, postgresImage, authImage, postgrestImage, authPin, postgrestPin, elapsed, cliOpts }) {
  const srcContainer = `openlup-managed-services-src-${runToken}`, dstContainer = `openlup-managed-services-dst-${runToken}`;
  const [srcBootPw, dstBootPw, srcAdminPw, dstAdminPw, srcAuthcPw, dstAuthcPw, srcAuthAdmPw, dstAuthAdmPw, jwtSecret] = Array.from({ length: 9 }, () => randomBytes(24).toString("hex"));
  const userPassword = `Restore-${randomBytes(12).toString("hex")}!1`;
  const srcDb = "openlup_managed_source", dstDb = "openlup_restore_target";
  const { guardedWriterRole } = cliOpts;
  const managedRoles = buildManagedRoleSet(cliOpts);

  await Promise.all([
    startPostgresContainer({ name: srcContainer, alias: "srcdb", network, bootstrapPassword: srcBootPw, postgresImage, labels, containers }),
    startPostgresContainer({ name: dstContainer, alias: "dstdb", network, bootstrapPassword: dstBootPw, postgresImage, labels, containers }),
  ]);
  const srcBootRoot = dbExec(srcContainer, "postgres", "ci_bootstrap", srcBootPw);
  const srcBoot = dbExec(srcContainer, srcDb, "ci_bootstrap", srcBootPw);
  const srcAdmin = dbExec(srcContainer, srcDb, "postgres", srcAdminPw);
  const dstBootRoot = dbExec(dstContainer, "postgres", "ci_bootstrap", dstBootPw);
  const dstAdminRoot = dbExec(dstContainer, "postgres", "postgres", dstAdminPw);
  const dstAdmin = dbExec(dstContainer, dstDb, "postgres", dstAdminPw);

  // Simulated managed source (BYPASSRLS/REPLICATION on postgres, BYPASSRLS on service_role, openlup_admin absent per A5-2).
  srcBootRoot(blocks["host-provided"]);
  srcBootRoot(`ALTER ROLE postgres BYPASSRLS REPLICATION PASSWORD ${quoteLit(srcAdminPw)};\nCREATE DATABASE ${srcDb} OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US';`);
  srcAdmin(`CREATE EXTENSION pg_trgm WITH SCHEMA public;\n${blocks["bootstrap-roles"]}`);
  srcBoot(`ALTER ROLE service_role BYPASSRLS;\nALTER ROLE authenticator PASSWORD ${quoteLit(srcAuthcPw)};\nALTER ROLE supabase_auth_admin PASSWORD ${quoteLit(srcAuthAdmPw)};`);
  const srcAuthDbUrl = `postgres://supabase_auth_admin:${srcAuthAdmPw}@srcdb:5432/${srcDb}?search_path=auth&sslmode=disable`;
  const srcAuthMig = `openlup-managed-services-src-auth-mig-${runToken}`, srcAuthC = `openlup-managed-services-src-auth-${runToken}`;
  containers.push(srcAuthMig, srcAuthC);
  must("docker", ["run", "--rm", "--name", srcAuthMig, "--pull=never", ...labels, "--network", network, ...authEnvArgs(srcAuthDbUrl, jwtSecret), authImage, "auth", "migrate"]);
  dbExec(srcContainer, srcDb, "supabase_auth_admin", srcAuthAdmPw)(blocks["auth-host-grants"]);
  for (const m of migrations) srcAdmin(`SELECT public.similarity('a', 'a');${NL}${m.sql}`, { singleTransaction: true });

  // Pre-dump confirmed users on source, then remove source Auth container.
  must("docker", ["run", "-d", "--name", srcAuthC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1::9999", ...authEnvArgs(srcAuthDbUrl, jwtSecret, ["-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated", "-e", "GOTRUE_MAILER_AUTOCONFIRM=true"]), authImage]);
  const srcAuthUrl = `http://127.0.0.1:${publishedPort(srcAuthC, 9999)}`;
  await waitForHttp(`${srcAuthUrl}/health`);
  const nowSec = Math.floor(Date.now() / 1000);
  const serviceJwt = signHs256Jwt({ role: "service_role", aud: "authenticated", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const anonJwt = signHs256Jwt({ role: "anon", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const mkUser = (email) => fetch(`${srcAuthUrl}/admin/users`, { method: "POST", headers: { Authorization: `Bearer ${serviceJwt}`, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: userPassword, email_confirm: true }) }).then((r) => readJsonOk(r, email));
  const [preDumpOwner, preDumpOther] = [await mkUser("pre-dump-owner@example.test"), await mkUser("pre-dump-other@example.test")];
  must("docker", ["rm", "-f", "-v", srcAuthC]);

  const [srcRecipientId] = srcBoot("INSERT INTO public.notification_recipients (email, name, notification_type, active) VALUES ('ops1@example.test', 'Ops One', 'daily_report', true), ('ops2@example.test', 'Ops Two', 'daily_report', true) RETURNING id;", { tuplesOnly: true }).trim().split(NL);
  srcAdmin([
    `INSERT INTO public.settings (key, value) VALUES ('tester_cap', '{"limit":100}'::jsonb), ('internal_witness_only', '{"secret":true}'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`,
    `INSERT INTO public.clients (email, auth_user_id, first_name) VALUES ('pre-dump-owner@example.test', '${preDumpOwner.id}'::uuid, 'PreOwner'), ('pre-dump-other@example.test', '${preDumpOther.id}'::uuid, 'PreOther');`,
    "CREATE TABLE public.restore_mv_source (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO public.restore_mv_source VALUES (1, 'initial'), (2, 'ready');",
    "CREATE MATERIALIZED VIEW public.restore_mv_witness AS SELECT id, label FROM public.restore_mv_source;",
  ].join(NL));
  const srcSuperEval = JSON.parse(srcBoot(`BEGIN; SELECT public.communication_evaluate_email_policy('ops1@example.test', 'admin_notification', 'managed_services_witness', 'internal_admin', 'notification_recipients', '${srcRecipientId}'::uuid)::text; ROLLBACK;`, { tuplesOnly: true }).trim());

  dstBootRoot(`${blocks["host-provided"]}\nALTER ROLE postgres PASSWORD ${quoteLit(dstAdminPw)};`);
  const baseArgs = { srcContainer, dstContainer, srcDb, dstDb, srcBootstrapPassword: srcBootPw, dstBootstrapPassword: dstBootPw, dstAdminPassword: dstAdminPw, dstAuthenticatorPassword: dstAuthcPw, dstAuthAdminPassword: dstAuthAdmPw, blocks, migrations, allowedRoles: managedRoles, adopterRoles: cliOpts.adopterRoles, guardedWriterRole };

  restoreAndVerifyDatabase({ ...baseArgs, label: "restore:main" });
  console.log(`[restore] Main dump-diff restore & parity passed (${elapsed()})`);

  // Step 7: Runtime witnesses on restored target.
  assert(dstAdmin("SELECT count(*) FROM public.notification_recipients;", { tuplesOnly: true }).trim() === "2", "[restore] notification_recipients count mismatch");
  const dstEval = JSON.parse(dstAdmin(`BEGIN; SELECT public.communication_evaluate_email_policy('ops1@example.test', 'admin_notification', 'managed_services_witness', 'internal_admin', 'notification_recipients', '${srcRecipientId}'::uuid)::text; ROLLBACK;`, { tuplesOnly: true }).trim());
  assert(dstEval.allowed === srcSuperEval.allowed && dstEval.reason === srcSuperEval.reason && dstEval.allowed === true, `[restore] email policy mismatch: ${JSON.stringify(dstEval)}`);
  assert(psqlExpectFail(dstContainer, { database: dstDb, user: "postgres", password: dstAdminPw, input: "BEGIN; DROP POLICY openlup_bypass_service_role ON public.notification_recipients; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).includes("missing bypass policy"), "[restore] gap check failed");
  assert(psqlExpectFail(dstContainer, { database: dstDb, user: "postgres", password: dstAdminPw, input: "BEGIN; CREATE POLICY w_restr ON public.notification_recipients AS RESTRICTIVE FOR ALL TO service_role USING (false); SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).includes("restrictive policy"), "[restore] restrictive check failed");
  assert(psqlExpectFail(dstContainer, { database: dstDb, user: "postgres", password: dstAdminPw, input: "BEGIN; CREATE ROLE w_hop_mid NOLOGIN; CREATE ROLE w_hop_leaf NOLOGIN; GRANT service_role TO w_hop_mid WITH INHERIT TRUE; GRANT w_hop_mid TO w_hop_leaf WITH INHERIT TRUE; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).includes("w_hop_leaf"), "[restore] two-hop check failed");

  const dstAuthC = `openlup-managed-services-dst-auth-${runToken}`, dstRestC = `openlup-managed-services-dst-rest-${runToken}`;
  const dstAuthDbUrl = `postgres://supabase_auth_admin:${dstAuthAdmPw}@dstdb:5432/${dstDb}?search_path=auth&sslmode=disable`;
  containers.push(dstAuthC, dstRestC);
  must("docker", ["run", "-d", "--name", dstAuthC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1::9999", ...authEnvArgs(dstAuthDbUrl, jwtSecret, ["-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated", "-e", "GOTRUE_MAILER_AUTOCONFIRM=true"]), authImage]);
  must("docker", ["run", "-d", "--name", dstRestC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1::3000", "-e", `PGRST_DB_URI=postgres://authenticator:${dstAuthcPw}@dstdb:5432/${dstDb}?sslmode=disable`, "-e", "PGRST_DB_SCHEMAS=public", "-e", "PGRST_DB_ANON_ROLE=anon", "-e", `PGRST_JWT_SECRET=${jwtSecret}`, "-e", "PGRST_DB_CHANNEL=pgrst", postgrestImage]);
  const dstAuthUrl = `http://127.0.0.1:${publishedPort(dstAuthC, 9999)}`, dstRestUrl = `http://127.0.0.1:${publishedPort(dstRestC, 3000)}`;
  assert((await (await waitForHttp(`${dstAuthUrl}/health`)).json()).version === authPin.tag, "[restore] Auth version mismatch");
  await waitForHttp(`${dstRestUrl}/`);
  const pwGrant = await readJsonOk(await fetch(`${dstAuthUrl}/token?grant_type=password`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "pre-dump-owner@example.test", password: userPassword }) }), "pre-dump password grant");
  const rfGrant = await readJsonOk(await fetch(`${dstAuthUrl}/token?grant_type=refresh_token`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refresh_token: pwGrant.refresh_token }) }), "pre-dump refresh grant");
  assert(pwGrant.user?.id === preDumpOwner.id && rfGrant.user?.id === preDumpOwner.id, "[restore] pre-dump user token mismatch");
  const anonSettings = await readJsonOk(await fetch(`${dstRestUrl}/settings?select=key`, { headers: { Authorization: `Bearer ${anonJwt}` } }), "restored anon settings");
  assert(anonSettings.some((r) => r.key === "tester_cap") && !anonSettings.some((r) => r.key === "internal_witness_only"), "[restore] anon settings RLS mismatch");
  assert([401, 403].includes((await fetch(`${dstRestUrl}/clients?select=id`, { headers: { Authorization: `Bearer ${anonJwt}` } })).status), "[restore] anon clients must be 401/403");
  const ownerClients = await readJsonOk(await fetch(`${dstRestUrl}/clients?select=auth_user_id`, { headers: { Authorization: `Bearer ${rfGrant.access_token}` } }), "restored owner clients");
  assert(ownerClients.length === 1 && ownerClients[0].auth_user_id === preDumpOwner.id, "[restore] owner clients mismatch");
  must("docker", ["rm", "-f", "-v", dstAuthC, dstRestC]);
  console.log(`[restore] Runtime witnesses (Auth ${authPin.tag}, PostgREST ${postgrestPin.tag}, pre-dump user) passed (${elapsed()})`);

  // Planted-fault witnesses (A5-3: every fault runs on every CI run; targets discarded on failure).
  const assertAbsent = (dbName, tag) => assert(dstBootRoot(`SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname = ${quoteLit(dbName)});`, { tuplesOnly: true }).trim() === "f", `[${tag}] target ${dbName} not discarded`);
  const expectFault = (opts, frags, tag) => {
    const err = captureError(() => restoreAndVerifyDatabase({ ...baseArgs, ...opts, label: tag }));
    for (const f of frags) assert(err?.message.includes(f), `[${tag}] expected "${f}", got: ${err?.message}`);
    if (!opts.preExistingTargetDb) assertAbsent(opts.dstDb, tag);
  };

  expectFault({ dstDb: "w_fault_role_set", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_role_set", "postgres", dstAdminPw)("ALTER ROLE authenticated SET statement_timeout = '9s';") }, ["parity_diff_failed (fault:role-set:globals)", "9s", "8s"], "fault:role-set");
  dstAdminRoot("ALTER ROLE authenticated SET statement_timeout = '8s';");

  const icuCreate = "CREATE DATABASE w_fault_icu OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '&a < b';";
  expectFault({ dstDb: "w_fault_icu", targetCreateSqlOverride: icuCreate }, ["restore_db_property_mismatch", "daticurules"], "fault:icu-rules");
  dstBootRoot(icuCreate);
  assert(runPgDump(dstContainer, { database: "w_fault_icu", user: "ci_bootstrap", password: dstBootPw, args: ["--schema-only", "--create", "--format=plain", "--schema=public"] }).includes("&a < b"), "[fault:icu-rules] --create dump missing ICU_RULES");
  dstBootRoot("DROP DATABASE w_fault_icu WITH (FORCE);");

  srcAdmin("INSERT INTO public.restore_mv_source VALUES (3, 'post-mv-stale');");
  expectFault({ dstDb: "w_fault_stale_mv", skipSourceMvRefresh: true }, ["data_parity_mismatch", "public.restore_mv_witness"], "fault:stale-mv");

  expectFault({ dstDb: "w_fault_db_acl", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_db_acl", "postgres", dstAdminPw)("GRANT CREATE ON DATABASE w_fault_db_acl TO anon; REVOKE CONNECT ON DATABASE w_fault_db_acl FROM PUBLIC;") }, ["parity_diff_failed (fault:db-acl:schema)", "ON DATABASE __DB__"], "fault:db-acl");

  expectFault({ dstDb: "w_fault_cleanup", injectRestoreFailure: true }, ["planted_restore_failure"], "fault:cleanup");
  assert(dstAdminRoot(`SELECT pg_has_role('postgres', ${quoteLit(guardedWriterRole)}, 'SET'), pg_has_role('postgres', ${quoteLit(guardedWriterRole)}, 'USAGE');`, { tuplesOnly: true }).trim() === "f|f", "[fault:cleanup] guarded role leaked");

  expectFault({ dstDb: "w_fault_extra_pol", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_extra_pol", "postgres", dstAdminPw)("CREATE POLICY openlup_bypass_extra_rogue ON public.clients FOR SELECT TO anon USING (true);") }, ["parity_diff_failed (fault:extra-policy:schema)", "openlup_bypass_extra_rogue"], "fault:extra-policy");

  expectFault({
    dstDb: "w_fault_rls_hash",
    injectTargetFaultAfterRestore: () => {
      const fAdmin = dbExec(dstContainer, "w_fault_rls_hash", "postgres", dstAdminPw);
      fAdmin("DROP POLICY openlup_bypass_postgres ON public.notification_recipients; DROP POLICY openlup_bypass_service_role ON public.notification_recipients;");
      assert(psqlExpectFail(dstContainer, { database: "w_fault_rls_hash", user: "postgres", password: dstAdminPw, input: "SELECT openlup_admin.apply_bypass_policies(false);\n" }).includes("missing bypass policy"), "[fault:rls-hash] expected apply_bypass_policies(false) failure");
      assert(captureDataDigests(fAdmin, ["public"]).get("public.notification_recipients")?.rowCount === "0", "[fault:rls-hash] expected restricted postgres to see 0 rows without bypass");
    },
  }, ["parity_diff_failed", "openlup_bypass_postgres"], "fault:rls-hash");

  // Refusal boundaries: J1 non-empty target, rogue role, pgcrypto, wrong pg_trgm owner/schema, event trigger.
  dstBootRoot("CREATE DATABASE w_non_empty OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US';");
  dbExec(dstContainer, "w_non_empty", "postgres", dstAdminPw)("CREATE TABLE public.already_here (id int);");
  expectFault({ dstDb: "w_non_empty", preExistingTargetDb: true }, ["database_not_empty", "pg_class"], "fault:non-empty");
  dstBootRoot("DROP DATABASE w_non_empty WITH (FORCE);");

  srcBootRoot("CREATE ROLE rogue_witness_role NOLOGIN;");
  try {
    assert(captureError(() => preflightSourceDatabase(srcBoot, { allowedRoles: managedRoles, selectedSchemas: BASE_SELECTED_SCHEMAS }))?.message.includes("unmanaged_role: rogue_witness_role"), "[fault:rogue-role] missing refusal");
  } finally { srcBootRoot("DROP ROLE rogue_witness_role;"); }

  for (const [dbName, setupSql, expectFrag] of [
    ["w_src_pgcrypto", "CREATE EXTENSION pgcrypto WITH SCHEMA public;", "disallowed_extension: pgcrypto"],
    ["w_src_trgm_owner", "CREATE EXTENSION pg_trgm WITH SCHEMA public;", "disallowed_extension: pg_trgm@public:ci_bootstrap"],
    ["w_src_trgm_schema", "CREATE SCHEMA bad_ext AUTHORIZATION postgres; SET ROLE postgres; CREATE EXTENSION pg_trgm WITH SCHEMA bad_ext;", "disallowed_extension: pg_trgm@bad_ext:postgres"],
    ["w_src_evt", "CREATE FUNCTION public.evt_noop() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END; $$; CREATE EVENT TRIGGER w_evt ON ddl_command_start EXECUTE FUNCTION public.evt_noop();", "event_trigger: w_evt"],
  ]) {
    srcBootRoot(`CREATE DATABASE ${dbName} OWNER postgres TEMPLATE template0 ENCODING 'UTF8';`);
    try {
      const fBoot = dbExec(srcContainer, dbName, "ci_bootstrap", srcBootPw);
      fBoot(setupSql);
      assert(captureError(() => preflightSourceDatabase(fBoot, { allowedRoles: managedRoles, selectedSchemas: BASE_SELECTED_SCHEMAS }))?.message.includes(expectFrag), `[fault:${dbName}] missing ${expectFrag}`);
    } finally { srcBootRoot(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE);`); }
  }

  // A1 Witness: adopter role owning schema + table + CONNECTION LIMIT + ALTER ROLE SET + unlisted archive role refusal.
  const adopterRole = "adopter_app_owner";
  srcBootRoot("CREATE DATABASE w_adopter_src OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US';");
  try {
    dbExec(srcContainer, "w_adopter_src", "postgres", srcAdminPw)([
      `CREATE ROLE ${adopterRole} NOLOGIN NOINHERIT CONNECTION LIMIT 5; ALTER ROLE ${adopterRole} SET statement_timeout = '12s';`,
      `CREATE EXTENSION pg_trgm WITH SCHEMA public;`, blocks["bootstrap-roles"],
      `GRANT ${adopterRole} TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE; CREATE SCHEMA adopter_app AUTHORIZATION ${adopterRole}; SET ROLE ${adopterRole};`,
      "CREATE TABLE adopter_app.widgets (id integer PRIMARY KEY, name text NOT NULL); INSERT INTO adopter_app.widgets VALUES (1, 'sprocket'); GRANT USAGE ON SCHEMA adopter_app TO postgres; GRANT SELECT ON TABLE adopter_app.widgets TO postgres;",
      `RESET ROLE; REVOKE ${adopterRole} FROM postgres;`,
    ].join(NL));
    restoreAndVerifyDatabase({ ...baseArgs, srcDb: "w_adopter_src", dstDb: "w_adopter_dst", allowedRoles: buildManagedRoleSet({ guardedWriterRole, adopterRoles: [...cliOpts.adopterRoles, adopterRole] }), adopterRoles: [...cliOpts.adopterRoles, adopterRole], extraSchemas: ["adopter_app"], label: "witness:adopter-role" });
    const adopterDump = runPgDump(srcContainer, { database: "w_adopter_src", user: "ci_bootstrap", password: srcBootPw, args: ["--format=custom", "--no-publications", "--no-subscriptions", "--schema=adopter_app"], binary: true });
    must("docker", ["exec", "-i", dstContainer, "sh", "-c", "cat > /tmp/w_unlisted.dump"], { input: adopterDump });
    const unlistedToc = must("docker", ["exec", dstContainer, "pg_restore", "--list", "/tmp/w_unlisted.dump"]);
    run("docker", ["exec", dstContainer, "rm", "-f", "/tmp/w_unlisted.dump"]);
    assert(captureError(() => filterRestoreToc(unlistedToc, { allowedRoles: managedRoles }))?.message.includes(adopterRole), "[witness:adopter-unlisted] expected archive role refusal");
    dstBootRoot(`DROP DATABASE IF EXISTS w_adopter_dst WITH (FORCE); DROP ROLE IF EXISTS ${adopterRole};`);
  } finally { srcBootRoot(`DROP DATABASE IF EXISTS w_adopter_src WITH (FORCE); DROP ROLE IF EXISTS ${adopterRole};`); }
  console.log(`[restore] All planted-fault, refusal, and adopter-role witnesses passed (${elapsed()})`);
}

async function main() {
  const cliOpts = parseCliArgs(process.argv.slice(2));
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  const blocks = readGuideSqlBlocks(root, [...SQL_BLOCK_NAMES, GUARDED_FIX_CALL_BLOCK]);
  const migrations = readManagedMigrationChain(root);

  const postgresPin = readCiImage("install-proof-postgres");
  const authPin = readCiImage("managed-services-auth");
  const postgrestPin = readCiImage("managed-services-postgrest");

  const [postgresImage, authImage, postgrestImage] = await Promise.all([
    pullWithRetry(postgresPin),
    pullWithRetry(authPin),
    pullWithRetry(postgrestPin),
  ]);
  console.log(`Pinned images ready (${elapsed()})`);

  const runToken = randomBytes(6).toString("hex");
  const network = `openlup-managed-services-${runToken}`;
  const pgContainer = `openlup-managed-services-pg-${runToken}`;
  const authMigrateContainer = `openlup-managed-services-auth-migrate-${runToken}`;
  const authContainer = `openlup-managed-services-auth-${runToken}`;
  const pgrstContainer = `openlup-managed-services-rest-${runToken}`;
  const bootstrapPassword = randomBytes(24).toString("hex");
  const adminPassword = randomBytes(24).toString("hex");
  const authenticatorPassword = randomBytes(24).toString("hex");
  const authAdminPassword = randomBytes(24).toString("hex");
  const jwtSecret = randomBytes(32).toString("hex");
  const userPassword = `Witness-${randomBytes(12).toString("hex")}!1`;
  const labels = disposableLabelArgs({ lane: "managed-services" });

  const containers = [];
  let networkCreated = false;
  let cleanedUp = false;

  const cleanup = () => {
    if (cleanedUp) return [];
    cleanedUp = true;
    const cleanupErrors = [];
    for (const container of [...containers].reverse()) {
      const removed = run("docker", ["rm", "-f", "-v", container]);
      if (removed.error || (removed.status !== 0 && !/No such container/iu.test(removed.stderr))) {
        cleanupErrors.push(`container ${container}: ${removed.stderr || removed.error?.message || "unknown error"}`);
      }
    }
    if (networkCreated) {
      const removed = run("docker", ["network", "rm", network]);
      if (removed.error || (removed.status !== 0 && !/not found|No such network/iu.test(removed.stderr))) {
        cleanupErrors.push(`network ${network}: ${removed.stderr || removed.error?.message || "unknown error"}`);
      }
    }
    return cleanupErrors;
  };

  const onSignal = (signal) => {
    const errors = cleanup();
    if (errors.length) {
      console.error(`Owned resource cleanup failed on ${signal}:${NL}${errors.join(NL)}`);
    }
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    must("docker", ["network", "create", network]);
    networkCreated = true;

    containers.push(pgContainer);
    must("docker", [
      "run", "-d", "--name", pgContainer, "--pull=never", ...labels,
      "--tmpfs", "/var/lib/postgresql/data",
      "--network", network, "--network-alias", "db",
      "-e", "POSTGRES_USER=ci_bootstrap",
      "-e", `POSTGRES_PASSWORD=${bootstrapPassword}`,
      "-e", "POSTGRES_DB=postgres",
      postgresImage,
    ]);
    assertNoVolumeMounts(pgContainer, "postgres");

    let ready = false;
    for (let attempt = 0; attempt < 120 && !ready; attempt++) {
      ready = run("docker", ["exec", pgContainer, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", "postgres"]).status === 0;
      if (!ready) {
        if (must("docker", ["inspect", "-f", "{{.State.Running}}", pgContainer]).trim() !== "true") break;
        await new Promise((done) => setTimeout(done, 500));
      }
    }
    if (!ready) throw new Error(`stock PostgreSQL did not become ready:${NL}${run("docker", ["logs", "--tail", "40", pgContainer]).stderr}`);
    console.log(`Stock PostgreSQL 17 ready (${elapsed()})`);

    // 1a. Witness early refusal when postgres is the bootstrap superuser (oid 10).
    const bootstrapOidRefusal = psqlExpectFail(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      input: [
        "BEGIN;",
        "CREATE ROLE r1_other_super SUPERUSER;",
        "SET LOCAL SESSION AUTHORIZATION r1_other_super;",
        "ALTER ROLE ci_bootstrap RENAME TO postgres;",
        blocks["host-provided"],
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      bootstrapOidRefusal.includes("host_provided_requires_distinct_bootstrap_superuser")
        && bootstrapOidRefusal.includes("oid 10"),
      `host-provided did not refuse early on bootstrap oid 10: ${bootstrapOidRefusal}`,
    );

    // 1. host-provided as bootstrap superuser, then set ephemeral password on postgres.
    psql(pgContainer, { user: "ci_bootstrap", password: bootstrapPassword, input: blocks["host-provided"] });
    psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      input: `ALTER ROLE postgres PASSWORD '${adminPassword}';${NL}`,
    });

    // 1b. Witness early refusal when host-provided is run as current_user = 'postgres'.
    const postgresUserRefusal = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: blocks["host-provided"],
    });
    assert(
      postgresUserRefusal.includes("host_provided_requires_distinct_bootstrap_superuser")
        && postgresUserRefusal.includes("not postgres"),
      `host-provided did not refuse early when run as postgres: ${postgresUserRefusal}`,
    );

    // 2. Assert postgres has no SUPERUSER, REPLICATION or BYPASSRLS.
    const adminFlags = psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: `SELECT rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = 'postgres';${NL}`,
    }).trim();
    assert(adminFlags === "f|f|f|t|t|t", `unexpected postgres role flags: ${adminFlags}`);
    console.log(`host-provided applied; bootstrap refusals and postgres flags f|f|f|t|t|t verified (${elapsed()})`);

    // 3. bootstrap-roles as non-superuser postgres (twice to verify idempotency).
    psql(pgContainer, { user: "postgres", password: adminPassword, input: blocks["bootstrap-roles"] });
    psql(pgContainer, { user: "postgres", password: adminPassword, input: blocks["bootstrap-roles"] });
    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        `ALTER ROLE authenticator PASSWORD '${authenticatorPassword}';`,
        `ALTER ROLE supabase_auth_admin PASSWORD '${authAdminPassword}';`,
        "",
      ].join(NL),
    });
    console.log(`bootstrap-roles applied idempotently as non-superuser (${elapsed()})`);

    // 4. Supabase Auth migrate as supabase_auth_admin.
    const authDbUrl = `postgres://supabase_auth_admin:${authAdminPassword}@db:5432/postgres?search_path=auth&sslmode=disable`;
    containers.push(authMigrateContainer);
    must("docker", [
      "run", "--rm", "--name", authMigrateContainer, "--pull=never", ...labels,
      "--network", network,
      "-e", "GOTRUE_DB_DRIVER=postgres",
      "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
      "-e", "GOTRUE_API_HOST=0.0.0.0",
      "-e", "GOTRUE_API_PORT=9999",
      "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999",
      "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
      "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
      authImage,
      "auth", "migrate",
    ]);
    console.log(`Auth migrate completed (${elapsed()})`);

    // 5. auth-host-grants as supabase_auth_admin.
    psql(pgContainer, { user: "supabase_auth_admin", password: authAdminPassword, input: blocks["auth-host-grants"] });
    console.log(`auth-host-grants applied (${elapsed()})`);

    // 6. Replay the full managed migration chain in file order as non-superuser postgres.
    for (const migration of migrations) {
      psql(pgContainer, {
        user: "postgres",
        password: adminPassword,
        singleTransaction: true,
        input: `SELECT public.similarity('a', 'a');${NL}${migration.sql}${NL}`,
      });
    }
    console.log(`Replayed ${migrations.length} managed migrations without superuser (${elapsed()})`);

    // Witness R1-order (pre-install): guarded in-migration call is a no-op before bypass-policies is installed.
    const preInstallGuarded = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: [
        blocks[GUARDED_FIX_CALL_BLOCK],
        "SELECT pg_catalog.to_regnamespace('openlup_admin') IS NULL;",
        "",
      ].join(NL),
    }).trim();
    assert(preInstallGuarded === "t", `expected guarded-fix-call pre-install to leave openlup_admin absent, got ${preInstallGuarded}`);
    console.log(`Guarded in-migration call pre-install no-op verified (${elapsed()})`);

    // 7. bypass-policies as non-superuser postgres.
    psql(pgContainer, { user: "postgres", password: adminPassword, input: blocks["bypass-policies"] });

    // Witness 1: empty bypass_role table — fix mode changes no catalogue row; check mode raises bypass_roles_empty.
    const emptyWitness = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: [
        "BEGIN;",
        "DELETE FROM openlup_admin.bypass_role;",
        "CREATE TEMP TABLE _policy_before ON COMMIT DROP AS",
        "  SELECT polrelid, polname, polpermissive, polcmd, polroles,",
        "         pg_get_expr(polqual, polrelid) AS qual,",
        "         pg_get_expr(polwithcheck, polrelid) AS with_check",
        "  FROM pg_policy",
        "  ORDER BY polrelid, polname;",
        "SELECT openlup_admin.apply_bypass_policies(true);",
        "CREATE TEMP TABLE _policy_after ON COMMIT DROP AS",
        "  SELECT polrelid, polname, polpermissive, polcmd, polroles,",
        "         pg_get_expr(polqual, polrelid) AS qual,",
        "         pg_get_expr(polwithcheck, polrelid) AS with_check",
        "  FROM pg_policy",
        "  ORDER BY polrelid, polname;",
        "SELECT (",
        "  SELECT count(*) FROM (",
        "    (SELECT * FROM _policy_before EXCEPT SELECT * FROM _policy_after)",
        "    UNION ALL",
        "    (SELECT * FROM _policy_after EXCEPT SELECT * FROM _policy_before)",
        "  ) diff",
        ");",
        "DO $$",
        "DECLARE",
        "  v_err text := '';",
        "BEGIN",
        "  BEGIN",
        "    PERFORM openlup_admin.apply_bypass_policies(false);",
        "    RAISE EXCEPTION 'expected bypass_roles_empty';",
        "  EXCEPTION WHEN OTHERS THEN",
        "    v_err := SQLERRM;",
        "  END;",
        "  IF v_err <> 'bypass_roles_empty' THEN",
        "    RAISE EXCEPTION 'unexpected error on empty bypass_role: %', v_err;",
        "  END IF;",
        "END $$;",
        "ROLLBACK;",
        "",
      ].join(NL),
    }).trim().split(NL).filter(Boolean);
    assert(emptyWitness[0] === "0", `empty bypass_role fix mode changed catalogue rows: ${emptyWitness.join(",")}`);
    console.log(`Empty bypass_role witness passed (${elapsed()})`);

    // Witness 2: notification_recipients (FORCE RLS on owner + SECURITY DEFINER)
    // and clients (service_role SELECT under RLS) before vs after fix mode.
    const insertedIds = psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: [
        "INSERT INTO public.notification_recipients (email, name, notification_type, active)",
        "VALUES",
        "  ('ops1@example.test', 'Ops One', 'daily_report', true),",
        "  ('ops2@example.test', 'Ops Two', 'daily_report', true)",
        "RETURNING id;",
        "",
      ].join(NL),
    }).trim().split(NL).filter(Boolean);
    assert(insertedIds.length === 2, `expected 2 inserted notification_recipients rows, got ${insertedIds.length}`);
    const [recipientId] = insertedIds;

    psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      input: [
        "INSERT INTO public.clients (email, first_name)",
        "VALUES",
        "  ('svc-witness-1@example.test', 'Svc One'),",
        "  ('svc-witness-2@example.test', 'Svc Two');",
        "",
      ].join(NL),
    });

    const superuserNotifCount = psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
    }).trim();
    assert(superuserNotifCount === "2", `expected superuser notification_recipients count 2, got ${superuserNotifCount}`);

    const superuserClientsCount = psql(pgContainer, {
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: `SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
    }).trim();
    assert(superuserClientsCount === "2", `expected superuser clients count 2, got ${superuserClientsCount}`);

    const preFixOwnerNotifCount = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
    }).trim();
    assert(
      preFixOwnerNotifCount !== superuserNotifCount,
      `expected pre-fix owner notification_recipients count to differ from superuser (${superuserNotifCount}), got ${preFixOwnerNotifCount}`,
    );

    const preFixServiceCount = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      singleTransaction: true,
      input: `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
    }).trim();
    assert(
      preFixServiceCount !== superuserClientsCount,
      `expected pre-fix service_role count to differ from superuser (${superuserClientsCount}), got ${preFixServiceCount}`,
    );

    const preFixEval = JSON.parse(psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: [
        "BEGIN;",
        "SELECT public.communication_evaluate_email_policy(",
        "  'ops1@example.test', 'admin_notification', 'managed_services_witness',",
        `  'internal_admin', 'notification_recipients', '${recipientId}'::uuid`,
        ")::text;",
        "ROLLBACK;",
        "",
      ].join(NL),
    }).trim());
    assert(
      preFixEval.allowed === false && preFixEval.reason === "admin_recipient_inactive",
      `expected pre-fix owner evaluation to be blocked as admin_recipient_inactive, got ${JSON.stringify(preFixEval)}`,
    );

    // Apply fix mode as non-superuser postgres.
    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: `SELECT openlup_admin.apply_bypass_policies(true);${NL}`,
    });

    const postFixOwnerNotifCount = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
    }).trim();
    assert(
      postFixOwnerNotifCount === superuserNotifCount,
      `expected post-fix owner notification_recipients count ${superuserNotifCount}, got ${postFixOwnerNotifCount}`,
    );

    const postFixServiceCount = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      singleTransaction: true,
      input: `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
    }).trim();
    assert(
      postFixServiceCount === superuserClientsCount,
      `expected post-fix service_role count ${superuserClientsCount}, got ${postFixServiceCount}`,
    );

    const postFixEval = JSON.parse(psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: [
        "BEGIN;",
        "SELECT public.communication_evaluate_email_policy(",
        "  'ops1@example.test', 'admin_notification', 'managed_services_witness',",
        `  'internal_admin', 'notification_recipients', '${recipientId}'::uuid`,
        ")::text;",
        "ROLLBACK;",
        "",
      ].join(NL),
    }).trim());
    assert(
      postFixEval.allowed === true && postFixEval.reason === "allowed",
      `expected post-fix owner evaluation to match superuser view (allowed), got ${JSON.stringify(postFixEval)}`,
    );

    // Check mode must succeed cleanly after fix mode.
    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: `SELECT openlup_admin.apply_bypass_policies(false);${NL}`,
    });

    // Witness R1-order (post-install): guarded in-migration call creates missing bypass policies on a planted RLS table.
    const postInstallGuarded = psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      tuplesOnly: true,
      input: [
        "BEGIN;",
        "CREATE TABLE public.witness_guarded_rls (id integer PRIMARY KEY);",
        "ALTER TABLE public.witness_guarded_rls ENABLE ROW LEVEL SECURITY;",
        blocks[GUARDED_FIX_CALL_BLOCK],
        "SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_policy WHERE polrelid = 'public.witness_guarded_rls'::regclass;",
        "ROLLBACK;",
        "",
      ].join(NL),
    }).trim();
    assert(
      postInstallGuarded === "openlup_bypass_postgres,openlup_bypass_service_role",
      `expected guarded-fix-call post-install to create bypass policies, got: ${postInstallGuarded}`,
    );

    // Planted defects: gap, malformed policy (check + fix mode), restrictive policy (reachable role and PUBLIC), and two-hop inheriting role.
    const gapErr = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "BEGIN;",
        "DROP POLICY openlup_bypass_service_role ON public.notification_recipients;",
        "SELECT openlup_admin.apply_bypass_policies(false);",
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      gapErr.includes("missing bypass policy")
        && gapErr.includes("openlup_bypass_service_role")
        && gapErr.includes("public.notification_recipients"),
      `planted gap error did not name missing policy/table: ${gapErr}`,
    );

    const malformedCheckErr = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "BEGIN;",
        "DROP POLICY openlup_bypass_service_role ON public.notification_recipients;",
        "CREATE POLICY openlup_bypass_service_role ON public.notification_recipients AS PERMISSIVE FOR ALL TO service_role USING (false) WITH CHECK (true);",
        "SELECT openlup_admin.apply_bypass_policies(false);",
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      malformedCheckErr.includes("malformed bypass policy")
        && !malformedCheckErr.includes("missing bypass policy")
        && malformedCheckErr.includes("openlup_bypass_service_role")
        && malformedCheckErr.includes("public.notification_recipients")
        && malformedCheckErr.includes("USING is false, expected true"),
      `planted malformed check-mode error did not report malformed policy distinctly: ${malformedCheckErr}`,
    );

    const malformedFixErr = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "BEGIN;",
        "DROP POLICY openlup_bypass_service_role ON public.notification_recipients;",
        "CREATE POLICY openlup_bypass_service_role ON public.notification_recipients AS PERMISSIVE FOR ALL TO service_role USING (false) WITH CHECK (true);",
        "SELECT openlup_admin.apply_bypass_policies(true);",
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      malformedFixErr.includes("malformed bypass policy")
        && !malformedFixErr.includes("missing bypass policy")
        && malformedFixErr.includes("openlup_bypass_service_role")
        && malformedFixErr.includes("public.notification_recipients")
        && malformedFixErr.includes("USING is false, expected true"),
      `planted malformed fix-mode error did not leave policy untouched and report malformed distinctly: ${malformedFixErr}`,
    );

    const restrictiveErr = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "BEGIN;",
        "CREATE POLICY witness_restrictive_auth ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO authenticated USING (false);",
        "CREATE POLICY witness_restrictive_public ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO PUBLIC USING (false);",
        "SELECT openlup_admin.apply_bypass_policies(false);",
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      restrictiveErr.includes("witness_restrictive_auth") && restrictiveErr.includes("witness_restrictive_public"),
      `planted restrictive policy error did not name both policies: ${restrictiveErr}`,
    );

    const twoHopErr = psqlExpectFail(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "BEGIN;",
        "CREATE ROLE witness_hop_one NOLOGIN INHERIT;",
        "CREATE ROLE witness_hop_two NOLOGIN INHERIT;",
        "GRANT service_role TO witness_hop_one WITH INHERIT TRUE;",
        "GRANT witness_hop_one TO witness_hop_two WITH INHERIT TRUE;",
        "SELECT openlup_admin.apply_bypass_policies(false);",
        "ROLLBACK;",
        "",
      ].join(NL),
    });
    assert(
      twoHopErr.includes("witness_hop_one") && twoHopErr.includes("witness_hop_two"),
      `planted two-hop inheriting role error did not name both roles: ${twoHopErr}`,
    );
    console.log(`Bypass-policy witnesses, guarded call, and planted-defect refusals passed (${elapsed()})`);

    // Witness 3: Start Auth and PostgREST with the lane-only HS256 secret.
    containers.push(authContainer);
    must("docker", [
      "run", "-d", "--name", authContainer, "--pull=never", ...labels,
      "--network", network, "--network-alias", "auth",
      "-p", "127.0.0.1:0:9999",
      "-e", "GOTRUE_DB_DRIVER=postgres",
      "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
      "-e", "GOTRUE_API_HOST=0.0.0.0",
      "-e", "GOTRUE_API_PORT=9999",
      "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999",
      "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
      "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
      "-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated",
      "-e", "GOTRUE_DISABLE_SIGNUP=false",
      authImage,
    ]);
    assertNoVolumeMounts(authContainer, "auth");

    const pgrstDbUri = `postgres://authenticator:${authenticatorPassword}@db:5432/postgres?sslmode=disable`;
    containers.push(pgrstContainer);
    must("docker", [
      "run", "-d", "--name", pgrstContainer, "--pull=never", ...labels,
      "--network", network, "--network-alias", "rest",
      "-p", "127.0.0.1:0:3000",
      "-e", `PGRST_DB_URI=${pgrstDbUri}`,
      "-e", "PGRST_DB_SCHEMAS=public",
      "-e", "PGRST_DB_ANON_ROLE=anon",
      "-e", `PGRST_JWT_SECRET=${jwtSecret}`,
      "-e", "PGRST_DB_CHANNEL=pgrst",
      postgrestImage,
    ]);
    assertNoVolumeMounts(pgrstContainer, "postgrest");

    const authBaseUrl = `http://127.0.0.1:${publishedPort(authContainer, 9999)}`;
    const restBaseUrl = `http://127.0.0.1:${publishedPort(pgrstContainer, 3000)}`;

    // Auth health shows the pin.
    const healthResponse = await waitForHttp(`${authBaseUrl}/health`);
    const health = await healthResponse.json();
    assert(health.version === authPin.tag, `Auth health version ${health.version} does not match pinned tag ${authPin.tag}`);

    // Wait for PostgREST to serve OpenAPI root.
    await waitForHttp(`${restBaseUrl}/`);

    const nowSec = Math.floor(Date.now() / 1000);
    const serviceJwt = signHs256Jwt({ role: "service_role", aud: "authenticated", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
    const anonJwt = signHs256Jwt({ role: "anon", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);

    // Create two confirmed users via Auth admin API.
    const createConfirmedUser = async (email) => {
      const response = await fetch(`${authBaseUrl}/admin/users`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceJwt}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email, password: userPassword, email_confirm: true }),
      });
      return readJsonOk(response, `create confirmed user ${email}`);
    };
    const ownerUser = await createConfirmedUser("witness-owner@example.test");
    const otherUser = await createConfirmedUser("witness-other@example.test");
    assert(typeof ownerUser.id === "string" && typeof otherUser.id === "string", "Auth admin user creation did not return user IDs");

    // Password grant for the confirmed user.
    const passwordGrant = await readJsonOk(
      await fetch(`${authBaseUrl}/token?grant_type=password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "witness-owner@example.test", password: userPassword }),
      }),
      "password grant",
    );
    assert(passwordGrant.user?.id === ownerUser.id, "password grant user mismatch");
    assert(typeof passwordGrant.access_token === "string" && typeof passwordGrant.refresh_token === "string", "password grant missing tokens");

    // Refresh grant for the confirmed user.
    const refreshGrant = await readJsonOk(
      await fetch(`${authBaseUrl}/token?grant_type=refresh_token`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refresh_token: passwordGrant.refresh_token }),
      }),
      "refresh grant",
    );
    assert(typeof refreshGrant.access_token === "string" && typeof refreshGrant.refresh_token === "string", "refresh grant missing tokens");
    assert(refreshGrant.user?.id === ownerUser.id, "refresh grant user mismatch");

    // Seed public + private settings and two owner-scoped client rows.
    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "INSERT INTO public.settings (key, value)",
        "VALUES",
        `  ('tester_cap', '${JSON.stringify({ limit: 100 })}'::jsonb),`,
        `  ('internal_witness_only', '${JSON.stringify({ secret: true })}'::jsonb)`,
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;",
        "",
        "INSERT INTO public.clients (email, auth_user_id, first_name)",
        "VALUES",
        `  ('witness-owner@example.test', '${ownerUser.id}'::uuid, 'Owner'),`,
        `  ('witness-other@example.test', '${otherUser.id}'::uuid, 'Other');`,
        "",
      ].join(NL),
    });

    // REST as anon: public read returns only public keys, private/owner table is refused.
    const anonSettings = await readJsonOk(
      await fetch(`${restBaseUrl}/settings?select=key,value`, {
        headers: { Authorization: `Bearer ${anonJwt}` },
      }),
      "anon settings read",
    );
    assert(
      anonSettings.some((row) => row.key === "tester_cap") && !anonSettings.some((row) => row.key === "internal_witness_only"),
      `anon settings read did not honour public RLS policy: ${JSON.stringify(anonSettings)}`,
    );

    const anonClientsRes = await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, {
      headers: { Authorization: `Bearer ${anonJwt}` },
    });
    assert(
      anonClientsRes.status === 401 || anonClientsRes.status === 403,
      `expected anon read of public.clients to be refused (401/403), got HTTP ${anonClientsRes.status}`,
    );

    // REST as authenticated confirmed user: owner-only read returns only that user's client row.
    const ownerClients = await readJsonOk(
      await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, {
        headers: { Authorization: `Bearer ${refreshGrant.access_token}` },
      }),
      "authenticated clients read",
    );
    assert(
      ownerClients.length === 1 && ownerClients[0].auth_user_id === ownerUser.id,
      `authenticated owner read returned unexpected rows: ${JSON.stringify(ownerClients)}`,
    );

    // New table appears in PostgREST only after NOTIFY pgrst, 'reload schema'.
    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: [
        "CREATE TABLE public.managed_services_reload_witness (",
        "  id integer PRIMARY KEY,",
        "  label text NOT NULL",
        ");",
        "GRANT SELECT ON TABLE public.managed_services_reload_witness TO anon;",
        "INSERT INTO public.managed_services_reload_witness (id, label) VALUES (1, 'visible-after-reload');",
        "",
      ].join(NL),
    });

    const beforeReload = await fetch(`${restBaseUrl}/managed_services_reload_witness?select=id,label`, {
      headers: { Authorization: `Bearer ${anonJwt}` },
    });
    assert(
      beforeReload.status === 404,
      `expected new table to return 404 before schema reload, got HTTP ${beforeReload.status}`,
    );

    psql(pgContainer, {
      user: "postgres",
      password: adminPassword,
      input: `NOTIFY pgrst, 'reload schema';${NL}`,
    });

    const afterReloadRes = await waitForHttp(`${restBaseUrl}/managed_services_reload_witness?select=id,label`, {
      timeoutMs: 15_000,
      headers: { Authorization: `Bearer ${anonJwt}` },
    });
    const afterReloadRows = await afterReloadRes.json();
    assert(
      afterReloadRows.length === 1 && afterReloadRows[0].id === 1 && afterReloadRows[0].label === "visible-after-reload",
      `unexpected rows after schema reload: ${JSON.stringify(afterReloadRows)}`,
    );

    console.log(`Auth (${authPin.tag}) and PostgREST (${postgrestPin.tag}) witnesses passed (${elapsed()})`);

    await runRestoreLeg({
      runToken, network, labels, containers, blocks, migrations,
      postgresImage, authImage, postgrestImage, authPin, postgrestPin, elapsed, cliOpts,
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    const cleanupErrors = cleanup();
    if (cleanupErrors.length) {
      console.error(`Owned resource cleanup failed:${NL}${cleanupErrors.join(NL)}`);
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "managed-services lane failed");
    process.exitCode = 1;
  });
}
