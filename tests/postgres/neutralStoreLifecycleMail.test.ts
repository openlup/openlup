import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import { createPostgresFulfillmentStockSyncPort } from '@openlup/platform/fulfillment';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { applyDemoSeed, demonstrationMarker } from '../../examples/neutral-store/installation/install.ts';
import { repairPaidActivation } from '../../examples/neutral-store/host/acquisition-predecessors.ts';
import { dispatchAction, type ApplicationBindings } from '../../examples/neutral-store/host/bindings.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import type { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { runScheduledCare, runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { closePostgres, postgresTeardownTimeoutMs, runPostgresContainer, waitForPostgresTcpReady,
  type PostgresContainer } from '../helpers/postgresContainer.js';

const provider = vi.hoisted(() => ({ requests: [] as { to: string; subject: string; text: string }[], httpStatus: 200 }));
vi.mock('../../examples/neutral-store/owned/email-transport.ts', async original => ({ ...await original<object>(),
  testEmailProvider: async () => ({ createTestEmailSender: () => ({ providerKind: 'synthetic', async sendTest(message: never, decision: { mode: string; reason: string }) {
    const resendId = 'id-' + provider.requests.push(message), ok = provider.httpStatus === 200;
    return { outcome: { ok, resendId: ok ? resendId : null, httpStatus: provider.httpStatus, providerError: ok ? null : 'fixture', aborted: false,
      egressMode: decision.mode, egressReason: decision.reason }, providerResponse: { id: resendId } };
  } }) }) }));

const publicOrigin = 'http://127.0.0.1:4871', config = structuredClone(configurations.supplements!);
config.renewal.enabled = true; config.renewal.sandbox.initial = 'succeeded'; config.renewal.notices.locale = 'en';
let container: PostgresContainer, owner: Pool, migration: Pool, runtime: Pool, runtimeUrl: string, bindings: ApplicationBindings;
/** Mail in memory, so that a repeated pass starts from the database and the stored messages alone. */
const mail = new Map<string, Record<string, unknown>>();
const capture = {
  async writeOnce(key: string, record: never) { if (!mail.has(key)) mail.set(key, structuredClone(record)); },
  async replace(key: string, previous: never, record: never) { expect(mail.get(key)).toEqual(previous); mail.set(key, structuredClone(record)); },
  async read(key: string) { return mail.get(key) ?? null; },
} as ReturnType<typeof createPrivateCapture>;
type Messages = { sent: number; failed: number; skipped: number; waitingForTerms: { count: number; oldestAt: string | null } };
async function care(options: { batchLimit?: number; recipient?: string } = {}) {
  const renewal = { ...config.renewal, subscriptionCare: { ...config.renewal.subscriptionCare, ...(options.batchLimit ? { batchLimit: options.batchLimit } : {}) } };
  const result = await runScheduledCare(runtimeUrl, { ...config, renewal }, { publicOrigin, capture, ...(options.recipient ? { email: { env: { OPENLUP_EMAIL_MODE: 'test',
    OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: options.recipient, OPENLUP_EMAIL_API_KEY: 'synthetic' } } } : {}) });
  return (result as unknown as { messages: Messages }).messages;
}
const confirmation = (id: string) => [...mail.values()].find(record => record.subscriptionId === id && record.kind === 'subscription.created')?.body as string | undefined;
const money = (minor: number) => formatCurrencyMinor(minor, { currency: config.market.currency, locale: 'en' });
const day = (value: unknown) => new Intl.DateTimeFormat('en', { timeZone: config.market.timezone, dateStyle: 'long' }).format(new Date(String(value)));
const nextCycle = async (id: string) => (await owner.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [id])).rows[0].next_cycle_at as Date;
const receipt = async (id: string) => (await owner.query(`SELECT r.state,r.attempt_count AS attempts FROM public.subscription_events e JOIN public.transactional_delivery_receipts r
  ON r.idempotency_key='subscription-notice:event:'||e.id::text WHERE e.subscription_id=$1 AND e.event_type='subscription.activated'`, [id])).rows;
