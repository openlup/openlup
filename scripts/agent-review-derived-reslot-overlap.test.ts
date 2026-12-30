import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { INVENTORY_PATH, MIGRATION_REGISTRIES } from './agent-review-derived.mjs';
import { syncSqlReference } from './agent-review-generators.mjs';
import { landingMerge } from './agent-review-landing.mjs';
import { admit, coverageRequirement, integrationReviewContext, prepareCandidate, receiptSummary, recordReport, verdict } from './agent-review-decide.mjs';
import { captureCommittedReviewCandidate, captureCoverageEdge, captureReviewRules, validateEconomySession } from './agent-review-session.mjs';
import { extractSqlObjects } from './agent-review/sql-objects.mjs';
import { mergeSqlObjects, sqlObjectsOverlap } from './agent-review/sql-tokenize.mjs';
import { renderDocumentationSourceMap } from './documentation-navigation.ts';
import { readDocumentationState } from './documentation-routing.ts';
import { checkPlatformMigrationProjection } from './packages/platform-migration-projection.ts';
import {
  CATALOGUE,
  SQL_REFERENCE,
  createDerivedFixture,
  fixtureEnvironment,
  json,
  npmCli,
  type DerivedFixture,
} from './fixtures/agent-review-derived-fixture.ts';

const SQL_OVERLAP_CASES = [
  {
    name: 'disjoint SQL definitions stay derived (floor 0)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.main_only_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'CREATE OR REPLACE FUNCTION public.pr_only_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;\n',
    expectedOverlap: false,
  },
  {
    name: 'overlapping CREATE OR REPLACE FUNCTION forces reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.shared_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'CREATE OR REPLACE FUNCTION shared_fn() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;\n',
    expectedOverlap: true,
  },
  {
    name: 'table mutation vs policy target forces reslotOverlap (floor 1)',
    mainSql: 'CREATE TABLE public.reslot_orders (id uuid PRIMARY KEY);\n',
    prSql: 'CREATE POLICY reslot_orders_read ON reslot_orders FOR SELECT USING (true);\n',
    expectedOverlap: true,
  },
  {
    name: 'opaque DO block in re-slotted migration forces reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.unrelated_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'DO $$ BEGIN EXECUTE v_dynamic_sql; END $$;\n',
    expectedOverlap: true,
  },
  {
    name: 'DO EXECUTE GRANT on main-replaced function forces reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.shared_fn(x int) RETURNS int LANGUAGE sql AS $$ SELECT x + 1; $$;\n',
    prSql: "DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN EXECUTE 'GRANT EXECUTE ON FUNCTION public.shared_fn(int) TO service_role;'; END IF; END; $$;\n",
    expectedOverlap: true,
  },
  {
    name: 'GRANT on main-created view forces reslotOverlap (floor 1)',
    mainSql: 'CREATE VIEW public.summary_v AS SELECT 1 AS n;\n',
    prSql: 'GRANT SELECT ON public.summary_v TO authenticated;\n',
    expectedOverlap: true,
  },
  {
    name: 'REFERENCES on main-altered table forces reslotOverlap (floor 1)',
    mainSql: 'ALTER TABLE private.users ADD COLUMN active boolean DEFAULT true;\n',
    prSql: 'CREATE TABLE public.orders (id int PRIMARY KEY, user_id int REFERENCES private.users(id));\n',
    expectedOverlap: true,
  },
  {
    name: 'E-string hex escape in DO EXECUTE fails closed to reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.unrelated_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: "DO $$ BEGIN EXECUTE E'\\x43REATE OR REPLACE FUNCTION public.other() RETURNS int LANGUAGE sql AS $b$ SELECT 1; $b$;'; END $$;\n",
    expectedOverlap: true,
  },
  {
    name: 'top-level SET search_path fails closed to reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.unrelated_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'SET search_path TO private, public; CREATE OR REPLACE FUNCTION calc() RETURNS int LANGUAGE sql AS $$ SELECT 1; $$;\n',
    expectedOverlap: true,
  },
  {
    name: 'inline CREATE SCHEMA elements fail closed to reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.unrelated_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'CREATE SCHEMA analytics CREATE TABLE analytics.events (id int);\n',
    expectedOverlap: true,
  },
  {
    name: 'ALTER FUNCTION RENAME TO fails closed to reslotOverlap (floor 1)',
    mainSql: 'CREATE OR REPLACE FUNCTION public.unrelated_fn() RETURNS int LANGUAGE sql AS $$ SELECT 2; $$;\n',
    prSql: 'ALTER FUNCTION public.other_fn(int) RENAME TO moved_fn;\n',
    expectedOverlap: true,
  },
] as const;

