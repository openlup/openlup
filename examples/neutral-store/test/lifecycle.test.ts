import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env as processEnv } from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { catalogueUpgradeFixture } from './catalogue-upgrade-fixture.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';
import { buildShippedProofFromConfigurations, expectedStorefrontResult, fixtureOutcomes, readStorefrontProof, recordStorefrontRun, shippedStorefrontProof, starterSandboxOutcomes, storeScenario, storefrontBuildIdentity, storefrontConfigDigest, writeStorefrontVerdict } from '../browser/storefront-proof-kit.ts';
import { createFixtureHost } from '../host/fixture-mode.ts';
import { createApplication } from '../host/server.ts';
import type { ApplicationBindings } from '../host/bindings.ts';
import { storefrontFlows } from '@openlup/platform/lifecycle';
import { storefrontScenarios } from '@openlup/platform/storefront/testing';
import { configurations, demoModeSource, selectConfiguration } from './fixtures/demo-mode.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const oneLine = (stdout: string) => {
  assert.match(stdout, /^[^\n]+\n$/u);
  return JSON.parse(stdout);
};

// Nested extraction checks reuse the checkout's dependencies. The packed consumer installs its own.
const extractionSharesDependencies = existsSync(join(root, '.starter-origin.json'))
  && !existsSync(join(root, 'node_modules/@openlup/platform/package.json'));
