import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { env } from 'node:process';
import { pathToFileURL } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import test from 'node:test';
import * as lifecycle from '@openlup/platform/lifecycle';
import { shippedStorefrontProof, storefrontProofMatrix as computeRealProofMatrix } from '../browser/storefront-proof-kit.ts';
import { evidenceDiff, starterUpgrade } from '../starter-upgrade.mjs';

const block = line => `<!-- BEGIN:openlup-agent-rules -->\n${line}\n<!-- END:openlup-agent-rules -->`;
const hash = value => createHash('sha256').update(value).digest('hex');
const carrier = (version, file) => JSON.stringify({ version, files: { 'managed.txt': file, 'starter-upgrade.mjs': 'export {};\n' } });
const source = 'https://raw.githubusercontent.com/openlup/openlup';
const tag = version => `openlup-core-v${version}`;
const snapshotUrl = (version, ref = tag(version)) => `${source}/${ref}/examples/neutral-store/release-inputs/${tag(version)}/snapshot.json`;
const rulesUrl = version => `${source}/${tag(version)}/examples/neutral-store/AGENTS.template.md`;

// The shipped values, never the owned file: a store edits that file, and these tests must hold for every store.
const shippedProofBytes = JSON.stringify(shippedStorefrontProof, null, 2);
let cachedMatricesPromise;
async function defaultProofMatrices() {
  if (!cachedMatricesPromise) {
    cachedMatricesPromise = (async () => {
      const scratchDir = await realpath(await mkdtemp(join(tmpdir(), 'openlup-proof-matrix-cache-')));
      try {
        const absent = {
          fixture_preview: await computeRealProofMatrix(scratchDir, 'fixture_preview'),
          postgres_sandbox: await computeRealProofMatrix(scratchDir, 'postgres_sandbox'),
        };
        await mkdir(join(scratchDir, 'owned'), { recursive: true });
        await writeFile(join(scratchDir, 'owned/storefront-proof.json'), shippedProofBytes);
        const shipped = {
          fixture_preview: await computeRealProofMatrix(scratchDir, 'fixture_preview'),
          postgres_sandbox: await computeRealProofMatrix(scratchDir, 'postgres_sandbox'),
        };
        return { shippedSha: hash(shippedProofBytes), absent, shipped };
      } finally {
        await rm(scratchDir, { recursive: true, force: true });
      }
    })();
  }
  return await cachedMatricesPromise;
}

async function store(t, oldVersion = '1.6.0', backfilled = false) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'openlup-starter-upgrade-test-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = '1.7.0';
  const releases = {
    [oldVersion]: { snapshot: carrier(oldVersion, 'before\n'), rules: block('Old rules') },
    [target]: { snapshot: carrier(target, 'after\n'), rules: block('New rules') },
  };
  const put = async (path, body) => {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, body);
  };
  const read = path => readFile(join(root, path), 'utf8');
  await put('AGENTS.md', `Store header\r\n${releases[oldVersion].rules}\nStore footer\r\n`);
  await put('ownership.json', JSON.stringify({
    schemaVersion: 1, owned: ['AGENTS.md'], managed: ['ownership.json', 'lifecycle.mjs'], generated: [],
  }));
  const proofKit = new URL('../browser/storefront-proof-kit.ts', import.meta.url).href;
  const cachedMatrices = await defaultProofMatrices();
  await put('browser/storefront-proof-kit.ts', `
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cwd } from 'node:process';
const cached = ${JSON.stringify(cachedMatrices)};
export async function storefrontProofMatrix(root, tier) {
  if (cwd() !== root) throw new Error('proof matrix must run in the target directory');
  if (tier === 'fixture_preview' || tier === 'postgres_sandbox') {
    try {
      const bytes = await readFile(join(root, 'owned/storefront-proof.json'));
      if (createHash('sha256').update(bytes).digest('hex') === cached.shippedSha) {
        return structuredClone(cached.shipped[tier]);
      }
    } catch (error) {
      if (error?.code === 'ENOENT') return structuredClone(cached.absent[tier]);
    }
  }
  const { storefrontProofMatrix: matrix } = await import(${JSON.stringify(proofKit)});
  return matrix(root, tier);
}
`);
  await put('managed.txt', 'before\n');
  await put('starter-upgrade.mjs', 'export {};\n');
  await put('.starter-origin.json', JSON.stringify({ setVersion: oldVersion }));
  const pins = () => Object.fromEntries(Object.entries(releases).map(([version, release]) => [version, {
    snapshot: hash(release.snapshot), rules: hash(release.rules),
  }]));
  const pinTarget = () => put('node_modules/@openlup/platform/package.json', JSON.stringify({ openlupStarterSnapshots: pins() }));
  await pinTarget();
  const log = t.mock.method(console, 'log', () => undefined);
  const omit = new Set(), calls = [], registry = new Map();
  const fetcher = async address => {
    calls.push(address);
    if (registry.has(address)) return new Response(registry.get(address));
    const version = /openlup-core-v(\d+\.\d+\.\d+)/u.exec(address)?.[1];
    const release = releases[version];
    if (!release || omit.has(version)) return new Response(null, { status: 404 });
    if (address === rulesUrl(version)) return new Response(release.rules);
    const snapshotRef = backfilled && version === oldVersion ? 'main' : tag(version);
    if (address === snapshotUrl(version, snapshotRef)) return new Response(release.snapshot);
    return new Response(null, { status: 404 });
  };
  const invoke = (args, commands = lifecycle) => starterUpgrade(root, args, async () => ({
    starterVersion: oldVersion, record: '.starter-origin.json',
  }), commands, fetcher);
  const run = (...args) => invoke(['--to', target, ...args]);
  return { target, put, read, run, invoke, log, omit, calls, releases, root, pinTarget, pins, registry };
}

