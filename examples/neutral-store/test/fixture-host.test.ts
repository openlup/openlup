import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { request as playwrightRequest } from '@playwright/test';
import { evaluatePromotionAdjustmentsV2 } from '@openlup/core/promo';
import { ACQUISITION_TERMS_CAPABILITY, commerceQuoteV2Schema } from '@openlup/platform/pricing';
import { localRateTable, makeTaxQuoteRequest, verifyTaxQuoteResult } from '@openlup/platform/tax';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import { GOVERNED_US_CADENCE_DAYS } from '@openlup/platform/subscriptions';
import { toDisplayAmount } from '@openlup/platform/storefront';
import { createFixtureBindings, storefrontFixtureStates, storefrontScenarios } from '@openlup/platform/storefront/testing';
import { createFixtureProofObserver } from '../browser/storefront-proof-kit.ts';
import { dispatchAction } from '../host/bindings.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { createFixtureHost, fixtureObserverAddress, fixtureScenarioAddress, fixtureStateList, readFixtureProof } from '../host/fixture-mode.ts';
import { fixtureQuote, previewCheckoutOptions } from '../host/fixture-quote.ts';
import { actionAdmissionDocs } from '../host/origin-policy.ts';
import { createApplication, type ViteDevSlot } from '../host/server.ts';
import { fixtureBuildInputDigest, fixtureBuildOutputsPresent } from '../host/client-builds.ts';
import { admitApplicationClient } from '../client-unit.mjs';
import { buildDemoSeed } from '../owned/demo-seed.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { assertConfig, parseHostArguments, type StoreConfig } from '../shared/config.ts';
import { configureBox, pick } from '../templates/configure-box.ts';
import { addBundle, addProduct, bundleSlots } from '../shared/cart-draft.ts';
import { emptyCart, parseCheckoutCart, validateCheckoutCart } from '../shared/offer.ts';
import { checkQuoteResponseParity, parseSelectionEntry } from '../shared/selection-entry.ts';
import { range, sellsMode, set } from '../shared/subscription-offer.ts';
import { checkoutCompletionUrl, resolveRoute } from '../shared/routes.ts';
import { checkoutQuoteReview, isOperationValue, operationTypes, type OperationInput, type TypedOperation } from '../shared/operation-types.ts';
import { act } from '../shared/transport.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';
import { demoStorefrontProof, selectDemoConfiguration } from './fixtures/demo-store.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
// These journeys assert exact amounts and routes, so they run the demo store. The tests named "owned" run the store's
// own configuration and proof file. The upgrade test for an old store
// leaves out the ones named "demo journey", because they do not use that store's configuration.
const config = selectDemoConfiguration();
const proof = structuredClone(demoStorefrontProof);
const proofDirectory = mkdtempSync(join(tmpdir(), 'openlup-demo-proof-'));
const demoProofFile = pathToFileURL(join(proofDirectory, 'storefront-proof.json'));
writeFileSync(demoProofFile, JSON.stringify(proof));
after(() => rmSync(proofDirectory, { recursive: true, force: true }));
const useDemoStore = ['--import', new URL('./fixtures/use-demo-store.ts', import.meta.url).href];
const ownedProof = existsSync(new URL('../owned/storefront-proof.json', import.meta.url)) ? await readFixtureProof() : undefined;
const subject = 'buyer@example.test';
const ledger = { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 };
const fixtureArgs = ['--data-mode', 'fixture'];
const fixtureAsset = '/assets/fixture-payment-element.js';

async function start(t: { after(fn: () => Promise<void>): void }, args: string[] = [], date?: number, changeConfig?: (owned: StoreConfig) => void,
  ownedConfiguration?: string) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const origin = `http://127.0.0.1:${address.port}`;
  const clock = date === undefined ? [] : ['--import', 'data:text/javascript,' + encodeURIComponent(`
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [${date}])); }
      static now() { return ${date}; }
    };
  `)];
  const owned = changeConfig === undefined ? [] : ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import { selectConfiguration } from ${JSON.stringify(new URL('../owned/store.config.ts', import.meta.url).href)};
    (${changeConfig.toString()})(selectConfiguration(${JSON.stringify(config.id)}));
  `)];
  const stripOwnedClient = ownedConfiguration === undefined ? [] : ['--import', 'data:text/javascript,' + encodeURIComponent(`
    import fsSync from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { fileURLToPath } from 'node:url';
    const ownedProofFile = fileURLToPath(${JSON.stringify(new URL('../owned/storefront-proof.json', import.meta.url).href)});
    const orig = fsSync.readFileSync;
    fsSync.readFileSync = (...args) => {
      const raw = orig(...args);
      const target = args[0] instanceof URL ? fileURLToPath(args[0]) : Buffer.isBuffer(args[0]) ? args[0].toString('utf8') : args[0];
      if (target !== ownedProofFile) return raw;
      try {
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        const parsed = JSON.parse(text);
        if (parsed?.host && typeof parsed.host === 'object') delete parsed.host.client;
        const stripped = JSON.stringify(parsed);
        return Buffer.isBuffer(raw) ? Buffer.from(stripped) : stripped;
      } catch {
        return raw;
      }
    };
    syncBuiltinESMExports();
  `)];
  const child = spawn(process.execPath,
    [...clock, ...(ownedConfiguration === undefined ? useDemoStore : stripOwnedClient), ...owned, 'host/server.ts',
      '--configuration', ownedConfiguration ?? config.id, '--port', String(address.port), ...args],
    { cwd: root, ...(changeConfig ? { env: {} } : {}) });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  await Promise.race([once(child.stdout, 'data'), closed.then(() => assert.fail(stderr))]);

  // Send an explicit Host through the same loopback socket a local proxy uses.
  const request = (path: string, headers: Record<string, string>, body?: string) => new Promise<Response>((resolve, reject) => {
    const client = httpRequest(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', headers }, message => {
      const receivedHeaders = new Headers();
      for (let index = 0; index < message.rawHeaders.length; index += 2) {
        receivedHeaders.append(message.rawHeaders[index]!, message.rawHeaders[index + 1]!);
      }
      let text = '';
      message.setEncoding('utf8').on('data', chunk => { text += String(chunk); });
      message.on('error', reject);
      message.on('end', () => resolve(new Response(text || null, { status: message.statusCode!, headers: receivedHeaders })));
    });
    client.on('error', reject);
    client.end(body);
  });
  const get = (path: string, cookie?: string, headers: Record<string, string> = {}) =>
    request(path, { ...headers, ...(cookie ? { cookie } : {}) });
  const action = async (operation: string, input: unknown, cookie?: string, key = randomUUID()) => {
    const response = await request(`/api/actions/${operation}`, { origin, 'content-type': 'application/json', 'x-starter-request': '1',
      'idempotency-key': key, ...(cookie ? { cookie } : {}) }, JSON.stringify(input));
    return response.json();
  };
  const open = async (path: string, prior?: string) => {
    const response = await get(path, prior);
    assert.equal(response.status, 303, path);
    assert.equal(response.headers.get('x-openlup-data-mode'), 'fixture');
    assert.match(response.headers.get('x-robots-tag') ?? '', /noindex/u);
    const cookie = response.headers.get('set-cookie')!;
    assert.match(cookie, /^openlup_fixture=[0-9a-f-]+; Path=\/; HttpOnly; SameSite=Lax$/u);
    return { cookie: cookie.split(';')[0]!, target: new URL(response.headers.get('location')!, origin) };
  };
  return { origin, request, get, action, open, async observe(cookie: string, email = subject) {
    const response = await get(`/api/fixtures/observer?subject=${encodeURIComponent(email)}`, cookie);
    assert.equal(response.status, 200);
    return (await response.json()).value;
  } };
}

// Default CLI journeys select fresh fixture sessions on a single listener.
let defaultFixture: ReturnType<typeof start> | undefined;
let closeDefaultFixture: (() => Promise<void>) | undefined;
after(async () => { await closeDefaultFixture?.(); });
function defaultFixtureHost() {
  return defaultFixture ??= start({ after(close) { closeDefaultFixture = close; } }, fixtureArgs);
}

async function runProcessAsync(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: options.env ?? env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', chunk => { stdout += String(chunk); });
  child.stderr?.on('data', chunk => { stderr += String(chunk); });
  const timer = options.timeoutMs
    ? setTimeout(() => { child.kill('SIGKILL'); }, options.timeoutMs)
    : undefined;
  try {
    const [status] = await once(child, 'close') as [number | null];
    return { status, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function purchase(mode: 'one_time' | 'subscription' = 'one_time') {
  const entry = proof.routes?.selectionEntry?.[mode];
  assert.ok(entry, `The proof file needs a selection entry for ${mode}.`);
  const parsed = parseSelectionEntry(config, new URL(entry, 'https://example.test').searchParams);
  assert.equal(parsed.kind, 'read');
  if (parsed.kind !== 'read') throw new Error('test selection is invalid');
  return { cart: parsed.candidate, email: subject, termsAccepted: true, termsRevision: config.legal.revision };
}

test('demo journey: HTTP admission refusals explain the remedy before action dispatch', async t => {
  const host = await defaultFixtureHost();
  const path = '/api/actions/account.read';
  const headers = { origin: host.origin, 'content-type': 'application/json' };
  const marker = { ...headers, 'x-starter-request': '1' };
  const withKey = { ...marker, 'idempotency-key': randomUUID() };
  let sameOriginRefusal: unknown;
  for (const { requestHeaders, body, status, code, repair } of [
    { requestHeaders: { ...withKey, host: 'unconfigured.example.test' }, body: '{}', status: 403,
      code: 'starter_local_host_required', repair: /configured store URL/u },
    { requestHeaders: { ...headers, 'idempotency-key': randomUUID() }, body: '{}', status: 403,
      code: 'starter_same_origin_required', repair: /shared\/transport\.ts/u },
    { requestHeaders: marker, body: '{}', status: 400, code: 'starter_command_identity_required', repair: /Idempotency-Key/u },
    { requestHeaders: withKey, body: '[]', status: 400, code: 'starter_input_invalid', repair: /JSON object/u },
  ]) {
    const response = await host.request(path, requestHeaders as Record<string, string>, body);
    assert.equal(response.status, status);
    const answer = await response.json();
    assert.equal(answer.code, code);
    assert.match(answer.fix, repair);
    assert.match(answer.docs, /\/own-the-client\.md$/u);
    if (code === 'starter_same_origin_required') sameOriginRefusal = answer;
  }
  assert.ok(sameOriginRefusal);
  t.mock.method(globalThis, 'fetch', async () => Response.json(sameOriginRefusal, { status: 403 }));
  assert.deepEqual(await act('account.read', {}, randomUUID()), sameOriginRefusal);
});

describe('fixture host proofs', { concurrency: 4 }, () => {
test('demo journey: default fixture journeys share one listener and open isolated sessions', async () => {
  const first = await defaultFixtureHost();
  const second = await defaultFixtureHost();
  assert.equal(first.origin, second.origin);
  const path = '/api/fixtures/state/browse.default';
  const one = await first.open(path);
  const two = await second.open(path);
  assert.notEqual(one.cookie, two.cookie);
  await second.open(path, two.cookie);
  assert.deepEqual(await first.observe(one.cookie), ledger);
});

test('demo journey: fixture buy-path and account results satisfy the owned-client schemas', async () => {
  const host = await defaultFixtureHost();
  const { cookie } = await host.open('/api/fixtures/state/checkout.declined');
  async function result<K extends TypedOperation>(operation: K, input: unknown, session = cookie) {
    assert.ok(operationTypes[operation].input.safeParse(input).success, operation);
    const answer = await host.action(operation, input, session);
    assert.ok(answer.ok, operation);
    const value: unknown = answer.value;
    assert.ok(isOperationValue(operation, value), operation);
    return value;
  }
  const quoteInput: OperationInput<'offer.validate'> = { cart: purchase().cart };
  const quote = await result('offer.validate', quoteInput);
  const { totalMinor: _dropped, ...incompleteQuote } = quote;
  assert.equal(isOperationValue('offer.validate', incompleteQuote), false);

  const created = await result('checkout.create', { ...purchase(), locale: config.market.defaultLocale,
    configuration: config.id, country: config.market.country, firstName: 'Example', lastName: 'Buyer', phone: '12345',
    line1: '1 Example Lane', city: 'Example', postalCode: '12345',
    expectedTotal: { amountMinor: quote.totalMinor, currency: quote.currency } });
  assert.ok(created.token);
  const reference = { orderRef: created.orderRef, token: created.token };
  await result('checkout.read', reference);
  await result('checkout.payment', { ...reference, action: 'inspect' });
  await result('checkout.recovery', { token: reference.token, action: 'inspect' });

  const address = '/api/fixtures/state/account.signed_in';
  const account = await host.open(address);
  const value = await result('account.read', {}, account.cookie);
  assert.deepEqual(value.renewal?.subscriptions.map(row => row.status), ['active']);
  const product = config.offer.products.find(item => item.permittedPurchaseModes.includes('subscription'))!;
  assert.equal(value.subscriptionEditors[0]?.lines[0]?.sku, product.sku);
  assert.equal(value.subscriptionEditors[0]?.lines[0]?.title, product.name[config.market.defaultLocale]);
  await result('account.read', { saveOfferFor: value.subscriptionEditors[0]!.subscriptionId }, account.cookie);
  assert.equal((await host.action('account.read', {}, cookie)).ok, false);
  for (const [operation, input] of [['auth.request', { email: subject }], ['auth.verify', { token: 'example' }],
    ['auth.callback', { token: 'example' }], ['auth.signOut', {}]] as const) {
    assert.equal((await host.action(operation, input, account.cookie)).ok, false, operation);
  }
  assert.throws(() => parseHostArguments([...fixtureArgs, '--fixture-default-state', 'account.signed_in',
    '--database-url', 'postgresql://starter_runtime@database/neutral_store']), /starter_fixture_credentials_forbidden/u);
});

test('the signed-in fixture account names the missing subscription product', async () => {
  const owned = structuredClone(config);
  for (const product of owned.offer.products) product.permittedPurchaseModes = ['one_time'];
  const state = storefrontFixtureStates.find(({ id }) => id === 'account.signed_in')!;
  const script = createFixtureBindings({ state: state.id, clock: { now: () => state.clock }, identifierSeed: state.seed });
  const { bindings } = fixtureActions(script, randomUUID(), owned, state.clock, false, `state:${state.id}`);
  const result = await bindings.actions['account.read']!({}, { config: owned, commandKey: randomUUID(),
    actor: { customerRef: 'fixture-customer', operatorRef: null } });
  assert.deepEqual(result, { ok: false, code: 'starter_fixture_subscription_product_required',
    fix: 'Use a store configuration with a product that permits subscription purchases.', docs: actionAdmissionDocs });
});

test('demo journey: the offline state list matches the catalogue and its addresses resolve', async () => {
  const command = await runProcessAsync(['lifecycle.mjs', 'preview', '--states', '--json'], {});
  assert.equal(command.status, 0, command.stderr);
  const states: ReturnType<typeof import('../host/fixture-mode.ts').fixtureStateList> = JSON.parse(command.stdout);
  assert.deepEqual(states, storefrontFixtureStates.map(({ clock: _clock, seed: _seed, ...state }) =>
    ({ ...state, address: `/api/fixtures/state/${state.id}` })));
  const host = await defaultFixtureHost();
  for (const { id, address } of states) {
    const response = await host.get(address);
    if (id === 'checkout.tax_added') {
      assert.equal(response.status, 409);
      const { observed, cause, fix, recheck } = await response.json();
      assert.ok([observed, cause, fix, recheck].every(value => typeof value === 'string' && value.length > 0));
    } else {
      assert.equal(response.status, 303, address);
      assert.equal(new URL(response.headers.get('location')!).origin, host.origin);
    }
  }
});

test('every owned proof configuration opens the fixture states and quotes its selection entries', {
  skip: !ownedProof && 'Fixture journeys require the owned proof file.' }, async t => {
  for (const id of ownedProof!.configurations) await t.test(id, async t => {
    const store = selectConfiguration(id);
    const host = await start(t, fixtureArgs, undefined, undefined, id);
    for (const state of storefrontFixtureStates) {
      const response = await host.get(`/api/fixtures/state/${state.id}`);
      const unavailable = state.id === 'checkout.tax_added' ? store.purchase.taxBasis !== 'tax_exclusive'
        : ['cart.disclosures_and_consent', 'cart.sign_in_before_recurring_assent', 'cart.mode_switch_conflict'].includes(state.id)
          && !sellsMode(store, 'subscription');
      assert.equal(response.status, unavailable ? 409 : 303, state.id);
    }
    const { cookie } = await host.open('/');
    for (const entry of Object.values(ownedProof!.routes?.selectionEntry ?? {})) {
      const parsed = parseSelectionEntry(store, new URL(entry, host.origin).searchParams);
      assert.ok(parsed.kind === 'read', entry);
      const quoted = await host.action('offer.validate', { cart: parsed.candidate, email: subject, termsAccepted: true,
        termsRevision: store.legal.revision, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, cookie);
      assert.equal(quoted.ok, true, JSON.stringify(quoted));
      assert.equal(quoted.value.expectedTotal.currency, store.market.currency);
    }
  });
});

/** The demo store with every product limited to one purchase mode, and the proof file that lists only that mode. */
function singleModeStore(mode: 'one_time' | 'subscription') {
  const store = structuredClone(config);
  for (const product of store.offer.products) Object.assign(product, { permittedPurchaseModes: [mode] });
  const { selectionEntry, ...others } = demoStorefrontProof.routes!;
  const directory = mkdtempSync(join(tmpdir(), 'openlup-single-mode-'));
  const file = pathToFileURL(join(directory, 'storefront-proof.json'));
  writeFileSync(file, JSON.stringify({ ...demoStorefrontProof, configurations: [store.id], routes: { ...others, selectionEntry: { [mode]: selectionEntry![mode] } } }));
  return { store, file, remove: () => rmSync(directory, { recursive: true, force: true }) };
}

test('a store that sells one purchase mode opens every fixture scenario it can sell and names why the others are refused', async t => {
  for (const mode of ['subscription', 'one_time'] as const) await t.test(mode, async t => {
    const { store, file, remove } = singleModeStore(mode);
    t.after(remove);
    const server = createApplication(undefined, store, 0, { dataMode: 'fixture', fixture: await createFixtureHost(store, undefined, file) });
    t.after(() => server.close());
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    for (const scenario of storefrontScenarios) {
      const response: Response = await fetch(`http://127.0.0.1:${address.port}/api/fixtures/scenario/${scenario.id}`, { redirect: 'manual' });
      if (mode === 'one_time' && scenario.purchaseMode === 'subscription') {
        assert.equal(response.status, 409, scenario.id);
        const refusal = await response.json();
        assert.equal(refusal.code, 'starter_fixture_selection_entry_required');
        assert.match(refusal.observed, /needs a subscription, and .+ sells none/u);
      } else {
        assert.equal(response.status, 303, scenario.id);
        assert.match(response.headers.get('location')!, new RegExp(`mode=${mode}(?:&|$)`, 'u'), scenario.id);
      }
    }
  });
});

