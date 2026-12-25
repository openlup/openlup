// Replays the shipped managed SQL chain without PostgreSQL superuser using the
// exact fenced SQL blocks from the plain-PostgreSQL reader guide, supports
// --database-url against a supplied empty non-superuser database, executes the
// managed-dump restore leg with dump-diff parity, and exercises pinned
// Supabase Auth + PostgREST.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createServer, isIP } from "node:net";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment, platform as processPlatform } from "node:process";
import { fileURLToPath } from "node:url";

import { imageIo, pullWithRetry, readCiImage } from "./ci-image-pull.mjs";
import { resolveGitExecutable } from "./ci-test-scope.mjs";
import { disposableLabelArgs } from "./disposable-docker.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GUIDE_PAGE_RELATIVE_PATH = "packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md";
export const SQL_BLOCK_NAMES = Object.freeze(["host-provided", "bootstrap-roles", "auth-host-grants", "bypass-policies"]);
export const GUARDED_FIX_CALL_BLOCK = "guarded-fix-call";
export const DEFAULT_GUARDED_WRITER_ROLE = "openlup_channel_purchase_writer";
export const BOOTSTRAP_MANAGED_ROLES = Object.freeze([
  "anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin", "openlup_mcp_reader",
]);
export const OPENLUP_BASE_ROLES = Object.freeze(["postgres", ...BOOTSTRAP_MANAGED_ROLES]);
export const MANAGED_CLUSTER_ROLES = Object.freeze([
  ...BOOTSTRAP_MANAGED_ROLES,
  DEFAULT_GUARDED_WRITER_ROLE,
]);
export const BASE_SELECTED_SCHEMAS = Object.freeze(["public", "private", "auth", "supabase_migrations", "openlup_admin"]);
export const ROLE_SAFETY_MIGRATION = "20261030122000_channel_purchased_source.sql";
export const DB_CREATION_KEYS = Object.freeze(["encoding", "datlocprovider", "datlocale", "datcollate", "datctype", "daticurules"]);
export const DB_PROPERTY_KEYS = Object.freeze([...DB_CREATION_KEYS, "datcollversion", "actualcollversion"]);
export const DB_PROPERTIES_SQL = "SELECT row_to_json(t)::text FROM (SELECT pg_catalog.pg_encoding_to_char(d.encoding) AS encoding, d.datlocprovider::text AS datlocprovider, d.datlocale, d.datcollate, d.datctype, d.daticurules, d.datcollversion, pg_catalog.pg_database_collation_actual_version(d.oid) AS actualcollversion FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) t;\n";
export const DATABASE_URL_PARAM_TO_PG_ENV = Object.freeze({
  sslmode: "PGSSLMODE",
  connect_timeout: "PGCONNECT_TIMEOUT",
  application_name: "PGAPPNAME",
});
export const ALLOWED_DATABASE_URL_PARAMS = Object.freeze(Object.keys(DATABASE_URL_PARAM_TO_PG_ENV));
export const ALLOWED_SSLMODES = Object.freeze(["disable", "require"]);
export const ALLOWED_PROVIDER_PROFILES = Object.freeze(["stock", "cloudsql", "rds"]);
export const DATABASE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,62}$/u;
const ALLOWED_DATABASE_URL_PARAM_SET = new Set(ALLOWED_DATABASE_URL_PARAMS);
const ALLOWED_SSLMODE_SET = new Set(ALLOWED_SSLMODES);
const ALLOWED_PROVIDER_PROFILE_SET = new Set(ALLOWED_PROVIDER_PROFILES);
const MANAGED_CLUSTER_ROLE_SET = new Set(MANAGED_CLUSTER_ROLES);

const ALL_GUIDE_SQL_BLOCKS = Object.freeze([
  ...SQL_BLOCK_NAMES,
  GUARDED_FIX_CALL_BLOCK,
]);
const MARKER_PATTERN = /^<!-- openlup-sql: ([a-z0-9-]+) -->$/u;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const FENCE = "```";

const CLOUDSQL_ENVELOPE_PRE_GRANT_CHECK =
  "    IF EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid='openlup_channel_purchase_writer'::regrole OR m.member='openlup_channel_purchase_writer'::regrole) THEN RAISE EXCEPTION 'channel_purchase_writer_role_unsafe'; END IF;";
const CLOUDSQL_ENVELOPE_POST_GRANT_CHECK =
  "    IF (SELECT count(*) FROM pg_catalog.pg_auth_members m WHERE m.roleid='openlup_channel_purchase_writer'::regrole OR m.member='openlup_channel_purchase_writer'::regrole)<>1 OR NOT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid='openlup_channel_purchase_writer'::regrole AND m.member=(SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname=installer) AND m.grantor=10::oid AND NOT m.admin_option AND m.set_option AND NOT m.inherit_option) THEN RAISE EXCEPTION 'channel_purchase_writer_grant_edge_mismatch'; END IF;";
const CLOUDSQL_ENVELOPE_POST_REVOKE_CHECK =
  "    IF EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.roleid='openlup_channel_purchase_writer'::regrole OR m.member='openlup_channel_purchase_writer'::regrole) OR pg_catalog.pg_has_role(installer,'openlup_channel_purchase_writer','SET') OR pg_catalog.pg_has_role(installer,'openlup_channel_purchase_writer','USAGE') THEN RAISE EXCEPTION 'channel_purchase_writer_revoke_incomplete'; END IF;";

export const CLOUDSQL_ENVELOPE_ADAPTATION = Object.freeze({
  migrationName: "20261030122000_channel_purchased_source.sql",
  migrationPath: "supabase/migrations/20261030122000_channel_purchased_source.sql",
  sourceSha256: "51b4606ff0ddf250fb7c4d79489fb2c12bf4bc03bc2670dc2bad708ef2fdb02e",
  derivedSha256: "aefe24d19a6121c20c7a482a006a90d6cb0c07b9fed2b11b29e434c7c39c3152",
  expectedReplacements: 2,
  replacements: Object.freeze([
    Object.freeze({
      from: "    EXECUTE format('GRANT openlup_channel_purchase_writer TO %I WITH ADMIN FALSE, SET TRUE, INHERIT FALSE GRANTED BY %I',installer,installer);",
      to: `${CLOUDSQL_ENVELOPE_PRE_GRANT_CHECK}${NL}    EXECUTE format('GRANT openlup_channel_purchase_writer TO %I WITH ADMIN FALSE, SET TRUE, INHERIT FALSE',installer);${NL}${CLOUDSQL_ENVELOPE_POST_GRANT_CHECK}`,
    }),
    Object.freeze({
      from: "    EXECUTE format('REVOKE openlup_channel_purchase_writer FROM %I GRANTED BY %I',installer,installer);",
      to: `    EXECUTE format('REVOKE openlup_channel_purchase_writer FROM %I',installer);${NL}${CLOUDSQL_ENVELOPE_POST_REVOKE_CHECK}`,
    }),
  ]),
});

export const EMPTY_DATABASE_CATALOGUES = Object.freeze([
  "pg_class", "pg_proc", "pg_type", "pg_namespace", "pg_collation",
  "pg_operator", "pg_opclass", "pg_opfamily", "pg_amop", "pg_amproc",
  "pg_conversion", "pg_extension", "pg_language", "pg_cast",
  "pg_ts_config", "pg_ts_dict", "pg_ts_parser", "pg_ts_template",
  "pg_foreign_data_wrapper", "pg_foreign_server", "pg_user_mapping",
  "pg_event_trigger", "pg_publication", "pg_subscription",
  "pg_default_acl", "pg_policy", "pg_trigger", "pg_rewrite",
  "pg_constraint", "pg_statistic_ext", "pg_transform", "pg_largeobject_metadata",
]);
const EMPTY_DATABASE_CATALOGUE_SET = new Set(EMPTY_DATABASE_CATALOGUES);

const emptyCatalogueSource = (name) => {
  const [table, oid] = name === "pg_user_mapping" ? ["pg_user_mappings", "umid"] : [name, "oid"];
  const database = name === "pg_subscription" ? " AND subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())" : "";
  return { oid, from: `FROM pg_catalog.${table} WHERE ${oid} >= 16384${database}` };
};

const emptyCatalogueBranch = (name) => `SELECT '${name}' AS catalogue WHERE EXISTS (SELECT 1 ${emptyCatalogueSource(name).from})`;
export const EMPTY_DATABASE_CHECK_SQL = `SELECT catalogue FROM (${NL}  ${EMPTY_DATABASE_CATALOGUES.map(emptyCatalogueBranch).join(`${NL}  UNION ALL${NL}  `)}${NL}) non_empty${NL}ORDER BY catalogue;${NL}`;

export function declaredEmptyDatabaseCheckSql(addresses) {
  const rows = addresses.map((address) => {
    if (address.length !== 3 || address.some((part) => !Number.isInteger(part) || part < 0 || part >= 2 ** 32)) {
      throw new Error("invalid extension address");
    }
    return `(${address[0]}::oid,${address[1]}::oid,${address[2]})`;
  });
  const branches = EMPTY_DATABASE_CATALOGUES.map((name) => {
    const { oid, from } = emptyCatalogueSource(name);
    return `SELECT 'pg_catalog.${name}'::regclass AS classid,${oid} AS oid ${from}`;
  });
  return `WITH exempt(classid,oid,subid) AS (VALUES ${rows.join(",")}), inventory AS (${branches.join(" UNION ALL ")})
    SELECT pg_catalog.json_build_object('catalogue',o.classid::text,'identity',i.identity)::text
    FROM inventory o CROSS JOIN LATERAL pg_catalog.pg_identify_object(o.classid,o.oid,0) i
    WHERE NOT EXISTS (SELECT FROM exempt e WHERE e.classid=o.classid AND e.oid=o.oid AND e.subid=0)
    ORDER BY o.classid,o.oid LIMIT 1;`;
}

export const EXISTING_MANAGED_ROLES_CHECK_SQL = `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN (${MANAGED_CLUSTER_ROLES.map((role) => `'${role}'`).join(", ")}) ORDER BY rolname;${NL}`;

export const ADMIN_ROLE_ATTRIBUTES_CHECK_SQL = `SELECT current_user, rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_catalog.pg_roles WHERE rolname = current_user;${NL}`;

const RDS_ADMIN_RLS_CHECK_SQL = `SELECT pg_catalog.row_security_active('public.notification_recipients'::regclass),
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles AS rds
    WHERE rds.rolname = 'rds_superuser' AND pg_catalog.pg_has_role(admin.oid, rds.oid, 'MEMBER')),
  admin.rolbypassrls
FROM pg_catalog.pg_roles AS admin WHERE admin.rolname = current_user;
`;

const RDS_RUNTIME_ROLE_CHECK_SQL = `SELECT EXISTS (
  SELECT 1 FROM pg_catalog.pg_roles AS runtime
  JOIN pg_catalog.pg_roles AS rds ON rds.rolname = 'rds_superuser'
  WHERE runtime.rolname IN ('authenticator', 'anon', 'authenticated', 'service_role', 'supabase_auth_admin')
    AND pg_catalog.pg_has_role(runtime.oid, rds.oid, 'MEMBER')
);
`;

const PG_TRGM_SCHEMA_SQL = `SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm';${NL}`;

export function extractBootstrapRoles(bootstrapSql) {
  const match = /FOREACH\s+role_name\s+IN\s+ARRAY\s+ARRAY\[([\s\S]*?)\]\s+LOOP/u.exec(String(bootstrapSql ?? ""));
  if (!match) throw new Error("cannot extract bootstrap role list from bootstrap-roles SQL block");
  return [...match[1].matchAll(/'([a-z0-9_]+)'/gu)].map((entry) => entry[1]);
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
  return extractSqlBlocks(readFileSync(join(checkout, GUIDE_PAGE_RELATIVE_PATH), "utf8"), requiredNames);
}

// Bind replay to committed migration bytes before starting any disposable container.
export function readManagedMigrationChain(checkout = root, { suppliedMode = false, runSubprocess = spawnSync } = {}) {
  const folder = join(checkout, "supabase/migrations");
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) {
    throw new Error("invalid managed migration directory");
  }
  const { binary, path: gitPath } = resolveGitExecutable();
  const env = { ...processEnvironment, PATH: gitPath };
  const result = runSubprocess(
    binary,
    ["--no-replace-objects", "-C", checkout, "ls-tree", "-r", "-z", "HEAD", "--", "supabase/migrations"],
    { encoding: "utf8", env },
  );
  if (result.error || result.status !== 0) {
    if (suppliedMode) {
      throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure("migration chain listing", result));
    }
    throw new Error("cannot read committed supabase/migrations");
  }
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
    const blob = runSubprocess(binary, ["--no-replace-objects", "-C", checkout, "cat-file", "blob", oid], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env,
    });
    if (blob.error || blob.status !== 0) {
      if (suppliedMode) {
        throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure("migration blob read", blob));
      }
      throw new Error(`cannot read committed migration ${name}`);
    }
    return { name, sql: blob.stdout };
  });
}

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

export function adaptChannelPurchasedSourceForCloudSql(sourceSql, spec = CLOUDSQL_ENVELOPE_ADAPTATION) {
  if (typeof sourceSql !== "string" || sha256Hex(sourceSql) !== spec.sourceSha256) {
    throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: source migration sha256 mismatch");
  }
  let derivedSql = sourceSql;
  let totalReplacements = 0;
  for (const { from, to } of spec.replacements) {
    const count = derivedSql.split(from).length - 1;
    if (count !== 1) throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: unexpected envelope replacement count");
    derivedSql = derivedSql.replaceAll(from, () => to);
    totalReplacements += count;
  }
  if (totalReplacements !== spec.expectedReplacements) throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: unexpected envelope replacement count");
  if (sha256Hex(derivedSql) !== spec.derivedSha256) throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: derived migration sha256 mismatch");
  return derivedSql;
}

export function applyProviderProfileToMigrations(migrations, providerProfile = "stock", spec = CLOUDSQL_ENVELOPE_ADAPTATION) {
  if (!ALLOWED_PROVIDER_PROFILE_SET.has(providerProfile)) throw new SuppliedFixedDiagnosticError("cli_invalid: unsupported --provider-profile value");
  if (providerProfile !== "cloudsql") return { migrations, adaptation: null };
  const matches = migrations.map((entry, index) => (entry?.name === spec.migrationName ? index : -1)).filter((index) => index >= 0);
  if (matches.length !== 1) throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: target migration missing or duplicated");
  const targetIndex = matches[0];
  const derivedSql = adaptChannelPurchasedSourceForCloudSql(migrations[targetIndex].sql, spec);
  return {
    migrations: migrations.map((entry, index) => (index === targetIndex ? { ...entry, sql: derivedSql } : entry)),
    adaptation: { path: spec.migrationPath, ordinal: targetIndex + 1, sourceSha256: spec.sourceSha256, derivedSha256: spec.derivedSha256 },
  };
}

const VALID_ROLE_IDENT = /^[a-z_][a-z0-9_$-]{0,62}$/u;
export const quoteIdent = (id) => `"${String(id).replaceAll('"', '""')}"`;
const quoteLit = (val) => `'${String(val).replaceAll("'", "''")}'`;
// Matches pg_dump/pg_dumpall fmtId() formatting in closed allowlist comparisons only; never used to render executable SQL.
const pgDumpIdent = (id) => (/^[a-z_][a-z0-9_$]*$/u.test(id) ? id : quoteIdent(id));
const unquoteIdent = (tok) => (tok.startsWith('"') && tok.endsWith('"') ? tok.slice(1, -1).replaceAll('""', '"') : tok);
const lexSort = (arr) => arr.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export const MANAGED_SERVICES_LEGS = Object.freeze([
  "replay",
  "restore",
  "fenced-stock",
  "fenced-cloudsql",
  "fenced-provided",
]);
const MANAGED_SERVICES_LEG_SET = new Set(MANAGED_SERVICES_LEGS);
const VALID_LEGS_HINT = `valid legs: ${MANAGED_SERVICES_LEGS.join(", ")}`;
const KNOWN_CLI_VALUE_FLAGS = new Set(["--database-url", "--provider-profile", "--adopter-roles"]);

export function parseManagedServicesLegs(argv, env = processEnvironment) {
  let raw = null;
  let hasDatabaseUrl = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--legs" || arg.startsWith("--legs=")) {
      if (raw !== null) throw new Error("duplicate --legs option");
      raw = arg === "--legs" ? argv[++i] : arg.slice("--legs=".length);
      if (!raw || (arg === "--legs" && raw.startsWith("--")) || !raw.trim()) {
        throw new Error(`missing value for --legs (${VALID_LEGS_HINT})`);
      }
      continue;
    }
    const eq = arg.indexOf("=");
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    if (KNOWN_CLI_VALUE_FLAGS.has(flag)) {
      if (flag === "--database-url") hasDatabaseUrl = true;
      if (eq === -1 && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) i++;
      continue;
    }
    throw new Error(arg.startsWith("-") ? `cli_invalid: unknown CLI option (${VALID_LEGS_HINT})` : "cli_invalid: unexpected CLI positional argument");
  }
  if (raw === null) {
    return env?.OPENLUP_TEST_FENCED_RESTORE === "1" ? [...MANAGED_SERVICES_LEGS] : ["replay", "restore"];
  }
  if (hasDatabaseUrl) {
    throw new Error("cli_invalid: --legs cannot be combined with --database-url");
  }
  const legs = [];
  const seen = new Set();
  for (const token of raw.split(",")) {
    const leg = token.trim();
    if (!leg) throw new Error(`cli_invalid: empty leg in --legs (${VALID_LEGS_HINT})`);
    if (!MANAGED_SERVICES_LEG_SET.has(leg)) throw new Error(`cli_invalid: unknown leg in --legs (${VALID_LEGS_HINT})`);
    if (seen.has(leg)) throw new Error(`cli_invalid: duplicate leg "${leg}" in --legs (${VALID_LEGS_HINT})`);
    seen.add(leg);
    legs.push(leg);
  }
  return legs;
}

function stripLegsArg(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--legs") {
      i++;
      continue;
    }
    if (arg.startsWith("--legs=")) continue;
    out.push(arg);
  }
  return out;
}

export function parseCliArgs(argv) {
  let databaseUrl = null, adopterRoles = null, providerProfile = null;
  const readVal = (flag, arg, i) => {
    const v = arg === flag ? argv[i + 1] : arg.slice(flag.length + 1);
    if (!v || (arg === flag && v.startsWith("--"))) throw new Error(`missing value for ${flag}`);
    return [v, arg === flag ? i + 1 : i];
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--database-url" || arg.startsWith("--database-url=")) {
      if (databaseUrl !== null) throw new Error("duplicate --database-url option");
      [databaseUrl, i] = readVal("--database-url", arg, i);
    } else if (arg === "--provider-profile" || arg.startsWith("--provider-profile=")) {
      if (providerProfile !== null) throw new Error("duplicate --provider-profile option");
      let value; [value, i] = readVal("--provider-profile", arg, i);
      if (!ALLOWED_PROVIDER_PROFILE_SET.has(value)) throw new Error("cli_invalid: unsupported --provider-profile value");
      providerProfile = value;
    } else if (arg === "--adopter-roles" || arg.startsWith("--adopter-roles=")) {
      if (adopterRoles !== null) throw new Error("duplicate --adopter-roles option");
      let raw; [raw, i] = readVal("--adopter-roles", arg, i);
      const roles = raw.split(",").map((r) => r.trim()).filter(Boolean);
      if (!roles.length) throw new Error("missing value for --adopter-roles");
      for (const role of roles) if (!VALID_ROLE_IDENT.test(role)) throw new Error("cli_invalid: invalid role name in --adopter-roles");
      adopterRoles = [...new Set(roles)];
    } else throw new Error(arg.startsWith("-") ? "cli_invalid: unknown CLI option" : "cli_invalid: unexpected CLI positional argument");
  }
  const resolvedProfile = providerProfile ?? "stock";
  if (resolvedProfile !== "stock" && databaseUrl === null) {
    throw new Error(`cli_invalid: ${resolvedProfile} profile requires --database-url`);
  }
  return { databaseUrl, adopterRoles: adopterRoles ?? [], providerProfile: resolvedProfile };
}

export const buildManagedRoleSet = ({ adopterRoles = [] } = {}) =>
  [...new Set([...OPENLUP_BASE_ROLES, DEFAULT_GUARDED_WRITER_ROLE, ...adopterRoles])];
export const buildSelectionFlags = ({ schemas = BASE_SELECTED_SCHEMAS, includePgTrgm = true } = {}) =>
  [...new Set(schemas)].map((s) => `--schema=${quoteIdent(s)}`).concat(includePgTrgm ? ["--extension=pg_trgm"] : []);

export function extractRoleSafetyBlock(migrations) {
  const migration = migrations.find((e) => e.name === ROLE_SAFETY_MIGRATION);
  if (!migration) throw new Error(`missing committed migration ${ROLE_SAFETY_MIGRATION}`);
  const slice = migration.sql.split(NL).slice(17, 32).join(NL);
  if (!slice.startsWith("DO $$ DECLARE installer oid; owner_id oid; BEGIN") || !slice.includes("channel_purchase_writer_role_unsafe") || !slice.trimEnd().endsWith("END; $$;")) {
    throw new Error(`unexpected role-safety block layout in ${ROLE_SAFETY_MIGRATION}`);
  }
  return `${slice}${NL}`;
}

function skipSqlAtom(s, i) {
  const c = s[i];
  if (c === "'" || ((c === "E" || c === "e") && s[i + 1] === "'")) {
    const esc = c !== "'";
    let j = esc ? i + 2 : i + 1;
    while (j < s.length) { const ch = s[j++]; if (esc && ch === "\\" && j < s.length) j++; else if (ch === "'") { if (s[j] === "'") j++; else break; } }
    return j;
  }
  if (c === '"') { let j = i + 1; while (j < s.length) { if (s[j++] === '"') { if (s[j] === '"') j++; else break; } } return j; }
  if (c === "$") {
    const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(s.slice(i));
    if (m) { const close = s.indexOf(m[0], i + m[0].length); return close === -1 ? s.length : close + m[0].length; }
  }
  return i;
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
    } else if (ch === ";") { buf += ";"; i++; flush(); } else {
      const next = skipSqlAtom(sql, i);
      if (next > i) { buf += sql.slice(i, next); i = next; } else { buf += ch; i++; }
    }
  }
  flush();
  return statements;
}

const DB_PRIV_WORDS = new Set(["ALL", "PRIVILEGES", "CREATE", "CONNECT", "TEMPORARY", "TEMP"]);
const tokIdent = (t) => (t?.kind === "ident" ? t.value : t?.kind === "word" ? t.value.toLowerCase() : null);
const isWord = (t, w) => t?.kind === "word" && t.upper === w;

function matchDatabaseStatement(stmt, dbName) {
  const toks = tokenizeTopLevelSql(stmt), isDb = (t) => tokIdent(t) === dbName;
  if ((isWord(toks[0], "CREATE") || isWord(toks[0], "ALTER")) && isWord(toks[1], "DATABASE") && isDb(toks[2])) return { start: toks[2].start, end: toks[2].end, extract: isWord(toks[0], "ALTER") && isWord(toks[3], "SET") };
  if (isWord(toks[0], "COMMENT") && isWord(toks[1], "ON") && isWord(toks[2], "DATABASE") && isDb(toks[3]) && isWord(toks[4], "IS")) return { start: toks[3].start, end: toks[3].end, extract: true };
  if (isWord(toks[0], "ALTER") && (isWord(toks[1], "ROLE") || isWord(toks[1], "USER")) && tokIdent(toks[2]) !== null && isWord(toks[3], "IN") && isWord(toks[4], "DATABASE") && isDb(toks[5])) return { start: toks[5].start, end: toks[5].end, extract: isWord(toks[6], "SET") };
  if (isWord(toks[0], "GRANT") || isWord(toks[0], "REVOKE")) {
    const op = toks[0].upper;
    let p = op === "REVOKE" && isWord(toks[1], "GRANT") && isWord(toks[2], "OPTION") && isWord(toks[3], "FOR") ? 4 : 1, sawPriv = false;
    for (; p < toks.length; p++) { if (toks[p].kind === "word" && DB_PRIV_WORDS.has(toks[p].upper)) sawPriv = true; else if (!(toks[p].kind === "punct" && toks[p].value === ",")) break; }
    if (sawPriv && isWord(toks[p], "ON") && isWord(toks[p + 1], "DATABASE") && isDb(toks[p + 2]) && isWord(toks[p + 3], op === "GRANT" ? "TO" : "FROM")) return { start: toks[p + 2].start, end: toks[p + 2].end, extract: true };
  }
  return null;
}

function replaceDbTokenInStatement(stmt, dbName, replacement = "__DB__") {
  if (/^\\connect\s+/u.test(stmt)) { const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); return stmt.replace(new RegExp(`^(\\\\connect\\s+(?:-reuse-previous=\\S+\\s+)?)(?:${esc(quoteIdent(dbName))}|\\b${esc(dbName)}\\b)`, "u"), (_, p) => `${p}${replacement}`); }
  const m = matchDatabaseStatement(stmt, dbName);
  return m ? `${stmt.slice(0, m.start)}${replacement}${stmt.slice(m.end)}` : stmt;
}

export const extractDbSettingsAndAclsFromDump = (schemaDumpText, { sourceDb, targetDb }) =>
  splitSqlStatements(schemaDumpText).flatMap((s) => { const m = matchDatabaseStatement(s, sourceDb); return m?.extract ? [`${s.slice(0, m.start)}${quoteIdent(targetDb)}${s.slice(m.end)}`] : []; }).join(NL);

