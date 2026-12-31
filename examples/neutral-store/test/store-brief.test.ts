import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { env as processEnv, pid } from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGuardedEmailTransport, createInMemoryEmailTransport } from '@openlup/platform/communications';
import { createCheckoutRecoveryDelivery } from '../host/checkout-recovery.ts';
import { createStoreEmailDelivery } from '../host/email-delivery.ts';
import { resolveEffectiveBriefProviders, resolveProviderBindingStatus } from '../host/native-composition.ts';
import { identityMail } from '../host/order-mail.ts';
import { referenceCardProvider, usesExplicitLocalTestTaxTable } from '../host/us-exclusive-tax.ts';
import { prepareBrief } from '../installation/brief.ts';
import { installationReport } from '../installation/refusals.ts';
import { buildShippedProofFromConfigurations } from '../browser/storefront-proof-kit.ts';
import { assertConfig, type StoreConfig } from '../shared/config.ts';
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
    brand: { name: "North &\nLeaf's", strapline: 'Daily supplements', description: 'A small team.', supportEmail: 'help@northleaf.example',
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
  cpSync(join(app, 'docker'), join(app, 'docker-stub.mjs'));
  writeFileSync(join(app, 'hero.png'), png(4));
  writeFileSync(join(app, 'other.html'), png(5));
  const io = () => existsSync(join(app, 'io')) ? readFileSync(join(app, 'io'), 'utf8') : '';
  const owned = () => Object.fromEntries(['owned', 'public/media'].flatMap(folder => readdirSync(join(app, folder), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name))).map(path => [path, createHash('sha256').update(readFileSync(path)).digest('hex')]));
  /** Runs the real settings command of the installed platform package. */
  const cli = createRequire(import.meta.url).resolve.paths('@openlup/platform')!.map(folder => join(folder, '@openlup/platform/src/lifecycle/openlup.mjs')).find(file => existsSync(file));
  assert.ok(cli, 'the installed platform package has the openlup command');
  const settings = async (cwd: string, ...args: string[]) => {
    const { stdout, stderr } = await children.run(process.execPath, [cli, 'settings', ...args, '--app', './owned/settings-host.ts'], { cwd });
    assert.ok(stdout, stderr);
    return stdout;
  };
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
  assert.match(first.stderr, /not connected by this command: payments example-pay \(unbound; refuses until bound\)/u);
  const { ids, config, copy } = await selected();
  assert.deepEqual(ids, ['northleaf']);
  assert.equal(config.mode, 'test_store');
  // The store keeps both lines. A mail subject has one, or the test sender refuses the mail.
  assert.equal(config.brand.name, "North &\nLeaf's");
  assert.equal(config.purchase.recoveryMessage.subject.en, "Complete your North & Leaf's order");
  for (const [mode, state] of [['test', 'accepted'], ['capture', 'captured']] as const) {
    const sent: string[] = [], inbox = createInMemoryEmailTransport();
    const delivery = createStoreEmailDelivery({
      env: { OPENLUP_EMAIL_MODE: mode, OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: 'buyer@example.test', OPENLUP_EMAIL_API_KEY: 'synthetic-key' },
      receipts: { async readReceipt() { return null; }, async recordFailed(input) { return { ...input, state: 'failed', attemptCount: 1, deliveryReference: null }; },
        async recordAccepted(input) { return { ...input, state: 'accepted', attemptCount: 1, errorCode: null }; } },
      createTransport: policy => createGuardedEmailTransport({ policy, providerKind: 'synthetic', send: async message => { sent.push(message.subject); return inbox.send(message); } }),
    });
    await createCheckoutRecoveryDelivery('http://127.0.0.1:4319', async ({ email, subject, body, orderRef }) => {
      const result = await delivery.send({ messageKey: orderRef, templateReference: 'recovery', recipient: email, subject, body }, async () => { sent.push(subject); });
      assert.equal(result.state, state);
    })({ email: 'buyer@example.test', rawToken: 'synthetic', orderRef: 'order', expiresAt: '2030-01-01T00:00:00.000Z', locale: config.market.defaultLocale,
      context: { config, actor: { customerRef: null, operatorRef: null }, commandKey: 'test' } });
    // Other mails name the brand only in the body.
    const signIn = identityMail(config, delivery, join(home, mode));
    for (const actor of ['customer', 'operator'] as const)
      assert.equal(await signIn.send(actor, { email: 'buyer@example.test', expiresAt: '2030-01-01T00:00:00.000Z', token: 'synthetic' }), true);
    assert.deepEqual(sent, ["Complete your North & Leaf's order", ...(mode === 'test' ? ['Sign-in code', 'Operator sign-in code'] : [])]);
  }
  assert.deepEqual(config.market.locales, ['en']);
  assert.deepEqual(config.offer.products.map(({ sku, unitPrice, permittedPurchaseModes }) => [sku, unitPrice, permittedPurchaseModes]), [
    ['MAGNESIUM', { amountMinor: 2900, currency: 'USD' }, ['one_time', 'subscription']], ['SHAKER', { amountMinor: 1200, currency: 'USD' }, ['one_time']]]);
  assert.deepEqual([config.offer.shippingMinor, config.offer.freeShippingFromMinor, config.offer.subscriptionDiscountBps], [500, 5000, 1000]);
  assert.deepEqual([config.offer.cadenceDays, config.offer.defaultCadenceDays], [[30, 60], 30]);
  assert.deepEqual(readFileSync(join(app, 'public', config.media.hero)), png(4));
  assert.doesNotMatch(JSON.stringify(config), /Aster|ASTER-|fictional|demo-acquisition|captured-demo/iu);
  assert.doesNotMatch(String(copy.en.termsBody), /fictional/iu);
  // The settings commands show stored values. In a store from a brief their guidance must give the text that the brief takes.
  // An upgrade keeps the store's own settings file, which may be older than this guidance.
  if (reads('owned/settings-host.ts', 'soleStore')) {
    for (const [key, group, name, written, stored] of [['offer.shippingMinor', 'shipping', 'flat', '5.00', 500], ['offer.freeShippingFromMinor', 'shipping', 'freeFrom', '50.00', 5000],
      ['offer.subscriptionDiscountBps', 'plans', 'discountPercent', '10', 1000]] as const) {
      assert.equal((draft()[group] as Record<string, unknown>)[name], written);
      const shown = await settings(app, 'show', key);
      assert.ok(shown.includes(`Change: your store brief ${group}.${name}\n`) && shown.includes(`"${written}" is stored as ${stored}`) && shown.includes(`"value":${stored}}`), shown);
      assert.match(shown, /The stored value, not the text in the brief\./u);
      // Delivery prices may change with the next `up`. The discount may not.
      assert.equal(shown.includes('./lifecycle up --brief <file>'), group === 'shipping', shown);
      assert.equal(shown.includes('a later change is refused'), group === 'plans', shown);
    }
    // The command takes any file name. A store without a brief keeps its places and texts.
    assert.doesNotMatch(await settings(app, 'list', '--json'), /brief\.json/u);
    assert.doesNotMatch(await settings(root, 'list', '--json'), /store brief|brief-store/u);
    assert.match(await settings(root, 'show', 'offer.shippingMinor'), /Change: owned\/store\.config\.ts offer\.shippingMinor\n/u);
  }

  assert.ok(readFileSync(join(app, 'owned/brief.ts'), 'utf8').startsWith("import type { StoreBrief } from '@openlup/platform/lifecycle/contracts';"));
  const written = owned(), stable = draft();
  stable.providers.payments = 'example-pay';
  // The file may have any name.
  const second = await upFrom('spring offer.txt', stable);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, /the brief is unchanged/u);
  assert.deepEqual(owned(), written);

  // Orders and subscriptions depend on these fields. Keep one CLI refusal proof and verify the remaining kept() diffs in-process.
  const fixed: [string, (value: ReturnType<typeof draft>) => void][] = [
    ['store.id', value => { value.store.id = 'other'; }], ['store.mode', value => { value.store.mode = 'demo'; }],
    ['products.MAGNESIUM.price', value => { value.products[0]!.price = '30.00'; }], ['products.SHAKER.subscribable', value => { value.products[1]!.subscribable = true; }],
    ['products.MAGNESIUM.oneTime', value => { value.products[0]!.oneTime = false; }],
    ['products \\(order or number\\)', value => { value.products.reverse(); }], ['plans', value => { value.plans.discountPercent = '11'; }],
    ['tax\\.mode', value => { value.tax.mode = 'us_exclusive_test_table'; value.providers.tax = 'local-test-table'; }],
    ['market', value => { value.market.timezone = 'UTC'; }],
  ];
  const [cliFixed, ...inProcessFixed] = fixed;
  {
    const [field, change] = cliFixed!;
    const value = structuredClone(stable);
    change(value);
    const refused = await up(value);
    assert.equal(refused.status, 2, field);
    assert.match(refused.stderr, new RegExp(`starter_brief_change_refused\\nObserved: The brief changes .*${field}`, 'u'), field);
    assert.deepEqual(owned(), written, field);
  }
  for (const [field, change] of inProcessFixed) {
    const value = structuredClone(stable);
    change(value);
    const briefFile = join(app, 'brief.json');
    writeFileSync(briefFile, JSON.stringify(value));
    const prepared = await prepareBrief(app, briefFile);
    await assert.rejects(
      () => prepared.apply(`${project}_database`),
      (error: unknown) => new RegExp(`starter_brief_change_refused\\nObserved: The brief changes .*${field}`, 'u').test(installationReport(error) ?? ''),
      field,
    );
    assert.deepEqual(owned(), written, field);
  }

  // Equal images are one file. An image that changes after the check leaves the store as it was.
  const shared = structuredClone(stable);
  writeFileSync(join(app, 'same.png'), png(4));
  writeFileSync(join(app, 'late.png'), png(6));
  Object.assign(shared.products[0]!, { image: 'hero.png', imageAlt: 'Bottles' });
  Object.assign(shared.products[1]!, { image: 'same.png', imageAlt: 'Bottles' });
  assert.equal((await up(shared)).status, 0);
  const pictures = (await selected()).config;
  assert.deepEqual([...new Set([pictures.media.hero, ...pictures.offer.products.map(({ media }) => media)])], [config.media.hero]);
  assert.deepEqual(readdirSync(join(app, 'public/media')).filter(name => name.startsWith('brief-')), [config.media.hero.slice('/media/'.length)]);
  // The first image is new and good, so the refusal must also remove its copy.
  shared.products[0]!.image = 'other.html';
  shared.products[1]!.image = 'late.png';
  const before = owned();
  writeFileSync(join(app, 'docker'), `#!${process.execPath}
    import { writeFileSync } from 'node:fs';
    import { argv } from 'node:process';
    if (argv.includes('config')) writeFileSync('late.png', Buffer.from('${png(7).toString('base64')}', 'base64'));
    await import('./docker-stub.mjs');`, { mode: 0o755 });
  const swapped = await up(shared);
  assert.equal(swapped.status, 2, swapped.stderr);
  assert.match(swapped.stderr, /^starter_brief_image_changed\nObserved: The image late\.png is not the file that was checked\./mu);
  assert.deepEqual(owned(), before);
  cpSync(join(app, 'docker-stub.mjs'), join(app, 'docker'));
  assert.equal((await up(stable)).status, 0);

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

  // Before the database exists every field may change, and the browser proof follows (verified in-process).
  const applyUnoccupied = async (value: unknown) => {
    const briefFile = join(app, 'brief.json');
    writeFileSync(briefFile, JSON.stringify(value));
    const prepared = await prepareBrief(app, briefFile);
    await prepared.apply();
    return prepared.config;
  };
  rmSync(join(app, 'volume'));
  next.products[0]!.sku = 'MAG-60';
  await applyUnoccupied(next);
  assert.equal(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).buyer.address_region, 'NY', 'a checkout in the United States needs a state');
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=MAG-60%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });

  // The proof skips out-of-stock products when selecting an entry for each offered mode.
  const skipped = structuredClone(next);
  skipped.products[0]!.stock = 0;
  skipped.products.push({ ...structuredClone(skipped.products[0]!), slug: 'omega', sku: 'OMEGA-30', name: 'Omega', subscribable: true, stock: 5 });
  await applyUnoccupied(skipped);
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=SHAKER%3A1', subscription: '/cart?mode=subscription&line=OMEGA-30%3A1' });

  // A one-time-only brief only requires a sellable one-time product and skips leading zero-stock items.
  const oneTimeOnly = structuredClone(next);
  delete (oneTimeOnly as { plans?: unknown }).plans;
  oneTimeOnly.products[0]!.subscribable = false;
  oneTimeOnly.products[0]!.stock = 0;
  await applyUnoccupied(oneTimeOnly);
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=SHAKER%3A1' });

  // An all-zero-stock brief is valid configuration and boots cleanly, while storefront proof still fails closed until stock is replenished.
  const allEmpty = structuredClone(next);
  for (const product of allEmpty.products) product.stock = 0;
  const emptyConfig = await applyUnoccupied(allEmpty);
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=MAG-60%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });
  assert.deepEqual(emptyConfig.purchase.stock.quantities, { 'MAG-60': 0, SHAKER: 0 });
  await assert.rejects(
    buildShippedProofFromConfigurations({ [emptyConfig.id]: emptyConfig }),
    (error: { code?: string }) => error.code === 'starter_storefront_selection_unsellable',
  );
  const proofCheck = await children.run(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e',
    "import { readStorefrontProof } from './browser/storefront-proof-kit.ts'; try { await readStorefrontProof('.'); process.stdout.write('ok'); } catch (error) { process.stdout.write(String(error.code ?? error.message)); }"],
  { cwd: app });
  assert.equal(proofCheck.stdout, 'starter_storefront_selection_unsellable');

  const subscriptionEmpty = structuredClone(next);
  subscriptionEmpty.products[0]!.stock = 0;
  await applyUnoccupied(subscriptionEmpty);
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=SHAKER%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });

  // Replenishing stock restores positive-stock selection and passes storefront proof validation.
  subscriptionEmpty.products[0]!.stock = 12;
  await applyUnoccupied(subscriptionEmpty);
  assert.deepEqual(JSON.parse(readFileSync(join(app, 'owned/storefront-proof.json'), 'utf8')).routes.selectionEntry,
    { one_time: '/cart?mode=one_time&line=MAG-60%3A1', subscription: '/cart?mode=subscription&line=MAG-60%3A1' });
});

