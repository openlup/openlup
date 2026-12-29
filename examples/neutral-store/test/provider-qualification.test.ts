import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { env, execPath } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { launch, preflight, qualifyCard, runChild } from '../host/provider-qualification.ts';
import { CardRejection, composeProviderTaxClient, createCardPaymentIntentClient, credentialRefusal, integrityRefusal, makeReportingDigest, openTestProvider, ProviderUnavailable, sdkVersion, TaxProviderRejection, transportStringBytes, type VerifiedTestProvider } from '../host/provider-transport.ts';
import { reconcileStripeOrderRefund } from '../host/tax-transactions.ts';
import { buildUsTaxMarketPack, referenceCardProvider } from '../host/us-exclusive-tax.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';

const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const pin = Object.entries(manifest.providerQualification?.dependencies ?? manifest.dependencies)
  .find(([, version]) => version === sdkVersion);
assert.ok(pin, 'The installed SDK is the exact opt-in pin.');
const sdk = (await import(pin[0])).default;
const { createStripePaymentAdapter } = await import(`@openlup/platform/payments/${pin[0]}`);
const account = 'acct_OwnerSample01';
const keyName = 'PROVIDER_TEST_KEY';
const sentinel = ['sk', 'test', 'SyntheticDoNotLogFixture'].join('_');
const args = ['--run', '--test-mode', '--account', account, '--key-env', keyName];
const good = { object: 'account', id: account };
const testMode = { object: 'balance', livemode: false };
const reply = (body: object, status = 200) => Object.assign(new sdk.HttpClientResponse(status, {}), {
  toJSON: async () => structuredClone(body), getRawResponse: () => ({}),
});
type Wire = NonNullable<NonNullable<Parameters<typeof openTestProvider>[1]>['http']>;
const health: Wire = async (_host, _port, path) => {
  if (path === '/v1/account') return reply(good);
  assert.equal(path, '/v1/balance');
  return reply(testMode);
};
const open = (http: Wire, options: Omit<NonNullable<Parameters<typeof openTestProvider>[1]>, 'http'> = {}) =>
  openTestProvider({ secretKey: sentinel, accountRef: account }, { ...options, http });

test('the qualification command refuses invalid flags or context before opening a transport', async () => {
  let reads = 0, launched = 0;
  const environment = new Proxy({ CI: 'true' }, { get(target, name, receiver) {
    if (name === keyName) { reads++; throw new Error(sentinel); }
    return Reflect.get(target, name, receiver);
  } });
  const spawn = (() => { launched++; throw new Error(sentinel); }) as unknown as NonNullable<Parameters<typeof launch>[1]>['spawn'];
  for (const [flags, interactive, context] of [
    [args, true, environment], [args, false, {}], [[...args, '--run'], true, {}],
    [args.slice(1), true, {}], [[...args.slice(0, -1), 'NODE_OPTIONS'], true, {}],
    [[...args.slice(0, 3), 'foreign', ...args.slice(4)], true, {}],
  ] as const) {
    assert.throws(() => launch([...flags], { interactive, environment: context, spawn }), /interactive session outside CI/);
    await assert.rejects(runChild([...flags], { interactive, environment: context, open: async () => { launched++; throw new Error(sentinel); } }),
      /interactive session outside CI/);
  }
  assert.equal(reads, 0);
  assert.equal(launched, 0);
  assert.deepEqual(preflight(args, true, {}), { accountRef: account, keyEnv: keyName });
});

test('only the test secret class and two independent scoped reads can open a transport', async () => {
  const http: Wire = async () => { assert.fail('Unexpected wire call.'); };
  for (const prefix of [['sk', 'live'], ['rk', 'live'], ['rk', 'test']]) {
    await assert.rejects(openTestProvider({ secretKey: [...prefix, 'Sample'].join('_'), accountRef: account }, { http }),
      new Error(credentialRefusal));
  }
  for (const [identity, balance] of [[{ ...good, id: 'acct_Foreign010' }, testMode], [{ id: account }, testMode],
    [good, { ...testMode, livemode: true }], [good, { ...testMode, livemode: 'false' }], [good, { livemode: false }]] as const) {
    await assert.rejects(open(async (_host, _port, path, method) => {
      assert.equal(method, 'GET');
      assert.ok(path === '/v1/account' || path === '/v1/balance');
      return reply(path === '/v1/account' ? identity : balance);
    }), new Error(integrityRefusal));
  }
  const paths: string[] = [];
  const provider = await open(async (...request) => {
    const [origin, , path, method, headers] = request;
    paths.push(path);
    assert.equal(method, 'GET');
    assert.equal(origin, 'api.' + pin[0] + '.com');
    assert.ok(!Object.entries(headers).some(([name, value]) => name.toLowerCase().endsWith('-account') && value));
    return health(...request);
  });
  assert.deepEqual(paths, ['/v1/account', '/v1/balance']);
  assert.deepEqual(provider.scope, { accountRef: account, mode: 'test' });
  assert.ok(Object.isFrozen(provider) && Object.isFrozen(provider.scope));
});

test('all SDK early-retry errors and timeouts leave one attempt and a bound unknown effect', async () => {
  for (const code of [...sdk.HttpClient.CONNECTION_CLOSED_ERROR_CODES, sdk.HttpClient.TIMEOUT_ERROR_CODE]) {
    let writes = 0;
    const observed: object[] = [];
    const provider = await open(async (...request) => {
      if (request[3] === 'GET') return health(...request);
      writes++;
      assert.equal(request[7], 10_000);
      throw Object.assign(new Error(sentinel), { code });
    }, { record: row => observed.push(row) });
    const key = { idempotencyKey: 'mutation-key' };
    await assert.rejects(provider.card.customer({ metadata: { value: 'example' } }, key), /transport is unavailable/);
    await assert.rejects(provider.card.customer({ metadata: { value: 'changed' } }, key), new Error(integrityRefusal));
    assert.equal(writes, 1);
    assert.match(JSON.stringify(observed), /"effect":"unknown"/u);
    assert.doesNotMatch(JSON.stringify(observed), /mutation-key|SyntheticDoNotLogFixture/u);
  }
});

test('mutations use the verified SDK scope and key even with extra caller options', async () => {
  const sends: Parameters<Wire>[] = [];
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    sends.push(request);
    return reply({ error: { type: 'api_error', message: sentinel } }, 503);
  });
  const options = { idempotencyKey: 'fixture-key', apiKey: 'alternate-fixture-key', apiVersion: 'alternate-version',
    maxNetworkRetries: 2, [pin[0] + 'Account']: 'acct_Foreign010' };
  await assert.rejects(provider.card.customer({}, options), ProviderUnavailable);
  assert.deepEqual(sends.map(request => request[2]), ['/v1/customers']);
  const actual = new Map(Object.entries(sends[0]![4]).map(([name, value]) => [name.toLowerCase(), value]));
  assert.equal(actual.get('authorization'), 'Bearer ' + sentinel);
  assert.equal(actual.get(pin[0] + '-version'), '2026-07-29.dahlia');
  assert.ok(!actual.get(pin[0] + '-account'));
  assert.equal(actual.get('idempotency-key'), 'fixture-key');
});

