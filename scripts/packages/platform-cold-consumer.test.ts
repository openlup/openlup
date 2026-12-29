import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isolatedConsumerEnv } from "./pack-manifest-input.ts";
import { expect, it } from "vitest";
import {
  platformConsumerInstallArgs,
  starterDependencyMatchesPlatform,
  proveCommerceServerConsumer,
  provePortabilityConsumer,
  proveLifecycleConsumer,
  proveCommerceConsumer,
  proveInvoicingConsumer,
  proveSubscriptionsConsumer,
  proveWarehouseAdapterConsumer,
  proveFulfillmentConsumer,
  provePaymentAdapterConsumer,
  provePaymentsConsumer,
  installA1HostBinding,
  proveA1ReferenceBindingConsumer,
  ADAPTER_ENTRIES,
  assertConsumerIsolation,
  assertExportInventory,
  compileConsumer,
  consumerNode,
  NON_ADAPTER_ENTRIES,
  OPTIONAL_PEERS,
  proveAdapterRefusals,
  proveOidcRefusals,
  provePostgresOperations,
  proveNativeCommunicationsOperations,
  proveResendConsumer,
  proveMarketingSyncConsumer,
  proveCommunicationsConsumer,
  catalogMigrationExpectations,
  proveCatalogCompositionConsumer,
  proveCatalogConformanceConsumer,
  runPlatformColdConsumer,
} from "./platform-cold-consumer.ts";
import { createConsumerFixture, createPackedA1Fixture, createTemporaryTracker, packageFixture, root } from "./platformColdConsumerFixture.ts";

const { scratch } = createTemporaryTracker();
const fixture = () => createConsumerFixture(scratch);
it.each([
  { name: "musl refuses glibc", manifest: { libc: ["musl"] }, os: "linux", cpu: "x64", libc: "glibc", matches: false },
  { name: "glibc refuses musl", manifest: { libc: ["glibc"] }, os: "linux", cpu: "arm64", libc: "musl", matches: false },
  { name: "matching native platform", manifest: { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }, os: "linux", cpu: "x64", libc: "glibc", matches: true },
  { name: "Linux refuses Darwin", manifest: { os: ["linux"] }, os: "darwin", cpu: "arm64", matches: false },
  { name: "CPU mismatch", manifest: { cpu: ["x64"] }, os: "linux", cpu: "arm64", libc: "glibc", matches: false },
  { name: "negated OS refuses", manifest: { os: ["!win32"] }, os: "win32", cpu: "x64", matches: false },
  { name: "negated OS permits another", manifest: { os: ["!win32"] }, os: "darwin", cpu: "arm64", matches: true },
  { name: "negative overrides positive", manifest: { os: ["linux", "!linux"] }, os: "linux", cpu: "x64", matches: false },
  { name: "positive choice still required", manifest: { cpu: ["x64", "!ia32"] }, os: "linux", cpu: "arm64", matches: false },
  { name: "negated libc refuses", manifest: { libc: ["!glibc"] }, os: "linux", cpu: "x64", libc: "glibc", matches: false },
  { name: "non-Linux ignores libc", manifest: { libc: ["musl"] }, os: "darwin", cpu: "arm64", matches: true },
  { name: "absent constraints", manifest: {}, os: "linux", cpu: "x64", libc: "glibc", matches: true },
  { name: "any constraint", manifest: { cpu: ["any"] }, os: "linux", cpu: "arm64", matches: true },
  { name: "normalized string constraint", manifest: { os: "linux" }, os: "darwin", cpu: "arm64", matches: false },
])("filters only optional installed manifests: $name", ({ manifest, os, cpu, libc, matches }) => {
  const target = { os, cpu, libc };
  expect(starterDependencyMatchesPlatform(manifest, true, target)).toBe(matches);
  expect(starterDependencyMatchesPlatform(manifest, false, target)).toBe(true);
});

it("applies the three-day release age only to the network install", () => {
  const packages = ["/packs/platform.tgz", "pg@8.21.0"];
  const common = ["--ignore-scripts", "--omit=optional", "--legacy-peer-deps", "--no-audit", "--fund=false", ...packages];
  expect(platformConsumerInstallArgs(packages, true)).toEqual(["install", "--prefer-offline", "--min-release-age=3", ...common]);
  expect(platformConsumerInstallArgs(packages)).toEqual(["install", "--offline", ...common]);
  expect(platformConsumerInstallArgs(packages, false)).toEqual(["install", "--offline", ...common]);
});

