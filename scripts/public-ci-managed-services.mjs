// Replays the shipped managed SQL chain without PostgreSQL superuser using the
// exact fenced SQL blocks from the plain-PostgreSQL reader guide, verifies the
// non-superuser pg_dump/pg_restore restore leg, supports --database-url against
// a supplied empty non-superuser database, and exercises pinned Supabase Auth +
// PostgREST.
import { createHmac, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment, platform as processPlatform } from "node:process";
import { fileURLToPath } from "node:url";

import { pullWithRetry, readCiImage } from "./ci-image-pull.mjs";
import { resolveGitExecutable } from "./ci-test-scope.mjs";
import { disposableLabelArgs } from "./disposable-docker.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const GUIDE_PAGE_RELATIVE_PATH = "packages/core/docs/guide/how-to/operate/run-managed-sql-on-plain-postgresql.md";
export const SQL_BLOCK_NAMES = Object.freeze(["host-provided", "bootstrap-roles", "auth-host-grants", "bypass-policies"]);
export const GUARDED_FIX_CALL_BLOCK = "guarded-fix-call";
export const RESTORE_PREFLIGHT_QUERY_BLOCK = "restore-preflight";
export const RESTORE_DB_CREATION_PROPERTIES_BLOCK = "restore-db-creation-properties";
export const RESTORE_DB_PROPERTIES_BLOCK = "restore-db-properties";
export const RESTORE_CATALOGUE_SNAPSHOT_BLOCK = "restore-catalogue-snapshot";
export const RESTORE_ROW_COUNTS_BLOCK = "restore-row-counts";
export const GUARDED_RESTORE_ROLE = "openlup_channel_purchase_writer";
export const BOOTSTRAP_MANAGED_ROLES = Object.freeze([
  "anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin", "openlup_mcp_reader",
]);
export const ALL_MANAGED_ROLES = Object.freeze(["postgres", ...BOOTSTRAP_MANAGED_ROLES, GUARDED_RESTORE_ROLE].sort());
export const DATABASE_CREATION_PROPERTY_KEYS = Object.freeze([
  "encoding", "datcollate", "datctype", "datlocprovider", "datlocale", "datcollversion",
]);
export const RESTORE_EXCLUDED_SCHEMAS = Object.freeze([
  "storage", "realtime", "_realtime", "supabase_functions",
  "vault", "pgsodium", "cron", "net", "graphql", "graphql_public",
]);
export const ALLOWED_DATABASE_URL_PARAMS = Object.freeze([
  "sslmode",
  "sslnegotiation",
  "sslcompression",
  "sslcert",
  "sslkey",
  "sslcertmode",
  "sslrootcert",
  "sslcrl",
  "sslcrldir",
  "sslsni",
  "ssl_min_protocol_version",
  "ssl_max_protocol_version",
  "channel_binding",
  "connect_timeout",
  "application_name",
]);
const ALLOWED_DATABASE_URL_PARAM_SET = new Set(ALLOWED_DATABASE_URL_PARAMS);

const ALL_GUIDE_SQL_BLOCKS = Object.freeze([
  ...SQL_BLOCK_NAMES,
  GUARDED_FIX_CALL_BLOCK,
  RESTORE_PREFLIGHT_QUERY_BLOCK,
  RESTORE_DB_CREATION_PROPERTIES_BLOCK,
  RESTORE_DB_PROPERTIES_BLOCK,
  RESTORE_CATALOGUE_SNAPSHOT_BLOCK,
  RESTORE_ROW_COUNTS_BLOCK,
]);
const ROLE_SAFETY_MIGRATION = "20261030122000_channel_purchased_source.sql";
const MARKER_PATTERN = /^<!-- openlup-sql: ([a-z0-9-]+) -->$/u;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const FENCE = "```";

const TEMP_RESTORE_MEMBERSHIP_GRANT_SQL = `GRANT ${GUARDED_RESTORE_ROLE} TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT TRUE GRANTED BY postgres;${NL}`;
const TEMP_RESTORE_CREATE_GRANT_SQL = `GRANT CREATE ON SCHEMA public TO ${GUARDED_RESTORE_ROLE};${NL}`;
const TEMP_RESTORE_CREATE_REVOKE_SQL = `REVOKE CREATE ON SCHEMA public FROM ${GUARDED_RESTORE_ROLE};${NL}`;
const TEMP_RESTORE_MEMBERSHIP_REVOKE_SQL = `REVOKE ${GUARDED_RESTORE_ROLE} FROM postgres GRANTED BY postgres;${NL}`;
export const TEMP_RESTORE_GRANT_SQL = `${TEMP_RESTORE_MEMBERSHIP_GRANT_SQL}${TEMP_RESTORE_CREATE_GRANT_SQL}`;
export const TEMP_RESTORE_REVOKE_SQL = `${TEMP_RESTORE_CREATE_REVOKE_SQL}${TEMP_RESTORE_MEMBERSHIP_REVOKE_SQL}`;
const GUARDED_ROLE_PUBLIC_CREATE_SQL = `SELECT pg_catalog.has_schema_privilege('${GUARDED_RESTORE_ROLE}', 'public', 'CREATE');${NL}`;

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

export const EXISTING_BOOTSTRAP_ROLES_CHECK_SQL = `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN (${BOOTSTRAP_MANAGED_ROLES.map((role) => `'${role}'`).join(", ")}) ORDER BY rolname;${NL}`;

const PG_TRGM_SCHEMA_SQL = `SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm';${NL}`;
const AGG_ACL = (expr) => `(SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(${expr}) a)`;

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
export function readManagedMigrationChain(checkout = root) {
  const folder = join(checkout, "supabase/migrations");
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) {
    throw new Error("invalid managed migration directory");
  }
  const { binary, path: gitPath } = resolveGitExecutable();
  const env = { ...processEnvironment, PATH: gitPath };
  const result = spawnSync(
    binary,
    ["--no-replace-objects", "-C", checkout, "ls-tree", "-r", "-z", "HEAD", "--", "supabase/migrations"],
    { encoding: "utf8", env },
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
      env,
    });
    if (blob.error || blob.status !== 0) throw new Error(`cannot read committed migration ${name}`);
    return { name, sql: blob.stdout };
  });
}

// Extract lines 18-31 (the role-safety DO block) from 20261030122000_channel_purchased_source.sql.
export function extractRoleSafetyBlock(migrations) {
  const migration = migrations.find((entry) => entry.name === ROLE_SAFETY_MIGRATION);
  if (!migration) throw new Error(`missing committed migration ${ROLE_SAFETY_MIGRATION}`);
  const slice = migration.sql.split(NL).slice(17, 32).join(NL);
  if (
    !slice.startsWith("DO $$ DECLARE installer oid; owner_id oid; BEGIN")
    || !slice.includes("channel_purchase_writer_role_unsafe")
    || !slice.trimEnd().endsWith("END; $$;")
  ) {
    throw new Error(`unexpected role-safety block layout in ${ROLE_SAFETY_MIGRATION}`);
  }
  return `${slice}${NL}`;
}

export function parseCliArgs(argv) {
  let databaseUrl = null;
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
    const eqIndex = arg.indexOf("=");
    const optName = eqIndex === -1 ? arg : arg.slice(0, eqIndex);
    if (/^--?[a-z0-9][a-z0-9-]*$/iu.test(optName)) {
      throw new Error(`unknown option ${optName} (argument #${i + 1})`);
    }
    throw new Error(`unknown argument #${i + 1}`);
  }
  return { databaseUrl };
}

