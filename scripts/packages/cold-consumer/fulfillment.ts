/** Fulfillment, warehouse adapter, G10, and Postgres fulfillment consumer proofs. */
import { builtNamespaceKinds, consumerNode, namespaceKinds } from "./harness.ts";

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
export function proveFulfillmentPostgresWithEntry(consumer: string, connectionString: string, warehouseAdapterEntry: string): void {
  process.stdout.write(consumerNode(consumer, String.raw`
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import pg from "pg";
import { createNativeFulfillmentBinding, createPostgresFulfillmentCommerceMutationPort, createPostgresFulfillmentProviderIntake } from "@openlup/platform/fulfillment/native";
import { createOmnipackFulfillmentAdapter } from "@openlup/platform/${warehouseAdapterEntry}";
import { createScriptedFulfillmentFake, runFulfillmentAdapterConformance } from "@openlup/platform/fulfillment/testing";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { createPostgresPlatformJobRunLedger } from "@openlup/platform/job-ledger";
for (const entry of ["fulfillment/native", ${JSON.stringify(warehouseAdapterEntry)}, "fulfillment/testing", "commerce/server/destinations", "job-ledger"]) assert(import.meta.resolve("@openlup/platform/" + entry).startsWith(new URL("./node_modules/", import.meta.url).href));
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
  await query("SELECT public.fulfillment_record_stock_current($1,'installed-f5-count',$2,'F5-SKU',2,2,0,'sellable',now(),now()+interval '1 day','installed-f5-sync')", [source, fingerprint]);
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
  assert.deepEqual(await query("SELECT total_quantity, for_sale_quantity FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku='F5-SKU'", [source]),
    [{ total_quantity: 2, for_sale_quantity: 2 }]);
  tables.push("fulfillment_stock_current");
  const snapshot = async () => { const rows = []; for (const table of tables) rows.push(await query("SELECT to_jsonb(t) AS row FROM public." + table + " t ORDER BY to_jsonb(t)::text")); return rows; }, settled = await snapshot(), calls = live.readIoCount();
  assert.equal((await intake.ingest(shipped)).replayed, true); assert.equal((await binding.services.runDispatch()).ok, true); assert.equal(live.readIoCount(), calls); assert.deepEqual(await snapshot(), settled);
  live.fake.enqueue("GET /fulfilments", arrivalPage); assert.equal((await intake.reconcile(job)).status, 200); assert.deepEqual(await snapshot(), settled);
  assert.deepEqual(await intake.ingest({ ...shipped, headers: { authorization: "Bearer wrong-token" } }), { kind: "refused", receiptId: null, counts: { invalidTimestamps: 0, rejectedCorrelationRefs: 0, rejectedTrackingRefs: 0, rejectedTrackingUrls: 0 }, refusal: refusal("untrusted", "verify") }); assert.deepEqual(await snapshot(), settled); assert.equal(live.readIoCount(), calls + 1); live.fake.assertDrained();
  console.log("Fulfillment installed PostgreSQL proof PASS (full adapter certification; paid dispatch, webhook, polling, actual arrival/alignment, replay and refusal)");
} finally { await db.end(); }
`, [connectionString]));
}

/** Opt-in warehouse proof with absent SDK/peers and exclusively injected I/O. */
export function proveWarehouseAdapterConsumerWithEntry(consumer: string, warehouseAdapterEntry: string): void {
  consumerNode(consumer, `
import assert from "node:assert/strict";
import { createRequire, syncBuiltinESMExports } from "node:module";
import http from "node:http";
import https from "node:https";
import net from "node:net";
const subpath = ${JSON.stringify(warehouseAdapterEntry)};
const provider = subpath.split("/")[1];
assert.throws(() => createRequire(import.meta.url).resolve(provider), error => ["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(error.code));
const forbidden = () => { throw Error("ambient I/O forbidden"); };
globalThis.fetch = forbidden; http.request = forbidden; https.request = forbidden; net.connect = forbidden;
syncBuiltinESMExports();
const entry = await import("@openlup/platform/" + subpath);
const factory = "create" + provider[0].toUpperCase() + provider.slice(1) + "FulfillmentAdapter";
const descriptor = provider + "FulfillmentCapabilities";
assert.deepEqual((${namespaceKinds})(entry), ${builtNamespaceKinds(warehouseAdapterEntry)});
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