let f: DerivedFixture;
let fullRoot: string | undefined;

beforeAll(async () => {
  vi.stubEnv('npm_execpath', npmCli);
  f = await createDerivedFixture({ runInitialLanding: false, stubNpmEnv: false });
  fullRoot = f.root;
  f.root = realpathSync(mkdtempSync(join(tmpdir(), 'openlup-reslot-objects-')));
  execFileSync('/usr/bin/git', ['clone', '--shared', '--no-checkout', '-q', fullRoot, f.root], {
    env: fixtureEnvironment, stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000,
  });
  f.git('config', 'user.name', 'Fixture');
  f.git('config', 'user.email', 'fixture@example.invalid');
  f.git('remote', 'set-url', 'origin', '.');
  const retained = [
    INVENTORY_PATH, ...MIGRATION_REGISTRIES, CATALOGUE, SQL_REFERENCE,
    'package.json', '.nvmrc',
    'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'docs/platform/AGENT_GUIDE.md', '.github', '.agents',
    'config/openlup-packages.json', 'config/ci-postgres-suite-closures.json', 'config/vitest-shard-weights.json',
    'db/platform/migrations', 'supabase/migrations', 'packages/platform/sql', 'packages/outbox/sql',
    'packages/core/package.json', 'packages/outbox/package.json', 'packages/platform/package.json',
    'packages/core/release-gates.json', 'packages/outbox/release-gates.json', 'packages/platform/release-gates.json',
    'packages/core/scripts',
    'packages/platform/src/migrations/catalog.ts',
    'scripts/packages/package-build.ts', 'scripts/packages/package-manifest-policy.ts',
    'scripts/local-toolchain.mjs', 'scripts/build-packages-incremental.mjs', 'scripts/oss-strict-json.mts',
    'scripts/documentation-git.ts', 'scripts/documentation-routing.ts', 'scripts/documentation-navigation.ts',
    'scripts/migration-slots.mjs', 'scripts/migrations', 'scripts/reviewed-platform-forward.ts',
    'scripts/resource-gate.mjs',
    'scripts/platform-migration-manifest.ts', 'scripts/oss-publication-policy.ts',
    'scripts/packages/platform-migration-projection.ts', 'scripts/packages/system-git.ts', 'scripts/packages/changelog-fragments.ts',
    'scripts/agent-review-decide.mjs', 'scripts/agent-review-session.mjs',
    'scripts/agent-review-derived.mjs', 'scripts/agent-review-generators.mjs', 'scripts/agent-review-landing.mjs',
    'scripts/agent-review-registry.mjs', 'scripts/agent-review',
  ];
  const sourceMap = 'docs/platform/SOURCE_MAP.md';
  const route = (id: string, selector: string) => ({ id, when: 'Fixture routing', paths: [selector], doc: 'README.md', anchor: '' });
  f.git('read-tree', '--empty');
  f.git('restore', `--source=${f.base}`, '--staged', '--worktree', '--', ...retained);
  f.write('src/lib/coreDomains.ts', 'export const CORE_DOMAINS = Object.freeze(["fixture"] as const);\n');
  f.write('src/domains/fixture/index.ts', 'export const fixture = 1;\n');
  f.write('config/doc-routing.json', json({ version: 2, surfaces: [route('fixture-root', '**'), route('domain-fixture', 'src/domains/fixture/**')] }));
  f.write(sourceMap, '');
  f.git('add', '-A');
  const paths = f.git('ls-files', '-z').split('\0').filter(Boolean);
  f.write(sourceMap, renderDocumentationSourceMap(readDocumentationState(f.root, paths)));
  f.git('add', '--', sourceMap);
  const projected = f.git('commit-tree', f.git('write-tree'), '-m', 'Project reslot fixture proof objects');
  f.base = projected;
  f.merged = projected;
  f.main = projected;
  f.checkout(projected);
  f.setMain(projected);
}, 180_000);

