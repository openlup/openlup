/** Cold installed-artifact proof. Never repack or use workspace resolution. */
import ts from "typescript";
import { checkPlatformMigrationProjection } from "./platform-migration-projection.ts";
import { PLATFORM_MIGRATION_MANIFEST, type PlatformMigrationPlan } from "../platform-migration-manifest.ts";
import { disposableLabelArgs } from "../disposable-docker.mjs";
import { buildSync } from "esbuild";
import { PORTABILITY_CONSUMER_PROOF } from "./portability-consumer-proof.ts";
import { MARKET_PACK_CONSUMER_PROOF } from "./market-pack-consumer-proof.ts";
import { MARKET_DESCRIPTOR_CONSUMER_PROOF } from "./market-descriptor-consumer-proof.ts";
import { REFERENCE_DELEGATION_CONSUMER_PROOF, REFERENCE_DELEGATION_TYPES } from "./reference-delegation-consumer-proof.ts";
import { createRequire, stripTypeScriptTypes } from "node:module";
import assert from "node:assert/strict";
import { env as processEnvironment } from "node:process";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PLATFORM_MODULE_GRAPH } from "../../eslint.config.js";
import { assertInstalledPackages, isolatedConsumerEnv, readCurrentPackManifest } from "./pack-manifest-input.ts";
import { POSTGRES_PROOF_IMAGE } from "./outbox-disposable-postgres.ts";
import { imageReference, readCiImage } from "../ci-image-pull.mjs";
import { proveApplicationUpgradePostgres } from "./application-upgrade-proof.ts";
import { proveDistributionCliConsumer, proveDistributionCliPostgres } from "./distribution-cli-proof.ts";
import { proveNeutralStarterConsumer } from "./exact-set-qualification.mjs";
export { proveNeutralStarterConsumer, starterDependencyMatchesPlatform } from "./exact-set-qualification.mjs";

export const RISK_WORKFLOW_PROOFS = ["admin", "NodeNext", "Bundler", "isolation"] as const;

export const NON_ADAPTER_ENTRIES = [
  "account-support/read-contracts",
  "channels",
  "channels/contracts",
  "channels/server",
  "company-identity",
  "company-identity/contracts",
  "company-identity/server",
  "market-packs",
  "tax",
  "tax/contracts",
  "lifecycle",
  "portability",
  "operations",
  "operations/contracts",
  "risk",
  "risk/contracts",
  "account-support",
  "account-support/contracts",
  "marketing",
  "marketing/contracts",
  "marketing/server",
  "commerce",
  "commerce/contracts",
  "commerce/server",
  "commerce/server/destinations",
  "commerce/server/native-checkout",
  "invoicing",
  "invoicing/contracts",
  "invoicing/postgres",
  "subscriptions",
  "subscriptions/contracts",
  "fulfillment",
  "fulfillment/contracts",
  "fulfillment/testing",
  "payments",
  "payments/contracts",
  "payments/testing",
  "shipping/testing",
  "bff",
  "catalog/contracts",
  "communications/contracts",
  "communications/testing",
  "composition",
  "http",
  "adapter-kit",
  "accounting",
  "accounting/contracts",
  "accounting/testing",
  "observability",
  "observability/contracts",
  "observability/testing",
  "channels/testing",
  "identity/contracts",
  "inventory",
  "inventory/contracts",
  "kernel",
  "pricing",
  "pricing/browser",
  "pricing/contracts",
  "promotions/contracts",
  "scheduler",
  "shipping",
  "shipping/contracts",
  "storefront",
  "storefront/testing",
] as const;
// identity, communications, promotions and catalog are adapter entries: their declarations reach data/pg types.
// Its cold runtime import/refusal is below; declarations compile after selecting peers.
export const ADAPTER_ENTRIES = [
  "account-support/postgres",
  "commerce/server/postgres",
  "fulfillment/native",
  "operations/server",
  "risk/server",
  "marketing/server/postgres",
  "blob",
  "catalog",
  "catalog/testing",
  "communications",
  "communications/klaviyo",
  "communications/resend",
  "tax/stripe",
  "payments/stripe",
  "payments/tpay",
  "fulfillment/omnipack",
  "data",
  "identity",
  "job-ledger",
  "migrations",
  "promotions",
] as const;
export const OPTIONAL_PEERS = ["pg", "@types/pg", "@aws-sdk/client-s3"] as const;
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function command(name: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): string {
  return execFileSync(name, args, { cwd, env, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
let testPostgresImage: string | undefined;
function pinnedTestPostgresImage(): string {
  return testPostgresImage ??= command(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", `
    import { readCiImage, pullWithRetry } from ${JSON.stringify(pathToFileURL(join(root, "scripts/ci-image-pull.mjs")).href)};
    process.stdout.write(await pullWithRetry(readCiImage("test-postgres")));
  `], root, isolatedConsumerEnv()).trim();
}
export function consumerNode(consumer: string, source: string, args: string[] = []): string {
  // The file (rather than --eval in the checkout) anchors both ESM and CJS resolution.
  const script = join(consumer, "proof.mjs");
  writeFileSync(script, source);
  return command(process.execPath, [script, ...args], consumer);
}

export function assertConsumerIsolation(consumer: string, checkout: string, peersAbsent = true): void {
  const owned = realpathSync(consumer), repository = realpathSync(checkout);
  if (owned === repository || owned.startsWith(repository + sep) || repository.startsWith(owned + sep)) throw new Error("Consumer must be outside the repository and its ancestors");
  // With no ancestor node_modules and no module-path environment, even transitive
  // dependency resolution cannot accidentally borrow a checkout/host dependency.
  for (let parent = dirname(owned); ; parent = dirname(parent)) {
    if (lstatSync(join(parent, "node_modules"), { throwIfNoEntry: false })) throw new Error(`Ancestor node_modules can supply packages: ${parent}`);
    if (parent === dirname(parent)) break;
  }
  assertInstalledPackages(consumer, ["@openlup/core", "@openlup/platform", "zod"]);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
const owned = realpathSync(process.cwd()), require = createRequire(import.meta.url);
const peers = ${JSON.stringify(OPTIONAL_PEERS)};
function walk(directory) {
  const segments = directory.slice(owned.length + 1).split(sep);
  const packageSegments = segments.slice(segments.lastIndexOf("node_modules") + 1);
  const isPackage = packageSegments.length === (packageSegments[0]?.startsWith("@") ? 2 : 1);
  ${peersAbsent ? 'if (isPackage && !peers.includes(packageSegments.join("/"))) assert(["@openlup/core", "@openlup/platform", "zod", "@types/node", "undici-types"].includes(packageSegments.join("/")), "Unexpected cold dependency: " + packageSegments.join("/"));' : ''}
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    assert(!lstatSync(path).isSymbolicLink(), "Installed package tree contains a symlink: " + path);
    if (!entry.isDirectory() || entry.name === ".bin") continue;
    ${peersAbsent ? 'assert(!peers.some(peer => path.endsWith(sep + "node_modules" + sep + peer) || (peer.startsWith("@") && path.endsWith(sep + "node_modules" + sep + peer.split("/").join(sep)))), "Optional peer is physically present: " + path);' : ''}
    walk(path);
  }
}
// .bin consists of npm-generated executable symlinks, not resolvable package directories.
for (const entry of readdirSync(join(owned, "node_modules"))) {
  if (entry === ".bin") continue;
  const path = join(owned, "node_modules", entry);
  assert(!lstatSync(path).isSymbolicLink(), "Installed package is a symlink: " + path);
  if (lstatSync(path).isDirectory()) walk(path);
}
${peersAbsent ? `for (const peer of peers) {
  assert(!lstatSync(join(owned, "node_modules", peer), { throwIfNoEntry: false }), "Optional peer is physically present: " + peer);
  for (const resolve of [name => require.resolve(name), name => import.meta.resolve(name)]) {
    assert.throws(() => resolve(peer), error => ["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(error.code), "Optional peer resolves: " + peer);
  }
}` : ''}
for (const name of ["@openlup/core", "@openlup/platform"]) {
  const metadata = JSON.parse(require("node:fs").readFileSync(join(owned, "node_modules", name, "package.json"), "utf8"));
  for (const entry of Object.keys(metadata.exports)) {
    const specifier = name + (entry === "." ? "" : entry.slice(1));
    for (const resolved of [require.resolve(specifier), fileURLToPath(import.meta.resolve(specifier))]) {
      assert(realpathSync(resolved).startsWith(owned + sep), "OpenLup resolves outside consumer: " + specifier);
    }
  }
}
`);
}

export function assertExportInventory(consumer: string): readonly string[] {
  const metadata = JSON.parse(readFileSync(join(consumer, "node_modules/@openlup/platform/package.json"), "utf8"));
  const expected = [...NON_ADAPTER_ENTRIES, ...ADAPTER_ENTRIES].map(name => `./${name}`).sort();
  if (JSON.stringify(Object.keys(metadata.exports).filter(entry => entry !== "./package.json").sort()) !== JSON.stringify(expected)) throw new Error("Platform export inventory needs classification");
  return NON_ADAPTER_ENTRIES;
}


export const ACCOUNT_SUPPORT_COMPOSITION_PROOFS = ["NodeNext", "Bundler", "disabled", "unknown", "ready", "null-record", "null-member", "owner-unsupported"] as const;
/** R5a: concrete installed declarations and the same executable refusal transcript. */
export function proveAccountSupportCompositionConsumer(consumer: string, compiler: string, proof: typeof ACCOUNT_SUPPORT_COMPOSITION_PROOFS[number]): void {
  if (proof === "NodeNext" || proof === "Bundler") {
    const file = join(consumer, "account-support-composition.ts");
    writeFileSync(file, `
import { createAccountSupportBindings, createAccountSupportServices, type AccountSupportCapabilities, type AccountSupportBindingRefusal } from "@openlup/platform/account-support";
import { createAccountSupportContribution } from "@openlup/platform/composition";
declare const capabilities: AccountSupportCapabilities;
const binding = createAccountSupportBindings({ graph: "native", capabilities,
  operations: { apply: async (request: { actorId: string; idempotencyKey: string }) => ({ revision: 7, key: request.idempotencyKey }) }, commerce: { checkoutStart: null } });
const services = createAccountSupportServices({ enabled: true, ...binding, readiness: async () => ({ kind: "ready" }) });
export const contribution = createAccountSupportContribution({ version: "0.26.0", requiredSchema: { version: "full", migration: "host", objects: [] },
  accountSupport: services.operations, dependsOn: [], routes: [{ id: "apply", handle: services.operations.apply }] });
const result: { revision: number; key: string } | AccountSupportBindingRefusal = await services.operations.apply({ actorId: "actor-a", idempotencyKey: "key-b" });
if ("kind" in result) { const code: "disabled" | "schema_unknown" | "schema_unsatisfied" = result.code; void code; }
else { const revision: number = result.revision; void revision; }
export const absent = await binding.commerce("checkoutStart", { orderId: "order-c" });
// @ts-expect-error the selected owner request is preserved
services.operations.apply({ actorId: "actor-a", idempotencyKey: 99 });
// @ts-expect-error a graph is an explicit two-value selection
createAccountSupportBindings({ graph: "automatic", capabilities, operations: {} });
`);
    const mode = proof;
    const configuration = join(consumer, "account-support-composition.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: { target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext",
      moduleResolution: mode, strict: true, skipLibCheck: false, noEmit: true, types: ["node"], typeRoots: [join(consumer, "node_modules/@types")] }, files: [file] }));
    try { process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer)); }
    catch (error) {
      const output = (error as { stdout?: string; stderr?: string });
      throw new Error(`R5 installed ${mode} declarations failed: ${output.stdout ?? ""}${output.stderr ?? ""}`, { cause: error });
    }
    return;
  }
  try { consumerNode(consumer, `
import assert from "node:assert/strict";
import { createAccountSupportBindings, createAccountSupportServices } from "@openlup/platform/account-support";
import { createAccountSupportContribution } from "@openlup/platform/composition";
import { NATIVE_SUBSCRIPTION_CAPABILITIES } from "@openlup/platform/subscriptions";
const unavailable={supported:false,refusalCode:"host_binding_required"};
const proof=${JSON.stringify(proof)};
const capabilities={graph:"native",accountRead:{supported:true},customer360Read:unavailable,invoiceAccess:unavailable,commerceRecovery:unavailable,configuredPurchase:unavailable,
paymentMethodSetup:{supported:false,refusalCode:"unsupported"},operatorContact:{supported:false,refusalCode:"operator_subscription_authority_unavailable"},operatorSubscription:{supported:false,refusalCode:"operator_subscription_authority_unavailable"},
subscriptions:NATIVE_SUBSCRIPTION_CAPABILITIES,communicationGifts:{supported:false,refusalCode:"unsupported_preference"}};
let calls=0,observations=0;
const receipt={revision:7,key:"key-b"}; const ownerUnsupported={kind:"unsupported",ownerReason:"original"};
const apply=async request=>{calls++;assert.equal(request,requestBody);return receipt;};
const requestBody={actorId:"actor-a",idempotencyKey:"key-b"};
const binding=createAccountSupportBindings({graph:"native",capabilities,operations:{apply,alias:apply,unbound:null},commerce:proof==="null-record"?null:{checkoutStart:null}});
const options={...binding,readiness:async()=>{observations++;return {kind:"ready"};}};
if(proof==="disabled") {
const off=createAccountSupportServices(options);
assert.deepEqual(await off.operations.apply(requestBody),{kind:"refused",code:"disabled"});assert.equal(calls,0);assert.equal(observations,0);
} else if(proof==="unknown") {
const unknown=createAccountSupportServices({...options,enabled:true,readiness:async()=>({kind:"refused",code:"schema_unknown"})});
assert.deepEqual(await unknown.operations.apply(requestBody),{kind:"refused",code:"schema_unknown"});assert.equal(calls,0);
} else if(proof==="ready") {
const services=createAccountSupportServices({...options,enabled:true});
assert.equal(services.operations.apply,services.operations.alias);assert.equal(services.operations.unbound,null);
const composed=createAccountSupportContribution({version:"0.26.0",requiredSchema:{version:"full",migration:"host",objects:[]},accountSupport:services.operations,dependsOn:[],routes:[{id:"apply",handle:services.operations.apply}]});
assert.equal(composed.ports["@openlup/platform/account-support:apply"],services.operations.apply);
assert.equal(composed.routes["@openlup/platform/account-support:apply"],services.operations.apply);
assert.equal(await composed.routes["@openlup/platform/account-support:apply"](requestBody),receipt,"R5 selected delegate must execute");assert.equal(calls,1);assert.equal(observations,1);
assert.deepEqual(composed.contributions[0].manifest.requiredPorts,["apply","alias","unbound"]);assert.deepEqual(composed.triggers,{});assert.deepEqual(composed.contributions[0].handlers,[]);
} else if(proof==="null-record"||proof==="null-member") {
assert.deepEqual(await binding.commerce("checkoutStart",{}),{kind:"unsupported",code:"host_binding_required"});
assert.equal(calls,0);assert.equal(observations,0);
} else {
const selected=createAccountSupportBindings({graph:"native",capabilities,operations:{},commerce:{checkoutStart:async()=>ownerUnsupported}});
assert.equal(await selected.commerce("checkoutStart",{}),ownerUnsupported);
}
`); } catch (error) {
    const output = error as { stdout?: string; stderr?: string };
    throw new Error(`R5 installed runtime failed: ${output.stdout ?? ""}${output.stderr ?? ""}`, { cause: error });
  }
}

/** R1 exercises the installed delegation boundary, including nulls and owner errors. */
export function proveAccountSupportConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createAccountReadFacade, CustomerAccountReadModelError, withCustomerAccountReadStage, customerAccountReadFailureDetails, createOperatorRecovery, createPostgresOperatorAuthority, operatorAuthorityCapabilities, linkThenApply } from "@openlup/platform/account-support";
import * as contracts from "@openlup/platform/account-support/contracts";
assert.deepEqual(Object.keys(contracts), []);

const account={revision:"owner-revision", getAccount(userId){assert.equal(this,account);assert.equal(userId,"principal-a");return Promise.resolve(snapshot);}};
const snapshot={profile:{privateExtension:"host-owned"},frozenTotal:2301};
const input={limit:17}, list={orders:[{orderId:"order-b",frozenTotal:2301}]}, detail={orderId:"order-c",revision:"original"};
const orders={listOrders(userId,request){assert.equal(this,orders);assert.equal(userId,"principal-b");assert.equal(request,input);return Promise.resolve(list);},getOrderDetail(userId,orderId){assert.equal(this,orders);assert.equal(userId,"principal-c");assert.equal(orderId,"order-c");return Promise.resolve(detail);}};
const read=createAccountReadFacade({account,orders});
assert.equal(await read.getAccount("principal-a"),snapshot);
assert.equal(await read.listOrders("principal-b",input),list);
assert.equal(await read.getOrderDetail("principal-c","order-c"),detail);
const cause=Error("UPSTREAM_UNAVAILABLE");
for(const fail of [false,true]) {
  const result=async()=>{if(fail)throw cause;return null;};
  const missing=createAccountReadFacade({account:{getAccount:result},orders:{listOrders:result,getOrderDetail:result}});
  for(const run of [()=>missing.getAccount("a"),()=>missing.listOrders("b",{limit:4}),()=>missing.getOrderDetail("c","o")]) {
    if(fail)await assert.rejects(run,error=>error===cause);else assert.equal(await run(),null);
  }
}
await assert.rejects(()=>withCustomerAccountReadStage("account_aggregate",async()=>{throw cause;}),error=>error instanceof CustomerAccountReadModelError && error.cause===cause);
assert.deepEqual(customerAccountReadFailureDetails(cause),{reason:"read_model_failed",stage:"unknown"});
let nativeQueries=0;
const native=createPostgresOperatorAuthority({run:async()=>{nativeQueries++;throw Error("unexpected native SQL");}}, {operatorId:"operator",now:()=>0,recoveryPath:token=>"/repair?token="+token});
assert.deepEqual(await native.linkSubjectAccount({operatorId:"operator",subjectId:"subject",expectedEmail:"a@example.invalid",authUserId:null,idempotencyKey:"link-key"}),{outcome:"refused",refusalCode:"operator_subscription_authority_unavailable"});
assert.equal(nativeQueries,0);assert.equal(operatorAuthorityCapabilities("native").email.supported,false);
const owner={outcome:"refused",refusalCode:"payment_blocked"};
const recovery=createOperatorRecovery({graph:"native",authority:{...native,applySubscriptionAction:async()=>owner}});
assert.equal(await recovery.execute({actor:{operatorId:"operator",graph:"native",role:"admin",isMachineActor:false},subject:{subjectId:"subject",subscriptionId:"subscription"},command:{action:"apply_subscription_action",subscriptionId:"subscription",subscriptionAction:"pause",expectedVersion:4,idempotencyKey:"action-key"},idempotencyKey:"action-key",expectedVersion:4,reason:null,evidence:[]}),owner);
const timeline=[];
assert.deepEqual(await linkThenApply({link:async()=>{timeline.push("link-key");return {outcome:"applied"};},onLinked:()=>{timeline.push("callback");return new Promise(()=>{});},apply:async()=>{timeline.push("action-key");return owner;}}),{outcome:"partial",link:{outcome:"applied"},subscription:owner});
assert.deepEqual(timeline,["link-key","callback","action-key"]);

`);
}

/** K4: local formats and refusal behavior through the installed shipping export. */
export function proveSavedAddressFormatsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createCustomerSavedAddressRequestSchemas } from "@openlup/platform/shipping";
const addressPolicy={country:"ZZ",countryAliases:["example"],phonePrefix:"999",normalizeTaxId:()=>null,isValidTaxId:()=>true,
  messages:{name:"name",country:"country",phone:"phone",postalCode:"postal",taxId:"tax"}};
const addressInput={idempotencyKey:"address-key",kind:"shipping",line1:"Example 1",city:"Example",country:"example",postalCode:"ab 1234",contactPhone:"12345678"};
const local={normalizePostalCode:value=>value.replaceAll(" ",""),isValidPostalCode:value=>value==="AB1234",normalizePhone:value=>value==="12345678"?"+99912345678":null};
const addressSchema=createCustomerSavedAddressRequestSchemas({...addressPolicy,local}).customerAddressUpsertRequestSchema;
const addressResult=addressSchema.safeParse(addressInput);
assert.equal(addressResult.success,true);
assert.equal(addressResult.data.postalCode,"AB1234");assert.equal(addressResult.data.contactPhone,"+99912345678");
const badAddress=addressSchema.safeParse({...addressInput,postalCode:"12345"});
assert.equal(badAddress.success,false);assert.deepEqual(badAddress.error.flatten().fieldErrors,{postalCode:["postal"]});
const callbackFailure=createCustomerSavedAddressRequestSchemas({...addressPolicy,local:{...local,normalizePhone(){throw Error("private");}}})
  .customerAddressUpsertRequestSchema.safeParse(addressInput);
assert.equal(callbackFailure.success,false);assert.deepEqual(callbackFailure.error.flatten().fieldErrors,{contactPhone:["phone"]});
const compatibleAddress=createCustomerSavedAddressRequestSchemas(addressPolicy).customerAddressUpsertRequestSchema
  .safeParse({...addressInput,postalCode:"12345",contactPhone:"500100100"});
assert.equal(compatibleAddress.success,true);assert.equal(compatibleAddress.data.postalCode,"12-345");assert.equal(compatibleAddress.data.contactPhone,"+999500100100");
assert.throws(()=>createCustomerSavedAddressRequestSchemas({...addressPolicy,local:{...local,isValidPostalCode:null}}),/saved_address_policy_invalid/);
`);
}

/** C10: installed self-service selection, exact owner receipt/refusal and no fallback. */
export function proveSelfServiceConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createSelfServiceCommandFacade } from "@openlup/platform/account-support";
assert.equal(typeof createSelfServiceCommandFacade,"function","self-service factory must be callable");
const receipt={status:"applied",commandFingerprint:"original",eventId:"owner-event",extra:{host:true}};
const refusal={status:"refused",reason:"subscription_command_unsupported_action",owner:true};
let result=receipt,calls=0;
const raw={async apply(command){assert.equal(this,raw);assert.equal(command,request);calls++;return result;},async preview(){throw Error("unexpected-preview");}};
const facade=createSelfServiceCommandFacade({context:{principalId:"actor",clientId:"client",graph:"native"},capabilities:{graph:"native",accountRead:{supported:false,refusalCode:"host_binding_required"},customer360Read:{supported:false,refusalCode:"host_binding_required"},invoiceAccess:{supported:false,refusalCode:"host_binding_required"},operatorSubscription:{supported:false,refusalCode:"operator_subscription_authority_unavailable"},operatorContact:{supported:false,refusalCode:"operator_subscription_authority_unavailable"},communicationGifts:{supported:false,refusalCode:"unsupported_preference"},subscriptions:{graph:"native",multiCyclePrepaid:{supported:false,refusalCode:"multi_cycle_prepaid_unsupported"},genericBundleCommands:{supported:true},commandBoundReceipts:{supported:true},preparedAttemptStore:{supported:false,refusalCode:"native_prepared_attempt_store_unsupported"},retryRecovery:"selected",stockRecovery:"unavailable",deliveryAdmission:"required",executorCount:1,defaultEnabled:false},paymentMethodSetup:{supported:false,refusalCode:"unsupported"},commerceRecovery:{supported:false,refusalCode:"host_binding_required"},configuredPurchase:{supported:false,refusalCode:"host_binding_required"}},nativeRawSubscription:raw});
const request={actorId:"actor",clientId:"client",idempotencyKey:"retained-key",subscriptionId:"subscription",action:"update_bundle",payload:{expectedTemplateVersion:3},now:"original-time"};
assert.equal(await facade.nativeRawSubscription.apply(request),receipt);
result=refusal;assert.equal(await facade.nativeRawSubscription.apply(request),refusal);
await assert.rejects(()=>facade.nativeRawSubscription.apply({...request,actorId:"foreign"}),/customer_principal_mismatch/);
await assert.rejects(()=>facade.nativeRawSubscription.preview({...request,clientId:"foreign"}),/customer_principal_mismatch/);
assert.equal(calls,2);
assert.deepEqual(await facade.nativeLegacySubscription.applyAction("actor",{subscriptionId:"s",action:"pause"}),{supported:false,refusalCode:"host_binding_required"});
assert.deepEqual(await facade.nativeSubscription.apply({actor:{actorId:"actor",clientId:"client"}}),{supported:false,refusalCode:"host_binding_required"});
assert.equal(await facade.paymentMethod.execute("actor",{}),facade.capabilities.paymentMethodSetup);assert.deepEqual(facade.capabilities.paymentMethodSetup,{supported:false,refusalCode:"unsupported"});
assert.equal("host" in facade,false);
`);
  // Inspect account-support's installed closure; declared module edges own their imports.
  const packageRoot = join(consumer, "node_modules/@openlup/platform");
  const boundary = realpathSync(join(packageRoot, "dist/account-support"));
  const graph = PLATFORM_MODULE_GRAPH["account-support"];
  const allowedEntries = new Set([...graph.values, ...graph.types].flatMap(module =>
    ["index.js", "index.d.ts"].map(entry => realpathSync(join(packageRoot, "dist", module, entry)))));
  const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
  const packages = new Set([...Object.keys(metadata.dependencies ?? {}), ...Object.keys(metadata.peerDependencies ?? {})]);
  const pending: string[] = ["./account-support", "./account-support/contracts"].flatMap(entry => Object.values(metadata.exports[entry]) as string[]);
  const visited = new Set<string>();
  while (pending.length) {
    const target = pending.pop()!;
    const path = realpathSync(resolve(packageRoot, target));
    if (!path.startsWith(boundary + sep) || !/\.(?:js|d\.ts)$/.test(path)) throw new Error("Account-support installed import escapes declared module boundaries: " + target);
    if (visited.has(path)) continue;
    visited.add(path);
    const imports = ts.preProcessFile(readFileSync(path, "utf8"), true, true);
    for (const item of [...imports.importedFiles, ...imports.referencedFiles, ...imports.typeReferenceDirectives]) {
      if (!item.fileName.startsWith(".")) {
        const name = item.fileName.split("/").slice(0, item.fileName.startsWith("@") ? 2 : 1).join("/");
        if (!packages.has(name)) throw new Error("Account-support installed import escapes declared module boundaries: " + item.fileName);
        if (item.fileName !== name) {
          try {
            const dependencyMetadata = JSON.parse(readFileSync(join(consumer, "node_modules", name, "package.json"), "utf8"));
            if (dependencyMetadata.exports === undefined) throw new Error("Dependency has no declared subpath exports");
            createRequire(path).resolve(item.fileName);
          } catch (cause) {
            throw new Error("Account-support installed import escapes declared module boundaries: " + item.fileName, { cause });
          }
        }
        continue;
      }
      const dependency = resolve(dirname(path), item.fileName);
      // A .d.ts import ending in .js resolves to the adjacent declaration.
      let installed: string;
      try {
        installed = realpathSync(path.endsWith(".d.ts") ? dependency.replace(/\.js$/, ".d.ts") : dependency);
      } catch (cause) {
        throw new Error("Account-support installed import escapes declared module boundaries: " + item.fileName, { cause });
      }
      if (!/\.(?:js|d\.ts)$/.test(installed)) throw new Error("Account-support installed import escapes declared module boundaries: " + item.fileName);
      if (installed.startsWith(boundary + sep)) {
        pending.push(installed);
        continue;
      }
      if (!allowedEntries.has(installed)) throw new Error("Account-support installed import escapes declared module boundaries: " + item.fileName);
    }
  }
}

/** Actual installed P1 descriptor and browser import; no live provider or worker. */
export function proveInvoicingConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createInvoiceServices, createInvoiceContribution, claimInvoiceSellerRevision, readInvoiceCapabilities, createNativeUnsupportedInvoicePorts, runInvoiceAdapterConformance, createPostgresInvoiceStore, INVOICING_MIGRATIONS, runNativeInvoiceIssueJob, collectInvoiceDuties, createIndependentInvoiceDutyBinding } from "@openlup/platform/invoicing";
import * as contracts from "@openlup/platform/invoicing/contracts";
assert.deepEqual(Object.keys(contracts), []);
for (const entry of ["invoicing", "invoicing/contracts"]) assert(import.meta.resolve("@openlup/platform/" + entry).startsWith(new URL("./node_modules/", import.meta.url).href));
const supported = {supported:true}, unsupported = {supported:false,reason:"host_required"};
const capability = {version:"invoicing.capabilities.v1",providerRef:"fiscal-a",fiscalScope:{scopeRef:"host-scope",version:"v1"},policies:{identifierRef:"id-v1",taxRef:"tax-v1",roundingRef:"round-v1"},documentKinds:["host-document"],correctionKinds:["full_reversal"],numberingOwner:"provider",sellerTiming:"execution",defaultOff:true,
operations:Object.fromEntries(["issue","correction","recovery","readback","exactAbsence","remoteVoid","artifact","clearance","settlement","companyLookup"].map(key=>[key,key==="issue"?supported:key==="remoteVoid"?{supported:false,reason:"not_implemented"}:unsupported]))};
assert.equal(readInvoiceCapabilities({selection:{providerRef:"fiscal-a"},capability}).code,"disabled");
assert.equal(readInvoiceCapabilities({enabled:true,selection:null,capability}).code,"selection_required");
assert.equal(readInvoiceCapabilities({enabled:true,selection:{providerRef:"other"},capability}).code,"selection_required");
assert.equal(readInvoiceCapabilities({enabled:true,selection:{providerRef:"fiscal-a"},capability}).capability,capability);
const native=createNativeUnsupportedInvoicePorts();
let factoryRuns=0;
const composition={...native,selection:{providerRef:"fiscal-a"},capability,readiness:async()=>({kind:"ready"}),factories:{issue:()=>async()=>{factoryRuns++;return "installed-run";}}};
assert.equal((await createInvoiceServices(composition).run("issue")).code,"disabled");assert.equal(factoryRuns,0);
assert.equal(await createInvoiceServices({...composition,enabled:true}).run("issue"),"installed-run");assert.equal(factoryRuns,1);
assert.equal((await createInvoiceServices({...composition,enabled:true}).run("correction")).kind,"unsupported");
assert.deepEqual(await claimInvoiceSellerRevision(async()=>({kind:"unknown",code:"unknown"})),{kind:"unknown",code:"unknown"});
assert.deepEqual(await claimInvoiceSellerRevision(async()=>({kind:"found",seller:{name:"installed-seller"},revisionRef:"installed-revision"})),{kind:"found",seller:{name:"installed-seller"},revisionRef:"installed-revision"});
assert.equal(createInvoiceContribution({version:"test",requiredSchema:{version:"full",migration:"full",objects:[]},invoicing:{},handlers:[],schedules:[],routes:[]}).contributions[0].manifest.module.id,"invoicing");
const unsupportedResult={kind:"unsupported",code:"host_binding_required",retryable:false,effectMayHaveSucceeded:false};
assert.deepEqual(await native.host.facts.read("order-a"),unsupportedResult);
assert.deepEqual(await native.host.settlement.record({}),unsupportedResult);
assert.deepEqual(await native.store.requestLocalDocument({}),unsupportedResult);
const identity={providerRef:"fiscal-a",requestKey:"key-a",providerCreateIdentity:"create-a",factRevision:"revision-a",orderRef:"order-a",invoiceRef:"invoice-a",operation:"issue",correctionRef:null,parentProviderDocumentRef:null};
const correction={...identity,operation:"full_reversal",correctionRef:"correction-a",parentProviderDocumentRef:"external-a"};
const evidence=await runInvoiceAdapterConformance([{subjectId:"native",capability:{...capability,operations:{...Object.fromEntries(Object.keys(capability.operations).map(key=>[key,unsupported])),remoteVoid:capability.operations.remoteVoid}},provider:native.provider,readWriteCount:()=>0,sensitiveValues:[],fixtures:{
issue:[{input:{identity,facts:{},recoveryLookupRequired:false},expected:unsupportedResult}],
correction:[{input:{identity:correction,before:{},after:{totalNetMinor:0,totalTaxMinor:0,totalGrossMinor:0},reason:"reason",recoveryLookupRequired:true},expected:unsupportedResult}],
readback:[{input:identity,expected:unsupportedResult}],void:[{input:{...identity,operation:"remote_void"},expected:unsupportedResult}]}}]);
assert(evidence.subjects[0].cases.includes("read:unsupported"));
let calls=0;
const store=createPostgresInvoiceStore({async query(sql,values){calls++;assert(sql.includes("invoicing_duty_readback"));assert.deepEqual(values,["order-a"]);return {rows:[{response:{orderId:"order-a",captureFaults:[],duties:[]}}]};}});
const discoveredStore=createPostgresInvoiceStore({async query(sql,values){assert(sql.includes("NOT EXISTS (SELECT 1 FROM public.invoicing_fact_revisions"));assert.deepEqual(values,[7,"prior-a"]);assert(sql.includes("($2::uuid IS NULL OR d.id>$2::uuid)"));return {rows:[{dutyId:"owed-a",orderId:"order-a"}]};}});
assert.deepEqual(await discoveredStore.discoverDuties(7,"prior-a"),[{dutyId:"owed-a",orderId:"order-a"}]);
assert.equal((await store.installFacts({dutyId:"owed-a",facts:{}})).kind,"unsupported");assert.equal(calls,0);
assert.deepEqual(await store.readDuties("order-a"),{orderId:"order-a",captureFaults:[],duties:[]});assert.equal(calls,1);
const {readFileSync}=await import("node:fs"),{createHash}=await import("node:crypto");
assert.equal(INVOICING_MIGRATIONS.native.correctionStorage,"child_document");assert.equal(INVOICING_MIGRATIONS.managed.correctionStorage,"base_row");
for(const unit of INVOICING_MIGRATIONS.native.units)assert.equal(createHash("sha256").update(readFileSync(unit.url)).digest("hex"),unit.sha256);
assert.deepEqual(await runNativeInvoiceIssueJob({store:native.store,provider:native.provider,money:native.host.money,
  readLocalPayment:async()=>({kind:"unavailable",code:"money_unavailable"}),providerRef:"host-a"}),unsupportedResult);
let remoteReads=0,nativeFailures=0;
const recovered=await runNativeInvoiceIssueJob({providerRef:"fiscal-a",store:{
  claim:async()=>[{dutyId:"duty-a",documentId:"doc-a",requestId:"req-a",token:"token-a",generation:3,leaseUntil:"2099-01-01",identity,facts:{},action:"readback",correction:null}],
  preflight:async()=>{throw Error("unexpected payment preflight");},finish:async()=>{throw Error("unexpected acknowledgement");},
  fail:async value=>{assert.equal(value.kind,"unknown");assert.equal(value.claim.attemptCount,3);nativeFailures++;return {kind:"recorded"};}},
  provider:{...native.provider,read:async value=>{assert.deepEqual(value,identity);remoteReads++;return {kind:"unknown",identity,code:"unknown"};}},
  money:{read:async()=>{throw Error("unexpected money read");}},readLocalPayment:async()=>{throw Error("unexpected local read");}});
assert.deepEqual(recovered,{checked:1,updated:0,failures:1,ok:false});assert.equal(remoteReads,1);assert.equal(nativeFailures,1);
assert.deepEqual(await collectInvoiceDuties({store:native.store}),unsupportedResult);
let prepared=0,finished=0;
const dutyBinding=createIndependentInvoiceDutyBinding({store:{
  sweep:async()=>({collected:1,claims:[{dutyId:"duty-a",token:"token-a"}]}),
  prepareFacts:async claim=>{assert.deepEqual(claim,{dutyId:"duty-a",token:"token-a"});prepared++;return {status:"ready",documentId:"document-a",requestId:"request-a"};},
  finishFacts:async input=>{assert.equal(input.result.documentId,"document-a");finished++;return {dutyId:input.dutyId,status:"ready"};}
}});
assert.deepEqual(await dutyBinding.collect(),{kind:"collected",collected:1,prepared:1,failures:0});
assert.equal(prepared,1);assert.equal(finished,1);
console.log("invoicing consumer passed");
`);
}

