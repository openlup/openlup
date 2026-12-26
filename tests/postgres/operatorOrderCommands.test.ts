import { createPostgresDeliveryContactReadPort } from '@openlup/platform/fulfillment/native';
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresCommerceOmsControlPlane, createPostgresCommerceOmsPort } from '@openlup/platform/commerce/server/postgres';
import { composeAdminPortalActions } from '../../examples/neutral-store/host/admin-composition.ts';
import { composeOrderTransitions } from '../../examples/neutral-store/host/e4-composition.ts';
import { createSessions } from '../../examples/neutral-store/host/sessions.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { lifecycleInstallation, lifecycleProfiles, type LifecycleInstallation } from './subscriptionLifecycleClosureFixture.js';
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from '../helpers/postgresContainer.js';

const address = { recipientName: 'Corrected recipient', contactEmail: 'corrected@example.test', contactPhone: '+0000002',
  line1: 'Corrected street 2', line2: 'Second line', city: 'Example', postalCode: '00002', country: 'zz' };
const baseline = { schemaVersion: 1, source: 'checkout', revision: 1, recipientName: 'Initial recipient', contactEmail: 'initial@example.test',
  contactPhone: '+0000001', line1: 'Initial street 1', line2: null, city: 'Example', postalCode: '00001', country: 'ZZ',
  selectedDelivery: { providerKind: 'warehouse-a', carrierKind: 'carrier-a', service: 'service-a', deliveryKind: 'courier' },
  deliveryInstructions: 'Front door', courierInstructions: null };

