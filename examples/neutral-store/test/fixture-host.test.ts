import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { storefrontFixtureStates, storefrontScenarios } from '@openlup/platform/storefront/testing';
import { createFixtureHost, readFixtureProof } from '../host/fixture-mode.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { parseHostArguments } from '../shared/config.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { checkoutCompletionUrl } from '../shared/routes.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const proof = existsSync(new URL('../owned/storefront-proof.json', import.meta.url)) ? await readFixtureProof() : undefined;
const config = selectConfiguration(proof?.configurations[0]);
const requiresProof = { skip: !proof && 'Fixture journeys require the owned proof file.' };
const subject = 'buyer@example.test';
const ledger = { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 };
const fixtureArgs = ['--data-mode', 'fixture'];

async function start(t: { after(fn: () => Promise<void>): void }, args: string[] = [], date?: number) {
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
  const child = spawn(process.execPath, [...clock, 'host/server.ts', '--port', String(address.port), ...args], { cwd: root });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  await Promise.race([once(child.stdout, 'data'), closed.then(() => assert.fail(stderr))]);

  const get = (path: string, cookie?: string) => fetch(new URL(path, origin), {
    redirect: 'manual', headers: cookie ? { cookie } : {},
  });
  const action = async (operation: string, input: unknown, cookie?: string, key = randomUUID()) => {
    const response = await fetch(`${origin}/api/actions/${operation}`, {
      method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1',
        'idempotency-key': key, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(input),
    });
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
  return { origin, get, action, open, async observe(cookie: string, email = subject) {
    const response = await get(`/api/fixtures/observer?subject=${encodeURIComponent(email)}`, cookie);
    assert.equal(response.status, 200);
    return (await response.json()).value;
  } };
}

function purchase(mode: 'one_time' | 'subscription' = 'one_time') {
  const entry = proof?.routes?.selectionEntry?.[mode];
  assert.ok(entry, `The proof file needs a selection entry for ${mode}.`);
  const parsed = parseSelectionEntry(config, new URL(entry, 'https://example.test').searchParams);
  assert.equal(parsed.kind, 'read');
  if (parsed.kind !== 'read') throw new Error('test selection is invalid');
  return { cart: parsed.candidate, email: subject, termsAccepted: true, termsRevision: config.legal.revision };
}

test('fixture addresses select isolated scripts and reopen clears the old session', requiresProof, async t => {
  const args = [...fixtureArgs, '--fixture-default-state', 'checkout.declined'];
  const host = await start(t, args, Date.UTC(2020, 0, 1));
  const first = await host.open('/');
  const token = first.target.searchParams.get('token')!;
  assert.equal(first.target.href, checkoutCompletionUrl(host.origin, config.market.defaultLocale, token).href);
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

test('every runner scenario uses starter actions and reports a subject ledger', requiresProof, async t => {
  const host = await start(t, fixtureArgs);
  for (const scenario of storefrontScenarios) {
    const { cookie, target } = await host.open(`/api/fixtures/scenario/${scenario.id}`);
    const mode = scenario.purchaseMode === 'one_time' ? 'one_time' : scenario.purchaseMode === 'subscription' ? 'subscription' : undefined;
    assert.ok(mode, scenario.id);
    assert.equal(target.pathname + target.search, proof?.routes?.selectionEntry?.[mode]);
    const input = purchase(mode);
    const key = randomUUID();
    const { value: order } = await host.action('checkout.create', input, cookie, key);
    const continuation = { orderRef: order.orderRef, token: order.token };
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
        const retry = { ...continuation, expectedAttemptRef: attempt.attemptRef };
        const requestId = randomUUID();
        const answer = await host.action('checkout.inlineRetry', retry, cookie, requestId);
        assert.equal(answer.ok, true);
        assert.deepEqual(await host.action('checkout.inlineRetry', retry, cookie, requestId), { ...answer, replayed: true });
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

test('selection refusals are named and ordinary preview leaves the native quote unbound', requiresProof, async t => {
  const host = await start(t, fixtureArgs);
  for (const [path, status, code] of [
    ['state/unknown', 404, 'starter_fixture_state_unknown'],
    ['scenario/unknown', 404, 'starter_fixture_scenario_unknown'],
    ['state/checkout.tax_added', 409, 'starter_fixture_tax_adapter_required'],
    ['state/checkout.declined_retry_same_attempt', 409, 'starter_fixture_card_element_required'],
  ] as const) {
    const response = await host.get(`/api/fixtures/${path}`);
    assert.equal(response.status, status);
    const finding = await response.json();
    assert.equal(finding.code, code);
    for (const part of ['observed', 'cause', 'fix', 'recheck']) assert.ok(finding[part]);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  const preview = await start(t);
  const status = (await preview.action('application.status', {})).value;
  assert.equal(status.dataMode, 'preview');
  assert.equal(status.bindings.find((item: { operation: string }) => item.operation === 'offer.validate').bound, false);
  assert.equal((await preview.action('offer.validate', purchase())).ok, true);
  const response = await preview.get('/api/fixtures/state/browse.default');
  assert.equal(response.status, 404);
  assert.equal(response.headers.has('x-openlup-data-mode'), false);
});

test('startup refuses credential options, ambiguous exposure and unsupported defaults', async t => {
  for (const [args, code] of [
    [['--database-url', 'postgresql://starter_runtime@database/neutral_store'], 'starter_fixture_credentials_forbidden'],
    [['--database-url-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--quote-acceptance-key-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--catalogue-publication-password-file', 'unused'], 'starter_fixture_credentials_forbidden'],
    [['--static-root', 'dist'], 'starter_fixture_static_root_forbidden'],
    [['--listen', '0.0.0.0'], 'starter_fixture_non_loopback_forbidden'],
    [['--fixture-default-state', 'unknown'], 'starter_fixture_state_unknown'],
    [['--fixture-default-state', 'checkout.tax_added'], 'starter_fixture_tax_adapter_required'],
    [['--fixture-default-state', 'checkout.declined_retry_same_attempt'], 'starter_fixture_card_element_required'],
  ] as const) {
    const result = spawnSync(process.execPath, ['host/server.ts', ...fixtureArgs, ...args], { cwd: root, encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, new RegExp(`${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, 'u'));
    assert.equal(result.stdout, '');
  }
  assert.equal(parseHostArguments([...fixtureArgs, '--allow-fixture-non-loopback', '--listen', '0.0.0.0']).listen, '0.0.0.0');
  await assert.rejects(() => createFixtureHost({ ...config, purchase: { ...config.purchase, taxBasis: 'tax_exclusive' } }),
    /starter_fixture_tax_adapter_required/u);
  if (proof) {
    const exposed = await start(t, [...fixtureArgs, '--listen', '0.0.0.0', '--allow-fixture-non-loopback']);
    assert.equal((await exposed.get('/api/config')).status, 200);
  } else {
    await assert.rejects(() => createFixtureHost(config), /starter_fixture_proof_unreadable/u);
  }
});
