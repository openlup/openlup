// Run from a disposable exact-set candidate immediately after the root npm ci.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { delimiter, join, relative, resolve } from 'node:path';
import { env } from 'node:process';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const application = await realpath(process.cwd());
const within = path => join(application, path);
const json = async file => JSON.parse(await readFile(file, 'utf8'));
const proofPath = within('owned/storefront-proof.json');
const registration = within('owned/operation-types.ts');
const unit = within('owned/client');
const modules = within('node_modules');
const lock = within('package-lock.json');
const manifest = within('templates/owned-client/manifest.json');
const unexpected = ['dist', '.context/client-types', '.context/fixture-browser', 'owned/client/dist', 'owned/client/dist-server'];
const logicalModules = ['react', 'react-dom', '@types/react', '@types/react-dom', 'typescript', 'vite'];
const tasks = ['install', 'build', 'build:fixture', 'typecheck', 'dev'];
const args = (task, extra = []) => task === 'dev' ? ['dev.mjs', ...extra] : ['client-unit.mjs', task, ...extra];

async function port() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
  return port;
}

async function livePreview(environment, developmentOrigin, checkout) {
  const hostOrigin = 'http://127.0.0.1:' + await port();
  const child = spawn(process.execPath, args('dev', ['--data-mode', 'fixture', '--port', new URL(hostOrigin).port]),
    { cwd: application, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  try {
    const end = Date.now() + 40_000;
    while (Date.now() < end && child.exitCode === null) {
      const responses = await Promise.all([checkout, '/api/config'].map(path => fetch(developmentOrigin + path,
        { signal: AbortSignal.timeout(1000) }).catch(() => undefined)));
      if (responses.every(response => response?.ok)) {
        const [html, config] = await Promise.all(responses.map(response => response.text()));
        assert.match(html, /\/src\/main\.tsx/u, 'Vite must serve the owned HTML entry');
        assert.ok(JSON.parse(config).config, 'The same origin must proxy the managed API');
        return;
      }
      await delay(150);
    }
    assert.fail('Application-mode preview did not start\n' + output);
  } finally {
    child.kill('SIGTERM');
    const [exit] = await closed;
    assert.equal(exit, 0, output);
    for (const origin of [developmentOrigin, hostOrigin]) await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(1000) }));
  }
}

