import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isolatedConsumerEnv } from "./pack-manifest-input.ts";
import {
  ACCOUNT_SUPPORT_COMPOSITION_PROOFS,
  ACCOUNT_SUPPORT_READ_SCENARIOS,
  type AccountSupportReadScenarioResult,
  assertConsumerIsolation,
  compileConsumer,
  compileMarketingAnalyticsConsumer,
  consumerNode,
  installPartnerAcquisitionHostBinding,
  proveAccountSupportCompositionConsumer,
  proveAccountSupportConsumer,
  proveAccountSupportReadsConsumer,
  proveMarketingConsumer,
  proveMarketingServerConsumer,
  provePartnerAcquisitionBindingConsumer,
  proveRiskConsumer,
  proveRiskWorkflowConsumer,
  proveSavedAddressFormatsConsumer,
  proveSelfServiceConsumer,
  RISK_WORKFLOW_PROOFS,
} from "./platform-cold-consumer.ts";
import { createConsumerFixture, createPackedA1Fixture, createTemporaryTracker, packedA1Fixture, root } from "./platformColdConsumerFixture.ts";

const { scratch } = createTemporaryTracker();
const fixture = () => createConsumerFixture(scratch);
const pristinePackedA1Fixture = createPackedA1Fixture();

it("M10 installed facades and composition prove positive selection, readiness refusal and lifecycle identity", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  const typed = join(consumer, "m10-consumer.ts");
  writeFileSync(typed, 'import type { SubscriptionLifecycleFact } from "@openlup/platform/subscriptions";\nexport type PaymentFailure = Extract<SubscriptionLifecycleFact, { kind: "payment_failed" | "payment_expired" }>;\n');
  const configuration = join(consumer, "tsconfig-m10.json");
  writeFileSync(configuration, JSON.stringify({ compilerOptions: { strict: true, noEmit: true, module: "NodeNext", target: "ES2022", types: ["node"], typeRoots: [join(consumer, "node_modules/@types")] }, files: [typed] }));
  const compile = () => execFileSync(process.execPath, [join(root, "node_modules/typescript/lib/tsc.js"), "-p", configuration], { cwd: consumer, encoding: "utf8", stdio: "pipe" });
  compile();
  const entry = join(consumer, "node_modules/@openlup/platform/dist/subscriptions/index.d.ts");
  const original = readFileSync(entry, "utf8");
  const mutant = original.replace('export type { SubscriptionLifecycleFact } from "./contracts/messages.js";', "");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(entry, mutant);
    try { compile(); expect.unreachable("missing public fact export must fail compilation"); }
    catch (error) { expect(String((error as { stdout?: string }).stdout)).toMatch(/TS2724|TS2305/); }
  } finally { writeFileSync(entry, original); }
  compile();
  expect(consumerNode(consumer, `
import assert from "node:assert/strict";
import { createSubscriptionServices, createSubscriptionCommandExamples, createSubscriptionLifecycleMessages, subscriptionLifecycleTemplate, NATIVE_SUBSCRIPTION_CAPABILITIES } from "@openlup/platform/subscriptions";
import { createSubscriptionContribution } from "@openlup/platform/composition";
let effects=0;
const options={capabilities:NATIVE_SUBSCRIPTION_CAPABILITIES,readiness:async()=>({kind:"ready"}),run:async()=>++effects};
assert.deepEqual(await createSubscriptionServices(options).run(),{kind:"refused",code:"disabled"});
assert.equal(effects,0);
assert.deepEqual(await createSubscriptionServices({...options,enabled:true,readiness:async()=>({kind:"refused",code:"schema_unknown"})}).run(),{kind:"refused",code:"schema_unknown"});
assert.equal(effects,0);
const services=createSubscriptionServices({...options,enabled:true});
const contribution=createSubscriptionContribution({version:"0.24.0",requiredSchema:{version:"host-catalogue",migration:"host",objects:[]},run:services.run,cadenceSeconds:60});
assert.equal(contribution.contributions[0].schedules.length,1);
assert.equal(contribution.triggers["@openlup/platform/subscriptions:subscriptions-renewal"],services.run);
assert.equal(await contribution.contributions[0].schedules[0].run(),1);
let received;
const examples=createSubscriptionCommandExamples({capabilities:NATIVE_SUBSCRIPTION_CAPABILITIES,apply:async command=>{received=command;return {outcome:"refused",reason:"subscription_command_payment_blocked"};}});
const context={actor:{kind:"customer",actorId:"actor",clientId:"client"},subscriptionId:"sub",idempotencyKey:"original-key",now:"at"};
assert.equal((await examples.customerSkip(context)).outcome,"refused");
assert.deepEqual(received,{...context,action:"skip",reason:null,confirmedChargeTiming:true});
assert.throws(()=>examples.operatorSlide(context,"later"),/operator_required/);
let descriptor;
const messages=createSubscriptionLifecycleMessages({enqueue:async value=>{descriptor=value;return {notificationId:"m04",replayed:false};}});
const fact={kind:"stock_wait_started",factId:"event",idempotencyKey:"wait:started",subscriptionId:"sub",clientId:"client",cycleId:null,caseId:"case",orderId:null,occurredAt:"at",firstRecordedAt:"at",frozenFingerprint:"frozen"};
const input={fact,messageKey:fact.idempotencyKey,recipientRef:"recipient",locale:"en",recoveryUrlPath:null};
assert.equal((await messages.deliver(input)).notificationId,"m04");
assert.equal(descriptor.templateSlug,"subscription-stock-wait-started");
assert.throws(()=>messages.deliver({...input,messageKey:"changed"}),/identity_mismatch/);
assert.equal(subscriptionLifecycleTemplate("subscription_stock_wait.resumed"),"subscription-stock-wait-resumed");
assert.equal(NATIVE_SUBSCRIPTION_CAPABILITIES.multiCyclePrepaid.supported,false);
console.log("M10 installed positive/refusal passed");
`)).toContain("M10 installed positive/refusal passed");
}, 50_000);