test('a mixed store opens the subscription cart states with its subscription entry and the others with its one-time entry', async t => {
  const host = await start(t, fixtureArgs);
  for (const [state, mode] of [['cart.disclosures_and_consent', 'subscription'], ['cart.sign_in_before_recurring_assent', 'subscription'],
    ['cart.mode_switch_conflict', 'subscription'], ['cart.with_selection', 'one_time']] as const) {
    const response = await fetch(`${host.origin}/api/fixtures/state/${state}`, { redirect: 'manual' });
    assert.equal(response.status, 303, await response.text());
    assert.match(response.headers.get('location') ?? '', new RegExp(`mode=${mode}(?:&|$)`, 'u'), state);
  }
});

test('the preview of a store with delivery alignment lists its configured products', async t => {
  const host = await start(t, fixtureArgs, undefined, owned => { owned.purchase.deliveryAlignment = 'auto_align'; });
  // The buyer pages show no product until this action answers.
  const response = await fetch(`${host.origin}/api/actions/storefront.catalogue`, { method: 'POST',
    headers: { origin: host.origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': randomUUID() }, body: '{}' });
  const answer = await response.json();
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(answer.value.products.map(({ sku }: { sku: string }) => sku), config.offer.products.map(({ sku }) => sku));
});

test('the preview refuses a minimum that no cart of the configured products reaches, and no store that can sell', async t => {
  const { store, file, remove } = singleModeStore('one_time');
  t.after(remove);
  const [first, second] = store.offer.products;
  Object.assign(store.offer, { minUnits: 100, maxUnits: 100, bundleOffers: undefined, products: [first] });
  store.purchase.stock.quantities = { [first!.sku]: 100 };
  assert.doesNotThrow(() => assertConfig(store), 'a published catalogue can hold more products, so startup does not judge');
  await assert.rejects(() => createFixtureHost(store, undefined, file),
    /starter_fixture_minimum_unreachable\nObserved: .+\nCause: .+\nFix: .+offer\.minUnits.+\nRecheck: .+/u);
  store.offer.products = [first!, second!];
  await assert.doesNotReject(() => createFixtureHost(store, undefined, file), 'two products reach 100 units together');
  // One line holds at most 99 units, so only a cart with both modes reaches 100 units of one product.
  store.offer.products = [{ ...first!, permittedPurchaseModes: ['one_time', 'subscription'] }];
  store.quote.acquisition.enabled = false;
  store.offer.purchaseSelectionVersion = 2;
  const cart = validateCheckoutCart(store, { schemaVersion: 2, configuration: store.id,
    subscription: { offerVersion: 'classic', cadenceDays: store.offer.defaultCadenceDays },
    lines: (['subscription', 'one_time'] as const).map(mode => ({ lineKey: mode, mode, sku: first!.sku, quantity: 50 })) });
  assert.equal(cart.ok, true, JSON.stringify(cart));
  await assert.doesNotReject(() => createFixtureHost(store, undefined, file));
});

test('demo journey: fixture addresses select isolated scripts and reopen clears the old session', async t => {
  const args = [...fixtureArgs, '--fixture-default-state', 'checkout.declined'];
  const host = await start(t, args, Date.UTC(2020, 0, 1));
  const first = await host.open('/');
  const token = first.target.searchParams.get('token')!;
  const { locale } = resolveRoute(proof.routes!.surfaces!.checkout!, config.market);
  assert.equal(first.target.href, checkoutCompletionUrl(host.origin, locale, token).href);
  const second = await host.open('/api/fixtures/state/checkout.awaiting_authority');
  const read = ({ cookie, target }: typeof first) => host.action('checkout.read', { token: target.searchParams.get('token') }, cookie);
  const firstAnswer = await read(first);
  assert.equal(firstAnswer.value.attemptState, 'refused');
  assert.equal((await read(second)).value.attemptState, 'indeterminate');
  assert.equal((await host.action('checkout.read', { token }, second.cookie)).code, 'starter_recovery_unavailable');
  const state = storefrontFixtureStates.find(({ id }) => id === 'checkout.declined')!;
  const reopened = await host.open('/api/fixtures/state/checkout.declined', first.cookie);
  assert.notEqual(reopened.cookie, first.cookie);
  assert.equal((await host.get('/api/fixtures/observer?subject=address', first.cookie)).status, 404);
  assert.deepEqual(await read(reopened), firstAnswer);
  assert.equal(firstAnswer.value.createdAt, new Date(state.clock).toISOString());
  assert.equal(firstAnswer.value.updatedAt, firstAnswer.value.createdAt);
  const future = await start(t, args, Date.UTC(2099, 0, 1));
  const futureAddress = await future.open('/');
  assert.deepEqual(await future.action('checkout.read', { token: futureAddress.target.searchParams.get('token') }, futureAddress.cookie),
    firstAnswer);
  assert.deepEqual(await host.observe(reopened.cookie, 'address'), { ...ledger, orders: 1, payableOrders: 1, holds: 1, attempts: 1 });
  assert.equal((await read(second)).value.attemptState, 'indeterminate');

  const status = (await host.action('application.status', {}, reopened.cookie)).value;
  assert.equal(status.dataMode, 'fixture');
  assert.equal(status.bindings.find((item: { operation: string }) => item.operation === 'checkout.create').bound, true);
  const missingRoute = await host.get('/api/absent');
  assert.equal(missingRoute.headers.get('x-openlup-data-mode'), 'fixture');
  assert.match(missingRoute.headers.get('x-robots-tag') ?? '', /noindex/u);
  assert.match(missingRoute.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/u);
  assert.equal(missingRoute.headers.get('x-frame-options'), 'DENY');
});

test('demo journey: fixture proof reads survive a socket reset while a separate session switches scenarios', async t => {
  const fixture = await createFixtureHost(config, undefined, demoProofFile);
  let observerReads = 0;
  let resetNextRead = false;
  const server = createApplication(undefined, config, 0, { dataMode: 'fixture', fixture: {
    ...fixture,
    async route(request, response, url) {
      if (url.pathname === fixtureObserverAddress && url.searchParams.get('subject') === subject) {
        observerReads += 1;
        if (resetNextRead) {
          resetNextRead = false;
          request.socket.destroy();
          return true;
        }
      }
      return fixture.route(request, response, url);
    },
  } }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const scenario = 'lost_response_edited_payload';
  const first = await playwrightRequest.newContext({ baseURL: origin });
  const other = await playwrightRequest.newContext({ baseURL: origin });
  t.after(async () => { await Promise.all([first.dispose(), other.dispose()]); });
  const observer = createFixtureProofObserver(first, scenario);
  const selection = fixtureScenarioAddress('decline_retry');
  assert.deepEqual(await observer.ledger(subject), ledger);
  assert.equal((await other.get(fixtureScenarioAddress(scenario), { maxRedirects: 0 })).status(), 303);
  const headers = () => ({ Origin: origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() });
  const input = purchase();
  const quoted = await first.post('/api/actions/offer.validate', { data: input, headers: headers() });
  assert.equal(quoted.status(), 200);
  const { value: { expectedTotal } } = await quoted.json();
  const created = await first.post('/api/actions/checkout.create', {
    data: { ...input, expectedTotal }, headers: headers(),
  });
  assert.equal(created.status(), 200);

  resetNextRead = true;
  const [observed, switched] = await Promise.all([observer.ledger(subject), other.get(selection, { maxRedirects: 0 })]);
  assert.deepEqual(observed, { ...ledger, orders: 1, payableOrders: 1, holds: 1 });
  assert.equal(switched.status(), 303);
  assert.equal(observerReads, 3);

  // Rotating the same session invalidates its old cookie. An observer holding it gets one refusal.
  const stale = await playwrightRequest.newContext({ baseURL: origin, storageState: await first.storageState() });
  t.after(() => stale.dispose());
  assert.equal((await stale.get(selection, { maxRedirects: 0 })).status(), 303);
  await assert.rejects(observer.ledger(subject), { message: 'starter_fixture_request_failed: GET /api/fixtures/observer returned HTTP 404, expected 200.' });
  assert.equal(observerReads, 4);
  await assert.rejects(createFixtureProofObserver(first, 'unknown').ledger(subject), {
    message: 'starter_fixture_request_failed: GET /api/fixtures/scenario/unknown returned HTTP 404, expected 303.',
  });
  assert.equal(observerReads, 4);
});

test('demo journey: a fixture checkout retries a declined payment and settles the new attempt', async () => {
  const host = await defaultFixtureHost();
  const scenario = '/api/fixtures/scenario/decline_retry';
  const { cookie } = await host.open(scenario);
  const input = purchase();
  const { value: { expectedTotal } } = await host.action('offer.validate', input, cookie);
  const created = await host.action('checkout.create', { ...input, expectedTotal }, cookie);
  assert.equal(created.ok, true);
  const { orderRef, token } = created.value;
  const continuation = { orderRef, token };
  const inspect = () => host.action('checkout.payment', { ...continuation, action: 'inspect' }, cookie);
  assert.equal((await host.action('checkout.recovery', { token, action: 'inspect' }, cookie)).ok, true);
  assert.equal((await host.action('checkout.read', continuation, cookie)).value.status, 'pending_payment');
  assert.equal((await inspect()).value.methodKey, null);
  assert.equal((await host.action('payment.simulate', { ...continuation, outcome: 'refused' }, cookie)).ok, true);
  const { value: declined } = await inspect();
  assert.equal(declined.state, 'refused');
  assert.equal(declined.canInlineRetry, true);
  const before = { ...ledger, orders: 1, payableOrders: 1, holds: 1, attempts: 1 };
  assert.deepEqual(await host.observe(cookie), before);

  const retry = { orderRef, expectedAttemptRef: declined.attemptRef, retryRequestId: randomUUID(),
    methodKey: 'primary', executionRail: 'sandbox', locale: config.market.defaultLocale };
  const other = await host.open(scenario);
  assert.deepEqual(await host.action('checkout.inlineRetry', retry, other.cookie), { ok: false, code: 'starter_recovery_unavailable' });
  assert.deepEqual(await host.observe(other.cookie), ledger);
  assert.deepEqual(await host.observe(cookie), before);

  const answer = await host.action('checkout.inlineRetry', retry, cookie);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.value.status, 'pending_payment');
  assert.equal(answer.value.state, 'dispatched');
  assert.equal(answer.value.orderRef, orderRef);
  const { attemptRef } = answer.value;
  assert.ok(attemptRef && attemptRef !== declined.attemptRef);
  const { value: pending } = await inspect();
  assert.equal(pending.state, answer.value.state);
  assert.equal(pending.attemptRef, attemptRef);
  assert.equal(pending.canInlineRetry, false);
  for (const expectedAttemptRef of [declined.attemptRef, attemptRef]) {
    assert.deepEqual(await host.action('checkout.inlineRetry', { ...retry, expectedAttemptRef, retryRequestId: randomUUID() }, cookie),
      { ok: false, code: 'starter_checkout_changed' });
  }
  assert.deepEqual(await host.observe(cookie), { ...before, attempts: 2 });

  assert.equal((await host.action('checkout.paymentSimulate', { ...continuation, attemptRef, outcome: 'captured' }, cookie)).ok, true);
  assert.equal((await host.action('checkout.read', continuation, cookie)).value.status, 'paid');
  assert.deepEqual(await host.observe(cookie), { ...ledger, orders: 1, attempts: 2, captures: 1 });
});

test('demo journey: every runner scenario uses starter actions and reports a subject ledger', async () => {
  const host = await defaultFixtureHost();
  for (const scenario of storefrontScenarios) {
    const { cookie, target } = await host.open(`/api/fixtures/scenario/${scenario.id}`);
    const mode = scenario.purchaseMode === 'one_time' ? 'one_time' : scenario.purchaseMode === 'subscription' ? 'subscription' : undefined;
    assert.ok(mode, scenario.id);
    assert.equal(target.pathname + target.search, proof.routes?.selectionEntry?.[mode]);
    const selection = { ...purchase(mode), acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const quote = await host.action('offer.validate', selection, cookie);
    assert.equal(quote.ok, true, `${scenario.id}: ${quote.code}`);
    if (scenario.budget.creates === 0) {
      assert.ok(quote.value.quoteView, `${scenario.id} projects quoteView`);
      const subject = `subject-${scenario.id}@example.test`;
      for (const outcome of scenario.requires.outcomes) {
        const res = await fetch(`${host.origin}/api/fixtures/outcome`, {
          method: 'POST',
          headers: { origin: host.origin, cookie, 'content-type': 'application/json', 'x-starter-request': '1' },
          body: JSON.stringify({ outcome, subject }),
        });
        assert.equal(res.status, 200, `${scenario.id} ${outcome}`);
      }
      const observedZero = await host.observe(cookie, subject);
      assert.equal(observedZero.orders, 0, scenario.id);
      const resetZero = await host.open(`/api/fixtures/scenario/${scenario.id}`, cookie);
      assert.deepEqual(await host.observe(resetZero.cookie, subject), ledger);
      continue;
    }
    const { expectedTotal } = quote.value;
    const input = { ...selection, expectedTotal };
    const key = randomUUID();
    const created = await host.action('checkout.create', input, cookie, key);
    assert.equal(created.ok, true, `${scenario.id}: ${created.code}`);
    const order = created.value;
    const continuation = { orderRef: order.orderRef, token: order.token };
    assert.deepEqual(await host.action('checkout.recovery', { action: 'inspect', token: order.token }, cookie),
      { ok: true, value: { recoverable: false } });
    assert.equal((await host.action('checkout.recovery', { action: 'pay', token: order.token }, cookie)).code,
      'starter_recovery_unavailable');
    const replay = await host.action('checkout.create', { ...input, cart: { ...input.cart } }, cookie, key);
    assert.equal(replay.value.orderRef, order.orderRef);
    assert.equal(replay.replayed, true);
    assert.equal((await host.action('checkout.continuation', { action: 'resume' }, cookie, key)).value.orderRef, order.orderRef);
    for (const outcome of scenario.requires.outcomes) {
      const request = { ...continuation, outcome: outcome === 'declined' ? 'refused' : outcome === 'pending' ? 'indeterminate' : 'captured' };
      const command = randomUUID();
      const result = await host.action('checkout.paymentSimulate', request, cookie, command);
      assert.equal(result.ok, true, `${scenario.id} ${outcome}: ${JSON.stringify(result)}`);
      assert.deepEqual(await host.action('checkout.paymentSimulate', request, cookie, command), result);
      if (outcome === 'declined') {
        const { value: attempt } = await host.action('checkout.payment', { ...continuation, action: 'inspect' }, cookie);
        assert.equal(attempt.state, 'refused');
        const retry = { orderRef: order.orderRef, expectedAttemptRef: attempt.attemptRef, retryRequestId: randomUUID(),
          methodKey: 'primary', executionRail: 'sandbox' };
        const retryCommand = randomUUID();
        const answer = await host.action('checkout.inlineRetry', retry, cookie, retryCommand);
        assert.equal(answer.ok, true);
        assert.deepEqual(await host.action('checkout.inlineRetry', retry, cookie, retryCommand), { ...answer, replayed: true });
      }
    }
    const status = (await host.action('checkout.read', continuation, cookie)).value;
    assert.equal(status.activationPending === true, scenario.id === 'paid_pending_activation');
    assert.equal(status.status, scenario.requires.outcomes.length ? 'paid' : 'pending_payment');
    const observed = await host.observe(cookie);
    assert.equal(observed.orders, 1, scenario.id);
    assert.equal(observed.captures, scenario.requires.outcomes.length ? 1 : 0, scenario.id);
    assert.equal(observed.attempts, scenario.id === 'decline_retry' ? 2 : Number(scenario.requires.outcomes.length > 0), scenario.id);
    assert.deepEqual(await host.observe(cookie, 'another@example.test'), ledger);
    const reset = await host.open(`/api/fixtures/scenario/${scenario.id}`, cookie);
    assert.deepEqual(await host.observe(reset.cookie), ledger);
  }
});

test('demo journey: selection refusals are named and ordinary preview leaves the native quote unbound', async t => {
  const host = await defaultFixtureHost();
  for (const [path, status, code] of [
    ['state/unknown', 404, 'starter_fixture_state_unknown'],
    ['scenario/unknown', 404, 'starter_fixture_scenario_unknown'],
    ['state/checkout.tax_added', 409, 'starter_fixture_tax_adapter_required'],
  ] as const) {
    const response = await host.get(`/api/fixtures/${path}`);
    assert.equal(response.status, status);
    const finding = await response.json();
    assert.equal(finding.code, code);
    for (const part of ['observed', 'cause', 'fix', 'recheck']) assert.ok(finding[part]);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const retry = await host.open('/api/fixtures/state/checkout.declined_retry_same_attempt');
  assert.equal((await host.action('checkout.read', { token: retry.target.searchParams.get('token') }, retry.cookie)).value.attemptState, 'refused');
  const preview = await start(t);
  const status = (await preview.action('application.status', {})).value;
  assert.equal(status.dataMode, 'preview');
  assert.equal(status.bindings.find((item: { operation: string }) => item.operation === 'offer.validate').bound, false);
  assert.equal((await preview.action('offer.validate', purchase())).ok, true);
  const response = await preview.get('/api/fixtures/state/browse.default');
  assert.equal(response.status, 404);
  assert.equal(response.headers.has('x-openlup-data-mode'), false);
});

test('demo journey: fixture host serves a supplied build with a banner and confines asset paths to it', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'openlup-client-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = join(directory, 'client');
  await mkdir(build);
  const html = '<!doctype html><html><head><!-- <body> --><script src="/client.js"></script><title>Alternate <body> text</title></head>'
    + '<BODY data-layout="a > b" class="preview"><main>Alternate storefront</main></BODY></html>';
  await writeFile(join(build, 'index.html'), html);
  await writeFile(join(build, 'client.js'), 'export const alternateBuild = true;');
  await writeFile(join(directory, 'outside.txt'), 'outside the client build');
  await symlink('../outside.txt', join(build, 'linked.txt'));
  const host = await start(t, ['--static-root', build, ...fixtureArgs]);
  const { cookie, target } = await host.open('/');
  const page = await host.get(target.pathname + target.search, cookie);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  const pageHtml = await page.text();
  assert.match(pageHtml, /<BODY data-layout="a > b" class="preview"><aside [^>]+data-openlup-fixture-banner[^>]*>Fixture preview\./u);
  assert.match(pageHtml, /data-openlup-fixture-guidance/u);
  assert.equal(pageHtml.replace(/<aside [^>]+data-openlup-fixture-banner[^>]*>[^<]+<\/aside><nav [^>]+data-openlup-fixture-guidance[^>]*>.*?<\/nav>/u, ''), html);
  const head = await fetch(new URL('/index.html', host.origin), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const script = await host.get('/client.js');
  assert.equal(script.status, 200);
  assert.equal(await script.text(), 'export const alternateBuild = true;');
  const traversal = await host.get('/..%2foutside.txt');
  const symlinkEscape = await host.get('/linked.txt');
  for (const response of [traversal, symlinkEscape]) {
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, 'starter_path_invalid');
  }
  for (const response of [page, head, script, traversal, symlinkEscape]) {
    assert.equal(response.headers.get('x-openlup-data-mode'), 'fixture');
    assert.equal(response.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
});

test('demo journey: fixture host refuses HTML without an explicit body and ordinary preview serves it unchanged', async t => {
  const build = await mkdtemp(join(tmpdir(), 'openlup-body-'));
  t.after(() => rm(build, { recursive: true, force: true }));
  const html = '<!doctype html><html><head><!-- <body> --><title>Standalone <body> page</title>'
    + '<template><template><body></template><body></template></head><main>Content</main></html>';
  await writeFile(join(build, 'index.html'), html);
  await writeFile(join(build, 'standalone.html'), html);
  const fixture = await start(t, [...fixtureArgs, '--static-root', build]);
  for (const path of ['/standalone.html', '/alternate-page']) {
    const refusal = await fixture.get(path);
    assert.equal(refusal.status, 500, path);
    assert.equal(refusal.headers.get('content-type'), 'application/json; charset=utf-8');
    assert.deepEqual(await refusal.json(), { ok: false, code: 'starter_fixture_banner_unplaceable' });
    assert.equal(refusal.headers.get('x-openlup-data-mode'), 'fixture');
    assert.equal(refusal.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
  const preview = await start(t, ['--static-root', build]);
  const original = await preview.get('/standalone.html');
  assert.equal(original.status, 200);
  assert.equal(await original.text(), html);
  assert.equal(original.headers.get('x-openlup-data-mode'), null);
  assert.equal(original.headers.get('x-robots-tag'), null);
});

test('supplied static roots require a client entry and keep credential files private', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await mkdtemp(join(tmpdir(), 'openlup-static-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const build = join(directory, 'client');
  await mkdir(build);
  const startRefused = async (args: string[], code: string) => {
    const result = await children.run(process.execPath, [...useDemoStore, 'host/server.ts', ...args], { cwd: root });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`Error: ${code}\\n`, 'u'));
    assert.equal(result.stdout, '');
  };
  await startRefused([...fixtureArgs, '--static-root', build], 'starter_static_root_invalid');
  const outside = join(directory, 'outside.html');
  await writeFile(outside, '<body>Outside page</body>');
  const index = join(build, 'index.html');
  await symlink(outside, index);
  await startRefused([...fixtureArgs, '--static-root', build], 'starter_static_root_invalid');
  await rm(index);
  await writeFile(index, '<body>Fixture client</body>');
  const urlFile = join(build, 'runtime-url');
  await writeFile(urlFile, '');
  const linkedUrl = join(directory, 'runtime-url');
  await symlink(urlFile, linkedUrl);
  for (const path of [urlFile, linkedUrl]) {
    await startRefused(['--static-root', build, '--database-url-file', path], 'starter_database_url_file_exposed');
  }
  await startRefused(['--static-root', build, '--quote-acceptance-key-file', linkedUrl], 'starter_host_credential_file_exposed');
  await startRefused(['--static-root', build, '--database-url-file', join(directory, 'missing')], 'starter_database_url_file_unreadable');
  const invalidUrl = join(directory, 'invalid-url');
  await writeFile(invalidUrl, 'invalid database URL');
  await startRefused(['--static-root', build, '--database-url-file', invalidUrl], 'starter_runtime_connection_required');
  assert.throws(() => parseHostArguments(['--database-url', 'postgresql://starter_runtime@database/neutral_store',
    '--database-url-file', linkedUrl]), /starter_database_url_options_conflict/u);
});

test('host exits with its listen error when the requested port is occupied', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const occupied = createServer().listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => occupied.close(() => resolve())));
  await once(occupied, 'listening');
  const address = occupied.address();
  assert.ok(address && typeof address !== 'string');
  const result = await children.run(process.execPath, [...useDemoStore, 'host/server.ts', '--port', String(address.port)], { cwd: root });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr, `listen EADDRINUSE: address already in use 127.0.0.1:${address.port}\n`);
  assert.equal(result.stdout, '');
});

test('demo journey: fixture returns Quote V2 money for both modes with and without a session', async () => {
  const host = await defaultFixtureHost();
  const { cookie } = await host.open('/');
  for (const mode of ['one_time', 'subscription'] as const) {
    const input = { ...purchase(mode), acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const result = await host.action('offer.validate', input, cookie);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await host.action('offer.validate', input), result);
    const quote = commerceQuoteV2Schema.parse(result.value.quote);
    assert.equal(quote.status, 'estimate');
    assert.equal(quote.destination.schemaVersion, 2);
    assert.equal(quote.mode, mode);
    assert.deepEqual(result.value.expectedTotal, { amountMinor: quote.payableMinor, currency: quote.currency });
    const original = quote.lines[0]!;
    const owned = structuredClone(config);
    const { unitPrice } = owned.offer.products.find(item => item.sku === original.sku)!;
    unitPrice.amountMinor += 123;
    owned.purchase.tax.vatRateBps = 2300;
    owned.offer.freeShippingFromMinor = 2_147_483_647;
    const changed = await fixtureQuote(owned, input.cart, Date.parse(quote.taxEvidence.taxDate));
    assert.equal(changed.ok, true);
    if (!changed.ok) continue;
    const revised = commerceQuoteV2Schema.parse(changed.value.quote);
    assert.equal(changed.value.lines[0]!.baseUnitMinor, unitPrice.amountMinor);
    assert.ok(revised.lines[0]!.unitBasisMinor > original.unitBasisMinor);
    assert.ok(revised.lines[0]!.taxPositions[0]!.taxMinor > 0);
    assert.equal(revised.deliveryBuckets[0]!.parts.reduce((sum, part) => sum + part.lineTotalMinor, 0), owned.offer.shippingMinor);
    assert.equal(revised.payableMinor, revised.netTotal + revised.taxTotal);
  }
});

test('the largest delivery threshold means never, and no order can reach it', async () => {
  const { estimateOffer, neverFreeFromMinor } = await import('../shared/offer-estimate.ts');
  assert.equal(neverFreeFromMinor, 2_147_483_647);
  const owned = { ...structuredClone(config), soleStore: '0123456789abcdef' }, product = owned.offer.products[0]!, clock = Date.now();
  product.permittedPurchaseModes = ['one_time'];
  Object.assign(owned.offer, { shippingMinor: 500, minUnits: 1 });
  const cart = { schemaVersion: 1, configuration: owned.id, mode: 'one_time', cadenceDays: null, lines: [{ sku: product.sku, quantity: 1 }] };
  for (const [threshold, price, shipping] of [
    [neverFreeFromMinor, neverFreeFromMinor - 1, 500], [neverFreeFromMinor, neverFreeFromMinor, null], [neverFreeFromMinor, 100, 500],
    [neverFreeFromMinor - 1, neverFreeFromMinor - 2, 500], [neverFreeFromMinor - 1, neverFreeFromMinor - 1, 0], [neverFreeFromMinor - 1, neverFreeFromMinor, 0],
  ] as const) {
    owned.offer.freeShippingFromMinor = threshold;
    product.unitPrice.amountMinor = price;
    assert.equal(estimateOffer(owned, 'one_time', cart.lines).shippingMinor, shipping ?? 500, `estimate of ${price} from ${threshold}`);
    const quote = await fixtureQuote(owned, cart, clock);
    assert.deepEqual(quote.ok ? quote.value.shippingMinor : quote.code, shipping ?? 'starter_quote_unavailable', `quote of ${price} from ${threshold}`);
  }
  // A multi-unit subtotal above MAX_INT32 also never receives free delivery when free shipping is disabled.
  owned.offer.freeShippingFromMinor = neverFreeFromMinor;
  product.unitPrice.amountMinor = 1_073_741_824;
  const overflowCart = { ...cart, lines: [{ sku: product.sku, quantity: 2 }] };
  assert.equal(estimateOffer(owned, 'one_time', overflowCart.lines).shippingMinor, 500);
  assert.deepEqual(await fixtureQuote(owned, overflowCart, clock), { ok: false, code: 'starter_quote_unavailable' });
  // Without a delivery fee there is nothing to lose.
  Object.assign(owned.offer, { freeShippingFromMinor: neverFreeFromMinor, shippingMinor: 0 });
  product.unitPrice.amountMinor = neverFreeFromMinor;
  assert.equal((await fixtureQuote(owned, cart, clock)).ok, true);
});

test('demo journey: fixture quotes add a requested checkout scope only for an active session', async () => {
  const host = await defaultFixtureHost();
  const { cart } = purchase();
  const headers = { origin: host.origin, 'content-type': 'application/json', 'x-starter-request': '1',
    'idempotency-key': randomUUID() };
  const quote = (checkoutScope?: true, cookie?: string) =>
    host.request('/api/actions/offer.validate', { ...headers, ...(cookie ? { cookie } : {}) },
      JSON.stringify({ cart, checkoutScope }));
  const unscoped = await quote();
  assert.equal(unscoped.status, 200);
  const bytes = await unscoped.text();
  assert.equal(Object.hasOwn(JSON.parse(bytes).value, 'checkoutScope'), false);

  const cookieless = await quote(true);
  assert.equal(cookieless.status, 200);
  assert.equal(await cookieless.text(), bytes);

  const { cookie } = await host.open('/api/fixtures/state/browse.default');
  const scoped = await quote(true, cookie);
  assert.equal(scoped.status, 200);
  assert.match((await scoped.json()).value.checkoutScope, /^[a-f0-9]{64}$/u);

  await host.open('/api/fixtures/state/browse.default', cookie);
  const expired = await quote(true, cookie);
  assert.equal(expired.status, 200);
  assert.equal(await expired.text(), bytes);
});

test('demo journey: exclusive CLI opens fixture state addresses and defaults without staging checkout', async t => {
  const host = await start(t, [...fixtureArgs, '--fixture-default-state', 'checkout.tax_added'], undefined, owned => {
    owned.purchase.taxBasis = 'tax_exclusive';
    owned.quote.acquisition.enabled = false;
  });
  for (const address of ['/', '/api/fixtures/state/checkout.tax_added']) {
    const { cookie, target } = await host.open(address);
    assert.deepEqual([...target.searchParams], [...new URL(proof.routes!.selectionEntry!.one_time!, host.origin).searchParams]);
    assert.equal(target.pathname, new URL(proof.routes!.surfaces!.checkout!, host.origin).pathname);
    assert.deepEqual(await host.observe(cookie, 'address'), ledger);
    assert.deepEqual(await host.observe(cookie), ledger);
  }
  for (const state of storefrontFixtureStates) await host.open(`/api/fixtures/state/${state.id}`);
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  const directory = await mkdtemp(join(tmpdir(), 'exclusive-proof-'));
  t.after(() => rm(directory, { recursive: true }));
  const proofFile = pathToFileURL(join(directory, 'storefront-proof.json'));
  const incomplete = structuredClone(proof);
  delete incomplete.routes!.selectionEntry!.one_time;
  await writeFile(proofFile, JSON.stringify(incomplete));
  await assert.rejects(() => createFixtureHost(owned, 'checkout.tax_added', proofFile),
    /starter_fixture_proof_routes_required\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
  const oneTimeOnly = structuredClone(proof);
  delete oneTimeOnly.routes!.selectionEntry!.subscription;
  await writeFile(proofFile, JSON.stringify(oneTimeOnly));
  const fixture = await createFixtureHost(owned, 'checkout.tax_added', proofFile);
  const server = createApplication(undefined, owned, 0, { dataMode: 'fixture', fixture }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const bound = server.address();
  assert.ok(bound && typeof bound !== 'string');
  const response = await fetch(`http://127.0.0.1:${bound.port}${fixtureScenarioAddress('paid_pending_activation')}`, { redirect: 'manual' });
  assert.equal(response.status, 409);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.equal((await response.json()).code, 'starter_fixture_selection_entry_required');
});

test('demo journey: exclusive CLI seals the discounted net merchandise and delivery tax at the state clock', async t => {
  const host = await start(t, fixtureArgs, undefined, owned => {
    owned.purchase.taxBasis = 'tax_exclusive';
    owned.quote.acquisition.enabled = false;
    owned.purchase.tax.vatRateBps = 2300;
    owned.offer.products[0]!.unitPrice.amountMinor = 3750;
    owned.offer.products[1]!.unitPrice.amountMinor = 4500;
    owned.offer.subscriptionDiscountBps = 500;
    owned.offer.subscriptionRoundingQuantumMinor = 10;
    owned.offer.freeShippingFromMinor = 12000;
    owned.offer.fixtureSubscriptionFreeShippingFromMinor = 0;
    owned.offer.shippingMinor = 7;
  });
  const { cookie } = await host.open('/');
  const [first, second] = config.offer.products;
  const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null };
  const lines = (a: number, b: number) => [{ sku: first!.sku, quantity: a }, { sku: second!.sku, quantity: b }];
  for (const [selection, product, discount, shipping, tax, total] of [
    [{ ...cart, lines: lines(2, 1) }, 11400, 600, 7, 856, 12263],
    [{ ...cart, lines: [{ sku: first!.sku, quantity: 4 }] }, 14250, 750, 0, 1069, 15319],
    [{ ...cart, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays, lines: [{ sku: first!.sku, quantity: 1 }] },
      3560, 0, 7, 268, 3835],
  ] as const) {
    const input = { cart: selection, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY };
    const result = await host.action('offer.validate', input, cookie);
    if (selection.mode === 'subscription' && !GOVERNED_US_CADENCE_DAYS.some(days => days === selection.cadenceDays)) {
      // Extracted stores can choose cadences outside the governed exclusive subscription range.
      assert.deepEqual(result, { ok: false, code: 'subscription_cadence_not_permitted' });
      continue;
    }
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(await host.action('offer.validate', input), result);
    assert.deepEqual(await host.action('offer.validate', input, cookie), result);
    const { quote, quoteView, renewalSchedule, renewalNotice, ...value } = result.value;
    assert.equal(renewalNotice, undefined);
    if (selection.mode === 'subscription') {
      assert.equal(renewalSchedule.nextTotalMinor, product + shipping);
      assert.equal(renewalSchedule.regularTotalMinor, product + shipping);
      assert.equal(renewalSchedule.changesAfterSecond, false);
      assert.deepEqual(quoteView.recurringTotal, toDisplayAmount(product + shipping, config.market.currency));
      const locale = config.market.locales.at(-1)!;
      const addressed = await host.action('offer.validate', { ...input, locale, subdivisionCode: 'CA' }, cookie);
      assert.deepEqual(addressed.value.renewalSchedule, renewalSchedule);
      assert.match(addressed.value.renewalNotice.renderedDisclosure, { en: /recurring net basis/u, pl: /podstawa cykliczna netto/u }[locale]);
      assert.ok(addressed.value.renewalNotice.disclosureVersion.includes(renewalSchedule.revision));
    } else assert.equal(renewalSchedule, undefined);
    assert.ok(quoteView && quoteView.total.amountMinor === total && quoteView.currency === config.market.currency);
    assert.deepEqual({ ...value, lines: undefined }, {
      lines: undefined, subtotalMinor: product + discount, modeDiscountMinor: selection.mode === 'subscription' ? 190 : 0,
      discountMinor: discount, shippingMinor: shipping, totalMinor: total, taxMinor: tax,
      productPayableMinor: product, taxIncluded: false, currency: config.market.currency, mode: selection.mode,
      cadenceDays: selection.cadenceDays, quoteAcceptance: null, expectedTotal: { amountMinor: total, currency: config.market.currency },
    });
    const parsed = commerceQuoteV2Schema.parse(quote);
    assert.equal(parsed.status, 'estimate');
    assert.equal(parsed.taxEvidence.kind, 'tax_calculation');
    assert.equal(parsed.taxEvidence.taxDate, new Date(storefrontFixtureStates.find(state => state.id === 'browse.default')!.clock).toISOString());
    assert.equal(parsed.taxTotal, tax);
    assert.equal(parsed.payableMinor, total);
    assert.equal(parsed.deliveryBuckets.length, shipping === 0 ? 0 : 1);
  }
  const zeroHost = await start(t, fixtureArgs, undefined, owned => {
    owned.purchase.taxBasis = 'tax_exclusive';
    owned.offer.products[0]!.unitPrice.amountMinor = 6;
    owned.offer.products[0]!.permittedPurchaseModes = ['one_time'];
    owned.offer.freeShippingFromMinor = 6;
  });
  const zero = await zeroHost.action('offer.validate', { cart: { ...cart, lines: [{ sku: first!.sku, quantity: 1 }] } });
  assert.equal(zero.ok, true, JSON.stringify(zero));
  assert.equal(zero.value.taxMinor, 0);
  assert.equal(zero.value.totalMinor, 6);
  assert.equal(zero.value.productPayableMinor, 6);
  const intro = await host.action('offer.validate', { ...purchase('subscription'),
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, hasIntroOffer: true }, cookie);
  assert.equal(intro.ok, false);
  assert.equal(intro.code, GOVERNED_US_CADENCE_DAYS.some(days => days === config.offer.defaultCadenceDays)
    ? 'subscription_intro_or_trial_unsupported' : 'subscription_cadence_not_permitted');
});

test('exclusive tax producer verifies the estimate request key independently of money composition', async () => {
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  owned.offer.freeShippingFromMinor = 20_000;
  const cart = { schemaVersion: 1, configuration: owned.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: owned.offer.products[0]!.sku, quantity: owned.offer.minUnits }] };
  let foreignReturned = false;
  const substitute: typeof localRateTable = options => {
    const table = localRateTable(options);
    return { ...table, async quote(request) {
      const other = makeTaxQuoteRequest('fixture:other-valid-key', request.input);
      const original = await table.quote(request);
      const foreign = await table.quote(other);
      assert.equal(other.inputDigest, request.inputDigest);
      assert.equal(original.kind, 'estimate');
      assert.equal(foreign.kind, 'estimate');
      assert.deepEqual(foreign.money, original.money);
      assert.equal(verifyTaxQuoteResult(other, foreign), undefined);
      const refusal = verifyTaxQuoteResult(request, foreign);
      assert.equal(refusal?.code, 'tax_reference_conflict');
      assert.equal(refusal?.field, '/evidence/requestKey');
      foreignReturned = true;
      return foreign;
    } };
  };
  const clock = Date.UTC(2035, 0, 1);
  assert.equal((await fixtureQuote(owned, cart, clock)).ok, true);
  const answer = await fixtureQuote(owned, cart, clock, 0, substitute);
  assert.equal(foreignReturned, true);
  assert.deepEqual(answer, { ok: false, code: 'starter_quote_unavailable' });

  let changedDeliveryReturned = false;
  const changedDelivery = await fixtureQuote(owned, cart, clock, 0, options => {
    const table = localRateTable(options);
    return { ...table, async quote(request) {
      const { input } = request;
      assert.equal(input.delivery.length, 1);
      const revised = makeTaxQuoteRequest(request.key, {
        ...input,
        money: { ...input.money, delivery: input.money.delivery.map(row => ({ ...row, amountMinor: row.amountMinor + 1 })) },
        delivery: input.delivery.map(row => ({ ...row, cost: { ...row.cost, amountMinor: row.cost.amountMinor + 1 } })),
      });
      const estimate = await table.quote(revised);
      assert.equal(estimate.kind, 'estimate');
      assert.equal(verifyTaxQuoteResult(revised, estimate), undefined);
      assert.equal(verifyTaxQuoteResult(request, estimate)?.field, '/evidence/inputDigest');
      changedDeliveryReturned = true;
      return estimate;
    } };
  });
  assert.equal(changedDeliveryReturned, true);
  assert.deepEqual(changedDelivery, { ok: false, code: 'starter_quote_unavailable' });
});

test('demo journey: exclusive embedded replay keeps the original pair when calculation overflows', async () => {
  const clock = Date.UTC(2035, 0, 1);
  const input = purchase();
  for (const changedPayloadPolicy of ['refuse_changed', 'update_in_place'] as const) {
    const owned = structuredClone(config);
    owned.purchase.taxBasis = 'tax_exclusive';
    owned.offer.freeShippingFromMinor = 20_000;
    const product = owned.offer.products.find(item => item.sku === input.cart.lines[0]!.sku)!;
    const cart = { ...input.cart, lines: [{ sku: product.sku, quantity: 1 }] };
    const scenario = 'client_action_pending_reload_return';
    const script = createFixtureBindings({ scenario, clock: { now: () => clock }, identifierSeed: scenario, changedPayloadPolicy });
    const { bindings } = fixtureActions(script, randomUUID(), owned, clock, false, `scenario:${scenario}`);
    const key = randomUUID();
    const act = (operation: Parameters<typeof dispatchAction>[1], data: Parameters<typeof dispatchAction>[2], commandKey = key) =>
      dispatchAction(bindings, operation, data, { config: owned, commandKey, actor: { customerRef: null, operatorRef: null } });
    const quote = await act('offer.validate', { cart });
    assert.ok(quote.ok && isOperationValue('offer.validate', quote.value) && 'expectedTotal' in quote.value);
    const submitted = { ...input, cart, expectedTotal: quote.value.expectedTotal };
    const create = await act('checkout.create', submitted);
    assert.ok(create.ok && isOperationValue('checkout.create', create.value));
    const { orderRef, paymentHandoff, token, tax } = create.value;
    assert.ok(token && paymentHandoff && tax);
    const retained = { orderRef, paymentHandoff, token, tax, total: quote.value.expectedTotal };
    const check = (answer: Awaited<ReturnType<typeof act>>, replayed = false) => {
      assert.ok(answer.ok);
      assert.equal(answer.replayed === true, replayed);
      const value = answer.value as typeof retained;
      for (const [field, fact] of Object.entries(retained)) {
        if (field !== 'token' || replayed) assert.deepEqual(value[field as keyof typeof retained], fact, field);
      }
    };
    check(create);
    const before = await script.observer.ledger(subject);
    assert.deepEqual(before, { ...ledger, orders: 1, payableOrders: 1, holds: 1, attempts: 1 });

    product.unitPrice.amountMinor += 1234;
    const different = await act('offer.validate', { cart });
    assert.ok(different.ok && isOperationValue('offer.validate', different.value));
    assert.notEqual(different.value.taxMinor, tax.amountMinor);
    assert.notEqual(different.value.totalMinor, retained.total.amountMinor);
    check(await act('checkout.create', submitted), true);

    owned.offer.shippingMinor = Number.MAX_SAFE_INTEGER - product.unitPrice.amountMinor;
    let calculatorRefusal: string | undefined;
    const unavailable = { ok: false, code: 'starter_quote_unavailable' };
    assert.deepEqual(await fixtureQuote(owned, cart, clock, 0, options => {
      const table = localRateTable(options);
      return { ...table, async quote(request) {
        const answer = await table.quote(request);
        if (answer.kind === 'refused') calculatorRefusal = answer.code;
        return answer;
      } };
    }), unavailable);
    assert.equal(calculatorRefusal, 'tax_amount_out_of_range');
    assert.deepEqual(await act('offer.validate', { cart }), unavailable);
    assert.deepEqual(await act('checkout.create', submitted, randomUUID()), unavailable);
    check(await act('checkout.create', submitted), true);
    const updated = await act('checkout.create', { ...submitted, city: 'Revised city' });
    if (changedPayloadPolicy === 'update_in_place') check(updated, true);
    else assert.deepEqual(updated, { ok: false, code: 'starter_checkout_changed' });
    check(await act('checkout.continuation', { action: 'resume' }), true);
    const read = await act('checkout.read', { orderRef, token });
    assert.ok(read.ok && isOperationValue('checkout.read', read.value));
    check(read);
    assert.deepEqual(await script.observer.ledger(subject), before);
  }
});

test('demo journey: exclusive replay retains the latest accepted selection and the original embedded amounts', async () => {
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  owned.offer.maxUnits = 1;
  const input = purchase();
  const cart = { ...input.cart, lines: [{ sku: input.cart.lines[0]!.sku, quantity: 1 }] };
  const clock = Date.UTC(2035, 0, 1);
  const scenario = 'client_action_pending_reload_return';
  const script = createFixtureBindings({ scenario, identifierSeed: scenario, clock: { now: () => clock },
    changedPayloadPolicy: 'update_in_place' });
  const { bindings } = fixtureActions(script, randomUUID(), owned, clock, false, `scenario:${scenario}`);
  const key = randomUUID();
  const act = (operation: Parameters<typeof dispatchAction>[1], data: Parameters<typeof dispatchAction>[2], commandKey = key) =>
    dispatchAction(bindings, operation, data, { config: owned, commandKey, actor: { customerRef: null, operatorRef: null } });
  const quote = await act('offer.validate', { cart });
  assert.ok(quote.ok && isOperationValue('offer.validate', quote.value) && 'expectedTotal' in quote.value);
  const submitted = { ...input, cart, expectedTotal: quote.value.expectedTotal };
  const first = await act('checkout.create', submitted);
  assert.ok(first.ok && isOperationValue('checkout.create', first.value));
  assert.ok(first.value.total && first.value.tax && first.value.paymentHandoff);
  const before = await script.observer.ledger(subject);
  const changed = { ...submitted, cart: { ...cart, lines: [{ ...cart.lines[0]!, quantity: 2 }] } };
  const invalid = { ok: false, code: 'quantity_invalid' };
  assert.deepEqual(await act('checkout.create', changed, randomUUID()), invalid);
  assert.deepEqual(await act('checkout.create', changed), invalid);
  owned.offer.maxUnits = 2;
  const previousMinimum = owned.quote.acquisition.minimumProductPayableMinor;
  owned.quote.acquisition.minimumProductPayableMinor = Number.MAX_SAFE_INTEGER;
  const unavailable = { ok: false, code: 'starter_quote_unavailable' };
  assert.deepEqual(await act('offer.validate', { cart: changed.cart }), unavailable);
  assert.deepEqual(await act('checkout.create', changed, randomUUID()), unavailable);
  assert.deepEqual(await act('checkout.create', changed), unavailable);
  owned.quote.acquisition.minimumProductPayableMinor = previousMinimum;
  const revised = await act('offer.validate', { cart: changed.cart });
  assert.ok(revised.ok && isOperationValue('offer.validate', revised.value) && 'expectedTotal' in revised.value);
  assert.notDeepEqual(revised.value.expectedTotal, first.value.total);
  assert.notEqual(revised.value.taxMinor, first.value.tax.amountMinor);
  const accepted = { ...changed, expectedTotal: revised.value.expectedTotal };
  const retained = { ...first, replayed: true };
  assert.deepEqual(await act('checkout.create', accepted), retained);
  owned.offer.maxUnits = 1;
  assert.deepEqual(await act('offer.validate', { cart: accepted.cart }), invalid);
  assert.deepEqual(await act('checkout.create', accepted, randomUUID()), invalid);
  assert.deepEqual(await act('checkout.create', accepted), retained);
  assert.deepEqual(await script.observer.ledger(subject), before);
});

test('demo journey: exclusive HTTP replay admits changed selection before applying update policy', async t => {
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  owned.offer.maxUnits = 1;
  const clock = Date.UTC(2035, 0, 1);
  const scenario = 'client_action_pending_reload_return';
  const script = createFixtureBindings({ scenario, identifierSeed: scenario, clock: { now: () => clock },
    changedPayloadPolicy: 'update_in_place' });
  const { bindings } = fixtureActions(script, randomUUID(), owned, clock, false, `scenario:${scenario}`);
  const key = randomUUID();
  const server = createApplication(bindings, owned, 0).listen(0, '127.0.0.1');
  t.after(() => { server.close(); });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const send = async (operation: Parameters<typeof dispatchAction>[1], input: unknown, commandKey = key) => {
    const response = await fetch(origin + '/api/actions/' + operation, { method: 'POST',
      headers: { origin, 'X-Starter-Request': '1', 'Idempotency-Key': commandKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(input) });
    return { status: response.status, answer: await response.json() };
  };
  const input = purchase();
  const cart = { ...input.cart, lines: [{ sku: input.cart.lines[0]!.sku, quantity: 1 }] };
  const quote = await send('offer.validate', { cart });
  assert.equal(quote.status, 200);
  const submitted = { ...input, cart, expectedTotal: quote.answer.value.expectedTotal };
  const first = await send('checkout.create', submitted);
  assert.equal(first.status, 200);
  const { token, orderRef, paymentHandoff, tax, total } = first.answer.value;
  assert.ok(paymentHandoff && tax);
  const prior = await script.observer.ledger(subject);
  assert.deepEqual(prior, { ...ledger, orders: 1, payableOrders: 1, holds: 1, attempts: 1 });

  const changed = { ...submitted, cart: { ...cart, lines: [{ sku: cart.lines[0]!.sku, quantity: 2 }] } };
  const invalid = { status: 409, answer: { ok: false, code: 'quantity_invalid' } };
  assert.deepEqual(await send('checkout.create', changed, randomUUID()), invalid);
  assert.deepEqual(await send('checkout.create', changed), invalid);
  assert.deepEqual(await send('checkout.create', submitted), { ...first, answer: { ...first.answer, replayed: true } });

  const requests = [
    ['checkout.create', submitted],
    ['checkout.read', { orderRef, token }],
    ['checkout.continuation', { action: 'resume' }],
  ] as const;
  for (const [operation, body] of requests) {
    const action = bindings.actions[operation]!;
    for (const badTax of [{ ...tax, amountMinor: -1 }, { ...tax, currency: 'USD' }]) {
      bindings.actions[operation] = async (input, call) => {
        const result = await action(input, call);
        assert.ok(result.ok);
        return { ...result, value: { ...(result.value as object), tax: badTax } };
      };
      const corrupt = await send(operation, body);
      assert.equal(corrupt.status, 503, operation);
      assert.equal(corrupt.answer.code, 'starter_response_invalid');
    }
    bindings.actions[operation] = action;
    const valid = await send(operation, body);
    assert.equal(valid.status, 200, operation);
    assert.deepEqual({ orderRef: valid.answer.value.orderRef, paymentHandoff: valid.answer.value.paymentHandoff,
      total: valid.answer.value.total, tax: valid.answer.value.tax }, { orderRef, paymentHandoff, total, tax });
  }
  assert.deepEqual(await script.observer.ledger(subject), prior);
});

test('demo journey: exclusive embedded replay and token read retain amounts after settlement', async () => {
  const owned = structuredClone(config);
  owned.purchase.taxBasis = 'tax_exclusive';
  const scenario = 'client_action_pending_reload_return';
  const clock = Date.UTC(2035, 0, 1);
  const script = createFixtureBindings({ scenario, clock: { now: () => clock }, identifierSeed: scenario });
  const { bindings } = fixtureActions(script, randomUUID(), owned, clock, false, `scenario:${scenario}`);
  const key = randomUUID();
  const act = (operation: Parameters<typeof dispatchAction>[1], data: Parameters<typeof dispatchAction>[2]) =>
    dispatchAction(bindings, operation, data, { config: owned, commandKey: key, actor: { customerRef: null, operatorRef: null } });
  const input = purchase();
  const quote = await act('offer.validate', { cart: input.cart });
  assert.ok(quote.ok && isOperationValue('offer.validate', quote.value) && 'expectedTotal' in quote.value);
  const submitted = { ...input, expectedTotal: quote.value.expectedTotal };
  const create = await act('checkout.create', submitted);
  assert.ok(create.ok && isOperationValue('checkout.create', create.value));
  const { orderRef, paymentHandoff, token, tax, total } = create.value;
  assert.ok(paymentHandoff && token && tax && total);
  const settled = await act('checkout.paymentSimulate', { token, orderRef, outcome: 'captured', attemptRef: paymentHandoff.attemptRef });
  assert.ok(settled.ok);
  const replay = await act('checkout.create', submitted);
  assert.ok(replay.ok && replay.replayed);
  for (const result of [replay, await act('checkout.read', { orderRef, token }),
    await act('checkout.continuation', { action: 'resume' })]) {
    assert.ok(result.ok && isOperationValue('checkout.read', result.value));
    const paid = result.value;
    assert.equal(paid.status, 'paid');
    assert.equal(paid.orderRef, orderRef);
    assert.deepEqual('tax' in paid && paid.tax, tax);
    assert.deepEqual('total' in paid && paid.total, total);
    assert.equal('paymentHandoff' in paid, false);
  }
  assert.equal((await script.observer.ledger(subject)).orders, 1);
});

test('demo journey: fixture subscription selection matches seeded prices and acquisition pricing', async () => {
  const { cart } = purchase('subscription');
  assert.equal(cart.mode, 'subscription');
  const { skus, prices } = buildDemoSeed(config);
  const seededPrice = (sku: string, mode: 'one_time' | 'subscription') => {
    const variant = skus.find(item => item.sku === sku);
    const price = prices.find(item => item.variant_id === variant?.id && item.mode === mode);
    assert.ok(price, `The selection requires a seeded ${mode} price for ${sku}`);
    return price.unit_price_minor;
  };
  const expectedLines = cart.lines.map(({ sku, quantity }) => {
    const unitBasisMinor = seededPrice(sku, 'subscription');
    return { sku, quantity, unitBasisMinor, preDiscountMinor: unitBasisMinor * quantity };
  });
  const subtotal = expectedLines.reduce((sum, line) => sum + line.preDiscountMinor, 0);
  const reference = cart.lines.reduce((sum, { sku, quantity }) => sum + seededPrice(sku, 'one_time') * quantity, 0);
  const { initialDiscountBps, minimumProductPayableMinor } = config.quote.acquisition;
  const { productPayableMinor } = evaluatePromotionAdjustmentsV2({ purchaseScope: 'subscription_initial',
    referenceProductMinor: reference, currentProductMinor: subtotal, shippingMinor: config.offer.shippingMinor,
    minimumProductPayableMinor }, [{ promotionId: 'initial-selection', name: 'Initial selection', source: 'automatic',
    scopes: ['subscription_initial'], kind: 'target_percentage', lane: 'product', valueBps: initialDiscountBps }]);
  assert.ok(productPayableMinor < subtotal, 'The selection must exercise the first-subscription discount');

  const state = storefrontFixtureStates.find(({ id }) => id === 'browse.default')!;
  for (const freeThresholdMinor of [config.offer.freeShippingFromMinor, subtotal]) {
    const owned = { ...config, offer: { ...config.offer, freeShippingFromMinor: freeThresholdMinor } };
    const script = createFixtureBindings({ state: state.id, clock: { now: () => state.clock }, identifierSeed: state.seed });
    const key = randomUUID();
    const { bindings } = fixtureActions(script, key, owned, state.clock, false);
    const result = await dispatchAction(bindings, 'offer.validate', { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY },
      { config: owned, commandKey: key, actor: { customerRef: null, operatorRef: null } });
    assert.ok(result.ok, JSON.stringify(result));
    const value = result.value as { quote: unknown; expectedTotal: unknown; discountMinor: number };
    const quote = commerceQuoteV2Schema.parse(value.quote);
    const currency = config.market.currency;
    const { grossMinor } = resolveThresholdShipping({ version: 'shipping-threshold.v1', currency,
      flatMinor: config.offer.shippingMinor, freeThresholdMinor }, productPayableMinor);
    assert.deepEqual(value.expectedTotal, { amountMinor: productPayableMinor + grossMinor, currency });
    assert.equal(quote.payableMinor, productPayableMinor + grossMinor);
    assert.equal(value.discountMinor, subtotal - productPayableMinor);
    assert.deepEqual(quote.lines.map(({ sku, quantity, unitBasisMinor, preDiscountMinor }) =>
      ({ sku, quantity, unitBasisMinor, preDiscountMinor })), expectedLines);
    assert.equal(quote.lines.reduce((sum, line) => sum + line.lineTotalMinor, 0), productPayableMinor);
    assert.equal(quote.deliveryBuckets.filter(bucket => bucket.kind === 'shipping').flatMap(bucket => bucket.parts)
      .reduce((sum, part) => sum + part.lineTotalMinor, 0), grossMinor);
  }
});

test('fixture applies the seeded bundle at the one-time threshold and prices shipping after discounts', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const [first, second] = owned.offer.products;
  first!.unitPrice.amountMinor = 3750;
  owned.offer.freeShippingFromMinor = 12000;
  const cart = { schemaVersion: 1, configuration: owned.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: first!.sku, quantity: 2 }, { sku: second!.sku, quantity: 1 }] };
  const clock = Date.UTC(2035, 0, 1);
  const bundled = await fixtureQuote(owned, cart, clock);
  assert.ok(bundled.ok);
  assert.equal(bundled.value.subtotalMinor, 12000);
  assert.equal(bundled.value.discountMinor, 600);
  assert.equal(bundled.value.shippingMinor, 640);
  assert.deepEqual(bundled.value.expectedTotal, { amountMinor: 12040, currency: 'XTS' });

  second!.unitPrice.amountMinor -= 1;
  const belowThreshold = await fixtureQuote(owned, cart, clock);
  assert.ok(belowThreshold.ok);
  assert.equal(belowThreshold.value.subtotalMinor, 11999);
  assert.equal(belowThreshold.value.discountMinor, 0);
  assert.equal(belowThreshold.value.totalMinor, 12639);
});

