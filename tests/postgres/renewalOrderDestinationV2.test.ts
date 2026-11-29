import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPostgresDestinationPort, createPostgresDestinationPortV2 } from "@openlup/platform/commerce/server/destinations";
import { createDestinationDocumentPrivacyContributor, createPostgresPrivacyStore } from "@openlup/platform/identity";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { composeNativePrivacy } from "../../server/runtime/auth/privacyBinding.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { captureStoreJourney, journeySelection, storeJourneyResources, type JourneyInstallation } from "../helpers/storeJourney.js";
import { installAccountMutations, type AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { insertDestinationOrder, readSnapshot, reachDestinationCutoff, snapshot } from "./destinationDocumentFixture.js";
import { backendPid } from "./destinationReceiptFixture.js";
import {
  activate, bind, bookCycle, checkoutSignature, edit, insertLocalAttempt, ownerTransaction, prepareGraph,
  legacyParcelContact, paidParcelStore, parcelObligation, parcelPort, parcelPrivacyActor, payForParcel, registerName, registerSignature, seedShipment,
  stagePreparation, subject, verifyParcel, type Destination, type Subject, type Target,
} from "./renewalOrderDestinationV2.fixture.js";
import { AT, call, type Db } from "./subscriptionNativeFixture.js";

const resources = storeJourneyResources({ isolatedCluster: true });
let store: JourneyInstallation;
const catalogue = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest | null;
if (catalogue?.schemaVersion !== 3) throw new Error("Complete native catalogue required");
const manifest = catalogue;
const migration = manifest.forward.find(entry => entry.file.endsWith("_renewal_order_destination_v2.sql"));
if (!migration) throw new Error("Renewal destination migration missing");
const acquisition = manifest.forward.find(entry => entry.file.endsWith("_subscription_destination_renewal_acquisition_v2.sql"));
if (!acquisition) throw new Error("Subscription destination acquisition migration missing");
const parcelVerification = manifest.forward.find(entry => entry.file.endsWith("_fulfillment_verify_parcel_destination.sql"));
const replayGuidance = manifest.forward.find(entry => entry.file.endsWith("_commerce_destination_v2_renewal_replay_guidance.sql"));
if (!parcelVerification || !replayGuidance) throw new Error("Parcel evidence upgrade boundaries missing");

beforeAll(async () => { store = await resources.installation("renewal-destination"); }, postgresSetupTimeoutMs);
afterAll(() => resources.close(), postgresTeardownTimeoutMs);

const data = async (db: Db, sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
const unavailable = (detail = "subscriptionId") => ({
  code: "22023", message: "destination_evidence_unavailable", detail, hint: "Re-obtain evidence through the authenticated owner.",
});
const stale = (detail: string) => ({
  code: "22023", message: "destination_version_changed", detail,
  hint: "Read the current subscription destination with commerce_read_destination_v2 and a null expected binding. Rebuild the selected fiscal binding before preparing again.",
});
const invalidStoredPins = {
  code: "22023", message: "destination_binding_invalid", detail: "orderBindings",
  hint: "Send the retained evidence to the destination owner for review.",
};
const malformedRequestPins = (selected: Destination) => [
  [{ ...selected, selectionRevision: null }, "destination"],
  [{ ...selected, service: { ...selected.service, adapterRevision: "" } }, "selectedDelivery"],
] as const;

async function invariant(db: Db, f: Subject) {
  return data(db, `SELECT
    (SELECT array_agg(row_to_json(c)::text ORDER BY id) FROM public.subscription_cycles c WHERE subscription_id=$1) AS cycles,
    (SELECT array_agg(row_to_json(a)::text ORDER BY id) FROM public.subscription_delivery_alignment_cases a WHERE subscription_id=$1) AS alignment,
    (SELECT row_to_json(s)::text FROM public.subscriptions s WHERE id=$1) AS subscription,
    (SELECT array_agg(row_to_json(o)::text ORDER BY cycle_key) FROM public.subscription_cycle_occurrences o WHERE subscription_id=$1) AS occurrences,
    (SELECT array_agg(row_to_json(s)::text ORDER BY s.id) FROM public.fulfillment_shipments s
      JOIN public.commerce_orders o ON o.id=s.order_id WHERE o.client_id=$2) AS shipments,
    (SELECT array_agg(row_to_json(e)::text ORDER BY observation_event_key) FROM public.subscription_cycle_delivery_evidence e
      WHERE e.obligation_ref=$3) AS evidence,
    (SELECT array_agg(row_to_json(x)::text ORDER BY obligation_ref) FROM public.subscription_cycle_delivery_assignments x
      JOIN public.subscription_cycle_occurrences o ON o.cycle_key=x.assigned_cycle_key WHERE o.subscription_id=$1) AS obligations`,
  [f.ctx.scopeRef, f.ctx.clientId, f.origin]);
}

async function assignedInvariant(db: Db, f: Subject) {
  const state = await invariant(db, f);
  expect(state[0].obligations.map((row: string) => JSON.parse(row))).toEqual([
    { obligation_ref: f.origin, assigned_cycle_key: f.pair.cycle_key, marker_cycle_key: null,
      qualifying_actual_arrival_at: null, applied_due_at: null },
  ]);
  return state;
}

async function effects(db: Db, f: Subject) {
  return data(db, `SELECT
    (SELECT array_agg((o.xmin::text, o.*)::text ORDER BY id) FROM public.commerce_orders o WHERE client_id=$1) AS orders,
    (SELECT array_agg((b.xmin::text, b.*)::text ORDER BY b.order_id) FROM public.commerce_destination_v2_order_bindings b
      JOIN public.commerce_orders o ON o.id=b.order_id WHERE o.client_id=$1) AS destinations,
    (SELECT array_agg((p.xmin::text, p.*)::text ORDER BY preparation_id) FROM public.subscription_cycle_preparations p WHERE cycle_key=$2) AS preparations,
    (SELECT array_agg((b.xmin::text, b.*)::text ORDER BY binding_seq) FROM public.subscription_cycle_tax_bindings b WHERE cycle_key=$2) AS fiscal,
    (SELECT array_agg((i.xmin::text, i.*)::text ORDER BY i.id) FROM public.commerce_settlement_intents i
      JOIN public.commerce_orders o ON o.id=i.order_id WHERE o.client_id=$1) AS intents,
    (SELECT array_agg((a.xmin::text, a.*)::text ORDER BY a.id) FROM public.payment_provider_attempts a
      JOIN public.subscription_cycle_preparations p ON p.payment_attempt_id=a.id WHERE p.cycle_key=$2) AS attempts,
    (SELECT count(*)::int FROM public.subscription_cycle_dispatch_grants g JOIN public.subscription_cycle_preparations p
      ON p.payment_attempt_id=g.payment_attempt_id WHERE p.cycle_key=$2) AS grants,
    (SELECT count(*)::int FROM public.commerce_fulfillment_provider_commands c JOIN public.commerce_orders o
      ON o.id=c.order_id WHERE o.client_id=$1) AS commands`, [f.ctx.clientId, f.pair.cycle_key]);
}

async function expectBindRefused(db: PoolClient, f: Subject, target: Target, refusal: Record<string, string>, reason: string,
  selected: Parameters<typeof bind>[3] = f.ny) {
  const before = await effects(db, f);
  await db.query("SAVEPOINT writer_call");
  await expect(bind(db, f.ctx, target.order, selected), reason).rejects.toMatchObject(refusal);
  await db.query("ROLLBACK TO SAVEPOINT writer_call; RELEASE SAVEPOINT writer_call");
  expect(await effects(db, f), reason).toStrictEqual(before);
}

async function prepare(db: PoolClient, f: Subject, selected: Destination, cycle: string, predecessor?: Target) {
  const target = await prepareGraph(db, f, selected, cycle, predecessor);
  expect(await bind(db, f.ctx, target.order, selected)).toStrictEqual(selected.binding);
  await insertLocalAttempt(db, f, target);
  return target;
}

async function noReplacementConfirmation(db: PoolClient) {
  expect(await data(db, `SELECT calls FROM pg_stat_xact_user_functions
    WHERE schemaname='public' AND funcname='subscription_delivery_alignment_confirm_replacement'`)).toEqual([]);
}

async function waitFor(observer: Db, waiting: PoolClient, blocker: PoolClient, relation = "subscriptions") {
  const [pid, blocking] = await Promise.all([backendPid(waiting), backendPid(blocker)]);
  return async () => expect.poll(async () => (await data(observer,
    `SELECT $2::int=ANY(pg_blocking_pids($1)) AND EXISTS (
      SELECT 1 FROM pg_locks WHERE pid=$1 AND locktype='tuple' AND relation=('public.' || $3)::regclass
    ) AS blocked`, [pid, blocking, relation]))[0]?.blocked, { timeout: 4_000 }).toBe(true);
}

function catalogueAt(file: string, include: boolean) {
  const catalogue = structuredClone(manifest);
  for (const plan of [catalogue, catalogue.qualified, catalogue.qualifiedAdmin]) {
    const index = plan.forward.findIndex(entry => entry.file === file);
    expect(index).toBeGreaterThan(0);
    plan.forward.splice(index + Number(include));
  }
  return catalogue;
}

const catalogPath = "config/platform-migration-manifest.json";
async function measuredUpgrade(file: string, label: string,
  run: (store: AccountMutationsStore, replaySuffix: () => Promise<void>) => Promise<void>, landedTail?: string) {
  const immediate = catalogueAt(file, false), candidate = catalogueAt(file, true);
  const prefix = landedTail ? catalogueAt(landedTail, true) : immediate;
  await withPlatformCatalog(candidate, async upgradeRoot => {
    if (file !== manifest.qualified.forward.at(-1)?.file) {
      const measured = await installAccountMutations("bootstrap", true, `${label}-target`, upgradeRoot);
      try {
        candidate.qualified.objectInventorySha256.bootstrapMigrator.withRestore = measured.inventory;
        writeFileSync(join(upgradeRoot, catalogPath), JSON.stringify(candidate));
      } finally { await measured.close(); }
    }
    await withPlatformCatalog(prefix, async root => {
      const store = await installAccountMutations("bootstrap", true, label, root, upgradeRoot);
      try {
        if (store.installation.generation !== "qualified-v2") throw new Error("Expected restricted qualified runtime");
        prefix.qualified.objectInventorySha256.bootstrapMigrator.withRestore = store.inventory;
        writeFileSync(join(root, catalogPath), JSON.stringify(prefix));
        const runnerAt = (catalogueRoot: string) => createPostgresMigrationRunner({ connectionString: store.migrator.options.connectionString! }, {
          installation: store.installation, root: catalogueRoot, poolFactory: () => store.migrator,
        });
        expect(await runnerAt(root).apply()).toEqual({ applied: [] });
        expect(await data(store.runtime, `SELECT session_user AS login, rolsuper, rolcreaterole, rolbypassrls
          FROM pg_roles WHERE rolname=session_user`)).toEqual([{
          login: store.installation.runtimeLogin, rolsuper: false, rolcreaterole: false, rolbypassrls: false,
        }]);
        const tail = prefix.qualified.forward.at(-1)!;
        expect(await data(store.owner, "SELECT catalog_path,sha256 FROM public.platform_schema_migrations ORDER BY position DESC LIMIT 1"))
          .toEqual([{ catalog_path: tail.file, sha256: tail.sha256 }]);
        const previous = [prefix.qualified.baseline, ...prefix.qualified.forward].map(unit => unit.file);
        if (landedTail) await withPlatformCatalog(immediate, async bridgeRoot => {
          const measured = await installAccountMutations("bootstrap", true, `${label}-base`, bridgeRoot);
          try {
            immediate.qualified.objectInventorySha256.bootstrapMigrator.withRestore = measured.inventory;
            writeFileSync(join(bridgeRoot, catalogPath), JSON.stringify(immediate));
          } finally { await measured.close(); }
          const bridge = runnerAt(bridgeRoot);
          const intervening = immediate.qualified.forward.slice(prefix.qualified.forward.length).map(unit => unit.file);
          expect(await bridge.apply()).toEqual({ applied: intervening });
          expect(await bridge.apply()).toEqual({ applied: [] });
          previous.push(...intervening);
        });
        expect(await store.runner.status()).toStrictEqual({ applied: previous, pending: [file] });
        await run(store, async () => {
          const current = runnerAt(process.cwd());
          const [boundary, ...remainder] = manifest.qualified.forward.slice(immediate.qualified.forward.length).map(unit => unit.file);
          expect(boundary).toBe(file);
          expect(await current.status()).toStrictEqual({ applied: [...previous, file], pending: remainder });
          expect(await current.apply()).toStrictEqual({ applied: remainder });
          expect(await current.status()).toStrictEqual({ applied: [...previous, file, ...remainder], pending: [] });
        });
        expect(store.inventory).toBe(candidate.qualified.objectInventorySha256.bootstrapMigrator.withRestore);
      } finally { await store.close(); }
    });
  });
}

const checkoutCheck = (scopeRef: string, selected: Destination) => ({
  kind: "checkout", scopeRef, expectedSelectionRevision: selected.selectionRevision,
  expectedBinding: selected.binding, expectedService: selected.service,
} as const);
const exportDocuments = (db: Db, f: Subject) => createDestinationDocumentPrivacyContributor().export(db, {
  contactId: f.ctx.clientId, principalId: f.ctx.owner.principalRef, identity: {},
});
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8");

async function checkoutControls(store: AccountMutationsStore) {
  const acquired = await subject(store), historical = await subject(store);
  expect((await store.owner.query("DELETE FROM public.subscription_activations WHERE order_id=$1", [historical.origin])).rowCount).toBe(1);
  expect(await data(store.owner, `SELECT o.subscription_cycle_id IS NOT NULL AS cycle,
    NOT EXISTS (SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id) AS no_activation,
    public.commerce_destination_v2_valid_pins(b.selection,b.service,d.scope_ref) AS valid,
    (public.commerce_destination_v2_check_document(d,'orderId')->>'verified')::boolean AS verified
    FROM public.commerce_orders o JOIN public.commerce_destination_v2_order_bindings b ON b.order_id=o.id
    JOIN public.commerce_destination_v2_documents d USING (snapshot_ref) WHERE o.id=$1`, [historical.origin]))
    .toEqual([{ cycle: true, no_activation: true, valid: true, verified: true }]);
  const port = createPostgresDestinationPortV2(store.runtime);
  return () => Promise.all([acquired, historical].map(async f => {
    const exported = await exportDocuments(store.runtime, f);
    expect(exported).toMatchObject({ coverage: { complete: true }, data: [expect.objectContaining({
      document: expect.any(Object), orderBindings: [expect.objectContaining({ orderId: f.origin })],
    })] });
    const exact = await port.read(f.checkout, "order", f.origin, f.ny.binding);
    const mismatch = await port.read(f.checkout, "order", f.origin, { ...f.ny.binding, policyRevision: "old" });
    const registered = await port.registerOrder(f.checkout, f.origin, checkoutCheck(f.checkout.scopeRef, f.ny));
    expect(exact).toMatchObject({ binding: f.ny.binding });
    expect(mismatch).toMatchObject({ code: "destination_version_changed", field: "destination.policyRevision" });
    expect(registered).toStrictEqual(f.ny.binding);
    const sqlBytes = await data(store.runtime, `SELECT
      convert_to(public.commerce_destination_v2_export($1)::text,'UTF8') AS exported,
      convert_to(public.commerce_read_destination_v2($2,'order',$3,$4)::text,'UTF8') AS retained,
      convert_to(public.commerce_read_destination_v2($2,'order',$3,$4::jsonb || '{"policyRevision":"old"}')::text,'UTF8') AS mismatch`,
    [f.ctx.clientId, f.checkout, f.origin, f.ny.binding]);
    return [sqlBytes, encode(exported), encode(registered)];
  }));
}

it("upgrades in place with byte-identical checkout export and retained reads, including a cycle without acquisition activation", async () => {
  const predecessorRoutines = [checkoutSignature.split("(")[0]!.slice("public.".length),
    "commerce_destination_v2_check_retained", "commerce_destination_v2_export", "commerce_destination_v2_erase",
    "subscription_destination_v2_current", "subscription_destination_v2_read", "fulfillment_ensure_paid_handoff",
    "fulfillment_destination_contact_v2", "fulfillment_freeze_destination_contact_v2", "fulfillment_capture_parcel_contact",
    "fulfillment_capture_order_contact_for_shipment", "fulfillment_resolve_parcel_contact"];
  const definitions = (db: Db) => data(db, `SELECT proname::text, pg_get_functiondef(oid) AS definition, proacl, proowner, proconfig
    FROM pg_proc WHERE pronamespace='public'::regnamespace AND proname=ANY($1::text[]) ORDER BY oid`, [predecessorRoutines]);
  await measuredUpgrade(migration.file, "renewal-destination-upgrade", async (store, replaySuffix) => {
    const previous = await definitions(store.owner);
    expect(new Set(previous.map(row => row.proname))).toEqual(new Set(predecessorRoutines));
    const checkoutBytes = await checkoutControls(store);
    const before = await checkoutBytes();
    expect(await store.runner.apply()).toStrictEqual({ applied: [migration.file] });
    expect(await definitions(store.owner)).toStrictEqual(previous);
    expect(await checkoutBytes()).toStrictEqual(before);
    await replaySuffix();
    expect(await checkoutBytes(), "checkout bytes after replaying the full catalogue suffix").toStrictEqual(before);
  });
}, postgresSetupTimeoutMs);

it("upgrades shared acquisition with byte-identical checkout results and preserves installed routine attributes", async () => {
  await measuredUpgrade(acquisition.file, "acquisition-destination-upgrade", async store => {
    const routines = () => data(store.owner, `SELECT oid::regprocedure::text AS signature, proname::text AS name,
      pg_get_functiondef(oid) AS definition, proacl, proowner, provolatile, prosecdef, proconfig
      FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind IN ('f','p','w') ORDER BY signature`);
    const before = await routines();
    const checkoutBytes = await checkoutControls(store);
    const checkout = await checkoutBytes();
    expect(await store.runner.apply()).toEqual({ applied: [acquisition.file] });
    expect(await store.runner.apply()).toEqual({ applied: [] });
    const after = await routines();
    const installed = new Map(after.map(row => [row.signature, row]));
    const changed = before.filter(row => row.definition !== installed.get(row.signature)?.definition);
    expect(changed.map(row => row.name).sort()).toEqual([
      "classify_order_destination", "commerce_destination_v2_check_retained", "commerce_destination_v2_export",
      "subscription_change_shipping_destination_v2", "subscription_destination_v2_current",
      "subscription_destination_v2_current", "subscription_destination_v2_read",
    ]);
    expect(after.filter(row => !before.some(prior => prior.signature === row.signature)).map(row => row.name))
      .toEqual(["subscription_destination_v2_current_for_edit"]);
    for (const { definition, ...attributes } of before) {
      const expected = changed.some(row => row.signature === attributes.signature) ? expect.any(String) : definition;
      expect(installed.get(attributes.signature), attributes.signature).toStrictEqual({ ...attributes, definition: expected });
    }
    expect(await checkoutBytes()).toStrictEqual(checkout);
  });
}, postgresSetupTimeoutMs);

it("upgrades the landed acquisition catalogue with only owner-private parcel routines and exact unmarked parity", async () => {
  await measuredUpgrade(parcelVerification.file, "parcel-evidence-upgrade", async base => {
    const { owner, runtime } = base, actor = randomUUID();
    // The default path has its original legacy contact and issued document but no order marker.
    const unmarked = async () => {
      const f = await subject(base, false);
      await owner.query("DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1", [f.origin]);
      await payForParcel(base, f);
      const { recipientName, contactPhone, line1, city, postalCode, country } = legacyParcelContact;
      await createPostgresDestinationPort(runtime).registerOrder({ idempotencyKey: `destination:${f.origin}`, orderId: f.origin,
        address: { recipientName, contactPhone, line1, city, postalCode, country }, now: AT });
      return f;
    };
    const f = await unmarked(), order = f.origin, freshOrder = (await unmarked()).origin;
    await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Fixture operator')", [actor]);
    const key = `original:${order}`, obligation = parcelObligation(order), paid = paidParcelStore(runtime);
    const fresh = async () => {
      const effects: { entry: string; output: string; stable: Record<string, unknown> }[] = [];
      for (const entry of ["create", "route", "open", "operator", "paid"] as const) effects.push(await ownerTransaction(owner, async db => {
        const run = {
          create: () => call(db, "fulfillment_create_shipment", [key, freshOrder, parcelPort, {}]),
          route: () => call(db, "fulfillment_route_order", [key, freshOrder, parcelPort]),
          open: () => call(db, "fulfillment_open_shipment", [key, freshOrder, parcelPort, {}, AT]),
          operator: () => call(db, "fulfillment_operator_create_order", [key, freshOrder, parcelPort, actor, {}]),
          paid: () => paidParcelStore(db).ensureObligation(parcelObligation(freshOrder)),
        };
        const result: unknown = await run[entry]();
        const rows = await data(db, `SELECT s.id,s.status,s.sequence_no,s.metadata,c.contact::text AS contact,
          (SELECT array_agg(op.operation_type ORDER BY op.operation_type) FROM public.fulfillment_shipment_operations op WHERE op.shipment_id=s.id) AS operations,
          (SELECT array_agg((l.sku,l.quantity,l.product_snapshot,r.reservation_id)::text ORDER BY l.sku)
            FROM public.fulfillment_parcel_lines l JOIN public.fulfillment_parcel_line_reservations r ON r.line_id=l.id WHERE l.shipment_id=s.id) AS lines
          FROM public.fulfillment_shipments s JOIN public.fulfillment_parcel_contacts c ON c.shipment_id=s.id WHERE s.order_id=$1`, [freshOrder]);
        expect(rows).toHaveLength(1);
        const [{ id, ...stable }] = rows;
        expect(stable).toMatchObject({ contact: expect.any(String), lines: [expect.any(String)], operations: expect.arrayContaining(["shipment_created"]) });
        // Compare bytes after removing the generated parcel identifier and timestamps.
        const output = JSON.stringify(result).replaceAll(id, "<parcel>").replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/gu, "<time>");
        return { entry, output, stable };
      }, false));
      return effects;
    };
    const beforeFresh = await fresh();
    const { fulfillmentRef: shipment } = await paid.ensureObligation(obligation);
    const routines = () => data(owner, `SELECT oid::regprocedure::text AS signature, pg_get_functiondef(oid) AS body,
      proacl, proowner, prosecdef, proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND prokind IN ('f','p','w') ORDER BY signature`);
    const triggers = () => data(owner, `SELECT t.oid, pg_get_triggerdef(t.oid) AS body, tgenabled
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid WHERE c.relnamespace='public'::regnamespace ORDER BY t.oid`);
    const installed = async () => {
      const resolved = await call(owner, "fulfillment_resolve_parcel_contact", [shipment]);
      const captured = await call(runtime, "fulfillment_capture_parcel_contact", [shipment, resolved]);
      const replacement = await ownerTransaction(runtime, async db => {
        const replaced = await call(db, "commerce_oms_request_replacement_shipment", [key, order, "lost", actor, "provider", f.root.source, {}]);
        return call(db, "fulfillment_read_replacement_preparation", [replaced.replacement.fulfillmentOrderId]);
      }, false);
      expect(replacement).toMatchObject({ sequenceNo: 1, contact: resolved });
      const ledger = await ownerTransaction(runtime, async db => {
        const hash = "a".repeat(64), provider = "legacy-parity";
        const enqueued = await call(db, "commerce_fulfillment_enqueue_provider_command", [
          shipment, provider, "dispatch_create", "1", order, hash, hash, null, hash, hash, hash, 3,
        ]);
        const { claimToken, leaseExpiresAt, commandId, ...claimed } = await call(db, "commerce_fulfillment_claim_provider_commands", [provider, "dispatch_create", 1, hash, 900]);
        expect(commandId).toBe(enqueued.commandId);
        expect(leaseExpiresAt).toEqual(expect.any(String));
        const submitted = await call(db, "commerce_fulfillment_mark_command_submitting", [commandId, claimToken, claimed.claimGeneration, claimed.version, null]);
        expect(submitted).toMatchObject({ commandId, status: "submitting", version: 3, applied: true });
        return { claimed, enqueued: { ...enqueued, commandId: null }, submitted: { ...submitted, commandId: null } };
      }, false);
      const exports = await data(runtime, `SELECT public.fulfillment_export_parcel_contacts($1)::text AS parcels,
        public.commerce_destination_v2_export($1)::text AS documents`, [f.ctx.clientId]);
      const refusals = await Promise.all([
        paid.ensureObligation({ ...obligation, paidFactRef: "other-fact" }),
        call(runtime, "fulfillment_capture_parcel_contact", [order, resolved]),
        call(owner, "fulfillment_resolve_parcel_contact", [order]),
        call(runtime, "commerce_oms_request_replacement_shipment", [key, shipment, "lost", actor, "provider", f.root.source, {}]),
      ].map(run => run.catch(({ code, message, detail, hint }) => [code, message, detail, hint])));
      expect(refusals).toEqual([
        ["23505", "fulfillment_paid_handoff_key_conflict", undefined, undefined],
        ["22023", "fulfillment_parcel_contact_invalid", undefined, undefined],
        ["22023", "fulfillment_parcel_contact_missing", undefined, undefined],
        ["22023", "commerce_oms_replacement_order_not_found", undefined, undefined],
      ]);
      return { resolved, captured, replacement, ledger, exports, refusals, replay: await paid.ensureObligation(obligation),
        rows: await parcelContactBytes(owner, shipment) };
    };
    const before = await installed(), bodies = await routines(), hooks = await triggers();
    expect((await base.runner.apply()).applied.slice(0, 2)).toEqual([parcelVerification.file]);
    expect(await base.runner.apply()).toEqual({ applied: [] });
    const after = await routines();
    expect(after.filter(row => bodies.some(prior => prior.signature === row.signature))).toEqual(bodies);
    expect(after.filter(row => !bodies.some(prior => prior.signature === row.signature)).map(row => row.signature).sort()).toEqual([
      "fulfillment_prelock_parcel(uuid,uuid)", "fulfillment_prelock_parcel_contact(uuid,uuid)", "fulfillment_verify_marked_parcel_contact(uuid,uuid)",
    ]);
    expect(await triggers()).toEqual(hooks);
    expect(await fresh()).toStrictEqual(beforeFresh);
    expect(await installed()).toStrictEqual(before);
  }, replayGuidance.file);
}, postgresSetupTimeoutMs);

it("refuses cross-subscription cycle lineage with the predecessor acquisition diagnosis", async () => {
  await measuredUpgrade(acquisition.file, "contradictory-acquisition-upgrade", async store => {
    const { owner, runtime } = store, f = await subject(store), other = await subject(store);
    const target = await stagePreparation(owner, f), otherCycle = await bookCycle(owner, other);
    const read = () => data(runtime, `SELECT convert_to(
      public.commerce_read_destination_v2($1,'subscription',$2,$3)::text,'UTF8') AS bytes`,
    [f.ctx, f.ctx.scopeRef, f.ny.binding]);
    const validBytes = await read();
    expect(JSON.parse(validBytes[0].bytes.toString("utf8"))).toMatchObject({ binding: f.ny.binding });
    await owner.query("UPDATE public.commerce_orders SET subscription_cycle_id=$2 WHERE id=$1", [f.origin, otherCycle]);
    const [verified] = await data(owner, `SELECT public.commerce_destination_v2_valid_pins(b.selection,b.service,d.scope_ref) AS pins,
        public.commerce_destination_v2_check_document(d,'subscriptionId')->>'verified' AS verified,
        convert_to(public.classify_order_destination(o.id,d,'acquisition')::text,'UTF8') AS bytes
      FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
      JOIN public.subscription_activations a ON a.order_id=o.id AND a.state='active'
      JOIN public.commerce_destination_v2_order_bindings b ON b.order_id=o.id
      JOIN public.commerce_destination_v2_documents d USING (snapshot_ref)
      WHERE o.id=$1 AND a.subscription_id<>c.subscription_id AND d.purpose='checkout'`, [f.origin]);
    expect(verified).toMatchObject({ pins: true, verified: "true" });
    expect(JSON.parse(verified.bytes.toString("utf8"))).toMatchObject(sharedUnavailable);
    // The predecessor's public reader accepted these bytes; its private acquisition check refused them.
    expect(await read()).toStrictEqual(validBytes);
    const writerRefuses = () => ownerTransaction(owner, db =>
      expectBindRefused(db, f, target, unavailable(), "cross-subscription acquisition cycle"), false);
    await writerRefuses();

    expect(await store.runner.apply()).toEqual({ applied: [acquisition.file] });
    expect(await read()).toStrictEqual([{ bytes: verified.bytes }]);
    await writerRefuses();
    expect(await readSnapshot(runtime, f.checkout, f.ny.binding, f.origin, "order"))
      .toMatchObject({ code: "destination_binding_invalid", field: "orderBindings" });
  });
}, postgresSetupTimeoutMs);

it("keeps the renewal writer dormant and the destination helpers owner-only under permissive defaults", async () => {
  const { owner, runtime } = store;
  const classifier = "classify_order_destination";
  const editLookup = "subscription_destination_v2_current_for_edit";
  const signatures = [registerSignature, `public.${classifier}(uuid,public.commerce_destination_v2_documents,text)`,
    `public.${editLookup}(jsonb,uuid)`];
  const routines = [[registerName, Array<null>(6).fill(null)], [classifier, [null, null, null]], [editLookup, [null, null]]] as const;
  const census = `SELECT p.provolatile, p.prosecdef, p.proconfig, p.proowner = t.relowner AS owned,
      ARRAY(SELECT privilege_type FROM aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) WHERE grantee <> p.proowner) AS grants
    FROM pg_proc p, pg_class t WHERE p.oid=$1::regprocedure AND t.oid='public.subscription_cycle_preparations'::regclass`;
  async function checkAcl(db: Db) {
    for (const [index, signature] of signatures.entries()) {
      expect(await data(db, census, [signature])).toEqual([{ provolatile: index === 1 ? "s" : "v", prosecdef: false,
        proconfig: ["search_path=pg_catalog, pg_temp"], owned: true, grants: [] }]);
    }
  }
  await checkAcl(owner);
  for (const [name, args] of routines) await expect(call(runtime, name, [...args])).rejects.toMatchObject({ code: "42501" });
  await expect(call(owner, registerName, Array<null>(6).fill(null))).rejects.toMatchObject({
    code: "22023", message: "address_invalid_input", detail: "subscriptionId", hint: "Correct the indicated input.",
  });
  expect(await call(owner, classifier, [null, null, null])).toMatchObject({ code: "destination_binding_invalid" });
  expect(await data(owner, `SELECT p.oid::regprocedure::text FROM pg_proc p WHERE p.oid <> $1::regprocedure
    AND (strpos(lower(p.prosrc), $2) > 0 OR EXISTS (SELECT 1 FROM pg_depend d
      WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass AND d.refobjid=$1::regprocedure))`,
  [registerSignature, registerName])).toEqual([]);
  for (const root of ["server", "src", ...readdirSync("packages").map(name => `packages/${name}/src`)].filter(existsSync)) {
    for (const file of readdirSync(root, { recursive: true, encoding: "utf8" }).filter(file => /\.[cm]?[jt]sx?$/u.test(file))) {
      expect(readFileSync(`${root}/${file}`, "utf8").toLowerCase().includes(registerName), `${root}/${file}`).toBe(false);
    }
  }
  const definitions = new Map((await data(owner, `SELECT proname, string_agg(prosrc, ' ') AS body FROM pg_proc
    WHERE pronamespace='public'::regnamespace GROUP BY proname`)).map(({ proname, body }) => [proname, body]));
  const retainedRead = "commerce_destination_v2_read_retained";
  expect(await data(owner, `SELECT oid::regprocedure::text AS signature FROM pg_proc
    WHERE pronamespace='public'::regnamespace AND strpos(lower(prosrc),$1)>0 ORDER BY signature`, [classifier]))
    .toEqual([
      "commerce_destination_v2_check_retained(jsonb,commerce_destination_v2_order_bindings,text)", "commerce_destination_v2_export(uuid)",
      "commerce_destination_v2_read_retained(jsonb,text,uuid,jsonb)", "commerce_register_renewal_order_destination_v2(jsonb,uuid,uuid,uuid,jsonb,jsonb)",
      "subscription_destination_v2_current(jsonb,uuid,subscription_activations[])", "subscription_destination_v2_read(jsonb,uuid,jsonb,uuid,jsonb,boolean)",
    ].map(signature => ({ signature })));
  expect(definitions.get("subscription_change_shipping_destination_v2")).toContain(editLookup);
  expect(definitions.get(editLookup)).toContain("subscription_destination_v2_current");
  expect(definitions.get("commerce_destination_v2_export")).not.toMatch(/selection\s*->>?\s*'kind'/u);
  expect(definitions.get(registerName)).toContain(`${classifier}(p_order_id, v_document, 'prepare')`);
  expect(definitions.get(registerName)).toContain(`${classifier}(v_origin.order_id, v_document, 'acquisition')`);
  expect(definitions.get(retainedRead)).toContain(`${classifier}(v_bound.order_id, v_row, 'retained')`);
  expect(definitions.get(retainedRead)).not.toMatch(/selection\s*->>?\s*'kind'/u);
  expect(definitions.get("commerce_read_destination_v2")).toContain(retainedRead);
  await ownerTransaction(owner, async db => {
    const roles = (await data(db, `SELECT rolname::text AS role FROM pg_roles
      WHERE NOT rolsuper AND rolname !~ '^pg_' ORDER BY role`)).map(({ role }) => role as string);
    expect(roles).toEqual(expect.arrayContaining(["anon", "authenticated", "service_role", "transfer_runtime", "transfer_restore"]));
    await db.query(`DROP FUNCTION ${signatures.join(", ")};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
      CREATE FUNCTION public.destination_default_acl_control() RETURNS boolean LANGUAGE sql AS 'SELECT true'`);
    expect(await data(db, `SELECT grantee::regrole::text AS role FROM pg_proc p, aclexplode(p.proacl)
      WHERE p.oid='public.destination_default_acl_control()'::regprocedure AND grantee NOT IN (0,p.proowner) ORDER BY role`))
      .toEqual(["anon", "authenticated", "service_role"].map(role => ({ role })));
    await db.query(readFileSync(migration.file, "utf8"));
    await db.query(readFileSync(acquisition.file, "utf8"));
    await checkAcl(db);
    for (const role of roles) for (const [name, args] of routines) {
      await db.query(`SAVEPOINT permission_check; SET LOCAL ROLE ${db.escapeIdentifier(role)}`);
      await expect(call(db, name, [...args]), role).rejects.toMatchObject({ code: "42501" });
      await db.query("ROLLBACK TO SAVEPOINT permission_check; RELEASE SAVEPOINT permission_check");
    }
  }, false);
});

it("freezes checkout, inherited and direct renewal evidence through the installed paid handoff", async () => {
  const { owner, runtime } = store, f = await subject(store, false);
  const port = createPostgresDestinationPortV2(runtime);
  const checkout = await port.read(f.checkout, "snapshot", f.ny.binding.snapshotRef, f.ny.binding);
  expect(checkout).toMatchObject({ binding: f.ny.binding, document: { address: { subdivision: "NY" } },
    evidenceExpiresAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*\.\d{3}Z$/u) });
  expect(checkout).not.toHaveProperty("documentPurpose");

  expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, f.ny.binding)).toMatchObject({ binding: f.ny.binding, evidenceExpiresAt: null });
  expect(await port.recheck(f.ctx, { kind: "subscription", scopeRef: f.ctx.scopeRef, expectedSelectionRevision: f.ny.selectionRevision,
    expectedBinding: f.ny.binding, expectedService: f.ny.service })).toMatchObject({ binding: f.ny.binding });
  const booked = await bookCycle(owner, f), before = await invariant(owner, f);
  const east = await ownerTransaction(owner, async db => {
    await db.query("SET LOCAL track_functions='pl'");
    const target = await prepare(db, f, f.ny, booked);
    await noReplacementConfirmation(db);
    return target;
  });
  expect(await invariant(owner, f)).toStrictEqual(before);

  const replacing = await subject(store, false);
  const originalCycle = await bookCycle(owner, replacing);
  const original = await ownerTransaction(owner, db => prepare(db, replacing, replacing.ny, originalCycle));
  const originalRows = (await effects(owner, replacing))[0].destinations;
  const westSelection = await edit(owner, replacing.ctx, replacing.ny.selectionRevision);
  expect(await port.read(replacing.ctx, "subscription", replacing.ctx.scopeRef, null)).toMatchObject({ binding: westSelection.binding });
  expect(await port.read(replacing.ctx, "subscription", replacing.ctx.scopeRef, westSelection.binding)).toMatchObject({ evidenceExpiresAt: null });
  expect(await port.read(replacing.ctx, "snapshot", westSelection.binding.snapshotRef, westSelection.binding))
    .toMatchObject({ code: "destination_evidence_unavailable", field: "destination.snapshotRef" });
  const replacementCycle = await bookCycle(owner, replacing), beforeReplacement = await invariant(owner, replacing);
  const west = await ownerTransaction(owner, async db => {
    await db.query("SET LOCAL track_functions='pl'");
    const replacement = await prepare(db, replacing, westSelection, replacementCycle, original);
    await noReplacementConfirmation(db);
    return replacement;
  });
  expect(await invariant(owner, replacing)).toStrictEqual(beforeReplacement);
  expect((await effects(owner, replacing))[0].destinations).toEqual(expect.arrayContaining(originalRows));
  expect(await port.read(replacing.ctx, "order", original.order, replacing.ny.binding)).toStrictEqual(
    await port.read(replacing.checkout, "order", replacing.origin, replacing.ny.binding));
  await call(owner, "commerce_destination_v2_expire", [new Date(), 1000]);
  const frozen = await port.read(replacing.ctx, "order", west.order, westSelection.binding);
  expect(frozen).toMatchObject({
    binding: westSelection.binding, document: { address: { subdivision: "CA" } },
    documentPurpose: "subscription", evidenceExpiresAt: null,
  });

  const paid = paidParcelStore(runtime);
  await expect(paid.ensureObligation(parcelObligation(f.origin))).rejects.toMatchObject({
    code: "22023", message: "fulfillment_paid_obligation_requires_paid_order", detail: undefined, hint: undefined,
  });
  const checkoutBuyer = await subject(store, false);
  const checkoutEvidence = await port.read(checkoutBuyer.checkout, "order", checkoutBuyer.origin, checkoutBuyer.ny.binding);
  const parcels: {
    buyer: Subject; ctx: Subject["ctx"]; order: string; shipment: string; selected: Destination;
    contact: unknown; rows: Awaited<ReturnType<typeof parcelContactBytes>>; origin: "checkout" | "renewal";
  }[] = [];
  for (const [buyer, ctx, renewal, selected, expected, origin] of [
    [checkoutBuyer, checkoutBuyer.checkout, undefined, checkoutBuyer.ny, checkoutEvidence, "checkout"],
    [f, f.ctx, east, f.ny, checkout, "renewal"],
    [replacing, replacing.ctx, west, westSelection, frozen, "renewal"],
  ] as const) {
    const { order, item } = await payForParcel(store, buyer, renewal);
    const obligation = parcelObligation(order);
    const handoff = await paid.ensureObligation(obligation);
    const shipment = handoff.fulfillmentRef;
    expect(handoff).toEqual({ fulfillmentRef: expect.any(String), replayed: false });
    expect(await paid.ensureObligation(obligation)).toEqual({ ...handoff, replayed: true });
    expect(await paid.acknowledge({ ...obligation, fulfillmentRef: shipment })).toEqual({ acknowledged: true, replayed: false });
    await expect(paid.ensureObligation({ ...obligation, paidFactRef: "another-paid-fact" })).rejects.toMatchObject({
      code: "23505", message: "fulfillment_paid_handoff_key_conflict", detail: undefined, hint: undefined,
    });
    if (!("document" in expected)) throw new Error("Expected the original issued document");
    const { address, classificationKeys } = expected.document;
    const contact = { schemaVersion: 2, source: "destination_binding", revision: 1, binding: selected.binding,
      classificationKeys, service: selected.service, address,
      recipient: buyer === replacing ? { recipientName: "West Recipient", contactPhone: "+15550100102" }
        : { recipientName: "Sample Recipient", contactPhone: "+15550100101" } };
    expect(await data(owner, `SELECT s.sequence_no,op.operation_type,l.order_item_id,r.reservation_id,r.quantity,c.contact
      FROM public.fulfillment_shipments s JOIN public.fulfillment_shipment_operations op ON op.shipment_id=s.id
      JOIN public.fulfillment_parcel_reservation_sets rs ON rs.shipment_id=s.id AND rs.order_id=s.order_id
      JOIN public.fulfillment_parcel_lines l ON l.shipment_id=s.id JOIN public.fulfillment_parcel_line_reservations r ON r.line_id=l.id
      JOIN public.fulfillment_parcel_contacts c ON c.shipment_id=s.id WHERE s.id=$1`, [shipment])).toEqual([{
      sequence_no: 0, operation_type: "shipment_created", order_item_id: item, reservation_id: renewal ? buyer.reservation : expect.any(String),
      quantity: buyer.root.snapshot.lines[0]!.quantity, contact,
    }]);
    expect(await call(runtime, "fulfillment_capture_parcel_contact", [shipment, contact])).toEqual({ replayed: true, contact });
    expect(await verifyParcel(owner, shipment, order)).toStrictEqual(contact);
    const rows = await parcelContactBytes(owner, shipment);
    parcels.push({ buyer, ctx, order, shipment, selected, contact, rows, origin });
    for (const [kind, id] of [["order", order], ["shipment", shipment]] as const) {
      expect(await port.read(ctx, kind, id, selected.binding)).toStrictEqual(expected);
      for (const [key, value] of Object.entries({ snapshotRef: randomUUID(), destinationDigest: "0".repeat(64), policyRevision: "old" })) {
        const remedy = origin === "checkout" ? "sealed checkout evidence through the authorized order workflow, then repeat the read; never"
          : "retained preparation evidence through the authorized order workflow, then repeat the read. Never";
        expect(await port.read(ctx, kind, id, { ...selected.binding, [key]: value })).toMatchObject({
          code: "destination_version_changed", field: key === "destinationDigest" ? key : `destination.${key}`,
          fix: "Use the binding recorded for the original order.",
          recheck: `Take the order's binding from its ${remedy} reselect for a placed order.`,
        });
      }
    }
  }
  expect(await edit(owner, f.ctx, f.ny.selectionRevision)).toMatchObject({ outcome: "applied_from_next_parcel" });
  expect(await edit(owner, checkoutBuyer.ctx, checkoutBuyer.ny.selectionRevision)).toMatchObject({ outcome: "applied_from_next_parcel" });
  expect(await edit(owner, replacing.ctx, westSelection.selectionRevision, {
    ...westSelection.service, adapterRevision: "later-adapter",
  })).toMatchObject({ outcome: "applied_from_next_parcel" });
  for (const { buyer, ctx, order, shipment, selected, contact, rows, origin } of parcels) {
    expect(await call(owner, "fulfillment_resolve_parcel_contact", [shipment])).toStrictEqual(contact);
    expect(await verifyParcel(owner, shipment, order)).toStrictEqual(contact);
    expect(await parcelContactBytes(owner, shipment)).toEqual(rows);
    if (origin === "renewal") for (const drift of ["fiscal", "checkout-shaped pins"]) await ownerTransaction(owner, async db => {
      if (drift === "fiscal") expect((await driftFiscalService(db, buyer, order)).rowCount).toBe(1);
      else expect(await shapePinsAsCheckout(db, order)).toEqual([{ valid: true, verified: true }]);
      const reader = createPostgresDestinationPortV2(db);
      for (const [kind, id] of [["order", order], ["shipment", shipment]] as const) {
        expect(await reader.read(ctx, kind, id, selected.binding)).toMatchObject({
          code: "destination_binding_invalid", field: "orderBindings",
        });
      }
      for (const resolve of [() => call(db, "fulfillment_resolve_parcel_contact", [shipment]), () => verifyParcel(db, shipment, order)]) {
        await db.query("SAVEPOINT invalid_evidence");
        await expect(resolve()).rejects.toMatchObject(invalidStoredPins);
        await db.query("ROLLBACK TO SAVEPOINT invalid_evidence; RELEASE SAVEPOINT invalid_evidence");
      }
      expect(await parcelContactBytes(db, shipment)).toEqual(rows);
    }, false);
    await call(runtime, "commerce_destination_v2_erase", [ctx.clientId]);
    for (const [kind, id] of [["order", order], ["shipment", shipment]] as const) expect(await port.read(ctx, kind, id, selected.binding))
      .toMatchObject({ outcome: "refused", code: "destination_evidence_unavailable", field: `${kind}Id` });
    await expect(call(owner, "fulfillment_resolve_parcel_contact", [shipment])).rejects.toMatchObject(unavailable("shipmentId"));
    await expect(verifyParcel(owner, shipment, order)).rejects.toMatchObject(unavailable("shipmentId"));
    expect(await parcelContactBytes(owner, shipment)).toEqual(rows);
  }
});

