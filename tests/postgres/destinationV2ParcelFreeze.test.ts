import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFulfillmentParcelContactPrivacyContributor } from "@openlup/platform/identity";
import { createPostgresDestinationPort } from "@openlup/platform/commerce/server/destinations";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { readSelectedCatalogProjection, selectedCatalogProjectionPayload } from "../../server/adapters/postgres/selectedCatalogProjection.js";
import { manifest, units } from "../helpers/fulfillmentNative.js";
import { closePostgres, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady } from "../helpers/postgresContainer.js";
import { captureStoreJourney, journeyRpc, journeySelection, storeJourneyResources, type JourneyInstallation } from "../helpers/storeJourney.js";
import { bindDestinationOrder, destinationContext, documentTable, insertDestinationOrder, reachDestinationCutoff, readSnapshot, snapshot, snapshotCommand, testServicePin } from "./destinationDocumentFixture.js";
import { awaitReceiptWait, backendPid, markReceiptClientErased } from "./destinationReceiptFixture.js";

const resources = storeJourneyResources();
let store: JourneyInstallation;
const forward = units.find(unit => unit.file.endsWith("_fulfillment_destination_contact_v2.sql"))!.file;
const verifierForward = units.find(unit => unit.file.endsWith("_fulfillment_verify_parcel_destination.sql"))!.file;
const privateGuards = ["fulfillment_prelock_parcel", "fulfillment_prelock_parcel_contact", "fulfillment_verify_marked_parcel_contact"] as const;
const port = "freeze-fixture";
const legacyContact = { schemaVersion: 1, source: "contact", revision: 1, recipientName: "Fixture", contactEmail: null,
  contactPhone: "+00001", line1: "Example Lane", line2: "Unit A", city: "Example", postalCode: "00000", country: "XA",
  deliveryInstructions: null, courierInstructions: null,
  selectedDelivery: { providerKind: "provider", providerRef: "provider", service: "service", carrierKind: "carrier" } };
const draftLine = { productRef: "product:fixture", packRef: "pack:fixture", lotNumber: "lot:fixture", lotCode: "other",
  expirationDate: null, expiresAt: "2028-02-29", discarded: { fixture: "do not freeze" } };
const lineProjection = { productRef: "product:fixture", packRef: "pack:fixture", lotRef: "lot:fixture", expirationDate: "2028-02-29" };

beforeAll(async () => { store = await resources.installation("destination-parcel"); }, postgresSetupTimeoutMs);
afterAll(() => resources.close(), postgresTeardownTimeoutMs);

async function pay({ owner, runtime }: Pick<JourneyInstallation, "owner" | "runtime">, order: string, line: Record<string, unknown> = draftLine, legacy = false) {
  const sku = randomUUID(), item = randomUUID(), actor = randomUUID();
  await owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES($1,'3pl',true) ON CONFLICT DO NOTHING", [port]);
  await owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1::uuid,$1::text,'Fixture')", [sku]);
  await owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title) VALUES($1,$1,$1::uuid::text,'Fixture')", [sku]);
  const writer = await owner.connect();
  try {
    await writer.query("BEGIN");
    await writer.query("UPDATE public.commerce_orders SET total_amount_minor=100,status='paid',paid_at=clock_timestamp(),metadata=$2 WHERE id=$1",
      [order, { orderDraftSnapshot: { context: { mode: "one_time" }, lines: [line] }, ...(legacy ? { runtimeFinalize: { deliveryContact: legacyContact } } : {}) }]);
    await writer.query(`INSERT INTO public.commerce_order_items(id,order_id,sku_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      VALUES($1,$2,$3,1,1,100,100)`, [item, order, sku]);
    await writer.query("COMMIT");
  } catch (error) { await writer.query("ROLLBACK"); throw error; }
  finally { writer.release(); }
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Fixture operator')", [actor]);
  await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at)
    VALUES($1,'sandbox','settled',100,'XXX',$2,clock_timestamp())`, [order, order]);
  await owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
    VALUES($1,$1,10,10,0,'sellable',clock_timestamp(),clock_timestamp()+interval '1 day',$1,$1,repeat('a',64))`, [sku]);
  await runtime.query(`SELECT public.fulfillment_reserve_purchase_order_items($1,$2,$3,$4,'succeeded',
    clock_timestamp()+interval '1 hour','{}',clock_timestamp())`, [`reserve:${order}`, order, sku, JSON.stringify([{ orderItemId: item, skuId: sku, quantity: 1 }])]);
  return { order, actor, sku };
}

