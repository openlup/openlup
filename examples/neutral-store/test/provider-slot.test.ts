import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createInMemoryEmailTransport } from '@openlup/platform/communications';
import { pathToFileURL } from 'node:url';
import { pendingBindings } from '../host/bindings.ts';
import { readHostPolicy } from '../host/content-policy.ts';
import { buildContentSecurityPolicy, createApplication } from '../host/server.ts';
import { loadStoreMount, resolveStoreMountInput, type ProviderWebhookRoute } from '../host/store-operations.ts';
import { selectConfiguration } from '../owned/store.config.ts';
import { readStarterDiagnostic, starterDiagnosticCode } from '../shared/refusals.ts';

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

test('storeJobs optional mount serves authenticated /api/cron routes, refuses invalid mounts, and exposes createJobsInput()', async t => {
  const { createStarterStoreJobs, createJobsInput } = await import(new URL('../host/store-jobs.ts', import.meta.url).href) as typeof import('../host/store-jobs.ts');

  // 1. Omitted storeJobs leaves /api/cron/* inactive (GET -> 404 starter_route_unknown, POST -> 403 CSRF)
  const unmountedServer = createApplication(pendingBindings(), config, 0, { dataMode: 'preview' }, { storeOperations: [] }).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((done, fail) => unmountedServer.close(err => (err ? fail(err) : done()))));
  await once(unmountedServer, 'listening');
  const unmountedAddr = unmountedServer.address();
  assert.ok(unmountedAddr && typeof unmountedAddr !== 'string');
  const unmountedGet = await fetch(`http://127.0.0.1:${unmountedAddr.port}/api/cron/outbox-dispatch`, {
    method: 'GET',
    headers: { authorization: 'Bearer test-cron-secret' },
  });
  assert.equal(unmountedGet.status, 404);
  const unmountedPost = await fetch(`http://127.0.0.1:${unmountedAddr.port}/api/cron/outbox-dispatch`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-cron-secret' },
  });
  assert.equal(unmountedPost.status, 403);

  // 2. Invalid storeJobs mount is rejected with starter_store_mount_invalid
  assert.throws(() => resolveStoreMountInput({
    storeOperations: [],
    storeJobs: { notAComposition: true },
  }), error => starterDiagnosticCode(error) === 'starter_store_mount_invalid');

  // 3. Direct composition and options mount both wire /api/cron/* with CRON_SECRET auth + lease handling
  let leaseAcquired = true;
  let ranCount = 0;
  const composed = createStarterStoreJobs({
    storeId: 'slot-cron-store',
    profile: 'native',
    buildId: 'slot-build-1',
    outboxDispatch: {
      requiredEffects: ['email'],
      runDispatch: async () => {
        ranCount += 1;
        return { checked: 1, updated: 1 };
      },
    },
    customJobs: [{
      definitionId: 'custom-digest',
      scope: 'notifications',
      owner: 'store',
      editability: 'editable',
      sourcePointer: 'owned/host-mount.ts#customDigest',
      schedule: { kind: 'cadence_seconds', seconds: 300 },
      fencing: 'outer_lease',
      lease: { seconds: 120 },
      run: async () => ({ checked: 2, updated: 2, failures: 0, skipped: false }),
    }],
  });

  const directMount = resolveStoreMountInput({ storeOperations: [], storeJobs: composed });
  assert.ok(directMount.storeJobs);

  const server = createApplication(
    pendingBindings(),
    config,
    0,
    { dataMode: 'preview' },
    {
      storeOperations: [],
      storeJobs: {
        composition: composed,
        cronSecretEnv: () => ({ CRON_SECRET: 'starter-secret-123' }),
        lease: {
          async claimJobRun(jobId: string) {
            if (!leaseAcquired) return { acquired: false as const, reason: 'lease_held' };
            return { acquired: true as const, runId: `run-${jobId}` };
          },
          async finishJobRun() {},
        },
      },
    },
  ).listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((done, fail) => server.close(err => (err ? fail(err) : done()))));
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const unauthRes = await fetch(`${baseUrl}/api/cron/custom-digest`, { method: 'POST' });
  assert.equal(unauthRes.status, 401);

  const wrongRes = await fetch(`${baseUrl}/api/cron/custom-digest`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong-secret' },
  });
  assert.equal(wrongRes.status, 401);

  const okRes = await fetch(`${baseUrl}/api/cron/outbox-dispatch`, {
    method: 'POST',
    headers: { authorization: 'Bearer starter-secret-123' },
  });
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true, result: { checked: 1, updated: 1, failures: 0, skipped: false } });
  assert.equal(ranCount, 1);

  leaseAcquired = false;
  const busyRes = await fetch(`${baseUrl}/api/cron/custom-digest`, {
    method: 'POST',
    headers: { authorization: 'Bearer starter-secret-123' },
  });
  assert.equal(busyRes.status, 200);
  assert.deepEqual(await busyRes.json(), { ok: true, skipped: true, reason: 'lease_held' });

  const input = await createJobsInput(async () => ({
    storeOperations: [],
    storeJobs: {
      composition: composed,
      runnerMode: 'http-cron',
      runtimeIdentityStatus: 'matched',
    },
  }));
  assert.equal(input.composition.projection.storeId, 'slot-cron-store');
  assert.equal(input.runnerMode, 'http-cron');
});

test('a provider on a seam this host never calls stops startup and names the seam', async () => {
  const { composeNativeBindings } = await import('../host/native-composition.ts');
  const unreachable = 'postgresql://starter_runtime@127.0.0.1:1/unused';
  const invoice = async () => { throw new Error('must not run'); };
  for (const [seam, option, file, effect, options] of [
    ['fulfillment', 'fulfillmentAdapters', 'owned/fulfillment-adapter.ts', 'no shipment would reach the provider',
      { fulfillmentAdapters: [{ capabilities: { providerRef: 'fixture-carrier', role: 'warehouse', operations: {} } }] }],
    ['email', 'emailTransport', 'owned/email-transport.ts', 'no order or account email would reach the provider',
      { emailTransport: createInMemoryEmailTransport() }],
    ['invoicing', 'invoiceProvider', 'owned/invoice-provider.ts', 'no invoice would reach the provider',
      { invoiceProvider: { issue: invoice, correct: invoice, void: invoice, read: invoice } }],
  ] as const) {
    await assert.rejects(composeNativeBindings(unreachable, undefined as never, config, undefined, undefined, options as never), error => {
      const diagnostic = readStarterDiagnostic(error);
      assert.equal(diagnostic?.code, 'starter_provider_seam_unused');
      assert.equal(diagnostic?.guidance?.path, 'owned/host-mount.ts');
      // Every startup surface prints this fix, so it carries the seam, the mount option, the file and the effect.
      assert.ok(diagnostic?.guidance?.fix.startsWith(`Remove the ${seam} provider from providerBindings.${option} and ${file}: `
        + `the starter host does not call this seam yet, so ${effect}.`), diagnostic?.guidance?.fix);
      return true;
    });
  }
});