test('all transport entries reject invalid string inputs before sending', async () => {
  const sends: string[] = [];
  const provider = await open(async (...request) => {
    if (request[2] === '/v1/account' || request[2] === '/v1/balance') return health(...request);
    sends.push(request[2]);
    return reply({});
  });
  type Options = Parameters<typeof provider.card.customer>[1];
  const key = { idempotencyKey: 'fixture-key' };
  const mutations = [
    (options: Options) => provider.card.customer({}, options),
    (options: Options) => provider.card.create({ amount: 1000, currency: 'usd' }, options),
    (options: Options) => provider.card.confirm('pi_Sample', { payment_method: 'pm_Sample' }, options),
    (options: Options) => provider.card.capture('pi_Sample', options, Date.now() + 10_000),
    (options: Options) => provider.card.cancel('pi_Sample', options),
    (options: Options) => provider.tax.calculations.create({ currency: 'usd', line_items: [{ amount: 1000, reference: 'item' }] }, options),
    (options: Options) => provider.tax.transactions.createFromCalculation({ calculation: 'taxcalc_sample', reference: 'sale' }, options),
    (options: Options) => provider.tax.transactions.createReversal({ original_transaction: 'tax_sample', reference: 'reverse', mode: 'full' }, options),
  ];
  const bodyAndTarget = [
    (value: string) => provider.card.customer({ metadata: { qualification: value } }, key),
    (value: string) => provider.card.create({ amount: 1000, currency: value }, key),
    (value: string) => provider.card.create({ amount: 1000, currency: 'usd', payment_method_types: [value] }, key),
    (value: string) => provider.card.confirm('pi_Sample', { return_url: value }, key),
    (value: string) => provider.card.retrieve(value),
    (value: string) => provider.card.capture(value, key, Date.now() + 10_000),
    (value: string) => provider.tax.calculations.create({ currency: 'usd', line_items: [{ amount: 1000, reference: value }] }, key),
    (value: string) => provider.tax.calculations.create({ currency: 'usd', line_items: [{ amount: 1000, reference: 'item' }],
      customer_details: { address_source: 'shipping', address: { line1: value, country: 'US' } } }, key),
    (value: string) => provider.tax.calculations.listLineItems('taxcalc_sample', { expand: [value] }),
    (value: string) => provider.tax.registrations.list({ starting_after: value }),
    (value: string) => provider.tax.transactions.createFromCalculation({ calculation: 'taxcalc_sample', reference: value }, key),
    (value: string) => provider.tax.transactions.createReversal({ original_transaction: value, reference: 'reverse', mode: 'full' }, key),
    (value: string) => provider.tax.transactions.retrieve(value),
  ];
  const invalid = [
    { name: 'empty', value: '' }, { name: 'whitespace', value: ' \t' }, { name: 'number', value: 123 },
    { name: 'null', value: null }, { name: 'undefined', value: undefined }, { name: 'object', value: { text: 'sample' } },
    { name: 'over bound', value: 'x'.repeat(transportStringBytes + 1) },
    { name: 'over byte bound', value: 'é'.repeat(transportStringBytes) },
  ];
  for (const { name, value } of invalid) {
    for (const mutate of mutations) await assert.rejects(mutate({ idempotencyKey: value } as Options), new Error(integrityRefusal), name);
    for (const send of bodyAndTarget) await assert.rejects(send(value as string), new Error(integrityRefusal), name);
    assert.deepEqual(sends, [], name);
  }
  await assert.rejects(mutations[0]!({} as Options), new Error(integrityRefusal));
  await assert.rejects(mutations[0]!(undefined as unknown as Options), new Error(integrityRefusal));
  assert.deepEqual(sends, []);
  const atLimit = 'x'.repeat(transportStringBytes);
  await provider.card.customer({ metadata: { qualification: atLimit } }, { idempotencyKey: atLimit });
  assert.deepEqual(sends, ['/v1/customers']);
});

test('known replay retains the exact request and respects both deadlines', async () => {
  let now = 1_000;
  const sent: unknown[][] = [], ages: number[] = [];
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    sent.push(request.slice(2, 6));
    return reply({ id: 'pi_Sample', amount_received: 1000 });
  }, { now: () => now, record: row => { if (row.replayAgeMs !== undefined) ages.push(row.replayAgeMs); } });
  const key = { idempotencyKey: 'capture-key' };
  await provider.card.capture('pi_Sample', key, 3_000);
  now = 2_000;
  await assert.rejects(provider.card.capture('pi_Sample', key, 4_000), new Error(integrityRefusal));
  await provider.card.capture('pi_Sample', key, 3_000);
  assert.ok(isDeepStrictEqual(sent[0], sent[1]));
  assert.deepEqual(ages, [1_000]);
  now = 3_000;
  await assert.rejects(provider.card.capture('pi_Sample', key, 4_000), new Error(integrityRefusal));
  const tax = { idempotencyKey: 'tax-key' };
  const params = { calculation: 'taxcalc_fixture', reference: 'sale-reference' };
  await provider.tax.transactions.createFromCalculation(params, tax);
  now += 23 * 60 * 60 * 1_000;
  await assert.rejects(provider.tax.transactions.createFromCalculation(params, tax), new Error(integrityRefusal));
  assert.equal(sent.length, 3);
});

test('a call that failed can be repeated on the same connection, and a charge never is', async () => {
  const day = 24 * 60 * 60 * 1_000;
  let now = 1_000, down = true;
  const sent: unknown[][] = [];
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    sent.push(request.slice(2, 6));
    if (down) throw Object.assign(new Error(sentinel), { code: sdk.HttpClient.TIMEOUT_ERROR_CODE });
    return reply({ id: 're_Sample', status: 'succeeded', amount: 1000, currency: 'usd' });
  }, { now: () => now });
  type Send = (options: { idempotencyKey: string }, changed?: boolean) => Promise<unknown>;
  const { card, tax } = provider, sale = { calculation: 'taxcalc_sample', reference: 'sale' };
  const repeated: Record<string, Send> = {
    refund: (options, changed) => card.refund({ payment_intent: 'pi_Sample', amount: changed ? 999 : 1000 }, options),
    cancel: (options, changed) => card.cancel(changed ? 'pi_Other' : 'pi_Sample', options),
    customer: (options, changed) => card.customer({ metadata: { clientId: changed ? 'other' : 'client' } }, options),
    calculation: (options, changed) => tax.calculations.create({ currency: 'usd', line_items: [{ amount: changed ? 999 : 1000, reference: 'item' }] }, options),
    commit: (options, changed) => tax.transactions.createFromCalculation(changed ? { ...sale, posted_at: 1 } : sale, options),
    reverse: (options, changed) => tax.transactions.createReversal({ original_transaction: changed ? 'tax_other' : 'tax_sample', reference: 'reverse', mode: 'full' }, options),
  };
  const once: Record<string, Send> = {
    intent: options => card.create({ amount: 1000, currency: 'usd' }, options),
    confirm: options => card.confirm('pi_Sample', { payment_method: 'pm_Sample' }, options),
    capture: options => card.capture('pi_Sample', options, 40 * day),
  };
  const refused = new Error(integrityRefusal);
  for (const [name, send] of Object.entries({ ...repeated, ...once })) await assert.rejects(send({ idempotencyKey: name }), ProviderUnavailable, name);
  // The worker keeps this connection. An hour later the provider still does not answer, and two days later it does.
  now += day / 24;
  for (const [name, send] of Object.entries(repeated)) await assert.rejects(send({ idempotencyKey: name }), ProviderUnavailable, name);
  down = false;
  now += 2 * day;
  for (const [name, send] of Object.entries(once)) await assert.rejects(send({ idempotencyKey: name }), refused, name);
  assert.equal(sent.length, 15);
  for (const [name, send] of Object.entries(repeated)) {
    // The key stays bound to its first request.
    await assert.rejects(send({ idempotencyKey: name }, true), refused, name);
    await send({ idempotencyKey: name });
    assert.equal(sent.length, 16 + Object.keys(repeated).indexOf(name));
    assert.ok(isDeepStrictEqual(sent.at(-1), sent[Object.keys(repeated).indexOf(name)]), name);
    // Once it succeeded, the key ends before the provider forgets it.
    now += day;
    await assert.rejects(send({ idempotencyKey: name }), refused, name);
  }
});

test('a write with a deadline is not repeated after it', async () => {
  let now = 1_000;
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    throw Object.assign(new Error(sentinel), { code: sdk.HttpClient.TIMEOUT_ERROR_CODE });
  }, { now: () => now });
  const commit = (before: number) => provider.tax.transactions.createFromCalculation({ calculation: 'taxcalc_sample', reference: 'sale' }, { idempotencyKey: 'sale' }, before);
  await assert.rejects(commit(3_000), ProviderUnavailable);
  now = 2_000;
  await assert.rejects(commit(4_000), new Error(integrityRefusal));
  await assert.rejects(commit(3_000), ProviderUnavailable);
  now = 3_000;
  await assert.rejects(commit(3_000), new Error(integrityRefusal));
});

