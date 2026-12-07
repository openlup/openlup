import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { fileURLToPath } from "node:url";
import { main } from "../../public-ci-managed-services.mjs";

const fixtureDir = fileURLToPath(new URL(".", import.meta.url));
const runner = resolve(fixtureDir, "../../public-ci-managed-services.mjs");
const fixture = (name) => readFileSync(join(fixtureDir, name), "utf8");
const profileFixture = JSON.parse(fixture("profile.json"));
const profilePath = resolve(fixtureDir, "../../../config/managed-restore/hosted-supabase-v1.json");
const fixtureRoles = profileFixture.additionalRoles.map(({ name }) => name).join(",");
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
  return {
    beforeTargetAdmission: (session) => session.command("SET SESSION AUTHORIZATION postgres;", "target"),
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
          "GRANT SELECT ON TABLE private.empty TO fixture_reader GRANTED BY before_owner;",
          "REVOKE SELECT ON TABLE private.empty FROM fixture_reader GRANTED BY before_owner;",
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
          'setting',(SELECT 'statement_timeout=5s'=ANY(setconfig) FROM pg_catalog.pg_db_role_setting WHERE setdatabase=0 AND setrole='fixture_metadata'::regrole)
        )::text;`);
        requireFixture(row.actor === plan.admin && row.session === plan.admin && row.scratchAdmin === false && row.metadataAdmin && row.login === false, "restricted role metadata context");
        if (name === "after-role-metadata") requireFixture(row.comment === "Neutral fixture metadata" && row.setting, "role metadata replay");
      }
      if (name === "archive-applied") {
        const [grant, revoked] = await session.rows(fixture("cloudsql-grantor.sql"));
        requireFixture(grant.acting === "after_owner" && grant.grantors?.length === 1 && grant.grantors[0] === "after_owner" && revoked === true,
          "restricted object ACL grantor");
      }
    },
  };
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
    const { backend, psql } = await checkpoint;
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

function docker(args, { input, environment = processEnvironment, check = "docker fixture" } = {}) {
  if (args.includes("GOTRUE_DB_DATABASE_URL")) {
    const sentinels = [environment.GOTRUE_DB_DATABASE_URL, environment.GOTRUE_JWT_SECRET];
    requireFixture(sentinels.every((value) => value && args.every((arg) => !arg.includes(value)))
      && !Object.keys(environment).some((key) => /^(?:SOURCE_|TARGET_)?PG/u.test(key)), "Auth child credential scope");
  }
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

function sql(container, user, database, input, check) {
  return docker(["exec", "-i", container, "psql", "-X", "-w", "-qAt", "-U", user, "-d", database, "-v", "ON_ERROR_STOP=1"], { input, check });
}

function endpoint(prefix, host, user, database) {
  return Object.fromEntries(Object.entries({ PGHOST: host, PGPORT: "5432", PGUSER: user, PGDATABASE: database,
    PGSSLMODE: "disable", PGPASSWORD: prefix + ' sentinel!$(&)\'' }).map(([name, value]) => [prefix + "_" + name, value]));
}

function authEnvironment(container, database) {
  const serviceSentinel = encodeURIComponent('fixture Auth !$(\'&' + randomBytes(8).toString("hex"));
  return {
    PATH: processEnvironment.PATH,
    ...Object.fromEntries(["HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG"].filter((key) => processEnvironment[key] !== undefined)
      .map((key) => [key, processEnvironment[key]])),
    GOTRUE_DB_DATABASE_URL: "postgresql://supabase_auth_admin:" + serviceSentinel + "@" + container + ":5432/" + database + "?search_path=auth&sslmode=disable",
    GOTRUE_JWT_SECRET: randomBytes(32).toString("hex"),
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

export async function runFencedFixture({ postgresImage, authImage, targetProfile = "stock", labels = [], log = console.log, extended = true }) {
  const dir = mkdtempSync(join(tmpdir(), "openlup-fenced-"));
  const token = randomBytes(6).toString("hex");
  const source = "openlup-restore-source-" + token;
  const target = "openlup-restore-target-" + token;
  const tools = "openlup-restore-tools-" + token;
  const network = "openlup-restore-network-" + token;
  const cloud = targetProfile === "cloudsql";
  const targetBootstrap = cloud ? "cloudsqladmin" : "fixture_bootstrap";
  const cleanup = [];
  try {
    docker(["network", "create", "--internal", ...labels, network]);
    cleanup.push(["network", "rm", network]);
    const pg = (container, user, database) => {
      docker(["run", "--pull=never", "-d", "--name", container, "--network", network, ...labels,
        "--tmpfs", "/var/lib/postgresql/data", "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
        "-e", "POSTGRES_USER=" + user, "-e", "POSTGRES_DB=" + database, postgresImage]);
      cleanup.unshift(["rm", "-f", "-v", container]);
    };
    pg(source, "supabase_admin", "fixture_source");
    docker(["run", "--pull=never", "-d", "--name", tools, "--network", network, ...labels,
      "--mount", "type=bind,source=" + dir + ",destination=" + dir, postgresImage, "sleep", "infinity"]);
    cleanup.unshift(["rm", "-f", "-v", tools]);
    await ready(source);
    const prepare = "CREATE ROLE postgres LOGIN CREATEROLE CREATEDB;\n";
    sql(source, "supabase_admin", "fixture_source", prepare + "ALTER DATABASE fixture_source OWNER TO postgres;\n" + fixture("fenced.sql"), "source setup");
    const authLogin = cloud ? "CREATE ROLE supabase_auth_admin LOGIN;" : "SET SESSION AUTHORIZATION postgres; CREATE ROLE supabase_auth_admin LOGIN;";
    const newTarget = async () => {
      pg(target, targetBootstrap, "fixture_target");
      await ready(target);
      sql(target, targetBootstrap, "fixture_target", prepare + "ALTER DATABASE fixture_target OWNER TO postgres;\n" + authLogin
        + "\nCREATE ROLE service_role NOLOGIN; RESET SESSION AUTHORIZATION; ALTER ROLE service_role BYPASSRLS;", "target setup");
    };
    await newTarget();
    if (authImage) docker(["run", "--pull=never", "--rm", ...labels, "--network", network, ...AUTH_ARGS, authImage, "auth", "migrate"], {
      environment: authEnvironment(source, "fixture_source"), check: "restore/auth source migration",
    });

    const bin = join(dir, "bin");
    const captures = join(dir, "capture");
    mkdirSync(bin, { mode: 0o700 });
    mkdirSync(captures, { mode: 0o700 });
    writeFileSync(join(bin, "container"), tools, { mode: 0o600 });
    for (const command of ["psql", "pg_dump", "pg_dumpall", "pg_restore"]) {
      const path = join(bin, command);
      copyFileSync(join(fixtureDir, "clients.mjs"), path);
      chmodSync(path, 0o700);
    }
    writeFileSync(join(bin, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
    const passfile = join(dir, "caller-passfile");
    writeFileSync(passfile, "", { mode: 0o600 });
    const environment = {
      PATH: bin + ":" + processEnvironment.PATH,
      ...endpoint("SOURCE", source, "supabase_admin", "fixture_source"),
      ...endpoint("TARGET", target, cloud ? targetBootstrap : "postgres", "fixture_target"),
      TARGET_PGPASSFILE: passfile,
    };
    delete environment.TARGET_PGPASSWORD;
    const args = ["--restore", "--source-profile", "hosted-supabase-v1", "--capture-dir", captures,
      "--role-map", join(fixtureDir, "role-map.json"), "--adopter-roles", fixtureRoles, "--provider-profile", targetProfile];
    const delta = ["--temporary-source-grants", join(fixtureDir, "delta.json")];
    const syntheticProfile = join(dir, "cloud-profile.json");
    if (cloud) {
      const document = JSON.parse(readFileSync(profilePath, "utf8"));
      document.providerGrantors.push(profileFixture.additionalProviderAclGrantor);
      writeFileSync(syntheticProfile, JSON.stringify(document), { mode: 0o600 });
    }
    const targetOptions = cloud ? { ...cloudStandIn(), profilePath: syntheticProfile } : {};
    const invoke = async (tail, expect, override = {}, cli = args) => {
      if (expect || cloud || Object.keys(override).length) {
        try {
          await main([...cli, ...tail], { fencedRestore: { environment, log: () => {}, ...targetOptions, ...override } });
        } catch (error) {
          if (expect && error instanceof Error && error.message.includes(expect)) return;
          throw error;
        }
        if (!expect) return;
        throw new Error("expected fenced restore refusal " + expect);
      }
      const sourceBefore = onSource(FINGERPRINT);
      const result = spawnSync(process.execPath, [runner, ...cli, ...tail], { env: environment, encoding: "utf8" });
      requireFixture(![result.stderr, result.stdout].some((line) => line?.includes(environment.SOURCE_PGPASSWORD)), "redacted scoped connection value");
      if (result.status !== 0) {
        const match = /restore\/(?:[a-z_]+\/)*[a-z_]+ \([a-z0-9 ,/_.-]+\)\./iu.exec(result.stderr ?? "");
        const category = /\b(?:TypeError|SyntaxError|ReferenceError|ERR_[A-Z_]+|Warning)\b/u.exec(result.stderr ?? "")?.[0];
        throw new Error("fenced fixture phase failed (exit " + (result.status ?? "unavailable") + ") " + (match?.[0] ?? category ?? "no fixed diagnostic"));
      }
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
    const unchangedPhase = async (tail, expect, override, cli) => {
      const previous = onSource(FINGERPRINT);
      await invoke(tail, expect, override, cli);
      requireFixture(onSource(FINGERPRINT) === previous, "unchanged source catalogue");
      assertTargetUntouched();
    };
    await invoke(["--preflight-only"]);
    if (extended && !cloud) {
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
      onSource("ALTER ROLE fixture_metadata SET fixture.secret TO 'catalogue discard sentinel';", "setting confidentiality overlay");
      await invoke(["--pre-fence-capture"], "restore/catalogue (setting");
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
      const sameConnection = { ...environment, ...endpoint("TARGET", source, "postgres", "fixture_same_cluster") };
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
      await unchangedPhase(delta, "restore/stream (statement", {
        checkpoint(name, { spool }) { if (name === "archive-rendered") appendFileSync(spool, "\\echo unsupported\n"); },
      });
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
              await targetOptions.checkpoint(name, context);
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
      await attempt(delta, "restore/envelope", { checkpoint: (name, { session }) => name === "scratch-readback" ? session.command("SELECT 1 / 0;", "envelope") : undefined });
      await discardTarget();
      await killAfterGrant({ environment, argv: [...applyArgs, ...delta], cloud, onTarget, syntheticProfile });
      assertTargetUntouched();
      requireFixture(!existsSync(join(activeCapture, "restored.json")), "withheld success after parent termination");
      await discardTarget();
    }
    await invoke(delta, undefined, {}, applyArgs);
    let activeAuth;
    if (authImage) {
      const auth = "openlup-restore-auth-" + token;
      docker(["run", "--pull=never", "-d", "--name", auth, ...labels, "--network", network, ...AUTH_ARGS, authImage], {
        environment: authEnvironment(target, "fixture_target"), check: "restore/auth launch",
      });
      cleanup.unshift(["rm", "-f", "-v", auth]);
      await authHealthy(tools, auth);
      activeAuth = auth;
      if (extended && !cloud) {
        const failed = auth + "-failed";
        docker(["run", "--pull=never", "-d", "--name", failed, ...labels, "--network", network, ...AUTH_ARGS, authImage], {
          environment: authEnvironment(target, "fixture_missing"), check: "restore/auth fault launch",
        });
        cleanup.unshift(["rm", "-f", "-v", failed]);
        let refused = false;
        try { await authHealthy(tools, failed, 5); } catch (error) { refused = error.message.startsWith("restore/auth (health)"); }
        requireFixture(refused, "Auth health refusal");
      }
    }
    await invoke(["--verify-only", ...delta], undefined, {}, applyArgs);
    if (extended && !cloud) {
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
      onTarget("INSERT INTO public.fixture_access VALUES (2,'post-Auth row drift');", "post-Auth data fault");
      await invoke(["--verify-only", ...delta], "restore/parity (relation data)", {}, applyArgs);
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
      onSource(UNDO_FENCE + `
        REVOKE fixture_metadata FROM postgres GRANTED BY supabase_admin;
        ALTER ROLE fixture_metadata RESET statement_timeout;`, "metadata edge refusal setup");
      const noMetadata = mkdtempSync(join(dir, "metadata-refusal-"));
      const metadataArgs = args.map((value) => value === captures ? noMetadata : value);
      await invoke(["--pre-fence-capture"], undefined, {}, metadataArgs);
      await unchangedPhase(["--preflight-only"], "role metadata authority", {}, metadataArgs);
      onSource(fixture("fence.sql"), "metadata edge fence delta");
      await invoke(["--capture-fence-baseline", ...delta], undefined, {}, metadataArgs);
      await unchangedPhase(delta, "role metadata authority", {}, metadataArgs);
      requireFixture(!existsSync(join(noMetadata, "restored.json")), "withheld success for missing metadata authority");
    }
    log("Fenced managed restore " + targetProfile + " fixture passed");
  } finally {
    for (const args of cleanup) spawnSync("docker", args, { stdio: "ignore" });
    rmSync(dir, { recursive: true, force: true });
  }
}