test('the starter resolves both carriers by version and planning leaves store bytes untouched', async t => {
  const { target, run, read, log, omit, releases, calls } = await store(t);
  const from = '1.6.0';
  const origin = await read('.starter-origin.json'), guide = await read('AGENTS.md');
  assert.equal(await run('--plan'), 0);
  assert.deepEqual(calls, [snapshotUrl(from), rulesUrl(from), snapshotUrl(target), rulesUrl(target)]);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]).files.map(({ action }) => action), ['replace', 'replace', 'unchanged']);
  assert.equal(await read('managed.txt'), 'before\n');
  assert.equal(await read('.starter-origin.json'), origin);
  assert.equal(await read('AGENTS.md'), guide);
  calls.length = 0;
  omit.add(target);
  await assert.rejects(run('--plan'), error => error.code === 'starter_upgrade_carrier_missing'
    && error.observed.includes(`openlup-core-v${target}/snapshot.json`));
  assert.deepEqual(calls, [snapshotUrl(from), rulesUrl(from), snapshotUrl(target), rulesUrl(target)]);
  omit.clear();
  const original = releases[target].snapshot;
  releases[target].snapshot = original + '\n';
  await assert.rejects(run('--plan'), error => error.code === 'starter_upgrade_carrier_invalid');
  releases[target].snapshot = original;
  assert.equal(await run(), 0);
  assert.equal(await read('managed.txt'), 'after\n');
  assert.equal(await read('AGENTS.md'), guide.replace('Old rules', 'New rules'));
  assert.equal(JSON.parse(await read('.starter-origin.json')).upgrade.to, target);
});

test('a later release can supply its carrier pins through the verified Platform tarball', async t => {
  const { root, target, put, run, pins, registry } = await store(t);
  const oldVersion = '1.6.0';
  await put('node_modules/@openlup/platform/package.json', JSON.stringify({ openlupStarterSnapshots: { [oldVersion]: pins()[oldVersion] } }));
  const manifest = { name: '@openlup/platform', version: target, openlupStarterSnapshots: pins() };
  await put('package/package.json', JSON.stringify(manifest));
  const tarball = 'https://registry.npmjs.org/@openlup/platform/-/platform-' + target + '.tgz';
  const archive = execFileSync('tar', ['-czf', '-', 'package/package.json'], { cwd: root });
  const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  registry.set('https://registry.npmjs.org/@openlup%2fplatform/' + target, JSON.stringify({
    ...manifest, dist: { tarball, integrity },
  }));
  registry.set(tarball, archive);
  assert.equal(await run('--plan'), 0);
  registry.set(tarball, Buffer.from('different bytes'));
  await assert.rejects(run('--plan'), error => error.code === 'starter_upgrade_carrier_missing' && error.observed.includes(target));
});