test('root install admits the declared client and refuses fallbacks before any work', { timeout: 240_000 }, async t => {
  const lockHash = createHash('sha256').update(await readFile(lock)).digest('hex');
  assert.equal((await json(within('.starter-origin.json'))).lockfileSha256, lockHash);
  const shipped = await readFile(proofPath);
  const originalRegistration = await readFile(registration);
  const template = await json(manifest);
  const development = structuredClone(template.host.client.development);
  const oldPort = new URL(development.origin).port;
  const newPort = await port();
  development.origin = 'http://127.0.0.1:' + newPort;
  development.command = 'vite';
  const client = { ...template.host.client, dependencyMode: 'application', buildCommand: 'vite build', development };
  const declared = (value = client) => writeFile(proofPath, JSON.stringify({
    ...JSON.parse(shipped), host: { ...template.host, client: value },
  }));
  const bin = within('application-client-proof-bin');
  const ancestor = resolve(application, '../node_modules');
  const installed = await json(within('package.json'));
  for (const file of unexpected) assert.ok(!existsSync(within(file)), 'A clean exact-set candidate is required');
  assert.ok(!existsSync(unit));
  assert.ok(!existsSync(ancestor));
  assert.ok(!existsSync(bin));

  const environment = { ...env, PATH: [bin, env.PATH].join(delimiter) };
  const invoke = (task, expected = 0, diagnostic) => {
    // A managed type-check that runs before admission would report the invalid project instead.
    const extra = task === 'typecheck' && diagnostic ? ['--project', 'missing-project.json'] : [];
    const result = spawnSync(process.execPath, args(task, extra), { cwd: application, env: environment, encoding: 'utf8', timeout: 60_000 });
    assert.ifError(result.error);
    assert.equal(result.status, expected, task + '\n' + result.stdout + result.stderr);
    if (diagnostic) {
      assert.match(result.stderr, diagnostic);
      assert.equal(result.stdout, '');
      for (const file of unexpected) assert.ok(!existsSync(within(file)), task + ' wrote ' + file + ' before refusing');
    }
    return result;
  };
  const missing = /starter_client_dependencies_missing[\s\S]*Run `npm ci` at the application root/u;
  const local = /starter_client_manifest_invalid[\s\S]*remove unit npm files and local node_modules/u;
  const invalid = /starter_client_declaration_invalid/u;
  try {
    await mkdir(bin);
    for (const name of ['npm', 'tsc', 'vite']) {
      await writeFile(join(bin, name), `#!/bin/sh\nprintf "ambient ${name} ran\\n"; exit 91\n`, { mode: 0o755 });
    }
    await mkdir(join(ancestor, '@types'), { recursive: true });
    await mkdir(unit);
    for (const file of template.files) {
      if (['package.json', 'package-lock.json'].includes(file)) continue;
      await cp(within('templates/owned-client/unit/' + file), join(unit, file));
    }
    const viteConfig = join(unit, 'vite.config.mjs');
    const viteSource = await readFile(viteConfig, 'utf8');
    assert.ok(viteSource.includes('port: ' + oldPort));
    await writeFile(viteConfig, viteSource.replace('port: ' + oldPort, 'port: ' + newPort));
    await declared();

    await t.test('refuses a missing root lock entry even when the package is installed', async () => {
      const originalLock = await readFile(lock);
      const incomplete = JSON.parse(originalLock);
      assert.equal(incomplete.packages['node_modules/react'].version, installed.devDependencies.react);
      delete incomplete.packages['node_modules/react'];
      await writeFile(lock, JSON.stringify(incomplete));
      try {
        for (const task of tasks) invoke(task, 1,
          /starter_client_dependencies_missing[\s\S]*react[\s\S]*Run `npm install` at the application root and commit the lockfile/u);
      } finally { await writeFile(lock, originalLock); }
    });

    await t.test('rejects unknown mode, shell commands and local recipes or installs', async () => {
      for (const change of [{ dependencyMode: 'isolated' }, { buildCommand: 'vite build --watch' },
        { development: { ...development, command: 'npm run dev' } }]) {
        await declared({ ...client, ...change });
        invoke('install', 1, invalid);
      }
      await declared();
      const tsconfig = join(unit, 'tsconfig.json');
      await rename(tsconfig, tsconfig + '.missing');
      try { invoke('install', 1, local); } finally { await rename(tsconfig + '.missing', tsconfig); }
      const misplaced = ['owned/client/package.json', 'owned/client/package-lock.json', 'owned/client/npm-shrinkwrap.json',
        'owned/node_modules', 'owned/client/node_modules', 'owned/client/src/node_modules'];
      const rootVite = join(modules, 'vite');
      const movedVite = join(ancestor, 'vite');
      await rename(rootVite, movedVite);
      try {
        for (const path of misplaced) {
          const entry = within(path);
          if (path.endsWith('.json')) await writeFile(entry, '{}');
          else await symlink(ancestor, entry, 'dir');
          try { for (const task of tasks) invoke(task, 1, local); }
          finally { await rm(entry); }
        }
        const nested = join(unit, 'src/node_modules');
        await mkdir(join(nested, '.bin'), { recursive: true });
        await cp(join(bin, 'vite'), join(nested, '.bin/vite'));
        try { invoke('build', 1, local); } finally { await rm(nested, { recursive: true }); }
      } finally { await rename(movedVite, rootVite); }
    });

    await t.test('refuses missing pins and entry points even when an ancestor or PATH can provide them', async () => {
      for (const name of logicalModules) {
        const entry = join(modules, name), moved = join(ancestor, name);
        await rename(entry, moved);
        try {
          for (const task of tasks) invoke(task, 1, missing);
          // A symlink at the direct package slot still points outside the application's install.
          await symlink(moved, entry, 'dir');
          try { invoke('install', 1, missing); } finally { await rm(entry); }
        } finally { await rename(moved, entry); }
      }
      for (const path of ['typescript/bin/tsc', 'vite/bin/vite.js', 'vite/dist/node/index.js', 'react/jsx-runtime.js',
        'react-dom/client.js', '@types/react/jsx-dev-runtime.d.ts', '@types/react-dom/client.d.ts']) {
        const entry = join(modules, path);
        await rename(entry, entry + '.missing');
        try { invoke('install', 1, missing); } finally { await rename(entry + '.missing', entry); }
      }
      const metadata = join(modules, 'react/package.json');
      const original = await readFile(metadata);
      await writeFile(metadata, JSON.stringify({ ...JSON.parse(original), version: '0.0.0' }));
      try { invoke('install', 1, missing); } finally { await writeFile(metadata, original); }
    });

    await t.test('builds and type-checks through absolute root tools and preserves the lock', async () => {
      const { admitApplicationClient, readClientUnit } = await import(pathToFileURL(within('client-unit.mjs')).href);
      const tools = admitApplicationClient(application, readClientUnit(application));
      assert.deepEqual(Object.values(tools).map(path => relative(modules, path)),
        ['typescript/bin/tsc', 'vite/bin/vite.js', 'vite/dist/node/index.js']);
      for (const name of logicalModules) {
        assert.equal(await realpath(join(modules, name)), join(modules, name));
        assert.equal((await json(join(modules, name, 'package.json'))).version, installed.devDependencies[name]);
      }
      invoke('install');
      await writeFile(registration, `${originalRegistration}
declare module '../shared/operation-types.ts' {
  interface StoreOperationTypes {
    'store.proposal': { input: { answer: string }; result: { proposal: string } };
  }
}
`);
      await writeFile(join(unit, 'src/application-mode-types.ts'), `
import { act } from '@starter/shared/transport';
import type { OperationInput } from '@starter/shared/operation-types';
const answer = await act('store.proposal', { answer: 'yes' }, 'example-command-key');
if (answer.ok) answer.value.proposal.toUpperCase();
export async function create(input: OperationInput<'checkout.create'>) {
  const result = await act('checkout.create', input, 'example-command-key');
  if (result.ok) return result.value.orderRef.toUpperCase();
}
`);
      invoke('typecheck');
      await writeFile(registration, originalRegistration);
      assert.match(invoke('typecheck', 2).stdout, /answer.value.*is of type 'unknown'/u);
      invoke('build');
      invoke('build:fixture');
      assert.match(await readFile(join(unit, 'dist/index.html'), 'utf8'), /\/_owned-client\/assets\/.+\.js/u);
      assert.equal((await readdir(unit)).filter(name => /^package(?:-lock)?\.json$/u.test(name)).length, 0);
      assert.equal(createHash('sha256').update(await readFile(lock)).digest('hex'), lockHash);
    });

    await t.test('serves the owned entry through the admitted Vite development process', async () => {
      await livePreview(environment, development.origin, JSON.parse(shipped).routes.surfaces.checkout);
      assert.ok(!existsSync(join(unit, 'node_modules')));
    });
  } finally {
    await writeFile(proofPath, shipped);
    await writeFile(registration, originalRegistration);
    for (const path of [unit, bin, ancestor]) if (existsSync(path)) await rm(path, { recursive: true });
  }
});
