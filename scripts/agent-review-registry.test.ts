import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registry from './agent-review-registry.mjs';
import * as derivedReview from './agent-review-derived.mjs';
import { admit, digest, coverageState, protectedCoveragePath, receiptBody, receiptSummary, verdict, ECONOMY_RECEIPT_MARKER, COMPRESSED_RECEIPT_MARKER } from './agent-review-decide.mjs';
import { landingMerge } from './agent-review-landing.mjs';
import { carryOverSourceReview, captureReviewRules, captureSessionCandidate, sessionMain, validateEconomySession, git as sourceGit } from './agent-review-session.mjs';
import { parseReceipt, waitNativeAdmission } from './agent-review-queue.mjs';

const { PG_CLOSURE_AXES, PG_SUITE_CLOSURES_PATH, REGISTRY_PATHS, RULE_SNAPSHOT_REGISTRY_PATHS, readRegistry, registryUnion, strictRegistryJson } = registry;
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const DAY = 86400000;
async function fixture(enabled = true, controls: string[] = [], initialFiles: Record<string, string> = {}) {
  await mkdir('.context/scratch', { recursive: true });
  const cwd = await mkdtemp(join(process.cwd(), '.context/scratch/review-economy-')); roots.push(cwd);
  const git = (...args: string[]) => execFileSync('/usr/bin/git', ['--no-replace-objects', '-C', cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim();
  const write = async (path: string, value: string) => { await mkdir(dirname(join(cwd, path)), { recursive: true }); await writeFile(join(cwd, path), value); };
  git('init', '-q', '-b', 'main'); await write('.gitignore', '.context/\n');
  if (enabled) await write('scripts/agent-review-decide.mjs', 'export const REVIEW_RULES_VERSION = 3;\n');
  for (const path of REGISTRY_PATHS) await write(path, await readFile(join(process.cwd(), path), 'utf8'));
  for (const path of controls) await write(path, await readFile(join(process.cwd(), path), 'utf8'));
  for (const [path, source] of Object.entries(initialFiles)) await write(path, source);
  await write('app.ts', 'export const before = 1;\n');
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'fixture'); return git('rev-parse', 'HEAD'); };
  const base = commit(); git('update-ref', 'refs/remotes/origin/main', base);
  await write('app.ts', 'export const before = 2;\n');
  const head = commit();
  const scratch = join(cwd, '.context/scratch'); await mkdir(scratch, { recursive: true });
  const intent = { risk: 'behavior', criteria: 'Preserve the bounded fixture outcome' };
  const request = join(scratch, 'intent.json'); await writeFile(request, JSON.stringify({ authorSessionId: 'author', intent }));
  const env: { OPENLUP_STACK_BASE?: string } = {};
  const cli = (...args: string[]) => sessionMain(args, { cwd, env });
  const state = async () => JSON.parse(await readFile(join(scratch, 'agent-review/session.json'), 'utf8'));
  let reviewer = 0;
  const report = async (patch = {}) => {
    const session = await state(); const path = join(scratch, 'report.json');
    await writeFile(path, JSON.stringify({ reviewer: `cold-${reviewer++}`, tree: session.candidate.tree, cold: true, verdict: 'PASS', findings: [], closes: [], documentation: 'Checked contributor and documentation owners; fixture claims match source.', ...patch }));
    return cli('record', path);
  };
  const review = async () => { await cli('prepare', request); await report(); await report(); return state(); };
  const mainMove = async (change: () => Promise<void>, from = base) => {
    const previous = git('rev-parse', 'HEAD'); git('checkout', '-q', '--detach', from); await change(); const main = commit();
    git('update-ref', 'refs/remotes/origin/main', main); git('checkout', '-q', '--detach', previous); return main;
  };
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return { cwd, git, write, base, head, commit, request, cli, state, report, review, mainMove, scratch, env };
}
function admitSourceReceipt(cwd: string, main: string, head: string, body: string) {
  const pr = { number: 12, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: head } };
  const api = { get: async (path: string) => path.includes('/pulls/') ? pr : path.includes('/issues/')
    ? [{ id: 1, body, user: { login: 'supervisor', type: 'User' } }]
    : path.includes('/collaborators/') ? { permission: 'write' } : { object: { sha: main } } };
  const runGit = async (cwd: string, ...args: string[]) => args.includes('fetch') ? '' : sourceGit(cwd, ...args);
  let clock = Date.now();
  return waitNativeAdmission({ cwd, api, runGit, now: () => clock, sleep: async ms => { clock += ms; }, deadlineMs: 1,
    event: { number: 12, repository: { private: false }, pull_request: { head: pr.head } },
    env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: 'pull_request' },
  });
}
const weightsPath = 'config/vitest-shard-weights.json';
const weights = (durationsMs: Record<string, number>, defaultDurationMs = 18, schemaVersion = 1) =>
  JSON.stringify({ schemaVersion, defaultDurationMs, durationsMs }, null, 2) + '\n';