it("M10 packed public renewal parent forwards applied attribution and rejects its omission mutant", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  const proof = `
import assert from "node:assert/strict";
import { executeRenewalCycle } from "@openlup/platform/subscriptions";
let captured;
const failure={resolveClassification:()=>({failureClass:"soft_retryable",decidedBy:"host"}),recordKey:key=>key,applyKey:key=>key,dunningKey:key=>key,preparedSuffix:"/prepared",blockedSuffix:"/blocked",dunningFailureKey:"refused",logBelowRetry(){},logRejected(){},logUnavailable(){}};
const preflight={isOperatorOnly:()=>false,readTotal:()=>2400,cycleKey:()=>"cycle-key",executionKey:()=>"execution-key",intentInput:()=>({}),identity:()=>({providerIdempotencyKey:"provider-key",providerRequestFingerprint:"fingerprint"}),normalizedProvider:value=>value,defaultNow:()=>"at",failure,failed:()=>({outcome:"failed"})};
const deps={deliveryAlignmentAdmission:{allowed:true,state:"clear",reason:"clear"},
 persistence:{buildCycleSnapshots:async()=>({cycleNumber:1,retryAttempt:0,providerAttemptSequence:0,templateSnapshot:{},pricingSnapshot:{},orderSnapshot:{}}),createCycleOrder:async()=>({cycleId:"cycle",orderUuid:"order"})},
 paymentPort:{createIntent:async()=>({paymentIntentId:"intent",replayed:false})},
 chargeFailurePropagation:{recordBlockedPreflightAttempt:async()=>{},readDurableAttemptInstant:async()=>"durable-at",applyFailedResult:async()=>({replayed:true,paymentAttemptId:"durable-attempt-A"}),readCycleRetryState:async()=>({retryAttempt:1,nextRetryAt:null,rowPresent:true}),openDunningCase:async input=>{captured=input;return {status:"opened",caseId:"case"};}}};
await executeRenewalCycle(deps,{subscriptionId:"subscription",nextCycleAt:"at",providerKind:"example",providerMethodRef:"method"},{validateProvider:()=>"provider-blocked",preflight});
assert.equal(captured.failedPaymentAttemptId,"durable-attempt-A");
console.log("packed parent attribution passed");
`;
  expect(consumerNode(consumer, proof)).toContain("packed parent attribution passed");
  const path = join(consumer, "node_modules/@openlup/platform/dist/subscriptions/renewalCycleFailureMechanism.js");
  const original = readFileSync(path, "utf8");
  const mutant = original.replace("        failedPaymentAttemptId,", "");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => consumerNode(consumer, proof)).toThrow();
  } finally { writeFileSync(path, original); }
  expect(consumerNode(consumer, proof)).toContain("packed parent attribution passed");
}, 30_000);

it("executes the account-support consumer and detects a swallowed owner refusal", () => {
  const consumer = packedA1Fixture(scratch());
  proveAccountSupportConsumer(consumer);
  const facade = join(consumer, "node_modules/@openlup/platform/dist/account-support/accountReadFacade.js");
  writeFileSync(facade, readFileSync(facade, "utf8").replace(
    "return ports.account.getAccount(userId);", "return ports.account.getAccount(userId).catch(() => null);",
  ));
  expect(() => proveAccountSupportConsumer(consumer)).toThrow();
}, 40_000);

