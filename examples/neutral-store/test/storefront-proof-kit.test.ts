// The starter's storefront proof kit, proven without a browser or a database: the proof file and its shipped values,
// the expected result and the judgement of a verdict, the command matchers over the starter's operations, the outcome
// driver over the sandbox marker, the build identity, the verdict file and the summary text.
import { afterEach, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { env } from 'node:process';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { storefrontAnchor } from '@openlup/platform/storefront';
import { createFixtureBindings, runStorefrontScenario, serializeStorefrontVerdict, storefrontFixtureStates, storefrontScenarios,
  type PageHandle, type StorefrontAdapter, type StorefrontCommandMatcher, type StorefrontScenario } from '@openlup/platform/storefront/testing';
import { digestStorefrontFiles, parseStorefrontVerdict, storefrontFlows, storefrontSellStatus, verifyApp, type CheckoutGoal, type StorefrontVerdict } from '@openlup/platform/lifecycle';
import {
  assertRunnerIsolates, requireCommerceStep, createStarterLateAnswer, createStarterOutcomeDriver, expectedStorefrontResult, explainNotRun, fixtureOutcomes, fixtureWidths, formatStorefrontProofJson, formatStorefrontProofSummary,
  judgeStorefrontVerdict, needsPurchaseProbe, postgresProofOutcomes, readStorefrontProof, readStorefrontRunContexts, readStorefrontRunManifest, recordStorefrontRun, scenarioCommand, shippedStorefrontProof, starterSandboxOutcomes,
  starterStorefrontCommands, starterStorefrontKeyHeader, storefrontBuildIdentity, storefrontConfigDigest, storefrontProofFindings, storefrontProofReadiness, storefrontProofReport, storefrontRunnerOptions, storefrontTestTimeoutMs, verdictDirectory, writeStorefrontVerdict, type StorefrontProof,
  buildShippedProofFromConfigurations, checkoutProofFile, proofFileWithState, publishGateFlows, storeScenario, unsoldModeCart,
} from '../browser/storefront-proof-kit.ts';
import { assertFixtureMarker, writeStatesSheet } from '../browser/states-sheet.ts';
import { operations, type Operation } from '../shared/api.ts';
import { actionPath, act } from '../shared/transport.ts';
import { sandboxOutcomeAttribute } from '../shared/storefront-bindings.ts';
import { parseSelectionEntry } from '../shared/selection-entry.ts';
import { validateCart, validateCheckoutCart } from '../shared/offer.ts';
import { dispatchAction, type ApplicationBindings } from '../host/bindings.ts';
import { fixtureActions } from '../host/fixture-actions.ts';
import { createFixtureHost } from '../host/fixture-mode.ts';
import { createApplication } from '../host/server.ts';
import { minimumCart, sellsMode, set, type SubscriptionOffer } from '../shared/subscription-offer.ts';
import { pick } from '../templates/configure-box.ts';
import { routes } from '../shared/routes.ts';
import { assertConfig, type StoreConfig } from '../shared/config.ts';
import { configurations } from '../owned/store.config.ts';
import { demoStorefrontProof, selectDemoConfiguration } from './fixtures/demo-store.ts';
import { createVerificationInput } from '../verification-input.ts';
import { checksProductScreenPrice, commerceProfileToFill, observeBasePriceEvidence, readCommerceExpectations } from '../shared/commerce-expectations.ts';
import { starterSellingConditions } from '../shared/selling-conditions.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const kitPath = join(root, 'browser/storefront-proof-kit.ts');
const declared = Object.keys(starterSandboxOutcomes);
const temporary: string[] = [];
afterEach(async () => { for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true }); });

async function application(files: Record<string, string | Buffer> = {}): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'storefront-proof-kit-'));
  temporary.push(directory);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), content);
  }
  return directory;
}

type StarterRefusal = Error & { code: string; path: string; observed: string; causeText: string; fix: string; recheck: string };
async function refusalOf(run: () => Promise<unknown> | unknown): Promise<StarterRefusal> {
  try { await run(); } catch (error) { return error as StarterRefusal; }
  assert.fail('expected a refusal');
}
function assertFourParts(error: StarterRefusal, code: string): void {
  assert.equal(error.code, code, error.message);
  for (const part of ['observed', 'causeText', 'fix', 'recheck'] as const) {
    assert.equal(typeof error[part], 'string', part);
    assert.ok(error[part].trim().length > 0, `${code}: ${part} is empty`);
  }
}

test('the state sheet refuses responses without the fixture marker', async () => {
  for (const marker of [null, 'preview', 'database']) {
    const error = await refusalOf(() => assertFixtureMarker(marker));
    assertFourParts(error, 'starter_states_sheet_fixture_required');
    assert.match(error.recheck, /npm run states:sheet/u);
  }
  assert.doesNotThrow(() => assertFixtureMarker('fixture'));
});

test('the state sheet indexes both widths and exits successfully with warnings', async () => {
  const output = '.context/storefront-states';
  const unavailable = 'checkout.tax_added';
  const root = await application({ [`${output}/${unavailable}.320.png`]: 'stale capture' });
  const clientDigest = 'a'.repeat(64);
  const png = Buffer.from('capture');
  const clients = [{ name: 'managed', digest: 'b'.repeat(64) }, { name: 'owned', digest: clientDigest },
    { name: 'ownedServer', digest: 'c'.repeat(64) }];
  const exit = await writeStatesSheet(root, {
    build: { source: 'claimed', clients, packages: [], proofFile: null }, harness: { runnerVersion: '1.0.0' },
  }, async (state, width, scenario) => {
    if (state.id === unavailable) return { screenshot: null, anchors: [], warning: 'The fixture address returned HTTP 409.' };
    assert.equal(scenario?.id, state.reach === 'driven' ? 'reload_pending_attempt' : undefined);
    return { screenshot: png, anchors: width === 1280 ? ['state:declined', 'action:retry_payment', 'action:proceed_to_checkout'] : [] };
  });
  assert.equal(exit, 0);

  const json = JSON.parse(await readFile(join(root, output, 'index.json'), 'utf8'));
  const page = await readFile(join(root, output, 'index.html'), 'utf8');
  const tier = 'fixture_preview';
  const { sellStatus, readiness } = storefrontProofReadiness(tier);
  assert.deepEqual({ tier: json.tier, clientDigest: json.clientDigest, sellStatus: json.sellStatus, readiness: json.readiness },
    { tier, clientDigest, sellStatus, readiness });
  assert.deepEqual(json.clients, clients);
  for (const { name, digest } of clients) assert.ok(page.includes(name) && page.includes(digest));
  for (const value of [clientDigest, sellStatus, readiness]) assert.ok(page.includes(value));
  assert.deepEqual(json.states.map(({ id }: { id: string }) => id), storefrontFixtureStates.map(({ id }) => id));
  for (const state of json.states) {
    assert.deepEqual(state.captures.map(({ width }: { width: number }) => width), [320, 1280]);
    assert.ok(page.includes(state.id));
  }
  const missing = json.states.find(({ id }: { id: string }) => id === unavailable);
  assert.equal(missing.captures[0].screenshot, null);
  assert.match(missing.captures[0].warnings[0], /fixture address returned HTTP 409/u);
  await assert.rejects(readFile(join(root, output, `${unavailable}.320.png`)), { code: 'ENOENT' });
  const declined = json.states.find(({ id }: { id: string }) => id === 'checkout.declined');
  assert.deepEqual(declined.obligations, storefrontFixtureStates.find(({ id }) => id === declined.id)!.obligations);
  assert.deepEqual(declined.captures[1].warnings, []);
  assert.match(declined.captures[0].warnings.join('\n'), /Expected state anchor.*\n.*required fact.*\nRequired action anchor/u);
  assert.deepEqual(await readFile(join(root, output, declined.captures[0].screenshot)), png);
  assert.ok(page.includes(declined.captures[0].warnings[0]));
  const browse = json.states.find(({ id }: { id: string }) => id === 'browse.default');
  assert.deepEqual(browse.captures[0].warnings, ['Required action anchor is missing or hidden (proceed_to_checkout).']);
  assert.deepEqual(browse.captures[1].warnings, []);
});

// The shipped values as a file. Never the owned file itself: a store edits it, and this managed test must hold for
// every store. A repository-only test pins the shipped file to these values.
const shippedText = async () => JSON.stringify(shippedStorefrontProof, null, 2);
const firstConfiguration = Object.keys(configurations)[0]!;

/** Register a demo configuration for one test and return its proof file, whatever this store sells. */
function useDemoConfiguration(t: { after(fn: () => void): void }) {
  const profile = structuredClone(selectDemoConfiguration());
  const owned = configurations[profile.id];
  configurations[profile.id] = profile;
  t.after(() => { if (owned) configurations[profile.id] = owned; else delete configurations[profile.id]; });
  return { profile, proofText: JSON.stringify(demoStorefrontProof) };
}

// ---------------------------------------------------------------------------------------------------------------
// T3: proof-file states (K3)

test('K3 row 1: an absent proof file reads as the shipped values with no file digest', async () => {
  const proof = await readStorefrontProof(await application());
  assert.equal(proof.source, 'shipped');
  assert.equal(proof.digest, null);
  assert.deepEqual(proof.proofFile, shippedStorefrontProof);
  assert.equal(proof.configuration, firstConfiguration);
});

test('K3 row 2: the shipped file reads as a file with the digest of its bytes', async () => {
  const text = await shippedText();
  const proof = await readStorefrontProof(await application({ 'owned/storefront-proof.json': text }));
  assert.equal(proof.source, 'file');
  assert.deepEqual(proof.proofFile, shippedStorefrontProof);
  assert.equal(proof.digest, await digestStorefrontFiles([{ path: 'owned/storefront-proof.json', bytes: new TextEncoder().encode(text) }]));
});

test('K3 row 3: an edited valid file keeps its values', async () => {
  const edited = { ...JSON.parse(await shippedText()), widths: [390], autoProgress: ['continue_payment'] };
  edited.routes.surfaces.cart = '/basket';
  const text = JSON.stringify(edited);
  const proof = await readStorefrontProof(await application({ 'owned/storefront-proof.json': text }));
  assert.equal(proof.source, 'file');
  assert.deepEqual(proof.proofFile.widths, [390]);
  assert.deepEqual(proof.proofFile.autoProgress, ['continue_payment']);
  assert.equal(proof.proofFile.routes?.surfaces?.cart, '/basket');
  assert.equal(proof.digest, await digestStorefrontFiles([{ path: 'owned/storefront-proof.json', bytes: new TextEncoder().encode(text) }]));
});

test('K3 row 4: text that is not a JSON object refuses with the package code at the root', async () => {
  for (const text of ['', 'not json', '[]', '"text"', 'null']) {
    const error = await refusalOf(async () => readStorefrontProof(await application({ 'owned/storefront-proof.json': text })));
    assertFourParts(error, 'storefront_proof_file_invalid');
    assert.equal(error.observed, '(root)', text);
  }
});

test('K3 row 5: a schema refusal is the package refusal naming the path', async () => {
  const shipped = JSON.parse(await shippedText());
  for (const [change, path] of [
    [{ widths: [] }, 'widths'],
    [{ routes: { ...shipped.routes, surfaces: { ...shipped.routes.surfaces, cart: 'https://shop.example.test/cart' } } }, 'routes.surfaces.cart'],
    [{ buyer: { email: 'someone@example.test' } }, 'buyer.email'],
  ] as const) {
    const error = await refusalOf(async () => readStorefrontProof(await application({ 'owned/storefront-proof.json': JSON.stringify({ ...shipped, ...change }) })));
    assertFourParts(error, 'storefront_proof_file_invalid');
    assert.equal(error.observed, path);
  }
});

test('K3 row 6: another format version refuses with the package code', async () => {
  const error = await refusalOf(async () => readStorefrontProof(await application({
    'owned/storefront-proof.json': JSON.stringify({ ...JSON.parse(await shippedText()), formatVersion: 2 }) })));
  assertFourParts(error, 'storefront_proof_file_version_unsupported');
});

test('K3 row 7: more than one configuration refuses; this tier proves one', async () => {
  const ids = [firstConfiguration, `${firstConfiguration}-second`];
  const error = await refusalOf(async () => readStorefrontProof(await application({
    'owned/storefront-proof.json': JSON.stringify({ ...JSON.parse(await shippedText()), configurations: ids }) })));
  assertFourParts(error, 'starter_storefront_proof_configuration_count');
});

test('K3 row 8: an unknown configuration refuses naming it and the known ids', async () => {
  const error = await refusalOf(async () => readStorefrontProof(await application({
    'owned/storefront-proof.json': JSON.stringify({ ...JSON.parse(await shippedText()), configurations: ['x'] }) })));
  assertFourParts(error, 'starter_storefront_proof_configuration_unknown');
  assert.match(error.observed, /"x"/);
  for (const id of Object.keys(configurations)) assert.ok(`${error.observed} ${error.fix}`.includes(id), id);
});

