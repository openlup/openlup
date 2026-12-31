import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { installationReport, refusal } from './installation/refusals.ts';

export const skeletonOwnedFiles = Object.freeze([
  'owned/store.config.ts',
  'owned/catalogue.ts',
  'owned/copy.ts',
  'owned/brief.ts',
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

const briefEntry = '@openlup/platform/lifecycle/contracts';
const briefImport = `import type { StoreBrief } from '${briefEntry}';`;
const legacyBriefImport = "import type { StoreBrief } from '@openlup/platform/lifecycle';";
const addressEntry = '@openlup/platform/marketing/read-contracts';
const addressImport = `import type { AcquisitionAddressReference } from '${addressEntry}';`;
const legacyAddressImport = "import type { AcquisitionAddressReference } from '@openlup/platform/marketing/contracts';";

// Only these ordered modules and static dependencies have a known projection.
// Keep binding order here beside the module order. A new edge requires checking
// the target export and initialization order before adding it to this list.
const ownedBundles = {
  'owned/store.config.ts': {
    'owned/renewal.config.ts': [
      "import type { RenewalConfig, SubscriptionCareConfig } from '../shared/renewal-config.ts';",
      "import { renewalNoticeCopy } from './renewal-copy.ts';",
      "import { market } from './market.config.ts';",
      "import { choice } from '../shared/policy.ts';",
    ],
    'owned/quote.config.ts': [
      "import type { QuoteConfiguration } from '../shared/quote-config.ts';",
    ],
    'owned/acquisition-addresses.ts': [
      addressImport,
      "import type { Localized } from '../shared/config.ts';",
    ],
    'owned/subscription-editing.ts': [
      "import { assertSubscriptionOffer, choices, type SubscriptionOffers } from '../shared/subscription-offer.ts';",
      "import type { Product } from '../shared/config.ts';",
      "import type { EditorProduct, SubscriptionEditorConfig } from '../shared/subscription-edit.ts';",
    ],
    'owned/brief-store.ts': [
      briefImport,
      "import type { StoreConfig } from '../shared/config.ts';",
      "import type { SubscriptionOffers } from '../shared/subscription-offer.ts';",
      "import { range, set } from '../shared/policy.ts';",
    ],
    'owned/store.config.ts': [
      "import { market } from './market.config.ts';",
      "import { quoteConfigurations } from './quote.config.ts';",
      "import { demoRenewalConfig } from './renewal.config.ts';",
      "import { demoRecoveryConfiguration } from '../shared/recovery-config.ts';",
      "import { starterPolicyRevision, type StoreConfig } from '../shared/config.ts';",
      "import type { SubscriptionOffers } from '../shared/subscription-offer.ts';",
      "import { choices, set, range, type Numbers } from '../shared/policy.ts';",
      "import { subscriptionEditing } from './subscription-editing.ts';",
      "import { brief, briefKey } from './brief.ts';",
      "import { storeFromBrief } from './brief-store.ts';",
      briefImport,
    ],
  },
  'owned/catalogue.ts': {
    'owned/catalogue.ts': [
      "import { createCatalogProductTypeRegistry, type CatalogPackInput, type CatalogProductTypeInput } from '@openlup/platform/catalog';",
    ],
  },
  // `./lifecycle up --brief` writes this file, so it stays separate.
  'owned/brief.ts': {
    'owned/brief.ts': [
      briefImport,
    ],
  },
  'owned/copy.ts': {
    'owned/market.config.ts': [
      "import type { Locale as PlatformLocale } from '@openlup/platform/communications/contracts';",
      "import { hasBrief } from './brief.ts';",
    ],
    'owned/copy.ts': [
      "import { hasBrief } from './brief.ts';",
      "import type { LocaleCopy } from '../shared/locales.ts';",
      "import type { CopyKey } from '../shared/copy-keys.ts';",
      "export type { CopyKey } from '../shared/copy-keys.ts';",
    ],
    'owned/editor-copy.ts': [
      "import type { Locale, LocaleCopy } from '../shared/locales.ts';",
      "import type { EditorCopyKey } from '../shared/copy-keys.ts';",
      "export type { EditorCopyKey };",
    ],
    'owned/quote-copy.ts': [
      "import type { LocaleCopy } from '../shared/locales.ts';",
      "import { quoteRefusalKeys, type QuoteCopyKey, type QuoteRefusalCode } from '../shared/copy-keys.ts';",
    ],
    'owned/renewal-copy.ts': [
      "import type { LocaleCopy } from '../shared/locales.ts';",
      "import type { RenewalNoticeText } from '../shared/renewal-config.ts';",
    ],
  },
  'owned/policies.ts': {
    'owned/acquisition-policy.ts': [
      "import type { PromotionRow } from '@openlup/core/promo';",
      "import { AcquisitionTermsError, type AcquisitionFinancialPolicy } from '@openlup/platform/pricing';",
    ],
    'owned/renewal-policy.ts': [
      "import type { createPostgresSubscriptionCommands, SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';",
    ],
    'owned/quote-shipping.ts': [
      "import { createQuoteShippingPromotions, type QuoteShippingPromotionsDeps } from '@openlup/platform/promotions';",
      "import type { CreateQuoteRequest } from '@openlup/platform/pricing';",
      "import type { StoreConfig } from '../shared/config.ts';",
    ],
    'owned/settings-host.ts': [
      "import type { Pool } from 'pg';",
      "import { z } from 'zod';",
      "import { readCheckoutRecoveryReminderObservation } from '@openlup/platform/commerce/server';",
      "import { bindInstalledSettings, type SettingsAppBindings, type SettingsFileEntry } from '@openlup/platform/operations/server';",
      "import { checkoutLinkPolicy, checkoutRecoverySchedule, checkoutWavePolicy, sandboxRecoveryPolicy } from './acquisition-policy.ts';",
      "import { assertConfig, isValidMarketTimeZone, resolvePolicyAuthority, starterPolicyRevision } from '../shared/config.ts';",
      "import { retryMaxAgeHours } from '../shared/renewal-config.ts';",
      "import { configurations, selectConfiguration } from './store.config.ts';",
    ],
  },
  'owned/payment-rail.ts': {
    'owned/payment-rail.ts': [
      "import { createPaymentProviderRegistry, createPostgresProviderPaymentRail, type PaymentProviderExecutor, type PostgresProviderPaymentRail } from '@openlup/platform/payments';",
      "import type { PaymentAdapter, PaymentProviderRegistry, PostgresPaymentTruthOptions } from '@openlup/platform/payments/contracts';",
      "import { validateRecipeCspManifest } from '@openlup/platform/recipe-guardrails';",
      "import type { OwnedPaymentElement, PaymentElementCspDirectives } from '../shared/payment-element.ts';",
    ],
  },
  'owned/adapters.ts': {
    'owned/email-transport.ts': [
      "import { createGuardedEmailTransport, createInMemoryEmailTransport, guardEmailTransport, type EmailEgressPolicy, type EmailTransport, type InMemoryEmailTransport } from '@openlup/platform/communications';",
    ],
    'owned/fulfillment-adapter.ts': [
      "import type { Pool, PoolClient } from 'pg';",
      "import { z } from 'zod';",
      "import { buildOutboxEnqueue } from '@openlup/outbox';",
      "import { createPostgresFulfillmentShipmentCommandPort } from '@openlup/platform/fulfillment/native';",
      "import { createFulfillmentProviderRegistry } from '@openlup/platform/fulfillment';",
      "import type { FulfillmentProviderAdapter, FulfillmentProviderRegistry } from '@openlup/platform/fulfillment/contracts';",
    ],
    'owned/invoice-provider.ts': [
      "import { createNativeUnsupportedInvoicePorts } from '@openlup/platform/invoicing';",
      "import type { InvoiceProviderPort } from '@openlup/platform/invoicing/contracts';",
    ],
    'owned/tax-adapter.ts': [
      "import type { TaxCalculationPortV1 } from '@openlup/platform/tax';",
    ],
    'owned/demo-seed.ts': [
      "import { deriveSubscriptionUnitPrice } from '@openlup/platform/pricing';",
      "import { assertConfig, starterPolicyRevision, type StoreConfig } from '../shared/config.ts';",
      "import { demoPriceValidFrom } from '../shared/quote-config.ts';",
      "import { demoIdentifier, editorDocuments, editorProducts } from '../host/editor-catalogue.ts';",
      "export { demoIdentifier } from '../host/editor-catalogue.ts';",
    ],
  },
  'owned/host-mount.ts': {
    'owned/host-mount.ts': [],
  },
};

const ownedShimTargets = {
  'store.config.ts': 'store.config.ts',
  'renewal.config.ts': 'store.config.ts',
  'quote.config.ts': 'store.config.ts',
  'acquisition-addresses.ts': 'store.config.ts',
  'subscription-editing.ts': 'store.config.ts',
  'brief-store.ts': 'store.config.ts',
  'brief.ts': 'brief.ts',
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

function portRequired(path, cause) {
  throw refusal('starter_skeleton_port_required', path, `Cannot consolidate ${path}.`, cause,
    'Keep the full application. For missing TypeScript run npm ci --include=dev. For custom code, scaffold a clean sibling and port the owned changes and dependencies together.',
    'Run node _managed/client-unit.mjs typecheck and verify the custom operations and checkout in the new application.');
}

function parseModule(ts, path, text) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function unsupported(node) {
    return node.kind === ts.SyntaxKind.ImportKeyword || ts.isImportTypeNode(node) ||
      ts.isImportEqualsDeclaration(node) || ts.isMetaProperty(node) || ts.isModuleDeclaration(node) ||
      (ts.isIdentifier(node) && node.text === 'require') || ts.forEachChild(node, unsupported);
  }
  if (source.parseDiagnostics.length || source.referencedFiles.length || source.typeReferenceDirectives.length ||
      source.libReferenceDirectives.length || ts.forEachChild(source, unsupported))
    portRequired(path, 'The scaffold needs valid TypeScript with static named imports.');
  return source;
}

function checkDeclarations(ts, source) {
  const names = new Map();
  const values = new Set();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement)) continue;
    const exported = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
    const declarations = ts.isVariableStatement(statement) ? statement.declarationList.declarations :
      ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings?.elements ?? [statement] : [statement];
    for (const declaration of declarations) {
      const name = declaration.name;
      if (!name || !ts.isIdentifier(name) || names.has(name.text) ||
          statement.modifiers?.some(modifier => [ts.SyntaxKind.DefaultKeyword, ts.SyntaxKind.DeclareKeyword].includes(modifier.kind)))
        portRequired(source.fileName, 'The bundle needs distinct top-level names and direct declarations.');
      names.set(name.text, declaration);
      if (exported && ((ts.isVariableDeclaration(declaration) && declaration.initializer) ||
          (ts.isFunctionDeclaration(declaration) && declaration.body))) values.add(name.text);
    }
  }
  return { values, names };
}

