import type { PoolClient } from 'pg';
import { createPostgresInvoiceStore } from '@openlup/platform/invoicing';
import { paidOrder } from '../helpers/fulfillmentNative.js';
import { readExceptions } from '../../examples/neutral-store/host/support-exceptions.ts';
import { assignException, reconcileSupportAssignments } from '../../examples/neutral-store/host/support-assignments.ts';
import { exceptionsResult } from '../../examples/neutral-store/shared/operator-operation-schemas.ts';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDirectOperatorInvitationStore, createDirectOperatorIdentityDirectory } from '@openlup/platform/identity';
import { readPlatformMigrationManifest, type PlatformMigrationManifest } from '../../scripts/platform-migration-manifest.js';
import { createAccountMutationsTemplate, installAccountMutationsBeforeForward, type AccountMutationsStore, type AccountMutationsTemplate } from './customerAccountMutations.fixture.js';
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from '../helpers/postgresContainer.js';
import { composePortalCapabilities } from '../../examples/neutral-store/host/e4-composition.ts';
import { composeAdminPortalActions } from '../../examples/neutral-store/host/admin-composition.ts';
import { staffBindings } from '../../examples/neutral-store/host/staff.ts';
import { createSessions } from '../../examples/neutral-store/host/sessions.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { supportResult } from '../../examples/neutral-store/shared/support.ts';

