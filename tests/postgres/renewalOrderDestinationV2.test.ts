import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createPostgresDestinationPort, createPostgresDestinationPortV2 } from "@openlup/platform/commerce/server/destinations";
import { createDestinationDocumentPrivacyContributor, createPostgresPrivacyStore } from "@openlup/platform/identity";
import { createNativeFulfillmentBinding, createPostgresFulfillmentDispatchComposition } from "@openlup/platform/fulfillment/native";
import type { DispatchEvidence, FulfillmentCapabilityDescriptor, FulfillmentDispatchRequest } from "@openlup/platform/fulfillment/contracts";
import type { Pool, PoolClient } from "pg";
import { afterAll, beforeAll, expect, expectTypeOf, it } from "vitest";
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from "../../scripts/platform-migration-manifest.js";
import { restoreConnectedNativeStore } from "../../server/adapters/postgres/connectedStoreRestore.js";
import { createPostgresMigrationRunner } from "../../server/adapters/postgres/migrationRunner.js";
import { composeNativePrivacy } from "../../server/runtime/auth/privacyBinding.js";
import { withPlatformCatalog } from "../helpers/issuedPlatformCatalog.js";
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from "../helpers/postgresContainer.js";
import { captureStoreJourney, journeyCensus, journeySelection, storeJourneyResources, type JourneyInstallation } from "../helpers/storeJourney.js";
import { installAccountMutations, type AccountMutationsStore } from "./customerAccountMutations.fixture.js";
import { insertDestinationOrder, readSnapshot, reachDestinationCutoff, snapshot } from "./destinationDocumentFixture.js";
import { backendPid } from "./destinationReceiptFixture.js";
import { issue, write } from "./orderMoneyV2Guards.fixture.js";
import { seedSku } from "./orderMoneyV2Storage.fixture.js";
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
const verifiedDispatch = manifest.forward.find(entry => entry.file.endsWith("_fulfillment_verified_dispatch.sql"))!;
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

const legacyMarkerHint = "Use the authorized retained destination workflow.";
const legacyUnavailable = { code: "22023", message: "commerce_destination_unavailable", hint: legacyMarkerHint };
const legacyOmsUnavailable = { ...legacyUnavailable, message: "fulfillment_contact_not_recorded" };
const legacyRegistrationUnavailable = { ...legacyUnavailable, message: "commerce_destination_registration_unavailable" };
const isolationRefusal = { code: "22023", message: "destination_isolation_unsupported" };
const shipmentView = "commerce_view_shipment_destination";
const legacyRead = "commerce_read_destination";
const omsRead = "commerce_oms_resolve_delivery_contact_v1";
const omsCorrect = "commerce_oms_update_shipping_address";
const legacyRegister = "commerce_register_order_destination";
const legacyAddress = { recipientName: "Fixture", line1: "Example Lane", city: "Example", postalCode: "00000", country: "XA" };