test('K3 row 9: an adapter module refuses at this tier and is never imported', async () => {
  const directory = await application();
  const marker = join(directory, 'imported.txt');
  await writeFile(join(directory, 'adapter.mjs'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'imported');\nthrow new Error('adapter module imported');\n`);
  await mkdir(join(directory, 'owned'));
  await writeFile(join(directory, 'owned/storefront-proof.json'), JSON.stringify({ ...JSON.parse(await shippedText()), adapterModule: 'adapter.mjs' }));
  const error = await refusalOf(() => readStorefrontProof(directory));
  assertFourParts(error, 'starter_storefront_adapter_unsupported');
  await assert.rejects(stat(marker), { code: 'ENOENT' });
});

test('K3 row 10: a directory, a dangling link or an unreadable file at the path refuses', async () => {
  const directory = await application();
  await mkdir(join(directory, 'owned/storefront-proof.json'), { recursive: true });
  assertFourParts(await refusalOf(() => readStorefrontProof(directory)), 'starter_storefront_proof_file_unreadable');
  const dangling = await application();
  await mkdir(join(dangling, 'owned'));
  await symlink(join(dangling, 'owned/missing.json'), join(dangling, 'owned/storefront-proof.json'));
  assertFourParts(await refusalOf(() => readStorefrontProof(dangling)), 'starter_storefront_proof_file_unreadable');
  if (process.getuid?.() !== 0) {
    const locked = await application({ 'owned/storefront-proof.json': await shippedText() });
    await chmod(join(locked, 'owned/storefront-proof.json'), 0o000);
    assertFourParts(await refusalOf(() => readStorefrontProof(locked)), 'starter_storefront_proof_file_unreadable');
  }
});

test('K3 rows 11-13: a missing selection entry, another policy and host fields still load', async () => {
  const shipped = JSON.parse(await shippedText());
  const { one_time: _oneTime, ...selectionEntry } = shipped.routes.selectionEntry;
  for (const change of [
    { routes: { ...shipped.routes, selectionEntry } },
    { changedPayloadPolicy: 'update_in_place' },
    { host: { note: 'kept, never read' } },
  ]) {
    const text = JSON.stringify({ ...shipped, ...change });
    const proof = await readStorefrontProof(await application({ 'owned/storefront-proof.json': text }));
    assert.equal(proof.source, 'file');
    for (const [key, value] of Object.entries(change)) assert.deepEqual((proof.proofFile as Record<string, unknown>)[key], value);
    assert.match(proof.digest!, /^sha256:[0-9a-f]{64}$/);
  }
});

test('an owned surface route must agree with the client prefix and explicit proof assignment', async () => {
  const proof = JSON.parse(await shippedText());
  proof.routes.surfaces.product = '/configure';
  proof.host = { client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] } };
  const path = 'owned/storefront-proof.json';
  assertFourParts(await refusalOf(async () => readStorefrontProof(await application({ [path]: JSON.stringify(proof) }))),
    'starter_storefront_surface_client_mismatch');
  proof.host.surfaceClients = { product: 'owned' };
  const admitted = await readStorefrontProof(await application({ [path]: JSON.stringify(proof) }));
  assert.deepEqual(admitted.client?.paths, ['/configure']);
  proof.configurations = Object.keys(configurations);
  const configuration = proof.configurations.at(-1)!;
  const selected = await readStorefrontProof(await application({ [path]: JSON.stringify(proof) }), 'postgres_sandbox', configuration);
  assert.equal(selected.configuration, configuration);
  assert.deepEqual(selected.proofFile.configurations, proof.configurations);
});

// ---------------------------------------------------------------------------------------------------------------
// T1 and T1b: expected result and judgement (K1, K2, K4)

const runId = 'run-0001-abcd';
const width = 1280;
const proofDigest = 'sha256:' + 'a'.repeat(64);
const clientDigest = 'sha256:' + 'b'.repeat(64);
const proof: StorefrontProof = { source: 'file', proofFile: shippedStorefrontProof, digest: proofDigest, configuration: firstConfiguration };
const identity = {
  build: {
    source: 'claimed' as const,
    packages: [
      { name: '@openlup/core', version: '9.9.9', integrity: 'sha512-' + 'c'.repeat(86) + '==' },
      { name: '@openlup/outbox', version: '9.9.9' },
      { name: '@openlup/platform', version: '9.9.9' },
    ],
    clients: [{ name: 'managed', digest: clientDigest }],
    proofFile: proofDigest as string | null,
  },
  harness: { runnerVersion: '9.9.9' },
};

function scenario(id: string, outcomes: string[], control: StorefrontScenario['control']['kind']): StorefrontScenario {
  return {
    id, title: id, purchaseMode: 'one_time', requires: { outcomes }, budget: { creates: 2 },
    text: { stimulus: 's', safety: 's', progress: 'p', control: 'c' },
    steps: [{ kind: 'arrange' }, { kind: 'act', action: 'place_order', submitsCreate: true }],
    safety: {}, control: { kind: control, negates: control === 'none' ? null : 'awaiting_payment' },
  };
}

type Finding = StorefrontVerdict['findings'][number];
const finding = (code: string, run: Finding['run'] = 'clean', step: number | null = 1): Finding =>
  ({ code, run, step, observed: 'Observed text.', cause: 'Cause text.', fix: 'Fix text.', recheck: 'Recheck text.' });

function verdictFor(target: StorefrontScenario, result: string, findings: Finding[] = [], change: (verdict: StorefrontVerdict) => void = () => {}): StorefrontVerdict {
  const notRun = result === 'not_run';
  const verdict: StorefrontVerdict = {
    formatVersion: 1, runId, completedAt: '2026-11-27T10:00:00.000Z', scenario: target.id, tier: 'postgres_sandbox',
    profile: firstConfiguration, channel: 'browser_ui', width, result,
    control: { kind: target.control.kind, negates: target.control.negates, applied: !notRun },
    stimulus: notRun ? {} : { create: 1 },
    steps: notRun ? [] : [{ index: 0, run: 'clean', phase: 'arrange', action: null, expectedAnchor: null, observedAnchors: [], path: '/cart',
      elapsedMs: 5, commands: [], ledger: { orders: 0, payableOrders: 0, holds: 0, attempts: 0, captures: 0 } }],
    findings,
    build: structuredClone(identity.build),
    harness: { runnerVersion: '9.9.9', catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null },
      autoProgress: [], observer: 'package', declaredOutcomes: [...declared].sort() },
    durations: { totalMs: 10, byPhase: {} },
  };
  change(verdict);
  return verdict;
}
const runOf = (target: StorefrontScenario) => ({ runId, scenario: target.id, width, proof, identity });
const judge = (target: StorefrontScenario, verdict: unknown) =>
  judgeStorefrontVerdict(expectedStorefrontResult(target, declared), verdict as StorefrontVerdict, runOf(target));
const notAdmittedFindings = () => [finding('tier_unreachable', null, null)];

test('checkout evidence is opt-in and a changed amount cannot pass a retained PostgreSQL verdict', () => {
  assert.deepEqual(postgresProofOutcomes(), declared);
  assert.deepEqual(storefrontScenarios.filter(row => needsPurchaseProbe(row.id)).map(row => row.id).sort(),
    ['disclosures_and_consent', 'paid_pending_activation', 'price_changed']);
  const target = storefrontScenarios.find(row => row.id === 'price_changed')!;
  const expected = expectedStorefrontResult(target, postgresProofOutcomes(true));
  assert.equal(expected.result, 'passed');
  assert.equal(expectedStorefrontResult(target, declared).result, 'not_run');
  const verdict = verdictFor(target, 'passed', [], row => {
    row.harness.declaredOutcomes = expected.declared;
    row.control.action = 'refresh_quote';
    row.purchaseEvidence = { client: 'managed', purchaseMode: 'subscription',
      lines: [{ sku: 'FIXTURE', quantity: 1 }], currency: 'XTS', cadenceDays: 28, quotedMinor: 111,
      displayedMinor: 111, previousQuotedMinor: 100, previousDisplayedMinor: 100, consentRequired: true };
  });
  const result = () => judgeStorefrontVerdict(expected, JSON.stringify(verdict), runOf(target)).ok;
  assert.equal(result(), true);
  verdict.purchaseEvidence!.client = 'owned';
  assert.equal(result(), false);
  verdict.purchaseEvidence!.client = 'managed';
  verdict.purchaseEvidence!.quotedMinor += 1;
  assert.equal(result(), false);
  delete verdict.purchaseEvidence;
  assert.equal(result(), false);
});

async function retain(root: string, verdict: StorefrontVerdict, tag = 'retained-proof') {
  const { runId, scenario, width, tier, profile: configuration } = verdict;
  assert.ok(width !== undefined && (tier === 'fixture_preview' || tier === 'postgres_sandbox'));
  const proofTier = tier === 'fixture_preview' ? 'fixture_preview' : 'postgres_sandbox';
  await recordStorefrontRun(root, tag, { runId, scenario, width, configuration, tier: proofTier });
  return writeStorefrontVerdict(root, verdict);
}

test('verification reports database-less bindings and compares the newest workspace verdicts with the served build', async () => {
  const app = await application({
    ...Object.fromEntries(identity.build.packages.map(({ name, version }) => [`node_modules/${name}/package.json`, JSON.stringify({ version })])),
    'dist/index.html': 'first build',
    'owned/storefront-proof.json': await shippedText(),
  });
  let input = await createVerificationInput(app);
  let flow = (await verifyApp(input)).storefront!.flows[0]!;
  assert.equal(flow.bound.state, 'unmet');
  assert.ok(flow.bound.findings.some(item => item.file === 'host/purchase-composition.ts' && item.fix.includes('checkout.create')));
  assert.equal(flow.proven.state, 'not_run');
  const requirement = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const observed = input.storefront!.build!;
  const newest = verdictFor(requirement, 'passed', [], v => {
    v.width = 1280;
    v.build = { source: 'ci', packages: [...observed.packages], clients: [...observed.clients], proofFile: observed.proofFile };
  });
  const older = { ...newest, runId: 'earlier-run', result: 'failed', completedAt: '2026-01-01T00:00:00.000Z',
    upgrade: { from: '1.1.0', to: '1.2.0' }, retainedAnnotation: { source: 'upgrade rehearsal' } };
  const retainedBytes = serializeStorefrontVerdict(older);
  const retained = parseStorefrontVerdict(retainedBytes);
  assert.ok(retained.ok);
  assert.deepEqual(retained.verdict.upgrade, older.upgrade);
  assert.deepEqual(Object.getOwnPropertyDescriptor(retained.verdict, 'retainedAnnotation')?.value, older.retainedAnnotation);
  assert.equal(serializeStorefrontVerdict(retained.verdict), retainedBytes);
  await retain(app, newest);
  const retainedPath = await retain(app, older);
  await retain(app, { ...newest, width: 320, runId: 'narrow-postgres' });
  await retain(app, { ...newest, width: 320, runId: 'narrow-fixture', tier: 'fixture_preview',
    harness: { ...newest.harness, observer: 'fixture', declaredOutcomes: [...fixtureOutcomes].sort() } });
  input = await createVerificationInput(app);
  assert.equal(input.storefront!.judgedVerdicts!.length, 3);
  flow = (await verifyApp(input)).storefront!.flows[0]!;
  assert.deepEqual(flow.proven.tiers[1]!.present.map(item => [item.width, item.result]), [[1280, 'passed'], [320, 'failed']]);
  assert.ok(flow.proven.tiers[1]!.present.every(item => item.freshness === 'current' && item.workspaceClaim));
  const caught = flow.plantedDefects.filter(item => item.result === 'caught');
  assert.ok(!caught.some(item => item.tier === 'postgres_sandbox' && item.width === 320));
  assert.ok(caught.some(item => item.tier === 'fixture_preview' && item.width === 320));
  assert.ok(flow.proven.findings.some(item => item.observed.includes('postgres_sandbox')
    && item.observed.includes('320px is outside the declared starter proof')));
  assert.deepEqual(flow.proven.configurations, [firstConfiguration]);
  await writeFile(join(app, 'dist/index.html'), 'rebuilt client');
  flow = (await verifyApp(await createVerificationInput(app))).storefront!.flows[0]!;
  assert.ok(flow.proven.tiers[1]!.present.every(item => item.freshness === 'stale'));
  assert.ok(flow.proven.findings.some(item => item.observed.includes('stale') && item.recheck === 'npm run proof:postgres -- --scenario lost_response_reload'));
  assert.equal(await readFile(retainedPath, 'utf8'), retainedBytes);
});

const verificationPackages = Object.fromEntries(identity.build.packages.map(({ name, version }) =>
  [`node_modules/${name}/package.json`, JSON.stringify({ version })]));

test('verification gives a runnable recheck for a legacy fixture width outside the shipped proof', async () => {
  const app = await application({ ...verificationPackages, 'dist/index.html': 'managed build' });
  const proof = await readStorefrontProof(app, 'fixture_preview');
  const current = await storefrontBuildIdentity(app, proof);
  const target = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const row = verdictFor(target, 'passed', [], verdict => {
    Object.assign(verdict, { tier: 'fixture_preview', width: 1440, build: current.build });
  });
  await writeStorefrontVerdict(app, row);
  await recordStorefrontRun(app, 'legacy-width', { runId: row.runId, scenario: row.scenario, width: 1440, configuration: row.profile });

  const report = (await verifyApp(await createVerificationInput(app))).storefront!;
  const rejected = report.flows[0]!.proven.tiers[0]!.present.find(item => item.width === 1440)!;
  assert.equal(rejected.result, 'failed');
  assert.match(rejected.refusal!.observed, /1440px is outside the declared starter proof/u);
  assert.match(rejected.refusal!.cause, /1280, 320px/u);
  assert.match(rejected.refusal!.fix, /declared width/u);
  assert.equal(rejected.refusal!.recheck, 'Run npm run proof:fixture -- --scenario lost_response_reload, then run ./lifecycle verify.');
});

test('verification binds a complete owned matrix to independent run context', async () => {
  const declaration = { ...ownedDeclaration(), configurations: Object.keys(configurations), widths: [320, 1280] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': 'managed build',
    'owned/client/dist/index.html': 'owned build',
    'owned/storefront-proof.json': JSON.stringify(declaration),
  });
  const selected = await readStorefrontProof(app);
  const otherConfiguration = declaration.configurations.find(profile => profile !== selected.configuration);
  const wrongProfile = otherConfiguration ?? `${selected.configuration}-other`;
  const current = await storefrontBuildIdentity(app, selected);
  const owned = 'owned:' + current.build.clients.find(client => client.name === 'owned')!.digest;
  const recovery = ['lost_response_reload', 'duplicate_submit', 'lost_response_edited_payload'];
  const directory = join(app, '.context/storefront-verdicts');
  let activationPath = '';
  let targetPath = '';
  let targetRow!: StorefrontVerdict;
  let targetManifest = '';
  const missingScenario = sellsMode(configurations[selected.configuration]!, 'subscription') ? 'paid_pending_activation' : 'lost_response_reload';
  for (const tier of ['fixture_preview', 'postgres_sandbox'] as const) {
    const fixture = tier === 'fixture_preview';
    const outcomes = fixture ? fixtureOutcomes : declared;
    const ids = [...recovery, 'paid_pending_activation', ...(fixture ? [] : ['reload_pending_attempt', 'decline_retry'])];
    for (const id of ids) {
      const target = storefrontScenarios.find(item => item.id === id)!;
      const expected = expectedStorefrontResult(target, outcomes);
      for (const profile of declaration.configurations) for (const width of [320, 1280]) {
        const row = verdictFor(target, expected.result, expected.result === 'not_run' ? notAdmittedFindings() : [], verdict => {
          Object.assign(verdict, { tier, width, profile, build: current.build, runId: `${tier}-${profile}-${runId}` });
          if (expected.result !== 'not_run') {
            verdict.control.applied = target.control.kind !== 'none';
            if (target.control.action) verdict.control.action = target.control.action;
            if (target.control.kind === 'other_policy') verdict.control.negates = 'awaiting_payment';
            verdict.steps = [{ ...verdict.steps[0]!, path: ownedPath, clientBuild: owned,
              commands: [{ operation: 'create', ordinal: 0, key: { present: true, sameAs: null } }],
            } as StorefrontVerdict['steps'][number]];
            Object.assign(verdict, { checkoutCreates: [{ path: ownedPath, build: owned }] });
          }
          verdict.harness.observer = fixture ? 'fixture' : 'package';
          verdict.harness.declaredOutcomes = expected.declared;
        });
        assert.deepEqual(judgeStorefrontVerdict(expected, row, { runId: row.runId, scenario: id, width,
          proof: { ...selected, configuration: profile }, identity: current, tier }), { ok: true });
        const isTarget = fixture && id === 'lost_response_reload' && width === 1280 && profile === selected.configuration;
        const path = await retain(app, row, isTarget ? 'target-context' : 'retained-proof');
        if (isTarget) {
          targetRow = row;
          targetPath = path;
          targetManifest = join(directory, 'run-target-context.json');
        }
        if (fixture && id === missingScenario && width === 320 && profile === selected.configuration) activationPath = path;
      }
    }
  }
  const verify = async () => (await verifyApp(await createVerificationInput(app))).storefront!;
  const report = await verify();
  const flow = report.flows[0]!;
  assert.equal(flow.proven.state, 'met');
  assert.equal(report.sellStatus.capabilities.find(row => row.id === 'purchase_continuation')?.proof, 'proven');
  assert.deepEqual(flow.proven.configurations, declaration.configurations);
  assert.match(flow.proven.gaps?.[0]?.cause ?? '', /activation_pending/u);
  assert.ok(flow.proven.tiers[1]!.present.some(row => row.scenario === 'paid_pending_activation' && row.result === 'not_run' && !row.refusal));
  assert.ok(!flow.plantedDefects.some(row => row.scenario === 'paid_pending_activation' && row.tier === 'postgres_sandbox'));
  assert.ok(flow.proven.tiers.every(tier => tier.present.some(row => row.scenario === 'duplicate_submit' && row.result === 'safety_only' && !row.refusal)));

  const original = await readFile(targetPath);
  const manifest = await readFile(targetManifest);
  const context = JSON.parse(manifest.toString());
  const duplicateRecords = [
    { entry: context, profiles: [targetRow.profile] },
    { entry: { ...context, tier: undefined }, profiles: [targetRow.profile] },
  ];
  if (otherConfiguration) {
    duplicateRecords.push({ entry: { ...context, configuration: otherConfiguration }, profiles: [targetRow.profile, otherConfiguration] });
  }
  async function refused(cause: RegExp, result = 'failed', label?: string, profiles = [targetRow.profile]) {
    const { flows: [flow], sellStatus } = await verify();
    assert.equal(flow!.proven.tiers[0]!.state, 'unmet');
    assert.equal(flow!.proven.tiers[1]!.state, 'met');
    assert.equal(sellStatus.capabilities.find(row => row.id === 'purchase_continuation')?.proof, 'unmet');
    const changed = flow!.proven.tiers[0]!.present.filter(row => row.refusal);
    assert.deepEqual(changed.map(row => row.profile).sort(), [...profiles].sort());
    for (const row of changed) {
      assert.deepEqual([row.scenario, row.tier, row.channel, row.width, row.freshness, row.result],
        [targetRow.scenario, targetRow.tier, targetRow.channel, targetRow.width, 'current', result]);
      assert.match(row.refusal!.cause, cause, label);
      assert.match(row.refusal!.recheck, /proof:fixture.*lost_response_reload.*1280/u);
    }
    return changed[0]!.refusal!.observed;
  }
  for (const [label, change, reason, result] of [
    ['profile', { profile: wrongProfile }, /profile_mismatch/u],
    ['tier', { tier: 'postgres_sandbox' }, /tier_mismatch/u],
    ['run id', { runId: 'altered-run' }, /run_id_mismatch/u],
    ['scenario', { scenario: 'decline_retry' }, /scenario_mismatch/u],
    ['width', { width: 320 }, /width_mismatch/u],
    ['channel', { channel: 'agent_protocol' }, /channel_mismatch/u],
    ['observer', { harness: { ...targetRow.harness, observer: 'package' } }, /observer_mismatch/u],
    ['ownership', { checkoutCreates: [] }, /checkout_client_mismatch/u],
    ['harness', { harness: { ...targetRow.harness, runnerVersion: '1.0.0' } }, /runner_version_mismatch/u],
    ['failed result', { result: 'failed' }, /result_unexpected/u],
    ['vacuous result', { result: 'vacuous' }, /result_unexpected/u, 'vacuous'],
    ['unknown result', { result: 'future_result' }, /result_unexpected/u, 'future_result'],
    ['control', { control: { ...targetRow.control, applied: false } }, /control_not_applied/u],
  ] as const) {
    await writeFile(targetPath, JSON.stringify({ ...targetRow, ...change }));
    await refused(reason, result, label);
  }
  await writeFile(targetPath, original);
  {
    const newer = { ...targetRow, runId: 'newer-ambiguous', profile: wrongProfile, completedAt: '2027-01-01T00:00:00.000Z' };
    const newerPath = await writeStorefrontVerdict(app, newer);
    const record = { ...context, runId: newer.runId };
    for (const { entry, profiles } of duplicateRecords) {
      const other = { ...entry, runId: newer.runId };
      await writeFile(targetManifest, [manifest.toString().trimEnd(), JSON.stringify(record), JSON.stringify(other)].join('\n'));
      const observed = await refused(/More than one manifest record/u, 'failed', 'newest ambiguous run', profiles);
      assert.ok(observed.includes(basename(newerPath)));
    }
    await rm(newerPath);
    await writeFile(targetManifest, manifest);
  }
  {
    await rm(targetManifest);
    await refused(/No readable manifest/u);
    for (const name of ['tier', 'configuration']) {
      const old = { ...context };
      delete old[name];
      await writeFile(targetManifest, JSON.stringify(old));
      await refused(/explicit valid configuration and tier/u);
    }
    await writeFile(targetManifest, manifest.toString() + '{');
    await refused(/No readable manifest/u);
    await writeFile(targetManifest, JSON.stringify({ ...targetRow, completedAt: '2027-01-01T00:00:00.000Z' }));
    const observed = await refused(/explicit valid configuration and tier/u);
    assert.ok(observed.includes(basename(targetPath)));
    await writeFile(targetManifest, manifest);
    const duplicatePath = join(directory, 'run-other-context.json');
    for (const { entry, profiles } of duplicateRecords) {
      await writeFile(duplicatePath, JSON.stringify(entry));
      await refused(/More than one manifest record/u, 'failed', undefined, profiles);
    }
    await rm(duplicatePath);
  }
  {
    await writeFile(targetPath, '{"formatVersion":2}');
    const rejected = (await verify()).flows[0]!;
    assert.equal(rejected.proven.tiers[0]!.state, 'unmet');
    assert.equal(rejected.proven.tiers[0]!.present.length, flow.proven.tiers[0]!.present.length - 1);
    assert.ok(rejected.proven.findings.some(item => item.observed.includes('no verdict') && item.observed.includes('lost_response_reload')));
    await writeFile(targetPath, original);
  }
  {
    const build = targetRow.build;
    for (const [label, change, reason] of [
      ['version', { packages: build.packages.map((pkg, index) => index ? pkg : { ...pkg, version: '0.0.0' }) }, /packages_mismatch/u],
      ['integrity', { packages: build.packages.map((pkg, index) => index ? pkg : { ...pkg, integrity: 'sha512-AAAA' }) }, /packages_mismatch/u],
      ['managed', { clients: build.clients.map(client => client.name === 'managed' ? { ...client, digest: clientDigest } : client) }, /clients_mismatch/u],
      ['owned', { clients: build.clients.map(client => client.name === 'owned' ? { ...client, digest: clientDigest } : client) }, /clients_mismatch/u],
      ['proof file', { proofFile: proofDigest }, /proof_file_mismatch/u],
    ] as const) {
      await writeFile(targetPath, JSON.stringify({ ...targetRow, build: { ...build, ...change } }));
      const flow = (await verify()).flows[0]!;
      const stale = flow.proven.tiers[0]!.present.filter(row => row.freshness === 'stale');
      assert.equal(flow.proven.state, 'unmet', label);
      assert.equal(stale.length, 1, label);
      assert.match(stale[0]!.refusal?.cause ?? '', reason, label);
    }
    await writeFile(targetPath, original);
    const input = await createVerificationInput(app);
    for (const name of ['packages', 'clients'] as const) {
      const observed = { ...input.storefront!, build: { ...input.storefront!.build!, [name]: [] } };
      const report = (await verifyApp({ ...input, storefront: observed })).storefront!;
      const flow = report.flows[0]!;
      assert.equal(flow.proven.state, 'unmet');
      assert.equal(report.sellStatus.capabilities.find(row => row.id === 'purchase_continuation')?.proof, 'unmet');
      assert.ok(flow.proven.findings.some(item => item.observed.includes('build identity unavailable')));
      assert.equal(flow.plantedDefects.length, 0);
    }
  }
  await rm(activationPath);
  const missing = await verify();
  assert.equal(missing.flows[0]!.proven.tiers[0]!.state, 'unmet');
  assert.equal(missing.flows[0]!.proven.tiers[1]!.state, 'met');
  assert.equal(missing.sellStatus.capabilities.find(row => row.id === 'purchase_continuation')?.proof, 'unmet');
  assert.ok(missing.flows[0]!.proven.findings.some(item => item.observed.includes(missingScenario)
    && item.recheck === `npm run proof:fixture -- --scenario ${missingScenario} --width 320`));
});

test('verification displays a judge refusal as failed for the affected proof slot only', async t => {
  const app = await application({
    ...verificationPackages,
    'dist/index.html': 'managed build',
    'owned/storefront-proof.json': await shippedText(),
  });
  const selected = await readStorefrontProof(app);
  const current = await storefrontBuildIdentity(app, selected);
  const target = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const expected = expectedStorefrontResult(target, fixtureOutcomes);
  for (const width of [320, 1280]) {
    const row = verdictFor(target, 'passed', [], verdict => {
      Object.assign(verdict, { tier: 'fixture_preview', width, build: current.build });
      Object.assign(verdict.harness, { observer: 'fixture', declaredOutcomes: expected.declared });
    });
    const run = { runId: row.runId, scenario: row.scenario, width, proof: selected, identity: current, tier: 'fixture_preview' } as const;
    assert.deepEqual(judgeStorefrontVerdict(expected, row, run), { ok: true });
    if (width === 1280) row.harness.runnerVersion = '1.0.0';
    await retain(app, row);
  }
  const input = await createVerificationInput(app);
  const report = await verifyApp(input);
  const flow = report.storefront!.flows[0]!;
  const rows = flow.proven.tiers[0]!.present;
  await t.test('the rejected width is displayed as failed', () => {
    const supplied = (input.storefront!.judgedVerdicts as StorefrontVerdict[]).find(row => row.width === 1280)!;
    assert.equal(supplied.result, 'failed');
    const rejected = rows.find(row => row.width === 1280)!;
    assert.equal(rejected.result, 'failed');
    assert.match(rejected.refusal?.cause ?? '', /runner_version_mismatch/u);
  });
  await t.test('the accepted width retains credit despite the shared run ID', () => {
    const accepted = rows.find(row => row.width === 320)!;
    assert.equal(accepted.result, 'passed');
    assert.equal(accepted.refusal, undefined);
    assert.deepEqual(flow.plantedDefects.filter(row => row.result === 'caught').map(row => row.width), [320]);
  });
});

for (const kind of ['malformed', 'unreadable']) test(`verification handles the ${kind} proof file case as main did`, async () => {
  const path = 'owned/storefront-proof.json';
  const app = await application({ ...verificationPackages, 'dist/index.html': 'managed build' });
  await mkdir(join(app, kind === 'malformed' ? 'owned' : path), { recursive: true });
  if (kind === 'malformed') await writeFile(join(app, path), '{');
  const verificationInput = new URL('../verification-input.ts', import.meta.url).href;
  await writeFile(join(app, 'verification.mjs'), `import { createVerificationInput as assemble } from ${JSON.stringify(verificationInput)};
    export const createVerificationInput = () => assemble(process.cwd());`);
  const manifestPath = createRequire(import.meta.url).resolve('@openlup/platform/package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  const cli = join(dirname(manifestPath), manifest.bin.openlup);
  const result = spawnSync(process.execPath, [cli, 'verify', '--app', './verification.mjs', '--json'],
    { cwd: app, encoding: 'utf8' });
  assert.ifError(result.error);
  if (kind === 'unreadable') {
    assert.equal(result.status, 74, result.stdout || result.stderr);
    return;
  }
  assert.equal(result.status, 1, result.stdout || result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.state, 'unsatisfied');
  assert.equal(report.status, 'unsatisfied');
  const flow = report.storefront.flows[0];
  assert.equal(flow.proven.state, 'unmet');
  const refused = flow.proven.findings.find((finding: { file?: string }) => finding.file === path);
  assert.ok(refused?.observed && refused.cause && refused.fix && refused.recheck);
  assert.deepEqual(flow.proven.tiers.flatMap((tier: { present: unknown[] }) => tier.present), []);
  const input = (await createVerificationInput(app)).storefront!;
  assert.equal(report.storefront.sellStatus.capabilities.find((row: { id: string }) => row.id === 'purchase_continuation').proof, 'unmet');
  assert.deepEqual(storefrontSellStatus(input), report.storefront.sellStatus);
  assert.deepEqual(flow.plantedDefects, []);
});

test('verification refuses historical positive verdicts rejected by the serving-build judge', async () => {
  const app = await application({
    ...verificationPackages,
    'dist/index.html': 'managed build',
    'owned/client/dist/index.html': 'owned build',
    'owned/storefront-proof.json': JSON.stringify({
      ...shippedStorefrontProof,
      host: { client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] } },
    }),
  });
  const selected = await readStorefrontProof(app);
  const current = await storefrontBuildIdentity(app, selected);
  const tier = 'fixture_preview';
  const target = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const expected = expectedStorefrontResult(target, fixtureOutcomes);
  const row = verdictFor(target, 'passed', [], verdict => {
    Object.assign(verdict, { tier, build: current.build });
    verdict.harness.observer = 'fixture';
    verdict.harness.declaredOutcomes = expected.declared;
  });
  const run = { runId, scenario: target.id, width, proof: selected, identity: current, tier } as const;
  const step = row.steps[0]!;
  const good = { ...step, clientBuild: `managed:${current.build.clients[0]!.digest}` };
  row.steps = [good];
  assert.deepEqual(judgeStorefrontVerdict(expected, row, run), { ok: true });
  await retain(app, row);
  const verify = async () => (await verifyApp(await createVerificationInput(app))).storefront!.flows[0]!;
  assert.ok((await verify()).plantedDefects.some(item => item.result === 'caught' && item.width === width));
  for (const [index, clientBuild] of [`owned:${current.build.clients[1]!.digest}`, null].entries()) {
    const rejected = { ...row, runId: `later-${index}-verdict`, completedAt: `2026-11-${28 + index}T10:00:00.000Z`,
      steps: [{ ...step, clientBuild }] };
    const judged = judgeStorefrontVerdict(expected, rejected, { ...run, runId: rejected.runId });
    assert.ok(!judged.ok);
    assert.equal(judged.reason, 'clients_mismatch');
    assert.equal(judged.detail, `Step 0 on /cart observed ${clientBuild ?? 'no client build'}. Expected ${good.clientBuild}.`);
    assert.equal(judged.refusal?.observed, judged.detail);
    await retain(app, rejected);
    const flow = await verify();
    assert.ok(!flow.plantedDefects.some(item => item.result === 'caught' && item.width === width));
    const fixture = flow.proven.tiers.find(item => item.id === tier)!;
    assert.equal(fixture.state, 'unmet');
    const displayed = fixture.present.find(item => item.scenario === target.id && item.width === width)!;
    assert.equal(displayed.result, 'failed');
    assert.ok(displayed.refusal?.observed.startsWith('failed —'));
    assert.ok(flow.proven.findings.some(item => item.observed.includes('Step 0 on /cart')
      && item.fix.includes('serving build') && item.recheck.includes('proof:fixture')));
  }
  const mismatches: Array<[Partial<StorefrontVerdict['harness']>, string]> = [
    [{ adapter: { kind: 'store', digest: proofDigest, fields: ['arrange'] } }, 'adapter_mismatch'],
    [{ declaredOutcomes: [] }, 'declared_outcomes_mismatch'],
    [{ autoProgress: ['continue_payment'] }, 'auto_progress_mismatch'],
    [{ runnerVersion: '1.0.0' }, 'runner_version_mismatch'],
    [{ catalogueVersion: 2 }, 'catalogue_version_mismatch'],
  ];
  for (const [index, [harness, reason]] of mismatches.entries()) {
    const changed = { ...row, runId: `harness-${index}-verdict`, completedAt: `2026-12-0${index + 1}T10:00:00.000Z`,
      harness: { ...row.harness, ...harness } };
    await retain(app, changed);
    const flow = await verify();
    assert.ok(!flow.plantedDefects.some(item => item.result === 'caught' && item.width === width));
    assert.ok(flow.proven.findings.some(item => item.cause.includes(reason)), reason);
  }
});

const ownedPath = '/configure/fixture';
const ownedBuild = 'sha256:' + 'd'.repeat(64);

function ownedDeclaration(checkout: string | null = ownedPath, paths: string[] | 'all' = ['/configure']) {
  const declaration = structuredClone(shippedStorefrontProof);
  if (checkout === null) delete declaration.routes?.surfaces?.checkout;
  else declaration.routes!.surfaces!.checkout = checkout;
  declaration.host = {
    client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths },
    ...(checkout !== null ? { surfaceClients: { checkout: 'owned' } } : {}),
  };
  return declaration;
}

test('the owned one-time selection entry is independent of the managed cart', async () => {
  const declaration = ownedDeclaration();
  declaration.routes!.selectionEntry!.one_time = ownedPath + '?broken-submit=1';
  declaration.host!.selectionEntryClients = { one_time: 'owned' };
  const path = 'owned/storefront-proof.json';
  await readStorefrontProof(await application({ [path]: JSON.stringify(declaration) }), 'fixture_preview');
  for (const assignments of [{ unknown: 'owned' }, { one_time: 'missing' }, { one_time: 'managed' }, []]) {
    declaration.host!.selectionEntryClients = assignments;
    const directory = await application({ [path]: JSON.stringify(declaration) });
    assertFourParts(await refusalOf(() => readStorefrontProof(directory, 'fixture_preview')), 'starter_storefront_surface_client_mismatch');
  }
});

test('selection assignments are validated without an owned client', async () => {
  const declaration = JSON.parse(await shippedText());
  const path = 'owned/storefront-proof.json';
  const sold = Object.keys(shippedStorefrontProof.routes!.selectionEntry!)[0]!;
  for (const [mode, name] of [[sold, 'owned'], ['typo', 'owned'], ['typo', 'managed']]) {
    declaration.host = { selectionEntryClients: { [mode!]: name } };
    const app = await application({ [path]: JSON.stringify(declaration) });
    assertFourParts(await refusalOf(() => readStorefrontProof(app, 'fixture_preview')), 'starter_storefront_surface_client_mismatch');
  }
  declaration.host = { selectionEntryClients: { [sold]: 'managed' } };
  const app = await application({ [path]: JSON.stringify(declaration) });
  assert.equal((await readStorefrontProof(app, 'fixture_preview')).client, undefined);
});

test('an owned checkout judges each create against its source path and serving build', async () => {
  const target = scenario('owned_checkout', [], 'none');
  const build = { ...identity.build, clients: [...identity.build.clients, { name: 'owned', digest: ownedBuild }] };
  for (const checkout of [ownedPath, null]) {
    const declaration = ownedDeclaration(checkout, checkout ? ['/configure'] : 'all');
    const app = await application({ 'owned/storefront-proof.json': JSON.stringify(declaration) });
    const enrolled = { ...await readStorefrontProof(app), digest: proofDigest };
    const run = { ...runOf(target), proof: enrolled, identity: { ...identity, build } };
    const verdict = verdictFor(target, 'safety_only', [], v => {
      v.build = build;
      v.steps = [{
        ...v.steps[0]!, path: ownedPath,
        commands: [{ operation: 'create', ordinal: 0, key: { present: true, sameAs: null } }],
        clientBuild: 'owned:' + ownedBuild,
      } as StorefrontVerdict['steps'][number]];
    });
    const expected = expectedStorefrontResult(target, declared);
    const forms = [
      { path: ownedPath, build: 'owned:' + ownedBuild, ok: true },
      { path: '/configure/sibling', build: 'owned:' + ownedBuild, ok: checkout === null },
      { path: '/checkout', build: 'managed:' + clientDigest, ok: false },
      { path: null, build: null, ok: false },
    ];
    for (const { path, build, ok } of forms) {
      const row = { ...verdict, checkoutCreates: [{ path, build }] };
      assert.equal(judgeStorefrontVerdict(expected, row, run).ok, ok, String(path));
      if (ok) {
        const failed = judgeStorefrontVerdict(expected, { ...row, result: 'failed' }, run);
        assert.ok(!failed.ok);
        assert.equal(failed.reason, 'result_unexpected');
      }
    }
    assert.equal(judgeStorefrontVerdict(expected, verdict, run).ok, false, 'missing provenance');
    const failed = { ...verdict, result: 'failed' as const, checkoutCreates: [{ path: null, build: null }] };
    const judgement = judgeStorefrontVerdict(expected, failed, run);
    assert.ok(!judgement.ok);
    assert.equal(judgement.reason, 'checkout_client_mismatch');
    assert.match(judgement.refusal?.fix ?? '', /owned checkout.*submit handler/u);
    assert.match(judgement.refusal?.recheck ?? '', /npm run proof:postgres/u);
    const stored = await retain(app, failed);
    await recordStorefrontRun(app, 'failed-checkout-run', { runId, scenario: target.id, width });
    const options = { proof: run.proof, identity: run.identity, scenarios: [target], playwrightExit: 1 };
    for (let attempt = 0; attempt < 2; attempt++) {
      const report = await storefrontProofReport(app, 'failed-checkout-run', options);
      assert.equal(report.exitCode, 1);
      const row = JSON.parse(await readFile(stored, 'utf8')) as StorefrontVerdict;
      const findings = row.findings.filter(item => item.code === 'checkout_client_mismatch');
      assert.equal(findings.length, 1);
      assert.equal(findings[0]!.recheck, judgement.refusal?.recheck);
    }
  }
});

test('verification refuses the newest retained owned row with a serving mismatch or missing provenance', async () => {
  const declaration = ownedDeclaration();
  const app = await application({
    ...Object.fromEntries(identity.build.packages.map(({ name, version }) => [`node_modules/${name}/package.json`, JSON.stringify({ version })])),
    'dist/index.html': 'managed build',
    'owned/client/dist/index.html': 'owned build',
    'owned/storefront-proof.json': JSON.stringify(declaration),
  });
  const { build } = (await createVerificationInput(app)).storefront!;
  const owned = 'owned:' + build!.clients.find(client => client.name === 'owned')!.digest;
  const rejected: StorefrontVerdict[] = [];
  for (const [id, result] of [['lost_response_reload', 'passed'], ['duplicate_submit', 'safety_only'], ['lost_response_edited_payload', 'passed'], ['paid_pending_activation', 'passed']] as const) {
    for (const width of [320, 1280]) {
      const target = storefrontScenarios.find(item => item.id === id)!;
      const row = verdictFor(target, result, [], v => {
        v.width = width;
        v.tier = 'fixture_preview';
        if (target.control.kind === 'other_policy') v.control.negates = 'awaiting_payment';
        if (target.control.kind === 'none') v.control.applied = false;
        v.harness.observer = 'fixture';
        v.harness.declaredOutcomes = [...fixtureOutcomes].sort();
        v.build = { source: 'claimed', packages: [...build!.packages], clients: [...build!.clients], proofFile: build!.proofFile };
        v.steps = [{ ...v.steps[0]!, path: ownedPath, clientBuild: owned,
          commands: [{ operation: 'create', ordinal: 0, key: { present: true, sameAs: null } }],
        } as StorefrontVerdict['steps'][number]];
      });
      await retain(app, { ...row, checkoutCreates: [{ path: ownedPath, build: owned }] } as StorefrontVerdict);
      if (id !== 'duplicate_submit') continue;
      const newest = structuredClone({ ...row, runId: 'z-newest-run' });
      if (width === 320) Object.assign(newest.steps[0]!, { clientBuild: 'managed:' + clientDigest });
      rejected.push(newest);
    }
  }
  const verify = async () => (await verifyApp(await createVerificationInput(app))).storefront!.flows[0]!.proven.tiers[0]!;
  assert.equal((await verify()).state, 'met');
  for (const row of rejected.reverse()) await retain(app, row, 'aaa-newer-run');
  const fixture = await verify();
  assert.equal(fixture.state, 'unmet');
  assert.equal(fixture.present.filter(row => row.result === 'failed').length, 2);
  assert.equal(fixture.present.filter(row => row.result === 'passed').length, 6);
  assert.ok(fixture.present.filter(row => row.result === 'failed').every(row =>
    row.refusal?.cause.includes('checkout_client_mismatch') && row.refusal.fix.includes('owned checkout')));
});

for (const [label, tier, missing, supplied] of [
  ['changed managed', 'fixture_preview', false, false],
  ['missing managed', 'fixture_preview', true, false],
  ['missing supplied', 'postgres_sandbox', true, true],
] as const) test(`final proof reporting keeps a ${label} build rejection failed after restoration`, async () => {
  const app = await application({
    ...Object.fromEntries(identity.build.packages.map(({ name, version }) => [`node_modules/${name}/package.json`, JSON.stringify({ version })])),
    'dist/index.html': 'original build',
    'owned/storefront-proof.json': await shippedText(),
  });
  const proof = await readStorefrontProof(app, tier);
  const staticRoot = supplied ? join(app, 'dist') : undefined;
  const original = await storefrontBuildIdentity(app, proof, staticRoot, tier);
  const target = storefrontScenarios.find(item => item.id === 'duplicate_submit')!;
  const row = verdictFor(target, 'safety_only', [], verdict => {
    verdict.tier = tier;
    verdict.control.applied = false;
    verdict.build = original.build;
    verdict.harness.observer = tier === 'fixture_preview' ? 'fixture' : 'package';
    verdict.harness.declaredOutcomes = [...(tier === 'fixture_preview' ? fixtureOutcomes : declared)].sort();
  });
  await retain(app, { ...row, runId: 'older-pass', completedAt: '2026-01-01T00:00:00.000Z' });
  const verifySlot = async () => (await verifyApp(await createVerificationInput(app))).storefront!.flows[0]!
    .proven.tiers.find(row => row.id === tier)!.present[0]!;
  const older = await verifySlot();
  assert.equal(older.result, 'safety_only');
  assert.equal(older.refusal, undefined);
  const path = await retain(app, row, 'final-build-run');
  const options = { proof, scenarios: [target], playwrightExit: 0, tier, ...(staticRoot ? { staticRoot } : {}) };
  const index = join(app, 'dist/index.html');
  if (missing) await rename(index, join(app, 'original-index.html'));
  else await writeFile(index, 'different build');
  const rejected = await storefrontProofReport(app, 'final-build-run', options);
  assert.equal(rejected.exitCode, 1);
  assert.match(rejected.text, missing ? /starter_storefront_build_identity_unavailable/u : /clients_mismatch/u);
  const stored = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(stored.result, 'failed');
  assert.equal(stored.completedAt, row.completedAt);
  assert.equal(stored.findings.at(-1)?.code, missing ? 'starter_storefront_build_identity_unavailable' : 'clients_mismatch');
  if (missing) await rename(join(app, 'original-index.html'), index);
  else await writeFile(index, 'original build');
  const restored = await storefrontProofReport(app, 'final-build-run', options);
  assert.equal(restored.exitCode, 1);
  const current = await verifySlot();
  assert.equal(current.freshness, 'current');
  assert.equal(current.result, 'failed');
});

test('K1: expected result follows admission and the control', () => {
  assert.equal(expectedStorefrontResult(scenario('a', ['declined'], 'block_read'), declared).result, 'passed');
  assert.equal(expectedStorefrontResult(scenario('b', [], 'none'), declared).result, 'safety_only');
  const unreached = expectedStorefrontResult(scenario('c', ['activation_pending', 'settled'], 'block_read'), declared);
  assert.equal(unreached.result, 'not_run');
  assert.deepEqual(unreached.missing, ['activation_pending']);
  // A declared kind the runner does not know is still missing.
  assert.deepEqual(expectedStorefrontResult(scenario('d', ['later_kind'], 'none'), [...declared, 'later_kind']).missing, ['later_kind']);
});

const results = ['passed', 'safety_only', 'failed', 'vacuous', 'not_run:tier_unreachable', 'not_run:other', 'not_run:client_state_unisolated', 'later_result'];
function verdictOfKind(target: StorefrontScenario, kind: string): StorefrontVerdict {
  if (kind === 'not_run:tier_unreachable') return verdictFor(target, 'not_run', notAdmittedFindings());
  if (kind.startsWith('not_run:')) {
    const code = kind.slice('not_run:'.length);
    return verdictFor(target, 'not_run', [finding(code === 'other' ? 'page_failed' : code)]);
  }
  return verdictFor(target, kind, kind === 'failed' ? [finding('duplicate_order')] : kind === 'vacuous' ? [finding('vacuous_progress', 'control')] : []);
}
// Rows 1-30 of T1: admitted x control none x verdict kind; green only where the table says so.
for (const admitted of [true, false]) for (const none of [false, true]) for (const kind of results) {
  const target = scenario(`s_${admitted ? 'admitted' : 'unreached'}_${none ? 'none' : 'control'}`, admitted ? ['declined'] : ['activation_pending'], none ? 'none' : 'block_read');
  const green = admitted ? (none ? kind === 'safety_only' : kind === 'passed') : kind === 'not_run:tier_unreachable';
  test(`K1 T1: admitted ${admitted}, control none ${none}, verdict ${kind}: ${green ? 'green' : 'red'}`, () => {
    const judgement = judge(target, verdictOfKind(target, kind));
    assert.equal(judgement.ok, green, JSON.stringify(judgement));
  });
}

test('K1 rows 19 and 20: a not-admitted verdict is green only with every row-19 field', () => {
  const target = scenario('unreached', ['activation_pending'], 'block_read');
  assert.deepEqual(judge(target, verdictFor(target, 'not_run', notAdmittedFindings())), { ok: true });
  const variants: Array<[string, (verdict: StorefrontVerdict) => void]> = [
    ['two findings', v => { v.findings.push(finding('tier_unreachable', null, null)); }],
    ['another code', v => { v.findings[0]!.code = 'page_failed'; }],
    ['a run', v => { v.findings[0]!.run = 'clean'; }],
    ['a step', v => { v.findings[0]!.step = 0; }],
    ['steps', v => { v.steps.push({ index: 0, run: 'clean', phase: 'arrange', action: null, expectedAnchor: null, observedAnchors: [], path: null, elapsedMs: 0, commands: [], ledger: null }); }],
    ['stimulus', v => { v.stimulus = { create: 0 }; }],
    ['control applied', v => { v.control.applied = true; }],
    ['declared outcomes', v => { v.harness.declaredOutcomes = ['declined']; }],
  ];
  for (const [name, change] of variants) {
    const judgement = judge(target, verdictFor(target, 'not_run', notAdmittedFindings(), change));
    assert.equal(judgement.ok, false, name);
  }
});

test('K2 T1b: each identity check alone is red with its reason', () => {
  const target = scenario('admitted', ['declined'], 'block_read');
  assert.deepEqual(judge(target, verdictFor(target, 'passed')), { ok: true });
  const missing = judge(target, undefined);
  assert.equal(!missing.ok && missing.reason, 'verdict_missing');
  const invalid = judge(target, verdictFor(target, 'passed', [], v => { (v as { completedAt: string }).completedAt = 'yesterday'; }));
  assert.equal(!invalid.ok && invalid.reason, 'verdict_invalid');
  assert.ok(!invalid.ok && invalid.refusal && ['code', 'observed', 'cause', 'fix', 'recheck'].every(part => (invalid.refusal as Record<string, string>)[part]!.length > 0));
  const rows: Array<[string, (verdict: StorefrontVerdict) => void]> = [
    ['run_id_mismatch', v => { v.runId = 'run-0002-abcd'; }],
    ['scenario_mismatch', v => { v.scenario = 'another_scenario'; }],
    ['tier_mismatch', v => { v.tier = 'fixture_preview'; }],
    ['profile_mismatch', v => { v.profile = 'x'; }],
    ['channel_mismatch', v => { v.channel = 'other_channel'; }],
    ['width_mismatch', v => { v.width = 390; }],
    ['proof_file_mismatch', v => { v.build.proofFile = null; }],
    ['clients_mismatch', v => { v.build.clients = [{ name: 'managed', digest: 'sha256:' + 'd'.repeat(64) }]; }],
    ['clients_mismatch', v => { v.build.clients.push({ name: 'owned', digest: clientDigest }); }],
    ['packages_mismatch', v => { delete v.build.packages[0]!.integrity; }],
    ['packages_mismatch', v => { v.build.packages[2]!.version = '9.9.8'; }],
    ['adapter_mismatch', v => { v.harness.adapter = { kind: 'custom', fields: ['actions'], digest: null }; }],
    ['observer_mismatch', v => { v.harness.observer = 'fixture'; }],
    ['declared_outcomes_mismatch', v => { v.harness.declaredOutcomes = ['declined', 'pending', 'settled']; }],
    ['runner_version_mismatch', v => { v.harness.runnerVersion = '9.9.8'; }],
    ['auto_progress_mismatch', v => { v.harness.autoProgress = ['continue_payment']; }],
    ['catalogue_version_mismatch', v => { v.harness.catalogueVersion = 2; }],
  ];
  for (const [reason, change] of rows) {
    const judgement = judge(target, verdictFor(target, 'passed', [], change));
    assert.equal(!judgement.ok && judgement.reason, reason, reason);
  }
  // A shipped proof expects no file digest.
  const shipped: StorefrontProof = { ...proof, source: 'shipped', digest: null };
  const run = { ...runOf(target), proof: shipped, identity: { ...identity, build: { ...identity.build, proofFile: null } } };
  const expected = expectedStorefrontResult(target, declared);
  assert.deepEqual(judgeStorefrontVerdict(expected, verdictFor(target, 'passed', [], v => { v.build.proofFile = null; }), run), { ok: true });
  const stale = judgeStorefrontVerdict(expected, verdictFor(target, 'passed'), run);
  assert.equal(!stale.ok && stale.reason, 'proof_file_mismatch');
  // The verdict text is judged the same as its object.
  assert.deepEqual(judge(target, serializeStorefrontVerdict(verdictFor(target, 'passed'))), { ok: true });
});

// T4: every not_run cause is red, except tier_unreachable where the scenario is not admitted.
const notRunCauses = ['tier_unreachable', 'page_failed', 'observer_failed', 'observer_failed', 'arrange_failed', 'outcome_failed',
  'outcome_failed', 'outcome_failed', 'observer_subject_unseen', 'stimulus_not_create', 'stimulus_not_applied',
  'auto_progress_not_performed', 'request_budget_exceeded', 'adapter_matcher_unmatched', 'adapter_anchor_missing',
  'adapter_anchor_missing', 'adapter_anchor_missing', 'anchor_hidden', 'control_not_applied', 'auto_progress_undeclared',
  'client_state_unisolated'];
test('K4 T4: a not_run verdict with each of the 21 causes is red, except tier_unreachable on an expected row', () => {
  assert.equal(notRunCauses.length, 21);
  const admitted = scenario('admitted', ['declined'], 'block_read'), unreached = scenario('unreached', ['activation_pending'], 'block_read');
  for (const [row, code] of notRunCauses.entries()) {
    const scoped = code === 'tier_unreachable' ? [finding(code, null, null)] : [finding(code)];
    assert.equal(judge(admitted, verdictFor(admitted, 'not_run', scoped)).ok, false, `row ${row + 1} admitted ${code}`);
    assert.equal(judge(unreached, verdictFor(unreached, 'not_run', scoped)).ok, code === 'tier_unreachable', `row ${row + 1} unreached ${code}`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// T5 formatting (K5)

test('K5 T5: the summary line, finding lines, subject redaction, unexpected results and no verdicts', () => {
  const context = { configuration: firstConfiguration, clientDigest };
  const empty = formatStorefrontProofSummary([], context);
  assert.deepEqual(empty.split('\n'), [`storefront proof: tier postgres_sandbox; configuration ${firstConfiguration}; client root dist; client digest ${clientDigest}; verdicts .context/storefront-verdicts; 0 passed, 0 safety_only, 0 not_run (declared), 0 other`,
    storefrontSellStatus({ conditions: starterSellingConditions() }).summary,
    'Readiness: postgres_sandbox; sandbox evidence; whether this store can sell: see verify']);
  assert.match(formatStorefrontProofSummary([], { ...context, suppliedClient: true }), /client root supplied;/u);
  const admitted = scenario('admitted_one', ['declined'], 'block_read'), safety = scenario('safety_one', [], 'none'), unreached = scenario('unreached_one', ['activation_pending'], 'block_read');
  const subjectFinding = (run: 'clean' | 'control') => ({ ...finding('stimulus_not_applied', run, 3),
    observed: `The page sent no create for storefront-${runId}-${run}@example.test.`, cause: `Subject storefront-${runId}-clean@example.test and storefront-${runId}-control@example.test.` });
  const entries = [
    verdictFor(admitted, 'passed'),
    verdictFor(safety, 'safety_only'),
    verdictFor(unreached, 'not_run', notAdmittedFindings()),
    verdictFor(admitted, 'not_run', [subjectFinding('clean'), subjectFinding('control')]),
  ].map(verdict => ({ verdict, judgement: judgeStorefrontVerdict(expectedStorefrontResult(
    [admitted, safety, unreached].find(item => item.id === verdict.scenario)!, declared), verdict,
  { ...runOf(admitted), scenario: verdict.scenario }) }));
  const lines = formatStorefrontProofSummary(entries, context).split('\n');
  assert.equal(lines[0], `storefront proof: tier postgres_sandbox; configuration ${firstConfiguration}; client root dist; client digest ${clientDigest}; verdicts .context/storefront-verdicts; 1 passed, 1 safety_only, 1 not_run (declared), 1 other`);
  assert.ok(lines.includes(`  unreached_one at ${width}: tier_unreachable (whole scenario): observed Observed text. cause Cause text. fix Fix text. recheck Recheck text.`), lines.join('\n'));
  const unexpected = lines.findIndex(line => line.startsWith(`  admitted_one at ${width}: UNEXPECTED not_run`));
  assert.ok(unexpected > 0, lines.join('\n'));
  assert.ok(lines[unexpected + 1]!.startsWith(`  admitted_one at ${width}: stimulus_not_applied (clean step 3): observed The page sent no create for <subject>.`), lines[unexpected + 1]);
  assert.ok(lines[unexpected + 2]!.includes('(control step 3)'));
  const text = lines.join('\n');
  assert.doesNotMatch(text, /@example\.test/);
  assert.match(text, /cause Subject <subject> and <subject>\./);
});

// ---------------------------------------------------------------------------------------------------------------
// T6 outcome driver (K6)

type Target = { attribute: 'action' | 'state' | 'field' | 'value'; value: string } | { locator: string };
function recordingPage(buttons: Array<{ value: string; enabled: boolean }>) {
  const calls: string[] = [];
  const matches = (target: Target) => 'locator' in target ? buttons.filter(item => target.locator === `[${sandboxOutcomeAttribute}="${item.value}"]`) : [];
  const page = {
    async find(target: Target, options: { timeoutMs: number }) {
      calls.push(`find ${JSON.stringify(target)} ${options.timeoutMs}`);
      return matches(target).length ? { width: 10, height: 10, insideScrollArea: false, hidden: false, transparent: false, coveredAtCentre: false } : null;
    },
    async perform(target: Target, options: { timeoutMs: number }) {
      calls.push(`perform ${JSON.stringify(target)} ${options.timeoutMs}`);
      const first = matches(target)[0];
      return first !== undefined && first.enabled;
    },
  };
  const counter = { locator(selector: string) {
    calls.push(`count ${selector}`);
    return { count: async () => buttons.filter(item => selector === `[${sandboxOutcomeAttribute}="${item.value}"]`).length };
  } };
  return { page, counter, calls };
}
const driverOf = (buttons: Array<{ value: string; enabled: boolean }>, lateAnswer?: (subject: string) => Promise<void>) => {
  const recorded = recordingPage(buttons);
  return { ...recorded, driver: createStarterOutcomeDriver(recorded.page as never, { timeoutMs: 250, counter: recorded.counter, ...(lateAnswer ? { lateAnswer } : {}) }) };
};
const clicked = [['declined', 'refused'], ['pending', 'indeterminate'], ['settled', 'captured']] as const;
const allMarkers = () => ['captured', 'refused', 'expired', 'indeterminate'].map(value => ({ value, enabled: true }));
const noLateAnswer = async () => { assert.fail('the late answer is not called for a page outcome'); };

test('K6 T6 rows 1 and 4: one enabled marker button per page outcome is clicked', async () => {
  for (const [outcome, value] of clicked) {
    const { driver, calls } = driverOf(allMarkers(), noLateAnswer);
    assert.deepEqual(driver.capabilities, ['declined', 'pending', 'settled', 'settled_after_pending']);
    await driver.produce(outcome, { subject: 'storefront-run-0001-abcd-clean@example.test' });
    const selector = `[${sandboxOutcomeAttribute}="${value}"]`;
    assert.deepEqual(calls, [`find ${JSON.stringify({ locator: selector })} 250`, `count ${selector}`, `perform ${JSON.stringify({ locator: selector })} 250`]);
  }
});

test('K6 T6 rows 2, 3, 5 and 6: no button or a disabled one rejects naming the outcome and the marker value', async () => {
  for (const [outcome, value] of clicked) {
    for (const buttons of [[], [{ value, enabled: false }]]) {
      const { driver } = driverOf(buttons);
      const error = await refusalOf(() => driver.produce(outcome, { subject: 'x' }));
      assertFourParts(error, 'starter_storefront_outcome_control_missing');
      assert.ok(error.observed.includes(outcome) && error.observed.includes(value), error.observed);
    }
  }
});

test('K6 T6 row 7: more than one matching button rejects naming the count, and nothing is clicked', async () => {
  for (const [outcome, value] of clicked) {
    const { driver, calls } = driverOf([{ value, enabled: true }, { value, enabled: true }]);
    const error = await refusalOf(() => driver.produce(outcome, { subject: 'x' }));
    assertFourParts(error, 'starter_storefront_outcome_control_ambiguous');
    assert.match(error.observed, /\b2\b/);
    assert.equal(calls.filter(call => call.startsWith('perform')).length, 0);
  }
});

test('K6: settled_after_pending calls the late answer once with the subject and makes no page call', async () => {
  const subjects: string[] = [];
  const { driver, calls } = driverOf(allMarkers(), async subject => { subjects.push(subject); });
  await driver.produce('settled_after_pending', { subject: 'storefront-run-0001-abcd-clean@example.test' });
  assert.deepEqual(subjects, ['storefront-run-0001-abcd-clean@example.test']);
  assert.deepEqual(calls, []);
});

test('K6: a driver without the late answer does not declare settled_after_pending and rejects it before any page call', async () => {
  const { driver, calls } = driverOf(allMarkers());
  assert.deepEqual(driver.capabilities, ['declined', 'pending', 'settled']);
  assertFourParts(await refusalOf(() => driver.produce('settled_after_pending', { subject: 'x' })), 'starter_storefront_outcome_undeclared');
  assert.deepEqual(calls, []);
});

test('K6 T6 rows 8-11: an undeclared outcome rejects before any page call', async () => {
  for (const outcome of ['activation_pending', 'a_later_kind', 'constructor', '__proto__']) {
    const subjects: string[] = [];
    const { driver, calls } = driverOf(allMarkers(), async subject => { subjects.push(subject); });
    assertFourParts(await refusalOf(() => driver.produce(outcome, { subject: 'x' })), 'starter_storefront_outcome_undeclared');
    assert.deepEqual(calls, []);
    assert.deepEqual(subjects, []);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// The late answer: the existing settle operation over HTTP, for the subject's single order and attempt

const lateOrder = '11111111-1111-4111-8111-111111111111', lateAttempt = '22222222-2222-4222-8222-222222222222';
const lateIntent = '55555555-5555-4555-8555-555555555555';
function lateAnswerOf(rows: Array<Record<string, unknown>>, answer: { status: number; body: unknown } = { status: 200, body: { ok: true, value: {} } },
  stored: unknown = { orderRef: lateOrder, token: 'buyer-token' }) {
  const posts: Array<{ url: string; data: unknown; headers: Record<string, string> }> = [];
  const queries: Array<{ text: string; values: readonly unknown[] }> = [];
  const lateAnswer = createStarterLateAnswer({
    request: { async post(url, options) { posts.push({ url, ...options }); return { status: () => answer.status, json: async () => answer.body }; } },
    baseURL: 'http://127.0.0.1:4173', ownerUrl: 'postgresql://unused.invalid/none',
    query: async (text, values) => { queries.push({ text, values }); return { rows }; },
    credential: async () => stored,
  });
  return { lateAnswer, posts, queries };
}

test('the late answer posts checkout.paymentSimulate captured for the subject\'s single order and attempt with the buyer token', async () => {
  const { lateAnswer, posts, queries } = lateAnswerOf([{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }]);
  await lateAnswer('storefront-run-0001-abcd-clean@example.test');
  assert.equal(queries.length, 1);
  assert.deepEqual(queries[0]!.values, ['storefront-run-0001-abcd-clean@example.test']);
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, `http://127.0.0.1:4173${actionPath('checkout.paymentSimulate')}`);
  assert.deepEqual(posts[0]!.data, { orderRef: lateOrder, attemptRef: lateAttempt, token: 'buyer-token', outcome: 'captured' });
  const headers = posts[0]!.headers;
  assert.equal(headers.Origin, 'http://127.0.0.1:4173');
  assert.equal(headers['X-Starter-Request'], '1');
  assert.match(headers['Idempotency-Key']!, /^[0-9a-f-]{36}$/);
  const second = lateAnswerOf([{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }]);
  await second.lateAnswer('x');
  assert.notEqual(second.posts[0]!.headers['Idempotency-Key'], headers['Idempotency-Key'], 'a fresh key per call');
});

test('the late answer refuses a subject without exactly one owned order, with a sandbox intent and one attempt, or without that order\'s token, and posts nothing', async () => {
  const otherOrder = '44444444-4444-4444-8444-444444444444';
  const cases: Array<[Array<Record<string, unknown>>, unknown]> = [
    [[], { orderRef: lateOrder, token: 'buyer-token' }],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: null }], { orderRef: lateOrder, token: 'buyer-token' }],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }, { order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: '33333333-3333-4333-8333-333333333333' }], { orderRef: lateOrder, token: 'buyer-token' }],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }, { order_ref: otherOrder, intent_ref: '66666666-6666-4666-8666-666666666666', attempt_ref: null }], { orderRef: lateOrder, token: 'buyer-token' }],
    // Another order the subject owns, without a sandbox intent.
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }, { order_ref: otherOrder, intent_ref: null, attempt_ref: null }], { orderRef: lateOrder, token: 'buyer-token' }],
    // The one order has no sandbox intent.
    [[{ order_ref: lateOrder, intent_ref: null, attempt_ref: null }], { orderRef: lateOrder, token: 'buyer-token' }],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }], null],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }], { orderRef: otherOrder, token: 'other' }],
    [[{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }], { orderRef: lateOrder }],
  ];
  for (const [rows, stored] of cases) {
    const { lateAnswer, posts } = lateAnswerOf(rows, undefined, stored);
    assertFourParts(await refusalOf(() => lateAnswer('x')), 'starter_storefront_late_answer_subject');
    assert.equal(posts.length, 0, JSON.stringify([rows, stored]));
  }
});