test('planning an older origin uses the backfill and prints an executable local edit repair', async t => {
  const from = '0.43.0';
  const { target, put, read, run, log, omit, calls } = await store(t, from, true);
  await put('managed.txt', 'store edit\n');
  assert.equal(await run('--plan'), 1);
  assert.deepEqual(calls, [snapshotUrl(from), snapshotUrl(from, 'main'), rulesUrl(from), snapshotUrl(target), rulesUrl(target)]);
  const [conflict] = JSON.parse(log.mock.calls.at(-1).arguments[0]).conflicts;
  assert.equal(conflict.code, 'upgrade_managed_file_edited');
  assert.match(conflict.fix, new RegExp(`--to ${target} --restore 'managed.txt'`, 'u'));
  assert.match(conflict.recheck, /--plan/u);
  assert.equal(await run('--restore', 'managed.txt'), 0);
  assert.equal(await read('managed.txt'), 'before\n');
  assert.equal(await run('--plan'), 0);
  omit.add(from);
  await assert.rejects(run('--plan'), error => error.code === 'starter_upgrade_carrier_missing' && error.observed.includes(from));
});

test('the buyer diff names changed results, new findings and gained state warnings', () => {
  const key = JSON.stringify(['checkout', 'fixture_preview', 'store', 'browser_ui', 320]);
  const before = { verdicts: new Map([[key, { result: 'passed', findings: [] }]]), sheet: [{ id: 'checkout', warnings: [] }] };
  const finding = { code: 'anchor_hidden', run: 'clean', step: 0 };
  const after = { verdicts: new Map([[key, { result: 'failed', findings: [finding] }]]), sheet: [{ id: 'checkout', warnings: ['anchor_hidden'] }] };
  assert.deepEqual(evidenceDiff(before, before), { scenarios: [], findings: [], states: [] });
  const result = evidenceDiff(before, after);
  assert.deepEqual(result.scenarios.map(({ scenario, from, to }) => [scenario, from, to]), [['checkout', 'passed', 'failed']]);
  assert.equal(result.findings[0].code, finding.code);
  assert.deepEqual(result.states, [{ id: 'checkout', warning: 'anchor_hidden' }]);
  assert.deepEqual(evidenceDiff(before, { verdicts: new Map() }).scenarios.map(({ scenario, from, to }) => [scenario, from, to]),
    [['checkout', 'passed', null]]);
});

test('an interrupted apply refuses another target before any fetch or write', async t => {
  const { calls, invoke, pinTarget, read, releases, root, run, target } = await store(t);
  const other = '1.8.0';
  releases[other] = { snapshot: carrier(other, 'before\n'), rules: block('Other rules') };
  await pinTarget();
  await assert.rejects(invoke(['--to', target], { ...lifecycle, async applyAppUpgrade() {
    await writeFile(join(root, 'managed.txt'), 'after\n');
    throw new Error('interrupted after managed rename');
  } }), { code: 'starter_upgrade_apply_failed' });
  const origin = await read('.starter-origin.json');
  const guide = await read('AGENTS.md');
  const fetchCount = calls.length;
  await assert.rejects(invoke(['--to', other]), error => error.code === 'starter_upgrade_pending'
    && error.recheck === `Run \`./lifecycle upgrade --to ${target}\` again.`);
  assert.equal(calls.length, fetchCount);
  assert.equal(await read('managed.txt'), 'after\n');
  assert.equal(await read('AGENTS.md'), guide);
  assert.equal(await read('.starter-origin.json'), origin);
  assert.equal(await run(), 0);
  assert.equal(await read('managed.txt'), 'after\n');
  assert.deepEqual(JSON.parse(await read('.starter-origin.json')), {
    setVersion: '1.6.0', upgrade: { from: '1.6.0', to: target, source: 'released carrier' },
  });
});

test('missing owned AGENTS.md requires store recovery and neither repair nor apply creates it', async t => {
  const { log, read, root, run } = await store(t);
  await unlink(join(root, 'AGENTS.md'));
  assert.equal(await run('--plan'), 1);
  const [conflict] = JSON.parse(log.mock.calls.at(-1).arguments[0]).conflicts;
  assert.equal(conflict.path, 'AGENTS.md');
  assert.equal(await run('--restore', 'AGENTS.md'), 1);
  await assert.rejects(read('AGENTS.md'), { code: 'ENOENT' });
  assert.doesNotMatch(conflict.fix, /--restore/u);
  assert.match(conflict.fix, /backup|version control/u);
  assert.equal(await run(), 1);
  await assert.rejects(read('AGENTS.md'), { code: 'ENOENT' });
  assert.equal(await read('managed.txt'), 'before\n');
});