it("upgrades the measured legacy destination predecessor and preserves the refusal order and grants", async () => {
  const change = manifest.qualified.forward.find(entry => entry.file.endsWith("_legacy_destination_fences.sql"))!;
  expect(catalogueAt(change.file, false).qualified.forward.some(entry =>
    entry.file.endsWith("_subscription_destination_read_contention.sql"))).toBe(true);
  await measuredUpgrade(change.file, "legacy-destination-fences", async (prior, replaySuffix) => {
    const { owner, runtime, installation } = prior;
    if (installation.generation !== "qualified-v2" || !installation.restoreLogin) throw new Error("Expected qualified restore");
    const inherited = await boundRenewal(prior, "inherited"), direct = await boundRenewal(prior, "explicit");
    const checkout = await subject(prior, false);
    const actor = await parcelPrivacyActor(owner);
    await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Fixture')", [actor.principalId]);
    const acl = () => data(owner, `SELECT p.oid::regprocedure::text AS signature, p.proowner, p.proacl, p.proconfig,
      p.provolatile, p.prosecdef, has_function_privilege($2,p.oid,'EXECUTE') AS restore
      FROM pg_proc p WHERE pronamespace='public'::regnamespace AND proname=ANY($1) ORDER BY signature`,
    [[legacyRead, legacyRegister, omsRead, omsCorrect, shipmentView, "subscription_change_shipping_destination"], installation.restoreLogin]);
    const originalAcl = await acl();
    expect(originalAcl).toHaveLength(6);
    expect(originalAcl.every(row => row.prosecdef && !row.restore)).toBe(true);
    const seedLegacy = async (f: Subject, target?: Target) => {
      const { order } = await payForParcel(prior, f, target);
      const [marker] = await data(owner, `DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1
        RETURNING snapshot_ref,selection,service`, [order]);
      const mark = (orderId = order) => owner.query("INSERT INTO public.commerce_destination_v2_order_bindings VALUES($1,$2,$3,$4)",
        [orderId, marker.snapshot_ref, marker.selection, marker.service]);
      const registerArgs = [`register:${order}`, order, legacyAddress, AT];
      const destination = target ? (await data(owner, `INSERT INTO public.commerce_destinations(client_id,address)
        VALUES($1,$2) RETURNING id AS "destinationId"`, [f.ctx.clientId, legacyAddress]))[0]
        : await call(runtime, legacyRegister, registerArgs);
      if (target) await owner.query("INSERT INTO public.commerce_destination_bindings(order_id,destination_id) VALUES($1,$2)",
        [order, destination.destinationId]);
      const correct = [`correct:${order}`, order, { ...legacyAddress, contactPhone: "+00001", contactEmail: "fixture@example.invalid" }, actor.principalId];
      await call(runtime, omsCorrect, correct);
      const shipment = await seedShipment(owner, order);
      await owner.query("INSERT INTO public.fulfillment_parcel_contacts(shipment_id,client_id,contact) VALUES($1,$2,$3)",
        [shipment, f.ctx.clientId, legacyParcelContact]);
      const replay = [`parcel:${order}`, ...correct.slice(1)];
      expect(await call(runtime, omsCorrect, replay)).toMatchObject({ scope: "parcel", replayed: false });
      expect(await call(runtime, legacyRead, ["shipment", shipment])).toMatchObject({ destinationId: destination.destinationId });
      await owner.query("INSERT INTO public.fulfillment_dispatch_contexts(shipment_id,contact_revision,provider_ref) VALUES($1,$2,'fixture')",
        [shipment, { schemaVersion: 1, source: "fixture", revision: 1 }]);
      return { f, target, order, mark, shipment, correct, replay, registerArgs, destinationId: destination.destinationId };
    };
    const cases = [await seedLegacy(checkout), await seedLegacy(inherited.f, inherited.target), await seedLegacy(direct.f, direct.target)];
    const [first, other] = cases;
    const vacant = await insertDestinationOrder(owner, first.f.checkout), empty = await seedShipment(owner, vacant);
    const wrongOwner = await seedShipment(owner, await insertDestinationOrder(owner, first.f.checkout));
    await owner.query("INSERT INTO public.commerce_destination_bindings(shipment_id,destination_id) VALUES($1,$2)",
      [wrongOwner, other.destinationId]);
    const testCalls = [
      { name: shipmentView, args: [null], added: 0 },
      { name: shipmentView, args: [randomUUID()], added: 0 },
      { name: shipmentView, args: [wrongOwner], added: 1 },
      { name: shipmentView, args: [empty], added: 1 },
      { name: shipmentView, args: [first.shipment], added: 1 },
      { name: omsRead, args: [vacant], added: 1 },
      { name: legacyRead, args: ["shipment", wrongOwner], added: 0 },
      { name: legacyRead, args: ["order", vacant], added: 0 },
      { name: legacyRead, args: ["shipment", empty], added: 0 },
      { name: legacyRegister, args: [first.registerArgs[0], first.order, {}, AT], added: 0 },
      { name: legacyRegister, args: [randomUUID(), other.order, legacyAddress, AT], added: 0 },
      { name: legacyRegister, args: [randomUUID(), vacant, {}, AT], added: 0 },
      { name: omsCorrect, args: [first.replay[0], first.order, { ...first.correct[2] as object, city: "Conflict" }, actor.principalId], added: 0 },
      { name: omsRead, args: [first.order], added: 1 },
      { name: omsCorrect, args: first.replay, added: 1 },
      { name: legacyRead, args: ["order", first.order], added: 1 },
      { name: legacyRead, args: ["shipment", first.shipment], added: 1 },
      { name: legacyRead, args: ["subscription", checkout.ctx.scopeRef], added: 1 },
      { name: legacyRegister, args: first.registerArgs, added: 1 },
    ];
    const scanCount = async (db: Db) => Number((await data(db, `SELECT
      pg_stat_get_xact_numscans('public.commerce_destination_v2_order_bindings'::regclass) + coalesce(sum(pg_stat_get_xact_numscans(indexrelid)),0) AS scans
      FROM pg_index WHERE indrelid='public.commerce_destination_v2_order_bindings'::regclass`))[0].scans);
    const observe = async (db: PoolClient, { name, args }: Pick<(typeof testCalls)[number], "name" | "args">) => {
      const scans = await scanCount(db);
      await db.query("SAVEPOINT observe");
      const sql = `SELECT public.${name}(${args.map((_, index) => `$${index + 1}`).join(",")})::text AS value`;
      const outcome = await data(db, sql, args).catch(async (error: { code: string; message: string; detail?: string; hint?: string }) => {
        await db.query("ROLLBACK TO observe");
        return [{ code: error.code, message: error.message, detail: error.detail, hint: error.hint }];
      });
      return { outcome, scans: await scanCount(db) - scans };
    };
    const installed = (invocation: (typeof testCalls)[number]) => ownerTransaction(runtime, db => observe(db, invocation), false);
    const frozenRead = (ref: string | null) => ownerTransaction(owner, async db => {
      const { order, shipment, f } = cases[2];
      await db.query("DELETE FROM public.commerce_destination_bindings WHERE order_id=$1 OR shipment_id=$2", [order, shipment]);
      if (ref !== null) {
        await db.query(`UPDATE public.subscription_cycles SET renewal_operation_id=$2,renewal_operation_fingerprint=$3
          WHERE id=(SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1)`,
        [order, f.root.operation, f.root.fingerprint]);
        await db.query(`UPDATE public.subscription_renewal_operations SET
          cycle_snapshot=jsonb_set(cycle_snapshot,'{orderSnapshot}',jsonb_build_object('shippingAddressRef',$2::text)) WHERE id=$1`,
        [f.root.operation, ref]);
      }
      await db.query("SET LOCAL ROLE service_role");
      return observe(db, { name: shipmentView, args: [shipment] });
    }, false);
    const baseline: Awaited<ReturnType<typeof observe>>[] = [];
    for (const invocation of testCalls) baseline.push(await installed(invocation));
    const frozenCases = [["invalid", "commerce_destination_frozen_ref_invalid"], [first.destinationId, "commerce_destination_owner_mismatch"],
      [randomUUID(), "commerce_destination_owner_mismatch"], [null, "commerce_destination_owner_mismatch"]] as const;
    const frozenBaseline: Awaited<ReturnType<typeof frozenRead>>[] = [];
    for (const [ref, message] of frozenCases) {
      const result = await frozenRead(ref);
      expect(result).toMatchObject({ outcome: [{ code: "22023", message }], scans: 0 });
      frozenBaseline.push(result);
    }
    expect(baseline.map(row => row.scans)).toEqual(testCalls.map(() => 0));
    expect(baseline.slice(0, 4).map(row => row.outcome[0].message)).toEqual([
      "commerce_destination_invalid_scope", "commerce_destination_parent_missing",
      "commerce_destination_owner_mismatch", "commerce_destination_unavailable",
    ]);
    expect(await prior.runner.apply()).toEqual({ applied: [change.file] });
    await replaySuffix();
    expect(await acl()).toEqual(originalAcl);
    for (const [index, invocation] of testCalls.entries()) {
      expect(await installed(invocation), JSON.stringify(invocation)).toEqual({ ...baseline[index], scans: invocation.added });
    }
    for (const [index, [ref]] of frozenCases.entries()) {
      expect(await frozenRead(ref)).toEqual({ ...frozenBaseline[index], scans: 1 });
    }
    await ownerTransaction(runtime, async db => {
      await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
      expect(await call(db, shipmentView, [first.shipment])).toMatchObject({ pinned: true });
      expect(await call(db, legacyRead, ["shipment", first.shipment])).toMatchObject({ destinationId: first.destinationId });
      await db.query("SAVEPOINT isolation");
      await expect(call(db, legacyRegister, first.registerArgs)).rejects.toMatchObject(isolationRefusal);
      await db.query("ROLLBACK TO isolation");
      await expect(call(db, omsCorrect, [randomUUID(), ...first.correct.slice(1), { _deliveryContactExpectedRevision: 999 }]))
        .rejects.toMatchObject(isolationRefusal);
    }, false);
    for (const { f, target, order, mark, shipment, correct, replay, registerArgs } of cases) {
      await mark();
      const effectBytes = () => data(owner, `SELECT
        (SELECT array_agg(to_jsonb(b)::text ORDER BY destination_id) FROM public.commerce_destination_bindings b WHERE order_id=$1 OR shipment_id=$2) AS bindings,
        (SELECT to_jsonb(c)::text FROM public.fulfillment_order_contacts c WHERE order_id=$1) AS override,
        (SELECT to_jsonb(c)::text FROM public.fulfillment_parcel_contacts c WHERE shipment_id=$2) AS parcel,
        (SELECT to_jsonb(c)::text FROM public.fulfillment_dispatch_contexts c WHERE shipment_id=$2) AS dispatch,
        (SELECT array_agg(to_jsonb(r)::text ORDER BY idempotency_key) FROM public.fulfillment_contact_correction_receipts r WHERE order_id=$1) AS receipts,
        (SELECT array_agg(to_jsonb(o)::text ORDER BY id) FROM public.commerce_order_operations o WHERE order_id=$1) AS operations,
        (SELECT array_agg(to_jsonb(d)::text ORDER BY id) FROM public.commerce_destinations d WHERE client_id=$3) AS destinations`,
      [order, shipment, f.ctx.clientId]);
      const assertFenced = async (erased: boolean) => {
        const before = await effectBytes(), oms = erased ? { code: "55000", message: "fulfillment_contact_erased" } : legacyOmsUnavailable;
        for (const [name, args, refusal] of [
          [omsRead, [order], oms],
          [omsCorrect, [randomUUID(), ...correct.slice(1)], oms],
          [omsCorrect, replay, oms],
          [shipmentView, [shipment], legacyUnavailable],
          [legacyRead, ["shipment", shipment], legacyUnavailable],
          [legacyRead, ["order", order], legacyUnavailable],
          [legacyRegister, [randomUUID(), ...registerArgs.slice(1)], target
            ? { code: "22023", message: "commerce_destination_registration_unavailable", hint: undefined } : legacyRegistrationUnavailable],
          ...(!target ? [[legacyRegister, registerArgs, legacyRegistrationUnavailable],
            [legacyRead, ["subscription", f.ctx.scopeRef], legacyUnavailable]] as const : []),
        ] as const) {
          await expect(call(runtime, name, [...args])).rejects.toMatchObject(refusal);
        }
        expect(await effectBytes()).toEqual(before);
      };
      await assertFenced(false);
      await call(runtime, "commerce_destination_v2_erase", [f.ctx.clientId]);
      await assertFenced(false);
      await call(runtime, "fulfillment_erase_parcel_contacts", [f.ctx.clientId]);
      await assertFenced(true);
    }
    await first.mark(vacant);
    await expect(call(runtime, omsRead, [vacant])).rejects.toMatchObject(legacyOmsUnavailable);
  });
}, postgresSetupTimeoutMs);

