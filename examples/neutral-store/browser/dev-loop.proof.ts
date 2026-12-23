import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { test } from 'node:test';
import { env } from 'node:process';
import { stripVTControlCharacters } from 'node:util';
import { chromium, expect } from '@playwright/test';
import { storefrontAnchor } from '@openlup/platform/storefront';

const root = process.cwd();
assert(existsSync(resolve(root, '.starter-origin.json')), 'independent extracted starter required');
assert.equal(realpathSync(spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: root, encoding: 'utf8' }).stdout.trim()), realpathSync(root));
const paths = ['owned/store.config.ts', 'owned/fragments.ts', 'client/style.css'];
const originals = new Map(paths.map(path => [path, readFileSync(path, 'utf8')]));
const delay = (ms: number) => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
async function until<T>(fn: () => Promise<T | false> | T | false, message: string, ms = 20000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn(); if (value) return value; await delay(100); }
  throw new Error(`Timed out: ${message}`);
}
async function reservePort() {
  const server = createServer();
  await new Promise<void>((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  return { server, port: (server.address() as { port: number }).port };
}
async function freePort() { const { server, port } = await reservePort(); await new Promise<void>(done => server.close(() => done())); return port; }
function launch(args: string[]) {
  const child = spawn(process.execPath, ['--experimental-strip-types', 'dev.mjs', ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.on('data', data => { output += data; });
  child.stderr!.on('data', data => { output += data; });
  return { child, output: () => output };
}
async function request(port: number, path: string) {
  try { const response = await fetch(`http://127.0.0.1:${port}${path}`); return response.ok ? await response.text() : false; } catch { return false; }
}
function processRows(environment?: NodeJS.ProcessEnv): number[][] {
  const result = spawnSync('ps', ['-A', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf8', env: environment });
  assert.equal(result.status, 0, `ps inventory failed: ${result.error?.message ?? result.stderr}`);
  const lines = result.stdout.trim().split('\n');
  assert(lines.length > 0 && lines.every(line => /^\s*\d+\s+\d+\s*$/.test(line)), 'valid nonempty process inventory required');
  return lines.map(line => line.trim().split(/\s+/).map(Number));
}
function descendants(pid: number): number[] {
  const rows = processRows();
  const found = new Set([pid]);
  let size = 0;
  while (size !== found.size) { size = found.size; for (const [child, parent] of rows) if (found.has(parent!)) found.add(child!); }
  found.delete(pid);
  return [...found].sort((a, b) => a - b);
}
function alive(pid: number) { try { process.kill(pid, 0); return true; } catch { return false; } }
function signalGroup(group: number, signal: NodeJS.Signals) {
  try { process.kill(-group, signal); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}
const observedGroups = new Map<ChildProcess, { group: number; pids: number[] }>();
function observe(child: ChildProcess, environment?: NodeJS.ProcessEnv) {
  const rows = processRows(environment);
  const group = rows.find(([, parent]) => parent === child.pid)?.[0];
  const pids = descendants(child.pid!);
  if (group) observedGroups.set(child, { group, pids });
  return pids;
}
async function stop(child: ChildProcess, signal: NodeJS.Signals, observationEnvironment?: NodeJS.ProcessEnv) {
  let observed: number[] = [];
  let observationError: unknown;
  try { observed = observe(child, observationEnvironment); } catch (error) { observationError = error; }
  // The directly spawned launcher is owned even if process observation fails.
  child.kill(signal);
  await until(() => child.exitCode !== null || child.signalCode !== null, 'launcher exit');
  if (observationError) throw observationError;
  await until(() => observed.every(pid => !alive(pid)), 'watch descendants exit');
  observedGroups.delete(child);
}
async function cleanup(child: ChildProcess) {
  let launcherError: unknown;
  if (child.exitCode === null && child.signalCode === null) {
    try { await stop(child, 'SIGTERM'); } catch {
      child.kill('SIGTERM');
      try { await until(() => child.exitCode !== null || child.signalCode !== null, 'launcher cleanup'); }
      catch (error) { launcherError = error; }
    }
  }
  const owned = observedGroups.get(child);
  if (owned && owned.pids.some(alive)) {
    signalGroup(owned.group, 'SIGKILL');
    await until(() => owned.pids.every(pid => !alive(pid)), 'owned watch group cleanup');
  }
  if (launcherError) throw launcherError;
}
async function assets(port: number) {
  const html = await request(port, '/');
  if (!html) return false;
  const paths = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(match => match[1]!);
  const contents = await Promise.all(paths.map(path => request(port, path)));
  return contents.length && contents.every(Boolean) ? contents.join('\n') : false;
}

test('cleanup signals owned launcher when process observation fails', { timeout: 30000 }, async () => {
  processRows();
  const port = await freePort();
  const run = launch(['--port', String(port)]);
  try {
    await until(async () => !!(await request(port, '/api/config')), 'fault-injection host');
    const faultPids = descendants(run.child.pid!);
    assert(faultPids.length >= 2, 'fault-injection descendants must be observable');
    await assert.rejects(stop(run.child, 'SIGTERM', { PATH: '/nonexistent-starter-proof-path' }), /ps inventory failed/);
    await until(() => faultPids.every(pid => !alive(pid)), 'fault-injection descendants exit');
  } finally {
    await cleanup(run.child);
  }
});

test('local edit loop uses current successful output and cleans up its processes', { timeout: 120000 }, async () => {
  assert(existsSync(resolve(root, 'dist/index.html')), 'pre-existing build required');
  processRows(); // Refuse before spawning if process observation is unavailable.
  const running = new Set<ChildProcess>();
  const outputs = new Map<ChildProcess, () => string>();
  const start = (args: string[]) => { const run = launch(args); running.add(run.child); outputs.set(run.child, run.output); return run; };
  const end = async (child: ChildProcess, signal: NodeJS.Signals) => { await stop(child, signal); running.delete(child); };
  try {
    for (const args of [['--listen', '0.0.0.0'], ['--port'], ['extra'], ['--port', '1234', '--port', '1235']]) {
      const run = start(args);
      await until(() => run.child.exitCode !== null, 'invalid argument refusal');
      assert.notEqual(run.child.exitCode, 0);
      assert.equal(descendants(run.child.pid!).length, 0);
      running.delete(run.child);
    }
    const port = await freePort();
    const fragment = originals.get(paths[1]!)!;
    writeFileSync(paths[1]!, fragment + '\nthis is invalid syntax !!!\n');
    const run = start(['--configuration', 'supplements', '--port', String(port)]);
    await until(() => /error/i.test(run.output()), 'initial build error');
    await delay(1000);
    assert.equal(await request(port, '/api/config'), false, 'stale dist must not start host');
    assert(!run.output().includes('Neutral store local candidate:'), 'host must not start before a successful build');
    writeFileSync(paths[1]!, fragment);
    const recovered = JSON.parse(await until(() => request(port, '/api/config'), 'recovery from initial build'));
    const { configurations } = await import('../owned/store.config.ts');
    assert.deepEqual(recovered.config.offer.products.map((product: { physical: unknown }) => product.physical),
      configurations.supplements!.offer.products.map(product => product.physical));
    assert.equal(recovered.config.offer.products[0].physical.netContent.unit, 'openlup:g');
    const config = originals.get(paths[0]!)!;
    writeFileSync(paths[0]!, config.replace("name: 'Aster Goods'", "name: 'Loop Brand Witness'"));
    await until(async () => String(await request(port, '/api/config')).includes('Loop Brand Witness'), 'configuration restart');
    const observed = observe(run.child);
    assert(observed.length >= 2, 'watch wrapper and host must be observable');
    writeFileSync(paths[1]!, fragment.replace("class: 'product-card'", "class: 'product-card loop-fragment-witness'"));
    writeFileSync(paths[2]!, originals.get(paths[2]!)! + '\n/* loop-css-witness */\n.loop-css-witness { color: rgb(1, 2, 3); }\n');
    await until(async () => { const value = await assets(port); return !!value && value.includes('loop-fragment-witness') && value.includes('loop-css-witness'); }, 'rebuilt referenced assets');
    await delay(1500);
    assert.deepEqual(descendants(run.child.pid!), observed, 'client rebuild must not restart host');
    writeFileSync(paths[0]!, config.replace("name: 'Aster Goods'", "name: ''"));
    await until(() => run.output().includes('starter_configuration_invalid'), 'runtime validation error');
    await until(async () => !(await request(port, '/api/config')), 'invalid runtime not ready');
    writeFileSync(paths[0]!, config);
    await until(async () => String(await request(port, '/api/config')).includes('Aster Goods'), 'runtime recovery');
    await end(run.child, 'SIGINT');
    const rebound = createServer();
    await new Promise<void>((done, reject) => rebound.once('error', reject).listen(port, '127.0.0.1', done));
    await new Promise<void>(done => rebound.close(() => done()));
    const second = start(['--configuration', 'coffee', '--port', String(port)]);
    const coffee = await until(async () => {
      const response = await request(port, '/api/config');
      return response && response.includes('Pebble Coffee') ? JSON.parse(response) : false;
    }, 'second configuration');
    assert.deepEqual(coffee.config.offer.products.map((product: { physical: unknown }) => product.physical),
      configurations.coffee!.offer.products.map(product => product.physical));
    assert(observe(second.child).length >= 2, 'second host descendants must be observable');
    await end(second.child, 'SIGTERM');
    const occupant = await reservePort();
    try {
      const blocked = start(['--port', String(occupant.port)]);
      await until(() => blocked.output().includes('EADDRINUSE'), 'port conflict');
      assert(!blocked.output().includes('Neutral store local candidate:'), 'port conflict must not choose another listener');
      assert(observe(blocked.child).length >= 1, 'blocked watch wrapper must be observable');
      await end(blocked.child, 'SIGTERM');
      assert(occupant.server.listening, 'owned launcher must not terminate port occupant');
    } finally { await new Promise<void>(done => occupant.server.close(() => done())); }
    writeFileSync(paths[1]!, fragment + '\nthis is invalid syntax !!!\n');
    const partial = start(['--port', String(port)]);
    await until(() => /error/i.test(partial.output()), 'partial startup error');
    await end(partial.child, 'SIGTERM');
  } catch (error) {
    for (const child of running) console.error(`launcher ${child.pid} output:\n${outputs.get(child)?.()}`);
    throw error;
  } finally {
    for (const [path, value] of originals) writeFileSync(path, value);
    for (const child of running) await cleanup(child);
  }
});

test('scaffold preview serves live owned checkout with the fixture label', {
  skip: env.OPENLUP_TEST_SCAFFOLD_BROWSER !== '1', timeout: 90_000,
}, async t => {
  const declaration = JSON.parse(readFileSync('owned/storefront-proof.json', 'utf8'));
  const { origin } = declaration.host.client.development;
  const checkout = declaration.routes.surfaces.checkout;
  const source = 'owned/client/src/checkout.tsx';
  const original = readFileSync(source, 'utf8');
  const marker = 'Live owned checkout witness';
  const edited = original.replace('<h1>', `<h1>${marker} `);
  assert.notEqual(edited, original, 'The checkout source edit must change the heading');
  const tools = mkdtempSync(resolve(tmpdir(), 'preview-tools-'));
  const path = env.PATH;
  t.after(() => {
    if (path === undefined) delete env.PATH;
    else env.PATH = path;
    rmSync(tools, { recursive: true });
  });
  // Preview teardown must work even when process inspection fails.
  writeFileSync(resolve(tools, 'ps'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  env.PATH = [tools, path].filter(Boolean).join(delimiter);
  const browser = await chromium.launch();
  try {
    for (const fixture of [true, false]) {
      const port = await freePort();
      const page = await browser.newPage();
      const banners = page.locator('[data-openlup-fixture-banner]');
      // An inherited fixture mode must not label a normal preview.
      const child = spawn('npm', ['run', 'dev', '--', '--port', String(port), ...(fixture ? ['--data-mode', 'fixture'] : [])], {
        cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        // Exercise Vite's colored readiness output in local runs too.
        env: { ...env, FORCE_COLOR: '1', OPENLUP_DEV_DATA_MODE: 'fixture' },
      });
      let output = '';
      let closed = false;
      child.once('close', () => { closed = true; });
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      try {
        // Vite can color the port even when its output is piped in CI.
        await until(() => stripVTControlCharacters(output).includes(origin), 'printed owned development origin', 30_000);
        await until(() => request(Number(new URL(origin).port), '/api/config'), 'proxied host', 30_000);
        if (fixture) {
          const managedRoute = await page.goto(origin + '/admin');
          assert.match(managedRoute?.headers()['x-openlup-client-build'] ?? '', /^managed:sha256:/u, 'Preview proxies the managed operator route');
          await page.goto(origin + '/api/fixtures/state/cart.with_selection');
          await expect(page, 'Owned cart stays on the preview origin').toHaveURL(new RegExp(`^${origin}${declaration.routes.surfaces.cart}(?:\\?|$)`, 'u'));
          const quantity = page.locator('input[name="ASTER-DAWN-60"]');
          await expect(quantity, 'Owned cart selection is visible').toBeVisible();
          await expect(quantity, 'Owned cart selection has the fixture quantity').toHaveValue('1');
          await expect(banners, 'Owned cart fixture preview banner count').toHaveCount(1);
          await expect(banners, 'Owned cart fixture preview banner is visible').toBeVisible();
          const { action, attribute } = storefrontAnchor;
          await page.locator(`[${attribute.action}="${action.proceed_to_checkout}"]`).click();
          await expect(page, 'Owned checkout stays on the preview origin').toHaveURL(origin + checkout);
          await expect(page.getByRole('heading', { name: 'Checkout', exact: true }), 'Owned fixture checkout is visible').toBeVisible();
          // Vite reloads an open page after an edit, but only when the page is connected. The test must not reload the
          // page as well: two reloads at the same time make the browser refuse one of them.
          await page.goto('about:blank');
          await Promise.all([
            page.waitForEvent('console', { predicate: message => message.text() === '[vite] connected.', timeout: 10_000 }),
            page.goto(origin + checkout),
          ]);
          writeFileSync(source, edited);
          await expect(page.getByRole('heading', { name: marker }), 'Owned checkout shows the live source edit').toBeVisible();
          await expect(banners, 'Owned fixture preview banner count').toHaveCount(1);
          await expect(banners, 'Owned fixture preview banner is visible').toBeVisible();
          await expect(banners, 'Owned fixture preview banner has the simulation label').toHaveText('Fixture preview. Orders and payments are simulated.');
        } else {
          await page.goto(origin + checkout);
          await expect(page.getByRole('heading', { name: 'Checkout', exact: true }), 'Owned normal checkout is visible').toBeVisible();
          await expect(banners, 'Normal preview banner count').toHaveCount(0);
        }
      } catch (error) {
        console.error(output);
        throw error;
      } finally {
        // The launcher owns the host and Vite shutdown. Their inherited pipes
        // keep the close event pending until the preview processes release them.
        if (child.pid && !closed) signalGroup(child.pid, 'SIGTERM');
        writeFileSync(source, original);
        await page.close();
        await until(() => closed, 'npm and preview pipes close');
        assert.equal(await request(Number(new URL(origin).port), '/api/config'), false, 'Owned preview listener stops');
        assert.equal(await request(port, '/api/config'), false, 'Managed host listener stops');
      }
    }
  } finally { await browser.close(); }
});
