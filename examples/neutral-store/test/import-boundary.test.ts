import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep, extname } from 'node:path';
import { env as processEnv } from 'node:process';
import { fileURLToPath } from 'node:url';
import { ownedClientExcludedDirectories, ownedClientImportViolations } from './owned-client-imports.ts';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const nativeComposition = resolve(root, 'host/native-composition.ts');
const ownedRail = '../owned/payment-rail.ts';
const storeOperations = resolve(root, 'host/store-operations.ts');
const ownedMount = '../owned/host-mount.ts';
const optionalOwnedImports = new Map([
  [nativeComposition, { name: 'ownedRail', specifier: ownedRail }],
  [storeOperations, { name: 'ownedMount', specifier: ownedMount }],
]);
const { ownedClient } = JSON.parse(readFileSync(resolve(root, 'ownership.json'), 'utf8')) as { ownedClient: { directory: string } };
const ownedClientDirectory = resolve(root, ownedClient.directory);

function ignoredOwnedClientDirectory(name: string): boolean {
  return name.startsWith('.') || ownedClientExcludedDirectories.includes(name);
}

async function ownedClientFindings(applicationRoot: string, directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const findings = await Promise.all(entries.map(async entry => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory() && !ignoredOwnedClientDirectory(entry.name)) return ownedClientFindings(applicationRoot, path);
    if (!entry.isFile() || !/\.[cm]?[jt]sx?$/u.test(entry.name)) return [];
    const file = relative(applicationRoot, path).split(sep).join('/');
    return ownedClientImportViolations(file, await readFile(path, 'utf8')).map(({ message }) => `${file}: ${message}`);
  }));
  return findings.flat();
}