it("upgrades the measured money catalogue and seals only verified checkout lineage", async () => {
  const forward = manifest.qualified.forward.find(entry => entry.file.endsWith("_checkout_money_seal_and_expired_recovery.sql"))!;
  const prefix = catalogueAt(forward.file, false).qualified.forward;
  expect(prefix.map(entry => entry.file)).toEqual(expect.arrayContaining([verifiedDispatch.file,
    expect.stringMatching(/20261129160019_catalog_price_readiness_v2\.sql$/u)]));
  await measuredUpgrade(forward.file, "checkout-money-seal", async (prior, replaySuffix) => {
    const sku = await seedSku(prior.owner), buyer = await subject(prior, false);
    const checkout = await issue(prior, sku, true);
    const { id } = await ownerTransaction(prior.owner, db => write(db, checkout, sku));
    const moneyBytes = () => data(prior.owner, "SELECT public.commerce_order_money_v2_live_body($1)::text AS bytes", [id]);
    const before = await moneyBytes();
    const cases = [await issue(prior, sku, true, undefined, { context: buyer.checkout }),
      await issue(prior, sku, true, undefined, { context: buyer.ctx })];
    const memo = await issue(prior, sku, true, undefined, { context: buyer.checkout });
    const ids = cases.map(() => randomUUID()), memoId = randomUUID();
    const attach = (db: PoolClient, order: string, cycle: string) =>
      db.query("UPDATE public.commerce_orders SET subscription_cycle_id=$2 WHERE id=$1", [order, cycle]);
    const renewal = (index: number, flush: boolean) => ownerTransaction(prior.owner, async db => {
      const evidence = cases[index]!, order = ids[index]!, cycle = await bookCycle(db, buyer);
      if (index === 1) await db.query("UPDATE public.commerce_destination_v2_documents SET purpose=NULL WHERE snapshot_ref=$1",
        [evidence.quote.destination.snapshotRef]);
      await write(db, evidence, sku, { orderId: order, beforeSnapshot: () => attach(db, order, cycle) });
      const target = await prepareGraph(db, buyer, { binding: evidence.quote.destination,
        selectionRevision: evidence.selection.selectionRevision, service: evidence.service }, cycle, undefined, order);
      await insertLocalAttempt(db, buyer, target);
      expect(await data(db, `SELECT s.cycle_binding_ref AS cycle,
        public.commerce_destination_v2_valid_pins(b.selection,b.service,d.scope_ref) AS pins,
        public.commerce_destination_v2_verified_document(d)->>'verified' AS verified,
        public.classify_order_destination(b.order_id,d,'prepare') AS lineage
        FROM public.commerce_order_tax_snapshots s JOIN public.commerce_destination_v2_order_bindings b USING(order_id)
        JOIN public.commerce_destination_v2_documents d USING(snapshot_ref) WHERE s.order_id=$1`, [order]))
        .toEqual([{ cycle: null, pins: true, verified: "true",
          lineage: { document_issuer: index === 0 ? "checkout" : "subscription", binding_origin: "renewal" } }]);
      if (flush) await db.query("SET CONSTRAINTS trg_commerce_orders_line_sum IMMEDIATE; SET CONSTRAINTS ALL IMMEDIATE");
    }, !flush);
    const drift = (lineage: "cycle" | "activation" | "preparation") => ownerTransaction(prior.owner, async db => {
      const cycle = await bookCycle(db, buyer);
      await db.query("DELETE FROM public.subscription_activations WHERE order_id=$1", [buyer.origin]);
      await write(db, memo, sku, { orderId: memoId, beforeSnapshot: () => attach(db, memoId, cycle) });
      await db.query("SET CONSTRAINTS trg_commerce_orders_line_sum IMMEDIATE");
      // Only external lineage changes. The already-queued item assertion sees it later.
      if (lineage === "cycle") await db.query("UPDATE public.subscription_cycles SET renewal_operation_id=$2 WHERE id=$1",
        [cycle, buyer.root.operation]);
      if (lineage === "activation") await activate(db, buyer.ctx, buyer.origin);
      if (lineage === "preparation") {
        const target = await prepareGraph(db, buyer, { binding: memo.quote.destination,
          selectionRevision: memo.selection.selectionRevision, service: memo.service }, cycle, undefined, memoId);
        await insertLocalAttempt(db, buyer, target);
      }
      await db.query("SET CONSTRAINTS trg_commerce_order_items_line_sum IMMEDIATE");
    }, false);
    for (const index of cases.keys()) {
      // Use the predecessor's installed assertion with the same graph as the candidate.
      await renewal(index, true);
    }
    const dependencies = ["cycle", "activation", "preparation"] as const;
    for (const lineage of dependencies) await drift(lineage);
    expect(await prior.runner.apply()).toEqual({ applied: [forward.file] });
    await replaySuffix();
    const refusal = { code: "23514", message: "commerce_order_money_v2_mismatch", column: "/taxEvidence",
      hint: "Recover the original accepted evidence through its owner and retry with its original binding." };
    for (const index of cases.keys()) for (const flush of [true, false]) {
      await expect(renewal(index, flush)).rejects.toMatchObject(refusal);
    }
    for (const lineage of dependencies) await expect(drift(lineage)).rejects.toMatchObject(refusal);
    expect(await data(prior.owner, "SELECT id FROM public.commerce_orders WHERE id=ANY($1::uuid[])", [[...ids, memoId]])).toEqual([]);
    expect(await moneyBytes()).toEqual(before);
  });
}, postgresSetupTimeoutMs);

it("upgrades the measured acquisition-read predecessor with identical uncontended bytes and calls", async () => {
  const change = manifest.qualified.forward.find(entry => entry.file.endsWith("_subscription_destination_read_contention.sql"))!;
  expect(catalogueAt(change.file, false).qualified.forward.some(entry =>
    entry.file.endsWith("_checkout_money_seal_and_expired_recovery.sql"))).toBe(true);
  await measuredUpgrade(change.file, "subscription-destination-read-contention", async (prior, replaySuffix) => {
    const { owner, runtime, installation } = prior;
    if (installation.generation !== "qualified-v2" || !installation.restoreLogin) throw new Error("Expected a with-restore qualified store");
    const inherited = await subject(prior, false), superseded = await subject(prior, false);
    const direct = await edit(owner, superseded.ctx, superseded.ny.selectionRevision) as Destination;
    expect(direct.binding).toBeDefined();
    const routine = "public.subscription_destination_v2_read";
    const signature = `${routine}(jsonb,uuid,jsonb,uuid,jsonb,boolean)`;
    const attrs = () => data(owner, `SELECT oid, proowner, proacl, proconfig, provolatile, prosecdef FROM pg_proc
      WHERE oid=$1::regprocedure`, [signature]);
    const acl = await attrs();
    expect(acl).toEqual([expect.objectContaining({ provolatile: "v", prosecdef: false, proconfig: ["search_path=pg_catalog, pg_temp"] })]);
    const missingSnapshot = randomUUID();
    const observe = async () => {
      const reader = await runtime.connect();
      try {
        await reader.query("BEGIN");
        const beforeWrites = await transactionWrites(reader);
        const trace: unknown[] = [];
        const port = createPostgresDestinationPortV2({ async query(sql, values) {
          const { rows } = await reader.query<{ result: string }>({
            text: sql, values, types: { getTypeParser: () => (value: string) => value },
          });
          trace.push({ sql, values, rows: rows.map(row => Buffer.from(row.result, "utf8")) });
          return { rows: rows.map(row => ({ result: JSON.parse(row.result) })) };
        } });
        const recheck = (f: Subject, pins: Destination) => port.recheck(f.ctx, {
          kind: "subscription", scopeRef: f.ctx.scopeRef, expectedBinding: pins.binding,
          expectedSelectionRevision: pins.selectionRevision, expectedService: pins.service,
        });
        const { ctx, checkout, origin, ny } = inherited;
        const outcomes = [
          await port.read(ctx, "subscription", ctx.scopeRef, null),
          await port.read(ctx, "subscription", ctx.scopeRef, ny.binding),
          await recheck(inherited, ny),
          await port.read(superseded.ctx, "subscription", superseded.ctx.scopeRef, null),
          await recheck(superseded, direct),
          await port.read(superseded.ctx, "subscription", superseded.ctx.scopeRef, superseded.ny.binding),
          await recheck(superseded, { ...superseded.ny, binding: { ...superseded.ny.binding, destinationDigest: "f".repeat(64) } }),
          await port.read(ctx, "subscription", ctx.scopeRef, { ...ny.binding, snapshotRef: missingSnapshot }),
          await port.read(checkout, "order", origin, ny.binding),
          await port.read(checkout, "snapshot", ny.binding.snapshotRef, ny.binding),
        ];
        expect(outcomes).toMatchObject([
          { binding: ny.binding }, { document: expect.any(Object) }, { binding: ny.binding },
          { binding: direct.binding }, { binding: direct.binding },
          { code: "destination_version_changed", field: "destination.snapshotRef" },
          { code: "destination_digest_mismatch", field: "destinationDigest" },
          { code: "destination_evidence_unavailable", field: "subscriptionId" },
          { binding: ny.binding }, { binding: ny.binding },
        ]);
        expect(await transactionWrites(reader)).toStrictEqual(beforeWrites);
        await reader.query("COMMIT");
        return { trace, outcomes };
      } finally {
        try { await reader.query("ROLLBACK"); }
        finally { reader.release(); }
      }
    };
    const rows = await journeyCensus(owner), before = await observe();
    expect(await prior.runner.apply()).toStrictEqual({ applied: [change.file] });
    expect(await prior.runner.apply()).toStrictEqual({ applied: [] });
    expect(await attrs()).toStrictEqual(acl);
    expect(await observe()).toStrictEqual(before);
    expect(await journeyCensus(owner)).toStrictEqual(rows);
    await expect(runtime.query(`SELECT ${routine}(NULL,NULL,NULL,NULL,NULL,false)`)).rejects.toMatchObject({ code: "42501" });
    expect(await data(owner, "SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [installation.restoreLogin, signature]))
      .toEqual([{ allowed: false }]);
    expect(await data(owner, `SELECT proname FROM pg_proc WHERE pronamespace='public'::regnamespace
      AND strpos(prosrc, $1)>0 ORDER BY proname`, [routine])).toEqual([
      { proname: "commerce_read_destination_v2" }, { proname: "commerce_recheck_destination_v2" }, { proname: registerName },
    ]);
    await replaySuffix();
    expect(await observe()).toStrictEqual(before);
  });
}, postgresSetupTimeoutMs);

it("preserves the recovery and renewal grant boundaries on the qualified store", async () => {
  const { owner, runtime } = store;
  const guard = "public.commerce_expired_recovery_runtime_eligible(uuid,uuid)";
  const acl = async (db: Db, signature: string) => (await data(db, `SELECT p.proowner=t.relowner AS owner,
    ARRAY(SELECT r.rolname::text FROM aclexplode(p.proacl) a LEFT JOIN pg_roles r ON r.oid=a.grantee
      WHERE a.grantee<>p.proowner ORDER BY r.rolname) AS roles,
    EXISTS(SELECT FROM aclexplode(p.proacl) WHERE grantee<>p.proowner AND is_grantable) AS delegated
    FROM pg_proc p, pg_class t WHERE p.oid=$1::regprocedure AND t.oid='public.commerce_orders'::regclass`, [signature]))[0];
  const privateRoutines = [registerSignature, "public.subscriptions__allocate_renewal_occurrence(uuid,uuid,text,jsonb)",
    "public.subscriptions__create_renewal_v3_root(uuid,uuid,uuid,uuid,integer,text,text,text,integer)"];
  for (const signature of privateRoutines) {
    expect(await acl(owner, signature)).toEqual({ owner: true, roles: [], delegated: false });
    expect(await data(runtime, "SELECT has_function_privilege($1,'EXECUTE') AS allowed", [signature])).toEqual([{ allowed: false }]);
    expect(await data(owner, `SELECT p.proname FROM pg_proc p WHERE p.pronamespace='public'::regnamespace
      AND p.oid<>$1::regprocedure AND strpos(p.prosrc,$2)>0`, [signature, signature.match(/^public\.(\w+)\(/u)![1]])).toEqual([]);
  }
  for (const [signature, roleNames] of [
    [guard, ["service_role"]],
    ["public.commerce_prepare_expired_checkout_recovery(text,uuid,uuid,bigint,timestamptz)", ["service_role"]],
    ["public.commerce_order_money_v2_assert(uuid,boolean,boolean,jsonb,jsonb)", ["authenticated", "service_role"]],
  ] as const) {
    expect(await acl(owner, signature)).toEqual({ owner: true, roles: roleNames, delegated: false });
    expect(await data(owner, "SELECT has_function_privilege('transfer_restore',$1,'EXECUTE') AS allowed", [signature]))
      .toEqual([{ allowed: false }]);
  }
  expect(await call(runtime, "commerce_expired_recovery_runtime_eligible", [randomUUID(), randomUUID()])).toBeNull();
  await expect(runtime.query("SELECT * FROM public.commerce_destination_v2_order_bindings")).rejects.toMatchObject({ code: "42501" });
  const migration = manifest.forward.find(unit => unit.file.endsWith("_checkout_money_seal_and_expired_recovery.sql"))!;
  const definition = readFileSync(migration.file, "utf8").split("-- The runtime calls")[1]!.split("CREATE FUNCTION")[1]!;
  await ownerTransaction(owner, async db => {
    await db.query(`DROP FUNCTION ${guard}; ALTER DEFAULT PRIVILEGES IN SCHEMA public
      GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role WITH GRANT OPTION`);
    await db.query(`CREATE FUNCTION${definition}`);
    expect(await acl(db, guard)).toEqual({ owner: true, roles: ["service_role"], delegated: false });
  }, false);
});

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
      "commerce_destination_v2_read_retained(jsonb,text,uuid,jsonb)", "commerce_order_money_v2_assert(uuid,boolean,boolean,jsonb,jsonb)",
      "commerce_register_renewal_order_destination_v2(jsonb,uuid,uuid,uuid,jsonb,jsonb)",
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
        await holder.query("SAVEPOINT reverse_dispatch");
        await expect(call(holder, dispatchRead, [shipment, "provider"])).rejects.toMatchObject(parcelBusy);
        await holder.query("ROLLBACK TO SAVEPOINT reverse_dispatch");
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
    await expect(call(store.runtime, dispatchRead, [shipment, "provider"])).rejects.toMatchObject(dispatchWithheld);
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
    const target = await prepareGraph(db, f, f.ny, cycle);
    expect(await bind(db, f.ctx, target.order, f.ny)).toStrictEqual(f.ny.binding);
    expect(await data(db, "SELECT 1 FROM public.payment_provider_attempts WHERE id=$1", [target.attempt])).toEqual([]);
    expect(await invariant(db, f)).toStrictEqual(delivery);
    await noReplacementConfirmation(db);
    await insertLocalAttempt(db, f, target);
  });
  expect(await invariant(owner, f)).toStrictEqual(delivery);
});


