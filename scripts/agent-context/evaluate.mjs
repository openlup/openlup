// Static query smoke matrix. This is not an agent-outcome benchmark. A row is added in the change that adds the guide page
// it targets, and a storefront reference row's target heading is checked against its committed page by that page's test.
// The maturity row names no symbol in advance. It takes the first
// symbol declared experimental inside a stable subpath of the installed core, so promoting a symbol never breaks the matrix.
// The row is skipped (and passes) only when no `.d.ts` file under a stable subpath's directory mentions @experimental; if one does
// and no symbol can be picked, the row fails, so a blind picker is never mistaken for a clean core.
// A row with `first: true` also needs the first CLI hit to be in its guide page with a span matching its target, so a
// page that must rank ahead of a neighbour fails when the neighbour ranks first. A row with `exportMaturity` names its
// symbol in `query` and also needs a declared public export hit for it that reports that maturity. A guide row, and a
// row with `first` or `exportMaturity` and a `direct`, also needs a target match in the first eight rg lines, sorted by
// path so the gate is repeatable; the rg comparator of any other row is reported only.
// Usage: from a trusted cold consumer, run node /path/to/scripts/agent-context/evaluate.mjs
// Reads installed artifacts only. No writes, network or package installation. Only the maturity row needs a dependency:
// the repository's own TypeScript compiler, which reads its tag.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, join, relative } from 'node:path';
import { env } from 'node:process';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { matrixExitCode } from './matrix-exit.mjs';

const tasks = Object.freeze([
  { id: 'exact-retry', query: 'nextRetryAttemptAt', direct: 'nextRetryAttemptAt', target: 'nextRetryAttemptAt' },
  { id: 'exact-upgrade', query: 'planAppUpgrade', direct: 'planAppUpgrade', target: 'planAppUpgrade' },
  { id: 'exact-http', query: 'createNodeHttpRuntime', direct: 'createNodeHttpRuntime', target: 'createNodeHttpRuntime' },
  { id: 'critical-cycle', query: 'late delivery monotonic clamp', direct: 'monotonic|late.delivery', target: 'monotonic' },
  { id: 'upgrade-conflict', query: 'application file upgrade local edits conflict', direct: 'divergent changed files|local edits', target: 'refuses divergent changed files' },
  { id: 'role-proof-boundary', query: 'legacy bootstrap role install readiness', direct: 'rolePrerequisitesMet|install readiness', target: 'rolePrerequisitesMet[\\s\\S]{0,60}does not establish' },
  { id: 'transaction-outbox', query: 'PostgreSQL enqueue transaction', direct: 'enqueue|transaction', target: 'enqueue', packageName: '@openlup/outbox' },
  { id: 'catalogue-net-content', query: 'publish net content ml', direct: 'Discover the grammar', target: '^## Discover the grammar(?:\\n|$)', guide: 'how-to/extend/catalogue-extension.md' },
  { id: 'catalogue-refusal-fix', query: 'catalogue refusal code fix', direct: 'Catalogue refusal code fixes', target: '^## Catalogue refusal code fixes(?:\\n|$)', guide: 'reference/refusal-codes.md' },
  { id: 'storefront-result-meaning', query: 'what does vacuous mean in a storefront verdict', direct: '^## Results$', target: '^## Results(?:\\n|$)', guide: 'reference/storefront-verdict.md' },
  { id: 'storefront-verdict-format', query: 'storefront verdict format', direct: '^# Storefront verdict$', target: '^# Storefront verdict(?:\\n|$)', guide: 'reference/storefront-verdict.md' },
  { id: 'storefront-capability-gaps', query: 'what can a store not build yet', direct: '^## What a store cannot build yet$', target: '^## What a store cannot build yet(?:\\n|$)', guide: 'reference/storefront-capabilities.md' },
  { id: 'storefront-resume-browser', query: 'resume checkout after reload in the browser', direct: '^# Resume a checkout after a reload or lost response in the browser$', target: '^# Resume a checkout after a reload or lost response in the browser(?:\\n|$)', guide: 'how-to/build/resume-checkout-in-the-browser.md', first: true },
  { id: 'starter-owned-client', query: 'own the client', direct: '^# Own the client$', target: '^# Own the client(?:\\n|$)', guide: 'how-to/build/own-the-client.md', first: true },
  { id: 'storefront-fixture-preview', query: 'preview checkout states without a database', direct: '^## Preview and prove without a database$', target: '^## Preview and prove without a database(?:\\n|$)', guide: 'how-to/build/resume-checkout-in-the-browser.md' },
  { id: 'storefront-states-sheet', query: 'storefront fixture state contact sheet states:sheet', direct: '^## Preview and prove without a database$', target: '^## Preview and prove without a database(?:\\n|$)', guide: 'how-to/build/resume-checkout-in-the-browser.md' },
  { id: 'storefront-lost-response', query: 'lost response duplicate order', direct: '^## Keep one order after a lost response or a duplicate submit$', target: '^## Keep one order after a lost response or a duplicate submit(?:\\n|$)', guide: 'how-to/build/resume-checkout-in-the-browser.md', first: true },
  { id: 'storefront-controller-maturity', query: 'createPurchaseContinuation', direct: '"\\./storefront"', target: '"\\./storefront"', packageName: '@openlup/platform', exportMaturity: 'stable' },
  { id: 'polish-with-symbol', query: 'Gdzie jest nextRetryAttemptAt i retry?', direct: 'nextRetryAttemptAt|retry', target: 'nextRetryAttemptAt' },
  { id: 'polish-freeform', query: 'Czy opóźniona dostawa przesuwa kolejny cykl wcześniej?', direct: 'opóźniona|dostawa|wcześniej', target: 'monotonic|late.payment|late.delivery', exploratory: true },
  { id: 'symbol-maturity', maturity: 'experimental' },
  { id: 'no-match-not-absence', query: 'quantumBananaSeam', direct: 'quantumBananaSeam', absent: true },
]);

