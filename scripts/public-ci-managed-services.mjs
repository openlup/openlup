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

function psql(container, { user, password, input, singleTransaction = false, tuplesOnly = false }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  args.push(container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1");
  if (tuplesOnly) args.push("-t", "-A");
  if (singleTransaction) args.push("-1");
  args.push("-h", "127.0.0.1", "-U", user, "-d", "postgres");
  return must("docker", args, { input });
}

function psqlExpectFail(container, { user, password, input }) {
  const args = ["exec", "-i"];
  if (password) args.push("-e", `PGPASSWORD=${password}`);
  args.push(container, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", user, "-d", "postgres");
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

async function main() {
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
