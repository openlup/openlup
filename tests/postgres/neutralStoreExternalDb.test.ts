import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createPlatformPostgresMigrationRunner } from '@openlup/platform/migrations';
import { smallestCart } from '../../examples/neutral-store/shared/offer.ts';
import { demonstrationMarker, installExternalPostgres } from '../../examples/neutral-store/installation/install.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createApplication } from '../../examples/neutral-store/host/server.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import { closePostgres, dockerAvailable, postgresSetupTimeoutMs, postgresTeardownTimeoutMs, runPostgresContainer,
  waitForPostgresTcpReady, type PostgresContainer } from '../helpers/postgresContainer.js';

const execFileAsync = promisify(execFile);
const starterRoot = fileURLToPath(new URL('../../examples/neutral-store/', import.meta.url));
const password = 'synthetic-external-pg16-pw';
const groupRoles = ['anon', 'authenticated', 'service_role', 'platform_acquisition_owner', 'platform_acquisition_runtime', 'openlup_retained_import_owner'] as const;

let container: PostgresContainer | undefined;
let admin: Pool;
const tempDirs: string[] = [];

const dbUrlFor = (role: string, database: string, query = '') => {
  const url = new URL(container!.connectionString);
  url.username = role;
  url.password = password;
  url.pathname = `/${database}`;
  if (query) url.search = query;
  return url.toString();
};

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((done, fail) => probe.close(err => err ? fail(err) : done()));
  return port;
}

function rawHttp(port: number, method: string, path: string, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolveReq, rejectReq) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        ...headers,
        ...(body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) }),
      },
      timeout: 15_000,
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolveReq({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', rejectReq);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    req.end(body);
  });
}

async function startPortableHost(envVars: Record<string, string>) {
  const port = await freePort();
  const child = spawn(process.execPath, ['--experimental-strip-types', 'host/server.ts'], {
    cwd: starterRoot,
    env: { PATH: env.PATH ?? '', ...envVars, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const deadline = Date.now() + 20_000;
  let ready = false;
  while (Date.now() < deadline && child.exitCode === null) {
    if (stdout.includes(`Neutral store local candidate: http://127.0.0.1:${port}`)) {
      ready = true;
      break;
    }
    await new Promise(done => setTimeout(done, 100));
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`Portable host did not listen (exit=${child.exitCode}): stdout=${stdout} stderr=${stderr}`);
  }
  return {
    port,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await Promise.race([once(child, 'exit'), new Promise(done => setTimeout(done, 5_000))]);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      }
    },
  };
}

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('External PG16 suite requires Docker PostgreSQL');
  container = await runPostgresContainer({ name: `starter-ext-pg16-${process.pid}`, password });
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('External PG16 container unavailable');
  admin = new Pool({ connectionString: container.connectionString });
}, postgresSetupTimeoutMs);

afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
  await closePostgres(container, admin ? [admin] : []);
}, postgresTeardownTimeoutMs);

