/** Adapter refusals, installed adapters, migrations, and Docker PostgreSQL proofs. */
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { imageReference, readCiImage } from "../../ci-image-pull.mjs";
import { disposableLabelArgs } from "../../disposable-docker.mjs";
import { proveApplicationUpgradePostgres } from "../application-upgrade-proof.ts";
import { proveDistributionCliPostgres } from "../distribution-cli-proof.ts";
import { POSTGRES_PROOF_IMAGE } from "../outbox-disposable-postgres.ts";
import { isolatedConsumerEnv } from "../pack-manifest-input.ts";
import { proveCommunicationsPostgres, proveNativeCommunicationsOperations } from "./communications.ts";
import { proveFulfillmentPostgresWithEntry } from "./fulfillment.ts";
import { command, consumerNode, pinnedTestPostgresImage, root } from "./harness.ts";
import { provePartnerAcquisitionBindingPostgres } from "./marketing-bindings.ts";
import { proveOperationsPostgres, provePortabilityPostgres } from "./operations-lifecycle.ts";

// OIDC uses a host-selected implementation, separate from the historical adapter fixture inventory.
const oidcOperations = `
import assert from "node:assert/strict";
import { createOidcIdentityVerifier, createPostgresAccountLinkStore, deriveOidcPrincipalId } from "@openlup/platform/identity";
import { OIDC_FAILURE_CODES } from "@openlup/platform/identity";
assert(OIDC_FAILURE_CODES.includes("OIDC_NATIVE_SESSION_REQUIRED"));
assert.equal(deriveOidcPrincipalId("https://issuer.example.com/realm", "subject"), "262d8593-5c2f-8ce3-a5f2-de2751bbfe90");
let oidcFetches = 0, oidcLoads = 0;
const oidcIssuer = "https://issuer.example.invalid";
const oidc = createOidcIdentityVerifier({ issuer: oidcIssuer, audience: "api", algorithms: ["RS256"], maxTokenLifetimeSeconds: 3600 }, {
  fetch: async url => { oidcFetches++; return Response.json(String(url).endsWith("openid-configuration") ? { issuer: oidcIssuer, jwks_uri: oidcIssuer + "/keys" } : { keys: [{ kty: "RSA", alg: "RS256", kid: "key", use: "sig", n: "synthetic", e: "AQAB" }] }); },
  loadJwt: async () => { oidcLoads++; return import("jose"); },
});
assert.equal(oidcFetches, 0); assert.equal(oidcLoads, 0);
const oidcToken = [{ alg: "RS256", kid: "key" }, { iss: oidcIssuer }].map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".") + ".c2ln";
assert.deepEqual(await oidc.verifyToken(oidcToken), { ok: false, code: "OIDC_JWT_LIBRARY_UNAVAILABLE" });
assert.equal(oidcLoads, 1);
await assert.rejects(async () => {
  const accountLinks = createPostgresAccountLinkStore({ connectionString: "postgresql://unused.invalid/consumer" });
  try { await accountLinks.findAccountByPrincipalId("11111111-1111-4111-8111-111111111111"); }
  finally { await accountLinks.close(); }
}, error => error.message.startsWith("OPENLUP_E_PEER_MISSING: pg is required by ") && Boolean(error.cause));
`;

export function proveOidcRefusals(consumer: string): void {
  consumerNode(consumer, oidcOperations);
}