// R2 reuses the existing packed fixture and isolated consumer boundary.
function r2Consumer(): string {
  const consumer = pristinePackedA1Fixture();
  mkdirSync(join(consumer, "node_modules/@types"), { recursive: true });
  for (const name of ["@types/node", "undici-types"]) cpSync(
    join(root, "node_modules", name),
    join(consumer, "node_modules", name),
    { recursive: true }
  );
  assertConsumerIsolation(consumer, root);
  return consumer;
}
// The runtime scenarios execute identical JavaScript under either module mode, so they
// run once; the compiler-mode cases below vary resolution.
let r2Results: AccountSupportReadScenarioResult[] = [];
beforeAll(() => {
  r2Results = proveAccountSupportReadsConsumer(r2Consumer(), { throwOnFailure: false });
}, 60_000);
it.each(ACCOUNT_SUPPORT_READ_SCENARIOS)(
  "R2 installed scenario: %s", name => {
    const result = r2Results.find(result => result.name === name);
    expect(result, JSON.stringify(result, null, 2)).toMatchObject({ name, pass: true });
    expect(result?.comparisons.length).toBeGreaterThan(0);
  }
);
it.each(["NodeNext", "Bundler"] as const)(
  "R2 installed strict owner aliases: %s",
  module => {
    const consumer = pristinePackedA1Fixture();
    writeFileSync(
      join(consumer, "r2.ts"),
      `
import { readCustomerOrderSummaries } from "@openlup/platform/account-support";
import type { InvoiceOwnerAccessPort, InvoiceArtifactDownloadPort } from "@openlup/platform/account-support";
import type { InvoiceHostPorts } from "@openlup/platform/invoicing/contracts";
import type { AccountReadPort, AccountInvoiceHistoryResult } from "@openlup/platform/account-support/contracts";
type Equal<A,B>=(<T>()=>T extends A?1:2) extends (<T>()=>T extends B?1:2)?true:false;
type Assert<T extends true>=T;
type Owner=[Assert<Equal<InvoiceOwnerAccessPort,InvoiceHostPorts["accountHistory"]>>,Assert<Equal<InvoiceArtifactDownloadPort,Pick<InvoiceHostPorts["artifacts"],"download">>>];
declare const account: AccountReadPort<unknown,unknown,unknown>;
// @ts-expect-error history remains limit-only
account.listOrders("a",{limit:20,cursor:"private"});
// @ts-expect-error owner refusal is a discriminated union with a stable code
const unsupported: Awaited<ReturnType<InvoiceOwnerAccessPort["read"]>> = {kind:"unsupported",code:"invented",retryable:false,effectMayHaveSucceeded:false};
declare const result: Extract<AccountInvoiceHistoryResult,{kind:"found"}>;
// @ts-expect-error owner documents remain readonly
result.documents.push({});
// @ts-expect-error provider payloads do not belong to browser document DTOs
result.documents[0].providerPayload;
// @ts-expect-error deep implementations are not public exports
import {} from "@openlup/platform/account-support/orderHistory";
void readCustomerOrderSummaries;
`
    );
    execFileSync(
      process.execPath,
      [
        join(root, "node_modules/typescript/bin/tsc"),
        "--ignoreConfig",
        "--noEmit",
        "--strict",
        "--skipLibCheck",
        "--target",
        "ES2022",
        "--module",
        module === "NodeNext" ? "NodeNext" : "ESNext",
        "--moduleResolution",
        module,
        "r2.ts"
      ],
      { cwd: consumer, env: isolatedConsumerEnv(), stdio: "inherit" }
    );
  },
  60_000
);
it.each(["missing export", "foreign order"] as const)(
  "R2 installed witness rejects %s",
  mutation => {
    const consumer = r2Consumer(),
      entry = join(consumer, "node_modules/@openlup/platform/dist/account-support/orderHistory.js"),
      source = readFileSync(entry, "utf8");
    try {
      const changed = mutation === "missing export"
        ? source.replace("export async function readCustomerOrderDetail", "async function readCustomerOrderDetail")
        : source.replace("if (!row)\n        return null;", "if (!row) return { order: {} };");
      expect(changed).not.toBe(source);
      writeFileSync(entry, changed);
      expect(() => proveAccountSupportReadsConsumer(consumer)).toThrow();
    } finally {
      writeFileSync(entry, source);
    }
  },
  60_000
);
it("C11 rejects removal of the envelope-returning self-service callable", () => {
  const consumer = fixture();
  const implementation = readFileSync(join(root, "packages/platform/dist/account-support/selfService.js"), "utf8");
  const mutant = implementation.replace("export function createSelfServiceCommandFacade", "export const createSelfServiceCommandFacade = undefined;\nfunction removedSelfServiceCommandFacade");
  expect(mutant).not.toBe(implementation);
  writeFileSync(join(consumer, "node_modules/@openlup/platform/index.js"), mutant);
  expect(() => proveSelfServiceConsumer(consumer)).toThrow(/self-service factory must be callable/);
});

it("K4 accepts installed local address formats and preserves field refusals and defaults", () => {
  proveSavedAddressFormatsConsumer(pristinePackedA1Fixture());
});

it("C11 accepts the installed account-support closure with declared module and package edges", () => {
  proveSelfServiceConsumer(pristinePackedA1Fixture());
});

it("C11 refuses an undeclared bare package in installed account-support", () => {
  const consumer = pristinePackedA1Fixture();
  const entry = join(consumer, "node_modules/@openlup/platform/dist/account-support/contracts/index.d.ts");
  const source = readFileSync(entry, "utf8");
  try {
    writeFileSync(entry, source + '\nimport "undeclared-package/subpath";\n');
    expect(() => proveSelfServiceConsumer(consumer)).toThrow(/installed import escapes declared module boundaries: undeclared-package\/subpath/);
  } finally {
    writeFileSync(entry, source);
  }
});

