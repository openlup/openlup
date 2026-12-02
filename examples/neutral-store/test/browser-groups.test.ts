import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserGroupConfigurations, browserGroupNeedsCatalogueTemplate, browserJourneyGroups, catalogueProductsGroupIndex, journeySelections, remainderGroupIndex, storefrontProofGroupIndex, storefrontProofPlaywrightArguments } from '../browser-groups.mjs';
import { configurations } from '../owned/store.config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

function matches(selection: string[], title: string) {
  const pattern = (flag: string) => {
    const index = selection.indexOf(flag);
    return index < 0 ? null : new RegExp(selection[index + 1]!);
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
  assert.deepEqual(groupsOf('coffee browser/journey.spec.ts mentions browser/catalogue-products.spec.ts in its title'), [remainderGroupIndex]);
  // Playwright greps the project, the file path relative to testDir and the titles.
  for (const title of ['storefront proof lost_response_reload at 1280', 'supplements browser/storefront-runner.spec.ts storefront proof decline_retry at 390']) {
    assert.deepEqual(groupsOf(title), [6], title);
  }
  for (const title of ['page handle: clears client state', 'lost response: reload keeps one order', 'checkout controller: resumes',
    'storefront anchors: payment status', 'sandbox purchase', 'coffee browser/storefront-anchors.spec.ts storefront anchors: checkout form']) {
    assert.deepEqual(groupsOf(title), [remainderGroupIndex], title);
  }
  const pinned: Array<[string, number]> = [['database subscription care pause', 0], ['database subscription care en: portal recovery', 1],
    ['database subscription care en: recovery extension payment', 2], ['database subscription care en: returns portal request', 3],
    ['database subscription care pl: embedded browser handoff', 4], ['database subscription care en: payment retry replay', 5]];
  for (const [title, index] of pinned) assert.deepEqual(groupsOf(title), [index], title);
});

type ListedSuite = {
  title: string;
  suites?: ListedSuite[];
  specs: { title: string; tags: string[]; tests: { projectName: string }[] }[];
};

function listedTitles(suite: ListedSuite, parents: string[] = []): string[] {
  const path = [...parents, suite.title];
  return [
    ...suite.specs.flatMap(spec => spec.tests.map(({ projectName }) =>
      [projectName, ...path, spec.title, ...spec.tags.map(tag => `@${tag}`)].filter(Boolean).join(' '))),
    ...(suite.suites ?? []).flatMap(child => listedTitles(child, path)),
  ];
}

test('the installed Playwright config lists each journey in exactly one group, including the dedicated catalogue specs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'browser-journey-list-'));
  try {
    mkdirSync(join(directory, '.context'));
    const hosts = Object.keys(configurations).map((id, index) => ({ id, baseURL: `http://127.0.0.1:${4401 + index}` }));
    writeFileSync(join(directory, '.context/database-ui-hosts.json'), JSON.stringify(hosts));
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
    const result = spawnSync(process.execPath, [cli, 'test', '--config', join(root, 'playwright.database.config.ts'), '--list', '--reporter=json'],
      { cwd: directory, encoding: 'utf8', timeout: 20_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout || String(result.error));
    const { suites }: { suites: (ListedSuite & { file: string })[] } = JSON.parse(result.stdout);
    assert.equal(catalogueProductsGroupIndex, 9);
    assert.ok(suites.some(suite => suite.file === 'browser/catalogue-products.spec.ts'));
    for (const suite of suites) {
      for (const title of listedTitles(suite)) {
        const groups = groupsOf(title);
        assert.equal(groups.length, 1, title);
        assert.equal(groups[0] === catalogueProductsGroupIndex, suite.file === 'browser/catalogue-products.spec.ts', title);
      }
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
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

// Each title of a database journey in the acquisition spec, as Playwright greps it, with `${locale}` read as both locales.
async function acquisitionTitles(): Promise<string[]> {
  const source = await readFile(join(root, 'browser/acquisition.spec.ts'), 'utf8');
  const titles = [...source.matchAll(/\btest\(`([^`]+)`/gu)].map(match => match[1]!);
  return titles.flatMap(title => title.includes('${locale}') ? ['en', 'pl'].map(locale => title.replaceAll('${locale}', locale)) : [title])
    .map(title => `supplements browser/acquisition.spec.ts database subscription care ${title}`);
}

test('the pending-attempt journeys run in groups of their own, so subscription care keeps its time and checkout quota', async () => {
  const titles = await acquisitionTitles();
  const pending = titles.filter(title => / (?:en|pl): (?:pending attempt |pending recreated attempt |payment status before a first attempt )/u.test(title));
  assert.equal(pending.length, 28, 'fourteen pending-attempt journeys in each locale');
  for (const title of titles) assert.equal(groupsOf(title).length, 1, title);
  // Group 8 takes the late-settlement, 60-reading, tokenless-loop and shown-twice journeys; group 7 takes the rest.
  const second = / (?:en|pl): pending attempt (?:re-read shows the late settlement |after 60 readings |loop reading without a token |shown twice )/u;
  assert.equal(pending.filter(title => second.test(title)).length, 10);
  for (const title of pending) assert.deepEqual(groupsOf(title), [second.test(title) ? 8 : 7], title);
  // No other journey moves into a pending-attempt group.
  for (const title of titles.filter(title => !pending.includes(title))) assert.ok(groupsOf(title)[0]! < 7 || groupsOf(title)[0] === remainderGroupIndex, title);
  for (const title of pending) assert.ok(!matches(browserJourneyGroups[0]!, title), title);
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
  assert.deepEqual(storefrontProofPlaywrightArguments(undefined), ['browser/storefront-runner.spec.ts', 'owned/browser/']);
  const narrowed = storefrontProofPlaywrightArguments('decline_retry');
  assert.deepEqual(narrowed, ['--grep', 'storefront proof decline_retry ', 'browser/storefront-runner.spec.ts']);
  assert.equal(matches(narrowed, 'storefront proof decline_retry at 1280'), true);
  assert.equal(matches(narrowed, 'storefront proof decline_retry_later at 1280'), false);
});

test('T7 row 7: the database configuration accepts one or more unique known hosts and refuses every other hosts file', () => {
  const [first, second] = Object.keys(configurations) as [string, string | undefined];
  const host = (id: string, port: number) => ({ id, baseURL: `http://127.0.0.1:${port}` });
  const rows: Array<[string, unknown, boolean]> = [
    ['one entry', [host(first, 4401)], true],
    // A store with one configuration has no second host to accept.
    ...(second === undefined ? [] : [['two entries', [host(first, 4401), host(second, 4402)], true] as [string, unknown, boolean]]),
    ['no entry', [], false],
    ['a duplicate id', [host(first, 4401), host(first, 4402)], false],
    ['an unknown id', [host('unknown-configuration', 4401)], false],
    ['a non-loopback origin', [{ id: first, baseURL: 'http://example.test:4401' }], false],
  ];
  const scratch = join(root, '.context');
  mkdirSync(scratch, { recursive: true });
  const directory = mkdtempSync(join(scratch, 'database-hosts-'));
  try {
    mkdirSync(join(directory, '.context'));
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