const parcelContactBytes = (db: Db, shipment: string) => data(db, `SELECT (c.xmin::text,c.*)::text AS bytes
  FROM public.fulfillment_parcel_contacts c WHERE shipment_id=$1`, [shipment]);
const parcelBusy = { code: "55P03", message: "destination_busy", detail: "shipmentId", hint: "Retry the same scoped operation." };

it.each(["REPEATABLE READ", "SERIALIZABLE"] as const)("refuses %s before reading the marker or locking a parcel", async isolation => {
  const { owner, runtime } = store, f = await subject(store, false);
  const { order } = await payForParcel(store, f);
  const { fulfillmentRef: shipment } = await paidParcelStore(runtime).ensureObligation(parcelObligation(order));
  const [{ contact }] = await data(owner, "SELECT contact FROM public.fulfillment_parcel_contacts WHERE shipment_id=$1", [shipment]);
  const bytes = await parcelContactBytes(owner, shipment);
  const verifyCurrent = () => ownerTransaction(owner, async db => {
    await db.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
    return verifyParcel(db, shipment, order);
  });
  expect(contact).toMatchObject({ schemaVersion: 2, source: "destination_binding", revision: 1, binding: f.ny.binding });
  expect(await verifyCurrent()).toStrictEqual(contact);

  const reader = await owner.connect(), scrubber = await owner.connect();
  try {
    await reader.query(`BEGIN ISOLATION LEVEL ${isolation}; SET LOCAL statement_timeout='2s'`);
    expect(await data(reader, "SELECT id FROM public.fulfillment_shipments WHERE id=$1", [shipment])).toEqual([{ id: shipment }]);
    const pid = await backendPid(reader);
    const locks = () => data(scrubber, `SELECT to_jsonb(l) - 'waitstart' AS lock FROM pg_locks l
      WHERE pid=$1 ORDER BY (to_jsonb(l) - 'waitstart')::text`, [pid]);
    const beforeWrites = await transactionWrites(reader);
    const beforeLocks = await locks();
    await scrubber.query("BEGIN");
    await call(scrubber, "commerce_destination_v2_erase", [f.ctx.clientId]);
    await scrubber.query("COMMIT");
    for (const contested of [false, true]) {
      if (contested) {
        // A marker read would wait, and an early parcel advisory prelock would refuse as busy.
        await scrubber.query("BEGIN; LOCK TABLE public.commerce_destination_v2_order_bindings IN ACCESS EXCLUSIVE MODE");
        await scrubber.query("SELECT pg_advisory_xact_lock(hashtextextended('native-dispatch|'||$1,0))", [shipment]);
      }
      await reader.query("SAVEPOINT verify_parcel");
      await expect(verifyParcel(reader, shipment, order)).rejects.toMatchObject({
        code: "22023", message: "destination_isolation_unsupported", detail: undefined, hint: undefined,
      });
      await reader.query("ROLLBACK TO SAVEPOINT verify_parcel; RELEASE SAVEPOINT verify_parcel");
      expect(await locks()).toStrictEqual(beforeLocks);
      expect(await transactionWrites(reader)).toStrictEqual(beforeWrites);
    }
  } finally {
    await Promise.allSettled([reader.query("ROLLBACK"), scrubber.query("ROLLBACK")]);
    reader.release(); scrubber.release();
  }
  await expect(verifyCurrent()).rejects.toMatchObject(unavailable("shipmentId"));
  expect(await parcelContactBytes(owner, shipment)).toStrictEqual(bytes);
});

