import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { registerHooks, stripTypeScriptTypes, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { env } from 'node:process';
import { join } from 'node:path';
import readline from 'node:readline/promises';
import { text } from 'node:stream/consumers';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catalogInternalGtin, type CatalogProductInput } from '@openlup/platform/catalog';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog/contracts';
import { CATALOG_PRICE_SETUP_HARD_REFUSALS, deriveSubscriptionUnitPrice } from '@openlup/platform/pricing';
import { configurations, selectConfiguration } from '../owned/store.config.ts';
import { selectDemoConfiguration } from './fixtures/demo-store.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const workerFlag = 'OPENLUP_CATALOGUE_APPLY_TEST_CHILD';
// Nested extraction checks reuse the checkout's dependencies. The packed consumer installs its own and runs these CLI witnesses.
const extractionSharesDependencies = existsSync(join(root, '.starter-origin.json'))
  && !existsSync(join(root, 'node_modules/@openlup/platform/package.json'));
const nestedSkip = extractionSharesDependencies && 'The packed starter suite runs the CLI witness.';
const currency = selectConfiguration().market.currency;
const actorId = '11111111-1111-4111-8111-111111111111';
const alternate = '44444444-4444-4444-8444-444444444444';
const priceListId = '22222222-2222-4222-8222-222222222222';
const policy = { revisionId: '33333333-3333-4333-8333-333333333333', discountBps: 500,
  roundingQuantumMinor: 10, roundingRule: 'FLOOR_TO_QUANTUM' } as const;
const nextPolicy = { ...policy, revisionId: '55555555-5555-4555-8555-555555555555', discountBps: 1000 };
const coarsePolicy = { ...nextPolicy, discountBps: 0, roundingQuantumMinor: 3000 };
const hash = (value: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(value)).digest('hex');
const digest = 'a'.repeat(64);
const grams = (unscaled: string) => ({ dimension: 'mass', unit: 'openlup:g', unscaled, scale: 0 } as const);
const sku = (code: string, sequence: number) => ({ code, title: code, options: {}, netContent: grams('100'),
  grossMass: grams('120'), identifiers: [{ scheme: 'gs1:gtin', issuer: 'starter:internal',
    value: catalogInternalGtin(sequence), packagingLevel: 'unit' as const }],
  sell: { oneTime: true, subscription: false }, logisticsRef: 'starter:fulfilment/notebook' });
const authored = {
  draftId: 'd9176a9d-274b-4a4a-90d8-2a0db738f181',
  product: { namespace: 'starter', type: { key: 'starter:item', version: 2 }, slug: 'proof-notebook',
    name: 'Field notebook', presentation: { title: 'Field notebook' },
    skus: [{ ...sku('FIRST', 204), primary: true }, sku('SECOND', 205)] } satisfies CatalogProductInput,
  basePrices: { FIRST: 1900, SECOND: 2700 },
  copyPresentation: { title: 'Second edition' },
};

type Finding = { code: string; fix: string; recheck: string; observed: string; cause: string;
  path: string; reason?: string; subject?: string; issues?: unknown[] };
type Head = { publicationId: string; revision: number; documentDigest: string };
type Draft = { draftId: string; productId: string; revision: number; actorId: string; commandKey: string;
  payload: { product: { id: string; type: { version: number }; documentRevision: { digest: string } };
    skus: { id: string; code: string }[] } };
type Publication = { productId: string; actorId: string; head: Head; previousHead: Head | null; commandKey: string };
type Price = { entryId: string; unitPriceMinor: number };
type PriceReceipt = { actorId: string; key: string; body: unknown; previous: Price | null; current: Price };
type State = { drafts: Record<number, Draft>; decisions: Record<string, object>;
  publications: Record<string, Publication>; prices: Record<string, { key: string; current: Price }>;
  priceReceipts: Record<string, PriceReceipt>;
  head: Head | null };
type PriceCommand = { variantId: string; unitPriceMinor: number; expected?: { entryId: string | null; unitPriceMinor: number | null } };
function writeBase(state: State, actor: string, key: string, skuCode: string, body: PriceCommand) {
  const { variantId, unitPriceMinor, expected } = body;
  const previous = state.prices[variantId]?.current ?? null;
  const saved = state.priceReceipts[key];
  if (saved) {
    if (saved.actorId !== actor) return { code: 'operator_mismatch' };
    assert.deepEqual(saved.body, body);
    return { outcome: 'replayed', receipt: saved };
  }
  if ((expected?.entryId ?? null) !== (previous?.entryId ?? null)
    || (expected?.unitPriceMinor ?? null) !== (previous?.unitPriceMinor ?? null))
    return { code: 'expected_state_mismatch' };
  const current = { entryId: 'entry-' + skuCode + '-' + Object.keys(state.priceReceipts).length, unitPriceMinor };
  const receipt = { actorId: actor, key, body, previous, current };
  state.priceReceipts[key] = receipt;
  state.prices[variantId] = { key, current };
  return { outcome: 'committed', receipt };
}
type Options = { declaration?: unknown; args?: string[]; noTerminal?: boolean; mediaIoError?: boolean;
  missingProduct?: boolean; wrongTarget?: boolean; closeAt?: 'email' | 'token'; declineAt?: number;
  failAt?: number; refusal?: Partial<Finding>; state?: State; actor?: string; approveAfter?: Options;
  pending?: readonly string[]; pendingAfterReview?: string; pendingOnAmount?: string; refreshBeforeApply?: boolean;
  ambiguous?: string[]; ineligible?: string[]; stale?: string; rolledPolicy?: boolean; rollPolicyAtPreview?: string; loseRepriceReply?: boolean;
  configurationId?: string; listSwitched?: boolean; expireAfterPreview?: string; textOutput?: boolean;
  port?: string; publicOrigin?: string; invalidInput?: 'email' | 'token';
  stopSecond?: 'policy' | 'expired' | 'zero-old' | 'derived-zero' | 'list';
  refresh?: 'same' | 'actor' | 'list'; readback?: 'list' | 'missing' | 'entry' | 'amount' | 'figure' | 'policy' | 'pending' | 'rolled-policy' };
type Observation = { trace: string[]; state: State;
  prompts: string[]; changes: { actor: string; key: string; code: string; expected: Price }[] };
type PriceItem = Price & { skuId: string; currency: string; policyRevisionId?: string; subscriptionUnitPriceMinor?: number; previous?: Price };
type Output = Observation & { report: { findings: Finding[]; receipts: { stage: string; outcome: string; prices: PriceItem[] }[] };
  status: number; stdout: string; stderr: string };

