import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';

export const skeletonOwnedFiles = Object.freeze([
  'owned/store.config.ts',
  'owned/catalogue.ts',
  'owned/copy.ts',
  'owned/policies.ts',
  'owned/payment-rail.ts',
  'owned/adapters.ts',
  'owned/host-mount.ts',
  'owned/storefront-proof.json',
]);

const retiredVanillaShopperPages = new Set([
  'client/pages/storefront.ts',
  'client/pages/checkout.ts',
  'client/pages/checkout-completion-page.ts',
  'client/pages/checkout-continuation-view.ts',
  'client/pages/checkout-form-page.ts',
  'client/pages/account.ts',
  'client/pages/account-views.ts',
  'client/pages/destinations.ts',
  'client/pages/participation.ts',
  'client/pages/classic-editor.ts',
  'client/pages/sized-editor.ts',
]);

const skeletonBrowserFiles = new Set([
  'browser/card-payment-element.ts',
  'browser/external-gate-guard.ts',
  'browser/native-intake-contract.ts',
  'browser/scaffold-buyer-ui.ts',
  'browser/states-sheet.ts',
  'browser/storefront-proof-kit.ts',
  'browser/storefront-runner.spec.ts',
  'browser/subscription-native-fixture.ts',
]);

const rootConfigFiles = new Set([
  '.dockerignore', '.gitattributes', '.gitignore', '.npmrc', 'Dockerfile', 'README.md', 'artifacts/README.md', 'compose.yaml',
]);

const ownedBundles = {
  'owned/store.config.ts': [
    'owned/renewal.config.ts',
    'owned/quote.config.ts',
    'owned/acquisition-addresses.ts',
    'owned/subscription-editing.ts',
    'owned/store.config.ts',
  ],
  'owned/catalogue.ts': ['owned/catalogue.ts'],
  'owned/copy.ts': [
    'owned/market.config.ts',
    'owned/copy.ts',
    'owned/editor-copy.ts',
    'owned/quote-copy.ts',
    'owned/renewal-copy.ts',
  ],
  'owned/policies.ts': [
    'owned/acquisition-policy.ts',
    'owned/renewal-policy.ts',
    'owned/quote-shipping.ts',
    'owned/settings-host.ts',
  ],
  'owned/payment-rail.ts': ['owned/payment-rail.ts'],
  'owned/adapters.ts': [
    'owned/email-transport.ts',
    'owned/fulfillment-adapter.ts',
    'owned/invoice-provider.ts',
    'owned/tax-adapter.ts',
    'owned/demo-seed.ts',
  ],
  'owned/host-mount.ts': ['owned/host-mount.ts'],
};

const ownedShimTargets = {
  'store.config.ts': 'store.config.ts',
  'renewal.config.ts': 'store.config.ts',
  'quote.config.ts': 'store.config.ts',
  'acquisition-addresses.ts': 'store.config.ts',
  'subscription-editing.ts': 'store.config.ts',
  'catalogue.ts': 'catalogue.ts',
  'market.config.ts': 'copy.ts',
  'copy.ts': 'copy.ts',
  'editor-copy.ts': 'copy.ts',
  'quote-copy.ts': 'copy.ts',
  'renewal-copy.ts': 'copy.ts',
  'policies.ts': 'policies.ts',
  'acquisition-policy.ts': 'policies.ts',
  'renewal-policy.ts': 'policies.ts',
  'quote-shipping.ts': 'policies.ts',
  'settings-host.ts': 'policies.ts',
  'payment-rail.ts': 'payment-rail.ts',
  'adapters.ts': 'adapters.ts',
  'demo-seed.ts': 'adapters.ts',
  'email-transport.ts': 'adapters.ts',
  'fulfillment-adapter.ts': 'adapters.ts',
  'invoice-provider.ts': 'adapters.ts',
  'tax-adapter.ts': 'adapters.ts',
  'host-mount.ts': 'host-mount.ts',
  'operation-types.ts': 'host-mount.ts',
};

