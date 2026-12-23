import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { test } from 'node:test';
import { MAX_WEBHOOK_BODY_BYTES } from '@openlup/platform/http';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { makeTaxQuoteRequest } from '@openlup/platform/tax';
import { buildContentSecurityPolicy, createApplication } from '../host/server.ts';
import { pendingBindings, type ApplicationBindings } from '../host/bindings.ts';
import { admitHost, createOriginPolicy } from '../host/origin-policy.ts';
import { composePurchaseCapabilities } from '../host/purchase-composition.ts';
import { composeProviderTaxClient, makeReportingDigest } from '../host/provider-transport.ts';
import { buildTaxPostingSnapshot, createUsTaxLifecycleBridge, referenceCardProvider } from '../host/us-exclusive-tax.ts';
import {
  createTaxPosting,
  createTaxTransactionWebhookProcessor,
  reconcileStripeOrderRefund,
  recordPendingTaxTransaction,
  type TaxTransactionRecord,
} from '../host/tax-transactions.ts';
import { cardOnlyPaymentElementOptions, createCardPaymentElementBinding } from '../shared/payment-element.ts';
import { visiblePurchase } from '../client/purchase.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';
import type { StoreConfig } from '../shared/config.ts';

async function loopbackPort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(done => probe.close(() => done()));
  return port;
}

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: readonly string[],
  bodyText = '{}',
): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const bodyBuf = Buffer.from(bodyText, 'utf8');
    let raw = '';
    socket.setTimeout(10_000, () => socket.destroy(new Error('HTTP timeout')));
    socket.on('error', reject);
    socket.on('data', chunk => { raw += String(chunk); });
    socket.on('end', () => {
      try {
        const split = raw.indexOf('\r\n\r\n');
        const head = raw.slice(0, split).split('\r\n');
        const status = Number(head[0]?.split(' ')[1]);
        const responseHeaders: Record<string, string> = {};
        for (const line of head.slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) responseHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        const payloadText = raw.slice(split + 4);
        resolve({ status, headers: responseHeaders, body: payloadText ? JSON.parse(payloadText) : null });
      } catch (error) {
        reject(error);
      }
    });
    socket.on('connect', () => {
      const requestHead = `${method} ${path} HTTP/1.1\r\n${headers.join('\r\n')}\r\nConnection: close\r\nContent-Length: ${bodyBuf.byteLength}\r\n\r\n`;
      socket.write(requestHead);
      socket.end(bodyBuf);
    });
  });
}

function baseConfig(): StoreConfig {
  const first = selectDemoConfiguration();
  assert.ok(first, 'expected at least one store configuration');
  return structuredClone(first);
}

function makeUsConfig(): StoreConfig {
  const base = baseConfig();
  return {
    ...base,
    id: `${base.id}-us`,
    market: { ...base.market, country: 'US', currency: 'USD', timezone: 'America/New_York' },
    offer: {
      ...base.offer,
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      products: base.offer.products.map(product => ({
        ...product,
        unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
      })),
    },
    purchase: {
      ...base.purchase,
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: `starter-demo:${base.id}-us`,
        accountRef: 'acct_test_us_demo',
        mode: 'test',
        channelKey: 'card_gateway',
        providerKey: 'card_gateway',
        paymentAccountRef: 'acct_test_us_demo',
        market: 'US',
        shipFromRef: 'origin-us-ny',
        policyRevision: 'us-policy-v1',
        classMapRevision: 'us-class-map-v1',
        defaultTaxClassKey: 'standard',
        shippingTaxClassKey: 'shipping',
        carrierRef: 'carrier-us',
        serviceRef: 'ground',
        registeredSubdivisions: ['NY', 'CA'],
        origin: {
          line1: '100 Warehouse Way',
          city: 'Albany',
          postalCode: '12207',
          countryCode: 'US',
          subdivisionCode: 'NY',
        },
      },
    },
  };
}

test('admitHost enforces single Host header before webhook routing', () => {
  const config = baseConfig();
  const policy = createOriginPolicy(config, 4319);
  assert.deepEqual(admitHost(policy, ['Host', '127.0.0.1:4319']), { ok: true, origin: 'http://127.0.0.1:4319' });
  assert.partialDeepStrictEqual(admitHost(policy, ['Host', 'evil.example']), { ok: false, code: 'starter_local_host_required' });
  assert.partialDeepStrictEqual(admitHost(policy, ['Host', '127.0.0.1:4319', 'Host', '127.0.0.1:4319']), { ok: false, code: 'starter_local_host_required' });
  assert.partialDeepStrictEqual(admitHost(policy, []), { ok: false, code: 'starter_local_host_required' });
});

test('pre-admitRequest payment webhook routing enforces host, method, raw body cap, signature, and keeps other routes closed', async () => {
  const port = await loopbackPort();
  const host = `127.0.0.1:${port}`;
  const secret = 'whsec_test_signing_key';
  const receivedBodies: string[] = [];

  const sign = (rawBody: string, stampSec = Math.floor(Date.now() / 1000)) => {
    const digest = createHmac('sha256', secret).update(`${stampSec}.${rawBody}`).digest('hex');
    return `t=${stampSec},v1=${digest}`;
  };

  const webhookPath = '/api/webhooks/card_gateway';
  const bindings: ApplicationBindings = {
    ...pendingBindings(),
    paymentWebhook: {
      path: webhookPath,
      async receive({ rawBody, headers }) {
        const header = headers['x-webhook-signature'];
        if (typeof header !== 'string') {
          return { status: 400, data: { error: 'Invalid provider webhook signature' } };
        }
        const match = /^t=(\d+),v1=([a-f0-9]{64})$/.exec(header);
        if (!match) return { status: 400, data: { error: 'Invalid provider webhook signature' } };
        const stamp = Number(match[1]);
        if (Math.abs(Math.floor(Date.now() / 1000) - stamp) > 300) {
          return { status: 400, data: { error: 'Stale provider webhook signature' } };
        }
        const text = rawBody.toString('utf8');
        const expected = createHmac('sha256', secret).update(`${stamp}.${text}`).digest('hex');
        if (expected !== match[2]) {
          return { status: 400, data: { error: 'Invalid provider webhook signature' } };
        }
        receivedBodies.push(text);
        return { status: 200, data: { acknowledged: true, bytes: rawBody.byteLength } };
      },
    },
  };

  const server = createApplication(bindings, baseConfig(), port);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  try {
    // 1. Bad Host header fails closed with 403 starter_local_host_required.
    assert.deepEqual(
      (await rawHttp(port, 'POST', webhookPath, ['Host: evil.example', 'Content-Type: application/json'])).status,
      403,
    );
    assert.partialDeepStrictEqual(
      (await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, `Host: ${host}`])).body,
      { ok: false, code: 'starter_local_host_required' },
    );

    // 2. GET to webhook path fails with 405 method_not_allowed.
    const getResp = await rawHttp(port, 'GET', webhookPath, [`Host: ${host}`], '');
    assert.equal(getResp.status, 405);
    assert.deepEqual(getResp.body, { ok: false, code: 'method_not_allowed' });

    // 3. Missing / invalid / stale signatures fail closed with 400.
    const payload = JSON.stringify({ id: 'evt_1', type: 'payment.succeeded', space: 'exact   raw' });
    assert.equal((await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, 'Content-Type: application/json'], payload)).status, 400);
    assert.equal((await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, `X-Webhook-Signature: t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`], payload)).status, 400);
    const staleSig = sign(payload, Math.floor(Date.now() / 1000) - 600);
    assert.equal((await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, `X-Webhook-Signature: ${staleSig}`], payload)).status, 400);

    // 4. Valid signed POST succeeds with 200 WITHOUT Origin or X-Starter-Request headers, preserving exact raw bytes.
    const validSig = sign(payload);
    const okResp = await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, 'Content-Type: application/json', `X-Webhook-Signature: ${validSig}`], payload);
    assert.equal(okResp.status, 200);
    assert.deepEqual(okResp.body, { acknowledged: true, bytes: Buffer.byteLength(payload, 'utf8') });
    assert.deepEqual(receivedBodies, [payload]);

    // 5. Large valid webhook (> 64 KiB action limit, < 1 MiB webhook cap) succeeds cleanly!
    const largePayload = JSON.stringify({ id: 'evt_large', padding: 'x'.repeat(80_000) });
    const largeResp = await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, `X-Webhook-Signature: ${sign(largePayload)}`], largePayload);
    assert.equal(largeResp.status, 200);

    // 6. Oversized body (> MAX_WEBHOOK_BODY_BYTES = 1 MiB) fails with 413 webhook_body_too_large.
    const oversized = 'a'.repeat(MAX_WEBHOOK_BODY_BYTES + 128);
    const overResp = await rawHttp(port, 'POST', webhookPath, [`Host: ${host}`, 'Content-Type: application/json'], oversized);
    assert.equal(overResp.status, 413);
    assert.deepEqual(overResp.body, { ok: false, code: 'webhook_body_too_large' });

    // 7. Zero admitRequest bypass on any other POST path (actions or unregistered webhook path).
    const otherAction = await rawHttp(port, 'POST', '/api/actions/application.status', [`Host: ${host}`, 'Content-Type: application/json']);
    assert.equal(otherAction.status, 403);
    assert.partialDeepStrictEqual(otherAction.body, { ok: false, code: 'starter_same_origin_required' });
    const otherWebhook = await rawHttp(port, 'POST', '/api/webhooks/other', [`Host: ${host}`, 'Content-Type: application/json']);
    assert.equal(otherWebhook.status, 403);
    assert.partialDeepStrictEqual(otherWebhook.body, { ok: false, code: 'starter_same_origin_required' });
  } finally {
    server.close();
    server.closeIdleConnections();
  }
});