// A valid synthetic catalogue gets as far as the lazy driver, never a deployment's SQL.
function buildAdapterOperations(roleFreeLaneName: string): string {
  return `import assert from "node:assert/strict";
import { bindBlobPort } from "@openlup/platform/blob";
import { createPostgresDataGateway, ${roleFreeLaneName} } from "@openlup/platform/data";
import { createPostgresMigrationRunner } from "@openlup/platform/migrations";
import { createEnvAdvisoryLock } from "@openlup/platform/scheduler";
import { createPostgresCustomerMePort, createPostgresPrivacyStore, createPostgresCustomerChallengeStore, createDirectOperatorInvitationStore, createDirectOperatorIdentityDirectory, createSupabaseIdentityVerifier as createManagedVerifier, createSupabaseAccountLinkStore as createManagedLinkStore, createPostgresOperatorIdentityStore, createOperatorSessionService, createOperatorAdminAuth, createOperatorIdentityVerifier, createPostgresPrivacyUnitOfWork, createManagedPrivacyStore, createPersonalDataContributorRegistry } from "@openlup/platform/identity";
import { operatorChallengeRequestSchema, operatorSessionSchema, privacyExportRequestSchema } from "@openlup/platform/identity/contracts";

assert.equal(typeof createOperatorSessionService, "function");
assert.equal(createManagedPrivacyStore().erasureSupported, false);
assert.deepEqual(createPersonalDataContributorRegistry([], { requiredContributorIds: ["identity"] }).missingContributors, ["identity"]);
assert(privacyExportRequestSchema.safeParse({ subject: { kind: "contact", contactId: "11111111-1111-4111-8111-111111111111" } }).success);
assert.equal(typeof createOperatorAdminAuth, "function");
assert.equal(typeof createOperatorIdentityVerifier, "function");
assert(operatorChallengeRequestSchema.safeParse({ email: "admin@example.invalid" }).success);
assert(!operatorSessionSchema.safeParse({ accessToken: "incomplete" }).success);
const manifest = { schemaVersion: 1, baseline: { file: "baseline.sql", sha256: "0".repeat(64) }, forward: [], objectInventorySha256: "0".repeat(64) };
function postgresOperations(connectionString) {
  return [
    () => createPostgresDataGateway({ connectionString }).asService(async () => "service"),
    async () => { const lane = ${roleFreeLaneName}({ connectionString }); try { return await lane.run(async () => "transaction"); } finally { await lane.close(); } },
    () => createPostgresMigrationRunner({ connectionString }, {
      root: process.cwd(), lockName: "platform-cold-consumer", catalogProjectionPayload: async () => "",
      source: { readMigrations: () => ({ migrations: [{ file: "baseline.sql", content: "SELECT 1;" }], errors: [] }), readManifest: () => manifest, evaluate: () => [] },
    }).status(),
    async () => { const lock = createEnvAdvisoryLock({ DATABASE_URL: connectionString }); try { assert.equal(await lock.tryAcquire("consumer"), true); await lock.release("consumer"); } finally { await lock.close(); } },
    async () => { const store = createPostgresOperatorIdentityStore({ connectionString }); try { return await store.findMembership("11111111-1111-4111-8111-111111111111"); } finally { await store.close(); } },
    async () => { const lane = createPostgresPrivacyUnitOfWork({ connectionString }); try { return await lane.run(async () => "privacy"); } finally { await lane.close(); } },
    () => createPostgresDataGateway({ connectionString }).asActor({ role: "authenticated", sub: "11111111-1111-4111-8111-111111111111" }, db => createPostgresCustomerMePort(db).getCustomerMe("11111111-1111-4111-8111-111111111111")),
    async () => { const lane = createPostgresPrivacyUnitOfWork({ connectionString }); try { return await lane.run(db => createPostgresPrivacyStore().findReceipt(db, { kind: "contact", contactId: "11111111-1111-4111-8111-111111111111" })); } finally { await lane.close(); } },
    async () => { const store = createPostgresCustomerChallengeStore({ connectionString }); try { return await store.pruneChallenges({ limit: 1 }); } finally { await store.close(); } },
    async () => { const store = createDirectOperatorInvitationStore({ connectionString }); try { return await store.read("11111111-1111-4111-8111-111111111111"); } finally { await store.close(); } },
    async () => { const directory = createDirectOperatorIdentityDirectory({ connectionString }); try { return await directory.ensurePrincipal({ email: "operator@example.invalid", redirectTo: "https://example.invalid/admin/auth/callback" }); } finally { await directory.close(); } },
  ];
}
const structuralClient = {
  auth: { getUser: async () => ({ data: { user: { id: "11111111-1111-4111-8111-111111111111", email: "customer@example.invalid", email_confirmed_at: "2026-01-01T00:00:00Z" } }, error: null }) },
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
};
assert.equal((await createManagedVerifier(structuralClient).verifyAccessToken("synthetic")).emailVerified, true);
assert.equal(await createManagedLinkStore(structuralClient).findAccountByPrincipalId("11111111-1111-4111-8111-111111111111"), null);
`;
}