/** Offline fulfillment contract and explicit-selection proof from installed bytes. */
export function proveFulfillmentConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { customerStepFromSignals, readFulfillmentCapabilities, createFulfillmentServices, FULFILLMENT_NATIVE_UNSUPPORTED } from "@openlup/platform/fulfillment";
import { createBundleComposer, createFulfillmentContribution } from "@openlup/platform/composition";
import * as contracts from "@openlup/platform/fulfillment/contracts";
assert.deepEqual(Object.keys(contracts), []);
for (const entry of ["fulfillment", "fulfillment/contracts", "composition"]) assert(import.meta.resolve("@openlup/platform/" + entry).startsWith(new URL("./node_modules/", import.meta.url).href));
let writes = 0, reads = 0;
const support = {supported:true}, no = {supported:false,reason:"not_exposed"};
const capability = {providerRef:"warehouse-a",role:"warehouse",defaultOff:true,selected:true,readiness:{ready:true},
  operations:Object.fromEntries(["dispatch","readback","exactAbsence","verifyObservation","syncStock","syncProducts","labelCreate","labelRead","labelVoid","cancel","pickupPoint","courierPickup"].map(key=>[key,key==="dispatch"?support:no])),
  authentication:"none",freshness:"not_available",ownsDeliveredNotification:false,stockAuthority:"local_atp",labelReadOwner:"none",actionPolicy:{providerSpecificAdminActions:false,genericAdminActions:false,mutationSurface:"none"}};
const options = {selection:{providerRef:"warehouse-a",carrierRef:"carrier-a",serviceRef:"service-a",deliveryKind:"courier",pickupPoint:null},capability,
  store:{async markStaleSubmissionsUncertain(){writes++;return 0;}},provider:{},readiness:async()=>({ready:true}),listCandidates:async()=>{reads++;return [];},
  keys:{request:v=>v.requestKey,mappedAttempt:key=>key,acceptance:ref=>({providerAttemptKey:ref,labelKey:ref})},config:{mode:"live",batchLimit:1}};
const off = createFulfillmentServices(options);
assert.equal((await off.runDispatch()).refusal.reason,"disabled");assert.equal(writes,0);assert.equal(reads,0);
const refused = createFulfillmentServices({...options,enabled:true,store:null});
assert.equal(await refused.runDispatch(),FULFILLMENT_NATIVE_UNSUPPORTED);
const ready = createFulfillmentServices({...options,enabled:true});
assert.equal(createBundleComposer({blob:()=>null,fulfillment:()=>ready})({}).ports.fulfillment,ready);
const contribution=createFulfillmentContribution({version:"0.21.0",requiredSchema:{version:"fixture",migration:"fixture",objects:[]},fulfillment:{dispatch:ready.runDispatch},handlers:[],schedules:[],routes:[]});
assert.equal(contribution.ports["@openlup/platform/fulfillment:dispatch"],ready.runDispatch);
assert.equal((await ready.runDispatch()).checked,0);assert.equal(writes,1);assert.equal(reads,1);

assert.equal(customerStepFromSignals(["label_created", "picking"]), "packing");
assert.deepEqual(readFulfillmentCapabilities([], null), {kind:"refused",refusal:{reason:"selection_required",phase:"selection",retryable:false}});
`);
}

/** Installed reference adapter and native rail; reuses the complete-catalogue PostgreSQL fixture. */
export function proveFulfillmentPostgres(consumer: string, connectionString: string): void {
  process.stdout.write(consumerNode(consumer, String.raw`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import pg from "pg";
import { createNativeFulfillmentBinding, createPostgresFulfillmentCommerceMutationPort, createPostgresFulfillmentProviderIntake } from "@openlup/platform/fulfillment/native";
import { createOmnipackFulfillmentAdapter } from "@openlup/platform/fulfillment/omnipack";
import { createScriptedFulfillmentFake, runFulfillmentAdapterConformance } from "@openlup/platform/fulfillment/testing";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresPlatformJobRunLedger } from "@openlup/platform/job-ledger";
for (const entry of ["fulfillment/native", "fulfillment/omnipack", "fulfillment/testing", "commerce/server/destinations", "job-ledger"]) assert(import.meta.resolve("@openlup/platform/" + entry).startsWith(new URL("./node_modules/", import.meta.url).href));
const db = new pg.Client({ connectionString: process.argv[2] }); await db.connect();
try {
  const clock = (await db.query("SELECT clock_timestamp() AS t")).rows[0].t.getTime(), day = 86400000;
  const now = new Date(clock).toISOString(), older = new Date(clock - day).toISOString(), shippingAt = new Date(clock - 2 * day).toISOString(), expiry = new Date(clock + 365 * day).toISOString().slice(0, 10);
  const hash = value => createHash("sha256").update(value).digest("hex"), refusal = (reason, phase, retryable = false) => ({ reason, phase, retryable });
  const token = "offline-token", evidenceRef = "evidence:f5000000-0000-4000-8000-000000000001";
  const json = (body, status = 200) => ({ kind: "success", value: { body: JSON.stringify(body), status } }), fail = () => ({ kind: "http-failure", status: 503, response: { body: "{}", status: 503 } });
  const page = rows => ({ _embedded: { fulfilments: rows }, page: { number: 0, size: 100, totalPages: 1, totalElements: rows.length } });
  const makeAdapter = (certifying = false) => {
    const fake = createScriptedFulfillmentFake(); let io = 0, posts = 0, beforeSubmission = false;
    const adapter = createOmnipackFulfillmentAdapter({ selected: true, readiness: { ready: true }, http: { baseUrl: "https://warehouse.example.invalid", productPath: "/products", timeoutMs: 1000, safeReadRetries: 0,
      credentials: async () => { if (beforeSubmission) { beforeSubmission = false; await fake.invoke("credentials"); } return { username: "synthetic", password: token }; },
      fetchImpl: async (url, init) => { io++; if (certifying && init?.method === "POST" && ++posts === 2) beforeSubmission = true; const response = await fake.invoke((init?.method ?? "GET") + " " + new URL(url.toString()).pathname); return new Response(response.body, { status: response.status }); } },
      resolveProduct: async () => ({ lotNumber: "LOT-A", expirationDate: expiry }), notification: { token: () => token, expectedEvent: certifying ? "order.delivered" : "order.shipped" }, clock: () => now,
      mintEvidenceReference: () => evidenceRef, mintSyncRunId: () => "sync-a", approveTrackingUrl: () => false, observationCodecs: certifying ? undefined : { normalizeCarrier: ({ carrierRef }) => carrierRef }, product: { resolvePushMetadata: async () => ({ sku: "SKU-A" }) } });
    return { adapter, fake, readIoCount: () => io };
  };
  const certified = makeAdapter(true), { adapter, fake } = certified, providerRef = adapter.capabilities.providerRef;
  const request = { requestKey: "request-a", fulfillmentRef: "fulfillment-a", orderRef: "order-a", orderNumber: "ORDER-A", parcelRef: null, contactRevision: { schemaVersion: 1, source: "checkout", revision: 1 },
    recipient: { name: "Example Recipient", email: "recipient@example.invalid", phone: "+12025550123", line1: "Example 1", line2: null, city: "Example", postalCode: "10001", country: "US", deliveryInstructions: null, courierInstructions: null },
    lines: [{ skuRef: "SKU-A", quantity: 2, title: null, productRef: null, packRef: null }], selection: { providerRef, carrierRef: "CARRIER-A", serviceRef: "SERVICE-A", deliveryKind: "courier", pickupPoint: null } };
  // Expected wire bytes and envelopes are independent of adapter-produced results.
  const evidence = r => ({ commandFingerprint: hash(JSON.stringify({ items: [{ expirationDate: expiry, lotNumber: "LOT-A", quantity: 2, sku: "SKU-A" }], orderNumber: r.orderNumber,
    shippingDetails: { address: { city: "Example", country: "US", email: request.recipient.email, name: "Example Recipient", phone: request.recipient.phone, postCode: "10001", street: "Example 1" }, carrier: "SERVICE-A", ...(r.selection.pickupPoint ? { pickUpPoint: "POINT-A" } : {}), service: "SERVICE-A" } })),
    contactRevision: r.contactRevision, providerRef, carrierRef: "CARRIER-A", serviceRef: "SERVICE-A", transcript: { itemCount: 1, items: [{ skuRef: "SKU-A", quantity: 2, lotRef: "LOT-A", expirationDate: expiry }], deliveryKind: r.selection.deliveryKind, pickupPointRef: r.selection.pickupPoint?.id ?? null } });
  const accepted = (r, externalRef) => ({ kind: "accepted", externalRef, evidence: evidence(r), providerAttemptKey: "attempt:" + hash(JSON.stringify([externalRef, evidence(r).commandFingerprint])), labelKey: "label:" + hash(JSON.stringify([externalRef, evidence(r).commandFingerprint])) });
  const dispatch = [{ input: request, expectedPrepare: { kind: "prepared", evidence: evidence(request) }, expectedDispatch: accepted(request, "external-a"), replay: true }];
  for (const [key, status, attempted] of [["address-rejected", 400, true], ["before-send", null, false], ["after-send", null, true], ["server-failure", 503, true]]) {
    const r = { ...request, requestKey: key, orderNumber: key }, uncertain = attempted && status !== 400;
    dispatch.push({ input: r, expectedPrepare: { kind: "prepared", evidence: evidence(r) }, replay: true, expectedDispatch: { kind: uncertain ? "unknown" : "not_dispatched", effectMayHaveSucceeded: uncertain, refusal: refusal("io_failure", "dispatch"),
      error: { code: status === null ? "network_error" : "http_" + status, status, retryable: false, mayHaveSucceeded: uncertain, submissionAttempted: attempted, ...(status === null ? {} : { responseBodyRead: true }) } } });
  }
  dispatch.push({ input: { ...request, recipient: { ...request.recipient, line1: "" } }, expectedPrepare: { kind: "refused", refusal: refusal("not_dispatchable", "prepare") } });
  const locker = { ...request, requestKey: "locker", orderNumber: "LOCKER", selection: { ...request.selection, deliveryKind: "parcel-locker", pickupPoint: { id: "POINT-A", provider: "point-provider", name: "Point", address: { line1: "Example", city: "Example", postalCode: "10001", country: "US" } } } };
  dispatch.push({ input: locker, expectedPrepare: { kind: "prepared", evidence: evidence(locker) }, expectedDispatch: accepted(locker, "external-locker") }, { input: { ...locker, selection: { ...locker.selection, pickupPoint: null } }, expectedPrepare: { kind: "refused", refusal: refusal("not_dispatchable", "prepare") } });
  fake.enqueue("POST /orders", json({ orderId: "external-a" }), { kind: "http-failure", status: 400, response: { body: "{}", status: 400 } }, { kind: "transport-after-submission" }, fail(), json({ orderId: "external-locker" })); fake.enqueue("credentials", { kind: "transport-before-submission" });
  const webhook = (body, auth = token) => ({ rawBody: Buffer.from(JSON.stringify(body)), headers: { authorization: "Bearer " + auth }, receivedAt: now });
  const body = at => ({ event: "order.delivered", orderId: "external-a", fulfilmentNumber: "parcel-a", occurredAt: at, shipments: [{ trackingNo: "TRACK-A" }] });
  const expectedObservation = (source, primary = "delivered", subStatus = null, at = now, nativeRef = null, tracked = true) => {
    const eventKind = primary === "delivered" ? "order.delivered" : "parcel.exception", providerStatus = { primary, subStatus }, eventKey = source === "provider_webhook" ? eventKind + ":external-a:parcel-a:" + at : hash(JSON.stringify(["external-a", "parcel-a", null, primary, subStatus, at]));
    const raw = source === "provider_webhook" ? JSON.stringify(body(at)) : JSON.stringify({ provider: providerRef, event: eventKind, providerOrderId: "external-a", orderNumber: null, fulfilmentNumber: "parcel-a", occurredAt: at, trackingNumbers: tracked ? ["TRACK-A"] : [], trackingReferences: tracked ? [{ provider: providerRef, trackingNumber: "TRACK-A", trackingUrl: null, carrier: null, carrierKind: null, service: null }] : [], shippingMethods: [], providerStatus });
    return { ...(source === "provider_webhook" ? {} : { providerStatus }), eventKey, eventKind, firstReceivedAt: now, intake: { occurredAt: at, occurrenceKey: hash(JSON.stringify([primary, at])), recovery: primary === "delivered" ? null : primary === "returned_to_sender" ? "manual" : "delivery_only" },
      fact: { schemaVersion: 1, mapperVersion: "1", factId: source === "provider_webhook" ? hash(eventKey) : eventKey, providerKind: providerRef, fulfillmentReference: nativeRef ?? "parcel-a", canonicalStatus: primary === "delivered" ? "delivered" : "exception", provenance: { source, authority: "provider_asserted" }, occurredAt: at, receivedAt: now, rawEvent: { reference: evidenceRef, digestAlgorithm: "sha256", digest: hash(raw) } },
      correlation: { orderRef: null, fulfillmentRef: nativeRef, externalRef: "external-a", orderNumber: null, providerFulfillmentRef: "parcel-a", parcelRef: null }, trackingRefs: tracked ? [{ trackingNumber: "TRACK-A", carrierRef: null, serviceRef: null, publicUrl: null }] : [], diagnostics: { admission: { rejectedTrackingRefs: 0, rejectedTrackingUrls: 0 } } };
  };
  const observation = [now, now, older, null, now].map(at => at === null ? { input: [webhook(body(now), "wrong-token")], expected: { kind: "refused", refusal: refusal("untrusted", "verify") } } : { input: [webhook(body(at))], expected: { kind: "verified", observation: expectedObservation("provider_webhook", "delivered", null, at) } });
  const remoteRow = (status = "delivered", subStatus = null) => ({ orderId: "external-a", fulfilmentNumber: "parcel-a", status, subStatus, updatedAt: now, shipments: [{ trackingNo: "TRACK-A" }] });
  const readback = [["delivered", null], [null, null], ["returned_to_sender", null], ["shipping_failed", "PARCEL_UNLOCATED"]].map(([status, detail]) => ({ input: [{ providerRef, requestKey: request.requestKey, fulfillmentRef: request.fulfillmentRef, externalRef: status === null ? "external-missing" : "external-a", mode: "command" }], ...(status === null ? { expected: { kind: "unknown", refusal: refusal("local_missing", "readback") }, localMissing: true } : { expected: { kind: "found", externalRef: "external-a", createdAt: null, updatedAt: now, observation: expectedObservation("provider_reconciliation", status, detail, now, request.fulfillmentRef) } }) }));
  fake.enqueue("GET /fulfilments", json(page([remoteRow()])), json(page([])), json(page([remoteRow("returned_to_sender")])), json(page([remoteRow("shipping_failed", "PARCEL_UNLOCATED")])));
  const identity = { providerRef, syncRunId: "sync-a", collectedAt: now, sourceRevision: null, revisionSource: "collection" }, stockRaw = { _embedded: { stockItems: [{ sku: "SKU-A", totalQuantity: 5, forSaleQuantity: 3, faultyQuantity: 2 }] } }, stock = [{ ...identity, skuRef: "SKU-A", quantityKind: "snapshot", totalQuantity: 5, forSaleQuantity: 3, reservedOrUnavailableQuantity: 2 }];
  const movementRaw = { _embedded: [{ sku: "SKU-A", quantity: -2, occurredAt: now, operationType: "order_shipped", warehouseDocumentNumber: "DOC-A", productLotNumber: "LOT-A", expirationDate: expiry }] }, movement = [{ ...identity, skuRef: "SKU-A", quantityKind: "movement", quantity: -2, occurredAt: now, operationType: "order_shipped", documentRef: "DOC-A", lotRef: "LOT-A", expirationDate: expiry }], packs = [{ ean: "0000000000012", quantity: 2 }];
  fake.enqueue("GET /stock", json(stockRaw), json(stockRaw), fail(), json(stockRaw), fail()); fake.enqueue("GET /stock-movements", json(movementRaw), fail()); fake.enqueue("GET /products/SKU-A", json({ packs }), json({ packs }), fail()); fake.enqueue("POST /products", json({}), fail()); fake.enqueue("POST /products/SKU-A/packs", json({}));
  const sync = (operation, input, expected, retryable = true, failedInput = input, reason = "io_failure") => ({ operation, success: { input, expected }, failure: { input: failedInput, throws: refusal(reason, "sync", retryable) } });
  const pageResult = { kind: "found", externalRef: "external-a", createdAt: null, updatedAt: now, observation: expectedObservation("provider_reconciliation", "delivered", null, now, null, false) };
  fake.enqueue("GET /fulfilments", json(page([{ ...remoteRow(), shipments: [] }, { ...remoteRow(), shipments: [] }])), json(page([{ ...remoteRow(), shipments: [] }])), json(page([])), { kind: "http-failure", status: 400, response: { body: JSON.stringify({ code: "ERR_PAGE_MUST_BE_LESS_THAN_TOTAL_PAGES" }), status: 400 } }, fail());
  const certification = { profile: "adapter", dispatch: { addressBeforeSubmission: 5, addressAfterSubmission: 1, transport: Object.fromEntries([["transport-before-submission", 2], ["transport-after-submission", 3], ["http-failure", 4]].map(([name, fixture]) => [name, { fixture, calls: fake.calls }])) }, observation: { duplicate: [0, 1], outOfOrder: [4, 2], authenticationFailure: 3 }, exceptions: { returned: 2, lostCoarse: 3 }, snapshotOnly: true,
    stockSync: [sync("getStock", [], stock), sync("getStockMovements", [], movement)], productSync: [sync("ensureProduct", ["SKU-A"], { replayed: false }, false), sync("getProductPacks", ["SKU-A"], packs), sync("addProductPack", ["SKU-A", packs[0]], undefined, false, ["SKU-A", { ean: "invalid", quantity: 2 }], "malformed"), sync("listStockedSkus", [], ["SKU-A"])],
    paging: Object.fromEntries(["full", "short", "empty", "exhausted", "failure"].map((role, i) => [role, { input: { page: i, size: 2 }, expected: i < 3 ? { kind: "page", rows: i === 0 ? [pageResult, pageResult] : i === 1 ? [pageResult] : [] } : i === 3 ? { kind: "page_exhausted" } : { kind: "failed", refusal: refusal("io_failure", "readback", true), error: { code: "http_503", status: 503, retryable: true, mayHaveSucceeded: false } } }])) };
  const proof = await runFulfillmentAdapterConformance([{ subjectId: "installed-reference", adapter, readIoCount: certified.readIoCount, sensitiveValues: [token, request.recipient.email, request.recipient.phone], certification, fixtures: { dispatch, observation, readback,
    label: { create: [{ input: [request], expected: { kind: "refused", refusal: refusal("unsupported", "dispatch") } }], read: [{ input: [{ objectRef: "label-a", mediaType: "application/pdf", externalRef: "external-a" }], expected: { kind: "refused", refusal: refusal("unsupported", "dispatch") } }], void: [{ input: [{ parcelRef: "parcel-a", document: null }], expected: { providerDeletion: "unconfirmed", labelDeleted: false, canProceed: false, refusal: refusal("unsupported", "dispatch") } }] }, stockSync: [{ operation: "getStock", input: [], expected: stock }], productSync: [{ operation: "getProductPacks", input: ["SKU-A"], expected: packs }] } }], { mode: "full" });
  assert.equal(proof.mode, "full"); assert.equal(proof.qualifications.length, 1); assert.equal(proof.qualifications[0].profile, "adapter"); assert.equal(proof.cases.at(-1).operation, "full:adapter (offline; no durable host qualification)"); fake.assertDrained();
  console.log("Fulfillment installed full adapter certification PASS");
  // A separate selected adapter now drives actual native SQL, never a mocked executor.
  const live = makeAdapter(), selection = request.selection, ids = Array.from({ length: 10 }, (_, i) => "f5000000-0000-4000-8000-" + String(i + 1).padStart(12, "0"));
  const [client, subscription, operation, cycle, order, product, sku, item, reservation, actor] = ids, fingerprint = "a".repeat(64), portKey = "installed-f5", source = "installed-f5-stock";
  const query = async (sql, values = []) => (await db.query(sql, values)).rows;
  const contact = { schemaVersion: 1, source: "checkout", revision: 1, recipientName: request.recipient.name, contactEmail: request.recipient.email, contactPhone: request.recipient.phone, line1: "Example 1", line2: null, city: "Example", postalCode: "10001", country: "US", deliveryInstructions: null, courierInstructions: null, selectedDelivery: { providerKind: providerRef, carrierKind: "CARRIER-A", service: "SERVICE-A", deliveryKind: "courier" } };
  await query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Installed proof operator')", [actor]);
  await query("INSERT INTO public.clients(id,email) VALUES($1,'installed-f5@example.invalid')", [client]); await query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,$3)", [subscription, client, new Date(clock - 7 * day)]);
  await query("INSERT INTO public.subscription_renewal_operations(id,subscription_id,scheduled_at,cycle_number,identity_key,operation_fingerprint,cycle_snapshot,state,claim_token,claimed_by,claimed_at,lease_expires_at,terminal_outcome,terminal_at) VALUES($1,$2,$3,1,$5,$4,'{}','succeeded',$1,'installed-f5',now(),now()+interval '1 hour','succeeded',now())", [operation, subscription, new Date(clock - 35 * day), fingerprint, "subscription:" + subscription + ":cycle:" + new Date(clock - 35 * day).toISOString()]);
  await query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status,renewal_operation_id,renewal_operation_fingerprint) VALUES($1,$2,$3,'paid',$4,$5)", [cycle, subscription, new Date(clock - 35 * day), operation, fingerprint]);
  await query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,'installed-f5','Unit')", [product]); await query("INSERT INTO public.catalog_skus(id,product_id,sku,title) VALUES($1,$2,'F5-SKU','Unit')", [sku, product]);
  await query("BEGIN"); await query("INSERT INTO public.commerce_orders(id,client_id,subscription_cycle_id,status,currency_code,total_amount_minor,paid_at,metadata) VALUES($1,$2,$3,'paid','XTS',200,now()-interval '35 days',$4)", [order, client, cycle, { orderNumber: "F5-ORDER", orderDraftSnapshot: { context: { mode: "subscription_cycle" }, lines: [{ sku: "F5-SKU", quantity: 2 }] }, deliveryContactOverride: contact }]);
  await query("INSERT INTO public.commerce_order_items(id,order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,$2,$3,1,2,100,200)", [item, order, sku]); await query("COMMIT");
  await query("INSERT INTO public.commerce_settlement_intents(order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at) VALUES($1::uuid,'sandbox','settled',200,'XTS',$1::text,now())", [order]);
  await query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES($1,'3pl',true)", [portKey]); await query("INSERT INTO public.fulfillment_inventory_reservations(id,renewal_operation_id,operation_fingerprint,source_key,status) VALUES($1,$2,$3,$4,'committed')", [reservation, operation, fingerprint, source]); await query("INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity) VALUES($1,$2,'F5-SKU',2)", [reservation, fingerprint]);
  await createPostgresDestinationPort(db).registerOrder({ idempotencyKey: "installed-f5-destination", orderId: order, address: { recipientName: contact.recipientName, line1: contact.line1, city: contact.city, postalCode: contact.postalCode, country: contact.country, contactPhone: contact.contactPhone }, now });
  await query("UPDATE public.commerce_orders SET renewal_operation_id=$2,renewal_operation_fingerprint=$3 WHERE id=$1", [order, operation, fingerprint]);
  const created = await createPostgresFulfillmentCommerceMutationPort(db, { portKey, providerRef, stockSourceKey: source }).createCommerceFulfillmentOrder({ idempotencyKey: "installed-f5-create", orderId: order, actorUserId: actor }); assert.equal(created.replayed, false); const shipment = created.fulfillmentOrderId;
  const acceptance = ref => ({ providerAttemptKey: "installed-f5-accepted:" + ref, labelKey: "installed-f5-receipt:" + ref });
  const binding = createNativeFulfillmentBinding({ enabled: true, transactions: { async run(work) { await query("BEGIN"); try { const result = await work(db); await query("COMMIT"); return result; } catch (error) { await query("ROLLBACK"); throw error; } }, async close() {} }, nativeDispatch: { portKey, providerRef },
    services: { selection, capability: live.adapter.capabilities, provider: live.adapter.dispatch, readiness: async () => ({ ready: true }), now: () => new Date(clock), keys: { request: r => r.requestKey, mappedAttempt: (key, i) => key + ":mapped:" + i, acceptance }, config: { mode: "stage", batchLimit: 1 } }, version: "development-preview", requiredSchema: { version: "fixture", migration: "fixture", objects: [] } });
  live.fake.enqueue("POST /orders", json({ orderId: "f5-external" })); const dispatched = await binding.services.runDispatch(); assert.equal(dispatched.ok, true); assert.equal(dispatched.providerCalls, 1); assert.equal(dispatched.updated, 1);
  assert.deepEqual(await query("SELECT status,external_ref FROM public.fulfillment_dispatch_refs WHERE shipment_id=$1", [shipment]), [{ status: "created", external_ref: "f5-external" }]);
  await query("SELECT public.subscription_delivery_alignment_set_mode('auto_align')"); await query("INSERT INTO public.commerce_order_holds(order_id,reason,status,idempotency_key) VALUES($1,'fulfillment_exception','active','installed-f5-hold')", [order]);
  assert.deepEqual(await query("SELECT state,delivered_at FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1", [order]), [{ state: "protected", delivered_at: null }]);
  const intake = createPostgresFulfillmentProviderIntake({ db, enabled: true, selection, capability: live.adapter.capabilities, observation: live.adapter.observation, pages: live.adapter.reconciliation, orderIdentity: live.adapter.orderIdentity,
    codecs: { normalizeCarrier: ({ carrierRef }) => carrierRef, approveTrackingUrl: () => false, publicUrl: () => null }, keys: { acceptance, stock: ref => "f5:stock:" + ref, handoff: ref => "f5:handoff:" + ref, tracking: (event, number) => "f5:tracking:" + event + ":" + number, exception: (ref, occurrence) => "f5:exception:" + ref + ":" + occurrence } });
  const shipped = webhook({ event: "order.shipped", orderId: "f5-external", fulfilmentNumber: "f5-parcel", occurredAt: shippingAt, shipments: [{ trackingNo: "F5-TRACK", carrier: "CARRIER-A", service: "SERVICE-A" }] });
  assert.equal((await intake.ingest(shipped)).kind, "processed"); assert.deepEqual(await query("SELECT status,delivered_at FROM public.fulfillment_shipments WHERE id=$1", [shipment]), [{ status: "in_transit", delivered_at: null }]);
  const ledger = createPostgresPlatformJobRunLedger(db, { releaseCorrelation: () => ({}), defaultFailureReason: "offline_failed" }), job = { ledger, jobName: "installed-f5-reconcile", invocation: { triggerKind: "scheduler", invocationSource: "offline-installed" }, pageSize: 2 };
  const arrivalPage = json(page([{ orderId: "f5-external", fulfilmentNumber: "f5-parcel", status: "delivered", updatedAt: older, shipments: [{ trackingNo: "F5-TRACK", carrier: "CARRIER-A", service: "SERVICE-A" }] }]));
  live.fake.enqueue("GET /fulfilments", arrivalPage); const polled = await intake.reconcile(job); assert.equal(polled.status, 200); assert.equal(polled.result.checked, 1); assert.equal(polled.result.failures, 0);
  const aligned = await query("SELECT c.state,c.delivered_at,c.aligned_next_cycle_at,s.next_cycle_at FROM public.subscription_delivery_alignment_cases c JOIN public.subscriptions s ON s.id=c.subscription_id WHERE c.predecessor_order_id=$1", [order]);
  assert.equal(aligned.length, 1); assert.equal(aligned[0].state, "aligned"); assert.equal(aligned[0].delivered_at.toISOString(), older); assert.equal(aligned[0].next_cycle_at.toISOString(), new Date(clock + 27 * day).toISOString()); assert.deepEqual(aligned[0].aligned_next_cycle_at, aligned[0].next_cycle_at);
  assert.deepEqual(await query("SELECT status FROM public.fulfillment_inventory_reservations WHERE id=$1", [reservation]), [{ status: "consumed" }]); assert.equal((await query("SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1", [shipment]))[0].delivered_at.toISOString(), older);
  assert.equal((await query("SELECT count(*)::int AS n FROM public.subscription_delivery_alignment_arrivals WHERE shipment_id=$1", [shipment]))[0].n, 1);
  const tables = ["commerce_orders", "commerce_order_holds", "fulfillment_shipments", "fulfillment_shipment_operations", "fulfillment_dispatch_refs", "fulfillment_provider_attempts", "fulfillment_inventory_reservations", "fulfillment_observations", "fulfillment_operator_status_evidence", "fulfillment_operator_receipts", "shipment_external_refs", "subscription_delivery_alignment_arrivals", "subscription_delivery_alignment_cases", "subscriptions", "outbox_events"];
  const snapshot = async () => { const rows = []; for (const table of tables) rows.push(await query("SELECT to_jsonb(t) AS row FROM public." + table + " t ORDER BY to_jsonb(t)::text")); return rows; }, settled = await snapshot(), calls = live.readIoCount();
  assert.equal((await intake.ingest(shipped)).replayed, true); assert.equal((await binding.services.runDispatch()).ok, true); assert.equal(live.readIoCount(), calls); assert.deepEqual(await snapshot(), settled);
  live.fake.enqueue("GET /fulfilments", arrivalPage); assert.equal((await intake.reconcile(job)).status, 200); assert.deepEqual(await snapshot(), settled);
  assert.deepEqual(await intake.ingest({ ...shipped, headers: { authorization: "Bearer wrong-token" } }), { kind: "refused", receiptId: null, counts: { invalidTimestamps: 0, rejectedCorrelationRefs: 0, rejectedTrackingRefs: 0, rejectedTrackingUrls: 0 }, refusal: refusal("untrusted", "verify") }); assert.deepEqual(await snapshot(), settled); assert.equal(live.readIoCount(), calls + 1); live.fake.assertDrained();
  console.log("Fulfillment installed PostgreSQL proof PASS (full adapter certification; paid dispatch, webhook, polling, actual arrival/alignment, replay and refusal)");
} finally { await db.end(); }
`, [connectionString]));
}

/** Offline installed subscription trial with host-owned policies and refusal declarations. */
export function proveSubscriptionsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { renewalIdentity, NATIVE_SUBSCRIPTION_CAPABILITIES, executeRenewalCycle, prepareRenewalAttempt, checkRenewalDeliveryAdmission, propagateRenewalFailure, GOVERNED_US_CADENCE_DAYS, MAX_SUBSCRIPTION_DISCLOSURE_BYTES, GovernedSubscriptionPolicyError, assertGovernedSubscriptionOffer, assertSubscriptionDisclosure, assertActiveSubscriptionRepriceAllowed, RENEWAL_TAX_DEFERRAL_CAP_MS, isRenewalTaxQuoteExpired, isRenewalTaxDeferralCapExceeded } from "@openlup/platform/subscriptions";
import * as contracts from "@openlup/platform/subscriptions/contracts";
assert.deepEqual(Object.keys(contracts), []);
assert.deepEqual([...GOVERNED_US_CADENCE_DAYS], [28, 30, 56, 60]);
assert.equal(MAX_SUBSCRIPTION_DISCLOSURE_BYTES, 65536);
assert.equal(RENEWAL_TAX_DEFERRAL_CAP_MS, 72 * 60 * 60 * 1000);
assert.equal(isRenewalTaxQuoteExpired("2026-12-01T12:00:00.000Z", "2026-12-01T12:00:00.000Z"), true);
assert.equal(isRenewalTaxDeferralCapExceeded(Date.parse("2026-12-01T12:00:00.000Z"), "2026-12-04T12:00:01.000Z"), true);
assertGovernedSubscriptionOffer({ pricingMode: "net_fixed", cadenceDays: 30 });
assert.throws(() => assertGovernedSubscriptionOffer({ pricingMode: "net_fixed", cadenceDays: 14 }), GovernedSubscriptionPolicyError);
assert.equal(assertSubscriptionDisclosure({ disclosureVersion: "v1", renderedDisclosure: "Renews every 30 days." }).disclosureVersion, "v1");
assert.throws(() => assertActiveSubscriptionRepriceAllowed({ pricingMode: "net_fixed", actorKind: "operator" }), GovernedSubscriptionPolicyError);
assert.equal(NATIVE_SUBSCRIPTION_CAPABILITIES.defaultEnabled, false);
assert.equal(NATIVE_SUBSCRIPTION_CAPABILITIES.executorCount, 1);
for (const [capability, refusalCode] of [
  ["multiCyclePrepaid", "multi_cycle_prepaid_unsupported"],
  ["preparedAttemptStore", "native_prepared_attempt_store_unsupported"],
]) assert.deepEqual(NATIVE_SUBSCRIPTION_CAPABILITIES[capability], {supported:false,refusalCode});
for (const capability of ["genericBundleCommands", "commandBoundReceipts"]) assert.deepEqual(NATIVE_SUBSCRIPTION_CAPABILITIES[capability], {supported:true});
const input = {subscriptionId:"subscription",scheduledAt:"2026-10-21T14:00:00+02:00",scheduledInstant:1792584000000};
const identity = {cycleIdempotencyKey:"original:cycle",executionIdempotencyKey:"original:execute",externalIdempotencyKey:"original:external",requestFingerprint:"original:fingerprint"};
assert.equal(renewalIdentity(input, value => { assert.equal(value,input); return identity; }), identity);
for (const mechanism of [executeRenewalCycle, prepareRenewalAttempt, propagateRenewalFailure]) assert.equal(typeof mechanism,"function");
const allowed={allowed:true,state:"clear",reason:"synthetic"};
assert.equal((await checkRenewalDeliveryAdmission({admitDeliveryAlignment:async value=>{assert.equal(value.scheduledAt,input.scheduledAt);return allowed;}},{subscriptionId:input.subscriptionId,nextCycleAt:input.scheduledAt},"now")).admitted,allowed);
console.log("subscriptions consumer passed");
`);
}