test('a configured card retains its commercial line, split cents and identical checkout replay', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  // The target ladder includes the full price of two units. Keep it independent of the store's catalogue.
  owned.offer.products[0]!.unitPrice.amountMinor = 3900;
  // Switching the contents below must still allow the same target, so only the accepted selection changes.
  owned.offer.products[1]!.unitPrice.amountMinor = 3900;
  owned.offer.bundleSales = true;
  const sku = owned.offer.products[0]!.sku;
  const pair = { code: 'PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['one_time'] as const,
    contents: [{ sku, quantity: 2 }], fixtureTargetMinor: 7799 };
  owned.offer.purchaseSelectionVersion = 2;
  owned.offer.bundleOffers = [pair];
  owned.offer.shippingMinor = 0;
  const clock = Date.UTC(2035, 0, 1), key = randomUUID();
  const script = createFixtureBindings({ scenario: 'disclosures_and_consent', clock: { now: () => clock }, identifierSeed: key });
  const { bindings } = fixtureActions(script, key, owned, clock, false);
  const context = { config: owned, commandKey: key, actor: { customerRef: null, operatorRef: null } };
  const cart = addBundle(owned, emptyCart(owned), pair, 'one_time', []);
  assert.ok(cart);
  const line = cart.lines[0]!;
  for (const bad of [{ ...line, sku }, { ...line, bundle: { code: 'PAIR', targetPriceMinor: 1 } },
    { ...line, bundle: { code: 'PAIR', choices: [{ sku, quantity: 1, bundle: { code: 'PAIR' } }] } }]) {
    assert.equal(parseCheckoutCart(owned.id, { ...cart, lines: [bad] }).ok, false);
  }
  for (const target of [7800, 7600, 7799]) {
    pair.fixtureTargetMinor = target;
    const result = await dispatchAction(bindings, 'offer.validate', { cart }, context);
    assert.ok(result.ok);
    const value = operationTypes['offer.validate'].result.parse(result.value);
    assert.ok(checkQuoteResponseParity(value, cart).ok);
    assert.equal(value.totalMinor, target);
    assert.equal(value.modeDiscountMinor, 0);
    assert.deepEqual(value.purchaseSelection, cart);
    assert.ok(value.lines.every(part => part.bundleLineKey === line.lineKey && part.bundleIndex === 1));
  }
  const result = await fixtureQuote(owned, cart, clock);
  assert.ok(result.ok);
  assert.deepEqual(result.value.lines.map(part => part.lineMinor), [3900, 3899]);
  const twice = await fixtureQuote(owned, { ...cart, lines: [{ ...line, quantity: 2 }] }, clock);
  assert.ok(twice.ok);
  assert.deepEqual(twice.value.lines.map(part => [part.bundleIndex, part.lineMinor]), [[1,3900],[1,3899],[2,3900],[2,3899]]);
  assert.equal(twice.value.subtotalMinor, 15598);
  const checkout = { cart, email: subject, termsAccepted: true, termsRevision: owned.legal.revision,
    expectedTotal: result.value.expectedTotal, quoteAcceptance: result.value.quoteAcceptance };
  const submit = () => dispatchAction(bindings, 'checkout.create', checkout, context);
  const original = pair.contents;
  pair.contents = [{ sku: owned.offer.products[1]!.sku, quantity: 2 }];
  const moved = await submit();
  assert.ok(!moved.ok && moved.code === 'starter_quote_refresh_required');
  pair.contents = original;
  owned.purchase.stock.quantities[sku] = 1;
  assert.equal((await submit()).ok, false);
  owned.purchase.stock.quantities[sku] = 2;
  const created = await submit();
  assert.ok(created.ok);
  const replay = await submit();
  assert.ok(replay.ok);
  const schema = operationTypes['checkout.create'].result;
  assert.equal(schema.parse(replay.value).orderRef, schema.parse(created.value).orderRef);
  owned.offer.bundleSales = false;
  assert.equal((await fixtureQuote(owned, cart, clock)).ok, false);
  assert.equal(addBundle(owned, emptyCart(owned), pair, 'one_time', []), undefined);
  owned.offer.bundleSales = true;
  delete owned.offer.bundleOffers;
  assert.equal((await fixtureQuote(owned, cart, clock)).ok, false);
});

