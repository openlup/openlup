import { env } from 'node:process';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applicationRoot } from '../client-unit.mjs';
import ts from 'typescript';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import { selectConfiguration } from '../owned/store.config.ts';
import * as composition from '../owned/quote-shipping.ts';
import type { StoreConfig } from '../shared/config.ts';
import { neverFreeFromMinor } from '../shared/offer-estimate.ts';

const file = 'owned/store.config.ts';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Request = { config: StoreConfig; source: string; base: string; target: number; owner: string };

function literal(source: string, id: string, current: number) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const declarations = tree.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations]).filter(d => d.name.getText() === 'inputs');
  let node = declarations.length === 1 ? declarations[0]?.initializer : undefined;
  if (node && ts.isSatisfiesExpression(node)) node = node.expression;
  for (const key of [id, 'offer', 'freeShippingFromMinor']) {
    if (!node || !ts.isObjectLiteralExpression(node)) throw new Error('shipping_change_source');
    const matches: ts.Expression[] = [];
    for (const property of node.properties) {
      if (!ts.isPropertyAssignment(property) ||
        !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) throw new Error('shipping_change_source');
      if (property.name.text === key) matches.push(property.initializer);
    }
    node = matches.length === 1 ? matches[0] : undefined;
  }
  if (!node || !ts.isNumericLiteral(node) || Number(node.text) !== current) throw new Error('shipping_change_source');
  return node;
}

/** Pure preview for a trusted, explicitly confirmed default composition. No DB or deployment authority. */
export function previewShippingChange({ config, source, base, target, owner }: Request) {
  if (owner !== 'default') throw new Error('shipping_change_owner_required');
  // The file below holds only the example stores then, so an edit there would change nothing.
  if (config.soleStore) throw new Error('shipping_change_brief: write the amount as text, such as "50.00", in shipping.freeFrom of your store brief and run ./lifecycle up --brief <file> again.');
  const current = config.offer.freeShippingFromMinor;
  if (!Number.isSafeInteger(target) || target < 0 || target > 2147483647 || target === current) {
    throw new Error('shipping_change_target');
  }
  const value = literal(source, config.id, current);
  const candidate = source.slice(0, value.getStart()) + String(target) + source.slice(value.end);
  const { currency } = config.market;
  const flatMinor = config.offer.shippingMinor;
  const price = (freeThresholdMinor: number, subtotal: number) => freeThresholdMinor === neverFreeFromMinor
    ? flatMinor
    : resolveThresholdShipping({
      version: 'shipping-threshold.v1', currency, flatMinor, freeThresholdMinor,
    }, subtotal).grossMinor;
  const points = [current, target].flatMap(n => [n - 1, n, n + 1]).filter(n => n >= 0 && n <= 2147483647);
  const samples = [...new Set(points)].sort((a, b) => a - b).map(n => [n, price(current, n), price(target, n)]);
  const evidence = { base, profile: config.id, currency, owner, file, key: 'offer.freeShippingFromMinor',
    current, target, flatMinor, effectiveFrom: config.quote.policy.effectiveFrom, samples,
    scope: 'default shipping on fresh quotes after policy activation; retained terms unchanged',
    candidateHash: hash(candidate) };
  return { candidate, report: { ...evidence, digest: hash(JSON.stringify(evidence)) } };
}

function repository(root: string, index?: string) {
  return (args: string[], input?: string) => execFileSync('git', args, {
    cwd: root, encoding: 'utf8', input, stdio: 'pipe', env: { PATH: env.PATH, HOME: env.HOME, ...(index ? { GIT_INDEX_FILE: index } : {}) },
  });
}

/** Create a review branch from a clean standalone store. Never change HEAD, the checkout or the live database. */
export function publishShippingChange(root: string, request: Request, approval: string) {
  const { candidate, report } = previewShippingChange(request);
  if (approval !== report.digest) throw new Error('shipping_change_approval_required');
  return createReviewBranch(root, request, candidate, approval, () => {});
}

type ShippingRuntime = {
  root: string; config: StoreConfig; base: string; store: string; installation: string;
  environment: string; actor: string; policyRevision: string; resolverRevision: string;
  resolver: object; writer: string;
};
type ShippingOperation = { operation: string; target: number; expiresAt: number };