async function paidV2(input: { subject?: Awaited<ReturnType<typeof destinationContext>>; line?: Record<string, unknown>; name?: boolean; phone?: boolean } = {}) {
  const ctx = input.subject ? { ...input.subject, scopeRef: randomUUID() } : await destinationContext(store.owner);
  const command = snapshotCommand(ctx).command;
  const { recipientName, ...notes } = command.validated.contact;
  const contact = { ...notes, ...(input.name !== false ? { recipientName } : {}),
    ...(input.phone !== false ? { contactPhone: "+00001" } : {}), contactEmail: "fixture@example.test", courierInstructions: "Leave with reception",
    companyName: "Fixture company", label: "Fixture address label", taxId: "fixture-tax-id" };
  const issued = await snapshot(store.runtime, ctx, { ...command, validated: { ...command.validated, contact } });
  const order = await bindDestinationOrder(store.owner, ctx, issued);
  await reachDestinationCutoff(store.owner, issued.binding);
  const { actor } = await pay(store, order, input.line);
  return { order, actor, ctx, client: ctx.clientId, snapshotRef: issued.binding.snapshotRef, expected: {
    schemaVersion: 2, source: "destination_binding", revision: 1, binding: issued.binding, service: testServicePin,
    address: { city: "Zélvórë", line1: "A 😀", line2: "2", postalCode: "00-001", country: "XA", subdivision: "XA-01" },
    classificationKeys: command.validated.classificationKeys,
    recipient: { recipientName, contactPhone: "+00001", contactEmail: "fixture@example.test",
      deliveryInstructions: notes.deliveryNotes, courierInstructions: "Leave with reception" },
  } };
}

const handoff = (order: string, key = `handoff:${order}`, db = store.runtime) =>
  journeyRpc<{ fulfillmentRef: string; replayed: boolean }>(db, "fulfillment_ensure_paid_handoff", [key, order, "paid-fact", port]);
const oms = ({ order, actor }: { order: string; actor: string | null }, metadata: unknown = {}, key = `operator:${order}`) =>
  journeyRpc<{ fulfillmentOrderId: string }>(store.runtime, "fulfillment_operator_create_order", [key, order, port, actor, metadata]);
const directCapture = (id: string, value: unknown) => journeyRpc(store.runtime, "fulfillment_capture_parcel_contact", [id, value]);
const verify = async (db: Pool | PoolClient, shipment: string, order: string) =>
  (await db.query("SELECT public.fulfillment_verify_marked_parcel_contact($1,$2) AS value", [shipment, order])).rows[0]!.value;
const resolve = async (db: Pool | PoolClient, shipment: string) =>
  (await db.query("SELECT public.fulfillment_resolve_parcel_contact($1) AS value", [shipment])).rows[0]!.value;
const readDispatch = async (db: Pool | PoolClient, shipment: string) =>
  (await db.query("SELECT public.fulfillment_native_dispatch_read_candidate($1,$2) AS value",
    [shipment, testServicePin.providerRef])).rows[0]!.value;
const contactRows = async (db: Pool, client: string) => (await db.query(
  "SELECT shipment_id,contact,captured_at,erased_at FROM public.fulfillment_parcel_contacts WHERE client_id=$1 ORDER BY shipment_id", [client],
)).rows;
const effects = async (order: string) => (await store.owner.query(`SELECT
  (SELECT count(*)::int FROM public.fulfillment_shipments WHERE order_id=$1) AS shipments,
  (SELECT count(*)::int FROM public.fulfillment_shipment_operations WHERE order_id=$1) AS operations,
  (SELECT count(*)::int FROM public.fulfillment_parcel_reservation_sets WHERE order_id=$1) AS sets,
  (SELECT count(*)::int FROM public.fulfillment_parcel_lines l JOIN public.commerce_order_items i ON l.order_item_id=i.id WHERE i.order_id=$1) AS lines,
  (SELECT count(*)::int FROM public.fulfillment_parcel_line_reservations l JOIN public.fulfillment_inventory_reservations r ON l.reservation_id=r.id WHERE r.purchase_order_id=$1) AS reservations,
  (SELECT count(*)::int FROM public.fulfillment_paid_handoffs WHERE order_id=$1) AS handoffs,
  (SELECT count(*)::int FROM public.commerce_destination_bindings b JOIN public.fulfillment_shipments s ON s.id=b.shipment_id WHERE s.order_id=$1) AS legacy,
  (SELECT count(*)::int FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1) AS alignment`, [order])).rows[0];
const ownPgKeys = ["code", "column", "constraint", "dataType", "detail", "file", "hint", "internalPosition", "internalQuery",
  "length", "line", "name", "position", "routine", "schema", "severity", "table", "where"];
async function refusal(call: Promise<unknown>, message: string, field?: string, hint?: string, code = "22023") {
  const error: unknown = await call.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(Reflect.ownKeys(error as Error).filter(key => key !== "stack" && key !== "message").sort()).toEqual(ownPgKeys);
  expect(error).toMatchObject({ message, code, detail: field, hint });
}
const invalid = (call: Promise<unknown>, field: string) => refusal(call, "address_invalid_input", field, "Correct the indicated input.");
const unavailable = (call: Promise<unknown>) => refusal(call, "destination_evidence_unavailable", "shipmentId", "Re-obtain evidence through the authenticated owner.");
const storedInvalid = (call: Promise<unknown>) => refusal(call, "destination_binding_invalid", "destination", "Send the retained evidence to the destination owner for review.");
const busy = (call: Promise<unknown>, field = "shipmentId") => refusal(call, "destination_busy", field, "Retry the same scoped operation.", "55P03");

