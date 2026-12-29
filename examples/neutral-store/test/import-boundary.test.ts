import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep, extname, posix } from 'node:path';
import { env as processEnv } from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { browserAssetExtension, browserModuleExtension, browserModuleExtensions, forbiddenManagedPlatformEntry, isInspectableImportMeta,
  ownedClientExcludedDirectories, ownedClientImportViolations } from './owned-client-imports.ts';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const nativeComposition = resolve(root, 'host/native-composition.ts');
const ownedRail = '../owned/payment-rail.ts';
const ownedFulfillment = '../owned/fulfillment-adapter.ts';
const ownedEmail = '../owned/email-transport.ts';
const ownedInvoice = '../owned/invoice-provider.ts';
const ownedTax = '../owned/tax-adapter.ts';
const ownedBrief = '../owned/brief.ts';
const storeOperations = resolve(root, 'host/store-operations.ts');
const ownedMount = '../owned/host-mount.ts';
const optionalOwnedImports = new Map<string, readonly { name: string; specifier: string; declaration?: string }[]>([
  [nativeComposition, [
    { name: 'ownedRail', specifier: ownedRail },
    { name: 'ownedFulfillment', specifier: ownedFulfillment },
    { name: 'ownedEmail', specifier: ownedEmail },
    { name: 'ownedInvoice', specifier: ownedInvoice },
    { name: 'ownedTax', specifier: ownedTax },
    { name: 'ownedBrief', specifier: ownedBrief, declaration: 'const ownedBrief = briefFile ?? defaultOwnedBrief();' },
  ]],
  [storeOperations, [{ name: 'ownedMount', specifier: ownedMount }]],
  [resolve(root, 'host/server.ts'), [{ name: 'ssrEntry', specifier: '../owned/client/dist-server/entry-server.js' }]],
  [resolve(root, 'host/worker.ts'), [{ name: 'ownedInvoice', specifier: ownedInvoice }]],
]);
const { ownedClient } = JSON.parse(readFileSync(resolve(root, 'ownership.json'), 'utf8')) as { ownedClient: { directory: string } };
const ownedClientDirectory = resolve(root, ownedClient.directory);

function ignoredOwnedClientDirectory(name: string): boolean {
  return name.startsWith('.') || ownedClientExcludedDirectories.includes(name);
}

const checkImports = 'Run `npm test -- test/import-boundary.test.ts` from the starter root.';
const typescriptExtension: Readonly<Record<string, string | undefined>> = { '.js': '.ts', '.jsx': '.tsx', '.mjs': '.mts', '.cjs': '.cts' };

function importFinding(code: string, observed: string, cause: string, fix: string): string {
  return `${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${checkImports}`;
}

function unsupportedSource(file: string): string {
  return importFinding('starter_client_source_unsupported', file, 'The checker cannot inspect imports in this browser source format.',
    'Use JavaScript or TypeScript browser modules and use amounts returned by the host.');
}

