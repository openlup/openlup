import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { copy } from '../owned/copy.ts';
import { configurations } from '../owned/store.config.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const configuration = Object.keys(configurations)[0]!;
const password = 'private-word-7f3a';
const order = '12345678-4321-4123-8123-123456789012';
const commands = [['renewal'], ['care'], ['checkout-recovery'], ['mail-status'], ['mail-reconcile'],
  ['order-evidence', order], ['activation-gaps'], ['repair-activation', order]];

function environment(extra: Record<string, string> = {}) {
  return { PATH: env.PATH ?? '', ...extra };
}

function directory(t: { after(callback: () => void): void }) {
  const path = mkdtempSync(join(tmpdir(), 'starter-database-url-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

/** Ask for the password in clear text, record it, then refuse the login with a detail that repeats the secret. */
function refusingDatabase(passwords: string[], code = '28P01') {
  const message = (type: string, body: Buffer) => {
    const head = Buffer.alloc(5);
    head.write(type); head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  return createServer((socket: Socket) => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(message('R', Buffer.from([0, 0, 0, 3])));
      socket.once('data', bytes => {
        passwords.push(bytes.subarray(5, -1).toString());
        socket.end(message('E', Buffer.from(`SFATAL\0C${code}\0Mrefused\0Dpostgresql://starter_runtime:${password}@host/db\0\0`)));
      });
    });
  }).listen(0, '127.0.0.1');
}

for (const code of ['28P01', '28000']) test(`scheduled and recovery commands sign in with the password from a private file and name the refusal ${code}`, { timeout: 120_000 }, async t => {
  const passwords: string[] = [];
  const server = refusingDatabase(passwords, code);
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const file = join(directory(t), 'database-url');
  writeFileSync(file, `\r\n postgresql://starter_runtime:${password}@127.0.0.1:${address.port}/neutral_store\r\n`, { mode: 0o600 });
  await Promise.all(commands.map(async command => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', ...command,
      '--configuration', configuration, '--database-url-file', file], { cwd: root, env: environment() });
    let output = '';
    child.stdout.on('data', bytes => { output += String(bytes); });
    child.stderr.on('data', bytes => { output += String(bytes); });
    const [status] = await once(child, 'close');
    assert.notEqual(status, 0, command[0]);
    assert.match(output, /starter_runtime_database_auth_failed/u, `${command[0]}:\n${output}`);
    assert.ok(!output.includes(password), command[0]);
  }));
  assert.ok(passwords.length >= commands.length, String(passwords.length));
  assert.deepEqual([...new Set(passwords)], [password]);
});

test('a missing or wrong database URL file is refused by name', { timeout: 60_000 }, t => {
  const folder = directory(t);
  const refused = (file: string, code: string, fix = /Fix: .+--database-url-file/u) => {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', 'renewal', '--configuration', configuration,
      '--database-url-file', file], { cwd: root, env: environment(), encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, new RegExp(`^${code}\\n`, 'u'));
    assert.match(run.stderr, fix);
    assert.ok(!run.stderr.includes(password));
  };
  refused(join(folder, 'missing'), 'starter_database_url_file_unreadable');
  for (const [index, value] of ['', `mysql://starter_runtime:${password}@127.0.0.1/neutral_store`, 'postgresql://', 'postgresql:typo', 'postgresql:/neutral_store?host=db.example.test', '\vpostgresql://db.example.test/neutral_store', 'postgresql:\t//db.example.test/neutral_store', 'postgresql://db.example.test/neutral_store\n?host=other.example.test', 'postgresql:///neutral_store?host=db.example.test&host=',
    'postgresql:neutral_store?host=db.example.test', 'postgresql:///neutral_store?h%6fst=db.example.test&application_name=two words',
    'postgresql:///neutral_store?host=', 'postgresql:///neutral_store?host=#label',
    'postgresql:///neutral_store?h%6fst=db.example.test&application_name=percent%zz#?host=fake',
    'postgresql:///neutral_store?sslmode=verify-full&sslrootcert=/missing/ca.pem', 'postgresql://127.0.0.1?sslmode=verify-full&sslrootcert=/missing/ca.pem',
    `postgresql://starter_runtime:${password}@127.0.0.1`].entries()) {
    const file = join(folder, String(index));
    writeFileSync(file, value);
    if (value) refused(file, 'starter_runtime_connection_required', /Fix: Correct the runtime connection string in the private file/u);
    else refused(file, 'starter_database_url_file_unreadable');
  }
  // A URL is read once, as the driver reads it. A missing certificate is named, also when it hides a second mistake.
  for (const value of ['postgresql://db.example.test/neutral_store?sslmode=verify-full&sslrootcert=/missing/ca.pem',
    'postgresql:///neutral_store?h%6fst=db.example.test&sslrootcert=/missing/review ca.pem', 'postgresql://db.example.test/neutral_store?sslrootcert=/missing/ca%00.pem']) {
    const file = join(folder, 'certificate');
    writeFileSync(file, value);
    refused(file, 'starter_runtime_connection_required', /Observed: .+or a certificate or key file that the URL names\.\n[\s\S]*Fix: .+sslrootcert/u);
  }
  // With the certificate in place the second mistake is found: the driver sees no server here.
  const file = join(folder, 'hidden'), authority = join(folder, 'review ca.pem');
  writeFileSync(authority, 'certificate');
  writeFileSync(file, `postgresql:///neutral_store?h%6fst=db.example.test&sslrootcert=${authority}`);
  refused(file, 'starter_runtime_connection_required', /URL with a server and a database/u);
});