// PG 17 desugars BETWEEN in CHECK constraints into nested AND on source, which pg_restore flattens on target.
// Token-aware: skips single-quoted, E'...', double-quoted, and dollar-quoted spans so literals are never touched.
function normalizeCheckConstraints(stmt) {
  if (!/^(?:CREATE|ALTER)\s+TABLE\b/u.test(stmt) || !/\bCHECK\s*\(/u.test(stmt)) return stmt;
  const scan = (s, fn) => {
    let d = 0;
    for (let i = 0; i < s.length; i++) {
      const next = skipSqlAtom(s, i);
      if (next > i) { i = next - 1; continue; }
      if (s[i] === "(") d++; else if (s[i] === ")") d--;
      const r = fn(i, d); if (r === false) return false; if (typeof r === "number") i += r;
    }
    return true;
  };
  const splitAnd = (s) => { const p = []; let st = 0; scan(s, (i, d) => { if (d === 0 && s.startsWith(" AND ", i)) { p.push(s.slice(st, i)); st = i + 5; return 4; } }); p.push(s.slice(st)); return p; };
  const strip = (s) => { let c = s.trim(); while (c.startsWith("(") && c.endsWith(")") && scan(c, (i, d) => !(d === 0 && i < c.length - 1))) c = c.slice(1, -1).trim(); return c; };
  const flatAnd = (raw) => { const inn = strip(raw), ps = splitAnd(inn); return ps.length === 1 ? [inn] : ps.flatMap(flatAnd); };
  const canon = (raw) => { const fs = flatAnd(raw); return fs.length === 1 ? fs[0] : fs.map((x) => `(${x})`).join(" AND "); };
  let out = "", pos = 0;
  for (let i = 0; i < stmt.length; i++) {
    const next = skipSqlAtom(stmt, i);
    if (next > i) { i = next - 1; continue; }
    if (stmt.startsWith("CHECK (", i) && (i === 0 || !/[A-Za-z0-9_$]/u.test(stmt[i - 1]))) {
      let end = i + 6, d = 0;
      for (; end < stmt.length; end++) {
        const a = skipSqlAtom(stmt, end);
        if (a > end) { end = a - 1; continue; }
        if (stmt[end] === "(") d++; else if (stmt[end] === ")" && --d === 0) break;
      }
      out += `${stmt.slice(pos, i)}CHECK ((${canon(stmt.slice(i + 7, end))}))`;
      pos = end + 1; i = end;
    }
  }
  return out + stmt.slice(pos);
}

export function normalizeSchemaDump(dumpText, { databaseName }) {
  const stmts = splitSqlStatements(dumpText).map((s) => normalizeCheckConstraints(replaceDbTokenInStatement(s, databaseName)));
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

export function filterGlobalsStatements(dumpText, allowedRoles) {
  const allowed = new Set(allowedRoles);
  return splitSqlStatements(dumpText).filter((s) => {
    const cr = /^(?:(?:CREATE|ALTER)\s+ROLE|COMMENT\s+ON\s+ROLE)\s+("(?:""|[^"])+"|[^\s;]+)/u.exec(s);
    if (cr) return allowed.has(unquoteIdent(cr[1]));
    const gr = /^GRANT\s+("(?:""|[^"])+"|[^\s;]+)\s+TO\s+("(?:""|[^"])+"|[^\s;]+)/u.exec(s);
    return Boolean(gr && (allowed.has(unquoteIdent(gr[1])) || allowed.has(unquoteIdent(gr[2]))));
  }).map((s) => canonicalizeAlterRoleWith(s));
}
export const normalizeGlobalsDump = (dumpText, allowedRoles) => lexSort(filterGlobalsStatements(dumpText, allowedRoles));

export function buildClosedSchemaAllowlist({ bypassRoles = [], rowSecuredTables = [], openlupAdminStatements = [] } = {}) {
  const requiredTargetStatements = [], targetOnly = new Set(openlupAdminStatements);
  for (const { schema, table, qname } of rowSecuredTables) for (const role of bypassRoles) {
    const stmt = `CREATE POLICY ${pgDumpIdent(`openlup_bypass_${role}`)} ON ${qname ?? `${pgDumpIdent(schema)}.${pgDumpIdent(table)}`} TO ${pgDumpIdent(role)} USING (true) WITH CHECK (true);`;
    targetOnly.add(stmt); requiredTargetStatements.push(stmt);
  }
  return { sourceOnly: new Set(), targetOnly, requiredTargetStatements };
}
export function buildClosedGlobalsAllowlist({ sourceGlobals, sourceGrantor = null, targetGrantor = null, envelopeRoles = [] }) {
  const sourceOnly = new Set(), targetOnly = new Set();
  for (const stmt of sourceGlobals) {
    const m = /^ALTER\s+ROLE\s+(postgres|service_role)\s+WITH\s+([\s\S]+);$/u.exec(stmt);
    if (!m) continue;
    const next = canonicalizeAlterRoleWith(`ALTER ROLE ${m[1]} WITH ${m[2].split(/\s+/u).map((t) => (t === "BYPASSRLS" ? "NOBYPASSRLS" : m[1] === "postgres" && t === "REPLICATION" ? "NOREPLICATION" : t)).join(" ")};`);
    if (next !== stmt) { sourceOnly.add(stmt); targetOnly.add(next); }
  }
  if (sourceGrantor && targetGrantor && sourceGrantor !== targetGrantor) {
    const w = pgDumpIdent(DEFAULT_GUARDED_WRITER_ROLE);
    sourceOnly.add(`GRANT ${w} TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY ${pgDumpIdent(sourceGrantor)};`);
    targetOnly.add(`GRANT ${w} TO postgres WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY ${pgDumpIdent(targetGrantor)};`);
  }
  for (const r of envelopeRoles) for (const q of new Set([pgDumpIdent(r), quoteIdent(r)])) targetOnly.add(`GRANT ${q} TO postgres WITH INHERIT TRUE GRANTED BY postgres;`);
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
  const a = pgDumpIdent(targetAdmin);
  return [
    "CREATE SCHEMA openlup_admin;", `ALTER SCHEMA openlup_admin OWNER TO ${a};`,
    `CREATE FUNCTION openlup_admin.apply_bypass_policies(fix boolean DEFAULT false) RETURNS void${NL}    LANGUAGE plpgsql${NL}    SET search_path TO 'pg_catalog'${NL}    AS $$${fnMatch[1]}$$;`,
    `ALTER FUNCTION openlup_admin.apply_bypass_policies(fix boolean) OWNER TO ${a};`, `CREATE TABLE openlup_admin.bypass_role (${NL}    role regrole NOT NULL${NL});`,
    `ALTER TABLE openlup_admin.bypass_role OWNER TO ${a};`, `ALTER TABLE ONLY openlup_admin.bypass_role${NL}    ADD CONSTRAINT bypass_role_pkey PRIMARY KEY (role);`,
    "REVOKE ALL ON FUNCTION openlup_admin.apply_bypass_policies(fix boolean) FROM PUBLIC;", `GRANT ALL ON FUNCTION openlup_admin.apply_bypass_policies(fix boolean) TO ${a};`,
  ];
}
// One declared, ordered source-to-target database collation version change; versions stay opaque strings.
const COLLATION_VERSION_TOKEN = /^[A-Za-z0-9](?:[A-Za-z0-9_+]|\.(?!\.))*$/u;
export function parseCollationVersionDelta(raw) {
  if (raw === undefined || raw === null) return null;
  const parts = typeof raw === "string" ? raw.split(":") : [];
  if (parts.length !== 2 || !parts.every((p) => COLLATION_VERSION_TOKEN.test(p)) || parts[0] === parts[1]) {
    throw new Error("restore_db_collation_delta_invalid: the collation version delta must be <source-version>:<target-version>, two distinct versions without whitespace, wildcards or ranges");
  }
  return Object.freeze({ source: parts[0], target: parts[1] });
}
const fmtDbValue = (v) => (v === null ? "<null>" : v);
export function parseDatabaseObservation(stdout, side) {
  try { return JSON.parse(String(stdout ?? "").trim()); } catch { throw new Error(`restore_db_observation_invalid: ${side} observation unreadable`); }
}
export function assertDatabaseObservation(props, side) {
  const bad = !props || typeof props !== "object" ? "observation" : DB_PROPERTY_KEYS.find((k) => !Object.hasOwn(props, k) || (props[k] !== null && typeof props[k] !== "string"));
  if (bad) throw new Error(`restore_db_observation_invalid: ${side} ${bad} missing or unreadable`);
  if (props.datcollversion !== props.actualcollversion) {
    throw new Error(`restore_db_collation_version_mismatch: ${side} datcollversion=${fmtDbValue(props.datcollversion)} actual=${fmtDbValue(props.actualcollversion)}`);
  }
  return props;
}
export function assertMatchingDatabaseProperties(srcProps, dstProps, { collationVersionDelta = null } = {}) {
  const delta = parseCollationVersionDelta(collationVersionDelta);
  assertDatabaseObservation(srcProps, "source");
  assertDatabaseObservation(dstProps, "target");
  const fields = delta ? DB_CREATION_KEYS : [...DB_CREATION_KEYS, "datcollversion"];
  const diffs = fields.filter((k) => srcProps[k] !== dstProps[k]).map((k) => `${k}: source=${fmtDbValue(srcProps[k])} vs target=${fmtDbValue(dstProps[k])}`);
  if (diffs.length) throw new Error(`restore_db_property_mismatch: ${diffs.join("; ")}`);
  if (delta && (srcProps.datcollversion !== delta.source || dstProps.datcollversion !== delta.target)) {
    throw new Error(`restore_db_collation_delta_mismatch: declared ${delta.source}:${delta.target} vs observed source=${fmtDbValue(srcProps.datcollversion)} target=${fmtDbValue(dstProps.datcollversion)}`);
  }
}
export function assertDatabaseObservationUnchanged(admitted, current, side) {
  const changed = DB_PROPERTY_KEYS.filter((k) => !current || typeof current !== "object" || admitted[k] !== current[k]);
  if (changed.length) throw new Error(`restore_db_collation_observation_changed: ${side} ${changed.join(", ")}`);
}
// Auth ledger admission: the pinned GoTrue digest carries its exact auth.schema_migrations inventory; a source
// ledger is admitted only when every source ID is known to that digest and no pending ID is at or below its head.
// Closed list of pre-squash IDs: a hosted Auth schema created before the squashed initial migration "00" records
// the original GoTrue migrations (users, instances, refresh tokens, user metadata, instance deleted_at, audit log,
// refresh token updated_at) whose objects "00" creates with IF NOT EXISTS; a fresh install never writes them.
// They are admitted only when the pin starts with "00" and they sort strictly below the pin's first later ID.
export const AUTH_LEGACY_PRE_SQUASH_IDS = Object.freeze(["20171026211738", "20171026211808", "20171026211834", "20180103212743", "20180108183307", "20180119214651", "20180125194653"]);
const AUTH_SQUASHED_INITIAL_ID = "00";
const DECIMAL_ID = /^\d+$/u;
const MD5_HEX = /^[0-9a-f]{32}$/u;
const stripZeros = (v) => v.replace(/^0+(?=\d)/u, "");
const numericCompare = (a, b) => { const x = stripZeros(a), y = stripZeros(b); return x.length - y.length || (x < y ? -1 : x > y ? 1 : 0); };
const versionOrder = (a, b) => numericCompare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
const pinLabel = (pin) => `${pin?.tag ?? "<unknown>"}@${pin?.digest ?? "<unknown>"}`;
const isVersionList = (list) => Array.isArray(list) && list.length > 0 && list.every((v) => typeof v === "string" && DECIMAL_ID.test(v)) && new Set(list).size === list.length;
// otherSessions counts every other client session on this database (the writer fence probe); connection binds the read to one endpoint.
export const AUTH_LEDGER_SQL = `BEGIN READ ONLY;${NL}SELECT json_build_object('rows', coalesce((SELECT json_agg(json_build_object('version', s.version::text, 'digest', pg_catalog.md5(ROW(s.*)::text)) ORDER BY s.version::text COLLATE "C") FROM auth.schema_migrations s), '[]'::json), 'otherSessions', (SELECT count(*) FROM pg_catalog.pg_stat_activity a WHERE a.datname = pg_catalog.current_database() AND a.backend_type = 'client backend' AND a.pid <> pg_catalog.pg_backend_pid()), 'connection', json_build_object('database', pg_catalog.current_database(), 'user', current_user, 'serverAddr', pg_catalog.inet_server_addr()::text, 'serverPort', pg_catalog.inet_server_port()))::text;${NL}COMMIT;${NL}`;
export function validateAuthInventory(pin) {
  if (!isVersionList(pin?.migrationVersions)) throw new Error(`restore_auth_inventory_invalid: Auth ${pinLabel(pin)} has no valid, nonempty, unique migrationVersions inventory`);
  return pin.migrationVersions;
}
// inet_server_addr()::text is a bare IP address with an optional prefix length; nothing else (no scheme, userinfo, host name, path or query) is evidence.
const isServerAddr = (value) => {
  if (value === null) return true;
  const match = typeof value === "string" ? /^([0-9A-Fa-f:.]{2,45})(?:\/(\d{1,3}))?$/u.exec(value) : null;
  const family = match ? isIP(match[1]) : 0;
  return family !== 0 && (match[2] === undefined || Number(match[2]) <= (family === 4 ? 32 : 128));
};
export function parseAuthLedger(stdout) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout ?? "").trim()); } catch { parsed = null; }
  const rows = parsed?.rows;
  const c = parsed?.connection;
  const connectionOk = c && typeof c === "object" && typeof c.database === "string" && typeof c.user === "string" && isServerAddr(c.serverAddr) && (c.serverPort === null || (Number.isInteger(c.serverPort) && c.serverPort > 0 && c.serverPort < 65536));
  if (!Array.isArray(rows) || !Number.isInteger(parsed.otherSessions) || !connectionOk || rows.some((r) => typeof r?.digest !== "string" || !MD5_HEX.test(r.digest)) || !isVersionList(rows.map((r) => r?.version))) {
    throw new Error("restore_auth_ledger_unavailable: the auth.schema_migrations ledger is missing, empty, unreadable or malformed");
  }
  return { versions: rows.map((r) => r.version), digests: Object.fromEntries(rows.map((r) => [r.version, r.digest])), otherSessions: parsed.otherSessions, connection: { database: c.database, user: c.user, serverAddr: c.serverAddr, serverPort: c.serverPort } };
}
export function assertSourceFenced(ledger) {
  if (ledger.otherSessions !== 0) throw new Error("restore_auth_source_changed: other sessions are connected to the source database; establish the writer fence and capture again");
}
export function assertAuthLedgerCompatibility({ pin, sourceVersions }) {
  const inventory = validateAuthInventory(pin);
  if (!isVersionList(sourceVersions)) throw new Error("restore_auth_ledger_unavailable: the source auth.schema_migrations ledger is missing, empty, unreadable or malformed");
  const head = [...sourceVersions].sort(versionOrder).at(-1), known = new Set(inventory), source = new Set(sourceVersions);
  const sorted = [...inventory].sort(versionOrder), firstLater = sorted[0] === AUTH_SQUASHED_INITIAL_ID ? sorted[1] : undefined;
  const legacy = (v) => firstLater !== undefined && AUTH_LEGACY_PRE_SQUASH_IDS.includes(v) && numericCompare(v, firstLater) < 0;
  const unknown = sourceVersions.filter((v) => !known.has(v) && !legacy(v)).sort(versionOrder);
  if (unknown.length) throw new Error(`restore_auth_unknown_migration: Auth ${pinLabel(pin)} does not know source migration ${unknown.join(", ")} (source head ${head})`);
  const pending = inventory.filter((v) => !source.has(v)).sort(versionOrder);
  const gaps = pending.filter((v) => numericCompare(v, head) <= 0);
  if (gaps.length) throw new Error(`restore_auth_migration_gap: source head ${head} lacks earlier Auth ${pinLabel(pin)} migration ${gaps.join(", ")}`);
  return { head, pending };
}
export function assertAuthReplayInventory(pin, replayVersions) {
  const inventory = [...validateAuthInventory(pin)].sort(), replay = [...replayVersions].sort();
  if (inventory.join(NL) !== replay.join(NL)) {
    const missing = inventory.filter((v) => !replay.includes(v)), extra = replay.filter((v) => !inventory.includes(v));
    throw new Error(`restore_auth_inventory_invalid: Auth ${pinLabel(pin)} replay ledger differs from migrationVersions (missing: ${missing.join(", ") || "<none>"}; unexpected: ${extra.join(", ") || "<none>"})`);
  }
}
// Lists every ledger difference other than exactly the allowed pending additions; existing rows compare by full-row digest.
export function diffAuthLedger(admitted, current, pending = []) {
  const allowed = new Set(pending), diffs = [];
  for (const [v, d] of Object.entries(admitted.digests)) if (!Object.hasOwn(current.digests, v)) diffs.push(`removed ${v}`); else if (current.digests[v] !== d) diffs.push(`changed ${v}`);
  const added = Object.keys(current.digests).filter((v) => !Object.hasOwn(admitted.digests, v));
  for (const v of added) if (!allowed.has(v)) diffs.push(`added ${v}`);
  for (const v of pending) if (!added.includes(v)) diffs.push(`pending ${v} not applied`);
  return diffs;
}
export function assertMatchingExtensions(srcExtensions, dstExtensions, label) {
  const toMap = (arr) => new Map(arr.map((e) => [e.extname, `${e.extversion}@${e.schema}`]));
  const sm = toMap(srcExtensions), dm = toMap(dstExtensions), names = [...new Set([...sm.keys(), ...dm.keys()])].sort();
  const diffs = names.filter((n) => sm.get(n) !== dm.get(n)).map((n) => `${n}: source=${sm.get(n) ?? "<missing>"} vs target=${dm.get(n) ?? "<missing>"}`);
  if (diffs.length) throw new Error(`restore_extension_parity_mismatch (${label}): ${diffs.join("; ")}`);
}
export function assertTargetExtensionVersionAvailable(availableVersions, ext) {
  if (!availableVersions.includes(ext.extversion)) {
    throw new Error(`restore_extension_version_unavailable: target cannot install ${ext.extname} version ${ext.extversion} (available: ${availableVersions.join(", ") || "<none>"})`);
  }
}
export const buildExpectedBypassRoleSet = (sourceRoles = []) => [...new Set([...sourceRoles, "postgres", "service_role"])].sort();
export function assertMatchingDataDigests(srcDigests, dstDigests, label, { expectedBypassRoleDigest = null } = {}) {
  const effectiveSrc = expectedBypassRoleDigest ? new Map([...srcDigests, ["openlup_admin.bypass_role", expectedBypassRoleDigest]]) : srcDigests;
  const sk = [...effectiveSrc.keys()].sort(), dk = [...dstDigests.keys()].sort();
  if (sk.join(NL) !== dk.join(NL)) throw new Error(`data_parity_inventory_mismatch (${label}): source=[${sk.join(",")}] vs target=[${dk.join(",")}]`);
  const diffs = sk.flatMap((k) => { const a = effectiveSrc.get(k), b = dstDigests.get(k), r = ["relkind", "populated", "rowCount", "contentHash"].filter((f) => a[f] !== b[f]); return r.length ? [`${k} (${r.join(",")}): source=${JSON.stringify(a)} vs target=${JSON.stringify(b)}`] : []; });
  if (diffs.length) throw new Error(`data_parity_mismatch (${label}):${NL}${diffs.join(NL)}`);
}
export const extractAclTocLines = (tocText) => tocText.split(NL).filter((line) => /^\d+; \d+ \d+ (?:DEFAULT )?ACL\b/u.test(line));
function tokenizeTopLevelSql(stmt) {
  const tokens = [];
  for (let i = 0; i < stmt.length;) {
    const c = stmt[i];
    if (/\s/u.test(c)) { i++; continue; }
    if (c === "(") { let d = 1; i++; while (i < stmt.length && d > 0) { const next = skipSqlAtom(stmt, i); if (next > i) i = next; else { if (stmt[i] === "(") d++; else if (stmt[i] === ")") d--; i++; } } continue; }
    const next = skipSqlAtom(stmt, i);
    if (next > i) { tokens.push(c === '"' ? { kind: "ident", value: unquoteIdent(stmt.slice(i, next)), start: i, end: next } : { kind: "str", start: i, end: next }); i = next; continue; }
    if (c === "," || c === ";") { tokens.push({ kind: "punct", value: c, start: i, end: i + 1 }); i++; continue; }
    let j = i; while (j < stmt.length && !/[\s(),;'"]/u.test(stmt[j])) j++;
    const value = stmt.slice(i, j);
    tokens.push({ kind: "word", value, upper: value.toUpperCase(), start: i, end: j }); i = j;
  }
  return tokens;
}
export function extractAclRoles(aclSql) {
  const roles = new Set(), builtIn = new Set(["PUBLIC", "CURRENT_USER", "CURRENT_ROLE", "SESSION_USER"]), stop = new Set(["WITH", "GRANTED", "CASCADE", "RESTRICT", "IN", "GRANT", "REVOKE"]);
  const addRole = (t) => { if (t && (t.kind === "ident" || (t.kind === "word" && !builtIn.has(t.upper)))) roles.add(t.value); };
  const collectList = (toks, idx) => { for (; idx < toks.length; idx++) { const t = toks[idx]; if ((t.kind === "punct" && t.value === ";") || (t.kind === "word" && stop.has(t.upper))) break; if ((t.kind === "punct" && t.value === ",") || isWord(t, "GROUP")) continue; addRole(t); } return idx; };
  for (const stmt of splitSqlStatements(aclSql)) {
    const toks = tokenizeTopLevelSql(stmt);
    if (!toks.length || toks[0].kind !== "word") continue;
    let idx = 0;
    if (isWord(toks[0], "SET") && toks[1]?.kind === "word") {
      if (isWord(toks[1], "ROLE") && toks[2] && !isWord(toks[2], "NONE") && !isWord(toks[2], "DEFAULT")) addRole(toks[2]);
      if (isWord(toks[1], "SESSION") && isWord(toks[2], "AUTHORIZATION") && toks[3] && !isWord(toks[3], "DEFAULT")) addRole(toks[3]);
      continue;
    }
    if (isWord(toks[0], "ALTER") && isWord(toks[1], "DEFAULT") && isWord(toks[2], "PRIVILEGES")) {
      idx = isWord(toks[3], "FOR") && (isWord(toks[4], "ROLE") || isWord(toks[4], "USER")) ? collectList(toks, 5) : 3;
      while (idx < toks.length && !isWord(toks[idx], "GRANT") && !isWord(toks[idx], "REVOKE")) idx++;
    }
    const op = toks[idx]?.kind === "word" ? toks[idx].upper : "";
    if (op !== "GRANT" && op !== "REVOKE") continue;
    const kwIdx = toks.findIndex((t, p) => p > idx && isWord(t, op === "GRANT" ? "TO" : "FROM"));
    if (kwIdx === -1) continue;
    for (let p = collectList(toks, kwIdx + 1); p < toks.length; p++) if (isWord(toks[p], "GRANTED") && isWord(toks[p + 1], "BY")) { addRole(toks[p + 2]); break; }
  }
  return [...roles].sort();
}
const SCHEMA_OBJECT_CATALOGUES = [
  ["pg_class", "rel"], ["pg_proc", "pro"], ["pg_type", "typ"], ["pg_operator", "opr"], ["pg_opclass", "opc"], ["pg_opfamily", "opf"],
  ["pg_collation", "coll"], ["pg_conversion", "con"], ["pg_ts_config", "cfg"], ["pg_ts_dict", "dict"], ["pg_statistic_ext", "stx"],
];
export function buildTemporarySchemaCreatePlanSql({ selectedSchemas, allowedRoles }) {
  const schemaArr = `ARRAY[${selectedSchemas.map(quoteLit).join(",")}]::text[]`, roleArr = `ARRAY[${allowedRoles.map(quoteLit).join(",")}]::text[]`;
  const branches = SCHEMA_OBJECT_CATALOGUES.map(([cat, pfx]) =>
    `SELECT ${pfx}namespace, ${pfx}owner FROM pg_catalog.${cat}${cat === "pg_proc" ? " p WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')" : ""}`).join(" UNION ALL ");
  return `WITH objs(nspoid, owner_oid) AS (${branches}), pairs AS (SELECT DISTINCT n.oid::text AS "schemaOid", n.nspname AS schema, sr.rolname AS "schemaOwner", r.rolname AS role, EXISTS (SELECT 1 FROM pg_catalog.aclexplode(CASE WHEN cardinality(n.nspacl) > 0 THEN n.nspacl END) a WHERE a.grantee = r.oid AND a.grantor = n.nspowner AND a.privilege_type = 'CREATE') AS "keepAfterRestore" FROM objs o JOIN pg_catalog.pg_namespace n ON n.oid = o.nspoid JOIN pg_catalog.pg_roles sr ON sr.oid = n.nspowner JOIN pg_catalog.pg_roles r ON r.oid = o.owner_oid WHERE n.nspname = ANY(${schemaArr}) AND r.rolname = ANY(${roleArr}) AND o.owner_oid <> n.nspowner AND NOT (r.rolname = 'postgres' AND sr.rolname = 'pg_database_owner')) SELECT coalesce(json_agg(pairs ORDER BY schema, role), '[]'::json)::text FROM pairs;`;
}
export function removeSchemaEntriesByDumpId(tocLines, schemaOids) {
  if (!schemaOids.size) return tocLines;
  const dumpIds = new Set(tocLines.flatMap((line) => { const m = /^(\d+); 2615 (\d+) SCHEMA /u.exec(line); return m && schemaOids.has(m[2]) ? [m[1]] : []; }));
  if (dumpIds.size !== schemaOids.size) throw new Error(`restore_toc_missing_schema_entry: expected ${schemaOids.size} SCHEMA TOC entries, found ${dumpIds.size}`);
  return tocLines.filter((line) => !dumpIds.has(/^(\d+);/u.exec(line)?.[1]));
}

export function filterRestoreToc(tocText, { allowedRoles, excludeHostProvidedPgTrgm = false, aclSql = "" } = {}) {
  const allowed = new Set([...(allowedRoles ?? []), "pg_database_owner", "PUBLIC", "-"]), kept = [], disallowed = new Set();
  for (const line of tocText.split(NL)) {
    if (!line || line.startsWith(";")) continue;
    const owner = line.endsWith(" ") ? "" : (/\s([^\s]+)$/u.exec(line)?.[1] ?? "");
    if (allowedRoles && owner && !allowed.has(owner)) disallowed.add(owner);
    if (/^\d+; \d+ \d+ SCHEMA - (?:auth|public) \S+$/u.test(line)) continue;
    if (/^\d+; \d+ \d+ (?:(?:COMMENT|SECURITY LABEL|ACL) - )?(?:EVENT TRIGGER|PUBLICATION|SUBSCRIPTION)\b/u.test(line)) continue;
    if (excludeHostProvidedPgTrgm && /^\d+; \d+ \d+ EXTENSION - pg_trgm ?$/u.test(line)) continue;
    kept.push(line);
  }
  if (allowedRoles && aclSql) {
    for (const role of extractAclRoles(aclSql)) if (!allowed.has(role)) disallowed.add(role);
  }
  if (disallowed.size) throw new Error(`restore_archive_unlisted_roles: ${[...disallowed].sort().join(", ")}`);
  return kept;
}

export function buildStreamedRestoreArgs({ container, database, user = "postgres", password, listPath, dumpPath, preloadPgTrgm = false }) {
  const preload = preloadPgTrgm ? "printf '%s\\n' \"SELECT public.similarity('a', 'a');\"; " : "";
  const script = `set -euo pipefail; { ${preload}pg_restore --exit-on-error --no-publications --no-subscriptions -L "$1" -f - "$2"; } | psql -v ON_ERROR_STOP=1 -X -q -h 127.0.0.1 -U "$3" -d "$4"`;
  return ["exec", "-e", `PGPASSWORD=${password}`, container, "bash", "-c", script, "_", listPath, dumpPath, user, database];
}

function stripIpv6Brackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function isLoopbackHost(host) {
  const normalized = stripIpv6Brackets(String(host ?? "")).toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

function validateDatabaseName(database) {
  if (typeof database !== "string" || !DATABASE_NAME_PATTERN.test(database)) {
    throw new SuppliedFixedDiagnosticError("database_url_invalid: invalid database name");
  }
  return database;
}

function validateDatabaseUrlParam(key, value) {
  if (!ALLOWED_DATABASE_URL_PARAM_SET.has(key)) {
    throw new SuppliedFixedDiagnosticError("database_url_invalid: unsupported URL query parameter");
  }
  if (/[\0\r\n]/u.test(value)) {
    throw new SuppliedFixedDiagnosticError("database_url_invalid: invalid URL query parameter value");
  }
  if (key === "sslmode" && !ALLOWED_SSLMODE_SET.has(value)) {
    throw new SuppliedFixedDiagnosticError("database_url_invalid: unsupported sslmode value");
  }
  if (key === "connect_timeout" && !/^\d+$/u.test(value)) {
    throw new SuppliedFixedDiagnosticError("database_url_invalid: invalid connect_timeout value");
  }
}

export function parseDatabaseUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new Error("database_url_invalid: invalid PostgreSQL URL");
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("database_url_invalid: invalid PostgreSQL URL");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("database_url_invalid: unsupported URL protocol");
  }
  if (parsed.hash) {
    throw new Error("database_url_invalid: URL fragment is not allowed");
  }
  if (/[\0\r\n]/u.test(rawUrl)) {
    throw new Error("database_url_invalid: control characters are not allowed in URL");
  }
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd === -1) {
    throw new Error("database_url_invalid: invalid PostgreSQL URL");
  }
  const authorityAndPath = rawUrl.slice(schemeEnd + 3).split(/[?#]/u, 1)[0];
  const pathStart = authorityAndPath.indexOf("/");
  if (pathStart === -1) {
    throw new Error("database_url_invalid: URL path must be a single segment");
  }
  const rawDbSegment = authorityAndPath.slice(pathStart + 1);
  if (
    !rawDbSegment
    || rawDbSegment.includes("/")
    || !parsed.pathname.startsWith("/")
    || !parsed.pathname.slice(1)
    || parsed.pathname.slice(1).includes("/")
  ) {
    throw new Error("database_url_invalid: URL path must be a single segment");
  }
  const host = stripIpv6Brackets(parsed.hostname);
  let database;
  let user;
  let password;
  try {
    database = decodeURIComponent(rawDbSegment);
    user = decodeURIComponent(parsed.username);
    password = decodeURIComponent(parsed.password);
  } catch {
    throw new Error("database_url_invalid: malformed percent-encoding in URL");
  }
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!host || !user || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("database_url_invalid: URL must include user, host, valid port, and database name");
  }
  if (/[\0\r\n]/u.test(host) || /[\0\r\n]/u.test(database) || /[\0\r\n]/u.test(user) || /[\0\r\n]/u.test(password)) {
    throw new Error("database_url_invalid: control characters are not allowed in URL");
  }
  validateDatabaseName(database);
  const canonicalParams = new URLSearchParams();
  const seenKeys = new Set();
  if (parsed.search.length > 1) {
    for (const segment of parsed.search.slice(1).split("&")) {
      const eqIdx = segment.indexOf("=");
      if (!segment || eqIdx === -1) {
        throw new Error("database_url_invalid: malformed URL query parameter");
      }
      let key;
      let value;
      try {
        key = decodeURIComponent(segment.slice(0, eqIdx));
        value = decodeURIComponent(segment.slice(eqIdx + 1));
      } catch {
        throw new Error("database_url_invalid: malformed percent-encoding in URL");
      }
      if (!ALLOWED_DATABASE_URL_PARAM_SET.has(key)) {
        throw new Error("database_url_invalid: unsupported URL query parameter");
      }
      if (seenKeys.has(key)) {
        throw new Error("database_url_invalid: duplicate URL query parameter");
      }
      seenKeys.add(key);
      validateDatabaseUrlParam(key, value);
      canonicalParams.set(key, value);
    }
  }
  const secrets = new Set([rawUrl]);
  if (parsed.password) secrets.add(parsed.password);
  if (password) secrets.add(password);
  return {
    host,
    port,
    database,
    user,
    password,
    isLoopback: isLoopbackHost(host),
    sslmode: canonicalParams.get("sslmode") || "",
    searchParams: canonicalParams,
    secrets: [...secrets].filter(Boolean),
  };
}

export function redactSensitiveText(text, secrets = []) {
  let output = String(text ?? "");
  for (const secret of secrets) {
    if (secret) output = output.split(secret).join("<redacted>");
  }
  output = output.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/giu, "postgresql://<redacted>");
  output = output.replace(
    /((?:PGPASSWORD|POSTGRES_PASSWORD|GOTRUE_JWT_SECRET|PGRST_JWT_SECRET|GOTRUE_DB_DATABASE_URL|PGRST_DB_URI)=)[^\s"']+/gu,
    "$1<redacted>",
  );
  return output;
}

const randomHex = (bytes = 24) => randomBytes(bytes).toString("hex");
const encodeUriComponentRfc3986 = (value) =>
  encodeURIComponent(value).replace(/[!'()*]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

export function buildPostgresUri({ user, password, host, port, database, searchParams, extraParams = {} }) {
  validateDatabaseName(database);
  const bareHost = stripIpv6Brackets(host);
  const formattedHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
  const merged = new Map();
  if (searchParams) {
    const entries = searchParams instanceof URLSearchParams || searchParams instanceof Map
      ? searchParams.entries()
      : Array.isArray(searchParams)
        ? searchParams
        : Object.entries(searchParams);
    for (const [key, value] of entries) merged.set(key, String(value));
  }
  for (const [key, value] of Object.entries(extraParams)) merged.set(key, String(value));
  const query = [...merged.entries()]
    .map(([key, value]) => `${encodeUriComponentRfc3986(key)}=${encodeUriComponentRfc3986(value)}`)
    .join("&");
  const encodedPassword = password ? `:${encodeUriComponentRfc3986(password)}` : "";
  return `postgres://${encodeUriComponentRfc3986(user)}${encodedPassword}@${formattedHost}:${port}/${encodeUriComponentRfc3986(database)}${query ? `?${query}` : ""}`;
}

export function buildPsqlArgs({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", searchParams = null, user, password, singleTransaction = false, tuplesOnly = false, quiet = true }) {
  validateDatabaseName(database);
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  const pgEnv = new Map([["PGDATABASE", database]]);
  if (sslmode) {
    validateDatabaseUrlParam("sslmode", sslmode);
    pgEnv.set("PGSSLMODE", sslmode);
  }
  if (searchParams) {
    const entries = searchParams instanceof URLSearchParams || searchParams instanceof Map
      ? searchParams.entries()
      : Array.isArray(searchParams)
        ? searchParams
        : Object.entries(searchParams);
    for (const [key, value] of entries) {
      const strValue = value === null || value === undefined ? "" : String(value);
      validateDatabaseUrlParam(key, strValue);
      pgEnv.set(DATABASE_URL_PARAM_TO_PG_ENV[key], strValue);
    }
  }
  for (const [envVar, value] of pgEnv) args.push("-e", `${envVar}=${value}`);
  args.push(container, "psql", "-X");
  if (quiet) args.push("-q");
  args.push("-v", "ON_ERROR_STOP=1");
  if (tuplesOnly) args.push("-t", "-A");
  if (singleTransaction) args.push("-1");
  args.push("-h", stripIpv6Brackets(host), "-p", String(port), "-U", user);
  return args;
}

function signHs256Jwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")}`;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}

class SuppliedFixedDiagnosticError extends Error {
  constructor(message) {
    super(message);
    this.name = "SuppliedFixedDiagnosticError";
  }
}

export function formatSuppliedSubprocessFailure(step, result, { isPsql = false } = {}) {
  const stepName = step || "subprocess execution";
  const status = result && Number.isInteger(result.status) ? result.status : null;
  const signal = result && typeof result.signal === "string" && result.signal ? result.signal : null;
  if (isPsql && status === 2 && !result?.error) {
    return `supplied database: connection failed during ${stepName} (exit ${status})`;
  }
  if (status !== null) {
    return `supplied database: subprocess failed during ${stepName} (exit ${status})`;
  }
  if (signal) {
    return `supplied database: subprocess failed during ${stepName} (signal ${signal})`;
  }
  return `supplied database: subprocess failed during ${stepName} (exit unknown)`;
}

async function pullImageForSuppliedMode(pullFn, pin, step, io = imageIo) {
  let lastPullStatus = null;
  let lastPullSignal = null;
  const trackingIo = {
    ...io,
    async exec(args, timeout) {
      const isPull = Array.isArray(args) && args[0] === "pull";
      try {
        const stdout = await io.exec(args, timeout);
        if (isPull) {
          lastPullStatus = null;
          lastPullSignal = null;
        }
        return stdout;
      } catch (error) {
        if (isPull) {
          lastPullStatus = Number.isInteger(error?.code) ? error.code : null;
          lastPullSignal = typeof error?.signal === "string" && error.signal ? error.signal : null;
        }
        throw error;
      }
    },
  };
  try {
    return await pullFn(pin, trackingIo);
  } catch (error) {
    const directStatus = Number.isInteger(error?.code) ? error.code : null;
    const directSignal = typeof error?.signal === "string" && error.signal ? error.signal : null;
    const status = directStatus !== null ? directStatus : (directSignal === null ? lastPullStatus : null);
    const signal = directSignal ?? (directStatus === null ? lastPullSignal : null);
    throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure(step, { status, signal }));
  }
}

function must(command, args, options = {}, secrets = [], { suppliedMode = false, step = "", isPsql = false, runSubprocess = run } = {}) {
  const result = runSubprocess(command, args, options);
  if (suppliedMode) {
    if (result.error || result.status !== 0) {
      throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure(step, result, { isPsql }));
    }
    return result.stdout;
  }
  if (result.error) throw new Error(redactSensitiveText(result.error.message, secrets));
  if (result.status !== 0) {
    const details = redactSensitiveText(result.stderr || result.stdout, secrets);
    const safeArgs = args.map((arg) => redactSensitiveText(arg, secrets)).join(" ");
    throw new Error(`${command} ${safeArgs} exited ${result.status}${NL}${details}`);
  }
  return result.stdout;
}

function assert(condition, message, secrets = []) {
  if (!condition) throw new Error(redactSensitiveText(message, secrets));
}

async function readJsonOk(response, label) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${label} failed: HTTP ${response.status} ${text}`);
  return JSON.parse(text);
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

function publishedPort(container, internalPort, { suppliedMode = false, step = "container port lookup", runSubprocess = run } = {}) {
  const out = must("docker", ["port", container, `${internalPort}/tcp`], {}, [], { suppliedMode, step, runSubprocess }).trim();
  const match = /:(\d+)$/u.exec(out.split(NL)[0] ?? "");
  if (!match) {
    if (suppliedMode) throw new SuppliedFixedDiagnosticError(`supplied database: invalid port output during ${step}`);
    throw new Error(`cannot parse published port for ${container}:${internalPort}: ${out}`);
  }
  return Number(match[1]);
}

function reserveLoopbackPort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("failed to reserve loopback port")));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

export function assertNoVolumeMounts(container, label, { suppliedMode = false, step = "container volume inspection", runSubprocess = run } = {}) {
  const raw = must("docker", ["inspect", "-f", "{{json .Mounts}}", container], {}, [], { suppliedMode, step, runSubprocess }).trim() || "[]";
  let mounts;
  try {
    mounts = JSON.parse(raw);
  } catch (error) {
    if (suppliedMode) throw new SuppliedFixedDiagnosticError(`supplied database: invalid inspection output during ${step}`);
    throw error;
  }
  if (!Array.isArray(mounts)) {
    if (suppliedMode) throw new SuppliedFixedDiagnosticError(`supplied database: invalid inspection output during ${step}`);
    throw new TypeError(`expected JSON array of Docker mounts on ${label} container ${container}, found: ${raw}`);
  }
  const volumes = mounts.filter((mount) => mount?.Type === "volume");
  if (volumes.length !== 0) {
    if (suppliedMode) throw new SuppliedFixedDiagnosticError(`supplied database: unexpected Docker volume mount during ${step}`);
    throw new Error(`expected zero Docker volumes on ${label} container ${container}, found: ${JSON.stringify(volumes)}`);
  }
}

export function createResourceTracker({ suppliedMode = false, runSubprocess = run } = {}) {
  const containers = new Set();
  const networks = new Set();
  let cleanedUp = false;
  return {
    trackContainer: (name) => containers.add(name),
    trackNetwork: (name) => networks.add(name),
    cleanup() {
      if (cleanedUp) return [];
      cleanedUp = true;
      const errors = [];
      for (const container of [...containers].reverse()) {
        const res = runSubprocess("docker", ["rm", "-f", "-v", container]);
        if (res.error || (res.status !== 0 && !/No such container/iu.test(res.stderr ?? ""))) {
          errors.push(
            suppliedMode
              ? formatSuppliedSubprocessFailure("container cleanup", res)
              : `container ${container}: ${res.stderr || res.error?.message || "unknown error"}`,
          );
        }
      }
      for (const network of [...networks].reverse()) {
        const res = runSubprocess("docker", ["network", "rm", network]);
        if (res.error || (res.status !== 0 && !/not found|No such network/iu.test(res.stderr ?? ""))) {
          errors.push(
            suppliedMode
              ? formatSuppliedSubprocessFailure("network cleanup", res)
              : `network ${network}: ${res.stderr || res.error?.message || "unknown error"}`,
          );
        }
      }
      return errors;
    },
  };
}

function createDockerPsqlClient({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", searchParams = null, secrets = [], suppliedMode = false, runSubprocess = run }) {
  const base = { container, host, port, database, sslmode, searchParams };
  return {
    exec({ user, password, input, singleTransaction = false, tuplesOnly = false, step = "psql query" }) {
      const args = buildPsqlArgs({ ...base, user, password, singleTransaction, tuplesOnly, quiet: true });
      return must("docker", args, { input }, secrets, { suppliedMode, step, isPsql: true, runSubprocess });
    },
    execExpectFail({ user, password, input, step = "expected-failure psql check" }) {
      const args = buildPsqlArgs({ ...base, user, password, quiet: false });
      const result = runSubprocess("docker", args, { input });
      if (suppliedMode) {
        if (result.error) throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure(step, result, { isPsql: true }));
        if (result.status === 0) throw new SuppliedFixedDiagnosticError(`supplied database: expected psql statement to fail during ${step} (exit 0)`);
        if (result.status !== 3) throw new SuppliedFixedDiagnosticError(formatSuppliedSubprocessFailure(step, result, { isPsql: true }));
        return { output: `${result.stderr ?? ""}${NL}${result.stdout ?? ""}`, status: result.status };
      }
      if (result.error) throw new Error(redactSensitiveText(result.error.message, secrets));
      if (result.status === 0) throw new Error("expected psql statement to fail, but it succeeded");
      return { output: redactSensitiveText(`${result.stderr}${NL}${result.stdout}`, secrets), status: result.status };
    },
  };
}

async function startPostgresContainer(ctx, { name, alias, network, bootstrapPassword, publishLoopback = false }) {
  ctx.tracker.trackContainer(name);
  const runArgs = [
    "run", "-d", "--name", name, "--pull=never", ...ctx.labels,
    "--tmpfs", "/var/lib/postgresql/data", "--network", network, "--network-alias", alias,
    ...(publishLoopback ? ["-p", "127.0.0.1:0:5432"] : []),
    "-e", "POSTGRES_USER=ci_bootstrap", "-e", `POSTGRES_PASSWORD=${bootstrapPassword}`, "-e", "POSTGRES_DB=postgres",
    ctx.postgresImage,
  ];
  must("docker", runArgs);
  assertNoVolumeMounts(name, `postgres (${alias})`);

  let ready = false;
  for (let attempt = 0; attempt < 120 && !ready; attempt++) {
    ready = run("docker", ["exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", "postgres"]).status === 0;
    if (!ready) {
      if (must("docker", ["inspect", "-f", "{{.State.Running}}", name]).trim() !== "true") break;
      await new Promise((done) => setTimeout(done, 500));
    }
  }
  if (!ready) throw new Error(`stock PostgreSQL (${alias}) did not become ready:${NL}${run("docker", ["logs", "--tail", "40", name]).stderr}`);
}

function runAuthMigrate(ctx, { containerName, networkArgs, authDbUrl, jwtSecret, secrets = [] }) {
  ctx.tracker.trackContainer(containerName);
  must("docker", [
    "run", "--rm", "--name", containerName, "--pull=never", ...ctx.labels, ...networkArgs,
    "-e", "GOTRUE_DB_DRIVER=postgres", "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
    "-e", "GOTRUE_API_HOST=0.0.0.0", "-e", "GOTRUE_API_PORT=9999",
    "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999", "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
    "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`, ctx.authImage, "auth", "migrate",
  ], {}, secrets, { suppliedMode: Boolean(ctx.suppliedMode), step: "auth migrate", runSubprocess: ctx.runSubprocess });
}