export function proveAdapterRefusalsWithLane(consumer: string, roleFreeLaneName: string): void {
  consumerNode(consumer, buildAdapterOperations(roleFreeLaneName) + `const marketingPostgres = await import("@openlup/platform/marketing/server/postgres");
const blob = bindBlobPort("s3", { BLOB_S3_BUCKET: "consumer", BLOB_S3_BASE_URL: "https://example.invalid" });
const marketingChecks = [
  ["pg", () => marketingPostgres.createPostgresAcquisitionCasePort({ connectionString: "postgresql://unused.invalid/consumer" }).activeCount("public_tester_application")],
  ["pg", () => marketingPostgres.createPostgresAcquisitionEvidencePort({ connectionString: "postgresql://unused.invalid/consumer" }).listSurveys({ actorReference: "11111111-1111-4111-8111-111111111111", limit: 1 })],
  ["pg", () => marketingPostgres.createPostgresPartnerAcquisitionPort({ connectionString: "postgresql://unused.invalid/consumer" }).list({ actorRef: "11111111-1111-4111-8111-111111111111", limit: 1 })],
];
const checks = [["@aws-sdk/client-s3", () => blob.upload("probe", Buffer.from("probe"))],
  ...marketingChecks,
  ...Object.values(postgresOperations("postgresql://unused.invalid/consumer")).map(operation => ["pg", operation])];
for (const [peer, operation] of checks) {
  await assert.rejects(operation, error => error.message.startsWith("OPENLUP_E_PEER_MISSING: " + peer + " is required by ") && Boolean(error.cause));
}
`);
}

export function proveInstalledAdaptersWithLane(consumer: string, roleFreeLaneName: string): void {
  consumerNode(consumer, buildAdapterOperations(roleFreeLaneName) + `import * as sdk from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import { createS3ClientFromEnv } from "@openlup/platform/blob";
import { createPostgresAcquisitionCasePort, createPostgresAcquisitionEvidencePort, createPostgresPartnerAcquisitionPort } from "@openlup/platform/marketing/server/postgres";
assert.equal(typeof createPostgresAcquisitionCasePort, "function");
assert.equal(typeof createPostgresAcquisitionEvidencePort, "function");
assert.equal(typeof createPostgresPartnerAcquisitionPort, "function");
assert.throws(() => createPostgresPartnerAcquisitionPort({ connectionString: " " }), /partner_acquisition_database_url_required/);
assert.throws(() => createPostgresAcquisitionCasePort({ connectionString: " " }), /acquisition_case_database_url_required/);
assert.throws(() => createPostgresAcquisitionEvidencePort({ connectionString: " " }), /acquisition_evidence_database_url_required/);
// The default loaders must reach real SDK configuration, without opening a socket.
// Invalid URLs deterministically fail before a transport can contact any provider.
const invalidBlob = bindBlobPort("s3", { BLOB_S3_BUCKET: "consumer", BLOB_S3_BASE_URL: "https://example.invalid",
  BLOB_S3_ENDPOINT: "invalid endpoint", BLOB_S3_ACCESS_KEY_ID: "synthetic", BLOB_S3_SECRET_ACCESS_KEY: "synthetic" });
await assert.rejects(() => invalidBlob.upload("probe", Buffer.from("probe")), error => error.code === "ERR_INVALID_URL");
for (const operation of Object.values(postgresOperations("postgresql://synthetic@localhost:invalid/consumer"))) {
  await assert.rejects(operation, error => error.code === "ERR_INVALID_URL");
}
// Inject only the transport into the real S3 SDK; execute its serializer,
// middleware, deserializer and the platform's binding/storage operations.
const objects = new Map();
const requestHandler = { async handle(request) {
  const key = decodeURIComponent(request.path);
  let statusCode = 200, body = "";
  if (request.method === "PUT") {
    const chunks = [];
    if (typeof request.body === "string" || ArrayBuffer.isView(request.body)) chunks.push(Buffer.from(request.body));
    else for await (const chunk of request.body) chunks.push(Buffer.from(chunk));
    objects.set(key, Buffer.concat(chunks));
  } else if (request.method === "HEAD") statusCode = objects.has(key) ? 200 : 404;
  else if (request.method === "DELETE") { objects.delete(key); statusCode = 204; }
  else body = "<ListBucketResult>" + [...objects.keys()].map(key => "<Contents><Key>" + key.split("/").slice(2).join("/") + "</Key></Contents>").join("") + "</ListBucketResult>";
  return { response: { statusCode, headers: { "content-type": "application/xml" }, body: Readable.from([Buffer.from(body)]) } };
} };
class TransportClient extends sdk.S3Client {
  constructor(config) { super({ ...config, requestHandler }); }
}
const clients = [];
const blob = bindBlobPort("s3", { BLOB_S3_BUCKET: "consumer", BLOB_S3_BASE_URL: "https://storage.invalid/consumer",
  BLOB_S3_ENDPOINT: "https://storage.invalid", BLOB_S3_FORCE_PATH_STYLE: "true", BLOB_S3_ACCESS_KEY_ID: "synthetic", BLOB_S3_SECRET_ACCESS_KEY: "synthetic" }, {
  s3ClientFactory: env => createS3ClientFromEnv(env, () => ({ ...sdk, S3Client: class extends TransportClient {
    constructor(config) { super(config); clients.push(this); }
  } })),
});
try {
  assert.equal(await blob.exists("probe"), false);
  const uploaded = await blob.upload("probe", Buffer.from("probe"));
  assert.equal(objects.get("/consumer/probe").toString(), "probe");
  assert.equal(await blob.exists("probe"), true);
  assert.deepEqual(await blob.list(), { keys: ["probe"] });
  await blob.delete(uploaded.url); assert.equal(await blob.exists("probe"), false);
} finally { for (const client of clients) client.destroy(); }

`);
}