test('a failed origin write reports how to resume the same target after managed writes', async t => {
  const { root, target, read, put, invoke, run } = await store(t);
  const name = '.starter-origin.json';
  let pending;
  await assert.rejects(invoke(['--to', target], { ...lifecycle, async applyAppUpgrade(input) {
    const result = await lifecycle.applyAppUpgrade(input);
    pending = await read(name);
    await unlink(join(root, name));
    await mkdir(join(root, name));
    return result;
  } }), error => error.code === 'starter_upgrade_apply_failed' && error.path === name
    && error.fix.includes('exclusive access') && error.recheck.includes(`--to ${target}`));
  assert.equal(await read('managed.txt'), 'after\n');
  await rmdir(join(root, name));
  assert.equal(JSON.parse(pending).pendingUpgrade.to, target);
  await put(name, pending);
  assert.equal(await run(), 0);
  assert.equal(JSON.parse(await read(name)).upgrade.to, target);
});

test('an owned renewal card survives a managed upgrade, a second edit and replay', async t => {
  const { root, run, read, put } = await store(t);
  const component = 'owned/client/src/renewal.mjs';
  const manifest = '{"name":"example-store","private":true}\n';
  const lock = '{"name":"example-store","lockfileVersion":3,"packages":{}}\n';
  await put('package.json', manifest);
  await put('package-lock.json', lock);
  const card = label => `export default function Renewal({ h, date }) {
  return h('p', { className: 'delivery' }, '${label} ', h('time', null, date));
}\n`;
  const check = async (label, managed) => {
    const source = await read(component);
    assert.equal(source, card(label));
    const url = pathToFileURL(join(root, component));
    url.searchParams.set('revision', hash(source));
    const { default: Renewal } = await import(url.href);
    const html = renderToStaticMarkup(createElement(Renewal, { h: createElement, date: '2027-02-26' }));
    assert.equal(html, `<p class="delivery">${label} <time>2027-02-26</time></p>`);
    assert.equal(await read('managed.txt'), managed);
    assert.equal(await read('package.json'), manifest);
    assert.equal(await read('package-lock.json'), lock);
  };
  await put(component, card('Next renewal'));
  await check('Next renewal', 'before\n');
  assert.equal(await run(), 0);
  await check('Next renewal', 'after\n');
  await put(component, card('Kolejne odnowienie'));
  assert.equal(await run(), 0);
  await check('Kolejne odnowienie', 'after\n');
});

test('rehearsal exercises the target type map only in the temporary copy', async t => {
  const { put, read, run, invoke, log, releases, target, root, pinTarget } = await store(t);
  const oldEntry = 'export type Operation = { name: "checkout" };\n';
  const client = 'import type { Operation } from "../../operations.ts";\nconst operation: Operation = { name: "checkout" };\nvoid operation;\n';
  await put('operations.ts', oldEntry);
  await put('artifacts/README.md', 'Before\n');
  await put('owned/client/main.ts', client);
  const oldVersion = '1.6.0';
  releases[oldVersion].snapshot = addFiles(releases[oldVersion].snapshot, { 'operations.ts': oldEntry, 'artifacts/README.md': 'Before\n' });
  await pinTarget();
  const tsc = import.meta.resolve('typescript/bin/tsc');
  const lifecycleCode = `
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
if (process.argv[2] === 'proof') {
  const result = spawnSync(process.execPath, [fileURLToPath(${JSON.stringify(tsc)}), '--noEmit', '--strict',
    '--skipLibCheck', '--allowImportingTsExtensions', 'owned/client/main.ts'], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} else if (process.argv[2] === 'verify') {
  console.log(JSON.stringify({ storefront: { sellStatus: { summary: 'Sell status: fixture witness.' } } }));
}
`;
  await put('client-unit.mjs', 'export {};\n');
  await mockInstall(t, root, target, put);
  const pristine = releases[target].snapshot;
  for (const [operation, summary] of [
    [oldEntry, 'Sell status: fixture witness.'],
    [oldEntry.replace('checkout', 'account'), lifecycle.storefrontSellStatus().summary],
  ]) {
    releases[target].snapshot = addFiles(pristine, { 'operations.ts': operation, 'lifecycle.mjs': operation === oldEntry ? lifecycleCode : lifecycleCode.replace(
      "JSON.stringify({ storefront: { sellStatus: { summary: 'Sell status: fixture witness.' } } })", "JSON.stringify({})"),
    'artifacts/README.md': 'After\n' });
    await pinTarget();
    assert.notEqual(await run('--rehearse'), 0);
    assert.equal(await read('operations.ts'), oldEntry);
    assert.equal(await read('artifacts/README.md'), 'Before\n');
    assert.equal(await read('owned/client/main.ts'), client);
    assert.equal(await read('.starter-origin.json'), JSON.stringify({ setVersion: oldVersion }));
    await assert.rejects(read('lifecycle.mjs'), { code: 'ENOENT' });
    assert.equal(log.mock.calls.at(-1).arguments[0], summary);
  }
  releases[target].snapshot = addFiles(pristine, { 'operations.ts': oldEntry, 'lifecycle.mjs': lifecycleCode });
  await pinTarget();
  assert.equal(await run(), 0);
  assert.notEqual(await invoke(['--survival']), 0);
});