test('the late answer fails with the operation\'s code when the settle is refused', async () => {
  const { lateAnswer, posts } = lateAnswerOf([{ order_ref: lateOrder, intent_ref: lateIntent, attempt_ref: lateAttempt }], { status: 409, body: { ok: false, code: 'starter_recovery_unavailable' } });
  const error = await refusalOf(() => lateAnswer('x'));
  assertFourParts(error, 'starter_storefront_late_answer_refused');
  assert.ok(error.observed.includes('starter_recovery_unavailable'), error.observed);
  assert.equal(posts.length, 1);
});

// ---------------------------------------------------------------------------------------------------------------
// Declaration pin (K7)

test('K7: the kit declares exactly declined, pending, settled and settled_after_pending, and admission follows from it', () => {
  assert.deepEqual(Object.keys(starterSandboxOutcomes), ['declined', 'pending', 'settled', 'settled_after_pending']);
  assert.deepEqual({ ...starterSandboxOutcomes }, { declined: 'refused', pending: 'indeterminate', settled: 'captured', settled_after_pending: 'captured' });
  assert.ok(Object.isFrozen(starterSandboxOutcomes));
  const admitted = storefrontScenarios.filter(item => expectedStorefrontResult(item, declared).result !== 'not_run').map(item => item.id).sort();
  assert.deepEqual(admitted, ['decline_retry', 'duplicate_submit', 'lost_response_edited_payload', 'lost_response_reload', 'reload_pending_attempt']);
  assert.equal(expectedStorefrontResult(storefrontScenarios.find(item => item.id === 'reload_pending_attempt')!, declared).result, 'passed');
  assert.equal(expectedStorefrontResult(storefrontScenarios.find(item => item.id === 'paid_pending_activation')!, declared).result, 'not_run');
});

// ---------------------------------------------------------------------------------------------------------------
// T8 matchers (K8, K8b)

const readOperations: Operation[] = ['checkout.read', 'checkout.continuation', 'checkout.recovery', 'checkout.payment'];
test('K8 T8 rows 1-10: create and read match only their POST paths', () => {
  const create = starterStorefrontCommands.create, read = starterStorefrontCommands.read;
  assert.deepEqual(Object.keys(starterStorefrontCommands), ['create', 'read']);
  assert.equal(starterStorefrontKeyHeader, 'idempotency-key');
  assert.equal(create({ method: 'POST', path: actionPath('checkout.create') }), true);
  assert.equal(read({ method: 'POST', path: actionPath('checkout.create') }), false);
  for (const operation of readOperations) {
    assert.equal(read({ method: 'POST', path: actionPath(operation) }), true, operation);
    assert.equal(create({ method: 'POST', path: actionPath(operation) }), false, operation);
  }
  for (const operation of ['checkout.paymentSimulate', 'checkout.recoverySimulate', 'payment.simulate', 'checkout.tokenPay', 'checkout.inlineRetry'] as Operation[]) {
    assert.equal(read({ method: 'POST', path: actionPath(operation) }), false, operation);
    assert.equal(create({ method: 'POST', path: actionPath(operation) }), false, operation);
  }
  for (const operation of ['checkout.create', ...readOperations, 'checkout.paymentSimulate'] as Operation[]) {
    assert.equal(read({ method: 'GET', path: actionPath(operation) }), false, operation);
    assert.equal(create({ method: 'GET', path: actionPath(operation) }), false, operation);
  }
  // Exactly the four status reads match among every starter operation.
  assert.deepEqual(operations.filter(operation => read({ method: 'POST', path: actionPath(operation) })).sort(), [...readOperations].sort());
  assert.deepEqual(operations.filter(operation => create({ method: 'POST', path: actionPath(operation) })), ['checkout.create']);
});