afterAll(() => {
  if (f && fullRoot && f.root !== fullRoot) {
    rmSync(f.root, { recursive: true, force: true });
    f.root = fullRoot;
  }
  f?.cleanup();
  vi.unstubAllEnvs();
});

function writeMigration(fixture: DerivedFixture, slot: string, slug: string, sql: string) {
  const file = `db/platform/migrations/${slot}_${slug}.sql`;
  fixture.write(file, sql);
  const sha256 = createHash('sha256').update(sql).digest('hex');
  const manifest = JSON.parse(fixture.read(MIGRATION_REGISTRIES[0]));
  for (const plan of [manifest, manifest.qualified, manifest.qualifiedAdmin]) plan.forward.push({ file, sha256 });
  fixture.write(MIGRATION_REGISTRIES[0], json(manifest));
  const registry = JSON.parse(fixture.read(MIGRATION_REGISTRIES[1]));
  registry.nativeStoreForwardClass.slots.push({ row: `fixture-${slot}-${slug}`, path: file, replacedFunctions: [], createdFunctions: [] });
  registry.nativeStoreForwards.push({ path: file, sha256, functions: [] });
  fixture.write(MIGRATION_REGISTRIES[1], json(registry));
  expect(checkPlatformMigrationProjection(fixture.root, true), `projection for ${file} (slot ${slot}) in ${fixture.root}`).toEqual([]);
  fixture.write(SQL_REFERENCE, syncSqlReference(fixture.root));
  return file;
}

it.each(SQL_OVERLAP_CASES)('classifies SQL re-slot overlap directly: $name', ({ mainSql, prSql, expectedOverlap }) => {
  const movedObjects = { objects: new Set<string>(), tablesMutated: new Set<string>(), tableTargets: new Set<string>(), opaque: false };
  mergeSqlObjects(movedObjects, extractSqlObjects(mainSql));
  const reslotObjects = extractSqlObjects(prSql);
  expect(sqlObjectsOverlap(movedObjects, reslotObjects)).toBe(expectedOverlap);
});

it.each([SQL_OVERLAP_CASES[0], SQL_OVERLAP_CASES[1]])('guards byte-identical SQL re-slots end-to-end: $name', async ({ name, mainSql, prSql, expectedOverlap }) => {
  const ctx = `reslot overlap (${name}) in ${f.root}`;
  try {
    const prFile = writeMigration(f, '20990101010000', 'pr_item', prSql);
    const pr = f.commit();
    f.checkout(f.base);
    writeMigration(f, '20990101020000', 'main_item', mainSql);
    const upstream = f.commit();
    f.setMain(upstream);
    f.checkout(pr);

    const landed = await landingMerge(f.root, { reSlot: true, runCommand: () => '' });
    const reslottedFile = 'db/platform/migrations/20990101020001_pr_item.sql';
    const reslottedMirror = 'packages/platform/sql/20990101020001_pr_item.sql';
    expect(f.git('ls-files', prFile), ctx).toBe('');
    expect(f.git('ls-files', reslottedFile), ctx).toBe(reslottedFile);

    const previous = await captureCommittedReviewCandidate(f.root, f.base, pr);
    const intent = { risk: 'behavior', criteria: 'Guard overlapping re-slotted SQL migrations' };
    let session = prepareCandidate(null, { ...previous, rules: await captureReviewRules(f.root, previous), intent, authorSessionId: 'fixture-author' }, 1000);
    for (const reviewer of ['r-init-1', 'r-init-2']) {
      session = recordReport(session, {
        reviewer, cold: true, verdict: 'PASS', tree: previous.tree, findings: [], closes: [],
        documentation: 'Checked SQL forward and guidance.',
      }, 1000);
    }
    const current = await captureCommittedReviewCandidate(f.root, upstream, landed.head);
    const observed = { ...current, rules: await captureReviewRules(f.root, current), intent, authorSessionId: 'fixture-author' };
    const integration = integrationReviewContext(session, observed, { parents: [pr, upstream], baseAncestor: true }, 1001);
    const coverage = await captureCoverageEdge(f.root, session, observed, 1001);
    expect(coverage, ctx).toBeDefined();
    session = prepareCandidate(session, { ...observed, integration, coverage }, 1001);

    if (!expectedOverlap) {
      expect(coverage!.proof, ctx).toMatchObject({ kind: 'portable-derived', derived: true });
      expect(coverage!.proof.reslotOverlap, ctx).toBeUndefined();
      expect(coverageRequirement(session).floor, ctx).toBe(0);
      expect(verdict(session, current, 1001), ctx).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
    } else {
      expect(coverage!.proof, ctx).toMatchObject({
        kind: 'portable-resolution',
        derived: true,
        reslotOverlap: true,
        modeChanged: false,
      });
      expect(coverage!.proof.resolution, ctx).toEqual([reslottedFile, reslottedMirror].sort());
      expect(coverageRequirement(session).floor, ctx).toBe(1);
      expect(verdict(session, current, 1001), ctx).toMatchObject({ ok: false, code: 'needs_agent_review', reason: 'needs_agent_review: 1 independent PASS reports required' });

      session = recordReport(session, {
        reviewer: 'r-overlap-check', cold: true, verdict: 'PASS', tree: current.tree,
        ordinary: true, delta: coverage!.delta, findings: [], closes: [],
        documentation: 'Verified re-slotted SQL does not clobber upstream migration.',
      }, 1002);
      expect(verdict(session, current, 1002), ctx).toEqual({ ok: true, code: 'reviewed', reason: 'reviewed' });
      await expect(validateEconomySession(f.root, session), ctx).resolves.toBeUndefined();
      const summary = receiptSummary(session, 12, 1002);
      expect(admit({ receipt: summary, observed: { ...current, pr: 12, baseValid: true }, now: 1002 }), ctx).toEqual({
        ok: true, code: 'reviewed', reason: 'reviewed',
      });
    }
  } finally {
    f.restoreDerivedFixture();
  }
}, 90_000);