let template: AccountMutationsTemplate | undefined;
let db: AccountMutationsStore;
const customerRef = randomUUID(), principalRef = randomUUID(), operatorRef = randomUUID(), orderRef = randomUUID(), invoiceId = randomUUID();
const config = configurations.supplements!;
const customer = { config, commandKey: randomUUID(), actor: { principalRef, customerRef, operatorRef: null } };
const operator = { config, commandKey: randomUUID(), actor: { operatorRef, customerRef: null } };
beforeAll(async () => {
  template = await createAccountMutationsTemplate('separate', 'starter-support');
  db = await template.clone('support');
  if (db.installation.generation !== 'qualified-v2') throw new Error('qualified installation required');
  for (const id of [principalRef, operatorRef]) await db.owner.query(
    'INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
  await db.owner.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
    VALUES ($1,'admin','active','legacy',now())`, [operatorRef]);
  await db.owner.query(`INSERT INTO public.clients(id,principal_id,email,lifecycle_stage,created_at,updated_at)
    VALUES ($1,$2,$3,'customer',now(),now())`, [customerRef, principalRef, principalRef + '@example.invalid']);
  const c = await db.owner.connect();
  try {
    await c.query('BEGIN');
    await c.query(`INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,created_at,updated_at)
      VALUES ($1,$2,'pending_payment','XXX',100,now(),now())`, [orderRef,customerRef]);
    await c.query('INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor) VALUES($1,1,1,100,100)', [orderRef]);
    await c.query(`INSERT INTO public.accounting_documents(id,order_id,document_ref,status,total_gross_minor,created_at,updated_at)
      VALUES ($1,$2,'synthetic','draft',100,now(),now())`, [invoiceId,orderRef]);
    await c.query(`INSERT INTO public.accounting_document_positions(document_id,position_ordinal,description,quantity,unit_gross_minor,total_gross_minor,created_at)
      VALUES ($1,1,'Example',1,100,100,now())`, [invoiceId]);
    await c.query('COMMIT');
  } finally { c.release(); }
}, postgresSetupTimeoutMs);
afterAll(async () => { await template?.close(); }, postgresTeardownTimeoutMs);

it('can restart the migration runner after installing the support receipt reader', async () => {
  expect((await db.runtime.query("SELECT has_table_privilege('public.customer_account_events','SELECT') AS raw, has_function_privilege('public.customer_support_receipts()', 'EXECUTE') AS receipts")).rows)
    .toEqual([{ raw: false, receipts: true }]);
  expect(await db.runner.apply()).toEqual({ applied: [] });
  expect((await db.runner.status()).pending).toEqual([]);
});

it('replays a lost reply after review, refuses cross-account access and keeps request bodies private', async () => {
  const account = composePortalCapabilities(db.runtime, async () => false);
  const admin = composeAdminPortalActions({ pool: db.runtime, sessions: createSessions(false),
    authorizeOperator: async context => context.actor.operatorRef === operatorRef });
  const submit = account['account.support']!, queue = admin['operator.support']!;
  const request = { action: 'address', orderRef };
  const first = await submit(request, customer);
  expect(first).toMatchObject({ ok: true });
  const requestId = first.ok && supportResult.parse(first.value).requests[0]!.requestId;
  expect(await queue({ action: 'list', requestId }, customer)).toEqual({ ok: false, code: 'operator_required' });
  expect(await submit({ action: 'list' }, { ...customer, actor: { ...customer.actor, principalRef: operatorRef } })).toMatchObject({ ok: false });
  expect(await queue({ action: 'list', requestId }, operator)).toEqual(first);
  const reviewed = await queue({ action: 'forwarded', requestId }, operator);
  expect(reviewed).toMatchObject({ ok: true, value: { requests: [{ requestId, status: 'forwarded', actor: 'operator' }] } });
  expect(await submit(request, customer)).toEqual(reviewed);
  expect(await submit({ action: 'export' }, customer)).toMatchObject({ code: 'starter_support_conflict' });
  expect(await queue({ action: 'declined', requestId }, operator)).toMatchObject({ code: 'starter_support_conflict' });
  await db.owner.query("INSERT INTO public.fulfillment_ports(port_key,provider_type) VALUES('support:manual','manual')");
  await db.owner.query(`INSERT INTO public.fulfillment_shipments(order_id,port_key,provider_type,status,create_idempotency_key)
    VALUES ($1,'support:manual','manual','in_transit','sample')`, [orderRef]);
  expect(await submit(request, { ...customer, commandKey: randomUUID() })).toMatchObject({ code: 'starter_address_review_unavailable' });
  const correction = { invoiceId, reason: 'Correct the fictional address', note: 'private-note' };
  const context = { ...customer, commandKey: randomUUID() };
  const invoice = account['account.invoiceCorrection']!;
  const [a,b] = await Promise.all([invoice(correction, context), invoice(correction, context)]);
  expect(a.ok).toBe(true);
  expect(a).toEqual(b);
  expect(await invoice({ ...correction, note: 'different' }, context)).toMatchObject({ code: 'starter_support_conflict' });
  for (const action of ['export','erasure']) expect(await submit({ action }, { ...customer, commandKey: randomUUID() })).toMatchObject({ ok: true });
  expect(await admin['operator.privacyListRequests']!({},operator)).toMatchObject({ ok: true, value: { requests: [
    { kind: 'erasure', status: 'pending' }, { kind: 'export', status: 'pending' }] } });
  const all = await queue({ action: 'list' }, operator);
  expect(all.ok && supportResult.parse(all.value).requests).toHaveLength(4);
  expect(JSON.stringify(all)).not.toContain('private-note');
  const history = await submit({ action: 'list' }, customer);
  if (!history.ok) throw new Error(history.code);
  const requests = supportResult.parse(history.value).requests;
  expect(requests.some(row => row.invoiceOrderRef)).toBe(false);
  expect(all).toEqual({ ok: true, value: { next: null, requests: requests.map(row =>
    row.kind === 'invoice' ? { ...row, invoiceOrderRef: orderRef } : row) } });
  const review = { action: 'forwarded', requestId: requests.find(row => row.kind === 'invoice')!.requestId };
  const handoff = await queue(review, operator);
  expect(handoff).toMatchObject({ ok: true, value: { requests: [
    { status: 'forwarded', actor: 'operator', entityId: invoiceId, invoiceOrderRef: orderRef }] } });
  expect(await queue(review, operator)).toEqual(handoff);
  expect(await invoice(correction, context)).toEqual(a);
  expect((await db.owner.query(`SELECT id,status FROM public.accounting_documents WHERE order_id=$1`, [orderRef])).rows)
    .toEqual([{ id: invoiceId, status: 'draft' }]);
  expect((await db.runtime.query('SELECT public.payment_order_refunds($1) AS refunds', [orderRef])).rows)
    .toEqual([{ refunds: null }]);
});

it('grants only after trusted acceptance and loses access on revocation', async () => {
  const options = { poolFactory: () => db.owner };
  const invitations = createDirectOperatorInvitationStore({ connectionString: 'injected' }, options);
  const directory = createDirectOperatorIdentityDirectory({ connectionString: 'injected' }, options);
  const actions = composeAdminPortalActions({ pool: db.runtime, sessions: createSessions(false),
    authorizeOperator: async ({ actor }) => (await invitations.read(actor.operatorRef!))?.membershipState === 'active',
    ...staffBindings({ invitations, directory, ttlSeconds: 600, redirectTo: '/admin' }) });
  const invited = await actions['operator.adminInvite']!({ email: 'staff@example.invalid', role: 'admin' }, operator);
  expect(invited.ok).toBe(true);
  const target = (invited.ok && invited.value as { principalId: string });
  if (!target) throw new Error('invite failed');
  const read = () => actions['operator.support']!({ action: 'list' }, { ...operator, actor: { operatorRef: target.principalId, customerRef: null } });
  expect((await read()).ok).toBe(false);
  expect((await invitations.acceptOperatorInvitation(target.principalId)).code).toBe('ACTIVATED');
  expect((await read()).ok).toBe(true);
  expect((await actions['operator.adminRemove']!({ principalId: target.principalId, reason: 'Left' }, operator)).ok).toBe(true);
  expect((await read()).ok).toBe(false);
});

async function seedCustomer() {
  const client = randomUUID(), principal = randomUUID();
  await db.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [principal, principal + '@example.invalid']);
  await db.owner.query(`INSERT INTO public.clients(id,principal_id,email,lifecycle_stage,created_at,updated_at)
    VALUES ($1,$2,$3,'customer',now(),now())`, [client, principal, principal + '@example.invalid']);
  return { config, commandKey: randomUUID(), actor: { principalRef: principal, customerRef: client, operatorRef: null } };
}
const supportActions = () => ({
  submit: composePortalCapabilities(db.runtime, async () => false)['account.support']!,
  queue: composeAdminPortalActions({ pool: db.runtime, sessions: createSessions(false),
    authorizeOperator: async context => context.actor.operatorRef === operatorRef })['operator.support']!,
});
const page = (result: Awaited<ReturnType<ReturnType<typeof supportActions>['queue']>>) => {
  if (!result.ok) throw new Error('support list refused: ' + result.code);
  return supportResult.parse(result.value);
};

it('pages the queue through pending and decided rows without skipping or repeating tied rows', async () => {
  const { submit, queue } = supportActions();
  const buyer = await seedCustomer();
  // One bulk insert: legacy requests at tied and sub-millisecond timestamps, older than any other
  // request, with 120 of them decided so that a page boundary falls inside the decided region.
  const seeded = (await db.owner.query(`WITH req AS (
      INSERT INTO public.customer_account_events(client_id,event_type,entity_type,payload,occurred_at)
      SELECT $1,'customer.support_requested','export',jsonb_build_object('idempotencyKey',gen_random_uuid()::text),
        CASE WHEN i=0 THEN timestamptz '2000-01-01T00:00:00Z' ELSE timestamptz '2000-01-02T00:00:00Z' + (i % 2) * interval '1 microsecond' END
      FROM generate_series(0,222) i RETURNING id, occurred_at),
    rev AS (INSERT INTO public.customer_account_events(client_id,event_type,entity_type,entity_id,payload,occurred_at)
      SELECT $1,'operator.support_reviewed','forwarded',id,'{}',now()
      FROM (SELECT id FROM req WHERE occurred_at > timestamptz '2000-01-01T00:00:00Z' ORDER BY id LIMIT 120) d RETURNING entity_id)
    SELECT req.id, req.occurred_at, rev.entity_id IS NOT NULL AS decided FROM req LEFT JOIN rev ON rev.entity_id=req.id`,
  [buyer.actor.customerRef])).rows as { id: string; occurred_at: Date; decided: boolean }[];
  const oldest = seeded.find(row => row.occurred_at.getUTCDate() === 1)!.id;
  const decided = seeded.filter(row => row.decided).map(row => row.id);
  expect(decided).toHaveLength(120);
  const expected = (await db.owner.query(`SELECT r.id FROM public.customer_support_receipts() r
    WHERE r.kind IN ('invoice','address','export','erasure')
    ORDER BY EXISTS (SELECT FROM public.customer_support_receipts() d WHERE d.client_id=r.client_id AND d.entity_id=r.id
      AND d.kind IN ('forwarded','declined')), r.occurred_at DESC, r.id DESC`)).rows.map(row => row.id as string);
  expect(expected.length).toBeGreaterThan(200);
  expect(expected.length).toBeLessThanOrEqual(300);
  const first = page(await queue({ action: 'list' }, operator));
  expect(first.requests).toHaveLength(100);
  expect(first.next).toMatchObject({ decided: false, requestId: first.requests.at(-1)!.requestId });
  const second = page(await queue({ action: 'list', after: first.next! }, operator));
  expect(second.requests).toHaveLength(100);
  // The second page ends among decided rows, so the third page starts from a decided cursor.
  expect(second.next).toMatchObject({ decided: true, requestId: second.requests.at(-1)!.requestId });
  const third = page(await queue({ action: 'list', after: second.next! }, operator));
  expect(third.next).toBeNull();
  expect(third.requests.length).toBeGreaterThan(0);
  expect(third.requests.every(row => row.status !== 'pending')).toBe(true);
  const rows = [...first.requests, ...second.requests, ...third.requests];
  expect(rows.map(row => row.requestId)).toEqual(expected);
  const pending = rows.filter(row => row.status === 'pending');
  expect(pending.at(-1)!.requestId).toBe(oldest);
  expect(rows.slice(pending.length).every(row => row.status !== 'pending')).toBe(true);
  expect(rows.map(row => row.requestId)).toEqual(expect.arrayContaining(decided));
  // The customer history takes no cursor, so it never offers one even past 100 requests.
  const history = page(await submit({ action: 'list' }, buyer));
  expect(history.requests).toHaveLength(100);
  expect(history.next).toBeNull();
});

it('assigns support once, accepts a transfer and restores the original receipt across restart', async () => {
  const { owner, runtime } = db;
  const peer = randomUUID(), supervisor = randomUUID(), lead = randomUUID();
  for (const id of [peer, supervisor, lead]) {
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
    await owner.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [id]);
  }
  expect((await runtime.query(`SELECT has_table_privilege('public.support_assignment_revisions','INSERT') AS append,
    has_table_privilege('public.support_assignment_revisions','SELECT') AS read,
    has_table_privilege('public.support_assignment_roster','UPDATE') AS configure,
    has_function_privilege('public.support_assignment_staff(text)','EXECUTE') AS staff`)).rows)
    .toEqual([{ append: false, read: false, configure: false, staff: true }]);
  const { rows: [hold] } = await owner.query("INSERT INTO public.commerce_order_holds(order_id,reason) VALUES($1,'manual_support') RETURNING id", [orderRef]);
  const reference = 'hold:' + hold.id;
  const context = (actor: string, commandKey = randomUUID()) => ({ config, commandKey, actor: { operatorRef: actor, customerRef: null } });
  const actions = () => composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => true });
  const read = async () => {
    const response = await actions()['operator.exceptionsList']!({ scope: { kind: 'order', id: orderRef } }, context(lead));
    if (!response.ok) throw new Error(response.code);
    return exceptionsResult.parse(response.value).items.find(row => row.reference === reference)!.assignment;
  };
  const run = (now?: string) => reconcileSupportAssignments(runtime, config.id, now);
  await run();
  expect(await read()).toBeUndefined();
  await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id,lead,supervisor]);
  expect(await read()).toEqual({ status: 'unknown', reason: 'pending' });
  expect((await owner.query('SELECT count(*)::int AS n FROM public.support_assignment_revisions')).rows).toEqual([{ n: 0 }]);
  await run();
  const first = await read();
  if (first?.status !== 'assigned') throw new Error('assignment not initialized');
  expect(first).toMatchObject({ ownerId: lead, claimed: false, revision: 1, ageUnknown: false });
  const { occurrenceId, originalDueAt } = first;
  const claim = { reference, occurrenceId, expectedRevision: 1, action: 'claim' };
  const assign = (id: string, input: Record<string, unknown>, key = randomUUID()) => actions()['operator.exceptionsAssign']!(input, context(id, key));
  const results = await Promise.all([assign(operatorRef,claim),assign(peer,claim)]);
  expect(results.filter(result => result.ok)).toHaveLength(1);
  expect(results.find(result => !result.ok)).toMatchObject({ code: 'support_assignment_stale' });
  const [winner,recipient] = results[0]!.ok ? [operatorRef,peer] as const : [peer,operatorRef] as const;
  const transfer = { ...claim, action: 'transfer', recipientId: recipient, expectedRevision: 2 };
  expect(await assign(recipient, transfer)).toMatchObject({ code: 'support_assignment_forbidden' });
  expect(await assign(winner, transfer)).toMatchObject({ ok: true });
  expect(await read()).toMatchObject({ ownerId: winner, proposedId: recipient, originalDueAt });
  const accept = { ...claim, action: 'accept', expectedRevision: 3 };
  expect(await assign(lead, accept)).toMatchObject({ code: 'support_assignment_forbidden' });
  const key = randomUUID();
  const receipt = await assign(recipient, accept, key);
  expect(receipt).toMatchObject({ ok: true, value: { revision: 4 } });
  const dueAt = new Date(Date.parse(originalDueAt) + 3600000).toISOString();
  const extend = { ...claim, action: 'extend', dueAt, reason: 'Waiting for warehouse', expectedRevision: 4 };
  expect(await assign(recipient, extend)).toMatchObject({ code: 'support_assignment_forbidden' });
  expect(await assign(supervisor, extend)).toMatchObject({ ok: true });
  expect(await assign(recipient, accept, key)).toEqual(receipt);
  expect(await assign(recipient, { ...accept, expectedRevision: 5 }, key)).toMatchObject({ code: 'support_assignment_conflict' });
  expect(await read()).toMatchObject({ ownerId: recipient, revision: 5, originalDueAt, proposedId: null });
  expect(await assign(recipient, { ...transfer, recipientId: lead, expectedRevision: 5 })).toMatchObject({ ok: true });
  const invitations = createDirectOperatorInvitationStore({ connectionString: 'injected' }, { poolFactory: () => owner });
  await invitations.remove({ actorPrincipalId: lead, targetPrincipalId: recipient, reason: 'Left' });
  expect(await assign(recipient, accept, key)).toMatchObject({ code: 'support_assignment_forbidden' });
  expect(await assign(lead, { ...accept, expectedRevision: 6 })).toMatchObject({ code: 'support_assignment_unavailable' });

  expect(await read()).toEqual({ status: 'unknown', reason: 'unavailable' });
  await run();
  await run();
  expect(await read()).toMatchObject({ ownerId: supervisor, revision: 7, escalated: true, originalDueAt });

  // An earlier revocation cannot cover another ownership period on this occurrence.
  expect(await assign(supervisor, { ...transfer, recipientId: winner, expectedRevision: 7 })).toMatchObject({ ok: true });
  expect(await assign(winner, { ...accept, expectedRevision: 8 })).toMatchObject({ ok: true });
  await invitations.remove({ actorPrincipalId: lead, targetPrincipalId: winner, reason: 'Left' });
  expect(await read()).toEqual({ status: 'unknown', reason: 'unavailable' });
  await run();
  await run();
  expect(await read()).toMatchObject({ ownerId: supervisor, revision: 10, occurrenceId, originalDueAt, dueAt,
    history: expect.arrayContaining([7, 10].map(revision => expect.objectContaining({ action: 'escalate', reason: 'revoked', revision }))) });
  await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
});

it('assigns a partial return to finance from receipt time and reads back the staffed deadline', async () => {
  const { owner, runtime } = db;
  const lead = randomUUID(), supervisor = randomUUID(), approver = randomUUID();
  const order = randomUUID(), item = randomUUID(), loose = randomUUID();
  for (const id of [lead, supervisor]) {
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
    await owner.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [id]);
  }
  await owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Approver')", [approver]);
  await owner.query(`WITH o AS (INSERT INTO public.commerce_orders(id,client_id,status,currency_code,total_amount_minor,metadata)
      VALUES($1,$2,'paid','XTS',300,$3) RETURNING id)
    INSERT INTO public.commerce_order_items(id,order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT $4::uuid,id,1,2,100,200 FROM o UNION ALL SELECT $5::uuid,id,2,1,100,100 FROM o`,
    [order,customerRef,{ orderDraftSnapshot: { lines: [{ sku: 'A' }, { sku: 'A' }], context: {
      purchaseSelection: { lines: [{ lineKey: 'box-a' }, { lineKey: 'extra-a' }] },
      bundleAllocations: [{ lineKey: 'box-a', bundleIndex: 1, bundleCode: 'BOX' }],
    } } },item,loose]);
  const { rows: [{ request }] } = await runtime.query(
    "SELECT public.commerce_return_request_create($1,$2,$3,'other',NULL,$4) AS request",
    [randomUUID(), order, JSON.stringify([{ orderItemId: item, quantity: 1 }]), principalRef]);
  const returnRef = request.returnRequestId;
  await runtime.query("SELECT public.commerce_return_approve($1,$2,$3,'partial',100,NULL)", [randomUUID(), returnRef, approver]);
  const { rows: [{ receipt }] } = await runtime.query("SELECT public.commerce_return_receive($1,$2,'opened',$3,$4) AS receipt",
    [returnRef, approver, { [item]: 1 }, randomUUID()]);
  const at = Date.parse(receipt.receivedAt), dueAt = new Date(at + 3600000).toISOString();
  const reference = 'refund:' + returnRef;
  await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id,lead,supervisor]);
  try {
    await reconcileSupportAssignments(runtime, config.id, new Date(at + 600000).toISOString());
    const admin = composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => true,
      decideReturnStock: {
        readCondition: async id => (await owner.query('SELECT received_condition FROM public.commerce_return_receipts WHERE return_request_id=$1', [id]))
          .rows[0]?.received_condition ?? null,
        async decide() { throw Error('inspection cannot move stock'); },
      },
    });
    const ctx = { ...operator, actor: { operatorRef: lead, customerRef: null } };
    const page = await admin['operator.exceptionsList']!({ scope: { kind: 'order', id: order } }, ctx);
    expect(page).toMatchObject({ ok: true, value: { items: [{ reference, team: 'payments', dueAt,
      assignment: { ownerId: lead, ageUnknown: false, originalDueAt: dueAt } }] } });
    expect(await admin['operator.returnInspect']!({ returnRef, includeReceiptAndHandoff: true }, ctx)).toMatchObject({ ok: true, value: {
      refundAmountMinor: 100, currency: 'XTS', lines: [{ orderItemId: item, quantity: 1, sku: 'A' }],
      review: { decision: 'review', mode: 'partial', approvedBy: approver, receivedCondition: 'opened', finance: { reference, ownerId: lead, dueAt },
        positions: [{ orderItemId: item, sourceOrdinal: 1, paidQuantity: 2, lineKey: 'box-a', box: 'BOX #1', stock: null }] },
    } });
  } finally {
    await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
  }
});

async function seedAccountingStaff(lead: string, supervisor: string) {
  const { owner } = db;
  for (const id of [lead, supervisor]) {
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
    await owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [id]);
  }
}

it('keeps accounting responsible until every channel has matching delivery evidence', async () => {
  const { owner, runtime } = db;
  const order = randomUUID(), lead = randomUUID(), supervisor = randomUUID();
  await paidOrder(owner, order, customerRef, null);
  const payment = 'SELECT status,paid_at,total_amount_minor FROM public.commerce_orders WHERE id=$1';
  await owner.query('UPDATE public.commerce_orders SET paid_at=now() WHERE id=$1', [order]);
  const paid = (await owner.query(payment, [order])).rows;
  const doc = await createPostgresInvoiceStore(runtime).requestLocalDocument({
    requestKey: randomUUID(), orderId: order, providerRef: 'local-provider',
  });
  if (doc.kind !== 'requested') throw Error('Expected local document');
  await owner.query("SELECT public.accounting_document_advance($1,$2,'issued',$3,'{}')", [randomUUID(), doc.documentId, randomUUID()]);
  const reference = 'document:' + doc.documentId;
  const page = async () => exceptionsResult.parse(await readExceptions(runtime,
    { scope: { kind: 'order', id: order } }, config.id, lead)).items;
  const history = async (tx: PoolClient | typeof owner = owner) => (await tx.query(`SELECT action,occurrence_id,owner_id,claimed,original_due_at
    FROM public.support_assignment_revisions WHERE store_id=$1 AND reference=$2 ORDER BY revision`, [config.id, reference])).rows;
  const start = Date.now();
  const reconcile = (hours = 0) => reconcileSupportAssignments(runtime, config.id, new Date(start + hours * 3600000).toISOString());
  const enqueue = (channel: string) => owner.query(`INSERT INTO public.accounting_document_deliveries(document_id,channel,recipient_reference)
    VALUES($1,$2,'recipient:opaque')`, [doc.documentId, channel]);
  type Claim = { delivery_id: string; claim_token: string; generation: number };
  const claims = async () => (await runtime.query<{ batch: Claim[] }>(
    'SELECT public.invoicing_claim_deliveries(10,300,false,$1) AS batch', [order])).rows[0]!.batch;
  const settle = async (c: Claim, kind: 'sent' | 'uncertain' | 'failed_before_send', tx: PoolClient | typeof runtime = runtime) => (await tx.query(
    'SELECT public.invoicing_settle_delivery($1,$2,$3,$4,$5,$6) AS result',
    [c.delivery_id, c.claim_token, c.generation, kind, kind === 'sent' ? 'transport:' + c.delivery_id : null, { retryable: true }])).rows[0].result;

  await seedAccountingStaff(lead, supervisor);
  await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id,lead,supervisor]);
  const left = await runtime.connect(), right = await runtime.connect();
  const pid = async (tx: PoolClient) => (await tx.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const leftId = await pid(left), rightId = await pid(right);
  const blocked = async () => expect.poll(async () => (await owner.query(
    'SELECT $1=ANY(pg_blocking_pids($2)) AS waiting', [leftId,rightId])).rows[0].waiting).toBe(true);
  try {
    const legacy = await owner.query(`INSERT INTO public.accounting_document_deliveries
      (document_id,channel,recipient_reference,status,attempts,lease_until)
      VALUES($1,'legacy','recipient:opaque','processing',1,now()+interval '5 minutes') RETURNING id`, [doc.documentId]);
    expect(await page()).toEqual([]);
    await owner.query("SELECT public.accounting_document_delivery_settle($1,1,'legacy-receipt')", [legacy.rows[0].id]);
    // A claim can already be expired when published. Even a healthy one
    // can expire before commit. Neither may publish underneath a close.
    for (const age of [0, 600]) {
      await left.query('BEGIN');
      await left.query(`INSERT INTO public.accounting_document_deliveries(document_id,channel,recipient_reference)
        VALUES($1,'legacy-claim','recipient:opaque')`, [doc.documentId]);
      await left.query('SELECT public.accounting_document_delivery_claim(1,300,false,$1,now()-make_interval(secs=>$2))', [doc.documentId,age]);
      const { rows } = await right.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1||':'||$2,0)) AS free", [config.id,reference]);
      expect(rows[0].free).toBe(false);
      expect((await left.query('SELECT FROM public.support_document_faults($1,clock_timestamp())', [doc.documentId])).rowCount)
        .toBe(age === 0 ? 0 : 1);
      await left.query('ROLLBACK');
    }
    await enqueue('attachment');
    const first = (await claims())[0]!;
    expect(await page()).toEqual([]);
    // No fault is visible when the old host starts its close. Publish the
    // failure and open its assignment behind the lock it is waiting for.
    await left.query('BEGIN');
    await left.query("SELECT pg_advisory_xact_lock(hashtextextended($1||':'||$2,0))", [config.id,reference]);
    const close = right.query('SELECT public.support_assignment_change($1,$2,NULL,NULL,NULL,NULL,NULL,clock_timestamp())', [config.id,reference]);
    await blocked();
    expect(await settle(first, 'failed_before_send', left)).toMatchObject({ kind: 'failed_before_send' });
    await left.query('SELECT public.support_assignment_change($1,$2,$3,NULL,NULL,NULL,NULL,$4)',
      [config.id,reference,doc.documentId,new Date(start)]);
    await left.query('COMMIT');
    await close;
    expect(await history()).toHaveLength(1);
    await Promise.all([reconcile(), reconcile()]);
    const [opened] = await history();
    expect(opened).toMatchObject({ action: 'open', original_due_at: new Date(start + 14400000) });
    expect(await assignException(runtime, config.id, lead, randomUUID(), {
      reference, occurrenceId: opened.occurrence_id, expectedRevision: 1, action: 'claim',
    })).toMatchObject({ revision: 2 });
    await owner.query('UPDATE public.accounting_document_deliveries SET available_at=now() WHERE id=$1', [first.delivery_id]);
    const retry = (await claims())[0]!;
    expect(retry).toMatchObject({ delivery_id: first.delivery_id, generation: 2 });
    expect(await settle(first, 'sent')).toEqual({ kind: 'stale' });
    await reconcile(1);
    expect(await page()).toMatchObject([{ reference, team: 'accounting', assignment: { ownerId: lead, claimed: true,
      occurrenceId: opened.occurrence_id, ageUnknown: true, originalDueAt: opened.original_due_at.toISOString() } }]);

    // Publication wins first. A concurrent success must see the sibling
    // failure, even though its statement started before the failure committed.
    await enqueue('copy');
    const copy = (await claims())[0]!;
    await left.query('BEGIN');
    await settle(copy, 'failed_before_send', left);
    const success = settle(retry, 'sent', right);
    await blocked();
    await left.query('COMMIT');
    expect(await success).toEqual({ kind: 'sent', replayed: false });
    expect(await settle(retry, 'sent')).toEqual({ kind: 'sent', replayed: true });
    expect(await history()).toEqual([opened, { ...opened, action: 'claim', claimed: true }]);
    await owner.query('UPDATE public.accounting_document_deliveries SET available_at=now() WHERE id=$1', [copy.delivery_id]);
    const sibling = (await claims())[0]!;
    expect(await page()).toMatchObject([{ assignment: { occurrenceId: opened.occurrence_id } }]);

    await enqueue('other');
    const lost = (await claims())[0]!;
    const actions = async (tx?: PoolClient) => (await history(tx)).map(row => row.action);
    // A stale token locks rows but publishes no fault. It must not postpone
    // a close. Roll back this probe before racing the two actual results.
    const reader = await owner.connect();
    try {
      await left.query('BEGIN');
      expect(await settle({ ...lost, claim_token: randomUUID() }, 'sent', left)).toEqual({ kind: 'stale' });
      await reader.query('BEGIN');
      await settle(sibling, 'sent', reader);
      expect((await reader.query('SELECT FROM public.support_document_faults($1,clock_timestamp())', [doc.documentId])).rowCount).toBe(0);
      expect(await actions(reader)).toEqual(['open', 'claim', 'close']);
    } finally { await reader.query('ROLLBACK'); reader.release(); await left.query('ROLLBACK'); }

    // Final success wins first. Receipt-only uncertainty cannot commit
    // underneath that decision. No intervening care batch can mask the close.
    await left.query('BEGIN');
    expect(await settle(sibling, 'sent', left)).toMatchObject({ kind: 'sent' });
    const unknown = settle(lost, 'uncertain', right);
    await blocked();
    await left.query('COMMIT');
    expect(await unknown).toMatchObject({ kind: 'uncertain' });
    expect(await actions()).toEqual(['open', 'claim', 'close']);
    expect(await page()).toMatchObject([{ team: 'accounting', assignment: { status: 'unknown', reason: 'pending' } }]);

    // A sent flag cannot override inconsistent evidence. Keep these damaged
    // projections out of the committed history.
    const probe = await owner.connect();
    try {
      await probe.query('BEGIN');
      const faults = async () => (await probe.query('SELECT FROM public.support_document_faults($1,statement_timestamp())', [doc.documentId])).rowCount;
      expect(await faults()).toBe(1);
      await probe.query(`UPDATE public.invoicing_delivery_receipts SET result=result-'receipt' WHERE delivery_id=$1`, [retry.delivery_id]);
      expect(await faults()).toBe(2);
      await probe.query('UPDATE public.invoicing_delivery_receipts SET generation=generation+1 WHERE delivery_id=$1', [sibling.delivery_id]);
      expect(await faults()).toBe(3);
    } finally { await probe.query('ROLLBACK'); probe.release(); }

    await Promise.all([reconcile(), reconcile()]);
    const later = (await history())[3];
    expect(later).toMatchObject({ action: 'open', owner_id: lead });
    expect(later.occurrence_id).not.toBe(opened.occurrence_id);
    expect(await settle(lost, 'sent')).toEqual({ kind: 'stale' });
    await owner.query("SELECT public.accounting_document_delivery_settle($1,$2,'legacy-hint')", [lost.delivery_id, lost.generation]);
    await Promise.all([reconcile(5), reconcile(5)]);
    expect(await claims()).toEqual([]);
    expect(await page()).toMatchObject([{ assignment: { occurrenceId: later.occurrence_id, ownerId: supervisor, escalated: true } }]);
    expect((await history()).map(r => r.action)).toEqual(['open', 'claim', 'close', 'open', 'escalate']);
    await enqueue('expired');
    const expired = (await claims())[0]!;
    await owner.query("UPDATE public.invoicing_delivery_receipts SET lease_until=now()-interval '1 second' WHERE delivery_id=$1", [expired.delivery_id]);
    expect((await owner.query('SELECT count(*)::int AS faults FROM public.support_document_faults($1,statement_timestamp())',
      [doc.documentId])).rows).toEqual([{ faults: 2 }]);
    expect(await settle(expired, 'sent')).toEqual({ kind: 'stale' });
    expect(await claims()).toEqual([]);
    expect((await owner.query(`SELECT d.status,r.state,r.claim_token FROM public.accounting_document_deliveries d
      JOIN public.invoicing_delivery_receipts r ON r.delivery_id=d.id WHERE d.id=$1`, [expired.delivery_id])).rows)
      .toEqual([{ status: 'processing', state: 'uncertain', claim_token: null }]);
    expect((await owner.query(payment, [order])).rows).toEqual(paid);
  } finally {
    await left.query('ROLLBACK');
    await right.query('ROLLBACK');
    left.release();
    right.release();
    await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
  }
});

it('pages legacy document faults even when the source date cannot be displayed', async () => {
  const { owner, runtime } = db;
  const lead = randomUUID(), supervisor = randomUUID(), storeId = config.id;
  const scope = { kind: 'customer' as const, id: (await seedCustomer()).actor.customerRef };
  const page = async (after?: { reference: string; dueAt: string }, dueThrough?: string) =>
    exceptionsResult.parse(await readExceptions(runtime, { scope, limit: 1, after, dueThrough }, storeId, lead));
  const documents: string[] = [];
  for (const [index, time] of ['infinity', '-infinity', '10000-01-01 00:00Z'].entries()) {
    const order = randomUUID();
    await paidOrder(owner, order, scope.id, null);
    await owner.query('UPDATE public.commerce_orders SET paid_at=now() WHERE id=$1', [order]);
    const doc = await createPostgresInvoiceStore(runtime).requestLocalDocument({
      requestKey: randomUUID(), orderId: order, providerRef: 'local-provider',
    });
    if (doc.kind !== 'requested') throw Error('Expected local document');
    const id = doc.documentId;
    documents.push(id);
    await owner.query("SELECT public.accounting_document_advance($1,$2,'issued',$3,'{}')", [randomUUID(),id,randomUUID()]);
    await owner.query('UPDATE public.accounting_documents SET created_at=$2 WHERE id=$1',
      [id, ['2001-01-01 00:00Z','2002-01-01 00:00Z','infinity'][index]]);
    await owner.query(`INSERT INTO public.accounting_document_deliveries(document_id,channel,recipient_reference)
      VALUES($1,'legacy','recipient:opaque')`, [id]);
    const claim = (at: string) => runtime.query('SELECT public.accounting_document_delivery_claim(1,300,false,$1,$2)', [id,at]);
    if (index === 2) {
      // A far-future first lease is live. A second attempt is a retry.
      await claim(time);
      expect((await owner.query('SELECT FROM public.support_document_faults($1,clock_timestamp())', [id])).rowCount).toBe(0);
      await claim('10000-01-01 00:10Z');
    } else await claim(time);
  }
  const [positive, negative, oversized] = documents;
  const first = await page();
  expect(first.items).toMatchObject([{ reference: 'document:' + oversized, evidenceAt: '1970-01-01T00:00:00.000Z' }]);
  const second = await page(first.next!);
  expect(second.items).toMatchObject([{ reference: 'document:' + positive, evidenceAt: '2001-01-01T00:00:00.000Z',
    dueAt: '2001-01-01T04:00:00.000Z' }]);
  expect((await page(second.next!)).items).toMatchObject([{ reference: 'document:' + negative, evidenceAt: '2002-01-01T00:00:00.000Z' }]);
  await owner.query(`INSERT INTO public.accounting_document_deliveries(document_id,channel,recipient_reference,status,updated_at)
    VALUES($1,'sibling','recipient:opaque','failed','1998-06-05 01:02:03.456Z')`, [negative]);
  expect((await page(first.next!)).items).toMatchObject([{ reference: 'document:' + negative,
    evidenceAt: '1998-06-05T01:02:03.456Z', dueAt: '1998-06-05T05:02:03.456Z' }]);
  await seedAccountingStaff(lead, supervisor);
  await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [storeId,lead,supervisor]);
  try {
    const read = async () => exceptionsResult.parse(await readExceptions(runtime, { scope }, storeId, lead)).items;
    expect((await read()).map(row => row.assignment?.status)).toEqual(['unknown','unknown','unknown']);
    const seen = Date.now(), dueAt = new Date(seen + 14400000).toISOString();
    await reconcileSupportAssignments(runtime, storeId, new Date(seen).toISOString());
    const rows = await read();
    expect(rows.map(row => row.reference)).toEqual(documents.map(id => 'document:' + id).sort());
    for (const row of rows) expect(row).toMatchObject({ dueAt,
      assignment: { ownerId: lead, originalDueAt: dueAt, ageUnknown: true } });
    expect((await page(undefined, new Date(seen).toISOString())).items).toEqual([]);
    expect((await page(undefined, dueAt)).items[0]?.reference).toBe(rows[0]!.reference);
  } finally { await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [storeId]); }
});

it('opens and pages a long support list while ownership is unknown, and says so on every case', async () => {
  const { owner, runtime } = db;
  const customer = (await seedCustomer()).actor.customerRef, lead = randomUUID(), successor = randomUUID(), supervisor = randomUUID();
  for (const id of [lead, successor, supervisor]) {
    await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
    await owner.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
      VALUES ($1,'admin','active','legacy',now())`, [id]);
  }
  await owner.query(`WITH orders AS (
      INSERT INTO public.commerce_orders(client_id,status,currency_code,total_amount_minor)
      SELECT $1,'pending_payment','XXX',100 FROM generate_series(1,60) RETURNING id), lines AS (
      INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
      SELECT id,1,1,100,100 FROM orders)
    INSERT INTO public.commerce_order_holds(order_id,reason,created_at)
    SELECT id,'manual_support',date_trunc('hour',now())+(row_number() OVER ()/4)*interval '1 second' FROM orders`, [customer]);
  const scope = { kind: 'customer', id: customer };
  const actions = composeAdminPortalActions({ pool: runtime, sessions: createSessions(false), authorizeOperator: async () => true });
  const context = (actor: string = supervisor) => ({ config, commandKey: randomUUID(), actor: { operatorRef: actor, customerRef: null } });
  const list = (input: Record<string, unknown> = {}, actor?: string) => actions['operator.exceptionsList']!({ scope, ...input }, context(actor));
  const read = async (input?: Record<string, unknown>) => {
    const response = await list(input);
    if (!response.ok) throw new Error(response.code);
    return exceptionsResult.parse(response.value);
  };
  const rename = (from: string, to: string) => owner.query(`ALTER FUNCTION public.${from}(text) RENAME TO ${to}`);
  // The store without the assignment feature pages the source order and claims nothing about owners.
  const plain = await read({ limit: 50 });
  const order = [...plain.items, ...(await read({ limit: 50, after: plain.next! })).items].map(row => row.reference);
  expect(new Set(order).size).toBe(60);
  expect(plain.items[0]!.assignment).toBeUndefined();
  expect(plain.next).not.toHaveProperty('order');
  const walk = async (restore?: () => Promise<unknown>) => {
    let page = await read();
    const seen = [...page.items];
    expect(seen).toHaveLength(25);
    await restore?.();
    while (page.next) {
      expect(page.next.order).toBe('source');
      page = await read({ after: page.next });
      expect(page.staff).toBeUndefined();
      seen.push(...page.items);
    }
    expect(seen.map(row => row.reference)).toEqual(order);
    expect(seen.every(row => row.assignment?.status === 'unknown' && row.assignment.reason === 'unavailable')).toBe(true);
  };
  await rename('support_assignment_staff', 'support_assignment_staff_absent');
  try { await walk(); } finally { await rename('support_assignment_staff_absent', 'support_assignment_staff'); }

  await owner.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id,lead,supervisor]);
  try {
    // An extension moves the first case to the end of the staffed order only.
    for (let pass = 0; pass < 2; pass++) await reconcileSupportAssignments(runtime, config.id);
    const { items: [head] } = await read({ limit: 1 });
    if (head?.assignment?.status !== 'assigned') throw new Error('assignment not initialized');
    expect(head.reference).toBe(order[0]);
    expect(await actions['operator.exceptionsAssign']!({ reference: head.reference, occurrenceId: head.assignment.occurrenceId,
      expectedRevision: head.assignment.revision, action: 'extend', reason: 'Waiting for warehouse',
      dueAt: new Date(Date.parse(head.dueAt) + 86400000).toISOString() }, context())).toMatchObject({ ok: true });
    const staffed = await read();
    expect(staffed.items[0]!.reference).toBe(order[1]);
    expect(staffed.next).not.toHaveProperty('order');
    const invitations = createDirectOperatorInvitationStore({ connectionString: 'injected' }, { poolFactory: () => owner });
    await invitations.remove({ actorPrincipalId: supervisor, targetPrincipalId: lead, reason: 'Left' });
    await walk();
    // A position in the staffed order, or a cutoff on its deadlines, has no meaning in source order.
    for (const input of [{ after: staffed.next! }, { dueThrough: head.dueAt }]) {
      expect(await list(input)).toEqual({ ok: false, code: 'support_queue_unavailable' });
    }
    // Ownership returns between two pages. The walk still shows every case once.
    await walk(() => owner.query('UPDATE public.support_assignment_roster SET lead_id=$2 WHERE store_id=$1', [config.id,successor]));
    const { next } = plain;
    expect(await list({ after: { ...next!, order: 'source' } }, lead)).toEqual({ ok: false, code: 'operator_required' });
    expect(await read()).toMatchObject({ staff: { leadId: successor }, items: expect.arrayContaining([expect.objectContaining({ reference: order[1] })]), next: staffed.next });
  } finally {
    await owner.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
  }
});

