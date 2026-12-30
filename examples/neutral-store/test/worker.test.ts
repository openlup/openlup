import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { superviseWorker } from '../host/background-work.ts';
import { resolveEntrypointInvocation } from '../host/entrypoint.ts';
import { parseStandaloneWorkerOptions, runSandboxInvoices, runWorker, storeWorkerJobs, type WorkerJob } from '../host/worker.ts';
import { configurations } from '../owned/store.config.ts';
import { parseHostArguments, type StoreConfig } from '../shared/config.ts';
import { starterDiagnostic } from '../shared/refusals.ts';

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
  if (file('ownership.json').includes('Dockerfile')) {
    assert.match(file('Dockerfile'), /"host\/entrypoint\.ts"/u);
    const defaultStart = resolveEntrypointInvocation({}, [], new URL('../host/', import.meta.url));
    assert.ok(defaultStart.args.some(arg => arg.endsWith('host/server.ts')) && defaultStart.args.includes('--worker'));
  }
  assert.match(file('lifecycle.mjs'), /host\/server\.ts'\), \.\.\.args,[^;]*'--worker'/u);
});

test('care and checkout recovery run every 300 seconds, renewal at the configured cadence, and a pass is stuck after 15 minutes or two intervals', () => {
  for (const [cadence, stuck] of [[77, 900], [1000, 2000]] as const) {
    const config = store(changed => { changed.renewal.cadenceSeconds = cadence; });
    // Only a store that adds sales tax has sales to post, and only an enabled sandbox issues local captured documents.
    for (const [taxBasis, tax] of [['tax_inclusive', []], ['tax_exclusive', [['tax', cadence, stuck]]]] as const) {
      for (const [sandboxEnabled, invoices] of [[false, []], [true, [['invoices', 15, 900]]]] as const) {
        config.purchase.taxBasis = taxBasis;
        config.documents.sandbox.enabled = sandboxEnabled;
        assert.deepEqual(storeWorkerJobs(start.connectionString, config, start.publicOrigin).map(job => [job.name, job.everySeconds, job.stuckAfterSeconds]),
          [['renewal', cadence, stuck], ...tax, ...invoices, ['care', 300, 900], ['checkout-recovery', 300, 900]]);
      }
    }
  }
});

test('sandbox invoice issuance skips without database I/O when sandbox is disabled or an external provider is mounted', async t => {
  const poolSpy = t.mock.method(pg, 'Pool', () => { throw new Error('sandbox_invoice_pool_should_not_open'); });
  const disabled = store(changed => { changed.documents.sandbox.enabled = false; });
  assert.deepEqual(await runSandboxInvoices(start.connectionString, disabled), { kind: 'skipped', reason: 'sandbox_disabled' });
  const enabled = store(changed => { changed.documents.sandbox.enabled = true; });
  assert.deepEqual(
    await runSandboxInvoices(start.connectionString, enabled, { hasExternalProvider: async () => true }),
    { kind: 'skipped', reason: 'external_provider_mounted' },
  );
  assert.equal(poolSpy.mock.callCount(), 0);
});

test('a worker that ends starts again and gets the address over its private channel', async () => {
  await withEntry(`import { appendFileSync, readFileSync } from 'node:fs';
    import { env } from 'node:process';
    process.once('message', start => {
      const log = new URL('./starts', import.meta.url);
      appendFileSync(log, JSON.stringify({ start, seen: process.argv.concat(Object.values(env)).join(' ').includes(start.connectionString) }) + '\\n');
      if (readFileSync(log, 'utf8').split('\\n').length === 2) process.exit(1);
      process.on('SIGTERM', () => process.exit(0));
      setInterval(() => {}, 1000);
    });`, async (entry, directory) => {
    const starts = async () => (await readFile(join(directory, 'starts'), 'utf8').catch(() => '')).split('\n').slice(0, -1).map(line => JSON.parse(line));
    const worker = superviseWorker(start, { entry, firstDelayMs: 100 });
    try { await until(async () => (await starts()).length === 2); } finally { await worker.stop(); }
    assert.deepEqual(await starts(), [{ start, seen: false }, { start, seen: false }]);
    await wait(500);
    assert.equal((await starts()).length, 2, 'a stopped worker does not start again');
  });
});