const sortedWeights = (durationsMs: Record<string, number>) =>
  Object.fromEntries(Object.entries(durationsMs).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const pgClosuresPath = PG_SUITE_CLOSURES_PATH;
const pgSuiteKey = (entry: string) => /^tests\/postgres\/.+\.test\.ts$/u.test(entry) ? entry : `tests/postgres/${entry}.test.ts`;
const sortedClosures = (suites: Record<string, string[]>) =>
  Object.fromEntries(Object.entries(suites).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const closures = (suites: Record<string, string[]>, schemaVersion = 1) =>
  JSON.stringify({ schemaVersion, suites: sortedClosures(suites) }, null, 2) + '\n';
function addRegistry(path: string, source: string, entry: string) {
  if (path === weightsPath) {
    const data = JSON.parse(source);
    return weights(sortedWeights({ ...data.durationsMs, [entry]: 1 }), data.defaultDurationMs, data.schemaVersion);
  }
  if (path === pgClosuresPath) {
    const data = JSON.parse(source);
    return closures({ ...data.suites, [pgSuiteKey(entry)]: ['@api'] }, data.schemaVersion);
  }
  if (path === REGISTRY_PATHS[0]) {
    const data = JSON.parse(source); data.publicPaths.push({ path: entry, class: 'public-output' });
    data.publicPaths.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0); return JSON.stringify(data, null, 2) + '\n';
  }
  const registry = readRegistry(path, source); const [start, end] = registry.ranges[0];
  const list = [...registry.lists[0], entry]; const replacement = path === REGISTRY_PATHS[1] ? JSON.stringify(list) : `[\n${list.map(value => `  ${JSON.stringify(value)},`).join('\n')}\n]`;
  return source.slice(0, start) + replacement + source.slice(end);
}
const [cataloguePath, , coldPath] = REGISTRY_PATHS;
const catalogue = (...paths: string[]) => JSON.stringify({ schemaVersion: 3, publicPaths: paths.map(path => ({ path, class: 'policy' })) }, null, 2) + '\n';
const cold = (nonAdapters: string[], adapters: string[] = []) => [
  `export const NON_ADAPTER_ENTRIES = [${nonAdapters.map(value => JSON.stringify(value)).join(', ')}] as const;`,
  `export const ADAPTER_ENTRIES = [${adapters.map(value => JSON.stringify(value)).join(', ')}] as const;`,
].join('\n') + '\n';

describe('closed registry grammar', () => {
  it('rejects duplicate JSON keys and unsupported syntax', () => {
    expect(() => strictRegistryJson('{"a":1,"a":2}')).toThrow('duplicate');
    expect(() => strictRegistryJson('{"a":1,}')).toThrow();
    expect(() => readRegistry(REGISTRY_PATHS[2], 'export const ADAPTER_ENTRIES = [...other] as const;')).toThrow();
  });
  it.each(['class', 'reorder', 'duplicate', 'overlap', 'outside'])('refuses %s rather than silently normalize', async kind => {
    const path = REGISTRY_PATHS[0]; const source = await readFile(path, 'utf8');
    const a = JSON.parse(addRegistry(path, source, 'zz-a'));
    let right = addRegistry(path, source, 'zz-b');
    if (kind === 'class') a.publicPaths[0].class = 'entrypoint';
    if (kind === 'reorder') a.publicPaths.reverse();
    if (kind === 'duplicate') a.publicPaths.push(a.publicPaths[0]);
    if (kind === 'overlap') {
      const conflict = structuredClone(a);
      conflict.publicPaths.find((row: { path: string }) => row.path === 'zz-a').class = 'policy';
      right = JSON.stringify(conflict, null, 2) + '\n';
    }
    if (kind === 'outside') a.schemaVersion = 4;
    expect(() => registryUnion(path, source, JSON.stringify(a, null, 2) + '\n', right)).toThrow();
  });
  it('admits a main-side removal', () => {
    const base = catalogue('a', 'b', 'c'); const removed = catalogue('a', 'c');
    expect(registryUnion(cataloguePath, base, base, removed)).toBe(removed);
  });
  it('admits a candidate-side removal', () => {
    const base = catalogue('a', 'b', 'c'); const removed = catalogue('a', 'c');
    expect(registryUnion(cataloguePath, base, removed, base)).toBe(removed);
  });
  it('refuses modify/delete in either direction', () => {
    const base = catalogue('a'); const removed = catalogue(); const edited = base.replace('"policy"', '"entrypoint"');
    for (const [left, right] of [[removed, edited], [edited, removed]]) {
      let error: unknown;
      try { registryUnion(cataloguePath, base, left, right); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(Error);
      expect(Object.getPrototypeOf(error)).toBe(Error.prototype);
      expect(Reflect.ownKeys(error as Error).filter(key => key !== 'stack')).toEqual(['message']);
      expect((error as Error).message).toBe([
        'registry: modify/delete conflict',
        'Observed. The union stopped.',
        'Cause. One side removed a base entry and the other edited it.',
        'Fix. Resolve the carrier manually and obtain resolution review.',
        'Recheck. Run `node scripts/agent-review-session.mjs status --explain` on the committed resolution.',
      ].join('\n'));
    }
  });
  it('refuses matching and divergent edits on both sides', () => {
    const base = catalogue('a'); const edited = base.replace('"policy"', '"entrypoint"');
    for (const right of [edited, base.replace('"policy"', '"public-output"')]) {
      expect(() => registryUnion(cataloguePath, base, edited, right)).toThrow('registry: changed base entry');
    }
  });
  it('admits the same removal on both sides', () => {
    const base = catalogue('a', 'b', 'c'); const removed = catalogue('a', 'c');
    expect(registryUnion(cataloguePath, base, removed, removed)).toBe(removed);
  });
  it('refuses a cold-consumer entry moved between adapter classes', () => {
    for (const [base, moved] of [[cold(['a']), cold([], ['a'])], [cold([], ['a']), cold(['a'])]]) {
      for (const other of [base, cold([])]) {
        expect(() => registryUnion(coldPath, base, moved, other)).toThrow('registry: entry moved between adapter classes');
        expect(() => registryUnion(coldPath, base, other, moved)).toThrow('registry: entry moved between adapter classes');
      }
    }
  });
  it('keeps an addition in the gap beside a base entry removed by the other side', () => {
    const base = cold(['a', 'b', 'c']); const left = cold(['a', 'z', 'b', 'c']);
    expect(registryUnion(coldPath, base, left, cold(['a', 'm', 'c']))).toBe(cold(['a', 'z', 'm', 'c']));
    expect(() => registryUnion(coldPath, base, left, cold(['a', 'z', 'c']))).toThrow('registry: overlapping additions');
  });
  it('orders catalogue additions around a removed base path', () => {
    expect(registryUnion(cataloguePath, catalogue('a', 'm', 'z'), catalogue('a', 'b', 'z'), catalogue('a', 'c', 'm', 'z')))
      .toBe(catalogue('a', 'b', 'c', 'z'));
  });
  it('refuses a string-array reorder beside a removal', () => {
    const base = cold(['a', 'b', 'c']);
    expect(() => registryUnion(coldPath, base, cold(['c', 'a']), base)).toThrow('registry: removed or reordered base entry');
  });
  it.each(REGISTRY_PATHS)('deduplicates byte-for-byte identical stacked additions in the same gap for %s', async path => {
    const source = await readFile(path, 'utf8');
    const withPred = addRegistry(path, source, 'zz-pred');
    const left = addRegistry(path, withPred, 'zz-stack');
    const right = addRegistry(path, withPred, 'zz-main');
    const merged = registryUnion(path, source, left, right);
    const list = readRegistry(path, merged).lists[0];
    const keys = list.map((entry: string | { path: string }) => typeof entry === 'string' ? entry : entry.path);
    const expectedKey = (entry: string) => path === pgClosuresPath ? pgSuiteKey(entry) : entry;
    expect(keys.filter((entry: string) => entry === expectedKey('zz-pred'))).toHaveLength(1);
    expect(keys).toContain(expectedKey('zz-main'));
    expect(keys).toContain(expectedKey('zz-stack'));
  });
  it('refuses same-key different-value, cross-gap, cross-array overlaps and unilateral outside edits', async () => {
    // 1. Same key with different value in publication catalog.
    const catPath = REGISTRY_PATHS[0];
    const catBase = await readFile(catPath, 'utf8');
    const catLeft = addRegistry(catPath, catBase, 'zz-clash');
    const catRightObj = JSON.parse(catLeft);
    catRightObj.publicPaths.find((row: { path: string }) => row.path === 'zz-clash').class = 'policy';
    expect(() => registryUnion(catPath, catBase, catLeft, JSON.stringify(catRightObj, null, 2) + '\n')).toThrow('overlapping additions');

    // 2. Same key added in different gaps of the same array.
    const boundaryPath = REGISTRY_PATHS[1];
    const boundaryBase = await readFile(boundaryPath, 'utf8');
    const boundaryParsed = readRegistry(boundaryPath, boundaryBase);
    const [bStart, bEnd] = boundaryParsed.ranges[0];
    const bList = boundaryParsed.lists[0];
    const boundaryLeft = boundaryBase.slice(0, bStart) + JSON.stringify(['zz-cross-gap', ...bList]) + boundaryBase.slice(bEnd);
    const boundaryRight = boundaryBase.slice(0, bStart) + JSON.stringify([...bList, 'zz-cross-gap']) + boundaryBase.slice(bEnd);
    expect(() => registryUnion(boundaryPath, boundaryBase, boundaryLeft, boundaryRight)).toThrow('overlapping additions');

    // 3. Same key added in different arrays (NON_ADAPTER_ENTRIES vs ADAPTER_ENTRIES).
    const coldPath = REGISTRY_PATHS[2];
    const coldBase = await readFile(coldPath, 'utf8');
    const coldLeft = addRegistry(coldPath, coldBase, 'zz-cross-array');
    const coldParsed = readRegistry(coldPath, coldBase);
    const [aStart, aEnd] = coldParsed.ranges[1];
    const aList = [...coldParsed.lists[1], 'zz-cross-array'];
    const coldRight = coldBase.slice(0, aStart) + `[\n${aList.map((v: string) => `  ${JSON.stringify(v)},`).join('\n')}\n]` + coldBase.slice(aEnd);
    expect(() => registryUnion(coldPath, coldBase, coldLeft, coldRight)).toThrow('overlapping additions');

    // 4. Unilateral outside edit MUST still refuse even when additions are identical.
    const outsideLeft = coldBase.replace('Cold installed-artifact proof.', 'Cold installed-artifact proof, edited.');
    expect(() => registryUnion(coldPath, coldBase, outsideLeft, coldBase)).toThrow('changed carrier outside named arrays');
  });
});

describe('shard weights registry union', () => {
  const base = weights({ 'a.test.ts': 10, 'm.test.ts': 20 });
  it('is a closed registry carrier', () => {
    expect(REGISTRY_PATHS).toContain(weightsPath);
  });
  it('takes a key only the branch added, with the branch value', () => {
    const left = weights({ 'a.test.ts': 10, 'b.test.ts': 5, 'm.test.ts': 20 });
    expect(registryUnion(weightsPath, base, left, base)).toBe(left);
  });
  it('takes keys main added or recalibrated, with main values', () => {
    const right = weights({ 'a.test.ts': 11, 'm.test.ts': 21, 'z.test.ts': 3 });
    expect(registryUnion(weightsPath, base, base, right)).toBe(right);
  });
  it('takes main value for a key both sides added', () => {
    const left = weights({ 'a.test.ts': 10, 'm.test.ts': 20, 'n.test.ts': 7 });
    const right = weights({ 'a.test.ts': 12, 'm.test.ts': 20, 'n.test.ts': 9 });
    expect(registryUnion(weightsPath, base, left, right)).toBe(weights({ 'a.test.ts': 12, 'm.test.ts': 20, 'n.test.ts': 9 }));
  });
  it('takes main defaultDurationMs and keeps main removals of unchanged branch keys', () => {
    const left = weights({ 'a.test.ts': 10, 'c.test.ts': 4, 'm.test.ts': 20 });
    const right = weights({ 'm.test.ts': 22 }, 25);
    expect(registryUnion(weightsPath, base, left, right)).toBe(weights({ 'c.test.ts': 4, 'm.test.ts': 22 }, 25));
  });
  it.each<[string, string]>([
    ['changes a base weight', weights({ 'a.test.ts': 30, 'm.test.ts': 20 })],
    ['changes a base weight to main value', weights({ 'a.test.ts': 11, 'm.test.ts': 20 })],
    ['removes a base weight', weights({ 'm.test.ts': 20 })],
    ['changes defaultDurationMs', weights({ 'a.test.ts': 10, 'm.test.ts': 20 }, 19)],
    ['changes schemaVersion', weights({ 'a.test.ts': 10, 'm.test.ts': 20 }, 18, 2)],
  ])('refuses when the branch %s', (_name, left) => {
    const right = weights({ 'a.test.ts': 11, 'm.test.ts': 21 });
    expect(() => registryUnion(weightsPath, base, left, right)).toThrow('registry: ');
    expect(() => registryUnion(weightsPath, base, left, base)).toThrow('registry: ');
  });
  it('names the base key and the review route in a branch-edit refusal', () => {
    expect(() => registryUnion(weightsPath, base, weights({ 'a.test.ts': 30, 'm.test.ts': 20 }), base))
      .toThrow(/^registry: branch changed a base shard weight: a\.test\.ts\n.*\nCause\. .*\nFix\. Resolve the carrier manually and obtain resolution review\./u);
  });
  it.each<[string, string]>([
    ['unsorted keys', base.replace('"a.test.ts": 10,\n    "m.test.ts": 20', '"m.test.ts": 20,\n    "a.test.ts": 10')],
    ['a zero weight', weights({ 'a.test.ts': 0, 'm.test.ts': 20 })],
    ['a negative weight', weights({ 'a.test.ts': -1, 'm.test.ts': 20 })],
    ['a string weight', base.replace('10', '"10"')],
    ['a zero default', weights({ 'a.test.ts': 10 }, 0)],
    ['a duplicate key', base.replace('"m.test.ts": 20', '"a.test.ts": 20')],
    ['another top-level key', JSON.stringify({ schemaVersion: 1, defaultDurationMs: 18, durationsMs: {}, extra: 1 }, null, 2) + '\n'],
    ['another indentation', JSON.stringify(JSON.parse(base), null, 4) + '\n'],
    ['no trailing newline', base.trimEnd()],
    ['an invalid key path', weights({ '../a.test.ts': 10 })],
  ])('refuses an input with %s on any side', (_name, bad) => {
    expect(() => registryUnion(weightsPath, bad, base, base)).toThrow('registry: ');
    expect(() => registryUnion(weightsPath, base, bad, base)).toThrow('registry: ');
    expect(() => registryUnion(weightsPath, base, base, bad)).toThrow('registry: ');
  });
  it('unions a hosted recalibration with two branch additions in the real carrier', async () => {
    const source = await readFile(weightsPath, 'utf8'); const durations: Record<string, number> = JSON.parse(source).durationsMs;
    const keys = Object.keys(durations); expect(keys.length).toBeGreaterThan(100);
    const recalibrated = Object.fromEntries(keys.map((key, index) => [key, index % 3 ? durations[key] : durations[key] + 7]));
    const main = weights(recalibrated, JSON.parse(source).defaultDurationMs);
    const added = { [`${keys[0]}-new.test.ts`]: 41, [`${keys.at(-1)}-new.test.ts`]: 42 };
    const branch = weights(sortedWeights({ ...durations, ...added }), JSON.parse(source).defaultDurationMs);
    await mkdir('.context/scratch', { recursive: true });
    const scratch = await mkdtemp(join(process.cwd(), '.context/scratch/shard-weights-')); roots.push(scratch);
    const files = { base: source, branch, main };
    for (const [name, value] of Object.entries(files)) await writeFile(join(scratch, name), value);
    // Git sees a text conflict for this shape; the union removes the hand resolution.
    expect(() => execFileSync('/usr/bin/git', ['merge-file', '-p', join(scratch, 'branch'), join(scratch, 'base'), join(scratch, 'main')], { stdio: 'pipe' })).toThrow();
    const union = registryUnion(weightsPath, source, branch, main);
    expect(union).toBe(weights(sortedWeights({ ...recalibrated, ...added }), JSON.parse(source).defaultDurationMs));
    expect(readRegistry(weightsPath, union).lists[0]).toEqual(Object.keys(sortedWeights({ ...recalibrated, ...added })));
  });
});

describe('pg suite closures registry union', () => {
  const suiteA = 'tests/postgres/a.test.ts';
  const suiteB = 'tests/postgres/b.test.ts';
  const suiteM = 'tests/postgres/m.test.ts';
  const suiteN = 'tests/postgres/n.test.ts';
  const suiteZ = 'tests/postgres/z.test.ts';
  const base = closures({ [suiteA]: ['@api'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });

  it('registers config/ci-postgres-suite-closures.json outside rule snapshots', () => {
    expect(PG_SUITE_CLOSURES_PATH).toBe('config/ci-postgres-suite-closures.json');
    expect(REGISTRY_PATHS[4]).toBe(PG_SUITE_CLOSURES_PATH);
    expect(RULE_SNAPSHOT_REGISTRY_PATHS).toEqual(REGISTRY_PATHS.slice(0, 3));
    expect(PG_CLOSURE_AXES).toContain('@api');
  });

  it('takes new suites and appended inputs from the branch when main keeps base unchanged', () => {
    const newSuiteLeft = closures({ [suiteA]: ['@api'], [suiteB]: ['@starter'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });
    expect(registryUnion(pgClosuresPath, base, newSuiteLeft, base)).toBe(newSuiteLeft);
    const appendedLeft = closures({ [suiteA]: ['@api', '@src'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });
    expect(registryUnion(pgClosuresPath, base, appendedLeft, base)).toBe(appendedLeft);
  });

  it('keeps main additions, narrowings, and removals on suites the branch left unchanged', () => {
    const left = closures({ [suiteA]: ['@api'], [suiteB]: ['@starter'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });
    const right = closures({ [suiteA]: [], [suiteZ]: ['@mcp'] });
    expect(registryUnion(pgClosuresPath, base, left, right)).toBe(
      closures({ [suiteA]: [], [suiteB]: ['@starter'], [suiteZ]: ['@mcp'] }),
    );
  });

  it('deduplicates identical new-suite additions or identical appends across both sides', () => {
    const identicalNew = closures({ [suiteA]: ['@api'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'], [suiteN]: ['@api'] });
    expect(registryUnion(pgClosuresPath, base, identicalNew, identicalNew)).toBe(identicalNew);
    const identicalAppend = closures({ [suiteA]: ['@api', '@mcp'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });
    expect(registryUnion(pgClosuresPath, base, identicalAppend, identicalAppend)).toBe(identicalAppend);
  });

  it.each<[string, string, string]>([
    ['branch removes a base suite', closures({ [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] }), base],
    ['branch removes a base input', closures({ [suiteA]: [], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] }), base],
    ['branch changes schemaVersion', closures({ [suiteA]: ['@api'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] }, 2), base],
    ['branch modifies base suite while main removes it (modify/delete)', closures({ [suiteA]: ['@api', '@src'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] }), closures({ [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] })],
    ['divergent additions on a newly added suite', closures({ [suiteA]: ['@api'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'], [suiteN]: ['@api'] }), closures({ [suiteA]: ['@api'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'], [suiteN]: ['@src'] })],
    ['divergent appends to the same base suite', closures({ [suiteA]: ['@api', '@mcp'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] }), closures({ [suiteA]: ['@api', '@starter'], [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] })],
  ])('refuses %s', (_name, left, right) => {
    expect(() => registryUnion(pgClosuresPath, base, left, right)).toThrow('registry: ');
  });

  it('names the base suite and review route in a branch-edit refusal', () => {
    const removed = closures({ [suiteM]: ['@src', 'tests/postgres/shared.fixture.ts'] });
    expect(() => registryUnion(pgClosuresPath, base, removed, base))
      .toThrow(/^registry: branch changed or removed a base PostgreSQL suite closure: tests\/postgres\/a\.test\.ts\n.*\nCause\. .*\nFix\. Resolve the carrier manually and obtain resolution review\./u);
  });

  it.each<[string, string]>([
    ['unsorted suite keys', base.replace(`"${suiteA}": [\n      "@api"\n    ],\n    "${suiteM}": [\n      "@src",\n      "tests/postgres/shared.fixture.ts"\n    ]`, `"${suiteM}": [\n      "@src",\n      "tests/postgres/shared.fixture.ts"\n    ],\n    "${suiteA}": [\n      "@api"\n    ]`)],
    ['unsorted inputs', base.replace('"@src",\n      "tests/postgres/shared.fixture.ts"', '"tests/postgres/shared.fixture.ts",\n      "@src"')],
    ['a duplicate key', base.replace(`"${suiteM}":`, `"${suiteA}":`)],
    ['another top-level key', JSON.stringify({ schemaVersion: 1, suites: {}, extra: 1 }, null, 2) + '\n'],
    ['bad schemaVersion', closures({ [suiteA]: ['@api'] }, 2).replace('"schemaVersion": 2', '"schemaVersion": 0')],
    ['another indentation', JSON.stringify(JSON.parse(base), null, 4) + '\n'],
    ['no trailing newline', base.trimEnd()],
    ['an invalid suite key', closures({ 'src/a.test.ts': [] })],
    ['a traversal suite key', closures({ 'tests/postgres/../evil.test.ts': [] })],
    ['a hidden suite segment', closures({ 'tests/postgres/.hidden.test.ts': [] })],
    ['a control suite key', closures({ 'tests/postgres/subscriptionExactInstallation.test.ts': [] })],
    ['an unknown @axis', closures({ [suiteA]: ['@unknown'] })],
    ['broad tests/postgres/ prefix', closures({ [suiteA]: ['tests/postgres/'] })],
  ])('refuses an input with %s on any side', (_name, bad) => {
    expect(() => registryUnion(pgClosuresPath, bad, base, base)).toThrow('registry: ');
    expect(() => registryUnion(pgClosuresPath, base, bad, base)).toThrow('registry: ');
    expect(() => registryUnion(pgClosuresPath, base, base, bad)).toThrow('registry: ');
  });

  it('unions main narrowing with two branch additions in the real carrier on a Git text conflict', async () => {
    const source = await readFile(pgClosuresPath, 'utf8');
    const existing: Record<string, string[]> = JSON.parse(source).suites;
    const keys = Object.keys(existing);
    expect(keys.length).toBeGreaterThan(270);
    const mainSuites = { ...existing, [keys[0]]: [] };
    delete mainSuites[keys[1]];
    const main = closures(mainSuites);
    const branchSuites = {
      ...existing,
      [keys[0].replace(/\.test\.ts$/u, 'ZzzBranchA.test.ts')]: ['@api'],
      [keys.at(-1)!.replace(/\.test\.ts$/u, 'ZzzBranchB.test.ts')]: ['@starter'],
    };
    const branch = closures(branchSuites);
    await mkdir('.context/scratch', { recursive: true });
    const scratch = await mkdtemp(join(process.cwd(), '.context/scratch/pg-closures-')); roots.push(scratch);
    const files = { base: source, branch, main };
    for (const [name, value] of Object.entries(files)) await writeFile(join(scratch, name), value);
    // Adjacent suites make Git merge-file conflict; the closed union resolves cleanly.
    expect(() => execFileSync('/usr/bin/git', ['merge-file', '-p', join(scratch, 'branch'), join(scratch, 'base'), join(scratch, 'main')], { stdio: 'pipe' })).toThrow();
    const expected = { ...mainSuites, [keys[0].replace(/\.test\.ts$/u, 'ZzzBranchA.test.ts')]: ['@api'], [keys.at(-1)!.replace(/\.test\.ts$/u, 'ZzzBranchB.test.ts')]: ['@starter'] };
    const union = registryUnion(pgClosuresPath, source, branch, main);
    expect(union).toBe(closures(expected));
    expect(readRegistry(pgClosuresPath, union).lists[0]).toEqual(Object.keys(sortedClosures(expected)));
  });
});

describe('real Git coverage histories', () => {
  it.each([
    ['repair', 'tests/demo.test.ts', 1],
    ['repair', 'config/release-gates.json', 2],
    ['resolution', 'tests/main-fixture.test.ts', 1],
  ])('keeps coverage when %s widens to %s, with floor %i', async (kind, path, floor) => {
    const f = await fixture(); const request = JSON.parse(await readFile(f.request, 'utf8'));
    await writeFile(f.request, JSON.stringify({ ...request, intent: { ...request.intent, scope: ['app.ts'] } }));
    const prior = await f.review();
    if (kind === 'resolution') {
      const main = await f.mainMove(async () => { await f.write(path, 'main fixture\n'); await f.write('app.ts', 'main line\n'); });
      expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
      await f.write('app.ts', 'resolved\n');
    }
    await f.write(path, 'repair fixture\n'); f.commit();
    await expect(f.cli('prepare', f.request)).resolves.toBe(0);
    const next = await f.state(); const edge = next.candidate.coverage;
    if (kind === 'repair') expect(edge).toMatchObject({ kind, proof: { paths: [path] } });
    else expect(edge).toMatchObject({ kind: 'integration', proof: { kind, resolution: ['app.ts', path] } });
    expect(prior.history.find(event => event.type === 'prepare').candidate.changedPaths).not.toContain(path);
    expect(next.history.find(event => event.type === 'prepare').candidate.changedPaths).not.toContain(path);
    expect(next.history.findLast(event => event.type === 'prepare').candidate.changedPaths).toContain(path);
    for (let index = 0; index < floor - 1; index++) await f.report({ ordinary: true, delta: edge.delta });
    await expect(f.cli('verify')).rejects.toThrow(`${floor} independent PASS`);
    await f.report({ ordinary: true, delta: edge.delta }); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(validateEconomySession(f.cwd, await f.state())).resolves.toBeUndefined();
  });
  it('requires a new full review when criteria change after a reviewed candidate', async () => {
    const f = await fixture(); await f.review();
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.criteria = 'Preserve the revised fixture outcome';
    await writeFile(f.request, JSON.stringify(request)); await f.write('tests/demo.test.ts', 'repair fixture\n'); f.commit();
    await expect(f.cli('prepare', f.request)).rejects.toThrow('prepare --new');
    await expect(f.cli('prepare', '--new', f.request)).resolves.toBe(0);
    expect((await f.state()).candidate.coverage).toBeUndefined();
    await f.report({ ordinary: true, delta: 'a'.repeat(64) }); await f.report({ ordinary: true, delta: 'b'.repeat(64) });
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(validateEconomySession(f.cwd, await f.state())).resolves.toBeUndefined();
  });
  describe('delta digests across clones with different object counts', () => {
    const repaired = async () => {
      const f = await fixture(); const prior = await f.review();
      await f.write('tests/demo.test.ts', 'repair fixture\n'); f.commit(); await f.cli('prepare', f.request);
      const other = await mkdtemp(join(process.cwd(), '.context/scratch/review-economy-clone-')); roots.push(other);
      execFileSync('/usr/bin/git', ['clone', '-q', '--no-local', f.cwd, other]);
      // 40,000 extra objects lengthen git's automatic abbreviation from seven to eight digits.
      const blobs = Array.from({ length: 40000 }, (_, index) => `blob\ndata ${`extra ${index}\n`.length}\nextra ${index}\n`).join('');
      execFileSync('/usr/bin/git', ['-C', other, 'fast-import', '--quiet'], { input: blobs });
      const plain = (cwd: string) => execFileSync('/usr/bin/git', ['-C', cwd, 'diff', '--binary', '--no-renames', prior.candidate.head, f.git('rev-parse', 'HEAD')], { encoding: 'utf8' });
      expect(plain(other)).not.toBe(plain(f.cwd));
      return { f, other, plain, prior, session: await f.state() };
    };
    it('derives the same recorded delta in both clones', async () => {
      const { f, other, session } = await repaired();
      await f.report({ ordinary: true, delta: session.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
      await expect(validateEconomySession(f.cwd, await f.state())).resolves.toBeUndefined();
      await expect(validateEconomySession(other, await f.state())).resolves.toBeUndefined();
    }, 30_000);
    it('replays an edge recorded with abbreviated names where they reproduce, and refuses any other digest', async () => {
      const { f, other, plain, session } = await repaired();
      const legacy = digest(plain(f.cwd)); expect(legacy).not.toBe(session.candidate.coverage.delta);
      session.candidate.coverage.delta = legacy; session.history.findLast(event => event.type === 'prepare').candidate.coverage.delta = legacy;
      await writeFile(join(f.scratch, 'agent-review/session.json'), JSON.stringify(session));
      await f.report({ ordinary: true, delta: legacy }); await expect(f.cli('verify')).resolves.toBe(0);
      const historic = await f.state();
      expect(historic.candidate.coverage.proof).toEqual({ paths: ['tests/demo.test.ts'], modeChanged: false });
      await expect(validateEconomySession(f.cwd, historic)).resolves.toBeUndefined();
      const receipt = receiptSummary(historic, 12, Date.now());
      await expect(admitSourceReceipt(f.cwd, f.base, historic.candidate.head, receiptBody(receipt))).resolves.toEqual(receipt);
      await expect(validateEconomySession(other, await f.state())).rejects.toThrow('recorded coverage proof differs');
      session.candidate.coverage.delta = 'a'.repeat(64); session.history.findLast(event => event.type === 'prepare').candidate.coverage.delta = 'a'.repeat(64);
      await expect(validateEconomySession(f.cwd, session)).rejects.toThrow('recorded coverage proof differs');
    }, 30_000);
    it('rebuilds an abbreviated repair round by re-recording an advice-only FAIL as PASS', async () => {
      const { f, other, plain, prior, session } = await repaired();
      const statePath = join(f.scratch, 'agent-review/session.json');
      const legacy = digest(plain(f.cwd));
      session.candidate.coverage.delta = legacy;
      session.history.at(-1).candidate.coverage.delta = legacy;
      await writeFile(statePath, JSON.stringify(session));
      const findings = [{ id: 'advice', summary: 'Optional clarification', material: false }];
      await f.report({ ordinary: true, delta: legacy, findings });
      const historic = await f.state();
      const { report } = historic.history.at(-1);
      report.verdict = 'FAIL';
      await writeFile(statePath, JSON.stringify(historic));
      await expect(f.cli('verify')).rejects.toThrow('1 independent PASS reports required');
      await expect(validateEconomySession(other, historic)).rejects.toThrow('recorded coverage proof differs');

      await writeFile(statePath, JSON.stringify(prior));
      await f.cli('prepare', f.request);
      const delta = (await f.state()).candidate.coverage.delta;
      expect(delta).not.toBe(legacy);
      await expect(f.report({ ...report, delta })).rejects.toThrow('a FAIL needs a material finding');
      await expect(f.report({ ...report, delta, verdict: 'PASS' })).resolves.toBe(0);
      const rebuilt = await f.state();
      expect(rebuilt.history.slice(0, prior.history.length)).toEqual(prior.history);
      expect(rebuilt.history.at(-1).report).toMatchObject({ verdict: 'PASS', delta, findings });
      await expect(f.cli('verify')).resolves.toBe(0);
      await expect(validateEconomySession(other, rebuilt)).resolves.toBeUndefined();
    }, 30_000);
  });
  it('requires full reports for a first protected candidate and excludes partial observations from full expiry', async () => {
    const f = await fixture(); await f.write('scripts/ci-extra.mjs', 'export const guard = true;\n'); f.commit();
    const partialAt = Date.now(); const fullAt = partialAt + DAY / 2;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(partialAt);
    await f.cli('prepare', f.request); const prepared = await f.state(); expect(prepared.candidate.coverage).toBeUndefined();
    await f.report({ ordinary: true, delta: 'a'.repeat(64) }); await f.report({ ordinary: true, delta: 'b'.repeat(64) });
    const partial = await f.state();
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await expect(f.cli('receipt', '12')).rejects.toThrow('2 independent PASS');
    clock.mockReturnValue(fullAt); await f.report(); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: false }); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const full = await f.state(); expect(full.candidate).toEqual(prepared.candidate);
    expect(full.history.slice(0, partial.history.length)).toEqual(partial.history);
    expect(coverageState(full)).toMatchObject({ earliest: fullAt, expires: fullAt + DAY });
    const malformed = structuredClone(full); malformed.history.find(event => event.type === 'report').report.ordinary = 'invalid';
    expect(verdict(malformed, malformed.candidate, fullAt).reason).toContain('review scope');
    clock.mockReturnValue(partialAt + DAY); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it.each(['prose', 'routine'])('retains one standard full report for an initial %s candidate', async risk => {
    const f = await fixture();
    if (risk === 'prose') { await f.write('app.ts', 'export const before = 1;\n'); await f.write('docs/guide.md', 'Explain the existing example.\n'); f.commit(); }
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.risk = risk; await writeFile(f.request, JSON.stringify(request));
    await f.cli('prepare', f.request); await f.report();
    expect((await f.state()).candidate.coverage).toBeUndefined();
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
  });
  it('keeps the full-review route for an integration on an unlanded stack base', async () => {
    const f = await fixture(); const prior = await f.review();
    f.git('checkout', '-q', '--detach', f.base);
    await f.write('predecessor.ts', 'independent predecessor\n'); const predecessor = f.commit();
    f.git('checkout', '-q', '--detach', f.head); f.git('merge', '--no-ff', '-qm', 'integrate unlanded predecessor', predecessor);
    f.env.OPENLUP_STACK_BASE = predecessor;
    expect(f.git('rev-parse', 'origin/main')).toBe(f.base);
    await f.cli('prepare', f.request); const next = await f.state();
    expect(next.candidate.base).toBe(predecessor);
    expect(next.candidate.integration).toBeUndefined(); expect(next.candidate.coverage).toBeUndefined();
    expect(next.history.slice(0, prior.history.length)).toEqual(prior.history);

    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await expect(f.cli('receipt', '12')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    await expect(validateEconomySession(f.cwd, await f.state())).resolves.toBeUndefined();
  });
  it('inherits a clean disjoint merge with no new reports and retains the original expiry', async () => {
    const f = await fixture(); const prior = await f.review(); const expiry = coverageState(prior).expires;
    const main = await f.mainMove(() => f.write('other.ts', 'independent\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate main', main); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.kind).toBe('integration');
    await expect(f.cli('verify')).resolves.toBe(0); expect(coverageState(next).expires).toBe(expiry);
    expect(next.history.filter(event => event.type === 'report')).toHaveLength(2);
    await validateEconomySession(f.cwd, next);
  });
  it('proves a registry-only conflicting merge by the exact union of current carriers', async () => {
    const f = await fixture();
    for (const path of REGISTRY_PATHS) await f.write(path, addRegistry(path, f.git('show', `${f.base}:${path}`) + '\n', 'zz-row-a'));
    const reviewed = f.commit(); await f.review();
    const main = await f.mainMove(async () => {
      for (const path of REGISTRY_PATHS) await f.write(path, addRegistry(path, f.git('show', `${f.base}:${path}`) + '\n', 'zz-row-b'));
    });
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    for (const path of REGISTRY_PATHS) await f.write(path, registryUnion(path, f.git('show', `${f.base}:${path}`) + '\n', f.git('show', `${reviewed}:${path}`) + '\n', f.git('show', `${main}:${path}`) + '\n'));
    f.commit(); await f.cli('prepare', f.request); const next = await f.state();
    expect(next.candidate.coverage.proof.kind).toBe('registry-union');
    await expect(f.cli('verify')).resolves.toBe(0);
  }, 15_000);
  it('records registry-union proof for an exact merge with an admitted removal', async () => {
    const f = await fixture(true, [], { [coldPath]: cold(['a', 'b', 'z']) });
    await f.write(coldPath, cold(['a', 'z'])); f.commit(); await f.review();
    const main = await f.mainMove(() => f.write(coldPath, cold(['a', 'b', 'c', 'z'])));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    expect(f.git('diff', '--name-only', '--diff-filter=U')).toBe(coldPath);
    await f.write(coldPath, cold(['a', 'c', 'z'])); f.commit();
    await f.cli('prepare', f.request);
    expect((await f.state()).candidate.coverage.proof.kind).toBe('registry-union');
    await expect(f.cli('verify')).resolves.toBe(0);
  });
  it.each<[string, string[]]>([
    ['does not certify a registry union against a stale reviewed base', []],
    [
      'does not certify a registry union against a stale reviewed base with derived proof enabled',
      ['scripts/agent-review-session.mjs', derivedReview.INVENTORY_PATH, ...derivedReview.MIGRATION_REGISTRIES],
    ],
  ])('%s', async (_name, controls) => {
    const derivedEnabled = controls.length > 0;
    const reviewedBase = catalogue('a', 'b', 'z');
    const f = await fixture(true, controls, { [cataloguePath]: reviewedBase });
    await f.write(cataloguePath, catalogue('a', 'z')); const shared = f.commit();
    const headSource = catalogue('a', 'c', 'z');
    await f.write(cataloguePath, headSource); const head = f.commit(); const prior = await f.review();
    const mainSource = catalogue('a', 'b', 'd', 'z');
    const main = await f.mainMove(() => f.write(cataloguePath, mainSource), shared);
    expect(prior.candidate.base).toBe(f.base);
    expect(f.git('merge-base', '--all', head, main)).toBe(shared);
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    expect(f.git('diff', '--name-only', '--diff-filter=U')).toBe(cataloguePath);
    const staleUnion = catalogue('a', 'c', 'd', 'z');
    expect(registryUnion(cataloguePath, reviewedBase, headSource, mainSource)).toBe(staleUnion);
    await f.write(cataloguePath, staleUnion); f.commit();
    const catalogueUnion = vi.spyOn(registry, 'registryUnion');
    const migrationUnion = vi.spyOn(derivedReview, 'migrationRegistryUnion');
    await f.cli('prepare', f.request);
    // Both migration unions must succeed before derived proof reaches the catalogue.
    expect(migrationUnion).toHaveReturnedTimes(derivedEnabled ? derivedReview.MIGRATION_REGISTRIES.length : 0);
    expect(catalogueUnion).not.toHaveBeenCalled();
    expect((await f.state()).candidate.coverage.proof).toMatchObject({
      kind: derivedEnabled ? 'portable-resolution' : 'resolution',
      resolution: [cataloguePath],
    });
  });
  it('leaves a registry conflict unresolved when the merge base is ambiguous', async () => {
    const f = await fixture(true, [], { [coldPath]: cold(['a', 'z']) });
    await f.write(coldPath, cold(['a', 'b', 'z'])); const left = f.commit();
    const right = await f.mainMove(() => f.write(coldPath, cold(['a', 'c', 'z'])));
    const head = f.git('commit-tree', `${left}^{tree}`, '-p', left, '-p', right, '-m', 'keep left');
    const main = f.git('commit-tree', `${right}^{tree}`, '-p', right, '-p', left, '-m', 'keep right');
    f.git('checkout', '-q', '--detach', head); f.git('update-ref', 'refs/remotes/origin/main', main);
    f.git('config', 'user.name', 'Fixture'); f.git('config', 'user.email', 'fixture@example.invalid');
    expect(f.git('merge-base', '--all', head, main).split('\n').sort()).toEqual([left, right].sort());
    await expect(landingMerge(f.cwd, { runCommand: vi.fn() })).rejects.toThrow(`landing: authored conflicts remain: ${coldPath}`);
    expect(f.git('rev-parse', 'HEAD')).toBe(head);
    expect(f.git('rev-parse', 'MERGE_HEAD')).toBe(main);
    expect(f.git('diff', '--name-only', '--diff-filter=U')).toBe(coldPath);
  });
  it('leaves a refused shard-weights union as an authored conflict', async () => {
    const f = await fixture(true, [], { [weightsPath]: weights({ 'a.test.ts': 10, 'm.test.ts': 20 }) });
    await f.write(weightsPath, weights({ 'a.test.ts': 30, 'm.test.ts': 20 })); const head = f.commit();
    const main = await f.mainMove(() => f.write(weightsPath, weights({ 'a.test.ts': 11, 'm.test.ts': 20 })));
    f.git('checkout', '-q', '--detach', head);
    f.git('config', 'user.name', 'Fixture'); f.git('config', 'user.email', 'fixture@example.invalid');
    await expect(landingMerge(f.cwd, { runCommand: vi.fn() })).rejects.toThrow(`landing: authored conflicts remain: ${weightsPath}`);
    expect(f.git('rev-parse', 'HEAD')).toBe(head);
    expect(f.git('rev-parse', 'MERGE_HEAD')).toBe(main);
    expect(f.git('diff', '--name-only', '--diff-filter=U')).toBe(weightsPath);
  });
  it('keeps shard weights in recorded review-rule snapshots', async () => {
    const f = await fixture(true, [], { [weightsPath]: weights({ 'a.test.ts': 10 }) });
    const same = await captureReviewRules(f.cwd, { base: f.base, head: f.head });
    await f.write(weightsPath, weights({ 'a.test.ts': 10, 'b.test.ts': 4 })); const head = f.commit();
    const changed = await captureReviewRules(f.cwd, { base: f.base, head });
    expect(same!.head).toBe(same!.base);
    expect(changed!.head).not.toBe(changed!.base);
  });
  it('leaves a refused pg-suite-closures union as an authored conflict', async () => {
    const fConflict = await fixture(true, [], { [pgClosuresPath]: closures({ 'tests/postgres/a.test.ts': ['@api'], 'tests/postgres/m.test.ts': ['@src'] }) });
    await fConflict.write(pgClosuresPath, closures({ 'tests/postgres/m.test.ts': ['@src'] }));
    const conflictHead = fConflict.commit();
    const conflictMain = await fConflict.mainMove(() => fConflict.write(pgClosuresPath, closures({ 'tests/postgres/a.test.ts': ['@api', '@src'], 'tests/postgres/m.test.ts': ['@src'] })));
    fConflict.git('checkout', '-q', '--detach', conflictHead);
    fConflict.git('config', 'user.name', 'Fixture'); fConflict.git('config', 'user.email', 'fixture@example.invalid');
    await expect(landingMerge(fConflict.cwd, { runCommand: vi.fn() })).rejects.toThrow(`landing: authored conflicts remain: ${pgClosuresPath}`);
    expect(fConflict.git('rev-parse', 'HEAD')).toBe(conflictHead);
    expect(fConflict.git('rev-parse', 'MERGE_HEAD')).toBe(conflictMain);
    expect(fConflict.git('diff', '--name-only', '--diff-filter=U')).toBe(pgClosuresPath);
  });
  it('keeps pg suite closures in recorded review-rule snapshots', async () => {
    const f = await fixture(true, [], { [pgClosuresPath]: closures({ 'tests/postgres/a.test.ts': ['@api'] }) });
    const same = await captureReviewRules(f.cwd, { base: f.base, head: f.head });
    await f.write(pgClosuresPath, closures({ 'tests/postgres/a.test.ts': ['@api'], 'tests/postgres/b.test.ts': ['@api'] }));
    const head = f.commit();
    const changed = await captureReviewRules(f.cwd, { base: f.base, head });
    expect(same!.head).toBe(same!.base);
    expect(changed!.head).not.toBe(changed!.base);
  });
  it('reviews a hand edit made in a clean merge as the resolution', async () => {
    const f = await fixture(); await f.review();
    const main = await f.mainMove(() => f.write('other.ts', 'main delta\n'));
    f.git('merge', '--no-ff', '--no-commit', main); await f.write('extra.ts', 'hand edit\n');
    f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof).toMatchObject({ kind: 'resolution', resolution: ['extra.ts'] });
    await expect(f.cli('verify')).rejects.toThrow('1 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('inherits a clean merge that touches review machinery with no new review', async () => {
    const f = await fixture(); await f.review();
    const main = await f.mainMove(() => f.write('scripts/agent-review-extra.mjs', 'main delta\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate main', main); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof.kind).toBe('git');
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
  });
  it.each([['app.ts', 1], ['config/demo.json', 2]])('reviews only the resolution of a conflict on %s, with floor %i', async (path, floor) => {
    const f = await fixture(true, [], { [path]: 'line one\n' });
    await f.write(path, 'reviewed line\n'); f.commit(); await f.review();
    const main = await f.mainMove(() => f.write(path, 'main line\n'));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write(path, 'reviewed line\nmain line\n'); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof).toMatchObject({ kind: 'resolution', resolution: [path] });

    await expect(f.cli('verify')).rejects.toThrow(`${floor} independent PASS`);
    for (let index = 0; index < floor; index++) await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
  });
  it('carries a clean merge where main edits a registry carrier outside its arrays', async () => {
    const f = await fixture(); await f.review(); const path = REGISTRY_PATHS[2];
    const main = await f.mainMove(() => f.write(path, f.git('show', `${f.base}:${path}`) + '\n// main edit outside the arrays\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate main', main); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof.kind).toBe('git');
    await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('takes the exact union when both sides add entries to one carrier array in conflict', async () => {
    const f = await fixture(); const path = REGISTRY_PATHS[2]; const source = f.git('show', `${f.base}:${path}`) + '\n';
    await f.write(path, addRegistry(path, source, 'zz-row-a')); f.commit(); await f.review();
    const main = await f.mainMove(() => f.write(path, addRegistry(path, source, 'zz-row-b')));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write(path, registryUnion(path, source, f.git('show', `HEAD:${path}`) + '\n', f.git('show', `${main}:${path}`) + '\n'));
    f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof.kind).toBe('registry-union');
    await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('reviews a carrier conflict outside its arrays as a resolution with two reviewers', async () => {
    const f = await fixture(); const path = REGISTRY_PATHS[2]; const source = f.git('show', `${f.base}:${path}`) + '\n';
    const line = (text: string) => source.replace('Cold installed-artifact proof.', text);
    await f.write(path, line('Cold installed-artifact proof, reviewed.')); f.commit(); await f.review();
    const main = await f.mainMove(() => f.write(path, line('Cold installed-artifact proof, from main.')));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write(path, line('Cold installed-artifact proof, reviewed and from main.')); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof).toMatchObject({ kind: 'resolution', resolution: [path] });
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
  });
  it('reviews an edit outside the conflicts together with the resolution', async () => {
    const f = await fixture(); await f.review();
    const main = await f.mainMove(() => f.write('app.ts', 'main line\n'));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write('app.ts', 'resolved\n'); await f.write('other.ts', 'unrelated edit\n'); f.commit();
    await f.cli('prepare', f.request); const next = await f.state();
    expect(next.candidate.coverage.proof).toMatchObject({ kind: 'resolution', resolution: ['app.ts', 'other.ts'] });
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('refuses a merge that commits a conflict without resolving it', async () => {
    const f = await fixture(); await f.review(); const head = f.git('rev-parse', 'HEAD');
    const main = await f.mainMove(() => f.write('app.ts', 'main line\n'));
    let prediction = '';
    try { f.git('-c', 'merge.conflictStyle=merge', 'merge-tree', '--write-tree', '--name-only', '--no-messages', head, main); } catch (error) { prediction = String((error as { stdout: string }).stdout).split('\n')[0]; }
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write('app.ts', f.git('show', `${prediction}:app.ts`) + '\n'); f.commit();
    await f.cli('prepare', f.request); expect((await f.state()).candidate.coverage).toBeUndefined();
  });
  it('reviews a carrier conflict resolved by hand differently from the union, with two reviewers', async () => {
    const f = await fixture(); const path = REGISTRY_PATHS[2]; const source = f.git('show', `${f.base}:${path}`) + '\n';
    await f.write(path, addRegistry(path, source, 'zz-row-a')); f.commit(); await f.review();
    const main = await f.mainMove(() => f.write(path, addRegistry(path, source, 'zz-row-b')));
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write(path, addRegistry(path, addRegistry(path, source, 'zz-row-b'), 'zz-row-a')); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.proof).toMatchObject({ kind: 'resolution', resolution: [path] });
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
  });
  it('needs one fresh ordinary-delta report for a test repair, preserving initial full coverage', async () => {
    const f = await fixture(); const prior = await f.review();
    await f.write('tests/demo.test.ts', 'test fixture\n'); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage.kind).toBe('repair');
    await expect(f.cli('verify')).rejects.toThrow('PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
    expect(coverageState(await f.state()).expires).toBe(coverageState(prior).expires);
  });
  it.each([undefined, false])('accepts two full reports with ordinary=%s for a semantically nonordinary docs repair', async ordinary => {
    const f = await fixture(); const prior = await f.review(); const original = coverageState(prior);
    const fullAt = original.earliest + DAY / 2; const clock = vi.spyOn(Date, 'now').mockReturnValue(fullAt);
    await f.write('docs/host-guide.md', 'Run the host callback only after validating the caller capability.\n'); f.commit();
    await f.cli('prepare', f.request); const prepared = await f.state();
    expect(prepared.candidate.coverage.kind).toBe('repair');
    await f.report(ordinary === undefined ? {} : { ordinary }); await expect(f.cli('verify')).rejects.toThrow();
    clock.mockReturnValue(fullAt + 1000); await f.report(ordinary === undefined ? {} : { ordinary });
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const reviewed = await f.state(); expect(reviewed.candidate).toEqual(prepared.candidate);
    expect(reviewed.history.slice(0, prior.history.length)).toEqual(prior.history);

    expect(coverageState(reviewed)).toMatchObject({ earliest: fullAt, expires: fullAt + DAY });
    await expect(validateEconomySession(f.cwd, reviewed)).resolves.toBeUndefined();
    clock.mockReturnValue(fullAt + 30 * DAY); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('counts only full reports when mixed with delta-only reports and uses the full-report expiry', async () => {
    const f = await fixture(); const prior = await f.review(); const origin = coverageState(prior).earliest;
    const deltaAt = origin + DAY / 4; const fullAt = origin + DAY / 2;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(deltaAt);
    await f.write('docs/host-guide.md', 'Run the host callback only after validating the caller capability.\n'); f.commit();
    await f.cli('prepare', f.request); const prepared = await f.state();
    await f.report({ ordinary: true, delta: prepared.candidate.coverage.delta });
    clock.mockReturnValue(fullAt); await f.report({ ordinary: false });
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await expect(f.cli('receipt', '12')).rejects.toThrow('2 independent PASS');
    clock.mockReturnValue(fullAt + 1000); await f.report();
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    expect(coverageState(await f.state())).toMatchObject({ earliest: fullAt, expires: fullAt + DAY });
  });
  it('keeps two delta-only reports as delta coverage, valid without expiry', async () => {
    const f = await fixture(); const prior = await f.review(); const original = coverageState(prior);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(original.earliest + DAY / 2);
    await f.write('docs/host-guide.md', 'Clarify the existing host example.\n'); f.commit(); await f.cli('prepare', f.request);
    const prepared = await f.state(); const patch = { ordinary: true, delta: prepared.candidate.coverage.delta };
    await f.report(patch); await f.report(patch); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    expect(coverageState(await f.state())).toMatchObject({ earliest: original.earliest, expires: original.expires });
    clock.mockReturnValue(original.expires + 30 * DAY); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it('still refuses an incorrect delta confirmation alongside two full reports', async () => {
    const f = await fixture(); await f.review();
    await f.write('docs/host-guide.md', 'Run the host callback only after validating the caller capability.\n'); f.commit();
    await f.cli('prepare', f.request); await f.report({ ordinary: true, delta: 'incorrect' });
    await f.report({ ordinary: false }); await f.report();
    await expect(f.cli('verify')).rejects.toThrow('exact delta');
    await expect(f.cli('receipt', '12')).rejects.toThrow('exact delta');
  });
  it('reviews a mixed product repair as its delta with one reviewer', async () => {
    const f = await fixture(); await f.review(); await f.write('tests/demo.test.ts', 'test\n'); await f.write('app.ts', 'product change\n'); f.commit();
    await f.cli('prepare', f.request); const next = await f.state();
    expect(next.candidate.coverage).toMatchObject({ kind: 'repair', proof: { paths: ['app.ts', 'tests/demo.test.ts'] } });
    await expect(f.cli('verify')).rejects.toThrow('1 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
  });
  it.each(['scripts/agent-review-extra.mjs', 'db/platform/migrations/20990101000000_demo.sql', 'tests/postgres/nativeStoreForwardCatalog.shared.ts'])('needs two delta reviewers for a repair of %s', async path => {
    const f = await fixture(); await f.review(); await f.write(path, 'repair\n'); f.commit();
    await f.cli('prepare', f.request); const next = await f.state(); expect(next.candidate.coverage.kind).toBe('repair');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
  });
  it.each(['resolution', 'repair'])('needs two delta reviewers for a %s that changes a mode', async kind => {
    const f = await fixture(); await f.review();
    if (kind === 'resolution') { const main = await f.mainMove(() => f.write('app.ts', 'main line\n')); expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow(); }
    await f.write('app.ts', 'resolved\n'); await chmod(join(f.cwd, 'app.ts'), 0o755); f.commit();
    await f.cli('prepare', f.request); const next = await f.state(); expect(next.candidate.coverage.proof).toMatchObject({ modeChanged: true });
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta }); await expect(f.cli('verify')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
  });
  it.each([false, true])('repairs a complete failed full review (protected delta: %s)', async protectedDelta => {
    const f = await fixture(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken fixture result', material: true }] });
    await f.report({ verdict: 'FAIL' });
    const prior = await f.state();
    const path = protectedDelta ? 'scripts/agent-review-extra.mjs' : 'app.ts';
    await f.write(path, 'fixed result\n'); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); expect(next.candidate.coverage).toMatchObject({ kind: 'repair', proof: { paths: [path] } });
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta, closes: ['F1'] });
    if (protectedDelta) {
      await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
      await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    }
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    expect(coverageState(await f.state()).earliest).toBe(prior.history.find(event => event.type === 'report').at);
  });
  it.each([false, true])('retains floor = 2 on repair of an existing protected path after all-FAIL (mixed pass: %s)', async mixedPass => {
    const f = await fixture();
    await f.write('scripts/agent-review-extra.mjs', 'export const guard = 1;\n');
    f.commit();
    await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'P-1', summary: 'guard incomplete', material: true }] });
    await f.report({ verdict: mixedPass ? 'PASS' : 'FAIL' });

    await f.write('scripts/agent-review-extra.mjs', 'export const guard = 2;\n');
    f.commit();
    await f.cli('prepare', f.request);
    const next = await f.state();
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements.floor).toBe(mixedPass ? 1 : 2);
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta, closes: ['P-1'] });
    if (mixedPass) {
      await expect(f.cli('verify')).resolves.toBe(0);
    } else {
      await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
      await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
      await expect(f.cli('verify')).resolves.toBe(0);
    }
    await validateEconomySession(f.cwd, await f.state());
    const head = (await f.state()).candidate.head;
    const receipt = receiptSummary(await f.state(), 12, Date.now());
    await expect(admitSourceReceipt(f.cwd, f.base, head, receiptBody(receipt))).resolves.toEqual(receipt);
  });
  it.each(['app.ts', 'README.md'])('retains floor = 2 after an all-FAIL protected anchor even when repair edits %s', async repairPath => {
    const f = await fixture();
    await f.write('scripts/agent-review-extra.mjs', 'export const guard = 1;\n');
    f.commit();
    await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'NP-1', summary: 'protected failure', material: true }] });
    await f.report({ verdict: 'FAIL' });

    await f.write(repairPath, 'non-protected repair\n');
    const head = f.commit();
    await f.cli('prepare', f.request);
    const next = await f.state();
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements.floor).toBe(2);
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta, closes: ['NP-1'] });
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    await expect(f.cli('verify')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
    const receipt = receiptSummary(await f.state(), 12, Date.now());
    await expect(admitSourceReceipt(f.cwd, f.base, head, receiptBody(receipt))).resolves.toEqual(receipt);
  });
  it('requires floor = 1 (never 0) when a README.md-only repair follows an all-FAIL routine anchor', async () => {
    const f = await fixture();
    const request = JSON.parse(await readFile(f.request, 'utf8'));
    request.intent.risk = 'routine';
    await writeFile(f.request, JSON.stringify(request));
    await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'MD-1', summary: 'routine failure', material: true }] });

    await f.write('README.md', 'docs-only repair note\n');
    const head = f.commit();
    await f.cli('prepare', f.request);
    const next = await f.state();
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements.floor).toBe(1);
    await expect(f.cli('verify')).rejects.toThrow('1 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta, closes: ['MD-1'] });
    await expect(f.cli('verify')).resolves.toBe(0);
    await validateEconomySession(f.cwd, await f.state());
    const receipt = receiptSummary(await f.state(), 12, Date.now());
    await expect(admitSourceReceipt(f.cwd, f.base, head, receiptBody(receipt))).resolves.toEqual(receipt);
  });
  it('retains floor = 2 on cumulative repair of an existing protected path after all-FAIL anchor', async () => {
    const f = await fixture();
    await f.write('scripts/agent-review-extra.mjs', 'export const guard = 1;\n');
    const anchor = f.commit();
    await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'C-1', summary: 'broken guard', material: true }] });
    await f.report({ verdict: 'FAIL' });

    await f.write('app.ts', 'export const helper = 1;\n');
    f.commit();
    await f.cli('prepare', f.request);
    const first = await f.state();
    await f.report({ ordinary: true, delta: first.candidate.coverage.delta, verdict: 'FAIL', findings: [{ id: 'C-2', summary: 'still broken', material: true }] });

    await f.write('scripts/agent-review-extra.mjs', 'export const guard = 2;\n');
    const head = f.commit();
    await f.cli('prepare', f.request);
    const next = await f.state();
    expect(next.candidate.coverage.proof).toMatchObject({ cumulativeFrom: anchor, paths: expect.arrayContaining(['app.ts', 'scripts/agent-review-extra.mjs']) });
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements.floor).toBe(2);
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta, closes: ['C-1', 'C-2'] });
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    await expect(f.cli('verify')).resolves.toBe(0);
    const receipt = receiptSummary(await f.state(), 12, Date.now());
    await expect(admitSourceReceipt(f.cwd, f.base, head, receiptBody(receipt))).resolves.toEqual(receipt);
  });
  it('does not create a repair edge from fewer full reports than the candidate floor', async () => {
    const f = await fixture(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken fixture result', material: true }] });
    await f.write('app.ts', 'fixed result\n'); f.commit(); await f.cli('prepare', f.request);
    expect((await f.state()).candidate.coverage).toBeUndefined();
    await f.report({ ordinary: true, delta: 'unproved', closes: ['F1'] });
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
  });
  it('refuses a repair delta that leaves a material card open or confirms the wrong delta', async () => {
    const f = await fixture(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken fixture result', material: true }] }); await f.report();
    await f.write('app.ts', 'fixed result\n'); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state();
    await f.report({ ordinary: true, delta: next.candidate.coverage.delta });
    await expect(f.cli('verify')).rejects.toThrow('close every material finding');
    await f.report({ ordinary: true, delta: 'wrong', closes: ['F1'] });
    await expect(f.cli('verify')).rejects.toThrow('exact delta');
  });
  it('replays the cumulative repair after a full FAIL and a delta-only FAIL', async () => {
    const f = await fixture(); await f.review();
    await f.write('anchor.md', 'latest candidate with full reports\n'); const anchor = f.commit(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken fixture', material: true }] });
    await f.report({ verdict: 'FAIL' });
    const protectedPath = 'scripts/agent-review-extra.mjs';
    await f.write(protectedPath, 'first repair\n'); f.commit(); await f.cli('prepare', f.request);
    const first = await f.state();
    await f.report({ ordinary: true, delta: first.candidate.coverage.delta, verdict: 'FAIL', findings: [{ id: 'F2', summary: 'repair still broken', material: true }] });
    const failed = await f.state();
    await f.write('app.ts', 'second repair\n'); f.commit(); await f.cli('prepare', f.request);
    const next = await f.state(); const head = next.candidate.head;
    const delta = digest(await sourceGit(f.cwd, 'diff', '--binary', '--full-index', '--no-renames', anchor, head));
    expect(next.candidate.coverage).toEqual({ kind: 'repair', previous: digest(failed.history),
      from: { base: f.base, head: first.candidate.head, tree: first.candidate.tree }, delta,
      proof: { cumulativeFrom: anchor, paths: ['app.ts', protectedPath], modeChanged: false },
    });
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0])).toMatchObject({
      requirements: { scope: 'repair-delta', floor: 2 }, coverage: { cumulativeFrom: anchor, paths: ['app.ts', protectedPath] },
    });
    await f.report({ ordinary: true, delta, closes: ['F1'] });
    expect(verdict(await f.state(), next.candidate, Date.now()).reason).toContain('2 independent PASS');
    await f.report({ ordinary: true, delta });
    expect(verdict(await f.state(), next.candidate, Date.now()).reason).toContain('close every material finding');
    await f.report({ ordinary: true, delta, closes: ['F2'] });
    await expect.soft(f.cli('verify')).resolves.toBe(0);
    const receipt = receiptSummary(await f.state(), 12, Date.now());
    const body = receiptBody(receipt);
    expect(body).toContain('Reviewer floor 2 · Scope repair-delta');
    await expect(admitSourceReceipt(f.cwd, f.base, head, body)).resolves.toEqual(receipt);
  });
  it('refuses cumulative repair across divergent fresh prepares in local and hosted replay', async () => {
    const f = await fixture();
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.risk = 'routine';
    await writeFile(f.request, JSON.stringify(request));
    const protectedPath = 'scripts/agent-review-anchor.mjs'; const source = 'protected fixture\n';
    await f.write(protectedPath, source); const anchorHead = f.commit();
    const anchor = await f.review();

    f.git('checkout', '-q', '--detach', f.base);
    await f.write('side.md', 'side of divergent merge\n'); const side = f.commit();
    f.git('checkout', '-q', '--detach', f.base);
    await f.write('branch.md', 'other side of divergent merge\n'); f.commit();
    f.git('merge', '--no-ff', '-qm', 'divergent merge', side);
    await f.cli('prepare', '--new', f.request);
    f.git('checkout', '-q', '--detach', anchorHead);
    f.git('rm', protectedPath); await f.write('app.ts', f.git('show', f.base + ':app.ts') + '\n');
    await f.write('return.md', 'return to the original branch\n'); f.commit();
    await f.cli('prepare', '--new', f.request);
    await expect(f.cli('verify')).resolves.toBe(0);

    await f.write(protectedPath, source); await f.write('app.ts', 'first repair\n');
    const firstHead = f.commit(); await f.cli('prepare', f.request);
    const first = await f.state();
    await f.report({ ordinary: true, delta: first.candidate.coverage.delta, verdict: 'FAIL',
      findings: [{ id: 'F1', summary: 'first repair remains incomplete', material: true }] });
    const failed = await f.state();
    await f.write('app.ts', 'second repair\n'); const head = f.commit(); await f.cli('prepare', f.request);
    const next = await f.state();
    expect.soft(next.candidate.coverage).toBeUndefined();
    await f.cli('status', '--explain');
    expect.soft(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements).toMatchObject({ scope: 'full', floor: 2 });

    // The final Git range is linear even though the recorded prepare history is not.
    expect(await sourceGit(f.cwd, 'rev-list', '--merges', anchorHead + '..' + head)).toBe('');
    const delta = digest(await sourceGit(f.cwd, 'diff', '--binary', '--full-index', '--no-renames', anchorHead, head));
    const edge = { kind: 'repair', previous: digest(failed.history),
      from: { base: f.base, head: firstHead, tree: first.candidate.tree }, delta,
      proof: { paths: ['app.ts', 'return.md'], modeChanged: false, cumulativeFrom: anchorHead },
    };
    next.candidate.coverage = edge; next.history.at(-1).candidate.coverage = edge;
    await writeFile(join(f.scratch, 'agent-review/session.json'), JSON.stringify(next));
    await f.report({ ordinary: true, delta });
    const session = await f.state();
    await expect.soft(f.cli('verify')).rejects.toThrow('recorded coverage proof differs');
    const receipt = { ...receiptSummary(anchor, 12, Date.now()), head, tree: next.candidate.tree, session, sessionDigest: digest(session) };
    const body = ECONOMY_RECEIPT_MARKER + '\n```json\n' + JSON.stringify(receipt) + '\n```';
    await expect(admitSourceReceipt(f.cwd, f.base, head, body)).rejects.toThrow('receipt wait expired');
  }, 30_000);
  it('prepares a full review when the cumulative patch exceeds the Git buffer', async () => {
    const f = await fixture(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'initial repair needed', material: true }] });
    await f.report({ verdict: 'FAIL' });
    const patchSize = 9 * 1024 * 1024;
    await f.write('first.txt', 'a'.repeat(patchSize) + '\n');
    f.commit(); await f.cli('prepare', f.request);
    const first = await f.state();
    expect(first.candidate.coverage.kind).toBe('repair');
    await f.report({ ordinary: true, delta: first.candidate.coverage.delta, verdict: 'FAIL' });
    await f.write('second.txt', 'b'.repeat(patchSize) + '\n'); const head = f.commit();
    await expect(sourceGit(f.cwd, 'diff', '--binary', '--full-index', '--no-renames', f.head, head))
      .rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });

    await expect(f.cli('prepare', f.request)).resolves.toBe(0);
    expect((await f.state()).candidate).toMatchObject({ head });
    expect((await f.state()).candidate.coverage).toBeUndefined();
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements).toMatchObject({ scope: 'full', floor: 2 });
  }, 30_000);
  it.each(['no full prefix', 'changed main base', 'changed stack base', 'changed intent'])('requires a full review after a delta-only FAIL with %s', async boundary => {
    const f = await fixture();
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.risk = 'routine';
    await writeFile(f.request, JSON.stringify(request));
    if (boundary !== 'no full prefix') {
      await f.cli('prepare', f.request);
      await f.report();
      // A stored legacy FAIL supplies a full report without a finding to close.
      const prior = await f.state();
      prior.history.at(-1).report.verdict = 'FAIL';
      await writeFile(join(f.scratch, 'agent-review/session.json'), JSON.stringify(prior));
    }
    if (boundary === 'changed main base') f.git('update-ref', 'refs/remotes/origin/main', f.head);
    if (boundary === 'changed stack base') f.env.OPENLUP_STACK_BASE = f.head;
    if (boundary === 'changed intent') {
      request.intent.criteria = 'Revised fixture outcome'; await writeFile(f.request, JSON.stringify(request));
    }
    const base = boundary === 'changed main base' || boundary === 'changed stack base' ? f.head : f.base;
    await f.write('app.ts', f.git('show', `${base}:app.ts`) + '\n');
    await f.write('repair.md', 'zero-floor candidate without full reports\n'); f.commit();
    await f.cli('prepare', ...(boundary === 'changed intent' ? ['--new'] : []), f.request);
    await expect(f.cli('verify')).resolves.toBe(0);
    await f.write('app.ts', 'first repair\n'); f.commit(); await f.cli('prepare', f.request);
    const first = await f.state();
    expect(first.candidate.coverage.kind).toBe('repair');
    await f.report({ ordinary: true, delta: first.candidate.coverage.delta, verdict: 'FAIL',
      findings: [{ id: 'F2', summary: 'first repair remains incomplete', material: true }] });
    await f.write('app.ts', 'second repair\n'); f.commit(); await f.cli('prepare', f.request);
    expect((await f.state()).candidate.coverage).toBeUndefined();
    await f.cli('status', '--explain');
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0]).requirements).toMatchObject({ scope: 'full', floor: 1 });
  });
  it('refuses a new advice-only FAIL without writing state and replays one already stored', async () => {
    const f = await fixture();
    const session = await f.review();
    expect(session.version).toBe(3);
    const statePath = join(f.scratch, 'agent-review/session.json');
    const before = await readFile(statePath, 'utf8');
    const failure = {
      verdict: 'FAIL',
      findings: [{ id: 'A1', summary: 'optional polish', material: false }],
    };
    await expect(f.report(failure))
      .rejects.toThrow('a FAIL needs a material finding or an open material finding left unclosed; record non-material findings as advice on a PASS');
    expect(await readFile(statePath, 'utf8')).toBe(before);

    const { report, at } = session.history.at(-1);
    session.history.push({ type: 'report', at, report: { ...report, ...failure, reviewer: 'legacy-reviewer' } });
    const stored = JSON.stringify(session);
    await writeFile(statePath, stored);

    await expect(f.cli('status')).resolves.toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0])).toEqual(session);
    await expect(f.cli('status', '--explain')).resolves.toBe(0);
    expect(JSON.parse(vi.mocked(console.log).mock.lastCall?.[0])).toMatchObject({ status: 'verify_required', openFindings: [] });
    await expect(f.cli('verify')).resolves.toBe(0);
    expect(vi.mocked(console.log).mock.lastCall?.[0]).toBe('reviewed');
    expect(await readFile(statePath, 'utf8')).toBe(stored);
  });
  it('keeps integrations dependent on a passing prior verdict', async () => {
    const f = await fixture(); await f.cli('prepare', f.request);
    await f.report({ verdict: 'FAIL', findings: [{ id: 'F1', summary: 'broken result', material: true }] }); await f.report({ verdict: 'FAIL' });
    const main = await f.mainMove(() => f.write('other.ts', 'main addition\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate main', main); await f.cli('prepare', f.request);
    expect((await f.state()).candidate.coverage).toBeUndefined();
  });
  it.each([
    ['docs/guide.md', 'prose', 0], ['AGENTS.md', 'prose', 1], ['.github/README.md', 'unknown', 1],
    ['.claude/rules.md', 'routine', 1], ['nested/SKILL.md', 'routine', 1], ['app.ts', 'unknown', 1], ['app.ts', 'behavior', 2],
  ])('verifies and admits %s with declared %s and %i full reports', async (path, risk, floor) => {
    const f = await fixture();
    if (path !== 'app.ts') await f.write('app.ts', 'export const before = 1;\n');
    await f.write(path, 'changed fixture\n'); f.commit();
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.risk = risk; await writeFile(f.request, JSON.stringify(request));
    await f.cli('prepare', f.request);
    for (let index = 0; index < floor; index++) {
      await expect(f.cli('verify')).rejects.toThrow(`${floor} independent PASS`); await f.report();
    }
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const session = await f.state(); const receipt = receiptSummary(session, 12, Date.now());
    expect(admit({ receipt, observed: { ...session.candidate, pr: 12, baseValid: true }, now: Date.now() }).ok).toBe(true);
  });
  it.each([false, true])('accepts historical cycle fields and continue events (v3: %s)', async enabled => {
    const f = await fixture(enabled); const session = await f.review();
    session.cycle = 99; session.allowedCycles = 3;
    for (const event of session.history) if (event.type === 'prepare') event.cycle = 99;
    session.history.push({ type: 'continue', note: 'Historical owner continuation', at: Date.now() });
    await writeFile(join(f.scratch, 'agent-review/session.json'), JSON.stringify(session));
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
    await expect(f.cli('continue', 'obsolete')).rejects.toThrow('use prepare');
    expect(await f.state()).toEqual(session);
  });
  it('keeps evidence valid without expiry for verify, receipt and queue admission', async () => {
    const f = await fixture(); const session = await f.review();
    vi.spyOn(Date, 'now').mockReturnValue(coverageState(session).expires + 30 * DAY);
    await expect(f.cli('verify')).resolves.toBe(0); await expect(f.cli('receipt', '12')).resolves.toBe(0);
  });
  it('replays a historical renewal event without re-proving it', async () => {
    const f = await fixture(); const session = await f.review(); const state = coverageState(session); const at = state.earliest + DAY;
    // The shape the earlier renewal command recorded; it stays valid evidence after renewal was removed.
    const renewed = structuredClone(session);
    renewed.history.push({ type: 'renew', previous: digest(session.history), at, head: session.candidate.head, tree: session.candidate.tree,
      base: session.candidate.base, policy: digest(session.candidate.rules), oldExpiry: state.expires,
      expires: Math.min(at + DAY, state.earliest + 3 * DAY), proof: { main: f.base, untouched: true } });
    await validateEconomySession(f.cwd, renewed);
    expect(verdict(renewed, renewed.candidate, at + 30 * DAY).ok).toBe(true);
    const tampered = structuredClone(renewed); tampered.history.at(-1).expires += 1;
    expect(verdict(tampered, tampered.candidate, at).ok).toBe(true);
  });
  it.each([false, true])('replays historical session fields and receipts (v3: %s)', async enabled => {
    const f = await fixture(enabled);
    await f.write('app.ts', 'export const before = 1;\n'); await f.write('AGENTS.md', 'Original instructions.\n'); f.commit();
    const request = JSON.parse(await readFile(f.request, 'utf8')); request.intent.risk = 'routine'; await writeFile(f.request, JSON.stringify(request));
    const session = await f.review(); const now = Date.now();
    session.cycle = 2; session.allowedCycles = 3;
    for (const event of session.history) if (event.type === 'prepare') event.cycle = 1;
    session.history.push({ type: 'continue', note: 'Historical continuation', at: now });
    await expect(validateEconomySession(f.cwd, session)).resolves.toBeUndefined();
    expect(verdict(session, session.candidate, now + DAY).ok).toBe(true);
    const receipt = receiptSummary(session, 12, now + DAY);
    expect(admit({ receipt, observed: { ...session.candidate, pr: 12, baseValid: true }, now: now + DAY }).ok).toBe(true);
  });
  it('an enabling topic with an old base stays v2', async () => {
    const f = await fixture(false); await f.write('scripts/agent-review-decide.mjs', 'export const REVIEW_RULES_VERSION = 3;\n'); f.commit();
    const session = await f.review(); expect(session.version).toBe(2); expect(session.candidate.rules).toBeUndefined();
    const candidate = await captureSessionCandidate(f.cwd, undefined, { env: {} }); expect(await captureReviewRules(f.cwd, candidate)).toBeUndefined();
    const reader = await import('./agent-review-queue.mjs');
    const summary = receiptSummary(session, 12, Date.now()); expect(summary).not.toHaveProperty('version');
    expect(reader.parseReceipt(`${ECONOMY_RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(summary)}\n\`\`\``)).toBeNull();
  });
  it('replays a v2 prefix after enabling v3 with two fresh full reviews and preserves absent rules', async () => {
    const f = await fixture(false); const prior = await f.review();
    expect(prior.version).toBe(2); expect(prior.candidate).not.toHaveProperty('rules');
    const main = await f.mainMove(() => f.write('scripts/agent-review-decide.mjs', 'export const REVIEW_RULES_VERSION = 3;\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate enabled rules', main);
    await f.cli('prepare', f.request); const next = await f.state();
    expect(next.version).toBe(3); expect(next.candidate.rules.version).toBe(3);
    expect(next.history.slice(0, prior.history.length)).toEqual(prior.history);
    expect(next.history[prior.history.length]).toMatchObject({ type: 'rules', version: 3 });

    expect(next.candidate.coverage).toBeUndefined();
    await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).rejects.toThrow('2 independent PASS');
    await f.report(); await expect(f.cli('verify')).resolves.toBe(0);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const reviewed = await f.state();
    await expect(validateEconomySession(f.cwd, reviewed)).resolves.toBeUndefined();
    expect(verdict(reviewed, reviewed.candidate, Date.now()).ok).toBe(true);
    const summary = receiptSummary(reviewed, 12, Date.now());
    expect(parseReceipt(`${ECONOMY_RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(summary)}\n\`\`\``)).toEqual(summary);
    const fabricatedLegacyRules = structuredClone(reviewed);
    fabricatedLegacyRules.history.find(event => event.type === 'prepare').candidate.rules = reviewed.candidate.rules;
    await expect(validateEconomySession(f.cwd, fabricatedLegacyRules)).rejects.toThrow('recorded policy or base rules differ');
    const missingEnabledRules = structuredClone(reviewed);
    delete missingEnabledRules.history.findLast(event => event.type === 'prepare').candidate.rules;
    await expect(validateEconomySession(f.cwd, missingEnabledRules)).rejects.toThrow('recorded policy or base rules differ');
  });
  it('binds v3 summaries to complete history and the actual head', async () => {
    const f = await fixture(); const session = await f.review(); const summary = receiptSummary(session, 12, Date.now());
    const body = `${ECONOMY_RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(summary)}\n\`\`\``;
    expect(parseReceipt(body)).toEqual(summary); expect(summary.sessionDigest).toBe(digest(session));
  });
});