function stripIpv6Brackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function isLoopbackHost(host) {
  const normalized = stripIpv6Brackets(String(host ?? "")).toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

export function parseDatabaseUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("database_url_invalid: --database-url must be a valid postgres:// or postgresql:// URI");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("database_url_invalid: --database-url protocol must be postgres: or postgresql:");
  }
  const host = stripIpv6Brackets(parsed.hostname);
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/u, ""));
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!host || !database || !user || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("database_url_invalid: --database-url must include user, host, valid port, and database name");
  }
  for (const key of parsed.searchParams.keys()) {
    if (!ALLOWED_DATABASE_URL_PARAM_SET.has(key)) {
      const safeKey = /^[a-z0-9_-]{1,64}$/iu.test(key) ? key : "<invalid>";
      throw new Error(`database_url_invalid: unsupported --database-url query parameter ${safeKey}`);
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
    sslmode: parsed.searchParams.get("sslmode") || "",
    searchParams: new URLSearchParams(parsed.searchParams),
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
const captureError = (fn) => {
  try { fn(); return null; } catch (error) { return error; }
};

export function filterRestoreToc(tocText, { excludeHostProvidedPgTrgm = true } = {}) {
  return tocText.split(NL).filter((line) => line
    && !/^\d+; \d+ \d+ SCHEMA - auth \S+$/u.test(line)
    && !/^\d+; \d+ \d+ (?:(?:COMMENT|SECURITY LABEL|ACL) - )?(?:EVENT TRIGGER|PUBLICATION|SUBSCRIPTION)\b/u.test(line)
    && !(excludeHostProvidedPgTrgm && /^\d+; \d+ \d+ (?:EXTENSION - |(?:COMMENT|SECURITY LABEL) - EXTENSION )pg_trgm ?$/u.test(line)));
}

export function parseRestorePreflightFindings(output) {
  return String(output ?? "").trim().split(NL).filter(Boolean).map((line) => {
    const sep = line.indexOf("|");
    if (sep === -1) return { kind: "unknown", detail: line };
    return { kind: line.slice(0, sep), detail: line.slice(sep + 1) };
  });
}

export function buildPostgresUri({ user, password, host, port, database, searchParams, extraParams = {} }) {
  const bareHost = stripIpv6Brackets(host);
  const formattedHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
  const params = new URLSearchParams(searchParams ?? []);
  for (const [key, value] of Object.entries(extraParams)) params.set(key, value);
  const query = params.toString();
  const encodedPassword = password ? `:${encodeURIComponent(password)}` : "";
  return `postgres://${encodeURIComponent(user)}${encodedPassword}@${formattedHost}:${port}/${encodeURIComponent(database)}${query ? `?${query}` : ""}`;
}

export function buildRestoreDumpArgs(database = "postgres") {
  return ["pg_dump", "-Fc", ...RESTORE_EXCLUDED_SCHEMAS.map((schema) => `--exclude-schema=${schema}`), "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", database];
}

export function buildPsqlArgs({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", user, password, singleTransaction = false, tuplesOnly = false, quiet = true, variables = {} }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  if (sslmode) args.push("-e", `PGSSLMODE=${sslmode}`);
  args.push(container, "psql", "-X");
  if (quiet) args.push("-q");
  args.push("-v", "ON_ERROR_STOP=1");
  for (const [key, value] of Object.entries(variables)) args.push("-v", `${key}=${value}`);
  if (tuplesOnly) args.push("-t", "-A");
  if (singleTransaction) args.push("-1");
  args.push("-h", stripIpv6Brackets(host), "-p", String(port), "-U", user, "-d", database);
  return args;
}

export function parseDatabaseCreationProperties(output) {
  const lines = String(output ?? "").trim().split(NL).filter(Boolean);
  if (lines.length !== 1) {
    throw new Error(`restore_db_creation_invalid: expected 1 database creation row, got ${lines.length}`);
  }
  const fields = lines[0].split("|");
  if (fields.length !== DATABASE_CREATION_PROPERTY_KEYS.length) {
    throw new Error(`restore_db_creation_invalid: expected ${DATABASE_CREATION_PROPERTY_KEYS.length} fields, got ${fields.length}`);
  }
  return Object.fromEntries(DATABASE_CREATION_PROPERTY_KEYS.map((key, idx) => [key, fields[idx]]));
}

export function assertMatchingDatabaseCreationProperties(sourceOutput, targetOutput) {
  const src = parseDatabaseCreationProperties(sourceOutput);
  const dst = parseDatabaseCreationProperties(targetOutput);
  const diffs = DATABASE_CREATION_PROPERTY_KEYS
    .filter((key) => src[key] !== dst[key])
    .map((key) => `${key}: source=${src[key] || "<empty>"} vs target=${dst[key] || "<empty>"}`);
  if (diffs.length) {
    throw new Error(`restore_db_creation_mismatch: target database creation properties differ from source (${diffs.join("; ")}); recreate the target database with the source's properties`);
  }
  return src;
}

export function splitCatalogueBypassRls(snapshotText) {
  const lines = String(snapshotText ?? "").trim().split(NL);
  const markerIndices = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === "ROLE_BYPASSRLS") markerIndices.push(i);
  }
  if (markerIndices.length !== 1) {
    throw new Error(`catalogue snapshot expected exactly one ROLE_BYPASSRLS section, found ${markerIndices.length}`);
  }
  const idx = markerIndices[0];
  return {
    comparable: lines.slice(0, idx).join(NL),
    bypassRlsLines: lines.slice(idx + 1).filter(Boolean),
  };
}

export function assertEqualSnapshots(leftText, rightText, label) {
  if (leftText === rightText) return;
  const leftLines = leftText.split(NL);
  const rightLines = rightText.split(NL);
  const diffs = [];
  for (let i = 0; i < Math.max(leftLines.length, rightLines.length) && diffs.length < 10; i++) {
    if (leftLines[i] !== rightLines[i]) {
      diffs.push(`line ${i + 1}:${NL}  source: ${leftLines[i] ?? "<missing>"}${NL}  target: ${rightLines[i] ?? "<missing>"}`);
    }
  }
  throw new Error(`${label} mismatch between source and restored target:${NL}${diffs.join(NL)}`);
}

export function assertCatalogueParity(sourceSnapshot, targetSnapshot, label) {
  const src = splitCatalogueBypassRls(sourceSnapshot);
  const dst = splitCatalogueBypassRls(targetSnapshot);
  assertEqualSnapshots(src.comparable, dst.comparable, label);
  const validateReportedRoles = (rows, side) => {
    const parsed = rows.map((line) => {
      const sep = line.indexOf("|");
      if (sep === -1) throw new Error(`${label} malformed ${side} ROLE_BYPASSRLS row: ${line}`);
      const role = line.slice(0, sep);
      const flag = line.slice(sep + 1);
      if (flag !== "t" && flag !== "f") throw new Error(`${label} invalid ${side} rolbypassrls flag for ${role}: ${flag}`);
      return { role, flag };
    });
    const reportedRoles = parsed.map((entry) => entry.role);
    if (reportedRoles.length !== ALL_MANAGED_ROLES.length || reportedRoles.some((role, i) => role !== ALL_MANAGED_ROLES[i])) {
      throw new Error(`${label} ${side} ROLE_BYPASSRLS reported roles [${reportedRoles.join(", ")}] do not match managed roles [${ALL_MANAGED_ROLES.join(", ")}]`);
    }
    return parsed;
  };
  validateReportedRoles(src.bypassRlsLines, "source");
  const targetBypass = validateReportedRoles(dst.bypassRlsLines, "target");
  const nonFalse = targetBypass.filter((entry) => entry.flag !== "f");
  if (nonFalse.length) {
    throw new Error(`${label} target rolbypassrls expected false for every managed role (got: ${nonFalse.map((entry) => `${entry.role}=${entry.flag}`).join(", ")})`);
  }
  return { sourceBypassRls: src.bypassRlsLines, targetBypassRls: dst.bypassRlsLines };
}

function signHs256Jwt(payload, secret) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.${createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url")}`;
}

function run(command, args, options = {}) {
  return spawnSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
}

function must(command, args, options = {}, secrets = []) {
  const result = run(command, args, options);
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

function publishedPort(container, internalPort) {
  const out = must("docker", ["port", container, `${internalPort}/tcp`]).trim();
  const match = /:(\d+)$/u.exec(out.split(NL)[0] ?? "");
  if (!match) throw new Error(`cannot parse published port for ${container}:${internalPort}: ${out}`);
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

function assertNoVolumeMounts(container, label) {
  const mounts = JSON.parse(must("docker", ["inspect", "-f", "{{json .Mounts}}", container]).trim() || "[]");
  const volumes = mounts.filter((mount) => mount?.Type === "volume");
  assert(volumes.length === 0, `expected zero Docker volumes on ${label} container ${container}, found: ${JSON.stringify(volumes)}`);
}

function createResourceTracker() {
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
        const res = run("docker", ["rm", "-f", "-v", container]);
        if (res.error || (res.status !== 0 && !/No such container/iu.test(res.stderr))) {
          errors.push(`container ${container}: ${res.stderr || res.error?.message || "unknown error"}`);
        }
      }
      for (const network of [...networks].reverse()) {
        const res = run("docker", ["network", "rm", network]);
        if (res.error || (res.status !== 0 && !/not found|No such network/iu.test(res.stderr))) {
          errors.push(`network ${network}: ${res.stderr || res.error?.message || "unknown error"}`);
        }
      }
      return errors;
    },
  };
}

