// Replays the shipped managed baseline and ordered forwards on the digest-pinned
// stock PostgreSQL 17 image with the managed-compatibility test adapter, then runs
// every shipped pgTAP test with pg_prove inside that container. No Supabase CLI,
// linked project, remote database, application seed or stored credential is used.
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { env as processEnvironment } from "node:process";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";

import packagePins from "../config/ci-postgres-packages.json" with { type: "json" };
import { pullWithRetry, readCiImage } from "./ci-image-pull.mjs";
import { disposableLabelArgs } from "./disposable-docker.mjs";
import { CATALOG_SNAPSHOT_SQL, ENVIRONMENT_FINGERPRINT_SQL, SABOTAGE, captureRows, sabotageSql } from "./pgtap-parity.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const scratch = join(root, ".context/scratch/pgtap");
const adapterPath = join(root, "tests/postgres/managed-compat/supabase.sql");
const testsInContainer = "/work/tests";
const debsInContainer = "/work/debs";
// Disposable test-only login that dblink tests and pg_prove use; not a stored credential.
const testPassword = "postgres";
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_PGTAP_JOBS = 8;

/**
 * Shipped pgTAP tests that require the primary `postgres` database (e.g., `pg_cron`
 * is bound to `cron.database_name=postgres`) or mutate cluster-global catalog objects
 * (`CREATE ROLE`). They always execute serially on `postgres`, never on cloned shards.
 */
export const PGTAP_SERIAL_TESTS = Object.freeze([
  "magic_link_limiter_execute_boundary_test.sql",
  "unschedule_retired_dhl_tracking_cron_test.sql",
  "unschedule_retired_legacy_email_crons_test.sql",
]);
const PGTAP_SERIAL_TEST_SET = new Set(PGTAP_SERIAL_TESTS);

// Fail-safe detector so newly added pg_cron or cluster-global SQL tests automatically
// route to serial execution on `postgres` even before being added to PGTAP_SERIAL_TESTS.
const CLUSTER_GLOBAL_SQL_PATTERN = /\bcron\.(?:job|job_run_details|schedule|schedule_in_database|unschedule|alter_job)\b|\bCREATE\s+EXTENSION\b[^;]*\bpg_cron\b|\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE|TABLESPACE)\b|\bALTER\s+SYSTEM\b|\bdbname\s*=\s*postgres\b/iu;

export function requiresSerialDatabase(sqlContent) {
  const withoutLineComments = sqlContent.replace(/--[^\r\n]*/gu, "");
  return CLUSTER_GLOBAL_SQL_PATTERN.test(withoutLineComments);
}