test('tax errors expose structural fixed fields and remedies', async () => {
  const cases = [
    ['customer_tax_location_invalid', '', 400, 'invalid_request_error', 'tax_invalid_input', '/input/destination/address', 'Supply a supported address.'],
    ['', 'tax_date', 400, 'invalid_request_error', 'tax_invalid_input', '/input/taxDate', 'Supply a whole-second instant within the calculation window.'],
    ['', 'posted_at', 400, 'invalid_request_error', 'tax_invalid_input', '/postedAt', 'Use a supported posting instant.'],
    ['', '', 400, 'invalid_request_error', 'tax_invalid_input', '/providerRequest', 'Check the documented inputs for this operation.'],
    ['', '', 400, 'idempotency_error', 'tax_reference_conflict', '/key', 'Reconcile the original request and reference.'],
    ['tax_calculation_expired', '', 400, 'invalid_request_error', 'tax_calculation_expired', '/calculationRef', 'Reconcile the original obligation.'],
    ['resource_missing', '', 404, 'invalid_request_error', 'tax_calculation_unusable', '/calculationRef', 'Re-obtain the original reference in the bound account.'],
  ] as const;
  for (const [code, param, status, type, result, field, remedy] of cases) {
    const provider = await open(async (...request) => request[3] === 'GET' ? health(...request)
      : reply({ error: { code, param, type, message: sentinel } }, status));
    await assert.rejects(provider.tax.transactions.createFromCalculation({ calculation: 'taxcalc_fixture', reference: 'reference' },
      { idempotencyKey: 'fixed' }), error => {
      assert.ok(error instanceof TaxProviderRejection);
      assert.equal(error.name, 'TaxProviderRejection');
      assert.deepEqual([Reflect.get(error, 'code'), Reflect.get(error, 'field'), error.message], [result, field, remedy]);
      return true;
    });
  }
});

test('the launcher and runner never echo a synthetic credential from failures', async () => {
  const reference = 'op://fixture/item/key';
  const spawn = ((_program: string, command: string[], options: { env: Record<string, string> }) => {
    assert.ok(!command.includes(reference));
    assert.equal(options.env[keyName], reference);
    assert.equal(options.env.UNRELATED, undefined);
    throw new Error(sentinel);
  }) as unknown as NonNullable<Parameters<typeof launch>[1]>['spawn'];
  assert.throws(() => launch(args, { interactive: true, environment: { [keyName]: reference, UNRELATED: sentinel }, spawn }),
    error => error instanceof Error && !error.message.includes(sentinel));
  const environment = { [keyName]: sentinel };
  const outputs: string[] = [];
  let transcript = '';
  await assert.rejects(runChild(args, { interactive: true, environment,
    open: async () => { assert.equal(Object.hasOwn(environment, keyName), false); throw new Error(sentinel); },
    output: text => outputs.push(text) > 0,
    persist: async (_path, contents) => { transcript = String(contents); },
  }), error => error instanceof Error && !error.message.includes(sentinel));
  assert.doesNotMatch(outputs.join('') + transcript, /SyntheticDoNotLogFixture/u);
  assert.equal(JSON.parse(transcript).result, 'fail');
});

test('a missing secret-manager executable gives a fixed setup remedy', () => {
  const spawn = (() => ({ error: Object.assign(new Error(sentinel), { code: 'ENOENT' }),
    status: null, stderr: Buffer.from(sentinel) })) as unknown as NonNullable<Parameters<typeof launch>[1]>['spawn'];
  assert.throws(() => launch(args, { interactive: true, environment: { [keyName]: 'op://fixture/item/key' }, spawn }),
    new Error('Install the 1Password CLI and make it available on your PATH, then retry.'));
});

function cardFixture(fault?: 'uncertain-cancel' | 'invalid-receipt' | 'invalid-charge' | 'no-return'
  | 'invalid-first-captured-type' | 'invalid-replay-captured-type' | 'missing-early-zero' | 'missing-recovery-zero') {
  type Card = VerifiedTestProvider['card'];
  type Row = Record<string, unknown> & { id: string; status: string; charge?: Record<string, unknown> };
  const unrelated = { id: 'pi_previous', status: 'requires_capture' };
  const rows = new Map<string, Row>([[unrelated.id, unrelated]]);
  const reads: string[] = [], notes: Array<Record<string, unknown>> = [];
  const sends: { operation: 'capture' | 'cancel'; id: string; state: string; key: string; before?: number }[] = [];
  let browserIntent: Row | undefined, confirms = 0, clock = 1, returnedAt: number | undefined;
  const hold = (row: Row) => {
    row.status = 'requires_capture';
    row.amount_capturable = 1000;
    row.charge = { id: 'ch_' + row.id, livemode: false, payment_intent: row.id, created: Math.floor(Date.now() / 1000),
      currency: 'usd', captured: false, amount_captured: 0, payment_method_details: { card: { capture_before: Math.floor(Date.now() / 1000) + 3600 } } };
  };
  const card = {
    async customer(values: object) { return { ...values, id: 'cus_Sample', livemode: false }; },
    async create(values: object) {
      const id = 'pi_fixture' + rows.size;
      const row = { ...values, id, livemode: false, status: 'requires_confirmation', amount_received: 0, amount_capturable: 0 };
      rows.set(id, row);
      return row;
    },
    async confirm(id: string, values: { payment_method: string; return_url?: string; off_session?: boolean; error_on_requires_action?: boolean }) {
      confirms++;
      const row = rows.get(id)!;
      row.returnUrl = values.return_url;
      row.payment_method = values.payment_method.startsWith('pm_card_authentication') ? 'pm_attached' + confirms : values.payment_method;
      if (values.payment_method.startsWith('pm_card_authentication') || values.error_on_requires_action === false) {
        row.status = 'requires_action';
        row.next_action = { redirect_to_url: { url: 'https://example.invalid/challenge' } };
        if ((fault === 'missing-early-zero' && confirms === 1)
          || (fault === 'missing-recovery-zero' && values.error_on_requires_action === false)) {
          row.charge = { id: 'ch_' + id, livemode: false, payment_intent: id, captured: false };
        }
        browserIntent = row;
      } else hold(row);
      return row;
    },
    async retrieve(id: string) { const row = rows.get(id)!; reads.push(id); return { ...row, latest_charge: row.charge ?? null }; },
    async capture(id: string, options: { idempotencyKey: string }, before: number) {
      const row = rows.get(id)!;
      sends.push({ operation: 'capture', id, state: row.status, key: options.idempotencyKey, before });
      if (row.status !== 'requires_capture' && row.status !== 'succeeded') throw new CardRejection('payment_intent_unexpected_state');
      if (fault === 'invalid-receipt') return { ...row, status: 'succeeded', amount_received: 0, latest_charge: row.charge!.id };
      row.status = 'succeeded'; row.amount_capturable = 0; row.amount_received = 1000;
      row.charge = { ...row.charge, captured: true, amount_captured: fault === 'invalid-charge' ? 0 : 1000 };
      return { ...row, latest_charge: row.charge.id };
    },
    async cancel(id: string, options: { idempotencyKey: string }) {
      const row = rows.get(id)!;
      sends.push({ operation: 'cancel', id, state: row.status, key: options.idempotencyKey });
      if (fault === 'uncertain-cancel') throw new ProviderUnavailable();
      row.status = 'canceled'; row.amount_capturable = 0;
      return row;
    },
    async charges(id: string) {
      const charge = rows.get(id)!.charge;
      const replay = sends.some(send => send.id === id && send.operation === 'capture' && send.state === 'succeeded');
      const wrongType = replay ? fault === 'invalid-replay-captured-type' : fault === 'invalid-first-captured-type';
      return { has_more: false, data: [wrongType ? { ...charge, captured: 'false' } : charge] };
    },
  } as unknown as Card;
  const hash = (raw: string) => createHash('sha256').update(raw).digest('hex');
  const returnFromChallenge = async () => {
    hold(browserIntent!);
    const url = new URL(String(browserIntent!.returnUrl));
    assert.equal(url.hostname, '127.0.0.1');
    const response = await fetch(url.href + '?discard=' + sentinel, { redirect: 'manual' });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), url.pathname.replace(/return$/u, 'done'));
  };
  const run = (realLoopback = false) => {
    let callback: Promise<void> | undefined;
    return qualifyCard(card, { hash, note: row => notes.push(row) }, () => {
      if (realLoopback) callback = returnFromChallenge();
      else {
        hold(browserIntent!);
        if (fault !== 'no-return') returnedAt = clock;
      }
    }, new AbortController().signal, realLoopback ? undefined : async () => ({
      returnUrl: 'http://127.0.0.1/return', startUrl: 'http://127.0.0.1/start', returnedAt: () => returnedAt,
      approve: () => { returnedAt = undefined; }, close: async () => {},
    }), async () => {
      await callback;
      clock += fault === 'no-return' && clock > 1 ? 300_000 : 1;
    }, realLoopback ? undefined : () => clock);
  };
  return { card, returnFromChallenge, run, rows, sends, reads, notes, hash };
}

