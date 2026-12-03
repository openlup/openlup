/** Marketing and reference host-binding installed-consumer proofs. */
import { stripTypeScriptTypes } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { consumerNode, root } from "./harness.ts";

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
export function provePartnerAcquisitionBindingPostgres(consumer: string, connectionString: string): void {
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