function createDockerPsqlClient({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", secrets = [] }) {
  const base = { container, host, port, database, sslmode };
  return {
    exec({ user, password, input, singleTransaction = false, tuplesOnly = false, variables }) {
      const args = buildPsqlArgs({ ...base, user, password, singleTransaction, tuplesOnly, quiet: true, variables });
      return must("docker", args, { input }, secrets);
    },
    execExpectFail({ user, password, input }) {
      const args = buildPsqlArgs({ ...base, user, password, quiet: false });
      const result = run("docker", args, { input });
      if (result.error) throw new Error(redactSensitiveText(result.error.message, secrets));
      if (result.status === 0) throw new Error("expected psql statement to fail, but it succeeded");
      return redactSensitiveText(`${result.stderr}${NL}${result.stdout}`, secrets);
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
  ], {}, secrets);
}

function replayMigrations(db, migrations, { user = "postgres", password }) {
  for (const migration of migrations) {
    db.exec({ user, password, singleTransaction: true, input: `SELECT public.similarity('a', 'a');${NL}${migration.sql}${NL}` });
  }
}

function seedWitnessRows(db, { user, password, wrap = (sql) => sql, singleTransaction = false, secrets = [] }) {
  const seedSql = `INSERT INTO public.notification_recipients (email, name, notification_type, active)
VALUES ('ops1@example.test', 'Ops One', 'daily_report', true), ('ops2@example.test', 'Ops Two', 'daily_report', true) RETURNING id;
INSERT INTO public.clients (email, first_name)
VALUES ('svc-witness-1@example.test', 'Svc One'), ('svc-witness-2@example.test', 'Svc Two');`;
  const ids = db.exec({ user, password, singleTransaction, tuplesOnly: true, input: `${wrap(seedSql)}${NL}` }).trim().split(NL).filter(Boolean);
  assert(ids.length === 2, `expected 2 inserted notification_recipients rows, got ${ids.length}`, secrets);
  return ids[0];
}

function applyBootstrapRoles(db, blocks, { adminUser = "postgres", adminPassword, authenticatorPassword, authAdminPassword, verifyIdempotency = false }) {
  db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"] });
  if (verifyIdempotency) db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"] });
  db.exec({ user: adminUser, password: adminPassword, input: `ALTER ROLE authenticator PASSWORD '${authenticatorPassword}';${NL}ALTER ROLE supabase_auth_admin PASSWORD '${authAdminPassword}';${NL}` });
}

function evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId }) {
  return JSON.parse(db.exec({
    user: adminUser, password: adminPassword, tuplesOnly: true,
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

function dumpSourceDatabase(container, password, database, label) {
  const res = spawnSync("docker", ["exec", "-e", `PGPASSWORD=${password}`, container, ...buildRestoreDumpArgs(database)], { maxBuffer: 128 * 1024 * 1024 });
  if (res.error) throw res.error;
  assert(res.status === 0 && res.stdout.length > 0, `[${label}] source pg_dump -Fc failed: ${res.stderr?.toString("utf8")}`);
  return res.stdout;
}

function runPgRestoreToPsql({ container, database = "postgres", password, dumpBytes, tocLines, prefixSql = "", label }) {
  const stem = `/tmp/${label.replace(/[^a-z0-9]/giu, "_")}`;
  must("docker", ["exec", "-i", container, "sh", "-c", `cat > ${stem}.dump`], { input: dumpBytes });
  must("docker", ["exec", "-i", container, "sh", "-c", `cat > ${stem}.list`], { input: `${tocLines.join(NL)}${NL}` });
  const restoreSql = must("docker", ["exec", container, "pg_restore", "--exit-on-error", "--no-publications", "--no-subscriptions", "-L", `${stem}.list`, "-f", "-", `${stem}.dump`]);
  const restoreRun = run("docker", buildPsqlArgs({ container, database, user: "postgres", password }), { input: `${prefixSql}${restoreSql}` });
  if (restoreRun.error) throw restoreRun.error;
  assert(restoreRun.status === 0, `[${label}] restore failed:${NL}${restoreRun.stderr || restoreRun.stdout}`);
  assert(!/WARNING:\s+no privileges/iu.test(restoreRun.stderr), `[${label}] restore emitted privilege warning:${NL}${restoreRun.stderr}`);
}

function preflightRestoreManagedShape(srcDb, blocks, srcBootstrapPassword) {
  const findings = parseRestorePreflightFindings(srcDb.exec({
    user: "ci_bootstrap", password: srcBootstrapPassword, tuplesOnly: true,
    variables: { excluded_schemas: RESTORE_EXCLUDED_SCHEMAS.join(" ") },
    input: blocks[RESTORE_PREFLIGHT_QUERY_BLOCK],
  }));
  if (findings.length) {
    throw new Error(`restore_unmanaged_shape: source failed managed-shape preflight (${findings.map((f) => `${f.kind}: ${f.detail}`).join("; ")})`);
  }
}

function preflightRestoreDatabaseCreationProperties(srcDb, dstDb, blocks, { srcUser = "ci_bootstrap", srcPassword, dstUser = "postgres", dstPassword }) {
  const srcProps = srcDb.exec({ user: srcUser, password: srcPassword, tuplesOnly: true, input: blocks[RESTORE_DB_CREATION_PROPERTIES_BLOCK] });
  const dstProps = dstDb.exec({ user: dstUser, password: dstPassword, tuplesOnly: true, input: blocks[RESTORE_DB_CREATION_PROPERTIES_BLOCK] });
  return assertMatchingDatabaseCreationProperties(srcProps, dstProps);
}

function hasGuardedRolePublicCreate(db, user, password) {
  return db.exec({ user, password, tuplesOnly: true, input: GUARDED_ROLE_PUBLIC_CREATE_SQL }).trim() === "t";
}

function applySourceDatabaseProperties(srcDb, dstDb, blocks, { srcUser, srcPassword, dstPassword }) {
  const generatedSql = srcDb.exec({
    user: srcUser, password: srcPassword, tuplesOnly: true,
    input: blocks[RESTORE_DB_PROPERTIES_BLOCK],
  });
  dstDb.exec({ user: "postgres", password: dstPassword, input: `${generatedSql}${NL}` });
}

function runCatalogueSnapshot(db, blocks, { user, password, excludedSchemas = [] }) {
  return db.exec({
    user, password, tuplesOnly: true,
    variables: { excluded_schemas: excludedSchemas.join(" ") },
    input: blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK],
  }).trim();
}

function runRowCounts(db, blocks, { user, password, excludedSchemas = [] }) {
  return db.exec({
    user, password, singleTransaction: true, tuplesOnly: true,
    variables: { excluded_schemas: excludedSchemas.join(" ") },
    input: blocks[RESTORE_ROW_COUNTS_BLOCK],
  }).trim();
}

// G7/H2a/N3: Record whether openlup_channel_purchase_writer already holds CREATE on public
// on the target before temporary grants; revoke CREATE after pg_restore only if target did
// not hold it before AND (on success) source did not hold it; always revoke membership.
function withTempRestoreGrants(db, adminPassword, action, { sourceHadCreate = false } = {}) {
  const targetHadCreate = hasGuardedRolePublicCreate(db, "postgres", adminPassword);
  let restoreSucceeded = false;
  try {
    db.exec({
      user: "postgres",
      password: adminPassword,
      input: targetHadCreate ? TEMP_RESTORE_MEMBERSHIP_GRANT_SQL : TEMP_RESTORE_GRANT_SQL,
    });
    const result = action();
    restoreSucceeded = true;
    return result;
  } finally {
    const revokeCreate = !targetHadCreate && (!sourceHadCreate || !restoreSucceeded);
    db.exec({
      user: "postgres",
      password: adminPassword,
      input: revokeCreate ? TEMP_RESTORE_REVOKE_SQL : TEMP_RESTORE_MEMBERSHIP_REVOKE_SQL,
    });
  }
}

function assertTempGrantsRevoked(db, adminPassword, label, { expectedPublicCreate = false } = {}) {
  const expected = `f|f|${expectedPublicCreate ? "t" : "f"}`;
  const state = db.exec({
    user: "postgres",
    password: adminPassword,
    tuplesOnly: true,
    input: `SELECT pg_has_role('postgres', '${GUARDED_RESTORE_ROLE}', 'SET'), pg_has_role('postgres', '${GUARDED_RESTORE_ROLE}', 'USAGE'), has_schema_privilege('${GUARDED_RESTORE_ROLE}', 'public', 'CREATE');${NL}`,
  }).trim();
  assert(state === expected, `[${label}] expected SET=f, USAGE=f, public CREATE=${expectedPublicCreate ? "t" : "f"} for ${GUARDED_RESTORE_ROLE}, got ${state}`);
}

async function runBypassAndServiceWitnesses(ctx, {
  label, db, adminUser = "postgres", adminPassword, bootstrapPassword = null, alreadySeededRecipientId = null,
  authContainerName, pgrstContainerName, authDbUrl, pgrstDbUri, jwtSecret, userPassword,
  networkArgs, useHostNetworking = false, secrets = [],
}) {
  const { blocks, authImage, authPin, postgrestImage, postgrestPin, labels, tracker, elapsed } = ctx;

  // Witness 1: empty bypass_role table — fix mode changes no catalogue row; check mode raises bypass_roles_empty.
  const emptyWitness = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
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
  let recipientId = alreadySeededRecipientId;
  if (!recipientId) {
    recipientId = bootstrapPassword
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
  }

  const queryCounts = (user, password, asServiceRole = false) => db.exec({
    user,
    password,
    tuplesOnly: true,
    singleTransaction: asServiceRole,
    input: asServiceRole
      ? `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`
      : `SELECT count(*) FROM public.notification_recipients;${NL}`,
  }).trim();

  if (bootstrapPassword) {
    assert(queryCounts("ci_bootstrap", bootstrapPassword) === "2", `[${label}] expected superuser notification_recipients count 2`, secrets);
    const superClients = db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: `SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}` }).trim();
    assert(superClients === "2", `[${label}] expected superuser clients count 2, got ${superClients}`, secrets);
  }

  assert(queryCounts(adminUser, adminPassword) !== "2", `[${label}] expected pre-fix owner notification_recipients count to differ from 2`, secrets);
  assert(queryCounts(adminUser, adminPassword, true) !== "2", `[${label}] expected pre-fix service_role clients count to differ from 2`, secrets);
  const preFixEval = evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId });
  assert(preFixEval.allowed === false && preFixEval.reason === "admin_recipient_inactive", `[${label}] unexpected pre-fix eval: ${JSON.stringify(preFixEval)}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, input: `SELECT openlup_admin.apply_bypass_policies(true);${NL}` });
  assert(queryCounts(adminUser, adminPassword) === "2", `[${label}] expected post-fix owner notification_recipients count 2`, secrets);
  assert(queryCounts(adminUser, adminPassword, true) === "2", `[${label}] expected post-fix service_role clients count 2`, secrets);
  const postFixEval = evalAdminEmailPolicy(db, { adminUser, adminPassword, recipientId });
  assert(postFixEval.allowed === true && postFixEval.reason === "allowed", `[${label}] unexpected post-fix eval: ${JSON.stringify(postFixEval)}`, secrets);
  db.exec({ user: adminUser, password: adminPassword, input: `SELECT openlup_admin.apply_bypass_policies(false);${NL}` });

  // Guarded in-migration call creates missing bypass policies on a planted RLS table.
  const postInstallGuarded = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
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
  const gapErr = db.execExpectFail({
    user: adminUser,
    password: adminPassword,
    input: `BEGIN; DROP POLICY openlup_bypass_service_role ON public.notification_recipients; SELECT openlup_admin.apply_bypass_policies(false); ROLLBACK;${NL}`,
  });
  assert(
    gapErr.includes("missing bypass policy") && gapErr.includes("openlup_bypass_service_role") && gapErr.includes("public.notification_recipients"),
    `[${label}] planted gap error did not name missing policy/table: ${gapErr}`,
    secrets,
  );

  for (const fix of [false, true]) {
    const malformedErr = db.execExpectFail({
      user: adminUser,
      password: adminPassword,
      input: `BEGIN;
DROP POLICY openlup_bypass_service_role ON public.notification_recipients;
CREATE POLICY openlup_bypass_service_role ON public.notification_recipients AS PERMISSIVE FOR ALL TO service_role USING (false) WITH CHECK (true);
SELECT openlup_admin.apply_bypass_policies(${fix});
ROLLBACK;
`,
    });
    assert(
      malformedErr.includes("malformed bypass policy")
        && !malformedErr.includes("missing bypass policy")
        && malformedErr.includes("openlup_bypass_service_role")
        && malformedErr.includes("public.notification_recipients")
        && malformedErr.includes("USING is false, expected true"),
      `[${label}] planted malformed (fix=${fix}) error mismatch: ${malformedErr}`,
      secrets,
    );
  }

  const restrictiveErr = db.execExpectFail({
    user: adminUser,
    password: adminPassword,
    input: `BEGIN;
CREATE POLICY witness_restrictive_auth ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO authenticated USING (false);
CREATE POLICY witness_restrictive_public ON public.notification_recipients AS RESTRICTIVE FOR SELECT TO PUBLIC USING (false);
SELECT openlup_admin.apply_bypass_policies(false);
ROLLBACK;
`,
  });
  assert(restrictiveErr.includes("witness_restrictive_auth") && restrictiveErr.includes("witness_restrictive_public"), `[${label}] restrictive policy error mismatch: ${restrictiveErr}`, secrets);

  const twoHopErr = db.execExpectFail({
    user: adminUser,
    password: adminPassword,
    input: `BEGIN;
CREATE ROLE witness_hop_one NOLOGIN INHERIT;
CREATE ROLE witness_hop_two NOLOGIN INHERIT;
GRANT service_role TO witness_hop_one WITH INHERIT TRUE;
GRANT witness_hop_one TO witness_hop_two WITH INHERIT TRUE;
SELECT openlup_admin.apply_bypass_policies(false);
ROLLBACK;
`,
  });
  assert(twoHopErr.includes("witness_hop_one") && twoHopErr.includes("witness_hop_two"), `[${label}] two-hop inheriting role error mismatch: ${twoHopErr}`, secrets);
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
  ], {}, secrets);
  assertNoVolumeMounts(authContainerName, `${label} auth`);

  tracker.trackContainer(pgrstContainerName);
  must("docker", [
    "run", "-d", "--name", pgrstContainerName, "--pull=never", ...labels, ...networkArgs,
    ...(useHostNetworking ? [] : ["-p", `127.0.0.1:0:${pgrstInternalPort}`]),
    "-e", `PGRST_DB_URI=${pgrstDbUri}`, "-e", "PGRST_DB_SCHEMAS=public", "-e", "PGRST_DB_ANON_ROLE=anon",
    "-e", `PGRST_JWT_SECRET=${jwtSecret}`, "-e", "PGRST_DB_CHANNEL=pgrst",
    ...(useHostNetworking ? ["-e", "PGRST_SERVER_HOST=127.0.0.1", "-e", `PGRST_SERVER_PORT=${pgrstInternalPort}`] : []),
    postgrestImage,
  ], {}, secrets);
  assertNoVolumeMounts(pgrstContainerName, `${label} postgrest`);

  const authBaseUrl = `http://127.0.0.1:${useHostNetworking ? authInternalPort : publishedPort(authContainerName, authInternalPort)}`;
  const restBaseUrl = `http://127.0.0.1:${useHostNetworking ? pgrstInternalPort : publishedPort(pgrstContainerName, pgrstInternalPort)}`;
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
  assert(passwordGrant.user?.id === ownerUser.id && typeof passwordGrant.refresh_token === "string", `[${label}] password grant invalid`, secrets);
  const refreshGrant = await readJsonOk(await postJson(`${authBaseUrl}/token?grant_type=refresh_token`, { refresh_token: passwordGrant.refresh_token }), `[${label}] refresh grant`);
  assert(refreshGrant.user?.id === ownerUser.id && typeof refreshGrant.access_token === "string", `[${label}] refresh grant invalid`, secrets);

  db.exec({
    user: adminUser, password: adminPassword,
    input: `INSERT INTO public.settings (key, value) VALUES ('tester_cap', '${JSON.stringify({ limit: 100 })}'::jsonb), ('internal_witness_only', '${JSON.stringify({ secret: true })}'::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
INSERT INTO public.clients (email, auth_user_id, first_name) VALUES ('witness-owner@example.test', '${ownerUser.id}'::uuid, 'Owner'), ('witness-other@example.test', '${otherUser.id}'::uuid, 'Other');${NL}`,
  });

  const anonSettings = await readJsonOk(await fetch(`${restBaseUrl}/settings?select=key,value`, { headers: { Authorization: `Bearer ${anonJwt}` } }), `[${label}] anon settings read`);
  assert(anonSettings.some((row) => row.key === "tester_cap") && !anonSettings.some((row) => row.key === "internal_witness_only"), `[${label}] anon settings read violated RLS: ${JSON.stringify(anonSettings)}`, secrets);

  const anonClientsRes = await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, { headers: { Authorization: `Bearer ${anonJwt}` } });
  assert(anonClientsRes.status === 401 || anonClientsRes.status === 403, `[${label}] expected anon clients 401/403, got ${anonClientsRes.status}`, secrets);

  const ownerClients = await readJsonOk(await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, { headers: { Authorization: `Bearer ${refreshGrant.access_token}` } }), `[${label}] authenticated clients read`);
  assert(ownerClients.length === 1 && ownerClients[0].auth_user_id === ownerUser.id, `[${label}] unexpected owner clients: ${JSON.stringify(ownerClients)}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, input: `CREATE TABLE public.managed_services_reload_witness (id integer PRIMARY KEY, label text NOT NULL); GRANT SELECT ON TABLE public.managed_services_reload_witness TO anon; INSERT INTO public.managed_services_reload_witness (id, label) VALUES (1, 'visible-after-reload');${NL}` });
  const beforeReload = await fetch(`${restBaseUrl}/managed_services_reload_witness?select=id,label`, { headers: { Authorization: `Bearer ${anonJwt}` } });
  assert(beforeReload.status === 404, `[${label}] expected 404 before schema reload, got ${beforeReload.status}`, secrets);

  db.exec({ user: adminUser, password: adminPassword, input: `NOTIFY pgrst, 'reload schema';${NL}` });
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
  const { blocks, migrations, elapsed } = ctx;
  applyBootstrapRoles(db, blocks, { adminUser, adminPassword, authenticatorPassword, authAdminPassword, verifyIdempotency: true });
  console.log(`[${label}] bootstrap-roles applied idempotently as non-superuser (${elapsed()})`);

  runAuthMigrate(ctx, { containerName: authMigrateContainer, networkArgs, authDbUrl, jwtSecret, secrets });
  console.log(`[${label}] Auth migrate completed (${elapsed()})`);

  db.exec({ user: "supabase_auth_admin", password: authAdminPassword, input: blocks["auth-host-grants"] });
  console.log(`[${label}] auth-host-grants applied (${elapsed()})`);

  replayMigrations(db, migrations, { user: adminUser, password: adminPassword });
  console.log(`[${label}] Replayed ${migrations.length} managed migrations without superuser (${elapsed()})`);

  const preInstallGuarded = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    input: `${blocks[GUARDED_FIX_CALL_BLOCK]}SELECT pg_catalog.to_regnamespace('openlup_admin') IS NULL;${NL}`,
  }).trim();
  assert(preInstallGuarded === "t", `[${label}] expected guarded-fix-call pre-install no-op, got ${preInstallGuarded}`, secrets);
  console.log(`[${label}] Guarded in-migration call pre-install no-op verified (${elapsed()})`);

  db.exec({ user: adminUser, password: adminPassword, input: blocks["bypass-policies"] });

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
  const bootstrapOidRefusal = db.execExpectFail({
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
  const postgresUserRefusal = db.execExpectFail({ user: "postgres", password: adminPassword, input: blocks["host-provided"] });
  assert(
    postgresUserRefusal.includes("host_provided_requires_distinct_bootstrap_superuser") && postgresUserRefusal.includes("not postgres"),
    `[replay] host-provided did not refuse early when run as postgres: ${postgresUserRefusal}`,
  );

  // 2. Assert postgres has no SUPERUSER, REPLICATION or BYPASSRLS.
  verifyPostgresAdminFlags(db, bootstrapPassword, "replay");
  console.log(`[replay] host-provided applied; bootstrap refusals and postgres flags f|f|f|t|t|t verified (${elapsed()})`);

  // J1/H5/J4 witnesses (before bootstrap-roles exists in cluster): supplied mode refuses as its first
  // statement databases whose only object is a collation or a function, or pg_trgm outside public,
  // without resolving or pulling Auth/PostgREST images.
  const pgLoopbackPort = publishedPort(pgContainer, 5432);
  const suppliedUrlFor = (database) => `postgresql://postgres:${encodeURIComponent(adminPassword)}@127.0.0.1:${pgLoopbackPort}/${database}?sslmode=disable`;
  const withRefusalDb = (name, fn, dropAfter = false) => {
    db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE DATABASE ${name} OWNER postgres;${NL}` });
    try {
      fn(createDockerPsqlClient({ container: pgContainer, database: name }));
    } finally {
      if (dropAfter) db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS ${name};${NL}` });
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
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_BOOTSTRAP_ROLES_CHECK_SQL }).trim() === "", "[replay:collation-only] supplied mode created bootstrap roles after refusal");
  }, false);
  await assertNoServiceImagesOnRefusal(suppliedUrlFor("supplied_collation_only"), ["database_not_empty", "pg_collation"], "replay:j4-emptiness");
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `DROP DATABASE IF EXISTS supplied_collation_only;${NL}` });

  withRefusalDb("supplied_func_only", (tempDb) => {
    tempDb.exec({ user: "postgres", password: adminPassword, input: `CREATE FUNCTION public.witness_fn() RETURNS integer LANGUAGE sql AS 'SELECT 1';${NL}` });
    assert(tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "pg_proc", "[replay:func-only] expected pg_proc as sole catalogue");
    assertSuppliedRefusal(suppliedUrlFor("supplied_func_only"), adminPassword, ["database_not_empty", "pg_proc"], "replay:func-only");
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_BOOTSTRAP_ROLES_CHECK_SQL }).trim() === "", "[replay:func-only] supplied mode created bootstrap roles after refusal");
  }, true);

  withRefusalDb("supplied_wrong_pg_trgm", (tempDb) => {
    tempDb.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE SCHEMA ext_other; CREATE EXTENSION pg_trgm WITH SCHEMA ext_other;${NL}` });
    assertSuppliedRefusal(suppliedUrlFor("supplied_wrong_pg_trgm"), adminPassword, ["database_not_empty", "pg_extension", "pg_namespace"], "replay:pg_trgm");
    assert(db.exec({ user: "ci_bootstrap", password: bootstrapPassword, tuplesOnly: true, input: EXISTING_BOOTSTRAP_ROLES_CHECK_SQL }).trim() === "", "[replay:pg_trgm] supplied mode created bootstrap roles after refusal");
  }, true);
  console.log(`[replay] --database-url J1 (collation/function/pg_trgm) and J4 (no Auth/PostgREST pull) refusals witnessed (${elapsed()})`);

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

  // J1/H5/J4 witnesses: non-empty DB, foreign-table DB, and empty DB in cluster with existing bootstrap roles.
  assertSuppliedRefusal(suppliedUrlFor("postgres"), adminPassword, ["database_not_empty"], "replay:non-empty");
  withRefusalDb("supplied_foreign_only", (tempDb) => {
    tempDb.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: `CREATE EXTENSION postgres_fdw; CREATE SERVER witness_fdw_srv FOREIGN DATA WRAPPER postgres_fdw; CREATE FOREIGN TABLE public.witness_ft (id integer) SERVER witness_fdw_srv;${NL}` });
    const foreignCats = tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL });
    assert(foreignCats.includes("pg_class") && foreignCats.includes("pg_foreign_server"), "[replay:foreign] expected pg_class and pg_foreign_server in emptiness check");
    assertSuppliedRefusal(suppliedUrlFor("supplied_foreign_only"), adminPassword, ["database_not_empty", "pg_class", "pg_foreign_server"], "replay:foreign");
  });
  withRefusalDb("supplied_empty_cluster_roles", (tempDb) => {
    assert(tempDb.exec({ user: "postgres", password: adminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", "[replay:cluster-roles] expected empty DB");
    assertSuppliedRefusal(suppliedUrlFor("supplied_empty_cluster_roles"), adminPassword, ["cluster_roles_exist", "the mode needs a fresh, disposable instance"], "replay:cluster-roles");
  });
  await assertNoServiceImagesOnRefusal(suppliedUrlFor("supplied_empty_cluster_roles"), ["cluster_roles_exist"], "replay:j4-cluster-roles");
  console.log(`[replay] --database-url emptiness, foreign-table, and cluster-roles refusals witnessed (${elapsed()})`);
}

async function runRestoreLeg(ctx) {
  const { runToken, blocks, migrations, tracker, elapsed } = ctx;
  const network = `openlup-managed-services-restore-${runToken}`;
  const srcContainer = `openlup-managed-services-src-pg-${runToken}`;
  const dstContainer = `openlup-managed-services-dst-pg-${runToken}`;
  const [srcBootstrapPassword, srcAdminPassword, srcAuthenticatorPassword, srcAuthAdminPassword] = [randomHex(), randomHex(), randomHex(), randomHex()];
  const [dstBootstrapPassword, dstAdminPassword, dstAuthenticatorPassword, dstAuthAdminPassword] = [randomHex(), randomHex(), randomHex(), randomHex()];
  const jwtSecret = randomHex(32);
  const userPassword = `Witness-${randomHex(12)}!1`;
  const roleSafetySql = extractRoleSafetyBlock(migrations);

  must("docker", ["network", "create", network]);
  tracker.trackNetwork(network);

  await Promise.all([
    startPostgresContainer(ctx, { name: srcContainer, alias: "srcdb", network, bootstrapPassword: srcBootstrapPassword }),
    startPostgresContainer(ctx, { name: dstContainer, alias: "dstdb", network, bootstrapPassword: dstBootstrapPassword }),
  ]);
  console.log(`[restore] Source and target PostgreSQL 17 ready (${elapsed()})`);

  const srcDb = createDockerPsqlClient({ container: srcContainer });
  const dstDb = createDockerPsqlClient({ container: dstContainer });

  // Source: hosted-like setup with BYPASSRLS on postgres and service_role.
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: blocks["host-provided"] });
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `ALTER ROLE postgres BYPASSRLS PASSWORD '${srcAdminPassword}';${NL}` });
  applyBootstrapRoles(srcDb, blocks, { adminPassword: srcAdminPassword, authenticatorPassword: srcAuthenticatorPassword, authAdminPassword: srcAuthAdminPassword });
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `ALTER ROLE service_role BYPASSRLS;${NL}` });
  const srcBypassFlags = srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, tuplesOnly: true, input: `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('postgres', 'service_role') ORDER BY rolname;${NL}` }).trim();
  assert(srcBypassFlags === `postgres|t${NL}service_role|t`, `[restore] unexpected source BYPASSRLS flags: ${srcBypassFlags}`);

  runAuthMigrate(ctx, {
    containerName: `openlup-managed-services-src-auth-migrate-${runToken}`,
    networkArgs: ["--network", network],
    authDbUrl: `postgres://supabase_auth_admin:${srcAuthAdminPassword}@srcdb:5432/postgres?search_path=auth&sslmode=disable`,
    jwtSecret,
  });
  srcDb.exec({ user: "supabase_auth_admin", password: srcAuthAdminPassword, input: blocks["auth-host-grants"] });
  replayMigrations(srcDb, migrations, { password: srcAdminPassword });

  const migrationValuesSql = migrations.map((m) => `('${m.name.split("_")[0]}', '${m.name.replaceAll("'", "''")}')`).join(`,${NL}  `);
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: `CREATE SCHEMA supabase_migrations;
CREATE TABLE supabase_migrations.schema_migrations (version text PRIMARY KEY, statements text[], name text);
INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES
  ${migrationValuesSql};
${blocks["bypass-policies"]}
DELETE FROM openlup_admin.bypass_role;
`,
  });

  const seededRecipientId = seedWitnessRows(srcDb, { user: "ci_bootstrap", password: srcBootstrapPassword });

  // H4/L2/N1/P1/P2 witnesses: commented platform event trigger (dropped in TOC), storage schema owned by an
  // unmanaged role (excluded identically by RESTORE_EXCLUDED_SCHEMAS in preflight, pg_dump, and source parity),
  // managed-owned "extensions audit" schema with a table, anon grants, and materialized view (P2), plus
  // database-level statement_timeout (role 0 and anon) and revoked PUBLIC TEMPORARY (P1).
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: `CREATE FUNCTION public.witness_evt_fn() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN END; $$;
CREATE SCHEMA "extensions audit";
GRANT USAGE ON SCHEMA "extensions audit" TO anon;
CREATE TABLE "extensions audit".entries (id integer PRIMARY KEY, label text NOT NULL);
GRANT SELECT ON TABLE "extensions audit".entries TO anon;
INSERT INTO "extensions audit".entries (id, label) VALUES (1, 'n1-witness');
CREATE MATERIALIZED VIEW "extensions audit".entries_mv AS SELECT id, label FROM "extensions audit".entries;
INSERT INTO "extensions audit".entries (id, label) VALUES (2, 'p2-stale-witness');
`,
  });
  srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    input: `CREATE EVENT TRIGGER witness_evt ON ddl_command_end EXECUTE FUNCTION public.witness_evt_fn();
COMMENT ON EVENT TRIGGER witness_evt IS 'platform event trigger witness';
CREATE ROLE supabase_storage_admin NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE SCHEMA storage AUTHORIZATION supabase_storage_admin;
CREATE TABLE storage.objects (id integer PRIMARY KEY); ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
`,
  });

  // Target: host-provided (bootstrap superuser), then non-superuser postgres for everything else.
  dstDb.exec({ user: "ci_bootstrap", password: dstBootstrapPassword, input: blocks["host-provided"] });
  dstDb.exec({ user: "ci_bootstrap", password: dstBootstrapPassword, input: `ALTER ROLE postgres PASSWORD '${dstAdminPassword}';${NL}` });
  verifyPostgresAdminFlags(dstDb, dstBootstrapPassword, "restore");

  applyBootstrapRoles(dstDb, blocks, { adminPassword: dstAdminPassword, authenticatorPassword: dstAuthenticatorPassword, authAdminPassword: dstAuthAdminPassword });
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE ROLE ${GUARDED_RESTORE_ROLE} NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;${NL}` });

  // L1/M1/K1/P2/P3 witnesses: refuse pg_trgm in auth, pg_trgm in extensions owned by openlup_mcp_reader,
  // pg_trgm installed by supabase_auth_admin (P3, plus parity diff vs postgres-owned target), and hstore
  // installed in storage before any dump or restore statement; restore pg_trgm in extensions owned by
  // postgres with full catalogue parity and verify a stale materialized view makes row-count parity differ (P2).
  srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `CREATE DATABASE witness_ext_trgm_src;${NL}` });
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE DATABASE witness_ext_trgm_dst;${NL}` });
  try {
    const extSrcDb = createDockerPsqlClient({ container: srcContainer, database: "witness_ext_trgm_src" });
    const extDstDb = createDockerPsqlClient({ container: dstContainer, database: "witness_ext_trgm_dst" });
    for (const [caseName, setupUser, setupSql, expectedDetail, teardownSql] of [
      ["auth", "ci_bootstrap", "CREATE SCHEMA auth AUTHORIZATION supabase_auth_admin; CREATE EXTENSION pg_trgm WITH SCHEMA auth;", "pg_trgm: schema=auth, schema_owner=supabase_auth_admin, ext_owner=ci_bootstrap", "DROP EXTENSION pg_trgm; DROP SCHEMA auth;"],
      ["extensions-mcp-owner", "ci_bootstrap", "CREATE SCHEMA extensions AUTHORIZATION openlup_mcp_reader; CREATE EXTENSION pg_trgm WITH SCHEMA extensions;", "pg_trgm: schema=extensions, schema_owner=openlup_mcp_reader, ext_owner=ci_bootstrap", "DROP EXTENSION pg_trgm; DROP SCHEMA extensions;"],
      ["hstore-in-storage", "postgres", "CREATE EXTENSION pg_trgm WITH SCHEMA public; CREATE SCHEMA storage; CREATE EXTENSION hstore WITH SCHEMA storage;", "extension: name=hstore, schema=storage", "DROP EXTENSION hstore; DROP SCHEMA storage; DROP EXTENSION pg_trgm;"],
    ]) {
      extSrcDb.exec({ user: setupUser, password: setupUser === "postgres" ? srcAdminPassword : srcBootstrapPassword, input: `${setupSql}${NL}` });
      const err = captureError(() => preflightRestoreManagedShape(extSrcDb, blocks, srcBootstrapPassword));
      assert(err instanceof Error && err.message === `restore_unmanaged_shape: source failed managed-shape preflight (${expectedDetail})`, `[restore:l1/m1:${caseName}] unexpected preflight error: ${err}`);
      assert(extDstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", `[restore:l1/m1:${caseName}] target modified despite preflight refusal`);
      extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `${teardownSql}${NL}` });
    }

    // P3 witness: pg_trgm installed in public by supabase_auth_admin is refused by preflight and differs in catalogue parity.
    extSrcDb.exec({ user: "postgres", password: srcAdminPassword, input: `GRANT CREATE ON DATABASE witness_ext_trgm_src TO supabase_auth_admin; GRANT CREATE ON SCHEMA public TO supabase_auth_admin;${NL}` });
    extSrcDb.exec({ user: "supabase_auth_admin", password: srcAuthAdminPassword, input: `CREATE EXTENSION pg_trgm WITH SCHEMA public;${NL}` });
    extSrcDb.exec({ user: "postgres", password: srcAdminPassword, input: `REVOKE CREATE ON DATABASE witness_ext_trgm_src FROM supabase_auth_admin; REVOKE CREATE ON SCHEMA public FROM supabase_auth_admin;${NL}` });
    const p3Err = captureError(() => preflightRestoreManagedShape(extSrcDb, blocks, srcBootstrapPassword));
    assert(p3Err instanceof Error && p3Err.message === "restore_unmanaged_shape: source failed managed-shape preflight (pg_trgm: schema=public, schema_owner=pg_database_owner, ext_owner=supabase_auth_admin)", `[restore:p3] unexpected preflight error: ${p3Err}`);
    assert(extDstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", "[restore:p3] target modified despite preflight refusal");
    const p3SrcSnap = runCatalogueSnapshot(extSrcDb, blocks, { user: "ci_bootstrap", password: srcBootstrapPassword });
    const p3DstSnap = extDstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      tuplesOnly: true,
      variables: { excluded_schemas: "" },
      input: `BEGIN;${NL}CREATE EXTENSION pg_trgm WITH SCHEMA public;${NL}${blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK]}ROLLBACK;${NL}`,
    }).trim();
    assert(p3SrcSnap.includes("pg_trgm|public|supabase_auth_admin|") && p3DstSnap.includes("pg_trgm|public|postgres|"), `[restore:p3] expected EXTENSIONS owner rows in snapshots:${NL}${p3SrcSnap}`);
    assert(captureError(() => assertCatalogueParity(p3SrcSnap, p3DstSnap, "[restore:p3-parity]")) !== null, "[restore:p3] expected catalogue parity to differ when pg_trgm is owned by supabase_auth_admin");
    extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `DROP EXTENSION pg_trgm;${NL}` });

    extSrcDb.exec({
      user: "postgres",
      password: srcAdminPassword,
      input: [
        "CREATE SCHEMA extensions; COMMENT ON SCHEMA extensions IS 'extension schema witness'; GRANT USAGE ON SCHEMA extensions TO anon;",
        "CREATE EXTENSION pg_trgm WITH SCHEMA extensions;",
        "CREATE TABLE public.ext_trgm_docs (id integer PRIMARY KEY, title text NOT NULL); ALTER TABLE public.ext_trgm_docs ENABLE ROW LEVEL SECURITY;",
        "CREATE POLICY ext_trgm_docs_anon_read ON public.ext_trgm_docs FOR SELECT TO anon USING (true); GRANT SELECT ON TABLE public.ext_trgm_docs TO anon;",
        "CREATE INDEX ext_trgm_docs_title_trgm_idx ON public.ext_trgm_docs USING gin (title extensions.gin_trgm_ops);",
        `CREATE FUNCTION public.ext_trgm_search(q text) RETURNS SETOF public.ext_trgm_docs LANGUAGE sql STABLE SET "pg_trgm.similarity_threshold" = '0.28' AS $$ SELECT * FROM public.ext_trgm_docs WHERE extensions.similarity(title, q) > 0.1; $$;`,
        "INSERT INTO public.ext_trgm_docs VALUES (1, 'alpha'), (2, 'beta');",
        "CREATE MATERIALIZED VIEW public.ext_trgm_docs_mv AS SELECT id, title FROM public.ext_trgm_docs;",
        "INSERT INTO public.ext_trgm_docs VALUES (3, 'gamma');",
        "",
      ].join(NL),
    });
    extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `CREATE ROLE witness_ext_grantee NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB; GRANT USAGE ON SCHEMA extensions TO witness_ext_grantee;${NL}` });
    const extGrantErr = captureError(() => preflightRestoreManagedShape(extSrcDb, blocks, srcBootstrapPassword));
    assert(extGrantErr instanceof Error && extGrantErr.message.includes("restore_unmanaged_shape") && extGrantErr.message.includes("role: witness_ext_grantee"), `[restore:l1] preflight did not refuse non-managed grant on extensions: ${extGrantErr}`);
    extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `REVOKE USAGE ON SCHEMA extensions FROM witness_ext_grantee; DROP ROLE witness_ext_grantee;${NL}` });

    preflightRestoreManagedShape(extSrcDb, blocks, srcBootstrapPassword);
    preflightRestoreDatabaseCreationProperties(extSrcDb, extDstDb, blocks, { srcPassword: srcBootstrapPassword, dstPassword: dstAdminPassword });
    assert(extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, tuplesOnly: true, input: PG_TRGM_SCHEMA_SQL }).trim() === "extensions", "[restore:l1] expected source pg_trgm in extensions");
    const extMetaSql = [
      `SELECT n.nspname, pg_get_userbyid(n.nspowner), ${AGG_ACL("COALESCE(n.nspacl, acldefault('n', n.nspowner))")}, COALESCE(obj_description(n.oid, 'pg_namespace'), '') FROM pg_catalog.pg_namespace n WHERE n.nspname = 'extensions';`,
      "SELECT n.nspname, e.extname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm';",
      "SELECT pg_get_indexdef('public.ext_trgm_docs_title_trgm_idx'::regclass);",
      "SELECT proconfig::text FROM pg_catalog.pg_proc WHERE oid = 'public.ext_trgm_search(text)'::regprocedure;",
      "SELECT id, title FROM public.ext_trgm_docs ORDER BY id;",
      "",
    ].join(NL);
    const extSrcCat = runCatalogueSnapshot(extSrcDb, blocks, { user: "ci_bootstrap", password: srcBootstrapPassword });
    assert(extSrcCat.includes("extensions|postgres") && extSrcCat.includes("extensions|anon=U/postgres,postgres=UC/postgres") && extSrcCat.includes("pg_trgm|extensions|postgres|"), `[restore:l1/n1/p3] catalogue snapshot missing extensions schema/owner/extension row:${NL}${extSrcCat}`);
    const extSrcStaleRows = runRowCounts(extSrcDb, blocks, { user: "ci_bootstrap", password: srcBootstrapPassword });
    assert(extSrcStaleRows.includes("public.ext_trgm_docs=3") && extSrcStaleRows.includes("public.ext_trgm_docs_mv=2"), `[restore:p2] expected stale materialized view count (2 vs 3):${NL}${extSrcStaleRows}`);
    const extSrcMeta = extSrcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, tuplesOnly: true, input: extMetaSql }).trim();
    const extDump = dumpSourceDatabase(srcContainer, srcBootstrapPassword, "witness_ext_trgm_src", "restore:l1");
    const extFilteredToc = filterRestoreToc(must("docker", ["exec", "-i", dstContainer, "pg_restore", "--list"], { input: extDump }), { excludeHostProvidedPgTrgm: false });
    const extCreateIdx = extFilteredToc.findIndex((line) => /^\d+; \d+ \d+ EXTENSION - pg_trgm ?$/u.test(line));
    const extFnIdx = extFilteredToc.findIndex((line) => /FUNCTION public ext_trgm_search\(text\)/u.test(line));
    assert(extCreateIdx >= 0 && extFnIdx > extCreateIdx && extFilteredToc.some((line) => /^\d+; \d+ \d+ SCHEMA - extensions postgres$/u.test(line)), "[restore:l1] filtered TOC missing extensions schema or pg_trgm ordering");
    runPgRestoreToPsql({ container: dstContainer, database: "witness_ext_trgm_dst", password: dstAdminPassword, dumpBytes: extDump, tocLines: extFilteredToc, label: "restore:l1" });
    assertCatalogueParity(extSrcCat, runCatalogueSnapshot(extDstDb, blocks, { user: "postgres", password: dstAdminPassword }), "[restore:l1] catalogue");
    // P2 witness: stale materialized view on source had 2 rows; pg_restore refreshed it to 3 rows on target, so parity differs.
    const extDstRows = runRowCounts(extDstDb, blocks, { user: "ci_bootstrap", password: dstBootstrapPassword });
    assert(extDstRows.includes("public.ext_trgm_docs=3") && extDstRows.includes("public.ext_trgm_docs_mv=3"), `[restore:p2] expected refreshed materialized view on target (3):${NL}${extDstRows}`);
    assert(captureError(() => assertEqualSnapshots(extSrcStaleRows, extDstRows, "[restore:p2-stale-mv]")) !== null, "[restore:p2] expected stale materialized view on source to make row-count parity differ");
    const extDstMeta = extDstDb.exec({ user: "ci_bootstrap", password: dstBootstrapPassword, tuplesOnly: true, input: extMetaSql }).trim();
    assertEqualSnapshots(extSrcMeta, extDstMeta, "[restore:l1] extensions parity");
    assert(extDstMeta.includes("extensions|postgres|anon=U/postgres,postgres=UC/postgres|extension schema witness") && extDstMeta.includes("extensions.gin_trgm_ops") && extDstMeta.includes("pg_trgm.similarity_threshold=0.28"), `[restore:l1] missing expected metadata:${NL}${extDstMeta}`);
    assert(extDstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT count(*) FROM public.ext_trgm_search('alpha');${NL}` }).trim() === "1", "[restore:l1] ext_trgm_search failed");
    console.log(`[restore] L1/M1/P2/P3 pg_trgm extensions(postgres), supabase_auth_admin refusal/parity, and stale materialized view witnesses verified (${elapsed()})`);
  } finally {
    srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `DROP DATABASE IF EXISTS witness_ext_trgm_src;${NL}` });
    dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `DROP DATABASE IF EXISTS witness_ext_trgm_dst;${NL}` });
  }

  // Q1 database creation properties witness: a target with a different ICU locale is refused by preflight
  // before any restore statement and fails catalogue parity; recreating the target with matching ICU locale passes.
  srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `CREATE DATABASE witness_icu_src TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US';${NL}` });
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE DATABASE witness_icu_dst TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'de-DE';${NL}` });
  try {
    const icuSrcDb = createDockerPsqlClient({ container: srcContainer, database: "witness_icu_src" });
    const icuDstDb = createDockerPsqlClient({ container: dstContainer, database: "witness_icu_dst" });
    const icuErr = captureError(() => preflightRestoreDatabaseCreationProperties(icuSrcDb, icuDstDb, blocks, { srcPassword: srcBootstrapPassword, dstPassword: dstAdminPassword }));
    assert(
      icuErr instanceof Error && icuErr.message.includes("restore_db_creation_mismatch") && icuErr.message.includes("datlocale: source=en-US vs target=de-DE"),
      `[restore:q1-icu] expected preflight refusal on ICU locale mismatch, got: ${icuErr}`,
    );
    assert(icuDstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim() === "", "[restore:q1-icu] target modified despite ICU locale refusal");
    const icuSrcCat = runCatalogueSnapshot(icuSrcDb, blocks, { user: "ci_bootstrap", password: srcBootstrapPassword });
    const icuDstCat = runCatalogueSnapshot(icuDstDb, blocks, { user: "postgres", password: dstAdminPassword });
    assert(icuSrcCat.includes("|i|en-US|") && icuDstCat.includes("|i|de-DE|"), `[restore:q1-icu] expected DATABASE_CREATION rows in snapshots:${NL}${icuSrcCat}`);
    assert(captureError(() => assertCatalogueParity(icuSrcCat, icuDstCat, "[restore:q1-icu-parity]")) !== null, "[restore:q1-icu] expected catalogue parity to detect ICU locale mismatch");
    dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `DROP DATABASE witness_icu_dst; CREATE DATABASE witness_icu_dst TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'en-US';${NL}` });
    const matchedIcu = preflightRestoreDatabaseCreationProperties(icuSrcDb, icuDstDb, blocks, { srcPassword: srcBootstrapPassword, dstPassword: dstAdminPassword });
    assert(matchedIcu.datlocprovider === "i" && matchedIcu.datlocale === "en-US" && matchedIcu.encoding === "UTF8", `[restore:q1-icu] unexpected matched properties: ${JSON.stringify(matchedIcu)}`);
    console.log(`[restore] Q1 database creation properties preflight refusal (ICU en-US vs de-DE) and match verified (${elapsed()})`);
  } finally {
    srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `DROP DATABASE IF EXISTS witness_icu_src;${NL}` });
    dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `DROP DATABASE IF EXISTS witness_icu_dst;${NL}` });
  }

  // N3/N4 witnesses on a fresh target database without host-provided:
  // - N4: non-superuser postgres creates pg_trgm in public before preload call (and re-run is idempotent).
  // - N3: conditional CREATE on public revocation respects both target pre-existing grant and source grant,
  //   cleans up on failure, and N1 parity catches any remaining public schema ACL mismatch.
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE DATABASE witness_n3_n4_dst;${NL}` });
  try {
    const n3Db = createDockerPsqlClient({ container: dstContainer, database: "witness_n3_n4_dst" });
    assert(n3Db.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT to_regprocedure('public.similarity(text,text)') IS NULL;${NL}` }).trim() === "t", "[restore:n4] expected fresh database without pg_trgm");
    n3Db.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;${NL}` });
    assert(n3Db.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT public.similarity('a', 'a');${NL}` }).trim() === "1", "[restore:n4] preload call failed after non-superuser pg_trgm creation");
    n3Db.exec({ user: "postgres", password: dstAdminPassword, input: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;${NL}` });

    const n3CleanCat = runCatalogueSnapshot(n3Db, blocks, { user: "postgres", password: dstAdminPassword });
    withTempRestoreGrants(n3Db, dstAdminPassword, () => {}, { sourceHadCreate: true });
    assertTempGrantsRevoked(n3Db, dstAdminPassword, "restore:n3-source-had-create", { expectedPublicCreate: true });

    withTempRestoreGrants(n3Db, dstAdminPassword, () => {}, { sourceHadCreate: false });
    assertTempGrantsRevoked(n3Db, dstAdminPassword, "restore:n3-target-had-create", { expectedPublicCreate: true });
    const n3DirtyCat = runCatalogueSnapshot(n3Db, blocks, { user: "postgres", password: dstAdminPassword });
    assert(captureError(() => assertCatalogueParity(n3CleanCat, n3DirtyCat, "[restore:n3-parity]")) !== null, "[restore:n3] expected N1 catalogue parity to catch pre-existing target CREATE grant mismatch");

    n3Db.exec({ user: "postgres", password: dstAdminPassword, input: TEMP_RESTORE_CREATE_REVOKE_SQL });
    const n3FailErr = captureError(() => withTempRestoreGrants(n3Db, dstAdminPassword, () => { throw new Error("planted-n3-failure"); }, { sourceHadCreate: true }));
    assert(n3FailErr instanceof Error && n3FailErr.message === "planted-n3-failure", `[restore:n3] expected planted failure, got ${n3FailErr}`);
    assertTempGrantsRevoked(n3Db, dstAdminPassword, "restore:n3-source-had-create-failure", { expectedPublicCreate: false });
    console.log(`[restore] N3 conditional CREATE revocation and N4 managed-target pg_trgm creation verified (${elapsed()})`);
  } finally {
    dstDb.exec({ user: "postgres", password: dstAdminPassword, input: `DROP DATABASE IF EXISTS witness_n3_n4_dst;${NL}` });
  }

  // P1/Q1 source database & role-global mutations on main postgres database (after sub-database witnesses).
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: `ALTER DATABASE postgres SET statement_timeout = '30s';
ALTER ROLE anon IN DATABASE postgres SET statement_timeout = '5s';
REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;
ALTER ROLE authenticator SET statement_timeout = '2s';
`,
  });

  // H1/J2 preflight-refusal witness: unmanaged roles (including non-lowercase/punctuated identifiers),
  // extra membership edges (including predefined pg_monitor endpoint), and missing expected membership edges
  // are listed and refused; unreferenced roles are ignored.
  srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    input: `CREATE ROLE witness_unexpected_owner NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE ROLE witness_policy_only NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE ROLE witness_grantee_only NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE ROLE "Witness-Mixed;Role" NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE ROLE witness_unused_role NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB;
CREATE TABLE public.witness_unexpected_table (id integer PRIMARY KEY);
ALTER TABLE public.witness_unexpected_table OWNER TO witness_unexpected_owner;
CREATE POLICY witness_policy_only_pol ON public.notification_recipients FOR SELECT TO witness_policy_only USING (false);
GRANT SELECT ON TABLE public.settings TO witness_grantee_only, "Witness-Mixed;Role";
GRANT service_role TO anon;
GRANT openlup_mcp_reader TO pg_monitor;
REVOKE anon FROM authenticator GRANTED BY postgres;
`,
  });
  const preflightErr = captureError(() => preflightRestoreManagedShape(srcDb, blocks, srcBootstrapPassword));
  assert(
    preflightErr instanceof Error
      && preflightErr.message.includes("restore_unmanaged_shape")
      && preflightErr.message.includes("role: witness_unexpected_owner")
      && preflightErr.message.includes("role: witness_policy_only")
      && preflightErr.message.includes("role: witness_grantee_only")
      && preflightErr.message.includes('role: "Witness-Mixed;Role"')
      && preflightErr.message.includes("extra_membership: service_role -> anon")
      && preflightErr.message.includes("extra_membership: openlup_mcp_reader -> pg_monitor")
      && preflightErr.message.includes("missing_membership: anon -> authenticator (admin=false, inherit=false, set=true)")
      && !preflightErr.message.includes("witness_unused_role")
      && !preflightErr.message.includes("supabase_storage_admin"),
    `[restore:h1/j2] preflight refusal did not list expected roles and membership diffs: ${preflightErr}`,
  );
  assert(
    dstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      tuplesOnly: true,
      input: `SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND left(n.nspname, 8) <> 'pg_temp_' AND left(n.nspname, 14) <> 'pg_toast_temp_';${NL}`,
    }).trim() === "0",
    "[restore:h1] target database was modified despite preflight refusal",
  );
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `REVOKE openlup_mcp_reader FROM pg_monitor; REVOKE service_role FROM anon; REVOKE SELECT ON TABLE public.settings FROM witness_grantee_only, "Witness-Mixed;Role"; DROP POLICY witness_policy_only_pol ON public.notification_recipients; DROP TABLE public.witness_unexpected_table; DROP ROLE witness_unexpected_owner, witness_policy_only, witness_grantee_only, "Witness-Mixed;Role", witness_unused_role;${NL}` });
  srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `GRANT anon TO authenticator WITH INHERIT FALSE, SET TRUE;${NL}` });

  // J2 reverse direction witness: predefined pg_monitor granted to openlup_mcp_reader must also refuse.
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `GRANT pg_monitor TO openlup_mcp_reader;${NL}` });
  const pgMonRevErr = captureError(() => preflightRestoreManagedShape(srcDb, blocks, srcBootstrapPassword));
  assert(pgMonRevErr instanceof Error && pgMonRevErr.message.includes("extra_membership: pg_monitor -> openlup_mcp_reader"), `[restore:j2] expected refusal on pg_monitor -> openlup_mcp_reader: ${pgMonRevErr}`);
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: `REVOKE pg_monitor FROM openlup_mcp_reader;${NL}` });

  // H1/J2/L2/M1/Q1 preflight on clean managed-shape source (with excluded storage schema) and matching DB creation properties must succeed before dump.
  preflightRestoreManagedShape(srcDb, blocks, srcBootstrapPassword);
  preflightRestoreDatabaseCreationProperties(srcDb, dstDb, blocks, { srcPassword: srcBootstrapPassword, dstPassword: dstAdminPassword });

  const sourceHadCreate = hasGuardedRolePublicCreate(srcDb, "ci_bootstrap", srcBootstrapPassword);
  assert(!sourceHadCreate, "[restore:n3] expected source guarded role not to hold CREATE on public");

  // P2: Capture stale materialized view counts before refreshing, then refresh on source before dump per guide.
  const staleSourceRowCounts = runRowCounts(srcDb, blocks, {
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    excludedSchemas: RESTORE_EXCLUDED_SCHEMAS,
  });
  assert(staleSourceRowCounts.includes('"extensions audit".entries=2') && staleSourceRowCounts.includes('"extensions audit".entries_mv=1'), `[restore:p2] expected stale materialized view counts on source:${NL}${staleSourceRowCounts}`);
  srcDb.exec({ user: "postgres", password: srcAdminPassword, input: `REFRESH MATERIALIZED VIEW "extensions audit".entries_mv;${NL}` });

  const sourceCatalogue = runCatalogueSnapshot(srcDb, blocks, {
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    excludedSchemas: RESTORE_EXCLUDED_SCHEMAS,
  });
  const sourceRowCounts = runRowCounts(srcDb, blocks, {
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    excludedSchemas: RESTORE_EXCLUDED_SCHEMAS,
  });
  assert(sourceCatalogue.includes("extensions audit|postgres") && sourceCatalogue.includes("extensions audit|anon=U/postgres,postgres=UC/postgres"), `[restore:n1] source catalogue missing "extensions audit" schema owner/ACL:${NL}${sourceCatalogue}`);
  assert(sourceCatalogue.includes("<all>|statement_timeout=30s") && sourceCatalogue.includes("anon|statement_timeout=5s") && sourceCatalogue.includes("=c/postgres") && !sourceCatalogue.includes("=Tc/postgres"), `[restore:p1] source catalogue missing DB settings or revoked PUBLIC TEMPORARY:${NL}${sourceCatalogue}`);
  assert(sourceCatalogue.includes("authenticator|<all>|statement_timeout=2s") && sourceCatalogue.includes("anon|<current>|statement_timeout=5s") && sourceCatalogue.includes("DATABASE_CREATION"), `[restore:q1] source catalogue missing role settings or DATABASE_CREATION:${NL}${sourceCatalogue}`);
  assert(sourceCatalogue.includes("pg_trgm|public|postgres|"), `[restore:p3] source catalogue missing pg_trgm extension owner row:${NL}${sourceCatalogue}`);
  assert(sourceRowCounts.includes('"extensions audit".entries=2') && sourceRowCounts.includes('"extensions audit".entries_mv=2'), `[restore:n1/p2] source row counts missing "extensions audit" table or refreshed matview:${NL}${sourceRowCounts}`);
  assert(sourceRowCounts.includes(`supabase_migrations.schema_migrations=${migrations.length}`), "[restore] missing supabase_migrations row count");

  const dumpBytes = dumpSourceDatabase(srcContainer, srcBootstrapPassword, "postgres", "restore");
  console.log(`[restore] Source preflighted and dumped (${dumpBytes.length} bytes, ${elapsed()})`);

  // H2a/G7/H7 witness: planted restore failure passes -d, matches pg_restore's missing-archive diagnostic only,
  // asserts active temp grants outside catch, and revokes both temporary grants via finally.
  let activeGrantState = "";
  let activeGrantRefusal = "";
  const plantedError = captureError(() => withTempRestoreGrants(dstDb, dstAdminPassword, () => {
    activeGrantState = dstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT pg_has_role('postgres', '${GUARDED_RESTORE_ROLE}', 'SET'), pg_has_role('postgres', '${GUARDED_RESTORE_ROLE}', 'USAGE'), has_schema_privilege('${GUARDED_RESTORE_ROLE}', 'public', 'CREATE');${NL}` }).trim();
    activeGrantRefusal = dstDb.execExpectFail({ user: "postgres", password: dstAdminPassword, input: roleSafetySql });
    must("docker", ["exec", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer, "pg_restore", "--exit-on-error", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "/nonexistent.dump"], {}, [dstAdminPassword]);
  }, { sourceHadCreate }));
  assert(activeGrantState === "t|t|t", `[restore] expected active temp SET, USAGE, and public CREATE grants, got ${activeGrantState}`);
  assert(activeGrantRefusal.includes("channel_purchase_writer_role_unsafe"), `[restore] expected role-safety failure while temp grant active: ${activeGrantRefusal}`);
  assert(plantedError instanceof Error && /pg_restore:\s+error:\s+could not open input file "\/nonexistent\.dump":\s+No such file or directory/u.test(plantedError.message), `[restore:h7] expected pg_restore missing-archive diagnostic, got: ${plantedError}`);
  assertTempGrantsRevoked(dstDb, dstAdminPassword, "restore:planted-failure");

  // G1/H4/G7/H2a/L2/N3: Filter TOC for excluded items (including COMMENT on excluded event trigger) and run one pg_restore pass.
  const tocText = must("docker", ["exec", "-i", dstContainer, "pg_restore", "--list"], { input: dumpBytes });
  assert(/EVENT TRIGGER - witness_evt /u.test(tocText) && /COMMENT - EVENT TRIGGER witness_evt /u.test(tocText) && !/SCHEMA - storage\b/u.test(tocText), "[restore:h4/l2] raw archive TOC missing event trigger witness or failed to exclude storage");
  const restoreTocLines = filterRestoreToc(tocText, { excludeHostProvidedPgTrgm: true });
  assert(!restoreTocLines.some((line) => /witness_evt\b/u.test(line) && !/witness_evt_fn/u.test(line)), "[restore:h4] filtered TOC retained excluded event trigger or its COMMENT entry");
  assert(restoreTocLines.some((line) => /SCHEMA - supabase_migrations /u.test(line)) && restoreTocLines.some((line) => /TABLE supabase_migrations schema_migrations /u.test(line)), "[restore] filtered TOC missing supabase_migrations schema/table");
  withTempRestoreGrants(dstDb, dstAdminPassword, () => runPgRestoreToPsql({ container: dstContainer, password: dstAdminPassword, dumpBytes, tocLines: restoreTocLines, prefixSql: `SELECT public.similarity('a', 'a');${NL}`, label: "restore" }), { sourceHadCreate });

  // H2a/G7/H4/L2/N3: Assert temporary grants revoked, role-safety block passes, zero event triggers, and no storage schema on target.
  assertTempGrantsRevoked(dstDb, dstAdminPassword, "restore:post-restore", { expectedPublicCreate: sourceHadCreate });
  assert(dstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT to_regnamespace('storage') IS NULL;${NL}` }).trim() === "t", "[restore:l2] expected storage schema absent on target");
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: roleSafetySql });
  assert(dstDb.exec({ user: "postgres", password: dstAdminPassword, tuplesOnly: true, input: `SELECT count(*) FROM pg_catalog.pg_event_trigger;${NL}` }).trim() === "0", "[restore:h4] expected zero event triggers on restored target");
  console.log(`[restore] Single-pass non-superuser pg_restore complete, temp grants revoked, and role-safety block passed (${elapsed()})`);

  // P1/Q1 witness: skipping step 5 (database privileges, database settings, and per-role settings) makes catalogue
  // parity differ (including authenticator statement_timeout 8s vs 2s); applying step 5 as non-superuser postgres
  // makes ALTER ROLE authenticator SET statement_timeout = '2s' survive and restores parity; forbidden settings fail loudly.
  dstDb.exec({ user: "supabase_auth_admin", password: dstAuthAdminPassword, input: blocks["auth-host-grants"] });
  const preDbPropsCatalogue = runCatalogueSnapshot(dstDb, blocks, { user: "postgres", password: dstAdminPassword });
  const p1SkippedErr = captureError(() => assertCatalogueParity(sourceCatalogue, preDbPropsCatalogue, "[restore:p1/q1-skipped]"));
  assert(
    p1SkippedErr instanceof Error
      && !preDbPropsCatalogue.includes("statement_timeout=30s")
      && preDbPropsCatalogue.includes("=Tc/postgres")
      && preDbPropsCatalogue.includes("authenticator|<all>|statement_timeout=8s")
      && !preDbPropsCatalogue.includes("authenticator|<all>|statement_timeout=2s"),
    `[restore:p1/q1] expected catalogue parity to differ when step 5 is skipped: ${p1SkippedErr}`,
  );
  applySourceDatabaseProperties(srcDb, dstDb, blocks, { srcUser: "ci_bootstrap", srcPassword: srcBootstrapPassword, dstPassword: dstAdminPassword });
  const superDbSettingErr = dstDb.execExpectFail({ user: "postgres", password: dstAdminPassword, input: `ALTER DATABASE postgres SET log_statement TO 'all';${NL}` });
  assert(superDbSettingErr.includes('permission denied to set parameter "log_statement"'), `[restore:p1/n2] expected superuser-only database setting to fail loudly: ${superDbSettingErr}`);
  const superRoleGeneratedSql = srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    tuplesOnly: true,
    input: `BEGIN;${NL}ALTER ROLE authenticator SET log_statement = 'all';${NL}${blocks[RESTORE_DB_PROPERTIES_BLOCK]}ROLLBACK;${NL}`,
  });
  assert(superRoleGeneratedSql.includes("ALTER ROLE authenticator SET log_statement TO 'all';"), `[restore:q1] restore-db-properties did not emit superuser role setting:${NL}${superRoleGeneratedSql}`);
  const superRoleSettingErr = dstDb.execExpectFail({ user: "postgres", password: dstAdminPassword, input: `BEGIN;${NL}${superRoleGeneratedSql}${NL}ROLLBACK;${NL}` });
  assert(superRoleSettingErr.includes('permission denied to set parameter "log_statement"'), `[restore:q1] expected superuser-only role setting from restore-db-properties to fail loudly: ${superRoleSettingErr}`);

  const targetCatalogue = runCatalogueSnapshot(dstDb, blocks, { user: "postgres", password: dstAdminPassword });
  const { sourceBypassRls, targetBypassRls } = assertCatalogueParity(sourceCatalogue, targetCatalogue, "[restore] catalogue");
  assert(
    sourceBypassRls.includes("postgres|t") && sourceBypassRls.includes("service_role|t")
      && targetBypassRls.includes("postgres|f") && targetBypassRls.includes("service_role|f"),
    `[restore:q1] expected ROLE_BYPASSRLS to report t on source and f on target: src=${sourceBypassRls.join(",")} dst=${targetBypassRls.join(",")}`,
  );
  assert(targetCatalogue.includes("authenticator|<all>|statement_timeout=2s"), "[restore:q1] authenticator statement_timeout=2s did not survive in target catalogue");
  assert(
    dstDb.exec({ user: "authenticator", password: dstAuthenticatorPassword, tuplesOnly: true, input: `SHOW statement_timeout;${NL}` }).trim() === "2s",
    "[restore:q1] authenticator live session did not observe statement_timeout = 2s after restore",
  );

  const targetRowCounts = runRowCounts(dstDb, blocks, { user: "ci_bootstrap", password: dstBootstrapPassword });
  assertEqualSnapshots(sourceRowCounts, targetRowCounts, "[restore] row counts");
  assert(captureError(() => assertEqualSnapshots(staleSourceRowCounts, targetRowCounts, "[restore:p2-main-stale]")) !== null, "[restore:p2] expected pre-refresh stale source row counts to differ from restored target");

  // G4/S9/J2/N1/Q1 witnesses: FORCE RLS, global default ACL, typacl, literal pg_ prefix, pg_ predefined endpoints,
  // N1 "extensions audit" anon grants, and Q1 role globals (rolinherit, rolcanlogin, rolconnlimit, rolvaliduntil,
  // target rolbypassrls, cluster-wide and other-database pg_db_role_setting).
  for (const [caseName, mutationSql, expectedToken] of [
    ["force-rls", "ALTER TABLE public.notification_recipients NO FORCE ROW LEVEL SECURITY;", null],
    ["global-default-acl", "ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO openlup_mcp_reader;", null],
    ["type-acl", "GRANT USAGE ON TYPE public.notification_recipients TO openlup_mcp_reader;", null],
    ["pg-prefix-escape", "CREATE ROLE pgx_prefix_witness NOLOGIN; GRANT openlup_mcp_reader TO pgx_prefix_witness;", "pgx_prefix_witness"],
    ["pg-predefined-endpoint", "GRANT openlup_mcp_reader TO pg_monitor;", "pg_monitor"],
    ["extensions-audit-schema-grant", 'REVOKE USAGE ON SCHEMA "extensions audit" FROM anon;', null],
    ["extensions-audit-table-grant", 'REVOKE SELECT ON TABLE "extensions audit".entries FROM anon;', null],
    ["role-inherit", "ALTER ROLE authenticator INHERIT;", null],
    ["role-canlogin", "ALTER ROLE openlup_mcp_reader LOGIN;", null],
    ["role-connlimit", "ALTER ROLE authenticator CONNECTION LIMIT 10;", null],
    ["role-validuntil", "ALTER ROLE authenticator VALID UNTIL '2030-01-01 00:00:00+00';", "2030-01-01T00:00:00.000000Z"],
    ["role-validuntil-neg-inf", "ALTER ROLE authenticator VALID UNTIL '-infinity';", "authenticator|f|t|-1|-infinity"],
    ["role-bypassrls", "ALTER ROLE service_role BYPASSRLS;", "service_role|t"],
    ["role-setting-global", "ALTER ROLE authenticator SET statement_timeout = '8s';", null],
    ["role-setting-other-db", "ALTER ROLE authenticator IN DATABASE template1 SET work_mem = '16MB';", "authenticator|template1|work_mem=16MB"],
  ]) {
    const mutatedSnapshot = dstDb.exec({
      user: "ci_bootstrap",
      password: dstBootstrapPassword,
      tuplesOnly: true,
      variables: { excluded_schemas: "" },
      input: `BEGIN;${NL}${mutationSql}${NL}${blocks[RESTORE_CATALOGUE_SNAPSHOT_BLOCK]}ROLLBACK;${NL}`,
    }).trim();
    if (expectedToken) {
      assert(mutatedSnapshot.includes(expectedToken), `[restore] catalogue snapshot missing expected token ${expectedToken} for ${caseName}`);
    }
    assert(captureError(() => assertCatalogueParity(sourceCatalogue, mutatedSnapshot, `[restore:${caseName}]`)) !== null, `[restore] expected catalogue parity to detect ${caseName} difference`);
  }
  const mutatedRowCounts = dstDb.exec({
    user: "ci_bootstrap",
    password: dstBootstrapPassword,
    tuplesOnly: true,
    variables: { excluded_schemas: "" },
    input: `BEGIN;${NL}DELETE FROM "extensions audit".entries;${NL}${blocks[RESTORE_ROW_COUNTS_BLOCK]}ROLLBACK;${NL}`,
  }).trim();
  assert(captureError(() => assertEqualSnapshots(sourceRowCounts, mutatedRowCounts, "[restore:extensions-audit-row-count]")) !== null, '[restore:n1] expected row counts to detect "extensions audit" row change');
  console.log(`[restore] N1/Q1 full-user-schema, role-global, and DB-creation catalogue parity plus row-count parity verified (${elapsed()})`);

  dstDb.exec({
    user: "postgres",
    password: dstAdminPassword,
    input: `INSERT INTO openlup_admin.bypass_role (role) VALUES ('service_role'::regrole), ('postgres'::regrole) ON CONFLICT DO NOTHING;${NL}`,
  });

  await runBypassAndServiceWitnesses(ctx, {
    label: "restore",
    db: dstDb,
    adminPassword: dstAdminPassword,
    bootstrapPassword: dstBootstrapPassword,
    alreadySeededRecipientId: seededRecipientId,
    authContainerName: `openlup-managed-services-dst-auth-${runToken}`,
    pgrstContainerName: `openlup-managed-services-dst-rest-${runToken}`,
    authDbUrl: `postgres://supabase_auth_admin:${dstAuthAdminPassword}@dstdb:5432/postgres?search_path=auth&sslmode=disable`,
    pgrstDbUri: `postgres://authenticator:${dstAuthenticatorPassword}@dstdb:5432/postgres?sslmode=disable`,
    jwtSecret,
    userPassword,
    networkArgs: ["--network", network],
  });
}