test('installed runner resolves independent selectors and ordered named matchers', async () => {
  const { proofFile } = await readStorefrontProof(await application(), 'fixture_preview');
  const base = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const name = 'review_ready';
  const scenario: StorefrontScenario = {
    ...base, id: name,
    steps: [
      { kind: 'arrange' }, { kind: 'act', action: name, submitsCreate: true },
      { kind: 'reload' }, { kind: 'expect', state: name, offers: [name] },
    ],
    control: { ...base.control, from: 2, commands: ['read'], negates: name },
  };
  const measure = { width: 10, height: 10, insideScrollArea: true, hidden: false, transparent: false, coveredAtCentre: false };
  const create: StorefrontCommandMatcher = { method: 'post', path: '/submit' };
  const read: StorefrontCommandMatcher = request => {
    assert.deepEqual(Object.keys(request), ['method', 'path']);
    return request.path === '/submit' || request.path === '/status';
  };
  const extra = ((request) => ['/submit', '/status', '/telemetry'].includes(request.path)) satisfies StorefrontCommandMatcher;
  const extraCalls: string[] = [];
  const callerKeyHeader = 'x-caller-key';
  const adapterKeyHeader = 'x-adapter-key';

  async function run(keyHeader: string | undefined, override: string | undefined, stateSelector?: string, sendControlRead = true) {
    let orders = 0, ready = false, pass = 0;
    let decide: Parameters<PageHandle['intercept']>[0];
    const headers: string[] = [];
    const clicked: unknown[] = [];
    const dispositions: string[][] = [];
    const actionTarget = { attribute: 'action', value: name };
    const send = async (method: string, path: string) => {
      const decision = await decide({ method, path, header: header => {
        headers.push(header);
        return 'synthetic-key';
      } });
      dispositions[pass - 1]!.push(decision);
      return decision;
    };
    const page: PageHandle = {
      async clearClientState() { orders = 0; ready = false; pass += 1; dispositions.push([]); },
      async intercept(callback) { decide = callback; return async () => {}; },
      async navigate() {},
      path: () => '/review',
      width: () => null,
      async find(target) {
        if ('locator' in target) {
          return target.locator === '#submit' || (target.locator === '#ready' && ready) ? measure : null;
        }
        if (stateSelector !== undefined || target.value !== name) return null;
        return target.attribute === 'action' || (target.attribute === 'state' && ready) ? measure : null;
      },
      async observeOffers(state, offers, options) {
        const stateVisible = await page.find(state, options) !== null;
        const measurements = await Promise.all(offers.map(target => page.find(target, options)));
        return { stateVisible, offers: measurements.map(found => found === null ? null : { ...found, actionable: true }) };
      },
      async perform(target) {
        clicked.push(target);
        // A matched extra precedes the own create but shares its key. It cannot consume the slot.
        await send('GET', '/telemetry');
        await send('GET', '/telemetry');
        if (await send('POST', '/submit') === 'pass') orders = 1;
        await send('POST', '/submit-not-exact');
        return true;
      },
      async reload() {
        await send('GET', '/telemetry');
        ready = (pass === 1 || sendControlRead) && await send('GET', '/status') === 'pass';
      },
      async fill() { return false; },
      async settled() {},
      async anchors(locators) {
        if (stateSelector === undefined) return [`action:${name}`, ...(ready ? [`state:${name}`] : [])];
        return Object.entries(locators ?? {}).filter(([, selector]) =>
          selector === '#submit' || (selector === '#ready' && ready)).map(([anchor]) => anchor);
      },
    };
    const adapter: StorefrontAdapter = {
      ...(stateSelector === undefined ? {} : { states: { [name]: stateSelector }, actions: { [name]: '#submit' } }),
      async arrange() {},
      commands: Object.assign(Object.create({ inherited: extra, 'bad-name': extra }), {
        create, read: undefined,
        event_1: (request: Parameters<typeof extra>[0]) => {
          extraCalls.push(request.path);
          return extra(request);
        },
      }),
      ...(override === undefined ? {} : { keyHeader: override }),
    };
    const result = await runStorefrontScenario({
      page, scenario, adapter, profile: proofFile.configurations[0]!, width: proofFile.widths[0]!, tier: 'fixture_preview',
      commands: {
        create: () => false, read, eventa: extra,
        unused: () => { throw new Error('No matching request'); },
      },
      ...(keyHeader === undefined ? {} : { keyHeader }),
      observer: { kind: 'fixture', async ledger(subject) {
        const count = pass === 1 && subject.endsWith('-control@example.test') ? 0 : orders;
        return { orders: count, payableOrders: count, holds: count, attempts: 0, captures: 0 };
      } },
      build: { packages: [{ name: '@openlup/platform', version: '1.6.0' }], clients: [], proofFile: null },
      harness: { runnerVersion: '1.6.0' }, runId: 'distinct-locators', clock: { now: () => 1_000 },
    });
    assert.equal(result.kind, 'verdict');
    assert.ok(headers.length > 0);
    assert.deepEqual([...new Set(headers)], [override ?? keyHeader ?? 'idempotency-key']);
    assert.deepEqual(clicked, dispositions.map(() => stateSelector === undefined ? actionTarget : { locator: '#submit' }));
    return { verdict: result.verdict, dispositions };
  }

  for (const [caller, adapter] of [[callerKeyHeader, adapterKeyHeader], [callerKeyHeader, undefined], [undefined, undefined]]) {
    extraCalls.length = 0;
    const { verdict, dispositions } = await run(caller, adapter, '#ready');
    assert.equal(verdict.result, 'passed', JSON.stringify(verdict.findings));
    assert.deepEqual(verdict.findings, []);
    assert.equal(verdict.control.applied, true);
    assert.deepEqual(verdict.stimulus, { create: 1, read: 1, event_1: 3, eventa: 0, unused: 0 });
    assert.deepEqual(dispositions, [
      ['pass', 'pass', 'pass', 'pass', 'pass', 'pass'],
      ['pass', 'pass', 'pass', 'pass', 'pass', 'block'],
    ]);
    assert.deepEqual(extraCalls, Array.from({ length: 2 }, () => ['/telemetry', '/telemetry', '/submit-not-exact', '/telemetry']).flat());
    for (const pass of ['clean', 'control']) {
      assert.deepEqual(verdict.steps.filter(step => step.run === pass).flatMap(step => step.commands),
        ['event_1', 'event_1', 'create', 'event_1', 'read'].map((operation, ordinal) => ({
          operation, ordinal, key: { present: true, sameAs: ordinal === 0 ? null : 0 },
        })));
    }
    assert.ok(verdict.steps.find(step => step.run === 'clean' && step.index === 3)?.observedAnchors.includes(`state:${name}`));
    assert.deepEqual(parseStorefrontVerdict(serializeStorefrontVerdict(verdict)), { ok: true, verdict });
  }
  const defaults = await run(undefined, undefined);
  assert.equal(defaults.verdict.result, 'passed', JSON.stringify(defaults.verdict.findings));
  assert.deepEqual(defaults.verdict.steps.find(step => step.run === 'clean' && step.index === 3)?.observedAnchors,
    [`action:${name}`, `state:${name}`]);
  const missing = await run(undefined, undefined, '#missing');
  assert.equal(missing.verdict.result, 'not_run');
  assert.deepEqual(missing.verdict.findings.map(({ code, run, step, field }) => ({ code, run, step, field })),
    [{ code: 'adapter_anchor_missing', run: 'clean', step: 3, field: 'states' }]);
  assert.match(missing.verdict.findings[0]!.fix, /adapter's states/u);
  const extraOnly = await run(undefined, undefined, '#ready', false);
  assert.equal(extraOnly.verdict.control.applied, false);
  assert.ok(extraOnly.verdict.findings.some(({ code }) => code === 'control_not_applied'));
  assert.equal(extraOnly.dispositions[1]?.at(-1), 'pass');
});

test('the owned proof file can name the store action that sends the create command', async () => {
  const create = { method: 'POST', path: actionPath('store.create') };
  const contents = JSON.parse(await shippedText());
  const read = async (command: typeof create) => readStorefrontProof(await application({
    'owned/storefront-proof.json': JSON.stringify({ ...contents, host: { commands: { create: command } } }),
  }));
  const proof = await read(create);
  assert.equal(proof.createCommand?.(create), true);
  assert.equal(proof.createCommand?.({ method: 'POST', path: actionPath('checkout.create') }), false);
  assert.equal(proof.createCommand?.({ ...create, method: 'GET' }), false);
  assert.equal(starterStorefrontCommands.create(create), false);
  for (const path of [create.path + '?extra=1', '/another-route', actionPath('checkout.create')]) {
    const error = await refusalOf(() => read({ ...create, path }));
    assert.equal(error.code, 'starter_storefront_create_matcher_invalid');
    assert.equal(error.path, 'owned/storefront-proof.json#host.commands.create');
  }
});

/** Each request the managed pages send: the operation and the source text of its call, up to the next request. */
async function managedRequests(): Promise<Array<{ file: string; operation: string; call: string }>> {
  const files = [...(await readdir(join(root, 'client/pages'))).map(name => join(root, 'client/pages', name)), join(root, 'client/purchase.ts'),
    join(root, 'shared/storefront-bindings.ts'), join(root, 'shared/checkout-continuation.ts'), join(root, 'shared/checkout-credentials.ts'), join(root, 'shared/checkout-flow.ts')];
  const found: Array<{ file: string; operation: string; call: string }> = [];
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const matches = [...source.matchAll(/(?:\b(?:act|actWithNewKey|simulateAction)\(\s*|operation:\s*)'([a-z]+\.[A-Za-z]+)'/g)];
    for (const [index, match] of matches.entries()) {
      const start = match.index!, next = matches[index + 1]?.index ?? source.length;
      found.push({ file: relative(root, file).split(sep).join('/'), operation: match[1]!, call: source.slice(start, Math.min(next, start + 400)) });
    }
  }
  return found;
}
test('K8b T8 row 11: every status read of the managed pages is a read operation, and no read carries a simulate', async () => {
  const requests = await managedRequests();
  const reads = requests.filter(item => /action:\s*'inspect'/.test(item.call) || ['checkout.read', 'checkout.continuation'].includes(item.operation));
  assert.ok(reads.length >= 4, JSON.stringify(reads));
  for (const item of reads) assert.ok(readOperations.includes(item.operation as Operation), `${item.file}: ${item.call}`);
  for (const item of requests.filter(entry => readOperations.includes(entry.operation as Operation))) {
    assert.doesNotMatch(item.call, /action:\s*'simulate'/, `${item.file}: ${item.call}`);
  }
  for (const file of [
    'client/pages/checkout-continuation-view.ts', 'client/pages/checkout-form-page.ts', 'client/pages/checkout.ts',
    'client/pages/storefront.ts', 'client/purchase.ts', 'shared/storefront-bindings.ts', 'shared/checkout-continuation.ts', 'shared/checkout-credentials.ts',
  ]) {
    assert.doesNotMatch(await readFile(join(root, file), 'utf8'), /'simulate'/, file);
  }
  // The payment-status page and the shared flow name a sandbox outcome group by its descriptor kind, never as a read action.
  for (const file of ['client/pages/checkout-completion-page.ts', 'shared/checkout-flow.ts']) {
    assert.doesNotMatch(await readFile(join(root, file), 'utf8'), /action:\s*'simulate'/, file);
  }
  // No browser witness waits for, or routes, a simulate the managed pages no longer send.
  for (const name of (await readdir(join(root, 'browser'))).filter(item => /\.(?:spec|proof)\.ts$|fixture\.ts$/.test(item))) {
    assert.doesNotMatch(await readFile(join(root, 'browser', name), 'utf8'), /postDataJSON\(\)\??\.action\s*[!=]==?\s*'simulate'/, name);
  }
  // Only the cart, checkout and payment-status pages show a storefront state; the account and repair pages, which send the
  // unmatched account.orders and payment.recover, show none, so those answers never report a scenario's outcome.
  const clientFiles = (await readdir(join(root, 'client'), { recursive: true })).filter(name => name.endsWith('.ts'));
  const stateRenderers: string[] = [];
  // A page shows a state through a storefront state anchor or the state line, whose anchor the shared flow chooses.
  for (const name of clientFiles) if (/storefrontAnchor\.state|\bstateLine\(/.test(await readFile(join(root, 'client', name), 'utf8'))) stateRenderers.push(name);
  assert.deepEqual(stateRenderers.sort(), [
    'pages/checkout-completion-page.ts',
    'pages/checkout-continuation-view.ts',
    'pages/checkout-form-page.ts',
    'pages/storefront.ts',
  ]);
  for (const name of clientFiles) {
    const source = await readFile(join(root, 'client', name), 'utf8');
    if (/'(?:account\.orders|payment\.recover)'/.test(source)) assert.ok(!stateRenderers.includes(name.split(sep).join('/')), name);
  }
  // The sandbox outcome groups post the sandbox operations.
  const posted = requests.filter(item => item.file === 'shared/checkout-flow.ts').map(item => item.operation);
  for (const operation of ['checkout.paymentSimulate', 'checkout.recoverySimulate', 'payment.simulate']) assert.ok(posted.includes(operation), operation);
});

// ---------------------------------------------------------------------------------------------------------------
// K9: the kit (and the runner spec, when present) holds nothing store-specific

function stringLiterals(source: string): string[] {
  const tokens = source.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g) ?? [];
  return tokens.filter(token => !token.startsWith('//') && !token.startsWith('/*')).map(token => token.slice(1, -1));
}
function storeSpecificFindings(source: string): string[] {
  const findings: string[] = [];
  const literals = stringLiterals(source);
  const routeValues = Object.values(routes).flatMap(value => Object.values(value) as string[]);
  for (const literal of literals) {
    if (literal.startsWith('/')) findings.push(`a string starting with /: ${literal}`);
    if (Object.keys(configurations).includes(literal)) findings.push(`a configuration id: ${literal}`);
    if (routeValues.includes(literal)) findings.push(`a route value: ${literal}`);
  }
  if (/\bgetBy[A-Z]/.test(source)) findings.push('a getBy locator');
  if (/\$\(/.test(source.replaceAll('${', ''))) findings.push('a $( locator');
  const selectors = literals.filter(literal => /\[[^\]]*\]/.test(literal));
  const builder = '[${sandboxOutcomeAttribute}="${value}"]';
  if (selectors.length !== 1 || selectors[0] !== builder) findings.push(`selector literals other than the one marker builder: ${JSON.stringify(selectors)}`);
  if (literals.some(literal => literal.includes(sandboxOutcomeAttribute))) findings.push('a literal marker attribute');
  const locatorCalls = source.match(/\blocator\(/g)?.length ?? 0;
  if (locatorCalls !== 1 || !/\bcounter\.locator\(/.test(source)) findings.push(`locator( calls other than the one counter call: ${locatorCalls}`);
  return findings;
}
test('K9: the kit holds no configuration id, route, path literal or locator beyond the one marker builder', async () => {
  const kit = await readFile(kitPath, 'utf8');
  assert.deepEqual(storeSpecificFindings(kit), []);
  const specSource = await readFile(join(root, 'browser/storefront-runner.spec.ts'), 'utf8').catch(() => null);
  if (specSource !== null) {
    assert.deepEqual(storeSpecificFindings(specSource).filter(item => !item.startsWith('selector literals') && !item.startsWith('locator(')), []);
  }
  // Negative witnesses: each planted pattern is found.
  for (const planted of [`'${routes.cart.en}'`, `'${firstConfiguration}'`, 'page.locator(selector)', `'[${sandboxOutcomeAttribute}="refused"]'`,
    '(value: string) => `[${sandboxOutcomeAttribute}="${value}"]`', 'page.getByRole(name)']) {
    assert.notDeepEqual(storeSpecificFindings(`${kit}\nconst planted = ${planted};\n`), [], planted);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// K10: the anchors every admitted scenario needs are rendered from storefrontAnchor by the managed pages

test('K10: every action and state of an admitted scenario is referenced from storefrontAnchor in client/pages or the shared checkout flow', async () => {
  const sources = [...await Promise.all((await readdir(join(root, 'client/pages'))).map(name => readFile(join(root, 'client/pages', name), 'utf8'))),
    await readFile(join(root, 'shared/checkout-flow.ts'), 'utf8')].join('\n');
  const admitted = storefrontScenarios.filter(item => expectedStorefrontResult(item, declared).result !== 'not_run');
  const actions = new Set<string>(), states = new Set<string>();
  for (const item of admitted) for (const step of item.steps) {
    if (step.kind === 'act') actions.add(step.action);
    if (step.kind === 'expect') {
      states.add(step.state);
      for (const offer of step.offers) actions.add(offer);
      for (const progress of Object.values(step.byPolicy ?? {})) { states.add(progress.state); for (const offer of progress.offers) actions.add(offer); }
    }
  }
  assert.ok(actions.size > 0 && states.size > 0);
  for (const name of actions) {
    assert.ok(Object.hasOwn(storefrontAnchor.action, name), name);
    assert.ok(sources.includes(`storefrontAnchor.action.${name}`), `action ${name}`);
  }
  for (const name of states) {
    assert.ok(Object.hasOwn(storefrontAnchor.state, name), name);
    assert.ok(sources.includes(`storefrontAnchor.state.${name}`), `state ${name}`);
  }
});

// ---------------------------------------------------------------------------------------------------------------
// K11: the shipped selection entries open a valid cart in their own mode

test('K11: each shipped selection entry parses into a cart the proof configuration accepts, in its mode', () => {
  const config = configurations[shippedStorefrontProof.configurations[0]!]!;
  const entries = shippedStorefrontProof.routes?.selectionEntry ?? {};
  assert.deepEqual(Object.keys(entries).sort(), ['one_time', 'subscription'].filter(mode => sellsMode(config, mode)));
  for (const [mode, path] of Object.entries(entries)) {
    const url = new URL(path, 'http://127.0.0.1');
    assert.equal(url.pathname, routes.cart[config.market.defaultLocale]);
    const parsed = parseSelectionEntry(config, url.searchParams);
    assert.equal(parsed.kind, 'read', path);
    if (parsed.kind !== 'read') continue;
    assert.equal(parsed.candidate.mode, mode);
    const valid = validateCart(config, parsed.candidate);
    assert.equal(valid.ok, true, `${mode}: ${JSON.stringify(valid)}`);
  }
});

test('K11: a store that sells one purchase mode gets a link for that mode only', async () => {
  for (const mode of ['one_time', 'subscription'] as const) {
    const config = structuredClone(selectDemoConfiguration());
    for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: [mode] });
    const { routes } = await buildShippedProofFromConfigurations({ [config.id]: config });
    assert.deepEqual(Object.keys(routes!.selectionEntry!), [mode]);
  }
});

test('selection entries skip out-of-stock SKUs, refuse when none are sellable, and recover after replenishment', async t => {
  const { profile } = useDemoConfiguration(t);
  const [first, second] = profile.offer.products;
  assert.ok(first && second);
  profile.offer.products = [first, second];
  profile.subscriptionOffers.classic.bySku = {
    [first.sku]: profile.subscriptionOffers.classic.bySku[first.sku] ?? [],
    [second.sku]: profile.subscriptionOffers.classic.bySku[second.sku] ?? [],
  };

  // Leading product out of stock: shipped proof picks the next sellable SKU for each offered mode.
  profile.purchase.stock.quantities = { [first.sku]: 0, [second.sku]: 5 };
  const skipped = await buildShippedProofFromConfigurations({ [profile.id]: profile });
  assert.match(skipped.routes!.selectionEntry!.one_time!, new RegExp(`line=${encodeURIComponent(`${second.sku}:`)}`, 'u'));
  assert.match(skipped.routes!.selectionEntry!.subscription!, new RegExp(`line=${encodeURIComponent(`${second.sku}:`)}`, 'u'));

  // An existing proof file pointing at a zero-stock SKU is refused with four-part guidance.
  const staleProof = JSON.stringify({
    ...demoStorefrontProof,
    configurations: [profile.id],
    routes: {
      ...demoStorefrontProof.routes,
      selectionEntry: {
        one_time: `/cart?mode=one_time&line=${encodeURIComponent(`${first.sku}:1`)}`,
        subscription: `/cart?mode=subscription&line=${encodeURIComponent(`${first.sku}:1`)}`,
      },
    },
  });
  const staleError = await refusalOf(async () => readStorefrontProof(await application({ 'owned/storefront-proof.json': staleProof })));
  assertFourParts(staleError, 'starter_storefront_selection_unsellable');
  assert.match(staleError.observed, new RegExp(first.sku, 'u'));
  assert.match(staleError.fix, /stock above 0|replenish/u);

  // Repeated zero-stock SKUs in per_line entries are deduplicated in the refusal text.
  const perLineProof = JSON.stringify({
    ...demoStorefrontProof,
    configurations: [profile.id],
    routes: {
      ...demoStorefrontProof.routes,
      selectionEntry: {
        one_time: `/cart?mode=one_time&line=${encodeURIComponent(`${second.sku}:1`)}`,
        subscription: `/cart?mode=per_line&line=${encodeURIComponent(`a:subscription:${first.sku}:1`)}&line=${encodeURIComponent(`b:one_time:${first.sku}:1`)}`,
      },
    },
  });
  profile.purchase.stock.quantities = { [first.sku]: 0, [second.sku]: 5 };
  const perLineError = await refusalOf(async () => readStorefrontProof(await application({ 'owned/storefront-proof.json': perLineProof })));
  assertFourParts(perLineError, 'starter_storefront_selection_unsellable');
  assert.match(perLineError.observed, new RegExp(`out-of-stock SKU: ${first.sku}\\.$`, 'u'));

  // All products for an offered mode out of stock: refuse rather than emit an unsellable SKU, using the tier's recheck.
  profile.purchase.stock.quantities = { [first.sku]: 0, [second.sku]: 0 };
  const emptyError = await refusalOf(() => buildShippedProofFromConfigurations({ [profile.id]: profile }, 'fixture_preview'));
  assertFourParts(emptyError, 'starter_storefront_selection_unsellable');
  assert.match(emptyError.fix, /stock above 0|replenish/u);
  assert.equal(emptyError.recheck, 'Run `npm run proof:fixture` again.');

  // Absent proof file (ENOENT) re-evaluates live configurations with the requested tier rather than a stale snapshot.
  const defaultConfig = configurations[firstConfiguration]!;
  const originalDefaultStock = structuredClone(defaultConfig.purchase.stock.quantities);
  try {
    defaultConfig.purchase.stock.quantities = Object.fromEntries(defaultConfig.offer.products.map(({ sku }) => [sku, 0]));
    const absentError = await refusalOf(async () => readStorefrontProof(await application(), 'fixture_preview'));
    assertFourParts(absentError, 'starter_storefront_selection_unsellable');
    assert.equal(absentError.recheck, 'Run `npm run proof:fixture` again.');
  } finally {
    defaultConfig.purchase.stock.quantities = originalDefaultStock;
  }

  // Replenishing stock restores both shipped proof generation and reading the existing proof file.
  profile.purchase.stock.quantities = { [first.sku]: 10, [second.sku]: 5 };
  const recovered = await buildShippedProofFromConfigurations({ [profile.id]: profile });
  assert.match(recovered.routes!.selectionEntry!.one_time!, new RegExp(`line=${encodeURIComponent(`${first.sku}:`)}`, 'u'));
  const loaded = await readStorefrontProof(await application({ 'owned/storefront-proof.json': staleProof }));
  assert.equal(loaded.source, 'file');
});

test('multi-configuration proof succeeds for a sellable non-first configuration and module import never crashes on zero stock', async t => {
  const firstId = firstConfiguration;
  const firstConfig = configurations[firstId]!;
  const secondId = Object.hasOwn(configurations, 'sellable-alt') ? 'sellable-alt-2' : 'sellable-alt';
  const secondConfig = structuredClone(selectDemoConfiguration());
  secondConfig.id = secondId;
  const originalStock = structuredClone(firstConfig.purchase.stock.quantities);
  configurations[secondId] = secondConfig;
  t.after(() => {
    firstConfig.purchase.stock.quantities = originalStock;
    delete configurations[secondId];
  });
  firstConfig.purchase.stock.quantities = Object.fromEntries(firstConfig.offer.products.map(({ sku }) => [sku, 0]));
  assert.ok(secondConfig.offer.products.every(({ sku }) => (secondConfig.purchase.stock.quantities[sku] ?? 0) > 0));

  const secondProof = await buildShippedProofFromConfigurations({ [secondId]: secondConfig });
  const proof = await readStorefrontProof(await application({ 'owned/storefront-proof.json': JSON.stringify(secondProof) }));
  assert.equal(proof.source, 'file');
  assert.equal(proof.configuration, secondId);

  const fixtureError = await refusalOf(() => buildShippedProofFromConfigurations({ [firstId]: firstConfig, [secondId]: secondConfig }, 'fixture_preview'));
  assertFourParts(fixtureError, 'starter_storefront_selection_unsellable');
  assert.equal(fixtureError.recheck, 'Run `npm run proof:fixture` again.');

  // Importing the proof kit in a fresh process with zero stock on every local configuration must not throw at module load.
  await mkdir(join(root, '.context'), { recursive: true });
  const scratch = await mkdtemp(join(root, '.context/proof-zero-stock-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  await writeFile(join(scratch, 'package.json'), '{"type":"module"}');
  for (const path of ['client-unit.mjs', 'host', 'shared', 'owned', 'installation', 'browser/storefront-proof-kit.ts', 'browser/external-gate-guard.ts']) {
    await cp(join(root, path), join(scratch, path), { recursive: true });
  }
  const storeConfigPath = join(scratch, 'owned/store.config.ts');
  await writeFile(join(scratch, 'owned/store.config.base.ts'), await readFile(storeConfigPath, 'utf8'));
  await writeFile(storeConfigPath, [
    "import * as base from './store.config.base.ts';",
    "export * from './store.config.base.ts';",
    'export const configurations = Object.fromEntries(Object.entries(base.configurations).map(([id, config]) => [',
    '  id,',
    '  { ...config, purchase: { ...config.purchase, stock: { ...config.purchase.stock, quantities: Object.fromEntries(config.offer.products.map(({ sku }) => [sku, 0])) } } },',
    ']));',
  ].join('\n'));
  const imported = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "const kit = await import('./browser/storefront-proof-kit.ts'); process.stdout.write(JSON.stringify({ hasSelection: Boolean(kit.shippedStorefrontProof.routes?.selectionEntry) }));"],
  { cwd: scratch, encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  assert.deepEqual(JSON.parse(imported.stdout), { hasSelection: false });
});

test('K11: a minimum above the line limit gets a link with several products that checkout accepts', async () => {
  const config = structuredClone(selectDemoConfiguration());
  Object.assign(config.offer, { minUnits: 120, maxUnits: 150 });
  for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: ['one_time'] });
  const { routes } = await buildShippedProofFromConfigurations({ [config.id]: config });
  const parsed = parseSelectionEntry(config, new URL(routes!.selectionEntry!.one_time!, 'http://127.0.0.1').searchParams);
  assert.ok(parsed.kind === 'read');
  assert.equal(parsed.candidate.lines.length, 2);
  assert.equal(parsed.candidate.lines.reduce((units, line) => units + line.quantity, 0), 120);
  const valid = validateCart(config, parsed.candidate);
  assert.equal(valid.ok, true, JSON.stringify(valid));
});

test('K11: the smallest cart follows the plan lines and quantities, and is absent when no cart reaches the minimum', () => {
  const product = (sku: string, mode = 'subscription') => ({ sku, permittedPurchaseModes: [mode] });
  const offer = (minUnits: number, products: ReturnType<typeof product>[]) => ({ minUnits, maxUnits: 1000, products, cadenceDays: [30, 60], defaultCadenceDays: 30 });
  const plan = (maximumBaseLines: number, bySku: SubscriptionOffer['bySku']): SubscriptionOffer => ({ days: set(30, 60), defaultDays: 30, minimumBaseUnits: 1,
    maximumUnits: 1000, maximumBaseLines, maximumAddonLines: 1, bySku });
  const three = [product('A'), product('B'), product('C')];
  const rules = { A: [{ days: set(30, 60), quantities: set(10) }], B: [{ days: set(30, 60), quantities: set(30) }], C: [{ days: set(60), quantities: set(50) }] };
  assert.deepEqual(minimumCart(offer(30, three), plan(2, rules), 'subscription'), { cadence: 30, lines: [{ sku: 'B', quantity: 30 }] });
  assert.deepEqual(minimumCart(offer(35, three), plan(2, rules), 'subscription'), { cadence: 60, lines: [{ sku: 'C', quantity: 50 }] });
  assert.deepEqual(minimumCart(offer(75, three), plan(2, rules), 'subscription'), { cadence: 60, lines: [{ sku: 'B', quantity: 30 }, { sku: 'C', quantity: 50 }] });
  assert.equal(minimumCart(offer(85, three), plan(2, rules), 'subscription'), undefined);
  assert.equal(minimumCart(offer(85, three), plan(3, rules), 'subscription')?.lines.length, 3);
  assert.equal(minimumCart(offer(1, three), undefined, 'subscription'), undefined);
  // The plan admits an interval that the offer does not list, and a product that sells only there.
  const late = { ...plan(2, { A: [{ days: set(90), quantities: set(10) }] }), days: set(30, 90) };
  assert.deepEqual(minimumCart(offer(10, [product('A')]), late, 'subscription'), { cadence: 90, lines: [{ sku: 'A', quantity: 10 }] });
  assert.equal(minimumCart(offer(10, [product('A')]), { ...late, checkoutDays: set(30) }, 'subscription'), undefined);
  // The plan's own minimum counts when it is higher, and no cart may pass the maximum.
  assert.deepEqual(minimumCart(offer(1, three), { ...plan(2, rules), minimumBaseUnits: 25 }, 'subscription'), { cadence: 30, lines: [{ sku: 'B', quantity: 30 }] });
  assert.equal(minimumCart({ ...offer(75, three), maxUnits: 79 }, plan(2, rules), 'subscription'), undefined);
  assert.equal(minimumCart(offer(75, three), { ...plan(2, rules), maximumUnits: 79 }, 'subscription'), undefined);
  assert.equal(minimumCart(offer(100, [product('A', 'one_time')]), undefined, 'one_time'), undefined);
  assert.deepEqual(minimumCart(offer(198, [product('A', 'one_time'), product('B', 'one_time')]), undefined, 'one_time')?.lines.map(line => line.quantity), [99, 99]);
});

test('a store runs every scenario it can sell: one-time scenarios move to its subscription cart, subscription scenarios are left out', () => {
  const only = (mode: 'one_time' | 'subscription') => {
    const config = structuredClone(selectDemoConfiguration());
    for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: [mode] });
    return storefrontScenarios.map(item => storeScenario(item, config));
  };
  assert.deepEqual(storefrontScenarios.map(item => storeScenario(item, selectDemoConfiguration())), storefrontScenarios);
  assert.deepEqual(only('one_time'), storefrontScenarios.map(item => item.purchaseMode === 'one_time' ? item : undefined));
  const moved = only('subscription');
  assert.deepEqual(moved.map(item => item?.id), storefrontScenarios.map(({ id }) => id));
  assert.ok(moved.every(item => item?.purchaseMode === 'subscription'));
  assert.doesNotMatch(JSON.stringify(moved.map(item => [item!.steps, item!.control])), /quote_ready/u);
  for (const [index, item] of storefrontScenarios.entries()) {
    assert.deepEqual([moved[index]!.safety, moved[index]!.budget, moved[index]!.steps.length], [item.safety, item.budget, item.steps.length], item.id);
  }
});

const unsoldStores: [name: string, unsold: 'one_time' | 'subscription', admitted: boolean, change: (config: StoreConfig) => void][] = [
  ['one unit', 'subscription', true, () => {}],
  ['one unit', 'one_time', true, () => {}],
  ['several lines for 100 units', 'subscription', true, ({ offer, subscriptionOffers: { classic } }) => {
    Object.assign(offer, { minUnits: 100, maxUnits: 100 }); Object.assign(classic, { maximumUnits: 100 });
  }],
  ['several lines for 100 units', 'one_time', true, ({ offer, subscriptionOffers: { classic } }) => {
    Object.assign(offer, { minUnits: 100, maxUnits: 100 }); Object.assign(classic, { maximumUnits: 100 });
  }],
  ['an interval other than the default', 'subscription', true, ({ offer, subscriptionOffers: { classic } }) => {
    const days = offer.cadenceDays.find(day => day !== classic.defaultDays)!;
    for (const [sku, rules] of Object.entries(classic.bySku)) Object.assign(classic.bySku, { [sku]: rules.map(rule => ({ ...rule, days: set(days) })) });
  }],
  // One line holds at most 99 units, so no subscription cart can reach 100.
  ['100 units but one subscription line', 'subscription', false, ({ offer, subscriptionOffers: { classic } }) => {
    Object.assign(offer, { minUnits: 100, maxUnits: 100 }); Object.assign(classic, { maximumBaseLines: 1 });
  }],
  ['no plan rule for a product', 'subscription', false, ({ subscriptionOffers: { classic } }) => { Object.assign(classic, { bySku: {} }); }],
];
for (const [name, unsold, admitted, change] of unsoldStores) {
  test(`both hosts refuse the ${unsold} mode a store does not sell for that reason: ${name}`, async () => {
    const config = structuredClone(selectDemoConfiguration());
    change(config);
    const permit = (...modes: string[]) => { for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: modes }); };
    permit(unsold === 'one_time' ? 'subscription' : 'one_time');
    assertConfig(config);
    const cart = unsoldModeCart(config, unsold);
    const refused = validateCheckoutCart(config, cart);
    assert.ok(!refused.ok);
    assert.equal(refused.issues[0]!.code, 'purchase_mode_unavailable');
    if (admitted) assert.deepEqual([...new Set(refused.issues.map(issue => issue.code))], ['purchase_mode_unavailable']);
    const context = { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'unsold-mode' };
    const clock = Date.parse('2026-01-01T10:00:00Z');
    const fixture = fixtureActions(createFixtureBindings({ state: 'browse.default', clock: { now: () => clock }, identifierSeed: 'unsold' }), 'unsold', config, clock, false).bindings;
    const native: ApplicationBindings = { actions: { 'offer.validate': async () => assert.fail('a refused cart reached the native quote') },
      authenticate: async () => context.actor, close: async () => {} };
    const [simulated, installed] = await Promise.all([fixture, native].map(bindings =>
      dispatchAction(bindings, 'offer.validate', { cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY }, context)));
    assert.deepEqual(simulated, installed);
    assert.partialDeepStrictEqual(installed, { ok: false, code: 'purchase_mode_unavailable', issues: [{ code: 'product_not_sold', subject: refused.issues[0]!.sku }] });
    // The same cart is orderable once the store sells the mode, where its plan admits any cart.
    permit('one_time', 'subscription');
    assert.equal(validateCheckoutCart(config, cart).ok, admitted);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// K12 and K12b: the sandbox outcome marker

class FakeNode {
  readonly attributes = new Map<string, string>();
  readonly children: FakeNode[] = [];
  className = '';
  disabled = false;
  readonly tag: string;
  readonly text: string;
  constructor(tag: string, text = '') { this.tag = tag; this.text = text; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  hasAttribute(name: string) { return this.attributes.has(name); }
  appendChild(child: FakeNode) { this.children.push(child); return child; }
  addEventListener() {}
  replaceChildren(...nodes: FakeNode[]) { this.children.splice(0, this.children.length, ...nodes); }
  all(): FakeNode[] { return [this, ...this.children.flatMap(child => child.all())]; }
}
test('K12: actionForm sets the marker on the submit button only when sandboxOutcome is given', async t => {
  const globals: Array<[string, unknown]> = [
    ['document', { createElement: (tag: string) => new FakeNode(tag), createTextNode: (text: string) => new FakeNode('#text', text) }],
    ['Node', FakeNode],
  ];
  for (const [name, value] of globals) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => { if (previous) Object.defineProperty(globalThis, name, previous); else Reflect.deleteProperty(globalThis, name); });
  }
  const { actionForm } = await import('../client/forms.ts');
  const context = { t: (key: string) => key, locale: 'en' } as never;
  const nodes = (form: unknown) => (form as FakeNode).all();
  const submitOf = (form: unknown) => nodes(form).find(node => node.tag === 'button' && node.getAttribute('type') === 'submit')!;
  for (const outcome of ['captured', 'refused', 'expired', 'indeterminate'] as const) {
    const marked = actionForm(context, { operation: 'checkout.paymentSimulate', submit: 'simulatePaid', sandboxOutcome: outcome });
    assert.equal(submitOf(marked).getAttribute(sandboxOutcomeAttribute), outcome);
    assert.equal(nodes(marked).filter(node => node.hasAttribute(sandboxOutcomeAttribute)).length, 1);
  }
  const plain = actionForm(context, { operation: 'checkout.tokenPay', submit: 'recoveryPay' });
  assert.equal(nodes(plain).some(node => node.hasAttribute(sandboxOutcomeAttribute)), false);
  assert.equal(sandboxOutcomeAttribute, 'data-starter-sandbox-outcome');
});

test('K12b: the payment-status page renders its three simulate groups into one state section, one group at a time', async () => {
  const source = await readFile(join(root, 'client/pages/checkout-completion-page.ts'), 'utf8');
  const flow = await readFile(join(root, 'shared/checkout-flow.ts'), 'utf8');
  // The shared flow offers each group from the branch that reads its attempt, as one descriptor of the four distinct
  // outcomes; test/checkout-flow.test.ts drives each branch and its posted operation.
  assert.match(flow, /export const simulatedOutcomes: readonly SimulatedOutcome\[\] = Object\.freeze\(\['captured', 'refused', 'expired', 'indeterminate'\]\);/);
  assert.equal(flow.split("simulateAction('").length - 1, 3);
  const groups = [
    { operation: 'checkout.recoverySimulate', branch: 'const showStarted' },
    { operation: 'checkout.paymentSimulate', branch: "['dispatched', 'indeterminate'].includes(String(value.state))" },
    { operation: 'payment.simulate', branch: "const declined = paymentStatusView(value, inspected.token) === 'declined';" },
  ];
  for (const group of groups) {
    const at = flow.indexOf(`simulateAction('${group.operation}'`);
    assert.ok(at > 0, group.operation);
    const branch = flow.lastIndexOf(group.branch, at);
    assert.ok(branch >= 0 && at - branch < 1200, `${group.operation} is offered inside ${group.branch}`);
  }
  // Only the payment-status page renders simulate groups: one form per outcome, each submit with its marker.
  assert.equal(source.split('sandboxOutcomeAttribute').length - 1, 2);
  assert.match(source, /if \(options\.outcome\) submit\.setAttribute\(sandboxOutcomeAttribute, options\.outcome\);/);
  assert.match(source, /const views = action\.outcomes\.map\(outcome => \[outcome, actionView\(context, \{\s*submit: simulateLabels\[outcome\], outcome,/);
  // The state section is written only by rebuild, whose every branch replaces the whole section, and rebuild runs once
  // per new payment view: a later view removes an earlier group, so at most one group is present at a time.
  const start = source.indexOf('export function completionPage'), end = source.indexOf('\nexport function', start + 1);
  const page = source.slice(start, end);
  const rebuildAt = page.indexOf('  function rebuild('), renderAt = page.indexOf('  const render = () => {');
  assert.ok(rebuildAt > 0 && renderAt > rebuildAt);
  const writes = [...page.matchAll(/\bstate\.(?:replaceChildren|append|appendChild|prepend|insertBefore|innerHTML)\b|mountCardView\(context, state,/g)];
  assert.ok(writes.length > 0);
  for (const write of writes) assert.ok(write.index! > rebuildAt && write.index! < renderAt, write[0]);
  assert.equal(page.split('state.append').length - 1, 0);
  assert.equal(page.split('rebuild(').length - 1, 2);
  assert.match(page, /if \(snapshot\.paymentView !== drawnView\) \{\s*drawnView = snapshot\.paymentView;\s*rebuild\(snapshot\.payment\);/);
});

// ---------------------------------------------------------------------------------------------------------------
// K13: one action-path builder

test('K13: act requests actionPath(operation), the host routes it, and no other production module builds one', async () => {
  assert.equal(actionPath('checkout.create'), '/api/actions/checkout.create');
  const original = globalThis.fetch;
  const seen: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => { seen.push(String(url)); return new Response(JSON.stringify({ ok: true, value: null })); }) as typeof fetch;
  try { await act('checkout.read', {}, 'k13-command-identity-0001'); } finally { globalThis.fetch = original; }
  assert.deepEqual(seen, [actionPath('checkout.read')]);
  const { createApplication } = await import('../host/server.ts');
  const { pendingBindings } = await import('../host/bindings.ts');
  const server = createApplication(pendingBindings()).listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const status = await new Promise<number>((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port: address.port, path: actionPath('application.status'), method: 'POST',
        headers: { Host: '127.0.0.1:4319', Origin: 'http://127.0.0.1:4319', 'X-Starter-Request': '1', 'Content-Type': 'application/json', 'Idempotency-Key': 'k13-command-identity-0002' } },
      response => { response.resume(); response.on('end', () => resolve(response.statusCode!)); });
      outgoing.on('error', reject);
      outgoing.end('{}');
    });
    assert.equal(status, 200);
  } finally { server.close(); }
  // Production modules: everything the application runs, outside tests, browser specs and documentation.
  const production: string[] = [];
  async function collect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        // Tests, specs, documentation, owned files and tool output (dependencies, builds, reports, hidden directories).
        if (!entry.name.startsWith('.') && !['node_modules', 'dist', 'test', 'browser', 'docs', 'artifacts', 'public', 'release-inputs', 'owned',
          'coverage', 'playwright-report', 'test-results', 'blob-report'].includes(entry.name)) await collect(path);
      } else if (/\.(?:ts|mts|mjs|js|cjs)$/.test(entry.name)) production.push(path);
    }
  }
  await collect(root);
  const builders: string[] = [];
  for (const path of production) if ((await readFile(path, 'utf8')).includes('/api/actions/')) builders.push(relative(root, path).split(sep).join('/'));
  // shared/action-path.ts builds the path; host/server.ts reads it from the request (proven above to accept actionPath).
  assert.deepEqual(builders.sort(), ['host/server.ts', 'shared/action-path.ts']);
});

// ---------------------------------------------------------------------------------------------------------------
// K14: build identity

test('a verdict checks the observed serving build for the owned path', async () => {
  const target = scenario('owned_client', ['declined'], 'block_read');
  const app = await application({
    'owned/storefront-proof.json': JSON.stringify({ ...shippedStorefrontProof, host: {
      client: { directory: 'owned/client', buildCommand: 'npm run build', outputDirectory: 'dist', paths: ['/configure'] },
    } }),
  });
  const selected = await readStorefrontProof(app);
  const digest = 'sha256:' + 'd'.repeat(64);
  const build = { ...identity.build, proofFile: selected.digest,
    clients: [...identity.build.clients, { name: 'owned', digest }] };
  const expected = expectedStorefrontResult(target, declared);
  const run = { ...runOf(target), proof: selected, identity: { ...identity, build } };
  const verdict = (observed: string) => verdictFor(target, 'passed', [], v => {
    v.build = build;
    v.steps[0] = { ...v.steps[0]!, path: '/configure', clientBuild: observed } as typeof v.steps[number];
  });
  assert.deepEqual(judgeStorefrontVerdict(expected, verdict(`owned:${digest}`), run), { ok: true });
  assert.match(JSON.stringify(judgeStorefrontVerdict(expected, verdict(`managed:${clientDigest}`), run)), /clients_mismatch/u);
});

test('K14: the build identity names the installed packages, the managed client digest and the proof file', async () => {
  const integrity = 'sha512-' + 'e'.repeat(86) + '==';
  const lock = { packages: { 'node_modules/@openlup/core': { version: '7.0.0', integrity },
    'node_modules/@openlup/outbox': { version: '7.0.0' }, 'node_modules/@openlup/platform': { version: '7.0.1' } } };
  const directory = await application({
    'dist/index.html': '<!doctype html>', 'dist/assets/app.js': 'console.log(1)', 'dist/assets/nested/deep.css': 'body{}',
    'node_modules/@openlup/core/package.json': JSON.stringify({ name: '@openlup/core', version: '7.0.0' }),
    'node_modules/@openlup/outbox/package.json': JSON.stringify({ name: '@openlup/outbox', version: '7.0.0' }),
    'node_modules/@openlup/platform/package.json': JSON.stringify({ name: '@openlup/platform', version: '7.0.1' }),
    'package-lock.json': JSON.stringify(lock),
  });
  async function listed(directoryPath: string): Promise<Array<{ path: string; bytes: Uint8Array }>> {
    const files: Array<{ path: string; bytes: Uint8Array }> = [];
    for (const entry of await readdir(directoryPath, { withFileTypes: true, recursive: true })) {
      if (!entry.isFile()) continue;
      const full = join(entry.parentPath, entry.name);
      files.push({ path: relative(directoryPath, full).split(sep).join('/'), bytes: await readFile(full) });
    }
    return files;
  }
  const shipped: StorefrontProof = { source: 'shipped', proofFile: shippedStorefrontProof, digest: null, configuration: firstConfiguration };
  const first = await storefrontBuildIdentity(directory, shipped);
  assert.deepEqual(first.build.packages, [
    { name: '@openlup/core', version: '7.0.0', integrity },
    { name: '@openlup/outbox', version: '7.0.0' },
    { name: '@openlup/platform', version: '7.0.1' },
  ]);
  assert.equal(first.build.source, 'claimed');
  assert.equal(first.build.proofFile, null);
  assert.deepEqual(first.harness, { runnerVersion: '7.0.1' });
  assert.deepEqual(first.build.clients, [{ name: 'managed', digest: await digestStorefrontFiles(await listed(join(directory, 'dist'))) }]);
  await writeFile(join(directory, 'dist/assets/added.js'), '1');
  const second = await storefrontBuildIdentity(directory, { ...shipped, source: 'file', digest: proofDigest });
  assert.notEqual(second.build.clients[0]!.digest, first.build.clients[0]!.digest);
  assert.equal(second.build.proofFile, proofDigest);
  assertFourParts(await refusalOf(async () => storefrontBuildIdentity(await application(), shipped)), 'starter_storefront_build_identity_unavailable');
});

// ---------------------------------------------------------------------------------------------------------------
// K15: verdict file

test('K15: one verdict file per run, owner-only, parsing as a verdict, with nothing the kit adds', async () => {
  const directory = await application();
  const target = scenario('admitted', ['declined'], 'block_read');
  const key = 'secret-command-key-0001';
  const verdict = verdictFor(target, 'passed', [], v => { v.steps[0]!.commands = [{ operation: 'create', ordinal: 0, key: { present: true, sameAs: null } }]; });
  const path = await writeStorefrontVerdict(directory, verdict);
  assert.equal(path, join(directory, '.context/storefront-verdicts', `admitted.${width}.${runId}.json`));
  const text = await readFile(path, 'utf8');
  assert.equal(text, serializeStorefrontVerdict(verdict));
  assert.equal(parseStorefrontVerdict(text).ok, true);
  assert.ok(!text.includes(key));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(directory, '.context/storefront-verdicts'))).mode & 0o777, 0o700);
  // A run writes its file once.
  await assert.rejects(writeStorefrontVerdict(directory, verdict));
});

