import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { env as processEnv, pid } from 'node:process';
import { fileURLToPath } from 'node:url';
import type { StoreConfig } from '../shared/config.ts';
import { childScope, childTestTimeoutMs } from './child-signal.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
// An application may keep or write its own configuration, and it may already have a store from a brief.
const reads = (file: string, text: string) => existsSync(join(root, file)) && readFileSync(join(root, file), 'utf8').includes(text);
const skip = !(reads('owned/store.config.ts', "from './brief-store.ts'") && reads('owned/market.config.ts', "from './brief.ts'")
  && reads('owned/brief.ts', 'hasBrief: boolean = false')) && 'The application has its own configuration.';
const png = (width: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  Buffer.from([0, 0, 0, width, 0, 0, 0, 4, 8, 2, 0, 0, 0]), Buffer.alloc(64)]);

interface Product { slug: string; sku: string; name: string; price: string; subscribable: boolean; [field: string]: unknown }
function draft() {
  const product = (slug: string, price: string, subscribable: boolean): Product => ({ slug, sku: slug.toUpperCase(), name: `The ${slug}`, description: `About ${slug}.`,
    details: 'Details.', contents: '60 capsules', price, subscribable, stock: 25, netWeightG: 90 });
  return {
    format: 'openlup.brief/v1', store: { id: 'northleaf', mode: 'test_store' },
    brand: { name: "North & Leaf's", strapline: 'Daily supplements', description: 'A small team.', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
      hero: { image: 'hero.png', alt: 'Bottles', title: 'Feel steady', body: 'Pick a routine.' } as { image?: string; alt: string; title: string; body: string } },
    market: { country: 'US', currency: 'USD', locale: 'en', timezone: 'America/New_York' },
    products: [product('magnesium', '29.00', true), product('shaker', '12.00', false)],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountPercent: '10' },
    shipping: { flat: '5.00', freeFrom: '50.00' }, tax: { mode: 'not_calculated_test_only' },
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' }, target: { kind: 'local' },
  };
}

