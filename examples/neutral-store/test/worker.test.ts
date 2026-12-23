import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { backgroundNotice, noBackgroundWork, sellsSubscriptions, superviseWorker, type BackgroundWork } from '../host/background-work.ts';
import { configurations } from '../owned/store.config.ts';
import { parseHostArguments, type StoreConfig } from '../shared/config.ts';

const store = (change: (config: StoreConfig) => void = () => {}) => {
  const config = structuredClone(Object.values(configurations)[0]!);
  change(config);
  return config;
};
const start = { connectionString: 'postgresql://private@example.invalid/store', configuration: 'example', publicOrigin: 'http://127.0.0.1:4319' };
async function until(check: () => boolean | Promise<boolean>) {
  for (let turn = 0; turn < 400; turn += 1) { if (await check()) return; await wait(25); }
  assert.fail('The expected worker state did not appear.');
}
async function withEntry(source: string, run: (entry: string, directory: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'starter-worker-'));
  try { await writeFile(join(directory, 'entry.mjs'), source); await run(join(directory, 'entry.mjs'), directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test('--worker is a host switch without a value, and every ordinary start command has it', () => {
  assert.equal(parseHostArguments(['--worker', '--port', '4320']).worker, true);
  assert.equal(parseHostArguments(['--port', '4320']).worker, undefined);
  const file = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  assert.match(JSON.parse(file('package.json')).scripts.start, /host\/server\.ts.* --worker\b/u);
  if (file('ownership.json').includes('Dockerfile')) assert.match(file('Dockerfile'), /"host\/server\.ts".*"--worker"/u);
  assert.match(file('lifecycle.mjs'), /host\/server\.ts'\), \.\.\.args,[^;]*'--worker'/u);
});

test('the operator hears that work stopped, or that renewals are off for a store that sells subscriptions', () => {
  const working: BackgroundWork = { state: 'working', jobs: [] };
  const off = store(config => { config.renewal.enabled = false; });
  const on = store(config => { config.renewal.enabled = true; });
  const oneTime = store(config => {
    config.renewal.enabled = false;
    for (const product of config.offer.products) product.permittedPurchaseModes = ['one_time'];
  });
  assert.equal(sellsSubscriptions(off), true);
  assert.equal(sellsSubscriptions(oneTime), false);
  assert.equal(backgroundNotice(working, off), 'renewals_off');
  assert.equal(backgroundNotice(working, on), 'running');
  assert.equal(backgroundNotice({ state: 'standby', jobs: [] }, on), 'running');
  assert.equal(backgroundNotice(working, oneTime), 'running');
  assert.equal(backgroundNotice(noBackgroundWork(), on), 'stopped');
  assert.equal(backgroundNotice({ state: 'restarting', jobs: [] }, on), 'stopped');
});

test('a worker that ends starts again, gets the address over its private channel and keeps the last job results', async () => {
  await withEntry(`import { appendFileSync, readFileSync } from 'node:fs';
    process.once('message', start => {
      const log = new URL('./starts', import.meta.url);
      appendFileSync(log, JSON.stringify({ start, seen: process.argv.concat(Object.values(process.env)).join(' ').includes(start.connectionString) }) + '\\n');
      const first = readFileSync(log, 'utf8').split('\\n').length === 2;
      process.send({ state: 'working' });
      process.send({ report: { job: 'care', state: 'done', finishedAt: '2026-01-01T00:00:0' + (first ? 1 : 2) + '.000Z' } },
        () => { if (first) process.exit(1); });
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    });`, async (entry, directory) => {
    const worker = superviseWorker(start, { entry, firstDelayMs: 300 });
    try {
      await until(() => worker.read().state === 'restarting');
      assert.equal(worker.read().jobs.length, 1);
      await until(() => worker.read().state === 'working' && worker.read().jobs[0]?.finishedAt === '2026-01-01T00:00:02.000Z');
    } finally { await worker.stop(); }
    const starts = (await readFile(join(directory, 'starts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(starts, [{ start, seen: false }, { start, seen: false }]);
    await wait(400);
    assert.equal((await readFile(join(directory, 'starts'), 'utf8')).trim().split('\n').length, 2, 'a stopped worker does not start again');
  });
});

test('stop waits for the running job and ends a worker that does not answer', async () => {
  await withEntry(`import { writeFileSync } from 'node:fs';
    process.once('message', () => {
      process.on('SIGTERM', () => setTimeout(() => { writeFileSync(new URL('./finished', import.meta.url), ''); process.exit(0); }, 200));
      process.send({ state: 'working' });
      setInterval(() => {}, 1000);
    });`, async (entry, directory) => {
    const worker = superviseWorker(start, { entry });
    await until(() => worker.read().state === 'working');
    await worker.stop();
    assert.equal(await readFile(join(directory, 'finished'), 'utf8'), '');
  });
  await withEntry(`process.once('message', () => { process.on('SIGTERM', () => {}); process.send({ state: 'working' }); setInterval(() => {}, 1000); });`,
    async entry => {
      const worker = superviseWorker(start, { entry });
      await until(() => worker.read().state === 'working');
      const began = Date.now();
      await worker.stop(200);
      assert.ok(Date.now() - began < 5000);
    });
});