function replayMigrations(db, migrations, { user = "postgres", password }) {
  for (const migration of migrations) {
    db.exec({ user, password, singleTransaction: true, input: `SELECT public.similarity('a', 'a');${NL}${migration.sql}${NL}`, step: "managed migration replay" });
  }
}

function seedWitnessRows(db, { user, password, wrap = (sql) => sql, singleTransaction = false, secrets = [] }) {
  const seedSql = `INSERT INTO public.notification_recipients (email, name, notification_type, active)
VALUES ('ops1@example.test', 'Ops One', 'daily_report', true), ('ops2@example.test', 'Ops Two', 'daily_report', true) RETURNING id;
INSERT INTO public.clients (email, first_name)
VALUES ('svc-witness-1@example.test', 'Svc One'), ('svc-witness-2@example.test', 'Svc Two');`;
  const ids = db.exec({ user, password, singleTransaction, tuplesOnly: true, input: `${wrap(seedSql)}${NL}`, step: "witness row seeding" }).trim().split(NL).filter(Boolean);
  assert(ids.length === 2, `expected 2 inserted notification_recipients rows, got ${ids.length}`, secrets);
  return ids[0];
}

function applyBootstrapRoles(db, blocks, { adminUser = "postgres", adminPassword, authenticatorPassword, authAdminPassword, verifyIdempotency = false }) {
  const guideRoles = extractBootstrapRoles(blocks["bootstrap-roles"]);
  assert(
    guideRoles.length === BOOTSTRAP_MANAGED_ROLES.length && guideRoles.every((role, i) => role === BOOTSTRAP_MANAGED_ROLES[i]),
    `bootstrap-roles role list (${guideRoles.join(", ")}) does not match BOOTSTRAP_MANAGED_ROLES (${BOOTSTRAP_MANAGED_ROLES.join(", ")})`,
  );
  db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"], step: "bootstrap-roles apply" });
  if (verifyIdempotency) db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"], step: "bootstrap-roles idempotency check" });
  db.exec({ user: adminUser, password: adminPassword, input: `ALTER ROLE authenticator PASSWORD '${authenticatorPassword}';${NL}ALTER ROLE supabase_auth_admin PASSWORD '${authAdminPassword}';${NL}`, step: "managed role password setup" });
}

export function assertSuppliedAdminRole(rawOutput) {
  const fields = String(rawOutput ?? "").trim().split("|");
  if (fields.length !== 6) {
    throw new SuppliedFixedDiagnosticError("admin_role_invalid: unexpected administrator role attribute query result");
  }
  const [currentUser, rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb] = fields;
  if (rolsuper !== "f" || rolreplication !== "f" || rolbypassrls !== "f") {
    throw new SuppliedFixedDiagnosticError("admin_role_invalid: connecting role must have rolsuper=false, rolreplication=false, and rolbypassrls=false");
  }
  if (rolcreaterole !== "t" || rolcreatedb !== "t") {
    throw new SuppliedFixedDiagnosticError("admin_role_invalid: connecting role must have rolcreaterole=true and rolcreatedb=true");
  }
  if (currentUser !== "postgres") {
    throw new SuppliedFixedDiagnosticError("admin_role_invalid: connecting role must be postgres");
  }
}

export function assertAuthGrantResponse(grant, expectedUserId, grantLabel, secrets = []) {
  assert(grant?.user?.id === expectedUserId, `${grantLabel} user mismatch`, secrets);
  assert(
    typeof grant?.access_token === "string" && typeof grant?.refresh_token === "string",
    `${grantLabel} missing tokens`,
    secrets,
  );
}

function evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId }) {
  return JSON.parse(db.exec({
    user: adminUser, password: adminPassword, tuplesOnly: true, step: "admin email policy evaluation",
    input: `BEGIN; SELECT public.communication_evaluate_email_policy('ops1@example.test', 'admin_notification', 'managed_services_witness', 'internal_admin', 'notification_recipients', '${recipientId}'::uuid)::text; ROLLBACK;${NL}`,
  }).trim());
}

function assertSuppliedRefusal(rawUrl, secret, expectedFragments, label) {
  const result = run(process.execPath, [fileURLToPath(import.meta.url), "--database-url", rawUrl]);
  const output = `${result.stdout}${NL}${result.stderr}`;
  assert(result.status !== 0, `[${label}] expected --database-url refusal to exit non-zero`);
  for (const fragment of expectedFragments) {
    assert(output.includes(fragment), `[${label}] expected "${fragment}" in refusal output, got: ${redactSensitiveText(output, [rawUrl, secret])}`);
  }
  assert(!output.includes(secret) && !output.includes(rawUrl), `[${label}] --database-url refusal leaked the database URL or password`);
}

function verifyPostgresAdminFlags(db, bootstrapPassword, label) {
  const flags = db.exec({
    user: "ci_bootstrap",
    password: bootstrapPassword,
    tuplesOnly: true,
    input: `SELECT rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = 'postgres';${NL}`,
  }).trim();
  assert(flags === "f|f|f|t|t|t", `[${label}] unexpected postgres role flags: ${flags}`);
}

async function runBypassAndServiceWitnesses(ctx, {
  label, db, adminUser = "postgres", adminPassword, bootstrapPassword = null,
  authContainerName, pgrstContainerName, authDbUrl, pgrstDbUri, jwtSecret, userPassword,
  networkArgs, useHostNetworking = false, secrets = [],
}) {
  const { blocks, authImage, authPin, postgrestImage, postgrestPin, labels, tracker, elapsed, providerProfile, suppliedMode = false, runSubprocess = run } = ctx;
  const isRds = providerProfile === "rds";

  if (isRds) {
    const runtimeMembership = db.exec({
      user: adminUser, password: adminPassword, tuplesOnly: true,
      step: "RDS runtime role membership check", input: RDS_RUNTIME_ROLE_CHECK_SQL,
    }).trim();
    if (runtimeMembership !== "f") {
      throw new SuppliedFixedDiagnosticError("rds_runtime_role_unsafe: revoke direct or indirect rds_superuser membership from authenticator, anon, authenticated, service_role, and supabase_auth_admin");
    }
  }

  // Witness 1: empty bypass_role table — fix mode changes no catalogue row; check mode raises bypass_roles_empty.
  const emptyWitness = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    step: "empty bypass_role witness",
    input: `BEGIN;
DELETE FROM openlup_admin.bypass_role;
CREATE TEMP TABLE _policy_before ON COMMIT DROP AS
  SELECT polrelid, polname, polpermissive, polcmd, polroles,
         pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS with_check
  FROM pg_policy ORDER BY polrelid, polname;
SELECT openlup_admin.apply_bypass_policies(true);
CREATE TEMP TABLE _policy_after ON COMMIT DROP AS
  SELECT polrelid, polname, polpermissive, polcmd, polroles,
         pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS with_check
  FROM pg_policy ORDER BY polrelid, polname;
SELECT (SELECT count(*) FROM ((SELECT * FROM _policy_before EXCEPT SELECT * FROM _policy_after) UNION ALL (SELECT * FROM _policy_after EXCEPT SELECT * FROM _policy_before)) diff);
DO $$ DECLARE v_err text := ''; BEGIN
  BEGIN PERFORM openlup_admin.apply_bypass_policies(false); RAISE EXCEPTION 'expected bypass_roles_empty';
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
  IF v_err <> 'bypass_roles_empty' THEN RAISE EXCEPTION 'unexpected error on empty bypass_role: %', v_err; END IF;
END $$;
ROLLBACK;
`,
  }).trim().split(NL).filter(Boolean);
  assert(emptyWitness[0] === "0", `[${label}] empty bypass_role fix mode changed catalogue rows: ${emptyWitness.join(",")}`, secrets);
  console.log(`[${label}] Empty bypass_role witness passed (${elapsed()})`);

  // Witness 2: notification_recipients (FORCE RLS) and clients (service_role SELECT) before vs after fix mode.
  const recipientId = bootstrapPassword
    ? seedWitnessRows(db, { user: "ci_bootstrap", password: bootstrapPassword, secrets })
    : seedWitnessRows(db, {
        user: adminUser,
        password: adminPassword,
        singleTransaction: true,
        wrap: (sql) => [
          "ALTER TABLE public.notification_recipients NO FORCE ROW LEVEL SECURITY;",
          sql,
          "ALTER TABLE public.notification_recipients FORCE ROW LEVEL SECURITY;",
        ].join(NL),
        secrets,
      });

  const queryCounts = (user, password, asServiceRole = false) => db.exec({
    user,
    password,
    tuplesOnly: true,
    singleTransaction: asServiceRole,
    step: "bypass policy row count check",
    input: asServiceRole
      ? `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`
      : `SELECT count(*) FROM public.notification_recipients;${NL}`,
  }).trim();

  if (bootstrapPassword) {
    assert(queryCounts("ci_bootstrap", bootstrapPassword) === "2", `[${label}] expected superuser notification_recipients count 2`, secrets);
    const superClients = db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, step: "bypass policy row count check", input: `SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}` }).trim();
    assert(superClients === "2", `[${label}] expected superuser clients count 2, got ${superClients}`, secrets);
  }

  const preFixAdminCount = queryCounts(adminUser, adminPassword);
  if (preFixAdminCount === "2" && (isRds || (suppliedMode && providerProfile === "stock"))) {
    const adminRls = db.exec({
      user: adminUser, password: adminPassword, tuplesOnly: true,
      step: "RDS administrator row security check", input: RDS_ADMIN_RLS_CHECK_SQL,
    }).trim();
    if (adminRls === "f|t|f" && !isRds) {
      throw new SuppliedFixedDiagnosticError("rds_profile_required: postgres is exempt from row security through rds_superuser; run with --provider-profile rds against a fresh disposable instance");
    }
    if (isRds && adminRls !== "f|t|f") {
      throw new SuppliedFixedDiagnosticError("rds_admin_rls_mismatch: expected postgres in rds_superuser, without BYPASSRLS, and exempt from row security; connect as the RDS master user");
    }
  }
  if (isRds) {
    assert(preFixAdminCount === "2", `[${label}] expected pre-fix RDS administrator notification_recipients count 2`, secrets);
  } else {
    assert(preFixAdminCount !== "2", `[${label}] expected pre-fix owner notification_recipients count to differ from 2`, secrets);
  }
  assert(queryCounts(adminUser, adminPassword, true) !== "2", `[${label}] expected pre-fix service_role clients count to differ from 2`, secrets);
  // The SECURITY DEFINER evaluator runs as the administrator and can already see the active recipient on RDS.
  const preFixEval = evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId });
  assert(preFixEval.allowed === isRds && preFixEval.reason === (isRds ? "allowed" : "admin_recipient_inactive"), `[${label}] unexpected pre-fix eval: ${JSON.stringify(preFixEval)}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, step: "bypass policy fix apply", input: `SELECT openlup_admin.apply_bypass_policies(true);${NL}` });
  assert(queryCounts(adminUser, adminPassword) === "2", `[${label}] expected post-fix owner notification_recipients count 2`, secrets);
  assert(queryCounts(adminUser, adminPassword, true) === "2", `[${label}] expected post-fix service_role clients count 2`, secrets);
  const postFixEval = evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId });
  assert(postFixEval.allowed === true && postFixEval.reason === "allowed", `[${label}] unexpected post-fix eval: ${JSON.stringify(postFixEval)}`, secrets);
  db.exec({ user: adminUser, password: adminPassword, step: "bypass policy verification", input: `SELECT openlup_admin.apply_bypass_policies(false);${NL}` });

  // Guarded in-migration call creates missing bypass policies on a planted RLS table.
  const postInstallGuarded = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    step: "guarded-fix-call post-install witness",
    input: `BEGIN;
CREATE TABLE public.witness_guarded_rls (id integer PRIMARY KEY);
ALTER TABLE public.witness_guarded_rls ENABLE ROW LEVEL SECURITY;
${blocks[GUARDED_FIX_CALL_BLOCK]}
SELECT string_agg(polname, ',' ORDER BY polname) FROM pg_policy WHERE polrelid = 'public.witness_guarded_rls'::regclass;
ROLLBACK;
`,
  }).trim();
  assert(postInstallGuarded === "openlup_bypass_postgres,openlup_bypass_service_role", `[${label}] unexpected guarded-fix-call result: ${postInstallGuarded}`, secrets);

  // Planted defects: gap, malformed policy (check + fix mode), restrictive policy, two-hop inheriting role.
  const assertRefusalWitness = ({ step, input, matches, suppliedMismatch, replayMismatch }) => {
    const { output, status } = db.execExpectFail({ user: adminUser, password: adminPassword, step, input });
    if (!matches(output)) {
      if (suppliedMode) {
        throw new SuppliedFixedDiagnosticError(`supplied database: ${suppliedMismatch} (exit ${status})`);
      }
      throw new Error(redactSensitiveText(`[${label}] ${replayMismatch}: ${output}`, secrets));
    }
  };

  assertRefusalWitness({
    step: "planted gap witness",
    input: `BEGIN; DROP POLICY openlup_bypass_service_role ON public.notification_recipients; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;${NL}`,
    matches: (output) =>
      output.includes("missing bypass policy")
      && output.includes("openlup_bypass_service_role")
      && output.includes("public.notification_recipients"),
    suppliedMismatch: "planted gap witness did not report missing bypass policy",
    replayMismatch: "planted gap error did not name missing policy/table",
  });

  for (const fix of [false, true]) {
    assertRefusalWitness({
      step: `planted malformed policy witness (fix=${fix})`,
      input: `BEGIN;
DROP POLICY openlup_bypass_service_role ON public.notification_recipients;
CREATE POLICY openlup_bypass_service_role ON public.notification_recipients AS PERMISSIVE FOR ALL TO service_role USING (false) WITH CHECK (true);
SELECT openlup_admin.apply_bypass_policies(${fix});
ROLLBACK;
`,
      matches: (output) =>
        output.includes("malformed bypass policy")
        && !output.includes("missing bypass policy")
        && output.includes("openlup_bypass_service_role")
        && output.includes("public.notification_recipients")
        && output.includes("USING is false, expected true"),
      suppliedMismatch: `planted malformed policy witness (fix=${fix}) did not match expected diagnostic`,
      replayMismatch: `planted malformed (fix=${fix}) error mismatch`,
    });
  }

  assertRefusalWitness({
    step: "planted restrictive policy witness",
    input: `BEGIN;
CREATE POLICY witness_restrictive_auth ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO authenticated USING (false);
CREATE POLICY witness_restrictive_public ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO PUBLIC USING (false);
SELECT openlup_admin.apply_bypass_policies(false);
ROLLBACK;
`,
    matches: (output) =>
      output.includes("witness_restrictive_auth") && output.includes("witness_restrictive_public"),
    suppliedMismatch: "planted restrictive policy witness did not match expected diagnostic",
    replayMismatch: "restrictive policy error mismatch",
  });

  assertRefusalWitness({
    step: "planted two-hop role witness",
    input: `BEGIN;
CREATE ROLE witness_hop_one NOLOGIN INHERIT;
CREATE ROLE witness_hop_two NOLOGIN INHERIT;
GRANT service_role TO witness_hop_one WITH INHERIT TRUE;
GRANT witness_hop_one TO witness_hop_two WITH INHERIT TRUE;
SELECT openlup_admin.apply_bypass_policies(false);
ROLLBACK;
`,
    matches: (output) =>
      output.includes("witness_hop_one") && output.includes("witness_hop_two"),
    suppliedMismatch: "planted two-hop role witness did not match expected diagnostic",
    replayMismatch: "two-hop inheriting role error mismatch",
  });
  console.log(`[${label}] Bypass-policy witnesses, guarded call, and planted-defect refusals passed (${elapsed()})`);

  // Witness 3: Start Auth and PostgREST with the lane-only HS256 secret.
  const authInternalPort = useHostNetworking ? await reserveLoopbackPort() : 9999;
  const pgrstInternalPort = useHostNetworking ? await reserveLoopbackPort() : 3000;

  tracker.trackContainer(authContainerName);
  must("docker", [
    "run", "-d", "--name", authContainerName, "--pull=never", ...labels, ...networkArgs,
    ...(useHostNetworking ? [] : ["-p", `127.0.0.1:0:${authInternalPort}`]),
    "-e", "GOTRUE_DB_DRIVER=postgres", "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
    "-e", useHostNetworking ? "GOTRUE_API_HOST=127.0.0.1" : "GOTRUE_API_HOST=0.0.0.0",
    "-e", `GOTRUE_API_PORT=${authInternalPort}`, "-e", `API_EXTERNAL_URL=http://127.0.0.1:${authInternalPort}`,
    "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000", "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
    "-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated", "-e", "GOTRUE_DISABLE_SIGNUP=false", authImage,
  ], {}, secrets, { suppliedMode, step: "auth container start", runSubprocess });
  assertNoVolumeMounts(authContainerName, `${label} auth`, { suppliedMode, step: "auth container inspection", runSubprocess });

  tracker.trackContainer(pgrstContainerName);
  must("docker", [
    "run", "-d", "--name", pgrstContainerName, "--pull=never", ...labels, ...networkArgs,
    ...(useHostNetworking ? [] : ["-p", `127.0.0.1:0:${pgrstInternalPort}`]),
    "-e", `PGRST_DB_URI=${pgrstDbUri}`, "-e", "PGRST_DB_SCHEMAS=public", "-e", "PGRST_DB_ANON_ROLE=anon",
    "-e", `PGRST_JWT_SECRET=${jwtSecret}`, "-e", "PGRST_DB_CHANNEL=pgrst",
    ...(useHostNetworking ? ["-e", "PGRST_SERVER_HOST=127.0.0.1", "-e", `PGRST_SERVER_PORT=${pgrstInternalPort}`] : []),
    postgrestImage,
  ], {}, secrets, { suppliedMode, step: "postgrest container start", runSubprocess });
  assertNoVolumeMounts(pgrstContainerName, `${label} postgrest`, { suppliedMode, step: "postgrest container inspection", runSubprocess });

  const authBaseUrl = `http://127.0.0.1:${useHostNetworking ? authInternalPort : publishedPort(authContainerName, authInternalPort, { suppliedMode, step: "auth port lookup", runSubprocess })}`;
  const restBaseUrl = `http://127.0.0.1:${useHostNetworking ? pgrstInternalPort : publishedPort(pgrstContainerName, pgrstInternalPort, { suppliedMode, step: "postgrest port lookup", runSubprocess })}`;
  const health = await (await waitForHttp(`${authBaseUrl}/health`)).json();
  assert(health.version === authPin.tag, `[${label}] Auth health version ${health.version} != ${authPin.tag}`, secrets);
  await waitForHttp(`${restBaseUrl}/`);

  const nowSec = Math.floor(Date.now() / 1000);
  const serviceJwt = signHs256Jwt({ role: "service_role", aud: "authenticated", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const anonJwt = signHs256Jwt({ role: "anon", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const postJson = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

  const ownerUser = await readJsonOk(await postJson(`${authBaseUrl}/admin/users`, { email: "witness-owner@example.test", password: userPassword, email_confirm: true }, { Authorization: `Bearer ${serviceJwt}` }), `[${label}] create owner`);
  const otherUser = await readJsonOk(await postJson(`${authBaseUrl}/admin/users`, { email: "witness-other@example.test", password: userPassword, email_confirm: true }, { Authorization: `Bearer ${serviceJwt}` }), `[${label}] create other`);
  assert(typeof ownerUser.id === "string" && typeof otherUser.id === "string", `[${label}] Auth user creation missing IDs`, secrets);

  const passwordGrant = await readJsonOk(await postJson(`${authBaseUrl}/token?grant_type=password`, { email: "witness-owner@example.test", password: userPassword }), `[${label}] password grant`);
  assertAuthGrantResponse(passwordGrant, ownerUser.id, `[${label}] password grant`, secrets);
  const refreshGrant = await readJsonOk(await postJson(`${authBaseUrl}/token?grant_type=refresh_token`, { refresh_token: passwordGrant.refresh_token }), `[${label}] refresh grant`);
  assertAuthGrantResponse(refreshGrant, ownerUser.id, `[${label}] refresh grant`, secrets);

  db.exec({
    user: adminUser, password: adminPassword, step: "service witness fixture seeding",
    input: `INSERT INTO public.settings (key, value) VALUES ('tester_cap', '${JSON.stringify({ limit: 100 })}'::jsonb), ('internal_witness_only', '${JSON.stringify({ secret: true })}'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO public.clients (email, auth_user_id, first_name) VALUES ('witness-owner@example.test', '${ownerUser.id}'::uuid, 'Owner'), ('witness-other@example.test', '${otherUser.id}'::uuid, 'Other');${NL}`,
  });

  const anonSettings = await readJsonOk(await fetch(`${restBaseUrl}/settings?select=key,value`, { headers: { Authorization: `Bearer ${anonJwt}` } }), `[${label}] anon settings read`);
  assert(anonSettings.some((row) => row.key === "tester_cap") && !anonSettings.some((row) => row.key === "internal_witness_only"), `[${label}] anon settings read violated RLS: ${JSON.stringify(anonSettings)}`, secrets);

  const anonClientsRes = await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, { headers: { Authorization: `Bearer ${anonJwt}` } });
  assert(anonClientsRes.status === 401 || anonClientsRes.status === 403, `[${label}] expected anon clients 401/403, got ${anonClientsRes.status}`, secrets);

  const ownerClients = await readJsonOk(await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, { headers: { Authorization: `Bearer ${refreshGrant.access_token}` } }), `[${label}] authenticated clients read`);
  assert(ownerClients.length === 1 && ownerClients[0].auth_user_id === ownerUser.id, `[${label}] unexpected owner clients: ${JSON.stringify(ownerClients)}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, step: "schema reload witness table setup", input: `CREATE TABLE public.managed_services_reload_witness (id integer PRIMARY KEY, label text NOT NULL); GRANT SELECT ON TABLE public.managed_services_reload_witness TO anon; INSERT INTO public.managed_services_reload_witness (id, label) VALUES (1, 'visible-after-reload');${NL}` });
  const beforeReload = await fetch(`${restBaseUrl}/managed_services_reload_witness?select=id,label`, { headers: { Authorization: `Bearer ${anonJwt}` } });
  assert(beforeReload.status === 404, `[${label}] expected 404 before schema reload, got ${beforeReload.status}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, step: "schema reload notification", input: `NOTIFY pgrst, 'reload schema';${NL}` });
  const afterReloadRows = await (await waitForHttp(`${restBaseUrl}/managed_services_reload_witness?select=id,label`, { timeoutMs: 15_000, headers: { Authorization: `Bearer ${anonJwt}` } })).json();
  assert(afterReloadRows.length === 1 && afterReloadRows[0].label === "visible-after-reload", `[${label}] unexpected reload rows: ${JSON.stringify(afterReloadRows)}`, secrets);
  console.log(`[${label}] Auth (${authPin.tag}) and PostgREST (${postgrestPin.tag}) witnesses passed (${elapsed()})`);
}