export function provePostgresOperationsWithLane(consumer: string, connectionString: string, roleFreeLaneName: string): void {
  consumerNode(consumer, buildAdapterOperations(roleFreeLaneName) + `const operations = postgresOperations(process.argv[2]);
assert.equal(await operations[0](), "service");
assert.equal(await operations[1](), "transaction");
assert.deepEqual(await operations[2](), { pending: ["baseline.sql"], applied: [] });
await operations[3]();
// A selected driver alone cannot enable operator login without its migrated schema.
await assert.rejects(() => operations[4](), error => error.code === "42P01");
assert.equal(await operations[5](), "privacy");
// Default gateway and migration pools have no public shutdown API.
process.exit(0);
`, [connectionString]);
}

/** Runs wholly inside the installed consumer; canonical expectations arrive via a staged JSON file. */
export const PLATFORM_MIGRATION_CONSUMER_PROOF = String.raw`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, unlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createPlatformPostgresMigrationRunner } from "@openlup/platform/migrations";
// Exercise the public installed entry before any catalogue or PostgreSQL work.
assert.throws(() => createPlatformPostgresMigrationRunner({connectionString:"unused"}, {
  get catalog() { throw new Error("catalogue was read before selection admission"); },
  get poolFactory() { throw new Error("pool factory was read before selection admission"); },
}), /platform migration installation is required/);
const [connectionString, generation, roleMode, expectedManifestPath] = process.argv.slice(2);
const canonical = JSON.parse(readFileSync(expectedManifestPath, "utf8"));
const plan = generation === "qualified-v2" ? canonical.qualified : canonical.qualifiedAdmin;
const expected = [plan.baseline, ...plan.forward];
const packageRoot = dirname(dirname(dirname(fileURLToPath(import.meta.resolve("@openlup/platform/migrations")))));
assert(realpathSync(packageRoot).startsWith(process.cwd() + "/node_modules/"));
const projected = JSON.parse(readFileSync(join(packageRoot, "sql/manifest.json"), "utf8"));
assert.deepEqual(projected.catalog, canonical);
for (const entry of projected.migrations) {
  assert.equal(createHash("sha256").update(readFileSync(join(packageRoot,"sql",entry.file))).digest("hex"), entry.sha256);
}
const bootstrap = new pg.Client({ connectionString });
await bootstrap.connect();
const identifier = name => { assert.match(name,/^[a-z_][a-z0-9_]*$/); return '"' + name + '"'; };
const m = "migration_login", r = "runtime_login", s = "restore_login", o = "operator_login";
const admin = generation === "qualified-admin";
const selection = { generation, roleMode, migrationLogin:m, bootstrapLogin:"postgres", runtimeLogin:r, restoreLogin:s,
  ...(admin && roleMode === "operator-provisioned" ? {operatorLogin:o} : {}) };
try {
  assert.equal(Math.trunc(Number((await bootstrap.query("SHOW server_version_num")).rows[0].server_version_num)/10000),16);
  await bootstrap.query("CREATE ROLE migration_login LOGIN " + (admin ? "NOINHERIT NOSUPERUSER " + (roleMode === "installer-managed" ? "CREATEROLE" : "NOCREATEROLE") : "INHERIT SUPERUSER NOCREATEROLE") + " NOCREATEDB NOREPLICATION NOBYPASSRLS");
  await bootstrap.query("ALTER DATABASE postgres OWNER TO migration_login");
  for (const role of [r,s]) await bootstrap.query("CREATE ROLE " + identifier(role) + " LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS");
  const loginUrl = name => { const u = new URL(connectionString); u.username=name; return u.toString(); };
  if (roleMode === "operator-provisioned") {
    if (expected.some(entry => entry.file === "db/platform/migrations/q2_20261123192500_catalog_publication_authority.sql"))
      await bootstrap.query("CREATE ROLE openlup_catalog_publication LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS");
    if (admin) await bootstrap.query("CREATE ROLE operator_login LOGIN NOINHERIT CREATEROLE NOCREATEDB NOSUPERUSER NOREPLICATION NOBYPASSRLS");
    const operator = admin ? new pg.Client({connectionString:loginUrl(o)}) : bootstrap;
    if (admin) await operator.connect();
    try {
      for (const group of ["anon","authenticated","service_role","platform_acquisition_owner","platform_acquisition_runtime","openlup_retained_import_owner"]) {
        await bootstrap.query("CREATE ROLE " + identifier(group) + " NOLOGIN NOINHERIT NOCREATEROLE NOCREATEDB NOSUPERUSER NOREPLICATION NOBYPASSRLS");
        if (admin) {
          await bootstrap.query("GRANT " + identifier(group) + " TO operator_login WITH ADMIN TRUE, INHERIT FALSE, SET FALSE");
          await operator.query("GRANT " + identifier(group) + " TO migration_login WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY operator_login");
        }
        if (["anon","authenticated","service_role","platform_acquisition_runtime"].includes(group))
          await operator.query("GRANT " + identifier(group) + " TO runtime_login WITH ADMIN FALSE, INHERIT " + (group === "service_role" ? "TRUE" : "FALSE") + ", SET TRUE" + (admin ? " GRANTED BY operator_login" : ""));
      }
    } finally { if (admin) await operator.end(); }
  }
  const runner = createPlatformPostgresMigrationRunner({connectionString:loginUrl(m)}, {installation:selection});
  // Asset refusals must occur by canonical name before connecting, even on an installed database.
  const missing = expected.at(-1), path = join(packageRoot,"sql",missing.file.split("/").at(-1));
  const bytes = readFileSync(path);
  try {
    writeFileSync(path,Buffer.concat([bytes,Buffer.from("\n-- tampered\n")]));
    await assert.rejects(runner.status(),error => error.message.includes(missing.file) && error.message.includes("SHA-256 mismatch"));
    unlinkSync(path);
    await assert.rejects(runner.apply(),error => error.message.includes(missing.file) && error.message.includes("missing"));
  } finally { writeFileSync(path,bytes); }
  assert.deepEqual(await runner.status(), {applied:[],pending:expected.map(e=>e.file)});
  assert.deepEqual(await runner.apply(), {applied:expected.map(e=>e.file)});
  assert.deepEqual(await runner.status(), {applied:expected.map(e=>e.file),pending:[]});
  assert.deepEqual((await bootstrap.query("SELECT catalog_path AS file,sha256,position FROM public.platform_schema_migrations ORDER BY position")).rows,
    expected.map((e,i)=>({...e,position:i})));
  assert.deepEqual(await runner.apply(),{applied:[]});
  console.log(JSON.stringify({generation,roleMode,applied:expected.length,hashes:"canonical",rerun:0,assetRefusals:true}));
} finally { await bootstrap.end(); }
// The production runner owns its default pool; this bounded process owns its lifetime.
process.exit(0);
`;