test('the six-item quiz matches the cart and never subscribes an extra', async () => {
  const config = structuredClone(selectDemoConfiguration());
  config.offer.purchaseSelectionVersion = 2;
  config.offer.bundleOffers = [pick];
  config.quote.acquisition.enabled = false;
  const [a, b, c] = config.offer.products;
  assert.ok(a && b && c);
  const slots = [a.sku, b.sku, c.sku, c.sku, c.sku, c.sku];
  const manual = addBundle(config, emptyCart(config), pick, 'subscription', slots);
  assert.ok(manual);
  const expected = addProduct(config, manual, a, 1);
  assert.equal(expected.schemaVersion, 2);
  const quiz = configureBox(config, slots, a.sku);
  assert.ok(quiz);
  assert.deepEqual(quiz.subscription, expected.subscription);
  assert.deepEqual(quiz.lines.map(({ lineKey, ...line }) => line),
    expected.lines.map(({ lineKey, ...line }) => line));
  const quote = await fixtureQuote(config, quiz, Date.UTC(2035, 0, 1));
  assert.ok(quote.ok);
  assert.equal(quote.value.totalMinor, 11699);
  assert.equal(quote.value.renewalSchedule?.regularTotalMinor, 7799);
  assert.equal(configureBox(config, slots, 'UNKNOWN'), undefined);
  config.offer.products = config.offer.products.map(product =>
    product.sku === a.sku ? { ...product, permittedPurchaseModes: ['subscription'] } : product);
  assert.equal(configureBox(config, slots, a.sku), undefined);
  config.offer.maxUnits = 6;
  assert.ok(configureBox(config, slots));
  assert.equal(configureBox(config, slots, b.sku), undefined);
});