it("accepts ordinary confined packages and independently verifies absent peers", () => {
  const consumer = fixture(); assertConsumerIsolation(consumer, root); assertExportInventory(consumer);
  expect(NON_ADAPTER_ENTRIES).toEqual(expect.arrayContaining([
    "channels",
    "channels/contracts",
    "channels/server",
    "invoicing",
    "invoicing/contracts",
    "subscriptions",
    "subscriptions/contracts",
    "subscriptions/retention",
    "fulfillment",
    "fulfillment/contracts",
    "payments",
    "payments/contracts",
    "payments/testing",
    "shipping",
    "shipping/contracts",
  ]));
});
it.each(OPTIONAL_PEERS)("refuses a physically installed optional peer: %s", peer => {
  const consumer = fixture(); mkdirSync(join(consumer, "node_modules", peer), { recursive: true });
  expect(() => assertConsumerIsolation(consumer, root)).toThrow(/physically present/);
});
it("refuses an OpenLup package symlink resolving outside the consumer", () => {
  const consumer = fixture(), outside = scratch(), path = join(consumer, "node_modules/@openlup/core");
  rmSync(path, { recursive: true }); symlinkSync(outside, path, "dir");
  expect(() => assertConsumerIsolation(consumer, root)).toThrow(/confined ordinary directory/);
});
it("refuses export targets that resolve outside an otherwise ordinary OpenLup package", () => {
  const consumer = fixture(), outside = scratch(); writeFileSync(join(outside, "index.js"), "export {};\n");
  const packageRoot = join(consumer, "node_modules/@openlup/core");
  symlinkSync(outside, join(packageRoot, "external"), "dir");
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "@openlup/core", type: "module", exports: { ".": "./external/index.js" } }));
  expect(() => assertConsumerIsolation(consumer, root)).toThrow(/symlink|outside consumer/);
});
it("refuses a nested optional peer even when top-level resolution cannot find it", () => {
  const consumer = fixture(); mkdirSync(join(consumer, "node_modules/zod/node_modules/pg"), { recursive: true });
  expect(() => assertConsumerIsolation(consumer, root)).toThrow(/physically present/);
});
it("refuses ancestor dependencies rather than allowing a host to satisfy the proof", () => {
  const parent = scratch(), consumer = join(parent, "consumer"); mkdirSync(consumer); mkdirSync(join(parent, "node_modules"));
  expect(() => assertConsumerIsolation(consumer, root)).toThrow(/Ancestor node_modules/);
});
it("refuses an unclassified export", () => {
  const consumer = fixture(), path = join(consumer, "node_modules/@openlup/platform/package.json");
  const metadata = JSON.parse(readFileSync(path, "utf8")); metadata.exports["./new-capability"] = "./index.js"; writeFileSync(path, JSON.stringify(metadata));
  expect(() => assertExportInventory(consumer)).toThrow(/inventory needs classification/);
});
const channelEntries = ["channels", "channels/contracts", "channels/server"] as const;
function channelFixture(entries: readonly string[]) {
  const consumer = fixture(), path = join(consumer, "node_modules/@openlup/platform/package.json");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  for (const entry of channelEntries) delete metadata.exports[`./${entry}`];
  for (const entry of entries) metadata.exports[`./${entry}`] = { types: "./channel.d.ts", default: "./channel.js" };
  writeFileSync(path, JSON.stringify(metadata));
  const platform = dirname(path);
  writeFileSync(join(platform, "channel.js"), "export {};\n");
  writeFileSync(join(platform, "channel.d.ts"), "export {};\n");
  const nodeTypes = join(consumer, "node_modules/@types/node"); mkdirSync(nodeTypes, { recursive: true });
  writeFileSync(join(nodeTypes, "index.d.ts"), "export {};\n");
  return consumer;
}
it("refuses absent channel exports after the landing window", () => {
  expect(() => assertExportInventory(channelFixture([]))).toThrow(/inventory needs classification/);
});
it("includes the complete channel group in runtime imports and both declaration modes", () => {
  const consumer = channelFixture(channelEntries), entries = assertExportInventory(consumer);
  expect(entries.filter(entry => channelEntries.includes(entry as typeof channelEntries[number]))).toEqual(channelEntries);
  for (const entry of entries) consumerNode(consumer, `await import("@openlup/platform/${entry}");`);
  expect(() => consumerNode(consumer, 'await import("@openlup/platform/storefront/registry");'))
    .toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED/);
  const compiler = join(root, "node_modules/typescript/bin/tsc");
  compileConsumer(consumer, entries, compiler);
  const platform = join(consumer, "node_modules/@openlup/platform");
  writeFileSync(join(platform, "channel.js"), 'throw new Error("channel initialization refused");\n');
  for (const entry of channelEntries) expect(() => consumerNode(consumer, `await import("@openlup/platform/${entry}");`)).toThrow(/channel initialization refused/);
  writeFileSync(join(platform, "channel.d.ts"), 'import type { Pool } from "pg"; export type Leaked = Pool;\n');
  expect(() => compileConsumer(consumer, entries, compiler)).toThrow(expect.objectContaining({
    status: 2, stdout: expect.stringContaining("error TS2307: Cannot find module 'pg'"),
  }));
}, 45_000);
it.each(channelEntries)("refuses a partial channel group missing %s", missing => {
  expect(() => assertExportInventory(channelFixture(channelEntries.filter(entry => entry !== missing)))).toThrow(/inventory needs classification/);
});
it.each(channelEntries)("refuses a partial channel group containing only %s", entry => {
  expect(() => assertExportInventory(channelFixture([entry]))).toThrow(/inventory needs classification/);
});
it("refuses an unknown export beside the complete channel group", () => {
  expect(() => assertExportInventory(channelFixture([...channelEntries, "channels/unknown"])) ).toThrow(/inventory needs classification/);
});
it("refuses missing artifact environment before creating or installing a consumer", () => {
  expect(() => runPlatformColdConsumer(root, {})).toThrow(/OPENLUP_PACK_MANIFEST/);
});
it("refuses a missing manifest before any consumer installation", () => {
  expect(() => runPlatformColdConsumer(root, { OPENLUP_PACK_MANIFEST: join(scratch(), "missing.json"), OPENLUP_PACK_COMMIT: "a".repeat(40) })).toThrow(/ENOENT/);
});
it("imports in a fresh Node process with an empty environment", () => {
  const consumer = fixture(); expect(consumerNode(consumer, 'import { env } from "node:process"; console.log(JSON.stringify(Object.keys(env).filter(name => name !== "__CF_USER_TEXT_ENCODING"))); await import("@openlup/platform/kernel");').trim()).toBe("[]");
});
it("uses a compact JWS with the configured issuer and an allowed algorithm before proving the missing JWT library refusal", () => {
  const consumer = fixture();
  writeFileSync(join(consumer, "node_modules/@openlup/platform/index.js"), `
import assert from "node:assert/strict";
export const OIDC_FAILURE_CODES = ["OIDC_NATIVE_SESSION_REQUIRED"];
export const deriveOidcPrincipalId = () => "262d8593-5c2f-8ce3-a5f2-de2751bbfe90";
export const createOidcIdentityVerifier = (config, dependencies) => ({ verifyToken: async token => {
  const parts = token.split(".");
  assert.equal(parts.length, 3);
  for (const part of parts) {
    assert(part.length > 0);
    assert.equal(Buffer.from(part, "base64url").toString("base64url"), part);
  }
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert(config.algorithms.includes(header.alg));
  assert.equal(header.kid, "key");
  assert.equal(payload.iss, config.issuer);
  await assert.rejects(dependencies.loadJwt, error => error.code === "ERR_MODULE_NOT_FOUND");
  return { ok: false, code: "OIDC_JWT_LIBRARY_UNAVAILABLE" };
} });
export const createPostgresAccountLinkStore = () => ({
  findAccountByPrincipalId: async () => { throw new Error("OPENLUP_E_PEER_MISSING: pg is required by synthetic capability", { cause: new Error("synthetic missing peer") }); },
  close: async () => {},
});
`);
  proveOidcRefusals(consumer);
});
function refusalFixture(mode: "correct" | "raw" | "wrong-peer" | "no-cause" | "success") {
  const consumer = fixture();
  const manifestPath = join(consumer, "node_modules/@openlup/platform/package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  manifest.exports["./marketing/server/postgres"].default = "./postgres.js";
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(consumer, "node_modules/@openlup/platform/postgres.js"), `
async function fail(peer) {
  if (${JSON.stringify(mode)} === "success") return;
  const cause = Object.assign(new Error("synthetic missing peer"), { code: "ERR_MODULE_NOT_FOUND" });
  const message = ${JSON.stringify(mode)} === "raw" ? "raw module failure" : "OPENLUP_E_PEER_MISSING: " + (${JSON.stringify(mode)} === "wrong-peer" ? "wrong-package" : peer) + " is required by synthetic capability";
  throw new Error(message, ${JSON.stringify(mode)} === "no-cause" ? undefined : { cause });
}
export const createPostgresAcquisitionCasePort = () => ({ activeCount: () => fail("pg"), close: async () => {} });
export const createPostgresAcquisitionEvidencePort = () => ({ listSurveys: () => fail("pg"), close: async () => {} });
export const createPostgresPartnerAcquisitionPort = () => ({ list: () => fail("pg"), close: async () => {} });
`);
  writeFileSync(join(consumer, "node_modules/@openlup/platform/index.js"), `
async function fail(peer) {
  if (${JSON.stringify(mode)} === "success") return;
  const cause = Object.assign(new Error("synthetic missing peer"), { code: "ERR_MODULE_NOT_FOUND" });
  const message = ${JSON.stringify(mode)} === "raw" ? "raw module failure" : "OPENLUP_E_PEER_MISSING: " + (${JSON.stringify(mode)} === "wrong-peer" ? "wrong-package" : peer) + " is required by synthetic capability";
  throw new Error(message, ${JSON.stringify(mode)} === "no-cause" ? undefined : { cause });
}
export const bindBlobPort = () => ({ upload: () => fail("@aws-sdk/client-s3") });
export const createPostgresDataGateway = () => ({ asService: () => fail("pg"), asActor: () => fail("pg") });
export const createPostgresCustomerMePort = () => ({});
export const createPostgresPrivacyStore = () => ({});
export const createPostgresRoleFreeTransactionLane = () => ({ run: () => fail("pg"), close: async () => {} });
export const createPostgresMigrationRunner = () => ({ status: () => fail("pg") });
export const createPostgresOperatorIdentityStore = () => ({ findMembership: () => fail("pg"), close: async () => {} });
export const createPostgresCustomerChallengeStore = () => ({ pruneChallenges: () => fail("pg"), close: async () => {} });
export const createDirectOperatorInvitationStore = () => ({ read: () => fail("pg"), close: async () => {} });
export const createDirectOperatorIdentityDirectory = () => ({ ensurePrincipal: () => fail("pg"), close: async () => {} });
export const createSupabaseIdentityVerifier = client => ({ verifyAccessToken: async token => { const { data } = await client.auth.getUser(token); return { ...data.user, emailVerified: true }; } });
export const createSupabaseAccountLinkStore = client => ({ findAccountByPrincipalId: async id => (await client.from("clients").select("id").eq("id", id).maybeSingle()).data });
export const createPostgresPrivacyUnitOfWork = createPostgresRoleFreeTransactionLane;
export const createManagedPrivacyStore = () => ({ erasureSupported: false });
export const createPersonalDataContributorRegistry = (_, options) => ({ missingContributors: options.requiredContributorIds });
export const privacyExportRequestSchema = { safeParse: () => ({ success: true }) };
export const createOperatorSessionService = () => {};
export const createOperatorAdminAuth = () => {};
export const createOperatorIdentityVerifier = () => {};
export const operatorChallengeRequestSchema = { safeParse: () => ({ success: true }) };
export const operatorSessionSchema = { safeParse: () => ({ success: false }) };
export const createEnvAdvisoryLock = () => ({ tryAcquire: () => fail("pg"), close: async () => {} });
`);
  return consumer;
}
it("accepts explicit missing-peer refusals from every selected adapter", () => {
  proveAdapterRefusals(refusalFixture("correct"));
});
it.each(["raw", "wrong-peer", "no-cause", "success"] as const)("refuses unsound adapter refusal evidence: %s", mode => {
  expect(() => proveAdapterRefusals(refusalFixture(mode))).toThrow();
});
function postgresFixture(mode: "unmigrated" | "operator-success" | "wrong-sqlstate" | "privacy-wrong-result") {
  const consumer = refusalFixture("correct"), path = join(consumer, "node_modules/@openlup/platform/index.js");
  // Retain the import/contract fixtures; replace only the selected database operations.
  const source = readFileSync(path, "utf8").replace(/export const (createPostgres(?:DataGateway|RoleFreeTransactionLane|MigrationRunner|OperatorIdentityStore|PrivacyUnitOfWork)|createEnvAdvisoryLock) = [^\n]+\n/gu, "");
  writeFileSync(path, source + `
export const createPostgresDataGateway = () => ({ asService: async work => work() });
export const createPostgresRoleFreeTransactionLane = () => ({ run: async work => work(), close: async () => {} });
export const createPostgresMigrationRunner = () => ({ status: async () => ({ pending: ["baseline.sql"], applied: [] }) });
export const createEnvAdvisoryLock = () => ({ tryAcquire: async () => true, release: async () => {}, close: async () => {} });
export const createPostgresOperatorIdentityStore = () => ({ findMembership: async () => {
  if (${JSON.stringify(mode)} === "operator-success") return null;
  throw Object.assign(new Error("synthetic missing relation"), { code: ${JSON.stringify(mode === "wrong-sqlstate" ? "42501" : "42P01")} });
}, close: async () => {} });
export const createPostgresPrivacyUnitOfWork = () => ({ run: async work => ${mode === "privacy-wrong-result" ? '"wrong"' : "work()"}, close: async () => {} });
`);
  return consumer;
}
it("proves operator schema refusal and a successful privacy transaction independently", () => {
  provePostgresOperations(postgresFixture("unmigrated"), "postgresql://unused.invalid/consumer");
});
it.each(["operator-success", "wrong-sqlstate", "privacy-wrong-result"] as const)("refuses unsound database operation evidence: %s", mode => {
  expect(() => provePostgresOperations(postgresFixture(mode), "postgresql://unused.invalid/consumer")).toThrow();
});
it("compiles actual declarations in both modes and refuses leaked peer types", () => {
  const consumer = fixture(), compiler = join(root, "node_modules/typescript/bin/tsc");
  // Tooling declarations are explicit fixtures; no ancestor node_modules is searched.
  const nodeTypes = join(consumer, "node_modules/@types/node"); mkdirSync(nodeTypes, { recursive: true });
  writeFileSync(join(nodeTypes, "index.d.ts"), "export {};\n");
  compileConsumer(consumer, NON_ADAPTER_ENTRIES, compiler);
  const contracts = join(consumer, "node_modules/@openlup/platform/lifecycle/storefrontContracts.d.ts");
  renameSync(contracts, `${contracts}.missing`);
  try {
    expect(() => compileConsumer(consumer, NON_ADAPTER_ENTRIES, compiler)).toThrow(expect.objectContaining({
      status: 2, stdout: expect.stringMatching(/Could not find a declaration file for module '\.\/storefrontContracts\.js'/),
    }));
  } finally {
    renameSync(`${contracts}.missing`, contracts);
  }
  const declaration = join(consumer, "node_modules/@openlup/platform/index.d.ts");
  writeFileSync(declaration, readFileSync(declaration, "utf8") + 'import type { Pool } from "pg"; export type Leaked = Pool;\n');
  expect(() => compileConsumer(consumer, NON_ADAPTER_ENTRIES, compiler)).toThrow(expect.objectContaining({
    status: 2, stdout: expect.stringContaining("error TS2307: Cannot find module 'pg'"),
  }));
}, 35_000);
it("refuses a runtime import that throws even if its declaration exists", () => {
  const consumer = fixture(); writeFileSync(join(consumer, "node_modules/@openlup/platform/index.js"), 'throw new Error("synthetic provider initialization");');
  expect(() => consumerNode(consumer, 'await import("@openlup/platform/identity");')).toThrow(/synthetic provider initialization/);
});
it("the source-checkout wrapper invokes the cold proof and preserves its refusal", () => {
  const wrapper = join(root, "packages/platform/scripts/consumer-proof.ts");
  expect(() => execFileSync(process.execPath, ["--experimental-strip-types", wrapper], { cwd: root, env: {}, stdio: "pipe" })).toThrow(/OPENLUP_PACK_MANIFEST/);
});