it("keeps the private routines owner-only when default privileges grant EXECUTE", async () => {
  const routines = [
    ["public.fulfillment_destination_contact_v2(uuid,uuid)", "SELECT public.fulfillment_destination_contact_v2(NULL::uuid,NULL::uuid)"],
    ["public.fulfillment_freeze_destination_contact_v2(uuid,jsonb,text)", "SELECT public.fulfillment_freeze_destination_contact_v2(NULL::uuid,'{}'::jsonb,'resolve')"],
    ["public.fulfillment_destination_line_snapshot_v2(jsonb)", "SELECT public.fulfillment_destination_line_snapshot_v2('{}'::jsonb)"],
    ...privateGuards.map(name => [`public.${name}(uuid,uuid)`, `SELECT public.${name}(NULL::uuid,NULL::uuid)`] as const),
  ] as const;
  const signatures = routines.map(([signature]) => signature);
  const owner = await store.owner.connect();
  try {
    await owner.query("BEGIN");
    const roles = (await owner.query<{ role: string }>(
      "SELECT rolname::text AS role FROM pg_roles WHERE NOT rolsuper AND rolname !~ '^pg_' ORDER BY rolname",
    )).rows.map(({ role }) => role);
    expect(roles).toEqual(expect.arrayContaining(["anon", "authenticated", "service_role", journeySelection.runtimeLogin, journeySelection.restoreLogin]));
    const acl = `SELECT role, signature FROM unnest($1::text[]) AS r(role)
      CROSS JOIN unnest($2::text[]) AS f(signature) WHERE has_function_privilege(role, signature::regprocedure, 'EXECUTE')`;
    expect((await owner.query(acl, [roles, signatures])).rows).toEqual([]);
    await owner.query(`DROP FUNCTION ${signatures.join(", ")};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO service_role;
      CREATE FUNCTION public.parcel_default_acl_control() RETURNS boolean LANGUAGE sql AS 'SELECT true'`);
    expect((await owner.query(`SELECT grantee::regrole::text AS role FROM pg_proc p, aclexplode(p.proacl)
      WHERE p.oid='public.parcel_default_acl_control()'::regprocedure AND grantee NOT IN (0,p.proowner) ORDER BY role`)).rows)
      .toEqual(["anon", "authenticated", "service_role"].map(role => ({ role })));
    await owner.query(readFileSync(forward, "utf8"));
    await owner.query(readFileSync(verifierForward, "utf8"));
    expect((await owner.query(acl, [roles, signatures])).rows).toEqual([]);
    for (const role of roles) {
      await owner.query(`SET LOCAL ROLE ${owner.escapeIdentifier(role)}`);
      for (const [, sql] of routines) {
        await owner.query("SAVEPOINT denied_call");
        await expect(owner.query(sql)).rejects.toMatchObject({ code: "42501" });
        await owner.query("ROLLBACK TO SAVEPOINT denied_call; RELEASE SAVEPOINT denied_call");
      }
      await owner.query("RESET ROLE");
    }
  } finally { try { await owner.query("ROLLBACK"); } finally { owner.release(); } }
  for (const [, sql] of routines) await expect(store.runtime.query(sql)).rejects.toMatchObject({ code: "42501" });
});