/** Offline installed payments trial with host-owned persistence and refusal policy. */
export function provePaymentsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { executePreparedAttemptMechanism, createPaymentServices } from "@openlup/platform/payments";
import { createBundleComposer } from "@openlup/platform/composition";
import * as contracts from "@openlup/platform/payments/contracts";
assert.deepEqual(Object.keys(contracts), []);
let opened = 0, closed = 0;
assert.equal(createPaymentServices({schema:{truth:"unsupported"},openTruth:async()=>{opened++;throw Error("unexpected");}}),null);
const services = createPaymentServices({schema:{truth:"supported"},openTruth:async()=>{
 opened++; return {port:{readEvent:async()=>null},close:async()=>{closed++;}};
}});
assert.equal(opened,0);
assert.equal(await services.run(port=>port.readEvent("event-a")),null);
assert.equal(opened,1); assert.equal(closed,1);
assert.equal(createBundleComposer({blob:()=>null})({}).ports.payments,undefined);
assert.equal(createBundleComposer({blob:()=>null,payments:()=>services})({}).ports.payments,services);
assert.equal(opened,1);


const trace = [];
const stored = {paymentAttemptId:"attempt-a",status:"created",replayed:false,providerAttemptId:null,providerSessionId:null,nextActionKind:null};
const execution = {provider:"provider-a",providerAttemptId:"remote-a",providerSessionId:null,attemptStatus:"processing",nextActionKind:null,requestPayload:{},responsePayload:{}};
const input = {provider:"provider-a",paymentIntentId:"intent-a",providerIdempotencyKey:"host-key",providerRequestFingerprint:"host-fingerprint",providerFlow:"one_time",
 prepareIdempotencyKey:"prepare-a",finalizeIdempotencyKey:"finalize-a",prepareRequestPayload:{},
 executionInput:{idempotencyKey:"execute-a",providerIdempotencyKey:"host-key",providerRequestFingerprint:"host-fingerprint",paymentIntentId:"intent-a",amountMinor:100,currency:"XXX",mode:"one_time"},
 paymentPort:{prepareProviderAttempt:async()=>{trace.push("prepare");return stored;},finalizeProviderAttempt:async(value)=>{trace.push("finalize");assert.equal(value.providerIdempotencyKey,"host-key");return {...stored,status:"processing"};}},
 executionPort:{validateInput:()=>trace.push("validate"),execute:async(value)=>{trace.push("execute");assert.equal(value,input.executionInput);return execution;}}};
const policy = {replayError:()=>Error("in-flight"),isTrustedNoCharge:()=>false,logRetry:()=>{},exhaustedError:e=>e,executionError:e=>e,finalizationError:e=>e};
assert.deepEqual(await executePreparedAttemptMechanism(input,policy),{execution,attempt:{paymentAttemptId:"attempt-a",status:"processing"}});
assert.deepEqual(trace,["validate","prepare","execute","finalize"]);
trace.length=0; stored.replayed=true;
await assert.rejects(()=>executePreparedAttemptMechanism(input,policy),/in-flight/);
assert.deepEqual(trace,["validate","prepare"]);
trace.length=0; input.executionPort.validateInput=()=>{throw Error("invalid-input");};
await assert.rejects(()=>executePreparedAttemptMechanism(input,policy),/invalid-input/);
assert.deepEqual(trace,[]);
`);
}

/** Installed marketing runtime, type-only entry, identity and deep-import refusal. */
export function proveMarketingConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
let constructions = 0;
globalThis.Function = new Proxy(globalThis.Function, { construct() { constructions++; throw Error("CSP Function forbidden"); }, apply() { constructions++; throw Error("CSP Function forbidden"); } });
const marketing = await import("@openlup/platform/marketing");
assert.equal(marketing.partnersB2BInquirySubmitRequestSchema.parse({ company: "North Studio", country: "GB", firstName: "Ada", lastName: "Vale", email: "ada@studio.example" }).country, "GB");
assert.equal(marketing.partnerAcquisitionListRequestSchema.parse({ view: "partner_acquisition_v1" }).limit, 25);
assert.equal(constructions, 0);
`);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as marketing from "@openlup/platform/marketing";
import * as contracts from "@openlup/platform/marketing/contracts";
import * as core from "@openlup/core/marketing/research";
assert.deepEqual(marketing.acquisitionCaseListRequestSchema.parse({ view: marketing.ACQUISITION_CASE_VIEW }), { view: marketing.ACQUISITION_CASE_VIEW, limit: 25 });
assert.equal(marketing.acquisitionCaseListRequestSchema.safeParse({ view: marketing.ACQUISITION_CASE_VIEW, extra: true }).success, false);
assert.deepEqual(marketing.prelaunchAcquisitionListRequestSchema.parse({ view: marketing.PRELAUNCH_ACQUISITION_VIEW, limit: "2" }), { view: marketing.PRELAUNCH_ACQUISITION_VIEW, limit: 2 });
assert.equal(marketing.prelaunchAcquisitionDetailRequestSchema.safeParse({ sourceRef: "case:one" }).success, false);
assert.equal("MARKETING_PRELAUNCH_CONTRACT_VERSION" in marketing, false);
assert.deepEqual(Object.keys(contracts), []);
assert.deepEqual(marketing.partnerAcquisitionListRequestSchema.parse({ view: "partner_acquisition_v1" }), { view: "partner_acquisition_v1", limit: 25 });
const partner = { company: "North Studio", country: "GB", firstName: "Ada", lastName: "Vale", email: "ada@studio.example", phone: null, notes: null, openlupInternalCheck: "silent" };
assert.deepEqual(marketing.partnersB2BInquirySubmitRequestSchema.parse(partner), partner);
assert.equal(marketing.partnersB2BInquirySubmitRequestSchema.safeParse({ ...partner, unknownInternalCheck: "silent" }).success, false);
await assert.rejects(import("@openlup/platform/dist/marketing/partnerAcquisitionSchemas.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
assert.equal(marketing.createNoopAnalytics().trackPageView("/"), undefined);
assert.deepEqual(marketing.createAnalyticsDataLayer().emitAnalyticsEvent("page_view", { page_path: "/" }), { deployment: false, optional: false });
const routes = marketing.createAnalyticsRoutePolicy({ publicPaths: ["/entry"], redirectSources: [], privatePathPrefixes: [], privateAuthPaths: [], capabilityPathPrefixes: [] });
assert.equal(routes.sanitizeDeploymentAnalyticsUrl("/entry?secret=one", "https://host.example"), "https://host.example/entry");
assert.equal(marketing.projectPaidPurchase({ status: "pending" }), null);
assert.equal(marketing.selectMarketingHistoricalConsentTime({ command: { consentedAt: null, listId: null }, state: { consent: "unknown", suppressions: [] }, now: new Date(NaN) }).reason, "consent_time_invalid");
const origin="https://shop.example";
const facts={name:"Example Store",legalName:"Example Company",url:origin,logo:{url:origin+"/logo.png",contentUrl:origin+"/logo.png",width:160,height:60},email:"contact@example.invalid",vatID:"VAT-1",taxID:"TAX-1",areaServed:"Region-A",sameAs:[],contactPoint:{email:"contact@example.invalid",contactType:"support",availableLanguage:["alpha"]},address:{streetAddress:"Example Lane 1",addressLocality:"Example Town",postalCode:"00000",addressRegion:"Region-A",addressCountry:"Territory-A"}};
const node=marketing.organizationLd(origin,"Organization",facts);
assert.equal(node["@id"],origin+"/#organization");
assert.equal(marketing.jsonLdGraph(node,node)["@graph"].length,1);
const hostile={name:"</script><script>probe</script>\\u2028\\u2029"};
const serialized=marketing.serializeJsonLd(hostile);
assert(!serialized.includes("<"));
assert.deepEqual(JSON.parse(serialized),hostile);
const head=marketing.buildHeadDescriptor({origin,route:{id:"home",locale:"alpha",canonicalPath:"/"},routes:[],xDefaultLocale:"alpha",htmlLang:"alpha",title:"Example",description:"Example content",siteName:facts.name,ogImage:origin+"/image.png",ogImageWidth:1200,ogImageHeight:630,twitterHandle:"@example",ogLocale:"alpha",twitterImage:origin+"/card.png",jsonLd:hostile});
assert.deepEqual(head.tags[1],{kind:"link",rel:"canonical",href:origin+"/"});
assert.deepEqual(JSON.parse(head.jsonLd)["@graph"],[hostile]);
for (const [name, value] of Object.entries(core)) assert.equal(marketing[name], value);
for (const name of ["acquisitionCaseSubmitRequestSchema", "acquisitionCaseSubmitResponseSchema", "acquisitionCaseTransitionRequestSchema", "acquisitionCaseTransitionResponseSchema"]) assert.equal(name in marketing, false);
await assert.rejects(import("@openlup/platform/dist/marketing/acquisitionCaseSchemas.js"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
`);
}

/** Installed server factories preserve historical reads and bounded port refusals without pg. */
export function proveMarketingServerConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createAcquisitionCaseHandlers, createAcquisitionCaseActiveCountDirectHandler, createAcquisitionSurveySubmitDirectHandler, createAnalyticsContextHandler } from "@openlup/platform/marketing/server";
import { createBffResponder } from "@openlup/platform/bff";
const calls = [];
const port = { activeCount: async scope => { calls.push(scope); return { ok: true, value: 4 }; } };
const handlers = createAcquisitionCaseHandlers(port);
const respond = createBffResponder();
let status, body;
const res = { setHeader() {}, status(value) { status = value; return this; }, json(value) { body = value; return this; } };
await createAcquisitionCaseActiveCountDirectHandler({ respond, isDirect: () => true, authorize: async () => { throw Error("public count must not authorize"); }, resolveBinding: async () => ({ handlers }) })({ method: "GET" }, res);
assert.equal(status, 200);
assert.deepEqual(body, { ok: true, data: { activeTesterCount: 4 } });
assert.deepEqual(calls, ["public_tester_application"]);
await createAcquisitionSurveySubmitDirectHandler({ respond, authorize: async () => null, resolveBinding: async () => ({ submitSurvey: async () => ({ ok: false, error: { kind: "conflict" } }) }) })({ method: "POST", headers: { "idempotency-key": "survey-key-0001" }, body: { view: "acquisition_survey_v1", caseReference: "acquisition-case:11111111-1111-4111-8111-111111111111", surveyType: "consumer", responseData: { answer: "synthetic" } } }, res);
assert.equal(status, 409);
assert.deepEqual(body, { ok: false, error: { code: "CONFLICT", message: "Acquisition evidence request conflicts with prior state" } });
await createAnalyticsContextHandler({ respond, isEnabled: () => true,
  resolveStore: () => { throw Error("invalid context must not read persistence"); },
  readAccessToken: () => null, resolveTrustedSubject: async () => null,
  capabilityCrypto: { mintToken: () => { throw Error("invalid context must not mint"); }, hashToken: token => token },
  cookieName: "__Host-context", clientIdField: "browserRef",
})({ method: "POST", headers: { host: "shop.example", origin: "https://shop.example" }, body: { granted: true } }, res);
assert.equal(status, 400);
assert.deepEqual(body, { ok: false, error: { code: "BAD_REQUEST", message: "Invalid analytics context" } });
await assert.rejects(import("@openlup/platform/marketing/server/internal"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
const { createMarketingPrivacyContributor, createMarketingPrivacyBindings } = await import("@openlup/platform/marketing/server");
assert.equal(typeof createMarketingPrivacyContributor, "function");
assert.equal(typeof createMarketingPrivacyBindings, "function");
const disabledPrivacy = createMarketingPrivacyBindings({ acquisition: null, remoteErasure: null,
  randomId: () => { throw Error("disabled privacy must not create a case"); } });
assert.equal(disabledPrivacy.contributor, null);
assert.deepEqual(disabledPrivacy.callables, { exportPersonalData: null, assessErasure: null, eraseOrRetain: null });
assert.equal(disabledPrivacy.issues.length, 2);
`);
}

/** Installed type witness for neutral analytics facts and host step literals. */
export function compileMarketingAnalyticsConsumer(consumer: string, compiler: string): void {
  const file = join(consumer, "marketing-analytics.ts");
  writeFileSync(file, [
    'import { createAnalyticsDataLayer, projectPaidPurchase, selectMarketingHistoricalConsentTime } from "@openlup/platform/marketing";',
    'import type { AnalyticsEventMap, PurchaseOrder, MarketingHistoricalConsentCommand } from "@openlup/platform/marketing/contracts";',
    'const analytics = createAnalyticsDataLayer<"choose" | "confirm">();',
    'analytics.pushAnalyticsEvent("configurator_step_view", { step_number: 1, step_name: "choose" });',
    '// @ts-expect-error the host literal union stays closed',
    'analytics.pushAnalyticsEvent("configurator_step_view", { step_number: 1, step_name: "other" });',
    'declare const order: PurchaseOrder;',
    'export const purchase: AnalyticsEventMap["purchase"] | null = projectPaidPurchase(order);',
    'declare const command: MarketingHistoricalConsentCommand;',
    'export const consent = selectMarketingHistoricalConsentTime({ command, state: { consent: "unknown", suppressions: [] }, now: new Date() });',
  ].join("\n"));
  for (const mode of ["NodeNext", "Bundler"]) {
    const configuration = join(consumer, "marketing-analytics-tsconfig.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2020", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
    }, files: [file] }));
    process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
  }
}

/** M11 K1: installed neutral contracts, a successful projection and a strict refusal. */
export function proveCommerceConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { z } from "zod";
import * as commerce from "@openlup/platform/commerce";
import { createCommerceQuotePrimitives, acquisitionCapabilitySchema, acquisitionTermsExpectationSchema } from "@openlup/platform/pricing/browser";
const primitives = createCommerceQuotePrimitives(z.literal("XXX"));
assert.deepEqual(primitives.commerceMoneySchema.parse({ amountMinor: 1, currency: "XXX" }), { amountMinor: 1, currency: "XXX" });
assert(!primitives.commerceMoneySchema.safeParse({ amountMinor: 1, currency: "invalid" }).success);
assert(acquisitionCapabilitySchema.safeParse("subscription-acquisition.v1").success);
assert(!acquisitionCapabilitySchema.safeParse("unsupported").success);
assert(acquisitionTermsExpectationSchema.safeParse({ revision: "example", delivery2DiscountBps: 10000 }).success);
assert(!acquisitionTermsExpectationSchema.safeParse({ revision: "example", delivery2DiscountBps: 10001 }).success);
await assert.rejects(import("@openlup/platform/pricing/browser/internal"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
import * as contracts from "@openlup/platform/commerce/contracts";
import * as server from "@openlup/platform/commerce/server";
assert.equal(typeof server.createAdminCommerceOrdersListHandler, "function");
assert.equal("createAdminCommerceOrdersListHandler" in commerce, false);
assert.equal(typeof server.tryCompensate, "function");
assert.equal("tryCompensate" in commerce, false);
await assert.rejects(import("@openlup/platform/commerce/server/internal"), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });
assert.deepEqual(Object.keys(contracts), []);
const items = commerce.offerAvailabilityRequestItems([{sku:"ITEM-A",slug:"item-a",variantId:"variant-a"}],"subscription");
assert.deepEqual(items,[{sku:"ITEM-A",productSlug:"item-a",variantId:"variant-a",requestedQuantity:1,checkoutMode:"subscription"}]);
assert.equal(commerce.DEFAULT_LOW_STOCK_THRESHOLD,20);
assert.equal(commerce.statusForSellableNow(null),"unknown");
assert.equal(commerce.statusForSellableNow(0),"out_of_stock");
assert.equal(commerce.reasonCodeFor("low_stock"),"low_stock");
assert.equal(commerce.defaultOfferAvailability(items[0]).reasonCode,"static_available");
const availability=commerce.deriveOfferAvailability({...items[0],sellableNow:4,source:"synthetic"});
assert.equal(availability.status,"low_stock");
assert.equal(commerce.availabilityBySku([availability]).get("ITEM-A"),availability);
const schemas = commerce.createOfferAvailabilitySchemas(z.string().min(1), z.string().min(1));
assert(schemas.commerceOfferAvailabilityRequestItemSchema.safeParse(items[0]).success);
assert(!schemas.commerceOfferAvailabilityRequestItemSchema.safeParse({...items[0],requestedQuantity:0}).success);
assert.equal(commerce.commerceOfferVersionSchema.parse("offer-a.v2"),"offer-a.v2");
assert(!commerce.commerceOfferVersionSchema.safeParse("INVALID OFFER").success);
assert.equal(commerce.commerceMinimumUnits({minimumUnits:2},14),2);
assert.equal(commerce.commerceMinimumUnits({},14),14);
assert.deepEqual(commerce.commerceOfferEvidenceSchema.parse({tier:"a",units:2}),{tier:"a",units:2});
assert(!commerce.commerceOfferEvidenceSchema.safeParse({invalid_key:"a"}).success);
assert.equal(commerce.CHECKOUT_PAYMENT_CONTINUATION_TTL_SECONDS,2700);
const commandSchemas=commerce.createCheckoutCommandSchemas({sku:z.string(),paymentIntentStatus:z.literal("created"),paymentAttemptStatus:z.literal("created")});
assert(commandSchemas.checkoutCommandV1Schema.safeParse({version:commerce.CHECKOUT_COMMAND_V1,idempotencyKey:"command-a",mode:"one_time",lines:[{sku:"ITEM-A",quantity:1}],customer:{firstName:"Buyer",lastName:"Example",email:"buyer@example.test",phone:"123456789"},shippingAddress:{street:"Example 12",postalCode:"00000",city:"Example",country:"AA"},currency:"XTS"}).success);

const scopeSchema=z.literal("all_orders"), methodSchema=z.literal("saved");
const defaults=commerce.createCustomerDefaultsSnapshotSchemas({paymentPreferenceScopeSchema:scopeSchema,paymentMethodKindSchema:methodSchema});
assert(!defaults.commerceCustomerDefaultsSnapshotSchema.safeParse({version:commerce.CUSTOMER_DEFAULTS_SNAPSHOT_VERSION,clientId:"invalid"}).success);
assert.equal(commerce.resolveRecoveryDestination({state:"terminal_expired",source:"checkout_expired"}),"fresh_checkout");
assert.throws(()=>{throw new commerce.CommerceOrderDraftUnsupportedMoneyError("zero_payable_unsupported");},
 error=>error instanceof commerce.CommerceOrderDraftUnsupportedMoneyError && error.reason==="zero_payable_unsupported");
`);
}

/** M11 K2: exercise installed Node-only checkout exports without optional peers. */
export function proveCommerceServerConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
const quoteModules = new Set();
registerHooks({ load(url, context, nextLoad) {
  if (url.includes("/@openlup/platform/dist/tax/") ||
    url.endsWith("/dbBackedCommerceQuotePortV2.js") || url.endsWith("/commerceQuoteV2Refusals.js")) quoteModules.add(url);
  return nextLoad(url, context);
} });
const server = await import("@openlup/platform/commerce/server");
assert.deepEqual([...quoteModules], [], "the server entry must leave native quote composition unloaded");
const quotePort = server.createDbBackedCommerceQuotePortV2({ clockToleranceMs: 0, privacyRegistry: {
  contributors: ["destination-receipts", "destination-documents", "tax-calculations"].map(id => ({ id })), missingContributors: [],
} });
assert.deepEqual([...quoteModules], [], "constructing the quote port must leave composition unloaded");
const request = { mode: "one_time" };
const quote = quotePort.createQuote({}, request);
request.mode = "subscription";
assert.deepEqual(await quote, { kind: "refused", code: "tax_invalid_input", field: "/", remedy: "Supply the documented input." });
assert([...quoteModules].some(url => url.endsWith("/tax/index.js")), "first quote must load the tax owner");
for (const name of ["tryCompensate", "createCommerceRuntimeService", "createPaidOrderOrchestration", "createCommerceCheckoutHandler", "createCheckoutQuoteGuard", "createStarterOfferGuard", "resolveCheckoutOffer"]) assert.equal(typeof server[name], "function");
for (const name of ["createOrderDraftRpcPayload", "createCommerceOrderDraftRpcPort", "createManagedCommerceRuntimeOrderPort", "createConfiguratorIntentPersistenceRpcPort", "createCommerceCheckoutResumeQueryPort", "createManagedReservationSweepPort", "createCheckoutCompensationRpcAdapter", "createExpiredCheckoutRecoveryPolicy", "quotesMatchForRecovery", "hashCheckoutRecoveryToken", "generateCheckoutRecoveryToken"]) assert.equal(typeof server[name], "function");
const stockQueries=[];
const physical=server.createOfferAvailabilityPort({from(table){return {select(){return {async in(column,values){stockQueries.push([table,column,values]);return {data:[],error:null};}};}};}},{isStockProvider:kind=>kind==="stock-source"});
assert.deepEqual(await physical.getAvailability({items:[]}),[]);
assert.deepEqual(stockQueries,[]);
assert.equal((await physical.getAvailability({items:[{sku:"ITEM-A",productSlug:"item-a",variantId:"variant-a",requestedQuantity:1,checkoutMode:"one_time"}]}))[0].status,"unknown");
assert.deepEqual(stockQueries.map(([table])=>table),["fulfillment_provider_stock_current","inventory_balances","inventory_reservations"]);
assert.equal(server.classifyCheckoutRecoveryTokenState("expired"), "expired_policy");
assert.equal(server.classifyCheckoutRecoveryTokenState("active"), "continuation");
assert.equal(server.classifyCheckoutRecoveryTokenState("unknown"), "refused");
assert.equal(server.hashCheckoutRecoveryToken("token"), "3c469e9d6c5875d37a43f353d4f88e61fcf812c66eee3457465a40b0da4153e0");
const sweepCalls = [];
const sweep = server.createManagedReservationSweepPort({ async rpc(name, args) { sweepCalls.push([name, args]); return { data: { sweep: { skippedSubscription: 1 } }, error: null }; } });
assert.equal((await sweep.sweep({ now: "synthetic-instant", limit: 3 })).skippedSubscription, 1);
assert.deepEqual(sweepCalls, [["commerce_sweep_expired_reservation_holds", { p_idempotency_prefix: "commerce-reservation-sweep-run", p_now: "synthetic-instant", p_limit: 3 }]]);
const codec = server.createCheckoutPaymentContinuationCodec("synthetic-root-at-least-thirty-two-bytes", { cookieName: "__Host-example_continuation", executionRails: ["embedded", "redirect"] });
assert(codec);
const claims = { journeyId: "checkout:11111111-1111-4111-8111-111111111111", orderId: "22222222-2222-4222-8222-222222222222", clientId: "33333333-3333-4333-8333-333333333333", paymentIntentId: "44444444-4444-4444-8444-444444444444", paymentAttemptId: "55555555-5555-4555-8555-555555555555", executionRail: "embedded" };
const cookie = codec.issue(claims);
assert.deepEqual(codec.verifyCookieHeader(cookie.setCookie.split(";")[0]), cookie.claims);
await assert.rejects(server.resolveCheckoutOffer(undefined, { offerVersion: "offer-a" }, "one_time"), error => error instanceof server.CheckoutOfferRefusedError && error.reason === "offer_version_unsupported");
const calls = [];
await server.tryCompensate({
  async releaseOrderReservations(input) { calls.push(["release", input]); return { releasedCount: 1 }; },
  async cancelUnstartedPromotionOrder(input) { calls.push(["promotion", input]); return { cancelled: false }; },
  async cancelAbandonedOrder(input) { calls.push(["abandon", input]); return { cancelled: true }; },
}, "intent-key", "order-1");
assert.deepEqual(calls, [
  ["release", { idempotencyKey: "intent-key:checkout-compensation", orderId: "order-1", reason: "checkout_orchestration_failed" }],
  ["promotion", { idempotencyKey: "intent-key", orderId: "order-1", reason: "checkout_orchestration_failed_before_runtime" }],
  ["abandon", { idempotencyKey: "intent-key", orderId: "order-1", reason: "checkout_orchestration_failed_before_provider_dispatch" }],
]);
`);
}

/** Useful operations proof from the installed artifact; no provider or optional SDK is loaded. */
export function proveOperationsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as operations from "@openlup/platform/operations";
import * as contracts from "@openlup/platform/operations/contracts";
import * as server from "@openlup/platform/operations/server";
assert.deepEqual(Object.keys(contracts), []);
assert.equal(operations.buildAlertsOverview([], null, new Date("2026-10-26T12:00:00Z")).health, "unknown");
const calls=[];
const clients=operations.createOperationsClients(async (path,schema,options)=>{
  calls.push({path,options});
  return schema.parse(path.endsWith("/update")?{key:options.body.key,saved:true}:{settings:{"jobs.enabled":true},adminUsers:[]});
});
assert.deepEqual(await clients.getAdminSettings("synthetic-token"),{settings:{"jobs.enabled":true},adminUsers:[]});
assert.deepEqual(await clients.updateAdminSetting("synthetic-token",{key:"jobs.enabled",value:false}),{key:"jobs.enabled",saved:true});
assert.equal(calls[0].options.headers.get("authorization"),"Bearer synthetic-token");
assert.equal(calls[1].options.method,"POST");
const receipts=new Map();let writes=0;
const executor={async query(sql,values){
  if(!sql.includes("platform_control_set_control"))return {rows:[]};
  const [operator,key,fingerprint]=values;
  assert.equal(operator,"operator");assert.match(fingerprint,/^[a-f0-9]{64}$/);
  const prior=receipts.get(key);
  if(prior){if(prior.fingerprint!==fingerprint)throw Object.assign(Error("private database details"),{code:"23505"});return {rows:[{...prior.row,replayed:true}]};}
  writes++;const row={action:"set-control",replayed:false,revision:writes,recorded_at:"2026-10-26T12:00:00Z"};receipts.set(key,{fingerprint,row});return {rows:[row]};
}};
function response(){return {statusCode:0,payload:null,headers:{},setHeader(name,value){this.headers[name]=value;},status(code){this.statusCode=code;return this;},json(value){this.payload=value;return this;},end(){return this;}};}
const command={action:"set-control",idempotencyKey:"control-key",controlKey:"jobs.enabled",enabled:true};
const handler=server.createPlatformControlPlaneHandler({port:server.createPlatformControlPlanePort(executor,"operator"),authorizeAdmin:async()=>true,responseRequestId:()=>"request-operations"});
let res=response();await handler({method:"POST",body:command},res);assert.equal(res.statusCode,200);assert.equal(res.payload.data.replayed,false);assert.equal(res.headers["x-request-id"],"request-operations");
res=response();await handler({method:"POST",body:command},res);assert.equal(res.payload.data.replayed,true);assert.equal(writes,1);
res=response();await handler({method:"POST",body:{...command,enabled:false}},res);assert.equal(res.statusCode,409);assert(!JSON.stringify(res.payload).includes("private database details"));assert.equal(writes,1);
res=response();await handler({method:"POST",body:{...command,enabled:"wrong"}},res);assert.equal(res.statusCode,400);assert.equal(writes,1);
res=response();await server.createPlatformControlPlaneHandler({port:server.createPlatformControlPlanePort(executor,"operator"),authorizeAdmin:async()=>false})({method:"POST",body:command},res);assert.equal(res.statusCode,401);assert.equal(writes,1);
res=response();await server.createPlatformControlPlaneHandler({port:{readControlPlane:async()=>({controls:"invalid"}),mutateControlPlane:async()=>null},authorizeAdmin:async()=>true})({method:"GET"},res);assert.equal(res.statusCode,502);
let heartbeats=0;
const port={readControlPlane:async()=>({controls:[],alerts:[],jobs:[{jobName:"refresh-example",enabled:true,lastStatus:"failed"}]}),mutateControlPlane:async()=>{heartbeats++;return {replayed:false};}};
const dry=await server.runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),true);assert.equal(dry.body.health,"degraded");assert.equal(heartbeats,0);
const tick=await server.runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),false);assert.equal(tick.body.heartbeatRecorded,true);assert.equal(heartbeats,1);
await assert.rejects(import("@openlup/platform/operations/server/internal"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
`);
}

/** Installed server entry: actual private bytes, replay and injected-row refusals without peers. */
export function provePortabilityConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import * as portability from "@openlup/platform/portability";
assert.deepEqual(Object.keys(portability).sort(),["ObjectTransferError","PostgresTransferError","captureCompatiblePostgresRows","copyTransferObjects","createFilesystemTransferObjects","restoreCompatiblePostgresRows"].sort());
const {copyTransferObjects,createFilesystemTransferObjects,captureCompatiblePostgresRows,restoreCompatiblePostgresRows}=portability;
const root=await mkdtemp(join(await realpath(process.cwd()),"portability-"));
try {
 const bytes=Buffer.from("private installed object"),object={key:"nested/private",version:"v1",bytes:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),metadata:{contentType:"application/octet-stream"},access:"source-private"};
 const source=await createFilesystemTransferObjects({root:join(root,"source"),maximumObjectBytes:1024,access:"source-private"});
 const targetOptions={root:join(root,"target"),maximumObjectBytes:1024,access:"target-private"};
 let destination=await createFilesystemTransferObjects(targetOptions);
 await source.createIfAbsent(object,bytes);
 const input={inventory:{sourceId:"installed-source",snapshot:{kind:"quiesced",id:"snapshot-1"},objects:[object]},source,destination,accessMapping:{"source-private":"target-private"},maximumObjectBytes:1024,maximumTotalBytes:1024};
 await assert.rejects(copyTransferObjects({...input,checkpoint:async()=>{throw Error("checkpoint interrupted");}}),/checkpoint interrupted/,"installed byte copy must reach verified checkpoint");
 destination=await createFilesystemTransferObjects(targetOptions);
 assert.deepEqual(await copyTransferObjects({...input,destination}),{copied:0,replayed:1,verifiedKeys:[object.key]});
 const read=await destination.read(object.key,"v1"),chunks=[];for await(const chunk of read.body)chunks.push(chunk);
 assert.deepEqual(Buffer.concat(chunks),bytes);
 assert.deepEqual(read.object,{...object,access:"target-private",lineage:{sourceId:"installed-source",snapshotId:"snapshot-1",sourceVersion:"v1"}});
 await assert.rejects(destination.read("absent"),{code:"absent"});
 await assert.rejects(destination.read(object.key,"v2"),{code:"version_conflict"});
 await assert.rejects(destination.createIfAbsent({...object,key:"public",access:"public"},bytes),{code:"denied"});
 const raw='{"id":"11111111-1111-4111-8111-111111111111","payload":{"large":9007199254740993}}';
 const columns=[{name:"id",type:"uuid",key:true,generated:"",identity:""},{name:"payload",type:"jsonb",key:false,generated:"",identity:""}];
 let stored=false,trigger=false,conflict=false;
 const db={async query(sql,values){
  if(sql.includes("transaction_read_only"))return {rows:[{readonly:"on",isolation:"repeatable read"}]};
  if(sql.includes("session_replication_role"))return {rows:[{mode:"origin"}]};
  if(sql.includes("pg_catalog.pg_attribute"))return {rows:columns};
  if(sql.includes("pg_catalog.pg_trigger"))return {rows:trigger?[{}]:[]};
  if(sql.startsWith("SELECT to_jsonb(t)::text"))return {rows:[{value:raw}]};
  if(sql.startsWith("INSERT")){assert.equal(values[0],raw);const prior=stored;stored=true;return {rows:prior?[]:[{inserted:1}]};}
  if(sql.startsWith("SELECT to_jsonb(t) ="))return {rows:[{identical:!conflict}]};
  assert(sql.startsWith("SET LOCAL")||sql.startsWith("LOCK TABLE"));return {rows:[]};
 }};
 const packet=await captureCompatiblePostgresRows({source:{withSnapshot:work=>work(db)},sourceId:"injected-source",catalogueId:"injected-profile",tables:["outbox_events"],maximumRows:10,maximumBytes:1024});
 assert.equal(packet.tables[0].rows[0],raw);
 const restore={target:{withTransaction:work=>work(db)},catalogueId:"injected-profile",packet};
 assert.equal((await restoreCompatiblePostgresRows(restore)).inserted,1);
 assert.equal((await restoreCompatiblePostgresRows(restore)).replayed,1);
 trigger=true;await assert.rejects(restoreCompatiblePostgresRows(restore),{code:"insert_trigger_requires_owner"});
 trigger=false;conflict=true;await assert.rejects(restoreCompatiblePostgresRows(restore),{code:"target_conflict"});
} finally {await rm(root,{recursive:true,force:true});}
`);
}

