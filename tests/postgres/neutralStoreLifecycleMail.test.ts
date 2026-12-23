import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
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
    expect(text).toContain('Prices include tax.');
  }, 60_000);

it.each([
  ['paused', "subscriptions SET status='paused' WHERE id=$1"],
  ['due now', "subscriptions SET next_cycle_at=now()-interval '1 day' WHERE id=$1"],
  ['of a history that the estimate cannot read', 'subscription_renewal_terms SET next_cycle_number=next_cycle_number+5 WHERE subscription_id=$1'],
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
  expect(await care({ recipient: email })).toMatchObject({ sent: 1, failed: 0 });
  await care({ recipient: email });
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