const operatorOnlyClientMain = `import './style.css';
import { copy } from '../owned/copy.ts';
import { fragments } from '../owned/fragments.ts';
import { assertConfig } from '../shared/config.ts';
import { resolveRoute, routes } from '../shared/routes.ts';
import { configuration } from './api.ts';
import { createBrowserCart } from './cart.ts';
import { el, link } from './dom.ts';
import type { PageContext } from './context.ts';
import { operatorPage } from './pages/operator.ts';

const root = document.querySelector<HTMLElement>('#app');
if (!root) throw new Error('starter_root_missing');

async function start(): Promise<void> {
  const response = await configuration();
  const config = response.config;
  assertConfig(config);
  const cart = createBrowserCart(config, () => {});
  const disposers: Array<() => void> = [];
  function navigate(path: string, options: { replace?: boolean } = {}): void {
    if (!path.startsWith('/') || path.startsWith('//')) throw new Error('starter_navigation_not_local');
    if (options.replace) location.replace(path);
    else location.assign(path);
  }
  function render(): void {
    for (const dispose of disposers.splice(0)) dispose();
    const route = resolveRoute(location.pathname, config.market);
    const locale = route.locale;
    const context: PageContext = {
      config, locale, route, query: new URLSearchParams(location.search), fragments,
      catalogueProducts: config.offer.products, catalogueSettled: true,
      t: key => (copy[locale] as Record<string, string>)[key] ?? key,
      money: amount => new Intl.NumberFormat(locale, { style: 'currency', currency: config.market.currency }).format(amount / 100),
      getCart: cart.get, setCart: cart.set, navigate,
      onDispose: callback => { disposers.push(callback); },
    };
    document.documentElement.lang = locale;
    const content = route.key === 'admin'
      ? operatorPage(context)
      : el('section', {}, el('h1', {}, context.t('notFound')), link(context.t('home'), routes.home[locale]));
    root!.replaceChildren(el('main', { id: 'content', tabindex: '-1' }, content));
  }
  window.addEventListener('popstate', render);
  render();
}

void start();
`;

function rewriteSpecifier(specifier, targetBundle) {
  if (specifier.startsWith('../shared/')) return '../_managed/shared/' + specifier.slice('../shared/'.length);
  if (specifier.startsWith('../host/')) return '../_managed/host/' + specifier.slice('../host/'.length);
  if (specifier.startsWith('../client/')) return '../_managed/client/' + specifier.slice('../client/'.length);
  if (specifier.startsWith('./')) {
    const base = specifier.slice(2);
    const mapped = ownedShimTargets[base];
    if (mapped) return mapped === targetBundle.slice('owned/'.length) ? null : `./${mapped}`;
  }
  return specifier;
}

function splitImportsAndBody(source, filePath, targetBundle) {
  let text = source;
  if (filePath === 'owned/subscription-editing.ts') {
    text = text.replace('import { assertSubscriptionOffer, choices, type SubscriptionOffers }', 'import { assertSubscriptionOffer, type SubscriptionOffers }');
  }
  if (filePath === 'owned/editor-copy.ts') {
    text = text
      .replace(/^const en =/mu, 'const editorEn =')
      .replace(/^const pl:/mu, 'const editorPl:')
      .replace(/export const editorCopy = \{ en,pl \}/u, 'export const editorCopy = { en: editorEn, pl: editorPl }');
  }
  const importRegex = /^import\s+(?:type\s+)?[\s\S]*?\s+from\s+['"]([^'"]+)['"];\s*$/gmu;
  const collected = [];
  const body = text.replace(importRegex, (statement, specifier) => {
    const rewritten = rewriteSpecifier(specifier, targetBundle);
    if (rewritten !== null) collected.push(statement.replace(`'${specifier}'`, `'${rewritten}'`).replace(`"${specifier}"`, `'${rewritten}'`));
    return '';
  }).replace(
    /^export\s+(?:type\s+)?\{[^}]*\}\s+from\s+['"](\.\.\/(?:shared|host|client)\/[^'"]+)['"];/gmu,
    (statement, specifier) => statement.replace(specifier, rewriteSpecifier(specifier, targetBundle) ?? specifier),
  ).trim();
  return { imports: collected, body };
}