/** Installed lifecycle operations retain file ownership and finite legacy-role refusals. */
export function proveLifecycleConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {promises as fs} from "node:fs";
import {join} from "node:path";
import {pathToFileURL} from "node:url";
import * as lifecycle from "@openlup/platform/lifecycle";
assert.deepEqual(Object.keys(lifecycle).sort(),["APP_VERIFICATION_BOUNDARY","AppUpgradeConflictError","applyAppUpgrade","digestStorefrontFiles","evaluateStorefrontFlow","inspectLegacyPostgresInstallRoles","parseStorefrontProofFile","parseStorefrontVerdict","planAppUpgrade","purchaseContinuationFlow","storefrontCapabilities","storefrontProofFileJsonSchema","storefrontSellStatus","storefrontVerdictJsonSchema","verifyApp"]);
assert.ok(Object.isFrozen(lifecycle.storefrontCapabilities)&&lifecycle.storefrontCapabilities.length>0&&lifecycle.storefrontCapabilities.every((entry)=>typeof entry.level==="string"));
const roleRequest={migrationLogin:"migration",runtimeLogin:"migration",roleMode:"installer-managed"};
const role={name:"migration",login:true,superuser:true,inherit:false,createRole:false,createDatabase:false,replication:false,bypassRls:false};
const observed={database:"synthetic",currentUser:"migration",sessionUser:"migration",roles:[role],memberships:[]};
let queries=0;
const query=async(sql,values)=>{queries++;assert.ok(sql.startsWith("SELECT "));assert.deepEqual(values,[["anon","authenticated","platform_acquisition_owner","platform_acquisition_runtime","migration"]]);return {rows:[observed]};};
const qualified=await lifecycle.inspectLegacyPostgresInstallRoles({query},roleRequest);
assert.equal(queries,1);assert.equal(qualified.scope,"legacy-fresh-bootstrap-role-prerequisites");
assert.equal(qualified.rolePrerequisitesMet,true);assert.deepEqual(qualified.blockers,[]);
const refused=await lifecycle.inspectLegacyPostgresInstallRoles({query:async()=>({rows:[{...observed,roles:[{...role,superuser:false}]}]})},roleRequest);
assert.equal(refused.rolePrerequisitesMet,false,"installed role observation must retain superuser refusal");
assert.deepEqual(refused.blockers,[{code:"legacy_bootstrap_requires_superuser"}]);
await assert.rejects(lifecycle.inspectLegacyPostgresInstallRoles({query:async()=>{throw new Error("synthetic private driver detail");}},roleRequest),{message:"postgres_install_observation_failed"});
const root=await fs.mkdtemp(join(await fs.realpath(process.cwd()),"app-upgrade-"));
try {
 const from={version:"example-N-1",schema:{min:1,max:2},files:{"generated/entry.mjs":"export const revision = 1;\\n","generated/second.txt":"old\\n","theme.css":"original\\n"}};
 const to={version:"example-N",schema:{min:1,max:2},files:{"generated/entry.mjs":"export const revision = 2;\\n","generated/second.txt":"new\\n","theme.css":"original\\n"}};
 await fs.mkdir(join(root,"generated"));
 for(const [path,bytes] of Object.entries(from.files))await fs.writeFile(join(root,path),bytes);
 await fs.writeFile(join(root,"brand.txt"),"adopter brand");
 await fs.writeFile(join(root,"theme.css"),"adopter theme");
 const input={root,from,to,schemaVersion:2};
 assert.deepEqual((await lifecycle.planAppUpgrade(input)).conflicts,[]);
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),from.files["generated/entry.mjs"],"planning must not write");
 await fs.writeFile(join(root,"generated/entry.mjs"),"local managed edit");
 await assert.rejects(lifecycle.applyAppUpgrade(input),lifecycle.AppUpgradeConflictError);
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),"local managed edit");
 assert.equal(await fs.readFile(join(root,"generated/second.txt"),"utf8"),from.files["generated/second.txt"],"conflict must precede other writes");
 await fs.writeFile(join(root,"generated/entry.mjs"),from.files["generated/entry.mjs"]);
 const child=\`import {promises as fs} from "node:fs";import {applyAppUpgrade} from "@openlup/platform/lifecycle";const rename=fs.rename.bind(fs);fs.rename=async(...args)=>{await rename(...args);process.kill(process.pid,"SIGKILL");await new Promise(()=>{});};await applyAppUpgrade(JSON.parse(process.argv[1]));\`;
 assert.throws(()=>execFileSync(process.execPath,["--input-type=module","-e",child,JSON.stringify(input)],{cwd:process.cwd(),timeout:5000,stdio:["ignore","pipe","pipe"]}),error=>error.signal==="SIGKILL","installed app upgrade must reach atomic replacement");
 assert.equal(await fs.readFile(join(root,"generated/entry.mjs"),"utf8"),to.files["generated/entry.mjs"]);
 assert.deepEqual((await lifecycle.applyAppUpgrade(input)).applied,["generated/second.txt"]);
 assert.deepEqual((await lifecycle.applyAppUpgrade(input)).applied,[]);
 assert.equal((await import(pathToFileURL(join(root,"generated/entry.mjs")).href)).revision,2);
 assert.equal(await fs.readFile(join(root,"brand.txt"),"utf8"),"adopter brand");
 assert.equal(await fs.readFile(join(root,"theme.css"),"utf8"),"adopter theme");
 await assert.rejects(lifecycle.applyAppUpgrade({...input,schemaVersion:3}),lifecycle.AppUpgradeConflictError);
 await assert.rejects(import("@openlup/platform/lifecycle/internal"),{code:"ERR_PACKAGE_PATH_NOT_EXPORTED"});
} finally {await fs.rm(root,{recursive:true,force:true});}
`);
}

/** Two separate methods keep their own request and result shapes in both module-resolution modes. */
export function compileOperationsConsumer(consumer: string, compiler: string): void {
  const file=join(consumer,"operations-types.ts");
  writeFileSync(file,`
import { createOperationsClients } from "@openlup/platform/operations";
import type { OperationsRequestBff } from "@openlup/platform/operations";
import type { PlatformControlPlanePort } from "@openlup/platform/operations/contracts";
import { runPlatformWatchdog } from "@openlup/platform/operations/server";
declare const requestBff: OperationsRequestBff;
const clients=createOperationsClients(requestBff);
const setting: {key:string;saved:true}=await clients.updateAdminSetting("token",{key:"enabled",value:true});
const pipeline: {emailSendCount:number}=await clients.getAdminPipeline("token");
// @ts-expect-error a setting write does not return a pipeline result
const wrong: {emailSendCount:number}=await clients.updateAdminSetting("token",{key:"enabled",value:true});
// @ts-expect-error values remain the existing scalar setting contract
clients.updateAdminSetting("token",{key:"enabled",value:{invented:true}});
declare const control: PlatformControlPlanePort;
control.mutateControlPlane({action:"set-control",idempotencyKey:"key",controlKey:"enabled",enabled:true});
// @ts-expect-error heartbeat inputs cannot masquerade as control writes
control.mutateControlPlane({action:"set-control",idempotencyKey:"key",health:"healthy"});
declare const ledgerPort: import("@openlup/platform/operations/contracts").AlertLedgerPort;
declare const sinkPort: import("@openlup/platform/operations/contracts").AlertSinkPort;
runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant",sample:7})},ledgerPort,sinkPort,catalog:[{name:"example"}],checkOnly:true,evaluate(snapshot,catalog){const sample:number=snapshot.sample;const name:string=catalog[0].name;void sample;void name;return [];}});
declare const hostLedger: import("@openlup/platform/operations/contracts").AlertLedgerPort<"operator-pager">;
declare const hostSink: import("@openlup/platform/operations/contracts").AlertSinkPort<"operator-pager">;
const hostDecision: import("@openlup/platform/operations/contracts").AlertDecision<"operator-pager">={dedupeKey:"example",severity:"p0",owner:"ops",runbookUrl:"/runbook",title:"Example",message:"Synthetic",channels:["operator-pager"],payload:{}};
const hostRun=await runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant"})},ledgerPort:hostLedger,sinkPort:hostSink,catalog:[],checkOnly:false,evaluate:()=>[hostDecision]});
const hostChannel: "operator-pager"=hostRun.decisions[0].channels[0];
// @ts-expect-error the host sink preserves its own channel key
hostSink.send({...hostDecision,channels:["other-channel"]},{id:"alert",dedupeKey:"example",status:"open",severity:"p0",lastNotifiedAt:null});
const otherDecision: import("@openlup/platform/operations/contracts").AlertDecision<"other-channel">={...hostDecision,channels:["other-channel"]};
// @ts-expect-error composition cannot widen a narrow host sink/ledger to another channel
runPlatformWatchdog({evidencePort:{collectSnapshot:async()=>({checkedAt:"instant"})},ledgerPort:hostLedger,sinkPort:hostSink,catalog:[],checkOnly:false,evaluate:()=>[otherDecision]});
void setting;void pipeline;void wrong;void hostChannel;
`);
  const configuration=join(consumer,"operations-types.json");
  for(const [module,moduleResolution] of [["NodeNext","NodeNext"],["ESNext","Bundler"]]) {
    writeFileSync(configuration,JSON.stringify({compilerOptions:{module,moduleResolution,target:"ES2022",strict:true,noEmit:true,skipLibCheck:false,types:["node"],typeRoots:[join(consumer,"node_modules/@types")]},files:[file]}));
    command(process.execPath,[compiler,"-p",configuration],consumer,isolatedConsumerEnv());
  }
}

export function compileConsumer(consumer: string, entries: readonly string[], compiler: string): void {
  const file = join(consumer, "consumer.ts");
  const surfaces = entries.map((name, index) => `import type * as Entry${index} from "@openlup/platform/${name}";\nexport type Surface${index} = typeof Entry${index};`);
  if (entries.includes("tax") && entries.includes("tax/contracts")) surfaces.push(
    'import { localRateTable, makeTaxQuoteRequest, runTaxAdapterConformance, type LocalRateTableOptionsV1, type TaxConformanceSubjectV1 } from "@openlup/platform/tax";',
    'import { taxQuoteRequestV1Schema, type TaxCalculationPort, type TaxQuoteInputV1 } from "@openlup/platform/tax/contracts";',
    'declare const options: LocalRateTableOptionsV1, subject: TaxConformanceSubjectV1, taxInput: TaxQuoteInputV1;',
    'const taxAdapter: TaxCalculationPort = localRateTable(options);',
    'export const taxQualification = () => runTaxAdapterConformance(subject);',
    'export const taxQuote = taxAdapter.quote(taxQuoteRequestV1Schema.parse(makeTaxQuoteRequest("quote", taxInput)));',
  );
  if (entries.includes("tax/stripe")) surfaces.push(
    'import { createStripeTaxAdapter, makeStripeTaxRequestDigest, type StripeTaxAdapterOptions } from "@openlup/platform/tax/stripe";',
    'declare const taxProviderOptions: StripeTaxAdapterOptions;',
    'export const configuredTaxProvider = () => createStripeTaxAdapter(taxProviderOptions);',
    'export const reserveTaxEffect = makeStripeTaxRequestDigest;',
  );
  if (entries.includes("marketing") && entries.includes("marketing/contracts")) surfaces.push([
    'import { acquisitionCaseListRequestSchema, prelaunchAcquisitionListRequestSchema, buildHeadDescriptor, organizationLd } from "@openlup/platform/marketing";',
    'import type { AcquisitionCaseListRequest, AcquisitionNewsletterConsentEvent, MarketingResearchSurveySubmitPort, AcquisitionCasePort, AcquisitionEvidencePort, PrelaunchAcquisitionListRequest, ContactContent, LegalDocumentContent, PrivacyProcessorDisclosure } from "@openlup/platform/marketing/contracts";',
    'import { partnerAcquisitionListRequestSchema, partnersB2BInquirySubmitRequestSchema } from "@openlup/platform/marketing";',
    'import type { PartnerAcquisitionPort, PartnerAcquisitionListRequest, PartnersB2BInquirySubmitRequest } from "@openlup/platform/marketing/contracts";',
    'export const partnerList: PartnerAcquisitionListRequest = partnerAcquisitionListRequestSchema.parse({ view: "partner_acquisition_v1" });',
    'export const partnerSubmit: PartnersB2BInquirySubmitRequest = partnersB2BInquirySubmitRequestSchema.parse({ company: "North Studio", country: "GB", firstName: "Ada", lastName: "Vale", email: "ada@studio.example" });',
    'declare const partnerPort: PartnerAcquisitionPort;',
    'export const partnerRows = partnerPort.list({ ...partnerList, actorRef: "actor" });',
    'export const partnerCaptured = partnerPort.submit({ request: partnerSubmit, idempotencyKey: "partner-key", requesterKey: "requester", policyVersion: "privacy-v1", sourcePath: "/partners/b2b-inquiries", acceptedAt: "2026-01-12T10:00:00Z" });',
    'export const marketingRequest: AcquisitionCaseListRequest = acquisitionCaseListRequestSchema.parse({ view: "acquisition_case_v1" });',
    '// @ts-expect-error parsed default is required in the output type',
    'export const missingMarketingLimit: AcquisitionCaseListRequest = { view: "acquisition_case_v1" };',
    'export const prelaunchRequest: PrelaunchAcquisitionListRequest = prelaunchAcquisitionListRequestSchema.parse({ view: "prelaunch_acquisition_v1" });',
    'declare const casePort: AcquisitionCasePort;',
    'export const caseList = casePort.list({ actorRef: "actor:one", scope: "public_tester_application", limit: 25 });',
    '// @ts-expect-error retired submission is application-owned',
    'casePort.submit({});',
    'declare const evidencePort: AcquisitionEvidencePort;',
    'export const surveyList = evidencePort.listSurveys({ actorReference: "actor:one", view: "acquisition_survey_v1", limit: 50 });',
    'declare const marketingEvent: AcquisitionNewsletterConsentEvent;',
    'export const explicitConsent: boolean = marketingEvent.explicitOptInEvidence;',
    'declare const surveyPort: MarketingResearchSurveySubmitPort;',
    'export const surveyResult = surveyPort.submitSurveyResponse({ surveyType: "consumer", responseData: { answer: true } });',
    'declare const contact: ContactContent;',
    'export const processor: PrivacyProcessorDisclosure = { processorName: "Example Processor", purpose: "Example purpose", dataCategories: ["Example data"] };',
    'export const legal: LegalDocumentContent = { title: "Example document", intro: "Example introduction", sections: [{ title: "Example section", body: "Example body" }] };',
    'export const contactInput: ContactContent = { organization: contact.organization, supportEmail: "support@example.invalid", addressLine: "Example address", registrationIdentifiers: [] };',
    'export const siteIdentity = contact.organization.name;',
    'export const processorName = processor.processorName;',
    'export const head = buildHeadDescriptor({ origin: "https://shop.example", route: { id: "home", locale: "alpha", canonicalPath: "/" }, routes: [], xDefaultLocale: "alpha", htmlLang: "alpha", title: "Example", description: "Example content", siteName: "Example Store", ogImage: "https://shop.example/image.png", ogImageWidth: 1200, ogImageHeight: 630, twitterHandle: "@example", ogLocale: "alpha", twitterImage: "https://shop.example/card.png", jsonLd: organizationLd("https://shop.example", "Organization", contact.organization) });',
    '// @ts-expect-error organization facts are required for contact content',
    'const missingContact: ContactContent = { supportEmail: "support@example.invalid", addressLine: "Example address", registrationIdentifiers: [] };',
    '// @ts-expect-error legal document sections are required',
    'const missingSections: LegalDocumentContent = { title: "Example", intro: "Example introduction" };',
    '// @ts-expect-error processor data categories are required',
    'const missingCategories: PrivacyProcessorDisclosure = { processorName: "Example", purpose: "Example purpose" };',
    'void missingContact; void missingSections; void missingCategories;',
  ].join("\n"));
  if (entries.includes("marketing/server")) surfaces.push([
    'import { createAcquisitionCaseHandlers, createAcquisitionCaseActiveCountDirectHandler } from "@openlup/platform/marketing/server";',
    'import type { AcquisitionCasePort as ServerAcquisitionCasePort, AcquisitionCaseDirectDeps } from "@openlup/platform/marketing/server";',
    'declare const acquisitionPort: ServerAcquisitionCasePort;',
    'declare const acquisitionDirect: AcquisitionCaseDirectDeps;',
    'export const acquisitionHandlers = createAcquisitionCaseHandlers(acquisitionPort);',
    'export const acquisitionCount = createAcquisitionCaseActiveCountDirectHandler(acquisitionDirect);',
  ].join("\n"));
  if (entries.includes("lifecycle")) surfaces.push([
    'import { planAppUpgrade, applyAppUpgrade, inspectLegacyPostgresInstallRoles } from "@openlup/platform/lifecycle";',
    'import type { AppVersionSnapshot, AppUpgradeInput, AppUpgradePlan, PostgresInstallQuery, LegacyPostgresInstallRequest, LegacyPostgresInstallRoleReport } from "@openlup/platform/lifecycle";',
    'declare const from: AppVersionSnapshot; declare const to: AppVersionSnapshot;',
    'const upgrade: AppUpgradeInput = { root: "/example-app", from, to, schemaVersion: 2 };',
    'export const plannedUpgrade: Promise<AppUpgradePlan> = planAppUpgrade(upgrade);',
    'export const appliedUpgrade = applyAppUpgrade(upgrade);',
    'declare const roleDb: PostgresInstallQuery;',
    'const roleRequest: LegacyPostgresInstallRequest = { migrationLogin: "migration", runtimeLogin: "migration", roleMode: "installer-managed" };',
    'export const legacyRoles: Promise<LegacyPostgresInstallRoleReport> = inspectLegacyPostgresInstallRoles(roleDb, roleRequest);',
    '// @ts-expect-error qualification modes are explicit and do not imply install readiness',
    'inspectLegacyPostgresInstallRoles(roleDb, { ...roleRequest, roleMode: "ready" });',
    '// @ts-expect-error schema admission uses an explicit integer ordinal',
    'planAppUpgrade({ ...upgrade, schemaVersion: "2" });',
  ].join("\n"));
  if (entries.includes("portability")) surfaces.push([
    'import { captureCompatiblePostgresRows, restoreCompatiblePostgresRows, copyTransferObjects } from "@openlup/platform/portability";',
    'import type { CompatiblePostgresSnapshot, CompatiblePostgresTarget, CompatiblePostgresPacket, TransferObjectInventory, TransferObjectStore } from "@openlup/platform/portability";',
    'declare const source: CompatiblePostgresSnapshot; declare const target: CompatiblePostgresTarget;',
    'export const captured: Promise<CompatiblePostgresPacket> = captureCompatiblePostgresRows({source,sourceId:"source",catalogueId:"catalogue",tables:["outbox_events"],maximumRows:10,maximumBytes:1024});',
    'export const restored = restoreCompatiblePostgresRows({target,catalogueId:"catalogue",packet:await captured});',
    'declare const inventory: TransferObjectInventory; declare const objects: TransferObjectStore;',
    'export const copied = copyTransferObjects({inventory,source:objects,destination:objects,accessMapping:{private:"private"},maximumObjectBytes:1024,maximumTotalBytes:1024});',
    '// @ts-expect-error migration ledgers are not compatible data candidates',
    'captureCompatiblePostgresRows({source,sourceId:"source",catalogueId:"catalogue",tables:["platform_schema_migrations"],maximumRows:10,maximumBytes:1024});',
  ].join("\n"));
  if (entries.includes("commerce/server")) surfaces.push([
    'import { tryCompensate, createDbBackedCommerceQuotePortV2 } from "@openlup/platform/commerce/server";',
    'import type { CheckoutCompensationPort, CommerceQuotePortV2, CommerceQuoteV2Request, DbBackedCommerceQuotePortV2Deps, QuoteOwnerContext, QuoteOutcome } from "@openlup/platform/commerce/server";',
    'declare const compensationPort: CheckoutCompensationPort;',
    'export const compensationResult: Promise<void> = tryCompensate(compensationPort, "intent-key", "order-1");',
    'declare const deps: DbBackedCommerceQuotePortV2Deps, owner: QuoteOwnerContext, request: CommerceQuoteV2Request;',
    'const quotes: CommerceQuotePortV2 = createDbBackedCommerceQuotePortV2(deps);',
    'export const nativeQuote: Promise<QuoteOutcome> = quotes.createQuote(owner, request);',
  ].join("\n"));
  if (entries.includes("commerce/server/destinations")) surfaces.push([
    'import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";',
    'import type { DestinationDocument, DestinationQueryExecutor } from "@openlup/platform/commerce/server/destinations";',
    'declare const destinationDb: DestinationQueryExecutor;',
    'const destinationPort = createPostgresDestinationPort(destinationDb);',
    'export const destination: DestinationDocument = await destinationPort.read("order", "order-1");',
  ].join("\n"));
  if (entries.includes("commerce") && entries.includes("commerce/contracts")) surfaces.push([
    'import { offerAvailabilityRequestItems } from "@openlup/platform/commerce";',
    'import type { CommerceOfferAvailabilityPort } from "@openlup/platform/commerce/contracts";',
    'export const commerceItems = offerAvailabilityRequestItems([], "one_time");',
    'declare const commercePort: CommerceOfferAvailabilityPort;',
    'export const commerceResult = commercePort.getAvailability({ items: commerceItems });',
    '// @ts-expect-error checkout mode is a closed contract',
    'offerAvailabilityRequestItems([], "unsupported");',
  ].join("\n"));
  if (entries.includes("account-support") && entries.includes("account-support/contracts")) surfaces.push([
    'import { createAccountReadFacade } from "@openlup/platform/account-support";',
    'import type { AccountReadPort, InvoiceAccessPort, NativeOperatorSubscriptionResult } from "@openlup/platform/account-support/contracts";',
    'export const nativeRefusal: NativeOperatorSubscriptionResult = { outcome: "refused", refusalCode: "operator_subscription_authority_unavailable" };',
    'const accountRead: AccountReadPort<{ revision: string }, { orders: string[] }, { orderId: string }> = createAccountReadFacade({ account: { getAccount: async () => ({ revision: "original" }) }, orders: { listOrders: async () => ({ orders: [] }), getOrderDetail: async (_userId, orderId) => ({ orderId }) } });',
    'export const accountResult = accountRead.listOrders("principal-a", { limit: 17 });',
    '// @ts-expect-error cursor pagination is not an owner capability',
    'accountRead.listOrders("principal-a", { limit: 17, cursor: "invented" });',
    'declare const invoiceAccess: InvoiceAccessPort;',
    '// @ts-expect-error account and order scope are required for download authorization',
    'invoiceAccess.resolveDownload({ documentRef: "document-a" });',
  ].join("\n"));
  // The composer's structural payments slot must accept the payments factory result for typed hosts.
  if (entries.includes("composition") && entries.includes("payments")) surfaces.push([
    'import { createBundleComposer } from "@openlup/platform/composition";',
    'import type { createPaymentServices } from "@openlup/platform/payments";',
    "declare const services: NonNullable<ReturnType<typeof createPaymentServices>>;",
    "export const composedWithPayments = createBundleComposer({ blob: () => null, payments: () => services });",
  ].join("\n"));
  if (entries.includes("fulfillment") && entries.includes("fulfillment/contracts") && entries.includes("composition")) surfaces.push([
    'import { createFulfillmentServices } from "@openlup/platform/fulfillment";',
    'import { createFulfillmentContribution, createBundleComposer as composeFulfillment } from "@openlup/platform/composition";',
    'import type { FulfillmentServicesOptions, FulfillmentServices } from "@openlup/platform/fulfillment/contracts";',
    'declare const fulfillmentOptions: FulfillmentServicesOptions;',
    'const fulfillment: FulfillmentServices = createFulfillmentServices(fulfillmentOptions);',
    'export const composedFulfillment = composeFulfillment({blob:()=>null,fulfillment:()=>fulfillment});',
    'export const fulfillmentContribution = createFulfillmentContribution({version:"0.21.0",requiredSchema:{version:"fixture",migration:"fixture",objects:[]},fulfillment:{dispatch:fulfillment.runDispatch},handlers:[],schedules:[],routes:[]});',
  ].join("\n"));
  if (entries.includes("invoicing") && entries.includes("invoicing/contracts")) surfaces.push([
    'import { createInvoiceServices, createInvoiceContribution, claimInvoiceSellerRevision, type InvoiceServices, readInvoiceCapabilities, createNativeUnsupportedInvoicePorts, runInvoiceAdapterConformance } from "@openlup/platform/invoicing";',
    'import type { InvoiceFacts, InvoiceLine, InvoiceSeller, InvoiceBuyer, InvoiceIdentity, InvoiceWriteResult, InvoiceReadbackResult, InvoiceArtifactResult, InvoiceSettlementResult, InvoiceCapabilities, InvoiceCompanyLookupPort, InvoiceStorePort, InvoiceHostPorts, InvoiceServicesOptions, InvoiceDocumentIdentity, InvoiceProviderPort, InvoiceSettlementPort, InvoiceSettlementItem, InvoiceDutyReadback, InvoiceUnsupported, InvoiceDiagnosticCode, InvoiceProof, InvoiceClearanceObservation, InvoiceSellerRevision } from "@openlup/platform/invoicing/contracts";',
    'declare const invoiceCapability: InvoiceCapabilities;',
    'declare const invoiceOptions: InvoiceServicesOptions;',
    'export const invoiceServices: InvoiceServices = createInvoiceServices({ ...invoiceOptions, factories: {} });',
    'export const invoiceRun: Promise<unknown> = invoiceServices.run("issue");',
    'declare const sellerRevision: InvoiceSellerRevision;',
    'export const selectedSeller = claimInvoiceSellerRevision(async () => ({ kind: "found", ...sellerRevision }));',
    'export const invoiceContribution = createInvoiceContribution({ version: "test", requiredSchema: { version: "complete", migration: "complete", objects: [] }, invoicing: {}, handlers: [], routes: [], schedules: [] });',
    'export const unsupportedInvoices = createNativeUnsupportedInvoicePorts();',
    'export type InvoiceConformanceSubject = Parameters<typeof runInvoiceAdapterConformance>[0][number];',
    'export const invoiceSelection = readInvoiceCapabilities({ enabled: true, selection: { providerRef: invoiceCapability.providerRef }, capability: invoiceCapability });',
    'export type InvoiceConsumer = [InvoiceFacts, InvoiceLine, InvoiceSeller, InvoiceBuyer, InvoiceIdentity, InvoiceWriteResult, InvoiceReadbackResult, InvoiceArtifactResult, InvoiceSettlementResult, InvoiceCompanyLookupPort, InvoiceStorePort, InvoiceHostPorts, InvoiceServicesOptions, InvoiceDocumentIdentity, InvoiceProviderPort, InvoiceSettlementPort, InvoiceSettlementItem, InvoiceDutyReadback, InvoiceUnsupported, InvoiceDiagnosticCode, InvoiceProof, InvoiceClearanceObservation];',
    // CI compiles the 14 pinned SQL seam mappings from portFit.test.ts against installed types.
    // Distribute over union arms so absent evidence and before_send phase cannot disappear.
    'type RequiredKeys<T> = T extends object ? { [K in keyof T]-?: object extends Pick<T, K> ? never : K }[keyof T] : "$value";',
    'type SeamInput<M extends keyof InvoiceStorePort> = Parameters<InvoiceStorePort[M]>[0];',
    'export const invoiceSeam_captureDuty = {"requestKey": "p_key", "sourceKind": "p_source_kind", "sourceId": "p_source_id", "orderId": "p_order_id", "occurredAt": "p_occurred_at", "evidence": "p_evidence"} satisfies Record<RequiredKeys<SeamInput<"captureDuty">>, string>;',
    'export const invoiceSeam_installFacts = {"dutyId": "p_duty", "facts": "p_facts + p_revision"} satisfies Record<RequiredKeys<SeamInput<"installFacts">>, string>;',
    'export const invoiceSeam_sweep = {"$value": "p_limit"} satisfies Record<RequiredKeys<SeamInput<"sweep">>, string>;',
    'export const invoiceSeam_prepareFacts = {"dutyId": "p_duty", "token": "p_token"} satisfies Record<RequiredKeys<SeamInput<"prepareFacts">>, string>;',
    'export const invoiceSeam_finishFacts = {"dutyId": "p_duty", "token": "p_token", "result": "p_result"} satisfies Record<RequiredKeys<SeamInput<"finishFacts">>, string>;',
    'export const invoiceSeam_readDuties = {"$value": "p_order_id"} satisfies Record<RequiredKeys<SeamInput<"readDuties">>, string>;',
    'export const invoiceSeam_claim = {"limit": "p_limit", "visibilitySeconds": "p_visibility / managed local lease", "providerRef": "p_provider / managed binding validation"} satisfies Record<RequiredKeys<SeamInput<"claim">>, string>;',
    'export const invoiceSeam_preflight = {"claim": "p_duty + p_token + p_generation", "amountMinor": "p_evidence", "currency": "p_evidence", "status": "p_evidence", "proof": "p_evidence (observed arm)", "evidence": "p_evidence (absent arm)"} satisfies Record<RequiredKeys<SeamInput<"preflight">>, string>;',
    'export const invoiceSeam_finish = {"claim": "p_duty + p_token + p_generation", "result": "p_external + p_number + p_proof"} satisfies Record<RequiredKeys<SeamInput<"finish">>, string>;',
    'export const invoiceSeam_fail = {"claim": "p_duty + p_token + p_generation", "retrySeconds": "p_delay", "kind": "p_kind", "phase": "p_evidence (retryable arm)", "proof": "p_evidence", "evidence": "p_evidence (absent arm)"} satisfies Record<RequiredKeys<SeamInput<"fail">>, string>;',
    'export const invoiceSeam_requestReversal = {"requestKey": "p_key", "orderId": "p_order", "reason": "p_reason", "proof": "p_evidence"} satisfies Record<RequiredKeys<SeamInput<"requestReversal">>, string>;',
    'export const invoiceSeam_recordObservation = {"requestKey": "p_key", "documentId": "p_document", "eventRef": "p_observation", "eventKind": "p_observation", "identity": "p_observation", "providerDocumentRef": "p_observation", "providerDocumentNumber": "p_observation", "clearance": "p_observation", "artifacts": "p_observation", "observedAt": "p_observation", "payloadHash": "p_observation", "source": "p_observation"} satisfies Record<RequiredKeys<SeamInput<"recordObservation">>, string>;',
    'export const invoiceSeam_claimDeliveries = {"limit": "p_limit", "visibilitySeconds": "p_visibility", "requireClearance": "p_require_clearance"} satisfies Record<RequiredKeys<SeamInput<"claimDeliveries">>, string>;',
    'export const invoiceSeam_settleDelivery = {"deliveryRef": "p_delivery", "token": "p_token", "generation": "p_generation", "providerDocumentRef": "local claimed document validation", "retrySeconds": "p_evidence (native); p_retry_seconds (managed)", "result": "p_kind + p_receipt (NULL when uncertain) + p_evidence (retryable and uncertain receipt hint)"} satisfies Record<RequiredKeys<SeamInput<"settleDelivery">>, string>;',
    'declare const invoiceIdentity: InvoiceIdentity;',
    'export const invoiceAbsent: InvoiceReadbackResult = { kind: "absent", identity: invoiceIdentity, evidence: { exact: true, complete: true, scope: invoiceIdentity, evidenceRef: "lookup-a", fingerprint: "fingerprint-a", observedAt: "2026-10-22T12:00:00Z" } };',
  ].join("\n"));
  writeFileSync(file, surfaces.join("\n"));
  for (const mode of ["NodeNext", "Bundler"]) {
    const configuration = join(consumer, "tsconfig.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
    }, files: [file] }));
    process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
    console.log(`Platform declarations PASS (${mode}; ${entries.join(", ")})`);
  }
}

function proveNativeDestinationConsumer(consumer: string, compiler: string): void {
  const guide = readFileSync(join(consumer, "node_modules/@openlup/core/docs/guide/how-to/build/customize-the-starter.md"), "utf8");
  const recipe = /### Read a retained order destination\n[^#]*?```ts\n([\s\S]*?)\n```/u.exec(guide)?.[1];
  assert(recipe, "The packed starter guide must contain the native destination recipe");
  const recipeFile = "native-destination-recipe.ts";
  writeFileSync(join(consumer, recipeFile), recipe);
  const taskFile = "native-destination-task.ts";
  writeFileSync(join(consumer, taskFile), `
import {
  createPostgresDestinationPortV2, type DestinationQueryExecutor,
  type DestinationPortV2, type DestinationContextV2, type DestinationBindingV2, type DestinationSelectionV2,
  type DestinationServicePinV2, type DestinationIssueResultV2, type DestinationVerifiedReadV2,
} from "@openlup/platform/commerce/server/destinations";

declare const db: DestinationQueryExecutor, context: DestinationContextV2, binding: DestinationBindingV2;
declare const selection: DestinationSelectionV2, service: DestinationServicePinV2, orderId: string;
const port: DestinationPortV2 = createPostgresDestinationPortV2(db);
const issued = await port.snapshot(context, {
  dialect: "commerce.destination.snapshot.v2", requestKey: "example-request", requestDigest: "a".repeat(64),
  purpose: "checkout", scopeRef: context.scopeRef,
  original: { address: { line1: "1 Example Street", city: "Example", postalCode: "0000", countryCode: "XX" }, contact: {} },
}, "2030-01-01T00:00:00.000Z");
export const issueResult: DestinationIssueResultV2 | undefined = "binding" in issued ? issued : undefined;
const retained = await port.read(context, "order", orderId, binding);
export const readResult: DestinationVerifiedReadV2 | undefined = "document" in retained ? retained : undefined;
const check = { kind: selection.kind, scopeRef: selection.scopeRef, expectedSelectionRevision: selection.selectionRevision,
  expectedBinding: binding, expectedService: service };
export const rechecked = await port.recheck(context, check);
export const registered = await port.registerOrder(context, orderId, check);
`);
  for (const [module, resolution] of [["NodeNext", "NodeNext"], ["ESNext", "Bundler"]]) {
    command(process.execPath, [compiler, "--noEmit", "--strict", "--target", "ES2022", "--module", module,
      "--moduleResolution", resolution, recipeFile, taskFile], consumer);
  }
  console.log(consumerNode(consumer, `
import assert from "node:assert/strict";
import { readRetainedDestination } from "./native-destination-recipe.ts";

const clientId = "00000000-0000-0000-0000-000000000001";
const scopeRef = "00000000-0000-0000-0000-000000000002";
const orderId = "00000000-0000-0000-0000-000000000003";
const snapshotRef = "00000000-0000-0000-0000-000000000004";
const owner = { installationRef: "example", principalKind: "customer", principalRef: orderId, customerOrSessionRef: clientId };
const context = { clientId, scopeRef, owner };
const binding = { snapshotRef, schemaVersion: 2, destinationDigest: "a".repeat(64), policyRevision: "revision" };
const different = { ...binding, policyRevision: "different" };
const verified = {
  binding, documentDigest: "b".repeat(64), evidenceExpiresAt: "2030-01-02T00:00:00.000Z",
  document: { ...binding, revision: 1, owner, clientId, policyRef: "policy", classificationKeys: [],
    address: { line1: "1 Example Street", city: "Example", country: "XX", postalCode: "0000" }, contact: {} },
};
const refused = {
  outcome: "refused", code: "destination_version_changed", field: "destination.policyRevision",
  observed: "The supplied binding differs from the recorded binding.", cause: "A retained read requires the original order binding.",
  fix: "Use the binding recorded for the original order.",
  recheck: "Take the order's binding from its sealed checkout evidence through the authorized order workflow, then repeat the read; never reselect for a placed order.",
};
const calls = [];
const db = { async query(sql, values) {
  calls.push([sql, values]);
  return { rows: [{ result: values[3] === JSON.stringify(binding) ? verified : refused }] };
} };
assert.deepEqual(await readRetainedDestination(db, context, orderId, different),
  { status: "refused", code: refused.code, field: refused.field, fix: refused.fix });
assert.deepEqual(await readRetainedDestination(db, context, orderId, binding), { status: "verified", evidence: verified });
const statement = "SELECT public.commerce_read_destination_v2($1::jsonb, $2::text, $3::uuid, $4::jsonb) AS result";
assert.deepEqual(calls, [different, binding].map(tuple => [statement, [JSON.stringify(context), "order", orderId, JSON.stringify(tuple)]]));
console.log("Platform installed native destination recipe PASS");
`).trim());
}