test('a US box draft and one-time product converge with the six-item quiz in either order', () => {
  const store = structuredClone(selectDemoConfiguration());
  Object.assign(store.market, { country: 'US', currency: 'USD' });
  Object.assign(store.purchase, { taxBasis: 'tax_exclusive', taxExclusive: { mode: 'test' } });
  store.offer.purchaseSelectionVersion = 2;
  store.offer.bundleOffers = [pick];
  store.quote.acquisition.enabled = false;
  const [dawn, noon, dusk] = store.offer.products;
  assert.ok(dawn && noon && dusk);
  const slots = [dawn.sku, dawn.sku, dusk.sku, dusk.sku, dusk.sku, dusk.sku];
  const sample = addProduct(store, emptyCart(store), noon, 1);
  assert.equal(sample.schemaVersion, 1);
  const productFirst = addBundle(store, sample, pick, 'subscription', slots);
  assert.ok(productFirst);
  assert.equal(productFirst.lines.length, 2);
  assert.equal(validateCheckoutCart(store, productFirst).ok, true);
  const draft = addBundle(store, emptyCart(store), pick, 'subscription', slots);
  assert.ok(draft);
  assert.equal(validateCheckoutCart(store, draft, store.offer.products, 'bundle_only').ok, true);
  assert.equal(validateCheckoutCart(store, draft).ok, false);
  assert.equal(configureBox(store, slots), undefined);
  const boxFirst = addProduct(store, draft, noon, 1);
  assert.equal(boxFirst.schemaVersion, 2);
  const quiz = configureBox(store, slots, noon.sku);
  assert.ok(quiz);
  for (const selection of [boxFirst, productFirst]) {
    assert.equal(validateCheckoutCart(store, selection).ok, true);
    assert.deepEqual(selection.subscription, quiz.subscription);
    assert.deepEqual(selection.lines.map(({ lineKey, ...line }) => line), quiz.lines.map(({ lineKey, ...line }) => line));
  }
  assert.equal(addBundle(store, { ...sample, mode: 'subscription', cadenceDays: 28 }, pick, 'subscription', slots), undefined);
  assert.equal(addBundle(store, sample, pick, 'one_time', slots), undefined);
  store.market.country = 'ZZ';
  assert.equal(addBundle(store, sample, pick, 'subscription', slots), undefined);
});

test('a selectable subscription enforces 2 + 4 per set and leaves a loose unit out of renewal', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const [a, b, c] = owned.offer.products.map(product => product.sku) as [string, string, string];
  const kit = { code: 'SIX', title: { en: 'Six', pl: 'Sześć' }, permittedPurchaseModes: ['subscription'] as const,
    contents: { pricing: 'sum' as const, groups: [{ quantity: 2, skus: [a, c] }, { quantity: 4, skus: [b] }] } };
  owned.offer.purchaseSelectionVersion = 2;
  owned.quote.acquisition.enabled = false;
  owned.offer.shippingMinor = 0;
  const previous = { ...kit, contents: { ...kit.contents, groups: [{ quantity: 3, skus: [a, c] }, { quantity: 3, skus: [b] }] } };
  owned.offer.bundleOffers = [previous];
  const quiz = (...slots: string[]) => addBundle(owned, emptyCart(owned), previous, 'subscription', slots);
  const original = quiz(a,a,a,b,b,b);
  assert.ok(original && validateCheckoutCart(owned, original).ok);
  owned.offer.bundleOffers = [kit];
  assert.deepEqual(validateCheckoutCart(owned, original), { ok: false, issues: [{ code: 'cart_invalid' }] });
  assert.equal(quiz(a,a,a,b,b,b), undefined);
  assert.ok(quiz(a,c,b,b,b,b));
  assert.deepEqual(bundleSlots(kit), [[a,c],[a,c],[b],[b],[b],[b]]);
  const select = (...slots: string[]) => addBundle(owned, emptyCart(owned), kit, 'subscription', slots);
  for (const slots of [[a,b,b,b,b],[a,a,a,b,b,b,b],[a,a,a,b,b,b]]) assert.equal(select(...slots), undefined);
  const cart = select(a,c,b,b,b,b);
  assert.ok(cart);
  const mixed = addProduct(owned, cart, owned.offer.products[0]!, 1);
  assert.ok(validateCheckoutCart(owned, mixed).ok);
  const clock = Date.UTC(2035, 0, 1);
  const result = await fixtureQuote(owned, mixed, clock);
  assert.ok(result.ok);
  assert.ok(checkQuoteResponseParity(result.value, mixed).ok);
  assert.match(result.value.renewalNotice!.renderedDisclosure, /SIX × 1/);
  const renewal = result.value.totalMinor - 3900;
  assert.equal(result.value.renewalSchedule?.nextTotalMinor, renewal);
  assert.equal(result.value.renewalSchedule?.regularTotalMinor, renewal);
  const swapped = await fixtureQuote(owned, select(a,a,b,b,b,b), clock);
  assert.ok(swapped.ok);
  assert.notEqual(swapped.value.totalMinor, renewal);
  assert.equal(checkQuoteResponseParity(swapped.value, mixed).ok, false);
});