test('survival refuses linked proof paths and preserves owned bytes', async t => {
  const { root, target, put, read, run, invoke } = await store(t);
  await mockInstall(t, root, target, put);
  await put('client-unit.mjs', 'export {};\n');
  await put('lifecycle.mjs', proofFixture);
  await put('owned/local.json', '{}\n');
  await put('owned/context/keep.json', '{}\n');
  assert.equal(await run(), 0);
  const sheet = '.context/storefront-state-sheet.json';
  await mkdir(join(root, '.context'));
  await symlink('../owned/local.json', join(root, sheet));
  assert.equal(await read('owned/local.json'), '{}\n');
  await assert.rejects(invoke(['--survival']), { code: 'starter_upgrade_proof_path', path: sheet });
  assert.equal(await read('owned/local.json'), '{}\n');
  await unlink(join(root, sheet));
  await rmdir(join(root, '.context'));
  await symlink('owned/context', join(root, '.context'));
  await assert.rejects(invoke(['--survival']), { code: 'starter_upgrade_proof_path', path: '.context' });
  await unlink(join(root, '.context'));
  await mkdir(join(root, '.context'));
  await symlink('../owned/context', join(root, '.context/storefront-verdicts'));
  await assert.rejects(invoke(['--survival']), { code: 'starter_upgrade_proof_path', path: '.context/storefront-verdicts' });
  await unlink(join(root, '.context/storefront-verdicts'));
  await link(join(root, 'owned/local.json'), join(root, sheet));
  await assert.rejects(invoke(['--survival']), { code: 'starter_upgrade_proof_path', path: sheet });
  assert.equal(await read(sheet), '{}\n');
  assert.equal(await read('owned/local.json'), '{}\n');
  assert.equal(await read('owned/context/keep.json'), '{}\n');
  await unlink(join(root, sheet));
  await mkdir(join(root, verdictDirectory));
  const linkedVerdict = join(verdictDirectory, 'linked.json');
  await link(join(root, 'owned/local.json'), join(root, linkedVerdict));
  await assert.rejects(invoke(['--survival']), { code: 'starter_upgrade_proof_path', path: linkedVerdict });
  assert.equal(await read('owned/local.json'), '{}\n');
});

const warningSheet = '.context/storefront-state-sheet.json';
const previousWarnings = '[ { "id": "checkout", "warnings": ["prior_checkout_warning"] } ]\n';
const verdictDirectory = '.context/storefront-verdicts';

async function appliedProofStore(t) {
  const fixture = await store(t);
  const { root, target, put, run } = fixture;
  await mockInstall(t, root, target, put);
  await put('client-unit.mjs', 'export {};\n');
  await put('lifecycle.mjs', proofFixture);
  await put('owned/storefront-proof.json', shippedProofBytes);
  await put(warningSheet, previousWarnings);
  assert.equal(await run(), 0);
  return fixture;
}

test('failed verdict admission preserves the warning sheet while proof writes verdicts in place', async t => {
  const { root, put, read, invoke, target } = await appliedProofStore(t);
  const args = ['--survival', '--tier', 'postgres'];
  await put('proof-defect.txt', 'missing');
  assert.equal(await invoke(args), 1);
  const names = await readdir(join(root, verdictDirectory));
  const verdicts = await Promise.all(names.filter(name => !name.startsWith('judged-'))
    .map(name => read(join(verdictDirectory, name)).then(JSON.parse)));
  assert.ok(verdicts.length > 1);
  assert.ok(verdicts.every(verdict => verdict.tier === 'fixture_preview'));
  assert.deepEqual(verdicts[0].upgrade, { from: '1.6.0', to: target });
  assert.equal(await read(warningSheet), previousWarnings);
});

