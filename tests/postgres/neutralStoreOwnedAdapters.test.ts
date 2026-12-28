import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { TaxCommitRequestV1, TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import type * as ProviderTransport from '../../examples/neutral-store/host/provider-transport.ts';
import type { OfferQuote } from '../../examples/neutral-store/shared/offer.ts';
import { buildRoscaDisclosure } from '../../examples/neutral-store/shared/rosca-disclosure.ts';
import { captureStoreJourney } from '../helpers/storeJourney.js';
import {
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  runPostgresContainer,
} from '../helpers/postgresContainer.js';
import {
  buildUsConfiguration,
  configurations,
  createOwnedAdaptersFixture,
  customerEmail,
  earlierConfiguration,
  fixedPromotion,
  freePort,
  ownAccountRef,
  ownConnection,
  providerKind,
  setSkuOneTimePrice,
} from '../helpers/neutralStoreOwnedAdaptersHarness.js';

const fixture = createOwnedAdaptersFixture('starter-owned-adapters');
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
  installCatalogue,
  startOwnedApp,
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

it('wires owned tax and payment adapters automatically in host startup and lifecycle renewal on PostgreSQL', async () => {
  const usConfig = buildUsConfiguration();
  const firstSku = usConfig.offer.products[0]!.sku;
  const basePayload = {
    locale: 'en',
    email: customerEmail,
    configuration: usConfig.id,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US',
    subdivisionCode: 'NY',
    termsAccepted: true,
    termsRevision: usConfig.legal.revision,
    firstName: 'Example',
    lastName: 'Buyer',
    phone: '2125550101',
    line1: '100 Broadway',
    city: 'New York',
    postalCode: '10005',
    cart: {
      schemaVersion: 1,
      configuration: usConfig.id,
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      lines: [{ sku: firstSku, quantity: 2 }],
    },
  };

  const quoted = await callAction('offer.validate', basePayload);
  expect(quoted.body).toMatchObject({ ok: true });
  const quoteValue = quoted.body.value!;
  expect(Number(quoteValue.taxMinor)).toBeGreaterThan(0);

  const disclosure = buildRoscaDisclosure({
    locale: 'en',
    legalRevision: usConfig.legal.revision,
    money: minor => `$${(minor / 100).toFixed(2)}`,
    cancelPath: '/account#subscriptions',
    quote: {
      ...(quoteValue as unknown as OfferQuote),
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      taxIncluded: false,
    },
  });

  const tamperedDisclosure = await callAction('checkout.create', {
    ...basePayload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: 'Automatic renewal terms: $0.01 every 365 days.',
  });
  expect(tamperedDisclosure.body).toMatchObject({ ok: false, code: 'subscription_disclosure_mismatch' });

  // A first request with an acceptance that this purchase does not take opens no order and no payment.
  const opened = async () => ({
    orders: (await installer!.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0].n,
    payments: readAdapterLog().filter(entry => entry.seam === 'payment' && entry.op === 'execute').length,
  });
  const before = await opened();
  expect((await callAction('checkout.create', { ...basePayload, quoteAcceptance: 'not needed', expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure })).body)
    .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
  expect(await opened()).toEqual(before);

  const checkoutKey = randomUUID();
  const created = await callAction('checkout.create', {
    ...basePayload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: disclosure.renderedDisclosure,
  }, '', checkoutKey);
  expect(created.body).toMatchObject({ ok: true });
  const orderId = String(created.body.value!.orderRef);
  expect(created.body.value!.paymentHandoff).toMatchObject({ kind: 'client-confirmed' });
  // A plain tax-exclusive purchase takes no acceptance, so a repeat that adds one is another request.
  expect(quoteValue.quoteAcceptance).toBeNull();
  expect((await callAction('checkout.create', { ...basePayload, quoteAcceptance: 'not needed', expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure }, '', checkoutKey)).body)
    .toMatchObject({ ok: false, code: 'starter_checkout_changed' });
  // Resume from the original tab key alone after losing the create response and cart.
  const executions = () => readAdapterLog().filter(entry => entry.op === 'execute').length;
  const beforeResume = executions();
  const resumed = await callAction('checkout.continuation', { locale: 'en', action: 'resume' }, '', checkoutKey);
  expect(resumed.body.ok).toBe(true);
  expect(resumed.body.value!.orderRef).toBe(orderId);
  expect(resumed.body.value!.total).toEqual(created.body.value!.total);
  expect(created.body.value).not.toHaveProperty('originalReviewAccepted');
  expect(resumed.body.value!.originalReviewAccepted).toBe(true);
  expect(resumed.body.value!.paymentHandoff).toStrictEqual(created.body.value!.paymentHandoff);
  expect(resumed.body.value!.paymentHandoff).not.toHaveProperty('originalReviewAccepted');
  expect(executions()).toBe(beforeResume);

  const initialLogs = readAdapterLog();
  expect(initialLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(initialLogs.some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial')).toBe(true);

  const attemptRow = (await installer!.query(
    `SELECT i.id AS payment_intent_id, i.amount_minor::int AS amount_minor, o.client_id, pa.provider_attempt_id
     FROM public.commerce_settlement_intents i
     JOIN public.commerce_orders o ON o.id = i.order_id
     JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
     WHERE i.order_id = $1::uuid`,
    [orderId],
  )).rows[0] as { payment_intent_id: string; amount_minor: number; client_id: string; provider_attempt_id: string } | undefined;
  expect(attemptRow).toBeTruthy();

  const confirmedCapture = {
    type: 'payment.succeeded',
    createdAt: new Date().toISOString(),
    providerPaymentRef: attemptRow!.provider_attempt_id,
    intentRef: attemptRow!.payment_intent_id,
    amountMinor: attemptRow!.amount_minor,
    currency: 'USD',
    customerRef: 'cus_owned',
  };
  const send = (payload: Record<string, unknown>) => {
    const webhook = signGatewayWebhook(payload);
    return fetch(`${baseURL}/api/webhooks/${providerKind}`, {
      method: 'POST',
      headers: { Host: new URL(baseURL).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature },
      body: webhook.rawBody,
    });
  };
  const missingMethod = { ...confirmedCapture, id: `evt_gap_${randomUUID().slice(0, 8)}` };
  const complete = { ...confirmedCapture, paymentMethodRef: 'pm_owned_saved', setupFutureUsage: 'off_session',
    id: `evt_init_${randomUUID().slice(0, 8)}` };
  const read = async () => (await callAction('checkout.read', { orderRef: orderId, token: created.body.value!.token })).body;
  expect((await send(missingMethod)).status).toBe(200);
  expect((await installer!.query('SELECT order_id FROM public.subscription_paid_activation_gaps WHERE order_id=$1', [orderId])).rows)
    .toEqual([{ order_id: orderId }]);
  expect(await read()).toMatchObject({ ok: true, value: { status: 'paid', activationPending: true } });
  const secondEvent = { ...complete, id: 'evt_second_complete', createdAt: new Date().toISOString() };
  for (const delivery of [complete, complete, secondEvent, missingMethod]) expect((await send(delivery)).status).toBe(200);
  expect(await read()).toMatchObject({ ok: true, value: { status: 'paid' } });
  expect((await read()).value?.activationPending).toBeUndefined();
  expect((await installer!.query(`SELECT a.rendered_disclosure FROM public.subscription_terms_acceptances a
    JOIN public.subscription_activations s USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderId])).rows)
    .toEqual([{ rendered_disclosure: disclosure.renderedDisclosure }]);
  expect(readAdapterLog().filter(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial')).toHaveLength(1);

  const postWebhookLogs = readAdapterLog();
  expect(postWebhookLogs.some(entry => entry.seam === 'tax' && entry.op === 'commit')).toBe(true);

  const activated = (await installer!.query(
    `SELECT s.id AS subscription_id, s.status, t.settlement_channel_key
     FROM public.subscription_activations sa
     JOIN public.subscriptions s ON s.id = sa.subscription_id
     JOIN public.subscription_renewal_terms t ON t.subscription_id = s.id
     WHERE sa.order_id = $1::uuid`,
    [orderId],
  )).rows[0] as { subscription_id: string; status: string; settlement_channel_key: string } | undefined;
  expect(activated).toMatchObject({ status: 'active', settlement_channel_key: providerKind });

  const dueCycleAt = new Date(Date.now() - 2 * 60_000).toISOString();
  await installer!.query(
    `UPDATE public.subscription_cycles
        SET scheduled_at = $2::timestamptz - interval '28 days', updated_at = now()
      WHERE subscription_id = $1::uuid`,
    [activated!.subscription_id, dueCycleAt],
  );
  await installer!.query(
    `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid`,
    [activated!.subscription_id, dueCycleAt],
  );

  // Run the renewal and the next host against the proposed threshold. The original host stays on $100.
  runCommand(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { previewShippingChange } from './host/shipping-change.ts';
    import { selectConfiguration } from './owned/store.config.ts';
    const file = 'owned/store.config.ts';
    const { candidate } = previewShippingChange({ config: selectConfiguration('us-owned'),
      source: readFileSync(file, 'utf8'), owner: 'default', base: 'fixture', target: 6000 });
    writeFileSync(file, candidate);
  `]);
  expect(quoteValue.shippingMinor).toBe(500);
  const logCountBeforeRenewal = readAdapterLog().length;
  const renewalStdout = runCommand(
    process.execPath,
    ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl, '--diagnostics'],
    app,
    { PGPASSWORD: 'synthetic-conformance' },
  );
  const renewalResult = JSON.parse(renewalStdout.trim().split('\n').at(-1)!) as {
    retries: unknown[];
    renewals: Array<{ status: string }>;
    diagnostics: { state: string; checked: number; errors: number };
  };
  expect(renewalResult.diagnostics).toMatchObject({ state: 'completed', checked: 1, errors: 0 });
  expect(renewalResult.retries).toEqual([]);
  expect(renewalResult.renewals).toHaveLength(1);
  const renewalStatus = renewalResult.renewals[0]?.status;
  if (renewalStatus !== 'succeeded' && renewalStatus !== 'awaiting_provider') {
    throw new Error(`Renewal failed: ${JSON.stringify({ renewalResult, logs: readAdapterLog().slice(logCountBeforeRenewal) })}`);
  }

  const renewalLogs = readAdapterLog().slice(logCountBeforeRenewal);
  const renewalIntentLog = renewalLogs.find(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'off_session');
  expect(renewalIntentLog?.id).toBeTruthy();
  expect(renewalIntentLog?.amount).toBe(quoteValue.totalMinor);
  expect(renewalLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);

  if (renewalStatus === 'awaiting_provider') {
    const renewalAttempt = (await installer!.query(
      `SELECT o.id AS order_id, o.client_id, o.total_amount_minor::int AS amount_minor, i.id AS payment_intent_id,
              COALESCE(op.external_attempt_ref, pa.provider_attempt_id) AS provider_attempt_id
       FROM public.subscription_renewal_operations op
       JOIN public.commerce_orders o ON o.renewal_operation_id = op.id
       JOIN public.commerce_settlement_intents i ON i.order_id = o.id
       LEFT JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
       WHERE op.subscription_id = $1::uuid
       ORDER BY op.created_at DESC LIMIT 1`,
      [activated!.subscription_id],
    )).rows[0] as {
      order_id: string;
      client_id: string;
      amount_minor: number;
      payment_intent_id: string;
      provider_attempt_id: string | null;
    } | undefined;
    expect(renewalAttempt).toBeTruthy();

    const renewalWebhook = signGatewayWebhook({
      id: `evt_ren_${randomUUID().slice(0, 8)}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: renewalAttempt!.provider_attempt_id ?? renewalIntentLog!.id!,
      intentRef: renewalAttempt!.payment_intent_id,
      amountMinor: renewalAttempt!.amount_minor,
      currency: 'USD',
      customerRef: 'cus_owned',
      paymentMethodRef: 'pm_owned_saved',
    });
    const renewalWebhookResponse = await fetch(`${baseURL}/api/webhooks/${providerKind}`, {
      method: 'POST',
      headers: {
        Host: new URL(baseURL).host,
        ...ownConnection, 'Content-Type': 'application/json',
        'x-card-gateway-signature': renewalWebhook.signature,
      },
      body: renewalWebhook.rawBody,
    });
    if (renewalWebhookResponse.status !== 200) {
      throw new Error(`Renewal webhook failed ${renewalWebhookResponse.status}: ${await renewalWebhookResponse.text()}`);
    }
    const opState = (await installer!.query(
      `SELECT state FROM public.subscription_renewal_operations WHERE subscription_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
      [activated!.subscription_id],
    )).rows[0] as { state: string } | undefined;
    expect(opState?.state).toBe('succeeded');
    expect(readAdapterLog().filter(entry => entry.seam === 'tax' && entry.op === 'commit').length).toBeGreaterThanOrEqual(2);
  }

  const ordersCount = (await installer!.query(
    `SELECT count(*)::int AS n FROM public.commerce_orders WHERE id <> $1::uuid`,
    [orderId],
  )).rows[0] as { n: number };
  expect(ordersCount.n).toBe(1);
}, 120_000);

it('wires owned tax and payment adapters from providerBindings in host startup, lifecycle renewal, and direct renewal on PostgreSQL', async () => {
  const usConfig = buildUsConfiguration();
  const firstSku = usConfig.offer.products[0]!.sku;
  const futureSubRow = (await installer!.query(
    `SELECT id FROM public.subscriptions WHERE status = 'active' ORDER BY created_at ASC LIMIT 1`,
  )).rows[0] as { id: string } | undefined;
  expect(futureSubRow).toBeTruthy();

  const slotApp = join(scratch, 'slot-app');
  cpSync(app, slotApp, { recursive: true });
  rmSync(join(slotApp, '.context'), { recursive: true, force: true });
  renameSync(join(slotApp, 'owned/tax-adapter.ts'), join(slotApp, 'owned/slot-tax.ts'));
  renameSync(join(slotApp, 'owned/payment-rail.ts'), join(slotApp, 'owned/slot-payment.ts'));
  writeFileSync(
    join(slotApp, 'owned/payment-rail.ts'),
    `export const ownedPaymentAdapters = [];\nexport const ownedPaymentElement = undefined;\n`,
  );
  writeFileSync(
    join(slotApp, 'owned/host-mount.ts'),
    `import { taxQuoteAdapter } from './slot-tax.ts';
import { ownedPaymentAdapters } from './slot-payment.ts';

export const storeOperations = [];
export const providerWebhookRoutes = [];
export const providerBindings = {
  paymentAdapter: ownedPaymentAdapters[0],
  taxAdapter: taxQuoteAdapter,
  paymentRailMode: 'live' as const,
};
`,
  );
  writeFileSync(adapterLogPath, '');

  const slotPort = await freePort();
  const slotChild = spawn(
    process.execPath,
    ['--experimental-strip-types', 'host/server.ts', '--configuration', 'us-owned', '--port', String(slotPort), '--database-url', runtimeUrl,
      '--quote-acceptance-key-file', join(scratch, 'us-quote-key.json')],
    {
      cwd: slotApp,
      env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  fixture.children.push(slotChild);
  let errorText = '';
  slotChild.stderr!.on('data', chunk => { errorText += String(chunk); });
  await Promise.race([
    once(slotChild.stdout!, 'data'),
    once(slotChild, 'exit').then(() => { throw new Error('starter_slot_host_start_failed ' + errorText.slice(-800)); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('starter_slot_host_start_timeout')), 15_000); timer.unref(); }),
  ]);
  const slotOrigin = `http://127.0.0.1:${slotPort}`;

  const payload = {
    locale: 'en',
    email: customerEmail,
    configuration: usConfig.id,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US',
    subdivisionCode: 'CA',
    termsAccepted: true,
    termsRevision: usConfig.legal.revision,
    firstName: 'Slot',
    lastName: 'Buyer',
    phone: '2125550102',
    line1: '200 Market St',
    city: 'San Francisco',
    postalCode: '94105',
    cart: {
      schemaVersion: 1,
      configuration: usConfig.id,
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      lines: [{ sku: firstSku, quantity: 2 }],
    },
  };

  const quoted = await callAction('offer.validate', payload, '', randomUUID(), slotOrigin);
  expect(quoted.body, JSON.stringify({ status: quoted.response.status, body: quoted.body, stderr: errorText.slice(-1200) })).toMatchObject({ ok: true });
  const quoteValue = quoted.body.value!;
  expect(Number(quoteValue.taxMinor)).toBeGreaterThan(0);

  const disclosure = buildRoscaDisclosure({
    locale: 'en',
    legalRevision: usConfig.legal.revision,
    money: minor => `$${(minor / 100).toFixed(2)}`,
    cancelPath: '/account#subscriptions',
    quote: {
      ...(quoteValue as unknown as OfferQuote),
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      taxIncluded: false,
    },
  });

  const created = await callAction('checkout.create', {
    ...payload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: disclosure.renderedDisclosure,
  }, '', randomUUID(), slotOrigin);
  expect(created.body, JSON.stringify({ status: created.response.status, body: created.body, stderr: errorText.slice(-1200) })).toMatchObject({ ok: true });
  expect(quoteValue.shippingMinor).toBe(0);
  const slotOrderId = String(created.body.value!.orderRef);
  // The tax-exclusive draft keeps its original contact in the same transaction.
  expect((await installer!.query("SELECT metadata#>>'{starterContact,origin}' AS origin FROM public.commerce_orders WHERE id=$1", [slotOrderId])).rows)
    .toEqual([{ origin: slotOrigin }]);
  expect(readAdapterLog().some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(readAdapterLog().some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial' && entry.mode === 'live')).toBe(true);

  const attemptRow = (await installer!.query(
    `SELECT i.id AS payment_intent_id, i.amount_minor::int AS amount_minor, pa.provider_attempt_id
     FROM public.commerce_settlement_intents i
     JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
     WHERE i.order_id = $1::uuid`,
    [slotOrderId],
  )).rows[0] as { payment_intent_id: string; amount_minor: number; provider_attempt_id: string } | undefined;
  expect(attemptRow).toBeTruthy();

  const initWebhook = signGatewayWebhook({
    id: `evt_slot_init_${randomUUID().slice(0, 8)}`,
    type: 'payment.succeeded',
    createdAt: new Date().toISOString(),
    providerPaymentRef: attemptRow!.provider_attempt_id,
    intentRef: attemptRow!.payment_intent_id,
    amountMinor: attemptRow!.amount_minor,
    currency: 'USD',
    customerRef: 'cus_slot_owned',
    paymentMethodRef: 'pm_slot_saved',
    setupFutureUsage: 'off_session',
  });
  const initWebhookResp = await fetch(`${slotOrigin}/api/webhooks/${providerKind}`, {
    method: 'POST',
    headers: { Host: new URL(slotOrigin).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': initWebhook.signature },
    body: initWebhook.rawBody,
  });
  expect(initWebhookResp.status).toBe(200);
  expect(readAdapterLog().some(entry => entry.seam === 'tax' && entry.op === 'commit')).toBe(true);

  const slotSub = (await installer!.query(
    `SELECT s.id AS subscription_id FROM public.subscription_activations sa
     JOIN public.subscriptions s ON s.id = sa.subscription_id WHERE sa.order_id = $1::uuid`,
    [slotOrderId],
  )).rows[0] as { subscription_id: string } | undefined;
  expect(slotSub).toBeTruthy();

  const dueAt = new Date(Date.now() - 2 * 60_000).toISOString();
  await installer!.query(
    `UPDATE public.subscription_cycles SET scheduled_at = $2::timestamptz - interval '28 days', updated_at = now() WHERE subscription_id = $1::uuid`,
    [slotSub!.subscription_id, dueAt],
  );
  await installer!.query(
    `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid`,
    [slotSub!.subscription_id, dueAt],
  );

  // R-17 refreshProviderMethods loads due subscriptions only (ignores non-due future subscriptions).
  const { loadDueProviderMethods } = await import(/* @vite-ignore */ pathToFileURL(join(slotApp, 'host/scheduled-renewal.ts')).href);
  const dueMethods = await loadDueProviderMethods(runtime!, new Date().toISOString());
  expect(dueMethods.has(slotSub!.subscription_id)).toBe(true);
  expect(dueMethods.has(futureSubRow!.id)).toBe(false);

  const beforeRenewalLogs = readAdapterLog().length;
  const renewalOutput = JSON.parse(runCommand(
    process.execPath,
    ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl, '--diagnostics'],
    slotApp,
    { PGPASSWORD: 'synthetic-conformance' },
  )) as { renewals: Array<{ subscriptionId: string; status: string }>; diagnostics?: { state: string } };
  expect(renewalOutput.renewals).toHaveLength(1);
  expect(renewalOutput.renewals[0]).toMatchObject({ subscriptionId: slotSub!.subscription_id, status: 'awaiting_provider' });
  const afterRenewalLogs = readAdapterLog().slice(beforeRenewalLogs);
  expect(afterRenewalLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(afterRenewalLogs.some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'off_session' && entry.mode === 'live')).toBe(true);

  // The CA fixture taxes merchandise and shipping at 7.25%. A $1 saving cannot offset $5 in shipping.
  const oneTime = { ...payload, cart: { ...payload.cart, mode: 'one_time', cadenceDays: null, lines: [{ sku: firstSku, quantity: 1 }] } };
  for (const [price, benefit, discountMinor, shippingMinor, taxMinor] of [
    [6499, 500, 500, 500, 471], [6500, 500, 500, 0, 435], [6501, 500, 500, 0, 435], [6000, 100, 0, 0, 435],
  ] as const) {
    const id = randomUUID();
    const definition = fixedPromotion(id, benefit);
    expect((await installer!.query(`UPDATE public.price_entries p SET unit_price_minor = $2
      FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id = l.id AND l.region_code = 'US' AND l.status = 'active'
      AND p.variant_id = sku.id AND p.mode = 'one_time' AND sku.sku = $1`, [firstSku, price])).rowCount).toBe(1);
    await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)', [id, definition]);
    try {
      expect((await callAction('offer.validate', oneTime)).body).toMatchObject({ ok: true, value: { shippingMinor: 500, discountMinor: benefit } });
      const { body } = await callAction('offer.validate', oneTime, '', randomUUID(), slotOrigin);
      const totalMinor = price - discountMinor + shippingMinor + taxMinor;
      expect(body).toMatchObject({ ok: true, value: { subtotalMinor: price, discountMinor, shippingMinor, taxMinor, totalMinor } });
      const { expectedTotal, quoteAcceptance } = body.value!;
      const order = await callAction('checkout.create', { ...oneTime, expectedTotal, quoteAcceptance }, '', randomUUID(), slotOrigin);
      expect(order.body).toMatchObject({ ok: true, value: { total: { amountMinor: totalMinor, currency: 'USD' } } });
      expect((await installer!.query(`SELECT total_amount_minor::int AS total, tax_minor FROM public.commerce_orders WHERE id=$1`,
        [order.body.value!.orderRef])).rows).toEqual([{ total: totalMinor, tax_minor: taxMinor }]);
    } finally {
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
    }
  }
}, 120_000);

const setPrice = (sku: string, price: number) => setSkuOneTimePrice(installer!, sku, price);

it('reviews mixed US lines with separate CA tax, net renewals and no order or payment', async () => {
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const [main, sample] = config.offer.products.map(product => product.sku);
  const require = createRequire(join(app, 'package.json'));
  const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(file).href);
  const { createNativeQuoteService } = await load(join(app, 'host/quote-composition.ts'));
  const { createUsTaxLifecycleBridge } = await load(join(app, 'host/us-exclusive-tax.ts'));
  const { createStarterPersonalDataRegistry } = await load(join(app, 'host/native-composition.ts'));
  const { createPostgresRoleFreeTransactionLane } = await load(require.resolve('@openlup/platform/data'));
  const lifecycle = createUsTaxLifecycleBridge({ config });
  const bindings = { ...lifecycle, pool: runtime, privacyRegistry: createStarterPersonalDataRegistry(),
    lane: createPostgresRoleFreeTransactionLane({ connectionString: runtimeUrl }, { pool: runtime }) };
  const keyring = { current: randomUUID() };
  const quotes = createNativeQuoteService(runtime, {}, keyring, bindings);
  const context = { config, actor: { customerRef: null } };
  const subscription = { offerVersion: 'classic', cadenceDays: 28 };
  const renew = { sku: main, mode: 'subscription', lineKey: 'renew', quantity: 1 };
  const once = { sku: sample, mode: 'one_time', lineKey: 'extra', quantity: 1 };
  const payload = { configuration: config.id, email: customerEmail, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', line1: '200 Market St', city: 'San Francisco', postalCode: '94105',
    cart: { schemaVersion: 2, configuration: config.id, subscription, lines: [renew, once] } };
  const counters = async () => (await installer!.query(`SELECT (SELECT count(*) FROM public.commerce_orders) AS orders,
    (SELECT count(*) FROM public.fulfillment_inventory_reservations) AS holds`)).rows[0];
  const before = await counters(), payments = readAdapterLog().length;
  await setPrice(main!, 5264); // 5% off, rounded down to the nearest 10 cents.
  for (const [extra, shipping, extraTax, shippingTax, total] of [
    [999, 500, 72, 36, 6970], [1000, 0, 73, 0, 6436], [1001, 0, 73, 0, 6437],
  ] as const) {
    await setPrice(sample!, extra);
    const observed = await quotes.quote(payload, context);
    expect(quotes.public(observed)).toMatchObject({
      lines: [{ ...renew, unitMinor: 5000 }, { ...once, unitMinor: extra }],
      subtotalMinor: 5000 + extra, shippingMinor: shipping, taxMinor: 363 + extraTax + shippingTax, totalMinor: total,
      renewalSchedule: { nextTotalMinor: 5500, nextShippingMinor: 500, regularTotalMinor: 5500, regularShippingMinor: 500 },
    });
    expect(observed.snapshot.quote.context.taxPostingSnapshot).toMatchObject({
      lines: [{ lineKey: 'renew', taxMinor: 363 }, { lineKey: 'extra', taxMinor: extraTax }], shipping: { taxMinor: shippingTax },
    });
  }
  const both = { ...payload, cart: { ...payload.cart, lines: [renew, { ...once, sku: main }] } };
  // The extra alone receives the saving. Compare the whole shipment before calculating tax by line.
  for (const [extra, benefit, discountMinor, shippingMinor, extraTax, shippingTax] of [
    [1000, 100, 0, 0, 73, 0], [1499, 500, 500, 500, 72, 36],
    [1500, 500, 500, 0, 73, 0], [1501, 500, 500, 0, 73, 0],
  ] as const) {
    const id = randomUUID();
    const definition = fixedPromotion(id, benefit, sample);
    await setPrice(sample!, extra);
    await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)', [id, definition]);
    try {
      const observed = await quotes.quote(payload, context);
      const taxMinor = 363 + extraTax + shippingTax;
      expect(quotes.public(observed)).toMatchObject({
        subtotalMinor: 5000 + extra, discountMinor, shippingMinor, taxMinor,
        totalMinor: 5000 + extra - discountMinor + shippingMinor + taxMinor,
        renewalSchedule: { nextTotalMinor: 5500, regularTotalMinor: 5500 },
      });
      expect(observed.snapshot.quote.context.taxPostingSnapshot).toMatchObject({
        lines: [{ lineKey: 'renew', netMinor: 5000, taxMinor: 363 },
          { lineKey: 'extra', netMinor: extra - discountMinor, taxMinor: extraTax }], shipping: { taxMinor: shippingTax },
      });
      expect(observed.expectedOneTimePromotion).toEqual(discountMinor ? definition : undefined);
      expect(observed.snapshot.quote.context.allocations ?? []).toMatchObject(discountMinor
        ? [{ lineKey: 'extra', adjustmentRef: id, basisReductionMinor: discountMinor }] : []);
      if (extra === 1500) {
        // The extra is a different SKU. A same-price replacement must also invalidate this quote.
        const { quote } = observed.snapshot;
        const draft = { ...quote, totals: quote, context: { ...quote.context,
          termsDisclosure: { ...quotes.public(observed).renewalNotice, pricingMode: 'net_fixed', acceptedAt: new Date().toISOString() } } };
        const admission = await installer!.connect();
        const admit = () => admission.query(`SELECT public.commerce_checkout_us_mixed_v1($1,(identity->>'clientId')::uuid)
          FROM public.tax_calculations WHERE calculation_id=$2`, [draft, quote.context.taxCalculationId]);
        try {
          await admission.query('BEGIN');
          expect((await admit()).rowCount).toBe(1);
          const editor = await installer!.connect();
          try {
            await editor.query('BEGIN');
            await expect(editor.query('LOCK TABLE public.price_entries IN ROW EXCLUSIVE MODE NOWAIT'))
              .rejects.toMatchObject({ code: '55P03' });
          } finally {
            await editor.query('ROLLBACK');
            editor.release();
          }
          for (const replaceEntry of [true, false]) {
            await admission.query('SAVEPOINT price_change');
            expect((await admission.query(`UPDATE public.price_entries p
              SET id=CASE WHEN $2 THEN gen_random_uuid() ELSE p.id END, unit_price_minor=CASE WHEN $2 THEN 1500 ELSE 1501 END
              FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id=l.id AND l.region_code='US' AND l.status='active'
              AND p.variant_id=sku.id AND p.mode='one_time' AND sku.sku=$1`, [sample, replaceEntry])).rowCount).toBe(1);
            await expect(admit()).rejects.toMatchObject({ code: '22023', message: 'commerce_order_draft_catalog_price_changed' });
            await admission.query('ROLLBACK TO SAVEPOINT price_change');
          }
        } finally {
          await admission.query('ROLLBACK');
          admission.release();
        }
        expect((await quotes.quote(both, context)).projection.discountMinor).toBe(0);
        const { createPostgresAcquisitionCheckoutPersistence } = await load(require.resolve('@openlup/platform/commerce/server/native-checkout'));
        const { createAcquisitionFinancialPolicy } = await load(join(app, 'owned/acquisition-policy.ts'));
        let revised = false;
        const port = createPostgresAcquisitionCheckoutPersistence({ async connect() {
          const db = await runtime!.connect();
          return { release: () => db.release(), async query(sql: string, values: unknown[]) {
            const result = await db.query(sql, values);
            // Commit a same-price revision from another connection after the admission read and before the lock.
            if (!revised && sql.includes('FROM public.commerce_promotion_definitions ORDER BY')) {
              await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
                [id, { ...definition, name: 'Revised' }]);
              revised = true;
            }
            return result;
          } };
        } }, { regionCode: 'US', financialPolicy: createAcquisitionFinancialPolicy(), isAcquisitionDiscount: () => false,
          expectedOneTimePromotion: observed.expectedOneTimePromotion, requireNoAcquisition: { promotionId: `demo-acquisition:${config.id}` } });
        const submit = () => port.createExclusiveOrderDraft({ idempotencyKey: randomUUID(), quoteSnapshot: observed.snapshot });
        await expect(submit()).rejects.toThrow('acquisition_terms_changed');
        expect(revised).toBe(true);
        await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false,definition=$2 WHERE promotion_id=$1', [id, definition]);
        await expect(submit()).rejects.toThrow('acquisition_terms_changed');
        expect((await installer!.query('SELECT 1 FROM public.commerce_promotion_claims WHERE promotion_id=$1', [id])).rows).toEqual([]);
      }
    } finally {
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
    }
  }
  const original = await quotes.quote(both, context);
  expect(original.projection.lines).toMatchObject([{ ...renew, unitMinor: 5000 }, { ...once, sku: main, unitMinor: 5264 }]);
  const reviewed = { quoteAcceptance: original.token };
  quotes.verify(await quotes.quote(both, context, undefined, new Date(Date.now() + 1000).toISOString()), reviewed);
  // A one-time net price is chosen at the quote time too. No price was valid at this earlier time.
  const onlyOnce = { ...payload, cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: main, quantity: config.offer.minUnits }] } };
  expect((await quotes.quote(onlyOnce, context)).projection.lines).toMatchObject([{ sku: main, unitMinor: 5264 }]);
  await expect(quotes.quote(onlyOnce, context, undefined, '1999-01-01T00:00:00.000Z')).rejects.toThrow('base_price_not_found');
  // The review ends at the time of the new quote. The application clock does not end it early or keep it open.
  const { validUntil } = quotes.public(original);
  // The browser gets the database time that judges this end, also when the application clock is wrong.
  for (const minutes of [-60, -2, 0, 2, 60]) {
    const real = Date.now, wrong = vi.spyOn(Date, 'now').mockImplementation(() => real() + minutes * 60_000);
    try {
      const skewed = await quotes.quote(both, context), offer = quotes.public(skewed);
      expect(offer.observedAt).toBe(new Date(skewed.atTime!).toISOString());
      expect(Math.abs(Date.parse(offer.observedAt as string) - real())).toBeLessThan(30_000);
      // The tax date is the earlier of the two times, so tax can be posted when the application clock is behind.
      const { rows: [tax] } = await installer!.query("SELECT pin#>>'{request,input,taxDate}' AS date FROM public.tax_calculations WHERE calculation_id=$1",
        [skewed.snapshot.quote.context!.taxCalculationId]);
      expect(Math.abs(Date.parse(tax.date) - real() - Math.min(minutes, 0) * 60_000)).toBeLessThan(30_000);
    } finally { wrong.mockRestore(); }
  }
  const late = await quotes.quote(both, context, undefined, validUntil);
  expect(() => quotes.verify(late, reviewed)).toThrow('starter_quote_refresh_required');
  // An exact retry works from the stored quote without a clock. Judging another review needs a time, and has none without it.
  const reads: string[] = [];
  const timeless = createNativeQuoteService({ query: (sql: string, values?: unknown[]) => {
    reads.push(sql);
    return runtime!.query(sql, values);
  } }, {}, keyring, bindings);
  const replayed = await timeless.quote(both, context, original.snapshot);
  expect(replayed.projection).toEqual(original.projection);
  expect(reads.filter(sql => sql.includes('clock_timestamp'))).toEqual([]);
  expect(() => timeless.verify(replayed, reviewed)).toThrow('starter_quote_refresh_required');
  timeless.verify(await timeless.quote(both, context, original.snapshot, original.atTime), reviewed);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(validUntil));
  try {
    quotes.verify(original, reviewed);
  } finally { clock.mockRestore(); }
  for (const change of [{ ...both, line1: '202 Market St' }, { ...both, cart: { ...both.cart, lines: [
    { ...renew, mode: 'one_time' }, { ...once, sku: main, mode: 'subscription' },
  ] } }]) {
    const next = await quotes.quote(change, context);
    expect(next.projection.totalMinor).toBe(original.projection.totalMinor);
    expect(() => quotes.verify(next, reviewed)).toThrow('starter_quote_refresh_required');
  }
  const preview = quotes.public(await quotes.quote({ ...both, subdivisionCode: undefined }, context));
  expect(preview).toMatchObject({ quoteAcceptance: null, subtotalMinor: 10264, renewalSchedule: { nextTotalMinor: 5500 } });
  expect(preview).not.toHaveProperty('taxMinor');
  // Tax is asked only for the whole address of the buyer. Any missing part gives the answer without a state.
  const taxQuote = vi.spyOn(bindings.taxAdapter, 'quote');
  const { line1: _street, city: _city, postalCode: _postalCode, ...stateOnly } = both;
  for (const partial of [stateOnly, { ...both, line1: undefined }, { ...both, city: ' ' }, { ...both, postalCode: '' }]) {
    const estimate = quotes.public(await quotes.quote(partial, context));
    expect(Object.keys(estimate).sort()).toEqual(Object.keys(preview).sort());
    expect(estimate).toMatchObject({ quoteAcceptance: null, totalMinor: preview.totalMinor, quoteView: preview.quoteView });
  }
  expect(taxQuote).not.toHaveBeenCalled();
  const whole = quotes.public(await quotes.quote({ ...both, line1: '203 Market St' }, context));
  expect(whole).toMatchObject({ totalMinor: original.projection.totalMinor, quoteAcceptance: expect.any(String) });
  expect(taxQuote.mock.calls).toMatchObject([[{ input: { destination: { address: {
    line1: '203 Market St', city: 'San Francisco', subdivisionCode: 'CA', postalCode: '94105', countryCode: 'US' } } } }]]);
  await expect(quotes.quote({ ...payload, cart: { ...payload.cart, lines: [renew, { ...once, lineKey: 'renew' }] } }, context))
    .rejects.toThrow('cart_invalid');
  bindings.taxAdapter = { ...bindings.taxAdapter, quote: async () => ({ kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' }) };
  await expect(quotes.quote({ ...payload, line1: '204 Market St' }, context)).rejects.toThrow('tax_adapter_unavailable');
  expect(await counters()).toEqual(before);
  expect(readAdapterLog()).toHaveLength(payments);
  expect(lifecycle.stats().commits).toBe(0);
});

it('retains the verified channel and one consent through a promotional purchase, restart and provider redelivery', async () => {
  // The US fixture bars acquisition discounts. The second local database keeps the
  // tax-inclusive catalogue and its scheduled population independent.
  const promo = earlierConfiguration();
  const promoContainer = await runPostgresContainer({
    name: `starter-owned-promo-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance',
  });
  const promoStore = await installCatalogue(promoContainer, promo);
  fixture.setPromoStore(promoContainer, promoStore);
  const { installer: owner, runtimeUrl: endpoint, runtimeConnection } = promoStore;
  const keyring = join(scratch, 'quote-keyring.private.json');
  writeFileSync(keyring, JSON.stringify({ current: randomUUID() }), { mode: 0o600 });
  const origin = await startOwnedApp(promo.id, endpoint, keyring);
  const before = readAdapterLog().length;
  const cart = { schemaVersion: 1, configuration: promo.id, mode: 'subscription', cadenceDays: 56,
    lines: promo.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity: 1 })) };
  const request = { locale: 'en', configuration: promo.id, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: promo.market.country, email: 'promotion@example.test', firstName: 'Example', lastName: 'Buyer',
    phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000', cart,
    termsAccepted: true, termsRevision: promo.legal.revision };
  const call = async (operation: string, body: Record<string, unknown>) =>
    (await callAction(operation, body, '', randomUUID(), origin)).body;
  const quoted = await call('offer.validate', request);
  expect(quoted.code).toBeUndefined();
  expect(quoted).toMatchObject({ ok: true, value: { totalMinor: 6384,
    renewalSchedule: { nextTotalMinor: 7392, regularTotalMinor: 7970, regularCadenceDays: 28 } } });
  const offer = quoted.value!;
  const notice = offer.renewalNotice as { disclosureVersion: string; renderedDisclosure: string };
  const created = await call('checkout.create', { ...request,
    disclosureVersion: notice.disclosureVersion, renderedDisclosure: notice.renderedDisclosure,
    expectedTotal: offer.expectedTotal, quoteAcceptance: offer.quoteAcceptance });
  expect(created.code).toBeUndefined();
  expect(created).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
  const orderId = created.value!.orderRef;
  const { rows: [attempt] } = await owner.query(`SELECT i.id, pa.provider_attempt_id
    FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id
    WHERE i.order_id=$1`, [orderId]);
  const captured = { id: 'evt_promo', type: 'payment.succeeded', createdAt: new Date().toISOString(),
    providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id, amountMinor: 6384, currency: 'XTS',
    customerRef: 'cus_promo', paymentMethodRef: 'pm_promo', setupFutureUsage: 'off_session' };
  type Capture = Omit<typeof captured, 'setupFutureUsage' | 'paymentMethodRef' | 'customerRef'>;
  const deliver = async (host: string, event: Capture = captured) => {
    const webhook = signGatewayWebhook(event);
    const response = await fetch(`${host}/api/webhooks/${providerKind}`, { method: 'POST',
      headers: { Host: new URL(host).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature },
      body: webhook.rawBody, signal: AbortSignal.timeout(10_000) });
    return response.status;
  };
  // Only the acceptance insert times out. The payment and activation already
  // committed in the separate local app process stay visible to a new one.
  const blocker = await owner.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
    expect(await deliver(origin)).toBe(503);
    expect(await call('checkout.read', { orderRef: orderId, token: created.value!.token }))
      .toMatchObject({ ok: true, value: { status: 'paid', activationPending: true } });
    expect((await owner.query(`SELECT s.state, t.subscription_id, a.order_id
      FROM public.subscription_activations s LEFT JOIN public.subscription_renewal_terms t USING (subscription_id)
      LEFT JOIN public.subscription_terms_acceptances a ON a.order_id=s.order_id WHERE s.order_id=$1`, [orderId])).rows)
      .toEqual([{ state: 'active', subscription_id: null, order_id: null }]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  // The original charge is settled, but the terms write failed after activation.
  // Read through the installed account and operator boundaries without retrying payment.
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
  const { listPaidActivationGaps } = await installed('host/acquisition-predecessors.ts');
  const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
  const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
  const { orderFacts } = await installed('shared/account-client.ts');
  const principalRef = randomUUID(), operatorRef = randomUUID();
  await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [principalRef,request.email]);
  const { rows: [client] } = await owner.query(`UPDATE public.clients SET principal_id=$2
    WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1) RETURNING id`, [orderId,principalRef]);
  const runtime = new Pool({ connectionString: promoStore.runtimeConnection });
  const host = await composeNativeBindings(promoStore.runtimeConnection, { secureCookies: false, originFor: () => null },
    promo, { current: randomUUID() }, undefined, { captureDirectory: join(scratch, 'promo-mail') });
  const admin = composeAdminPortalActions({ pool: runtime, authorizeOperator: async () => true });
  const customer = { config: promo, actor: { principalRef, customerRef: client.id }, commandKey: randomUUID() };
  const operator = { config: promo, actor: { operatorRef }, commandKey: randomUUID() };
  const detail = { orderRef: orderId, locale: 'en' };
  const queue = { scope: { kind: 'order', id: orderId } };
  const observe = async (pending: boolean) => {
    const buyer = orderDetailResult.parse((await host.actions['account.orderDetail'](detail, customer)).value).order;
    const oms = omsGetOrderDetailResult.parse((await admin['operator.omsGetOrderDetail']({ orderId }, operator)).value).order;
    for (const panel of [buyer, oms]) expect(panel.activationPending).toBe(pending ? true : undefined);
    expect(orderFacts(buyer,'en').some((row: string) => row.includes(String(orderId)) && row.includes('Do not pay again'))).toBe(pending);
    const cases = (await admin['operator.exceptionsList'](queue, operator)).value.items;
    expect(cases.filter((item: { kind: string }) => item.kind === 'activation').map((item: { reference: string }) => item.reference))
      .toEqual(pending ? ['activation:' + orderId] : []);
    const { gaps } = await listPaidActivationGaps(runtime, promo);
    expect(gaps.map((gap: { operation: string }) => gap.operation)).toEqual(pending ? ['renewal_attachment'] : []);
  };
  let restart: string;
  try {
    expect(await host.actions['account.orderDetail'](detail, { ...customer, actor: { ...customer.actor, principalRef: randomUUID() } }))
      .toMatchObject({ ok: false, code: 'starter_order_not_found' });
    expect(await admin['operator.omsGetOrderDetail']({ orderId }, customer)).toMatchObject({ ok: false, code: 'operator_required' });
    expect(await admin['operator.exceptionsList'](queue, customer)).toMatchObject({ ok: false, code: 'operator_required' });
    await observe(true);
    restart = await startOwnedApp(promo.id, endpoint, keyring);
    expect(await deliver(restart)).toBe(200);
    expect(await deliver(restart, { ...captured, id: 'evt_promo_redelivered', createdAt: new Date().toISOString() })).toBe(200);
    await observe(false);
  } finally {
    await host.close();
    await runtime.end();
  }
  const attached = await owner.query(`SELECT t.settlement_channel_key, a.disclosure_version, a.rendered_disclosure, s.cadence_days
    FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
    JOIN public.subscription_terms_acceptances a ON a.order_id=s.order_id AND a.subscription_id=s.subscription_id
    WHERE s.order_id=$1`, [orderId]);
  expect(attached.rows).toEqual([{ settlement_channel_key: providerKind, disclosure_version: notice.disclosureVersion,
    rendered_disclosure: notice.renderedDisclosure, cadence_days: 56 }]);
  const calls = () => readAdapterLog().slice(before).filter(row => row.op === 'execute');
  expect(calls().map(row => row.amount)).toEqual([6384]);
  expect(calls()[0]).toMatchObject({ flow: 'initial', id: attempt.provider_attempt_id, currency: 'XTS', mode: 'test' });

  // Each due pass uses the installed worker and the same adapter as the purchase.
  const { runScheduledRenewal } = await installed('host/scheduled-renewal.ts');
  const { createPrivateCapture } = await installed('host/private-capture.ts');
  const capture = createPrivateCapture(join(scratch, 'promo-mail'));
  const config = { ...promo, renewal: { ...promo.renewal, enabled: true } };
  const run = (time: number) => runScheduledRenewal(runtimeConnection, config, {
    capture, diagnostics: true, now: () => new Date(time).toISOString(),
  });
  const { rows: [subscription] } = await owner.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [orderId]);
  const subscriptionId = subscription.subscription_id;
  for (const [index, amount] of [7392, 7970, 7970].entries()) {
    const due = (await owner.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscriptionId])).rows[0].next_cycle_at.getTime() + 1;
    const pass = await run(due);
    expect(pass.renewals).toMatchObject([{ subscriptionId, status: 'awaiting_provider' }]);
    const operationId = pass.renewals[0].operationId;
    const { rows: [charge] } = await owner.query(`SELECT op.lease_expires_at, i.id AS intent, p.provider_attempt_id AS remote
      FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      JOIN public.payment_provider_attempts p ON p.settlement_intent_id=i.id WHERE op.id=$1`, [operationId]);
    expect(calls()[index + 1]).toMatchObject({ flow: 'off_session', amount, currency: 'XTS', id: charge.remote, mode: 'test' });
    // Withhold the first signed result until a later worker reclaims the original attempt.
    const at = index === 0 ? charge.lease_expires_at.getTime() + 1 : due;
    if (index === 0) {
      expect((await run(at)).renewals).toMatchObject([{ operationId, status: 'awaiting_provider' }]);
      expect(calls()).toHaveLength(2);
    }
    const event = { id: 'evt_promo_renewal_' + index, type: 'payment.succeeded', createdAt: new Date(at).toISOString(),
      providerPaymentRef: charge.remote, intentRef: charge.intent, amountMinor: amount, currency: 'XTS' };
    expect(await deliver(restart, event)).toBe(200);
    expect(await deliver(restart, event)).toBe(200);
    expect((await run(at)).diagnostics.state).toBe('idle');
    expect(calls()).toHaveLength(index + 2);
    expect((await owner.query(`SELECT o.status, o.total_amount_minor::int AS amount, op.state, op.external_attempt_ref AS remote,
        (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$2 AND outcome='succeeded') AS settlements
      FROM public.subscription_renewal_operations op JOIN public.commerce_orders o ON o.renewal_operation_id=op.id
      WHERE op.id=$1`, [operationId, charge.intent])).rows)
      .toEqual([{ status: 'paid', amount, state: 'succeeded', remote: charge.remote, settlements: 1 }]);
  }
  expect(new Set(calls().map(row => row.id)).size).toBe(4);
  expect((await owner.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows).toEqual([{ n: 4 }]);
}, 120_000);

it('resumes one offline US mixed purchase and repairs it only with its captured card', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { repairPaidActivation, listPaidActivationGaps } = await installed('host/acquisition-predecessors.ts');
  const { createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [adapter] } = await installed('owned/payment-rail.ts');
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const sku = config.offer.products[0]!.sku;
  const input = {
    configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', email: 'offline-mixed@example.test', phone: '4155550123',
    firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
    termsAccepted: true, termsRevision: config.legal.revision,
    cart: { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: 'classic', cadenceDays: 28 },
      lines: [{ lineKey: 'extra', sku, quantity: 1, mode: 'one_time' }, { lineKey: 'base', sku, quantity: 1, mode: 'subscription' }] },
  };
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const keyring = { current: randomUUID() };
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64), requestOrigin: baseURL };
  const key = randomUUID();
  const mount = (offlineMixedCard: boolean, paymentRailMode = 'test') => composeNativeBindings(connection.href,
    { secureCookies: false, originFor: () => null }, config, keyring, undefined, {
      taxLifecycle: createUsTaxLifecycleBridge({ config }), paymentRailMode,
      paymentAdapter: { ...adapter, offlineMixedCard }, captureDirectory: join(scratch, 'offline-capture'),
    });
  let bindings = await mount(false);
  const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey: key, config });
  const calls = () => readAdapterLog().filter(entry => entry.op === 'execute').length;
  const before = calls();
  try {
    const quote = await call('offer.validate', input);
    expect(quote).toMatchObject({ ok: true, value: { quoteAcceptance: expect.stringMatching(/^us-mixed-v1\./) } });
    const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
    const purchase = { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
    const refusal = { ok: false, code: 'purchase_mode_unavailable' };
    expect(await call('checkout.create', purchase)).toMatchObject(refusal);
    await bindings.close();
    bindings = await mount(true, 'live');
    expect(await call('checkout.create', purchase)).toMatchObject(refusal);
    await bindings.close();
    bindings = await mount(true);
    expect(await call('checkout.create', { ...purchase, quoteAcceptance: quoteAcceptance + 'x' }))
      .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
    expect(calls()).toBe(before);
    const results = await Promise.all([call('checkout.create', purchase), call('checkout.create', purchase)]);
    expect(results.map(result => result.code)).toEqual([undefined, undefined]);
    const { orderRef } = results[0].value;
    expect(results[1].value.orderRef).toBe(orderRef);
    expect(results.map(response => response.replayed).sort()).toEqual([false, true]);
    const { rows: [attempt] } = await installer!.query(`SELECT i.id, pa.provider_attempt_id,
      (SELECT count(*)::int FROM public.fulfillment_inventory_reservations f WHERE f.purchase_order_id=i.order_id) AS holds,
      (SELECT count(*)::int FROM public.fulfillment_purchase_reservation_receipts r WHERE r.command->>'orderId'=i.order_id::text) AS receipts
      FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id
      WHERE i.order_id=$1`, [orderRef]);
    expect(attempt).toMatchObject({ holds: 2, receipts: 1 });
    // The order keeps the digest of the acceptance that the buyer presented and the host verified.
    const { rows: [stored] } = await installer!.query(`SELECT metadata#>>'{catalogAdmissionSubmit,acceptanceTokenDigest}' AS digest
      FROM public.commerce_orders WHERE id=$1`, [orderRef]);
    expect(stored.digest).toBe(createHash('sha256').update(JSON.stringify(quoteAcceptance)).digest('hex'));
    delete config.offer.purchaseSelectionVersion;
    await bindings.close();
    bindings = await mount(false);
    const disabled = await call('checkout.create', purchase);
    expect(disabled).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
    expect(disabled.value).not.toHaveProperty('paymentHandoff');
    await bindings.close();
    connection.searchParams.set('options', '-c lock_timeout=500ms');
    bindings = await mount(true);
    expect(await call('checkout.continuation', { locale: 'en', action: 'resume' }))
      .toMatchObject({ ok: true, value: { orderRef, paymentHandoff: { kind: 'client-confirmed' }, originalReviewAccepted: true } });
    expect(await call('checkout.create', { ...purchase, line1: '2 Market Street' }))
      .toMatchObject({ ok: false, code: 'starter_checkout_changed' });
    const capture = { id: 'evt_mixed', type: 'payment.succeeded', createdAt: new Date().toISOString(),
      providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id, amountMinor: expectedTotal.amountMinor, currency: 'USD' };
    const deliver = async (event: object, status = 200) => {
      const { rawBody, signature } = signGatewayWebhook({ ...event });
      const result = await bindings.paymentWebhook.receive({
        rawBody, headers: { 'x-card-gateway-signature': signature }, receivedAt: new Date().toISOString(),
      });
      expect(result.status).toBe(status);
    };
    await deliver(capture);
    expect((await listPaidActivationGaps(runtime, config)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, operation: 'activation', nextAction: 'repair-activation' }));
    expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
    const card = { ...capture, id: 'evt_mixed_card', customerRef: 'cus_mixed',
      paymentMethodRef: 'pm_mixed', setupFutureUsage: 'off_session' };
    // Lose the consent write after the verified payment and saved method have committed.
    const blocker = await installer!.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
      await deliver(card, 503);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const repaired = await repairPaidActivation(runtime, config, orderRef);
    expect(repaired).toMatchObject({ renewalAttachment: 'complete' });
    expect(await repairPaidActivation(runtime, config, orderRef)).toEqual(repaired);
    await deliver(card);
    expect((await installer!.query(`SELECT t.settlement_channel_key, a.rendered_disclosure, a.pricing_mode
       FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
       JOIN public.subscription_terms_acceptances a USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderRef])).rows)
      .toEqual([{ settlement_channel_key: providerKind, rendered_disclosure: renderedDisclosure, pricing_mode: 'net_fixed' }]);
    expect(calls()).toBe(before + 1);
  } finally { await bindings.close(); }
}, 120_000);