const dispatchRead = "fulfillment_native_dispatch_read_candidate";
const dispatchIds = "fulfillment_native_dispatch_candidate_ids";
const draftRefusals = (phase: "claim" | "begin") => ({ kind: "refused", refusal: { reason: "not_dispatchable", phase, retryable: false } });
const dispatchWithheld = { code: "22023", message: "not_dispatchable", detail: undefined, hint: undefined };
const ackKeys = (ref: string) => ({ providerAttemptKey: "accepted:" + ref, labelKey: "receipt:" + ref });
const dispatchRows = (db: Db, ship: string) => data(db, "SELECT * FROM public.fulfillment_dispatch_refs WHERE shipment_id=$1", [ship]);
const dispatchEvidenceFor = (request: FulfillmentDispatchRequest): DispatchEvidence => ({
  commandFingerprint: createHash("sha256").update(JSON.stringify(request)).digest("hex"),
  contactRevision: request.contactRevision, providerRef: request.selection.providerRef!, carrierRef: request.selection.carrierRef,
  serviceRef: request.selection.serviceRef,
});
type DispatchDb = Pick<JourneyInstallation, "owner" | "runtime">;
type DispatchSightings = {
  prepared: FulfillmentDispatchRequest[]; sent: FulfillmentDispatchRequest[]; sql: string[];
  query?: (sql: string, values: unknown[] | undefined, tx: PoolClient) => Promise<{ rows: Record<string, unknown>[] }>;
};
const sightings = (): DispatchSightings => ({ prepared: [], sent: [], sql: [] });
function nativeDispatch(db: DispatchDb, portKey: string, seen = sightings(), providerRef = "provider", limit = 10) {
  const selection = { providerRef, carrierRef: "carrier", serviceRef: "service", deliveryKind: "courier" as const, pickupPoint: null };
  const unsupported = { supported: false, reason: "not_exposed" } as const;
  const capability: FulfillmentCapabilityDescriptor = { providerRef, role: "warehouse", defaultOff: true, selected: true,
    readiness: { ready: true }, authentication: "token", freshness: "not_available",
    operations: { dispatch: { supported: true }, cancel: unsupported, readback: unsupported, exactAbsence: unsupported,
      verifyObservation: unsupported, syncStock: unsupported, syncProducts: unsupported, labelCreate: unsupported,
      labelRead: unsupported, labelVoid: unsupported, pickupPoint: unsupported, courierPickup: unsupported },
    ownsDeliveredNotification: false, stockAuthority: "external_stock_master_with_local_reservations", labelReadOwner: "host_storage",
    actionPolicy: { providerSpecificAdminActions: false, genericAdminActions: true, mutationSurface: "provider_adapter" } };
  return createNativeFulfillmentBinding({ enabled: true, transactions: {
    run: work => ownerTransaction(db.runtime, async tx => work({ query: async (sql: string, values?: unknown[]) => {
      seen.sql.push(sql);
      return seen.query ? seen.query(sql, values, tx) : tx.query(sql, values);
    } })), close: async () => {},
  }, nativeDispatch: { portKey, providerRef }, services: {
    selection, capability, readiness: async () => ({ ready: true }),
    config: { mode: "stage", batchLimit: limit }, keys: { request: r => r.requestKey, mappedAttempt: key => key + ":mapped", acceptance: ackKeys },
    provider: {
      async prepare(request) { seen.prepared.push(request); return { kind: "prepared", evidence: dispatchEvidenceFor(request) }; },
      async dispatch(request, evidence) {
        seen.sent.push(request);
        expect((await dispatchRows(db.owner, request.fulfillmentRef))[0].status).toBe("submitting");
        return { kind: "accepted", evidence, externalRef: "external:" + request.fulfillmentRef, ...ackKeys(request.fulfillmentRef) };
      },
    },
  }, version: "fixture", requiredSchema: { version: "fixture", migration: "fixture", objects: [] } });
}

async function dispatchParcel(db: DispatchDb, kind: "explicit" | "checkout" | "legacy" = "explicit",
  portKey = randomUUID(), service?: Destination["service"]) {
  const marked = kind !== "legacy";
  const { f, target, selected } = kind === "explicit" ? await boundRenewal(db, "explicit", service)
    : { f: await subject(db, false), target: undefined, selected: undefined };
  if (!marked) {
    await db.owner.query("DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1", [f.origin]);
    const { recipientName, contactPhone, line1, city, postalCode, country } = legacyParcelContact;
    await createPostgresDestinationPort(db.runtime).registerOrder({ idempotencyKey: f.origin, orderId: f.origin,
      address: { recipientName, contactPhone, line1, city, postalCode, country }, now: AT });
  }
  const { order } = await payForParcel(db, f, target, "lot:frozen");
  await db.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES($1,'3pl',true) ON CONFLICT DO NOTHING", [portKey]);
  const { fulfillmentRef: ship } = await paidParcelStore(db.runtime, portKey).ensureObligation(parcelObligation(order));
  const [{ key }] = await data(db.owner, "SELECT create_idempotency_key AS key FROM public.fulfillment_shipments WHERE id=$1", [ship]);
  return { f, order, ship, key, portKey, selected: selected ?? f.ny };
}