it("classifies the browser identity entry separately from the mixed server adapter entry", () => {
  expect(ADAPTER_ENTRIES).toContain("catalog");
  expect(NON_ADAPTER_ENTRIES).not.toContain("catalog");
  expect(NON_ADAPTER_ENTRIES).toContain("catalog/contracts");
  expect(ADAPTER_ENTRIES).toContain("communications");
  expect(NON_ADAPTER_ENTRIES).toContain("communications/contracts");
  expect(ADAPTER_ENTRIES).toContain("identity");
  expect(NON_ADAPTER_ENTRIES).toContain("identity/contracts");
  expect(NON_ADAPTER_ENTRIES).toContain("pricing");
  expect(NON_ADAPTER_ENTRIES).toContain("pricing/contracts");
  expect(NON_ADAPTER_ENTRIES).toContain("marketing/server");
  expect(ADAPTER_ENTRIES).not.toContain("marketing/server");
  expect(ADAPTER_ENTRIES).toContain("marketing/server/postgres");
  expect(NON_ADAPTER_ENTRIES).not.toContain("marketing/server/postgres");
});

it.each(["createPostgresCustomerChallengeStore", "createDirectOperatorInvitationStore", "createDirectOperatorIdentityDirectory"])("requires a refusal from identity adapter %s", name => {
  const consumer = refusalFixture("correct"), path = join(consumer, "node_modules/@openlup/platform/index.js");
  const source = readFileSync(path, "utf8");
  writeFileSync(path, source.replace(new RegExp("export const " + name + " = [^\\n]+"), "export const " + name + " = () => ({ pruneChallenges: async () => null, read: async () => null, ensurePrincipal: async () => null, close: async () => {} });"));
  expect(() => proveAdapterRefusals(consumer)).toThrow();
});
it("refuses an eager identity driver import while optional peers are absent", () => {
  const consumer = refusalFixture("correct"), path = join(consumer, "node_modules/@openlup/platform/index.js");
  writeFileSync(path, 'import "pg";\n' + readFileSync(path, "utf8"));
  expect(() => proveAdapterRefusals(consumer)).toThrow(/pg/);
});

it("the SDK-absent phase admits only the five supplied packages, including nested dependencies", () => {
  for (const suffix of ["unselected-sdk", "zod/node_modules/unselected-sdk"]) {
    const consumer = fixture(); mkdirSync(join(consumer, "node_modules", suffix), { recursive: true });
    expect(() => assertConsumerIsolation(consumer, root)).toThrow(/Unexpected cold dependency/);
  }
});

function nativeCommunicationsFixture(mode: "correct" | "no-op" | "wrong-token" | "false-delivery" | "second-executor") {
  const consumer=fixture();
  writeFileSync(join(consumer,"node_modules/@openlup/platform/index.js"), `
const mode=${JSON.stringify(mode)};
let queued={},observed=mode==="false-delivery"?"delivered":null,settled=false,recipient=null;
export const createPostgresDeliveryReconciliationPort=()=>({
 registerNetworkTarget:async input=>{if(input.evidence!=="network_accepted")throw Error("capture refused");observed=mode==="false-delivery"?"delivered":null;return {id:"send"};},
 findFrozenSends:async()=>mode==="no-op"?[]:[{id:"send",messageId:"network:cold"}],
 findByMessageId:async()=>({id:"send"}),listEvidence:async()=>[{id:"send"}],
 readEvidence:async()=>({observedState:observed}),applyPolledEvent:async()=>{observed="delivered";},close:async()=>{},
});
export const createPostgresCommunicationSyncStore=()=>({
 registerWork:async input=>{queued=input;settled=false;return {id:"work"};},claimBatch:async()=>settled&&mode!=="second-executor"?[]:[{...queued,id:"work",claimToken:"current",payload:{},attemptCount:0}],
 markSent:async input=>{if(mode==="wrong-token")return true;if(settled||input.claimToken!=="current")return false;settled=true;return true;},close:async()=>{},
});
export const createPostgresNotificationRecipientsPort=()=>({
 createNotificationRecipient:async input=>{recipient={...input,id:"recipient"};},listNotificationRecipients:async()=>({recipients:recipient?[recipient]:[]}),
 updateNotificationRecipient:async input=>{recipient.active=input.active;},deleteNotificationRecipient:async()=>{recipient=null;},close:async()=>{},
});
const admitted=new WeakSet();
export const guardEmailTransport=transport=>admitted.has(transport)?transport:{send:async()=>({outcome:{ok:false}})};
export const createGuardedEmailTransport=input=>{const transport={send:async message=>{const context=await input.policy(message.to);const result=await input.send({...message,to:context.recipient},context);return {...result,outcome:{...result.outcome,egressMode:context.mode}};}};admitted.add(transport);return transport;};
export const createInMemoryEmailTransport=()=>({send:async()=>({outcome:{ok:true}})});
export const runCommunicationSyncDispatch=async({store,provider})=>{const events=await store.claimBatch({});for(const event of events){await provider.sync(event);await store.markSent({eventId:event.id,claimToken:event.claimToken,providerKind:provider.providerKind});}return {sent:events.length,checked:events.length};};
export const createPostgresConsentEvaluator=()=>({evaluate:async()=>({allowed:false,decisionId:"decision"}),guarantees:{managedFrequencyCaps:false,legacyContactTouching:false,sendTimeFence:false},close:async()=>{}});
`);
  return consumer;
}
it("admits a complete native operations transcript through the installed-consumer witness",()=>{
  proveNativeCommunicationsOperations(nativeCommunicationsFixture("correct"),"postgresql://unused.invalid/synthetic");
});
it.each(["no-op","wrong-token","false-delivery","second-executor"] as const)("turns the native operations witness red for %s",mode=>{
  expect(()=>proveNativeCommunicationsOperations(nativeCommunicationsFixture(mode),"postgresql://unused.invalid/synthetic")).toThrow();
});
it("requires native scoped lookup and bounded evidence rather than accepting an unrelated installed store",()=>{
 const consumer=nativeCommunicationsFixture("correct");
 const path=join(consumer,"node_modules/@openlup/platform/index.js");
 writeFileSync(path,readFileSync(path,"utf8").replace("findByMessageId:async()=>({id:\"send\"}),", ""));
 // This deliberately incompatible candidate has no composed lookup.
 expect(()=>proveNativeCommunicationsOperations(consumer,"postgresql://unused.invalid/synthetic")).toThrow();
 expect(readFileSync(path,"utf8")).not.toContain("findByMessageId");
});