function mergeImports(statements) {
  const byModule = new Map();
  for (const statement of statements) {
    const match = /^import\s+(type\s+)?\{([\s\S]*?)\}\s+from\s+['"]([^'"]+)['"];$/u.exec(statement.trim());
    if (!match) {
      byModule.set(`raw:${statement.trim()}`, statement.trim());
      continue;
    }
    const isType = Boolean(match[1]);
    const spec = match[3];
    const entry = byModule.get(spec) ?? { values: new Map(), types: new Map() };
    for (const part of match[2].split(',').map(item => item.trim()).filter(Boolean)) {
      if (isType || part.startsWith('type ')) {
        const clean = part.replace(/^type\s+/u, '');
        entry.types.set(clean, clean);
      } else {
        entry.values.set(part, part);
      }
    }
    byModule.set(spec, entry);
  }
  const lines = [];
  for (const [key, entry] of byModule) {
    if (key.startsWith('raw:')) { lines.push(entry); continue; }
    const values = [...entry.values.keys()];
    const types = [...entry.types.keys()].filter(name => !entry.values.has(name));
    if (values.length && types.length) {
      lines.push(`import { ${[...values, ...types.map(name => `type ${name}`)].join(', ')} } from '${key}';`);
    } else if (values.length) {
      lines.push(`import { ${values.join(', ')} } from '${key}';`);
    } else if (types.length) {
      lines.push(`import type { ${types.join(', ')} } from '${key}';`);
    }
  }
  return lines.join('\n');
}

async function buildConsolidatedOwnedFile(source, targetBundle, sourceFiles) {
  const allImports = [];
  const bodies = [];
  for (const rel of sourceFiles) {
    const raw = await readFile(resolve(source, rel), 'utf8');
    const { imports, body } = splitImportsAndBody(raw, rel, targetBundle);
    allImports.push(...imports);
    if (body) bodies.push(`// --- ${rel} ---\n${body}`);
  }
  const header = mergeImports(allImports);
  return `${header ? `${header}\n\n` : ''}${bodies.join('\n\n')}\n`;
}

function skeletonAgentRulesBlock() {
  return [
    '<!-- BEGIN:openlup-agent-rules -->',
    '## OpenLup rules',
    '',
    '- **Read the installed guide first.** Read `node_modules/@openlup/core/docs/guide/README.md` (installed after `npm ci` / `npm install`) and `node_modules/@openlup/platform/AGENTS.md` before guessing any import or contract.',
    '- **Discover installed seams cleanly.** Run `./node_modules/.bin/openlup-context search "<concise English task or symbol>"` from the application root.',
    '- **Keep the engine in `@openlup/*`.** Never edit `node_modules/@openlup/` or `_managed/` — engine upgrades overwrite `_managed/` cleanly only when left untouched.',
    '- **Two-layer security model.** `eslint.config.mjs` (`createStorefrontEslintConfig`) is a fast-feedback DX guardrail for `owned/client/src/`. The hard security boundary for untrusted storefronts is the external `--target-url` publish gate run from a pristine runner.',
    '<!-- END:openlup-agent-rules -->',
  ].join('\n');
}