test('fixture v2 prices each line and retains only recurring items for the next delivery', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const clock = Date.UTC(2035, 0, 1);
  const [first, second] = owned.offer.products;
  const lines = [
    { lineKey: 'a', mode: 'subscription', sku: first!.sku, quantity: 1 },
    { lineKey: 'b', mode: 'one_time', sku: first!.sku, quantity: 1 },
    { lineKey: 'c', mode: 'one_time', sku: second!.sku, quantity: 1 },
  ];
  const cart = { schemaVersion: 2, configuration: owned.id, lines,
    subscription: { offerVersion: 'classic', cadenceDays: owned.offer.defaultCadenceDays } };
  owned.offer.purchaseSelectionVersion = 2;
  owned.offer.freeShippingFromMinor = 6000;
  owned.offer.fixtureSubscriptionFreeShippingFromMinor = 2_147_483_647;
  owned.quote.acquisition.enabled = true;
  assert.deepEqual(await fixtureQuote(owned, cart, clock), { ok: false, code: 'purchase_mode_unavailable' });
  owned.quote.acquisition.enabled = false;
  const key = randomUUID();
  const script = createFixtureBindings({ scenario: 'disclosures_and_consent', clock: { now: () => clock }, identifierSeed: key });
  const { bindings } = fixtureActions(script, key, owned, clock, false);
  const result = await dispatchAction(bindings, 'offer.validate', { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY },
    { config: owned, commandKey: key, actor: { customerRef: null, operatorRef: null } });
  assert.ok(result.ok);
  const value = operationTypes['offer.validate'].result.parse(result.value);
  assert.deepEqual(value.purchaseSelection, cart);
  const review = checkoutQuoteReview(value);
  assert.ok(review && review.acceptance?.startsWith('fixture:'));
  assert.deepEqual(value.lines.map(({ lineKey, sku, quantity, mode }) => ({ lineKey, sku, quantity, mode })), lines);
  assert.equal(value.totalMinor, 12100);
  assert.equal(value.shippingMinor, 0);
  assert.equal(value.renewalSchedule?.nextTotalMinor, 4340);
  assert.equal(value.renewalSchedule?.nextShippingMinor, 640);
  assert.equal(value.renewalSchedule?.regularTotalMinor, 4340);
  const checkout = { cart, email: subject, termsAccepted: true, termsRevision: owned.legal.revision,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY, expectedTotal: review.total,
    quoteAcceptance: review.acceptance, ...value.renewalNotice };
  const context = { config: owned, commandKey: key, actor: { customerRef: null, operatorRef: null } };
  const swapped = { ...cart, lines: [{ ...lines[0]!, mode: 'one_time' }, { ...lines[1]!, mode: 'subscription' }, lines[2]!] };
  const changed = await dispatchAction(bindings, 'checkout.create', { ...checkout, cart: swapped }, context);
  assert.ok(!changed.ok && changed.code === 'starter_quote_refresh_required');
  assert.ok((await dispatchAction(bindings, 'checkout.create', checkout, context)).ok);
  const once = await fixtureQuote(owned, { schemaVersion: 2, configuration: owned.id, lines: lines.slice(1) }, clock);
  assert.ok(once.ok);
  assert.equal(once.value.totalMinor, 8400);
  assert.equal(once.value.renewalSchedule, undefined);
  delete owned.offer.purchaseSelectionVersion;
  assert.equal(fixtureActions(script, key, owned, clock, false).bindings.sandboxPayments, undefined);
  assert.deepEqual(await fixtureQuote(owned, cart, clock), { ok: false, code: 'purchase_mode_unavailable' });
});

test('fixture renewal quotes keep the second charge, shipping threshold and regular cadence distinct', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const clock = Date.UTC(2035, 0, 1);
  // One Dawn + Noon pair lists at 8400. The regular subscription unit prices sum to 7970.
  const regularDays = owned.quote.acquisition.graduationCadenceDays;
  const introDays = owned.offer.cadenceDays.find(days => days !== regularDays) ?? owned.offer.defaultCadenceDays;
  for (const [quantity, cadenceDays] of [[1, regularDays], [1, introDays], [3, introDays]] as const) {
    const cart = { schemaVersion: 1, configuration: owned.id, mode: 'subscription', cadenceDays,
      lines: owned.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity })) };
    const result = await fixtureQuote(owned, cart, clock);
    assert.ok(result.ok);
    const value = operationTypes['offer.validate'].result.parse(result.value);
    const { renewalSchedule: schedule, renewalNotice: notice, quoteView } = value;
    assert.ok(schedule && notice && quoteView);
    assert.equal(value.totalMinor, 6384 * quantity);
    assert.equal(schedule.nextTotalMinor, 7392 * quantity);
    assert.equal(schedule.regularTotalMinor, 7970 * quantity);
    assert.equal(schedule.regularCadenceDays, regularDays);
    assert.deepEqual(quoteView.recurringTotal, toDisplayAmount(schedule.nextTotalMinor, value.currency));
    assert.equal(quoteView.disclosures.find(item => item.kind === 'regular')?.cadenceDays, regularDays);
    assert.ok(notice.disclosureVersion.includes(schedule.revision));
    const locale = owned.market.defaultLocale;
    assert.ok(notice.renderedDisclosure.includes({
      en: `after another ${cadenceDays} days`, pl: `po kolejnych ${cadenceDays} dniach`,
    }[locale]));
    assert.ok(notice.renderedDisclosure.includes({ en: `every ${regularDays} days`, pl: `co ${regularDays} dni` }[locale]));
  }

  owned.offer.freeShippingFromMinor = 7500;
  const cart = { schemaVersion: 1, configuration: owned.id, mode: 'subscription', cadenceDays: introDays,
    lines: owned.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity: 1 })) };
  const discounted = await fixtureQuote(owned, cart, clock);
  assert.ok(discounted.ok);
  const schedule = discounted.value.renewalSchedule;
  assert.ok(schedule);
  assert.equal(schedule.nextTotalMinor, 7392 + 640);
  assert.equal(schedule.nextShippingMinor, 640);
  assert.equal(schedule.regularTotalMinor, 7970);
  assert.equal(schedule.regularShippingMinor, 0);

  // Custom shipping charges subscriptions even when a one-time order ships free.
  owned.offer.fixtureSubscriptionFreeShippingFromMinor = 2_147_483_647;
  const paid = await fixtureQuote(owned, cart, clock);
  assert.ok(paid.ok && paid.value.renewalSchedule);
  assert.equal(paid.value.renewalSchedule.regularTotalMinor, 7970 + 640);
  const once = await fixtureQuote(owned, { ...cart, mode: 'one_time', cadenceDays: null }, clock);
  assert.ok(once.ok);
  assert.equal(once.value.shippingMinor, 0);
  owned.offer.fixtureSubscriptionFreeShippingFromMinor = 0;
  const free = await fixtureQuote(owned, cart, clock);
  assert.ok(free.ok && free.value.renewalSchedule);
  assert.equal(free.value.totalMinor, 6384);
  assert.equal(free.value.renewalSchedule.nextTotalMinor, 7392);
  delete owned.offer.fixtureSubscriptionFreeShippingFromMinor;

  owned.quote.acquisition.enabled = false;
  const regular = await fixtureQuote(owned, cart, clock);
  assert.ok(regular.ok && regular.value.renewalSchedule && regular.value.renewalNotice);
  assert.equal(regular.value.renewalSchedule.nextTotalMinor, 7970);
  assert.equal(regular.value.renewalSchedule.regularCadenceDays, introDays);
  assert.equal(regular.value.renewalSchedule.changesAfterSecond, false);
  assert.ok(!regular.value.quoteView.disclosures.some(item => item.kind === 'regular'));

  for (const product of owned.offer.products.slice(0, 2)) product.unitPrice.amountMinor = 1_900_000_000;
  assert.deepEqual(await fixtureQuote(owned, cart, clock), { ok: false, code: 'starter_quote_unavailable' });
  assert.ok((await fixtureQuote(owned, { ...cart, mode: 'one_time', cadenceDays: null }, clock)).ok);
});

test('fixture matches inclusive display VAT and keeps Quote V2 component tax evidence', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  owned.purchase.tax.vatRateBps = 2300;
  const cart = { schemaVersion: 1, configuration: owned.id, mode: 'subscription', cadenceDays: owned.offer.defaultCadenceDays,
    lines: owned.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity: 1 })) };
  const clock = Date.UTC(2035, 0, 1);
  const active = await fixtureQuote(owned, cart, clock);
  assert.ok(active.ok);
  assert.equal(active.value.subtotalMinor, 7970);
  assert.equal(active.value.discountMinor, 1586);
  assert.equal(active.value.totalMinor, 6384);
  assert.equal(active.value.taxMinor, 1193);
  const estimate = commerceQuoteV2Schema.parse(active.value.quote);
  assert.equal(estimate.taxTotal, 1194);
  assert.deepEqual(estimate.lines.map(line => line.lineTotalMinor), [2964, 3420]);

  owned.quote.acquisition.effectiveFrom = new Date(clock).toISOString();
  owned.quote.acquisition.effectiveTo = new Date(clock + 1000).toISOString();
  assert.deepEqual(await fixtureQuote(owned, cart, clock - 1), { ok: false, code: 'acquisition_terms_not_effective' });
  assert.deepEqual(await fixtureQuote(owned, cart, clock), active);
  assert.deepEqual(await fixtureQuote(owned, cart, clock + 1000), { ok: false, code: 'acquisition_terms_not_effective' });

  owned.quote.acquisition.effectiveFrom = '2035-01-01T01:00:00+01:00';
  const pendingBenefit = await fixtureQuote(owned, cart, clock);
  assert.ok(pendingBenefit.ok);
  assert.equal(pendingBenefit.value.discountMinor, 0);
  assert.equal(pendingBenefit.value.totalMinor, 7970);

  owned.quote.acquisition.enabled = false;
  const disabled = await fixtureQuote(owned, cart, clock + 1000);
  assert.ok(disabled.ok);
  assert.equal(disabled.value.discountMinor, 0);
  assert.equal(disabled.value.totalMinor, 7970);
  assert.equal(disabled.value.taxMinor, 1490);
});

test('demo journey: fixture price review updates both the Quote V2 estimate and the accepted total', async () => {
  const host = await defaultFixtureHost();
  const { cookie } = await host.open('/api/fixtures/state/checkout.price_changed');
  const input = purchase();
  const before = (await host.action('offer.validate', input, cookie)).value;
  const submit = (expectedTotal: unknown) => host.action('checkout.create', { ...input, expectedTotal }, cookie);
  assert.equal((await submit(before.expectedTotal)).code, 'starter_quote_price_changed');
  const after = (await host.action('offer.validate', input, cookie)).value;
  const quote = commerceQuoteV2Schema.parse(after.quote);
  assert.deepEqual(after.lines, before.lines);
  assert.equal(after.shippingMinor, before.shippingMinor + 1);
  assert.equal(quote.payableMinor, before.expectedTotal.amountMinor + 1);
  assert.equal(after.expectedTotal.amountMinor, quote.payableMinor);
  assert.equal((await submit(after.expectedTotal)).ok, true);
});

test('demo journey: CLI origins admit their own requests and keep sessions on different ports separate', async t => {
  const first = 'https://preview.example.test';
  const second = `${first}:8443`;
  const host = await start(t, [...fixtureArgs, '--public-origin', `${first}:443/`, '--public-origin', second]);
  const at = (origin: string) => ({ host: new URL(origin).host });
  const path = '/api/fixtures/state/checkout.declined';
  const a = await host.get(path, undefined, at(first));
  assert.equal(a.status, 303);
  assert.equal(new URL(a.headers.get('location')!).origin, first);
  const firstCookie = a.headers.get('set-cookie')!.split(';')[0]!;
  const b = await host.get(path, firstCookie, at(second));
  assert.equal(b.status, 303);
  assert.equal(new URL(b.headers.get('location')!).origin, second);
  const secondCookie = b.headers.get('set-cookie')!.split(';')[0]!;
  assert.notEqual(firstCookie.split('=')[0], secondCookie.split('=')[0]);
  const observer = '/api/fixtures/observer?subject=address';
  assert.equal((await host.get(observer, firstCookie, at(second))).status, 404);
  for (const origin of [first, second]) assert.equal((await host.get(observer, `${firstCookie}; ${secondCookie}`, at(origin))).status, 200);
  assert.equal((await host.get(path, undefined, { ...at(first), 'x-forwarded-host': 'unlisted.example.test' })).status, 303);
  assert.equal((await host.get(path, undefined, { host: 'unlisted.example.test', 'x-forwarded-host': at(first).host })).status, 403);
  const action = await host.request('/api/actions/application.status', {
    ...at(first), origin: second, 'x-forwarded-host': at(second).host, 'x-forwarded-proto': 'https',
    'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': randomUUID(),
  }, '{}');
  assert.equal(action.status, 403);
  assert.equal((await action.json()).code, 'starter_same_origin_required');
});

test('demo journey: a development proxy opens a fixture session on its own origin', async t => {
  const authority = 'localhost:4321';
  const origin = `http://${authority}`;
  const host = await start(t, [...fixtureArgs, '--dev-origin', origin]);
  const opened = await host.get('/api/fixtures/state/account.signed_in', undefined, { host: authority });
  assert.equal(opened.status, 303);
  assert.equal(new URL(opened.headers.get('location')!).origin, origin);
  const cookie = opened.headers.get('set-cookie')!.split(';')[0]!;
  const account = await host.request('/api/actions/account.read', {
    host: authority, origin, cookie, 'content-type': 'application/json',
    'x-starter-request': '1', 'idempotency-key': randomUUID(),
  }, '{}');
  assert.equal(account.status, 200);
  assert.equal((await account.json()).ok, true);
});

test('demo journey: framed fixture permits one ancestor and issues a partitioned session cookie', async t => {
  const preview = 'https://preview.example.test', frame = 'https://editor.example.test:8443';
  const host = await start(t, [...fixtureArgs, '--public-origin', preview, '--fixture-frame-ancestor', `${frame}/`]);
  const response = await host.get('/', undefined, { host: new URL(preview).host });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('content-security-policy')?.split('; ').find(directive => directive.startsWith('frame-ancestors ')),
    `frame-ancestors ${frame}`);
  assert.equal(response.headers.has('x-frame-options'), false);
  assert.match(response.headers.get('set-cookie')!, /^openlup_fixture=[0-9a-f-]+; Path=\/; HttpOnly; SameSite=None; Secure; Partitioned$/u);
  const paymentModule = await host.get('/api/payment-element.js', undefined, { host: new URL(preview).host });
  assert.equal(paymentModule.status, 200);
  assert.equal(paymentModule.headers.get('content-security-policy'), response.headers.get('content-security-policy'));
  assert.equal(paymentModule.headers.has('x-frame-options'), false);
  assert.equal(await paymentModule.text(), 'export { paymentElement } from "/assets/fixture-payment-element.js";\n');
});