if (env[workerFlag] === '1') {
  const options: Options = JSON.parse(await text(process.stdin));
  // A test that names a configuration uses the demo's; the others follow the store's default.
  if (options.configurationId) configurations[options.configurationId] = selectDemoConfiguration(options.configurationId);
  const state: State = options.state ?? { drafts: {}, decisions: {}, publications: {}, prices: {}, priceReceipts: {}, head: null };
  const trace: string[] = [];
  const prompts: string[] = [], changes: Observation['changes'] = [];
  const actor = options.actor ?? actorId;
  const pending = new Set(options.pending);
  let refreshed = false, signIns = 0, now = Date.now();
  let effectivePolicy = options.rolledPolicy ? coarsePolicy : policy;
  let readbackSku: string | undefined;
  if (options.refresh || options.stopSecond === 'expired') Date.now = () => now;
  const fixture = new URL('../lifecycle.mjs', import.meta.url).href;
  registerHooks({ resolve(specifier, context, next) {
    if (options.publicOrigin && specifier === './owned/store.config.ts' && context.parentURL === fixture) {
      const config = { ...selectConfiguration(options.configurationId), publicOrigin: options.publicOrigin };
      return { url: 'data:text/javascript,' + encodeURIComponent(`export const selectConfiguration = () => (${JSON.stringify(config)});`), shortCircuit: true };
    }
    if (specifier === './owned/catalogue.ts' && context.parentURL === fixture) {
      const source = options.missingProduct ? 'export {}' : 'export const catalogueProduct = ' + JSON.stringify(options.declaration ?? authored);
      return { url: 'data:text/javascript;base64,' + Buffer.from(source).toString('base64'), shortCircuit: true };
    }
    return next(specifier, context);
  } });
  if (options.mediaIoError) fs.open = async () => { throw Object.assign(new Error('fixture I/O'), { code: 'EACCES' }); };
  Object.defineProperty(process.stdin, 'isTTY', { value: !options.noTerminal });
  Object.defineProperty(process.stderr, 'isTTY', { value: !options.noTerminal });
  let approvals = 0;
  Object.assign(readline, { createInterface: () => ({
    on() {}, close() {},
    async question(prompt: string) {
      const step = prompt.startsWith('Email for the active administrator') ? 'email' : prompt === '' ? 'token' : 'approval';
      trace.push(step);
      if (options.closeAt === step) throw new Error('terminal closed');
      if (step === 'approval') {
        prompts.push(prompt);
        if (options.approveAfter) {
          const competing = invoke({ ...options.approveAfter, state });
          assert.equal(competing.status, 0, JSON.stringify(competing.report.findings));
          Object.assign(state, competing.state);
        }
        if (options.pendingAfterReview) pending.add(options.pendingAfterReview);
        if (options.refreshBeforeApply) now += 1000;
        return ++approvals === options.declineAt ? 'decline' : 'approve';
      }
      if (step === options.invalidInput) return `invalid-${step}`;
      return step === 'email' ? 'operator@example.test' : 'fixture-token';
    },
  }) });
  syncBuiltinESMExports();
  process.on('exit', () => process.stderr.write('\nfixture: ' + JSON.stringify({ trace, state, prompts, changes }) + '\n'));
  const response = (value: unknown, headers?: Record<string, string>) => Response.json({ ok: true, value }, headers && { headers });
  const refused = (details: Partial<Finding>) => Response.json({ ok: false, ...details }, {
    status: ['starter_same_origin_required', 'starter_local_host_required'].includes(details.code ?? '') ? 403 : 409,
  });
  let lookups = 0, candidateRevision = 0;
  globalThis.fetch = async (url, init) => {
    const origin = options.publicOrigin ?? `http://127.0.0.1:${options.port ? Number(options.port) : 4319}`;
    assert.equal(new URL(String(url)).origin, origin);
    assert.equal(new Headers(init?.headers).get('Origin'), origin);
    const operation = new URL(String(url)).pathname.split('/').at(-1);
    const { action, ...fields } = JSON.parse(String(init?.body));
    const key = new Headers(init?.headers).get('Idempotency-Key')!;
    const revision = action === 'create' || action === 'revise' ? fields.expectedRevision + 1 : fields.expectedRevision;
    const skuCode = Object.values(state.drafts).flatMap(draft => draft.payload.skus).find(row => row.id === fields.variantId)?.code;
    const step = operation === 'catalogue.demoTarget' ? 'marker' : operation === 'auth.operator'
      ? fields.email ? 'challenge' : 'redeem'
      : action === 'receipt' ? 'lookup:' + ++lookups
      : action === 'create' || action === 'revise' ? 'save:' + revision
      : action === 'prepare' ? 'prepare:' + revision
      : action === 'approve' || action === 'publish' ? action + ':' + candidateRevision
      : action === 'exact' ? 'exact:' + fields.head.revision
      : skuCode ? action + ':' + skuCode + (action === 'price-preview' && fields.unitPriceMinor !== undefined ? ':amount' : '') : action;
    trace.push(step);
    if (trace.length === options.failAt) {
      if (!options.refusal) throw new Error('fixture transport unavailable');
      return refused(options.refusal);
    }
    if (step === 'marker') {
      assert.deepEqual(fields, {});
      assert.equal(new Headers(init?.headers).has('cookie'), false);
      return response({ marked: !options.wrongTarget, configurationId: selectConfiguration(options.configurationId).id });
    }
    if (step === 'challenge') return response({ accepted: true });
    if (step === 'redeem') {
      refreshed = ++signIns > 1;
      const expiresAt = options.refresh || options.stopSecond === 'expired'
        ? new Date(now + 1000).toISOString() : '2099-01-01T00:00:00Z';
      return response({ expiresAt }, { 'Set-Cookie': 'starter_session=' + (refreshed ? 'y' : 'x').repeat(43) });
    }
    assert.equal(new Headers(init?.headers).get('cookie'), 'starter_session=' + (refreshed ? 'y' : 'x').repeat(43));
    switch (action) {
      case 'price-target': return response({
        actorId: refreshed && options.refresh === 'actor' ? (actor === actorId ? alternate : actorId) : actor,
        priceListId: refreshed && options.refresh === 'list' ? alternate : priceListId, currency, policy: effectivePolicy,
      });
      case 'receipt': {
        const receipt = state.publications[fields.commandKey];
        return response(receipt ? { outcome: 'found', receipt } : { outcome: 'missing' });
      }
      case 'current': return response({ head: state.head });
      case 'exact': {
        const publication = Object.values(state.publications).find(item => item.head.revision === fields.head.revision)!;
        return response({ product: { id: publication.productId }, head: publication.head });
      }
      case 'get': return response({ record: state.drafts[fields.revision] });
      case 'create':
      case 'revise': {
        const record: Draft = { draftId: fields.draftId, productId: fields.payload.product.id, revision,
          actorId: actor, commandKey: key, payload: fields.payload };
        const saved = state.drafts[revision];
        if (saved) assert.deepEqual(record, saved);
        else state.drafts[revision] = record;
        return response({ outcome: saved ? 'replayed' : 'committed', record });
      }
      case 'prepare':
        candidateRevision = revision;
        assert.deepEqual(fields.expectedHead, state.head);
        return response({ expectedHead: state.head, candidateRef: 'candidate-' + revision, candidateDigest: digest,
          preparation: { postStateDigest: digest }, impact: { productId: state.drafts[revision]!.productId } });
      case 'approve': {
        const receipt = { actorId: actor, commandKey: key, ...fields };
        const saved = state.decisions[key];
        if (saved) assert.deepEqual(receipt, saved);
        else state.decisions[key] = receipt;
        return response({ outcome: saved ? 'replayed' : 'committed', receipt });
      }
      case 'publish': {
        assert.deepEqual(fields.expectedHead, state.head);
        assert.equal(fields.candidateRef, 'candidate-' + candidateRevision);
        const record = state.drafts[candidateRevision]!;
        const head = { publicationId: 'publication-' + candidateRevision, revision: candidateRevision,
          documentDigest: record.payload.product.documentRevision.digest };
        const receipt = { actorId: actor, commandKey: key, productId: record.productId, previousHead: state.head, head };
        state.publications[key] = receipt;
        state.head = head;
        return response({ outcome: 'committed', receipt });
      }
      case 'price-preview': {
        assert.ok(skuCode);
        assert.equal(fields.priceListId, priceListId);
        const ambiguous = options.ambiguous?.includes(skuCode);
        if (fields.unitPriceMinor !== undefined) {
          if (ambiguous) return refused({ code: 'base_price_ambiguous' });
          if (pending.has(skuCode)) return refused({ code: 'expected_state_mismatch' });
        }
        const readback = readbackSku === skuCode ? options.readback : undefined;
        if (readback === 'policy') return refused({ code: 'starter_catalogue_d2c_policy_required',
          reason: 'policy_changed', issues: [{ code: 'policy_changed' }] });
        if (step === options.rollPolicyAtPreview || readback === 'rolled-policy') effectivePolicy = nextPolicy;
        let current = ambiguous ? null : state.prices[fields.variantId]?.current ?? null;
        if (current && readback === 'entry') current = { ...current, entryId: 'other-entry' };
        if (current && readback === 'amount') current = { ...current, unitPriceMinor: current.unitPriceMinor + 10 };
        if (readback === 'missing') current = null;
        const derivedUnitPriceMinor = current && readback !== 'figure'
          ? deriveSubscriptionUnitPrice(current.unitPriceMinor, effectivePolicy) : null;
        if (options.expireAfterPreview === skuCode) now += 1000;
        return response({ listEffective: !options.listSwitched && readback !== 'list', currency, priceSetup: {
          inGate: (state.head?.revision ?? 0) >= 2 && !options.ineligible?.includes(skuCode),
          current, currentCount: ambiguous ? 2 : Number(!!current),
          hasPending: pending.has(skuCode) || readback === 'pending' ||
            (fields.unitPriceMinor !== undefined && options.pendingOnAmount === skuCode),
          subscription: { ...effectivePolicy, kind: 'derived', derivedUnitPriceMinor },
          ...(fields.unitPriceMinor !== undefined && { proposed: { unitPriceMinor: fields.unitPriceMinor } }),
        } });
      }
      case 'price-apply': {
        assert.ok(skuCode);
        assert.equal(state.head?.revision === 1 || !!options.state, true);
        const expected = fields.expected;
        if (expected) {
          assert.equal(key, hash(['reprice', actor, priceListId, fields.variantId, fields.unitPriceMinor, expected]));
          changes.push({ actor, key, code: skuCode, expected });
        }
        if (expected && skuCode === 'SECOND' && options.stopSecond) {
          if (options.stopSecond === 'list') return refused({ code: 'price_list_not_active' });
          if (options.stopSecond === 'derived-zero') return refused({ code: 'starter_catalogue_derived_price_zero' });
          if (options.stopSecond === 'expired') now += 1000;
          effectivePolicy = options.stopSecond === 'zero-old' ? coarsePolicy : nextPolicy;
        }
        if (fields.policyRevisionId !== effectivePolicy.revisionId)
          return refused({ code: 'starter_catalogue_d2c_policy_required' });
        if ((options.stale === skuCode || pending.has(skuCode)) && !state.priceReceipts[key])
          return refused({ code: 'expected_state_mismatch' });
        const result = writeBase(state, actor, key, skuCode, fields);
        if (result.code) return refused({ code: result.code });
        if (expected) {
          readbackSku = skuCode;
          if (options.refresh) now += 1000;
          if (options.loseRepriceReply) throw new Error('fixture lost price reply after commit');
        }
        return response({ currency, ...result });
      }
      default: assert.fail('unexpected fixture request: ' + step);
    }
  };
}

// Share compiled code only between real CLI children of this test file.
let compileCache: string | undefined;