function skeletonAgentsMd() {
  return [
    '# Agent guide for the thin storefront skeleton',
    '',
    skeletonAgentRulesBlock(),
    '',
    '## Repository layout',
    '',
    'This thin skeleton isolates merchant-owned code from the OpenLup-managed runtime:',
    '',
    '| Path | Owner | Purpose |',
    '| --- | --- | --- |',
    '| `owned/store.config.ts` | Merchant | Store, renewal, quote, acquisition addresses, and subscription editing config |',
    '| `owned/catalogue.ts` | Merchant | Catalogue definitions and publication conformance rules |',
    '| `owned/copy.ts` | Merchant | Market locales and localized storefront/editor/quote/renewal copy |',
    '| `owned/policies.ts` | Merchant | Acquisition, renewal, shipping, and settings-host policies |',
    '| `owned/payment-rail.ts` | Merchant | Payment adapter and embedded payment element bindings |',
    '| `owned/adapters.ts` | Merchant | Email, fulfillment, invoicing, tax, and demo-seed adapters |',
    '| `owned/host-mount.ts` | Merchant | Custom `store.*` operations, `providerBindings`, and `providerWebhookRoutes` |',
    '| `owned/storefront-proof.json` | Merchant | Owned client mount declaration and proof configurations |',
    '| `owned/client/` | Merchant | Pre-scaffolded React + Vite browser and SSR storefront (`owned/client/src/main.tsx`, `owned/client/src/entry-server.tsx`) |',
    '| `package.json` | Merchant | Merchant dependencies (UI libs, etc.); `@openlup/*` pins reconcile on `npm run upgrade` |',
    '| `_managed/` | Managed | OpenLup host runtime, SSR glue, `/operator`, shared contracts, and compatibility shims (read-only) |',
    '| `eslint.config.mjs`, `lifecycle`, `lifecycle.mjs`, `ownership.json` | Managed | Root lint config, lifecycle wrappers, and ownership manifest (read-only) |',
    '',
    '## Commands',
    '',
    '- Install from a published release (`1.13.0+`): `npm install` (or `npm ci` when a lockfile is present).',
    '- Install from a local monorepo source checkout: pack `@openlup/{core,outbox,platform}` tarballs first (`node --experimental-strip-types scripts/packages/packages-check.ts --out /tmp/packs --release-set <version>` in the monorepo), bind them with `./lifecycle candidate <core.tgz> <outbox.tgz> <platform.tgz>`, then run `npm ci`.',
    '- Local UI loop (fixture mode, no DB): `npm run dev:fixture`',
    '- Static guardrails & checks: `npm run lint`, `npm run typecheck`, `npm run build`, `npm run build:fixture`, `npm test`',
    '- Storefront proofs: `npm run proof:fixture`, `npm run states:sheet`, `npm run proof:postgres`, `npm run verify`',
    '- Settings & upgrades: `npm run settings`, `npm run upgrade`',
    '',
  ].join('\n');
}