it.each(["create", "route", "paid", "operator"] as const)("keeps the inherited edit nonblocking against the %s opener", async entry => {
  const { owner, runtime } = store, f = await subject(store, false);
  const { order } = await payForParcel(store, f);
  const actor = randomUUID();
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Fixture operator')", [actor]);
  const opener = await runtime.connect();
  const key = `parcel:${order}`;
  let opened: Promise<unknown> | undefined;
  try {
    await opener.query("BEGIN; SET LOCAL statement_timeout='8s'");
    await ownerTransaction(owner, async holder => {
      expect(await data(holder, "SELECT 1 FROM public.subscription_destination_v2_selections WHERE subscription_id=$1", [f.ctx.scopeRef])).toEqual([]);
      await holder.query("SELECT id FROM public.clients WHERE id=$1 FOR UPDATE", [f.ctx.clientId]);
      const before = await effects(holder, f);
      const blocked = await waitFor(owner, opener, holder, "clients");
      const invoke = {
        create: () => call(opener, "fulfillment_create_shipment", [key, order, parcelPort, {}]),
        route: () => call(opener, "fulfillment_route_order", [key, order, parcelPort]),
        paid: () => paidParcelStore(opener).ensureObligation(parcelObligation(order)),
        operator: () => call(opener, "fulfillment_operator_create_order", [key, order, parcelPort, actor, {}]),
      };
      opened = invoke[entry]().catch((error: unknown) => error);
      await blocked();
      await holder.query("SET LOCAL statement_timeout='2s'");
      expect(await edit(holder, f.ctx, f.ny.selectionRevision)).toMatchObject({
        outcome: "refused", code: "destination_busy", field: "subscriptionId",
      });
      expect(await effects(holder, f)).toStrictEqual(before);
      expect(await data(holder, "SELECT 1 FROM public.subscription_destination_v2_selections WHERE subscription_id=$1", [f.ctx.scopeRef])).toEqual([]);
    });
    if (entry === "route") {
      expect(await opened).toMatchObject({ code: "22023", message: "address_invalid_input", detail: "metadata", hint: "Correct the indicated input." });
      await opener.query("ROLLBACK");
    } else {
      expect(await opened).not.toBeInstanceOf(Error);
      await opener.query("COMMIT");
    }
    expect(await data(owner, "SELECT id FROM public.fulfillment_shipments WHERE order_id=$1", [order])).toHaveLength(entry === "route" ? 0 : 1);
    expect(await edit(owner, f.ctx, f.ny.selectionRevision)).toMatchObject({ outcome: "applied_from_next_parcel" });
  } finally { await opened; await opener.query("ROLLBACK"); opener.release(); }
});