it("uses the real paid handoff and OMS opener, then preserves same-order replay and exact-current transfer", async () => {
  const paid = await paidV2(), operator = await paidV2();
  const fromHandoff = await handoff(paid.order), fromOms = await oms(operator);
  for (const [f, parcel, metadata, handoffs] of [
    [paid, fromHandoff.fulfillmentRef, {}, 1], [operator, fromOms.fulfillmentOrderId, { actorId: operator.actor }, 0],
  ] as const) {
    const rows = await contactRows(store.owner, f.client);
    expect(rows).toEqual([{ shipment_id: parcel, contact: f.expected, captured_at: expect.any(Date), erased_at: null }]);
    expect(Object.keys(rows[0].contact.recipient).sort()).toEqual([
      "contactEmail", "contactPhone", "courierInstructions", "deliveryInstructions", "recipientName",
    ]);
    expect((await store.owner.query(`SELECT s.metadata,op.payload,l.product_snapshot
      FROM public.fulfillment_shipments s JOIN public.fulfillment_shipment_operations op ON op.shipment_id=s.id
      JOIN public.fulfillment_parcel_lines l ON l.shipment_id=s.id WHERE s.id=$1`, [parcel])).rows)
      .toEqual([{ metadata, payload: { portKey: port, providerType: "3pl" }, product_snapshot: lineProjection }]);
    expect(await effects(f.order)).toEqual({ shipments: 1, operations: 1, sets: 1, lines: 1, reservations: 1, handoffs, legacy: 0, alignment: 0 });
  }
  expect(await handoff(paid.order)).toEqual({ ...fromHandoff, replayed: true });
  expect(await oms({ ...operator, actor: null }, { forbidden: {} })).toEqual({ ...fromOms, replayed: true });
  await refusal(oms(paid, {}, `operator:${operator.order}`), "commerce_fulfillment_destination_replay_conflict", "orderId", undefined, "23505");
  const target = await resources.installation("destination-parcel-target");
  const packet = await captureStoreJourney(store.owner, "destination-parcel");
  const freshTarget = await captureStoreJourney(target.owner, "destination-parcel-target");
  expect(await restoreConnectedNativeStore({ owner: target.owner, installation: journeySelection, packet, freshTarget })).toMatchObject({ replayed: false });
  expect(await contactRows(target.owner, paid.client)).toEqual(await contactRows(store.owner, paid.client));
  expect(await journeyRpc(target.runtime, "fulfillment_capture_parcel_contact", [fromHandoff.fulfillmentRef, paid.expected]))
    .toEqual({ replayed: true, contact: paid.expected });
});

it("rejects unknown fields and non-scalar classification entries at the runtime SQL boundary", async () => {
  const f = await paidV2(), { fulfillmentRef } = await handoff(f.order), expected = f.expected;
  const before = await contactRows(store.owner, f.client);
  const state = await effects(f.order);
  const nested = (["binding", "service", "address", "recipient"] as const).map(key => ({
    ...expected, [key]: { ...expected[key], forbidden: "synthetic sentinel" },
  }));
  const arrays = expected.classificationKeys.map((_, invalidIndex) => ({
    ...expected, classificationKeys: expected.classificationKeys.map((key, index) => index === invalidIndex ? { forbidden: key } : key),
  }));
  for (const value of [{ ...expected, forbidden: true }, ...nested, ...arrays]) await invalid(directCapture(fulfillmentRef, value), "contact");
  expect(await directCapture(fulfillmentRef, expected)).toEqual({ replayed: true, contact: expected });
  expect(await contactRows(store.owner, f.client)).toEqual(before);
  expect(await effects(f.order)).toEqual(state);
  await store.owner.query("UPDATE public.fulfillment_parcel_contacts SET contact=$2 WHERE shipment_id=$1", [fulfillmentRef, legacyContact]);
  await storedInvalid(directCapture(fulfillmentRef, expected));
  await storedInvalid(verify(store.owner, fulfillmentRef, f.order));
  await store.owner.query("UPDATE public.fulfillment_parcel_contacts SET contact=$2 WHERE shipment_id=$1",
    [fulfillmentRef, { ...expected, service: { ...expected.service, adapterRevision: "changed" } }]);
  await storedInvalid(directCapture(fulfillmentRef, expected));
  await store.owner.query("DELETE FROM public.fulfillment_parcel_contacts WHERE shipment_id=$1", [fulfillmentRef]);
  await unavailable(directCapture(fulfillmentRef, expected));
  await unavailable(verify(store.owner, fulfillmentRef, f.order));
  await unavailable(journeyRpc(store.runtime, "fulfillment_capture_order_contact_for_shipment", [fulfillmentRef]));
  expect(await contactRows(store.owner, f.client)).toEqual([]);
  expect(await effects(f.order)).toEqual(state);
});

it("keeps the released capture refusal for an unknown shipment with a v2 payload", async () => {
  const f = await paidV2();
  await refusal(directCapture(randomUUID(), f.expected), "fulfillment_parcel_contact_invalid");
  expect(await contactRows(store.owner, f.client)).toEqual([]);
});

it("refuses an erased frozen contact while the subject and order binding remain live", async () => {
  const f = await paidV2(), { fulfillmentRef } = await handoff(f.order);
  expect(await journeyRpc(store.runtime, "fulfillment_erase_parcel_contacts", [f.client])).toEqual({ erased: 1 });
  expect(await readSnapshot(store.runtime, f.ctx, f.expected.binding, f.order, "order")).toMatchObject({ binding: f.expected.binding });
  const erased = await contactRows(store.owner, f.client);
  expect(erased).toEqual([{ shipment_id: fulfillmentRef, contact: {}, captured_at: expect.any(Date), erased_at: expect.any(Date) }]);
  await unavailable(directCapture(fulfillmentRef, f.expected));
  await unavailable(journeyRpc(store.runtime, "fulfillment_capture_order_contact_for_shipment", [fulfillmentRef]));
  expect(await contactRows(store.owner, f.client)).toEqual(erased);
});

