import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { env as processEnv, pid } from 'node:process';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { StoreConfig } from '../shared/config.ts';
import { assertConfig } from '../shared/config.ts';
import { configurations, selectConfiguration } from '../owned/store.config.ts';
import { addFixtureBanner } from '../shared/fixture-banner.ts';
import { resolveRoute } from '../shared/routes.ts';
import { installationFinding } from '../shared/refusals.ts';
import { createStoreEmailDelivery } from '../host/email-delivery.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
// Loaded by name, so that a missing module fails the test that needs it and not the whole file.
interface Modules {
  'shared/config.ts': typeof import('../shared/config.ts');
  'shared/refusals.ts': typeof import('../shared/refusals.ts');
  'shared/store-sign.ts': typeof import('../shared/store-sign.ts');
  'host/demonstration-marker.ts': typeof import('../host/demonstration-marker.ts');
  'host/order-mail.ts': typeof import('../host/order-mail.ts');
  'lifecycle-refusals.mjs': { starterRefusals: Record<string, { cause?: string; fix?: string; recheck?: string } | undefined> };
}
const load = <Path extends keyof Modules>(path: Path): Promise<Modules[Path]> => import(new URL('../' + path, import.meta.url).href);
const signs = { en: 'Test store. No real payment is taken.', pl: 'Sklep testowy. Nie pobieramy prawdziwych płatności.' };
/** An application can keep an earlier configuration and add its own database code. */
const sourceTree = existsSync(join(root, 'extract.mjs'));
const newCodes = ['store_marker_missing', 'store_mode_mismatch', 'store_live_not_available', 'payment_test_key_required'];

/** A configuration that may hold values the types refuse. */
interface Draft { [field: string]: unknown; legal: Record<string, unknown>; features: Record<string, unknown> }
type Change = (config: Draft) => void;
/** A complete configuration that names its mode only through the change. */
function store(change: Change): StoreConfig {
  const config = structuredClone(selectConfiguration()) as unknown as Draft;
  delete config.mode;
  delete config.soleStore;
  delete config.legal.demoOnly;
  config.features.acquisition = false;
  change(config);
  return config as unknown as StoreConfig;
}
/** The machine-readable form that a command prints. */
const finding = (error: unknown) => installationFinding(error);
const refused = (config: StoreConfig) => {
  try { assertConfig(config); return undefined; }
  catch (error) { return finding(error); }
};

test('the mode table selects one mode or refuses and names the field', async () => {
  const { storeMode } = await load('shared/config.ts');
  const invalid = 'starter_configuration_invalid';
  const rows: [string, Change, { mode: string; legacy: boolean } | string, RegExp?][] = [
    ['demo', config => { config.mode = 'demo'; }, { mode: 'demo', legacy: false }],
    ['test store', config => { config.mode = 'test_store'; }, { mode: 'test_store', legacy: false }],
    ['earlier store', config => { config.legal.demoOnly = true; }, { mode: 'demo', legacy: true }],
    ['live', config => { config.mode = 'live'; }, 'store_live_not_available', /mode/u],
    ['no field', () => {}, invalid, /`mode`/u],
  ];
  for (const mode of ['demo', 'test_store', 'live', '', 'Demo', 'test-store', null, undefined, true]) {
    rows.push([`both fields, ${String(mode)}`, config => { config.mode = mode; config.legal.demoOnly = true; }, invalid, /`mode`[\s\S]*`legal\.demoOnly`/u]);
  }
  for (const mode of ['', 'Demo', 'test-store', 'production', null, undefined, true]) {
    rows.push([`bad mode ${String(mode)}`, config => { config.mode = mode; }, invalid, /`mode`/u]);
  }
  for (const demoOnly of [false, null, undefined, 'true']) {
    rows.push([`bad demoOnly ${String(demoOnly)}`, config => { config.legal.demoOnly = demoOnly; }, invalid, /`legal\.demoOnly`/u]);
  }
  for (const [name, change, expected, field] of rows) {
    const config = store(change), found = refused(config);
    if (typeof expected !== 'string') {
      assert.equal(found, undefined, name);
      assert.deepEqual(storeMode(config), expected, name);
      continue;
    }
    assert.equal(found?.code, expected, name);
    assert.match(String(found?.observed) + String(found?.fix), field!, name);
    assert.throws(() => storeMode(config), { message: new RegExp('^' + expected, 'u') }, name);
  }
});