it('installs qualified-admin installer-managed on empty PG16, refuses misdirected DBs pre-write, boots portable host across restart, and supports operator-provisioned', async () => {
  const configList = Object.values(configurations);
  const primaryConfig = structuredClone(configList[0]!);
  const secondaryConfig = structuredClone(configList[1]!);
  const dataDir = await mkdtemp(join(tmpdir(), 'openlup-ext-data-'));
  tempDirs.push(dataDir);

  // 1. Provision non-superuser qualified-admin (installer-managed) roles with non-demo names.
  await admin.query(`CREATE ROLE ext_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE ext_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE ext_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query('CREATE DATABASE ext_store_managed OWNER ext_migrator');
  await admin.query('CREATE DATABASE ext_foreign_nonempty OWNER ext_migrator');
  await admin.query('CREATE DATABASE ext_foreign_objects OWNER ext_migrator');

  // 2. Pre-write refusals: (a) non-empty foreign table, (b) foreign non-relation schema/function, (c) ?options= query param.
  const foreignPool = new Pool({ connectionString: dbUrlFor('ext_migrator', 'ext_foreign_nonempty') });
  try {
    await foreignPool.query('CREATE TABLE public.unrelated_app (id integer primary key)');
    await expect(installExternalPostgres(primaryConfig, {
      databaseUrl: dbUrlFor('ext_migrator', 'ext_foreign_nonempty'),
      roleMode: 'installer-managed',
      runtimeLogin: 'ext_runtime',
      restoreLogin: 'ext_restore',
      dataDir,
    })).rejects.toMatchObject({ code: 'starter_external_database_not_empty' });
    const foreignCheck = (await foreignPool.query(`SELECT
      pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
      pg_catalog.to_regclass('public.platform_schema_migrations') AS ledger,
      pg_catalog.to_regclass('public.unrelated_app') IS NOT NULL AS preserved
      FROM pg_catalog.pg_database d WHERE d.datname = current_database()`)).rows[0];
    expect(foreignCheck).toEqual({ marker: null, ledger: null, preserved: true });
  } finally {
    await foreignPool.end();
  }

  const foreignObjPool = new Pool({ connectionString: dbUrlFor('ext_migrator', 'ext_foreign_objects') });
  try {
    await foreignObjPool.query('CREATE SCHEMA unrelated_schema');
    await foreignObjPool.query('CREATE FUNCTION public.unrelated_fn() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$');
    await expect(installExternalPostgres(primaryConfig, {
      databaseUrl: dbUrlFor('ext_migrator', 'ext_foreign_objects'),
      roleMode: 'installer-managed',
      runtimeLogin: 'ext_runtime',
      restoreLogin: 'ext_restore',
      dataDir,
    })).rejects.toMatchObject({ code: 'starter_external_database_not_empty' });
    const objCheck = (await foreignObjPool.query(`SELECT
      pg_catalog.shobj_description(d.oid, 'pg_database') AS marker,
      pg_catalog.to_regclass('public.platform_schema_migrations') AS ledger
      FROM pg_catalog.pg_database d WHERE d.datname = current_database()`)).rows[0];
    expect(objCheck).toEqual({ marker: null, ledger: null });
  } finally {
    await foreignObjPool.end();
  }

  // ?options= startup parameter refuses BEFORE connecting or writing any database comment.
  await expect(installExternalPostgres(primaryConfig, {
    databaseUrl: dbUrlFor('ext_migrator', 'ext_store_managed', '?options=-c%20search_path=public'),
    roleMode: 'installer-managed',
    runtimeLogin: 'ext_runtime',
    restoreLogin: 'ext_restore',
    dataDir,
  })).rejects.toMatchObject({ code: 'starter_external_database_url_invalid' });
  const preCommentCheck = (await admin.query(`SELECT pg_catalog.shobj_description(oid, 'pg_database') AS marker
    FROM pg_catalog.pg_database WHERE datname = 'ext_store_managed'`)).rows[0];
  expect(preCommentCheck).toEqual({ marker: null });

  // 3. Fresh installer-managed install via CLI `./lifecycle install` (with empty OPENLUP_INSTALL_ROLE_MODE fallback) + idempotent re-run.
  const migratorUrl = dbUrlFor('ext_migrator', 'ext_store_managed');
  const firstRun = await execFileAsync(process.execPath, [
    'lifecycle.mjs', 'install', '--json',
    '--configuration', primaryConfig.id,
    '--database-url', migratorUrl,
    '--runtime-login', 'ext_runtime',
    '--restore-login', 'ext_restore',
    '--data-dir', dataDir,
  ], { cwd: starterRoot, env: { PATH: env.PATH ?? '', OPENLUP_INSTALL_ROLE_MODE: '' } });
  expect(JSON.parse(firstRun.stdout)).toMatchObject({ state: 'satisfied', exitCode: 0, configuration: primaryConfig.id, findings: [] });

  let secondProgress = '';
  const captureProgress = { write(chunk: string) { secondProgress += chunk; return true; } } as unknown as NodeJS.WritableStream;
  await installExternalPostgres(primaryConfig, {
    databaseUrl: migratorUrl,
    roleMode: 'installer-managed',
    runtimeLogin: 'ext_runtime',
    restoreLogin: 'ext_restore',
    dataDir,
    progress: captureProgress,
  });
  expect(secondProgress).toContain('"newlyApplied":0');

  // 4. Pre-write refusal on already-installed different store (demo config & test_store mode).
  await expect(installExternalPostgres(secondaryConfig, {
    databaseUrl: migratorUrl,
    roleMode: 'installer-managed',
    runtimeLogin: 'ext_runtime',
    restoreLogin: 'ext_restore',
    dataDir,
  })).rejects.toMatchObject({ code: 'starter_other_store_installed' });

  const testStoreConfig = { ...structuredClone(primaryConfig), mode: 'test_store' as const };
  testStoreConfig.features.acquisition = false;
  delete (testStoreConfig.legal as Record<string, unknown>).demoOnly;
  await expect(installExternalPostgres(testStoreConfig, {
    databaseUrl: migratorUrl,
    roleMode: 'installer-managed',
    runtimeLogin: 'ext_runtime',
    restoreLogin: 'ext_restore',
    dataDir,
  })).rejects.toMatchObject({ code: 'store_mode_mismatch' });

  // 5. Superuser and DB-owner/CREATEROLE migrator runtime connections are strictly refused even without OPENLUP_RUNTIME_ROLE.
  for (const privilegedUrl of [dbUrlFor('postgres', 'ext_store_managed'), migratorUrl]) {
    await expect(composeNativeBindings(
      privilegedUrl,
      createOriginPolicy({ publicOrigin: 'https://shop.example.test' }, 4319),
      primaryConfig,
    )).rejects.toThrow('starter_runtime_connection_required');
  }

  // 6. Boot live portable host with env vars, verify Host-agnostic /healthz, /api/config Host enforcement,
  //    and OTP + quote secret persistence across a full server restart.
  const runtimeUrl = dbUrlFor('ext_runtime', 'ext_store_managed', '?sslmode=disable');
  const otpSecret = randomBytes(24).toString('hex');
  const oauthSecret = randomBytes(24).toString('hex');
  const quoteSecret = randomBytes(24).toString('hex');
  const portableEnv = {
    DATABASE_URL: runtimeUrl,
    OPENLUP_CONFIGURATION: primaryConfig.id,
    OPENLUP_PUBLIC_ORIGIN: 'https://shop.example.test',
    OPENLUP_TRUSTED_PROXY: 'private-cidr',
    OPENLUP_RUNTIME_ROLE: 'ext_runtime',
    OPENLUP_OTP_SECRET: otpSecret,
    OPENLUP_OAUTH_COOKIE_SECRET: oauthSecret,
    OPENLUP_QUOTE_ACCEPTANCE_KEY: quoteSecret,
    OPENLUP_DATA_DIR: dataDir,
    OPENLUP_INITIAL_ADMIN_EMAIL: 'admin@example.test',
  };
  const host1 = await startPortableHost(portableEnv);
  let otpCode = '';
  let quoteAcceptance = '';
  let quoteExpectedTotal: unknown;
  let quoteRenewalNotice: Record<string, unknown> | undefined;
  try {
    const health = await rawHttp(host1.port, 'GET', '/healthz', { Host: 'internal.paas.local' });
    expect(health.status).toBe(200);
    expect(health.body).toBe('{"ok":true}');

    const headHealth = await rawHttp(host1.port, 'HEAD', '/healthz', { Host: 'internal.paas.local' });
    expect(headHealth.status).toBe(200);
    expect(headHealth.body).toBe('');

    const badConfigHost = await rawHttp(host1.port, 'GET', '/api/config', { Host: 'internal.paas.local' });
    expect(badConfigHost.status).toBe(403);
    expect(JSON.parse(badConfigHost.body)).toMatchObject({ ok: false, code: 'starter_local_host_required' });

    const goodConfig = await rawHttp(host1.port, 'GET', '/api/config', { Host: 'shop.example.test' });
    expect(goodConfig.status).toBe(200);
    expect(JSON.parse(goodConfig.body).config.publicOrigin).toBe('https://shop.example.test');

    // Request an operator OTP code before restart (persisted to OPENLUP_DATA_DIR/captured-messages).
    const otpReq = await rawHttp(host1.port, 'POST', '/api/auth/operator/otp/request', {
      Host: 'shop.example.test',
      Origin: 'https://shop.example.test',
      'X-Starter-Request': '1',
      'Content-Type': 'application/json',
    }, JSON.stringify({ email: 'admin@example.test' }));
    expect(otpReq.status).toBe(202);
    const captured = await readFile(resolve(dataDir, 'captured-messages/identity.jsonl'), 'utf8');
    const lines = captured.trim().split('\n').map(line => JSON.parse(line) as { email?: string; code?: string });
    otpCode = lines.filter(row => row.email === 'admin@example.test' && row.code).at(-1)?.code ?? '';
    expect(otpCode).toMatch(/^\d{6}$/u);

    // Issue a signed quote acceptance token before restart (subscription mode triggers promotion quote acceptance).
    const product = primaryConfig.offer.products[0]!;
    const cartEstimate = smallestCart(primaryConfig, product, 'subscription');
    expect(cartEstimate.ok).toBe(true);
    const subscriptionCart = cartEstimate.ok ? cartEstimate.cart : undefined;
    const sharedBuyerFields = {
      locale: primaryConfig.market.locales[0]!,
      configuration: primaryConfig.id,
      country: primaryConfig.market.country,
      termsRevision: primaryConfig.legal.revision,
      email: 'buyer@example.test',
      firstName: 'Test',
      lastName: 'Buyer',
      phone: '00000',
      line1: '100 Main St',
      city: 'Warsaw',
      postalCode: '00-001',
      cart: subscriptionCart,
      acquisitionCapability: 'subscription-acquisition.v1',
    };
    const quoteRes = await rawHttp(host1.port, 'POST', '/api/actions/offer.validate', {
      Host: 'shop.example.test',
      Origin: 'https://shop.example.test',
      'X-Starter-Request': '1',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'ext-pg16-quote-validate-0001',
    }, JSON.stringify(sharedBuyerFields));
    expect(quoteRes.status, quoteRes.body).toBe(200);
    const quotePayload = JSON.parse(quoteRes.body);
    expect(quotePayload.ok).toBe(true);
    quoteAcceptance = quotePayload.value?.quoteAcceptance ?? '';
    quoteExpectedTotal = quotePayload.value?.expectedTotal;
    quoteRenewalNotice = quotePayload.value?.renewalNotice;
    expect(typeof quoteAcceptance).toBe('string');
    expect(quoteAcceptance.length).toBeGreaterThan(20);
    expect(quoteExpectedTotal).toBeDefined();
  } finally {
    await host1.stop();
  }

  // Restart a fresh host process with the same persisted secrets and verify OTP + quote acceptance continuity.
  const host2 = await startPortableHost(portableEnv);
  try {
    const verifyRes = await rawHttp(host2.port, 'POST', '/api/auth/operator/otp/verify', {
      Host: 'shop.example.test',
      Origin: 'https://shop.example.test',
      'X-Starter-Request': '1',
      'Content-Type': 'application/json',
    }, JSON.stringify({ email: 'admin@example.test', code: otpCode }));
    expect(verifyRes.status, verifyRes.body).toBe(200);
    expect(JSON.parse(verifyRes.body)).toMatchObject({ ok: true });
    const setCookies = [verifyRes.headers['set-cookie']].flat().filter(Boolean).join('; ');
    expect(setCookies).toContain('starter_session=');

    // Submit checkout.create on the restarted host using the quoteAcceptance token issued BEFORE restart.
    const product = primaryConfig.offer.products[0]!;
    const cartEstimate = smallestCart(primaryConfig, product, 'subscription');
    const subscriptionCart = cartEstimate.ok ? cartEstimate.cart : undefined;
    const checkoutBody = {
      locale: primaryConfig.market.locales[0]!,
      configuration: primaryConfig.id,
      country: primaryConfig.market.country,
      termsAccepted: true,
      termsRevision: primaryConfig.legal.revision,
      email: 'buyer@example.test',
      firstName: 'Test',
      lastName: 'Buyer',
      phone: '00000',
      line1: '100 Main St',
      city: 'Warsaw',
      postalCode: '00-001',
      cart: subscriptionCart,
      acquisitionCapability: 'subscription-acquisition.v1',
      quoteAcceptance,
      expectedTotal: quoteExpectedTotal,
      ...(typeof quoteRenewalNotice?.disclosureVersion === 'string' && typeof quoteRenewalNotice?.renderedDisclosure === 'string'
        ? { disclosureVersion: quoteRenewalNotice.disclosureVersion, renderedDisclosure: quoteRenewalNotice.renderedDisclosure }
        : {}),
    };
    const checkoutRes = await rawHttp(host2.port, 'POST', '/api/actions/checkout.create', {
      Host: 'shop.example.test',
      Origin: 'https://shop.example.test',
      'X-Starter-Request': '1',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'ext-pg16-checkout-after-restart-01',
    }, JSON.stringify(checkoutBody));
    expect(checkoutRes.status, checkoutRes.body).toBe(200);
    expect(JSON.parse(checkoutRes.body)).toMatchObject({ ok: true });

    // Negative control: tampered quoteAcceptance token is refused after restart.
    const tamperedRes = await rawHttp(host2.port, 'POST', '/api/actions/checkout.create', {
      Host: 'shop.example.test',
      Origin: 'https://shop.example.test',
      'X-Starter-Request': '1',
      'Content-Type': 'application/json',
      'Idempotency-Key': 'ext-pg16-checkout-tampered-0001',
    }, JSON.stringify({ ...checkoutBody, quoteAcceptance: `${quoteAcceptance.slice(0, -4)}0000` }));
    expect(tamperedRes.status).toBe(409);
    expect(JSON.parse(tamperedRes.body)).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
  } finally {
    await host2.stop();
  }

  // 7. Reset cluster roles on the SAME PG16 container and verify qualified-admin operator-provisioned install.
  await admin.query('DROP DATABASE ext_store_managed WITH (FORCE)');
  await admin.query('DROP DATABASE ext_foreign_nonempty WITH (FORCE)');
  await admin.query('DROP DATABASE ext_foreign_objects WITH (FORCE)');
  for (const role of [...groupRoles, 'ext_migrator', 'ext_runtime', 'ext_restore']) {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }
  await admin.query(`CREATE ROLE op_operator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE op_migrator LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE op_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE op_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  const operatorPool = new Pool({ connectionString: dbUrlFor('op_operator', 'postgres') });
  try {
    for (const group of groupRoles) {
      await admin.query(`CREATE ROLE ${group} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
      await admin.query(`GRANT ${group} TO op_operator WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
      await operatorPool.query(`GRANT ${group} TO op_migrator WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY op_operator`);
      if (['anon', 'authenticated', 'service_role', 'platform_acquisition_runtime'].includes(group)) {
        await operatorPool.query(`GRANT ${group} TO op_runtime WITH ADMIN FALSE, INHERIT ${group === 'service_role' ? 'TRUE' : 'FALSE'}, SET TRUE GRANTED BY op_operator`);
      }
    }
  } finally {
    await operatorPool.end();
  }
  await admin.query('CREATE DATABASE ext_store_operator OWNER op_migrator');

  const opDataDir = await mkdtemp(join(tmpdir(), 'openlup-ext-op-data-'));
  tempDirs.push(opDataDir);
  await installExternalPostgres(primaryConfig, {
    databaseUrl: dbUrlFor('op_migrator', 'ext_store_operator'),
    roleMode: 'operator-provisioned',
    runtimeLogin: 'op_runtime',
    restoreLogin: 'op_restore',
    operatorLogin: 'op_operator',
    dataDir: opDataDir,
  });

  const opBindings = await composeNativeBindings(
    dbUrlFor('op_runtime', 'ext_store_operator'),
    createOriginPolicy({ publicOrigin: 'https://shop.example.test' }, 4319),
    primaryConfig,
    { current: quoteSecret },
  );
  try {
    expect(await opBindings.checkHealth?.()).toBe(true);
  } finally {
    await opBindings.close();
  }
}, 120_000);

it('isolates dual external PG16 stores, transfers Store A across DBs with webhook hold fence, refuses misdirected restore into Store B, and resumes cleanly after release', async () => {
  const configList = Object.values(configurations);
  const configA = structuredClone(configList[0]!);
  const configB = structuredClone(configList[1]!);
  const dirA = await mkdtemp(join(tmpdir(), 'openlup-dual-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'openlup-dual-b-'));
  const dirTransfer = await mkdtemp(join(tmpdir(), 'openlup-dual-a-transfer-'));
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-dual-archives-'));
  tempDirs.push(dirA, dirB, dirTransfer, scratch);

  // Ensure operator-provisioned cluster roles exist so this test is self-contained even under `vitest -t`.
  await admin.query('DROP DATABASE IF EXISTS ext_store_operator WITH (FORCE)');
  if (!(await admin.query("SELECT 1 FROM pg_roles WHERE rolname = 'op_operator'")).rows.length) {
    await admin.query(`CREATE ROLE op_operator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    for (const role of ['op_migrator', 'op_runtime', 'op_restore']) {
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
    }
    const initOp = new Pool({ connectionString: dbUrlFor('op_operator', 'postgres') });
    try {
      for (const group of groupRoles) {
        await admin.query(`CREATE ROLE ${group} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS`);
        await admin.query(`GRANT ${group} TO op_operator WITH ADMIN TRUE, INHERIT FALSE, SET FALSE`);
        await initOp.query(`GRANT ${group} TO op_migrator WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY op_operator`);
        if (['anon', 'authenticated', 'service_role', 'platform_acquisition_runtime'].includes(group)) {
          await initOp.query(`GRANT ${group} TO op_runtime WITH ADMIN FALSE, INHERIT ${group === 'service_role' ? 'TRUE' : 'FALSE'}, SET TRUE GRANTED BY op_operator`);
        }
      }
    } finally { await initOp.end(); }
  }
  await admin.query('CREATE DATABASE dual_store_template OWNER op_migrator');
  const templateRunner = createPlatformPostgresMigrationRunner(
    { connectionString: dbUrlFor('op_migrator', 'dual_store_template', '?sslmode=disable') },
    { installation: { generation: 'qualified-admin', roleMode: 'operator-provisioned', bootstrapLogin: 'postgres',
      operatorLogin: 'op_operator', migrationLogin: 'op_migrator', runtimeLogin: 'op_runtime', restoreLogin: 'op_restore' } },
  );
  await templateRunner.apply();
  await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'dual_store_template' AND pid <> pg_backend_pid()");
  await admin.query('CREATE DATABASE dual_store_a TEMPLATE dual_store_template OWNER op_migrator');
  await admin.query('CREATE DATABASE dual_store_b TEMPLATE dual_store_template OWNER op_migrator');
  await admin.query(`COMMENT ON DATABASE dual_store_a IS '${demonstrationMarker}'`);
  await admin.query(`COMMENT ON DATABASE dual_store_b IS '${demonstrationMarker}'`);
  await admin.query('DROP DATABASE dual_store_template WITH (FORCE)');
  await admin.query('CREATE DATABASE dual_store_a_transfer OWNER op_migrator');

  const urlAMigrator = dbUrlFor('op_migrator', 'dual_store_a', '?sslmode=disable');
  const urlBMigrator = dbUrlFor('op_migrator', 'dual_store_b', '?sslmode=disable');
  const urlXMigrator = dbUrlFor('op_migrator', 'dual_store_a_transfer', '?sslmode=disable');

  await installExternalPostgres(configA, {
    databaseUrl: urlAMigrator, roleMode: 'operator-provisioned', operatorLogin: 'op_operator',
    runtimeLogin: 'op_runtime', restoreLogin: 'op_restore', dataDir: dirA,
  });
  await installExternalPostgres(configB, {
    databaseUrl: urlBMigrator, roleMode: 'operator-provisioned', operatorLogin: 'op_operator',
    runtimeLogin: 'op_runtime', restoreLogin: 'op_restore', dataDir: dirB,
  });

  const operatorPool = new Pool({ connectionString: dbUrlFor('op_operator', 'postgres') });
  try {
    for (const [role, dbName] of [['dual_a_runtime', 'dual_store_a'], ['dual_b_runtime', 'dual_store_b'], ['dual_x_runtime', 'dual_store_a_transfer']] as const) {
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
      await admin.query(`REVOKE CONNECT ON DATABASE ${dbName} FROM PUBLIC`);
      await admin.query(`GRANT CONNECT ON DATABASE ${dbName} TO op_migrator, ${role}`);
      for (const group of ['anon', 'authenticated', 'service_role', 'platform_acquisition_runtime'] as const) {
        await operatorPool.query(`GRANT ${group} TO ${role} WITH ADMIN FALSE, INHERIT ${group === 'service_role' ? 'TRUE' : 'FALSE'}, SET TRUE GRANTED BY op_operator`);
      }
    }
  } finally {
    await operatorPool.end();
  }
  const urlARuntime = dbUrlFor('dual_a_runtime', 'dual_store_a', '?sslmode=disable');
  const urlBRuntime = dbUrlFor('dual_b_runtime', 'dual_store_b', '?sslmode=disable');
  const urlXRuntime = dbUrlFor('dual_x_runtime', 'dual_store_a_transfer', '?sslmode=disable');

  // Verify DB-level runtime role isolation: Store A runtime role cannot connect to Store B DB.
  const crossCheck = new Pool({ connectionString: dbUrlFor('dual_a_runtime', 'dual_store_b', '?sslmode=disable') });
  try { await expect(crossCheck.query('SELECT 1')).rejects.toThrow(/permission denied/iu); } finally { await crossCheck.end(); }

  // Add non-secret media plus secret/ephemeral files that backup MUST strictly exclude.
  await mkdir(join(dirA, 'media'), { recursive: true });
  await writeFile(join(dirA, 'media/logo.txt'), 'store-a-media-v1\n');
  await mkdir(join(dirA, 'captured-messages'), { recursive: true });
  await writeFile(join(dirA, 'captured-messages/identity.jsonl'), '{"email":"secret@example.test","code":"999999"}\n');
  await writeFile(join(dirA, 'quote-acceptance-keyring.json'), '{"current":"super-secret-keyring-value"}\n');
  await writeFile(join(dirA, 'scratch.tmp'), 'ephemeral-temp\n');
  await writeFile(join(dirA, 'catalogue-builds/.publication-password'), 'top-secret-pub-pw\n');

  const secretA = randomBytes(24).toString('hex');
  const secretB = randomBytes(24).toString('hex');
  const makeHostEnv = (cfgId: string, origin: string, runtimeUrl: string, runtimeRole: string, dataDir: string, secret: string) => ({
    DATABASE_URL: runtimeUrl,
    OPENLUP_CONFIGURATION: cfgId,
    OPENLUP_PUBLIC_ORIGIN: origin,
    OPENLUP_TRUSTED_PROXY: 'private-cidr',
    OPENLUP_RUNTIME_ROLE: runtimeRole,
    OPENLUP_OTP_SECRET: secret,
    OPENLUP_OAUTH_COOKIE_SECRET: secret,
    OPENLUP_QUOTE_ACCEPTANCE_KEY: secret,
    OPENLUP_DATA_DIR: dataDir,
  });

  const placeOrder = async (port: number, hostHeader: string, cfg: typeof configA, email: string, key: string) => {
    const product = cfg.offer.products[0]!;
    const cartEstimate = smallestCart(cfg, product, 'one_time');
    expect(cartEstimate.ok).toBe(true);
    const body = {
      locale: cfg.market.locales[0]!, configuration: cfg.id, country: cfg.market.country,
      termsRevision: cfg.legal.revision, email, firstName: 'Dual', lastName: 'Buyer',
      phone: '00000', line1: '10 Isolation Way', city: 'Warsaw', postalCode: '00-001',
      cart: cartEstimate.ok ? cartEstimate.cart : undefined,
    };
    const headers = { Host: hostHeader, Origin: `https://${hostHeader}`, 'X-Starter-Request': '1', 'Content-Type': 'application/json' };
    const quoteRes = await rawHttp(port, 'POST', '/api/actions/offer.validate', { ...headers, 'Idempotency-Key': `${key}-q` }, JSON.stringify(body));
    expect(quoteRes.status, quoteRes.body).toBe(200);
    const quoteVal = JSON.parse(quoteRes.body).value;
    const orderRes = await rawHttp(port, 'POST', '/api/actions/checkout.create', { ...headers, 'Idempotency-Key': `${key}-o` },
      JSON.stringify({ ...body, termsAccepted: true, quoteAcceptance: quoteVal.quoteAcceptance, expectedTotal: quoteVal.expectedTotal }));
    expect(orderRes.status, orderRes.body).toBe(200);
    return String(JSON.parse(orderRes.body).value.orderRef);
  };

  // 1. Run Store A and Store B simultaneously; confirm order isolation across distinct DBs/origins/data dirs.
  const hostA = await startPortableHost(makeHostEnv(configA.id, 'https://store-a.example.test', urlARuntime, 'dual_a_runtime', dirA, secretA));
  const hostB = await startPortableHost(makeHostEnv(configB.id, 'https://store-b.example.test', urlBRuntime, 'dual_b_runtime', dirB, secretB));
  let orderA = '', orderB = '';
  try {
    orderA = await placeOrder(hostA.port, 'store-a.example.test', configA, 'buyer-a@example.test', 'dual-store-a-order-01');
    orderB = await placeOrder(hostB.port, 'store-b.example.test', configB, 'buyer-b@example.test', 'dual-store-b-order-01');
    expect(orderA).not.toBe(orderB);
  } finally {
    await hostA.stop();
    await hostB.stop();
  }

  const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
    execFileAsync(process.execPath, ['lifecycle.mjs', ...args], { cwd: starterRoot, env: { PATH: env.PATH ?? '', ...extraEnv } });

  // 2. Verify external `./lifecycle jobs hold|status|release` CLI directly on Store A.
  const holdOut = JSON.parse((await runCli(['jobs', 'hold', '--database-url', urlAMigrator, '--configuration', configA.id, '--fence-webhooks'])).stdout);
  expect(holdOut).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true });
  const statusHeld = JSON.parse((await runCli(['jobs', 'status', '--database-url', urlAMigrator, '--configuration', configA.id])).stdout);
  expect(statusHeld).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true, previousDatabases: 'No source for changes after the backup.' });
  const relOut = JSON.parse((await runCli(['jobs', 'release', holdOut.heldAt, '--database-url', urlAMigrator, '--configuration', configA.id])).stdout);
  expect(relOut).toMatchObject({ released: true });
  expect(JSON.parse((await runCli(['jobs', 'status', '--database-url', urlAMigrator, '--configuration', configA.id])).stdout)).toMatchObject({ held: false });

  // 3. Portable external backup of Store A -> verify manifest, permissions, non-secret media, and zero leaked secrets.
  const archiveA = join(scratch, 'store-a-transfer.tar');
  const backupRun = await runCli(['backup', '--database-url', urlAMigrator, '--data-dir', dirA, '--configuration', configA.id, '--out', archiveA]);
  expect(backupRun.stdout.trim()).toBe(archiveA);
  expect((await stat(archiveA)).mode & 0o777).toBe(0o600);
  const manifest = JSON.parse((await execFileAsync('tar', ['-xOf', archiveA, 'manifest.json'])).stdout);
  expect(manifest).toMatchObject({ kind: 'openlup-store-backup', formatVersion: 1, storeId: configA.id, configuration: configA.id });
  const buildEntries = (await execFileAsync('sh', ['-c', `tar -xOf '${archiveA}' catalogue-builds.tar | tar -tf -`])).stdout;
  expect(buildEntries).not.toContain('publication-password');
  const mediaEntries = (await execFileAsync('sh', ['-c', `tar -xOf '${archiveA}' media-data.tar | tar -tf -`])).stdout;
  expect(mediaEntries).toContain('media/logo.txt');
  expect(mediaEntries).not.toMatch(/keyring|captured-messages|\.tmp|password/iu);

  // 4. Misdirected restore of Store A archive into Store B's occupied DB MUST be refused pre-write, leaving Store B untouched.
  for (const cfgId of [configA.id, configB.id]) {
    await expect(runCli(['restore', archiveA, '--database-url', urlBMigrator, '--data-dir', dirB, '--configuration', cfgId]))
      .rejects.toMatchObject({ stderr: expect.stringContaining('starter_restore_other_store') });
  }
  const poolB = new Pool({ connectionString: urlBMigrator });
  try {
    expect((await poolB.query('SELECT id FROM public.commerce_orders')).rows.map(row => row.id)).toEqual([orderB]);
    expect((await poolB.query("SELECT key FROM public.commerce_settings WHERE key='starter_jobs_hold'")).rows).toEqual([]);
  } finally { await poolB.end(); }

  // 5. Corrupted archive MUST be refused pre-write, leaving clean target DB completely empty.
  const corrupted = join(scratch, 'corrupted.tar');
  const rawArchive = Buffer.from(await readFile(archiveA));
  rawArchive[rawArchive.indexOf('PGDMP') + 128]! ^= 0xff;
  await writeFile(corrupted, rawArchive);
  await expect(runCli(['restore', corrupted, '--database-url', urlXMigrator, '--data-dir', dirTransfer, '--configuration', configA.id]))
    .rejects.toMatchObject({ stderr: expect.stringContaining('starter_restore_file_invalid') });
  const poolX = new Pool({ connectionString: urlXMigrator });
  try {
    expect((await poolX.query("SELECT to_regclass('public.platform_schema_migrations') AS ledger, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()")).rows[0])
      .toEqual({ ledger: null, marker: null });
  } finally { await poolX.end(); }

  // 5b. Crafted inner tar with a symlink (valid manifest SHA-256!) MUST be refused pre-write leaving target DB untouched.
  const evilDir = await mkdtemp(join(scratch, 'evil-pack-'));
  await execFileAsync('tar', ['-xf', archiveA, '-C', evilDir]);
  const badBuildsSrc = join(evilDir, 'bad-builds');
  await mkdir(badBuildsSrc, { recursive: true });
  await symlink('/etc/passwd', join(badBuildsSrc, 'escape-link'));
  await execFileAsync('tar', ['-C', badBuildsSrc, '-cf', join(evilDir, 'catalogue-builds.tar'), '.']);
  const evilManifest = JSON.parse(await readFile(join(evilDir, 'manifest.json'), 'utf8'));
  const badBuildsBytes = await readFile(join(evilDir, 'catalogue-builds.tar'));
  evilManifest.files['catalogue-builds.tar'] = { sha256: createHash('sha256').update(badBuildsBytes).digest('hex'), bytes: badBuildsBytes.length };
  await writeFile(join(evilDir, 'manifest.json'), JSON.stringify(evilManifest, null, 2) + '\n');
  const evilArchive = join(scratch, 'evil-symlink.tar');
  await execFileAsync('tar', ['-C', evilDir, '-cf', evilArchive, 'manifest.json', 'database.dump', 'catalogue-builds.tar', ...(Object.hasOwn(evilManifest.files, 'media-data.tar') ? ['media-data.tar'] : [])]);
  await expect(runCli(['restore', evilArchive, '--database-url', urlXMigrator, '--data-dir', dirTransfer, '--configuration', configA.id]))
    .rejects.toMatchObject({ stderr: expect.stringContaining('starter_restore_file_invalid') });
  const poolXAfterEvil = new Pool({ connectionString: urlXMigrator });
  try {
    expect((await poolXAfterEvil.query("SELECT to_regclass('public.platform_schema_migrations') AS ledger, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()")).rows[0])
      .toEqual({ ledger: null, marker: null });
  } finally { await poolXAfterEvil.end(); }

  // 6. Clean cross-DB transfer restore of Store A into Store A' (dual_store_a_transfer) using DATABASE_URL env fallback.
  await runCli(['restore', archiveA, '--data-dir', dirTransfer, '--configuration', configA.id, '--fence-webhooks'], { DATABASE_URL: urlXMigrator });
  expect(await readFile(join(dirTransfer, 'media/logo.txt'), 'utf8')).toBe('store-a-media-v1\n');
  const transferStatus = JSON.parse((await runCli(['jobs', 'status', '--database-url', urlXMigrator, '--configuration', configA.id])).stdout);
  expect(transferStatus).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true });

  // Verify qualified-admin reserved ownership (platform_acquisition_owner & openlup_retained_import_owner) and revoked temp grants!
  const ownerCheckPool = new Pool({ connectionString: urlXMigrator });
  try {
    const owners = (await ownerCheckPool.query(`SELECT
      (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'acquisition_private') AS acq_schema_owner,
      (SELECT pg_get_userbyid(relowner) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='acquisition_private' AND c.relname='cases') AS acq_table_owner,
      (SELECT pg_get_userbyid(proowner) FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND p.proname='client_import_retained_row') AS import_fn_owner,
      (SELECT count(*)::int FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid JOIN pg_roles u ON u.oid=m.member
        WHERE r.rolname IN ('platform_acquisition_owner','openlup_retained_import_owner') AND u.rolname='op_migrator' AND m.grantor=u.oid) AS leftover_self_grants`)).rows[0];
    expect(owners).toEqual({
      acq_schema_owner: 'platform_acquisition_owner',
      acq_table_owner: 'platform_acquisition_owner',
      import_fn_owner: 'openlup_retained_import_owner',
      leftover_self_grants: 0,
    });
  } finally { await ownerCheckPool.end(); }

  // Verify Store A' order transferred AND webhook fence persists across restart with 503 Retry-After: 60 until released.
  const checkWebhookFence = async (expectedStatus: number) => {
    const server = createHttpServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    const transferConfig = { ...configA, publicOrigin: 'https://store-a-transfer.example.test' };
    const bindings = await composeNativeBindings(urlXRuntime, createOriginPolicy(transferConfig, port), transferConfig, { current: secretA });
    server.on('request', createApplication(bindings, transferConfig, port, undefined, {
      storeOperations: [],
      providerWebhookRoutes: [{ path: '/api/webhooks/transfer-check', handle: async () => ({ status: 200, body: { ok: true } }) }],
    }).listeners('request')[0] as Parameters<typeof server.on>[1]);
    try {
      const res = await rawHttp(port, 'POST', '/api/webhooks/transfer-check', { Host: 'store-a-transfer.example.test', 'Content-Type': 'application/json' }, '{}');
      expect(res.status, res.body).toBe(expectedStatus);
      if (expectedStatus === 503) {
        expect(res.headers['retry-after']).toBe('60');
        expect(JSON.parse(res.body)).toEqual({ ok: false, code: 'starter_jobs_held' });
      }
    } finally {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
      await bindings.close();
    }
  };
  await checkWebhookFence(503);
  await checkWebhookFence(503); // Fresh restarted instance stays fenced!

  // 7. Release transfer hold on Store A' and verify normal operations resume while Store B remains untouched.
  const releaseTransfer = JSON.parse((await runCli(['jobs', 'release', transferStatus.heldAt, '--database-url', urlXMigrator, '--configuration', configA.id])).stdout);
  expect(releaseTransfer).toMatchObject({ released: true });
  expect(JSON.parse((await runCli(['jobs', 'status', '--database-url', urlXMigrator, '--configuration', configA.id])).stdout)).toMatchObject({ held: false });
  await checkWebhookFence(200);

  const hostX = await startPortableHost(makeHostEnv(configA.id, 'https://store-a-transfer.example.test', urlXRuntime, 'dual_x_runtime', dirTransfer, secretA));
  try {
    const newOrderX = await placeOrder(hostX.port, 'store-a-transfer.example.test', configA, 'buyer-x@example.test', 'dual-store-x-order-02');
    const checkPoolX = new Pool({ connectionString: urlXMigrator });
    try {
      expect((await checkPoolX.query('SELECT id FROM public.commerce_orders ORDER BY created_at')).rows.map(row => row.id)).toEqual([orderA, newOrderX]);
    } finally { await checkPoolX.end(); }
  } finally { await hostX.stop(); }

  // 8. In-place same-store external restore (targetIsEmpty === false) atomically rolls back newOrderX to [orderA],
  //    preserves reserved owners, and re-fences jobs/webhooks.
  await runCli(['restore', archiveA, '--database-url', urlXMigrator, '--data-dir', dirTransfer, '--configuration', configA.id]);
  const inPlaceStatus = JSON.parse((await runCli(['jobs', 'status', '--database-url', urlXMigrator, '--configuration', configA.id])).stdout);
  expect(inPlaceStatus).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true });
  const inPlacePool = new Pool({ connectionString: urlXMigrator });
  try {
    expect((await inPlacePool.query('SELECT id FROM public.commerce_orders ORDER BY created_at')).rows.map(row => row.id)).toEqual([orderA]);
    expect((await inPlacePool.query("SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE proname='client_import_retained_row'")).rows[0]?.owner)
      .toBe('openlup_retained_import_owner');
  } finally { await inPlacePool.end(); }

  // 8b. Post-restore --runtime-role reconciliation: fresh bare runtime role gets CONNECT + 4 group grants automatically
  //     and boots composeNativeBindings with ZERO manual post-restore SQL; unauthorized restorer fails closed.
  await admin.query(`CREATE ROLE fresh_bare_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await runCli([
    'restore', archiveA, '--database-url', urlXMigrator, '--data-dir', dirTransfer,
    '--configuration', configA.id, '--runtime-role', 'fresh_bare_runtime',
  ]);
  const bareRuntimeBindings = await composeNativeBindings(
    dbUrlFor('fresh_bare_runtime', 'dual_store_a_transfer', '?sslmode=disable'),
    createOriginPolicy({ publicOrigin: 'https://store-a-transfer.example.test' }, 4319),
    configA,
    { current: secretA },
  );
  try {
    expect(await bareRuntimeBindings.checkHealth?.()).toBe(true);
  } finally {
    await bareRuntimeBindings.close();
  }

  // Negative control: restorer lacking ADMIN OPTION on service_role fails closed with starter_restore_runtime_grants_required.
  await admin.query(`CREATE ROLE limited_restorer LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE ungranted_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query('CREATE DATABASE dual_store_limited_restore OWNER limited_restorer');
  await admin.query('REVOKE CONNECT ON DATABASE dual_store_limited_restore FROM PUBLIC');
  await admin.query('GRANT CONNECT ON DATABASE dual_store_limited_restore TO limited_restorer');
  const limitedGrantOp = new Pool({ connectionString: dbUrlFor('op_operator', 'postgres') });
  try {
    for (const ownerGroup of ['platform_acquisition_owner', 'openlup_retained_import_owner'] as const) {
      await limitedGrantOp.query(`GRANT ${ownerGroup} TO limited_restorer WITH ADMIN TRUE, INHERIT FALSE, SET FALSE GRANTED BY op_operator`);
    }
  } finally { await limitedGrantOp.end(); }
  const dirLimited = await mkdtemp(join(tmpdir(), 'openlup-limited-restore-'));
  tempDirs.push(dirLimited);
  await expect(runCli([
    'restore', archiveA,
    '--database-url', dbUrlFor('limited_restorer', 'dual_store_limited_restore', '?sslmode=disable'),
    '--data-dir', dirLimited, '--configuration', configA.id, '--runtime-role', 'ungranted_runtime',
  ])).rejects.toMatchObject({
    stderr: expect.stringMatching(/starter_restore_runtime_grants_required[\s\S]*GRANT "service_role" TO "ungranted_runtime" WITH ADMIN FALSE, INHERIT TRUE, SET TRUE;/u),
  });
  // Data directory swap completes before grant verification so running the printed GRANT SQL makes runtime startable immediately.
  expect(await readFile(join(dirLimited, 'media/logo.txt'), 'utf8')).toBe('store-a-media-v1\n');

  // Negative control 2: incompatible edge from another grantor is NOT mutated with a duplicate edge,
  // emits executable REVOKE ... GRANTED BY + GRANT SQL, and executing that exact SQL converges PG16 cleanly.
  const wrongEdgeOp = new Pool({ connectionString: dbUrlFor('op_operator', 'postgres') });
  try {
    await wrongEdgeOp.query('GRANT anon TO ungranted_runtime WITH ADMIN FALSE, INHERIT TRUE, SET TRUE GRANTED BY op_operator');
  } finally { await wrongEdgeOp.end(); }
  let wrongEdgeStderr = '';
  try {
    await runCli([
      'restore', archiveA, '--database-url', urlXMigrator, '--data-dir', dirTransfer,
      '--configuration', configA.id, '--runtime-role', 'ungranted_runtime',
    ]);
    throw new Error('Expected restore with incompatible anon edge to fail closed');
  } catch (error) {
    wrongEdgeStderr = String((error as { stderr?: string }).stderr ?? '');
  }
  expect(wrongEdgeStderr).toMatch(/starter_restore_runtime_grants_required[\s\S]*REVOKE "anon" FROM "ungranted_runtime" GRANTED BY "op_operator"; GRANT "anon" TO "ungranted_runtime" WITH ADMIN FALSE, INHERIT FALSE, SET TRUE;/u);
  const anonEdges = (await admin.query(`SELECT grantor.rolname AS grantor FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid JOIN pg_catalog.pg_roles u ON u.oid = m.member
    JOIN pg_catalog.pg_roles grantor ON grantor.oid = m.grantor
    WHERE r.rolname = 'anon' AND u.rolname = 'ungranted_runtime'`)).rows;
  expect(anonEdges).toEqual([{ grantor: 'op_operator' }]);

  // Execute the EXACT emitted Fix SQL as superuser against real PG16 and verify 1 exact edge per required group!
  const fixSqlMatch = /^Fix: Run as a superuser or role admin, then verify runtime startup: (.+)$/mu.exec(wrongEdgeStderr);
  expect(fixSqlMatch?.[1]).toBeTruthy();
  await admin.query(fixSqlMatch![1]!);
  const convergedEdges = (await admin.query(`SELECT r.rolname AS group_name, m.admin_option, m.inherit_option, m.set_option
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'ungranted_runtime'
    ORDER BY r.rolname`)).rows;
  expect(convergedEdges).toEqual([
    { group_name: 'anon', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'authenticated', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'platform_acquisition_runtime', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'service_role', admin_option: false, inherit_option: true, set_option: true },
  ]);
  await runCli([
    'restore', archiveA, '--database-url', urlXMigrator, '--data-dir', dirTransfer,
    '--configuration', configA.id, '--runtime-role', 'ungranted_runtime',
  ]);
  const remediatedBindings = await composeNativeBindings(
    dbUrlFor('ungranted_runtime', 'dual_store_a_transfer', '?sslmode=disable'),
    createOriginPolicy({ publicOrigin: 'https://store-a-transfer.example.test' }, 4319),
    configA,
    { current: secretA },
  );
  try {
    expect(await remediatedBindings.checkHealth?.()).toBe(true);
  } finally {
    await remediatedBindings.close();
  }
  await admin.query('DROP DATABASE dual_store_limited_restore WITH (FORCE)');
  await admin.query('REVOKE CONNECT ON DATABASE dual_store_a_transfer FROM fresh_bare_runtime, ungranted_runtime');
  for (const role of ['fresh_bare_runtime', 'ungranted_runtime', 'limited_restorer']) {
    await admin.query(`DROP ROLE ${role}`);
  }

  // 9. Remove per-store test runtime roles and prove the restored DB passes full qualified-admin migration runner status/apply!
  for (const role of ['dual_a_runtime', 'dual_b_runtime', 'dual_x_runtime']) {
    await admin.query(`REVOKE CONNECT ON DATABASE dual_store_a, dual_store_b, dual_store_a_transfer FROM ${role}`);
    await admin.query(`DROP ROLE ${role}`);
  }
  const restoredRunner = createPlatformPostgresMigrationRunner(
    { connectionString: urlXMigrator },
    { installation: { generation: 'qualified-admin', roleMode: 'operator-provisioned', bootstrapLogin: 'postgres',
      operatorLogin: 'op_operator', migrationLogin: 'op_migrator', runtimeLogin: 'op_runtime', restoreLogin: 'op_restore' } },
  );
  expect((await restoredRunner.status()).pending).toEqual([]);
  await installExternalPostgres(configA, {
    databaseUrl: urlXMigrator, roleMode: 'operator-provisioned', operatorLogin: 'op_operator',
    runtimeLogin: 'op_runtime', restoreLogin: 'op_restore', dataDir: dirTransfer,
  });

  // Final isolation check: Store B still has ONLY orderB.
  const finalPoolB = new Pool({ connectionString: urlBMigrator });
  try {
    expect((await finalPoolB.query('SELECT id FROM public.commerce_orders')).rows.map(row => row.id)).toEqual([orderB]);
  } finally { await finalPoolB.end(); }
}, 180_000);