function* htmlScriptPaths(file: string, source: string): Iterable<string> {
  const tags = /<!--[\s\S]*?(?:-->|$)|(<script\b(?:[^"'<>]|"[^"]*"|'[^']*')*>)[\s\S]*?(?:<\/script\b[^>]*>|$)/giu;
  const attributes = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gu;
  for (const tag of source.matchAll(tags)) {
    const open = tag[1];
    if (!open) continue;
    const tagAttrs = [...open.slice(7, -1).matchAll(attributes)];
    const src = tagAttrs.find(([, key]) => key?.toLowerCase() === 'src');
    const path = (src?.[2] ?? src?.[3] ?? src?.[4] ?? '').trim().split(/[?#]/u, 1)[0]!;
    if (path === '') {
      const typeAttr = tagAttrs.find(([, key]) => key?.toLowerCase() === 'type');
      const mime = (typeAttr?.[2] ?? typeAttr?.[3] ?? typeAttr?.[4] ?? '').trim().toLowerCase();
      if (mime === 'application/json' || mime === 'application/ld+json') continue;
      throw new Error(importFinding('starter_client_inline_script', file, 'The source HTML contains an inline script.',
        'Move it to a JavaScript or TypeScript file and load it with a src attribute.'));
    }
    yield path;
  }
}

function inspectOwnedHtml(file: string, source: string, unit: string, files: ReadonlyMap<string, string>): string[] {
  try {
    return [...htmlScriptPaths(file, source)].flatMap(path => {
      const target = posix.normalize(posix.join(path.startsWith('/') ? unit : posix.dirname(file), path.replace(/^\/+/, '')));
      if (files.has(target) && browserModuleExtension.test(target) && !/\.(?:test|spec|config)\.[^.]+$/u.test(target)) return [];
      return [importFinding('starter_client_source_unsupported', `${file} imports ${path}`,
        'The script source is outside the checked browser modules.',
        'Use a local JavaScript or TypeScript entry in the unit outside test and build tooling.')];
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return [error.message];
  }
}

async function ownedClientFindings(applicationRoot: string, directory: string): Promise<string[]> {
  const unit = relative(applicationRoot, directory).split(sep).join('/');
  const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!stat) return [];
  if (!stat.isDirectory()) return [unsupportedSource(unit)];
  const files = new Map<string, string>();
  const unsupported: string[] = [];
  async function collect(folder: string): Promise<void> {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const path = resolve(folder, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredOwnedClientDirectory(entry.name)) await collect(path);
      } else {
        const file = relative(applicationRoot, path).split(sep).join('/');
        if (!entry.isFile()) unsupported.push(unsupportedSource(file));
        else {
          const inspect = browserModuleExtension.test(file) || /\.html?$/iu.test(file);
          files.set(file, inspect ? await readFile(path, 'utf8') : '');
        }
      }
    }
  }
  await collect(directory);
  const findings = [...files].flatMap(([file, source]) => {
    if (/\.html?$/iu.test(file)) return inspectOwnedHtml(file, source, unit, files);
    if (browserModuleExtension.test(file)) {
      return ownedClientImportViolations(file, source, path => files.has(path)).map(({ message }) => `${file}: ${message}`);
    }
    if (browserAssetExtension.test(file) || /\.md$/iu.test(file) || /(?:^|\/)(?:LICENSE|\.gitignore|\.npmrc|\.env(?:\.[\w.-]+)?)$/u.test(file)) return [];
    return [unsupportedSource(file)];
  });
  return [...unsupported, ...findings];
}

test('owned client files stay within the browser import surface', async () => {
  assert.equal((await ownedClientFindings(root, ownedClientDirectory)).join('\n'), '');
});

test('owned client accepts an extensionless import of a dotted module basename', async () => {
  const target = await mkdtemp(join(tmpdir(), 'starter-client-dotted-import-'));
  try {
    const directory = resolve(target, 'owned/client');
    const source = resolve(directory, 'src/main.ts');
    const module = resolve(directory, 'src/button.styles.ts');
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, "import './button.styles';");
    await writeFile(module, 'export {};');
    assert.equal(ts.resolveModuleName('./button.styles', source, { moduleResolution: ts.ModuleResolutionKind.Bundler },
      ts.sys).resolvedModule?.resolvedFileName, module);
    assert.deepEqual(await ownedClientFindings(target, directory), []);
    await writeFile(resolve(directory, 'src/button.styles'), '<component />');
    assert.match((await ownedClientFindings(target, directory)).join('\n'), /starter_owned_client_import_forbidden/u);
  } finally {
    await rm(target, { recursive: true });
  }
});

test('owned client import scan skips dependency and build directories but checks source', async () => {
  const target = await mkdtemp(join(tmpdir(), 'starter-client-imports-'));
  try {
    const directory = resolve(target, 'owned/client');
    const forbidden = "import '@openlup/platform/storefront/testing';";
    for (const folder of ['node_modules/x', 'src/dist', 'build', 'out', 'coverage', '.vite', 'src/.cache']) {
      await mkdir(join(directory, folder), { recursive: true });
      await writeFile(join(directory, folder, 'index.js'), forbidden);
    }
    assert.deepEqual(await ownedClientFindings(target, directory), []);
    await writeFile(join(directory, 'src/index.js'), forbidden);
    const findings = await ownedClientFindings(target, directory);
    assert.equal(findings.length, 1);
    assert.match(findings[0]!, /^owned\/client\/src\/index\.js: starter_owned_client_import_forbidden/u);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('owned source refuses framework components and inline module entry points', async () => {
  const target = await mkdtemp(join(tmpdir(), 'starter-client-imports-'));
  const directory = resolve(target, 'owned/client');
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'main.ts'), "import './Offer';");
    await writeFile(join(directory, 'Offer.vue'), "<script>import { evaluateOffer } from '../../shared/offer.ts';</script>");
    await writeFile(join(directory, 'index.html'), `<script type="module">import './Offer.svelte';</script>`);
    await writeFile(join(directory, 'Offer.svelte'), '<p>Offer</p>');
    await writeFile(join(directory, 'icon.svg'), '<svg></svg>');
    const findings = (await ownedClientFindings(target, directory)).join('\n');
    for (const file of ['Offer.vue', 'Offer.svelte', 'index.html']) {
      assert.match(findings, new RegExp(`Observed: .*owned/client/${file}.*\nCause: .+\nFix: .+\nRecheck: .+`, 'u'));
    }
    assert.doesNotMatch(findings, /icon\.svg/u);
  } finally { await rm(target, { recursive: true, force: true }); }
});

test('owned client import diagnostics name the forbidden import and allowed alternatives', () => {
  const file = 'owned/client/src/index.ts';
  const inspect = (source: string) => ownedClientImportViolations(file, source).map(({ message }) => message);
  assert.deepEqual(inspect(`
    import { parseCart as parse, validateCart, validateCheckoutCart, type Cart } from '../../../shared/offer.ts';
    import type { OfferEstimate, OfferQuote } from '../../../shared/offer.ts';
    import { act } from '../../../shared/transport.ts';
    import { isOperationValue, type OperationInput } from '../../../shared/operation-types.ts';
    import { createBrowserCart } from '../../../shared/cart-draft.ts';
    import { parseSelectionEntry } from '@starter/shared/selection-entry';
    import { routes } from '../../../shared/routes.ts';
    import type { StoreConfig as Config } from '@starter/shared/config';
    import type { Locale, LocaleMarket } from '../../../shared/locales.ts';
    export type { Locale as StoreLocale } from '@starter/shared/locales';
    import type { Operation } from '../../../shared/api.ts';
    import { createCheckoutBindings } from '../../../shared/storefront-bindings.ts';
    import { copy } from '../../copy.ts';
    import { selectConfiguration } from '../../store.config.ts';
    import { storefrontAnchor } from '@openlup/platform/storefront';
    export { createCheckoutQuoteSchemas as checkoutSchemas, type OmsOrderDetail } from '@openlup/platform/commerce';
    import type { CanonicalOrderMoney } from '@openlup/platform/commerce';
    import { createAnalyticsDataLayer, type AnalyticsEventMap } from '@openlup/platform/marketing';
    import type Marketing = require('@openlup/platform/marketing');
    import * as contracts from '@openlup/platform/pricing/contracts';
    export { taxCoverageV1Schema, type TaxQuoteRequestV1 } from '@openlup/platform/tax/contracts';
    import { acquisitionCapabilitySchema, acquisitionTermsExpectationSchema, acquisitionTermsSchema,
      createCommerceQuotePrimitives, resolvedAcquisitionTermsSchema, shippingTermsSchema } from '@openlup/platform/pricing/browser';
    import type { deriveSubscriptionUnitPrice } from '@openlup/platform/pricing/browser';
    type ShippingSchema = typeof import('@openlup/platform/pricing/browser').shippingTermsSchema;
    import { createApp } from 'vue';
    import './styles.css';
  `), []);
  for (const [source, subject] of [
    ["import '../../../client/forms.ts';", 'client/forms.ts'],
    ["export * from '../../../host/bindings.ts';", 'host/bindings.ts'],
    ["import { evaluateOffer as parseCart } from '../../../shared/offer.ts';", 'evaluateOffer'],
    ["import { selectionEntryPath as parseSelectionEntry } from '@starter/shared/selection-entry';", 'selectionEntryPath'],
    ["import * as selection from '@starter/shared/selection-entry';", 'selection-entry'],
    ["require('../../../shared/offer-estimate.ts');", 'offer-estimate.ts'],
    ["import { deriveSubscriptionUnitPrice } from '@openlup/platform/pricing/browser';", 'deriveSubscriptionUnitPrice'],
    ["import { resolveThresholdShipping as shippingTermsSchema } from '@openlup/platform/pricing/browser';", 'resolveThresholdShipping'],
    ["export { summarizeThresholdShipping } from '@openlup/platform/pricing/browser';", 'summarizeThresholdShipping'],
    ["const pricing = import('@openlup/platform/pricing/browser');", 'pricing/browser'],
    ["export * from '@openlup/platform/commerce';", 'commerce'],
    ["import { baseOrder as orderStatusSchema } from '@openlup/platform/commerce';", 'baseOrder'],
    ["export { buildOmsOrderRowCore } from '@openlup/platform/commerce';", 'buildOmsOrderRowCore'],
    ["import { buildOmsOrderListResponse } from '@openlup/platform/commerce';", 'buildOmsOrderListResponse'],
    ["import { deriveOrderMoney } from '@openlup/platform/commerce';", 'deriveOrderMoney'],
    ["import { deriveOmsOrderMoney } from '@openlup/platform/commerce';", 'deriveOmsOrderMoney'],
    ["import { mapOmsOrderLine } from '@openlup/platform/commerce';", 'mapOmsOrderLine'],
    ["import { pricingSummaryForOrder } from '@openlup/platform/commerce';", 'pricingSummaryForOrder'],
    ["import { summarizeOmsListTotals } from '@openlup/platform/commerce';", 'summarizeOmsListTotals'],
    ["import { projectPaidPurchase as createAnalyticsDataLayer } from '@openlup/platform/marketing';", 'projectPaidPurchase'],
    ["import { futureExport } from '@openlup/platform/marketing';", 'futureExport'],
    ["import * as marketing from '@openlup/platform/marketing';", 'marketing'],
    ["require('@openlup/platform/marketing');", 'marketing'],
    ["import { taxQuoteRequestV1Schema } from '@openlup/platform/tax/contracts';", 'taxQuoteRequestV1Schema'],
    ["import { taxFiscalValidityRequestV1Schema } from '@openlup/platform/tax/contracts';", 'taxFiscalValidityRequestV1Schema'],
    ["import { taxReverseRequestV1Schema } from '@openlup/platform/tax/contracts';", 'taxReverseRequestV1Schema'],
    ["import '@openlup/platform/unknown/contracts';", 'unknown/contracts'],
    ["import '@OpenLup/platform/commerce';", '@OpenLup/platform/commerce'],
    ["const load = () => import('../../../shared/offer.ts');", 'shared/offer.ts'],
    ["import * as offer from '../../../shared/offer.ts';", 'shared/offer.ts'],
    ["import type { X } from '@openlup/platform/storefront/testing';", 'storefront/testing'],
    ["import { assertConfig } from '@starter/shared/config';", 'StoreConfig'],
    ["import type { PurchaseMode as StoreConfig } from '@starter/shared/config';", 'StoreConfig'],
    ["import { type StoreConfig } from '@starter/shared/config';", 'StoreConfig'],
    ["import type * as config from '@starter/shared/config';", 'StoreConfig'],
    ["export { type Locale } from '../../../shared/locales.ts';", 'Locale'],
    ["import { supportedLocales } from '../../../shared/locales.ts';", 'Locale'],
  ] as const) {
    const messages = inspect(source);
    assert.equal(messages.length, 1, source);
    assert.ok(messages[0]?.includes(subject), messages.join('\n'));
    assert.match(messages[0]!, /^starter_owned_client_import_forbidden\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+$/u);
    assert.match(messages[0]!, /Allowed: .*shared\/transport.*shared\/offer \(parseCart, validateCart, validateCheckoutCart and named types\)/u);
  }
});

test('owned client tooling can load Node and proof utilities outside the browser import surface', () => {
  const imports = [
    "import { fileURLToPath } from 'node:url';",
    "import { test } from 'node:test';",
    "import '@openlup/platform/storefront/testing';",
    "import '@openlup/platform/lifecycle';",
    'const load = (name) => import(name);',
  ];
  for (const file of ['playwright.config.js', 'vite.config.ts', 'test/cart.test.mjs', 'browser/store.spec.ts']) {
    assert.deepEqual(ownedClientImportViolations(`owned/client/${file}`, imports.join('\n')), [], file);
  }
  assert.equal(ownedClientImportViolations('owned/client/test/helper.ts', imports.join('\n')).length, imports.length);
  for (const target of ['../playwright.config.js', './cart.test', './store.spec.ts?raw']) {
    const findings = ownedClientImportViolations('owned/client/src/index.tsx', `import '${target}';`);
    assert.match(findings[0]?.message ?? '', /Keep test, spec and config modules out of browser imports/u);
  }
});

test('starter test discovery leaves the owned client and recipe suites to their own runners', async () => {
  const target = await mkdtemp(resolve(tmpdir(), 'openlup-client-discovery-'));
  try {
    await copyFile(resolve(root, 'client-unit.mjs'), resolve(target, 'client-unit.mjs'));
    await mkdir(resolve(target, 'owned/client/test'), { recursive: true });
    await writeFile(resolve(target, 'owned/client/test/client.test.mjs'), 'throw new Error("Owned client test ran");');
    // Recipe suites use Vitest and run through `openlup recipe verify`.
    await mkdir(resolve(target, 'owned/adapters/shipping/acme/tests'), { recursive: true });
    await writeFile(resolve(target, 'owned/adapters/shipping/acme/tests/conformance.test.mjs'), 'throw new Error("Recipe test ran");');
    await mkdir(resolve(target, 'test'));
    await writeFile(resolve(target, 'test/managed.test.mjs'), "import { test } from 'node:test'; test('managed witness', () => {});");
    const env = { ...processEnv };
    delete env.NODE_TEST_CONTEXT;
    const discover = (...args: string[]) => spawnSync(process.execPath, ['client-unit.mjs', 'test', ...args], { cwd: target, encoding: 'utf8', env });
    for (const options of [[], ['--test-name-pattern=witness']]) {
      const run = discover(...options);
      assert.equal(run.status, 0, run.stderr + run.stdout);
      assert.match(run.stdout, /managed witness/u);
    }
    await rm(resolve(target, 'test'), { recursive: true });
    // An option that Node would refuse shows that Node does not start.
    for (const options of [[], ['--test-name-pattern=witness'], ['--no-such-option']]) {
      const empty = discover(...options);
      assert.equal(empty.status, 0, empty.stderr + empty.stdout);
      assert.match(empty.stdout, /No application tests found/u);
    }
  } finally { await rm(target, { recursive: true, force: true }); }
});

test('the starter type-check covers recipe source but not recipe suites', async () => {
  const target = await mkdtemp(resolve(tmpdir(), 'openlup-recipe-typecheck-'));
  try {
    const recipe = resolve(target, 'owned/adapters/shipping/acme');
    for (const file of ['server/index.ts', 'tests/conformance.test.ts']) {
      await mkdir(dirname(resolve(recipe, file)), { recursive: true });
      await writeFile(resolve(recipe, file), 'export {};\n');
    }
    const { config } = ts.readConfigFile(resolve(root, 'tsconfig.json'), ts.sys.readFile);
    const files = ts.parseJsonConfigFileContent(config, ts.sys, target).fileNames.map(file => relative(recipe, file));
    assert.deepEqual(files, ['server/index.ts']);
  } finally { await rm(target, { recursive: true, force: true }); }
});

// TypeScript is already an installed starter dependency. Parse modules so erased type edges
// and executable imports are distinguished in the same way for TS, JSX and JS.
function imports(source: string, optionalImports?: readonly { name: string; specifier: string; declaration?: string }[], browserPath?: string): string[] {
  const file = ts.createSourceFile(browserPath ?? 'module.ts', source, ts.ScriptTarget.Latest, true);
  const result: string[] = [];
  function visit(node: ts.Node): void {
    if (browserPath && ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && !isInspectableImportMeta(node)) {
      throw new Error(importFinding('starter_client_generated_import', `${browserPath} uses an unsupported import.meta expression.`,
        'Vite-generated module edges are outside the static browser check.', 'Use explicit imports for each browser module.'));
    }
    if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
      result.push(node.moduleSpecifier.text);
    } else if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression && ts.isStringLiteralLike(node.moduleReference.expression)) {
      result.push(node.moduleReference.expression.text);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loader = callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')
        || (ts.isPropertyAccessExpression(callee) && callee.expression.getText(file) === 'module' && callee.name.text === 'require');
      if (loader) {
        const specifier = node.arguments[0];
        if (specifier && ts.isStringLiteralLike(specifier)) result.push(specifier.text);
        else {
          const matchedOptional = optionalImports?.find(opt => specifier?.getText(file) === `${opt.name}.href`
            && source.includes(opt.declaration ?? `const ${opt.name} = new URL('${opt.specifier}', import.meta.url);`));
          if (matchedOptional) {
            result.push(matchedOptional.specifier);
          } else {
            throw new Error(browserPath ? importFinding('starter_import_dynamic_unresolved', `${browserPath} uses ${node.getText(file)}.`,
              'The browser check needs a literal module specifier.', 'Use a literal import for the browser module.')
              : 'starter_import_dynamic_unresolved');
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return result;
}

const fixtureHostPrefix = resolve(root, 'host/fixture-');

function assertRuntimeBoundary(files: ReadonlyMap<string, string>, entries: readonly string[], runtime: 'host' | 'client'): void {
  const visited = new Set<string>();
  function visit(path: string, importer = path): void {
    if (path === resolve(root, 'lifecycle.mjs')
      || path === resolve(root, 'installation') || path.startsWith(resolve(root, 'installation') + sep)
      || path === resolve(root, 'owned/demo-seed.ts')) throw new Error(`starter_runtime_install_import_forbidden: ${path}`);
    if (runtime === 'client') assert.ok(!path.startsWith(fixtureHostPrefix), `Client import reaches fixture module: ${path}`);
    if (runtime === 'client' && path.startsWith(resolve(root, 'host') + sep)) {
      throw new Error(importFinding('starter_client_host_import_forbidden', `${relative(root, importer)} imports ${relative(root, path)}.`,
        'Managed browser imports reach a host module.', 'Keep the value in host/ and use a browser-safe shared contract or host response.'));
    }
    if (visited.has(path)) return;
    visited.add(path);
    if (!browserModuleExtension.test(path)) {
      if (runtime === 'client' && !browserAssetExtension.test(path)) throw new Error(unsupportedSource(relative(root, path)));
      return;
    }
    const source = files.get(path);
    if (source === undefined) throw new Error(`starter_import_unresolved: ${path}`);
    if (runtime === 'client') assert.doesNotMatch(source, /\brandomUUID\b/u, `Client must use the browser identifier helper: ${path}`);
    const optionalImportList = optionalOwnedImports.get(path);
    for (const specifier of imports(source, optionalImportList, runtime === 'client' ? path : undefined)) {
      const imported = specifier.split(/[?#]/, 1)[0]!;
      if (runtime === 'client') assert.notEqual(imported, '@openlup/platform/storefront/testing', `Client import reaches fixture package: ${path}`);
      if (runtime === 'client' && imported === '@openlup/core/pricing') {
        throw new Error(importFinding('starter_client_pricing_import_forbidden', `${relative(root, path)} imports ${imported}.`,
          'The host supplies checkout amounts.', 'Use host-supplied amounts and browser-safe pricing contracts.'));
      }
      if (runtime === 'client' && forbiddenManagedPlatformEntry.test(imported)) {
        throw new Error(importFinding('starter_client_platform_import_forbidden', `${relative(root, path)} imports ${imported}.`,
          'The entry is outside the managed browser surface.', 'Use a browser-safe Platform entry or keep the runtime import in host/.'));
      }
      const target = imported.startsWith('@starter/') ? resolve(root, imported.slice('@starter/'.length))
        : imported.startsWith('/') ? resolve(root, '.' + imported)
        : imported.startsWith('.') ? resolve(dirname(path), imported) : undefined;
      if (target === undefined) continue;
      if (!target.startsWith(root + sep)) throw new Error('starter_import_outside_application');
      const tsTarget = typescriptExtension[extname(target)];
      const resolved = [target, ...(tsTarget ? [target.slice(0, -extname(target).length) + tsTarget] : []), ...browserModuleExtensions.map(extension => target + extension),
        ...browserModuleExtensions.map(extension => resolve(target, 'index' + extension))]
        .find(candidate => files.has(candidate));
      if (resolved === undefined && optionalImportList?.some(opt => opt.specifier === specifier)) continue;
      visit(resolved ?? target, path);
    }
  }
  for (const entry of entries) visit(entry);
}

test('runtime boundaries keep client identifiers independent of randomUUID and exclude installation and fixture code', async () => {
  const files = new Map<string, string>();
  async function collect(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (path === ownedClientDirectory) continue;
      if (entry.isDirectory()) await collect(path);
      else if (entry.isFile()) files.set(path, await readFile(path, 'utf8'));
    }
  }
  for (const directory of ['host', 'client', 'owned', 'shared', 'installation']) await collect(resolve(root, directory));
  for (const file of ['lifecycle.mjs', 'client-unit.mjs']) {
    const path = resolve(root, file);
    files.set(path, await readFile(path, 'utf8'));
  }
  for (const runtime of ['host', 'client'] as const) {
    const entries = [...files.keys()].filter(path => path.startsWith(resolve(root, runtime) + sep) && browserModuleExtension.test(path));
    if (runtime === 'client') {
      const html = await readFile(resolve(root, 'index.html'), 'utf8');
      entries.push(...[...htmlScriptPaths('index.html', html)].map(path => resolve(root, path.replace(/^\/+/, ''))));
    }
    assertRuntimeBoundary(files, entries, runtime);
  }
});

test('client identifier boundary also checks shared modules reached from the client', () => {
  const client = resolve(root, 'client/main.ts');
  const bridge = resolve(root, 'shared/bridge.ts');
  const files = new Map([[client, "import '../shared/bridge.ts';"], [bridge, 'const id = crypto.randomUUID();']]);
  assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Client must use the browser identifier helper/u);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [bridge], 'host'));
});

for (const planted of [
  "import '../lifecycle.mjs';",
  "const load = () => import('../lifecycle.mjs');",
  "export * from '../lifecycle.mjs';",
  "import '../installation/install.ts';",
  "const load = () => import('../installation/install.ts');",
  "export { installDemonstration } from '../installation/install.ts';",
  "export * from '../owned/demo-seed.ts';",
]) {
  test(`negative witness: transitive planted forbidden import is detected: ${planted}`, () => {
    const bridge = resolve(root, 'shared/bridge.ts');
    for (const [runtime, entryFile] of [['host', 'host/server.ts'], ['client', 'client/main.ts']] as const) {
      const entry = resolve(root, entryFile);
      const files = new Map([[entry, "export * from '../shared/bridge.ts';"], [bridge, planted]]);
      assert.throws(() => assertRuntimeBoundary(files, [entry], runtime), /starter_runtime_install_import_forbidden/);
    }
  });
}

test('negative witness: a fixture import through a shared module is detected in the client graph', () => {
  const client = resolve(root, 'client/main.ts');
  const host = resolve(root, 'host/server.ts');
  const bridge = resolve(root, 'shared/bridge.tsx');
  const fixture = resolve(root, 'host/fixture-mode.ts');
  for (const planted of [
    "export * from '../host/fixture-mode';",
    "const load = () => import('/host/fixture-mode.ts?raw');",
    "import '@openlup/platform/storefront/testing';",
  ]) {
    const source = "import '../shared/bridge';";
    const files = new Map([[client, source], [host, source], [bridge, planted], [fixture, '']]);
    assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Client import reaches fixture/, planted);
    assert.doesNotThrow(() => assertRuntimeBoundary(files, [host], 'host'), planted);
  }
});

test('managed browser graph refuses the tax adapter and money calculator', () => {
  const client = resolve(root, 'client/main.ts');
  const bridge = resolve(root, 'shared/bridge.ts');
  for (const [source, refusal] of [
    ["export { localRateTable } from '@openlup/platform/tax';", 'starter_client_platform_import_forbidden'],
    ["export { calculateCatalogueMoneyV2 } from '@openlup/core/pricing';", 'starter_client_pricing_import_forbidden'],
  ]) {
    const files = new Map([[client, "import '../shared/bridge';"], [bridge, source!]]);
    assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), new RegExp(refusal!, 'u'));
  }
});

test('managed browser graph refuses host re-exports and Vite glob edges', () => {
  const client = resolve(root, 'client/main.ts');
  const bridge = resolve(root, 'shared/bridge.ts');
  const host = resolve(root, 'host/price.ts');
  const files = new Map([[client, "import '@starter/shared/bridge';"],
    [bridge, "export * from '../host/price';"], [host, "export * from '@openlup/platform/pricing';"]]);
  assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Observed: .*shared.*bridge.*host.*price/u);
  files.set(client, "import '../shared/bridge';");
  assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Observed: .*shared.*bridge.*host.*price/u);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [host], 'host'));
  files.set(client, "export type { Price } from '../host/price';");
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [client], 'client'));
  files.set(client, "import '../shared/bridge.js';");
  files.set(bridge, "export * from '@openlup/platform/pricing';");
  assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Observed: .*shared.*bridge.*pricing/u);
  files.set(bridge, "export * from '../host/price';");
  files.set(client, "const modules = import.meta.glob('../shared/bridge.ts');");
  assert.throws(() => assertRuntimeBoundary(files, [client], 'client'), /Fix: .*explicit imports/u);
});