test('physical findings precede Docker, bootstrap, runtime connection and key preparation', {
  skip: extractionSharesDependencies && 'The packed starter suite runs the subprocess witness.',
}, () => {
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(join(scratch, 'physical-findings-'));
  const env = { ...processEnv, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin', processEnv.PATH ?? ''].join(delimiter) };
  try {
    for (const path of ['lifecycle', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'host', 'shared', 'owned', 'installation'])
      cpSync(join(root, path), join(app, path), { recursive: true });
    rmSync(join(app, 'owned/storefront-proof.json'), { force: true });
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    writeFileSync(join(app, 'docker'), '#!/bin/sh\nprintf "docker\\n" >> io\nexit 70\n', { mode: 0o755 });
    const install = join(app, 'installation/install.ts');
    const instrumented = readFileSync(install, 'utf8').replace(/^(export async function (prepareDemonstrationQuoteKey|bootstrapDemonstration)\(.*\)[: ].* \{)$/gmu,
      (_, declaration, name) => declaration + '\n  appendFileSync("io", ' + JSON.stringify(name + '\n') + ');');
    assert.equal([...instrumented.matchAll(/appendFileSync\("io"/gu)].length, 2);
    writeFileSync(install, "import { appendFileSync } from 'node:fs';\n" + instrumented);
    mkdirSync(join(app, 'node_modules/pg'), { recursive: true });
    writeFileSync(join(app, 'node_modules/pg/package.json'), '{"name":"pg","type":"module","exports":"./index.js"}');
    writeFileSync(join(app, 'node_modules/pg/index.js'), `
      import { appendFileSync } from 'node:fs';
      class Connection {
        async connect() { appendFileSync('io', 'connect\\n'); }
        async query() { appendFileSync('io', 'sql\\n'); throw new Error('unexpected SQL'); }
        async end() {}
      }
      export default { Client: Connection, Pool: Connection };
    `);
    writeFileSync(join(app, 'host/quote-secret.ts'), `
      import { appendFileSync } from 'node:fs';
      export async function readQuoteAcceptanceKeyring() { appendFileSync('io', 'runtime key\\n'); throw new Error('unexpected key'); }
    `);
    const owner = join(app, 'owned/store.config.ts'), original = readFileSync(owner, 'utf8');
    const config = selectConfiguration();
    const recheck = 'Restart the starter and recheck `/api/config`.';
    for (const [edit, finding] of [
      ["selectConfiguration().offer.products[0].physical.primaryUnitIdentifier.issuer = ' demo';", {
        code: 'OPENLUP_E_STARTER_PRODUCT_PHYSICAL_INVALID', path: 'offer.products[].physical', subject: config.offer.products[0]!.sku,
        observed: 'The configured product physical facts were refused.',
        cause: 'Seed products require positive whole grams in the signed 32-bit range, a valid primary gs1:gtin and an unchanged issuer.',
        fix: 'Apply the owned configuration migration where needed and correct the entry from verified facts. If correcting the issuer changes the retained seed digest, use “Reset an interrupted first install” for an owner-approved rebuild of the disposable demonstration in the same Compose project. That procedure removes all data in the demo volume.',
        recheck,
      }],
      ["selectConfiguration().subscriptionEditing.catalogue.at(-1).physicalSize = 2147483648;", {
        code: 'OPENLUP_E_STARTER_SYNTHETIC_PHYSICAL_SIZE_INVALID', path: 'subscriptionEditing.catalogue[].physicalSize', subject: config.subscriptionEditing.catalogue.at(-1)!.sku,
        observed: 'The configured editor catalogue size was refused.',
        cause: 'The size must be a number of whole grams from 1 through 2147483647.',
        fix: 'Correct the affected `physicalSize` in `owned/subscription-editing.ts` to the verified supported whole-gram size.',
        recheck,
      }],
    ] as const) {
      writeFileSync(owner, original + '\n' + edit + '\n');
      const invoke = (...args: string[]) => spawnSync(process.execPath, args, { cwd: app, env, encoding: 'utf8', timeout: 10_000 });
      const configured = ['--configuration', config.id];
      const runtime = ['--database-url', 'postgresql://starter_runtime@database/neutral_store'];
      const { code, path, subject, observed, cause, fix } = finding;
      const expectedText = [code, 'Observed: ' + observed, 'Cause: ' + cause, 'Fix: ' + fix,
        'Recheck: ' + recheck, 'Subject: ' + subject, ''].join('\n');
      for (const command of ['up', 'install', 'serve-demo']) {
        writeFileSync(join(app, 'io'), '');
        const text = invoke('lifecycle.mjs', command, ...configured, ...(command === 'serve-demo' ? runtime : []));
        assert.ifError(text.error);
        assert.deepEqual([text.status, text.stdout, text.stderr], [2, '', expectedText]);
        if (command !== 'serve-demo') {
          const json = invoke('lifecycle.mjs', command, ...configured, '--json');
          assert.ifError(json.error);
          assert.deepEqual([json.status, json.stderr], [2, '']);
          assert.deepEqual(oneLine(json.stdout), {
            ...(command === 'up' ? { command } : {}), formatVersion: 1, configuration: config.id,
            exitCode: 2, state: 'violated', packs: [], findings: [finding],
          });
        }
        assert.equal(readFileSync(join(app, 'io'), 'utf8'), '', command);
      }
      const host = invoke('--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { resolve } from 'node:path';
        import { readStarterDiagnostic } from './shared/refusals.ts';
        process.argv = [process.execPath, resolve('host/server.ts'), ...${JSON.stringify([...configured, ...runtime,
          '--quote-acceptance-key-file', 'never-read.json'])}];
        await assert.rejects(import('./host/server.ts'), error => {
          assert.equal(Object.getPrototypeOf(error), Error.prototype);
          assert.deepEqual(Reflect.ownKeys(error).filter(key => key !== 'stack'), ['message']);
          assert.equal(error.message, ${JSON.stringify(code)});
          assert.doesNotMatch(error.stack, /^Path: /mu);
          assert.deepEqual(readStarterDiagnostic(error), ${JSON.stringify({ code, guidance: { path, fix, subject } })});
          return true;
        });
      `);
      assert.ifError(host.error);
      assert.deepEqual([host.status, host.stdout, host.stderr], [0, '', '']);
      assert.equal(readFileSync(join(app, 'io'), 'utf8'), '', 'host');
    }
    const presentation = 'renewal.subscriptionCare.retention.offerPresentation';
    writeFileSync(owner, original + `\n(selectConfiguration() as any).${presentation} = 'always';\n`);
    for (const command of ['install', 'serve-demo']) {
      const run = spawnSync(process.execPath, ['lifecycle.mjs', command], { cwd: app, env, encoding: 'utf8', timeout: 10_000 });
      assert.ok(run.stderr.startsWith(`starter_retention_configuration_invalid\nPath: ${presentation}\nFix: `), run.stderr);
    }
    // An owned file may check itself while it loads. The refusal keeps its field.
    writeFileSync(owner, "import { assertConfig } from '../shared/config.ts';\n" + original + "\nselectConfiguration().legal.revision = ''; assertConfig(selectConfiguration());\n");
    for (const command of ['install', 'serve-demo']) {
      const run = spawnSync(process.execPath, ['lifecycle.mjs', command], { cwd: app, env, encoding: 'utf8', timeout: 10_000 });
      assert.match(run.stderr, /^starter_configuration_invalid\nPath: legal\.revision\nFix: /u);
    }
    // A mount refusal inside the owned file keeps its field, and a physical product fact keeps the installer report.
    for (const [body, expected] of [
      ["import { loadStoreMount } from '../host/store-operations.ts';\n" + original + '\nawait loadStoreMount(async () => ({ storeOperations: [], providerBindings: 42 }) as any);\n', /^starter_store_mount_invalid\nPath: .+\nFix: /u],
      ["import { assertConfig } from '../shared/config.ts';\n" + original + "\n(selectConfiguration() as any).offer.products[0].physical.primaryUnitIdentifier.issuer = ' demo'; assertConfig(selectConfiguration());\n", /^starter_installation_failed/u],
    ] as const) {
      writeFileSync(owner, body);
      const run = spawnSync(process.execPath, ['lifecycle.mjs', 'install'], { cwd: app, env, encoding: 'utf8', timeout: 10_000 });
      assert.match(run.stderr, expected);
    }
    writeFileSync(owner, original + "\nselectConfiguration().legal.revision = '';\n");
    const located = 'starter_configuration_invalid\nPath: legal.revision\nFix: legal.revision must be 1 to 64 characters without whitespace at either end.';
    for (const [command, status] of [[['lifecycle.mjs', 'install'], 2], [['lifecycle.mjs', 'serve-demo'], 2],
      [['--experimental-strip-types', 'host/server.ts'], 1]] as const) {
      const run = spawnSync(process.execPath, command, { cwd: app, env, encoding: 'utf8', timeout: 10_000 });
      assert.equal(run.status, status, run.stderr);
      assert.ok(run.stderr.includes(located), run.stderr);
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('order-evidence refuses missing store, malformed order and absent runtime', () => {
  const order = '12345678-4321-4123-8123-123456789012';
  for (const args of [[order], ['invalid', '--configuration', 'supplements'], [order, '--configuration', 'supplements']]) {
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'order-evidence', ...args], { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /starter_order_evidence_unavailable|starter_runtime_connection_required/);
  }
});

test('activation-gaps requires a configuration and runtime authority', () => {
  for (const args of [[], ['--configuration', 'supplements']]) {
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'activation-gaps', ...args], { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, args.length ? /starter_runtime_connection_required|starter_activation_repair_failed/ : /starter_activation_repair_refused/);
  }
});

test('activation-gaps rejects duplicate and missing cursor values before opening the runtime', () => {
  for (const args of [['--cursor'], ['--cursor', 'one', '--cursor', 'two']]) {
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'activation-gaps', '--configuration', 'supplements', ...args],
      { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /starter_activation_repair_refused/);
  }
});

test('repair-activation requires one order UUID and its configuration before opening the runtime', () => {
  const order = randomUUID();
  for (const [args, code] of [
    [[], 'starter_activation_repair_refused'],
    [['not-an-order', '--configuration', 'supplements'], 'starter_activation_repair_refused'],
    [[order], 'starter_activation_repair_refused'],
    [[order, '--configuration', 'unknown-configuration'], 'starter_configuration_unknown'],
    [[order, randomUUID(), '--configuration', 'supplements'], 'starter_argument_unknown'],
  ] as const) {
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'repair-activation', ...args], { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.split('\n')[0], code);
    assert.match(run.stderr, /\nFix: .+\nRecheck: .+/u);
  }
});

test('renewal-result requires a renewal, a payment, an operator, a reason and a configuration before opening the runtime', () => {
  const full = ['--configuration', 'supplements', '--operation', randomUUID(), '--reference', 'pi_1', '--operator', 'Example', '--reason', 'Case 42'];
  const without = (name: string) => full.filter((_, index) => index !== full.indexOf(name) && index !== full.indexOf(name) + 1);
  const invalid = 'starter_renewal_result_arguments_invalid';
  for (const [args, code] of [
    ...['--configuration', '--operation', '--reference', '--operator', '--reason'].map(name => [without(name), invalid] as const),
    [[...without('--operation'), '--operation', 'not-a-renewal'], invalid],
    [[...without('--reason'), '--reason', ' '], invalid],
    [[...full, '--reference', 'pi_2'], invalid],
    [[...full, '--charge'], 'starter_argument_unknown'],
    [full, 'starter_renewal_result_failed'],
  ] as const) {
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal-result', ...args], { cwd: root, encoding: 'utf8', env: {} });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.equal(run.stderr.split('\n')[0], code);
    assert.match(run.stderr, /\nFix: .+\nRecheck: .+/u);
  }
});

test('every_thrown_starter_code_is_in_the_refusal_table and discovery needs no configuration', () => {
  const invoke = (...args: string[]) => spawnSync('./lifecycle', ['refusals', ...args], { cwd: root, encoding: 'utf8', env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
  const json = invoke('--json'), text = invoke();
  assert.equal(json.status, 0);
  assert.equal(text.status, 0);
  const table = oneLine(json.stdout);
  assert.equal(table.starter_client_scaffold_declaration_failed.recheck, 'Run `npm run proof:fixture`.');
  assert.match(table.starter_proof_database_marker_required.fix, /`\.\/lifecycle mark-disposable`\./u);
  assert.match(table.starter_port_invalid.fix,
    /^Direct host: Pass --port <1024–65535>, or pass --port 0 on a database-less loopback host\. Lifecycle commands: .*OPENLUP_STARTER_PORT.*unset it/u);
  const codes = Object.keys(table);
  assert.deepEqual(codes, [...codes].sort());
  const rows = text.stdout.trimEnd().split('\n').map(line => line.split('\t'));
  assert.deepEqual(rows, Object.entries(table).map(([code, entry]) => {
    const { cause, fix, recheck } = entry as { cause?: string; fix: string; recheck: string };
    assert.ok(fix && recheck, code);
    return [code, cause ?? '', fix, recheck];
  }));
  const source = ['lifecycle.mjs', 'installation/install.ts', 'installation/refusals.ts', 'shared/refusals.ts', 'installation/quote-seed.ts',
    'host/editor-catalogue.ts', 'owned/store.config.ts', 'shared/config.ts', 'shared/locales.ts',
    'shared/recovery-config.ts', 'shared/policy.ts', 'shared/quote-config.ts', 'shared/renewal-config.ts',
    'shared/subscription-edit.ts', 'shared/subscription-offer.ts', 'host/server.ts', 'host/native-composition.ts', 'host/fixture-mode.ts', 'host/origin-policy.ts',
    'host/store-operations.ts', 'browser/states-sheet.ts'];
  const mapped = /catalog_[a-z_]+: '(starter_[a-z_]+)'|definition_unknown_profile_ref: '(starter_[a-z_]+)'/gu;
  for (const path of source) {
    const body = readFileSync(join(root, path), 'utf8');
    const bytes = path === 'host/server.ts' ? body.slice(body.indexOf('const publicationPasswordFile ='))
      : path === 'host/native-composition.ts' ? body.slice(body.indexOf('export async function composeNativeBindings'), body.indexOf('const customer = resolved.binding'))
      : path === 'shared/renewal-config.ts' ? body.replace(/export function admitCareCommand[\s\S]+?(?=\nexport )/u, '') : body;
    const matches = [...bytes.matchAll(/(?:Error|refusal|buildRefusal|fixtureRefusal|starterDiagnostic|requireFields)\(['`"(](starter_[a-z_]+)|\bthrow (?:[a-zA-Z]+)\(['"](starter_[a-z_]+)/gu),
      ...bytes.matchAll(mapped),
      ...bytes.matchAll(/assertChoice\([^;]*, '(starter_[a-z_]+)'\);/gu)];
    for (const [, first, second] of matches) assert.ok(Object.hasOwn(table, (first ?? second)!), path + ' ' + (first ?? second));
  }
  for (const kind of ['state', 'scenario']) assert.ok(Object.hasOwn(table, `starter_fixture_${kind}_unknown`));
  const requester = table.starter_requester_unavailable;
  assert.ok(requester?.cause && requester.fix && requester.recheck, 'starter_requester_unavailable');
  const assertLocale = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { starterGuidance } from './lifecycle-refusals.mjs';
    for (const code of ['starter_locale_unsupported: ' + 'a'.repeat(32), 'starter_locale_unsupported: invalid', 'starter_locale_copy_missing: ' + 'a'.repeat(120) + ' (pl)',
      'starter_predecessor_cancel_failed', 'saved_address_policy_invalid']) assert.ok(starterGuidance(code), code);
    for (const code of ['starter_locale_unsupported: ' + 'a'.repeat(33), 'starter_locale_copy_missing: ' + 'a'.repeat(121) + ' (pl)',
      'starter_locale_copy_missing: key (EN)', 'starter_locale_unsupported: de\\n', 'starter_predecessor_cancel_failed: detail',
      'starter_unknown_underscore_name', '__proto__']) assert.equal(starterGuidance(code), undefined, code);
  `], { cwd: root, encoding: 'utf8' });
  assert.equal(assertLocale.status, 0, assertLocale.stderr);
  const wrong = invoke('--json', '--configuration', 'coffee');
  assert.match(wrong.stderr, /^starter_argument_unknown\nFix: Use `\.\/lifecycle refusals`/u);
  assert.equal(wrong.status, 2);
});

test('catalogue retry guidance delimits commands ending in a quoted argument', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { catalogueApplyFix } from './lifecycle-refusals.mjs';
    const invocation = "npm run catalogue:apply -- --configuration 'custom store'";
    const context = { activity: 'catalogue apply', invocation, freshReprice: invocation, repriceStarted: false };
    for (const code of ['operator_required', 'operator_mismatch', 'starter_catalogue_reprice_required', 'starter_catalogue_reprice_review_required']) {
      assert.ok(catalogueApplyFix({ code }, context).includes('\`' + invocation + '\`'), code);
    }
  `], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

const recipeApp = processEnv.OPENLUP_STARTER_CATALOGUE_RECIPE_APP;
const catalogueProofOwner = processEnv.OPENLUP_STARTER_CATALOGUE_TEST_OWNER_URL;

test('catalogue_apply_reports_and_bounds', async () => {
  const launch = (...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', 'catalogue', 'apply', '--json', ...args],
    { cwd: root, encoding: 'utf8', input: 'approve\n' });
  for (const [args, code] of [[[], 'OPENLUP_E_CATALOGUE_PRODUCT_REQUIRED'], [['--approve'], 'starter_argument_unknown']] as const) {
    const result = launch(...args);
    assert.equal(result.status, 2);
    const report = oneLine(result.stdout);
    assert.deepEqual(Object.keys(report), ['formatVersion', 'command', 'state', 'exitCode', 'receipts', 'findings']);
    assert.deepEqual(report.receipts, []);
    assert.equal(report.findings[0].code, code);
    assert.equal(result.stderr, '');
  }
  // Exercise the real error surface and preserve an infrastructure cause out of JSON.
  const checked = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { catalogueApplyRefusal } from './lifecycle-refusals.mjs';
    const cause = new Error('private transport detail');
    const code = 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE';
    const refused = catalogueApplyRefusal({code, path: 'catalogue.demoTarget'}, cause);
    assert.equal(Object.getPrototypeOf(refused), Error.prototype);
    assert.equal(refused.message, code);
    assert.deepEqual(Reflect.ownKeys(refused).filter(key => key !== 'stack'), ['message','cause','finding']);
    assert.deepEqual(Object.getOwnPropertyDescriptor(refused, 'cause'),
      {value: cause, writable: true, configurable: true, enumerable: false});
    assert.doesNotMatch(JSON.stringify(refused), /private transport detail/);
  `], { cwd: root, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);

  const { composeOperatorCapabilities } = await import('../host/operator-composition.ts');
  const { demonstrationMarker, demonstrationMarkerQuery } = await import('../host/demonstration-marker.ts');
  const variantId = randomUUID(), priceListId = randomUUID(), revisionId = randomUUID(), actorId = randomUUID();
  const config = selectConfiguration();
  const { digestSubscriptionPricePolicy } = await import('@openlup/platform/pricing');
  const revision = { id: revisionId, revisionNo: 1, priceListId, currency: config.market.currency, regionCode: 'ZZ', channel: 'D2C',
    effectiveFrom: '2026-11-25T09:00:00.000Z', effectiveTo: null, discountBps: 500, roundingQuantumMinor: 10, roundingRule: 'FLOOR_TO_QUANTUM' as const };
  const policy = { ...revision, digest: await digestSubscriptionPricePolicy(revision) };
  const invalid = { policies: [{ ...policy, digest: '0'.repeat(64) }] };
  const validTarget = { priceListId, currency: config.market.currency, basis: null as null | 'tax_exclusive', policies: [policy] };
  let target = validTarget, inGate = false, switchListOnPreview = false, successorStarts: string | undefined;
  let overlap = false, overlapOnPreview = false;
  const previewAt = '2026-11-25T10:00:00.000123Z';
  const pendingReadAt = '2026-11-25T10:00:02.000Z';
  const predecessor = { entryId: randomUUID(), unitPriceMinor: 11, validFrom: '2026-11-25T09:00:00.000Z' };
  const commands: unknown[][] = [];
  const previews: unknown[][] = [];
  const trace: string[] = [];
  const publication = {
    async run<T>(work: (db: { query: typeof query }) => Promise<T>) {
      trace.push('BEGIN');
      return work({ query });
    },
    async close() {},
  };
  async function query(sql: string, values?: unknown[]) {
    trace.push(sql.split('\n')[0]!);
    if (sql === demonstrationMarkerQuery) {
      assert.equal(values, undefined);
      return { rows: [{ marker: demonstrationMarker }] };
    }
    if (sql.startsWith('WITH list')) return { rows: overlap && !sql.includes('LIMIT 1')
      ? [target, { ...target, priceListId: randomUUID() }] : [target] };
    return { rows: [] };
  }
  const operator = composeOperatorCapabilities({ executor: { query }, connectionString: 'postgresql://localhost/demo', publication,
    asOperator: async (principal, work) => {
      assert.equal(principal, actorId);
      trace.push('asActor');
      return work({ async query(sql, values) {
        if (sql === 'SELECT statement_timestamp()::text AS instant') {
          assert.deepEqual(trace.slice(-1), ['asActor']);
          trace.push('reference instant');
          return { rows: [{ instant: previewAt }] };
        }
        if (sql.includes('catalog_price_setup_preview')) {
          trace.push('preview');
          previews.push(values!);
          if (switchListOnPreview) target = { ...target, priceListId: randomUUID() };
          const readiness = { ready: true, reasons: [] };
          return { rows: [{ result: { outcome: 'preview', variantId, priceListId, inGate,
            current: successorStarts ? predecessor : null, currentCount: Number(!!successorStarts),
            subscription: { kind: 'derived', revisionId, discountBps: 500, roundingQuantumMinor: 10, derivedUnitPriceMinor: null },
            readiness, ...(values?.[2] !== null && { proposed: { unitPriceMinor: values?.[2], readiness } }) } }] };
        }
        if (sql === 'RESET ROLE') { trace.push('runtime read'); return { rows: [] }; }
        if (sql.includes('AS "hasPending"')) {
          assert.deepEqual(values, [variantId, priceListId, previewAt]);
          assert.deepEqual(trace.slice(-4), ['asActor', 'reference instant', 'preview', 'runtime read']);
          assert.match(sql, /valid_from > \$3::timestamptz/u);
          const hasPending = successorStarts !== undefined && Date.parse(successorStarts) > Date.parse(String(values?.[2]));
          return { rows: [{ listEffective: target.priceListId === priceListId, hasPending, priceListName: 'Retail',
            listAmbiguous: overlapOnPreview && !sql.includes('LIMIT 1') }] };
        }
        trace.push('apply');
        commands.push(values!);
        return { rows: [{ result: { outcome: 'validation_issue', reason: 'expected_state_mismatch' } }] };
      } });
    } });
  const context = { commandKey: randomUUID(), config,
    actor: { customerRef: null, operatorRef: actorId, sessionToken: 'verified fixture' } };
  try {
    assert.deepEqual(await operator.actions['catalogue.demoTarget']!({}, context),
      { ok: true, value: { marked: true, configurationId: config.id } });
    assert.deepEqual(trace, ['BEGIN', 'SET TRANSACTION READ ONLY', "SET LOCAL statement_timeout = '1s'", demonstrationMarkerQuery.split('\n')[0]]);
    const price = operator.actions['operator.catalogPublication']!;
    const input = { action: 'price-apply', variantId, priceListId, policyRevisionId: revisionId };
    const apply = { ...input, unitPriceMinor: 11 };
    const entryId = 'db7ccc53-9ab0-4111-89c8-57c9fd8c8543';
    const nullPair = { entryId: null, unitPriceMinor: null };
    const original = JSON.stringify({ amountKind: 'gross', commandKey: context.commandKey, expected: nullPair,
      minQty: 1, mode: 'one_time', priceListId, schemaVersion: 1, unitPriceMinor: 11, variantId });
    for (const [amount, code] of [[0, 'starter_input_invalid'], [10, 'starter_catalogue_derived_price_zero'],
      [2_147_483_648, 'starter_input_invalid'], [2_147_483_647, 'expected_state_mismatch']] as const) {
      trace.length = 0;
      assert.deepEqual(await price({ ...input, unitPriceMinor: amount }, context), { ok: false, code });
      assert.equal(trace.includes('apply'), amount === 2_147_483_647);
      if (trace.includes('apply')) assert.deepEqual(trace.slice(-3), ['asActor', 'preview', 'apply']);
    }
    for (const body of [apply, { ...apply, expected: nullPair }]) {
      assert.deepEqual(await price(body, context), { ok: false, code: 'expected_state_mismatch' });
      assert.deepEqual(commands.at(-1), [original, createHash('sha256').update(original).digest('hex')]);
      assert.deepEqual(trace.slice(-3), ['asActor', 'preview', 'apply']);
    }
    const expected = { entryId, unitPriceMinor: 22 };
    trace.length = 0;
    assert.deepEqual(await price({ ...apply, expected }, context), { ok: false, code: 'starter_catalogue_reprice_requires_active' });
    assert.deepEqual(trace.slice(-2), ['asActor', 'preview']);
    assert.equal(trace.includes('apply'), false);
    inGate = true;
    for (const unitPriceMinor of [0, 22, 2_147_483_647]) {
      const expectation = { entryId, unitPriceMinor };
      assert.deepEqual(await price({ ...apply, expected: expectation }, context), { ok: false, code: 'expected_state_mismatch' });
      assert.deepEqual(trace.slice(-3), ['asActor', 'preview', 'apply']);
      assert.deepEqual(JSON.parse(String(commands.at(-1)?.[0])).expected, expectation);
    }
    for (const invalid of [null, {}, { ...expected, extra: 0 }, { entryId }, { unitPriceMinor: 22 },
      { ...expected, entryId: entryId.toUpperCase() }, { ...expected, entryId: 'malformed' },
      ...[null, -1, 1.5, '22', 2_147_483_648].map(unitPriceMinor => ({ entryId, unitPriceMinor }))]) {
      trace.length = 0;
      assert.deepEqual(await price({ ...apply, expected: invalid }, context), { ok: false, code: 'starter_input_invalid' });
      assert.deepEqual(trace, []);
    }
    trace.length = 0;
    assert.deepEqual(await price({ ...apply, expected, unitPriceMinor: 10 }, context),
      { ok: false, code: 'starter_catalogue_derived_price_zero' });
    assert.deepEqual(trace.slice(-2), ['asActor', 'preview']);
    const previewInput = { action: 'price-preview', variantId, priceListId };
    const legacy = await price({ ...previewInput, unitPriceMinor: 22 }, context);
    assert.ok(legacy.ok && 'value' in legacy);
    assert.equal(Object.hasOwn(legacy.value as object, 'priceListName'), false);
    const named = await price({ ...previewInput, unitPriceMinor: 22, productDetails: true }, context);
    assert.ok(named.ok && 'value' in named);
    assert.equal((named.value as { priceListName: string }).priceListName, 'Retail');
    assert.deepEqual(previews.at(-1), [variantId, priceListId, 22]);
    assert.deepEqual(await price({ ...previewInput, unitPriceMinor: 0 }, context), { ok: false, code: 'starter_input_invalid' });
    trace.length = 0;
    assert.deepEqual(await price({ ...input, unitPriceMinor: 11, policyRevisionId: randomUUID() }, context),
      { ok: false, code: 'starter_catalogue_d2c_policy_required' });
    assert.deepEqual(trace.slice(-2), ['asActor', 'preview']);
    for (const [change, code] of [
      [{ currency: config.market.currency === 'XTS' ? 'XXX' : 'XTS' }, 'starter_catalogue_currency_mismatch'],
      [invalid, 'starter_catalogue_d2c_policy_required'],
    ] as const) {
      target = { ...validTarget, ...change };
      assert.deepEqual(await price({ action: 'price-target' }, context), { ok: false, code });
    }
    for (const change of [{ policies: [] }, invalid]) {
      trace.length = 0;
      target = { ...validTarget, ...change };
      assert.deepEqual(await price(previewInput, context), { ok: false, code: 'starter_catalogue_d2c_policy_required' });
      assert.equal(trace.includes('asActor'), false);
    }
    trace.length = 0;
    target = { ...validTarget, basis: 'tax_exclusive' };
    assert.deepEqual(await price(previewInput, context), { ok: false, code: 'catalog_price_setup_basis_mismatch' });
    assert.equal(trace.includes('asActor'), false);
    target = validTarget;
    overlap = true;
    for (const body of [{ action: 'price-target' }, previewInput, apply]) {
      trace.length = 0;
      assert.deepEqual(await price(body, context), { ok: false, code: 'active_price_list_ambiguous' });
      assert.equal(trace.includes('asActor'), false);
    }
    overlap = false;
    overlapOnPreview = true;
    assert.deepEqual(await price(previewInput, context), { ok: false, code: 'active_price_list_ambiguous' });
    overlapOnPreview = false;
    assert.equal((await price({ action: 'price-target' }, context)).ok, true);
    successorStarts = '2026-11-25T10:00:01.000Z';
    assert.ok(Date.parse(previewAt) < Date.parse(successorStarts) && Date.parse(successorStarts) <= Date.parse(pendingReadAt));
    const crossing = await price(previewInput, context);
    assert.ok(crossing.ok && 'value' in crossing);
    const { priceSetup } = crossing.value as { priceSetup: { current: unknown; hasPending: boolean } };
    assert.deepEqual(priceSetup.current, predecessor);
    assert.equal(priceSetup.hasPending, true);
    successorStarts = undefined;
    switchListOnPreview = true;
    const oldList = await price(previewInput, context);
    assert.ok(oldList.ok && 'value' in oldList);
    assert.deepEqual(previews.at(-1), [variantId, priceListId, null]);
    assert.equal((oldList.value as { listEffective: boolean }).listEffective, false);
  } finally { await operator.close(); }
});

test('installed_catalogue_operator_workflow', { skip: !recipeApp, timeout: 600_000 }, async context => {
  const app = recipeApp!;
  const existing = processEnv.OPENLUP_STARTER_CATALOGUE_OPERATOR_PROJECT;
  const project = existing ?? 'catalogue-operator-' + randomUUID().slice(0, 12);
  assert.match(project, /^[a-z0-9-]+$/u);
  const manifest = JSON.parse(readFileSync(join(app, '.starter-origin.json'), 'utf8'));
  assert.ok(['candidate', 'local-candidate', 'released', 'reconstructed'].includes(manifest.mode ?? manifest.kind));
  const run = (file: string, args: string[], input?: string) => execFileSync(file, args,
    { cwd: app, env: { ...processEnv, COMPOSE_PROJECT_NAME: project }, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] });
  const compose = (...args: string[]) => run('docker', ['compose', '--project-name', project, ...args]);
  const sql = (statement: string) => compose('exec', '-T', 'database', 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
    '-U', 'starter_install', '-d', 'neutral_store', '-c', statement).trim();
  const port = Number(processEnv.OPENLUP_STARTER_PORT || 4319);
  const fixtureOrigin = processEnv.OPENLUP_STARTER_CATALOGUE_OPERATOR_ORIGIN;
  const base = fixtureOrigin ?? `http://127.0.0.1:${port}`;
  const headers = { Origin: base, 'X-Starter-Request': '1', 'Content-Type': 'application/json' };
  async function action(operation: string, body: unknown, key: string = randomUUID(), cookie?: string) {
    const response = await fetch(base + '/api/actions/' + operation, { method: 'POST',
      headers: { ...headers, 'Idempotency-Key': key, ...(cookie && { Cookie: cookie }) }, body: JSON.stringify(body) });
    return { data: await response.json(), cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const actor = randomUUID(), alternate = randomUUID(), email = `operator-${actor.slice(0, 8)}@example.test`;
  const alternateEmail = `alternate-${actor.slice(0, 8)}@example.test`;
  const snapshot = () => sql(`SELECT (SELECT count(*) FROM public.catalog_draft_revisions),
    (SELECT count(*) FROM public.catalog_publication_decisions), (SELECT count(*) FROM public.catalog_publications),
    (SELECT count(*) FROM public.catalog_publication_heads), (SELECT count(*) FROM public.price_entries),
    (SELECT count(*) FROM public.catalog_price_setup_receipts)`);
  function mailbox(address = email) {
    try {
      return compose('exec', '-T', '--user', 'node', 'application', 'cat', '/application/.context/captured-messages/identity.jsonl')
        .trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).filter(row => row.email === address);
    } catch (error) {
      if (String((error as { stderr?: string }).stderr).includes('No such file or directory')) return [];
      throw error;
    }
  }
  let cookie: string | undefined;
  const operator = 'operator.catalogPublication', drafts = 'operator.catalogDrafts';
  async function send(operation: string, body: unknown, key?: string) {
    return (await action(operation, body, key, cookie)).data;
  }
  async function askChallenge() {
    assert.deepEqual((await action('auth.operator', { email })).data, { ok: true, value: { accepted: true } });
  }
  async function newestToken(count: number, address = email) {
    for (let attempt = 0; attempt < 40; attempt++) {
      const rows = mailbox(address);
      if (rows.length === count) return rows.at(-1).token as string;
      await delay(50);
    }
    throw new Error('Expected operator challenge delivery');
  }
  try {
    if (!existing) assert.equal(oneLine(run('./lifecycle', ['up', '--configuration', 'coffee', '--json'])).exitCode, 0);
    if (!fixtureOrigin) {
      assert.equal(compose('port', 'application', String(port)).trim(), `127.0.0.1:${port}`);
      assert.equal((await fetch(`${base}/api/config`)).status, 200);
      if (port !== 4319) {
        const refused = spawnSync('curl', ['--silent', '--header', 'Host: 127.0.0.1:4319', `${base}/api/config`], { encoding: 'utf8' });
        assert.equal(refused.status, 0);
        assert.partialDeepStrictEqual(JSON.parse(refused.stdout), { ok: false, code: 'starter_local_host_required' });
      }
      context.diagnostic(`Compose project ${project} healthy on loopback port ${port}`);
    }
    assert.deepEqual((await action('catalogue.demoTarget', {})).data, { ok: true, value: { marked: true, configurationId: 'coffee' } });
    const registry = (await action('application.status', {})).data.value.bindings as { operation: string; bound: boolean }[];
    assert.deepEqual(registry.map(({ operation }) => operation), (await import('../shared/api.ts')).operations);
    assert.equal(registry.find(({ operation }) => operation === 'catalogue.demoTarget')?.bound, true);
    const readOnly = JSON.parse(compose('exec', '-T', '--user', 'node', 'application', 'node', '--input-type=module', '-e', `
      import { readFileSync } from 'node:fs';
      import { runtimeConnectionString, runtimeUrl } from './host/runtime-database.ts';
      import { createPostgresRoleFreeTransactionLane } from '@openlup/platform/data';
      import { composeOperatorCapabilities } from './host/operator-composition.ts';
      import { demonstrationMarkerQuery } from './host/demonstration-marker.ts';
      import { selectConfiguration } from './owned/store.config.ts';
      const url = new URL(runtimeUrl);
      url.username = 'openlup_catalog_publication';
      url.password = readFileSync('.context/catalogue-builds/.publication-password', 'utf8').trim();
      const lane = createPostgresRoleFreeTransactionLane({connectionString: url.href});
      let markerSettings;
      const publication = { run: work => lane.run(db => work({ async query(statement, values) {
        if (statement === demonstrationMarkerQuery) {
          markerSettings = (await db.query("SELECT current_setting('transaction_read_only') AS mode,current_setting('statement_timeout') AS deadline")).rows[0];
          if (values !== undefined) throw Error('Marker query must be parameterless');
        }
        return db.query(statement, values);
      } })), close: () => lane.close() };
      const composed = composeOperatorCapabilities({executor: {}, publication, connectionString: runtimeConnectionString()});
      try {
        const { ok } = await composed.actions['catalogue.demoTarget']({}, {config: selectConfiguration('coffee')});
        console.log(JSON.stringify({ ok, ...markerSettings }));
      } finally { await Promise.all([composed.close(), lane.close()]); }
    `));
    assert.deepEqual(readOnly, { ok: true, mode: 'on', deadline: '1s' });
    const anonymous = await send(operator, { action: 'price-target' });
    assert.equal(anonymous.code, 'operator_required');
    sql(`INSERT INTO public.platform_human_principals(principal_id,email) VALUES
      ('${actor}','${email}'),('${alternate}','${alternateEmail}');
      INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
      VALUES ('${actor}','admin','active','legacy',now()),('${alternate}','admin','active','legacy',now())`);
    const challenges = () => Number(sql(`SELECT count(*) FROM public.operator_identity_challenges WHERE principal_id='${actor}'`));
    await askChallenge();
    const expired = await newestToken(1);
    await askChallenge();
    assert.equal(challenges(), 1);
    assert.equal(mailbox().length, 1);
    sql(`UPDATE public.operator_identity_challenges SET created_at=statement_timestamp()-interval '10 minutes',
      expires_at=statement_timestamp() WHERE principal_id='${actor}'`);
    const invalid = await action('auth.operator', { token: expired });
    assert.equal(invalid.data.code, 'starter_auth_invalid');
    assert.equal(invalid.cookie, undefined);
    assert.equal(sql(`SELECT count(*) FROM public.operator_identity_challenges WHERE principal_id='${actor}' AND used_at IS NOT NULL`), '0');
    sql(`INSERT INTO public.operator_identity_challenges(principal_id,email_fingerprint,token_hash,created_at,expires_at)
      SELECT principal_id,email_fingerprint,md5((principal_id||'fixture-hour-'||n)::text)||md5((principal_id||'fixture-hour-more-'||n)::text),
        statement_timestamp()-interval '20 minutes',statement_timestamp()-interval '10 minutes'
      FROM public.operator_identity_challenges CROSS JOIN generate_series(1,4) n WHERE principal_id='${actor}' AND used_at IS NULL`);
    await askChallenge();
    assert.equal(challenges(), 5);
    assert.equal(mailbox().length, 1);
    sql(`UPDATE public.operator_identity_challenges SET created_at=statement_timestamp()-interval '2 hours',
      expires_at=statement_timestamp()-interval '110 minutes' WHERE principal_id='${actor}'`);
    await askChallenge();
    const login = await action('auth.operator', { token: await newestToken(2) });
    assert.ok(login.cookie && login.data.ok && Number.isFinite(Date.parse(login.data.value.expiresAt)));
    cookie = login.cookie;
    const target = (await send(operator, { action: 'price-target' })).value;
    assert.equal(target.actorId, actor);
    assert.equal(target.currency, 'XTS');
    const { priceListId, policy } = target;
    const { buildCatalogReleaseDraftV3, catalogInternalGtin } = await import('@openlup/platform/catalog');
    const { canonicalCatalogPriceSetupCommand } = await import('@openlup/platform/pricing');
    const sequence = 100_000 + parseInt(actor.slice(0, 6), 16) % 800_000;
    const slug = 'proof-notebook-' + actor.slice(0, 8);
    const type = (await send(drafts, { action: 'example' })).value.product.type;
    const mass = { dimension: 'mass', unit: 'openlup:g', unscaled: '100', scale: 0 } as const;
    const { release, activation } = buildCatalogReleaseDraftV3({ namespace: 'starter', type, slug, name: 'Proof notebook',
      presentation: { title: 'Proof notebook' }, skus: [{ code: slug.toUpperCase(), title: 'Notebook', options: {}, netContent: mass,
        grossMass: { ...mass, unscaled: '120' }, identifiers: [{ scheme: 'gs1:gtin', issuer: 'starter:proof',
          value: catalogInternalGtin(sequence), packagingLevel: 'unit' }], sell: { oneTime: true, subscription: false },
        logisticsRef: 'starter:proof/' + slug }] });
    const draftId = randomUUID(), productId = release.payload.product.id, variantId = release.payload.skus[0]!.id;
    const prepare = async (expectedRevision: number, expectedHead: unknown) => {
      const { value } = await send(drafts, { action: 'prepare', draftId, expectedRevision, expectedHead });
      assert.ok(value?.preparation?.postStateDigest);
      assert.deepEqual(value.expectedHead, expectedHead);
      const candidate = { productId, candidateRef: value.candidateRef, candidateDigest: value.candidateDigest };
      return { approve: { action: 'approve', ...candidate, postStateDigest: value.preparation.postStateDigest },
        publish: { action: 'publish', ...candidate, expectedHead, changes: [] } };
    };
    const save = (payload: typeof release.payload, expectedRevision: number) => ({ action: expectedRevision ? 'revise' : 'create',
      draftId, expectedRevision, payload });
    const replay = (result: Record<string, unknown>, initial: Record<string, unknown>) => {
      assert.equal(result.outcome, 'replayed');
      assert.deepEqual(result.receipt ?? result.record, initial.receipt ?? initial.record);
    };
    const coffee = selectConfiguration('coffee');
    const cart = { schemaVersion: 1, configuration: 'coffee', mode: 'one_time',
      cadenceDays: null, lines: [{ sku: coffee.offer.products[0]!.sku, quantity: 1 }] };
    const quote = () => send('offer.validate', { cart });
    const legacy = await quote();
    assert.equal(legacy.value.totalMinor, 4200);
    const saveKey = randomUUID(), approvalKey = randomUUID(), releaseKey = randomUUID();
    const saved = (await send(drafts, save(release.payload, 0), saveKey)).value;
    assert.equal(saved.record.revision, 1);
    assert.equal((await send(drafts, { action: 'prepare', draftId, expectedRevision: 1 })).value.expectedHead, null);
    const first = await prepare(1, null);
    const approval = (await send(operator, first.approve, approvalKey)).value;
    const released = (await send(operator, first.publish, releaseKey)).value;
    const { head } = released.receipt;
    const prices = { variantId, priceListId };
    const planned = { action: 'price-apply', ...prices, policyRevisionId: policy.revisionId, unitPriceMinor: 11 };
    const control = await action(operator, planned);
    assert.equal(control.data.code, 'operator_required');
    const customer = `customer-${actor.slice(0, 8)}@example.test`;
    compose('exec', '-T', '--user', 'node', 'application', 'node', '--input-type=module', '-e', `
      import { randomUUID } from 'node:crypto';
      import { runtimeConnectionString } from './host/runtime-database.ts';
      import { createPostgresAccountLinkStore } from '@openlup/platform/identity';
      const accounts = createPostgresAccountLinkStore({ connectionString: runtimeConnectionString() });
      try { await accounts.createAccount({ principalId: randomUUID(), email: ${JSON.stringify(customer)},
        acquisitionSource: 'direct', lifecycleStage: 'customer' }); }
      finally { await accounts.close(); }
    `);
    assert.equal((await action('auth.request', { email: customer })).data.ok, true);
    const signedCustomer = await action('auth.verify', { token: await newestToken(1, customer) });
    assert.ok(signedCustomer.cookie);
    assert.equal((await action(operator, planned, undefined, signedCustomer.cookie)).data.code, 'operator_required');
    const { value: preview } = await send(operator, { action: 'price-preview', ...prices });
    assert.equal(preview.listEffective, true);
    assert.equal(preview.priceSetup.inGate, false);
    assert.equal(preview.priceSetup.current, null);
    assert.equal(preview.priceSetup.subscription.revisionId, policy.revisionId);
    const initial = snapshot();
    assert.equal((await send(operator, { ...planned, priceListId: randomUUID() })).code, 'price_list_not_active');
    assert.equal((await send(operator, { ...planned, unitPriceMinor: 10 })).code, 'starter_catalogue_derived_price_zero');
    assert.equal((await send(operator, { ...planned, policyRevisionId: randomUUID() })).code, 'starter_catalogue_d2c_policy_required');
    assert.equal(snapshot(), initial);
    const activationSave = await send(drafts, save(activation.payload, 1));
    assert.equal(activationSave.value.record.revision, 2);
    for (const badHead of [null, { ...head, documentDigest: 'f'.repeat(64) }]) {
      const stale = await send(drafts, { action: 'prepare', draftId, expectedRevision: 2, expectedHead: badHead });
      assert(!stale.ok || !stale.value?.preparation?.postStateDigest);
    }
    const next = await prepare(2, head), activationKey = randomUUID();
    assert.equal((await send(operator, next.approve)).value.outcome, 'committed');
    const before = snapshot();
    assert.equal((await send(operator, next.publish, activationKey)).code, 'publication_sku_price_not_ready');
    assert.equal(snapshot(), before);
    assert.equal((await send(operator, { action: 'receipt', productId, commandKey: activationKey })).value.outcome, 'absent');
    assert.equal(sql(`SELECT status FROM public.catalog_skus WHERE id='${variantId}'`), 'draft');
    const priceKey = randomUUID();
    const priced = (await send(operator, planned, priceKey)).value;
    assert.equal(priced.receipt.current.unitPriceMinor, 11);
    const { entryId, unitPriceMinor } = priced.receipt.current;
    const expectation = { entryId, unitPriceMinor };
    const replacement = { ...planned, unitPriceMinor: 22, expected: expectation };
    const beforeActivation = snapshot();
    assert.equal((await send(operator, replacement)).code, 'starter_catalogue_reprice_requires_active');
    assert.equal(snapshot(), beforeActivation);
    const activated = (await send(operator, next.publish, activationKey)).value;
    assert.deepEqual(activated.receipt.previousHead, head);
    const completed = snapshot();
    replay((await send(drafts, save(release.payload, 0), saveKey)).value, saved);
    replay((await send(operator, first.approve, approvalKey)).value, approval);
    replay((await send(operator, first.publish, releaseKey)).value, released);
    replay((await send(operator, next.publish, activationKey)).value, activated);
    replay((await send(operator, planned, priceKey)).value, priced);
    assert.equal(snapshot(), completed);
    await context.test('installed_catalogue_copy_preserves_history', async () => {
      const { record } = (await send(drafts, { action: 'get', draftId, revision: 2 })).value;
      const activeHead = activated.receipt.head;
      const exact = (expectedHead: unknown) => send(operator, { action: 'exact', head: expectedHead }).then(result => result.value);
      const original = await exact(activeHead);
      const payload = record.payload;
      const presentation = { title: 'Proof notebook revised' };
      Object.assign(payload.product.sharedContent, { catalogAction: 'revise', presentation });
      payload.publication.operations = [{ op: 'set_product_presentation', productSlug: slug, presentation }];
      assert.equal((await send(drafts, save(payload, 2))).value.record.revision, 3);
      const copy = await prepare(3, activeHead);
      assert.equal((await send(operator, copy.approve)).ok, true);
      const copied = (await send(operator, copy.publish)).value.receipt;
      assert.deepEqual(copied.previousHead, activeHead);
      const amended = await exact(copied.head);
      assert.equal(amended.product.id, original.product.id);
      assert.deepEqual(amended.product.document, original.product.document);
      assert.deepEqual(amended.product.presentation.title, presentation.title);
      assert.deepEqual(amended.items, original.items);
      assert.deepEqual(await exact(activeHead), original);
      assert.deepEqual(await quote(), legacy);
      assert.deepEqual((await send(operator, { action: 'price-preview', ...prices })).value.priceSetup.current, priced.receipt.current);
    });
    await context.test('installed_catalogue_reprice', async () => {
      assert.equal(sql(`SELECT status FROM public.catalog_skus WHERE id='${variantId}'`), 'active');
      const checkout = await action('checkout.create', { cart, locale: coffee.market.defaultLocale, configuration: 'coffee',
        email: customer, country: coffee.market.country, firstName: 'Example', lastName: 'Buyer', phone: '000000000',
        line1: '1 Example Lane', city: 'Example City', postalCode: '00000', termsAccepted: true, termsRevision: coffee.legal.revision,
        quoteAcceptance: legacy.value.quoteAcceptance, expectedTotal: legacy.value.expectedTotal }, undefined, signedCustomer.cookie);
      assert.equal(checkout.data.ok, true, checkout.data.code);
      const { orderRef } = checkout.data.value;
      const paid = await action('payment.simulate', { orderRef, outcome: 'captured' }, undefined, signedCustomer.cookie);
      assert.equal(paid.data.ok, true, paid.data.code);
      sql(`UPDATE public.commerce_orders SET created_at=statement_timestamp()-interval '25 hours' WHERE id='${orderRef}'`);
      const orderSnapshot = () => JSON.parse(sql(`SELECT jsonb_build_object('total',total_amount_minor,'currency',currency_code,
        'status',status,'quote',metadata->'quoteSnapshot') FROM public.commerce_orders WHERE id='${orderRef}'`));
      const order = orderSnapshot();
      assert.equal(order.status, 'paid');
      assert.equal(order.total, legacy.value.totalMinor);
      assert.equal(order.currency, target.currency);
      assert.ok(order.quote);
      assert.deepEqual(await quote(), legacy);

      assert.equal((await action('auth.operator', { email: alternateEmail })).data.ok, true);
      const signed = await action('auth.operator', { token: await newestToken(1, alternateEmail) });
      assert.ok(signed.data.ok && signed.cookie);
      const read = async (body: unknown, key?: string) => (await action(operator, body, key, signed.cookie)).data;
      for (const [commandKey, previous] of [[releaseKey, released.receipt], [activationKey, activated.receipt]]) {
        const historical = await read({ action: 'receipt', productId, commandKey });
        assert.deepEqual(historical.value, { outcome: 'found', receipt: previous });
      }
      const pre = await read({ action: 'price-preview', ...prices });
      assert.equal(pre.value.priceSetup.inGate, true);
      const beforePrice = snapshot();
      const key = randomUUID();
      const result = await read(replacement, key);
      assert.equal(result.ok, true, result.code);
      assert.equal(result.value.outcome, 'committed');
      const { receipt } = result.value;
      assert.equal(receipt.actorId, alternate);
      assert.equal(receipt.commandKey, key);
      assert.deepEqual(receipt.previous, priced.receipt.current);
      assert.equal(receipt.current.unitPriceMinor, 22);
      const { value: readback } = await read({ action: 'price-preview', ...prices });
      assert.equal(readback.listEffective, true);
      assert.equal(readback.priceSetup.currentCount, 1);
      assert.deepEqual(readback.priceSetup.current, receipt.current);
      assert.equal(readback.priceSetup.subscription.derivedUnitPriceMinor, 20);
      assert.equal(readback.priceSetup.subscription.revisionId, policy.revisionId);
      assert.deepEqual(readback.priceSetup.readiness, pre.value.priceSetup.readiness);
      assert.equal(sql(`SELECT old.unit_price_minor,old.active,old.valid_to=new.valid_from FROM public.price_entries old
        CROSS JOIN public.price_entries new WHERE old.id='${entryId}' AND new.id='${receipt.current.entryId}'`), '11|f|t');
      const afterPrice = snapshot();
      const counts = beforePrice.split('|').map(Number);
      assert.deepEqual(afterPrice.split('|').map(Number), counts.map((count, index) => count + Number(index >= 4)));
      assert.deepEqual(orderSnapshot(), order);
      assert.deepEqual(await quote(), legacy);

      for (const amount of [22, 33]) {
        assert.equal((await send(operator, { ...replacement, unitPriceMinor: amount })).code, 'expected_state_mismatch');
        assert.equal(snapshot(), afterPrice);
      }
      assert.equal((await read({ ...replacement, unitPriceMinor: 10 })).code, 'starter_catalogue_derived_price_zero');
      assert.equal((await send(operator, replacement, key)).code, 'operator_mismatch');
      replay((await read(replacement, key)).value, result.value);
      assert.equal(snapshot(), afterPrice);
      const rolledRevisionId = randomUUID();
      sql(`BEGIN;
        UPDATE public.subscription_price_policy_revisions SET effective_to=date_trunc('milliseconds',statement_timestamp())
        WHERE id='${policy.revisionId}';
        INSERT INTO public.subscription_price_policy_revisions (id, price_list_id, region_code, currency, channel, revision_no,
          effective_from, discount_bps, rounding_quantum_minor, rounding_rule, digest)
        SELECT '${rolledRevisionId}', price_list_id, region_code, currency, channel, revision_no+1,
          effective_to, discount_bps, rounding_quantum_minor, rounding_rule,
          public.catalog_price_setup_policy_digest('${rolledRevisionId}',revision_no+1,price_list_id,region_code,currency,channel,
            effective_to,NULL,discount_bps,rounding_quantum_minor,rounding_rule)
        FROM public.subscription_price_policy_revisions WHERE id='${policy.revisionId}'; COMMIT`);
      assert.equal((await read({ action: 'price-target' })).value.policy.revisionId, rolledRevisionId);
      const blocked = await read(replacement, key);
      assert.equal(blocked.code, 'starter_catalogue_d2c_policy_required');
      assert.equal(snapshot(), afterPrice);
      const verified = (await read({ action: 'price-preview', ...prices })).value;
      assert.equal(verified.listEffective, true);
      assert.deepEqual(verified.priceSetup.current, receipt.current);
      assert.equal(verified.priceSetup.subscription.derivedUnitPriceMinor, 20);
      assert.equal(verified.priceSetup.subscription.revisionId, rolledRevisionId);
      assert.equal(snapshot(), afterPrice);
    });
    const authorized = snapshot();
    async function denied() {
      for (const body of [next.approve, next.publish, { action: 'price-preview', ...prices }, planned, replacement])
        assert.equal((await send(operator, body)).code, 'operator_required');
      assert.equal(snapshot(), authorized);
    }
    sql(`INSERT INTO public.platform_control_operators(principal_id) VALUES ('${actor}')`);
    await denied();
    function directDenied() {
      for (const expected of [{ entryId: null, unitPriceMinor: null }, expectation]) {
        const sqlCommand = canonicalCatalogPriceSetupCommand({ schemaVersion: 1, commandKey: randomUUID(), ...prices,
          unitPriceMinor: expected.entryId === null ? 11 : 22,
          mode: 'one_time', minQty: 1, amountKind: 'gross', expected });
        const fingerprint = createHash('sha256').update(sqlCommand).digest('hex');
        assert.throws(() => sql(`BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claims='{"sub":"${actor}","role":"authenticated"}';
          SELECT public.catalog_price_setup_apply('${sqlCommand}','${fingerprint}')`),
        (error: unknown) => /42501:.*catalog_price_setup_operator_required/u.test(String((error as { stderr?: string }).stderr)));
      }
    }
    directDenied();
    sql(`DELETE FROM public.platform_control_operators WHERE principal_id='${actor}';
      SELECT principal_id FROM public.platform_revoke_human_membership('${alternate}','${actor}')`);
    await denied();
    directDenied();
  } finally {
    if (!existing) {
      try { run('./lifecycle', ['down']); }
      finally { compose('down', '--volumes'); }
    }
  }
});

test('catalogue job remedies admit owned IDs and omit ambiguous renewal populations', async () => {
  const { catalogueFailedJobFilter } = await import('../host/catalogue-readiness-jobs.ts');
  const example = 'store-' + 'x'.repeat(74), tooLong = example + 'x', duplicate = 'other-store';
  const template = selectConfiguration();
  const render = (id: string, population: string) => ({ ...template, id, renewal: { ...template.renewal, population } });
  const population = 'x'.repeat(100);
  try {
    configurations[example] = render(example, population);
    configurations[tooLong] = render(tooLong, 'too-long');
    configurations.mismatch = render('different', 'different');
    const names = [`subscription-renewal:${population}`, `starter-checkout:${example}`, `starter-checkout:${tooLong}`,
      'subscription-care:mismatch', null, `subscription-renewal:${population}`, 'platform-watchdog'];
    assert.deepEqual(catalogueFailedJobFilter()(names), ['platform-watchdog', `starter-checkout:${example}`, `subscription-renewal:${population}`]);
    configurations[duplicate] = render(duplicate, population);
    assert.deepEqual(catalogueFailedJobFilter()(names), ['platform-watchdog', `starter-checkout:${example}`]);
    configurations[duplicate] = render(duplicate, population + 'x');
    assert.deepEqual(catalogueFailedJobFilter()([...names, `subscription-renewal:${population}x`]),
      ['platform-watchdog', `starter-checkout:${example}`, `subscription-renewal:${population}`]);
  } finally {
    for (const id of [example, tooLong, duplicate, 'mismatch']) delete configurations[id];
  }
});

test('readiness job close discards late acquisitions at the five-second bound', async context => {
  const { startCatalogueReadinessJobs } = await import('../host/catalogue-readiness-jobs.ts');
  const { default: pg } = await import('pg');
  type PoolClient = import('pg').PoolClient;
  let resolve!: (client: PoolClient) => void;
  const promise = new Promise<PoolClient>(done => { resolve = done; });
  const connect = context.mock.method(pg.Pool.prototype, 'connect', () => promise);
  const late = { release: context.mock.fn(), query: context.mock.fn() };
  context.mock.timers.enable({ apis: ['setTimeout', 'setImmediate', 'setInterval'] });
  const close = startCatalogueReadinessJobs('postgresql://starter_runtime@localhost/neutral_store', randomUUID());
  context.mock.timers.tick(1);
  assert.equal(connect.mock.callCount(), 1);
  context.mock.timers.tick(300_000);
  assert.equal(connect.mock.callCount(), 1, 'overlapping scheduled tick must not acquire another client');
  let closed = false;
  const closing = close().then(() => { closed = true; });
  context.mock.timers.tick(4999);
  await Promise.resolve();
  assert.equal(closed, false);
  context.mock.timers.tick(1);
  await closing;
  resolve(late as unknown as PoolClient);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(late.release.mock.calls.map(call => call.arguments), [[true]]);
  assert.equal(late.query.mock.callCount(), 0);
});

test('installed catalogue jobs isolate requests, fence heartbeat failures and drain on SIGTERM',
  { skip: !recipeApp || !catalogueProofOwner, timeout: 45_000 }, async () => {
    const app = recipeApp!;
    const { default: pg } = await import('pg');
    const { applyDemoSeed } = await import('../installation/install.ts');
    const { catalogueWatchdogPrincipalId } = await import('../host/catalogue-readiness-jobs.ts');
    const { readStarterCatalogueRules } = await import('../host/editor-catalogue.ts');
    const config = selectConfiguration('coffee'), principal = catalogueWatchdogPrincipalId(config);
    const owner = new pg.Pool({ connectionString: catalogueProofOwner });
    const url = new URL(catalogueProofOwner!);
    const password = decodeURIComponent(url.password);
    url.protocol = 'postgresql:';
    url.username = 'starter_runtime';
    url.search = '';
    const runtime = new pg.Pool({ connectionString: url.href });
    url.password = '';
    const hosts: (() => Promise<void>)[] = [];
    const durations: Record<string, number> = {};
    async function until<T>(read: () => T | Promise<T>) {
      const start = performance.now();
      while (performance.now() - start < 8000) {
        const value = await read();
        if (value) return value;
        await delay(25);
      }
      throw new Error('catalogue readiness proof timed out');
    }
    async function host(db = true) {
      const probe = createServer().listen(0, '127.0.0.1');
      await once(probe, 'listening');
      const address = probe.address();
      assert.ok(address && typeof address !== 'string');
      const { port } = address;
      await new Promise<void>(done => probe.close(() => done()));
      const base = `http://127.0.0.1:${port}`;
      const started = performance.now();
      const child = spawn(process.execPath, ['host/server.ts', '--configuration', config.id, '--port', String(port),
        ...(db ? ['--database-url', url.href] : [])],
      { cwd: app, env: { ...processEnv, PGPASSWORD: password }, stdio: ['ignore', 'pipe', 'pipe'] });
      let diagnostics = '';
      child.stderr?.on('data', bytes => { diagnostics += String(bytes); });
      const exited = once(child, 'exit');
      const close = async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      };
      hosts.push(close);
      await until(async () => {
        assert.equal(child.exitCode, null, diagnostics);
        try { return (await fetch(base + '/api/config')).ok; } catch { return false; }
      });
      durations[db ? 'listenMs' : 'previewListenMs'] = Math.round(performance.now() - started);
      return { child, exited, diagnostics: () => diagnostics, async request() {
        const sent = performance.now();
        const response = await fetch(base + '/api/actions/offer.validate', { method: 'POST',
          headers: { Origin: base, 'Content-Type': 'application/json', 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
          body: JSON.stringify({ cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
            lines: [{ sku: config.offer.products[0]!.sku, quantity: 1 }] } }) });
        durations.requestMs = Math.round(performance.now() - sent);
        const body = await response.json();
        assert.equal(body.ok, true, body.code);
        assert.equal(body.value.totalMinor, 4200);
      }, async stop() {
        const began = performance.now();
        child.kill('SIGTERM');
        const exit = await Promise.race([exited, delay(5100, [], { ref: false })]);
        assert.deepEqual(exit, [0, null]);
        return Math.round(performance.now() - began);
      } };
    }
    const watchdog = () => owner.query(`SELECT c.last_status AS status,c.active_driver AS driver,c.metadata->'promotionReady' AS ready,
      r.driver AS run_driver,r.metadata->>'invocationSource' AS source,r.error
      FROM public.platform_job_controls c LEFT JOIN public.platform_job_runs r ON r.id=c.last_run_id
      WHERE c.job_name='platform-watchdog'`).then(({ rows }) => rows[0]);
    try {
      const db = await owner.connect();
      const catalogueRules = readStarterCatalogueRules();
      assert.ok(catalogueRules);
      try { await applyDemoSeed(config, { connection: db, installRole: 'postgres', runtimeRole: 'starter_runtime',
        catalogueRules, close: async () => {} }); }
      finally { db.release(); }
      const customer = randomUUID(), stale = randomUUID(), protectedOrder = randomUUID();
      await owner.query("INSERT INTO public.clients(id,email) VALUES($1,'catalogue-sweep@example.test')", [customer]);
      for (const order of [stale, protectedOrder]) {
        const session = await owner.connect();
        try {
          await session.query('BEGIN');
          await session.query(`INSERT INTO public.commerce_orders(id,client_id,currency_code,total_amount_minor,created_at)
          VALUES($1,$2,'XTS',11400,now()-interval '1 hour')`, [order, customer]);
          await session.query(`INSERT INTO public.commerce_order_items(order_id,line_ordinal,quantity,unit_amount_minor,line_amount_minor)
          VALUES($1,1,1,11400,11400)`, [order]);
          const adjustment = (await session.query(`INSERT INTO public.commerce_order_adjustments
          (order_id,kind,scope,amount_minor,promotion_id,definition_fingerprint)
          SELECT $1,'promotion_discount','order_total',600,promotion_id,definition_fingerprint
          FROM public.commerce_promotion_definitions WHERE promotion_id='demo-bundle:coffee' RETURNING id`, [order])).rows[0].id;
          await session.query(`INSERT INTO public.commerce_promotion_claims
          (promotion_id,definition_fingerprint,adjustment_id,order_id,client_id,amount_off_minor,reserved_at,expires_at)
          SELECT promotion_id,definition_fingerprint,$1,$2,$3,600,now()-interval '1 hour',now()-interval '45 minutes'
          FROM public.commerce_promotion_definitions WHERE promotion_id='demo-bundle:coffee'`, [adjustment, order, customer]);
          await session.query('COMMIT');
        } catch (error) { await session.query('ROLLBACK'); throw error; }
        finally { session.release(); }
      }
      await owner.query(`INSERT INTO public.commerce_settlement_intents(order_id,channel_key,amount_minor,currency_code,open_idempotency_key)
        VALUES($1,'sandbox',11400,'XTS','catalogue-sweep-protected')`, [protectedOrder]);
      await owner.query('DELETE FROM public.platform_control_operators WHERE principal_id=$1', [principal]);
      const missing = await host();
      await missing.request();
      await until(() => missing.diagnostics().includes('OPENLUP_E_STARTER_CATALOGUE_WATCHDOG_PRINCIPAL_MISSING'));
      assert.equal(await watchdog(), undefined);
      const { rows } = await owner.query('SELECT public.commerce_offer_policy_v2_readiness() AS verdict');
      assert.deepEqual(rows[0].verdict.reasons, ['promotion_watchdog_not_ready']);
      assert.deepEqual((await owner.query(`SELECT o.status,c.status AS claim FROM public.commerce_orders o
        JOIN public.commerce_promotion_claims c ON c.order_id=o.id WHERE o.id=ANY($1::uuid[]) ORDER BY o.status`,
        [[stale, protectedOrder]])).rows, [{ status: 'cancelled', claim: 'released' }, { status: 'pending_payment', claim: 'reserved' }]);
      await missing.stop();

      async function replaySeed() {
        const session = await owner.connect();
        try { await applyDemoSeed(config, { connection: session, installRole: 'postgres', runtimeRole: 'starter_runtime',
          catalogueRules: catalogueRules!, close: async () => {} }); }
        finally { session.release(); }
      }
      await owner.query('INSERT INTO public.platform_control_operators(principal_id,active) VALUES($1,false)', [principal]);
      await replaySeed();
      assert.equal((await owner.query('SELECT active FROM public.platform_control_operators WHERE principal_id=$1', [principal])).rows[0]?.active, false);
      const inactive = await host();
      await until(() => inactive.diagnostics().includes('OPENLUP_E_STARTER_CATALOGUE_WATCHDOG_PRINCIPAL_INACTIVE'));
      await inactive.stop();
      await owner.query('DELETE FROM public.platform_control_operators WHERE principal_id=$1', [principal]);
      await owner.query("INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,'fixture-conflict@example.test')", [principal]);
      await replaySeed();
      assert.deepEqual((await owner.query('SELECT active FROM public.platform_control_operators WHERE principal_id=$1', [principal])).rows, []);
      const collision = await host();
      await until(() => collision.diagnostics().includes('OPENLUP_E_STARTER_CATALOGUE_WATCHDOG_PRINCIPAL_CONFLICT'));
      await collision.stop();
      await owner.query('DELETE FROM public.platform_human_principals WHERE principal_id=$1', [principal]);

      const blocked = await owner.connect();
      try {
        await blocked.query('BEGIN');
        await blocked.query("SELECT 1 FROM public.platform_job_controls WHERE job_name='promotion-claim-sweep' FOR UPDATE");
        const stuck = await host();
        await until(async () => (await owner.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
          WHERE usename='starter_runtime' AND wait_event_type='Lock' AND query LIKE '%platform_claim_job_run_v3%') AS waiting`)).rows[0]?.waiting);
        await stuck.request();
        durations.stuckClaimSigtermMs = await stuck.stop();
        assert.ok(durations.stuckClaimSigtermMs <= 5000);
      } finally { await blocked.query('ROLLBACK'); blocked.release(); }

      await owner.query('COMMENT ON DATABASE neutral_store IS NULL');
      // Only a configuration of an earlier release still starts on an unmarked database.
      const ownedConfig = join(app, 'owned/store.config.ts'), shipped = readFileSync(ownedConfig, 'utf8');
      if (!shipped.includes('demoOnly: true'))
        writeFileSync(ownedConfig, shipped.replaceAll(/^\s*mode: 'demo',\n/gmu, '').replaceAll('legal: {', 'legal: { demoOnly: true,'));
      const core = findPackageJSON('@openlup/core/catalog', import.meta.url);
      assert.ok(core);
      const guide = readFileSync(join(dirname(core), 'docs/guide/how-to/build/customize-the-starter.md'), 'utf8');
      const recipe = guide.split('## Make the store ready to publish')[1]?.match(/```sh\n([^]*?)\n```/u)?.[1];
      assert.ok(recipe);
      const installUrl = new URL(catalogueProofOwner!);
      const psql = spawnSync('bash', ['-s'], { cwd: app, input: recipe, encoding: 'utf8',
        env: { ...processEnv, PGHOST: installUrl.hostname, PGPORT: installUrl.port, PGUSER: installUrl.username,
          PGDATABASE: 'neutral_store', PGPASSWORD: decodeURIComponent(installUrl.password) } });
      assert.equal(psql.status, 0, psql.stderr);
      assert.deepEqual((await owner.query('SELECT principal_id,active FROM public.platform_control_operators')).rows, [{ principal_id: principal, active: true }]);

      await owner.query(`CREATE FUNCTION public.reject_test_heartbeat() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'fixture heartbeat failure'; END $$;
        CREATE TRIGGER reject_test_heartbeat BEFORE INSERT ON public.platform_control_operations
        FOR EACH ROW EXECUTE FUNCTION public.reject_test_heartbeat()`);
      const failed = await host();
      try {
        await until(async () => (await watchdog())?.status === 'failed');
        await until(() => failed.diagnostics().includes('OPENLUP_E_STARTER_CATALOGUE_WATCHDOG_UNAVAILABLE'));
        assert.deepEqual(await watchdog(), { status: 'failed', driver: 'scheduler', ready: null,
          run_driver: 'scheduler', source: 'starter-catalogue', error: 'starter_catalogue_job_failed' });
        assert.equal((await owner.query('SELECT count(*)::int AS count FROM public.platform_control_operations')).rows[0].count, 0);
        assert.equal(failed.diagnostics().includes('fixture heartbeat failure'), false);
      } finally {
        await failed.stop();
        await owner.query('DROP TRIGGER reject_test_heartbeat ON public.platform_control_operations; DROP FUNCTION public.reject_test_heartbeat()');
      }
      const began = performance.now();
      const restarted = await host();
      await until(async () => (await watchdog())?.ready === true);
      durations.firstPairMs = Math.round(performance.now() - began);
      assert.deepEqual(await watchdog(), { status: 'success', driver: 'scheduler', ready: true,
        run_driver: 'scheduler', source: 'starter-catalogue', error: null });
      await restarted.stop();
      const count = async () => (await owner.query('SELECT count(*)::int AS count FROM public.platform_job_runs')).rows[0].count;
      const before = await count();
      const preview = await host(false);
      await preview.stop();
      assert.equal(await count(), before);
      assert.deepEqual((await runtime.query('SELECT session_user,current_user')).rows, [{ session_user: 'starter_runtime', current_user: 'starter_runtime' }]);
      console.log(JSON.stringify({ scenario: 'installed catalogue job lifecycle', ...durations }));
    } finally {
      await Promise.all(hosts.map(close => close()));
      await Promise.all([owner.end(), runtime.end()]);
    }
  });

async function witnessFreshDatabase(app: string, scratch: string, env: NodeJS.ProcessEnv) {
  // The direct database probe runs outside lifecycle ownership. Its containers
  // and volumes must be separate from the installed application.
  const project = 'starter-init-' + randomUUID();
  const hook = join(scratch, 'hold-init.sh'), override = join(scratch, 'hold-init.json');
  writeFileSync(hook, '#!/bin/sh\nset -eu\ntouch /tmp/starter-init-ready\nwhile [ ! -e /tmp/starter-init-release ]; do sleep 0.1; done\n', { mode: 0o755 });
  writeFileSync(override, JSON.stringify({ services: { database: { volumes: [
    { type: 'bind', source: hook, target: '/docker-entrypoint-initdb.d/10-starter-hold.sh', read_only: true },
  ] } } }));
  const compose = (args: string[]) => spawnSync('docker', ['compose', '--project-name', project, '-f', 'compose.yaml', '-f', override, ...args],
    { cwd: app, env: { ...env, COMPOSE_PROJECT_NAME: project, OPENLUP_STARTER_PREFLIGHT_HANDOFF: '/dev/null', LC_ALL: 'C' }, encoding: 'utf8', timeout: 60_000 });
  const checked = (...args: string[]) => {
    const result = compose(args);
    assert.equal(result.status, 0, `Fresh PostgreSQL witness failed at ${args.slice(0, 3).join(' ')}`);
    return result.stdout.trim();
  };
  const owner = ['exec', '-T', 'database', 'psql', '-XAtw', '-U', 'postgres'];
  const sql = (text: string) => checked(...owner, '-d', 'postgres', '-c', text);
  const ready = ['exec', '-T', 'database', 'test', '-e', '/tmp/starter-init-ready'];
  try {
    checked('up', '-d', '--no-build', 'database');
    const deadline = Date.now() + 20_000;
    while (compose(ready).status !== 0 && Date.now() < deadline) await delay(100);
    checked(...ready);
    assert.equal(sql('show hba_file'), '/etc/postgresql/starter-pg-hba.conf');
    assert.equal(sql("select rolname from pg_roles where rolname='postgres'"), 'postgres');
    assert.equal(sql("select datallowconn from pg_database where datname='template1'"), 't');
    const rules = sql('select type, database, user_name, address, netmask, auth_method, options, error from pg_hba_file_rules order by line_number');
    assert.deepEqual(rules.split('\n'), [
      'local|{postgres}|{postgres}|||trust||',
      'local|{neutral_store}|{starter_install}|||trust||',
      'local|{neutral_store_incoming}|{starter_install}|||trust||',
      'local|{"/^neutral_store_before_[0-9]{8}_[0-9]{6}$"}|{starter_install}|||trust||',
      'local|{all}|{all}|||reject||',
      'host|{neutral_store}|{openlup_catalog_publication}|all||scram-sha-256||',
      'host|{neutral_store}|{starter_runtime}|all||scram-sha-256||',
      'host|{all}|{all}|all||reject||',
    ]);
    const crossDenied = compose([...owner, '-d', 'template1', '-c', 'select 1']);
    assert.notEqual(crossDenied.status, 0);
    assert.match(crossDenied.stderr, /pg_hba.conf rejects connection/u);
    const tcpHold = compose(['exec', '-T', 'database', 'pg_isready', '-h', '127.0.0.1', '-t', '1']);
    assert.equal(tcpHold.status, 2);
    assert.match(tcpHold.stdout, /no response/u);
    checked('exec', '-T', '--user', 'postgres', 'database', 'touch', '/tmp/starter-init-release');
    checked('up', '--wait', '--wait-timeout', '45', '--no-build', 'database');
    checked('exec', '-T', 'database', 'pg_isready', '-h', '127.0.0.1');
    const fallback = checked('exec', '-T', 'database', 'sh', '-c', 'cat "$PGDATA/pg_hba.conf"')
      .split('\n').filter(line => line.trim() && !line.trimStart().startsWith('#'));
    assert.ok(fallback.length >= 2 && fallback.every(line => /\breject$/u.test(line)));
    console.log('Fresh PostgreSQL temporary socket, rules, TCP transition and deny-only fallback PASS');
    const system = sql('select system_identifier from pg_control_system()');
    const db = checked('ps', '-q', 'database');
    const image = execFileSync('docker', ['inspect', '--format', '{{.Config.Image}}', db], { encoding: 'utf8' }).trim();
    checked('kill', '-s', 'KILL', 'database');
    const refused = compose(['up', '--wait', '--wait-timeout', '45', '--no-build', 'database']);
    assert.notEqual(refused.status, 0);
    assert.match(checked('logs', '--no-color', 'database'), /starter_runtime_database_lock_held/u);
    const core = findPackageJSON('@openlup/core/catalog', import.meta.url);
    assert.ok(core);
    const guide = readFileSync(join(dirname(core), 'docs/guide/how-to/build/customize-the-starter.md'), 'utf8');
    const remedy = guide.split('### Recover a stale database lock\n')[1]?.match(/```sh\n([^]*?)\n```/u)?.[1];
    assert.ok(remedy);
    const cleared = spawnSync('/bin/sh', ['-ec', remedy], { cwd: app, encoding: 'utf8',
      env: { ...env, VOLUME: project + '_database', DATABASE_IMAGE: image } });
    assert.equal(cleared.status, 0, cleared.stderr);
    checked('up', '--wait', '--wait-timeout', '45', '--no-build', 'database');
    assert.equal(sql('select system_identifier from pg_control_system()'), system);
    assert.equal(sql('select type, database, user_name, address, netmask, auth_method, options, error from pg_hba_file_rules order by line_number'), rules);
    console.log('Fresh PostgreSQL crash recovery with the stock deny-only fallback PASS');
  } finally { checked('down', '--volumes'); }
}

test('up_json_installed_starter_recipe', { skip: !recipeApp, timeout: 600_000 }, async () => {
  const app = recipeApp!;
  const origin = JSON.parse(readFileSync(join(app, '.starter-origin.json'), 'utf8'));
  assert.ok(['candidate', 'local-candidate', 'released', 'reconstructed'].includes(origin.mode ?? origin.kind));
  const preserved = JSON.parse(processEnv.OPENLUP_STARTER_CATALOGUE_RECIPE_HASHES ?? '{}');
  const assertPreserved = () => assert.deepEqual(catalogueUpgradeFixture(app), preserved, 'Adopter pack differs from the pre-upgrade fixture');
  assertPreserved();
  const context = join(app, '.context');
  mkdirSync(context, { recursive: true });
  const scratch = mkdtempSync(join(context, 'st1-recipe-'));
  const project = processEnv.OPENLUP_STARTER_CATALOGUE_RECIPE_PROJECT ?? 'st1-pr2-recipe-' + randomUUID().slice(0, 8);
  const port = processEnv.OPENLUP_STARTER_PORT || '4319';
  const env = { ...processEnv, OPENLUP_STARTER_PORT: port, COMPOSE_PROJECT_NAME: project, GIT_INDEX_FILE: join(scratch, 'index') };
  const run = (command: string, args: string[], exit = 0) => {
    const result = spawnSync(command, args, { cwd: app, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    assert.ifError(result.error);
    assert.equal(result.status, exit, result.stdout || result.stderr);
    return result.stdout;
  };
  const up = (exit = 0) => oneLine(run('./lifecycle', ['up', '--configuration', 'coffee', '--json'], exit));
  const docker = (...args: string[]) => run('docker', ['compose', '--project-name', project, ...args]);
  const ledger = () => docker('exec', '-T', 'database', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'starter_install',
    '-d', 'neutral_store', '-c', "SELECT pack_version FROM public.catalog_definition_installs WHERE pack_id='stationery' ORDER BY pack_version").trim();
  const packPath = join(app, 'owned/catalogue/pack.ts'), rules = join(app, 'owned/catalogue-rules.cjs');
  const initialPack = readFileSync(packPath), initialRules = readFileSync(rules);
  try {
    run('git', ['add', '-A']);
    run(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { starterCatalogue } from './host/editor-catalogue.ts';
      assert.throws(() => starterCatalogue().registry.resolve({ key: 'stationery:notebook', version: 1 }),
        { code: 'starter_catalogue_build_missing' });
    `]);
    run(process.execPath, ['--test', 'owned/catalogue-rules.test.cjs']);
    assert.equal(oneLine(run('npm', ['run', '--silent', 'catalogue:check:source'])).state, 'satisfied');
    run('npm', ['run', 'typecheck']);
    if (existsSync(join(app, 'host/runtime-database.ts'))) await witnessFreshDatabase(app, scratch, env);
    const heldRules = join(scratch, 'catalogue-rules.cjs');
    renameSync(rules, heldRules);
    let refused;
    try { refused = up(2); } finally { renameSync(heldRules, rules); }
    assert.equal(refused.findings[0].code, 'starter_catalogue_rules_required');
    assert.deepEqual(refused.packs, []);
    assert.equal(docker('ps', '--status', 'running', '--services').trim(), 'database');

    const readback = { id: 'stationery', version: 1, types: [{ key: 'stationery:notebook', version: 1 }], taxClasses: ['standard'] };
    const t0 = performance.now();
    assert.deepEqual(up().packs, [{ ...readback, outcome: 'installed' }]);
    const coldMs = Math.round(performance.now() - t0), warmStarted = performance.now();
    assert.deepEqual(up().packs, [{ ...readback, outcome: 'unchanged' }]);
    const warmMs = Math.round(performance.now() - warmStarted);
    assert.equal(ledger(), '1');
    const playwright = join(scratch, 'st1-recipe.playwright.mjs');
    const wsEndpoint = processEnv.OPENLUP_STARTER_CATALOGUE_RECIPE_WS_ENDPOINT;
    writeFileSync(playwright, `export default {
      testDir: '../../browser', testMatch: 'native-operator.proof.ts', workers: 1,
      use: ${JSON.stringify({ baseURL: 'http://127.0.0.1:' + port, composeProject: project, trace: 'off', screenshot: 'off', video: 'off',
        ...(wsEndpoint ? { connectOptions: { wsEndpoint } } : {}) })}
    };\n`);
    run('./node_modules/.bin/playwright', ['test', '--config', playwright, '--grep', 'installed adopter pack']);
    assertPreserved();

    writeFileSync(packPath, initialPack.toString('utf8').replaceAll('version: 1', 'version: 2'));
    writeFileSync(rules, readFileSync(rules, 'utf8') + '\n// Règles version 2\n');
    run(process.execPath, ['--test', 'owned/catalogue-rules.test.cjs']);
    assert.equal(oneLine(run('npm', ['run', '--silent', 'catalogue:check:source'])).state, 'satisfied');
    run('npm', ['run', 'typecheck']);
    assert.deepEqual(up().packs, [{ ...readback, version: 2, types: [{ key: 'stationery:notebook', version: 2 }], outcome: 'installed' }]);
    assert.equal(ledger(), '1\n2');
    const installed = JSON.parse(docker('exec', '-T', 'application', 'node', '--input-type=module', '-e', `
      import { createHash } from 'node:crypto';
      import { readStarterCatalogueRules, starterCatalogue } from './host/editor-catalogue.ts';
      const reader = starterCatalogue();
      const type = reader.registry.resolve({ key: 'stationery:notebook', version: 2 });
      console.log(JSON.stringify({ version: type.version, validator: type.validatorRef,
        rules: createHash('sha256').update(readStarterCatalogueRules()).digest('hex') }));
    `));
    const rulesDigest = createHash('sha256').update(readFileSync(rules)).digest('hex');
    assert.deepEqual(installed, { version: 2, rules: rulesDigest, validator: 'sha256:' + rulesDigest });
    const edits = run('git', ['diff', '--name-only']).trim().split('\n');
    assert.deepEqual(edits.sort(), ['owned/catalogue-rules.cjs', 'owned/catalogue/pack.ts']);
    assert.equal(run('git', ['ls-files', '--others', '--exclude-standard', 'owned/']), '');
    console.log(JSON.stringify({ scenario: 'installed Compose pack recipe', coldMs, warmMs, ledger: ledger().split('\n') }));
    run('./lifecycle', ['down']);
    docker('down', '--volumes');
    run('./lifecycle', ['up']);
    assert.equal(ledger(), '2');
  } finally {
    try {
      try { run('./lifecycle', ['down']); }
      finally { docker('down', '--volumes'); }
    } finally {
      writeFileSync(packPath, initialPack);
      writeFileSync(rules, initialRules);
      rmSync(scratch, { recursive: true });
      assertPreserved();
    }
  }
});

/** An application copy with `docker` and `npx` stubs that record every call and fail. */
function proofApplication(prefix: string, timeout = 30_000, scratch = join(root, '.context')) {
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(join(scratch, prefix));
  for (const path of ['lifecycle', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'host', 'shared', 'owned', 'installation', 'browser/storefront-proof-kit.ts', 'browser/external-gate-guard.ts'])
    cpSync(join(root, path), join(app, path), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  for (const tool of ['docker', 'npx']) writeFileSync(join(app, tool), `#!/bin/sh\nprintf "${tool}\\n" >> io\nexit 70\n`, { mode: 0o755 });
  writeFileSync(join(app, 'owned/storefront-proof.json'), JSON.stringify(shippedStorefrontProof));
  appendFileSync(join(app, 'owned/store.config.ts'), demoModeSource);
  writeFileSync(join(app, 'io'), '');
  const env = { ...processEnv, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  const invoke = (...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', ...args], { cwd: app, env, encoding: 'utf8', timeout });
  return { app, invoke, io: () => readFileSync(join(app, 'io'), 'utf8') };
}
const fourParts = /^([a-z][a-z_]+)\nPath: .+\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u;

test('operator and sign-in-code check the address first and add rosters only for the store\'s own administrator', () => {
  const { app, io } = proofApplication('operator-command-');
  try {
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { appendFileSync, readFileSync } from 'node:fs';
      import { env } from 'node:process';
      const line = process.argv.slice(2).join(' '), mode = env.OPERATOR_CASE;
      appendFileSync('io', line + '\\n');
      if (line.includes(' config ')) { process.stdout.write(JSON.stringify({ name: env.COMPOSE_PROJECT_NAME })); process.exit(0); }
      if (line.includes(' exec ') && mode === 'stopped') { process.stderr.write('service "application" is not running\\n'); process.exit(1); }
      if (line.includes('psql')) { appendFileSync('sql', readFileSync(0)); process.stdout.write(mode === 'other' ? '0\\n' : '1\\n'); }
      else if (line.includes(' ps ')) process.stdout.write(JSON.stringify({ Publishers: [{ PublishedPort: 0 }, { PublishedPort: 4987 }] }) + '\\n');
      else if (line.includes('identity.jsonl')) process.stdout.write(readFileSync('mailbox'));
    `, { mode: 0o755 });
    const later = new Date(Date.now() + 600_000).toISOString(), earlier = new Date(Date.now() - 1000).toISOString();
    const run = (mode: string, ...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', ...args], { cwd: app, encoding: 'utf8',
      env: { ...processEnv, COMPOSE_PROJECT_NAME: 'operator-command', OPERATOR_CASE: mode, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
    const refused = (code: string, mode: string, ...args: string[]) => {
      const result = run(mode, ...args);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stderr.split('\n')[0], code);
      assert.equal(result.stdout, '');
    };
    refused('starter_argument_value_required', '', 'operator');
    refused('starter_operator_email_invalid', '', 'operator', 'nobody');
    refused('starter_operator_email_invalid', '', 'operator', 'zażółć@example.test');
    refused('starter_argument_unknown', '', 'operator', 'owner@example.test', 'extra');
    assert.equal(io(), '');
    refused('starter_store_not_running', 'stopped', 'operator', 'owner@example.test');
    refused('starter_operator_exists', 'other', 'operator', 'owner@example.test');
    const ready = run('', 'operator', 'owner@example.test');
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /http:\/\/127\.0\.0\.1:4987\/\S+ and request a code for owner@example\.test/u);
    const line = (email: string, expiresAt: string, secret: object) => JSON.stringify({ email, expiresAt, ...secret }) + '\n';
    writeFileSync(join(app, 'mailbox'), line('owner@example.test', later, { code: '111111' }) + line('owner@example.test', later, { code: '222222' })
      + line('other@example.test', later, { token: 'other' }) + line('late@example.test', earlier, { code: '333333' }));
    const code = run('', 'sign-in-code', 'Owner@example.test');
    assert.equal(code.stdout, '222222\n', code.stderr);
    refused('starter_sign_in_code_missing', '', 'sign-in-code', 'late@example.test');
    refused('starter_sign_in_code_missing', '', 'sign-in-code', 'nobody@example.test');

    // Five expired codes in the last hour trigger starter_sign_in_code_rate_limited with window and storageState guidance.
    const now = Date.now();
    const expiredRecent = [50, 40, 30, 20, 11].map(minsAgo =>
      line('capped@example.test', new Date(now - (minsAgo - 10) * 60_000).toISOString(), { code: '999999' })).join('');
    // A suppressed request with no unexpired code produces enriched missing guidance.
    const suppressedOnly = JSON.stringify({ event: 'code_not_issued', actor: 'operator', email: 'suppressed@example.test', at: new Date(now - 5_000).toISOString() }) + '\n';
    // An unexpired code followed by a newer suppressed request prints the code on stdout and warns on stderr.
    const activePlusSuppressed = line('cooldown@example.test', new Date(now + 540_000).toISOString(), { code: '444444' })
      + JSON.stringify({ event: 'code_not_issued', actor: 'operator', email: 'cooldown@example.test', at: new Date(now - 5_000).toISOString() }) + '\n';
    writeFileSync(join(app, 'mailbox'), expiredRecent + suppressedOnly + activePlusSuppressed);

    const rateLimited = run('', 'sign-in-code', 'capped@example.test');
    assert.equal(rateLimited.status, 2, rateLimited.stderr);
    assert.equal(rateLimited.stderr.split('\n')[0], 'starter_sign_in_code_rate_limited');
    assert.match(rateLimited.stderr, /5 per hour/u);
    assert.match(rateLimited.stderr, /storageState/u);
    assert.equal(rateLimited.stdout, '');

    const suppressedMissing = run('', 'sign-in-code', 'suppressed@example.test');
    assert.equal(suppressedMissing.status, 2, suppressedMissing.stderr);
    assert.equal(suppressedMissing.stderr.split('\n')[0], 'starter_sign_in_code_missing');
    assert.match(suppressedMissing.stderr, /1-per-minute cooldown/u);
    assert.match(suppressedMissing.stderr, /\.\/lifecycle operator suppressed@example\.test/u);
    assert.match(suppressedMissing.stderr, /storageState/u);
    assert.equal(suppressedMissing.stdout, '');

    const activeWarn = run('', 'sign-in-code', 'cooldown@example.test');
    assert.equal(activeWarn.status, 0, activeWarn.stderr);
    assert.equal(activeWarn.stdout, '444444\n');
    assert.match(activeWarn.stderr, /Warning: a newer code request/u);
    assert.match(activeWarn.stderr, /storageState/u);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('jobs reads and releases in the installation container and passes its exit code on', () => {
  const { app, io } = proofApplication('jobs-command-'), home = realpathSync(mkdtempSync(join(tmpdir(), 'jobs-home-')));
  try {
    writeFileSync(join(app, 'docker'), '#!/bin/sh\nprintf "%s\\n" "$*" >> io\ncase "$*" in "ps "*) [ ! -e owner ] || cat owner;; *" run "*) echo answer; exit 1;; esac\n', { mode: 0o755 });
    const run = (...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', 'jobs', ...args], { cwd: app, encoding: 'utf8',
      env: { PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: home } });
    for (const [code, ...args] of [['starter_argument_value_required', 'release'], ['starter_argument_value_required', 'release', '--accept-differences'],
      ['starter_argument_unknown', '--accept-differences'], ['starter_argument_unknown', 'release', 'time', '--accept-differences']] as [string, ...string[]][]) {
      const refused = run(...args);
      assert.equal(refused.status, 2); assert.equal(refused.stderr.split('\n')[0], code); assert.match(refused.stderr, /Fix: Use `\.\/lifecycle jobs` to read/u);
    }
    assert.equal(io(), '');
    assert.equal(run().stderr.split('\n')[0], 'starter_store_not_running');
    assert.doesNotMatch(io(), / run /u);
    mkdirSync(join(app, '.context'), { recursive: true });
    writeFileSync(join(app, '.context/compose-project'), 'jobs-command\n');
    for (const args of [[], ['release', '2026-01-02T03:04:05.000Z']]) {
      const passed = run(...args);
      assert.deepEqual([passed.status, passed.stdout], [1, 'answer\n'], passed.stderr);
      assert.ok(io().endsWith(['compose --project-name jobs-command run --rm --no-deps -T installation node lifecycle.mjs jobs', ...args].join(' ') + '\n'));
    }
    const delivery = (...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', 'delivery', ...args], { cwd: app, encoding: 'utf8',
      env: { PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), HOME: home } });
    const before = io();
    assert.equal(delivery('apply', 'off', '--configuration', 'coffee').status, 2);
    assert.equal(delivery('preview', 'protect').status, 2);
    assert.equal(io(), before);
    for (const command of [[], ['preview', 'protect'], ['apply', 'protect', 'a'.repeat(64)]]) {
      const args = [...command, '--configuration', 'coffee'];
      const result = delivery(...args);
      assert.deepEqual([result.status, result.stdout], [1, 'answer\n'], result.stderr);
      assert.ok(io().endsWith(['compose --project-name jobs-command run --rm --no-deps -T installation node lifecycle.mjs delivery', ...args].join(' ') + '\n'));
    }
    // A copied directory carries the record of the original store. It neither reads nor releases the jobs there.
    const other = join(app, 'other');
    mkdirSync(other); writeFileSync(join(other, 'compose.yaml'), ''); writeFileSync(join(app, 'owner'), other + '\n'); writeFileSync(join(app, 'io'), '');
    for (const args of [[], ['release', '2026-01-02T03:04:05.000Z']]) {
      const refused = run(...args);
      assert.deepEqual([refused.status, refused.stdout, refused.stderr.split('\n')[0]], [2, '', 'starter_runtime_project_other_store']);
      assert.ok(refused.stderr.includes(other), refused.stderr);
    }
    const conflict = delivery('--configuration', 'coffee');
    assert.deepEqual([conflict.status, conflict.stdout, conflict.stderr.split('\n')[0]], [2, '', 'starter_runtime_project_other_store']);
    assert.ok(conflict.stderr.includes(other), conflict.stderr);
    assert.doesNotMatch(io(), / run /u);
  } finally { for (const path of [app, home]) rmSync(path, { recursive: true, force: true }); }
});

test('up, down, operator and sign-in-code refuse a Compose project that another store directory runs', () => {
  const { app } = proofApplication('project-owner-'), other = join(app, 'other'), home = mkdtempSync(join(realpathSync(tmpdir()), 'project-owner-home-'));
  try {
    // The stub answers for a project whose newest container carries the directory in `owner`.
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { appendFileSync, readFileSync } from 'node:fs';
      import { env } from 'node:process';
      const args = process.argv.slice(2), line = args.join(' ');
      if (args[0] === 'version' || args[1] === 'version') process.exit(0);
      appendFileSync('io', line + '\\n');
      const selected = env.COMPOSE_PROJECT_NAME ?? 'store-a';
      if (line.includes('config')) {
        // Compose refuses such a name here, but \`down --project-name\` would change it to lowercase.
        if (selected !== selected.toLowerCase()) { process.stderr.write('invalid project name'); process.exit(1); }
        process.stdout.write(JSON.stringify({ name: selected }));
      } else if (args[0] === 'ps') {
        // A container that \`docker compose run\` left behind is the newest one, unless the command leaves such containers out.
        if (!args.includes('label=com.docker.compose.oneoff=False')) process.stdout.write(readFileSync('one-off', 'utf8'));
        process.stdout.write(readFileSync('owner', 'utf8'));
      }
      else process.exit(70);
    `, { mode: 0o755 });
    const run = (args: string[], selected?: string) => {
      writeFileSync(join(app, 'io'), '');
      const result = spawnSync(process.execPath, ['lifecycle.mjs', ...args], { cwd: app, encoding: 'utf8',
        env: { HOME: home, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), ...(selected ? { COMPOSE_PROJECT_NAME: selected } : {}) } });
      const acted = readFileSync(join(app, 'io'), 'utf8').split('\n').filter(line => line && !/^ps |config/u.test(line));
      return { result, acted, refused: (result.stderr + result.stdout).includes('starter_runtime_project_other_store') };
    };
    const commands = [['up'], ['up', '--json'], ['down'], ['operator', 'owner@example.test'], ['sign-in-code', 'owner@example.test']];
    const record = join(app, '.context/compose-project');
    mkdirSync(other, { recursive: true }); writeFileSync(join(other, 'compose.yaml'), ''); writeFileSync(join(app, 'one-off'), other + '\n');
    // An exported name, the default name, and a copied directory that carries the record of the original.
    for (const [selected, recorded] of [['store-a', false], [undefined, false], ['store-a', true]] as const) for (const command of commands) {
      writeFileSync(join(app, 'owner'), other + '\n' + app + '\n');
      rmSync(record, { force: true });
      if (recorded) { mkdirSync(dirname(record), { recursive: true, mode: 0o700 }); writeFileSync(record, 'store-a\n', { mode: 0o600 }); }
      const { result, acted, refused } = run(command, selected);
      assert.equal(refused, true, `${command.join(' ')}: ${result.stderr}`);
      assert.equal(result.status, 2);
      assert.deepEqual(acted, []);
      const answer = result.stderr + result.stdout;
      assert.ok(answer.includes(other) && answer.includes('COMPOSE_PROJECT_NAME') && answer.includes('store-a'), answer);
      assert.ok(answer.includes('docker compose --project-name store-a down'), answer);
      assert.ok(answer.includes('a new name in `.env`'), answer);
      assert.equal(answer.includes('.context/compose-project'), recorded);
      assert.equal(existsSync(record), recorded);
    }
    // `jobs` works only with that record.
    writeFileSync(join(app, 'owner'), other + '\n'); writeFileSync(record, 'store-a\n', { mode: 0o600 });
    for (const command of [['jobs'], ['jobs', 'release', '2026-01-02T03:04:05.000Z']]) {
      const { result, acted, refused } = run(command);
      assert.deepEqual([refused, result.status, acted], [true, 2, []], result.stderr);
    }
    // The same directory, a project without containers, and a directory that was moved or deleted stay possible.
    for (const owner of [app + '\n' + other + '\n', join(app, '.') + '\n', '', '\n', join(app, 'gone') + '\n', '/\n']) for (const command of commands) {
      rmSync(record, { force: true });
      writeFileSync(join(app, 'owner'), owner);
      const { result, acted, refused } = run(command, 'store-a');
      assert.equal(refused, false, `${JSON.stringify(owner)} ${command.join(' ')}: ${result.stderr}`);
      assert.notDeepEqual(acted, []);
    }
    // A directory that this user cannot read is not a deleted one. The superuser can read every directory.
    rmSync(record, { force: true });
    if (process.getuid!() !== 0) {
      const closed = join(app, 'closed');
      mkdirSync(join(closed, 'store'), { recursive: true }); writeFileSync(join(closed, 'store/compose.yaml'), '');
      writeFileSync(join(app, 'owner'), join(closed, 'store') + '\n');
      chmodSync(closed, 0o000);
      try {
        for (const command of commands) {
          const { refused, acted } = run(command, 'store-a');
          assert.deepEqual([refused, acted], [true, []]);
        }
      } finally { chmodSync(closed, 0o700); }
    }
    writeFileSync(join(app, 'owner'), '');
    for (const command of commands) {
      const { result, acted } = run(command, 'Store-A');
      assert.deepEqual([result.status, acted], [2, []]);
    }
  } finally { rmSync(app, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test('up refuses a Compose override that gives the database another data volume, before any change', () => {
  const { app } = proofApplication('compose-storage-'), home = mkdtempSync(join(realpathSync(tmpdir()), 'compose-storage-home-'));
  try {
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { appendFileSync, readFileSync } from 'node:fs';
      const args = process.argv.slice(2);
      if (args[0] === 'version' || args[1] === 'version') process.exit(0);
      if (args.includes('config')) process.stdout.write(readFileSync(args.includes('-f') ? 'own.json' : 'effective.json'));
      else if (args[0] !== 'ps') { appendFileSync('io', args.join(' ') + '\\n'); process.exit(70); }
    `, { mode: 0o755 });
    const configuration = (type: string, source: string, name = 'store-a_database') => JSON.stringify({ name: 'store-a',
      services: { database: { volumes: [{ type, source, target: '/var/lib/postgresql/data' }] } }, volumes: { database: { name }, extra: { name: 'extra' } } });
    writeFileSync(join(app, 'own.json'), configuration('volume', 'database'));
    for (const [effective, observed] of [[configuration('volume', 'database', 'other-store_database'), 'other-store_database'],
      [configuration('volume', 'extra'), 'extra'], [configuration('bind', '/srv/data'), '/srv/data'], [configuration('volume', 'database'), undefined]] as const) {
      writeFileSync(join(app, 'effective.json'), effective); writeFileSync(join(app, 'io'), '');
      const result = spawnSync(process.execPath, ['lifecycle.mjs', 'up', '--json'], { cwd: app, encoding: 'utf8',
        env: { HOME: home, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
      const [finding] = JSON.parse(result.stdout).findings;
      assert.equal(finding.code === 'starter_compose_storage_unsupported', observed !== undefined, result.stderr);
      assert.equal(readFileSync(join(app, 'io'), 'utf8') === '', observed !== undefined);
      if (observed) {
        assert.ok(finding.observed.includes(observed) && finding.observed.includes('store-a_database'));
        assert.match(finding.fix, /Delete neither/u);
        assert.ok(finding.fix.includes(`in ${observed}, name it in compose.yaml`) && finding.fix.includes('in store-a_database, remove'), finding.fix);
        assert.equal(existsSync(join(app, '.context/compose-project')), false);
      }
    }
  } finally { rmSync(app, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); }
});

test('fixture proof reports unsupported platforms before running the build', () => {
  const preload = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'platform', { value: 'win32' })")}`;
  const result = spawnSync(process.execPath, ['--import', preload, 'lifecycle.mjs', 'proof', 'fixture'], { cwd: root, encoding: 'utf8' });
  assert.equal(result.status, 2, result.stderr);
  assert.equal(fourParts.exec(result.stderr)?.[1], 'starter_fixture_proof_platform_unsupported');
  assert.equal(result.stdout, '');
});

test('fixture proof refuses unknown scenarios, unknown or malformed widths, and an invalid proof file before building', () => {
  const { app, invoke, io } = proofApplication('fixture-proof-refusal-');
  try {
    writeFileSync(join(app, 'npm'), '#!/bin/sh\nprintf "npm\\n" >> io\nexit 70\n', { mode: 0o755 });
    const check = (args: string[], code: string) => {
      const result = invoke('proof', 'fixture', ...args);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(fourParts.exec(result.stderr)?.[1], code, result.stderr);
      assert.match(result.stderr, /^Recheck: Run `npm run proof:fixture`(?: again)?\.$/mu);
      assert.equal(result.stdout, '');
    };
    check(['--scenario', 'no_such_scenario'], 'starter_storefront_scenario_unknown');
    check(['--scenario', 'duplicate_submit', '--width', '321'], 'starter_fixture_proof_width_unknown');
    check(['--scenario', 'duplicate_submit', '--width', '320px'], 'starter_argument_unknown');
    writeFileSync(join(app, 'owned/storefront-proof.json'), '{');
    check([], 'storefront_proof_file_invalid');
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('the starter host source does not read process environment variables', () => {
  const environmentRead = /\b(?:process\s*\.\s*env\b|env\s*(?:\.|\[))/u;
  for (const source of ['process . env.EXAMPLE', "process . env['EXAMPLE']", 'env.EXAMPLE', "env['EXAMPLE']"])
    assert.match(source, environmentRead);
  assert.doesNotMatch(readFileSync(join(root, 'host/server.ts'), 'utf8'), environmentRead);
});

test('the starter host checks the static root and reads a private database URL file', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const { app } = proofApplication('proof-host-');
  const start = (...args: string[]) => children.run(process.execPath, ['host/server.ts', ...args], { cwd: app, env: {} });
  try {
    mkdirSync(join(app, 'client-build'));
    mkdirSync(join(app, 'client-build/index.html'));
    for (const [args, code] of [
      [['--static-root', 'missing'], 'starter_static_root_invalid'],
      [['--static-root', 'client-build'], 'starter_static_root_invalid'],
      [['--database-url-file', 'missing'], 'starter_database_url_file_unreadable'],
      [['--database-url-file', 'client-build'], 'starter_database_url_file_unreadable'],
    ] as const) {
      const result = await start(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, new RegExp(`Error: ${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: .+\\n`, 'u'));
    }

    rmSync(join(app, 'client-build/index.html'), { recursive: true });
    writeFileSync(join(app, 'client-build/index.html'), '<title>Proof client</title>');
    writeFileSync(join(app, 'client-build/runtime-url'), '');
    const exposed = await start('--static-root', 'client-build', '--database-url-file', 'client-build/runtime-url');
    assert.equal(exposed.status, 1, exposed.stderr);
    assert.match(exposed.stderr, /Error: starter_database_url_file_exposed/u);
    writeFileSync(join(app, 'runtime-url'), '  postgresql://starter_runtime@database/proof\n', { mode: 0o600 });
    // The database does not exist, so the marker check is a stub that must receive the address from the file.
    writeFileSync(join(app, 'host/demonstration-marker.ts'), `
      import assert from 'node:assert/strict';
      export async function assertStoreDatabaseUrl(connectionString) {
        assert.equal(connectionString, 'postgresql://starter_runtime@database/proof');
        process.stdout.write('marker checked\\n');
      }
    `);
    writeFileSync(join(app, 'host/native-composition.ts'), `
      import assert from 'node:assert/strict';
      export async function assertNoMountedPayment() { process.stdout.write('payment mount checked\\n'); }
      export function composeNativeBindings(connectionString) {
        assert.equal(connectionString, 'postgresql://starter_runtime@database/proof');
        process.exit(0);
      }
    `);
    const accepted = await start('--static-root', './client-build', '--database-url-file', 'runtime-url');
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /^marker checked$/mu);
    assert.match(accepted.stdout, /^payment mount checked$/mu);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('proof postgres T5 rows 1 and 9: refusals of the proof file, the scenario or the platform come before any Docker call', {
  skip: extractionSharesDependencies && 'The packed starter suite runs the subprocess witness.',
}, () => {
  const { app, invoke, io } = proofApplication('proof-refusal-');
  try {
    writeFileSync(join(app, 'owned/storefront-proof.json'), '{"formatVersion": 1, "configurations": []}');
    const broken = invoke('proof', 'postgres');
    assert.equal(broken.status, 2, broken.stderr);
    assert.match(broken.stderr, fourParts);
    assert.equal(broken.stdout, '');
    rmSync(join(app, 'owned/storefront-proof.json'));
    const unknown = invoke('proof', 'postgres', '--scenario', 'no_such_scenario');
    assert.equal(unknown.status, 2, unknown.stderr);
    assert.equal(fourParts.exec(unknown.stderr)?.[1], 'starter_storefront_scenario_unknown');
    const extra = invoke('proof', 'postgres', '--width', '1280');
    assert.equal(extra.status, 2);
    assert.equal(fourParts.exec(extra.stderr)?.[1], 'starter_argument_unknown');
    assert.match(extra.stderr, /Fix: Use \.\/lifecycle proof postgres \[--checkout\] \[--scenario <id>\] \[--database-url <url>\] \[--static-root <directory>\] \[--target-url <url>\]\./u);
    for (const flag of ['--database-url', '--static-root', '--target-url']) {
      const external = invoke('proof', 'postgres', '--checkout', flag, 'external');
      assert.equal(external.status, 2);
      assert.match(external.stderr, /local disposable sandbox/);
    }
    const invalidUrl = invoke('proof', 'postgres', '--database-url', 'not-a-database-url');
    assert.equal(invalidUrl.status, 2);
    assert.equal(fourParts.exec(invalidUrl.stderr)?.[1], 'starter_proof_database_url_invalid');
    assert.doesNotMatch(invalidUrl.stderr, /not-a-database-url/u);
    assert.equal(io(), '');
    // A platform whose page handle has no clearClientState: the runner cannot isolate the two buyers.
    // Every subpath forwards to the installed platform, except a createPageHandle without the member.
    const shim = join(app, 'node_modules/@openlup/platform');
    const installed = dirname(findPackageJSON('@openlup/platform', import.meta.url)!);
    mkdirSync(shim, { recursive: true });
    const exportsMap = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).exports as Record<string, string | { import?: string; default?: string }>;
    const forwarded: Record<string, string> = {};
    for (const [subpath, target] of Object.entries(exportsMap)) {
      const file = typeof target === 'string' ? target : target.import ?? target.default;
      if (!file || !file.endsWith('.js') || subpath.includes('*')) continue;
      const name = `./forward-${Object.keys(forwarded).length}.js`;
      forwarded[subpath] = name;
      writeFileSync(join(shim, name), `export * from ${JSON.stringify(join(installed, file))};\n`
        + (subpath === './storefront/testing' ? 'export function createPageHandle() { return {}; }\n' : ''));
    }
    writeFileSync(join(shim, 'package.json'), JSON.stringify({ name: '@openlup/platform', version: '0.0.1', type: 'module', exports: forwarded }));
    const unisolated = invoke('proof', 'postgres');
    assert.equal(unisolated.status, 1, unisolated.stderr);
    assert.equal(fourParts.exec(unisolated.stderr)?.[1], 'starter_storefront_runner_unisolated');
    assert.match(unisolated.stderr, /0\.0\.1/u);
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('a supplied database is marked, installed and served without starting a container or rebuilding the client',
  { timeout: 240_000, skip: extractionSharesDependencies && 'The packed starter suite runs the PostgreSQL witness.' }, async context => {
    const image = readFileSync(join(root, 'compose.yaml'), 'utf8').match(/^\s*image: (postgres:16@sha256:[a-f0-9]{64})$/mu)?.[1];
    assert.ok(image, 'the starter must pin its PostgreSQL image');
    if (spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore' }).status !== 0) {
      context.skip('The test fixture needs the starter\'s pinned PostgreSQL image locally.');
      return;
    }
    const { default: pg } = await import('pg');
    const { demonstrationMarker, demonstrationMarkerQuery } = await import('../host/demonstration-marker.ts');
    const { app, invoke, io } = proofApplication('proof-external-', 180_000, realpathSync(tmpdir()));
    const name = `starter-proof-test-${randomUUID()}`;
    const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30_000 }).trim();
    const logs = () => spawnSync('docker', ['logs', name], { encoding: 'utf8' }).stderr;
    const fixturePassword = 'temporary-fixture-password';
    const database = 'proof database';
    let owner: InstanceType<typeof pg.Pool> | undefined;
    try {
      const modules = join(dirname(findPackageJSON('pg', import.meta.url)!), '..');
      symlinkSync(modules, join(app, 'node_modules'), 'dir');
      docker('run', '--pull', 'never', '--detach', '--name', name, '--tmpfs', '/var/lib/postgresql/data:rw',
        '--label', 'dev.disposable=1', '--env', `POSTGRES_PASSWORD=${fixturePassword}`, '--env', `POSTGRES_DB=${database}`,
        '--publish', '127.0.0.1::5432', image, '-c', 'log_statement=all');
      const url = `postgresql://postgres:${fixturePassword}@${docker('port', name, '5432/tcp')}/${encodeURIComponent(database)}`;
      owner = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 1000 });
      let ready = false;
      for (let attempt = 0; attempt < 100 && !ready; attempt++) {
        ready = await owner.query('SELECT 1').then(() => true, () => false);
        if (!ready) await delay(100);
      }
      assert.ok(ready, 'test database did not start');
      const start = logs().length;
      const unmarked = invoke('proof', 'postgres', '--database-url', url);
      assert.equal(unmarked.status, 2, unmarked.stderr);
      assert.equal(fourParts.exec(unmarked.stderr)?.[1], 'starter_proof_database_marker_required');
      assert.deepEqual(logs().slice(start).match(/statement: .+/gu), [`statement: ${demonstrationMarkerQuery.split('\n')[0]}`]);
      assert.equal(io(), '');
      const missingBuild = invoke('proof', 'postgres', '--database-url', url, '--static-root', 'missing');
      assert.equal(missingBuild.status, 2, missingBuild.stderr);
      assert.equal(fourParts.exec(missingBuild.stderr)?.[1], 'starter_storefront_build_identity_unavailable');
      assert.equal(io(), '');

      await owner.query('CREATE TABLE public.occupied (id int)');
      const occupied = invoke('mark-disposable', '--database-url', url);
      assert.equal(occupied.status, 2, occupied.stderr);
      assert.equal(fourParts.exec(occupied.stderr)?.[1], 'starter_proof_database_occupied');
      assert.equal((await owner.query(demonstrationMarkerQuery)).rows[0].marker, null);
      await owner.query('DROP TABLE public.occupied');
      const marked = invoke('mark-disposable', '--database-url', url);
      assert.equal(marked.status, 0, marked.stderr);
      assert.equal((await owner.query(demonstrationMarkerQuery)).rows[0].marker, demonstrationMarker);
      await owner.query('CREATE TABLE public.occupied (id int)');
      const markedButOccupied = invoke('proof', 'postgres', '--database-url', url);
      assert.equal(markedButOccupied.status, 2, markedButOccupied.stderr);
      assert.equal(fourParts.exec(markedButOccupied.stderr)?.[1], 'starter_proof_database_occupied');
      assert.equal(io(), '');
      await owner.query('DROP TABLE public.occupied');

      for (const path of ['client', 'public', 'index.html', 'browser', 'playwright.database.config.ts', 'fixture-browser', 'vite.config.ts'])
        cpSync(join(root, path), join(app, path), { recursive: true });
      const vite = join(dirname(findPackageJSON('vite', import.meta.url)!), 'bin/vite.js');
      const playwright = join(dirname(findPackageJSON('@playwright/test', import.meta.url)!), 'cli.js');
      const build = spawnSync(process.execPath, [vite, 'build', '--outDir', 'prebuilt'], { cwd: app, encoding: 'utf8', timeout: 30_000 });
      assert.equal(build.status, 0, build.stderr);
      const host = join(app, 'host/server.ts');
      writeFileSync(host, `
        import { strict as witness } from 'node:assert';
        import { readFileSync as readFixture, statSync } from 'node:fs';
        import { dirname } from 'node:path';
        import { env as hostEnvironment } from 'node:process';
        const args = process.argv.slice(2);
        const urlFile = args[args.indexOf('--database-url-file') + 1];
        witness.ok(args.includes('--database-url-file') && urlFile);
        witness.equal(dirname(urlFile), process.cwd());
        witness.equal(statSync(urlFile).mode & 0o777, 0o600);
        const password = new URL(readFixture(urlFile, 'utf8').trim()).password;
        witness.ok(password.length > 0);
        witness.equal(args.includes('--database-url'), false);
        witness.equal([...args, ...Object.values(hostEnvironment)].some(value => value?.includes(password)), false);
      ` + readFileSync(host, 'utf8'));
      writeFileSync(join(app, 'check-host.mjs'), `
        import assert from 'node:assert/strict';
        import { readFileSync, appendFileSync, statSync } from 'node:fs';
        import { dirname } from 'node:path';
        import { env } from 'node:process';
        const [{ state, ownerUrlFile }] = JSON.parse(readFileSync('.context/care-browser/fixtures.json', 'utf8'));
        assert.equal(dirname(ownerUrlFile), state);
        assert.equal(statSync(state).mode & 0o777, 0o700);
        assert.equal(statSync(ownerUrlFile).mode & 0o777, 0o600);
        const password = new URL(readFileSync(ownerUrlFile, 'utf8').trim()).password;
        assert.ok(password === ${JSON.stringify(fixturePassword)}, 'the file holds the owner password');
        assert.equal(Object.values(env).some(value => value?.includes(password)), false);
        assert.equal(Object.hasOwn(env, 'OPENLUP_STOREFRONT_PROOF_OWNER_URL'), false);
        const hosts = JSON.parse(readFileSync('.context/database-ui-hosts.json', 'utf8'));
        assert.equal(hosts.length, 1);
        const page = await fetch(hosts[0].baseURL);
        assert.equal(page.status, 200);
        assert.equal(await page.text(), readFileSync('prebuilt/index.html', 'utf8'));
        appendFileSync('io', 'host\\n');
      `);
      writeFileSync(join(app, 'npx'), `#!/bin/sh\nshift 2\nprintf '%s\\n' "$1" >> io\n[ "$1" = playwright ] || exit 70\nshift\n"${process.execPath}" check-host.mjs || exit 71\nexec "${process.execPath}" "${playwright}" "$@"\n`);
      const proved = invoke('proof', 'postgres', '--database-url', url, '--static-root', 'prebuilt', '--scenario', 'decline_retry');
      assert.ifError(proved.error);
      assert.match(proved.stdout, /storefront proof phase build: 0 ms\nstorefront proof phase install: \d+ ms\nstorefront proof phase migrate: \d+ ms\nstorefront proof phase seed: \d+ ms\nstorefront proof phase run: \d+ ms\n/u);
      assert.match(proved.stdout, /client root supplied; client digest sha256:/u);
      assert.doesNotMatch(proved.stdout + proved.stderr, new RegExp(fixturePassword, 'u'));
      const fixtures = readFileSync(join(app, '.context/care-browser/fixtures.json'), 'utf8');
      assert.doesNotMatch(fixtures, /postgres(?:ql)?:\/\//u);
      assert.deepEqual(readdirSync(join(app, '.context/care-browser')), ['fixtures.json']);
      assert.equal(io(), 'playwright\nhost\n');
      assert.equal(existsSync(join(app, 'dist')), false);
      assert.equal((await owner.query(demonstrationMarkerQuery)).rows[0].marker, demonstrationMarker);
      await context.test('Chromium writes a passing verdict', browser => {
        if (proved.status === 1 && /browserType\.launch: Executable doesn't exist|MachPortRendezvousServer\.\d+: Permission denied/u.test(proved.stdout)) {
          assert.match(proved.stdout, /starter_storefront_verdict_missing/u);
          browser.skip('Chromium cannot launch in this test environment.');
          return;
        }
        assert.equal(proved.status, 0, proved.stdout + proved.stderr);
        assert.match(proved.stdout, /1 passed, 0 safety_only, 0 not_run \(declared\), 0 other/u);
      });
    } finally {
      await owner?.end();
      spawnSync('docker', ['rm', '--force', '--volumes', name], { stdio: 'ignore' });
      rmSync(app, { recursive: true, force: true });
    }
  });

test('T7 row 11: ./lifecycle browser builds with the store Vite config and skips proof-file admission with selection flags', {
  skip: extractionSharesDependencies && 'The packed starter suite runs the subprocess witness.',
}, () => {
  const { app, invoke, io } = proofApplication('proof-unread-');
  try {
    writeFileSync(join(app, 'owned/storefront-proof.json'), 'not a proof file');
    writeFileSync(join(app, 'npx'), '#!/bin/sh\nprintf "%s\\n" "$@" >> io\nexit 70\n');
    const result = invoke('browser', '--grep', 'sandbox purchase');
    // The recipe goes on to its build (the stub fails it); no proof-file refusal is printed.
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /starter_storefront_/u);
    assert.match(result.stderr, /starter_database_browser_command_failed/u);
    assert.deepEqual(io().trim().split('\n'), ['--no', '--', 'vite', 'build', '--config', join(app, 'vite.config.ts')]);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

/** A copy of the lifecycle command under .context, with `docker` and `npx` stubs that record every call. */
function originApplication() {
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(join(scratch, 'origin-'));
  for (const path of ['lifecycle', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'host/healthcheck.ts',
    'host/runtime-database.ts', 'installation/refusals.ts', 'shared/refusals.ts', 'shared/seed-physical.ts', 'shared/action-path.ts']) {
    mkdirSync(join(app, path, '..'), { recursive: true });
    cpSync(join(root, path), join(app, path));
  }
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  for (const tool of ['docker', 'npx']) writeFileSync(join(app, tool), `#!/bin/sh\nprintf "${tool}\\n" >> io\nexit 70\n`, { mode: 0o755 });
  writeFileSync(join(app, 'io'), '');
  const env = { ...processEnv, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  const record = join(app, '.starter-origin.json');
  const plant = (value: unknown) => writeFileSync(record, typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  const invoke = (...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', 'origin', ...args], { cwd: app, env, encoding: 'utf8', timeout: 30_000 });
  return { app, record, plant, invoke, io: () => readFileSync(join(app, 'io'), 'utf8') };
}
const originOutput = (starterVersion: string | null, mode: string, sourceRevision: string | null) =>
  JSON.stringify({ schemaVersion: 1, starterVersion, mode, sourceRevision, record: '.starter-origin.json' }) + '\n';
const originRefusal = /^(starter_[a-z_]+)\nObserved: .+\nCause: .+\nFix: .+\nRecheck: Run `\.\/lifecycle origin`\.\n$/u;
const originRevision = '6facc3e72441ade5813397f65ac7edbe34fd1d0f';
const releasedRecord = (mode: string, setVersion = '1.4.0') => ({ schemaVersion: 2, mode, setVersion, sourceRevision: originRevision,
  sourceRevisionVerification: 'supplied', lockfileSha256: 'a'.repeat(64), contentSha256: 'b'.repeat(64) });
function assertOriginRefused(result: { status: number | null; stdout: string; stderr: string }, code: string, io: string) {
  assert.equal(result.status, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(originRefusal.exec(result.stderr)?.[1], code, result.stderr);
  assert.equal(io, '');
}

test('origin O1 and O3: a released, reconstructed or candidate record, or schema 1 with a semver setVersion, names its starter', () => {
  const { app, plant, invoke, io } = originApplication();
  try {
    for (const mode of ['released', 'reconstructed', 'candidate']) {
      plant({ ...releasedRecord(mode, '0.43.0'), ...(mode === 'reconstructed' ? { reason: 'Earlier extractor' } : {}) });
      const result = invoke();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, originOutput('0.43.0', mode, originRevision));
      assert.equal(result.stderr, '');
    }
    plant({ schemaVersion: 1, kind: 'released', setVersion: '1.1.0', sourceRevision: originRevision });
    const legacy = invoke();
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(legacy.stdout, originOutput('1.1.0', 'released', originRevision));
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O2: a local candidate record prints a null starter version and revision', () => {
  const { app, plant, invoke, io } = originApplication();
  try {
    plant({ schemaVersion: 1, kind: 'local-candidate', setVersion: null, sourceRevision: null });
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, originOutput(null, 'local-candidate', null));
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O4: a store without the record is refused as missing', () => {
  const { app, invoke, io } = originApplication();
  try {
    const result = invoke();
    assertOriginRefused(result, 'starter_origin_missing', io());
    assert.match(result.stderr, /\nFix: .*extract\.mjs.*\.starter-origin\.json/u);
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O5: a directory, a dangling link or an unreadable record is refused as unreadable', () => {
  const { app, record, plant, invoke, io } = originApplication();
  try {
    mkdirSync(record);
    assertOriginRefused(invoke(), 'starter_origin_unreadable', io());
    rmSync(record, { recursive: true });
    symlinkSync(join(app, 'no-such-record.json'), record);
    assertOriginRefused(invoke(), 'starter_origin_unreadable', io());
    rmSync(record);
    if (process.getuid?.() !== 0) {
      plant(releasedRecord('released'));
      chmodSync(record, 0o000);
      assertOriginRefused(invoke(), 'starter_origin_unreadable', io());
      chmodSync(record, 0o644);
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O6: a record that is not JSON, not an object, or has a field of the wrong type is refused as invalid', () => {
  const { app, plant, invoke, io } = originApplication();
  try {
    const local = { schemaVersion: 1, kind: 'local-candidate', setVersion: null, sourceRevision: null };
    for (const value of ['not json', '', 'null', '[]', '"1.4.0"', '2',
      { ...releasedRecord('released'), setVersion: 140 }, { ...releasedRecord('released'), setVersion: null },
      { ...releasedRecord('released'), setVersion: '1.4' }, { ...releasedRecord('released'), mode: 'local-candidate' },
      { ...releasedRecord('released'), mode: undefined }, { ...releasedRecord('released'), sourceRevision: null },
      { ...releasedRecord('released'), sourceRevision: 'main' },
      { ...local, kind: null }, { ...local, kind: '' }, { ...local, setVersion: undefined }, { ...local, setVersion: 'latest' },
      { ...local, sourceRevision: 7 }]) {
      plant(value);
      assertOriginRefused(invoke(), 'starter_origin_invalid', io());
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O7: a record without schemaVersion 1 or 2 is refused as unsupported', () => {
  const { app, plant, invoke, io } = originApplication();
  try {
    const { schemaVersion: _, ...unversioned } = releasedRecord('released');
    for (const schemaVersion of [undefined, 0, 3, '2', null, 2.5]) {
      plant({ ...unversioned, ...(schemaVersion === undefined ? {} : { schemaVersion }) });
      assertOriginRefused(invoke(), 'starter_origin_unsupported', io());
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O8: any argument is refused with starter_argument_unknown before the record is read', () => {
  const { app, record, plant, invoke, io } = originApplication();
  try {
    plant(releasedRecord('released'));
    for (const args of [['--json'], ['extra'], ['--configuration', 'coffee'], ['']]) {
      const result = invoke(...args);
      assertOriginRefused(result, 'starter_argument_unknown', io());
      assert.match(result.stderr, /\nObserved: The lifecycle command received an unsupported option\.\n/u);
    }
    rmSync(record);
    assertOriginRefused(invoke('--json'), 'starter_argument_unknown', io());
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O9 (harm): a valid record with extra fields prints only the output fields', () => {
  const { app, plant, invoke, io } = originApplication();
  try {
    plant({ ...releasedRecord('candidate'), verificationSource: 'candidate, local digest-verified', laterField: { nested: true } });
    const result = invoke();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Object.keys(oneLine(result.stdout)), ['schemaVersion', 'starterVersion', 'mode', 'sourceRevision', 'record']);
    assert.equal(result.stdout, originOutput('1.4.0', 'candidate', originRevision));
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('origin O4 and O9 on real layouts: the source checkout has no record, and a store reads the record extraction wrote', () => {
  const env = { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  const origin = (cwd: string) => spawnSync('./lifecycle', ['origin'], { cwd, env, encoding: 'utf8', timeout: 30_000 });
  const expected = (record: Record<string, unknown>) => originOutput(record.setVersion as string | null,
    (record.schemaVersion === 2 ? record.mode : record.kind) as string, record.sourceRevision as string | null);
  if (existsSync(join(root, '.starter-origin.json'))) {
    const result = origin(root);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected(JSON.parse(readFileSync(join(root, '.starter-origin.json'), 'utf8'))));
    return;
  }
  assertOriginRefused(origin(root), 'starter_origin_missing', '');
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const target = join(mkdtempSync(join(scratch, 'origin-extract-')), 'store');
  try {
    execFileSync(process.execPath, ['extract.mjs', target], { cwd: root, stdio: 'pipe' });
    const written = JSON.parse(readFileSync(join(target, '.starter-origin.json'), 'utf8'));
    const result = origin(target);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, expected(written));
    writeFileSync(join(target, '.starter-origin.json'), JSON.stringify({ ...written, laterField: 'ignored' }));
    assert.equal(origin(target).stdout, expected(written));
  } finally { rmSync(dirname(target), { recursive: true, force: true }); }
});

test('origin refusals are listed by ./lifecycle refusals with cause, fix and recheck', () => {
  const listed = spawnSync('./lifecycle', ['refusals', '--json'], { cwd: root, encoding: 'utf8', env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
  assert.equal(listed.status, 0, listed.stderr);
  const table = oneLine(listed.stdout);
  for (const code of ['starter_origin_invalid', 'starter_origin_missing', 'starter_origin_unreadable', 'starter_origin_unsupported']) {
    const { cause, fix, recheck } = table[code] ?? {};
    assert.ok(cause && fix, code);
    assert.equal(recheck, 'Run `./lifecycle origin`.', code);
  }
});

test('lifecycle CLI UX: grouped help, jobs --json on error, 4-part operator refusals, host settings, readiness JSON and proof JSON', () => {
  const { app, invoke, io } = proofApplication('cli-ux-');
  try {
    // Grouped --help / -h / help exits 0 on stdout; unknown command exits 2 on stderr.
    for (const flag of ['--help', '-h', 'help']) {
      const h = invoke(flag);
      assert.equal(h.status, 0, h.stderr);
      assert.equal(h.stderr, '');
      for (const heading of ['Setup & Lifecycle:', 'Configuration & Settings:', 'Readiness & Proof:', 'Operations & Jobs:', 'Backup & Upgrade:']) {
        assert.ok(h.stdout.includes(heading), `${flag} missing ${heading}`);
      }
    }
    const unknownCmd = invoke('no-such-command');
    assert.equal(unknownCmd.status, 2);
    assert.equal(unknownCmd.stdout, '');
    assert.ok(unknownCmd.stderr.includes('Setup & Lifecycle:'));

    // jobs --json when stopped or given bad options emits ONE pure parseable JSON document on stdout.
    writeFileSync(join(app, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    for (const [args, code] of [[['jobs', '--json'], 'starter_store_not_running'], [['jobs', '--bogus', '--json'], 'starter_argument_unknown']] as const) {
      const res = invoke(...args);
      assert.equal(res.status, 2, res.stderr);
      assert.equal(res.stderr, '');
      const doc = oneLine(res.stdout);
      assert.equal(doc.formatVersion, 1);
      assert.equal(doc.command, 'jobs');
      assert.equal(doc.state, 'violated');
      assert.equal(doc.exitCode, 2);
      assert.equal(doc.findings[0].code, code);
    }

    // operator and sign-in-code refusals emit complete 4-part Observed / Cause / Fix / Recheck.
    for (const args of [['operator'], ['operator', 'not-an-email'], ['sign-in-code'], ['sign-in-code', 'bad']]) {
      const res = invoke(...args);
      assert.equal(res.status, 2);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u, args.join(' '));
    }

    // proof --json (bare and fixture) emits ONE pure parseable JSON refusal document on stdout.
    for (const [args, tier] of [
      [['proof', '--scenario', 'no_such_scenario', '--json'], 'postgres_sandbox'],
      [['proof', 'postgres', '--scenario', 'no_such_scenario', '--json'], 'postgres_sandbox'],
      [['proof', 'fixture', '--scenario', 'no_such_scenario', '--json'], 'fixture_preview'],
    ] as const) {
      const res = invoke(...args);
      assert.equal(res.status, 2, res.stderr);
      assert.equal(res.stderr, '');
      const doc = oneLine(res.stdout);
      assert.equal(doc.formatVersion, 1);
      assert.equal(doc.tier, tier);
      assert.equal(doc.exitCode, 2);
      assert.equal(doc.passed, null);
      assert.equal(doc.findings[0].code, 'starter_storefront_scenario_unknown');
      assert.ok(doc.nextAction?.recheck);
    }

    // readiness --json without node_modules/.bin/openlup emits ONE pure parseable JSON document on stdout (no crash).
    const noBin = invoke('readiness', '--json');
    assert.equal(noBin.status, 2, noBin.stderr);
    assert.equal(noBin.stderr, '');
    const noBinDoc = oneLine(noBin.stdout);
    assert.equal(noBinDoc.formatVersion, 1);
    assert.equal(noBinDoc.command, 'readiness');
    assert.equal(noBinDoc.status, 'unknown');
    assert.equal(noBinDoc.findings[0].code, 'starter_installed_verify_unavailable');

    // Host ./lifecycle settings and ./lifecycle readiness/verify --json against real openlup binary.
    const installedModules = join(dirname(findPackageJSON('pg', import.meta.url)!), '..');
    symlinkSync(installedModules, join(app, 'node_modules'), 'dir');
    cpSync(join(root, 'verification-input.ts'), join(app, 'verification-input.ts'));
    const sList = invoke('settings', 'list', '--json');
    assert.equal(sList.status, 0, sList.stderr);
    assert.ok(Array.isArray(oneLine(sList.stdout).entries));
    const sShow = invoke('settings', 'show', 'renewal.enabled', '--json');
    assert.equal(sShow.status, 0, sShow.stderr);
    assert.equal(oneLine(sShow.stdout).setting.key, 'renewal.enabled');
    const sCheck = invoke('settings', 'check', '--json');
    assert.equal(sCheck.status, 0, sCheck.stderr);
    assert.equal(oneLine(sCheck.stdout).state, 'checked');
    const sSpoof = invoke('settings', 'list', '--app', './evil.ts', '--json');
    assert.equal(sSpoof.status, 2);
    assert.equal(oneLine(sSpoof.stdout).findings[0].code, 'starter_argument_unknown');

    // Readiness and verify --json on an unbound-provider store emit one pure JSON document with truthful items and nonzero exit.
    mkdirSync(join(app, 'dist'), { recursive: true });
    writeFileSync(join(app, 'dist/index.html'), '<!doctype html><script type="module" src="/assets/app.js"></script>');
    appendFileSync(join(app, 'owned/store.config.ts'), '\nfor (const cfg of Object.values(configurations)) cfg.briefProviders = { payments: "card-gateway", tax: "none", email: "capture", shipping: "manual" };\n');
    for (const cmd of ['readiness', 'verify'] as const) {
      const r = invoke(cmd, '--json');
      assert.equal(r.status, 1, r.stdout || r.stderr);
      assert.equal(r.stderr, '');
      const doc = oneLine(r.stdout);
      assert.equal(doc.formatVersion, 1);
      assert.equal(doc.command, cmd);
      assert.equal(doc.mode, 'local');
      assert.equal(doc.target, 'local');
      assert.equal(doc.status, 'unsatisfied');
      assert.equal(doc.notForLive, true);
      assert.ok(doc.items.some((i: { id: string; bound: boolean; passed: boolean }) => i.id === 'provider:payments' && !i.bound && i.passed === false));
      if (doc.profileExclusions.every((e: { id: string }) => e.id !== 'subscriptions')) {
        assert.ok(doc.items.some((i: { id: string }) => i.id === 'schedule:renewals'));
      }
      assert.ok(doc.items.some((i: { id: string }) => i.id === 'worker:worker'));
      assert.ok(doc.items.some((i: { id: string }) => i.id === 'proof:storefront'));
      assert.ok(doc.nextAction?.code);
    }

    // With a recorded compose project and running background-status stub, readiness passes --no-wait and propagates running or stopped worker truth.
    mkdirSync(join(app, '.context'), { recursive: true });
    writeFileSync(join(app, '.context/compose-project'), 'cli-ux-live\n');
    const cfgId = selectConfiguration().id;
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { env } from 'node:process';
      const line = process.argv.slice(2).join(' ');
      if (line.includes('background-status') && line.includes('--no-wait')) {
        const worker = env.STUB_WORKER !== '0';
        process.stdout.write(JSON.stringify({ configuration: ${JSON.stringify(cfgId)}, worker, unconfirmed: 0, stockAvailability: {} }) + '\\n');
        process.exit(0);
      }
      process.exit(1);
    `, { mode: 0o755 });
    const probed = invoke('readiness', '--configuration', cfgId, '--json');
    assert.equal(probed.status, 1, probed.stderr);
    const probedDoc = oneLine(probed.stdout);
    assert.equal(probedDoc.command, 'readiness');
    assert.ok(probedDoc.items.some((i: { id: string; passed: boolean | null }) => i.id === 'worker:worker' && i.passed === true));

    const stoppedProbe = spawnSync(process.execPath, ['lifecycle.mjs', 'readiness', '--configuration', cfgId, '--json'], {
      cwd: app, encoding: 'utf8', timeout: 20_000,
      env: { ...processEnv, STUB_WORKER: '0', PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) },
    });
    assert.equal(stoppedProbe.status, 1, stoppedProbe.stderr);
    const stoppedDoc = oneLine(stoppedProbe.stdout);
    assert.ok(stoppedDoc.items.some((i: { id: string; passed: boolean | null }) => i.id === 'worker:worker' && i.passed === false));
    assert.ok(stoppedDoc.findings.some((f: { schedule?: { kind: string; effective: string } }) => f.schedule?.kind === 'worker' && f.schedule.effective === 'stopped'));
    assert.equal(io(), '');
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('background-status --no-wait returns immediately when worker is stopped and preserves configuration when stock query fails', () => {
  const { app } = proofApplication('bg-status-nowait-');
  try {
    mkdirSync(join(app, 'node_modules/pg'), { recursive: true });
    writeFileSync(join(app, 'node_modules/pg/package.json'), '{"name":"pg","type":"module","exports":"./index.js"}');
    writeFileSync(join(app, 'node_modules/pg/index.js'), `
      export default { Client: class {
        async connect() {} async end() {}
        async query(sql) {
          if (sql.includes('inventory_new_purchase_stock_read')) throw new Error('stock_read_unavailable');
          if (sql.includes('commerce_settings')) return { rows: [] };
          return { rows: [{ allowed: true, n: 0, yes: false }] };
        }
      } };
    `);
    const cfgId = selectConfiguration().id;
    const t0 = performance.now();
    const res = spawnSync(process.execPath, ['lifecycle.mjs', 'background-status', '--no-wait', '--configuration', cfgId], {
      cwd: app, encoding: 'utf8', timeout: 4000,
      env: { ...processEnv, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '0', DATABASE_URL: '' },
    });
    // Explicitly test without runtime credential mount by passing runtimeConnectionString override via host/runtime-database.ts.
    assert.equal(res.status, 2);
    const rtPath = join(app, 'host/runtime-database.ts');
    writeFileSync(rtPath, readFileSync(rtPath, 'utf8').replace("export function runtimeConnectionString(explicit?: string) {",
      "export function runtimeConnectionString(explicit?: string) { return explicit ?? 'postgresql://stub/neutral_store'; } function _unused(explicit?: string) {"));
    const started = performance.now();
    const fast = spawnSync(process.execPath, ['lifecycle.mjs', 'background-status', '--no-wait', '--configuration', cfgId], {
      cwd: app, encoding: 'utf8', timeout: 4000,
      env: { ...processEnv, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '0' },
    });
    const elapsedMs = performance.now() - started;
    assert.equal(fast.status, 0, fast.stderr);
    assert.ok(elapsedMs < 3500 && t0 > 0, `expected --no-wait to return immediately, took ${Math.round(elapsedMs)}ms`);
    assert.deepEqual(oneLine(fast.stdout), { worker: false, unconfirmed: 0, configuration: cfgId });

    // Omitting --configuration resolves the active running configuration recorded in .context/running-configuration.
    const configIds = Object.keys(configurations);
    if (configIds.length >= 2) {
      const secondId = configIds[1]!;
      mkdirSync(join(app, '.context'), { recursive: true });
      writeFileSync(join(app, '.context/running-configuration'), `${secondId}\n`);
      const omitted = spawnSync(process.execPath, ['lifecycle.mjs', 'background-status', '--no-wait'], {
        cwd: app, encoding: 'utf8', timeout: 4000,
        env: { ...processEnv, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '0' },
      });
      assert.equal(omitted.status, 0, omitted.stderr);
      assert.deepEqual(oneLine(omitted.stdout), { worker: false, unconfirmed: 0, configuration: secondId });
    }
  } finally { rmSync(app, { recursive: true, force: true }); }
});

test('up --operator validates before Docker, bootstraps idempotently, refuses revoked/other operator, and recovers from interrupted install lock', () => {
  const { app, io } = proofApplication('up-operator-');
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'up-operator-home-')));
  try {
    writeFileSync(join(app, 'docker'), `#!${process.execPath}
      import { appendFileSync, readFileSync } from 'node:fs';
      import { env } from 'node:process';
      const args = process.argv.slice(2), line = args.join(' ');
      if (args[0] === 'version' || args[1] === 'version') process.exit(0);
      appendFileSync('io', line + '\\n');
      if (line.includes('config --no-env-resolution')) {
        process.stdout.write(JSON.stringify({ name: 'up-operator-proj', services: { database: { volumes: [{ type: 'volume', source: 'database', target: '/var/lib/postgresql/data' }] } }, volumes: { database: { name: 'up-operator-proj_database' } } }));
      } else if (args[0] === 'ps') {
        process.stdout.write('');
      } else if (line.includes('volume inspect')) {
        process.exit(0);
      } else if (line.includes('lifecycle.mjs install')) {
        process.stdout.write('openlup-install-report:' + JSON.stringify({ formatVersion: 1, state: 'satisfied', exitCode: 0, configuration: ${JSON.stringify(selectConfiguration().id)}, packs: [], findings: [] }) + '\\n');
      } else if (line.includes('psql')) {
        appendFileSync('sql-calls', readFileSync(0, 'utf8'));
        process.stdout.write(env.OP_ROSTER_RESULT ?? '1\\n');
      } else if (line.includes('background-status')) {
        process.stdout.write(JSON.stringify({ configuration: ${JSON.stringify(selectConfiguration().id)}, worker: true, unconfirmed: 0 }) + '\\n');
      }
    `, { mode: 0o755 });
    const run = (extraEnv: Record<string, string>, ...args: string[]) => spawnSync(process.execPath, ['lifecycle.mjs', ...args], {
      cwd: app, encoding: 'utf8',
      env: { ...processEnv, HOME: home, COMPOSE_PROJECT_NAME: 'up-operator-proj', PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), ...extraEnv },
    });

    // Validation refuses before touching Docker.
    for (const [args, code] of [
      [['up', '--operator'], 'starter_argument_value_required'],
      [['up', '--operator', '--json'], 'starter_argument_value_required'],
      [['up', '--operator', 'bad-email'], 'starter_operator_email_invalid'],
      [['up', '--operator', 'a@example.test', '--operator', 'b@example.test'], 'starter_argument_duplicate'],
    ] as [string[], string][]) {
      const res = run({}, ...args);
      assert.equal(res.status, 2, res.stderr);
      assert.equal((args.includes('--json') ? oneLine(res.stdout).findings[0].code : res.stderr.split('\n')[0]), code);
    }
    assert.equal(io(), '');

    // First run + idempotent second run both succeed and invoke operator bootstrap + roster check.
    const first = run({}, 'up', '--operator', 'owner@example.test', '--json');
    assert.equal(first.status, 0, first.stderr);
    assert.equal(oneLine(first.stdout).state, 'satisfied');
    assert.match(io(), /lifecycle\.mjs operator owner@example\.test/u);
    assert.match(io(), /psql .*email=owner@example\.test/u);

    const second = run({}, 'up', '--operator', 'owner@example.test', '--json');
    assert.equal(second.status, 0, second.stderr);
    assert.equal(oneLine(second.stdout).state, 'satisfied');

    // Revoked or different operator (roster SQL returns 0) refuses with starter_operator_exists.
    const revoked = run({ OP_ROSTER_RESULT: '0\n' }, 'up', '--operator', 'revoked@example.test');
    assert.equal(revoked.status, 2);
    assert.match(revoked.stderr, /starter_operator_exists\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u);

    // Interrupted install retry in place: dead-PID lock + existing .context/compose-project recovers cleanly.
    const lockDir = join(app, '.context/.compose-operation');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, '999999-stale'), '');
    const recovered = run({}, 'up', '--operator', 'owner@example.test', '--json');
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.equal(oneLine(recovered.stdout).state, 'satisfied');
  } finally {
    rmSync(app, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('CLI readiness --json observes real application.status bindings to exit 0, respects running-configuration and keeps unreplenished stock-0 proofs refused', async t => {
  const { app, invoke } = proofApplication('cli-live-bound-');
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const installedModules = join(dirname(findPackageJSON('pg', import.meta.url)!), '..');
  symlinkSync(installedModules, join(app, 'node_modules'), 'dir');
  cpSync(join(root, 'verification-input.ts'), join(app, 'verification-input.ts'));
  mkdirSync(join(app, 'dist'), { recursive: true });
  writeFileSync(join(app, 'dist/index.html'), '<!doctype html><script type="module" src="/assets/app.js"></script>');

  const cfg = structuredClone(selectConfiguration());
  cfg.briefProviders = { payments: 'simulator', tax: cfg.purchase.taxBasis === 'tax_exclusive' ? 'local-test-table' : 'none', email: 'capture', shipping: 'manual' };
  delete cfg.publicOrigin;
  cfg.renewal.enabled = true;
  appendFileSync(join(app, 'owned/store.config.ts'), `
    for (const c of Object.values(configurations)) {
      c.briefProviders = { payments: 'simulator', tax: c.purchase.taxBasis === 'tax_exclusive' ? 'local-test-table' : 'none', email: 'capture', shipping: 'manual' };
      delete c.publicOrigin;
      c.renewal.enabled = true;
    }
  `);
  const shippedForCfg = await buildShippedProofFromConfigurations({ [cfg.id]: cfg });
  const proofFile = { ...shippedForCfg, configurations: [cfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  writeFileSync(join(app, 'owned/storefront-proof.json'), JSON.stringify(proofFile));
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const currentId = await storefrontBuildIdentity(app, { ...proofDef, configuration: cfg.id, configurations: { [cfg.id]: cfg } }, undefined, 'postgres_sandbox');
  const digest = storefrontConfigDigest([cfg], proofDef.digest);
  const declared = Object.keys(starterSandboxOutcomes);
  const applicableScenarios = storefrontScenarios.flatMap(s => storeScenario(s, cfg) ?? []);
  for (const flow of storefrontFlows) {
    for (const tier of flow.tiers) {
      for (const req of tier.scenarios) {
        const scenario = applicableScenarios.find(s => s.id === req.id);
        if (!scenario) continue;
        const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
        for (const width of tier.widths ?? [320, 1280]) {
          const runId = `cli-${tier.id}-${scenario.id}-${width}`;
          await writeStorefrontVerdict(app, {
            formatVersion: 1, scenario: scenario.id, result: req.result,
            tier: tier.id as 'fixture_preview' | 'postgres_sandbox', profile: cfg.id, channel: 'browser_ui', width,
            runId, completedAt: '2030-05-01T10:00:00.000Z', build: currentId.build,
            harness: { ...currentId.harness, catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null }, autoProgress: [], observer: tier.id === 'fixture_preview' ? 'fixture' : 'package', declaredOutcomes: expected.declared },
            control: {
              kind: scenario.control.kind,
              applied: scenario.control.kind !== 'none',
              negates: scenario.control.kind === 'other_policy' ? 'awaiting_payment' : scenario.control.negates,
              ...(scenario.control.action ? { action: scenario.control.action } : {}),
            },
            stimulus: { create: 1 },
            steps: [{ index: 0, run: 'clean', phase: 'arrange', action: null, expectedAnchor: null, observedAnchors: [], path: '/cart',
              elapsedMs: 5, commands: [], ledger: { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 } }],
            durations: { totalMs: 10, byPhase: {} },
            findings: [],
          });
          await recordStorefrontRun(app, 'cli-live-run', { runId, scenario: scenario.id, width, configuration: cfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest });
        }
      }
    }
  }

  // Start a real starter HTTP server exposing real POST /api/actions/application.status with all 6 checkout ops bound.
  const allOps = ['offer.validate', 'checkout.create', 'checkout.read', 'checkout.continuation', 'checkout.payment', 'checkout.recovery'];
  const liveBindings: ApplicationBindings = {
    actions: Object.fromEntries(allOps.map(op => [op, async () => ({ ok: true, value: {} })])) as unknown as ApplicationBindings['actions'],
    authenticate: async () => ({ customerRef: null, operatorRef: null }),
    close: async () => {},
  };
  const liveServer = createApplication(liveBindings, cfg, 0);
  await new Promise<void>(resolve => liveServer.listen(0, '127.0.0.1', resolve));
  let serverClosed = false;
  const closeServer = () => serverClosed ? Promise.resolve() : new Promise<void>(resolve => { serverClosed = true; liveServer.close(() => resolve()); });
  t.after(closeServer);
  const addr = liveServer.address();
  assert.ok(addr && typeof addr !== 'string');
  const stockAvailability = Object.fromEntries(cfg.offer.products.map(p => [p.sku, 10]));

  mkdirSync(join(app, '.context'), { recursive: true });
  writeFileSync(join(app, '.context/compose-project'), 'cli-live-bound\n');
  writeFileSync(join(app, 'docker'), `#!${process.execPath}
    const line = process.argv.slice(2).join(' ');
    if (line.includes('background-status') && line.includes('--no-wait')) {
      process.stdout.write(JSON.stringify({ configuration: ${JSON.stringify(cfg.id)}, worker: true, unconfirmed: 0, stockAvailability: ${JSON.stringify(stockAvailability)} }) + '\\n');
      process.exit(0);
    }
    if (line.includes('ps --format json application')) {
      process.stdout.write(JSON.stringify({ Publishers: [{ PublishedPort: ${addr.port} }] }) + '\\n');
      process.exit(0);
    }
    process.exit(1);
  `, { mode: 0o755 });

  // Positive control: ./lifecycle readiness --json exits 0 with status satisfied using real application.status and NO injected bindings.
  const invokeAsync = (...argv: string[]) => new Promise<{ status: number | null; stdout: string; stderr: string }>((resolveResult, reject) => {
    const child = spawn(process.execPath, ['lifecycle.mjs', ...argv], {
      cwd: app, env: { ...processEnv, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += String(chunk); });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', status => resolveResult({ status, stdout, stderr }));
  });
  const ok = await invokeAsync('readiness', '--json');
  assert.equal(ok.status, 0, ok.stdout || ok.stderr);
  assert.equal(ok.stderr, '');
  const okDoc = oneLine(ok.stdout);
  assert.equal(okDoc.command, 'readiness');
  assert.equal(okDoc.status, 'satisfied');
  assert.equal(okDoc.state, 'ready');
  assert.equal(okDoc.nextAction, null);

  // Negative control: once the real HTTP host stops, ./lifecycle readiness --json drops back to unknown (exit 2).
  await closeServer();
  const down = await invokeAsync('readiness', '--json');
  assert.equal(down.status, 2, down.stdout || down.stderr);
  const downDoc = oneLine(down.stdout);
  assert.equal(downDoc.status, 'unknown');
  assert.ok(downDoc.storefront?.flows?.some((f: { bound: { state: string } }) => f.bound.state === 'unmet'));

  // Negative controls: real fixture host, mismatched application.status configuration, and omitted configuration keep bound unmet.
  const fixtureHost = await createFixtureHost(cfg, undefined, pathToFileURL(join(app, 'owned/storefront-proof.json')));
  const fixtureServer = createApplication(undefined, cfg, 0, { dataMode: 'fixture', fixture: fixtureHost });
  await new Promise<void>(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => fixtureServer.close(() => resolve())));
  const fixtureAddr = fixtureServer.address();
  assert.ok(fixtureAddr && typeof fixtureAddr !== 'string');

  let probeBody: Record<string, unknown> = {};
  const probeServer = createHttpServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(probeBody));
  });
  await new Promise<void>(resolve => probeServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => probeServer.close(() => resolve())));
  const probeAddr = probeServer.address();
  assert.ok(probeAddr && typeof probeAddr !== 'string');

  const writeDockerProbe = (port: number) => writeFileSync(join(app, 'docker'), `#!${process.execPath}
    const line = process.argv.slice(2).join(' ');
    if (line.includes('background-status') && line.includes('--no-wait')) {
      const mismatched = line.includes('--configuration other-config');
      process.stdout.write(JSON.stringify(mismatched
        ? { configuration: ${JSON.stringify(cfg.id)}, worker: false, unconfirmed: 0 }
        : { configuration: ${JSON.stringify(cfg.id)}, worker: true, unconfirmed: 0, stockAvailability: ${JSON.stringify(stockAvailability)} }) + '\\n');
      process.exit(0);
    }
    if (line.includes('ps --format json application')) {
      process.stdout.write(JSON.stringify({ Publishers: [{ PublishedPort: ${port} }] }) + '\\n');
      process.exit(0);
    }
    process.exit(1);
  `, { mode: 0o755 });

  writeDockerProbe(fixtureAddr.port);
  const fixtureRun = await invokeAsync('readiness', '--json');
  assert.equal(fixtureRun.status, 2, fixtureRun.stdout || fixtureRun.stderr);
  assert.equal(oneLine(fixtureRun.stdout).status, 'unknown');

  const boundRows = allOps.map(operation => ({ operation, declared: true, bound: true, checked: false }));
  writeDockerProbe(probeAddr.port);
  for (const body of [
    { ok: true, value: { dataMode: 'database', configuration: 'other-config', bindings: boundRows } },
    { ok: true, value: { dataMode: 'database', bindings: boundRows } },
  ]) {
    probeBody = body;
    const badRun = await invokeAsync('readiness', '--json');
    assert.equal(badRun.status, 2, badRun.stdout || badRun.stderr);
    const badDoc = oneLine(badRun.stdout);
    assert.equal(badDoc.status, 'unknown');
    assert.ok(badDoc.storefront?.flows?.some((f: { bound: { state: string } }) => f.bound.state === 'unmet'));
  }

  // background-status respects .context/running-configuration when omitted and refuses mismatched --configuration.
  const configIds = Object.keys(configurations);
  if (configIds.length >= 2) {
    const [firstId, secondId] = configIds;
    writeFileSync(join(app, '.context/running-configuration'), `${secondId}\n`);
    const rtPath = join(app, 'host/runtime-database.ts');
    writeFileSync(rtPath, readFileSync(rtPath, 'utf8').replace('export function runtimeConnectionString(explicit?: string) {',
      "export function runtimeConnectionString(explicit?: string) { return explicit ?? 'postgresql://stub/neutral_store'; } function _unused2(explicit?: string) {"));
    const mismatch = spawnSync(process.execPath, ['lifecycle.mjs', 'background-status', '--no-wait', '--configuration', firstId!], {
      cwd: app, encoding: 'utf8', timeout: 5_000, env: { ...processEnv, OPENLUP_STARTER_RUNTIME_CREDENTIAL: '0' },
    });
    assert.equal(mismatch.status, 0, mismatch.stderr);
    assert.deepEqual(oneLine(mismatch.stdout), { worker: false, unconfirmed: 0, configuration: secondId });
  }

  // Partial-zero static stock still probes running live stock and refuses when live stock is empty.
  const zeroStock = Object.fromEntries(cfg.offer.products.map(p => [p.sku, 0]));
  const lastSku = cfg.offer.products.at(-1)!.sku;
  appendFileSync(join(app, 'owned/store.config.ts'), `
    for (const c of Object.values(configurations)) {
      if (Object.hasOwn(c.purchase.stock.quantities, ${JSON.stringify(lastSku)})) c.purchase.stock.quantities[${JSON.stringify(lastSku)}] = 0;
    }
  `);
  writeFileSync(join(app, 'docker'), `#!${process.execPath}
    const line = process.argv.slice(2).join(' ');
    if (line.includes('background-status') && line.includes('--no-wait')) {
      process.stdout.write(JSON.stringify({ configuration: ${JSON.stringify(cfg.id)}, worker: true, unconfirmed: 0, stockAvailability: ${JSON.stringify(zeroStock)} }) + '\\n');
      process.exit(0);
    }
    process.exit(1);
  `, { mode: 0o755 });
  const partialZeroRefused = invoke('proof', 'fixture', '--json');
  assert.equal(partialZeroRefused.status, 2, partialZeroRefused.stdout || partialZeroRefused.stderr);
  assert.equal(oneLine(partialZeroRefused.stdout).findings[0].code, 'starter_storefront_selection_unsellable');

  // Unreplenished all-zero store still refuses both proof fixture and proof postgres even when running with live stock 0.
  appendFileSync(join(app, 'owned/store.config.ts'), `
    for (const c of Object.values(configurations)) {
      for (const sku of Object.keys(c.purchase.stock.quantities)) c.purchase.stock.quantities[sku] = 0;
    }
  `);
  for (const proofCmd of [['proof', 'fixture', '--json'], ['proof', 'postgres', '--json']] as const) {
    const refused = invoke(...proofCmd);
    assert.equal(refused.status, 2, refused.stdout || refused.stderr);
    assert.equal(oneLine(refused.stdout).findings[0].code, 'starter_storefront_selection_unsellable');
  }
});

test('serve-demo and refusals surface OPENLUP_E_STARTER_REQUESTER_KEY_INVALID cleanly', () => {
  const refusals = spawnSync('./lifecycle', ['refusals', '--json'], { cwd: root, encoding: 'utf8', env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
  assert.equal(refusals.status, 0, refusals.stderr);
  const table = oneLine(refusals.stdout);
  assert.ok(table.OPENLUP_E_STARTER_REQUESTER_KEY_INVALID?.fix && table.OPENLUP_E_STARTER_REQUESTER_KEY_INVALID?.recheck);

  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const app = mkdtempSync(join(scratch, 'requester-key-refusal-'));
  try {
    for (const path of ['lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'host', 'shared', 'owned', 'installation'])
      cpSync(join(root, path), join(app, path), { recursive: true });
    writeFileSync(join(app, 'package.json'), '{"type":"module"}');
    writeFileSync(join(app, 'installation/install.ts'), 'export async function prepareDemonstrationQuoteKey() { return "/dev/null"; }\n');
    writeFileSync(join(app, 'host/runtime-database.ts'), `
      export const runtimeReadFailed = 'starter_runtime_credential_read_failed';
      export const runtimeAuthFailed = 'starter_runtime_database_auth_failed';
      export const runtimeMounted = () => false;
      export const runtimeConnectionString = (explicit) => explicit ?? 'postgresql://starter_runtime@database:5432/neutral_store';
      export const connectRuntime = async () => {};
      export const assertRuntimeIdentity = async () => {};
      export const mountedRuntimeLine = () => '';
      export const prepareRuntimeHandoff = () => ({ environment: {}, cleanup() {} });
      export const runtimeUrl = () => '';
    `);
    writeFileSync(join(app, 'host/server.ts'), "import { checkedRequesterKey } from './bindings.ts'; checkedRequesterKey('not-a-function');\n");
    mkdirSync(join(app, 'node_modules/pg'), { recursive: true });
    writeFileSync(join(app, 'node_modules/pg/package.json'), '{"name":"pg","type":"module","exports":"./index.js"}');
    writeFileSync(join(app, 'node_modules/pg/index.js'), 'export default { Client: class { async end() {} } };\n');
    const run = spawnSync(process.execPath, ['lifecycle.mjs', 'serve-demo', '--database-url', 'postgresql://starter_runtime@database:5432/neutral_store'],
      { cwd: app, encoding: 'utf8', timeout: 10_000 });
    assert.equal(run.status, 2, run.stderr);
    assert.equal(run.stdout, '');
    assert.ok(run.stderr.startsWith('OPENLUP_E_STARTER_REQUESTER_KEY_INVALID\nObserved: '), run.stderr);
    assert.match(run.stderr, /\nFix: .+\nRecheck: /u);
    assert.doesNotMatch(run.stderr, /starter_installation_failed|starter_demo_start_failed/u);
  } finally { rmSync(app, { recursive: true, force: true }); }
});
