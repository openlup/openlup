import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDirectOperatorInvitationStore, createDirectOperatorIdentityDirectory } from '@openlup/platform/identity';
import { createAccountMutationsTemplate, type AccountMutationsStore, type AccountMutationsTemplate } from './customerAccountMutations.fixture.js';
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
  expect(await submit({ action: 'list' }, customer)).toEqual(all);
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

it('returns the open request for a repeat with a new key and accepts a new request after the decision', async () => {
  const { submit, queue } = supportActions();
  const buyer = await seedCustomer();
  const open = await submit({ action: 'export' }, buyer);
  const repeat = await submit({ action: 'export' }, { ...buyer, commandKey: randomUUID() });
  expect(repeat).toEqual(open);
  expect(await submit({ action: 'erasure' }, { ...buyer, commandKey: randomUUID() })).toMatchObject({ ok: true });
  const owned = page(await submit({ action: 'list' }, buyer)).requests;
  expect(owned.filter(row => row.kind === 'export')).toHaveLength(1);
  const requestId = page(open).requests[0]!.requestId;
  expect(await queue({ action: 'declined', requestId }, operator)).toMatchObject({ ok: true });
  const fresh = page(await submit({ action: 'export' }, { ...buyer, commandKey: randomUUID() })).requests[0]!;
  expect(fresh).toMatchObject({ kind: 'export', status: 'pending' });
  expect(fresh.requestId).not.toBe(requestId);
  expect(page(await submit({ action: 'list' }, buyer)).requests.filter(row => row.kind === 'export')
    .map(row => row.status).sort()).toEqual(['declined', 'pending']);
});

it('pages past 100 open requests without skipping or repeating tied rows and keeps decisions last', async () => {
  const { queue } = supportActions();
  const buyer = await seedCustomer();
  // Legacy pending rows at tied and sub-millisecond timestamps, older than any other request.
  const seeded = (await db.owner.query(`INSERT INTO public.customer_account_events(client_id,event_type,entity_type,payload,occurred_at)
    SELECT $1,'customer.support_requested','export',jsonb_build_object('idempotencyKey',gen_random_uuid()::text),
      CASE WHEN i=0 THEN timestamptz '2000-01-01T00:00:00Z' ELSE timestamptz '2000-01-02T00:00:00Z' + (i % 2) * interval '1 microsecond' END
    FROM generate_series(0,102) i RETURNING id, occurred_at`, [buyer.actor.customerRef])).rows as { id: string; occurred_at: Date }[];
  const oldest = seeded.find(row => row.occurred_at.getUTCDate() === 1)!.id;
  const decided = seeded.filter(row => row.id !== oldest).slice(0, 2).map(row => row.id);
  await db.owner.query(`INSERT INTO public.customer_account_events(client_id,event_type,entity_type,entity_id,payload,occurred_at)
    SELECT $1,'operator.support_reviewed','forwarded',id,'{}',now() FROM unnest($2::uuid[]) id`, [buyer.actor.customerRef, decided]);
  const expected = (await db.owner.query(`SELECT r.id FROM public.customer_support_receipts() r
    WHERE r.kind IN ('invoice','address','export','erasure')
    ORDER BY EXISTS (SELECT FROM public.customer_support_receipts() d WHERE d.client_id=r.client_id AND d.entity_id=r.id
      AND d.kind IN ('forwarded','declined')), r.occurred_at DESC, r.id DESC`)).rows.map(row => row.id as string);
  expect(expected.length).toBeGreaterThan(100);
  expect(expected.length).toBeLessThanOrEqual(200);
  const first = page(await queue({ action: 'list' }, operator));
  expect(first.requests).toHaveLength(100);
  expect(first.next).toMatchObject({ decided: false, requestId: first.requests.at(-1)!.requestId });
  const second = page(await queue({ action: 'list', after: first.next! }, operator));
  expect(second.next).toBeNull();
  const ids = [...first.requests, ...second.requests].map(row => row.requestId);
  expect(ids).toEqual(expected);
  const pending = second.requests.filter(row => row.status === 'pending');
  expect(pending.at(-1)!.requestId).toBe(oldest);
  expect(first.requests.every(row => row.status === 'pending')).toBe(true);
  expect(second.requests.slice(pending.length).every(row => row.status !== 'pending')).toBe(true);
  expect(second.requests.map(row => row.requestId)).toEqual(expect.arrayContaining(decided));
});
