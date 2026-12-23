import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copy } from '../owned/copy.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const password = 'private-word-7f3a';
const order = '12345678-4321-4123-8123-123456789012';
const commands = [['renewal'], ['care'], ['checkout-recovery'], ['mail-status'], ['mail-reconcile'],
  ['order-evidence', order], ['activation-gaps'], ['repair-activation', order]];

function environment(extra: Record<string, string> = {}) {
  return { PATH: process.env.PATH ?? '', ...extra };
}

function directory(t: { after(callback: () => void): void }) {
  const path = mkdtempSync(join(tmpdir(), 'starter-database-url-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('scheduled and recovery commands connect with the URL from a private file', { timeout: 120_000 }, async t => {
  let connections = 0;
  const server = createServer((socket: Socket) => { connections += 1; socket.on('error', () => {}); socket.destroy(); }).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const file = join(directory(t), 'database-url');
  writeFileSync(file, `postgresql://starter_runtime:${password}@127.0.0.1:${address.port}/neutral_store\n`, { mode: 0o600 });
  for (const command of commands) {
    const before = connections;
    const child = spawn(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', ...command,
      '--configuration', 'supplements', '--database-url-file', file], { cwd: root, env: environment() });
    let output = '';
    child.stdout.on('data', bytes => { output += String(bytes); });
    child.stderr.on('data', bytes => { output += String(bytes); });
    const [status] = await once(child, 'close');
    assert.notEqual(status, 0, command[0]);
    assert.ok(connections > before, `${command[0]} did not connect:\n${output}`);
    assert.ok(!output.includes(password), command[0]);
  }
});

test('a missing or wrong database URL file is refused by name', t => {
  const wrong = join(directory(t), 'database-url');
  writeFileSync(wrong, `mysql://starter_runtime:${password}@127.0.0.1/neutral_store`);
  for (const [file, code] of [[`${wrong}-missing`, 'starter_database_url_file_unreadable'], [wrong, 'starter_runtime_connection_required']]) {
    const run = spawnSync(process.execPath, ['--experimental-strip-types', 'lifecycle.mjs', 'renewal', '--configuration', 'supplements',
      '--database-url-file', file!], { cwd: root, env: environment(), encoding: 'utf8' });
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, new RegExp(`${code}\\nObserved: .+\\nCause: .+\\nFix: .+\\nRecheck: Repeat the command`, 'u'));
    assert.ok(!run.stderr.includes(password));
  }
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

test('the sign-in hint names the recorded Compose project in every language', () => {
  for (const [locale, texts] of Object.entries(copy)) {
    assert.match(texts.signInBody, /docker compose --project-name \$\(cat \.context\/compose-project\) exec -T/u, locale);
  }
});