it("rolls back the complete opener on malformed metadata, line evidence or missing contact", async () => {
  const valid = await paidV2();
  const badDate = await paidV2({ line: { ...draftLine, expiresAt: "2027-02-29" } });
  const badRef = await paidV2({ line: { ...draftLine, lotRef: { forbidden: "fixture" } } });
  const shadowed = await paidV2({ line: { ...draftLine, lotCode: { forbidden: "fixture" } } });
  const noPhone = await paidV2({ phone: false }), noName = await paidV2({ name: false });
  const badDigest = await paidV2();
  await store.owner.query(`UPDATE ${documentTable} SET document_text=document_text||' ' WHERE snapshot_ref=$1`, [badDigest.snapshotRef]);
  for (const [f, run] of [
    [valid, () => invalid(oms(valid, { actorId: valid.actor }), "metadata")],
    [valid, () => invalid(journeyRpc(store.runtime, "fulfillment_create_shipment", [`direct:${valid.order}`, valid.order, port, { forbidden: "fixture" }]), "metadata")],
    [valid, () => invalid(journeyRpc(store.runtime, "fulfillment_route_order", [`route:${valid.order}`, valid.order, port]), "metadata")],
    [badDate, () => invalid(oms(badDate), "productSnapshot.expirationDate")],
    [badRef, () => invalid(handoff(badRef.order), "productSnapshot.lotRef")],
    [shadowed, () => invalid(handoff(shadowed.order), "productSnapshot.lotRef")],
    [noPhone, () => refusal(handoff(noPhone.order), "destination_contact_incomplete", "contact.contactPhone", "Send the original order evidence to the order owner for review.")],
    [noName, () => refusal(oms(noName), "destination_contact_incomplete", "contact.recipientName", "Send the original order evidence to the order owner for review.")],
    [badDigest, () => refusal(handoff(badDigest.order), "destination_digest_mismatch", "documentDigest", "Replay the original document and its digest.")],
  ] as const) {
    const before = await effects(f.order);
    await run();
    expect(await effects(f.order)).toEqual(before);
    expect(await contactRows(store.owner, f.client)).toEqual([]);
  }
  expect((await oms(valid)).fulfillmentOrderId).toEqual(expect.any(String));
});

it("exports and erases mixed contacts and refuses new evidence for an erased subject", async () => {
  const first = await paidV2(), unshipped = await paidV2({ subject: first.ctx });
  const v2 = await oms(first);
  const v1Order = await insertDestinationOrder(store.owner, first.ctx);
  await pay(store, v1Order, draftLine, true);
  const v1 = await handoff(v1Order);
  const contributor = createFulfillmentParcelContactPrivacyContributor();
  const subject = { contactId: first.client, principalId: first.ctx.owner.principalRef, identity: {} };
  const exported = await contributor.export(store.runtime, subject);
  expect(exported).toMatchObject({ contributorId: "fulfillment-parcel-contacts", version: "fulfillment.parcel-contacts.v3",
    coverage: { complete: true }, data: expect.arrayContaining([
      expect.objectContaining({ shipmentId: v1.fulfillmentRef, contact: legacyContact }),
      expect.objectContaining({ shipmentId: v2.fulfillmentOrderId, contact: first.expected }),
    ]) });
  const assessment = await contributor.assessErasure(store.runtime, subject);
  await contributor.eraseOrRetain(store.runtime, subject, assessment, { principalId: randomUUID() });
  await markReceiptClientErased(store.owner, first.client);
  expect(await contactRows(store.owner, first.client)).toEqual(expect.arrayContaining(
    [v1.fulfillmentRef, v2.fulfillmentOrderId].map(shipment_id => ({ shipment_id, contact: {}, captured_at: expect.any(Date), erased_at: expect.any(Date) })),
  ));
  await unavailable(directCapture(v2.fulfillmentOrderId, first.expected));
  const before = await effects(unshipped.order);
  await unavailable(handoff(unshipped.order));
  expect(await effects(unshipped.order)).toEqual(before);
  expect(await oms({ ...first, actor: null }, { forbidden: true })).toEqual({ ...v2, replayed: true });
});

it("rechecks erasure after the waiting subject guard", async () => {
  const f = await paidV2(), before = await effects(f.order);
  const eraser = await store.owner.connect(), opener = await store.runtime.connect();
  try {
    await eraser.query("BEGIN; LOCK TABLE public.identity_privacy_erasures IN SHARE ROW EXCLUSIVE MODE");
    await eraser.query("SELECT id FROM public.clients WHERE id=$1 FOR UPDATE", [f.client]);
    const pid = await backendPid(opener);
    const result = opener.query("SELECT public.fulfillment_ensure_paid_handoff($1,$2,$3,$4)",
      [`handoff:${f.order}`, f.order, "paid-fact", port]).then(() => null, (error: unknown) => error);
    await blockedOnClient(eraser, pid);
    await eraser.query("SELECT public.commerce_destination_v2_erase($1)", [f.client]);
    await eraser.query("COMMIT");
    const error = await result;
    expect(error).not.toBeNull();
    await unavailable(Promise.reject(error));
    expect(await effects(f.order)).toEqual(before);
    expect(await contactRows(store.owner, f.client)).toEqual([]);
  } finally { await eraser.query("ROLLBACK"); eraser.release(); opener.release(); }
});

