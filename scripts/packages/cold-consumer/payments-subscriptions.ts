/** Payments, subscriptions, and payment adapter installed-consumer proofs. */
import { consumerNode } from "./harness.ts";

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

/** Runs from the installed artifact with optional peers physically absent. */
/** Offline opt-in payment proof from installed bytes with no SDK or ambient I/O. */
export function provePaymentAdapterConsumerWithEntries(consumer: string, primaryEntry: string, secondaryEntry: string): void {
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
const adapter = await import("@openlup/platform/${primaryEntry}");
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
const second = await import("@openlup/platform/${secondaryEntry}");
const secondFactory = "create" + "T" + "payPaymentAdapter";
const secondCapabilities = "t" + "payPaymentCapabilities";
assert.deepEqual(Object.keys(second).sort(), [secondFactory, secondCapabilities, "createTpayPaymentExecutionAdapter", "createTpayPaymentReconciliationProvider", "createTpayHttpClient", "createTpayWebhookVerifyPort", "normalizeTpayFailureEvidence", "reconcileTpayMandateDecline", "aliasValue", "ProviderAttemptPreDispatchError"].sort());
for (const entry of ["payments", "payments/contracts"]) {
 const neutral = await import("@openlup/platform/" + entry);
 for (const name of [...Object.keys(adapter), ...Object.keys(second)]) assert(!Object.hasOwn(neutral, name), "vendor leaked to neutral entry");
}
assert.equal(typeof second.reconcileTpayMandateDecline, "function");
assert.equal(second[secondCapabilities].exactAbsence,"unsupported");
assert.equal(second[secondCapabilities].refundCreate,"unsupported");
assert.equal(second[secondCapabilities].authorizationCaptureSplit,"unsupported");
assert.deepEqual(second[secondCapabilities].supportedCurrencies,[String.fromCharCode(80,76,78)]);
assert.throws(() => second[secondFactory]({ notification: {} }));
assert.equal(configured.capabilities.refundCreate,"unsupported");
assert.deepEqual(await configured.verifyPort.verifyAndNormalize({rawBody:Buffer.from("{}"),headers:{},receivedAt:"2026-10-21T00:00:00Z"}),{kind:"refusal",reason:"signature"});
`);
}