const dispatchEffects = (db: Db, ship: string) => data(db, `SELECT
  (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM public.fulfillment_dispatch_refs r WHERE shipment_id=$1) AS refs,
  (SELECT jsonb_agg(to_jsonb(a) ORDER BY attempt_key) FROM public.fulfillment_provider_attempts a WHERE shipment_id=$1) AS attempts,
  (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM public.fulfillment_shipment_operations e WHERE shipment_id=$1 AND operation_type='evidence_recorded') AS evidence,
  (SELECT jsonb_agg(to_jsonb(c) ORDER BY id) FROM public.commerce_fulfillment_provider_commands c WHERE shipment_id=$1) AS commands,
  (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM public.commerce_fulfillment_provider_command_transitions t
    JOIN public.commerce_fulfillment_provider_commands c ON c.id=t.command_id WHERE c.shipment_id=$1) AS transitions`,
[ship]);

it("dispatches a verified paid renewal parcel once and recovers only identical persisted acceptance after scrub", async () => {
  const { owner, runtime } = store, { f, ship, order, key, portKey } = await dispatchParcel(store);
  const seen = sightings();
  seen.query = async (sql, values, tx) => {
    if (sql.includes("fulfillment_dispatch_finish") && values?.[2] === true) throw new Error("fixture_ack_failed");
    return tx.query(sql, values);
  };
  expect(await dispatchRows(owner, ship)).toEqual([]);
  expect(await nativeDispatch(store, portKey, seen).services.runDispatch()).toMatchObject({ providerCalls: 1, ok: false });
  const [{ sku, title, quantity }] = await data(owner, "SELECT sku,title,quantity FROM public.fulfillment_parcel_lines WHERE shipment_id=$1", [ship]);
  const request = { requestKey: key, fulfillmentRef: ship, orderRef: order, orderNumber: null, parcelRef: null,
    lines: [{ skuRef: sku, title, quantity, productRef: null, packRef: null, lotRef: "lot:frozen", expirationDate: null }],
    contactRevision: { schemaVersion: 2, source: "destination_binding", revision: 1 },
    selection: { providerRef: "provider", carrierRef: "carrier", serviceRef: "service", deliveryKind: "courier", pickupPoint: null },
    recipient: { name: "West Recipient", phone: "+15550100102", email: null, line1: "Sample Avenue", line2: null, city: "Sacramento",
      postalCode: "95814", country: "US", deliveryInstructions: null, courierInstructions: null } };
  expect(seen.prepared).toEqual([request]);
  expect(seen.sent).toEqual([request]);
  expect(seen.sql.filter(sql => sql.includes("capture_parcel_contact"))).toEqual([]);
  const [ref] = await dispatchRows(owner, ship);
  expect(ref.status).toBe("uncertain");
  expect(ref.evidence).toStrictEqual({ ...dispatchEvidenceFor(seen.sent[0]!), mapping: { source: "dispatch_worker", mode: "stage", shadowMode: false } });
  expect(ref.acceptance).toMatchObject(ackKeys(ship));

  await call(runtime, "commerce_destination_v2_erase", [f.ctx.clientId]);
  expect(await call(runtime, dispatchRead, [ship, "provider"])).toStrictEqual({
    requestKey: key, fulfillmentRef: ship, orderRef: order, orderNumber: null, parcelRef: null, recovery: true,
    recoveryIdentity: { requestKey: key, fulfillmentRef: ship, orderRef: order, parcelRef: null, dispatchRef: ref.id,
      externalRef: ref.external_ref, mode: "stage", providerRef: "provider" },
  });

  const disputed = { ...ref.acceptance, labelKey: "concurrent-receipt" };
  let changed: unknown, guardedError: unknown;
  const race = sightings();
  race.query = async (sql, values, tx) => {
    try {
      const rows = await tx.query(sql, values);
      if (sql.includes("FROM public.fulfillment_dispatch_refs ref WHERE request_key")) {
        await call(runtime, "fulfillment_dispatch_finish", [ref.id, disputed, false, "push"]);
        changed = await dispatchEffects(owner, ship);
      }
      return rows;
    } catch (error) { if (sql.includes("fulfillment_dispatch_recover_ack")) guardedError = error; throw error; }
  };
  expect(await nativeDispatch(store, portKey, race).services.runDispatch()).toMatchObject({ ok: false, checked: 1, providerCalls: 0 });
  expect(guardedError).toMatchObject({ code: "23505", message: "fulfillment_dispatch_ack_key_conflict" });
  expect(await dispatchEffects(owner, ship)).toStrictEqual(changed);
  const repair = sightings(), binding = nativeDispatch(store, portKey, repair);
  expect(await binding.services.runDispatch()).toMatchObject({ ok: false, providerCalls: 0 });
  await owner.query("UPDATE public.fulfillment_dispatch_refs SET acceptance=NULL WHERE id=$1", [ref.id]);
  expect(await binding.services.runDispatch()).toMatchObject({ ok: false, providerCalls: 0 });
  expect([...race.sql, ...repair.sql].filter(sql => /dispatch_claim|dispatch_contexts|capture_parcel_contact/u.test(sql))).toEqual([]);
  expect([...race.prepared, ...repair.prepared, ...race.sent, ...repair.sent]).toEqual([]);

  await call(runtime, "fulfillment_dispatch_finish", [ref.id, ref.acceptance, false, "push"]);
  repair.query = async (sql, values, tx) => {
    if (sql.includes("fulfillment_dispatch_recover_ack")) await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    try { return await tx.query(sql, values); } catch (error) { guardedError = error; throw error; }
  };
  expect(await binding.services.runDispatch()).toMatchObject({ ok: false, providerCalls: 0 });
  expect(guardedError).toMatchObject(dispatchIsolation);
  repair.query = undefined;
  expect(await binding.services.runDispatch()).toMatchObject({ ok: true, updated: 1, providerCalls: 0 });
  const created = await dispatchEffects(owner, ship);
  expect(await binding.services.runDispatch()).toMatchObject({ ok: true, replayed: 1, providerCalls: 0 });
  expect(await dispatchEffects(owner, ship)).toStrictEqual(created);
});

it("checks typed marked evidence before claim and either begin, and remaps a stale draft", async () => {
  const { owner, runtime } = store, { f, ship, order, key, portKey, selected } = await dispatchParcel(store);
  const binding = nativeDispatch(store, portKey);
  const composition = createPostgresFulfillmentDispatchComposition(runtime, { portKey, providerRef: "provider" });
  expect(await binding.prepare(ship)).toEqual({ disposition: "ready", contactRevision: 1 });
  const evidence = dispatchEvidenceFor((await composition.listCandidates(1))[0]!);
  const revision = (contact: unknown, provider = "provider") => owner.query(
    "UPDATE public.fulfillment_dispatch_contexts SET contact_revision=$2,provider_ref=$3 WHERE shipment_id=$1", [ship, contact, provider]);
  const claim = (e = evidence, db: Db = runtime) => call(db, "fulfillment_dispatch_claim", [key, ship, order, null, "stage", e]);
  for (const invalid of [{ ...evidence, providerRef: "other" }, ...[2, "1"].map(value => ({
    ...evidence, contactRevision: { ...evidence.contactRevision, revision: value } as typeof evidence.contactRevision,
  }))]) {
    await revision(invalid.contactRevision, invalid.providerRef);
    expect(await claim(invalid)).toEqual(draftRefusals("claim"));
  }
  expect(await dispatchRows(owner, ship)).toEqual([]);
  await revision(evidence.contactRevision);
  const { record } = await claim();
  const begin = (fn: string, db: Db = runtime) => call(db, fn, [record.dispatchRef, evidence.commandFingerprint]);
  const begins = ["fulfillment_native_dispatch_begin", "fulfillment_dispatch_begin"];
  const setEvidence = (contact: unknown) => owner.query(`UPDATE public.fulfillment_dispatch_refs SET
    evidence=jsonb_set(evidence,'{contactRevision}',$2),outcome='{"code":"previous"}' WHERE id=$1`, [record.dispatchRef, contact]);
  for (const value of [2, "1"]) {
    const contact = { ...evidence.contactRevision, revision: value };
    await revision(contact);
    await setEvidence(contact);
    const unchanged = await dispatchRows(owner, ship);
    for (const fn of begins) expect(await begin(fn)).toEqual(draftRefusals("begin"));
    expect(await dispatchRows(owner, ship)).toStrictEqual(unchanged);
  }
  await revision(evidence.contactRevision);
  expect(await claim()).toMatchObject({ record: { dispatchRef: record.dispatchRef, evidence, replayed: false } });
  expect((await dispatchRows(owner, ship))[0].remap_count).toBe(1);
  await owner.query("UPDATE public.fulfillment_dispatch_refs SET external_ref='unexpected' WHERE id=$1", [record.dispatchRef]);
  expect(await begin(begins[0]!)).toMatchObject({ refusal: { reason: "provider_proof_requires_acknowledgement" } });
  expect(await begin(begins[1]!)).toEqual(draftRefusals("begin"));
  await owner.query("UPDATE public.fulfillment_dispatch_refs SET external_ref=NULL WHERE id=$1", [record.dispatchRef]);
  await expect(call(runtime, dispatchRead, [ship, "other"])).rejects.toMatchObject(dispatchWithheld);
  for (const field of ["carrierRef", "serviceRef", "providerRef"] as const) {
    const service = { ...selected.service, [field]: "invalid/ref" };
    const invalid = await dispatchParcel(store, "explicit", randomUUID(), service);
    expect(await verifyParcel(owner, invalid.ship, invalid.order)).toMatchObject({ service });
    await expect(call(runtime, dispatchRead, [invalid.ship, service.providerRef])).rejects.toMatchObject(dispatchWithheld);
  }
  await call(runtime, "commerce_destination_v2_erase", [f.ctx.clientId]);
  const before = await dispatchEffects(owner, ship);
  expect(await composition.listCandidates(1)).toEqual([]);
  await expect(binding.prepare(ship)).rejects.toMatchObject(dispatchWithheld);
  await expect(call(runtime, dispatchRead, [ship, "provider"])).rejects.toMatchObject(dispatchWithheld);
  expect(await claim()).toEqual(draftRefusals("claim"));
  for (const fn of begins) expect(await begin(fn)).toEqual(draftRefusals("begin"));
  expect(await dispatchEffects(owner, ship)).toStrictEqual(before);
});