it("keeps full native erasure ahead of the resolver without waiting in reverse", async () => {
  const { owner } = store, f = await subject(store, false), actor = await parcelPrivacyActor(owner);
  const { order } = await payForParcel(store, f);
  const { fulfillmentRef: shipment } = await paidParcelStore(store.runtime).ensureObligation(parcelObligation(order));
  await owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [f.ctx.scopeRef]);
  const resolver = await owner.connect();
  let read: Promise<unknown> | undefined;
  try {
    await resolver.query("BEGIN; SET LOCAL statement_timeout='8s'");
    await ownerTransaction(owner, async holder => {
      const privacy = createPostgresPrivacyStore();
      const resolve = privacy.resolve.bind(privacy);
      privacy.resolve = async (...args) => {
        const resolved = await resolve(...args);
        const blocked = await waitFor(owner, resolver, holder, "clients");
        const rows = await parcelContactBytes(holder, shipment);
        read = call(resolver, "fulfillment_resolve_parcel_contact", [shipment]).catch((error: unknown) => error);
        await blocked();
        expect(await data(holder, `SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid()
          AND relation='public.identity_privacy_erasures'::regclass AND mode='ShareRowExclusiveLock' AND granted`)).toHaveLength(1);
        await holder.query("SAVEPOINT reverse_verifier; SET LOCAL statement_timeout='2s'");
        await expect(verifyParcel(holder, shipment, order)).rejects.toMatchObject(parcelBusy);
        await holder.query("ROLLBACK TO SAVEPOINT reverse_verifier; RELEASE SAVEPOINT reverse_verifier");
        expect(await parcelContactBytes(holder, shipment)).toEqual(rows);
        return resolved;
      };
      const { operations } = composeNativePrivacy({ store: privacy, unitOfWork: { run: work => work(holder) } });
      expect(await operations.erase(actor, { subject: { kind: "contact", contactId: f.ctx.clientId }, idempotencyKey: randomUUID() }))
        .toMatchObject({ outcome: "ERASED" });
    });
    expect(await read).toMatchObject(unavailable("shipmentId"));
    await resolver.query("ROLLBACK");
    await expect(verifyParcel(owner, shipment, order)).rejects.toMatchObject(unavailable("shipmentId"));
  } finally { await read; await resolver.query("ROLLBACK"); resolver.release(); }
});