test('computed dynamic imports cannot conceal an installation edge', () => {
  assert.throws(() => imports('import(`../installation/${name}.ts`)'), /starter_import_dynamic_unresolved/);
  assert.throws(() => imports("import('../' + name)"), /starter_import_dynamic_unresolved/);
  assert.deepEqual(imports("// import('../installation/install.ts')\nconst text = \"export * from '../owned/demo-seed.ts'\";"), []);
});

test('the optional rail remains subject to the runtime import boundary when present', () => {
  const rail = resolve(root, 'owned/payment-rail.ts');
  const files = new Map([[nativeComposition,
    `const ownedRail = new URL('${ownedRail}', import.meta.url);\nconst load = () => import(ownedRail.href);`]]);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [nativeComposition], 'host'));
  files.set(rail, "import '../installation/install.ts';");
  assert.throws(() => assertRuntimeBoundary(files, [nativeComposition], 'host'), /starter_runtime_install_import_forbidden/);
});

test('the optional tax seam remains subject to the runtime import boundary when present', () => {
  const tax = resolve(root, 'owned/tax-adapter.ts');
  const files = new Map([[nativeComposition,
    `const ownedTax = new URL('${ownedTax}', import.meta.url);\nconst load = () => import(ownedTax.href);`]]);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [nativeComposition], 'host'));
  files.set(tax, "import '../installation/install.ts';");
  assert.throws(() => assertRuntimeBoundary(files, [nativeComposition], 'host'), /starter_runtime_install_import_forbidden/);
});