/** A start that stops before the renewal terms exist. */
async function interrupted<T>(work: () => Promise<T>) {
  await owner.query('ALTER TABLE public.subscription_renewal_terms ADD CONSTRAINT fixture_start_fault CHECK (false) NOT VALID');
  try { return await work(); } finally { await owner.query('ALTER TABLE public.subscription_renewal_terms DROP CONSTRAINT fixture_start_fault'); }
}
async function buy(quantity = config.offer.minUnits) {
  const context = () => ({ config, commandKey: randomUUID(), actor: { customerRef: null, operatorRef: null,
    requesterKey: randomUUID().replaceAll('-', '').repeat(2), requestOrigin: 'http://localhost:4319' } }) as never;
  const value = async (operation: Parameters<typeof dispatchAction>[1], input: Record<string, unknown>) => {
    const answer = await dispatchAction(bindings, operation, input, context());
    if (!answer.ok) throw new Error(`${operation}: ${JSON.stringify(answer)}`);
    return answer.value as { expectedTotal?: unknown; renewalNotice?: object; quoteAcceptance?: string; orderRef?: string; token?: string };
  };
  const input = { locale: 'en', email: `${randomUUID()}@example.test`, configuration: config.id, country: config.market.country,
    termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
    line1: '1 Example Lane', city: 'Example City', postalCode: '00000', acquisitionCapability: 'subscription-acquisition.v1',
    cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
      lines: [{ sku: config.offer.products[0]!.sku, quantity }] } };
  const quote = await value('offer.validate', input);
  const created = await value('checkout.create', { ...input, ...quote.renewalNotice, expectedTotal: quote.expectedTotal,
    ...(quote.quoteAcceptance ? { quoteAcceptance: quote.quoteAcceptance } : {}) });
  await value('payment.simulate', { orderRef: created.orderRef, token: created.token, outcome: 'captured' });
  const { rows: [row] } = await owner.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [created.orderRef]);
  return { email: input.email, orderRef: String(created.orderRef), id: String(row.id) };
}

