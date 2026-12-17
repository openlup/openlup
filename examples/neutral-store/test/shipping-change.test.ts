import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as composition from '../owned/quote-shipping.ts';
import { previewShippingChange, publishShippingChange, proposeShippingChange, stageShippingChange } from '../host/shipping-change.ts';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurations } from '../owned/store.config.ts';

const source = "const inputs = { north: { offer: { freeShippingFromMinor: 6000 } }, other: { offer: { freeShippingFromMinor: 6000 } } };";
const sample = Object.values(configurations)[0]!;
const config = { ...sample, id: 'north', market: { ...sample.market, currency: 'USD' },
  offer: { ...sample.offer, freeShippingFromMinor: 6000, shippingMinor: 500 } };
const request = { config, source, base: 'a'.repeat(40), target: 6500, owner: 'default' };

test('preview identifies the affected profile and reprices after-discount boundaries without mutating contracts', () => {
  const { candidate, report } = previewShippingChange(request);
  assert.equal(candidate, source.replace('6000', '6500'));
  assert.equal(config.offer.freeShippingFromMinor, 6000);
  assert.deepEqual(report.samples, [
    [5999, 500, 500], [6000, 0, 500], [6001, 0, 500],
    [6499, 0, 500], [6500, 0, 0], [6501, 0, 0],
  ]);
  assert.equal(previewShippingChange({ ...request, target: 0 }).report.samples[0]?.[0], 0);
  for (const owner of ['custom', 'database', 'unknown', '']) {
    assert.throws(() => previewShippingChange({ ...request, owner }), /owner/);
  }
  for (const target of [NaN, -1, 1.1, 2147483648, 6000]) {
    assert.throws(() => previewShippingChange({ ...request, target }), /target/);
  }
  for (const value of ['7000', 'read()', '6000, ...override', '6000, freeShippingFromMinor: 6000']) {
    assert.throws(() => previewShippingChange({ ...request, source: source.replace('6000', value) }), /source/);
  }
});

test('approved branch creation resumes without overwriting edits or accepting stale approvals', t => {
  const root = mkdtempSync(join(tmpdir(), 'shipping-change-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  mkdirSync(join(root, 'owned'));
  const path = join(root, 'owned/store.config.ts');
  writeFileSync(path, source);
  git('add', '.');
  git('commit', '-qm', 'seed');
  const input = { ...request, base: git('rev-parse', 'HEAD') };
  const { report, candidate } = previewShippingChange(input);
  const apply = () => publishShippingChange(root, input, report.digest);
  assert.throws(() => publishShippingChange(root, { ...input, target: 7000 }, report.digest), /approval/);
  const branch = apply();
  const first = git('rev-parse', branch);
  assert.equal(git('show', branch + ':owned/store.config.ts'), candidate);
  assert.equal(readFileSync(path, 'utf8'), source);
  assert.equal(apply(), branch);
  assert.equal(git('rev-parse', branch), first);
  git('update-ref', branch, input.base);
  assert.throws(apply, /conflict/);
  git('update-ref', branch, first);
  writeFileSync(path, source + '// merchant edit');
  assert.throws(apply, /conflict/);
  git('commit', '-qam', 'independent edit');
  assert.throws(apply, /conflict/);
});

test('host approval follows the running store, resolver, policy and exact proposal through replay', t => {
  const root = mkdtempSync(join(tmpdir(), 'bound-shipping-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  mkdirSync(join(root, 'owned'));
  writeFileSync(join(root, 'owned/store.config.ts'), source);
  git('add', '.');
  git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'seed');
  const deps = { resolveAutomaticQuotePromotions: async () => { throw Error(); },
    applyPromotionCodesV2: async () => { throw Error(); } };
  const runtime = { root, config, base: git('rev-parse', 'HEAD'), store: 'north', installation: 'one',
    environment: 'stage', actor: 'merchant', policyRevision: '1', resolverRevision: 'v1', writer: 'git',
    resolver: composition.createQuoteShipping(config, deps).resolveQuoteShippingPromotions };
  const change = { operation: 'op1', target: 6500, expiresAt: Date.now() + 60000 };
  if (!('ownsDefaultShipping' in composition)) {
    assert.throws(() => proposeShippingChange(runtime, change), /shipping_change_owner_required/);
    assert.throws(() => stageShippingChange(() => runtime, change, () => true), /shipping_change_owner_required/);
    assert.equal(git('branch', '--list', 'shipping-*'), '');
    return;
  }
  const proposal = proposeShippingChange(runtime, change);
  const approved = (digest: string) => digest === proposal.digest;
  for (const key of ['store', 'installation', 'environment', 'actor', 'policyRevision', 'resolverRevision', 'base', 'writer']) {
    assert.throws(() => stageShippingChange(() => ({ ...runtime, [key]: 'other' }), change, approved), /shipping_change/);
  }
  for (const patch of [{ operation: 'op2' }, { target: 6550 }, { expiresAt: change.expiresAt + 1 }]) {
    assert.throws(() => stageShippingChange(() => runtime, { ...change, ...patch }, approved), /approval/);
  }
  assert.throws(() => stageShippingChange(() => runtime, { ...change, expiresAt: Date.now() }, () => true), /expired/);
  const custom = composition.createQuoteShipping(config, deps, async () => { throw Error(); });
  assert.throws(() => proposeShippingChange({ ...runtime, resolver: custom.resolveQuoteShippingPromotions }, change), /owner/);
  assert.throws(() => proposeShippingChange({ ...runtime, config: { ...config } }, change), /owner/);
  let count = 0;
  assert.throws(() => stageShippingChange(() => ++count === 1 ? runtime : { ...runtime, store: 'south' }, change, approved), /conflict/);
  assert.equal(git('branch', '--list', 'shipping-*'), '');
  const staged = stageShippingChange(() => runtime, change, approved);
  assert.equal(staged.state, 'staged');
  assert.equal(staged.ref, 'refs/heads/shipping-' + proposal.digest);
  assert.deepEqual(stageShippingChange(() => runtime, change, approved), staged);
  assert.equal(git('rev-parse', 'HEAD'), runtime.base);
});
