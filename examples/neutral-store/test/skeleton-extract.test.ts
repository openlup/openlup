import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { planAppUpgrade, applyAppUpgrade } from '@openlup/platform/lifecycle';

const skeletonModule = await import(new URL('../skeleton-extract.mjs', import.meta.url).href) as {
  skeletonOwnedFiles: readonly string[];
  projectToSkeletonSnapshot(snapshot: { version: string; files: Record<string, string>; regions?: Record<string, string> }): {
    version: string;
    files: Record<string, string>;
    regions?: Record<string, string>;
  };
};
const { projectToSkeletonSnapshot, skeletonOwnedFiles } = skeletonModule;

const starterRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const repoNodeModules = resolve(starterRoot, '../../node_modules');

async function installSkeletonTestModules(target: string): Promise<void> {
  const { mkdir, writeFile } = await import('node:fs/promises');
  const targetModules = join(target, 'node_modules');
  await mkdir(targetModules, { recursive: true });
  const copiedTop = new Set(['react', 'react-dom', 'typescript', 'vite', '@types', '@openlup']);
  for (const entry of await readdir(repoNodeModules)) {
    if (copiedTop.has(entry)) continue;
    await symlink(join(repoNodeModules, entry), join(targetModules, entry), 'dir');
  }
  for (const name of ['react', 'react-dom', 'typescript', 'vite', '@types/react', '@types/react-dom', '@types/node', '@types/pg', '@openlup/core', '@openlup/outbox', '@openlup/platform']) {
    const dst = join(targetModules, name);
    await mkdir(join(dst, '..'), { recursive: true });
    await cp(join(repoNodeModules, name), dst, { recursive: true, dereference: true });
  }
  const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  const lockPackages: Record<string, unknown> = {
    '': { name: pkg.name, version: pkg.version, dependencies: pkg.dependencies, devDependencies: pkg.devDependencies },
  };
  for (const name of ['react', 'react-dom', '@types/react', '@types/react-dom', 'typescript', 'vite']) {
    const depPkg = JSON.parse(await readFile(join(targetModules, name, 'package.json'), 'utf8'));
    lockPackages[`node_modules/${name}`] = { version: depPkg.version };
    if (pkg.dependencies?.[name]) pkg.dependencies[name] = depPkg.version;
    if (pkg.devDependencies?.[name]) pkg.devDependencies[name] = depPkg.version;
  }
  await writeFile(join(target, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  await writeFile(join(target, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }, null, 2) + '\n');
}

test('extract.mjs --skeleton creates a thin skeleton with 8 owned files, _managed/ runtime, and retired vanilla-TS shopper pages', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-extract-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');

  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  const origin = JSON.parse(await readFile(join(target, '.starter-origin.json'), 'utf8'));
  assert.equal(origin.profile, 'skeleton');

  // Exactly 8 merchant files directly under owned/ (excluding owned/client/ directory).
  const ownedEntries = await readdir(join(target, 'owned'), { withFileTypes: true });
  const directOwnedFiles = ownedEntries.filter(entry => entry.isFile()).map(entry => `owned/${entry.name}`).sort();
  assert.deepEqual(directOwnedFiles, [...skeletonOwnedFiles].sort());
  assert.ok(ownedEntries.some(entry => entry.isDirectory() && entry.name === 'client'));

  // Maintainer tests and retired vanilla-TS shopper pages are absent; /operator remains managed.
  assert.equal(existsSync(join(target, 'test')), false);
  assert.equal(existsSync(join(target, '_managed/test')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/storefront.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/checkout.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/account.ts')), false);
  assert.equal(existsSync(join(target, '_managed/client/pages/operator.ts')), true);

  // Managed header parity, ownership tracking, and skeleton package.json scripts.
  const hostServerHead = (await readFile(join(target, '_managed/host/server.ts'), 'utf8')).split('\n')[0] ?? '';
  assert.match(hostServerHead, /^\/\/ Managed by OpenLup\./u);
  const skeletonOwnership = JSON.parse(await readFile(join(target, 'ownership.json'), 'utf8')) as { managed: string[] };
  const managedSet = new Set(skeletonOwnership.managed);
  const walkManaged = async (dir: string, prefix: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) out.push(...await walkManaged(join(dir, entry.name), rel));
      else out.push(rel);
    }
    return out;
  };
  for (const rel of await walkManaged(join(target, '_managed'), '_managed')) {
    assert.ok(managedSet.has(rel), `untracked _managed file: ${rel}`);
  }
  const initialPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  assert.equal(initialPkg.scripts['publish-gate'], undefined);
  assert.equal(initialPkg.scripts['provider:qualify'], undefined);
  assert.equal(initialPkg.scripts['proof:target'], undefined);
  assert.equal(initialPkg.scripts.lint, 'eslint');
  assert.equal(initialPkg.scripts.verify, 'npm run lint && node lifecycle.mjs verify');
  assert.equal(existsSync(join(target, 'eslint.config.mjs')), true);
  assert.equal(initialPkg.scripts['test:browser'], 'playwright test --config _managed/playwright.config.ts');
  assert.equal(initialPkg.scripts.settings, 'openlup settings --app ./_managed/owned/settings-host.ts');

  // Pre-scaffolded owned/client and proof declaration cover shopper routes.
  const proof = JSON.parse(await readFile(join(target, 'owned/storefront-proof.json'), 'utf8'));
  assert.equal(proof.host?.client?.directory, 'owned/client');
  assert.ok(Array.isArray(proof.host?.client?.paths) && proof.host.client.paths.includes('/checkout'));
  assert.equal(proof.host?.surfaceClients?.checkout, 'owned');

  // Materialize a real node_modules directory (copying the checked packages + @openlup/*, symlinking other deps).
  await installSkeletonTestModules(target);
  const { writeFile } = await import('node:fs/promises');

  const typecheck = spawnSync(process.execPath, ['_managed/client-unit.mjs', 'typecheck'], { cwd: target, encoding: 'utf8' });
  assert.equal(typecheck.status, 0, typecheck.stderr + typecheck.stdout);

  const build = spawnSync(process.execPath, ['_managed/client-unit.mjs', 'build'], { cwd: target, encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr + build.stdout);
  assert.equal(existsSync(join(target, 'dist/index.html')), true);
  assert.equal(existsSync(join(target, 'owned/client/dist/index.html')), true);
  assert.equal(existsSync(join(target, 'owned/client/dist-server/entry-server.js')), true);

  // Guardrail ESLint config passes on clean scaffolded client and rejects planted forbidden imports, direct action fetch, and minor-unit math.
  const eslintBin = resolve(target, 'node_modules/eslint/bin/eslint.js');
  const cleanLint = spawnSync(process.execPath, [eslintBin], { cwd: target, encoding: 'utf8' });
  assert.equal(cleanLint.status, 0, cleanLint.stderr + cleanLint.stdout);
  const planted = join(target, 'owned/client/src/planted-violation.tsx');
  await writeFile(planted, [
    "import pg from 'pg';",
    "export function Bad({ totalMinor }: { totalMinor: number }) {",
    "  void fetch('/api/actions/checkout.create');",
    '  return <span>{pg ? totalMinor / 100 : 0}</span>;',
    '}',
    '',
  ].join('\n'));
  const badLint = spawnSync(process.execPath, [eslintBin], { cwd: target, encoding: 'utf8' });
  assert.notEqual(badLint.status, 0);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-forbidden-imports/u);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-direct-action-fetch/u);
  assert.match(badLint.stdout + badLint.stderr, /openlup-storefront\/no-minor-unit-math/u);
  await rm(planted, { force: true });
});