test('legacy 1.23.0 brief keeps byte-identical briefKey across occupied reapply while still refusing kept-field changes', { skip }, async t => {
  mkdirSync(join(root, '.context'), { recursive: true });
  const app = mkdtempSync(join(root, '.context/store-brief-legacy-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  for (const path of ['owned', 'shared', 'public']) cpSync(join(root, path), join(app, path), { recursive: true });
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  writeFileSync(join(app, 'hero.png'), png(4));

  const legacyInput = draft();
  const { catalogInternalGtin } = await import('@openlup/platform/catalog');
  const legacyProducts = [
    { slug: 'magnesium', sku: 'MAGNESIUM', name: 'The magnesium', description: 'About magnesium.', details: 'Details.', contents: '60 capsules',
      priceMinor: 2900, subscribable: true, stock: 25, netWeightG: 90, gtin: catalogInternalGtin(1) },
    { slug: 'shaker', sku: 'SHAKER', name: 'The shaker', description: 'About shaker.', details: 'Details.', contents: '60 capsules',
      priceMinor: 1200, subscribable: false, stock: 25, netWeightG: 90, gtin: catalogInternalGtin(2) },
  ];
  const legacyBrief = {
    format: 'openlup.brief/v1',
    store: legacyInput.store,
    brand: { ...legacyInput.brand, hero: { ...legacyInput.brand.hero, image: `/media/brief-${createHash('sha256').update(png(4)).digest('hex').slice(0, 16)}.png` } },
    market: legacyInput.market,
    products: legacyProducts,
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountBps: 1000 },
    shipping: { flatMinor: 500, freeFromMinor: 5000 },
    tax: { mode: 'not_calculated_test_only' },
    providers: legacyInput.providers,
    target: legacyInput.target,
  };
  const legacyFacts: Record<string, unknown> = {
    'store.id': legacyBrief.store.id,
    'store.mode': legacyBrief.store.mode,
    market: legacyBrief.market,
    plans: legacyBrief.plans,
    'products (order or number)': legacyProducts.map(({ sku }) => sku),
  };
  for (const { sku, slug, priceMinor, subscribable, stock, netWeightG, gtin } of legacyProducts) {
    for (const [name, value] of Object.entries({ slug, price: priceMinor, subscribable, stock, netWeightG, gtin })) {
      legacyFacts[`products.${sku}.${name}`] = value;
    }
  }
  const legacyKey = createHash('sha256').update(JSON.stringify(legacyFacts)).digest('hex').slice(0, 16);
  writeFileSync(join(app, 'owned/brief.ts'),
    `export const hasBrief = true;\nexport const brief = ${JSON.stringify(legacyBrief, null, 2)};\nexport const briefKey = '${legacyKey}';\n`);

  const briefFile = join(app, 'brief.json');
  writeFileSync(briefFile, JSON.stringify(legacyInput));
  const unchanged = await prepareBrief(app, briefFile);
  assert.equal(unchanged.config.soleStore, legacyKey);
  await unchanged.apply('legacy_database');
  assert.ok(readFileSync(join(app, 'owned/brief.ts'), 'utf8').includes(`export const briefKey: string = '${legacyKey}';`));

  const edited = structuredClone(legacyInput);
  edited.brand.hero.title = 'Steady mornings';
  edited.shipping.flat = '6.00';
  writeFileSync(briefFile, JSON.stringify(edited));
  const reapplied = await prepareBrief(app, briefFile);
  assert.equal(reapplied.config.soleStore, legacyKey);
  assert.equal(reapplied.config.copy.heroTitle.en, 'Steady mornings');
  await reapplied.apply('legacy_database');

  const beforeRefusal = readFileSync(join(app, 'owned/brief.ts'), 'utf8');
  for (const [field, mutate] of [
    ['tax\\.mode', (value: ReturnType<typeof draft>) => { value.tax.mode = 'us_exclusive_test_table'; value.providers.tax = 'local-test-table'; }],
    ['products\\.MAGNESIUM\\.oneTime', (value: ReturnType<typeof draft>) => { value.products[0]!.oneTime = false; }],
    ['products\\.MAGNESIUM\\.price', (value: ReturnType<typeof draft>) => { value.products[0]!.price = '31.00'; }],
  ] as const) {
    const mutated = structuredClone(legacyInput);
    mutate(mutated);
    writeFileSync(briefFile, JSON.stringify(mutated));
    const prepared = await prepareBrief(app, briefFile);
    await assert.rejects(
      () => prepared.apply('legacy_database'),
      (error: unknown) => new RegExp(`starter_brief_change_refused\\nObserved: The brief changes .*${field}`, 'u').test(installationReport(error) ?? ''),
      field,
    );
    assert.equal(readFileSync(join(app, 'owned/brief.ts'), 'utf8'), beforeRefusal, field);
  }
});

test('built and Vite dev owned-client SSR routes return 503 starter_configuration_unavailable when resolvePolicyConfig throws', async t => {
  mkdirSync(join(root, '.context'), { recursive: true });
  const dir = realpathSync(mkdtempSync(join(root, '.context/policy-ssr-unit-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ['client-unit.mjs', 'host', 'shared']) cpSync(join(root, path), join(dir, path), { recursive: true });
  cpSync(join(root, 'owned'), join(dir, 'owned'), {
    recursive: true,
    filter: src => src !== join(root, 'owned/client') && !src.startsWith(`${join(root, 'owned/client')}/`),
  });
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'owned/storefront-proof.json'), JSON.stringify({
    formatVersion: 1,
    host: { client: { directory: 'owned/client', buildCommand: 'vite build', outputDirectory: 'dist', paths: ['/', '/pl'] } },
  }));
  const shellHtml = '<!doctype html><html><head><title>SSR</title></head><body><div id="root"></div></body></html>';
  for (const rel of ['dist/index.html', 'owned/client/index.html', 'owned/client/dist/index.html']) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), shellHtml);
  }
  mkdirSync(join(dir, 'owned/client/src'), { recursive: true });
  writeFileSync(join(dir, 'owned/client/src/entry-server.tsx'), 'export {};\n');
  mkdirSync(join(dir, 'owned/client/dist-server'), { recursive: true });
  writeFileSync(join(dir, 'owned/client/dist-server/entry-server.js'),
    "export function renderStorefrontPage() { return { status: 200, lang: 'en', title: 'Built', canonicalUrl: null, appHtml: '<p>ok</p>', jsonLd: null, stateJson: '{}' }; }\n");

  const { pathToFileURL } = await import('node:url');
  const [{ createApplication }, { pendingBindings }, { selectConfiguration }, { routes }] = await Promise.all([
    import(pathToFileURL(join(dir, 'host/server.ts')).href) as Promise<typeof import('../host/server.ts')>,
    import(pathToFileURL(join(dir, 'host/bindings.ts')).href) as Promise<typeof import('../host/bindings.ts')>,
    import(pathToFileURL(join(dir, 'owned/store.config.ts')).href) as Promise<typeof import('../owned/store.config.ts')>,
    import(pathToFileURL(join(dir, 'shared/routes.ts')).href) as Promise<typeof import('../shared/routes.ts')>,
  ]);
  const cfg = selectConfiguration();
  const homePath = routes.home[cfg.market.defaultLocale];
  let failPolicy = false;
  const bindings = {
    ...pendingBindings(),
    resolvePolicyConfig: async (config: StoreConfig) => {
      if (failPolicy) throw new Error('policy_unavailable');
      return config;
    },
  };
  const builtServer = createApplication(bindings, cfg, 0, { dataMode: 'database' });
  const viteDevServer = createApplication(bindings, cfg, 0, { dataMode: 'database' }, undefined, {
    current: {
      root: join(dir, 'owned/client'),
      middlewares: (_req, _res, next) => next(),
      transformIndexHtml: async (_url, html) => html,
      ssrLoadModule: async () => ({
        renderStorefrontPage: () => ({
          status: 200, lang: 'en', title: 'Dev', canonicalUrl: null, appHtml: '<p>dev-ok</p>', jsonLd: null, stateJson: '{}',
        }),
      }),
      close: async () => {},
    },
  });
  await Promise.all([
    new Promise<void>(resolveListen => builtServer.listen(0, '127.0.0.1', () => resolveListen())),
    new Promise<void>(resolveListen => viteDevServer.listen(0, '127.0.0.1', () => resolveListen())),
  ]);
  t.after(async () => {
    await Promise.all([
      new Promise<void>(resolveClose => builtServer.close(() => resolveClose())),
      new Promise<void>(resolveClose => viteDevServer.close(() => resolveClose())),
    ]);
  });
  const builtPort = (builtServer.address() as { port: number }).port;
  const vitePort = (viteDevServer.address() as { port: number }).port;

  const healthyBuilt = await fetch(`http://127.0.0.1:${builtPort}${homePath}`);
  assert.equal(healthyBuilt.status, 200);
  const healthyBuiltHtml = await healthyBuilt.text();
  assert.ok(healthyBuiltHtml.includes('data-openlup-ssr') && healthyBuiltHtml.includes('<p>ok</p>'));

  const healthyDev = await fetch(`http://127.0.0.1:${vitePort}${homePath}`);
  assert.equal(healthyDev.status, 200);
  const healthyDevHtml = await healthyDev.text();
  assert.ok(healthyDevHtml.includes('data-openlup-ssr') && healthyDevHtml.includes('<p>dev-ok</p>'));

  const healthyConfig = await fetch(`http://127.0.0.1:${builtPort}/api/config`);
  assert.equal(healthyConfig.status, 200);

  failPolicy = true;
  for (const url of [
    `http://127.0.0.1:${builtPort}${homePath}`,
    `http://127.0.0.1:${vitePort}${homePath}`,
    `http://127.0.0.1:${builtPort}/api/config`,
  ]) {
    const res = await fetch(url);
    assert.equal(res.status, 503, url);
    assert.deepEqual(await res.json(), { ok: false, code: 'starter_configuration_unavailable' }, url);
  }
});