// The caller must select a trusted installation as its working directory.
// CI also has a fixed consumer prepared by the lookup-matrix job.
const requested = process.argv[2];
const runner = env.GITHUB_ACTIONS === 'true' && env.RUNNER_TEMP
  ? join(env.RUNNER_TEMP, 'lookup-consumer') : undefined;
const location = requested === undefined ? process.cwd() : runner;
if (!location || (requested !== undefined && requested !== runner) || process.argv.length > 3) {
  throw new Error('Run the matrix from the trusted installed consumer directory');
}
const root = realpathSync(location);
if (root !== resolve(location)) throw new Error('Expected a standalone consumer directory');
const cli = join(root, 'node_modules/@openlup/core/dist/agent-context-cli.js');
const scope = join(root, 'node_modules/@openlup');
for (const name of ['core', 'outbox', 'platform']) {
  if (!existsSync(join(scope, name, 'package.json'))) throw new Error(`The matrix requires the selected ${name} artifact; use a full-set consumer`);
}
const mentionsExperimental = (text) => /@experimental(?![\w$-])/u.test(text);
const declarationFiles = (directory) => readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? declarationFiles(join(directory, entry.name)) : entry.name.endsWith('.d.ts') ? [join(directory, entry.name)] : []);
// Walks each stable subpath's entry file and the files it re-exports with `export *`. The first top-level declaration
// that starts its line (as the lookup's export collector requires) and carries `@experimental` is the row's symbol.
// The tag is read with the repository's TypeScript compiler, the reference the lookup's own reader is held to, so
// a match inside a code span or an inline link does not count. Returns the symbol, or `sawTag: true` when a `.d.ts` file
// under a stable subpath's directory mentions `@experimental` but no symbol qualified (the picker is blind there), or neither.
function experimentalInStableSubpath() {
  let ts;
  try { ts = createRequire(import.meta.url)('typescript'); }
  catch { throw new Error('symbol-maturity reads declaration tags with the repository TypeScript compiler; run the matrix from a repository checkout after npm ci'); }
  const core = join(scope, 'core');
  const surface = JSON.parse(readFileSync(join(core, 'release-gates.json'), 'utf8')).packageSurface;
  let sawTag = false;
  for (const subpath of Object.keys(surface).sort()) {
    if (surface[subpath].maturity !== 'stable' || typeof surface[subpath].entrypoint !== 'string') continue;
    const entry = join(core, surface[subpath].entrypoint);
    // A subpath that owns a directory of declarations is scanned whole for the tag, reached or not; one whose entry file
    // sits directly in dist is scanned only through its own entry file.
    const directory = resolve(entry, '..');
    sawTag ||= directory !== join(core, 'dist') ? declarationFiles(directory).some((file) => mentionsExperimental(readFileSync(file, 'utf8'))) : mentionsExperimental(readFileSync(entry, 'utf8'));
    const queue = [entry];
    const seen = new Set();
    while (queue.length) {
      const file = queue.shift();
      if (seen.has(file) || !existsSync(file)) continue;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      for (const statement of source.statements) {
        if (ts.isExportDeclaration(statement)) {
          if (!statement.exportClause && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith('.')) {
            queue.push(resolve(file, '..', statement.moduleSpecifier.text.replace(/\.js$/u, '.d.ts')));
          }
          continue;
        }
        const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
        if (!modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) || modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) continue;
        const name = ts.isVariableStatement(statement) ? statement.declarationList.declarations[0]?.name : statement.name;
        if (!name || !ts.isIdentifier(name) || source.getLineAndCharacterOfPosition(statement.getStart(source)).character !== 0) continue;
        if (ts.getJSDocTags(statement).some((tag) => tag.tagName.text === 'experimental')) return { subpath, symbol: name.text };
      }
    }
  }
  return { sawTag };
}
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');