function invoke(options: Options = {}, npmArgs?: string[]): Output {
  compileCache ??= mkdtempSync(join(tmpdir(), 'catalogue-apply-cache-'));
  const preload = '--import=' + import.meta.url;
  const result = spawnSync(npmArgs ? 'npm' : process.execPath,
    npmArgs ?? [preload, 'lifecycle.mjs', 'catalogue', 'apply', ...(options.textOutput ? [] : ['--json']), ...options.args ?? []],
    { cwd: root, env: { ...env, NODE_COMPILE_CACHE: compileCache, OPENLUP_STARTER_PORT: options.port, npm_config_loglevel: undefined, [workerFlag]: '1',
      ...(npmArgs && { npm_config_node_options: preload }) }, input: JSON.stringify(options), encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok(result.stderr.includes('\nfixture: '), result.stderr);
  const observation: Observation = JSON.parse(result.stderr.split('\nfixture: ').at(-1)!);
  const report = options.textOutput ? { exitCode: result.status, findings: [],
    receipts: result.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) } : JSON.parse(result.stdout);
  assert.equal(result.status, report.exitCode);
  assert.ok(!result.stderr.includes('fixture-token'));
  return { ...observation, report, status: result.status!, stdout: result.stdout, stderr: result.stderr };
}

async function invokeAsync(options: Options = {}, npmArgs?: string[]): Promise<Output> {
  compileCache ??= mkdtempSync(join(tmpdir(), 'catalogue-apply-cache-'));
  const preload = '--import=' + import.meta.url;
  const child = spawn(npmArgs ? 'npm' : process.execPath,
    npmArgs ?? [preload, 'lifecycle.mjs', 'catalogue', 'apply', ...(options.textOutput ? [] : ['--json']), ...options.args ?? []],
    {
      cwd: root,
      env: {
        ...env,
        NODE_COMPILE_CACHE: compileCache,
        OPENLUP_STARTER_PORT: options.port,
        npm_config_loglevel: undefined,
        [workerFlag]: '1',
        ...(npmArgs && { npm_config_node_options: preload }),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end(JSON.stringify(options));
  const [status] = await once(child, 'close') as [number | null];
  assert.ok(stderr.includes('\nfixture: '), stderr);
  const observation: Observation = JSON.parse(stderr.split('\nfixture: ').at(-1)!);
  const report = options.textOutput ? { exitCode: status, findings: [],
    receipts: stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) } : JSON.parse(stdout);
  assert.equal(status, report.exitCode);
  assert.ok(!stderr.includes('fixture-token'));
  return { ...observation, report, status: status!, stdout, stderr };
}

function finding(result: Output, code: string, remedy: RegExp): Finding {
  assert.equal(result.status, 2, JSON.stringify(result.report));
  assert.equal(result.report.findings.length, 1);
  const row = result.report.findings[0]!;
  assert.equal(row.code, code);
  assert.match(row.fix, remedy);
  for (const field of ['observed', 'cause', 'recheck'] as const) assert.ok(row[field].length > 0, field);
  return row;
}

function complete(result: Output) {
  assert.equal(result.status, 0, JSON.stringify(result.report.findings));
  assert.equal(result.state.head?.revision, 2);
}

const ordered = ['marker', 'email', 'challenge', 'token', 'redeem', 'price-target', 'lookup:1', 'current',
  'save:1', 'prepare:1', 'approval', 'approve:1', 'publish:1', 'exact:1', 'lookup:2', 'current',
  'price-preview:FIRST', 'price-preview:SECOND', 'price-apply:FIRST', 'price-preview:FIRST',
  'price-apply:SECOND', 'price-preview:SECOND', 'save:2', 'prepare:2', 'approval', 'approve:2', 'publish:2', 'exact:2'];
const repriceArgs = ['--reprice'];
const recovery = /verify committed prices read-only, then run npm run catalogue:apply -- .*--reprice to review any remaining change/u;
const replacement = { ...authored, basePrices: { ...authored.basePrices, FIRST: 2200 } };
const observed = [...ordered.slice(0, 7), 'exact:1', 'lookup:2', 'exact:2', 'price-preview:FIRST', 'price-preview:SECOND'];
const committed = (out: Output) => out.report.receipts.filter(row => row.stage === 'price.reprice');
const writes = (out: Output) => out.trace.filter(step => /^(?:save|prepare|approve|publish|price-apply):/u.test(step));
const price = (state: State, index = 0) => state.prices[state.drafts[1]!.payload.skus[index]!.id]!.current;
const noWrites = (out: Output, state: State) => {
  assert.deepEqual(writes(out), []);
  assert.deepEqual(out.state, state);
};
function unverified(out: Output) {
  const row = finding(out, 'starter_catalogue_reprice_readback_unverified', recovery);
  assert.equal(row.observed, 'committed; figure not verified');
  assert.equal(row.subject, 'FIRST');
  assert.equal(row.path, 'basePrices');
  assert.equal(committed(out).length, 1);
  const item = committed(out)[0]!.prices[0]!;
  assert.deepEqual({ entryId: item.entryId, unitPriceMinor: item.unitPriceMinor }, price(out.state));
  assert.equal(item.policyRevisionId, undefined);
  assert.equal(item.subscriptionUnitPriceMinor, undefined);
  return row;
}

if (!env[workerFlag]) {
  compileCache ??= mkdtempSync(join(tmpdir(), 'catalogue-apply-cache-'));
  after(() => {
    if (compileCache) rmSync(compileCache, { recursive: true, force: true });
  });

  describe('catalogue apply CLI proofs', { skip: nestedSkip, concurrency: 2 }, () => {
  test('catalogue apply validates authored input and resumes after each local refusal', { skip: nestedSkip, concurrency: 3 }, async context => {
    const media = (mediaRef: string) => ({ ...authored, product: { ...authored.product, presentation: { title: 'Notebook', mediaRef } } });
    const cases: [Options, string, RegExp, string[]][] = [
      [{ missingProduct: true }, 'OPENLUP_E_CATALOGUE_PRODUCT_REQUIRED', /Add the documented product/u, []],
      [{ declaration: { ...authored, basePrices: { FIRST: 1900 } } }, 'OPENLUP_E_CATALOGUE_BASE_PRICES_MISMATCH', /Match the price keys/u, []],
      ...[0, 1.5, 2_147_483_648].map((FIRST): [Options, string, RegExp, string[]] => [
        { declaration: { ...authored, basePrices: { ...authored.basePrices, FIRST } } },
        'starter_catalogue_price_invalid', /whole minor-unit amount from 1 to 2147483647/u, [],
      ]),
      [{ declaration: { ...authored, basePrices: { ...authored.basePrices, FIRST: 1 } } },
        'starter_catalogue_derived_price_zero', /Choose a base that derives a positive/u, ordered.slice(0, 7)],
      [{ args: ['--reprice', '--copy'] }, 'starter_argument_unknown', /documented options/u, []],
      [{ args: ['--reprice', '--prepare-only'] }, 'starter_argument_unknown', /documented options/u, []],
      [{ declaration: { ...authored, product: { ...authored.product, document: { content: 'é'.repeat(34_000) } } } },
        'starter_catalogue_save_too_large', /Shorten optional content/u, []],
      [{ declaration: { ...authored, product: { ...authored.product, presentation: { title: ' ' } } } },
        'starter_catalogue_presentation_invalid', /Supply a title/u, []],
      [{ declaration: media('/media/missing-proof.svg') }, 'starter_catalogue_media_invalid', /match the filename case/u, []],
      [{ declaration: media('/media/light.svg'), mediaIoError: true },
        'catalog_publication_media_validation_unavailable', /Check the starter.s local media directory/u, []],
      [{ noTerminal: true }, 'OPENLUP_E_CATALOGUE_TERMINAL_REQUIRED', /type approve only if you intend it/u, []],
      [{ closeAt: 'email' }, 'starter_catalogue_sign_in_incomplete', /complete operator sign-in/u, ordered.slice(0, 2)],
      [{ closeAt: 'token' }, 'starter_catalogue_sign_in_incomplete', /complete operator sign-in/u, ordered.slice(0, 4)],
      [{ declineAt: 1 }, 'OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID', /type approve only if you intend it/u, ordered.slice(0, 11)],
      [{ wrongTarget: true }, 'starter_seed_demonstration_database_required', /Use the database that belongs to this configuration/u, ['marker']],
    ];
    await Promise.all(cases.map(([options, code, remedy, steps]) => context.test(code, async () => {
      const refused = await invokeAsync(options);
      finding(refused, code, remedy);
      assert.deepEqual(refused.trace, steps);
      assert.deepEqual(Object.keys(refused.state.publications), []);
      const corrected = options.mediaIoError ? { declaration: media('/media/light.svg') } : {};
      complete(await invokeAsync({ ...corrected, state: refused.state }));
    })));
  });

  test('catalogue apply orders previews before initial prices, issues two revisions and then verifies', { skip: nestedSkip }, async () => {
    const first = await invokeAsync();
    complete(first);
    assert.deepEqual(first.trace, ordered);
    assert.deepEqual(Object.keys(first.state.drafts), ['1', '2']);
    assert.equal(Object.keys(first.state.decisions).length, 2);
    assert.equal(Object.keys(first.state.publications).length, 2);
    assert.equal(Object.keys(first.state.prices).length, 2);
    const verified = await invokeAsync({ state: first.state });
    complete(verified);
    noWrites(verified, first.state);
    assert.deepEqual(verified.trace, observed);
    assert.deepEqual(verified.report.receipts.map(row => row.stage), ['release.publish', 'activation.publish', 'price.apply', 'price.apply']);
    assert.ok(verified.report.receipts.every(row => row.outcome === 'observed'));
    assert.deepEqual(verified.report.receipts.slice(2).map(row => row.prices[0]?.subscriptionUnitPriceMinor), [1800, 2560]);
  });

  test('initial sign-in refusals give the same safe guidance in JSON and human output', { skip: nestedSkip }, async () => {
    const cases = [['email', 'challenge', 'starter_input_invalid'], ['token', 'redeem', 'starter_input_invalid'],
      ['token', 'redeem', 'starter_auth_invalid']] as const;
    const results = await Promise.all(cases.map(async ([invalidInput, step, code]) => {
      const options = { invalidInput, failAt: ordered.indexOf(step) + 1, refusal: { code } };
      const result = await invokeAsync(options);
      const row = finding(result, code, /active administrator account or its current invitation.*If a new matching message appears.*ten minutes/u);
      assert.equal(row.path, 'auth.operator');
      const human = await invokeAsync({ ...options, textOutput: true });
      const block = `${code}\nObserved: ${row.observed}\nCause: ${row.cause}\nFix: ${row.fix}\nRecheck: ${row.recheck}\n`;
      assert.equal(human.status, 2);
      const refusalStarts = human.stderr.indexOf(`${code}\n`);
      assert.equal(human.stderr.slice(refusalStarts).split('\nfixture: ')[0], block);
      assert.equal(human.stderr.slice(0, refusalStarts).includes('If a new matching message appears'), step === 'redeem');
      assert.match(block, /one issued challenge per minute and five per hour per address/u);
      assert.doesNotMatch(block, /invalid-email|invalid-token/u);
      for (const output of [result, human]) {
        assert.deepEqual(output.trace, ordered.slice(0, options.failAt));
        assert.deepEqual(writes(output), []);
        assert.deepEqual(output.report.receipts, []);
      }
      return { stdout: result.stdout, guidance: block.slice(code.length) };
    }));
    assert.equal(results[0]!.stdout, results[1]!.stdout);
    assert.equal(results[0]!.guidance, results[1]!.guidance);
    assert.equal(results[0]!.guidance, results[2]!.guidance);
  });

  test('prepare-only uses the configured origin or local port and stops after writing the draft', { skip: nestedSkip }, async () => {
    for (const options of [{ port: '' }, { port: '04320' }, { port: '6000', publicOrigin: 'https://store.example.test:4443' }]) {
      const result = await invokeAsync({ ...options, args: ['--prepare-only'] });
      assert.equal(result.status, 0, result.stdout);
      assert.deepEqual(result.trace, ordered.slice(0, 10));
      assert.deepEqual(result.report.receipts.map(row => row.stage), ['release.save', 'release.prepare']);
      assert.deepEqual(writes(result), ['save:1', 'prepare:1']);
    }
    for (const port of ['--invalid', '1023', '65536', '1e4', '6000']) {
      const refused = await invokeAsync({ port });
      finding(refused, 'starter_port_invalid', /OPENLUP_STARTER_PORT.*1024 to 65535.*same catalogue apply command/u);
      assert.deepEqual(refused.trace, []);
      assert.deepEqual(refused.report.receipts, []);
    }
  });

  test('catalogue apply stops and resumes at each refused host stage', { skip: nestedSkip, concurrency: 3 }, async context => {
    const owners: [string, string, RegExp, 'last'?][] = [
      ['challenge', 'operator_required', /Restart catalogue apply with the same flags under an active administrator/u],
      ['redeem', 'starter_auth_invalid', /Use the email for the active administrator account or its current invitation/u],
      ['price-target', 'active_price_list_ambiguous', /End the overlapping price lists/u],
      ['price-target', 'starter_catalogue_currency_mismatch', /use the same currency/u],
      ['price-target', 'catalog_price_setup_basis_mismatch', /effective gross list/u],
      ['lookup:1', 'publisher_not_authorized', /^Restart catalogue apply with the same flags under an active administrator/u],
      ['current', 'head_conflict', /Reload the current draft and head/u],
      ['current', 'head_conflict', /Reload the current draft and head/u, 'last'],
      ['save:1', 'publication_draft_advanced', /Reload the current draft and head/u],
      ['prepare:1', 'publication_post_state_changed', /Reload the current draft and head/u],
      ['approve:1', 'publication_command_key_reused', /Retry the unchanged original request/u],
      ['publish:1', 'publication_approval_missing', /Reload the current draft and head/u],
      ['exact:1', 'catalog_publication_receipt_invalid', /Reload the current draft and head/u],
      ['lookup:2', 'operator_required', /Restart catalogue apply with the same flags under an active administrator/u],
      ['price-preview:FIRST', 'price_list_not_active', /Restore the effective list/u],
      ['price-preview:SECOND', 'sku_archived', /Select an eligible SKU/u],
      ['price-preview:FIRST', 'expected_state_mismatch', /restore the declared amount to it and resume/u, 'last'],
      ['price-preview:SECOND', 'expected_state_mismatch', /restore the declared amount to it and resume/u, 'last'],
      ['price-apply:FIRST', 'readiness_would_fail', /Review the typed readiness findings/u],
      ['price-apply:FIRST', 'starter_catalogue_d2c_policy_required', /Restore one valid effective D2C policy/u],
      ['price-apply:SECOND', 'operator_mismatch', /original issuing administrator/u],
      ['price-apply:SECOND', 'command_key_reused', /Retry the unchanged original request/u],
      ['save:2', 'publication_draft_advanced', /Reload the current draft and head/u],
      ['prepare:2', 'publication_post_state_changed', /Reload the current draft and head/u],
      ['approve:2', 'publication_approval_missing', /Reload the current draft and head/u],
      ['publish:2', 'publication_sku_price_not_ready', /Set the missing positive gross base/u],
      ['publish:2', 'publication_price_readiness', /Use the native readiness remedy/u],
      ['exact:2', 'catalog_publication_receipt_invalid', /Reload the current draft and head/u],
    ];
    owners.push(['price-apply:SECOND', 'expected_state_mismatch', /restore the declared amount to it and resume/u]);
    owners.push(['price-apply:FIRST', 'starter_catalogue_derived_price_zero', /Choose a base that derives a positive/u]);
    await Promise.all([
      context.test('transport unavailable before marker', async () => {
        const denied = await invokeAsync({ failAt: 1 });
        finding(denied, 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', /Check the running demo/u);
        assert.deepEqual(denied.trace, ['marker']);
        complete(await invokeAsync({ state: denied.state }));
      }),
      ...owners.map(([stage, code, remedy, occurrence]) => context.test(stage + ' ' + code + (occurrence ? ' readback' : ''), async () => {
        const failAt = (occurrence ? ordered.lastIndexOf(stage) : ordered.indexOf(stage)) + 1;
        assert.ok(failAt > 0);
        const issues = [{ code: 'fixture_owner_issue', path: 'basePrices' }];
        const refused = await invokeAsync({ failAt, refusal: { code, issues } });
        const row = finding(refused, code, remedy);
        assert.deepEqual(refused.trace, ordered.slice(0, failAt));
        assert.deepEqual(row.issues, issues);
        if (code === 'operator_mismatch') assert.match(row.fix, /npm run catalogue:apply -- --json/u);
        if (occurrence && stage.startsWith('price-preview:'))
          assert.ok(refused.report.receipts.some(receipt => receipt.stage === 'price.apply' && receipt.prices.some(item =>
            item.entryId === price(refused.state, stage.endsWith('FIRST') ? 0 : 1).entryId)));
        if (stage.startsWith('price-apply:')) {
          assert.equal(row.subject, stage.split(':')[1]);
          assert.equal(row.reason, code);
          assert.equal(row.path, 'basePrices');
        }
        complete(await invokeAsync({ state: refused.state }));
      })),
      context.test('Activation approval declined', async () => {
        const refused = await invokeAsync({ declineAt: 2 });
        finding(refused, 'OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID', /type approve only if you intend it/u);
        assert.deepEqual(refused.trace, ordered.slice(0, ordered.lastIndexOf('approval') + 1));
        assert.equal(refused.state.head?.revision, 1);
        complete(await invokeAsync({ state: refused.state }));
      }),
    ]);
  });

  test('catalogue apply stops at a startup Publish refusal and retains native guidance', { skip: nestedSkip }, async () => {
    const failAt = ordered.indexOf('publish:2') + 1;
    const message = 'Observed: Job unready Cause: Startup Fix: Check the promotion job Recheck: Retry the original request';
    const refusal = { code: 'publication_price_readiness', reason: 'promotion_watchdog_not_ready', path: 'pricing.readiness',
      subject: 'promotion_watchdog_not_ready', issues: [{ code: 'publication_price_readiness' }], message };
    const refused = await invokeAsync({ failAt, refusal });
    const row = finding(refused, refusal.code, /Check the promotion job/u);
    assert.equal(row.path, refusal.path);
    assert.equal(row.reason, refusal.reason);
    assert.equal(row.subject, refusal.subject);
    assert.deepEqual(row.issues, refusal.issues);
    assert.equal(row.recheck, 'Retry the original request');
    assert.deepEqual(refused.trace, ordered.slice(0, failAt));
    complete(await invokeAsync({ state: refused.state }));
  });

  test('catalogue apply stops at a hard publication authority refusal and preserves owner guidance', { skip: nestedSkip }, async () => {
    const failAt = ordered.indexOf('publish:2') + 1;
    const code = 'publication_authority_unavailable';
    const path = 'pricing.readiness';
    const subject = 'native_policy_domain_unverified';
    const observed = 'Publish could not verify price and offer readiness.';
    const cause = 'The retained policy digest did not match.';
    const fix = 'Have the policy owner verify the revision and provenance.';
    const recheck = 'Retry the same approved request only while its draft and head still match.';
    const message = `Observed: ${observed} Cause: ${cause} Fix: ${fix} Recheck: ${recheck}`;
    const issues = [{ code, path, message, subject }];
    const refusal = { code, path, subject, message, issues };
    const result = await invokeAsync({ failAt, refusal });
    assert.deepEqual(finding(result, code, /verify the revision and provenance/u),
      { code, path, subject, issues, observed, cause, fix, recheck });
    assert.deepEqual(result.trace, ordered.slice(0, failAt));
    assert.equal(result.state.head?.revision, 1);
  });

  test('catalogue copy requires Release and Activation, then refuses unchanged presentation with a recoverable remedy', { skip: nestedSkip }, async () => {
    const args = ['--copy'];
    const beforeRelease = await invokeAsync({ args });
    finding(beforeRelease, 'starter_catalogue_copy_requires_published', /npm run catalogue:apply without --copy or --reprice/u);
    assert.deepEqual(beforeRelease.trace, ordered.slice(0, 7));
    const first = await invokeAsync({ failAt: ordered.indexOf('lookup:2') + 1 });
    assert.equal(first.state.head?.revision, 1);
    const beforeActivation = await invokeAsync({ args, state: first.state });
    finding(beforeActivation, 'starter_catalogue_copy_requires_published', /npm run catalogue:apply without --copy or --reprice/u);
    assert.deepEqual(beforeActivation.trace, [...ordered.slice(0, 7), 'exact:1', 'lookup:2']);
    const active = await invokeAsync({ state: beforeActivation.state });
    complete(active);
    const unchanged = await invokeAsync({ args, state: active.state,
      declaration: { ...authored, copyPresentation: authored.product.presentation } });
    finding(unchanged, 'starter_catalogue_copy_unchanged', /Edit the intended presentation in copyPresentation/u);
    assert.deepEqual(unchanged.trace.slice(-3), ['lookup:2', 'exact:2', 'get']);
    assert.deepEqual(unchanged.state, active.state);
    const copied = await invokeAsync({ args, state: unchanged.state });
    assert.equal(copied.status, 0, JSON.stringify(copied.report.findings));
    assert.equal(copied.state.head?.revision, 3);
  });

  test('reprice reviews the live base and estimate before approval and verifies each committed price', { skip: nestedSkip }, async () => {
    for (const subscription of [false, true]) {
      const first = authored.product.skus[0]!;
      const product = { ...authored.product, skus: [{ ...first, sell: { oneTime: !subscription, subscription } }, authored.product.skus[1]!] };
      const initial = await invokeAsync({ declaration: { ...authored, product } });
      complete(initial);
      const options = { args: repriceArgs, declaration: { ...replacement, product }, state: initial.state };
      const declined = await invokeAsync({ ...options, declineAt: 1 });
      finding(declined, 'OPENLUP_E_CATALOGUE_CONFIRMATION_INVALID', /type approve only if you intend it/u);
      noWrites(declined, initial.state);
      const changed = await invokeAsync(options);
      complete(changed);
      assert.deepEqual(changed.trace.slice(-5), ['price-preview:FIRST:amount', 'price-preview:SECOND', 'approval',
        'price-apply:FIRST', 'price-preview:FIRST']);
      const [title, proposal, scope, prompt] = changed.prompts[0]!.split('\n');
      assert.equal(title, 'Change live base prices.');
      assert.equal(scope, 'Subscription figures are estimates under the policy effective now. Approval covers the base amounts only.');
      assert.equal(prompt, 'Type approve: ');
      const skuId = initial.state.drafts[1]!.payload.skus[0]!.id;
      const previous = price(initial.state);
      assert.deepEqual(JSON.parse(proposal!).changes, [{ code: 'FIRST', skuId, from: previous, to: { unitPriceMinor: 2200 },
        subscriptionEstimate: { from: 1800, to: 2090 } }]);
      assert.equal(Object.keys(changed.state.priceReceipts).length, Object.keys(initial.state.priceReceipts).length + 1);
      assert.deepEqual(committed(changed)[0], { stage: 'price.reprice', outcome: 'committed',
        productId: initial.state.drafts[1]!.productId, draftId: authored.draftId, draftRevision: 2, head: initial.state.head, currency,
        prices: [{ ...price(changed.state), skuId, currency, previous, policyRevisionId: policy.revisionId, subscriptionUnitPriceMinor: 2090 }] });
      const rerun = await invokeAsync({ ...options, state: changed.state });
      complete(rerun);
      noWrites(rerun, changed.state);
      assert.deepEqual(rerun.trace, observed);
      assert.deepEqual(rerun.prompts, []);
      assert.match(rerun.stderr, /No price changes\./u);
    }
  });

  test('another administrator can reprice and verify after a presentation successor', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const changed = await invokeAsync({ args: repriceArgs, actor: alternate, state: initial.state, declaration: replacement });
    complete(changed);
    assert.equal(changed.state.priceReceipts[changed.changes[0]!.key]!.actorId, alternate);
    const copied = await invokeAsync({ args: ['--copy'], state: changed.state, declaration: replacement });
    assert.equal(copied.state.head?.revision, 3);
    for (const state of [changed.state, copied.state]) {
      const verified = await invokeAsync({ actor: alternate, state, declaration: replacement });
      assert.equal(verified.status, 0, JSON.stringify(verified.report.findings));
      noWrites(verified, state);
      assert.deepEqual(verified.trace, observed);
      assert.equal(verified.report.receipts[2]!.prices[0]!.subscriptionUnitPriceMinor, 2090);
    }
    const copy = await invokeAsync({ args: ['--copy'], actor: alternate, state: changed.state, declaration: replacement });
    const mismatch = finding(copy, 'starter_catalogue_publication_actor_mismatch', /^Have the original issuing administrator sign in/u);
    assert.match(mismatch.fix, /npm run catalogue:apply -- --json --copy/u);
    assert.equal(copy.trace.at(-1), 'exact:1');
    noWrites(copy, changed.state);
    const release = await invokeAsync({ failAt: ordered.indexOf('lookup:2') + 1 });
    for (const args of [[], ['--prepare-only']]) {
      const resume = await invokeAsync({ args, actor: alternate, state: release.state });
      finding(resume, 'starter_catalogue_publication_actor_mismatch', /^Have the original issuing administrator sign in/u);
      noWrites(resume, release.state);
    }
    for (const state of [undefined, release.state]) {
      const unpublished = await invokeAsync({ args: repriceArgs, ...(state && { state }) });
      const row = finding(unpublished, 'starter_catalogue_copy_requires_published', /without --copy or --reprice first/u);
      assert.equal(row.recheck, 'Check that Activation is published before using --copy or --reprice.');
      assert.deepEqual(writes(unpublished), []);
    }
  });

  test('concurrent reviews use distinct administrator keys and stop the stale attempt', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const options = { args: repriceArgs, declaration: replacement, state: initial.state };
    const raced = await invokeAsync({ ...options, actor: alternate, approveAfter: options });
    const row = finding(raced, 'expected_state_mismatch', recovery);
    assert.equal(row.reason, 'expected_state_mismatch');
    assert.equal(row.subject, 'FIRST');
    assert.deepEqual(committed(raced), []);
    assert.equal(raced.trace.at(-1), 'price-apply:FIRST');
    assert.equal(price(raced.state).unitPriceMinor, 2200);
    const receipts = Object.values(raced.state.priceReceipts);
    assert.equal(receipts.length, Object.keys(initial.state.priceReceipts).length + 1);
    const winner = receipts.at(-1)!;
    assert.equal(winner.actorId, actorId);
    assert.deepEqual(winner.previous, raced.changes[0]!.expected);
    assert.notEqual(winner.key, raced.changes[0]!.key);
    const rerun = await invokeAsync({ ...options, actor: alternate, state: raced.state });
    complete(rerun);
    noWrites(rerun, raced.state);
    assert.deepEqual(rerun.prompts, []);
  });

  test('published price checks distinguish replacements, missing bases, schedules and ambiguity', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const state = initial.state;
    const skuId = state.drafts[1]!.payload.skus[0]!.id;
    const missing = structuredClone(state);
    delete missing.prices[skuId];
    delete missing.priceReceipts[state.prices[skuId]!.key];
    for (const args of [[], ['--copy'], repriceArgs]) {
      const options = { args, declaration: replacement, state };
      for (const [extra, code, remedy] of [
        [{ state: missing }, 'starter_catalogue_reprice_base_missing', /authorized price action with no prior entry/u],
        [{ state: missing, pending: ['FIRST'] }, 'starter_catalogue_price_scheduled', /clear the scheduled base price first/u],
        [{ pending: ['FIRST'] }, 'starter_catalogue_price_scheduled', /clear the scheduled base price first/u],
        [{ ambiguous: ['FIRST'] }, 'base_price_ambiguous', /Route the duplicate to the pricing owner/u],
        [{ ineligible: ['FIRST'] }, 'starter_catalogue_reprice_requires_active', /Publish Activation for a draft product/u],
      ] as const) {
        const result = await invokeAsync({ ...options, ...extra } as Options);
        const row = finding(result, code, remedy);
        assert.equal(row.subject, 'FIRST');
        assert.equal(row.path, 'basePrices');
        noWrites(result, 'state' in extra ? extra.state : state);
        if (args !== repriceArgs) assert.ok(!result.trace.some(step => step.endsWith(':amount')));
        assert.equal(result.trace.at(-1), code === 'starter_catalogue_reprice_requires_active'
          ? (args === repriceArgs ? 'price-preview:FIRST:amount' : 'price-preview:FIRST') : 'price-preview:SECOND');
      }
      if (args !== repriceArgs) {
        const required = await invokeAsync(options);
        assert.ok(!required.trace.some(step => step.endsWith(':amount')));
        const row = finding(required, 'starter_catalogue_reprice_required', /set the declared amount to the live price/u);
        assert.equal(row.subject, 'FIRST');
        assert.equal(required.trace.at(-1), 'price-preview:SECOND');
        noWrites(required, state);
      }
      const matchedSchedule = await invokeAsync({ args, state, pending: ['FIRST'] });
      finding(matchedSchedule, 'starter_catalogue_price_scheduled', /clear the scheduled base price first/u);
      noWrites(matchedSchedule, state);
      assert.ok(!matchedSchedule.trace.some(step => step.endsWith(':amount')));
      const restored = await invokeAsync({ args, state });
      assert.equal(restored.status, 0, JSON.stringify(restored.report.findings));
    }
    const repaired = structuredClone(missing);
    const repair = writeBase(repaired, actorId, 'repair', 'FIRST', { variantId: skuId, unitPriceMinor: 1900,
      expected: { entryId: null, unitPriceMinor: null } });
    assert.equal(repair.outcome, 'committed');
    assert.equal(repair.receipt?.previous, null);
    const verified = await invokeAsync({ state: repaired });
    complete(verified);
    noWrites(verified, repaired);
    assert.equal(verified.report.receipts[2]!.prices[0]!.entryId, repair.receipt?.current.entryId);
    const changed = await invokeAsync({ state, args: repriceArgs, declaration: replacement });
    complete(changed);
    for (const args of [[], ['--copy']]) {
      const verified = await invokeAsync({ args, state: changed.state, declaration: replacement });
      assert.equal(verified.status, 0, JSON.stringify(verified.report.findings));
      assert.ok(!writes(verified).some(step => step.startsWith('price-apply')));
    }
  });

  test('a stale second SKU leaves the first receipt and immediate verification intact', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const result = await invokeAsync({ args: repriceArgs, state: initial.state, stale: 'SECOND',
      declaration: { ...replacement, basePrices: { ...replacement.basePrices, SECOND: 3000 } } });
    const row = finding(result, 'expected_state_mismatch', recovery);
    assert.equal(row.subject, 'SECOND');
    assert.deepEqual(result.trace.slice(-4), ['approval', 'price-apply:FIRST', 'price-preview:FIRST', 'price-apply:SECOND']);
    assert.equal(committed(result).length, 1);
    assert.equal(committed(result)[0]!.prices[0]!.policyRevisionId, policy.revisionId);
    assert.equal(committed(result)[0]!.prices[0]!.subscriptionUnitPriceMinor, 2090);
    assert.deepEqual(price(result.state, 1), price(initial.state, 1));
    assert.equal(Object.keys(result.state.priceReceipts).length, Object.keys(initial.state.priceReceipts).length + 1);
  });

  test('a schedule reported in the amount review or added after approval prevents a write', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const options = { args: repriceArgs, state: initial.state, declaration: replacement };
    const reviewed = await invokeAsync({ ...options, pendingOnAmount: 'FIRST' });
    finding(reviewed, 'starter_catalogue_price_scheduled', /clear the scheduled base price first/u);
    assert.deepEqual(reviewed.trace.slice(-2), ['price-preview:FIRST:amount', 'price-preview:SECOND']);
    assert.deepEqual(reviewed.prompts, []);
    noWrites(reviewed, initial.state);
    const refused = await invokeAsync({ ...options, pendingAfterReview: 'FIRST' });
    finding(refused, 'expected_state_mismatch', recovery);
    assert.deepEqual(refused.trace.slice(-2), ['approval', 'price-apply:FIRST']);
    assert.deepEqual(refused.state, initial.state);
  });

  test('a preview policy rollover stops every mode before a schedule can continue the scan', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const cases: Options[] = [
      ...[[], ['--copy'], repriceArgs].map(args => ({ args, pending: ['FIRST'], rollPolicyAtPreview: 'price-preview:FIRST' })),
      { args: repriceArgs, declaration: replacement, pendingOnAmount: 'FIRST', rollPolicyAtPreview: 'price-preview:FIRST:amount' },
    ];
    for (const options of cases) {
      const result = await invokeAsync({ ...options, state: initial.state });
      const row = finding(result, 'starter_catalogue_d2c_policy_required', /Restore one valid effective D2C policy/u);
      assert.equal(row.subject, 'FIRST');
      assert.equal(result.trace.at(-1), options.rollPolicyAtPreview);
      assert.ok(!result.trace.includes('price-preview:SECOND'));
      assert.deepEqual(result.prompts, []);
      noWrites(result, initial.state);
    }
  });

  test('reprice preserves its receipt and stops when readback cannot verify', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const options = { args: repriceArgs, state: initial.state, declaration: replacement };
    const declaration = { ...replacement, basePrices: { ...replacement.basePrices, SECOND: 3000 } };
    for (const refresh of ['actor', 'list'] as const) {
      const refused = await invokeAsync({ ...options, refresh, refreshBeforeApply: true });
      const code = refresh === 'actor' ? 'operator_required' : 'starter_catalogue_reprice_review_required';
      finding(refused, code, refresh === 'actor'
        ? /Restart --reprice with the same flags under an active administrator/u : /Start a fresh --reprice/u);
      noWrites(refused, initial.state);
      const result = await invokeAsync({ ...options, refresh });
      const row = unverified(result);
      assert.equal(row.reason, code);
      assert.match(row.fix, refresh === 'actor' ? /Use an active administrator/u : /the effective list for the next review/u);
      assert.match(row.recheck, /Check the default report/u);
      assert.equal(result.trace.at(-1), 'price-target');
    }
    for (const readback of ['list', 'missing', 'entry', 'amount', 'figure', 'policy', 'pending', 'rolled-policy'] as const) {
      const result = await invokeAsync({ ...options, readback, declaration });
      const row = unverified(result);
      assert.equal(row.reason, readback === 'policy' || readback === 'rolled-policy' ? 'starter_catalogue_d2c_policy_required' :
        readback === 'pending' ? 'starter_catalogue_price_scheduled' : readback === 'list' ? 'price_list_not_active' : undefined);
      assert.deepEqual(row.issues, readback === 'policy' ? [{ code: 'policy_changed' }] : undefined);
      assert.equal(result.trace.at(-1), 'price-preview:FIRST');
      assert.deepEqual(writes(result), ['price-apply:FIRST']);
      assert.deepEqual(price(result.state, 1), price(initial.state, 1));
      const verified = await invokeAsync({ state: result.state, declaration });
      const remaining = finding(verified, 'starter_catalogue_reprice_required', /set the declared amount to the live price/u);
      assert.equal(remaining.subject, 'SECOND');
      assert.ok(!verified.trace.some(step => step.endsWith(':amount')));
      noWrites(verified, result.state);
      assert.equal(verified.report.receipts[2]!.prices[0]!.subscriptionUnitPriceMinor, 2090);
      assert.equal(verified.report.receipts[2]!.prices[0]!.policyRevisionId, policy.revisionId);
    }
  });

  test('a policy, list or amount refusal stops on the second SKU with only the first receipt', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const declaration = { ...replacement, basePrices: { ...replacement.basePrices, SECOND: 3000 } };
    assert.equal(deriveSubscriptionUnitPrice(price(initial.state, 1).unitPriceMinor, coarsePolicy), 0);
    assert.ok(deriveSubscriptionUnitPrice(declaration.basePrices.SECOND, coarsePolicy) > 0);
    for (const stopSecond of ['policy', 'expired', 'zero-old', 'derived-zero', 'list'] as const) {
      const result = await invokeAsync({ args: repriceArgs, state: initial.state, declaration, stopSecond });
      const code = stopSecond === 'list' ? 'price_list_not_active' : stopSecond === 'derived-zero'
        ? 'starter_catalogue_derived_price_zero' : 'starter_catalogue_d2c_policy_required';
      const row = finding(result, code, recovery);
      assert.equal(row.subject, 'SECOND');
      assert.notEqual(row.observed, 'committed; figure not verified');
      assert.deepEqual(result.trace.slice(-4), ['approval', 'price-apply:FIRST', 'price-preview:FIRST', 'price-apply:SECOND']);
      assert.equal(committed(result).length, 1);
      assert.equal(committed(result)[0]!.prices[0]!.subscriptionUnitPriceMinor, 2090);
      assert.deepEqual(price(result.state, 1), price(initial.state, 1));
      assert.equal(Object.keys(result.state.priceReceipts).length, Object.keys(initial.state.priceReceipts).length + 1);
    }
  });

  test('default observes a committed entry before refusing an unapplied amount after policy rollover', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const declaration = { ...replacement, basePrices: { FIRST: 3200, SECOND: 2900 } };
    const result = await invokeAsync({ args: repriceArgs, state: initial.state, declaration, loseRepriceReply: true });
    const lost = finding(result, 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', recovery);
    assert.notEqual(lost.observed, 'committed; figure not verified');
    assert.deepEqual(result.trace.slice(-2), ['approval', 'price-apply:FIRST']);
    assert.deepEqual(committed(result), []);
    assert.equal(price(result.state).unitPriceMinor, 3200);
    assert.deepEqual(price(result.state, 1), price(initial.state, 1));
    const verified = await invokeAsync({ state: result.state, declaration, rolledPolicy: true });
    const rejected = finding(verified, 'starter_catalogue_derived_price_zero', /Choose a base that derives a positive/u);
    assert.equal(rejected.subject, 'SECOND');
    noWrites(verified, result.state);
    assert.deepEqual(verified.trace, observed);
    assert.deepEqual(verified.report.receipts[2]?.prices[0], { ...price(result.state),
      skuId: initial.state.drafts[1]!.payload.skus[0]!.id, currency,
      policyRevisionId: coarsePolicy.revisionId, subscriptionUnitPriceMinor: 3000 });
  });

  test('default observes a later committed price despite refusals on earlier SKUs', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const declaration = { ...authored, basePrices: { ...authored.basePrices, SECOND: 3200 } };
    const lost = await invokeAsync({ args: repriceArgs, state: initial.state, declaration, loseRepriceReply: true });
    assert.deepEqual(writes(lost), ['price-apply:SECOND']);
    assert.deepEqual(committed(lost), []);
    assert.equal(price(lost.state, 1).unitPriceMinor, 3200);
    for (const [extra, code, revision, figure] of [
      [{ pending: ['FIRST'] }, 'starter_catalogue_price_scheduled', policy.revisionId, 3040],
      [{ rolledPolicy: true }, 'starter_catalogue_derived_price_zero', coarsePolicy.revisionId, 3000],
    ] as const) {
      const result = await invokeAsync({ ...extra, state: lost.state, declaration });
      assert.equal(result.status, 2);
      assert.deepEqual(result.trace, observed);
      noWrites(result, lost.state);
      assert.deepEqual(result.report.receipts[2], {
        ...result.report.receipts[1], stage: 'price.apply', prices: [{ ...price(lost.state, 1),
          skuId: initial.state.drafts[1]!.payload.skus[1]!.id, currency, policyRevisionId: revision,
          subscriptionUnitPriceMinor: figure }],
      });
      const rejected = finding(result, code, 'rolledPolicy' in extra ? /positive subscription price/u : /clear the scheduled base price first/u);
      assert.equal(rejected.subject, 'FIRST');
    }
    const refused = await invokeAsync({ state: lost.state, declaration, pending: ['FIRST'], ambiguous: ['SECOND'] });
    noWrites(refused, lost.state);
    assert.deepEqual(refused.report.findings.map(({ code, subject }) => [code, subject]), [
      ['starter_catalogue_price_scheduled', 'FIRST'], ['base_price_ambiguous', 'SECOND'],
    ]);
  });

  test('a list switch during preview asks for a fresh reprice before approval', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    for (const pending of [[], ['FIRST']]) {
      const result = await invokeAsync({ args: repriceArgs, state: initial.state, declaration: replacement, listSwitched: true, pending });
      const row = finding(result, 'starter_catalogue_reprice_review_required', /Start a fresh --reprice/u);
      assert.doesNotMatch(row.fix, /restore the effective list/iu);
      assert.equal(result.trace.at(-1), 'price-preview:FIRST');
      assert.deepEqual(result.prompts, []);
      noWrites(result, initial.state);
    }
    for (const args of [[], ['--copy']]) {
      const result = await invokeAsync({ args, state: initial.state, listSwitched: true, pending: ['FIRST'] });
      finding(result, 'price_list_not_active', /effective list/u);
      assert.equal(result.trace.at(-1), 'price-preview:FIRST');
      noWrites(result, initial.state);
    }
  });

  test('amount preview list refusal asks for a fresh reprice with the original flags', { skip: nestedSkip }, async () => {
    const args = ['--configuration', 'coffee'];
    const configurationId = 'coffee';
    const initial = await invokeAsync({ args, configurationId });
    complete(initial);
    const result = await invokeAsync({ args: [...args, '--reprice'], configurationId, state: initial.state, declaration: replacement,
      failAt: observed.indexOf('price-preview:FIRST') + 2, refusal: { code: 'price_list_not_active' } });
    const row = finding(result, 'starter_catalogue_reprice_review_required', /Start a fresh --reprice/u);
    assert.match(row.fix, /npm run catalogue:apply -- --json --configuration coffee --reprice/u);
    assert.doesNotMatch(row.fix, /restore.*list/iu);
    assert.equal(row.reason, 'price_list_not_active');
    assert.equal(result.trace.at(-1), 'price-preview:FIRST:amount');
    assert.deepEqual(result.prompts, []);
    noWrites(result, initial.state);
  });

  const threeSkuDeclaration = { ...authored, product: { ...authored.product, skus: [...authored.product.skus, sku('THIRD', 206)] },
    basePrices: { ...authored.basePrices, THIRD: 3500 } };
  const stoppedScan = [...observed.slice(0, -1), 'email', 'challenge', 'token', 'redeem', 'price-target'];

  test('published price scans continue only for local price findings and retain completed observations', { skip: nestedSkip, concurrency: 3 }, async context => {
    const configurationId = 'coffee';
    const flags = ['--configuration', configurationId];
    const declaration = threeSkuDeclaration;
    const initial = await invokeAsync({ args: flags, configurationId, declaration });
    complete(initial);
    const { state } = initial;
    const options = { configurationId, declaration, state };
    const release = Object.values(state.publications).find(publication => publication.head.revision === 1)!;
    const copied = await invokeAsync({ ...options, args: [...flags, '--copy'] });
    assert.equal(copied.status, 0, JSON.stringify(copied.report.findings));
    const scan = [...observed, 'price-preview:THIRD'];
    const cases: [code: string | undefined, continues: boolean, remedy: RegExp][] = [
      ['starter_catalogue_reprice_required', true, /set the declared amount to the live price/u],
      ['starter_catalogue_price_scheduled', true, /clear the scheduled base price first/u],
      ['base_price_ambiguous', true, /Route the duplicate/u],
      ['starter_catalogue_reprice_base_missing', true, /authorized price action with no prior entry/u],
      ['starter_catalogue_derived_price_zero', true, /Choose a base that derives a positive/u],
      ['operator_required', false, /same flags under an active administrator/u],
      ['operator_mismatch', false, /original issuing administrator/u],
      ['catalog_draft_command_actor_mismatch', false, /original issuing administrator/u],
      ['starter_same_origin_required', false, /origin of the running starter/u],
      ['starter_local_host_required', false, /configured host and port/u],
      ['expected_state_mismatch', false, /restore the declared amount/u],
      ['starter_unrecognized_fixture_refusal', false, /Review the reported refusal before restarting/u],
      [undefined, false, /Check the running demo/u],
    ];
    await Promise.all([undefined, '--copy', '--reprice'].flatMap(mode => {
      const label = mode ?? 'default';
      const args = mode ? [...flags, mode] : flags;
      const trace = mode === '--copy' ? copied.trace : scan;
      const stop = trace.indexOf('price-preview:SECOND') + 1;
      return [
        ...cases.map(([code, continues, remedy]) => context.test(label + ' ' + (code ?? 'transport error'), async () => {
          const result = await invokeAsync({ ...options, args, failAt: stop, ...(code && { refusal: { code } }) });
          const row = finding(result, code ?? 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', remedy);
          assert.equal(row.subject, 'SECOND');
          assert.deepEqual(result.trace, trace.slice(0, stop + Number(continues)), code);
          assert.deepEqual(result.report.receipts.map(receipt => receipt.stage), [
            'release.publish', 'activation.publish', 'price.apply', ...(continues ? ['price.apply'] : []),
          ]);
          assert.deepEqual(result.report.receipts.flatMap(receipt => receipt.prices), (continues ? [0, 2] : [0]).map(index => {
            const entry = price(state, index);
            return { ...entry, skuId: state.drafts[1]!.payload.skus[index]!.id, currency, policyRevisionId: policy.revisionId,
              subscriptionUnitPriceMinor: deriveSubscriptionUnitPrice(entry.unitPriceMinor, policy) };
          }));
          if (['operator_required', 'operator_mismatch', 'catalog_draft_command_actor_mismatch'].includes(code ?? ''))
            assert.ok(row.fix.includes('npm run catalogue:apply -- --json ' + args.join(' ')), row.fix);
          noWrites(result, state);
        })),
        ...['lookup:2', 'exact:2'].map(step => context.test(label + ' Activation ' + step, async () => {
          const failAt = trace.indexOf(step) + 1;
          const code = step === 'lookup:2' ? 'publisher_not_authorized' : 'operator_required';
          const stopped = await invokeAsync({ ...options, args, failAt, refusal: { code } });
          const row = finding(stopped, code, /^Restart .* with the same flags under an active administrator/u);
          assert.ok(row.fix.includes('npm run catalogue:apply -- --json ' + args.join(' ')), row.fix);
          assert.doesNotMatch(row.observed, /belongs to|bound to/u);
          if (code === 'publisher_not_authorized') assert.match(row.fix, /If replaying a receipt known to belong/u);
          assert.deepEqual(stopped.trace, trace.slice(0, failAt));
          assert.deepEqual(stopped.report.receipts, [{
            stage: 'release.publish', outcome: 'observed', productId: state.drafts[1]!.productId, draftId: declaration.draftId,
            draftRevision: 1, currency, head: release.head, prices: [],
          }]);
          noWrites(stopped, state);
        })),
      ];
    }));
  });

  test('reprice preserves actor guidance and batch recovery after dispatch', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync({ declaration: threeSkuDeclaration });
    complete(initial);
    const declaration = { ...threeSkuDeclaration, basePrices: { ...threeSkuDeclaration.basePrices, SECOND: 3200, THIRD: 3600 } };
    const review = [...observed, 'price-preview:SECOND:amount', 'price-preview:THIRD', 'price-preview:THIRD:amount', 'approval'];
    const trace = [...review, 'price-apply:SECOND', 'price-preview:SECOND'];
    for (const step of ['price-apply:SECOND', 'price-preview:SECOND']) {
      const failAt = trace.lastIndexOf(step) + 1;
      const result = await invokeAsync({ args: repriceArgs, declaration, state: initial.state, failAt, refusal: { code: 'operator_mismatch' } });
      const readback = step.startsWith('price-preview');
      const row = finding(result, readback ? 'starter_catalogue_reprice_readback_unverified' : 'operator_mismatch', recovery);
      assert.match(row.fix, /original issuing administrator/u);
      assert.equal(row.reason, 'operator_mismatch');
      assert.deepEqual(result.trace, trace.slice(0, failAt));
      assert.deepEqual(writes(result), ['price-apply:SECOND']);
      assert.equal(committed(result).length, Number(readback));
      if (readback) {
        assert.equal(row.observed, 'committed; figure not verified');
        assert.equal(committed(result)[0]!.prices[0]!.entryId, price(result.state, 1).entryId);
        assert.equal(committed(result)[0]!.prices[0]!.subscriptionUnitPriceMinor, undefined);
      } else assert.deepEqual(result.state, initial.state);
      assert.deepEqual(price(result.state, 2), price(initial.state, 2));
    }
  });

  test('default scan aborts on a failed identity refresh and retains earlier observations', { skip: nestedSkip, concurrency: 3 }, async testContext => {
    const args = ['--configuration', 'coffee'];
    const configurationId = 'coffee';
    const declaration = threeSkuDeclaration;
    const initial = await invokeAsync({ args, configurationId, declaration });
    complete(initial);
    const options = { configurationId, declaration, state: initial.state, actor: alternate, expireAfterPreview: 'FIRST' };
    const npmApply = ['run', '--silent', 'catalogue:apply', '--', '--json', ...args];
    await Promise.all(([
      ['host refusal', 'operator_required', { refresh: 'same', failAt: stoppedScan.length, refusal: { code: 'operator_required' } }],
      ['transport error', 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', { refresh: 'same', failAt: stoppedScan.length }],
      ['actor changed', 'operator_required', { refresh: 'actor' }],
      ['price code from target', 'base_price_ambiguous', { refresh: 'same', failAt: stoppedScan.length, refusal: { code: 'base_price_ambiguous' } }],
    ] as const).map(([label, code, fault]) => testContext.test(label, async () => {
      const result = await invokeAsync({ ...options, ...fault }, npmApply);
      assert.deepEqual(result.trace, stoppedScan);
      assert.deepEqual(result.report.receipts.flatMap(row => row.prices).map(({ entryId }) => entryId),
        [price(initial.state).entryId]);
      noWrites(result, initial.state);
      const row = finding(result, code, code === 'operator_required'
        ? /Restart read-only verification with the same flags under an active administrator/u
        : code === 'base_price_ambiguous' ? /Route the duplicate/u : /Check the running demo/u);
      if (code === 'operator_required') assert.match(row.fix, /npm run --silent catalogue:apply -- --json --configuration coffee/u);
      assert.doesNotMatch(JSON.stringify(row), /original issuing administrator|only the issuing administrator/iu);
    })));
  });

  test('published price scans preserve earlier discrepancies when identity verification stops them', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync({ declaration: threeSkuDeclaration });
    complete(initial);
    const declaration = { ...threeSkuDeclaration, basePrices: { ...threeSkuDeclaration.basePrices, FIRST: 2200 } };
    const copy = await invokeAsync({ declaration: threeSkuDeclaration, state: initial.state, args: ['--copy'] });
    assert.equal(copy.status, 0, JSON.stringify(copy.report.findings));
    const copyScan = copy.trace.slice(0, copy.trace.indexOf('price-preview:SECOND') + 1);
    const repriceScan = [...observed.slice(0, -1), 'price-preview:FIRST:amount', 'price-preview:SECOND'];
    const stoppedByHost = (trace: string[], args: string[] = []) =>
      [{ args, failAt: trace.length, refusal: { code: 'operator_required' } }, trace, 'operator_required'] as const;
    for (const [fault, trace, code] of [
      [{ refresh: 'actor', expireAfterPreview: 'FIRST' }, stoppedScan, 'operator_required'],
      stoppedByHost(observed), stoppedByHost(copyScan, ['--copy']), stoppedByHost(repriceScan, repriceArgs),
    ] as const) {
      const result = await invokeAsync({ declaration, state: initial.state, ...fault });
      assert.equal(result.status, 2);
      assert.deepEqual(result.trace, trace);
      noWrites(result, initial.state);
      const difference = result.report.findings.find(row => row.code === 'starter_catalogue_reprice_required');
      assert.equal(difference?.subject, 'FIRST');
      assert.match(difference!.fix, /npm run catalogue:apply -- --json --reprice/u);
      assert.ok(result.report.findings.some(row => row.code === code));
    }
  });

  test('terminal refusals identify each SKU using the JSON subjects', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const options = { state: initial.state, pending: ['FIRST'], ambiguous: ['SECOND'] };
    const jsonResult = await invokeAsync(options);
    const terminal = await invokeAsync({ ...options, textOutput: true });
    assert.equal(terminal.status, 2);
    assert.deepEqual(terminal.report.receipts, jsonResult.report.receipts);
    const printed = [...terminal.stderr.matchAll(/^(starter_catalogue_price_scheduled|base_price_ambiguous)\nSubject: (\S+)$/gmu)];
    assert.deepEqual(printed.map(([, code, subject]) => [code, subject]),
      jsonResult.report.findings.map(({ code, subject }) => [code, subject]));
  });

  test('reprice recovery preserves silent npm output and the original catalogue flags', { skip: nestedSkip }, async () => {
    const args = ['--configuration', 'coffee'];
    const configurationId = 'coffee';
    const initial = await invokeAsync({ args, configurationId });
    complete(initial);
    const options = { configurationId, state: initial.state, declaration: replacement, loseRepriceReply: true };
    const ordinary = await invokeAsync({ ...options, args: [...args, '--reprice'] });
    const ordinaryRow = finding(ordinary, 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', /verify committed prices read-only/u);
    assert.match(ordinaryRow.fix, /npm run catalogue:apply -- --json --configuration coffee to verify/u);
    assert.match(ordinaryRow.fix, /npm run catalogue:apply -- --json --configuration coffee --reprice to review/u);
    const npmReprice = ['run', '--silent', 'catalogue:apply', '--', '--json', ...args, '--reprice'];
    const result = await invokeAsync(options, npmReprice);
    const row = finding(result, 'OPENLUP_E_CATALOGUE_APPLY_UNAVAILABLE', /verify committed prices read-only/u);
    const [verify, review] = [...row.fix.matchAll(/npm (run --silent catalogue:apply -- --json --configuration coffee(?: --reprice)?)/gu)]
      .map(([, command]) => command);
    assert.equal(verify, npmReprice.slice(0, -1).join(' '));
    assert.equal(review, npmReprice.join(' '));
    const verified = await invokeAsync({ configurationId, state: result.state, declaration: replacement }, verify!.split(' '));
    complete(verified);
    noWrites(verified, result.state);
  });

  test('native price evidence refusals retain the owner code and use the batch recovery', { skip: nestedSkip }, async () => {
    const initial = await invokeAsync();
    complete(initial);
    const options = { args: repriceArgs, state: initial.state, declaration: replacement };
    const failAt = observed.length + 3;
    for (const code of CATALOG_PRICE_SETUP_HARD_REFUSALS) {
      const result = await invokeAsync({ ...options, failAt, refusal: { code } });
      const row = finding(result, code, recovery);
      assert.equal(row.reason, code);
      assert.equal(row.subject, 'FIRST');
      assert.equal(result.trace.at(-1), 'price-apply:FIRST');
      assert.deepEqual(result.state, initial.state);
    }
  });

  test('the starter guide publishes, reprices and verifies its declaration using the installed type version', { skip: nestedSkip }, async () => {
    const { starterCatalogue } = await import('../host/editor-catalogue.ts');
    const version = starterCatalogue().current!.version;
    const guide = readFileSync(new URL('docs/guide/how-to/build/customize-the-starter.md',
      import.meta.resolve('@openlup/core/package.json')), 'utf8');
    const snippet = guide.split('### Release, price and activate a demo product')[1]?.split('```ts\n')[1]?.split('```')[0];
    assert.ok(snippet);
    const source = stripTypeScriptTypes(snippet.replace('"@openlup/platform/catalog"', JSON.stringify(import.meta.resolve('@openlup/platform/catalog'))));
    const { demoCatalogueProduct } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
    const result = await invokeAsync({ declaration: demoCatalogueProduct(version) });
    complete(result);
    assert.equal(result.state.drafts[1]!.payload.product.type.version, version);
    assert.deepEqual(Object.values(result.state.prices).map(row => row.current.unitPriceMinor), [1900]);
    const recipe = guide.split("### Change a product's price")[1]!.split('###')[0]!;
    const command = /npm run catalogue:apply -- (\S+)`/u.exec(recipe)?.[1];
    assert.equal(command, '--reprice');
    const declaration = demoCatalogueProduct(version);
    const code = Object.keys(declaration.basePrices)[0]!;
    declaration.basePrices[code] = 2200;
    const changed = await invokeAsync({ args: [command], state: result.state, declaration });
    complete(changed);
    assert.equal(price(changed.state).unitPriceMinor, 2200);
    assert.equal(committed(changed)[0]!.prices[0]!.subscriptionUnitPriceMinor, 2090);
    const verified = await invokeAsync({ state: changed.state, declaration });
    complete(verified);
    noWrites(verified, changed.state);
    assert.equal(verified.report.receipts[2]!.prices[0]!.policyRevisionId, policy.revisionId);
  });
  });
}
