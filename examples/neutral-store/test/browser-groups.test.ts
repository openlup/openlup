import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserGroupConfigurations, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, catalogueProductsGroupIndex, journeySelections, remainderGroupIndex, storefrontProofGroupIndex, storefrontProofFiles, storefrontProofPlaywrightArguments } from '../browser-groups.mjs';
import { readStorefrontProof } from '../browser/storefront-proof-kit.ts';
import { readClientUnit } from '../client-unit.mjs';
import { configurations } from '../owned/store.config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function matches(selection: string[], title: string) {
  const pattern = (flag: string) => {
    const index = selection.indexOf(flag);
    if (index < 0) return null;
    const value = selection[index + 1]!;
    // Mirror Playwright's forceRegExp without the stateful g flag.
    const match = value.match(/^\/(.*)\/([gi]*)$/);
    return match ? new RegExp(match[1]!, match[2]!.replaceAll('g', '')) : new RegExp(value, 'i');
  };
  return (pattern('--grep')?.test(title) ?? true) && !(pattern('--grep-invert')?.test(title) ?? false);
}
const groupsOf = (title: string) => browserJourneyGroups.flatMap((group, index) => matches(group, title) ? [index] : []);

test('the named groups and remainder partition journey titles', () => {
  assert.equal(browserJourneyGroups.length, 11);
  for (const title of ['database subscription care pause', 'database subscription care en: portal recovery', 'database subscription care en: recovery extension payment', 'database subscription care en: operator operations refund', 'database subscription care en: returns portal request', 'database subscription care pl: payment guidance refusal', 'database subscription care en: shipment operations label', 'database subscription care pl: account preferences saved selection', 'database subscription care en: payment retry replay', 'database subscription care pl: embedded browser handoff', 'en: follows T01', 'sandbox purchase']) {
    assert.equal(browserJourneyGroups.filter(group => matches(group, title)).length, 1);
  }
  assert.ok(matches(browserJourneyGroups[0]!, 'database subscription care pause'));
  for (const pattern of ['operator operations ', 'returns portal ', 'shipment operations ']) {
    assert.ok(matches(browserJourneyGroups[3]!, `database subscription care en: ${pattern}command`));
  }
  for (const pattern of ['payment guidance ', 'account preferences ', 'embedded browser ', 'billing profiles ']) {
    assert.ok(matches(browserJourneyGroups[4]!, `database subscription care pl: ${pattern}selection`));
  }
  assert.ok(matches(browserJourneyGroups[5]!, 'database subscription care en: payment retry replay'));
  assert.equal(browserJourneyGroups.filter(group => matches(group, 'database subscription care en: billing profiles invoice')).length, 1);
  assert.ok(matches(browserJourneyGroups[remainderGroupIndex]!, 'sandbox purchase'));
});

test('one additional specific pattern partitions a nested journey without duplicating or losing it', () => {
  const groups = journeySelections(['database subscription care', 'portal ']);
  const titles = ['database subscription care pause', 'database subscription care en: portal recovery', 'sandbox purchase'];
  for (const [index, title] of titles.entries()) {
    assert.deepEqual(groups.map(group => matches(group, title)), titles.map((_, candidate) => candidate === index));
  }
});

test('T7 rows 1-4 and 9: the storefront proof is group 6, and the remainder is group 10', () => {
  assert.equal(storefrontProofGroupIndex, 6);
  assert.equal(remainderGroupIndex, 10);
  for (const prefix of ['', 'owned client: ']) {
    const title = `supplements browser/checkout-expected-total.spec.ts ${prefix}subscription review keeps the second and regular charges through settlement`;
    assert.deepEqual(groupsOf(title), [storefrontProofGroupIndex]);
  }
  // Playwright greps the project, the file path relative to testDir and the titles.
  for (const title of ['storefront proof lost_response_reload at 1280', 'supplements browser/storefront-runner.spec.ts storefront proof decline_retry at 390']) {
    assert.deepEqual(groupsOf(title), [6], title);
  }
  for (const title of ['page handle: clears client state', 'lost response: reload keeps one order', 'checkout controller: resumes',
    'storefront anchors: payment status', 'sandbox purchase', 'coffee browser/storefront-anchors.spec.ts storefront anchors: checkout form']) {
    assert.deepEqual(groupsOf(title), [remainderGroupIndex], title);
  }
  const pinned: Array<[string, number]> = [['database subscription care pause', 0], ['database subscription care en: portal recovery', 1],
    ['database subscription care en: recovery extension payment', 2],
    ['database subscription care starter renewal CLI separates disabled, busy and idle before settling one due renewal', 2],
    ['database subscription care en: returns portal request', 3],
    ['database subscription care pl: embedded browser handoff', 4], ['database subscription care en: payment retry replay', 5]];
  for (const [title, index] of pinned) assert.deepEqual(groupsOf(title), [index], title);
});