it('upgrades an open support case without adopting it and safely reapplies', async () => {
  const manifest = readPlatformMigrationManifest(process.cwd()) as PlatformMigrationManifest;
  if (manifest.schemaVersion !== 3) throw new Error('Complete native catalogue required');
  const forward = manifest.forward.find(unit => unit.file.endsWith('_support_assignments.sql'))!.file;
  const store = await installAccountMutationsBeforeForward(manifest, forward, 'bootstrap', 'support-upgrade');
  try {
    const { rows: [hold] } = await store.owner.query(`WITH inserted AS (
        INSERT INTO public.commerce_orders(status,currency_code,total_amount_minor)
        VALUES ('pending_payment','XXX',100) RETURNING id
      ), positions AS (
        INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
        SELECT id,1,1,100,100 FROM inserted
      ) INSERT INTO public.commerce_order_holds(order_id,reason)
        SELECT id,'manual_support' FROM inserted RETURNING id`);
    expect((await store.runner.apply()).applied[0]).toBe(forward);
    expect((await store.runner.apply()).applied).toEqual([]);
    await reconcileSupportAssignments(store.runtime, config.id);
    expect((await store.owner.query('SELECT status FROM public.commerce_order_holds WHERE id=$1', [hold.id])).rows)
      .toEqual([{ status: 'active' }]);
    expect((await store.owner.query('SELECT count(*)::int AS n FROM public.support_assignment_revisions')).rows).toEqual([{ n: 0 }]);
  } finally { await store.close(); }
}, postgresSetupTimeoutMs);