async function replayChainAndVerify(ctx, {
  label, db, adminUser = "postgres", adminPassword, bootstrapPassword = null,
  authMigrateContainer, authContainer, pgrstContainer, authDbUrl, pgrstDbUri,
  authenticatorPassword, authAdminPassword, jwtSecret, userPassword,
  networkArgs, useHostNetworking = false, secrets = [],
}) {
  const { blocks, migrations, adaptation, elapsed } = ctx;
  if (adaptation) {
    console.log(
      `[${label}] Cloud SQL replay adaptation: path=${adaptation.path} ordinal=${adaptation.ordinal} source_sha256=${adaptation.sourceSha256} derived_sha256=${adaptation.derivedSha256}`,
    );
  }
  applyBootstrapRoles(db, blocks, { adminUser, adminPassword, authenticatorPassword, authAdminPassword, verifyIdempotency: true });
  console.log(`[${label}] bootstrap-roles applied idempotently as non-superuser (${elapsed()})`);

  runAuthMigrate(ctx, { containerName: authMigrateContainer, networkArgs, authDbUrl, jwtSecret, secrets });
  console.log(`[${label}] Auth migrate completed (${elapsed()})`);
  const replayLedger = parseAuthLedger(db.exec({ user: "supabase_auth_admin", password: authAdminPassword, tuplesOnly: true, input: AUTH_LEDGER_SQL, step: "auth ledger inventory read" }));
  assertAuthReplayInventory(ctx.authPin, replayLedger.versions);
  console.log(`[${label}] Auth ledger equals the ${ctx.authPin.tag} migrationVersions inventory (${replayLedger.versions.length} migrations) (${elapsed()})`);

  db.exec({ user: "supabase_auth_admin", password: authAdminPassword, input: blocks["auth-host-grants"], step: "auth-host-grants apply" });
  console.log(`[${label}] auth-host-grants applied (${elapsed()})`);

  replayMigrations(db, migrations, { user: adminUser, password: adminPassword });
  console.log(`[${label}] Replayed ${migrations.length} managed migrations without superuser (${elapsed()})`);

  const preInstallGuarded = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    step: "guarded-fix-call pre-install check",
    input: `${blocks[GUARDED_FIX_CALL_BLOCK]}SELECT pg_catalog.to_regnamespace('openlup_admin') IS NULL;${NL}`,
  }).trim();
  assert(preInstallGuarded === "t", `[${label}] expected guarded-fix-call pre-install no-op, got ${preInstallGuarded}`, secrets);
  console.log(`[${label}] Guarded in-migration call pre-install no-op verified (${elapsed()})`);

  db.exec({ user: adminUser, password: adminPassword, input: blocks["bypass-policies"], step: "bypass-policies apply" });

  await runBypassAndServiceWitnesses(ctx, {
    label, db, adminUser, adminPassword, bootstrapPassword,
    authContainerName: authContainer, pgrstContainerName: pgrstContainer,
    authDbUrl, pgrstDbUri, jwtSecret, userPassword, networkArgs, useHostNetworking, secrets,
  });
}

