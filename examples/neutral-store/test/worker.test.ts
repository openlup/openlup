import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { backgroundNotices, noBackgroundWork, sellsSubscriptions, superviseWorker, type BackgroundWork,
  type WorkerMessage } from '../host/background-work.ts';
import { jobOutcome, runWorker, type WorkerJob } from '../host/worker.ts';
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

test('the operator hears that work stopped and that renewals are off for a store that sells subscriptions', () => {
  const working: BackgroundWork = { state: 'working', jobs: [] };
  const off = store(config => { config.renewal.enabled = false; });
  const on = store(config => { config.renewal.enabled = true; });
  const oneTime = store(config => {
    config.renewal.enabled = false;
    for (const product of config.offer.products) product.permittedPurchaseModes = ['one_time'];
  });
  assert.equal(sellsSubscriptions(off), true);
  assert.equal(sellsSubscriptions(oneTime), false);
  assert.deepEqual(backgroundNotices(working, off), ['renewals_off']);
  assert.deepEqual(backgroundNotices(working, on), []);
  assert.deepEqual(backgroundNotices({ state: 'standby', jobs: [] }, on), []);
  assert.deepEqual(backgroundNotices(working, oneTime), []);
  assert.deepEqual(backgroundNotices(noBackgroundWork(), on), ['stopped']);
  assert.deepEqual(backgroundNotices({ state: 'restarting', jobs: [] }, off), ['stopped', 'renewals_off']);
});