it('installs on simulated Render Managed PG16 with --target render and surfaces qualified-admin refusal codes cleanly', async () => {
  const primaryConfig = structuredClone(Object.values(configurations)[0]!);
  const renderDir = await mkdtemp(join(tmpdir(), 'openlup-render-install-'));
  tempDirs.push(renderDir);

  // Clean prior test databases and roles on the shared PG16 container.
  for (const dbName of ['dual_store_a', 'dual_store_b', 'dual_store_a_transfer', 'ext_store_operator']) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  }
  for (const role of [...groupRoles, 'op_operator', 'op_migrator', 'op_runtime', 'op_restore']) {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }

  // Provision simulated Render Managed PG16 stock roles + non-superuser bootstrap role.
  await admin.query(`
    CREATE ROLE primaryuser NOLOGIN REPLICATION;
    CREATE ROLE datadog NOLOGIN;
    GRANT pg_monitor TO datadog;
    CREATE ROLE render_mgmt NOLOGIN;
    CREATE ROLE render_conn NOLOGIN;
    CREATE ROLE render_bootstrap LOGIN INHERIT NOSUPERUSER CREATEROLE CREATEDB
      NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
  `);
  await admin.query('CREATE DATABASE render_starter_db OWNER render_bootstrap');
  const rootRenderDb = new Pool({ connectionString: dbUrlFor('postgres', 'render_starter_db') });
  try {
    await rootRenderDb.query(`
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO render_bootstrap;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON SEQUENCES TO render_bootstrap;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON FUNCTIONS TO render_bootstrap;
      ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TYPES TO render_bootstrap;
    `);
  } finally { await rootRenderDb.end(); }

  const bootstrapPool = new Pool({ connectionString: dbUrlFor('render_bootstrap', 'render_starter_db') });
  try {
    await bootstrapPool.query(`
      CREATE ROLE render_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
      CREATE ROLE render_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
      CREATE ROLE render_restore_provisioner NOLOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS;
      GRANT render_restore_provisioner TO CURRENT_USER WITH SET TRUE;
      SET ROLE render_restore_provisioner;
      CREATE ROLE render_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}';
      RESET ROLE;
      REVOKE render_restore_provisioner FROM CURRENT_USER GRANTED BY CURRENT_USER;
      DROP ROLE render_restore_provisioner;
      GRANT render_migrator TO CURRENT_USER WITH SET TRUE;
      ALTER DATABASE render_starter_db OWNER TO render_migrator;
      REVOKE render_migrator FROM CURRENT_USER GRANTED BY CURRENT_USER;
    `);
  } finally { await bootstrapPool.end(); }

  const renderMigratorUrl = dbUrlFor('render_migrator', 'render_starter_db', '?sslmode=disable');

  // 1. Without --target render, CLI surfaces the exact qualified-admin refusal code in --json (never leaking DB URL/password).
  let failedStdout = '';
  try {
    await execFileAsync(process.execPath, [
      'lifecycle.mjs', 'install', '--json',
      '--configuration', primaryConfig.id,
      '--database-url', renderMigratorUrl,
      '--runtime-login', 'render_runtime',
      '--restore-login', 'render_restore',
      '--data-dir', renderDir,
    ], { cwd: starterRoot, env: { PATH: env.PATH ?? '' } });
    throw new Error('Expected install without --target render to fail');
  } catch (error) {
    failedStdout = String((error as { stdout?: string }).stdout ?? '');
  }
  const refusedReport = JSON.parse(failedStdout) as {
    state: string; exitCode: number; findings: Array<{ code: string; observed: string; fix: string }>;
  };
  expect(refusedReport.state).toBe('violated');
  expect(refusedReport.exitCode).toBe(2);
  expect(refusedReport.findings[0]?.code).toBe('starter_installation_failed');
  expect(refusedReport.findings[0]?.observed).toContain('(canonical_default_privileges_required)');
  expect(refusedReport.findings[0]?.fix).toContain('--target render');
  expect(failedStdout).not.toContain(password);

  // 2. With --target render + --bootstrap-login render_bootstrap, install succeeds cleanly and runtime boots.
  const renderInstall = await execFileAsync(process.execPath, [
    'lifecycle.mjs', 'install', '--json',
    '--configuration', primaryConfig.id,
    '--target', 'render',
    '--bootstrap-login', 'render_bootstrap',
    '--database-url', renderMigratorUrl,
    '--runtime-login', 'render_runtime',
    '--restore-login', 'render_restore',
    '--data-dir', renderDir,
  ], { cwd: starterRoot, env: { PATH: env.PATH ?? '' } });
  expect(JSON.parse(renderInstall.stdout)).toMatchObject({ state: 'satisfied', exitCode: 0, configuration: primaryConfig.id, findings: [] });

  const renderBindings = await composeNativeBindings(
    dbUrlFor('render_runtime', 'render_starter_db', '?sslmode=disable'),
    createOriginPolicy({ publicOrigin: 'https://render-store.example.test' }, 4319),
    primaryConfig,
    { current: randomBytes(24).toString('hex') },
  );
  try {
    expect(await renderBindings.checkHealth?.()).toBe(true);
  } finally {
    await renderBindings.close();
  }
}, 120_000);

