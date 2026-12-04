/** Communications, marketing-sync, and native communications consumer proofs. */
import { builtNamespaceKinds, consumerNode, loadedNamespaceKinds, namespaceKinds } from "./harness.ts";

/** Same installed-artifact harness; no vendor SDK, ambient fetch or provider access. */
export function proveResendConsumerWithImport(consumer: string, loadAdapter: string): void {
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