test('owned client files stay within the browser import surface', async () => {
  assert.equal((await ownedClientFindings(root, ownedClientDirectory)).join('\n'), '');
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

test('owned client import diagnostics name the forbidden import and allowed alternatives', () => {
  const file = 'owned/client/src/index.ts';
  const inspect = (source: string) => ownedClientImportViolations(file, source).map(({ message }) => message);
  assert.deepEqual(inspect(`
    import { parseCart as parse, validateCart, type Cart } from '../../../shared/offer.ts';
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
    assert.match(messages[0]!, /Allowed: .*shared\/transport.*shared\/offer \(parseCart, validateCart and named types\)/u);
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

test('starter test discovery leaves the owned client suite to its own runner', async () => {
  const target = await mkdtemp(resolve(tmpdir(), 'openlup-client-discovery-'));
  try {
    await copyFile(resolve(root, 'client-unit.mjs'), resolve(target, 'client-unit.mjs'));
    await mkdir(resolve(target, 'owned/client/test'), { recursive: true });
    await writeFile(resolve(target, 'owned/client/test/client.test.mjs'), 'throw new Error("Owned client test ran");');
    await mkdir(resolve(target, 'test'));
    await writeFile(resolve(target, 'test/managed.test.mjs'), "import { test } from 'node:test'; test('managed witness', () => {});");
    const env = { ...processEnv };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['client-unit.mjs', 'test'], { cwd: target, encoding: 'utf8', env });
    assert.equal(run.status, 0, run.stderr + run.stdout);
    assert.match(run.stdout, /managed witness/u);
  } finally { await rm(target, { recursive: true, force: true }); }
});

// A small lexical scan keeps this boundary test dependency-free in materialized copies.
// Strings/comments are single tokens. Computed imports must match a known optional owned URL.
function imports(source: string, optionalImport?: { name: string; specifier: string }): string[] {
  const tokens = source.match(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\s]/g)
    ?.filter(token => !token.startsWith('//') && !token.startsWith('/*')) ?? [];
  const result: string[] = [];
  const literal = (token: string | undefined): string => {
    if (!token || !['"', "'", '`'].includes(token[0]!) || token.includes('\\') || token.includes('${')) {
      throw new Error('starter_import_dynamic_unresolved');
    }
    return token.slice(1, -1);
  };
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token !== 'import' && token !== 'export') continue;
    const next = tokens[index + 1];
    if (token === 'import' && next === '.') continue; // import.meta
    if (token === 'import' && next === '(') {
      if (optionalImport && tokens.slice(index + 2, index + 6).join(' ') === `${optionalImport.name} . href )`
        && tokens.some((part, start) => part === 'const' && tokens.slice(start, start + 15).join(' ')
          === `const ${optionalImport.name} = new URL ( '${optionalImport.specifier}' , import . meta . url ) ;`)) {
        result.push(optionalImport.specifier);
        continue;
      }
      const specifier = literal(tokens[index + 2]);
      if (![',', ')'].includes(tokens[index + 3] ?? '')) throw new Error('starter_import_dynamic_unresolved');
      result.push(specifier);
      continue;
    }
    if (token === 'import' && next && ['"', "'"].includes(next[0]!)) {
      result.push(literal(next));
      continue;
    }
    if (token === 'export' && !['{', '*'].includes(next ?? '')
      && !(next === 'type' && ['{', '*'].includes(tokens[index + 2] ?? ''))) continue;
    for (let cursor = index + 1; cursor < tokens.length && tokens[cursor] !== ';'; cursor++) {
      if (tokens[cursor] === 'from') { result.push(literal(tokens[cursor + 1])); break; }
    }
  }
  return result;
}

const sourceExtensions = ['.mjs', '.js', '.mts', '.ts', '.jsx', '.tsx'];
const fixtureHostPrefix = resolve(root, 'host/fixture-');

function assertRuntimeBoundary(files: ReadonlyMap<string, string>, entries: readonly string[], runtime: 'host' | 'client'): void {
  const visited = new Set<string>();
  function visit(path: string): void {
    if (path === resolve(root, 'lifecycle.mjs')
      || path === resolve(root, 'installation') || path.startsWith(resolve(root, 'installation') + sep)
      || path === resolve(root, 'owned/demo-seed.ts')) throw new Error(`starter_runtime_install_import_forbidden: ${path}`);
    if (runtime === 'client') assert.ok(!path.startsWith(fixtureHostPrefix), `Client import reaches fixture module: ${path}`);
    if (visited.has(path)) return;
    visited.add(path);
    if (!sourceExtensions.includes(extname(path))) return;
    const source = files.get(path);
    if (source === undefined) throw new Error(`starter_import_unresolved: ${path}`);
    if (runtime === 'client') assert.doesNotMatch(source, /\brandomUUID\b/u, `Client must use the browser identifier helper: ${path}`);
    const optionalImport = optionalOwnedImports.get(path);
    for (const specifier of imports(source, optionalImport)) {
      const imported = specifier.split(/[?#]/, 1)[0]!;
      if (runtime === 'client') assert.notEqual(imported, '@openlup/platform/storefront/testing', `Client import reaches fixture package: ${path}`);
      if (!imported.startsWith('.') && !imported.startsWith('/')) continue;
      const target = imported.startsWith('/') ? resolve(root, '.' + imported) : resolve(dirname(path), imported);
      if (!target.startsWith(root + sep)) throw new Error('starter_import_outside_application');
      const resolved = [target, ...sourceExtensions.map(extension => target + extension),
        ...sourceExtensions.map(extension => resolve(target, 'index' + extension))]
        .find(candidate => files.has(candidate));
      if (resolved === undefined && specifier === optionalImport?.specifier) continue;
      visit(resolved ?? target);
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
    const entries = [...files.keys()].filter(path => path.startsWith(resolve(root, runtime) + sep));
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

test('the optional store mount remains subject to the runtime import boundary when present', () => {
  const mount = resolve(root, 'owned/host-mount.ts');
  const files = new Map([[storeOperations,
    `const ownedMount = new URL('${ownedMount}', import.meta.url);\nconst load = () => import(ownedMount.href);`]]);
  assert.doesNotThrow(() => assertRuntimeBoundary(files, [storeOperations], 'host'));
  files.set(mount, "import '../installation/install.ts';");
  assert.throws(() => assertRuntimeBoundary(files, [storeOperations], 'host'), /starter_runtime_install_import_forbidden/);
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
  const source = readFileSync(resolve(root, 'test/lifecycle.test.ts'), 'utf8');
  const list = /for \(const path of \[('lifecycle', 'lifecycle\.mjs',[^\]]*)\]\)/.exec(source)?.[1];
  assert.ok(list, 'the copied module list of the lifecycle transport witness');
  const copied = new Set([...list.matchAll(/'([^']+)'/g)].map(match => match[1]!));
  const missing = [...modules].map(path => path.slice(root.length + 1)).filter(path => !copied.has(path));
  assert.deepEqual(missing, []);
  // In the source checkout, the upgrade proof's installation-hint witness copies the same start-up modules.
  const upgradeProof = readSource(resolve(root, '../../scripts/packages/distribution-cli-proof.test.ts'));
  if (upgradeProof !== undefined) {
    const written = new Set([...upgradeProof.matchAll(/write\((?:starterLifecycle|"([^"]+)")/g)].map(match => match[1] ?? 'lifecycle.mjs'));
    const absent = [...modules].map(path => path.slice(root.length + 1)).filter(path => !written.has(path));
    assert.deepEqual(absent, []);
  }
});