test('the card matrix observes the loopback return and witnesses exact capture sends and keys', async () => {
  const { run, sends, reads, rows, notes } = cardFixture();
  await run(true);
  const captures = sends.filter(send => send.operation === 'capture');
  assert.deepEqual(captures.map(send => send.state),
    ['requires_action', 'requires_capture', 'succeeded', 'canceled', 'requires_action', 'requires_capture']);
  const [early, first, replay, postCancel] = captures;
  assert.equal(early!.id, first!.id);
  assert.deepEqual({ ...first, state: replay!.state }, replay);
  assert.notEqual(early!.key, first!.key);
  assert.notEqual(postCancel!.key, first!.key);
  assert.equal(sends.filter(send => send.operation === 'cancel').length, 2);
  assert.equal(rows.get('pi_previous')?.status, 'requires_capture');
  assert.ok(!reads.includes('pi_previous') && sends.every(send => send.id !== 'pi_previous'));
  assert.equal(notes.filter(note => note.operation === 'challenge_return').length, 2);
  assert.ok(notes.some(note => note.operation === 'recovery_link'));
});

test('an uncertain cancellation is reconciled read-only and leaves a hashed unresolved hold', async () => {
  const fixture = cardFixture('uncertain-cancel');
  await assert.rejects(fixture.run(), /original test intent/);
  const [cancel, ...resends] = fixture.sends.filter(send => send.operation === 'cancel');
  assert.ok(cancel?.key);
  assert.deepEqual(resends, []);
  assert.ok(fixture.reads.filter(id => id === cancel.id).length >= 2);
  assert.equal(fixture.rows.get(cancel.id)?.status, 'requires_capture');
  assert.deepEqual(fixture.notes.filter(note => note.operation === 'unresolved_hold'),
    [{ operation: 'unresolved_hold', effect: 'unknown', intent: fixture.hash(cancel.id) }]);
});

test('a bad first capture receipt or charge prevents replay and cleanup cancels only current holds', async () => {
  for (const fault of ['invalid-receipt', 'invalid-charge'] as const) {
    const fixture = cardFixture(fault);
    await assert.rejects(fixture.run(), /original test intent/);
    const [early, first, ...resends] = fixture.sends.filter(send => send.operation === 'capture');
    assert.equal(early?.state, 'requires_action');
    assert.equal(first?.state, 'requires_capture');
    assert.deepEqual(resends, []);
    const cancels = fixture.sends.filter(send => send.operation === 'cancel');
    assert.deepEqual(cancels.map(send => send.id), fault === 'invalid-receipt' ? [first!.id] : []);
    if (fault === 'invalid-receipt') assert.notEqual(cancels[0]!.key, first!.key);
    assert.equal(fixture.rows.get('pi_previous')?.status, 'requires_capture');
    assert.ok(!fixture.reads.includes('pi_previous'));
  }
});

test('a string captured flag fails the first capture proof or the final replay proof', async () => {
  for (const fault of ['invalid-first-captured-type', 'invalid-replay-captured-type'] as const) {
    const fixture = cardFixture(fault);
    await assert.rejects(fixture.run(), /original test intent/);
    const captures = fixture.sends.filter(send => send.operation === 'capture');
    const beforeReplay = ['requires_action', 'requires_capture'];
    assert.deepEqual(captures.map(send => send.state),
      fault === 'invalid-first-captured-type' ? beforeReplay : [...beforeReplay, 'succeeded']);
    assert.ok(!fixture.notes.some(note => note.operation === 'capture' && note.verdict === 'pass'));
  }
});

test('a present charge with no captured amount cannot prove a capture refusal or recovery', async () => {
  for (const fault of ['missing-early-zero', 'missing-recovery-zero'] as const) {
    const fixture = cardFixture(fault);
    await assert.rejects(fixture.run(), /original test intent/);
    if (fault === 'missing-early-zero') {
      assert.deepEqual(fixture.sends.map(({ operation, state }) => [operation, state]), [['capture', 'requires_action']]);
      assert.ok(!fixture.notes.some(note => note.operation === 'capture_refused'));
    } else {
      assert.equal(fixture.notes.filter(note => note.operation === 'capture').length, 2);
      assert.ok(!fixture.notes.some(note => note.operation === 'recovery_link'));
    }
  }
});

test('a provider hold without the current browser return fails and is cleaned up', async () => {
  const fixture = cardFixture('no-return');
  await assert.rejects(fixture.run(), /original test intent/);
  assert.deepEqual(fixture.sends.map(({ operation, state }) => [operation, state]),
    [['capture', 'requires_action'], ['cancel', 'requires_capture']]);
  assert.ok(!fixture.notes.some(note => note.operation === 'challenge_return'));
  assert.equal(fixture.rows.get('pi_previous')?.status, 'requires_capture');
});

const installedOrigin = manifest.providerQualification === undefined
  ? JSON.parse(await readFile(new URL('../.starter-origin.json', import.meta.url), 'utf8')) : undefined;
test('the installed command qualifies cards with zero Tax provider calls',
  { skip: installedOrigin?.mode !== 'candidate' && 'Run this witness from the extracted opt-in candidate.' }, async () => {
    const { card, returnFromChallenge, sends } = cardFixture();
    const paths: string[] = [], output: string[] = [], returns: Promise<unknown>[] = [];
    let transcript = '';
    await runChild(args, {
      interactive: true,
      environment: { [keyName]: sentinel },
      open: async (input, options) => ({
        ...await openTestProvider(input, { ...options, http: async (...request) => {
          paths.push(request[2]);
          return health(...request);
        } }),
        card,
      }),
      output: text => {
        output.push(text);
        if (text.startsWith('Open ')) returns.push(returnFromChallenge().then(() => null, error => error));
        return true;
      },
      persist: async (_path, contents) => { transcript = String(contents); },
    });
    assert.deepEqual(await Promise.all(returns), [null, null]);
    assert.deepEqual(paths, ['/v1/account', '/v1/balance']);
    assert.deepEqual(sends.map(send => send.operation),
      ['capture', 'capture', 'capture', 'cancel', 'capture', 'cancel', 'capture', 'capture']);
    assert.deepEqual(output.filter(text => text.startsWith('Tax ')),
      ['Tax qualification runs in a separate step after the card qualification.\n']);
    const result = JSON.parse(transcript);
    assert.equal(result.result, 'pass');
    assert.equal(result.tax, 'not_run');
    assert.ok(result.records.every((row: { operation: string }) => !/^(tax_|quote$|post$|reverse$)/u.test(row.operation)));
  });

