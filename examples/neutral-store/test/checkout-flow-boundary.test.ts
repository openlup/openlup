import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

/**
 * The checkout views reach the protocol only through the shared flow. From each migrated view, the generated owned
 * client and the positive hosted fixture, this follows local imports and re-exports, aliases included, and stops at the
 * flow, its browser adapter, the credential store and the approved render and data modules. No edge may name an action
 * transport, a continuation constructor or the low-level credential writer, and no scoped source sends a request. A
 * composition root passes the transport to the adapter in its own wiring module and does nothing else with it.
 */
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const template = 'templates/owned-client/unit/src';
const fixture = 'test/fixtures/client-unit/src';
const recheck = 'Run `npm test -- test/checkout-flow-boundary.test.ts` from the starter root.';

export const scopedRoots = [
  'client/pages/checkout-form-page.ts', 'client/pages/checkout-continuation-view.ts', 'client/pages/checkout-completion-page.ts',
  'shared/checkout-browser.ts', 'client/checkout-wiring.ts',
  ...['main.tsx', 'checkout.tsx', 'payment-status.tsx', 'recovery.tsx', 'use-snapshot.ts', 'bindings.ts'].map(file => `${template}/${file}`),
  `${fixture}/fixture-checkout.tsx.txt`,
];
/** Each composition root's wiring module: it may import the transport only to pass it to the adapter. */
export const wiringModules = new Set(['client/checkout-wiring.ts', `${template}/bindings.ts`, `${fixture}/checkout-wiring.ts.txt`]);
const transports = new Set(['shared/transport.ts', 'client/api.ts']);
/** The browser adapter, a root too: it may import only the document credentials, to pass them to the flow. */
const adapters: ReadonlyMap<string, readonly [name: string, from: string]> = new Map([
  ['shared/checkout-browser.ts', ['documentCredentials', 'shared/checkout-credentials.ts']],
]);

/** Where the graph stops, and why; named imports from each are still checked. */
const stops: ReadonlyMap<string, string> = new Map([
  ['shared/checkout-flow.ts', 'the checkout flow'],
  ['shared/checkout-browser.ts', 'the browser adapter, checked as a root'],
  ['shared/checkout-review.ts', 'the flow\'s quote review'],
  ['shared/checkout-credentials.ts', 'the credential store'],
  ...['shared/transport.ts', 'client/api.ts'].map(path => [path, 'the transport, imported only by wiring modules'] as const),
  ...['shared/routes.ts', 'shared/limits.ts', 'shared/offer.ts', 'shared/config.ts', 'shared/locales.ts', 'shared/cart-draft.ts',
    'shared/selection-entry.ts', 'owned/copy.ts', 'owned/quote-copy.ts'].map(path => [path, 'shared data'] as const),
  ...['client/dom.ts', 'client/forms.ts', 'client/quote-acceptance.ts', 'client/live-quote.ts', 'client/context.ts', 'client/purchase.ts',
    'client/pages/storefront.ts'].map(path => [path, 'managed rendering'] as const),
  ['client/recovery-page.ts', 'authenticated subscription repair, outside the checkout flow'],
  ['shared/account-client.ts', 'authenticated account, sign-in and subscription repair, outside the checkout flow'],
  ['@openlup/platform/storefront', 'storefront anchors and the provider element mount'],
  ['openlup-store-payment-element', 'the provider element'],
  ...['react', 'react-dom/client'].map(name => [name, 'the view framework'] as const),
]);
const forbidden = new Set(['act', 'actWithNewKey', 'actionPath', 'actionForm', 'createPurchaseContinuation', 'createCheckoutBindings',
  'rememberCheckoutPurchase', 'rememberPurchase', 'documentCredentials', 'createCredentialStore']);
const networkGlobals = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon']);

type Read = (path: string) => string | undefined;
const readSource: Read = path => existsSync(resolve(root, path)) ? readFileSync(resolve(root, path), 'utf8') : undefined;

function resolveModule(from: string, specifier: string, read: Read): string {
  if (!specifier.startsWith('.') && !specifier.startsWith('@starter/')) return specifier;
  const base = specifier.startsWith('@starter/') ? specifier.slice('@starter/'.length) : posix.join(posix.dirname(from), specifier);
  const candidates = /\.(?:[cm]?[jt]sx?)$/u.test(base) ? [base] : ['.ts', '.tsx', '.ts.txt', '.tsx.txt', '/index.ts'].map(ext => base + ext);
  return candidates.find(path => read(path) !== undefined) ?? base;
}