// Bind replay to committed bytes before starting any disposable service.
export function readManagedMigrationChain(checkout) {
  const folder = join(checkout, "supabase/migrations");
  if (!lstatSync(folder).isDirectory() || lstatSync(folder).isSymbolicLink()) throw new Error("invalid managed migration directory");
  const result = spawnSync("git", ["--no-replace-objects", "-C", checkout, "ls-tree", "-r", "-z", "HEAD", "--", "supabase/migrations"], { encoding: "utf8" });
  if (result.error || result.status !== 0) throw new Error("cannot read committed managed migration inventory");
  const entries = result.stdout.split("\0").filter(Boolean).map((entry) => {
    const match = /^(100644) blob ([a-f0-9]{40})\tsupabase\/migrations\/(\d{14}_[a-z0-9_]+\.sql)$/u.exec(entry);
    if (!match) throw new Error("invalid committed managed migration identity");
    return { name: match[3], digest: match[2] };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const names = entries.map((entry) => entry.name);
  if (names[0] !== "00000000000000_platform_schema_baseline.sql"
    || entries.some((entry, index) => index > 0 && entry.name.slice(0, 14) <= entries[index - 1].name.slice(0, 14))) throw new Error("invalid or duplicate managed migration version");
  if (JSON.stringify(readdirSync(folder).sort()) !== JSON.stringify(names)) throw new Error("managed migration paths differ from committed inventory");
  return entries.map(({ name, digest }) => {
    const path = join(folder, name);
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink() || (lstatSync(path).mode & 0o111) !== 0) throw new Error("managed migration is not a regular committed file");
    const bytes = readFileSync(path);
    const actual = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    if (actual !== digest) throw new Error("managed migration bytes differ from committed candidate");
    return { name, contents: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  });
}

/** Fixed server settings: preload pg_cron for the postgres database and pin the managed clock and float output. */
export const SERVER_FLAGS = Object.freeze(["-c", "shared_preload_libraries=pg_cron", "-c", "cron.database_name=postgres", "-c", "timezone=UTC", "-c", "extra_float_digits=0"]);

/** Password authentication on every TCP connection (dblink's non-superuser checks apply) and the managed ICU en-US database locale. */
export const INITDB_ARGS = "--auth-local=trust --auth-host=scram-sha-256 --locale-provider=icu --icu-locale=en-US --locale=en_US.UTF-8";

/** The argv the retired Supabase CLI 2.122.0 lane used for `test db --debug`; `--verbose` keeps every assertion in the log. */
export function pgProveArgs(directory) {
  return ["pg_prove", "--ext", ".pg", "--ext", ".sql", "-r", directory, "--verbose"];
}

/** Explicit file-list argv used by parallel shard workers and the serial `postgres` phase. */
export function pgProveFilesArgs(files) {
  return ["pg_prove", "--verbose", ...files];
}

export function resolvePgtapJobs(env = processEnvironment, cpus = availableParallelism()) {
  const raw = env.OPENLUP_PGTAP_JOBS;
  if (raw !== undefined && raw !== "") {
    if (!/^\d+$/u.test(raw)) {
      throw new Error(`OPENLUP_PGTAP_JOBS must be an integer between 1 and ${MAX_PGTAP_JOBS}, received: ${raw}`);
    }
    const parsed = Number(raw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_PGTAP_JOBS) {
      throw new Error(`OPENLUP_PGTAP_JOBS must be an integer between 1 and ${MAX_PGTAP_JOBS}, received: ${raw}`);
    }
    return parsed;
  }
  if (env.CI === "true") return 2;
  return Math.min(4, Math.max(2, Math.floor(cpus / 2)));
}

export function discoverPgtapTestFiles(directory) {
  const files = [];
  const walk = (currentDir, prefix) => {
    const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
      const full = join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile() && (entry.name.endsWith(".sql") || entry.name.endsWith(".pg"))) {
        files.push(rel);
      }
    }
  };
  walk(directory, "");
  return files;
}

/**
 * Deterministically partitions discovered pgTAP files into serial (`postgres`)
 * and parallel template-clone shards, asserting exact completeness (zero missing
 * and zero duplicates).
 */