it('posts the tax of a paid subscription through the real tax adapter when the application clock differs from the database', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { buildUsTaxMarketPack, createDeterministicUsTaxClient, createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [paymentAdapter] } = await installed('owned/payment-rail.ts');
  for (const file of ['host/provider-response.ts', 'host/provider-transport.ts'])
    cpSync(join('examples/neutral-store', file), join(app, file));
  const { composeProviderTaxClient, makeReportingDigest }: typeof ProviderTransport = await installed('host/provider-transport.ts');
  type Commit = NonNullable<ReturnType<Parameters<typeof composeProviderTaxClient>[0]['effects']['commit']>>;
  const config = buildUsConfiguration();
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'c'.repeat(64), requestOrigin: baseURL };
  const now = () => new Date();
  // One provider account. It never repeats a calculation ID.
  const client = createDeterministicUsTaxClient({ accountRef: ownAccountRef, mode: 'test' }, undefined, now);
  const observed: unknown[] = [];
  for (const [clock, seconds] of [['behind', -120], ['ahead', 120]] as const) {
    // The adapter reads the bridge's accepted quotes and the captures that the webhook reserves.
    const reservations = new Map<string, Commit>();
    const lifecycle = createUsTaxLifecycleBridge({ config, now, adapter: composeProviderTaxClient({
      installationRef: config.purchase.taxExclusive!.installationRef, marketPack: buildUsTaxMarketPack(config), now,
      client,
      effects: {
        accepted: ref => lifecycle.getAcceptedByEvidenceDigest(ref.evidenceDigest),
        commit: ref => reservations.get(ref), reverse: () => undefined, findTransactionIdByReference: () => undefined,
      },
    }) });
    const taxLifecycle = { ...lifecycle, reserveCommit(request: TaxCommitRequestV1, capture: Commit['capture'], before: string) {
      reservations.set(request.transactionRef, { capture, send: { kind: 'ready', before },
        requestDigest: makeReportingDigest({ operation: 'commit', request, capture }) });
    } };
    const input = {
      configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: 'US', subdivisionCode: 'CA', email: `clock-${clock}@example.test`, phone: '4155550123',
      firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
      termsAccepted: true, termsRevision: config.legal.revision,
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] },
    };
    const commandKey = randomUUID(), started = Date.now();
    // Move only the application clock. PostgreSQL and the payment provider keep the real time.
    vi.useFakeTimers({ toFake: ['Date'], now: started + seconds * 1000 });
    const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
      config, { current: randomUUID() }, undefined, { taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'clock-mail') });
    const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey, config });
    try {
      const quote = await call('offer.validate', input);
      expect(quote, quote.code).toMatchObject({ ok: true });
      const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
      const made = await call('checkout.create', { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure });
      expect(made, made.code).toMatchObject({ ok: true });
      const { rows: [attempt] } = await installer!.query(`SELECT i.id, pa.provider_attempt_id FROM public.commerce_settlement_intents i
        JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id WHERE i.order_id=$1`, [made.value.orderRef]);
      vi.setSystemTime(started + (seconds + 30) * 1000);
      const { rawBody, signature } = signGatewayWebhook({ id: `evt_clock_${clock}`, type: 'payment.succeeded',
        createdAt: new Date(started).toISOString(), providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id,
        amountMinor: expectedTotal.amountMinor, currency: 'USD', customerRef: `cus_clock_${clock}`,
        paymentMethodRef: `pm_clock_${clock}`, setupFutureUsage: 'off_session' });
      const deliver = async () => {
        const paid = await bindings.paymentWebhook.receive({ rawBody, receivedAt: new Date().toISOString(),
          headers: { 'x-card-gateway-signature': signature } });
        const { rows: [order] } = await installer!.query(`SELECT o.status, t.status AS tax,
          EXISTS (SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id) AS active
          FROM public.commerce_orders o LEFT JOIN public.tax_transactions t ON t.order_id=o.id WHERE o.id=$1`, [made.value.orderRef]);
        observed.push([clock, paid.status, order]);
      };
      await deliver();
      // A clock behind the capture asks for the event again. The repeat posts the sale once that clock has passed the capture.
      if (clock === 'behind') { vi.setSystemTime(started + 5_000); await deliver(); }
    } finally {
      await bindings.close();
      vi.useRealTimers();
    }
  }
  const posted = { status: 'paid', tax: 'committed', active: true };
  expect(observed).toEqual([['behind', 503, { ...posted, tax: 'pending' }], ['behind', 200, posted], ['ahead', 200, posted]]);
}, 120_000);