test('reminders use the renewal database and escalation shares the operator database', () => {
  const care = 'browser/acquisition.spec.ts database subscription care';
  for (const project of Object.keys(configurations)) {
    for (const locale of ['en', 'pl']) {
      const prefix = `${project} ${care} ${locale}: captured subscription.`;
      assert.deepEqual(groupsOf(`${prefix}renewal_upcoming targets the owned subscription through sign-in`), [2]);
      assert.deepEqual(groupsOf(`${prefix}renewal_at_risk targets the owned subscription through sign-in`), [0]);
    }
    assert.deepEqual(groupsOf(`${project} ${care} operator escalation uses configured recipients and narrow captured fields`), [3]);
  }
});

test('only the catalogue spec path selects the catalogue group', () => {
  assert.equal(catalogueProductsGroupIndex, 9);
  assert.deepEqual(groupsOf('coffee browser/catalogue-products.spec.ts catalogue journey'), [catalogueProductsGroupIndex]);
  assert.deepEqual(groupsOf('COFFEE BROWSER/CATALOGUE-PRODUCTS.SPEC.TS CATALOGUE JOURNEY'), [catalogueProductsGroupIndex]);
  assert.deepEqual(groupsOf('coffee browser/journey.spec.ts mentions browser/catalogue-products.spec.ts in its title'), [remainderGroupIndex]);
});