/** Real installed-chain proof: each selection gets a fresh PG16 cluster. */
export function provePackagedPlatformMigrations(consumer: string): void {
  const canonical = readFileSync(join(root, "config/platform-migration-manifest.json"), "utf8");
  // Stage the canonical manifest as a file inside the consumer dir so argv never hits Linux MAX_ARG_STRLEN (E2BIG).
  const expectedManifestPath = join(consumer, "expected-platform-migration-manifest.json");
  writeFileSync(expectedManifestPath, canonical);
  try {
    for (const generation of ["qualified-v2", "qualified-admin"]) for (const mode of ["installer-managed", "operator-provisioned"]) {
      const name = `openlup-packaged-migrations-${randomUUID()}`;
      const docker = (args: string[]) => command("docker", args, root, isolatedConsumerEnv()).trim();
      try {
        docker(["run", ...disposableLabelArgs(), "--detach", "--rm", "--name", name, "--cpus=1", "--memory=512m", "--pids-limit=128", "--tmpfs", "/var/lib/postgresql/data", "--publish", "127.0.0.1::5432", "--env", "POSTGRES_HOST_AUTH_METHOD=trust", pinnedTestPostgresImage()]);
        const port = docker(["port", name, "5432/tcp"]).split(":").at(-1)!;
        const url = `postgresql://postgres@127.0.0.1:${port}/postgres`;
        command(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
          import { waitForPostgresTcpReady } from ${JSON.stringify(pathToFileURL(join(root, "tests/helpers/postgresContainer.ts")).href)};
          if (!await waitForPostgresTcpReady(process.argv[1])) throw new Error("Packaged migration PG16 unavailable");
        `, url], root, isolatedConsumerEnv());
        process.stdout.write(consumerNode(consumer, PLATFORM_MIGRATION_CONSUMER_PROOF, [url, generation, mode, expectedManifestPath]));
      } finally { docker(["rm", "--force", "--volumes", name]); }
    }
  } finally { rmSync(expectedManifestPath, { force: true }); }
}

/** Setup uses the existing canonical runner; subjects resolve only from installed artifacts. */
function proveNativeCommunicationsPostgres(consumer: string, warehouseAdapterEntry: string): void {
  const started = performance.now();
  const name = `openlup-native-proof-${randomUUID()}`;
  const docker = (args: string[]) => command("docker", args, root, isolatedConsumerEnv()).trim();
  try {
    // Complete catalogue fingerprints use the repository harness's PostgreSQL 16 profile.
    docker(["run",...disposableLabelArgs(),"--detach","--rm","--name",name,"--cpus=1","--memory=512m","--pids-limit=128","--tmpfs","/var/lib/postgresql/data","--publish","127.0.0.1::5432","--env","POSTGRES_HOST_AUTH_METHOD=trust",pinnedTestPostgresImage()]);
    const port = docker(["port",name,"5432/tcp"]).split(":").at(-1)!;
    const connectionString = `postgresql://postgres@127.0.0.1:${port}/postgres`;
    // Host TCP readiness, through the same repository harness as the real-PG witness.
    const schemaObservation = JSON.parse(command(process.execPath,["--import",import.meta.resolve("tsx"),"--input-type=module","-e",`
      import { waitForPostgresTcpReady } from ${JSON.stringify(pathToFileURL(join(root,"tests/helpers/postgresContainer.ts")).href)};
      import { createPostgresMigrationRunner } from ${JSON.stringify(pathToFileURL(join(root,"server/adapters/postgres/migrationRunner.ts")).href)};
      import pg from "pg";
      const connectionString=process.argv[1];
      if(!await waitForPostgresTcpReady(connectionString))throw new Error("Native cold PG unavailable");
      const runner=createPostgresMigrationRunner({connectionString});await runner.apply();
      const observed=await runner.status();
      if(observed.pending.length || !observed.applied.length)throw new Error("Incomplete application upgrade schema");
      const client=new pg.Client({connectionString});await client.connect();
      try {
        await client.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES ('b3000000-0000-4000-8000-000000000001','admin@example.invalid')");
        await client.query("INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at) VALUES ('b3000000-0000-4000-8000-000000000001','admin','active','legacy',now())");
        await client.query("INSERT INTO public.platform_communication_operators(principal_id) VALUES ('b3000000-0000-4000-8000-000000000001')");
      } finally {await client.end();}
      process.stdout.write(JSON.stringify({schemaVersion:observed.applied.length}));
      process.exit(0);
    `,connectionString],root,isolatedConsumerEnv()));
    proveApplicationUpgradePostgres(consumer,connectionString,schemaObservation.schemaVersion);
    proveDistributionCliPostgres(consumer,connectionString);
    proveNativeCommunicationsOperations(consumer,connectionString);
    proveOperationsPostgres(consumer,connectionString);
    provePortabilityPostgres(consumer,connectionString);
    provePartnerAcquisitionBindingPostgres(consumer,connectionString);
    proveFulfillmentPostgresWithEntry(consumer,connectionString,warehouseAdapterEntry);
  } finally {docker(["rm","--force",name]);}
  console.log(`Native communications installed proof PASS (PostgreSQL 16, complete canonical catalogue; ${Math.round(performance.now()-started)} ms including setup/cleanup)`);
}

// Like the outbox proof: the explicitly started CI container when CI supplies its identity, otherwise an owned
// labelled container; a unique database either way, and no skip when neither is available.
export function proveDockerPostgres(consumer: string, environment: NodeJS.ProcessEnv, pgIsReadyCommand: string, roleFreeLaneName: string, warehouseAdapterEntry: string): void {
  const service = environment.OPENLUP_PROOF_SERVICE_CONTAINER, servicePort = environment.OPENLUP_PROOF_SERVICE_PORT;
  if (Boolean(service) !== Boolean(servicePort) || (service && (!/^[a-f0-9]{12,64}$/u.test(service) || !/^\d{1,5}$/u.test(servicePort!) || Number(servicePort) < 1 || Number(servicePort) > 65535))) {
    throw new Error("Missing or malformed supplied-container identity");
  }
  const docker = (args: string[]) => command("docker", args, root, isolatedConsumerEnv()).trim();
  const owner = randomUUID(), name = `openlup-platform-proof-${owner}`, database = `openlup_platform_proof_${owner.replaceAll("-", "")}`;
  let container: string | undefined, ownedContainer = false, createdDatabase = false;
  try {
    if (service) {
      // Identity comes from explicit CI service startup, not an ambient port or URL. Require the pinned image.
      const info = JSON.parse(docker(["inspect", service]))[0];
      const image = readCiImage("install-proof-postgres");
      if (info?.Id !== service || ![POSTGRES_PROOF_IMAGE, ...image.sources.map((source: string) => imageReference(image, source))].includes(info?.Config?.Image) || !info?.State?.Running
        || !info?.NetworkSettings?.Ports?.["5432/tcp"]?.some((binding: { HostPort: string }) => binding.HostPort === servicePort)) {
        throw new Error("Supplied PostgreSQL container is not the exact pinned running container/port");
      }
      container = service;
    } else {
      ownedContainer = true;
      container = docker(["run", "--detach", "--rm", "--name", name, "--label", `openlup-proof=${owner}`, "--cpus=1", "--memory=512m", "--pids-limit=128", "--tmpfs", "/var/lib/postgresql/data", "--publish", "127.0.0.1::5432", "--env", "POSTGRES_HOST_AUTH_METHOD=trust", POSTGRES_PROOF_IMAGE]);
    }
    docker(["exec", container, "sh", "-c", pgIsReadyCommand]);
    const port = servicePort ?? docker(["port", container, "5432/tcp"]).split(":").at(-1)!;
    createdDatabase = true; // Only this run's unique name, including a lost CREATE response.
    docker(["exec", container, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE ${database}`]);
    // Roles are cluster-wide; create the three the gateway assumes only when they are absent.
    docker(["exec", container, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-c",
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF; END $$;"]);
    provePostgresOperationsWithLane(consumer, `postgresql://postgres@127.0.0.1:${port}/${database}`, roleFreeLaneName);
    proveCommunicationsPostgres(consumer, `postgresql://postgres@127.0.0.1:${port}/${database}`);
    consumerNode(consumer, buildAdapterOperations(roleFreeLaneName) + `
const operations = postgresOperations(process.argv[2]);
// The appended identity adapters also require their migrated schema.
for (const index of [6, 7, 8, 9, 10]) {
  await assert.rejects(operations[index], error => error.code === "42P01");
}
process.exit(0);
`, [`postgresql://postgres@127.0.0.1:${port}/${database}`]);
    provePackagedPlatformMigrations(consumer);
    proveNativeCommunicationsPostgres(consumer, warehouseAdapterEntry);
    console.log(`Platform PostgreSQL SQL conformance PASS (${service ? "CI container" : "owned container"}, database ${database})`);
  } finally {
    if (service && createdDatabase) docker(["exec", service, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`]);
    if (ownedContainer) docker(["rm", "--force", name]);
  }
}