async function runSuppliedDatabaseMode(ctx, parsed, deps) {
  const { runToken, postgresImage, labels, tracker, elapsed } = ctx;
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
    must("docker", ["network", "create", network], {}, secrets);
    tracker.trackNetwork(network);
    networkArgs = ["--network", network, ...(parsed.isLoopback ? ["--add-host=host.docker.internal:host-gateway"] : [])];
  }

  tracker.trackContainer(clientContainer);
  must("docker", ["run", "-d", "--name", clientContainer, "--pull=never", ...labels, "--tmpfs", "/var/lib/postgresql/data", ...networkArgs, "--entrypoint", "sleep", postgresImage, "infinity"], {}, secrets);
  assertNoVolumeMounts(clientContainer, "supplied psql client");

  const db = createDockerPsqlClient({ container: clientContainer, host: containerDbHost, port: parsed.port, database: parsed.database, sslmode: parsed.sslmode, secrets });

  // J1/H5/J4: BEFORE ANY OTHER STATEMENT (and before resolving/pulling Auth or PostgREST) — refuse non-empty DB or existing bootstrap roles.
  const existingCatalogues = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: EMPTY_DATABASE_CHECK_SQL }).trim().split(NL).filter(Boolean);
  assert(existingCatalogues.length === 0, `database_not_empty: refused --database-url because database already contains user objects in catalogues (${existingCatalogues.join(", ")}); the mode needs a fresh, disposable instance`, secrets);
  const existingRoles = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: EXISTING_BOOTSTRAP_ROLES_CHECK_SQL }).trim().split(NL).filter(Boolean);
  assert(existingRoles.length === 0, `cluster_roles_exist: refused --database-url because bootstrap roles already exist in this cluster (${existingRoles.join(", ")}); the mode needs a fresh, disposable instance`, secrets);
  console.log(`[supplied] Emptiness and fresh-cluster role checks passed before any other statement (${elapsed()})`);

  const adminRoleCheck = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: `SELECT current_user, rolsuper, rolreplication, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user;${NL}` }).trim();
  const [currentUser, rolsuper, rolreplication, rolbypassrls] = adminRoleCheck.split("|");
  assert(rolsuper === "f" && rolreplication === "f" && rolbypassrls === "f", `[supplied] administrator ${currentUser} holds forbidden privilege (${adminRoleCheck})`, secrets);
  assert(currentUser === "postgres", `[supplied] administrator role must be postgres (got ${currentUser})`, secrets);

  // J4: Resolve and pull Auth + PostgREST only after emptiness and cluster-role checks pass.
  const [authPin, postgrestPin] = [deps.readCiImage("managed-services-auth"), deps.readCiImage("managed-services-postgrest")];
  const [authImage, postgrestImage] = await Promise.all([deps.pullWithRetry(authPin), deps.pullWithRetry(postgrestPin)]);
  const fullCtx = {
    ...ctx,
    blocks: deps.readGuideSqlBlocks(root, ALL_GUIDE_SQL_BLOCKS),
    migrations: deps.readManagedMigrationChain(root),
    authPin,
    authImage,
    postgrestPin,
    postgrestImage,
  };

  db.exec({ user: parsed.user, password: parsed.password, input: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;${NL}` });
  const installedPgTrgmSchema = db.exec({ user: parsed.user, password: parsed.password, tuplesOnly: true, input: PG_TRGM_SCHEMA_SQL }).trim();
  assert(installedPgTrgmSchema === "public", `pg_trgm_wrong_schema: expected pg_trgm extnamespace public after creation, got ${installedPgTrgmSchema || "<missing>"}`, secrets);
  console.log(`[supplied] pg_trgm verified in public; postgres flags f|f|f verified (${elapsed()})`);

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
  const { databaseUrl } = parseCliArgs(argv);
  const parsedDb = databaseUrl ? parseDatabaseUrl(databaseUrl) : null;
  const secrets = parsedDb ? parsedDb.secrets : [];
  const deps = { readCiImage, pullWithRetry, readGuideSqlBlocks, readManagedMigrationChain, ...depsOverrides };
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;
  const tracker = createResourceTracker();

  const onSignal = (signal) => {
    const errors = tracker.cleanup();
    if (errors.length) console.error(`Owned resource cleanup failed on ${signal}:${NL}${redactSensitiveText(errors.join(NL), secrets)}`);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const baseCtx = { runToken: randomHex(6), labels: disposableLabelArgs({ lane: "managed-services" }), tracker, elapsed };
    if (parsedDb) {
      const postgresImage = await deps.pullWithRetry(deps.readCiImage("install-proof-postgres"));
      await runSuppliedDatabaseMode({ ...baseCtx, postgresImage }, parsedDb, deps);
    } else {
      const blocks = deps.readGuideSqlBlocks(root, ALL_GUIDE_SQL_BLOCKS);
      const migrations = deps.readManagedMigrationChain(root);
      const [postgresPin, authPin, postgrestPin] = [deps.readCiImage("install-proof-postgres"), deps.readCiImage("managed-services-auth"), deps.readCiImage("managed-services-postgrest")];
      const [postgresImage, authImage, postgrestImage] = await Promise.all([deps.pullWithRetry(postgresPin), deps.pullWithRetry(authPin), deps.pullWithRetry(postgrestPin)]);
      console.log(`Pinned images ready (${elapsed()})`);
      const ctx = { ...baseCtx, blocks, migrations, postgresImage, authImage, authPin, postgrestImage, postgrestPin };
      await runReplayLeg(ctx);
      await runRestoreLeg(ctx);
    }
  } catch (error) {
    throw new Error(redactSensitiveText(error instanceof Error ? error.message : "managed-services lane failed", secrets));
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    const cleanupErrors = tracker.cleanup();
    if (cleanupErrors.length) {
      console.error(`Owned resource cleanup failed:${NL}${redactSensitiveText(cleanupErrors.join(NL), secrets)}`);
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