test('the pause before a restart doubles until a worker is ready, and is short again after that', async () => {
  const pauses = async (ready: boolean) => {
    const times: number[] = [];
    await withEntry(`import { appendFileSync } from 'node:fs';
      const log = text => appendFileSync(new URL('./times', import.meta.url), text + '\\n');
      process.once('message', () => {
        log('start ' + Date.now());
        const end = () => { log('end ' + Date.now()); process.exit(1); };
        if (${ready}) process.send('ready', end); else end();
      });`, async (entry, directory) => {
      const worker = superviseWorker(start, { entry, firstDelayMs: 400 });
      const read = async () => (await readFile(join(directory, 'times'), 'utf8').catch(() => '')).split('\n').slice(0, -1).map(line => Number(line.split(' ')[1]));
      try { await until(async () => (await read()).length >= 8); } finally { await worker.stop(); }
      times.push(...await read());
    });
    // From the end of one process to the start of the next: the pause and the time that a process needs to start.
    return [times[2]! - times[1]!, times[6]! - times[5]!] as const;
  };
  const [first, third] = await pauses(false);
  assert.ok(first >= 390 && third >= 1590, `${first} ms, then ${third} ms`);
  const [, afterReady] = await pauses(true);
  assert.ok(afterReady >= 390 && afterReady < 1590, `${afterReady} ms after a ready worker`);
});

