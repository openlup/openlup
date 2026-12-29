/** Account-support, self-service, saved-address, and R2 read consumer proofs. */
import ts from "typescript";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PLATFORM_MODULE_GRAPH } from "../../../eslint.config.js";
import { consumerTsBuildInfo } from "./compiler.ts";
import { command, consumerNode } from "./harness.ts";

export const ACCOUNT_SUPPORT_COMPOSITION_PROOFS = ["NodeNext", "Bundler", "disabled", "unknown", "ready", "null-record", "null-member", "owner-unsupported"] as const;
export function writeAccountSupportCompositionSource(consumer: string): string {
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
  return file;
}

/** R5a: concrete installed declarations and the same executable refusal transcript. */
export function proveAccountSupportCompositionConsumer(consumer: string, compiler: string, proof: typeof ACCOUNT_SUPPORT_COMPOSITION_PROOFS[number]): void {
  if (proof === "NodeNext" || proof === "Bundler") {
    const file = writeAccountSupportCompositionSource(consumer);
    const mode = proof;
    const configuration = join(consumer, "account-support-composition.json");
    writeFileSync(configuration, JSON.stringify({ compilerOptions: { target: "ES2022", module: mode === "NodeNext" ? "NodeNext" : "ESNext",
      moduleResolution: mode, strict: true, skipLibCheck: false, noEmit: true, types: ["node"], typeRoots: [join(consumer, "node_modules/@types")],
      incremental: true, tsBuildInfoFile: consumerTsBuildInfo(consumer, `account-support-${mode}`) }, files: [file] }));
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