// ---------------------------------------------------------------------------------------------------------------
// K16: runner isolation check

test('K16: a page handle without clearClientState refuses naming the installed version', async () => {
  const error = await refusalOf(() => assertRunnerIsolates({} as never, '1.4.0'));
  assertFourParts(error, 'starter_storefront_runner_unisolated');
  assert.match(error.observed, /1\.4\.0/);
  assert.match(error.fix, /clearClientState/);
  assertFourParts(await refusalOf(() => assertRunnerIsolates({ clearClientState: true } as never, '1.4.0')), 'starter_storefront_runner_unisolated');
  assert.doesNotThrow(() => assertRunnerIsolates({ clearClientState: async () => {} } as never, '9.0.0'));
});

// ---------------------------------------------------------------------------------------------------------------
// P12: the per-test time limit grows with the scenario's steps

test('P12: each catalogue scenario gets (steps + 1) x 13 s x 2 + 30 s, never below the default test limit', () => {
  for (const item of storefrontScenarios) {
    assert.equal(storefrontTestTimeoutMs(item), (item.steps.length + 1) * 13_000 * 2 + 30_000, item.id);
    assert.ok(storefrontTestTimeoutMs(item) > 60_000, item.id);
  }
  const longer = { steps: [...storefrontScenarios[0]!.steps, ...storefrontScenarios[0]!.steps] };
  assert.ok(storefrontTestTimeoutMs(longer) > storefrontTestTimeoutMs(storefrontScenarios[0]!));
});

// ---------------------------------------------------------------------------------------------------------------
// P11 / T5 rows 3-8 and 10: the proof run's exit and output, over prepared manifests and verdict files

const tag = 'proof-run-0001';
const admitted = scenario('admitted', [], 'block_read');
const safety = scenario('safety', [], 'none');
const unreachable = scenario('unreachable', ['activation_pending'], 'block_read');
const pristine = [admitted, safety, unreachable];
const pristineVerdicts = () => [verdictFor(admitted, 'passed'), verdictFor(safety, 'safety_only'), verdictFor(unreachable, 'not_run', notAdmittedFindings())];

async function proofRun(verdicts: StorefrontVerdict[], { unrecorded = [], scenarios = pristine, playwrightExit = 0, ...selection }: {
  unrecorded?: StorefrontVerdict[]; scenarios?: readonly StorefrontScenario[]; playwrightExit?: number;
  tier?: 'fixture_preview'; widths?: readonly number[];
} = {}) {
  const directory = await application();
  for (const verdict of verdicts) {
    await writeStorefrontVerdict(directory, verdict);
    await recordStorefrontRun(directory, tag, { runId: verdict.runId, scenario: verdict.scenario, width: verdict.width! });
  }
  for (const verdict of unrecorded) await writeStorefrontVerdict(directory, verdict);
  return { directory, report: await storefrontProofReport(directory, tag, { proof, identity, scenarios, playwrightExit, ...selection }) };
}
const withRun = (verdict: StorefrontVerdict, id: string) => ({ ...verdict, runId: id });

test('P11 T5 row 3: every expected verdict green exits 0 with the summary and the declared tier_unreachable line', async () => {
  const { report } = await proofRun(pristineVerdicts());
  assert.equal(report.exitCode, 0, report.text);
  assert.match(report.text, /^storefront proof: tier postgres_sandbox; .*; 1 passed, 1 safety_only, 1 not_run \(declared\), 0 other$/mu);
  assert.match(report.text, /unreachable at 1280: tier_unreachable \(whole scenario\)/u);
});

test('the report names the scenarios that a one-time store leaves out, and a run with none left is red', async () => {
  const store = structuredClone(selectDemoConfiguration());
  for (const product of store.offer.products) Object.assign(product, { permittedPurchaseModes: ['one_time'] });
  const oneTime = { ...proof, configuration: store.id, configurations: { [store.id]: store } };
  const recurring = { ...scenario('recurring', [], 'block_read'), purchaseMode: 'subscription' as const };
  const directory = await application();
  const verdict = verdictFor(admitted, 'passed');
  await writeStorefrontVerdict(directory, verdict);
  await recordStorefrontRun(directory, tag, { runId: verdict.runId, scenario: verdict.scenario, width: verdict.width! });
  const report = await storefrontProofReport(directory, tag, { proof: oneTime, identity, scenarios: [admitted, recurring], playwrightExit: 0 });
  assert.match(report.text, /configures no subscription products: recurring$/mu);
  const none = await storefrontProofReport(directory, tag, { proof: oneTime, identity, scenarios: [recurring], playwrightExit: 0 });
  assert.equal(none.exitCode, 1);
  assert.match(none.text, /no requested scenario applies to this store/u);
  assert.deepEqual([report.notApplicable, none.notApplicable], [['recurring'], ['recurring']]);
});

test('the publish gate requires exactly the registered scenarios that the store can run', () => {
  const required = (store: StoreConfig, scenarioId?: string) => {
    const notApplicable = storefrontScenarios.filter(item => !storeScenario(item, store)).map(({ id }) => id);
    return publishGateFlows(storefrontFlows, 'fixture_preview', notApplicable, scenarioId)
      .flatMap(flow => flow.tiers.flatMap(tier => tier.scenarios.map(({ id }) => id))).sort();
  };
  const selling = (...permittedPurchaseModes: ('one_time' | 'subscription')[]) => {
    const store = structuredClone(selectDemoConfiguration());
    for (const product of store.offer.products) Object.assign(product, { permittedPurchaseModes });
    return store;
  };
  const registered = storefrontFlows.flatMap(flow => flow.tiers.filter(({ id }) => id === 'fixture_preview')
    .flatMap(tier => tier.scenarios.map(({ id }) => id))).sort();
  const recurring = new Set(storefrontScenarios.filter(item => item.purchaseMode === 'subscription').map(({ id }) => id));
  assert.ok(registered.some(id => recurring.has(id)));
  assert.deepEqual(required(selling('one_time', 'subscription')), registered);
  assert.deepEqual(required(selling('subscription')), registered);
  assert.deepEqual(required(selling('one_time')), registered.filter(id => !recurring.has(id)));
  assert.deepEqual([...new Set(required(selling('one_time'), 'stale_quote'))], ['stale_quote']);
});

test('verification reports the purchase modes of each configuration', async () => {
  const { storefront } = await createVerificationInput();
  assert.deepEqual(storefront?.purchaseModes, Object.fromEntries(Object.entries(configurations).map(([id, config]) =>
    [id, (['one_time', 'subscription'] as const).filter(mode => config.offer.products.some(product => product.permittedPurchaseModes.includes(mode)))])));
});

test('verification reports an unbuilt owned client as client-unbuilt while storefrontBuildIdentity still refuses it', async () => {
  const store = structuredClone(selectDemoConfiguration());
  const baseProof = await buildShippedProofFromConfigurations({ [store.id]: store });
  const unbuiltProof = {
    ...baseProof,
    host: { client: { directory: 'owned/client', buildCommand: 'vite build', outputDirectory: 'dist', paths: 'all' as const } },
  };
  const app = await application({
    ...verificationPackages,
    'owned/storefront-proof.json': JSON.stringify(unbuiltProof),
    'owned/client/src/main.tsx': 'export {};\n',
  });
  const input = await createVerificationInput(app, undefined, undefined, { configurations: { [store.id]: store } });
  assert.equal(input.candidate.artifact, 'client-unbuilt');
  assert.deepEqual(input.storefront?.build?.clients, []);
  const readProof = await readStorefrontProof(app);
  const missing = await refusalOf(() => storefrontBuildIdentity(app, readProof));
  assertFourParts(missing, 'starter_storefront_build_identity_unavailable');
  assert.match(missing.observed, /owned\/client\/dist/u);
});

test('the mixed purchase link takes products that sell in the modes it needs', async () => {
  const store = structuredClone(selectDemoConfiguration());
  Object.assign(store.offer, { purchaseSelectionVersion: 2 });
  const file = await buildShippedProofFromConfigurations({ [store.id]: store });
  const skus = async (modes: readonly (readonly ('one_time' | 'subscription')[])[]) => {
    store.offer.products.forEach((product, index) => Object.assign(product, { permittedPurchaseModes: modes[index] ?? modes.at(-1) }));
    const { routes } = await checkoutProofFile(file, store);
    return routes === file.routes ? 'unchanged' : new URLSearchParams(routes!.selectionEntry!.subscription!.split('?')[1]).getAll('line').map(line => line.split(':')[2]);
  };
  const [first, second, third] = store.offer.products.map(product => product.sku);
  assert.deepEqual(await skus([['one_time', 'subscription']]), [first, first, second]);
  assert.deepEqual(await skus([['one_time'], ['one_time', 'subscription'], ['subscription']]), [second, second, first]);
  assert.ok(third);
  assert.equal(await skus([['subscription']]), 'unchanged');
  assert.equal(await skus([['one_time']]), 'unchanged');

  // Out-of-stock leading products are skipped, and when no sellable combination exists it refuses with four parts.
  store.offer.products.forEach(product => Object.assign(product, { permittedPurchaseModes: ['one_time', 'subscription'] }));
  store.purchase.stock.quantities = { [first!]: 0, [second!]: 5, [third!]: 7 };
  const skippedMixed = await checkoutProofFile(file, store);
  assert.deepEqual(new URLSearchParams(skippedMixed.routes!.selectionEntry!.subscription!.split('?')[1]).getAll('line').map(line => line.split(':')[2]),
    [second, second, third]);
  store.purchase.stock.quantities = { [first!]: 0, [second!]: 0, [third!]: 0 };
  const unsellableMixed = await refusalOf(() => checkoutProofFile(file, store));
  assertFourParts(unsellableMixed, 'starter_storefront_selection_unsellable');
});

test('P11 T5 rows 4 and 5: a Playwright failure or one red scenario exits 1 and still reports every verdict', async () => {
  const failedRun = await proofRun(pristineVerdicts(), { playwrightExit: 1 });
  assert.equal(failedRun.report.exitCode, 1);
  assert.match(failedRun.report.text, /^storefront proof: Playwright exited with status 1\./mu);
  assert.match(failedRun.report.text, /1 passed, 1 safety_only, 1 not_run \(declared\), 0 other/u);
  const [, ...rest] = pristineVerdicts();
  const red = await proofRun([verdictFor(admitted, 'failed', [finding('duplicate_order')]), ...rest], { playwrightExit: 1 });
  assert.equal(red.report.exitCode, 1);
  assert.match(red.report.text, /0 passed, 1 safety_only, 1 not_run \(declared\), 1 other/u);
  assert.match(red.report.text, /admitted at 1280: UNEXPECTED failed/u);
});

test('P11 T5 row 6: an expected (scenario, width) with no verdict exits 1 naming it, even when Playwright exited 0', async () => {
  const [first, second] = pristineVerdicts();
  const { report } = await proofRun([first!, second!]);
  assert.equal(report.exitCode, 1);
  assert.match(report.text, /unreachable at 1280: starter_storefront_verdict_missing \(whole scenario\): observed .* cause .* fix .* recheck /u);
});

test('P11 T5 row 7: a manifest verdict that does not parse exits 1 with the package refusal naming the file', async () => {
  const [first, second, third] = pristineVerdicts();
  const { directory } = await proofRun([first!, second!, third!]);
  await writeFile(join(directory, '.context/storefront-verdicts', `${third!.scenario}.${width}.${third!.runId}.json`), '{"formatVersion": 2}');
  const report = await storefrontProofReport(directory, tag, { proof, identity, scenarios: pristine, playwrightExit: 0 });
  assert.equal(report.exitCode, 1);
  assert.match(report.text, new RegExp(`\\.context/storefront-verdicts/unreachable\\.${width}\\.${runId}\\.json: [a-z_]+ \\(whole scenario\\): observed .+ cause .+ fix .+ recheck .+`, 'u'));
});

test('P11 T5 row 8 and control 2.7: verdicts outside this run\'s manifest are ignored, whatever their completion time', async () => {
  const later = verdictFor(admitted, 'failed', [finding('duplicate_order')], v => { v.completedAt = '2099-01-01T00:00:00.000Z'; });
  const { report } = await proofRun(pristineVerdicts(), { unrecorded: [withRun(later, 'run-earlier-0009')] });
  assert.equal(report.exitCode, 0, report.text);
  assert.doesNotMatch(report.text, /UNEXPECTED|duplicate_order/u);
});

test('P11 control 2.5: an unexpected not_run of an admitted scenario is never counted as passed', async () => {
  const [, ...rest] = pristineVerdicts();
  const { report } = await proofRun([verdictFor(admitted, 'not_run', [finding('client_state_unisolated', null, null)]), ...rest]);
  assert.equal(report.exitCode, 1);
  assert.match(report.text, /0 passed, 1 safety_only, 1 not_run \(declared\), 1 other/u);
});

test('P11 T5 row 10: with one scenario selected, only its verdicts are expected and judged', async () => {
  const [first] = pristineVerdicts();
  const { report } = await proofRun([first!], { scenarios: [admitted] });
  assert.equal(report.exitCode, 0, report.text);
  assert.match(report.text, /1 passed, 0 safety_only, 0 not_run \(declared\), 0 other/u);
});

test('the run manifest refuses a tag that could name another file, and a manifest of another shape', async () => {
  const directory = await application();
  for (const bad of ['short', '../escape-tag', 'a'.repeat(65)]) {
    assertFourParts(await refusalOf(() => readStorefrontRunManifest(directory, bad)), 'starter_storefront_run_tag_invalid');
  }
  await mkdir(join(directory, '.context/storefront-verdicts'), { recursive: true });
  await writeFile(join(directory, `.context/storefront-verdicts/run-${tag}.json`), '[{"runId": 1}]');
  assertFourParts(await refusalOf(() => readStorefrontRunManifest(directory, tag)), 'starter_storefront_run_manifest_invalid');
  const recorded = await application();
  await recordStorefrontRun(recorded, tag, { runId, scenario: 'admitted', width });
  assert.equal((await stat(join(recorded, `.context/storefront-verdicts/run-${tag}.json`))).mode & 0o777, 0o600);
});

test('parallel proof workers retain every run record', async () => {
  const directory = await application();
  const entries = Array.from({ length: 12 }, (_, index) => ({ runId: `run-fixture-${index}`, scenario: 'admitted', width }));
  await Promise.all(entries.map(entry => recordStorefrontRun(directory, tag, entry)));
  assert.deepEqual((await readStorefrontRunManifest(directory, tag)).sort((a, b) => a.runId.localeCompare(b.runId)),
    entries.sort((a, b) => a.runId.localeCompare(b.runId)));
});

test('sets the runner quiet window per proof tier', () => {
  assert.deepEqual(storefrontRunnerOptions('fixture_preview'), { quietMs: 200 });
  assert.deepEqual(storefrontRunnerOptions('postgres_sandbox'), { quietMs: 500 });
});

test('fixture verdicts require an explicit tier and fixture observer', () => {
  const verdict = verdictFor(admitted, 'passed', [], value => { value.tier = 'fixture_preview'; value.harness.observer = 'fixture'; });
  const expected = expectedStorefrontResult(admitted, declared);
  const run = { ...runOf(admitted), tier: 'fixture_preview' as const };
  assert.deepEqual(judgeStorefrontVerdict(expected, verdict, run), { ok: true });
  const { tier: _tier, ...untiered } = verdict;
  assert.match(JSON.stringify(judgeStorefrontVerdict(expected, JSON.stringify(untiered), run)), /verdict_invalid/u);
  assert.match(JSON.stringify(judgeStorefrontVerdict(expected, verdict, runOf(admitted))), /tier_mismatch/u);
  verdict.control.applied = false;
  assert.match(JSON.stringify(judgeStorefrontVerdict(expected, verdict, run)), /control_not_applied/u);
});

test('final fixture reporting persists a repair for the unapplied negative control', async () => {
  const target = storefrontScenarios.find(item => item.id === 'lost_response_reload')!;
  const tier = 'fixture_preview' as const;
  const row = verdictFor(target, 'passed', [], value => {
    value.upgrade = { from: '1.1.0', to: '1.2.0' };
    value.tier = tier;
    value.harness.observer = 'fixture';
    value.harness.declaredOutcomes = [...fixtureOutcomes].sort();
    value.control.applied = false;
  });
  const { directory, report } = await proofRun([row], { tier, scenarios: [target] });
  assert.equal(report.exitCode, 1);
  const name = `${target.id}.${width}.${runId}.json`;
  assert.deepEqual(report.verdictFiles, [name]);
  const stored = JSON.parse(await readFile(join(directory, '.context/storefront-verdicts', name), 'utf8'));
  assert.deepEqual(stored.upgrade, row.upgrade);
  assert.equal(stored.runId, row.runId);
  assert.deepEqual(stored.build, row.build);
  assert.equal(stored.result, 'failed');
  const finding = stored.findings.find((item: { code: string }) => item.code === 'control_not_applied');
  assert.match(finding.fix, /apply the .*negative control/iu);
  assert.match(finding.recheck, /npm run proof:fixture -- --scenario lost_response_reload/u);
});

test('fixture proof requires the card element scenario to pass at every width', async () => {
  const tier = 'fixture_preview';
  const widths = fixtureWidths(proof.proofFile.widths);
  const reload = storefrontScenarios.find(item => item.id === 'client_action_pending_reload_return')!;
  assert.deepEqual([...fixtureOutcomes].sort(), [
    'activation_pending', 'declined', 'empty_selection', 'mode_switch_conflict', 'pending', 'quote_disclosures',
    'quote_expired', 'quote_price_changed', 'quote_refused', 'settled', 'settled_after_element_return',
    'settled_after_pending', 'sign_in_required', 'unsellable_line',
  ]);
  assert.equal(expectedStorefrontResult(reload, fixtureOutcomes).result, 'passed');
  assert.equal(expectedStorefrontResult(reload, Object.keys(starterSandboxOutcomes)).result, 'not_run');
  const verdicts = widths.flatMap(width => [
    verdictFor(admitted, 'passed'),
    verdictFor(reload, 'passed'),
  ].map(value => ({
    ...value, width, tier,
    harness: { ...value.harness, observer: 'fixture' as const, declaredOutcomes: [...fixtureOutcomes].sort() },
  })));
  const selection = { tier, widths, scenarios: [admitted, reload] } as const;
  const complete = await proofRun(verdicts, selection);
  assert.equal(complete.report.exitCode, 0, complete.report.text);
  assert.deepEqual([...complete.report.verdictFiles].sort(),
    verdicts.map(verdict => `${verdict.scenario}.${verdict.width}.${verdict.runId}.json`).sort());
  assert.ok(complete.report.text.includes(`${2 * widths.length} passed, 0 safety_only, 0 not_run (declared), 0 other`));
  assert.match(complete.report.text, /^Readiness: fixture_preview; scripted fixture evidence;/mu);
  const missing = await proofRun(verdicts.filter(verdict => verdict.width !== 320), selection);
  assert.equal(missing.report.exitCode, 1);
  assert.match(missing.report.text, /^storefront proof: Playwright exited with status 0\./mu);
  assert.match(missing.report.text, /admitted at 320: starter_storefront_verdict_missing .* recheck npm run proof:fixture -- --scenario admitted --width 320/u);
  for (const findings of [notAdmittedFindings(), [finding('page_failed', 'clean', 6)]]) {
    const notRun = await proofRun(verdicts.map(verdict => verdict.scenario === reload.id
      ? { ...verdictFor(reload, 'not_run', findings), width: verdict.width, tier, harness: verdict.harness }
      : verdict), selection);
    assert.equal(notRun.report.exitCode, 1);
    assert.match(notRun.report.text, /UNEXPECTED not_run \(result_unexpected: result not_run, expected passed\)/u);
  }
  const failed = await proofRun(verdicts, { ...selection, playwrightExit: 7 });
  assert.equal(failed.report.exitCode, 1);
  assert.match(failed.report.text, /^storefront proof: Playwright exited with status 7\. Run `npm run proof:fixture` again\.$/mu);
});

test('fixture build and manifest refusals give the fixture recheck command', async () => {
  const directory = await application({ [`.context/storefront-verdicts/run-${tag}.json`]: '{}' });
  const tier = 'fixture_preview';
  for (const [run, code] of [
    [() => storefrontBuildIdentity(directory, proof, undefined, tier), 'starter_storefront_build_identity_unavailable'],
    [() => storefrontProofReport(directory, tag, { proof, identity, scenarios: [admitted], playwrightExit: 0, tier }), 'starter_storefront_run_manifest_invalid'],
  ] as const) {
    const error = await refusalOf(run);
    assertFourParts(error, code);
    assert.equal(error.recheck, 'Run `npm run proof:fixture` again.');
  }
});