// Bind the projected file in isolation. Each body may reference top-level
// names only through its original declarations and checked imports.
function checkReferences(ts, projected, modules, origins) {
  const { names } = checkDeclarations(ts, projected);
  const options = { noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = path => path === projected.fileName ? projected : undefined;
  const checker = ts.createProgram([projected.fileName], options, host).getTypeChecker();
  const statements = projected.statements.filter(node => !ts.isImportDeclaration(node));
  if (statements.length !== origins.length)
    portRequired(projected.fileName, 'Consolidation would change the statement boundaries.');
  statements.forEach((statement, index) => {
    const path = origins[index];
    const local = modules.get(path).names;
    function visit(node) {
      if (ts.isIdentifier(node) && names.has(node.text) && !local.has(node.text)) {
        const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
          ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
        if (symbol?.declarations?.includes(names.get(node.text)))
          portRequired(path, `The reference to ${node.text} would bind to another module's declaration in ${projected.fileName}.`);
      }
      ts.forEachChild(node, visit);
    }
    visit(statement);
  });
}

function splitImportsAndBody(ts, source, bundle, modules, managed) {
  const path = source.fileName;
  const imports = [];
  const edits = [];
  const edges = ownedBundles[bundle][path];
  let edge = 0;
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) && !ts.isExportDeclaration(node)) continue;
    const statement = node.getText(source).replace(/\s+/gu, ' ').replace(/, \}/gu, ' }');
    const expected = edges[edge++];
    // Upgrades retain owned imports. Merge the old type into the current entry
    // only where this exact binding already belongs in the template.
    const retainedEntry = expected === briefImport && statement === legacyBriefImport ? briefEntry
      : expected === addressImport && statement === legacyAddressImport ? addressEntry : undefined;
    if (statement !== expected && !retainedEntry)
      portRequired(path, 'A dependency, binding or import order differs from the template.');
    if (!node.moduleSpecifier) continue;
    const spec = node.moduleSpecifier.text;
    const rewritten = retainedEntry ?? rewriteSpecifier(spec, bundle);
    if (spec.startsWith('./')) {
      const target = modules.get('owned/' + spec.slice(2));
      if (!target || !node.importClause.namedBindings.elements.every(item => !item.propertyName && target.values.has(item.name.text)))
        portRequired(path, 'An owned import has no matching direct export.');
      if (rewritten === null ? target.bundle !== bundle || target.index >= modules.get(path).index :
          target.bundle !== 'owned/' + rewritten.slice(2))
        portRequired(path, 'An import would change its target or read a later declaration.');
    } else if (spec.startsWith('../') && (!managed.has(spec.slice(3)) || rewritten === spec)) {
      portRequired(path, 'The managed dependency is absent from the skeleton.');
    }
    if (ts.isExportDeclaration(node)) {
      edits.push([node.moduleSpecifier.getStart(source), node.moduleSpecifier.end, `'${rewritten}'`]);
    } else {
      if (rewritten !== null) imports.push({ spec: rewritten, clause: node.importClause, path });
      edits.push([node.getStart(source), node.end, '']);
    }
  }
  if (edge !== edges.length) portRequired(path, 'The template requires a missing dependency.');
  if (path === 'owned/editor-copy.ts') {
    // Keep the two localized dictionaries distinct from the main copy module.
    const local = modules.get(path).names;
    function rename(node) {
      if (ts.isIdentifier(node) && ['editorEn', 'editorPl'].includes(node.text))
        portRequired(path, 'The editor dictionary names are reserved by the skeleton.');
      if (ts.isIdentifier(node) && ['en', 'pl'].includes(node.text)) {
        const renamed = node.text === 'en' ? 'editorEn' : 'editorPl';
        if (!local.has(node.text)) portRequired(path, 'The editor dictionary needs a local declaration.');
        local.set(renamed, local.get(node.text));
        const shorthand = ts.isShorthandPropertyAssignment(node.parent);
        if (!shorthand && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node))
          portRequired(path, 'The editor dictionaries have a custom reference.');
        const space = source.text[node.getStart(source) - 1] === ',' ? ' ' : '';
        edits.push([node.getStart(source), node.end, shorthand ? space + node.text + ': ' + renamed : renamed]);
      }
      ts.forEachChild(node, rename);
    }
    rename(source);
  }
  let body = source.text;
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) body = body.slice(0, start) + text + body.slice(end);
  return { imports, body: body.trim() };
}