function compileReferenceDelegationTypes(consumer: string, compiler: string): void {
  const file = join(consumer, "reference-delegation-types.ts");
  writeFileSync(file, REFERENCE_DELEGATION_TYPES);
  const configuration = join(consumer, "reference-delegation-types.json");
  for (const mode of ["NodeNext", "Bundler"]) {
    writeFileSync(configuration, JSON.stringify({ compilerOptions: {
      target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: mode,
      strict: true, skipLibCheck: false, noEmit: true, types: ["node"],
      typeRoots: [join(consumer, "node_modules/@types")],
    }, files: [file] }));
    command(process.execPath, [compiler, "-p", configuration], consumer);
  }
}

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
const adapterOperations = `
import assert from "node:assert/strict";
import { bindBlobPort } from "@openlup/platform/blob";
import { createPostgresDataGateway, createPostgresRoleFreeTransactionLane } from "@openlup/platform/data";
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
    async () => { const lane = createPostgresRoleFreeTransactionLane({ connectionString }); try { return await lane.run(async () => "transaction"); } finally { await lane.close(); } },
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

export function proveAdapterRefusals(consumer: string): void {
  consumerNode(consumer, adapterOperations + `
const marketingPostgres = await import("@openlup/platform/marketing/server/postgres");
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

export function proveInstalledAdapters(consumer: string): void {
  consumerNode(consumer, adapterOperations + `
import * as sdk from "@aws-sdk/client-s3";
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

export function provePostgresOperations(consumer: string, connectionString: string): void {
  consumerNode(consumer, adapterOperations + `
const operations = postgresOperations(process.argv[2]);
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

/** Runs from the installed artifact with optional peers physically absent. */
/** Offline opt-in payment proof from installed bytes with no SDK or ambient I/O. */
export function provePaymentAdapterConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import fs from "node:fs";
const require = createRequire(import.meta.url);
const sdk = ["str", "ipe"].join("");
for (const name of [sdk, "@" + sdk + "/" + sdk + "-js", ["tp", "ay"].join("")]) {
 assert.throws(() => require.resolve(name), error => ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(error.code));
}
const forbidden = () => { throw Error("ambient I/O forbidden"); };
globalThis.fetch = forbidden; http.request = forbidden; https.request = forbidden; net.connect = forbidden;
for (const operation of ["writeFile", "writeFileSync"]) fs[operation] = forbidden;
syncBuiltinESMExports();
const adapter = await import("@openlup/platform/payments/stripe");
assert.deepEqual(Object.keys(adapter).sort(), ["createStripePaymentAdapter", "stripePaymentCapabilities", "stripePaymentElementCsp", "createStripeSandboxPaymentExecutionAdapter", "createStripePaymentReconciliationProvider", "createStripeWebhookVerifyPort", "mapStripeIntent", "mapSetupIntent", "normalizeStripeFailureEvidence"].sort());
let calls = 0;
const configured = adapter.createStripePaymentAdapter({ mode: "test", supportedCurrencies: ["EUR"], webhookSigningSecrets: ["fixture"], client: {
 createPaymentIntent: async (input, options) => { calls++; assert.equal(options.idempotencyKey,"host-key");
  assert.equal(input.metadata.providerRequestFingerprint,"host-fingerprint");
  return {id:"pi_fixture",status:"requires_confirmation",client_secret:"transient_fixture"}; },
 retrievePaymentIntent: async () => ({id:"pi_fixture",status:"processing",amount:2599,currency:"eur"})
} });
assert.equal(calls,0);
const input = {attemptRef:"attempt-a",intentRef:"intent-a",fingerprint:"host-fingerprint",providerIdempotencyKey:"host-key",
 money:{amountMinor:2599,currency:"EUR"},mode:"test",purpose:"initial"};
const result = await configured.attemptPort.execute(input);
assert.equal(calls,1); assert.equal(result.handoff.payload,"transient_fixture");
assert(!JSON.stringify(result.diagnostics).includes("transient_fixture"));
await assert.rejects(() => configured.attemptPort.execute({...input,mode:"live"}));
assert.equal(calls,1); assert.equal(configured.absencePort,undefined);
const nativePayments = await import("@openlup/platform/payments");
const nativeSubscriptions = await import("@openlup/platform/subscriptions");
const nativeRail = nativePayments.createPostgresProviderPaymentRail({ executor: { query: forbidden }, adapter: configured, mode: "test",
 truth: { dunningTemplateSlug: "failed", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" },
 resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
assert.equal(typeof nativeRail.ingress.receive,"function");
assert.equal(typeof nativeSubscriptions.createPostgresProviderRenewalBinding,"function");
assert.equal(calls,1); assert(!JSON.stringify(result.persistence).includes("transient_fixture"));
const second = await import("@openlup/platform/payments/tpay");
const secondFactory = "create" + "T" + "payPaymentAdapter";
const secondCapabilities = "t" + "payPaymentCapabilities";
assert.deepEqual(Object.keys(second).sort(), [secondFactory, secondCapabilities, "createTpayPaymentExecutionAdapter", "createTpayPaymentReconciliationProvider", "createTpayHttpClient", "createTpayWebhookVerifyPort", "normalizeTpayFailureEvidence", "aliasValue", "ProviderAttemptPreDispatchError"].sort());
for (const entry of ["payments", "payments/contracts"]) {
 const neutral = await import("@openlup/platform/" + entry);
 for (const name of [...Object.keys(adapter), ...Object.keys(second)]) assert(!Object.hasOwn(neutral, name), "vendor leaked to neutral entry");
}
assert.equal(second[secondCapabilities].exactAbsence,"unsupported");
assert.equal(second[secondCapabilities].refundCreate,"unsupported");
assert.equal(second[secondCapabilities].authorizationCaptureSplit,"unsupported");
assert.deepEqual(second[secondCapabilities].supportedCurrencies,[String.fromCharCode(80,76,78)]);
assert.throws(() => second[secondFactory]({ notification: {} }));
assert.equal(configured.capabilities.refundCreate,"unsupported");
assert.deepEqual(await configured.verifyPort.verifyAndNormalize({rawBody:Buffer.from("{}"),headers:{},receivedAt:"2026-10-21T00:00:00Z"}),{kind:"refusal",reason:"signature"});
`);
}

// Observe built bytes in a separate process from the installed-artifact proof.
const namespaceKinds = '(entry) => Object.fromEntries(Object.entries(entry).map(([name, value]) => [name, typeof value]))';
function builtNamespaceKinds(subpath: string): string {
  return loadedNamespaceKinds(`const entry = await import(${JSON.stringify("@openlup/platform/" + subpath)});`, "entry");
}

function loadedNamespaceKinds(load: string, namespace: string): string {
  const observed = command(process.execPath, ["--input-type=module", "-e",
    `${load}\nprocess.stdout.write(JSON.stringify((${namespaceKinds})(${namespace})));`,
  ], root);
  return `JSON.parse(${JSON.stringify(observed)})`;
}

/** Opt-in warehouse proof with absent SDK/peers and exclusively injected I/O. */
export function proveWarehouseAdapterConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
const subpath = "fulfillment/omnipack";
const provider = subpath.split("/")[1];
assert.throws(() => createRequire(import.meta.url).resolve(provider), error => ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(error.code));
const forbidden = () => { throw Error("ambient I/O forbidden"); };
globalThis.fetch = forbidden; http.request = forbidden; https.request = forbidden; net.connect = forbidden;
syncBuiltinESMExports();
const entry = await import("@openlup/platform/" + subpath);
const factory = "create" + provider[0].toUpperCase() + provider.slice(1) + "FulfillmentAdapter";
const descriptor = provider + "FulfillmentCapabilities";
assert.deepEqual((${namespaceKinds})(entry), ${builtNamespaceKinds("fulfillment/omnipack")});
assert.equal(entry[descriptor].defaultOff, true); assert.equal(entry[descriptor].selected, false);
assert.equal(entry[descriptor].readiness.ready, false);
let calls = 0, credentials = 0;
const config = {http:{baseUrl:"https://warehouse.example.test", timeoutMs:1000, safeReadRetries:0, productPath:"/products",
 credentials:()=>{credentials++;return {username:"example",password:"transient-placeholder"};},
 fetchImpl:async(_,input)=>{calls++; assert.equal(input.method,"POST"); return new Response(JSON.stringify({orderId:"external-a",apiKey:"transient-placeholder"}));}},
 resolveProduct:async()=>({}),notification:{token:()=>"transient-placeholder",expectedEvent:"order.delivered"},
 clock:()=>"2026-10-21T10:00:00Z",mintSyncRunId:()=>"sync-a",mintEvidenceReference:()=>"evidence:00000000-0000-4000-8000-000000000001",approveTrackingUrl:()=>false};
const dormant = entry[factory](config);
const request = {requestKey:"request-a",fulfillmentRef:"fulfillment-a",orderRef:"order-a",orderNumber:"ORDER-A",parcelRef:null,
 contactRevision:{schemaVersion:1,source:"checkout",revision:1},
 recipient:{name:"Example Recipient",email:"recipient@example.test",phone:"+12025550123",line1:"123 Example Street",line2:null,city:"Example City",postalCode:"10001",country:"US",deliveryInstructions:null,courierInstructions:null},
 lines:[{skuRef:"SKU-A",title:null,quantity:1,productRef:null,packRef:null}],
 selection:{providerRef:provider,carrierRef:"carrier-a",serviceRef:"service-a",deliveryKind:"courier",pickupPoint:null}};
assert.equal((await dormant.dispatch.prepare(request)).refusal.reason,"disabled");
const adapter = entry[factory]({...config,selected:true,readiness:{ready:true}});
const missing = await adapter.dispatch.dispatch(request,{});
assert.equal(missing.kind,"not_dispatched"); assert.equal(missing.refusal.reason,"not_dispatchable");
assert.equal(calls,0); assert.equal(credentials,0);
const prepared = await adapter.dispatch.prepare(request); assert.equal(prepared.kind,"prepared");
const result = await adapter.dispatch.dispatch(request,prepared.evidence); assert.equal(result.kind,"accepted");
assert.equal(calls,1);assert.equal(credentials,1);
assert(!JSON.stringify(result).includes("transient-placeholder"));assert(!JSON.stringify(result).includes("recipient@example.test"));
assert.equal((await adapter.readback.read({providerRef:provider,requestKey:"request-a",fulfillmentRef:"fulfillment-a",externalRef:null,mode:"command"})).kind,"unsupported");
assert.equal(calls,1);
`);
}

/** Same installed-artifact harness; no vendor SDK, ambient fetch or provider access. */
export function proveResendConsumer(consumer: string): void {
  const loadAdapter = `
const adapter = await import("@openlup/platform/communications/resend");
`;
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
globalThis.fetch = () => { throw Error("ambient network forbidden"); };
${loadAdapter}
assert.deepEqual((${namespaceKinds})(adapter), ${loadedNamespaceKinds(loadAdapter, "adapter")}, "I02 packed/built export parity");
for (const value of Object.values(adapter)) assert.equal(typeof value, "function");
for (const entry of ["communications", "communications/contracts"]) {
 const neutral = await import("@openlup/platform/" + entry);
 for (const name of Object.keys(adapter)) assert(!Object.hasOwn(neutral, name), "vendor leaked to neutral entry");
}
const message = {from:"sender@example.invalid",to:"reader@example.invalid",subject:"Synthetic",html:"<p>Notice</p>"};
const calls = [];
const fetch = async (url, options) => { calls.push({url,options}); return Response.json({id:"cold-message",last_event:"delivered",to:[message.to]}); };
for (const mode of ["blocked","drop"]) {
 const sender = adapter.createResendTransport({environmentTagName:"host_env",fetch,policy:()=>({mode,reason:"synthetic_policy"})});
 const result = await sender.send(message);
 assert.equal(calls.length,0,"I02 blocked/drop zero POST"); assert.equal(result.outcome.ok,mode === "drop","I02 blocked/drop exact outcome");
}
const sender = adapter.createResendTransport({environmentTagName:"host_env",fetch,policy:to=>({mode:"sandbox_sink",reason:"synthetic_sink",intendedRecipient:to,recipient:"sink@example.invalid",credential:"synthetic-selected",environmentTag:"non_production"})});
assert.equal((await sender.send(message)).outcome.resendId,"cold-message");
assert.equal(calls.length,1); assert.equal(calls[0].options.method,"POST");
assert.equal(calls[0].options.headers.Authorization,"Bearer synthetic-selected");
assert.equal(calls[0].options.headers["X-Original-Recipient"],message.to);
assert.deepEqual(JSON.parse(calls[0].options.body).to,["sink@example.invalid"]);
assert.deepEqual(JSON.parse(calls[0].options.body).tags,[{name:"host_env",value:"non_production"}]);
const writes = [];
const handler = adapter.createResendWebhookHandler({environmentTagName:"host_env",webhookSecret:"synthetic-hook",now:()=>1000,port:{findSend:async()=>({id:"send"}),applyObservation:async row=>writes.push(row),recordAttempt:async()=>{}}});
const rawBody = '{ "type":"email.delivered", "data":{"email_id":"cold-message"} }';
const signature = createHmac("sha256","synthetic-hook").update("hook.1000."+rawBody).digest("base64");
assert.equal((await handler({rawBody,headers:{webhookId:"hook",timestamp:"1000",signature:"v1,"+signature}})).status,200);
assert.equal(writes.length,1); assert.equal(writes[0].eventType,"email.delivered");
assert.equal((await handler({rawBody,headers:{}})).status,401);
const result = await adapter.runResendDeliveryReconciliation({apiKey:"synthetic-read",fetch,now:new Date(1000000).toISOString(),graceMinutes:45,limit:1,port:{findFrozenSends:async()=>[{id:"send",messageId:"cold-message"}],applyPolledEvent:async row=>writes.push(row),recordPollAttempt:async()=>{},recordSendNotFound:async()=>{throw Error("unexpected abandonment");}}});
assert.equal(result.reconciled,1); assert.equal(writes.length,2); assert.equal(writes[1].eventType,"email.delivered");
assert.deepEqual(calls.map(call=>call.options.method),["POST","GET"]);
`);
}

/** Singleton marketing proof from installed bytes, with local-only credentials and injected I/O. */
export function proveMarketingSyncConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
globalThis.fetch = () => { throw Error("ambient network forbidden"); };
const adapter = await import("@openlup/platform/communications/klaviyo");
assert.deepEqual((${namespaceKinds})(adapter), ${builtNamespaceKinds("communications/klaviyo")}, "P2 packed/built export parity");
const factory = Object.values(adapter)[0]; assert.equal(typeof factory,"function");
const binding={account:"synthetic",environment:"test",namespace:"host",mappingVersion:"1"},audience={kind:"account-wide"};
const subject={binding,subjectReference:"opaque:1",generation:1,erased:false,id:"profile_1",email:"reader@example.invalid",externalReference:"local:1",ownedFields:[],ownedProperties:[]};
const values=new Map(),calls=[];
const storage={availability:{account:binding.account,environment:binding.environment,busy:false,quarantined:false},get:async k=>values.get(k)??null,compareAndSwap:async(k,expected,next)=>{if((values.get(k)??null)!==expected)return false;values.set(k,next);return true;}};
const auth={binding,audience,subjectReference:"opaque:1",operation:"consent.read",expiresAtMs:10000};
let clock=10;
const config={binding,audience,subjectMapper:ref=>ref==="opaque:1"?subject:undefined,resolveCredential:()=>({binding,key:"synthetic-key"}),authorizations:new Map([["authorization:1",auth]]),localEvidence:new Map(),storage,now:()=>clock,rateIntervalMs:1,fetch:async(url,options)=>{calls.push({url,options});clock+=2;return Response.json({data:{type:"profile",id:"profile_1",attributes:{email:subject.email,external_id:subject.externalReference,subscriptions:{email:{marketing:{consent:"SUBSCRIBED",can_receive_email_marketing:true,suppression:[],list_suppressions:[]}}}}}});}};
const request={binding,audience,subjectReference:"opaque:1",requestId:"read:1",generation:1,deadlineMs:10000,authorizationReference:"authorization:1",operation:"consent.read",payload:{}};
const pending=factory(config);
assert.equal(pending.capabilities.operations["consent.read"].state,"verification_pending","P2 installed pending account evidence");
assert.equal((await pending.consent.read(request)).reason,"verification_pending");assert.equal(calls.length,0,"P2 unverified zero IO");
assert.deepEqual(Object.values(pending.newsletter.capabilities),Array(9).fill(false));assert.equal((await pending.newsletter.sync({})).status,"skipped");
config.verification={binding,audience,evidenceReference:"offline:synthetic",revision:"2026-07-15",operations:["consent.read"],scopes:["profiles:read"],noTrigger:{profile:false,accountWideGrant:false,doi:false},safeCreate:false,safeListRemoval:false,suppressionSafeAtEffect:false,negativeSourcesComplete:true,listMappings:{}};
const verified=factory(config),result=await verified.consent.read(request);
assert.equal(result.kind,"completed","P2 installed injected positive control");assert.equal(result.value.remoteConsent,"subscribed");assert(!Object.hasOwn(result.value,"localConsent"));
assert.equal(calls.length,1);assert.equal(calls[0].options.method,"GET");assert.equal(calls[0].options.redirect,"manual");
assert.equal(verified.consentPush.capabilities.operations["consent.push"].grantEffect,"account-wide");
`);
}

export function proveCommunicationsConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createInMemoryEmailTransport, createPostgresTransactionalDeliveryStore, resolveCapturedDocumentDelivery } from "@openlup/platform/communications";
import * as contracts from "@openlup/platform/communications/contracts";
import { timingSafeStringEqual } from "@openlup/platform/http";
assert.deepEqual((${namespaceKinds})(contracts), ${builtNamespaceKinds("communications/contracts")});
// Optional peers are physically absent in this phase. Rendering must be pure.
const previousFetch = globalThis.fetch;
globalThis.fetch = () => { throw new Error("contracts rendering must never fetch"); };
try {
  const rendered = contracts.renderEmail({ brand: { copyBrandName: "Example", theme: { bodyBg: "#fff", cardBg: "#fff", accentBg: "#eee", hairline: "#ccc", brand: "#123", onBrand: "#fff", textHeading: "#111", textBody: "#222", textMuted: "#555", fontFamily: "Arial", logoText: "Example", cardRadiusPx: 12, buttonRadiusPx: 8, maxWidthPx: 600 }, chrome: { pl: { logoAlt: "Example", footerTagline: "Polish footer" }, en: { logoAlt: "Example", footerTagline: "EN footer" } } }, locale: "en", subject: "Synthetic", blocks: [contracts.paragraph("<probe>"), contracts.button("Open", "https://example.invalid")] });
  assert.equal(rendered.subject, "Synthetic");
  assert(rendered.html.includes("&lt;probe&gt;"));
  assert(rendered.html.includes('href="https://example.invalid"'));
  assert.equal(rendered.text, "<probe>\\n\\nOpen: https://example.invalid\\n\\nEN footer");
  for (const locale of ["pl", "en"]) {
    const invoice = contracts.createInvoiceDocumentContentFactory().invoiceDocumentEmailContent(locale, { kind: "invoice", orderRef: "ORDER-1", documentNumber: "DOC/1", accountDocumentsUrl: "https://example.test/documents" });
    assert.equal(invoice.subject, locale === "pl" ? "Faktura do zamówienia ORDER-1" : "Invoice for order ORDER-1");
    assert.equal(invoice.blocks[3].href, "https://example.test/documents");
    const role = contracts.createRoleNotificationContentFactory().roleNotificationEmailContent(locale, { role: "admin", operatorUrl: "https://example.test/admin" });
    assert.equal(role.subject, locale === "pl" ? "Uprawnienia operatora: admin" : "Operator membership: admin");
    const inquiry = contracts.createInquiryContentFactory();
    const vars = { displayName: "Alex Example", contact: "alex@example.test", details: [], operatorUrl: "https://example.test/inquiry" };
    assert.equal(inquiry.inquiryReceiptEmailContent(locale, vars, "Team").subject, locale === "pl" ? "Otrzymaliśmy Twoje zapytanie" : "We've received your inquiry");
    assert.equal(inquiry.inquiryNoticeEmailContent(locale, vars, "Team").blocks[3].href, vars.operatorUrl);
    assert.equal(contracts.createOptOutContentFactory().optOutContent(locale, "error", "support@example.test").title, locale === "pl" ? "Błąd" : "Error");
  }
} finally { globalThis.fetch = previousFetch; }
assert(timingSafeStringEqual("synthetic", "synthetic"));
globalThis.fetch = () => { throw new Error("capture must never fetch"); };
const transport = createInMemoryEmailTransport();
assert.equal((await transport.send({ from: "sender@example.invalid", to: "recipient@example.invalid", subject: "Synthetic", html: "<p>Synthetic</p>" })).outcome.resendId, "in-memory-1");
assert.equal(transport.sent.length, 1);
assert.equal(resolveCapturedDocumentDelivery({}).refused, "document_delivery_channel_undeclared");
const store = createPostgresTransactionalDeliveryStore({ connectionString: "postgresql://unused.invalid/synthetic" });
let missingPeer;
await assert.rejects(() => store.readReceipt("synthetic:1"), error => {
  missingPeer = error;
  return error.message.startsWith("OPENLUP_E_PEER_MISSING: pg is required by ") && Boolean(error.cause);
});
for (const [factory,options,operation] of [
  ["createPostgresDeliveryReconciliationPort",{binding:"synthetic"},store=>store.findFrozenSends({now:"2026-10-19T12:00:00Z",graceMinutes:10,limit:1})],
  ["createPostgresCommunicationSyncStore",{binding:"synthetic",providerKind:"synthetic",rail:()=>{throw new Error("peer must fail first");}},store=>store.claimBatch({providerKind:"synthetic",batchSize:1,visibilitySeconds:60,maxAttempts:2})],
  ["createPostgresNotificationRecipientsPort",{operatorId:"synthetic"},store=>store.listNotificationRecipients({notification_type:"new_signup"})],
  ["createPostgresConsentEvaluator",{},store=>store.evaluate({email:"cold@example.invalid",purpose:"transactional"})],
]) {
  const module=await import("@openlup/platform/communications"), native=module[factory]({connectionString:"postgresql://unused.invalid/synthetic"},options);
  await assert.rejects(()=>operation(native),error=>{const refusal=error.name==="ConsentEvaluationUnavailableError"?error.cause:error;return refusal.message.startsWith("OPENLUP_E_PEER_MISSING: pg is required by ")&&Boolean(refusal.cause);});
  await assert.rejects(()=>native.close());
}
// No pool was created; closing repeats the cached initialization refusal.
await assert.rejects(() => store.close(), error => error === missingPeer);
`);
}

/** Sparse projected units are exercised in an owned disposable database only. */
export function proveCommunicationsPostgres(consumer: string, connectionString: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { COMMUNICATIONS_MIGRATIONS, createPostgresTransactionalDeliveryStore, createCapturedTransactionalDelivery, createTransactionalDelivery } from "@openlup/platform/communications";
const connectionString = process.argv[2], client = new pg.Client({ connectionString });
await client.connect();
try {
  for (const unit of COMMUNICATIONS_MIGRATIONS) await client.query(readFileSync(unit.url, "utf8"));
  const store = createPostgresTransactionalDeliveryStore({ connectionString });
  let deliveries = 0;
  const delivery = createCapturedTransactionalDelivery({ outcome: () => { deliveries++; return { state: "accepted" }; } });
  const action = createTransactionalDelivery({ store, delivery });
  const command = { idempotencyKey: "synthetic:receipt", recipientReference: "contact:1", templateReference: "template:1" };
  try {
    const first = await action.send(command);
    assert.equal(first.state, "accepted");
    assert.deepEqual(await action.send(command), first);
    assert.equal(deliveries, 1);
    await assert.rejects(() => action.send({ ...command, templateReference: "template:2" }), error => error.message === "transactional_delivery_command_conflict");
    await assert.rejects(() => client.query("SELECT * FROM public.communications_delivery_readiness($1)", ["11111111-1111-4111-8111-111111111111"]), error => error.message.includes("operator"));
    await client.query("SET ROLE anon");
    await assert.rejects(() => client.query("SELECT * FROM public.transactional_delivery_receipts"), error => error.code === "42501");
    await client.query("RESET ROLE");
  } finally { await store.close(); }
} finally { await client.end(); }
`, [connectionString]);
}

/** Useful installed native operations against a complete canonical catalogue installed by the reference runner. */
export function proveNativeCommunicationsOperations(consumer: string, connectionString: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createPostgresDeliveryReconciliationPort,createPostgresCommunicationSyncStore,createPostgresNotificationRecipientsPort,createPostgresConsentEvaluator,createGuardedEmailTransport,guardEmailTransport,createInMemoryEmailTransport,runCommunicationSyncDispatch } from "@openlup/platform/communications";
const env={connectionString:process.argv[2]},binding="cold-native";
const rail=db=>({
  claimBatch: async input=>(await db.query("SELECT * FROM public.outbox_claim_batch($1,$2,$3,$4,$5)",[input.eventTypes,input.knownEventTypes,input.batchSize,input.visibilitySeconds,input.maxAttempts])).rows,
  markProcessed: async input=>({applied:(await db.query("SELECT public.outbox_mark_processed($1,$2,'{}') AS value",[input.eventId,input.claimToken])).rows[0].value}),
  markFailed: async input=>({status:(await db.query("SELECT public.outbox_mark_failed($1,$2,$3,$4,$5,$6,$7,$8) AS value",[input.eventId,input.claimToken,input.error,input.outcome,input.baseDelaySeconds,input.maxDelaySeconds,input.maxAttempts,input.snoozeSeconds])).rows[0].value}),
});
const delivery=createPostgresDeliveryReconciliationPort(env,{binding}),sync=createPostgresCommunicationSyncStore(env,{binding,providerKind:"synthetic",rail});
const consent=createPostgresConsentEvaluator(env),directory=createPostgresNotificationRecipientsPort(env,{operatorId:"b3000000-0000-4000-8000-000000000001"});
try {
  const target={sourceKey:"cold:send",messageId:"network:cold",recipientEmail:"cold@example.invalid",templateReference:"synthetic",acceptedAt:"2026-10-19T10:00:00Z",evidence:"network_accepted"};
  const registered=await delivery.registerNetworkTarget(target);
  assert.equal(typeof registered.id,"string");
  assert.equal((await delivery.findFrozenSends({now:"2026-10-19T12:00:00Z",graceMinutes:10,limit:10}))[0]?.id,registered.id,"no-op store must refuse proof");
  assert.equal((await delivery.readEvidence(registered.id)).observedState,null,"acceptance is not delivery");
  assert.deepEqual(await delivery.findByMessageId(target.messageId),{id:registered.id},"selected message lookup must reach stored evidence");
  assert.equal((await delivery.listEvidence({limit:10})).some(row=>row.id===registered.id),true,"bounded evidence must include the actual target");
  await assert.rejects(()=>delivery.registerNetworkTarget({...target,sourceKey:"capture",messageId:"captured:1",evidence:"capture"}));
  await delivery.applyPolledEvent({sendId:registered.id,messageId:target.messageId,eventType:"delivered",eventAt:"2026-10-19T12:00:00Z",recipientEmail:target.recipientEmail});
  assert.equal((await delivery.readEvidence(registered.id)).observedState,"delivered");
  const work=await sync.registerWork({sourceKey:"cold:sync",contactId:"synthetic",normalizedEmail:target.recipientEmail,eventType:"subscribe",purpose:"marketing_newsletter"});
  const [claimed]=await sync.claimBatch({providerKind:"synthetic",batchSize:10,visibilitySeconds:60,maxAttempts:2});
  assert.equal(claimed?.id,work.id);
  assert.equal(await sync.markSent({eventId:work.id,claimToken:"wrong",providerKind:"synthetic"}),false,"wrong token must not settle");
  assert.equal(await sync.markSent({eventId:work.id,claimToken:claimed.claimToken,providerKind:"synthetic"}),true);
  assert.equal(await sync.markSent({eventId:work.id,claimToken:claimed.claimToken,providerKind:"synthetic"}),false);
  assert.deepEqual(await sync.claimBatch({providerKind:"synthetic",batchSize:10,visibilitySeconds:60,maxAttempts:2}),[],"second executor must see no settled work");
  await directory.createNotificationRecipient({email:"operator-recipient@example.invalid",name:"Synthetic",notification_type:"new_signup",active:true});
  const [recipient]=(await directory.listNotificationRecipients({notification_type:"new_signup"})).recipients;
  assert.equal(recipient.email,"operator-recipient@example.invalid");
  await directory.updateNotificationRecipient({recipientId:recipient.id,active:false});
  assert.equal((await directory.listNotificationRecipients({notification_type:"new_signup"})).recipients[0].active,false);
  await directory.deleteNotificationRecipient({recipientId:recipient.id});
  assert.deepEqual((await directory.listNotificationRecipients({notification_type:"new_signup"})).recipients,[]);
  const decision=await consent.evaluate({email:target.recipientEmail,purpose:"marketing_newsletter"});
  assert.equal(decision.allowed,false);assert.equal(typeof decision.decisionId,"string");
  assert.deepEqual(consent.guarantees,{managedFrequencyCaps:false,legacyContactTouching:false,sendTimeFence:false});
  const message={from:"sender@example.invalid",to:"intended@example.invalid",subject:"Synthetic",html:"<p>Synthetic</p>"};
  let effects=0;
  const raw={providerKind:"synthetic-raw",send:async()=>{effects++;throw Error("raw adapter must refuse before effect");}};
  assert.equal((await guardEmailTransport(raw).send(message)).outcome.ok,false);assert.equal(effects,0);
  for(const providerKind of ["synthetic-a","synthetic-b"]){
    const transport=createGuardedEmailTransport({providerKind,policy:intendedRecipient=>({mode:"sandbox_sink",reason:"synthetic_sink",intendedRecipient,recipient:"sink@example.invalid",credential:"synthetic",environmentTag:"non_production"}),send:async(selected,context)=>{
      assert.equal(selected.to,"sink@example.invalid");assert.equal(context.intendedRecipient,message.to);assert.equal(context.environmentTag,"non_production");effects++;
      return {outcome:{ok:true,resendId:"network:"+providerKind,httpStatus:202,providerError:null,aborted:false},providerResponse:{accepted:true}};
    }});
    const result=await guardEmailTransport(transport).send(message);
    assert.equal(result.outcome.ok,true);assert.equal(result.outcome.egressMode,"sandbox_sink");
    const acceptance=await delivery.registerNetworkTarget({...target,sourceKey:providerKind,messageId:result.outcome.resendId});
    assert.equal((await delivery.readEvidence(acceptance.id)).observedState,null);
  }
  await createInMemoryEmailTransport().send(message);assert.equal(effects,2,"capture must not call the network sender");
  let membershipEffects=0;
  const selectedProvider={providerKind:"synthetic",capabilities:{subscribe:true,unsubscribe:true,suppress:true,unsuppress:false,doubleOptIn:false,emailChange:false,listMembership:false,webhookIdempotency:false,retryAfter:false},sync:async event=>{assert.equal(event.normalizedEmail,target.recipientEmail);membershipEffects++;return {status:"sent"};}};
  await sync.registerWork({sourceKey:"cold:substitute",contactId:"synthetic-substitute",normalizedEmail:target.recipientEmail,eventType:"unsubscribe",purpose:"marketing_newsletter"});
  assert.equal((await runCommunicationSyncDispatch({store:sync,provider:selectedProvider})).sent,1);
  assert.equal((await runCommunicationSyncDispatch({store:sync,provider:selectedProvider})).checked,0);
  assert.equal(membershipEffects,1);assert.equal((await consent.evaluate({email:target.recipientEmail,purpose:"marketing_newsletter"})).allowed,false,"provider settlement must not grant permission");
} finally {await Promise.all([delivery.close(),sync.close(),consent.close(),directory.close()]);}
`, [connectionString]);
}

/** Installed adapter with the complete native catalogue and an explicitly granted invoker role. */
export function proveOperationsPostgres(consumer: string, connectionString: string): void {
  const operator="b4000000-0000-4000-8000-000000000001";
  const setup=consumerNode(consumer,`