it('restores onto a genuinely fresh PG16 cluster without pre-existing group roles, fails closed without CREATEROLE, and completes a live purchase as the restored runtime role', async () => {
  const configA = structuredClone(Object.values(configurations)[0]!);
  const srcDir = await mkdtemp(join(tmpdir(), 'openlup-fresh-src-'));
  const negDir = await mkdtemp(join(tmpdir(), 'openlup-fresh-neg-'));
  const targetDir = await mkdtemp(join(tmpdir(), 'openlup-fresh-target-'));
  const scratch = await mkdtemp(join(tmpdir(), 'openlup-fresh-archives-'));
  tempDirs.push(srcDir, negDir, targetDir, scratch);

  const runCli = (args: string[], extraEnv: Record<string, string> = {}) =>
    execFileAsync(process.execPath, ['lifecycle.mjs', ...args], { cwd: starterRoot, env: { PATH: env.PATH ?? '', ...extraEnv } });

  // 1. Clean all prior databases and roles, install a source store, and create a portable backup archive.
  for (const dbName of ['render_starter_db', 'dual_store_a', 'dual_store_b', 'dual_store_a_transfer', 'ext_store_operator',
    'fresh_src_db', 'fresh_target_db', 'fresh_nocreaterole_db']) {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  }
  for (const role of [...groupRoles, 'render_migrator', 'render_runtime', 'render_restore', 'render_bootstrap',
    'primaryuser', 'datadog', 'render_mgmt', 'render_conn', 'op_operator', 'op_migrator', 'op_runtime', 'op_restore',
    'fresh_src_migrator', 'fresh_src_runtime', 'fresh_src_restore', 'fresh_migrator', 'fresh_target_runtime',
    'fresh_nocreaterole', 'fresh_nocreaterole_runtime']) {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
  }

  await admin.query(`CREATE ROLE fresh_src_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE fresh_src_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE fresh_src_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query('CREATE DATABASE fresh_src_db OWNER fresh_src_migrator');

  const srcMigratorUrl = dbUrlFor('fresh_src_migrator', 'fresh_src_db', '?sslmode=disable');
  await installExternalPostgres(configA, {
    databaseUrl: srcMigratorUrl, roleMode: 'installer-managed',
    runtimeLogin: 'fresh_src_runtime', restoreLogin: 'fresh_src_restore', dataDir: srcDir,
  });
  const archive = join(scratch, 'fresh-cluster-source.tar');
  await runCli(['backup', '--database-url', srcMigratorUrl, '--data-dir', srcDir, '--configuration', configA.id, '--out', archive]);

  // 2. Simulate a genuinely fresh target PG16 cluster: drop source DB and ALL 6 NOLOGIN group roles!
  await admin.query('DROP DATABASE fresh_src_db WITH (FORCE)');
  for (const role of [...groupRoles, 'fresh_src_migrator', 'fresh_src_runtime', 'fresh_src_restore']) {
    await admin.query(`DROP ROLE ${role}`);
  }
  expect((await admin.query('SELECT count(*)::int AS count FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])', [groupRoles])).rows[0]?.count).toBe(0);

  await admin.query(`CREATE ROLE fresh_nocreaterole LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE fresh_nocreaterole_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE fresh_migrator LOGIN NOINHERIT NOSUPERUSER CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query(`CREATE ROLE fresh_target_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await admin.query('CREATE DATABASE fresh_nocreaterole_db OWNER fresh_nocreaterole');
  await admin.query('REVOKE CONNECT ON DATABASE fresh_nocreaterole_db FROM PUBLIC');
  await admin.query('GRANT CONNECT ON DATABASE fresh_nocreaterole_db TO fresh_nocreaterole');
  await admin.query('CREATE DATABASE fresh_target_db OWNER fresh_migrator');
  await admin.query('REVOKE CONNECT ON DATABASE fresh_target_db FROM PUBLIC');
  await admin.query('GRANT CONNECT ON DATABASE fresh_target_db TO fresh_migrator');

  // 3. Negative control: non-CREATEROLE login fails closed pre-write with starter_restore_cluster_roles_required,
  //    and executing its EXACT emitted Fix SQL as superuser makes the retry succeed cleanly!
  const nocreateroleUrl = dbUrlFor('fresh_nocreaterole', 'fresh_nocreaterole_db', '?sslmode=disable');
  let nocreateroleStderr = '';
  try {
    await runCli([
      'restore', archive,
      '--database-url', nocreateroleUrl,
      '--data-dir', negDir, '--configuration', configA.id,
      '--runtime-role', 'fresh_nocreaterole_runtime', '--fence-webhooks',
    ]);
    throw new Error('Expected non-CREATEROLE fresh restore to fail closed');
  } catch (error) {
    nocreateroleStderr = String((error as { stderr?: string }).stderr ?? '');
  }
  expect(nocreateroleStderr).toMatch(/starter_restore_cluster_roles_required[\s\S]*CREATE ROLE "anon" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS; GRANT "anon" TO "fresh_nocreaterole" WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;/u);
  const negPool = new Pool({ connectionString: nocreateroleUrl });
  try {
    expect((await negPool.query("SELECT to_regclass('public.platform_schema_migrations') AS ledger, shobj_description(oid, 'pg_database') AS marker FROM pg_database WHERE datname = current_database()")).rows[0])
      .toEqual({ ledger: null, marker: null });
  } finally { await negPool.end(); }
  expect((await admin.query('SELECT count(*)::int AS count FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])', [groupRoles])).rows[0]?.count).toBe(0);

  const clusterRoleFixMatch = /^Fix: .*before retrying: (.+)$/mu.exec(nocreateroleStderr);
  expect(clusterRoleFixMatch?.[1]).toBeTruthy();
  await admin.query(clusterRoleFixMatch![1]!);
  await runCli([
    'restore', archive,
    '--database-url', nocreateroleUrl,
    '--data-dir', negDir, '--configuration', configA.id,
    '--runtime-role', 'fresh_nocreaterole_runtime', '--fence-webhooks',
  ]);
  const remediatedPool = new Pool({ connectionString: nocreateroleUrl });
  try {
    expect((await remediatedPool.query(`SELECT
      (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'acquisition_private') AS acq_owner,
      (SELECT pg_get_userbyid(proowner) FROM pg_proc WHERE proname = 'client_import_retained_row') AS import_owner,
      pg_catalog.has_database_privilege('fresh_nocreaterole_runtime', 'fresh_nocreaterole_db', 'CONNECT') AS can_connect`)).rows[0]).toEqual({
      acq_owner: 'platform_acquisition_owner',
      import_owner: 'openlup_retained_import_owner',
      can_connect: true,
    });
  } finally { await remediatedPool.end(); }
  expect((await admin.query(`SELECT r.rolname AS group_name, m.admin_option, m.inherit_option, m.set_option
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'fresh_nocreaterole_runtime'
    ORDER BY r.rolname`)).rows).toEqual([
    { group_name: 'anon', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'authenticated', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'platform_acquisition_runtime', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'service_role', admin_option: false, inherit_option: true, set_option: true },
  ]);

  // Reset cluster roles back to 0 group roles before proving the CREATEROLE fresh_migrator path!
  await admin.query('DROP DATABASE fresh_nocreaterole_db WITH (FORCE)');
  for (const role of [...groupRoles, 'fresh_nocreaterole', 'fresh_nocreaterole_runtime']) {
    await admin.query(`DROP ROLE ${role}`);
  }
  expect((await admin.query('SELECT count(*)::int AS count FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])', [groupRoles])).rows[0]?.count).toBe(0);

  // 4. Positive control: CREATEROLE fresh_migrator creates all 6 NOLOGIN group roles, restores the dump,
  //    swaps dataDir, and reconciles CONNECT + 4 runtime memberships for bare fresh_target_runtime with ZERO manual SQL.
  const freshMigratorUrl = dbUrlFor('fresh_migrator', 'fresh_target_db', '?sslmode=disable');
  await runCli([
    'restore', archive,
    '--database-url', freshMigratorUrl,
    '--data-dir', targetDir, '--configuration', configA.id,
    '--runtime-role', 'fresh_target_runtime', '--fence-webhooks',
  ]);

  expect((await admin.query('SELECT rolname FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname', [groupRoles])).rows.map(r => r.rolname))
    .toEqual([...groupRoles].sort());
  expect((await admin.query("SELECT pg_catalog.has_database_privilege('fresh_target_runtime', 'fresh_target_db', 'CONNECT') AS ok")).rows[0]?.ok).toBe(true);
  expect((await admin.query(`SELECT r.rolname AS group_name, m.admin_option, m.inherit_option, m.set_option
    FROM pg_catalog.pg_auth_members m
    JOIN pg_catalog.pg_roles r ON r.oid = m.roleid
    JOIN pg_catalog.pg_roles u ON u.oid = m.member
    WHERE u.rolname = 'fresh_target_runtime'
    ORDER BY r.rolname`)).rows).toEqual([
    { group_name: 'anon', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'authenticated', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'platform_acquisition_runtime', admin_option: false, inherit_option: false, set_option: true },
    { group_name: 'service_role', admin_option: false, inherit_option: true, set_option: true },
  ]);

  // 5. Release transfer hold and execute a real web purchase (offer.validate + checkout.create)
  //    through a live portable host authenticated strictly as fresh_target_runtime.
  const holdStatus = JSON.parse((await runCli(['jobs', 'status', '--database-url', freshMigratorUrl, '--configuration', configA.id])).stdout);
  expect(holdStatus).toMatchObject({ held: true, reason: 'transfer', fenceWebhooks: true });
  await runCli(['jobs', 'release', holdStatus.heldAt, '--database-url', freshMigratorUrl, '--configuration', configA.id]);

  const secret = randomBytes(24).toString('hex');
  const host = await startPortableHost({
    DATABASE_URL: dbUrlFor('fresh_target_runtime', 'fresh_target_db', '?sslmode=disable'),
    OPENLUP_CONFIGURATION: configA.id,
    OPENLUP_PUBLIC_ORIGIN: 'https://fresh-target.example.test',
    OPENLUP_TRUSTED_PROXY: 'private-cidr',
    OPENLUP_RUNTIME_ROLE: 'fresh_target_runtime',
    OPENLUP_OTP_SECRET: secret,
    OPENLUP_OAUTH_COOKIE_SECRET: secret,
    OPENLUP_QUOTE_ACCEPTANCE_KEY: secret,
    OPENLUP_DATA_DIR: targetDir,
  });
  try {
    const product = configA.offer.products[0]!;
    const cartEstimate = smallestCart(configA, product, 'one_time');
    expect(cartEstimate.ok).toBe(true);
    const body = {
      locale: configA.market.locales[0]!, configuration: configA.id, country: configA.market.country,
      termsRevision: configA.legal.revision, email: 'fresh-buyer@example.test', firstName: 'Fresh', lastName: 'Buyer',
      phone: '00000', line1: '20 Cluster Ave', city: 'Warsaw', postalCode: '00-001',
      cart: cartEstimate.ok ? cartEstimate.cart : undefined,
    };
    const headers = { Host: 'fresh-target.example.test', Origin: 'https://fresh-target.example.test', 'X-Starter-Request': '1', 'Content-Type': 'application/json' };
    const quoteRes = await rawHttp(host.port, 'POST', '/api/actions/offer.validate', { ...headers, 'Idempotency-Key': 'fresh-cluster-quote-01' }, JSON.stringify(body));
    expect(quoteRes.status, quoteRes.body).toBe(200);
    const quoteVal = JSON.parse(quoteRes.body).value;
    const orderRes = await rawHttp(host.port, 'POST', '/api/actions/checkout.create', { ...headers, 'Idempotency-Key': 'fresh-cluster-order-01' },
      JSON.stringify({ ...body, termsAccepted: true, quoteAcceptance: quoteVal.quoteAcceptance, expectedTotal: quoteVal.expectedTotal }));
    expect(orderRes.status, orderRes.body).toBe(200);
    const orderRef = String(JSON.parse(orderRes.body).value.orderRef);
    expect(orderRef.length).toBeGreaterThan(0);

    const verifyPool = new Pool({ connectionString: freshMigratorUrl });
    try {
      expect((await verifyPool.query('SELECT id FROM public.commerce_orders')).rows.map(row => row.id)).toEqual([orderRef]);
    } finally { await verifyPool.end(); }
  } finally {
    await host.stop();
  }
}, 180_000);