test('a test store refuses unsafe origins, live tax and the acquisition form', () => {
  const taxed = (mode: string): Change => config => { config.purchase = { ...config.purchase as object, taxExclusive: { mode } }; };
  const insecure: Change = config => { config.publicOrigin = 'http://store.example'; config.allowInsecurePublicOrigin = true; };
  const rows: [string, string, Change, string | undefined, RegExp?][] = [
    ['HTTPS origin', 'test_store', config => { config.publicOrigin = 'https://store.example'; }, undefined],
    ['loopback origin', 'test_store', config => { config.publicOrigin = 'http://127.0.0.1:4319'; }, undefined],
    ['HTTP origin', 'test_store', insecure, 'starter_public_origin_tls_required', /`publicOrigin`/u],
    ['HTTP demo origin', 'demo', insecure, undefined],
    ['acquisition', 'test_store', config => { config.features.acquisition = true; }, 'starter_configuration_invalid', /`features\.acquisition`/u],
    ['live tax', 'test_store', taxed('live'), 'starter_configuration_invalid', /`purchase\.taxExclusive\.mode`/u],
    ['live tax in a demo', 'demo', taxed('live'), 'starter_configuration_invalid', /`purchase\.taxExclusive\.mode`/u],
  ];
  for (const [name, mode, change, code, field] of rows) {
    const found = refused(store(config => { config.mode = mode; change(config); }));
    assert.equal(found?.code, code, name);
    if (field) assert.match(String(found?.fix), field, name);
  }
});

test('shipped configurations name their mode', { skip: !sourceTree && 'The application owns its configuration.' }, () => {
  for (const [id, config] of Object.entries(configurations)) {
    assert.equal(config.mode, 'demo', id);
    assert.equal(Object.hasOwn(config.legal, 'demoOnly'), false, id);
  }
  assert.doesNotMatch(readFileSync(join(root, 'owned/store.config.ts'), 'utf8'), /demoOnly/u);
});