describe('coverage preconditions in real histories', () => {
  it('does not inherit incomplete first coverage across a main merge', async () => {
    const f = await fixture(); await f.cli('prepare', f.request); await f.report();
    const main = await f.mainMove(() => f.write('other.ts', 'main\n')); f.git('merge', '--no-ff', '-qm', 'integrate', main);
    await f.cli('prepare', f.request); expect((await f.state()).candidate.coverage).toBeUndefined();
    await expect(f.cli('verify')).rejects.toThrow('PASS');
  });
  it('rejects incomplete or altered receipt histories rather than trust inherited reviewer arrays', async () => {
    const f = await fixture(); const session = await f.review();
    const root = structuredClone(session); root.history.find(event => event.type === 'report').report.tree = 'a'.repeat(40);
    expect(verdict(root, root.candidate, Date.now()).ok).toBe(false);
  });
});

describe('fixture dependency evidence', () => {
  it.each([false, true])('reviews a fixture repair as its delta (product consumer: %s)', async product => {
    const f = await fixture(); await f.write('tests/fixtures/value.ts', 'export const value = 1;\n');
    await f.write('tests/helpers/parent.ts', "export { value } from '../fixtures/value.js';\n");
    await f.write(product ? 'src/consumer.ts' : 'tests/consumer.test.ts', "import { value } from '../tests/helpers/parent.js';\n"); f.commit(); await f.review();
    await f.write('tests/fixtures/value.ts', 'export const value = 2;\n'); f.commit(); await f.cli('prepare', f.request);
    expect((await f.state()).candidate.coverage?.kind).toBe('repair');
  });
});


