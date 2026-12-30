import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { access, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, lstat, readlink, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { delimiter, resolve, dirname, posix, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile, execFileSync, spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { z, type ZodType } from 'zod';
import { runSettingsCommand } from '@openlup/platform/operations/server';
import { savedAddressValidation } from '../owned/acquisition-policy.ts';
import { fragments } from '../owned/fragments.ts';
import { createSettingsBindings } from '../owned/settings-host.ts';
import { configurations } from '../owned/store.config.ts';
import { assertConfig, isValidMarketTimeZone, resolvePolicyAuthority, starterPolicyRevision } from '../shared/config.ts';
import { buildDemoSeed } from '../owned/demo-seed.ts';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { env } from 'node:process';
import { promisify } from 'node:util';
import ts from 'typescript';
import { proveStarterCatalogueWrappers, starterOptionalOwnedFiles, starterUpgradeSnapshot } from '../../../scripts/packages/distribution-cli-proof.ts';
import { readCurrentPackManifest } from '../../../scripts/packages/pack-manifest-input.ts';
import { encodeStarterSnapshot, readStarterCarrierSnapshot } from '../../../scripts/packages/starter-snapshot.ts';
import { resolveNpmCli } from '../../../scripts/local-toolchain.mjs';
// eslint-disable-next-line no-restricted-imports -- the source-only extraction witness checks the candidate upgrade engine before it is packed
import { applyAppUpgrade, planAppUpgrade } from '../../../packages/platform/src/lifecycle/appUpgrade.ts';
import { childScope, type ChildScope, type WatchedChild } from './child-signal.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
// Source-release tests keep scratch inside this application.
const scratch = resolve(root, '.context', 'extract-');
// The preview host's own readiness banner on stdout; a refusal on stderr that names a URL never matches.
const hostBanner = /^Neutral store local candidate: (http:\/\/127\.0\.0\.1:\d+)$/u;
// Extraction, typecheck and nested suites run before a child starts; the children's guard fires inside this bound.
const extractedTestTimeoutMs = 600_000;
const execFileAsync = promisify(execFile);
let baselineExtractedPromise: Promise<string> | undefined;
async function copyBaselineExtracted(target: string): Promise<void> {
  if (!baselineExtractedPromise) {
    baselineExtractedPromise = (async () => {
      let dir: string | undefined;
      try {
        await mkdir(dirname(scratch), { recursive: true });
        dir = await mkdtemp(resolve(dirname(scratch), 'extract-baseline-'));
        await execFileAsync(process.execPath, ['extract.mjs', dir], { cwd: root });
        return dir;
      } catch (error) {
        baselineExtractedPromise = undefined;
        if (dir) await rm(dir, { recursive: true, force: true });
        throw error;
      }
    })();
  }
  const baseline = await baselineExtractedPromise;
  await cp(baseline, target, { recursive: true, verbatimSymlinks: true });
}
after(async () => {
  if (!baselineExtractedPromise) return;
  const dir = await baselineExtractedPromise.catch(() => undefined);
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Run an extracted application's default test discovery with an empty environment and report its failing tests. */
async function passExtractedSuite(target: string, signal?: AbortSignal): Promise<string> {
  return await new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', '--test'], {
      cwd: target, env: {}, stdio: ['ignore', 'pipe', 'pipe'], signal, killSignal: 'SIGTERM',
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    child.once('error', rejectPromise);
    child.once('close', (status, exitSignal) => {
      try {
        const failureReport = stdout.indexOf('✖ failing tests:');
        assert.equal(status, 0, `extracted suite exited status=${status} signal=${exitSignal}\n${stdout.slice(Math.max(0, failureReport))}${stderr}`);
        assert.match(stdout, /fail 0/);
        resolvePromise(stdout);
      } catch (error) {
        rejectPromise(error);
      }
    });
  });
}

function assertNoOptionalOwnedImports(file: string, text: string): void {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  function visit(node: ts.Node): void {
    const specifier = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0]
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal
      : undefined;
    if (specifier && ts.isStringLiteralLike(specifier) && /^\.{1,2}\//u.test(specifier.text)) {
      const target = posix.join(posix.dirname(file), specifier.text);
      assert.ok(!starterOptionalOwnedFiles.has(target), `${file} imports optional owned file ${target}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

// A store may change its address policy, and test/e4-oms.test.ts follows that. This checks the policy that the starter ships, without a condition.
test('the shipped address policy checks ZIP codes and telephone numbers of the United States', () => {
  const { local, phonePrefix } = savedAddressValidation('US');
  assert.equal(phonePrefix, '1');
  for (const [value, valid] of [['10001', true], ['10001-1234', true], ['1000', false], ['AB1234', false]] as const) assert.equal(local.isValidPostalCode(value), valid, value);
  for (const [value, expected] of [['(212) 555-0100', '+12125550100'], ['+1 212 555 0100', '+12125550100'], ['555-0100', null]] as const) assert.equal(local.normalizePhone(value), expected, value);
});

// A store may change its order summary, and an upgrade keeps it. This checks the summary that the starter ships.
test('the shipped order summary has a discount line only for an order with a discount', t => {
  class Part {
    parts: Part[] = [];
    text: string;
    constructor(text = '') { this.text = text; }
    setAttribute() {}
    appendChild(part: Part) { this.parts.push(part); }
    get words(): string[] { return [this.text, ...this.parts.flatMap(part => part.words)].filter(Boolean); }
  }
  const browser = { Node: Part, document: { createElement: () => new Part(), createTextNode: (text: string) => new Part(text) } };
  const previous = Object.keys(browser).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  t.after(() => { for (const [name, value] of previous) if (value) Object.defineProperty(globalThis, name, value); else Reflect.deleteProperty(globalThis, name); });
  Object.assign(globalThis, browser);
  const words = (discountMinor: number) => (fragments.checkoutSummary({ t: (key: string) => key, money: String } as never,
    { subtotalMinor: 1000, discountMinor, shippingMinor: 500, totalMinor: 1500 - discountMinor } as never) as unknown as Part).words;
  assert.deepEqual(words(0), ['boxSummary', 'subtotal', '1000', 'shipping', '500', 'total', '1500', 'authoritative']);
  assert.deepEqual(words(250), ['boxSummary', 'subtotal', '1000', 'discount', '-250', 'shipping', '500', 'total', '1250', 'authoritative']);
});

// test/store-brief.test.ts checks this guidance only when the settings file has it, because an upgrade keeps an older file.
test('the shipped settings file has the guidance for a store from a brief', async () => {
  assert.match(await readFile(resolve(root, 'owned/settings-host.ts'), 'utf8'), /if \(config\.soleStore\)/u);
});

test('managed sources avoid literal imports of optional owned files', async () => {
  const ownership = JSON.parse(await readFile(resolve(root, 'ownership.json'), 'utf8')) as { managed: string[] };
  for (const file of ownership.managed) {
    if (/\.(?:ts|mts|mjs)$/u.test(file)) assertNoOptionalOwnedImports(file, await readFile(resolve(root, file), 'utf8'));
  }
});

test('literal static, dynamic and type imports of an optional owned file are detected', () => {
  for (const source of [
    "import { ownedPaymentElement } from '../owned/payment-rail.ts';",
    "const load = () => import('../owned/payment-rail.ts');",
    "type Rail = typeof import('../owned/payment-rail.ts');",
  ]) {
    assert.throws(() => assertNoOptionalOwnedImports('host/example.ts', source), /imports optional owned file/u);
  }
});

test('native starter declaration schemas accept and reject the same values as the former catalogue schemas', () => {
  const int32Max = 2147483647;
  const safeMax = Number.MAX_SAFE_INTEGER;
  const cases = [
    ['offer.freeShippingFromMinor', { type: 'integer', minimum: 0, maximum: int32Max },
      [0, 1000, int32Max], [-1, int32Max + 1, '1000']],
    ['offer.subscriptionDiscountBps', { type: 'integer', minimum: 0 },
      [0, 500, 10000, safeMax], [-1, safeMax + 1, '500']],
    ['purchase.reservationMinutes', { type: 'integer', minimum: 1, maximum: safeMax },
      [1, 30, safeMax], [0, safeMax + 1, '30']],
    ['subscriptionCreation.editWindowHours', { type: 'integer', minimum: 1, maximum: 720 },
      [1, 72, 720], [0, 721, '72']],
    ['subscriptionOffers.deliveryCycles', { type: 'object' },
      [configurations.supplements!.subscriptionOffers], [[]]],
    ['subscriptions.lifecycleNoticeRetryBudget', { type: 'integer', minimum: 1, maximum: int32Max },
      [1, 6, int32Max], [0, int32Max + 1, '6']],
  ] as const;
  const binding = createSettingsBindings({});
  assert.ok('file' in binding && binding.file);
  for (const [key, oldSchema, accepted, rejected] of cases) {
    const old = z.fromJSONSchema(oldSchema);
    const current: ZodType | undefined = binding.file.entries[key]?.descriptor?.schema;
    assert.ok(current, key);
    for (const [values, expected] of [[accepted, true], [rejected, false]] as const) {
      for (const value of values) {
        const message = key + ': ' + JSON.stringify(value);
        assert.equal(old.safeParse(value).success, expected, message);
        assert.equal(current.safeParse(value).success, expected, message);
      }
    }
  }
  const offersSchema = binding.file.entries['subscriptionOffers.deliveryCycles']?.descriptor?.schema;
  assert.ok(offersSchema);
  const badMinimum = structuredClone(configurations.supplements!.subscriptionOffers);
  badMinimum.classic.minimumBaseUnits = 0;
  const missingBySku = structuredClone(configurations.supplements!.subscriptionOffers);
  delete (missingBySku.classic as Partial<typeof missingBySku.classic>).bySku;
  for (const invalid of [{ classic: {}, sized: {} }, badMinimum, missingBySku]) {
    assert.equal(offersSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

async function starterSettings(configuration: string, args: string[], expectedStatus = 0) {
  let stdout = '';
  const status = await runSettingsCommand([...args, '--app', './owned/settings-host.ts', '--configuration', configuration, '--json'], {
    write: text => { stdout += text; },
    readStdin: async () => '',
  }, {
    bind: async input => createSettingsBindings(input),
    loadCheck: async input => createSettingsBindings(input),
  });
  assert.equal(status, expectedStatus, stdout);
  return JSON.parse(stdout);
}

const starterSettingLocations = [
  ['offer.savedCartDays', 'owned/store.config.ts', 'offer.savedCartDays'],
  ['renewal.retryBackoffHours', 'owned/renewal.config.ts', 'retryBackoffHours'],
  ['renewal.retryMaxAgeHours', 'owned/renewal.config.ts', 'retryMaxAgeHours'],
  ['renewal.usSaleRetry', 'owned/renewal.config.ts', 'usSaleRetry'],
  ['offer.shippingMinor', 'owned/store.config.ts', 'offer.shippingMinor'],
  ['purchase.tax.vatRateBps', 'owned/store.config.ts', 'purchase.tax.vatRateBps'],
  ['offer.minUnits', 'owned/store.config.ts', 'offer.minUnits'],
  ['offer.maxUnits', 'owned/store.config.ts', 'offer.maxUnits'],
  ['purchase.deliveryAlignment', 'owned/store.config.ts', 'purchase.deliveryAlignment'],
  ['purchase.attemptLimits', 'owned/store.config.ts', 'purchase.attemptLimits'],
  ['renewal.subscriptionCare.terms', 'owned/renewal.config.ts', 'subscriptionCare.terms'],
  ['renewal.subscriptionCare.pausePresets', 'owned/renewal.config.ts', 'subscriptionCare.pausePresets'],
  ['renewal.subscriptionCare.notices', 'owned/renewal.config.ts', 'subscriptionCare.notices'],
  ['legal.returnsDays', 'owned/store.config.ts', 'legal.returnsDays'],
  ['offer.subscriptionRoundingQuantumMinor', 'owned/store.config.ts', 'offer.subscriptionRoundingQuantumMinor'],
  ['market', 'owned/store.config.ts', 'market'],
  ['market.localePolicy', 'owned/market.config.ts', 'market'],
  ['purchase.contact', 'owned/store.config.ts', 'purchase.contact'],
  ['returns.reasons', 'owned/store.config.ts', 'returns.reasons'],
  ['orderControls.holdReasons', 'owned/store.config.ts', 'orderControls.holdReasons'],
  ['checkout.initialPaymentWindow', 'owned/acquisition-policy.ts', 'checkoutRecoverySchedule.initialTimeoutSeconds'],
  ['checkout.recoveryLinkPolicy', 'owned/acquisition-policy.ts', 'checkoutLinkPolicy'],
  ['checkout.waveWindows', 'owned/acquisition-policy.ts', 'checkoutWavePolicy'],
  ['renewal.subscriptionCare.retention', 'owned/renewal.config.ts', 'subscriptionCare.retention'],
  ['renewal.subscriptionCare.actions', 'owned/renewal.config.ts', 'subscriptionCare.actions'],
  ['renewal.subscriptionCare.recovered.windowSeconds', 'owned/renewal.config.ts', 'subscriptionCare.recovered.windowSeconds'],
  ['renewal.recovery', 'owned/renewal.config.ts', 'recovery'],
  ['renewal.notices.localePolicy', 'owned/renewal.config.ts', 'notices'],
  ['subscriptionEditing.sizedPreferences', 'owned/subscription-editing.ts', 'subscriptionEditing'],
  ['quote.acquisition.graduationCadenceDays', 'owned/quote.config.ts', 'quoteConfigurations'],
  ['pricing.minimumProductPayableMinor', 'owned/quote.config.ts', 'quoteConfigurations'],
  ['subscription_minimum_base_units', 'owned/store.config.ts', 'subscriptionOffers.classic.minimumBaseUnits'],
  ['subscription_sized_intro_phase', 'owned/subscription-editing.ts', 'subscriptionEditing'],
] as const;

test('settings check includes all new declarations and their edit locations in both configurations', async () => {
  for (const configuration of Object.keys(configurations)) {
    const checked = await starterSettings(configuration, ['check']);
    assert.equal(checked.configuration, configuration);
    assert.equal(checked.state, 'checked');
    assert.equal(checked.appValidation.state, 'passed');
    assert.equal(checked.rows.some((entry: { key: string }) => entry.key === 'shipping.rateResolver'), false);
    for (const [key, file, symbol] of starterSettingLocations) {
      const row = checked.rows.find((entry: { key: string }) => entry.key === key);
      assert.ok(row, key);
      assert.equal(row.takesEffect, row.kind === 'installed' ? 'No settings write operation is available for this key.' : `${file} ${symbol}`, key);
      assert.equal(row.file.state, 'present', key);
      assert.deepEqual(row.file.location, { file, symbol }, key);
      if (key === 'market') {
        const { country, currency, timezone } = configurations[configuration]!.market;
        assert.deepEqual(row.file.value, { country, currency, timezone });
      }
      assert.equal(row.validation.state, key === 'legal.returnsDays' ? 'not-validated' : 'valid', key);
    }
    const rateResolver = await starterSettings(configuration, ['show', 'shipping.rateResolver']);
    assert.equal(rateResolver.setting.kind, 'callback');
  }
});

test('settings check identifies invalid object and array members in scratch configurations', async () => {
  const configuration = 'settings-review-scratch';
  const cases: readonly [string, string[], 'passed' | 'failed', (config: typeof configurations[string]) => void][] = [
    ['renewal.retryBackoffHours', ['0'], 'failed', config => { config.renewal.retryBackoffHours = [0, 24, 48]; }],
    ['renewal.retryMaxAgeHours', [], 'failed', config => { config.renewal.retryMaxAgeHours = 0; }],
    ['subscriptionOffers.deliveryCycles', ['classic', 'minimumBaseUnits'], 'failed', config => {
      config.subscriptionOffers.classic.minimumBaseUnits = 0;
    }],
    ['purchase.deliveryAlignment', [], 'failed', config => { Object.assign(config.purchase, { deliveryAlignment: 'protect' }); }],
    ['purchase.attemptLimits', ['maxPerEmail'], 'failed', config => { config.purchase.attemptLimits.maxPerEmail = 0; }],
    ['purchase.attemptLimits', ['maxEntries'], 'passed', config => {
      delete (config.purchase.attemptLimits as Partial<typeof config.purchase.attemptLimits>).maxEntries;
    }],
    ['purchase.attemptLimits', [], 'passed', config => {
      Object.assign(config.purchase.attemptLimits, { extraLimit: 10 });
    }],
    ['renewal.subscriptionCare.terms', ['pauseDays'], 'failed', config => { config.renewal.subscriptionCare.terms.pauseDays = 0; }],
    ['renewal.subscriptionCare.pausePresets', ['allowed', '0'], 'failed', config => {
      Object.assign(config.renewal.subscriptionCare.pausePresets, { allowed: ['forever'] });
    }],
    ['renewal.subscriptionCare.notices', ['operatorMaxAttempts'], 'failed', config => {
      config.renewal.subscriptionCare.notices.operatorMaxAttempts = 0;
    }],
    ['market', ['country'], 'failed', config => { config.market.country = 'USA'; }],
  ];
  for (const [key, path, appValidationState, change] of cases) {
    const config = { ...structuredClone(configurations.supplements!), id: configuration };
    change(config);
    configurations[configuration] = config;
    try {
      const checked = await starterSettings(configuration, ['check'], 1);
      assert.equal(checked.state, 'invalid', key);
      assert.equal(checked.appValidation.state, appValidationState, key);
      const row = checked.rows.find((entry: { key: string }) => entry.key === key);
      assert.equal(row?.validation.state, 'invalid', key);
      assert.deepEqual(row?.validation.paths, [path], key);
      assert.ok(Array.isArray(row?.validation.messages) && row.validation.messages.length > 0, key);
      assert.ok(row.validation.messages.every((message: unknown) => typeof message === 'string' && message.length > 0), key);
    } finally {
      delete configurations[configuration];
    }
  }
});

test('settings show leaves frozen values empty for admission rules and notice windows', async () => {
  for (const key of ['offer.minUnits', 'offer.maxUnits', 'renewal.subscriptionCare.pausePresets', 'renewal.subscriptionCare.notices']) {
    const shown = await starterSettings('supplements', ['show', key]);
    assert.deepEqual(shown.setting.effect.frozenOn, [], key);
  }
});

test('settings check names the offer member when zero cadence prevents configuration loading', async () => {
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  try {
    await copyBaselineExtracted(target);
    const store = resolve(target, 'owned/store.config.ts');
    const source = await readFile(store, 'utf8');
    assert.ok(source.includes('offers(set(28, 56), 28,'));
    await writeFile(store, source.replace('offers(set(28, 56), 28,', 'offers(set(0, 56), 28,'));
    const app = resolve(target, 'owned/settings-host.ts');
    let stdout = '';
    const status = await runSettingsCommand(['check', '--app', app, '--json'], {
      write: text => { stdout += text; },
      readStdin: async () => '',
    }, {
      bind: async input => createSettingsBindings(input),
      loadCheck: async input => (await import(pathToFileURL(input.app).href)).createSettingsBindings(input),
    });
    assert.equal(status, 1, stdout);
    const checked = JSON.parse(stdout);
    assert.equal(checked.state, 'invalid');
    assert.equal(checked.appValidation.state, 'failed');
    assert.equal(checked.appValidation.phase, 'load');
    assert.match(checked.appValidation.message, /^starter_subscription_offer_invalid \(subscriptionOffers\.<mode>\.days: .+\)$/);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('settings list finds starter declarations by customer and operator goals', async () => {
  const goals = [
    ['virtual bundles', 'offer.bundleSales'],
    ['delivery alignment', 'purchase.deliveryAlignment'],
    ['per-SKU quantity rules', 'subscriptionOffers.deliveryCycles'],
    ['delivery interval', 'subscriptionOffers.deliveryCycles'],
    ['payment retry', 'renewal.retryBackoffHours'],
    ['dunning schedule', 'renewal.retryBackoffHours'],
    ['overdue retry', 'renewal.retryMaxAgeHours'],
    ['flat shipping', 'offer.shippingMinor'],
    ['delivery fee', 'offer.shippingMinor'],
    ['vat', 'purchase.tax.vatRateBps'],
    ['tax rate', 'purchase.tax.vatRateBps'],
    ['quantity limit', 'offer.minUnits', 'offer.maxUnits'],
    ['pause duration', 'renewal.subscriptionCare.terms'],
    ['pause presets', 'renewal.subscriptionCare.pausePresets'],
    ['reminder window', 'renewal.subscriptionCare.notices'],
    ['return window', 'legal.returnsDays'],
    ['rounding', 'offer.subscriptionRoundingQuantumMinor'],
    ['currency', 'market'],
    ['carrier', 'shipping.rateResolver'],
    ['shipping provider', 'shipping.rateResolver'],
  ] as const;
  for (const configuration of Object.keys(configurations)) {
    for (const [goal, ...keys] of goals) {
      const listed = await starterSettings(configuration, ['list', '--goal', goal]);
      const matches = listed.entries.map((entry: { key: string }) => entry.key);
      for (const key of keys) assert.ok(matches.includes(key), `${configuration}: ${goal} must find ${key}`);
    }
  }
});

test('settings report the delivery alignment requirement independently from database mode', async () => {
  const configuration = 'settings-alignment';
  const config = { ...structuredClone(configurations.supplements!), id: configuration };
  configurations[configuration] = config;
  try {
    const read = async () => (await starterSettings(configuration, ['show', 'purchase.deliveryAlignment'])).observation;
    assert.deepEqual(await read(), { state: 'file', configuration, value: null });
    config.purchase.deliveryAlignment = 'auto_align';
    assertConfig(config);
    assert.deepEqual(await read(), { state: 'file', configuration, value: 'auto_align' });
    Object.assign(config.purchase, { deliveryAlignment: null });
    assert.throws(() => assertConfig(config), /starter_purchase_configuration_invalid/);
  } finally { delete configurations[configuration]; }
});

test('settings show reports the selected declarations from the selected file', async () => {
  for (const [configuration, config] of Object.entries(configurations)) {
    const settings = {
      'offer.bundleSales': config.offer.bundleSales ?? true,
      'offer.freeShippingFromMinor': config.offer.freeShippingFromMinor,
      'offer.subscriptionDiscountBps': config.offer.subscriptionDiscountBps,
      'purchase.reservationMinutes': config.purchase.reservationMinutes,
      'subscriptionCreation.editWindowHours': config.subscriptionCreation.editWindowHours,
      'subscriptionOffers.deliveryCycles': config.subscriptionOffers,
      'subscriptions.lifecycleNoticeRetryBudget': config.renewal.subscriptionCare.dispatch.maxAttempts,
    };
    for (const [key, value] of Object.entries(settings)) {
      const shown = await starterSettings(configuration, ['show', key]);
      assert.equal(shown.setting.key, key);
      assert.deepEqual(shown.observation, { state: 'file', configuration, value }, key);
    }
  }
});

const managedHint = 'Managed by OpenLup. Use AGENTS.md to find the owned extension point.';
const catalogueHint = 'Managed by OpenLup. Use owned/catalogue.ts and owned/catalogue-rules.cjs for catalogue definitions and rules.';
const managedHeaderFixtures = [
  ['Dockerfile', 'FROM node:24.24.0-bookworm-slim AS application\n', `# ${managedHint}`, '# syntax=docker/dockerfile:1\nFROM scratch\n'],
  ['index.html', '<!doctype html>\n', `<!-- ${managedHint} -->`, '<!doctype html><html></html>\n'],
  ['client/style.css', '', `/* ${managedHint} */`, '@charset "UTF-8";\n:root {}\n'],
] as const;

const ordinaryPackageHash = '3ed5dbfd080225e56e1a4724d4b9c6a6bfdc7f0f23aa5920c0c6ad4e3ebd4db4';

for (const layout of ['full', 'skeleton']) test(`capabilities identify account owners and invalid declarations in ${layout}`, async t => {
  await mkdir(dirname(scratch), { recursive: true });
  const dir = await mkdtemp(scratch);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thin = layout === 'skeleton';
  execFileSync(process.execPath, ['extract.mjs', dir, ...(thin ? ['--skeleton'] : [])], { cwd: root, stdio: 'pipe' });
  const args = [thin ? '_managed/host/capabilities.ts' : 'host/capabilities.ts', 'supplements', '--json'];
  const inspect = () => JSON.parse(execFileSync(process.execPath, args, { cwd: dir, encoding: 'utf8' })).customerAccount;
  const input = JSON.stringify({ cart: { schemaVersion: 1, configuration: 'supplements', mode: 'one_time',
    cadenceDays: null, lines: [{ sku: 'ASTER-DAWN-60', quantity: 2 }] }, payment: 'missing' });
  const resultWithCart = JSON.parse(execFileSync(process.execPath, [...args, '--proposal'], { cwd: dir, encoding: 'utf8', input }));
  assert.equal(resultWithCart.layout, layout);
  assert.equal(resultWithCart.operations.quote.eligibility, 'eligible');
  assert.equal(resultWithCart.operations.purchase.missingBinding, 'paymentChannel');
  const routes = [{ locale: 'en', path: '/account' }, { locale: 'pl', path: '/konto' }];
  if (!thin) {
    assert.deepEqual(inspect().routes, routes.map(route => ({ ...route, client: 'managed' })));
    execFileSync('./lifecycle', ['scaffold', 'client'], { cwd: dir, stdio: 'pipe' });
  }
  const account = inspect();
  assert.equal(account.runtime, 'unknown');
  assert.equal(account.activeReschedule.file, thin ? 'owned/store.config.ts' : 'owned/renewal.config.ts');
  await access(resolve(dir, account.activeReschedule.file));
  assert.deepEqual(account.routes, routes.map(route => ({ ...route, client: 'owned' })));
  const file = resolve(dir, account.clientDeclaration);
  const proof = JSON.parse(await readFile(file, 'utf8'));
  proof.host.client.paths = ['/account'];
  await writeFile(file, JSON.stringify(proof));
  assert.deepEqual(inspect().routes, [{ ...routes[0], client: 'owned' }, { ...routes[1], client: 'managed' }]);
  proof.host.client.paths = [];
  await writeFile(file, JSON.stringify(proof));
  const result = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 1);
  const refusal = JSON.parse(result.stdout);
  assert.equal(refusal.scope, 'unavailable');
  assert.equal(refusal.code, 'starter_client_declaration_invalid');
  assert.equal(refusal.file, 'owned/storefront-proof.json');
  assert.match(refusal.observed, /paths/);
  assert.match(refusal.fix, /host\.client/);
  assert.match(refusal.recheck, /Repeat/);
  assert.equal(result.stdout.includes(dir), false);
});

for (const layout of ['full', 'skeleton']) test(`shipping change CLI stages only the owned threshold in ${layout}`, async t => {
  await mkdir(dirname(scratch), { recursive: true });
  const dir = await mkdtemp(scratch);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const thin = layout === 'skeleton';
  execFileSync(process.execPath, ['extract.mjs', dir, ...(thin ? ['--skeleton'] : [])], { cwd: root, stdio: 'pipe' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const entry = thin ? '_managed/host/shipping-change.ts' : 'host/shipping-change.ts';
  const report = JSON.parse(execFileSync(process.execPath, [
    thin ? '_managed/host/capabilities.ts' : 'host/capabilities.ts', 'supplements', '--json',
  ], { cwd: dir, encoding: 'utf8' }));
  assert.equal(report.layout, layout);
  assert.equal(report.runtime.shippingResolver, 'unknown');
  assert.equal(report.declaredOffer.currency, 'XTS');
  assert.equal(report.declaredOffer.both, 3);
  const args = [entry, 'supplements', '1001', 'default'];
  const run = (...extra: string[]) => JSON.parse(execFileSync(process.execPath, [...args, ...extra], {
    cwd: dir, encoding: 'utf8', stdio: 'pipe',
  }));
  const uncommitted = spawnSync(process.execPath, args, { cwd: dir, encoding: 'utf8' });
  assert.notEqual(uncommitted.status, 0);
  assert.match(uncommitted.stderr, /shipping_change_base_required/);
  git('config', 'user.name', 'Starter test');
  git('config', 'user.email', 'fixture@localhost');
  git('config', 'commit.gpgsign', 'false');
  git('add', '.');
  git('commit', '-qm', 'Initial store');
  const before = git('rev-parse', 'HEAD');
  const preview = run();
  assert.equal(preview.base, before);
  assert.equal(preview.current, 1000);
  assert.equal(preview.current, report.declaredOffer.freeShippingFromMinor);
  assert.equal(preview.flatMinor, report.declaredOffer.shippingMinor);
  assert.equal(preview.target, 1001);
  const { ref } = run(preview.digest);
  const staged = git('rev-parse', ref);
  assert.equal(git('rev-parse', ref + '^'), before);
  assert.equal(git('diff', '--name-only', before, ref), 'owned/store.config.ts');
  assert.match(git('show', ref + ':owned/store.config.ts'), /freeShippingFromMinor: 1001/);
  assert.equal(run(preview.digest).ref, ref);
  assert.equal(git('rev-parse', ref), staged);
  assert.equal(git('rev-parse', 'HEAD'), before);
  assert.equal(git('status', '--porcelain'), '');
});

test('extract prints an absolute path when target is outside cwd and keeps relative paths inside cwd', async t => {
  const outside = await mkdtemp(resolve(tmpdir(), 'openlup-extract-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const target = resolve(outside, 'store');
  const stdout = execFileSync(process.execPath, ['extract.mjs', target], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
  const firstLine = stdout.split('\n')[0]!;
  assert.equal(firstLine, `Created independent application: ${target}`);
  assert.equal(firstLine.includes('..'), false);
  const ownership = JSON.parse(await readFile(resolve(target, 'ownership.json'), 'utf8')) as { owned: string[] };
  assert.ok(ownership.owned.includes('.mcp.json'));
});

test('extract creates an independent repository and refuses to overwrite an existing one', async () => {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  try {
    const stdout = execFileSync(process.execPath, ['extract.mjs', target], { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    assert.equal(stdout, `Created independent application: ${relative(root, target)}\n`
      + 'Read README.md before installing. Local candidates are not published releases.\n');
    const mcpConfig = JSON.parse(await readFile(resolve(target, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    assert.deepEqual(Object.keys(mcpConfig.mcpServers).sort(), [
      'openlup-context',
      'openlup-recipe',
      'openlup-settings',
    ]);
    assert.deepEqual(mcpConfig.mcpServers['openlup-context'], { command: 'npx', args: ['--no', '--', 'openlup-context', 'mcp'] });
    assert.deepEqual(mcpConfig.mcpServers['openlup-settings'], { command: 'npm', args: ['--silent', 'run', 'settings', '--', 'mcp'] });
    assert.deepEqual(mcpConfig.mcpServers['openlup-recipe'], { command: 'npx', args: ['--no', '--', 'openlup', 'recipe', 'mcp'] });
    const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: target, encoding: 'utf8' }).trim();
    assert.equal(gitRoot, target);
    const manifest = JSON.parse(await readFile(resolve(target, 'package.json'), 'utf8'));
    assert.equal(manifest.private, true);
    assert.equal(manifest.workspaces, undefined);
    assert.equal(manifest.scripts['catalogue:apply'], './lifecycle catalogue apply');
    assert.equal(manifest.scripts['states:sheet'], 'node --experimental-strip-types browser/states-sheet.ts');
    assert.ok((await readFile(resolve(target, 'AGENTS.md'), 'utf8')).includes('owned/store.config.ts'));
    const ownership = JSON.parse(await readFile(resolve(root, 'ownership.json'), 'utf8'));
    assert.equal(ownership.schemaVersion, 1);
    assert.equal(new Set([...ownership.owned, ...ownership.managed]).size,
      ownership.owned.length + ownership.managed.length);
    const candidateFiles = [];
    for (const file of await readdir(target, { recursive: true })) {
      if (file === '.git' || file.startsWith('.git/')) continue;
      if ((await stat(resolve(target, file))).isFile()) candidateFiles.push(file);
    }
    assert.deepEqual(candidateFiles.sort(), [...ownership.owned, ...ownership.managed, '.starter-origin.json'].sort());
    const managedJson = ['ownership.json', 'starter-release.json',
      'templates/owned-client/manifest.json', 'templates/owned-client/unit/tsconfig.json', 'tsconfig.client-types.json', 'tsconfig.json'];
    assert.deepEqual(ownership.managed.filter((path: string) => path.endsWith('.json')).sort(), managedJson);
    const index = Buffer.from('\n## Managed JSON files\n\n' + managedJson.map(path => `- \`${path}\` — ${managedHint}\n`).join(''));
    // Strip only the expected annotations, then compare the source bytes and mode.
    for (const file of [...ownership.owned, ...ownership.managed]) {
      const source = resolve(root, ownership.sourceMappings?.[file] ?? file);
      const output = resolve(target, file);
      assert.equal((await stat(output)).mode, (await stat(source)).mode, file);
      let bytes = await readFile(output);
      if (file === 'docs/ownership.md') {
        assert.deepEqual(bytes.subarray(-index.length), index, 'managed ownership index');
        bytes = bytes.subarray(0, -index.length);
      }
      if (managedJson.includes(file)) JSON.parse(bytes.toString());
      if (ownership.managed.includes(file) && !managedJson.includes(file) && !file.startsWith('templates/owned-client/')) {
        const hint = ['host/editor-catalogue.ts', 'installation/install.ts'].includes(file) ? catalogueHint : managedHint;
        let line = `# ${hint}`;
        if (/\.(?:ts|mts|mjs)$/.test(file)) line = `// ${hint}`;
        if (file.endsWith('.md')) line = `<!-- ${hint} -->`;
        const fixture = managedHeaderFixtures.find(([path]) => path === file);
        const lines = bytes.toString().split('\n');
        assert.equal(lines.filter(line => line.includes('Managed by OpenLup.')).length, 1, file);
        const prefix = fixture?.[1] ?? (file === 'lifecycle' ? '#!/bin/sh\n' : '');
        const annotation = Buffer.from(prefix + (fixture?.[2] ?? line) + '\n');
        assert.deepEqual(bytes.subarray(0, annotation.length), annotation, file);
        bytes = Buffer.concat([Buffer.from(prefix), bytes.subarray(annotation.length)]);
      } else assert.ok(!bytes.includes('Managed by OpenLup.'), file);
      if (file === 'package.json') assert.equal(sha256(bytes), ordinaryPackageHash);
      else if (file === 'ownership.json') {
        const { providerQualification: _profile, ...projected } = ownership;
        assert.deepEqual(JSON.parse(bytes.toString()), projected);
      } else assert.deepEqual(bytes, await readFile(source), file);
    }
    for (const [name, specifier] of Object.entries(manifest.dependencies)) {
      if (name.startsWith('@openlup/')) assert.match(specifier as string, /^file:artifacts\/.+\.tgz$/);
    }
    for (const file of ownership.demoData) assert.ok(ownership.owned.includes(file), file);
    assert.ok(ownership.owned.includes('owned/quote-shipping.ts'));
    assert.ok(ownership.owned.includes('owned/renewal-policy.ts'));
    for (const file of ['host/quote-composition.ts', 'shared/config.ts', 'test/quote-shipping.test.ts', 'test/subscription-creation.test.ts']) {
      assert.ok(ownership.managed.includes(file), file);
      assert.ok(!ownership.owned.includes(file), file);
    }
    for (const file of ['host/renewal-job.ts', 'host/scheduled-renewal.ts', 'test/renewal-policy.test.ts']) {
      assert.ok(ownership.managed.includes(file), file);
      assert.ok(!ownership.owned.includes(file), file);
    }
    assert.ok(ownership.demoDataNote.includes('customer environment'));
    assert.ok(ownership.pageCopyRequiredFor.length > 0);
    assert.ok(ownership.pageCopyRule.includes('owned/client/'));
    for (const file of ownership.sourceOnly) await assert.rejects(access(resolve(target, file)));
    const provenance = JSON.parse(await readFile(resolve(root, 'starter-release.json'), 'utf8'));
    const candidateIdentity = { schemaVersion: 1, kind: provenance.kind,
      setVersion: provenance.setVersion, sourceRevision: provenance.sourceRevision };
    assert.deepEqual(JSON.parse(await readFile(resolve(target, '.starter-origin.json'), 'utf8')), candidateIdentity);
    assert.equal(await readFile(resolve(target, '.starter-origin.json'), 'utf8'), JSON.stringify(candidateIdentity, null, 2) + '\n');
    assert.throws(() => execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: target, stdio: 'pipe' }));
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: target, encoding: 'utf8' }).trim(), 'main');
    assert.equal(execFileSync('git', ['ls-files'], { cwd: target, encoding: 'utf8' }), '');
    assert.match(await readFile(resolve(target, '.gitignore'), 'utf8'), /^\/package-lock\.json$/m);
    assert.equal(execFileSync('git', ['check-ignore', 'package-lock.json'], { cwd: target, encoding: 'utf8' }), 'package-lock.json\n');
    await assert.rejects(access(resolve(target, 'package-lock.json')));
    // Runtime editor witnesses need selected package artifacts; the raw archive test phase remains dependency-free.
    assert.ok(ownership.sourceOnly.includes('test/editor-contracts.test.ts'));
    assert.ok(ownership.sourceOnly.includes('test/editor-mail.test.ts'));
    assert.ok((await readFile(resolve(target,'host/editor-mail.ts'),'utf8')).includes('export function composeSizedPaidEmailNote'));
    // The materialized application's default test discovery must not need archive tooling.
    const tests = await passExtractedSuite(target);
    assert.match(tests, /a supplied database is marked, installed and served .*The packed starter suite runs the PostgreSQL witness\./u);
    for (const [args, code] of [
      [['--unknown', 'value'], 'starter_argument_unknown'],
      [['--configuration'], 'starter_argument_value_required'],
      [['--port', 'bad'], 'starter_port_invalid'],
      [['--configuration', 'unknown-configuration'], 'starter_configuration_unknown'],
    ] as const) {
      assert.throws(() => execFileSync(process.execPath,
        ['--experimental-strip-types', 'host/server.ts', ...args], { cwd: target, stdio: 'pipe' }),
      error => String((error as { stderr?: Buffer }).stderr).includes(code));
    }
    for (const [args, code] of [
      [['--unknown', 'value'], 'starter_argument_unknown'],
      [['--configuration'], 'starter_argument_value_required'],
      [['--configuration', 'unknown-configuration'], 'starter_configuration_unknown'],
    ] as const) {
      assert.throws(() => execFileSync(process.execPath, ['lifecycle.mjs', 'up', ...args],
        { cwd: target, stdio: 'pipe' }),
      error => String((error as { stderr?: Buffer }).stderr).includes(code));
    }

    await assert.rejects(access(resolve(target, 'packages')));
    assert.ok((await stat(resolve(target, 'lifecycle'))).mode & 0o100);
    const displayed = execFileSync(process.execPath, ['lifecycle.mjs', 'ownership'], { cwd: target, encoding: 'utf8' });
    const { providerQualification: _profile, ...installed } = ownership;
    assert.deepEqual(JSON.parse(displayed), installed);
    await writeFile(resolve(target, 'owner.txt'), 'keep me');
    assert.throws(() => execFileSync(process.execPath, ['extract.mjs', target], { cwd: root, stdio: 'pipe' }));
    assert.equal(await readFile(resolve(target, 'owner.txt'), 'utf8'), 'keep me');
    await mkdir(resolve(target, 'bin')); await mkdir(resolve(target, 'package'));
    await writeFile(resolve(target, 'bin/npm'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    for (const version of ['0.43.0', '0.43.0-rc.1', '1.0.0', '1.2.3', '1.0.0-rc.1', '1.0', '01.0.0']) {
      const archives: string[] = [];
      for (const name of ['core', 'outbox', 'platform']) {
        await writeFile(resolve(target, 'package/package.json'), JSON.stringify({ name: `@openlup/${name}`, version }));
        const archive = resolve(target, `${name}.tgz`); archives.push(archive);
        execFileSync('tar', ['-czf', archive, 'package/package.json'], { cwd: target });
      }
      const run = () => execFileSync(process.execPath, ['lifecycle.mjs', 'candidate', ...archives],
        { cwd: target, env: { PATH: `${target}/bin:/usr/bin:/bin` }, stdio: 'pipe' });
      if (['1.0', '01.0.0'].includes(version)) assert.throws(run, error => String((error as { stderr?: Buffer }).stderr).includes('starter_candidate_identity_mismatch'));
      else { run(); assert.ok(JSON.parse(await readFile(resolve(target, 'artifacts/identity.json'), 'utf8')).artifacts.every((item: { version: string }) => item.version === version)); }
    }
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

async function withExtractedMarket<Children>(locale: 'pl' | 'en', check: (target: string, children: Children) => void | Promise<void>, children?: Children) {
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  try {
    await copyBaselineExtracted(target);
    await writeFile(resolve(target, 'owned/market.config.ts'),
      `export const market = { locales: ['${locale}'], defaultLocale: '${locale}' } as const;\n`);
    await check(target, children as Children);
  } finally { await rm(target, { recursive: true, force: true }); }
}

describe('concurrent extracted market typecheck proofs', { concurrency: 2 }, () => {
test('a Polish-only owned market typechecks the extracted starter', () => withExtractedMarket('pl', async target => {
  const client = resolve(target, 'owned/client/src');
  await mkdir(client, { recursive: true });
  await writeFile(resolve(client, 'main.tsx'), 'export const page = <main />;');
  // Reuse the source checkout's dependencies; extraction needs no new installation.
  await execFileAsync('npm', ['run', 'typecheck'], { cwd: target, encoding: 'utf8' });
}));

test('scaffolded client source typechecks cleanly against generated client types', () => withExtractedMarket('pl', checkScaffoldedClient));

test('an English-only market typechecks the managed and scaffolded checkout with only English copy required', () => withExtractedMarket('en', async target => {
  await writeFile(resolve(target, 'owned/checkout-copy.ts'), `import type { Locale, Localized } from '../shared/locales.ts';
const heading: Localized = { en: 'Checkout' };
export function checkoutLabel(locale: Locale): ['en', string] {
  return [locale, heading.en];
}
`);
  await execFileAsync('npm', ['run', 'typecheck'], { cwd: target, encoding: 'utf8' });
  await checkScaffoldedClient(target);
}));
});

async function withScaffold(check: (target: string, run: (...args: string[]) => SpawnSyncReturns<string>) => Promise<void>) {
  const target = await realpath(await mkdtemp(resolve(tmpdir(), 'scaffold-')));
  try {
    await copyBaselineExtracted(target);
    const run = (...args: string[]) => spawnSync('./lifecycle', ['scaffold', 'client', ...args], { cwd: target, encoding: 'utf8' });
    await check(target, run);
  } finally { await rm(target, { recursive: true, force: true }); }
}

test('scaffold declares a split client, lists blocks and refuses to replace owned files', () => withScaffold(async (target, run) => {
  const proofFile = resolve(target, 'owned/storefront-proof.json');
  const bytes = await readFile(proofFile);
  const list = run('--list', '--json');
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).map((block: { id: string }) => block.id), ['cart', 'configurator', 'checkout', 'payment-status', 'recovery', 'account']);
  const all = run('--all');
  assert.equal(all.status, 2, all.stderr);
  assert.match(all.stderr, /starter_client_scaffold_all_unavailable/u);
  await assert.rejects(access(resolve(target, 'owned/client')));
  assert.deepEqual(await readFile(proofFile), bytes);
  const original = JSON.parse(bytes.toString('utf8'));
  const scaffold = run();
  assert.equal(scaffold.status, 0, scaffold.stderr);
  const { host, ...proof } = JSON.parse(await readFile(proofFile, 'utf8'));
  assert.deepEqual(proof, original);
  assert.equal(host.client.dependencyMode, 'application');
  assert.equal(host.client.buildCommand, 'vite build');
  assert.equal(host.client.development.command, 'vite');
  assert.deepEqual(host.client.paths, ['/', '/pl', '/products', '/produkty', '/cart', '/koszyk', '/build-your-box', '/skomponuj-pakiet', '/checkout', '/zamowienie', '/account/complete-payment', '/konto/dokoncz-platnosc', '/account', '/konto', '/auth/sign-in', '/pl/auth/sign-in', '/auth/callback', '/pl/auth/callback', '/account/payment/recover', '/konto/platnosc/napraw', '/returns', '/zwroty', '/terms', '/regulamin']);
  assert.deepEqual(host.surfaceClients, { product: 'owned', cart: 'owned', checkout: 'owned', account: 'owned' });
  assert.equal(proof.routes.surfaces.cart, '/cart');
  assert.equal(proof.routes.surfaces.product, '/products');
  assert.equal(proof.adapterModule, undefined);
  const files = (await readdir(resolve(target, 'owned/client'), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile()).map(entry => relative(resolve(target, 'owned/client'), resolve(entry.parentPath, entry.name))).sort();
  for (const block of JSON.parse(list.stdout)) assert.deepEqual(block.files, files);
  for (const file of files) assert.deepEqual(await readFile(resolve(target, 'owned/client', file)),
    await readFile(resolve(target, 'templates/owned-client/unit', file)), file);
  assert(!files.some(file => /(?:^|\/)package(?:-lock)?\.json$/u.test(file)));
  assert(!(await readdir(resolve(target, 'owned'))).some(file => file.startsWith('.scaffold-')));
  assert(files.includes('src/style.css'), 'scaffold should copy default stylesheet');
  const file = resolve(target, 'owned/client/src/checkout.tsx');
  const edit = Buffer.concat([await readFile(file), Buffer.from('\n// Store edit\n')]);
  await writeFile(file, edit);
  const second = run();
  assert.equal(second.status, 2, second.stderr);
  assert.match(second.stderr, /starter_client_scaffold_exists\nPath: owned\/client\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+/u);
  assert.deepEqual(await readFile(file), edit);
}));

test('scaffold prints the declaration for an edited proof file and preserves its bytes', () => withScaffold(async (target, run) => {
  const path = resolve(target, 'owned/storefront-proof.json');
  const proof = (await readFile(path, 'utf8')).replace('1280', '1200');
  await writeFile(path, proof);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Merge these entries into owned\/storefront-proof\.json/u);
  assert.equal(JSON.parse(result.stdout.slice(result.stdout.indexOf('\n') + 1)).host.client.directory, 'owned/client');
  assert.equal(await readFile(path, 'utf8'), proof);
}));

async function checkScaffoldedClient(target: string) {
  const cases = resolve(target, 'owned/commerce-expectations.json');
  const spec = resolve(target, 'browser/commerce-expectations.spec.ts');
  const managed = await readFile(spec);
  assert.ok(managed.toString().endsWith(await readFile(resolve(root, 'browser/commerce-expectations.spec.ts'), 'utf8')));
  const local = JSON.parse(await readFile(cases, 'utf8'));
  local.profiles[Object.keys(local.profiles)[0]].cases[0].id = 'merchant-owned';
  await writeFile(cases, JSON.stringify(local));
  await execFileAsync('./lifecycle', ['scaffold', 'client'], { cwd: target, encoding: 'utf8' });
  const tsc = resolve(dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))), 'bin/tsc');
  await execFileAsync(process.execPath, [tsc, '-p', 'tsconfig.client-types.json'], { cwd: target, encoding: 'utf8' });
  assert.deepEqual(await readFile(spec), managed);
  assert.equal(await readFile(cases, 'utf8'), JSON.stringify(local));
  const typecheck = async () => {
    try {
      const { stdout, stderr } = await execFileAsync(process.execPath, [tsc, '--noEmit', '-p', 'owned/client/tsconfig.json'], { cwd: target, encoding: 'utf8' });
      return { status: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number | string; status?: number; stdout?: string; stderr?: string };
      return { status: typeof failed.code === 'number' ? failed.code : (failed.status ?? 1), stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  // Simulate a copied client that still narrows a saved selection to the legacy cart.
  const path = resolve(target, 'owned/client/src/cart.tsx');
  const current = await readFile(path, 'utf8');
  await writeFile(path, current.replace('type CheckoutSelection,', 'type Cart, type CheckoutSelection,')
    .replace('cart: CheckoutSelection;', 'cart: Cart;'));
  const stale = await typecheck();
  assert.equal(stale.status, 2, stale.stderr + stale.stdout);
  assert.match(stale.stdout, /cart\.tsx.*TS2322:.*CheckoutSelection.*Cart/u);
  await writeFile(path, current);
  const check = await typecheck();
  assert.equal(check.status, 0, check.stderr + check.stdout);
}

test('scaffold creates a complete declaration when the proof file is absent', () => withScaffold(async (target, run) => {
  const path = resolve(target, 'owned/storefront-proof.json');
  const defaults = JSON.parse(await readFile(path, 'utf8'));
  await rm(path);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const { host, ...proof } = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(proof, defaults);
  assert.equal(host.client.directory, 'owned/client');
}));

for (const [stream, command] of [
  ['stdout', './lifecycle scaffold client | true'],
  ['stderr', 'exec 3>&1; ./lifecycle scaffold client 2>&1 >&3 | true'],
] as const) {
  for (const proofState of ['absent', 'pristine'] as const) {
    test(`scaffold publishes with closed ${stream} and a proof that starts ${proofState}`, () => withScaffold(async target => {
      const proof = resolve(target, 'owned/storefront-proof.json');
      if (proofState === 'absent') await unlink(proof);
      const result = spawnSync('bash', ['-o', 'pipefail', '-c', command], { cwd: target, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stdout, /linkSync/u);
      if (stream === 'stdout') assert.match(result.stderr, /linkSync/u);
      const { readStorefrontProof } = await import('../browser/storefront-proof-kit.ts');
      const preview = await readStorefrontProof(target, 'fixture_preview');
      assert.equal(preview.source, 'file');
      assert.equal(preview.client?.dependencyMode, 'application');
      assert.equal(preview.proofFile.host?.surfaceClients?.checkout, 'owned');
      assert(!(await readdir(resolve(target, 'owned'))).some(file => file.startsWith('.scaffold-')));
    }));
  }
}

test('scaffold preserves its refusal status with a closed stderr pipe', () => withScaffold(async target => {
  const result = spawnSync('bash', ['-o', 'pipefail', '-c', './lifecycle scaffold client --all 2>&1 | true'],
    { cwd: target, encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
}));

for (const kind of ['symlink', 'directory'] as const) {
  test(`scaffold refuses a proof ${kind} and leaves its entry intact`, () => withScaffold(async (target, run) => {
    const path = resolve(target, 'owned/storefront-proof.json');
    await rm(path);
    if (kind === 'symlink') await symlink('missing-proof.json', path);
    else await mkdir(path);
    const result = run();
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /starter_client_scaffold_declaration_failed/u);
    assert.match(result.stderr, /Inspect any nonregular entry without following it/u);
    if (kind === 'symlink') assert.equal(await readlink(path), 'missing-proof.json');
    else assert((await lstat(path)).isDirectory());
    await access(resolve(target, 'owned/client/src/checkout.tsx'));
  }));
}

test('competing scaffolds publish one complete client and declaration', () => withScaffold(async target => {
  const run = () => new Promise<number | null>((done, reject) => {
    const child = spawn('./lifecycle', ['scaffold', 'client'], { cwd: target, stdio: 'ignore' });
    child.on('error', reject).on('exit', done);
  });
  assert.deepEqual((await Promise.all([run(), run()])).sort(), [0, 2]);
  assert.equal(JSON.parse(await readFile(resolve(target, 'owned/storefront-proof.json'), 'utf8')).host.client.dependencyMode, 'application');
  assert(!(await readdir(resolve(target, 'owned'))).some(file => file.startsWith('.scaffold-')));
}));

function scaffoldSaveHook(path: string, beforeMove: string | undefined, beforeLink: string | undefined) {
  return `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    const link = fs.link;
    const proof = ${JSON.stringify(path)};
    async function save(text) {
      await fs.writeFile(proof + '.save', text, { flag: 'wx' });
      await rename(proof + '.save', proof);
    }
    async function beforePublish(to) {
      if (to === proof && ${JSON.stringify(beforeLink !== undefined)} && !await fs.lstat(to).catch(() => undefined))
        await save(${JSON.stringify(beforeLink)});
    }
    fs.rename = async (from, to) => {
      if (from === proof && ${JSON.stringify(beforeMove !== undefined)}) await save(${JSON.stringify(beforeMove)});
      await beforePublish(to);
      return rename(from, to);
    };
    fs.link = async (from, to) => {
      await beforePublish(to);
      return link(from, to);
    };
    syncBuiltinESMExports();
  `;
}

for (const [beforeMove, beforeLink] of [[true, false], [false, true], [true, true]] as const) {
  test(`scaffold preserves atomic saves at displacement=${beforeMove} publication=${beforeLink}`, () => withScaffold(async target => {
    const path = resolve(target, 'owned/storefront-proof.json');
    const pristine = await readFile(path, 'utf8');
    // Formatting-only edits still belong to the adopter.
    const first = pristine + '\n', second = pristine + ' \n';
    const result = runWithScaffoldFault(target, scaffoldSaveHook(path, beforeMove ? first : undefined, beforeLink ? second : undefined));
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /starter_client_scaffold_declaration_failed/u);
    assert.match(result.stderr, /The client was copied into owned\/client/u);
    assert.equal(await readFile(path, 'utf8'), beforeLink ? second : first);
    const stage = await retainedScaffold(target);
    const original = resolve(target, stage, 'original-proof');
    if (beforeLink) {
      assert(result.stderr.includes(stage + '/original-proof'));
      assert.equal(await readFile(original, 'utf8'), beforeMove ? first : pristine);
    } else await assert.rejects(access(original), { code: 'ENOENT' });
    assert(result.stderr.includes(stage + '/proof.json'));
    assert.equal(JSON.parse(await readFile(resolve(target, stage, 'proof.json'), 'utf8')).host.client.dependencyMode, 'application');
  }));
}

test('scaffold retains a symlink saved at displacement without following it', () => withScaffold(async target => {
  const path = resolve(target, 'owned/storefront-proof.json');
  const unrelated = resolve(target, 'unrelated-proof.json');
  const bytes = await readFile(path);
  await writeFile(unrelated, bytes);
  const result = runWithScaffoldFault(target, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    const proof = ${JSON.stringify(path)};
    fs.rename = async (from, to) => {
      if (from === proof) {
        await fs.symlink('../unrelated-proof.json', proof + '.save');
        await rename(proof + '.save', proof);
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(result.status, 2, result.stderr);
  await assert.rejects(access(path), { code: 'ENOENT' });
  const stage = await retainedScaffold(target);
  assert.equal(await readlink(resolve(target, stage, 'original-proof')), '../unrelated-proof.json');
  assert.deepEqual(await readFile(unrelated), bytes);
  const refusal = result.stderr.slice(result.stderr.indexOf('starter_client_scaffold_declaration_failed'));
  assert(refusal.includes(stage + '/original-proof'));
  assert.doesNotMatch(refusal, /linkSync/u);
}));

async function retainedScaffold(target: string) {
  const stages = (await readdir(resolve(target, 'owned'))).filter(name => name.startsWith('.scaffold-'));
  assert.equal(stages.length, 1);
  const stage = 'owned/' + stages[0];
  assert.equal((await stat(resolve(target, stage))).mode & 0o777, 0o700);
  return stage;
}

test('scaffold keeps its recovery command and files after interruption following displacement', () => withScaffold(async (target, run) => {
  const path = resolve(target, 'owned/storefront-proof.json');
  const bytes = await readFile(path);
  const result = runWithScaffoldFault(target, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      await rename(from, to);
      if (from === ${JSON.stringify(path)}) process.kill(process.pid, 'SIGKILL');
    };
    syncBuiltinESMExports();
  `);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  await assert.rejects(access(path), { code: 'ENOENT' });
  const stage = await retainedScaffold(target);
  assert.deepEqual(await readFile(resolve(target, stage, 'original-proof')), bytes);
  const command = result.stderr.split('\n').find(line => line.startsWith('node -e '));
  assert(command?.endsWith(`'${stage}/original-proof'`), result.stderr);
  const restore = spawnSync('/bin/sh', ['-c', command], { cwd: target, encoding: 'utf8' });
  assert.equal(restore.status, 0, restore.stderr);
  assert.deepEqual(await readFile(path), bytes);
  const repeat = spawnSync('/bin/sh', ['-c', command], { cwd: target, encoding: 'utf8' });
  assert.notEqual(repeat.status, 0);
  assert.match(repeat.stderr, /EEXIST/u);
  const { host, ...defaults } = JSON.parse(await readFile(resolve(target, stage, 'proof.json'), 'utf8'));
  assert.deepEqual(defaults, JSON.parse(bytes.toString('utf8')));
  await writeFile(path, JSON.stringify({ ...defaults, host }) + '\n');
  const client = await import('../client-unit.mjs');
  assert.equal(client.readClientUnit(target)?.dependencyMode, 'application');
  await access(resolve(target, 'owned/client/src/checkout.tsx'));
  assert.match(run().stderr, /starter_client_scaffold_exists/u);
}));

test('scaffold restores an absent declaration after ENOSPC at publication', () => withScaffold(async (target, run) => {
  const path = resolve(target, 'owned/storefront-proof.json');
  await unlink(path);
  const result = runWithScaffoldFault(target, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const link = fs.link;
    fs.link = async (from, to) => {
      if (to === ${JSON.stringify(path)}) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      return link(from, to);
    };
    syncBuiltinESMExports();
  `);
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /starter_client_scaffold_declaration_failed[\s\S]*ENOSPC/u);
  await assert.rejects(access(path), { code: 'ENOENT' });
  await access(resolve(target, 'owned/client/src/checkout.tsx'));
  assert.match(run().stderr, /starter_client_scaffold_exists/u);
  const stage = await retainedScaffold(target);
  const proposal = await readFile(resolve(target, stage, 'proof.json'));
  const output = result.stderr.slice(result.stderr.indexOf('starter_client_scaffold_declaration_failed'));
  const command = output.match(/(?:^|restore with: )(node -e [^\n]+)$/mu)?.[1];
  assert(command, output);
  const restore = spawnSync('/bin/sh', ['-c', command], { cwd: target, encoding: 'utf8' });
  assert.equal(restore.status, 0, restore.stderr);
  assert(output.split('\n').includes(command), 'restore command must occupy its own line');
  assert.deepEqual(await readFile(path), proposal);
}));

test('scaffold recovery follows absent-declaration publication order', async t => {
  const cases = [
    { name: 'before client mkdir', operation: 'mkdir', timing: 'before', recovery: 'retry' },
    { name: 'before client rename', operation: 'rename', timing: 'before', recovery: 'remove reservation' },
    { name: 'after client rename, before declaration link', operation: 'link', timing: 'before', recovery: 'restore proposal' },
    { name: 'after declaration link', operation: 'link', timing: 'after', recovery: 'none' },
  ] as const;
  for (const { name, operation, timing, recovery } of cases) {
    await t.test(name, () => withScaffold(async (target, run) => {
      const proof = resolve(target, 'owned/storefront-proof.json');
      const destination = resolve(target, 'owned/client');
      await unlink(proof);
      const result = runWithScaffoldFault(target, `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const operation = ${JSON.stringify(operation)};
        const publish = fs[operation];
        fs[operation] = async (...args) => {
          const path = operation === 'mkdir' ? args[0] : args[1];
          if (path !== ${JSON.stringify(operation === 'link' ? proof : destination)}) return publish(...args);
          if (${JSON.stringify(timing)} === 'after') await publish(...args);
          process.kill(process.pid, 'SIGKILL');
        };
        syncBuiltinESMExports();
      `);
      assert.equal(result.signal, 'SIGKILL', result.stderr);
      const stage = await retainedScaffold(target);
      const proposal = await readFile(resolve(target, stage, 'proof.json'));
      const output = result.stdout + result.stderr;
      const commands = output.split('\n').filter(line => line.startsWith('node -e '));
      if (recovery !== 'none') await assert.rejects(access(proof), { code: 'ENOENT' });

      if (recovery === 'retry' || recovery === 'remove reservation') {
        assert.doesNotMatch(output, /linkSync|Scaffold recovery proposal/u);
        if (recovery === 'retry') await assert.rejects(access(destination), { code: 'ENOENT' });
        else {
          assert.deepEqual(await readdir(destination), []);
          const blocked = run();
          assert.equal(blocked.status, 2, blocked.stderr);
          assert.match(blocked.stderr, /starter_client_scaffold_exists/u);
          assert.match(blocked.stderr, /`rmdir owned\/client`/u);
          execFileSync('rmdir', ['owned/client'], { cwd: target });
        }
        const retry = run();
        assert.equal(retry.status, 0, retry.stderr);
      } else {
        const { files } = JSON.parse(await readFile(resolve(target, 'templates/owned-client/manifest.json'), 'utf8'));
        for (const file of files) assert.deepEqual(await readFile(resolve(destination, file)),
          await readFile(resolve(target, 'templates/owned-client/unit', file)), file);
        if (recovery === 'restore proposal') {
          const blocked = run();
          assert.equal(blocked.status, 2, blocked.stderr);
          assert.match(blocked.stderr, /starter_client_scaffold_exists/u);
          assert.equal(commands.length, 1, `expected one restore command for ${stage}\n${output}`);
        } else assert.deepEqual(await readFile(proof), proposal);
        for (const command of commands) {
          assert(command.endsWith(`'${stage}/proof.json'`), output);
          const restored = spawnSync('/bin/sh', ['-c', command], { cwd: target, encoding: 'utf8' });
          if (recovery === 'restore proposal') assert.equal(restored.status, 0, restored.stderr);
          else {
            assert.notEqual(restored.status, 0);
            assert.match(restored.stderr, /EEXIST/u);
          }
        }
      }
      assert.deepEqual(await readFile(proof), proposal);
      const { readStorefrontProof } = await import('../browser/storefront-proof-kit.ts');
      const preview = await readStorefrontProof(target, 'fixture_preview');
      assert.equal(preview.source, 'file');
      assert.equal(preview.client?.dependencyMode, 'application');
      assert.equal(preview.proofFile.host?.surfaceClients?.checkout, 'owned');
    }));
  }
});

test('scaffold reports an interrupted copy and leaves the destination available for retry', () => withScaffold(async (target, run) => {
  const hook = `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFile;
    fs.writeFile = async (path, ...args) => {
      if (String(path).endsWith('/src/checkout.tsx')) throw Object.assign(new Error('Disk full'), { code: 'ENOSPC' });
      return write(path, ...args);
    };
    syncBuiltinESMExports();
  `;
  const result = runWithScaffoldFault(target, hook);
  assert.equal(result.status, 2, result.stderr);
  await assert.rejects(access(resolve(target, 'owned/client')));
  assert.match(result.stderr, /starter_client_scaffold_publish_failed/u);
  const retry = run();
  assert.equal(retry.status, 0, retry.stderr);
}));

function runWithScaffoldFault(target: string, hook: string) {
  return spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(hook),
    'lifecycle.mjs', 'scaffold', 'client'], { cwd: target, encoding: 'utf8' });
}

describe('concurrent extracted typecheck and runtime proofs', { concurrency: 2 }, () => {
test('typechecks the extracted starter with an owned market and operation and starts after upgrade', { timeout: extractedTestTimeoutMs }, t => withExtractedMarket('pl', async (target, children: ChildScope) => {
  const owned = {
    'owned/operation-types.ts': `export type { StoreOperation } from '../host/store-operations.ts';
declare module '../shared/operation-types.ts' {
  interface StoreOperationTypes {
    'store.proposal': { input: { answer: string }; result: { proposal: string } };
  }
}
`,
    'owned/host-mount.ts': `import type { StoreOperation } from './operation-types.ts';
export const storeOperations = [{
  name: 'store.proposal',
  admission: 'public',
  parseInput: input => typeof input.answer === 'string' ? { answer: input.answer } : undefined,
  handler: ({ answer }, _actor, context) => {
    // @ts-expect-error The operation has no access to the connection pool.
    void context.pool;
    // @ts-expect-error The operation has no access to the session store.
    void context.sessions;
    // @ts-expect-error The operation has no access to the managed bindings.
    void context.bindings;
    return { ok: true, value: { proposal: answer } };
  },
}] satisfies StoreOperation<{ answer: string }, { proposal: string }>[];
`,
  };
  for (const [path, bytes] of Object.entries(owned)) await writeFile(resolve(target, path), bytes);
  await writeFile(resolve(target, 'owned/act-types.ts'), `import { act } from '../shared/transport.ts';
export async function witness() {
  const result = await act('store.proposal', { answer: 'yes' }, 'example-command-key');
  if (result.ok) result.value.proposal.toUpperCase();
  const continuation = await act('checkout.continuation', { action: 'abandon', locale: 'pl' }, 'example-command-key');
  if (continuation.ok && 'abandoned' in continuation.value) {
    const abandoned: boolean = continuation.value.abandoned;
    void abandoned;
  }
  // @ts-expect-error The registered input must not fall through to the untyped overload.
  await act('store.proposal', { answer: 42 }, 'example-command-key');
}
`);

  const to = starterUpgradeSnapshot(target, '1.0.1');
  const managed = 'shared/api.ts';
  const schemas = ['shared/intake-operation-schemas.ts', 'shared/operator-catalogue-operation-schemas.ts',
    'shared/operator-operation-schemas.ts'];
  const previous = to.files[managed] + '\n// Previous managed file.\n';
  const from = { ...to, version: '1.0.0', files: { ...to.files, [managed]: previous } };
  for (const path of schemas) {
    assert.ok(to.files[path], path);
    delete from.files[path];
    await unlink(resolve(target, path));
  }
  const upgrade = { root: await realpath(target), from, to, schemaVersion: 0 };
  for (const path of Object.keys(owned)) assert.equal(Object.hasOwn(to.files, path), false);
  await writeFile(resolve(target, managed), previous + '// Local edit.\n');
  assert.deepEqual((await planAppUpgrade(upgrade)).conflicts.map(conflict => conflict.path), [managed]);
  await writeFile(resolve(target, managed), previous);
  assert.deepEqual((await planAppUpgrade(upgrade)).conflicts, []);
  assert.deepEqual((await applyAppUpgrade(upgrade)).applied.sort(), [managed, ...schemas].sort());
  for (const [path, bytes] of Object.entries(owned)) assert.deepEqual(await readFile(resolve(target, path)), Buffer.from(bytes));

  await execFileAsync('npm', ['run', 'typecheck'], { cwd: target, encoding: 'utf8' });
  const child = children.watch(process.execPath, ['host/server.ts', '--port', '0', '--listen', '127.0.0.1'], { cwd: target });
  try {
    const origin = hostBanner.exec(await child.line(hostBanner))?.[1];
    assert.ok(origin);
    const response = await fetch(origin + '/api/actions/store.proposal', { method: 'POST',
      headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', 'idempotency-key': 'store-upgrade-witness' },
      body: JSON.stringify({ answer: 'yes' }) });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, value: { proposal: 'yes' } });
  } finally { await child.stop(); }
}, childScope(t, extractedTestTimeoutMs)));

test('npm start reports mount repair guidance before opening a listener', { timeout: extractedTestTimeoutMs }, t => withExtractedMarket('pl', async (target, children: ChildScope) => {
  const mountPath = resolve(target, 'owned/host-mount.ts');
  const definition = "{ name: 'store.example', admission: 'public', parseInput() {}, handler() {} }";
  const testEnv = { ...env };
  const start = [resolveNpmCli(), 'start', '--', '--port', '0'];
  delete testEnv.NODE_TEST_CONTEXT;
  for (const [source, code, subject, fix] of [
    [`[${definition}, ${definition}]`, 'starter_store_operation_collision', 'store.example', /unique store\.\* name/u],
    [`[${definition.replace('store.example', 'example')}]`, 'starter_store_operation_namespace', 'example', /store\.\*/u],
    ['null', 'starter_store_mount_invalid', undefined, /storeOperations/u],
    [`[${definition.replace("'public'", "'member'")}]`, 'starter_store_mount_invalid', 'store.example',
      /Cause: .*admission.*\nFix: .*admission.*public.*customer.*operator/u],
  ] as const) {
    await writeFile(mountPath, `export const storeOperations = ${source};`);
    const run = await children.run(process.execPath, start, { cwd: target, env: testEnv });
    assert.equal(run.status, 1, run.stderr + run.stdout);
    assert.doesNotMatch(run.stdout, /http:\/\/127\.0\.0\.1:/u);
    assert.ok(run.stderr.includes(code), run.stderr);
    assert.match(run.stderr, /Observed: .*owned\/host-mount\.ts.*\nCause: .+\nFix: .+\nRecheck: Run `npm start`/u);
    assert.match(run.stderr, fix);
    if (subject) assert.ok(run.stderr.includes(JSON.stringify(subject)), run.stderr);
  }
  await writeFile(mountPath, `export const storeOperations = [${definition}];`);
  const host = children.watch(process.execPath, start, { cwd: target, env: testEnv });
  try {
    assert.match(await host.line(hostBanner), hostBanner);
  } finally { await host.stop(); }
}, childScope(t, extractedTestTimeoutMs)));

test('the extracted client typecheck links the current optional operation registration', { timeout: extractedTestTimeoutMs }, () => withExtractedMarket('pl', async target => {
  const unit = resolve(target, 'owned/client');
  await mkdir(unit, { recursive: true });
  await writeFile(resolve(unit, 'package.json'), '{"type":"module","scripts":{"typecheck":"tsc --noEmit"}}');
  await writeFile(resolve(unit, 'package-lock.json'), '{"packages":{}}');
  await writeFile(resolve(unit, 'tsconfig.json'), await readFile(resolve(root, 'test/fixtures/client-unit/tsconfig.json'), 'utf8')
    .then(config => config.replace('"types": ["vite/client"]', '"types": []')));
  const proofFile = resolve(target, 'owned/storefront-proof.json');
  const proof = JSON.parse(await readFile(proofFile, 'utf8'));
  await writeFile(proofFile, JSON.stringify({ ...proof, host: { client: {
    directory: 'owned/client', buildCommand: 'node --version', outputDirectory: 'dist', paths: ['/configure'],
  } } }));
  const registration = resolve(target, 'owned/operation-types.ts');
  const source = resolve(unit, 'src/action.ts');
  await mkdir(dirname(source));
  const check = async () => {
    try {
      await execFileAsync('npm', ['run', 'typecheck'], { cwd: target, encoding: 'utf8' });
    } catch (error) {
      const failed = error as { code?: number | string; status?: number; stdout?: string; stderr?: string };
      assert.fail(`npm run typecheck exited ${failed.code ?? failed.status}: ${failed.stderr ?? ''}${failed.stdout ?? ''}`);
    }
  };
  await writeFile(registration, `export type { StoreOperation } from '../host/store-operations.ts';
declare module '../shared/operation-types.ts' {
  interface StoreOperationTypes {
    'store.proposal': { input: { answer: string }; result: { proposal: string } };
  }
}
`);
  await writeFile(source, `import { act } from '@starter/shared/transport';
import type { OperationInput } from '@starter/shared/operation-types';
const answer = await act('store.proposal', { answer: 'yes' }, 'example-command-key');
if (answer.ok) answer.value.proposal.toUpperCase();
// @ts-expect-error The registered input must not fall through to the generic overload.
await act('store.proposal', { answer: 42 }, 'example-command-key');
await act('store.unregistered', { answer: 42 }, 'example-command-key');
export async function checkout(input: OperationInput<'checkout.create'>) {
  const result = await act('checkout.create', input, 'example-command-key');
  if (result.ok) return result.value.orderRef.toUpperCase();
}
`);
  await check();
  const compiler = resolve(dirname(fileURLToPath(import.meta.resolve('typescript/package.json'))), 'bin/tsc');
  const shim = resolve(unit, 'overlap-bin');
  await mkdir(shim);
  // Run the pending client compiler while the overlapping build's declaration compiler is paused.
  await writeFile(resolve(shim, 'tsc'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { argv, cwd, execPath } from 'node:process';
const compile = (args, directory) => spawnSync(execPath, [${JSON.stringify(compiler)}, ...args], { cwd: directory, stdio: 'inherit' }).status ?? 1;
const client = compile(['--noEmit'], ${JSON.stringify(unit)});
const build = compile(argv.slice(2), cwd());
process.exitCode = client || build;
`, { mode: 0o755 });
  await writeFile(resolve(unit, 'overlap.mjs'), `import { fileURLToPath } from 'node:url';
import { env } from 'node:process';
import { runClientTask } from '../../client-unit.mjs';
env.PATH = ${JSON.stringify(shim + delimiter)} + env.PATH;
process.exitCode = runClientTask(fileURLToPath(new URL('../..', import.meta.url)), 'build');
`);
  const manifest = resolve(unit, 'package.json');
  await writeFile(manifest, '{"type":"module","scripts":{"typecheck":"node overlap.mjs"}}');
  await check();
  await writeFile(manifest, '{"type":"module","scripts":{"typecheck":"tsc --noEmit"}}');
  await rm(registration);
  await writeFile(source, `import { act } from '@starter/shared/transport';
const answer = await act('store.proposal', { answer: 42 }, 'example-command-key');
if (answer.ok) {
  // @ts-expect-error With the registration gone, the fallback returns unknown.
  answer.value.proposal.toUpperCase();
}
`);
  await check();
}));

const clientUnitTimeoutMs = 120_000;
test('an extracted client unit owns its dependencies, build and served paths', { timeout: clientUnitTimeoutMs }, async t => {
  const children = childScope(t, clientUnitTimeoutMs);
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  const testEnvironment = { ...env };
  delete testEnvironment.NODE_TEST_CONTEXT;
  const npm = async (...args: string[]) => {
    try {
      const { stdout, stderr } = await execFileAsync('npm', args, { cwd: target, encoding: 'utf8', env: testEnvironment });
      return { status: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code?: number | null; status?: number | null; stdout?: string; stderr?: string };
      return { status: typeof failed.code === 'number' ? failed.code : (failed.status ?? 1), stdout: failed.stdout ?? '', stderr: failed.stderr ?? '' };
    }
  };
  const start = (...args: string[]) => children.run(process.execPath, ['host/server.ts', ...args], { cwd: target });
  const diagnostic = (code: string) => new RegExp(`${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+`, 'u');
  const success = (result: Awaited<ReturnType<typeof npm>>) => assert.equal(result.status, 0, result.stderr + result.stdout);
  const unit = resolve(target, 'owned/client');
  let host: WatchedChild | undefined;
  try {
    await copyBaselineExtracted(target);
    assert.equal(sha256(await readFile(resolve(target, 'package.json'))), ordinaryPackageHash);
    const from = starterUpgradeSnapshot(target, '1.0.0');
    await cp(resolve(root, 'test/fixtures/client-unit'), unit, { recursive: true });
    const sources = (await readdir(resolve(unit, 'src'))).filter(name => name.endsWith('.txt')).map(name => `src/${name.slice(0, -4)}`);
    for (const path of [...sources, 'vite.config.mjs']) {
      const fixture = resolve(unit, path + '.txt');
      await writeFile(resolve(unit, path), await readFile(fixture));
      await rm(fixture);
    }
    await mkdir(resolve(target, 'owned/browser'));
    await writeFile(resolve(target, 'owned/browser/configurator.spec.ts'), await readFile(resolve(unit, 'configurator.spec.ts.txt')));
    await rm(resolve(unit, 'configurator.spec.ts.txt'));
    const proofPath = resolve(target, 'owned/storefront-proof.json');
    const proof = JSON.parse(await readFile(proofPath, 'utf8'));
    const client = { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] };
    const declare = () => writeFile(proofPath, JSON.stringify({ ...proof, host: { client } }));
    await declare();
    const missing = await npm('run', 'typecheck');
    assert.equal(missing.status, 1, missing.stderr + missing.stdout);
    assert.match(missing.stderr, diagnostic('starter_client_dependencies_missing'));
    // The fixture uses dependencies cached by the checkout's locked install.
    success(await npm('--prefix', 'owned/client', 'ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'));
    success(await npm('run', 'typecheck'));
    success(await npm('run', 'build'));
    success(await npm('test', 'test/import-boundary.test.ts'));
    const manifestPath = resolve(unit, 'package.json');
    const manifest = await readFile(manifestPath, 'utf8');
    const altered = JSON.parse(manifest);
    altered.dependencies.coreAlias = 'npm:@openlup/core@1.0.0';
    await writeFile(manifestPath, JSON.stringify(altered));
    const duplicated = await npm('run', 'build');
    assert.equal(duplicated.status, 1, duplicated.stdout);
    assert.match(duplicated.stderr, diagnostic('starter_client_platform_dependency'));
    await writeFile(manifestPath, manifest);
    const outside = resolve(target, 'owned/outside.tsx');
    await writeFile(outside, 'export const page = <main />;');
    const baseline = await npm('run', 'typecheck');
    assert.notEqual(baseline.status, 0);
    assert.match(baseline.stdout, /outside\.tsx.*Cannot use JSX/u);
    await rm(outside);
    const to = starterUpgradeSnapshot(target, '1.0.1');
    assert.deepEqual(to.files, from.files);
    const plan = await planAppUpgrade({ root: await realpath(target), from, to, schemaVersion: 0 });
    assert.deepEqual(plan.conflicts, []);
    assert.ok(plan.files.every(file => file.action === 'unchanged'));
    assert.match(await readFile(resolve(unit, 'dist/index.html'), 'utf8'), /\/_owned-client\/assets\//u);

    const policy = resolve(target, 'owned/host-policy.json');
    await writeFile(policy, '{"script-src":["https://assets.example.test"]}');
    assert.match((await start('--port', '0')).stderr, diagnostic('starter_host_policy_invalid'));
    await writeFile(policy, '{"font-src":["https://fonts.example.test"],"img-src":["https://images.example.test"]}');
    client.paths = ['/assets'];
    await declare();
    assert.match((await start('--port', '0')).stderr, diagnostic('starter_client_path_collision'));
    client.paths = ['/configure'];
    await declare();

    const index = resolve(unit, 'dist/index.html');
    const html = await readFile(index, 'utf8');
    await writeFile(index, '<html><body><script>window.marker = true</script></body></html>');
    assert.match((await start('--port', '0')).stderr, diagnostic('starter_client_inline_script'));
    await writeFile(index, html);
    await writeFile(resolve(unit, 'dist/icon.avif'), 'image witness');
    await writeFile(resolve(unit, 'dist/text.woff2'), 'font witness');

    host = children.watch(process.execPath, ['host/server.ts', '--port', '0', '--dev-origin', 'http://localhost:4321'], { cwd: target });
    const origin = hostBanner.exec(await host.line(hostBanner))?.[1];
    assert.ok(origin);
    const managed = await fetch(origin + '/checkout');
    const owned = await fetch(origin + '/configure/step');
    assert.match(managed.headers.get('x-openlup-client-build') ?? '', /^managed:sha256:/u);
    const ownedHeader = owned.headers.get('x-openlup-client-build') ?? '';
    assert.match(ownedHeader, /^owned:sha256:/u);
    assert.equal(await owned.text(), html);
    for (const [file, type] of [['icon.avif', 'image/avif'], ['text.woff2', 'font/woff2']]) {
      const asset = await fetch(origin + '/_owned-client/' + file);
      assert.equal(asset.headers.get('content-type'), type);
      assert.equal(asset.headers.get('x-openlup-client-build'), ownedHeader);
    }
    assert.match(owned.headers.get('content-security-policy') ?? '', /font-src 'self' https:\/\/fonts.example.test/u);
    assert.match(owned.headers.get('content-security-policy') ?? '', /img-src 'self' https:\/\/images.example.test/u);
  } finally {
    await host?.stop();
    await rm(target, { recursive: true, force: true });
  }
});
});

test('extraction and upgrade reserve the owned client directory', async () => {
  const target = await mkdtemp(resolve(tmpdir(), 'openlup-owned-client-'));
  try {
    await copyBaselineExtracted(target);
    const guide = await readFile(resolve(target, 'AGENTS.md'), 'utf8');
    assert.match(guide, /^\| New route or whole-page change \| `owned\/client\/`/mu);
    assert.doesNotMatch(guide, /Changes that need a page copy|owned source copy/u);
    const path = 'owned/client/src/index.ts';
    await assert.rejects(access(resolve(target, 'owned/client')));
    await mkdir(dirname(resolve(target, path)), { recursive: true });
    const bytes = Buffer.from('export const storeClient = true;\r\n');
    await writeFile(resolve(target, path), bytes);

    const to = starterUpgradeSnapshot(target, '1.0.1');
    assert.ok(!Object.hasOwn(to.files, path));
    const { ownedClient: _client, ...previous } = JSON.parse(to.files['ownership.json']!);
    const previousInventory = JSON.stringify(previous);
    await writeFile(resolve(target, 'ownership.json'), previousInventory);
    const from = { ...to, version: '1.0.0', files: { ...to.files, 'ownership.json': previousInventory } };
    const input = { root: await realpath(target), from, to, schemaVersion: 0 };
    const poisoned = { ...input, to: { ...to, files: { ...to.files, [path]: bytes.toString() } } };
    assert.deepEqual((await planAppUpgrade(poisoned)).conflicts.map(conflict => conflict.path), [path]);
    await assert.rejects(applyAppUpgrade(poisoned), /store-owned client directory/u);
    assert.equal(await readFile(resolve(target, 'ownership.json'), 'utf8'), previousInventory);
    assert.deepEqual((await applyAppUpgrade(input)).applied, ['ownership.json']);
    assert.deepEqual(await readFile(resolve(target, path)), bytes);

    const installedInventory = JSON.parse(to.files['ownership.json']!);
    const badInventory = { ...installedInventory, managed: [...installedInventory.managed, path] };
    await writeFile(resolve(target, 'ownership.json'), JSON.stringify(badInventory));
    assert.throws(() => starterUpgradeSnapshot(target, '1.0.1'), /upgrade_snapshot_ownership_overlap: owned\/client/u);
    assert.throws(() => execFileSync(process.execPath, ['extract.mjs', resolve(target, 'copy'), '--mode', 'candidate', '--source', target],
      { cwd: root, stdio: 'pipe' }),
      error => String((error as { stderr?: Buffer }).stderr).includes('starter_owned_client_ownership_conflict: owned/client/'));
  } finally { await rm(target, { recursive: true, force: true }); }
});

const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
async function releasedFixture() {
  await mkdir(dirname(scratch), { recursive: true });
  const directory = await mkdtemp(scratch), source = resolve(directory, 'examples/neutral-store');
  const names = ['@openlup/core', '@openlup/outbox', '@openlup/platform'];
  const version = '0.41.0', revision = 'a'.repeat(40);
  const application = { name: 'fixture-store', version: '0.0.0', private: true,
    dependencies: Object.fromEntries(names.map(name => [name, `file:artifacts/${name.slice(9)}.tgz`])) };
  const ownership = { owned: ['copy.txt'], managed: ['package.json', '.gitignore', 'README.md', 'ownership.json', 'starter-release.json'],
    sourceOnly: ['README.template.md'], sourceMappings: { 'README.md': 'README.template.md' } };
  const manifest = { schemaVersion: 2, commit: revision, packages: names.map(name => ({ name, version,
    filename: `${name.slice(1).replace('/', '-')}.tgz`, sha256: sha256(name),
    integrity: `sha512-${createHash('sha512').update(name).digest('base64')}` })) };
  const pinned = { ...application, dependencies: Object.fromEntries(names.map(name => [name, version])) };
  const lock = { name: application.name, version: application.version, lockfileVersion: 3, packages: {
    '': pinned, ...Object.fromEntries(manifest.packages.map(pkg => [`node_modules/${pkg.name}`, {
      version, integrity: pkg.integrity, resolved: `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.slice(9)}-${version}.tgz`,
    }])),
  } as Record<string, Record<string, unknown>> };
  const put = async (path: string, value: unknown) => {
    await mkdir(dirname(resolve(directory, path)), { recursive: true });
    await writeFile(resolve(directory, path), typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  };
  await put('config/openlup-packages.json', { packages: names.map(name => ({ name, directory: `packages/${name.slice(9)}`, publish: true })) });
  for (const name of names) await put(`packages/${name.slice(9)}/package.json`, { name, version });
  await put('examples/neutral-store/package.json', application);
  await put('examples/neutral-store/ownership.json', ownership);
  await put('examples/neutral-store/starter-release.json', { kind: 'local-candidate' });
  await put('examples/neutral-store/extract.mjs', 'const releasedExtractionSchemaVersion = 2;\n');
  await put('examples/neutral-store/.gitignore', 'node_modules/\npackage-lock.json\n');
  await put('examples/neutral-store/copy.txt', 'fictional owned copy\n');
  await put('examples/neutral-store/README.template.md', 'Fixture application\n');
  await put('manifest.json', manifest); await put('lock.json', lock);
  const args = ['--mode', 'released', '--set-version', version, '--source-revision', revision,
    '--manifest', resolve(directory, 'manifest.json'), '--lockfile', resolve(directory, 'lock.json'), '--source', source];
  const run = (target = 'app', flags = args) => {
    execFileSync(process.execPath, [resolve(root, 'extract.mjs'), resolve(directory, target), ...flags], { cwd: root, stdio: 'pipe' });
    return resolve(directory, target);
  };
  const runAsync = async (target = 'app', flags = args) => {
    await execFileAsync(process.execPath, [resolve(root, 'extract.mjs'), resolve(directory, target), ...flags], { cwd: root });
    return resolve(directory, target);
  };
  return { directory, source, names, version, revision, application, ownership, manifest, lock, put, args, run, runAsync };
}

test('manifests without managed edit routes retain historical extraction bytes and identity', async () => {
  const f = await releasedFixture();
  try {
    f.ownership.managed.push('docs/ownership.md');
    await f.put('examples/neutral-store/docs/ownership.md', '# Application ownership\n');
    await f.put('examples/neutral-store/ownership.json', f.ownership);
    const target = f.run(), files = [...f.ownership.owned, ...f.ownership.managed];
    const rewrites: Record<string, string> = {
      'package.json': JSON.stringify(f.lock.packages[''], null, 2) + '\n',
      '.gitignore': 'node_modules/\n',
    };
    const expected = await Promise.all(files.map(path => Object.hasOwn(rewrites, path)
      ? Buffer.from(rewrites[path]!) : readFile(resolve(f.source, path === 'README.md' ? 'README.template.md' : path))));
    const actual = await Promise.all(files.map(path => readFile(resolve(target, path))));
    const { contentSha256 } = JSON.parse(await readFile(resolve(target, '.starter-origin.json'), 'utf8'));
    // Recorded with the extractor before managed edit routes.
    assert.deepEqual({ files: actual, contentSha256 }, {
      files: expected, contentSha256: '715fda1eefd3977996b6f26eb4d9b50aaf5f6f93f6c3fd3f1e9e56a33f64153f',
    });
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

for (const [path, prefix, header, malformed] of managedHeaderFixtures) {
  test(`released extraction marks ${path} and refuses an unsupported prefix`, async () => {
    const f = await releasedFixture();
    try {
      f.ownership.managed.push(path);
      await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managedEditRoutes: {} });
      const source = resolve(f.source, path);
      const original = await readFile(resolve(root, path));
      await mkdir(dirname(source), { recursive: true });
      await writeFile(source, original);
      const target = f.run();
      const expected = Buffer.concat([Buffer.from(prefix + header + '\n'), original.subarray(Buffer.byteLength(prefix))]);
      assert.deepEqual(await readFile(resolve(target, path)), expected, path);
      await writeFile(source, malformed);
      assert.throws(() => f.run('invalid-prefix'), /starter_managed_format_unknown/);
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });
}

test('released extraction pins and commits registry artifacts with deterministic content and lock identities', async () => {
  const f = await releasedFixture();
  try {
    for (const path of ['node_modules/pg', 'node_modules/pg/node_modules/@types/node'])
      f.lock.packages[path] = { version: '1.0.0', resolved: 'https://registry.npmjs.org/other/-/other-1.0.0.tgz' };
    await f.put('lock.json', f.lock);
    const scripts = [
      ['lone-cr.mjs', '#!/usr/bin/env node\rconst text = `before\nafter`;\n',
        `#!/usr/bin/env node\r// ${managedHint}\nconst text = \`before\nafter\`;\n`],
      ['entry.mjs', '#!/usr/bin/env node\r\nexport {};\r\n', `#!/usr/bin/env node\r\n// ${managedHint}\nexport {};\r\n`],
      ['entry.js', '#!/usr/bin/env node\nexport {};\n', `#!/usr/bin/env node\n// ${managedHint}\nexport {};\n`],
      ['line-separator.d.mts', '#!/usr/bin/env node\u2028export {};\n',
        `#!/usr/bin/env node\u2028// ${managedHint}\nexport {};\n`],
      ['paragraph-separator.ts', '#!/usr/bin/env node\u2029export {};\n',
        `#!/usr/bin/env node\u2029// ${managedHint}\nexport {};\n`],
      ['entry.cjs', '#!/usr/bin/env node', `#!/usr/bin/env node\n// ${managedHint}\n`],
    ] as const;
    for (const [path, source] of scripts) {
      f.ownership.managed.push(path);
      await f.put(`examples/neutral-store/${path}`, source);
    }
    await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managedEditRoutes: {} });
    const first = f.run(), second = f.run('second');
    for (const [path, , expected] of scripts) {
      assert.deepEqual(await readFile(resolve(first, path)), Buffer.from(expected), path);
    }
    const identity = JSON.parse(await readFile(resolve(first, '.starter-origin.json'), 'utf8'));
    assert.equal(identity.mode, 'released'); assert.equal(identity.setVersion, f.version);
    assert.equal(identity.sourceRevision, f.revision); assert.equal(identity.sourceRevisionVerification, 'supplied');
    assert.deepEqual(identity, JSON.parse(await readFile(resolve(second, '.starter-origin.json'), 'utf8')));
    const files = [...f.ownership.owned, ...f.ownership.managed].sort();
    const content = await Promise.all(files.map(async path => [path, sha256(await readFile(resolve(first, path)))]));
    assert.equal(identity.contentSha256, sha256(JSON.stringify(content)));
    assert.equal(identity.lockfileSha256, sha256(await readFile(resolve(first, 'package-lock.json'))));
    const application = JSON.parse(await readFile(resolve(first, 'package.json'), 'utf8'));
    assert.deepEqual(application.dependencies, Object.fromEntries(f.names.map(name => [name, f.version])));
    assert.equal(await readFile(resolve(first, '.gitignore'), 'utf8'), `# ${managedHint}\nnode_modules/\n`);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: first, encoding: 'utf8' }).trim();
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(git('show', 'HEAD:package-lock.json'), (await readFile(resolve(f.directory, 'lock.json'), 'utf8')).trim());
    assert.equal(git('show', 'HEAD:.starter-origin.json'), (await readFile(resolve(first, '.starter-origin.json'), 'utf8')).trim());
    await f.put('lock.json', JSON.stringify(f.lock));
    const reformatted = JSON.parse(await readFile(resolve(f.run('reformatted'), '.starter-origin.json'), 'utf8'));
    assert.equal(identity.contentSha256, reformatted.contentSha256);
    assert.notEqual(identity.lockfileSha256, reformatted.lockfileSha256);
    await f.put('examples/neutral-store/copy.txt', 'changed copy');
    const changed = JSON.parse(await readFile(resolve(f.run('changed'), '.starter-origin.json'), 'utf8'));
    assert.notEqual(identity.contentSha256, changed.contentSha256);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('extraction refuses misrouted or unhandled managed paths', async () => {
  const f = await releasedFixture();
  try {
    for (const managedEditRoutes of [null, [], 0, false, '']) {
      await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managedEditRoutes });
      assert.throws(() => f.run('invalid-map'), /starter_managed_edit_routes_invalid/);
    }
    for (const managedEditRoutes of [{ 'copy.txt': ['copy.txt'] }, { 'README.md': ['unknown.txt'] }, { 'README.md': [] }]) {
      await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managedEditRoutes });
      assert.throws(() => f.run('invalid-route'), /starter_managed_edit_route_invalid/);
    }
    await f.put('examples/neutral-store/unknown.txt', 'managed text\n');
    await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managed: [...f.ownership.managed, 'unknown.txt'], managedEditRoutes: {} });
    assert.throws(() => f.run('unknown-format'), /starter_managed_format_unknown: unknown.txt/);
    await f.put('examples/neutral-store/ownership.json', { ...f.ownership, managedEditRoutes: {} });
    await f.put('examples/neutral-store/README.template.md', '\ufeff# Application\n');
    assert.throws(() => f.run('managed-bom'), /starter_managed_file_bom: README.md/);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('reconstruction requires an explicit reason and Git source identity must match HEAD', async () => {
  const f = await releasedFixture();
  try {
    await f.put('examples/neutral-store/extract.mjs', '// Earlier extractor without released identity support\n');
    const flags = f.args.map(value => value === 'released' ? 'reconstructed' : value);
    const app = f.run('old-source', [...flags, '--reason', 'Earlier development starter reconstructed with current extraction tooling']);
    const identity = JSON.parse(await readFile(resolve(app, '.starter-origin.json'), 'utf8'));
    assert.equal(identity.mode, 'reconstructed'); assert.match(identity.reason, /Earlier development/);
    execFileSync('git', ['init', '--initial-branch=main'], { cwd: f.directory, stdio: 'pipe' });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', '-c', 'commit.gpgsign=false',
      'commit', '--allow-empty', '-m', 'Source identity fixture'], { cwd: f.directory, stdio: 'pipe' });
    assert.throws(() => f.run('wrong-head', [...flags, '--reason', 'Earlier source']),
      error => String((error as { stderr?: Buffer }).stderr).includes('starter_release_source_revision_mismatch'));
    const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: f.directory, encoding: 'utf8' }).trim();
    f.manifest.commit = revision; await f.put('manifest.json', f.manifest);
    const verified = f.run('verified', [...flags.map(value => value === f.revision ? revision : value), '--reason', 'Earlier source']);
    assert.equal(JSON.parse(await readFile(resolve(verified, '.starter-origin.json'), 'utf8')).sourceRevisionVerification, 'verified');
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

type ReleaseFixture = Awaited<ReturnType<typeof releasedFixture>>;
test('the frozen 0.43.0 inputs extract as released without copying source-only inputs or overwriting an application', async () => {
  const f = await releasedFixture();
  try {
    const input = 'release-inputs/openlup-core-v0.43.0/';
    const manifestBytes = await readFile(resolve(root, input, 'manifest.json'), 'utf8');
    const lockBytes = await readFile(resolve(root, input, 'package-lock.json'), 'utf8');
    const manifest = JSON.parse(manifestBytes), lock = JSON.parse(lockBytes);
    const revision = '6facc3e72441ade5813397f65ac7edbe34fd1d0f';
    assert.equal(manifest.commit, revision);
    assert.equal(sha256(lockBytes), '1341821438e57653386bc6900130e3f0e60a33406091c3a917fcfef6a84a9353');
    assert.deepEqual(manifest.packages.map((pkg: { name: string }) => pkg.name), f.names);
    const application = structuredClone(lock.packages['']);
    for (const name of f.names) {
      application.dependencies[name] = `file:artifacts/${name.slice(9)}.tgz`;
      await f.put(`packages/${name.slice(9)}/package.json`, { name, version: '0.43.0' });
    }
    await f.put('examples/neutral-store/package.json', application);
    for (const [name, bytes] of [['manifest.json', manifestBytes], ['package-lock.json', lockBytes]] as const) {
      await f.put(name, bytes);
      await f.put(`examples/neutral-store/${input}${name}`, bytes);
      f.ownership.sourceOnly.push(input + name);
    }
    await f.put('examples/neutral-store/ownership.json', f.ownership);
    f.args.splice(0, f.args.length, ...f.args.map(value => value === f.version ? '0.43.0' : value === f.revision ? revision
      : value === resolve(f.directory, 'lock.json') ? resolve(f.directory, 'package-lock.json') : value));
    const target = f.run();
    const identity = JSON.parse(await readFile(resolve(target, '.starter-origin.json'), 'utf8'));
    assert.equal(identity.mode, 'released'); assert.equal(identity.setVersion, '0.43.0');
    assert.equal(identity.sourceRevision, revision);
    assert.equal(identity.lockfileSha256, sha256(lockBytes));
    assert.equal(await readFile(resolve(target, 'package-lock.json'), 'utf8'), lockBytes);
    assert.deepEqual(JSON.parse(await readFile(resolve(target, 'package.json'), 'utf8')).dependencies, lock.packages[''].dependencies);
    await assert.rejects(access(resolve(target, 'release-inputs')));
    assert.throws(() => f.run(), error => String((error as { stderr?: Buffer }).stderr).includes('starter_extract_directory_not_empty'));
    assert.equal(await readFile(resolve(target, 'package-lock.json'), 'utf8'), lockBytes);
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

const refusals: [string, (f: ReleaseFixture) => Promise<unknown> | void, string?, string?][] = [
  ['set_version_required', f => { f.args[3] = '^0.41.0'; }],
  ['source_revision_required', f => { f.args[5] = 'short'; }],
  ['inputs_required', f => { f.args.splice(6, 2); }],
  ['reconstruction_reason_required', f => { f.args[1] = 'reconstructed'; }],
  ['reconstruction_required', f => f.put('examples/neutral-store/extract.mjs', '// Earlier extractor\n')],
  ['source_package_version_mismatch', f => f.put('packages/core/package.json', { name: '@openlup/core', version: '0.40.0' }), '@openlup/core'],
  ['source_package_set_empty', f => f.put('config/openlup-packages.json', { packages: [] })],
  ['manifest_identity_mismatch', async f => { f.manifest.commit = 'b'.repeat(40); await f.put('manifest.json', f.manifest); }],
  ['manifest_package_extra', async f => { f.manifest.packages[0]!.name = '@openlup/extra'; await f.put('manifest.json', f.manifest); }, '@openlup/extra'],
  ['manifest_package_duplicate', async f => { f.manifest.packages.push(f.manifest.packages[0]!); await f.put('manifest.json', f.manifest); }, '@openlup/core'],
  ['manifest_package_mismatch', async f => { f.manifest.packages[0]!.version = '0.40.0'; await f.put('manifest.json', f.manifest); }, '@openlup/core'],
  ['manifest_package_mismatch', async f => { f.manifest.packages[0]!.integrity = 'sha256-invalid'; await f.put('manifest.json', f.manifest); }, '@openlup/core'],
  ['manifest_package_missing', async f => { f.manifest.packages.shift(); await f.put('manifest.json', f.manifest); }, '@openlup/core'],
  ['application_package_extra', f => f.put('examples/neutral-store/package.json', { ...f.application, dependencies: { '@openlup/extra': '*' } }), '@openlup/extra'],
  ...[1, 2, 4].map(value => ['lock_format_invalid', async (f: ReleaseFixture) => {
    f.lock.lockfileVersion = value; await f.put('lock.json', f.lock);
  }] as [string, (f: ReleaseFixture) => Promise<void>]),
  ...[undefined, null, []].map(packages => ['lock_format_invalid', (f: ReleaseFixture) => f.put('lock.json', { ...f.lock, packages })] as [string, (f: ReleaseFixture) => Promise<void>]),
  ...['node_modules/@openlup/core/', 'node_modules/./pg', 'node_modules/../pg', 'node_modules//pg',
    'node_modules/pg/node_modules/..', 'node_modules/pg\\alias', 'node_modules/%70g', 'pg', 'node_modules/pg/alias']
    .map(path => ['lock_path_invalid', async (f: ReleaseFixture) => {
      f.lock.packages[path] = { ...f.lock.packages['node_modules/@openlup/core'], integrity: 'arbitrary' };
      await f.put('lock.json', f.lock);
    }, path, path.endsWith('/core/') ? 'trailing slash' : undefined] as [string, (f: ReleaseFixture) => Promise<void>, string, string?]),
  ['lock_path_duplicate', async f => {
    for (const name of ['pg', 'PG']) f.lock.packages[`node_modules/${name}`] = { resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz' };
    await f.put('lock.json', f.lock);
  }, 'node_modules/PG'],
  ['lock_root_mismatch', async f => { f.lock.packages['']!.dependencies = {}; await f.put('lock.json', f.lock); }, 'dependencies'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/@openlup/extra'] = { version: f.version, resolved: `https://registry.npmjs.org/@openlup/extra/-/extra-${f.version}.tgz` }; await f.put('lock.json', f.lock); }, '@openlup/extra'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/other/node_modules/@openlup/core'] = f.lock.packages['node_modules/@openlup/core']!; await f.put('lock.json', f.lock); }, '@openlup/core'],
  ['lock_package_missing', async f => { delete f.lock.packages['node_modules/@openlup/core']; await f.put('lock.json', f.lock); }, '@openlup/core'],
  ...['version', 'integrity'].map(key => ['lock_package_mismatch', async (f: ReleaseFixture) => {
    f.lock.packages['node_modules/@openlup/core']![key] = 'wrong'; await f.put('lock.json', f.lock);
  }, '@openlup/core'] as [string, (f: ReleaseFixture) => Promise<void>, string]),
  ...['file:artifact.tgz', 'http://registry.npmjs.org/core.tgz', 'https://example.invalid/core.tgz',
    'https://' + ['fixture', 'registry.npmjs.org'].join('@') + '/core.tgz', 'https://registry.npmjs.org/core.tgz?token=x',
    'https://registry.npmjs.org/wrong.tgz'].map(resolved => ['lock_non_registry', async (f: ReleaseFixture) => {
    f.lock.packages['node_modules/@openlup/core']!.resolved = resolved; await f.put('lock.json', f.lock);
  }] as [string, (f: ReleaseFixture) => Promise<void>]),
  ['lock_non_registry', async f => { f.lock.packages['node_modules/external'] = { resolved: 'file:external.tgz' }; await f.put('lock.json', f.lock); }],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/alias'] = { ...f.lock.packages['node_modules/@openlup/core'], name: '@openlup/core' }; await f.put('lock.json', f.lock); }, 'node_modules/alias'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/pg/node_modules/alias'] = {
    version: '0.40.0', resolved: 'https://registry.npmjs.org/@openlup/core/-/core-0.40.0.tgz',
  }; await f.put('lock.json', f.lock); }, 'node_modules/pg/node_modules/alias', 'nameless alias'],
  ...['version', 'integrity'].map(key => ['lock_package_extra', async (f: ReleaseFixture) => {
    f.lock.packages['node_modules/pg/node_modules/alias'] = { ...f.lock.packages['node_modules/@openlup/core'], [key]: undefined };
    await f.put('lock.json', f.lock);
  }, 'node_modules/pg/node_modules/alias'] as [string, (f: ReleaseFixture) => Promise<void>, string]),
  ['lock_package_extra', async f => { f.lock.packages['node_modules/pg'] = {
    resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz', dependencies: { alias: 'npm:@openlup/core@0.40.0' },
  }; await f.put('lock.json', f.lock); }, 'node_modules/pg'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/alias'] = {
    version: f.version, resolved: `https://registry.npmjs.org/@openlup/extra/-/extra-${f.version}.tgz`,
  }; await f.put('lock.json', f.lock); }, 'node_modules/alias'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/pg'] = {
    resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz', dependencies: { alias: `npm:@openlup/core@${f.version}` },
  }; f.lock.packages['node_modules/pg/node_modules/alias'] = {
    version: f.version, resolved: 'https://registry.npmjs.org/other/-/other-1.0.0.tgz',
  }; await f.put('lock.json', f.lock); }, 'node_modules/pg'],
  ['lock_package_extra', async f => { f.lock.packages['node_modules/pg'] = {
    resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz', dependencies: { alias: `NPM:@openlup/core@${f.version}` },
  }; f.lock.packages['node_modules/pg/node_modules/alias'] = {
    version: f.version, integrity: 'arbitrary', resolved: 'https://registry.npmjs.org/other/-/other-1.0.0.tgz',
  }; await f.put('lock.json', f.lock); }, 'node_modules/pg', 'uppercase alias'],
  ...['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].map(section =>
    ['lock_package_extra', async (f: ReleaseFixture) => {
      f.lock.packages['node_modules/pg'] = { resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz', [section]: { alias: 'NPM:%40OpEnLuP%2fcore@0.41.0' } };
      await f.put('lock.json', f.lock);
    }, 'node_modules/pg'] as [string, (f: ReleaseFixture) => Promise<void>, string]),
  ['lock_package_extra', async f => { f.lock.packages['node_modules/pg'] = {
    resolved: 'https://registry.npmjs.org/pg/-/pg-8.0.0.tgz', dependencies: { '@openlup/extra': '0.42.0' },
  }; await f.put('lock.json', f.lock); }, 'node_modules/pg', 'dependency name'],
  ...[{ name: '@OpEnLuP/core' }, { resolved: 'https://registry.npmjs.org/%2540%6fpenlup%252fcore/-/core.tgz' }]
    .map(fields => ['lock_package_extra', async (f: ReleaseFixture) => {
      f.lock.packages['node_modules/alias'] = { version: '1.0.0', resolved: 'https://registry.npmjs.org/other/-/other-1.0.0.tgz', ...fields };
      await f.put('lock.json', f.lock);
    }, 'node_modules/alias'] as [string, (f: ReleaseFixture) => Promise<void>, string]),
];
describe('concurrent released extraction refusals', { concurrency: 4 }, () => {
  for (const [index, [code, mutate, detail, label]] of refusals.entries()) test(`released extraction refuses ${code} (${label ?? index + 1})`, async () => {
    const f = await releasedFixture();
    try {
      await mutate(f);
      await assert.rejects(() => f.runAsync(), error => {
        const message = String((error as { stderr?: Buffer | string }).stderr);
        return message.includes(`starter_release_${code}`) && (!detail || message.includes(detail));
      });
    } finally { await rm(f.directory, { recursive: true, force: true }); }
  });
});

test('an alias cannot replace the canonical entry and is forbidden even alongside it', async () => {
  const f = await releasedFixture();
  try {
    const core = f.lock.packages['node_modules/@openlup/core']!;
    delete f.lock.packages['node_modules/@openlup/core'];
    f.lock.packages['node_modules/alias'] = core;
    await f.put('lock.json', f.lock);
    assert.throws(() => f.run(), error => String((error as { stderr?: Buffer }).stderr)
      .includes('starter_release_lock_package_missing: @openlup/core'));
    f.lock.packages['node_modules/@openlup/core'] = core;
    await f.put('lock.json', f.lock);
    assert.throws(() => f.run(), error => String((error as { stderr?: Buffer }).stderr)
      .includes('starter_release_lock_package_extra: node_modules/alias'));
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});

test('extraction refuses unknown, duplicated or incomplete flags and release inputs without a mode', async () => {
  const f = await releasedFixture();
  try {
    for (const flags of [['--unknown', 'x'], ['--mode'], [...f.args, '--mode', 'released']]) {
      assert.throws(() => f.run('invalid', flags), error => String((error as { stderr?: Buffer }).stderr).includes('starter_extract_arguments_invalid'));
    }
    assert.throws(() => f.run('no-mode', f.args.slice(2)),
      error => String((error as { stderr?: Buffer }).stderr).includes('starter_extract_requires_empty_directory'));
  } finally { await rm(f.directory, { recursive: true, force: true }); }
});


describe('concurrent extracted market suites', { concurrency: 2 }, () => {
  test('a Polish-only owned market passes the extracted starter tests', { timeout: extractedTestTimeoutMs }, t => withExtractedMarket('pl', async target => {
    await passExtractedSuite(target, t.signal);
  }));

  test('a third owned-only registry supplies the host default and shared offer rules', { timeout: extractedTestTimeoutMs }, async t => {
  const children = childScope(t, extractedTestTimeoutMs);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  let host: WatchedChild | undefined;
  try {
    await copyBaselineExtracted(target);
    const inventory = JSON.parse(await readFile(resolve(target, 'ownership.json'), 'utf8'));
    const managed = new Map<string, Buffer>();
    for (const path of inventory.managed) managed.set(path, await readFile(resolve(target, path)));
    const config = structuredClone(Object.values(configurations)[0]!);
    config.id = 'harbor-objects';
    config.brand.name = 'Harbor Objects';
    const plan = config.subscriptionOffers.classic;
    plan.days = { kind: 'set',values: [21,42] }; plan.defaultDays = 21;
    plan.bySku = Object.fromEntries(Object.keys(plan.bySku).map(sku => [sku,[{ days: plan.days,quantities: { kind: 'set',values: [1,2,3,4] } }]]));
    config.subscriptionOffers.sized = { ...structuredClone(plan),minimumBaseUnits: 6 };
    config.quote.acquisition.graduationCadenceDays = 42;
    const owned = `import type { StoreConfig } from '../shared/config.ts';
import { choices } from '../shared/subscription-offer.ts';
import { subscriptionEditing } from './subscription-editing.ts';
export const configurations: Record<string, StoreConfig> = ${JSON.stringify({ [config.id]: config }, null, 2)};
for (const config of Object.values(configurations)) {
  config.offer.cadenceDays = choices(config.subscriptionOffers.classic.days);
  config.offer.defaultCadenceDays = config.subscriptionOffers.classic.defaultDays;
  config.subscriptionEditing = subscriptionEditing(config.offer.products,config.subscriptionOffers);
}
export const defaultConfigurationId = 'harbor-objects';
export function selectConfiguration(id: string = defaultConfigurationId): StoreConfig {
  const config = Object.hasOwn(configurations, id) ? configurations[id] : undefined;
  if (!config) throw new Error('starter_configuration_unknown');
  return config;
}
`;
    await writeFile(resolve(target, 'owned/store.config.ts'), owned);
    const proofPath = resolve(target, 'owned/storefront-proof.json');
    const proof = JSON.parse(await readFile(proofPath, 'utf8'));
    await writeFile(proofPath, JSON.stringify({ ...proof, configurations: [config.id] }, null, 2) + '\n');
    await passExtractedSuite(target, t.signal);
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const address = probe.address();
    assert.ok(address && typeof address !== 'string');
    const port = address.port;
    await new Promise<void>((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    host = children.watch(process.execPath, ['--experimental-strip-types', 'host/server.ts', '--port', String(port), '--listen', '127.0.0.1'], { cwd: target });
    const origin = `http://127.0.0.1:${port}`;
    assert.equal(hostBanner.exec(await host.line(hostBanner))?.[1], origin);
    const response = await fetch(origin + '/api/config');
    assert.ok(response.ok, `third configuration host answered ${response.status}`);
    const body = await response.json() as { config: typeof config };
    assert.equal(body.config.id, config.id);
    assert.equal(body.config.brand.name, 'Harbor Objects');
    assert.deepEqual(body.config.offer.products.map(product => product.physical), config.offer.products.map(product => product.physical));
    assert.deepEqual(body.config.offer.cadenceDays,[21,42]);
    assert.deepEqual(body.config.subscriptionEditing.planDays,[21,42]);
    assert.deepEqual(body.config.subscriptionEditing.sized.allowedCadences,[21,42]);
    const cart = { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
      lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }], totalMinor: 1 };
    const action = async (operation: string, input: unknown) => {
      const result = await fetch(origin + '/api/actions/' + operation, {
        method: 'POST', headers: { Origin: origin, 'X-Starter-Request': '1',
          'Content-Type': 'application/json', 'Idempotency-Key': 'third-owned-configuration-123456' },
        body: JSON.stringify(input),
      });
      return { status: result.status, body: await result.json() as Record<string, unknown> };
    };
    const offer = await action('offer.validate', { cart });
    assert.equal(offer.status, 200);
    assert.equal(offer.body.ok, true);
    const quote = offer.body.value as { totalMinor: number };
    assert.ok(quote.totalMinor > 1); // A supplied total cannot become the shared quote.
    const checkout = await action('checkout.create', {
      cart, termsAccepted: true, termsRevision: config.legal.revision,
    });
    assert.deepEqual(checkout, { status: 409, body: { ok: false, code: 'host_binding_required' } });
    const selected = { ...cart,mode: 'subscription',cadenceDays: 21,lines: [{ sku: config.offer.products[0]!.sku,quantity: 2 }] };
    for (const [selection,code] of [[selected,'host_binding_required'],
      [{ ...selected,cadenceDays: 28 },'cadence_unavailable'],
      [{ ...selected,lines: [{ ...selected.lines[0]!,quantity: 5 }] },'quantity_invalid']] as const) {
      const refusal = await action('offer.validate',{ cart: selection,acquisitionCapability: 'subscription-acquisition.v1' });
      assert.equal(refusal.body.code,code);
    }
    for (const [path, bytes] of managed) assert.deepEqual(await readFile(resolve(target, path)), bytes, path);
  } finally {
    await host?.stop();
    await rm(target, { recursive: true, force: true });
  }
  });
});

test('RP2 source wrapper checks the independent registry from packed dependencies', async () => {
  const directory = await mkdtemp(resolve(tmpdir(), 'catalogue-extract-'));
  const target = resolve(directory, 'app'), checkout = resolve(root, '../..');
  const scoped = resolve(target, 'node_modules/@openlup'), bin = resolve(target, 'node_modules/.bin');
  try {
    await copyBaselineExtracted(target);
    await mkdir(bin, { recursive: true });
    const { OPENLUP_PACK_MANIFEST: packManifest, OPENLUP_PACK_COMMIT: commit } = env;
    assert.equal(packManifest !== undefined, commit !== undefined, 'Expected both candidate pack inputs');
    if (packManifest !== undefined) {
      assert.equal(commit, execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim(),
        'Starter candidate packages must match checkout HEAD');
    }
    const candidatePacks = packManifest !== undefined && commit !== undefined
      ? readCurrentPackManifest(checkout, packManifest, commit) : undefined;
    for (const name of ['core', 'platform']) {
      let archive: string;
      if (candidatePacks) {
        const pack = candidatePacks.get(`@openlup/${name}`);
        assert(pack, `Missing candidate pack for @openlup/${name}`);
        const bytes = await readFile(pack.path);
        assert.equal(sha256(bytes), pack.sha256, `Candidate pack changed for @openlup/${name}`);
        archive = resolve(directory, `${name}.tgz`);
        await writeFile(archive, bytes);
      } else {
        // Direct source-suite runs have no pack producer. Build the same local fixture inputs.
        const [pack] = JSON.parse(execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory],
          { cwd: resolve(checkout, 'packages', name), encoding: 'utf8', stdio: 'pipe' }));
        archive = resolve(directory, pack.filename);
      }
      const installed = resolve(scoped, name);
      await mkdir(installed, { recursive: true });
      execFileSync('tar', ['-xzf', archive, '-C', installed, '--strip-components=1']);
    }
    await cp(resolve(checkout, 'node_modules/zod'), resolve(target, 'node_modules/zod'), { recursive: true });
    await symlink('../@openlup/platform/src/lifecycle/openlup.mjs', resolve(bin, 'openlup'));

    const invoke = (script: string, exit: number) => {
      const result = spawnSync('npm', ['run', '--silent', script], { cwd: target, encoding: 'utf8',
        env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), TMPDIR: directory, TMP: directory, TEMP: directory } });
      assert.ifError(result.error);
      assert.equal(result.stderr, '');
      assert.equal(result.status, exit, result.stdout);
      const report = JSON.parse(result.stdout);
      assert.equal(report.exitCode, exit);
      return report;
    };
    const path = resolve(target, 'owned/catalogue.ts');
    const owned = await readFile(path, 'utf8');
    await assert.rejects(readFile(resolve(target, 'owned/catalogue.json')), { code: 'ENOENT' });
    assert.equal(invoke('catalogue:check:source', 0).command, 'catalogue project');

    const manifestPath = resolve(target, 'package.json');
    const manifestBytes = await readFile(manifestPath);
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    assert.equal(Object.hasOwn(manifest.scripts, 'catalogue:check'), false);
    try {
      for (const [script, wrong] of [
        ['catalogue:check', manifest.scripts['catalogue:check:source']],
        ['catalogue:check:source', manifest.scripts['catalogue:check:source'] + ';'],
      ]) {
        await writeFile(manifestPath, JSON.stringify({ ...manifest, scripts: { ...manifest.scripts, [script]: wrong } }));
        assert.throws(() => proveStarterCatalogueWrappers(target, directory, manifestBytes.toString('utf8')),
          { message: `unexpected starter catalogue script: ${script}` });
      }
    } finally { await writeFile(manifestPath, manifestBytes); }
    proveStarterCatalogueWrappers(target, directory);

    const independent = owned.replaceAll('starter:', 'independent:').replaceAll("'starter'", "'independent'");
    await writeFile(path, independent);
    // This application uses offline authoring and has no installed starter rules.
    await rm(resolve(target, 'owned/catalogue-rules.cjs'));
    const report = invoke('catalogue:check:source', 0);
    const projected = JSON.parse(await readFile(report.transport.subjectPath, 'utf8'));
    assert.deepEqual(projected.packs.map(({ pack }: { pack: { id: string } }) => pack.id), ['independent']);
    assert.deepEqual(projected.packs[0].drafts[0].product.type, { key: 'independent:item', version: 1 });
    const registry = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { catalogDraftRegistry, catalogueConformance } from './owned/catalogue.ts';
      import { starterCatalogue } from './host/editor-catalogue.ts';
      const type = { key: 'independent:item', version: 1 };
      const resolved = catalogDraftRegistry.resolve(type);
      assert.throws(() => starterCatalogue().registry.resolve(type), { code: 'starter_catalogue_build_missing' });
      assert.equal(resolved.validateContent, catalogueConformance.packs[0].pack.types[0].validateContent);
      assert.equal(catalogDraftRegistry.resolve({ key: 'starter:item', version: 1 }), undefined);
      process.stdout.write(resolved.key);
    `], { cwd: target, encoding: 'utf8', stdio: 'pipe' });
    assert.equal(registry, 'independent:item');

    await writeFile(path, independent.replace("netContentUnits: ['independent:each']", "netContentUnits: ['independent:absent']"));
    assert.ok(invoke('catalogue:check:source', 1).findings.some(({ code }: { code: string }) => code === 'definition_unknown_net_content_unit'));
    const host = spawnSync(process.execPath, ['--input-type=module', '-e', "import './host/editor-catalogue.ts';"], { cwd: target, encoding: 'utf8' });
    assert.equal(host.status, 1);
    assert.match(host.stderr, /invalid_catalog_type_definition/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('candidate extraction admits only the pinned optional SDK and managed qualification files', async () => {
  const fixture = await releasedFixture();
  try {
    const source = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
    const inventory = JSON.parse(await readFile(resolve(root, 'ownership.json'), 'utf8'));
    const pins = Object.entries(source.providerQualification.dependencies) as [string, string][];
    assert.equal(pins.length, 1);
    const [sdk, version] = pins[0]!;
    const packagePath = 'node_modules/' + sdk;
    const rootLock = JSON.parse(await readFile(resolve(root, '../../package-lock.json'), 'utf8'));
    const pinned = rootLock.packages[packagePath];
    assert.equal(pinned.version, version);
    const app = { ...fixture.application, scripts: source.scripts, providerQualification: source.providerQualification };
    const base = { ...app, dependencies: Object.fromEntries(fixture.names.map(name => [name, fixture.version])) };
    delete base.providerQualification;
    base.scripts = { ...base.scripts };
    delete base.scripts['provider:qualify'];
    await fixture.put('examples/neutral-store/package.json', app);
    await fixture.put('examples/neutral-store/ownership.json', { ...fixture.ownership, providerQualification: inventory.providerQualification, managedEditRoutes: {} });
    const optInPaths = inventory.providerQualification.managed as string[];
    for (const path of optInPaths) await fixture.put('examples/neutral-store/' + path, await readFile(resolve(root, path), 'utf8'));
    const configuredCommand = source.scripts['provider:qualify'];
    const command = configuredCommand.split(' ').at(-1);
    assert.ok(optInPaths.includes(command));
    await fixture.put('package-lock.json', { packages: { [packagePath]: pinned } });
    await fixture.put('config/openlup-packages.json', { schemaVersion: 2, unreleased: [],
      packages: fixture.names.map(name => ({ name, directory: `packages/${name.slice(9)}`, publish: true })) });
    const packs = resolve(fixture.directory, 'packs');
    for (const entry of fixture.manifest.packages) {
      const path = 'packs/' + entry.filename;
      await fixture.put(path, entry.name);
      fixture.lock.packages['node_modules/' + entry.name]!.resolved = 'file:' + resolve(fixture.directory, path);
    }
    await fixture.put('packs/manifest.json', fixture.manifest);
    const inputs = fixture.args.map(value => value === 'released' ? 'candidate' : value === resolve(fixture.directory, 'manifest.json') ? resolve(packs, 'manifest.json') : value);
    await fixture.put('lock.json', fixture.lock);
    const defaultLock = await readFile(resolve(fixture.directory, 'lock.json'));
    const ordinary = fixture.run('ordinary', inputs);
    assert.equal(await readFile(resolve(ordinary, 'package.json'), 'utf8'), JSON.stringify(base, null, 2) + '\n');
    assert.deepEqual(await readFile(resolve(ordinary, 'package-lock.json')), defaultLock);
    await assert.rejects(access(resolve(ordinary, command)));

    fixture.lock.packages['']!.dependencies = { ...base.dependencies, [sdk]: version };
    fixture.lock.packages[packagePath] = pinned;
    await fixture.put('lock.json', fixture.lock);
    const flags = [...inputs, '--provider-qualification', 'enabled'];
    const target = fixture.run('qualified', flags);
    const installed = JSON.parse(await readFile(resolve(target, 'package.json'), 'utf8'));
    assert.equal(installed.providerQualification, undefined);
    assert.equal(installed.scripts['provider:qualify'], configuredCommand);
    assert.equal(installed.dependencies[sdk], version);
    assert.deepEqual(JSON.parse(await readFile(resolve(target, 'ownership.json'), 'utf8')).managed,
      [...fixture.ownership.managed, ...optInPaths]);
    for (const path of optInPaths) await access(resolve(target, path));
    assert.deepEqual(await readFile(resolve(target, 'package-lock.json')), await readFile(resolve(fixture.directory, 'lock.json')));
    for (const field of ['version', 'resolved', 'integrity']) {
      fixture.lock.packages[packagePath] = { ...pinned, [field]: 'wrong' };
      await fixture.put('lock.json', fixture.lock);
      assert.throws(() => fixture.run('bad-' + field, flags), /provider_qualification_lock_mismatch/);
    }
    assert.throws(() => fixture.run('released-opt-in', [...fixture.args, '--provider-qualification', 'enabled']),
      /starter_provider_qualification_requires_candidate/);
  } finally { await rm(fixture.directory, { recursive: true, force: true }); }
});

test('default sandbox composition retains the pinned extraction bytes', async () => {
  await mkdir(dirname(scratch), { recursive: true });
  const target = await mkdtemp(scratch);
  try {
    await copyBaselineExtracted(target);
    assert.equal(sha256(await readFile(resolve(target, 'host/renewal-sandbox.ts'))),
      'b5c8ecd1b738aac1d4410f96ed691e91d80f356df552ea5ce00e6d44065fe91f');
  } finally { await rm(target, { recursive: true, force: true }); }
});

test('every command that creates a store writes its mode', () => withScaffold(async (target, run) => {
  const skeleton = await realpath(await mkdtemp(resolve(tmpdir(), 'mode-skeleton-')));
  try {
    assert.equal(run().status, 0);
    await execFileAsync(process.execPath, ['extract.mjs', skeleton, '--skeleton'], { cwd: root });
    for (const directory of [target, skeleton]) {
      const text = await readFile(resolve(directory, 'owned/store.config.ts'), 'utf8');
      assert.equal(text.match(/^\s+mode: 'demo',$/gmu)?.length, Object.keys(configurations).length, directory);
      assert.doesNotMatch(text, /demoOnly/u);
    }
  } finally { await rm(skeleton, { recursive: true, force: true }); }
}));

test('settings check accepts custom snake_case returns.reasons and rejects malformed codes', async () => {
  for (const configuration of Object.keys(configurations)) {
    const checked = await starterSettings(configuration, ['check']);
    for (const [key, file, symbol, takesEffect] of [
      ['subscriptions.rescheduleTimeZone', 'owned/store.config.ts', 'market.timezone', 'installSubscriptionRescheduleTimeZonePolicy'],
      ['subscriptions.retrySchedule', 'owned/renewal.config.ts', 'retryBackoffHours', 'installSubscriptionRetrySchedulePolicy'],
      ['commerce.returnReasons', 'owned/store.config.ts', 'returns.reasons', 'installCommerceReturnReasonsPolicy'],
    ] as const) {
      const row = checked.rows.find((entry: { key: string }) => entry.key === key);
      assert.ok(row, key);
      assert.equal(row.kind, 'installed', key);
      assert.equal(row.takesEffect, takesEffect, key);
      assert.equal(row.file.state, 'present', key);
      assert.deepEqual(row.file.location, { file, symbol }, key);
      assert.equal(row.validation.state, 'valid', key);
    }
  }
  const configuration = 'custom-returns-reasons-scratch';
  const scratchConfig = structuredClone(configurations.supplements!);
  scratchConfig.id = configuration;
  scratchConfig.returns.reasons = [
    { code: 'custom_reason_a', label: { en: 'Custom A', pl: 'Powód A' } },
    { code: 'custom_reason_b', label: { en: 'Custom B', pl: 'Powód B' } },
  ];
  configurations[configuration] = scratchConfig;
  try {
    const valid = await starterSettings(configuration, ['check']);
    assert.equal(valid.state, 'checked');
    assert.equal(valid.appValidation.state, 'passed');
    assert.equal(valid.rows.find((row: { key: string }) => row.key === 'returns.reasons')?.validation.state, 'valid');
    assert.deepEqual(
      valid.rows.find((row: { key: string }) => row.key === 'commerce.returnReasons')?.file.value,
      { revision: starterPolicyRevision({ reasons: ['custom_reason_a', 'custom_reason_b'] }), reasons: ['custom_reason_a', 'custom_reason_b'] },
    );
    // Policy authority defaults to 'repo' and deterministic starter-<sha8> revisions match across config, demo seed, and settings host.
    assert.equal(resolvePolicyAuthority(scratchConfig), 'repo');
    assert.equal(resolvePolicyAuthority({ policyAuthority: 'database' }), 'database');
    const hostBindings = createSettingsBindings({ configuration });
    assert.equal('policyAuthority' in hostBindings ? hostBindings.policyAuthority : undefined, 'repo');
    const expectedSha8 = createHash('sha256').update(JSON.stringify({ reasons: ['custom_reason_a', 'custom_reason_b'] })).digest('hex').slice(0, 8);
    assert.equal(starterPolicyRevision({ reasons: ['custom_reason_a', 'custom_reason_b'] }), `starter-${expectedSha8}`);
    assert.equal(
      starterPolicyRevision({ revision: 'ignored', b: 2, a: 1 }),
      starterPolicyRevision({ a: 1, b: 2 }),
    );
    assert.notEqual(
      starterPolicyRevision({ renewalProtectionDays: 14 }),
      starterPolicyRevision({ renewalProtectionDays: 21 }),
    );
    const seedSettings = new Map(buildDemoSeed(scratchConfig).settings.map(entry => [entry.key, JSON.parse(entry.value)]));
    const fileEntries = 'file' in hostBindings ? hostBindings.file?.entries : undefined;
    assert.match(scratchConfig.inventory.renewalProtection.revision, /^starter-[0-9a-f]{8}$/u);
    assert.match(scratchConfig.checkoutRecoveryReminders.revision, /^starter-[0-9a-f]{8}$/u);
    assert.deepEqual(fileEntries?.inventory_renewal_protection?.value, scratchConfig.inventory.renewalProtection);
    assert.deepEqual(fileEntries?.checkout_recovery_reminders?.value, scratchConfig.checkoutRecoveryReminders);
    assert.deepEqual(fileEntries?.['subscriptions.rescheduleTimeZone']?.value, seedSettings.get('subscription_reschedule_timezone'));
    assert.deepEqual(fileEntries?.['subscriptions.retrySchedule']?.value, seedSettings.get('subscription_retry_schedule'));
    assert.deepEqual(fileEntries?.['commerce.returnReasons']?.value, seedSettings.get('commerce_return_reasons'));

    scratchConfig.returns.reasons = [{ code: 'Bad-Code', label: { en: 'Bad', pl: 'Zły' } }];
    const invalid = await starterSettings(configuration, ['check'], 1);
    assert.equal(invalid.state, 'invalid');
    assert.equal(invalid.appValidation.state, 'failed');
    assert.equal(invalid.rows.find((row: { key: string }) => row.key === 'returns.reasons')?.validation.state, 'invalid');

    assert.equal(isValidMarketTimeZone('America/New_York'), true);
    scratchConfig.returns.reasons = [{ code: 'damaged', label: { en: 'Damaged', pl: 'Uszkodzony' } }];
    for (const badZone of ['+02:00', 'europe/berlin', 'GMT']) {
      scratchConfig.market.timezone = badZone;
      assert.equal(isValidMarketTimeZone(badZone), false, badZone);
      assert.throws(() => assertConfig(scratchConfig), /starter_market_invalid/);
      const badMarket = await starterSettings(configuration, ['check'], 1);
      assert.equal(badMarket.state, 'invalid');
      assert.equal(badMarket.appValidation.state, 'failed');
      assert.equal(badMarket.rows.find((row: { key: string }) => row.key === 'market')?.validation.state, 'invalid');
    }
  } finally {
    delete configurations[configuration];
  }
});

test('snapshot mode produces byte-identical managed snapshot without lockfile or git init and refuses invalid combinations', async () => {
  const f = await releasedFixture();
  try {
    await f.put('config/openlup-packages.json', {
      schemaVersion: 2,
      packages: f.names.map(name => ({ name, directory: `packages/${name.slice(9)}`, publish: true })),
      unreleased: [],
    });
    await f.put('examples/neutral-store/ownership.json', { ...f.ownership, generated: [] });
    await mkdir(resolve(f.directory, 'packs'), { recursive: true });
    for (const pkg of f.manifest.packages) {
      await writeFile(resolve(f.directory, 'packs', pkg.filename), pkg.name);
    }
    const candidateManifestPath = resolve(f.directory, 'packs/packages-manifest.json');
    await writeFile(candidateManifestPath, JSON.stringify(f.manifest, null, 2) + '\n');
    const candidateLock = structuredClone(f.lock);
    for (const pkg of f.manifest.packages) {
      candidateLock.packages[`node_modules/${pkg.name}`] = {
        version: f.version,
        integrity: pkg.integrity,
        resolved: `file:${resolve(f.directory, 'packs', pkg.filename)}`,
      };
    }
    await writeFile(resolve(f.directory, 'candidate-lock.json'), JSON.stringify(candidateLock, null, 2) + '\n');

    const candidateDir = f.run('candidate-app', [
      '--mode', 'candidate', '--set-version', f.version, '--source-revision', f.revision,
      '--manifest', candidateManifestPath, '--lockfile', resolve(f.directory, 'candidate-lock.json'), '--source', f.source,
    ]);
    const snapshotDir = f.run('snapshot-app', [
      '--mode', 'snapshot', '--set-version', f.version, '--source-revision', f.revision,
      '--manifest', candidateManifestPath, '--source', f.source,
    ]);

    assert.equal(
      encodeStarterSnapshot(readStarterCarrierSnapshot(snapshotDir, f.version)),
      encodeStarterSnapshot(readStarterCarrierSnapshot(candidateDir, f.version)),
    );
    await assert.rejects(() => access(resolve(snapshotDir, 'package-lock.json')));
    await assert.rejects(() => access(resolve(snapshotDir, '.git')));
    assert.equal(JSON.parse(await readFile(resolve(snapshotDir, '.starter-origin.json'), 'utf8')).mode, 'snapshot');

    const badCases: string[][] = [
      ['--mode', 'snapshot', '--set-version', f.version, '--source-revision', f.revision, '--source', f.source],
      ['--mode', 'snapshot', '--set-version', f.version, '--source-revision', f.revision, '--manifest', candidateManifestPath, '--provider-qualification', 'enabled', '--source', f.source],
      ['--skeleton', '--mode', 'snapshot'],
    ];
    for (const flags of badCases) {
      assert.throws(() => f.run('bad-snapshot', flags), Error);
    }
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});