export function partitionPgtapTests(
  files,
  jobs,
  { serialSet = PGTAP_SERIAL_TEST_SET, contentByFile = new Map(), sizeByFile = new Map() } = {},
) {
  const unique = [...new Set(files)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unique.length !== files.length) {
    throw new Error("Duplicate pgTAP test path discovered.");
  }

  const serial = [];
  const parallelizable = [];
  for (const file of unique) {
    const content = contentByFile.get(file);
    if (serialSet.has(file) || (typeof content === "string" && requiresSerialDatabase(content))) {
      serial.push(file);
    } else {
      parallelizable.push(file);
    }
  }

  if (jobs <= 1 || parallelizable.length <= 1) {
    return { mode: "serial", total: unique.length, serial: unique, shards: [] };
  }

  const shardCount = Math.min(jobs, parallelizable.length);
  const buckets = Array.from({ length: shardCount }, (_, index) => ({
    database: `pgtap_shard_${index + 1}`,
    weight: 0,
    files: [],
  }));

  // LPT bin-packing by SQL file size (byte length) keeps shard execution balanced.
  const ordered = [...parallelizable].sort((a, b) => {
    const diff = (sizeByFile.get(b) ?? 1) - (sizeByFile.get(a) ?? 1);
    return diff !== 0 ? diff : (a < b ? -1 : a > b ? 1 : 0);
  });
  for (const file of ordered) {
    let best = 0;
    for (let i = 1; i < buckets.length; i++) {
      if (buckets[i].weight < buckets[best].weight) best = i;
    }
    buckets[best].files.push(file);
    buckets[best].weight += sizeByFile.get(file) ?? 1;
  }

  for (const bucket of buckets) {
    bucket.files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  // Exact completeness invariant: serial + sum(shards) === total with zero duplicates or gaps.
  const scheduled = [...serial, ...buckets.flatMap((bucket) => bucket.files)];
  const scheduledSet = new Set(scheduled);
  if (scheduled.length !== unique.length || scheduledSet.size !== unique.length || unique.some((file) => !scheduledSet.has(file))) {
    throw new Error(`pgTAP partition completeness invariant failed: scheduled ${scheduled.length} of ${unique.length} test files.`);
  }

  return {
    mode: "parallel",
    total: unique.length,
    serial,
    shards: buckets.map(({ database, files: shardFiles }) => ({ database, files: shardFiles })),
  };
}

export function cloneShardDatabasesSql(shards, templateDatabase = "pgtap_template") {
  if (!/^[a-z_][a-z0-9_]*$/u.test(templateDatabase)) {
    throw new Error(`Invalid pgTAP template database name: ${templateDatabase}`);
  }
  return shards.map(({ database }) => {
    if (!/^pgtap_shard_\d+$/u.test(database)) {
      throw new Error(`Invalid pgTAP shard database name: ${database}`);
    }
    return `CREATE DATABASE ${database} WITH TEMPLATE ${templateDatabase} OWNER postgres STRATEGY FILE_COPY;`;
  }).join("\n");
}

export function parseArguments(argv) {
  const options = { sabotage: undefined };
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === "--sabotage" && index + 1 < argv.length) {
      options.sabotage = argv[++index];
      if (!Object.hasOwn(SABOTAGE, options.sabotage)) throw new Error(`unknown sabotage: ${options.sabotage}; expected one of ${Object.keys(SABOTAGE).join(", ")}`);
    } else throw new Error("usage: public-ci-pgtap.mjs [--sabotage <name>]");
  }
  return options;
}

/** Select the pinned files for one Docker architecture; refuse an unpinned architecture or malformed pin. */
export function selectPackageFiles(pins, architecture) {
  if (!/^https:\/\/[a-z0-9.-]+\/[A-Za-z0-9/._-]*\/$/u.test(pins.baseUrl)) throw new Error("invalid package base URL");
  const files = pins.packages.map(pin => {
    const file = pin.files[architecture] ?? pin.files.all;
    if (!file) throw new Error(`no pinned ${pin.name} package for ${architecture}`);
    if (!/^[a-z0-9]+(?:\/[a-z0-9.+_-]+)+\.deb$/u.test(file.path) || !/^[a-f0-9]{64}$/u.test(file.sha256)) throw new Error(`malformed package pin for ${pin.name}`);
    if (!file.path.split("/").at(-1).startsWith(`${pin.name}_${pin.version}_`)) throw new Error(`package path does not match ${pin.name} ${pin.version}`);
    return { name: file.path.split("/").at(-1), url: pins.baseUrl + file.path.split("/").map(encodeURIComponent).join("/"), sha256: file.sha256 };
  });
  return files;
}

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");

/** Reuse verified cached packages or download each exact file once; never install unverified bytes. */
/** The package download cache: the CI cache directory when set, else an ignored scratch directory. */
export function packageCacheDir() {
  return processEnvironment.OPENLUP_PGTAP_DEB_CACHE || join(root, ".context/scratch/cache/pgtap-debs");
}