it.each(["js", "d.ts"])("C11 refuses an undeclared module import in installed %s", extension => {
  const consumer = pristinePackedA1Fixture();
  const entry = join(consumer, "node_modules/@openlup/platform/dist/account-support/contracts/index." + extension);
  const source = readFileSync(entry, "utf8");
  try {
    writeFileSync(entry, source + '\nimport "../../subscriptions/index.js";\n');
    expect(() => proveSelfServiceConsumer(consumer)).toThrow(/installed import escapes declared module boundaries: .*subscriptions/);
  } finally {
    writeFileSync(entry, source);
  }
});

it.each(["js", "d.ts"])("C11 refuses nested modules and non-entry files of declared modules in installed %s", extension => {
  const consumer = pristinePackedA1Fixture();
  const entry = join(consumer, "node_modules/@openlup/platform/dist/account-support/contracts/index." + extension);
  const source = readFileSync(entry, "utf8");
  try {
    for (const specifier of ["../../commerce/server/index.js", "../../invoicing/contracts/store.js"]) {
      writeFileSync(entry, source + `\nimport "${specifier}";\n`);
      expect(() => proveSelfServiceConsumer(consumer)).toThrow("installed import escapes declared module boundaries: " + specifier);
    }
  } finally {
    writeFileSync(entry, source);
  }
});

it("C11 refuses an unexported subpath of a declared installed dependency", () => {
  const consumer = pristinePackedA1Fixture();
  const entry = join(consumer, "node_modules/@openlup/platform/dist/account-support/contracts/index.d.ts");
  const source = readFileSync(entry, "utf8");
  try {
    writeFileSync(entry, source + '\nimport "@openlup/core/dist/index.js";\n');
    expect(() => proveSelfServiceConsumer(consumer)).toThrow("installed import escapes declared module boundaries: @openlup/core/dist/index.js");
  } finally {
    writeFileSync(entry, source);
  }
});

function packedR5CompositionFixture() {
  const consumer = pristinePackedA1Fixture();
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  return consumer;
}

it.each(ACCOUNT_SUPPORT_COMPOSITION_PROOFS)("K1 proves packed account-support composition: %s", proof => {
  const consumer = packedR5CompositionFixture();
  assertConsumerIsolation(consumer, root);
  proveAccountSupportCompositionConsumer(consumer, join(root, "node_modules/typescript/lib/tsc.js"), proof);
}, 30_000);

it.each(["export", "delegate"] as const)("K2 rejects the packed R5 %s corruption", corruption => {
  const consumer = packedR5CompositionFixture(), packageRoot = join(consumer, "node_modules/@openlup/platform");
  const path = join(packageRoot, corruption === "export" ? "dist/account-support/index.d.ts" : "dist/account-support/contribution.js");
  const original = readFileSync(path, "utf8");
  const mutant = corruption === "export" ? original.replace('export { createAccountSupportBindings } from "./bindings.js";', "")
    : original.replace("operation(...args)", "undefined");
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => proveAccountSupportCompositionConsumer(consumer, join(root, "node_modules/typescript/lib/tsc.js"), corruption === "export" ? "NodeNext" : "ready"))
      .toThrow(corruption === "export" ? /TS(?:2305|2724)/ : /R5 selected delegate must execute/);
  } finally { writeFileSync(path, original); }
}, 30_000);

it("proves installed marketing subpaths, prelaunch schemas, reachable ports and deep-import refusal without optional peers", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveMarketingConsumer(consumer);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  compileMarketingAnalyticsConsumer(consumer, join(root, "node_modules/typescript/lib/tsc.js"));
  compileConsumer(consumer, ["marketing", "marketing/contracts"], join(root, "node_modules/typescript/lib/tsc.js"));
}, 100_000);

it("proves installed marketing server reads, port refusal, default-off privacy and exact exports without optional peers", () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  proveMarketingServerConsumer(consumer);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  compileConsumer(consumer, ["marketing/server"], join(root, "node_modules/typescript/lib/tsc.js"));
}, 40_000);

it("M15 consumes packed risk assessment and payment refusal without optional peers", () => {
  const consumer=pristinePackedA1Fixture();
  assertConsumerIsolation(consumer,root);
  proveRiskConsumer(consumer);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root,"node_modules",name),join(consumer,"node_modules",name),{recursive:true});
  compileConsumer(consumer,["risk","risk/contracts"],join(root,"node_modules/typescript/lib/tsc.js"));
},35_000);

// Four independently reported installed-artifact cases; each starts from its own copy.
it.each(RISK_WORKFLOW_PROOFS)("M15 R2 packed workflow: %s", proof => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  for (const name of ["@types/node", "undici-types"]) cpSync(join(root, "node_modules", name), join(consumer, "node_modules", name), { recursive: true });
  proveRiskWorkflowConsumer(consumer, join(root, "node_modules/typescript/lib/tsc.js"), proof);
}, 30_000);