test('the optional store mount remains subject to the runtime import boundary when present', () => {
  const mount = resolve(root, 'owned/host-mount.ts');
  const files = new Map([[storeOperations,
    `const ownedMount = new URL('${ownedMount}', import.meta.url);\nconst load = () => import(ownedMount.href);`]]);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [storeOperations], 'host'));
  files.set(mount, "import '../installation/install.ts';");
  assert.throws(() => assertRuntimeBoundary(files, [storeOperations], 'host'), /starter_runtime_install_import_forbidden/);
});

test('the optional brief module remains subject to the runtime import boundary when present', () => {
  const brief = resolve(root, 'owned/brief.ts');
  const files = new Map([[nativeComposition,
    'const ownedBrief = briefFile ?? defaultOwnedBrief();\nconst load = () => import(ownedBrief.href);']]);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [nativeComposition], 'host'));
  files.set(brief, "import '../installation/install.ts';");
  assert.throws(() => assertRuntimeBoundary(files, [nativeComposition], 'host'), /starter_runtime_install_import_forbidden/);
});

// `./lifecycle` runs before `npm ci` (`./lifecycle candidate` writes the lock the install reads, and `ownership` and
// `refusals` answer in a fresh extraction), so everything lifecycle.mjs loads at start-up must load without packages.
// Subcommands that run after the install load packages through dynamic `import()`, which is not part of start-up.
const preInstallEntries = ['lifecycle.mjs'];

