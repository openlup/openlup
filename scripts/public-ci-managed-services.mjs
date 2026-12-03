// Replays the shipped managed SQL chain without PostgreSQL superuser using the
// exact fenced SQL blocks from the plain-PostgreSQL reader guide, supports
// --database-url against a supplied empty non-superuser database, and exercises
// pinned Supabase Auth + PostgREST.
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
export const BOOTSTRAP_MANAGED_ROLES = Object.freeze([
  "anon", "authenticated", "service_role", "authenticator", "supabase_auth_admin", "openlup_mcp_reader",
]);
export const DATABASE_URL_PARAM_TO_PG_ENV = Object.freeze({
  sslmode: "PGSSLMODE",
  sslnegotiation: "PGSSLNEGOTIATION",
  sslcompression: "PGSSLCOMPRESSION",
  sslcert: "PGSSLCERT",
  sslkey: "PGSSLKEY",
  sslcertmode: "PGSSLCERTMODE",
  sslrootcert: "PGSSLROOTCERT",
  sslcrl: "PGSSLCRL",
  sslcrldir: "PGSSLCRLDIR",
  sslsni: "PGSSLSNI",
  ssl_min_protocol_version: "PGSSLMINPROTOCOLVERSION",
  ssl_max_protocol_version: "PGSSLMAXPROTOCOLVERSION",
  channel_binding: "PGCHANNELBINDING",
  connect_timeout: "PGCONNECT_TIMEOUT",
  application_name: "PGAPPNAME",
});
export const ALLOWED_DATABASE_URL_PARAMS = Object.freeze(Object.keys(DATABASE_URL_PARAM_TO_PG_ENV));
const ALLOWED_DATABASE_URL_PARAM_SET = new Set(ALLOWED_DATABASE_URL_PARAMS);

const ALL_GUIDE_SQL_BLOCKS = Object.freeze([
  ...SQL_BLOCK_NAMES,
  GUARDED_FIX_CALL_BLOCK,
]);
const MARKER_PATTERN = /^<!-- openlup-sql: ([a-z0-9-]+) -->$/u;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const FENCE = "```";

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
  const canonicalParams = new URLSearchParams();
  for (const [key, value] of parsed.searchParams.entries()) {
    if (!ALLOWED_DATABASE_URL_PARAM_SET.has(key)) {
      const safeKey = /^[a-z0-9_-]{1,64}$/iu.test(key) ? key : "<invalid>";
      throw new Error(`database_url_invalid: unsupported --database-url query parameter ${safeKey}`);
    }
    canonicalParams.set(key, value);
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

export function buildPostgresUri({ user, password, host, port, database, searchParams, extraParams = {} }) {
  const bareHost = stripIpv6Brackets(host);
  const formattedHost = bareHost.includes(":") ? `[${bareHost}]` : bareHost;
  const params = new URLSearchParams(searchParams ?? []);
  for (const [key, value] of Object.entries(extraParams)) params.set(key, value);
  const query = params.toString();
  const encodedPassword = password ? `:${encodeURIComponent(password)}` : "";
  return `postgres://${encodeURIComponent(user)}${encodedPassword}@${formattedHost}:${port}/${encodeURIComponent(database)}${query ? `?${query}` : ""}`;
}

export function buildPsqlArgs({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", searchParams = null, user, password, singleTransaction = false, tuplesOnly = false, quiet = true }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  const pgEnv = new Map();
  if (sslmode) pgEnv.set("PGSSLMODE", sslmode);
  if (searchParams) {
    const entries = searchParams instanceof URLSearchParams
      ? searchParams.entries()
      : Array.isArray(searchParams)
        ? searchParams
        : Object.entries(searchParams);
    for (const [key, value] of entries) {
      const envVar = DATABASE_URL_PARAM_TO_PG_ENV[key];
      if (!envVar) {
        const safeKey = /^[a-z0-9_-]{1,64}$/iu.test(key) ? key : "<invalid>";
        throw new Error(`database_url_invalid: unsupported psql connection parameter ${safeKey}`);
      }
      if (value !== "" && value !== null && value !== undefined) pgEnv.set(envVar, String(value));
    }
  }
  for (const [envVar, value] of pgEnv) args.push("-e", `${envVar}=${value}`);
  args.push(container, "psql", "-X");
  if (quiet) args.push("-q");
  args.push("-v", "ON_ERROR_STOP=1");
  if (tuplesOnly) args.push("-t", "-A");
  if (singleTransaction) args.push("-1");
  args.push("-h", stripIpv6Brackets(host), "-p", String(port), "-U", user, "-d", database);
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

function createDockerPsqlClient({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", searchParams = null, secrets = [] }) {
  const base = { container, host, port, database, sslmode, searchParams };
  return {
    exec({ user, password, input, singleTransaction = false, tuplesOnly = false }) {
      const args = buildPsqlArgs({ ...base, user, password, singleTransaction, tuplesOnly, quiet: true });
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

async function runBypassAndServiceWitnesses(ctx, {
  label, db, adminUser = "postgres", adminPassword, bootstrapPassword = null,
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

  const db = createDockerPsqlClient({
    container: clientContainer,
    host: containerDbHost,
    port: parsed.port,
    database: parsed.database,
    searchParams: parsed.searchParams,
    secrets,
  });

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