it("preserves outstanding delivery obligations on commit and forced rollback without confirming a replacement", async () => {
  const { owner } = store, f = await subject(store), cycle = await bookCycle(owner, f);
  await seedShipment(owner, f.origin);
  const before = await effects(owner, f), delivery = await assignedInvariant(owner, f);
  await ownerTransaction(owner, async db => {
    await db.query("SET LOCAL track_functions='pl'");
    const target = await prepareGraph(db, f, f.ny, cycle);
    expect(await bind(db, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
    expect(await data(db, "SELECT 1 FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1", [target.order])).toHaveLength(1);
    expect(await data(db, "SELECT 1 FROM public.payment_provider_attempts WHERE id=$1", [target.attempt])).toEqual([]);
    expect(await invariant(db, f)).toStrictEqual(delivery);
    await noReplacementConfirmation(db);
  }, false);
  expect(await effects(owner, f)).toStrictEqual(before);
  expect(await invariant(owner, f)).toStrictEqual(delivery);
  await ownerTransaction(owner, async db => {
    await db.query("SET LOCAL track_functions='pl'");
    await prepare(db, f, f.ny, cycle);
    await noReplacementConfirmation(db);
  });
  expect(await invariant(owner, f)).toStrictEqual(delivery);
});

it("refuses stale snapshot, policy, selection and each service pin at the same payable without committing effects", async () => {
  const { owner } = store, f = await subject(store), cycle = await bookCycle(owner, f);
  const ca = await edit(owner, f.ctx, f.ny.selectionRevision);
  expect(ca.outcome).toBe("applied_from_next_parcel");
  const before = await effects(owner, f);
  const controls: [Destination, Record<string, string>][] = [
    [f.ny, stale("destination.snapshotRef")],
    [{ ...ca, binding: { ...ca.binding, policyRevision: "older" } }, stale("destination.policyRevision")],
    [{ ...ca, selectionRevision: randomUUID() }, stale("selectionRevision")],
    [{ ...ca, binding: { ...ca.binding, destinationDigest: "0".repeat(64) } },
      { code: "22023", message: "destination_digest_mismatch", detail: "destinationDigest", hint: "Replay the original document and its digest." }],
    ...Object.keys(ca.service).map((key): [Destination, Record<string, string>] =>
      [{ ...ca, service: { ...ca.service, [key]: "different" } }, stale("selectedDelivery")]),
  ];
  for (const [selected, refusal] of controls) {
    await expect(ownerTransaction(owner, async db => {
      const target = await prepareGraph(db, f, selected, cycle);
      await bind(db, f.ctx, target.order, selected);
    })).rejects.toMatchObject(refusal);
    expect(await effects(owner, f)).toStrictEqual(before);
  }
});

it("refuses a fiscal issuance with a different operation, generation or sequence, or an erased issuance, without writing", async () => {
  const { owner } = store, f = await subject(store), target = await stagePreparation(owner, f);
  const other = await subject(store), otherGeneration = randomUUID();
  await ownerTransaction(owner, async db => {
    for (const [source, generation] of [[other, f.pair.commercial_generation_id], [f, otherGeneration]] as const) {
      await db.query(`INSERT INTO public.subscription_cycle_generations
        (operation_id, commercial_generation_id, cycle_key, agreement, agreement_fingerprint, claim_token, lease_expires_at, lease_generation)
        SELECT operation_id, $3, cycle_key, agreement, agreement_fingerprint, claim_token, lease_expires_at, lease_generation
        FROM public.subscription_cycle_generations WHERE operation_id=$1 AND commercial_generation_id=$2`,
      [source.pair.operation_id, source.pair.commercial_generation_id, generation]);
    }
    const cases: [string, string, unknown[]][] = [
      ["operation", "operation_id=$2", [other.pair.operation_id]],
      ["generation", "commercial_generation_id=$2", [otherGeneration]],
      ["sequence", "binding_seq=$2", [2]],
      ["erased", "erased_at=clock_timestamp(), request_evidence=NULL", []],
    ];
    for (const [reason, change, args] of cases) {
      await db.query("SAVEPOINT issuance_fixture");
      expect((await db.query(
        `UPDATE public.subscription_cycle_tax_issuances SET ${change} WHERE hold_incarnation_id=$1`,
        [target.hold, ...args],
      )).rowCount, reason).toBe(1);
      await expectBindRefused(db, f, target, unavailable("orderId"), reason);
      await db.query("ROLLBACK TO SAVEPOINT issuance_fixture; RELEASE SAVEPOINT issuance_fixture");
    }
    expect(await bind(db, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
  });
});

it("refuses each mismatched live fiscal pin with current destination arguments and leaves rows unchanged", async () => {
  const { owner } = store, f = await subject(store), target = await stagePreparation(owner, f);
  const before = await effects(owner, f), delivery = await invariant(owner, f);
  const mismatches = {
    binding: { ...f.ny.binding, policyRevision: "other-policy" },
    selectionRevision: randomUUID(),
    service: { ...f.ny.service, adapterRevision: "other-adapter" },
  };
  await ownerTransaction(owner, async db => {
    for (const [key, value] of Object.entries(mismatches)) {
      await db.query("SAVEPOINT fiscal_fixture");
      const changed = await db.query(`UPDATE public.subscription_cycle_tax_bindings
        SET live_evidence=jsonb_set(live_evidence,ARRAY[$2::text],$3::jsonb,false) WHERE cycle_key=$1`,
      [f.pair.cycle_key, key, JSON.stringify(value)]);
      expect(changed.rowCount, key).toBe(1);
      await expectBindRefused(db, f, target, unavailable("orderId"), key);
      expect(await invariant(db, f), key).toStrictEqual(delivery);
      await db.query("ROLLBACK TO SAVEPOINT fiscal_fixture; RELEASE SAVEPOINT fiscal_fixture");
    }
    expect(await effects(db, f)).toStrictEqual(before);
    expect(await bind(db, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
  });
});

it.each(["subscriptions", "commerce_destination_v2_documents"])("checks all four deadlines after the final wait on %s", async relation => {
  const { owner } = store, f = await subject(store), target = await stagePreparation(owner, f);
  expect(await bind(owner, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
  const blocker = await owner.connect(), writer = await owner.connect();
  try {
    for (const [table, column, key, id] of [
      ["subscription_cycle_generations", "lease_expires_at", "cycle_key", f.pair.cycle_key],
      ["subscription_cycle_stock_holds", "expires_at", "hold_incarnation_id", target.hold],
      ["fulfillment_inventory_reservations", "expires_at", "id", f.reservation],
      ["subscription_cycle_tax_bindings", "expires_at", "cycle_key", f.pair.cycle_key],
    ]) {
      await blocker.query("BEGIN");
      const coordinate = relation === "subscriptions" ? ["id", f.ctx.scopeRef] : ["snapshot_ref", f.ny.binding.snapshotRef];
      await blocker.query(`SELECT 1 FROM public.${relation} WHERE ${coordinate[0]}=$1 FOR UPDATE`, [coordinate[1]]);
      await writer.query("BEGIN; SET LOCAL lock_timeout='8s'; SET LOCAL statement_timeout='10s'");
      const wait = await waitFor(owner, writer, blocker, relation);
      const deadline = `UPDATE public.${table} SET ${column}=$2 WHERE ${key}=$1 RETURNING ${column}::text AS cutoff`;
      const [{ cutoff }] = await data(owner, deadline.replace("$2", "clock_timestamp()+interval '2 seconds'"), [id]);
      const before = await effects(owner, f), delivery = await invariant(owner, f);
      const pending = bind(writer, f.ctx, target.order, f.ny).catch((error: unknown) => error);
      await wait();
      expect(await data(owner, "SELECT clock_timestamp() < $1::timestamptz AS fresh", [cutoff])).toEqual([{ fresh: true }]);
      await blocker.query("SELECT pg_sleep_until($1::timestamptz + interval '10 milliseconds')", [cutoff]);
      await blocker.query("COMMIT");
      expect(await pending).toMatchObject(unavailable("orderId"));
      await writer.query("ROLLBACK");
      expect(await effects(owner, f)).toStrictEqual(before);
      expect(await invariant(owner, f)).toStrictEqual(delivery);
      await owner.query(deadline, [id, "2099-01-01T00:00:00Z"]);
    }
  } finally {
    await Promise.all([blocker.query("ROLLBACK"), writer.query("ROLLBACK")]);
    blocker.release();
    writer.release();
  }
}, 25_000);

it("prioritizes superseded acquisition availability over malformed request pins and distinguishes malformed stored pins", async () => {
  const { owner } = store, f = await subject(store), target = await stagePreparation(owner, f);
  expect(await edit(owner, f.ctx, f.ny.selectionRevision)).toMatchObject({ outcome: "applied_from_next_parcel" });
  const before = await effects(owner, f);
  const badPins = malformedRequestPins(f.ny);
  await ownerTransaction(owner, async db => {
    await expectBindRefused(db, f, target, stale("destination.snapshotRef"), "valid prior pins");
    for (const [selected, detail] of badPins) {
      await expectBindRefused(db, f, target, {
        code: "22023", message: "destination_binding_invalid", detail,
      }, `valid prior evidence with malformed ${detail}`, selected);
    }
    for (const [pin, change] of [
      ["selection", "selection=selection-'selectionRevision'"],
      ["service", "service=service-'adapterRevision'"],
      ["corrupt document", null],
    ] as const) {
      await db.query("SAVEPOINT checkout_fixture");
      const updated = change === null
        ? await db.query("UPDATE public.commerce_destination_v2_documents SET document_digest=repeat('1',64) WHERE snapshot_ref=$1", [f.ny.binding.snapshotRef])
        : await db.query(`UPDATE public.commerce_destination_v2_order_bindings SET ${change} WHERE order_id=$1`, [f.origin]);
      expect(updated.rowCount).toBe(1);
      const read = await readSnapshot(db, f.ctx, f.ny.binding, f.ctx.scopeRef, "subscription");
      expect(read).toMatchObject({ outcome: "refused", code: "destination_evidence_unavailable", field: "subscriptionId" });
      for (const selected of [f.ny, ...badPins.map(([selected]) => selected)]) {
        await expectBindRefused(db, f, target, pin === "corrupt document" ? unavailable() : invalidStoredPins, pin, selected);
      }
      await db.query("ROLLBACK TO SAVEPOINT checkout_fixture; RELEASE SAVEPOINT checkout_fixture");
    }
    await db.query("DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1", [f.origin]);
    await expectBindRefused(db, f, target, unavailable(), "missing acquisition binding");
  }, false);
  expect(await effects(owner, f)).toStrictEqual(before);
});

const sharedUnavailable = { outcome: "refused", code: "destination_evidence_unavailable", field: "subscriptionId",
  recheck: "Repeat the authorized subscription lookup." };
async function boundRenewal(db: JourneyInstallation, kind: "inherited" | "explicit") {
  const f = await subject(db);
  const selected = kind === "explicit" ? await edit(db.owner, f.ctx, f.ny.selectionRevision) as Destination : f.ny;
  const target = await stagePreparation(db.owner, f, selected);
  expect(await bind(db.owner, f.ctx, target.order, selected)).toStrictEqual(selected.binding);
  return { f, selected, target };
}

const shapePinsAsCheckout = (db: Db, order: string) => data(db, `UPDATE public.commerce_destination_v2_order_bindings b
  SET selection=jsonb_set(jsonb_set(b.selection,'{kind}','"checkout"'),'{scopeRef}',to_jsonb(d.scope_ref))
  FROM public.commerce_destination_v2_documents d WHERE b.order_id=$1 AND d.snapshot_ref=b.snapshot_ref
  RETURNING public.commerce_destination_v2_valid_pins(b.selection,b.service,d.scope_ref) AS valid,
    (public.commerce_destination_v2_check_document(d,'orderId')->>'verified')::boolean AS verified`, [order]);

const driftFiscalService = (db: Db, f: Subject, order: string | null = null) => db.query(`UPDATE public.subscription_cycle_tax_bindings
  SET live_evidence=jsonb_set(live_evidence,'{service,adapterRevision}','"different"') WHERE cycle_key=$1
    AND ($2::uuid IS NULL OR binding_ref=(SELECT binding_ref FROM public.subscription_cycle_preparations WHERE order_id=$2))`, [f.pair.cycle_key, order]);

it.each(["inherited", "explicit"] as const)("refuses %s renewal evidence in subscription acquisition and keeps the original lineage check", async kind => {
  const { f, selected, target } = await boundRenewal(store, kind);
  await ownerTransaction(store.owner, async db => {
    await db.query("DELETE FROM public.subscription_destination_v2_selections WHERE subscription_id=$1", [f.ctx.scopeRef]);
    await db.query("UPDATE public.subscription_activations SET order_id=$1 WHERE order_id=$2", [target.order, f.origin]);
    const port = createPostgresDestinationPortV2(db);
    for (const checkoutShaped of [false, true]) {
      if (checkoutShaped) expect(await shapePinsAsCheckout(db, target.order)).toEqual([{ valid: true, verified: true }]);
      expect(await port.read(f.checkout, "order", f.origin, f.ny.binding)).toMatchObject({
        code: "destination_binding_invalid", field: "orderBindings",
      });
      expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, null)).toMatchObject(sharedUnavailable);
      expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, selected.binding)).toMatchObject(sharedUnavailable);
      expect(await port.recheck(f.ctx, { ...checkoutCheck(f.ctx.scopeRef, selected), kind: "subscription" })).toMatchObject(sharedUnavailable);
      expect(await edit(db, f.ctx, "malformed", { ...selected.service, adapterRevision: "" })).toMatchObject(sharedUnavailable);
    }
    const writes = await db.query("SELECT 1 FROM public.subscription_destination_v2_selections WHERE subscription_id=$1", [f.ctx.scopeRef]);
    expect(writes.rowCount).toBe(0);
  }, false);
});

it("keeps a direct choice ahead of a repointed origin and independently verifies acquisition in the writer", async () => {
  const { owner } = store, inherited = await subject(store), target = await stagePreparation(owner, inherited);
  const superseded = await subject(store), supersededTarget = await stagePreparation(owner, superseded);
  const direct = await edit(owner, superseded.ctx, superseded.ny.selectionRevision);
  expect(direct).toMatchObject({ outcome: "applied_from_next_parcel" });
  await ownerTransaction(owner, async db => {
    for (const [f, prepared] of [[inherited, target], [superseded, supersededTarget]] as const) {
      await db.query(`INSERT INTO public.commerce_destination_v2_order_bindings(order_id,snapshot_ref,selection,service)
        SELECT $1,snapshot_ref,selection,service FROM public.commerce_destination_v2_order_bindings WHERE order_id=$2`, [prepared.order, f.origin]);
      await db.query("UPDATE public.subscription_activations SET order_id=$1 WHERE order_id=$2", [prepared.order, f.origin]);
      expect(await shapePinsAsCheckout(db, prepared.order)).toEqual([{ valid: true, verified: true }]);
      const port = createPostgresDestinationPortV2(db);
      if (f === superseded) {
        expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, null)).toMatchObject({ binding: direct.binding });
        expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, direct.binding)).toMatchObject({ binding: direct.binding });
        expect(await port.read(f.ctx, "subscription", f.ctx.scopeRef, f.ny.binding)).toMatchObject(sharedUnavailable);
      } else {
        expect(await edit(db, f.ctx, f.ny.selectionRevision)).toMatchObject(sharedUnavailable);
      }
      for (const selected of [f.ny, ...malformedRequestPins(f.ny).map(([pins]) => pins)]) {
        expect(await call(db, "subscription_destination_v2_read", [f.ctx, f.ctx.scopeRef, selected.binding,
          selected.selectionRevision, selected.service, true])).toMatchObject(sharedUnavailable);
        await expectBindRefused(db, f, prepared, unavailable(), "checkout-shaped renewal evidence", selected);
      }
      if (f === superseded) expect(await edit(db, f.ctx, direct.selectionRevision)).toMatchObject({ outcome: "applied_from_next_parcel" });
    }

    // Owner-only rollback control: make shared read report success so the writer must issue the refusal itself.
    await db.query(`CREATE OR REPLACE FUNCTION public.subscription_destination_v2_read(p_ctx jsonb, p_id uuid, p_binding jsonb,
      p_revision uuid, p_service jsonb, p_recheck boolean) RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER
      SET search_path=pg_catalog,pg_temp AS 'SELECT jsonb_build_object(''binding'',p_binding)'`);
    const f = inherited;
    expect(await call(db, "subscription_destination_v2_read", [f.ctx, f.ctx.scopeRef, f.ny.binding, f.ny.selectionRevision, f.ny.service, true]))
      .toEqual({ binding: f.ny.binding });
    await expectBindRefused(db, f, target, unavailable(), "private acquisition guard");
  }, false);
});