/** Static runtime imports of one module: `import … from`, `import '…'` and `export … from`, never `import type`. */
function startupImports(source: string): string[] {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const found: string[] = [];
  for (const match of code.matchAll(/^[ \t]*(import|export)[ \t]+(type[ \t]+)?([^'";]*?\bfrom[ \t\n]+)?['"]([^'"]+)['"]/gm)) {
    if (match[2] !== undefined || (match[1] === 'export' && match[3] === undefined)) continue;
    found.push(match[4]!);
  }
  return found;
}

/** Every package a pre-install entry point loads at start-up, as `file: specifier`; `visited` receives every module. */
function startupPackages(read: (path: string) => string | undefined, entries: readonly string[], visited = new Set<string>()): string[] {
  const packages: string[] = [];
  const visit = (path: string) => {
    if (visited.has(path)) return;
    visited.add(path);
    const source = read(path);
    if (source === undefined) throw new Error(`starter_import_unresolved: ${path}`);
    for (const specifier of startupImports(source)) {
      if (specifier.startsWith('.')) visit(resolve(dirname(path), specifier));
      else if (!specifier.startsWith('node:')) packages.push(`${path.slice(root.length + 1)}: ${specifier}`);
    }
  };
  for (const entry of entries) visit(resolve(root, entry));
  return packages;
}
const readSource = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return undefined; } };