test('projectToSkeletonSnapshot upgrades _managed/ files with zero conflicts while preserving owned files and package.json', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-upgrade-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  const standard = join(scratch, 'standard');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), standard], { stdio: 'pipe' });

  const ownership = JSON.parse(await readFile(join(starterRoot, 'ownership.json'), 'utf8')) as {
    managed: string[];
  };
  const headeredFiles: Record<string, string> = {};
  for (const rel of ownership.managed) {
    headeredFiles[rel] = await readFile(resolve(standard, rel), 'utf8');
  }
  const templateAgents = await readFile(join(starterRoot, 'AGENTS.template.md'), 'utf8');
  const templateRegion = /^<!-- BEGIN:openlup-agent-rules -->$[\s\S]*?^<!-- END:openlup-agent-rules -->$/mu.exec(templateAgents)?.[0];
  assert.ok(templateRegion);
  const fromSnap = projectToSkeletonSnapshot({ version: '1.11.0', files: headeredFiles, regions: { 'AGENTS.md': templateRegion } });
  const nextRaw = { ...headeredFiles, Dockerfile: `${headeredFiles.Dockerfile}\n# upgraded\n` };
  const toSnap = projectToSkeletonSnapshot({ version: '1.12.0', files: nextRaw, regions: { 'AGENTS.md': templateRegion } });

  // Customize merchant-owned package.json and owned/copy.ts
  const { writeFile, realpath } = await import('node:fs/promises');
  const merchantPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  merchantPkg.dependencies = { ...merchantPkg.dependencies, 'merchant-ui-kit': '^1.0.0' };
  await writeFile(join(target, 'package.json'), JSON.stringify(merchantPkg, null, 2) + '\n');
  const customCopy = `${await readFile(join(target, 'owned/copy.ts'), 'utf8')}\n// merchant custom copy\n`;
  await writeFile(join(target, 'owned/copy.ts'), customCopy);

  const canonicalTarget = await realpath(target);
  const schema = { min: 0, max: 0 };
  const plan = await planAppUpgrade({
    root: canonicalTarget,
    from: { ...fromSnap, schema },
    to: { ...toSnap, schema },
    schemaVersion: 0,
  });
  assert.deepEqual(plan.conflicts, []);

  const applied = await applyAppUpgrade({
    root: canonicalTarget,
    from: { ...fromSnap, schema },
    to: { ...toSnap, schema },
    schemaVersion: 0,
  });
  assert.ok(applied.applied.includes('Dockerfile'));
  assert.equal((await readFile(join(target, 'owned/copy.ts'), 'utf8')), customCopy);
  const afterPkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'));
  assert.equal(afterPkg.dependencies['merchant-ui-kit'], '^1.0.0');
});