// Handoff benchmark, scored separately from the page-specific CLI/rg smoke matrix.
// Use a complete cold npm consumer. Reject workspace links before starting any installed code.
function readConsumerJson(path) {
  if (realpathSync(path) !== path) throw new Error('Linked consumer metadata refused');
  return JSON.parse(readFileSync(path, 'utf8'));
}
if (realpathSync(cli) !== cli) throw new Error('Linked consumer CLI refused');
const lock = readConsumerJson(join(root, 'package-lock.json'));
const artifacts = ['core', 'outbox', 'platform'].map(name => {
  const directory = join(scope, name);
  const pkg = readConsumerJson(join(directory, 'package.json'));
  const entry = lock.packages[`node_modules/@openlup/${name}`];
  if (directory !== realpathSync(directory) || pkg.name !== `@openlup/${name}` || entry?.link ||
      typeof entry?.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) ||
      typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(pkg.version) || entry.version !== pkg.version) throw new Error(`Expected locked artifact for ${name}`);
  return { name: pkg.name, version: pkg.version, integrity: entry.integrity };
});
if (new Set(artifacts.map(item => item.version)).size !== 1) throw new Error('Expected matched OpenLup versions');
const imports = ['@openlup/core/subscription', '@openlup/outbox', '@openlup/platform/account-support'];
const check = spawnSync(process.execPath, ['--input-type=module', '--eval',
  'for (const name of process.argv.slice(1)) await import(name)', ...imports], { cwd: root, encoding: 'utf8' });
if (check.status !== 0) throw new Error(`Consumer import failed: ${check.stderr}`);

const prompts = [
  ['how-to/build/customize-the-starter.md', 'Change the free shipping threshold',
    'Where do I raise the free shipping threshold?', 'Jak podnieść próg darmowej dostawy?'],
  ['reference/limits.md', 'Mixed cart',
    'Can a one-time item share a cart with a subscription?', 'Subskrypcja i zakup jednorazowy razem w koszyku?'],
  ['concepts/checkout.md', 'Turn off the starter acquisition offer',
    'Disable the welcome discount for new subscriptions', 'Wyłącz powitalny rabat na subskrypcję'],
  ['concepts/checkout.md', 'Repair a paid sandbox subscription',
    'Fix a missing subscription after a customer paid in the sandbox', 'Jak naprawić brak opłaconej subskrypcji w sandboxie?'],
  ['concepts/subscriptions.md', 'Subscription delivery alignment',
    'How does delayed delivery affect a subscription cycle?', 'Jak spóźniona dostawa wpływa na cykl subskrypcji?'],
  ['concepts/subscriptions.md', 'Durable retry timing',
    'When are renewal payments retried?', 'Po jakim czasie ponowić płatność za odnowienie?'],
  ['concepts/orders.md', 'Reconcile a batch against refund statements',
    'Reconcile incremental refunds with cumulative refunds', 'Jak uzgodnić przyrostowe i skumulowane zwroty?'],
  ['concepts/checkout.md', 'Separate renewal intervals',
    'Can items renew on different schedules?', 'Jak odnawiać produkty w różnych odstępach?'],
];

