// Replays the shipped managed SQL chain without PostgreSQL superuser using the
// exact fenced SQL blocks from the plain-PostgreSQL reader guide, supports
// --database-url against a supplied empty non-superuser database, and exercises
// pinned Supabase Auth + PostgREST.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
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
export const BOOTSTRAP_MANAGED_ROLES = Object.freeze([
  "anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin", "openlup_mcp_reader",
]);
export const MANAGED_CLUSTER_ROLES = Object.freeze([
  ...BOOTSTRAP_MANAGED_ROLES,
  "openlup_channel_purchase_writer",
]);
export const DATABASE_URL_PARAM_TO_PG_ENV = Object.freeze({
  sslmode: "PGSSLMODE",
  connect_timeout: "PGCONNECT_TIMEOUT",
  application_name: "PGAPPNAME",
});
export const ALLOWED_DATABASE_URL_PARAMS = Object.freeze(Object.keys(DATABASE_URL_PARAM_TO_PG_ENV));
export const ALLOWED_SSLMODES = Object.freeze(["disable", "require"]);
export const ALLOWED_PROVIDER_PROFILES = Object.freeze(["stock", "cloudsql"]);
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

const emptyCatalogueBranch = (name) => {
  if (name === "pg_user_mapping") {
    return `SELECT '${name}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_user_mappings WHERE umid >= 16384)`;
  }
  if (name === "pg_subscription") {
    return `SELECT '${name}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.pg_subscription WHERE oid >= 16384 AND subdbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()))`;
  }
  return `SELECT '${name}' AS catalogue WHERE EXISTS (SELECT 1 FROM pg_catalog.${name} WHERE oid >= 16384)`;
};

export const EMPTY_DATABASE_CHECK_SQL = `SELECT catalogue FROM (${NL}  ${EMPTY_DATABASE_CATALOGUES.map(emptyCatalogueBranch).join(`${NL}  UNION ALL${NL}  `)}${NL}) non_empty${NL}ORDER BY catalogue;${NL}`;

export const EXISTING_MANAGED_ROLES_CHECK_SQL = `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN (${MANAGED_CLUSTER_ROLES.map((role) => `'${role}'`).join(", ")}) ORDER BY rolname;${NL}`;

export const ADMIN_ROLE_ATTRIBUTES_CHECK_SQL = `SELECT current_user, rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_catalog.pg_roles WHERE rolname = current_user;${NL}`;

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
  if (providerProfile === "stock") return { migrations, adaptation: null };
  const matches = migrations.map((entry, index) => (entry?.name === spec.migrationName ? index : -1)).filter((index) => index >= 0);
  if (matches.length !== 1) throw new SuppliedFixedDiagnosticError("provider_profile_adaptation_failed: target migration missing or duplicated");
  const targetIndex = matches[0];
  const derivedSql = adaptChannelPurchasedSourceForCloudSql(migrations[targetIndex].sql, spec);
  return {
    migrations: migrations.map((entry, index) => (index === targetIndex ? { ...entry, sql: derivedSql } : entry)),
    adaptation: { path: spec.migrationPath, ordinal: targetIndex + 1, sourceSha256: spec.sourceSha256, derivedSha256: spec.derivedSha256 },
  };
}

export function parseCliArgs(argv) {
  let databaseUrl = null;
  let providerProfile = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--database-url") {
      if (databaseUrl !== null) throw new Error("duplicate --database-url option");
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) throw new Error("missing value for --database-url");
      databaseUrl = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--database-url=")) {
      if (databaseUrl !== null) throw new Error("duplicate --database-url option");
      const value = arg.slice("--database-url=".length);
      if (!value) throw new Error("missing value for --database-url");
      databaseUrl = value;
      continue;
    }
    if (arg === "--provider-profile" || arg.startsWith("--provider-profile=")) {
      if (providerProfile !== null) throw new Error("duplicate --provider-profile option");
      const value = arg === "--provider-profile" ? argv[++i] : arg.slice("--provider-profile=".length);
      if (!value || (arg === "--provider-profile" && value.startsWith("--"))) throw new Error("missing value for --provider-profile");
      if (!ALLOWED_PROVIDER_PROFILE_SET.has(value)) throw new Error("cli_invalid: unsupported --provider-profile value");
      providerProfile = value;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error("cli_invalid: unknown CLI option");
    }
    throw new Error("cli_invalid: unexpected CLI positional argument");
  }
  return { databaseUrl, providerProfile: providerProfile ?? "stock" };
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