const acquisitionBusy = {
  outcome: "refused", code: "destination_busy", field: "subscriptionId",
  fix: "Retry the same scoped operation.", recheck: "Roll back and retry with the same authenticated evidence.",
};

const transactionWrites = (db: Db) => data(db, `SELECT relid, n_tup_ins, n_tup_upd, n_tup_del
  FROM pg_stat_xact_user_tables ORDER BY relid`);

it("refuses a locked inherited document without consuming the edit and permits an initial direct edit", async () => {
  const { owner } = store, f = await subject(store), empty = await subject(store);
  await owner.query("DELETE FROM public.subscription_activations WHERE order_id=$1", [empty.origin]);
  expect(await edit(owner, empty.ctx, null)).toMatchObject({ outcome: "applied_from_next_parcel" });
  const key = randomUUID();
  await ownerTransaction(owner, async blocker => {
    await blocker.query("SELECT 1 FROM public.commerce_destination_v2_documents WHERE snapshot_ref=$1 FOR UPDATE", [f.ny.binding.snapshotRef]);
    await ownerTransaction(owner, async editor => {
      await editor.query("SET LOCAL statement_timeout='8s'");
      const before = await transactionWrites(editor);
      expect(await edit(editor, f.ctx, f.ny.selectionRevision, undefined, key)).toMatchObject(acquisitionBusy);
      expect(await transactionWrites(editor)).toEqual(before);
    });
  });
  expect(await edit(owner, f.ctx, f.ny.selectionRevision, undefined, key))
    .toMatchObject({ outcome: "applied_from_next_parcel", replayed: false });
});