const holdDispatch = (db: Db, ship: string) => db.query("SELECT pg_advisory_xact_lock(hashtextextended('native-dispatch|'||$1::uuid::text,0))", [ship]);
const rowLock = (db: Db, [table, key, id]: readonly [string, string, string]) => db.query(`SELECT 1 FROM public.${table} WHERE ${key}=$1 FOR UPDATE`, [id]);
function dispatchHolders({ ship, order, f }: Awaited<ReturnType<typeof dispatchParcel>>) {
  return {
    advisory: (db: Db) => holdDispatch(db, ship),
    shipment: (db: Db) => rowLock(db, ["fulfillment_shipments", "id", ship]),
    order: (db: Db) => rowLock(db, ["commerce_orders", "id", order]),
    client: (db: Db) => rowLock(db, ["clients", "id", f.ctx.clientId]),
    contact: (db: Db) => rowLock(db, ["fulfillment_parcel_contacts", "shipment_id", ship]),
  };
}
const dispatchIsolation = { code: "22023", message: "destination_isolation_unsupported", detail: undefined, hint: undefined };

it("acquires marked guards before preparation, claim and either begin, and retries without state changes", async () => {
  const { owner, runtime } = store, parcel = await dispatchParcel(store, "checkout");
  const { f, ship, order, key, portKey } = parcel;
  const binding = nativeDispatch(store, portKey);
  const read = (db: Db = runtime) => call(db, dispatchRead, [ship, "provider"]);
  const [marker] = await data(owner, "DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1 RETURNING *", [order]);
  await ownerTransaction(owner, async holder => {
    await expect(binding.editAuthoritative({ fulfillmentRef: ship, actorUserId: "operator", idempotencyKey: key }, async db => {
      await db.query("SET LOCAL statement_timeout='2s'");
      await owner.query(`INSERT INTO public.commerce_destination_v2_order_bindings
        SELECT * FROM jsonb_populate_record(NULL::public.commerce_destination_v2_order_bindings,$1)`, [marker]);
      await dispatchHolders(parcel).order(holder);
    })).rejects.toMatchObject({ ...parcelBusy, detail: "orderId" });
    expect(await data(owner, "SELECT 1 FROM public.fulfillment_dispatch_contexts WHERE shipment_id=$1", [ship])).toEqual([]);
  }, false);
  const composition = createPostgresFulfillmentDispatchComposition(runtime, { portKey, providerRef: "provider" });
  const evidence = dispatchEvidenceFor((await composition.listCandidates(1))[0]!);
  const claim = (db: Db = runtime) => call(db, "fulfillment_dispatch_claim", [key, ship, order, null, "stage", evidence]);
  await binding.prepare(ship);
  const { record } = await claim();
  const begins = ["fulfillment_native_dispatch_begin", "fulfillment_dispatch_begin"];
  const begin = (fn: string, db: Db) => call(db, fn, [record.dispatchRef, evidence.commandFingerprint]);
  const entries = [read, claim, ...begins.map(fn => (db: Db) => begin(fn, db))];
  const before = await dispatchEffects(owner, ship);
  let edited = false;
  const editContact = () => binding.editAuthoritative({ fulfillmentRef: ship, actorUserId: "operator", idempotencyKey: key },
    async () => { edited = true; });
  for (const [guard, hold] of Object.entries(dispatchHolders(parcel))) {
    const busy = { ...parcelBusy, detail: guard === "order" ? "orderId" : "shipmentId" };
    await ownerTransaction(owner, async holder => {
      await hold(holder);
      for (const run of entries) await ownerTransaction(runtime, async tx => {
        await tx.query("SET LOCAL statement_timeout='2s'");
        await expect(run(tx)).rejects.toMatchObject(busy);
      }, false);
      await expect(binding.prepare(ship)).rejects.toMatchObject(busy);
      await expect(editContact()).rejects.toMatchObject(busy);
      expect(edited).toBe(false);
    }, false);
    expect(await dispatchEffects(owner, ship)).toStrictEqual(before);
    expect(await binding.prepare(ship)).toMatchObject({ disposition: "ready" });
  }

  for (const guard of ["advisory", "shipment"] as const) await ownerTransaction(owner, async parent => {
    await rowLock(parent, ["subscriptions", "id", f.ctx.scopeRef]);
    await ownerTransaction(owner, async holder => {
      await dispatchHolders(parcel)[guard](holder);
      await parent.query("SAVEPOINT contention; SET LOCAL statement_timeout='2s'");
      await expect(read(parent)).rejects.toMatchObject(parcelBusy);
      await parent.query("ROLLBACK TO SAVEPOINT contention");
    }, false);
    expect(await read(parent)).toMatchObject({ fulfillmentRef: ship });
  }, false);

  for (const run of entries) await ownerTransaction(runtime, async tx => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await expect(run(tx)).rejects.toMatchObject(dispatchIsolation);
  }, false);
  for (const fn of begins) await ownerTransaction(runtime, async tx => {
    expect(await begin(fn, tx)).toMatchObject({ begun: true, record: { status: "submitting" } });
  }, false);
  expect(await dispatchEffects(owner, ship)).toStrictEqual(before);

  // Stage an otherwise supersedable command from the unmarked predecessor.
  const bindingRow = (await data(owner, "DELETE FROM public.commerce_destination_v2_order_bindings WHERE order_id=$1 RETURNING *", [order]))[0];
  const hash = "a".repeat(64);
  const { commandId } = await call(runtime, "commerce_fulfillment_enqueue_provider_command",
    [ship, "provider", "dispatch_create", "1", randomUUID(), hash, hash, null, hash, hash, hash, 3]);
  await owner.query(`INSERT INTO public.commerce_destination_v2_order_bindings
    SELECT * FROM jsonb_populate_record(NULL::public.commerce_destination_v2_order_bindings,$1)`, [bindingRow]);
  const withCommand = await dispatchEffects(owner, ship);
  for (const fn of begins) {
    await ownerTransaction(owner, async holder => {
      await rowLock(holder, ["commerce_fulfillment_provider_commands", "id", commandId]);
      await ownerTransaction(runtime, async tx => {
        await tx.query("SET LOCAL statement_timeout='2s'");
        await expect(begin(fn, tx)).rejects.toMatchObject(parcelBusy);
      }, false);
      expect(await dispatchEffects(owner, ship)).toStrictEqual(withCommand);
    }, false);
    await ownerTransaction(runtime, async tx => expect(await begin(fn, tx)).toMatchObject({ begun: true }), false);
  }
});

it.each(["advisory", "shipment", "order", "client"] as const)("skips later marked and unmarked rows under %s contention", async guard => {
  const { owner, runtime } = store, portKey = randomUUID();
  const a = await dispatchParcel(store, "checkout", portKey), c = await dispatchParcel(store, "checkout", portKey);
  const ordered = async (parcels: (typeof a)[]) => {
    for (const [index, { ship }] of parcels.entries()) await owner.query(
      "UPDATE public.fulfillment_shipments SET created_at='2000-01-01'::timestamptz+$2::int*interval '1 minute' WHERE id=$1", [ship, index]);
  };
  const list = createPostgresFulfillmentDispatchComposition(runtime, { portKey, providerRef: "provider" });
  const ids = async () => (await data(runtime, `SELECT shipment_id FROM public.${dispatchIds}($1,'provider',2)`, [portKey])).map(row => row.shipment_id);
  const found = async () => (await list.listCandidates(2)).map(r => r.fulfillmentRef);
  for (const dialect of ["legacy", "checkout"] as const) {
    const b = await dispatchParcel(store, dialect, portKey);
    await ordered([a,b,c]);
    await ownerTransaction(owner, async tx => {
      await dispatchHolders(b)[guard](tx);
      expect(await ids()).toEqual([a.ship, c.ship]);
      expect(await found()).toEqual([a.ship, c.ship]);
    }, false);
    expect(await ids()).toEqual([a.ship, b.ship]);
    expect(await found()).toEqual([a.ship, b.ship]);
    await owner.query("UPDATE public.fulfillment_shipments SET created_at='2000-02-01' WHERE id=$1", [b.ship]);
  }
});