function createResourceTracker({ suppliedMode = false, runSubprocess = run } = {}) {
  const containers = [];
  const networks = [];
  let cleanedUp = false;
  return {
    trackContainer: (name) => containers.push(name),
    trackNetwork: (name) => networks.push(name),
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
  const { blocks, authImage, authPin, postgrestImage, postgrestPin, labels, tracker, elapsed, suppliedMode = false, runSubprocess = run } = ctx;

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

  assert(queryCounts(adminUser, adminPassword) !== "2", `[${label}] expected pre-fix owner notification_recipients count to differ from 2`, secrets);
  assert(queryCounts(adminUser, adminPassword, true) !== "2", `[${label}] expected pre-fix service_role clients count to differ from 2`, secrets);
  const preFixEval = evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId });
  assert(preFixEval.allowed === false && preFixEval.reason === "admin_recipient_inactive", `[${label}] unexpected pre-fix eval: ${JSON.stringify(preFixEval)}`, secrets);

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
  const quoteIdent = (name) => `"${name.replaceAll('"', '""')}"`;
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

  if (ctx.providerProfile === "stock") {
    const channelEntry = ctx.migrations.find((entry) => entry.name === CLOUDSQL_ENVELOPE_ADAPTATION.migrationName);
    assert(channelEntry, "[replay:cloudsql-witness] target migration missing from chain");
    const extractEnvelope = (sql) => {
      const start = sql.indexOf("DO $$ DECLARE fn record; installer");
      const end = sql.indexOf("END; $$;", start);
      assert(start >= 0 && end > start, "[replay:cloudsql-witness] missing channel installer envelope");
      return sql.slice(start, end + 8);
    };
    const stockEnvelope = extractEnvelope(channelEntry.sql);
    const derivedEnvelope = extractEnvelope(adaptChannelPurchasedSourceForCloudSql(channelEntry.sql));
    const { output: stockAdminRefusal } = db.execExpectFail({ user: "postgres", password: adminPassword, input: `BEGIN;${NL}${derivedEnvelope}${NL}ROLLBACK;${NL}` });
    assert(stockAdminRefusal.includes("channel_purchase_writer_role_unsafe"), `[replay:cloudsql-witness] derived envelope did not refuse stock creator ADMIN: ${stockAdminRefusal}`);
    const { output: revokedAdminRefusal } = db.execExpectFail({
      user: "ci_bootstrap", password: bootstrapPassword, input: `BEGIN; REVOKE openlup_channel_purchase_writer FROM postgres; SET LOCAL ROLE postgres;${NL}${stockEnvelope}${NL}ROLLBACK;${NL}`,
    });
    assert(revokedAdminRefusal.includes("permission denied to grant role"), `[replay:cloudsql-witness] stock envelope did not fail without creator ADMIN: ${revokedAdminRefusal}`);
    db.exec({
      user: "ci_bootstrap", password: bootstrapPassword,
      input: [
        "BEGIN; REVOKE openlup_channel_purchase_writer FROM postgres;",
        `DO $$ DECLARE installer name:='postgres'; BEGIN ${CLOUDSQL_ENVELOPE_PRE_GRANT_CHECK} END; $$;`,
        "GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT FALSE;",
        `DO $$ DECLARE installer name:='postgres'; v_err text:=''; BEGIN ${CLOUDSQL_ENVELOPE_POST_GRANT_CHECK}`,
        `  BEGIN ${CLOUDSQL_ENVELOPE_POST_REVOKE_CHECK} RAISE EXCEPTION 'expected_revoke_refusal'; EXCEPTION WHEN OTHERS THEN v_err:=SQLERRM; END;`,
        "  IF v_err<>'channel_purchase_writer_revoke_incomplete' THEN RAISE EXCEPTION 'unexpected revoke check error: %', v_err; END IF;",
        "  GRANT openlup_channel_purchase_writer TO authenticated WITH ADMIN FALSE, SET FALSE, INHERIT TRUE;",
        `  BEGIN ${CLOUDSQL_ENVELOPE_POST_GRANT_CHECK} RAISE EXCEPTION 'expected_grant_mismatch'; EXCEPTION WHEN OTHERS THEN v_err:=SQLERRM; END;`,
        "  IF v_err<>'channel_purchase_writer_grant_edge_mismatch' THEN RAISE EXCEPTION 'unexpected grant check error: %', v_err; END IF;",
        "  REVOKE openlup_channel_purchase_writer FROM authenticated; END; $$;",
        "REVOKE openlup_channel_purchase_writer FROM postgres;",
        `DO $$ DECLARE installer name:='postgres'; BEGIN ${CLOUDSQL_ENVELOPE_POST_REVOKE_CHECK} END; $$; ROLLBACK;`,
      ].join(NL) + NL,
    });
    console.log(`[replay] Cloud SQL envelope compile and OID-10 edge witnesses passed (${elapsed()})`);
  }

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
  const { migrations, adaptation } = applyProviderProfileToMigrations(rawMigrations, ctx.providerProfile);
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

export async function main(argv = process.argv.slice(2), depsOverrides = {}) {
  const { databaseUrl, providerProfile } = parseCliArgs(argv);
  const parsedDb = databaseUrl ? parseDatabaseUrl(databaseUrl) : null;
  const secrets = parsedDb ? parsedDb.secrets : [];
  const deps = { readCiImage, pullWithRetry, imageIo, readGuideSqlBlocks, readManagedMigrationChain, runSubprocess: run, ...depsOverrides };
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  const suppliedMode = Boolean(parsedDb);
  const tracker = createResourceTracker({ suppliedMode, runSubprocess: deps.runSubprocess });

  const onSignal = (signal) => {
    const errors = tracker.cleanup();
    if (errors.length) {
      const summary = suppliedMode ? errors.join(NL) : redactSensitiveText(errors.join(NL), secrets);
      console.error(`Owned resource cleanup failed on ${signal}:${NL}${summary}`);
    }
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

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
      const blocks = deps.readGuideSqlBlocks(root, ALL_GUIDE_SQL_BLOCKS);
      const { migrations, adaptation } = applyProviderProfileToMigrations(deps.readManagedMigrationChain(root), providerProfile);
      const [postgresPin, authPin, postgrestPin] = [deps.readCiImage("install-proof-postgres"), deps.readCiImage("managed-services-auth"), deps.readCiImage("managed-services-postgrest")];
      const [postgresImage, authImage, postgrestImage] = await Promise.all([deps.pullWithRetry(postgresPin), deps.pullWithRetry(authPin), deps.pullWithRetry(postgrestPin)]);
      console.log(`Pinned images ready (${elapsed()})`);
      const ctx = { ...baseCtx, blocks, migrations, adaptation, postgresImage, authImage, authPin, postgrestImage, postgrestPin };
      await runReplayLeg(ctx);
    }
  } catch (error) {
    if (error instanceof SuppliedFixedDiagnosticError) throw error;
    throw new Error(redactSensitiveText(error instanceof Error ? error.message : "managed-services lane failed", secrets));
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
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
