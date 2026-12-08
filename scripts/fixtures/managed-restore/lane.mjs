import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { RestoreFailure, RestorePostgres } from "../../managed-restore-pg.mjs";
import { createResourceTracker, main } from "../../public-ci-managed-services.mjs";
import { credentialsScoped, fingerprint } from "./clients.mjs";

const fixtureDir = fileURLToPath(new URL(".", import.meta.url));
const runner = resolve(fixtureDir, "../../public-ci-managed-services.mjs");
const fixture = (name) => readFileSync(join(fixtureDir, name), "utf8");
const profileFixture = JSON.parse(fixture("profile.json"));
const profilePath = resolve(fixtureDir, "../../../config/managed-restore/hosted-supabase-v1.json");
const roleMapPath = join(fixtureDir, "role-map.json");
const fixtureRoles = JSON.parse(fixture("role-map.json")).roles.map(({ source }) => source).join(",");
const fault = (name) => {
  const [body, undo] = fixture(name + ".sql").split("\n-- undo\n");
  return { changes: body.split("\n-- next\n"), undo };
};
const PARITY_FAULTS = [
  ["reset-sequence", "restore/parity (sequence states)"],
  ["lost-edge", "restore/parity (memberships)"],
  ["lost-column-grant", "restore/parity (objects)"],
  ["bypass-drift", "restore/parity (definition"],
];
const UNDO_FENCE = `GRANT openlup_channel_purchase_writer TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY supabase_admin;
  REVOKE fixture_reader FROM fixture_fence_only GRANTED BY supabase_admin;
  SET ROLE postgres;
  REVOKE CONNECT ON DATABASE fixture_source FROM fixture_fence_only;
  GRANT CONNECT ON DATABASE fixture_source TO PUBLIC;
  RESET ROLE;`;
const reparent = (from, to) => `ALTER TABLE private.${from} DETACH PARTITION private.leaf;
  ALTER TABLE private.${to} ATTACH PARTITION private.leaf FOR VALUES FROM (0) TO (10);`;
const DATA_STABILITY = `SELECT pg_catalog.md5(jsonb_build_object(
  'rows',(SELECT jsonb_agg(to_jsonb(x) ORDER BY id,value) FROM public.fixture_access x),
  'sequence',(SELECT jsonb_build_array(last_value,is_called) FROM public.called),
  'counters',(SELECT jsonb_agg(jsonb_build_array(relname,n_tup_ins,n_tup_upd,n_tup_del) ORDER BY relname)
    FROM pg_catalog.pg_stat_all_tables WHERE schemaname IN ('public','private','auth'))
)::text);`;

const FINGERPRINT = `SELECT pg_catalog.md5(jsonb_build_object(
  'roles',(SELECT jsonb_agg(jsonb_build_array(rolname,rolsuper,rolcreaterole,rolcreatedb,rolcanlogin,rolbypassrls,rolconfig)
    ORDER BY rolname) FROM pg_catalog.pg_roles),
  'memberships',(SELECT jsonb_agg(to_jsonb(m) ORDER BY roleid,member,grantor) FROM pg_catalog.pg_auth_members m),
  'settings',(SELECT jsonb_agg(to_jsonb(s) ORDER BY setdatabase,setrole) FROM pg_catalog.pg_db_role_setting s),
  'database',(SELECT jsonb_build_array(datacl,datdba) FROM pg_catalog.pg_database WHERE datname=current_database()),
  'schemas',(SELECT jsonb_agg(jsonb_build_array(nspname,nspowner,nspacl) ORDER BY nspname) FROM pg_catalog.pg_namespace),
  'objects',(SELECT jsonb_agg(jsonb_build_array(c.relname,c.relowner,c.relacl,c.relforcerowsecurity) ORDER BY c.oid)
    FROM pg_catalog.pg_class c WHERE c.oid>=16384)
)::text);`;

function requireFixture(ok, reference) {
  if (!ok) throw new Error("fenced restore fixture assertion failed (" + reference + ")");
}