async function blockedOnClient(blocker: PoolClient, pid: number) {
  const blockerPid = await backendPid(blocker);
  await awaitReceiptWait(store.owner, pid, "transactionid", "ShareLock");
  expect((await store.owner.query(`SELECT $2::int=ANY(pg_blocking_pids($1)) AS blocked,
    EXISTS(SELECT FROM pg_locks WHERE pid=$1 AND locktype='tuple' AND relation='public.clients'::regclass) AS client,
    EXISTS(SELECT FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND granted) AS advisory`, [pid, blockerPid])).rows)
    .toEqual([{ blocked: true, client: true, advisory: true }]);
}

it.each(["commerce_destination_v2_erase", "fulfillment_erase_parcel_contacts"] as const)(
  "withholds evidence without a reverse wait during %s", async erase => {
    const f = await paidV2(), { fulfillmentRef: shipment } = await handoff(f.order);
    const before = await contactRows(store.owner, f.client);
    const holder = await store.owner.connect(), resolver = await store.owner.connect();
    let read: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN; SET LOCAL statement_timeout='8s'");
      if (erase === "commerce_destination_v2_erase") await holder.query("LOCK TABLE public.identity_privacy_erasures IN SHARE ROW EXCLUSIVE MODE");
      await holder.query("SELECT id FROM public.clients WHERE id=$1 FOR UPDATE", [f.client]);
      await resolver.query("BEGIN; SET LOCAL statement_timeout='8s'");
      const pid = await backendPid(resolver);
      read = resolve(resolver, shipment).catch((error: unknown) => error);
      await blockedOnClient(holder, pid);
      await holder.query("SAVEPOINT reverse_verifier; SET LOCAL statement_timeout='2s'");
      await busy(verify(holder, shipment, f.order));
      await holder.query("ROLLBACK TO SAVEPOINT reverse_verifier; RELEASE SAVEPOINT reverse_verifier");
      await holder.query("SAVEPOINT reverse_dispatch");
      await busy(readDispatch(holder, shipment));
      await holder.query("ROLLBACK TO SAVEPOINT reverse_dispatch");
      expect(await contactRows(store.owner, f.client)).toEqual(before);
      await holder.query(`SELECT public.${erase}($1)`, [f.client]);
      await holder.query("COMMIT");
      await unavailable(Promise.reject(await read));
      await resolver.query("ROLLBACK");
      await unavailable(verify(store.owner, shipment, f.order));
      await refusal(readDispatch(store.runtime, shipment), "not_dispatchable");
    } finally {
      await holder.query("ROLLBACK"); holder.release();
      await read; await resolver.query("ROLLBACK"); resolver.release();
    }
  },
);

it("prelocks shipment, order, client and frozen contact at the resolver's strength", async () => {
  const f = await paidV2(), { fulfillmentRef: shipment } = await handoff(f.order);
  const holder = await store.owner.connect(), verifier = await store.owner.connect();
  const rows = await contactRows(store.owner, f.client);
  try {
    for (const [relation, key, id, field] of [
      ["fulfillment_shipments", "id", shipment, "shipmentId"],
      ["commerce_orders", "id", f.order, "orderId"],
      ["clients", "id", f.client, "shipmentId"],
      ["fulfillment_parcel_contacts", "shipment_id", shipment, "shipmentId"],
    ]) {
      await holder.query("BEGIN");
      await holder.query(`SELECT FROM public.${relation} WHERE ${key}=$1 FOR UPDATE`, [id]);
      await verifier.query("BEGIN; SET LOCAL statement_timeout='2s'");
      await busy(verify(verifier, shipment, f.order), field);
      await verifier.query("ROLLBACK");
      await holder.query("ROLLBACK");
      expect(await verify(store.owner, shipment, f.order)).toEqual(f.expected);
      expect(await contactRows(store.owner, f.client)).toEqual(rows);
    }
  } finally {
    await Promise.all([holder.query("ROLLBACK"), verifier.query("ROLLBACK")]); holder.release(); verifier.release();
  }
  await unavailable(verify(store.owner, shipment, randomUUID()));
  await unavailable(journeyRpc(store.owner, "fulfillment_prelock_parcel", [randomUUID(), f.order]));
});