export function checkoutFlowBoundaryViolations(read: Read = readSource): string[] {
  const violations: string[] = [];
  const seen = new Set<string>();
  const queue = scopedRoots.map(path => ({ path, chain: [path] }));
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { path, chain } = next;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = read(path);
    const where = chain.join(' -> ');
    if (text === undefined) { violations.push(`${where}: the module is missing`); continue; }
    const kind = /\.tsx(?:\.txt)?$/u.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
    const wiring = wiringModules.has(path);
    const transportNames = new Set<string>();
    const edge = (node: ts.Node, specifier: string, names: readonly { name: string; local: string; typeOnly: boolean }[] | 'all') => {
      const target = resolveModule(path, specifier, read);
      if (names === 'all') {
        if (!['react', 'openlup-store-payment-element'].includes(target)) violations.push(`${where}: imports all of ${specifier}; use named imports`);
      } else {
        for (const { name, local, typeOnly } of names) {
          if (typeOnly || !forbidden.has(name)) continue;
          if (wiring && name === 'act' && transports.has(target) && ts.isImportDeclaration(node)) { transportNames.add(local); continue; }
          const allowed = adapters.get(path);
          if (allowed && allowed[0] === name && allowed[1] === target && ts.isImportDeclaration(node)) continue;
          violations.push(`${where}: reaches ${name} from ${specifier}`);
        }
      }
      if (stops.has(target)) return;
      if (target.startsWith('.') || target.includes('/') && read(target) !== undefined) queue.push({ path: target, chain: [...chain, target] });
      else violations.push(`${where}: imports ${specifier}, outside the approved checkout modules`);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause;
        if (!clause?.isTypeOnly) {
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) edge(node, node.moduleSpecifier.text, 'all');
          else edge(node, node.moduleSpecifier.text, [
            ...(clause?.name ? [{ name: 'default', local: clause.name.text, typeOnly: false }] : []),
            ...(bindings && ts.isNamedImports(bindings) ? bindings.elements.map(item => ({
              name: (item.propertyName ?? item.name).text, local: item.name.text, typeOnly: item.isTypeOnly })) : []),
          ]);
        }
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        const names = clause && ts.isNamedExports(clause) ? clause.elements.map(item => ({
          name: (item.propertyName ?? item.name).text, local: item.name.text, typeOnly: node.isTypeOnly || item.isTypeOnly })) : null;
        if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
          if (!node.isTypeOnly) edge(node, node.moduleSpecifier.text, names ?? 'all');
        } else for (const item of names ?? []) {
          if (!item.typeOnly && (forbidden.has(item.name) || transportNames.has(item.name))) violations.push(`${where}: re-exports ${item.name}`);
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [argument] = node.arguments;
        if (argument && ts.isStringLiteralLike(argument)) edge(node, argument.text, 'all');
        else violations.push(`${where}: imports a computed module`);
      } else if ((ts.isCallExpression(node) || ts.isNewExpression(node))) {
        const callee = node.expression;
        const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : '';
        if (networkGlobals.has(name)) violations.push(`${where}: sends a request with ${name}`);
        if (wiring && ts.isCallExpression(node) && !(ts.isIdentifier(callee) && callee.text === 'createBrowserCheckoutFlow')) {
          violations.push(`${where}: the wiring module calls ${callee.getText(source)}; it only passes the transport to the adapter`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return violations;
}

test('checkout views reach operations, keys and credentials only through the shared flow', () => {
  assert.deepEqual(checkoutFlowBoundaryViolations(), [], `starter_checkout_flow_boundary\nRecheck: ${recheck}`);
});

test('a typed operation planted in a view through a local re-export names the view and the transport', () => {
  const view = `${template}/checkout.tsx`;
  const planted: Record<string, string> = {
    [`${template}/order-read.ts`]: "export { act as readOrder } from '@starter/shared/transport';\n",
    [view]: readSource(view) + "\nimport { readOrder } from './order-read';\n"
      + "export const plantedRead = () => readOrder('checkout.read', { orderRef: 'planted', token: 'planted' }, 'planted-key');\n",
  };
  const violations = checkoutFlowBoundaryViolations(path => planted[path] ?? readSource(path));
  assert.deepEqual(violations, [`${view} -> ${template}/order-read.ts: reaches act from @starter/shared/transport`]);
  // The same operation passed through the wiring module, or called there, is refused too.
  const wiring = `${template}/bindings.ts`;
  const exported = checkoutFlowBoundaryViolations(path => path === wiring ? readSource(path) + 'export { act };\n' : readSource(path));
  assert.deepEqual(exported, [`${wiring}: re-exports act`]);
  const called = checkoutFlowBoundaryViolations(path => path === wiring
    ? readSource(path) + "export const read = () => act('checkout.read', { orderRef: 'x', token: 'y' }, 'k');\n" : readSource(path));
  assert.deepEqual(called, [`${wiring}: the wiring module calls act; it only passes the transport to the adapter`]);
  // The adapter passes the document credentials to the flow and reaches no transport.
  const adapter = 'shared/checkout-browser.ts';
  const adapted = checkoutFlowBoundaryViolations(path => path === adapter ? readSource(path) + "import { act } from './transport.ts';\n" : readSource(path));
  assert.deepEqual(adapted, [`${adapter}: reaches act from ./transport.ts`]);
  // A view that sends its own request is refused.
  const fetched = checkoutFlowBoundaryViolations(path => path === view ? readSource(path) + "export const send = () => fetch('/api/actions/checkout.read');\n" : readSource(path));
  assert.deepEqual(fetched, [`${view}: sends a request with fetch`]);
});

test('the scoped roots exist and leave the low-level compatibility and wrong-frame fixtures outside', () => {
  for (const path of scopedRoots) assert.ok(readSource(path) !== undefined, path);
  assert.equal(dirname(resolve(root, `${fixture}/fixture-checkout.tsx.txt`)), resolve(root, fixture));
  for (const legacy of [`${fixture}/resume-purchase.tsx.txt`, `${fixture}/frame-submit.tsx.txt`]) assert.ok(!scopedRoots.includes(legacy), legacy);
});

test('owned-client template src and storefront-fixture-ui blocks src stay byte-for-byte identical', () => {
  for (const file of ['main.tsx', 'checkout.tsx', 'storefront-views.tsx']) {
    const templateBytes = readFileSync(resolve(root, template, file));
    const fixtureBytes = readFileSync(resolve(root, '../storefront-fixture-ui/blocks/src', file));
    assert.deepEqual(fixtureBytes, templateBytes, `${file} must match storefront-fixture-ui mirror`);
  }
});