it('lets a buyer read many product lists and still buy, while price requests with an address keep their own limit', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [paymentAdapter] } = await installed('owned/payment-rail.ts');
  const config = buildUsConfiguration();
  config.purchase.attemptLimits = configurations.supplements.purchase.attemptLimits;
  const limit = config.purchase.attemptLimits.maxPerRequester * 4;
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const lifecycle = createUsTaxLifecycleBridge({ config });
  let taxed = 0;
  const taxLifecycle = { ...lifecycle, taxAdapter: { ...lifecycle.taxAdapter, quote: (request: unknown) => { taxed += 1; return lifecycle.taxAdapter.quote(request); } } };
  const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null }, config, { current: randomUUID() },
    undefined, { taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'list-mail') });
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'd'.repeat(64), requestOrigin: baseURL };
  const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey: randomUUID(), config });
  try {
    const products = config.offer.products.filter(product => product.permittedPurchaseModes.includes('one_time'));
    const list = (index: number) => ({ configuration: config.id, locale: 'en', cart: { schemaVersion: 1, configuration: config.id,
      mode: 'one_time', cadenceDays: null, lines: [{ sku: products[index % products.length]!.sku, quantity: 1 }] } });
    // Four visits of a home page with 50 products.
    for (let index = 0; index < 200; index++) expect(await call('offer.validate', list(index)), `price ${index + 1}`).toMatchObject({ ok: true });
    expect(taxed).toBe(0);
    const input = { ...list(0), country: 'US', subdivisionCode: 'CA', email: 'lists@example.test', phone: '4155550123', firstName: 'Example',
      lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105', termsAccepted: true, termsRevision: config.legal.revision };
    const quote = await call('offer.validate', input);
    expect(quote, quote.code).toMatchObject({ ok: true, value: { taxMinor: expect.any(Number) } });
    const made = await call('checkout.create', { ...input, expectedTotal: quote.value.expectedTotal });
    expect(made, made.code).toMatchObject({ ok: true });
    const perOrder = taxed;
    expect(perOrder).toBeGreaterThan(0);
    // Another address each time, so no earlier calculation answers.
    let admitted = 1, answer;
    while ((answer = await call('offer.validate', { ...input, line1: `${admitted + 1} Market Street` })).ok) admitted++;
    expect([admitted, answer.code]).toEqual([limit, 'starter_attempt_limited']);
    expect(taxed - perOrder).toBe(limit - 1);
    expect(await call('offer.validate', list(0))).toMatchObject({ ok: true });
  } finally { await bindings.close(); }
}, 120_000);
