import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, rmdir, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import test from 'node:test';
import * as lifecycle from '@openlup/platform/lifecycle';
import { evidenceDiff, starterUpgrade } from '../starter-upgrade.mjs';

const block = line => `<!-- BEGIN:openlup-agent-rules -->\n${line}\n<!-- END:openlup-agent-rules -->`;
const hash = value => createHash('sha256').update(value).digest('hex');
const carrier = (version, file) => JSON.stringify({ version, files: { 'managed.txt': file, 'starter-upgrade.mjs': 'export {};\n' } });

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
    if (address.endsWith('AGENTS.template.md')) return new Response(release.rules);
    if (backfilled && version === oldVersion && !address.includes('/main/')) return new Response(null, { status: 404 });
    return new Response(release.snapshot);
  };
  const invoke = (args, commands = lifecycle) => starterUpgrade(root, args, async () => ({
    starterVersion: oldVersion, record: '.starter-origin.json',
  }), commands, fetcher);
  const run = (...args) => invoke(['--to', target, ...args]);
  return { target, put, read, run, invoke, log, omit, calls, releases, root, pinTarget, pins, registry };
}

test('the starter resolves both carriers by version and planning leaves store bytes untouched', async t => {
  const { target, run, read, log, omit, releases } = await store(t);
  const origin = await read('.starter-origin.json'), guide = await read('AGENTS.md');
  assert.equal(await run('--plan'), 0);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]).files.map(({ action }) => action), ['replace', 'replace', 'unchanged']);
  assert.equal(await read('managed.txt'), 'before\n');
  assert.equal(await read('.starter-origin.json'), origin);
  assert.equal(await read('AGENTS.md'), guide);
  omit.add(target);
  await assert.rejects(run('--plan'), error => error.code === 'starter_upgrade_carrier_missing'
    && error.observed.includes(`openlup-core-v${target}/snapshot.json`));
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
  assert.ok(calls.some(address => address.includes(`/main/examples/neutral-store/release-inputs/openlup-core-v${from}/snapshot.json`)));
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

test('a failed origin write reports how to resume the same target after managed writes', async t => {
  const { root, target, read, put, invoke, run } = await store(t);
  const name = '.starter-origin.json', original = await read(name);
  await assert.rejects(invoke(['--to', target], { ...lifecycle, async applyAppUpgrade(input) {
    const result = await lifecycle.applyAppUpgrade(input);
    await unlink(join(root, name));
    await mkdir(join(root, name));
    return result;
  } }), error => error.code === 'starter_upgrade_apply_failed' && error.path === name
    && error.fix.includes('exclusive access') && error.recheck.includes(`--to ${target}`));
  assert.equal(await read('managed.txt'), 'after\n');
  await rmdir(join(root, name));
  await put(name, original);
  assert.equal(await run(), 0);
  assert.equal(JSON.parse(await read(name)).upgrade.to, target);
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
  for (const operation of [oldEntry, oldEntry.replace('checkout', 'account')]) {
    releases[target].snapshot = addFiles(pristine, { 'operations.ts': operation, 'lifecycle.mjs': lifecycleCode, 'artifacts/README.md': 'After\n' });
    await pinTarget();
    assert.notEqual(await run('--rehearse'), 0);
    assert.equal(await read('operations.ts'), oldEntry);
    assert.equal(await read('artifacts/README.md'), 'Before\n');
    assert.equal(await read('owned/client/main.ts'), client);
    assert.equal(await read('.starter-origin.json'), JSON.stringify({ setVersion: oldVersion }));
    await assert.rejects(read('lifecycle.mjs'), { code: 'ENOENT' });
    assert.equal(log.mock.calls.at(-1).arguments[0], 'Sell status: fixture witness.');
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
  assert.equal(await invoke(['--survival']), 0);
  assert.equal(await read(sheet), '[]\n');
  assert.equal(await read('owned/local.json'), '{}\n');
  assert.equal(await read('owned/context/keep.json'), '{}\n');
});

test('survival requires stamped verdicts from both requested tiers', async t => {
  const { root, target, put, run, invoke } = await store(t);
  await mockInstall(t, root, target, put);
  await put('client-unit.mjs', 'export {};\n');
  await put('lifecycle.mjs', proofFixture);
  assert.equal(await run(), 0);
  const args = ['--survival', '--tier', 'postgres'];
  assert.equal(await invoke(args), 0);
  for (const defect of ['missing', 'malformed', 'stale', 'wrong transition']) {
    await put('proof-defect.txt', defect);
    assert.equal(await invoke(args), 1, defect);
  }
});

const proofFixture = `
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { env } from 'node:process';
const [command, selected] = process.argv.slice(2);
if (command === 'verify') console.log(JSON.stringify({ storefront: { sellStatus: { summary: 'Sell status: fixture witness.' } } }));
if (command === 'preview') console.log('[]');
if (command === 'proof') {
  const directory = '.context/storefront-verdicts';
  mkdirSync(directory, { recursive: true });
  const tier = selected === 'fixture' ? 'fixture_preview' : 'postgres_sandbox';
  const runId = randomUUID();
  const upgrade = JSON.parse(env.OPENLUP_STOREFRONT_UPGRADE);
  const defect = selected === 'postgres' && readFileSync('proof-defect.txt', { encoding: 'utf8', flag: 'a+' });
  const scenario = 'checkout', width = 320;
  const verdict = {
    formatVersion: 1, runId, completedAt: new Date().toISOString(), scenario, tier, profile: 'default',
    channel: 'browser_ui', width, result: 'passed', control: { kind: 'block_read', negates: 'checkout', applied: true },
    stimulus: {}, steps: [], findings: [],
    build: { source: 'claimed', packages: [], clients: [], proofFile: null },
    harness: { runnerVersion: '1.0.0', catalogueVersion: 1, adapter: { kind: 'default', fields: [], digest: null },
      autoProgress: [], observer: selected === 'fixture' ? 'fixture' : 'package', declaredOutcomes: [] },
    durations: { totalMs: 0, byPhase: {} },
    upgrade: defect === 'wrong transition' ? { ...upgrade, to: '1.0.0' } : upgrade,
  };
  let name = scenario + '.' + width + '.' + runId + '.json';
  if (defect === 'stale') name = readdirSync(directory).find(file => {
    if (!file.startsWith('checkout.')) return false;
    try { return JSON.parse(readFileSync(directory + '/' + file, 'utf8')).tier === tier; } catch { return false; }
  });
  else if (defect !== 'missing') writeFileSync(directory + '/' + name, defect === 'malformed' ? '{' : JSON.stringify(verdict));
  const tag = env.OPENLUP_STOREFRONT_UPGRADE_RUN;
  if (tag) writeFileSync(directory + '/judged-' + tag + '.json', JSON.stringify([name]));
}
`;

async function mockInstall(t, root, target, put) {
  await put('bin/npm', `#!/bin/sh
set -eu
for name in core outbox platform; do
  mkdir -p "node_modules/@openlup/$name"
  printf '%s\\n' '{"version":"${target}"}' > "node_modules/@openlup/$name/package.json"
done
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