test('checkout verification observes validated box choices and independent renewal groups', async t => {
  const { profile, proofText } = useDemoConfiguration(t);
  const app = await application({ ...verificationPackages, 'dist/index.html': 'managed build',
    'owned/storefront-proof.json': proofText });
  profile.offer.purchaseSelectionVersion = 2;
  profile.offer.bundleOffers = [pick];
  profile.offer.bundleSales = true;
  profile.offer.independentRenewals = false;
  profile.purchase.taxBasis = 'tax_inclusive';
  profile.quote.acquisition.enabled = false;
  const [first, second] = profile.offer.cadenceDays;
  assert.ok(first && second);
  const base = { schemaVersion: 2, configuration: profile.id, cadenceDays: first, client: 'managed' } as const;
  const [a, , b] = profile.offer.products;
  assert.ok(a && b);
  const lines = [
    { lineKey: 'first', sku: a.sku, quantity: 1, mode: 'subscription' },
    { lineKey: 'second', sku: b.sku, quantity: 1, mode: 'subscription' },
  ] as const;
  const groups = [{ cadenceDays: first, lineKeys: ['first'] }, { cadenceDays: second, lineKeys: ['second'] }];
  const grouped = { ...base, lines, groups };
  const observe = async (goal: CheckoutGoal) =>
    (await createVerificationInput(app, undefined, goal)).storefront?.checkoutSelection;
  assert.deepEqual(await observe(grouped), { accepted: false, schemaVersion: 2, code: 'purchase_mode_unavailable' });
  profile.offer.independentRenewals = true;
  const accepted = { accepted: true, schemaVersion: 2, configuration: profile.id, cadenceDays: first };
  assert.deepEqual(await observe(grouped), { ...accepted, lines, groups });

  Object.assign(profile.market, { country: 'US', currency: 'USD' });
  Object.assign(profile.purchase, { taxBasis: 'tax_exclusive', taxExclusive: { mode: 'test' } });
  const box = (count: number) => ({ ...base, lines: [
    { lineKey: 'box', bundle: { code: pick.code, choices: [{ sku: a.sku, quantity: count }, { sku: b.sku, quantity: 6 - count }] },
      quantity: 1, mode: 'subscription' },
    { lineKey: 'extra', sku: b.sku, quantity: 1, mode: 'one_time' },
  ] } as const);
  assert.deepEqual(await observe(box(2)), { ...accepted, lines: box(2).lines });
  assert.deepEqual(await observe(box(3)), { accepted: false, schemaVersion: 2, code: 'cart_invalid' });
});

test('checkout verification selects one profile and reports the same missing evidence through the installed CLI and MCP', async t => {
  const { profile, proofText } = useDemoConfiguration(t);
  const app = await application({ ...verificationPackages, 'dist/index.html': 'managed build',
    'owned/storefront-proof.json': proofText });
  const goal = {
    configuration: profile.id, client: 'managed' as const, cadenceDays: profile.offer.defaultCadenceDays,
    lines: [{ sku: profile.offer.products[0]!.sku, quantity: profile.offer.minUnits, mode: 'subscription' as const }],
  };
  const observations = await createVerificationInput(app, undefined, goal);
  assert.equal(observations.storefront?.checkoutClient, 'managed');
  assert.deepEqual(observations.storefront?.checkoutSelection, { accepted: true, configuration: goal.configuration,
    lines: goal.lines, cadenceDays: goal.cadenceDays });
  const lines = [{ ...goal.lines[0]!, mode: 'one_time' as const }];
  const once = { configuration: goal.configuration, client: goal.client, lines };
  assert.deepEqual((await createVerificationInput(app, undefined, once)).storefront?.checkoutSelection,
    { accepted: true, configuration: goal.configuration, lines });
  const keyed = { ...once, schemaVersion: 2, lines: [{ ...lines[0]!, lineKey: 'item' }] } as const;
  configurations[goal.configuration] = { ...profile, offer: { ...profile.offer, purchaseSelectionVersion: 2 } };
  try {
    assert.deepEqual((await createVerificationInput(app, undefined, keyed)).storefront?.checkoutSelection,
      { accepted: true, schemaVersion: 2, configuration: goal.configuration, lines: keyed.lines });
  } finally {
    configurations[goal.configuration] = profile;
  }
  assert.equal((await createVerificationInput(app, undefined, { ...goal,
    lines: [{ ...goal.lines[0]!, sku: 'NO-SUCH-PRODUCT' }] })).storefront?.checkoutSelection?.code, 'unknown_sku');
  const mixed = { ...goal, lines: [...goal.lines, { ...goal.lines[0]!, mode: 'one_time' as const }] };
  const report = await verifyApp(await createVerificationInput(app, undefined, mixed), mixed);
  const assessment = report.storefront!.checkoutGoal!;
  assert.equal(assessment.ok, false);
  assert.ok(assessment.findings.some(row => row.code === 'checkout_mixed_purchase_modes_unsupported'));
  assert.ok(assessment.findings.some(row => row.code === 'checkout_inventory_incomplete'));
  const entry = new URL('../verification-input.ts', import.meta.url).href;
  await writeFile(join(app, 'verify.mjs'), `import ${JSON.stringify(new URL('./fixtures/use-demo-store.ts', import.meta.url).href)};
    import { createVerificationInput as assemble } from ${JSON.stringify(entry)};
    export const createVerificationInput = () => assemble(process.cwd());
    export const createCheckoutVerificationInput = goal => assemble(process.cwd(), undefined, goal);`);
  const binary = async (name: string, executable: string) => {
    const path = createRequire(import.meta.url).resolve(`@openlup/${name}/package.json`);
    return join(dirname(path), JSON.parse(await readFile(path, 'utf8')).bin[executable]);
  };
  const cli = await binary('platform', 'openlup');
  const verify = (...args: string[]) => spawnSync(process.execPath, [cli, 'verify', '--app', './verify.mjs', '--json', ...args],
    { cwd: app, encoding: 'utf8' });
  assert.equal(Object.hasOwn(JSON.parse(verify().stdout).storefront, 'checkoutGoal'), false);
  await writeFile(join(app, 'goal.json'), JSON.stringify(mixed));
  const result = verify('--checkout', 'goal.json');
  assert.equal(result.status, 1, result.stderr);
  const printed = JSON.parse(result.stdout).storefront.checkoutGoal;
  const recheck = "openlup verify --app './verify.mjs' --checkout 'goal.json' --json";
  assert.deepEqual(printed, { ...assessment, findings: assessment.findings.map(row =>
    row.code === 'checkout_proof_missing' ? row : { ...row, recheck }) });
  assert.equal(printed.findings.find((row: { code: string }) => row.code === 'checkout_inventory_incomplete')?.recheck, recheck);
  await writeFile(join(app, 'checkout-report.json'), result.stdout);
  const mcp = spawnSync(process.execPath, [await binary('core', 'openlup-context'), 'mcp', '--checkout-report', 'checkout-report.json'],
    { cwd: app, encoding: 'utf8', input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'read_checkout_verification', arguments: {} } }) + '\n' });
  assert.equal(mcp.status, 0, mcp.stderr);
  const snapshot = JSON.parse(mcp.stdout).result.structuredContent;
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.configuration, goal.configuration);
  assert.deepEqual(snapshot.requirements, printed.requirements);
  assert.deepEqual(snapshot.findings.map((row: { recheck: string }) => row.recheck),
    printed.findings.map((row: { recheck: string }) => row.recheck));
  assert.deepEqual(snapshot.findings.map((row: { code: string }) => row.code), assessment.findings.map(row => row.code));
  await writeFile(join(app, 'goal.json'), JSON.stringify(keyed));
  const keyedReport = JSON.parse(verify('--checkout', 'goal.json').stdout).storefront.checkoutGoal;
  assert.equal(keyedReport.recheck, recheck);
  const text = spawnSync(process.execPath, [cli, 'verify', '--app', './verify.mjs', '--checkout', 'goal.json'],
    { cwd: app, encoding: 'utf8' });
  assert.match(text.stdout, /checkout_inventory_incomplete \(package-lock\.json\)/u);
  await writeFile(join(app, 'goal.json'), '{"unrelated":"withheld"}');
  const invalid = verify('--checkout', 'goal.json');
  assert.equal(invalid.status, 64);
  assert.doesNotMatch(invalid.stdout + invalid.stderr, /withheld/);
});

test('commerce proof distinguishes missing payable totals from refused writes after a valid quote', () => {
  const quote = { totalMinor: 4719, currency: 'USD' };
  const expectedTotal = { amountMinor: 4719, currency: 'USD' };
  for (const total of [undefined, { ...expectedTotal, amountMinor: 4718 }, { ...expectedTotal, currency: 'EUR' }]) {
    assert.throws(() => requireCommerceStep('ca', 'offer.validate', { ok: true, value: { ...quote, expectedTotal: total } }),
      /ca: quote_unavailable offer.validate expectedTotal/u);
  }
  requireCommerceStep('ca', 'offer.validate', { ok: true, value: { ...quote, expectedTotal } });
  assert.throws(() => requireCommerceStep('ca', 'checkout.create', { ok: false, code: 'starter_quote_price_changed' }),
    /ca: admission_mismatch checkout.create starter_quote_price_changed/u);
  requireCommerceStep('ca', 'checkout.create', { ok: true, value: { orderRef: 'accepted' } });
});

test('a database proof enters a state only where the managed checkout asks for one', () => {
  const [config] = Object.values(configurations), file: Parameters<typeof proofFileWithState>[0] = { formatVersion: 1, configurations: [config!.id], widths: [1280] };
  const store = (country: string, taxBasis: 'tax_inclusive' | 'tax_exclusive', states?: string[]) => ({ ...config!, market: { ...config!.market, country },
    purchase: { ...config!.purchase, taxBasis, taxExclusive: states && { ...config!.purchase.taxExclusive, registeredSubdivisions: states } } }) as typeof config & object;
  assert.equal(proofFileWithState(file, store('DE', 'tax_inclusive')), file);
  assert.deepEqual(proofFileWithState(file, store('US', 'tax_exclusive', ['CA', 'NY'])).buyer, { address_region: 'CA' });
  assert.deepEqual(proofFileWithState({ ...file, buyer: { city: 'Example' } }, store('US', 'tax_inclusive')).buyer, { city: 'Example', address_region: 'NY' });
  const declared = { ...file, buyer: { address_region: 'TX' } };
  assert.equal(proofFileWithState(declared, store('US', 'tax_exclusive', ['CA'])), declared);
});

test('price expectations follow the purchase modes that the store sells', () => {
  const store = (modes: readonly ('one_time' | 'subscription')[]) => {
    const config = structuredClone(selectDemoConfiguration());
    for (const product of config.offer.products) Object.assign(product, { permittedPurchaseModes: modes });
    return config;
  };
  const text = (config: StoreConfig, profile: unknown) => JSON.stringify({ schemaVersion: 1, profiles: { [config.id]: profile } });
  const fill = (profile: unknown) => JSON.parse(JSON.stringify(profile, (key, value: unknown) => value === null && key.endsWith('Minor') ? 1 : value));
  const refused = (config: StoreConfig, source: string | undefined, code: string, part = /./u) => assert.throws(
    () => readCommerceExpectations(source, config),
    (error: { code?: string; observed?: string; fix?: string }) => error.code === code && part.test(`${error.observed} ${error.fix}`),
    code,
  );
  for (const modes of [['one_time'], ['subscription'], ['one_time', 'subscription']] as const) {
    const config = store(modes);
    const blank = commerceProfileToFill(config);
    assert.deepEqual(blank.cases.map(row => row.mode), modes);
    for (const source of [undefined, '{', '{"schemaVersion":1,"profiles":{}}']) {
      refused(config, source, source === '{' ? 'commerce_expectations_invalid' : 'commerce_expectations_missing', new RegExp(`"id":"${blank.cases[0]!.id}"`, 'u'));
    }
    refused(config, text(config, blank), 'commerce_expectations_invalid', /cases\.0\.unitMinor.*cases\.0\.totalMinor/u);
    assert.deepEqual(readCommerceExpectations(text(config, fill(blank)), config).cases.map(row => row.mode), modes);
  }
  const both = store(['one_time', 'subscription']), full = fill(commerceProfileToFill(both));
  const onceOnly = store(['one_time']), onceProfile = fill(commerceProfileToFill(onceOnly));
  const recurring = store(['subscription']), recurringProfile = fill(commerceProfileToFill(recurring));

  // one_time-only store: accepts one-time, rejects subscription, enforces minimum one-time quantity.
  assert.deepEqual(readCommerceExpectations(text(onceOnly, onceProfile), onceOnly).cases.map(row => row.mode), ['one_time']);
  refused(onceOnly, text(onceOnly, full), 'commerce_expectations_mode_not_sold');
  refused(onceOnly, text(onceOnly, { ...onceProfile, cases: [{ ...onceProfile.cases[0], quantity: onceOnly.offer.minUnits + 1 }] }), 'commerce_minimum_one_time_required');

  // subscription-only store: accepts subscription without one_time or minimum one-time requirement, rejects one_time and stale/duplicate profiles.
  const subOnlyCases = readCommerceExpectations(text(recurring, recurringProfile), recurring).cases;
  assert.deepEqual(subOnlyCases.map(row => row.mode), ['subscription']);
  refused(recurring, text(recurring, full), 'commerce_expectations_mode_not_sold');
  refused(recurring, text(recurring, { ...recurringProfile, offerRevision: recurringProfile.offerRevision + 1 }), 'stale_offer_revision');
  refused(recurring, text(recurring, { ...recurringProfile, asOf: new Date(Date.parse(recurringProfile.asOf) - 1000).toISOString() }), 'stale_offer_clock');
  refused(recurring, text(recurring, { ...recurringProfile, cases: [recurringProfile.cases[0], { ...recurringProfile.cases[0] }] }), 'duplicate_commerce_case');

  // dual-mode store: requires both modes and minimum one-time quantity.
  refused(both, text(both, { ...full, cases: full.cases.slice(0, 1) }), 'commerce_expectations_missing', /no subscription case/u);
  refused(both, text(both, { ...full, cases: [full.cases[1]] }), 'commerce_expectations_missing', /no one_time case/u);
  refused(both, text(both, { ...full, cases: [{ ...full.cases[0], quantity: both.offer.minUnits + 1 }, full.cases[1]] }), 'commerce_minimum_one_time_required');
  refused(both, text(both, { ...full, cases: [full.cases[0], { ...full.cases[1], id: full.cases[0].id }] }), 'duplicate_commerce_case');
  refused(both, text(both, { ...full, offerRevision: full.offerRevision + 1 }), 'stale_offer_revision');
  refused(both, text(both, { ...full, asOf: new Date(Date.parse(full.asOf) - 1000).toISOString() }), 'stale_offer_clock');

  const taxed = store(['subscription']);
  Object.assign(taxed.purchase, { taxBasis: 'tax_exclusive' });
  const { destination, ...row } = fill(commerceProfileToFill(taxed)).cases[0];
  assert.ok(destination);
  refused(taxed, text(taxed, { ...recurringProfile, cases: [row] }), 'destination_required');

  // Product screen price checks follow what a fresh product page renders.
  const dualParsed = readCommerceExpectations(text(both, full), both);
  assert.equal(checksProductScreenPrice(both, dualParsed.cases[0]!), true);
  assert.equal(checksProductScreenPrice(both, { ...dualParsed.cases[0]!, quantity: both.offer.minUnits + 1 }), false);
  assert.equal(checksProductScreenPrice(both, dualParsed.cases[1]!), false);
  assert.equal(checksProductScreenPrice(recurring, subOnlyCases[0]!), true);
  assert.equal(checksProductScreenPrice(recurring, { ...subOnlyCases[0]!, quantity: subOnlyCases[0]!.quantity + 1 }), false);
  const subCase = subOnlyCases[0]!;
  assert.equal(subCase.mode, 'subscription');
  assert.equal(checksProductScreenPrice(recurring, { ...subCase, cadenceDays: recurring.offer.cadenceDays.find(days => days !== subCase.cadenceDays) ?? 56 }), false);
});

test('base price evidence observes a subscription-only store base entry and always rolls back reprices', async () => {
  const variantId = '00000000-0000-4000-8000-000000000001';
  const priceListId = '00000000-0000-4000-8000-000000000002';
  const basePriceEntryId = '00000000-0000-4000-8000-000000000003';
  const marker = 'openlup:demo:store';
  type Entry = {
    id: string; price_list_id: string; variant_id: string; mode: string; min_qty: number;
    unit_price_minor: number; amount_kind: string; active: boolean; valid_from: string; valid_to: null;
  };
  const committed: Entry = {
    id: basePriceEntryId, price_list_id: priceListId, variant_id: variantId, mode: 'one_time', min_qty: 1,
    unit_price_minor: 3900, amount_kind: 'gross', active: true, valid_from: '2020-01-01T00:00:00.000Z', valid_to: null,
  };
  let txRow: Entry | undefined;
  const log: string[] = [];
  let failSelect = false;
  const db = {
    async query(sql: string, values?: unknown[]) {
      const normalized = sql.trim().replace(/\s+/gu, ' ');
      log.push(normalized.split(' ')[0]!);
      if (normalized === 'BEGIN') {
        txRow = { ...committed };
        return { rows: [], rowCount: 0 };
      }
      if (normalized === 'ROLLBACK') {
        txRow = undefined;
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('UPDATE public.price_entries SET unit_price_minor=unit_price_minor+1')) {
        assert.match(normalized, /mode='one_time'/u);
        const current = txRow ?? committed;
        if (values?.[0] === current.id && values?.[1] === marker && current.active && current.mode === 'one_time') {
          current.unit_price_minor += 1;
          return { rows: [], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT e.id, e.price_list_id, e.unit_price_minor')) {
        if (failSelect) return { rows: [], rowCount: 0 };
        const current = txRow ?? committed;
        assert.match(normalized, /e\.mode='one_time'/u);
        if (values?.[0] === current.variant_id && values?.[1] === current.price_list_id
          && Number(values?.[2]) >= current.min_qty && current.active) {
          return {
            rows: [{
              id: current.id, price_list_id: current.price_list_id, unit_price_minor: current.unit_price_minor,
              amount_kind: current.amount_kind, min_qty: current.min_qty, valid_from: current.valid_from, valid_to: current.valid_to,
              policy_digest: 'policy-digest', revision_no: 1,
            }],
            rowCount: 1,
          };
        }
        return { rows: [], rowCount: 0 };
      }
      throw new Error(`unexpected query: ${normalized}`);
    },
  };
  const input = {
    configuration: 'sub-only', sku: 'SUB-SKU', mode: 'subscription' as const, quantity: 1,
    variantId, priceListId, basePriceEntryId, storeMarker: marker, country: 'ZZ', currency: 'XTS', channel: 'D2C',
  };
  const before = await observeBasePriceEvidence(db, input);
  assert.deepEqual([before.baseUnitMinor, before.revision], [3900, 1]);
  assert.deepEqual(log, ['SELECT']);

  log.length = 0;
  const updated = await observeBasePriceEvidence(db, { ...input, reprice: true });
  assert.deepEqual([updated.baseUnitMinor, updated.revision], [3901, 1]);
  assert.notEqual(JSON.stringify(updated.row), JSON.stringify(before.row));
  assert.deepEqual(log, ['BEGIN', 'UPDATE', 'SELECT', 'ROLLBACK']);

  // The rollback left the committed row untouched.
  const after = await observeBasePriceEvidence(db, input);
  assert.deepEqual(after, before);

  // A marker mismatch refuses and still rolls back.
  log.length = 0;
  await assert.rejects(observeBasePriceEvidence(db, { ...input, storeMarker: 'wrong-marker', reprice: true }), /proof_demo_price_required/u);
  assert.deepEqual(log, ['BEGIN', 'UPDATE', 'ROLLBACK']);

  // A missing SELECT row after reprice still rolls back and reports the case.
  log.length = 0;
  failSelect = true;
  await assert.rejects(observeBasePriceEvidence(db, { ...input, reprice: true }), /commerce_price_missing: sub-only SUB-SKU subscription/u);
  assert.deepEqual(log, ['BEGIN', 'UPDATE', 'SELECT', 'ROLLBACK']);
  assert.equal(committed.unit_price_minor, 3900);
});

test('createVerificationInput reuses canonical provider binding truth, recurring-work status, profile exclusions and empty-stock handling', async () => {
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': await shippedText(),
  });
  const base = structuredClone(selectDemoConfiguration());
  base.renewal.enabled = false;
  base.briefProviders = { payments: 'card-gateway', tax: 'card-gateway-tax', email: 'mail-relay', shipping: 'parcel-carrier' };
  const unboundInput = await createVerificationInput(app, undefined, undefined, { configurations: { [base.id]: base }, backgroundStatus: { configuration: base.id, project: 'demo', worker: false }, env: { OPENLUP_VERIFY_TARGET: '   ' } });
  assert.notEqual(unboundInput.candidate.artifact, 'client-unbuilt');
  const unboundReport = await verifyApp(unboundInput);
  assert.equal(unboundReport.target, 'local');
  assert.equal(unboundReport.status, 'unsatisfied');
  assert.equal(unboundReport.notForLive, true);
  assert.ok(unboundReport.items.some(i => i.id === 'provider:payments' && i.bound === false && i.passed === false));
  assert.ok(unboundReport.items.some(i => i.id === 'provider:tax' && i.bound === false && i.passed === false));
  assert.ok(unboundReport.items.some(i => i.id === 'provider:email' && i.bound === false && i.passed === false));
  assert.ok(unboundReport.items.some(i => i.id === 'provider:shipping' && i.bound === false && i.passed === false));
  assert.ok(unboundReport.items.some(i => i.id === 'schedule:renewals' && i.passed === false));
  assert.ok(unboundReport.items.some(i => i.id === 'worker:worker' && i.passed === false));
  assert.equal(unboundReport.nextAction?.file, 'brief.json');
  assert.equal(unboundReport.nextAction?.field, 'providers.payments');
  assert.equal(unboundReport.nextAction?.recheck, 'Run ./lifecycle up --brief <file>, then ./lifecycle readiness --json.');
  for (const kind of ['payments', 'tax', 'email', 'shipping'] as const) {
    const row = unboundInput.storefront?.providers?.find(p => p.kind === kind);
    assert.equal(row?.file, 'brief.json', kind);
    assert.equal(row?.recheck, 'Run ./lifecycle up --brief <file>, then ./lifecycle readiness --json.', kind);
  }

  // OPENLUP_EMAIL_MODE=test alone without FROM/RECIPIENT/API_KEY/transport stays unbound matching runtime.
  const incompleteEmailReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [base.id]: base }, env: { OPENLUP_EMAIL_MODE: 'test' },
  }));
  assert.ok(incompleteEmailReport.items.some(i => i.id === 'provider:email' && i.bound === false && i.passed === false));

  // Non-legacy test_store with mounted payment adapter reports payment_test_key_required even when payments is non-simulator.
  const mountedPaymentApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': await shippedText(),
    'owned/payment-rail.ts': `export const ownedPaymentAdapters = [{ capabilities: { providerKind: 'card-gateway' } }];\n`,
  });
  const testStore = structuredClone(base);
  testStore.mode = 'test_store';
  const mountedPaymentReport = await verifyApp(await createVerificationInput(mountedPaymentApp, undefined, undefined, { configurations: { [testStore.id]: testStore } }));
  assert.equal(mountedPaymentReport.status, 'unsatisfied');
  assert.ok(mountedPaymentReport.items.some(i => i.id === 'provider:payments' && i.bound === false && i.passed === false && i.code === 'payment_test_key_required'));
  assert.equal(mountedPaymentReport.nextAction?.file, 'owned/payment-rail.ts');
  assert.equal(mountedPaymentReport.nextAction?.field, undefined);
  assert.equal(mountedPaymentReport.nextAction?.recheck, './lifecycle verify --json');

  // Unanswered worker reports passed: null and local-test-table binds with US tax-exclusive table.
  const localTax = structuredClone(base);
  localTax.renewal.enabled = true;
  localTax.briefProviders = { payments: 'simulator', tax: 'local-test-table', email: 'capture', shipping: 'manual' };
  localTax.purchase.taxBasis = 'tax_exclusive';
  localTax.purchase.taxExclusive = {
    installationRef: 'starter-demo:local', accountRef: 'local-test-table:local', mode: 'test',
    channelKey: 'sandbox', providerKey: 'sandbox', paymentAccountRef: 'acct_test', market: 'US',
    shipFromRef: 'origin-us-ny', policyRevision: 'v1', classMapRevision: 'v1', defaultTaxClassKey: 'standard',
    shippingTaxClassKey: 'shipping', carrierRef: 'carrier-us', serviceRef: 'ground', registeredSubdivisions: ['NY'],
    origin: { line1: '100 Main St', city: 'Albany', postalCode: '12207', countryCode: 'US', subdivisionCode: 'NY' },
  };
  const localTaxInput = await createVerificationInput(app, undefined, undefined, { configurations: { [localTax.id]: localTax } });
  assert.equal(localTaxInput.storefront?.providers?.find(p => p.kind === 'tax')?.file, 'brief.json');
  const localTaxReport = await verifyApp(localTaxInput);
  assert.ok(localTaxReport.items.some(i => i.id === 'provider:tax' && i.bound === true && i.passed === true));
  assert.ok(localTaxReport.items.some(i => i.id === 'worker:worker' && i.passed === null));

  // one_time_only excludes subscriptions and renewals without failing renewals.
  const oneTime = structuredClone(base);
  oneTime.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  for (const product of oneTime.offer.products) Object.assign(product, { permittedPurchaseModes: ['one_time'] });
  const oneTimeReport = await verifyApp(await createVerificationInput(app, undefined, undefined, { configurations: { [oneTime.id]: oneTime }, backgroundStatus: { configuration: oneTime.id, project: 'demo', worker: true } }));
  assert.deepEqual(oneTimeReport.profileExclusions, [{ id: 'subscriptions', reason: 'Commercial profile one_time_only excludes subscriptions and scheduled renewals.' }]);
  assert.equal(oneTimeReport.items.some(i => i.id === 'schedule:renewals'), false);

  // Empty-stock store reports passed: null with a concrete replenish nextAction and brief field path.
  const briefApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': await shippedText(),
    'owned/brief.ts': 'export default { providers: { payments: "simulator", tax: "none", email: "capture", shipping: "manual" } };\n',
  });
  const empty = structuredClone(oneTime);
  for (const sku of Object.keys(empty.purchase.stock.quantities)) empty.purchase.stock.quantities[sku] = 0;
  const emptyReport = await verifyApp(await createVerificationInput(briefApp, undefined, undefined, { configurations: { [empty.id]: empty }, backgroundStatus: { configuration: empty.id, project: 'demo', worker: true } }));
  assert.equal(emptyReport.status, 'unknown');
  assert.ok(emptyReport.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === null && i.code === 'OPENLUP_E_INVENTORY_EMPTY'));
  assert.equal(emptyReport.nextAction?.type, 'configure');
  assert.equal(emptyReport.nextAction?.file, 'owned/brief.ts');
  assert.equal(emptyReport.nextAction?.field, 'products[].stock');

  // External target is unqualified for a local store.
  const externalReport = await verifyApp(await createVerificationInput(app, undefined, undefined, { configurations: { [oneTime.id]: oneTime }, target: 'live', backgroundStatus: { configuration: oneTime.id, project: 'demo', worker: true } }));
  assert.equal(externalReport.mode, 'external');
  assert.equal(externalReport.target, 'live');
  assert.equal(externalReport.status, 'unsatisfied');
  assert.ok(externalReport.items.some(i => i.id === 'target:live' && i.passed === false));

  // Proof digest & origin parity between storefrontProofReport() and createVerificationInput().
  const originCfg = structuredClone(oneTime);
  originCfg.publicOrigin = 'https://shop.example';
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const proofRep = await storefrontProofReport(app, 'origin-parity-run', {
    proof: { ...proofDef, configuration: originCfg.id, configurations: { [originCfg.id]: originCfg } },
    scenarios: [storefrontScenarios[0]!], playwrightExit: 0, tier: 'postgres_sandbox',
  });
  const matchedInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [originCfg.id]: originCfg },
    backgroundStatus: { configuration: originCfg.id, project: 'demo', worker: true },
    proofObserved: proofRep.proof,
  });
  assert.equal(matchedInput.storefront?.readinessMeta?.proofExpected?.configDigest, proofRep.proof.configDigest);
  assert.equal(matchedInput.storefront?.readinessMeta?.proofExpected?.origin, 'https://shop.example');
  const editedCfg = structuredClone(originCfg);
  editedCfg.offer.shippingMinor += 500;
  const editedReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [editedCfg.id]: editedCfg },
    backgroundStatus: { configuration: editedCfg.id, project: 'demo', worker: true },
    proofObserved: proofRep.proof,
  }));
  assert.ok(editedReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('configDigest')));
  const wrongOriginReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [originCfg.id]: originCfg },
    backgroundStatus: { configuration: originCfg.id, project: 'demo', worker: true },
    proofObserved: { ...proofRep.proof, origin: 'https://other.example' },
  }));
  assert.ok(wrongOriginReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('origin')));
  const noObservedInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [originCfg.id]: originCfg },
    backgroundStatus: { configuration: originCfg.id, project: 'demo', worker: true },
  });
  assert.equal(noObservedInput.storefront?.readinessMeta?.proofExpected?.origin, null);

  // Isolated disabled renewal (all providers bound, worker running, target local) yields unsatisfied even when inventoryComplete is false.
  const disabledRenewalOnly = structuredClone(base);
  disabledRenewalOnly.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  disabledRenewalOnly.renewal.enabled = false;
  const disabledRenewalReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [disabledRenewalOnly.id]: disabledRenewalOnly },
    backgroundStatus: { configuration: disabledRenewalOnly.id, project: 'demo', worker: true },
  }));
  assert.equal(disabledRenewalReport.status, 'unsatisfied');
  assert.equal(disabledRenewalReport.state, 'unsatisfied');
  assert.ok(disabledRenewalReport.items.some(i => i.id === 'schedule:renewals' && i.passed === false));

  // Isolated proofFileRefusal (all providers bound, renewal enabled, worker running) yields unsatisfied even when inventoryComplete is false.
  const badProofApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': '{',
  });
  const renewalOn = structuredClone(disabledRenewalOnly);
  renewalOn.renewal.enabled = true;
  const badProofReport = await verifyApp(await createVerificationInput(badProofApp, undefined, undefined, {
    configurations: { [renewalOn.id]: renewalOn },
    backgroundStatus: { configuration: renewalOn.id, project: 'demo', worker: true },
  }));
  assert.equal(badProofReport.status, 'unsatisfied');
  assert.equal(badProofReport.state, 'unsatisfied');
  assert.ok(badProofReport.items.some(i => i.id === 'proof:storefront' && i.passed === false));

  // Multi-configuration proof file round-trips storefrontProofReport().proof -> createVerificationInput({ proofObserved }) -> verifyApp() with proof.matched === true.
  const multiIds = Object.keys(configurations) as [string, ...string[]];
  const multiConfigs: Record<string, StoreConfig> = Object.fromEntries(multiIds.map(id => {
    const cfg = structuredClone(oneTime);
    cfg.id = id;
    return [id, cfg];
  }));
  const multiProofFile = { ...ownedDeclaration(), configurations: multiIds, widths: [1280] as [number, ...number[]] };
  const multiApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/client/dist/index.html': '<!doctype html><script type="module" src="/assets/owned.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(multiProofFile),
  });
  const multiProofDef = await readStorefrontProof(multiApp, undefined, undefined, '');
  const primaryMultiId = multiIds[0]!;
  const multiProof: StorefrontProof = { ...multiProofDef, configuration: primaryMultiId, configurations: multiConfigs };
  const multiIdentity = await storefrontBuildIdentity(multiApp, multiProof, undefined, 'postgres_sandbox');
  const oneTimeScenarios = storefrontScenarios.filter(s => s.purchaseMode !== 'subscription');
  const multiVerdicts: StorefrontVerdict[] = [];
  for (const flow of storefrontFlows) {
    for (const tier of flow.tiers) {
      for (const req of tier.scenarios) {
        const scenario = oneTimeScenarios.find(s => s.id === req.id);
        if (!scenario) continue;
        const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
        for (const profile of multiIds) {
          for (const width of tier.widths ?? [320, 1280]) {
            const v = verdictFor(scenario, req.result, [], row => {
              Object.assign(row, { tier: tier.id, width, profile, build: multiIdentity.build, runId: `multi-${tier.id}-${profile}-${scenario.id}-${width}` });
              row.control.applied = scenario.control.kind !== 'none';
              if (scenario.control.action) row.control.action = scenario.control.action;
              if (scenario.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
              row.harness.observer = tier.id === 'fixture_preview' ? 'fixture' : 'package';
              row.harness.declaredOutcomes = expected.declared;
            });
            multiVerdicts.push(v);
          }
        }
      }
    }
  }
  const multiProofReport = await storefrontProofReport(multiApp, 'multi-config-run', {
    proof: multiProof, identity: multiIdentity, scenarios: [oneTimeScenarios[0]!], widths: [1280], playwrightExit: 0, tier: 'postgres_sandbox',
  });
  const multiInput = await createVerificationInput(multiApp, undefined, undefined, {
    configurations: multiConfigs,
    backgroundStatus: { configuration: primaryMultiId, project: 'demo', worker: true },
    proofObserved: multiProofReport.proof,
  });
  assert.equal(multiInput.storefront?.readinessMeta?.proofExpected?.configDigest, multiProofReport.proof.configDigest);
  const multiVerified = await verifyApp({
    ...multiInput,
    inventoryComplete: true,
    storefront: {
      ...multiInput.storefront!,
      boundOperations: Object.keys(multiInput.storefront!.declaredOperations),
      judgedVerdicts: multiVerdicts,
    },
  });
  assert.equal(multiVerified.proof.matched, true);
  assert.equal(multiVerified.status, 'satisfied');

  // Checkout goal on a multi-configuration proof file keeps single-profile goal scoping while sharing the multi-config configDigest.
  const goalProfile = multiIds.at(-1)!;
  const goalSku = multiConfigs[goalProfile]!.offer.products[0]!.sku;
  const multiGoal: CheckoutGoal = { configuration: goalProfile, client: 'owned', lines: [{ sku: goalSku, quantity: 1, mode: 'one_time' }] };
  const platformVersion = multiIdentity.build.packages.find(p => p.name === '@openlup/platform')!.version;
  const goalVerdicts = multiVerdicts.map(v => ({ ...v, harness: { ...v.harness, runnerVersion: platformVersion } }));
  const goalInput = await createVerificationInput(multiApp, undefined, multiGoal, {
    configurations: multiConfigs,
    proofObserved: multiProofReport.proof,
  });
  assert.equal(goalInput.candidate.configuration, goalProfile);
  assert.equal(goalInput.storefront?.checkoutSelection?.accepted, true);
  assert.equal(goalInput.storefront?.checkoutSelection?.configuration, goalProfile);
  assert.equal(goalInput.storefront?.readinessMeta?.proofExpected?.configDigest, multiProofReport.proof.configDigest);
  const goalVerified = await verifyApp({
    ...goalInput,
    inventoryComplete: true,
    storefront: {
      ...goalInput.storefront!,
      boundOperations: Object.keys(goalInput.storefront!.declaredOperations),
      judgedVerdicts: goalVerdicts,
    },
  }, multiGoal);
  assert.equal(goalVerified.candidate.configuration, goalProfile);
  assert.equal(goalVerified.storefront?.checkoutGoal?.ok, true);
  assert.equal(goalVerified.proof.matched, true);
  assert.equal(goalVerified.status, 'satisfied');

  // Mutating a configuration invalidates configDigest under checkout goal verification too.
  const mutatedMultiConfigs = structuredClone(multiConfigs);
  mutatedMultiConfigs[primaryMultiId]!.offer.shippingMinor += 500;
  const mutatedGoalInput = await createVerificationInput(multiApp, undefined, multiGoal, {
    configurations: mutatedMultiConfigs,
    proofObserved: multiProofReport.proof,
  });
  assert.notEqual(mutatedGoalInput.storefront?.readinessMeta?.proofExpected?.configDigest, multiProofReport.proof.configDigest);
  const mutatedGoalVerified = await verifyApp({
    ...mutatedGoalInput,
    inventoryComplete: true,
    storefront: {
      ...mutatedGoalInput.storefront!,
      boundOperations: Object.keys(mutatedGoalInput.storefront!.declaredOperations),
      judgedVerdicts: goalVerdicts,
    },
  }, multiGoal);
  assert.equal(mutatedGoalVerified.proof.matched, false);
  assert.equal(mutatedGoalVerified.status, 'unknown');
  assert.ok(mutatedGoalVerified.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('configDigest')));
});