test('survival replaces the warning sheet after all verdicts and preview succeed', async t => {
  const { root, read, invoke } = await appliedProofStore(t);
  const oldEntry = await lstat(join(root, warningSheet));
  assert.equal(await invoke(['--survival', '--tier', 'postgres']), 0);
  assert.notEqual((await lstat(join(root, warningSheet))).ino, oldEntry.ino);
  assert.equal(await read(warningSheet), '[{"id":"checkout","warnings":[]}]\n');
});

for (const defect of ['incomplete', 'wrong profile', 'wrong width', 'duplicate case', 'missing', 'malformed', 'stale', 'wrong transition', 'preview']) {
  test(`survival refuses ${defect} proof and preserves the prior warning sheet`, async t => {
    const { put, read, invoke } = await appliedProofStore(t);
    const args = ['--survival', '--tier', 'postgres'];
    if (defect === 'stale') {
      assert.equal(await invoke(args), 0);
      await put(warningSheet, previousWarnings);
    }
    await put('proof-defect.txt', defect);
    assert.equal(await invoke(args), 1);
    assert.equal(await read(warningSheet), previousWarnings);
  });
}

const proofFixture = `
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cwd, env } from 'node:process';
import { storefrontProofMatrix } from './browser/storefront-proof-kit.ts';
const [command, selected] = process.argv.slice(2);
if (command === 'verify') console.log(JSON.stringify({ storefront: { sellStatus: { summary: 'Sell status: fixture witness.' } } }));
if (command === 'preview') {
  if (readFileSync('proof-defect.txt', { encoding: 'utf8', flag: 'a+' }) === 'preview') process.exitCode = 1;
  else console.log('[{"id":"checkout"}]');
}
if (command === 'proof') {
  const directory = '.context/storefront-verdicts';
  mkdirSync(directory, { recursive: true });
  const tier = selected === 'fixture' ? 'fixture_preview' : 'postgres_sandbox';
  const upgrade = JSON.parse(env.OPENLUP_STOREFRONT_UPGRADE);
  const defect = selected === 'postgres' && readFileSync('proof-defect.txt', { encoding: 'utf8', flag: 'a+' });
  const matrix = await storefrontProofMatrix(cwd(), tier);
  if (defect === 'incomplete') matrix.splice(0, matrix.length, { scenario: 'checkout', profile: 'default', width: 320 });
  if (defect === 'duplicate case') matrix[0] = matrix[1];
  if (defect === 'wrong profile') matrix[0] = { ...matrix[0], profile: 'default' };
  if (defect === 'wrong width') matrix[0] = { ...matrix[0], width: 320 };
  const names = matrix.map(({ scenario, profile, width }) => {
    const runId = randomUUID();
    const verdict = {
      formatVersion: 1, runId, completedAt: new Date().toISOString(), scenario, tier, profile,
      channel: 'browser_ui', width, result: 'passed', control: { kind: 'block_read', negates: scenario, applied: true },
      stimulus: {}, steps: [], findings: [],
      build: { source: 'claimed', packages: [], clients: [], proofFile: null },
      harness: { runnerVersion: '1.0.0', catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null },
        autoProgress: [], observer: selected === 'fixture' ? 'fixture' : 'package', declaredOutcomes: [] },
      durations: { totalMs: 0, byPhase: {} },
      upgrade: defect === 'wrong transition' ? { ...upgrade, to: '1.0.0' } : upgrade,
    };
    const name = scenario + '.' + width + '.' + runId + '.json';
    if (defect === 'stale') return readdirSync(directory).find(file => {
      if (!file.startsWith(scenario + '.' + width + '.')) return false;
      try { return JSON.parse(readFileSync(directory + '/' + file, 'utf8')).tier === tier; } catch { return false; }
    });
    if (defect !== 'missing') writeFileSync(directory + '/' + name, defect === 'malformed' ? '{' : JSON.stringify(verdict));
    return name;
  });
  const tag = env.OPENLUP_STOREFRONT_UPGRADE_RUN;
  if (tag) writeFileSync(directory + '/judged-' + tag + '.json', JSON.stringify(names));
}
`;

async function mockInstall(t, root, target, put, afterInstall = '') {
  await put('bin/npm', `#!/bin/sh
set -eu
for name in core outbox platform; do
  mkdir -p "node_modules/@openlup/$name"
  printf '%s\\n' '{"version":"${target}"}' > "node_modules/@openlup/$name/package.json"
done
${afterInstall}
`);
  await chmod(join(root, 'bin/npm'), 0o755);
  const originalPath = env.PATH;
  env.PATH = join(root, 'bin') + ':' + (originalPath ?? '/usr/bin:/bin');
  t.after(() => {
    if (originalPath === undefined) delete env.PATH;
    else env.PATH = originalPath;
  });
}