import assert from "node:assert/strict";
import pg from "pg";
import { createPostgresGatewayTypeOverrides } from "@openlup/platform/data";
import { createPlatformControlPlanePort, runControlPlaneWatchdogTick, OPERATIONS_MIGRATIONS } from "@openlup/platform/operations/server";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
assert.equal(createHash("sha256").update(readFileSync(OPERATIONS_MIGRATIONS.native.units[0].url)).digest("hex"),OPERATIONS_MIGRATIONS.native.units[0].sha256);
const client=new pg.Client({connectionString:process.argv[2],types:createPostgresGatewayTypeOverrides(pg.TypeOverrides)});await client.connect();
const operator=process.argv[3],inactive="b4000000-0000-4000-8000-000000000002";
async function snapshot(){return (await client.query("SELECT jsonb_build_object('controls',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY control_key) FROM public.platform_operational_controls t),'operations',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY idempotency_key) FROM public.platform_control_operations t),'heartbeat',(SELECT to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) FROM public.platform_job_controls t WHERE job_name='platform-watchdog')) AS state")).rows[0].state;}
try {
  await client.query("INSERT INTO public.platform_control_operators(principal_id,active) VALUES($1,true),($2,false)",[operator,inactive]);
  await client.query("CREATE ROLE operations_runtime NOLOGIN; CREATE ROLE operations_denied NOLOGIN; GRANT USAGE ON SCHEMA public TO operations_runtime; GRANT SELECT ON public.platform_control_operators,public.platform_alerts TO operations_runtime; GRANT SELECT,INSERT,UPDATE ON public.platform_operational_controls,public.platform_control_operations,public.platform_job_controls TO operations_runtime; GRANT EXECUTE ON FUNCTION public.platform_control_operator_is_active(uuid),public.platform_control_require_operator(uuid),public.platform_control_set_control(uuid,text,text,text,boolean),public.platform_control_record_heartbeat(uuid,text,text,text,integer,text,boolean),public.platform_control_list_controls(uuid),public.platform_control_list_jobs(uuid),public.platform_control_list_alerts(uuid) TO operations_runtime");
  const before=await snapshot();
  await client.query("SET ROLE operations_denied");
  assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_denied");
  const denied=createPlatformControlPlanePort(client,operator);
  await assert.rejects(denied.mutateControlPlane({action:"set-control",idempotencyKey:"denied",controlKey:"jobs.enabled",enabled:true}),{name:"PlatformControlPlaneUnavailableError"});
  await assert.rejects(client.query("UPDATE public.platform_operational_controls SET enabled=false"),{code:"42501"});
  await client.query("RESET ROLE");assert.deepEqual(await snapshot(),before);
  await client.query("SET ROLE operations_runtime");
  assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_runtime");
  const port=createPlatformControlPlanePort(client,operator);
  const command={action:"set-control",idempotencyKey:"m14-control",controlKey:"jobs.enabled",enabled:true};
  const first=await port.mutateControlPlane(command);assert.equal(first.replayed,false);assert.equal(first.revision,1);
  const settled=await snapshot();
  assert.deepEqual(await port.mutateControlPlane(command),{...first,replayed:true});assert.deepEqual(await snapshot(),settled);
  await assert.rejects(port.mutateControlPlane({...command,enabled:false}),{name:"PlatformControlPlaneConflictError"});assert.deepEqual(await snapshot(),settled);
  await assert.rejects(createPlatformControlPlanePort(client,inactive).mutateControlPlane({...command,idempotencyKey:"inactive"}),{name:"PlatformControlPlaneUnavailableError"});assert.deepEqual(await snapshot(),settled);
  // Grants are confined to operations. A neighboring domain write still refuses.
  await assert.rejects(client.query("UPDATE public.subscriptions SET cadence_days=cadence_days"),{code:"42501"});
  const revised=await port.mutateControlPlane({...command,idempotencyKey:"m14-control-2",enabled:false});assert.equal(revised.revision,2);
  assert.deepEqual((await port.readControlPlane({})).controls,[{controlKey:"jobs.enabled",enabled:false,revision:2,updatedAt:revised.recordedAt}]);
  const dryBefore=await snapshot();await runControlPlaneWatchdogTick(port,new Date("2026-10-26T12:00:00Z"),true);assert.deepEqual(await snapshot(),dryBefore);
  const heartbeat={action:"record-heartbeat",idempotencyKey:"m14-heartbeat",health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false};
  const beat=await port.mutateControlPlane(heartbeat);assert.equal(beat.replayed,false);assert.equal(beat.revision,null);
  const durable=await snapshot();
  assert.equal(durable.heartbeat.last_status,"success");assert.equal(durable.heartbeat.active_driver,"operator");
  assert.equal(durable.heartbeat.last_success_at,beat.recordedAt);assert.deepEqual(durable.heartbeat.metadata,{health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false});
  assert.deepEqual(await port.mutateControlPlane(heartbeat),{...beat,replayed:true});assert.deepEqual(await snapshot(),durable);
  await assert.rejects(port.mutateControlPlane({...heartbeat,firingCount:2}),{name:"PlatformControlPlaneConflictError"});assert.deepEqual(await snapshot(),durable);
  process.stdout.write(JSON.stringify({first,beat,durable}));
} finally {await client.query("RESET ROLE");await client.end();}
`,[connectionString,operator]);
  const expected=JSON.parse(setup);
  // A second independent consumer process reconstructs the adapter against the same durable state.
  const restarted=consumerNode(consumer,`
import assert from "node:assert/strict";
import pg from "pg";
import { createPostgresGatewayTypeOverrides } from "@openlup/platform/data";
import { createPlatformControlPlanePort } from "@openlup/platform/operations/server";
const client=new pg.Client({connectionString:process.argv[2],types:createPostgresGatewayTypeOverrides(pg.TypeOverrides)});await client.connect();
try {
  await client.query("SET ROLE operations_runtime");assert.equal((await client.query("SELECT current_user AS role")).rows[0].role,"operations_runtime");
  const port=createPlatformControlPlanePort(client,process.argv[3]);
  const first=await port.mutateControlPlane({action:"set-control",idempotencyKey:"m14-control",controlKey:"jobs.enabled",enabled:true});
  const beat=await port.mutateControlPlane({action:"record-heartbeat",idempotencyKey:"m14-heartbeat",health:"degraded",firingCount:1,maxSeverity:"p1",promotionReady:false});
  const durable=(await client.query("SELECT jsonb_build_object('controls',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY control_key) FROM public.platform_operational_controls t),'operations',(SELECT jsonb_agg(to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) ORDER BY idempotency_key) FROM public.platform_control_operations t),'heartbeat',(SELECT to_jsonb(t)||jsonb_build_object('rowVersion',xmin::text) FROM public.platform_job_controls t WHERE job_name='platform-watchdog')) AS state")).rows[0].state;
  process.stdout.write(JSON.stringify({first,beat,durable}));
} finally {await client.query("RESET ROLE");await client.end();}
`,[connectionString,operator]);
  const actual=JSON.parse(restarted);
  assert.deepEqual(actual,{first:{...expected.first,replayed:true},beat:{...expected.beat,replayed:true},durable:expected.durable});
  console.log("Operations installed native proof PASS (explicit invoker role, denied neighbor, durable replay/conflict/checkOnly/process restart)");
}

/** Selected-row recovery from installed bytes against the already-owned canonical database. */
export function provePortabilityPostgres(consumer: string, connectionString: string): void {
  consumerNode(consumer, PORTABILITY_CONSUMER_PROOF, [connectionString]);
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
function proveNativeCommunicationsPostgres(consumer: string): void {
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
    proveFulfillmentPostgres(consumer,connectionString);
  } finally {docker(["rm","--force",name]);}
  console.log(`Native communications installed proof PASS (PostgreSQL 16, complete canonical catalogue; ${Math.round(performance.now()-started)} ms including setup/cleanup)`);
}

// Like the outbox proof: the explicitly started CI container when CI supplies its identity, otherwise an owned
// labelled container; a unique database either way, and no skip when neither is available.
function proveDockerPostgres(consumer: string, environment: NodeJS.ProcessEnv): void {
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
    docker(["exec", container, "sh", "-c", "for i in $(seq 1 30); do pg_isready -h 127.0.0.1 -U postgres -t 1 && exit 0; sleep 1; done; exit 1"]);
    const port = servicePort ?? docker(["port", container, "5432/tcp"]).split(":").at(-1)!;
    createdDatabase = true; // Only this run's unique name, including a lost CREATE response.
    docker(["exec", container, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE ${database}`]);
    // Roles are cluster-wide; create the three the gateway assumes only when they are absent.
    docker(["exec", container, "psql", "-U", "postgres", "-d", database, "-v", "ON_ERROR_STOP=1", "-c",
      "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF; IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF; END $$;"]);
    provePostgresOperations(consumer, `postgresql://postgres@127.0.0.1:${port}/${database}`);
    proveCommunicationsPostgres(consumer, `postgresql://postgres@127.0.0.1:${port}/${database}`);
    consumerNode(consumer, adapterOperations + `
const operations = postgresOperations(process.argv[2]);
// The appended identity adapters also require their migrated schema.
for (const index of [6, 7, 8, 9, 10]) {
  await assert.rejects(operations[index], error => error.code === "42P01");
}
process.exit(0);
`, [`postgresql://postgres@127.0.0.1:${port}/${database}`]);
    provePackagedPlatformMigrations(consumer);
    proveNativeCommunicationsPostgres(consumer);
    console.log(`Platform PostgreSQL SQL conformance PASS (${service ? "CI container" : "owned container"}, database ${database})`);
  } finally {
    if (service && createdDatabase) docker(["exec", service, "psql", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`]);
    if (ownedContainer) docker(["rm", "--force", name]);
  }
}

/** Packed JSON checker, copied static skeleton and recipe links; no database or repository imports. */
export function proveCatalogConformanceConsumer(consumer: string): void {
  console.log(consumerNode(consumer, `
import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { runCatalogExtensionConformance } from "@openlup/platform/catalog/testing";
import { CATALOG_CONFORMANCE_RULES, validateCatalogAttributes, prepareCatalogAttributeProjection, validateCatalogCombinationChangesV2, CatalogCombinationError } from "@openlup/platform/catalog";
const guideRoot = join(process.cwd(), "node_modules/@openlup/core/docs/guide");
const owned = join(process.cwd(), "catalogue-skeleton");
cpSync(join(guideRoot, "how-to/extend/catalogue-pack-skeleton"), owned, { recursive: true });
const bin = join(process.cwd(), "node_modules/@openlup/platform/src/lifecycle/openlup.mjs");
const invoke = args => {
 const result = spawnSync(process.execPath, [bin, ...args, "--json"], { encoding: "utf8" });
 assert.equal(result.error, undefined); assert.equal(result.signal, null);
 const report = JSON.parse(result.stdout); assert.equal(report.formatVersion, 1); assert.equal(report.exitCode, result.status);
 assert.equal(result.stdout.trim().split("\\n").length, 1); return report;
};
const registry = "./catalogue-skeleton/catalogue.json";
const command = ["catalogue", "check", "--packs", registry];
const text = readFileSync(join(owned, "catalogue.json"), "utf8"), subject = JSON.parse(text);
const write = (name, value) => { const path = join(owned, name); writeFileSync(path, JSON.stringify(value)); return ["catalogue", "check", "--packs", path]; };
const findingIdentity = ({code,path,severity}) => ({code,path,severity});
const cases = [
 { name: "guide_skeleton_reports_unavailable_content_evidence", async run() {
   assert.equal(subject.packs[0].drafts[0].schemaVersion, 3);
   for (const report of [await runCatalogExtensionConformance(text), invoke(command)]) {
     assert.equal(report.state,"unavailable"); assert.equal(report.exitCode,2);
     assert.deepEqual(report.findings.map(findingIdentity), [
       {code:"conformance_owner_unavailable",path:"/packs/0/drafts/0/product/sharedContent",severity:"error"},
     ]);
   }
 } },
 { name: "catalogue_check_cli_reports_stable_codes_and_exit", async run() {
   assert.equal(invoke([...command, "--app", "unused"]).exitCode, 64);
   assert.equal(invoke(["verify", "--packs", registry]).exitCode, 64);
   assert.equal(invoke(["upgrade", "plan", "--packs", registry]).exitCode, 64);
   for (const flag of ["--root", "--from", "--to", "--schema-version"]) assert.equal(invoke([...command, flag, "unused"]).exitCode, 64);
   const unavailable = invoke(write("unavailable.json", {...subject, requiredChecks:["taxonomy"]}));
   assert.equal(unavailable.exitCode, 2);
   assert(unavailable.findings.some(f => f.code === "conformance_owner_unavailable" && f.path === "/requiredChecks/0"));
   const invalidSubject = structuredClone(subject); invalidSubject.packs[0].pack.types.push(invalidSubject.packs[0].pack.types[0]);
   const invalidArgs = write("invalid.json", invalidSubject), invalid = invoke(invalidArgs);
   assert.equal(invalid.exitCode, 1); assert(invalid.findings.some(f => f.code === "definition_duplicate_identity")); assert.deepEqual(invalid, invoke(invalidArgs));
   for (const finding of invalid.findings) { assert(finding.path.startsWith("/packs/")); assert(finding.fix); assert(finding.recipe); assert.equal(finding.recheck, "npx --no -- openlup " + [...invalidArgs, "--json"].join(" ")); }
   const source = 'import {writeFileSync} from "node:fs"; writeFileSync("catalogue-effect", "effect"); export default {packs:[]}; // SENSITIVE_LOAD_DETAIL';
   writeFileSync(join(owned,"executable.mjs"), source);
   await assert.rejects(runCatalogExtensionConformance(source), SyntaxError);
   const failure = invoke(["catalogue", "check", "--packs", join(owned,"executable.mjs")]);
   assert.equal(failure.exitCode, 64); assert(!JSON.stringify(failure).includes("SENSITIVE_LOAD_DETAIL")); assert(!existsSync("catalogue-effect"));
   assert.equal(invoke(["catalogue", "check", "--packs", "./absent.json"]).exitCode, 74);
   assert.equal(invoke(["catalogue", "check"]).exitCode, 64);
   let reads = 0; const inspect = () => { reads++; throw Error("inspection"); };
   const promise = Promise.resolve(); Object.defineProperty(promise,"constructor",{get:inspect});
   const species = Promise.resolve(); Object.defineProperty(species,"constructor",{value:Object.defineProperty({},Symbol.species,{get:inspect})});
   for (const value of [promise,species,new Proxy({},{get:inspect,getPrototypeOf:inspect,ownKeys:inspect}),Object("{}"),Object.defineProperty({},"packs",{get:inspect})]) {
     const report = await runCatalogExtensionConformance(value); assert.equal(report.exitCode,1); assert.equal(report.findings[0].path,""); assert.equal(report.findings[0].code,"conformance_subject_invalid");
   }
   assert.equal(reads,0);
   for (const field of ["incoming","retained"]) for (const row of [{},null]) {
     const malformed = {packs:[{pack:subject.packs[0].pack,combinations:[{type:{key:"stationery:notebook",version:1},input:{axes:[],typed:true,incoming:[],retained:[],[field]:[row]}}]}]};
     for (const report of [await runCatalogExtensionConformance(JSON.stringify(malformed)),invoke(write("malformed.json",malformed))]) {
       assert.equal(report.exitCode,1); assert.equal(report.findings[0].code,"conformance_subject_invalid"); assert.equal(report.findings[0].path,"/packs/0/combinations/0/input/"+field+"/0");
     }
   }
 } },
 { name: "conformance_reuses_row_validators", async run() {
   const pack = structuredClone(subject.packs[0].pack), type = {key:pack.types[0].key,version:1};
   pack.types[0].attributes = [{key:"flag",scope:"variant",valueType:{kind:"boolean"},required:false,cardinality:{min:0,max:1},filterable:true,facetable:true,public:true,displayOrder:0,labels:{}}];
   pack.types[0].dimensions = [{key:"flag",kind:"boolean"}]; pack.types[0].axes = [{key:"flag",attributeKey:"flag"}];
   const definition = {...pack.types[0],validateContent:()=>[{code:"conformance_owner_unavailable",path:""}]};
   const input = {productAttributes:{flag:true},skus:[{id:"00000000-0000-4000-8000-000000000002"}]};
   const prepared = prepareCatalogAttributeProjection(await validateCatalogAttributes(definition,input),"7"); assert.equal(prepared.prepared,false);
   const attributes = {packs:[{pack,attributes:[{type,input,publicationRevision:"7"}]}]};
   const definitionWarnings = [
     {code:"advisory_filter_flags_unused",path:"/packs/0/pack/types/0/attributes/0/filterable",severity:"warning"},
   ];
   for (const report of [await runCatalogExtensionConformance(JSON.stringify(attributes)),invoke(write("attributes.json",attributes))]) {
     assert.equal(report.state,"violated"); assert.equal(report.exitCode,1);
     assert.deepEqual(report.findings.map(findingIdentity),[
       ...prepared.issues.map(issue=>({...issue,path:"/packs/0/attributes/0/input"+issue.path,severity:"error"})),
       ...definitionWarnings,
     ]);
   }
   const changes = {axes:["flag"],typed:true,retained:[],incoming:[{skuId:"one",state:"active",optionValues:{flag:{kind:"boolean",value:true}}},{skuId:"two",state:"active",optionValues:{flag:{kind:"boolean",value:true}}}]};
   let issue; try {validateCatalogCombinationChangesV2({...changes,definition});} catch(error) {assert(error instanceof CatalogCombinationError);issue=error;}
   assert(issue);
   const combinations={packs:[{pack,combinations:[{type,input:changes}]}]};
   for (const report of [await runCatalogExtensionConformance(JSON.stringify(combinations)),invoke(write("combinations.json",combinations))]) {
     assert.equal(report.state,"violated"); assert.equal(report.exitCode,1);
     assert.deepEqual(report.findings.map(findingIdentity),[
       {code:issue.code,path:"/packs/0/combinations/0/input/incoming/1/skuId",severity:"error"},
       ...definitionWarnings,
     ]);
   }
 } },
 { name: "catalogue_codes_link_existing_recipes", run() {
   const guide = readFileSync(join(guideRoot, "how-to/extend/catalogue-extension.md"), "utf8");
   const codes = readFileSync(join(guideRoot, "reference/refusal-codes.md"), "utf8");
   const anchors = new Set([...guide.matchAll(/^## (.+)$/gm)].map(match => match[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")));
   for (const [code, rule] of Object.entries(CATALOG_CONFORMANCE_RULES)) {
     assert(anchors.has(rule.recipe.split("#")[1]), code); assert(codes.includes("[\`" + code + "\`](../" + rule.recipe + ")"), code);
   }
   for (const fragment of codes.split("[\`")) {
     if (!fragment.includes("\`](../how-to/extend/catalogue-extension.md#")) continue;
     const [code, rest] = fragment.split("\`](../"); assert.equal(CATALOG_CONFORMANCE_RULES[code]?.recipe, rest.split(")")[0]);
   }
 } },
];
for (const test of cases) { await test.run(); console.log(test.name + ": PASS"); }
const three = [1,2,3].map(index => {
 const entry = subject.packs[0], namespace = "synthetic" + index;
 const type = {...entry.pack.types[0], key:namespace + ":notebook"};
 return {...entry, pack:{...entry.pack, id:namespace, namespace, types:[type]}, drafts:entry.drafts.map(draft => ({...draft, product:{...draft.product, type:{key:type.key, version:type.version}}}))};
});
const start = performance.now(); const report = await runCatalogExtensionConformance(JSON.stringify({packs:three}));
// Synthetic fixture timing only, not full reference-pack completion or a timing gate.
console.log("synthetic three-pack warm check ms=" + (performance.now()-start).toFixed(3));
assert.equal(report.exitCode, 2);
assert.deepEqual(report.findings.map(finding => finding.code), three.map(() => "conformance_owner_unavailable"));
`).trim());
}

const catalogDescriptor = "packages/platform/src/catalog/sql.ts";
type CatalogMigrationTuple = { catalogPath: string; position: number; sha256: string };

export function catalogMigrationExpectations(descriptor: string, manifest: Pick<PlatformMigrationPlan, "baseline" | "forward">): CatalogMigrationTuple[] {
  const entries = [manifest.baseline, ...manifest.forward];
  const stub = `
const entries = ${JSON.stringify(entries)};
export function packagedPlatformMigrationPosition(path, sha256) {
  const position = entries.findIndex(entry => entry.file === path && entry.sha256 === sha256);
  if (position === -1) throw new Error("no canonical path and SHA-256 match for " + path + ". Use the canonical path and SHA-256");
  return position;
}
`;
  let tuples: CatalogMigrationTuple[];
  try {
    const result = execFileSync(process.execPath, ["--input-type=module", "--eval", `
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
const { source, stub } = JSON.parse(readFileSync(0, "utf8"));
const descriptorUrl = new URL(${JSON.stringify(catalogDescriptor)}, import.meta.url).href;
const stubSpecifier = "../migrations/index.js";
const stubUrl = new URL(stubSpecifier, descriptorUrl).href;
registerHooks({
  resolve(specifier, { parentURL }) {
    if (parentURL === import.meta.url && specifier === descriptorUrl) return { url: descriptorUrl, shortCircuit: true };
    if (parentURL === descriptorUrl && specifier === stubSpecifier) return { url: stubUrl, shortCircuit: true };
    throw new Error("unsupported import " + specifier + ". Extend the catalogue descriptor stub map");
  },
  load(url) {
    return { format: "module", source: url === descriptorUrl ? source : stub, shortCircuit: true };
  },
});
try {
  const { CATALOG_MIGRATIONS } = await import(descriptorUrl);
  if (!Array.isArray(CATALOG_MIGRATIONS)) throw new Error("export CATALOG_MIGRATIONS as an array");
  const tuples = [];
  for (let index = 0; index < CATALOG_MIGRATIONS.length; index++) {
    const entry = CATALOG_MIGRATIONS[index];
    const { catalogPath, position, sha256 } = entry && typeof entry === "object" ? entry : {};
    if (typeof catalogPath !== "string" || typeof position !== "number" || typeof sha256 !== "string") {
      throw new Error("CATALOG_MIGRATIONS[" + index + "] must be an object with a string catalogPath, a numeric position and a string sha256. To fix it, remove the extra comma or restore the entry");
    }
    tuples.push({ catalogPath, position, sha256 });
  }
  process.stdout.write(JSON.stringify(tuples));
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
`], {
      cwd: root, env: isolatedConsumerEnv(), encoding: "utf8", timeout: 120_000, stdio: ["pipe", "pipe", "pipe"],
      input: JSON.stringify({ source: stripTypeScriptTypes(descriptor), stub }),
    });
    tuples = JSON.parse(result);
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    throw new Error(`committed ${catalogDescriptor} does not evaluate: ${failure.stderr?.trim() || failure.message}`);
  }
  for (const tuple of tuples) {
    const position = entries.findIndex(entry => entry.file === tuple.catalogPath);
    const canonical = entries[position];
    const unit = `committed ${catalogDescriptor}: ${tuple.catalogPath}`;
    if (!canonical) throw new Error(`${unit} is absent from the canonical manifest. Select a path from ${PLATFORM_MIGRATION_MANIFEST}`);
    if (tuple.position !== position) throw new Error(`${unit} position differs from the canonical manifest. Set position to ${position}`);
    if (tuple.sha256 !== canonical.sha256) throw new Error(`${unit} sha256 differs from the canonical manifest. Set sha256 to ${canonical.sha256}`);
  }
  const seen = new Set<string>();
  for (const { catalogPath } of tuples) {
    if (seen.has(catalogPath)) throw new Error(`committed ${catalogDescriptor}: duplicate path ${catalogPath}. Remove the repeated entry`);
    seen.add(catalogPath);
  }
  if (!tuples.length) throw new Error(`committed ${catalogDescriptor}: empty CATALOG_MIGRATIONS selection. Restore at least one migration entry`);
  return tuples;
}

/** SDK-absent catalog operations and inert structural contribution, reused by the selected P7 case. */
export function proveCatalogCompositionConsumer(consumer: string) {
  // HEAD owns expectations independently of both working-tree edits and packed bytes.
  const descriptor = command("git", ["show", `HEAD:${catalogDescriptor}`], root, isolatedConsumerEnv());
  const manifest = JSON.parse(command("git", ["show", `HEAD:${PLATFORM_MIGRATION_MANIFEST}`], root, isolatedConsumerEnv()));
  const expected = catalogMigrationExpectations(descriptor, manifest);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
const manifest = new URL("./node_modules/@openlup/platform/sql/manifest.json", import.meta.url);
const aside = new URL("manifest.json.presence-probe", manifest);
renameSync(manifest, aside);
try {
  const catalog = await import("@openlup/platform/catalog");
  await import("@openlup/platform/composition");
  assert.equal(typeof catalog.CATALOG_MIGRATIONS.at(-1).id, "string");
} catch (cause) {
  throw new Error("presence-only import failed without the packaged SQL manifest", { cause });
} finally {
  renameSync(aside, manifest);
}
`);
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import * as catalog from "@openlup/platform/catalog";
import { createCatalogContribution } from "@openlup/platform/composition";
const statements = [];
const executor = { query: async (sql, values) => { statements.push([sql, values]); return { rows: [] }; } };
const native = catalog.createPostgresCatalogSkuEnvelopeReadPort(executor);
assert.deepEqual(await native.listActiveSkuEnvelopes({ cursor: null, limit: 1, skuCodes: ["P7-UNIT"] }), { items: [], nextCursor: null });
assert.equal(statements.length, 1);
await assert.rejects(native.getSkuEnvelope({ kind: "sku_code", skuCode: "ABSENT" }), error => error instanceof catalog.CatalogSkuAuthorityError && error.code === "catalog_sku_authority_sku_absent");
const draft = catalog.createPostgresCatalogDraftStore({ query: async () => { throw { code: "42501" }; } });
assert.deepEqual(await draft.apply({ canonicalCommand: "{}", fingerprint: "a".repeat(64), actorId: "synthetic" }), { outcome: "unauthorized", reason: "operator_required" });
assert.deepEqual(catalog.CATALOG_MIGRATIONS.map(unit => unit.position), ${JSON.stringify(expected.map(unit => unit.position))}, "installed catalogue migrations differ from the committed canonical manifest");
for (const unit of catalog.CATALOG_MIGRATIONS) assert.equal(createHash("sha256").update(readFileSync(unit.url)).digest("hex"), unit.sha256);
const quote = () => { throw new Error("synthetic_quote_unavailable"); };
const selected = createCatalogContribution({ version: JSON.parse(readFileSync(new URL("./node_modules/@openlup/platform/package.json", import.meta.url))).version, requiredSchema: { version: "complete", migration: "complete", objects: [] },
  catalog: { read: native.getSkuEnvelope, draft: draft.apply }, pricing: { quote }, promotions: {}, routes: [] });
assert.equal(selected.ports["@openlup/platform/catalog:read"], native.getSkuEnvelope);
assert.equal(selected.ports["@openlup/platform/catalog:draft"], draft.apply);
assert.equal(selected.ports["@openlup/platform/pricing:quote"], quote);
assert.throws(selected.ports["@openlup/platform/pricing:quote"], /synthetic_quote_unavailable/);
assert.deepEqual(selected.contributions.map(item => item.manifest.module.id), ["catalog", "pricing", "promotions"]);
assert.deepEqual(catalog.CATALOG_MIGRATIONS.map(({ catalogPath, position, sha256 }) => ({ catalogPath, position, sha256 })),
  ${JSON.stringify(expected)}, "installed catalogue migrations differ from the committed canonical manifest");
`);
}

/** The actual public host closure, with package imports resolving only installed bytes. */
export function installPartnerAcquisitionHostBinding(consumer: string, checkout = root): void {
  for (const relative of [
    "server/runtime/partners/partnerAcquisitionBinding",
    "server/domains/platform-runtime/platformKernel",
    "server/adapters/postgres/partners/partnerAcquisitionRoutines",
  ]) {
    const target = join(consumer, relative + ".js");
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, stripTypeScriptTypes(readFileSync(join(checkout, relative + ".ts"), "utf8")));
  }
}

/** No optional driver may be loaded before the actual host's selection guards. */
export function provePartnerAcquisitionBindingConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
assert.throws(() => require.resolve("pg"), { code: "MODULE_NOT_FOUND" });
const bindingSource = readFileSync(new URL("./server/runtime/partners/partnerAcquisitionBinding.js", import.meta.url), "utf8");
assert(!/^\\s*import\\s+[^;]*partnerAcquisitionRoutines/mu.test(bindingSource), "partner binding must not statically import the postgres adapter");
const { resolvePartnerAcquisitionBinding, closePartnerAcquisitionBindings } = await import("./server/runtime/partners/partnerAcquisitionBinding.js");
try {
  for (const env of [
    { PLATFORM_BUNDLE: "vercel-supabase", DATABASE_URL: "postgresql://unused.invalid/partners" },
    { PLATFORM_BUNDLE: "node-postgres" },
    { PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "   " },
  ]) assert.equal(await resolvePartnerAcquisitionBinding(env), null);
  const port = await resolvePartnerAcquisitionBinding({ PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "postgresql://unused.invalid/partners" });
  assert(port && typeof port.list === "function");
  await assert.rejects(
    () => port.list({ actorRef: "11111111-1111-4111-8111-111111111111", view: "partner_acquisition_v1", limit: 1 }),
    error => error.message.startsWith("OPENLUP_E_PEER_MISSING: pg is required by ") && Boolean(error.cause),
  );
} finally {
  await closePartnerAcquisitionBindings();
}
`);
}

/** Real default host binding, using the existing complete native catalogue fixture. */
function provePartnerAcquisitionBindingPostgres(consumer: string, connectionString: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import pg from "pg";
import { fileURLToPath } from "node:url";
import { createPostgresPartnerAcquisitionPort } from "@openlup/platform/marketing/server/postgres";
import * as facade from "./server/adapters/postgres/partners/partnerAcquisitionRoutines.js";
import { resolvePartnerAcquisitionBinding, closePartnerAcquisitionBindings } from "./server/runtime/partners/partnerAcquisitionBinding.js";
assert.equal(facade.createPostgresPartnerAcquisitionPort, createPostgresPartnerAcquisitionPort);
assert(fileURLToPath(import.meta.resolve("@openlup/platform/marketing/server/postgres")).startsWith(process.cwd() + "/node_modules/"));
const connectionString = process.argv[2], actorRef = "b3000000-0000-4000-8000-000000000001";
const env = { PLATFORM_BUNDLE: "node-postgres", DATABASE_URL: "  " + connectionString + "  " };
const usedPools = new Set(), endedPools = [], connections = [];
const connect = pg.Pool.prototype.connect, end = pg.Pool.prototype.end;
pg.Pool.prototype.connect = function(...args) {
  usedPools.add(this); connections.push(this);
  return Reflect.apply(connect, this, args);
};
pg.Pool.prototype.end = function(...args) {
  endedPools.push(this);
  return Reflect.apply(end, this, args);
};
const inspection = new pg.Client({ connectionString });
try {
  await inspection.connect();
  const [port, concurrent] = await Promise.all([resolvePartnerAcquisitionBinding(env), resolvePartnerAcquisitionBinding({ ...env, DATABASE_URL: connectionString })]);
  assert(port); assert.equal(concurrent, port);
  assert.equal(await resolvePartnerAcquisitionBinding(env), port);
  assert.equal(connections.length, 0, "host resolution must not connect");
  const input = { idempotencyKey: "partner-reference-submit-0001", requesterKey: "partner-reference-requester", policyVersion: "privacy-v1",
    sourcePath: "/partners/b2b-inquiries", acceptedAt: "2026-01-12T10:00:00.000Z",
    request: { company: "  North  Studio  ", country: " gb ", firstName: " Ada ", lastName: " Vale ",
      email: " Reference@Studio.Example ", phone: "+44 (20) 1234-5678", notes: " Distinct  reference note " } };
  const submitted = await port.submit(input);
  assert.equal(submitted.ok, true); assert.equal(submitted.replayed, false);
  const row = submitted.value;
  assert.match(row.caseRef, /^acquisition-case:[0-9a-f-]{36}$/);
  assert.match(row.contactRef, /^acquisition-contact:[0-9a-f-]{36}$/);
  assert.equal(Date.parse(row.createdAt), Date.parse(input.acceptedAt));
  assert.equal(Date.parse(row.updatedAt), Date.parse(input.acceptedAt));
  assert.deepEqual(row, { contractVersion: "partner_acquisition_v1", caseRef: row.caseRef, contactRef: row.contactRef,
    organization: { name: "North Studio", country: "GB" }, contact: { firstName: "Ada", lastName: "Vale", email: "reference@studio.example", phone: "+442012345678" },
    notes: "Distinct reference note", status: "new", version: 1, createdAt: row.createdAt, updatedAt: row.updatedAt });
  const query = { actorRef, view: "partner_acquisition_v1", limit: 100 };
  const listed = await port.list(query);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.value, { contractVersion: "partner_acquisition_v1", cases: [row], nextCursor: null });
  const command = { actorRef, idempotencyKey: "partner-reference-transition-0001", request: { id: row.caseRef, expectedVersion: 1, status: "contacted" } };
  const transitioned = await port.transition(command);
  assert.equal(transitioned.ok, true); assert.equal(transitioned.replayed, false);
  assert(Number.isFinite(Date.parse(transitioned.value.updatedAt)));
  assert.deepEqual(transitioned.value, { ...row, status: "contacted", version: 2, updatedAt: transitioned.value.updatedAt });
  const snapshot = async () => (await inspection.query(
    "SELECT c.source_kind,c.policy_version,c.source_path,c.lifecycle,c.state_version,contact.contact_reference,contact.normalized_email,contact.normalized_phone,d.organization_name,d.country_code,d.first_name,d.last_name,d.notes,(SELECT jsonb_agg(jsonb_build_object('scope',scope,'projection',result_projection) ORDER BY scope) FROM acquisition_private.commands WHERE case_id=c.id) receipts,(SELECT jsonb_agg(jsonb_build_object('action',action,'actor',actor_id) ORDER BY action) FROM acquisition_private.audit WHERE case_id=c.id) audit FROM acquisition_private.cases c JOIN acquisition_private.contacts contact ON contact.case_id=c.id JOIN acquisition_private.partner_details d ON d.case_id=c.id WHERE c.case_reference=$1", [row.caseRef])).rows;
  const stored = await snapshot();
  assert.deepEqual(stored, [{ source_kind: "partner_inquiry", policy_version: "privacy-v1", source_path: input.sourcePath,
    lifecycle: "contacted", state_version: "2", contact_reference: row.contactRef, normalized_email: row.contact.email, normalized_phone: row.contact.phone,
    organization_name: row.organization.name, country_code: row.organization.country, first_name: row.contact.firstName, last_name: row.contact.lastName, notes: row.notes,
    receipts: [{ scope: "partner_submit", projection: row }, { scope: "partner_transition", projection: transitioned.value }],
    audit: [{ action: "submitted", actor: null }, { action: "transitioned", actor: actorRef }] }]);
  assert.equal(usedPools.size, 1); assert.equal(connections.length, 3);
  const originalPool = [...usedPools][0];
  await closePartnerAcquisitionBindings(); assert.deepEqual(endedPools, [originalPool]);
  await closePartnerAcquisitionBindings(); assert.deepEqual(endedPools, [originalPool]);
  const reopened = await resolvePartnerAcquisitionBinding(env);
  assert(reopened); assert.notEqual(reopened, port);
  assert.equal(connections.length, 3, "reopening must not connect before work");
  const retained = await reopened.list(query);
  assert.equal(retained.ok, true);
  assert.deepEqual(retained.value, { contractVersion: "partner_acquisition_v1", cases: [transitioned.value], nextCursor: null });
  assert.deepEqual(await reopened.submit(input), { ok: true, value: row, replayed: true });
  assert.deepEqual(await reopened.transition(command), { ok: true, value: transitioned.value, replayed: true });
  assert.deepEqual(await snapshot(), stored, "replays must not mutate persisted fields, receipts or audit");
  assert.equal(usedPools.size, 2); assert.equal(connections.length, 6);
  await closePartnerAcquisitionBindings();
  assert.deepEqual(endedPools, [...usedPools]);
  await closePartnerAcquisitionBindings(); assert.equal(endedPools.length, 2);
} finally {
  try { await closePartnerAcquisitionBindings(); }
  finally {
    pg.Pool.prototype.connect = connect; pg.Pool.prototype.end = end;
    await inspection.end();
  }
}
console.log("Partner reference default binding installed PostgreSQL PASS (fields, original replay, cache, close/reopen)");
`, [connectionString]);
}

/** Copy only the actual host composition; all package imports resolve installed bytes. */
export function installA1HostBinding(consumer: string, checkout = root): void {
  for (const relative of ["communications/a1ReferenceBinding", "communications/referenceComposition", "communications/communicationsSchema", "outbox/candidateAdmission"]) {
    const target = join(consumer, "server/runtime", relative + ".js");
    mkdirSync(dirname(target), { recursive: true });
    const source = readFileSync(join(checkout, "server/runtime", relative + ".ts"), "utf8");
    writeFileSync(target, stripTypeScriptTypes(source));
  }
}

/** Uses the same SDK-absent installed-consumer runner as the adapter proofs. */
export function proveA1ReferenceBindingConsumer(consumer: string, phase: "imports" | "selection"): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const bindingUrl = new URL("./server/runtime/communications/a1ReferenceBinding.js", import.meta.url);
const source = readFileSync(bindingUrl, "utf8");
// No absolute/checkout fallback may coexist with successful installed resolution.
for (const [, specifier] of source.matchAll(/\\b(?:from\\s*|import\\s*\\()\\s*["']([^"']+)["']/g)) {
 if (specifier.startsWith("@openlup/")) assert(fileURLToPath(import.meta.resolve(specifier)).startsWith(process.cwd() + "/node_modules/"), "P3 installed resolution");
 assert(!specifier.startsWith("/") && !specifier.startsWith("file:"), "P3 checkout fallback");
}
globalThis.fetch = () => { throw Error("ambient network forbidden"); };
const { createA1ReferenceBinding } = await import(bindingUrl.href);
let loads = 0, posts = 0, clocks = 0, credentials = 0;
assert.equal(await createA1ReferenceBinding(), undefined);
assert.equal(await createA1ReferenceBinding({ enabled:false, loadHostInputs:()=>{loads++;throw Error("eager");} }), undefined);
assert.equal(loads, 0);
const candidate = {artifact:"synthetic",configuration:"selected",environment:"disposable",database:"synthetic",schema:"70"};
const binding = {account:"synthetic",environment:"disposable",namespace:"cold",mappingVersion:"1"};
const values = new Map();
const host = {
 migrationIdentity:"70", admission:{candidate,currentIdentity:()=>candidate,
 observed:{loadedPackages:[{name:"@openlup/core",version:"0.17.0",kind:"kernel"},{name:"@openlup/platform",version:"0.17.0",kind:"rail"}],inventoryComplete:true},
 schemaProbe:{observe:async required=>({database:"synthetic",version:"70",objects:required.objects.map(object=>({object,present:true}))})}},
 sender:{environmentTagName:"host_env",policy:to=>({mode:"sandbox_sink",reason:"synthetic",intendedRecipient:to,recipient:"sink@example.invalid",credential:"synthetic",environmentTag:"non_production"}),fetch:async()=>{posts++;return Response.json({id:"cold"});}},
 callback:{environmentTagName:"host_env",webhookSecret:"synthetic",port:{findSend:async()=>null,applyObservation:async()=>{throw Error("unexpected callback");},recordAttempt:async()=>{}}},
 marketing:{binding,audience:{kind:"account-wide"},subjectMapper:()=>undefined,resolveCredential:()=>{credentials++;return undefined;},authorizations:new Map(),localEvidence:new Map(),
 storage:{availability:{account:binding.account,environment:binding.environment,busy:false,quarantined:true},get:async key=>values.get(key)??null,compareAndSwap:async()=>{throw Error("unexpected storage");}},now:()=>{clocks++;return 1;}},
 delivery:{database:{connectionString:"postgresql://unused.invalid/cold"},options:{binding:"synthetic"},resolveCredential:()=>{throw Error("unselected credential");},now:()=>{throw Error("unselected clock");},limit:1,graceMinutes:45}
};
const unselected = await createA1ReferenceBinding({enabled:true,loadHostInputs:()=>host});
assert.equal(unselected.admitted,true,"P3 installed admission");
assert.deepEqual(unselected.runtime.routes,[],"P3 empty default routes");assert.deepEqual(unselected.runtime.schedules,[],"P3 empty default schedules");assert.deepEqual(unselected.runtime.handlers,[],"P3 empty default handlers");
assert.equal(unselected.ports.marketing.capabilities.operations["profile.sync"].state,"verification_pending");
assert.deepEqual(await unselected.ports.marketing.newsletter.sync({}),{status:"skipped",reason:"unsupported"});
assert.equal(posts+clocks+credentials,0,"P3 no unselected effects");
if (${JSON.stringify(phase)} === "selection") {
 let selected;
 host.select=ports=>{selected=ports;return {routes:[{id:"/synthetic",handle:ports.webhook}],schedules:[{id:"synthetic",cadenceSeconds:60,run:ports.reconcile}],handlers:[]};};
 const active = await createA1ReferenceBinding({enabled:true,loadHostInputs:()=>host});
 assert.equal(active.ports,selected,"P3 exact selected ports");
 for (const [key,value] of Object.entries(selected)) assert.equal(active.runtime.ports[key],value,"P3 exact admitted callable");
 assert.equal(active.runtime.routes.length,1);assert.equal(active.runtime.schedules.length,1);assert.deepEqual(active.runtime.handlers,[]);
 assert.equal(active.runtime.routes[0].handle,selected.webhook,"P3 exact selected route");assert.equal(active.runtime.schedules[0].run,selected.reconcile,"P3 exact selected schedule");
 const { guardEmailTransport } = await import("@openlup/platform/communications");
 const transport = guardEmailTransport(selected.transport);
 assert.equal(transport,selected.transport,"P3 existing transport injection seam");
 assert.equal((await transport.send({from:"sender@example.invalid",to:"reader@example.invalid",subject:"Synthetic",html:"<p>Notice</p>"})).outcome.ok,true);
 assert.equal(posts,1,"P3 single sender");
 assert.deepEqual(Object.keys(active.ports).sort(),["marketing","reconcile","transport","webhook"]);
 assert(!/subscription|claimBatch|setInterval|setTimeout/.test(source),"P3 no second executor or subscription writer");
}
`);
}

export function platformConsumerInstallArgs(packages: string[], sdkPresent = false): string[] {
  return ["install", ...(sdkPresent ? ["--prefer-offline", "--min-release-age=3"] : ["--offline"]), "--ignore-scripts", "--omit=optional", "--legacy-peer-deps", "--no-audit", "--fund=false", ...packages];
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && child.pid) {
    try { process.kill(-child.pid, signal); return; } catch { /* process group may already have exited */ }
  }
  child.kill(signal);
}

function spawnNeutralStarterConsumer(
  checkout: string,
  manifestPath: string,
  commit: string,
  starterTmp: string,
): { child: ChildProcess; done: Promise<{ stdout: string; stderr: string }> } {
  const qualificationUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "exact-set-qualification.mjs")).href;
  const packInputUrl = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "pack-manifest-input.ts")).href;
  const script = `
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proveNeutralStarterConsumer } from ${JSON.stringify(qualificationUrl)};
import { isolatedConsumerEnv, readCurrentPackManifest } from ${JSON.stringify(packInputUrl)};
const [checkout, manifestPath, commit] = process.argv.slice(1);
const packs = readCurrentPackManifest(checkout, manifestPath, commit);
const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8"));
const locked = (name) => {
  const version = lock.packages?.["node_modules/" + name]?.version;
  if (typeof version !== "string") throw new Error("Missing locked consumer input: " + name);
  return name + "@" + version;
};
const artifacts = mkdtempSync(join(tmpdir(), "openlup-starter-packs-"));
const packEnv = { ...isolatedConsumerEnv(), npm_config_cache: join(artifacts, ".npm-cache") };
try {
  const packInstalled = (name) => {
    const directory = join(checkout, "node_modules", name);
    if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error("Consumer input " + name + " must be an ordinary installed directory");
    const version = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version;
    if (name + "@" + version !== locked(name)) throw new Error("Consumer input " + name + " differs from the lockfile");
    const [info] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], {
      cwd: directory, env: packEnv, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"],
    }));
    return join(artifacts, info.filename);
  };
  proveNeutralStarterConsumer(checkout, packs, packInstalled);
} finally {
  rmSync(artifacts, { recursive: true, force: true });
}
`;
  const child = spawn(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", script, checkout, manifestPath, commit],
    {
      cwd: checkout,
      env: { ...isolatedConsumerEnv(), TMPDIR: starterTmp, TMP: starterTmp, TEMP: starterTmp },
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );
  const done = new Promise<{ stdout: string; stderr: string }>((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr?.on("data", (chunk: string) => { stderr += chunk; });
    let settled = false;
    child.once("error", error => {
      if (settled) return;
      settled = true;
      rejectPromise(Object.assign(error, { stdout, stderr }));
    });
    child.once("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolvePromise({ stdout, stderr });
      else rejectPromise(Object.assign(new Error(`Neutral starter consumer proof exited with ${signal ?? code}`), { status: code, signal, stdout, stderr }));
    });
  });
  return { child, done };
}

