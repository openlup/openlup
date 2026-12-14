import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { pendingBindings } from '../host/bindings.ts';
import { readHostPolicy } from '../host/content-policy.ts';
import { buildContentSecurityPolicy, createApplication } from '../host/server.ts';
import { loadStoreMount, resolveStoreMountInput, type ProviderWebhookRoute } from '../host/store-operations.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { starterDiagnosticCode } from '../shared/refusals.ts';

const config = selectConfiguration();

test('providerBindings channel-2 CSP merges HTTPS and loopback HTTP origins while Channel 1 rejects script-src', async t => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'openlup-csp-slot-'));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  await mkdir(join(tempRoot, 'owned'), { recursive: true });
  await writeFile(join(tempRoot, 'owned/host-policy.json'), JSON.stringify({ 'script-src': ['https://cdn.example.test'] }));
  await assert.rejects(() => readHostPolicy(tempRoot), /starter_host_policy_invalid/u);

  const server = createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    {
      storeOperations: [],
      providerBindings: {
        paymentElement: {
          modulePath: '/assets/slot-element.js',
          csp: { scriptSrc: ['https://psp.example.test', 'http://127.0.0.1:4444'], frameSrc: ['http://localhost:4445'] },
        },
        csp: { connectSrc: ['https://api.example.test'] },
      },
    },
  ).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((done, fail) => server.close(err => (err ? fail(err) : done()))));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/config`);
  assert.equal(response.status, 200);
  const csp = response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self' https:\/\/psp\.example\.test http:\/\/127\.0\.0\.1:4444/u);
  assert.match(csp, /frame-src http:\/\/localhost:4445/u);
  assert.match(csp, /connect-src 'self' https:\/\/api\.example\.test/u);

  for (const unsafe of [["'unsafe-inline'"], ['http://remote.example.test'], ['https://psp.example.test/path']]) {
    assert.throws(() => createApplication(
      pendingBindings(),
      config,
      0,
      { dataMode: 'preview' },
      { storeOperations: [], providerBindings: { csp: { scriptSrc: unsafe } } },
    ), /starter_csp_source_invalid/u);
  }
});

test('providerWebhookRoutes receives exact rawBuffer without CSRF headers and validates paths cleanly', async t => {
  const secret = 'slot-hmac-secret-test';
  let observedRaw = '';
  let observedSig: string | string[] | undefined;
  const server = createApplication(
    {
      ...pendingBindings(),
      paymentWebhook: { path: '/api/webhooks/built_in', receive: async () => ({ status: 200, data: { ok: true } }) },
    },
    config,
    0,
    { dataMode: 'preview' },
    {
      storeOperations: [],
      providerWebhookRoutes: [{
        path: '/api/webhooks/custom_psp',
        async handle({ rawBody, headers }) {
          observedRaw = rawBody.toString('utf8');
          observedSig = headers['x-psp-signature'];
          const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
          return expected === observedSig
            ? { status: 202, body: { accepted: true, bytes: rawBody.length } }
            : { status: 401, body: { ok: false, code: 'invalid_signature' } };
        },
      } satisfies ProviderWebhookRoute],
    },
  ).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((done, fail) => server.close(err => (err ? fail(err) : done()))));
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const getRes = await fetch(`${baseUrl}/api/webhooks/custom_psp`, { method: 'GET' });
  assert.equal(getRes.status, 405);

  // Unformatted whitespace raw JSON: HMAC check proves byte-exact preservation without X-Starter-Request.
  const payload = '{\n  "event":  "payment.captured",\n  "id": "evt_1" }\n';
  const sig = createHmac('sha256', secret).update(payload, 'utf8').digest('hex');
  const postRes = await fetch(`${baseUrl}/api/webhooks/custom_psp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-psp-signature': sig },
    body: payload,
  });
  assert.equal(postRes.status, 202);
  assert.deepEqual(await postRes.json(), { accepted: true, bytes: Buffer.byteLength(payload, 'utf8') });
  assert.equal(observedRaw, payload);
  assert.equal(observedSig, sig);

  assert.throws(() => resolveStoreMountInput({
    storeOperations: [],
    providerWebhookRoutes: [{ path: '/api/actions/store.x', handle: () => ({ status: 200 }) }],
  }), error => starterDiagnosticCode(error) === 'starter_store_mount_invalid' && /starter_store_mount_invalid/u.test(String(error)));

  const ipv6Csp = buildContentSecurityPolicy({
    scriptSrc: ['http://[::1]:4400'],
    frameSrc: ['http://[::1]:4400'],
  });
  assert.match(ipv6Csp, /script-src[^;]*http:\/\/\[::1\]:4400/u);
  assert.match(ipv6Csp, /frame-src[^;]*http:\/\/\[::1\]:4400/u);

  const badMountDir = await mkdtemp(join(tmpdir(), 'openlup-bad-mount-'));
  t.after(() => rm(badMountDir, { recursive: true, force: true }));
  const badMountPath = join(badMountDir, 'bad-mount.mjs');
  await writeFile(badMountPath, [
    'export const storeOperations = [];',
    "export const providerWebhookRoutes = [{ path: '/invalid', handle: () => ({ status: 200 }) }];",
    '',
  ].join('\n'));
  await assert.rejects(
    () => loadStoreMount(() => import(pathToFileURL(badMountPath).href)),
    error => starterDiagnosticCode(error) === 'starter_store_mount_invalid' && /providerWebhookRoutes\[0\]/u.test(String(error)),
  );

  assert.throws(() => createApplication(
    { ...pendingBindings(), paymentWebhook: { path: '/api/webhooks/built_in', receive: async () => ({ status: 200, data: {} }) } },
    config,
    0,
    { dataMode: 'preview' },
    { storeOperations: [], providerWebhookRoutes: [{ path: '/api/webhooks/built_in', handle: () => ({ status: 200 }) }] },
  ), /starter_store_mount_invalid/u);
});