function skeletonReadmeMd() {
  return [
    '# OpenLup Thin Storefront Skeleton',
    '',
    'This storefront separates merchant-owned code (`owned/`, `owned/client/`, `package.json`) from the OpenLup-managed runtime (`_managed/`).',
    '',
    '## Install dependencies',
    '',
    '### From a published release (`1.13.0+`)',
    '',
    'When scaffolded from a published `@openlup/*` starter (`1.13.0` or later), install directly:',
    '',
    '```sh',
    'npm install',
    '```',
    '',
    '### From a local monorepo source checkout',
    '',
    'A skeleton extracted directly from source (`node examples/neutral-store/extract.mjs <dir> --skeleton`) pins `@openlup/*` to local tarballs under `artifacts/`. Pack the workspace tarballs in the monorepo first and bind them with `./lifecycle candidate`:',
    '',
    '```sh',
    '# In the openlup monorepo:',
    'node --experimental-strip-types scripts/packages/packages-check.ts --out /tmp/openlup-packs --release-set <version>',
    '',
    '# In this skeleton directory:',
    './lifecycle candidate /tmp/openlup-packs/openlup-core-*.tgz /tmp/openlup-packs/openlup-outbox-*.tgz /tmp/openlup-packs/openlup-platform-*.tgz',
    'npm ci',
    '```',
    '',
    '## Structure',
    '',
    '- `owned/`: 8 consolidated merchant files (`owned/store.config.ts`, `owned/catalogue.ts`, `owned/copy.ts`, `owned/policies.ts`, `owned/payment-rail.ts`, `owned/adapters.ts`, `owned/host-mount.ts`, `owned/storefront-proof.json`).',
    '- `owned/client/`: pre-scaffolded React + Vite storefront views and SSR entry (`owned/client/src/main.tsx`, `owned/client/src/entry-server.tsx`).',
    '- `package.json`: merchant-owned dependencies and scripts.',
    '- `_managed/`: OpenLup-managed runtime, `/operator`, shared contracts, and compatibility shims (do not edit; refreshed cleanly by `npm run upgrade`).',
    '- `AGENTS.md`: agent quick-reference for this skeleton.',
    '- `eslint.config.mjs`: storefront client guardrails powered by `createStorefrontEslintConfig`.',
    '- `lifecycle`, `lifecycle.mjs`, `ownership.json`, `Dockerfile`, `compose.yaml`: root lifecycle, container, and ownership files.',
    '',
    '## Common commands',
    '',
    '```sh',
    'npm run lint',
    'npm run typecheck',
    'npm run build',
    'npm run build:fixture',
    'npm run dev:fixture',
    'npm run proof:fixture',
    'npm run states:sheet',
    './lifecycle proof fixture --target-url http://127.0.0.1:4319',
    'npm run upgrade',
    '```',
    '',
    'Run `node _managed/host/capabilities.ts supplements --json` using your profile ID.',
    'Append `--proposal` and pipe a JSON object with the `offer.validate` cart and optional promoCodes and acquisitionCapability.',
    'Use `payment` (provider, sandbox or missing) and `benefit` (coupon by default or intro) to check a proposed channel and schedule.',
    'Before generating a client, call `offerCapabilities(config, proposal)` in `_managed/host/offer-capabilities.ts` with the same input.',
    'Read each operations entry separately. An eligible quote cannot confirm a code, operator edit or payment. Follow next and verify.',
    'Check the reported restrictions before quoting. Runtime values marked unknown require independent verification.',
    'Use declaredOffer to check the currency, shipping amounts and how many configured products allow both modes.',
    'Confirm the selected SKU and purchase options on the running store. A choice of modes does not imply a mixed cart.',
    'For a committed standalone store using the default shipping resolver, inspect `owned/policies.ts` first.',
    'Preview with `node _managed/host/shipping-change.ts supplements 6500 default` using your profile and target minor units.',
    'After owner approval, append the reviewed digest to stage a branch affecting only `owned/store.config.ts`.',
    'Staging leaves the active store unchanged. On conflict, start a new review from the latest base.',
    'To reverse a published change, preview the prior threshold on the current revision and obtain fresh approval.',
    'For automated staging, use `proposeShippingChange` and `stageShippingChange` with the trusted running composition.',
    'Keep approval and actor identity outside the task. Recheck ownership and the approved revision before deployment.',
    'Verify fresh quotes and retained terms before publishing. A custom resolver or database rule requires its own owner.',
    '',
    'With runtime access, run `./lifecycle activation-gaps --configuration supplements` with your profile ID.',
    'For a truncated page append `--cursor` and its `nextCursor`. Restart the scan to see earlier changes.',
    'Run `./lifecycle order-evidence <order-uuid> --configuration supplements` for the original checkout.',
    'Reconcile uncertain payments with the original provider. A return decision alone cannot confirm a refund or restock.',
    'Escalate unresolved groups. Use activation repair only for orders whose `nextAction` is `repair-activation`.',
    'See “Repair a paid sandbox subscription” in `node_modules/@openlup/core/docs/guide/concepts/checkout.md`.',
    '',
  ].join('\n');
}

function skeletonTsconfig() {
  return JSON.stringify({
    compilerOptions: {
      target: 'ES2023',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      lib: ['ES2023', 'DOM', 'DOM.Iterable'],
      types: ['node'],
      strict: true,
      noUnusedLocals: true,
      noUnusedParameters: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      verbatimModuleSyntax: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      skipLibCheck: true,
    },
    include: ['_managed/client', '_managed/fixture-browser', '_managed/host', '_managed/installation', 'owned', '_managed/shared', '_managed/browser', '_managed/playwright.config.ts', '_managed/playwright.database.config.ts', '_managed/vite.config.ts'],
    exclude: ['owned/client'],
  }, null, 2) + '\n';
}