export function runPlatformColdConsumer(checkout = root, environment = processEnvironment): Promise<void> {
  const manifest = environment.OPENLUP_PACK_MANIFEST, commit = environment.OPENLUP_PACK_COMMIT;
  if (!manifest || !commit || !/^[a-f0-9]{40}$/u.test(commit)) throw new Error("Missing or malformed OPENLUP_PACK_MANIFEST / OPENLUP_PACK_COMMIT");
  const resolvedManifest = resolve(manifest);
  const packs = readCurrentPackManifest(checkout, resolvedManifest, commit); // Refuse before install or service startup.
  command(process.execPath, ["scripts/settings-catalogue.ts"], checkout, isolatedConsumerEnv());
  const projectionErrors = checkPlatformMigrationProjection(checkout);
  if (projectionErrors.length) throw new Error(projectionErrors.join("\n"));
  const inputs = ["@openlup/core", "@openlup/platform"].map(name => {
    const pack = packs.get(name);
    if (!pack) throw new Error(`Verified manifest has no ${name} tarball (platform must be publishable in the package inventory)`);
    return pack;
  });
  return (async () => {
    const consumer = mkdtempSync(join(tmpdir(), "openlup-platform-consumer-"));
    const starterTmp = mkdtempSync(join(tmpdir(), "openlup-starter-tmp-"));
    // Run the independent neutral starter cold-consumer proof in parallel in its own parent-owned temp root.
    const starter = spawnNeutralStarterConsumer(checkout, resolvedManifest, commit, starterTmp);
    let starterSettled = false;
    const starterDone = starter.done.then(
      output => ({ ok: true as const, ...output }),
      error => ({ ok: false as const, error }),
    ).finally(() => { starterSettled = true; });
    let shuttingDownBySignal = false;
    const stopStarter = async (signal: NodeJS.Signals) => {
      if (!starterSettled) {
        killProcessGroup(starter.child, signal);
        const killTimer = setTimeout(() => { killProcessGroup(starter.child, "SIGKILL"); }, 5_000);
        killTimer.unref();
        try { await starterDone; } finally { clearTimeout(killTimer); }
      }
    };
    const removeTempRoots = () => {
      rmSync(consumer, { recursive: true, force: true, maxRetries: 3 });
      rmSync(starterTmp, { recursive: true, force: true, maxRetries: 3 });
    };
    const onSignal = (signal: NodeJS.Signals) => {
      if (shuttingDownBySignal) return;
      shuttingDownBySignal = true;
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      void stopStarter(signal).finally(() => {
        removeTempRoots();
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
    };
    const onSigterm = () => onSignal("SIGTERM");
    const onSigint = () => onSignal("SIGINT");
    process.once("SIGTERM", onSigterm);
    process.once("SIGINT", onSigint);
    try {
      const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8"));
      const locked = (name: string): string => {
        const version = lock.packages?.[`node_modules/${name}`]?.version;
        if (typeof version !== "string") throw new Error(`Missing locked consumer input: ${name}`);
        return `${name}@${version}`;
      };
      const artifacts = join(consumer, "packs"); mkdirSync(artifacts);
      const tarballs = inputs.map(pack => {
        const bytes = readFileSync(pack.path);
        if (createHash("sha256").update(bytes).digest("hex") !== pack.sha256 || `sha512-${createHash("sha512").update(bytes).digest("base64")}` !== pack.integrity) throw new Error(`Verified artifact changed before use: ${pack.name}`);
        const target = join(artifacts, `${pack.name.split("/")[1]}.tgz`); writeFileSync(target, bytes); return target;
      });
      writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "platform-cold-consumer", private: true, type: "module" }));
      // The SDK-absent phase uses only npm's default cache. Legacy peer mode prevents automatic peer installs;
      // physical and independent resolution checks below prove what omission flags cannot.
      const install = (packages: string[], sdkPresent = false) => process.stdout.write(command("npm", platformConsumerInstallArgs(packages, sdkPresent), consumer, isolatedConsumerEnv()));
      // The offline phase installs only local tarballs: npm ci caches the lockfile's tarballs but not their
      // registry metadata, so a cold runner cannot resolve version specs offline. Pack the locked runtime and
      // type inputs from the root's installed directories, as the Outbox proof does.
      const packInstalled = (name: string): string => {
        const directory = join(checkout, "node_modules", name);
        if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error(`Consumer input ${name} must be an ordinary installed directory`);
        const version = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version;
        if (`${name}@${version}` !== locked(name)) throw new Error(`Consumer input ${name} differs from the lockfile`);
        const [info] = JSON.parse(command("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", artifacts], directory, isolatedConsumerEnv()));
        return join(artifacts, info.filename);
      };
      install([...tarballs, ...["zod", "@types/node", "undici-types"].map(packInstalled)]);
    assertConsumerIsolation(consumer, checkout);
    const entries = assertExportInventory(consumer);
    for (const entry of entries) consumerNode(consumer, `await import("@openlup/platform/${entry}");`);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as catalog from "@openlup/platform/catalog";
import * as contracts from "@openlup/platform/catalog/contracts";
assert.equal(catalog.CatalogSkuAuthorityError, contracts.CatalogSkuAuthorityError);
assert.equal(catalog.canonicalCatalogDraftJson, contracts.canonicalCatalogDraftJson);
assert.equal(contracts.canonicalCatalogDraftJson({z:2,a:1}), '{"a":1,"z":2}');
assert.throws(() => contracts.canonicalCatalogDraftJson({value:NaN}), /draft_json_invalid/);
assert.throws(() => contracts.requireCurrentCatalogDocumentAuthority("product", null, null), contracts.CatalogSkuAuthorityError);
assert.deepEqual(catalog.parseCatalogActiveSkuSelection([" ITEM-1 "]), ["ITEM-1"]);
assert.throws(() => catalog.parseCatalogActiveSkuSelection(["ITEM-1", " ITEM-1 "]), /catalog_active_sku_selection_invalid/);
const handler = catalog.createCatalogDraftHandler({ store: {}, registry: {}, authorizeOperator: async () => null });
assert.deepEqual(await handler.execute({}, {}), { outcome: "unauthorized", reason: "draft_operator_required" });
// Catalog imports without pg: the native read store uses only the supplied executor.
const statements = [];
const native = catalog.createPostgresBundleCatalogStore({ query: async (sql, values) => { statements.push([sql, values]); return { rows: [] }; } });
assert.deepEqual(await native.listBundles({ status: "all", limit: 10, offset: 0 }), { bundles: [], total: 0 });
assert.equal(await native.getBundle({ code: "absent" }), null);
assert.deepEqual(await native.listActiveBundleCompositions(), []);
assert.deepEqual(await native.listBundleHistory({ code: "absent", limit: 10, offset: 0 }), { events: [], total: 0 });
assert.equal(statements.length, 6);
assert.deepEqual(catalog.BUNDLE_MIGRATIONS.map(unit => unit.position), [16, 19]);
await assert.rejects(() => catalog.createPostgresBundleCatalogStore({ query: async () => { throw Error("synthetic read failure"); } }).getBundle({ code: "absent" }), catalog.BundleCatalogReadError);
const composition = { code: "fixed-set", title: "Fixed set", fulfillmentMode: "virtual", currency: "XXX", targetPriceMinor: 2001, mode: "one_time",
  components: [
    { sku: "UNIT-A", title: "Unit A", productSlug: "unit-a", variantId: "variant-a", quantity: 2, isAddon: false, sortOrder: 0, referenceUnitPriceMinor: 1000 },
    { sku: "UNIT-B", title: "Unit B", productSlug: "unit-b", variantId: "variant-b", quantity: 1, isAddon: true, sortOrder: 1, referenceUnitPriceMinor: 500 },
  ] };
assert.deepEqual(catalog.evaluateBundleComposition(composition.components), { ok: true, violations: [] });
assert.deepEqual(catalog.evaluateBundleComposition([composition.components[0], composition.components[0]]), { ok: false, violations: ["DUPLICATE_COMPONENT"] });
const { deriveBundleAvailability } = catalog.createBundleAvailability({
  offerAvailabilityStatusFor: (value, threshold) => value === null ? "unknown" : value <= 0 ? "out_of_stock" : value <= threshold ? "low_stock" : "available",
  offerAvailabilityReasonCode: status => status,
});
const { createBundleAvailabilityService } = catalog.createBundleAvailabilityServices({ deriveBundleAvailability });
const rows = await createBundleAvailabilityService({ bundleCatalogReadPort: { listActiveBundleCompositions: async () => [composition] }, offerAvailabilityPort: catalog.createUnknownOfferAvailabilityPort() }).describeActiveBundles();
assert.equal(rows[0].availability.sellableNow, null);
const bundle = catalog.toSellableBundle(rows[0].composition, rows[0].availability);
assert.deepEqual(bundle.components.map(line => line.lineSubtotalMinor), [801, 800, 400]);
assert.equal(bundle.components.reduce((sum, line) => sum + line.lineSubtotalMinor, 0), 2001);
for (const line of bundle.components) assert.equal(line.effectiveUnitPriceMinor * line.quantity, line.lineSubtotalMinor);
assert.equal("createBundleAvailability" in contracts, false);
assert.equal("createAdminBundleHandlers" in contracts, false);

`);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as pricing from "@openlup/platform/pricing";
import * as contracts from "@openlup/platform/pricing/contracts";
assert.equal(pricing.OFFER_POLICY_V2, contracts.OFFER_POLICY_V2);
assert.equal(contracts.ACQUISITION_TERMS_CAPABILITY, "subscription-acquisition.v1");
assert.equal(contracts.COMMERCE_OFFER_PRICING_V3_CONTRACT_VERSION, "commerce.offer-pricing.v3");
assert.equal("selectAcquisitionTerms" in contracts, false);
assert.throws(() => pricing.selectAcquisitionTerms([], "2026-10-01T00:00:00Z", "ZZ", undefined),
  error => error instanceof pricing.AcquisitionTermsError && error.reason === "acquisition_terms_policy_unconfigured");
assert.equal(pricing.acquisitionExpectationChanged(undefined, undefined), false);
assert.equal(pricing.acquisitionExpectationChanged({ revision: "example-a", delivery2DiscountBps: 1700 }, undefined), true);
assert.deepEqual(pricing.acquisitionQuoteBinding(), {});
assert.equal(contracts.COMMERCE_CONTRACT_VERSION, "commerce.v0");
assert.equal("createCommerceQuoteSchemas" in contracts, false);
assert.equal("catalogFactsProvenanceSchema" in contracts, false);
assert.deepEqual(pricing.splitIncludedVat(12300, 2300), { netMinor: 10000, vatMinor: 2300 });
assert.deepEqual(pricing.calculateIncludedVat(12300, 2300), { netMinor: 10000, vatMinor: 2300 });
assert.equal(contracts.COMMERCE_OFFER_PRICING_CONTRACT_VERSION, "commerce.offer-pricing.v1");
assert.equal("createCommerceOfferPricingHandler" in contracts, false);
const readiness = pricing.createOfferPolicyReadinessCache({ now: () => 0 });
assert.equal((await readiness.read({ readOfferPolicyV2Readiness: async () => ({ ready: true }) })).ready, false);
const cache = pricing.createCommerceOfferPricingCache({ ttlMs: 10, now: () => 0 });
const value = { contractVersion: contracts.COMMERCE_OFFER_PRICING_CONTRACT_VERSION };
assert.equal(await cache.read("v1", async () => value), value);
assert.equal(await cache.read("v1", async () => { throw new Error("cached"); }), value);
const { z } = await import("zod");
const schemas = pricing.createCommerceQuoteSchemas({ currencySchema: z.string().regex(/^[A-Z]{3}$/),
  productSlugSchema: z.string().min(1), contextSchema: z.object({ mode: z.enum(["one_time", "subscription"]), promoCodes: z.array(z.string()) }) });
assert(schemas.createQuoteRequestSchema.safeParse({ lines: [{ sku: "ITEM", quantity: 1 }] }).success);
assert(!schemas.createQuoteRequestSchema.safeParse({ mode: "subscription", lines: [{ sku: "ITEM", quantity: 1 }] }).success);
assert(!pricing.quoteDiscountSchema.safeParse({ promotionEngineVersion: "promotion-engine.v2" }).success);
const profile = { included: true, country: "AA", category: "standard", vatRateBps: 2300, legalBasis: "Example" };
assert.throws(() => pricing.assertSupportedCommerceTaxProfile(profile, []), error => error instanceof pricing.CommerceQuoteError && error.code === "UNSUPPORTED_TAX_PROFILE");
assert.equal(pricing.deriveSubscriptionUnitPrice(1490, { discountBps: 1000, roundingQuantumMinor: 10, roundingRule: "FLOOR_TO_QUANTUM" }), 1340);
assert.equal("createPricingPolicyToken" in contracts, false);
assert.equal("subscriptionPricePolicyRevisionSchema" in contracts, false);
assert.throws(() => pricing.pricingPolicySnapshotSchema.parse({ offerPolicyVersion: contracts.OFFER_POLICY_V1, promotionEngineVersion: contracts.PROMOTION_ENGINE_V2 }));
const authority = pricing.createCommercePriceAuthorityPort({ listPriceLists: async () => [] });
await assert.rejects(authority.resolvePrice({ variantId: "item", mode: "one_time", regionCode: "AA", currency: "XXX", channel: "test", atTime: "2026-09-09T00:00:00.000Z" }), error => error instanceof pricing.CommercePriceAuthorityError && error.code === "active_price_list_not_found");
`);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import * as promotions from "@openlup/platform/promotions";
import * as contracts from "@openlup/platform/promotions/contracts";
assert.deepEqual(Object.keys(contracts), []);
// Promotions imports without pg: its store uses only the host executor. The selected
// data gateway retains the existing named missing-pg refusal (proveAdapterRefusals).
assert.equal(typeof promotions.createPostgresCommercePromoDataPort, "function");
let sqlCalls = 0;
const executor = { query: async sql => { sqlCalls++; assert(sql.includes("active_definitions")); return { rows: [{ result: [] }] }; } };
assert.deepEqual(await promotions.createPostgresCommercePromoDataPort(executor).listActivePromotions(), []);
assert.equal(sqlCalls, 1);
assert.deepEqual(promotions.PROMOTIONS_MIGRATIONS.map(unit => unit.position), [47, 48]);
const { applyPromotionCodesV2 } = promotions.createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: 100 });
let reads = 0;
const input = { clientId: null, mode: "one_time", promoCodes: ["save"], referenceProductMinor: 10000,
  subtotalGrossMinor: 10000, shippingGrossMinor: 0, discounts: [], codeRejections: [], atTime: "2026-10-01T00:00:00.000Z" };
const result = await applyPromotionCodesV2({ ...input, port: { async resolve(facts) {
  reads++; assert.equal(facts.purchaseScope, "one_time");
  return { candidates: [{ promotionId: "promotion", codeId: "code", source: "code", name: "Example", code: "SAVE",
    lane: "product", kind: "target_percentage", valueBps: 8000, scopes: ["one_time"], codeRevision: 1,
    definitionFingerprint: "a".repeat(64), minimumReferenceMinor: 0, validTo: null }], codeRejections: [], codeRejectionDetails: [] };
} } });
assert.equal(reads, 1);
assert.equal(result.discounts[0].amountOffMinor, 8000);
const money = amountMinor => ({ amountMinor, currency: "XXX" });
const quote = { currency: "XXX", taxIncluded: true, lines: [], discounts: result.discounts,
  totalGross: money(2000), netTotal: money(2000), taxTotal: money(0), subtotalGross: money(10000), discountTotalGross: money(8000) };
const request = { promoCodes: ["save"] }, keyring = { current: "synthetic-acceptance-key-000000000000000000" }, now = new Date(input.atTime);
const acceptance = promotions.createPromotionQuoteAcceptance({ projectRequest: value => value });
const token = acceptance.issuePromotionQuoteAcceptance({ request, quote, keyring, now });
assert(token);
assert(acceptance.verifyPromotionQuoteAcceptance({ token, request, quote, keyring, now, expectedTotal: quote.totalGross }));
assert(!acceptance.verifyPromotionQuoteAcceptance({ token, request, quote: { ...quote, totalGross: money(2001) }, keyring, now, expectedTotal: quote.totalGross }));
await assert.rejects(applyPromotionCodesV2({ ...input, port: { resolve: async () => { throw new Error("read unavailable"); } } }), /read unavailable/);
assert.throws(() => promotions.resolvePromotionBenefitDefinition({ discount_type: "unknown", discount_value: 0 }), /promotion_v1_benefit_invalid/);
`);
    const compiler = join(checkout, "node_modules/typescript/bin/tsc");
    proveNativeDestinationConsumer(consumer, compiler);
    compileConsumer(consumer, entries, compiler);
    compileReferenceDelegationTypes(consumer, compiler);
    for (const proof of RISK_WORKFLOW_PROOFS) proveRiskWorkflowConsumer(consumer, compiler, proof);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import { localRateTable, makeTaxQuoteRequest, reconcileTaxCoverage, verifyTaxQuoteResult } from "@openlup/platform/tax";
import { taxCoverageV1Schema } from "@openlup/platform/tax/contracts";
const scope = { adapter: "example", adapterVersion: "1", accountRef: "account", mode: "test" };
const taxDate = "2030-01-01T00:00:00.000Z", effective = { from: taxDate };
const cell = { target: { kind: "line", key: "item" }, jurisdiction: "district-a", taxKind: "sale", level: "district", sourcing: "destination" };
const declaration = { jurisdiction: cell.jurisdiction, taxKind: cell.taxKind, status: "registered", effective, actorRef: "operator", recordedAt: taxDate };
const coverage = taxCoverageV1Schema.parse({ schemaVersion: 1, accountRef: scope.accountRef, revision: "coverage", declarations: [declaration] });
const input = { scope, taxDate, coverage, required: [cell], observations: [{ cell, assessedMinor: 0,
  registration: { state: "active", evidenceRef: "registration", effective },
  treatment: { kind: "taxable", reason: "standard", ruleRef: "rule" } }] };
assert.equal(reconcileTaxCoverage(input).posting, "required");
assert.equal(reconcileTaxCoverage({ ...input, coverage: { ...coverage, declarations: [] } }).code, "tax_coverage_undeclared");
const adapter = localRateTable({ scope, market: "market-a", currency: "XXX", rounding: "half_up_largest_remainder",
  now: () => taxDate, calculationLifetimeMs: 10000, validityWindowMs: 2000,
  rules: [{ jurisdiction: cell.jurisdiction, taxKind: cell.taxKind, taxClass: "class-a", effective,
    ruleRef: "rule", legalBasisRef: "rulebook", kind: "exempt", reason: "exemption" }],
  registrations: [{ jurisdiction: cell.jurisdiction, taxKind: cell.taxKind, effective, state: "active", evidenceRef: "registration" }],
});
const request = makeTaxQuoteRequest("quote", { scope, coverage, taxDate, required: [cell], market: "market-a", currency: "XXX",
  purpose: "final", shipFromRef: "source", policyRevision: "policy", classMapRevision: "classes",
  destination: { snapshotRef: "destination", digest: "a".repeat(64), policyRevision: "address",
    address: { line1: "1 Example Lane", city: "Example", postalCode: "0000", countryCode: "XX" } },
  lines: [{ lineKey: "item", sku: "item", mode: "one_time", taxClass: "class-a", assignmentRef: "assignment" }], delivery: [],
  money: { amountBasis: "exclusive", sources: [{ lineKey: "item", sourceOrdinal: 1, quantity: 1, unitBasisMinor: 100 }],
    adjustments: [], delivery: [], fees: [] },
});
const result = await adapter.quote(request);
assert.equal(result.kind, "final");
assert.equal(result.money.payableMinor, 100);
assert.equal(result.evidence.coverage.vector[0].decision, "in_scope_exempt");
assert.equal(verifyTaxQuoteResult(request, result), undefined);
`);
    consumerNode(consumer, MARKET_PACK_CONSUMER_PROOF);
    consumerNode(consumer, MARKET_DESCRIPTOR_CONSUMER_PROOF);
    consumerNode(consumer, REFERENCE_DELEGATION_CONSUMER_PROOF);
    consumerNode(consumer, readFileSync(join(root, "docs/platform/communications-conformance.mjs"), "utf8"));
    assertConsumerIsolation(consumer, checkout); // Compilation must not have supplied a peer.
    proveMarketingConsumer(consumer);
    proveMarketingServerConsumer(consumer);
    proveRiskConsumer(consumer);
    compileMarketingAnalyticsConsumer(consumer, compiler);
    proveCommerceConsumer(consumer);
    proveCommerceServerConsumer(consumer);
    proveOperationsConsumer(consumer);
    provePortabilityConsumer(consumer);
    proveLifecycleConsumer(consumer);
    proveDistributionCliConsumer(consumer);
    proveCatalogCompositionConsumer(consumer);
    proveCatalogConformanceConsumer(consumer);
    proveAdapterRefusals(consumer);
    proveOidcRefusals(consumer);
    proveCommunicationsConsumer(consumer);
    proveResendConsumer(consumer);
    provePaymentAdapterConsumer(consumer);
    consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
const sdkName = ["str", "ipe"].join("");
assert.throws(() => createRequire(import.meta.url).resolve(sdkName), { code: "MODULE_NOT_FOUND" });
const forbidden = () => { throw Error("ambient I/O forbidden"); };
globalThis.fetch = forbidden; http.request = forbidden; https.request = forbidden; net.connect = forbidden;
syncBuiltinESMExports();
const adapter = await import("@openlup/platform/tax/stripe");
assert.deepEqual(Object.keys(adapter), ["createStripeTaxAdapter", "makeStripeTaxRequestDigest"]);
const scope = { adapter: "stripeTax", adapterVersion: "1", accountRef: "account", mode: "test" };
const port = adapter.createStripeTaxAdapter({ installationRef: "installation",
  marketPack: { scope, market: "market-a", currency: "XXX", policyRevision: "policy", classMapRevision: "classes",
    taxCodes: {}, origins: {}, subdivisions: {}, delivery: [], jurisdictions: [], registrations: [], fees: [] },
  client: { scope, calculations: { create: forbidden, retrieve: forbidden, listLineItems: forbidden },
    registrations: { list: forbidden }, transactions: { createFromCalculation: forbidden, createReversal: forbidden,
      retrieve: forbidden, listLineItems: forbidden } },
  effects: { accepted: forbidden, commit: forbidden, reverse: forbidden, findTransactionIdByReference: forbidden },
  now: forbidden });
assert.equal(port.capabilities().validity, "probe_by_recalculation");
const at = "2030-01-01T00:00:00.000Z";
const request = { calculationRef: { scope, ref: "sample", evidenceDigest: "a".repeat(64) },
  transactionRef: "sale", postedAt: at, capturedAt: at, captureEvidenceRef: "capture", intent: "apply" };
const capture = { ref: "capture", currency: "XXX", payableMinor: 1, capturedAt: at };
assert.match(adapter.makeStripeTaxRequestDigest({ operation: "commit", request, capture }), /^[a-f0-9]{64}$/);
assert.equal(typeof (await import("@openlup/platform/tax")).compareTaxRecalculationProbe, "function");
`);

    proveWarehouseAdapterConsumer(consumer);
    proveMarketingSyncConsumer(consumer);
    proveInvoicingConsumer(consumer);
    proveSubscriptionsConsumer(consumer);
    proveAccountSupportConsumer(consumer);
    proveAccountSupportReadsConsumer(consumer);
    for (const proof of ACCOUNT_SUPPORT_COMPOSITION_PROOFS) proveAccountSupportCompositionConsumer(consumer, compiler, proof);
    proveSelfServiceConsumer(consumer);
    proveSavedAddressFormatsConsumer(consumer);
    provePaymentsConsumer(consumer);
    proveFulfillmentConsumer(consumer);
    proveG10FulfillmentConsumer(consumer);
    installPartnerAcquisitionHostBinding(consumer, checkout);
    provePartnerAcquisitionBindingConsumer(consumer);
    installA1HostBinding(consumer, checkout);
    proveA1ReferenceBindingConsumer(consumer, "imports");
    proveA1ReferenceBindingConsumer(consumer, "selection");
    compileConsumer(consumer, ["communications/resend"], compiler);
    compileConsumer(consumer, ["communications/klaviyo"], compiler);
    install(OPTIONAL_PEERS.map(locked), true);
    assertInstalledPackages(consumer, OPTIONAL_PEERS);
    assertConsumerIsolation(consumer, checkout, false);
    compileConsumer(consumer, [...entries, ...ADAPTER_ENTRIES], compiler);
    compileOperationsConsumer(consumer, compiler);
    proveInstalledAdapters(consumer);
    const outboxPack = packs.get("@openlup/outbox");
    if (!outboxPack) throw new Error("Verified manifest has no @openlup/outbox tarball");
    const outboxBytes = readFileSync(outboxPack.path);
    if (createHash("sha256").update(outboxBytes).digest("hex") !== outboxPack.sha256 || `sha512-${createHash("sha512").update(outboxBytes).digest("base64")}` !== outboxPack.integrity) throw new Error("Verified artifact changed before use: @openlup/outbox");
    const outboxTarball = join(artifacts, "outbox.tgz");
    writeFileSync(outboxTarball, outboxBytes);
    install([outboxTarball]);
    assertInstalledPackages(consumer, ["@openlup/outbox"]);
    proveHeavyManagedConsumer(consumer);
    proveDockerPostgres(consumer, environment);
    const starterOutcome = await starterDone;
    if (shuttingDownBySignal) return;
    if (starterOutcome.ok) {
      if (starterOutcome.stdout) process.stdout.write(starterOutcome.stdout);
      if (starterOutcome.stderr) process.stderr.write(starterOutcome.stderr);
    } else {
      const failure = starterOutcome.error as Error & { stdout?: string; stderr?: string };
      if (failure.stdout) process.stdout.write(failure.stdout);
      if (failure.stderr) process.stderr.write(failure.stderr);
      throw failure;
    }
    console.log("Platform cold consumer PASS; verified tarballs, isolated optional peers, no live provider");
    } finally {
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGINT", onSigint);
      if (!shuttingDownBySignal) {
        await stopStarter("SIGTERM");
        removeTempRoots();
      }
    }
  })();
}


export const ACCOUNT_SUPPORT_READ_SCENARIOS = [
  "account aggregate", "foreign detail", "owned detail", "unread profile", "partial profile",
  "unbound invoice history", "signed invoice history", "authorized PDF", "denied PDF", "failed invoice history"
] as const;
export interface AccountSupportReadScenarioResult {
  name: string;
  pass: boolean;
  comparisons: { observed: unknown; expected: unknown }[];
  error?: string;
}

/** One installed process reports every independent R2 scenario, even after a failed assertion. */
export function proveAccountSupportReadsConsumer(
  consumer: string,
  options: { throwOnFailure?: boolean } = {}
): AccountSupportReadScenarioResult[] {
  const output = consumerNode(consumer, `
