import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { expect } from 'vitest';
import type * as Identity from '@openlup/platform/identity';
import type * as Migrations from '@openlup/platform/migrations';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
export { configurations };
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import { packWorkspaceTarballs } from '../helpers/packWorkspaceTarball.js';
import {
  closePostgres,
  dockerAvailable,
  runPostgresContainer,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from '../helpers/postgresContainer.js';

export interface AdapterLogEntry {
  seam: 'payment' | 'tax';
  op: string;
  flow?: string;
  mode?: string;
  id?: string;
  calculationRef?: string;
  key?: string;
  amount?: number;
  currency?: string;
  intent?: string;
}

export const providerKind = 'card_gateway';
export const ownAccountRef = 'acct_test_us_demo';
export const webhookSecret = 'whsec_test_owned_adapters';
export const customerEmail = 'owned-adapter-buyer@example.test';
export const selection = {
  generation: 'qualified-v2',
  roleMode: 'installer-managed',
  bootstrapLogin: 'postgres',
  migrationLogin: 'starter_install',
  runtimeLogin: 'starter_runtime',
  restoreLogin: 'starter_restore',
} as const;

// A test blocks while it runs a command. The server closes an idle connection after some seconds, and a request that
// reuses it at that moment is lost with ECONNRESET.
export const ownConnection = { Connection: 'close' };

/** Ready-made adapters need a configuration of an earlier release. */
export function earlierConfiguration(): StoreConfig {
  const { mode: _mode, ...config } = structuredClone(configurations.supplements!);
  return { ...config, legal: { ...config.legal, demoOnly: true } };
}

export function buildUsConfiguration(): StoreConfig {
  const base = earlierConfiguration();
  return {
    ...base,
    id: 'us-owned',
    quote: {
      ...base.quote,
      acquisition: {
        ...base.quote.acquisition,
        enabled: false,
      },
    },
    renewal: {
      ...base.renewal,
      enabled: true,
    },
    market: {
      ...base.market,
      country: 'US',
      currency: 'USD',
      timezone: 'America/New_York',
    },
    offer: {
      ...base.offer,
      shippingMinor: 500,
      freeShippingFromMinor: 10_000,
      products: base.offer.products.map(product => ({
        ...product,
        unitPrice: { amountMinor: product.unitPrice.amountMinor, currency: 'USD' },
      })),
    },
    purchase: {
      ...base.purchase,
      // Every buyer of this file has the same address.
      attemptLimits: { ...base.purchase.attemptLimits, maxPerRequester: 500 },
      tax: { vatRateBps: 0, category: 'standard', legalBasis: 'US destination sales tax' },
      taxBasis: 'tax_exclusive',
      taxExclusive: {
        installationRef: 'starter-demo:us-owned',
        accountRef: ownAccountRef,
        mode: 'test',
        channelKey: providerKind,
        providerKey: providerKind,
        paymentAccountRef: ownAccountRef,
        market: 'US',
        shipFromRef: 'origin-us-ny',
        policyRevision: 'us-policy-v1',
        classMapRevision: 'us-class-map-v1',
        defaultTaxClassKey: 'standard',
        shippingTaxClassKey: 'shipping',
        carrierRef: 'carrier-us',
        serviceRef: 'ground',
        registeredSubdivisions: ['NY', 'CA'],
        origin: {
          line1: '100 Warehouse Way',
          city: 'Albany',
          postalCode: '12207',
          countryCode: 'US',
          subdivisionCode: 'NY',
        },
      },
    },
  };
}

export async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('starter_port_required');
  await new Promise<void>((resolveClose, rejectClose) =>
    probe.close(error => (error ? rejectClose(error) : resolveClose())));
  return address.port;
}

export function signGatewayWebhook(payload: Record<string, unknown>) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const stamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', webhookSecret).update(`${stamp}.${rawBody.toString('utf8')}`).digest('hex');
  return { rawBody, signature: `t=${stamp},v1=${digest}` };
}

export async function setSkuOneTimePrice(installer: Pool, sku: string, price: number) {
  expect((await installer.query(`UPDATE public.price_entries p SET unit_price_minor = $2
    FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id = l.id AND l.region_code = 'US' AND l.status = 'active'
    AND p.variant_id = sku.id AND p.mode = 'one_time' AND sku.sku = $1`, [sku, price])).rowCount).toBe(1);
}