test('CSP header keeps strict sandbox defaults when payment rail is inactive and adds Payment Element directives when active', async () => {
  const strict = buildContentSecurityPolicy();
  assert.equal(
    strict,
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  assert.equal(strict.includes('frame-src'), false);
  assert.equal(strict.includes('data:'), false);
  assert.equal(buildContentSecurityPolicy({}), strict);

  const fixtureStrict = buildContentSecurityPolicy(undefined, { allowDataUris: true });
  assert.equal(
    fixtureStrict,
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  assert.equal(buildContentSecurityPolicy({}, { allowDataUris: true }), fixtureStrict);

  const activeDirectives = {
    scriptSrc: ['https://js.gateway.example'],
    styleSrc: ['https://css.gateway.example'],
    frameSrc: ['https://js.gateway.example', 'https://hooks.gateway.example'],
    childSrc: ['https://child.gateway.example'],
    connectSrc: ['https://api.gateway.example', 'https://telemetry.gateway.example'],
    imgSrc: ['https://*.gateway.example'],
  };
  const active = buildContentSecurityPolicy(activeDirectives);
  assert.match(active, /script-src 'self' https:\/\/js\.gateway\.example/);
  assert.match(active, /style-src 'self' 'unsafe-inline' https:\/\/css\.gateway\.example/);
  assert.match(active, /frame-src https:\/\/js\.gateway\.example https:\/\/hooks\.gateway\.example/);
  assert.match(active, /child-src https:\/\/child\.gateway\.example/);
  assert.match(active, /connect-src 'self' https:\/\/api\.gateway\.example https:\/\/telemetry\.gateway\.example/);
  assert.match(active, /img-src 'self' https:\/\/\*\.gateway\.example; font-src 'self';/);
  assert.match(active, /frame-ancestors 'none'; base-uri 'none'; form-action 'self'$/);
  assert.equal(active.includes('data:'), false);
  assert.match(buildContentSecurityPolicy(activeDirectives, { allowDataUris: true }), /img-src 'self' https:\/\/\*\.gateway\.example data:; font-src 'self' data:;/);

  const port = await loopbackPort();
  const server = createApplication({ ...pendingBindings(), paymentElement: { modulePath: '/assets/card.js', csp: activeDirectives } }, baseConfig(), port);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  try {
    const resp = await rawHttp(port, 'GET', '/api/config', [`Host: 127.0.0.1:${port}`], '');
    assert.equal(resp.status, 200);
    assert.equal(resp.headers['content-security-policy'], active);
    const entry = await fetch(`http://127.0.0.1:${port}/api/payment-element.js`);
    assert.equal(entry.status, 200);
    assert.match(entry.headers.get('content-type') ?? '', /text\/javascript/u);
    assert.equal(await entry.text(), 'export { paymentElement } from "/assets/card.js";\n');
  } finally {
    server.close();
    server.closeIdleConnections();
  }
});

test('cardOnlyPaymentElementOptions restricts to card-only and visiblePurchase strips transient paymentHandoff', () => {
  assert.deepEqual(cardOnlyPaymentElementOptions, {
    paymentMethodOrder: ['card'],
    wallets: { applePay: 'never', googlePay: 'never' },
  });
  const sanitized = visiblePurchase({
    orderRef: 'ord-1',
    status: 'pending_payment',
    token: 'rcv_secret',
    paymentHandoff: { kind: 'client-confirmed', clientSecret: 'pi_secret_never_render' },
  }) as Record<string, unknown>;
  assert.equal(sanitized.orderRef, 'ord-1');
  assert.equal('token' in sanitized, false);
  assert.equal('paymentHandoff' in sanitized, false);
});

test('the card binding marks its confirmation button with the submit payment action', async t => {
  const children: { tag: string; attributes: Map<string, string> }[] = [];
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    documentElement: { lang: 'en' },
    createElement(tag: string) {
      const attributes = new Map<string, string>();
      return Object.assign(new EventTarget(), {
        tag, attributes,
        setAttribute(name: string, value: string) { attributes.set(name, value); },
      });
    },
  } });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); });
  const binding = createCardPaymentElementBinding(() => ({
    elements: () => ({ create: () => ({ mount() {} }) }),
    async confirmPayment() {},
  }));
  await binding.mount({
    container: { replaceChildren: (...elements: typeof children) => children.push(...elements) } as unknown as HTMLElement,
    payload: 'example-handoff',
    onView: view => assert.equal(view, 'ready'),
    onResult: () => assert.fail('Mounting the form must leave it ready for confirmation.'),
  });
  const button = children.find(child => child.tag === 'button');
  assert.equal(button?.attributes.get(storefrontAnchor.attribute.action), storefrontAnchor.action.submit_payment);
});