export function cloudStandIn() {
  const readbacks = new WeakMap();
  return {
    async beforeTargetAdmission(session) {
      await session.command("SET SESSION AUTHORIZATION postgres;", "target");
      const command = session.command.bind(session);
      session.command = async (input, check, ...args) => {
        if (typeof input === "string" || check !== "stream") return command(input, check, ...args);
        let pending = [];
        const observed = [];
        const read = () => session.value(fixture("cloudsql-grantor.sql"));
        const grant = { actor: "after_owner", grants: [["after_owner", "SELECT", false]] };
        const empty = { actor: "after_owner", grants: [] };
        for await (const frame of input) {
          const text = frame.toString("utf8");
          if (!text.includes("-- fixture observed ACL")) {
            pending.push(frame);
            continue;
          }
          await command(Buffer.concat(pending).toString("utf8"), check);
          pending = [];
          requireFixture(text.includes("restore ACL grantor readback"), "translated archive ACL proof");
          observed.push(await read());
          await command(text, check);
          observed.push(await read());
        }
        await command(Buffer.concat(pending).toString("utf8"), check);
        requireFixture(JSON.stringify(observed) === JSON.stringify([grant, empty, empty, grant]), "actual archive ACL grant and revoke tuples");
        readbacks.set(session, observed.length);
      };
    },
    oid10: async (session, rendered, operation) => {
      const pattern = { create: /^CREATE ROLE /u, grant: /^GRANT [^;]+ TO /u, revoke: /^REVOKE [^;]+ FROM /u }[operation];
      requireFixture(pattern?.test(rendered) && !rendered.includes("GRANTED BY") && /^[^;]+;$/u.test(rendered), "exact OID-10 operation");
      await session.command("RESET SESSION AUTHORIZATION;\n" + rendered + "\nSET SESSION AUTHORIZATION postgres;", "envelope");
    },
    async checkpoint(name, { session, plan, spool }) {
      if (name === "archive-rendered") {
        const sql = readFileSync(spool, "utf8");
        const end = sql.lastIndexOf("\n\\unrestrict ");
        requireFixture(end >= 0, "pinned dump wrapper");
        const clauseWitness = [
          "SET SESSION AUTHORIZATION before_owner;",
          "-- fixture observed ACL revoke",
          "REVOKE SELECT ON TABLE private.empty FROM fixture_reader GRANTED BY before_owner;",
          "-- fixture observed ACL grant",
          "GRANT SELECT ON TABLE private.empty TO fixture_reader GRANTED BY before_owner;",
          "RESET SESSION AUTHORIZATION;",
        ].join("\n");
        writeFileSync(spool, sql.slice(0, end) + "\n" + clauseWitness + sql.slice(end));
      }
      if (name === "before-role-metadata" || name === "after-role-metadata") {
        const row = await session.value(`SELECT pg_catalog.json_build_object(
          'actor',current_user,'session',session_user,
          'scratchAdmin',(SELECT admin_option FROM pg_catalog.pg_auth_members WHERE roleid='openlup_channel_purchase_writer'::regrole AND member='postgres'::regrole AND grantor=10),
          'metadataAdmin',(SELECT admin_option AND NOT inherit_option AND NOT set_option FROM pg_catalog.pg_auth_members WHERE roleid='fixture_metadata'::regrole AND member='postgres'::regrole AND grantor=10),
          'login',(SELECT rolcanlogin FROM pg_catalog.pg_roles WHERE rolname='fixture_metadata'),
          'comment',pg_catalog.shobj_description('fixture_metadata'::regrole,'pg_authid'),
          'settings',(SELECT ARRAY['statement_timeout=5s','TimeZone=UTC'] <@ setconfig FROM pg_catalog.pg_db_role_setting
            WHERE setdatabase=0 AND setrole='fixture_metadata'::regrole)
        )::text;`);
        requireFixture(row.actor === plan.admin && row.session === plan.admin && row.scratchAdmin === false && row.metadataAdmin && row.login === false, "restricted role metadata context");
        if (name === "after-role-metadata") requireFixture(row.comment === "Neutral fixture metadata" && row.settings, "role metadata replay");
      }
      if (name === "archive-applied") {
        requireFixture(readbacks.get(session) === 4, "archive ACL readbacks");
      }
      if (name === "schema-create-readback") {
        requireFixture(await session.value(`SELECT pg_catalog.to_json(NOT EXISTS (
          SELECT FROM pg_catalog.pg_auth_members WHERE roleid='after_owner'::regrole AND member='fixture_loader'::regrole
        ))::text;`), "dependent grant waits for baseline ADMIN authority");
      }
    },
  };
}

export async function assertTemporaryCreate(session, activeCreates) {
  requireFixture(activeCreates.some(({ schema, role }) => schema === "public" && role === "fixture_loader"), "planned temporary CREATE");
  const actual = await session.value(`SELECT pg_catalog.to_json(EXISTS (
    SELECT FROM pg_catalog.pg_namespace n CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
    WHERE n.nspname='public' AND a.grantee='fixture_loader'::regrole AND a.privilege_type='CREATE'
  ))::text;`);
  requireFixture(actual, "live temporary CREATE grant tuple");
}