import assert from "node:assert/strict";
import { readAccountSnapshot, readCustomerOrderDetail, projectCustomer360Snapshot, createInvoiceAccess } from "@openlup/platform/account-support";
const results=[];
let comparisons;
const equal=(observed,expected)=>{comparisons.push({observed,expected});assert.deepEqual(observed,expected);};
async function scenario(name,run){
 comparisons=[];
 try {await run();results.push({name,pass:true,comparisons});}
 catch(error){comparisons.push({observed:{error:String(error)},expected:"scenario completes"});results.push({name,pass:false,comparisons,error:String(error.stack??error)});}
}
const empty = async () => new Map();
const sources = { readExtension: async()=>({host:"captured"}), readSubscriptionRows: async(_id,limit)=>{equal(limit,50);return [];},
 readAddresses:async()=>[],readOrdererProfiles:async()=>[],readPaymentPreferences:async()=>[],readDeliveryPreferences:async()=>[],
 readOrders:async(id,limit)=>{equal(id,"owned");equal(limit,20);return {orders:[]};},readEvents:async()=>[],
 readSubscriptionLines:empty,readSubscriptionBlockers:empty,readPauseWindows:empty,readPaymentEvidence:empty,readDeliveryAlignments:empty,readNextCharges:empty,readActionStates:empty};
const policy={paymentMethodStatus:()=>"usable",canUsePaymentMethodForRenewal:()=>true,packageSummary:()=>null,withNextCharge:(recurringPrice,nextCharge)=>({recurringPrice,nextCharge})};
await scenario("account aggregate",async()=>{
 const account=await readAccountSnapshot(sources,policy,{id:"owned",email:"a@example.invalid"});equal(account.contractVersion,"customer.account.v3");equal(account.extension.host,"captured");
});
let companionReads=0;
const store={readCustomerOrder:async(owner)=>owner==="owned"?{id:"o",currency:"EUR",status:"paid",subtotal_cents:200,discount_cents:20,shipping_cents:50,shipping_discount_cents:50,tax_cents:0,total_cents:180}:null,
 readOrderLines:async()=>{companionReads++;return [{id:"l",quantity:2,unit_price_cents:100,total_cents:200,discount_allocated_cents:20,effective_total_cents:180,effective_net_cents:180,vat_rate_bps:0}];},
 readPaymentStatuses:empty,readFulfillments:async()=>[],readTracking:empty,readFulfillmentOperations:empty,readStatusEvidence:empty,readReleasedProviderExceptionHolds:empty,readReleasedProviderExceptionEvidence:empty,readActiveHoldOrderIds:async()=>new Set(),readInvoiceSummaries:empty};
const projection={automaticHoldSource:"host.hold",automaticReleaseSource:"host.release",orderReference:id=>id,fulfillmentEvidence:()=>({trackingReferences:[],trackingNumbers:[],trackingNumber:null,trackingUrl:null,carrierKind:null,service:null,trackingTimeline:[]}),presentation:{display:()=>({title:"Captured",variantName:null})}};
await scenario("foreign detail",async()=>{
 companionReads=0;equal(await readCustomerOrderDetail(store,"foreign","o",projection),null);equal(companionReads,0);
});
await scenario("owned detail",async()=>{
 const detail=await readCustomerOrderDetail(store,"owned","o",projection);equal(detail.order.shipping,{amountMinor:0,currency:"EUR"});equal(detail.order.total,{amountMinor:180,currency:"EUR"});equal(detail.order.lines[0].title,"Captured");
});
const input={subject:{subjectId:"s",displayName:null,email:null,lifecycleStage:"customer",createdAt:null,lastActivityAt:null},legacy:null,cases:[],notices:[],tokens:[],recoveryAudit:[],orderTruth:[],now:0};
const supportPolicy={lifecycle:()=>[],timelineAudit:()=>[]};
await scenario("unread profile",()=>{
 const core=projectCustomer360Snapshot(input,supportPolicy);equal("extension" in core,false);equal("contactHealth" in core,false);
});
await scenario("partial profile",()=>{
 equal(projectCustomer360Snapshot({...input,profile:{extension:{host:"selected"},partial:true}},supportPolicy).extension,{host:"selected"});
});
await scenario("unbound invoice history",async()=>{
 equal((await createInvoiceAccess().history({accountRef:"owned",orderId:"o"})).kind,"unsupported");
});
const identity={providerRef:"host",documentRef:"child",providerDocumentRef:"remote-child",orderRef:"order-o",invoiceRef:"parent",parentProviderDocumentRef:"remote-parent"};
const content=new TextEncoder().encode("%PDF-1.7\\n1 0 obj\\n<<>>\\nendobj\\n%%EOF\\n");
function invoice(){
 let artifacts=0;
 const history={read:async()=>({kind:"found",accountRef:"owned",orderId:"o",documents:[{documentRef:"child",invoiceRef:"parent",parentDocumentRef:"parent",role:"correction",status:"issued",issuedAt:null,clearance:null,documentKind:null,artifact:"correction",providerDocumentNumber:null,totalGrossMinor:-50,currency:"EUR",emailState:"not_requested",isCurrent:true,createdAt:"2030-01-01",downloadAvailable:true}]}),resolveDownload:async()=>({kind:"authorized",identity,artifactRef:"child-artifact",fileName:"child.pdf",parentDocumentRef:"parent"})};
 const access=createInvoiceAccess({accountHistory:history,artifacts:{download:async()=>{artifacts++;return {kind:"downloaded",content,contentType:"application/pdf"};}}});
 return {history,access,artifacts:()=>artifacts};
}
await scenario("signed invoice history",async()=>{
 const {access}=invoice();const documents=await access.history({accountRef:"owned",orderId:"o"});equal(documents.documents[0].totalGrossMinor,-50);
});
await scenario("authorized PDF",async()=>{
 const {access}=invoice();const pdf=await access.download({accountRef:"owned",orderId:"o",documentRef:"child"});equal(pdf.kind,"downloaded");equal(pdf.parentDocumentRef,"parent");equal(pdf.content,content);
});
await scenario("denied PDF",async()=>{
 const {access,history,artifacts}=invoice();await access.download({accountRef:"owned",orderId:"o",documentRef:"child"});history.resolveDownload=async()=>({kind:"denied"});equal((await access.download({accountRef:"owned",orderId:"o",documentRef:"child"})).kind,"denied");equal(artifacts(),1);
});
await scenario("failed invoice history",async()=>{
 const {access,history}=invoice();history.read=async()=>{throw Error("partial");};equal((await access.history({accountRef:"owned",orderId:"o"})).kind,"unknown");
});
console.log("R2_SCENARIOS="+JSON.stringify(results));
`);
  const record = output.split("\n").find(line => line.startsWith("R2_SCENARIOS="));
  if (!record) throw new Error("R2 installed consumer did not report scenarios");
  const results = JSON.parse(record.slice("R2_SCENARIOS=".length)) as AccountSupportReadScenarioResult[];
  assert.deepEqual(results.map(result => result.name), ACCOUNT_SUPPORT_READ_SCENARIOS);
  if (options.throwOnFailure !== false) assert.deepEqual(results.filter(result => !result.pass), []);
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await runPlatformColdConsumer();

/** M15 preliminary packed paid-order trial: useful assessment, refusal and no pg runtime peer. */
export function proveRiskConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import * as contracts from "@openlup/platform/risk/contracts";
import { adminRiskCasesListRequestSchema } from "@openlup/platform/risk";
import { createOrderPaidRiskAssessmentPort, createPostgresRiskControlPorts, riskSubjectHash } from "@openlup/platform/risk/server";
assert.deepEqual(Object.keys(contracts),[]);
assert.deepEqual(adminRiskCasesListRequestSchema.parse({}),{page:1,pageSize:25});
const writes=[];
const order={id:"order-a",clientId:null,subtotalCents:900,discountCents:0,shippingCents:0,shippingDiscountCents:0,taxCents:0,totalCents:900,currency:"XTS",mode:"one_time",metadata:{}};
const deps={mode:"shadow",evidencePort:{readOrder:async()=>order,readSucceededPaymentIntent:async()=>({id:"payment-a",amountCents:900,currency:"XTS"})},blocklistPort:{checkExactBlocklist:async()=>({blocked:false,reasonCodes:[]})},assessmentPort:{assessPaidOrder:async request=>{writes.push(request);return {assessmentId:"assessment-a",caseId:null,holdId:null,decision:"allow",holdOpened:false,replayed:false};}}};
const input={orderUuid:"order-a",outboxEventId:"event-a",signal:new AbortController().signal};
assert.deepEqual(await createOrderPaidRiskAssessmentPort(deps).assessPaidOrder(input),{kind:"allow",detail:{assessmentId:"assessment-a"}});
assert.equal(writes[0].idempotencyKey,"risk:event-a:order-a");
assert.equal(writes[0].subjectRefs[0].subjectHash,riskSubjectHash("order","order-a"));
assert.deepEqual(await createOrderPaidRiskAssessmentPort({...deps,evidencePort:{...deps.evidencePort,readSucceededPaymentIntent:async()=>null}}).assessPaidOrder(input),{kind:"retryable",reason:"risk_payment_intent_not_ready"});
assert.equal(writes.length,1);
assert.equal(typeof createPostgresRiskControlPorts,"function");
await assert.rejects(import("@openlup/platform/dist/risk/server/orderPaidRiskPort.js"),error=>error.code==="ERR_PACKAGE_PATH_NOT_EXPORTED");
`);
}


/** Consume R2 from the existing disposable installed-artifact harness. */
export function proveRiskWorkflowConsumer(consumer: string, compiler: string, proof: typeof RISK_WORKFLOW_PROOFS[number]): void {
  if (proof === "admin") {
    consumerNode(consumer, `
import assert from "node:assert/strict";
import { createBffResponder } from "@openlup/platform/bff";
import { createRiskBindings, createSupabaseRiskAdminPort } from "@openlup/platform/risk/server";
const caseId="11111111-1111-4111-8111-111111111111", actor="22222222-2222-4222-8222-222222222222", at="2026-01-01T00:00:00.000Z";
const row={id:caseId,assessment_id:"33333333-3333-4333-8333-333333333333",status:"approved",severity:"high",decision:"manual_review",risk_score:60,reason_codes:[],order_id:null,client_id:null,payment_intent_id:null,hold_id:null,opened_at:at,updated_at:at};
const calls=[];
const client={from(table){const b={select(){return b;},eq(){return b;},order(){return b;},range:async()=>({data:[],error:null}),maybeSingle:async()=>({data:table==="risk_manual_review_cases"?row:{subject_refs:[],evidence:{sanitized:true},matched_rules:[]},error:null})};return b;},rpc:async(name,args)=>{calls.push([name,args]);return {data:{replayed:true},error:null};}};
const bound=createRiskBindings({respond:createBffResponder(),authorizeAdmin:async()=>({ok:true,userId:actor}),mutationsEnabled:()=>true,adminPort:createSupabaseRiskAdminPort(client),assessmentPort:{assessPaidOrder:async()=>({kind:"allow"})}});
let status=200,body;
const res={setHeader(){},status(value){status=value;return res;},json(value){body=value;return res;}};
await bound.decision({method:"POST",query:{},body:{caseId,decision:"note",idempotencyKey:"synthetic-decision",note:" Synthetic note "}},res);
assert.equal(status,200);assert.equal(body.ok,true);assert.equal(body.data.replayed,false);
assert.equal(body.data.case.status,"approved");assert.deepEqual(body.data.case.actionEligibility.approve,{allowed:false,reason:"case_closed"});
assert.deepEqual(body.data.case.actionEligibility.note,{allowed:true,reason:null});
assert.deepEqual(calls,[["risk_resolve_manual_review_case",{p_idempotency_key:"synthetic-decision",p_case_id:caseId,p_decision:"note",p_actor_user_id:actor,p_note:"Synthetic note",p_metadata:{}}]]);
`);
    return;
  }
  if (proof === "isolation") {
    for (const name of ["risk", "risk/contracts"]) {
      const result = buildSync({ entryPoints: [join(consumer, `node_modules/@openlup/platform/dist/${name}/index.js`)],
        platform: "browser", bundle: true, format: "esm", write: false, metafile: true, treeShaking: false });
      assert(!Object.keys(result.metafile!.inputs).some(path => path.includes("/server/") || path.includes("node:crypto")));
      if (name.endsWith("contracts")) assert.equal(result.outputFiles![0].text.trim(), "");
    }
    assert.throws(() => buildSync({ entryPoints: [join(consumer, "node_modules/@openlup/platform/dist/risk/server/index.js")],
      platform: "browser", bundle: true, write: false, logLevel: "silent" }), /node:crypto/);
    consumerNode(consumer, `
import assert from "node:assert/strict";
for (const path of ["bindings", "riskAdminCasesHandler"]) {
  await assert.rejects(import("@openlup/platform/dist/risk/server/"+path+".js"), error=>error.code==="ERR_PACKAGE_PATH_NOT_EXPORTED");
}
await assert.rejects(import("pg"),error=>error.code==="ERR_MODULE_NOT_FOUND");
`);
    return;
  }
  const file = join(consumer, "risk-workflow-consumer.ts");
  writeFileSync(file, `
import { createRiskBindings, type RiskAdminAuthorization } from "@openlup/platform/risk/server";
import { createOutboxDispatchRegistry } from "@openlup/platform/commerce/server";
import { createRiskContribution } from "@openlup/platform/composition";
import type { RiskAdminWritePort } from "@openlup/platform/risk/contracts";
import type { HttpRequest, HttpResponse } from "@openlup/platform/http";
declare const deps: Parameters<typeof createRiskBindings>[0];
declare const req: HttpRequest, res: HttpResponse;
const bound = createRiskBindings(deps);
const handled: Promise<void> = bound.decision(req, res);
const slot: Pick<Parameters<typeof createOutboxDispatchRegistry>[0], "riskPort" | "riskEnabled"> = bound.outboxRisk;
const trusted: RiskAdminAuthorization = { ok: true, userId: "synthetic-actor" };
// @ts-expect-error successful authorization must provide the trusted actor
const untrusted: RiskAdminAuthorization = { ok: true };
// @ts-expect-error write ports require actor injection
const missingActor: Parameters<RiskAdminWritePort["decideCase"]>[0] = { caseId: "synthetic-case", decision: "note", idempotencyKey: "synthetic-decision" };
// @ts-expect-error a handler requires its injected BFF responder
createRiskBindings({ authorizeAdmin: deps.authorizeAdmin, adminPort: deps.adminPort, assessmentPort: deps.assessmentPort, mutationsEnabled: deps.mutationsEnabled });
const contribution = createRiskContribution({ version: "0.0.0", requiredSchema: { version: "synthetic", migration: "synthetic", objects: [] }, assessPaidOrder: bound.outboxRisk.riskPort.assessPaidOrder, routes: [{ id: "synthetic-route", handle: bound.list }] });
void [handled, slot, trusted, untrusted, missingActor, contribution];
`);
  const configuration = join(consumer, "risk-workflow-tsconfig.json");
  writeFileSync(configuration, JSON.stringify({ compilerOptions: {
    target: "ES2022", module: proof === "NodeNext" ? "NodeNext" : "ESNext", moduleResolution: proof,
    strict: true, skipLibCheck: true, noEmit: true, types: ["node"], typeRoots: [join(consumer, "node_modules/@types")],
  }, files: [file] }));
  process.stdout.write(command(process.execPath, [compiler, "-p", configuration], consumer));
}

/** G10: offline captured dispatch and explicit native preparation from installed bytes. */
export function proveG10FulfillmentConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createFulfillmentContribution } from "@openlup/platform/composition";
import { createCapturedFulfillmentAdapter, runFulfillmentAdapterConformance, createNativeUnsupportedFulfillmentPorts, FULFILLMENT_NATIVE_UNSUPPORTED } from "@openlup/platform/fulfillment";
import { createNativeFulfillmentBinding } from "@openlup/platform/fulfillment/native";
assert(import.meta.resolve("@openlup/platform/fulfillment/native").startsWith(new URL("./node_modules/",import.meta.url).href));
const request = { requestKey:"legacy-request-a",fulfillmentRef:"fulfillment-a",orderRef:"order-a",orderNumber:null,parcelRef:null,
  contactRevision:{schemaVersion:1,source:"contact",revision:1},
  recipient:{name:null,email:null,phone:null,line1:"Synthetic 1",line2:null,city:"Example",postalCode:"00000",country:"XX",deliveryInstructions:null,courierInstructions:null},
  lines:[{skuRef:"sku-a",title:null,quantity:1,productRef:null,packRef:null}],
  selection:{providerRef:"warehouse-a",carrierRef:"carrier-a",serviceRef:"service-a",deliveryKind:"courier",pickupPoint:null}};
const captures=[{request,outcome:{kind:"accepted",externalRef:"captured-external"}}];
const off=createCapturedFulfillmentAdapter({providerRef:"warehouse-a",captures});
assert.equal((await off.dispatch.prepare(request)).refusal.reason,"disabled");
const adapter=createCapturedFulfillmentAdapter({providerRef:"warehouse-a",selected:true,captures});
const fingerprint="16d2b4609da4b2dc83f3bd7668aecad400a7dd0436ac3bf7099f81ba804e3bad";
const evidence={commandFingerprint:fingerprint,contactRevision:request.contactRevision,providerRef:"warehouse-a",carrierRef:"carrier-a",serviceRef:"service-a"};
const acceptance={kind:"accepted",externalRef:"captured-external",evidence,providerAttemptKey:"captured-attempt:"+fingerprint,labelKey:"captured-receipt:"+fingerprint};
const proof=await runFulfillmentAdapterConformance([{subjectId:"captured-installed",adapter,readIoCount:adapter.readSubmissionCount,sensitiveValues:["Synthetic 1"],fixtures:{dispatch:[
  {input:request,expectedPrepare:{kind:"prepared",evidence},expectedDispatch:acceptance,replay:true},
  {input:{...request,lines:[]},expectedPrepare:{kind:"refused",refusal:{reason:"not_dispatchable",phase:"prepare",retryable:false}}}
]}}]);
assert.equal(proof.subjects.length,1);assert.equal(adapter.readSubmissionCount(),1);
const calls=[];
const db={query:async(sql,values)=>{calls.push([sql,values]);return {rows:sql.includes("SELECT id, order_id")?[{id:request.fulfillmentRef,order_id:request.orderRef}]:[]};}};
const options={transactions:{run:async work=>work(db),close:async()=>{}},preparation:{readAuthoritative:async()=>({candidate:request,withheld:false})},
  services:{selection:request.selection,capability:adapter.capabilities,provider:adapter.dispatch,readiness:async()=>({ready:true}),listCandidates:async()=>[],
    keys:{request:value=>value.requestKey,mappedAttempt:key=>key,acceptance:ref=>({providerAttemptKey:"attempt:"+ref,labelKey:"receipt:"+ref})},config:{mode:"stage",batchLimit:1}},
  version:"fixture",requiredSchema:{version:"fixture",migration:"fixture",objects:[]}};
const disabled=createNativeFulfillmentBinding(options);
assert.equal((await disabled.prepare(request.fulfillmentRef)).refusal.reason,"disabled");assert.equal(calls.length,0);
const binding=createNativeFulfillmentBinding({...options,enabled:true});
assert.deepEqual(await binding.prepare(request.fulfillmentRef),{disposition:"ready",contactRevision:1});
const markerRead=/^SELECT public\\.fulfillment_marked_dispatch_decision\\(id,order_id,NULL,NULL,'prepare'\\) AS marked\\b/;
const preparationLock=trace=>{const at=trace.findIndex(([sql])=>sql.includes("pg_advisory_xact_lock"));
  return (at===0||(at===1&&markerRead.test(trace[0][0])))&&trace[at+1]?.[0].includes("FOR UPDATE")&&trace[at+2]?.[0].includes("INSERT INTO public.fulfillment_dispatch_contexts")?at:-1;};
const lockAt=preparationLock(calls);assert(lockAt>=0);
assert.deepEqual(JSON.parse(calls[lockAt+2][1][1]),request.contactRevision);
const lockCall=["SELECT pg_advisory_xact_lock(1)"],rowLock=["SELECT id FROM public.fulfillment_shipments FOR UPDATE"],contextWrite=["INSERT INTO public.fulfillment_dispatch_contexts"];
const marker=["SELECT public.fulfillment_marked_dispatch_decision(id,order_id,NULL,NULL,'prepare') AS marked"],other=["SELECT 1"];
assert.equal(preparationLock([marker,lockCall,rowLock,contextWrite]),1);
for(const trace of [[other,lockCall,rowLock,contextWrite],[marker,marker,lockCall,rowLock,contextWrite],[marker,other,lockCall,rowLock,contextWrite],
  [marker,lockCall,other,rowLock,contextWrite],[marker,rowLock,contextWrite],[["SELECT to_regproc('public.fulfillment_marked_dispatch_decision')"],lockCall,rowLock,contextWrite]])
  assert.equal(preparationLock(trace),-1);
assert(!("contributions" in binding));
const contribution=createFulfillmentContribution({version:binding.version,requiredSchema:binding.requiredSchema,fulfillment:{dispatch:binding.dispatch},handlers:[],schedules:[],routes:[]});
assert.deepEqual(contribution.contributions[0].schedules,[]);
assert.equal(contribution.ports["@openlup/platform/fulfillment:dispatch"],binding.services.runDispatch);
const unsupported=createNativeUnsupportedFulfillmentPorts();
assert.equal(await unsupported.listCommerceFulfillmentOrders({page:1,pageSize:25}),FULFILLMENT_NATIVE_UNSUPPORTED);
assert.equal(await unsupported.getCommerceFulfillmentOrderDetail({orderId:"order-a"}),FULFILLMENT_NATIVE_UNSUPPORTED);
`);
}

/** Heavy managed consumer canary: standalone non-starter subpath surface across platform & outbox. */
export function proveHeavyManagedConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { OMS_OPERATIONAL_LADDER, resolveOmsOperationalState } from "@openlup/platform/commerce";
import { readInvoicePaymentEvidence } from "@openlup/platform/invoicing";
import { createPostgresMigrationRunner } from "@openlup/platform/migrations";
import { createNodeHost } from "@openlup/platform/composition";
import { verifyPaymentAttemptNow } from "@openlup/platform/payments";
import { runOutboxDispatchWorker, composeIndependentHandlers, uniqueRegistry } from "@openlup/outbox";

const installedRoot = new URL("./node_modules/", import.meta.url).href;
for (const specifier of [
  "@openlup/platform/commerce",
  "@openlup/platform/invoicing",
  "@openlup/platform/migrations",
  "@openlup/platform/composition",
  "@openlup/platform/payments",
  "@openlup/outbox",
]) {
  assert(import.meta.resolve(specifier).startsWith(installedRoot), "Heavy managed import escaped consumer: " + specifier);
}

// 1. @openlup/platform/commerce: OMS_OPERATIONAL_LADDER structure & resolveOmsOperationalState.
assert(Array.isArray(OMS_OPERATIONAL_LADDER) && OMS_OPERATIONAL_LADDER.length > 0, "OMS_OPERATIONAL_LADDER must be non-empty");
for (const rung of OMS_OPERATIONAL_LADDER) {
  assert.equal(typeof rung.id, "string");
  assert.equal(typeof rung.sqlPredicate, "string");
  assert.equal(typeof rung.attentionReason, "string");
  assert.equal(typeof rung.nextAction, "string");
  assert.equal(typeof rung.matches, "function");
}
const rungIds = OMS_OPERATIONAL_LADDER.map(r => r.id);
assert(rungIds.indexOf("terminal_order") < rungIds.indexOf("active_hold"), "terminal_order must precede active_hold");
assert(rungIds.indexOf("active_hold") < rungIds.indexOf("payment_not_succeeded"), "active_hold must precede payment_not_succeeded");
const missingAddressRung = OMS_OPERATIONAL_LADDER.find(r => r.id === "missing_shipping_address");
assert.equal(missingAddressRung?.sqlPredicate, "shipping_address_id IS NULL");
const baseOrder = {
  orderStatus: "paid",
  activeHoldCount: 0,
  paymentStatus: "succeeded",
  hasShippingAddress: true,
  inventoryStatus: "reserved",
  fulfillmentStatus: "delivered",
  fulfillmentAllowed: true,
  accountingStatus: "issued",
};
assert.deepEqual(resolveOmsOperationalState(baseOrder), { attentionReason: "none", nextAction: "none" });
assert.deepEqual(
  resolveOmsOperationalState({ ...baseOrder, orderStatus: "cancelled", activeHoldCount: 2, paymentStatus: "failed", hasShippingAddress: false }),
  { attentionReason: "none", nextAction: "none" },
);
assert.deepEqual(
  resolveOmsOperationalState({ ...baseOrder, hasShippingAddress: false }),
  { attentionReason: "missing_shipping_address", nextAction: "review_address" },
);

// 2. @openlup/platform/invoicing: readInvoicePaymentEvidence identity-mismatch contract.
const invoicePayment = { provider: "managed-psp", providerPaymentId: "pay-ref-1" };
const mismatch = await readInvoicePaymentEvidence(invoicePayment, {
  readPayment: async () => { throw { code: "provider_payment_identity_mismatch" }; },
});
assert.equal(mismatch.providerStatus, "unknown");
assert.equal(mismatch.providerAmountCents, null);
assert.equal(mismatch.providerCurrency, null);
assert.equal(mismatch.providerEvidence.unavailableReason, "provider_payment_identity_mismatch");
const plainError = await readInvoicePaymentEvidence(invoicePayment, {
  readPayment: async () => { throw new Error("provider_payment_identity_mismatch"); },
});
assert.equal(plainError.providerStatus, "unavailable");
assert.equal(plainError.providerEvidence.unavailableReason, "provider_read_failed");
let missingIdCalls = 0;
const missingId = await readInvoicePaymentEvidence(
  { ...invoicePayment, providerPaymentId: null },
  { readPayment: async () => { missingIdCalls++; return { status: "succeeded", providerStatus: "settled", amountMinor: 100, currency: "XTS" }; } },
);
assert.equal(missingIdCalls, 0);
assert.equal(missingId.providerStatus, "unavailable");
assert.equal(missingId.providerEvidence.unavailableReason, "provider_payment_id_missing");

// 3. @openlup/platform/migrations: createPostgresMigrationRunner exported API & input guards.
assert.equal(typeof createPostgresMigrationRunner, "function");
const syntheticSource = {
  readMigrations: () => ({ migrations: [], errors: [] }),
  readManifest: () => null,
  evaluate: () => [],
};
const runner = createPostgresMigrationRunner(
  { connectionString: "" },
  { lockName: "managed-canary", source: syntheticSource, catalogProjectionPayload: async () => "{}" },
);
assert.equal(typeof runner.status, "function");
assert.equal(typeof runner.apply, "function");
await assert.rejects(() => runner.status(), /connectionString|DATABASE_URL|required/i);
assert.throws(
  () => createPostgresMigrationRunner(
    { connectionString: "postgresql://unused.invalid/managed" },
    { lockName: "managed-canary", source: syntheticSource, catalogProjectionPayload: async () => "{}", pool: {}, poolFactory: () => ({}) },
  ),
  /postgres_pool_and_factory_mutually_exclusive/,
);

// 4. @openlup/platform/composition: createNodeHost API & bundle readiness contract.
assert.equal(typeof createNodeHost, "function");
let withHttp = true;
const host = createNodeHost({
  composeBundle: () => ({
    id: "managed-canary",
    descriptor: { readReadiness: () => ({ ok: true }) },
    ports: withHttp ? { http: { kind: "node" } } : {},
  }),
  createHttpRuntime: () => ({ listen: async () => ({ port: 0, close: async () => {} }) }),
  loadSchedulerJobs: () => [],
});
assert.equal(typeof host.assertBundleReady, "function");
assert.equal(typeof host.serveNode, "function");
assert.deepEqual(host.assertBundleReady({}), { bundleId: "managed-canary" });
withHttp = false;
assert.throws(() => host.assertBundleReady({}), /has no http runtime/);

// 5. @openlup/platform/payments: verifyPaymentAttemptNow canonical reconciliation contract.
assert.equal(typeof verifyPaymentAttemptNow, "function");
const baseSnapshot = {
  orderId: "order-1",
  orderClientId: "client-1",
  paymentIntentId: "intent-1",
  paymentAttemptId: "attempt-1",
  paymentId: "payment-1",
  provider: "managed-psp",
  attemptStatus: "processing",
  intentStatus: "processing",
  providerAttemptId: "prov-pay-1",
  intentProviderPaymentId: null,
  providerSessionId: null,
  amountMinor: 999,
  currency: "XTS",
  orderMode: "one_time",
  localUpdatedAt: "2026-11-27T00:00:00.000Z",
  captureReviewRequired: false,
};
let applyCalls = 0, readCalls = 0;
const reviewed = await verifyPaymentAttemptNow({
  snapshot: { ...baseSnapshot, captureReviewRequired: true },
  applyPort: {
    applyTerminalResult: async () => { applyCalls++; throw new Error("unexpected apply"); },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": { readPayment: async () => { readCalls++; throw new Error("unexpected read"); } },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.deepEqual(reviewed, { status: "manual_review", verified: true, applied: false, providerPaymentId: null, attempt: null });
assert.equal(applyCalls, 0);
assert.equal(readCalls, 0);

let lastApplied = null;
const settled = await verifyPaymentAttemptNow({
  snapshot: baseSnapshot,
  applyPort: {
    applyTerminalResult: async input => {
      applyCalls++;
      lastApplied = input;
      return { correctionStatus: "corrected", replayed: false, paymentResult: { kind: "settled" } };
    },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": {
      readPayment: async () => {
        readCalls++;
        return {
          status: "succeeded",
          providerStatus: "paid",
          amountMinor: 999,
          capturedAmountBasis: "provider_capture_v1",
          currency: "XTS",
          occurredAt: "2026-11-27T00:00:00.000Z",
          failureReason: null,
          rawPayload: {},
        };
      },
    },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.equal(settled.status, "succeeded");
assert.equal(settled.verified, true);
assert.equal(settled.applied, true);
assert.equal(settled.providerPaymentId, "prov-pay-1");
assert.equal(applyCalls, 1);
assert.equal(readCalls, 1);
assert.equal(lastApplied?.expectedOrderId, "order-1");

const amountMismatch = await verifyPaymentAttemptNow({
  snapshot: baseSnapshot,
  applyPort: {
    applyTerminalResult: async () => { applyCalls++; throw new Error("mismatch must not apply"); },
    readCaptureReview: async () => false,
  },
  providers: {
    "managed-psp": {
      readPayment: async () => ({
        status: "succeeded",
        providerStatus: "paid",
        amountMinor: 500,
        capturedAmountBasis: "provider_capture_v1",
        currency: "XTS",
        failureReason: null,
        rawPayload: {},
      }),
    },
  },
  now: () => new Date("2026-11-27T00:00:00.000Z"),
});
assert.equal(amountMismatch.status, "manual_review");
assert.equal(amountMismatch.applied, false);
assert.equal(applyCalls, 1);

// 6. @openlup/outbox: composeIndependentHandlers + runOutboxDispatchWorker.
assert.equal(typeof runOutboxDispatchWorker, "function");
assert.equal(typeof composeIndependentHandlers, "function");
const executed = [];
const composed = composeIndependentHandlers([
  { eventType: "order.paid", timeoutMs: 2000, handle: async () => { executed.push("a"); return { kind: "processed", detail: { lane: "a" } }; } },
  { eventType: "order.paid", timeoutMs: 2000, handle: async () => { executed.push("b"); return { kind: "processed", detail: { lane: "b" } }; } },
], {
  maxConcurrency: 2,
  timeoutMs: 5000,
  projectProcessedDetail: outcomes => ({ destinations: outcomes.length }),
});
let claimedOnce = false, markedMetadata = null;
const workerResult = await runOutboxDispatchWorker({
  store: {
    claimBatch: async () => {
      if (claimedOnce) return [];
      claimedOnce = true;
      return [{
        id: "11111111-1111-4111-8111-111111111111",
        created_at: "2026-11-27T00:00:00.000Z",
        available_at: "2026-11-27T00:00:00.000Z",
        processed_at: null,
        aggregate_type: "order",
        aggregate_id: "22222222-2222-4222-8222-222222222222",
        event_type: "order.paid",
        idempotency_key: "managed-canary-key",
        status: "processing",
        attempts: 1,
        payload: { orderId: "order-1" },
        error: null,
        metadata: { claimToken: "claim-token-1" },
      }];
    },
    markProcessed: async input => {
      markedMetadata = input.metadata;
      return { applied: true };
    },
    markFailed: async () => { throw new Error("unexpected markFailed"); },
    releaseUnprocessed: async () => 0,
    hasPendingEventType: async () => false,
  },
  registry: uniqueRegistry([composed]),
  config: {
    batchSize: 10,
    visibilitySeconds: 300,
    maxAttempts: 5,
    backoffBaseSeconds: 30,
    backoffCapSeconds: 300,
    snoozeSeconds: 60,
    maxSnoozes: 3,
    softBudgetMs: 10000,
  },
  knownEventTypes: ["order.paid"],
});
assert.deepEqual(executed.sort(), ["a", "b"]);
assert.equal(workerResult.claimed, 1);
assert.equal(workerResult.processed, 1);
assert.equal(workerResult.batches, 1);
assert.deepEqual(markedMetadata, { destinations: 2 });
console.log("Heavy managed consumer canary PASS");
`);
}