test('lifecycle.mjs loads no package at start-up, so it runs before npm ci', () => {
  assert.deepEqual(startupPackages(readSource, preInstallEntries), []);
});

test('negative witness: a package reached through a shared module is detected', () => {
  const entry = resolve(root, 'lifecycle.mjs'), bridge = resolve(root, 'shared/bridge.ts');
  for (const planted of ["import { x } from '@openlup/core/subscription';", "export { y } from 'pg';", "import 'zod';"]) {
    const files = new Map([[entry, "import { a } from './shared/bridge.ts';\nimport type { B } from '@openlup/platform';"], [bridge, planted]]);
    assert.equal(startupPackages(path => files.get(path), [entry]).length, 1, planted);
  }
  const typeOnly = new Map([[entry, "import type { B } from '@openlup/platform';\n// import 'pg';\nconst load = () => import('pg');"]]);
  assert.deepEqual(startupPackages(path => typeOnly.get(path), [entry]), []);
});

test('an extracted application outside any node_modules runs ./lifecycle ownership, refusals and candidate before npm ci', async () => {
  const ownership = JSON.parse(readFileSync(resolve(root, 'ownership.json'), 'utf8')) as
    { owned: string[]; managed: string[]; sourceMappings?: Record<string, string> };
  const target = await mkdtemp(join(tmpdir(), 'starter-pre-install-'));
  try {
    const owned = new Set(ownership.owned);
    for (const file of [...ownership.owned, ...ownership.managed]) {
      // A source checkout keeps some files under their template name; an extracted application has the file itself.
      const mapped = ownership.sourceMappings?.[file];
      const source = mapped !== undefined && readSource(resolve(root, file)) === undefined ? mapped : file;
      // Optional owned files added in a later starter release (for example owned/storefront-proof.json) may be absent on upgraded apps.
      if (owned.has(file) && readSource(resolve(root, source)) === undefined) continue;
      await mkdir(dirname(join(target, file)), { recursive: true });
      await copyFile(resolve(root, source), join(target, file));
    }
    for (const command of ['ownership', 'refusals']) {
      const result = spawnSync(process.execPath, ['lifecycle.mjs', command], { cwd: target, encoding: 'utf8' });
      assert.equal(result.status, 0, `${command}: ${result.stderr}`);
      if (command === 'refusals') {
        assert.match(result.stdout, /^starter_owned_client_import_forbidden\t[^\t\n]+\t[^\t\n]+\tRun `npm test -- test\/import-boundary\.test\.ts` from the starter root\.$/mu);
      }
    }
    // `candidate` writes the lock the install reads, so its own argument refusal must also come before any package loads.
    const candidate = spawnSync(process.execPath, ['lifecycle.mjs', 'candidate'], { cwd: target, encoding: 'utf8' });
    assert.notEqual(candidate.status, 0);
    assert.match(candidate.stderr, /starter_candidate_requires_three_tarballs/u);
    assert.doesNotMatch(candidate.stderr, /ERR_MODULE_NOT_FOUND/u);
  } finally {
    await rm(target, { recursive: true, force: true });
  }
});

