import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import type { OfferQuote } from '../../examples/neutral-store/shared/offer.ts';
import { buildRoscaDisclosure } from '../../examples/neutral-store/shared/rosca-disclosure.ts';
import { postgresSetupTimeoutMs, postgresTeardownTimeoutMs } from '../helpers/postgresContainer.js';
import {
  buildUsConfiguration,
  createOwnedAdaptersFixture,
  ownConnection,
  providerKind,
} from '../helpers/neutralStoreOwnedAdaptersHarness.js';

const fixture = createOwnedAdaptersFixture('starter-owned-tax-independence');
let installer: Pool | undefined;
let runtime: Pool | undefined;
let scratch = '';
let app = '';
let adapterLogPath = '';
let runtimeUrl = '';
let baseURL = '';
const {
  runCommand,
  readAdapterLog,
  callAction,
  signGatewayWebhook,
} = fixture;

beforeAll(async () => {
  ({
    installer,
    runtime,
    scratch,
    app,
    adapterLogPath,
    runtimeUrl,
    baseURL,
  } = await fixture.setup());
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await fixture.teardown();
}, postgresTeardownTimeoutMs);

describe.sequential('keeps paid subscriptions independent of tax', () => {
  const tax = (fault: '' | 'refuse' | 'unsent' | 'slow' | 'lost' | `silent:${string}`) => writeFileSync(adapterLogPath + '.tax-fault', fault);
  const paidReadback = (on: boolean | string) => writeFileSync(adapterLogPath + '.paid-readback', on === true ? 'on' : on || 'off');
  const config = buildUsConfiguration();
  // Each purchase has its own buyer, so the attempt limit per email never applies.
  const buyer = (address: Record<string, string> = {}) => ({ locale: 'en', email: `tax-${randomUUID()}@example.test`, configuration: config.id, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: 'US', subdivisionCode: 'NY', termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer',
      phone: '2125550101', line1: '100 Broadway', city: 'New York', postalCode: '10005', ...address,
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] } });
  const buy = async (address?: Record<string, string>) => {
    const request = buyer(address);
    const offer = (await callAction('offer.validate', request)).body.value!;
    const disclosure = buildRoscaDisclosure({ locale: 'en', legalRevision: config.legal.revision, money: minor => `$${(minor / 100).toFixed(2)}`,
      cancelPath: '/account#subscriptions', quote: { ...(offer as unknown as OfferQuote), mode: 'subscription',
        cadenceDays: config.offer.defaultCadenceDays, taxIncluded: false } });
    const created = await callAction('checkout.create', { ...request, quoteAcceptance: offer.quoteAcceptance, expectedTotal: offer.expectedTotal,
      disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure });
    expect(created.body, JSON.stringify(created.body)).toMatchObject({ ok: true });
    return String(created.body.value!.orderRef);
  };
  const capture = async (order: string) => (await installer!.query(`SELECT i.id AS intent, i.amount_minor::int AS amount, p.provider_attempt_id AS remote
    FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts p ON p.settlement_intent_id=i.id WHERE i.order_id=$1`, [order])).rows[0];
  type Charge = { intent: string; amount: number; remote: string };
  const deliver = async (charge: Charge, id: string, createdAt = new Date().toISOString(), type = 'payment.succeeded', card = true) => {
    const webhook = signGatewayWebhook({ id, type, createdAt, providerPaymentRef: charge.remote, intentRef: charge.intent, amountMinor: charge.amount, currency: 'USD',
      ...(card ? { customerRef: 'cus_owned', paymentMethodRef: 'pm_owned_' + charge.remote, setupFutureUsage: 'off_session' } : {}) });
    return (await fetch(`${baseURL}/api/webhooks/${providerKind}`, { method: 'POST', headers: { Host: new URL(baseURL).host,
      ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature }, body: webhook.rawBody })).status;
  };
  const state = async (order: string) => (await installer!.query(`SELECT to_jsonb(q) AS row FROM (SELECT o.status AS "order", i.status AS intent, a.state AS activation,
      s.status AS subscription, t.subscription_id IS NOT NULL AS terms, op.state AS renewal, public.tax_transaction_read(o.id)->>'status' AS tax
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    LEFT JOIN public.subscription_activations a ON a.order_id=o.id LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
    LEFT JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE o.id=$1) q`, [order])).rows[0].row;
  const log = (op: string) => readAdapterLog().filter(row => row.op === op) as unknown as Array<{ request?: { transactionRef: string } }>;
  const sent = (from: number) => log('commit').slice(from).map(row => row.request);
  const commits = () => log('commit').length;
  const worker = () => JSON.parse(runCommand(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl,
    '--diagnostics'], app, { PGPASSWORD: 'synthetic-conformance' }).trim().split('\n').at(-1)!);
  const paidMail = async (order: string) => (await installer!.query(`SELECT status, attempts FROM public.outbox_events
      WHERE event_type='commerce.order.paid.email' AND aggregate_id=$1`, [order])).rows;
  const refusal = (orderRef: string) => ({ orderRef, reason: 'tax_transaction_commit_failed:tax_calculation_unusable' });
  const started = { order: 'paid', intent: 'settled', activation: 'active', subscription: 'active', terms: true };

  const start = async () => {
    const orderId = await buy();
    return { orderId, charge: await capture(orderId) as Charge };
  };
  const direct = async (input: { renewal?: boolean; now?: () => string } = {}) => {
    const { runScheduledRenewal } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const { createPrivateCapture } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/private-capture.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    return runScheduledRenewal(url.toString(), input.renewal === false ? { ...config, renewal: { ...config.renewal, enabled: false } } : config,
      { diagnostics: true, capture: createPrivateCapture(join(app, '.context/captured-messages')), ...(input.now ? { now: input.now } : {}) });
  };
  const nothing = { posted: 0, unposted: [] };
  const commitStarted = async (from: number) => {
    for (let i = 0; commits() === from && i < 100; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(commits()).toBe(from + 1);
  };

  it('quotes, charges and refunds other spellings of an address with the same tax, and refuses a state name', async () => {
    tax('');
    // Earlier tests in this file can change the price, so the usual spelling gives the amount.
    const { amount } = await capture(await buy()) as Charge;
    for (const address of [{ postalCode: '10005-0001' }, { subdivisionCode: 'ny' }, { subdivisionCode: 'US-NY' }] as Record<string, string>[]) {
      const orderId = await buy(address), charge = await capture(orderId) as Charge, reversed = log('reverse').length;
      expect(charge.amount).toBe(amount);
      expect(await deliver(charge, 'evt_address_' + orderId)).toBe(200);
      for (const event of ['first', 'second']) expect(await deliver(charge, `evt_address_${event}_${orderId}`, undefined, 'payment.refunded')).toBe(200);
      expect(await state(orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });
      expect(log('reverse')).toHaveLength(reversed + 1);
    }
    for (const subdivisionCode of ['New York', 'California']) {
      expect((await callAction('offer.validate', buyer({ subdivisionCode }))).body).toMatchObject({ ok: false });
    }
  }, 60_000);

  it('starts a first purchase, answers the provider and posts its sale later', async () => {
    tax('refuse');
    const { orderId, charge } = await start();
    expect(await state(orderId)).toMatchObject({ order: 'pending_payment', tax: 'pending' });
    const at = new Date().toISOString(), before = commits();
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'pending' });
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(worker().taxPosting.unposted).toContainEqual(refusal(orderId));
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'committed' });
    const requests = sent(before);
    expect(requests.length).toBeGreaterThan(2);
    for (const request of requests) expect(request).toEqual(requests[0]);
    // The same evidence reference as in earlier releases, so a sale whose reply they lost repeats unchanged.
    expect(requests[0]).toMatchObject({ captureEvidenceRef: 'capture:evt_tax_first' });
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(worker().taxPosting).toMatchObject(nothing);
    expect(sent(before)).toHaveLength(requests.length);
    // One paid-order email, however often the payment and the worker repeat.
    expect(await paidMail(orderId)).toEqual([{ status: 'processed', attempts: 1 }]);
  }, 120_000);

  it('posts one sale once for a webhook and two workers together, and repeats a lost reply unchanged', async () => {
    tax('refuse');
    const shared = await start();
    expect(await deliver(shared.charge, 'evt_shared', new Date().toISOString())).toBe(200);
    let before = commits();
    tax('slow');
    const runs = await Promise.all([direct({ renewal: false }), direct({ renewal: false }), deliver(shared.charge, 'evt_shared_again')]);
    // The event comes again when a worker holds the order.
    if (runs[2] !== 200) expect([runs[2], await deliver(shared.charge, 'evt_shared_after')]).toEqual([503, 200]);
    expect(commits()).toBe(before + 1);
    for (const run of [runs[0], runs[1]]) for (const row of run.taxPosting.unposted) {
      expect(row).toEqual({ orderRef: shared.orderId, reason: 'tax_posting_in_progress' });
    }
    expect(await state(shared.orderId)).toMatchObject({ ...started, tax: 'committed' });

    // A clock behind the capture proves nothing about the sale, so the event comes again.
    const early = await start();
    expect(await deliver(early.charge, 'evt_early', new Date(Date.now() + 8_000).toISOString())).toBe(503);
    expect(await state(early.orderId)).toMatchObject({ ...started, tax: 'pending' });
    await new Promise(resolve => setTimeout(resolve, 8_500));
    expect(await deliver(early.charge, 'evt_early_again')).toBe(200);
    expect(await state(early.orderId)).toMatchObject({ ...started, tax: 'committed' });

    const lost = await start();
    before = commits();
    tax('lost');
    // The subscription has started. Only the unknown sale makes the provider deliver the event again, as before.
    const at = new Date().toISOString();
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(503);
    expect(await state(lost.orderId)).toMatchObject({ ...started, tax: 'pending' });
    // An outage before the next send proves nothing about the first one.
    tax('unsent');
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(503);
    tax('lost');
    expect(worker().taxPosting).toMatchObject({ posted: 0, unposted: [{ orderRef: lost.orderId, reason: 'tax_posting_failed' }] });
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    const requests = sent(before);
    expect(requests).toHaveLength(4);
    for (const request of requests) expect(request).toEqual(requests[0]);
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(200);
    expect(sent(before)).toHaveLength(4);
  }, 180_000);

  it('finishes a purchase that an earlier release left without a subscription when its event is delivered again', async () => {
    tax('');
    const { orderId, charge } = await start(), at = new Date().toISOString();
    // An earlier release settled the payment and stopped before it saved the card.
    await installer!.query(`ALTER TABLE public.payment_method_ref_receipts ADD CONSTRAINT fixture_method_fault
      CHECK (idempotency_key NOT LIKE 'provider-webhook:%:method-ref') NOT VALID`);
    try { expect(await deliver(charge, 'evt_left', at)).toBe(503); }
    finally { await installer!.query('ALTER TABLE public.payment_method_ref_receipts DROP CONSTRAINT fixture_method_fault'); }
    expect(await state(orderId)).toMatchObject({ order: 'paid', intent: 'settled', activation: 'provisional', subscription: null });
    // That release did not record the pending sale of a first subscription either.
    await installer!.query('DELETE FROM public.tax_transactions WHERE order_id=$1', [orderId]);
    const gaps = JSON.parse(runCommand(process.execPath, ['lifecycle.mjs', 'activation-gaps', '--configuration', 'us-owned', '--database-url', runtimeUrl],
      app, { PGPASSWORD: 'synthetic-conformance' }).trim());
    expect(gaps.gaps).toContainEqual(expect.objectContaining({ orderRef: orderId, operation: 'activation', nextAction: 'escalate' }));
    const charged = log('execute').length;
    // The missing start does not hold back the sale.
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await deliver(charge, 'evt_left', at)).toBe(200);
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'committed' });
    expect(log('execute')).toHaveLength(charged);
    expect(await paidMail(orderId)).toHaveLength(1);
  }, 120_000);

  it('reverses a sale that is posted while its full refund arrives, and posts none after a refund', async () => {
    const reversals = () => log('reverse').length;
    const refund = (charge: Charge, id: string, at?: string) => deliver(charge, id, at, 'payment.refunded');
    // Tax refused, or its adapter failed before it sent anything. The refund leaves nothing to post or reverse.
    for (const fault of ['refuse', 'unsent'] as const) {
      tax(fault);
      const unsent = await start();
      expect(await deliver(unsent.charge, 'evt_none_' + fault)).toBe(fault === 'refuse' ? 200 : 503);
      expect(await state(unsent.orderId)).toMatchObject({ ...started, tax: 'pending' });
      tax('');
      const counts = [commits(), reversals()];
      expect(await refund(unsent.charge, 'evt_none_refund_' + fault)).toBe(200);
      expect(worker().taxPosting).toMatchObject(nothing);
      expect([commits(), reversals()]).toEqual(counts);
      expect(await state(unsent.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    }
    // The order is cancelled after its payment and the store keeps the money, so its sale is still due until a refund.
    tax('unsent');
    const cancelled = [await start(), await start()], at = new Date().toISOString();
    for (const { orderId, charge } of cancelled) {
      expect(await deliver(charge, 'evt_cancelled_' + orderId, at)).toBe(503);
      await installer!.query("UPDATE public.commerce_orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [orderId]);
    }
    tax('');
    expect(await refund(cancelled[1]!.charge, 'evt_cancelled_refund')).toBe(200);
    expect(await deliver(cancelled[0]!.charge, 'evt_cancelled_' + cancelled[0]!.orderId, at)).toBe(200);
    expect(await state(cancelled[0]!.orderId)).toMatchObject({ order: 'cancelled', tax: 'committed' });
    expect(worker().taxPosting).toMatchObject(nothing);
    expect(await state(cancelled[1]!.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    // The refund arrives while a worker is posting. It is recorded at once, and the repeated event reverses the posted sale.
    tax('refuse');
    const during = await start();
    expect(await deliver(during.charge, 'evt_during')).toBe(200);
    tax('slow');
    let posted = commits();
    const reversed = reversals(), again = new Date().toISOString();
    const posting = direct({ renewal: false });
    await commitStarted(posted);
    expect(await refund(during.charge, 'evt_during_refund', again)).toBe(503);
    expect(await state(during.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    expect((await posting).taxPosting).toMatchObject({ posted: 1, unposted: [],
      unreversed: expect.arrayContaining([{ orderRef: during.orderId, reason: 'tax_reversal_missing' }]) });
    for (let repeat = 0; repeat < 2; repeat += 1) expect(await refund(during.charge, 'evt_during_refund', again)).toBe(200);
    expect([commits(), reversals()]).toEqual([posted + 1, reversed + 1]);
    expect(await state(during.orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });

    // Two slow sales hold both places. The refund of a third order is still recorded at once and reversed by its next event.
    tax('');
    const [slowA, slowB, other] = [await start(), await start(), await start()];
    expect(await deliver(other.charge, 'evt_other')).toBe(200);
    tax('slow');
    posted = commits();
    const slow = [deliver(slowA.charge, 'evt_slow_a'), deliver(slowB.charge, 'evt_slow_b')];
    for (let i = 0; commits() < posted + 2 && i < 40; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
    expect(commits()).toBe(posted + 2);
    expect(await refund(other.charge, 'evt_other_refund', again)).toBe(503);
    expect(await state(other.orderId)).toMatchObject({ order: 'refunded', tax: 'committed' });
    expect(await Promise.all(slow)).toEqual([200, 200]);
    expect(await refund(other.charge, 'evt_other_refund', again)).toBe(200);
    expect(await state(other.orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });

    // The reply to the sale is lost and nobody knows whether it is posted, so the worker names the refunded order.
    tax('lost');
    const lost = await start();
    expect(await deliver(lost.charge, 'evt_refund_lost')).toBe(503);
    expect(await refund(lost.charge, 'evt_refund_lost_refund')).toBe(200);
    tax('');
    const { unposted, unreversed } = worker().taxPosting;
    expect(unposted).toEqual([]);
    expect(unreversed).toContainEqual({ orderRef: lost.orderId, reason: 'tax_sale_unconfirmed' });
    for (const orderRef of [during.orderId, other.orderId]) expect(unreversed).not.toContainEqual(expect.objectContaining({ orderRef }));
  }, 180_000);

  it('renews while tax refuses, by webhook and by status check, and posts each sale once', async () => {
    tax('');
    const { orderId, charge: initial } = await start();
    expect(await deliver(initial, 'evt_renewing')).toBe(200);
    const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [orderId])).rows[0].id;
    const nextCycle = async () => (await installer!.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscription])).rows[0].next_cycle_at.getTime() as number;
    const charge = async () => {
      const at = new Date(Date.now() - 120_000).toISOString();
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, at]);
      await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, at]);
      worker();
      const order = (await installer!.query(`SELECT o.id FROM public.commerce_orders o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
        WHERE op.subscription_id=$1 ORDER BY op.created_at DESC LIMIT 1`, [subscription])).rows[0].id as string;
      expect(await state(order)).toMatchObject({ order: 'pending_payment', tax: 'pending' });
      return order;
    };
    const renewed = { order: 'paid', intent: 'settled', renewal: 'succeeded' };

    // Renewal by webhook: the cycle moves although tax refuses.
    tax('refuse');
    const byWebhook = await charge(), webhookCapture = await capture(byWebhook);
    expect(await deliver(webhookCapture, 'evt_tax_renewal')).toBe(200);
    expect(await state(byWebhook)).toMatchObject({ ...renewed, tax: 'pending' });
    expect(await nextCycle()).toBeGreaterThan(Date.now());
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await state(byWebhook)).toMatchObject({ ...renewed, tax: 'committed' });

    // Renewal by status check: no webhook ever arrives, so only the worker can post the sale.
    tax('refuse');
    const byReadback = await charge();
    const lease = (await installer!.query(`SELECT op.lease_expires_at FROM public.subscription_renewal_operations op
      JOIN public.commerce_orders o ON o.renewal_operation_id=op.id WHERE o.id=$1`, [byReadback])).rows[0].lease_expires_at.getTime() + 1;
    paidReadback('paid:' + (await capture(byReadback)).intent);
    // The run that settles the renewal also reports its sale.
    const settled = await direct({ now: () => new Date(lease).toISOString() });
    expect(settled.taxPosting).toMatchObject({ posted: 0, unposted: [refusal(byReadback)] });
    paidReadback(false);
    expect(await state(byReadback)).toMatchObject({ ...renewed, tax: 'pending' });
    expect(await nextCycle()).toBeGreaterThan(Date.now());
    expect(worker().taxPosting).toMatchObject({ posted: 0, unposted: [refusal(byReadback)] });
    tax('');
    // A failed run still names the unposted sale, whether the renewals or their setup fail.
    tax('refuse');
    for (const [file, fault] of [['owned/renewal-policy.ts', "export const renewalPolicy = async () => { throw new Error('fixture_policy_fault'); };\n"],
      ['owned/renewal-policy.ts', "throw new Error('fixture_policy_import_fault');\n"],
      ['owned/payment-rail.ts', "throw new Error('fixture_rail_fault');\n"]] as const) {
      const path = join(app, file), source = readFileSync(path, 'utf8');
      writeFileSync(path, fault);
      try {
        const failed = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
          { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain(JSON.stringify({ taxPosting: { posted: 0, unposted: [refusal(byReadback)] } }).slice(0, -2));
      } finally { writeFileSync(path, source); }
    }
    tax('');
    // Turning renewals off must not strand a sale that is already paid.
    const disabled = await direct({ renewal: false });
    expect(disabled).toMatchObject({ code: 'disabled', taxPosting: { posted: 1, unposted: [] } });
    expect(await state(byReadback)).toMatchObject({ ...renewed, tax: 'committed' });
    // Without a pending sale or renewals the run never loads the mount, so a mount that needs the web host's settings cannot fail it.
    const mount = join(app, 'owned/host-mount.ts'), mountSource = readFileSync(mount, 'utf8');
    writeFileSync(mount, "throw new Error('fixture_mount_fault');\n");
    try {
      for (const taxBasis of ['tax_inclusive', 'tax_exclusive'] as const) {
        const stopped = { ...config, renewal: { ...config.renewal, enabled: false }, purchase: { ...config.purchase, taxBasis } };
        const plain = spawnSync(process.execPath, ['--input-type=module', '-e', `const { runScheduledRenewal } = await import('./host/scheduled-renewal.ts');
          console.log((await runScheduledRenewal(${JSON.stringify(runtimeUrl)}, ${JSON.stringify(stopped)})).code);`],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
        expect(plain.stdout.trim(), plain.stderr).toBe('disabled');
      }
    } finally { writeFileSync(mount, mountSource); }
  }, 240_000);

  // The provider has the money and the run died before the store saved the payment's reference. The provider's signed
  // event names the store's payment intent and the payment, so it saves the reference itself and closes the case.
  const dieFile = () => adapterLogPath + '.die-after-charge';
  const readbacks = (intent: string) => (existsSync(adapterLogPath + '.readbacks') ? readFileSync(adapterLogPath + '.readbacks', 'utf8') : '')
    .split('\n').filter(line => line === intent).length;
  const waitFile = () => adapterLogPath + '.wait-after-charge';
  const dueRenewal = async () => {
    const { orderId, charge: initial } = await start();
    expect(await deliver(initial, 'evt_first_' + orderId)).toBe(200);
    const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [orderId])).rows[0].id as string;
    const due = new Date(Date.now() - 120_000).toISOString();
    await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, due]);
    await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, due]);
    return subscription;
  };
  const lostRenewal = async () => {
    const subscription = await dueRenewal();
    writeFileSync(dieFile(), '');
    try {
      const died = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(died.signal, died.stderr).toBe('SIGKILL');
    } finally { rmSync(dieFile()); }
    // The dead run also holds the lease of its job. The test ends that wait early.
    await installer!.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE lease_until>now()");
    return renewalOf(subscription);
  };
  const renewalOf = async (subscription: string) => {
    const saved = (await installer!.query(`SELECT op.id AS operation, op.operation_fingerprint AS fingerprint, i.id AS intent, i.order_id AS "order",
        i.amount_minor::int AS amount, a.id AS attempt, a.request_payload AS request
      FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      JOIN public.payment_provider_attempts a ON a.settlement_intent_id=i.id WHERE op.subscription_id=$1`, [subscription])).rows;
    expect(saved).toHaveLength(1);
    const row = saved[0] as { operation: string; fingerprint: string; intent: string; order: string; amount: number; attempt: string; request: Record<string, string> };
    const charges = () => readAdapterLog().filter(entry => entry.op === 'execute' && entry.intent === row.intent);
    expect(charges()).toHaveLength(1);
    const { readExceptions } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    return {
      ...row, charges, charge: { intent: row.intent, amount: row.amount, remote: charges()[0]!.id! } satisfies Charge,
      /** The lease of the last run ended, as after five minutes. */
      leaseEnds: () => installer!.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes',
        attempt_prepared_at=least(attempt_prepared_at,now()-interval '10 minutes'), lease_expires_at=now()-interval '5 minutes' WHERE id=$1`, [row.operation]),
      event: async (id: string) => (await installer!.query(`SELECT payment_attempt_id AS attempt, processing_status AS status, provider_payment_id AS remote
        FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1`, [id])).rows,
      read: async () => {
        const { rows: [now] } = await installer!.query(`SELECT o.status AS "order", i.status AS intent, op.state AS renewal, op.external_attempt_ref AS reference,
            op.claim_generation::int AS runs, a.status AS attempt, a.provider_attempt_id AS remote, s.next_cycle_at>now() AS moved,
            (SELECT count(*)::int FROM public.commerce_orders r JOIN public.subscription_renewal_operations q ON q.id=r.renewal_operation_id WHERE q.subscription_id=s.id) AS orders
          FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
          JOIN public.commerce_orders o ON o.id=i.order_id JOIN public.payment_provider_attempts a ON a.settlement_intent_id=i.id
          JOIN public.subscriptions s ON s.id=op.subscription_id WHERE op.id=$1`, [row.operation]);
        const items = (await readExceptions(runtime!, { scope: { kind: 'subscription', id: subscription } }, config.id, randomUUID()))!.items as Array<{ kind: string }>;
        return { ...now, cases: items.map(item => item.kind).sort(), charges: charges().length };
      },
    };
  };
  const lost = { order: 'pending_payment', intent: 'created', renewal: 'attempt_prepared', reference: null, attempt: 'created', remote: null,
    moved: false, orders: 1, cases: ['net_review', 'renewal_unconfirmed'], charges: 1 };
  // The review of a renewal with tax on top is open for every prepared payment. It says nothing about a lost reference.
  const review = ['net_review'];
  const closed = (remote: string) => ({ order: 'paid', intent: 'settled', renewal: 'succeeded', reference: remote, attempt: 'succeeded', remote,
    moved: true, orders: 1, cases: [], charges: 1 });
  const unlinked = (remote: string) => [{ attempt: null, status: 'received', remote }];
  type Lost = Awaited<ReturnType<typeof renewalOf>>;
  const send = async (renewal: Lost, id: string, change: Record<string, unknown> = {}) => {
    const webhook = signGatewayWebhook({ id, type: 'payment.succeeded', createdAt: new Date().toISOString(), providerPaymentRef: renewal.charge.remote,
      intentRef: renewal.intent, amountMinor: renewal.amount, currency: 'USD', ...change });
    return (await fetch(`${baseURL}/api/webhooks/${providerKind}`, { method: 'POST', headers: { Host: new URL(baseURL).host,
      ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature }, body: webhook.rawBody })).status;
  };

  it.each([false, true])('closes a renewal by the late event when its run died after the charge (status check finds payments: %s)', async found => {
    tax('');
    paidReadback(found);
    try {
      const suffix = found ? '_found' : '';
      // a. The event arrives while the lease of the dead run is live.
      const live = await lostRenewal();
      expect(await live.read()).toEqual({ ...lost, runs: 1, cases: review });
      expect(await send(live, 'evt_live' + suffix)).toBe(200);
      expect(await live.read()).toEqual({ ...closed(live.charge.remote), runs: 1 });
      expect(await live.event('evt_live' + suffix)).toMatchObject([{ attempt: live.attempt, remote: live.charge.remote }]);

      // b. The event arrives after the lease ended and before the next run.
      const ended = await lostRenewal();
      await ended.leaseEnds();
      expect(await ended.read()).toEqual({ ...lost, runs: 1 });
      expect(await send(ended, 'evt_ended' + suffix)).toBe(200);
      expect(await ended.read()).toEqual({ ...closed(ended.charge.remote), runs: 1 });

      // c. Another run took a new lease and could not confirm the payment. Then the event arrives.
      const retaken = await lostRenewal();
      await retaken.leaseEnds();
      worker();
      expect(await retaken.read()).toEqual({ ...lost, runs: 2 });
      const at = new Date().toISOString();
      // d. The same event twice, then a second event for the same payment.
      for (let repeat = 0; repeat < 2; repeat += 1) {
        expect(await send(retaken, 'evt_twice' + suffix, { createdAt: at })).toBe(200);
        expect(await retaken.read()).toEqual({ ...closed(retaken.charge.remote), runs: 2 });
      }
      expect(await send(retaken, 'evt_second' + suffix)).toBe(200);
      expect(await retaken.read()).toEqual({ ...closed(retaken.charge.remote), runs: 2 });

      // The provider refused the payment. The event alone ends nothing, and the renewal is an open case until the next run asks.
      const refused = await lostRenewal();
      const failure = { type: 'payment.failed', createdAt: at };
      await refused.leaseEnds();
      for (let repeat = 0; repeat < 2; repeat += 1) expect(await send(refused, 'evt_refused' + suffix, failure)).toBe(200);
      expect(await refused.read()).toEqual({ ...lost, runs: 1 });
      expect(await refused.event('evt_refused' + suffix)).toEqual(unlinked(refused.charge.remote));

      // No later run changes a result or charges again. The event alone was enough, without a status check.
      worker();
      for (const renewal of [live, ended, retaken]) expect(await renewal.read()).toMatchObject(closed(renewal.charge.remote));
      // The provider's answer of today decides, not the older event: the payment is still under way, or it was paid after all.
      expect(await refused.read()).toEqual(found ? { ...closed(refused.charge.remote), runs: 1 } : { ...lost, runs: 2 });
      for (const renewal of [live, ended, retaken]) expect(readbacks(renewal.intent)).toBe(0);
      expect(readbacks(refused.intent)).toBe(1);
    } finally { paidReadback(false); }
  }, 240_000);

  /** The mail that the subscription care writes until nothing waits. One pass takes a few messages, also those of earlier tests. */
  const careMail = async () => {
    const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const { runScheduledCare } = await load('host/scheduled-renewal.ts'), { createPrivateCapture } = await load('host/private-capture.ts');
    const url = new URL(runtimeUrl), inbox = mkdtempSync(join(tmpdir(), 'openlup-care-mail-'));
    url.password = 'synthetic-conformance';
    try {
      const pass = () => runScheduledCare(url.toString(), config, { publicOrigin: baseURL, capture: createPrivateCapture(inbox) });
      for (let left = 1, passes = 0; left > 0; passes++) {
        left = (await pass()).messages.sent;
        expect(passes).toBeLessThan(50);
      }
      return readdirSync(inbox, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.json')).map(file => readFileSync(join(inbox, file), 'utf8'));
    } finally { rmSync(inbox, { recursive: true, force: true }); }
  };
  it('records a refusal that it learns for a renewal with tax on top as before: no case, no other charge and one message', async () => {
    tax('');
    const refused = await lostRenewal(), later = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await refused.leaseEnds();
    expect(await send(refused, 'evt_refused_by_question', { type: 'payment.failed' })).toBe(200);
    paidReadback('refused:' + refused.intent);
    try {
      worker();
      const ended = await refused.read();
      expect(ended).toMatchObject({ order: 'pending_payment', renewal: 'refused', attempt: 'failed', remote: refused.charge.remote, moved: false, cases: review, charges: 1 });
      expect((await careMail()).filter(mail => mail.includes('renewal_declined'))).toHaveLength(1);
      expect((await installer!.query(`SELECT retry.state, retry.case_id, public.subscription_retry_decision(retry.id,$2::timestamptz)->>'route' AS route
        FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=$1`, [refused.operation, later])).rows).toEqual([{ state: 'waiting', case_id: null, route: 'manual' }]);
      await direct({ now: () => later });
      expect(await refused.read()).toMatchObject({ ...ended, runs: expect.any(Number) });
      expect((await careMail()).filter(mail => /renewal_declined|payment_failed/.test(mail))).toEqual([]);
    } finally { paidReadback(false); }
  }, 240_000);

  it('keeps a renewal with tax on top open while nobody can find its payment, says nothing to the customer, and books it by the late event', async () => {
    tax('');
    const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const renewal = await lostRenewal();
    // Past the 72 hours after which a renewal without tax on top ends with a message and a payment link.
    await installer!.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '74 hours', attempt_prepared_at=now()-interval '73 hours',
      lease_expires_at=now()-interval '72 hours' WHERE id=$1`, [renewal.operation]);
    const open = async () => {
      const { runs: _runs, ...now } = await renewal.read();
      expect(now).toEqual(lost);
      expect((await installer!.query(`SELECT (SELECT count(*)::int FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AS refusals,
          (SELECT provider_status FROM public.payment_provider_reconciliation_runs WHERE payment_intent_id=$2 AND payload->>'source'='renewal_payment_settle'
            ORDER BY checked_at DESC LIMIT 1) AS answer`, [renewal.operation, renewal.intent])).rows).toEqual([{ refusals: 0, answer: 'unconfirmed' }]);
    };
    worker();
    await open();
    expect((await careMail()).filter(mail => /renewal_declined|payment_failed/.test(mail) || mail.includes(renewal.operation))).toEqual([]);
    // The store never charges this renewal again, so it does not hold back the release of a restored store.
    const { holdStoreJobs, putBackStoreJobs, readHeldJobs } = await load('installation/held-jobs.ts'), db = await installer!.connect();
    try {
      const state = await holdStoreJobs(db, config, { reason: 'restored', backupAt: new Date(Date.now() - 3_600_000).toISOString() });
      try {
        expect(await direct()).toMatchObject({ kind: 'refused' });
        await open();
        const { paymentsWithoutResult } = await readHeldJobs(db, config);
        const subscription = (await db.query('SELECT subscription_id AS id FROM public.subscription_renewal_operations WHERE id=$1', [renewal.operation])).rows[0].id;
        expect(paymentsWithoutResult).toContainEqual(expect.objectContaining({ subscription, answer: 'unconfirmed', stopsRelease: false }));
      } finally { await putBackStoreJobs(db, state); }
    } finally { db.release(); }
    expect(await send(renewal, 'evt_after_three_days')).toBe(200);
    expect(await renewal.read()).toMatchObject(closed(renewal.charge.remote));
  }, 240_000);

  it('gives one result when the event arrives while a healthy run is between the charge and the save', async () => {
    tax('');
    const during = async (work: (renewal: Lost) => Promise<void>) => {
      const subscription = await dueRenewal(), before = readAdapterLog().filter(entry => entry.flow === 'off_session').length;
      writeFileSync(waitFile(), '');
      const run = spawn(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
        { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      let output = '';
      run.stdout!.on('data', chunk => { output += String(chunk); }); run.stderr!.on('data', chunk => { output += String(chunk); });
      const done = new Promise<number | null>(resolve => run.once('exit', resolve));
      try {
        for (let i = 0; readAdapterLog().filter(entry => entry.flow === 'off_session').length === before && i < 300; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
        const renewal = await renewalOf(subscription);
        await work(renewal);
        rmSync(waitFile(), { force: true });
        expect(await done, output).toBe(0);
        return { renewal, output };
      } finally { rmSync(waitFile(), { force: true }); }
    };
    // The event wins. The run cannot save over it and reports an open result.
    const paid = await during(async renewal => {
      expect(await send(renewal, 'evt_healthy')).toBe(200);
      expect(await renewal.read()).toEqual({ ...closed(renewal.charge.remote), runs: 1 });
    });
    expect(await paid.renewal.read()).toEqual({ ...closed(paid.renewal.charge.remote), runs: 1 });
    expect(paid.output).toContain('awaiting_provider');
    // Both at the same moment. The run can still post the tax of the order: 503, and the provider sends the same event again.
    let answer: Promise<number> | undefined;
    const same = { createdAt: new Date().toISOString() };
    const race = await during(async renewal => { answer = send(renewal, 'evt_healthy_race', same); });
    if (await answer !== 200) expect(await send(race.renewal, 'evt_healthy_race', same)).toBe(200);
    expect(await race.renewal.read()).toEqual({ ...closed(race.renewal.charge.remote), runs: 1 });
  }, 240_000);

  it('finishes a half-saved reference by the event', async () => {
    tax('');
    // An event that names the store's attempt closes the case too.
    const named = await lostRenewal();
    expect(await send(named, 'evt_named', { attemptRef: named.attempt })).toBe(200);
    expect(await named.read()).toEqual({ ...closed(named.charge.remote), runs: 1 });

    // A search at the provider saves the reference on the operation only. The event completes it.
    const { runScheduledRenewal } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    const searched = await lostRenewal();
    await searched.leaseEnds();
    await runScheduledRenewal(url.toString(), config, { searchPaymentIntentsByMetadata: async ({ value }: { value: string }) =>
      ({ ids: value === searched.intent ? [searched.charge.remote] : [] }) });
    expect(await searched.read()).toEqual({ ...lost, runs: 2, reference: searched.charge.remote });
    expect(await send(searched, 'evt_searched')).toBe(200);
    expect(await searched.read()).toEqual({ ...closed(searched.charge.remote), runs: 2 });

    // A run that died between its two saves left the reference on the attempt only.
    const half = await lostRenewal(), at = new Date().toISOString();
    await runtime!.query('SELECT public.payment_provider_attempt_finalize($1,$2,$3,$4,$5,$6,$6,$7,NULL,$8,$8)',
      [`half:${half.attempt}:finalize`, half.intent, half.attempt, half.request.providerIdempotencyKey,
        half.request.providerRequestFingerprint, half.charge.remote, 'processing', '{}']);
    // A refusal gets 503, as before: the operation has no reference yet. A success is final and completes both.
    expect(await send(half, 'evt_half_refused', { type: 'payment.failed' })).toBe(503);
    expect(await send(half, 'evt_half', { createdAt: at })).toBe(200);
    expect(await half.read()).toEqual({ ...closed(half.charge.remote), runs: 1 });

  }, 240_000);

  it('saves nothing from an event with another amount, currency, attempt, provider or payment', async () => {
    tax('');
    const used = (await installer!.query("SELECT provider_attempt_id AS remote FROM public.payment_provider_attempts WHERE provider=$1 AND status='succeeded' LIMIT 1", [providerKind])).rows[0].remote as string;
    const other = await lostRenewal();
    await other.leaseEnds();
    const untouched = { ...lost, runs: 1 };
    const answers: Record<string, number> = {};
    answers.amount = await send(other, 'evt_amount', { amountMinor: other.amount + 1 });
    answers.currency = await send(other, 'evt_currency', { currency: 'XTS' });
    answers.attempt = await send(other, 'evt_attempt', { attemptRef: randomUUID() });
    answers.used = await send(other, 'evt_used', { providerPaymentRef: used });
    expect(await other.read()).toEqual(untouched);
    await installer!.query("UPDATE public.payment_provider_attempts SET provider='other_gateway' WHERE id=$1", [other.attempt]);
    answers.provider = await send(other, 'evt_provider');
    await installer!.query('UPDATE public.payment_provider_attempts SET provider=$2 WHERE id=$1', [other.attempt, providerKind]);
    expect(await other.read()).toEqual(untouched);
    // The same answers as before the store used a late event.
    expect(answers).toEqual({ amount: 200, currency: 200, attempt: 503, used: 200, provider: 200 });
  }, 240_000);

  it('assigns the case, also when an earlier release accepted its event without effect', async () => {
    tax('');
    const other = await lostRenewal(), lead = randomUUID(), at = new Date().toISOString();
    await other.leaseEnds();
    // The case has an owner, and its age is the age of the attempt.
    const { reconcileSupportAssignments } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-assignments.ts')).href);
    const { exceptionSources } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    const supervisor = randomUUID();
    for (const id of [lead, supervisor]) {
      await installer!.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
      await installer!.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
        VALUES ($1,'admin','active','legacy',now())`, [id]);
    }
    await installer!.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id, lead, supervisor]);
    try {
      await reconcileSupportAssignments(runtime!, config.id);
      const { rows } = await runtime!.query(`${exceptionSources} SELECT public.support_assignment_head($1,p.reference,p.witness) AS assignment
        FROM projected p WHERE p.reference=$2`, [config.id, 'renewal_unconfirmed:' + other.operation]);
      expect(rows).toMatchObject([{ assignment: { status: 'assigned', ownerId: lead, ageUnknown: false } }]);
    } finally {
      await installer!.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
    }
    // An event that an earlier release accepted and could not match stays without effect. It still names the payment to ask about.
    await installer!.query("UPDATE public.payment_provider_attempts SET provider='other_gateway' WHERE id=$1", [other.attempt]);
    expect(await send(other, 'evt_before', { createdAt: at })).toBe(200);
    await installer!.query('UPDATE public.payment_provider_attempts SET provider=$2 WHERE id=$1', [other.attempt, providerKind]);
    expect(await other.event('evt_before')).toEqual(unlinked(other.charge.remote));
    expect(await send(other, 'evt_before', { createdAt: at })).toBe(200);
    expect(await other.read()).toEqual({ ...lost, runs: 1 });
    expect(await other.event('evt_before')).toEqual(unlinked(other.charge.remote));
    paidReadback('paid:' + other.intent);
    try { worker(); } finally { paidReadback(false); }
    expect(await other.read()).toEqual({ ...closed(other.charge.remote), runs: 1 });
  }, 240_000);

  it('a later run closes a renewal whose payment was still processing when the operator recorded it', async () => {
    tax('');
    const { countUnconfirmedRenewals } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    const run = (command: string, ...more: string[]) => {
      const done = spawnSync(process.execPath, ['lifecycle.mjs', command, '--configuration', 'us-owned', '--database-url', runtimeUrl, ...more],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(done.stdout, done.stderr).not.toBe('');
      return JSON.parse(done.stdout.trim().split('\n').at(-1)!) as object;
    };
    try {
      const waiting = await lostRenewal();
      await waiting.leaseEnds();
      const count = await countUnconfirmedRenewals(runtime!);
      const args = ['--operation', waiting.operation, '--reference', waiting.charge.remote, '--operator', 'Example Operator', '--reason', 'Case 42'];
      paidReadback('paid:');
      expect(run('renewal-result', ...args)).toMatchObject({ kind: 'refused', code: 'provider_payment_unproven' });
      paidReadback('pending:' + waiting.intent);
      expect(run('renewal-result', ...args)).toMatchObject({ result: 'pending', code: 'provider_processing' });
      expect((await waiting.read()).cases).toEqual(['net_review', 'renewal_unconfirmed']);
      // Neither an event nor a second command: the ordinary run reads the payment again.
      paidReadback('paid:' + waiting.intent);
      const from = new Date();
      expect(run('renewal')).toMatchObject({ renewals: [], retries: [] });
      const read = await waiting.read();
      expect(read).toEqual({ ...closed(waiting.charge.remote), runs: read.runs });
      expect(await countUnconfirmedRenewals(runtime!)).toBe(count - 1);
      const times = (await installer!.query('SELECT occurred_at,outcome,state FROM public.payment_truth_events WHERE settlement_intent_id=$1', [waiting.intent])).rows;
      expect(times).toHaveLength(1); expect(times[0].occurred_at.getTime()).toBeGreaterThanOrEqual(from.getTime()); expect(times[0].occurred_at.getTime()).toBeLessThanOrEqual(Date.now());
      await run('renewal'); expect(await waiting.read()).toEqual(read);
    } finally { paidReadback(false); }
  }, 240_000);

  it('records a payment that the operator found at the provider, and changes nothing for one that the store cannot settle', async () => {
    tax('');
    const command = (renewal: Lost, reference = renewal.charge.remote) => {
      const run = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal-result', '--configuration', 'us-owned', '--database-url', runtimeUrl,
        '--operation', 'renewal_unconfirmed:' + renewal.operation, '--reference', reference, '--operator', 'Example Operator', '--reason', 'Case 42'],
      { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(run.stdout, run.stderr).not.toBe('');
      return { status: run.status, ...JSON.parse(run.stdout.trim().split('\n').at(-1)!) as object };
    };
    const refusal = (code: string) => ({ status: 1, kind: 'refused', code, fix: expect.any(String) });
    try {
      const paid = await lostRenewal();
      await paid.leaseEnds();
      paidReadback(true);
      expect(command(paid)).toEqual(refusal('provider_payment_unproven'));
      paidReadback('paid:' + randomUUID());
      expect(command(paid)).toEqual(refusal('provider_payment_mismatch'));
      expect(await paid.read()).toEqual({ ...lost, runs: 1 });
      paidReadback('paid:' + paid.intent);
      const asked = readbacks(paid.intent);
      expect(command(paid)).toEqual({ status: 0, kind: 'recorded', result: 'succeeded', replayed: false });
      expect(await paid.read()).toEqual({ ...closed(paid.charge.remote), runs: 1 });
      expect(command(paid)).toEqual({ status: 0, kind: 'recorded', result: 'succeeded', replayed: true });
      expect(readbacks(paid.intent)).toBe(asked + 1);

      const refused = await lostRenewal();
      await refused.leaseEnds();
      paidReadback('pending:' + refused.intent);
      expect(command(refused)).toEqual({ status: 0, kind: 'recorded', result: 'pending', replayed: false, code: 'provider_processing', fix: expect.any(String) });
      expect(await send(refused, 'evt_after_pending', { type: 'payment.failed' })).toBe(200);
      expect(await refused.read()).toMatchObject({ intent: 'failed', renewal: 'refused', cases: ['net_review'] });
      paidReadback('paid:' + refused.intent);
      const before = await refused.read();
      expect(command(refused, 'cg_second_payment')).toEqual(refusal('payment_not_recordable'));
      expect(await refused.read()).toEqual(before);

      // The payment of the refused attempt itself: a new event settles it.
      const late = await lostRenewal();
      await late.leaseEnds();
      paidReadback('pending:' + late.intent);
      expect(command(late)).toMatchObject({ result: 'pending' });
      expect(await send(late, 'evt_late_refusal', { type: 'payment.failed' })).toBe(200);
      paidReadback('untimed:' + late.intent);
      expect(command(late)).toEqual(refusal('payment_not_recordable'));
      expect((await late.read()).cases).toEqual(['net_review']);
      expect(await send(late, 'evt_late_success')).toBe(200);
      expect(await late.read()).toMatchObject({ order: 'paid', intent: 'settled', cases: [], charges: 1 });

      // The command also works while renewals are off, and it sends no mail and starts no run.
      const { recordRenewalPayment } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
      const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
      const off = await lostRenewal();
      await off.leaseEnds();
      paidReadback('paid:' + off.intent);
      expect(await recordRenewalPayment(url.toString(), { ...config, renewal: { ...config.renewal, enabled: false } },
        { operationId: off.operation, providerPaymentRef: off.charge.remote, operator: 'Example Operator', reason: 'Case 42' }))
        .toEqual({ kind: 'recorded', result: 'succeeded', replayed: false });
      expect(await off.read()).toEqual({ ...closed(off.charge.remote), runs: 1 });
    } finally { paidReadback(false); }
  }, 240_000);

  it('sends order mail and starts a renewal while the tax provider never answers for one sale, and still posts the next sale', async () => {
    // Renewals that an earlier case settled without a tax job are posted first, so only the two sales below are open.
    tax('');
    expect(worker().taxPosting).toMatchObject({ unposted: [] });
    tax('refuse');
    const silent = await start(), behind = await start();
    for (const { orderId, charge } of [silent, behind]) expect(await deliver(charge, 'evt_waits_' + orderId)).toBe(200);
    tax(`silent:${silent.orderId}`);
    const from = commits(), asked = () => sent(from).map(request => request!.transactionRef), sale = (order: { orderId: string }) => `sale:${order.orderId}`;
    // The jobs of the store's own worker, each in its own loop. Only the pause between two passes is shorter.
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      const { runWorker, storeWorkerJobs } = await import('./host/worker.ts');
      const { selectConfiguration } = await import('./owned/store.config.ts');
      const { env } = await import('node:process');
      const config = structuredClone(selectConfiguration('us-owned'));
      config.renewal.cadenceSeconds = 1;
      await runWorker({ connectionString: env.WORKER_DATABASE, configuration: config.id, jobs: storeWorkerJobs(env.WORKER_DATABASE, config, env.WORKER_ORIGIN),
        signal: new AbortController().signal, ready() {}, print: line => console.log(line), lost: () => process.exit(1) });`],
    { cwd: app, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance', WORKER_DATABASE: runtimeUrl, WORKER_ORIGIN: baseURL }, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { said += String(text); });
    try {
      await vi.waitFor(() => expect(asked(), said).toEqual([sale(silent)]), { timeout: 30_000, interval: 100 });
      // Paid and due only now, so a pass that began earlier cannot have done this work.
      const next = await start();
      expect(await deliver(next.charge, 'evt_next_' + next.orderId)).toBe(200);
      const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [next.orderId])).rows[0].id;
      const at = new Date(Date.now() - 120_000).toISOString();
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, at]);
      await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, at]);
      await vi.waitFor(async () => {
        expect(await paidMail(next.orderId), said).toEqual([{ status: 'processed', attempts: 1 }]);
        const renewals = await installer!.query('SELECT o.status FROM public.commerce_orders o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1', [subscription]);
        expect(renewals.rows, said).toEqual([{ status: 'pending_payment' }]);
      }, { timeout: 20_000, interval: 200 });
      // The tax job still waits for its first answer: it has not reached the second sale. The webhook posted the new one.
      expect(asked()).toEqual([sale(silent), sale(next)]);
      await vi.waitFor(async () => expect(await state(behind.orderId), said).toMatchObject({ tax: 'committed' }), { timeout: 40_000, interval: 500 });
      expect(await state(silent.orderId)).toMatchObject({ ...started, tax: 'pending' });
    } finally {
      child.kill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    }
    // The command still posts tax itself, with the same request.
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    const requests = sent(from).filter(request => request!.transactionRef === sale(silent));
    expect(requests.length).toBeGreaterThan(1);
    for (const request of requests) expect(request).toEqual(requests[0]);
    expect(asked().filter(ref => ref === sale(behind))).toHaveLength(1);
  }, 180_000);

  it('posts a sale once when two tax jobs and the renewal command meet, and posts none while the jobs are held', async () => {
    const { runScheduledTaxPosting } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    const job = () => runScheduledTaxPosting(url.toString(), config);
    tax('refuse');
    const shared = await start();
    expect(await deliver(shared.charge, 'evt_two_jobs')).toBe(200);
    tax('slow');
    const before = commits();
    await installer!.query("INSERT INTO public.commerce_settings (key,value_text) VALUES ('starter_jobs_hold',$1)", [JSON.stringify({
      backupAt: new Date(Date.now() - 60_000).toISOString(), heldAt: new Date().toISOString(), reason: 'restored', paused: {} })]);
    try { expect(await job()).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' }); }
    finally { await installer!.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'"); }
    expect(commits()).toBe(before);
    const runs = await Promise.all([job(), job(), direct({ renewal: false }).then(run => run.taxPosting)]);
    expect(sent(before).map(request => request!.transactionRef)).toEqual([`sale:${shared.orderId}`]);
    expect(runs.reduce((sum, run) => sum + run.posted, 0)).toBe(1);
    expect(commits()).toBe(before + 1);
    expect(await state(shared.orderId)).toMatchObject({ ...started, tax: 'committed' });
    expect(await job()).toMatchObject(nothing);
    expect(commits()).toBe(before + 1);
  }, 120_000);
});