test('tax transaction lifecycle: pending -> idempotent commit -> partial refund no-op -> idempotent full refund reversal; subscriptions untouched', async () => {
  const fixedNow = new Date('2026-12-01T15:00:00.000Z');
  const config = makeUsConfig();
  const firstProduct = config.offer.products[0]!;
  const bridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const quoteReq = makeTaxQuoteRequest(`quote-${randomUUID()}`, {
    scope: bridge.marketPack.scope,
    market: 'US',
    currency: 'USD',
    purpose: 'final',
    taxDate: '2026-12-01T14:55:00.000Z',
    shipFromRef: config.purchase.taxExclusive!.shipFromRef,
    policyRevision: config.purchase.taxExclusive!.policyRevision,
    classMapRevision: config.purchase.taxExclusive!.classMapRevision,
    destination: {
      snapshotRef: randomUUID(),
      digest: 'a'.repeat(64),
      policyRevision: config.purchase.taxExclusive!.policyRevision,
      address: { line1: '1 Market St', city: 'San Francisco', postalCode: '94105', countryCode: 'US', subdivisionCode: 'CA' },
    },
    money: {
      amountBasis: 'exclusive',
      sources: [{ lineKey: 'line-1', sourceOrdinal: 1, quantity: 1, unitBasisMinor: 3900 }],
      delivery: [{ bucketKey: 'shipping-1', deliveryKind: 'shipping', amountMinor: 500 }],
      adjustments: [],
      fees: [],
    },
    lines: [{ lineKey: 'line-1', sku: firstProduct.sku, mode: 'one_time', taxClass: 'standard', assignmentRef: `assign:sku:${firstProduct.sku}` }],
    delivery: [{
      bucketKey: 'shipping-1',
      carrierRef: 'carrier-us',
      serviceRef: 'ground',
      cost: { ref: 'cost:ground', currency: 'USD', amountMinor: 500 },
      separatelyStated: true,
      taxClass: 'shipping',
      assignmentRef: 'assign:shipping:ground',
    }],
    required: [
      { target: { kind: 'line', key: 'line-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
      { target: { kind: 'delivery', key: 'shipping-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
    ],
    coverage: {
      schemaVersion: 1,
      accountRef: config.purchase.taxExclusive!.accountRef,
      revision: 'us-ny-ca-v1',
      declarations: [{
        jurisdiction: 'US-CA',
        taxKind: 'sales_tax',
        status: 'registered',
        effective: { from: '2020-01-01T00:00:00.000Z' },
        actorRef: 'starter-installer',
        recordedAt: '2026-12-01T14:00:00.000Z',
      }],
    },
  });
  const quoted = await bridge.taxAdapter.quote(quoteReq);
  assert.equal(quoted.kind, 'final');

  const orderId = randomUUID();
  const subOrderId = randomUUID();
  const taxCalcUuid = randomUUID();
  const txRows = new Map<string, TaxTransactionRecord>();

  const mockDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('tax_transaction_record_pending')) {
        const oid = String(params?.[0]);
        const calcId = params?.[1] ? String(params[1]) : null;
        const existing = txRows.get(oid);
        if (existing) return { rows: [{ row: { ...existing, replayed: true } }] };
        const created: TaxTransactionRecord = {
          id: randomUUID(), orderId: oid, taxCalculationId: calcId, status: 'pending',
          providerTransactionRef: null, providerReversalRef: null, committedAt: null, reversedAt: null, replayed: false,
        };
        txRows.set(oid, created);
        return { rows: [{ row: created }] };
      }
      if (sql.includes('tax_transaction_read')) {
        const oid = String(params?.[0]);
        return { rows: [{ row: txRows.get(oid) ?? null }] };
      }
      if (sql.includes('tax_transaction_commit')) {
        const oid = String(params?.[0]);
        const ref = String(params?.[1]);
        const at = String(params?.[2]);
        const calcId = params?.[3] ? String(params[3]) : null;
        const existing = txRows.get(oid);
        const updated: TaxTransactionRecord = {
          id: existing?.id ?? randomUUID(), orderId: oid, taxCalculationId: existing?.taxCalculationId ?? calcId,
          status: 'committed', providerTransactionRef: ref, providerReversalRef: null, committedAt: at, reversedAt: null, replayed: false,
        };
        txRows.set(oid, updated);
        return { rows: [{ row: updated }] };
      }
      if (sql.includes('tax_transaction_reverse')) {
        const oid = String(params?.[0]);
        const ref = String(params?.[1]);
        const at = String(params?.[2]);
        const existing = txRows.get(oid)!;
        const updated: TaxTransactionRecord = {
          ...existing, status: 'reversed', providerReversalRef: ref, reversedAt: at, replayed: false,
        };
        txRows.set(oid, updated);
        return { rows: [{ row: updated }] };
      }
      if (sql.includes('FROM public.commerce_orders')) {
        const oid = String(params?.[0]);
        if (oid === orderId) {
          return {
            rows: [{
              id: orderId, status: 'paid', currency_code: 'USD', total_amount_minor: quoted.money.payableMinor,
              tax_calculation_id: taxCalcUuid, subscription_cycle_id: null,
              metadata: { quoteSnapshot: { quote: { context: { mode: 'one_time', taxEvidenceDigest: quoted.evidenceDigest } } } },
            }],
          };
        }
        if (oid === subOrderId) {
          return {
            rows: [{
              id: subOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: quoted.money.payableMinor,
              tax_calculation_id: taxCalcUuid, subscription_cycle_id: randomUUID(),
              metadata: { quoteSnapshot: { quote: { context: { mode: 'subscription', taxEvidenceDigest: quoted.evidenceDigest } } } },
            }],
          };
        }
        return { rows: [] };
      }
      if (sql.includes('taxSalePositions')) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // 1. Record pending on checkout.create
  const pending = await recordPendingTaxTransaction(mockDb, orderId, taxCalcUuid);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.taxCalculationId, taxCalcUuid);

  const processor = createTaxTransactionWebhookProcessor({ db: mockDb, taxLifecycle: bridge, now: () => fixedNow });

  // 2. First payment.succeeded commits ONCE
  const committed = await processor.onPaymentSucceeded({
    orderId, captureEvidenceRef: 'capture:evt_1', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(committed.action, 'committed');
  assert.equal(txRows.get(orderId)?.status, 'committed');
  assert.ok(txRows.get(orderId)?.providerTransactionRef);
  assert.equal(bridge.stats().commits, 1);

  // 3. Replayed payment.succeeded NEVER calls taxAdapter.commit again
  const replayedCommit = await processor.onPaymentSucceeded({
    orderId, captureEvidenceRef: 'capture:evt_1', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(replayedCommit.action, 'already_committed');
  assert.equal(bridge.stats().commits, 1);

  // 4. Partial refund is a strict NO-OP
  const partial = await processor.onPaymentRefunded({
    orderId, refundKind: 'partial', operationId: 'ch_1_partial', refundEvidenceRef: 'refund:ch_1_partial', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(partial.action, 'skipped_partial_refund');
  assert.equal(txRows.get(orderId)?.status, 'committed');
  assert.equal(bridge.stats().reversals, 0);

  // 5. Full refund calls taxAdapter.reverse EXACTLY ONCE
  const reversed = await processor.onPaymentRefunded({
    orderId, refundKind: 'full', operationId: 'ch_1_full', refundEvidenceRef: 'refund:ch_1_full', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(reversed.action, 'reversed');
  assert.equal(txRows.get(orderId)?.status, 'reversed');
  assert.ok(txRows.get(orderId)?.providerReversalRef);
  assert.equal(bridge.stats().reversals, 1);

  // 6. Replayed full refund NEVER calls taxAdapter.reverse again
  const replayedReverse = await processor.onPaymentRefunded({
    orderId, refundKind: 'full', operationId: 'ch_1_full', refundEvidenceRef: 'refund:ch_1_full', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(replayedReverse.action, 'already_reversed');
  assert.equal(bridge.stats().reversals, 1);

  // 7. Subscription order is untouched on both capture and full refund
  assert.equal((await processor.onPaymentSucceeded({ orderId: subOrderId, captureEvidenceRef: 'capture:sub', occurredAt: fixedNow.toISOString() })).action, 'skipped_ineligible_order');
  assert.equal((await processor.onPaymentRefunded({ orderId: subOrderId, refundKind: 'full', operationId: 'ch_sub', refundEvidenceRef: 'refund:ch_sub', occurredAt: fixedNow.toISOString() })).action, 'skipped_ineligible_order');
  assert.equal(bridge.stats().commits, 1);
  assert.equal(bridge.stats().reversals, 1);
});

test('buildContentSecurityPolicy and createApplication reject unsafe CSP tokens, directive injection, and CRLF', () => {
  const invalidSources = [
    'https://js.example.test; frame-ancestors *',
    "'unsafe-inline'",
    "'unsafe-eval'",
    '*',
    'http://evil.example.test',
    'data:',
    'https://js.example.test\r\nX-Evil: 1',
    'https://js.example.test\nX-Evil: 1',
    'https://js.example.test:70000',
    '',
    'https://*.com',
  ];
  for (const bad of invalidSources) {
    assert.throws(
      () => buildContentSecurityPolicy({ scriptSrc: [bad], frameSrc: [], connectSrc: [], imgSrc: [] }),
      /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
      `expected rejection for ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => buildContentSecurityPolicy({ styleSrc: [bad] }),
      /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
      `expected styleSrc rejection for ${JSON.stringify(bad)}`,
    );
    assert.throws(
      () => buildContentSecurityPolicy({ childSrc: [bad] }),
      /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
      `expected childSrc rejection for ${JSON.stringify(bad)}`,
    );
  }
  assert.throws(
    () => createApplication({ ...pendingBindings(), paymentElement: { modulePath: '/assets/card.js', csp: { scriptSrc: ["'unsafe-eval'"] } } }),
    /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
  );
  const malformedSources = { host: 'https://js.gateway.example' } as unknown as string[];
  assert.throws(
    () => createApplication({ ...pendingBindings(), paymentElement: { modulePath: '/assets/card.js', csp: { scriptSrc: malformedSources } } }),
    /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
  );
  for (const modulePath of ['//example.test/card.js', 'https://example.test/card.js', '/assets/../card.js',
    '/api/payment-element.js', '/assets/fixture-payment-element.js']) {
    assert.throws(() => createApplication({ ...pendingBindings(), paymentElement: { modulePath } }),
      /starter_payment_element_module_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
  }
  // Valid wildcard + single-char subdomain HTTPS sources remain accepted.
  const ok = buildContentSecurityPolicy({
    scriptSrc: ['https://js.gateway.example'],
    frameSrc: ['https://hooks.gateway.example'],
    connectSrc: ['https://r.gateway.example', 'https://api.gateway.example:8443'],
    imgSrc: ['https://*.gateway.example'],
  });
  assert.ok(ok.includes("frame-ancestors 'none'; base-uri 'none'; form-action 'self'"));
});

test('a supplied payment rail CSP requires a directives object', () => {
  for (const bad of ['https://js.example.test', null, false, 0, '', []]) {
    assert.throws(
      () => createApplication({ ...pendingBindings(), paymentElement: { modulePath: '/assets/card.js', csp: bad as never } }),
      /starter_csp_source_invalid\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u,
      `expected rejection for ${JSON.stringify(bad)}`,
    );
  }
});

test('checkout.read TOCTOU recheck refuses concurrently revoked or expired tokens while admitting concurrent paid settlement', async () => {
  const config = selectDemoConfiguration();
  const orderId = randomUUID();
  const clientId = randomUUID();
  const rawToken = `rcv_${'a'.repeat(43)}`;
  const makeContext = () => ({
    actor: { customerRef: null, operatorRef: null },
    commandKey: `key-${randomUUID()}`,
    receivedAt: 0,
    config,
    setCookie: () => {},
    accept: async () => {},
  });
  const fakePool = {
    async query(sql: string) {
      if (sql.includes('commerce_orders') && sql.includes('subscription_cycle_id')) {
        return { rows: [{ initial_checkout: true }] };
      }
      return { rows: [] };
    },
  } as unknown as Parameters<typeof composePurchaseCapabilities>[0];
  const noopContacts = {} as Parameters<typeof composePurchaseCapabilities>[1];

  const runCase = async (secondInspect: {
    tokenState: 'active' | 'revoked' | 'expired' | 'order_not_recoverable';
    status: 'pending_payment' | 'paid' | 'cancelled' | 'expired';
  }) => {
    let calls = 0;
    const actions = composePurchaseCapabilities(fakePool, noopContacts, undefined, {
      tokens: {
        issue: async () => randomUUID(),
        validate: async () => null,
        revoke: async () => {},
        inspect: async () => {
          calls += 1;
          return {
            orderId,
            clientId,
            mode: 'one_time',
            cadenceDays: null,
            ...(calls === 1
              ? { tokenState: 'active' as const, status: 'pending_payment' as const }
              : secondInspect),
          };
        },
      } as unknown as Parameters<typeof composePurchaseCapabilities>[3]['tokens'],
      deliver: async () => {},
    });
    const result = await actions['checkout.read']!({ orderRef: orderId, token: rawToken }, makeContext());
    assert.equal(calls, 2, 'expected checkout.read TOCTOU recheck to invoke inspect() twice');
    return result;
  };

  assert.deepEqual(await runCase({ tokenState: 'revoked', status: 'cancelled' }), { ok: false, code: 'starter_recovery_unavailable' });
  assert.deepEqual(await runCase({ tokenState: 'expired', status: 'cancelled' }), { ok: false, code: 'starter_recovery_expired' });
  assert.deepEqual(await runCase({ tokenState: 'expired', status: 'expired' }), { ok: false, code: 'starter_recovery_expired' });
  assert.deepEqual(await runCase({ tokenState: 'order_not_recoverable', status: 'paid' }), {
    ok: true,
    value: { status: 'paid', orderRef: orderId },
  });
});

test('a sale keeps one posting time whatever the host clock says, and waits for a capture that lies ahead', async t => {
  const config = makeUsConfig();
  const captured = '2026-12-01T15:00:00.700Z';
  const snapshot = {
    scope: { adapter: 'fixture', adapterVersion: '1', accountRef: 'acct_test', mode: 'test' as const },
    calculationRef: 'calc_clock', evidenceDigest: 'd'.repeat(64), taxDate: '2026-12-01T14:55:00.000Z', calculatedAt: '2026-12-01T14:55:00.000Z',
    expiresAt: '2026-12-01T16:00:00.000Z', currency: 'USD', payableMinor: 100, reportable: true, lines: [],
  };
  const order = { id: randomUUID(), status: 'paid', currency_code: 'USD', total_amount_minor: 100, tax_calculation_id: randomUUID(),
    subscription_cycle_id: null, metadata: { quoteSnapshot: { quote: { context: { mode: 'one_time', taxEvidenceDigest: snapshot.evidenceDigest } } } } };
  const post = async (clock: string, stepsBack = false) => {
    const requests: unknown[] = [], began = Date.now();
    const running = () => new Date(Date.parse(clock) + (stepsBack ? -1 : 1) * (Date.now() - began));
    const base = createUsTaxLifecycleBridge({ config, now: () => new Date(clock) });
    const taxLifecycle = { ...base, getPostingSnapshot: () => snapshot, reserveCommit: () => undefined,
      taxAdapter: { ...base.taxAdapter, async commit(request: unknown) { requests.push(request); return { kind: 'refused', code: 'tax_adapter_unavailable' }; } } };
    const db = { async query(sql: string) { return { rows: sql.includes('tax_transaction_read') ? [{ row: null }] : [order] }; } };
    await assert.rejects(createTaxTransactionWebhookProcessor({ db, taxLifecycle: taxLifecycle as never, now: running })
      .onPaymentSucceeded({ orderId: order.id, captureEvidenceRef: 'capture:evt', occurredAt: captured }),
    stepsBack || clock < '2026-12-01T14:59' ? /^Error: tax_transaction_posting_not_due$/u : /tax_adapter_unavailable/u);
    return requests;
  };
  const [early] = await post('2026-12-01T14:59:59.400Z'), [late] = await post('2026-12-01T15:50:00.000Z');
  assert.ok(early);
  assert.deepEqual(early, late);
  assert.deepEqual(await post('2026-12-01T14:58:00.000Z'), []);
  assert.deepEqual(await post('2026-12-01T14:59:59.400Z', true), []);
  // A provider that never answers counts as a lost reply after 30 seconds.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = createUsTaxLifecycleBridge({ config }), hanging = { ...base, getPostingSnapshot: () => snapshot, reserveCommit() {},
    taxAdapter: { ...base.taxAdapter, commit: () => new Promise(() => {}) } };
  const waiting = assert.rejects(createTaxTransactionWebhookProcessor({ taxLifecycle: hanging as never, now: () => new Date('2026-12-01T15:00:00.000Z'),
    db: { async query(sql: string) { return { rows: sql.includes('tax_transaction_read') ? [{ row: null }] : [order] }; } } })
    .onPaymentSucceeded({ orderId: order.id, captureEvidenceRef: 'capture:evt', occurredAt: captured }), /^Error: tax_call_timed_out$/u);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(30_000);
  await waiting;
  // A full refund recorded just before the send leaves nothing to post.
  const refunded = { async query(sql: string) { return { rows: sql.includes('tax_transaction_read') ? [{ row: null }] : [{ ...order, status: 'refunded' }] }; } };
  assert.deepEqual(await createTaxTransactionWebhookProcessor({ db: refunded, taxLifecycle: hanging as never })
    .onPaymentSucceeded({ orderId: order.id, captureEvidenceRef: 'capture:evt', occurredAt: captured }), { action: 'skipped_refunded_order' });
  // So does one that is recorded while the sale waits for its posting time.
  t.mock.timers.reset();
  let status = 'paid', sent = 0;
  const meanwhile = { async query(sql: string) { return { rows: sql.includes('tax_transaction_read') ? [{ row: null }] : [{ ...order, status }] }; } };
  const began = Date.now(), waits = { ...hanging, taxAdapter: { ...base.taxAdapter, async commit() { sent += 1; throw new Error('sent'); } } };
  setTimeout(() => { status = 'refunded'; }, 100);
  assert.deepEqual(await createTaxTransactionWebhookProcessor({ db: meanwhile, taxLifecycle: waits as never,
    now: () => new Date(Date.parse('2026-12-01T14:59:59.400Z') + Date.now() - began) })
    .onPaymentSucceeded({ orderId: order.id, captureEvidenceRef: 'capture:evt', occurredAt: captured }), { action: 'skipped_refunded_order' });
  assert.equal(sent, 0);
});

test('mixed card webhooks retain posted IDs and wait for an explicit allocation even at the full charge total', async () => {
  const config = makeUsConfig();
  const now = new Date('2026-12-01T15:00:00.000Z');
  const bridge = createUsTaxLifecycleBridge({ config, now: () => now });
  const orderId = randomUUID(), taxCalculationId = randomUUID();
  const taxPostingSnapshot = {
    scope: bridge.marketPack.scope, calculationRef: 'tax_calc_1', evidenceDigest: 'a'.repeat(64),
    taxDate: '2026-12-01T14:59:00.000Z', calculatedAt: '2026-12-01T14:59:00.000Z', expiresAt: '2026-12-01T16:00:00.000Z',
    currency: 'USD', payableMinor: 214, reportable: true, shipping: null,
    lines: ['today', 'cycle'].map(lineKey => ({ lineKey, originalPositionRef: lineKey, taxClass: 'standard', netMinor: 100, taxMinor: 7 })),
  };
  const order = {
    id: orderId, status: 'paid', currency_code: 'USD', total_amount_minor: 214, tax_calculation_id: taxCalculationId,
    subscription_cycle_id: null, metadata: { quoteSnapshot: { quote: {
      taxTotal: { amountMinor: 14, currency: 'USD' },
      context: { mode: 'subscription', taxCalculationId, taxPostingSnapshot, paymentChannel: referenceCardProvider,
        purchaseSelection: { lines: [{ mode: 'one_time' }, { mode: 'subscription' }] } },
    } } },
  };
  let positions: unknown;
  const db = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('FROM public.commerce_orders')) return { rows: [order] };
      if (sql.includes('tax_transaction_read')) return { rows: [{ row: null }] };
      if (sql.includes('tax_transaction_commit_positions')) {
        positions = JSON.parse(String(values?.[4]));
        return { rows: [{ row: { status: 'committed' } }] };
      }
      throw new Error('unexpected_refund_write');
    },
  };
  const processor = createTaxTransactionWebhookProcessor({ db, taxLifecycle: bridge, includeSubscriptions: true, now: () => now });
  await processor.onPaymentSucceeded({ orderId, captureEvidenceRef: 'capture:1', occurredAt: now.toISOString() });
  assert.deepEqual(positions, [
    { originalPositionRef: 'today', postedPositionRef: 'tax_line_1_0' },
    { originalPositionRef: 'cycle', postedPositionRef: 'tax_line_1_1' },
  ]);
  assert.equal((await processor.onPaymentRefunded({
    orderId, refundKind: 'full', operationId: 'charge', refundEvidenceRef: 'ref', occurredAt: now.toISOString(),
  })).action, 'awaiting_refund_positions');
  const command = { orderId, idempotencyKey: randomUUID(), providerEventId: 'evt', target: { kind: 'remaining' as const } };
  await assert.rejects(reconcileStripeOrderRefund({ db, command, taxLifecycle: bridge }), /tax_transaction_increment_unsupported/);
  const fullOnly = createUsTaxLifecycleBridge({ config, adapter: bridge.taxAdapter });
  await assert.rejects(reconcileStripeOrderRefund({ db, command, taxLifecycle: fullOnly }), /tax_transaction_increment_unsupported/);
  assert.deepEqual(bridge.stats(), { commits: 1, reversals: 0 });
});

test('a reversal that never reached the tax provider is looked up, then sent again under the same reference', async () => {
  const config = makeUsConfig();
  const { marketPack: local } = createUsTaxLifecycleBridge({ config });
  const scope = { adapter: 'stripeTax', adapterVersion: '1', accountRef: 'acct_test', mode: 'test' as const };
  const marketPack = { ...local, scope };
  const orderId = randomUUID(), taxCalculationId = randomUUID(), refundId = randomUUID(), evidenceId = randomUUID();
  const taxDate = '2026-12-01T14:59:00.000Z', seconds = Date.parse(taxDate) / 1000;
  const taxPostingSnapshot = {
    scope, calculationRef: 'taxcalc_1', evidenceDigest: 'a'.repeat(64), taxDate, calculatedAt: taxDate, expiresAt: '2026-12-01T16:00:00.000Z',
    currency: 'USD', payableMinor: 214, reportable: true, shipping: null,
    lines: ['today', 'cycle'].map(lineKey => ({ lineKey, originalPositionRef: lineKey, taxClass: 'standard', netMinor: 100, taxMinor: 7 })),
  };
  const order = {
    id: orderId, status: 'paid', currency_code: 'USD', total_amount_minor: 214, tax_calculation_id: taxCalculationId,
    subscription_cycle_id: null, metadata: { quoteSnapshot: { quote: {
      taxTotal: { amountMinor: 14, currency: 'USD' },
      context: { mode: 'subscription', taxCalculationId, taxPostingSnapshot, paymentChannel: referenceCardProvider,
        purchaseSelection: { lines: [{ mode: 'one_time' }, { mode: 'subscription' }] } },
    } } },
  };
  let pending = false, posted: string | null = null;
  const db = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('FROM public.commerce_orders')) return { rows: [order] };
      if (sql.includes('payment_order_refund(')) return { rows: [{ result: { id: refundId, status: 'settled', amountMinor: 107, fromMinor: 0,
        currency: 'USD', dispatch: false, providerPaymentRef: 'pi_1', replayed: true, evidenceId, positions: [{ sourceOrdinal: 1, lineKey: 'today',
          quantity: 1, amountMinor: 107, vatRateBps: 0, netDeltaMinor: -100, taxDeltaMinor: -7, originalPositionRef: 'today' }] } }] };
      if (!sql.includes('tax_transaction_refund_increment')) throw new Error('unexpected_query');
      if (posted) return { rows: [{ step: { action: 'posted' } }] };
      if (!values?.[2]) return { rows: [{ step: { action: 'prepare', originalRef: 'tax_sale', prior: [],
        positions: ['today', 'cycle'].map(ref => ({ originalPositionRef: ref, postedPositionRef: 'tax_li_' + ref })) } }] };
      if (values[3]) { posted = String(values[3]); return { rows: [{ step: { action: 'posted' } }] }; }
      const action = pending ? 'recover' : 'apply';
      pending = true;
      return { rows: [{ step: { action } }] };
    },
  };
  const reservations = new Map<string, unknown>(), sends: string[] = [];
  let down = true;
  type Options = Parameters<typeof composeProviderTaxClient>[0];
  const taxAdapter = composeProviderTaxClient({
    installationRef: 'store', marketPack, now: () => new Date(),
    effects: { accepted: () => undefined, commit: () => undefined, findTransactionIdByReference: () => undefined,
      reverse: (ref: string) => reservations.get(ref) },
    client: { scope: { accountRef: scope.accountRef, mode: scope.mode }, calculations: {}, registrations: {}, transactions: {
      async createReversal(wire: { reference: string; metadata: unknown; line_items: { amount: number; amount_tax: number; reference: string; original_line_item: string }[] },
        { idempotencyKey }: { idempotencyKey: string }) {
        sends.push(JSON.stringify([idempotencyKey, wire]));
        if (down) throw new Error('ECONNREFUSED');
        return { id: 'tax_reversal', object: 'tax.transaction', livemode: false, type: 'reversal', reference: wire.reference, metadata: wire.metadata,
          currency: 'usd', posted_at: seconds, tax_date: seconds, created: seconds, reversal: { original_transaction: 'tax_sale' }, shipping_cost: null,
          line_items: { object: 'list', has_more: false, url: '/v1/tax/transactions/tax_reversal/line_items',
            data: wire.line_items.map(({ original_line_item, ...item }, index) => ({ ...item, id: 'tax_li_reversal_' + index, object: 'tax.transaction_line_item',
              livemode: false, type: 'reversal', quantity: 1, tax_behavior: 'exclusive', tax_code: marketPack.taxCodes.standard, reversal: { original_line_item } })) } };
      },
    } },
  } as unknown as Options);
  const command = { orderId, idempotencyKey: randomUUID(), providerEventId: 'evt', target: { kind: 'remaining' as const } };
  const correct = () => reconcileStripeOrderRefund({ db, command, taxLifecycle: { marketPack, taxAdapter,
    reserveReverse: (request, original, before) => {
      const { refundEvidenceRef } = request;
      reservations.set(request.reversalRef, { refundEvidenceRef, original, send: { kind: 'ready', before },
        requestDigest: makeReportingDigest({ operation: 'reverse', request, refundEvidenceRef, original }) });
    } } });
  await assert.rejects(correct(), /tax_transaction_reverse_unconfirmed/);
  await assert.rejects(correct(), /tax_transaction_reverse_unconfirmed/);
  assert.equal(posted, null);
  down = false;
  await correct();
  await correct();
  assert.equal(posted, 'tax_reversal');
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends).size, 1);
});

test('tax transaction commit and full-refund reversal succeed across brand-new empty bridges via persisted posting snapshot', async () => {
  const fixedNow = new Date('2026-12-01T15:00:00.000Z');
  const config = makeUsConfig();
  const firstProduct = config.offer.products[0]!;
  const quoteBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const quoteReq = makeTaxQuoteRequest(`quote-cross-${randomUUID()}`, {
    scope: quoteBridge.marketPack.scope,
    market: 'US',
    currency: 'USD',
    purpose: 'final',
    taxDate: '2026-12-01T14:55:00.000Z',
    shipFromRef: config.purchase.taxExclusive!.shipFromRef,
    policyRevision: config.purchase.taxExclusive!.policyRevision,
    classMapRevision: config.purchase.taxExclusive!.classMapRevision,
    destination: {
      snapshotRef: randomUUID(),
      digest: 'b'.repeat(64),
      policyRevision: config.purchase.taxExclusive!.policyRevision,
      address: { line1: '1 Market St', city: 'San Francisco', postalCode: '94105', countryCode: 'US', subdivisionCode: 'CA' },
    },
    money: {
      amountBasis: 'exclusive',
      sources: [{ lineKey: 'line-1', sourceOrdinal: 1, quantity: 1, unitBasisMinor: 3900 }],
      delivery: [{ bucketKey: 'shipping-1', deliveryKind: 'shipping', amountMinor: 500 }],
      adjustments: [],
      fees: [],
    },
    lines: [{ lineKey: 'line-1', sku: firstProduct.sku, mode: 'one_time', taxClass: 'standard', assignmentRef: `assign:sku:${firstProduct.sku}` }],
    delivery: [{
      bucketKey: 'shipping-1',
      carrierRef: 'carrier-us',
      serviceRef: 'ground',
      cost: { ref: 'cost:ground', currency: 'USD', amountMinor: 500 },
      separatelyStated: true,
      taxClass: 'shipping',
      assignmentRef: 'assign:shipping:ground',
    }],
    required: [
      { target: { kind: 'line', key: 'line-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
      { target: { kind: 'delivery', key: 'shipping-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
    ],
    coverage: {
      schemaVersion: 1,
      accountRef: config.purchase.taxExclusive!.accountRef,
      revision: 'us-ny-ca-v1',
      declarations: [{
        jurisdiction: 'US-CA',
        taxKind: 'sales_tax',
        status: 'registered',
        effective: { from: '2020-01-01T00:00:00.000Z' },
        actorRef: 'starter-installer',
        recordedAt: '2026-12-01T14:00:00.000Z',
      }],
    },
  });
  const quoted = await quoteBridge.taxAdapter.quote(quoteReq);
  assert.equal(quoted.kind, 'final');
  const accepted = quoteBridge.getAcceptedByEvidenceDigest(quoted.evidenceDigest);
  assert.ok(accepted);
  const postingSnapshot = buildTaxPostingSnapshot(accepted);
  const taxTotalOf = (snapshot: typeof postingSnapshot) => ({
    amountMinor: snapshot.lines.reduce((sum, line) => sum + line.taxMinor, 0) + (snapshot.shipping?.taxMinor ?? 0),
    currency: snapshot.currency,
  });

  const checkoutOrderId = randomUUID();
  const renewalOrderId = randomUUID();
  const taxCalcUuid = randomUUID();
  const storeSealDigest = 'a'.repeat(64);
  const txRows = new Map<string, TaxTransactionRecord>();
  const salePositions = new Map<string, { originalPositionRef: string; postedPositionRef: string }[]>();

  const mockDb = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes('tax_transaction_record_pending')) {
        const oid = String(params?.[0]);
        const calcId = params?.[1] ? String(params[1]) : null;
        const created: TaxTransactionRecord = {
          id: randomUUID(), orderId: oid, taxCalculationId: calcId, status: 'pending',
          providerTransactionRef: null, providerReversalRef: null, committedAt: null, reversedAt: null, replayed: false,
        };
        txRows.set(oid, created);
        return { rows: [{ row: created }] };
      }
      if (sql.includes('tax_transaction_read')) {
        return { rows: [{ row: txRows.get(String(params?.[0])) ?? null }] };
      }
      if (sql.includes('tax_transaction_commit')) {
        const oid = String(params?.[0]);
        const existing = txRows.get(oid);
        const updated: TaxTransactionRecord = {
          id: existing?.id ?? randomUUID(), orderId: oid, taxCalculationId: existing?.taxCalculationId ?? String(params?.[3]),
          status: 'committed', providerTransactionRef: String(params?.[1]), providerReversalRef: null,
          committedAt: String(params?.[2]), reversedAt: null, replayed: false,
        };
        txRows.set(oid, updated);
        return { rows: [{ row: updated }] };
      }
      if (sql.includes('tax_transaction_reverse')) {
        const oid = String(params?.[0]);
        const existing = txRows.get(oid)!;
        const updated: TaxTransactionRecord = {
          ...existing, status: 'reversed', providerReversalRef: String(params?.[1]), reversedAt: String(params?.[2]), replayed: false,
        };
        txRows.set(oid, updated);
        return { rows: [{ row: updated }] };
      }
      if (sql.includes('FROM public.commerce_orders')) {
        const oid = String(params?.[0]);
        if (oid === checkoutOrderId) {
          return {
            rows: [{
              id: checkoutOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: quoted.money.payableMinor,
              tax_calculation_id: taxCalcUuid, subscription_cycle_id: null,
              metadata: {
                ...(salePositions.has(oid) ? { taxSalePositions: salePositions.get(oid) } : {}),
                quoteSnapshot: {
                  quote: {
                    taxTotal: taxTotalOf(postingSnapshot),
                    context: {
                      mode: 'one_time',
                      taxCalculationId: taxCalcUuid,
                      taxEvidenceDigest: storeSealDigest,
                      taxPostingSnapshot: postingSnapshot,
                    },
                  },
                },
              },
            }],
          };
        }
        if (oid === renewalOrderId) {
          return {
            rows: [{
              id: renewalOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: quoted.money.payableMinor,
              tax_calculation_id: taxCalcUuid, subscription_cycle_id: randomUUID(),
              metadata: {
                renewalIdentityKey: `renewal:${renewalOrderId}`,
                cycleSnapshot: {
                  pricingSnapshot: {
                    taxEvidenceDigest: quoted.evidenceDigest,
                    taxPostingSnapshot: postingSnapshot,
                  },
                },
              },
            }],
          };
        }
        return { rows: [] };
      }
      if (sql.includes('taxSalePositions')) { salePositions.set(String(params?.[0]), JSON.parse(String(params?.[1]))); return { rows: [] }; }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // Commit checkout order on a brand-new empty bridge.
  await recordPendingTaxTransaction(mockDb, checkoutOrderId, taxCalcUuid);
  const commitBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const commitProcessor = createTaxTransactionWebhookProcessor({ db: mockDb, taxLifecycle: commitBridge, now: () => fixedNow });
  const committed = await commitProcessor.onPaymentSucceeded({
    orderId: checkoutOrderId, captureEvidenceRef: 'capture:cross_1', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(committed.action, 'committed');
  assert.equal(txRows.get(checkoutOrderId)?.status, 'committed');
  assert.equal(commitBridge.stats().commits, 1);

  // Reverse checkout order on a second brand-new empty bridge.
  const reverseBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const reverseProcessor = createTaxTransactionWebhookProcessor({ db: mockDb, taxLifecycle: reverseBridge, now: () => fixedNow });
  const reversed = await reverseProcessor.onPaymentRefunded({
    orderId: checkoutOrderId, refundKind: 'full', operationId: 'ch_cross_full',
    refundEvidenceRef: 'refund:ch_cross_full', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(reversed.action, 'reversed');
  assert.equal(txRows.get(checkoutOrderId)?.status, 'reversed');
  assert.equal(reverseBridge.stats().reversals, 1);
  // The refund names the lines that the provider posted, although this process never saw that posting.
  const posted = salePositions.get(checkoutOrderId)!;
  assert.ok(posted.length > 0);
  assert.deepEqual(reverseBridge.getCommitted(checkoutOrderId)?.units.map(({ originalPositionRef, postedPositionRef }) =>
    ({ originalPositionRef, postedPositionRef })).sort((x, y) => x.originalPositionRef.localeCompare(y.originalPositionRef)),
  posted.map(({ originalPositionRef, postedPositionRef }) => ({ originalPositionRef, postedPositionRef }))
    .sort((x, y) => x.originalPositionRef.localeCompare(y.originalPositionRef)));

  // Commit renewal order (snapshot stored under cycleSnapshot.pricingSnapshot) on a third brand-new empty bridge.
  await recordPendingTaxTransaction(mockDb, renewalOrderId, taxCalcUuid);
  const renewalCommitBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const renewalProcessor = createTaxTransactionWebhookProcessor({
    db: mockDb, taxLifecycle: renewalCommitBridge, includeSubscriptions: true, now: () => fixedNow,
  });
  const renewalCommitted = await renewalProcessor.onPaymentSucceeded({
    orderId: renewalOrderId, captureEvidenceRef: 'capture:renewal_1', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(renewalCommitted.action, 'committed');
  assert.equal(txRows.get(renewalOrderId)?.status, 'committed');
  assert.equal(renewalCommitBridge.stats().commits, 1);

  // Zero-tax full refund across a fresh bridge normalizes 0 deltas without emitting -0.
  const zeroTaxOrderId = randomUUID();
  const zeroTaxCalcUuid = randomUUID();
  const zeroLinesNet = postingSnapshot.lines.reduce((sum, line) => sum + line.netMinor, 0);
  const zeroPostingSnapshot = {
    ...postingSnapshot,
    netMinor: zeroLinesNet,
    taxMinor: 0,
    payableMinor: zeroLinesNet,
    lines: postingSnapshot.lines.map(line => ({ ...line, taxMinor: 0 })),
    shipping: postingSnapshot.shipping ? { ...postingSnapshot.shipping, netMinor: 0, taxMinor: 0 } : null,
  };
  const zeroMockDb = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('FROM public.commerce_orders')) {
        return {
          rows: [{
            id: zeroTaxOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: zeroPostingSnapshot.payableMinor,
            tax_calculation_id: zeroTaxCalcUuid, subscription_cycle_id: null,
            metadata: { quoteSnapshot: { quote: {
              taxTotal: taxTotalOf(zeroPostingSnapshot),
              context: { taxCalculationId: zeroTaxCalcUuid, taxPostingSnapshot: zeroPostingSnapshot },
            } } },
          }],
        };
      }
      return mockDb.query(sql, values);
    },
  };
  await recordPendingTaxTransaction(zeroMockDb, zeroTaxOrderId, zeroTaxCalcUuid);
  const zeroCommitBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const zeroCommitProc = createTaxTransactionWebhookProcessor({ db: zeroMockDb, taxLifecycle: zeroCommitBridge, now: () => fixedNow });
  const zeroCommitted = await zeroCommitProc.onPaymentSucceeded({
    orderId: zeroTaxOrderId, captureEvidenceRef: 'capture:zero_1', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(zeroCommitted.action, 'committed');
  const zeroRevBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const zeroRevProc = createTaxTransactionWebhookProcessor({ db: zeroMockDb, taxLifecycle: zeroRevBridge, now: () => fixedNow });
  const zeroReversed = await zeroRevProc.onPaymentRefunded({
    orderId: zeroTaxOrderId, refundKind: 'full', operationId: 'ch_zero_full',
    refundEvidenceRef: 'refund:ch_zero_full', occurredAt: fixedNow.toISOString(),
  });
  assert.equal(zeroReversed.action, 'reversed');
  assert.equal(zeroRevBridge.stats().reversals, 1);

  // A persisted snapshot that does not belong to its order is never hydrated or committed.
  assert.ok(postingSnapshot.shipping, 'expected a shipping position in the posting snapshot');
  const otherCalculationRef = `${postingSnapshot.calculationRef}-other`;
  const unboundOrders: Array<[string, { taxCalculationId?: string; taxTotal?: unknown; snapshot?: unknown; cycleDigest?: string }]> = [
    ['quote calculation id', { taxCalculationId: randomUUID() }],
    ['calculation reference', { snapshot: { ...postingSnapshot, calculationRef: otherCalculationRef } }],
    ['shipping position of another calculation', { snapshot: {
      ...postingSnapshot, shipping: { ...postingSnapshot.shipping, originalPositionRef: `shipping:${otherCalculationRef}` },
    } }],
    ['quote tax total', { taxTotal: { ...taxTotalOf(postingSnapshot), amountMinor: taxTotalOf(postingSnapshot).amountMinor + 1 } }],
    ['position sum', { snapshot: {
      ...postingSnapshot, lines: postingSnapshot.lines.map((line, index) => index === 0 ? { ...line, netMinor: line.netMinor + 1 } : line),
    } }],
    ['renewal evidence digest', { cycleDigest: 'c'.repeat(64) }],
  ];
  for (const [label, patch] of unboundOrders) {
    const unboundOrderId = randomUUID();
    const unboundDb = {
      async query(sql: string, values?: unknown[]) {
        if (sql.includes('FROM public.commerce_orders')) {
          const snapshot = patch.snapshot ?? postingSnapshot;
          const metadata = patch.cycleDigest
            ? { cycleSnapshot: { pricingSnapshot: { taxEvidenceDigest: patch.cycleDigest, taxPostingSnapshot: snapshot } } }
            : { quoteSnapshot: { quote: {
              taxTotal: patch.taxTotal ?? taxTotalOf(postingSnapshot),
              context: { mode: 'one_time', taxCalculationId: patch.taxCalculationId ?? taxCalcUuid, taxEvidenceDigest: storeSealDigest, taxPostingSnapshot: snapshot },
            } } };
          return { rows: [{
            id: unboundOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: quoted.money.payableMinor,
            tax_calculation_id: taxCalcUuid, subscription_cycle_id: patch.cycleDigest ? randomUUID() : null, metadata,
          }] };
        }
        return mockDb.query(sql, values);
      },
    };
    await recordPendingTaxTransaction(unboundDb, unboundOrderId, taxCalcUuid);
    const unboundBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
    const unboundProcessor = createTaxTransactionWebhookProcessor({
      db: unboundDb, taxLifecycle: unboundBridge, includeSubscriptions: true, now: () => fixedNow,
    });
    await assert.rejects(
      unboundProcessor.onPaymentSucceeded({ orderId: unboundOrderId, captureEvidenceRef: `capture:${label}`, occurredAt: fixedNow.toISOString() }),
      /tax_transaction_accepted_quote_missing/,
      label,
    );
    assert.equal(unboundBridge.stats().commits, 0, label);
    assert.equal(txRows.get(unboundOrderId)?.status, 'pending', label);
  }

  // A non-reportable snapshot whose payable carries a fee outside its positions is still skipped, not refused.
  const feeOrderId = randomUUID();
  const feeSnapshot = { ...postingSnapshot, reportable: false, payableMinor: postingSnapshot.payableMinor + 150 };
  const feeDb = {
    async query(sql: string, values?: unknown[]) {
      if (sql.includes('FROM public.commerce_orders')) {
        return { rows: [{
          id: feeOrderId, status: 'paid', currency_code: 'USD', total_amount_minor: feeSnapshot.payableMinor,
          tax_calculation_id: taxCalcUuid, subscription_cycle_id: null,
          metadata: { quoteSnapshot: { quote: {
            taxTotal: taxTotalOf(postingSnapshot),
            context: { mode: 'one_time', taxCalculationId: taxCalcUuid, taxEvidenceDigest: storeSealDigest, taxPostingSnapshot: feeSnapshot },
          } } },
        }] };
      }
      return mockDb.query(sql, values);
    },
  };
  await recordPendingTaxTransaction(feeDb, feeOrderId, taxCalcUuid);
  const feeBridge = createUsTaxLifecycleBridge({ config, ratesBps: { NY: 888, CA: 725 }, now: () => fixedNow });
  const feeProcessor = createTaxTransactionWebhookProcessor({ db: feeDb, taxLifecycle: feeBridge, includeSubscriptions: true, now: () => fixedNow });
  const feeResult = await feeProcessor.onPaymentSucceeded({ orderId: feeOrderId, captureEvidenceRef: 'capture:fee', occurredAt: fixedNow.toISOString() });
  assert.equal(feeResult.action, 'skipped_non_reportable');
  assert.equal(feeBridge.stats().commits, 0);
});

test('native quote diagnostics stay in the mounted sink and never leak adapter input', async () => {
  const { ExclusiveQuoteRefusal } = await import('../host/us-exclusive-tax.ts');
  const { quoteDiagnostic, quoteFailure } = await import('../host/quote-composition.ts');
  const reference = 'a'.repeat(48);
  const mismatch = new ExclusiveQuoteRefusal('money_tax_evidence_mismatch', '/verifiedMoney', reference);
  assert.equal(quoteFailure(mismatch), 'starter_quote_unavailable');
  assert.deepEqual(quoteDiagnostic(mismatch, 'offer'), { reference, field: '/verifiedMoney',
    stage: 'offer', reason: 'money_tax_evidence_mismatch', action: 'inspect_evidence' });
  assert.equal(quoteDiagnostic(new Error('tax_claim_pending'), 'offer').action, 'wait_for_original');
  assert.equal(quoteDiagnostic(new Error('host_binding_required'), 'offer').action, 'configure_host');
  assert.equal(quoteDiagnostic(new Error('acquisition_terms_changed'), 'draft_review').action, 'requote');
  assert.equal(quoteDiagnostic(new Error('acquisition_terms_changed'), 'checkout').action, 'reconcile_order');
  const unknown = quoteDiagnostic(new ExclusiveQuoteRefusal('buyer@example.org', '/buyer@example.org', 'buyer@example.org'), 'offer');
  assert.equal(unknown.action, 'escalate');
  assert.ok(!JSON.stringify(unknown).includes('buyer'));
  const disguised = (value: string) => ({ toString: () => value, detail: 'buyer@example.org' });
  const malformed = quoteDiagnostic(Object.assign(new ExclusiveQuoteRefusal('cart_invalid', '/claim', disguised(reference) as unknown as string), {
    message: disguised('cart_invalid'),
  }), 'offer');
  assert.equal(malformed.reason, 'unknown');
  assert.equal(malformed.action, 'escalate');
  assert.match(malformed.reference, /^[a-f0-9-]{36}$/);
  assert.ok(!JSON.stringify(malformed).includes('buyer'));
  const config = selectDemoConfiguration();
  const events: unknown[] = [];
  type Args = Parameters<typeof composePurchaseCapabilities>;
  const mount = (sink?: NonNullable<Args[4]>['onQuoteDiagnostic']) =>
    composePurchaseCapabilities({} as Args[0], {} as Args[1], undefined, {} as Args[3], sink ? { onQuoteDiagnostic: sink } : {});
  const context = { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'secret', setCookie() {}, async accept() {} };
  const request = (actions: ReturnType<typeof mount>) => actions['offer.validate']!({ cart: null }, context);
  const result = await request(mount(event => { events.push(event); throw new Error('offline'); }));
  assert.deepEqual(result, await request(mount()));
  assert.equal(events.length, 1);
  assert.ok(!JSON.stringify(events).includes('secret'));
  assert.equal((events[0] as ReturnType<typeof quoteDiagnostic>).action, 'correct_input');
});

test('createUsTaxLifecycleBridge evicts least-recently-used entries at maxCacheEntries and rate-limits offer.validate', async () => {
  const usConfig = makeUsConfig();
  const firstProduct = usConfig.offer.products[0]!;
  const bridge = createUsTaxLifecycleBridge({ config: usConfig, maxCacheEntries: 2, now: () => new Date('2024-12-01T14:55:00.000Z') });
  for (const key of ['eval-1', 'eval-2', 'eval-3']) {
    const req = makeTaxQuoteRequest(key, {
      scope: bridge.marketPack.scope,
      market: 'US',
      currency: 'USD',
      purpose: 'final',
      taxDate: '2024-12-01T14:55:00.000Z',
      shipFromRef: usConfig.purchase.taxExclusive!.shipFromRef,
      policyRevision: usConfig.purchase.taxExclusive!.policyRevision,
      classMapRevision: usConfig.purchase.taxExclusive!.classMapRevision,
      destination: {
        snapshotRef: randomUUID(),
        digest: 'a'.repeat(64),
        policyRevision: usConfig.purchase.taxExclusive!.policyRevision,
        address: { line1: '1 Market St', city: 'San Francisco', postalCode: '94105', countryCode: 'US', subdivisionCode: 'CA' },
      },
      money: {
        amountBasis: 'exclusive',
        sources: [{ lineKey: 'line-1', sourceOrdinal: 1, quantity: 1, unitBasisMinor: 3900 }],
        delivery: [{ bucketKey: 'shipping-1', deliveryKind: 'shipping', amountMinor: 500 }],
        adjustments: [],
        fees: [],
      },
      lines: [{ lineKey: 'line-1', sku: firstProduct.sku, mode: 'one_time', taxClass: 'standard', assignmentRef: `assign:sku:${firstProduct.sku}` }],
      delivery: [{
        bucketKey: 'shipping-1',
        carrierRef: 'carrier-us',
        serviceRef: 'ground',
        cost: { ref: 'cost:ground', currency: 'USD', amountMinor: 500 },
        separatelyStated: true,
        taxClass: 'shipping',
        assignmentRef: 'assign:shipping:ground',
      }],
      required: [
        { target: { kind: 'line', key: 'line-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
        { target: { kind: 'delivery', key: 'shipping-1' }, jurisdiction: 'US-CA', taxKind: 'sales_tax', level: 'state', sourcing: 'destination' },
      ],
      coverage: {
        schemaVersion: 1,
        accountRef: usConfig.purchase.taxExclusive!.accountRef,
        revision: 'us-ny-ca-v1',
        declarations: [{
          jurisdiction: 'US-CA',
          taxKind: 'sales_tax',
          status: 'registered',
          effective: { from: '2020-01-01T00:00:00.000Z' },
          actorRef: 'starter-installer',
          recordedAt: '2024-12-01T14:00:00.000Z',
        }],
      },
    });
    const res = await bridge.taxAdapter.quote(req);
    assert.equal(res.kind, 'final');
    bridge.linkCalculationId(`calc-${key}`, key);
  }
  assert.equal(bridge.getAcceptedByCalculationId('calc-eval-1'), undefined);
  assert.ok(bridge.getAcceptedByCalculationId('calc-eval-2'));
  assert.ok(bridge.getAcceptedByCalculationId('calc-eval-3'));

  const exclusive = makeUsConfig();
  exclusive.purchase.attemptLimits = { ...exclusive.purchase.attemptLimits, maxPerRequester: 1, maxEntries: 256 };
  const actions = composePurchaseCapabilities({} as never, {} as never, undefined, {} as never);
  const ctx = { config: exclusive, actor: { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64) }, commandKey: 'k', setCookie() {}, async accept() {} };
  for (let i = 0; i < 60; i++) {
    const res = await actions['offer.validate']!({ cart: null }, ctx);
    assert.notEqual(res.ok ? undefined : res.code, 'starter_attempt_limited');
  }
  const limited = await actions['offer.validate']!({ cart: null }, ctx);
  assert.deepEqual(limited, { ok: false, code: 'starter_attempt_limited' });

  const inclusive = baseConfig();
  inclusive.purchase.attemptLimits = { ...inclusive.purchase.attemptLimits, maxPerRequester: 1, maxEntries: 256 };
  const inclusiveCtx = { config: inclusive, actor: { customerRef: null, operatorRef: null, requesterKey: 'b'.repeat(64) }, commandKey: 'k', setCookie() {}, async accept() {} };
  for (let i = 0; i < 1200; i++) {
    const res = await actions['offer.validate']!({ cart: null }, inclusiveCtx);
    assert.notEqual(res.ok ? undefined : res.code, 'starter_attempt_limited');
  }
  const inclusiveLimited = await actions['offer.validate']!({ cart: null }, inclusiveCtx);
  assert.deepEqual(inclusiveLimited, { ok: false, code: 'starter_attempt_limited' });
});

test('two busy orders hold two connections, and a third fails at once instead of waiting', async () => {
  let open = 0, resume = () => {};
  const settled = new Promise<void>(resolve => { resume = resolve; });
  const pool = { query: async () => ({ rows: [{ tax_calculation_id: 'calculation' }] }), async connect() {
    open += 1;
    return { query: async () => { await settled; return { rows: [{ held: false }] }; }, release: () => { open -= 1; } };
  } };
  const posting = createTaxPosting({ pool: pool as never, taxLifecycle: {} as never, includeSubscriptions: true });
  const refund = (orderId: string) => assert.rejects(posting.refund({ orderId, refundKind: 'full', operationId: orderId,
    refundEvidenceRef: `refund:${orderId}`, occurredAt: '2031-01-01T00:00:00.000Z' }), /^Error: tax_posting_in_progress$/u);
  const busy = [refund('a'), refund('b')];
  await new Promise(resolve => setImmediate(resolve));
  await refund('c');
  assert.equal(open, 2);
  resume();
  await Promise.all(busy);
  await refund('c');
  assert.equal(open, 0);
});