test('the lifecycle transport witness copies every module lifecycle.mjs loads at start-up', () => {
  const modules = new Set<string>();
  assert.deepEqual(startupPackages(readSource, preInstallEntries, modules), []);
  const source = readFileSync(resolve(root, 'test/lifecycle-transport.test.ts'), 'utf8');
  const list = /for \(const path of \[('lifecycle', 'lifecycle\.mjs',[^\]]*)\]\)/.exec(source)?.[1];
  assert.ok(list, 'the copied module list of the lifecycle transport witness');
  const copied = new Set([...list.matchAll(/'([^']+)'/g)].map(match => match[1]!));
  const missing = [...modules].map(path => path.slice(root.length + 1)).filter(path => !copied.has(path));
  assert.deepEqual(missing, []);
  // In the source checkout, the upgrade proof's installation-hint witness copies the same start-up modules.
  const upgradeProof = readSource(resolve(root, '../../scripts/packages/distribution-cli-proof-unit.test.ts'));
  if (upgradeProof !== undefined) {
    const written = new Set([...upgradeProof.matchAll(/write\((?:starterLifecycle|"([^"]+)")/g)].map(match => match[1] ?? 'lifecycle.mjs'));
    const absent = [...modules].map(path => path.slice(root.length + 1)).filter(path => !written.has(path));
    assert.deepEqual(absent, []);
  }
});

test('htmlScriptPaths allows only non-executable json and ld+json inline scripts', () => {
  const safe = '<html><head><script type="application/ld+json">{"@type":"Product"}</script><script type="application/json" data-openlup-ssr>{}</script></head><body><script type="module" src="/src/main.tsx"></script></body></html>';
  assert.deepEqual([...htmlScriptPaths('owned/client/index.html', safe)], ['/src/main.tsx']);
  for (const unsafe of [
    '<script>window.x=1</script>',
    '<script type="module">console.log(1)</script>',
    '<script type="text/javascript">alert(1)</script>',
    '<script type="application/json">{"x":"<!--"}</script><script>alert(1)</script>',
  ]) {
    assert.throws(() => [...htmlScriptPaths('owned/client/index.html', unsafe)], /starter_client_inline_script/u);
  }
});