test('brief projection handles all three commercial profiles, returns, US test tax table, operator metadata, and unbound provider status', { skip }, async () => {
  const { configurationFromBrief } = await import('../owned/store.config.ts') as unknown as {
    configurationFromBrief: (value: import('@openlup/platform/lifecycle').StoreBrief, key: string) => StoreConfig;
  };
  const briefIdentity = '0000000000000001';
  const baseProduct = {
    slug: 'magnesium', sku: 'MAG-60', name: 'Magnesium', description: 'Daily capsules.',
    details: 'Details.', contents: '60 capsules', priceMinor: 2900, stock: 10, netWeightG: 90, gtin: '0000000000017',
  };
  const baseBrief = {
    format: 'openlup.brief/v1' as const,
    store: { id: 'northleaf', mode: 'test_store' as const },
    brand: {
      name: 'Northleaf', strapline: 'Daily goods', description: 'A small team.', supportEmail: 'help@northleaf.example',
      colors: { ink: '#14231b', paper: '#fbfaf6', accent: '#1f6b45', accentInk: '#ffffff', border: '#d9ddd3' },
      hero: { alt: 'Bottles', title: 'Steady', body: 'Pick a routine.' },
    },
    market: { country: 'US' as const, currency: 'USD' as const, locale: 'en' as const, timezone: 'America/New_York' },
    shipping: { flatMinor: 500, freeFromMinor: 5000 },
    tax: { mode: 'not_calculated_test_only' as const },
    providers: { payments: 'simulator', email: 'capture', tax: 'none', shipping: 'manual' },
    target: { kind: 'local' as const },
  };

  // 1. One-time only: subscriptions excluded, zero demo/supplements residue, custom returns and operator metadata preserved.
  const oneTimeConfig = configurationFromBrief({
    ...baseBrief,
    products: [{ ...baseProduct, subscribable: false, oneTime: true, permittedPurchaseModes: ['one_time'] }],
    offer: { profile: 'one_time_only', leadingMode: 'one_time', permittedPurchaseModes: ['one_time'] },
    returns: { days: 30, reasons: [{ code: 'wrong_size', label: 'Wrong size' }] },
    operator: { email: 'owner@northleaf.example' },
  }, briefIdentity);
  assertConfig(oneTimeConfig);
  assert.equal(oneTimeConfig.offer.commercialProfile, 'one_time_only');
  assert.equal(oneTimeConfig.offer.leadingMode, 'one_time');
  assert.deepEqual(oneTimeConfig.offer.permittedPurchaseModes, ['one_time']);
  assert.deepEqual(oneTimeConfig.subscriptionOffers.classic.bySku, {});
  assert.equal(oneTimeConfig.legal.returnsDays, 30);
  assert.deepEqual(oneTimeConfig.returns.reasons.map(r => [r.code, r.label.en]), [['wrong_size', 'Wrong size']]);
  assert.equal(oneTimeConfig.intendedOperatorEmail, 'owner@northleaf.example');
  assert.doesNotMatch(JSON.stringify(oneTimeConfig), /Aster|fictional|supplements|demo-acquisition|captured-demo/iu);

  // 2. Subscription-first (subscription-only SKU with oneTime: false) and US local test tax table.
  const subOnlyConfig = configurationFromBrief({
    ...baseBrief,
    products: [{ ...baseProduct, subscribable: true, oneTime: false, permittedPurchaseModes: ['subscription'] }],
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountBps: 1000 },
    offer: { profile: 'subscription_first', leadingMode: 'subscription', permittedPurchaseModes: ['subscription'] },
    tax: { mode: 'us_exclusive_test_table' },
    providers: { payments: 'simulator', email: 'capture', tax: 'local-test-table', shipping: 'manual' },
  }, briefIdentity);
  assertConfig(subOnlyConfig);
  assert.equal(subOnlyConfig.offer.commercialProfile, 'subscription_first');
  assert.equal(subOnlyConfig.offer.leadingMode, 'subscription');
  assert.deepEqual(subOnlyConfig.offer.products[0]!.permittedPurchaseModes, ['subscription']);
  assert.equal(subOnlyConfig.purchase.taxBasis, 'tax_exclusive');
  assert.equal(usesExplicitLocalTestTaxTable(subOnlyConfig), true);
  assert.equal(resolveProviderBindingStatus(subOnlyConfig).tax.bound, true);

  // 3. Backward compatibility with legacy v1 brief omitting offer, oneTime, returns, and operator.
  const legacyV1 = {
    ...baseBrief,
    products: [{ ...baseProduct, subscribable: true }],
    plans: { cadencesDays: [30], defaultCadenceDays: 30, discountBps: 500 },
  } as unknown as Parameters<typeof configurationFromBrief>[0];
  const legacyConfig = configurationFromBrief(legacyV1, briefIdentity);
  assertConfig(legacyConfig);
  assert.equal(legacyConfig.offer.commercialProfile, 'one_time_with_subscriptions');
  assert.equal(legacyConfig.offer.leadingMode, 'one_time');
  assert.deepEqual(legacyConfig.offer.products[0]!.permittedPurchaseModes, ['one_time', 'subscription']);
  assert.equal(legacyConfig.legal.returnsDays, 14);

  // 4. legal.returnsDays bounds (0..365) enforced by assertConfig.
  assertConfig({ ...oneTimeConfig, legal: { ...oneTimeConfig.legal, returnsDays: 0 } });
  assertConfig({ ...oneTimeConfig, legal: { ...oneTimeConfig.legal, returnsDays: 365 } });
  for (const invalid of [-1, 366, 14.5]) {
    assert.throws(() => assertConfig({ ...oneTimeConfig, legal: { ...oneTimeConfig.legal, returnsDays: invalid } }), /starter_configuration_invalid/);
  }

  // 5. Unbound external payment and tax providers never appear bound and never opt into local test tax table.
  const externalTaxProvider = `${referenceCardProvider}-tax`;
  const unboundExternal = configurationFromBrief({
    ...baseBrief,
    products: [{ ...baseProduct, subscribable: false, oneTime: true, permittedPurchaseModes: ['one_time'] }],
    offer: { profile: 'one_time_only', leadingMode: 'one_time', permittedPurchaseModes: ['one_time'] },
    providers: { payments: referenceCardProvider, email: 'capture', tax: externalTaxProvider, shipping: 'manual' },
  }, briefIdentity);
  assert.equal(usesExplicitLocalTestTaxTable(unboundExternal), false);
  const unboundStatus = resolveProviderBindingStatus(unboundExternal);
  assert.equal(unboundStatus.payments.bound, false);
  assert.equal(unboundStatus.payments.localDefault, false);
  assert.equal(unboundStatus.tax.bound, false);
  assert.equal(unboundStatus.tax.localDefault, false);
  const boundStatus = resolveProviderBindingStatus(unboundExternal, { paymentKind: referenceCardProvider, taxAdapterKind: `${referenceCardProvider}Tax` });
  assert.equal(boundStatus.payments.bound, true);
  assert.equal(boundStatus.tax.bound, true);
});