it('tracks one owned renewal through handoff and refusal without changing an agreement', async () => {
  const { submit, queue } = supportActions();
  const buyer = await seedCustomer(), other = await seedCustomer();
  const subscriptionId = randomUUID(), sibling = randomUUID();
  const { rows: [row] } = await db.owner.query(`INSERT INTO public.subscriptions(id,client_id,status,cadence_days,next_cycle_at)
    SELECT id,$1,'active',28,now()+interval '10 days' FROM unnest($2::uuid[]) AS id
    RETURNING to_jsonb(next_cycle_at) AS due`, [buyer.actor.customerRef, [subscriptionId, sibling]]);
  const shipment = { subscriptionId, nextCycleAt: row.due };
  const request = { action: 'shipment', ...shipment, topic: 'quantity' };
  const list = { action: 'list', shipment };
  const unavailable = { ok: false, code: 'starter_shipment_review_unavailable' };
  const agreements = async () => (await db.owner.query('SELECT * FROM public.subscriptions WHERE client_id=$1 ORDER BY id',
    [buyer.actor.customerRef])).rows;
  const before = await agreements();
  expect(await submit(request, other)).toEqual(unavailable);
  const [first, retry] = await Promise.all([submit(request, buyer), submit(request, buyer)]);
  expect(retry).toEqual(first);
  const { requestId } = page(first).requests[0]!;
  expect(page(first).requests).toEqual([{ requestId, kind: 'shipment', entityId: subscriptionId, topic: 'quantity',
    nextCycleAt: row.due, requestedAt: expect.any(String), status: 'pending', actor: 'customer' }]);
  expect(page(await submit(list, other)).requests).toEqual([]);
  expect(page(await submit({ ...list, shipment: { ...shipment, subscriptionId: sibling } }, buyer)).requests).toEqual([]);
  for (const change of [{ topic: 'address' }, { subscriptionId: sibling }, { nextCycleAt: '2021-01-01T00:00:00Z' }]) {
    expect(await submit({ ...request, ...change }, buyer)).toMatchObject({ code: 'starter_support_conflict' });
  }
  expect(await queue({ action: 'list', requestId }, operator)).toEqual(first);
  const forward = { action: 'forwarded', requestId };
  expect(await queue({ ...forward, subscriptionId }, operator)).toMatchObject({ code: 'starter_input_invalid' });
  expect(await queue(forward, buyer)).toMatchObject({ code: 'operator_required' });
  const suggestedAt = new Date(Date.now() + 14 * 86400000).toISOString();
  expect(await queue({ ...forward, suggestedAt }, operator)).toMatchObject({ code: 'starter_input_invalid' });
  const result = await queue(forward, operator);
  expect(page(result).requests).toMatchObject([{ requestId, status: 'forwarded', actor: 'operator' }]);
  expect(await submit(list, buyer)).toEqual(result);
  expect(await agreements()).toEqual(before);

  const fresh = () => ({ ...buyer, commandKey: randomUUID() });
  const pending = page(await submit({ ...request, topic: 'date' }, fresh())).requests[0]!;
  await db.owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '1 microsecond' WHERE id=$1", [subscriptionId]);
  expect(await submit(request, fresh())).toEqual(unavailable);
  expect(await submit(request, buyer)).toEqual(result);
  expect(await queue(forward, operator)).toEqual(result);
  expect(await queue({ ...forward, requestId: pending.requestId }, operator)).toEqual(unavailable);
  expect(await queue({ action: 'declined', requestId: pending.requestId }, operator)).toMatchObject({ ok: true });
  expect(page(await submit(list, buyer)).requests).toMatchObject([
    { requestId: pending.requestId, status: 'declined' }, { requestId, status: 'forwarded' },
  ]);
  await db.owner.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [sibling]);
  expect(await submit({ ...request, subscriptionId: sibling }, fresh())).toEqual(unavailable);
});