it("does not enter the resolver or acquire a parcel lock for an unmarked pair", async () => {
  const ctx = await destinationContext(store.owner), order = await insertDestinationOrder(store.owner, ctx);
  await pay(store, order, draftLine, true);
  const { fulfillmentRef: shipment } = await handoff(order);
  const holder = await store.owner.connect(), verifier = await store.owner.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('native-dispatch|'||$1,0))", [shipment]);
    await holder.query("SELECT id FROM public.fulfillment_shipments WHERE id=$1 FOR UPDATE", [shipment]);
    await verifier.query("BEGIN; SET LOCAL statement_timeout='2s'");
    await unavailable(verify(verifier, shipment, order));
    await verifier.query("ROLLBACK");
  } finally { await holder.query("ROLLBACK"); holder.release(); await verifier.query("ROLLBACK"); verifier.release(); }
  expect(await resolve(store.owner, shipment)).toEqual(legacyContact);
});

it("checks the guarded marker and refuses a mistyped resolver revision", async () => {
  const f = await paidV2(), { fulfillmentRef: shipment } = await handoff(f.order);
  const owner = await store.owner.connect();
  try {
    await owner.query("BEGIN; SAVEPOINT fault");
    // Inject a lost marker between the two reads. The installed paths retain the marker even on erasure.
    await owner.query(`CREATE OR REPLACE FUNCTION public.fulfillment_prelock_parcel_contact(p_shipment_id uuid,p_order_id uuid)
      RETURNS void LANGUAGE sql AS 'DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=p_order_id'`);
    await unavailable(verify(owner, shipment, f.order));
    await owner.query("ROLLBACK TO SAVEPOINT fault");
    // Isolate the postcondition from the incumbent resolver's exact frozen-byte check.
    await owner.query(`CREATE OR REPLACE FUNCTION public.fulfillment_resolve_parcel_contact(p_shipment_id uuid)
      RETURNS jsonb LANGUAGE sql AS 'SELECT ''{"schemaVersion":2,"source":"destination_binding","revision":"1"}''::jsonb'`);
    await unavailable(verify(owner, shipment, f.order));
  } finally { await owner.query("ROLLBACK"); owner.release(); }
  expect(await verify(store.owner, shipment, f.order)).toEqual(f.expected);
});

it("returns a scoped busy refusal while the installed replacement holds the predecessor", async () => {
  const f = await paidV2(), { fulfillmentRef: shipment } = await handoff(f.order);
  const holder = await store.owner.connect(), replacement = await store.runtime.connect();
  const key = `replacement:${f.order}`;
  let request: Promise<unknown> | undefined;
  const replace = async (db: PoolClient, order: string, actor: string, source: string) =>
    (await db.query("SELECT public.commerce_oms_request_replacement_shipment($1,$2,$3,$4,$5,$6,$7) AS value",
      [key, order, "lost", actor, "provider", source, {}])).rows[0]!.value;
  try {
    await holder.query("BEGIN; SET LOCAL statement_timeout='8s'");
    await holder.query("SELECT id FROM public.clients WHERE id=$1 FOR UPDATE", [f.client]);
    await replacement.query("BEGIN; SET LOCAL statement_timeout='8s'");
    const pid = await backendPid(replacement), before = await effects(f.order);
    request = replace(replacement, f.order, f.actor, "fixture-stock").catch((error: unknown) => error);
    await blockedOnClient(holder, pid);
    await holder.query("SAVEPOINT reverse_verifier; SET LOCAL statement_timeout='2s'");
    await busy(verify(holder, shipment, f.order));
    await holder.query("ROLLBACK TO SAVEPOINT reverse_verifier; RELEASE SAVEPOINT reverse_verifier");
    await holder.query("SAVEPOINT reverse_dispatch");
    await busy(readDispatch(holder, shipment));
    await holder.query("ROLLBACK TO SAVEPOINT reverse_dispatch");
    await holder.query("COMMIT");
    await refusal(Promise.reject(await request), "commerce_destination_unavailable");
    await replacement.query("ROLLBACK");
    expect(await effects(f.order)).toEqual(before);
    expect(await verify(store.owner, shipment, f.order)).toEqual(f.expected);
    expect(await readDispatch(store.runtime, shipment)).toMatchObject({ fulfillmentRef: shipment });
  } finally {
    await holder.query("ROLLBACK"); holder.release();
    await request; await replacement.query("ROLLBACK"); replacement.release();
  }

  const prepare = (id: string) => journeyRpc(store.runtime, "fulfillment_read_replacement_preparation", [id]);
  const ctx = await destinationContext(store.owner), order = await insertDestinationOrder(store.owner, ctx);
  const legacy = await pay(store, order, draftLine, true);
  await createPostgresDestinationPort(store.runtime).registerOrder({ idempotencyKey: `destination:${order}`, orderId: order,
    address: { recipientName: legacyContact.recipientName, contactPhone: legacyContact.contactPhone, line1: legacyContact.line1,
      city: legacyContact.city, postalCode: legacyContact.postalCode, country: legacyContact.country }, now: new Date().toISOString() });
  await handoff(order);
  const control = await journeyRpc<{ replacement: { fulfillmentOrderId: string } }>(store.runtime, "commerce_oms_request_replacement_shipment",
    [`replacement:${order}`, order, "lost", legacy.actor, "provider", legacy.sku, {}]);
  expect(await prepare(control.replacement.fulfillmentOrderId)).toMatchObject({
    sequenceNo: 1, contact: legacyContact, lines: [{ sku: legacy.sku, title: "Fixture", quantity: 1, lotRef: draftLine.lotNumber, expirationDate: draftLine.expiresAt }],
  });
  const marked = (await store.owner.query(`INSERT INTO public.fulfillment_shipments
    (order_id,port_key,provider_type,create_idempotency_key,sequence_no,replaces_shipment_id,replacement_reason)
    VALUES($1,$2,'3pl',$3,1,$4,'lost') RETURNING id`, [f.order, port, randomUUID(), shipment])).rows[0]!.id;
  await unavailable(prepare(marked));
});