it("skips only scoped row errors and reports a retryable worker guard", async () => {
  const { owner, runtime } = store, { ship, portKey } = await dispatchParcel(store, "checkout");
  const seen = sightings(), binding = nativeDispatch(store, portKey, seen);
  await ownerTransaction(owner, async holder => {
    seen.query = async (sql, values, db) => {
      if (sql.includes("fulfillment_marked_dispatch_decision")) {
        await holdDispatch(holder, ship);
        await db.query("SET LOCAL statement_timeout='2s'");
      }
      return db.query(sql, values);
    };
    const result = await binding.services.runDispatch();
    if (!("ok" in result) || result.refusal?.reason !== "destination_busy") throw new Error("Expected a scoped dispatch refusal");
    expectTypeOf(result.refusal.retryable).toEqualTypeOf<true>();
    expect(result).toMatchObject({ providerCalls: 0, refusal: { phase: "prepare", retryable: true } });
    expect(await dispatchRows(owner, ship)).toEqual([]);
  }, false);
  seen.query = undefined;
  expect(await binding.services.runDispatch()).toMatchObject({ providerCalls: 1, ok: true });
  await owner.query("DELETE FROM public.fulfillment_dispatch_refs WHERE shipment_id=$1", [ship]);
  await ownerTransaction(owner, async tx => {
    await tx.query(`CREATE OR REPLACE FUNCTION public.fulfillment_verify_marked_parcel_contact(p_shipment_id uuid,p_order_id uuid)
      RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog, pg_temp AS $$
      BEGIN RAISE EXCEPTION 'unrecognized_refusal' USING ERRCODE='22023'; END; $$`);
    await tx.query("SAVEPOINT list_probe");
    await expect(call(tx, dispatchIds, [portKey, "provider", 1])).rejects.toMatchObject({ code: "22023", message: "unrecognized_refusal" });
    await tx.query("ROLLBACK TO SAVEPOINT list_probe");
  }, false);
  await expect(call(runtime, dispatchRead, [ship, "provider"])).resolves.toMatchObject({ fulfillmentRef: ship });
});


const dispatchPrivate = [
  "fulfillment_prelock_dispatch_order(uuid)", "fulfillment_verified_dispatch_contact(uuid,uuid,text)",
  "fulfillment_read_dispatch_candidate(uuid,text,boolean)",
];
const dispatchService = [
  "fulfillment_marked_dispatch_decision(uuid,uuid,text,jsonb,text)", "fulfillment_native_dispatch_candidates(text,text,integer)",
  "fulfillment_dispatch_recover_ack(jsonb,text)",
];
const dispatchReplaced = [
  "fulfillment_dispatch_claim(text,uuid,uuid,text,text,jsonb)", "fulfillment_dispatch_begin(uuid,text)",
  "fulfillment_native_dispatch_begin(uuid,text)", "fulfillment_native_dispatch_refusal(uuid,text)",
  "fulfillment_native_dispatch_read_candidate(uuid,text)", "fulfillment_native_dispatch_candidate_ids(text,text,integer)",
];

it("upgrades the measured parcel evidence catalogue with exact unmarked dispatch and preserved owners", async () => {
  // The measured predecessor contains the landed parcel evidence forward; later unrelated forwards may precede this one.
  expect(catalogueAt(verifiedDispatch.file, false).qualified.forward.map(entry => entry.file)).toContain(parcelVerification.file);
  await measuredUpgrade(verifiedDispatch.file, "verified-dispatch-upgrade", async (base, replaySuffix) => {
    const { owner, runtime } = base, legacy = await dispatchParcel(base, "legacy");
    const { ship, key, order, portKey } = legacy;
    const marked = await dispatchParcel(base, "checkout");
    const row = await call(runtime, dispatchRead, [ship, "provider"]);
    const evidence = { commandFingerprint: "a".repeat(64), contactRevision: { schemaVersion: 1, source: "contact", revision: 1 },
      providerRef: "provider", serviceRef: "service", carrierRef: "carrier" };
    await owner.query("INSERT INTO public.fulfillment_dispatch_contexts(shipment_id,contact_revision,provider_ref,withheld) VALUES($1,$2,'provider',false)",
      [ship, evidence.contactRevision]);
    const claim = (db: Db, provided = evidence) => call(db, "fulfillment_dispatch_claim", [key, ship, order, null, "stage", provided]);
    const { record } = await claim(runtime);
    const accepted = { ...ackKeys(ship), kind: "accepted", evidence, externalRef: "external:" + ship };
    const observe = () => ownerTransaction(runtime, async tx => {
      const ids = await data(tx, `SELECT shipment_id FROM public.${dispatchIds}($1,'provider',10)`, [portKey]);
      expect(ids).toEqual([{ shipment_id: ship }]);
      const read = await call(tx, dispatchRead, [ship, "provider"]);
      const claimed = await claim(tx);
      const stale = await claim(tx, { ...evidence, contactRevision: { ...evidence.contactRevision, revision: 2 } });
      const began: unknown[] = [];
      for (const fn of ["fulfillment_dispatch_begin", "fulfillment_native_dispatch_begin"]) {
        await tx.query("SAVEPOINT begin_control");
        began.push(await call(tx, fn, [record.dispatchRef, evidence.commandFingerprint]));
        await tx.query("ROLLBACK TO SAVEPOINT begin_control; RELEASE SAVEPOINT begin_control");
      }
      await call(tx, "fulfillment_native_dispatch_begin", [record.dispatchRef, evidence.commandFingerprint]);
      const uncertain = await call(tx, "fulfillment_dispatch_finish", [record.dispatchRef, accepted, false, "push"]);
      const { recoveryIdentity: _identity, ...recovery } = await call(tx, dispatchRead, [ship, "provider"]);
      const ack = await call(tx, "fulfillment_dispatch_finish", [record.dispatchRef, accepted, true, "push"]);
      const replay = await call(tx, "fulfillment_dispatch_finish", [record.dispatchRef, accepted, true, "push"]);
      return encode({ ids, read, claimed, stale, began, uncertain, recovery, ack, replay });
    }, false);
    const catalogue = () => data(owner, `SELECT oid::regprocedure::text AS signature, pg_get_functiondef(oid) AS body,
      proacl, proowner, prosecdef, proconfig FROM pg_proc WHERE pronamespace='public'::regnamespace AND prokind='f' ORDER BY signature`);
    const original = await catalogue(), bytes = await observe();
    await expect(call(runtime, dispatchRead, [marked.ship, "provider"])).rejects.toMatchObject(dispatchWithheld);
    expect(await base.runner.apply()).toEqual({ applied: [verifiedDispatch.file] });
    expect(await observe()).toEqual(bytes);
    expect(await call(runtime, dispatchRead, [ship, "provider"])).toStrictEqual(row);
    expect(await call(runtime, dispatchRead, [marked.ship, "provider"])).toMatchObject({ verifiedDestination: true });
    const changed = new Set([...dispatchPrivate, ...dispatchService, ...dispatchReplaced]);
    const upgraded = await catalogue();
    expect(upgraded.filter(x => !changed.has(x.signature))).toStrictEqual(original.filter(x => !changed.has(x.signature)));
    const attributes = (rows: typeof original) => rows.filter(x => dispatchReplaced.includes(x.signature)).map(({ body: _body, ...attrs }) => attrs);
    expect(attributes(upgraded)).toEqual(attributes(original));
    await replaySuffix();
  });
}, postgresSetupTimeoutMs);


it("preserves the installed destination, parcel and dispatch owners and call edges", async () => {
  const routes = [
    ["subscription_destination_v2_current(jsonb,uuid)", "private", "subscription_destination_v2_current"],
    ["subscription_destination_v2_current(jsonb,uuid,subscription_activations[])", "private", "classify_order_destination"],
    ["subscription_destination_v2_read(jsonb,uuid,jsonb,uuid,jsonb,boolean)", "private", "classify_order_destination"],
    [checkoutSignature.slice(7), "service", "commerce_destination_v2_check_retained"],
    ["commerce_destination_v2_export(uuid)", "service", "classify_order_destination"],
    ["fulfillment_ensure_paid_handoff(text,uuid,text,text)", "service", "fulfillment_create_shipment"],
    ["fulfillment_ack_paid_handoff(text,uuid)", "service", "fulfillment_paid_handoffs"],
    ["fulfillment_create_shipment(text,uuid,text,jsonb,timestamptz)", "public", "fulfillment_open_shipment"],
    ["fulfillment_open_shipment(text,uuid,text,jsonb,timestamptz)", "public", "fulfillment_capture_order_contact_for_shipment"],
    ["fulfillment_route_order(text,uuid,text,timestamptz)", "public", "fulfillment_open_shipment"],
    ["fulfillment_capture_order_contact_for_shipment(uuid)", "service", "fulfillment_capture_parcel_contact"],
    ["fulfillment_capture_parcel_contact(uuid,jsonb)", "service", "fulfillment_freeze_destination_contact_v2"],
    ["fulfillment_freeze_destination_contact_v2(uuid,jsonb,text)", "private", "fulfillment_destination_contact_v2"],
    ["fulfillment_destination_contact_v2(uuid,uuid)", "private", "commerce_destination_v2_check_retained"],
    ["fulfillment_resolve_parcel_contact(uuid)", "private", "fulfillment_freeze_destination_contact_v2"],
    ["commerce_oms_request_replacement_shipment(text,uuid,text,uuid,text,text,jsonb)", "service", "fulfillment_resolve_parcel_contact"],
    ["fulfillment_read_replacement_preparation(uuid)", "service", "fulfillment_resolve_parcel_contact"],
    ["fulfillment_operator_create_order(text,uuid,text,uuid,jsonb)", "service", "fulfillment_create_shipment"],
    ...[...dispatchPrivate, ...dispatchService, ...dispatchReplaced].map(signature => [signature,
      dispatchPrivate.includes(signature) || signature === "fulfillment_native_dispatch_refusal(uuid,text)" ? "private" : "service", "public."]),
  ];
  for (const [signature, access, edge] of routes) expect(await data(store.owner, `SELECT
    strpos(prosrc,$2)>0 AS edge, proowner=(SELECT relowner FROM pg_class WHERE oid='public.fulfillment_shipments'::regclass) AS owned,
    EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) WHERE grantee=0 AND privilege_type='EXECUTE') AS browser,
    has_function_privilege('service_role',oid,'EXECUTE') AS runtime FROM pg_proc WHERE oid=$1::regprocedure`,
  ["public." + signature, edge]), signature).toEqual([{ edge: true, owned: true, browser: access === "public", runtime: access !== "private" }]);
});

