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
export const SQL_BLOCK_NAMES = Object.freeze([
  "host-provided",
  "bootstrap-roles",
  "auth-host-grants",
  "bypass-policies",
]);
export const GUARDED_FIX_CALL_BLOCK = "guarded-fix-call";
export const RESTORE_OWNER_QUERY_BLOCK = "restore-object-owners";

const ROLE_SAFETY_MIGRATION = "20261030122000_channel_purchased_source.sql";
const GUARDED_RESTORE_ROLES = Object.freeze(["openlup_channel_purchase_writer"]);
const SAFE_PG_IDENT = /^[a-z_][a-z0-9_]*$/u;
const MARKER_PATTERN = /^<!-- openlup-sql: ([a-z0-9-]+) -->$/u;
const NL = String.fromCharCode(10);
const TAB = String.fromCharCode(9);
const NUL = String.fromCharCode(0);
const FENCE = "```";

export const EMPTY_DATABASE_CHECK_SQL = [
  "SELECT n.nspname || '.' || c.relname || ' (' || c.relkind::text || ')'",
  "FROM pg_catalog.pg_class c",
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S')",
  "  AND n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')",
  "ORDER BY 1",
  "LIMIT 20;",
  "",
].join(NL);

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

// Extract lines 18-31 (the role-safety DO block) from 20261030122000_channel_purchased_source.sql.
export function extractRoleSafetyBlock(migrations) {
  const migration = migrations.find((entry) => entry.name === ROLE_SAFETY_MIGRATION);
  if (!migration) throw new Error(`missing committed migration ${ROLE_SAFETY_MIGRATION}`);
  const lines = migration.sql.split(NL);
  const slice = lines.slice(17, 32).join(NL);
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
    throw new Error(`unknown argument: ${arg}`);
  }
  return { databaseUrl };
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
  const host = parsed.hostname;
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/u, ""));
  const user = decodeURIComponent(parsed.username);
  const password = decodeURIComponent(parsed.password);
  const port = parsed.port ? Number(parsed.port) : 5432;
  if (!host || !database || !user || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("database_url_invalid: --database-url must include user, host, valid port, and database name");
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

export function buildNonSuperuserCreateRoleSql(role) {
  if (!SAFE_PG_IDENT.test(role.rolname)) {
    throw new Error(`refused unsafe owner role identifier: ${role.rolname}`);
  }
  if (role.rolsuper || role.rolreplication || role.rolbypassrls) {
    throw new Error(
      `refused privileged owner role ${role.rolname} (super=${role.rolsuper}, replication=${role.rolreplication}, bypassrls=${role.rolbypassrls})`,
    );
  }
  const attrs = [
    role.rolcanlogin ? "LOGIN" : "NOLOGIN",
    role.rolinherit ? "INHERIT" : "NOINHERIT",
    role.rolcreaterole ? "CREATEROLE" : "NOCREATEROLE",
    role.rolcreatedb ? "CREATEDB" : "NOCREATEDB",
  ];
  return `CREATE ROLE ${role.rolname} ${attrs.join(" ")};`;
}

export function filterRestoreToc(tocText, { guardedRoles = GUARDED_RESTORE_ROLES, excludeHostProvidedPgTrgm = true } = {}) {
  const guardedSet = new Set(guardedRoles);
  const mainLines = [];
  const guardedAclByRole = new Map(guardedRoles.map((role) => [role, []]));

  for (const line of tocText.split(NL)) {
    if (!line) continue;
    if (/^\d+; \d+ \d+ SCHEMA - auth /u.test(line)) continue;
    if (/^\d+; \d+ \d+ EVENT TRIGGER /u.test(line)) continue;
    if (excludeHostProvidedPgTrgm && /^\d+; \d+ \d+ EXTENSION - pg_trgm /u.test(line)) continue;
    if (excludeHostProvidedPgTrgm && /^\d+; \d+ \d+ COMMENT - EXTENSION pg_trgm /u.test(line)) continue;
    if (/^\d+; \d+ \d+ ACL /u.test(line)) {
      const owner = line.trimEnd().split(" ").at(-1);
      if (owner && guardedSet.has(owner)) {
        guardedAclByRole.get(owner).push(line);
        continue;
      }
    }
    mainLines.push(line);
  }

  return { mainLines, guardedAclByRole };
}

function buildPostgresUri({ user, password, host, port, database, searchParams, extraParams = {} }) {
  const encodedUser = encodeURIComponent(user);
  const encodedPassword = password ? `:${encodeURIComponent(password)}` : "";
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const params = new URLSearchParams(searchParams ?? []);
  for (const [key, value] of Object.entries(extraParams)) {
    params.set(key, value);
  }
  const query = params.toString();
  return `postgres://${encodedUser}${encodedPassword}@${formattedHost}:${port}/${encodeURIComponent(database)}${query ? `?${query}` : ""}`;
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

function redactArgs(args, secrets = []) {
  return args.map((arg) => redactSensitiveText(arg, secrets));
}

function must(command, args, options = {}, secrets = []) {
  const result = run(command, args, options);
  if (result.error) throw new Error(redactSensitiveText(result.error.message, secrets));
  if (result.status !== 0) {
    const details = redactSensitiveText(result.stderr || result.stdout, secrets);
    throw new Error(`${command} ${redactArgs(args, secrets).join(" ")} exited ${result.status}${NL}${details}`);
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
      const { port } = address;
      server.close((error) => (error ? reject(error) : resolvePort(port)));
    });
  });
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

function createResourceTracker() {
  const containers = [];
  const networks = [];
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
    for (const network of [...networks].reverse()) {
      const removed = run("docker", ["network", "rm", network]);
      if (removed.error || (removed.status !== 0 && !/not found|No such network/iu.test(removed.stderr))) {
        cleanupErrors.push(`network ${network}: ${removed.stderr || removed.error?.message || "unknown error"}`);
      }
    }
    return cleanupErrors;
  };

  return {
    trackContainer(name) {
      containers.push(name);
    },
    trackNetwork(name) {
      networks.push(name);
    },
    cleanup,
  };
}

function createDockerPsqlClient({ container, host = "127.0.0.1", port = 5432, database = "postgres", sslmode = "", secrets = [] }) {
  const buildArgs = ({ user, password, singleTransaction = false, tuplesOnly = false, quiet = true }) => {
    const args = ["exec", "-i"];
    if (password) args.push("-e", `PGPASSWORD=${password}`);
    if (sslmode) args.push("-e", `PGSSLMODE=${sslmode}`);
    args.push(container, "psql", "-X");
    if (quiet) args.push("-q");
    args.push("-v", "ON_ERROR_STOP=1");
    if (tuplesOnly) args.push("-t", "-A");
    if (singleTransaction) args.push("-1");
    args.push("-h", host, "-p", String(port), "-U", user, "-d", database);
    return args;
  };

  return {
    exec({ user, password, input, singleTransaction = false, tuplesOnly = false }) {
      const args = buildArgs({ user, password, singleTransaction, tuplesOnly, quiet: true });
      return must("docker", args, { input }, secrets);
    },
    execExpectFail({ user, password, input }) {
      const args = buildArgs({ user, password, quiet: false });
      const result = run("docker", args, { input });
      if (result.error) throw new Error(redactSensitiveText(result.error.message, secrets));
      if (result.status === 0) throw new Error("expected psql statement to fail, but it succeeded");
      return redactSensitiveText(`${result.stderr}${NL}${result.stdout}`, secrets);
    },
  };
}