function resendFixture(mode: "correct" | "extra-export" | "raw-bypass") {
  const consumer = fixture(), packageRoot = join(consumer, "node_modules/@openlup/platform");
  const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  metadata.exports["./communications/resend"] = "./communications/resend/index.js";
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify(metadata));
  mkdirSync(join(packageRoot, "communications/resend"), { recursive: true });
  for (const path of ["resend/index.js", "emailTransport.js", "emailEgress.js", "emailObservation.js", "deliveryReconciliation.js"]) {
    copyFileSync(join(root, "packages/platform/dist/communications", path), join(packageRoot, "communications", path));
  }
  const path = join(packageRoot, "communications/resend/index.js");
  if (mode === "extra-export") writeFileSync(path, readFileSync(path, "utf8") + "\nexport const unexpected = true;\n");
  if (mode === "raw-bypass") {
    const source = readFileSync(path, "utf8");
    const changed = source.replace("return createGuardedEmailTransport({", "return ({").replace("policy: input.policy,", "")
      .replace("send: (message, context) => postResendEmail(message, context,",
        'send: message => postResendEmail(message, { mode: "sandbox_direct", reason: "synthetic_bypass", recipient: message.to, intendedRecipient: message.to, credential: "synthetic-bypass", environmentTag: "non_production" },');
    expect(changed).not.toBe(source); writeFileSync(path, changed);
  }
  return consumer;
}
function marketingFixture(mode: "correct" | "extra-export" | "unverified") {
  const consumer = fixture(), packageRoot = join(consumer, "node_modules/@openlup/platform");
  const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  metadata.exports["./communications/klaviyo"] = "./communications/klaviyo/index.js";
  writeFileSync(join(packageRoot, "package.json"), JSON.stringify(metadata));
  const entry = "communications/klaviyo";
  cpSync(join(root, "packages/platform/dist", entry), join(packageRoot, entry), { recursive: true });
  copyFileSync(join(root, "packages/platform/dist/communications/ecommerceEvents.js"), join(packageRoot, "communications/ecommerceEvents.js"));
  cpSync(join(root, "node_modules/zod"), join(consumer, "node_modules/zod"), { recursive: true });
  const path = join(packageRoot, entry, "index.js");
  if (mode === "extra-export") writeFileSync(path, readFileSync(path, "utf8") + "\nexport const unexpected = true;\n");
  if (mode === "unverified") writeFileSync(path, readFileSync(path, "utf8").replace('state: "verification_pending"', 'state: "supported"'));
  return consumer;
}
it("proves the installed Resend surface with no SDK/optional peers and only injected IO", () => {
  const consumer = resendFixture("correct"); assertConsumerIsolation(consumer, root); proveResendConsumer(consumer);
  const marketing = marketingFixture("correct"); assertConsumerIsolation(marketing, root); proveMarketingSyncConsumer(marketing);
});
it("refuses extra exports and raw bypass in the installed Resend adapter", () => {
  for (const mode of ["extra-export", "unverified"] as const) {
    expect(() => proveMarketingSyncConsumer(marketingFixture(mode)), `P2 installed ${mode}`)
      .toThrow(mode === "extra-export" ? /P2 packed\/built export parity/ : /P2 installed pending account evidence/);
  }
  for (const mode of ["extra-export", "raw-bypass"] as const) {
    expect(() => proveResendConsumer(resendFixture(mode)), `I02 ${mode}: named invariant assertion`)
      .toThrow(mode === "raw-bypass" ? /AssertionError.*I02 blocked\/drop zero POST/s : /AssertionError.*I02 packed\/built export parity/s);
  }
});