it('preserves pre-PR-4 derived re-slot replay when RESLOT_OVERLAP_GUARD is absent on main', async () => {
  const ctx = `reslot overlap (pre-PR-4 derived replay) in ${f.root}`;
  try {
    const sessionSource = f.read('scripts/agent-review-session.mjs')
      .replace("const RESLOT_OVERLAP_GUARD = 'openlup-reslot-overlap-20261126';", '// pre-PR-4 session without reslot overlap guard');
    f.write('scripts/agent-review-session.mjs', sessionSource);
    const preGuardBase = f.commit();

    writeMigration(f, '20990101010000', 'pr_grant', "DO $$ BEGIN EXECUTE 'GRANT SELECT ON public.reslot_tbl TO anon;'; END $$;\n");
    const pr = f.commit();
    f.checkout(preGuardBase);
    writeMigration(f, '20990101020000', 'main_tbl', 'CREATE TABLE public.reslot_tbl (id int);\n');
    const upstream = f.commit();
    f.setMain(upstream);
    f.checkout(pr);

    const landed = await landingMerge(f.root, { reSlot: true, runCommand: () => '' });

    const previous = await captureCommittedReviewCandidate(f.root, preGuardBase, pr);
    const intent = { risk: 'behavior', criteria: 'Replay pre-PR-4 derived re-slot without reslotOverlap' };
    let session = prepareCandidate(null, { ...previous, rules: await captureReviewRules(f.root, previous), intent, authorSessionId: 'fixture-author' }, 1000);
    for (const reviewer of ['pre-r1', 'pre-r2']) {
      session = recordReport(session, {
        reviewer, cold: true, verdict: 'PASS', tree: previous.tree, findings: [], closes: [],
        documentation: 'Checked pre-PR-4 migration.',
      }, 1000);
    }
    const current = await captureCommittedReviewCandidate(f.root, upstream, landed.head);
    const observed = { ...current, rules: await captureReviewRules(f.root, current), intent, authorSessionId: 'fixture-author' };
    const integration = integrationReviewContext(session, observed, { parents: [pr, upstream], baseAncestor: true }, 1001);
    const coverage = await captureCoverageEdge(f.root, session, observed, 1001);
    expect(coverage?.proof, ctx).toMatchObject({ kind: 'portable-derived', derived: true });
    expect(coverage?.proof.reslotOverlap, ctx).toBeUndefined();
    session = prepareCandidate(session, { ...observed, integration, coverage }, 1001);
    expect(coverageRequirement(session).floor, ctx).toBe(0);
    await expect(validateEconomySession(f.root, session), ctx).resolves.toBeUndefined();
  } finally {
    f.restoreDerivedFixture();
  }
}, 90_000);