function boundProposal(runtime: ShippingRuntime, change: ShippingOperation) {
  const { root, config, base, store, installation, environment, actor, policyRevision, resolverRevision, resolver, writer } = runtime;
  const { operation, target, expiresAt } = change;
  if (writer !== 'git' || !('ownsDefaultShipping' in composition) ||
      typeof composition.ownsDefaultShipping !== 'function' || composition.ownsDefaultShipping(resolver, config) !== true) {
    throw new Error('shipping_change_owner_required');
  }
  if (![store, installation, environment, actor, policyRevision, resolverRevision, operation, base]
    .every(value => typeof value === 'string' && value.trim())) throw new Error('shipping_change_binding_required');
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw new Error('shipping_change_expired');
  const request = { config, base, target, owner: 'default', source: readFileSync(join(root, file), 'utf8') };
  const { report, candidate } = previewShippingChange(request);
  const scope = { version: 1, operation, store, installation, environment, actor, policyRevision,
    revisionNo: config.quote.policy.revisionNo, resolverRevision, writer, expiresAt, report };
  return { request, candidate, proposal: { ...scope, digest: hash(JSON.stringify(scope)) } };
}

/** The host supplies the active composition. Never deserialize runtime or approval from a task. */
export function proposeShippingChange(runtime: ShippingRuntime, change: ShippingOperation) {
  return boundProposal(runtime, change).proposal;
}

/** Read the merchant's authorization again before creating a ref or reporting replay. */
export function stageShippingChange(observe: () => ShippingRuntime, change: ShippingOperation, approved: (digest: string) => boolean) {
  const runtime = observe();
  const { request, candidate, proposal } = boundProposal(runtime, change);
  const { digest } = proposal;
  if (approved(digest) !== true) throw new Error('shipping_change_approval_required');
  const ref = createReviewBranch(runtime.root, request, candidate, digest, () => {
    const current = observe();
    if (runtime.root !== current.root || proposeShippingChange(current, change).digest !== digest) {
      throw new Error('shipping_change_conflict');
    }
    if (approved(digest) !== true) throw new Error('shipping_change_approval_required');
    if (proposal.expiresAt <= Date.now()) throw new Error('shipping_change_expired');
  });
  return { state: 'staged' as const, digest, ref };
}

function createReviewBranch(root: string, request: Request, candidate: string, approval: string, recheck: () => void) {
  const git = repository(root);
  const { base } = request;
  if (git(['rev-parse', '--show-prefix']).trim() || git(['rev-parse', 'HEAD']).trim() !== base ||
      git(['status', '--porcelain']) || git(['show', base + ':' + file]) !== request.source ||
      !git(['ls-tree', base, file]).startsWith('100644 blob ')) throw new Error('shipping_change_conflict');
  const ref = 'refs/heads/shipping-' + approval;
  const temp = mkdtempSync(join(tmpdir(), 'openlup-shipping-'));
  try {
    const indexed = repository(root, join(temp, 'index'));
    indexed(['read-tree', base]);
    const blob = indexed(['hash-object', '-w', '--stdin'], candidate).trim();
    indexed(['update-index', '--cacheinfo', '100644', blob, file]);
    const tree = indexed(['write-tree']).trim();
    const previous = git(['for-each-ref', '--format=%(objectname)', ref]).trim();
    if (previous && git(['show', '-s', '--format=%T %P', previous]).trim() !== tree + ' ' + base) {
      throw new Error('shipping_change_conflict');
    }
    const commit = previous || indexed(['commit-tree', tree, '-p', base, '-m', 'Change free shipping threshold for ' + request.config.id]).trim();
    recheck();
    // Replay must verify the exact branch seen before reauthorization, together with HEAD.
    const action = previous ? 'verify' : 'create';
    try {
      git(['update-ref', '--stdin'], 'verify HEAD ' + base + '\n' + action + ' ' + ref + ' ' + commit + '\n');
    } catch (cause) {
      throw new Error('shipping_change_conflict', { cause });
    }
    return ref;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const root = applicationRoot;
  const [id, amount, owner, approval, ...extra] = process.argv.slice(2);
  if (!id || !amount || !/^(0|[1-9]\d*)$/.test(amount) || !owner || extra.length) {
    throw new Error('Expected PROFILE TARGET_MINOR CONFIRMED_OWNER [APPROVED_DIGEST]');
  }
  const git = repository(root);
  let base: string;
  try {
    base = git(['rev-parse', '--verify', '--quiet', 'HEAD']).trim();
  } catch {
    throw new Error('shipping_change_base_required: open the standalone store repository and commit its initial files before preview.');
  }
  if (git(['rev-parse', '--show-prefix']).trim()) throw new Error('shipping_change_conflict');
  const request = { config: selectConfiguration(id), target: Number(amount), owner,
    source: readFileSync(join(root, file), 'utf8'), base };
  const { report } = previewShippingChange(request);
  console.log(JSON.stringify(approval === undefined ? report : { ...report, ref: publishShippingChange(root, request, approval) }));
}