test('upgraded 1.23.0 brief store preserves owned files, typechecks without TS2739, refuses unbound providers, and guards unprojected brief fields', { skip, timeout: childTestTimeoutMs }, async t => {
  const children = childScope(t);
  mkdirSync(join(root, '.context'), { recursive: true });
  const app = mkdtempSync(join(root, '.context/store-brief-123-upgrade-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  for (const path of ['host', 'installation', 'owned', 'shared', 'public']) {
    cpSync(join(root, path), join(app, path), {
      recursive: true,
      filter: src => src !== join(root, 'owned/client') && !src.startsWith(`${join(root, 'owned/client')}/`),
    });
  }
  writeFileSync(join(app, 'package.json'), '{"type":"module"}');
  writeFileSync(join(app, 'hero.png'), png(4));
  const heroMedia = `/media/brief-${createHash('sha256').update(png(4)).digest('hex').slice(0, 16)}.png`;
  mkdirSync(join(app, 'public/media'), { recursive: true });
  writeFileSync(join(app, 'public', heroMedia), png(4));

  const legacyInput = draft();
  legacyInput.providers.payments = referenceCardProvider;
  const { catalogInternalGtin } = await import('@openlup/platform/catalog');
  const legacyProducts = [
    { slug: 'magnesium', sku: 'MAGNESIUM', name: 'The magnesium', description: 'About magnesium.', details: 'Details.', contents: '60 capsules',
      priceMinor: 2900, subscribable: true, stock: 25, netWeightG: 90, gtin: catalogInternalGtin(1) },
    { slug: 'shaker', sku: 'SHAKER', name: 'The shaker', description: 'About shaker.', details: 'Details.', contents: '60 capsules',
      priceMinor: 1200, subscribable: false, stock: 25, netWeightG: 90, gtin: catalogInternalGtin(2) },
  ];
  // Authentic 1.23.0 owned/brief.ts omits offer, products[].oneTime, and products[].permittedPurchaseModes.
  const legacyBrief = {
    format: 'openlup.brief/v1',
    store: legacyInput.store,
    brand: { ...legacyInput.brand, hero: { ...legacyInput.brand.hero, image: heroMedia } },
    market: legacyInput.market,
    products: legacyProducts,
    plans: { cadencesDays: [30, 60], defaultCadenceDays: 30, discountBps: 1000 },
    shipping: { flatMinor: 500, freeFromMinor: 5000 },
    tax: { mode: 'not_calculated_test_only' },
    providers: legacyInput.providers,
    target: legacyInput.target,
  };
  const legacyFacts: Record<string, unknown> = {
    'store.id': legacyBrief.store.id,
    'store.mode': legacyBrief.store.mode,
    market: legacyBrief.market,
    plans: legacyBrief.plans,
    'products (order or number)': legacyProducts.map(({ sku }) => sku),
  };
  for (const { sku, slug, priceMinor, subscribable, stock, netWeightG, gtin } of legacyProducts) {
    for (const [name, value] of Object.entries({ slug, price: priceMinor, subscribable, stock, netWeightG, gtin })) {
      legacyFacts[`products.${sku}.${name}`] = value;
    }
  }
  const legacyKey = createHash('sha256').update(JSON.stringify(legacyFacts)).digest('hex').slice(0, 16);
  const legacyBriefSource = `import type { StoreBrief } from '@openlup/platform/lifecycle';\n\n`
    + `export const hasBrief: boolean = true;\n`
    + `export const brief: StoreBrief | null = ${JSON.stringify(legacyBrief, null, 2)};\n`
    + `export const briefKey: string = '${legacyKey}';\n`;
  writeFileSync(join(app, 'owned/brief.ts'), legacyBriefSource);

  // Authentic 1.23.0 owned/brief-store.ts omits briefProviders, offer.leadingMode, oneTime, taxBasis, and custom returns.
  const legacyBriefStoreSource = `import type { StoreBrief } from '@openlup/platform/lifecycle';
import type { StoreConfig } from '../shared/config.ts';
import type { SubscriptionOffers } from '../shared/subscription-offer.ts';
import { range, set } from '../shared/policy.ts';

type StoreInput = Omit<StoreConfig, 'offer'> & { offer: Omit<StoreConfig['offer'], 'cadenceDays' | 'defaultCadenceDays'> };
const neverFree = 2_147_483_647;
const portion = 40;
const english = { locales: ['en'], defaultLocale: 'en' } as unknown as Pick<StoreConfig['market'], 'locales' | 'defaultLocale'>;

export function storeFromBrief(brief: StoreBrief, key: string, base: Omit<StoreInput, 'subscriptionEditing'>): StoreInput {
  const { store, brand, market, plans, shipping, target } = brief;
  const text = (value: string) => ({ en: value, pl: value });
  const days = plans ? set(...plans.cadencesDays as [number, ...number[]]) : set(30), defaultDays = plans?.defaultCadenceDays ?? 30;
  const sold = brief.products.filter(product => product.subscribable).map(({ sku }) => sku);
  const common = { days, defaultDays, minimumBaseUnits: 1, maximumUnits: 1782, maximumBaseLines: 12, maximumAddonLines: 12,
    bySku: Object.fromEntries(sold.map(sku => [sku, [{ days, quantities: range(1, 99, 1) }]])) };
  const subscriptionOffers: SubscriptionOffers = { classic: common, sized: common };
  const products = brief.products.map((product): StoreConfig['offer']['products'][number] => ({
    sku: product.sku, slug: product.slug, title: product.name,
    physical: { netContent: { dimension: 'mass', unit: 'openlup:g', unscaled: String(product.netWeightG), scale: 0 },
      primaryUnitIdentifier: { scheme: 'gs1:gtin', issuer: store.id, value: product.gtin! } },
    name: text(product.name), description: text(product.description), details: text(product.details),
    media: product.image ?? '/media/product.svg', mediaAlt: text(product.imageAlt ?? product.name),
    contents: product.contents, unitPrice: { amountMinor: product.priceMinor, currency: market.currency },
    permittedPurchaseModes: product.subscribable ? ['one_time', 'subscription'] : ['one_time'],
    ...(product.warning ? { prop65Warning: product.warning } : {}),
  }));
  const sizes = [...new Set(brief.products.map(product => product.netWeightG))] as [number, ...number[]];
  const lines = { maximumBaseLines: common.maximumBaseLines, maximumAddonLines: common.maximumAddonLines, maximumQuantity: 99 };
  return {
    ...base, id: store.id, mode: store.mode, soleStore: key, supportEmail: brand.supportEmail,
    ...(target.publicOrigin ? { publicOrigin: target.publicOrigin } : {}),
    brand: { name: brand.name, strapline: text(brand.strapline), description: text(brand.description) },
    theme: brand.colors,
    copy: { heroTitle: text(brand.hero.title), heroBody: text(brand.hero.body),
      offerTitle: text('Choose your products'), offerBody: text(plans ? 'Buy once, or subscribe and choose how often it arrives.' : 'Choose products and quantities.') },
    media: { hero: brand.hero.image ?? '/media/product.svg', heroAlt: text(brand.hero.alt) },
    market: { country: market.country, currency: market.currency, timezone: market.timezone, ...english },
    subscriptionOffers,
    quote: { ...base.quote, document: { ...base.quote.document, sourceRef: 'store-brief-v1' },
      acquisition: { ...base.quote.acquisition, enabled: false, graduationCadenceDays: defaultDays } },
    renewal: { ...base.renewal, population: \`store:\${store.id}\` },
    offer: { layout: 'cards', minUnits: 1, maxUnits: 12, shippingMinor: shipping.flatMinor,
      freeShippingFromMinor: shipping.freeFromMinor ?? neverFree,
      subscriptionDiscountBps: plans?.discountBps ?? 0, subscriptionRoundingQuantumMinor: 1, products },
    purchase: { ...base.purchase,
      recoveryMessage: { ...base.purchase.recoveryMessage, subject: text(\`Complete your \${brand.name.replace(/\\s*\\n\\s*/gu, ' ')} order\`),
        body: text('Use this private link to view your order and complete its payment.') },
      contact: { ...base.purchase.contact, acquisitionSource: 'store' },
      stock: { ...base.purchase.stock, quantities: Object.fromEntries(brief.products.map(({ sku, stock }) => [sku, stock])), syncRunId: 'store-brief-v1' },
      tax: { ...base.purchase.tax, legalBasis: 'Sales tax is not calculated. Test orders only.' } },
    legal: { ...base.legal, revision: 'brief-1' },
    features: { ...base.features, acquisition: false, research: false },
    subscriptionEditing: { minimumBaseUnits: 1, planDays: plans?.cadencesDays ?? [30], ...lines,
      sized: { offer: subscriptionOffers.sized, minimumCoreUnits: 1, maximumCoreLines: lines.maximumBaseLines,
        maximumAddonLines: lines.maximumAddonLines, maximumQuantity: lines.maximumQuantity,
        allowedCadences: plans?.cadencesDays ?? [30], maximumExclusions: 32, maximumCatalogExclusions: 32,
        fixedThroughCycle: 2, graduationCycle: 3, preferredSize: sizes[0], nominalSizes: sizes,
        portionModes: { full: { mode: 'full', factor: 1 }, reduced: { mode: 'reduced', factor: 0.5 } } },
      subject: { revision: 1, dailyNeed: portion / 2, currentExclusions: [], inheritedExclusions: [] },
      catalogue: products.map((product, index) => ({ ...product, groupKey: product.sku, demandPerUnit: portion, exclusions: [], isAddon: false,
        physicalSize: brief.products[index]!.netWeightG, stockQuantity: brief.products[index]!.stock })) },
  };
}
`;
  writeFileSync(join(app, 'owned/brief-store.ts'), legacyBriefStoreSource);
  // Authentic 1.23.0 owned/settings-host.ts omits policyAuthority.
  writeFileSync(join(app, 'owned/settings-host.ts'),
    readFileSync(join(app, 'owned/settings-host.ts'), 'utf8').replace(/^\s*policyAuthority: resolvePolicyAuthority\(config\),\n/mu, ''));

  // 1. tsc --noEmit passes with zero TS2739 on the untouched 1.23.0 owned/brief.ts and owned/brief-store.ts.
  const baseTsconfig = JSON.parse(readFileSync(join(root, 'tsconfig.json'), 'utf8')) as { compilerOptions: Record<string, unknown> };
  writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({
    compilerOptions: baseTsconfig.compilerOptions,
    include: ['owned/brief.ts', 'owned/brief-store.ts', 'owned/store.config.ts'],
  }, null, 2));
  const tscBin = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const typecheck = await children.run(process.execPath, [tscBin, '-p', join(app, 'tsconfig.json')], { cwd: app });
  assert.equal(typecheck.status, 0, `expected zero TS errors on 1.23.0 owned/brief.ts:\n${typecheck.stdout}\n${typecheck.stderr}`);

  // 2. Unbound external payment provider refuses zero-I/O even when 1.23.0 owned/brief-store.ts omits config.briefProviders.
  const { selectConfiguration } = await import(pathToFileURL(join(app, 'owned/store.config.ts')).href) as { selectConfiguration: () => StoreConfig };
  const legacyConfig = selectConfiguration();
  assert.equal(legacyConfig.soleStore, legacyKey);
  assert.equal(legacyConfig.briefProviders, undefined);
  const briefUrl = pathToFileURL(join(app, 'owned/brief.ts'));
  const resolvedProviders = await resolveEffectiveBriefProviders(legacyConfig, briefUrl);
  assert.deepEqual(resolvedProviders, { payments: referenceCardProvider, email: 'capture', tax: 'none', shipping: 'manual' });
  const providerStatus = resolveProviderBindingStatus({ ...legacyConfig, briefProviders: resolvedProviders });
  assert.equal(providerStatus.payments.requested, referenceCardProvider);
  assert.equal(providerStatus.payments.bound, false);
  assert.equal(providerStatus.payments.localDefault, false);
  // Independent non-brief hosts without soleStore do not read owned/brief.ts.
  const nonBriefConfig: StoreConfig = { ...legacyConfig };
  delete nonBriefConfig.soleStore;
  assert.equal(await resolveEffectiveBriefProviders(nonBriefConfig, briefUrl), undefined);

  const { runScheduledRenewal } = await import(pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href) as typeof import('../host/scheduled-renewal.ts');
  const scheduled = await runScheduledRenewal('postgresql://unreachable.invalid:1/none', legacyConfig);
  assert.equal('kind' in scheduled && scheduled.kind, 'refused');
  assert.equal('code' in scheduled && scheduled.code, 'starter_payment_provider_unbound');

  // 3. prepareBrief accepts unchanged 1.23.0 briefs and text edits against untouched 1.23.0 owned/brief-store.ts.
  const briefFile = join(app, 'brief.json');
  writeFileSync(briefFile, JSON.stringify(legacyInput));
  const unchanged = await prepareBrief(app, briefFile);
  assert.equal(unchanged.config.soleStore, legacyKey);
  const edited = structuredClone(legacyInput);
  edited.brand.hero.title = 'Steady mornings';
  edited.shipping.flat = '6.00';
  writeFileSync(briefFile, JSON.stringify(edited));
  const editedPrepared = await prepareBrief(app, briefFile);
  assert.equal(editedPrepared.config.copy.heroTitle.en, 'Steady mornings');
  assert.equal(readFileSync(join(app, 'owned/brief-store.ts'), 'utf8'), legacyBriefStoreSource);

  // 4. prepareBrief fails closed before writing when newer brief fields are not projected by old owned/brief-store.ts.
  const unprojectedCases: [string, (value: ReturnType<typeof draft>) => void, readonly string[]][] = [
    ['offer.leadingMode', value => { Object.assign(value, { offer: { leadingMode: 'subscription' } }); }, ['offer.leadingMode']],
    ['products.MAGNESIUM.oneTime', value => { value.products[0]!.oneTime = false; }, ['offer.leadingMode', 'products.MAGNESIUM.oneTime']],
    ['tax.mode', value => { value.tax.mode = 'us_exclusive_test_table'; value.providers.tax = 'local-test-table'; }, ['tax.mode']],
    ['returns', value => { Object.assign(value, { returns: { days: 30, reasons: [{ code: 'wrong_size', label: 'Wrong size' }] } }); }, ['returns.days', 'returns.reasons']],
    ['operator.email', value => { Object.assign(value, { operator: { email: 'owner@northleaf.example' } }); }, ['operator.email']],
  ];
  for (const [label, mutate, expectedFields] of unprojectedCases) {
    const candidate = structuredClone(legacyInput);
    mutate(candidate);
    writeFileSync(briefFile, JSON.stringify(candidate));
    await assert.rejects(
      () => prepareBrief(app, briefFile),
      (error: unknown) => {
        const report = installationReport(error) ?? '';
        return report.includes('starter_brief_projection_outdated')
          && report.includes('owned/brief-store.ts')
          && expectedFields.every(field => report.includes(field));
      },
      label,
    );
    assert.equal(readFileSync(join(app, 'owned/brief.ts'), 'utf8'), legacyBriefSource, `${label}: owned/brief.ts unchanged`);
    assert.equal(readFileSync(join(app, 'owned/brief-store.ts'), 'utf8'), legacyBriefStoreSource, `${label}: owned/brief-store.ts unchanged`);
  }

  // 5. Prettier-style TypeScript owned/brief.ts (single quotes, unquoted keys, trailing commas, leading comment) resolves providers,
  //    while unreadable or malformed owned/brief.ts fails closed instead of falling back to simulator.
  const prettierBriefPath = join(app, 'owned/brief-prettier.ts');
  writeFileSync(prettierBriefPath, `// Note: export const brief = { example: true } is generated by lifecycle up\n`
    + `export const hasBrief = true;\n`
    + `export const brief = {\n`
    + `  store: { id: 'northleaf', mode: 'test_store', },\n`
    + `  providers: { payments: '${referenceCardProvider}', email: 'capture', tax: 'none', shipping: 'manual', },\n`
    + `};\n`);
  const prettierProviders = await resolveEffectiveBriefProviders(legacyConfig, pathToFileURL(prettierBriefPath));
  assert.deepEqual(prettierProviders, { payments: referenceCardProvider, email: 'capture', tax: 'none', shipping: 'manual' });
  assert.equal(resolveProviderBindingStatus({ ...legacyConfig, briefProviders: prettierProviders }).payments.bound, false);

  const brokenBriefPath = join(app, 'owned/brief-broken.ts');
  writeFileSync(brokenBriefPath, 'export const brief = { unclosed;\n');
  await assert.rejects(
    () => resolveEffectiveBriefProviders(legacyConfig, pathToFileURL(brokenBriefPath)),
    (error: unknown) => error instanceof Error && error.message.includes('starter_brief_providers_unreadable'),
  );
  const missingExportPath = join(app, 'owned/brief-missing-export.ts');
  writeFileSync(missingExportPath, 'export const hasBrief = true;\n');
  await assert.rejects(
    () => resolveEffectiveBriefProviders(legacyConfig, pathToFileURL(missingExportPath)),
    (error: unknown) => error instanceof Error && error.message.includes('starter_brief_providers_unreadable'),
  );
});