it.each(["inherited", "explicit"] as const)("refuses checkout replay for verified %s renewal bindings after ownership and evidence checks without writes", async kind => {
  const { f, selected, target } = await boundRenewal(store, kind);
  const request = checkoutCheck(f.ctx.scopeRef, selected);
  const port = createPostgresDestinationPortV2(store.runtime);
  const before = await effects(store.owner, f);
  const checkoutReplay = (service: Destination["service"]) => call(store.runtime, "commerce_register_order_destination_v2",
    [f.checkout, f.origin, "checkout", f.checkout.scopeRef, f.ny.selectionRevision, f.ny.binding, service]);
  const checkoutOccupied = await call(store.owner, "commerce_destination_v2_refusal", ["occupied", "orderId"]);
  expect(checkoutOccupied).toMatchObject({
    code: "destination_order_binding_occupied", field: "orderId",
    recheck: "Replay with the original authenticated evidence or resolve through the order owner.",
  });
  expect(encode(await checkoutReplay(f.ny.service))).toStrictEqual(encode(f.ny.binding));
  expect(encode(await checkoutReplay({ ...f.ny.service, serviceRef: "different-service" }))).toStrictEqual(encode(checkoutOccupied));
  expect(await port.registerOrder(f.ctx, target.order, request)).toStrictEqual({
    ...checkoutOccupied, recheck: "Use the authorized subscription workflow to read the retained destination for this order.",
  });
  expect(await port.read(f.ctx, "order", target.order, selected.binding)).toMatchObject({ binding: selected.binding });
  expect(await effects(store.owner, f)).toStrictEqual(before);
  await ownerTransaction(store.owner, async db => {
    const port = createPostgresDestinationPortV2(db);
    const authorizedRows = await effects(db, f);
    const unlinked = { ...f.ctx, owner: { ...f.ctx.owner, customerOrSessionRef: randomUUID() } };
    expect(await port.registerOrder(unlinked, target.order, request)).toMatchObject({
      code: "destination_owner_unlinked", field: "owner",
    });
    const wrongScope = { ...f.ctx, scopeRef: randomUUID() };
    expect(await port.registerOrder(wrongScope, target.order, { ...request, scopeRef: wrongScope.scopeRef })).toMatchObject({
      code: "destination_evidence_unavailable", field: "orderId",
    });
    expect(await effects(db, f)).toStrictEqual(authorizedRows);
    await driftFiscalService(db, f);
    const readback = await effects(db, f);
    expect(await port.registerOrder(f.ctx, target.order, request)).toMatchObject({
      code: "destination_binding_invalid", field: "orderBindings",
    });
    expect(await effects(db, f)).toStrictEqual(readback);
  }, false);
});

it.each(["inherited", "explicit"] as const)("exports verified %s renewal pins and keeps the document when order pins are withheld", async kind => {
  const { f, selected, target } = await boundRenewal(store, kind);
  const issuedScope = kind === "inherited" ? f.checkout.scopeRef : f.ctx.scopeRef;
  const orderPin = { orderId: target.order, service: selected.service,
    selection: { kind: "subscription", scopeRef: f.ctx.scopeRef, selectionRevision: selected.selectionRevision } };
  const verified = await exportDocuments(store.runtime, f);
  expect(verified).toMatchObject({ coverage: { complete: true }, data: expect.arrayContaining([expect.objectContaining({
    snapshotRef: selected.binding.snapshotRef, scopeRef: issuedScope, document: expect.any(Object),
    orderBindings: expect.arrayContaining([orderPin]),
  })]) });

  const unbound = await snapshot(store.runtime, { ...f.checkout, scopeRef: randomUUID() });
  for (const binding of [unbound.binding, f.ny.binding]) await reachDestinationCutoff(store.owner, binding);
  await call(store.owner, "commerce_destination_v2_expire", [new Date(), 1000]);
  const row = (result: typeof verified, id: string) => {
    if (!Array.isArray(result.data)) throw new Error("Expected destination documents");
    const document = result.data.find(value => value && typeof value === "object" && "snapshotRef" in value && value.snapshotRef === id);
    if (!document || typeof document !== "object" || Array.isArray(document)) throw new Error("Expected issued snapshot");
    return document;
  };
  const afterCutoff = await exportDocuments(store.runtime, f);
  expect(afterCutoff.coverage.complete).toBe(true);
  expect(row(afterCutoff, unbound.binding.snapshotRef)).toMatchObject({ evidenceDisposition: "expired" });
  expect(row(afterCutoff, unbound.binding.snapshotRef)).not.toHaveProperty("document");
  expect(row(afterCutoff, f.ny.binding.snapshotRef)).toMatchObject({ evidenceDisposition: "available", document: expect.any(Object) });

  for (const drift of ["fiscal", "checkout-shaped pins"]) await ownerTransaction(store.owner, async db => {
    if (drift === "fiscal") expect((await driftFiscalService(db, f)).rowCount).toBe(1);
    else expect(await shapePinsAsCheckout(db, target.order)).toEqual([{ valid: true, verified: true }]);
    const withheld = await exportDocuments(db, f);
    const issued = row(withheld, selected.binding.snapshotRef);
    expect(withheld.coverage).toMatchObject({ complete: false, unavailable: [expect.stringContaining("destination owner")] });
    expect(issued).toMatchObject({ document: row(afterCutoff, selected.binding.snapshotRef).document,
      verification: { status: "failed", code: "destination_binding_invalid", field: "orderBindings" } });
    if (kind === "explicit") expect(issued).not.toHaveProperty("orderBindings");
    else expect(issued.orderBindings).toEqual([expect.objectContaining({ orderId: f.origin })]);
  }, false);
});