it("frozen_dispatch_v1_bytes_unchanged", async () => {
  const first = manifest.forward.findIndex(unit => unit.file === forward);
  expect(first).toBeGreaterThanOrEqual(0);
  const prefixForwards = manifest.forward.slice(0, first);
  const prefixUnits = [manifest.baseline, ...prefixForwards];
  const root = mkdtempSync(join(tmpdir(), "parcel-contact-prefix-"));
  const container = await runPostgresContainer({ name: `parcel-prefix-${process.pid}`, password: "synthetic-conformance" });
  const db = new Pool({ connectionString: container.connectionString });
  try {
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    // Rehearse the committed predecessor SQL so slot moves and main updates select the matching inventory.
    const measurement = await db.connect();
    let objectInventorySha256: string;
    try {
      await measurement.query("BEGIN");
      for (const { file } of prefixUnits) await measurement.query(readFileSync(file, "utf8"));
      const payload = selectedCatalogProjectionPayload(await readSelectedCatalogProjection(measurement));
      objectInventorySha256 = createHash("sha256").update(payload).digest("hex");
    } finally { try { await measurement.query("ROLLBACK"); } finally { measurement.release(); } }
    const prefix = { ...manifest, forward: prefixForwards, objectInventorySha256 };
    for (const { file: path } of prefixUnits) {
      const target = join(root, path); mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, readFileSync(path));
    }
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config/platform-migration-manifest.json"), JSON.stringify(prefix));
    const runner = (source = process.cwd()) => createPostgresMigrationRunner(
      { connectionString: container.connectionString }, { root: source, poolFactory: () => db },
    );
    await runner(root).apply();
    const ctx = await destinationContext(db), order = await insertDestinationOrder(db, ctx);
    await pay({ owner: db, runtime: db }, order, draftLine, true);
    const parcel = (await handoff(order, `handoff:${order}`, db)).fulfillmentRef;
    const frozen = async () => (await db.query(`SELECT public.fulfillment_native_dispatch_read_candidate($1,'provider')::text AS command,
      (SELECT contact::text FROM public.fulfillment_parcel_contacts WHERE shipment_id=$1) AS contact,
      (SELECT product_snapshot::text FROM public.fulfillment_parcel_lines WHERE shipment_id=$1) AS line`, [parcel])).rows[0];
    const attributes = async () => (await db.query(`SELECT to_jsonb(p)-'prosrc' AS attrs FROM pg_proc p
      WHERE pronamespace='public'::regnamespace AND proname=ANY($1::text[]) ORDER BY oid`, [[
      "fulfillment_open_shipment", "fulfillment_operator_create_order", "fulfillment_resolve_parcel_contact",
      "fulfillment_capture_parcel_contact", "fulfillment_capture_order_contact_for_shipment", "fulfillment_capture_new_parcel_reservations",
    ]])).rows;
    const before = await frozen(), attrs = await attributes();
    expect(JSON.parse(before.command)).toMatchObject({ contact: legacyContact, lines: [{ lotRef: draftLine.lotNumber, expirationDate: null }] });
    expect(JSON.parse(before.line)).toEqual(draftLine);
    expect((await runner().apply()).applied.slice(0, 1)).toEqual([forward]);
    expect(await frozen()).toEqual(before);
    expect(await attributes()).toEqual(attrs);
    expect(await handoff(order, `handoff:${order}`, db)).toEqual({ fulfillmentRef: parcel, replayed: true });
    const next = await insertDestinationOrder(db, ctx);
    await pay({ owner: db, runtime: db }, next, draftLine, true);
    await journeyRpc(db, "fulfillment_route_order", [`route:${next}`, next, port]);
    expect((await db.query("SELECT metadata FROM public.fulfillment_shipments WHERE order_id=$1", [next])).rows)
      .toEqual([{ metadata: { routing: "fallback" } }]);
  } finally { try { await closePostgres(container, db); } finally { rmSync(root, { recursive: true, force: true }); } }
}, postgresSetupTimeoutMs);