test('syncOwnedManifestPackages updates only managed @openlup/* dependencies while preserving custom, optional, and peer packages', async t => {
  const { preservedManagedPaths, syncOwnedManifestPackages } = await import(new URL('../starter-upgrade.mjs', import.meta.url).href) as {
    syncOwnedManifestPackages(root: string, toVersion: string): Promise<boolean>;
    preservedManagedPaths(plan: { files: Array<{ path: string; action: string }> }, ownership: { managed: string[]; owned: string[] }): string[];
  };
  const dir = await mkdtemp(join(tmpdir(), 'openlup-owned-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'merchant-store',
    private: true,
    scripts: { dev: 'node dev.mjs', custom: 'echo keep' },
    dependencies: {
      '@openlup/core': '1.11.0',
      '@openlup/platform': '1.11.0',
      '@openlup/custom-adapter': '0.1.0',
      'lucide-react': '^0.460.0',
    },
    devDependencies: {
      tailwindcss: '^4.0.0',
      '@openlup/outbox': '1.11.0',
    },
    optionalDependencies: {
      '@openlup/core': '^1.0.0',
    },
    peerDependencies: {
      '@openlup/platform': '>=1.0.0',
    },
  }, null, 2) + '\n');

  const changed = await syncOwnedManifestPackages(dir, '1.12.0');
  assert.equal(changed, true);
  const updated = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
  assert.equal(updated.dependencies['@openlup/core'], '1.12.0');
  assert.equal(updated.dependencies['@openlup/platform'], '1.12.0');
  assert.equal(updated.dependencies['@openlup/custom-adapter'], '0.1.0');
  assert.equal(updated.dependencies['lucide-react'], '^0.460.0');
  assert.equal(updated.devDependencies.tailwindcss, '^4.0.0');
  assert.equal(updated.devDependencies['@openlup/outbox'], '1.12.0');
  assert.equal(updated.optionalDependencies['@openlup/core'], '^1.0.0');
  assert.equal(updated.peerDependencies['@openlup/platform'], '>=1.0.0');
  assert.deepEqual(updated.scripts, { dev: 'node dev.mjs', custom: 'echo keep' });

  assert.deepEqual(
    preservedManagedPaths(
      {
        files: [
          { path: '_managed/host/server.ts', action: 'preserved' },
          { path: 'owned/copy.ts', action: 'preserved' },
          { path: 'AGENTS.md', action: 'preserved' },
          { path: '_managed/shared/api.ts', action: 'replace' },
        ],
      },
      { managed: ['_managed/host/server.ts', '_managed/shared/api.ts'], owned: ['owned/copy.ts'] },
    ),
    ['_managed/host/server.ts'],
  );
});