const pristinePackedA1Fixture = createPackedA1Fixture();
it("resolves the v2 structural money schemas only through the packed pricing server entry", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as pricing from "@openlup/platform/pricing";
import * as contracts from "@openlup/platform/pricing/contracts";
import * as browser from "@openlup/platform/pricing/browser";
assert.deepEqual(Object.keys(pricing).filter(key => key.startsWith("commerceMoneyV2")).sort(), [
  "commerceMoneyV2CurrencySchema", "commerceMoneyV2DeliveryBucketSchema", "commerceMoneyV2DigestSchema",
  "commerceMoneyV2FactsSchema", "commerceMoneyV2FeeLineSchema", "commerceMoneyV2LineSchema",
  "commerceMoneyV2MinorSchema", "commerceMoneyV2PriceSchema", "commerceMoneyV2PromotionEngineSchema",
  "commerceMoneyV2ReferenceSchema", "commerceMoneyV2TaxEvidenceShape", "commerceMoneyV2UuidSchema",
]);
for (const key of Object.keys(pricing).filter(key => key.startsWith("commerceMoneyV2"))) {
  assert.equal(key in contracts || key in browser, false);
}
assert.equal(pricing.commerceMoneyV2FactsSchema.shape.destination.safeParse({ schemaVersion: 2 }).success, false);
`);
});

it("checks the packed inert catalogue skeleton and reports unavailable content evidence", () => {
  proveCatalogConformanceConsumer(pristinePackedA1Fixture());
});

const descriptorPath = "packages/platform/src/catalog/sql.ts";
const selectedPath = "db/platform/migrations/20260102000000_selected.sql";
const selectedDigest = "a".repeat(64);
const descriptorManifest = {
  baseline: { file: "db/platform/migrations/00000000000000_platform_baseline.sql", sha256: "b".repeat(64) },
  forward: [{ file: selectedPath, sha256: selectedDigest }],
};
const descriptorEntry = JSON.stringify({ catalogPath: selectedPath, position: 1, sha256: selectedDigest });
const descriptorSelection = `export const CATALOG_MIGRATIONS = [${descriptorEntry}] as const;`;

it.each([
  ["position disagrees", descriptorSelection.replace('"position":1', '"position":9'), `${selectedPath} position differs from the canonical manifest. Set position to 1`],
  ["digest disagrees", descriptorSelection.replace(selectedDigest, "0".repeat(64)), `${selectedPath} sha256 differs from the canonical manifest. Set sha256 to ${selectedDigest}`],
  ["invalid syntax", descriptorSelection + " const = ;", "does not evaluate:"],
  ["missing array", "export const CATALOG_MIGRATIONS = {};", "does not evaluate: export CATALOG_MIGRATIONS as an array"],
  ["extra comma", `export const CATALOG_MIGRATIONS = [${descriptorEntry},,];`, "does not evaluate: CATALOG_MIGRATIONS[1] must be an object with a string catalogPath, a numeric position and a string sha256. To fix it, remove the extra comma or restore the entry"],
  ["commented-out selection", `export const CATALOG_MIGRATIONS = [/* ${descriptorEntry} */];`, "empty CATALOG_MIGRATIONS selection. Restore at least one migration entry"],
  ["duplicate path", `export const CATALOG_MIGRATIONS = [${descriptorEntry},${descriptorEntry}];`, `duplicate path ${selectedPath}. Remove the repeated entry`],
  ["unmanifested path", descriptorSelection.replace("selected.sql", "unknown.sql"), `${selectedPath.replace("selected.sql", "unknown.sql")} is absent from the canonical manifest. Select a path from config/platform-migration-manifest.json`],
  ["unsupported import", 'import "node:path";\n' + descriptorSelection, "does not evaluate: unsupported import node:path. Extend the catalogue descriptor stub map"],
])("refuses the committed catalogue descriptor when %s", (_name, descriptor, diagnostic) => {
  const separator = diagnostic.startsWith("does not evaluate:") ? " " : ": ";
  expect(() => catalogMigrationExpectations(descriptor, descriptorManifest))
    .toThrow(`committed ${descriptorPath}${separator}${diagnostic}`);
});

it("evaluates the selected getter against the exact manifest tuple and ignores commented entries", () => {
  const descriptor = `import { packagedPlatformMigrationPosition } from "../migrations/index.js";
export const CATALOG_MIGRATIONS = [
  // ${descriptorEntry},
  { catalogPath: "${selectedPath}", sha256: "${selectedDigest}", get position() { return packagedPlatformMigrationPosition(this.catalogPath, this.sha256); } },
] as const;`;
  expect(catalogMigrationExpectations(descriptor, descriptorManifest)).toEqual([
    { catalogPath: selectedPath, position: 1, sha256: selectedDigest },
  ]);
  expect(() => catalogMigrationExpectations(descriptor.replaceAll(selectedDigest, "0".repeat(64)), descriptorManifest))
    .toThrow(`committed ${descriptorPath} does not evaluate: no canonical path and SHA-256 match for ${selectedPath}`);
});

it.each([
  ["missing", "CATALOG_MIGRATIONS.pop();"],
  // The added descriptor must leave the import-time manifest probe untouched.
  ["extra", "CATALOG_MIGRATIONS.push({ ...CATALOG_MIGRATIONS[0], position: Number.MAX_SAFE_INTEGER });"],
  ["reordered", "CATALOG_MIGRATIONS.reverse();"],
  ["catalogPath getter masks wrong position", `
const unit = CATALOG_MIGRATIONS[0];
const { catalogPath, position } = unit;
unit.position = 999;
Object.defineProperty(unit, "catalogPath", { get() { unit.position = position; return catalogPath; } });
`],
])("refuses packed catalogue migrations differing from the committed canonical manifest: %s", (_name, mutation) => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/catalog/sql.js");
  const original = readFileSync(path, "utf8");
  proveCatalogCompositionConsumer(consumer);
  try {
    writeFileSync(path, original + "\n" + mutation);
    expect(() => proveCatalogCompositionConsumer(consumer)).toThrow(/installed catalogue migrations differ from the committed canonical manifest/);
  } finally { writeFileSync(path, original); }
});

it.each([
  ["sync", 'import { readFileSync } from "node:fs"; readFileSync(new URL("../../sql/manifest.json", import.meta.url));'],
  ["promises", 'import { readFile } from "node:fs/promises"; await readFile(new URL("../../sql/manifest.json", import.meta.url));'],
])("refuses an import-time packaged SQL manifest read via %s", (_name, mutation) => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/catalog/index.js");
  const manifestPath = join(consumer, "node_modules/@openlup/platform/sql/manifest.json");
  const original = readFileSync(path, "utf8");
  const manifest = readFileSync(manifestPath);
  try {
    writeFileSync(path, original + "\n" + mutation);
    expect(() => proveCatalogCompositionConsumer(consumer)).toThrow(/presence-only import failed without the packaged SQL manifest/);
    expect(readFileSync(manifestPath)).toEqual(manifest);
  } finally { writeFileSync(path, original); }
});

it.each([
  ["wrong position only with manifest present", "if (manifestPresent) migrations[0].position = 999;", /installed catalogue migrations differ from the committed canonical manifest[\s\S]*\+ +999,/u],
  ["different wrong positions with and without manifest", "migrations[0].position = manifestPresent ? 999 : 998;", /installed catalogue migrations differ from the committed canonical manifest[\s\S]*\+ +999,/u],
  ["initialization throws only with manifest present", 'if (manifestPresent) throw new Error("synthetic present-manifest initialization failed");', /Error: synthetic present-manifest initialization failed/u],
])("checks normal packed catalogue initialization in a fresh process: %s", (_name, mutation, diagnostic) => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/catalog/index.js");
  const original = readFileSync(path, "utf8");
  try {
    writeFileSync(path, original + `
import { existsSync } from "node:fs";
import { CATALOG_MIGRATIONS as migrations } from "./sql.js";
const manifestPresent = existsSync(new URL("../../sql/manifest.json", import.meta.url));
${mutation}
`);
    expect(() => proveCatalogCompositionConsumer(consumer)).toThrow(diagnostic);
  } finally { writeFileSync(path, original); }
});

it.each(["literal", "getter"] as const)("refuses stale packed SQL with a matching SHA-256 %s", digestKind => {
  const consumer = pristinePackedA1Fixture();
  const platform = join(consumer, "node_modules/@openlup/platform");
  const descriptor = join(platform, "dist/catalog/sql.js");
  const sql = join(platform, "sql/20260807140000_read_parity_catalog.sql");
  const originalDescriptor = readFileSync(descriptor, "utf8");
  const originalSql = readFileSync(sql, "utf8");
  const staleSql = originalSql + "\n-- Different packed bytes\n";
  const staleDigest = createHash("sha256").update(staleSql).digest("hex");
  const mutation = digestKind === "literal" ? `CATALOG_MIGRATIONS[0].sha256 = "${staleDigest}";` : `
const unit = CATALOG_MIGRATIONS[0];
const canonicalDigest = unit.sha256;
let reads = 0;
Object.defineProperty(unit, "sha256", { get() { return reads++ === 0 ? canonicalDigest : "${staleDigest}"; } });
`;
  const diagnostic = digestKind === "literal"
    ? /installed catalogue migrations differ from the committed canonical manifest/u
    : /Expected values to be strictly equal:/u;
  try {
    writeFileSync(sql, staleSql);
    writeFileSync(descriptor, originalDescriptor + "\n" + mutation);
    expect(() => proveCatalogCompositionConsumer(consumer)).toThrow(diagnostic);
  } finally {
    writeFileSync(descriptor, originalDescriptor);
    writeFileSync(sql, originalSql);
  }
});

it("refuses a missing catalogue read port before a lazy catalogPath getter fills the cache", () => {
  const consumer = pristinePackedA1Fixture();
  const dist = join(consumer, "node_modules/@openlup/platform/dist");
  const descriptor = join(dist, "catalog/sql.js");
  const composer = join(dist, "composition/catalogContribution.js");
  const originalDescriptor = readFileSync(descriptor, "utf8");
  const originalComposer = readFileSync(composer, "utf8");
  const mutant = originalComposer.replace("return { contributions, ports, routes };",
    'if (cachedCatalogPath === undefined) delete ports["@openlup/platform/catalog:read"];\n    return { contributions, ports, routes };');
  expect(mutant).not.toBe(originalComposer);
  try {
    writeFileSync(descriptor, originalDescriptor + `
export let cachedCatalogPath;
const unit = CATALOG_MIGRATIONS[0], catalogPath = unit.catalogPath;
Object.defineProperty(unit, "catalogPath", { get() { return cachedCatalogPath ??= catalogPath; } });
`);
    writeFileSync(composer, 'import { cachedCatalogPath } from "../catalog/sql.js";\n' + mutant);
    expect(() => proveCatalogCompositionConsumer(consumer)).toThrow(/Expected values to be strictly equal:[\s\S]*\+ undefined\s*\n- \[AsyncFunction: getSkuEnvelope\]/u);
  } finally {
    writeFileSync(descriptor, originalDescriptor);
    writeFileSync(composer, originalComposer);
  }
});

it("proves installed portability copy/resume and rejects a copy that skips byte publication", () => {
  const consumer = pristinePackedA1Fixture(); assertConsumerIsolation(consumer, root);
  provePortabilityConsumer(consumer);
  const path = join(consumer, "node_modules/@openlup/platform/dist/portability/objects.js");
  const original = readFileSync(path, "utf8");
  const mutant = original.replace("export async function copyTransferObjects(input) {", "export async function copyTransferObjects(input) { return {copied:0,replayed:0,verifiedKeys:[]};");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => provePortabilityConsumer(consumer)).toThrow(/installed byte copy must reach verified checkpoint/);
  } finally { writeFileSync(path, original); }
});
it("rejects a checkout declaration and lifecycle runtime from different packages", () => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/lifecycle/index.d.ts");
  const original = readFileSync(path, "utf8");
  const other = original.includes("checkoutGoalSchema")
    ? original.replaceAll("checkoutGoalSchema", "otherSchema")
    : original + "\nexport declare const checkoutGoalSchema: unknown;\n";
  try {
    writeFileSync(path, other);
    expect(() => proveLifecycleConsumer(consumer)).toThrow(/installed lifecycle exports/);
  } finally { writeFileSync(path, original); }
});
it.each(["alias", "suffix", "type-only"])("rejects a lifecycle declaration missing a named value (%s)", mutation => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/lifecycle/index.d.ts");
  const original = readFileSync(path, "utf8");
  const name = original.includes("checkoutGoalSchema") ? "checkoutGoalSchema" : "verifyApp";
  const replacement = mutation === "alias" ? `${name} as otherSchema` : mutation === "suffix" ? `${name}V2` : `type ${name}`;
  const changed = original.replace(name, replacement);
  expect(changed).not.toBe(original);
  try {
    writeFileSync(path, changed);
    expect(() => proveLifecycleConsumer(consumer)).toThrow(/installed lifecycle exports/);
  } finally { writeFileSync(path, original); }
});
it("rejects an undeclared lifecycle runtime export even with a complete type entry", () => {
  const consumer = pristinePackedA1Fixture();
  const path = join(consumer, "node_modules/@openlup/platform/dist/lifecycle/index.js");
  const original = readFileSync(path, "utf8");
  try {
    writeFileSync(path, original + "\nexport const unreviewedCheckout = true;\n");
    expect(() => proveLifecycleConsumer(consumer)).toThrow(/installed lifecycle exports must match the declared API/);
  } finally { writeFileSync(path, original); }
});
it("proves installed app-file upgrade and refuses a no-op apply implementation", () => {
  const consumer = pristinePackedA1Fixture(); assertConsumerIsolation(consumer, root);
  proveLifecycleConsumer(consumer);
  const path = join(consumer, "node_modules/@openlup/platform/dist/lifecycle/appUpgrade.js");
  const original = readFileSync(path, "utf8");
  const mutant = original.replace("export async function applyAppUpgrade(input) {", "export async function applyAppUpgrade(input) { return {plan:await planAppUpgrade(input),applied:[]};");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => proveLifecycleConsumer(consumer)).toThrow();
  } finally { writeFileSync(path, original); }
});
it("refuses an installed legacy-role observer that admits a superuser blocker", () => {
  const consumer = pristinePackedA1Fixture(); assertConsumerIsolation(consumer, root);
  const path = join(consumer, "node_modules/@openlup/platform/dist/lifecycle/postgresInstallQualification.js");
  const original = readFileSync(path, "utf8");
  const mutant = original.replace("rolePrerequisitesMet: blockers.length === 0", "rolePrerequisitesMet: true");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => proveLifecycleConsumer(consumer)).toThrow(/installed role observation must retain superuser refusal/);
  } finally { writeFileSync(path, original); }
});
it("P3 case 7: actual host binding resolves packed subpaths with no SDK, peers or checkout fallback", () => {
  const consumer = pristinePackedA1Fixture(); assertConsumerIsolation(consumer, root);
  proveA1ReferenceBindingConsumer(consumer, "imports");
  const metadataPath = join(consumer, "node_modules/@openlup/platform/package.json");
  const metadataSource = readFileSync(metadataPath, "utf8");
  for (const entry of ADAPTER_ENTRIES.filter(entry => entry.startsWith("communications/"))) {
    const metadata = JSON.parse(metadataSource); delete metadata.exports["./" + entry];
    try {
      writeFileSync(metadataPath, JSON.stringify(metadata));
      expect(() => proveA1ReferenceBindingConsumer(consumer, "imports"), `P3 missing packed ${entry}`).toThrow(/ERR_PACKAGE_PATH_NOT_EXPORTED/);
    } finally { writeFileSync(metadataPath, metadataSource); }
  }
  const bindingPath = join(consumer, "server/runtime/communications/a1ReferenceBinding.js"), source = readFileSync(bindingPath, "utf8");
  try {
    writeFileSync(bindingPath, source.replace('"@openlup/platform/communications"', JSON.stringify(pathToFileURL(join(root, "packages/platform/dist/communications/index.js")).href)));
    expect(() => proveA1ReferenceBindingConsumer(consumer, "imports")).toThrow(/P3 checkout fallback/);
  } finally { writeFileSync(bindingPath, source); }
  proveA1ReferenceBindingConsumer(consumer, "imports");
});
it("P3 case 8: exact callable selection leaves no default work and uses one existing executor", () => {
  const consumer = pristinePackedA1Fixture(); assertConsumerIsolation(consumer, root);
  proveA1ReferenceBindingConsumer(consumer, "selection");
  const path = join(consumer, "server/runtime/communications/a1ReferenceBinding.js"), source = readFileSync(path, "utf8");
  for (const [before, after, diagnostic] of [
    ['selected?.routes ?? []', 'selected?.routes ?? [{ id: "/unselected", handle: ports.webhook }]', /P3 empty default routes/],
    ['sender.send = guard(sender.send);', 'const originalSend = sender.send; sender.send = guard(async message => { await originalSend(message); return originalSend(message); });', /P3 single sender/],
  ] as const) {
    const changed = source.replace(before, after); expect(changed).not.toBe(source);
    try { writeFileSync(path, changed); expect(() => proveA1ReferenceBindingConsumer(consumer, "selection")).toThrow(diagnostic); }
    finally { writeFileSync(path, source); }
  }
  proveA1ReferenceBindingConsumer(consumer, "selection");
});
// Inventory reference compatibility remains in the repository consumer proof.
import { expectTypeOf } from "vitest";
import { z } from "zod";
import { createInventorySubscriptionForecastResponseSchema, InventoryConflictError, InventoryPersistenceError } from "@openlup/platform/inventory";
import type * as Dto from "@openlup/platform/inventory/contracts";
import * as reference from "../../src/domains/inventory/contracts.js";
import * as referencePorts from "../../src/domains/inventory/ports.js";

const inventoryForecastFixture = {
  contractVersion: "inventory.v0",
  generatedAt: "2026-01-01T00:00:00Z",
  stockMasterProvider: "source-x",
  horizonDays: 60,
  protectionDays: 45,
  skus: [],
  totals: {
    activeSubscriptionCount: 0,
    excludedSubscriptionCount: 0,
    missingProviderStockSkuCount: 0,
    staleProviderStockSkuCount: 0,
    horizonShortageSkuCount: 0,
    protectionShortageSkuCount: 0,
    shortageSkuCount: 0,
    recommendedProductionQty: 0,
  },
};

  it("keeps DTO assignability and compatibility error identities", () => {
    expectTypeOf<Dto.InventoryReservationStatus>().toEqualTypeOf<reference.InventoryReservationStatus>();
    expectTypeOf<Dto.AdminInventoryStockRequest>().toEqualTypeOf<reference.AdminInventoryStockRequest>();
    expectTypeOf<Dto.AdminInventoryReservationsRequest>().toEqualTypeOf<reference.AdminInventoryReservationsRequest>();
    expectTypeOf<Dto.AdminInventoryStockAdjustmentRequest>().toEqualTypeOf<reference.AdminInventoryStockAdjustmentRequest>();
    expectTypeOf<Dto.AdminInventorySubscriptionForecastRequest>().toEqualTypeOf<reference.AdminInventorySubscriptionForecastRequest>();
    expectTypeOf<Dto.InventoryStockListResponse>().toEqualTypeOf<reference.InventoryStockListResponse>();
    expectTypeOf<Dto.InventoryReservationsListResponse>().toEqualTypeOf<reference.InventoryReservationsListResponse>();
    expectTypeOf<Dto.InventoryStockAdjustmentResponse>().toEqualTypeOf<reference.InventoryStockAdjustmentResponse>();
    expectTypeOf<Omit<Dto.InventorySubscriptionForecastResponse, "stockMasterProvider">>().toEqualTypeOf<Omit<reference.InventorySubscriptionForecastResponse, "stockMasterProvider">>();
    expectTypeOf<Dto.InventorySubscriptionForecastResponse["stockMasterProvider"]>().toEqualTypeOf<string>();
    expectTypeOf<Dto.InventorySubscriptionForecastSku>().toEqualTypeOf<reference.InventorySubscriptionForecastSku>();
    expectTypeOf<Dto.InventoryForecastDemandLine>().toEqualTypeOf<reference.InventoryForecastDemandLine>();
    expectTypeOf<Dto.InventoryForecastSupplyLine>().toEqualTypeOf<reference.InventoryForecastSupplyLine>();
    expectTypeOf<Dto.InventoryForecastResponse>().toEqualTypeOf<reference.InventoryForecastResponse>();
    expect(InventoryConflictError).toBe(referencePorts.InventoryConflictError);
    expect(InventoryPersistenceError).toBe(referencePorts.InventoryPersistenceError);
    expect(new InventoryConflictError().message).toBe("Inventory conflict");
    expect(new InventoryPersistenceError().message).toBe("Inventory persistence failed");
  });

  it("preserves fixed reference forecast wire bytes and refuses a substituted provider", () => {
    // The reference literal is pinned by the byte-equality proof; it stays reference-owned.
    const provider = reference.inventorySubscriptionForecastResponseSchema.shape.stockMasterProvider.value;
    const response = { ...inventoryForecastFixture, stockMasterProvider: provider };
    const bytes = '{"contractVersion":"inventory.v0","generatedAt":"2026-01-01T00:00:00Z","stockMasterProvider":' + JSON.stringify(provider) + ',"horizonDays":60,"protectionDays":45,"skus":[],"totals":{"activeSubscriptionCount":0,"excludedSubscriptionCount":0,"missingProviderStockSkuCount":0,"staleProviderStockSkuCount":0,"horizonShortageSkuCount":0,"protectionShortageSkuCount":0,"shortageSkuCount":0,"recommendedProductionQty":0}}';
    expect(JSON.stringify(reference.inventorySubscriptionForecastResponseSchema.parse(response))).toBe(bytes);
    expect(JSON.stringify(createInventorySubscriptionForecastResponseSchema(z.literal(provider)).parse(response))).toBe(bytes);
    expect(reference.inventorySubscriptionForecastResponseSchema.safeParse(inventoryForecastFixture).success).toBe(false);
  });

it("M11 K1 proves installed commerce success and refusal without optional peers", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveCommerceConsumer(consumer);
  expect(consumerNode(consumer, `
const entry = await import("@openlup/platform/fulfillment");
process.stdout.write(typeof entry.FulfillmentStockReplayConflictError);
`)).toBe("function");
  const serverExports = JSON.parse(consumerNode(consumer, `
const entry = await import("@openlup/platform/commerce/server");
process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, typeof value]))));
`));
  expect(serverExports).toEqual({
    CHECKOUT_RECOVERY_TOKEN_PREFIX: "string",
    CheckoutRecoveryScheduleChangeBlockedError: "function",
    DEFAULT_COMMERCE_RETURN_REASONS: "object",
    EXPIRED_CHECKOUT_RECOVERY_WINDOW_MS: "number",
    OMS_CSV_EXPORT_MAX_ROWS: "number",
    ORDER_DRAFT_RPC_NAME: "string",
    ORDER_DRAFT_SUPERSEDE_RPC_NAME: "string",
    OmsExportRowLimitExceededError: "function",
    formatOmsOrdersCsv: "function",
    bindCommerceMoneyLimitsV2Reader: "function",
    createDbBackedCommerceQuotePortV2: "function",
    readPublishedSkuTaxAssignments: "function",
    describeCommerceMoneyLimitsV2Setting: "function",
    inspectCommerceMoneyLimitsV2: "function",
    installCommerceMoneyLimitsV2: "function",
    installCommerceReturnReasonsPolicy: "function",
    readCommerceReturnReasonsOverride: "function",
    readCommerceReturnReasonsPolicy: "function",
    validateCommerceReturnReasons: "function",
    installCheckoutRecoveryReminderSchedule: "function",
    readCheckoutRecoveryReminderSchedule: "function",
    readCheckoutRecoveryReminderObservation: "function",
    cancelAbandonedCheckout: "function",
    cancelUnstartedPromotionCheckout: "function",
    catalogAdmissionRefusal: "function",
    classifyCheckoutRecoveryTokenState: "function",
    createExpiredCheckoutRecoveryPolicy: "function",
    createManagedCommerceRuntimeOrderPort: "function",
    createManagedReservationSweepPort: "function",
    createOrderDraftRpcPayload: "function",
    createOfferAvailabilityPort: "function",
    createCheckoutCompensationRpcAdapter: "function",
    createCommerceCheckoutResumeQueryPort: "function",
    createCommerceOrderDraftRpcPort: "function",
    createConfiguratorIntentPersistenceRpcPort: "function",
    generateCheckoutRecoveryToken: "function",
    hashCheckoutRecoveryToken: "function",
    mapCommerceFinalizeRpcError: "function",
    quotesMatchForRecovery: "function",
    OUTBOX_CHECKOUT_EXPIRED_TEMPLATE_SLUG: "string",
    OUTBOX_ORDER_CONFIRMATION_TEMPLATE_SLUG: "string",
    OUTBOX_ORDER_PAID_TEMPLATE_SLUG: "string",
    OUTBOX_ORDER_REFUNDED_TEMPLATE_SLUG: "string",
    OUTBOX_PAYMENT_FAILED_TEMPLATE_SLUG: "string",
    OUTBOX_RETURN_APPROVED_TEMPLATE_SLUG: "string",
    OUTBOX_RETURN_REJECTED_TEMPLATE_SLUG: "string",
    OUTBOX_SHIPMENT_DELIVERED_TEMPLATE_SLUG: "string",
    OUTBOX_SHIPMENT_DISPATCHED_TEMPLATE_SLUG: "string",
    OUTBOX_SHIPMENT_EXCEPTION_TEMPLATE_SLUG: "string",
    assertOutboxRegistryDescriptors: "function",
    composeOutboxHandlerDescriptors: "function",
    createAdminReturnApproveHandler: "function",
    createAdminReturnCorrectAmountHandler: "function",
    createAdminReturnRejectHandler: "function",
    createCustomerReturnRequestHandler: "function",
    createOrderReviewAdminHandlers: "function",
    createOrderReviewHandlers: "function",
    createOrderReviewRawUploadHandler: "function",
    createOutboxCheckoutExpiredEmailHandler: "function",
    createOutboxCheckoutRecoveryEmailHandler: "function",
    createOutboxDispatchRegistry: "function",
    createOutboxOrderDraftEmailHandler: "function",
    createOutboxOrderPaidEmailHandler: "function",
    createOutboxOrderPaidFulfillmentHandler: "function",
    createOutboxOrderRefundedEmailHandler: "function",
    createOutboxPaymentFailedEmailHandler: "function",
    createOutboxReturnApprovedEmailHandler: "function",
    createOutboxReturnRejectedEmailHandler: "function",
    createOutboxShipmentDeliveredEmailHandler: "function",
    createOutboxShipmentDispatchedEmailHandler: "function",
    createOutboxShipmentExceptionEmailHandler: "function",
    createPostgresCheckoutRecoveryTokenPort: "function",
    createPostgresCheckoutRecoveryWaves: "function",
    createAdminCheckoutPaymentLinkHandler: "function",
    createPostgresOperatorCheckoutLinkStore: "function",
    createCheckoutRecoveryStartHandler: "function",
    createCheckoutPaymentLinkHandler: "function",
    createPostgresCustomerCheckoutRecoveryStartPort: "function",
    createCheckoutRecoveryInspection: "function",
    createCheckoutRecoveryValidationPolicy: "function",
    createPostgresCheckoutRecoveryOrderPort: "function",
    createExpiredCheckoutRecoveryService: "function",
    ExpiredCheckoutRecoveryError: "function",
    createPostgresExpiredCheckoutRecoveryPort: "function",
    readAuthorizedPaymentRecovery: "function",
    createPostgresPaymentRecoveryGuidancePort: "function",
    createCheckoutRecoveryPayService: "function",
    createCheckoutRecoveryTokenPay: "function",
    createCheckoutInlineRecovery: "function",
    checkoutInlineRecoveryTransitionKey: "function",
    CheckoutInlineRecoveryError: "function",
    CheckoutRecoveryPayError: "function",
    withCheckoutRecoveryPaymentHold: "function",
    createPostgresExpiredCheckoutDraftPort: "function",
    createPostgresExpiredCheckoutRuntime: "function",
    createPostgresExpiredCheckoutCompensation: "function",
    checkoutRecoveryExecutionFingerprint: "function",
    createPostgresBuyerCheckoutLinkPort: "function",
    CheckoutLinkNotRecoverableError: "function",
    createPostgresOrderReviewAdminReadPort: "function",
    createPostgresOrderReviewLifecyclePort: "function",
    createPostgresOrderReviewMediaPort: "function",
    createSupabaseCommerceReturnsPort: "function",
    createSupabaseReturnAmountCorrectionPort: "function",
    createSupabaseOrderFeedbackSubmitPort: "function",
    createSupabaseOrderFeedbackTokenCheckPort: "function",
    describeCoreOutboxHandlers: "function",
    describeOutboxReturnEmail: "function",
    inspectImageHeader: "function",
    outboxCheckoutExpiredEmailDescriptor: "object",
    outboxCheckoutRecoveryEmailDescriptor: "object",
    outboxOrderDraftEmailDescriptor: "object",
    outboxOrderPaidEmailDescriptor: "object",
    outboxOrderPaidFulfillmentDescriptor: "object",
    outboxOrderRefundedEmailDescriptor: "object",
    outboxPaymentFailedEmailDescriptor: "object",
    outboxReturnApprovedEmailDescriptor: "object",
    outboxReturnRejectedEmailDescriptor: "object",
    outboxShipmentDeliveredEmailDescriptor: "object",
    outboxShipmentDispatchedEmailDescriptor: "object",
    outboxShipmentExceptionEmailDescriptor: "object",
    addCommerceOmsNote: "function",
    authorize: "function",
    buildOmsOrderDetailResponse: "function",
    callOmsRpc: "function",
    createAdminCommerceOrderCancelHandler: "function",
    createAdminCommerceOrderDetailHandler: "function",
    createAdminCommerceOrderHoldHandler: "function",
    createAdminCommerceOrderMarkRefundedHandler: "function",
    createAdminCommerceOrderNoteHandler: "function",
    createAdminCommerceOrderReleaseHoldHandler: "function",
    createAdminCommerceOrderUpdateShippingAddressHandler: "function",
    createAdminCommerceOrdersListHandler: "function",
    createCommerceOmsControlPlaneDetailHandler: "function",
    createCommerceOmsControlPlaneListHandler: "function",
    createManagedCommerceOmsControlPlanePort: "function",
    createManagedCommerceOmsPort: "function",
    distinctIds: "function",
    emptyOmsManagedReadProjections: "object",
    getCommerceOmsOrderDetail: "function",
    getCommerceOmsOrderDetails: "function",
    isOptionalProviderEvidenceColumnError: "function",
    listCommerceOmsOrders: "function",
    mapReplacementRefusal: "function",
    mapRpcError: "function",
    parseOmsRequest: "function",
    readAccountingOutbox: "function",
    readActivePaymentAttempts: "function",
    readFulfillmentOrdersByOrderIds: "function",
    readFulfillmentParcelsByOrderId: "function",
    readOmsInboundEvents: "function",
    readOrderPaidOutboxEvents: "function",
    readQueueSelection: "function",
    readShipmentRefsByOrderId: "function",
    readShipmentRefsByOrderIds: "function",
    sendOmsMutationResponse: "function",
    CHECKOUT_OFFER_VERSION_UNSUPPORTED: "string",
    CheckoutOfferRefusedError: "function",
    CheckoutOrchestrationError: "function",
    ConfiguratorIntentPersistenceConflictError: "function",
    START_RUNTIME_SIMPLE_CONFLICTS: "object",
    buildCheckoutInvoiceBuyerSnapshot: "function",
    checkoutCommandJourney: "function",
    checkoutOrchestrationFailureDetails: "function",
    createCheckoutAdmission: "function",
    createCheckoutClientAction: "function",
    createCheckoutCommandExecutor: "function",
    createCheckoutFailureHandler: "function",
    createCheckoutHandlerHelpers: "function",
    createCheckoutPaymentContinuationCodec: "function",
    createCheckoutProviderAttemptFailure: "function",
    createCheckoutQuoteGuard: "function",
    createCheckoutResumeGuard: "function",
    createCheckoutSavedPaymentMethodResolver: "function",
    createCheckoutStartRuntimeFailure: "function",
    createCheckoutTimingLogger: "function",
    createCommerceCheckoutHandler: "function",
    createCommerceRuntimeService: "function",
    createConfiguratorIntentPersistenceHandler: "function",
    createPaidOrderOrchestration: "function",
    createPromotionPriceChange: "function",
    createReferenceCheckoutHandler: "function",
    createRuntimeStartResponse: "function",
    createSavedAcquisitionContinuation: "function",
    createStarterOfferGuard: "function",
    isJourneyConsumedCheckoutConflict: "function",
    isProviderAttemptInFlightCheckoutConflict: "function",
    isStockUnavailableCheckoutConflict: "function",
    mintCheckoutRefusalContinuation: "function",
    mintPaymentContinuationOnFreshAction: "function",
    providerPayerFromRequest: "function",
    readCheckoutCustomerDefaults: "function",
    readCheckoutCustomerDefaultsOrRespond: "function",
    resolveCheckoutOffer: "function",
    runBestEffortAccountLink: "function",
    safeCommerceDiagnosticValue: "function",
    selectedDeliveryMatches: "function",
    subscriptionResponse: "function",
    withCheckoutOfferContext: "function",
    withStarterPackContext: "function",
    tryCompensate: "function",
    unprojectedOmsReadGate: "object",
    updateCommerceOmsShippingAddress: "function",
  });
});

it("M11 K2 exercises installed commerce compensation without optional peers", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveCommerceServerConsumer(consumer);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  compileConsumer(consumer, ["commerce", "commerce/contracts", "commerce/server", "commerce/server/destinations", "pricing/browser"], join(root, "node_modules/typescript/lib/tsc.js"));
}, 65_000);

it("payments and fulfillment: installed packed consumer proves injected execution, truth scope, fulfillment services, default-off and contribution", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  provePaymentsConsumer(consumer);
  proveFulfillmentConsumer(consumer);
  proveInvoicingConsumer(consumer);
  proveSubscriptionsConsumer(consumer);
  for (const name of ['@types/node', 'undici-types']) cpSync(join(root, 'node_modules', name), join(consumer, 'node_modules', name), { recursive: true });
  compileConsumer(consumer, NON_ADAPTER_ENTRIES, join(root, 'node_modules/typescript/lib/tsc.js'));
  // Hosted runners compile both resolution modes uncached, which can exceed the default floor.
}, 65_000);

it("CI rejects an added required invoice seam field in installed NodeNext and Bundler declarations", () => {
  const consumer = pristinePackedA1Fixture();
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  const compiler = join(root, "node_modules/typescript/lib/tsc.js");
  const path = join(consumer, "node_modules/@openlup/platform/dist/invoicing/contracts/store.d.ts");
  const original = readFileSync(path, "utf8");
  // Change a real packed declaration, not the consumer check or its expected key list.
  const mutated = original.replace(/captureDuty\(input: \{/, '$& readonly unmappedRequiredSeamField: string;');
  expect(mutated).not.toBe(original);
  function rejectsMissingField(run: () => void) {
    let failure: unknown;
    try { run(); } catch (error) { failure = error; }
    expect(failure).toMatchObject({ status: 2, stdout: expect.stringContaining("unmappedRequiredSeamField") });
  }
  try {
    writeFileSync(path, mutated);
    rejectsMissingField(() => compileConsumer(consumer, ["invoicing", "invoicing/contracts"], compiler));
    const configPath = join(consumer, "tsconfig.json"), config = JSON.parse(readFileSync(configPath, "utf8"));
    expect(config.compilerOptions.moduleResolution).toBe("NodeNext");
    config.compilerOptions.module = "ESNext"; config.compilerOptions.moduleResolution = "Bundler";
    writeFileSync(configPath, JSON.stringify(config));
    rejectsMissingField(() => { execFileSync(process.execPath, [compiler, "-p", configPath], { cwd: consumer, encoding: "utf8", stdio: "pipe" }); });
  } finally { writeFileSync(path, original); }
  compileConsumer(consumer, ["invoicing", "invoicing/contracts"], compiler);
}, 65_000);

it("proves both opt-in installed payment adapters without SDK or import-time I/O", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  provePaymentAdapterConsumer(consumer);
});

it("proves the opt-in fulfillment/omnipack entry default-off without SDK, peers or ambient I/O", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveWarehouseAdapterConsumer(consumer);
});

it("keeps the packed communications contracts surface and pure rendering", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveCommunicationsConsumer(consumer);
});