test('lifecycle scaffold skeleton creates an independent thin skeleton directory', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-lifecycle-skeleton-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'my-store');
  const res = spawnSync(process.execPath, [resolve(starterRoot, 'lifecycle.mjs'), 'scaffold', 'skeleton', target], {
    cwd: starterRoot,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr + res.stdout);
  assert.equal(existsSync(join(target, '_managed/host/server.ts')), true);
  assert.match((await readFile(join(target, '_managed/host/server.ts'), 'utf8')).split('\n')[0] ?? '', /^\/\/ Managed by OpenLup\./u);
  assert.equal(existsSync(join(target, 'owned/store.config.ts')), true);
  assert.equal(existsSync(join(target, 'owned/client/src/main.tsx')), true);

  // Refusals: --skeleton rejects --mode and scaffold skeleton rejects non-empty directory.
  const modeRefusal = spawnSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), join(scratch, 'bad'), '--skeleton', '--mode', 'candidate'], {
    encoding: 'utf8',
  });
  assert.notEqual(modeRefusal.status, 0);
  const nonEmptyRefusal = spawnSync(process.execPath, [resolve(starterRoot, 'lifecycle.mjs'), 'scaffold', 'skeleton', target], {
    cwd: starterRoot,
    encoding: 'utf8',
  });
  assert.notEqual(nonEmptyRefusal.status, 0);

  // applicationRoot has no trailing slash so Playwright testIgnore regexes match .context/ paths.
  const { applicationRoot } = await import(new URL('../client-unit.mjs', import.meta.url).href) as { applicationRoot: string };
  assert.equal(applicationRoot.endsWith('/'), false);
  const escaped = applicationRoot.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  assert.equal(new RegExp(`^${escaped}/(?:\\.context|dist|artifacts)/`, 'u').test(`${applicationRoot}/.context/foo.spec.ts`), true);
});

