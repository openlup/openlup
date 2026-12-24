import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { postgresBackendPid, waitForPostgresBlocker } from './postgresLockWitness.js';
import { bundleFixture } from './checkoutBundleFixture.js';
import { captureSandboxPurchase } from '../helpers/captureSandboxPurchase.js';
import { createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { buildOutboxEnqueue, runImmediateAggregateDrain, uniqueRegistry } from '@openlup/outbox';
import { createPostgresAggregateOutboxStore } from '@openlup/outbox/postgres';
import { quoteCarrierParcel, readCarrierParcel, recordCarrierLabel, carrierLabelEvent, type CarrierRecipe } from '../../examples/neutral-store/owned/fulfillment-adapter.ts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresFulfillmentShipmentCommandPort, createPostgresFulfillmentCommerceReadPort } from '@openlup/platform/fulfillment/native';
import { createPostgresPaidFulfillmentHandoffStore, createPostgresFulfillmentShipmentSpinePort } from '@openlup/platform/fulfillment';
import { withAccountingInvoiceShadowTrigger } from '@openlup/platform/invoicing';
import { createPostgresDestinationPort } from '@openlup/platform/commerce/server/destinations';
import { evaluateCommerceFulfillmentEligibility } from '@openlup/platform/commerce';
import { fixture, openCase, replacement } from '../helpers/fulfillmentNative.js';
import { truth, lifecycleInstallation, lifecycleProfiles, type LifecycleInstallation } from './subscriptionLifecycleClosureFixture.js';
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from '../helpers/postgresContainer.js';
const at = '2026-11-10T12:00:00.000Z';
for (const profile of lifecycleProfiles) describe(`operator shipment commands on ${profile}`, () => {
  let h: LifecycleInstallation;
  beforeAll(async () => { h = await lifecycleInstallation(profile); }, postgresSetupTimeoutMs);
  afterAll(async () => { await h?.close(); }, postgresTeardownTimeoutMs);
  const port = () => createPostgresFulfillmentShipmentCommandPort(h.runtime);
  async function subject() {
    const f = await fixture(h.owner), actor = randomUUID();
    await h.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [actor, `${actor}@example.invalid`]);
    return { ...f, actor: String(actor) };
  }
  type Subject = Awaited<ReturnType<typeof subject>>;
  const label = (f: Omit<Subject, 'shipment'> & { shipment: string }, key: string = randomUUID(), tracking: string = randomUUID(), provider = 'carrier-a') => port().recordCommerceFulfillmentLabel({
    idempotencyKey: key, fulfillmentOrderId: f.shipment, actorUserId: f.actor, providerKind: provider, providerTrackingId: tracking,
    labelUrl: 'https://labels.example.invalid/unit', deliveryEstimateDays: 3, rawProviderPayload: { captured: 'private evidence' }, metadata: { note: 'operator' },
  });
  const handoff = (f: Subject, key: string = randomUUID()) => port().handOffCommerceFulfillmentOrder({ idempotencyKey: key, fulfillmentOrderId: f.shipment, actorUserId: f.actor });
  const track = (f: Subject, key: string, status: 'in_transit' | 'delivered' | 'exception', occurredAt?: string, providerTrackingId?: string) => port().recordCommerceFulfillmentTrackingEvent({
    idempotencyKey: key, fulfillmentOrderId: f.shipment, actorUserId: f.actor, status, providerTrackingId, rawEvent: { occurredAt, captured: 'private event' },
  });
  async function census() {
    const result: Record<string, unknown> = {};
    for (const table of ['fulfillment_shipments', 'shipment_external_refs', 'fulfillment_shipment_operations', 'fulfillment_operator_receipts', 'fulfillment_inventory_reservations',
      'subscription_delivery_alignment_arrivals', 'subscription_delivery_alignment_cases', 'subscriptions', 'outbox_events', 'commerce_order_holds']) {
      result[table] = (await h.owner.query(`SELECT to_jsonb(t) AS row,xmin::text AS version FROM public.${table} t ORDER BY to_jsonb(t)::text`)).rows;
    }
    return result;
  }
  async function stockSubject(renewal: boolean, historical = false) {
    const f = await subject(), source = randomUUID(), product = randomUUID(), skuId = randomUUID(), sku = `UNIT-${randomUUID()}`;
    if (!historical) await h.owner.query('DELETE FROM public.fulfillment_shipments WHERE id=$1', [f.shipment]);
    await h.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1,$2,'Unit')", [product, product]);
    await h.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title) VALUES($1,$2,$3,'Unit')", [skuId, product, sku]);
    await h.owner.query("UPDATE public.commerce_orders SET metadata=$2 WHERE id=$1", [f.order, { orderDraftSnapshot: { context: { mode: renewal ? 'subscription_cycle' : 'one_time' }, lines: [{ sku, quantity: 1, title: 'Unit' }] } }]);
    await h.owner.query('UPDATE public.commerce_order_items SET sku_id=$2 WHERE order_id=$1', [f.order, skuId]);
    await h.owner.query("INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint) VALUES($1,$2,100,100,0,'sellable',$3,'2099-01-01T00:00:00Z',$1,$1,repeat('a',64))", [source, sku, at]);
    let reservation: string;
    if (renewal) {
      await h.owner.query("UPDATE public.commerce_orders SET renewal_operation_id=$2,renewal_operation_fingerprint=repeat('a',64) WHERE id=$1", [f.order, f.operation]);
      await h.owner.query("UPDATE public.subscription_renewal_operations SET state='claimed',terminal_outcome=NULL,terminal_at=NULL,cycle_snapshot=$2,lease_expires_at='2099-01-01T00:00:00Z' WHERE id=$1", [f.operation, { stockSourceKey: source, lines: [{ sku, quantity: 1 }] }]);
      reservation = (await h.runtime.query('SELECT public.fulfillment_reserve_subscription_renewal($1,$2,900,$3) AS value', [f.operation, f.token, at])).rows[0].value.reservationId;
    } else {
      const item = (await h.owner.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1', [f.order])).rows[0].id;
      reservation = (await h.runtime.query("SELECT public.fulfillment_reserve_purchase_order_items($1,$2,$3,$4,'succeeded','2099-01-01T00:00:00Z','{}',$5) AS value",
        [randomUUID(), f.order, source, JSON.stringify([{ orderItemId: item, skuId, quantity: 1 }]), at])).rows[0].value.reservations[0].reservationId;
    }
    const store = createPostgresPaidFulfillmentHandoffStore(h.runtime, 'fixture-port');
    const obligation = await store.ensureObligation({ requestKey: `paid-${f.order}`, orderRef: f.order, paidFactRef: `paid-fact:${f.order}` });
    f.shipment = obligation.fulfillmentRef as typeof f.shipment;
    await store.acknowledge({ requestKey: `paid-${f.order}`, fulfillmentRef: f.shipment });
    return { ...f, reservation, source, sku, skuId };
  }
  it('pins the carrier and package across selection changes and drains each label receiver independently', async () => {
    const calls: string[] = [];
    function adapter(providerRef: string): CarrierRecipe {
      return {
        providerRef, country: 'US', currency: 'USD',
        packageFor: grams => grams <= 1000 ? 'small' : 'large',
        async rate(parcel) {
          calls.push(providerRef);
          return { currency: 'USD', amountMinor: parcel.packaging === 'small' ? 500 : 800 };
        },
      };
    }
    const a = adapter('carrier-a'), b = adapter('carrier-b');
    const quote = (recipe: CarrierRecipe, grams: number, country = 'US', currency = 'USD') =>
      quoteCarrierParcel(recipe, { country, currency, grams });
    await expect(quote(a, 1000, 'ZZ')).rejects.toThrow('carrier_route_unsupported');
    await expect(quote(a, 1000, 'US', 'EUR')).rejects.toThrow('carrier_route_unsupported');
    await expect(quote(a, 0)).rejects.toThrow('carrier_route_unsupported');
    expect(calls).toEqual([]);
    await expect(quote({ ...a, rate: async () => ({ currency: 'EUR', amountMinor: 1 }) }, 1000)).rejects.toThrow('carrier_rate_invalid');
    expect(await quote(a, 999)).toMatchObject({ packaging: 'small', amountMinor: 500 });
    await h.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type,routable) VALUES('fixture-port','3pl',true) ON CONFLICT DO NOTHING");
    const actor = randomUUID();
    await h.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [actor, `${actor}@example.invalid`]);
    const accept = async (recipe: CarrierRecipe, grams: number) => {
      const shop = await bundleFixture(h, 'USD');
      const sku = await shop.component();
      const parcel = await quote(recipe, grams);
      const code = await shop.offer({ [sku]: 2 }, 7799);      const purchase = await shop.purchase([{ lineKey: 'item', mode: 'one_time', quantity: 1, bundle: { code } }]);
      Object.assign(purchase.draft.context, { carrierParcel: parcel });
      const totals = purchase.draft.totals;
      totals.shippingGross.amountMinor = parcel.amountMinor;
      totals.totalGross.amountMinor = totals.netTotal.amountMinor = totals.subtotalGross.amountMinor + parcel.amountMinor;
      const { orderId } = await purchase.submit();
      const now = new Date().toISOString();
      await createPostgresDestinationPort(h.runtime).registerOrder({ orderId, idempotencyKey: randomUUID(), now,
        address: { recipientName: 'Buyer', line1: 'Example street', city: 'Example', postalCode: '00000', country: 'US' } });
      const intent = (await h.runtime.query("SELECT public.commerce_open_settlement_intent($1,$2,'sandbox',$3,$4,'{}',$5) AS result",
        [randomUUID(), orderId, totals.totalGross.amountMinor, shop.currency, now])).rows[0].result.settlement.id;
      expect(await captureSandboxPurchase(createPostgresSandboxPaymentSimulator(h.runtime, truth),
        { settlementIntentId: intent, key: purchase.key, at: now })).toMatchObject({ status: 200 });
      const items = (await h.runtime.query('SELECT id AS "orderItemId",sku_id AS "skuId",quantity FROM public.commerce_order_items WHERE order_id=$1', [orderId])).rows;
      await h.runtime.query("SELECT public.fulfillment_reserve_purchase_order_items($1,$2,$3,$4,'succeeded','2099-01-01T00:00:00Z','{}',$5)",
        [randomUUID(), orderId, shop.stockSourceKey, JSON.stringify(items), now]);
      const store = createPostgresPaidFulfillmentHandoffStore(h.runtime, 'fixture-port');
      const obligation = await store.ensureObligation({ requestKey: `paid-${orderId}`, orderRef: orderId, paidFactRef: intent });
      await store.acknowledge({ requestKey: `paid-${orderId}`, fulfillmentRef: obligation.fulfillmentRef });
      return { actor, shipment: obligation.fulfillmentRef, order: orderId };
    };
    type ParcelOrder = Awaited<ReturnType<typeof accept>>;
    const first = await accept(a, 1000);
    const second = await accept(b, 1001);
    const identify = (f: ParcelOrder) => ({ shipmentId: f.shipment, orderId: f.order });
    const read = (f: ParcelOrder) => readCarrierParcel(h.runtime, identify(f));
    const retained = await read(first);
    expect(retained).toMatchObject({ providerRef: a.providerRef, packaging: 'small', grams: 1000, amountMinor: 500 });
    expect(await read(second)).toMatchObject({ providerRef: b.providerRef, packaging: 'large', grams: 1001, amountMinor: 800 });
    await expect(readCarrierParcel(h.runtime, { shipmentId: first.shipment, orderId: second.order })).rejects.toThrow('carrier_parcel_unavailable');
    const complete = (f: ParcelOrder, recipe: CarrierRecipe) => recordCarrierLabel(h.runtime, {
      ...identify(f), actorUserId: f.actor, providerRef: recipe.providerRef, trackingId: 'track-' + f.shipment,
    });
    await expect(complete(first, b)).rejects.toThrow('carrier_provider_mismatch');
    const race = await Promise.all([complete(first, a), complete(first, a)]);
    expect(race.map(r => r.replayed).sort()).toEqual([false, true]);
    await expect(recordCarrierLabel(h.runtime, {
      ...identify(first), actorUserId: actor, providerRef: a.providerRef, trackingId: 'different',
    })).rejects.toThrow('carrier_label_conflict');
    // Simulate an existing, conflicting export obligation. The label and operator enqueue must both roll back.
    const eventType = carrierLabelEvent('export');
    const collision = buildOutboxEnqueue({ eventType, aggregateType: eventType, aggregateId: second.shipment,
      idempotencyKey: 'carrier-label:' + second.shipment, payload: {} });
    const inserted = await h.owner.query(collision.text, [...collision.values]);
    await expect(complete(second, b)).rejects.toThrow('carrier_label_conflict');
    expect((await h.owner.query('SELECT 1 FROM public.outbox_events WHERE aggregate_id=$1 AND event_type=$2',
      [second.shipment, carrierLabelEvent('operator')])).rowCount).toBe(0);
    await h.owner.query('DELETE FROM public.outbox_events WHERE id=$1', [inserted.rows[0].id]);
    expect(await complete(second, b)).toMatchObject({ replayed: false });
    expect(await port().handOffCommerceFulfillmentOrder({ fulfillmentOrderId: first.shipment, idempotencyKey: randomUUID(), actorUserId: actor })).toMatchObject({ status: 'handed_over' });
    expect(await port().recordCommerceFulfillmentTrackingEvent({ fulfillmentOrderId: first.shipment, idempotencyKey: randomUUID(), actorUserId: actor, status: 'delivered', providerTrackingId: 'track-' + first.shipment, rawEvent: { occurredAt: new Date().toISOString() } })).toMatchObject({ status: 'delivered' });
    expect(await read(first)).toEqual(retained);
    const seen: string[] = [];
    async function restart(receiver: 'operator' | 'export') {
      const eventType = carrierLabelEvent(receiver);
      return runImmediateAggregateDrain({
        store: createPostgresAggregateOutboxStore(h.runtime), aggregateType: eventType, aggregateId: first.shipment,
        registry: uniqueRegistry([{ eventType, timeoutMs: 5000, async handle(row) {
          expect(row.payload).toEqual({ ...identify(first), parcel: retained });
          seen.push(receiver);
          return { kind: 'processed' };
        } }]),
        knownEventTypes: [eventType],
        config: { batchSize: 5, maxAttempts: 8, visibilitySeconds: 300, backoffBaseSeconds: 60,
          backoffCapSeconds: 3600, snoozeSeconds: 300, maxSnoozes: 48, softBudgetMs: 40000 },
      });
    }
    expect(await restart('operator')).toMatchObject({ processed: 1 });
    expect(await complete(first, a)).toMatchObject({ replayed: true });
    expect(await restart('operator')).toMatchObject({ processed: 0 });
    expect(await restart('export')).toMatchObject({ processed: 1 });
    expect(await restart('export')).toMatchObject({ processed: 0 });
    expect(seen).toEqual(['operator', 'export']);
  });
  it('commits one label snapshot, private full attempt, actor and safe convertible operation', async () => {
    const f = await subject(), key = randomUUID(), tracking = randomUUID();
    const result = await label(f, key, tracking);
    expect(result).toMatchObject({ fulfillmentOrderId: f.shipment, orderId: f.order, status: 'label_created', replayed: false });
    const op = (await h.owner.query('SELECT * FROM public.fulfillment_shipment_operations WHERE idempotency_key=$1', [`${key}:operation`])).rows[0];
    expect(op).toMatchObject({ actor_user_id: f.actor, payload: { toStatus: 'label_created', providerKind: 'carrier-a', providerTrackingId: tracking } });
    expect(JSON.stringify(op.payload)).not.toContain('private evidence');
    const receipt = (await h.owner.query("SELECT * FROM public.fulfillment_operator_receipts WHERE kind='label' AND idempotency_key=$1", [key])).rows[0];
    expect(receipt.command).toMatchObject({ actorUserId: f.actor, attemptStatus: 'succeeded', request: { rawProviderPayload: { captured: 'private evidence' }, deliveryEstimateDays: 3 } });
    const other = await subject();
    expect(await label(other, key, 'changed', 'carrier-b')).toEqual({ ...result, replayed: true });
    expect((await h.owner.query('SELECT status FROM public.fulfillment_shipments WHERE id=$1', [other.shipment])).rows[0].status).toBe('created');
  });
  it('retains deferred tracking evidence without inventing a reference', async () => {
    const f = await subject(), key = randomUUID();
    const result = (await h.runtime.query('SELECT public.fulfillment_operator_record_label($1,$2,$3,$4) AS value',
      [key, f.shipment, { providerKind: 'carrier-a', providerTrackingId: null, rawProviderPayload: {} }, f.actor])).rows[0].value;
    expect(result).toMatchObject({ status: 'label_created', replayed: false });
    expect((await h.owner.query('SELECT * FROM public.shipment_external_refs WHERE shipment_id=$1', [f.shipment])).rows).toEqual([]);
    expect((await h.owner.query('SELECT payload FROM public.fulfillment_shipment_operations WHERE idempotency_key=$1', [`${key}:operation`])).rows[0].payload.customerTrackingDeferred).toBe(true);
  });
  it('rolls back references, snapshot and status when the final label audit cannot be inserted', async () => {
    const f = await subject(), key = randomUUID();
    await h.owner.query("INSERT INTO public.fulfillment_shipment_operations(shipment_id,order_id,operation_type,idempotency_key,payload) VALUES($1,$2,'evidence_recorded',$3,'{}')", [f.shipment, f.order, `${key}:operation`]);
    const before = await census();
    await expect(label(f, key)).rejects.toMatchObject({ code: '23505' });
    expect(await census()).toEqual(before);
  });
  it('refuses unattributed cross-order history unchanged and exposes only its order reference', async () => {
    const one = await subject(), two = await subject(), tracking = randomUUID();
    // Historical, pre-namespace evidence is seeded through the owner, never the current writer.
    await h.owner.query("INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id,recorded_at) VALUES($1,'tracking',$2,$3)", [one.shipment, tracking, at]);
    const before = await census(), key = randomUUID();
    for (let i = 0; i < 2; i++) {
      await expect(label(two, key, tracking)).rejects.toMatchObject({ details: { code: 'tracking_reference_unattributed', conflictingOrderId: one.order } });
      expect(await census()).toEqual(before);
    }
    await expect(h.runtime.query("SELECT public.fulfillment_record_evidence($1,$2,'push','tracking',$3,$4,$5)", [randomUUID(), two.shipment, tracking, { providerKind: 'carrier-a' }, at]))
      .rejects.toMatchObject({ code: '23505', message: 'commerce_fulfillment_tracking_reference_unattributed', detail: expect.stringContaining(one.order) });
    expect(await census()).toEqual(before);
  });
  it('attributes same-order history, reassigns its parcel and keeps the displaced reference in its receipt', async () => {
    const f = await subject(), sibling = await replacement(h.owner, f), tracking = randomUUID(), key = randomUUID();
    // Preserve historical NULL attribution without using a fresh production write.
    await h.owner.query("INSERT INTO public.shipment_external_refs(shipment_id,ref_role,external_id,recorded_at) VALUES($1,'tracking',$2,$3)", [f.shipment, tracking, at]);
    const old = (await h.owner.query('SELECT * FROM public.shipment_external_refs WHERE external_id=$1', [tracking])).rows;
    await label({ ...f, shipment: sibling }, key, tracking);
    expect((await h.owner.query('SELECT shipment_id,provider_kind FROM public.shipment_external_refs WHERE external_id=$1', [tracking])).rows).toEqual([{ shipment_id: sibling, provider_kind: 'carrier-a' }]);
    const previous = (await h.owner.query("SELECT command->'previousReferences' AS refs FROM public.fulfillment_operator_receipts WHERE kind='label' AND idempotency_key=$1", [key])).rows[0].refs;
    expect(previous[0]).toMatchObject({ id: old[0].id, shipment_id: f.shipment, provider_kind: null });
    expect(await label(f, key, tracking)).toMatchObject({ fulfillmentOrderId: sibling, replayed: true });
  });
  it('uses provider-scoped conflicts, permits another provider, and serializes concurrent owners', async () => {
    const one = await subject(), two = await subject(), three = await subject(), tracking = randomUUID();
    await label(one, randomUUID(), tracking, 'carrier-a');
    await expect(label(two, randomUUID(), tracking, 'carrier-a')).rejects.toMatchObject({ details: { code: 'tracking_ref_conflict' } });
    await label(two, randomUUID(), tracking, 'carrier-b');
    // One parcel can retain this number in two provider namespaces.
    await label(two, randomUUID(), tracking, 'carrier-c');
    expect((await h.owner.query('SELECT provider_kind FROM public.shipment_external_refs WHERE shipment_id=$1 ORDER BY provider_kind', [two.shipment])).rows).toEqual([{ provider_kind: 'carrier-b' }, { provider_kind: 'carrier-c' }]);
    const concurrent = randomUUID();
    const results = await Promise.allSettled([label(two, randomUUID(), concurrent), label(three, randomUUID(), concurrent)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
  });
  it.each(['REPEATABLE READ', 'SERIALIZABLE'] as const)('refuses %s before operator or shared tracking writes', async isolation => {
    const f = await subject(), before = await census();
    const commands: [string, unknown[]][] = [
      ['SELECT public.fulfillment_operator_record_label($1,$2,$3,$4)', [randomUUID(), f.shipment, { providerKind: 'carrier-a', providerTrackingId: randomUUID() }, f.actor]],
      ['SELECT public.fulfillment_operator_hand_off($1,$2,$3,$4)', [randomUUID(), f.shipment, f.actor, {}]],
      ['SELECT public.fulfillment_operator_record_tracking($1,$2,$3,$4)', [randomUUID(), f.shipment, { status: 'exception' }, f.actor]],
      ["SELECT public.fulfillment_record_evidence($1,$2,'push','tracking',$3,$4,$5)", [randomUUID(), f.shipment, randomUUID(), { providerKind: 'carrier-a' }, at]],
    ];
    const db = await h.runtime.connect();
    try {
      for (const [sql, values] of commands) {
        await db.query('BEGIN ISOLATION LEVEL ' + isolation);
        await db.query('SELECT count(*) FROM public.shipment_external_refs');
        await expect(db.query(sql, values)).rejects.toMatchObject({ code: '22023', message: 'inventory_admission_isolation_unsupported' });
        await db.query('ROLLBACK');
        expect(await census()).toEqual(before);
      }
    } finally { await db.query('ROLLBACK'); db.release(); }
  });
  it('fences the shared writer and permits same-order spine replay with an explicit namespace', async () => {
    const one = await subject(), two = await subject(), tracking = randomUUID();
    await label(one, randomUUID(), tracking); await handoff(one);
    const spine = createPostgresFulfillmentShipmentSpinePort(h.runtime, { portKey: 'fixture-port', evidenceChannel: 'push' });
    const before = await census();
    await expect(h.runtime.query("SELECT public.fulfillment_record_evidence($1,$2,'push','tracking',$3,'{}',$4)", [randomUUID(), two.shipment, tracking, at]))
      .rejects.toMatchObject({ code: '22023', message: 'fulfillment_record_evidence_provider_kind_required' });
    expect(await census()).toEqual(before);
    await expect(spine.recordTracking({ idempotencyKey: randomUUID(), shipmentId: two.shipment, status: 'in_transit', externalRef: tracking, metadata: { providerKind: 'carrier-a' } }))
      .rejects.toThrow('Fulfillment shipment spine conflict');
    expect(await census()).toEqual(before);
    const request = { idempotencyKey: randomUUID(), shipmentId: one.shipment, status: 'in_transit' as const, externalRef: tracking, metadata: { providerKind: 'carrier-a' } };
    expect(await spine.recordTracking(request)).toMatchObject({ shipmentId: one.shipment, status: 'in_transit', replayed: false });
    const recorded = await census();
    expect(await spine.recordTracking(request)).toMatchObject({ shipmentId: one.shipment, status: 'in_transit', replayed: true });
    expect(await census()).toEqual(recorded);
    expect((await h.owner.query("SELECT provider_kind FROM public.shipment_external_refs WHERE ref_role='tracking' AND external_id=$1", [tracking])).rows).toEqual([{ provider_kind: 'carrier-a' }]);
    // Another provider's same number remains admissible, without inventing a status transition.
    await h.runtime.query("SELECT public.fulfillment_record_evidence($1,$2,'push','tracking',$3,$4,$5)", [randomUUID(), two.shipment, tracking, { providerKind: 'carrier-b' }, at]);
    expect((await h.owner.query('SELECT provider_kind FROM public.shipment_external_refs WHERE shipment_id=$1', [two.shipment])).rows).toEqual([{ provider_kind: 'carrier-b' }]);
  });
  it('serializes READ COMMITTED label and evidence writers with snapshots preceding the label', async () => {
    const one = await subject(), two = await subject(), tracking = randomUUID();
    const winner = await h.runtime.connect(), loser = await h.runtime.connect();
    let pending: Promise<{ error?: unknown; value?: unknown }> | undefined;
    try {
      for (const db of [winner, loser]) { await db.query('BEGIN ISOLATION LEVEL READ COMMITTED'); await db.query('SELECT count(*) FROM public.shipment_external_refs'); }
      await createPostgresFulfillmentShipmentCommandPort(winner).recordCommerceFulfillmentLabel({ idempotencyKey: randomUUID(), fulfillmentOrderId: one.shipment, actorUserId: one.actor, providerKind: 'carrier-a', providerTrackingId: tracking });
      const blocker = (await winner.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const waiter = (await loser.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = loser.query("SELECT public.fulfillment_record_evidence($1,$2,'push','tracking',$3,$4,$5)", [randomUUID(), two.shipment, tracking, { providerKind: 'carrier-a' }, at])
        .then(value => ({ value }), error => ({ error }));
      let blocked = false; const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if ((await h.owner.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked', [blocker, waiter])).rows[0].blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true); await winner.query('COMMIT');
      const committed = await census();
      expect(await pending).toMatchObject({ error: { code: '23505', message: 'commerce_fulfillment_tracking_ref_conflict' } });
      await loser.query('ROLLBACK'); expect(await census()).toEqual(committed);
      expect((await h.owner.query('SELECT shipment_id,provider_kind FROM public.shipment_external_refs WHERE external_id=$1', [tracking])).rows).toEqual([{ shipment_id: one.shipment, provider_kind: 'carrier-a' }]);
    } finally { await winner.query('ROLLBACK'); await loser.query('ROLLBACK'); if (pending) await pending; winner.release(); loser.release(); }
  });
  it.each(['dispatch', 'label'])('preserves non-tracking %s evidence at stronger isolation', async role => {
    const f = await subject(), db = await h.runtime.connect(), external = randomUUID(), key = randomUUID();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      const input = [key, f.shipment, role, external, { note: 'retained' }, at];
      const sql = "SELECT public.fulfillment_record_evidence($1,$2,'push',$3,$4,$5,$6) AS result";
      expect((await db.query(sql, input)).rows[0].result.replayed).toBe(false);
      expect((await db.query(sql, input)).rows[0].result.replayed).toBe(true);
      await db.query('COMMIT');
      expect((await h.owner.query('SELECT ref_role,provider_kind FROM public.shipment_external_refs WHERE shipment_id=$1', [f.shipment])).rows).toEqual([{ ref_role: role, provider_kind: null }]);
      expect((await h.owner.query('SELECT payload FROM public.fulfillment_shipment_operations WHERE idempotency_key=$1', [key])).rows[0].payload).toEqual({ channel: 'push', refRole: role, externalId: external });
    } finally { await db.query('ROLLBACK'); db.release(); }
  });
  it('hands off missing historical reservations with the named zero-consumption result and inert replay', async () => {
    const f = await stockSubject(false, true); await label(f); const key = randomUUID();
    const result = await handoff(f, key);
    expect(result).toMatchObject({ status: 'handed_over', consumedReservationCount: 0, reservationDisposition: 'reservations_not_recorded', replayed: false });
    expect((await h.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE id=$1', [f.reservation])).rows).toEqual([{ status: 'held' }]);
    expect((await h.owner.query("SELECT count(*)::int n FROM public.outbox_events WHERE event_type='commerce.fulfillment.handed_over' AND aggregate_id=$1", [f.order])).rows[0].n).toBe(1);
    const before = await census();
    expect(await handoff(f, key)).toEqual({ ...result, replayed: true });
    expect(await handoff(f)).toEqual({ ...result, replayed: true });
    expect(await census()).toEqual(before);
  });
  it.each([false, true])('consumes exactly the recorded purchase/renewal set once (renewal=%s)', async renewal => {
    const f = await stockSubject(renewal); await label(f);
    const recorded = (await h.owner.query('SELECT reservation_id FROM public.fulfillment_parcel_line_reservations a JOIN public.fulfillment_parcel_lines l ON l.id=a.line_id WHERE l.shipment_id=$1', [f.shipment])).rows;
    expect(recorded).toEqual([{ reservation_id: f.reservation }]);
    const unrelated = randomUUID();
    await h.owner.query("INSERT INTO public.fulfillment_inventory_reservations(id,purchase_order_id,operation_fingerprint,source_key,status,expires_at) VALUES($1,$2,repeat('a',64),$3,'held','2099-01-01T00:00:00Z')", [unrelated, f.order, f.source]);
    const results = await Promise.all([handoff(f), handoff(f)]);
    expect(results.map(r => r.replayed).sort()).toEqual([false, true]);
    expect(results.every(r => r.consumedReservationCount === 1 && r.reservationDisposition === 'recorded')).toBe(true);
    expect((await h.owner.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE id=ANY($1::uuid[]) ORDER BY id', [[f.reservation, unrelated]])).rows).toEqual([
      { id: f.reservation, status: 'consumed' }, { id: unrelated, status: 'held' },
    ].sort((a, b) => a.id.localeCompare(b.id)));
  });
  it('keeps the last unit unavailable to purchases and renewals after a racing handoff', async () => {
    const f = await stockSubject(false);
    await h.owner.query('UPDATE public.fulfillment_stock_current SET total_quantity=1,for_sale_quantity=1 WHERE source_key=$1', [f.source]);
    const budget = async () => (await h.runtime.query(`SELECT
      public.inventory_available_to_promise($1,$2,now(),false) AS purchase,
      public.inventory_available_to_promise($1,$2,now(),true) AS renewal,
      public.inventory_new_purchase_stock_preview($1,jsonb_build_array($2::text),now(),'14')->0 AS preview`,
    [f.source, f.sku])).rows[0];
    await label(f);
    expect(await budget()).toMatchObject({ purchase: { available_quantity: 0, hard_hold_quantity: 1 } });
    const results = await Promise.all([handoff(f), handoff(f)]);
    expect(results.map(r => r.replayed).sort()).toEqual([false, true]);
    const used = { for_sale_quantity: 1, hard_hold_quantity: 0, available_quantity: 0 };
    expect(await budget()).toMatchObject({
      purchase: used, renewal: used, preview: { providerForSale: 1, activeHolds: 0, availableForNewPurchases: 0 },
    });
  });
  it('locks only the mixed-source order pairs in source then SKU order even when the last source consumes first', async () => {
    const f = await stockSubject(false);
    // Source order opposes SKU order. The other two combinations are unrelated stock.
    const source = `z-${randomUUID()}`, sku = `A-${randomUUID()}`, reservation = randomUUID();
    await h.owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,
      reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      SELECT source,sku,100,100,0,'sellable',$5,'2099-01-01',source,source||sku,repeat('a',64)
      FROM (VALUES ($1::text,$4::text),($3::text,$2::text),($3,$4)) AS pairs(source,sku)`,
    [f.source, f.sku, source, sku, at]);
    await h.owner.query(`INSERT INTO public.fulfillment_inventory_reservations(id,purchase_order_id,operation_fingerprint,source_key,status)
      VALUES($1,$2,repeat('a',64),$3,'committed')`, [reservation, f.order, source]);
    await h.owner.query(`INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity)
      VALUES($1,repeat('a',64),$2,1)`, [reservation, sku]);
    const blocker = await h.owner.connect(), consumer = await h.runtime.connect(), observer = await h.owner.connect();
    const unlocked = async () => (await observer.query(`SELECT source_key,sku,pending_consumption::int AS units
      FROM public.fulfillment_stock_current WHERE source_key IN ($1,$2) ORDER BY source_key,sku FOR UPDATE SKIP LOCKED`,
    [f.source, source])).rows;
    const cross = [{ source_key: f.source, sku, units: 0 }, { source_key: source, sku: f.sku, units: 0 }];
    try {
      const holder = await postgresBackendPid(blocker), waiter = await postgresBackendPid(consumer);
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2 FOR UPDATE', [source, sku]);
      await consumer.query('BEGIN');
      // Pick the first trigger invocation explicitly, independent of the planner's UPDATE order.
      const consume = (id: string) => consumer.query("UPDATE public.fulfillment_inventory_reservations SET status='consumed',expires_at=NULL WHERE id=$1", [id]);
      const pending = consume(reservation).catch(error => error);
      await waitForPostgresBlocker(observer, waiter, holder);
      expect(await unlocked()).toEqual(cross);
      await blocker.query('ROLLBACK');
      expect(await pending).toMatchObject({ rowCount: 1 });
      expect(await unlocked()).toEqual(cross);
      await consume(f.reservation);
      await consumer.query('COMMIT');
      expect(await unlocked()).toEqual([cross[0], { source_key: f.source, sku: f.sku, units: 1 },
        { source_key: source, sku, units: 1 }, cross[1]]);
    } finally {
      await blocker.query('ROLLBACK'); await consumer.query('ROLLBACK');
      blocker.release(); consumer.release(); observer.release();
    }
  });
  it('refuses consumption without a count and leaves the reservation intact', async () => {
    const f = await stockSubject(false);
    await h.owner.query('DELETE FROM public.fulfillment_stock_current WHERE source_key=$1', [f.source]);
    const status = async () => (await h.runtime.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE id=$1', [f.reservation])).rows;
    const before = await status();
    await expect(h.runtime.query("UPDATE public.fulfillment_inventory_reservations SET status='consumed',expires_at=NULL WHERE id=$1",
      [f.reservation])).rejects.toMatchObject({ message: 'inventory_consumption_stock_missing', hint: expect.stringContaining('Restore') });
    expect(await status()).toEqual(before);
  });
  it('keeps delayed stock observations below the last safe quantity until the stock owner confirms that exact count', async () => {
    const f = await stockSubject(false);
    const writer = createPostgresFulfillmentStockSyncPort(h.runtime, { sourceKey: f.source, readLocalInventoryStock: async () => [] });
    const observation = (quantity: number) => ({
      requestKey: randomUUID(), inventoryClass: 'sellable' as const, lastSyncedAt: new Date().toISOString(), staleAfter: '2099-01-01T00:00:00Z',
      snapshot: { skuRef: f.sku, providerRef: 'warehouse', quantityKind: 'snapshot' as const, syncRunId: randomUUID(),
        collectedAt: at, revisionSource: 'collection' as const, sourceRevision: null, totalQuantity: quantity,
        forSaleQuantity: quantity, reservedOrUnavailableQuantity: 0 },
    });
    const current = async () => (await h.runtime.query(`SELECT for_sale_quantity, pending_consumption::int, sale_ceiling,
      last_consumed_reservation_id, idempotency_key FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2`,
    [f.source, f.sku])).rows[0];
    const confirm = async (key: string, consumed = f.reservation, source = f.source) => (await h.runtime.query(
      'SELECT public.inventory_confirm_stock_count($1,$2,$3,$4) AS changed', [source, f.sku, key, consumed])).rows[0].changed;
    const initial = observation(5);
    await writer.recordProviderStockCurrent(initial);
    await label(f);
    await handoff(f);
    const before = await current();
    expect(before).toMatchObject({ for_sale_quantity: 5, pending_consumption: 1, sale_ceiling: 4, last_consumed_reservation_id: f.reservation });
    await expect(confirm(initial.requestKey)).rejects.toThrow('inventory_stock_confirmation_stale');
    expect((await writer.recordProviderStockCurrent(initial)).replayed).toBe(true);
    expect(await current()).toEqual(before);
    const lower = observation(3), delayed = observation(5);
    await writer.recordProviderStockCurrent(lower);
    expect((await current()).sale_ceiling).toBe(2);
    await writer.recordProviderStockCurrentBatch!([delayed]);
    expect((await current()).sale_ceiling).toBe(2);
    await expect(confirm(lower.requestKey)).rejects.toThrow('inventory_stock_confirmation_stale');
    await expect(confirm(delayed.requestKey, randomUUID())).rejects.toThrow('inventory_stock_confirmation_stale');
    await expect(confirm(delayed.requestKey, f.reservation, randomUUID())).rejects.toThrow('inventory_stock_confirmation_stale');
    const corrected = observation(4);
    await writer.recordProviderStockCurrent(corrected);
    const acl = await h.owner.query(`SELECT p.prosecdef,
      has_function_privilege('anon',p.oid,'EXECUTE') AS anon,
      has_function_privilege('authenticated',p.oid,'EXECUTE') AS authenticated,
      has_function_privilege(to_regrole('service_role'),p.oid,'EXECUTE') AS service,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) WHERE grantee=0 AND privilege_type='EXECUTE') AS public
      FROM pg_proc p WHERE p.oid='public.inventory_confirm_stock_count(text,text,text,uuid)'::regprocedure`);
    expect(acl.rows).toEqual([{ prosecdef: false, anon: false, authenticated: false, service: profile === 'legacy' ? null : true, public: false }]);
    const unconfirmed = await current();
    expect(unconfirmed).toMatchObject({ for_sale_quantity: 4, pending_consumption: 1, sale_ceiling: 2 });
    await expect(h.actor(f.actor, db => db.query('SELECT public.inventory_confirm_stock_count($1,$2,$3,$4)',
      [f.source, f.sku, corrected.requestKey, f.reservation]))).rejects.toMatchObject({ code: '42501', message: expect.stringContaining('inventory_confirm_stock_count') });
    expect(await current()).toEqual(unconfirmed);
    expect(await confirm(corrected.requestKey)).toBe(true);
    expect(await confirm(corrected.requestKey)).toBe(false);
    expect(await current()).toMatchObject({ for_sale_quantity: 4, pending_consumption: 0, sale_ceiling: 4 });
    await writer.recordProviderStockCurrent(observation(5));
    expect((await current()).sale_ceiling).toBe(4);
    const zero = observation(0), restock = observation(1);
    await writer.recordProviderStockCurrentBatch!([zero, restock]);
    expect((await current()).sale_ceiling).toBe(0);
    await h.owner.query("UPDATE public.fulfillment_stock_current SET inventory_class='packaging' WHERE source_key=$1", [f.source]);
    await expect(confirm(restock.requestKey)).rejects.toThrow('inventory_stock_confirmation_stale');
    await h.owner.query("UPDATE public.fulfillment_stock_current SET last_synced_at='2000-01-01',stale_after='2000-01-02',inventory_class='sellable' WHERE source_key=$1", [f.source]);
    await expect(confirm(restock.requestKey)).rejects.toThrow('inventory_stock_confirmation_stale');
    const fresh = observation(1);
    await writer.recordProviderStockCurrent(fresh);
    expect(await confirm(fresh.requestKey)).toBe(true);
    expect((await current()).sale_ceiling).toBe(1);
  });
  it('rolls back a debit and fences a count confirmation waiting behind another consumption', async () => {
    const f = await stockSubject(false);
    const db = await h.runtime.connect(), other = await h.runtime.connect(), observer = await h.owner.connect();
    const update = "UPDATE public.fulfillment_inventory_reservations SET status='consumed',expires_at=NULL WHERE id=$1";
    const read = 'SELECT pending_consumption::int AS units, sale_ceiling FROM public.fulfillment_stock_current WHERE source_key=$1';
    try {
      await db.query('BEGIN');
      await db.query(update, [f.reservation]);
      expect((await db.query(read, [f.source])).rows).toEqual([{ units: 1, sale_ceiling: 99 }]);
      await db.query('ROLLBACK');
      expect((await other.query(read, [f.source])).rows).toEqual([{ units: 0, sale_ceiling: null }]);
      await db.query(update, [f.reservation]);
      const next = randomUUID(), countKey = randomUUID();
      await h.owner.query('UPDATE public.fulfillment_stock_current SET idempotency_key=$2 WHERE source_key=$1', [f.source, countKey]);
      await h.owner.query(`INSERT INTO public.fulfillment_inventory_reservations(id,purchase_order_id,operation_fingerprint,source_key,status)
        VALUES($1,$2,repeat('a',64),$3,'committed')`, [next, f.order, f.source]);
      await h.owner.query("INSERT INTO public.fulfillment_inventory_reservation_lines(reservation_id,operation_fingerprint,sku,quantity) VALUES($1,repeat('a',64),$2,1)", [next, f.sku]);
      const blocker = await postgresBackendPid(db), waiter = await postgresBackendPid(other);
      await db.query('BEGIN');
      await db.query(update, [next]);
      const result = other.query('SELECT public.inventory_confirm_stock_count($1,$2,$3,$4)', [f.source, f.sku, countKey, f.reservation]).catch(error => error);
      await waitForPostgresBlocker(observer, waiter, blocker);
      await db.query('COMMIT');
      expect(await result).toMatchObject({ message: 'inventory_stock_confirmation_stale' });
      expect((await other.query(read, [f.source])).rows).toEqual([{ units: 2, sale_ceiling: 98 }]);
    } finally { await db.query('ROLLBACK'); db.release(); other.release(); observer.release(); }
  });
  it('takes the exact consumer key before the parcel while a concurrent consumer resumes', async () => {
    const f = await stockSubject(false); await label(f); const key = randomUUID();
    const consumer = await h.runtime.connect(), handoffDb = await h.runtime.connect();
    const consumeKey = "jsonb_build_array('operator-handoff',$1::text,$2::uuid)::text";
    let pending: Promise<{ value?: unknown; error?: unknown }> | undefined;
    try {
      await consumer.query('BEGIN');
      await consumer.query(`SELECT pg_advisory_xact_lock(hashtextextended('parcel-consume-key|'||${consumeKey},0))`, [key, f.shipment]);
      const blocker = (await consumer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const waiter = (await handoffDb.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      pending = createPostgresFulfillmentShipmentCommandPort(handoffDb).handOffCommerceFulfillmentOrder({ idempotencyKey: key, fulfillmentOrderId: f.shipment, actorUserId: f.actor })
        .then(value => ({ value }), error => ({ error }));
      let blocked = false; const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if ((await h.owner.query('SELECT $1::int=ANY(pg_blocking_pids($2)) AS blocked', [blocker, waiter])).rows[0].blocked) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(blocked).toBe(true);
      // Resuming the actual consumer must not wait for a parcel held by handoff.
      await consumer.query(`SELECT public.fulfillment_consume_parcel_reservations(${consumeKey},$2::uuid)`, [key, f.shipment]);
      const stock = (await consumer.query('SELECT status,xmin::text AS version FROM public.fulfillment_inventory_reservations WHERE id=$1', [f.reservation])).rows;
      await consumer.query('COMMIT');
      expect(await pending).toMatchObject({ value: { status: 'handed_over', consumedReservationCount: 1 } });
      expect((await h.owner.query('SELECT status,xmin::text AS version FROM public.fulfillment_inventory_reservations WHERE id=$1', [f.reservation])).rows).toEqual(stock);
    } finally { await consumer.query('ROLLBACK'); if (pending) await pending; consumer.release(); handoffDb.release(); }
  });
  it('replays each recorded handoff result after an exception and another label/handoff', async () => {
    const f = await stockSubject(false), firstKey = randomUUID(), nextKey = randomUUID();
    await label(f); const first = await handoff(f, firstKey);
    expect(first.consumedReservationCount).toBe(1);
    await track(f, randomUUID(), 'exception'); await label(f);
    const relabelled = await census();
    expect(await handoff(f, firstKey)).toEqual({ ...first, status: 'label_created', replayed: true });
    expect(await census()).toEqual(relabelled);
    const next = await handoff(f, nextKey); expect(next.consumedReservationCount).toBe(0);
    expect(await handoff(f, firstKey)).toEqual({ ...first, replayed: true });
    expect(await handoff(f, nextKey)).toEqual({ ...next, replayed: true });
  });
  it('rolls back consumption and handoff when actor audit fails', async () => {
    const f = await stockSubject(false); await label(f); const key = randomUUID();
    const before = await census();
    await expect(port().handOffCommerceFulfillmentOrder({ idempotencyKey: key, fulfillmentOrderId: f.shipment, actorUserId: randomUUID() })).rejects.toMatchObject({ code: '23503' });
    expect(await census()).toEqual(before);
  });
  it('records delivery only after handoff, validates same-order tracking and refuses terminal regressions', async () => {
    const f = await subject(), other = await subject(), tracking = randomUUID();
    await expect(track(f, randomUUID(), 'delivered', at)).rejects.toMatchObject({ details: { code: 'tracking_before_handoff_forbidden' } });
    await label(f, randomUUID(), tracking); await label(other); await handoff(f);
    const before = await census();
    await expect(track(f, randomUUID(), 'in_transit', undefined, 'unknown')).rejects.toMatchObject({ details: { code: 'tracking_ref_not_active' } });
    expect(await census()).toEqual(before);
    await track(f, randomUUID(), 'in_transit', at, tracking);
    expect((await h.owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [f.shipment])).rows[0].delivered_at).toBeNull();
    await track(f, randomUUID(), 'delivered', at, tracking);
    await expect(track(f, randomUUID(), 'in_transit')).rejects.toMatchObject({ details: { code: 'tracking_after_delivered_forbidden' } });
    await expect(label(f)).rejects.toMatchObject({ details: { code: 'label_invalid_status' } });
  });
  it('rolls back arrival, alignment and schedule when the delivery actor audit fails', async () => {
    const f = await subject(); await openCase(h.owner, f); await label(f); await handoff(f);
    const before = await census();
    await expect(port().recordCommerceFulfillmentTrackingEvent({ idempotencyKey: randomUUID(), fulfillmentOrderId: f.shipment,
      actorUserId: randomUUID(), status: 'delivered', rawEvent: { occurredAt: '2026-09-04T12:00:00Z' } })).rejects.toMatchObject({ code: '23503' });
    expect(await census()).toEqual(before);
  });
  it('repairs explicit-zone arrival earlier on same/new key without replacing original evidence or side effects', async () => {
    const f = await subject(), key = randomUUID(); await label(f); await handoff(f);
    await track(f, key, 'delivered', '2026-11-10T14:00:00+02:00');
    const opBefore = (await h.owner.query('SELECT * FROM public.fulfillment_shipment_operations WHERE idempotency_key=$1', [key])).rows;
    const receiptsBefore = (await h.owner.query("SELECT * FROM public.fulfillment_operator_receipts WHERE kind='tracking' AND idempotency_key=$1", [key])).rows;
    await track(f, key, 'delivered', '2026-11-10T11:00:00Z');
    await Promise.all([track(f, randomUUID(), 'delivered', '2026-11-10T10:00:00Z'), track(f, randomUUID(), 'delivered', '2026-11-10T10:30:00Z')]);
    const before = await census();
    await track(f, key, 'delivered', '2026-11-11T10:00:00Z');
    expect(await census()).toEqual(before);
    expect((await h.owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [f.shipment])).rows[0].delivered_at.toISOString()).toBe('2026-11-10T10:00:00.000Z');
    expect((await h.owner.query('SELECT * FROM public.fulfillment_shipment_operations WHERE idempotency_key=$1', [key])).rows).toEqual(opBefore);
    expect((await h.owner.query("SELECT * FROM public.fulfillment_operator_receipts WHERE kind='tracking' AND idempotency_key=$1", [key])).rows).toEqual(receiptsBefore);
    expect((await h.owner.query('SELECT count(*)::int n FROM public.subscription_delivery_alignment_arrivals WHERE shipment_id=$1', [f.shipment])).rows[0].n).toBe(1);
    await expect(track(f, key, 'exception')).rejects.toMatchObject({ details: { code: 'tracking_idempotency_conflict' } });
  });
  it.each(['2026-11-10T01:00:00', '2026-99-99T01:00:00Z', 'invalid'])('falls back for non-explicit or invalid chronology %s', async raw => {
    const f = await subject(); await label(f); await handoff(f);
    const before = new Date((await h.owner.query('SELECT now() AS t')).rows[0].t);
    await track(f, randomUUID(), 'delivered', raw);
    const arrival = (await h.owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [f.shipment])).rows[0].delivered_at;
    expect(arrival.getTime()).toBeGreaterThanOrEqual(before.getTime());
  });
  it('serializes the same tracking key across parcels and keeps the losing parcel unchanged', async () => {
    const one = await subject(), two = await subject(); await label(one); await label(two); await handoff(one); await handoff(two);
    const key = randomUUID(), results = await Promise.allSettled([track(one, key, 'delivered', at), track(two, key, 'delivered', at)]);
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(r => r.status === 'rejected')).toHaveLength(1);
    expect((await h.owner.query("SELECT status FROM public.fulfillment_shipments WHERE id=ANY($1::uuid[]) ORDER BY status", [[one.shipment, two.shipment]])).rows).toEqual([{ status: 'delivered' }, { status: 'handed_over' }]);
  });
  it('extends a late cycle once, waits for actual replacement arrival and never moves the cycle earlier', async () => {
    const f = await subject(), sibling = await replacement(h.owner, f); await openCase(h.owner, f);
    const next = async () => (await h.owner.query('SELECT status,next_cycle_at FROM public.subscriptions WHERE id=$1', [f.subscription])).rows[0];
    const before = await next(); await label(f); await handoff(f); await track(f, randomUUID(), 'delivered', '2026-09-04T12:00:00Z');
    expect(await next()).toEqual(before);
    const current = { ...f, shipment: sibling }; await label(current); await handoff(current);
    expect((await h.owner.query('SELECT delivered_at FROM public.fulfillment_shipments WHERE id=$1', [sibling])).rows[0].delivered_at).toBeNull();
    expect(await next()).toEqual(before);
    const key = randomUUID(); await track(current, key, 'delivered', '2026-09-08T12:00:00Z');
    expect(await next()).toEqual({ status: 'active', next_cycle_at: new Date('2026-10-06T12:00:00Z') });
    await track(current, key, 'delivered', '2026-09-01T12:00:00Z');
    await track(current, randomUUID(), 'delivered', '2026-10-01T12:00:00Z');
    expect(await next()).toEqual({ status: 'active', next_cycle_at: new Date('2026-10-06T12:00:00Z') });
    expect((await h.owner.query('SELECT * FROM public.subscription_pause_windows WHERE subscription_id=$1', [f.subscription])).rows).toEqual([]);
  });
  it('keeps captured document failure fail-soft after another connection observes committed handoff', async () => {
    const f = await stockSubject(false); await label(f); const observed: { parcel: string; reservation: string }[] = [];
    const wrapped = withAccountingInvoiceShadowTrigger(port(), { providerKind: 'captured', keys: { shadow: key => `${key}:document`, paid: key => key, handoff: key => key },
      invoicePolicyReader: { async readOrderInvoicePolicy(lookup) { expect(lookup).toEqual({ by: 'fulfillmentOrder', fulfillmentOrderId: f.shipment }); return 'issue'; } },
      accountingPort: { async requestInvoiceIssueFromFulfillmentHandoff() {
        observed.push({ parcel: (await h.owner.query('SELECT status FROM public.fulfillment_shipments WHERE id=$1', [f.shipment])).rows[0].status,
          reservation: (await h.owner.query('SELECT status FROM public.fulfillment_inventory_reservations WHERE id=$1', [f.reservation])).rows[0].status });
        throw new Error('Captured document refusal');
      } } });
    const request = { idempotencyKey: randomUUID(), fulfillmentOrderId: f.shipment, actorUserId: f.actor };
    expect(await wrapped.handOffCommerceFulfillmentOrder(request)).toMatchObject({ status: 'handed_over', replayed: false });
    expect(await wrapped.handOffCommerceFulfillmentOrder(request)).toMatchObject({ status: 'handed_over', replayed: true });
    expect(observed).toEqual([{ parcel: 'handed_over', reservation: 'consumed' }, { parcel: 'handed_over', reservation: 'consumed' }]);
  });
  it('keeps latest-operation conversion, server actor and current-parcel tracking compatible', async () => {
    const f = await stockSubject(false), sibling = await replacement(h.owner, f), tracking = randomUUID();
    await createPostgresDestinationPort(h.runtime).registerOrder({ idempotencyKey: randomUUID(), orderId: f.order, address: { recipientName: 'Unit', line1: 'Street', city: 'Example', postalCode: '00000', country: 'ZZ' }, now: at });
    await h.owner.query("UPDATE public.commerce_orders SET metadata=$2 WHERE id=$1", [f.order, { orderDraftSnapshot: { context: { mode: 'one_time' }, lines: [{ sku: 'UNIT', quantity: 1, title: 'Unit' }] } }]);
    await h.owner.query("INSERT INTO public.commerce_settlement_intents(order_id,channel_key,status,amount_minor,currency_code,open_idempotency_key,settled_at) VALUES($1,'sandbox','settled',900,'XXX',$2,'2026-11-10T12:00:00Z')", [f.order, randomUUID()]);
    await label(f, randomUUID(), tracking); await label({ ...f, shipment: sibling }, randomUUID(), tracking);
    const reads = createPostgresFulfillmentCommerceReadPort({ executor: h.runtime, policy: { evaluateCommerceFulfillmentEligibility }, orderMode: () => 'one_time' });
    const current = await reads.getCommerceFulfillmentOrderDetail({ fulfillmentOrderId: sibling.toUpperCase() });
    if (!current || !('order' in current)) throw new Error('Expected native shipment detail');
    expect(current.order.latestOperation).toMatchObject({ type: 'label_created', actorUserId: f.actor });
    expect(JSON.stringify(current)).not.toContain('private evidence');
    // The old sibling no longer presents the tracking number reattributed to this parcel.
    const original = await reads.getCommerceFulfillmentOrderDetail({ fulfillmentOrderId: f.shipment });
    if (!original || !('order' in original)) throw new Error('Expected original shipment detail');
    expect(original.order.providerTrackingId).toBeNull();
    await track({ ...f, shipment: sibling }, randomUUID(), 'exception');
    const exception = await reads.getCommerceFulfillmentOrderDetail({ fulfillmentOrderId: sibling });
    if (!exception || !('order' in exception)) throw new Error('Expected exception shipment detail');
    expect(exception.order.latestOperation).toMatchObject({ type: 'tracking_event_recorded' });
  });
  it('canonicalizes UUID values and preserves strict replay for ordinary arrival keys', async () => {
    const f = await subject(), key = randomUUID(); await label({ ...f, shipment: f.shipment.toUpperCase(), actor: f.actor.toUpperCase() }, key);
    expect(await label(f, key)).toMatchObject({ fulfillmentOrderId: f.shipment, replayed: true });
    const ordinary = randomUUID();
    await h.runtime.query('SELECT public.fulfillment_record_alignment_arrival($1,$2,$3,$4)', [ordinary, f.shipment, at, 'evidence:ordinary']);
    await expect(h.runtime.query('SELECT public.fulfillment_record_alignment_arrival($1,$2,$3,$4)', [ordinary, f.shipment, '2026-11-09T12:00:00Z', 'evidence:ordinary'])).rejects.toMatchObject({ code: '23505' });
    await h.owner.query('UPDATE public.fulfillment_shipments SET delivered_at=NULL WHERE id=$1', [f.shipment]);
    const before = await census();
    await h.runtime.query('SELECT public.fulfillment_record_alignment_arrival($1,$2,$3,$4)', [ordinary, f.shipment, at, 'evidence:ordinary']);
    expect(await census()).toEqual(before);
  });
});