async function startPostgresContainer({ name, alias, network, postgresImage, labels, bootstrapPassword, tracker, publishLoopback = false }) {
  tracker.trackContainer(name);
  const runArgs = [
    "run", "-d", "--name", name, "--pull=never", ...labels,
    "--tmpfs", "/var/lib/postgresql/data",
    "--network", network, "--network-alias", alias,
  ];
  if (publishLoopback) {
    runArgs.push("-p", "127.0.0.1:0:5432");
  }
  runArgs.push(
    "-e", "POSTGRES_USER=ci_bootstrap",
    "-e", `POSTGRES_PASSWORD=${bootstrapPassword}`,
    "-e", "POSTGRES_DB=postgres",
    postgresImage,
  );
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

const CATALOGUE_SNAPSHOT_SQL = [
  "SELECT 'POLICIES';",
  "SELECT n.nspname, c.relname, p.polname, p.polpermissive, p.polcmd,",
  "       (SELECT array_agg(CASE WHEN r = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(r) END ORDER BY r) FROM unnest(p.polroles) r),",
  "       pg_get_expr(p.polqual, p.polrelid), pg_get_expr(p.polwithcheck, p.polrelid)",
  "FROM pg_catalog.pg_policy p",
  "JOIN pg_catalog.pg_class c ON c.oid = p.polrelid",
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'OWNERS_SCHEMA';",
  "SELECT n.nspname, pg_get_userbyid(n.nspowner)",
  "FROM pg_catalog.pg_namespace n",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "ORDER BY 1;",
  "",
  "SELECT 'OWNERS_REL';",
  "SELECT n.nspname, c.relkind, c.relname, pg_get_userbyid(c.relowner)",
  "FROM pg_catalog.pg_class c",
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'OWNERS_PROC';",
  "SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid), pg_get_userbyid(p.proowner)",
  "FROM pg_catalog.pg_proc p",
  "JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'OWNERS_TYPE';",
  "SELECT n.nspname, t.typname, t.typtype, pg_get_userbyid(t.typowner)",
  "FROM pg_catalog.pg_type t",
  "JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace",
  "WHERE t.typtype IN ('c', 'd', 'e', 'r', 'm')",
  "  AND n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = t.oid AND d.deptype = 'e')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'ACL_SCHEMA';",
  "SELECT n.nspname,",
  "       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a)",
  "FROM pg_catalog.pg_namespace n",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "ORDER BY 1;",
  "",
  "SELECT 'ACL_REL';",
  "SELECT n.nspname, c.relkind, c.relname,",
  "       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's'::\"char\" ELSE 'r'::\"char\" END, c.relowner))) a)",
  "FROM pg_catalog.pg_class c",
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')",
  "  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'ACL_COL';",
  "SELECT n.nspname, c.relname, a.attname,",
  "       (SELECT string_agg(x::text, ',' ORDER BY x::text) FROM unnest(a.attacl) x)",
  "FROM pg_catalog.pg_attribute a",
  "JOIN pg_catalog.pg_class c ON c.oid = a.attrelid",
  "JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND a.attacl IS NOT NULL",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'ACL_PROC';",
  "SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid),",
  "       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(COALESCE(p.proacl, acldefault('f', p.proowner))) a)",
  "FROM pg_catalog.pg_proc p",
  "JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "  AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'ACL_DEFAULT';",
  "SELECT n.nspname, pg_get_userbyid(d.defaclrole), d.defaclobjtype,",
  "       (SELECT string_agg(a::text, ',' ORDER BY a::text) FROM unnest(d.defaclacl) a)",
  "FROM pg_catalog.pg_default_acl d",
  "JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace",
  "WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "ORDER BY 1, 2, 3;",
  "",
  "SELECT 'MEMBERSHIPS';",
  "SELECT r.rolname, m.rolname, g.rolname, am.admin_option, am.inherit_option, am.set_option",
  "FROM pg_catalog.pg_auth_members am",
  "JOIN pg_catalog.pg_roles r ON r.oid = am.roleid",
  "JOIN pg_catalog.pg_roles m ON m.oid = am.member",
  "JOIN pg_catalog.pg_roles g ON g.oid = am.grantor",
  "WHERE r.rolname NOT LIKE 'pg_%' AND m.rolname NOT LIKE 'pg_%'",
  "ORDER BY 1, 2, 3;",
  "",
].join(NL);

const ROW_COUNTS_SQL = [
  "DO $$",
  "DECLARE",
  "  v_rec record;",
  "  v_cnt bigint;",
  "BEGIN",
  "  CREATE TEMP TABLE _row_counts (rel text PRIMARY KEY, cnt bigint NOT NULL) ON COMMIT DROP;",
  "  FOR v_rec IN",
  "    SELECT n.nspname, c.relname",
  "    FROM pg_catalog.pg_class c",
  "    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace",
  "    WHERE n.nspname IN ('public', 'auth', 'private', 'openlup_admin', 'supabase_migrations')",
  "      AND c.relkind IN ('r', 'p')",
  "      AND NOT c.relispartition",
  "    ORDER BY n.nspname, c.relname",
  "  LOOP",
  "    EXECUTE format('SELECT count(*) FROM %I.%I', v_rec.nspname, v_rec.relname) INTO v_cnt;",
  "    INSERT INTO _row_counts (rel, cnt) VALUES (v_rec.nspname || '.' || v_rec.relname, v_cnt);",
  "  END LOOP;",
  "END $$;",
  "SELECT rel || '=' || cnt FROM _row_counts ORDER BY rel;",
  "",
].join(NL);

function captureRowCounts(db, { user, password }) {
  return db.exec({ user, password, singleTransaction: true, tuplesOnly: true, input: ROW_COUNTS_SQL }).trim();
}

function assertEqualSnapshots(leftText, rightText, label) {
  if (leftText === rightText) return;
  const leftLines = leftText.split(NL);
  const rightLines = rightText.split(NL);
  const diffs = [];
  const maxLines = Math.max(leftLines.length, rightLines.length);
  for (let i = 0; i < maxLines && diffs.length < 10; i++) {
    if (leftLines[i] !== rightLines[i]) {
      diffs.push(`line ${i + 1}:${NL}  source: ${leftLines[i] ?? "<missing>"}${NL}  target: ${rightLines[i] ?? "<missing>"}`);
    }
  }
  throw new Error(`${label} mismatch between source and restored target:${NL}${diffs.join(NL)}`);
}

async function runBypassAndServiceWitnesses({
  label,
  db,
  adminUser = "postgres",
  adminPassword,
  bootstrapPassword = null,
  alreadySeededRecipientId = null,
  blocks,
  authImage,
  authPin,
  postgrestImage,
  postgrestPin,
  authContainerName,
  pgrstContainerName,
  authDbUrl,
  pgrstDbUri,
  jwtSecret,
  userPassword,
  labels,
  tracker,
  networkArgs,
  useHostNetworking = false,
  elapsed,
  secrets = [],
}) {
  // Witness 1: empty bypass_role table — fix mode changes no catalogue row; check mode raises bypass_roles_empty.
  const emptyWitness = db.exec({
    user: adminUser,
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
  assert(emptyWitness[0] === "0", `[${label}] empty bypass_role fix mode changed catalogue rows: ${emptyWitness.join(",")}`, secrets);
  console.log(`[${label}] Empty bypass_role witness passed (${elapsed()})`);

  // Witness 2: notification_recipients (FORCE RLS on owner + SECURITY DEFINER)
  // and clients (service_role SELECT under RLS) before vs after fix mode.
  let recipientId = alreadySeededRecipientId;
  const expectedNotifCount = "2";
  const expectedClientsCount = "2";

  if (!recipientId) {
    if (bootstrapPassword) {
      const insertedIds = db.exec({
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
      assert(insertedIds.length === 2, `[${label}] expected 2 inserted notification_recipients rows, got ${insertedIds.length}`, secrets);
      [recipientId] = insertedIds;

      db.exec({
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
    } else {
      // Supplied --database-url mode has no superuser: seed the two witness rows
      // as table owner postgres in one atomic transaction while preserving FORCE RLS.
      const insertedIds = db.exec({
        user: adminUser,
        password: adminPassword,
        singleTransaction: true,
        tuplesOnly: true,
        input: [
          "ALTER TABLE public.notification_recipients NO FORCE ROW LEVEL SECURITY;",
          "INSERT INTO public.notification_recipients (email, name, notification_type, active)",
          "VALUES",
          "  ('ops1@example.test', 'Ops One', 'daily_report', true),",
          "  ('ops2@example.test', 'Ops Two', 'daily_report', true)",
          "RETURNING id;",
          "ALTER TABLE public.notification_recipients FORCE ROW LEVEL SECURITY;",
          "",
        ].join(NL),
      }).trim().split(NL).filter(Boolean);
      assert(insertedIds.length === 2, `[${label}] expected 2 inserted notification_recipients rows, got ${insertedIds.length}`, secrets);
      [recipientId] = insertedIds;

      db.exec({
        user: adminUser,
        password: adminPassword,
        input: [
          "INSERT INTO public.clients (email, first_name)",
          "VALUES",
          "  ('svc-witness-1@example.test', 'Svc One'),",
          "  ('svc-witness-2@example.test', 'Svc Two');",
          "",
        ].join(NL),
      });
    }
  }

  if (bootstrapPassword) {
    const superuserNotifCount = db.exec({
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
    }).trim();
    assert(superuserNotifCount === expectedNotifCount, `[${label}] expected superuser notification_recipients count 2, got ${superuserNotifCount}`, secrets);

    const superuserClientsCount = db.exec({
      user: "ci_bootstrap",
      password: bootstrapPassword,
      tuplesOnly: true,
      input: `SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
    }).trim();
    assert(superuserClientsCount === expectedClientsCount, `[${label}] expected superuser clients count 2, got ${superuserClientsCount}`, secrets);
  }

  const preFixOwnerNotifCount = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
  }).trim();
  assert(
    preFixOwnerNotifCount !== expectedNotifCount,
    `[${label}] expected pre-fix owner notification_recipients count to differ from ${expectedNotifCount}, got ${preFixOwnerNotifCount}`,
    secrets,
  );

  const preFixServiceCount = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    singleTransaction: true,
    input: `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
  }).trim();
  assert(
    preFixServiceCount !== expectedClientsCount,
    `[${label}] expected pre-fix service_role count to differ from ${expectedClientsCount}, got ${preFixServiceCount}`,
    secrets,
  );

  const preFixEval = JSON.parse(db.exec({
    user: adminUser,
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
    `[${label}] expected pre-fix owner evaluation to be blocked as admin_recipient_inactive, got ${JSON.stringify(preFixEval)}`,
    secrets,
  );

  // Apply fix mode as non-superuser postgres.
  db.exec({
    user: adminUser,
    password: adminPassword,
    input: `SELECT openlup_admin.apply_bypass_policies(true);${NL}`,
  });

  const postFixOwnerNotifCount = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    input: `SELECT count(*) FROM public.notification_recipients;${NL}`,
  }).trim();
  assert(
    postFixOwnerNotifCount === expectedNotifCount,
    `[${label}] expected post-fix owner notification_recipients count ${expectedNotifCount}, got ${postFixOwnerNotifCount}`,
    secrets,
  );

  const postFixServiceCount = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    singleTransaction: true,
    input: `SET LOCAL ROLE service_role; SELECT count(id) FROM public.clients WHERE email LIKE 'svc-witness-%';${NL}`,
  }).trim();
  assert(
    postFixServiceCount === expectedClientsCount,
    `[${label}] expected post-fix service_role count ${expectedClientsCount}, got ${postFixServiceCount}`,
    secrets,
  );

  const postFixEval = JSON.parse(db.exec({
    user: adminUser,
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
    `[${label}] expected post-fix owner evaluation to match superuser view (allowed), got ${JSON.stringify(postFixEval)}`,
    secrets,
  );

  // Check mode must succeed cleanly after fix mode.
  db.exec({
    user: adminUser,
    password: adminPassword,
    input: `SELECT openlup_admin.apply_bypass_policies(false);${NL}`,
  });

  // Witness R1-order (post-install): guarded in-migration call creates missing bypass policies on a planted RLS table.
  const postInstallGuarded = db.exec({
    user: adminUser,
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
    `[${label}] expected guarded-fix-call post-install to create bypass policies, got: ${postInstallGuarded}`,
    secrets,
  );

  // Planted defects: gap, malformed policy (check + fix mode), restrictive policy (reachable role and PUBLIC), and two-hop inheriting role.
  const gapErr = db.execExpectFail({
    user: adminUser,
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
    `[${label}] planted gap error did not name missing policy/table: ${gapErr}`,
    secrets,
  );

  const malformedCheckErr = db.execExpectFail({
    user: adminUser,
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
    `[${label}] planted malformed check-mode error did not report malformed policy distinctly: ${malformedCheckErr}`,
    secrets,
  );

  const malformedFixErr = db.execExpectFail({
    user: adminUser,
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
    `[${label}] planted malformed fix-mode error did not leave policy untouched and report malformed distinctly: ${malformedFixErr}`,
    secrets,
  );

  const restrictiveErr = db.execExpectFail({
    user: adminUser,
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
    `[${label}] planted restrictive policy error did not name both policies: ${restrictiveErr}`,
    secrets,
  );

  const twoHopErr = db.execExpectFail({
    user: adminUser,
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
    `[${label}] planted two-hop inheriting role error did not name both roles: ${twoHopErr}`,
    secrets,
  );
  console.log(`[${label}] Bypass-policy witnesses, guarded call, and planted-defect refusals passed (${elapsed()})`);

  // Witness 3: Start Auth and PostgREST with the lane-only HS256 secret.
  const authInternalPort = useHostNetworking ? await reserveLoopbackPort() : 9999;
  const pgrstInternalPort = useHostNetworking ? await reserveLoopbackPort() : 3000;

  tracker.trackContainer(authContainerName);
  const authArgs = [
    "run", "-d", "--name", authContainerName, "--pull=never", ...labels,
    ...networkArgs,
  ];
  if (!useHostNetworking) {
    authArgs.push("-p", `127.0.0.1:0:${authInternalPort}`);
  }
  authArgs.push(
    "-e", "GOTRUE_DB_DRIVER=postgres",
    "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
    "-e", useHostNetworking ? "GOTRUE_API_HOST=127.0.0.1" : "GOTRUE_API_HOST=0.0.0.0",
    "-e", `GOTRUE_API_PORT=${authInternalPort}`,
    "-e", `API_EXTERNAL_URL=http://127.0.0.1:${authInternalPort}`,
    "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
    "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
    "-e", "GOTRUE_JWT_DEFAULT_GROUP_NAME=authenticated",
    "-e", "GOTRUE_DISABLE_SIGNUP=false",
    authImage,
  );
  must("docker", authArgs, {}, secrets);
  assertNoVolumeMounts(authContainerName, `${label} auth`);

  tracker.trackContainer(pgrstContainerName);
  const pgrstArgs = [
    "run", "-d", "--name", pgrstContainerName, "--pull=never", ...labels,
    ...networkArgs,
  ];
  if (!useHostNetworking) {
    pgrstArgs.push("-p", `127.0.0.1:0:${pgrstInternalPort}`);
  }
  pgrstArgs.push(
    "-e", `PGRST_DB_URI=${pgrstDbUri}`,
    "-e", "PGRST_DB_SCHEMAS=public",
    "-e", "PGRST_DB_ANON_ROLE=anon",
    "-e", `PGRST_JWT_SECRET=${jwtSecret}`,
    "-e", "PGRST_DB_CHANNEL=pgrst",
  );
  if (useHostNetworking) {
    pgrstArgs.push("-e", "PGRST_SERVER_HOST=127.0.0.1", "-e", `PGRST_SERVER_PORT=${pgrstInternalPort}`);
  }
  pgrstArgs.push(postgrestImage);
  must("docker", pgrstArgs, {}, secrets);
  assertNoVolumeMounts(pgrstContainerName, `${label} postgrest`);

  const authBaseUrl = `http://127.0.0.1:${useHostNetworking ? authInternalPort : publishedPort(authContainerName, authInternalPort)}`;
  const restBaseUrl = `http://127.0.0.1:${useHostNetworking ? pgrstInternalPort : publishedPort(pgrstContainerName, pgrstInternalPort)}`;

  // Auth health shows the pin.
  const healthResponse = await waitForHttp(`${authBaseUrl}/health`);
  const health = await healthResponse.json();
  assert(health.version === authPin.tag, `[${label}] Auth health version ${health.version} does not match pinned tag ${authPin.tag}`, secrets);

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
    return readJsonOk(response, `[${label}] create confirmed user ${email}`);
  };
  const ownerUser = await createConfirmedUser("witness-owner@example.test");
  const otherUser = await createConfirmedUser("witness-other@example.test");
  assert(typeof ownerUser.id === "string" && typeof otherUser.id === "string", `[${label}] Auth admin user creation did not return user IDs`, secrets);

  // Password grant for the confirmed user.
  const passwordGrant = await readJsonOk(
    await fetch(`${authBaseUrl}/token?grant_type=password`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "witness-owner@example.test", password: userPassword }),
    }),
    `[${label}] password grant`,
  );
  assert(passwordGrant.user?.id === ownerUser.id, `[${label}] password grant user mismatch`, secrets);
  assert(typeof passwordGrant.access_token === "string" && typeof passwordGrant.refresh_token === "string", `[${label}] password grant missing tokens`, secrets);

  // Refresh grant for the confirmed user.
  const refreshGrant = await readJsonOk(
    await fetch(`${authBaseUrl}/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: passwordGrant.refresh_token }),
    }),
    `[${label}] refresh grant`,
  );
  assert(typeof refreshGrant.access_token === "string" && typeof refreshGrant.refresh_token === "string", `[${label}] refresh grant missing tokens`, secrets);
  assert(refreshGrant.user?.id === ownerUser.id, `[${label}] refresh grant user mismatch`, secrets);

  // Seed public + private settings and two owner-scoped client rows.
  db.exec({
    user: adminUser,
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
    `[${label}] anon settings read`,
  );
  assert(
    anonSettings.some((row) => row.key === "tester_cap") && !anonSettings.some((row) => row.key === "internal_witness_only"),
    `[${label}] anon settings read did not honour public RLS policy: ${JSON.stringify(anonSettings)}`,
    secrets,
  );

  const anonClientsRes = await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, {
    headers: { Authorization: `Bearer ${anonJwt}` },
  });
  assert(
    anonClientsRes.status === 401 || anonClientsRes.status === 403,
    `[${label}] expected anon read of public.clients to be refused (401/403), got HTTP ${anonClientsRes.status}`,
    secrets,
  );

  // REST as authenticated confirmed user: owner-only read returns only that user's client row.
  const ownerClients = await readJsonOk(
    await fetch(`${restBaseUrl}/clients?select=id,auth_user_id,email`, {
      headers: { Authorization: `Bearer ${refreshGrant.access_token}` },
    }),
    `[${label}] authenticated clients read`,
  );
  assert(
    ownerClients.length === 1 && ownerClients[0].auth_user_id === ownerUser.id,
    `[${label}] authenticated owner read returned unexpected rows: ${JSON.stringify(ownerClients)}`,
    secrets,
  );

  // New table appears in PostgREST only after NOTIFY pgrst, 'reload schema'.
  db.exec({
    user: adminUser,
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
    `[${label}] expected new table to return 404 before schema reload, got HTTP ${beforeReload.status}`,
    secrets,
  );

  db.exec({
    user: adminUser,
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
    `[${label}] unexpected rows after schema reload: ${JSON.stringify(afterReloadRows)}`,
    secrets,
  );

  console.log(`[${label}] Auth (${authPin.tag}) and PostgREST (${postgrestPin.tag}) witnesses passed (${elapsed()})`);
}

async function replayChainAndVerify({
  label,
  db,
  adminUser = "postgres",
  adminPassword,
  bootstrapPassword = null,
  blocks,
  migrations,
  authImage,
  authPin,
  postgrestImage,
  postgrestPin,
  authMigrateContainer,
  authContainer,
  pgrstContainer,
  authDbUrl,
  pgrstDbUri,
  authenticatorPassword,
  authAdminPassword,
  jwtSecret,
  userPassword,
  labels,
  tracker,
  networkArgs,
  useHostNetworking = false,
  elapsed,
  secrets = [],
}) {
  // bootstrap-roles as non-superuser administrator (twice to verify idempotency).
  db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"] });
  db.exec({ user: adminUser, password: adminPassword, input: blocks["bootstrap-roles"] });
  db.exec({
    user: adminUser,
    password: adminPassword,
    input: [
      `ALTER ROLE authenticator PASSWORD '${authenticatorPassword}';`,
      `ALTER ROLE supabase_auth_admin PASSWORD '${authAdminPassword}';`,
      "",
    ].join(NL),
  });
  console.log(`[${label}] bootstrap-roles applied idempotently as non-superuser (${elapsed()})`);

  // Supabase Auth migrate as supabase_auth_admin.
  tracker.trackContainer(authMigrateContainer);
  must("docker", [
    "run", "--rm", "--name", authMigrateContainer, "--pull=never", ...labels,
    ...networkArgs,
    "-e", "GOTRUE_DB_DRIVER=postgres",
    "-e", `GOTRUE_DB_DATABASE_URL=${authDbUrl}`,
    "-e", "GOTRUE_API_HOST=0.0.0.0",
    "-e", "GOTRUE_API_PORT=9999",
    "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999",
    "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
    "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
    authImage,
    "auth", "migrate",
  ], {}, secrets);
  console.log(`[${label}] Auth migrate completed (${elapsed()})`);

  // auth-host-grants as supabase_auth_admin.
  db.exec({ user: "supabase_auth_admin", password: authAdminPassword, input: blocks["auth-host-grants"] });
  console.log(`[${label}] auth-host-grants applied (${elapsed()})`);

  // Replay the full managed migration chain in file order without superuser.
  for (const migration of migrations) {
    db.exec({
      user: adminUser,
      password: adminPassword,
      singleTransaction: true,
      input: `SELECT public.similarity('a', 'a');${NL}${migration.sql}${NL}`,
    });
  }
  console.log(`[${label}] Replayed ${migrations.length} managed migrations without superuser (${elapsed()})`);

  // Witness R1-order (pre-install): guarded in-migration call is a no-op before bypass-policies is installed.
  const preInstallGuarded = db.exec({
    user: adminUser,
    password: adminPassword,
    tuplesOnly: true,
    input: [
      blocks[GUARDED_FIX_CALL_BLOCK],
      "SELECT pg_catalog.to_regnamespace('openlup_admin') IS NULL;",
      "",
    ].join(NL),
  }).trim();
  assert(
    preInstallGuarded === "t",
    `[${label}] expected guarded-fix-call pre-install to leave openlup_admin absent, got ${preInstallGuarded}`,
    secrets,
  );
  console.log(`[${label}] Guarded in-migration call pre-install no-op verified (${elapsed()})`);

  // bypass-policies as non-superuser administrator.
  db.exec({ user: adminUser, password: adminPassword, input: blocks["bypass-policies"] });

  await runBypassAndServiceWitnesses({
    label,
    db,
    adminUser,
    adminPassword,
    bootstrapPassword,
    blocks,
    authImage,
    authPin,
    postgrestImage,
    postgrestPin,
    authContainerName: authContainer,
    pgrstContainerName: pgrstContainer,
    authDbUrl,
    pgrstDbUri,
    jwtSecret,
    userPassword,
    labels,
    tracker,
    networkArgs,
    useHostNetworking,
    elapsed,
    secrets,
  });
}

async function runReplayLeg({
  runToken,
  blocks,
  migrations,
  postgresImage,
  authImage,
  authPin,
  postgrestImage,
  postgrestPin,
  labels,
  tracker,
  elapsed,
}) {
  const network = `openlup-managed-services-replay-${runToken}`;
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

  must("docker", ["network", "create", network]);
  tracker.trackNetwork(network);

  await startPostgresContainer({
    name: pgContainer,
    alias: "db",
    network,
    postgresImage,
    labels,
    bootstrapPassword,
    tracker,
    publishLoopback: true,
  });
  console.log(`[replay] Stock PostgreSQL 17 ready (${elapsed()})`);

  const db = createDockerPsqlClient({ container: pgContainer });

  // 1a. Witness early refusal when postgres is the bootstrap superuser (oid 10).
  const bootstrapOidRefusal = db.execExpectFail({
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
    `[replay] host-provided did not refuse early on bootstrap oid 10: ${bootstrapOidRefusal}`,
  );

  // 1. host-provided as bootstrap superuser, then set ephemeral password on postgres.
  db.exec({ user: "ci_bootstrap", password: bootstrapPassword, input: blocks["host-provided"] });
  db.exec({
    user: "ci_bootstrap",
    password: bootstrapPassword,
    input: `ALTER ROLE postgres PASSWORD '${adminPassword}';${NL}`,
  });

  // 1b. Witness early refusal when host-provided is run as current_user = 'postgres'.
  const postgresUserRefusal = db.execExpectFail({
    user: "postgres",
    password: adminPassword,
    input: blocks["host-provided"],
  });
  assert(
    postgresUserRefusal.includes("host_provided_requires_distinct_bootstrap_superuser")
      && postgresUserRefusal.includes("not postgres"),
    `[replay] host-provided did not refuse early when run as postgres: ${postgresUserRefusal}`,
  );

  // 2. Assert postgres has no SUPERUSER, REPLICATION or BYPASSRLS.
  const adminFlags = db.exec({
    user: "ci_bootstrap",
    password: bootstrapPassword,
    tuplesOnly: true,
    input: `SELECT rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = 'postgres';${NL}`,
  }).trim();
  assert(adminFlags === "f|f|f|t|t|t", `[replay] unexpected postgres role flags: ${adminFlags}`);
  console.log(`[replay] host-provided applied; bootstrap refusals and postgres flags f|f|f|t|t|t verified (${elapsed()})`);

  const authDbUrl = `postgres://supabase_auth_admin:${authAdminPassword}@db:5432/postgres?search_path=auth&sslmode=disable`;
  const pgrstDbUri = `postgres://authenticator:${authenticatorPassword}@db:5432/postgres?sslmode=disable`;
  await replayChainAndVerify({
    label: "replay",
    db,
    adminPassword,
    bootstrapPassword,
    blocks,
    migrations,
    authImage,
    authPin,
    postgrestImage,
    postgrestPin,
    authMigrateContainer,
    authContainer,
    pgrstContainer,
    authDbUrl,
    pgrstDbUri,
    authenticatorPassword,
    authAdminPassword,
    jwtSecret,
    userPassword,
    labels,
    tracker,
    networkArgs: ["--network", network],
    elapsed,
  });

  // Witness: --database-url refuses a non-empty database before any other statement and never prints the URL or password.
  const pgLoopbackPort = publishedPort(pgContainer, 5432);
  const nonEmptyUrl = `postgresql://postgres:${encodeURIComponent(adminPassword)}@127.0.0.1:${pgLoopbackPort}/postgres?sslmode=disable`;
  const refusalRun = run(process.execPath, [fileURLToPath(import.meta.url), "--database-url", nonEmptyUrl]);
  const refusalOutput = `${refusalRun.stdout}${NL}${refusalRun.stderr}`;
  assert(refusalRun.status !== 0, "[replay] expected --database-url against non-empty database to exit non-zero");
  assert(
    refusalOutput.includes("database_not_empty"),
    `[replay] expected database_not_empty refusal from --database-url, got: ${redactSensitiveText(refusalOutput, [nonEmptyUrl, adminPassword])}`,
  );
  assert(
    !refusalOutput.includes(adminPassword) && !refusalOutput.includes(nonEmptyUrl),
    "[replay] --database-url refusal leaked the database URL or password",
  );
  console.log(`[replay] --database-url emptiness refusal and secret redaction witnessed (${elapsed()})`);
}

async function runRestoreLeg({
  runToken,
  blocks,
  migrations,
  postgresImage,
  authImage,
  authPin,
  postgrestImage,
  postgrestPin,
  labels,
  tracker,
  elapsed,
}) {
  const network = `openlup-managed-services-restore-${runToken}`;
  const srcContainer = `openlup-managed-services-src-pg-${runToken}`;
  const dstContainer = `openlup-managed-services-dst-pg-${runToken}`;
  const srcAuthMigrateContainer = `openlup-managed-services-src-auth-migrate-${runToken}`;
  const dstAuthContainer = `openlup-managed-services-dst-auth-${runToken}`;
  const dstPgrstContainer = `openlup-managed-services-dst-rest-${runToken}`;
  const srcBootstrapPassword = randomBytes(24).toString("hex");
  const srcAdminPassword = randomBytes(24).toString("hex");
  const srcAuthenticatorPassword = randomBytes(24).toString("hex");
  const srcAuthAdminPassword = randomBytes(24).toString("hex");
  const dstBootstrapPassword = randomBytes(24).toString("hex");
  const dstAdminPassword = randomBytes(24).toString("hex");
  const dstAuthenticatorPassword = randomBytes(24).toString("hex");
  const dstAuthAdminPassword = randomBytes(24).toString("hex");
  const jwtSecret = randomBytes(32).toString("hex");
  const userPassword = `Witness-${randomBytes(12).toString("hex")}!1`;
  const roleSafetySql = extractRoleSafetyBlock(migrations);

  must("docker", ["network", "create", network]);
  tracker.trackNetwork(network);

  await Promise.all([
    startPostgresContainer({
      name: srcContainer,
      alias: "srcdb",
      network,
      postgresImage,
      labels,
      bootstrapPassword: srcBootstrapPassword,
      tracker,
    }),
    startPostgresContainer({
      name: dstContainer,
      alias: "dstdb",
      network,
      postgresImage,
      labels,
      bootstrapPassword: dstBootstrapPassword,
      tracker,
    }),
  ]);
  console.log(`[restore] Source and target PostgreSQL 17 ready (${elapsed()})`);

  const srcDb = createDockerPsqlClient({ container: srcContainer });
  const dstDb = createDockerPsqlClient({ container: dstContainer });

  // Source: hosted-like setup with BYPASSRLS on postgres and service_role.
  srcDb.exec({ user: "ci_bootstrap", password: srcBootstrapPassword, input: blocks["host-provided"] });
  srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    input: `ALTER ROLE postgres BYPASSRLS PASSWORD '${srcAdminPassword}';${NL}`,
  });
  srcDb.exec({ user: "postgres", password: srcAdminPassword, input: blocks["bootstrap-roles"] });
  srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    input: `ALTER ROLE service_role BYPASSRLS;${NL}`,
  });
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: [
      `ALTER ROLE authenticator PASSWORD '${srcAuthenticatorPassword}';`,
      `ALTER ROLE supabase_auth_admin PASSWORD '${srcAuthAdminPassword}';`,
      "",
    ].join(NL),
  });

  const srcBypassFlags = srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    tuplesOnly: true,
    input: `SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('postgres', 'service_role') ORDER BY rolname;${NL}`,
  }).trim();
  assert(srcBypassFlags === `postgres|t${NL}service_role|t`, `[restore] unexpected source BYPASSRLS flags: ${srcBypassFlags}`);

  const srcAuthDbUrl = `postgres://supabase_auth_admin:${srcAuthAdminPassword}@srcdb:5432/postgres?search_path=auth&sslmode=disable`;
  tracker.trackContainer(srcAuthMigrateContainer);
  must("docker", [
    "run", "--rm", "--name", srcAuthMigrateContainer, "--pull=never", ...labels,
    "--network", network,
    "-e", "GOTRUE_DB_DRIVER=postgres",
    "-e", `GOTRUE_DB_DATABASE_URL=${srcAuthDbUrl}`,
    "-e", "GOTRUE_API_HOST=0.0.0.0",
    "-e", "GOTRUE_API_PORT=9999",
    "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999",
    "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000",
    "-e", `GOTRUE_JWT_SECRET=${jwtSecret}`,
    authImage,
    "auth", "migrate",
  ]);
  srcDb.exec({ user: "supabase_auth_admin", password: srcAuthAdminPassword, input: blocks["auth-host-grants"] });

  for (const migration of migrations) {
    srcDb.exec({
      user: "postgres",
      password: srcAdminPassword,
      singleTransaction: true,
      input: `SELECT public.similarity('a', 'a');${NL}${migration.sql}${NL}`,
    });
  }

  // Record supabase_migrations.schema_migrations so the dump includes and verifies it.
  const migrationValuesSql = migrations
    .map((migration) => {
      const version = migration.name.split("_")[0];
      const escapedName = migration.name.replaceAll("'", "''");
      return `('${version}', '${escapedName}')`;
    })
    .join(`,${NL}  `);
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: [
      "CREATE SCHEMA supabase_migrations;",
      "CREATE TABLE supabase_migrations.schema_migrations (",
      "  version text PRIMARY KEY,",
      "  statements text[],",
      "  name text",
      ");",
      "INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES",
      `  ${migrationValuesSql};`,
      "",
    ].join(NL),
  });

  // Hosted source installs bypass-policies with openlup_admin.bypass_role left empty (BYPASSRLS is native).
  srcDb.exec({
    user: "postgres",
    password: srcAdminPassword,
    input: `${blocks["bypass-policies"]}${NL}DELETE FROM openlup_admin.bypass_role;${NL}`,
  });

  // Seed rows on source before dumping so row counts and pre/post-fix RLS witnesses use restored data.
  const seededIds = srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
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
  assert(seededIds.length === 2, `[restore] expected 2 source notification_recipients rows, got ${seededIds.length}`);
  const [seededRecipientId] = seededIds;

  srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    input: [
      "INSERT INTO public.clients (email, first_name)",
      "VALUES",
      "  ('svc-witness-1@example.test', 'Svc One'),",
      "  ('svc-witness-2@example.test', 'Svc Two');",
      "",
    ].join(NL),
  });

  // Discover remaining object owners using the exact query from the reader guide.
  const ownerRows = srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    tuplesOnly: true,
    input: blocks[RESTORE_OWNER_QUERY_BLOCK],
  }).trim().split(NL).filter(Boolean).map((line) => {
    const [rolname, rolcanlogin, rolinherit, rolcreaterole, rolcreatedb, rolsuper, rolreplication, rolbypassrls] = line.split("|");
    return {
      rolname,
      rolcanlogin: rolcanlogin === "t",
      rolinherit: rolinherit === "t",
      rolcreaterole: rolcreaterole === "t",
      rolcreatedb: rolcreatedb === "t",
      rolsuper: rolsuper === "t",
      rolreplication: rolreplication === "t",
      rolbypassrls: rolbypassrls === "t",
    };
  });
  assert(
    ownerRows.some((row) => row.rolname === "openlup_channel_purchase_writer"),
    `[restore] guide owner query did not discover openlup_channel_purchase_writer: ${JSON.stringify(ownerRows)}`,
  );

  // Capture source catalogue and row counts before dumping.
  const sourceCatalogue = srcDb.exec({
    user: "ci_bootstrap",
    password: srcBootstrapPassword,
    tuplesOnly: true,
    input: CATALOGUE_SNAPSHOT_SQL,
  }).trim();
  const sourceRowCounts = captureRowCounts(srcDb, { user: "ci_bootstrap", password: srcBootstrapPassword });
  assert(
    sourceRowCounts.includes(`supabase_migrations.schema_migrations=${migrations.length}`),
    `[restore] expected supabase_migrations.schema_migrations=${migrations.length} in source row counts`,
  );

  // Dump source with pg_dump -Fc as the bootstrap superuser.
  const dumpResult = spawnSync(
    "docker",
    ["exec", "-e", `PGPASSWORD=${srcBootstrapPassword}`, srcContainer, "pg_dump", "-Fc", "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", "postgres"],
    { maxBuffer: 128 * 1024 * 1024 },
  );
  if (dumpResult.error) throw dumpResult.error;
  if (dumpResult.status !== 0) {
    throw new Error(`[restore] source pg_dump -Fc failed: ${dumpResult.stderr?.toString("utf8")}`);
  }
  assert(dumpResult.stdout.length > 0, "[restore] source pg_dump -Fc produced an empty archive");
  console.log(`[restore] Source prepared and dumped (${dumpResult.stdout.length} bytes, ${elapsed()})`);

  // Target: host-provided (bootstrap superuser), then non-superuser postgres for everything else.
  dstDb.exec({ user: "ci_bootstrap", password: dstBootstrapPassword, input: blocks["host-provided"] });
  dstDb.exec({
    user: "ci_bootstrap",
    password: dstBootstrapPassword,
    input: `ALTER ROLE postgres PASSWORD '${dstAdminPassword}';${NL}`,
  });
  const dstAdminFlags = dstDb.exec({
    user: "ci_bootstrap",
    password: dstBootstrapPassword,
    tuplesOnly: true,
    input: `SELECT rolsuper, rolreplication, rolbypassrls, rolcreaterole, rolcreatedb, rolcanlogin FROM pg_roles WHERE rolname = 'postgres';${NL}`,
  }).trim();
  assert(dstAdminFlags === "f|f|f|t|t|t", `[restore] unexpected target postgres role flags: ${dstAdminFlags}`);

  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: blocks["bootstrap-roles"] });
  dstDb.exec({
    user: "postgres",
    password: dstAdminPassword,
    input: [
      `ALTER ROLE authenticator PASSWORD '${dstAuthenticatorPassword}';`,
      `ALTER ROLE supabase_auth_admin PASSWORD '${dstAuthAdminPassword}';`,
      "",
    ].join(NL),
  });

  // Create every other role that owns a dumped object with its source non-superuser attributes.
  const existingTargetRoles = new Set(
    dstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      tuplesOnly: true,
      input: `SELECT rolname FROM pg_catalog.pg_roles;${NL}`,
    }).trim().split(NL).filter(Boolean),
  );
  const createdOwnerRoles = [];
  for (const owner of ownerRows) {
    if (existingTargetRoles.has(owner.rolname)) continue;
    dstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      input: `${buildNonSuperuserCreateRoleSql(owner)}${NL}`,
    });
    createdOwnerRoles.push(owner.rolname);
  }
  assert(
    createdOwnerRoles.includes("openlup_channel_purchase_writer"),
    `[restore] expected openlup_channel_purchase_writer to be created from owner discovery, created: ${createdOwnerRoles.join(",")}`,
  );

  // Grant administrator SET TRUE, INHERIT FALSE (and temporary CREATE on public) ONLY for the restore.
  for (const guardedRole of GUARDED_RESTORE_ROLES) {
    dstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      input: [
        `GRANT ${guardedRole} TO postgres WITH ADMIN FALSE, SET TRUE, INHERIT FALSE GRANTED BY postgres;`,
        `GRANT CREATE ON SCHEMA public TO ${guardedRole};`,
        "",
      ].join(NL),
    });
  }

  // Witness that the migration's role-safety block refuses while the temporary grant is active.
  const activeGrantRefusal = dstDb.execExpectFail({
    user: "postgres",
    password: dstAdminPassword,
    input: roleSafetySql,
  });
  assert(
    activeGrantRefusal.includes("channel_purchase_writer_role_unsafe"),
    `[restore] expected role-safety block to fail while temporary SET grant is active: ${activeGrantRefusal}`,
  );

  // Filter TOC and run two-pass pg_restore as non-superuser postgres (zero superuser restore statements).
  const tocText = must("docker", ["exec", "-i", dstContainer, "pg_restore", "--list"], { input: dumpResult.stdout });
  const { mainLines, guardedAclByRole } = filterRestoreToc(tocText, {
    guardedRoles: GUARDED_RESTORE_ROLES,
    excludeHostProvidedPgTrgm: true,
  });
  assert(
    mainLines.some((line) => /SCHEMA - supabase_migrations /u.test(line))
      && mainLines.some((line) => /TABLE supabase_migrations schema_migrations /u.test(line)),
    "[restore] filtered TOC did not include supabase_migrations schema and table",
  );
  const guardedAclLines = guardedAclByRole.get("openlup_channel_purchase_writer") ?? [];
  assert(guardedAclLines.length === 6, `[restore] expected 6 guarded-role ACL entries, got ${guardedAclLines.length}`);

  must("docker", ["exec", "-i", dstContainer, "sh", "-c", "cat > /tmp/source.dump"], { input: dumpResult.stdout });
  must("docker", ["exec", "-i", dstContainer, "sh", "-c", "cat > /tmp/main.list"], { input: `${mainLines.join(NL)}${NL}` });

  // Pass 1: pg_restore --exit-on-error --no-publications --no-subscriptions (owners and ACLs kept, pg_trgm preloaded).
  const restoreSql = must("docker", [
    "exec", dstContainer,
    "pg_restore", "--exit-on-error", "--no-publications", "--no-subscriptions",
    "-L", "/tmp/main.list", "-f", "-", "/tmp/source.dump",
  ]);
  const pass1 = run(
    "docker",
    [
      "exec", "-i", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer,
      "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres",
    ],
    { input: `SELECT public.similarity('a', 'a');${NL}${restoreSql}` },
  );
  if (pass1.error) throw pass1.error;
  assert(pass1.status === 0, `[restore] Pass 1 restore failed:${NL}${pass1.stderr || pass1.stdout}`);
  assert(!/WARNING:\s+no privileges/iu.test(pass1.stderr), `[restore] Pass 1 emitted privilege warning:${NL}${pass1.stderr}`);

  // Pass 2: guarded-role ACL entries via --role=<guardedRole> (requires SET TRUE, INHERIT FALSE only).
  for (const guardedRole of GUARDED_RESTORE_ROLES) {
    const lines = guardedAclByRole.get(guardedRole) ?? [];
    if (!lines.length) continue;
    const listPath = `/tmp/guarded-acl-${guardedRole}.list`;
    must("docker", ["exec", "-i", dstContainer, "sh", "-c", `cat > ${listPath}`], { input: `${lines.join(NL)}${NL}` });
    must("docker", [
      "exec", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer,
      "pg_restore", "--exit-on-error", "--no-publications", "--no-subscriptions",
      `--role=${guardedRole}`, "-L", listPath,
      "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres", "/tmp/source.dump",
    ]);
  }

  // Revoke temporary guarded-role grants immediately after restore.
  for (const guardedRole of GUARDED_RESTORE_ROLES) {
    dstDb.exec({
      user: "postgres",
      password: dstAdminPassword,
      input: [
        `REVOKE CREATE ON SCHEMA public FROM ${guardedRole};`,
        `REVOKE ${guardedRole} FROM postgres GRANTED BY postgres;`,
        "",
      ].join(NL),
    });
  }

  // Witness: migration's role-safety block (lines 18-31) passes on the restored database as postgres.
  dstDb.exec({ user: "postgres", password: dstAdminPassword, input: roleSafetySql });
  console.log(`[restore] Non-superuser pg_restore complete and role-safety block passed (${elapsed()})`);

  // Apply auth-host-grants as supabase_auth_admin.
  dstDb.exec({ user: "supabase_auth_admin", password: dstAuthAdminPassword, input: blocks["auth-host-grants"] });

  // Witness: catalogue (policies, ACLs, owners, memberships) and row counts equal the source.
  const targetCatalogue = dstDb.exec({
    user: "ci_bootstrap",
    password: dstBootstrapPassword,
    tuplesOnly: true,
    input: CATALOGUE_SNAPSHOT_SQL,
  }).trim();
  assertEqualSnapshots(sourceCatalogue, targetCatalogue, "[restore] catalogue");

  const targetRowCounts = captureRowCounts(dstDb, { user: "ci_bootstrap", password: dstBootstrapPassword });
  assertEqualSnapshots(sourceRowCounts, targetRowCounts, "[restore] row counts");
  console.log(`[restore] Catalogue (policies, ACLs, owners, memberships) and row-count parity verified (${elapsed()})`);

  // Fill openlup_admin.bypass_role on the restored target, then run the PR-1a witnesses.
  dstDb.exec({
    user: "postgres",
    password: dstAdminPassword,
    input: [
      "INSERT INTO openlup_admin.bypass_role (role)",
      "VALUES ('service_role'::regrole), ('postgres'::regrole)",
      "ON CONFLICT DO NOTHING;",
      "",
    ].join(NL),
  });

  const dstAuthDbUrl = `postgres://supabase_auth_admin:${dstAuthAdminPassword}@dstdb:5432/postgres?search_path=auth&sslmode=disable`;
  const dstPgrstDbUri = `postgres://authenticator:${dstAuthenticatorPassword}@dstdb:5432/postgres?sslmode=disable`;

  await runBypassAndServiceWitnesses({
    label: "restore",
    db: dstDb,
    adminPassword: dstAdminPassword,
    bootstrapPassword: dstBootstrapPassword,
    alreadySeededRecipientId: seededRecipientId,
    blocks,
    authImage,
    authPin,
    postgrestImage,
    postgrestPin,
    authContainerName: dstAuthContainer,
    pgrstContainerName: dstPgrstContainer,
    authDbUrl: dstAuthDbUrl,
    pgrstDbUri: dstPgrstDbUri,
    jwtSecret,
    userPassword,
    labels,
    tracker,
    networkArgs: ["--network", network],
    elapsed,
  });

  // Witness: subsequent logical dumps on the target as non-superuser postgres fail without
  // --enable-row-security and succeed with --enable-row-security (relying on bypass policies).
  const plainDump = spawnSync(
    "docker",
    ["exec", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer, "pg_dump", "-Fc", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres"],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const plainDumpStderr = plainDump.stderr?.toString("utf8") ?? "";
  assert(
    plainDump.status !== 0 && /row(?:-level)? security/iu.test(plainDumpStderr),
    `[restore] expected logical pg_dump as non-superuser without --enable-row-security to fail on RLS (status=${plainDump.status}): ${plainDumpStderr}`,
  );

  const rlsDump = spawnSync(
    "docker",
    [
      "exec", "-e", `PGPASSWORD=${dstAdminPassword}`, dstContainer,
      "pg_dump", "-Fc", "--enable-row-security", "-h", "127.0.0.1", "-U", "postgres", "-d", "postgres",
    ],
    { maxBuffer: 128 * 1024 * 1024 },
  );
  assert(
    rlsDump.status === 0 && rlsDump.stdout.length > 0,
    `[restore] expected logical pg_dump --enable-row-security as non-superuser to succeed: ${rlsDump.stderr?.toString("utf8") ?? ""}`,
  );
  console.log(`[restore] Subsequent non-superuser pg_dump --enable-row-security witness passed (${elapsed()})`);
}

async function runSuppliedDatabaseMode({
  rawDatabaseUrl,
  runToken,
  blocks,
  migrations,
  postgresImage,
  authImage,
  authPin,
  postgrestImage,
  postgrestPin,
  labels,
  tracker,
  elapsed,
}) {
  const parsed = parseDatabaseUrl(rawDatabaseUrl);
  const secrets = parsed.secrets;
  const isLoopback = parsed.host === "127.0.0.1" || parsed.host === "localhost" || parsed.host === "::1";
  const useHostNetworking = isLoopback && processPlatform === "linux";
  const containerDbHost = isLoopback && !useHostNetworking ? "host.docker.internal" : parsed.host;
  const clientContainer = `openlup-managed-services-psql-${runToken}`;
  const authMigrateContainer = `openlup-managed-services-auth-migrate-${runToken}`;
  const authContainer = `openlup-managed-services-auth-${runToken}`;
  const pgrstContainer = `openlup-managed-services-rest-${runToken}`;
  const authenticatorPassword = randomBytes(24).toString("hex");
  const authAdminPassword = randomBytes(24).toString("hex");
  const jwtSecret = randomBytes(32).toString("hex");
  const userPassword = `Witness-${randomBytes(12).toString("hex")}!1`;

  let networkArgs;
  if (useHostNetworking) {
    networkArgs = ["--network", "host"];
  } else {
    const network = `openlup-managed-services-supplied-${runToken}`;
    must("docker", ["network", "create", network], {}, secrets);
    tracker.trackNetwork(network);
    networkArgs = ["--network", network];
    if (isLoopback) {
      networkArgs.push("--add-host=host.docker.internal:host-gateway");
    }
  }

  // Start one lightweight psql client container (zero volumes, tmpfs only).
  tracker.trackContainer(clientContainer);
  must("docker", [
    "run", "-d", "--name", clientContainer, "--pull=never", ...labels,
    "--tmpfs", "/var/lib/postgresql/data",
    ...networkArgs,
    "--entrypoint", "sleep",
    postgresImage,
    "infinity",
  ], {}, secrets);
  assertNoVolumeMounts(clientContainer, "supplied psql client");

  const db = createDockerPsqlClient({
    container: clientContainer,
    host: containerDbHost,
    port: parsed.port,
    database: parsed.database,
    sslmode: parsed.sslmode,
    secrets,
  });

  // 1. BEFORE ANY OTHER STATEMENT: refuse if any user relation exists outside system schemas.
  const existingRelations = db.exec({
    user: parsed.user,
    password: parsed.password,
    tuplesOnly: true,
    input: EMPTY_DATABASE_CHECK_SQL,
  }).trim().split(NL).filter(Boolean);
  assert(
    existingRelations.length === 0,
    `database_not_empty: refused --database-url because database already contains user relations: ${existingRelations.join(", ")}`,
    secrets,
  );
  console.log(`[supplied] Emptiness check passed before any other statement (${elapsed()})`);

  // 2. Skip host-provided; create pg_trgm in public as the supplied administrator.
  db.exec({
    user: parsed.user,
    password: parsed.password,
    input: `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;${NL}`,
  });

  // 3. Assert the three forbidden attributes are false on the supplied administrator.
  const adminRoleCheck = db.exec({
    user: parsed.user,
    password: parsed.password,
    tuplesOnly: true,
    input: `SELECT current_user, rolsuper, rolreplication, rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user;${NL}`,
  }).trim();
  const [currentUser, rolsuper, rolreplication, rolbypassrls] = adminRoleCheck.split("|");
  assert(
    rolsuper === "f" && rolreplication === "f" && rolbypassrls === "f",
    `[supplied] administrator role ${currentUser} must not hold SUPERUSER, REPLICATION, or BYPASSRLS (got ${adminRoleCheck})`,
    secrets,
  );
  assert(
    currentUser === "postgres",
    `[supplied] administrator role must be postgres for the managed SQL blocks (got ${currentUser})`,
    secrets,
  );
  console.log(`[supplied] pg_trgm installed in public; postgres flags rolsuper=f, rolreplication=f, rolbypassrls=f verified (${elapsed()})`);

  const authDbUrl = buildPostgresUri({
    user: "supabase_auth_admin",
    password: authAdminPassword,
    host: containerDbHost,
    port: parsed.port,
    database: parsed.database,
    searchParams: parsed.searchParams,
    extraParams: { search_path: "auth" },
  });
  const pgrstDbUri = buildPostgresUri({
    user: "authenticator",
    password: authenticatorPassword,
    host: containerDbHost,
    port: parsed.port,
    database: parsed.database,
    searchParams: parsed.searchParams,
  });

  await replayChainAndVerify({
    label: "supplied",
    db,
    adminUser: parsed.user,
    adminPassword: parsed.password,
    bootstrapPassword: null,
    blocks,
    migrations,
    authImage,
    authPin,
    postgrestImage,
    postgrestPin,
    authMigrateContainer,
    authContainer,
    pgrstContainer,
    authDbUrl,
    pgrstDbUri,
    authenticatorPassword,
    authAdminPassword,
    jwtSecret,
    userPassword,
    labels,
    tracker,
    networkArgs,
    useHostNetworking,
    elapsed,
    secrets,
  });
}

async function main(argv = process.argv.slice(2)) {
  const { databaseUrl } = parseCliArgs(argv);
  const secrets = databaseUrl ? parseDatabaseUrl(databaseUrl).secrets : [];
  const started = Date.now();
  const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

  const blocks = readGuideSqlBlocks(root, [...SQL_BLOCK_NAMES, GUARDED_FIX_CALL_BLOCK, RESTORE_OWNER_QUERY_BLOCK]);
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
  const labels = disposableLabelArgs({ lane: "managed-services" });
  const tracker = createResourceTracker();

  const onSignal = (signal) => {
    const errors = tracker.cleanup();
    if (errors.length) {
      console.error(`Owned resource cleanup failed on ${signal}:${NL}${redactSensitiveText(errors.join(NL), secrets)}`);
    }
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (databaseUrl) {
      await runSuppliedDatabaseMode({
        rawDatabaseUrl: databaseUrl,
        runToken,
        blocks,
        migrations,
        postgresImage,
        authImage,
        authPin,
        postgrestImage,
        postgrestPin,
        labels,
        tracker,
        elapsed,
      });
    } else {
      await runReplayLeg({
        runToken,
        blocks,
        migrations,
        postgresImage,
        authImage,
        authPin,
        postgrestImage,
        postgrestPin,
        labels,
        tracker,
        elapsed,
      });
      await runRestoreLeg({
        runToken,
        blocks,
        migrations,
        postgresImage,
        authImage,
        authPin,
        postgrestImage,
        postgrestPin,
        labels,
        tracker,
        elapsed,
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "managed-services lane failed";
    throw new Error(redactSensitiveText(message, secrets));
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