export function fixedPromotion(id: string, benefit: number, extraSku?: string) {
  return {
    id,
    name: 'Fixed saving',
    status: 'active',
    code: null,
    trigger_type: 'automatic',
    discount_type: 'fixed_amount',
    discount_value: benefit,
    applies_to_kind: 'order_total',
    applies_to_payload: extraSku ? { cart_mode: 'mixed_extra', sku: extraSku } : { cart_mode: 'one_time' },
    stacking_rule: 'exclusive',
    eligibility: {},
    region_availability: ['US'],
    valid_from: '2000-01-01T00:00:00.000Z',
    valid_to: null,
    redemption_limit_global: null,
    redemption_limit_per_customer: null,
    promotion_engine_version: 'promotion-engine.v2',
    benefit_lane: 'product',
    benefit_kind: 'fixed_amount',
    benefit_value_bps: null,
    benefit_value_minor: benefit,
    v2_mirror_of: null,
  };
}

export function createOwnedAdaptersFixture(containerPrefix = 'starter-owned-adapters') {
  let container: PostgresContainer | undefined;
  let bootstrap: Pool | undefined;
  let promoContainer: PostgresContainer | undefined;
  let promoStore: Awaited<ReturnType<typeof installCatalogue>> | undefined;
  let installer: Pool | undefined;
  let runtime: Pool | undefined;
  let scratch = '';
  let app = '';
  let adapterLogPath = '';
  let runtimeUrl = '';
  let baseURL = '';
  const children: ChildProcess[] = [];

  const runCommand = (file: string, args: string[], cwd = app, extraEnv: Record<string, string> = {}) =>
    execFileSync(file, args, {
      cwd,
      encoding: 'utf8',
      timeout: 300_000,
      env: { ...processEnvironment, NODE_PATH: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  function readAdapterLog(): AdapterLogEntry[] {
    if (!existsSync(adapterLogPath)) return [];
    return readFileSync(adapterLogPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as AdapterLogEntry);
  }

  async function callAction(
    operation: string,
    data: Record<string, unknown>,
    cookie = '',
    key = randomUUID(),
    origin = baseURL,
  ) {
    const response = await fetch(`${origin}/api/actions/${operation}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'X-Starter-Request': '1',
        ...ownConnection, 'Content-Type': 'application/json',
        'Idempotency-Key': key,
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(20_000),
    });
    return { response, body: await response.json() as { ok: boolean; code?: string; value?: Record<string, unknown> } };
  }

  async function installCatalogue(pgContainer: PostgresContainer, config: StoreConfig, snapshot = false) {
    if (!await waitForPostgresTcpReady(pgContainer.connectionString)) throw new Error('Starter PostgreSQL unavailable');
    const bootstrapPool = new Pool({ connectionString: pgContainer.connectionString });
    await bootstrapPool.query(`CREATE ROLE starter_install LOGIN INHERIT SUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
    ALTER DATABASE neutral_store OWNER TO starter_install;
    CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
    CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);

    const require = createRequire(join(app, 'package.json'));
    const migrations = await import(/* @vite-ignore */ pathToFileURL(require.resolve('@openlup/platform/migrations')).href) as typeof Migrations;

    const installUrl = new URL(pgContainer.connectionString);
    installUrl.username = 'starter_install';
    const openInstaller = () => new Pool({ connectionString: installUrl.toString(), options: migrations.qualifiedPostgresStartupOptions(selection) });
    let installerPool = openInstaller();
    const runner = migrations.createPlatformPostgresMigrationRunner(
      { connectionString: installUrl.toString() },
      { installation: selection, poolFactory: () => installerPool },
    );
    await runner.apply();
    expect((await runner.status()).pending).toEqual([]);
    if (snapshot) {
      // Capture a pristine template before any seed, profile or buyer data.
      await installerPool.end();
      await bootstrapPool.query('CREATE DATABASE recovery TEMPLATE neutral_store OWNER starter_install');
      installerPool = openInstaller();
    }
    const url = new URL(pgContainer.connectionString);
    url.username = 'starter_runtime';
    const runtimeConnection = url.toString();
    url.password = '';
    url.protocol = 'postgresql:';

    const seed = await import(/* @vite-ignore */ pathToFileURL(join(app, 'installation/install.ts')).href);
    await installerPool.query("COMMENT ON DATABASE neutral_store IS 'openlup-neutral-store-demo-v1'");
    await seed.applyDemoSeed(config, { connection: installerPool, installRole: 'starter_install', runtimeRole: 'starter_runtime' });
    await installerPool.query(
      `INSERT INTO public.payment_capture_time_test_qualification
     VALUES (true, now(), $1, 'signed_webhook', $2)`,
      [providerKind, ownAccountRef],
    );

    return { bootstrap: bootstrapPool, installer: installerPool, runtimeConnection, runtimeUrl: url.toString() };
  }

  async function startOwnedApp(configuration: string, database: string, keyring?: string) {
    const port = await freePort();
    const child = spawn(
      process.execPath,
      ['--experimental-strip-types', 'host/server.ts', '--configuration', configuration, '--port', String(port), '--database-url', database,
        ...(keyring ? ['--quote-acceptance-key-file', keyring] : [])],
      {
        cwd: app,
        env: {
          ...processEnvironment,
          PGPASSWORD: 'synthetic-conformance',
          ...(keyring ? { PGOPTIONS: '-c lock_timeout=500ms' } : {}),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    children.push(child);
    let errorText = '';
    child.stderr!.on('data', chunk => { errorText += String(chunk); });
    await Promise.race([
      once(child.stdout!, 'data'),
      once(child, 'exit').then(() => { throw new Error('starter_host_start_failed ' + errorText.slice(-800)); }),
      new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('starter_host_start_timeout')), 15_000); timer.unref(); }),
    ]);
    return `http://127.0.0.1:${port}`;
  }

  async function setup() {
    if (!await dockerAvailable()) throw new Error('Owned adapter starter proof requires Docker PostgreSQL');
    scratch = mkdtempSync(join(tmpdir(), `${containerPrefix}-`));
    app = join(scratch, 'app');
    adapterLogPath = join(scratch, 'adapter-calls.jsonl');

    runCommand(process.execPath, ['examples/neutral-store/extract.mjs', app], process.cwd());
    const packs = join(scratch, 'packs');
    mkdirSync(packs);
    const packedNames = ['core', 'outbox', 'platform'] as const;
    const tarballs = await packWorkspaceTarballs(packedNames.map(name => `packages/${name}`), packs);
    for (let i = 0; i < packedNames.length; i += 1) {
      writeFileSync(join(app, 'artifacts', `openlup-${packedNames[i]}.tgz`), readFileSync(tarballs[i]!));
    }
    runCommand('npm', ['install', '--prefer-offline', '--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--fund=false']);

    const usConfig = buildUsConfiguration();
    // A literal input needs the optional checkout cadence to be visible to TypeScript.
    usConfig.subscriptionOffers.classic.checkoutDays = usConfig.subscriptionOffers.classic.days;
    const { subscriptionEditing: _editing, offer: { cadenceDays: _days, defaultCadenceDays: _default, ...offer }, ...store } = usConfig;
    const configPath = join(app, 'owned/store.config.ts');
    const shipped = readFileSync(configPath, 'utf8');
    // The promotional purchase mounts the same adapter on the shipped configuration.
    const earlier = shipped.replaceAll(/^ *mode: 'demo',\n/gmu, '').replaceAll('returnsDays: 14 }', 'returnsDays: 14, demoOnly: true }');
    expect(earlier.match(/demoOnly: true/gu)).toHaveLength(2);
    writeFileSync(configPath, earlier.replace(
      'const inputs = {', `const inputs = {\n  'us-owned': ${JSON.stringify({ ...store, offer })},`,
    ));

    writeFileSync(
      join(app, 'owned/tax-adapter.ts'),
      `import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { localRateTable, type TaxCalculationPortV1 } from '@openlup/platform/tax';
import type { StoreConfig } from '../shared/config.ts';
import { buildUsTaxMarketPack } from '../host/us-exclusive-tax.ts';
import { selectConfiguration } from './store.config.ts';

const logFile = ${JSON.stringify(adapterLogPath)};
const positionsFile = ${JSON.stringify(adapterLogPath + '.positions.json')};

function record(entry: Record<string, unknown>) {
  appendFileSync(logFile, JSON.stringify({ seam: 'tax', ...entry }) + '\\n');
}

function savePositions(ref: string, items: string[]) {
  const current = existsSync(positionsFile) ? JSON.parse(readFileSync(positionsFile, 'utf8')) as Record<string, string[]> : {};
  current[ref] = items;
  writeFileSync(positionsFile, JSON.stringify(current));
}

function loadPositions(ref: string): string[] {
  if (!existsSync(positionsFile)) return [];
  const current = JSON.parse(readFileSync(positionsFile, 'utf8')) as Record<string, string[]>;
  return current[ref] ?? [];
}

const usConfig: StoreConfig = selectConfiguration('us-owned');
const marketPack = buildUsTaxMarketPack(usConfig);
const table = localRateTable({
  scope: marketPack.scope,
  market: marketPack.market,
  currency: marketPack.currency,
  rounding: 'half_up_largest_remainder',
  now: () => new Date().toISOString(),
  calculationLifetimeMs: 3_600_000,
  validityWindowMs: 3_600_000,
  registrations: [
    { jurisdiction: 'US-NY', taxKind: 'sales_tax', state: 'active', effective: { from: '2020-01-01T00:00:00.000Z' }, evidenceRef: 'taxreg_ny' },
    { jurisdiction: 'US-CA', taxKind: 'sales_tax', state: 'active', effective: { from: '2020-01-01T00:00:00.000Z' }, evidenceRef: 'taxreg_ca' },
  ],
  rules: [
    { jurisdiction: 'US-NY', taxKind: 'sales_tax', taxClass: 'standard', effective: { from: '2020-01-01T00:00:00.000Z' }, ruleRef: 'ny_std', legalBasisRef: 'ny_v1', kind: 'rate', ratePercent: '8.88' },
    { jurisdiction: 'US-NY', taxKind: 'sales_tax', taxClass: 'shipping', effective: { from: '2020-01-01T00:00:00.000Z' }, ruleRef: 'ny_ship', legalBasisRef: 'ny_v1', kind: 'rate', ratePercent: '8.88' },
    { jurisdiction: 'US-CA', taxKind: 'sales_tax', taxClass: 'standard', effective: { from: '2020-01-01T00:00:00.000Z' }, ruleRef: 'ca_std', legalBasisRef: 'ca_v1', kind: 'rate', ratePercent: '7.25' },
    { jurisdiction: 'US-CA', taxKind: 'sales_tax', taxClass: 'shipping', effective: { from: '2020-01-01T00:00:00.000Z' }, ruleRef: 'ca_ship', legalBasisRef: 'ca_v1', kind: 'rate', ratePercent: '7.25' },
  ],
});

export const taxQuoteAdapter: TaxCalculationPortV1 = {
  contractVersion: table.contractVersion,
  capabilities: () => ({ ...table.capabilities(), posting: 'provider', reversals: ['full'], recovery: ['commit', 'reverse'] }),
  async quote(request) {
    const result = await table.quote(request);
    record({ op: 'quote', key: request.key, kind: result.kind, calculationRef: result.kind === 'final' ? result.evidence.calculationRef : undefined });
    if (result.kind === 'final') {
      savePositions(result.evidence.calculationRef, [
        ...request.input.lines.map(line => line.lineKey),
        ...(request.input.delivery.length ? ['shipping:' + result.evidence.calculationRef] : []),
      ]);
    }
    return result;
  },
  readFiscalValidity: request => table.readFiscalValidity(request),
  closeCalculation: (ref, reason, key) => table.closeCalculation(ref, reason, key),
  async commit(request) {
    record({ op: 'commit', calculationRef: request.calculationRef.ref, request });
    const fault = existsSync(${JSON.stringify(adapterLogPath + '.tax-fault')}) ? readFileSync(${JSON.stringify(adapterLogPath + '.tax-fault')}, 'utf8') : '';
    if (fault === 'slow') await new Promise(resolve => setTimeout(resolve, 2_000));
    if (fault.startsWith('silent:') && request.transactionRef.endsWith(fault.slice(7))) await new Promise(() => {});
    if (fault === 'lost') throw new Error('synthetic_secret_from_provider');
    if (fault === 'refuse') {
      return { kind: 'refused', code: 'tax_calculation_unusable', field: 'calculationRef', remedy: 'Synthetic lasting refusal.' };
    }
    if (fault === 'unsent') return { kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' };
    const originals = loadPositions(request.calculationRef.ref);
    return {
      kind: 'committed',
      providerTransactionRef: 'tx_' + request.transactionRef,
      positions: originals.map((orig, index) => ({
        originalPositionRef: orig,
        postedPositionRef: 'posted_' + index + '_' + request.transactionRef,
      })),
    };
  },
  async reverse(request) {
    record({ op: 'reverse', calculationRef: request.originalRef });
    return { kind: 'reversed', providerReversalRef: 'rev_' + request.reversalRef, positions: request.positions };
  },
};

export function createOwnedTaxQuoteAdapter(options: { readonly adapter?: TaxCalculationPortV1 | undefined } = {}) {
  return { mode: 'provider' as const, adapter: options.adapter ?? taxQuoteAdapter };
}
`,
    );

    const existingPaymentRail = readFileSync(join(app, 'owned/payment-rail.ts'), 'utf8');
    writeFileSync(
      join(app, 'owned/payment-rail.ts'),
      `import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { brandTransientSecret } from '@openlup/platform/payments';
${existingPaymentRail.replace(
  'export const ownedPaymentAdapters: readonly PaymentAdapter[] = [];',
  `const paymentLogFile = ${JSON.stringify(adapterLogPath)};
const gatewaySecret = ${JSON.stringify(webhookSecret)};
export const ownedPaymentAdapters: readonly PaymentAdapter[] = [
  {
    // The events name this account, so the store must know that it is its own.
    accountScope: { accountRef: ${JSON.stringify(ownAccountRef)}, mode: 'test' },
    capabilities: {
      providerKind: ${JSON.stringify(providerKind)},
      captureFlows: [{ kind: 'card_payment', handoff: 'client-confirmed', methodFamilies: ['card'] }],
      requiresStoredMandateEvidence: false,
      assessMandate: () => ({ chargeable: true }),
      unattendedChargeFlow: 'off_session_payment',
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: 'status_field', silenceBecomesSuspectAfterMinutes: 360 },
      mandateUpsertIsSubscriptionScoped: false,
      supportedCurrencies: ['USD', 'XTS'],
      unattended: 'supported',
      readback: 'supported',
      close: 'unsupported',
      exactAbsence: 'unsupported',
      refundObservation: 'supported',
      refundCreate: 'unsupported',
      authorizationCaptureSplit: 'unsupported',
    },
    attemptPort: {
      validateInput(input) {
        if (!['USD', 'XTS'].includes(input.money.currency) || input.money.amountMinor <= 0) {
          throw new Error('Unsupported payment input');
        }
        if (input.purpose === 'renewal-unattended' && !input.storedMethod?.reference) {
          throw new Error('Stored method reference required for off-session renewal');
        }
      },
      async execute(input) {
        const flow = input.purpose === 'renewal-unattended' ? 'off_session' : 'initial';
        const providerPaymentRef = 'pi_owned_' + flow + '_' + randomUUID().slice(0, 8);
        const clientSecret = flow === 'initial' ? 'cs_test_' + providerPaymentRef : null;
        const customerRef = input.customerRef ?? 'cus_owned';
        appendFileSync(
          paymentLogFile,
          JSON.stringify({ seam: 'payment', op: 'execute', flow, mode: input.mode, id: providerPaymentRef, amount: input.money.amountMinor, currency: input.money.currency, intent: input.intentRef }) + '\\n',
        );
        // The provider has the money now. This ends the run before the store can save the reference.
        if (flow === 'off_session' && existsSync(${JSON.stringify(adapterLogPath + '.die-after-charge')})) process.kill(process.pid, 'SIGKILL');
        while (flow === 'off_session' && existsSync(${JSON.stringify(adapterLogPath + '.wait-after-charge')})) await new Promise(done => setTimeout(done, 50));
        return {
          outcome: { kind: 'attempt', status: 'sent_to_provider' },
          dispatch: { kind: 'dispatched', providerPaymentRef },
          ...(clientSecret ? { handoff: { kind: 'client-confirmed' as const, payload: brandTransientSecret(clientSecret) } } : {}),
          diagnostics: { webhookExpected: true, recoveryRequired: false },
          persistence: {
            providerSessionId: providerPaymentRef,
            nextActionKind: flow === 'initial' ? 'sca_required' : null,
            customerProviderRef: customerRef,
            requestPayload: {
              paymentMethodTypes: ['card'],
              captureMethod: 'automatic',
              ...(input.saveForFutureUse ? { setupFutureUsage: 'off_session' } : {}),
              ...(flow === 'off_session' ? { offSession: true, confirm: true } : {}),
              amountMinor: input.money.amountMinor,
              currency: input.money.currency,
            },
            responsePayload: {
              providerStatus: flow === 'off_session' ? 'processing' : 'requires_payment_method',
              providerAttemptId: providerPaymentRef,
              providerSessionIdPresent: Boolean(clientSecret),
              customerRefPresent: true,
            },
          },
        };
      },
    },
    verifyPort: {
      async verifyAndNormalize(input) {
        const header = Object.entries(input.headers).find(([key]) => key.toLowerCase() === 'x-card-gateway-signature')?.[1];
        if (typeof header !== 'string') return { kind: 'refusal', reason: 'signature' };
        const match = /^t=(\\d+),v1=([a-f0-9]{64})$/.exec(header.trim());
        if (!match) return { kind: 'refusal', reason: 'signature' };
        const stamp = Number(match[1]);
        if (Math.abs(Math.floor(Date.now() / 1000) - stamp) > 300) return { kind: 'refusal', reason: 'stale' };
        const rawText = Buffer.from(input.rawBody).toString('utf8');
        const expected = createHmac('sha256', gatewaySecret).update(stamp + '.' + rawText).digest('hex');
        const left = Buffer.from(match[2]!, 'utf8');
        const right = Buffer.from(expected, 'utf8');
        if (left.length !== right.length || !timingSafeEqual(left, right)) {
          return { kind: 'refusal', reason: 'signature' };
        }
        const parsed = JSON.parse(rawText) as {
          id: string;
          type: 'payment.succeeded' | 'payment.failed' | 'payment.refunded';
          createdAt: string;
          providerPaymentRef: string;
          intentRef: string;
          amountMinor: number;
          currency: string;
          attemptRef?: string;
          customerRef?: string;
          paymentMethodRef?: string;
          setupFutureUsage?: 'off_session';
        };
        const money = { amountMinor: parsed.amountMinor, currency: parsed.currency };
        const reusableMethod = parsed.type === 'payment.succeeded' && parsed.setupFutureUsage === 'off_session' && parsed.paymentMethodRef && parsed.customerRef
          ? {
            providerCustomerRef: parsed.customerRef,
            providerMethodRef: parsed.paymentMethodRef,
            providerMandateRef: 'mandate_' + parsed.paymentMethodRef,
            methodKind: 'card',
            status: 'active' as const,
            consentSnapshot: {
              setupFutureUsage: 'off_session',
              cardExpMonth: 12,
              cardExpYear: 2030,
            },
          }
          : undefined;
        const base = {
          provider: ${JSON.stringify(providerKind)},
          providerEventId: parsed.id,
          providerOccurredAt: parsed.createdAt,
          kind: 'money' as const,
          providerPaymentRef: parsed.providerPaymentRef,
          intentRef: parsed.intentRef,
          attemptRef: parsed.attemptRef ?? null,
          outcome: parsed.type === 'payment.refunded' ? 'refunded' as const : parsed.type === 'payment.failed' ? 'failed' as const : 'succeeded' as const,
          money,
          ...(parsed.type === 'payment.refunded' ? { refund: { kind: 'full-reversal' as const, reason: 'refund' as const,
            operationId: 're_' + parsed.providerPaymentRef, originalPaymentMoney: money } } : {}),
          ...(reusableMethod ? { reusableMethod } : {}),
        };
        const fingerprint = createHash('sha256').update(JSON.stringify(base)).digest('hex');
        return {
          ...base,
          fingerprint,
          ...(parsed.type === 'payment.succeeded' ? { capturedAmountBasis: 'provider_capture_v1' as const } : {}),
          providerAuditPayload: {
            provider: ${JSON.stringify(providerKind)},
            eventId: parsed.id,
            eventType: parsed.type,
            providerPaymentId: parsed.providerPaymentRef,
            amountMinor: parsed.amountMinor,
            currency: parsed.currency,
            providerAccountRef: ${JSON.stringify(ownAccountRef)},
          },
        };
      },
    },
    readbackPort: {
      async readPayment(input) {
        if (input.purpose === 'recovery') appendFileSync(${JSON.stringify(adapterLogPath + '.readbacks')}, input.identity.intentRef + '\\n');
        if (input.purpose === 'recovery' && existsSync(${JSON.stringify(adapterLogPath + '.paid-readback')})
          && readFileSync(${JSON.stringify(adapterLogPath + '.paid-readback')}, 'utf8') !== 'off') {
          // 'paid:<intent>', 'untimed:<intent>', 'pending:<intent>' and 'refused:<intent>' also name the order that the payment belongs to.
          const [kind, intentRef] = readFileSync(${JSON.stringify(adapterLogPath + '.paid-readback')}, 'utf8').split(':');
          if (kind === 'pending') return { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose, kind,
            observedMoney: input.expectedMoney, providerOccurredAt: null, intentRef };
          if (kind === 'refused') return { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose, kind: 'failed' as const,
            observedMoney: input.expectedMoney, providerOccurredAt: null, intentRef, refusal: { code: 'soft_retryable' as const, hints: [] } };
          return { identity: input.identity, expectedMoney: input.expectedMoney, purpose: input.purpose, kind: 'succeeded' as const,
            ...(intentRef ? { intentRef } : {}), observedMoney: input.expectedMoney, providerOccurredAt: kind === 'untimed' ? null : new Date().toISOString(),
            capturedAmountBasis: 'provider_capture_v1' as const, providerAccountRef: ${JSON.stringify(ownAccountRef)} };
        }
        return {
          identity: input.identity,
          expectedMoney: input.expectedMoney,
          purpose: input.purpose,
          kind: 'pending',
          ...(input.purpose === 'active_checkout' ? { handoff: {
            kind: 'client-confirmed' as const, payload: brandTransientSecret('cs_test_' + input.identity.providerPaymentRef),
          } } : {}),
          observedMoney: input.expectedMoney,
          providerOccurredAt: null,
        };
      },
    },
  },
];`,
)}
`,
    );

    container = await runPostgresContainer({
      name: `${containerPrefix}-${process.pid}`,
      database: 'neutral_store',
      password: 'synthetic-conformance',
    });
    const installed = await installCatalogue(container, usConfig, true);
    bootstrap = installed.bootstrap;
    installer = installed.installer;
    runtimeUrl = installed.runtimeUrl;
    const { runtimeConnection } = installed;
    runtime = new Pool({ connectionString: runtimeConnection });
    const require = createRequire(join(app, 'package.json'));
    const identity = await import(/* @vite-ignore */ pathToFileURL(require.resolve('@openlup/platform/identity')).href) as typeof Identity;
    const accounts = identity.createPostgresAccountLinkStore({ connectionString: runtimeConnection });
    try {
      await accounts.createAccount({
        principalId: randomUUID(),
        email: customerEmail,
        acquisitionSource: 'direct',
        lifecycleStage: 'customer',
      });
    } finally {
      await accounts.close();
    }

    const keyring = join(scratch, 'us-quote-key.json');
    writeFileSync(keyring, JSON.stringify({ current: randomUUID() }), { mode: 0o600 });
    baseURL = await startOwnedApp('us-owned', runtimeUrl, keyring);

    return {
      container,
      bootstrap,
      installer,
      runtime,
      scratch,
      app,
      adapterLogPath,
      runtimeUrl,
      baseURL,
    };
  }

  async function teardown() {
    for (const child of children) {
      if (child.exitCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
    await closePostgres(container, [bootstrap, installer, runtime]);
    if (promoContainer) await closePostgres(promoContainer, [promoStore?.bootstrap, promoStore?.installer]);
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }

  return {
    children,
    setPromoStore(pg: PostgresContainer, store: Awaited<ReturnType<typeof installCatalogue>>) {
      promoContainer = pg;
      promoStore = store;
    },
    runCommand,
    readAdapterLog,
    callAction,
    signGatewayWebhook,
    installCatalogue,
    startOwnedApp,
    setup,
    teardown,
  };
}