test('a socket directory in the URL file names a server, and two connection options are refused', async t => {
  const { readDatabaseUrl } = await import('../host/database-url.ts');
  const file = join(directory(t), 'database-url');
  for (const url of ['POSTGRES://db.example.test/neutral_store', 'postgresql:///neutral_store?user=starter_runtime&host=/var/run/postgresql', 'postgresql://starter_runtime@/neutral_store?host=/var/run/postgresql',
    'postgresql:///neutral_store?host=db.example.test&application_name=two words']) {
    writeFileSync(file, url);
    assert.equal(await readDatabaseUrl(file), url);
  }
  const run = spawnSync(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', 'renewal', '--configuration', configuration,
    '--database-url', 'postgresql://starter_runtime@127.0.0.1:1/neutral_store', '--database-url-file', file], { cwd: root, env: environment(), encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /starter_database_url_options_conflict\n(?:.+\n)+Recheck: Repeat the command with one of them\./u);
});

test('an unreachable server is reported without the connection string', () => {
  const folder = mkdtempSync(join(tmpdir(), 'starter-database-url-'));
  try {
    const file = join(folder, 'database-url');
    writeFileSync(file, `postgresql://starter_runtime:${password}@127.0.0.1:1/neutral_store`);
    for (const command of ['renewal', 'activation-gaps', 'order-evidence', 'repair-activation']) {
      const run = spawnSync(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', command, ...(['order-evidence', 'repair-activation'].includes(command) ? [order] : []), '--configuration', configuration,
        '--database-url-file', file], { cwd: root, env: environment(), encoding: 'utf8' });
      assert.equal(run.status, 2, run.stderr);
      assert.ok(run.stderr.startsWith(`starter_database_command_failed\nObserved: The ${command} command stopped with ECONNREFUSED.\n`), run.stderr);
      assert.ok(!run.stderr.includes(password));
    }
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('another server beside the mounted credential is an address refusal, not a sign-in failure', () => {
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      return url.endsWith('/host/runtime-database.ts')
        ? { ...loaded, source: String(loaded.source).replace('return readCredential(runtimeTarget).line;', "return 'a'.repeat(64) + '\\\\n';") } : loaded;
    } });
    const { runtimeConnectionString } = await import('./host/runtime-database.ts');
    const { starterDiagnosticCode } = await import('./shared/refusals.ts');
    for (const same of ['database/neutral_store?', 'database/neutral_store#', '%64atabase:5432/neutral_store', 'DATABASE/neutral_store']) runtimeConnectionString('postgresql://starter_runtime@' + same);
    const accepted = runtimeConnectionString('postgresql://starter_runtime@database/neutral_store');
    let refused;
    try { runtimeConnectionString('postgresql://starter_runtime@db.example.test:5432/neutral_store'); } catch (error) { refused = error; }
    console.log(JSON.stringify({ host: new URL(accepted).host, code: starterDiagnosticCode(refused), message: refused?.message }));
  `], { cwd: root, env: environment({ OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' }), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout) as { host: string; code: string; message: string };
  assert.equal(result.host, 'database:5432');
  assert.equal(result.code, 'starter_runtime_database_address_unsupported');
  assert.match(result.message, /^starter_runtime_database_address_unsupported\nObserved: .+\nCause: .+\nFix: .+--database-url-file\.\nRecheck: .+$/u);
  assert.doesNotMatch(result.message, /db\.example\.test/u);
});

test('a scheduled command names another server beside the mounted credential', () => {
  const mounted = `import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      return url.endsWith('/host/runtime-database.ts')
        ? { ...loaded, source: String(loaded.source).replace('return readCredential(runtimeTarget).line;', "return 'a'.repeat(64) + '\\\\n';") } : loaded;
    } });`;
  const run = spawnSync(process.execPath, ['--experimental-strip-types', '--import', `data:text/javascript,${encodeURIComponent(mounted)}`,
    'lifecycle.mjs', 'renewal', '--configuration', configuration, '--database-url', 'postgresql://starter_runtime@db.example.test/neutral_store'],
  { cwd: root, env: environment({ OPENLUP_STARTER_RUNTIME_CREDENTIAL: '1' }), encoding: 'utf8' });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /starter_runtime_database_address_unsupported/u);
  assert.doesNotMatch(run.stderr, /db\.example\.test/u);
});

test('the sign-in hint names the recorded Compose project in every language', () => {
  for (const [locale, texts] of Object.entries(copy)) {
    assert.match(texts.signInBody, /docker compose --project-name \$\(cat \.context\/compose-project\) exec -T/u, locale);
  }
});