it('refuses fresh shipment help on a planned cycle linked to a paid order while replaying earlier receipts', async () => {
  const { submit, queue } = supportActions();
  const buyer = await seedCustomer(), subscriptionId = randomUUID();
  const { rows: [row] } = await db.owner.query(`INSERT INTO public.subscriptions(id,client_id,status,cadence_days,next_cycle_at)
    VALUES ($1,$2,'active',28,now()+interval '10 days') RETURNING to_jsonb(next_cycle_at) AS due`,
  [subscriptionId, buyer.actor.customerRef]);
  const request = { action: 'shipment', subscriptionId, nextCycleAt: row.due, topic: 'date' };
  const pending = page(await submit(request, buyer)).requests[0]!;
  const suggestedAt = new Date(Date.now() + 14 * 86400000).toISOString();
  const forward = { action: 'forwarded', requestId: pending.requestId, suggestedAt };
  const result = await queue(forward, operator);
  expect(page(result).requests).toEqual([{ ...pending, status: 'forwarded', actor: 'operator', suggestedAt }]);
  expect(await queue({ ...forward, suggestedAt: row.due.slice(0, 10) + 'T12:00:00.000Z' }, operator))
    .toMatchObject({ code: 'starter_support_conflict' });
  const fresh = () => ({ ...buyer, commandKey: randomUUID() });
  const second = page(await submit({ ...request, topic: 'item' }, fresh())).requests[0]!;
  await db.owner.query(`WITH planned AS (
    INSERT INTO public.subscription_cycles(subscription_id,scheduled_at,status) VALUES($1,$2,'planned') RETURNING id
  ), paid AS (
    INSERT INTO public.commerce_orders(client_id,subscription_cycle_id,status,currency_code,total_amount_minor,paid_at)
    SELECT $3,id,'paid','XXX',100,now() FROM planned RETURNING id
  ) INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
    SELECT id,1,1,100,100 FROM paid`, [subscriptionId, row.due, buyer.actor.customerRef]);
  const unavailable = { ok: false, code: 'starter_shipment_review_unavailable' };
  expect(await submit(request, fresh())).toEqual(unavailable);
  expect(await queue({ action: 'forwarded', requestId: second.requestId }, operator)).toEqual(unavailable);
  expect(await queue(forward, operator)).toEqual(result);
  expect(await submit(request, buyer)).toEqual(result);
  expect(await queue({ action: 'declined', requestId: second.requestId }, operator)).toMatchObject({ ok: true });
});