function lookup(query) {
  const start = performance.now();
  const run = spawnSync(process.execPath, [cli, 'search', query, '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 8_000_000 });
  if (run.status !== 0) throw new Error(`CLI refused ${query}: ${run.stderr}`);
  return { output: JSON.parse(run.stdout), cliMs: performance.now() - start };
}

const handoff = ['en', 'pl'].map((language, index) => {
  const attempts = prompts.map(([page, heading, ...questions]) => {
    const query = questions[index];
    const { output, cliMs } = lookup(query);
    const top = output.hits.slice(0, 3);
    const rank = top.findIndex(hit => hit.file === join(scope, 'core/docs/guide', page) && hit.title.startsWith(heading)) + 1;
    return { query, page, heading, rank: rank || null, top: top.map(hit => hit.title), ms: Math.round(cliMs) };
  });
  const hits = attempts.filter(item => item.rank).length;
  return { id: `handoff-${language}`, hits, total: attempts.length, pass: hits >= 7, attempts };
});

const results = [...handoff];
for (const row of tasks) {
  let task = row;
  if (row.maturity) {
    const found = experimentalInStableSubpath();
    if (!found.symbol) {
      // No stable subpath carries the tag at all: nothing to check. A tag the walk could not turn into a symbol fails.
      results.push(found.sawTag
        ? { id: row.id, query: null, exploratory: false, pass: false, failure: 'a stable subpath declares @experimental but the picker found no symbol to look up' }
        : { id: row.id, query: null, exploratory: false, pass: true, skipped: 'no declaration file under a stable subpath of the installed core mentions @experimental' });
      continue;
    }
    // The target matches the package.json line that an export hit for the subpath cites.
    task = { ...row, query: found.symbol, direct: found.symbol, target: `"${escapeRegExp(found.subpath)}"`, packageName: '@openlup/core', subpath: found.subpath };
  }
  const { output, cliMs } = lookup(task.query);
  const target = task.target && new RegExp(task.target, 'iu');
  const guide = task.guide && join(scope, 'core/docs/guide', task.guide);
  let readable = true;
  let relevant = 0;
  let firstRelevant = false;
  for (const [index, hit] of output.hits.entries()) {
    const lines = readFileSync(hit.file, 'utf8').split('\n');
    readable &&= Number.isInteger(hit.start) && Number.isInteger(hit.end) && hit.start >= 1 && hit.end >= hit.start && hit.end <= lines.length;
    if ((!task.packageName || task.packageName === hit.packageName)
      && (!guide || hit.packageName === '@openlup/core' && hit.file === guide)
      && target?.test(lines.slice(hit.start - 1, hit.end).join('\n'))) {
      relevant++;
      firstRelevant ||= index === 0;
    }
  }
  const directStart = performance.now();
  // A single manually selected rg expression per task over the same installed bytes.
  // This is an observable search comparator, not equal-budget autonomous agent work.
  const direct = spawnSync('rg', ['--sort=path', '--no-heading', '--line-number', '--glob', '*.md', '--glob', '*.d.ts', '--glob', 'package.json', '--', task.direct, scope], { encoding: 'utf8', maxBuffer: 8_000_000 });
  const directMs = performance.now() - directStart;
  if (direct.status !== 0 && direct.status !== 1) throw new Error(`${task.id}: rg failed: ${direct.stderr}`);
  const directLines = direct.stdout.trim() ? direct.stdout.trim().split('\n') : [];
  const topDirect = directLines.slice(0, 8);
  const directRelevant = target ? topDirect.filter((line) => {
    if (!guide) return target.test(line);
    const prefix = `${guide}:`;
    if (!line.startsWith(prefix)) return false;
    const heading = /^\d+:(.*)$/u.exec(line.slice(prefix.length))?.[1];
    return heading !== undefined && target.test(heading);
  }).length : 0;
  // Some declared public export hit for the symbol reports the expected maturity (picked or named).
  const expectedMaturity = task.maturity ?? task.exportMaturity;
  const exportHit = expectedMaturity && output.hits.find((hit) => hit.reason === 'declared public export' && hit.title.endsWith(`(${task.query})`) && hit.maturity === expectedMaturity);
  const pass = readable && (task.absent ? output.hits.length === 0 : relevant > 0)
    && (!(guide || row.direct && (row.first || row.exportMaturity)) || directRelevant > 0) && (!task.first || firstRelevant) && (!expectedMaturity || Boolean(exportHit));
  results.push({ id: task.id, query: task.query, exploratory: task.exploratory ?? false, pass, ...(task.first ? { first: { hit: output.hits[0] ? `${relative(root, output.hits[0].file)}:${output.hits[0].start}-${output.hits[0].end}` : null, relevant: firstRelevant } } : {}), ...(expectedMaturity ? { maturity: { subpath: task.subpath ?? null, expected: expectedMaturity, reported: output.hits.find((hit) => hit.reason === 'declared public export' && hit.title.endsWith(`(${task.query})`))?.maturity ?? null } } : {}), cli: { ms: +cliMs.toFixed(2), hits: output.hits.length, readable, targetHitFraction: `${relevant}/${output.hits.length}`, citations: output.hits.map(({file,start,end}) => `${relative(root, file)}:${start}-${end}`) }, direct: { ms: +directMs.toFixed(2), matchingLines: directLines.length, firstEightTargetFraction: `${directRelevant}/${topDirect.length}`, expression: task.direct } });
}
console.log(JSON.stringify({ node: process.version, artifacts, imports, limits: ['Static source-target smoke checks; no agent completion/correctness claim.', 'One cold process per CLI query; OS caches are uncontrolled, one sample only.', 'rg uses frozen human-selected expressions and all packed Markdown/declarations; CLI selects its own narrower corpus.', 'Target-hit fractions measure textual relevance, not semantic precision or invariant comprehension.', 'The polish-freeform row is exploratory. The paired handoff prompts measure top-three section retrieval per language.', 'An empty result proves no indexed match, never absence of a public seam.'], results }, null, 2));
process.exitCode = matrixExitCode(results);
