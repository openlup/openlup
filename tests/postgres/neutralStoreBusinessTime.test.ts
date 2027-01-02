import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { Client, Pool } from 'pg';
import { expect, it, vi } from 'vitest';
import { createPostgresDeliveryAlignmentPort } from '@openlup/platform/fulfillment';
import { createPostgresOperatorIdentityStore } from '@openlup/platform/identity';
import { createPlatformPostgresMigrationRunner, qualifiedPostgresStartupOptions } from '@openlup/platform/migrations';
import * as sandbox from '../../examples/neutral-store/host/renewal-sandbox.ts';
import { readStarterCatalogueRules } from '../../examples/neutral-store/host/editor-catalogue.ts';
import { dispatchAction } from '../../examples/neutral-store/host/bindings.ts';
import { composePortalCapabilities, composeShipmentCapabilities } from '../../examples/neutral-store/host/e4-composition.ts';
import { composeNativeBindings } from '../../examples/neutral-store/host/native-composition.ts';
import { createOriginPolicy } from '../../examples/neutral-store/host/origin-policy.ts';
import { createPrivateCapture } from '../../examples/neutral-store/host/private-capture.ts';
import { runScheduledRenewal } from '../../examples/neutral-store/host/scheduled-renewal.ts';
import { applyDemoSeed, demonstrationMarker, installDemonstrationAlignment, installManualFulfillmentPort } from '../../examples/neutral-store/installation/install.ts';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { checkInputs, localSocket } from '../../scripts/packages/starter-business-time.ts';
import { closePostgres, runPostgresContainer, waitForPostgresTcpReady, postgresSetupTimeoutMs,
  type PostgresContainer } from '../helpers/postgresContainer.js';

it('rejects store, provider and remote inputs before setup', () => {
  expect(() => checkInputs(['--database-url'], {})).toThrow(/local Docker/);
  for (const key of ['DATABASE_URL', 'PGHOST', 'OPENLUP_EMAIL_MODE', 'PROVIDER_SECRET_KEY', 'MAIL_WEBHOOK_URL', 'DOCKER_CONTEXT', 'DOCKER_HOST'])
    expect(() => checkInputs([], { [key]: 'external' })).toThrow(/local Docker/);
  expect(() => localSocket('ssh://example.invalid')).toThrow(/local Docker/);
  checkInputs([], {});
});

const config: StoreConfig = structuredClone(configurations.supplements!);
config.renewal.enabled = true;
config.renewal.sandbox.initial = 'succeeded';
config.purchase.deliveryAlignment = 'auto_align';
const cadenceDays = config.offer.defaultCadenceDays;
const email = { env: {} };

async function purchase(connection: string, directory: string) {
  const bindings = await composeNativeBindings(connection, createOriginPolicy(config, 4319), config,
    { current: randomUUID() }, undefined, { captureDirectory: directory, email });
  try {
    expect(bindings.sandboxPayments).toBe(true);
    const actor = { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64), requestOrigin: 'http://127.0.0.1:4319' };
    async function act(operation: 'offer.validate' | 'checkout.create' | 'payment.simulate', input: Record<string, unknown>) {
      const result = await dispatchAction(bindings, operation, input, { actor, commandKey: randomUUID(), config });
      if (!result.ok) throw new Error(operation + ' ' + result.code);
      return result.value as Record<string, unknown>;
    }
    const input = { email: 'buyer@example.test', configuration: config.id, acquisitionCapability: 'subscription-acquisition.v1',
      country: config.market.country, termsAccepted: true, termsRevision: config.legal.revision, locale: 'en',
      firstName: 'Example', lastName: 'Buyer', phone: '000000000', line1: '1 Example Lane', city: 'Example City', postalCode: '00-001',
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: config.offer.minUnits }] } };
    const quote = await act('offer.validate', input);
    const { orderRef, token } = await act('checkout.create', { ...input, ...quote.renewalNotice as object,
      quoteAcceptance: quote.quoteAcceptance, expectedTotal: quote.expectedTotal });
    await act('payment.simulate', { orderRef, token, outcome: 'captured' });
    return String(orderRef);
  } finally { await bindings.close(); }
}