test('CLI refuses incompatible origin and framing options before opening a listener', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const db = ['--database-url', 'postgresql://starter_runtime@database/neutral_store'];
  const dbFile = ['--database-url-file', 'unused'];
  const origin = ['--public-origin', 'https://preview.example.test'];
  const frame = ['--fixture-frame-ancestor', 'https://editor.example.test'];
  for (const [args, code] of [
    [[...db, ...origin], 'starter_host_origin_options_database_forbidden'],
    [[...frame, ...db], 'starter_host_origin_options_database_forbidden'],
    [[...dbFile, ...origin], 'starter_host_origin_options_database_forbidden'],
    [[...frame, ...dbFile], 'starter_host_origin_options_database_forbidden'],
    [[...fixtureArgs, ...db, ...origin, ...frame], 'starter_fixture_credentials_forbidden'],
    [[...fixtureArgs, ...dbFile, ...origin, ...frame], 'starter_fixture_credentials_forbidden'],
    [[...frame], 'starter_fixture_option_requires_mode'],
    [[...fixtureArgs, ...frame], 'starter_fixture_frame_https_required'],
    [[...fixtureArgs, ...origin, '--public-origin', 'http://localhost:4321', ...frame], 'starter_fixture_frame_https_required'],
    [[...fixtureArgs, ...origin, '--fixture-frame-ancestor', 'https://editor.example.test/other'], 'starter_fixture_frame_ancestor_invalid'],
    [[...fixtureArgs, ...origin, '--fixture-frame-ancestor', 'https://editor.example.test;policy'], 'starter_fixture_frame_ancestor_invalid'],
    [[...fixtureArgs, ...origin, '--public-origin', 'https://preview.example.test:443/'], 'starter_public_origin_authority_duplicate'],
    [['--public-origin', 'http://preview.example.test'], 'starter_public_origin_tls_required'],
    [[...origin, ...origin], 'starter_argument_duplicate'],
  ] as const) {
    const result = await children.run(process.execPath, [...useDemoStore, 'host/server.ts', ...args], { cwd: root });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(code, 'u'));
    assert.equal(result.stdout, '');
  }
  assert.throws(() => parseHostArguments(origin, true, true), /starter_host_origin_options_database_forbidden/u);
  assert.throws(() => parseHostArguments([...fixtureArgs, ...frame], true, true), /starter_fixture_credentials_forbidden/u);
});

test('production builds exclude fixture payment code and only fixture hosts serve its asset', async t => {
  const dist = mkdtempSync(join(tmpdir(), 'openlup-starter-dist-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  const { build } = await import('vite');
  await build({ root, logLevel: 'error', build: { outDir: dist, sourcemap: true } });
  const files = readdirSync(dist, { recursive: true, encoding: 'utf8' });
  assert.ok(!files.some(file => file.endsWith('fixture-payment-element.js')));
  const maps = files.filter(file => file.endsWith('.js.map'));
  assert.ok(maps.length > 0);
  for (const map of maps) {
    const { sources } = JSON.parse(readFileSync(join(dist, map), 'utf8')) as { sources: string[] };
    for (const source of sources) assert.doesNotMatch(source, /storefront\/testing|fixture-browser/u);
  }
  // An old asset in a supplied client build must still stay behind the fixture route.
  writeFileSync(join(dist, fixtureAsset), 'export const staleAsset = true;');
  const preview = await start(t, ['--static-root', dist]);
  assert.equal((await preview.get(fixtureAsset)).status, 404);
  assert.equal((await preview.get('/assets/%66ixture-payment-element.js')).status, 404);

  await build({ root, logLevel: 'error', mode: 'fixture' });
  const defaultFixture = await start(t, fixtureArgs);
  const customFixture = await start(t, [...fixtureArgs, '--static-root', dist]);
  const defaultAsset = await defaultFixture.get(fixtureAsset);
  const customAsset = await customFixture.get(fixtureAsset);
  assert.equal(defaultAsset.status, 200);
  assert.equal(customAsset.status, 200);
  assert.match(customAsset.headers.get('content-type') ?? '', /^text\/javascript/u);
  const code = await defaultAsset.text();
  assert.match(code, /fixture\.invalid/u);
  assert.equal(await customAsset.text(), code);
  assert.match(await (await customFixture.get('/checkout')).text(), /data-openlup-fixture-banner/u);
});

test('startup refuses credential options, ambiguous exposure and unsupported defaults', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  for (const [args, code] of [
    [['--database-url', 'postgresql://starter_runtime@database/neutral_store'], 'starter_fixture_credentials_forbidden'],
    [['--database-url-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--quote-acceptance-key-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--catalogue-publication-password-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--static-root', 'package.json'], 'starter_static_root_invalid'],
    [['--listen', '0.0.0.0'], 'starter_fixture_non_loopback_forbidden'],
    [['--fixture-default-state', 'unknown'], 'starter_fixture_state_unknown'],
    [['--fixture-default-state', 'checkout.tax_added'], 'starter_fixture_tax_adapter_required'],
  ] as const) {
    const result = await children.run(process.execPath, [...useDemoStore, 'host/server.ts', '--configuration', config.id, ...fixtureArgs, ...args], { cwd: root });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, 'u'));
    assert.equal(result.stdout, '');
  }
  assert.equal(parseHostArguments([...fixtureArgs, '--allow-fixture-non-loopback', '--listen', '0.0.0.0']).listen, '0.0.0.0');
  assert.equal(parseHostArguments([...fixtureArgs, '--port', '0']).port, 0);
  assert.throws(() => parseHostArguments([...fixtureArgs, '--port', '0', '--database-url-file', 'unused']), /starter_fixture_credentials_forbidden/u);
  assert.throws(() => parseHostArguments(['--port', '0'], true, true), /starter_port_invalid/u);
  assert.throws(() => parseHostArguments(['--port', '0', '--database-url-file', 'unused']), /starter_port_invalid/u);
  assert.throws(() => parseHostArguments(['--port', '0', '--listen', '0.0.0.0']), /starter_port_invalid/u);
  {
    const exposed = await start(t, [...fixtureArgs, '--listen', '0.0.0.0', '--allow-fixture-non-loopback']);
    assert.equal((await exposed.get('/api/config')).status, 200);
    const retry = await start(t, [...fixtureArgs, '--fixture-default-state', 'checkout.declined_retry_same_attempt']);
    const { cookie, target } = await retry.open('/');
    assert.equal((await retry.action('checkout.read', { token: target.searchParams.get('token') }, cookie)).value.attemptState, 'refused');
  }
  const missing = pathToFileURL(join(proofDirectory, 'missing.json'));
  await assert.rejects(() => createFixtureHost(config, undefined, missing), /starter_fixture_proof_unreadable/u);
});

test('demo journey: fixture state APIs, dot-in-slug routing, data CSP, partitioned cookies, dependencies pins, and single-port Vite dev', { timeout: childTestTimeoutMs }, async t => {
  const apiServer = createApplication(undefined, config, 0, {
    dataMode: 'fixture',
    fixture: await createFixtureHost(config, 'browse.default', demoProofFile),
  });
  apiServer.listen(0, '127.0.0.1');
  await once(apiServer, 'listening');
  t.after(async () => {
    apiServer.closeIdleConnections();
    apiServer.closeAllConnections();
    await new Promise<void>(resolve => apiServer.close(() => resolve()));
  });
  const apiAddress = apiServer.address();
  assert.ok(apiAddress && typeof apiAddress !== 'string');
  const apiOrigin = `http://127.0.0.1:${apiAddress.port}`;
  const listResponse = await fetch(`${apiOrigin}/api/fixtures/states`);
  assert.equal(listResponse.status, 200);
  const listed = await listResponse.json();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.states, fixtureStateList());
  const postStates = await fetch(`${apiOrigin}/api/fixtures/states`, {
    method: 'POST', headers: { origin: apiOrigin, 'content-type': 'application/json', 'x-starter-request': '1' }, body: '{}',
  });
  assert.equal(postStates.status, 405);
  await postStates.body?.cancel();
  const getState = await fetch(`${apiOrigin}/api/fixtures/state`);
  assert.equal(getState.status, 405);
  await getState.body?.cancel();

  const framedPublicOrigin = 'https://preview.example.test';
  const framedHost = await start(t, [...fixtureArgs, '--public-origin', framedPublicOrigin, '--fixture-frame-ancestor', 'https://studio.example.test']);
  const framedPost = (payload: string) => framedHost.request('/api/fixtures/state', {
    host: 'preview.example.test', origin: framedPublicOrigin, 'content-type': 'application/json', 'x-starter-request': '1',
  }, payload);
  assert.equal((await framedPost('{}')).status, 400);
  assert.equal((await framedPost(JSON.stringify({ stateId: 'unknown' }))).status, 404);
  assert.equal((await framedPost(JSON.stringify({ stateId: 'checkout.tax_added' }))).status, 409);

  const pendingResponse = await framedPost(JSON.stringify({ stateId: 'checkout.pending_attempt' }));
  assert.equal(pendingResponse.status, 200);
  const pendingCookieHeader = pendingResponse.headers.get('set-cookie') ?? '';
  assert.match(pendingCookieHeader, /^openlup_fixture=[0-9a-f-]+; Path=\/; HttpOnly; SameSite=None; Secure; Partitioned$/u);
  const cspHeader = pendingResponse.headers.get('content-security-policy') ?? '';
  assert.match(cspHeader, /img-src 'self' data:/u);
  assert.match(cspHeader, /font-src 'self' data:/u);
  assert.match(cspHeader, /frame-ancestors https:\/\/studio\.example\.test/u);
  const pendingJson = await pendingResponse.json();
  assert.equal(pendingJson.ok, true);
  assert.equal(pendingJson.state, 'checkout.pending_attempt');
  const pendingCookie = pendingCookieHeader.split(';')[0]!;
  const pendingToken = new URL(pendingJson.target, framedPublicOrigin).searchParams.get('token');
  assert.ok(pendingToken);
  const checkoutReadRes = await framedHost.request('/api/actions/checkout.read', {
    host: 'preview.example.test', origin: framedPublicOrigin, 'content-type': 'application/json',
    'x-starter-request': '1', 'idempotency-key': randomUUID(), cookie: pendingCookie,
  }, JSON.stringify({ token: pendingToken }));
  assert.equal((await checkoutReadRes.json()).value.attemptState, 'indeterminate');

  const staticBuild = await mkdtemp(join(tmpdir(), 'openlup-dot-slug-'));
  t.after(() => rm(staticBuild, { recursive: true, force: true }));
  await writeFile(join(staticBuild, 'index.html'), '<!doctype html><html><body><div>Storefront</div></body></html>');
  const dotSlugHost = await start(t, [...fixtureArgs, '--static-root', staticBuild]);
  const dotSlug = await dotSlugHost.get('/products/d3-2.5mg');
  assert.equal(dotSlug.status, 200);
  assert.equal(dotSlug.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.match(await dotSlug.text(), /data-openlup-fixture-banner/u);
  for (const missing of [
    '/assets/missing.js',
    '/assets/missing',
    '/_owned-client/assets/missing',
    '/missing.woff2',
    '/client/missing.ts',
    '/missing-view.tsx',
    '/@id/missing',
    '/node_modules/missing/index.js',
  ]) {
    const asset = await dotSlugHost.get(missing);
    assert.equal(asset.status, 404, missing);
    assert.equal(asset.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await asset.json()).code, 'starter_asset_unavailable');
  }
  const scriptFetchMissing = await fetch(`${dotSlugHost.origin}/missing-extensionless-module`, {
    headers: { 'Sec-Fetch-Dest': 'script' },
  });
  assert.equal(scriptFetchMissing.status, 404);
  assert.equal((await scriptFetchMissing.json()).code, 'starter_asset_unavailable');

  // Application-mode client admission reads both dependencies and devDependencies.
  const depDir = await mkdtemp(join(tmpdir(), 'openlup-client-deps-'));
  t.after(() => rm(depDir, { recursive: true, force: true }));
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const relocatedPkg = {
    ...rootPkg,
    dependencies: { ...rootPkg.dependencies, react: rootPkg.devDependencies.react, 'react-dom': rootPkg.devDependencies['react-dom'] },
    devDependencies: Object.fromEntries(Object.entries(rootPkg.devDependencies).filter(([k]) => k !== 'react' && k !== 'react-dom')),
  };
  const lockPackages = Object.fromEntries(
    ['react', 'react-dom', '@types/react', '@types/react-dom', 'typescript', 'vite']
      .map(name => [`node_modules/${name}`, { version: rootPkg.devDependencies[name] }]),
  );
  await writeFile(join(depDir, 'package.json'), JSON.stringify(relocatedPkg));
  await writeFile(join(depDir, 'package-lock.json'), JSON.stringify({ packages: lockPackages }));
  await mkdir(join(depDir, 'owned/client/src'), { recursive: true });
  await writeFile(join(depDir, 'owned/client/tsconfig.json'), '{}');
  for (const [pkgName, entryFiles] of [
    ['react', ['package.json', 'jsx-runtime.js', 'jsx-dev-runtime.js']],
    ['react-dom', ['package.json', 'client.js']],
    ['@types/react', ['package.json', 'index.d.ts', 'jsx-runtime.d.ts', 'jsx-dev-runtime.d.ts']],
    ['@types/react-dom', ['package.json', 'index.d.ts', 'client.d.ts']],
    ['typescript', ['package.json', 'bin/tsc']],
    ['vite', ['package.json', 'index.js', 'bin/vite.js', 'dist/node/index.js']],
  ] as const) {
    for (const rel of entryFiles) {
      const dest = join(depDir, 'node_modules', pkgName, rel);
      await mkdir(join(dest, '..'), { recursive: true });
      if (rel === 'package.json') {
        const version = rootPkg.devDependencies[pkgName];
        const meta = pkgName === 'typescript' ? { name: pkgName, version, bin: { tsc: 'bin/tsc' } }
          : pkgName === 'vite' ? { name: pkgName, version, main: 'index.js', exports: { '.': './dist/node/index.js' }, bin: { vite: 'bin/vite.js' } }
          : pkgName.startsWith('@types/') ? { name: pkgName, version, types: 'index.d.ts' }
          : { name: pkgName, version, exports: pkgName === 'react' ? { '.': './jsx-runtime.js', './jsx-runtime': './jsx-runtime.js', './jsx-dev-runtime': './jsx-dev-runtime.js' } : { '.': './client.js', './client': './client.js' } };
        await writeFile(dest, JSON.stringify(meta));
      } else {
        await writeFile(dest, '');
      }
    }
  }
  const admitted = admitApplicationClient(depDir, {
    directory: join(depDir, 'owned/client'), output: join(depDir, 'owned/client/dist'),
    outputPath: 'owned/client/dist', paths: 'all', buildCommand: 'vite build', dependencyMode: 'application',
  });
  assert.ok(admitted?.viteModule.endsWith('dist/node/index.js'));

  // Direct single-port Vite middleware + HMR attachment on host HTTP server.
  const viteSlot: ViteDevSlot = {};
  const viteServer = createApplication(undefined, config, 0, {
    dataMode: 'fixture',
    fixture: await createFixtureHost(config, 'browse.default', demoProofFile),
  }, undefined, viteSlot);
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    root,
    appType: 'custom',
    optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, hmr: { server: viteServer }, allowedHosts: ['127.0.0.1', 'localhost'], watch: { ignored: ['**/*'] } },
  });
  viteSlot.current = {
    root,
    middlewares: (request, response, next) => { vite.middlewares(request, response, next); },
    transformIndexHtml: (url, html) => vite.transformIndexHtml(url, html),
    close: () => vite.close(),
  };
  viteServer.listen(0, '127.0.0.1');
  await once(viteServer, 'listening');
  try {
    const addr = viteServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const singleOrigin = `http://127.0.0.1:${addr.port}`;
    const [viteClient, spaRoute, missingJs] = await Promise.all([
      fetch(`${singleOrigin}/@vite/client`),
      fetch(`${singleOrigin}/products/d3-2.5mg`),
      fetch(`${singleOrigin}/assets/missing.js`),
    ]);
    assert.equal(viteClient.status, 200);
    assert.match(await viteClient.text(), /createHotContext|updateStyle/u);
    assert.equal(spaRoute.status, 200);
    assert.match(await spaRoute.text(), /\/@vite\/client/u);
    await missingJs.body?.cancel();
    assert.equal(missingJs.status, 404);
  } finally {
    await vite.close();
    viteServer.closeIdleConnections();
    viteServer.closeAllConnections();
    await new Promise<void>(resolve => viteServer.close(() => resolve()));
  }

  // CLI dev.mjs --serve-single-port starts once (no double-start EADDRINUSE) and serves Vite + SPA routes
  // without leaking inherited OPENLUP_DEV_DATA_MODE=fixture into preview transforms.
  const scope = childScope(t, childTestTimeoutMs);
  const cliChild = scope.watch(process.execPath, ['--experimental-strip-types', ...useDemoStore, 'dev.mjs', '--serve-single-port', '--port', '0'], {
    cwd: root, env: { ...env, OPENLUP_DEV_DATA_MODE: 'fixture' },
  });
  let cliStderr = '';
  cliChild.child.stderr?.on('data', chunk => { cliStderr += String(chunk); });
  try {
    const line = await cliChild.line(/^Neutral store local candidate:\s+http:\/\/127\.0\.0\.1:\d+$/u);
    const cliOrigin = line.replace(/^Neutral store local candidate:\s+/u, '').trim();
    const [cliSpa, cliIndex, cliVite, cliContinuation, cliMissing, cliMissingTs, cliScriptHeader] = await Promise.all([
      fetch(`${cliOrigin}/products/d3-2.5mg`),
      fetch(`${cliOrigin}/index.html`),
      fetch(`${cliOrigin}/@vite/client`),
      fetch(`${cliOrigin}/client/pages/checkout-continuation-view.ts`),
      fetch(`${cliOrigin}/assets/missing.js`),
      fetch(`${cliOrigin}/client/missing.ts`),
      fetch(`${cliOrigin}/missing-extensionless`, { headers: { 'Sec-Fetch-Dest': 'script' } }),
    ]);
    assert.equal((cliSpa.headers.get('content-security-policy') ?? '').includes('data:'), false);
    const cliSpaHtml = await cliSpa.text();
    assert.equal(cliSpa.status, 200);
    assert.match(cliSpaHtml, /\/@vite\/client/u);
    assert.doesNotMatch(cliSpaHtml, /data-openlup-fixture-banner/u);
    assert.equal(cliIndex.status, 200);
    assert.match(await cliIndex.text(), /\/@vite\/client/u);
    assert.equal(cliVite.status, 200);
    await cliVite.body?.cancel();
    const cliContinuationJs = await cliContinuation.text();
    assert.equal(cliContinuation.status, 200, cliContinuationJs);
    assert.match(cliContinuation.headers.get('content-type') ?? '', /javascript/u);
    assert.match(cliContinuationJs, /\/api\/payment-element\.js/u);
    assert.equal(cliMissing.status, 404);
    await cliMissing.body?.cancel();
    assert.equal(cliMissingTs.status, 404);
    assert.equal((await cliMissingTs.json()).code, 'starter_asset_unavailable');
    assert.equal(cliScriptHeader.status, 404);
    assert.equal((await cliScriptHeader.json()).code, 'starter_asset_unavailable');
    assert.doesNotMatch(cliStderr, /EADDRINUSE/u);
  } finally {
    await cliChild.stop();
  }

  // Build stamp cache invalidates on client/ and tsconfig.client-types.json edits and checks configured outputDirectory.
  const cacheApp = await mkdtemp(join(tmpdir(), 'fixture-build-cache-'));
  try {
    await mkdir(join(cacheApp, 'client'), { recursive: true });
    await mkdir(join(cacheApp, '.context/fixture-browser'), { recursive: true });
    await mkdir(join(cacheApp, 'custom-dist'), { recursive: true });
    await mkdir(join(cacheApp, 'owned/client/custom-dist'), { recursive: true });
    await writeFile(join(cacheApp, 'client/main.ts'), 'export const a = 1;\n');
    await writeFile(join(cacheApp, 'tsconfig.client-types.json'), '{"compilerOptions":{}}\n');
    const digestBefore = fixtureBuildInputDigest(cacheApp);
    await writeFile(join(cacheApp, 'client/main.ts'), 'export const a = 2;\n');
    const digestAfterClient = fixtureBuildInputDigest(cacheApp);
    assert.notEqual(digestAfterClient, digestBefore);
    await writeFile(join(cacheApp, 'tsconfig.client-types.json'), '{"compilerOptions":{"strict":true}}\n');
    assert.notEqual(fixtureBuildInputDigest(cacheApp), digestAfterClient);
    await writeFile(join(cacheApp, '.context/fixture-browser/fixture-payment-element.js'), '');
    await writeFile(join(cacheApp, 'custom-dist/index.html'), '<!doctype html>');
    assert.equal(fixtureBuildOutputsPresent(cacheApp, { host: { client: { paths: 'all', outputDirectory: 'custom-dist' } } }), false);
    await writeFile(join(cacheApp, 'owned/client/custom-dist/index.html'), '<!doctype html>');
    const customProof = { host: { client: { paths: 'all', outputDirectory: 'custom-dist' } } };
    assert.equal(fixtureBuildOutputsPresent(cacheApp, customProof), true);
    const digestWithCustomOut = fixtureBuildInputDigest(cacheApp, customProof);
    await writeFile(join(cacheApp, 'owned/client/custom-dist/bundle.js'), 'console.log(1);');
    assert.equal(fixtureBuildInputDigest(cacheApp, customProof), digestWithCustomOut);
    assert.equal(fixtureBuildOutputsPresent(cacheApp, { host: { client: { paths: ['/checkout'], outputDirectory: 'custom-dist' } } }), false);
  } finally {
    await rm(cacheApp, { recursive: true, force: true });
  }
});