test('skeleton AGENTS.md, README.md, and migration guide reference only existing paths and scripts (R-07)', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-docs-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
  const agents = await readFile(join(target, 'AGENTS.md'), 'utf8');
  const readme = await readFile(join(target, 'README.md'), 'utf8');
  const combined = `${agents}\n${readme}`;

  assert.doesNotMatch(combined, /provider:qualify/u);
  for (const retired of ['owned/renewal.config.ts', 'owned/fragments.ts', 'owned/tax-adapter.ts', 'owned/market.config.ts', 'docs/customization.md', 'docs/proof.md']) {
    assert.equal(combined.includes(retired), false, `stale reference ${retired} found in skeleton docs`);
  }

  for (const match of combined.matchAll(/npm run ([a-z0-9:_-]+)/gu)) {
    const scriptName = match[1]!;
    if (scriptName === 'packages:check') continue;
    assert.ok(Object.hasOwn(pkg.scripts, scriptName), `skeleton doc references missing npm script: ${scriptName}`);
  }

  const localPrefixes = ['owned/', '_managed/', 'eslint.config.mjs', 'lifecycle.mjs', 'ownership.json', 'Dockerfile', 'compose.yaml', 'AGENTS.md', 'README.md', 'package.json'];
  for (const match of combined.matchAll(/`([^`\s]+)`/gu)) {
    const token = match[1]!;
    if (localPrefixes.some(prefix => token === prefix || token.startsWith(prefix))) {
      assert.equal(existsSync(join(target, token)), true, `skeleton doc references missing path: ${token}`);
    }
  }

  const migrationGuide = await readFile(resolve(starterRoot, '../../packages/core/docs/guide/how-to/build/migrate-to-storefront-skeleton.md'), 'utf8');
  assert.doesNotMatch(migrationGuide, /1\.12\.0/u);
  assert.match(migrationGuide, /1\.13\.0/u);
  assert.match(migrationGuide, /lifecycle candidate/u);
});

test('extracted skeleton builds fixture and serves dev loop HTTP 200 on / and /api/config (R-06/R-07)', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-skeleton-e2e-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const target = join(scratch, 'store');
  execFileSync(process.execPath, [resolve(starterRoot, 'extract.mjs'), target, '--skeleton'], { stdio: 'pipe' });

  await installSkeletonTestModules(target);

  for (const script of ['lint', 'typecheck', 'build', 'build:fixture']) {
    const run = spawnSync('npm', ['run', script], { cwd: target, encoding: 'utf8' });
    assert.equal(run.status, 0, `${script} failed:\n${run.stderr}\n${run.stdout}`);
  }

  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['--experimental-strip-types', '_managed/host/server.ts', '--data-mode', 'fixture', '--port', '0'], {
    cwd: target,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGTERM'); });
  const origin = await new Promise<string>((resolveOrigin, rejectOrigin) => {
    let out = '';
    const timer = setTimeout(() => rejectOrigin(new Error(`fixture server timed out:\n${out}`)), 20_000);
    const onData = (chunk: Buffer) => {
      out += chunk.toString('utf8');
      const m = /Fixture preview:\s+(http:\/\/127\.0\.0\.1:\d+)/u.exec(out);
      if (m) { clearTimeout(timer); resolveOrigin(m[1]!); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', code => { clearTimeout(timer); rejectOrigin(new Error(`fixture server exited (${String(code)}):\n${out}`)); });
  });

  const [home, cfg] = await Promise.all([fetch(`${origin}/`), fetch(`${origin}/api/config`)]);
  assert.equal(home.status, 200);
  assert.equal(cfg.status, 200);
  const homeHtml = await home.text();
  assert.match(homeHtml, /data-openlup-fixture-banner/u);
});