function addFiles(snapshot, files) {
  const data = JSON.parse(snapshot);
  return JSON.stringify({ ...data, files: { ...data.files, ...files } });
}

test('starterUpgrade warns on stderr when a locally edited managed file is preserved while keeping JSON stdout clean (R-26)', async t => {
  const { target, put, run, log, releases } = await store(t);
  releases['1.6.0'].snapshot = addFiles(releases['1.6.0'].snapshot, { 'custom-managed.txt': 'upstream\n' });
  releases[target].snapshot = addFiles(releases[target].snapshot, { 'custom-managed.txt': 'upstream\n' });
  await put('node_modules/@openlup/platform/package.json', JSON.stringify({
    openlupStarterSnapshots: {
      '1.6.0': { snapshot: hash(releases['1.6.0'].snapshot), rules: hash(releases['1.6.0'].rules) },
      [target]: { snapshot: hash(releases[target].snapshot), rules: hash(releases[target].rules) },
    },
  }));
  await put('ownership.json', JSON.stringify({
    schemaVersion: 1, owned: ['AGENTS.md'], managed: ['ownership.json', 'lifecycle.mjs', 'custom-managed.txt'], generated: [],
  }));
  await put('custom-managed.txt', 'local edit in managed path\n');
  const errorLog = t.mock.method(console, 'error', () => undefined);
  assert.equal(await run('--plan'), 0);
  const parsed = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.ok(parsed.files.some(entry => entry.path === 'custom-managed.txt' && entry.action === 'preserved'));
  const warnings = errorLog.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(warnings.some(line => line.includes('locally edited managed file(s) preserved') && line.includes('custom-managed.txt')));
});