async function killAfterGrant({ environment, argv, cloud, onTarget, syntheticProfile }) {
  const moduleUrl = new URL("kill-after-grant.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { once } from 'node:events';
    import { interruptedRestore } from ${JSON.stringify(moduleUrl)};
    const [request] = await once(process, 'message');
    await interruptedRestore(request);
  `], { env: environment, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  const exited = once(child, "exit");
  let deadline;
  try {
    const checkpoint = Promise.race([
      once(child, "message").then(([message]) => message),
      exited.then(() => { throw new Error("kill-after-grant exited before the live checkpoint"); }),
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error("kill-after-grant checkpoint timed out")), 60_000); }),
    ]);
    child.send({ argv, cloud, syntheticProfile });
    const { backend, psql, failure } = await checkpoint;
    if (failure) throw new Error("kill-after-grant refused before the live checkpoint. " + failure);
    requireFixture(Number.isInteger(backend) && Number.isInteger(psql), "live grant checkpoint");
    process.kill(psql, 0);
    const alive = () => onTarget("SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE pid=" + backend + ";") === "1";
    requireFixture(alive(), "live PostgreSQL backend before kill");
    child.kill("SIGKILL");
    const [, signal] = await exited;
    requireFixture(signal === "SIGKILL", "only CLI parent terminated");
    for (let attempt = 0; attempt < 75; attempt += 1) {
      if (!alive()) return;
      await delay();
    }
    throw new Error("kill-after-grant backend did not roll back");
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

function dockerCommand(args, { input, environment = processEnvironment, check = "docker fixture" } = {}) {
  const result = spawnSync("docker", args, { input, encoding: "utf8", env: environment, maxBuffer: 8 * 1024 * 1024 });
  if (result.status !== 0 || result.error) throw new Error(check + " failed (exit " + (result.status ?? "unavailable") + ")");
  return result.stdout.trim();
}

const delay = () => new Promise((resolve) => setTimeout(resolve, 200));

async function ready(container) {
  for (let attempt = 0; attempt < 75; attempt += 1) {
    const { status } = spawnSync("docker", ["exec", container, "pg_isready", "-h", "127.0.0.1", "-q"], { stdio: "ignore" });
    if (status === 0) return;
    await delay();
  }
  throw new Error("fenced fixture PostgreSQL readiness failed");
}

function endpoint(prefix, host, user, database) {
  return Object.fromEntries(Object.entries({ PGHOST: host, PGPORT: "5432", PGUSER: user, PGDATABASE: database,
    PGSSLMODE: "disable" }).map(([name, value]) => [prefix + "_" + name, value]));
}

function authEnvironment(container, database, password, jwt) {
  return {
    PATH: processEnvironment.PATH,
    ...Object.fromEntries(["HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"].filter((key) => processEnvironment[key] !== undefined)
      .map((key) => [key, processEnvironment[key]])),
    GOTRUE_DB_DATABASE_URL: "postgresql://supabase_auth_admin:" + encodeURIComponent(password) + "@" + container + ":5432/" + database + "?search_path=auth&sslmode=disable",
    GOTRUE_JWT_SECRET: jwt,
  };
}

const AUTH_ARGS = ["-e", "GOTRUE_DB_DRIVER=postgres", "-e", "GOTRUE_DB_DATABASE_URL",
  "-e", "GOTRUE_API_HOST=0.0.0.0", "-e", "GOTRUE_API_PORT=9999", "-e", "API_EXTERNAL_URL=http://127.0.0.1:9999",
  "-e", "GOTRUE_SITE_URL=http://127.0.0.1:3000", "-e", "GOTRUE_JWT_SECRET"];

async function authHealthy(tools, auth, attempts = 75) {
  const request = 'exec 3<>/dev/tcp/"$1"/9999 && printf "GET /health HTTP/1.0\\r\\n\\r\\n" >&3 && read -r -t 2 protocol status rest <&3 && test "$status" = 200';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (spawnSync("docker", ["exec", tools, "bash", "-c", request, "health", auth], { stdio: "ignore" }).status === 0) return;
    await delay();
  }
  throw new Error("restore/auth (health). Keep the fixture target sealed.");
}

export async function runFencedFixture({ postgresImage, authImage, targetProfile = "stock", labels = [], log = console.log, extended = true,
  tracker = createResourceTracker() }) {
  const dir = mkdtempSync(join(tmpdir(), "openlup-fenced-"));
  const token = randomBytes(6).toString("hex");
  const source = "openlup-restore-source-" + token;
  const target = "openlup-restore-target-" + token;
  const tools = "openlup-restore-tools-" + token;
  const network = "openlup-restore-network-" + token;
  const cloud = targetProfile === "cloudsql";
  const targetBootstrap = cloud ? "cloudsqladmin" : "fixture_bootstrap";
  const sourcePassword = "source-" + randomBytes(16).toString("hex") + "!$(&)'";
  const targetPassword = "target-" + randomBytes(16).toString("hex") + "!$(&)'";
  const authPassword = "auth-" + randomBytes(16).toString("hex") + "!$(&)'";
  const jwt = randomBytes(32).toString("hex");
  const passfile = join(dir, "caller-passfile");
  const passwordSql = (role, password) => "ALTER ROLE " + role + " PASSWORD '" + password.replaceAll("'", "''") + "';\n";
  const authEnvs = {
    sourceAuth: authEnvironment(source, "fixture_source", authPassword, jwt),
    targetAuth: authEnvironment(target, "fixture_target", authPassword, jwt),
    failedAuth: authEnvironment(target, "fixture_missing", authPassword, jwt),
  };
  const secrets = {
    source: sourcePassword, target: targetPassword, auth: authPassword, encodedAuth: encodeURIComponent(authPassword),
    jwt, inherited: "unexpected-inherited-password",
    ...Object.fromEntries(Object.entries(authEnvs).map(([name, env]) => [name, env.GOTRUE_DB_DATABASE_URL])),
  };
  const sentinels = Object.fromEntries(Object.entries({ ...secrets, passfile }).map(([name, value]) => [name, fingerprint(value)]));
  const cleanOutput = (output, ref) => requireFixture(Object.values(secrets).every((sentinel) => !output.includes(sentinel)), ref);
  const docker = (args, options = {}, allowed) => {
    requireFixture(credentialsScoped(sentinels, args, options.environment ?? processEnvironment, allowed), "Docker child credential scope");
    return dockerCommand(args, options);
  };
  // Admin SQL runs over the in-container socket; it still passes the child credential guard.
  const sql = (container, user, database, input, check) =>
    docker(["exec", "-i", container, "psql", "-X", "-w", "-qAt", "-U", user, "-d", database, "-v", "ON_ERROR_STOP=1"], { input, check });
  const launchAuth = (args, service, check) => {
    const environment = authEnvs[service];
    requireFixture(!Object.keys(environment).some((key) => /^(?:SOURCE_|TARGET_)?PG/u.test(key)), "Auth child connection scope");
    return docker(args, { environment, check },
      { [service]: "GOTRUE_DB_DATABASE_URL", encodedAuth: "GOTRUE_DB_DATABASE_URL", jwt: "GOTRUE_JWT_SECRET" });
  };
  const cleanup = [];
  const track = (kind, name) => {
    if (kind === "network") tracker.trackNetwork(name);
    else tracker.trackContainer(name);
    cleanup.unshift(kind === "network" ? ["network", "rm", name] : ["rm", "-f", "-v", name]);
  };
  try {
    docker(["network", "create", "--internal", ...labels, network]);
    track("network", network);
    const pg = (container, user, database, credential) => {
      docker(["run", "--pull=never", "-d", "--name", container, "--network", network, ...labels,
        "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_PASSWORD", "-e", "POSTGRES_HOST_AUTH_METHOD=scram-sha-256",
        "-e", "POSTGRES_USER=" + user, "-e", "POSTGRES_DB=" + database, postgresImage],
      { environment: { ...processEnvironment, POSTGRES_PASSWORD: secrets[credential] } }, { [credential]: "POSTGRES_PASSWORD" });
      track("container", container);
    };
    pg(source, "supabase_admin", "fixture_source", "source");
    docker(["run", "--pull=never", "-d", "--name", tools, "--network", network, ...labels,
      "--mount", "type=bind,source=" + dir + ",destination=" + dir, postgresImage, "sleep", "infinity"]);
    track("container", tools);
    await ready(source);
    const prepare = "CREATE ROLE postgres LOGIN CREATEROLE CREATEDB;\n";
    sql(source, "supabase_admin", "fixture_source", prepare + "ALTER DATABASE fixture_source OWNER TO postgres;\n"
      + fixture("fenced.sql") + passwordSql("postgres", sourcePassword) + passwordSql("supabase_auth_admin", authPassword), "source setup");
    const authLogin = cloud ? "CREATE ROLE supabase_auth_admin LOGIN;" : "SET SESSION AUTHORIZATION postgres; CREATE ROLE supabase_auth_admin LOGIN;";
    const newTarget = async () => {
      pg(target, targetBootstrap, "fixture_target", "target");
      await ready(target);
      sql(target, targetBootstrap, "fixture_target", prepare + "ALTER DATABASE fixture_target OWNER TO postgres;\n"
        + passwordSql("postgres", targetPassword) + authLogin
        + "\nCREATE ROLE service_role NOLOGIN; RESET SESSION AUTHORIZATION; ALTER ROLE service_role BYPASSRLS;", "target setup");
    };
    await newTarget();
    if (authImage) {
      const migrate = source + "-auth";
      track("container", migrate);
      launchAuth(["run", "--pull=never", "--rm", "--name", migrate, ...labels, "--network", network, ...AUTH_ARGS, authImage, "auth", "migrate"],
        "sourceAuth", "restore/auth source migration");
      sql(source, "supabase_admin", "fixture_source", `
        ALTER FUNCTION auth.uid() SET search_path TO pg_catalog;
        ALTER FUNCTION auth.role() SET search_path TO pg_catalog;
        ALTER FUNCTION auth.email() SET search_path TO pg_catalog;
        ALTER FUNCTION auth.jwt() SET search_path TO pg_catalog;`, "pin Auth routine paths");
    }

    const bin = join(dir, "bin");
    const captures = join(dir, "capture");
    mkdirSync(bin, { mode: 0o700 });
    mkdirSync(captures, { mode: 0o700 });
    writeFileSync(join(bin, "container"), tools, { mode: 0o600 });
    writeFileSync(join(bin, "sentinels.json"), JSON.stringify(sentinels), { mode: 0o600 });
    for (const command of ["psql", "pg_dump", "pg_dumpall", "pg_restore"]) {
      const path = join(bin, command);
      copyFileSync(join(fixtureDir, "clients.mjs"), path);
      chmodSync(path, 0o700);
    }
    writeFileSync(join(bin, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
    writeFileSync(passfile, target + ":5432:fixture_target:" + (cloud ? targetBootstrap : "postgres") + ":" + targetPassword + "\n", { mode: 0o600 });
    const environment = {
      PATH: bin + ":" + processEnvironment.PATH,
      ...endpoint("SOURCE", source, "supabase_admin", "fixture_source"),
      ...endpoint("TARGET", target, cloud ? targetBootstrap : "postgres", "fixture_target"),
      SOURCE_PGPASSWORD: sourcePassword,
      TARGET_PGPASSFILE: passfile,
      PGPASSWORD: secrets.inherited,
      GOTRUE_JWT_SECRET: jwt,
    };
    for (const [host, user, database] of [[source, "supabase_admin", "fixture_source"],
      [target, cloud ? targetBootstrap : "postgres", "fixture_target"]]) {
      const probeArgs = ["exec", tools, "psql", "-X", "-w", "-h", host, "-U", user, "-d", database, "-c", "SELECT 1"];
      requireFixture(credentialsScoped(sentinels, probeArgs, processEnvironment), "Docker child credential scope");
      const probe = spawnSync("docker", probeArgs, { stdio: "ignore" });
      requireFixture(probe.status === 2, "TCP client requires fixture credential");
    }
    const args = ["--restore", "--source-profile", "hosted-supabase-v1", "--capture-dir", captures,
      "--role-map", roleMapPath, "--adopter-roles", fixtureRoles, "--provider-profile", targetProfile];
    const delta = ["--temporary-source-grants", join(fixtureDir, "delta.json")];
    const syntheticProfile = join(dir, "cloud-profile.json");
    if (cloud) {
      const document = JSON.parse(readFileSync(profilePath, "utf8"));
      document.providerGrantors.push(profileFixture.additionalProviderAclGrantor);
      writeFileSync(syntheticProfile, JSON.stringify(document), { mode: 0o600 });
    }
    const targetOptions = cloud ? { ...cloudStandIn(), profilePath: syntheticProfile } : {};
    const invoke = async (tail, expect, override = {}, cli = args, realCli = false) => {
      if (!realCli && (expect || cloud || Object.keys(override).length)) {
        try {
          await main([...cli, ...tail], { fencedRestore: { environment, log: () => {}, ...targetOptions, ...override,
            async checkpoint(name, context) {
              await targetOptions.checkpoint?.(name, context);
              await override.checkpoint?.(name, context);
            },
          } });
        } catch (error) {
          if (expect && error instanceof Error && error.message.includes(expect)) {
            cleanOutput(error.message, "fixed refusal confidentiality");
            return;
          }
          throw error;
        }
        if (!expect) return;
        throw new Error("expected fenced restore refusal " + expect);
      }
      const sourceBefore = onSource(FINGERPRINT);
      const result = spawnSync(process.execPath, [runner, ...cli, ...tail], { env: environment, encoding: "utf8" });
      const output = result.stdout + result.stderr;
      cleanOutput(output, "CLI output confidentiality");
      requireFixture(!result.error && (expect ? result.status === 1 && output.includes(expect) : result.status === 0),
        "CLI phase " + tail[0] + " (exit " + result.status + ") " + output.trim());
      requireFixture(onSource(FINGERPRINT) === sourceBefore, "unchanged source after normal CLI phase");
    };
    const onSource = (input, check) => sql(source, "supabase_admin", "fixture_source", input, check);
    const onTarget = (input, check) => sql(target, targetBootstrap, "fixture_target", input, check);
    let untouched = onTarget(FINGERPRINT, "target catalogue fingerprint");
    const assertTargetUntouched = () => requireFixture(onTarget(FINGERPRINT) === untouched, "untouched target catalogue");
    const discardTarget = async () => {
      docker(["rm", "-f", "-v", target]);
      await newTarget();
      untouched = onTarget(FINGERPRINT, "fresh target catalogue fingerprint");
    };
    const unchangedPhase = async (tail, expect, override = {}, cli) => {
      const previous = onSource(FINGERPRINT);
      let writable = false;
      await invoke(tail, expect, {
        ...override,
        spawn(command, commandArgs, options) {
          writable ||= options.env.PGOPTIONS?.includes("default_transaction_read_only=off") ?? false;
          return (override.spawn ?? spawn)(command, commandArgs, options);
        },
      }, cli);
      requireFixture(!writable, "admission refusal precedes writable target session");
      requireFixture(onSource(FINGERPRINT) === previous, "unchanged source catalogue");
      assertTargetUntouched();
    };
    const sourceBeforePreflight = onSource(FINGERPRINT);
    await invoke(["--preflight-only"]);
    requireFixture(onSource(FINGERPRINT) === sourceBeforePreflight, "preflight source catalogue unchanged");
    assertTargetUntouched();
    if (extended && !cloud) {
      // A session-mode pooler ignores startup options: the source session then starts writable with row security on.
      const dropOptions = (command, commandArgs, options) =>
        spawn(command, commandArgs, { ...options, env: { ...options.env, OPENLUP_FIXTURE_DROP_STARTUP_OPTIONS: "1" } });
      const pooled = new RestorePostgres(environment, dropOptions);
      const bare = dropOptions("psql", ["-X", "-w", "-qAt", "-c", "SHOW default_transaction_read_only", "-c", "SHOW row_security"],
        { env: pooled.env("source"), stdio: ["ignore", "pipe", "ignore"] });
      let bareOutput = "";
      bare.stdout.on("data", (chunk) => { bareOutput += chunk; });
      const [bareCode] = await once(bare, "close");
      requireFixture(bareCode === 0 && bareOutput === "off\non\n", "dropped startup options leave a writable source session");
      const guarded = pooled.session("source");
      try {
        requireFixture(JSON.stringify(await guarded.rows("SELECT pg_catalog.to_json(pg_catalog.current_setting('transaction_read_only') || '/' || pg_catalog.current_setting('row_security'))::text;"))
          === JSON.stringify(["on/off"]), "guarded source session is read-only with row security off");
        let refused = false;
        try { await guarded.command("CREATE TABLE public.pooled_write_probe ();", "catalogue"); } catch (error) {
          refused = error instanceof RestoreFailure && error.message.startsWith("restore/catalogue (source");
        }
        requireFixture(refused, "guarded source session refuses a write");
      } finally {
        await guarded.close();
      }
      requireFixture(onSource("SELECT pg_catalog.to_regclass('public.pooled_write_probe') IS NULL;") === "t", "no source write behind a pooler");
      await unchangedPhase(["--preflight-only"], undefined, { spawn: dropOptions });
      await unchangedPhase(["--preflight-only", "--schema", JSON.parse(fixture("missing-schema.json")).schema], "restore/selection (requested schema)");
      for (const [file, refusal] of [
        ["unknown-trigger", "restore/profile (event trigger"], ["unlisted-role", "restore/profile (role "],
        ["provider-owner", "restore/profile (retained object owner"], ["dynamic-sql", "restore/dependency (routine"],
      ]) {
        const { changes: [change], undo } = fault(file);
        onSource(change, file + " overlay");
        await unchangedPhase(["--preflight-only"], refusal);
        onSource(undo, file + " undo");
        await unchangedPhase(["--preflight-only"]);
      }
      const emptyMap = join(dir, "empty-map.json");
      writeFileSync(emptyMap, '{"version":1,"roles":[]}', { mode: 0o600 });
      await unchangedPhase(["--preflight-only"], "restore/profile (role ",
        {}, args.map((value) => value === roleMapPath ? emptyMap : value));

      const eventProfile = join(dir, "event-profile.json");
      const eventPin = JSON.parse(readFileSync(profilePath, "utf8"));
      eventPin.eventTriggers.find(({ name }) => name === "pgrst_ddl_watch").routineSha256 =
        "8589cb8a76be3d7c89dea7f075c9d39e41457899113a8f40b17394d9d170821d";
      writeFileSync(eventProfile, JSON.stringify(eventPin), { mode: 0o600 });
      onSource("CREATE EVENT TRIGGER pgrst_ddl_watch ON ddl_command_end EXECUTE FUNCTION extensions.pgrst_ddl_watch();");
      const eventCapture = mkdtempSync(join(dir, "event-capture-"));
      await invoke(["--pre-fence-capture"], undefined, { profilePath: eventProfile }, args.map((value) => value === captures ? eventCapture : value));
      onSource(`CREATE OR REPLACE FUNCTION extensions.pgrst_ddl_watch() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM 1; END $$;`);
      await unchangedPhase(["--pre-fence-capture"], "restore/profile (event trigger", { profilePath: eventProfile });
      requireFixture(!existsSync(join(captures, "f0.json")), "body-only event trigger drift refused at first capture");
      onSource("DROP EVENT TRIGGER pgrst_ddl_watch;");

      for (const [seed, undo, refusal] of [
        ["CREATE TABLE public.child () INHERITS (public.fixture_access);", "DROP TABLE public.child;", "restore/selection (inheritance)"],
        ["CREATE FUNCTION public.ambient_fn() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN hidden_fn(); END $$;",
          "DROP FUNCTION public.ambient_fn();", "restore/dependency (routine"],
        ["CREATE FUNCTION public.default_owner(name text DEFAULT 'before_owner') RETURNS text LANGUAGE sql RETURN name;",
          "DROP FUNCTION public.default_owner(text);", "restore/dependency (routine"],
        ["ALTER ROLE postgres BYPASSRLS; ALTER ROLE postgres SET row_security=off;",
          "ALTER ROLE postgres NOBYPASSRLS; ALTER ROLE postgres RESET row_security;", "restore/target (BYPASSRLS"],
      ]) {
        onSource(seed);
        await unchangedPhase(["--preflight-only"], refusal);
        onSource(undo);
      }
      for (const body of [
        "SeT search_path TO extensions", "SET LOCAL search_path TO extensions", "SET SESSION search_path TO extensions",
        "RESET search_path", "RESET ALL", "PERFORM pg_catalog.set_config('search_path', 'extensions', false)", "DISCARD ALL",
      ]) {
        onSource(`CREATE FUNCTION public.mutable_path() RETURNS void LANGUAGE plpgsql SET search_path TO pg_catalog
          AS $$ BEGIN ${body}; END $$;`);
        await unchangedPhase(["--preflight-only"], "restore/dependency (routine");
        onSource("DROP FUNCTION public.mutable_path();");
      }
      const excluded = fault("excluded-default");
      const profile = JSON.parse(readFileSync(profilePath, "utf8"));
      profile.excludedExtensions.push(profileFixture.excludedTestExtension);
      const excludedProfile = join(dir, "profile.json");
      writeFileSync(excludedProfile, JSON.stringify(profile), { mode: 0o600 });
      onSource(excluded.changes[0], "excluded default overlay");
      await unchangedPhase(["--preflight-only"], "restore/dependency (catalogue dependency)", { profilePath: excludedProfile });
      onSource(excluded.undo, "excluded default undo");

      const limited = { ...environment, SOURCE_PGUSER: "postgres" };
      await unchangedPhase(["--preflight-only"], "restore/stability", { environment: limited });
      const globals = fault("globals-drift");
      await invoke(["--pre-fence-capture"], "restore/globals (catalogue overlap)", {
        checkpoint(name) { if (name === "f0-snapshot") onSource(globals.changes[0], "globals drift overlay"); },
      });
      requireFixture(!existsSync(join(captures, "f0.json")), "withheld F0 after globals drift");
      onSource(globals.undo, "globals drift undo");
      onSource("ALTER ROLE fixture_metadata SET fixture.secret TO '" + targetPassword.replaceAll("'", "''") + "';", "setting confidentiality overlay");
      await invoke(["--pre-fence-capture"], "restore/catalogue (setting", {}, args, true);
      requireFixture(!existsSync(join(captures, "f0.json")), "withheld F0 for opaque setting");
      onSource("ALTER ROLE fixture_metadata RESET fixture.secret;", "undo opaque setting");
    }
    await invoke(["--pre-fence-capture"]);
    sql(source, "supabase_admin", "fixture_source", fixture("fence.sql"), "fence delta");
    if (extended && !cloud) {
      onSource("GRANT fixture_reader TO fixture_metadata WITH INHERIT FALSE, SET FALSE GRANTED BY supabase_admin;", "undeclared membership delta");
      await unchangedPhase(["--capture-fence-baseline", ...delta], "restore/authority (membership delta)");
      requireFixture(!existsSync(join(captures, "f5.json")), "withheld F5 for undeclared delta");
      onSource("REVOKE fixture_reader FROM fixture_metadata GRANTED BY supabase_admin;", "undo undeclared membership delta");
    }
    await invoke(["--capture-fence-baseline", ...delta]);
    if (extended && !cloud) {
      onSource(fixture("same-cluster.sql"), "same cluster database setup");
      const sameConnection = { ...environment, ...endpoint("TARGET", source, "postgres", "fixture_same_cluster"), TARGET_PGPASSWORD: sourcePassword };
      delete sameConnection.TARGET_PGPASSFILE;
      const secondary = () => sql(source, "supabase_admin", "fixture_same_cluster", FINGERPRINT);
      const sameBefore = secondary();
      const identity = "SELECT system_identifier::text || '|' || (SELECT oid::text FROM pg_catalog.pg_database WHERE datname=current_database()) FROM pg_catalog.pg_control_system();";
      const [sourceSystem, sourceOid] = onSource(identity).split("|");
      const [targetSystem, targetOid] = sql(source, "supabase_admin", "fixture_same_cluster", identity).split("|");
      requireFixture(sourceSystem === targetSystem && sourceOid !== targetOid, "distinct database identities on one cluster");
      for (const tail of [["--preflight-only", ...delta], delta]) {
        await unchangedPhase(tail, "restore/input/separation", { environment: sameConnection });
        requireFixture(secondary() === sameBefore, "unchanged same-cluster target");
      }
      await unchangedPhase(delta, "restore/client (pg_dump, exit 1)", {
        spawn(command, commandArgs, options) {
          return command === "pg_dump" && commandArgs.includes("--format=custom")
            ? spawn("/usr/bin/false", [], options) : spawn(command, commandArgs, options);
        },
      });
      for (const statement of [
        "\\echo unsupported",
        "ALTER TABLE ONLY public.fixture_access ALTER COLUMN id SET DEFAULT 1, DISABLE ROW LEVEL SECURITY;",
        "ALTER TABLE ONLY public.fixture_access ALTER COLUMN threshold SET DEFAULT (1 > = 2);",
        String.raw`ALTER TABLE ONLY public.fixture_access ALTER COLUMN escaped SET DEFAULT E'\\\\\\141'::text;`,
        "COMMENT ON FUNCTION public.fixture_fn(text) IS 'wrong overload';",
        "GRANT EXECUTE ON FUNCTION public.fixture_fn(text) TO fixture_reader;",
        "SET SESSION AUTHORIZATION fixture_reader; GRANT SELECT ON public.fixture_access TO fixture_loader; RESET SESSION AUTHORIZATION;",
      ]) {
        await unchangedPhase(delta, "restore/stream (statement", {
          checkpoint(name, { spool }) {
            if (name !== "archive-rendered") return;
            const sql = readFileSync(spool, "utf8");
            writeFileSync(spool, sql.replace(/^(\\unrestrict )/mu, statement + "\n$1"));
          },
        });
      }
      await unchangedPhase(delta, "restore/profile (archive inventory)", {
        checkpoint(name, { toc }) {
          if (name === "archive-toc") appendFileSync(toc, "99991; 0 0 EVENT TRIGGER - filtered_trigger unknown_archive_role\n");
        },
      });
      requireFixture(!existsSync(join(captures, "restored.json")), "withheld success after admission refusals");
    }
    let applyArgs = args;
    let activeCapture = captures;
    if (extended) {
      const replaceBaseline = async () => {
        activeCapture = mkdtempSync(join(dir, "replacement-"));
        copyFileSync(join(captures, "f0.json"), join(activeCapture, "f0.json"));
        applyArgs = args.map((value) => value === captures ? activeCapture : value);
        await invoke(["--capture-fence-baseline", ...delta], undefined, {}, applyArgs);
      };
      const attempt = async (tail, expected, override) => {
        await invoke(tail, expected, override, applyArgs);
        assertTargetUntouched();
        requireFixture(!existsSync(join(activeCapture, "restored.json")), "withheld success after fault");
      };
      if (!cloud) {
        const { changes, undo } = fault("write-after-f5");
        const barriers = ["before-transport", "source-snapshot", "archive-closed"];
        for (const [ordinal, stage] of barriers.entries()) {
          await attempt(delta, "restore/stability", {
            checkpoint(name) { if (name === stage) onSource(changes[ordinal], "committed source write"); },
          });
          onSource(undo, "undo source write");
          await replaceBaseline();
        }
        const definition = fault("definition-after-snapshot");
        for (const stage of ["archive-closed", "before-commit"]) {
          const before = onSource(DATA_STABILITY);
          await attempt(delta, "restore/stability (definitions)", {
            checkpoint(name, { spool }) {
              if (name === "archive-rendered") requireFixture(/CREATE POLICY allow_reader[^;]+USING \(\(id = 1\)\)/u.test(readFileSync(spool, "utf8")), "archive retained original policy");
              if (name === stage) onSource(definition.changes[0], "committed definition change");
            },
          });
          requireFixture(onSource(DATA_STABILITY) === before, "policy-only drift preserved data and counters");
          onSource(definition.undo, "undo source definition");
          await replaceBaseline();
          if (stage === "before-commit") await discardTarget();
        }
        await attempt(delta, "restore/stability (definitions)", {
          checkpoint(name) { if (name === "before-commit") onSource(reparent("partitioned", "alternate")); },
        });
        onSource(reparent("alternate", "partitioned"));
        await discardTarget();
        for (const [file, refusal] of PARITY_FAULTS) {
          for (const change of fault(file).changes) {
            await attempt(delta, refusal, { checkpoint: (name, { session }) => name === "before-parity" ? session.command(change, "parity") : undefined });
            await discardTarget();
          }
        }
      } else {
        for (const [from, to, refusal] of [
          ["AUTHORIZATION before_owner;", "AUTHORIZATION fixture_reader;", "restore/envelope (implicit ACL grantor)"],
          ["GRANTED BY before_owner;", "GRANTED BY unknown_grantor;", "restore/stream (statement"],
        ]) {
          await attempt(delta, refusal, {
            async checkpoint(name, context) {
              if (name !== "archive-rendered") return;
              const sql = readFileSync(context.spool, "utf8");
              const start = sql.lastIndexOf("SET SESSION AUTHORIZATION before_owner;");
              requireFixture(start >= 0, "explicit provider clause fixture");
              writeFileSync(context.spool, sql.slice(0, start) + sql.slice(start).replace(from, to));
            },
          });
        }
        const writer = "openlup_channel_purchase_writer";
        const scratch = "GRANT " + writer + " TO postgres WITH ADMIN FALSE, INHERIT TRUE, SET TRUE;";
        const second = "GRANT " + writer + " TO fixture_metadata WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;";
        const mismatch = [
          ["scratch-granted", "REVOKE " + writer + " FROM postgres; " + second
            + " GRANT " + writer + " TO postgres WITH ADMIN FALSE, INHERIT TRUE, SET TRUE GRANTED BY fixture_metadata;"],
          ["scratch-granted", second + " GRANT " + writer + " TO postgres WITH ADMIN FALSE, INHERIT TRUE, SET TRUE GRANTED BY fixture_metadata;"],
          ["scratch-granted", "GRANT " + writer + " TO postgres WITH ADMIN TRUE, INHERIT TRUE, SET TRUE;"],
          ["scratch-revoked", scratch],
        ];
        for (const [phase, change] of mismatch) {
          await attempt(delta, phase === "scratch-revoked" ? "scratch revoke readback" : "scratch grant readback", {
            async checkpoint(name, { session, edge }) {
              if (name === phase && edge.role === writer) await session.command("RESET SESSION AUTHORIZATION;\n" + change + "\nSET SESSION AUTHORIZATION postgres;", "envelope");
            },
          });
          await discardTarget();
        }
      }
      let liveCreate = false;
      await attempt(delta, "restore/envelope", {
        async checkpoint(name, { session, activeCreates }) {
          if (name !== "schema-create-readback") return;
          await assertTemporaryCreate(session, activeCreates);
          liveCreate = true;
          await session.command("SELECT 1 / 0;", "envelope");
        },
      });
      requireFixture(liveCreate, "ordinary failure after live temporary CREATE");
      await discardTarget();
      await killAfterGrant({ environment, argv: [...applyArgs, ...delta], cloud, onTarget, syntheticProfile });
      assertTargetUntouched();
      requireFixture(!existsSync(join(activeCapture, "restored.json")), "withheld success after parent termination");
      await discardTarget();
    }
    await invoke(delta, undefined, {}, applyArgs);
    if (cloud) {
      requireFixture(onTarget(`SELECT count(*) FROM pg_catalog.pg_auth_members
        WHERE roleid='after_owner'::regrole AND member='fixture_loader'::regrole AND grantor='postgres'::regrole
          AND NOT admin_option AND NOT inherit_option AND NOT set_option;`) === "1", "dependent grant restored after baseline ADMIN");
    }
    let activeAuth;
    if (authImage) {
      onTarget(passwordSql("supabase_auth_admin", authPassword), "prepare restored Auth login");
      const auth = "openlup-restore-auth-" + token;
      launchAuth(["run", "--pull=never", "-d", "--name", auth, ...labels, "--network", network, ...AUTH_ARGS, authImage],
        "targetAuth", "restore/auth launch");
      track("container", auth);
      await authHealthy(tools, auth);
      activeAuth = auth;
      if (extended && !cloud) {
        const failed = auth + "-failed";
        launchAuth(["run", "--pull=never", "-d", "--name", failed, ...labels, "--network", network, ...AUTH_ARGS, authImage],
          "failedAuth", "restore/auth fault launch");
        track("container", failed);
        let refused = false;
        try { await authHealthy(tools, failed, 5); } catch (error) { refused = error.message.startsWith("restore/auth (health)"); }
        requireFixture(refused, "Auth health refusal");
      }
    }
    await invoke(["--verify-only", ...delta], undefined, {}, applyArgs);
    if (extended && !cloud) {
      onSource(reparent("partitioned", "alternate"));
      await invoke(["--verify-only", ...delta], "restore/definition (F0 fingerprint)", {}, applyArgs, true);
      onSource(reparent("alternate", "partitioned"));
      const replacement = mkdtempSync(join(dir, "stale-success-"));
      copyFileSync(join(activeCapture, "f0.json"), join(replacement, "f0.json"));
      const replacementArgs = applyArgs.map((value) => value === activeCapture ? replacement : value);
      await invoke(["--capture-fence-baseline", ...delta], undefined, {}, replacementArgs);
      copyFileSync(join(activeCapture, "restored.json"), join(replacement, "restored.json"));
      await invoke(["--verify-only", ...delta], "restore/input/lineage (restored.json)", {}, replacementArgs);
      for (const [file, refusal] of PARITY_FAULTS) {
        const { changes, undo } = fault(file);
        for (const change of changes) {
          sql(target, "postgres", "fixture_target", change, "post-Auth parity fault");
          await invoke(["--verify-only", ...delta], refusal, {}, applyArgs);
          sql(target, "postgres", "fixture_target", undo, "undo post-Auth parity fault");
        }
      }
      if (authImage) {
        onTarget("INSERT INTO auth.schema_migrations(version) VALUES ('20990101000001');", "post-Auth ledger fault");
        await invoke(["--verify-only", ...delta], "restore/parity (Auth ledger)", {}, applyArgs);
        onTarget("DELETE FROM auth.schema_migrations WHERE version='20990101000001';", "undo ledger fault");
      }
      onTarget("INSERT INTO public.fixture_access VALUES (2,'" + sourcePassword.replaceAll("'", "''") + "');", "post-Auth data fault");
      await invoke(["--verify-only", ...delta], "restore/parity (relation data)", {}, applyArgs, true);
      onTarget("DELETE FROM public.fixture_access WHERE id=2;", "undo row drift");
      await invoke(["--verify-only", ...delta], undefined, {}, applyArgs);
      const runtime = sql(target, "fixture_loader", "fixture_target", "SET ROLE fixture_reader; SELECT nextval('public.called'),nextval('public.uncalled'); INSERT INTO public.fixture_access VALUES (1,'runtime witness');", "runtime SET-only writes");
      requireFixture(runtime === "4|8", "runtime sequence continuation");
      let denied = false;
      try {
        sql(target, "fixture_loader", "fixture_target", "SET ROLE fixture_reader; INSERT INTO public.fixture_access VALUES (2,'denied witness');", "runtime RLS denial");
      } catch (error) { denied = error.message === "runtime RLS denial failed (exit 3)"; }
      requireFixture(denied, "runtime forced RLS denial");
      if (activeAuth) docker(["rm", "-f", "-v", activeAuth]);
      await discardTarget();
      onSource(UNDO_FENCE + `
        SET ROLE postgres;
        CREATE TABLE public.fixture_large (id integer, body text);
        INSERT INTO public.fixture_large SELECT id, pg_catalog.repeat('x',65536)
          FROM pg_catalog.generate_series(1,2053) id;
        RESET ROLE;`, "large archive fixture seed");
      const largeCapture = mkdtempSync(join(dir, "large-archive-"));
      const largeArgs = args.map((value) => value === captures ? largeCapture : value);
      await invoke(["--pre-fence-capture"], undefined, {}, largeArgs);
      onSource(fixture("fence.sql"), "large archive fence delta");
      await invoke(["--capture-fence-baseline", ...delta], undefined, {}, largeArgs);
      let renderings = 0;
      await invoke(delta, undefined, {
        spawn(command, commandArgs, options) {
          const archive = command === "pg_dump" && commandArgs.includes("--format=custom");
          return spawn(command, archive ? [...commandArgs, "--compress=0"] : commandArgs, options);
        },
        checkpoint(name, { spool }) {
          if (name !== "archive-rendered") return;
          const formerLimit = 128 * 1024 * 1024;
          requireFixture(statSync(join(dirname(spool), "source.dump")).size > formerLimit
            && statSync(spool).size > formerLimit, "archive and rendering exceed the former buffer limit");
          renderings += 1;
        },
      }, largeArgs);
      requireFixture(renderings === 1 && existsSync(join(largeCapture, "restored.json")), "one large rendering applied through COMMIT");
    }
    if (extended && cloud) {
      if (activeAuth) docker(["rm", "-f", "-v", activeAuth]);
      await discardTarget();
      const cases = [
        ["role setting authority",
          "ALTER ROLE postgres SET log_statement = 'none';",
          "ALTER ROLE postgres RESET log_statement;"],
        ["membership grant authority", `
          SET SESSION AUTHORIZATION postgres;
          GRANT before_owner TO fixture_metadata WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY postgres;
          RESET SESSION AUTHORIZATION;
          SET SESSION AUTHORIZATION fixture_metadata;
          GRANT before_owner TO fixture_fence_only WITH INHERIT FALSE, SET FALSE GRANTED BY fixture_metadata;
          RESET SESSION AUTHORIZATION;`,
          "REVOKE before_owner FROM fixture_metadata GRANTED BY postgres CASCADE;"],
        ["role metadata authority",
          "REVOKE fixture_metadata FROM postgres GRANTED BY supabase_admin; ALTER ROLE fixture_metadata RESET statement_timeout;",
          ""],
      ];
      for (const [refusal, overlay, undo] of cases) {
        onSource(UNDO_FENCE + overlay, refusal + " setup");
        const rejectedCapture = mkdtempSync(join(dir, "cloud-refusal-"));
        const rejectedArgs = args.map((value) => value === captures ? rejectedCapture : value);
        await invoke(["--pre-fence-capture"], undefined, {}, rejectedArgs);
        await unchangedPhase(["--preflight-only"], refusal, {}, rejectedArgs);
        onSource(fixture("fence.sql"));
        await invoke(["--capture-fence-baseline", ...delta], undefined, {}, rejectedArgs);
        await unchangedPhase(delta, refusal, {}, rejectedArgs);
        requireFixture(!existsSync(join(rejectedCapture, "restored.json")), "withheld success for " + refusal);
        if (undo) onSource(undo);
      }
    }
    for (const entry of readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      for (const name of readdirSync(join(dir, entry.name))) {
        if (["f0.json", "f5.json", "restored.json", "selected.sql", "source.toc", "restore.list", "acl.sql", "acl.list"].includes(name)) {
          cleanOutput(readFileSync(join(dir, entry.name, name), "utf8"), "capture and retained spool confidentiality");
        }
      }
    }
    log("Fenced managed restore " + targetProfile + " fixture passed");
  } finally {
    for (const args of cleanup) spawnSync("docker", args, { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
}