function skeletonClientTypesTsconfig() {
  return JSON.stringify({
    extends: './tsconfig.json',
    compilerOptions: {
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      rewriteRelativeImportExtensions: true,
      rootDir: '.',
      outDir: '.context/client-types',
    },
    include: ['_managed/shared', 'owned/host-mount.ts'],
  }, null, 2) + '\n';
}

function skeletonManagedContent(path, content) {
  if (path === 'host/server.ts') {
    return content.replace(
      "new URL('../owned/client/dist-server/entry-server.js', import.meta.url)",
      "new URL('../../owned/client/dist-server/entry-server.js', import.meta.url)",
    );
  }
  if (path === 'Dockerfile') {
    return content
      .replaceAll('node client-unit.mjs', 'node _managed/client-unit.mjs')
      .replaceAll('"host/server.ts"', '"_managed/host/server.ts"');
  }
  if (path === 'client/main.ts') return operatorOnlyClientMain;
  if (path === 'vite.config.ts') {
    return content.replace(
      'build: {\n    rolldownOptions:',
      "root: fileURLToPath(new URL('.', import.meta.url)),\n  publicDir: '../public',\n  build: {\n    outDir: '../dist',\n    emptyOutDir: true,\n    rolldownOptions:",
    );
  }
  return content;
}

export function isSkeletonManagedSourcePath(path) {
  if (path.startsWith('test/') || path.startsWith('templates/') || path.startsWith('docs/')) return false;
  if (path === 'scaffold-client.mjs' || path === 'ownership.json' || path === 'lifecycle' || path === 'lifecycle.mjs') return false;
  if (path === 'tsconfig.json' || path === 'tsconfig.client-types.json') return false;
  if (rootConfigFiles.has(path)) return true;
  if (retiredVanillaShopperPages.has(path)) return false;
  if (path.startsWith('browser/')) return skeletonBrowserFiles.has(path);
  return true;
}

export function mapManagedPathToSkeleton(path) {
  if (rootConfigFiles.has(path)) return path;
  return `_managed/${path}`;
}