it("keeps checkout and renewal evidence through exact-current connected restore with owner-only helpers", async () => {
  const template = await resources.targetTemplate("subscription-destination-restore");
  const source = await template.clone("destination-acquisition-source"), target = await template.nextTarget();
  const checkout = await subject(source, false);
  const inherited = await boundRenewal(source, "inherited"), explicit = await boundRenewal(source, "explicit");
  const actor = await parcelPrivacyActor(source.owner);
  const operations = (runtime: Pool) => composeNativePrivacy({
    store: createPostgresPrivacyStore(), unitOfWork: { run: work => ownerTransaction(runtime, work) },
  }).operations;
  const exports = async (privacy: ReturnType<typeof operations>, subject: { kind: "contact"; contactId: string }) => {
    const { documents, missingContributors } = await privacy.export(actor, subject);
    expect(missingContributors).toEqual([]);
    return {
      parcels: documents.find(doc => doc.contributorId === "fulfillment-parcel-contacts"),
      destinations: documents.find(doc => doc.contributorId === "destination-documents"),
    };
  };
  const capturePaidParcel = async (f: Subject, selected: Destination, renewal?: Target) => {
    const { order } = await payForParcel(source, f, renewal);
    const { fulfillmentRef: shipment } = await paidParcelStore(source.runtime).ensureObligation(parcelObligation(order));
    const [{ contact }] = await data(source.owner, "SELECT contact FROM public.fulfillment_parcel_contacts WHERE shipment_id=$1", [shipment]);
    expect(await verifyParcel(source.owner, shipment, order)).toStrictEqual(contact);
    const subject = { kind: "contact" as const, contactId: f.ctx.clientId };
    const original = await exports(operations(source.runtime), subject);
    expect(original.parcels).toMatchObject({ coverage: { complete: true }, data: [{
      shipmentId: shipment, contact, capturedAt: expect.any(String), erasedAt: null,
    }] });
    expect(original.destinations).toMatchObject({ coverage: { complete: true }, data: expect.arrayContaining([
      expect.objectContaining({ snapshotRef: selected.binding.snapshotRef, document: expect.any(Object) }),
    ]) });
    const tombstones = (await call(source.runtime, "commerce_destination_v2_export", [f.ctx.clientId]))
      .map(({ snapshotRef, issuedAt }: { snapshotRef: string; issuedAt: string }) => ({ snapshotRef, issuedAt, evidenceDisposition: "erased" }));
    const [{ capturedAt }] = await call(source.runtime, "fulfillment_export_parcel_contacts", [f.ctx.clientId]);
    return { f, selected, renewal, order, shipment, subject, contact, original, tombstones, capturedAt };
  };
  const subjects = [await capturePaidParcel(checkout, checkout.ny)];
  for (const { f, selected, target } of [inherited, explicit]) subjects.push(await capturePaidParcel(f, selected, target));
  const capture = await captureStoreJourney(source.owner, "destination-acquisition");
  const pristine = await captureStoreJourney(target.owner, "destination-acquisition-pristine");
  expect(await restoreConnectedNativeStore({ owner: target.owner, installation: journeySelection, packet: capture, freshTarget: pristine }))
    .toMatchObject({ replayed: false, captureSha256: capture.sha256 });
  const sourcePort = createPostgresDestinationPortV2(source.runtime), restored = createPostgresDestinationPortV2(target.runtime);
  for (const { f, selected, renewal, order, shipment, subject, contact, original, tombstones, capturedAt } of subjects) {
    expect(await restored.read(f.ctx, "subscription", f.ctx.scopeRef, null))
      .toStrictEqual(await sourcePort.read(f.ctx, "subscription", f.ctx.scopeRef, null));
    expect(await restored.read(renewal ? f.ctx : f.checkout, "order", order, selected.binding)).toMatchObject({ binding: selected.binding });
    expect(await restored.registerOrder(f.checkout, f.origin, checkoutCheck(f.checkout.scopeRef, f.ny))).toStrictEqual(f.ny.binding);
    if (renewal) expect(await restored.registerOrder(f.ctx, order, checkoutCheck(f.ctx.scopeRef, selected))).toMatchObject({
      code: "destination_order_binding_occupied", field: "orderId",
    });
    expect(await exportDocuments(target.runtime, f)).toStrictEqual(await exportDocuments(source.runtime, f));
    const frozenBytes = await parcelContactBytes(target.owner, shipment);
    expect(await verifyParcel(target.owner, shipment, order)).toStrictEqual(contact);
    expect(await paidParcelStore(target.runtime).ensureObligation(parcelObligation(order))).toEqual({ fulfillmentRef: shipment, replayed: true });
    expect(await call(target.runtime, "fulfillment_capture_parcel_contact", [shipment, contact])).toEqual({ replayed: true, contact });
    const privacy = operations(target.runtime);
    expect(await exports(privacy, subject)).toStrictEqual(original);
    const fence = () => {
      const hash = "a".repeat(64);
      return call(target.runtime, "commerce_fulfillment_enqueue_provider_command", [
        shipment, "provider", "dispatch_create", "1", randomUUID(), hash, hash, null, hash, hash, hash, 3,
      ]);
    };
    const dialectRefusal = { code: "22023", message: "destination_adapter_unsupported", detail: "selectedDelivery.providerRef",
      hint: "Use the qualified native dispatch workflow for the original order." };
    await expect(fence()).rejects.toMatchObject(dialectRefusal);
    await call(target.runtime, "commerce_destination_v2_erase", [f.ctx.clientId]);
    const scrubbed = await exports(privacy, subject);
    expect(scrubbed.parcels).toStrictEqual(original.parcels);
    expect(scrubbed.destinations?.coverage).toMatchObject({ complete: true });
    expect(scrubbed.destinations?.data).toStrictEqual(tombstones);
    await expect(verifyParcel(target.owner, shipment, order)).rejects.toMatchObject(unavailable("shipmentId"));
    expect(await parcelContactBytes(target.owner, shipment)).toStrictEqual(frozenBytes);
    await expect(fence()).rejects.toMatchObject(dialectRefusal);
    await target.owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [f.ctx.scopeRef]);
    expect(await privacy.erase(actor, { subject, idempotencyKey: randomUUID() })).toMatchObject({ outcome: "ERASED" });
    const erased = await exports(privacy, subject);
    expect(erased.destinations).toStrictEqual(scrubbed.destinations);
    expect(erased.parcels).toEqual({ ...scrubbed.parcels, data: [{ shipmentId: shipment, capturedAt, contact: {}, erasedAt: expect.any(String) }] });
    expect(await data(target.owner, "SELECT selection,service FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1", [order]))
      .toEqual([{ selection: null, service: null }]);
    await expect(verifyParcel(target.owner, shipment, order)).rejects.toMatchObject(unavailable("shipmentId"));
    await expect(fence()).rejects.toMatchObject(dialectRefusal);
    expect(await data(target.owner, "SELECT 1 FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=$1", [shipment])).toEqual([]);
  }
  for (const login of [target.runtime, target.restore]) for (const [name, args] of [
    [registerName, Array<null>(6).fill(null)], ["classify_order_destination", [null, null, null]],
    ["subscription_destination_v2_current_for_edit", [null, null]],
    ["fulfillment_prelock_parcel", [null, null]], ["fulfillment_prelock_parcel_contact", [null, null]],
    ["fulfillment_verify_marked_parcel_contact", [null, null]],
  ] as const) await expect(call(login, name, [...args])).rejects.toMatchObject({ code: "42501" });
}, postgresSetupTimeoutMs);

it.each(["inherited", "explicit"])("replays the %s binding with zero writes and refuses a different incumbent", async kind => {
  const { owner } = store, f = await subject(store);
  const selected = kind === "explicit" ? await edit(owner, f.ctx, f.ny.selectionRevision) as Destination : f.ny;
  const target = await stagePreparation(owner, f, selected);
  const original = await bind(owner, f.ctx, target.order, selected);
  expect(original).toStrictEqual(selected.binding);
  const beforeReplay = await effects(owner, f);
  await ownerTransaction(owner, async db => {
    const beforeWrites = await transactionWrites(db);
    expect(await bind(db, f.ctx, target.order, selected)).toStrictEqual(original);
    expect(await transactionWrites(db)).toStrictEqual(beforeWrites);
  });
  expect(await effects(owner, f)).toStrictEqual(beforeReplay);

  await owner.query("UPDATE public.commerce_destination_v2_order_bindings SET service=$2 WHERE order_id=$1",
    [target.order, { ...selected.service, adapterRevision: "incumbent-adapter" }]);
  const occupied = await effects(owner, f);
  await expect(bind(owner, f.ctx, target.order, selected)).rejects.toMatchObject({
    code: "23505", message: "destination_order_binding_occupied", detail: "orderId",
    hint: "Resolve the existing binding without moving it.",
  });
  expect(await effects(owner, f)).toStrictEqual(occupied);
});

it("refuses a live principal mismatch on an otherwise valid preparation", async () => {
  const { owner } = store, f = await subject(store), target = await stagePreparation(owner, f);
  const wrongOwner = { ...f.ctx, owner: { ...f.ctx.owner, principalRef: randomUUID() } };
  const before = await effects(owner, f);
  await expect(bind(owner, wrongOwner, target.order, f.ny)).rejects.toMatchObject({
    code: "22023", message: "destination_owner_unlinked", detail: "owner",
    hint: "Establish authorized linkage or use authorized support.",
  });
  expect(await effects(owner, f)).toStrictEqual(before);
  expect(await bind(owner, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
});

it("checks completed erasure before missing live linkage and rejects ambiguous acquisition without preparation effects", async () => {
  const { owner, runtime } = store;
  const erased = await subject(store), erasedCycle = await bookCycle(owner, erased);
  const erasedOrder = await ownerTransaction(owner, db => prepare(db, erased, erased.ny, erasedCycle));
  await call(runtime, "commerce_destination_v2_erase", [erased.ctx.clientId]);
  expect(await data(owner, `SELECT evidence_disposition, owner_scope, scope_ref, binding, document_text, document_digest
    FROM public.commerce_destination_v2_documents WHERE snapshot_ref=$1`, [erased.ny.binding.snapshotRef]))
    .toEqual([{ evidence_disposition: "erased", owner_scope: null, scope_ref: null, binding: null, document_text: null, document_digest: null }]);
  expect(await data(owner, "SELECT selection, service FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1",
    [erasedOrder.order])).toEqual([{ selection: null, service: null }]);
  await expect(bind(owner, erased.ctx, erasedOrder.order, erased.ny)).rejects.toMatchObject(unavailable());
  const actor = randomUUID(), id = erased.ctx.clientId;
  await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,'privacy-admin@example.invalid')", [actor]);
  await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
    VALUES($1,'admin','active','legacy',now())`, [actor]);
  await owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [erased.ctx.scopeRef]);
  const { operations } = composeNativePrivacy({ store: createPostgresPrivacyStore(), unitOfWork: { run: work => ownerTransaction(runtime, work) } });
  expect(await operations.erase({ principalId: actor }, { subject: { kind: "contact", contactId: id }, idempotencyKey: randomUUID() }))
    .toMatchObject({ outcome: "ERASED" });
  const beforeErased = await effects(owner, erased);
  await expect(bind(owner, erased.ctx, erasedOrder.order, erased.ny)).rejects.toMatchObject(unavailable());
  expect(await effects(owner, erased)).toStrictEqual(beforeErased);

  const ambiguous = await subject(store), ambiguousCycle = await bookCycle(owner, ambiguous);
  await activate(owner, ambiguous.ctx, await insertDestinationOrder(owner, ambiguous.ctx));
  const beforeAmbiguous = await effects(owner, ambiguous);
  await expect(ownerTransaction(owner, async db => {
    const target = await prepareGraph(db, ambiguous, ambiguous.ny, ambiguousCycle);
    await bind(db, ambiguous.ctx, target.order, ambiguous.ny);
  })).rejects.toMatchObject(unavailable());
  expect(await effects(owner, ambiguous)).toStrictEqual(beforeAmbiguous);
});

it.each(["edit", "writer"] as const)("serializes direct writer contention on the subscription when %s wins", async winner => {
  const { owner, runtime } = store;
  const f = await subject(store), target = await stagePreparation(owner, f);
  const before = await effects(owner, f);
  const editor = await owner.connect(), writer = await owner.connect();
  try {
    const begin = "BEGIN; SET LOCAL lock_timeout='6s'; SET LOCAL statement_timeout='10s'";
    await Promise.all([editor.query(begin), writer.query(begin)]);
    if (winner === "edit") {
      const wait = await waitFor(owner, writer, editor);
      const ca = await edit(editor, f.ctx, f.ny.selectionRevision);
      expect(ca.outcome).toBe("applied_from_next_parcel");
      const handled = bind(writer, f.ctx, target.order, f.ny).catch((error: unknown) => error);
      await wait();
      await editor.query("COMMIT");
      expect(await handled).toMatchObject(stale("destination.snapshotRef"));
      await writer.query("ROLLBACK");
      expect(await effects(owner, f)).toStrictEqual(before);
      expect(await readSnapshot(runtime, f.ctx, ca.binding, f.ctx.scopeRef, "subscription"))
        .toMatchObject({ binding: ca.binding, document: { address: { subdivision: "CA" } } });
    } else {
      const wait = await waitFor(owner, editor, writer);
      expect(await bind(writer, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
      const editing = edit(editor, f.ctx, f.ny.selectionRevision).catch((error: unknown) => error);
      await wait();
      // Make the fixture's reserved operation own the next parcel while the edit is waiting.
      await writer.query("UPDATE public.subscriptions SET next_cycle_at=$2 WHERE id=$1", [f.ctx.scopeRef, AT]);
      await writer.query("COMMIT");
      expect(await editing).toMatchObject({ code: "payment_blocked", field: "subscriptionId" });
      await editor.query("COMMIT");
      expect(await readSnapshot(runtime, f.ctx, f.ny.binding, target.order, "order")).toMatchObject({ binding: f.ny.binding });
      expect(await data(owner, "SELECT 1 FROM public.subscription_destination_v2_selections WHERE subscription_id=$1",
        [f.ctx.scopeRef])).toEqual([]);
    }
  } finally {
    await Promise.all([editor.query("ROLLBACK"), writer.query("ROLLBACK")]);
    editor.release();
    writer.release();
  }
});