function mergeImports(statements) {
  const byModule = new Map();
  for (const { spec, clause, path } of statements) {
    const entry = byModule.get(spec) ?? { values: new Set(), types: new Set() };
    for (const binding of clause.namedBindings.elements) {
      // subscription-offer re-exports this binding from policy, imported by store.config.
      if (path === 'owned/subscription-editing.ts' && binding.name.text === 'choices') continue;
      const name = binding.propertyName ? binding.propertyName.text + ' as ' + binding.name.text : binding.name.text;
      if (clause.isTypeOnly || binding.isTypeOnly) entry.types.add(name);
      else entry.values.add(name);
    }
    byModule.set(spec, entry);
  }
  const lines = [];
  for (const [key, entry] of byModule) {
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

// The settings commands print file names. An older settings file has no such map and stays as it is.
function nameMergedFiles(body) {
  const merged = Object.entries(ownedBundles).flatMap(([bundle, paths]) =>
    Object.keys(paths).filter(path => path !== bundle).map(path => `  '${path}': '${bundle}',\n`));
  return body.replace('const mergedFiles: Record<string, string> = {};', `const mergedFiles: Record<string, string> = {\n${merged.join('')}};`);
}

async function projectOwned(source, ownership) {
  const entries = await readdir(join(source, 'owned'), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') portRequired('owned/', 'A full starter directory is required.');
    throw error;
  });
  const files = new Set(entries.map(entry => 'owned/' + entry.name));
  for (const entry of entries) {
    const path = 'owned/' + entry.name;
    if (!entry.isFile() || !ownership.owned.includes(path))
      portRequired(path, 'Extra files, directories and owned clients are not copied automatically.');
  }
  async function read(path) {
    if (!files.has(path)) portRequired(path, 'The full starter is missing an owned module.');
    return readFile(join(source, path), 'utf8');
  }
  const contracts = await read('owned/operation-types.ts');
  if (!/^export\s*\{\s*\}\s*;?$/u.test(contracts.replace(/^\s*\/\*[\s\S]*?\*\//u, '').trim()))
    portRequired('owned/operation-types.ts', 'Move the operation contracts and their host mount together.');
  const ts = await import('typescript').then(module => module.default, () => undefined);
  if (!ts) portRequired('package.json', 'TypeScript is required to verify the owned modules.');
  const modules = new Map();
  for (const [bundle, paths] of Object.entries(ownedBundles)) {
    for (const path of Object.keys(paths)) {
      const ast = parseModule(ts, path, await read(path));
      modules.set(path, { bundle, index: modules.size, ast, ...checkDeclarations(ts, ast) });
    }
  }
  const managed = new Set(ownership.managed.filter(isSkeletonManagedSourcePath));
  const bundles = new Map();
  for (const [bundle, paths] of Object.entries(ownedBundles)) {
    const allImports = [];
    const bodies = [];
    const origins = [];
    for (const path of Object.keys(paths)) {
      const { ast } = modules.get(path);
      const { imports, body } = splitImportsAndBody(ts, ast, bundle, modules, managed);
      for (const node of ast.statements) if (!ts.isImportDeclaration(node)) origins.push(path);
      allImports.push(...imports);
      if (body) bodies.push(`// --- ${path} ---\n${path === 'owned/settings-host.ts' ? nameMergedFiles(body) : body}`);
    }
    const header = mergeImports(allImports);
    const text = `${header ? `${header}\n\n` : ''}${bodies.join('\n\n')}\n`;
    checkReferences(ts, parseModule(ts, bundle, text), modules, origins);
    bundles.set(bundle, text);
  }
  return bundles;
}

export async function prepareSkeleton(source) {
  const ownership = JSON.parse(await readFile(resolve(source, 'ownership.json'), 'utf8'));
  try {
    const bundles = await projectOwned(source, ownership);
    return { extractSkeleton: options => writeSkeleton(source, ownership, bundles, options) };
  } catch (error) {
    if (error.code !== 'starter_skeleton_port_required') throw error;
    return { portRefusal: installationReport(error) };
  }
}

function legacySkeletonAgentRulesBlock() {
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

function isLegacySkeletonSnapshot(snapshot) {
  const source = snapshot.files?.['skeleton-extract.mjs'];
  return typeof source === 'string' &&
    source.includes('function skeletonAgentRulesBlock()') &&
    !source.includes('function legacySkeletonAgentRulesBlock()');
}

export function skeletonAgentRulesBlock() {
  return [
    '<!-- BEGIN:openlup-agent-rules -->',
    '## OpenLup rules',
    '',
    'This application installs OpenLup packages (`@openlup/*`) from npm. If',
    '`packages/core/` is a workspace of this repository, you are in the OpenLup',
    'monorepo instead, and this file does not apply there.',
    '',
    '- **Read the installed guide first.** Read `node_modules/@openlup/core/docs/guide/README.md` before relying on memory: it ships with the installed version and lists the pages for that version. Use `node_modules/@openlup/core/docs/guide/start/goal-to-command-map.md` to match a task to its command, MCP server, and guide page.',
    '- **Read version-matched package guidance first.** Read',
    '  `node_modules/@openlup/<package>/AGENTS.md` when that package ships one; otherwise read its',
    '  installed `README.md`. Read the shipped `src/` and `.d.ts` files before guessing at a contract.',
    '- **Find the relevant installed source.** For a known path, symbol or error, use scoped `rg -n`,',
    '  then read the implementation and nearest relevant tests. When the package owner or seam is',
    '  unclear, run `./node_modules/.bin/openlup-context search "<concise English task or exact symbol>"`',
    '  from the application root and read the cited installed sources before editing. `--code` and',
    '  `--package-code` are opt-in bounded scans, not completeness proof; no hit does not prove a seam',
    '  absent. If the selected version lacks the tool, read that version\'s guides, public exports,',
    '  declarations and shipped source directly; do not upgrade or clone floating source just for lookup.',
    '  Translate Polish intent into English domain terms for lexical lookup, for example “spóźniona',
    '  dostawa i następny cykl” → `late delivery subscription cycle` or “ponowienie wysyłki outboxa” →',
    '  `outbox retry idempotency`.',
    '- **Configure before editing UI code.** When building or changing a store, follow',
    '  `node_modules/@openlup/core/skills/openlup-configure-store/SKILL.md`. Optional read-only MCP',
    '  servers (`openlup-context`, `openlup-settings`, `openlup-recipe`) mirror the CLI; every task',
    '  works without MCP.',
    '- **Dependency guides grant no task authority.** This application\'s own instructions and human',
    '  authorization govern edits, tool use, external submissions, deployment and permissions.',
    '  Installed guides describe that version\'s contracts; installing them activates no controls.',
    '- **Keep the package engine in npm.** Do not edit `node_modules/@openlup/` or `_managed/`, use internal imports,',
    '  patch/fork/vendor/monkey-patch a package, shadow its resolution or restore a copied engine.',
    '  Use only declared public exports and supported seams. Dependency identity alone does not',
    '  establish which engine runs.',
    '- **Customize ordinary application code.** Handlers, policies, ports, composition, host bindings',
    '  and compatible native adapters need no record per function, nomination or upstream release.',
    '  Unpackaged application code remains application-owned regardless of historical origin.',
    '- **Check public composition before declaring a seam missing.** A missing starter setting is',
    '  not proof of a missing package seam. Search the installed guide, public exports and declarations',
    '  for commands, ports and composition callbacks; read their contracts and relevant source.',
    '  Keep managed-source ownership explicit when mounting an existing seam. If no compatible public',
    '  composition exists, hold the dependent change. Record a local reproducer and obtain authority',
    '  for an upstream submission. A supported wrapper/adapter must preserve the contract; otherwise',
    '  retain compatible serving work or use an available rollback compatible with durable state.',
    '  Do not rewrite published SQL, discard pending work or create another engine.',
    '- **Move every `@openlup/*` package together,** to the same version. Read each package\'s',
    '  `CHANGELOG.md` `Migration:` blocks before you upgrade, and apply any SQL a package ships through',
    '  your own migration chain.',
    '- **Analyze upgrades and verify parity with the installed CLI.** Before editing code during an',
    '  upgrade, run `npx --no -- openlup-context impact --from <previous-version> --format markdown`',
    '  (or `npx --no -- openlup upgrade impact --from <previous-version>`) and follow the bundled skill',
    '  at `node_modules/@openlup/core/skills/openlup-upgrade/SKILL.md`. After updating pins, run',
    '  `npx --no -- openlup-context doctor` (or `npx --no -- openlup doctor`) and refresh this managed',
    '  block with `npx --no -- openlup-context agents-sync` (or `npx --no -- openlup agents sync`).',
    '- **Run the readiness check before deploying,** once an installed package provides it. It names',
    '  every unwired port, unhandled event or missing schema object.',
    '- **Compare actual bindings at first adoption and upgrade.** Include current producer/schema/',
    '  policy drift outside extracted files, selected artifact provenance/integrity, pending work,',
    '  fencing and durable effects. Refresh identities and admission; API equality alone is not proof.',
    '- **Keep explicitly nominated extensions visible.** Use a stable source-local case ID, real',
    '  adopted anchor, intended destination and behavioral witness; an absent destination creates no',
    '  dependency. Reconcile before/after cases, including moved/deleted and disabled bindings, at a',
    '  relevant adoption. Record `full`, `partial`, `retained` or `hold` in existing adoption evidence;',
    '  preserve distinct native effects and unfinished obligations. Reference unaffected dispositions',
    '  after checking binding, capability, behavior/SQL, shared-kernel and dependency impact.',
    '- **Review marker removals on ordinary changes too.** Even without a pin change, move an open',
    '  case\'s same-ID marker to its surviving binding or settle it with evidence in that change.',
    '  Merged upstream code does not by itself authorize deletion. The selected public adopter kit',
    '  explains the comment convention and dispositions; it installs no automatic semantic detector.',
    '- **OpenLup\'s contributor process is not yours.** Its worktrees, sign-off, native review and',
    '  release authority apply only inside the OpenLup monorepo.',
    '- **Your brand, copy, catalogue, local policy and provider choices** live in this application,',
    '  never in an installed package.',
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
    '| `owned/brief.ts` | Merchant | The store brief; `./lifecycle up --brief <file>` writes it |',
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
    '- `owned/`: 9 consolidated merchant files (`owned/store.config.ts`, `owned/catalogue.ts`, `owned/copy.ts`, `owned/brief.ts`, `owned/policies.ts`, `owned/payment-rail.ts`, `owned/adapters.ts`, `owned/host-mount.ts`, `owned/storefront-proof.json`).',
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
      .replaceAll('"host/entrypoint.ts"', '"_managed/host/entrypoint.ts"')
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

/** The same seams under the skeleton's paths. `starterFile` keeps the path that recipes name. */
function skeletonProviderSeams({ host, called, refused }) {
  const file = path => `owned/${ownedShimTargets[path.slice('owned/'.length)]}`;
  const project = seam => ({ ...seam, file: file(seam.file), starterFile: seam.file,
    ...(seam.host ? { host: mapManagedPathToSkeleton(seam.host) } : {}),
    ...(seam.instead ? { instead: { ...seam.instead, file: file(seam.instead.file) } } : {}) });
  return { host: mapManagedPathToSkeleton(host), called: called.map(project), refused: refused.map(project) };
}

export function projectToSkeletonSnapshot(snapshot) {
  const projected = {};
  for (const [path, content] of Object.entries(snapshot.files)) {
    if (!isSkeletonManagedSourcePath(path)) continue;
    const dest = mapManagedPathToSkeleton(path);
    projected[dest] = skeletonManagedContent(path, content);
  }
  for (const [shim, target] of Object.entries(ownedShimTargets)) {
    // An upgraded skeleton has no brief file, and no managed module imports it.
    if (shim === 'brief.ts') continue;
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
  const optionalRootOwned = (rawOwnership.owned ?? []).filter(item => item === '.mcp.json');
  const managedPaths = [...Object.keys(projected), 'ownership.json'].sort();
  projected['ownership.json'] = JSON.stringify({
    schemaVersion: 1,
    profile: 'skeleton',
    ownedClient: { directory: 'owned/client/', upgrade: 'preserve' },
    ownedPrefixes: ['owned/', 'public/media/'],
    managedRegions: ['AGENTS.md'],
    owned: [...skeletonOwnedFiles, 'AGENTS.md', 'package.json', ...optionalRootOwned, ...mediaFiles],
    managed: managedPaths,
    ...(rawOwnership.providerSeams ? { providerSeams: skeletonProviderSeams(rawOwnership.providerSeams) } : {}),
    generated: rawOwnership.generated ?? [],
  }, null, 2) + '\n';
  const projectedAgentsRegion = snapshot.regions
    ? (isLegacySkeletonSnapshot(snapshot)
      ? legacySkeletonAgentRulesBlock()
      : (snapshot.regions['AGENTS.md'] ?? skeletonAgentRulesBlock()))
    : undefined;
  return {
    ...snapshot,
    files: projected,
    ...(snapshot.regions ? { regions: { ...snapshot.regions, 'AGENTS.md': projectedAgentsRegion } } : {}),
  };
}

async function writeSkeleton(source, ownership, bundles, { target, provenance, application, readManagedFile }) {
  const templateManifest = JSON.parse(await readFile(resolve(source, 'templates/owned-client/manifest.json'), 'utf8'));
  const write = async (rel, content, mode = 0o644) => {
    const dest = resolve(target, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, content);
    await chmod(dest, mode);
  };

  // 1. Write the 9 consolidated merchant files under owned/
  for (const [path, content] of bundles) await write(path, content);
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

  // 3. Write skeleton-specific AGENTS.md, optional .mcp.json, and copy public/media/*
  await write('AGENTS.md', skeletonAgentsMd());
  if (ownership.owned.includes('.mcp.json') && existsSync(resolve(source, '.mcp.json'))) {
    await copyFile(resolve(source, '.mcp.json'), resolve(target, '.mcp.json'));
  }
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
    start: 'node _managed/host/server.ts --worker',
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