it("runs the actual partner host selection guards without the optional pg peer", () => {
  const consumer = pristinePackedA1Fixture();
  installPartnerAcquisitionHostBinding(consumer);
  assertConsumerIsolation(consumer, root);
  provePartnerAcquisitionBindingConsumer(consumer);
});

it.each(["eager adapter", "missing URL guard", "shadow factory"] as const)("rejects broken partner host delegation: %s", corruption => {
  const consumer = pristinePackedA1Fixture();
  installPartnerAcquisitionHostBinding(consumer);
  const path = join(consumer, corruption === "shadow factory"
    ? "server/adapters/postgres/partners/partnerAcquisitionRoutines.js"
    : "server/runtime/partners/partnerAcquisitionBinding.js");
  const original = readFileSync(path, "utf8");
  const mutant = corruption === "eager adapter" ? 'import "../../adapters/postgres/partners/partnerAcquisitionRoutines.js";\n' + original
    : corruption === "missing URL guard" ? original.replace("if (!connectionString) return null;", "")
    : 'export function createPostgresPartnerAcquisitionPort() { throw new Error("shadow factory"); }\n';
  expect(mutant).not.toBe(original);
  try {
    writeFileSync(path, mutant);
    expect(() => provePartnerAcquisitionBindingConsumer(consumer)).toThrow();
  } finally { writeFileSync(path, original); }
});

it('executes the installed operator link command and store without database peer types', () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  const result = JSON.parse(consumerNode(consumer, `
const { createAdminCheckoutPaymentLinkHandler, createPostgresOperatorCheckoutLinkStore } = await import('@openlup/platform/commerce/server');
const calls = [];
const tokenStore = createPostgresOperatorCheckoutLinkStore({ query: async (sql, values) => {
  calls.push({sql, values}); return {rows:[{result: sql.includes('commerce_operator_link_insert(') ? '44444444-4444-4444-8444-444444444444' : null}]};
}});
let response;
const orderId='11111111-1111-4111-8111-111111111111';
const handler=createAdminCheckoutPaymentLinkHandler({
 authorizeAdmin:async()=>({ok:true,userId:'22222222-2222-4222-8222-222222222222',isMachineActor:false}),
 respond:{sendMethodNotAllowed:()=>{throw Error('method');},sendBffError:(_,code)=>{response={code};},sendBffSuccess:(_,data)=>{response=data;}},
 orderPort:{getRecoveryOrder:async()=>({orderId,orderRef:'example-order',orderNumber:'1',clientId:'33333333-3333-4333-8333-333333333333',status:'pending_payment',mode:'one_time_order',
 totalMinor:100,currency:'XXX',cadenceDays:null,createdAt:'2040-01-02T12:00:00Z',customerEmail:null,customerName:null,paymentIntentId:null,paymentIntentStatus:null,subscriptionId:null,subscriptionCycleId:null})},
 tokenStore,policy:{operatorLifetimeMs:3600000,recoveryWindowMs:86400000},now:()=>new Date('2040-01-02T12:00:00Z'),generateToken:()=> 'rcv_installed_example'
});
await handler({method:'POST',body:{orderId,delivery:'email'}},null);
process.stdout.write(JSON.stringify({response,calls}));
`));
  expect(result.response).toEqual({token:'rcv_installed_example',expiresAt:'2040-01-02T13:00:00.000Z',orderRef:'example-order',emailQueued:true});
  expect(result.calls.map((call: {sql:string}) => call.sql.match(/public\.(\w+)\(/u)?.[1])).toEqual([
    'commerce_operator_link_receipt','commerce_operator_link_revoke','commerce_operator_link_insert','commerce_operator_link_enqueue','commerce_operator_link_receipt',
  ]);
  expect(result.calls[0].values[0]).toBe('22222222-2222-4222-8222-222222222222');
  expect(result.calls[4].values.slice(3,6)).toEqual(['succeeded','email_queued',true]);
});