async function deliver(connection: string, operatorRef: string, orderRef: string, inTransit = false) {
  const pool = new Pool({ connectionString: connection });
  try {
    const authorize: Parameters<typeof composePortalCapabilities>[1] = async context => context.actor.operatorRef === operatorRef;
    const actions = { ...composePortalCapabilities(pool, authorize), ...composeShipmentCapabilities(pool, authorize) };
    async function act(operation: keyof typeof actions, input: Record<string, unknown>) {
      const result = await actions[operation]!({ ...input, confirmed: true },
        { actor: { operatorRef, customerRef: null, principalRef: operatorRef }, commandKey: randomUUID(), config });
      if (!result.ok) throw new Error(operation + ' ' + result.code);
      return result.value as Record<string, unknown>;
    }
    const { fulfillmentOrderId: shipmentRef } = await act('operator.prepareShipment', { orderRef });
    await act('operator.label', { shipmentRef, providerKind: 'carrier', providerTrackingId: randomUUID() });
    await act('operator.handoff', { shipmentRef });
    if (inTransit) return String(shipmentRef);
    await act('operator.delivery', { shipmentRef, status: 'delivered' });
  } finally { await pool.end(); }
}

async function facts(pool: Pool) {
  const { rows } = await pool.query(`SELECT s.id, s.cadence_days,
    to_char(next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS due,
    (SELECT count(*)::int FROM public.subscription_cycles) AS cycles,
    (SELECT count(*)::int FROM public.commerce_orders) AS orders,
    (SELECT count(*)::int FROM public.subscription_renewal_operations) AS operations,
    (SELECT count(*)::int FROM public.subscription_renewal_outcomes) AS outcomes,
    (SELECT count(*)::int FROM public.subscription_renewal_outcomes
      WHERE event_key='sandbox-observation:'||renewal_operation_id AND outcome='succeeded') AS charges,
    (SELECT array_agg(o.id ORDER BY op.scheduled_at) FROM public.subscription_renewal_operations op
      JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      JOIN public.commerce_orders o ON o.id=i.order_id WHERE o.status='paid' AND op.state='succeeded') AS paid
    FROM public.subscriptions s`);
  expect(rows).toHaveLength(1);
  return rows[0];
}