test('the installed npm entry passes control to the child and keeps both output streams clean',
  { skip: installedOrigin?.mode !== 'candidate' && 'Run this witness from the extracted opt-in candidate.' }, async () => {
    const fixture = await mkdtemp(join(tmpdir(), 'provider-entry-'));
    try {
      const app = fileURLToPath(new URL('../', import.meta.url));
      const entry = new URL('../host/provider-qualification.ts', import.meta.url).href;
      const transport = new URL('../host/provider-transport.ts', import.meta.url).href;
      const parent = join(fixture, 'parent.mjs'), child = join(fixture, 'child.mjs'), wrapper = join(fixture, 'wrapper.mjs');
      // Keep the test-only injection in the subprocess, without an application flag or environment override.
      const processFixture = "import { stdin } from 'node:process';\n"
        + "import https from 'node:https';\nimport { syncBuiltinESMExports } from 'node:module';\n"
        + "Object.defineProperty(stdin, 'isTTY', { value: true });\nhttps.request = () => { process.exit(97); };\nsyncBuiltinESMExports();\n";
      await writeFile(parent, processFixture);
      await writeFile(child, processFixture + `
import { registerHooks } from 'node:module';
registerHooks({ resolve(specifier, context, next) {
  if (specifier === ${JSON.stringify(entry)}) return { url: ${JSON.stringify(pathToFileURL(wrapper).href)}, shortCircuit: true };
  return next(specifier, context);
} });
`);
      await writeFile(wrapper, `
import assert from 'node:assert/strict';
import { env } from 'node:process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runChild as actual } from ${JSON.stringify(entry + '?fixture')};
import { openTestProvider } from ${JSON.stringify(transport)};
export async function runChild(argv) {
  assert.deepEqual(argv, ${JSON.stringify(args)});
  const wire = [];
  return actual(argv, {
    open: (input, options) => {
      assert.deepEqual(input, { accountRef: ${JSON.stringify(account)}, secretKey: ${JSON.stringify(sentinel)} });
      assert.equal(Object.hasOwn(env, ${JSON.stringify(keyName)}), false);
      return openTestProvider(input, { ...options, http: async (_host, _port, path) => {
        wire.push(path);
        if (path === '/v1/customers') throw new Error(${JSON.stringify(sentinel)});
        const body = path === '/v1/account' ? ${JSON.stringify(good)} : ${JSON.stringify(testMode)};
        return { getStatusCode: () => 200, getHeaders: () => ({}), getRawResponse: () => ({}), toJSON: async () => body };
      } });
    },
    persist: (path, content, options) => {
      assert.deepEqual(wire, ['/v1/account', '/v1/balance', '/v1/customers']);
      return writeFile(join(${JSON.stringify(fixture)}, path), content, options);
    },
  });
}
`);
      await writeFile(join(fixture, 'op'), `#!/bin/sh
[ "$1" = run ] && [ "$2" = -- ] || exit 96
[ "$PROVIDER_TEST_KEY" = 'op://fixture/item/key' ] || exit 96
[ -z "$NODE_OPTIONS" ] || exit 96
shift 2
runner="$1"
shift
printf '%s\\n' '${sentinel}' >&2
PROVIDER_TEST_KEY='${sentinel}' exec "$runner" --import "${pathToFileURL(child).href}" "$@"
`, { mode: 0o700 });
      const result = spawnSync('npm', ['--no-update-notifier', 'run', 'provider:qualify', '--', ...args], {
        cwd: app, encoding: 'utf8', timeout: 30_000,
        env: { PATH: [fixture, dirname(execPath), env.PATH ?? ''].join(delimiter), HOME: env.HOME,
          NODE_OPTIONS: '--import=' + pathToFileURL(parent).href, [keyName]: 'op://fixture/item/key' } });
      assert.ifError(result.error);
      assert.equal(result.status, 1);
      assert.doesNotMatch(result.stdout + result.stderr, /SyntheticDoNotLogFixture|op:\/\/fixture/u);
      assert.match(result.stdout, /Qualification could not verify the original operation/);
      assert.match(result.stderr, /Provider qualification did not complete/);
      const transcripts = (await readdir(fixture)).filter(name => /^provider-qualification-.*\.json$/u.test(name));
      assert.equal(transcripts.length, 1);
      const name = transcripts[0]!;
      assert.match(result.stdout, new RegExp(basename(name)));
      const content = await readFile(join(fixture, name), 'utf8');
      assert.doesNotMatch(content, /SyntheticDoNotLogFixture|acct_OwnerSample01/u);
      const transcript = JSON.parse(content);
      assert.equal(transcript.result, 'fail');
      assert.equal(transcript.apiVersion, '2026-07-29.dahlia');
      assert.deepEqual(transcript.records.map((row: { operation: string; effect: string }) => [row.operation, row.effect]),
        [['customer', 'unknown']]);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

async function renewalRefusal(error: object | null, status = 402) {
  const writes: string[] = [], evidence: object[] = [];
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    writes.push(request[2]);
    if (!error) throw new Error(sentinel);
    return reply({ error: { type: 'card_error', code: 'card_declined', message: sentinel,
      payment_intent: { id: 'pi_private', status: 'requires_payment_method' }, charge: 'ch_private', ...error } }, status);
  }, { record: row => evidence.push(row) });
  const adapter: PaymentAdapter = createStripePaymentAdapter({ client: createCardPaymentIntentClient(provider),
    mode: 'test', supportedCurrencies: ['USD'], webhookSigningSecrets: [] });
  const execute = () => adapter.attemptPort.execute({
    purpose: 'renewal-unattended', mode: 'test', money: { amountMinor: 5899, currency: 'USD' },
    attemptRef: 'attempt', intentRef: 'intent', fingerprint: 'fingerprint', providerIdempotencyKey: 'mutation-key',
    customerRef: 'cus_fixture', storedMethod: { reference: 'pm_fixture', mandate: {} },
  });
  return { execute, writes, evidence, provider };
}

test('the card refusal carries only the decoded fields across the transport boundary', async () => {
  const allowed = { code: 'card_declined', decline_code: 'insufficient_funds', advice_code: 'try_again_later' };
  const declined = { id: 'pi_private', status: 'requires_payment_method', client_secret: sentinel, latest_charge: 'ch_private' };
  for (const [source, fields] of [
    // The declined payment keeps its ID, so that a later charge can close it. Nothing else of the payment crosses.
    [{ payment_intent: declined }, { payment_intent: { id: 'pi_private' } }],
    // An ID of another form is dropped.
    ...[`pi_${sentinel} `, 'pi_private_secret/x', 'ch_private', 'pi', '', 7, null, { id: 'pi_private' }]
      .map(id => [{ payment_intent: { ...declined, id } }, {}] as const),
    [{ payment_intent: 'pi_private' }, {}], [{ payment_intent: null }, {}],
  ] as const) {
    const { provider } = await renewalRefusal({ ...allowed, ...source });
    await assert.rejects(provider.card.confirm('pi_fixture', {}, { idempotencyKey: 'confirm' }), error => {
      assert.ok(error instanceof CardRejection);
      assert.deepEqual({ ...error }, { ...allowed, ...fields });
      assert.equal(error.message, 'Check the original test intent in the bound account.');
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('a synchronous renewal refusal forwards only recognized issuer codes and advice takes precedence', async () => {
  for (const [error, refusal] of [
    [{ decline_code: 'insufficient_funds' }, { code: 'soft_retryable', hints: ['transient'] }],
    [{ decline_code: 'insufficient_funds', advice_code: 'do_not_try_again' },
      { code: 'hard_do_not_retry', hints: ['transient'], adviceCode: 'do_not_try_again' }],
    [{ decline_code: 'expired_card', advice_code: sentinel }, { code: 'hard_do_not_retry', hints: ['credentialDead'] }],
    [{ decline_code: sentinel, advice_code: 'confirm_card_data' },
      { code: 'fix_and_retry_customer_action', hints: [], adviceCode: 'confirm_card_data' }],
    [{ code: 'authentication_required', decline_code: 'authentication_required' },
      { code: 'sca_required', hints: ['authenticationRequired'] }],
    [{ decline_code: sentinel, advice_code: 'try_again_later' }, { code: 'indeterminate', hints: [] }],
    [{ decline_code: 'insufficient_funds', advice_code: sentinel }, { code: 'indeterminate', hints: [] }],
    [{ decline_code: sentinel, advice_code: sentinel }, { code: 'indeterminate', hints: [] }],
    // The provider reports these refusals with their own code, and sometimes without a decline code.
    [{ code: 'expired_card' }, { code: 'hard_do_not_retry', hints: ['credentialDead'] }],
    [{ code: 'expired_card', decline_code: sentinel }, { code: 'hard_do_not_retry', hints: ['credentialDead'] }],
    [{ code: 'processing_error' }, { code: 'soft_retryable', hints: ['transient'] }],
    [{ code: 'incorrect_cvc' }, { code: 'fix_and_retry_customer_action', hints: ['dataInvalid'] }],
  ] as const) {
    const { execute, writes, evidence } = await renewalRefusal(error);
    const result = await execute();
    assert.deepEqual(result.outcome, { kind: 'decline', refusal });
    assert.deepEqual(result.dispatch, { kind: 'unknown' });
    assert.deepEqual(writes, ['/v1/payment_intents']);
    assert.deepEqual(evidence, []);
    // The ID of the declined payment stands in the stored response, for the retry that closes it, and nowhere else.
    const at: string[] = [];
    JSON.stringify(result, (key, value) => { if (typeof value === 'string' && value.includes('pi_private')) at.push(key); return value; });
    assert.deepEqual(at, ['providerAttemptId', 'providerPaymentId']);
    const { providerAttemptId, failureEvidence, ...response } = result.persistence!.responsePayload as { failureEvidence: { providerPaymentId: string } } & Record<string, unknown>;
    assert.equal(providerAttemptId, 'pi_private');
    assert.equal(failureEvidence.providerPaymentId, 'pi_private');
    assert.doesNotMatch(JSON.stringify({ ...result, persistence: { ...result.persistence, responsePayload: response } }), /pi_private/u);
    assert.doesNotMatch(JSON.stringify(result), /SyntheticDoNotLogFixture|ch_private/u);
  }
});

test('renewal execution preserves correlated card restrictions through the redacted transport', async () => {
  for (const [reason, expected] of [
    ['stolen_card', 'hard_do_not_retry'], ['payment_intent_mandate_invalid', 'mandate_dead'],
    ['payment_intent_action_required', 'sca_required'], ['insufficient_funds', 'soft_retryable'],
  ]) {
    const { execute, writes } = await renewalRefusal({ decline_code: 'insufficient_funds', advice_code: 'try_again_later',
      payment_intent: { id: 'pi_private', status: 'requires_payment_method', latest_charge: 'ch_private',
        last_payment_error: { type: 'card_error', charge: 'ch_private', code: reason, message: sentinel } } });
    const result = await execute();
    assert.equal(result.outcome.kind, 'decline');
    assert.equal(result.outcome.refusal.code, expected);
    assert.deepEqual(writes, ['/v1/payment_intents']);
    assert.doesNotMatch(JSON.stringify(result), /SyntheticDoNotLogFixture|ch_private/u);
  }
  for (const conflict of [{ charge: 'ch_other' }, { payment_method: 'pm_other' }, { code: sentinel }]) {
    const { execute, writes } = await renewalRefusal({ decline_code: 'insufficient_funds',
      payment_intent: { id: 'pi_private', status: 'requires_payment_method',
        last_payment_error: { type: 'card_error', code: 'card_declined', ...conflict } } });
    await assert.rejects(execute, ProviderUnavailable);
    assert.deepEqual(writes, ['/v1/payment_intents']);
  }
});

test('unverified refusals keep the original renewal attempt unknown', async () => {
  const hints = { decline_code: 'insufficient_funds', advice_code: 'try_again_later' };
  for (const [error, status] of [
    [{ ...hints, type: 'api_error' }, 402], [{ ...hints, type: 'invalid_request_error' }, 400],
    [{ ...hints, code: sentinel }, 402], [hints, 400], [hints, 503], [null, 0],
  ] as const) {
    const { execute, writes, evidence } = await renewalRefusal(error, status);
    await assert.rejects(execute, ProviderUnavailable);
    await assert.rejects(execute, new Error(integrityRefusal));
    assert.deepEqual(writes, ['/v1/payment_intents']);
    assert.equal(evidence.length, 1);
    assert.match(JSON.stringify(evidence), /"effect":"unknown"/u);
    assert.doesNotMatch(JSON.stringify(evidence), /SyntheticDoNotLogFixture|mutation-key|pi_private|ch_private/u);
  }
  const state = await renewalRefusal({ ...hints, type: 'invalid_request_error', code: 'payment_intent_unexpected_state' }, 400);
  await assert.rejects(state.execute, error => {
    assert.ok(error instanceof CardRejection);
    assert.equal(error.type, undefined);
    assert.deepEqual({ ...error }, { code: 'payment_intent_unexpected_state' });
    return true;
  });
});

test('card retrieval preserves the presence of a decline but only exposes an allowlisted code', async () => {
  const intent = { id: 'pi_test', status: 'requires_payment_method', amount: 4719, amount_received: 0,
    currency: 'usd', client_secret: 'synthetic_handoff', customer: null, payment_method: null };
  const expected = { ...intent, latest_charge: 'ch_test', next_action: null };
  let error: object = {};
  const client = createCardPaymentIntentClient(await open(async (...request) => {
    if (!request[2].startsWith('/v1/payment_intents/pi_test')) return health(...request);
    return reply({ ...intent, latest_charge: { id: 'ch_test' }, ...error });
  }));
  for (error of [{}, { last_payment_error: null }]) {
    const result = await client.retrievePaymentIntent(intent.id);
    assert.equal(Object.hasOwn(result, 'last_payment_error'), false);
    assert.equal(JSON.stringify(result), JSON.stringify(expected));
  }
  // The recovery read gives the same facts, the order that the payment names and the time of its charge.
  assert.deepEqual(await client.retrievePaymentIntentForRecovery(intent.id), { intent: expected, localIntentId: null, chargedAt: null });
  error = { metadata: { paymentIntentId: 'local-intent' }, latest_charge: { id: 'ch_test', created: 1767323045 } };
  assert.deepEqual(await client.retrievePaymentIntentForRecovery(intent.id), { intent: expected, localIntentId: 'local-intent', chargedAt: 1767323045 });
  for (const code of ['card_declined', sentinel]) {
    // Without an error type the observation stays redacted to the presence of a decline and an allowlisted code.
    error = { last_payment_error: { code, message: sentinel, payment_method: { id: sentinel }, decline_code: 'insufficient_funds' } };
    assert.deepEqual(await client.retrievePaymentIntent(intent.id), {
      ...expected, last_payment_error: { code: code === sentinel ? null : code },
    });
  }
  // A provider card error has a type. The issuer's reason and advice decide whether a retry may follow, so they are kept when known.
  const typed = { type: 'card_error', code: 'card_declined', message: sentinel, payment_method: { id: 'pm_test', type: 'card' } };
  for (const reason of [{}, { decline_code: 'insufficient_funds', advice_code: 'try_again_later' }]) {
    error = { last_payment_error: { ...typed, ...reason } };
    assert.deepEqual(await client.retrievePaymentIntent(intent.id), {
      ...expected, last_payment_error: { type: 'card_error', code: 'card_declined', ...reason },
    });
  }
  // An unknown code, reason or advice is no answer: the read is refused, so no refusal is recorded or retried from it.
  for (const unknown of [{ code: sentinel }, { decline_code: sentinel }, { advice_code: sentinel }]) {
    error = { last_payment_error: { ...typed, ...unknown } };
    await assert.rejects(client.retrievePaymentIntent(intent.id), ProviderUnavailable);
    await assert.rejects(client.retrievePaymentIntentForRecovery(intent.id), ProviderUnavailable);
  }
});

test('renewal history requires an explicit last page', async () => {
  const data = [{ id: 'pi_test', metadata: { paymentIntentId: 'local' } }];
  let page: object = { data };
  const client = createCardPaymentIntentClient(await open(async (...request) =>
    request[2].startsWith('/v1/payment_intents?') ? reply(page) : health(...request)));
  for (const has_more of [undefined, null, 0, 'false', false]) {
    page = has_more === undefined ? { data } : { data, has_more };
    assert.equal((await client.listCustomerPaymentIntents('cus_test')).complete, has_more === false);
  }
});

test('renewal closure facts come only from an expanded test card decline', async () => {
  const metadata = { mode: 'subscription_cycle', providerFlow: 'off_session_payment', source: 'openlup.payment-control',
    orderRef: 'order', paymentIntentId: 'local', providerRequestFingerprint: 'fingerprint', note: sentinel };
  const error = { type: 'card_error', code: 'card_declined', decline_code: 'insufficient_funds',
    charge: 'ch_test', payment_method: { id: 'pm_test', type: 'card', livemode: false, customer: 'cus_test' }, message: sentinel };
  const charge = { id: 'ch_test', status: 'failed', livemode: false, customer: 'cus_test', payment_intent: 'pi_test',
    payment_method: 'pm_test', payment_method_details: { type: 'card' }, amount: 4719, currency: 'usd', paid: false,
    captured: false, refunded: false, amount_captured: 0, amount_refunded: 0, description: sentinel };
  const intent = { id: 'pi_test', status: 'requires_payment_method', amount: 4719, amount_received: 0,
    amount_capturable: 0, capture_method: 'automatic', next_action: null, currency: 'usd', customer: 'cus_test',
    payment_method: null, metadata, latest_charge: charge, livemode: false, last_payment_error: error };
  let facts: object = intent;
  const client = createCardPaymentIntentClient(await open(async (...request) =>
    request[2].startsWith('/v1/payment_intents/pi_test') ? reply(facts) : health(...request)));
  const read = () => client.retrievePaymentIntentForRecovery(intent.id);
  const result = await read();
  assert.equal(result.renewal?.charge.method, 'pm_test');
  assert.equal(result.renewal?.errorCharge, 'ch_test');
  assert.equal(result.renewal?.errorMethod, 'pm_test');
  assert.equal(JSON.stringify(result).includes(sentinel), false);
  for (const payment_method of ['pm_test', { id: 'pm_test', type: 'card', livemode: false }]) {
    facts = { ...intent, payment_method };
    assert.equal((await read()).renewal?.charge.method, 'pm_test');
  }
  for (const change of [{ livemode: true }, { next_action: undefined }, { amount_capturable: 1 }, { latest_charge: 'ch_test' },
    { payment_method: { ...error.payment_method, customer: 'cus_other' } },
    { last_payment_error: { ...error, payment_method: { ...error.payment_method, customer: 'cus_other' } } },
    { last_payment_error: { ...error, payment_method: { ...error.payment_method, livemode: true } } },
    { last_payment_error: { ...error, payment_method: { id: 'pm_test' } } },
    { payment_method: {} }, { payment_method: { id: 'pm_test' } }, { payment_method: { id: 'pm_test', type: 'us_bank_account' } },
    { payment_method: { type: 'card' } }, { payment_method: { id: 'pm_test', type: 'card', livemode: true } },
    { latest_charge: { ...charge, amount_captured: 1 } }, { latest_charge: { ...charge, payment_intent: 'pi_other' } }]) {
    facts = { ...intent, ...change };
    assert.equal((await read()).renewal, undefined);
  }
  facts = { ...intent, status: 'canceled' };
  const canceled = await client.cancelPaymentIntent(intent.id);
  assert.ok('last_payment_error' in canceled);
  assert.ok(canceled.last_payment_error);
  assert.equal(JSON.stringify(canceled).includes(sentinel), false);

  // Only the POST reply changes. Both reads stay conclusive, even when
  // the cancellation transport loses its reply.
  const after = { ...intent, status: 'canceled', last_payment_error: null };
  const method = error.payment_method;
  facts = after;
  const closed = await client.cancelPaymentIntent(intent.id);
  assert.ok('metadata' in closed);
  assert.deepEqual(closed.metadata, { paymentIntentId: 'local', orderRef: 'order', providerRequestFingerprint: 'fingerprint',
    mode: 'subscription_cycle', providerFlow: 'off_session_payment', source: 'openlup.payment-control' });
  assert.equal(JSON.stringify(closed).includes(sentinel), false);
  for (const [expected, changes] of [
    ['closed_zero', [null, {}, { latest_charge: charge.id }, { payment_method: method }, { payment_method: method.id }]],
    ['unknown', [
      ...[charge.id, charge].flatMap(latest_charge =>
        [null, undefined, {}, ...Object.keys(metadata).filter(key => key !== 'note').map(key => ({ ...metadata, [key]: 'other' }))]
          .map(metadata => ({ latest_charge, metadata }))),
      { payment_method: { ...method, type: 'us_bank_account' } }, { payment_method: {} }, { payment_method: undefined },
      { payment_method: { ...method, customer: 'cus_other' }, latest_charge: charge.id },
      { latest_charge: { ...charge, payment_method: 'pm_other' } }, { latest_charge: { ...charge, amount: 1 } },
      { latest_charge: { ...charge, currency: 'eur' } }, { latest_charge: { ...charge, paid: true } },
      { amount_capturable: 1 }, { livemode: true }, { next_action: undefined }, { last_payment_error: undefined },
      { last_payment_error: error }, { customer: { id: 'cus_test', livemode: true } },
    ]],
  ] as const) {
    for (const change of changes) {
      const calls: string[] = [];
      const transport = await open(async (...request) => {
        if (!request[2].startsWith('/v1/payment_intents/')) return health(...request);
        calls.push(request[3]);
        if (request[3] === 'GET') return reply(calls.length === 1 ? intent : after);
        if (!change) throw new Error(sentinel);
        return reply({ ...after, ...change });
      });
      const adapter: PaymentAdapter = createStripePaymentAdapter({ client: createCardPaymentIntentClient(transport),
        mode: 'test', supportedCurrencies: ['USD'], webhookSigningSecrets: [] });
      const result = await adapter.readbackPort.closeDeclinedRenewal!({
        identity: { provider: referenceCardProvider, intentRef: 'local', attemptRef: 'one', providerPaymentRef: intent.id },
        accountRef: account, orderRef: 'order', customerRef: 'cus_test', methodRef: 'pm_test', fingerprint: 'fingerprint',
        failureClass: 'soft_retryable', expectedMoney: { amountMinor: 4719, currency: 'USD' }, stillAuthorized: async () => true,
      });
      assert.deepEqual(calls, ['GET', 'POST', 'GET']);
      assert.equal(result, expected, JSON.stringify(change));
    }
  }
});

test('renewal readback keeps verified issuer errors and refuses conflicting card evidence', async () => {
  const identity = { provider: referenceCardProvider, providerPaymentRef: 'pi_test', intentRef: 'local', attemptRef: 'attempt' };
  const expectedMoney = { amountMinor: 4719, currency: 'USD' };
  const card = { type: 'card_error', code: 'processing_error', message: sentinel };
  let error: object = card;
  let latestCharge: string | null = null;
  const reads: string[] = [];
  const client = createCardPaymentIntentClient(await open(async (...request) => {
    if (!request[2].startsWith('/v1/payment_intents/pi_test')) return health(...request);
    reads.push(request[3]);
    return reply({ id: 'pi_test', status: 'requires_payment_method', amount: 4719, currency: 'usd', amount_received: 0,
      payment_method: 'pm_test', latest_charge: latestCharge, metadata: { paymentIntentId: 'local' }, last_payment_error: error });
  }));
  const adapter: PaymentAdapter = createStripePaymentAdapter({ client, mode: 'test', supportedCurrencies: ['USD'], webhookSigningSecrets: [] });
  const read = () => adapter.readbackPort.readPayment({ identity, expectedMoney, purpose: 'recovery' });
  for (const [source, expected] of [
    [card, 'soft_retryable'],
    [{ ...card, code: 'expired_card', payment_method: { id: 'pm_test', type: 'card' } }, 'hard_do_not_retry'],
    [{ ...card, advice_code: 'do_not_try_again' }, 'hard_do_not_retry'],
    [{ ...card, decline_code: 'stolen_card' }, 'hard_do_not_retry'],
  ] as const) {
    error = source;
    const result = await read();
    assert.equal(result.kind, 'failed');
    assert.equal(result.refusal?.code, expected);
    assert.doesNotMatch(JSON.stringify(result), /SyntheticDoNotLogFixture/u);
  }
  latestCharge = 'ch_current';
  for (error of [{ ...card, type: 'api_error' }, { ...card, type: sentinel },
    { ...card, charge: 'ch_other' }, { ...card, code: sentinel }, { ...card, decline_code: sentinel },
    { ...card, payment_method: { id: 'pm_other' } }, { ...card, payment_method: { id: 'pm_test', type: 'other' } }]) {
    assert.equal((await read()).kind, 'unknown');
  }
  assert.deepEqual(reads, Array(11).fill('GET'));
});

test('createCardPaymentIntentClient pins card-only payment_method_types and automatic capture_method', async () => {
  const calls: Array<{ params: Record<string, unknown>; options: { idempotencyKey: string } }> = [];
  const fakeProvider = {
    scope: { accountRef: 'acct_test_card', mode: 'test' as const },
    card: {
      async create(params: Record<string, unknown>, options: { idempotencyKey: string }) {
        calls.push({ params, options });
        return {
          id: 'pi_test_1',
          status: 'requires_payment_method',
          amount: params.amount,
          amount_received: 0,
          currency: params.currency,
          client_secret: 'pi_test_1_secret_transient',
          customer: null,
          payment_method: null,
          latest_charge: null,
          next_action: null,
        };
      },
      async retrieve() { throw new Error('unused'); },
      async cancel() { throw new Error('unused'); },
      async customer() { throw new Error('unused'); },
    },
  } as unknown as VerifiedTestProvider;

  const client = createCardPaymentIntentClient(fakeProvider);
  const created = await client.createPaymentIntent(
    { amount: 4719, currency: 'usd', metadata: { orderRef: 'ord-1' } },
    { idempotencyKey: 'idem-card-1' },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.params.payment_method_types, ['card']);
  assert.equal(calls[0]!.params.capture_method, 'automatic');
  assert.equal('automatic_payment_methods' in calls[0]!.params, false);
  assert.equal(created.client_secret, 'pi_test_1_secret_transient');
  assert.equal('confirm' in calls[0]!.params, false);

  const renewal = { amount: 5899, currency: 'usd', metadata: { orderRef: 'ord-2' }, customer: 'cus_1', offSession: true };
  await assert.rejects(client.createPaymentIntent(renewal, { idempotencyKey: 'idem-card-2' }), { message: integrityRefusal });
  await client.createPaymentIntent({ ...renewal, paymentMethod: 'pm_1' }, { idempotencyKey: 'idem-card-2' });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1]!.params, { amount: 5899, currency: 'usd', customer: 'cus_1', metadata: renewal.metadata,
    payment_method_types: ['card'], capture_method: 'automatic', payment_method: 'pm_1', off_session: true, confirm: true });
  assert.equal(new CardRejection('card_declined').type, 'StripeCardError');
  assert.equal(new CardRejection('payment_intent_unexpected_state').type, undefined);
});

test('a store refund is sent once with its request key and only a definite refusal releases it', async () => {
  const writes: string[] = [];
  let answer: [object, number?] = [{}];
  const refund = { id: 're_test', status: 'succeeded', amount: 1000, currency: 'usd', metadata: { openlup_refund_request: 'request-1' } };
  const client = createCardPaymentIntentClient(await open(async (...request) => {
    if (!request[2].startsWith('/v1/refunds')) return health(...request);
    if (request[3] !== 'POST') return reply({ object: 'list', data: [refund], has_more: true });
    writes.push(String(request[5]));
    return reply(...answer);
  }));
  const adapter = createStripePaymentAdapter({ client, mode: 'test', supportedCurrencies: ['USD'], webhookSigningSecrets: ['fixture'] });
  assert.equal(adapter.capabilities.refundCreate, 'supported');
  const send = (providerIdempotencyKey: string) => adapter.createRefund!({ providerPaymentRef: 'pi_test', providerIdempotencyKey,
    money: { amountMinor: 1000, currency: 'USD' } });
  answer = [refund];
  assert.deepEqual(await send('request-1'), { kind: 'accepted', status: 'succeeded', providerRefundRef: 're_test',
    money: { amountMinor: 1000, currency: 'USD' } });
  assert.match(writes[0]!, /payment_intent=pi_test/u);
  answer = [{ error: { type: 'invalid_request_error', code: 'charge_already_refunded', message: sentinel } }, 400];
  assert.deepEqual(await send('request-2'), { kind: 'refused', refusal: { code: 'hard_do_not_retry', hints: [] }, alreadyRefunded: true });
  // Only the whole payment is back. A refund that is too large, for example after a partial one, says nothing like it.
  answer = [{ error: { type: 'invalid_request_error', code: 'amount_too_large', message: sentinel } }, 400];
  assert.deepEqual(await send('request-4'), { kind: 'refused', refusal: { code: 'hard_do_not_retry', hints: [] } });
  answer = [{ error: { type: 'api_error', code: 'charge_already_refunded', message: sentinel } }, 503];
  await assert.rejects(send('request-3'), ProviderUnavailable);
  assert.equal(writes.length, 4);
  const find = (providerIdempotencyKey: string) => adapter.findRefund!({ providerPaymentRef: 'pi_test', providerIdempotencyKey });
  assert.deepEqual(await find('request-1'), { kind: 'found', providerRefundRef: 're_test', status: 'succeeded',
    money: { amountMinor: 1000, currency: 'USD' } });
  // The provider has older refunds that this page does not show.
  assert.deepEqual(await find('request-3'), { kind: 'unknown' });
  assert.equal(writes.length, 4);
});

test('a cancellation that failed once can be sent again by the same process', async () => {
  const keys: unknown[] = [];
  const provider = await open(async (...request) => {
    if (request[3] === 'GET') return health(...request);
    keys.push(Object.entries(request[4]).find(([name]) => name.toLowerCase() === 'idempotency-key')?.[1]);
    if (keys.length === 1) throw new Error(sentinel);
    return reply({ id: 'pi_test', object: 'payment_intent', status: 'canceled', amount: 4719, amount_received: 0, currency: 'usd' });
  });
  const client = createCardPaymentIntentClient(provider);
  await assert.rejects(client.cancelPaymentIntent('pi_test'), ProviderUnavailable);
  assert.equal((await client.cancelPaymentIntent('pi_test')).status, 'canceled');
  assert.equal(new Set(keys).size, 2);
});

test('a reversal that never reached the tax provider is looked up, then sent again under the same reference', async () => {
  const store = selectDemoConfiguration()!;
  const marketPack = buildUsTaxMarketPack({ ...store, market: { ...store.market, country: 'US', currency: 'USD' },
    purchase: { ...store.purchase, taxBasis: 'tax_exclusive', taxExclusive: {
      installationRef: 'store', accountRef: 'acct_test', mode: 'test', channelKey: 'card_gateway', providerKey: 'card_gateway',
      paymentAccountRef: 'acct_test', market: 'US', shipFromRef: 'origin', policyRevision: 'policy-v1', classMapRevision: 'classes-v1',
      defaultTaxClassKey: 'standard', shippingTaxClassKey: 'shipping', carrierRef: 'carrier', serviceRef: 'ground', registeredSubdivisions: ['NY'],
      origin: { line1: '100 Warehouse Way', city: 'Albany', postalCode: '12207', countryCode: 'US', subdivisionCode: 'NY' },
    } } });
  const { scope } = marketPack;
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
