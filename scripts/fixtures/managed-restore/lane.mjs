import { createHash, randomBytes } from "node:crypto";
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

// Measured on Cloud SQL for PostgreSQL 17: the administrator cannot name itself
// as grantor; a plain GRANT it issues is recorded with the bootstrap as grantor
// (G1C-28); it sets role settings, except log_statement, and comments on roles
// it created (G1C-29). The stand-in runs those provider operations as the
// bootstrap and refuses the explicit administrator grantor the way the provider does.
// The administrator also owns the pg_trgm members it creates (G1C-39).
const ADMIN_GRANTOR = /^GRANT [^;]+ TO [^;]+ GRANTED BY "?postgres"?;$/u;
const ROLE_SUBJECT = /^(?:CREATE|ALTER|COMMENT ON) ROLE ("(?:[^"]|"")+"|[a-z_][a-z0-9_$]*) /u;

export function cloudStandIn() {
  const readbacks = new WeakMap();
  const created = new WeakMap();
  return {
    async beforeTargetAdmission(session) {
      await session.command("SET SESSION AUTHORIZATION postgres;", "target");
      const command = session.command.bind(session);
      session.command = async (input, check, ...args) => {
        if (typeof input === "string" && ADMIN_GRANTOR.test(input)) {
          return command("DO $$BEGIN RAISE EXCEPTION 'permission denied to grant privileges as role'; END$$;", check, ...args);
        }
        // The provider leaves the trigram members with the administrator that created them (G1C-39).
        if (typeof input === "string" && input.startsWith("CREATE EXTENSION pg_trgm ")) {
          const result = await command(input, check, ...args);
          await command("RESET SESSION AUTHORIZATION;\n" + fixture("cloudsql-trgm-owner.sql") + "\nSET SESSION AUTHORIZATION postgres;", check);
          return result;
        }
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
      const pattern = { create: /^CREATE ROLE /u, grant: /^GRANT [^;]+ TO /u, revoke: /^REVOKE [^;]+ FROM /u,
        metadata: /^(?:ALTER ROLE [^;]+ SET |COMMENT ON ROLE [^;]+ IS )/u }[operation];
      requireFixture(pattern?.test(rendered) && !rendered.includes("GRANTED BY") && /^[^;]+;$/u.test(rendered), "exact OID-10 operation");
      const roles = created.get(session) ?? new Set();
      created.set(session, roles);
      const [, subject] = ROLE_SUBJECT.exec(rendered) ?? [];
      if (operation === "create") roles.add(subject);
      if (operation === "metadata") {
        requireFixture(roles.has(subject) && !/ SET "?log_statement"? /u.test(rendered), "metadata only on a role the administrator created");
      }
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
          'settings',(SELECT pg_catalog.to_json(setconfig) FROM pg_catalog.pg_db_role_setting
            WHERE setdatabase=0 AND setrole='fixture_metadata'::regrole)
        )::text;`);
        // Without a replayed ADMIN edge the administrator writes the metadata of a role it created (G1C-29).
        const byCreation = plan.creationMetadata.has("fixture_metadata");
        requireFixture(row.actor === plan.admin && row.session === plan.admin && row.scratchAdmin === false
          && (row.metadataAdmin ?? false) === !byCreation && row.login === false, "restricted role metadata context");
        const settings = plan.expected.settings.filter(({ role, database }) => role === "fixture_metadata" && !database)
          .map(({ name: setting, value }) => setting + "=" + value).sort();
        if (name === "after-role-metadata") {
          requireFixture(row.comment === "Neutral fixture metadata" && JSON.stringify([...row.settings].sort()) === JSON.stringify(settings)
            && settings.length > 0, "role metadata replay");
        }
      }
      if (name === "archive-applied") {
        requireFixture(readbacks.get(session) === 4, "archive ACL readbacks");
      }
      if (name === "schema-create-readback") {
        // The administrator grants a role it created with a plain GRANT the provider records under the bootstrap (G1C-28).
        requireFixture(await session.value(`SELECT pg_catalog.to_json(EXISTS (
          SELECT FROM pg_catalog.pg_auth_members WHERE roleid='after_owner'::regrole AND member='fixture_loader'::regrole AND grantor=10
        ))::text;`), "administrator grant of a created role recorded under the bootstrap");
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

const extensionHandler = (body = "NULL") => `CREATE OR REPLACE FUNCTION a3.probe()
  RETURNS event_trigger LANGUAGE plpgsql SET search_path TO pg_catalog AS $$ BEGIN ${body}; END $$;`;
const extensionTrigger = ({ event = "ddl_command_end", tag = "CREATE TABLE", handler = "probe", name = "a3_probe" } = {}) =>
  `CREATE EVENT TRIGGER ${name} ON ${event} WHEN TAG IN ('${tag}') EXECUTE FUNCTION a3.${handler}();`;
const extensionSchemas = "CREATE SCHEMA a3 AUTHORIZATION postgres;";
const installCrypto = "SET ROLE postgres; CREATE EXTENSION pgcrypto WITH SCHEMA a3; RESET ROLE;";
// The pinned image has no label provider, so the bootstrap superuser seeds the catalogue row.
const seedSecurityLabel = (object, catalogue, column = 0) => `INSERT INTO pg_catalog.pg_seclabel
  VALUES (${object}, 'pg_catalog.${catalogue}'::regclass, ${column}, 'fixture', 'synthetic label');`;
const clearSecurityLabel = "DELETE FROM pg_catalog.pg_seclabel WHERE provider='fixture';";
const recreateTrigger = (overrides) => "ALTER EXTENSION restore_ddl_probe DROP EVENT TRIGGER a3_probe; DROP EVENT TRIGGER a3_probe;"
  + extensionTrigger(overrides) + "ALTER EXTENSION restore_ddl_probe ADD EVENT TRIGGER a3_probe;";
const extensionScripts = {
  restore_ddl_probe: {
    versions: ["2.0", "2.1"],
    sql: extensionHandler() + extensionHandler().replace("a3.probe()", "a3.other()") + extensionTrigger(),
  },
  restore_view_probe: { versions: ["1.0"], sql: "CREATE VIEW a3.projected AS SELECT 1::integer AS value;" },
  restore_table_probe: { versions: ["1.0"], sql: "CREATE TABLE a3.stored (value integer);" },
};

function fixtureDeclaration(read, name) {
  const [root] = JSON.parse(read(`SET search_path=pg_catalog;
    SELECT jsonb_agg(jsonb_build_object('extname',extname,'schema',nspname,'extversion',extversion,'targetOwner',rolname))
    FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace JOIN pg_roles r ON r.oid=e.extowner
    WHERE extname='${name}';`));
  root.members = JSON.parse(read(`SET search_path=pg_catalog;
    SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('type',i.type,'identity',i.identity,'schema',i.schema,
      'targetOwner',pg_get_userbyid(coalesce(p.proowner,c.relowner,t.evtowner,y.typowner)),
      'definition',CASE WHEN p.oid IS NOT NULL THEN pg_get_functiondef(p.oid)
        WHEN c.relkind='v' THEN jsonb_build_array(pg_get_viewdef(c.oid,false),
          (SELECT jsonb_agg(jsonb_build_array(attname,atttypid::regtype::text,atttypmod,NULL) ORDER BY attnum)
           FROM pg_attribute WHERE attrelid=c.oid AND attnum>0),'[]'::jsonb)::text END,
      'name',t.evtname,'event',t.evtevent,'enabled',t.evtenabled,'tags',t.evttags,'handler',h.identity))
      ORDER BY i.type,i.identity), '[]')
    FROM pg_depend d JOIN pg_extension e ON e.oid=d.refobjid AND e.extname='${name}'
    CROSS JOIN LATERAL pg_identify_object(d.classid,d.objid,d.objsubid) i
    LEFT JOIN pg_proc p ON d.classid='pg_proc'::regclass AND p.oid=d.objid
    LEFT JOIN pg_class c ON d.classid='pg_class'::regclass AND c.oid=d.objid
    LEFT JOIN pg_type y ON d.classid='pg_type'::regclass AND y.oid=d.objid
    LEFT JOIN pg_event_trigger t ON d.classid='pg_event_trigger'::regclass AND t.oid=d.objid
    LEFT JOIN LATERAL pg_identify_object('pg_proc'::regclass,t.evtfoid,0) h ON t.oid IS NOT NULL
    WHERE d.deptype='e' AND d.refclassid='pg_extension'::regclass AND d.refobjsubid=0;`)).map(({ definition, ...row }) => ({
    ...row, schema: row.schema ?? null,
    ...(definition ? { definitionSha256: createHash("sha256").update(row.type === "view" ? JSON.stringify(JSON.parse(definition)) : definition).digest("hex") } : {}),
  }));
  if (name === "restore_view_probe") {
    const view = root.members.find(({ type }) => type === "view");
    root.companions = JSON.parse(read(`SET search_path=pg_catalog;
      WITH view AS (SELECT * FROM pg_class WHERE oid='a3.projected'::regclass), children AS (
        SELECT 'pg_rewrite'::regclass AS classid,w.oid,NULL::text AS owner FROM pg_rewrite w JOIN view ON ev_class=view.oid
        UNION ALL SELECT 'pg_type'::regclass,t.oid,pg_get_userbyid(t.typowner) FROM pg_type t
          JOIN view ON t.oid=view.reltype OR t.typelem=view.reltype
      ) SELECT jsonb_agg(jsonb_build_object('type',i.type,'identity',i.identity,'schema',i.schema,'targetOwner',c.owner))
      FROM children c CROSS JOIN LATERAL pg_identify_object(c.classid,c.oid,0) i;`)).map(({ targetOwner, ...row }) => ({
      ...row, ...(targetOwner ? { targetOwner } : {}), dependsOn: { type: "view", identity: view.identity }, dependencyType: "i",
      ...(root.members.some(({ type, identity }) => row.type === type && row.identity === identity) ? { extensionMember: true } : {}),
    }));
    root.members = root.members.filter((member) => !root.companions.some(({ type, identity }) => type === member.type && identity === member.identity));
  }
  return { version: 1, targetProvidedExtensions: [root], namespaces: [{ schema: "a3", targetOwner: "postgres" }] };
}

const extensionFootprint = `SELECT pg_catalog.md5(jsonb_build_array(
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY oid) FROM pg_extension e),
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY classid,objid,objsubid,refobjid,deptype) FROM pg_depend d WHERE objid>=16384),
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY oid) FROM pg_proc p WHERE oid>=16384),
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY oid) FROM pg_event_trigger t),
    (SELECT jsonb_agg(to_jsonb(d) ORDER BY classoid,objoid,objsubid) FROM pg_description d WHERE objoid>=16384),
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY classoid,objoid,objsubid,provider) FROM pg_seclabel s)
  )::text);`;

async function targetProvidedFixtures({ dir, args, captures, invoke, onSource, onTarget, resetTarget, dropTarget, launchHealthy,
  setTrgmAvailable, log, cleanOutput, syntheticProfile }) {
  const file = join(dir, "extensions.json");
  const emptyDelta = join(dir, "no-fence-edits.json");
  writeFileSync(emptyDelta, '{"version":1,"memberships":[],"databaseAcl":[]}', { mode: 0o600 });
  const delta = ["--temporary-source-grants", emptyDelta];
  const profile = { profilePath: syntheticProfile };
  const fresh = (declared = true) => {
    const capture = mkdtempSync(join(dir, "extension-capture-"));
    return { capture, argv: [...args.map((value) => value === captures ? capture : value),
      ...(declared ? ["--target-extension-declarations", file] : [])] };
  };
  const run = (cli, tail, refusal, overrides) => invoke(tail, refusal, { ...profile, ...overrides }, cli.argv);
  const fingerprint = () => onTarget(FINGERPRINT) + onTarget(extensionFootprint);
  const document = (value) => writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  const bind = async (value) => {
    document(value);
    const cli = fresh();
    await run(cli, ["--pre-fence-capture"]);
    await run(cli, ["--capture-fence-baseline", ...delta]);
    return cli;
  };
  const refuse = async (cli, reason, phases = [["--preflight-only", ...delta], delta]) => {
    const before = fingerprint();
    const beforeSource = onSource(FINGERPRINT) + onSource(extensionFootprint);
    const receipt = join(cli.capture, "restored.json");
    const readReceipt = () => existsSync(receipt) ? readFileSync(receipt, "utf8") : null;
    const previousReceipt = readReceipt();
    let write = false;
    for (const tail of phases) {
      await run(cli, tail, reason, {
        spawn(command, commandArgs, options) {
          write ||= options.env.PGOPTIONS?.includes("default_transaction_read_only=off") ?? false;
          return spawn(command, commandArgs, options);
        },
        async beforeTargetAdmission(session) {
          const command = session.command.bind(session);
          session.command = (input, check, ...rest) => {
            write ||= typeof input === "string" && input.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE;");
            return command(input, check, ...rest);
          };
        },
      });
    }
    requireFixture(!write && before === fingerprint() && beforeSource === onSource(FINGERPRINT) + onSource(extensionFootprint)
      && readReceipt() === previousReceipt, "unchanged catalogues, roles and receipt after " + reason);
  };
  const installProbe = (sql, version) => sql(extensionSchemas
    + `CREATE EXTENSION restore_ddl_probe WITH SCHEMA a3 VERSION '${version}';
      ALTER FUNCTION a3.probe() OWNER TO postgres; ALTER FUNCTION a3.other() OWNER TO postgres;`, "install DDL probe");
  const removeProbe = (sql) => sql("DROP EXTENSION restore_ddl_probe; DROP SCHEMA a3;");
  const stock = fresh(false);
  onTarget(extensionSchemas + installCrypto);
  await run(stock, ["--preflight-only"], "restore/target (empty database)");
  onSource(extensionSchemas + installCrypto + `SET ROLE postgres;
    COMMENT ON EXTENSION pgcrypto IS 'Synthetic extension comment';
    COMMENT ON SCHEMA a3 IS 'Synthetic namespace comment';
    GRANT USAGE ON SCHEMA a3 TO fixture_reader;
    CREATE TABLE public.digest_seed (value text);
    INSERT INTO public.digest_seed VALUES ('abc');
    CREATE VIEW public.digest_view AS SELECT encode(a3.digest(value,'sha256'),'hex') AS digest FROM public.digest_seed;
    RESET ROLE;`);
  await run(stock, ["--preflight-only"], "restore/profile (extension");
  const crypto = fixtureDeclaration(onSource, "pgcrypto");
  const cryptoCli = await bind(crypto);
  await run(cryptoCli, ["--preflight-only", ...delta]);
  const cryptoAddresses = JSON.stringify(JSON.parse(readFileSync(join(cryptoCli.capture, "f0.json"), "utf8")).plan.extensions);
  for (const [seed, undo, reason] of [
    ["DROP EXTENSION pgcrypto;", installCrypto, "target extension 1 root"],
    ["DROP EXTENSION pgcrypto; CREATE EXTENSION pgcrypto WITH SCHEMA a3;", "DROP EXTENSION pgcrypto;" + installCrypto, "target extension 1 owner"],
    ["ALTER EXTENSION pgcrypto SET SCHEMA public;", "ALTER EXTENSION pgcrypto SET SCHEMA a3;", "target extension 1 schema"],
    ["ALTER EXTENSION pgcrypto DROP FUNCTION a3.digest(text,text);", "ALTER EXTENSION pgcrypto ADD FUNCTION a3.digest(text,text);", "member "],
    ["CREATE FUNCTION a3.extra() RETURNS int LANGUAGE sql RETURN 1; ALTER EXTENSION pgcrypto ADD FUNCTION a3.extra();",
      "ALTER EXTENSION pgcrypto DROP FUNCTION a3.extra(); DROP FUNCTION a3.extra();", "extra member or companion"],
    ["ALTER EXTENSION pgcrypto DROP FUNCTION a3.digest(text,text); ALTER FUNCTION a3.digest(text,text) SET SCHEMA public; ALTER EXTENSION pgcrypto ADD FUNCTION public.digest(text,text);",
      "ALTER EXTENSION pgcrypto DROP FUNCTION public.digest(text,text); ALTER FUNCTION public.digest(text,text) SET SCHEMA a3; ALTER EXTENSION pgcrypto ADD FUNCTION a3.digest(text,text);", "member "],
  ]) {
    onTarget(seed);
    await refuse(cryptoCli, reason);
    onTarget(undo);
  }
  const inventory = (name) => onTarget(`SELECT jsonb_build_array(e.oid,e.extversion,e.extowner,
    (SELECT jsonb_agg(jsonb_build_array(classid,objid,objsubid) ORDER BY classid,objid,objsubid)
      FROM pg_depend d WHERE d.refclassid='pg_extension'::regclass AND d.refobjid=e.oid AND d.refobjsubid=0 AND deptype='e'))
    FROM pg_extension e WHERE extname='${name}';`);
  await run(cryptoCli, ["--preflight-only", ...delta]);
  const cryptoBefore = inventory("pgcrypto");
  requireFixture(cryptoAddresses.includes("pgcrypto"), "pgcrypto selected at F0");
  await run(cryptoCli, delta);
  requireFixture(inventory("pgcrypto") === cryptoBefore && onTarget(`SELECT digest FROM public.digest_view;
    SELECT obj_description(oid,'pg_extension') FROM pg_extension WHERE extname='pgcrypto';
    SELECT obj_description('a3'::regnamespace,'pg_namespace');
    SELECT has_schema_privilege('fixture_reader','a3','USAGE');`) === [
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "Synthetic extension comment", "Synthetic namespace comment", "t",
  ].join("\n"), "pgcrypto runtime, retained addresses and metadata");
  log("target-provided:pgcrypto passed");
  onSource("DROP VIEW public.digest_view; DROP TABLE public.digest_seed; DROP EXTENSION pgcrypto; DROP SCHEMA a3;");
  await resetTarget();

  // A bootstrap-owned root keeps its control-file comment and a member ACL change in the
  // archive. Both already match on the target, so they are skipped rather than replayed.
  const installHostCrypto = extensionSchemas + "CREATE EXTENSION pgcrypto WITH SCHEMA a3; REVOKE ALL ON FUNCTION a3.digest(text,text) FROM PUBLIC;";
  onSource(installHostCrypto);
  onTarget(installHostCrypto);
  const hostCrypto = await bind(fixtureDeclaration(onSource, "pgcrypto"));
  await run(hostCrypto, ["--preflight-only", ...delta]);
  onTarget("COMMENT ON EXTENSION pgcrypto IS 'Altered target comment';");
  await refuse(hostCrypto, "target extension 1 comment");
  onTarget("COMMENT ON EXTENSION pgcrypto IS 'cryptographic functions';");
  await run(hostCrypto, delta);
  requireFixture(onTarget(`SELECT pg_get_userbyid(extowner) || ':' || obj_description(oid,'pg_extension') FROM pg_extension WHERE extname='pgcrypto';
    SELECT has_function_privilege('public','a3.digest(text,text)','EXECUTE');`) === "ci_bootstrap:cryptographic functions\nf",
  "bootstrap-owned pgcrypto comment and member ACL");
  log("target-provided:bootstrap-owned-comment passed");
  onSource("DROP EXTENSION pgcrypto; DROP SCHEMA a3;");
  await resetTarget();

  installProbe(onSource, "2.1");
  installProbe(onTarget, "2.1");
  const probe = fixtureDeclaration(onSource, "restore_ddl_probe");
  // The archive omits member comments, so a source-only comment refuses before writes.
  onSource("COMMENT ON FUNCTION a3.probe() IS 'Synthetic member comment';");
  await refuse(await bind(probe), "target extension 1 member 3 comment");
  onSource("COMMENT ON FUNCTION a3.probe() IS NULL;");
  // A pg_database_owner grant reaches different principals under different database owners.
  for (const sql of [onSource, onTarget]) {
    sql("SET ROLE postgres; REVOKE EXECUTE ON FUNCTION a3.probe() FROM PUBLIC; GRANT EXECUTE ON FUNCTION a3.probe() TO pg_database_owner;");
  }
  onSource("ALTER DATABASE fixture_source OWNER TO fixture_reader;");
  await refuse(await bind(probe), "target declaration database owner");
  onSource("ALTER DATABASE fixture_source OWNER TO postgres;");
  for (const sql of [onSource, onTarget]) {
    removeProbe(sql);
    installProbe(sql, "2.1");
  }
  const exact = await bind(probe);
  await run(exact, ["--preflight-only", ...delta]);
  onTarget(seedSecurityLabel("'a3.probe()'::regprocedure", "pg_proc"));
  await refuse(exact, "target extension 1 member 3 security labels");
  onTarget(clearSecurityLabel);
  requireFixture(onTarget(`SET ROLE postgres; SELECT NOT (rolsuper OR rolreplication OR rolbypassrls)
    AND NOT pg_has_role(current_user,'ci_bootstrap','SET') FROM pg_roles WHERE rolname=current_user;`) === "t", "restricted DDL probe writer");
  for (const [seed, undo, reason] of [
    [extensionHandler("PERFORM 1"), extensionHandler(), "definition"],
    ["ALTER FUNCTION a3.probe() OWNER TO ci_bootstrap;", "ALTER FUNCTION a3.probe() OWNER TO postgres;", "owner"],
    ["SET ROLE postgres; REVOKE EXECUTE ON FUNCTION a3.probe() FROM PUBLIC;", "SET ROLE postgres; GRANT EXECUTE ON FUNCTION a3.probe() TO PUBLIC;", "privileges"],
  ]) {
    onTarget(seed);
    await refuse(exact, reason);
    onTarget(undo);
    // Reset the explicit ACL to the fixture's original catalogue state.
    if (reason === "privileges") {
      removeProbe(onTarget);
      installProbe(onTarget, "2.1");
    }
  }
  log("target-provided:inventory-mismatch passed");
  for (const [seed, undo, reason] of [
    ["CREATE FUNCTION a3.stray() RETURNS int LANGUAGE sql RETURN 1;", "DROP FUNCTION a3.stray();", "a3.stray()"],
    [extensionTrigger({ name: "stray_trigger" }), "DROP EVENT TRIGGER stray_trigger;", "stray_trigger"],
  ]) {
    onTarget(seed);
    await refuse(exact, "empty database " + (reason.endsWith(")") ? "pg_proc " : "pg_event_trigger ") + reason);
    onTarget(undo);
  }
  log("target-provided:stray-object passed");
  for (const [seed, undo, reason] of [
    ["ALTER EVENT TRIGGER a3_probe RENAME TO a3_renamed;", "ALTER EVENT TRIGGER a3_renamed RENAME TO a3_probe;", "identity"],
    ["ALTER EXTENSION restore_ddl_probe DROP EVENT TRIGGER a3_probe;", "ALTER EXTENSION restore_ddl_probe ADD EVENT TRIGGER a3_probe;", "identity"],
    [recreateTrigger({ event: "ddl_command_start" }), recreateTrigger(), " event"],
    ["ALTER EVENT TRIGGER a3_probe DISABLE;", "ALTER EVENT TRIGGER a3_probe ENABLE;", " enabled"],
    [recreateTrigger({ tag: "ALTER TABLE" }), recreateTrigger(), " tags"],
    [recreateTrigger({ handler: "other" }), recreateTrigger(), " handler"],
  ]) {
    onTarget(seed);
    await refuse(exact, reason);
    onTarget(undo);
  }
  const alternate = "CREATE ROLE a3_trigger_alt NOLOGIN SUPERUSER;";
  onSource(alternate);
  onTarget(alternate);
  requireFixture(onTarget(`SET ROLE postgres; SELECT NOT pg_has_role(current_user,'a3_trigger_alt','SET')
    AND NOT pg_has_role(current_user,'a3_trigger_alt','USAGE');`) === "t", "writer cannot assume alternate trigger owner");
  const alternateProfile = join(dir, "alternate-extension-profile.json");
  const pinned = JSON.parse(readFileSync(syntheticProfile, "utf8"));
  pinned.extensionHostRoles = ["a3_trigger_alt"];
  pinned.roles.push({ name: "a3_trigger_alt", action: "exclude" });
  writeFileSync(alternateProfile, JSON.stringify(pinned), { mode: 0o600 });
  const ordinaryProfile = profile.profilePath;
  profile.profilePath = alternateProfile;
  const altCli = await bind(probe);
  onTarget("ALTER EVENT TRIGGER a3_probe OWNER TO a3_trigger_alt;");
  await refuse(altCli, "owner");
  onTarget("ALTER EVENT TRIGGER a3_probe OWNER TO ci_bootstrap; DROP ROLE a3_trigger_alt;");
  onSource("DROP ROLE a3_trigger_alt;");
  profile.profilePath = ordinaryProfile;
  onTarget(extensionHandler("PERFORM 2"));
  onSource(extensionHandler("PERFORM 2"));
  await refuse(exact, "source extension 1 member");
  await run(fresh(), ["--pre-fence-capture"], "definition");
  onTarget(extensionHandler());
  onSource(extensionHandler());
  // Drift planted right after the restore lock is granted refuses before the writable transaction.
  for (const [sql, seed, undo, reason] of [
    [onTarget, "ALTER EVENT TRIGGER a3_probe DISABLE;", "ALTER EVENT TRIGGER a3_probe ENABLE;", "target extension 1 member 1 enabled"],
    [onSource, extensionHandler("PERFORM 4"), extensionHandler(), "source extension 1 member 3 definition"],
  ]) {
    let drifted;
    await run(exact, delta, reason, {
      async beforeTargetAdmission(session) {
        const command = session.command.bind(session);
        session.command = async (input, check, ...rest) => {
          requireFixture(typeof input !== "string" || !input.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ READ WRITE;"),
            "serialized declaration refusal precedes the writable transaction");
          const result = await command(input, check, ...rest);
          if (typeof input === "string" && input.startsWith("SELECT pg_catalog.pg_advisory_lock(")) {
            sql(seed);
            drifted = fingerprint();
          }
          return result;
        };
      },
    });
    requireFixture(drifted === fingerprint() && !existsSync(join(exact.capture, "restored.json")),
      "serialized refusal leaves the target as observed");
    sql(undo);
  }
  const before = fingerprint();
  let liveCreate = false;
  let applied = false;
  let commits = 0;
  const diagnostic = [];
  await run(exact, delta, "target extension 1 member", {
    log: (line) => diagnostic.push(line),
    async beforeTargetAdmission(session) {
      const command = session.command.bind(session);
      session.command = (input, check, ...rest) => {
        if (input === "COMMIT;" && check === "commit") commits += 1;
        return command(input, check, ...rest);
      };
    },
    async checkpoint(name, { session, activeCreates }) {
      if (name === "schema-create-readback") {
        await assertTemporaryCreate(session, activeCreates);
        requireFixture(await session.value("SELECT pg_catalog.to_json(pg_has_role('postgres','fixture_loader','SET'))::text;"), "live SET membership");
        liveCreate = true;
      }
      if (name === "archive-applied") {
        applied = true;
        await session.command(extensionHandler("PERFORM 3"), "fixture");
      }
    },
  });
  requireFixture(applied && liveCreate && commits === 0 && fingerprint() === before
    && onTarget("SELECT to_regclass('public.loader_owned') IS NULL;") === "t"
    && diagnostic.some((line) => line.includes("Discard this restore attempt")) && !existsSync(join(exact.capture, "restored.json")),
  "extension drift rolls back on the writer and withholds COMMIT");
  dropTarget();
  await resetTarget();
  log("target-provided:event-trigger-drift passed");

  installProbe(onTarget, "2.0");
  await refuse(exact, "target extension 1 version");
  const pair = structuredClone(probe);
  pair.targetProvidedExtensions[0].versionPair = { targetExtversion: "2.0", ownerDecisionRef: "OD-fixture-1" };
  const directed = await bind(pair);
  await run(directed, ["--preflight-only", ...delta]);
  const pairAddresses = inventory("restore_ddl_probe");
  const receipts = [];
  await run(directed, delta, undefined, { log: (line) => receipts.push(line) });
  requireFixture(receipts.some((line) => line.includes('"sourceExtversion":"2.1","targetExtversion":"2.0","ownerDecisionRef":"OD-fixture-1"'))
    && inventory("restore_ddl_probe") === pairAddresses, "directed pair receipt and unchanged target addresses");
  for (const line of receipts) cleanOutput(line, "extension receipt confidentiality");
  const auth = await launchHealthy();
  await run(directed, ["--verify-only", ...delta]);
  await auth?.();
  log("target-provided:directed-pair passed");
  removeProbe(onSource);
  await resetTarget();

  for (const [name, change, reason] of [
    ["restore_view_probe", "CREATE OR REPLACE VIEW a3.projected AS SELECT 1 AS value, 2 AS appended;", "definition"],
    ["restore_table_probe", "ALTER TABLE a3.stored ADD COLUMN appended integer;", "unsupported member kind"],
  ]) {
    const install = extensionSchemas + "SET ROLE postgres; CREATE EXTENSION " + name + " WITH SCHEMA a3; RESET ROLE;";
    onSource(install);
    onTarget(install);
    const value = fixtureDeclaration(onSource, name);
    if (name === "restore_view_probe") {
      const view = await bind(value);
      await run(view, ["--preflight-only", ...delta]);
      for (const [seed, reason] of [
        ...[0, 1].map((column) => [seedSecurityLabel("'a3.projected'::regclass", "pg_class", column), "target extension 1 member 1 security labels"]),
        [seedSecurityLabel("'a3'::regnamespace", "pg_namespace"), "target namespace 1 security labels"],
      ]) {
        onTarget(seed);
        await refuse(view, reason);
        onTarget(clearSecurityLabel);
      }
      const reinstall = "DROP EXTENSION restore_view_probe; DROP SCHEMA a3;" + install;
      onTarget("CREATE TABLE a3.extra_table (); ALTER EXTENSION restore_view_probe ADD TABLE a3.extra_table;");
      await refuse(view, "extra member or companion");
      onTarget(reinstall);
      onTarget(change);
      await refuse(view, reason);
      onTarget(reinstall);
      await run(view, delta);
      requireFixture(onTarget("SELECT value FROM a3.projected;") === "1", "preinstalled view and generated companions survive streamed restore");
      const auth = await launchHealthy();
      for (const [seed, reason] of [
        [seedSecurityLabel("'a3.projected'::regclass", "pg_class", 1), "target extension 1 member 1 security labels"],
        [seedSecurityLabel("'a3'::regnamespace", "pg_namespace"), "target namespace 1 security labels"],
      ]) {
        onTarget(seed);
        await refuse(view, reason, [["--verify-only", ...delta]]);
        onTarget(clearSecurityLabel);
      }
      await run(view, ["--verify-only", ...delta]);
      await auth?.();
    } else {
      // F0 refuses the unsupported source inventory before it can be sealed.
      document(value);
      onTarget(change);
      const before = fingerprint();
      await run(fresh(), ["--preflight-only"], reason);
      await run(fresh(), ["--pre-fence-capture"], reason);
      requireFixture(fingerprint() === before, "unsupported relation admission leaves target untouched");
    }
    onSource("DROP EXTENSION " + name + "; DROP SCHEMA a3;");
    await resetTarget();
  }
  log("target-provided:relation-structure passed");
  onSource(`DROP FUNCTION extensions.pgrst_ddl_watch(); ALTER SCHEMA extensions OWNER TO postgres;
    ALTER EXTENSION pg_trgm SET SCHEMA extensions;`);
  const relocated = fresh(false);
  await run(relocated, ["--pre-fence-capture"]);
  await run(relocated, ["--capture-fence-baseline", ...delta]);
  setTrgmAvailable(false);
  await refuse(relocated, "restore/target (extension version)");
  setTrgmAvailable(true);
  await run(relocated, ["--preflight-only", ...delta]);
  await run(relocated, delta);
  requireFixture(onTarget(`SELECT extversion || '@' || nspname FROM pg_extension e JOIN pg_namespace n ON n.oid=e.extnamespace
    WHERE extname='pg_trgm';`) === "1.6@extensions", "stock pg_trgm version in extensions");
  log("target-provided:reserved-pg-trgm passed");
}

// Provider-side classification witnesses at preflight (G1C-12 .. G1C-21, G1C-30).
async function providerSideWitnesses({ dir, args, roleMapPath, profilePath, fault, onSource, onTarget, unchangedPhase, invoke, stageSource }) {
  const writeJson = (name, value) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
    return path;
  };
  const withMap = (path) => args.map((value) => value === roleMapPath ? path : value);
  const hosted = () => JSON.parse(readFileSync(profilePath, "utf8"));
  const overlay = async (name, steps) => {
    const { changes, undo } = fault(name);
    try {
      for (const [index, refusal, options = {}, cli] of steps) {
        if (index !== null) onSource(changes[index], name + " overlay " + index);
        await unchangedPhase(["--preflight-only"], refusal, options, cli);
      }
    } finally {
      onSource(undo, name + " undo");
    }
    await unchangedPhase(["--preflight-only"]);
  };

  // G1C-12: an excluded root in its pinned root namespace passes only while every member lies in the excluded schemas.
  onSource("CREATE EXTENSION hstore WITH SCHEMA extensions;", "excluded root namespace");
  const rooted = hosted();
  rooted.excludedExtensions.push({ name: "hstore", rootSchema: "extensions", schemas: ["hstore_members"] });
  await unchangedPhase(["--preflight-only"], "restore/profile (excluded extension member ", { profilePath: writeJson("rooted-profile.json", rooted) });
  onSource("DROP EXTENSION hstore;", "excluded root namespace undo");

  // R1B-1: a schema the install script creates is a namespace-less member; it passes when it is an excluded schema.
  stageSource("restore_schema_member", "relocatable = false\nsuperuser = true\ndefault_version = '1'\n",
    "CREATE SCHEMA restore_members;\nCREATE FUNCTION restore_members.probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';\n");
  onSource("CREATE EXTENSION restore_schema_member WITH SCHEMA extensions;", "schema-creating excluded extension");
  const schemaMember = hosted();
  schemaMember.excludedExtensions.push({ name: "restore_schema_member", rootSchema: "extensions", schemas: ["restore_members"] });
  await unchangedPhase(["--preflight-only"], undefined, { profilePath: writeJson("schema-member-profile.json", schemaMember) });
  schemaMember.excludedExtensions.at(-1).schemas = ["restore_other"];
  await unchangedPhase(["--preflight-only"], "restore/profile (excluded extension member 1 restore_schema_member: function restore_members.probe()",
    { profilePath: writeJson("schema-member-wrong-profile.json", schemaMember) });
  onSource("DROP EXTENSION restore_schema_member;", "schema-creating excluded extension undo");

  // G1C-16: an adopter-declared exclusion of an unlisted role; never for a listed adopter role; never across a retained path.
  const excluded = JSON.parse(readFileSync(roleMapPath, "utf8"));
  excluded.roles.push({ source: "unknown_role", action: "exclude" });
  const excludeMap = withMap(writeJson("exclude-map.json", excluded));
  const unlisted = fault("unlisted-role");
  onSource(unlisted.changes[0], "unlisted role overlay");
  try {
    await unchangedPhase(["--preflight-only"], undefined, {}, excludeMap);
    await unchangedPhase(["--preflight-only"], "restore/profile (role exclusion ", {}, excludeMap.map((value, index) =>
      excludeMap[index - 1] === "--adopter-roles" ? value + ",unknown_role" : value));
    onSource("GRANT SELECT ON public.fixture_access TO unknown_role;", "excluded role on a selected object");
    await unchangedPhase(["--preflight-only"], "restore/profile (ACL grantee table public.fixture_access grantee unknown_role)", {}, excludeMap);
    onSource("REVOKE SELECT ON public.fixture_access FROM unknown_role;", "excluded role on a selected object undo");
    const path = fault("adopter-path");
    onSource(path.changes[0], "adopter path overlay");
    await unchangedPhase(["--preflight-only"], "restore/profile (dropped membership path ", {}, excludeMap);
    onSource(path.undo, "adopter path undo");
  } finally {
    onSource(unlisted.undo, "unlisted role undo");
  }

  // G1C-17: grants to an unreachable profile-excluded role are dropped; a retained member reaching it refuses.
  const reach = hosted();
  reach.providerMemberships.push({ role: "dashboard_user", member: "fixture_reader", grantor: "supabase_admin", admin: false, inherit: false, set: false });
  await overlay("provider-grantee", [[0, undefined],
    [1, "restore/profile (ACL grantee schema private grantee dashboard_user)", { profilePath: writeJson("reach-profile.json", reach) }]]);
  // G1C-18: a bootstrap-owned default ACL row is not restored.
  await overlay("bootstrap-default-acl", [[0, undefined]]);
  // G1C-19: a bootstrap-owned Auth schema translates to the provider owner unless another role owns an object in it.
  // G1C-26 (characterization): its objects then share the schema owner, so the plan schedules no temporary CREATE there.
  let planned = false;
  await overlay("auth-schema-owner", [[0, undefined, { checkpoint(name, { plan }) {
    if (name !== "target-plan") return;
    requireFixture(!plan.temporary.some(({ schema }) => schema === "auth"), "no temporary CREATE in the translated schema");
    planned = true;
  } }], [1, "restore/profile (provider owner translation 1 auth"]]);
  requireFixture(planned, "translated schema plan observed");
  // G1C-30: listed provider attributes are not reproduced; any other difference refuses.
  await overlay("provider-attributes", [[0, undefined], [1, "restore/target (role attributes supabase_auth_admin (createDb))"]]);

  // G1C-20, G1C-21: a retained predefined edge is a target precondition with equal options; an excluded one needs an exact pin.
  const { changes, undo } = fault("predefined-edge");
  try {
    onSource(changes[0], "predefined edge overlay");
    await unchangedPhase(["--preflight-only"], "restore/target (predefined membership 1 service_role in pg_monitor)");
    onTarget("GRANT pg_monitor TO service_role WITH INHERIT FALSE, SET FALSE;", "target predefined edge with another option");
    await invoke(["--preflight-only"], "restore/target (predefined membership 1 service_role in pg_monitor)");
    onTarget("REVOKE pg_monitor FROM service_role; GRANT pg_monitor TO service_role WITH INHERIT TRUE, SET FALSE;", "target predefined edge");
    await invoke(["--preflight-only"]);
    onSource(changes[1], "excluded predefined edge overlay");
    await invoke(["--preflight-only"], "restore/profile (excluded membership dashboard_user in pg_monitor");
    const pin = { role: "pg_monitor", member: "dashboard_user", grantor: "supabase_admin", admin: false, inherit: true, set: false };
    const pinned = hosted();
    pinned.providerMemberships.push(pin);
    await invoke(["--preflight-only"], undefined, { profilePath: writeJson("pinned-profile.json", pinned) });
    const wrong = hosted();
    wrong.providerMemberships.push({ ...pin, set: true });
    await invoke(["--preflight-only"], "restore/profile (excluded membership dashboard_user in pg_monitor",
      { profilePath: writeJson("wrong-pin-profile.json", wrong) });
  } finally {
    onSource(undo, "predefined edge undo");
    onTarget("REVOKE pg_monitor FROM service_role;", "target predefined edge undo");
  }
  await unchangedPhase(["--preflight-only"]);
}

// BYPASSRLS translation witnesses at preflight (G1C-22, G1C-23, G1C-25). The target
// service role lacks BYPASSRLS, so the source role translates to exact bypass policies.
async function bypassWitnesses({ fault, onSource, onTarget, invoke }) {
  const { changes, undo } = fault("private-bypass");
  onTarget("ALTER ROLE service_role NOBYPASSRLS;", "target service role without BYPASSRLS");
  try {
    const steps = [
      // A policy in private passes; the provider-owned Auth table needs none of its own.
      undefined,
      "restore/target (BYPASSRLS behavior service_role on table private.leaf)",
      // The same table owned by an adopter role needs the adopter's own policy.
      "restore/target (BYPASSRLS behavior service_role on table auth.provider_rls)",
      // An inheriting member that is not itself translated refuses; a translated one passes.
      "restore/target (BYPASSRLS attributes service_role: inheriting member fixture_reader)",
      undefined,
    ];
    for (const [index, refusal] of steps.entries()) {
      onSource(changes[index], "private bypass overlay " + index);
      await invoke(["--preflight-only"], refusal);
    }
  } finally {
    onSource(undo, "private bypass undo");
    onTarget("ALTER ROLE service_role BYPASSRLS;", "target service role BYPASSRLS undo");
  }
}

// A full stock cycle on a target whose service_role lacks BYPASSRLS: the source role
// translates, so the restore creates the exact bypass policy on the provider-owned
// table through the temporary owner edge, and verify demands it (G1C-25). The same
// cycle applies and verifies a composite type, view options with a check option,
// a constraint trigger (G1C-27), a table with a name column (G1C-38) and routines
// with a pg_temp path, a role-column assignment and routine-level settings (G1C-31..33).
async function translationCycle({ dir, args, captures, delta, fault, onSource, onTarget, invoke, discardTarget, fingerprint }) {
  const withoutBypass = () => onTarget("ALTER ROLE service_role NOBYPASSRLS;", "target service role without BYPASSRLS");
  await discardTarget();
  withoutBypass();
  const forms = ["composite-type", "view-options", "constraint-trigger", "name-column-table", "routine-settings"].map((name) => fault(name).changes[0]).join("\n");
  onSource(UNDO_FENCE + "SET ROLE postgres; DROP TABLE public.fixture_large; RESET ROLE;\n"
    + fault("private-bypass").changes[0] + "\n" + forms, "translation cycle setup");
  const capture = mkdtempSync(join(dir, "translation-"));
  const cli = args.map((value) => value === captures ? capture : value);
  await invoke(["--pre-fence-capture"], undefined, {}, cli);
  onSource(fixture("fence.sql"), "translation cycle fence delta");
  await invoke(["--capture-fence-baseline", ...delta], undefined, {}, cli);
  // CREATE POLICY needs the owner's privileges: with the temporary owner edge
  // reduced to NOINHERIT the provider refuses "must be owner" (G1C-25, measured).
  const before = fingerprint();
  let narrowed = false;
  await invoke(delta, "restore/envelope (bypass policy, exit 3)", {
    async checkpoint(name, { session }) {
      if (name !== "before-bypass-policies") return;
      await session.command("RESET SESSION AUTHORIZATION;\nGRANT supabase_auth_admin TO postgres WITH INHERIT FALSE;\nSET SESSION AUTHORIZATION postgres;", "envelope");
      narrowed = true;
    },
  }, cli);
  requireFixture(narrowed && fingerprint() === before && !existsSync(join(capture, "restored.json")),
    "temporary owner edge narrowed before bypass policies, target untouched");
  await discardTarget();
  withoutBypass();
  await invoke(delta, undefined, {}, cli);
  requireFixture(onTarget(`SELECT count(*) FROM pg_catalog.pg_policy p WHERE p.polrelid='auth.provider_rls'::regclass
      AND p.polname='openlup_bypass_service_role' AND p.polpermissive AND p.polcmd='*' AND p.polroles=ARRAY['service_role'::regrole::oid]
      AND pg_catalog.pg_get_expr(p.polqual,p.polrelid)='true' AND pg_catalog.pg_get_expr(p.polwithcheck,p.polrelid)='true';
    SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid='auth.provider_rls'::regclass;
    SELECT count(*) FROM pg_catalog.pg_auth_members WHERE roleid='supabase_auth_admin'::regrole AND member='postgres'::regrole
      AND (inherit_option OR set_option);
    SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname='service_role';`) === "1\n1\n0\nf",
  "restore-created bypass policy without a persistent owner edge");
  requireFixture(onTarget(`SELECT pg_catalog.string_agg(a.attname || ':' || pg_catalog.format_type(a.atttypid,a.atttypmod) || ':'
      || a.attcollation::regcollation::text, ',' ORDER BY a.attnum) FROM pg_catalog.pg_attribute a WHERE a.attrelid='public.fixture_pair'::regclass;
    SELECT count(*) FROM pg_catalog.pg_attribute WHERE attrelid='public.fixture_empty'::regclass;
    SELECT pg_catalog.array_to_string(reloptions, ',') FROM pg_catalog.pg_class WHERE oid='public.fixture_invoker'::regclass;
    SELECT tgdeferrable::text || tginitdeferred::text FROM pg_catalog.pg_trigger WHERE tgname='fixture_deferred' AND tgconstraint<>0;`)
    === 'left_value:integer:-,label:text:"C",tags:text[]:"default",owner_name:name:"C",loose:name:"default"\n0\n'
      + "security_invoker=true,security_barrier=true,check_option=local\ntruetrue", "restored composite type, view options and constraint trigger");
  await invoke(["--verify-only", ...delta], undefined, {}, cli);
  // Verify demands the restore-created bypass policy (G1C-25).
  onTarget("DROP POLICY openlup_bypass_service_role ON auth.provider_rls;", "remove restore-created policy");
  await invoke(["--verify-only", ...delta], "restore/parity (objects)", {}, cli);
  onTarget("CREATE POLICY openlup_bypass_service_role ON auth.provider_rls AS PERMISSIVE FOR ALL TO service_role USING (true) WITH CHECK (true);",
    "restore the restore-created policy");
  await invoke(["--verify-only", ...delta], undefined, {}, cli);
}

export async function runFencedFixture({ postgresImage, authImage, targetProfile = "stock", labels = [], log = console.log, extended = true,
  targetProvided = false, tracker = createResourceTracker() }) {
  const dir = mkdtempSync(join(tmpdir(), "openlup-fenced-"));
  const token = randomBytes(6).toString("hex");
  const source = "openlup-restore-source-" + token;
  const target = "openlup-restore-target-" + token;
  const tools = "openlup-restore-tools-" + token;
  const network = "openlup-restore-network-" + token;
  const cloud = targetProfile === "cloudsql";
  const sourceBootstrap = targetProvided ? "ci_bootstrap" : "supabase_admin";
  const targetBootstrap = targetProvided ? sourceBootstrap : cloud ? "cloudsqladmin" : "fixture_bootstrap";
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
    pg(source, sourceBootstrap, "fixture_source", "source");
    docker(["run", "--pull=never", "-d", "--name", tools, "--network", network, ...labels,
      "--mount", "type=bind,source=" + dir + ",destination=" + dir, postgresImage, "sleep", "infinity"]);
    track("container", tools);
    await ready(source);
    const prepare = "CREATE ROLE postgres LOGIN CREATEROLE CREATEDB;\n";
    sql(source, sourceBootstrap, "fixture_source", prepare + "ALTER DATABASE fixture_source OWNER TO postgres;\n"
      + fixture("fenced.sql") + passwordSql("postgres", sourcePassword) + passwordSql("supabase_auth_admin", authPassword), "source setup");
    const authLogin = cloud ? "CREATE ROLE supabase_auth_admin LOGIN;" : "SET SESSION AUTHORIZATION postgres; CREATE ROLE supabase_auth_admin LOGIN;";
    const newTarget = async () => {
      pg(target, targetBootstrap, "fixture_target", "target");
      await ready(target);
      sql(target, targetBootstrap, "fixture_target", prepare + "ALTER DATABASE fixture_target OWNER TO postgres;\n"
        + passwordSql("postgres", targetPassword)
        // The measured Cloud SQL admin is a member of the provider's own role (G1C-35).
        + (cloud ? "CREATE ROLE cloudsqlsuperuser NOLOGIN; GRANT cloudsqlsuperuser TO postgres WITH INHERIT TRUE, SET TRUE;\n" : "") + authLogin
        + "\nCREATE ROLE service_role NOLOGIN; RESET SESSION AUTHORIZATION; ALTER ROLE service_role BYPASSRLS;", "target setup");
    };
    await newTarget();
    if (authImage) {
      const migrate = source + "-auth";
      track("container", migrate);
      launchAuth(["run", "--pull=never", "--rm", "--name", migrate, ...labels, "--network", network, ...AUTH_ARGS, authImage, "auth", "migrate"],
        "sourceAuth", "restore/auth source migration");
      // The Auth helpers keep their unpinned paths: the profile pins their exact bodies (G1C-10).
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
      ...endpoint("SOURCE", source, sourceBootstrap, "fixture_source"),
      ...endpoint("TARGET", target, cloud ? targetBootstrap : "postgres", "fixture_target"),
      SOURCE_PGPASSWORD: sourcePassword,
      TARGET_PGPASSFILE: passfile,
      PGPASSWORD: secrets.inherited,
      GOTRUE_JWT_SECRET: jwt,
    };
    for (const [host, user, database] of [[source, sourceBootstrap, "fixture_source"],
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
    if (cloud || targetProvided) {
      const document = JSON.parse(readFileSync(profilePath, "utf8"));
      if (cloud) document.providerGrantors.push(profileFixture.additionalProviderAclGrantor);
      if (targetProvided) {
        document.roles.find(({ name }) => name === document.bootstrapRole).name = sourceBootstrap;
        document.bootstrapRole = sourceBootstrap;
      }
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
    const onSource = (input, check) => sql(source, sourceBootstrap, "fixture_source", input, check);
    const onTarget = (input, check) => sql(target, targetBootstrap, "fixture_target", input, check);
    let untouched = onTarget(FINGERPRINT, "target catalogue fingerprint");
    const assertTargetUntouched = () => requireFixture(onTarget(FINGERPRINT) === untouched, "untouched target catalogue");
    const discardTarget = async () => {
      docker(["rm", "-f", "-v", target]);
      await newTarget();
      untouched = onTarget(FINGERPRINT, "fresh target catalogue fingerprint");
    };
    if (targetProvided) {
      const stage = (container) => {
        for (const [name, { versions, sql: body }] of Object.entries(extensionScripts)) {
          for (const [suffix, content] of [[".control", "relocatable = true\nsuperuser = " + (name === "restore_ddl_probe")
            + "\ndefault_version = '" + versions.at(-1) + "'\n"],
            ...versions.map((version) => ["--" + version + ".sql", body])]) {
            docker(["exec", "-i", "-u", "root", container, "sh", "-c",
              'cat > "$(pg_config --sharedir)/extension/$1"', "extension-fixture", name + suffix], { input: content });
          }
        }
      };
      stage(source);
      stage(target);
      await targetProvidedFixtures({ dir, args, captures, invoke, onSource, onTarget, log, cleanOutput, syntheticProfile,
        async resetTarget() {
          await discardTarget();
          stage(target);
        },
        dropTarget() {
          const maintenance = (statement) => sql(target, targetBootstrap, "postgres", statement, "discard failed target");
          maintenance("DROP DATABASE fixture_target;");
          requireFixture(maintenance("SELECT count(*) FROM pg_database WHERE datname='fixture_target';") === "0", "failed target discarded");
        },
        setTrgmAvailable(available) {
          docker(["exec", "-u", "root", target, "sh", "-c",
            'cd "$(pg_config --sharedir)/extension" && mv -- "$1" "$2"', "stock-trgm",
            available ? "pg_trgm.control.fixture" : "pg_trgm.control",
            available ? "pg_trgm.control" : "pg_trgm.control.fixture"]);
        },
        async launchHealthy() {
          if (!authImage) return;
          onTarget(passwordSql("supabase_auth_admin", authPassword), "prepare restored Auth login");
          const auth = "openlup-restore-auth-" + token;
          track("container", auth);
          launchAuth(["run", "--pull=never", "-d", "--name", auth, ...labels, "--network", network, ...AUTH_ARGS, authImage],
            "targetAuth", "restore/auth launch");
          await authHealthy(tools, auth);
          return () => docker(["rm", "-f", "-v", auth]);
        },
      });
      return;
    }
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
        // An excluded role's settings are never written, so a list-valued or unlisted GUC there passes (G1C-1, G1C-4).
        ["excluded-setting"], ["upsert-routine"],
        // Composite types, view options and constraint triggers match their catalogue rendering (G1C-27).
        ["composite-type"], ["view-options"], ["constraint-trigger"],
        // A pinned path may end with pg_temp (G1C-31); an UPDATE may assign a column named role (G1C-32);
        // a routine may set the closed list of settings (G1C-33).
        ["routine-settings"],
        // A name column and its checks match pg_dump's CREATE TABLE form (G1C-38).
        ["name-column-table"],
      ]) {
        const { changes: [change], undo } = fault(file);
        onSource(change, file + " overlay");
        await unchangedPhase(["--preflight-only"], refusal);
        onSource(undo, file + " undo");
        await unchangedPhase(["--preflight-only"]);
      }
      // A reviewed EXECUTE waiver in the role map admits exactly the pinned dynamic-SQL body (G1C-10).
      const dynamic = fault("dynamic-sql");
      onSource(dynamic.changes[0] + "\nALTER FUNCTION private.opaque() OWNER TO postgres;", "dynamic-sql waiver overlay");
      const reviewed = JSON.parse(fixture("role-map.json"));
      reviewed.routineExceptions = [{ key: ["routine", "private", "opaque", ""], waive: ["EXECUTE"], reviewRef: "fixture-review-1",
        definitionSha256: onSource("SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.pg_get_functiondef('private.opaque()'::regprocedure),'UTF8')),'hex');") }];
      const reviewedMap = join(dir, "reviewed-map.json");
      writeFileSync(reviewedMap, JSON.stringify(reviewed), { mode: 0o600 });
      const reviewedArgs = args.map((value) => value === roleMapPath ? reviewedMap : value);
      await unchangedPhase(["--preflight-only"], undefined, {}, reviewedArgs);
      onSource(dynamic.undo, "dynamic-sql waiver undo");
      await unchangedPhase(["--preflight-only"], "restore/dependency (unused routine exception 1 private.opaque())", {}, reviewedArgs);
      // A target-only role's settings are never restored and need no value grammar (G1C-1).
      onTarget("ALTER ROLE " + targetBootstrap + " SET pgrst.db_schemas TO 'public';", "target provider-role setting");
      await invoke(["--preflight-only"]);
      onTarget("ALTER ROLE " + targetBootstrap + " RESET pgrst.db_schemas;", "undo target provider-role setting");
      assertTargetUntouched();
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
      // The pinned handler is provider-side: selecting its schema neither restores nor scans it (G1C-15).
      onSource("ALTER SCHEMA extensions OWNER TO postgres;", "selectable handler schema");
      await unchangedPhase(["--preflight-only", "--schema", "extensions"], undefined, { profilePath: eventProfile });
      await unchangedPhase(["--preflight-only", "--schema", "extensions"], "restore/profile (event trigger");
      onSource("ALTER SCHEMA extensions OWNER TO supabase_admin;", "selectable handler schema undo");
      const eventCapture = mkdtempSync(join(dir, "event-capture-"));
      await invoke(["--pre-fence-capture"], undefined, { profilePath: eventProfile }, args.map((value) => value === captures ? eventCapture : value));
      onSource(`CREATE OR REPLACE FUNCTION extensions.pgrst_ddl_watch() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM 1; END $$;`);
      await unchangedPhase(["--pre-fence-capture"], "restore/profile (event trigger", { profilePath: eventProfile });
      requireFixture(!existsSync(join(captures, "f0.json")), "body-only event trigger drift refused at first capture");
      onSource("DROP EVENT TRIGGER pgrst_ddl_watch;");
      const stageSource = (name, control, body) => {
        for (const [file, content] of [[name + ".control", control], [name + "--1.sql", body]]) {
          docker(["exec", "-i", "-u", "root", source, "sh", "-c", 'cat > "$(pg_config --sharedir)/extension/$1"', "extension-fixture", file], { input: content });
        }
      };
      await providerSideWitnesses({ dir, args, roleMapPath, profilePath, fault, onSource, onTarget, unchangedPhase, invoke, stageSource });
      await bypassWitnesses({ fault, onSource, onTarget, invoke });
      assertTargetUntouched();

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
    const settingsMap = join(dir, "settings-map.json");
    if (extended && !cloud) {
      // The hosted profile drops the provider rows and translates the legacy owner path; the role map defers one setting (G1C-2, G1C-5).
      onSource(fixture("legacy-search-path.sql"), "provider and deferred settings");
      // Without the role-map entry the adopter row is restored and refused by the value grammar.
      await unchangedPhase(["--preflight-only"], "fixture_metadata: pgaudit.log)");
      const deferredMap = JSON.parse(fixture("role-map.json"));
      deferredMap.deferredSettings = [{ role: "fixture_metadata", database: false, name: "pgaudit.log", value: "all" }];
      writeFileSync(settingsMap, JSON.stringify(deferredMap), { mode: 0o600 });
      args[args.indexOf(roleMapPath)] = settingsMap;
      await unchangedPhase(["--preflight-only"]);
      const readers = fault("setting-reader");
      for (const change of readers.changes) {
        onSource(change, "dropped setting reader overlay");
        await unchangedPhase(["--preflight-only"], "restore/dependency (dropped setting reader");
        onSource(readers.undo, "dropped setting reader undo");
      }
      const logStatement = (value) => {
        onTarget((value ? "ALTER SYSTEM SET log_statement = '" + value + "';" : "ALTER SYSTEM RESET log_statement;") + "\nSELECT pg_catalog.pg_reload_conf();", "target log_statement");
        const expected = value ?? "none";
        for (let attempt = 0; onTarget("SHOW log_statement;") !== expected; attempt += 1) requireFixture(attempt < 50, "target log_statement reload");
      };
      logStatement("mod");
      await unchangedPhase(["--preflight-only"], "restore/target (provider setting log_statement server)");
      logStatement(null);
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
    if (extended && !cloud) {
      requireFixture(onTarget(`SELECT pg_catalog.array_to_string(setconfig, '|') FROM pg_catalog.pg_db_role_setting
        WHERE setdatabase=0 AND setrole='postgres'::regrole;`) === "search_path=public, extensions", "translated owner search_path");
      requireFixture(onTarget(`SELECT count(*) FROM pg_catalog.pg_db_role_setting s CROSS JOIN LATERAL pg_catalog.unnest(s.setconfig) e
        WHERE pg_catalog.split_part(e,'=',1) IN ('app.settings.jwt_exp','log_statement','pgaudit.log');`) === "0", "dropped and deferred settings absent");
    }
    if (cloud) {
      // The source grant by the database owner is recorded under the target bootstrap (G1C-28).
      requireFixture(onTarget(`SELECT count(*) FROM pg_catalog.pg_auth_members
        WHERE roleid='after_owner'::regrole AND member='fixture_loader'::regrole AND grantor='cloudsqladmin'::regrole
          AND NOT admin_option AND NOT inherit_option AND NOT set_option;`) === "1", "administrator grant recorded under the bootstrap");
    }
    // The target already holds service_role with BYPASSRLS, so the source role is not translated:
    // the restore creates no bypass policy, and no owner membership with INHERIT or SET remains (G1C-25).
    requireFixture(onTarget(`SELECT count(*) FROM pg_catalog.pg_policy WHERE polrelid='auth.provider_rls'::regclass;
      SELECT count(*) FROM pg_catalog.pg_auth_members WHERE roleid='supabase_auth_admin'::regrole AND member='postgres'::regrole
        AND (inherit_option OR set_option);`) === "0\n0", "no bypass policy for a target-held BYPASSRLS role");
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
      // The deferred setting may be absent or exactly equal at verify; any other value fails parity (G1C-5).
      onTarget("ALTER ROLE fixture_metadata SET pgaudit.log TO 'all';", "post-restore deferred setting");
      await invoke(["--verify-only", ...delta], undefined, {}, applyArgs);
      onTarget("ALTER ROLE fixture_metadata SET pgaudit.log TO 'none';", "different deferred setting");
      await invoke(["--verify-only", ...delta], "restore/parity (settings)", {}, applyArgs);
      onTarget("ALTER ROLE fixture_metadata RESET pgaudit.log;", "undo deferred setting");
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
      await translationCycle({ dir, args, captures, delta, fault, onSource, onTarget, invoke, discardTarget,
        fingerprint: () => onTarget(FINGERPRINT) });
    }
    if (extended && cloud) {
      if (activeAuth) docker(["rm", "-f", "-v", activeAuth]);
      await discardTarget();
      const cases = [
        ["role setting authority",
          "ALTER ROLE postgres SET log_statement = 'none';",
          "ALTER ROLE postgres RESET log_statement;"],
        // An owner grant of a role the administrator creates is admitted, recorded under the
        // bootstrap (G1C-28); the refusal for a role the target already holds is unit-witnessed.
        // A role the target already holds and the administrator has no ADMIN edge on (G1C-29 stays scoped to creation).
        ["role metadata authority service_role",
          "REVOKE service_role FROM postgres GRANTED BY supabase_admin; COMMENT ON ROLE service_role IS 'Provider role comment';",
          "COMMENT ON ROLE service_role IS NULL; GRANT service_role TO postgres WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY supabase_admin;"],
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
      // The provider's trigram grant-option entry is admitted and not reproduced; the same grant to another role refuses (G1C-37).
      for (const [grantee, refusal] of [["postgres", undefined], ["fixture_reader", "restore/profile (trusted extension member authority"]]) {
        onSource(UNDO_FENCE + "GRANT EXECUTE ON FUNCTION public.similarity(text, text) TO " + grantee + " WITH GRANT OPTION;", "trigram grant option " + grantee);
        const trigramCapture = mkdtempSync(join(dir, "cloud-trigram-"));
        const trigramArgs = args.map((value) => value === captures ? trigramCapture : value);
        await invoke(["--pre-fence-capture"], refusal, {}, trigramArgs);
        if (!refusal) await unchangedPhase(["--preflight-only"], undefined, {}, trigramArgs);
        // A REVOKE leaves an explicit ACL, which itself refuses; the undo restores the default (NULL) ACL.
        onSource("UPDATE pg_catalog.pg_proc SET proacl = NULL WHERE oid = 'public.similarity(text, text)'::pg_catalog.regprocedure;\n"
          + fixture("fence.sql"), "trigram grant option undo");
      }
      // A role the administrator creates gets its comment and settings without a replayed ADMIN edge (G1C-29).
      onSource(UNDO_FENCE + "REVOKE fixture_metadata FROM postgres GRANTED BY supabase_admin;", "creation metadata setup");
      const createdCapture = mkdtempSync(join(dir, "cloud-creation-metadata-"));
      const createdArgs = args.map((value) => value === captures ? createdCapture : value);
      await invoke(["--pre-fence-capture"], undefined, {}, createdArgs);
      await unchangedPhase(["--preflight-only"], undefined, {}, createdArgs);
      onSource(fixture("fence.sql"));
      await invoke(["--capture-fence-baseline", ...delta], undefined, {}, createdArgs);
      await invoke(delta, undefined, {}, createdArgs);
      const createdMetadata = onTarget(`SELECT pg_catalog.shobj_description('fixture_metadata'::regrole,'pg_authid');
        SELECT pg_catalog.string_agg(e,'|' ORDER BY e COLLATE "C") FROM pg_catalog.pg_db_role_setting CROSS JOIN LATERAL pg_catalog.unnest(setconfig) e
          WHERE setdatabase=0 AND setrole='fixture_metadata'::regrole;
        SELECT count(*) FROM pg_catalog.pg_auth_members WHERE roleid='fixture_metadata'::regrole AND member='postgres'::regrole;`);
      requireFixture(createdMetadata === "Neutral fixture metadata\nTimeZone=UTC|statement_timeout=5s\n0", "creation metadata without an ADMIN edge");
      await invoke(["--verify-only", ...delta], undefined, {}, createdArgs);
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