const AT = '2026-11-10T12:00:00.000Z';
type Executor = Pool | PoolClient;
async function value(db: Executor, sql: string, args: unknown[] = []) {
  return (await db.query(sql, args)).rows[0].value;
}
// Source-pinned command witnesses: one audit, payment aggregate before status,
// exact reservation release, manual status-only refund and genuine refund duty.
for (const profile of lifecycleProfiles) describe(`operator order commands on ${profile}`, () => {
  let h: LifecycleInstallation;
  beforeAll(async () => { h = await lifecycleInstallation(profile); }, postgresSetupTimeoutMs);
  afterAll(() => h?.close(), postgresTeardownTimeoutMs);

  async function subject(status = 'pending_payment', linked = false) {
    const client = randomUUID(), order = randomUUID(), actor = randomUUID(), subscription = randomUUID(), cycle = randomUUID();
    await h.owner.query('INSERT INTO public.clients(id,email) VALUES($1,$2)', [client, `${client}@example.invalid`]);
    await h.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [actor]);
    if (linked) {
      await h.owner.query("INSERT INTO public.subscriptions(id,client_id,cadence_days,next_cycle_at) VALUES($1,$2,28,'2026-12-01T00:00:00Z')", [subscription, client]);
      await h.owner.query("INSERT INTO public.subscription_cycles(id,subscription_id,scheduled_at,status) VALUES($1,$2,'2026-11-10T00:00:00Z','payment_pending')", [cycle, subscription]);
    }
    await h.owner.query(`WITH o AS (INSERT INTO public.commerce_orders(id,client_id,subscription_cycle_id,status,currency_code,total_amount_minor)
      VALUES($1,$2,$3,$4,'XTS',200) RETURNING id)
      INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT id,1,2,100,200 FROM o`, [order, client, linked ? cycle : null, status]);
    const intent = randomUUID();
    await h.owner.query("INSERT INTO public.commerce_settlement_intents(id,order_id,channel_key,amount_minor,currency_code,open_idempotency_key) VALUES($1,$2,'sandbox',200,'XTS',$3)", [intent, order, intent]);
    return { order, actor, intent, subscription: linked ? subscription : null };
  }
  type Subject = Awaited<ReturnType<typeof subject>>;
  const cancel = (f: Subject, key = randomUUID(), reason = 'buyer request') => value(h.runtime, 'SELECT public.oms_cancel_unpaid_order($1,$2,$3,$4) AS value', [key, f.order, reason, f.actor]);
  const mark = (f: Subject, key = randomUUID(), reason = 'external refund') => value(h.runtime, 'SELECT public.oms_mark_refunded($1,$2,$3,$4) AS value', [key, f.order, reason, f.actor]);
  const audit = async (f: Subject) => (await h.owner.query('SELECT operation_type,idempotency_key,payload FROM public.commerce_order_operations WHERE order_id=$1 ORDER BY id', [f.order])).rows;
  const events = async (f: Subject) => (await h.owner.query("SELECT event_type,payload,metadata FROM public.outbox_events WHERE aggregate_id=$1 AND event_type IN ('commerce.order.cancelled','commerce.order.refunded') ORDER BY id", [f.order])).rows;
  const snapshot = async (f: Subject) => (await h.owner.query(`SELECT to_jsonb(o) AS order_row,to_jsonb(i) AS intent_row,
    (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM public.payment_simulator_attempts a WHERE a.settlement_intent_id=i.id) AS attempts,
    (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM public.payment_truth_events e WHERE e.settlement_intent_id=i.id) AS truth
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id WHERE o.id=$1`, [f.order])).rows;
  const subscription = async (f: Subject) => (await h.owner.query('SELECT to_jsonb(s) AS row FROM public.subscriptions s WHERE id=$1', [f.subscription])).rows;
  const attempt = (f: Subject) => value(h.runtime, 'SELECT public.payment_simulator_begin_attempt($1,$2,$3,\'{}\',$4) AS value', [randomUUID(), f.intent, 'a'.repeat(64), AT]);
  const observe = (id: string, outcome: string, db: Executor = h.runtime) => value(db, 'SELECT public.payment_simulator_record_observation($1,$2,$3,$4,$5) AS value', [id, randomUUID(), 'b'.repeat(64), outcome, AT]);
  const capture = async (f: Subject, id: string, db: Executor = h.runtime) => {
    const e = await observe(id, 'captured', db);
    return value(db, `SELECT public.payment_truth_ingest_event($1,$2,$3,$4,'captured',200,'XTS',$5,NULL,NULL,$6,'payment_failed','/recover','payment_recovered') AS value`,
      [`sandbox:${e.id}`, 'c'.repeat(64), randomUUID(), f.intent, AT, { attemptRef: id, sourceReference: e.id, sourceKind: 'accepted_event', observedStatus: 'captured', observedAt: AT, payloadFingerprint: 'b'.repeat(64) }]);
  };

  it.each([
    ['operator.cancelUnpaid', 'pending_payment', 'cancelled', 'order_cancelled'],
    ['operator.externalRefund', 'paid', 'refunded', 'order_refunded'],
  ] as const)('checks current Commerce authority, intent and replay for %s', async (operation, initial, status, type) => {
    const f = await subject(initial), supervisor = randomUUID();
    for (const id of [f.actor, supervisor]) {
      await h.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [id, `${id}@example.invalid`]);
      await h.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
        VALUES($1,'admin','active','legacy',now())`, [id]);
    }
    // Even a previously admitted session must pass the live Commerce resolver again.
    const authorizeOperator = async () => true;
    const transition = composeOrderTransitions(h.runtime, authorizeOperator)[operation]!;
    const admin = composeAdminPortalActions({ pool: h.runtime, sessions: createSessions(false), authorizeOperator });
    const ctx = { actor: { operatorRef: f.actor, customerRef: null }, config: configurations.supplements!, commandKey: randomUUID() };
    const unrostered = { ...ctx, actor: { ...ctx.actor, operatorRef: supervisor } };
    const request = { orderRef: f.order, confirmed: true, reason: 'Reviewed case 42' };
    const before = await snapshot(f);
    for (const invalid of [{ confirmed: false }, { reason: '  ' }])
      expect(await transition({ ...request, ...invalid }, ctx)).toEqual({ ok: false, code: 'starter_input_invalid' });
    expect(await transition(request, unrostered)).toEqual({ ok: false, code: 'operator_required' });
    expect(await admin['operator.omsAddNote']!({ orderId: f.order, note: 'Unattributed' }, unrostered))
      .toEqual({ ok: false, code: 'operator_required' });
    expect(await admin['operator.omsGetOrderDetail']!({ orderId: f.order }, unrostered)).toMatchObject({
      ok: true, value: { order: { actionEligibility: { addNote: { allowed: false }, cancelOrder: { allowed: false }, markRefunded: { allowed: false } } } },
    });
    expect(await snapshot(f)).toEqual(before);
    expect(await audit(f)).toEqual([]);
    expect((await h.owner.query('SELECT id FROM public.commerce_order_notes WHERE order_id=$1', [f.order])).rows).toEqual([]);

    // Drop the first reply. The same request recovers the outcome without a second effect.
    await transition(request, ctx);
    const after = await snapshot(f);
    expect(await transition(request, ctx)).toMatchObject({ ok: true, replayed: true, value: { orderId: f.order, status } });
    expect(await admin['operator.omsGetOrderDetail']!({ orderId: f.order }, ctx)).toMatchObject({
      ok: true, value: { order: { status, operations: [{
        type: status === 'cancelled' ? 'order_cancelled_manual' : 'order_marked_refunded',
        actorUserId: f.actor, payload: { reason: request.reason },
      }] } },
    });
    await h.owner.query("SELECT public.platform_revoke_human_membership($1,$2,'removed')", [supervisor, f.actor]);
    expect(await transition(request, ctx)).toEqual({ ok: false, code: 'operator_required' });
    const fresh = await subject(initial);
    expect(await transition({ ...request, orderRef: fresh.order }, { ...ctx, commandKey: randomUUID() })).toEqual({ ok: false, code: 'operator_required' });
    expect(await audit(fresh)).toEqual([]);
    expect(await snapshot(f)).toEqual(after);
    expect(await events(f)).toEqual([]);
    expect((await h.owner.query('SELECT actor_id,operation_type,idempotency_key,payload FROM public.commerce_order_operations WHERE order_id=$1', [f.order])).rows)
      .toEqual([{ actor_id: f.actor, operation_type: type, idempotency_key: ctx.commandKey, payload: { reason: request.reason } }]);
  });

  it('keeps the actual runtime restricted and private attempts behind the owned command', async () => {
    if (profile === 'legacy') return;
    expect((await h.runtime.query('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user')).rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await expect(h.runtime.query('SELECT * FROM public.payment_simulator_attempts')).rejects.toMatchObject({ code: '42501' });
    await expect(h.runtime.query('SELECT * FROM public.fulfillment_purchase_reservation_receipts')).rejects.toMatchObject({ code: '42501' });
  });

  it.each(['dispatched', 'indeterminate', 'captured'] as const)('refuses %s attempts atomically', async state => {
    const f = await subject(), a = await attempt(f);
    if (state !== 'dispatched') await observe(a.id, state);
    const before = await snapshot(f);
    await expect(cancel(f)).rejects.toMatchObject({ code: '23505' });
    expect(await snapshot(f)).toEqual(before); expect(await audit(f)).toEqual([]); expect(await events(f)).toEqual([]);
  });

  it.each(['captured', 'indeterminate'] as const)('refuses independent %s truth even without an active attempt', async outcome => {
    const f = await subject();
    await h.owner.query(`INSERT INTO public.payment_truth_events(source_event_id,event_fingerprint,ingest_idempotency_key,settlement_intent_id,outcome,amount_minor,currency_code,source_evidence,occurred_at)
      VALUES($1,$2,$3,$4,$5,200,'XTS','{}',$6)`, [randomUUID(), 'c'.repeat(64), randomUUID(), f.intent, outcome, AT]);
    const before = await snapshot(f); await expect(cancel(f)).rejects.toMatchObject({ code: '23505' });
    expect(await snapshot(f)).toEqual(before); expect(await audit(f)).toEqual([]);
  });

  it('refuses settled payment despite a stale pending order status', async () => {
    const f = await subject();
    await h.owner.query("UPDATE public.commerce_settlement_intents SET status='settled',settled_at=$2 WHERE id=$1", [f.intent, AT]);
    await expect(cancel(f)).rejects.toMatchObject({ code: '23505' }); expect(await audit(f)).toEqual([]);
  });

  it.each(['cancel', 'contact'] as const)('keeps cancellation terminal with %s first and retains earlier receipts', async first => {
    const f = await subject(), editor = randomUUID();
    await h.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Editor')", [editor]);
    await h.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [editor, editor + '@example.invalid']);
    await h.owner.query('UPDATE public.commerce_orders SET metadata=$2 WHERE id=$1', [f.order, { runtimeFinalize: { deliveryContact: baseline } }]);
    const read = () => createPostgresDeliveryContactReadPort(h.runtime).resolve(f.order);
    const before = await read();
    expect(before.contact).toEqual(baseline);
    const port = createPostgresCommerceOmsPort(h.runtime);
    const input = { idempotencyKey: randomUUID(), orderId: f.order, actorUserId: editor, address,
      expectedRevision: before.contact!.revision, expectedContactDigest: before.contactDigest! };
    const reduced = () => createPostgresCommerceOmsControlPlane(h.runtime).getOrderDetail({ view: 'control_plane_v1', orderId: f.order });
    const accepted = first === 'contact' ? await port.updateShippingAddress(input) : null;
    expect(await reduced()).toMatchObject({ order: { status: 'pending_payment' }, operations: [] });
    const retained = await read();
    expect(retained.contact?.revision).toBe(accepted ? 2 : 1);
    if (first === 'cancel') {
      const cancelling = await h.runtime.connect(), correcting = await h.runtime.connect();
      let pending: Promise<unknown> | undefined;
      try {
        await cancelling.query('BEGIN');
        expect(await value(cancelling, 'SELECT public.oms_cancel_unpaid_order($1,$2,$3,$4) AS value',
          [randomUUID(), f.order, 'buyer request', f.actor])).toMatchObject({ status: 'cancelled' });
        const pid = (await correcting.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
        pending = createPostgresCommerceOmsPort(correcting).updateShippingAddress(input)
          .then(result => ({ result }), error => ({ error }));
        await expect.poll(async () => (await h.owner.query('SELECT cardinality(pg_blocking_pids($1)) AS n', [pid])).rows[0].n)
          .toBeGreaterThan(0);
        await cancelling.query('COMMIT');
        expect(await pending).toMatchObject({ error: { details: { reason: 'order_cancelled' } } });
      } finally {
        await cancelling.query('ROLLBACK');
        await pending;
        cancelling.release();
        correcting.release();
      }
    } else {
      expect(await cancel(f)).toMatchObject({ status: 'cancelled' });
    }
    const decisions = await audit(f);
    expect(decisions.map(row => row.operation_type).sort()).toEqual(accepted ? ['order_cancelled', 'shipping_address_updated'] : ['order_cancelled']);
    if (accepted) expect(await port.updateShippingAddress(input)).toEqual({ ...accepted, replayed: true, result: 'replayed' });
    await expect(port.updateShippingAddress({ ...input, idempotencyKey: randomUUID(),
      expectedRevision: retained.contact!.revision, expectedContactDigest: retained.contactDigest! }))
      .rejects.toMatchObject({ details: { reason: 'order_cancelled', code: '55000' } });
    expect(await reduced()).toMatchObject({ order: { status: 'cancelled' },
      operations: [{ action: 'order_cancelled', actorId: f.actor }] });
    const rich = await port.getOrderDetail({ orderId: f.order });
    expect(rich?.order.status).toBe('cancelled');
    expect(rich?.order.operations.map(op => [op.type, op.actorUserId])).toEqual(accepted
      ? [['order_cancelled_manual', f.actor], ['shipping_address_updated', editor]]
      : [['order_cancelled_manual', f.actor]]);
    expect(await read()).toEqual(retained);
    expect(await audit(f)).toEqual(decisions);
    expect((await h.owner.query('SELECT count(*)::int AS n FROM public.fulfillment_contact_correction_receipts WHERE order_id=$1',
      [f.order])).rows).toEqual([{ n: accepted ? 1 : 0 }]);
  });

  it('cancels only unpaid work with one audit, concurrent replay/conflicts and no subscription change', async () => {
    const f = await subject('pending_payment', true), before = await subscription(f), key = randomUUID();
    const a = await attempt(f); await observe(a.id, 'expired');
    const answers = await Promise.all([createPostgresCommerceOmsPort(h.runtime).cancelOrder({ idempotencyKey: key, orderId: f.order, actorUserId: f.actor, reason: 'buyer request' }), cancel(f, key)]);
    expect(answers.map(x => x.replayed).sort()).toEqual([false, true]);
    expect(await audit(f)).toEqual([{ operation_type: 'order_cancelled', idempotency_key: key, payload: { reason: 'buyer request' } }]);
    expect(await events(f)).toEqual([]); expect(await subscription(f)).toEqual(before);
    await expect(cancel(f, key, 'changed')).rejects.toMatchObject({ code: '23505' });
    const other = await subject(); await expect(cancel(other, key)).rejects.toMatchObject({ code: '23505' });
    expect(await cancel(f)).toMatchObject({ replayed: true }); expect(await audit(f)).toHaveLength(1);
    await expect(attempt(f)).rejects.toThrow('payment_simulator_order_not_payable');
  });

  it('releases exactly the selected purchase holds once, retaining other orders and terminal holds', async () => {
    const f = await subject(), other = await subject(), sku = randomUUID(), source = randomUUID();
    await h.owner.query("INSERT INTO public.catalog_products(id,slug,name) VALUES($1::uuid,$1::text,'Unit')", [sku]);
    await h.owner.query("INSERT INTO public.catalog_skus(id,product_id,sku,title) VALUES($1::uuid,$1::uuid,$1::text,'Unit')", [sku]);
    await h.owner.query(`INSERT INTO public.fulfillment_stock_current(source_key,sku,total_quantity,for_sale_quantity,reserved_unavailable_quantity,inventory_class,last_synced_at,stale_after,sync_run_id,idempotency_key,operation_fingerprint)
      VALUES($1,$2,100,100,0,'sellable',$3,'2099-01-01T00:00:00Z',$1,$1,$4)`, [source, sku, AT, 'd'.repeat(64)]);
    const reserve = async (target: Subject) => {
      await h.owner.query('UPDATE public.commerce_order_items SET sku_id=$2 WHERE order_id=$1', [target.order, sku]);
      const item = (await h.owner.query('SELECT id FROM public.commerce_order_items WHERE order_id=$1', [target.order])).rows[0].id;
      const r = await value(h.runtime, `SELECT public.fulfillment_reserve_purchase_order_items($1,$2,$3,$4,'created','2099-01-01T00:00:00Z','{}',$5) AS value`, [randomUUID(), target.order, source, JSON.stringify([{ orderItemId: item, skuId: sku, quantity: 2 }]), AT]);
      return r.reservations[0].reservationId as string;
    };
    const one = await reserve(f), two = await reserve(f), foreign = await reserve(other);
    await value(h.runtime, "SELECT public.fulfillment_release_purchase_reservation($1,$2,'prior','{}',$3) AS value", [randomUUID(), two, AT]);
    const beforeTerminal = (await h.owner.query('SELECT to_jsonb(r) AS row FROM public.fulfillment_inventory_reservations r WHERE id=$1', [two])).rows;
    const key = randomUUID(); await cancel(f, key); await cancel(f, key);
    expect((await h.owner.query('SELECT id,status FROM public.fulfillment_inventory_reservations WHERE id=ANY($1) ORDER BY id', [[one, two, foreign]])).rows)
      .toEqual([{ id: one, status: 'released' }, { id: two, status: 'released' }, { id: foreign, status: 'held' }].sort((a, b) => a.id.localeCompare(b.id)));
    expect((await h.owner.query('SELECT to_jsonb(r) AS row FROM public.fulfillment_inventory_reservations r WHERE id=$1', [two])).rows).toEqual(beforeTerminal);
    const receipts = (await h.owner.query("SELECT idempotency_key,command,result FROM public.fulfillment_purchase_reservation_receipts WHERE command->'metadata'->>'operatorCancellationKey'=$1", [key])).rows;
    expect(receipts).toHaveLength(1); expect(receipts[0].command).toMatchObject({ reservationId: one, action: 'release' });
    expect(await value(h.runtime, "SELECT public.fulfillment_release_purchase_reservation($1,$2,'buyer request',$3,$4) AS value", [receipts[0].idempotency_key, one, { operatorCancellationKey: key }, AT])).toMatchObject({ replayed: true, status: 'released' });
  });

  async function blocked() {
    for (let i = 0; i < 200; i++) {
      if ((await h.owner.query("SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND query LIKE '%oms_cancel_unpaid_order%' AND pid<>pg_backend_pid()")).rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('cancellation did not reach the aggregate lock');
  }
  it('serializes concurrent capture before cancellation and refuses without an audit', async () => {
    const f = await subject(), a = await attempt(f), db = await h.owner.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await db.query('BEGIN'); await db.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE', [f.order]);
      pending = cancel(f).then(result => ({ result }), error => ({ error }));
      await blocked(); await capture(f, a.id, db); await db.query('COMMIT');
      expect(await pending).toMatchObject({ error: { code: '23505' } }); expect(await audit(f)).toEqual([]);
    } finally { await db.query('ROLLBACK'); db.release(); await pending; }
  });
  it('lets a linked capture holding the order acquire its parent before cancellation refuses', async () => {
    const f = await subject('pending_payment', true), a = await attempt(f), db = await h.owner.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await db.query('BEGIN'); await db.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE', [f.order]);
      pending = cancel(f).then(result => ({ result }), error => ({ error }));
      await blocked();
      // Payment settlement owns the order before asking for the subscription. A cancellation
      // waiting on that order must leave this parent available, rather than deadlock.
      expect((await db.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE NOWAIT', [f.subscription])).rowCount).toBe(1);
      await capture(f, a.id, db); await db.query('COMMIT');
      expect(await pending).toMatchObject({ error: { code: '23505' } }); expect(await audit(f)).toEqual([]);
    } finally { await db.query('ROLLBACK'); db.release(); await pending; }
  });
  it('finishes cancellation while the checkout owner holds the subscription parent', async () => {
    const f = await subject('pending_payment', true), before = await subscription(f);
    const parent = await h.owner.connect(), command = await h.runtime.connect();
    try {
      await parent.query('BEGIN'); await parent.query('SELECT id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [f.subscription]);
      // Checkout compensation may own the parent before requesting the order mutex. The
      // completed cancellation must not need that parent at any later step.
      await command.query("BEGIN; SET LOCAL lock_timeout='2s'");
      expect(await value(command, 'SELECT public.oms_cancel_unpaid_order($1,$2,$3,$4) AS value', [randomUUID(), f.order, 'buyer request', f.actor]))
        .toMatchObject({ status: 'cancelled', replayed: false });
      await command.query('COMMIT'); await parent.query('ROLLBACK');
      expect(await subscription(f)).toEqual(before); expect(await audit(f)).toHaveLength(1);
    } finally { await command.query('ROLLBACK'); await parent.query('ROLLBACK'); command.release(); parent.release(); }
  });
  it('detects a changed subscription aggregate after waiting for the order lock', async () => {
    const f = await subject(), linked = await subject('pending_payment', true), db = await h.owner.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await db.query('BEGIN'); await db.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE', [f.order]);
      pending = cancel(f).then(result => ({ result }), error => ({ error }));
      await blocked();
      const cycle = (await db.query('SELECT subscription_cycle_id FROM public.commerce_orders WHERE id=$1', [linked.order])).rows[0].subscription_cycle_id;
      await db.query('UPDATE public.commerce_orders SET subscription_cycle_id=$2 WHERE id=$1', [f.order, cycle]); await db.query('COMMIT');
      expect(await pending).toMatchObject({ error: { code: '55000' } }); expect(await audit(f)).toEqual([]);
    } finally { await db.query('ROLLBACK'); db.release(); await pending; }
  });
  it('retains a capture after accepted cancellation as review-required without settlement', async () => {
    const f = await subject(), a = await attempt(f); await observe(a.id, 'expired'); await cancel(f);
    const answer = await capture(f, a.id);
    expect(answer.event).toMatchObject({ state: 'open', outcome: 'captured', applicationStatus: 'review_required' });
    expect(answer.financial.orderStatus).toBe('cancelled'); expect(answer.effects.paymentResultRecorded).toBe(false);
    await expect(cancel(f)).rejects.toMatchObject({ code: '23505' }); expect(await audit(f)).toHaveLength(1);
  });

  it('replays a matching shared receipt with the stored current order status without a new refund', async () => {
    const f = await subject(), key = randomUUID();
    await cancel(f, key, 'external refund');
    const before = await snapshot(f);
    expect(await createPostgresCommerceOmsPort(h.runtime).markRefunded({ idempotencyKey: key, orderId: f.order, actorUserId: f.actor, reason: 'external refund' }))
      .toMatchObject({ status: 'cancelled', replayed: true });
    expect(await snapshot(f)).toEqual(before); expect(await audit(f)).toHaveLength(1); expect(await events(f)).toEqual([]);
    await expect(mark(f, key, 'changed')).rejects.toMatchObject({ code: '23505' });
  });

  it.each([
    ['object', '{"retained":{"value":1},"source":"previous"}'],
    ['array', '[{"retained":1},null]'],
    ['JSON null', 'null'],
    ['SQL NULL', null]
  ] as const)('keeps manual refund status-only for %s metadata and preserves replay', async (shape, metadata) => {
    const f = await subject('paid', true), key = randomUUID(), before = await subscription(f);
    // SQL NULL is a defensive fixture: the canonical column is NOT NULL.
    // Only the fixture owner relaxes it, and the runtime command restores an object.
    if (shape === 'SQL NULL') await h.owner.query('ALTER TABLE public.commerce_orders ALTER COLUMN metadata DROP NOT NULL');
    try {
      await h.owner.query('UPDATE public.commerce_orders SET metadata=$2::jsonb WHERE id=$1', [f.order, metadata]);
      expect(await mark(f, key)).toMatchObject({ status: 'refunded', replayed: false });
    } finally {
      if (shape === 'SQL NULL') await h.owner.query('ALTER TABLE public.commerce_orders ALTER COLUMN metadata SET NOT NULL');
    }
    const stored = (await h.owner.query('SELECT metadata FROM public.commerce_orders WHERE id=$1', [f.order])).rows[0].metadata;
    expect(stored.source).toBe('admin_manual_refund');
    if (shape === 'object') expect(stored.retained).toEqual({ value: 1 });
    else expect(stored.previousMetadata).toEqual(metadata === null ? null : JSON.parse(metadata));
    const after = await snapshot(f);
    expect(await mark(f, key)).toMatchObject({ status: 'refunded', replayed: true });
    expect(await mark(f)).toMatchObject({ status: 'refunded', replayed: true });
    expect(await snapshot(f)).toEqual(after);
    expect(await audit(f)).toHaveLength(1); expect(await events(f)).toEqual([]); expect(await subscription(f)).toEqual(before);
    const genuine = await subject('paid');
    await h.runtime.query("UPDATE public.commerce_orders SET status='refunded',refunded_at=$2,metadata=jsonb_build_object('source','payment.control.v0') WHERE id=$1", [genuine.order, AT]);
    expect(await events(genuine)).toEqual([expect.objectContaining({ event_type: 'commerce.order.refunded', payload: expect.objectContaining({ orderUuid: genuine.order }) })]);
  });

  it('manually marks only paid orders, inertly replays, and writes no refund notification/reversal event', async () => {
    const f = await subject('paid', true), before = await subscription(f), key = randomUUID();
    expect(await mark(f, key)).toMatchObject({ status: 'refunded', replayed: false });
    expect(await mark(f, key)).toMatchObject({ status: 'refunded', replayed: true });
    expect(await mark(f)).toMatchObject({ replayed: true });
    expect(await audit(f)).toHaveLength(1); expect(await events(f)).toEqual([]); expect(await subscription(f)).toEqual(before);
    await expect(mark(f, key, 'changed')).rejects.toMatchObject({ code: '23505' });
    const other = await subject('paid'); await expect(mark(other, key)).rejects.toMatchObject({ code: '23505' });
    for (const status of ['pending_payment', 'cancelled', 'fulfilled']) await expect(mark(await subject(status))).rejects.toThrow('oms_mark_refunded_invalid_status');
    await expect(mark(other, randomUUID(), '')).rejects.toThrow('oms_mark_refunded_invalid_input');
    // A genuine refund source keeps the same notification and reversal duty event,
    // including a provider-confirmed cancellation later settled by that source.
    for (const status of ['paid', 'cancelled']) {
      const genuine = await subject(status);
      await h.runtime.query("UPDATE public.commerce_orders SET status='refunded',refunded_at=$2,metadata=metadata||'{\"source\":\"payment.control.v0\"}'::jsonb WHERE id=$1", [genuine.order, AT]);
      expect(await events(genuine)).toEqual([expect.objectContaining({ event_type: 'commerce.order.refunded', payload: expect.objectContaining({ orderUuid: genuine.order }) })]);
    }
  });
});