export async function ensurePackages(files, cache, fetcher = fetch) {
  mkdirSync(cache, { recursive: true });
  for (const file of files) {
    const target = join(cache, file.name);
    if (existsSync(target) && sha256(readFileSync(target)) === file.sha256) continue;
    let lastError;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const response = await fetcher(file.url, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = Buffer.from(await response.arrayBuffer());
        const actual = sha256(bytes);
        if (actual !== file.sha256) throw Object.assign(new Error(`checksum mismatch for ${file.name}: expected ${file.sha256}, got ${actual}`), { fatal: true });
        // A per-process partial name keeps concurrent test workers from sharing one file.
        writeFileSync(`${target}.${process.pid}.partial`, bytes);
        renameSync(`${target}.${process.pid}.partial`, target);
        lastError = undefined;
        break;
      } catch (error) {
        if (error?.fatal) throw error;
        lastError = error;
      }
    }
    if (lastError) throw new Error(`cannot download ${file.url}: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }
  return files.map(file => file.name);
}

/**
 * Remove the `pg_cron` extension + `cron` schema grants from the managed-compat
 * adapter when replaying into `pgtap_template` (non-`postgres` DB), because
 * `pg_cron` enforces `current_database() = cron.database_name` (`postgres`).
 * The primary `postgres` database still replays the full unmodified adapter.
 */
export function adapterSqlForTemplateDb(adapterSql, templateDatabase = "pgtap_template") {
  if (!/^[a-z_][a-z0-9_]*$/u.test(templateDatabase)) {
    throw new Error(`Invalid pgTAP template database name: ${templateDatabase}`);
  }
  const rewritten = adapterSql
    .replace("ALTER DATABASE postgres OWNER TO postgres;", `ALTER DATABASE ${templateDatabase} OWNER TO postgres;`)
    .replace(
      /SET ROLE supabase_admin;\r?\nCREATE EXTENSION IF NOT EXISTS pg_cron;\r?\nRESET ROLE;[\s\S]*?ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin IN SCHEMA cron GRANT ALL ON FUNCTIONS TO postgres WITH GRANT OPTION;\r?\n/u,
      "",
    );
  if (/\bCREATE\s+EXTENSION\b[^;]*\bpg_cron\b/iu.test(rewritten)) {
    throw new Error("adapterSqlForTemplateDb failed to strip pg_cron extension block for template database replay.");
  }
  return rewritten;
}

/** The transactional replay: adapter, shared prerequisites, default-ACL discipline, the chain, test extensions. */
export function replaySql({ adapter, prereqs, migrations, includePgCron = true, includeClusterRoles = true }) {
  // A schema-only dump carries explicit ACLs. The managed defaults the adapter
  // reproduces must not hand browser roles privileges the shipped baseline does
  // not grant, so revoke them before creating objects.
  const defaults = ["postgres", "supabase_admin"].flatMap(role =>
    ["", " IN SCHEMA public"].flatMap(scope =>
      ["TABLES", "SEQUENCES", "FUNCTIONS"].map(kind =>
        `ALTER DEFAULT PRIVILEGES FOR ROLE ${role}${scope} REVOKE ALL ON ${kind} FROM PUBLIC, anon, authenticated, service_role;`,
      ),
    ),
  ).join("\n");
  const extensions = includePgCron
    ? "RESET ROLE; SET ROLE supabase_admin; CREATE EXTENSION IF NOT EXISTS pg_cron; CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;"
    : "RESET ROLE; SET ROLE supabase_admin; CREATE EXTENSION IF NOT EXISTS pgtap WITH SCHEMA extensions;";
  return [
    adapter,
    ...(includeClusterRoles ? [`ALTER ROLE postgres PASSWORD '${testPassword}';`] : []),
    // Replay as the managed superuser identity supabase_admin, as on the managed host.
    "SET ROLE supabase_admin;",
    prereqs,
    defaults, "SET ROLE postgres;",
    ...migrations.map(({ contents }) => contents),
    extensions,
    // Role-taking tests still need the assertion helpers. Grant only members
    // of the test extension, never application functions or whole schemas.
    `DO $$ DECLARE fn regprocedure; BEGIN
      FOR fn IN SELECT p.oid::regprocedure FROM pg_proc p
        JOIN pg_depend d ON d.objid = p.oid AND d.classid = 'pg_proc'::regclass
        JOIN pg_extension e ON e.oid = d.refobjid
        WHERE e.extname = 'pgtap' AND d.deptype = 'e'
      LOOP EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO PUBLIC', fn); END LOOP;
    END $$;`,
    "RESET ROLE;",
  ].join("\n");
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, ...options });
  // psql may exit on its first error before reading all input; report its stderr, not EPIPE.
  if (result.error && !(result.error.code === "EPIPE" && result.status !== 0)) throw result.error;
  return result;
}
function must(command, args, options) {
  const result = run(command, args, options);
  if (result.status !== 0) throw new Error(`${command} ${args.slice(0, 3).join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

function runAsync(command, args, { input } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, { cwd: root, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += typeof chunk === "string" ? chunk : outDecoder.write(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += typeof chunk === "string" ? chunk : errDecoder.write(chunk);
    });
    child.on("error", rejectRun);
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code, signal) => {
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      resolveRun({ status: code ?? (signal ? 1 : 0), stdout, stderr });
    });
  });
}