test('a worker that ends starts again, gets the address over its private channel and keeps the last job results', async () => {
  await withEntry(`import { appendFileSync, readFileSync } from 'node:fs';
    import { env } from 'node:process';
    process.once('message', start => {
      const log = new URL('./starts', import.meta.url);
      appendFileSync(log, JSON.stringify({ start, seen: process.argv.concat(Object.values(env)).join(' ').includes(start.connectionString) }) + '\\n');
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

/** The database side of the lock: it grants the lock and records each statement. */
function lockSession(t: TestContext) {
  const statements: string[] = [];
  t.mock.method(pg.Client.prototype, 'connect', async () => {});
  t.mock.method(pg.Client.prototype, 'end', async () => {});
  t.mock.method(pg.Client.prototype, 'query', async (text: string) => {
    statements.push(text);
    return { rows: [{ held: true }] };
  });
  return statements;
}
function running(jobs: WorkerJob[], pollMs = 100) {
  const stop = new AbortController(), messages: WorkerMessage[] = [];
  const done = runWorker({ connectionString: start.connectionString, configuration: 'example', jobs, signal: stop.signal, pollMs,
    report: message => { messages.push(message); }, lost: () => assert.fail('The lock was lost.') });
  return { done, stop: () => stop.abort(), messages,
    reports: (name: string) => messages.flatMap(message => 'report' in message && message.report.job === name ? [message.report] : []) };
}

test('a stalled job holds back no other job and no check of the lock, and a stop waits for it', async t => {
  const statements = lockSession(t);
  let release = () => {}, stalled = 0, active = 0, overlapped = false;
  const starts: number[] = [];
  const worker = running([
    { name: 'renewal', everySeconds: 1, run: () => { stalled += 1; return new Promise(done => { release = () => done({ state: 'done' }); }); } },
    { name: 'care', everySeconds: 1, async run() {
      starts.push(performance.now());
      overlapped ||= active > 0;
      active += 1; await wait(600); active -= 1;
      return { state: 'done' };
    } },
  ]);
  await until(() => starts.length === 4);
  // The interval counts from start to start, so the 600 ms of work do not add up.
  assert.ok(starts[3]! - starts[0]! < 4500, `three intervals took ${starts[3]! - starts[0]!} ms`);
  assert.ok(starts[3]! - starts[0]! > 2900);
  assert.equal(overlapped, false);
  assert.equal(stalled, 1);
  assert.deepEqual(worker.reports('renewal'), []);
  assert.match(statements[0]!, /^BEGIN ISOLATION LEVEL READ COMMITTED$/u);
  assert.match(statements[1]!, /idle_in_transaction_session_timeout/u);
  assert.match(statements[2]!, /pg_try_advisory_xact_lock/u);
  assert.ok(statements.length > 13 && statements.slice(3).every(text => text === 'SELECT 1'));

  worker.stop();
  let ended = false;
  void worker.done.then(() => { ended = true; });
  await wait(400);
  assert.equal(ended, false, 'a stop waits for the running job');
  release();
  await worker.done;
  assert.equal(worker.reports('renewal').length, 1);
  assert.equal(starts.length, 4, 'nothing starts after a stop');
});

test('only a code of the starter itself is shown, and a failed job runs again', async t => {
  lockSession(t);
  const failures = ['privatetoken', 'private.example 10.0.0.1', 'starter_Private', 'starter_provider_not_ready'];
  const worker = running([{ name: 'care', everySeconds: 0.02, async run() {
    if (failures.length) throw new Error(failures.shift());
    return { state: 'done' };
  } }]);
  await until(() => worker.reports('care').length > 4);
  worker.stop();
  await worker.done;
  assert.deepEqual(worker.reports('care').slice(0, 5).map(({ state, code }) => code ?? state), ['starter_worker_job_failed',
    'starter_worker_job_failed', 'starter_worker_job_failed', 'starter_provider_not_ready', 'done']);
});

/** Run the real worker file and return what it printed. */
function realWorker(connectionString: string, setup = '') {
  const parent = `import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', ...${JSON.stringify(setup ? ['--import', `data:text/javascript,${encodeURIComponent(setup)}`] : [])},
      ${JSON.stringify(fileURLToPath(new URL('../host/worker.ts', import.meta.url)))}], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    child.send(${JSON.stringify({ ...start, connectionString, configuration: Object.values(configurations)[0]!.id })});
    child.once('exit', code => process.exit(code ?? 99));`;
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--input-type=module', '--eval', parent], { encoding: 'utf8', timeout: 30_000 });
  return { status, stdout, stderr };
}

test('a worker that cannot go on prints one line with a code, and no address, message or stack', () => {
  const refused = realWorker('postgresql://private-user:private-word@127.0.0.1:1/private-store');
  assert.deepEqual(refused, { status: 1, stderr: '',
    stdout: 'background work: {"state":"failed","code":"starter_worker_stopped","cause":"ECONNREFUSED"}\n' });
  const line = 'background work: {"state":"failed","code":"starter_worker_stopped"}\n';
  for (const raise of ["throw new Error('private-word')", "Promise.reject(new Error('private-word'))", "throw Object.assign(new Error('x'), { code: 'private-word' })"]) {
    assert.deepEqual(realWorker('postgresql://127.0.0.1:1/store', `process.once('message', () => { setImmediate(() => { ${raise}; }); });`),
      { status: 1, stderr: '', stdout: line });
  }
});

test('each command result has one state and code, and a pass that left work undone is never reported as done', () => {
  const mail = { failures: 0 }, clean = { failed: 0 }, ready = { ok: true };
  const care = { autoResume: clean, messages: clean, retention: clean };
  const cases: [keyof typeof jobOutcome, object, string, string?, boolean?][] = [
    ['renewal', { diagnostics: { state: 'completed' }, paidMail: mail }, 'done'],
    ['renewal', { diagnostics: { state: 'busy' }, paidMail: mail }, 'busy'],
    ['renewal', { diagnostics: { state: 'disabled' }, paidMail: mail }, 'disabled'],
    ['renewal', { diagnostics: { state: 'refused' }, code: 'starter_example_code', paidMail: mail }, 'failed', 'starter_example_code'],
    ['renewal', { diagnostics: { state: 'refused' }, code: 'private text', paidMail: mail }, 'failed', 'starter_worker_job_failed'],
    ['renewal', { diagnostics: { state: 'row_failure' }, paidMail: mail }, 'partial', 'renewal_row_error'],
    ['renewal', { diagnostics: { state: 'disabled' }, paidMail: { ...mail, emailIssue: 'example' } }, 'partial', 'order_mail_unavailable'],
    ['renewal', { diagnostics: { state: 'completed' }, paidMail: { failures: 1 } }, 'partial', 'order_mail_failed'],
    ['renewal', { diagnostics: { state: 'completed' }, paidMail: mail, taxPosting: { unposted: [{}] } }, 'partial', 'tax_posting_pending'],
    ['care', care, 'done'],
    ['care', { kind: 'refused', code: 'busy' }, 'busy'],
    ['care', { kind: 'refused', code: 'disabled' }, 'disabled'],
    ['care', { ...care, emailIssue: 'example' }, 'partial', 'notice_mail_unavailable'],
    ...(['autoResume', 'messages', 'retention'] as const).map(part =>
      ['care', { ...care, [part]: { failed: 1 } }, 'partial', 'care_item_failed'] as [keyof typeof jobOutcome, object, string, string]),
    ['recovery', { enqueued: ready, delivered: mail }, 'done'],
    ['recovery', { enqueued: { ...ready, skipped: true, reason: 'lease_active' } }, 'busy'],
    ['recovery', { enqueued: { ...ready, skipped: true, reason: 'checkout_recovery_disabled' } }, 'disabled'],
    ['recovery', { enqueued: { ...ready, skipped: true, reason: 'job_disabled' } }, 'disabled'],
    ['recovery', { enqueued: { ...ready, skipped: true, reason: 'other' } }, 'failed', 'checkout_recovery_not_claimed'],
    ['recovery', { enqueued: { ok: false } }, 'failed', 'checkout_recovery_enqueue_failed'],
    ['recovery', { enqueued: ready, delivered: mail }, 'partial', 'checkout_mail_unavailable', true],
    ['recovery', { enqueued: ready, delivered: { failures: 1 } }, 'partial', 'checkout_mail_failed'],
  ];
  for (const [job, result, state, code, mailUnavailable = false] of cases)
    assert.deepEqual((jobOutcome[job] as (value: unknown, unavailable: boolean) => unknown)(result, mailUnavailable),
      { state, ...(code ? { code } : {}) }, JSON.stringify([job, result]));
});