test('storefront v1 shares provider facts and rejects out-of-profile actions before dispatch', { skip }, async t => {
  const { pendingBindings } = await import('../host/bindings.ts');
  const { createApplication } = await import('../host/server.ts');
  const { actionPath, storefrontV1Path } = await import('../shared/action-path.ts');
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'storefront-contract-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const brief = draft();
  brief.tax.mode = 'us_exclusive_test_table';
  brief.providers.tax = 'local-test-table';
  writeFileSync(join(folder, 'hero.png'), png(4));
  writeFileSync(join(folder, 'brief.json'), JSON.stringify({ ...brief, offer: { leadingMode: 'one_time' } }));
  const { config } = await prepareBrief(root, join(folder, 'brief.json'));
  const bindings = pendingBindings();
  let calls = 0;
  const refusal = async () => { calls++; return { ok: false as const, code: 'starter_provider_unbound' }; };
  bindings.actions['checkout.create'] = Object.assign(refusal, { unboundProviderRefusal: true as const });
  const server = createApplication(bindings, config, 0, { dataMode: 'database' }, []).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  let origin = `http://127.0.0.1:${address.port}`;
  async function post(path: string, input: unknown = {}, headers: Record<string, string | undefined> = {}, target = origin) {
    const requestHeaders = new Headers({ origin: target, 'content-type': 'application/json', 'x-starter-request': '1',
      'idempotency-key': randomUUID() });
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined) requestHeaders.delete(name);
      else requestHeaders.set(name, value);
    }
    const response = await fetch(target + path, { method: 'POST', redirect: 'error', headers: requestHeaders,
      body: typeof input === 'string' ? input : JSON.stringify(input) });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return { status: response.status, body: await response.json() };
  }
  const legacy = () => post(actionPath('application.status'));
  const status = () => post(storefrontV1Path('application.status'));
  const legacyBound = async () => (await legacy()).body.value.bindings.find(
    (item: { operation: string }) => item.operation === 'checkout.create').bound;
  assert.equal(await legacyBound(), false);
  assert.equal((await status()).status, 404);
  Object.assign(bindings, { sandboxPayments: true, offlineMixedQuotes: true });
  assert.equal((await status()).status, 404);
  bindings.localStorefrontTrial = config;
  const preview = createApplication(bindings, config, 0).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => preview.close(() => resolve())));
  await once(preview, 'listening');
  const previewAddress = preview.address();
  assert.ok(previewAddress && typeof previewAddress !== 'string');
  assert.equal((await post(storefrontV1Path('application.status'), {}, {}, 'http://127.0.0.1:' + previewAddress.port)).status, 404);
  for (const providerBindings of [{ paymentRailMode: 'live' }, { paymentAdapter: {} },
    { paymentRailMode: 'test', paymentAdapter: {} }]) {
    assert.throws(() => createApplication(bindings, config, 0, { dataMode: 'database' },
      { storeOperations: [], providerBindings }), { code: 'payment_test_key_required',
      path: 'paymentAdapter' in providerBindings ? 'providerBindings.paymentAdapter' : 'providerBindings.paymentRailMode',
      fix: /createApplication/u, recheck: /application\.status/u });
  }
  assert.equal((await status()).status, 404, 'changing the marker after construction must not open the trial');
  const enabled = createApplication(bindings, config, 0, { dataMode: 'database' },
    { storeOperations: [], providerBindings: { paymentRailMode: 'test' } }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => enabled.close(() => resolve())));
  await once(enabled, 'listening');
  const active = enabled.address();
  assert.ok(active && typeof active !== 'string');
  origin = 'http://127.0.0.1:' + active.port;
  const path = storefrontV1Path('application.status');
  const old = actionPath('application.status');
  const legacyKey = { 'idempotency-key': 'legacy-command-key' };
  const missing = { 'idempotency-key': undefined };
  assert.equal((await post(old, {}, legacyKey)).status, 200);
  const oldRefusal = await post(old, {}, missing);
  assert.match(oldRefusal.body.fix, /16–100/u);
  assert.match(oldRefusal.body.docs, /own-the-client\.md$/u);
  const guide = /ownership\.md#local-storefront-http-trial$/u;
  const uuid = randomUUID();
  const otherVersion = uuid.slice(0, 14) + '5' + uuid.slice(15);
  for (const headers of [legacyKey, missing, { 'idempotency-key': otherVersion }]) {
    const answer = await post(path, 'malformed', headers);
    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, 'starter_command_identity_required');
    assert.match(answer.body.fix, /Idempotency-Key.*UUIDv4.*original/iu);
    assert.match(answer.body.docs, guide);
  }
  for (const input of ['malformed', [], { extra: 1 }]) {
    const answer = await post(path, input);
    assert.equal(answer.status, 400);
    assert.equal(answer.body.code, 'starter_input_invalid');
    assert.match(answer.body.fix, /JSON object/u);
    assert.match(answer.body.docs, guide);
  }
  const unknown = await post(storefrontV1Path('payment.simulate'), {}, legacyKey);
  assert.equal(unknown.status, 404);
  assert.match(unknown.body.fix, /application\.status/u);
  assert.match(unknown.body.docs, guide);
  assert.equal((await post(path.replace('/v1/', '/v2/'))).status, 404);
  for (const headers of [{ origin: 'https://other.example.test' }, { 'x-starter-request': undefined }, { 'content-type': 'text/plain' }]) {
    const answer = await post(path, {}, { ...headers, ...legacyKey });
    assert.equal(answer.status, 403);
    assert.match(answer.body.fix, /same.origin.*X-Starter-Request/iu);
    assert.match(answer.body.docs, guide);
    assert.match((await post(old, {}, headers)).body.fix, /shared\/transport\.ts/u);
  }
  const first = await status();
  assert.equal(first.status, 200);
  assert.equal(first.body.value.contractVersion, 'openlup.storefront/v1');
  assert.equal(first.body.value.configuration, config.id);
  const operations = first.body.value.operations;
  assert.equal(Object.keys(operations).length, 8);
  assert.deepEqual(operations['checkout.create'], { supported: true, bound: false, authorized: 'unknown', verified: 'unknown' });
  assert.equal(operations['account.read'].authorized, false);
  bindings.authenticate = async () => ({ customerRef: 'buyer', operatorRef: null, principalRef: 'principal' });
  assert.equal((await status()).body.value.operations['account.read'].authorized, true);
  bindings.authenticate = pendingBindings().authenticate;
  const denied = await post(storefrontV1Path('account.read'));
  assert.equal(denied.body.code, 'customer_session_required');
  const { managedOperations } = await import('../shared/operation-types.ts');
  const scope = 'a'.repeat(64);
  const target = { orderRef: randomUUID(), attemptRef: randomUUID(), outcome: 'captured' };
  const reached = async () => { calls++; return { ok: false as const, code: 'starter_dependency_unavailable' }; };
  bindings.actions['checkout.payment'] = reached;
  bindings.actions['checkout.continuation'] = reached;
  for (const [operation, input] of [
    ['checkout.continuation', { action: 'abandon', checkoutScope: scope, locale: 'en' }],
    ['checkout.continuation', { action: 'resume', locale: 'en' }],
    ['checkout.continuation', { action: 'resume', checkoutScope: scope }],
    ['checkout.continuation', { action: 'resume', checkoutScope: scope, locale: 'pl' }],
    ['checkout.payment', { action: 'simulate', ...target }],
    ['checkout.payment', { action: 'inspect', ...target }],
  ] as const) {
    assert.ok(managedOperations[operation].input.safeParse(input).success);
    const answer = await post(storefrontV1Path(operation), input);
    assert.equal(answer.status, 400, operation);
    assert.match(answer.body.fix, operation === 'checkout.payment' ? /inspect/u : /resume.*checkoutScope.*en/u);
    assert.equal(calls, 0);
  }
  for (const [operation, input, expected] of [
    ['checkout.paymentSimulate', {}, 404], ['payment.simulate', {}, 404], ['checkout.recovery', {}, 404],
    ['checkout.create', {}, 400], ['offer.validate', {}, 400], ['account.read', { saveOfferFor: 'another' }, 400],
    ['operator.bundle', {}, 404], ['store.proposal', {}, 404], ['application.status', { extra: 1 }, 400],
  ] as const) {
    assert.equal((await post(storefrontV1Path(operation), input)).status, expected, operation);
  }
  bindings.actions['checkout.create'] = async () => { calls++; return { ok: false, code: 'starter_input_invalid' }; };
  assert.equal(await legacyBound(), true);
  assert.equal((await status()).body.value.operations['checkout.create'].bound, true);
  bindings.sandboxPayments = false;
  assert.deepEqual(await status(), unknown);
  assert.equal((await post(storefrontV1Path('checkout.create'))).status, 404);
  assert.equal(calls, 0);
});