function dockerArchitecture() {
  const machine = must("docker", ["info", "--format", "{{.Architecture}}"]).trim();
  const architecture = { x86_64: "amd64", amd64: "amd64", aarch64: "arm64", arm64: "arm64" }[machine];
  if (!architecture) throw new Error(`no pinned extension packages for Docker architecture ${machine}`);
  return architecture;
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const jobs = resolvePgtapJobs(processEnvironment);
  const started = performance.now();
  const elapsed = () => `${Math.round((performance.now() - started) / 1000)}s`;
  const migrations = readManagedMigrationChain(root);
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, "run-"));
  const files = selectPackageFiles(packagePins, dockerArchitecture());
  const cache = packageCacheDir();
  const debs = await ensurePackages(files, cache);
  const image = await pullWithRetry(readCiImage(packagePins.image));
  console.log(`Pinned image ${image}; packages ${debs.join(", ")} (${elapsed()})`);
  // Tests and the replayed chain's .inc includes, mounted read-only; pg_prove discovers .sql/.pg, never .inc.
  const stagedTestsDir = join(directory, "tests");
  cpSync(join(root, "supabase/tests"), stagedTestsDir, { recursive: true });
  const discoveredTests = discoverPgtapTestFiles(stagedTestsDir);
  const contentByFile = new Map();
  const sizeByFile = new Map();
  for (const relPath of discoveredTests) {
    const raw = readFileSync(join(stagedTestsDir, relPath), "utf8");
    contentByFile.set(relPath, raw);
    sizeByFile.set(relPath, Buffer.byteLength(raw));
  }
  const plan = partitionPgtapTests(discoveredTests, jobs, { contentByFile, sizeByFile });
  for (const { name, contents } of migrations) writeFileSync(join(stagedTestsDir, `${name}.inc`), contents);
  mkdirSync(join(directory, "debs"));
  for (const name of debs) cpSync(join(cache, name), join(directory, "debs", name));

  const container = `openlup-pgtap-${randomBytes(6).toString("hex")}`;
  const bootstrapPassword = randomBytes(18).toString("hex");
  const flags = options.sabotage === "no-pg-cron" ? SERVER_FLAGS.filter((flag, index, all) => !/pg_cron|cron\./u.test(flag) && !/pg_cron|cron\./u.test(all[index + 1] ?? "")) : SERVER_FLAGS;
  let status = 1;
  try {
    must("docker", ["run", "-d", "--name", container, ...disposableLabelArgs(),
      "--tmpfs", "/var/lib/postgresql/data", "--pull=never",
      "-v", `${join(directory, "debs")}:${debsInContainer}:ro`, "-v", `${stagedTestsDir}:${testsInContainer}:ro`,
      "-e", "POSTGRES_USER=ci_bootstrap", "-e", `POSTGRES_PASSWORD=${bootstrapPassword}`, "-e", "POSTGRES_DB=postgres",
      "-e", `POSTGRES_INITDB_ARGS=${INITDB_ARGS}`,
      "--entrypoint", "bash", image, "-c",
      `set -euo pipefail; dpkg -i ${debs.map(name => `${debsInContainer}/${name}`).join(" ")} >/dev/null; exec docker-entrypoint.sh postgres "$@"`,
      "openlup-pgtap", ...flags]);
    // The entrypoint's temporary init server has no TCP listener, so a TCP
    // probe opens only for the real server (tests/helpers/postgresContainer.ts).
    let ready = false;
    for (let attempt = 0; attempt < 240 && !ready; attempt++) {
      ready = run("docker", ["exec", container, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "ci_bootstrap", "-d", "postgres"]).status === 0;
      if (!ready) {
        if (must("docker", ["inspect", "-f", "{{.State.Running}}", container]).trim() !== "true") break;
        await new Promise(done => setTimeout(done, 500));
      }
    }
    if (!ready) throw new Error(`stock PostgreSQL did not become ready:\n${run("docker", ["logs", "--tail", "40", container]).stderr}`);
    console.log(`Stock PostgreSQL ready (${elapsed()})`);

    const adapterSql = readFileSync(adapterPath, "utf8");
    const prereqsSql = readFileSync(join(root, "scripts/public-reference/subscription-prereqs.sql"), "utf8");
    const sql = replaySql({
      adapter: adapterSql,
      prereqs: prereqsSql,
      migrations,
    });
    const sabotage = options.sabotage ? sabotageSql(options.sabotage) : "";
    let provePassword = testPassword;

    if (plan.mode === "serial") {
      must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres", "-1"], { input: sql });
      console.log(`Adapter and managed baseline replayed transactionally (${elapsed()})`);
      writeFileSync(join(scratch, "snapshot.json"), JSON.stringify(captureRows(container, CATALOG_SNAPSHOT_SQL, { docker: (args, options) => run("docker", args, options) }), null, 1));
      writeFileSync(join(scratch, "fingerprint.json"), JSON.stringify(captureRows(container, ENVIRONMENT_FINGERPRINT_SQL, { docker: (args, options) => run("docker", args, options) }), null, 1));

      if (options.sabotage) {
        console.log(`Applying local sabotage ${options.sabotage}`);
        if (sabotage) must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres"], { input: sabotage });
        if (options.sabotage === "wrong-dblink-password") {
          provePassword = randomBytes(9).toString("hex");
          must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres"], { input: `ALTER ROLE postgres PASSWORD '${provePassword}';` });
        }
      }

      console.log(`Running every shipped pgTAP test (${elapsed()})`);
      const result = run("docker", ["exec", "-w", testsInContainer,
        "-e", "PGHOST=127.0.0.1", "-e", "PGPORT=5432", "-e", "PGUSER=postgres", "-e", `PGPASSWORD=${provePassword}`, "-e", "PGDATABASE=postgres",
        container, ...pgProveArgs(testsInContainer)]);
      writeFileSync(join(scratch, "tap.log"), result.stdout);
      writeFileSync(join(scratch, "latest.log"), `${result.stdout}\n${result.stderr}`);
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      status = result.status ?? 1;
      console.log(`pg_prove exit ${status} (${elapsed()}); TAP in ${join(scratch, "tap.log")}`);
    } else {
      // pg_cron's background launcher holds an active connection on `postgres`, so
      // `CREATE DATABASE ... WITH TEMPLATE postgres` cannot clone it directly.
      // Replay once into an unattached `pgtap_template`, clone `N` shard DBs via
      // `STRATEGY FILE_COPY`, then run shard pg_prove workers in parallel with the
      // primary `postgres` replay, catalog/fingerprint capture, and serial tests.
      must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "template1"], {
        input: "CREATE DATABASE pgtap_template;",
      });
      const templateSql = replaySql({
        adapter: adapterSqlForTemplateDb(adapterSql),
        prereqs: prereqsSql,
        migrations,
        includePgCron: false,
      });
      must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "pgtap_template", "-1"], { input: templateSql });
      console.log(`Template baseline replayed transactionally (${elapsed()})`);
      if (options.sabotage) {
        console.log(`Applying local sabotage ${options.sabotage}`);
        if (sabotage) must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "pgtap_template"], { input: sabotage });
        if (options.sabotage === "wrong-dblink-password") {
          provePassword = randomBytes(9).toString("hex");
          must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "pgtap_template"], { input: `ALTER ROLE postgres PASSWORD '${provePassword}';` });
        }
      }

      console.log(`Cloning ${plan.shards.length} template database(s) for ${plan.total} pgTAP tests (${plan.serial.length} serial on postgres) (${elapsed()})`);
      must("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "template1"], {
        input: cloneShardDatabasesSql(plan.shards, "pgtap_template"),
      });

      console.log(`Running ${plan.shards.length} parallel pgTAP shard(s) alongside primary postgres lane (${elapsed()})`);
      const primaryLane = (async () => {
        const primaryReplay = await runAsync("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres", "-1"], { input: sql });
        if (primaryReplay.status !== 0) {
          throw new Error(`docker exec -i postgres replay failed: ${primaryReplay.stderr}`);
        }
        if (options.sabotage) {
          if (sabotage) {
            const sab = await runAsync("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres"], { input: sabotage });
            if (sab.status !== 0) throw new Error(`docker exec -i postgres sabotage failed: ${sab.stderr}`);
          }
          if (options.sabotage === "wrong-dblink-password") {
            const pwd = await runAsync("docker", ["exec", "-i", container, "psql", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-U", "ci_bootstrap", "-d", "postgres"], { input: `ALTER ROLE postgres PASSWORD '${provePassword}';` });
            if (pwd.status !== 0) throw new Error(`docker exec -i postgres password sabotage failed: ${pwd.stderr}`);
          }
        }
        writeFileSync(join(scratch, "snapshot.json"), JSON.stringify(captureRows(container, CATALOG_SNAPSHOT_SQL, { docker: (args, options) => run("docker", args, options) }), null, 1));
        writeFileSync(join(scratch, "fingerprint.json"), JSON.stringify(captureRows(container, ENVIRONMENT_FINGERPRINT_SQL, { docker: (args, options) => run("docker", args, options) }), null, 1));
        if (plan.serial.length === 0) return null;
        const serialResult = await runAsync("docker", [
          "exec", "-w", testsInContainer,
          "-e", "PGHOST=127.0.0.1", "-e", "PGPORT=5432", "-e", "PGUSER=postgres", "-e", `PGPASSWORD=${provePassword}`, "-e", "PGDATABASE=postgres",
          container, ...pgProveFilesArgs(plan.serial.map((file) => `${testsInContainer}/${file}`)),
        ]);
        return {
          label: "postgres-serial",
          files: plan.serial.length,
          ...serialResult,
        };
      })();

      const [shardResults, serialOutcome] = await Promise.all([
        Promise.all(
          plan.shards.map(({ database, files: shardFiles }) =>
            runAsync("docker", [
              "exec", "-w", testsInContainer,
              "-e", "PGHOST=127.0.0.1", "-e", "PGPORT=5432", "-e", "PGUSER=postgres", "-e", `PGPASSWORD=${provePassword}`, "-e", `PGDATABASE=${database}`,
              container, ...pgProveFilesArgs(shardFiles.map((file) => `${testsInContainer}/${file}`)),
            ]),
          ),
        ),
        primaryLane,
      ]);

      const outputs = shardResults.map((result, index) => ({
        label: plan.shards[index].database,
        files: plan.shards[index].files.length,
        ...result,
      }));
      if (serialOutcome) {
        outputs.push(serialOutcome);
      }

      const totalFilesExecuted = outputs.reduce((sum, entry) => sum + entry.files, 0);
      if (totalFilesExecuted !== plan.total) {
        throw new Error(`pgTAP executed ${totalFilesExecuted} of ${plan.total} discovered test files.`);
      }

      const combinedStdout = outputs.map((entry) => entry.stdout).join("");
      const combinedStderr = outputs.map((entry) => entry.stderr).join("");
      writeFileSync(join(scratch, "tap.log"), combinedStdout);
      writeFileSync(join(scratch, "latest.log"), `${combinedStdout}\n${combinedStderr}`);
      process.stdout.write(combinedStdout);
      process.stderr.write(combinedStderr);
      const failed = outputs.find((entry) => entry.status !== 0);
      status = failed ? failed.status : 0;
      console.log(`pg_prove exit ${status} across ${plan.shards.length} shard(s) + ${plan.serial.length} serial = ${plan.total} files (${elapsed()}); TAP in ${join(scratch, "tap.log")}`);
    }
  } finally {
    const removed = run("docker", ["rm", "-f", "-v", container]);
    if (removed.status !== 0 && !/No such container/iu.test(removed.stderr)) {
      console.error(`Owned container cleanup failed: ${removed.stderr}`);
      status = 1;
    }
    rmSync(directory, { recursive: true, force: true });
  }
  process.exitCode = status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error instanceof Error ? error.message : "managed baseline pgTAP failed"); process.exitCode = 1; });
}