async function runReplayLeg(ctx) {
  const { runToken, blocks, tracker, elapsed } = ctx;
  const network = `openlup-managed-services-replay-${runToken}`;
  const pgContainer = `openlup-managed-services-pg-${runToken}`;
  const [bootstrapPassword, adminPassword, authenticatorPassword, authAdminPassword, jwtSecret] = [randomHex(), randomHex(), randomHex(), randomHex(), randomHex(32)];
  const userPassword = `Witness-${randomHex(12)}!1`;

  must("docker", ["network", "create", network]);
  tracker.trackNetwork(network);

  await startPostgresContainer(ctx, { name: pgContainer, alias: "db", network, bootstrapPassword, publishLoopback: true });
  console.log(`[replay] Stock PostgreSQL 17 ready (${elapsed()})`);

  const db = createDockerPsqlClient({ container: pgContainer });

  // 1a. Witness early refusal when postgres is the bootstrap superuser (oid 10).
  const { output: bootstrapOidRefusal } = db.execExpectFail({
    user: "ci_bootstrap",
    password: bootstrapPassword,
    input: `BEGIN; CREATE ROLE r1_other_super SUPERUSER; SET LOCAL SESSION AUTHORIZATION r1_other_super; ALTER ROLE ci_bootstrap RENAME TO postgres;${NL}${blocks["host-provided"]}ROLLBACK;${NL}`,
  });
  assert(
    bootstrapOidRefusal.includes("host_provided_requires_distinct_bootstrap_superuser") && bootstrapOidRefusal.includes("oid 10"),
    `[replay] host-provided did not refuse early on bootstrap oid 10: ${bootstrapOidRefusal}`,
  );

  // 1. host-provided as bootstrap superuser, then set ephemeral password on postgres.
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: blocks["host-provided"] });
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `ALTER ROLE postgres PASSWORD '${adminPassword}';${NL}` });

  // 1b. Witness early refusal when host-provided is run as current_user = 'postgres'.
  const { output: postgresUserRefusal } = db.execExpectFail({ user: "postgres", password: adminPassword, input: blocks["host-provided"] });
  assert(
    postgresUserRefusal.includes("host_provided_requires_distinct_bootstrap_superuser") && postgresUserRefusal.includes("not postgres"),
    `[replay] host-provided did not refuse early when run as postgres: ${postgresUserRefusal}`,
  );

  // 2. Assert postgres has no SUPERUSER, REPLICATION or BYPASSRLS.
  verifyPostgresAdminFlags(db, bootstrapPassword, "replay");
  console.log(`[replay] host-provided applied; bootstrap refusals and postgres flags f|f|f|t|t|t verified (${elapsed()})`);

  // J1/SM1/SM2/SM3/SM5 witnesses (before bootstrap-roles exists in cluster): supplied mode refuses
  // non-empty databases, existing managed cluster roles (including openlup_channel_purchase_writer),
  // and unexpected administrator attributes before resolving/pulling Auth or PostgREST or changing state.
  const pgLoopbackPort = publishedPort(pgContainer, 5432);
  const suppliedUrlFor = (database, user = "postgres", password = adminPassword) =>
    `postgresql://${encodeUriComponentRfc3986(user)}:${encodeUriComponentRfc3986(password)}@127.0.0.1:${pgLoopbackPort}/${encodeUriComponentRfc3986(database)}?sslmode=disable`;
  const withRefusalDb = (name, fn, dropAfter = false) => {
    db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE DATABASE ${quoteIdent(name)} OWNER postgres;${NL}` });
    try {
      fn(createDockerPsqlClient({ container: pgContainer, database: name }));
    } finally {
      if (dropAfter) db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS ${quoteIdent(name)};${NL}` });
    }
  };
  const assertNoServiceImagesOnRefusal = async (url, expectedFragments, label) => {
    const resolved = [];
    let err = null;
    try {
      await main(["--database-url", url], {
        readCiImage: (name) => {
          resolved.push(name);
          assert(name === "install-proof-postgres", `[${label}] resolved ${name} before refusal`);
          return readCiImage(name);
        },
      });
    } catch (caught) {
      err = caught;
    }
    assert(err instanceof Error, `[${label}] expected supplied refusal error`);
    for (const fragment of expectedFragments) {
      assert(err.message.includes(fragment), `[${label}] expected "${fragment}" in ${err.message}`);
    }
    assert(resolved.every((name) => name === "install-proof-postgres"), `[${label}] unexpected image resolutions: ${resolved.join(",")}`);
  };

  withRefusalDb("supplied_collation_only", (tempDb) => {
    tempDb.exec({ user: "postgres", password: adminPassword, input: `CREATE COLLATION public.witness_coll FROM "C";${NL}` });
    assert(tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "pg_collation", "[replay:collation-only] expected pg_collation as sole catalogue");
    assertSuppliedRefusal(suppliedUrlFor("supplied_collation_only"), adminPassword, ["database_not_empty", "pg_collation"], "replay:collation-only");
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_MANAGED_ROLES_CHECK_SQL }).trim() === "", "[replay:collation-only] supplied mode created roles after refusal");
  }, false);
  await assertNoServiceImagesOnRefusal(suppliedUrlFor("supplied_collation_only"), ["database_not_empty", "pg_collation"], "replay:sm1-emptiness");
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS supplied_collation_only;${NL}` });

  withRefusalDb("supplied_func_only", (tempDb) => {
    tempDb.exec({ user: "postgres", password: adminPassword, input: `CREATE FUNCTION public.witness_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1';${NL}` });
    assert(tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "pg_proc", "[replay:func-only] expected pg_proc as sole catalogue");
    assertSuppliedRefusal(suppliedUrlFor("supplied_func_only"), adminPassword, ["database_not_empty", "pg_proc"], "replay:func-only");
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_MANAGED_ROLES_CHECK_SQL }).trim() === "", "[replay:func-only] supplied mode created roles after refusal");
  }, true);

  withRefusalDb("supplied_wrong_pg_trgm", (tempDb) => {
    tempDb.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE SCHEMA ext_other; CREATE EXTENSION pg_trgm WITH SCHEMA ext_other;${NL}` });
    assertSuppliedRefusal(suppliedUrlFor("supplied_wrong_pg_trgm"), adminPassword, ["database_not_empty", "pg_extension", "pg_namespace"], "replay:pg_trgm");
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_MANAGED_ROLES_CHECK_SQL }).trim() === "", "[replay:pg_trgm] supplied mode created roles after refusal");
  }, true);

  // SM9 + SM5 live witness: disallowed DB names (e.g. containing '=') are refused at parse time,
  // while a valid percent-encoded name feeds PGDATABASE and reaches the emptiness check.
  assertSuppliedRefusal(
    suppliedUrlFor("supplied_eq=literal"),
    adminPassword,
    ["database_url_invalid: invalid database name"],
    "replay:sm9-invalid-db-name",
  );
  withRefusalDb("Supplied_Db-1", (tempDb) => {
    tempDb.exec({ user: "postgres", password: adminPassword, input: `CREATE COLLATION public.witness_valid_coll FROM "C";${NL}` });
    const encodedDbUrl = `postgresql://postgres:${encodeUriComponentRfc3986(adminPassword)}@127.0.0.1:${pgLoopbackPort}/%53upplied_Db%2D1?sslmode=disable`;
    assertSuppliedRefusal(encodedDbUrl, adminPassword, ["database_not_empty", "pg_collation"], "replay:sm9-valid-decoded-db-name");
  }, true);

  // SM3 + SM1 live witness: pre-existing openlup_channel_purchase_writer alone refuses before Auth/PostgREST resolution.
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE DATABASE supplied_writer_role_only OWNER postgres; CREATE ROLE openlup_channel_purchase_writer NOLOGIN;${NL}` });
  try {
    await assertNoServiceImagesOnRefusal(
      suppliedUrlFor("supplied_writer_role_only"),
      ["cluster_roles_exist", "openlup_channel_purchase_writer"],
      "replay:sm3-writer-role",
    );
  } finally {
    db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS supplied_writer_role_only; DROP ROLE IF EXISTS openlup_channel_purchase_writer;${NL}` });
  }

  // SM2 + SM1 live witnesses: administrator-attribute check refuses before pg_trgm, role creation, or Auth/PostgREST resolution.
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE DATABASE supplied_admin_check OWNER postgres;${NL}` });
  try {
    const adminCheckDb = createDockerPsqlClient({ container: pgContainer, database: "supplied_admin_check" });
    await assertNoServiceImagesOnRefusal(
      suppliedUrlFor("supplied_admin_check", "ci_bootstrap", bootstrapPassword),
      ["admin_role_invalid", "rolsuper=false"],
      "replay:sm2-superuser",
    );
    const badAttrCases = [
      { alter: "NOCREATEROLE", expected: "rolcreaterole=true", label: "replay:sm2-nocreaterole" },
      { alter: "NOCREATEDB", expected: "rolcreatedb=true", label: "replay:sm2-nocreatedb" },
      { alter: "BYPASSRLS", expected: "rolbypassrls=false", label: "replay:sm2-bypassrls" },
      { alter: "REPLICATION", expected: "rolreplication=false", label: "replay:sm2-replication" },
    ];
    for (const { alter, expected, label } of badAttrCases) {
      db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `ALTER ROLE postgres ${alter};${NL}` });
      try {
        await assertNoServiceImagesOnRefusal(suppliedUrlFor("supplied_admin_check"), ["admin_role_invalid", expected], label);
        assert(adminCheckDb.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", `[${label}] modified database before admin refusal`);
        assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_MANAGED_ROLES_CHECK_SQL }).trim() === "", `[${label}] created roles before admin refusal`);
      } finally {
        db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `ALTER ROLE postgres NOSUPERUSER INHERIT CREATEROLE CREATEDB LOGIN NOREPLICATION NOBYPASSRLS;${NL}` });
      }
    }
    verifyPostgresAdminFlags(db, bootstrapPassword, "replay:sm2-restored");
  } finally {
    db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS supplied_admin_check;${NL}` });
  }
  console.log(`[replay] --database-url J1/SM1/SM2/SM3/SM5 refusals witnessed (${elapsed()})`);

  await replayChainAndVerify(ctx, {
    label: "replay",
    db,
    adminPassword,
    bootstrapPassword,
    authMigrateContainer: `openlup-managed-services-auth-migrate-${runToken}`,
    authContainer: `openlup-managed-services-auth-${runToken}`,
    pgrstContainer: `openlup-managed-services-rest-${runToken}`,
    authDbUrl: `postgres://supabase_auth_admin:${authAdminPassword}@db:5432/postgres?search_path=auth&sslmode=disable`,
    pgrstDbUri: `postgres://authenticator:${authenticatorPassword}@db:5432/postgres?sslmode=disable`,
    authenticatorPassword,
    authAdminPassword,
    jwtSecret,
    userPassword,
    networkArgs: ["--network", network],
  });

  // SM3 drift witness: every non-system role created by bootstrap + Auth + migrations matches MANAGED_CLUSTER_ROLES.
  const createdRoles = db.exec({
    user: "ci_bootstrap",
    password: bootstrapPassword,
    tuplesOnly: true,
    input: `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname NOT LIKE 'pg_%' AND rolname NOT IN ('ci_bootstrap', 'postgres') ORDER BY rolname;${NL}`,
  }).trim().split(NL).filter(Boolean);
  const expectedRoles = [...MANAGED_CLUSTER_ROLES].sort();
  assert(
    createdRoles.length === expectedRoles.length && createdRoles.every((role, i) => role === expectedRoles[i]),
    `[replay:sm3] created cluster roles (${createdRoles.join(", ")}) != MANAGED_CLUSTER_ROLES (${expectedRoles.join(", ")})`,
  );

  // J1/SM1/SM3 witnesses: non-empty DB, foreign-table DB, and empty DB in cluster with existing managed roles.
  assertSuppliedRefusal(suppliedUrlFor("postgres"), adminPassword, ["database_not_empty"], "replay:non-empty");
  withRefusalDb("supplied_foreign_only", (tempDb) => {
    tempDb.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE EXTENSION postgres_fdw; CREATE SERVER witness_fdw_srv FOREIGN DATA WRAPPER postgres_fdw; CREATE FOREIGN TABLE public.witness_ft (id integer) SERVER witness_fdw_srv;${NL}` });
    const foreignCats = tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL });
    assert(foreignCats.includes("pg_class") && foreignCats.includes("pg_foreign_server"), "[replay:foreign] expected pg_class and pg_foreign_server in emptiness check");
    assertSuppliedRefusal(suppliedUrlFor("supplied_foreign_only"), adminPassword, ["database_not_empty", "pg_class", "pg_foreign_server"], "replay:foreign");
  });
  withRefusalDb("supplied_empty_cluster_roles", (tempDb) => {
    assert(tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", "[replay:cluster-roles] expected empty DB");
    assertSuppliedRefusal(suppliedUrlFor("supplied_empty_cluster_roles"), adminPassword, ["cluster_roles_exist", "openlup_channel_purchase_writer", "the mode needs a fresh, disposable instance"], "replay:cluster-roles");
  });
  await assertNoServiceImagesOnRefusal(suppliedUrlFor("supplied_empty_cluster_roles"), ["cluster_roles_exist", "openlup_channel_purchase_writer"], "replay:sm1-cluster-roles");
  console.log(`[replay] --database-url emptiness, foreign-table, and cluster-roles refusals witnessed (${elapsed()})`);
}

const captureError = (fn) => { try { fn(); return null; } catch (error) { return error instanceof Error ? error : new Error(String(error)); } };
const dbExec = (container, database, user, password) => { const c = createDockerPsqlClient({ container, database }); return (sql, opts = {}) => c.exec({ user, password, input: `${sql}${NL}`, ...opts }); };
const authEnvArgs = (dbUrl, jwtSecret, extra = []) => ["-e", "GOTRUE_DB_DRIVER=postgres", "-e", `GOTRUE_DB_DATABASE_URL=${dbUrl}`, "-e", "GOTRUE_API_HOST=0.0.0.0", "-e", "GOTRUE_API_PORT=9999", "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999", "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000", "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`, ...extra];
const queryDbProperties = (exec, side) => parseDatabaseObservation(exec(DB_PROPERTIES_SQL, { tuplesOnly: true }), side);
const queryExtensions = (exec) => JSON.parse(exec("SELECT coalesce(json_agg(json_build_object('extname', e.extname, 'extversion', e.extversion, 'schema', n.nspname) ORDER BY e.extname), '[]'::json)::text FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace;", { tuplesOnly: true }).trim());
const queryExpectedBypassRoleDigest = (exec, roles) => JSON.parse(exec(`SELECT json_build_object('relkind', 'r', 'populated', true, 'rowCount', count(*)::bigint::text, 'contentHash', coalesce(md5(string_agg(h, '' ORDER BY h COLLATE "C")), md5('')))::text FROM (SELECT md5(ROW(pg_catalog.quote_ident(r)::regrole)::text) AS h FROM unnest(ARRAY[${roles.map(quoteLit).join(",")}]::text[]) AS r) AS rows;`, { tuplesOnly: true }).trim());
const queryDatabaseAcl = (exec) => JSON.parse(exec("SELECT coalesce(json_agg(json_build_object('grantee', CASE WHEN a.grantee = 0::oid THEN 'PUBLIC' ELSE r.rolname END, 'privilege', a.privilege_type, 'grantable', a.is_grantable) ORDER BY 1, 2), '[]'::json)::text FROM pg_catalog.pg_database d CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee WHERE d.datname = current_database();", { tuplesOnly: true }).trim());
export function buildDatabaseAclSyncSql(targetDb, srcEntries, dstEntries) {
  const keyOf = (e) => `${e.grantee}\0${e.privilege}`, toMap = (arr) => new Map(arr.map((e) => [keyOf(e), e]));
  const srcMap = toMap(srcEntries), dstMap = toMap(dstEntries), db = quoteIdent(targetDb), stmts = [];
  const fmtG = (g) => (g === "PUBLIC" ? "PUBLIC" : quoteIdent(g));
  for (const [k, d] of dstMap) {
    const s = srcMap.get(k);
    if (!s) stmts.push(`REVOKE ${d.privilege} ON DATABASE ${db} FROM ${fmtG(d.grantee)};`);
    else if (d.grantable && !s.grantable) stmts.push(`REVOKE GRANT OPTION FOR ${d.privilege} ON DATABASE ${db} FROM ${fmtG(d.grantee)};`);
  }
  for (const [k, s] of srcMap) {
    const d = dstMap.get(k);
    if (!d || (s.grantable && !d.grantable)) stmts.push(`GRANT ${s.privilege} ON DATABASE ${db} TO ${fmtG(s.grantee)}${s.grantable ? " WITH GRANT OPTION" : ""};`);
  }
  return stmts.join(NL);
}
export function buildCreateDatabaseSql(targetDb, p, owner = "postgres") {
  const hasVal = (v) => v !== null && v !== undefined;
  const opts = [`OWNER ${quoteIdent(owner)}`, "TEMPLATE template0", `ENCODING ${quoteLit(p.encoding)}`];
  if (p.datlocprovider === "i") { opts.push("LOCALE_PROVIDER 'icu'"); if (hasVal(p.datlocale)) opts.push(`ICU_LOCALE ${quoteLit(p.datlocale)}`); if (hasVal(p.daticurules)) opts.push(`ICU_RULES ${quoteLit(p.daticurules)}`); }
  else { opts.push(`LOCALE_PROVIDER ${p.datlocprovider === "b" ? "'builtin'" : "'libc'"}`); if (hasVal(p.datlocale) && p.datlocprovider === "b") opts.push(`LOCALE ${quoteLit(p.datlocale)}`); }
  if (hasVal(p.datcollate)) opts.push(`LC_COLLATE ${quoteLit(p.datcollate)}`);
  if (hasVal(p.datctype)) opts.push(`LC_CTYPE ${quoteLit(p.datctype)}`);
  return `CREATE DATABASE ${quoteIdent(targetDb)} WITH ${opts.join(" ")};`;
}
function preflightSourceDatabase(exec, { allowedRoles, selectedSchemas, targetMajorVersion = 17 }) {
  const major = Math.floor(Number(exec("SHOW server_version_num;", { tuplesOnly: true }).trim()) / 10000);
  if (major !== targetMajorVersion) throw new Error(`restore_pg_major_mismatch: source=${major} target=${targetMajorVersion}`);
  const pgTrgmSchema = exec(PG_TRGM_SCHEMA_SQL, { tuplesOnly: true }).trim() || null;
  const effectiveSchemas = pgTrgmSchema === "extensions" ? [...new Set([...selectedSchemas, "extensions"])] : selectedSchemas;
  const roleArr = `ARRAY[${allowedRoles.map(quoteLit).join(",")}]::text[]`, schemaArr = `ARRAY[${effectiveSchemas.map(quoteLit).join(",")}]::text[]`;
  const findings = exec([
    "SELECT kind || ': ' || detail FROM (",
    `  SELECT 'unmanaged_role' AS kind, r.rolname AS detail FROM pg_catalog.pg_roles r WHERE NOT r.rolsuper AND r.rolname NOT LIKE 'pg\\_%' ESCAPE '\\' AND NOT (r.rolname = ANY(${roleArr}))`,
    `  UNION ALL SELECT DISTINCT 'unlisted_shdepend_role', r.rolname || ':' || s.classid::regclass::text || ':' || s.deptype::text FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_roles r ON r.oid = s.refobjid WHERE s.refclassid = 'pg_catalog.pg_authid'::regclass AND (s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()) OR (s.dbid = 0 AND s.classid = 'pg_catalog.pg_database'::regclass AND s.objid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))) AND r.rolname NOT LIKE 'pg\\_%' ESCAPE '\\' AND NOT (r.rolname = ANY(${roleArr}))`,
    `  UNION ALL SELECT DISTINCT 'unlisted_shdepend_role', r.rolname || ':pg_policy:r' FROM pg_catalog.pg_policy p JOIN LATERAL unnest(p.polroles) AS pr(oid) ON true JOIN pg_catalog.pg_roles r ON r.oid = pr.oid WHERE r.oid = 10 AND NOT (r.rolname = ANY(${roleArr}))`,
    "  UNION ALL SELECT 'disallowed_extension', e.extname || '@' || n.nspname || ':' || r.rolname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace JOIN pg_catalog.pg_roles r ON r.oid = e.extowner WHERE e.extname NOT IN ('plpgsql', 'pg_trgm') OR (e.extname = 'pg_trgm' AND (n.nspname NOT IN ('public', 'extensions') OR r.rolname <> 'postgres'))",
    "  UNION ALL SELECT 'event_trigger', evtname FROM pg_catalog.pg_event_trigger",
    "  UNION ALL SELECT 'restrictive_policy', n.nspname || '.' || c.relname || '.' || p.polname FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth') AND NOT p.polpermissive AND EXISTS (SELECT 1 FROM unnest(p.polroles) AS pr(oid) WHERE pr.oid = 0::oid OR pg_has_role('postgres', pr.oid, 'USAGE') OR pg_has_role('service_role', pr.oid, 'USAGE'))",
    "  UNION ALL SELECT 'unlisted_bypass_inheritor', r.rolname || '->' || b.rolname FROM pg_catalog.pg_roles r JOIN pg_catalog.pg_roles b ON b.rolname IN ('postgres', 'service_role') WHERE NOT r.rolsuper AND r.rolname NOT IN ('postgres', 'service_role') AND pg_has_role(r.oid, b.oid, 'USAGE')",
    "  UNION ALL SELECT 'delegated_database_grant', coalesce(g.rolname, a.grantor::text) || '->' || coalesce(e.rolname, 'PUBLIC') || ':' || a.privilege_type || ' (outside this recipe)' FROM pg_catalog.pg_database d CROSS JOIN LATERAL pg_catalog.aclexplode(CASE WHEN cardinality(d.datacl) > 0 THEN d.datacl END) a LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantor LEFT JOIN pg_catalog.pg_roles e ON e.oid = a.grantee WHERE d.datname = current_database() AND a.grantor <> d.datdba",
    `  UNION ALL SELECT 'unlisted_database_acl_role', coalesce(g.rolname, a.grantor::text) || '->' || coalesce(e.rolname, CASE WHEN a.grantee = 0::oid THEN 'PUBLIC' ELSE a.grantee::text END) || ':' || a.privilege_type FROM pg_catalog.pg_database d CROSS JOIN LATERAL pg_catalog.aclexplode(CASE WHEN cardinality(d.datacl) > 0 THEN d.datacl END) a LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantor LEFT JOIN pg_catalog.pg_roles e ON e.oid = a.grantee WHERE d.datname = current_database() AND ((a.grantee <> 0::oid AND (e.rolname IS NULL OR NOT (e.rolname = ANY(${roleArr})))) OR g.rolname IS NULL OR NOT (g.rolname = ANY(${roleArr})))`,
    `  UNION ALL SELECT 'cross_selection_inherit', format('%I.%I->%I.%I', pn.nspname, pc.relname, cn.nspname, cc.relname) FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class pc ON pc.oid = i.inhparent JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace JOIN pg_catalog.pg_class cc ON cc.oid = i.inhrelid JOIN pg_catalog.pg_namespace cn ON cn.oid = cc.relnamespace WHERE (pn.nspname = ANY(${schemaArr})) <> (cn.nspname = ANY(${schemaArr}))`,
    `  UNION ALL SELECT 'preexisting_admin_membership', r.rolname || '->' || mem.rolname || ' (outside this recipe)' FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles mem ON mem.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.grantor WHERE ((mem.rolname = 'postgres' AND r.rolname = ANY(${roleArr}) AND r.rolname <> 'postgres') OR (r.rolname = 'postgres' AND mem.rolname = ANY(${roleArr}) AND mem.rolname <> 'postgres')) AND NOT (mem.rolname = 'postgres' AND r.rolname IN ('anon', 'authenticated', 'service_role', 'authenticator', 'supabase_auth_admin') AND NOT m.admin_option AND m.inherit_option AND m.set_option) AND NOT (mem.rolname = 'postgres' AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option AND g.rolsuper AND NOT (g.rolname = ANY(${roleArr})))`,
    `  UNION ALL SELECT 'unlisted_membership_endpoint', r.rolname || '->' || mem.rolname FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles mem ON mem.oid = m.member WHERE (r.rolname = ANY(${roleArr}) AND NOT (mem.rolname = ANY(${roleArr})) AND mem.rolname NOT LIKE 'pg\\_%' ESCAPE '\\') OR (mem.rolname = ANY(${roleArr}) AND NOT (r.rolname = ANY(${roleArr})) AND r.rolname NOT LIKE 'pg\\_%' ESCAPE '\\')`,
    ") f ORDER BY kind, detail;",
  ].join(NL), { tuplesOnly: true }).trim().split(NL).filter(Boolean);
  if (findings.length) throw new Error(`restore_preflight_refused: ${findings.join("; ")}`);
  return { pgTrgmSchema, openlupAdminPresent: exec("SELECT pg_catalog.to_regnamespace('openlup_admin') IS NOT NULL;", { tuplesOnly: true }).trim() === "t" };
}
export function captureDataDigests(exec, schemas, { assumableOwners = null } = {}) {
  const schemaArr = `ARRAY[${schemas.map(quoteLit).join(",")}]::text[]`, assumable = assumableOwners ? new Set(assumableOwners) : null;
  const meta = JSON.parse(exec(`SELECT coalesce(json_agg(json_build_object('qname', format('%I.%I', n.nspname, c.relname), 'relkind', c.relkind::text, 'populated', c.relispopulated, 'owner', r.rolname, 'forced', c.relforcerowsecurity, 'isOwner', r.rolname = current_user, 'canSetRole', r.rolname <> 'pg_database_owner' AND pg_catalog.pg_has_role(current_user, c.relowner, 'SET')) ORDER BY n.nspname, c.relname), '[]'::json)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace JOIN pg_catalog.pg_roles r ON r.oid = c.relowner WHERE n.nspname = ANY(${schemaArr}) AND c.relkind IN ('r', 'm');`, { tuplesOnly: true }).trim());
  const unassumable = meta.filter((m) => m.forced && (!(m.isOwner || m.canSetRole) || (assumable && !assumable.has(m.owner))));
  if (unassumable.length) throw new Error(`restore_forced_rls_owner_unassumable: ${unassumable.map((m) => `${m.qname} (owner: ${m.owner})`).join(", ")}`);
  const gucs = ["SET search_path = '';", "SET timezone = 'UTC';", "SET extra_float_digits = 3;", "SET bytea_output = 'hex';", "SET datestyle = 'ISO, MDY';", "SET intervalstyle = 'postgres';"];
  const hashSql = meta.filter((m) => m.populated).map((m) => {
    const q = `SELECT json_build_object('qname', ${quoteLit(m.qname)}, 'rowCount', count(*)::bigint::text, 'contentHash', coalesce(md5(string_agg(h, '' ORDER BY h COLLATE "C")), md5('')))::text FROM (SELECT md5(ROW(x.*)::text) AS h FROM ONLY ${m.qname} AS x) AS rows;`;
    const body = m.forced ? `ALTER TABLE ${m.qname} NO FORCE ROW LEVEL SECURITY; ${q} ALTER TABLE ${m.qname} FORCE ROW LEVEL SECURITY;` : q;
    return m.isOwner || !m.canSetRole ? body : `SET ROLE ${quoteIdent(m.owner)}; ${body} RESET ROLE;`;
  });
  const byKey = new Map();
  if (hashSql.length) for (const dl of exec([...gucs, ...hashSql].join(NL), { tuplesOnly: true, singleTransaction: true }).trim().split(NL).filter(Boolean)) { const { qname, rowCount, contentHash } = JSON.parse(dl); byKey.set(qname, { rowCount, contentHash }); }
  return new Map(meta.map((m) => [m.qname, { relkind: m.relkind, populated: m.populated, ...(byKey.get(m.qname) ?? { rowCount: "0", contentHash: "" }) }]));
}
function runPgDump(container, { database, user, password, args, binary = false }) {
  const res = spawnSync("docker", ["exec", "-e", `PGPASSWORD=${password}`, container, "pg_dump", ...args, "-h", "127.0.0.1", "-U", user, "-d", database], { maxBuffer: 128 * 1024 * 1024, encoding: binary ? undefined : "utf8" });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`pg_dump failed: ${res.stderr?.toString("utf8")}`);
  return res.stdout;
}
const MEMBERSHIPS_SQL = "SELECT coalesce(json_agg(json_build_object('role', r.rolname, 'member', m.rolname, 'grantor', g.rolname, 'admin', a.admin_option, 'inherit', a.inherit_option, 'set', a.set_option) ORDER BY r.rolname, m.rolname, g.rolname), '[]'::json)::text FROM pg_catalog.pg_auth_members a JOIN pg_catalog.pg_roles r ON r.oid = a.roleid JOIN pg_catalog.pg_roles m ON m.oid = a.member JOIN pg_catalog.pg_roles g ON g.oid = a.grantor;";
// Reads each auth sequence owned by supabase_auth_admin directly as its owner, keyed by its quoted schema-qualified name.
function captureAuthSequences(exec) {
  const names = JSON.parse(exec("SELECT coalesce(json_agg(q ORDER BY q COLLATE \"C\"), '[]'::json)::text FROM (SELECT format('%I.%I', n.nspname, c.relname) AS q FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'auth' AND c.relkind = 'S' AND c.relowner = 'supabase_auth_admin'::regrole) s;", { tuplesOnly: true }).trim());
  if (!names.length) return {};
  const lines = exec(["SET ROLE supabase_auth_admin;", ...names.map((q) => `SELECT json_build_object('name', ${quoteLit(q)}, 'lastValue', last_value::text, 'isCalled', is_called)::text FROM ${q};`), "RESET ROLE;"].join(NL), { tuplesOnly: true, singleTransaction: true });
  const state = Object.fromEntries(lines.trim().split(NL).filter(Boolean).map((line) => { const r = JSON.parse(line); return [r.name, { lastValue: r.lastValue, isCalled: r.isCalled }]; }));
  if (Object.keys(state).length !== names.length) throw new Error("restore_auth_startup_changed (sequence state): unreadable Auth sequence evidence");
  return state;
}
const BOOTSTRAP_SET_ROLES = ["anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin"];
const BOOTSTRAP_ROLE_EDGES = new Set([...BOOTSTRAP_SET_ROLES.map((r) => `${r}->postgres`), ...["anon", "authenticated", "service_role"].map((r) => `${r}->authenticator`)]);
export function buildManagedRolesSql(sourceGlobals, allowedRoles) {
  const allowed = new Set(allowedRoles), superOnly = new Set(["SUPERUSER", "NOSUPERUSER", "BYPASSRLS", "NOBYPASSRLS", "REPLICATION", "NOREPLICATION"]), createSql = [], alterSql = [], grantSql = [];
  for (const stmt of sourceGlobals) {
    const cr = /^CREATE\s+ROLE\s+("(?:""|[^"])+"|[^\s;]+);$/u.exec(stmt);
    if (cr) { const r = unquoteIdent(cr[1]); if (allowed.has(r) && r !== "postgres") createSql.push(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(r)}) THEN CREATE ROLE ${quoteIdent(r)}; END IF; END $$;`); continue; }
    const aw = /^ALTER\s+ROLE\s+("(?:""|[^"])+"|\S+)\s+WITH\s+([\s\S]+);$/u.exec(stmt);
    if (aw) { const r = unquoteIdent(aw[1]); if (allowed.has(r) && r !== "postgres") { const safe = aw[2].split(/\s+/u).filter((t) => !superOnly.has(t)); if (safe.length) alterSql.push(`ALTER ROLE ${quoteIdent(r)} WITH ${safe.join(" ")};`); } continue; }
    if (/^ALTER\s+ROLE\s+(?:"(?:""|[^"])+"|\S+)\s+SET\s+/u.test(stmt)) { alterSql.push(stmt); continue; }
    const cm = /^COMMENT\s+ON\s+ROLE\s+("(?:""|[^"])+"|[^\s;]+)\s+IS\s+/u.exec(stmt);
    if (cm) { if (allowed.has(unquoteIdent(cm[1]))) alterSql.push(stmt); continue; }
    const gr = /^GRANT\s+("(?:""|[^"])+"|[^\s;]+)\s+TO\s+("(?:""|[^"])+"|[^\s;]+)([\s\S]*);$/u.exec(stmt);
    if (gr) {
      const role = unquoteIdent(gr[1]), member = unquoteIdent(gr[2]), rest = gr[3];
      const gb = /\bGRANTED\s+BY\s+("(?:""|[^"])+"|[^\s;]+)\s*$/iu.exec(rest), grantor = gb ? unquoteIdent(gb[1]) : null;
      const isAutoAdmin = member === "postgres" && /\bADMIN\s+OPTION\b/iu.test(rest) && /\bINHERIT\s+FALSE\b/iu.test(rest) && /\bSET\s+FALSE\b/iu.test(rest) && grantor !== null && !allowed.has(grantor);
      if (allowed.has(role) && allowed.has(member) && !BOOTSTRAP_ROLE_EDGES.has(`${role}->${member}`) && !isAutoAdmin) grantSql.push(stmt);
    }
  }
  return [...createSql, ...alterSql, ...grantSql].join(NL);
}
const wrapAsSchemaOwner = (owner, sql) => (owner && owner !== "postgres" && owner !== "pg_database_owner" ? `SET ROLE ${quoteIdent(owner)}; ${sql} RESET ROLE;` : sql);
export const buildEnvelopeRoleGrantsSql = (roles) => roles.map((r) => `GRANT ${quoteIdent(r)} TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY "postgres";`).join(NL);
export const buildPreCreateSchemaSql = (schema, schemaOwner) => `CREATE SCHEMA ${quoteIdent(schema)} AUTHORIZATION ${quoteIdent(schemaOwner)};`;
export const buildTemporarySchemaCreateGrantSql = ({ schema, schemaOwner, role }) => wrapAsSchemaOwner(schemaOwner, `GRANT CREATE ON SCHEMA ${quoteIdent(schema)} TO ${quoteIdent(role)};`);
export const buildRestoreEnvelopeRevokesSql = ({ tempCreates, envelopeRoles, restoreSucceeded }) =>
  [...tempCreates.filter((c) => !restoreSucceeded || !c.keepAfterRestore).map((c) => wrapAsSchemaOwner(c.schemaOwner, `REVOKE CREATE ON SCHEMA ${quoteIdent(c.schema)} FROM ${quoteIdent(c.role)};`)), ...envelopeRoles.map((r) => `REVOKE ${quoteIdent(r)} FROM "postgres" GRANTED BY "postgres";`)].join(NL);
function applyManagedRolesFromGlobals(dstDbClient, dstAdmin, { sourceGlobals, allowedRoles, blocks, adminPassword, authenticatorPassword, authAdminPassword }) {
  applyBootstrapRoles(dstDbClient, blocks, { adminUser: "postgres", adminPassword, authenticatorPassword, authAdminPassword });
  const sql = buildManagedRolesSql(sourceGlobals, allowedRoles);
  if (sql) dstAdmin(sql);
}
function restoreAndVerifyDatabase({ srcContainer, dstContainer, srcDb, dstDb, srcBootstrapPassword, dstBootstrapPassword, dstAdminPassword, dstAuthenticatorPassword, dstAuthAdminPassword, blocks, migrations, allowedRoles, adopterRoles = [], extraSchemas = [], label, skipSourceMvRefresh = false, targetCreateSqlOverride = null, targetAvailableExtVersionsOverride = null, preExistingTargetDb = false, injectTargetFaultAfterRestore = null, injectRestoreFailure = false, collationVersionDelta = null, observeDatabase = null, dispatches = null, authPin = null, injectDuringCapture = null, prepareTarget = null }) {
  parseCollationVersionDelta(collationVersionDelta);
  const dispatch = (stepName) => dispatches?.push(stepName);
  const srcBoot = dbExec(srcContainer, srcDb, "ci_bootstrap", srcBootstrapPassword), dstBootRoot = dbExec(dstContainer, "postgres", "ci_bootstrap", dstBootstrapPassword);
  const dstDbClient = createDockerPsqlClient({ container: dstContainer, database: dstDb });
  const dstAdmin = (sql, opts = {}) => dstDbClient.exec({ user: "postgres", password: dstAdminPassword, input: `${sql}${NL}`, ...opts });
  // observeDatabase is a test-only hook at the catalogue observation boundary; production restores read the live catalogue.
  const observe = (exec, side, phase) => { const props = queryDbProperties(exec, side); return observeDatabase ? observeDatabase(side, phase, props) : props; };
  const srcProps = assertDatabaseObservation(observe(srcBoot, "source", "initial"), "source");
  const baseSchemas = [...new Set([...BASE_SELECTED_SCHEMAS, ...extraSchemas])];
  const { pgTrgmSchema, openlupAdminPresent } = preflightSourceDatabase(srcBoot, { allowedRoles, selectedSchemas: baseSchemas });
  const selectedSchemas = pgTrgmSchema === "extensions" ? [...new Set([...baseSchemas, "extensions"])] : baseSchemas;
  const selectionFlags = buildSelectionFlags({ schemas: selectedSchemas, includePgTrgm: Boolean(pgTrgmSchema) });
  if (!skipSourceMvRefresh) {
    const mvs = srcBoot(`SELECT format('%I.%I', n.nspname, c.relname) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY(ARRAY[${selectedSchemas.map(quoteLit).join(",")}]::text[]) AND c.relkind = 'm' AND c.relispopulated ORDER BY 1;`, { tuplesOnly: true }).trim().split(NL).filter(Boolean);
    if (mvs.length) { dispatch("source-mv-refresh"); srcBoot(mvs.map((mv) => `REFRESH MATERIALIZED VIEW ${mv};`).join(NL)); }
  }
  // Managed Auth entry (authPin set): admit the fenced source ledger before capture and require it unchanged after capture.
  const readSourceLedger = () => parseAuthLedger(srcBoot(AUTH_LEDGER_SQL, { tuplesOnly: true }));
  let authLedger = null, authCompat = null;
  if (authPin) {
    authLedger = readSourceLedger(); assertSourceFenced(authLedger);
    authCompat = assertAuthLedgerCompatibility({ pin: authPin, sourceVersions: authLedger.versions });
    // Pending Auth migrations need a reviewed disposable rehearsal (operator procedure); the runner refuses them before any target work.
    if (authCompat.pending.length) throw new Error(`restore_auth_pending_unrehearsed: Auth ${authPin.tag}@${authPin.digest} would apply pending migrations ${authCompat.pending.join(", ")}; rehearse them on a disposable restore first`);
  }
  const srcDbAcl = queryDatabaseAcl(srcBoot), srcExtensions = queryExtensions(srcBoot);
  const srcPgTrgm = srcExtensions.find((e) => e.extname === "pg_trgm") ?? null;
  const extensionsSchemaMeta = pgTrgmSchema === "extensions" ? JSON.parse(srcBoot("SELECT json_build_object('oid', n.oid::text, 'owner', r.rolname)::text FROM pg_catalog.pg_namespace n JOIN pg_catalog.pg_roles r ON r.oid = n.nspowner WHERE n.nspname = 'extensions';", { tuplesOnly: true }).trim()) : null;
  const schemaCreatePlan = JSON.parse(srcBoot(buildTemporarySchemaCreatePlanSql({ selectedSchemas, allowedRoles }), { tuplesOnly: true }).trim());
  const envelopeCandidates = [...new Set([DEFAULT_GUARDED_WRITER_ROLE, ...adopterRoles, ...schemaCreatePlan.map((p) => p.schemaOwner).filter((o) => o && o !== "postgres" && o !== "pg_database_owner")])];
  dispatch("archive-capture");
  const dumpBytes = runPgDump(srcContainer, { database: srcDb, user: "ci_bootstrap", password: srcBootstrapPassword, args: ["--format=custom", "--no-publications", "--no-subscriptions", ...selectionFlags], binary: true });
  const srcSchemaDump = runPgDump(srcContainer, { database: srcDb, user: "ci_bootstrap", password: srcBootstrapPassword, args: ["--schema-only", "--create", "--format=plain", "--encoding=UTF8", "--no-publications", "--no-subscriptions", ...selectionFlags] });
  const dbSettingsAndAclsSql = extractDbSettingsAndAclsFromDump(srcSchemaDump, { sourceDb: srcDb, targetDb: dstDb });
  const srcGlobalsRaw = must("docker", ["exec", "-e", `PGPASSWORD=${srcBootstrapPassword}`, srcContainer, "pg_dumpall", "--globals-only", "--no-role-passwords", "--encoding=UTF8", "-h", "127.0.0.1", "-U", "ci_bootstrap"]);
  const srcGlobalsOrdered = filterGlobalsStatements(srcGlobalsRaw, allowedRoles), srcGlobals = lexSort([...srcGlobalsOrdered]);
  const srcDigests = captureDataDigests(srcBoot, selectedSchemas, { assumableOwners: ["postgres", ...BOOTSTRAP_SET_ROLES, ...envelopeCandidates] });
  const srcBypassRoles = openlupAdminPresent ? srcBoot("SELECT r.rolname FROM openlup_admin.bypass_role b JOIN pg_catalog.pg_roles r ON r.oid = b.role ORDER BY 1;", { tuplesOnly: true }).trim().split(NL).filter(Boolean) : [];
  const expectedBypassRoleDigest = queryExpectedBypassRoleDigest(srcBoot, buildExpectedBypassRoleSet(srcBypassRoles));
  if (injectDuringCapture) injectDuringCapture();
  if (authPin) {
    const recheck = readSourceLedger(), diffs = diffAuthLedger(authLedger, recheck);
    if (diffs.length) throw new Error(`restore_auth_source_changed: the source ledger changed during capture (${diffs.join(", ")}); capture again under one continuous fence`);
    if (JSON.stringify(recheck.connection) !== JSON.stringify(authLedger.connection)) throw new Error("restore_auth_source_changed: the source connection changed during capture; capture again through one fixed configuration");
    assertSourceFenced(recheck);
  }
  // A pre-created target is observed over the bootstrap connection and must pass the two-sided property check before any host preparation.
  if (preExistingTargetDb) assertMatchingDatabaseProperties(srcProps, observe(dbExec(dstContainer, dstDb, "ci_bootstrap", dstBootstrapPassword), "target", "initial"), { collationVersionDelta });
  if (prepareTarget) { dispatch("target-host-preparation"); prepareTarget(); }
  const stem = `/tmp/${label.replace(/[^a-z0-9]/giu, "_")}`;
  let createdTargetDb = false, evidence = null;
  try {
    // Archive-wide role refusal (owners + ACL/DEFAULT ACL grantees, including dropped entries) and extension-version check BEFORE any target write.
    must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${stem}.dump`], { input: dumpBytes });
    const tocText = must("docker", ["exec", dstContainer, "pg_restore", "--list", `${stem}.dump`]), aclLines = extractAclTocLines(tocText);
    let aclSql = "";
    if (aclLines.length) {
      must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${stem}.acl.list`], { input: `${aclLines.join(NL)}${NL}` });
      aclSql = must("docker", ["exec", dstContainer, "pg_restore", "-L", `${stem}.acl.list`, "-f", "-", `${stem}.dump`]);
    }
    const tocLines = filterRestoreToc(tocText, { allowedRoles, excludeHostProvidedPgTrgm: Boolean(srcPgTrgm), aclSql });
    if (srcPgTrgm) {
      const avail = targetAvailableExtVersionsOverride ?? dstBootRoot("SELECT version FROM pg_catalog.pg_available_extension_versions WHERE name = 'pg_trgm' ORDER BY 1;", { tuplesOnly: true }).trim().split(NL).filter(Boolean);
      assertTargetExtensionVersionAvailable(avail, srcPgTrgm);
    }
    const adminFlags = dstBootRoot("SELECT rolsuper, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = 'postgres';", { tuplesOnly: true }).trim();
    assert(adminFlags === "f|f|f", `[${label}] target postgres holds disallowed privileges: ${adminFlags}`);
    if (!preExistingTargetDb) { dispatch("target-create"); dstBootRoot(targetCreateSqlOverride ?? buildCreateDatabaseSql(dstDb, srcProps, "postgres")); createdTargetDb = true; }
    const nonEmpty = dstAdmin(EMPTY_DATABASE_CHECK_SQL, { tuplesOnly: true }).trim().split(NL).filter(Boolean);
    if (nonEmpty.length) throw new Error(`database_not_empty: ${nonEmpty.join(", ")}`);
    const dstProps = observe(dstAdmin, "target", "initial");
    assertMatchingDatabaseProperties(srcProps, dstProps, { collationVersionDelta });
    dispatch("target-extension-role-setup");
    if (pgTrgmSchema === "public" && srcPgTrgm) dstAdmin(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public VERSION ${quoteLit(srcPgTrgm.extversion)};`);
    applyManagedRolesFromGlobals(dstDbClient, dstAdmin, { sourceGlobals: srcGlobalsOrdered, allowedRoles, blocks, adminPassword: dstAdminPassword, authenticatorPassword: dstAuthenticatorPassword, authAdminPassword: dstAuthAdminPassword });
    if (dbSettingsAndAclsSql) dstAdmin(dbSettingsAndAclsSql);
    const aclSyncSql = buildDatabaseAclSyncSql(dstDb, srcDbAcl, queryDatabaseAcl(dstAdmin));
    if (aclSyncSql) dstAdmin(aclSyncSql);
    // Step 4: Single-pass streamed pg_restore inside guarded-role & adopter-owner try/finally envelope.
    const writerExists = dstAdmin(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)});`, { tuplesOnly: true }).trim() === "t";
    const envelopeRoles = envelopeCandidates
      .filter((r) => dstAdmin(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(r)}) AND NOT pg_has_role('postgres', ${quoteLit(r)}, 'SET');`, { tuplesOnly: true }).trim() === "t");
    const existingSchemas = new Set(dstAdmin("SELECT nspname FROM pg_catalog.pg_namespace;", { tuplesOnly: true }).trim().split(NL).filter(Boolean));
    const preCreateSchemaOids = new Set(), tempCreates = [];
    let restoreSucceeded = false, tempCreatesRevoked = false, dstDigests = null, dstSchemaDump = null, dstGlobals = null;
    evidence = { authLedger, authCompat, allowedRoles, selectedSchemas, selectionFlags, envelopeRoles, writerExists };
    try {
      if (envelopeRoles.length) dstAdmin(buildEnvelopeRoleGrantsSql(envelopeRoles));
      for (const item of schemaCreatePlan) {
        if (!existingSchemas.has(item.schema)) {
          if (dstAdmin(`SELECT pg_catalog.pg_has_role(${quoteLit(item.role)}, ${quoteLit(item.schemaOwner)}, 'USAGE');`, { tuplesOnly: true }).trim() === "t") continue;
          dstAdmin(buildPreCreateSchemaSql(item.schema, item.schemaOwner));
          existingSchemas.add(item.schema); preCreateSchemaOids.add(item.schemaOid);
        }
        if (dstAdmin(`SELECT pg_catalog.has_schema_privilege(${quoteLit(item.role)}, ${quoteLit(item.schema)}, 'CREATE');`, { tuplesOnly: true }).trim() !== "t") {
          dstAdmin(buildTemporarySchemaCreateGrantSql(item));
          tempCreates.push(item);
        }
      }
      if (pgTrgmSchema === "extensions" && srcPgTrgm) {
        if (!existingSchemas.has("extensions")) { dstAdmin(buildPreCreateSchemaSql("extensions", extensionsSchemaMeta.owner)); existingSchemas.add("extensions"); preCreateSchemaOids.add(extensionsSchemaMeta.oid); }
        dstAdmin(`CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions VERSION ${quoteLit(srcPgTrgm.extversion)};`);
      }
      const finalTocLines = removeSchemaEntriesByDumpId(tocLines, preCreateSchemaOids);
      must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${stem}.list`], { input: `${finalTocLines.join(NL)}${NL}` });
      if (injectRestoreFailure) throw new Error("planted_restore_failure");
      dispatch("archive-replay");
      must("docker", buildStreamedRestoreArgs({ container: dstContainer, database: dstDb, password: dstAdminPassword, listPath: `${stem}.list`, dumpPath: `${stem}.dump`, preloadPgTrgm: pgTrgmSchema === "public" }));
      restoreSucceeded = true;
      const tempRevokes = buildRestoreEnvelopeRevokesSql({ tempCreates, envelopeRoles: [], restoreSucceeded: true });
      if (tempRevokes) dstAdmin(tempRevokes);
      tempCreatesRevoked = true;
      // Step 5: Post-restore setup + target schema dump, globals dump, and digest inside the envelope as restricted postgres (Y7).
      if (!openlupAdminPresent) dstAdmin(blocks["bypass-policies"]);
      dstAdmin("INSERT INTO openlup_admin.bypass_role (role) VALUES ('service_role'::regrole), ('postgres'::regrole) ON CONFLICT DO NOTHING;\nSELECT openlup_admin.apply_bypass_policies(true);\nNOTIFY pgrst, 'reload schema';");
      if (injectTargetFaultAfterRestore) injectTargetFaultAfterRestore();
      dstDigests = captureDataDigests(dstAdmin, selectedSchemas);
      dstSchemaDump = runPgDump(dstContainer, { database: dstDb, user: "postgres", password: dstAdminPassword, args: ["--schema-only", "--create", "--format=plain", "--encoding=UTF8", "--no-publications", "--no-subscriptions", ...selectionFlags] });
      dstGlobals = normalizeGlobalsDump(must("docker", ["exec", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer, "pg_dumpall", "--globals-only", "--no-role-passwords", "--encoding=UTF8", "-h", "127.0.0.1", "-U", "postgres"]), allowedRoles);
    } finally {
      const revokesSql = buildRestoreEnvelopeRevokesSql({ tempCreates: tempCreatesRevoked ? [] : tempCreates, envelopeRoles, restoreSucceeded });
      if (revokesSql) dstAdmin(revokesSql);
    }
    if (writerExists) {
      dstAdmin(extractRoleSafetyBlock(migrations));
      const leak = dstAdmin(`SELECT pg_has_role('postgres', ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)}, 'SET'), pg_has_role('postgres', ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)}, 'USAGE'), has_schema_privilege(${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)}, 'public', 'CREATE');`, { tuplesOnly: true }).trim();
      assert(leak === "f|f|f", `[${label}] guarded role privilege leak after finally: ${leak}`);
    }
    for (const r of envelopeRoles) assert(dstAdmin(`SELECT pg_has_role('postgres', ${quoteLit(r)}, 'SET'), pg_has_role('postgres', ${quoteLit(r)}, 'USAGE'), EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles ro ON ro.oid = m.roleid JOIN pg_catalog.pg_roles mem ON mem.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.grantor WHERE ro.rolname = ${quoteLit(r)} AND mem.rolname = 'postgres' AND g.rolname = 'postgres');`, { tuplesOnly: true }).trim() === "f|f|f", `[${label}] envelope role ${r} leaked on postgres`);

    // Step 6: Schema, globals, extensions, and data dump-diff parity (from captures taken inside the envelope; envelope verified revoked above).
    const rowSecuredTables = JSON.parse(dstAdmin("SELECT coalesce(json_agg(json_build_object('schema', n.nspname, 'table', c.relname, 'qname', format('%I.%I', n.nspname, c.relname)) ORDER BY n.nspname, c.relname), '[]'::json)::text FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname IN ('public', 'auth') AND c.relkind IN ('r', 'p') AND c.relrowsecurity;", { tuplesOnly: true }).trim());
    diffNormalizedStatements(
      normalizeSchemaDump(srcSchemaDump, { databaseName: srcDb }),
      normalizeSchemaDump(dstSchemaDump, { databaseName: dstDb }),
      buildClosedSchemaAllowlist({ bypassRoles: ["postgres", "service_role"], rowSecuredTables, openlupAdminStatements: openlupAdminPresent ? [] : buildOpenlupAdminAllowlistStatements(blocks["bypass-policies"]) }),
      `${label}:schema`,
    );
    const grantorQ = `SELECT g.rolname FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles mem ON mem.oid = m.member JOIN pg_catalog.pg_roles g ON g.oid = m.grantor WHERE r.rolname = ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)} AND mem.rolname = 'postgres' AND m.admin_option AND NOT m.inherit_option AND NOT m.set_option LIMIT 1;`;
    diffNormalizedStatements(srcGlobals, dstGlobals, buildClosedGlobalsAllowlist({
      sourceGlobals: srcGlobals,
      sourceGrantor: writerExists ? srcBoot(grantorQ, { tuplesOnly: true }).trim() || null : null,
      targetGrantor: writerExists ? dstAdmin(grantorQ, { tuplesOnly: true }).trim() || null : null,
      envelopeRoles,
    }), `${label}:globals`);
    assertMatchingExtensions(srcExtensions, queryExtensions(dstAdmin), `${label}:extensions`);
    assertMatchingDataDigests(srcDigests, dstDigests, `${label}:data`, { expectedBypassRoleDigest });
    // Final parity rereads both live observations: each must equal its admitted value, then the same declaration applies.
    const srcFinal = observe(srcBoot, "source", "final"), dstFinal = observe(dstAdmin, "target", "final");
    assertDatabaseObservationUnchanged(srcProps, srcFinal, "source");
    assertDatabaseObservationUnchanged(dstProps, dstFinal, "target");
    assertMatchingDatabaseProperties(srcFinal, dstFinal, { collationVersionDelta });
    return { ...evidence, dstSchemaDump, dstDigests };
  } catch (error) {
    if (createdTargetDb) dstBootRoot(`DROP DATABASE IF EXISTS ${quoteIdent(dstDb)} WITH (FORCE);`);
    throw error;
  } finally {
    run("docker", ["exec", dstContainer, "rm", "-f", `${stem}.dump`, `${stem}.list`, `${stem}.acl.list`]);
  }
}

async function runRestoreLeg(ctx) {
  const { runToken, labels, tracker, blocks, migrations, authImage, postgrestImage, authPin, postgrestPin, elapsed, cliOpts } = ctx;
  const network = `openlup-managed-services-restore-${runToken}`;
  const srcContainer = `openlup-managed-services-src-${runToken}`, dstContainer = `openlup-managed-services-dst-${runToken}`;
  const [srcBootPw, dstBootPw, srcAdminPw, dstAdminPw, srcAuthcPw, dstAuthcPw, srcAuthAdmPw, dstAuthAdmPw, jwtSecret] = Array.from({ length: 9 }, () => randomHex());
  const userPassword = `Restore-${randomHex(12)}!1`;
  const srcDb = "openlup_managed_source", dstDb = "openlup_restore_target";
  const managedRoles = buildManagedRoleSet(cliOpts);

  must("docker", ["network", "create", network]);
  tracker.trackNetwork(network);

  await Promise.all([
    startPostgresContainer(ctx, { name: srcContainer, alias: "srcdb", network, bootstrapPassword: srcBootPw }),
    startPostgresContainer(ctx, { name: dstContainer, alias: "dstdb", network, bootstrapPassword: dstBootPw }),
  ]);
  const srcBootRoot = dbExec(srcContainer, "postgres", "ci_bootstrap", srcBootPw);
  const srcDbClient = createDockerPsqlClient({ container: srcContainer, database: srcDb });
  const srcBoot = (sql, opts = {}) => srcDbClient.exec({ user: "ci_bootstrap", password: srcBootPw, input: `${sql}${NL}`, ...opts });
  const srcAdmin = (sql, opts = {}) => srcDbClient.exec({ user: "postgres", password: srcAdminPw, input: `${sql}${NL}`, ...opts });
  const dstBootRoot = dbExec(dstContainer, "postgres", "ci_bootstrap", dstBootPw);
  const dstAdminRoot = dbExec(dstContainer, "postgres", "postgres", dstAdminPw);
  const dstDbClient = createDockerPsqlClient({ container: dstContainer, database: dstDb });
  const dstAdmin = (sql, opts = {}) => dstDbClient.exec({ user: "postgres", password: dstAdminPw, input: `${sql}${NL}`, ...opts });

  // Simulated managed source (BYPASSRLS/REPLICATION on postgres, BYPASSRLS on service_role, openlup_admin absent per A5-2).
  srcBootRoot(blocks["host-provided"]);
  srcBootRoot(`ALTER ROLE postgres BYPASSRLS REPLICATION PASSWORD ${quoteLit(srcAdminPw)};\nCREATE DATABASE ${quoteIdent(srcDb)} OWNER "postgres" TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US';`);
  srcAdmin("CREATE EXTENSION pg_trgm WITH SCHEMA public;");
  applyBootstrapRoles(srcDbClient, blocks, { adminUser: "postgres", adminPassword: srcAdminPw, authenticatorPassword: srcAuthcPw, authAdminPassword: srcAuthAdmPw });
  srcBoot("ALTER ROLE service_role BYPASSRLS;");
  const srcAuthDbUrl = `postgres://supabase_auth_admin:${srcAuthAdmPw}@srcdb:5432/${srcDb}?search_path=auth&sslmode=disable`;
  const srcAuthC = `openlup-managed-services-src-auth-${runToken}`;
  runAuthMigrate(ctx, { containerName: `openlup-managed-services-src-auth-mig-${runToken}`, networkArgs: ["--network", network], authDbUrl: srcAuthDbUrl, jwtSecret });
  srcDbClient.exec({ user: "supabase_auth_admin", password: srcAuthAdmPw, input: blocks["auth-host-grants"] });
  replayMigrations(srcDbClient, migrations, { user: "postgres", password: srcAdminPw });

  // Pre-dump confirmed users on source, then remove source Auth container.
  tracker.trackContainer(srcAuthC);
  must("docker", ["run", "-d", "--name", srcAuthC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1:0:9999", ...authEnvArgs(srcAuthDbUrl, jwtSecret, ["-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated", "-e", "GOTRUE_MAILER_AUTOCONFIRM=true"]), authImage]);
  assertNoVolumeMounts(srcAuthC, "restore src auth");
  const srcAuthUrl = `http://127.0.0.1:${publishedPort(srcAuthC, 9999)}`;
  await waitForHttp(`${srcAuthUrl}/health`);
  const nowSec = Math.floor(Date.now() / 1000);
  const serviceJwt = signHs256Jwt({ role: "service_role", aud: "authenticated", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const anonJwt = signHs256Jwt({ role: "anon", iat: nowSec, exp: nowSec + 3600 }, jwtSecret);
  const mkUser = (email) => fetch(`${srcAuthUrl}/admin/users`, { method: "POST", headers: { Authorization: `Bearer ${serviceJwt}`, "Content-Type": "application/json" }, body: JSON.stringify({ email, password: userPassword, email_confirm: true }) }).then((r) => readJsonOk(r, email));
  const [preDumpOwner, preDumpOther] = [await mkUser("pre-dump-owner@example.test"), await mkUser("pre-dump-other@example.test")];
  must("docker", ["rm", "-f", "-v", srcAuthC]);

  const srcRecipientId = seedWitnessRows(srcDbClient, { user: "ci_bootstrap", password: srcBootPw });
  srcAdmin([
    `INSERT INTO public.settings (key, value) VALUES ('tester_cap', '{"limit":100}'::jsonb), ('internal_witness_only', '{"secret":true}'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`,
    `INSERT INTO public.clients (email, auth_user_id, first_name) VALUES ('pre-dump-owner@example.test', '${preDumpOwner.id}'::uuid, 'PreOwner'), ('pre-dump-other@example.test', '${preDumpOther.id}'::uuid, 'PreOther');`,
    "CREATE TABLE public.restore_mv_source (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO public.restore_mv_source VALUES (1, 'initial'), (2, 'ready');",
    "CREATE MATERIALIZED VIEW public.restore_mv_witness AS SELECT id, label FROM public.restore_mv_source;",
  ].join(NL));
  const srcSuperEval = evalAdminEmailPolicy(srcDbClient, { adminUser: "ci_bootstrap", adminPassword: srcBootPw, recipientId: srcRecipientId });

  // The managed Auth restore entry gates target host preparation behind the fenced source-ledger checks.
  const baseArgs = { srcContainer, dstContainer, srcDb, dstDb, srcBootstrapPassword: srcBootPw, dstBootstrapPassword: dstBootPw, dstAdminPassword: dstAdminPw, dstAuthenticatorPassword: dstAuthcPw, dstAuthAdminPassword: dstAuthAdmPw, blocks, migrations, allowedRoles: managedRoles, adopterRoles: cliOpts.adopterRoles, authPin };
  baseArgs.prepareTarget = () => dstBootRoot(`${blocks["host-provided"]}\nALTER ROLE postgres PASSWORD ${quoteLit(dstAdminPw)};`);
  const sqlOnly = { authPin: null, prepareTarget: null };
  const mainSteps = [];
  const mainEvidence = restoreAndVerifyDatabase({ ...baseArgs, label: "restore:main", dispatches: mainSteps });
  console.log(`[restore] Main dump-diff restore & parity passed; source Auth ledger head ${mainEvidence.authCompat.head} admitted for ${authPin.tag} (${elapsed()})`);

  // A4: qualify the pinned Auth digest on the restored target before any login probe or application traffic.
  const authStartupContainer = (tag) => `openlup-managed-services-${tag.replace(/[^a-z0-9]+/giu, "-")}-auth-${runToken}`;
  const qualifyAuthStartup = async ({ dbName, evidence, steps, tag, injectAfterHealth = null, checkBaseline = null }) => {
    const client = createDockerPsqlClient({ container: dstContainer, database: dbName });
    const admin = (sql, opts = {}) => client.exec({ user: "postgres", password: dstAdminPw, input: `${sql}${NL}`, ...opts });
    const outsideEnvelope = () => ({
      globals: normalizeGlobalsDump(must("docker", ["exec", "-e", `PGPASSWORD=${dstAdminPw}`, dstContainer, "pg_dumpall", "--globals-only", "--no-role-passwords", "--encoding=UTF8", "-h", "127.0.0.1", "-U", "postgres"]), evidence.allowedRoles),
      memberships: admin(MEMBERSHIPS_SQL, { tuplesOnly: true }).trim(),
    });
    const startupChanged = (kind, fn) => { try { fn(); } catch (error) { throw new Error(`restore_auth_startup_changed (${kind}): ${error instanceof Error ? error.message : String(error)}`); } };
    const authC = authStartupContainer(tag);
    let authStarted = false;
    try {
      const targetLedgerDiffs = diffAuthLedger(evidence.authLedger, parseAuthLedger(admin(AUTH_LEDGER_SQL, { tuplesOnly: true })));
      if (targetLedgerDiffs.length) throw new Error(`restore_auth_target_ledger_mismatch (${tag}): ${targetLedgerDiffs.join(", ")}`);
      const before = { ...outsideEnvelope(), sequences: captureAuthSequences(admin) };
      if (checkBaseline) checkBaseline(before);
      steps.push("auth-startup");
      tracker.trackContainer(authC);
      authStarted = true;
      must("docker", ["run", "-d", "--name", authC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1:0:9999", ...authEnvArgs(`postgres://supabase_auth_admin:${dstAuthAdmPw}@dstdb:5432/${dbName}?search_path=auth&sslmode=disable`, jwtSecret, ["-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated", "-e", "GOTRUE_MAILER_AUTOCONFIRM=true"]), authImage]);
      assertNoVolumeMounts(authC, `${tag} auth`);
      const authUrl = `http://127.0.0.1:${publishedPort(authC, 9999)}`;
      assert((await (await waitForHttp(`${authUrl}/health`)).json()).version === authPin.tag, `[${tag}] Auth version mismatch`);
      if (injectAfterHealth) injectAfterHealth();
      let after = null;
      try {
        if (evidence.envelopeRoles.length) admin(buildEnvelopeRoleGrantsSql(evidence.envelopeRoles));
        after = {
          ledger: parseAuthLedger(admin(AUTH_LEDGER_SQL, { tuplesOnly: true })),
          digests: captureDataDigests(admin, evidence.selectedSchemas),
          schema: runPgDump(dstContainer, { database: dbName, user: "postgres", password: dstAdminPw, args: ["--schema-only", "--create", "--format=plain", "--encoding=UTF8", "--no-publications", "--no-subscriptions", ...evidence.selectionFlags] }),
          sequences: captureAuthSequences(admin),
        };
      } finally {
        if (evidence.envelopeRoles.length) admin(buildRestoreEnvelopeRevokesSql({ tempCreates: [], envelopeRoles: evidence.envelopeRoles, restoreSucceeded: true }));
      }
      for (const r of evidence.envelopeRoles) assert(admin(`SELECT pg_has_role('postgres', ${quoteLit(r)}, 'SET'), pg_has_role('postgres', ${quoteLit(r)}, 'USAGE');`, { tuplesOnly: true }).trim() === "f|f", `[${tag}] capture membership ${r} leaked on postgres`);
      const outside = outsideEnvelope();
      const ledgerDiffs = diffAuthLedger(evidence.authLedger, after.ledger, evidence.authCompat.pending);
      if (ledgerDiffs.length) throw new Error(`restore_auth_startup_changed (ledger): ${ledgerDiffs.join(", ")}`);
      const noAllowlist = { sourceOnly: new Set(), targetOnly: new Set(), requiredTargetStatements: [] };
      startupChanged("schema", () => diffNormalizedStatements(normalizeSchemaDump(evidence.dstSchemaDump, { databaseName: dbName }), normalizeSchemaDump(after.schema, { databaseName: dbName }), noAllowlist, `${tag}:auth-startup:schema`));
      startupChanged("data", () => assertMatchingDataDigests(evidence.dstDigests, after.digests, `${tag}:auth-startup:data`));
      const sequenceDiffs = [...new Set([...Object.keys(before.sequences), ...Object.keys(after.sequences)])].sort().filter((q) => JSON.stringify(before.sequences[q] ?? null) !== JSON.stringify(after.sequences[q] ?? null)).map((q) => `${q}: before=${JSON.stringify(before.sequences[q] ?? null)} after=${JSON.stringify(after.sequences[q] ?? null)}`);
      if (sequenceDiffs.length) throw new Error(`restore_auth_startup_changed (sequence state): ${sequenceDiffs.join("; ")}`);
      startupChanged("globals", () => diffNormalizedStatements(before.globals, outside.globals, noAllowlist, `${tag}:auth-startup:globals`));
      if (before.memberships !== outside.memberships) throw new Error(`restore_auth_startup_changed (memberships): ${before.memberships} vs ${outside.memberships}`);
      if (evidence.writerExists) admin(extractRoleSafetyBlock(migrations));
      admin("SELECT openlup_admin.apply_bypass_policies(false);");
      return { authC, authUrl, before };
    } catch (error) {
      if (authStarted) run("docker", ["rm", "-f", "-v", authC]);
      dstBootRoot(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE);`);
      throw error;
    }
  };
  // Step 7: Runtime witnesses on restored target.
  assert(dstAdmin("SELECT count(*) FROM public.notification_recipients;", { tuplesOnly: true }).trim() === "2", "[restore] notification_recipients count mismatch");
  const dstEval = evalAdminEmailPolicy(dstDbClient, { adminUser: "postgres", adminPassword: dstAdminPw, recipientId: srcRecipientId });
  assert(dstEval.allowed === srcSuperEval.allowed && dstEval.reason === srcSuperEval.reason && dstEval.allowed === true, `[restore] email policy mismatch: ${JSON.stringify(dstEval)}`);
  assert(dstDbClient.execExpectFail({ user: "postgres", password: dstAdminPw, input: "BEGIN; DROP POLICY openlup_bypass_service_role ON public.notification_recipients; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).output.includes("missing bypass policy"), "[restore] gap check failed");
  assert(dstDbClient.execExpectFail({ user: "postgres", password: dstAdminPw, input: "BEGIN; CREATE POLICY w_restr ON public.notification_recipients AS RESTRICTIVE FOR ALL TO service_role USING (false); SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).output.includes("restrictive policy"), "[restore] restrictive check failed");
  assert(dstDbClient.execExpectFail({ user: "postgres", password: dstAdminPw, input: "BEGIN; CREATE ROLE w_hop_mid NOLOGIN; CREATE ROLE w_hop_leaf NOLOGIN; GRANT service_role TO w_hop_mid WITH INHERIT TRUE; GRANT w_hop_mid TO w_hop_leaf WITH INHERIT TRUE; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;\n" }).output.includes("w_hop_leaf"), "[restore] two-hop check failed");

  // One continuation for the positive and fault cases: qualify Auth startup, then the password and refresh grants.
  const postJson = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const startAuthAndLogin = async (opts) => {
    const qualified = await qualifyAuthStartup(opts);
    opts.steps.push("password-grant");
    const pwGrant = await readJsonOk(await postJson(`${qualified.authUrl}/token?grant_type=password`, { email: "pre-dump-owner@example.test", password: userPassword }), "pre-dump password grant");
    assertAuthGrantResponse(pwGrant, preDumpOwner.id, `[${opts.tag}] pre-dump password grant`);
    opts.steps.push("refresh-grant");
    const rfGrant = await readJsonOk(await postJson(`${qualified.authUrl}/token?grant_type=refresh_token`, { refresh_token: pwGrant.refresh_token }), "pre-dump refresh grant");
    assertAuthGrantResponse(rfGrant, preDumpOwner.id, `[${opts.tag}] pre-dump refresh grant`);
    return { ...qualified, rfGrant };
  };
  const { authC: dstAuthC, rfGrant } = await startAuthAndLogin({ dbName: dstDb, evidence: mainEvidence, steps: mainSteps, tag: "restore:main" });
  for (const stepName of ["target-host-preparation", "archive-replay", "auth-startup", "password-grant", "refresh-grant"]) assert(mainSteps.includes(stepName), `[restore] expected ${stepName} dispatch, got: ${mainSteps.join(",")}`);
  console.log(`[restore] Auth ${authPin.tag} started on the restored target with unchanged ledger, schema, data, sequence and privilege evidence (${elapsed()})`);

  const dstRestC = `openlup-managed-services-dst-rest-${runToken}`;
  tracker.trackContainer(dstRestC);
  must("docker", ["run", "-d", "--name", dstRestC, "--pull=never", ...labels, "--network", network, "-p", "127.0.0.1:0:3000", "-e", `PGRST_DB_URI=postgres://authenticator:${dstAuthcPw}@dstdb:5432/${dstDb}?sslmode=disable`, "-e", "PGRST_DB_SCHEMAS=public", "-e", "PGRST_DB_ANON_ROLE=anon", "-e", `PGRST_JWT_SECRET=${jwtSecret}`, "-e", "PGRST_DB_CHANNEL=pgrst", postgrestImage]);
  assertNoVolumeMounts(dstRestC, "restore dst postgrest");
  const dstRestUrl = `http://127.0.0.1:${publishedPort(dstRestC, 3000)}`;
  await waitForHttp(`${dstRestUrl}/`);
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
    return err;
  };
  expectFault({ dstDb: "w_fault_role_set", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_role_set", "postgres", dstAdminPw)("ALTER ROLE authenticated SET statement_timeout = '9s';") }, ["parity_diff_failed (fault:role-set:globals)", "9s", "8s"], "fault:role-set");
  dstAdminRoot("ALTER ROLE authenticated SET statement_timeout = '8s';");
  // T1 live witness: predefined pg_* role membership on a listed role must fail globals parity.
  expectFault({ dstDb: "w_fault_pg_member", injectTargetFaultAfterRestore: () => dstBootRoot("GRANT pg_read_all_data TO postgres;") }, ["parity_diff_failed (fault:pg-member:globals)", "pg_read_all_data"], "fault:pg-member");
  dstBootRoot("REVOKE pg_read_all_data FROM postgres;");
  const icuCreate = "CREATE DATABASE w_fault_icu OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '&a < b';";
  expectFault({ dstDb: "w_fault_icu", targetCreateSqlOverride: icuCreate }, ["restore_db_property_mismatch", "daticurules"], "fault:icu-rules");
  expectFault({ dstDb: "w_fault_icu_empty", targetCreateSqlOverride: "CREATE DATABASE w_fault_icu_empty OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '';" }, ["restore_db_property_mismatch", "daticurules: source=<null> vs target="], "fault:y4-icu-empty");
  dstBootRoot(icuCreate);
  assert(runPgDump(dstContainer, { database: "w_fault_icu", user: "ci_bootstrap", password: dstBootPw, args: ["--schema-only", "--create", "--format=plain", "--schema=public"] }).includes("&a < b"), "[fault:icu-rules] --create dump missing ICU_RULES");
  dstBootRoot("DROP DATABASE w_fault_icu WITH (FORCE);");
  // A7 collation-version delta witnesses: a test-only version pair at the catalogue observation boundary, real PG17 DDL, archive replay and parity.
  const targetStateSnapshot = (dbName) => {
    const inDb = dbExec(dstContainer, dbName, "ci_bootstrap", dstBootPw);
    return JSON.stringify([
      dstBootRoot(`SELECT row_to_json(d)::text FROM (SELECT d.datname, pg_catalog.pg_get_userbyid(d.datdba) AS owner, pg_catalog.pg_encoding_to_char(d.encoding) AS encoding, d.datlocprovider::text AS datlocprovider, d.datlocale, d.datcollate, d.datctype, d.daticurules, d.datcollversion, d.datacl::text AS datacl, d.datconnlimit, (SELECT pg_catalog.array_agg(s.setconfig::text ORDER BY s.setrole) FROM pg_catalog.pg_db_role_setting s WHERE s.setdatabase = d.oid) AS settings FROM pg_catalog.pg_database d WHERE d.datname = ${quoteLit(dbName)}) d;`, { tuplesOnly: true }),
      inDb(EMPTY_DATABASE_CHECK_SQL, { tuplesOnly: true }),
      inDb("SELECT coalesce(json_agg(json_build_object('extname', extname, 'extversion', extversion, 'schema', extnamespace::regnamespace::text) ORDER BY extname), '[]'::json)::text FROM pg_catalog.pg_extension;", { tuplesOnly: true }),
      dstBootRoot("SELECT coalesce(json_agg(json_build_object('role', rolname, 'super', rolsuper, 'inherit', rolinherit, 'createrole', rolcreaterole, 'createdb', rolcreatedb, 'login', rolcanlogin, 'replication', rolreplication, 'bypassrls', rolbypassrls, 'connlimit', rolconnlimit, 'config', rolconfig::text) ORDER BY rolname), '[]'::json)::text FROM pg_catalog.pg_roles WHERE rolname NOT LIKE 'pg\\_%' ESCAPE '\\';", { tuplesOnly: true }),
      dstBootRoot(MEMBERSHIPS_SQL, { tuplesOnly: true }),
    ]);
  };
  const preWriteSteps = ["target-host-preparation", "target-extension-role-setup", "archive-replay"];
  const expectPreWriteRefusal = (dbName, createSql, opts, frags, tag, forbiddenSteps = preWriteSteps) => {
    dstBootRoot(createSql);
    try {
      const before = targetStateSnapshot(dbName), dispatches = [];
      let hostPreparationRan = false;
      const hostPreparation = "prepareTarget" in opts ? opts.prepareTarget : baseArgs.prepareTarget;
      const prepareTarget = hostPreparation && (() => { hostPreparationRan = true; hostPreparation(); });
      expectFault({ ...opts, prepareTarget, dstDb: dbName, preExistingTargetDb: true, dispatches }, frags, tag);
      assert(!hostPreparationRan, `[${tag}] target host preparation ran before refusal`);
      assert(targetStateSnapshot(dbName) === before, `[${tag}] target catalogue, extension, role or membership state changed before refusal`);
      for (const stepName of forbiddenSteps) assert(!dispatches.includes(stepName), `[${tag}] ${stepName} dispatched before refusal: ${dispatches.join(",")}`);
      return dispatches;
    } finally { dstBootRoot(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE);`); }
  };
  const deltaVersions = { source: "900.1", target: "900.2" }, declaredDelta = `${deltaVersions.source}:${deltaVersions.target}`;
  const observeDelta = (side, _phase, props) => ({ ...props, datcollversion: deltaVersions[side], actualcollversion: deltaVersions[side] });
  const matchingCreate = (dbName, rules = "") => `CREATE DATABASE ${quoteIdent(dbName)} OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US'${rules};`;
  assert(!/COLLATION_VERSION/u.test(runPgDump(srcContainer, { database: srcDb, user: "ci_bootstrap", password: srcBootPw, args: ["--schema-only", "--create", "--format=plain", "--schema=public"] })), "[collation:delta] pinned PG17 schema dump emitted COLLATION_VERSION; normalization would be required");
  const deltaDispatches = [];
  restoreAndVerifyDatabase({ ...baseArgs, dstDb: "w_collation_delta", label: "collation:delta", collationVersionDelta: declaredDelta, observeDatabase: observeDelta, dispatches: deltaDispatches });
  assert(deltaDispatches.includes("archive-replay"), `[collation:delta] expected archive replay, got: ${deltaDispatches.join(",")}`);
  dstBootRoot("DROP DATABASE w_collation_delta WITH (FORCE);");
  expectPreWriteRefusal("w_collation_undeclared", matchingCreate("w_collation_undeclared"), { observeDatabase: observeDelta }, ["restore_db_property_mismatch", `datcollversion: source=${deltaVersions.source} vs target=${deltaVersions.target}`], "collation:undeclared");
  expectPreWriteRefusal("w_collation_icu_rules", matchingCreate("w_collation_icu_rules", " ICU_RULES '&a < b'"), { observeDatabase: observeDelta, collationVersionDelta: declaredDelta }, ["restore_db_property_mismatch", "daticurules"], "collation:fault-icu-rules");
  const mvBefore = srcBoot("SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM public.restore_mv_witness;", { tuplesOnly: true }).trim();
  srcAdmin("UPDATE public.restore_mv_source SET label = 'stale-collation-plant' WHERE id = 1;");
  try {
    const observeStale = (side, phase, props) => (side === "source" ? { ...observeDelta(side, phase, props), actualcollversion: "900.3" } : observeDelta(side, phase, props));
    const staleDispatches = expectPreWriteRefusal("w_collation_stale", matchingCreate("w_collation_stale"), { observeDatabase: observeStale, collationVersionDelta: declaredDelta }, ["restore_db_collation_version_mismatch", "source datcollversion=900.1 actual=900.3"], "collation:stale-source", [...preWriteSteps, "source-mv-refresh", "archive-capture"]);
    assert(staleDispatches.length === 0, `[collation:stale-source] expected no dispatch, got: ${staleDispatches.join(",")}`);
    assert(srcBoot("SELECT string_agg(id || ':' || label, ',' ORDER BY id) FROM public.restore_mv_witness;", { tuplesOnly: true }).trim() === mvBefore, "[collation:stale-source] materialized view was refreshed before the refusal");
  } finally { srcAdmin("UPDATE public.restore_mv_source SET label = 'initial' WHERE id = 1;"); }
  const finalDispatches = [];
  expectFault({ dstDb: "w_collation_final", dispatches: finalDispatches, observeDatabase: (_side, phase, props) => (phase === "final" ? { ...props, datcollversion: "900.7", actualcollversion: "900.7" } : props) }, ["restore_db_collation_observation_changed: source datcollversion, actualcollversion"], "collation:final-changed");
  assert(finalDispatches.includes("archive-replay"), "[collation:final-changed] expected the change after real archive replay");
  console.log(`[restore] Collation-version delta admission and refusals witnessed (${elapsed()})`);

  // A4 Auth ledger witnesses: pre-write membership and continuity refusals on snapshotted pre-created targets,
  // then post-Auth refusals on disposable restores (Auth stopped, target discarded, no login probe).
  const srcAuthAdmin = (sql) => srcDbClient.exec({ user: "supabase_auth_admin", password: srcAuthAdmPw, input: `${sql}${NL}` });
  const authPreWriteSteps = [...preWriteSteps, "auth-startup", "password-grant", "refresh-grant"];
  expectPreWriteRefusal("w_auth_pending", matchingCreate("w_auth_pending"), { authPin: { ...authPin, migrationVersions: [...authPin.migrationVersions, "99999999999990"] } }, ["restore_auth_pending_unrehearsed", "99999999999990"], "auth:pending-unrehearsed", authPreWriteSteps);
  const plantedUnknown = "99999999999999";
  srcAuthAdmin(`INSERT INTO auth.schema_migrations (version) VALUES (${quoteLit(plantedUnknown)});`);
  try { expectPreWriteRefusal("w_auth_unknown", matchingCreate("w_auth_unknown"), {}, ["restore_auth_unknown_migration", plantedUnknown, authPin.digest], "auth:unknown-migration", authPreWriteSteps); }
  finally { srcAuthAdmin(`DELETE FROM auth.schema_migrations WHERE version = ${quoteLit(plantedUnknown)};`); }
  const plantedDuringCapture = "99999999999998";
  try {
    const changedSteps = expectPreWriteRefusal("w_auth_changed", matchingCreate("w_auth_changed"), { injectDuringCapture: () => srcAuthAdmin(`INSERT INTO auth.schema_migrations (version) VALUES (${quoteLit(plantedDuringCapture)});`) }, ["restore_auth_source_changed", `added ${plantedDuringCapture}`], "auth:source-changed", authPreWriteSteps);
    assert(changedSteps.includes("archive-capture"), "[auth:source-changed] expected the change after an admitted initial read and capture");
  } finally { srcAuthAdmin(`DELETE FROM auth.schema_migrations WHERE version = ${quoteLit(plantedDuringCapture)};`); }
  const expectStartupRefusal = async (dbName, opts, qualifyOpts, frags, tag) => {
    const steps = [];
    const evidence = restoreAndVerifyDatabase({ ...baseArgs, ...opts, dstDb: dbName, label: tag, dispatches: steps });
    let err = null;
    try { await startAuthAndLogin({ dbName, evidence, steps, tag, ...qualifyOpts }); } catch (error) { err = error instanceof Error ? error : new Error(String(error)); }
    for (const f of frags) assert(err?.message.includes(f), `[${tag}] expected "${f}", got: ${err?.message}`);
    assert(steps.includes("target-host-preparation") && steps.includes("auth-startup") && !steps.includes("password-grant") && !steps.includes("refresh-grant"), `[${tag}] unexpected dispatches: ${steps.join(",")}`);
    assert(run("docker", ["inspect", authStartupContainer(tag)]).status !== 0, `[${tag}] Auth container still present after refusal`);
    assertAbsent(dbName, tag);
  };
  await expectStartupRefusal("w_auth_data", {}, { injectAfterHealth: () => dbExec(dstContainer, "w_auth_data", "postgres", dstAdminPw)("UPDATE public.restore_mv_source SET label = 'post-auth-plant' WHERE id = 2;") }, ["restore_auth_startup_changed (data)", "public.restore_mv_source (contentHash)"], "auth:data-change");
  srcAuthAdmin("CREATE SEQUENCE auth.restore_sequence_witness; SELECT setval('auth.restore_sequence_witness', 2, true);");
  try {
    await expectStartupRefusal("w_auth_sequence", {}, {
      checkBaseline: (before) => assert(JSON.stringify(before.sequences["auth.restore_sequence_witness"]) === JSON.stringify({ lastValue: "2", isCalled: true }), `[auth:sequence-reset] unexpected baseline: ${JSON.stringify(before.sequences)}`),
      injectAfterHealth: () => createDockerPsqlClient({ container: dstContainer, database: "w_auth_sequence" }).exec({ user: "supabase_auth_admin", password: dstAuthAdmPw, input: "SELECT setval('auth.restore_sequence_witness', 2, false);\n" }),
    }, ["restore_auth_startup_changed (sequence state)", "auth.restore_sequence_witness"], "auth:sequence-reset");
  } finally { srcAuthAdmin("DROP SEQUENCE IF EXISTS auth.restore_sequence_witness;"); }
  console.log(`[restore] Auth ledger admission, continuity and post-Auth parity refusals witnessed (${elapsed()})`);
  // T9: mutate an existing row (UPDATE) so counts remain equal and only contentHash detects staleness.
  srcAdmin("UPDATE public.restore_mv_source SET label = 'mutated-post-mv' WHERE id = 2;");
  const staleMvErr = expectFault({ dstDb: "w_fault_stale_mv", skipSourceMvRefresh: true }, ["data_parity_mismatch", "public.restore_mv_witness (contentHash):", '"rowCount":"2"'], "fault:stale-mv");
  assert(!staleMvErr.message.includes("rowCount,contentHash"), `[fault:stale-mv] expected equal rowCount and contentHash-only diff, got: ${staleMvErr.message}`);
  expectFault({ dstDb: "w_fault_db_acl", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_db_acl", "postgres", dstAdminPw)("GRANT CREATE ON DATABASE w_fault_db_acl TO anon; REVOKE CONNECT ON DATABASE w_fault_db_acl FROM PUBLIC;") }, ["parity_diff_failed (fault:db-acl:schema)", "ON DATABASE __DB__"], "fault:db-acl");
  expectFault({ dstDb: "w_fault_cleanup", injectRestoreFailure: true }, ["planted_restore_failure"], "fault:cleanup");
  assert(dstAdminRoot(`SELECT pg_has_role('postgres', ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)}, 'SET'), pg_has_role('postgres', ${quoteLit(DEFAULT_GUARDED_WRITER_ROLE)}, 'USAGE');`, { tuplesOnly: true }).trim() === "f|f", "[fault:cleanup] guarded role leaked");
  expectFault({ dstDb: "w_fault_extra_pol", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_extra_pol", "postgres", dstAdminPw)("CREATE POLICY openlup_bypass_extra_rogue ON public.clients FOR SELECT TO anon USING (true);") }, ["parity_diff_failed (fault:extra-policy:schema)", "openlup_bypass_extra_rogue"], "fault:extra-policy");
  expectFault({ dstDb: "w_fault_bypass_miss", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_bypass_miss", "postgres", dstAdminPw)("DELETE FROM openlup_admin.bypass_role WHERE role = 'service_role'::regrole;") }, ["data_parity_mismatch", "openlup_admin.bypass_role"], "fault:z5-bypass-missing");
  expectFault({ dstDb: "w_fault_bypass_extra", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_bypass_extra", "postgres", dstAdminPw)("INSERT INTO openlup_admin.bypass_role (role) VALUES ('anon'::regrole);") }, ["data_parity_mismatch", "openlup_admin.bypass_role"], "fault:z5-bypass-extra");
  expectFault({
    dstDb: "w_fault_rls_hash",
    injectTargetFaultAfterRestore: () => {
      const faultClient = createDockerPsqlClient({ container: dstContainer, database: "w_fault_rls_hash" });
      const fAdmin = (sql, opts = {}) => faultClient.exec({ user: "postgres", password: dstAdminPw, input: `${sql}${NL}`, ...opts });
      fAdmin("DROP POLICY openlup_bypass_postgres ON public.notification_recipients; DROP POLICY openlup_bypass_service_role ON public.notification_recipients;");
      assert(faultClient.execExpectFail({ user: "postgres", password: dstAdminPw, input: "SELECT openlup_admin.apply_bypass_policies(false);\n" }).output.includes("missing bypass policy"), "[fault:rls-hash] expected apply_bypass_policies(false) failure");
      assert(fAdmin("SELECT count(*) FROM public.notification_recipients;", { tuplesOnly: true }).trim() === "0", "[fault:rls-hash] expected restricted postgres to see 0 rows without bypass");
      assert(captureDataDigests(fAdmin, ["public"]).get("public.notification_recipients")?.rowCount === "2" && fAdmin("SELECT count(*) FROM public.notification_recipients;", { tuplesOnly: true }).trim() === "0", "[fault:rls-hash] expected AA1 digest to read all 2 rows and restore FORCE RLS");
    },
  }, ["parity_diff_failed", "openlup_bypass_postgres"], "fault:rls-hash");
  // Refusal boundaries: J1 non-empty target, rogue role, pgcrypto, wrong pg_trgm owner/schema, event trigger, delegated DB grant.
  dstBootRoot("CREATE DATABASE w_non_empty OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US';");
  dbExec(dstContainer, "w_non_empty", "postgres", dstAdminPw)("CREATE TABLE public.already_here (id int);");
  expectFault({ dstDb: "w_non_empty", preExistingTargetDb: true }, ["database_not_empty", "pg_class"], "fault:non-empty");
  dstBootRoot("DROP DATABASE w_non_empty WITH (FORCE);");
  srcBootRoot("CREATE ROLE rogue_witness_role NOLOGIN;");
  try { assert(captureError(() => preflightSourceDatabase(srcBoot, { allowedRoles: managedRoles, selectedSchemas: BASE_SELECTED_SCHEMAS }))?.message.includes("unmanaged_role: rogue_witness_role"), "[fault:rogue-role] missing refusal"); }
  finally { srcBootRoot("DROP ROLE rogue_witness_role;"); }
  for (const [dbName, setupSql, expectFrag] of [
    ["w_src_pgcrypto", "CREATE EXTENSION pgcrypto WITH SCHEMA public;", "disallowed_extension: pgcrypto"],
    ["w_src_trgm_owner", "CREATE EXTENSION pg_trgm WITH SCHEMA public;", "disallowed_extension: pg_trgm@public:ci_bootstrap"],
    ["w_src_trgm_schema", "CREATE SCHEMA bad_ext AUTHORIZATION postgres; SET ROLE postgres; CREATE EXTENSION pg_trgm WITH SCHEMA bad_ext;", "disallowed_extension: pg_trgm@bad_ext:postgres"],
    ["w_src_evt", "CREATE FUNCTION public.evt_noop() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END; $$; CREATE EVENT TRIGGER w_evt ON ddl_command_start EXECUTE FUNCTION public.evt_noop();", "event_trigger: w_evt"],
    ["w_src_delegated_grant", "SET ROLE postgres; GRANT CONNECT ON DATABASE w_src_delegated_grant TO anon WITH GRANT OPTION; SET ROLE anon; GRANT CONNECT ON DATABASE w_src_delegated_grant TO authenticated;", "delegated_database_grant: anon->authenticated:CONNECT"],
  ]) {
    srcBootRoot(`CREATE DATABASE ${quoteIdent(dbName)} OWNER "postgres" TEMPLATE template0 ENCODING 'UTF8';`);
    try {
      const fBoot = dbExec(srcContainer, dbName, "ci_bootstrap", srcBootPw); fBoot(setupSql);
      const err = captureError(() => preflightSourceDatabase(fBoot, { allowedRoles: managedRoles, selectedSchemas: BASE_SELECTED_SCHEMAS }));
      assert(err?.message.includes(expectFrag), `[fault:${dbName}] missing ${expectFrag}, got: ${err?.message}`);
    } finally { srcBootRoot(`DROP DATABASE IF EXISTS ${quoteIdent(dbName)} WITH (FORCE);`); }
  }

  // Adopter-role + T2/T4/T7 + U4/U5/V1/V2/W2 + X1-X5 + Y1-Y10 witnesses.
  const adopterRole = "adopter_owner", adopterPubCreate = "adopter_pub_create", adopterPubNoCreate = "adopter_pub_nocreate", adopterReader = "adopter_reader", adopterMember = "adopter_member";
  const adopterWitnessRoles = [adopterRole, adopterPubCreate, adopterPubNoCreate, adopterReader, adopterMember];
  srcBootRoot("CREATE DATABASE w_adopter_src OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '';");
  try {
    dbExec(srcContainer, "w_adopter_src", "postgres", srcAdminPw)([
      `CREATE ROLE ${quoteIdent(adopterRole)} NOLOGIN NOINHERIT CONNECTION LIMIT 5; ALTER ROLE ${quoteIdent(adopterRole)} SET statement_timeout = '12s'; COMMENT ON ROLE ${quoteIdent(adopterRole)} IS 'adopter owner role comment';`,
      `CREATE ROLE ${quoteIdent(adopterPubCreate)} NOLOGIN NOINHERIT; CREATE ROLE ${quoteIdent(adopterPubNoCreate)} NOLOGIN NOINHERIT; CREATE ROLE ${quoteIdent(adopterReader)} NOLOGIN NOINHERIT; CREATE ROLE ${quoteIdent(adopterMember)} NOLOGIN NOINHERIT;`,
      `ALTER DATABASE w_adopter_src SET search_path TO '"$user"', 'public'; ALTER ROLE ${quoteIdent(adopterRole)} IN DATABASE w_adopter_src SET statement_timeout = '11s'; COMMENT ON DATABASE w_adopter_src IS 'adopter source database comment';`,
      `REVOKE CONNECT,TEMPORARY ON DATABASE w_adopter_src FROM PUBLIC; GRANT CONNECT ON DATABASE w_adopter_src TO ${quoteIdent(adopterRole)};`,
      "CREATE EXTENSION pg_trgm WITH SCHEMA public VERSION '1.5'; COMMENT ON EXTENSION pg_trgm IS 'adopter custom pg_trgm comment';", blocks["bootstrap-roles"],
      "REVOKE CREATE ON DATABASE w_adopter_src FROM supabase_auth_admin;",
      `GRANT ${quoteIdent(adopterReader)} TO "supabase_auth_admin" WITH ADMIN OPTION, INHERIT FALSE, SET FALSE GRANTED BY "postgres"; SET ROLE "supabase_auth_admin"; GRANT ${quoteIdent(adopterReader)} TO ${quoteIdent(adopterMember)} WITH INHERIT FALSE, SET TRUE GRANTED BY "supabase_auth_admin"; RESET ROLE;`,
      `GRANT ${adopterWitnessRoles.map(quoteIdent).join(", ")} TO "postgres" WITH ADMIN FALSE, SET TRUE, INHERIT TRUE; GRANT CREATE ON SCHEMA public TO ${quoteIdent(adopterPubCreate)}, ${quoteIdent(adopterPubNoCreate)};`,
      `CREATE SCHEMA adopter_app AUTHORIZATION ${quoteIdent(adopterRole)}; CREATE SCHEMA "adopter app" AUTHORIZATION ${quoteIdent(adopterRole)}; COMMENT ON SCHEMA "adopter app" IS 'spaced adopter schema';`,
      `CREATE SCHEMA "shared space" AUTHORIZATION postgres; COMMENT ON SCHEMA "shared space" IS 'postgres-owned spaced schema'; CREATE SCHEMA private AUTHORIZATION postgres; COMMENT ON SCHEMA private IS 'postgres-owned private schema'; CREATE SCHEMA "order" AUTHORIZATION postgres; COMMENT ON SCHEMA "order" IS 'reserved-word schema'; GRANT USAGE, CREATE ON SCHEMA "shared space", private, "order" TO ${quoteIdent(adopterRole)};`,
      "CREATE TABLE private.pg_forced_rows (id integer PRIMARY KEY, visible boolean NOT NULL, secret text NOT NULL); INSERT INTO private.pg_forced_rows VALUES (1, true, 'shown'), (2, false, 'hidden'); ALTER TABLE private.pg_forced_rows ENABLE ROW LEVEL SECURITY; ALTER TABLE private.pg_forced_rows FORCE ROW LEVEL SECURITY; CREATE POLICY only_visible ON private.pg_forced_rows FOR SELECT USING (visible);",
      `SET ROLE ${quoteIdent(adopterRole)}; GRANT USAGE, CREATE ON SCHEMA adopter_app TO ${quoteIdent(adopterPubNoCreate)}; CREATE TABLE adopter_app.widgets (id integer PRIMARY KEY, name text NOT NULL); INSERT INTO adopter_app.widgets VALUES (1, 'sprocket');`,
      `CREATE TABLE adopter_app.inh_parent (id integer PRIMARY KEY); INSERT INTO adopter_app.inh_parent VALUES (1); CREATE TABLE adopter_app.inh_child () INHERITS (adopter_app.inh_parent); INSERT INTO adopter_app.inh_child VALUES (2);`,
      `CREATE TABLE adopter_app."pipe|widget" (id integer PRIMARY KEY, t text NOT NULL, x text NOT NULL, note text NOT NULL, val double precision NOT NULL); INSERT INTO adopter_app."pipe|widget" VALUES (1, 'same_t', 'same_x', 'has|pipe', 1.0);`,
      `CREATE TABLE "adopter app".spaced_items (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO "adopter app".spaced_items VALUES (1, 'spaced'); CREATE TABLE "shared space".adopter_items (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO "shared space".adopter_items VALUES (1, 'pg-spaced'); CREATE TABLE private.adopter_private_rows (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO private.adopter_private_rows VALUES (1, 'pg-private'); CREATE TABLE "order".reserved_items (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO "order".reserved_items VALUES (1, 'reserved');`,
      `SET ROLE ${quoteIdent(adopterPubCreate)}; CREATE TABLE public.adopter_rows (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO public.adopter_rows VALUES (1, 'with-create'); ALTER TABLE public.adopter_rows ENABLE ROW LEVEL SECURITY; ALTER TABLE public.adopter_rows FORCE ROW LEVEL SECURITY;`,
      `SET ROLE ${quoteIdent(adopterPubNoCreate)}; CREATE TABLE public.adopter_nocreate_rows (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO public.adopter_nocreate_rows VALUES (1, 'without-create'); CREATE TABLE adopter_app.cross_owner_rows (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO adopter_app.cross_owner_rows VALUES (1, 'cross-owner');`,
      `SET ROLE ${quoteIdent(adopterRole)}; REVOKE CREATE ON SCHEMA adopter_app FROM ${quoteIdent(adopterPubNoCreate)}; RESET ROLE; REVOKE CREATE ON SCHEMA public FROM ${quoteIdent(adopterPubNoCreate)}; REVOKE CREATE ON SCHEMA "shared space", private, "order" FROM ${quoteIdent(adopterRole)}; REVOKE ${adopterWitnessRoles.map(quoteIdent).join(", ")} FROM "postgres";`,
    ].join(NL));
    const srcAdopterBoot = dbExec(srcContainer, "w_adopter_src", "ci_bootstrap", srcBootPw);
    const srcAppDigests = captureDataDigests(srcAdopterBoot, ["adopter_app"]);
    assert(srcAppDigests.get("adopter_app.inh_parent")?.rowCount === "1", "[witness:y3] FROM ONLY must exclude child rows from parent digest");
    const hBefore = srcAppDigests.get('adopter_app."pipe|widget"')?.contentHash;
    srcAdopterBoot(`UPDATE adopter_app."pipe|widget" SET note = 'changed|pipe' WHERE id = 1;`);
    const hAfterNote = captureDataDigests(srcAdopterBoot, ["adopter_app"]).get('adopter_app."pipe|widget"')?.contentHash;
    assert(hAfterNote !== hBefore, "[witness:u4] ROW(x.*) digest must include non-t/x columns");
    srcAdopterBoot(`UPDATE adopter_app."pipe|widget" SET val = 1.0000000000000002 WHERE id = 1;`);
    assert(captureDataDigests(srcAdopterBoot, ["adopter_app"]).get('adopter_app."pipe|widget"')?.contentHash !== hAfterNote, "[witness:x1] extra_float_digits=3 must distinguish 1.0 vs 1.0000000000000002");
    const adopterAllowed = buildManagedRoleSet({ adopterRoles: [...cliOpts.adopterRoles, ...adopterWitnessRoles] });
    restoreAndVerifyDatabase({ ...baseArgs, srcDb: "w_adopter_src", ...sqlOnly, dstDb: "w_adopter_dst", allowedRoles: adopterAllowed, adopterRoles: [...cliOpts.adopterRoles, ...adopterWitnessRoles], extraSchemas: ["adopter_app", "adopter app", "shared space", "order"], label: "witness:adopter-role" });
    const dstAdopterClient = createDockerPsqlClient({ container: dstContainer, database: "w_adopter_dst" });
    const dstAdopterAdmin = (sql, opts = {}) => dstAdopterClient.exec({ user: "postgres", password: dstAdminPw, input: `${sql}${NL}`, ...opts });
    assert(dstAdopterAdmin(`SELECT has_schema_privilege(${quoteLit(adopterPubCreate)}, 'public', 'CREATE'), has_schema_privilege(${quoteLit(adopterPubNoCreate)}, 'public', 'CREATE'), has_schema_privilege(${quoteLit(adopterRole)}, 'shared space', 'CREATE'), has_schema_privilege(${quoteLit(adopterRole)}, 'private', 'CREATE'), has_schema_privilege(${quoteLit(adopterRole)}, 'order', 'CREATE'), has_schema_privilege(${quoteLit(adopterPubNoCreate)}, 'adopter_app', 'CREATE'), pg_has_role(${quoteLit(adopterMember)}, ${quoteLit(adopterReader)}, 'SET'), pg_has_role(${quoteLit(adopterMember)}, ${quoteLit(adopterReader)}, 'USAGE'), pg_catalog.shobj_description((SELECT oid FROM pg_catalog.pg_database WHERE datname = 'w_adopter_dst'), 'pg_database'), pg_catalog.shobj_description((SELECT oid FROM pg_catalog.pg_roles WHERE rolname = ${quoteLit(adopterRole)}), 'pg_authid'), pg_catalog.obj_description((SELECT oid FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'), 'pg_extension'), (SELECT extversion FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'), (SELECT daticurules = '' FROM pg_catalog.pg_database WHERE datname = 'w_adopter_dst'), (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'public.adopter_rows'::regclass), has_database_privilege('supabase_auth_admin', 'w_adopter_dst', 'CREATE'), (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'private.pg_forced_rows'::regclass), (SELECT count(*) FROM private.pg_forced_rows);`, { tuplesOnly: true }).trim() === "t|f|f|f|f|f|t|f|adopter source database comment|adopter owner role comment|adopter custom pg_trgm comment|1.5|t|t|f|t|1", "[witness:v1-aa1] unexpected post-restore privileges, comments, pg_trgm version, ICU_RULES, forced RLS, or DB ACL");
    assert(dstAdopterClient.execExpectFail({ user: "postgres", password: dstAdminPw, input: 'SELECT 1 FROM "adopter app".spaced_items;\n' }).output.includes("permission denied"), "[witness:x4] postgres must not read adopter-owned table after envelope revocation");
    assert(captureError(() => runPgDump(dstContainer, { database: "w_adopter_dst", user: "postgres", password: dstAdminPw, args: ["--schema-only", '--schema="adopter app"'] }))?.message.includes("permission denied"), "[witness:y7] pg_dump as postgres must fail on adopter schema after envelope revocation");
    dstBootRoot(`DROP DATABASE IF EXISTS w_adopter_dst WITH (FORCE); DROP ROLE IF EXISTS ${adopterWitnessRoles.map(quoteIdent).join(", ")};`);
    expectFault({ srcDb: "w_adopter_src", ...sqlOnly, dstDb: "w_fault_priv_forced", allowedRoles: adopterAllowed, adopterRoles: [...cliOpts.adopterRoles, ...adopterWitnessRoles], extraSchemas: ["adopter_app", "adopter app", "shared space", "order"], injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_priv_forced", "ci_bootstrap", dstBootPw)("INSERT INTO private.pg_forced_rows VALUES (3, false, 'planted-hidden');") }, ["data_parity_mismatch", "private.pg_forced_rows", '"rowCount":"2"', '"rowCount":"3"'], "fault:aa1-private-forced");
    dstBootRoot(`DROP ROLE IF EXISTS ${adopterWitnessRoles.map(quoteIdent).join(", ")};`);
    expectFault({ srcDb: "w_adopter_src", ...sqlOnly, dstDb: "w_fault_ext_ver", allowedRoles: adopterAllowed, adopterRoles: [...cliOpts.adopterRoles, ...adopterWitnessRoles], extraSchemas: ["adopter_app", "adopter app", "shared space", "order"], injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_fault_ext_ver", "postgres", dstAdminPw)("ALTER EXTENSION pg_trgm UPDATE TO '1.6';") }, ["restore_extension_parity_mismatch", "pg_trgm: source=1.5@public vs target=1.6@public"], "fault:z4-ext-version");
    dstBootRoot(`DROP ROLE IF EXISTS ${adopterWitnessRoles.map(quoteIdent).join(", ")};`);

    // Pre-write refusal witnesses (X2, T4, Y3, Y8, Y10, Z1, Z4, AA1) against untouched empty target DB.
    dstBootRoot("CREATE DATABASE w_t4_untouched OWNER postgres TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER 'icu' ICU_LOCALE 'en-US' ICU_RULES '';");
    try {
      const assertUntouched = (tag) => {
        assert(dbExec(dstContainer, "w_t4_untouched", "postgres", dstAdminPw)(EMPTY_DATABASE_CHECK_SQL, { tuplesOnly: true }).trim() === "", `[${tag}] target DB was modified before refusal`);
        assert(dstBootRoot(`SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLit(adopterRole)});`, { tuplesOnly: true }).trim() === "f", `[${tag}] target cluster role created before refusal`);
      };
      const adopterPreWriteOpts = { srcDb: "w_adopter_src", ...sqlOnly, dstDb: "w_t4_untouched", preExistingTargetDb: true, allowedRoles: adopterAllowed, adopterRoles: [...cliOpts.adopterRoles, ...adopterWitnessRoles], extraSchemas: ["adopter_app"] };
      const srcAdopterAdmin = dbExec(srcContainer, "w_adopter_src", "postgres", srcAdminPw);
      expectFault({ ...adopterPreWriteOpts, targetAvailableExtVersionsOverride: ["1.6"] }, ["restore_extension_version_unavailable", "pg_trgm version 1.5"], "fault:z4-ext-unavail");
      assertUntouched("fault:z4-ext-unavail");
      for (const [tag, setup, cleanup, frags, runAsBoot] of [
        ["fault:z1-shdepend-policy", "CREATE ROLE w_unlisted_pol_su SUPERUSER NOLOGIN; CREATE POLICY w_unlisted_pol ON adopter_app.widgets TO w_unlisted_pol_su USING (true);", "DROP POLICY w_unlisted_pol ON adopter_app.widgets; DROP ROLE w_unlisted_pol_su;", ["restore_preflight_refused", "unlisted_shdepend_role", "w_unlisted_pol_su:pg_policy:r"], true],
        ["fault:x2-db-acl-grantee", "GRANT CONNECT ON DATABASE w_adopter_src TO ci_bootstrap;", "REVOKE CONNECT ON DATABASE w_adopter_src FROM ci_bootstrap;", ["restore_preflight_refused", "unlisted_database_acl_role", "ci_bootstrap", "CONNECT"], false],
        ["fault:y3-cross-inherit", "CREATE SCHEMA w_unselected_inh; CREATE TABLE w_unselected_inh.inh_cross () INHERITS (adopter_app.inh_parent); CREATE TABLE w_unselected_inh.part_p (id int) PARTITION BY RANGE (id); CREATE TABLE adopter_app.part_c PARTITION OF w_unselected_inh.part_p FOR VALUES FROM (1) TO (10);", "DROP TABLE adopter_app.part_c; DROP SCHEMA w_unselected_inh CASCADE;", ["restore_preflight_refused", "cross_selection_inherit", "adopter_app.inh_parent->w_unselected_inh.inh_cross", "w_unselected_inh.part_p->adopter_app.part_c"], true],
        ["fault:y8-admin-member", `GRANT ${quoteIdent(adopterRole)} TO "postgres" WITH INHERIT FALSE, SET TRUE;`, `REVOKE ${quoteIdent(adopterRole)} FROM "postgres" GRANTED BY "postgres";`, ["restore_preflight_refused", "preexisting_admin_membership", `${adopterRole}->postgres (outside this recipe)`], false],
        ["fault:y10-unlisted-endpoint", `GRANT ${quoteIdent(adopterRole)} TO ci_bootstrap;`, `REVOKE ${quoteIdent(adopterRole)} FROM ci_bootstrap;`, ["restore_preflight_refused", "unlisted_membership_endpoint", `${adopterRole}->ci_bootstrap`], true],
        ["fault:t4-acl-grantee", "GRANT SELECT ON TABLE adopter_app.widgets TO ci_bootstrap;", "REVOKE SELECT ON TABLE adopter_app.widgets FROM ci_bootstrap;", ["restore_archive_unlisted_roles", "ci_bootstrap"], true],
        ["fault:aa1-unassumable-forced", "CREATE TABLE public.unassumable_forced (id integer PRIMARY KEY); ALTER TABLE public.unassumable_forced OWNER TO openlup_mcp_reader; ALTER TABLE public.unassumable_forced ENABLE ROW LEVEL SECURITY; ALTER TABLE public.unassumable_forced FORCE ROW LEVEL SECURITY;", "DROP TABLE public.unassumable_forced;", ["restore_forced_rls_owner_unassumable", "public.unassumable_forced (owner: openlup_mcp_reader)"], true],
      ]) {
        (runAsBoot ? srcAdopterBoot : srcAdopterAdmin)(setup);
        try { expectFault(adopterPreWriteOpts, frags, tag); assertUntouched(tag); }
        finally { (runAsBoot ? srcAdopterBoot : srcAdopterAdmin)(cleanup); }
      }
    } finally { dstBootRoot("DROP DATABASE IF EXISTS w_t4_untouched WITH (FORCE);"); }
  } finally { srcBootRoot(`DROP DATABASE IF EXISTS w_adopter_src WITH (FORCE); DROP ROLE IF EXISTS ${adopterWitnessRoles.map(quoteIdent).join(", ")};`); }

  // Z2 (+ Z3 NULL locale/collversion) live witness: LATIN1 fixture whose comments differ only in a non-ASCII character (café vs cafè).
  srcBootRoot("CREATE DATABASE w_latin1_src OWNER postgres TEMPLATE template0 ENCODING 'LATIN1' LOCALE_PROVIDER 'libc' LC_COLLATE 'C' LC_CTYPE 'C';");
  try {
    dbExec(srcContainer, "w_latin1_src", "postgres", srcAdminPw)([blocks["bootstrap-roles"], "CREATE TABLE public.latin1_items (id integer PRIMARY KEY, label text NOT NULL); INSERT INTO public.latin1_items VALUES (1, E'caf\\xe9'); COMMENT ON TABLE public.latin1_items IS E'caf\\xe9';"].join(NL));
    restoreAndVerifyDatabase({ ...baseArgs, srcDb: "w_latin1_src", ...sqlOnly, dstDb: "w_latin1_dst", label: "witness:z2-latin1" });
    dstBootRoot("DROP DATABASE IF EXISTS w_latin1_dst WITH (FORCE);");
    expectFault({ srcDb: "w_latin1_src", ...sqlOnly, dstDb: "w_latin1_fault", injectTargetFaultAfterRestore: () => dbExec(dstContainer, "w_latin1_fault", "postgres", dstAdminPw)("COMMENT ON TABLE public.latin1_items IS E'caf\\xe8';") }, ["parity_diff_failed (fault:z2-latin1-comment:schema)", "café", "cafè"], "fault:z2-latin1-comment");
  } finally { srcBootRoot("DROP DATABASE IF EXISTS w_latin1_src WITH (FORCE);"); }
  console.log(`[restore] All planted-fault, refusal, and adopter-role witnesses passed (${elapsed()})`);
}

async function runSuppliedDatabaseMode(ctx, parsed, deps) {
  const { runToken, postgresImage, labels, tracker, elapsed, runSubprocess = run } = ctx;
  const { secrets } = parsed;
  const useHostNetworking = parsed.isLoopback && processPlatform === "linux";
  const containerDbHost = parsed.isLoopback && !useHostNetworking ? "host.docker.internal" : parsed.host;
  const clientContainer = `openlup-managed-services-psql-${runToken}`;
  const [authenticatorPassword, authAdminPassword, jwtSecret] = [randomHex(), randomHex(), randomHex(32)];
  const userPassword = `Witness-${randomHex(12)}!1`;

  let networkArgs;
  if (useHostNetworking) {
    networkArgs = ["--network", "host"];
  } else {
    const network = `openlup-managed-services-supplied-${runToken}`;
    must("docker", ["network", "create", network], {}, secrets, { suppliedMode: true, step: "docker network creation", runSubprocess });
    tracker.trackNetwork(network);
    networkArgs = ["--network", network, ...(parsed.isLoopback ? ["--add-host=host.docker.internal:host-gateway"] : [])];
  }

  tracker.trackContainer(clientContainer);
  must(
    "docker",
    ["run", "-d", "--name", clientContainer, "--pull=never", ...labels, "--tmpfs", "/var/lib/postgresql/data", ...networkArgs, "--entrypoint", "sleep", postgresImage, "infinity"],
    {},
    secrets,
    { suppliedMode: true, step: "psql client container start", runSubprocess },
  );
  assertNoVolumeMounts(clientContainer, "supplied psql client", { suppliedMode: true, step: "psql client container inspection", runSubprocess });

  const db = createDockerPsqlClient({
    container: clientContainer,
    host: containerDbHost,
    port: parsed.port,
    database: parsed.database,
    searchParams: parsed.searchParams,
    secrets,
    suppliedMode: true,
    runSubprocess,
  });

  // SM1/SM2/SM3/J1: BEFORE resolving/pulling Auth or PostgREST and BEFORE installing pg_trgm or creating any role:
  // 1) refuse non-empty DB, 2) refuse existing managed cluster roles, 3) verify administrator role attributes.
  const existingCatalogues = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL, step: "emptiness check" }).trim().split(NL).filter(Boolean);
  if (existingCatalogues.length > 0) {
    const message = `database_not_empty: refused --database-url because database already contains user objects in catalogues (${existingCatalogues.join(", ")}); the mode needs a fresh, disposable instance`;
    if (existingCatalogues.every((catalogue) => EMPTY_DATABASE_CATALOGUE_SET.has(catalogue))) {
      throw new SuppliedFixedDiagnosticError(message);
    }
    throw new Error(redactSensitiveText(message, secrets));
  }
  const existingRoles = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: EXISTING_MANAGED_ROLES_CHECK_SQL, step: "existing cluster roles check" }).trim().split(NL).filter(Boolean);
  if (existingRoles.length > 0) {
    const message = `cluster_roles_exist: refused --database-url because managed roles already exist in this cluster (${existingRoles.join(", ")}); the mode needs a fresh, disposable instance`;
    if (existingRoles.every((role) => MANAGED_CLUSTER_ROLE_SET.has(role))) {
      throw new SuppliedFixedDiagnosticError(message);
    }
    throw new Error(redactSensitiveText(message, secrets));
  }
  const adminRoleCheck = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: ADMIN_ROLE_ATTRIBUTES_CHECK_SQL, step: "administrator role attributes check" }).trim();
  assertSuppliedAdminRole(adminRoleCheck);
  console.log(`[supplied] Emptiness, fresh-cluster role, and administrator-attribute checks passed before any change (${elapsed()})`);

  // SM1: Resolve and pull Auth + PostgREST only after emptiness, cluster-role, and administrator checks pass.
  const [authPin, postgrestPin] = [deps.readCiImage("managed-services-auth"), deps.readCiImage("managed-services-postgrest")];
  const [authImage, postgrestImage] = await Promise.all([
    pullImageForSuppliedMode(deps.pullWithRetry, authPin, "auth image pull", deps.imageIo),
    pullImageForSuppliedMode(deps.pullWithRetry, postgrestPin, "postgrest image pull", deps.imageIo),
  ]);
  const rawMigrations = deps.readManagedMigrationChain(root, { suppliedMode: true, runSubprocess });
  const { migrations, adaptation } = ctx.providerProfile === "cloudsql"
    ? applyProviderProfileToMigrations(rawMigrations, ctx.providerProfile)
    : { migrations: rawMigrations, adaptation: null };
  const fullCtx = {
    ...ctx,
    blocks: deps.readGuideSqlBlocks(root, ALL_GUIDE_SQL_BLOCKS),
    migrations,
    adaptation,
    authPin,
    authImage,
    postgrestPin,
    postgrestImage,
  };

  db.exec({ user: parsed.user, password: parsed.password, input: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;${NL}`, step: "pg_trgm extension installation" });
  const installedPgTrgmSchema = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: PG_TRGM_SCHEMA_SQL, step: "pg_trgm schema verification" }).trim();
  assert(installedPgTrgmSchema === "public", `pg_trgm_wrong_schema: expected pg_trgm extnamespace public after creation, got ${installedPgTrgmSchema || "<missing>"}`, secrets);
  console.log(`[supplied] pg_trgm verified in public; postgres flags f|f|f|t|t verified (${elapsed()})`);

  const uriBase = { host: containerDbHost, port: parsed.port, database: parsed.database, searchParams: parsed.searchParams };
  await replayChainAndVerify(fullCtx, {
    label: "supplied",
    db,
    adminUser: parsed.user,
    adminPassword: parsed.password,
    authMigrateContainer: `openlup-managed-services-auth-migrate-${runToken}`,
    authContainer: `openlup-managed-services-auth-${runToken}`,
    pgrstContainer: `openlup-managed-services-rest-${runToken}`,
    authDbUrl: buildPostgresUri({ ...uriBase, user: "supabase_auth_admin", password: authAdminPassword, extraParams: { search_path: "auth" } }),
    pgrstDbUri: buildPostgresUri({ ...uriBase, user: "authenticator", password: authenticatorPassword }),
    authenticatorPassword,
    authAdminPassword,
    jwtSecret,
    userPassword,
    networkArgs,
    useHostNetworking,
    secrets,
  });
}

export function attachManagedServiceCleanup(tracker, suppliedMode = false, secrets = []) {
  const onSignal = (signal) => {
    const errors = tracker.cleanup();
    if (errors.length) {
      const summary = suppliedMode ? errors.join(NL) : redactSensitiveText(errors.join(NL), secrets);
      console.error(`Owned resource cleanup failed on ${signal}:${NL}${summary}`);
    }
    detach();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  const detach = () => {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  return detach;
}

// Operator checks read live catalogues through password-free libpq service selectors (credentials stay in a
// protected PGPASSFILE) and report fixed diagnostics without subprocess output, connection strings or credentials.
const OPERATOR_CHECKS = new Set(["database-properties", "auth-ledger"]);
const OPERATOR_SERVICE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/u;
const OPERATOR_FLAGS = Object.freeze({ "--check": "check", "--source-service": "sourceService", "--target-service": "targetService", "--collation-version-delta": "collationVersionDelta", "--admitted": "admitted", "--allow-pending": "allowPending" });
export const isOperatorCheck = (argv) => argv.some((arg) => arg === "--check" || arg.startsWith("--check="));
export function parseOperatorCheckArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i], eq = arg.indexOf("="), flag = eq === -1 ? arg : arg.slice(0, eq), key = OPERATOR_FLAGS[flag];
    if (!key) throw new Error("cli_invalid: unknown operator check option");
    if (Object.hasOwn(opts, key)) throw new Error(`duplicate ${flag} option`);
    if (key === "allowPending") { if (eq !== -1) throw new Error("cli_invalid: --allow-pending takes no value"); opts[key] = true; continue; }
    const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
    if (value === undefined || (eq === -1 && value.startsWith("--")) || (value === "" && key !== "collationVersionDelta")) throw new Error(`missing value for ${flag}`);
    opts[key] = value;
  }
  if (!OPERATOR_CHECKS.has(opts.check)) throw new Error("cli_invalid: unsupported --check value");
  for (const key of ["sourceService", "targetService"]) if (opts[key] !== undefined && !OPERATOR_SERVICE_NAME.test(opts[key])) throw new Error("cli_invalid: invalid libpq service name");
  if (opts.check === "auth-ledger") {
    // One service per auth-ledger check: the fenced source before and after capture, or the restored target around Auth startup.
    if (Boolean(opts.sourceService) === Boolean(opts.targetService) || opts.collationVersionDelta !== undefined) throw new Error("cli_invalid: --check=auth-ledger takes exactly one of --source-service or --target-service");
    if (opts.targetService && !opts.admitted) throw new Error("cli_invalid: a target auth-ledger check needs --admitted");
    if (opts.allowPending && !opts.targetService) throw new Error("cli_invalid: --allow-pending applies only to a target auth-ledger check");
  } else {
    if (!opts.sourceService) throw new Error("cli_invalid: --source-service is required");
    if (opts.admitted && !opts.targetService) throw new Error("cli_invalid: --admitted needs --target-service");
    if (opts.allowPending) throw new Error("cli_invalid: --allow-pending applies only to --check=auth-ledger");
  }
  return { check: opts.check, sourceService: opts.sourceService ?? null, targetService: opts.targetService ?? null, collationVersionDelta: opts.collationVersionDelta ?? null, admitted: opts.admitted ?? null, allowPending: Boolean(opts.allowPending) };
}
const OPERATOR_PASSWORD_OVERRIDES = ["PGPASSWORD", "PGSERVICEFILE"];
// Credentials come only from a regular PGPASSFILE with mode 0600; inherited password and service-file overrides are cleared for the child.
export function operatorClientEnv(env = processEnvironment, statFile = lstatSync) {
  let stat = null;
  try { stat = env.PGPASSFILE ? statFile(env.PGPASSFILE) : null; } catch { stat = null; }
  if (!stat?.isFile() || (stat.mode & 0o777) !== 0o600) throw new Error("restore_passfile_invalid: PGPASSFILE must name a regular file with mode 0600");
  return Object.fromEntries(Object.entries(env).filter(([key]) => !OPERATOR_PASSWORD_OVERRIDES.includes(key)));
}
// A session-mode pooler can drop libpq startup options (PGOPTIONS or a service's options=). Every tool session
// therefore sets its own read-only and row-security values, then reads them back before any other statement.
export const sessionGuardSql = (readOnly = true) => `SET default_transaction_read_only = ${readOnly ? "on" : "off"};${NL}SET row_security = off;${NL}SELECT pg_catalog.json_build_object('defaultReadOnly', pg_catalog.current_setting('default_transaction_read_only'), 'readOnly', pg_catalog.current_setting('transaction_read_only'), 'rowSecurity', pg_catalog.current_setting('row_security'))::text;${NL}`;
export function isGuardedSession(line, readOnly = true) {
  let observed = null;
  try { observed = JSON.parse(String(line)); } catch { return false; }
  const expected = readOnly ? "on" : "off";
  return observed?.defaultReadOnly === expected && observed.readOnly === expected && observed.rowSecurity === "off";
}
export const SESSION_GUARD_REFUSAL = "restore_session_not_read_only: the connection did not keep default_transaction_read_only=on and row_security=off; connect directly or through a session-mode pooler that keeps session settings";
export function readOperatorService(service, sql, failure, { runSubprocess = run, env }) {
  const result = runSubprocess("psql", ["-X", "-w", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", `service=${service}`], { input: `${sessionGuardSql()}${sql}`, env });
  if (!result || result.error || result.status !== 0) throw new Error(`${failure} (${Number.isInteger(result?.status) ? `exit ${result.status}` : "exit unknown"})`);
  const [guard, ...rest] = String(result.stdout ?? "").split(NL);
  if (!isGuardedSession(guard)) throw new Error(SESSION_GUARD_REFUSAL);
  return rest.join(NL);
}
const readEvidenceFile = (path, readFile, failure) => { try { return JSON.parse(readFile(path, "utf8")); } catch { throw new Error(`${failure}: admitted evidence file unreadable`); } };
function checkDatabaseProperties(opts, { readFile, client }) {
  parseCollationVersionDelta(opts.collationVersionDelta);
  const admitted = opts.admitted ? readEvidenceFile(opts.admitted, readFile, "restore_db_observation_invalid") : null;
  if (admitted && (admitted.check !== "database-properties" || !admitted.target || admitted.collationVersionDelta !== opts.collationVersionDelta)) {
    throw new Error("restore_db_collation_observation_changed: admitted evidence does not match this check or declaration");
  }
  const observeSide = (service, side) => parseDatabaseObservation(readOperatorService(service, DB_PROPERTIES_SQL, `restore_db_observation_invalid: ${side} observation read failed`, client), side);
  const source = observeSide(opts.sourceService, "source"), target = opts.targetService ? observeSide(opts.targetService, "target") : null;
  if (admitted) { assertDatabaseObservationUnchanged(admitted.source, source, "source"); assertDatabaseObservationUnchanged(admitted.target, target, "target"); }
  assertDatabaseObservation(source, "source");
  if (opts.targetService) assertMatchingDatabaseProperties(source, target, { collationVersionDelta: opts.collationVersionDelta });
  else {
    const delta = parseCollationVersionDelta(opts.collationVersionDelta);
    if (delta && source.datcollversion !== delta.source) throw new Error(`restore_db_collation_delta_mismatch: declared source ${delta.source} vs observed source=${fmtDbValue(source.datcollversion)}`);
  }
  return { check: "database-properties", source, target, collationVersionDelta: opts.collationVersionDelta, verdict: "admitted" };
}
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function checkAuthLedger(opts, { readFile, readPin, client }) {
  const pin = readPin("managed-services-auth"), inventory = [...validateAuthInventory(pin)];
  const side = opts.sourceService ? "source" : "target", service = opts.sourceService ?? opts.targetService;
  let admitted = null;
  if (opts.admitted) {
    // Saved evidence binds the exact pin inventory, the source service and its connection; head and pending are recomputed, never trusted.
    const saved = readEvidenceFile(opts.admitted, readFile, "restore_auth_source_changed");
    const changed = () => new Error("restore_auth_source_changed: the admitted evidence is inconsistent or names another Auth pin, inventory or source; take a fresh fenced read");
    let ledger = null, compat = null;
    try {
      ledger = parseAuthLedger(JSON.stringify({ rows: Object.entries(saved?.ledger?.digests ?? {}).map(([version, digest]) => ({ version, digest })), otherSessions: 0, connection: saved?.connection }));
      compat = assertAuthLedgerCompatibility({ pin, sourceVersions: ledger.versions });
    } catch { throw changed(); }
    if (saved.check !== "auth-ledger" || !sameJson(saved.pin, { tag: pin.tag, digest: pin.digest, inventory }) || !sameJson(saved.ledger.versions, ledger.versions) || saved.head !== compat.head || !sameJson(saved.pending, compat.pending) || !OPERATOR_SERVICE_NAME.test(saved.sourceService ?? "")) throw changed();
    if (side === "source" && saved.sourceService !== service) throw changed();
    admitted = { ledger, compat, sourceService: saved.sourceService };
  }
  const ledger = parseAuthLedger(readOperatorService(service, AUTH_LEDGER_SQL, `restore_auth_ledger_unavailable: ${side} ledger read failed`, client));
  if (side === "source") assertSourceFenced(ledger);
  const pinOut = { tag: pin.tag, digest: pin.digest, inventory }, ledgerOut = { versions: ledger.versions, digests: ledger.digests };
  if (admitted) {
    if (side === "source" && !sameJson(admitted.ledger.connection, ledger.connection)) throw new Error("restore_auth_source_changed: the source connection differs from the admitted read; capture again through one fixed service");
    const diffs = diffAuthLedger(admitted.ledger, ledger, opts.allowPending ? admitted.compat.pending : []);
    if (diffs.length) throw new Error(side === "source" ? `restore_auth_source_changed: the source ledger changed since the admitted read (${diffs.join(", ")}); capture again under one continuous fence` : `restore_auth_target_ledger_mismatch: ${diffs.join(", ")}`);
    return { check: "auth-ledger", pin: pinOut, sourceService: admitted.sourceService, connection: admitted.ledger.connection, head: admitted.compat.head, pending: admitted.compat.pending, ledger: ledgerOut, verdict: opts.allowPending ? "admitted-after-auth-start" : "unchanged" };
  }
  const { head, pending } = assertAuthLedgerCompatibility({ pin, sourceVersions: ledger.versions });
  return { check: "auth-ledger", pin: pinOut, sourceService: service, connection: ledger.connection, head, pending, ledger: ledgerOut, verdict: "admitted" };
}
export function runOperatorCheck(argv, { runSubprocess = run, readFile = readFileSync, readPin = readCiImage, env = processEnvironment, statFile = lstatSync, writeOut = (text) => process.stdout.write(text) } = {}) {
  const opts = parseOperatorCheckArgs(argv);
  const client = { runSubprocess, env: operatorClientEnv(env, statFile) };
  const evidence = opts.check === "auth-ledger" ? checkAuthLedger(opts, { readFile, readPin, client }) : checkDatabaseProperties(opts, { readFile, client });
  writeOut(`${JSON.stringify(evidence, null, 2)}${NL}`);
  return evidence;
}

export async function main(argv = process.argv.slice(2), depsOverrides = {}) {
  if (isOperatorCheck(argv)) return runOperatorCheck(argv, depsOverrides);
  if (argv.some((arg) => arg === "--restore" || arg.startsWith("--restore="))) {
    const { runFencedRestore } = await import("./managed-restore.mjs");
    return runFencedRestore(argv, depsOverrides.fencedRestore);
  }
  const hasLegs = argv.some((arg) => arg === "--legs" || arg.startsWith("--legs="));
  const explicitLegs = hasLegs ? parseManagedServicesLegs(argv, processEnvironment) : null;
  const { databaseUrl, adopterRoles, providerProfile } = parseCliArgs(stripLegsArg(argv));
  const parsedDb = databaseUrl ? parseDatabaseUrl(databaseUrl) : null;
  const secrets = parsedDb ? parsedDb.secrets : [];
  const deps = { readCiImage, pullWithRetry, imageIo, readGuideSqlBlocks, readManagedMigrationChain, runSubprocess: run, ...depsOverrides };
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  const suppliedMode = Boolean(parsedDb);
  const tracker = createResourceTracker({ suppliedMode, runSubprocess: deps.runSubprocess });

  const detachSignals = attachManagedServiceCleanup(tracker, suppliedMode, secrets);

  try {
    const baseCtx = {
      runToken: randomHex(6),
      labels: disposableLabelArgs({ lane: "managed-services" }),
      tracker,
      elapsed,
      suppliedMode,
      providerProfile,
      runSubprocess: deps.runSubprocess,
    };
    if (parsedDb) {
      const postgresImage = await pullImageForSuppliedMode(
        deps.pullWithRetry,
        deps.readCiImage("install-proof-postgres"),
        "postgres client image pull",
        deps.imageIo,
      );
      await runSuppliedDatabaseMode({ ...baseCtx, postgresImage }, parsedDb, deps);
    } else {
      const legs = explicitLegs ?? parseManagedServicesLegs([], processEnvironment);
      const needReplayOrRestore = legs.includes("replay") || legs.includes("restore");
      const needFenced = legs.some((leg) => leg.startsWith("fenced-"));
      const blocks = needReplayOrRestore ? deps.readGuideSqlBlocks(root, ALL_GUIDE_SQL_BLOCKS) : null;
      const migrations = needReplayOrRestore ? deps.readManagedMigrationChain(root) : null;
      const postgresPin = deps.readCiImage("install-proof-postgres");
      const authPin = deps.readCiImage("managed-services-auth");
      const postgrestPin = needReplayOrRestore ? deps.readCiImage("managed-services-postgrest") : null;
      const [postgresImage, authImage, postgrestImage] = await Promise.all([
        deps.pullWithRetry(postgresPin),
        deps.pullWithRetry(authPin),
        postgrestPin ? deps.pullWithRetry(postgrestPin) : Promise.resolve(null),
      ]);
      console.log(`Pinned images ready (${elapsed()})`);
      const ctx = {
        ...baseCtx,
        blocks,
        migrations,
        adaptation: null,
        postgresImage,
        authImage,
        authPin,
        postgrestImage,
        postgrestPin,
        cliOpts: { adopterRoles },
      };
      const runFenced = needFenced ? (await import("./fixtures/managed-restore/lane.mjs")).runFencedFixture : null;
      for (const leg of legs) {
        if (leg === "replay") await runReplayLeg(ctx);
        else if (leg === "restore") await runRestoreLeg(ctx);
        else if (leg === "fenced-stock") await runFenced(ctx);
        else if (leg === "fenced-cloudsql") await runFenced({ ...ctx, targetProfile: "cloudsql" });
        else if (leg === "fenced-provided") await runFenced({ ...ctx, targetProvided: true });
      }
    }
  } catch (error) {
    if (error instanceof SuppliedFixedDiagnosticError) throw error;
    throw new Error(redactSensitiveText(error instanceof Error ? error.message : "managed-services lane failed", secrets));
  } finally {
    detachSignals();
    const cleanupErrors = tracker.cleanup();
    if (cleanupErrors.length) {
      const summary = suppliedMode ? cleanupErrors.join(NL) : redactSensitiveText(cleanupErrors.join(NL), secrets);
      console.error(`Owned resource cleanup failed:${NL}${summary}`);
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
