/** Commerce, native destination, invoicing, and tax installed-consumer proofs. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { command, consumerNode } from "./harness.ts";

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

/** M11 K1: installed neutral contracts, a successful projection and a strict refusal. */
export function proveCommerceConsumer(consumer: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { z } from "zod";
import * as commerce from "@openlup/platform/commerce";
import * as reads from "@openlup/platform/commerce/read-contracts";
import * as checkout from "@openlup/platform/commerce/checkout-contracts";
for (const name of ["createCheckoutCommandSchemas", "CHECKOUT_COMMAND_V1", "REFERENCE_CHECKOUT_V1"]) {
  assert.ok(checkout[name]);
  assert.equal(checkout[name], commerce[name], name);
}
assert.equal(typeof reads.createPaymentStatusSchemas, "function");
assert.equal(typeof commerce.createCheckoutResponseSchema, "function");
for (const name of [
  "adminCommerceOrderDetailResponseSchema",
  "adminCommerceOrderHoldResponseSchema",
  "adminCommerceOrderMarkRefundedResponseSchema",
  "adminCommerceOrderNoteResponseSchema",
  "adminCommerceOrderPaymentLinkResponseSchema",
  "adminCommerceOrderRequestReplacementShipmentResponseSchema",
  "adminCommerceOrdersListRequestSchema",
  "adminCommerceOrdersListResponseSchema",
  "omsControlPlaneDetailResponseSchema",
  "omsControlPlaneListResponseSchema",
  "omsFulfillmentBlockReasonSchema",
  "omsFulfillmentStatusSchema",
  "omsInventoryStatusSchema",
  "omsPaymentStatusSchema",
]) {
  assert.equal(typeof reads[name]?.parse, "function", name);
  assert.equal(reads[name], commerce[name], name);
}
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

export function writeNativeDestinationConsumerSources(consumer: string): string[] {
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
  return [join(consumer, recipeFile), join(consumer, taskFile)];
}

export const NATIVE_DESTINATION_RUNTIME_SOURCE = `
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
`;

export function proveNativeDestinationConsumer(consumer: string, compiler: string): void {
  const [recipeFile, taskFile] = writeNativeDestinationConsumerSources(consumer);
  for (const [module, resolution] of [["NodeNext", "NodeNext"], ["ESNext", "Bundler"]]) {
    command(process.execPath, [compiler, "--noEmit", "--strict", "--target", "ES2022", "--module", module,
      "--moduleResolution", resolution, recipeFile, taskFile], consumer);
  }
  console.log(consumerNode(consumer, NATIVE_DESTINATION_RUNTIME_SOURCE).trim());
}

/** Inline neutral tax localRateTable proof. */
export function proveTaxLocalRateTableConsumer(consumer: string): void {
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
}

/** Inline opt-in tax adapter proof with absent SDK and forbidden ambient I/O. */
export function proveTaxAdapterConsumer(consumer: string, taxAdapterEntry: string): void {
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
const adapter = await import("@openlup/platform/${taxAdapterEntry}");
assert.deepEqual(Object.keys(adapter), ["createStripeTaxAdapter", "makeStripeTaxRequestDigest", "verifyRenewalTaxProbe"]);
assert.equal(typeof adapter.verifyRenewalTaxProbe, "function");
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
}