test('only the catalogue and remainder selections prepare the template database', () => {
  for (const spec of ['us-exclusive-tax.spec.ts', 'card-payment-webhook-tax.spec.ts', 'us-subscription-rosca-cx1.spec.ts',
    'us-renewal-full-loop.spec.ts', 'native-operator.proof.ts']) {
    assert.deepEqual(groupsOf(`coffee browser/${spec} journey`), [remainderGroupIndex]);
  }
  assert.deepEqual([...browserJourneyGroups.keys()].filter(browserGroupNeedsCatalogueTemplate),
    [catalogueProductsGroupIndex, remainderGroupIndex]);
  const source = readFileSync(join(root, 'lifecycle.mjs'), 'utf8');
  assert.match(source, /databaseBrowserRecipe\(selection, browserGroupNeedsCatalogueTemplate\(index\)/u);
});

test('the proof database gets the delivery alignment and the manual parcel port that the installer gives a store', () => {
  // Without both a store that declares alignment sells no subscription, so a proof would open an empty catalogue.
  const source = readFileSync(join(root, 'lifecycle.mjs'), 'utf8');
  const recipe = source.slice(source.indexOf('async function databaseBrowserRecipe('));
  const seeded = recipe.indexOf('await applyDemoSeed(config'), aligned = recipe.indexOf('await installDemonstrationAlignment(config, true,');
  const port = recipe.indexOf('await installManualFulfillmentPort(');
  assert.ok(seeded > 0 && aligned > seeded && port > aligned && port < recipe.indexOf("resolve(moduleDir, 'host/server.ts')"));
});

// Each title of a database journey in the acquisition spec, as Playwright greps it, with `${locale}` read as both locales.
async function acquisitionTitles(): Promise<string[]> {
  const source = await readFile(join(root, 'browser/acquisition.spec.ts'), 'utf8');
  const titles = [...source.matchAll(/\btest\(`([^`]+)`/gu)].map(match => match[1]!);
  return titles.flatMap(title => title.includes('${locale}') ? ['en', 'pl'].map(locale => title.replaceAll('${locale}', locale)) : [title])
    .map(title => `supplements browser/acquisition.spec.ts database subscription care ${title}`);
}

test('shift access runs with payment retry so the portal cancellations fit the checkout quota', async () => {
  const titles = await acquisitionTitles();
  for (const locale of ['en', 'pl']) {
    const portal = titles.filter(title => title.includes(` ${locale}: portal `));
    const shift = portal.filter(title => title.includes('portal shift access '));
    const transfer = portal.filter(title => title.includes('portal exception transfer '));
    assert.equal(transfer.length, 1);
    assert.deepEqual(groupsOf(transfer[0]!), [5]);
    const cancellations = portal.filter(title => title.includes(' cancellation '));
    assert.equal(shift.length, 1);
    assert.equal(cancellations.length, 2);
    assert.deepEqual(groupsOf(shift[0]!), [5]);
    for (const title of cancellations) assert.deepEqual(groupsOf(title), [1], title);
  }
});

test('the pending-attempt journeys run in groups of their own, so subscription care keeps its time and checkout quota', async () => {
  const titles = await acquisitionTitles();
  const pending = titles.filter(title => / (?:en|pl): (?:pending attempt |pending recreated attempt |payment status before a first attempt )/u.test(title));
  assert.equal(pending.length, 28, 'fourteen pending-attempt journeys in each locale');
  for (const title of titles) assert.equal(groupsOf(title).length, 1, title);
  // Group 8 takes the late-settlement, 60-reading, tokenless-loop and shown-twice journeys; group 7 takes the rest.
  const second = / (?:en|pl): pending attempt (?:re-read shows the late settlement |after 60 readings |loop reading without a token |shown twice )/u;
  assert.equal(pending.filter(title => second.test(title)).length, 10);
  for (const title of pending) assert.deepEqual(groupsOf(title), [second.test(title) ? 8 : 7], title);
  // Only the reschedule and first-parcel journeys, two agreements each, and the stock count journey, four orders,
  // share a pending-attempt group from this spec:
  // care and portal have no room for their creates.
  const guests = new Set<string>();
  for (const locale of ['en', 'pl']) {
    for (const name of ['reschedule submits the chosen date',
      'portal operator prepares the first parcel or releases a renewal that waits for one',
      'a new count sells units again after a handover, and a handover during the count asks for another']) {
      const journey = `browser/acquisition.spec.ts database subscription care ${locale}: ${name}`;
      const expected = `supplements ${journey}`;
      assert.equal(titles.filter(title => title === expected).length, 1, expected);
      guests.add(expected);
      for (const project of Object.keys(configurations)) assert.deepEqual(groupsOf(`${project} ${journey}`), [8], project);
    }
  }
  for (const title of titles.filter(title => !pending.includes(title) && !guests.has(title))) {
    assert.ok(groupsOf(title)[0]! < 7 || groupsOf(title)[0] === remainderGroupIndex, title);
  }
  for (const title of pending) assert.ok(!matches(browserJourneyGroups[0]!, title), title);
  // The subscription reviewed-total journey and its creates run in the second pending-attempt group's database.
  assert.deepEqual(groupsOf('supplements browser/checkout-expected-total.spec.ts subscription checkout refuses a total that moved after review'), [8]);
  assert.deepEqual(groupsOf('supplements browser/checkout-expected-total.spec.ts one-time checkout reconfirms after changed total'), [4]);
  // Their owned-client copies run in the native scaffold invocation; in these groups they skip without the scaffold.
  assert.deepEqual(groupsOf('supplements browser/checkout-expected-total.spec.ts owned client: subscription checkout refuses a total that moved after review'), [8]);
  assert.deepEqual(groupsOf('supplements browser/checkout-expected-total.spec.ts owned client: one-time checkout reconfirms after changed total'), [4]);
  // The proof scenario of the same name stays in the proof group.
  assert.deepEqual(groupsOf('storefront proof reload_pending_attempt at 1280'), [storefrontProofGroupIndex]);
});

test('T7 rows 5-6: only the proof group narrows the configurations it installs', () => {
  const all = ['first', 'second'];
  assert.deepEqual(browserGroupConfigurations(storefrontProofGroupIndex, 'second', all), ['second']);
  for (const index of browserJourneyGroups.keys()) {
    if (index !== storefrontProofGroupIndex) assert.deepEqual(browserGroupConfigurations(index, 'second', all), all, String(index));
  }
  // Every other group installs every configuration even when no proof configuration was read for the run.
  assert.deepEqual(browserGroupConfigurations(0, undefined, all), all);
  assert.throws(() => browserGroupConfigurations(storefrontProofGroupIndex, undefined, all), /starter_browser_storefront_proof_configuration_required/);
});

// T5 row 11: the full proof runs the owned specs it promises (no title filter, which would leave out their titles); a
// scenario id narrows the run to that scenario's runner tests.
test('T5 row 11: proof:postgres runs the runner spec and every owned spec, and --scenario narrows to the runner tests', () => {
  const app = '/tmp/store [1]/owned';
  for (const managed of [app, join(app, '_managed')]) {
    const runner = join(managed, 'browser/storefront-runner.spec.ts');
    const own = join(app, 'owned/browser/custom/checkout.spec.ts');
    const files = storefrontProofPlaywrightArguments(undefined, managed);
    const selected = (path: string) => files.some(pattern => new RegExp(pattern).test(path));
    const expectations = join(managed, 'browser/commerce-expectations.spec.ts');
    assert.ok(storefrontProofFiles(managed).expectations.test(expectations));
    assert.ok(!selected(expectations));
    assert.ok(selected(runner));
    assert.ok(selected(own));
    assert.ok(selected(join(app, 'owned/browser/custom.spec.ts')));
    assert.ok(!selected(join(app, 'browser/journey.spec.ts')));
    assert.ok(!selected(join(app, 'other/owned/browser/checkout.spec.ts')));
    const narrowed = storefrontProofPlaywrightArguments('decline_retry', managed);
    assert.deepEqual(narrowed, ['--grep', 'storefront proof decline_retry ', files[0]]);
    assert.ok(!new RegExp(narrowed[2]!).test(join(app, 'owned/browser/storefront-runner.spec.ts')));
    assert.equal(matches(narrowed, 'storefront proof decline_retry at 1280'), true);
    assert.equal(matches(narrowed, 'storefront proof decline_retry_later at 1280'), false);
  }
});

test('T7 row 7: the database configuration accepts one or more unique known hosts and refuses every other hosts file', async () => {
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, 'database-hosts-'));
  try {
    mkdirSync(join(directory, '.context'));
    const allowed = readClientUnit()
      ? (await readStorefrontProof(directory, 'postgres_sandbox')).proofFile.configurations
      : Object.keys(configurations);
    const [first, second] = allowed as [string, string | undefined];
    const excluded = Object.keys(configurations).find(id => !allowed.includes(id));
    const host = (id: string, port: number) => ({ id, baseURL: `http://127.0.0.1:${port}` });
    const rows: Array<[string, unknown, boolean]> = [
      ['one entry', [host(first, 4401)], true],
      // A store with one active configuration has no second host to accept.
      ...(second === undefined ? [] : [['two entries', [host(first, 4401), host(second, 4402)], true] as [string, unknown, boolean]]),
      ...(excluded === undefined ? [] : [['a configuration outside the active proof selection', [host(excluded, 4401)], false] as [string, unknown, boolean]]),
      ['no entry', [], false],
      ['a duplicate id', [host(first, 4401), host(first, 4402)], false],
      ['an unknown id', [host('unknown-configuration', 4401)], false],
      ['a non-loopback origin', [{ id: first, baseURL: 'http://example.test:4401' }], false],
    ];
    for (const [label, hosts, accepted] of rows) {
      writeFileSync(join(directory, '.context/database-ui-hosts.json'), JSON.stringify(hosts));
      const result = spawnSync(process.execPath, ['--input-type=module', '--eval',
        `const { default: config } = await import(${JSON.stringify(join(root, 'playwright.database.config.ts'))});
         console.log(JSON.stringify(config.projects.map(project => project.name)));`], { cwd: directory, encoding: 'utf8' });
      if (accepted) {
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        assert.deepEqual(JSON.parse(result.stdout), (hosts as Array<{ id: string }>).map(item => item.id), label);
      } else {
        assert.notEqual(result.status, 0, label);
        assert.match(result.stderr, /starter_database_ui_hosts_required/, label);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