test('one command writes the store of a brief, repeats without a change and refuses before it writes', { skip, timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  mkdirSync(join(root, '.context'), { recursive: true });
  const app = mkdtempSync(join(root, '.context/store-brief-')), home = mkdtempSync(join(realpathSync(tmpdir()), 'store-brief-home-'));
  t.after(() => { for (const path of [app, home]) rmSync(path, { recursive: true, force: true }); });
  for (const path of ['lifecycle', 'lifecycle.mjs', 'lifecycle-refusals.mjs', 'browser-groups.mjs', 'client-unit.mjs', 'compose.yaml', 'host', 'shared',
    'owned', 'installation', 'public', 'browser/storefront-proof-kit.ts', 'browser/external-gate-guard.ts']) cpSync(join(root, path), join(app, path), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  const project = `store-brief-proof-${pid}`;
  // The stub knows whether the database volume exists, reports the installed configuration and records each call.
  writeFileSync(join(app, 'docker'), `#!${process.execPath}
    import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { argv } from 'node:process';
    const args = argv.slice(2), call = args.find(arg => ['config', 'run', 'logs', 'up'].includes(arg));
    appendFileSync('io', args.join(' ') + '\\n');
    if (args[0] === 'volume') { if (!existsSync('volume')) { process.stderr.write('Error response from daemon: no such volume'); process.exitCode = 1; } }
    else if (args[0] === 'compose' && call === 'config') process.stdout.write(${JSON.stringify(JSON.stringify({ name: project, volumes: { database: { name: `${project}_database` } } }))});
    else if (args[0] === 'compose' && call === 'run') {
      writeFileSync('volume', '');
      const { selectConfiguration } = await import('./owned/store.config.ts');
      process.stdout.write('openlup-install-report:' + JSON.stringify({ formatVersion: 1, configuration: selectConfiguration().id, exitCode: 0, state: 'satisfied', packs: [], findings: [] }) + '\\n');
    }
  `, { mode: 0o755 });
  writeFileSync(join(app, 'hero.png'), png(4));
  writeFileSync(join(app, 'other.html'), png(5));
  const io = () => existsSync(join(app, 'io')) ? readFileSync(join(app, 'io'), 'utf8') : '';
  const owned = () => Object.fromEntries(['owned', 'public/media'].flatMap(folder => readdirSync(join(app, folder), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))).map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
  /** What `settings show` prints of each application setting. */
  const settings = async (cwd: string) => JSON.parse((await children.run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    `const { createSettingsBindings } = await import('./owned/settings-host.ts'); const { entries } = createSettingsBindings({}).file;
    process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(entries).filter(([, { descriptor }]) => descriptor).map(([key, { value, location, descriptor }]) =>
      [key, { value, change: location.file + ' ' + location.symbol, goal: descriptor.goal, schema: descriptor.schema?.description ?? '' }]))));`],
  { cwd })).stdout) as Record<string, { value: unknown; change: string; goal: string; schema: string }>;
  async function up(value: unknown, ...extra: string[]) { return upFrom('brief.json', value, ...extra); }
  async function upFrom(file: string, value: unknown, ...extra: string[]) {
    writeFileSync(join(app, file), typeof value === 'string' ? value : JSON.stringify(value));
    const { status, stdout, stderr } = await children.run('./lifecycle', ['up', '--brief', file, ...extra], { cwd: app,
      env: { ...processEnv, HOME: home, PATH: [app, dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter) } });
    return { status, stdout, stderr };
  }
  const selected = async () => JSON.parse((await children.run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "const { configurations, selectConfiguration } = await import('./owned/store.config.ts'); const { copy } = await import('./owned/copy.ts'); process.stdout.write(JSON.stringify({ ids: Object.keys(configurations), config: selectConfiguration(), copy }));"],
  { cwd: app })).stdout) as { ids: string[]; config: StoreConfig; copy: { en: Record<string, string> } };

  // A refused brief touches neither a file nor a container.
  const shipped = owned(), wrong = draft();
  wrong.products[0]!.price = '29.999';
  wrong.products[1]!.sku = 'MAGNESIUM';
  for (const [value, code] of [[wrong, 'brief_price_invalid'], ['{ "format": ', 'brief_json_invalid']] as const) {
    const refused = await up(value);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /^The brief was refused\. Nothing was written\.\n/u);
    assert.match(refused.stderr, new RegExp(`Where: brief\\.json.*\\n${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: \\./lifecycle up --brief brief\\.json\\n`, 'u'));
    const { findings, state } = JSON.parse((await up(value, '--json')).stdout);
    assert.equal(state, 'violated');
    assert.equal(findings[0].code, code);
  }
  const both = await up(draft(), '--configuration', 'supplements');
  assert.match(both.stderr, /^starter_brief_configuration_conflict\n/u);
  assert.equal(both.status, 2);
  assert.deepEqual(owned(), shipped);
  assert.equal(io(), '');

  // A database that this directory did not fill from a brief stays as it is.
  writeFileSync(join(app, 'volume'), '');
  const foreign = await up(draft());
  assert.equal(foreign.status, 2);
  assert.match(foreign.stderr, /starter_brief_store_exists\nObserved: .+_database already exists/u);
  assert.deepEqual(owned(), shipped);
  rmSync(join(app, 'volume'));

  // An upgrade keeps the owned files of an earlier store, and none of those reads a brief.
  rmSync(join(app, 'owned/brief.ts'));
  for (const file of ['store.config.ts', 'market.config.ts', 'copy.ts'].map(name => join(app, 'owned', name)))
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^import \{ (?:brief, briefKey|hasBrief) \} from '\.\/brief\.ts';$/mu, 'const brief: any = null, briefKey = "", hasBrief = false;'));
  const upgraded = await up(draft());
  assert.equal(upgraded.status, 2);
  assert.match(upgraded.stderr, /^starter_brief_owned_files_missing\n/u);
  cpSync(join(root, 'owned'), join(app, 'owned'), { recursive: true });
  assert.deepEqual(owned(), shipped);

  const connected = draft();
  connected.providers.payments = 'example-pay';
  const first = await up(connected, '--json');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).configuration, 'northleaf');
  assert.match(first.stderr, /not connected by this command: payments example-pay \(uses simulator\)/u);
  const { ids, config, copy } = await selected();
  assert.deepEqual(ids, ['northleaf']);
  assert.equal(config.mode, 'test_store');
  assert.equal(config.brand.name, "North & Leaf's");
  assert.deepEqual(config.market.locales, ['en']);
  assert.deepEqual(config.offer.products.map(({ sku, unitPrice, permittedPurchaseModes }) => [sku, unitPrice, permittedPurchaseModes]), [
    ['MAGNESIUM', { amountMinor: 2900, currency: 'USD' }, ['one_time', 'subscription']], ['SHAKER', { amountMinor: 1200, currency: 'USD' }, ['one_time']]]);
  assert.deepEqual([config.offer.shippingMinor, config.offer.freeShippingFromMinor, config.offer.subscriptionDiscountBps], [500, 5000, 1000]);
  assert.deepEqual([config.offer.cadenceDays, config.offer.defaultCadenceDays], [[30, 60], 30]);
  assert.deepEqual(readFileSync(join(app, 'public', config.media.hero)), png(4));
  assert.doesNotMatch(JSON.stringify(config), /Aster|fictional/iu);
  assert.doesNotMatch(String(copy.en.termsBody), /fictional/iu);
  // The settings report shows stored values. In a store from a brief its guidance must give the text that the brief takes.
  // An upgrade keeps the store's own settings file, which may be older than this guidance.
  if (reads('owned/settings-host.ts', 'soleStore')) {
    const shown = await settings(app), offer = (key: string) => shown[`offer.${key}`]!;
    for (const [key, field, written, stored] of [['shippingMinor', 'shipping.flat', '5.00', 500], ['freeShippingFromMinor', 'shipping.freeFrom', '50.00', 5000],
      ['subscriptionDiscountBps', 'plans.discountPercent', '10', 1000]] as const) {
      const [group, name] = field.split('.') as [string, string];
      assert.equal((draft() as unknown as Record<string, Record<string, unknown>>)[group]![name], written, field);
      assert.deepEqual([offer(key).value, offer(key).change], [stored, `your store brief ${field}`]);
      assert.ok(offer(key).goal.includes(`"${written}" is stored as ${stored}`), offer(key).goal);
      assert.match(offer(key).schema, /^The stored value, not the text in the brief\./u);
    }
    // Delivery prices may change with the next `up`. The discount and the market may not.
    for (const key of ['offer.shippingMinor', 'offer.freeShippingFromMinor']) assert.match(shown[key]!.goal, /\.\/lifecycle up --brief <file>/u);
    for (const key of ['offer.subscriptionDiscountBps', 'market']) assert.match(shown[key]!.goal, /a later change is refused/u);
    assert.deepEqual(['market', 'offer.maxUnits', 'legal.returnsDays'].map(key => shown[key]!.change),
      ['your store brief market', 'owned/brief-store.ts offer.maxUnits', 'owned/store.config.ts legal.returnsDays']);
    // The command takes any file name.
    assert.doesNotMatch(JSON.stringify(shown), /brief\.json/u);
    // A store without a brief keeps its places and texts.
    const plain = await settings(root);
    if (!reads('owned/brief.ts', 'hasBrief: boolean = true')) {
      assert.equal(plain['offer.shippingMinor']!.change, 'owned/store.config.ts offer.shippingMinor');
      assert.doesNotMatch(JSON.stringify(plain), /store brief|brief-store/u);
    }
  }

  const written = owned(), stable = draft();
  stable.providers.payments = 'example-pay';
  // The file may have any name.
  const second = await upFrom('spring offer.txt', stable);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /the brief is unchanged/u);
  assert.deepEqual(owned(), written);

  // Orders and subscriptions depend on these fields. The refusal names each one.
  const fixed: [string, (value: ReturnType<typeof draft>) => void][] = [
    ['store.id', value => { value.store.id = 'other'; }], ['store.mode', value => { value.store.mode = 'demo'; }],
    ['products.MAGNESIUM.price', value => { value.products[0]!.price = '30.00'; }], ['products.SHAKER.subscribable', value => { value.products[1]!.subscribable = true; }],
    ['products \\(order or number\\)', value => { value.products.reverse(); }], ['plans', value => { value.plans.discountPercent = '11'; }],
    ['market', value => { value.market.timezone = 'UTC'; }],
  ];
  for (const [field, change] of fixed) {
    const value = structuredClone(stable);
    change(value);
    const refused = await up(value);
    assert.equal(refused.status, 2, field);
    assert.match(refused.stderr, new RegExp(`starter_brief_change_refused\\nObserved: The brief changes .*${field}`, 'u'), field);
    assert.deepEqual(owned(), written, field);
  }

  const next = structuredClone(stable);
  next.brand.hero = { ...next.brand.hero, image: 'other.html', title: 'A calmer day' };
  next.shipping.flat = '6.00';
  const changed = await up(next);
  assert.equal(changed.status, 0, changed.stderr);
  const after = (await selected()).config;
  assert.deepEqual([after.copy.heroTitle.en, after.offer.shippingMinor], ['A calmer day', 600]);
  assert.deepEqual(readFileSync(join(app, 'public', after.media.hero)), png(5));
  assert.match(after.media.hero, /\.png$/u, 'the content decides the extension, because the server sets the media type from it');
  assert.equal(existsSync(join(app, 'public', config.media.hero)), false);

  // Before the database exists every field may change, and the browser proof follows.
  rmSync(join(app, 'volume'));
  next.products[0]!.sku = 'MAG-60';
  assert.equal((await up(next)).status, 0);
  assert.equal(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).buyer.address_region, 'NY', 'a checkout in the United States needs a state');
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=MAG-60%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });
});