test('proof kit emits single-document bound proof JSON, explains not_run scenarios and reports empty stock as passed: null', async () => {
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
  });
  const emptyConfig = structuredClone(selectDemoConfiguration());
  emptyConfig.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  for (const sku of Object.keys(emptyConfig.purchase.stock.quantities)) emptyConfig.purchase.stock.quantities[sku] = 0;
  const proof: StorefrontProof = { source: 'shipped', proofFile: shippedStorefrontProof, digest: null, configuration: emptyConfig.id, configurations: { [emptyConfig.id]: emptyConfig } };
  const report = await storefrontProofReport(app, 'empty-stock-run', {
    proof, scenarios: [storefrontScenarios[0]!], playwrightExit: 0, tier: 'postgres_sandbox',
  });
  assert.equal(report.formatVersion, 1);
  assert.equal(report.passed, null);
  assert.equal(report.exitCode, 1);
  assert.ok(report.proof.buildDigest);
  assert.ok(report.proof.configDigest?.startsWith('sha256:'));
  assert.equal(report.proof.mode, 'local');
  assert.equal(report.nextAction?.code, 'OPENLUP_E_INVENTORY_EMPTY');
  assert.equal(report.nextAction?.file, 'owned/brief.ts');
  assert.equal(report.nextAction?.field, 'products[].stock');
  const jsonText = formatStorefrontProofJson([report], { tier: 'postgres_sandbox', playwrightExit: 0 });
  assert.equal(jsonText.includes('\n'), false);
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.formatVersion, 1);
  assert.equal(parsed.passed, null);
  assert.equal(parsed.nextAction.code, 'OPENLUP_E_INVENTORY_EMPTY');
  assert.ok(storefrontProofFindings([], { tier: 'postgres_sandbox', playwrightExit: 1 })[0]?.code === 'starter_storefront_browser_failed');

  assert.match(scenarioCommand('paid_pending_activation'), /--checkout --scenario paid_pending_activation/u);
  const notRun = explainNotRun(verdictFor(storefrontScenarios.find(s => s.id === 'paid_pending_activation')!, 'not_run', [{
    code: 'tier_unreachable', run: null, step: null, observed: 'raw', cause: 'raw', fix: 'raw', recheck: 'raw',
  }], v => { v.harness.declaredOutcomes = [...postgresProofOutcomes()]; }));
  assert.match(notRun.findings[0]!.recheck, /--checkout --scenario paid_pending_activation/u);

  // Partial proof (one scenario passed + one expected scenario missing) stays passed: null, never false.
  const stockedCfg = structuredClone(selectDemoConfiguration());
  const stockedProof: StorefrontProof = { source: 'shipped', proofFile: shippedStorefrontProof, digest: null, configuration: stockedCfg.id, configurations: { [stockedCfg.id]: stockedCfg } };
  const identity = await storefrontBuildIdentity(app, stockedProof, undefined, 'postgres_sandbox');
  const s0 = storefrontScenarios[0]!, s1 = storefrontScenarios[1]!;
  const passingVerdict = verdictFor(s0, 'passed', [], v => {
    v.runId = 'partial-run-1';
    v.tier = 'postgres_sandbox';
    v.profile = stockedCfg.id;
    v.width = shippedStorefrontProof.widths[0]!;
    v.build = identity.build;
    v.harness = { ...v.harness, ...identity.harness, declaredOutcomes: [...postgresProofOutcomes()] };
    v.control = { ...s0.control, applied: true };
  });
  await writeStorefrontVerdict(app, passingVerdict);
  await recordStorefrontRun(app, 'partial-proof-run', { runId: 'partial-run-1', scenario: s0.id, width: shippedStorefrontProof.widths[0]!, configuration: stockedCfg.id, tier: 'postgres_sandbox' });
  const partialReport = await storefrontProofReport(app, 'partial-proof-run', {
    proof: stockedProof, identity, scenarios: [s0, s1], widths: [shippedStorefrontProof.widths[0]!], playwrightExit: 0, tier: 'postgres_sandbox',
  });
  assert.equal(partialReport.passed, null);
  assert.equal(JSON.parse(formatStorefrontProofJson([partialReport], { tier: 'postgres_sandbox', playwrightExit: 0 })).passed, null);
});

test('per-verdict configDigest and origin binding rejects stale retained verdicts after partial rerun', async t => {
  const { profile } = useDemoConfiguration(t);
  const baseCfg = structuredClone(profile);
  baseCfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  baseCfg.publicOrigin = 'https://shop.example';
  for (const p of baseCfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  const proofFile = { ...shippedStorefrontProof, configurations: [baseCfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
  });
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const fullProof: StorefrontProof = { ...proofDef, configuration: baseCfg.id, configurations: { [baseCfg.id]: baseCfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const oldDigest = storefrontConfigDigest([baseCfg], proofDef.digest);
  const s0 = storefrontScenarios.find(s => s.id === 'lost_response_reload')!;
  const s1 = storefrontScenarios.find(s => s.id === 'decline_retry')!;
  const makeVerdict = (s: StorefrontScenario, runIdValue: string, completedAt: string) => verdictFor(s, 'passed', [], v => {
    Object.assign(v, { runId: runIdValue, completedAt, tier: 'postgres_sandbox', profile: baseCfg.id, width: 1280, build: currentId.build });
    v.control = { ...s.control, applied: s.control.kind !== 'none' };
    v.harness = { ...v.harness, ...currentId.harness, observer: 'package', declaredOutcomes: [...postgresProofOutcomes()] };
  });
  for (const [s, rid] of [[s0, 'old-run-0'], [s1, 'old-run-1']] as const) {
    const v = makeVerdict(s, rid, '2030-11-01T10:00:00.000Z');
    await writeStorefrontVerdict(app, v);
    await recordStorefrontRun(app, 'old-config-run', { runId: rid, scenario: s.id, width: 1280, configuration: baseCfg.id, tier: 'postgres_sandbox', configDigest: oldDigest, origin: baseCfg.publicOrigin });
  }
  // Mutate a setting and rerun only s0; s1 remains bound to oldDigest.
  const editedCfg = structuredClone(baseCfg);
  editedCfg.offer.shippingMinor += 500;
  const newDigest = storefrontConfigDigest([editedCfg], proofDef.digest);
  assert.notEqual(newDigest, oldDigest);
  const freshS0 = makeVerdict(s0, 'new-run-0', '2030-11-02T10:00:00.000Z');
  await writeStorefrontVerdict(app, freshS0);
  await recordStorefrontRun(app, 'new-config-run', { runId: 'new-run-0', scenario: s0.id, width: 1280, configuration: editedCfg.id, tier: 'postgres_sandbox', configDigest: newDigest, origin: editedCfg.publicOrigin! });

  const partialInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [editedCfg.id]: editedCfg },
    backgroundStatus: { configuration: editedCfg.id, project: 'demo', worker: true },
  });
  const refusals = partialInput.storefront?.verdictRefusals ?? {};
  assert.ok(Object.keys(refusals).some(k => k.includes('decline_retry')), 'stale slot must be refused');
  assert.ok(!Object.keys(refusals).some(k => k.includes('lost_response_reload')), 'fresh slot must remain accepted');
  const staleSlotRefusal = Object.entries(refusals).find(([k]) => k.includes('decline_retry'))![1]!;
  assert.match(staleSlotRefusal.observed, /different store configuration/u);
  assert.match(staleSlotRefusal.recheck, /proof:postgres -- --scenario decline_retry/u);
  const partialReport = await verifyApp(partialInput);
  assert.equal(partialReport.proof.matched, false);
  assert.ok(partialReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('configDigest')));

  // Origin mismatch on an older retained verdict is also surfaced even when the newest slot matches the new origin.
  const reoriginCfg = structuredClone(editedCfg);
  reoriginCfg.publicOrigin = 'https://new-shop.example';
  const reoriginDigest = storefrontConfigDigest([reoriginCfg], proofDef.digest);
  const freshOriginS0 = makeVerdict(s0, 'new-origin-0', '2030-11-03T10:00:00.000Z');
  await writeStorefrontVerdict(app, freshOriginS0);
  await recordStorefrontRun(app, 'new-origin-run', { runId: 'new-origin-0', scenario: s0.id, width: 1280, configuration: reoriginCfg.id, tier: 'postgres_sandbox', configDigest: reoriginDigest, origin: reoriginCfg.publicOrigin });
  const originReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [reoriginCfg.id]: reoriginCfg },
    backgroundStatus: { configuration: reoriginCfg.id, project: 'demo', worker: true },
  }));
  assert.equal(originReport.proof.matched, false);
  assert.ok(originReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('origin')));
});

test('unscoped retained verdicts do not poison profile switches, local null origin classifies external verdicts as mismatch, and partial external origin rejects un-rerun local slots', async t => {
  const { profile } = useDemoConfiguration(t);
  const dualCfg = structuredClone(profile);
  dualCfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  dualCfg.renewal.enabled = true;
  delete (dualCfg as { publicOrigin?: string }).publicOrigin;
  for (const p of dualCfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time', 'subscription'] });
  const proofFile = { ...shippedStorefrontProof, configurations: [dualCfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
  });
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const fullProof: StorefrontProof = { ...proofDef, configuration: dualCfg.id, configurations: { [dualCfg.id]: dualCfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const writeMatrix = async (
    cfg: StoreConfig,
    digest: string,
    tagPrefix: string,
    completedAt: string,
    origin?: string,
    onlyScenarios?: readonly string[],
  ) => {
    const oneTimeOnly = cfg.offer.products.every(p => !p.permittedPurchaseModes.includes('subscription'));
    for (const flow of storefrontFlows) {
      for (const tier of flow.tiers) {
        for (const req of tier.scenarios) {
          if (onlyScenarios && !onlyScenarios.includes(req.id)) continue;
          const s = storefrontScenarios.find(item => item.id === req.id);
          if (!s || (oneTimeOnly && s.purchaseMode === 'subscription')) continue;
          const expected = expectedStorefrontResult(s, tier.id === 'fixture_preview' ? fixtureOutcomes : postgresProofOutcomes());
          for (const width of tier.widths ?? [320, 1280]) {
            const rid = `${tagPrefix}-${tier.id}-${s.id}-${width}`;
            const v = verdictFor(s, req.result, [], row => {
              Object.assign(row, { runId: rid, completedAt, tier: tier.id, profile: cfg.id, width, build: currentId.build });
              row.control = { ...s.control, applied: s.control.kind !== 'none' };
              if (s.control.action) row.control.action = s.control.action;
              if (s.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
              row.harness = { ...row.harness, ...currentId.harness, observer: tier.id === 'fixture_preview' ? 'fixture' : 'package', declaredOutcomes: expected.declared };
            });
            await writeStorefrontVerdict(app, v);
            await recordStorefrontRun(app, `${tagPrefix}-${tier.id.replace('_', '-')}`, {
              runId: rid, scenario: s.id, width, configuration: cfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest,
              ...(origin !== undefined ? { origin } : {}),
            });
          }
        }
      }
    }
  };

  // 1. Dual-mode verdicts retained on disk do not poison proof.matched after switching to one_time_only and rerunning applicable slots.
  const dualDigest = storefrontConfigDigest([dualCfg], proofDef.digest);
  await writeMatrix(dualCfg, dualDigest, 'dual-old', '2030-05-01T10:00:00.000Z');
  const oneTimeCfg = structuredClone(dualCfg);
  for (const p of oneTimeCfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  const oneTimeDigest = storefrontConfigDigest([oneTimeCfg], proofDef.digest);
  await writeMatrix(oneTimeCfg, oneTimeDigest, 'onetime-fresh', '2030-05-02T10:00:00.000Z');
  const switchedInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [oneTimeCfg.id]: oneTimeCfg },
    backgroundStatus: { configuration: oneTimeCfg.id, project: 'demo', worker: true },
  });
  const switchedVerified = await verifyApp({
    ...switchedInput, inventoryComplete: true,
    storefront: { ...switchedInput.storefront!, boundOperations: Object.keys(switchedInput.storefront!.declaredOperations) },
  });
  assert.equal(switchedVerified.proof.matched, true);
  assert.equal(switchedVerified.status, 'satisfied');

  // 2. Partial external rerun over local (origin: undefined) verdicts rejects un-rerun local slots as OPENLUP_E_PROOF_MISMATCH.
  await writeMatrix(oneTimeCfg, oneTimeDigest, 'ext-partial', '2030-05-03T10:00:00.000Z', 'https://staging.example', ['lost_response_reload']);
  const partialExtInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [oneTimeCfg.id]: oneTimeCfg },
    origin: 'https://staging.example',
    backgroundStatus: { configuration: oneTimeCfg.id, project: 'demo', worker: true },
  });
  assert.equal(partialExtInput.storefront?.readinessMeta?.proofObserved?.origin, null);
  assert.ok(Object.keys(partialExtInput.storefront?.verdictRefusals ?? {}).some(k => k.includes('decline_retry')));
  const partialExtReport = await verifyApp({
    ...partialExtInput, inventoryComplete: true,
    storefront: { ...partialExtInput.storefront!, boundOperations: Object.keys(partialExtInput.storefront!.declaredOperations) },
  });
  assert.equal(partialExtReport.status, 'unknown');
  assert.equal(partialExtReport.proof.matched, false);
  assert.ok(partialExtReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH' && i.observed?.includes('origin')));

  // 3. Local store (publicOrigin: undefined) with external-origin retained verdicts classifies as OPENLUP_E_PROOF_MISMATCH (passed: null, status: unknown), NOT OPENLUP_E_PROOF_FAILED.
  await writeMatrix(oneTimeCfg, oneTimeDigest, 'ext-full', '2030-05-04T10:00:00.000Z', 'https://staging.example');
  const localVsExternalInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [oneTimeCfg.id]: oneTimeCfg },
    backgroundStatus: { configuration: oneTimeCfg.id, project: 'demo', worker: true },
  });
  const localVsExternalReport = await verifyApp({
    ...localVsExternalInput, inventoryComplete: true,
    storefront: { ...localVsExternalInput.storefront!, boundOperations: Object.keys(localVsExternalInput.storefront!.declaredOperations) },
  });
  assert.equal(localVsExternalReport.status, 'unknown');
  assert.equal(localVsExternalReport.proof.matched, false);
  assert.ok(localVsExternalReport.items.some(i => i.id === 'proof:storefront' && i.passed === null && i.code === 'OPENLUP_E_PROOF_MISMATCH'));
  assert.equal(localVsExternalReport.items.some(i => i.id === 'proof:storefront' && i.code === 'OPENLUP_E_PROOF_FAILED'), false);
});

test('all-declared-not_run proof run returns passed: null and exitCode: 1 with actionable rerun command', async () => {
  const cfg = structuredClone(selectDemoConfiguration());
  const app = await application({ ...verificationPackages, 'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>' });
  const p: StorefrontProof = { source: 'shipped', proofFile: shippedStorefrontProof, digest: null, configuration: cfg.id, configurations: { [cfg.id]: cfg } };
  const id = await storefrontBuildIdentity(app, p, undefined, 'postgres_sandbox');
  const activation = storefrontScenarios.find(s => s.id === 'paid_pending_activation')!;
  const notRunVerdict = verdictFor(activation, 'not_run', notAdmittedFindings(), v => {
    Object.assign(v, { runId: 'only-not-run-1', tier: 'postgres_sandbox', profile: cfg.id, width: 1280, build: id.build });
    v.control = { ...activation.control, applied: false };
    v.harness = { ...v.harness, ...id.harness, observer: 'package', declaredOutcomes: [...postgresProofOutcomes(false)].sort() };
  });
  await writeStorefrontVerdict(app, notRunVerdict);
  await recordStorefrontRun(app, 'all-not-run', { runId: 'only-not-run-1', scenario: activation.id, width: 1280, configuration: cfg.id, tier: 'postgres_sandbox' });

  const report = await storefrontProofReport(app, 'all-not-run', {
    proof: p, identity: id, scenarios: [activation], widths: [1280], playwrightExit: 0, tier: 'postgres_sandbox', checkout: false,
  });
  assert.equal(report.passed, null);
  assert.equal(report.exitCode, 1);
  assert.equal(report.findings[0]?.code, 'OPENLUP_E_PROOF_UNVERIFIED');
  assert.equal(report.nextAction?.command, 'npm run proof:postgres -- --checkout');
  assert.match(report.text, /OPENLUP_E_PROOF_UNVERIFIED/u);
  const parsed = JSON.parse(formatStorefrontProofJson([report], { tier: 'postgres_sandbox', playwrightExit: 0, checkout: false }));
  assert.equal(parsed.passed, null);
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.nextAction.command, 'npm run proof:postgres -- --checkout');
});