it("revokes default browser and service execution on new private dispatch routines", async () => {
  await ownerTransaction(store.owner, async tx => {
    await tx.query(`ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
      DROP FUNCTION ${[...dispatchPrivate, ...dispatchService].map(name => "public." + name).join(", ")}`);
    await tx.query(readFileSync(verifiedDispatch.file, "utf8"));
    for (const role of ["anon", "authenticated", "service_role"]) {
      expect(await data(tx, `SELECT signature, has_function_privilege($1,('public.'||signature)::regprocedure,'EXECUTE') AS allowed
        FROM unnest($2::text[]) AS signature`, [role, [...dispatchPrivate, ...dispatchService]])).toEqual(
        [...dispatchPrivate, ...dispatchService].map(signature => ({ signature, allowed: role === "service_role" && dispatchService.includes(signature) })));
      for (const routine of dispatchPrivate) {
        const [name, args] = routine.slice(0, -1).split("(") as [string, string];
        await tx.query(`SAVEPOINT acl_probe; SET LOCAL ROLE ${role}`);
        await expect(call(tx, name, args.split(",").map(() => null))).rejects.toMatchObject({ code: "42501" });
        await tx.query("ROLLBACK TO SAVEPOINT acl_probe; RELEASE SAVEPOINT acl_probe");
      }
    }
  }, false);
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
async function boundRenewal(db: DispatchDb, kind: "inherited" | "explicit", service?: Destination["service"]) {
  const f = await subject(db);
  const selected = kind === "explicit" ? await edit(db.owner, f.ctx, f.ny.selectionRevision, service) as Destination : f.ny;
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
    await source.owner.query(`WITH legacy AS (
      INSERT INTO public.commerce_destinations(client_id,address) VALUES($1,$2) RETURNING id
    ) INSERT INTO public.commerce_destination_bindings(order_id,destination_id) SELECT $3,id FROM legacy`,
    [f.ctx.clientId, legacyAddress, order]);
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
  const dispatch = await dispatchParcel(source);
  const beforeDispatch = await call(source.runtime, dispatchRead, [dispatch.ship, "provider"]);
  const pending = sightings();
  pending.query = async (sql, values, tx) => {
    if (sql.includes("fulfillment_dispatch_finish") && values?.[2] === true) throw new Error("fixture_ack_failed");
    return tx.query(sql, values);
  };
  expect(await nativeDispatch(source, dispatch.portKey, pending).services.runDispatch()).toMatchObject({ providerCalls: 1, ok: false });
  const fresh = await dispatchParcel(source);
  expect(await dispatchRows(source.owner, fresh.ship)).toEqual([]);
  const capture = await captureStoreJourney(source.owner, "destination-acquisition");
  const pristine = await captureStoreJourney(target.owner, "destination-acquisition-pristine");
  expect(await restoreConnectedNativeStore({ owner: target.owner, installation: journeySelection, packet: capture, freshTarget: pristine }))
    .toMatchObject({ replayed: false, captureSha256: capture.sha256 });
  expect(await dispatchRows(target.owner, fresh.ship)).toEqual([]);
  const seen = sightings();
  expect(await nativeDispatch(target, fresh.portKey, seen).services.runDispatch())
    .toMatchObject({ ok: true, checked: 1, updated: 1, providerCalls: 1 });
  expect(seen.prepared).toEqual([expect.objectContaining({ fulfillmentRef: fresh.ship, contactRevision: {
    schemaVersion: 2, source: "destination_binding", revision: 1,
  } })]);
  expect(seen.sent).toStrictEqual(seen.prepared);
  for (const entry of ["fulfillment_marked_dispatch_decision", "fulfillment_dispatch_claim", "fulfillment_native_dispatch_begin"]) {
    expect(seen.sql.filter(sql => sql.includes(entry))).toHaveLength(1);
  }
  const recovery = await call(source.runtime, dispatchRead, [dispatch.ship, "provider"]);
  expect(await call(target.runtime, dispatchRead, [dispatch.ship, "provider"])).toEqual(recovery);
  expect(recovery).toMatchObject({ recovery: true, fulfillmentRef: beforeDispatch.fulfillmentRef });
  await call(target.runtime, "commerce_destination_v2_erase", [dispatch.f.ctx.clientId]);
  expect(await nativeDispatch(target, dispatch.portKey).services.runDispatch()).toMatchObject({ ok: true, providerCalls: 0, updated: 1 });
  expect(await nativeDispatch(target, dispatch.portKey).services.runDispatch()).toMatchObject({ ok: true, providerCalls: 0, replayed: 1 });
  const sourcePort = createPostgresDestinationPortV2(source.runtime), restored = createPostgresDestinationPortV2(target.runtime);
  for (const { f, selected, renewal, order, shipment, subject, contact, original, tombstones, capturedAt } of subjects) {
    expect(await restored.read(f.ctx, "subscription", f.ctx.scopeRef, null))
      .toStrictEqual(await sourcePort.read(f.ctx, "subscription", f.ctx.scopeRef, null));
    expect(await restored.read(renewal ? f.ctx : f.checkout, "order", order, selected.binding)).toMatchObject({ binding: selected.binding });
    expect(await restored.read(renewal ? f.ctx : f.checkout, "shipment", shipment, selected.binding)).toMatchObject({ binding: selected.binding });
    await expect(call(target.runtime, shipmentView, [shipment])).rejects.toMatchObject(legacyUnavailable);
    await expect(call(target.runtime, omsRead, [order])).rejects.toMatchObject(legacyOmsUnavailable);
    await expect(call(target.runtime, legacyRead, ["order", order])).rejects.toMatchObject(legacyUnavailable);
    await expect(call(target.runtime, legacyRead, ["shipment", shipment])).rejects.toMatchObject(legacyUnavailable);
    if (!renewal) await expect(call(target.runtime, legacyRegister, [randomUUID(), order, legacyAddress, AT]))
      .rejects.toMatchObject(legacyRegistrationUnavailable);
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
    await expect(call(target.runtime, shipmentView, [shipment])).rejects.toMatchObject(legacyUnavailable);
    await expect(call(target.runtime, omsRead, [order])).rejects.toMatchObject(legacyOmsUnavailable);
    const scrubbed = await exports(privacy, subject);
    expect(scrubbed.parcels).toStrictEqual(original.parcels);
    expect(scrubbed.destinations?.coverage).toMatchObject({ complete: true });
    expect(scrubbed.destinations?.data).toStrictEqual(tombstones);
    await expect(verifyParcel(target.owner, shipment, order)).rejects.toMatchObject(unavailable("shipmentId"));
    expect(await parcelContactBytes(target.owner, shipment)).toStrictEqual(frozenBytes);
    await expect(fence()).rejects.toMatchObject(dialectRefusal);
    await target.owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [f.ctx.scopeRef]);
    expect(await privacy.erase(actor, { subject, idempotencyKey: randomUUID() })).toMatchObject({ outcome: "ERASED" });
    await expect(call(target.runtime, shipmentView, [shipment])).rejects.toMatchObject(legacyUnavailable);
    await expect(call(target.runtime, omsRead, [order])).rejects.toMatchObject({ code: "55000", message: "fulfillment_contact_erased" });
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
    ["fulfillment_verify_marked_parcel_contact", [null, null]], ["fulfillment_freeze_destination_contact_v2", [null, null, null]],
    ["fulfillment_destination_contact_v2", [null, null]], ["fulfillment_prelock_dispatch_order", [null]],
    ["fulfillment_verified_dispatch_contact", [null, null, null]], ["fulfillment_read_dispatch_candidate", [null, null, null]],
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