test('candidate rehearsal keeps store dependencies and uses the selected archives even at the same version', async t => {
  const { root, run, put, read, target } = await store(t);
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'starter-packs-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'package'));
  const pack = async (name, marker) => {
    const path = join(dir, marker + '-' + name.split('/').at(-1) + '.tgz');
    await writeFile(join(dir, 'package/package.json'), JSON.stringify({ name, version: target, marker }));
    execFileSync('tar', ['-czf', path, 'package'], { cwd: dir });
    const integrity = 'sha512-' + createHash('sha512').update(await readFile(path)).digest('base64');
    return { version: target, resolved: 'file:' + path, integrity };
  };
  const names = ['@openlup/core', '@openlup/outbox', '@openlup/platform'];
  const dependencies = Object.fromEntries(names.map(name => [name, target]));
  const manifest = { name: 'store', version: '0.0.0', type: 'module', dependencies };
  const packages = { '': manifest };
  for (const name of names) packages['node_modules/' + name] = await pack(name, 'selected');
  const lock = JSON.stringify({ lockfileVersion: 3, packages });
  for (const [file, body] of Object.entries({
    'package.json': JSON.stringify(manifest), 'package-lock.json': lock,
    '.starter-origin.json': JSON.stringify({ mode: 'candidate', setVersion: target, lockfileSha256: hash(lock) }),
    'ownership.json': JSON.stringify({ managed: ['managed.txt', 'starter-upgrade.mjs'], generated: [] }),
    'AGENTS.md': block('New rules'), 'managed.txt': 'after\n', 'starter-upgrade.mjs': 'export {};\n',
  })) await writeFile(join(dir, file), body);
  await put('.npmrc', `offline=true\ncache=${dir}/cache\n`);
  await put('lifecycle.mjs', proofFixture);
  await put('client-unit.mjs', `
    import { readFileSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const read = path => JSON.parse(readFileSync(path));
    for (const name of ${JSON.stringify(names)}) assert.equal(read('node_modules/'+name+'/package.json').marker, 'selected');
    if (read('package.json').devDependencies) assert.equal(read('node_modules/local-tool/package.json').marker, 'owned');
    else assert.equal(readFileSync('package-lock.json', 'utf8'), ${JSON.stringify(lock)});
  `);
  const rehearse = async () => {
    // The extracted application suite runs with an empty environment. Use the npm shipped with Node.
    if (env.PATH !== undefined) return run('--candidate', dir, '--rehearse');
    env.PATH = [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter);
    try { return await run('--candidate', dir, '--rehearse'); }
    finally { delete env.PATH; }
  };
  const owned = { ...manifest, devDependencies: { 'local-tool': target } };
  const shop = { '': owned, 'node_modules/local-tool': await pack('local-tool', 'owned') };
  for (const name of names) shop['node_modules/' + name] = await pack(name, 'other');
  const shopLock = JSON.stringify({ lockfileVersion: 3, packages: shop });
  await put('package.json', JSON.stringify(owned));
  await put('package-lock.json', shopLock);
  assert.equal(await rehearse(), 0);
  assert.equal(await read('package.json'), JSON.stringify(owned));
  assert.equal(await read('package-lock.json'), shopLock);
  await put('package-lock.json', '{');
  await assert.rejects(rehearse(), {
    code: 'starter_upgrade_candidate_invalid', fix: /store.*npm v3.*package-lock\.json/u,
    recheck: `Run \`./lifecycle upgrade --to ${target} --candidate '${dir}' --rehearse\` again.`,
  });
  assert.equal(await read('package-lock.json'), '{');
  await put('package-lock.json', shopLock);
  await put('package.json', JSON.stringify({ ...manifest, dependencies: Object.fromEntries(Object.entries(dependencies).reverse()) }));
  assert.equal(await rehearse(), 0);

  const selectedCore = await readFile(join(dir, 'selected-core.tgz'));
  await writeFile(join(dir, 'selected-core.tgz'), await readFile(join(dir, 'other-core.tgz')));
  await assert.rejects(rehearse(), { code: 'starter_upgrade_candidate_invalid' });
  await unlink(join(dir, 'selected-core.tgz'));
  await assert.rejects(rehearse(), { code: 'starter_upgrade_candidate_invalid' });
  await writeFile(join(dir, 'selected-core.tgz'), selectedCore);

  // A clean installed lock must not hide a mixed resolution, or vice versa.
  await mockInstall(t, root, target, put, 'if [ "$1" = ci ]; then cp installed.json node_modules/.package-lock.json; fi');
  const alias = { ...shop['node_modules/@openlup/core'], name: '@openlup/core' };
  const mixed = { ...owned, devDependencies: { ...owned.devDependencies, 'legacy-core': 'npm:@openlup/core@' + target } };
  await put('package.json', JSON.stringify(mixed));
  await put('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: { ...shop, '': mixed, 'node_modules/legacy-core': alias } }));
  await put('installed.json', lock);
  await assert.rejects(rehearse(), { code: 'starter_upgrade_candidate_invalid', observed: /node_modules\/legacy-core/u });
  await put('package.json', JSON.stringify(owned));
  await put('package-lock.json', shopLock);
  for (const [key, record] of [
    ['legacy-core', alias],
    ['other-core', { resolved: `https://registry.npmjs.org/@openlup/core/-/core-${target}.tgz` }],
    ['@openlup/core', shop['node_modules/@openlup/core']],
  ]) {
    const nested = 'node_modules/local-tool/node_modules/' + key;
    await put('installed.json', JSON.stringify({ lockfileVersion: 3, packages: { ...packages, [nested]: record } }));
    await assert.rejects(rehearse(), error => error.code === 'starter_upgrade_candidate_invalid' && error.observed.includes(nested));
  }
  assert.equal(await read('package-lock.json'), shopLock);
  assert.equal(await read('AGENTS.md'), `Store header\r\n${block('Old rules')}\nStore footer\r\n`);
});

test('applying an upgrade reports the survival next step and warns on stderr when package.json pins change', async t => {
  const { target, put, read, run, log } = await store(t);
  const manifest = JSON.stringify({
    name: 'example-store',
    private: true,
    dependencies: {
      '@openlup/core': '1.6.0',
      '@openlup/outbox': '1.6.0',
      '@openlup/platform': '1.6.0',
    },
  }, null, 2) + '\n';
  const lock = '{"name":"example-store","lockfileVersion":3,"packages":{}}\n';
  await put('package.json', manifest);
  await put('package-lock.json', lock);
  const errorLog = t.mock.method(console, 'error', () => undefined);
  assert.equal(await run(), 0);
  const parsed = JSON.parse(log.mock.calls.at(-1).arguments[0]);
  assert.equal(parsed.next, './lifecycle upgrade --survival');
  assert.ok(parsed.applied.includes('package.json'));
  assert.equal(await read('package-lock.json'), lock);
  const notes = errorLog.mock.calls.map(call => String(call.arguments[0]));
  assert.ok(notes.some(line => line.includes('package-lock.json') && line.includes('--survival') && line.includes('npm install') && line.includes('npm ci')));
});