test('demo journey: non-Vite host SIGTERM drains an active in-flight HTTP request cleanly', async t => {
  const scope = childScope(t, childTestTimeoutMs);
  const inlineScript = [
    "import { startHostApplication } from './host/server.ts';",
    'const { server } = await startHostApplication();',
    "server.on('request', req => { if (req.method === 'POST') process.stdout.write('INFLIGHT_REQUEST\\n'); });",
    "process.on('SIGTERM', () => { setImmediate(() => process.stdout.write('SIGTERM_HANDLED\\n')); });",
  ].join('\n');
  const child = scope.watch(process.execPath, [
    '--experimental-strip-types', ...useDemoStore, '--input-type=module', '-e', inlineScript,
    'ignored', '--configuration', config.id, '--port', '0', '--data-mode', 'fixture',
  ], { cwd: root });
  const readyLine = await child.line(/^Fixture preview:\s+http:\/\/127\.0\.0\.1:\d+$/u);
  const origin = readyLine.replace(/^Fixture preview:\s+/u, '').trim();
  const session = await fetch(`${origin}/api/fixtures/state/browse.default`, { redirect: 'manual' });
  await session.body?.cancel();
  assert.equal(session.status, 303);
  const cookie = session.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);

  const payload = JSON.stringify({ cart: purchase().cart });
  const bodyPart1 = payload.slice(0, 1);
  const bodyPart2 = payload.slice(1);
  const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(new URL('/api/actions/offer.validate', origin), {
      method: 'POST',
      headers: {
        origin,
        cookie,
        'content-type': 'application/json',
        'x-starter-request': '1',
        'idempotency-key': randomUUID(),
        'content-length': String(Buffer.byteLength(payload)),
      },
    }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
    });
    req.on('error', reject);
    req.write(bodyPart1, () => {
      void (async () => {
        await child.line(/^INFLIGHT_REQUEST$/u);
        child.child.kill('SIGTERM');
        await child.line(/^SIGTERM_HANDLED$/u);
        req.end(bodyPart2);
      })().catch(error => {
        req.destroy();
        reject(error);
      });
    });
  });

  assert.equal(response.status, 200, response.body);
  const parsed = JSON.parse(response.body) as { ok?: boolean };
  assert.equal(parsed.ok, true);
  const exited = await child.exit();
  assert.equal(exited.status, 0);
});

test('the watched dev host entry keeps the mounted-credential refusals of the direct host entry', async () => {
  await Promise.all([['--data-mode', 'fixture', '--port', '4393'], ['--port', '0']].map(async args => {
    const [direct, watched] = await Promise.all([
      runProcessAsync(['--experimental-strip-types', 'host/server.ts', ...args], {
        env: { ...env, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' },
        timeoutMs: 30_000,
      }),
      runProcessAsync(['--experimental-strip-types', 'dev.mjs', '--serve-host', ...args], {
        env: { ...env, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' },
        timeoutMs: 30_000,
      }),
    ]);
    assert.notEqual(direct.status, 0, `direct entry must refuse ${args.join(' ')}`);
    assert.equal(watched.status, direct.status, `watched entry must refuse ${args.join(' ')} like the direct entry: ${watched.stderr}`);
    const code = /starter_[a-z_]+/u.exec(direct.stderr)?.[0];
    assert.ok(code && watched.stderr.includes(code), `same refusal code expected (${code}): ${watched.stderr}`);
  }));
});

test('demo journey: interactive fixture simulate refuses expired recovery links, declined attempts, and embedded actions', async t => {
  const host = await start(t, fixtureArgs);
  for (const [stateId, expectedCode] of [
    ['checkout.recovery_link_expired', 'starter_recovery_expired'],
    ['checkout.declined', 'storefront_fixture_outcome_refused'],
    ['checkout.payment_form_ready', 'storefront_fixture_outcome_refused'],
  ] as const) {
    const { cookie, target } = await host.open(`/api/fixtures/state/${stateId}`);
    const token = target.searchParams.get('token') ?? '';
    const simulated = await host.action('payment.simulate', { token, outcome: 'captured' }, cookie);
    assert.equal(simulated.ok, false, `${stateId} must refuse simulate`);
    assert.equal(simulated.code, expectedCode, stateId);
  }
});

test('dev host entry logs named starter_dev_host_crash diagnostic on uncaught errors (R-28)', async () => {
  const source = readFileSync(join(root, 'dev.mjs'), 'utf8');
  assert.match(source, /starter_dev_host_crash:/u);
  assert.match(source, /starter_dev_client_exit: code=\$\{code \?\? 'null'\} signal=\$\{signal \?\? 'null'\}/u);
  const crashed = await runProcessAsync(
    ['--experimental-strip-types', 'dev.mjs', '--serve-host', '--unknown-flag'],
    { timeoutMs: 15_000 },
  );
  assert.notEqual(crashed.status, 0);
  assert.match(crashed.stderr, /\S/u);
});

test('fixtureQuote computes grouped renewalSchedule and ROSCA disclosure for multi-interval groups (UI-1)', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const first = owned.offer.products[0]!;
  const second = owned.offer.products[1] ?? first;
  const [c1, c2] = [14, 28];
  const kit = {
    code: 'GROUP-PAIR', title: { en: 'Pair', pl: 'Para' }, permittedPurchaseModes: ['subscription'] as const,
    contents: [{ sku: second.sku, quantity: 2 }], fixtureTargetMinor: 5000,
  };
  owned.offer.purchaseSelectionVersion = 2;
  owned.offer.independentRenewals = true;
  owned.offer.cadenceDays = [c1, c2];
  owned.offer.bundleOffers = [kit];
  owned.quote.acquisition.enabled = false;
  owned.offer.freeShippingFromMinor = 4500;
  owned.offer.shippingMinor = 640;
  const groupDays = set(c1, c2);
  const groupRule = [{ days: groupDays, quantities: range(1, 99, 1) }];
  owned.subscriptionOffers.classic = {
    ...owned.subscriptionOffers.classic,
    days: groupDays,
    checkoutDays: groupDays,
    bySku: { ...owned.subscriptionOffers.classic.bySku, [first.sku]: groupRule, [second.sku]: groupRule },
  };
  const cart = {
    schemaVersion: 2 as const,
    configuration: owned.id,
    lines: [
      { lineKey: 'solo', mode: 'subscription' as const, sku: first!.sku, quantity: 1 },
      { lineKey: 'box', mode: 'subscription' as const, bundle: { code: 'GROUP-PAIR' }, quantity: 1 },
    ],
    subscription: {
      offerVersion: 'classic' as const,
      cadenceDays: c1!,
      groups: [
        { cadenceDays: c1!, lineKeys: ['solo'] },
        { cadenceDays: c2!, lineKeys: ['box'] },
      ],
    },
  };
  const result = await fixtureQuote(owned, cart, Date.UTC(2035, 0, 1));
  assert.ok(result.ok);
  const groups = result.value.renewalSchedule?.groups;
  assert.ok(groups && groups.length === 2);
  const soloLine = result.value.lines.find(line => line.lineKey === 'solo')!;
  const boxLines = result.value.lines.filter(line => line.bundleLineKey === 'box');
  assert.deepEqual(groups[0], {
    cadenceDays: c1!,
    lineKeys: ['solo'],
    productMinor: soloLine.lineMinor,
    shippingMinor: soloLine.lineMinor < 4500 ? 640 : 0,
    totalMinor: soloLine.lineMinor + (soloLine.lineMinor < 4500 ? 640 : 0),
  });
  assert.deepEqual(groups[1], {
    cadenceDays: c2!,
    lineKeys: boxLines.map(line => line.lineKey!),
    productMinor: 5000,
    shippingMinor: 0,
    totalMinor: 5000,
  });
  assert.match(result.value.renewalNotice?.renderedDisclosure ?? '', /GROUP-PAIR/u);
  assert.ok(checkQuoteResponseParity(result.value, cart).ok);
});

test('planning projects fixture orders before generation and never silently splits or double-counts stock', async () => {
  const owned = structuredClone(selectDemoConfiguration());
  const { set } = await import('../shared/policy.ts');
  const clock = Date.parse(owned.quote.policy.effectiveFrom) + 60_000;
  const sku = 'PLAN-ONE';
  const days = set(28);
  owned.market = { ...owned.market, currency: 'USD', country: 'US' };
  owned.offer = { ...owned.offer, minUnits: 1, maxUnits: 5, defaultCadenceDays: 28, cadenceDays: [28],
    subscriptionDiscountBps: 0, subscriptionRoundingQuantumMinor: 1, shippingMinor: 500, freeShippingFromMinor: 6000,
    products: [{ ...owned.offer.products[0]!, sku, permittedPurchaseModes: ['one_time', 'subscription'],
      unitPrice: { amountMinor: 3900, currency: 'USD' } }] };
  owned.subscriptionOffers = { ...owned.subscriptionOffers, classic: {
    days, defaultDays: 28, maximumUnits: 5, maximumBaseLines: 1, maximumAddonLines: 1, minimumBaseUnits: 1,
    bySku: { [sku]: [{ days, quantities: set(1) }] },
  } };
  owned.purchase.taxBasis = 'tax_inclusive';
  owned.purchase.stock.quantities = { [sku]: 2 };
  const cart = { schemaVersion: 2, configuration: owned.id, lines: [
    { lineKey: 'a', mode: 'subscription', sku, quantity: 1 },
    { lineKey: 'b', mode: 'one_time', sku, quantity: 1 },
  ], subscription: { offerVersion: 'classic', cadenceDays: owned.offer.defaultCadenceDays } };
  owned.offer.purchaseSelectionVersion = 2;
  owned.quote.acquisition.enabled = false;
  const preview = () => previewCheckoutOptions(owned, cart, clock);
  const allowed = await preview();
  assert.equal(allowed.scope, 'fixture');
  assert.equal(allowed.options[0]?.orderCount, 1);
  assert.ok(!JSON.stringify(allowed).includes('quoteAcceptance'));
  owned.purchase.taxBasis = 'tax_exclusive';
  const refused = await preview();
  assert.equal(refused.code, 'purchase_mode_unavailable');
  assert.deepEqual(refused.options.map(option => option.orderCount), [2]);
  assert.ok('splitRequiresApproval' in refused && refused.splitRequiresApproval);
  assert.deepEqual(refused.options[0]!.orders.map(order => order.recurringConsentRequired), [true, false]);
  assert.ok(refused.options[0]!.orders.every(order => order.totalMinor > 0 && order.shippingMinor >= 0));
  owned.purchase.taxBasis = 'tax_inclusive';
  owned.quote.acquisition.enabled = true;
  assert.equal((await preview()).code, 'purchase_mode_unavailable');
  owned.quote.acquisition.enabled = false;
  owned.purchase.stock.quantities[sku] = 1;
  assert.deepEqual((await preview()).options, []);
  cart.subscription.cadenceDays = -1;
  assert.deepEqual((await preview()).options, []);
});

test('library import of host/server.ts tolerates unbuilt host.client while CLI invocations still enforce build and conflict refusals', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const directory = await mkdtemp(join(tmpdir(), 'openlup-unbuilt-client-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const staticDir = join(directory, 'static');
  await mkdir(staticDir);
  await writeFile(join(staticDir, 'index.html'), '<body>Static</body>');
  const declaredProof = JSON.stringify({
    ...demoStorefrontProof,
    host: {
      client: {
        directory: 'owned/client',
        buildCommand: 'vite build',
        outputDirectory: 'dist-unbuilt-fixture',
        paths: ['/'],
      },
    },
  });
  const stub = 'data:text/javascript,' + encodeURIComponent(`
    import fsSync from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { fileURLToPath } from 'node:url';
    const ownedProof = fileURLToPath(${JSON.stringify(new URL('../owned/storefront-proof.json', import.meta.url).href)});
    const orig = fsSync.readFileSync;
    fsSync.readFileSync = (...args) => {
      const target = args[0] instanceof URL ? fileURLToPath(args[0]) : Buffer.isBuffer(args[0]) ? args[0].toString('utf8') : args[0];
      if (target === ownedProof) return ${JSON.stringify(declaredProof)};
      return orig(...args);
    };
    syncBuiltinESMExports();
  `);
  const libImport = await children.run(process.execPath, [
    '--experimental-strip-types', '--import', stub, '--input-type=module', '-e',
    "import assert from 'node:assert/strict'; const mod = await import('./host/server.ts'); assert.equal(typeof mod.createApplication, 'function'); await assert.rejects(mod.startHostApplication(), err => err?.code === 'starter_static_root_invalid');",
  ], { cwd: root });
  assert.equal(libImport.status, 0, libImport.stderr);

  const conflict = await children.run(process.execPath, [
    '--experimental-strip-types', '--import', stub, 'host/server.ts', '--static-root', staticDir,
  ], { cwd: root });
  assert.equal(conflict.status, 1, conflict.stderr);
  assert.match(conflict.stderr, /starter_client_static_root_conflict/u);

  const missingBuild = await children.run(process.execPath, [
    '--experimental-strip-types', '--import', stub, 'host/server.ts',
  ], { cwd: root });
  assert.equal(missingBuild.status, 1, missingBuild.stderr);
  assert.match(missingBuild.stderr, /starter_static_root_invalid/u);
});
});