test('live stock availability, occupied replenish guidance, foreign worker guard and HTTP Idempotency-Key', async t => {
  const { profile } = useDemoConfiguration(t);
  const cfg = structuredClone(profile);
  cfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  for (const p of cfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  for (const sku of Object.keys(cfg.purchase.stock.quantities)) cfg.purchase.stock.quantities[sku] = 0;
  const firstSku = cfg.offer.products[0]!.sku;
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': await shippedText(),
    'owned/brief.ts': 'export default { providers: { payments: "simulator", tax: "none", email: "capture", shipping: "manual" } };\n',
    '.context/compose-project': 'local-store\n',
  });

  // Live stock via bindings.readAvailability flips empty static quantities to sellable without mutating config.
  const bindingsWithStock: ApplicationBindings = {
    actions: {}, authenticate: async () => ({ customerRef: null, operatorRef: null }), close: async () => {},
    readAvailability: async (_c, sku) => (sku === firstSku ? 5 : 0),
  };
  const viaBindings = await verifyApp(await createVerificationInput(app, bindingsWithStock, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'local-store', worker: true },
  }));
  assert.ok(viaBindings.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === true));

  // Live stock via backgroundStatus.stockAvailability flips 0 -> >0 and keeps occupied replenish guidance when 0.
  const replenished = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'local-store', worker: true, stockAvailability: { [firstSku]: 3 } },
  }));
  assert.ok(replenished.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === true));

  const occupiedEmpty = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'local-store', worker: true, stockAvailability: { [firstSku]: 0 } },
  }));
  assert.ok(occupiedEmpty.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === null && i.code === 'OPENLUP_E_INVENTORY_EMPTY'));
  assert.notEqual(occupiedEmpty.nextAction?.file, 'owned/brief.ts');
  assert.equal(occupiedEmpty.nextAction?.field, 'operator.stockCount');
  assert.match(occupiedEmpty.nextAction?.file ?? '', /\/admin/u);

  const occupiedProofReport = await storefrontProofReport(app, 'occupied-empty-run', {
    proof: { source: 'shipped', proofFile: shippedStorefrontProof, digest: null, configuration: cfg.id, configurations: { [cfg.id]: cfg } },
    scenarios: [storefrontScenarios[0]!], playwrightExit: 0, tier: 'postgres_sandbox',
  });
  assert.notEqual(occupiedProofReport.nextAction?.file, 'owned/brief.ts');
  assert.equal(occupiedProofReport.nextAction?.field, 'operator.stockCount');

  // Foreign compose project or mismatched configuration in backgroundStatus is treated as unknown.
  for (const foreign of [
    { configuration: cfg.id, project: 'other-store', worker: true },
    { configuration: 'other-config', project: 'local-store', worker: true },
  ]) {
    const report = await verifyApp(await createVerificationInput(app, undefined, undefined, {
      configurations: { [cfg.id]: cfg }, backgroundStatus: foreign,
    }));
    const workerItem = report.items.find(i => i.id === 'worker:worker');
    assert.equal(workerItem?.passed, null, JSON.stringify(foreign));
    assert.ok(report.findings.some(f => f.schedule?.kind === 'worker' && f.schedule.effective === 'unknown'));
  }

  // HTTP fallback POST sends Idempotency-Key and validates configuration match.
  let seenKey: string | string[] | undefined;
  let replyConfig = cfg.id;
  const server = createServer((req, res) => {
    seenKey = req.headers['idempotency-key'];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, value: { configuration: replyConfig, worker: true } }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const origin = `http://127.0.0.1:${addr.port}`;
    const httpOk = await verifyApp(await createVerificationInput(app, undefined, undefined, {
      configurations: { [cfg.id]: cfg }, statusOrigin: origin,
    }));
    assert.ok(typeof seenKey === 'string' && seenKey.length >= 16, 'HTTP fallback must send Idempotency-Key');
    assert.ok(httpOk.items.some(i => i.id === 'worker:worker' && i.passed === true));

    replyConfig = 'foreign-config';
    const httpForeign = await verifyApp(await createVerificationInput(app, undefined, undefined, {
      configurations: { [cfg.id]: cfg }, statusOrigin: origin,
    }));
    assert.ok(httpForeign.items.some(i => i.id === 'worker:worker' && i.passed === null));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('createVerificationInput sets inventoryComplete from installed @openlup/* packages so a verified pristine starter reaches satisfied without overrides', async t => {
  const { profile } = useDemoConfiguration(t);
  const cfg = structuredClone(profile);
  cfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  for (const p of cfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  const shippedForCfg = await buildShippedProofFromConfigurations({ [cfg.id]: cfg });
  const proofFile = { ...shippedForCfg, configurations: [cfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
  });
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const fullProof: StorefrontProof = { ...proofDef, configuration: cfg.id, configurations: { [cfg.id]: cfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const digest = storefrontConfigDigest([cfg], proofDef.digest);
  const oneTimeScenarios = storefrontScenarios.filter(s => s.purchaseMode !== 'subscription');
  for (const flow of storefrontFlows) {
    for (const tier of flow.tiers) {
      for (const req of tier.scenarios) {
        const scenario = oneTimeScenarios.find(s => s.id === req.id);
        if (!scenario) continue;
        const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
        for (const width of tier.widths ?? [320, 1280]) {
          const runId = `pristine-${tier.id}-${scenario.id}-${width}`;
          const v = verdictFor(scenario, req.result, [], row => {
            Object.assign(row, { runId, tier: tier.id, width, profile: cfg.id, build: currentId.build });
            row.control.applied = scenario.control.kind !== 'none';
            if (scenario.control.action) row.control.action = scenario.control.action;
            if (scenario.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
            row.harness.observer = tier.id === 'fixture_preview' ? 'fixture' : 'package';
            row.harness.declaredOutcomes = expected.declared;
          });
          await writeStorefrontVerdict(app, v);
          await recordStorefrontRun(app, 'pristine-run', { runId, scenario: scenario.id, width, configuration: cfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest });
        }
      }
    }
  }
  const boundActions = Object.fromEntries(
    ['offer.validate', 'checkout.create', 'checkout.read', 'checkout.continuation', 'checkout.payment', 'checkout.recovery'].map(k => [k, async () => ({ ok: true })]),
  );
  const boundBindings: ApplicationBindings = {
    actions: boundActions as unknown as ApplicationBindings['actions'],
    authenticate: async () => ({ customerRef: null, operatorRef: null }),
    close: async () => {},
  };
  const input = await createVerificationInput(app, boundBindings, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'demo', worker: true },
  });
  assert.equal(input.inventoryComplete, true);
  const report = await verifyApp(input);
  assert.equal(report.status, 'satisfied');
  assert.equal(report.state, 'ready');
  assert.equal(report.nextAction, null);
  assert.equal(report.items.some(i => i.id.includes('inventory_incomplete')), false);

  // Supplying a checkout goal keeps inventoryComplete false so offline --checkout retains checkout_inventory_incomplete.
  const goal: CheckoutGoal = { configuration: cfg.id, client: 'managed', lines: [{ sku: cfg.offer.products[0]!.sku, quantity: 1, mode: 'one_time' }] };
  const goalInput = await createVerificationInput(app, boundBindings, goal, { configurations: { [cfg.id]: cfg } });
  assert.equal(goalInput.inventoryComplete, false);

  // Missing one of the three @openlup/* packages fails closed before reporting inventoryComplete: true.
  const partialPackages = Object.fromEntries(Object.entries(verificationPackages).filter(([k]) => !k.includes('@openlup/outbox')));
  const incompleteApp = await application({
    ...partialPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
  });
  await assert.rejects(
    () => createVerificationInput(incompleteApp, boundBindings, undefined, {
      configurations: { [cfg.id]: cfg },
      backgroundStatus: { configuration: cfg.id, project: 'demo', worker: true },
    }),
    { code: 'starter_storefront_build_identity_unavailable' },
  );

  // Unreadable owned mount still attributes local-default brief providers to brief.json.
  const unreadableApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
    'owned/host-mount.ts': 'throw new Error("broken");\n',
  });
  const unreadableInput = await createVerificationInput(unreadableApp, undefined, undefined, { configurations: { [cfg.id]: cfg } });
  assert.equal(unreadableInput.storefront?.providers?.find(p => p.kind === 'tax')?.file, 'brief.json');
  assert.equal(unreadableInput.storefront?.providers?.find(p => p.kind === 'payments')?.file, 'owned/host-mount.ts');
});

test('readiness observes live bound operations from real application.status without injected bindings and rejects partial, stopped or foreign hosts', async t => {
  const { profile } = useDemoConfiguration(t);
  const cfg = structuredClone(profile);
  cfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
  for (const p of cfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  const shippedForCfg = await buildShippedProofFromConfigurations({ [cfg.id]: cfg });
  const proofFile = { ...shippedForCfg, configurations: [cfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
    '.context/compose-project': 'live-bound-store\n',
  });
  const proofDef = await readStorefrontProof(app, undefined, undefined, '');
  const fullProof: StorefrontProof = { ...proofDef, configuration: cfg.id, configurations: { [cfg.id]: cfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const digest = storefrontConfigDigest([cfg], proofDef.digest);
  const oneTimeScenarios = storefrontScenarios.filter(s => s.purchaseMode !== 'subscription');
  for (const flow of storefrontFlows) {
    for (const tier of flow.tiers) {
      for (const req of tier.scenarios) {
        const scenario = oneTimeScenarios.find(s => s.id === req.id);
        if (!scenario) continue;
        const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
        for (const width of tier.widths ?? [320, 1280]) {
          const runId = `live-bound-${tier.id}-${scenario.id}-${width}`;
          const v = verdictFor(scenario, req.result, [], row => {
            Object.assign(row, { runId, tier: tier.id, width, profile: cfg.id, build: currentId.build });
            row.control.applied = scenario.control.kind !== 'none';
            if (scenario.control.action) row.control.action = scenario.control.action;
            if (scenario.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
            row.harness.observer = tier.id === 'fixture_preview' ? 'fixture' : 'package';
            row.harness.declaredOutcomes = expected.declared;
          });
          await writeStorefrontVerdict(app, v);
          await recordStorefrontRun(app, 'live-bound-run', { runId, scenario: scenario.id, width, configuration: cfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest });
        }
      }
    }
  }
  const stockAvailability = Object.fromEntries(cfg.offer.products.map(p => [p.sku, 10]));
  const allOps = ['offer.validate', 'checkout.create', 'checkout.read', 'checkout.continuation', 'checkout.payment', 'checkout.recovery'] as const;
  const makeServer = async (ops: readonly string[], serverCfg: StoreConfig) => {
    const serverBindings: ApplicationBindings = {
      actions: Object.fromEntries(ops.map(op => [op, async () => ({ ok: true, value: {} })])) as unknown as ApplicationBindings['actions'],
      authenticate: async () => ({ customerRef: null, operatorRef: null }),
      close: async () => {},
    };
    const srv = createApplication(serverBindings, serverCfg, 0);
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise<void>(resolve => srv.close(() => resolve())));
    const addr = srv.address();
    assert.ok(addr && typeof addr !== 'string');
    return `http://127.0.0.1:${addr.port}`;
  };

  // Positive control: real createApplication host with all 6 checkout ops bound, NO injected bindings in createVerificationInput (including trailing slash).
  const liveOrigin = await makeServer(allOps, cfg);
  const liveInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'live-bound-store', worker: true, stockAvailability },
    statusOrigin: `${liveOrigin}/`,
  });
  assert.deepEqual(liveInput.storefront?.boundOperations, [...allOps]);
  const liveReport = await verifyApp(liveInput);
  assert.equal(liveReport.status, 'satisfied');
  assert.equal(liveReport.state, 'ready');
  assert.equal(liveReport.nextAction, null);
  assert.ok(liveReport.storefront?.flows.every(f => f.bound.state === 'met' && f.proven.state === 'met'));

  // Negative control 0: a real fixture host (dataMode: 'fixture') must NEVER satisfy boundOperations.
  const fixtureHost = await createFixtureHost(cfg, undefined, pathToFileURL(join(app, 'owned/storefront-proof.json')));
  const fixtureServer = createApplication(undefined, cfg, 0, { dataMode: 'fixture', fixture: fixtureHost });
  await new Promise<void>(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => fixtureServer.close(() => resolve())));
  const fixtureAddr = fixtureServer.address();
  assert.ok(fixtureAddr && typeof fixtureAddr !== 'string');
  const fixtureInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'live-bound-store', worker: true, stockAvailability },
    statusOrigin: `http://127.0.0.1:${fixtureAddr.port}`,
  });
  assert.deepEqual(fixtureInput.storefront?.boundOperations, []);
  const fixtureReport = await verifyApp(fixtureInput);
  assert.equal(fixtureReport.status, 'unknown');
  assert.ok(fixtureReport.storefront?.flows.some(f => f.bound.state === 'unmet'));

  // Negative control 1: stopped/unreachable host without live boundOperations keeps bound unmet.
  const stoppedInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'live-bound-store', worker: true, stockAvailability },
  });
  assert.deepEqual(stoppedInput.storefront?.boundOperations, []);
  const stoppedReport = await verifyApp(stoppedInput);
  assert.equal(stoppedReport.status, 'unknown');
  assert.ok(stoppedReport.storefront?.flows.some(f => f.bound.state === 'unmet'));

  // Negative control 2: running host missing checkout.create (5 of 6) keeps bound unmet.
  const partialOrigin = await makeServer(allOps.filter(op => op !== 'checkout.create'), cfg);
  const partialInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'live-bound-store', worker: true, stockAvailability },
    statusOrigin: partialOrigin,
  });
  assert.equal(partialInput.storefront?.boundOperations?.length, 5);
  const partialReport = await verifyApp(partialInput);
  assert.equal(partialReport.status, 'unknown');
  assert.ok(partialReport.storefront?.flows.some(f => f.bound.state === 'unmet'));

  // Negative control 3: foreign project or mismatched configuration rejects boundOperations.
  const foreignInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'other-project', worker: true, stockAvailability, boundOperations: [...allOps] },
  });
  assert.deepEqual(foreignInput.storefront?.boundOperations, []);
  assert.equal((await verifyApp(foreignInput)).status, 'unknown');

  // Negative control 4: fetchStatusOrigin rejects foreign background.project on merge, replayed: true, and non-200 HTTP responses.
  let stubStatus = 200;
  let stubPayload: unknown = {};
  const stubServer = createServer((_req, res) => {
    res.writeHead(stubStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(stubPayload));
  });
  await new Promise<void>(resolve => stubServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => stubServer.close(() => resolve())));
  const stubAddr = stubServer.address();
  assert.ok(stubAddr && typeof stubAddr !== 'string');
  const stubOrigin = `http://127.0.0.1:${stubAddr.port}`;
  const fullBindings = allOps.map(operation => ({ operation, declared: true, bound: true, checked: false }));
  for (const [status, payload] of [
    [200, { ok: true, value: { dataMode: 'database', configuration: cfg.id, background: { configuration: cfg.id, project: 'foreign-project', worker: true }, bindings: fullBindings } }],
    [200, { ok: true, replayed: true, value: { dataMode: 'database', configuration: cfg.id, bindings: fullBindings } }],
    [503, { ok: true, value: { dataMode: 'database', configuration: cfg.id, bindings: fullBindings } }],
  ] as const) {
    stubStatus = status;
    stubPayload = payload;
    const rejectedInput = await createVerificationInput(app, undefined, undefined, {
      configurations: { [cfg.id]: cfg },
      backgroundStatus: { configuration: cfg.id, project: 'live-bound-store', worker: true, stockAvailability },
      statusOrigin: stubOrigin,
    });
    assert.deepEqual(rejectedInput.storefront?.boundOperations, [], JSON.stringify({ status, payload }));
    assert.equal((await verifyApp(rejectedInput)).status, 'unknown');
  }
});

test('running-configuration isolation prevents sibling stock contamination and missing or partial live stock never falls back to seed', async t => {
  const { profile } = useDemoConfiguration(t);
  const configIds = Object.keys(configurations);
  const firstId = configIds[0]!;
  const runningCfg = structuredClone(configurations[firstId]!);
  const siblingCfg = structuredClone(configIds[1] ? configurations[configIds[1]!]! : runningCfg);
  if (!configIds[1]) siblingCfg.id = `${firstId}-sibling`;
  for (const cfg of [runningCfg, siblingCfg]) {
    cfg.briefProviders = { payments: 'simulator', tax: 'none', email: 'capture', shipping: 'manual' };
    for (const p of cfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  }
  const siblingStock = Object.fromEntries(siblingCfg.offer.products.map(p => [p.sku, 10]));
  siblingCfg.purchase.stock.quantities = siblingStock;
  runningCfg.purchase.stock.quantities = Object.fromEntries(runningCfg.offer.products.map(p => [p.sku, 10]));
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': await shippedText(),
    '.context/compose-project': 'multi-store\n',
  });
  const emptyRunningStock = Object.fromEntries(runningCfg.offer.products.map(p => [p.sku, 0]));
  assert.ok(siblingCfg.offer.products.every(p => (siblingCfg.purchase.stock.quantities[p.sku] ?? 0) > 0));

  // Without --configuration, readiness scopes to the running configuration (0/3) and never counts sibling stock (3/3).
  const isolatedInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [runningCfg.id]: runningCfg, [siblingCfg.id]: siblingCfg },
    backgroundStatus: { configuration: runningCfg.id, project: 'multi-store', worker: true, stockAvailability: emptyRunningStock },
  });
  assert.equal(isolatedInput.candidate.configuration, runningCfg.id);
  assert.equal(isolatedInput.storefront?.readinessMeta?.inventory?.sellableCount, 0);
  assert.equal(isolatedInput.storefront?.readinessMeta?.inventory?.totalCount, runningCfg.offer.products.length);
  const isolatedReport = await verifyApp(isolatedInput);
  assert.ok(isolatedReport.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === null && i.code === 'OPENLUP_E_INVENTORY_EMPTY'));

  // Explicit --configuration for the unstarted sibling rejects the running store's worker and stock.
  const siblingInput = await createVerificationInput(app, undefined, undefined, {
    configurations: { [runningCfg.id]: runningCfg, [siblingCfg.id]: siblingCfg },
    configuration: siblingCfg.id,
    backgroundStatus: { configuration: runningCfg.id, project: 'multi-store', worker: true, stockAvailability: emptyRunningStock, boundOperations: ['offer.validate'] },
  });
  assert.deepEqual(siblingInput.storefront?.boundOperations, []);
  const siblingReport = await verifyApp(siblingInput);
  assert.ok(siblingReport.items.some(i => i.id === 'worker:worker' && i.passed === null));

  // Missing, empty, partial liveStock or null readAvailability on a live store never fall back to static positive seed stock.
  assert.ok(profile.offer.products.length >= 2);
  const firstSku = runningCfg.offer.products[0]!.sku;
  for (const bg of [
    { configuration: runningCfg.id, project: 'multi-store', worker: true },
    { configuration: runningCfg.id, project: 'multi-store', worker: true, stockAvailability: {} },
    { configuration: runningCfg.id, project: 'multi-store', worker: true, stockAvailability: { [firstSku]: 0 } },
  ]) {
    const report = await verifyApp(await createVerificationInput(app, undefined, undefined, {
      configurations: { [runningCfg.id]: runningCfg },
      backgroundStatus: bg,
    }));
    assert.ok(report.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === null && i.code === 'OPENLUP_E_INVENTORY_EMPTY'), JSON.stringify(bg));
  }
  const nullAvailabilityBindings: ApplicationBindings = {
    actions: {}, authenticate: async () => ({ customerRef: null, operatorRef: null }), close: async () => {},
    readAvailability: async () => null,
  };
  const nullAvailReport = await verifyApp(await createVerificationInput(app, nullAvailabilityBindings, undefined, {
    configurations: { [runningCfg.id]: runningCfg },
    backgroundStatus: { configuration: runningCfg.id, project: 'multi-store', worker: true },
  }));
  assert.ok(nullAvailReport.items.some(i => i.id === 'inventory:sellable-stock' && i.passed === null && i.code === 'OPENLUP_E_INVENTORY_EMPTY'));
});

test('replenished live stock unlocks proof admission, proof report and satisfied readiness on a stock-0 store without mutating config', async t => {
  const [firstId] = Object.keys(configurations);
  assert.ok(firstId);
  const zeroCfg = structuredClone(configurations[firstId]!);
  delete zeroCfg.briefProviders;
  delete zeroCfg.publicOrigin;
  zeroCfg.renewal.enabled = true;
  for (const sku of Object.keys(zeroCfg.purchase.stock.quantities)) zeroCfg.purchase.stock.quantities[sku] = 0;
  const firstSku = zeroCfg.offer.products[0]!.sku;
  const originalStock = structuredClone(configurations[zeroCfg.id]!.purchase.stock.quantities);
  configurations[zeroCfg.id]!.purchase.stock.quantities = structuredClone(zeroCfg.purchase.stock.quantities);
  t.after(() => { configurations[zeroCfg.id]!.purchase.stock.quantities = originalStock; });

  const liveStock = Object.fromEntries(zeroCfg.offer.products.map(p => [p.sku, 25]));
  const shippedForLive = await buildShippedProofFromConfigurations({ [zeroCfg.id]: zeroCfg }, 'fixture_preview', liveStock);
  const proofFile = { ...shippedForLive, configurations: [zeroCfg.id] as [string, ...string[]], widths: [1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
    '.context/compose-project': 'zero-stock-store\n',
  });

  // Unreplenished stock-0 (absent liveStock or live stock 0) still refuses starter_storefront_selection_unsellable.
  assertFourParts(await refusalOf(() => readStorefrontProof(app, 'fixture_preview', undefined, '', {})), 'starter_storefront_selection_unsellable');
  assertFourParts(await refusalOf(() => readStorefrontProof(app, 'fixture_preview', undefined, '', { [firstSku]: 0 })), 'starter_storefront_selection_unsellable');

  // Replenished live stock admits readStorefrontProof without mutating config and keeps configDigest stable.
  const admitted = await readStorefrontProof(app, 'fixture_preview', undefined, '', liveStock);
  assert.equal(admitted.configuration, zeroCfg.id);
  assert.equal(zeroCfg.purchase.stock.quantities[firstSku], 0);
  const fullProof: StorefrontProof = { ...admitted, configuration: zeroCfg.id, configurations: { [zeroCfg.id]: zeroCfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const digest = storefrontConfigDigest([zeroCfg], admitted.digest);
  const applicableScenarios = storefrontScenarios.flatMap(s => storeScenario(s, zeroCfg) ?? []);
  for (const flow of storefrontFlows) {
    for (const tier of flow.tiers) {
      for (const req of tier.scenarios) {
        const scenario = applicableScenarios.find(s => s.id === req.id);
        if (!scenario) continue;
        const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
        for (const width of tier.widths ?? [320, 1280]) {
          const runId = `replenished-${tier.id}-${scenario.id}-${width}`;
          const v = verdictFor(scenario, req.result, [], row => {
            Object.assign(row, { runId, tier: tier.id, width, profile: zeroCfg.id, build: currentId.build });
            row.control.applied = scenario.control.kind !== 'none';
            if (scenario.control.action) row.control.action = scenario.control.action;
            if (scenario.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
            row.harness = { ...row.harness, ...currentId.harness, observer: tier.id === 'fixture_preview' ? 'fixture' : 'package', declaredOutcomes: expected.declared };
          });
          await writeStorefrontVerdict(app, v);
          const tag = tier.id === 'fixture_preview' ? 'replenished-fixture' : 'replenished-postgres';
          await recordStorefrontRun(app, tag, { runId, scenario: scenario.id, width, configuration: zeroCfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest });
        }
      }
    }
  }

  // storefrontProofReport passes with liveStock and still fails with OPENLUP_E_INVENTORY_EMPTY without liveStock.
  const firstScenario = storefrontFlows.flatMap(f => f.tiers)
    .filter(t => t.id === 'fixture_preview')
    .flatMap(t => t.scenarios)
    .map(req => applicableScenarios.find(s => s.id === req.id))
    .find(Boolean)!;
  const reportWithLive = await storefrontProofReport(app, 'replenished-fixture', {
    proof: fullProof, identity: currentId, scenarios: [firstScenario], widths: [1280], playwrightExit: 0, tier: 'fixture_preview', liveStock,
  });
  assert.equal(reportWithLive.passed, true, JSON.stringify(reportWithLive.findings));
  assert.equal(reportWithLive.exitCode, 0);
  assert.equal(reportWithLive.nextAction, null);
  assert.equal(reportWithLive.proof.configDigest, digest);

  const reportWithoutLive = await storefrontProofReport(app, 'replenished-fixture', {
    proof: fullProof, identity: currentId, scenarios: [firstScenario], widths: [1280], playwrightExit: 0, tier: 'fixture_preview',
  });
  assert.equal(reportWithoutLive.passed, null);
  assert.equal(reportWithoutLive.nextAction?.code, 'OPENLUP_E_INVENTORY_EMPTY');

  // Readiness reaches satisfied after replenishment without mutating owned config.
  const allOps = ['offer.validate', 'checkout.create', 'checkout.read', 'checkout.continuation', 'checkout.payment', 'checkout.recovery'];
  const readinessReport = await verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [zeroCfg.id]: zeroCfg },
    backgroundStatus: { configuration: zeroCfg.id, project: 'zero-stock-store', worker: true, stockAvailability: liveStock, boundOperations: allOps },
  }));
  assert.equal(readinessReport.status, 'satisfied');
  assert.equal(readinessReport.state, 'ready');
  assert.equal(readinessReport.nextAction, null);

  // Partial-zero v2 mixed checkout proof recovers when replenished live stock is supplied via OPENLUP_STOREFRONT_LIVE_STOCK.
  if (zeroCfg.offer.products.length >= 2) {
    const partialCfg = structuredClone(zeroCfg);
    partialCfg.offer.purchaseSelectionVersion = 2;
    const [prodA, prodB] = partialCfg.offer.products;
    Object.assign(prodA!, { permittedPurchaseModes: ['one_time', 'subscription'] });
    Object.assign(prodB!, { permittedPurchaseModes: ['one_time'] });
    partialCfg.purchase.stock.quantities = Object.fromEntries(partialCfg.offer.products.map(p => [p.sku, p.sku === prodA!.sku ? 10 : 0]));
    const previousLive = env.OPENLUP_STOREFRONT_LIVE_STOCK;
    delete env.OPENLUP_STOREFRONT_LIVE_STOCK;
    try {
      assertFourParts(await refusalOf(() => checkoutProofFile(proofFile, partialCfg)), 'starter_storefront_selection_unsellable');
      env.OPENLUP_STOREFRONT_LIVE_STOCK = JSON.stringify({ [prodA!.sku]: 10, [prodB!.sku]: 25 });
      const recoveredCheckout = await checkoutProofFile(proofFile, partialCfg);
      assert.ok(recoveredCheckout.routes?.selectionEntry?.subscription?.includes(encodeURIComponent(prodB!.sku)));
    } finally {
      if (previousLive === undefined) delete env.OPENLUP_STOREFRONT_LIVE_STOCK;
      else env.OPENLUP_STOREFRONT_LIVE_STOCK = previousLive;
    }
  }
});

test('failed browser proof marker refuses retained verdicts until a newer passing run supersedes them', async t => {
  const { profile } = useDemoConfiguration(t);
  const cfg = structuredClone(profile);
  delete cfg.briefProviders;
  delete cfg.publicOrigin;
  cfg.renewal.enabled = true;
  for (const p of cfg.offer.products) Object.assign(p, { permittedPurchaseModes: ['one_time'] });
  const liveStock = Object.fromEntries(cfg.offer.products.map(p => [p.sku, 25]));
  const shippedForCfg = await buildShippedProofFromConfigurations({ [cfg.id]: cfg }, 'fixture_preview', liveStock);
  const proofFile = { ...shippedForCfg, configurations: [cfg.id] as [string, ...string[]], widths: [320, 1280] as [number, ...number[]] };
  const app = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(proofFile),
    '.context/compose-project': 'failed-marker-store\n',
  });
  const admitted = await readStorefrontProof(app, 'fixture_preview', undefined, '', liveStock);
  const fullProof: StorefrontProof = { ...admitted, configuration: cfg.id, configurations: { [cfg.id]: cfg } };
  const currentId = await storefrontBuildIdentity(app, fullProof, undefined, 'postgres_sandbox');
  const digest = storefrontConfigDigest([cfg], admitted.digest);
  const applicableScenarios = storefrontScenarios.filter(s => storeScenario(s, cfg) !== undefined);
  const declared = postgresProofOutcomes(false);
  const allOps = ['offer.validate', 'checkout.create', 'checkout.read', 'checkout.continuation', 'checkout.payment', 'checkout.recovery'];

  const writeAllVerdicts = async (tagPrefix: string, completedAt: string) => {
    for (const flow of storefrontFlows) {
      for (const tier of flow.tiers) {
        for (const req of tier.scenarios) {
          const scenario = applicableScenarios.find(s => s.id === req.id);
          if (!scenario) continue;
          const expected = expectedStorefrontResult(scenario, tier.id === 'fixture_preview' ? fixtureOutcomes : declared);
          for (const width of tier.widths ?? [320, 1280]) {
            const runId = `${tagPrefix}-${tier.id}-${scenario.id}-${width}`;
            const v = verdictFor(scenario, req.result, [], row => {
              Object.assign(row, { runId, tier: tier.id, width, profile: cfg.id, build: currentId.build, completedAt });
              row.control.applied = scenario.control.kind !== 'none';
              if (scenario.control.action) row.control.action = scenario.control.action;
              if (scenario.control.kind === 'other_policy') row.control.negates = 'awaiting_payment';
              row.harness = { ...row.harness, ...currentId.harness, observer: tier.id === 'fixture_preview' ? 'fixture' : 'package', declaredOutcomes: expected.declared };
            });
            await writeStorefrontVerdict(app, v);
            await recordStorefrontRun(app, `${tagPrefix}-${tier.id === 'fixture_preview' ? 'fixture' : 'postgres'}`, {
              runId, scenario: scenario.id, width, configuration: cfg.id, tier: tier.id as 'fixture_preview' | 'postgres_sandbox', configDigest: digest,
            });
          }
        }
      }
    }
  };

  await writeAllVerdicts('failedrun1', '2030-01-15T10:00:00.000Z');
  await writeFile(join(app, verdictDirectory, 'run-failedrun1-fixture.failed.json'),
    JSON.stringify({ tag: 'failedrun1-fixture', playwrightExit: 1, code: 'starter_storefront_browser_failed' }) + '\n');

  const files = (await readdir(join(app, verdictDirectory))).sort();
  const contexts = await readStorefrontRunContexts(app, files);
  assert.ok([...contexts.values()].some(c => c.cause === undefined && c.runFailure?.includes('starter_storefront_browser_failed') && c.runFailure.includes('status 1')));

  const checkReadiness = async () => verifyApp(await createVerificationInput(app, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'failed-marker-store', worker: true, stockAvailability: liveStock, boundOperations: allOps },
  }));
  const refused = await checkReadiness();
  assert.notEqual(refused.status, 'satisfied');

  // Corrupt or unreadable run-<tag>.failed.json must also fail closed.
  await writeFile(join(app, verdictDirectory, 'run-failedrun1-fixture.failed.json'), '{not-valid-json');
  const corruptContexts = await readStorefrontRunContexts(app, files);
  assert.ok([...corruptContexts.values()].some(c => c.cause === undefined && c.runFailure?.includes('unreadable failure marker')));
  assert.notEqual((await checkReadiness()).status, 'satisfied');

  // A subsequent passing run with a newer tag and later timestamp supersedes the failed run cleanly.
  await writeAllVerdicts('passedrun2', '2030-01-15T10:05:00.000Z');
  const recovered = await checkReadiness();
  assert.equal(recovered.status, 'satisfied', JSON.stringify(recovered.items.filter(i => i.passed !== true)));
  assert.equal(recovered.state, 'ready');

  // A failed owned-checkout scenario verdict inside a run with run-<tag>.failed.json preserves its own checkout_create_missing refusal.
  const ownedProofFile = {
    ...proofFile,
    host: { client: { directory: 'owned/client', buildCommand: 'vite build', outputDirectory: 'dist', paths: 'all' as const } },
  };
  const ownedApp = await application({
    ...verificationPackages,
    'dist/index.html': '<!doctype html><script type="module" src="/assets/app.js"></script>',
    'owned/client/dist/index.html': '<!doctype html><script type="module" src="/_owned-client/app.js"></script>',
    'owned/storefront-proof.json': JSON.stringify(ownedProofFile),
    '.context/compose-project': 'failed-owned-store\n',
  });
  const ownedAdmitted = await readStorefrontProof(ownedApp, 'fixture_preview', undefined, '', liveStock);
  const ownedFullProof: StorefrontProof = { ...ownedAdmitted, configuration: cfg.id, configurations: { [cfg.id]: cfg } };
  const ownedId = await storefrontBuildIdentity(ownedApp, ownedFullProof, undefined, 'fixture_preview');
  const ownedDigest = storefrontConfigDigest([cfg], ownedAdmitted.digest);
  const ownedClientDigest = ownedId.build.clients.find(c => c.name === 'owned')!.digest;
  const duplicateScenario = applicableScenarios.find(s => s.id === 'duplicate_submit')!;
  const duplicateExpected = expectedStorefrontResult(duplicateScenario, fixtureOutcomes);
  const failedRunId = 'failedscenario-fixture-duplicate_submit-320';
  const failedVerdict = verdictFor(duplicateScenario, 'failed', [{
    code: 'stimulus_not_create', run: 'clean', step: 0,
    observed: 'No checkout create reached the host.', cause: 'The submit action anchor did not resolve.',
    fix: 'Restore action:place_order.', recheck: 'Run npm run proof:fixture -- --scenario duplicate_submit --width 320.',
  }], row => {
    Object.assign(row, { runId: failedRunId, tier: 'fixture_preview', width: 320, profile: cfg.id, build: ownedId.build, completedAt: '2030-01-15T10:02:00.000Z' });
    row.control.applied = true;
    row.stimulus = {};
    row.steps = row.steps.map(step => ({ ...step, clientBuild: `owned:${ownedClientDigest}` }));
    row.harness = { ...row.harness, ...ownedId.harness, observer: 'fixture', declaredOutcomes: duplicateExpected.declared };
  });
  await writeStorefrontVerdict(ownedApp, failedVerdict);
  await recordStorefrontRun(ownedApp, 'failedscenario-fixture', {
    runId: failedRunId, scenario: duplicateScenario.id, width: 320, configuration: cfg.id, tier: 'fixture_preview', configDigest: ownedDigest,
  });
  await writeFile(join(ownedApp, verdictDirectory, 'run-failedscenario-fixture.failed.json'),
    JSON.stringify({ tag: 'failedscenario-fixture', playwrightExit: 1, code: 'starter_storefront_browser_failed' }) + '\n');
  const failedScenarioReport = await verifyApp(await createVerificationInput(ownedApp, undefined, undefined, {
    configurations: { [cfg.id]: cfg },
    backgroundStatus: { configuration: cfg.id, project: 'failed-owned-store', worker: true, stockAvailability: liveStock, boundOperations: allOps },
  }));
  const fixtureTier = failedScenarioReport.storefront!.flows.find(f => f.id === 'purchase_continuation')!.proven.tiers.find(t => t.id === 'fixture_preview')!;
  const duplicateRow = fixtureTier.present.find(row => row.scenario === 'duplicate_submit' && row.width === 320);
  assert.equal(duplicateRow?.result, 'failed');
  assert.ok(duplicateRow?.refusal?.cause.includes('(checkout_create_missing)'), JSON.stringify(duplicateRow?.refusal));
  assert.ok(duplicateRow?.refusal?.recheck.includes('--scenario duplicate_submit --width 320'), JSON.stringify(duplicateRow?.refusal));
});