describe('v3 source admission from real Git objects', () => {
  it.each(['newly compressed', 'historical framed raw v3'])('admits a %s receipt through the full queue reader', async format => {
    const f = await fixture(); await f.review();
    const main = await f.mainMove(() => f.write('other.ts', 'main\n'));
    f.git('merge', '--no-ff', '-qm', 'integrate', main); await f.cli('prepare', f.request); const session = await f.state();
    const summary = receiptSummary(session, 12, Date.now());
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    const emitted = vi.mocked(console.log).mock.lastCall?.[0];
    expect(emitted.split('\n')[0]).toBe(COMPRESSED_RECEIPT_MARKER);
    expect(emitted).toBe(receiptBody(summary));
    const body = format === 'newly compressed' ? emitted : emitted
      .replace(COMPRESSED_RECEIPT_MARKER, ECONOMY_RECEIPT_MARKER)
      .replace(/```text\n[^\n]+/u, () => '```json\n' + JSON.stringify(summary));
    expect(body).toContain('Reviewer floor 0 · Scope git');
    expect(parseReceipt(body)).toEqual(summary);
    await expect(admitSourceReceipt(f.cwd, main, session.candidate.head, body)).resolves.toEqual(summary);
  });
});

describe('portable review on real Git objects', () => {
  const policy = "const PORTABLE_REVIEW = 'openlup-portable-review-20261103';\n";
  const lock = (node: string, version = '1.0.0') => JSON.stringify({
    lockfileVersion: 3, packages: { 'packages/platform': { engines: { node } }, 'node_modules/sample': { version } },
  }) + '\n';
  const oldFiles = {
    '.nvmrc': '24.21.0\n',
    'package-lock.json': lock('24.x'),
    '.github/VERSIONING_AND_EOL.md': 'Existing publication instructions.\n',
    'scripts/agent-review-session.mjs': '// original source\n',
  };
  for (const order of ['policy first', 'metadata first']) {
    it('accepts the original receipt across both base changes: ' + order, async () => {
      const f = await fixture(true, [], oldFiles);
      const source = await f.review();
      const original = receiptSummary(source, 12, Date.now());
      const body = `${ECONOMY_RECEIPT_MARKER}\n\`\`\`json\n${JSON.stringify(original)}\n\`\`\``;
      const packageMove = () => f.write('package-lock.json', lock('>=24'));
      const policyMove = async () => {
        await f.write('scripts/agent-review-session.mjs', policy);
        await f.write('scripts/agent-review-registry.test.ts', '// rollout fixture\n');
      };
      const first = await f.mainMove(order === 'policy first' ? policyMove : packageMove);
      const main = await f.mainMove(order === 'policy first' ? packageMove : policyMove, first);
      const tree = f.git('merge-tree', '--write-tree', main, f.head);
      const groupHead = f.git('commit-tree', tree, '-p', main, '-p', f.head, '-m', 'queued group');
      const pr = { number: 12, state: 'open', draft: false, base: { ref: 'main' }, head: { sha: f.head } };
      const api = { get: vi.fn(async (path: string) => path.includes('/pulls/') ? pr
        : path.includes('/collaborators/') ? { permission: 'write' }
        : path.includes('/issues/') ? [{ id: 1, user: { login: 'owner', type: 'User' }, author_association: 'OWNER',
          body }]
        : { object: { sha: main } }) };
      const runGit = (cwd: string, ...args: string[]) => args.includes('fetch') ? Promise.resolve('') : sourceGit(cwd, ...args);
      const sleep = vi.fn();
      await expect(waitNativeAdmission({ cwd: f.cwd, api, runGit, sleep,
        event: { action: 'checks_requested', repository: { private: false }, merge_group: {
          base_ref: 'refs/heads/main', head_ref: 'refs/heads/gh-readonly-queue/main/pr-12-ab', base_sha: main, head_sha: groupHead,
        } }, env: { GITHUB_REPOSITORY: 'openlup/openlup', GITHUB_EVENT_NAME: 'merge_group' },
      })).resolves.toEqual(original);
      expect(sleep).not.toHaveBeenCalled();
      await expect(f.cli('receipt', '12')).resolves.toBe(0);
      expect(await f.state()).toEqual(source);
      await expect(carryOverSourceReview(f.cwd, source.candidate, { base: main, tree, trustedMain: f.base })).resolves.toMatchObject({ ok: true });
    });
  }

  it('keeps a legacy v2 review across the exact committed registry union', async () => {
    const f = await fixture(false, [], oldFiles);
    const path = REGISTRY_PATHS[0];
    const base = f.git('show', f.base + ':' + path) + '\n';
    await f.write(path, addRegistry(path, base, 'zz-row-a'));
    const reviewed = f.commit();
    const prior = await f.review();
    const oldReceipt = receiptSummary(prior, 12, Date.now());
    const rollout = await f.mainMove(async () => {
      await f.write('scripts/agent-review-session.mjs', policy);
      await f.write('scripts/agent-review-decide.mjs', 'export const REVIEW_RULES_VERSION = 3;\n');
    });
    const main = await f.mainMove(async () => {
      await f.write('package-lock.json', lock('>=24'));
      await f.write(path, addRegistry(path, base, 'zz-row-b'));
    }, rollout);
    expect(() => f.git('merge', '--no-ff', '--no-commit', main)).toThrow();
    await f.write(path, registryUnion(path, base, f.git('show', reviewed + ':' + path) + '\n', f.git('show', main + ':' + path) + '\n'));
    f.commit();
    await f.cli('prepare', f.request);
    const next = await f.state();
    expect(next.history.slice(0, prior.history.length)).toEqual(prior.history);
    expect(next.candidate.coverage.proof.kind).toBe('portable-registry-union');

    expect(coverageState(next).expires).toBe(oldReceipt.expires);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
    vi.spyOn(Date, 'now').mockReturnValue(oldReceipt.expires + 30 * DAY);
    await expect(f.cli('receipt', '12')).resolves.toBe(0);
  }, 15_000);
  it('preserves the v3 workspace npm policy fingerprint', async () => {
    const f = await fixture();
    const path = 'packages/outbox/.npmrc';
    expect(protectedCoveragePath(path)).toBe(false);
    await f.write(path, 'engine-strict=true\n');
    f.commit();
    const source = await f.review();
    expect(source.candidate.rules.head).toBe(source.candidate.rules.base);
    await validateEconomySession(f.cwd, source);
  });

  it.each([
    ['legacy workspace npm policy', false, 'packages/outbox/.npmrc', 'git'],
    ['portable workspace npm policy', true, 'packages/outbox/.npmrc', 'portable-git'],
    ['portable unrelated source', true, 'unrelated.ts', 'portable-git'],
  ])('selects the committed integration proof from its landed base: %s', async (_name, landed, path, expected) => {
    const f = await fixture(true, [], landed ? { 'scripts/agent-review-session.mjs': policy } : {});
    await f.review();
    const main = await f.mainMove(() => f.write(path, 'fixture change\n'));
    f.git('merge', '--no-ff', '--no-commit', main);
    f.commit();
    await f.cli('prepare', f.request);
    const prepared = await f.state();
    expect(prepared.candidate.coverage?.proof.kind).toBe(expected);
    if (expected) {
      await validateEconomySession(f.cwd, prepared);
      await expect(f.cli('receipt', '12')).resolves.toBe(0);
    } else {
      await expect(f.cli('receipt', '12')).rejects.toThrow('independent PASS reports required');
    }
  });

});