it('executes installed customer start and cookie buyer links without database peer types', () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  const result = JSON.parse(consumerNode(consumer, `
const {createCheckoutRecoveryStartHandler,createCheckoutPaymentLinkHandler,createPostgresCustomerCheckoutRecoveryStartPort,createPostgresBuyerCheckoutLinkPort,createCheckoutPaymentContinuationCodec}=await import('@openlup/platform/commerce/server');
const id='11111111-1111-4111-8111-111111111111',client='22222222-2222-4222-8222-222222222222';
const calls=[],responses=[];
const executor={query:async(sql,values)=>{calls.push({sql,values});return{rows:[{result:sql.includes('find_as_actor')?{orderId:id,createdAt:'2040-01-02T12:00:00Z',mode:'one_time_order',subscriptionId:null,clientHasLiveOrPendingSubscription:false}:sql.includes('token_issue_as_actor')?'token-id':{sent:true,queued:true}}]};}};
const respond={sendMethodNotAllowed:()=>{throw Error('method');},sendBffError:(_,code)=>{throw Error(code);},sendBffSuccess:(_,data)=>responses.push(data)};
await createCheckoutRecoveryStartHandler({recoveryEnabled:()=>true,authenticateUser:async()=>({ok:true,userId:'session'}),createPort:()=>createPostgresCustomerCheckoutRecoveryStartPort(executor),respond,lifetimeMs:86400000,now:()=>new Date('2040-01-02T12:00:00Z'),generateToken:()=> 'rcv_installed_start'})({method:'POST',body:{orderId:id}},null);
const codec=createCheckoutPaymentContinuationCodec('x'.repeat(40),{cookieName:'continuation',executionRails:['captured','redirect']});
const cookie=codec.issue({journeyId:'checkout:'+id,orderId:id,clientId:client,paymentAttemptId:id,paymentIntentId:id,executionRail:'captured'}).setCookie.split(';')[0];
await createCheckoutPaymentLinkHandler({codec,createPort:()=>createPostgresBuyerCheckoutLinkPort(executor,{lifetimeMs:86400000,sendBucketMs:600000}),respond,generateToken:()=> 'rcv_installed_buyer'})({method:'POST',headers:{cookie},body:{orderId:client}},null);
process.stdout.write(JSON.stringify({responses,calls}));
`));
  expect(result.responses).toEqual([{contractVersion:'commerce.checkout-recovery.v1',recoverable:true,token:'rcv_installed_start',mode:'one_time_order'},{sent:true}]);
  expect(result.calls.map((call: {sql:string})=>call.sql.match(/public\.(\w+)\(/u)?.[1])).toEqual([
    'customer_checkout_recovery_find_as_actor','customer_checkout_recovery_token_issue_as_actor','commerce_buyer_checkout_link_issue',
  ]);
  expect(result.calls[1].values[1]).not.toBe('rcv_installed_start');
  expect(result.calls[2].values.slice(0,3)).toEqual(['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','rcv_installed_buyer']);
});

it('executes installed recreation refusals and the neutral sandbox safety port without database peers',()=>{
 const consumer=pristinePackedA1Fixture();assertConsumerIsolation(consumer,root);
 const result=JSON.parse(consumerNode(consumer,`
const {createExpiredCheckoutRecoveryService,createPostgresExpiredCheckoutRecoveryPort}=await import('@openlup/platform/commerce/server');
const {createPostgresSandboxExpiredCheckoutSafety}=await import('@openlup/platform/payments');
const db={query:async()=>({rows:[]})},service=createExpiredCheckoutRecoveryService({supports:()=>false});
const validation=await service.validate({});let reason;
try{await service.recreate({order:{},clientId:'client'});}catch(error){reason=error.reason;}
const prior=await createPostgresSandboxExpiredCheckoutSafety(db).verifyPriorPayment({orderId:'missing',totalMinor:100,currency:'XXX'});
const port=createPostgresExpiredCheckoutRecoveryPort(db,{recoveryWindowMs:1000});
process.stdout.write(JSON.stringify({validation,reason,prior,writer:typeof port.prepareReplacement}));
`));
 expect(result).toEqual({validation:false,reason:'unavailable',prior:'unavailable',writer:'function'});
});

it('checks the locked recovery pair in the packed runtime before payment or destination effects',()=>{
 const consumer=pristinePackedA1Fixture();assertConsumerIsolation(consumer,root);
 const result=JSON.parse(consumerNode(consumer,`
const {createPostgresExpiredCheckoutRuntime,ExpiredCheckoutRecoveryError}=await import('@openlup/platform/commerce/server');
const source='11111111-1111-4111-8111-111111111111',replacement='22222222-2222-4222-8222-222222222222';
const client='33333333-3333-4333-8333-333333333333',events=[];
let eligible=true;
const order={client_id:client,subscription_cycle_id:null,total_amount_minor:100,currency_code:'XXX'};
const db={query:async(sql,values)=>{
 let row;
 if(sql.includes('commerce_orders')){events.push(['order',...values]);row=values[0]===source?order:{
  ...order,recreated_from_order_id:source,status:eligible?'pending_payment':'paid',created_at:'2040-01-02T00:00:00Z'};}
 else if(sql.includes('runtime_eligible')){events.push(['marker',...values]);row={eligible};}
 else if(sql.includes('settlement_intents'))events.push('intent-lock');
 else if(sql.includes('commerce_read_destination')){events.push('read');row={result:{clientId:client,destinationId:'legacy',address:{line1:'Example'}}};}
 else if(sql.includes('commerce_register_order_destination'))events.push('register');
 else if(sql.includes('commerce_order_items'))events.push('items');
 else if(sql.includes('commerce_open_settlement_intent')){events.push('intent');row={result:{settlement:{id:'intent-id'}}};}
 else throw Error(sql);
 return {rows:row?[row]:[]};
}};
const runtime=createPostgresExpiredCheckoutRuntime({run:work=>work(db)},{stockSourceKey:'stock',reservationLifetimeMs:1000,channelKey:'sandbox',
 verifyPriorPayment:async()=>{events.push('verify');return 'safe';},
 reserveOrderItems:async()=>{events.push('reserve');},startPayment:async input=>{events.push('start');return input;}});
const input={idempotencyKey:'recovery-key',orderDraft:{orderId:replacement},clientId:client,
 source:{orderId:source,shippingAddressId:'legacy'}};
const payment=await runtime.startRuntime(input),unmarked=events.splice(0);
eligible=false;let refusal;
try{await runtime.startRuntime(input);}catch(error){if(!(error instanceof ExpiredCheckoutRecoveryError))throw error;refusal=error.reason;}
process.stdout.write(JSON.stringify({unmarked,payment,marked:events,refusal}));
`));
 const source='11111111-1111-4111-8111-111111111111',replacement='22222222-2222-4222-8222-222222222222';
 const locked=[['order',source],['order',replacement],'intent-lock','verify'];
 const marker=['marker',source,replacement];
 expect(result).toEqual({unmarked:[...locked,'read',marker,'register','items','reserve','intent','start'],
  payment:{idempotencyKey:'recovery-key:payment-execution',settlementIntentId:'intent-id',orderId:replacement,
   clientId:'33333333-3333-4333-8333-333333333333'},marked:[...locked,marker],refusal:'unavailable'});
});