export function projectToSkeletonSnapshot(snapshot) {
  const projected = {};
  for (const [path, content] of Object.entries(snapshot.files)) {
    if (!isSkeletonManagedSourcePath(path)) continue;
    const dest = mapManagedPathToSkeleton(path);
    projected[dest] = skeletonManagedContent(path, content);
  }
  for (const [shim, target] of Object.entries(ownedShimTargets)) {
    projected[`_managed/owned/${shim}`] = `export * from '../../owned/${target}';\n`;
  }
  projected['_managed/owned/fragments.ts'] = [
    "import type { Product } from '../shared/config.ts';",
    "import type { OfferQuote } from '../shared/offer.ts';",
    "import type { PageContext } from '../client/context.ts';",
    'export interface CustomizationFragments {',
    '  offerIntro(context: PageContext): HTMLElement;',
    '  productCard(context: PageContext, product: Product): HTMLElement;',
    '  checkoutSummary(context: PageContext, quote: OfferQuote): HTMLElement;',
    '}',
    "const empty = () => document.createElement('div');",
    'export const fragments: CustomizationFragments = { offerIntro: empty, productCard: empty, checkoutSummary: empty };',
    '',
  ].join('\n');
  projected['_managed/owned/catalogue-rules.cjs'] = [
    "/** @type {import('@openlup/platform/catalog').CatalogPublicationRulesModule} */",
    'module.exports = {',
    '  validateContent(content) {',
    '    const publication = content?.schemaVersion === 1 && content?.presentation !== undefined;',
    '    const title = publication ? content.presentation?.title : content?.title;',
    "    return typeof title === 'string' && title.trim() ? [] : [{ path: publication ? 'presentation.title' : 'title', code: 'title_required' }];",
    '  },',
    '  validateProduct: () => [],',
    '  identifyDocument(value) {',
    "    if (!value || typeof value.schemaId !== 'string' || typeof value.documentRef !== 'string' || typeof value.productSlug !== 'string' || !Number.isSafeInteger(value.revisionNo)) return null;",
    "    const { schemaId, documentRef, productSlug, revisionNo, name } = value;",
    "    return { schemaId, documentRef, productSlug, revisionNo, ...(typeof name === 'string' ? { name } : {}) };",
    '  },',
    '  inspectDocument(text) {',
    '    let value;',
    '    try { value = JSON.parse(text); } catch { return null; }',
    '    const identity = this.identifyDocument(value);',
    '    return identity && { ...identity, canonicallyEncoded: canonical(value) === text };',
    '  },',
    '  matchesDocument: (value, text) => canonical(value) === text,',
    '  deriveSkuFacts: () => ({}),',
    "  classifySkuChange: () => 'inconclusive',",
    '};',
    'function canonical(value) {',
    "  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)",
    '    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]])) : entry);',
    '}',
    '',
  ].join('\n');
  projected['_managed/owned/host-policy.json'] = '{}\n';
  if (Object.hasOwn(snapshot.files, 'lifecycle')) {
    projected['_managed/lifecycle'] = snapshot.files['lifecycle'];
  }
  if (Object.hasOwn(snapshot.files, 'lifecycle.mjs')) {
    projected['_managed/lifecycle.mjs'] = snapshot.files['lifecycle.mjs'];
  }
  projected['lifecycle'] = '#!/usr/bin/env sh\nexec node "$(dirname "$0")/lifecycle.mjs" "$@"\n';
  projected['lifecycle.mjs'] = "import './_managed/lifecycle.mjs';\n";
  projected['tsconfig.json'] = skeletonTsconfig();
  projected['tsconfig.client-types.json'] = skeletonClientTypesTsconfig();
  projected['README.md'] = skeletonReadmeMd();
  projected['eslint.config.mjs'] = [
    "import { createStorefrontEslintConfig } from '@openlup/platform/lifecycle';",
    "const tsParser = await import('typescript-eslint').then(m => m.default?.parser).catch(() => undefined);",
    'export default createStorefrontEslintConfig().map(entry => (',
    '  tsParser ? { ...entry, languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } } } : entry',
    '));',
    '',
  ].join('\n');
  const rawOwnership = snapshot.files['ownership.json'] ? JSON.parse(snapshot.files['ownership.json']) : {};
  const mediaFiles = (rawOwnership.owned ?? []).filter(item => item.startsWith('public/media/'));
  const managedPaths = [...Object.keys(projected), 'ownership.json'].sort();
  projected['ownership.json'] = JSON.stringify({
    schemaVersion: 1,
    profile: 'skeleton',
    ownedClient: { directory: 'owned/client/', upgrade: 'preserve' },
    ownedPrefixes: ['owned/', 'public/media/'],
    managedRegions: ['AGENTS.md'],
    owned: [...skeletonOwnedFiles, 'AGENTS.md', 'package.json', ...mediaFiles],
    managed: managedPaths,
    generated: rawOwnership.generated ?? [],
  }, null, 2) + '\n';
  return {
    ...snapshot,
    files: projected,
    ...(snapshot.regions ? { regions: { ...snapshot.regions, 'AGENTS.md': skeletonAgentRulesBlock() } } : {}),
  };
}

