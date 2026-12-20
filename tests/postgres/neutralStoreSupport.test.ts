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