it('rehearses three renewals, a restored replay and an outstanding parcel', async () => {
  const start = performance.now();
  const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
  if (env.DOCKER_CONTEXT || Object.keys(env).some(key => /^(PG|DATABASE|POSTGRES|OPENLUP_(EMAIL|DATA_DIR|INITIAL_ADMIN|PAYMENT|PROVIDER))/.test(key)))
    throw new Error('Unset database, Docker context and provider overrides');
  const socket = localSocket(env.DOCKER_HOST ?? docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'));
  expect(config.mode).toBe('demo');
  const name = 'business-time-' + randomUUID(), password = randomUUID();
  const directory = mkdtempSync(join(tmpdir(), 'business-time-'));
  let container: PostgresContainer | undefined;
  const pools: Pool[] = [];
  try {
    vi.stubEnv('DOCKER_HOST', socket);
    vi.stubEnv('OPENLUP_DATA_DIR', directory);
    container = await runPostgresContainer({ name, password });
    expect(await waitForPostgresTcpReady(container.connectionString)).toBe(true);
    const cluster = container;
    const url = (db: string, username = 'postgres') => Object.assign(new URL(cluster.connectionStringFor(db)), { username }).href;
    function open(db: string) {
      const pool = new Pool({ connectionString: url(db) });
      pools.push(pool);
      return pool;
    }
    const admin = open('postgres');
    for (const role of ['starter_runtime', 'starter_restore'])
      await admin.query(`CREATE ROLE ${role} LOGIN NOINHERIT PASSWORD '${password}'`);
    await admin.query('CREATE DATABASE original');
    const source = open('original');
    const installation = { generation: 'qualified-v2', roleMode: 'installer-managed', bootstrapLogin: 'postgres',
      migrationLogin: 'postgres', runtimeLogin: 'starter_runtime', restoreLogin: 'starter_restore' } as const;
    const connectionString = url('original');
    const migration = new Pool({ connectionString, options: qualifiedPostgresStartupOptions(installation) });
    pools.push(migration);
    await createPlatformPostgresMigrationRunner({ connectionString }, { installation, poolFactory: () => migration }).apply();
    await source.query(`COMMENT ON DATABASE original IS '${demonstrationMarker}'`);
    const client = () => new Client({ connectionString });
    await installDemonstrationAlignment(config, true, client, process.stdout);
    await installManualFulfillmentPort(config, client, process.stdout);
    await applyDemoSeed(config, { connection: source, installRole: 'postgres', runtimeRole: 'starter_runtime',
      catalogueBuildDirectory: join(directory, 'catalogue-builds'), catalogueRules: readStarterCatalogueRules(), close: async () => {} });
    const runtime = (db: string) => url(db, 'starter_runtime');
    const operators = createPostgresOperatorIdentityStore({ connectionString: runtime('original') });
    const { principalId } = await operators.bootstrapFirstAdministrator({ email: 'operator@example.test' }).finally(() => operators.close());
    const first = await purchase(runtime('original'), directory);
    await deliver(runtime('original'), principalId, first);
    const capture = createPrivateCapture(directory);
    const version = JSON.parse(readFileSync('packages/platform/package.json', 'utf8')).version;
    console.info('Sandbox renewal clock only', version, (await admin.query('SHOW server_version')).rows[0]);
    let db = 'original', pool = source, last = 0;
    async function pass(at: string, expected: 'idle' | 'paid' | 'held' = 'idle') {
      expect(Date.parse(at)).toBeGreaterThanOrEqual(last);
      last = Date.parse(at);
      const compose = sandbox.composeRenewalSandbox;
      const calls = vi.fn();
      const spy = vi.spyOn(sandbox, 'composeRenewalSandbox').mockImplementation(input => {
        const binding = compose(input);
        const rail = binding.paymentRails.resolve('sandbox')!;
        const execute = rail.execute.bind(rail);
        vi.spyOn(rail, 'execute').mockImplementation(request => { calls(); return execute(request); });
        return binding;
      });
      const result = await runScheduledRenewal(runtime(db), config, { now: () => at, capture, email, diagnostics: true }).finally(() => spy.mockRestore());
      console.info(db, at, JSON.stringify(result.diagnostics));
      expect(result.diagnostics).toMatchObject({ errors: 0, failures: 0, checked: Number(expected !== 'idle'),
        updated: Number(expected === 'paid'), deferred: Number(expected === 'held') });
      expect(calls).toHaveBeenCalledTimes(Number(expected === 'paid'));
      return facts(pool);
    }
    let snapshot;
    for (let step = 1; step <= 3; step++) {
      const before = await facts(pool);
      const due = Date.parse(before.due);
      expect(await pass(new Date(due - 1).toISOString())).toEqual(before);
      const after = await pass(before.due, 'paid');
      expect(after).toMatchObject({ id: before.id, cycles: step + 1, orders: step + 1, operations: before.operations + 1, outcomes: 2 * step, charges: step });
      expect(after.paid).toHaveLength(step);
      expect(Date.parse(after.due)).toBe(due + cadenceDays * 86400000);
      if (step === 1) {
        snapshot = after;
        docker('exec', name, 'pg_dump', '-U', 'postgres', '-Fc', '-f', '/tmp/store.dump', db);
        await admin.query('CREATE DATABASE restored');
        db = 'restored';
        docker('exec', name, 'pg_restore', '-U', 'postgres', '-e', '-d', db, '/tmp/store.dump');
        pool = open(db);
        await pool.query(`COMMENT ON DATABASE restored IS '${demonstrationMarker}'`);
        expect((await pool.query('SELECT current_database() AS db')).rows).toEqual([{ db }]);
        expect(await facts(pool)).toEqual(after);
      }
      expect(await pass(before.due)).toEqual(after);
      if (step === 1) {
        await deliver(runtime(db), principalId, after.paid.at(-1));
        continue;
      }
      const parcelRef = (await deliver(runtime(db), principalId, after.paid.at(-1), true))!;
      const held = await pass(after.due, 'held');
      expect((await pool.query(`SELECT state,captured_mode FROM public.subscription_delivery_alignment_cases
        WHERE shipment_id=$1`, [parcelRef])).rows).toEqual([{ state: 'protected', captured_mode: 'auto_align' }]);
      expect(held).toEqual({ ...after, operations: after.operations + 1 });
      const port = createPostgresDeliveryAlignmentPort(pool);
      expect(await port.read(parcelRef)).toMatchObject({ disposition: 'outstanding' });
      const previous = Date.parse(after.due);
      // Earlier evidence uses the actual handoff's wall clock domain. The renewal cursor never rewinds.
      const observed = step === 2 ? previous + 86400000 : Date.now();
      const candidate = observed + after.cadence_days * 86400000;
      if (step === 2) expect(candidate).toBeGreaterThan(previous);
      else expect(candidate).toBeLessThan(previous);
      const nextCycleAt = new Date(Math.max(previous, candidate)).toISOString();
      const receipt = { requestKey: randomUUID(), evidenceRef: `evidence:${parcelRef}` as const, parcelRef, deliveredAt: new Date(observed).toISOString() };
      for (const replayed of [false, true]) {
        expect(await port.recordArrival(receipt)).toMatchObject({ disposition: 'aligned', nextCycleAt, replayed });
        expect(Date.parse((await facts(pool)).due)).toBe(Date.parse(nextCycleAt));
      }
      console.info('Aligned', after.due, receipt.deliveredAt, nextCycleAt);
    }
    expect(await facts(source)).toEqual(snapshot);
    console.info('Stopped at three paid renewals and two aligned holds. Rerun on the next revision. Seconds', (performance.now() - start) / 1000);
  } finally {
    try { await closePostgres(container, pools); }
    finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  }
}, postgresSetupTimeoutMs);