test('each new refusal has complete guidance and never asks for a marker or mode edit', async () => {
  const guidance = (await load('lifecycle-refusals.mjs')).starterRefusals;
  for (const code of newCodes) {
    const entry = guidance[code];
    for (const part of ['cause', 'fix', 'recheck'] as const) assert.ok(entry?.[part], `${code} ${part}`);
    assert.doesNotMatch(entry!.fix!, /COMMENT ON|edit the (?:marker|comment)|(?:set|change) `?mode/iu, code);
  }
});

test('the marker comparison is exact and repeats no unknown comment', async () => {
  const { assertStoreDatabase, demonstrationMarker, storeMarker } = await load('host/demonstration-marker.ts');
  const shop = store(config => { config.mode = 'test_store'; config.id = 'shop-a'; });
  const reads: string[] = [];
  const connection = (marker: unknown) => ({ query: async (text: string) => { reads.push(text); return { rows: [{ marker }] }; } });
  assert.equal(storeMarker(shop), 'openlup-store-v1:test_store:shop-a');
  assert.equal(storeMarker(store(config => { config.mode = 'demo'; })), demonstrationMarker);
  // A store from a brief never shares a database, also as a demo or with an equal ID.
  const sole = (mode: 'demo' | 'test_store', key: string) => store(config => { config.mode = mode; config.id = 'shop-a'; config.soleStore = key; });
  const [first, second] = ['0123456789abcdef', 'fedcba9876543210'] as const;
  for (const mode of ['demo', 'test_store'] as const) {
    const marker = storeMarker(sole(mode, first));
    await assertStoreDatabase(connection(marker), sole(mode, first));
    await assert.rejects(assertStoreDatabase(connection(marker), sole(mode, second)), (error: Error) => {
      assert.match(String(finding(error)?.observed), /belongs to `\w+` store `shop-a` with other products, prices, plans or market\.$/u);
      return finding(error)?.code === 'store_mode_mismatch';
    });
    await assert.rejects(assertStoreDatabase(connection(marker), store(config => { config.mode = 'demo'; })), (error: Error) => finding(error)?.code === 'store_mode_mismatch');
  }
  reads.length = 0;
  await assertStoreDatabase(connection('openlup-store-v1:test_store:shop-a'), shop);
  assert.equal(reads.length, 1);
  assert.match(reads[0]!, /^SELECT/u);
  const secret = 'synthetic-comment-secret';
  for (const [marker, code] of [
    [null, 'store_marker_missing'], ['', 'store_marker_missing'], [secret, 'store_marker_missing'],
    [`openlup-store-v1:test_store:${secret} x`, 'store_marker_missing'],
    [' openlup-store-v1:test_store:shop-a', 'store_marker_missing'],
    ['openlup-store-v1:test_store:shop-a ', 'store_marker_missing'],
    ['openlup-store-v1:test_store:Shop-A', 'store_marker_missing'],
    ['openlup-store-v1:test_store:shop-ab', 'store_mode_mismatch'],
    ['openlup-store-v1:live:shop-a', 'store_mode_mismatch'],
    [demonstrationMarker, 'store_mode_mismatch'],
  ] as const) {
    await assert.rejects(assertStoreDatabase(connection(marker), shop), (error: Error) => {
      const found = finding(error);
      assert.equal(found?.code, code, String(marker));
      assert.equal((error.stack! + JSON.stringify(found)).includes(secret), false);
      if (code === 'store_mode_mismatch') assert.match(String(found?.observed), /`test_store` store `shop-a`/u);
      return true;
    });
  }
  await assert.rejects(assertStoreDatabase({ query: async () => { throw new Error('unreachable'); } }, shop), { message: 'unreachable' });
});

const files = (directory: string): string[] => readdirSync(join(root, directory), { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]);
const production = () => [...['host', 'shared', 'installation', 'client', 'templates', 'fixture-browser', ...(sourceTree ? ['owned'] : [])].filter(path => existsSync(join(root, path))).flatMap(files),
  ...readdirSync(root).filter(name => name.endsWith('.mjs'))]
  .filter(path => /\.(?:ts|tsx|mjs)$/u.test(path) && !/\.test\.|(?:^|\/)dist\//u.test(path));

/** Each file that opens the store database, with the entry that checks the marker for it. */
const databaseOpeners: Record<string, string> = {
  'host/background-work.ts': 'gives the address of the host to the worker after the check of the host',
  'host/catalogue-readiness-jobs.ts': 'started by the host after its check',
  'host/demonstration-marker.ts': 'the check itself',
  'host/e-composition.ts': 'composed by the host after its check',
  'host/email-status.ts': 'called by the mail commands after their check',
  'host/native-composition.ts': 'composed by the host and the scheduled commands after their check',
  'host/operator-composition.ts': 'composed by the host after its check',
  'host/scheduled-renewal.ts': 'checks first',
  'host/server.ts': 'checks before it composes the bindings',
  'host/worker.ts': 'started by the host after its check, and each job checks again before its work',
  'installation/held-jobs.ts': 'called by the jobs command after its check; it only reads the databases that a restore put aside',
  'installation/install.ts': 'the installer checks or writes the marker',
  'lifecycle-backup.mjs': 'checks the database marker before external backup or restore and writes the store marker after restore',
  'lifecycle.mjs': 'commands check first; mark-disposable and the proof recipe write the marker',
};
const opensDatabase = (source: string) => /new\s+(?:pg\s*\.\s*)?(?:Pool|Client)\s*\(|\bconnectionString\s*[:,}]/u.test(source);

test('every file that opens the store database is a known entry', () => {
  assert.equal(opensDatabase('const pool = new pg.Pool({ max: 1 });'), true);
  assert.equal(opensDatabase('createStore({ connectionString: url })'), true);
  const found = production().filter(path => opensDatabase(readFileSync(join(root, path), 'utf8'))).sort();
  assert.deepEqual(found, Object.keys(databaseOpeners).sort());
});

/** Files that read StoreConfig.mode, found by type because the word has other uses. */
function modeReaders(paths: string[]): string[] {
  const options = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, root).options;
  const program = ts.createProgram(paths, options), checker = program.getTypeChecker();
  const config = program.getSourceFile(join(root, 'shared/config.ts'))!;
  const declared = config.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === 'StoreConfig')
    ?.members.find(member => member.name?.getText(config) === 'mode');
  assert.ok(declared, 'StoreConfig.mode is declared');
  const found = new Set<string>();
  for (const path of paths) {
    const source = program.getSourceFile(path)!;
    const visit = (node: ts.Node): void => {
      let symbol: ts.Symbol | undefined;
      if (ts.isPropertyAccessExpression(node) && node.name.text === 'mode') symbol = checker.getSymbolAtLocation(node.name);
      else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === 'mode')
        symbol = checker.getTypeAtLocation(node.expression).getProperty('mode');
      else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)
        && (node.propertyName ?? node.name).getText(source) === 'mode')
        symbol = checker.getTypeAtLocation(node.parent).getProperty('mode');
      if (symbol?.declarations?.includes(declared!)) found.add(relative(root, path));
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...found].sort();
}

test('only the mode owner reads the mode and the earlier field', () => {
  const directory = mkdtempSync(join(root, '.store-mode-'));
  try {
    const planted = join(directory, 'planted.ts');
    writeFileSync(planted, "import type { StoreConfig } from '../shared/config.ts';\n"
      + 'export const read = (config: StoreConfig) => { const { mode } = config; return mode; };\n');
    const sources = production().filter(path => !path.startsWith('templates/'));
    const typed = sources.filter(path => /\.tsx?$/u.test(path)).map(path => join(root, path));
    assert.deepEqual(modeReaders([...typed, planted]), [relative(root, planted), 'shared/store-mode.ts']);
    assert.deepEqual(sources.filter(path => readFileSync(join(root, path), 'utf8').includes('demoOnly')).sort(), ['shared/config.ts', 'shared/store-mode.ts']);
    // Plain modules have no types, so any configuration-like receiver counts.
    const plain = /\b(?:config|configuration|store|configurations\[[^\]]+\])\??\.mode\b/iu;
    assert.match('if (config.mode === 1)', plain);
    assert.deepEqual(sources.filter(path => path.endsWith('.mjs') && plain.test(readFileSync(join(root, path), 'utf8'))), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

/** Every call that hands a mail to delivery or renders a mail for it, and the calls that add the sign. */
const mailBuilders: Record<string, number> = {
  'host/lifecycle-notices.ts': 3, 'host/mail-history.ts': 1, 'host/native-composition.ts': 1, 'host/operator-recovery.ts': 1,
  'host/order-mail.ts': 2, 'host/paid-mail.ts': 2, 'host/post-purchase-mail.ts': 1,
};
const mailSenders: Record<string, number> = {
  'host/lifecycle-notices.ts': 3, 'host/mail-history.ts': 1, 'host/native-composition.ts': 1, 'host/order-mail.ts': 1,
  'host/paid-mail.ts': 2, 'host/post-purchase-mail.ts': 1,
};
const count = (pattern: RegExp) => Object.fromEntries(files('host').sort()
  .map(path => [path, readFileSync(join(root, path), 'utf8').match(pattern)?.length ?? 0] as const).filter(([, calls]) => calls));

test('every mail sender signs its body and delivery refuses an unsigned one', async () => {
  // A new sender or builder must add the sign and then its line here.
  assert.deepEqual(count(/(?<!function )\b(?:signedBody|signMail)\(/gu), mailBuilders);
  assert.deepEqual(count(/\b(?:delivery|email)\.send\(message|\bdelivery\.send\(\{|return deliverNotice\(/gu), mailSenders);
  const { signedBody } = await load('host/order-mail.ts');
  const { storeMailSigns } = await load('shared/store-sign.ts');
  const shop = store(config => { config.mode = 'test_store'; }), demo = store(config => { config.mode = 'demo'; });
  for (const [locale, sign] of Object.entries(signs)) {
    assert.equal(signedBody(shop, 'Hello', locale), sign + '\n' + signedBody(demo, 'Hello', locale));
  }
  assert.equal(storeMailSigns(demo), undefined);
  const receipts = { readReceipt: async () => null } as never;
  const captured: string[] = [];
  const send = (delivery: ReturnType<typeof createStoreEmailDelivery>, body: string) => delivery.send(
    { messageKey: 'proof', templateReference: 'proof', recipient: 'buyer@example.test', subject: 'Proof', body },
    async () => { captured.push(body); });
  const signed = createStoreEmailDelivery({ env: {}, receipts, signs: storeMailSigns(shop) });
  for (const body of ['Hello', signs.en, `Hello\n${signs.en}\n`]) assert.deepEqual(await send(signed, body), { state: 'refused' });
  assert.deepEqual(captured, []);
  assert.deepEqual(await send(signed, `${signs.pl}\nHello`), { state: 'captured' });
  assert.deepEqual(await send(createStoreEmailDelivery({ env: {}, receipts }), 'Hello'), { state: 'captured' });
});

test('a test store labels each page and closes it to search engines', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const build = mkdtempSync(join(tmpdir(), 'openlup-store-sign-'));
  t.after(() => rmSync(build, { recursive: true, force: true }));
  const page = '<!doctype html><html lang="en"><head><title>Shop</title></head><body class="shop"><main>Shop</main></body></html>';
  writeFileSync(join(build, 'index.html'), page);
  writeFileSync(join(build, 'UPPER.HTML'), page);
  writeFileSync(join(build, 'bare.html'), '<!doctype html><html><main>No body tag</main></html>');
  writeFileSync(join(build, 'client.js'), 'export {};');
  const start = async (mode: string) => {
    const probe = createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address() as { port: number };
    await new Promise<void>(resolve => { probe.close(() => resolve()); });
    const select = 'data:text/javascript,' + encodeURIComponent(`
      import fsSync from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { fileURLToPath } from 'node:url';
      const ownedProof = fileURLToPath(${JSON.stringify(new URL('../owned/storefront-proof.json', import.meta.url).href)});
      const origReadFileSync = fsSync.readFileSync;
      fsSync.readFileSync = (...args) => {
        const target = args[0] instanceof URL ? fileURLToPath(args[0]) : Buffer.isBuffer(args[0]) ? args[0].toString('utf8') : args[0];
        if (target === ownedProof) return '{}';
        return origReadFileSync(...args);
      };
      syncBuiltinESMExports();
      import { selectConfiguration } from ${JSON.stringify(new URL('../owned/store.config.ts', import.meta.url).href)};
      const config = selectConfiguration();
      config.mode = ${JSON.stringify(mode)}; delete config.legal.demoOnly; config.features.acquisition = false;`);
    const child = children.watch(process.execPath, ['--experimental-strip-types', '--import', select, 'host/server.ts',
      '--port', String(port), '--static-root', build], { cwd: root, env: {} });
    await child.line(/Neutral store local candidate/u);
    return { child, get: (path: string) => fetch(`http://127.0.0.1:${port}${path}`) };
  };
  const shop = await start('test_store'), demo = await start('demo');
  const label = /^<!doctype html><html lang="en"><head><title>Shop<\/title><\/head><body class="shop"><aside data-openlup-store-sign role="status"[^>]*>([^<]+)<\/aside>/u;
  // A store can configure one language only, so the expected sign follows its own route table.
  const { market } = selectConfiguration();
  const pages = ['/', '/index.html', '/UPPER.HTML', '/no-such-page', '/pl'].map(path => [path, signs[resolveRoute(path, market).locale]] as const);
  if (sourceTree) assert.deepEqual(pages.map(([, sign]) => sign), [signs.en, signs.en, signs.en, signs.en, signs.pl]);
  for (const [path, sign] of pages) {
    const response = await shop.get(path), html = await response.text();
    assert.equal(label.exec(html)?.[1], sign, path);
    assert.equal(html.replace(/<aside data-openlup-store-sign[^>]*>[^<]+<\/aside>/u, ''), page, path);
    const plain = await demo.get(path);
    assert.equal(await plain.text(), page, path);
    assert.equal(plain.headers.get('x-robots-tag'), null, path);
  }
  for (const path of ['/', '/client.js', '/api/config', '/missing.js', '/bare.html']) {
    assert.equal((await shop.get(path)).headers.get('x-robots-tag'), 'noindex, nofollow', path);
  }
  const bare = await shop.get('/bare.html');
  assert.equal(bare.status, 500);
  assert.deepEqual(await bare.json(), { ok: false, code: 'starter_fixture_banner_unplaceable' });
  assert.equal((await demo.get('/bare.html')).status, 200);
  assert.equal((await (await shop.get('/api/config')).json()).config.mode, 'test_store');
  const stopped = await shop.child.stop();
  assert.match(stopped.stderr, /^starter_fixture_banner_unplaceable\n/mu);
});

test('the page sign takes the page language and no unsafe place', async () => {
  const { addStoreSign, storeSign } = await load('shared/store-sign.ts');
  const shop = store(config => { config.mode = 'test_store'; });
  assert.equal(storeSign(shop, 'en-GB'), signs.en);
  assert.equal(storeSign(shop, 'pl'), signs.pl);
  assert.equal(storeSign(store(config => { config.legal.demoOnly = true; }), 'en'), undefined);
  const unsafe = '<!doctype html><html><head><!-- <body> --></head><main></main></html>';
  assert.equal(addStoreSign(unsafe, signs.en), undefined);
  assert.equal(addFixtureBanner(unsafe), undefined);
});

/** A copy of the application whose `docker` and `npx` are stubs that record each call. */
function application(t: { after(fn: () => void): void }, mode: string) {
  mkdirSync(join(root, '.context'), { recursive: true });
  const app = mkdtempSync(join(root, '.context/store-mode-command-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  for (const path of ['lifecycle', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'compose.yaml', 'host', 'shared',
    'owned', 'installation', 'browser/storefront-proof-kit.ts', 'browser/external-gate-guard.ts']) cpSync(join(root, path), join(app, path), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  const owned = join(app, 'owned/store.config.ts');
  writeFileSync(owned, readFileSync(owned, 'utf8') + `
for (const config of Object.values(configurations)) { delete config.legal.demoOnly; config.mode = ${JSON.stringify(mode)}; config.features.acquisition = false; }
`);
  const stub = (name: string, body: string) => { writeFileSync(join(app, name), body); chmodSync(join(app, name), 0o755); };
  for (const tool of ['docker', 'npx']) stub(tool, `#!/bin/sh\nprintf "${tool}\\n" >> io\nexit 70\n`);
  writeFileSync(join(app, 'io'), '');
  const env = { ...processEnv, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) };
  return { app, env, stub, io: () => readFileSync(join(app, 'io'), 'utf8') };
}

test('demo tools refuse a test store by name before they start a container', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const shop = application(t, 'test_store'), demo = application(t, 'demo');
  const secret = 'synthetic-url-secret', database = `postgresql://postgres:${secret}@127.0.0.1:1/proof`;
  const run = (target: typeof shop, ...args: string[]) => children.run(process.execPath, ['lifecycle.mjs', ...args], { cwd: target.app, env: { ...target.env, OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET: '1' } });
  // The external store answers with its own configuration. This run never imports the owned files.
  const target = async (mode: string) => {
    const external = structuredClone(selectConfiguration()) as unknown as Draft;
    delete external.legal.demoOnly;
    external.mode = mode;
    external.features.acquisition = false;
    const server = createHttpServer((_request, response) => response.setHeader('Content-Type', 'application/json').end(JSON.stringify({ config: external })));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return ['--target-url', `http://127.0.0.1:${(server.address() as { port: number }).port}`, '--database-url', database];
  };
  const external = await target('test_store'), externalDemo = await target('demo');
  for (const [args, fix] of [
    [['proof', 'postgres', '--database-url', database], /without --database-url/u],
    [['proof', 'postgres', ...external], /not available in this version/u],
    [['browser'], /proof postgres/u],
    [['browser', '--grep', 'purchase'], /proof postgres/u],
  ] as const) {
    const refused = await run(shop, ...args);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /^store_mode_mismatch\nPath: .+\nObserved: .+\nCause: .+\nFix: .+\nRecheck: .+\n$/u);
    const named = /^Observed: .+?`([^`]+)`/mu.exec(refused.stderr)?.[1];
    assert.ok(Object.hasOwn(configurations, String(named)), refused.stderr);
    assert.match(/^Fix: .+$/mu.exec(refused.stderr)![0], fix);
    assert.equal(refused.stdout.includes(secret) || refused.stderr.includes(secret), false);
    assert.equal(shop.io(), '');
    const admitted = await run(demo, ...(args.length > 4 ? ['proof', 'postgres', ...externalDemo] : args));
    assert.notEqual(admitted.status, 0);
    assert.doesNotMatch(admitted.stderr, /store_mode_mismatch/u);
  }
});

test('up reports the refusal of the application and not the warning of an earlier store', { timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  const { app, env, stub } = application(t, 'demo');
  const { storeRefusal, storeGuidance } = await load('shared/refusals.ts');
  const { warnLegacyStore } = await load('host/demonstration-marker.ts');
  // The project lock is shared by the whole machine, and two copies of this suite can run at once.
  const project = `store-mode-proof-${pid}`, selected = selectConfiguration().id, accepted = { formatVersion: 1, configuration: selected, exitCode: 0, state: 'satisfied', packs: [], findings: [] };
  stub('docker', `#!${process.execPath}
    import { readFileSync } from 'node:fs';
    import { argv } from 'node:process';
    const args = argv.slice(2), call = args.find(arg => ['config', 'run', 'logs', 'up'].includes(arg));
    if (args[0] !== 'compose') process.exit(0);
    if (args.includes('logs')) process.stdout.write(readFileSync('application-log'));
    else if (call === 'config') {
      process.stdout.write(${JSON.stringify(JSON.stringify({ name: project, volumes: { database: { name: `${project}_database` } } }))});
    } else if (call === 'run') process.stdout.write(${JSON.stringify('openlup-install-report:' + JSON.stringify(accepted) + '\n')});
    else if (args.at(-1) === 'application') process.exitCode = 1;
  `);
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'store-mode-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let warning = '';
  const write = t.mock.method(process.stderr, 'write', (text: string) => { warning += text; return true; });
  warnLegacyStore('store_marker_missing', 'The database has no known store marker.');
  write.mock.restore();
  assert.match(warning, /^warning: store_marker_missing\./u);
  const failed = 'starter_runtime_database_auth_failed';
  for (const [log, code] of [
    ...(Object.keys(storeGuidance) as (keyof typeof storeGuidance)[]).map(name => [storeRefusal(name, 'database', 'Synthetic.').message, name] as const),
    [warning + failed, failed], [warning + 'unknown failure', 'starter_installation_failed'],
  ] as const) {
    writeFileSync(join(app, 'application-log'), log.trimEnd().split('\n').map((line: string) => `application-1  | ${line}\n`).join(''));
    const up = await children.run('./lifecycle', ['up', '--configuration', selected, '--json'], { cwd: app, env: { ...env, HOME: home } });
    assert.equal(up.status, 2, up.stderr);
    const [found] = JSON.parse(up.stdout).findings;
    assert.equal(found.code, code, up.stdout);
    for (const part of ['observed', 'cause', 'fix', 'recheck']) assert.ok(found[part], `${code} ${part}`);
  }
});

test('the sign stays visible on a narrow and a wide screen under store styles', async t => {
  const { addStoreSign } = await load('shared/store-sign.ts');
  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch().catch(() => undefined);
  if (!browser) return t.skip('Chromium cannot launch in this environment.');
  try {
    const styles = 'aside{display:none;color:transparent}.shop{position:fixed;inset:0;z-index:999;background:#fff}';
    const html = addStoreSign(`<!doctype html><html><head><style>${styles}</style></head><body><main class="shop">Shop</main></body></html>`, signs.en);
    for (const width of [320, 1280]) {
      const page = await browser.newPage({ viewport: { width, height: 720 } });
      await page.setContent(html!);
      const sign = page.getByText(signs.en);
      assert.equal(await sign.isVisible(), true, String(width));
      const top = await sign.evaluate(node => {
        const box = node.getBoundingClientRect();
        return node.ownerDocument.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === node
          && box.left >= 0 && box.right <= (node.ownerDocument.defaultView?.innerWidth ?? 0);
      });
      assert.equal(top, true, String(width));
    }
  } finally { await browser.close(); }
});