test('stop waits for the running job and ends a worker that does not answer', async () => {
  await withEntry(`import { writeFileSync } from 'node:fs';
    process.once('message', () => {
      process.on('SIGTERM', () => setTimeout(() => { writeFileSync(new URL('./finished', import.meta.url), ''); process.exit(0); }, 200));
      writeFileSync(new URL('./started', import.meta.url), '');
      setInterval(() => {}, 1000);
    });`, async (entry, directory) => {
    const worker = superviseWorker(start, { entry });
    await until(() => existsSync(join(directory, 'started')));
    await worker.stop();
    assert.equal(await readFile(join(directory, 'finished'), 'utf8'), '');
  });
  await withEntry(`import { writeFileSync } from 'node:fs';
    process.once('message', () => { process.on('SIGTERM', () => {}); writeFileSync(new URL('./started', import.meta.url), ''); setInterval(() => {}, 1000); });`,
    async (entry, directory) => {
      const worker = superviseWorker(start, { entry });
      await until(() => existsSync(join(directory, 'started')));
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
function running(t: TestContext, jobs: (Omit<WorkerJob, 'stuckAfterSeconds'> & Partial<WorkerJob>)[], pollMs = 100) {
  const stop = new AbortController(), lines: string[] = [];
  // Without this, a failed test would leave the loops running and this file would never end.
  t.after(() => stop.abort());
  const done = runWorker({ connectionString: start.connectionString, configuration: 'example', signal: stop.signal, pollMs,
    jobs: jobs.map(job => ({ stuckAfterSeconds: 900, ...job })),
    ready() {}, print: line => { lines.push(line); }, lost: () => assert.fail('The lock was lost.') });
  return { done, stop: () => stop.abort(), lines };
}

test('a stalled job holds back no other job and no check of the lock, and a stop waits for it', async t => {
  const statements = lockSession(t);
  let release = () => {}, stalled = 0, active = 0, overlapped = false;
  const starts: number[] = [];
  const worker = running(t, [
    { name: 'renewal', everySeconds: 1, run: () => { stalled += 1; return new Promise(done => { release = () => done({}); }); } },
    { name: 'care', everySeconds: 1, async run() {
      starts.push(performance.now());
      overlapped ||= active > 0;
      active += 1; await wait(600); active -= 1;
      return {};
    } },
  ]);
  t.after(() => release());
  await until(() => starts.length === 4);
  // The interval counts from start to start, so the 600 ms of work do not add up.
  assert.ok(starts[3]! - starts[0]! < 4500, `three intervals took ${starts[3]! - starts[0]!} ms`);
  assert.ok(starts[3]! - starts[0]! > 2900);
  assert.equal(overlapped, false);
  assert.equal(stalled, 1);
  assert.deepEqual(worker.lines, ['{"job":"care","state":"ended"}']);
  assert.match(statements[0]!, /pg_try_advisory_lock/u);
  assert.ok(statements.length > 11 && statements.slice(1).every(text => text === 'SELECT 1'));

  worker.stop();
  let ended = false;
  void worker.done.then(() => { ended = true; });
  await wait(400);
  assert.equal(ended, false, 'a stop waits for the running job');
  release();
  await worker.done;
  assert.equal(worker.lines.at(-1), '{"job":"renewal","state":"ended"}');
  assert.equal(starts.length, 4, 'nothing starts after a stop');
});

test('a job prints one line when its result changes, with a fixed code and never the text of an error', async t => {
  lockSession(t);
  const refused = (code: string) => ({ kind: 'refused', code, paidMail: { failures: 1 } });
  const failed = '"state":"failed","code":"starter_worker_job_failed"';
  const runs: [object, string | null][] = [
    [{ messages: { sent: 1, failed: 2 }, emailIssue: 'private text' }, '"state":"ended"'],
    [{ enqueued: { ok: true, enqueued_1h: 0 } }, null],
    [refused('busy'), '"state":"ended","code":"busy"'], [refused('busy'), null], [refused('disabled'), '"state":"ended","code":"disabled"'],
    [{ enqueued: { ok: true, skipped: true, reason: 'inactive_driver' } }, '"state":"ended","code":"inactive_driver"'],
    [new Error('private.example 10.0.0.1'), failed], [new Error('starter_synthetic_private_value'), null],
    [starterDiagnostic('starter_store_mount_invalid', new Error('private text')), '"state":"failed","code":"starter_store_mount_invalid"'],
    [Object.assign(new Error('x'), { code: 'starter_private_value' }), failed],
    [starterDiagnostic('starter_locale_copy_missing: configuration.text (en)'), '"state":"failed","code":"starter_locale_copy_missing"'],
    [{}, '"state":"ended"'],
  ];
  const waiting = runs.map(([result]) => result);
  const worker = running(t, [{ name: 'care', everySeconds: 0.02, async run() {
    const next = waiting.shift() ?? {};
    if (next instanceof Error) throw next;
    return next;
  } }]);
  const expected = runs.flatMap(([, line]) => line ? [`{"job":"care",${line}}`] : []);
  await until(() => worker.lines.length >= expected.length);
  worker.stop();
  await worker.done;
  assert.deepEqual(worker.lines, expected);
});

test('a pass that runs too long is named once, is not stopped and then ends with its ordinary line', async t => {
  lockSession(t);
  let release = () => {}, stopped = false;
  const began = Date.now();
  const worker = running(t, [{ name: 'care', everySeconds: 0.02, stuckAfterSeconds: 0.3, run: async () => {
    // The first pass is quick, so the ordinary line of the second one repeats a line that is already shown.
    if (!worker.lines.length) return {};
    await new Promise<void>(done => { release = done; }); stopped = true; return {};
  } }]);
  t.after(() => release());
  await until(() => worker.lines.length === 2);
  assert.equal(worker.lines[0], '{"job":"care","state":"ended"}');
  const since = /^the job care still runs since (\S+Z)\. Nothing stops it, and its next pass waits for its end\.$/u.exec(worker.lines[1]!)?.[1];
  assert.ok(since && Date.parse(since) >= began && Date.parse(since) <= Date.now() - 250, worker.lines[1]);
  await wait(700);
  assert.equal(worker.lines.length, 2, 'one line for that pass');
  assert.equal(stopped, false);
  worker.stop();
  release();
  await worker.done;
  assert.deepEqual(worker.lines.slice(2), ['{"job":"care","state":"ended"}']);
});

test('the line of a pass has the number of renewals without a final result, also after a failed pass', async t => {
  lockSession(t);
  const counts = [0, 1, 1, new Error('private text'), 1, 2];
  let passes = 0;
  const worker = running(t, [{ name: 'renewal', everySeconds: 0.02, async run() { if (++passes === 6) throw new Error('private text'); return {}; },
    async unconfirmed() { const next = counts.shift() ?? 0; if (next instanceof Error) throw next; return next; } }]);
  await until(() => worker.lines.length === 6);
  worker.stop();
  await worker.done;
  const line = (unconfirmed: string) => `{"job":"renewal","state":"ended"${unconfirmed}}`;
  assert.deepEqual(worker.lines, [line(''), line(',"unconfirmed":1'), line(',"unconfirmed":"unknown"'), line(',"unconfirmed":1'),
    '{"job":"renewal","state":"failed","code":"starter_worker_job_failed","unconfirmed":2}', line('')]);
});

test('the host names a worker that ended and the next start, and says nothing when it stops the worker itself', async t => {
  const printed: string[] = [], write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', ((text: string, ...rest: []) => {
    if (String(text).startsWith('background work: stopped')) printed.push(String(text));
    return write(text, ...rest);
  }) as typeof process.stdout.write);
  await withEntry(`import { appendFileSync, readFileSync } from 'node:fs';
    process.once('message', () => {
      const log = new URL('./starts', import.meta.url);
      appendFileSync(log, 'x');
      const run = readFileSync(log, 'utf8').length;
      if (run === 1) process.kill(process.pid, 'SIGKILL');
      if (run === 2) process.exit(3);
      setInterval(() => {}, 1000);
    });`, async (entry, directory) => {
    const worker = superviseWorker(start, { entry, firstDelayMs: 100 });
    try { await until(async () => (await readFile(join(directory, 'starts'), 'utf8').catch(() => '')).length === 3); } finally { await worker.stop(); }
  });
  assert.deepEqual(printed, ['background work: stopped (signal SIGKILL). It starts again in 0.1 seconds.\n',
    'background work: stopped (exit code 3). It starts again in 0.2 seconds.\n']);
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
  // A code of the database is shown only when it is on the list.
  for (const [code, cause] of [['28P01', ',"cause":"28P01"'], ['ORDER', '']]) {
    assert.equal(realWorker('postgresql://127.0.0.1:1/store', `import pg from ${JSON.stringify(import.meta.resolve('pg'))};
      process.once('message', () => { setImmediate(() => { throw Object.assign(new pg.DatabaseError('private-word', 1, 'error'), { code: '${code}' }); }); });`).stdout,
    `background work: {"state":"failed","code":"starter_worker_stopped"${cause}}\n`);
  }
  const line = 'background work: {"state":"failed","code":"starter_worker_stopped"}\n';
  for (const raise of ["throw new Error('private-word')", "Promise.reject(new Error('private-word'))", "throw Object.assign(new Error('x'), { code: 'ORDER20260401A' })"]) {
    assert.deepEqual(realWorker('postgresql://127.0.0.1:1/store', `process.once('message', () => { setImmediate(() => { ${raise}; }); });`),
      { status: 1, stderr: '', stdout: line });
  }
});

test('standalone worker option parsing resolves CLI flags over env, supports url files and fails closed', () => {
  const dbUrl = 'postgresql://starter_runtime@127.0.0.1:5432/neutral_store';
  const fromEnv = parseStandaloneWorkerOptions(['--standalone'], {
    DATABASE_URL: dbUrl,
    OPENLUP_CONFIGURATION: 'supplements',
    OPENLUP_PUBLIC_ORIGIN: 'https://shop.example.test/',
    OPENLUP_CAPTURE_DIRECTORY: '/tmp/worker-capture',
  });
  assert.deepEqual(fromEnv, {
    connectionString: dbUrl,
    configuration: 'supplements',
    publicOrigin: 'https://shop.example.test',
    captureDirectory: '/tmp/worker-capture',
  });
  assert.equal(parseStandaloneWorkerOptions(['--standalone'], {
    DATABASE_URL: dbUrl,
    OPENLUP_DATA_DIR: '/tmp/worker-data',
  }).captureDirectory, join('/tmp/worker-data', 'captured-messages'));
  const fromFlags = parseStandaloneWorkerOptions([
    '--standalone', '--database-url-file', '/private/db.url', '--configuration', 'coffee',
    '--public-origin', 'http://127.0.0.1:4319', '--capture-directory', '/tmp/cli-capture', '--renewal-every-seconds', '45',
  ], { DATABASE_URL: 'postgresql://ignored@127.0.0.1:5432/other', OPENLUP_CONFIGURATION: 'supplements' },
  path => { assert.equal(path, '/private/db.url'); return `  ${dbUrl}\n`; });
  assert.deepEqual(fromFlags, {
    connectionString: dbUrl,
    configuration: 'coffee',
    publicOrigin: 'http://127.0.0.1:4319',
    captureDirectory: '/tmp/cli-capture',
    renewalEverySeconds: 45,
  });
  const config = store(changed => { changed.purchase.taxBasis = 'tax_exclusive'; changed.renewal.cadenceSeconds = 300; });
  assert.deepEqual(
    storeWorkerJobs(dbUrl, config, 'http://127.0.0.1:4319', { renewalEverySeconds: 600 }).slice(0, 2).map(job => [job.name, job.everySeconds, job.stuckAfterSeconds]),
    [['renewal', 600, 1200], ['tax', 600, 1200]],
  );
  for (const [args, sourceEnv, expectedCode] of [
    [['--standalone'], {}, /starter_worker_database_url_missing/u],
    [['--standalone', '--database-url', 'https://example.test/db'], {}, /starter_worker_database_url_invalid/u],
    [['--standalone', '--database-url', dbUrl, '--database-url-file', '/tmp/a'], {}, /starter_worker_database_url_conflict/u],
    [['--standalone', '--database-url', dbUrl, '--public-origin', 'https://shop.example.test/path'], {}, /starter_worker_public_origin_invalid/u],
    [['--standalone', '--database-url', dbUrl, '--renewal-every-seconds', '0'], {}, /starter_worker_renewal_interval_invalid/u],
    [['--standalone', '--database-url', dbUrl, '--renewal-every-seconds', '90000'], {}, /starter_worker_renewal_interval_invalid/u],
    [['--standalone', '--unknown-flag', '1'], { DATABASE_URL: dbUrl }, /starter_worker_argument_unknown/u],
    [['--standalone', '--configuration'], { DATABASE_URL: dbUrl }, /starter_worker_argument_value_required/u],
    [['--standalone', '--database-url', '   '], { DATABASE_URL: dbUrl }, /starter_worker_argument_value_required/u],
    [['--standalone', '--configuration', '  '], { DATABASE_URL: dbUrl, OPENLUP_CONFIGURATION: 'supplements' }, /starter_worker_argument_value_required/u],
    [['--standalone', '--public-origin', '   '], { DATABASE_URL: dbUrl, OPENLUP_PUBLIC_ORIGIN: 'https://shop.example.test' }, /starter_worker_argument_value_required/u],
    [['--standalone', '--capture-directory', '  '], { DATABASE_URL: dbUrl, OPENLUP_CAPTURE_DIRECTORY: '/tmp/cap' }, /starter_worker_argument_value_required/u],
    [['--standalone', '--standalone'], { DATABASE_URL: dbUrl }, /starter_worker_argument_duplicate/u],
  ] as const) {
    assert.throws(() => parseStandaloneWorkerOptions(args, sourceEnv), expectedCode, JSON.stringify(args));
  }
  assert.throws(() => parseStandaloneWorkerOptions(['--standalone', '--database-url-file', '/missing'], {}, () => { throw new Error('ENOENT'); }),
    /starter_worker_database_url_unreadable/u);
  for (const invalidInterval of [0, -1, 1.5, 86_401]) {
    assert.throws(() => storeWorkerJobs(dbUrl, config, 'http://127.0.0.1:4319', { renewalEverySeconds: invalidInterval }),
      /starter_worker_renewal_interval_invalid/u, String(invalidInterval));
  }
});

test('standalone worker starts without parent IPC, handles symlinked entrypoints, enforces origin TLS, and stops cleanly on SIGTERM', async () => {
  const workerFile = fileURLToPath(new URL('../host/worker.ts', import.meta.url));
  const noIpc = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', workerFile], { encoding: 'utf8', env: {} });
  assert.deepEqual({ status: noIpc.status, stdout: noIpc.stdout, stderr: noIpc.stderr },
    { status: 1, stderr: '', stdout: 'background work: {"state":"failed","code":"starter_worker_standalone_required"}\n' });

  const missingDb = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', workerFile, '--standalone'], { encoding: 'utf8', env: {} });
  assert.deepEqual({ status: missingDb.status, stdout: missingDb.stdout, stderr: missingDb.stderr },
    { status: 1, stderr: '', stdout: 'background work: {"state":"failed","code":"starter_worker_database_url_missing"}\n' });

  // Invoking host/worker.ts through a symlink must execute main() rather than exiting 0 silently.
  const linkDir = await mkdtemp(join(tmpdir(), 'starter-worker-link-'));
  try {
    const linkedWorker = join(linkDir, 'worker-link.ts');
    await symlink(workerFile, linkedWorker);
    const viaSymlink = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', linkedWorker, '--standalone'], { encoding: 'utf8', env: {} });
    assert.deepEqual({ status: viaSymlink.status, stdout: viaSymlink.stdout, stderr: viaSymlink.stderr },
      { status: 1, stderr: '', stdout: 'background work: {"state":"failed","code":"starter_worker_database_url_missing"}\n' });
  } finally {
    await rm(linkDir, { recursive: true, force: true });
  }

  // Non-loopback cleartext HTTP public origin is rejected unless explicitly allowed by store config.
  const insecureOrigin = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', workerFile, '--standalone',
    '--database-url', 'postgresql://starter_runtime@127.0.0.1:1/store', '--public-origin', 'http://shop.example.test'], { encoding: 'utf8', env: {} });
  assert.deepEqual({ status: insecureOrigin.status, stdout: insecureOrigin.stdout, stderr: insecureOrigin.stderr },
    { status: 1, stderr: '', stdout: 'background work: {"state":"failed","code":"starter_public_origin_tls_required"}\n' });

  const connRefused = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', workerFile, '--standalone',
    '--database-url', 'postgresql://secret-user:secret-pass@127.0.0.1:1/store'], { encoding: 'utf8', env: {} });
  assert.deepEqual({ status: connRefused.status, stdout: connRefused.stdout, stderr: connRefused.stderr },
    { status: 1, stderr: '', stdout: 'background work: {"state":"failed","code":"starter_worker_stopped","cause":"ECONNREFUSED"}\n' });

  // Mock pg.Client advisory lock via --import hook to prove clean non-IPC standby startup, advisory lock key, and SIGTERM exit.
  const configId = Object.values(configurations)[0]!.id;
  const mockLock = `import pg from ${JSON.stringify(import.meta.resolve('pg'))};
    pg.Client.prototype.connect = async function() {};
    pg.Client.prototype.end = async function() {};
    pg.Client.prototype.query = async function(sql, params) {
      if (String(sql).includes('pg_try_advisory_lock') && params?.[0] === ${JSON.stringify(`neutral-store-worker:${configId}`)}) {
        return { rows: [{ held: false }] };
      }
      return { rows: [] };
    };`;
  const child = spawn(process.execPath, [
    '--experimental-strip-types', '--no-warnings',
    '--import', `data:text/javascript,${encodeURIComponent(mockLock)}`,
    workerFile, '--standalone', '--configuration', configId, '--renewal-every-seconds', '3600',
  ], { env: { DATABASE_URL: 'postgresql://starter_runtime@127.0.0.1:5432/neutral_store' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const readyLine = `background work: {"state":"ready","configuration":${JSON.stringify(configId)}}\n`;
  try {
    await until(() => stdout.includes(readyLine));
    child.kill('SIGTERM');
    const code = await new Promise<number | null>(done => child.once('exit', exitCode => done(exitCode)));
    assert.equal(code, 0, stderr);
    assert.equal(stderr, '');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