beforeAll(async () => {
  container = await runPostgresContainer({ name: `starter-lifecycle-mail-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance' });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Lifecycle mail PostgreSQL unavailable');
  owner = new Pool({ connectionString: container.connectionString });
  for (const role of ['starter_runtime', 'starter_restore']) await owner.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER
    NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);
  const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
    migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
  migration = new Pool({ connectionString: container.connectionString, options: qualifiedPostgresStartupOptions(installation) });
  await createPlatformPostgresMigrationRunner({ connectionString: container.connectionString }, { installation, poolFactory: () => migration }).apply();
  await owner.query(`COMMENT ON DATABASE neutral_store IS '${demonstrationMarker}'`);
  const url = new URL(container.connectionString); url.username = 'starter_runtime'; url.password = 'synthetic-conformance';
  runtimeUrl = url.toString(); runtime = new Pool({ connectionString: runtimeUrl });
  await applyDemoSeed(config, { connection: owner, installRole: 'postgres', runtimeRole: 'starter_runtime',
    stock: createPostgresFulfillmentStockSyncPort(runtime, { sourceKey: `starter-demo:${config.id}`, readLocalInventoryStock: async () => [] }), close: async () => {} });
  bindings = await composeNativeBindings(runtimeUrl, createOriginPolicy(config, 4319), config, { current: 'k'.repeat(48) });
}, 180_000);
beforeEach(async () => {
  // Each case starts without open mail of an earlier one.
  await owner.query(`INSERT INTO public.subscription_notice_refusals(source,source_id,reason)
    SELECT 'event',e.id,'notice_policy_refused' FROM public.subscription_events e ON CONFLICT DO NOTHING`);
  provider.requests.length = 0; provider.httpStatus = 200;
});
afterAll(async () => {
  await bindings?.close();
  await closePostgres(container, [owner, migration, runtime].filter(Boolean));
}, postgresTeardownTimeoutMs);

it('a confirmation waits for the renewal terms without using an attempt or the place of another one', async () => {
  const waiting = [await interrupted(() => buy()), await interrupted(() => buy())], ready = await buy();
  for (let pass = 0; pass < 8; pass++) {
    expect(await care({ batchLimit: 1 })).toMatchObject({ sent: pass ? 0 : 1, failed: 0, skipped: 0, waitingForTerms: { count: 2, oldestAt: expect.stringMatching(/^2/) } });
  }
  expect(confirmation(ready.id)).toContain('Next charge: ');
  for (const { id } of waiting) { expect(confirmation(id)).toBeUndefined(); expect(await receipt(id)).toEqual([]); }

  const [repaired, stopped] = waiting as [typeof ready, typeof ready];
  await repairPaidActivation(runtime, config, repaired.orderRef);
  await owner.query("UPDATE public.subscriptions SET status='cancelled' WHERE id=$1", [stopped.id]);
  expect(await care()).toMatchObject({ sent: 1, skipped: 1, waitingForTerms: { count: 0, oldestAt: null } });
  expect(confirmation(repaired.id)).toContain(`planned for ${day(await nextCycle(repaired.id))}`);
  expect(confirmation(stopped.id)).toBeUndefined();
});

it.each([['between the two totals', 10_500], ['equal to the second total', 10_296], ['equal to the regular total', 11_100]])(
  'names the amounts of the second and the third delivery with a free delivery limit %s', async (_name, limit) => {
    const keep = config.offer.freeShippingFromMinor;
    config.offer.freeShippingFromMinor = limit;
    let bought: Awaited<ReturnType<typeof buy>>;
    try { bought = await buy(3); } finally { config.offer.freeShippingFromMinor = keep; }
    await care();
    const text = confirmation(bought.id)!, orders: { total: number; shipping: number }[] = [];
    for (const minute of [1, 2]) {
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '5 years' WHERE id<>$1 AND next_cycle_at<now()+interval '3 years'", [bought.id]);
      await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '4 days'+$2*interval '1 minute' WHERE id=$1", [bought.id, minute]);
      for (const days of [5, 5.01]) await runScheduledRenewal(runtimeUrl, config, { publicOrigin, capture, now: () => new Date(Date.now() + days * 86_400_000).toISOString() });
      orders.push((await owner.query(`SELECT o.total_amount_minor::int AS total,(op.cycle_snapshot#>>'{pricingSnapshot,shippingAmountMinor}')::int AS shipping
        FROM public.subscription_renewal_operations op JOIN public.commerce_orders o ON o.renewal_operation_id=op.id WHERE op.subscription_id=$1 ORDER BY op.created_at DESC LIMIT 1`, [bought.id])).rows[0]);
    }
    expect(orders[0]!.total).not.toBe(orders[1]!.total);
    expect(text).toContain(`Next charge: ${money(orders[0]!.total)}, planned for `);
    expect(text).toContain(`Shipping included: ${money(orders[0]!.shipping)}\n`);
    expect(text).toMatch(new RegExp(`From the third delivery: ${money(orders[1]!.total).replace(/[$.]/g, '\\$&')}(?: every \\d+ days)?\\n`));
    expect(text).toContain('Prices include any tax.');
  }, 60_000);

it.each([
  ['paused', "subscriptions SET status='paused' WHERE id=$1"],
  ['due now', "subscriptions SET next_cycle_at=now()-interval '1 day' WHERE id=$1"],
  ['of a history that the estimate cannot read', 'subscription_renewal_terms SET next_cycle_number=next_cycle_number+5 WHERE subscription_id=$1'],
  ['with terms that the estimate refuses', `subscription_renewal_terms SET bundle_template='{"lines":[]}' WHERE subscription_id=$1`],
])('names no amount for a subscription that is %s', async (_name, change) => {
  const { id } = await buy();
  await owner.query(`UPDATE public.${change}`, [id]);
  expect(await care()).toMatchObject({ sent: 1, failed: 0 });
  expect(confirmation(id)).toContain('The amount and date of your next charge are in your account.\nManage or cancel online');
  expect(confirmation(id)).not.toMatch(/Next charge:|Shipping included|\b0 /);
});

it('corrects a text that never left the store, and sends it once', async () => {
  const { id, email } = await buy();
  expect(await care({ recipient: 'other@example.test' })).toMatchObject({ sent: 0, failed: 1 });
  const first = confirmation(id)!;
  await owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '3 days' WHERE id=$1", [id]);
  // The first try fixed the language of this message. A new setting applies to later ones.
  config.renewal.notices.locale = 'pl';
  try {
    expect(await care({ recipient: email })).toMatchObject({ sent: 1, failed: 0 });
    await care({ recipient: email });
  } finally { config.renewal.notices.locale = 'en'; }
  expect(provider.requests).toHaveLength(1);
  expect(provider.requests[0]!.text).toContain(`planned for ${day(await nextCycle(id))}`);
  expect(provider.requests[0]!.text).toBe(confirmation(id));
  expect(confirmation(id)).not.toBe(first);
});

it('keeps the text that the provider may have received', async () => {
  const { id, email } = await buy();
  provider.httpStatus = 500;
  expect(await care({ recipient: email })).toMatchObject({ sent: 0, failed: 1 });
  const first = confirmation(id)!;
  await owner.query("UPDATE public.subscriptions SET next_cycle_at=next_cycle_at+interval '3 days' WHERE id=$1", [id]);
  provider.httpStatus = 200;
  for (let pass = 0; pass < 3; pass++) await care({ recipient: email });
  expect(provider.requests).toHaveLength(1);
  expect(confirmation(id)).toBe(first);
});

const eventOf = async (id: string) => String((await owner.query("SELECT id FROM public.subscription_events WHERE subscription_id=$1 AND event_type='subscription.activated'", [id])).rows[0].id);
/** Change a stored fact of the past, which the store itself never does. */
const rewrite = async (statement: string) => owner.query(`SET session_replication_role=replica; ${statement}; SET session_replication_role=origin`);
const attempts = async (key: string) => Number((await owner.query('SELECT attempt_count FROM public.transactional_delivery_receipts WHERE idempotency_key=$1', [key])).rows[0]?.attempt_count ?? 0);
const lastTry = async (key: string, ago: string) => owner.query(`UPDATE public.transactional_delivery_receipts SET created_at=now()-$2::interval,
  updated_at=now()-$2::interval,failed_at=now()-$2::interval WHERE idempotency_key=$1`, [key, ago]);
const sentTo = () => provider.requests.map(request => request.to);
/** A stored text of something else, so that the mail fails before the sender. */
const breakText = (key: string) => mail.set(key, { messageKey: 'other' });

it.each(['before the sender', 'at the sender'])('a confirmation that always fails %s does not hold back the neighbouring one', async where => {
  const blocked = await buy(), approved = await buy(), id = randomUUID().slice(0, -1);
  for (const [bought, last] of [[blocked, '1'], [approved, '2']] as const) {
    await rewrite(`UPDATE public.subscription_events SET id='${id}${last}' WHERE id='${await eventOf(bought.id)}'`);
  }
  if (where === 'before the sender') breakText(`subscription-notice:event:${id}1`);
  const keep = config.renewal.subscriptionCare.dispatch.maxAttempts;
  config.renewal.subscriptionCare.dispatch.maxAttempts = 1000;
  // Each pass is a new draw between two. Thirty lost draws in a row do not happen.
  try { for (let pass = 0; pass < 30 && !provider.requests.length; pass++) await care({ batchLimit: 1, recipient: approved.email }); }
  finally { config.renewal.subscriptionCare.dispatch.maxAttempts = keep; }
  expect(sentTo()).toEqual([approved.email]);
});

it('tries a refused confirmation once a day after the last quick try, and sends it once', async () => {
  const { id, email } = await buy(), key = `subscription-notice:event:${await eventOf(id)}`;
  for (let pass = 0; pass < 8; pass++) await care({ recipient: 'other@example.test' });
  expect(await attempts(key)).toBe(6);
  await care({ recipient: email });
  expect(sentTo()).toEqual([]);
  await lastTry(key, '25 hours');
  for (let pass = 0; pass < 2; pass++) await care({ recipient: 'other@example.test' });
  expect(await attempts(key)).toBe(7);
  await lastTry(key, '25 hours');
  for (let pass = 0; pass < 3; pass++) await care({ recipient: email });
  expect(sentTo()).toEqual([email]);
});

it('ends the daily tries after 30 days, and when the provider may have the mail, without using a place', async () => {
  const lost = await buy(), old = await buy(), keys = [lost, old].map(async ({ id }) => `subscription-notice:event:${await eventOf(id)}`);
  const [lostKey, oldKey] = await Promise.all(keys) as [string, string];
  provider.httpStatus = 500;
  for (let pass = 0; pass < 6; pass++) await care({ recipient: lost.email });
  provider.httpStatus = 200;
  expect([await attempts(lostKey), await attempts(oldKey), sentTo()]).toEqual([6, 6, [lost.email]]);
  await rewrite(`UPDATE public.subscription_events SET occurred_at=now()-interval '31 days' WHERE id='${await eventOf(old.id)}'`);
  for (const key of [lostKey, oldKey]) await lastTry(key, '25 hours');
  const ready = await buy();
  expect(await care({ batchLimit: 1, recipient: ready.email })).toMatchObject({ sent: 1, failed: 0 });
  await care({ recipient: old.email }); await care({ recipient: lost.email });
  expect([await attempts(lostKey), await attempts(oldKey), sentTo()]).toEqual([6, 6, [lost.email, ready.email]]);
});

describe('warnings about a missing payment method', () => {
  const warning = async (id: string) => (await owner.query(`SELECT id,status,attempts,round(extract(epoch FROM available_at-now())/60)::int AS minutes
    FROM public.outbox_events WHERE aggregate_id=$1 AND event_type='subscription.notice.at_risk'`, [id])).rows[0];
  const due = async (id: string) => owner.query("UPDATE public.outbox_events SET available_at=now() WHERE aggregate_id=$1 AND event_type='subscription.notice.at_risk'", [id]);
  async function atRisk(hours: number) {
    const bought = await buy();
    await owner.query("UPDATE public.subscription_method_states SET health_state='method_missing' WHERE subscription_id=$1", [bought.id]);
    await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+make_interval(hours=>$2) WHERE id=$1", [bought.id, hours]);
    await owner.query("INSERT INTO public.subscription_notice_refusals(source,source_id,reason) VALUES('event',$1,'notice_policy_refused')", [await eventOf(bought.id)]);
    return bought;
  }
  afterEach(async () => { await owner.query("UPDATE public.subscriptions SET next_cycle_at=now()+interval '90 days' WHERE next_cycle_at<now()+interval '6 days'"); });

  it.each(['before the sender', 'at the sender'])('that always fail %s do not hold back the next one', async where => {
    const blocked = await atRisk(60), approved = await atRisk(72);
    expect(await care({ batchLimit: 1, recipient: 'other@example.test' })).toMatchObject({ sent: 0, failed: 1 });
    if (where === 'before the sender') { breakText(`subscription-notice:event:${(await warning(blocked.id)).id}`); await due(blocked.id); await care({ batchLimit: 1, recipient: approved.email }); }
    expect(await care({ batchLimit: 1, recipient: approved.email })).toMatchObject({ sent: 1, failed: 0 });
    expect(await care({ recipient: approved.email })).toMatchObject({ sent: 0, failed: 0 });
    expect(sentTo()).toEqual([approved.email]);
  });

  it('wait longer after each failure, at most six hours, and are sent once', async () => {
    const { id, email } = await atRisk(100);
    for (const minutes of [5, 10, 20, 40, 80, 160, 320, 360, 360]) {
      await care({ recipient: 'other@example.test' }); await care({ recipient: 'other@example.test' });
      expect(await warning(id)).toMatchObject({ status: 'pending', minutes });
      await due(id);
    }
    for (let pass = 0; pass < 3; pass++) await care({ recipient: email });
    expect(sentTo()).toEqual([email]);
    expect((await warning(id)).status).toBe('processed');
  });

  it('of an earlier release wait by the receipt of their last failure', async () => {
    const { id } = await atRisk(72);
    const event = (await owner.query(`INSERT INTO public.subscription_events(subscription_id,event_type,idempotency_key,payload)
      SELECT id,'subscription.notice.at_risk','at-risk:missing:'||day,jsonb_build_object('cause','missing','renewalDay',day)
      FROM (SELECT id,to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS day FROM public.subscriptions WHERE id=$1) s RETURNING id`, [id])).rows[0].id;
    const key = `subscription-notice:event:${event}`;
    for (let pass = 0; pass < 2; pass++) await care({ recipient: 'other@example.test' });
    expect([await attempts(key), await warning(id)]).toEqual([1, undefined]);
    await lastTry(key, '6 minutes');
    for (let pass = 0; pass < 2; pass++) await care({ recipient: 'other@example.test' });
    expect(await attempts(key)).toBe(2);
  });

  it('get one more try before their time ends', async () => {
    const { id } = await atRisk(49);
    await care({ recipient: 'other@example.test' });
    await owner.query("UPDATE public.outbox_events SET attempts=8,available_at=now() WHERE aggregate_id=$1 AND event_type='subscription.notice.at_risk'", [id]);
    await care({ recipient: 'other@example.test' });
    // Two days before the charge the warning is over. That is in one hour, not in six.
    expect(await warning(id)).toMatchObject({ attempts: 9, minutes: 50 });
  });
});