it('executes the installed atomic guidance port and validation-only composition without database peers', () => {
  const consumer = pristinePackedA1Fixture();
  assertConsumerIsolation(consumer, root);
  const result = JSON.parse(consumerNode(consumer, `
const {createPostgresPaymentRecoveryGuidancePort,readAuthorizedPaymentRecovery}=await import('@openlup/platform/commerce/server');
const {normalizeSandboxPaymentRecoveryEvidence}=await import('@openlup/platform/payments');
const orderId='11111111-1111-4111-8111-111111111111',clientId='22222222-2222-4222-8222-222222222222',paymentIntentId='33333333-3333-4333-8333-333333333333',attemptId='44444444-4444-4444-8444-444444444444',tokenId='55555555-5555-4555-8555-555555555555';
const calls=[];
const port=createPostgresPaymentRecoveryGuidancePort({query:async(sql,values)=>{calls.push({sql,values});return{rows:[{result:{
 snapshot:{orderId,clientId,paymentIntentId,orderStatus:'pending_payment',intentStatus:'created',paymentAttemptId:attemptId,attemptStatus:'refused',provider:'sandbox',providerPaymentId:null,updatedAt:'2040-01-01T00:00:00Z',failureReason:null,orderMode:'one_time',activationState:null,subscriptionId:null,subscriptionStatus:null,paidAt:null,hasExactGap:false},
 eligible:true,tokenAuthorized:true,observedSuccess:false,historyComplete:true,
 attempts:[{id:attemptId,status:'refused',provider:'sandbox',providerPaymentId:null,providerFlow:null,createdAt:'2040-01-01T00:00:00Z',evidence:[{version:1,source:'observation',sourceId:tokenId,observationId:tokenId,paymentAttemptId:attemptId,paymentIntentId,outcome:'refused',refusalVerified:true}]}]
}}]};}},normalizeSandboxPaymentRecoveryEvidence);
const value=await readAuthorizedPaymentRecovery({request:{orderId,clientId,paymentIntentId},claims:null,authorization:'Bearer installed-example',deps:{port,tokenPort:{validate:async()=>({tokenId,orderId,clientId,status:'pending_payment',mode:'one_time_order'})}}});
process.stdout.write(JSON.stringify({guidance:value.guidance,calls}));
`));
  expect(result.guidance).toMatchObject({ methodKey: null, operation: null, actions: ['change_instrument', 'change_method'] });
  expect(result.calls).toHaveLength(1);
  expect(result.calls[0].sql).toMatch(/^SELECT public\.commerce_checkout_payment_guidance_snapshot\(/u);
});

it('executes installed token pay and hold composition without database peers', () => {
 const consumer=pristinePackedA1Fixture();assertConsumerIsolation(consumer,root);
 const result=JSON.parse(consumerNode(consumer,`
const {createCheckoutRecoveryPayService,createCheckoutRecoveryTokenPay,withCheckoutRecoveryPaymentHold}=await import('@openlup/platform/commerce/server');
const {createPostgresSandboxCheckoutRecoveryAttemptPort}=await import('@openlup/platform/payments');
const order={orderId:'11111111-1111-4111-8111-111111111111',clientId:'22222222-2222-4222-8222-222222222222',status:'pending_payment',subscriptionCycleId:null,paymentIntentId:'33333333-3333-4333-8333-333333333333',paymentIntentStatus:'pending',totalMinor:100,currency:'XXX',mode:'one_time_order',createdAt:'2040-01-02T00:00:00Z'};
const calls=[];
const attemptPort=createPostgresSandboxCheckoutRecoveryAttemptPort({query:async(sql,values)=>{calls.push({sql,values});return{rows:[{response:{id:'44444444-4444-4444-8444-444444444444',orderId:order.orderId,settlementIntentId:order.paymentIntentId,state:'dispatched',replayed:false,dispatchedAt:'2040-01-02T00:00:00Z',methodFacts:{unattendedChargeAuthorizedAt:'2040-01-02T00:00:00Z'},latestObservation:null}}]};}},{dunningTemplateSlug:'dunning',recoveryUrlPath:'/recover',recoveryTemplateSlug:'recover'});
const service=withCheckoutRecoveryPaymentHold(createCheckoutRecoveryPayService(attemptPort),{classify:()=>null,readHolds:async()=>[],offeredMethods:()=>new Set()});
const api=createCheckoutRecoveryTokenPay({tokenPort:{validate:async()=>({tokenId:'55555555-5555-4555-8555-555555555555',orderId:order.orderId,clientId:order.clientId}),inspect:async()=>null},orderPort:{getRecoveryOrder:async()=>order},payService:service});
const value=await api.pay({token:'installed-example',idempotencyKey:'installed-click',method:undefined});
process.stdout.write(JSON.stringify({value,calls}));
`));
 expect(result.value).toMatchObject({status:'processing',replayed:false,paymentAttemptId:'44444444-4444-4444-8444-444444444444'});
 expect(result.calls).toHaveLength(1);expect(result.calls[0].sql).toContain('public.commerce_checkout_recovery_attempt_begin');
 expect(JSON.parse(result.calls[0].values[5])).toEqual({recoveryTokenId:'55555555-5555-4555-8555-555555555555',methodFacts:{}});
});

it('executes installed cookie-only inline authority and sandbox replay ports without database peers',()=>{
 const consumer=pristinePackedA1Fixture();assertConsumerIsolation(consumer,root);
 const result=JSON.parse(consumerNode(consumer,`
const {createCheckoutInlineRecovery,createCheckoutPaymentContinuationCodec,checkoutInlineRecoveryTransitionKey}=await import('@openlup/platform/commerce/server');
const {createPostgresSandboxInlineRecoveryAttemptPort}=await import('@openlup/platform/payments');
const orderId='11111111-1111-4111-8111-111111111111',clientId='22222222-2222-4222-8222-222222222222',intent='33333333-3333-4333-8333-333333333333',previous='44444444-4444-4444-8444-444444444444',nonce='55555555-5555-4555-8555-555555555555',attempt='66666666-6666-4666-8666-666666666666';
const calls=[],facts={methodRef:'sandbox:registered',methodEvidenceRef:'sandbox:registered:evidence',authorizationRef:'sandbox:authorization',payerAccountRef:null,unattendedChargeAuthorizedAt:'2026-11-10T00:00:00Z'};
const port=createPostgresSandboxInlineRecoveryAttemptPort({query:async(sql,values)=>{calls.push({sql,values});return{rows:[{response:{id:attempt,orderId,settlementIntentId:intent,settlementChannelKey:'sandbox',state:'dispatched',replayed:true,dispatchedAt:'2026-11-10T00:00:00Z',methodFacts:facts,latestObservation:null}}]};}},{dunningTemplateSlug:'dunning',recoveryUrlPath:'/recover',recoveryTemplateSlug:'recover',methodKeyFor:()=>{throw Error('replay_must_not_resolve_method');}});
const codec=createCheckoutPaymentContinuationCodec('synthetic-cookie-key-material'.repeat(2),{cookieName:'configured-inline',executionRails:['sandbox','external']});
const service=createCheckoutInlineRecovery({codec,guidance:{port:{getGuidanceSnapshot:async()=>{throw Error('unexpected_read');}}},orderPort:{getRecoveryOrder:async()=>{throw Error('unexpected_read');}},attemptPort:port,executionAllowed:()=>false});
let refusal;try{await service.retry({headers:{authorization:'Bearer ignored'},orderId,clientId,paymentIntentId:intent,journeyId:'checkout:'+orderId,expectedPaymentAttemptId:previous,retryRequestId:nonce,executionRail:'sandbox',methodKey:'registered',method:facts});}catch(e){refusal=e.kind;}
if(calls.length)throw Error('cookie_guard_read');
const value=await port.begin({order:{orderId},request:{orderId,clientId,paymentIntentId:intent,expectedPaymentAttemptId:previous,retryRequestId:nonce,executionRail:'sandbox',methodKey:'changed-after-response-loss'},method:facts,admission:{replayOnly:true,purchaseContext:null,previousMethodKey:null,actions:[],restriction:null}});
process.stdout.write(JSON.stringify({refusal,value,calls,key:checkoutInlineRecoveryTransitionKey(previous)}));
`));
 expect(result.refusal).toBe('unauthorized');expect(result.value).toMatchObject({status:'processing',replayed:true});expect(result.calls).toHaveLength(1);
 expect(result.calls[0].sql).toContain('public.commerce_checkout_inline_retry_begin');expect(result.calls[0].values[0]).toBe(`${result.key}:payment-execution:prepare-attempt`);
 expect(JSON.parse(result.calls[0].values[6])).toMatchObject({replayOnly:true,retryRequestId:'55555555-5555-4555-8555-555555555555',methodFacts:{}});
});