export async function extractSkeleton({ source, target, provenance, application, readManagedFile }) {
  const ownership = JSON.parse(await readFile(resolve(source, 'ownership.json'), 'utf8'));
  const templateManifest = JSON.parse(await readFile(resolve(source, 'templates/owned-client/manifest.json'), 'utf8'));
  const write = async (rel, content, mode = 0o644) => {
    const dest = resolve(target, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
    await chmod(dest, mode);
  };

  // 1. Write the 8 consolidated merchant files under owned/
  for (const [bundlePath, sourceFiles] of Object.entries(ownedBundles)) {
    const content = await buildConsolidatedOwnedFile(source, bundlePath, sourceFiles);
    await write(bundlePath, content);
  }
  await write('owned/storefront-proof.json', JSON.stringify({
    ...templateManifest.proofDefaults,
    host: templateManifest.host,
  }, null, 2) + '\n');

  // 2. Pre-scaffold owned/client/** from templates/owned-client/unit/**
  for (const rel of templateManifest.files) {
    let bytes = await readFile(resolve(source, 'templates/owned-client/unit', rel), 'utf8');
    if (rel === 'tsconfig.json') {
      bytes = bytes.replace('../../.context/client-types/shared/*', '../../.context/client-types/_managed/shared/*');
    }
    if (rel === 'vite.config.mjs') {
      bytes = bytes
        .replaceAll('../../shared/fixture-banner.ts', '../../_managed/shared/fixture-banner.ts')
        .replaceAll('../../shared/routes.ts', '../../_managed/shared/routes.ts')
        .replaceAll("new URL('../../shared', import.meta.url)", "new URL('../../_managed/shared', import.meta.url)");
    }
    await write(`owned/client/${rel}`, bytes);
  }

  // 3. Write skeleton-specific AGENTS.md and copy public/media/*
  await write('AGENTS.md', skeletonAgentsMd());
  for (const media of ownership.owned.filter(item => item.startsWith('public/media/'))) {
    const dest = resolve(target, media);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(resolve(source, media), dest);
  }

  // 4. Write merchant-owned package.json wired to _managed/ entrypoints
  const pkg = structuredClone(application);
  delete pkg.providerQualification;
  const inheritedScripts = { ...pkg.scripts };
  delete inheritedScripts['provider:qualify'];
  pkg.devDependencies = {
    ...pkg.devDependencies,
    eslint: '^10.8.0',
    'typescript-eslint': '^8.65.0',
  };
  pkg.scripts = {
    ...inheritedScripts,
    dev: 'node _managed/dev.mjs',
    'dev:fixture': 'node _managed/dev.mjs --data-mode fixture',
    start: 'node _managed/host/server.ts',
    build: 'node _managed/client-unit.mjs build',
    'build:fixture': 'node _managed/client-unit.mjs build:fixture',
    typecheck: 'node _managed/client-unit.mjs typecheck',
    lint: 'eslint',
    test: 'node _managed/client-unit.mjs test',
    'test:browser': 'playwright test --config _managed/playwright.config.ts',
    settings: 'openlup settings --app ./_managed/owned/settings-host.ts',
    'proof:fixture': 'node lifecycle.mjs proof fixture',
    'proof:postgres': 'node lifecycle.mjs proof postgres',
    'states:sheet': 'node --experimental-strip-types _managed/browser/states-sheet.ts',
    verify: 'npm run lint && node lifecycle.mjs verify',
    upgrade: 'node lifecycle.mjs upgrade',
  };
  await write('package.json', JSON.stringify(pkg, null, 2) + '\n');

  // 5. Materialize _managed/** and root wrappers through the same projection used by upgrades
  const rawManagedFiles = {};
  for (const path of ownership.managed) {
    const mapped = ownership.sourceMappings?.[path];
    const originPath = mapped && existsSync(resolve(source, mapped)) ? mapped : path;
    const origin = resolve(source, originPath);
    rawManagedFiles[path] = readManagedFile
      ? await readManagedFile(path, origin)
      : await readFile(origin, 'utf8');
  }
  const projected = projectToSkeletonSnapshot({ version: provenance.setVersion, files: rawManagedFiles });
  for (const [rel, content] of Object.entries(projected.files)) {
    const mode = rel === 'lifecycle' || rel === '_managed/lifecycle' ? 0o755 : 0o644;
    await write(rel, content, mode);
  }
  await write('.starter-origin.json', JSON.stringify({
    schemaVersion: 1,
    kind: provenance.kind,
    setVersion: provenance.setVersion,
    sourceRevision: provenance.sourceRevision,
    profile: 'skeleton',
    ...(provenance.parentOrigin ? { parentOrigin: provenance.parentOrigin } : {}),
  }, null, 2) + '\n');

  execFileSync('git', ['init', '--initial-branch=main'], { cwd: target, stdio: 'ignore' });
}
