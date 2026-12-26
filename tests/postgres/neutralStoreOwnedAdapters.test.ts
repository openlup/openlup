import { createHash, createHmac, randomUUID } from 'node:crypto';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env as processEnvironment } from 'node:process';
import { pathToFileURL } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as Identity from '@openlup/platform/identity';
import type { TaxCommitRequestV1, TaxReverseRequestV1 } from '@openlup/platform/tax/contracts';
import type * as Migrations from '@openlup/platform/migrations';
import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { configurations } from '../../examples/neutral-store/owned/store.config.ts';
import type * as ProviderTransport from '../../examples/neutral-store/host/provider-transport.ts';
import type { StoreConfig } from '../../examples/neutral-store/shared/config.ts';
import type { OfferQuote } from '../../examples/neutral-store/shared/offer.ts';
import { buildRoscaDisclosure } from '../../examples/neutral-store/shared/rosca-disclosure.ts';
import { restoreConnectedNativeStore } from '../../server/adapters/postgres/connectedStoreRestore.js';
import { captureStoreJourney } from '../helpers/storeJourney.js';
import { packWorkspaceTarballs } from '../helpers/packWorkspaceTarball.js';
import {
  closePostgres,
  dockerAvailable,
  postgresSetupTimeoutMs,
  postgresTeardownTimeoutMs,
  runPostgresContainer,
  waitForPostgresTcpReady,
  type PostgresContainer,
} from '../helpers/postgresContainer.js';

interface AdapterLogEntry {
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

const providerKind = 'card_gateway';
const ownAccountRef = 'acct_test_us_demo';
const webhookSecret = 'whsec_test_owned_adapters';
const customerEmail = 'owned-adapter-buyer@example.test';
const selection = {
  generation: 'qualified-v2',
  roleMode: 'installer-managed',
  bootstrapLogin: 'postgres',
  migrationLogin: 'starter_install',
  runtimeLogin: 'starter_runtime',
  restoreLogin: 'starter_restore',
} as const;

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

/** Ready-made adapters need a configuration of an earlier release. */
function earlierConfiguration(): StoreConfig {
  const { mode: _mode, ...config } = structuredClone(configurations.supplements!);
  return { ...config, legal: { ...config.legal, demoOnly: true } };
}

function buildUsConfiguration(): StoreConfig {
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

function readAdapterLog(): AdapterLogEntry[] {
  if (!existsSync(adapterLogPath)) return [];
  return readFileSync(adapterLogPath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as AdapterLogEntry);
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = probe.address();
  if (!address || typeof address === 'string') throw new Error('starter_port_required');
  await new Promise<void>((resolveClose, rejectClose) =>
    probe.close(error => (error ? rejectClose(error) : resolveClose())));
  return address.port;
}

// A test blocks while it runs a command. The server closes an idle connection after some seconds, and a request that
// reuses it at that moment is lost with ECONNRESET.
const ownConnection = { Connection: 'close' };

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

function signGatewayWebhook(payload: Record<string, unknown>) {
  const rawBody = Buffer.from(JSON.stringify(payload));
  const stamp = Math.floor(Date.now() / 1000);
  const digest = createHmac('sha256', webhookSecret).update(`${stamp}.${rawBody.toString('utf8')}`).digest('hex');
  return { rawBody, signature: `t=${stamp},v1=${digest}` };
}

beforeAll(async () => {
  if (!await dockerAvailable()) throw new Error('Owned adapter starter proof requires Docker PostgreSQL');
  scratch = mkdtempSync(join(tmpdir(), 'starter-owned-adapters-'));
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
    name: `starter-owned-adapters-${process.pid}`,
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
}, postgresSetupTimeoutMs);

async function installCatalogue(container: PostgresContainer, config: StoreConfig, snapshot = false) {
  if (!await waitForPostgresTcpReady(container.connectionString)) throw new Error('Starter PostgreSQL unavailable');
  const bootstrap = new Pool({ connectionString: container.connectionString });
  await bootstrap.query(`CREATE ROLE starter_install LOGIN INHERIT SUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
    ALTER DATABASE neutral_store OWNER TO starter_install;
    CREATE ROLE starter_runtime LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance';
    CREATE ROLE starter_restore LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD 'synthetic-conformance'`);

  const require = createRequire(join(app, 'package.json'));
  const migrations = await import(/* @vite-ignore */ pathToFileURL(require.resolve('@openlup/platform/migrations')).href) as typeof Migrations;

  const installUrl = new URL(container.connectionString);
  installUrl.username = 'starter_install';
  const openInstaller = () => new Pool({ connectionString: installUrl.toString(), options: migrations.qualifiedPostgresStartupOptions(selection) });
  let installer = openInstaller();
  const runner = migrations.createPlatformPostgresMigrationRunner(
    { connectionString: installUrl.toString() },
    { installation: selection, poolFactory: () => installer },
  );
  await runner.apply();
  expect((await runner.status()).pending).toEqual([]);
  if (snapshot) {
    // Capture a pristine template before any seed, profile or buyer data.
    await installer.end();
    await bootstrap.query('CREATE DATABASE recovery TEMPLATE neutral_store OWNER starter_install');
    installer = openInstaller();
  }
  const url = new URL(container.connectionString);
  url.username = 'starter_runtime';
  const runtimeConnection = url.toString();
  url.password = '';
  url.protocol = 'postgresql:';

  const seed = await import(/* @vite-ignore */ pathToFileURL(join(app, 'installation/install.ts')).href);
  await installer.query("COMMENT ON DATABASE neutral_store IS 'openlup-neutral-store-demo-v1'");
  await seed.applyDemoSeed(config, { connection: installer, installRole: 'starter_install', runtimeRole: 'starter_runtime' });
  await installer.query(
    `INSERT INTO public.payment_capture_time_test_qualification
     VALUES (true, now(), $1, 'signed_webhook', $2)`,
    [providerKind, ownAccountRef],
  );

  return { bootstrap, installer, runtimeConnection, runtimeUrl: url.toString() };
}

async function startOwnedApp(configuration: string, database: string, keyring?: string) {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', 'host/server.ts', '--configuration', configuration, '--port', String(port), '--database-url', database,
      ...(keyring ? ['--quote-acceptance-key-file', keyring] : [])],
    {
      cwd: app,
      env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance',
        ...(keyring ? { PGOPTIONS: '-c lock_timeout=500ms' } : {}) },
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

afterAll(async () => {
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
}, postgresTeardownTimeoutMs);

it('wires owned tax and payment adapters automatically in host startup and lifecycle renewal on PostgreSQL', async () => {
  const usConfig = buildUsConfiguration();
  const firstSku = usConfig.offer.products[0]!.sku;
  const basePayload = {
    locale: 'en',
    email: customerEmail,
    configuration: usConfig.id,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US',
    subdivisionCode: 'NY',
    termsAccepted: true,
    termsRevision: usConfig.legal.revision,
    firstName: 'Example',
    lastName: 'Buyer',
    phone: '2125550101',
    line1: '100 Broadway',
    city: 'New York',
    postalCode: '10005',
    cart: {
      schemaVersion: 1,
      configuration: usConfig.id,
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      lines: [{ sku: firstSku, quantity: 2 }],
    },
  };

  const quoted = await callAction('offer.validate', basePayload);
  expect(quoted.body).toMatchObject({ ok: true });
  const quoteValue = quoted.body.value!;
  expect(Number(quoteValue.taxMinor)).toBeGreaterThan(0);

  const disclosure = buildRoscaDisclosure({
    locale: 'en',
    legalRevision: usConfig.legal.revision,
    money: minor => `$${(minor / 100).toFixed(2)}`,
    cancelPath: '/account#subscriptions',
    quote: {
      ...(quoteValue as unknown as OfferQuote),
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      taxIncluded: false,
    },
  });

  const tamperedDisclosure = await callAction('checkout.create', {
    ...basePayload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: 'Automatic renewal terms: $0.01 every 365 days.',
  });
  expect(tamperedDisclosure.body).toMatchObject({ ok: false, code: 'subscription_disclosure_mismatch' });

  // A first request with an acceptance that this purchase does not take opens no order and no payment.
  const opened = async () => ({
    orders: (await installer!.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows[0].n,
    payments: readAdapterLog().filter(entry => entry.seam === 'payment' && entry.op === 'execute').length,
  });
  const before = await opened();
  expect((await callAction('checkout.create', { ...basePayload, quoteAcceptance: 'not needed', expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure })).body)
    .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
  expect(await opened()).toEqual(before);

  const checkoutKey = randomUUID();
  const created = await callAction('checkout.create', {
    ...basePayload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: disclosure.renderedDisclosure,
  }, '', checkoutKey);
  expect(created.body).toMatchObject({ ok: true });
  const orderId = String(created.body.value!.orderRef);
  expect(created.body.value!.paymentHandoff).toMatchObject({ kind: 'client-confirmed' });
  // A plain tax-exclusive purchase takes no acceptance, so a repeat that adds one is another request.
  expect(quoteValue.quoteAcceptance).toBeNull();
  expect((await callAction('checkout.create', { ...basePayload, quoteAcceptance: 'not needed', expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure }, '', checkoutKey)).body)
    .toMatchObject({ ok: false, code: 'starter_checkout_changed' });
  // Resume from the original tab key alone after losing the create response and cart.
  const executions = () => readAdapterLog().filter(entry => entry.op === 'execute').length;
  const beforeResume = executions();
  const resumed = await callAction('checkout.continuation', { locale: 'en', action: 'resume' }, '', checkoutKey);
  expect(resumed.body.ok).toBe(true);
  expect(resumed.body.value!.orderRef).toBe(orderId);
  expect(resumed.body.value!.total).toEqual(created.body.value!.total);
  expect(created.body.value).not.toHaveProperty('originalReviewAccepted');
  expect(resumed.body.value!.originalReviewAccepted).toBe(true);
  expect(resumed.body.value!.paymentHandoff).toStrictEqual(created.body.value!.paymentHandoff);
  expect(resumed.body.value!.paymentHandoff).not.toHaveProperty('originalReviewAccepted');
  expect(executions()).toBe(beforeResume);

  const initialLogs = readAdapterLog();
  expect(initialLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(initialLogs.some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial')).toBe(true);

  const attemptRow = (await installer!.query(
    `SELECT i.id AS payment_intent_id, i.amount_minor::int AS amount_minor, o.client_id, pa.provider_attempt_id
     FROM public.commerce_settlement_intents i
     JOIN public.commerce_orders o ON o.id = i.order_id
     JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
     WHERE i.order_id = $1::uuid`,
    [orderId],
  )).rows[0] as { payment_intent_id: string; amount_minor: number; client_id: string; provider_attempt_id: string } | undefined;
  expect(attemptRow).toBeTruthy();

  const confirmedCapture = {
    type: 'payment.succeeded',
    createdAt: new Date().toISOString(),
    providerPaymentRef: attemptRow!.provider_attempt_id,
    intentRef: attemptRow!.payment_intent_id,
    amountMinor: attemptRow!.amount_minor,
    currency: 'USD',
    customerRef: 'cus_owned',
  };
  const send = (payload: Record<string, unknown>) => {
    const webhook = signGatewayWebhook(payload);
    return fetch(`${baseURL}/api/webhooks/${providerKind}`, {
      method: 'POST',
      headers: { Host: new URL(baseURL).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature },
      body: webhook.rawBody,
    });
  };
  const missingMethod = { ...confirmedCapture, id: `evt_gap_${randomUUID().slice(0, 8)}` };
  const complete = { ...confirmedCapture, paymentMethodRef: 'pm_owned_saved', setupFutureUsage: 'off_session',
    id: `evt_init_${randomUUID().slice(0, 8)}` };
  const read = async () => (await callAction('checkout.read', { orderRef: orderId, token: created.body.value!.token })).body;
  expect((await send(missingMethod)).status).toBe(200);
  expect((await installer!.query('SELECT order_id FROM public.subscription_paid_activation_gaps WHERE order_id=$1', [orderId])).rows)
    .toEqual([{ order_id: orderId }]);
  expect(await read()).toMatchObject({ ok: true, value: { status: 'paid', activationPending: true } });
  const secondEvent = { ...complete, id: 'evt_second_complete', createdAt: new Date().toISOString() };
  for (const delivery of [complete, complete, secondEvent, missingMethod]) expect((await send(delivery)).status).toBe(200);
  expect(await read()).toMatchObject({ ok: true, value: { status: 'paid' } });
  expect((await read()).value?.activationPending).toBeUndefined();
  expect((await installer!.query(`SELECT a.rendered_disclosure FROM public.subscription_terms_acceptances a
    JOIN public.subscription_activations s USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderId])).rows)
    .toEqual([{ rendered_disclosure: disclosure.renderedDisclosure }]);
  expect(readAdapterLog().filter(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial')).toHaveLength(1);

  const postWebhookLogs = readAdapterLog();
  expect(postWebhookLogs.some(entry => entry.seam === 'tax' && entry.op === 'commit')).toBe(true);

  const activated = (await installer!.query(
    `SELECT s.id AS subscription_id, s.status, t.settlement_channel_key
     FROM public.subscription_activations sa
     JOIN public.subscriptions s ON s.id = sa.subscription_id
     JOIN public.subscription_renewal_terms t ON t.subscription_id = s.id
     WHERE sa.order_id = $1::uuid`,
    [orderId],
  )).rows[0] as { subscription_id: string; status: string; settlement_channel_key: string } | undefined;
  expect(activated).toMatchObject({ status: 'active', settlement_channel_key: providerKind });

  const dueCycleAt = new Date(Date.now() - 2 * 60_000).toISOString();
  await installer!.query(
    `UPDATE public.subscription_cycles
        SET scheduled_at = $2::timestamptz - interval '28 days', updated_at = now()
      WHERE subscription_id = $1::uuid`,
    [activated!.subscription_id, dueCycleAt],
  );
  await installer!.query(
    `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid`,
    [activated!.subscription_id, dueCycleAt],
  );

  // Run the renewal and the next host against the proposed threshold. The original host stays on $100.
  runCommand(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { previewShippingChange } from './host/shipping-change.ts';
    import { selectConfiguration } from './owned/store.config.ts';
    const file = 'owned/store.config.ts';
    const { candidate } = previewShippingChange({ config: selectConfiguration('us-owned'),
      source: readFileSync(file, 'utf8'), owner: 'default', base: 'fixture', target: 6000 });
    writeFileSync(file, candidate);
  `]);
  expect(quoteValue.shippingMinor).toBe(500);
  const logCountBeforeRenewal = readAdapterLog().length;
  const renewalStdout = runCommand(
    process.execPath,
    ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl, '--diagnostics'],
    app,
    { PGPASSWORD: 'synthetic-conformance' },
  );
  const renewalResult = JSON.parse(renewalStdout.trim().split('\n').at(-1)!) as {
    retries: unknown[];
    renewals: Array<{ status: string }>;
    diagnostics: { state: string; checked: number; errors: number };
  };
  expect(renewalResult.diagnostics).toMatchObject({ state: 'completed', checked: 1, errors: 0 });
  expect(renewalResult.retries).toEqual([]);
  expect(renewalResult.renewals).toHaveLength(1);
  const renewalStatus = renewalResult.renewals[0]?.status;
  if (renewalStatus !== 'succeeded' && renewalStatus !== 'awaiting_provider') {
    throw new Error(`Renewal failed: ${JSON.stringify({ renewalResult, logs: readAdapterLog().slice(logCountBeforeRenewal) })}`);
  }

  const renewalLogs = readAdapterLog().slice(logCountBeforeRenewal);
  const renewalIntentLog = renewalLogs.find(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'off_session');
  expect(renewalIntentLog?.id).toBeTruthy();
  expect(renewalIntentLog?.amount).toBe(quoteValue.totalMinor);
  expect(renewalLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);

  if (renewalStatus === 'awaiting_provider') {
    const renewalAttempt = (await installer!.query(
      `SELECT o.id AS order_id, o.client_id, o.total_amount_minor::int AS amount_minor, i.id AS payment_intent_id,
              COALESCE(op.external_attempt_ref, pa.provider_attempt_id) AS provider_attempt_id
       FROM public.subscription_renewal_operations op
       JOIN public.commerce_orders o ON o.renewal_operation_id = op.id
       JOIN public.commerce_settlement_intents i ON i.order_id = o.id
       LEFT JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
       WHERE op.subscription_id = $1::uuid
       ORDER BY op.created_at DESC LIMIT 1`,
      [activated!.subscription_id],
    )).rows[0] as {
      order_id: string;
      client_id: string;
      amount_minor: number;
      payment_intent_id: string;
      provider_attempt_id: string | null;
    } | undefined;
    expect(renewalAttempt).toBeTruthy();

    const renewalWebhook = signGatewayWebhook({
      id: `evt_ren_${randomUUID().slice(0, 8)}`,
      type: 'payment.succeeded',
      createdAt: new Date().toISOString(),
      providerPaymentRef: renewalAttempt!.provider_attempt_id ?? renewalIntentLog!.id!,
      intentRef: renewalAttempt!.payment_intent_id,
      amountMinor: renewalAttempt!.amount_minor,
      currency: 'USD',
      customerRef: 'cus_owned',
      paymentMethodRef: 'pm_owned_saved',
    });
    const renewalWebhookResponse = await fetch(`${baseURL}/api/webhooks/${providerKind}`, {
      method: 'POST',
      headers: {
        Host: new URL(baseURL).host,
        ...ownConnection, 'Content-Type': 'application/json',
        'x-card-gateway-signature': renewalWebhook.signature,
      },
      body: renewalWebhook.rawBody,
    });
    if (renewalWebhookResponse.status !== 200) {
      throw new Error(`Renewal webhook failed ${renewalWebhookResponse.status}: ${await renewalWebhookResponse.text()}`);
    }
    const opState = (await installer!.query(
      `SELECT state FROM public.subscription_renewal_operations WHERE subscription_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
      [activated!.subscription_id],
    )).rows[0] as { state: string } | undefined;
    expect(opState?.state).toBe('succeeded');
    expect(readAdapterLog().filter(entry => entry.seam === 'tax' && entry.op === 'commit').length).toBeGreaterThanOrEqual(2);
  }

  const ordersCount = (await installer!.query(
    `SELECT count(*)::int AS n FROM public.commerce_orders WHERE id <> $1::uuid`,
    [orderId],
  )).rows[0] as { n: number };
  expect(ordersCount.n).toBe(1);
}, 120_000);

it('wires owned tax and payment adapters from providerBindings in host startup, lifecycle renewal, and direct renewal on PostgreSQL', async () => {
  const usConfig = buildUsConfiguration();
  const firstSku = usConfig.offer.products[0]!.sku;
  const futureSubRow = (await installer!.query(
    `SELECT id FROM public.subscriptions WHERE status = 'active' ORDER BY created_at ASC LIMIT 1`,
  )).rows[0] as { id: string } | undefined;
  expect(futureSubRow).toBeTruthy();

  const slotApp = join(scratch, 'slot-app');
  cpSync(app, slotApp, { recursive: true });
  rmSync(join(slotApp, '.context'), { recursive: true, force: true });
  renameSync(join(slotApp, 'owned/tax-adapter.ts'), join(slotApp, 'owned/slot-tax.ts'));
  renameSync(join(slotApp, 'owned/payment-rail.ts'), join(slotApp, 'owned/slot-payment.ts'));
  writeFileSync(
    join(slotApp, 'owned/payment-rail.ts'),
    `export const ownedPaymentAdapters = [];\nexport const ownedPaymentElement = undefined;\n`,
  );
  writeFileSync(
    join(slotApp, 'owned/host-mount.ts'),
    `import { taxQuoteAdapter } from './slot-tax.ts';
import { ownedPaymentAdapters } from './slot-payment.ts';

export const storeOperations = [];
export const providerWebhookRoutes = [];
export const providerBindings = {
  paymentAdapter: ownedPaymentAdapters[0],
  taxAdapter: taxQuoteAdapter,
  paymentRailMode: 'live' as const,
};
`,
  );
  writeFileSync(adapterLogPath, '');

  const slotPort = await freePort();
  const slotChild = spawn(
    process.execPath,
    ['--experimental-strip-types', 'host/server.ts', '--configuration', 'us-owned', '--port', String(slotPort), '--database-url', runtimeUrl,
      '--quote-acceptance-key-file', join(scratch, 'us-quote-key.json')],
    {
      cwd: slotApp,
      env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(slotChild);
  let errorText = '';
  slotChild.stderr!.on('data', chunk => { errorText += String(chunk); });
  await Promise.race([
    once(slotChild.stdout!, 'data'),
    once(slotChild, 'exit').then(() => { throw new Error('starter_slot_host_start_failed ' + errorText.slice(-800)); }),
    new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('starter_slot_host_start_timeout')), 15_000); timer.unref(); }),
  ]);
  const slotOrigin = `http://127.0.0.1:${slotPort}`;

  const payload = {
    locale: 'en',
    email: customerEmail,
    configuration: usConfig.id,
    acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US',
    subdivisionCode: 'CA',
    termsAccepted: true,
    termsRevision: usConfig.legal.revision,
    firstName: 'Slot',
    lastName: 'Buyer',
    phone: '2125550102',
    line1: '200 Market St',
    city: 'San Francisco',
    postalCode: '94105',
    cart: {
      schemaVersion: 1,
      configuration: usConfig.id,
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      lines: [{ sku: firstSku, quantity: 2 }],
    },
  };

  const quoted = await callAction('offer.validate', payload, '', randomUUID(), slotOrigin);
  expect(quoted.body, JSON.stringify({ status: quoted.response.status, body: quoted.body, stderr: errorText.slice(-1200) })).toMatchObject({ ok: true });
  const quoteValue = quoted.body.value!;
  expect(Number(quoteValue.taxMinor)).toBeGreaterThan(0);

  const disclosure = buildRoscaDisclosure({
    locale: 'en',
    legalRevision: usConfig.legal.revision,
    money: minor => `$${(minor / 100).toFixed(2)}`,
    cancelPath: '/account#subscriptions',
    quote: {
      ...(quoteValue as unknown as OfferQuote),
      mode: 'subscription',
      cadenceDays: usConfig.offer.defaultCadenceDays,
      taxIncluded: false,
    },
  });

  const created = await callAction('checkout.create', {
    ...payload,
    quoteAcceptance: quoteValue.quoteAcceptance,
    expectedTotal: quoteValue.expectedTotal,
    disclosureVersion: disclosure.disclosureVersion,
    renderedDisclosure: disclosure.renderedDisclosure,
  }, '', randomUUID(), slotOrigin);
  expect(created.body, JSON.stringify({ status: created.response.status, body: created.body, stderr: errorText.slice(-1200) })).toMatchObject({ ok: true });
  expect(quoteValue.shippingMinor).toBe(0);
  const slotOrderId = String(created.body.value!.orderRef);
  // The tax-exclusive draft keeps its original contact in the same transaction.
  expect((await installer!.query("SELECT metadata#>>'{starterContact,origin}' AS origin FROM public.commerce_orders WHERE id=$1", [slotOrderId])).rows)
    .toEqual([{ origin: slotOrigin }]);
  expect(readAdapterLog().some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(readAdapterLog().some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'initial' && entry.mode === 'live')).toBe(true);

  const attemptRow = (await installer!.query(
    `SELECT i.id AS payment_intent_id, i.amount_minor::int AS amount_minor, pa.provider_attempt_id
     FROM public.commerce_settlement_intents i
     JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id = i.id
     WHERE i.order_id = $1::uuid`,
    [slotOrderId],
  )).rows[0] as { payment_intent_id: string; amount_minor: number; provider_attempt_id: string } | undefined;
  expect(attemptRow).toBeTruthy();

  const initWebhook = signGatewayWebhook({
    id: `evt_slot_init_${randomUUID().slice(0, 8)}`,
    type: 'payment.succeeded',
    createdAt: new Date().toISOString(),
    providerPaymentRef: attemptRow!.provider_attempt_id,
    intentRef: attemptRow!.payment_intent_id,
    amountMinor: attemptRow!.amount_minor,
    currency: 'USD',
    customerRef: 'cus_slot_owned',
    paymentMethodRef: 'pm_slot_saved',
    setupFutureUsage: 'off_session',
  });
  const initWebhookResp = await fetch(`${slotOrigin}/api/webhooks/${providerKind}`, {
    method: 'POST',
    headers: { Host: new URL(slotOrigin).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': initWebhook.signature },
    body: initWebhook.rawBody,
  });
  expect(initWebhookResp.status).toBe(200);
  expect(readAdapterLog().some(entry => entry.seam === 'tax' && entry.op === 'commit')).toBe(true);

  const slotSub = (await installer!.query(
    `SELECT s.id AS subscription_id FROM public.subscription_activations sa
     JOIN public.subscriptions s ON s.id = sa.subscription_id WHERE sa.order_id = $1::uuid`,
    [slotOrderId],
  )).rows[0] as { subscription_id: string } | undefined;
  expect(slotSub).toBeTruthy();

  const dueAt = new Date(Date.now() - 2 * 60_000).toISOString();
  await installer!.query(
    `UPDATE public.subscription_cycles SET scheduled_at = $2::timestamptz - interval '28 days', updated_at = now() WHERE subscription_id = $1::uuid`,
    [slotSub!.subscription_id, dueAt],
  );
  await installer!.query(
    `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now() WHERE id = $1::uuid`,
    [slotSub!.subscription_id, dueAt],
  );

  // R-17 refreshProviderMethods loads due subscriptions only (ignores non-due future subscriptions).
  const { loadDueProviderMethods } = await import(/* @vite-ignore */ pathToFileURL(join(slotApp, 'host/scheduled-renewal.ts')).href);
  const dueMethods = await loadDueProviderMethods(runtime!, new Date().toISOString());
  expect(dueMethods.has(slotSub!.subscription_id)).toBe(true);
  expect(dueMethods.has(futureSubRow!.id)).toBe(false);

  const beforeRenewalLogs = readAdapterLog().length;
  const renewalOutput = JSON.parse(runCommand(
    process.execPath,
    ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl, '--diagnostics'],
    slotApp,
    { PGPASSWORD: 'synthetic-conformance' },
  )) as { renewals: Array<{ subscriptionId: string; status: string }>; diagnostics?: { state: string } };
  expect(renewalOutput.renewals).toHaveLength(1);
  expect(renewalOutput.renewals[0]).toMatchObject({ subscriptionId: slotSub!.subscription_id, status: 'awaiting_provider' });
  const afterRenewalLogs = readAdapterLog().slice(beforeRenewalLogs);
  expect(afterRenewalLogs.some(entry => entry.seam === 'tax' && entry.op === 'quote')).toBe(true);
  expect(afterRenewalLogs.some(entry => entry.seam === 'payment' && entry.op === 'execute' && entry.flow === 'off_session' && entry.mode === 'live')).toBe(true);

  // The CA fixture taxes merchandise and shipping at 7.25%. A $1 saving cannot offset $5 in shipping.
  const oneTime = { ...payload, cart: { ...payload.cart, mode: 'one_time', cadenceDays: null, lines: [{ sku: firstSku, quantity: 1 }] } };
  for (const [price, benefit, discountMinor, shippingMinor, taxMinor] of [
    [6499, 500, 500, 500, 471], [6500, 500, 500, 0, 435], [6501, 500, 500, 0, 435], [6000, 100, 0, 0, 435],
  ] as const) {
    const id = randomUUID();
    const definition = fixedPromotion(id, benefit);
    expect((await installer!.query(`UPDATE public.price_entries p SET unit_price_minor = $2
      FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id = l.id AND l.region_code = 'US' AND l.status = 'active'
      AND p.variant_id = sku.id AND p.mode = 'one_time' AND sku.sku = $1`, [firstSku, price])).rowCount).toBe(1);
    await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)', [id, definition]);
    try {
      expect((await callAction('offer.validate', oneTime)).body).toMatchObject({ ok: true, value: { shippingMinor: 500, discountMinor: benefit } });
      const { body } = await callAction('offer.validate', oneTime, '', randomUUID(), slotOrigin);
      const totalMinor = price - discountMinor + shippingMinor + taxMinor;
      expect(body).toMatchObject({ ok: true, value: { subtotalMinor: price, discountMinor, shippingMinor, taxMinor, totalMinor } });
      const { expectedTotal, quoteAcceptance } = body.value!;
      const order = await callAction('checkout.create', { ...oneTime, expectedTotal, quoteAcceptance }, '', randomUUID(), slotOrigin);
      expect(order.body).toMatchObject({ ok: true, value: { total: { amountMinor: totalMinor, currency: 'USD' } } });
      expect((await installer!.query(`SELECT total_amount_minor::int AS total, tax_minor FROM public.commerce_orders WHERE id=$1`,
        [order.body.value!.orderRef])).rows).toEqual([{ total: totalMinor, tax_minor: taxMinor }]);
    } finally {
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
    }
  }
}, 120_000);

function fixedPromotion(id: string, benefit: number, extraSku?: string) {
  return { id, name: 'Fixed saving', status: 'active', code: null, trigger_type: 'automatic',
    discount_type: 'fixed_amount', discount_value: benefit, applies_to_kind: 'order_total',
    applies_to_payload: extraSku ? { cart_mode: 'mixed_extra', sku: extraSku } : { cart_mode: 'one_time' },
    stacking_rule: 'exclusive', eligibility: {}, region_availability: ['US'], valid_from: '2000-01-01T00:00:00.000Z',
    valid_to: null, redemption_limit_global: null, redemption_limit_per_customer: null, promotion_engine_version: 'promotion-engine.v2',
    benefit_lane: 'product', benefit_kind: 'fixed_amount', benefit_value_bps: null, benefit_value_minor: benefit, v2_mirror_of: null };
}

async function setPrice(sku: string, price: number) {
  expect((await installer!.query(`UPDATE public.price_entries p SET unit_price_minor = $2
    FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id = l.id AND l.region_code = 'US' AND l.status = 'active'
    AND p.variant_id = sku.id AND p.mode = 'one_time' AND sku.sku = $1`, [sku, price])).rowCount).toBe(1);
}

it('reviews mixed US lines with separate CA tax, net renewals and no order or payment', async () => {
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const [main, sample] = config.offer.products.map(product => product.sku);
  const require = createRequire(join(app, 'package.json'));
  const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(file).href);
  const { createNativeQuoteService } = await load(join(app, 'host/quote-composition.ts'));
  const { createUsTaxLifecycleBridge } = await load(join(app, 'host/us-exclusive-tax.ts'));
  const { createStarterPersonalDataRegistry } = await load(join(app, 'host/native-composition.ts'));
  const { createPostgresRoleFreeTransactionLane } = await load(require.resolve('@openlup/platform/data'));
  const lifecycle = createUsTaxLifecycleBridge({ config });
  const bindings = { ...lifecycle, pool: runtime, privacyRegistry: createStarterPersonalDataRegistry(),
    lane: createPostgresRoleFreeTransactionLane({ connectionString: runtimeUrl }, { pool: runtime }) };
  const keyring = { current: randomUUID() };
  const quotes = createNativeQuoteService(runtime, {}, keyring, bindings);
  const context = { config, actor: { customerRef: null } };
  const subscription = { offerVersion: 'classic', cadenceDays: 28 };
  const renew = { sku: main, mode: 'subscription', lineKey: 'renew', quantity: 1 };
  const once = { sku: sample, mode: 'one_time', lineKey: 'extra', quantity: 1 };
  const payload = { configuration: config.id, email: customerEmail, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', line1: '200 Market St', city: 'San Francisco', postalCode: '94105',
    cart: { schemaVersion: 2, configuration: config.id, subscription, lines: [renew, once] } };
  const counters = async () => (await installer!.query(`SELECT (SELECT count(*) FROM public.commerce_orders) AS orders,
    (SELECT count(*) FROM public.fulfillment_inventory_reservations) AS holds`)).rows[0];
  const before = await counters(), payments = readAdapterLog().length;
  await setPrice(main!, 5264); // 5% off, rounded down to the nearest 10 cents.
  for (const [extra, shipping, extraTax, shippingTax, total] of [
    [999, 500, 72, 36, 6970], [1000, 0, 73, 0, 6436], [1001, 0, 73, 0, 6437],
  ] as const) {
    await setPrice(sample!, extra);
    const observed = await quotes.quote(payload, context);
    expect(quotes.public(observed)).toMatchObject({
      lines: [{ ...renew, unitMinor: 5000 }, { ...once, unitMinor: extra }],
      subtotalMinor: 5000 + extra, shippingMinor: shipping, taxMinor: 363 + extraTax + shippingTax, totalMinor: total,
      renewalSchedule: { nextTotalMinor: 5500, nextShippingMinor: 500, regularTotalMinor: 5500, regularShippingMinor: 500 },
    });
    expect(observed.snapshot.quote.context.taxPostingSnapshot).toMatchObject({
      lines: [{ lineKey: 'renew', taxMinor: 363 }, { lineKey: 'extra', taxMinor: extraTax }], shipping: { taxMinor: shippingTax },
    });
  }
  const both = { ...payload, cart: { ...payload.cart, lines: [renew, { ...once, sku: main }] } };
  // The extra alone receives the saving. Compare the whole shipment before calculating tax by line.
  for (const [extra, benefit, discountMinor, shippingMinor, extraTax, shippingTax] of [
    [1000, 100, 0, 0, 73, 0], [1499, 500, 500, 500, 72, 36],
    [1500, 500, 500, 0, 73, 0], [1501, 500, 500, 0, 73, 0],
  ] as const) {
    const id = randomUUID();
    const definition = fixedPromotion(id, benefit, sample);
    await setPrice(sample!, extra);
    await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)', [id, definition]);
    try {
      const observed = await quotes.quote(payload, context);
      const taxMinor = 363 + extraTax + shippingTax;
      expect(quotes.public(observed)).toMatchObject({
        subtotalMinor: 5000 + extra, discountMinor, shippingMinor, taxMinor,
        totalMinor: 5000 + extra - discountMinor + shippingMinor + taxMinor,
        renewalSchedule: { nextTotalMinor: 5500, regularTotalMinor: 5500 },
      });
      expect(observed.snapshot.quote.context.taxPostingSnapshot).toMatchObject({
        lines: [{ lineKey: 'renew', netMinor: 5000, taxMinor: 363 },
          { lineKey: 'extra', netMinor: extra - discountMinor, taxMinor: extraTax }], shipping: { taxMinor: shippingTax },
      });
      expect(observed.expectedOneTimePromotion).toEqual(discountMinor ? definition : undefined);
      expect(observed.snapshot.quote.context.allocations ?? []).toMatchObject(discountMinor
        ? [{ lineKey: 'extra', adjustmentRef: id, basisReductionMinor: discountMinor }] : []);
      if (extra === 1500) {
        // The extra is a different SKU. A same-price replacement must also invalidate this quote.
        const { quote } = observed.snapshot;
        const draft = { ...quote, totals: quote, context: { ...quote.context,
          termsDisclosure: { ...quotes.public(observed).renewalNotice, pricingMode: 'net_fixed', acceptedAt: new Date().toISOString() } } };
        const admission = await installer!.connect();
        const admit = () => admission.query(`SELECT public.commerce_checkout_us_mixed_v1($1,(identity->>'clientId')::uuid)
          FROM public.tax_calculations WHERE calculation_id=$2`, [draft, quote.context.taxCalculationId]);
        try {
          await admission.query('BEGIN');
          expect((await admit()).rowCount).toBe(1);
          const editor = await installer!.connect();
          try {
            await editor.query('BEGIN');
            await expect(editor.query('LOCK TABLE public.price_entries IN ROW EXCLUSIVE MODE NOWAIT'))
              .rejects.toMatchObject({ code: '55P03' });
          } finally {
            await editor.query('ROLLBACK');
            editor.release();
          }
          for (const replaceEntry of [true, false]) {
            await admission.query('SAVEPOINT price_change');
            expect((await admission.query(`UPDATE public.price_entries p
              SET id=CASE WHEN $2 THEN gen_random_uuid() ELSE p.id END, unit_price_minor=CASE WHEN $2 THEN 1500 ELSE 1501 END
              FROM public.price_lists l, public.catalog_skus sku WHERE p.price_list_id=l.id AND l.region_code='US' AND l.status='active'
              AND p.variant_id=sku.id AND p.mode='one_time' AND sku.sku=$1`, [sample, replaceEntry])).rowCount).toBe(1);
            await expect(admit()).rejects.toMatchObject({ code: '22023', message: 'commerce_order_draft_catalog_price_changed' });
            await admission.query('ROLLBACK TO SAVEPOINT price_change');
          }
        } finally {
          await admission.query('ROLLBACK');
          admission.release();
        }
        expect((await quotes.quote(both, context)).projection.discountMinor).toBe(0);
        const { createPostgresAcquisitionCheckoutPersistence } = await load(require.resolve('@openlup/platform/commerce/server/native-checkout'));
        const { createAcquisitionFinancialPolicy } = await load(join(app, 'owned/acquisition-policy.ts'));
        let revised = false;
        const port = createPostgresAcquisitionCheckoutPersistence({ async connect() {
          const db = await runtime!.connect();
          return { release: () => db.release(), async query(sql: string, values: unknown[]) {
            const result = await db.query(sql, values);
            // Commit a same-price revision from another connection after the admission read and before the lock.
            if (!revised && sql.includes('FROM public.commerce_promotion_definitions ORDER BY')) {
              await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
                [id, { ...definition, name: 'Revised' }]);
              revised = true;
            }
            return result;
          } };
        } }, { regionCode: 'US', financialPolicy: createAcquisitionFinancialPolicy(), isAcquisitionDiscount: () => false,
          expectedOneTimePromotion: observed.expectedOneTimePromotion, requireNoAcquisition: { promotionId: `demo-acquisition:${config.id}` } });
        const submit = () => port.createExclusiveOrderDraft({ idempotencyKey: randomUUID(), quoteSnapshot: observed.snapshot });
        await expect(submit()).rejects.toThrow('acquisition_terms_changed');
        expect(revised).toBe(true);
        await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false,definition=$2 WHERE promotion_id=$1', [id, definition]);
        await expect(submit()).rejects.toThrow('acquisition_terms_changed');
        expect((await installer!.query('SELECT 1 FROM public.commerce_promotion_claims WHERE promotion_id=$1', [id])).rows).toEqual([]);
      }
    } finally {
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
    }
  }
  const original = await quotes.quote(both, context);
  expect(original.projection.lines).toMatchObject([{ ...renew, unitMinor: 5000 }, { ...once, sku: main, unitMinor: 5264 }]);
  const reviewed = { quoteAcceptance: original.token };
  quotes.verify(await quotes.quote(both, context, undefined, new Date(Date.now() + 1000).toISOString()), reviewed);
  // A one-time net price is chosen at the quote time too. No price was valid at this earlier time.
  const onlyOnce = { ...payload, cart: { schemaVersion: 1, configuration: config.id, mode: 'one_time', cadenceDays: null,
    lines: [{ sku: main, quantity: config.offer.minUnits }] } };
  expect((await quotes.quote(onlyOnce, context)).projection.lines).toMatchObject([{ sku: main, unitMinor: 5264 }]);
  await expect(quotes.quote(onlyOnce, context, undefined, '1999-01-01T00:00:00.000Z')).rejects.toThrow('base_price_not_found');
  // The review ends at the time of the new quote. The application clock does not end it early or keep it open.
  const { validUntil } = quotes.public(original);
  // The browser gets the database time that judges this end, also when the application clock is wrong.
  for (const minutes of [-60, -2, 0, 2, 60]) {
    const real = Date.now, wrong = vi.spyOn(Date, 'now').mockImplementation(() => real() + minutes * 60_000);
    try {
      const skewed = await quotes.quote(both, context), offer = quotes.public(skewed);
      expect(offer.observedAt).toBe(new Date(skewed.atTime!).toISOString());
      expect(Math.abs(Date.parse(offer.observedAt as string) - real())).toBeLessThan(30_000);
      // The tax date is the earlier of the two times, so tax can be posted when the application clock is behind.
      const { rows: [tax] } = await installer!.query("SELECT pin#>>'{request,input,taxDate}' AS date FROM public.tax_calculations WHERE calculation_id=$1",
        [skewed.snapshot.quote.context!.taxCalculationId]);
      expect(Math.abs(Date.parse(tax.date) - real() - Math.min(minutes, 0) * 60_000)).toBeLessThan(30_000);
    } finally { wrong.mockRestore(); }
  }
  const late = await quotes.quote(both, context, undefined, validUntil);
  expect(() => quotes.verify(late, reviewed)).toThrow('starter_quote_refresh_required');
  // An exact retry works from the stored quote without a clock. Judging another review needs a time, and has none without it.
  const reads: string[] = [];
  const timeless = createNativeQuoteService({ query: (sql: string, values?: unknown[]) => {
    reads.push(sql);
    return runtime!.query(sql, values);
  } }, {}, keyring, bindings);
  const replayed = await timeless.quote(both, context, original.snapshot);
  expect(replayed.projection).toEqual(original.projection);
  expect(reads.filter(sql => sql.includes('clock_timestamp'))).toEqual([]);
  expect(() => timeless.verify(replayed, reviewed)).toThrow('starter_quote_refresh_required');
  timeless.verify(await timeless.quote(both, context, original.snapshot, original.atTime), reviewed);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(validUntil));
  try {
    quotes.verify(original, reviewed);
  } finally { clock.mockRestore(); }
  for (const change of [{ ...both, line1: '202 Market St' }, { ...both, cart: { ...both.cart, lines: [
    { ...renew, mode: 'one_time' }, { ...once, sku: main, mode: 'subscription' },
  ] } }]) {
    const next = await quotes.quote(change, context);
    expect(next.projection.totalMinor).toBe(original.projection.totalMinor);
    expect(() => quotes.verify(next, reviewed)).toThrow('starter_quote_refresh_required');
  }
  const preview = quotes.public(await quotes.quote({ ...both, subdivisionCode: undefined }, context));
  expect(preview).toMatchObject({ quoteAcceptance: null, subtotalMinor: 10264, renewalSchedule: { nextTotalMinor: 5500 } });
  expect(preview).not.toHaveProperty('taxMinor');
  // Tax is asked only for the whole address of the buyer. Any missing part gives the answer without a state.
  const taxQuote = vi.spyOn(bindings.taxAdapter, 'quote');
  const { line1: _street, city: _city, postalCode: _postalCode, ...stateOnly } = both;
  for (const partial of [stateOnly, { ...both, line1: undefined }, { ...both, city: ' ' }, { ...both, postalCode: '' }]) {
    const estimate = quotes.public(await quotes.quote(partial, context));
    expect(Object.keys(estimate).sort()).toEqual(Object.keys(preview).sort());
    expect(estimate).toMatchObject({ quoteAcceptance: null, totalMinor: preview.totalMinor, quoteView: preview.quoteView });
  }
  expect(taxQuote).not.toHaveBeenCalled();
  const whole = quotes.public(await quotes.quote({ ...both, line1: '203 Market St' }, context));
  expect(whole).toMatchObject({ totalMinor: original.projection.totalMinor, quoteAcceptance: expect.any(String) });
  expect(taxQuote.mock.calls).toMatchObject([[{ input: { destination: { address: {
    line1: '203 Market St', city: 'San Francisco', subdivisionCode: 'CA', postalCode: '94105', countryCode: 'US' } } } }]]);
  await expect(quotes.quote({ ...payload, cart: { ...payload.cart, lines: [renew, { ...once, lineKey: 'renew' }] } }, context))
    .rejects.toThrow('cart_invalid');
  bindings.taxAdapter = { ...bindings.taxAdapter, quote: async () => ({ kind: 'unavailable', code: 'tax_adapter_unavailable', effect: 'none' }) };
  await expect(quotes.quote({ ...payload, line1: '204 Market St' }, context)).rejects.toThrow('tax_adapter_unavailable');
  expect(await counters()).toEqual(before);
  expect(readAdapterLog()).toHaveLength(payments);
  expect(lifecycle.stats().commits).toBe(0);
});

it('retains the verified channel and one consent through a promotional purchase, restart and provider redelivery', async () => {
  // The US fixture bars acquisition discounts. The second local database keeps the
  // tax-inclusive catalogue and its scheduled population independent.
  const promo = earlierConfiguration();
  promoContainer = await runPostgresContainer({
    name: `starter-owned-promo-${process.pid}`, database: 'neutral_store', password: 'synthetic-conformance',
  });
  promoStore = await installCatalogue(promoContainer, promo);
  const { installer: owner, runtimeUrl: endpoint, runtimeConnection } = promoStore;
  const keyring = join(scratch, 'quote-keyring.private.json');
  writeFileSync(keyring, JSON.stringify({ current: randomUUID() }), { mode: 0o600 });
  const origin = await startOwnedApp(promo.id, endpoint, keyring);
  const before = readAdapterLog().length;
  const cart = { schemaVersion: 1, configuration: promo.id, mode: 'subscription', cadenceDays: 56,
    lines: promo.offer.products.slice(0, 2).map(({ sku }) => ({ sku, quantity: 1 })) };
  const request = { locale: 'en', configuration: promo.id, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: promo.market.country, email: 'promotion@example.test', firstName: 'Example', lastName: 'Buyer',
    phone: '00000', line1: '1 Example Lane', city: 'Example', postalCode: '00000', cart,
    termsAccepted: true, termsRevision: promo.legal.revision };
  const call = async (operation: string, body: Record<string, unknown>) =>
    (await callAction(operation, body, '', randomUUID(), origin)).body;
  const quoted = await call('offer.validate', request);
  expect(quoted.code).toBeUndefined();
  expect(quoted).toMatchObject({ ok: true, value: { totalMinor: 6384,
    renewalSchedule: { nextTotalMinor: 7392, regularTotalMinor: 7970, regularCadenceDays: 28 } } });
  const offer = quoted.value!;
  const notice = offer.renewalNotice as { disclosureVersion: string; renderedDisclosure: string };
  const created = await call('checkout.create', { ...request,
    disclosureVersion: notice.disclosureVersion, renderedDisclosure: notice.renderedDisclosure,
    expectedTotal: offer.expectedTotal, quoteAcceptance: offer.quoteAcceptance });
  expect(created.code).toBeUndefined();
  expect(created).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
  const orderId = created.value!.orderRef;
  const { rows: [attempt] } = await owner.query(`SELECT i.id, pa.provider_attempt_id
    FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id
    WHERE i.order_id=$1`, [orderId]);
  const captured = { id: 'evt_promo', type: 'payment.succeeded', createdAt: new Date().toISOString(),
    providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id, amountMinor: 6384, currency: 'XTS',
    customerRef: 'cus_promo', paymentMethodRef: 'pm_promo', setupFutureUsage: 'off_session' };
  type Capture = Omit<typeof captured, 'setupFutureUsage' | 'paymentMethodRef' | 'customerRef'>;
  const deliver = async (host: string, event: Capture = captured) => {
    const webhook = signGatewayWebhook(event);
    const response = await fetch(`${host}/api/webhooks/${providerKind}`, { method: 'POST',
      headers: { Host: new URL(host).host, ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature },
      body: webhook.rawBody, signal: AbortSignal.timeout(10_000) });
    return response.status;
  };
  // Only the acceptance insert times out. The payment and activation already
  // committed in the separate local app process stay visible to a new one.
  const blocker = await owner.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
    expect(await deliver(origin)).toBe(503);
    expect(await call('checkout.read', { orderRef: orderId, token: created.value!.token }))
      .toMatchObject({ ok: true, value: { status: 'paid', activationPending: true } });
    expect((await owner.query(`SELECT s.state, t.subscription_id, a.order_id
      FROM public.subscription_activations s LEFT JOIN public.subscription_renewal_terms t USING (subscription_id)
      LEFT JOIN public.subscription_terms_acceptances a ON a.order_id=s.order_id WHERE s.order_id=$1`, [orderId])).rows)
      .toEqual([{ state: 'active', subscription_id: null, order_id: null }]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
  // The original charge is settled, but the terms write failed after activation.
  // Read through the installed account and operator boundaries without retrying payment.
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
  const { listPaidActivationGaps } = await installed('host/acquisition-predecessors.ts');
  const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
  const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
  const { orderFacts } = await installed('shared/account-client.ts');
  const principalRef = randomUUID(), operatorRef = randomUUID();
  await owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [principalRef,request.email]);
  const { rows: [client] } = await owner.query(`UPDATE public.clients SET principal_id=$2
    WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1) RETURNING id`, [orderId,principalRef]);
  const runtime = new Pool({ connectionString: promoStore.runtimeConnection });
  const host = await composeNativeBindings(promoStore.runtimeConnection, { secureCookies: false, originFor: () => null },
    promo, { current: randomUUID() }, undefined, { captureDirectory: join(scratch, 'promo-mail') });
  const admin = composeAdminPortalActions({ pool: runtime, authorizeOperator: async () => true });
  const customer = { config: promo, actor: { principalRef, customerRef: client.id }, commandKey: randomUUID() };
  const operator = { config: promo, actor: { operatorRef }, commandKey: randomUUID() };
  const detail = { orderRef: orderId, locale: 'en' };
  const queue = { scope: { kind: 'order', id: orderId } };
  const observe = async (pending: boolean) => {
    const buyer = orderDetailResult.parse((await host.actions['account.orderDetail'](detail, customer)).value).order;
    const oms = omsGetOrderDetailResult.parse((await admin['operator.omsGetOrderDetail']({ orderId }, operator)).value).order;
    for (const panel of [buyer, oms]) expect(panel.activationPending).toBe(pending ? true : undefined);
    expect(orderFacts(buyer,'en').some((row: string) => row.includes(String(orderId)) && row.includes('Do not pay again'))).toBe(pending);
    const cases = (await admin['operator.exceptionsList'](queue, operator)).value.items;
    expect(cases.filter((item: { kind: string }) => item.kind === 'activation').map((item: { reference: string }) => item.reference))
      .toEqual(pending ? ['activation:' + orderId] : []);
    const { gaps } = await listPaidActivationGaps(runtime, promo);
    expect(gaps.map((gap: { operation: string }) => gap.operation)).toEqual(pending ? ['renewal_attachment'] : []);
  };
  let restart: string;
  try {
    expect(await host.actions['account.orderDetail'](detail, { ...customer, actor: { ...customer.actor, principalRef: randomUUID() } }))
      .toMatchObject({ ok: false, code: 'starter_order_not_found' });
    expect(await admin['operator.omsGetOrderDetail']({ orderId }, customer)).toMatchObject({ ok: false, code: 'operator_required' });
    expect(await admin['operator.exceptionsList'](queue, customer)).toMatchObject({ ok: false, code: 'operator_required' });
    await observe(true);
    restart = await startOwnedApp(promo.id, endpoint, keyring);
    expect(await deliver(restart)).toBe(200);
    expect(await deliver(restart, { ...captured, id: 'evt_promo_redelivered', createdAt: new Date().toISOString() })).toBe(200);
    await observe(false);
  } finally {
    await host.close();
    await runtime.end();
  }
  const attached = await owner.query(`SELECT t.settlement_channel_key, a.disclosure_version, a.rendered_disclosure, s.cadence_days
    FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
    JOIN public.subscription_terms_acceptances a ON a.order_id=s.order_id AND a.subscription_id=s.subscription_id
    WHERE s.order_id=$1`, [orderId]);
  expect(attached.rows).toEqual([{ settlement_channel_key: providerKind, disclosure_version: notice.disclosureVersion,
    rendered_disclosure: notice.renderedDisclosure, cadence_days: 56 }]);
  const calls = () => readAdapterLog().slice(before).filter(row => row.op === 'execute');
  expect(calls().map(row => row.amount)).toEqual([6384]);
  expect(calls()[0]).toMatchObject({ flow: 'initial', id: attempt.provider_attempt_id, currency: 'XTS', mode: 'test' });

  // Each due pass uses the installed worker and the same adapter as the purchase.
  const { runScheduledRenewal } = await installed('host/scheduled-renewal.ts');
  const { createPrivateCapture } = await installed('host/private-capture.ts');
  const capture = createPrivateCapture(join(scratch, 'promo-mail'));
  const config = { ...promo, renewal: { ...promo.renewal, enabled: true } };
  const run = (time: number) => runScheduledRenewal(runtimeConnection, config, {
    capture, diagnostics: true, now: () => new Date(time).toISOString(),
  });
  const { rows: [subscription] } = await owner.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [orderId]);
  const subscriptionId = subscription.subscription_id;
  for (const [index, amount] of [7392, 7970, 7970].entries()) {
    const due = (await owner.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscriptionId])).rows[0].next_cycle_at.getTime() + 1;
    const pass = await run(due);
    expect(pass.renewals).toMatchObject([{ subscriptionId, status: 'awaiting_provider' }]);
    const operationId = pass.renewals[0].operationId;
    const { rows: [charge] } = await owner.query(`SELECT op.lease_expires_at, i.id AS intent, p.provider_attempt_id AS remote
      FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      JOIN public.payment_provider_attempts p ON p.settlement_intent_id=i.id WHERE op.id=$1`, [operationId]);
    expect(calls()[index + 1]).toMatchObject({ flow: 'off_session', amount, currency: 'XTS', id: charge.remote, mode: 'test' });
    // Withhold the first signed result until a later worker reclaims the original attempt.
    const at = index === 0 ? charge.lease_expires_at.getTime() + 1 : due;
    if (index === 0) {
      expect((await run(at)).renewals).toMatchObject([{ operationId, status: 'awaiting_provider' }]);
      expect(calls()).toHaveLength(2);
    }
    const event = { id: 'evt_promo_renewal_' + index, type: 'payment.succeeded', createdAt: new Date(at).toISOString(),
      providerPaymentRef: charge.remote, intentRef: charge.intent, amountMinor: amount, currency: 'XTS' };
    expect(await deliver(restart, event)).toBe(200);
    expect(await deliver(restart, event)).toBe(200);
    expect((await run(at)).diagnostics.state).toBe('idle');
    expect(calls()).toHaveLength(index + 2);
    expect((await owner.query(`SELECT o.status, o.total_amount_minor::int AS amount, op.state, op.external_attempt_ref AS remote,
        (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$2 AND outcome='succeeded') AS settlements
      FROM public.subscription_renewal_operations op JOIN public.commerce_orders o ON o.renewal_operation_id=op.id
      WHERE op.id=$1`, [operationId, charge.intent])).rows)
      .toEqual([{ status: 'paid', amount, state: 'succeeded', remote: charge.remote, settlements: 1 }]);
  }
  expect(new Set(calls().map(row => row.id)).size).toBe(4);
  expect((await owner.query('SELECT count(*)::int AS n FROM public.commerce_orders')).rows).toEqual([{ n: 4 }]);
}, 120_000);

it('resumes one offline US mixed purchase and repairs it only with its captured card', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { repairPaidActivation, listPaidActivationGaps } = await installed('host/acquisition-predecessors.ts');
  const { createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [adapter] } = await installed('owned/payment-rail.ts');
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const sku = config.offer.products[0]!.sku;
  const input = {
    configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', email: 'offline-mixed@example.test', phone: '4155550123',
    firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
    termsAccepted: true, termsRevision: config.legal.revision,
    cart: { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: 'classic', cadenceDays: 28 },
      lines: [{ lineKey: 'extra', sku, quantity: 1, mode: 'one_time' }, { lineKey: 'base', sku, quantity: 1, mode: 'subscription' }] },
  };
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const keyring = { current: randomUUID() };
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'a'.repeat(64), requestOrigin: baseURL };
  const key = randomUUID();
  const mount = (offlineMixedCard: boolean, paymentRailMode = 'test') => composeNativeBindings(connection.href,
    { secureCookies: false, originFor: () => null }, config, keyring, undefined, {
      taxLifecycle: createUsTaxLifecycleBridge({ config }), paymentRailMode,
      paymentAdapter: { ...adapter, offlineMixedCard }, captureDirectory: join(scratch, 'offline-capture'),
    });
  let bindings = await mount(false);
  const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey: key, config });
  const calls = () => readAdapterLog().filter(entry => entry.op === 'execute').length;
  const before = calls();
  try {
    const quote = await call('offer.validate', input);
    expect(quote).toMatchObject({ ok: true, value: { quoteAcceptance: expect.stringMatching(/^us-mixed-v1\./) } });
    const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
    const purchase = { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
    const refusal = { ok: false, code: 'purchase_mode_unavailable' };
    expect(await call('checkout.create', purchase)).toMatchObject(refusal);
    await bindings.close();
    bindings = await mount(true, 'live');
    expect(await call('checkout.create', purchase)).toMatchObject(refusal);
    await bindings.close();
    bindings = await mount(true);
    expect(await call('checkout.create', { ...purchase, quoteAcceptance: quoteAcceptance + 'x' }))
      .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
    expect(calls()).toBe(before);
    const results = await Promise.all([call('checkout.create', purchase), call('checkout.create', purchase)]);
    expect(results.map(result => result.code)).toEqual([undefined, undefined]);
    const { orderRef } = results[0].value;
    expect(results[1].value.orderRef).toBe(orderRef);
    expect(results.map(response => response.replayed).sort()).toEqual([false, true]);
    const { rows: [attempt] } = await installer!.query(`SELECT i.id, pa.provider_attempt_id,
      (SELECT count(*)::int FROM public.fulfillment_inventory_reservations f WHERE f.purchase_order_id=i.order_id) AS holds,
      (SELECT count(*)::int FROM public.fulfillment_purchase_reservation_receipts r WHERE r.command->>'orderId'=i.order_id::text) AS receipts
      FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id
      WHERE i.order_id=$1`, [orderRef]);
    expect(attempt).toMatchObject({ holds: 2, receipts: 1 });
    // The order keeps the digest of the acceptance that the buyer presented and the host verified.
    const { rows: [stored] } = await installer!.query(`SELECT metadata#>>'{catalogAdmissionSubmit,acceptanceTokenDigest}' AS digest
      FROM public.commerce_orders WHERE id=$1`, [orderRef]);
    expect(stored.digest).toBe(createHash('sha256').update(JSON.stringify(quoteAcceptance)).digest('hex'));
    delete config.offer.purchaseSelectionVersion;
    await bindings.close();
    bindings = await mount(false);
    const disabled = await call('checkout.create', purchase);
    expect(disabled).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
    expect(disabled.value).not.toHaveProperty('paymentHandoff');
    await bindings.close();
    connection.searchParams.set('options', '-c lock_timeout=500ms');
    bindings = await mount(true);
    expect(await call('checkout.continuation', { locale: 'en', action: 'resume' }))
      .toMatchObject({ ok: true, value: { orderRef, paymentHandoff: { kind: 'client-confirmed' }, originalReviewAccepted: true } });
    expect(await call('checkout.create', { ...purchase, line1: '2 Market Street' }))
      .toMatchObject({ ok: false, code: 'starter_checkout_changed' });
    const capture = { id: 'evt_mixed', type: 'payment.succeeded', createdAt: new Date().toISOString(),
      providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id, amountMinor: expectedTotal.amountMinor, currency: 'USD' };
    const deliver = async (event: object, status = 200) => {
      const { rawBody, signature } = signGatewayWebhook({ ...event });
      const result = await bindings.paymentWebhook.receive({
        rawBody, headers: { 'x-card-gateway-signature': signature }, receivedAt: new Date().toISOString(),
      });
      expect(result.status).toBe(status);
    };
    await deliver(capture);
    expect((await listPaidActivationGaps(runtime, config)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, operation: 'activation', nextAction: 'repair-activation' }));
    expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
    const card = { ...capture, id: 'evt_mixed_card', customerRef: 'cus_mixed',
      paymentMethodRef: 'pm_mixed', setupFutureUsage: 'off_session' };
    // Lose the consent write after the verified payment and saved method have committed.
    const blocker = await installer!.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
      await deliver(card, 503);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const repaired = await repairPaidActivation(runtime, config, orderRef);
    expect(repaired).toMatchObject({ renewalAttachment: 'complete' });
    expect(await repairPaidActivation(runtime, config, orderRef)).toEqual(repaired);
    await deliver(card);
    expect((await installer!.query(`SELECT t.settlement_channel_key, a.rendered_disclosure, a.pricing_mode
       FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
       JOIN public.subscription_terms_acceptances a USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderRef])).rows)
      .toEqual([{ settlement_channel_key: providerKind, rendered_disclosure: renderedDisclosure, pricing_mode: 'net_fixed' }]);
    expect(calls()).toBe(before + 1);
  } finally { await bindings.close(); }
}, 120_000);

describe.sequential('binds a mixed test card capture to its original card and renews only the recurring units', () => {
  beforeAll(async () => {
    // The default three-package fixture omits the opt-in transport. Load its unchanged
    // client against the installed platform, with the card calls scripted below.
    for (const file of ['host/provider-response.ts', 'host/provider-transport.ts']) {
      cpSync(join('examples/neutral-store', file), join(app, file));
    }
    const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const { referenceCardProvider } = await installed('host/us-exclusive-tax.ts');
    const require = createRequire(join(app, 'package.json'));
    const { installCommerceMoneyLimitsV2 } = require('@openlup/platform/commerce/server') as typeof import('@openlup/platform/commerce/server');
    const cfg = buildUsConfiguration().purchase.taxExclusive!;
    expect(await installCommerceMoneyLimitsV2(installer!, { expectedRevision: null, value: {
      schemaVersion: 2, active: true, profileRef: 'standard', minMinor: 50, maxMinor: 99_999_999,
      installationRef: cfg.installationRef, channelKey: referenceCardProvider, providerKey: referenceCardProvider, accountRef: ownAccountRef,
      methodKey: 'card', mode: 'test', currency: 'USD',
    } })).toHaveProperty('kind', 'installed');
  });

  for (const reversal of ['refund', 'dispute', 'partial-dispute'] as const) {
    it.each(['read', 'event'] as const)('renews then checks ' + reversal + ' when %s arrives before the other capture evidence',
      order => exerciseCard('mixed', order, reversal), 120_000);
  }
  it('refuses reversals when read arrives before the other capture and charge proof is absent or ambiguous',
    () => exerciseCard('mixed', 'read', 'conflict'), 120_000);
  it('resumes and renews a mixed cart', () => exerciseCard('mixed'), 120_000);
  // Only this case provisions a second store and replays its restore before renewing the original.
  it('restores partially activated purchase groups', () => exerciseCard('restore'), 240_000);
  it('fences a group before its method receipt', () => exerciseCard('fence'), 120_000);
  it('renews choice boxes alone and in groups', () => exerciseCard('boxes'), 120_000);
});

it('posts the tax of a paid subscription through the real tax adapter when the application clock differs from the database', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { buildUsTaxMarketPack, createDeterministicUsTaxClient, createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [paymentAdapter] } = await installed('owned/payment-rail.ts');
  for (const file of ['host/provider-response.ts', 'host/provider-transport.ts'])
    cpSync(join('examples/neutral-store', file), join(app, file));
  const { composeProviderTaxClient, makeReportingDigest }: typeof ProviderTransport = await installed('host/provider-transport.ts');
  type Commit = NonNullable<ReturnType<Parameters<typeof composeProviderTaxClient>[0]['effects']['commit']>>;
  const config = buildUsConfiguration();
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'c'.repeat(64), requestOrigin: baseURL };
  const now = () => new Date();
  // One provider account. It never repeats a calculation ID.
  const client = createDeterministicUsTaxClient({ accountRef: ownAccountRef, mode: 'test' }, undefined, now);
  const observed: unknown[] = [];
  for (const [clock, seconds] of [['behind', -120], ['ahead', 120]] as const) {
    // The adapter reads the bridge's accepted quotes and the captures that the webhook reserves.
    const reservations = new Map<string, Commit>();
    const lifecycle = createUsTaxLifecycleBridge({ config, now, adapter: composeProviderTaxClient({
      installationRef: config.purchase.taxExclusive!.installationRef, marketPack: buildUsTaxMarketPack(config), now,
      client,
      effects: {
        accepted: ref => lifecycle.getAcceptedByEvidenceDigest(ref.evidenceDigest),
        commit: ref => reservations.get(ref), reverse: () => undefined, findTransactionIdByReference: () => undefined,
      },
    }) });
    const taxLifecycle = { ...lifecycle, reserveCommit(request: TaxCommitRequestV1, capture: Commit['capture'], before: string) {
      reservations.set(request.transactionRef, { capture, send: { kind: 'ready', before },
        requestDigest: makeReportingDigest({ operation: 'commit', request, capture }) });
    } };
    const input = {
      configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: 'US', subdivisionCode: 'CA', email: `clock-${clock}@example.test`, phone: '4155550123',
      firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
      termsAccepted: true, termsRevision: config.legal.revision,
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] },
    };
    const commandKey = randomUUID(), started = Date.now();
    // Move only the application clock. PostgreSQL and the payment provider keep the real time.
    vi.useFakeTimers({ toFake: ['Date'], now: started + seconds * 1000 });
    const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
      config, { current: randomUUID() }, undefined, { taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'clock-mail') });
    const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey, config });
    try {
      const quote = await call('offer.validate', input);
      expect(quote, quote.code).toMatchObject({ ok: true });
      const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
      const made = await call('checkout.create', { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure });
      expect(made, made.code).toMatchObject({ ok: true });
      const { rows: [attempt] } = await installer!.query(`SELECT i.id, pa.provider_attempt_id FROM public.commerce_settlement_intents i
        JOIN public.payment_provider_attempts pa ON pa.settlement_intent_id=i.id WHERE i.order_id=$1`, [made.value.orderRef]);
      vi.setSystemTime(started + (seconds + 30) * 1000);
      const { rawBody, signature } = signGatewayWebhook({ id: `evt_clock_${clock}`, type: 'payment.succeeded',
        createdAt: new Date(started).toISOString(), providerPaymentRef: attempt.provider_attempt_id, intentRef: attempt.id,
        amountMinor: expectedTotal.amountMinor, currency: 'USD', customerRef: `cus_clock_${clock}`,
        paymentMethodRef: `pm_clock_${clock}`, setupFutureUsage: 'off_session' });
      const deliver = async () => {
        const paid = await bindings.paymentWebhook.receive({ rawBody, receivedAt: new Date().toISOString(),
          headers: { 'x-card-gateway-signature': signature } });
        const { rows: [order] } = await installer!.query(`SELECT o.status, t.status AS tax,
          EXISTS (SELECT 1 FROM public.subscription_activations a WHERE a.order_id=o.id) AS active
          FROM public.commerce_orders o LEFT JOIN public.tax_transactions t ON t.order_id=o.id WHERE o.id=$1`, [made.value.orderRef]);
        observed.push([clock, paid.status, order]);
      };
      await deliver();
      // A clock behind the capture asks for the event again. The repeat posts the sale once that clock has passed the capture.
      if (clock === 'behind') { vi.setSystemTime(started + 5_000); await deliver(); }
    } finally {
      await bindings.close();
      vi.useRealTimers();
    }
  }
  const posted = { status: 'paid', tax: 'committed', active: true };
  expect(observed).toEqual([['behind', 503, { ...posted, tax: 'pending' }], ['behind', 200, posted], ['ahead', 200, posted]]);
}, 120_000);

it('lets a buyer read many product lists and still buy, while price requests with an address keep their own limit', async () => {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { createUsTaxLifecycleBridge } = await installed('host/us-exclusive-tax.ts');
  const { ownedPaymentAdapters: [paymentAdapter] } = await installed('owned/payment-rail.ts');
  const config = buildUsConfiguration();
  config.purchase.attemptLimits = configurations.supplements.purchase.attemptLimits;
  const limit = config.purchase.attemptLimits.maxPerRequester * 4;
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  const lifecycle = createUsTaxLifecycleBridge({ config });
  let taxed = 0;
  const taxLifecycle = { ...lifecycle, taxAdapter: { ...lifecycle.taxAdapter, quote: (request: unknown) => { taxed += 1; return lifecycle.taxAdapter.quote(request); } } };
  const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null }, config, { current: randomUUID() },
    undefined, { taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'list-mail') });
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'd'.repeat(64), requestOrigin: baseURL };
  const call = (operation: string, payload: object) => dispatchAction(bindings, operation, payload, { actor, commandKey: randomUUID(), config });
  try {
    const products = config.offer.products.filter(product => product.permittedPurchaseModes.includes('one_time'));
    const list = (index: number) => ({ configuration: config.id, locale: 'en', cart: { schemaVersion: 1, configuration: config.id,
      mode: 'one_time', cadenceDays: null, lines: [{ sku: products[index % products.length]!.sku, quantity: 1 }] } });
    // Four visits of a home page with 50 products.
    for (let index = 0; index < 200; index++) expect(await call('offer.validate', list(index)), `price ${index + 1}`).toMatchObject({ ok: true });
    expect(taxed).toBe(0);
    const input = { ...list(0), country: 'US', subdivisionCode: 'CA', email: 'lists@example.test', phone: '4155550123', firstName: 'Example',
      lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105', termsAccepted: true, termsRevision: config.legal.revision };
    const quote = await call('offer.validate', input);
    expect(quote, quote.code).toMatchObject({ ok: true, value: { taxMinor: expect.any(Number) } });
    const made = await call('checkout.create', { ...input, expectedTotal: quote.value.expectedTotal });
    expect(made, made.code).toMatchObject({ ok: true });
    const perOrder = taxed;
    expect(perOrder).toBeGreaterThan(0);
    // Another address each time, so no earlier calculation answers.
    let admitted = 1, answer;
    while ((answer = await call('offer.validate', { ...input, line1: `${admitted + 1} Market Street` })).ok) admitted++;
    expect([admitted, answer.code]).toEqual([limit, 'starter_attempt_limited']);
    expect(taxed - perOrder).toBe(limit - 1);
    expect(await call('offer.validate', list(0))).toMatchObject({ ok: true });
  } finally { await bindings.close(); }
}, 120_000);

async function exerciseCard(scenario: 'mixed' | 'restore' | 'fence' | 'boxes', first?: 'read' | 'event',
  reversal?: 'refund' | 'dispute' | 'partial-dispute' | 'conflict') {
  const installed = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
  const { composeNativeBindings } = await installed('host/native-composition.ts');
  const { dispatchAction } = await installed('host/bindings.ts');
  const { listPaidActivationGaps, repairPaidActivation, orderEvidence } = await installed('host/acquisition-predecessors.ts');
  const { createUsTaxLifecycleBridge, referenceCardProvider } = await installed('host/us-exclusive-tax.ts');
  const { runScheduledRenewal } = await installed('host/scheduled-renewal.ts');
  const { createPrivateCapture } = await installed('host/private-capture.ts');
  const { createCardPaymentIntentClient, CardRejection, ProviderUnavailable } = await installed('host/provider-transport.ts');
  const require = createRequire(join(app, 'package.json'));
  const { createStripePaymentAdapter } = require(`@openlup/platform/payments/${referenceCardProvider}`);
  const config = buildUsConfiguration();
  config.offer.purchaseSelectionVersion = 2;
  config.offer.freeShippingFromMinor = 6000;
  const cfg = config.purchase.taxExclusive!;
  cfg.channelKey = cfg.providerKey = referenceCardProvider;
  const connection = new URL(runtimeUrl);
  connection.password = 'synthetic-conformance';
  connection.searchParams.set('options', '-c lock_timeout=500ms');
  const sku = config.offer.products[0]!.sku;
  // The mixed case links its guest to a principal. Keep the next guest's payment identity distinct.
  let cardBuyer = first ? first + '_' + reversal : (scenario === 'boxes' ? 'boxes' : 'mixed');
  const input = {
    configuration: config.id, locale: 'en', acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
    country: 'US', subdivisionCode: 'CA', email: `card-${cardBuyer}@example.test`, phone: '4155550123',
    firstName: 'Example', lastName: 'Buyer', line1: '1 Market Street', city: 'San Francisco', postalCode: '94105',
    termsAccepted: true, termsRevision: config.legal.revision,
    cart: { schemaVersion: 2, configuration: config.id, subscription: { offerVersion: 'classic', cadenceDays: 28 },
      lines: [{ lineKey: 'extra', sku: config.offer.products[1]!.sku, quantity: 1, mode: 'one_time' }, { lineKey: 'base', sku, quantity: 1, mode: 'subscription' }] },
  };
  type Intent = { amount: number; currency: string; customer?: string; payment_method?: string;
    off_session?: boolean; metadata: Record<string, string> };
  const attempts: Array<Intent & { id: string; key: string; declined?: true }> = [];
  const reads: string[] = [];
  let beforeLostReply: (() => Promise<void>) | undefined;
  const cardFailure = { code: 'card_declined', decline_code: 'insufficient_funds' };
  let decline = false, checkoutDeclined = false;
  let createResponse: 'lost' | Partial<Pick<Intent, 'amount' | 'currency'>> = {};
  const adapter = (account: string, currency = 'USD') => createStripePaymentAdapter({
    webhookSigningSecrets: [webhookSecret], mode: 'test', supportedCurrencies: [currency],
    client: createCardPaymentIntentClient({
      scope: { accountRef: account, mode: 'test' },
      card: {
        async customer() { return { id: 'cus_test_' + cardBuyer }; },
        async create(request: Intent, options: { idempotencyKey: string }) {
          const id = 'pi_' + randomUUID();
          attempts.push({ ...request, id, key: options.idempotencyKey });
          if (beforeLostReply) {
            const overlap = beforeLostReply;
            beforeLostReply = undefined;
            await overlap();
            throw new ProviderUnavailable();
          }
          if (createResponse === 'lost') throw new ProviderUnavailable();
          if (decline) {
            attempts.at(-1)!.declined = true;
            throw new CardRejection('card_declined', { ...cardFailure, payment_intent: { id } });
          }
          return { id, status: request.off_session ? 'processing' : 'requires_payment_method', amount: request.amount,
            currency: request.currency, customer: request.customer, payment_method: request.payment_method,
            client_secret: request.off_session ? null : 'synthetic_handoff', ...createResponse };
        },
        async retrieve(id: string) {
          reads.push(id);
          const request = attempts.find(row => row.id === id)!;
          return { id, status: request.off_session && !request.declined ? 'processing' : 'requires_payment_method', amount: request.amount,
            currency: request.currency, client_secret: request.off_session ? null : 'synthetic_handoff', metadata: request.metadata,
            ...(checkoutDeclined || request.declined ? { amount_received: 0, latest_charge: { id: 'ch_test' }, last_payment_error: cardFailure } : {}) };
        },
        async intents({ customer }: { customer: string }) {
          return { data: attempts.filter(row => row.customer === customer).map(({ id, metadata }) => ({ id, metadata })), has_more: false };
        },
      },
    }),
  });
  const paymentAdapter = adapter(ownAccountRef);
  const taxLifecycle = createUsTaxLifecycleBridge({ config });
  const bindings = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
    config, { current: randomUUID() }, undefined, {
      taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'card-capture'),
    });
  const actor = { customerRef: null, operatorRef: null, requesterKey: 'b'.repeat(64), requestOrigin: baseURL };
  let commandKey = randomUUID();
  const call = (action: string, payload: object) => dispatchAction(bindings, action, payload, { actor, commandKey, config });
  function paymentEvent(attempt: typeof attempts[number], withMethod = false,
    override: { account?: string; live?: boolean; amount?: number; failed?: boolean; canceled?: boolean; bank?: boolean; charge?: string; refund?: boolean; refundMinor?: number; disputeMinor?: number; providerEventId?: string } = {}) {
    const created = Math.floor(Date.now() / 1000);
    const rawBody = Buffer.from(JSON.stringify({ id: override.providerEventId ?? 'evt_' + randomUUID(), type: override.disputeMinor ? 'charge.dispute.created' : override.refund ? 'charge.refunded' : override.canceled ? 'payment_intent.canceled' : override.failed ? 'payment_intent.payment_failed' : 'payment_intent.succeeded',
      created, livemode: override.live ?? false, account: override.account,
      data: { object: override.disputeMinor ? { id: 'dp_' + attempt.id, payment_intent: attempt.id,
        currency: attempt.currency, amount: override.disputeMinor } : override.refund ? { id: override.charge ?? 'ch_' + attempt.id, payment_intent: attempt.id, currency: attempt.currency,
        amount: attempt.amount, amount_refunded: override.refundMinor ?? attempt.amount } : {
        id: attempt.id, latest_charge: override.charge ?? 'ch_' + attempt.id, metadata: attempt.metadata, amount: override.amount ?? attempt.amount,
        payment_method_types: ['card'],
        currency: attempt.currency, customer: attempt.customer,
        ...(override.canceled ? { amount_received: 0, status: 'canceled' } : override.failed ? { amount_received: 0, last_payment_error: cardFailure, status: 'requires_payment_method' }
          : { amount_received: override.amount ?? attempt.amount, status: 'succeeded' }),
        ...(withMethod ? { payment_method: override.bank ? { type: 'us_bank_account', id: 'pm_ach' } : 'pm_test_' + cardBuyer,
          setup_future_usage: 'off_session' } : {}) } } }));
    const signature = createHmac('sha256', webhookSecret).update(created + '.' + rawBody.toString()).digest('hex');
    return (host = bindings) => host.paymentWebhook.receive({ rawBody, receivedAt: new Date().toISOString(),
      headers: { [`${referenceCardProvider}-signature`]: 't=' + created + ',v1=' + signature } });
  }
  const { reconcileStripeOrderRefund } = await installed('host/tax-transactions.ts');
  const corrections = new Map<string, string>();
  const calls: TaxReverseRequestV1[] = [];
  const lifecycle = { ...taxLifecycle, offline: false, taxAdapter: {
    capabilities: () => ({ ...taxLifecycle.taxAdapter.capabilities(), reversals: ['lines'] }),
    async reverse(request: TaxReverseRequestV1) {
      calls.push(request);
      if (request.intent === 'apply') {
        expect(corrections.has(request.reversalRef)).toBe(false);
        corrections.set(request.reversalRef, 'rev_' + randomUUID());
        if (request.toMinor === 6434) throw new Error('lost_tax_reply');
      }
      return { kind: 'reversed', providerReversalRef: corrections.get(request.reversalRef), positions: request.positions };
    },
  } };
  const correct = (command: object) => reconcileStripeOrderRefund({ db: runtime, command, taxLifecycle: lifecycle });
  await installer!.query('UPDATE public.payment_capture_time_test_qualification SET provider_ref=$1', [referenceCardProvider]);
  try {
    const scope = { installationRef: cfg.installationRef, channelKey: referenceCardProvider, methodKey: 'card',
      providerKey: referenceCardProvider, accountRef: ownAccountRef, mode: 'test', currency: 'USD' };
    const storedScope = async (id: string) => (await installer!.query(
      "SELECT request_payload->'paymentScope' AS scope FROM public.payment_provider_attempts WHERE settlement_intent_id=$1", [id])).rows;
    const run = (at: number, selected = paymentAdapter) => runScheduledRenewal(connection.href, config, {
      paymentAdapter: selected, paymentRailMode: 'test', now: () => new Date(at).toISOString(),
      capture: createPrivateCapture(join(scratch, 'card-mail')),
      taxLifecycle: createUsTaxLifecycleBridge({ config, now: () => new Date(at) }), diagnostics: true,
    });
    async function verifyManualReview(subscription: string) {
      const read = async () => (await installer!.query(`
        SELECT o.id, o.next_retry_at, o.cycle_snapshot->>'totalAmountMinor' AS amount,
               o.cycle_snapshot->>'currency' AS currency, m.provider_method_ref AS method,
               res.status AS reservation, o.renewal_operation_id, o.cycle_id, o.order_id, o.settlement_intent_id,
               o.attempt_sequence, o.retry_attempt, o.case_id, o.state, op.state AS original,
               c.status AS cycle_status, i.status AS settlement, tx.status AS tax_status,
               tx.tax_calculation_id::text = o.cycle_snapshot->>'taxCalculationId' AS same_tax,
               o.cycle_snapshot = op.cycle_snapshot AND o.operation_fingerprint = op.operation_fingerprint AS frozen,
               o.failed_at + interval '1 hour' >= (o.cycle_snapshot#>>'{pricingSnapshot,taxCalculationExpiresAt}')::timestamptz AS stale_at_minimum,
               o.next_retry_at >= (o.cycle_snapshot#>>'{pricingSnapshot,taxCalculationExpiresAt}')::timestamptz AS stale_when_due,
               public.subscription_retry_decision(o.id,o.next_retry_at)->>'route' AS route,
               EXISTS (SELECT FROM public.subscription_retry_job_candidates(o.next_retry_at,500,'native') j WHERE j.id=o.id) AS queued,
               EXISTS (SELECT FROM jsonb_array_elements(public.subscription_retry_candidates(500,o.next_retry_at)) q
                       WHERE q->>'id'=o.id::text) AS legacy,
               (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind='failure') AS failures,
               (SELECT count(*)::int FROM public.subscription_retry_receipts r WHERE r.obligation_id=o.id AND r.kind IN ('prepare','recovery')) AS effects,
               (SELECT count(*)::int FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id) AS attempts,
               (SELECT count(*)::int FROM public.fulfillment_paid_handoffs h WHERE h.order_id=o.order_id) AS handoffs,
               (SELECT count(*)::int FROM public.fulfillment_shipments f WHERE f.order_id=o.order_id) AS shipments
        FROM public.subscription_retry_obligations o
        JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
        JOIN public.subscription_cycles c ON c.id=o.cycle_id
        JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id
        JOIN public.payment_method_refs m ON m.id=public.subscription_active_method_id(o.subscription_id)
        JOIN public.fulfillment_inventory_reservations res ON res.renewal_operation_id=op.id
        JOIN public.tax_transactions tx ON tx.order_id=o.order_id
        WHERE o.subscription_id=$1 AND o.state='waiting'`, [subscription])).rows;
      const before = await read();
      expect(before).toMatchObject([{
        attempt_sequence: 0, retry_attempt: 1, case_id: null, original: 'refused',
        cycle_status: 'payment_pending', settlement: 'failed', tax_status: 'pending',
        same_tax: true, frozen: true, stale_at_minimum: true, stale_when_due: true, route: 'manual', queued: false, legacy: false,
        failures: 1, effects: 0, attempts: 1, handoffs: 0, shipments: 0,
      }]);
      const row = before[0];
      const input = {
        idempotencyKey: randomUUID(), providerIdempotencyKey: randomUUID(), providerRequestFingerprint: 'a'.repeat(64),
        paymentIntentId: row.settlement_intent_id, orderRef: row.order_id, amountMinor: Number(row.amount),
        currency: row.currency, paymentMethodRef: row.method,
      };
      await expect(runtime!.query('SELECT public.subscription_retry_prepare($1,$2,$3,$4)',
        [row.renewal_operation_id, randomUUID(), input, row.next_retry_at]))
        .rejects.toThrow('subscription_retry_recovery_not_authorized');
      expect(await read()).toEqual(before);
      return before;
    }
    // No retry and no operator action can settle such a delivery, so one mail has to name a way out that works.
    async function verifyDeclineNotices(sub: string) {
      const { runScheduledCare } = await installed('host/scheduled-renewal.ts');
      const { careAvailability } = await installed('shared/renewal-config.ts');
      const { renewalFacts } = await installed('shared/account-client.ts');
      const { createGuardedEmailTransport } = require('@openlup/platform/communications');
      const inbox: { to: string; subject: string; text: string }[] = [], stored = new Map<string, object>();
      let approved = input.email, onRead = async (_key: string) => {};
      const capture = {
        async writeOnce(key: string, record: object) { if (!stored.has(key)) stored.set(key, structuredClone(record)); },
        async replace(key: string, previous: object, record: object) { expect(stored.get(key)).toEqual(previous); stored.set(key, structuredClone(record)); },
        async read(key: string) { await onRead(key); return stored.get(key) ?? null; },
      };
      const care = async () => (await runScheduledCare(connection.href, config, { publicOrigin: baseURL, capture, email: {
        env: { OPENLUP_EMAIL_MODE: 'test', OPENLUP_EMAIL_FROM: 'store@example.test', OPENLUP_EMAIL_TEST_RECIPIENT: approved, OPENLUP_EMAIL_API_KEY: 'synthetic' },
        createTransport: (policy: never) => createGuardedEmailTransport({ policy, providerKind: 'synthetic', async send(message: typeof inbox[number], decision: { mode: string; reason: string }) {
          return { outcome: { ok: true, resendId: 'id-' + inbox.push(message), httpStatus: 200, providerError: null,
            aborted: false, egressMode: decision.mode, egressReason: decision.reason }, providerResponse: null };
        } }) } })).messages;
      const mails = () => inbox.filter(message => message.subject === 'Your renewal payment did not go through').map(message => message.text);
      const buyer = (await installer!.query('SELECT c.id,c.principal_id FROM public.clients c JOIN public.subscriptions s ON s.client_id=c.id WHERE s.id=$1', [sub])).rows[0];
      const own = () => ({ config, actor: { ...actor, principalRef: buyer.principal_id, customerRef: buyer.id }, commandKey: randomUUID() });
      const account = async () => {
        const row = (await bindings.actions['account.read']({}, own())).value.renewal.subscriptions.find((item: { subscriptionId: string }) => item.subscriptionId === sub);
        return { offered: ['pause', 'resume', 'cancel', 'reactivate'].filter(action => careAvailability(row, action, config.renewal.subscriptionCare) === null),
          advice: renewalFacts(row, 'en', true).join(' ') };
      };
      const command = async (action: string, more: object = {}) => expect(await bindings.actions['subscription.command'](
        { subscriptionRef: sub, locale: 'en', action, ...more }, own())).toMatchObject({ ok: true });
      const reference = async () => (await installer!.query(`SELECT renewal_operation_id AS id FROM public.subscription_retry_obligations
        WHERE subscription_id=$1 AND state='waiting' ORDER BY created_at DESC LIMIT 1`, [sub])).rows[0].id;
      const again = async (code: string, byEvent?: 'failed' | 'canceled') => {
        await command('pause', { pausePreset: '2_weeks' });
        expect((await account()).offered).toEqual(['resume', 'cancel']);
        await command('resume');
        cardFailure.decline_code = code;
        const count = attempts.length, sent = mails().length;
        decline = !byEvent;
        await makeDue(1);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: byEvent ? 'awaiting_provider' : 'refused' }));
        expect(attempts.slice(count)).toMatchObject([{ payment_method: 'pm_test_mixed' }]);
        if (!byEvent) return;
        await care();
        expect(mails()).toHaveLength(sent);
        expect((await account()).advice).toContain('Payment outcome unknown. Wait for verification before paying again.');
        expect(await paymentEvent(attempts.at(-1)!, false, { [byEvent]: true })()).toMatchObject({ status: 200 });
      };

      // Nothing is sent, and nothing is settled, while the decline is old or no longer stands.
      for (const [change, undo] of [
        ["public.subscription_retry_obligations SET created_at=created_at-interval '73 hours'", "public.subscription_retry_obligations SET created_at=created_at+interval '53 hours'"],
        ["public.subscriptions SET status='paused'", "public.subscriptions SET status='active'"],
        ["public.subscription_cycles SET status='skipped'", "public.subscription_cycles SET status='payment_pending'"],
      ] as const) {
        const where = change.includes('subscriptions ') ? 'id=$1' : change.includes('cycles ')
          ? 'id=(SELECT cycle_id FROM public.subscription_retry_obligations WHERE subscription_id=$1)' : 'subscription_id=$1';
        await installer!.query(`UPDATE ${change} WHERE ${where}`, [sub]);
        await care();
        expect(mails(), change).toEqual([]);
        await installer!.query(`UPDATE ${undo} WHERE ${where}`, [sub]);
      }
      // The buyer is not approved yet. The stored text may still change, because it never left the store.
      approved = 'other@example.test'; config.supportEmail = 'old@example.test';
      await care();
      approved = input.email; config.supportEmail = 'help@example.test';
      await care(); await care();
      expect(mails()).toHaveLength(1);
      const first = await reference();
      expect(mails()[0]).toContain('This delivery is not sent, and you were not charged for it. No automatic retry follows,');
      expect(mails()[0]).toContain('Pause the subscription in your account. The next delivery after the pause is charged to the same card.');
      for (const text of ['Unpaid delivery: $58.99', `Renewal reference: ${first}`, `sub=${sub}`, 'Questions: help@example.test']) expect(mails()[0]).toContain(text);
      expect(mails()[0]).not.toMatch(/another card|old@example/);
      expect(await account()).toEqual({ offered: ['pause', 'cancel'], advice: expect.stringContaining('is charged to the same card') });

      // The date after the pause uses the same card. An expired one is declined again, and only a new order helps.
      // The provider first leaves this payment open. Its later event is the only word of the decline.
      await again('expired_card', 'failed');
      await care(); await care();
      expect(mails()).toHaveLength(2);
      expect(mails()[1]).toContain('Cancel the subscription in your account and place a new order with another card. The new order has the price of that day.');
      expect(mails()[1]).toContain(`Renewal reference: ${await reference()}`);
      expect(mails()[1]).not.toMatch(/pause/i);
      expect((await account()).advice).toContain('place a new order with another card');

      // A payment that is canceled at the provider gives no reason. The mail and the account still say the same.
      await again('generic_decline', 'canceled');
      await care(); await care();
      expect(mails()).toHaveLength(3);
      for (const text of [mails()[2], (await account()).advice]) {
        expect(text).toContain('Cancel the subscription in your account and place a new order with another card.');
        expect(text).toContain(`Renewal reference${text === mails()[2] ? ':' : ''} ${await reference()}`);
      }
      // Staff may cancel the unpaid order. The way out stays the same for the customer.
      const before = (await account()).advice;
      const { createPostgresCommerceOmsPort } = require('@openlup/platform/commerce/server/postgres');
      await createPostgresCommerceOmsPort(runtime).cancelOrder({ idempotencyKey: randomUUID(), reason: 'Unpaid', actorUserId: null,
        orderId: (await installer!.query('SELECT order_id AS id FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1', [await reference()])).rows[0].id });
      expect(await account()).toEqual({ offered: ['pause', 'cancel'], advice: before });
      // A success that the provider signs later makes the outcome unknown again.
      const { renewalReview, reviewFor } = await installed('host/renewal-review.ts');
      const operation = await reference(), late = await installer!.connect();
      try {
        const issue = async () => reviewFor((await late.query(`${renewalReview()} SELECT * FROM cases WHERE id=$1`, [operation])).rows[0]).issue;
        await late.query('BEGIN');
        expect(await issue()).toBe('final');
        expect((await late.query(`INSERT INTO public.payment_provider_attempt_evidence SELECT (jsonb_populate_record(e,
          jsonb_build_object('id',gen_random_uuid(),'event_type','payment.succeeded','provider_event_id','evt_late','event_fingerprint',repeat('b',64)))).*
          FROM public.payment_provider_attempt_evidence e JOIN public.subscription_retry_obligations o ON o.settlement_intent_id=e.settlement_intent_id
          WHERE o.renewal_operation_id=$1 AND e.event_type='payment.failed'`, [operation])).rowCount).toBe(1);
        expect(await issue()).toBe('unresolved');
      } finally { await late.query('ROLLBACK'); late.release(); }

      // The customer acts while the mail is being written.
      await again('generic_decline');
      onRead = async key => { if (key.startsWith('subscription-notice:event:')) await installer!.query("UPDATE public.subscriptions SET status='paused' WHERE id=$1", [sub]); };
      await care();
      onRead = async () => {};
      await installer!.query("UPDATE public.subscriptions SET status='active' WHERE id=$1", [sub]);
      await care();
      expect(mails()).toHaveLength(3);
      expect((await account()).advice).toContain('place a new order with another card');
      // Staff find what became of each notice in the mail history of the subscription.
      const { mailHistory } = await installed('host/mail-history.ts');
      const declined = (await installer!.query('SELECT id FROM public.subscription_retry_obligations WHERE subscription_id=$1', [sub])).rows.map(row => row.id);
      const { items } = await mailHistory(runtime, { capture, delivery: { mode: 'test' } }, config, { scope: 'agreement', reference: sub, locale: 'en' });
      expect(items.filter((item: { messageId: string }) => declined.includes(item.messageId))
        .map((item: { suppression: string | null; evidence: { state: string } }) => item.suppression ?? item.evidence.state)).toEqual(['change_superseded', 'accepted', 'accepted', 'accepted']);

      // Cancelling ends the last unpaid delivery as the pauses ended the others. The same buyer can order again and pay.
      await command('cancel');
      expect((await installer!.query(`SELECT o.status,c.status AS cycle,i.status AS settlement FROM public.subscription_retry_obligations d
        JOIN public.commerce_orders o ON o.id=d.order_id JOIN public.subscription_cycles c ON c.id=d.cycle_id
        JOIN public.commerce_settlement_intents i ON i.id=d.settlement_intent_id WHERE d.subscription_id=$1 ORDER BY d.created_at`, [sub])).rows)
        .toEqual(['skipped', 'skipped', 'skipped', 'cancelled'].map(cycle => ({ status: 'cancelled', cycle, settlement: 'cancelled' })));
      // The restart is offered where the command accepts it.
      expect((await account()).offered).toEqual(['reactivate']);
      await command('reactivate', { confirmedChargeTiming: true });
      expect((await account()).offered).toEqual(['pause', 'cancel']);
      await command('cancel');
      decline = false; config.offer.purchaseSelectionVersion = 2; commandKey = randomUUID();
      const { value: { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } } = await call('offer.validate', input);
      const order = await call('checkout.create', { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure });
      expect(order).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
      expect(await paymentEvent(attempts.at(-1)!, true)()).toMatchObject({ status: 200 });
      expect((await installer!.query('SELECT status,count(*)::int FROM public.subscriptions WHERE client_id=$1 GROUP BY status ORDER BY status', [buyer.id])).rows)
        .toEqual([{ status: 'active', count: 1 }, { status: 'cancelled', count: 1 }]);
      await care();
      expect(mails()).toHaveLength(3);
      cardFailure.decline_code = 'insufficient_funds'; delete config.supportEmail;
    }
    if (scenario === 'boxes') {
      await purchaseBox();
      await purchaseGroups(true);
      return;
    }
    await setPrice(config.offer.products[0]!.sku, 5264); // $50 after the starter subscription discount.
    if (scenario === 'restore' || scenario === 'fence') {
      await purchaseGroups(false, scenario === 'fence');
      return;
    }
    await setPrice(config.offer.products[1]!.sku, 1000);
    const incompatible = await composeNativeBindings(connection.href, { secureCookies: false, originFor: () => null },
      config, { current: randomUUID() }, undefined, {
        taxLifecycle: createUsTaxLifecycleBridge({ config }), paymentAdapter: adapter(ownAccountRef, 'EUR'), paymentRailMode: 'test',
        captureDirectory: join(scratch, 'card-other-currency'),
      });
    try {
      expect(await dispatchAction(incompatible, 'offer.validate', input, { actor, commandKey, config }))
        .toMatchObject({ ok: false, code: 'purchase_mode_unavailable' });
      expect(attempts).toHaveLength(0);
    } finally { await incompatible.close(); }
    const quote = await call('offer.validate', input);
    expect(quote).toMatchObject({ ok: true });
    const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = quote.value;
    const purchase = { ...input, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
    const made = await call('checkout.create', purchase);
    expect(made).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
    const { orderRef } = made.value;
    expect(await call('checkout.create', purchase)).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
    expect(expectedTotal.amountMinor).toBe(6436);
    expect(attempts).toMatchObject([{ customer: 'cus_test_' + cardBuyer, setup_future_usage: 'off_session', amount: expectedTotal.amountMinor }]);
    expect(await storedScope(attempts[0]!.metadata.paymentIntentId!)).toEqual([{ scope }]);
    const resume = () => call('checkout.continuation', { locale: 'en', action: 'resume' });
    if (first) {
      const { runPaymentProviderReconciliationWorker, createPostgresPaymentProviderReconciliationPort } = await import('@openlup/platform/payments');
      const { createStripePaymentReconciliationProvider } = require(`@openlup/platform/payments/${referenceCardProvider}`);
      const capture = attempts[0]!, intent = capture.metadata.paymentIntentId!;
      const paid = paymentEvent(capture, true);
      const missingEvent = 'evt_' + randomUUID();
      const state = async () => (await installer!.query(`SELECT o.status,
        (SELECT count(*)::int FROM public.commerce_settlement_transitions WHERE intent_id=$2 AND outcome='succeeded') AS settlements,
        (SELECT count(*)::int FROM public.subscription_activations WHERE order_id=o.id AND subscription_id IS NOT NULL) AS activated,
        public.commerce_checkout_offline_card_method($2) AS method,
        (SELECT array_agg(source_evidence->>'sourceKind') FROM public.payment_truth_events
          WHERE settlement_intent_id=$2 AND state='settled' AND outcome='captured') AS sources
        FROM public.commerce_orders o WHERE o.id=$1`, [orderRef, intent])).rows[0];
      const effects = async () => (await installer!.query(`SELECT s.payment_status,
        public.payment_order_refund_balance($1) AS balance,
        public.payment_refund_readback($2) AS financial,
        (SELECT count(*)::int FROM public.payment_provider_transitions WHERE settlement_intent_id=$2
          AND transition_kind IN ('refund','dispute')) AS transitions,
        (SELECT array_agg((payload->>'refundCents')::int ORDER BY (payload->>'refundCents')::int) FROM public.outbox_events WHERE aggregate_id=$1
          AND event_type='commerce.order.refund_processed') AS notices
        FROM public.payment_provider_states s WHERE s.id=$2`, [orderRef, intent])).rows[0];
      const browser = () => call('checkout.read', { orderRef, token: made.value.token });
      expect(await browser()).toMatchObject({ ok: true, value: { orderRef, status: 'pending_payment' } });
      expect(await state()).toMatchObject({ status: 'pending_payment', settlements: 0, activated: 0 });
      const port = createPostgresPaymentProviderReconciliationPort(runtime!, {
        dunningTemplateSlug: 'dunning', recoveryUrlPath: '/recover', recoveryTemplateSlug: 'recovered',
      });
      let enter!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { enter = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      const provider = createStripePaymentReconciliationProvider({ ownAccountRef, async retrievePaymentIntent(id: string) {
        if (id !== capture.id) throw Error('unexpected payment');
        enter();
        await released;
        return { id, status: 'succeeded', amount: capture.amount, amount_received: capture.amount, currency: capture.currency,
          metadata: capture.metadata, customer: capture.customer, latest_charge: 'ch_' + id, livemode: false, payment_method: 'pm_test_' + cardBuyer };
      } });
      // Age only the claim inputs. A future capture timestamp would delay tax posting.
      await installer!.query("UPDATE public.payment_provider_attempts SET updated_at=now()-interval '20 minutes' WHERE settlement_intent_id=$1", [intent]);
      await installer!.query("UPDATE public.payment_provider_states SET updated_at=now()-interval '20 minutes' WHERE id=$1", [intent]);
      const worker = runPaymentProviderReconciliationWorker({ port,
        claimKey: randomUUID(), providers: { [referenceCardProvider]: provider } });
      const expected = { status: 'paid', settlements: 1, activated: 1, method: 'pm_test_' + cardBuyer,
        sources: [first === 'read' ? 'reconciliation_read' : 'accepted_event'] };
      try {
        expect(await Promise.race([entered.then(() => true), worker])).toBe(true);
        if (first === 'event') {
          expect(await paid()).toMatchObject({ status: 200 });
          expect(await state()).toEqual(expected);
        }
      } finally { release(); }
      expect(await worker).toMatchObject({ ok: true, providerCalls: 1 });
      if (first === 'read') {
        const waiting = { ...expected, activated: 0, method: null };
        expect(await state()).toEqual(waiting);
        expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
        if (reversal === 'conflict') {
          const refused = async (send: ReturnType<typeof paymentEvent>) => {
            expect(await send()).toMatchObject({ status: 503 });
            expect(await effects()).toMatchObject({ payment_status: 'succeeded', transitions: 0, notices: null, financial: null });
          };
          await refused(paymentEvent(capture, false, { refund: true }));
          expect(await paid()).toMatchObject({ status: 200 });
          await refused(paymentEvent(capture, false, { refund: true, charge: 'ch_wrong' }));
          await paymentEvent(capture, false, { charge: 'ch_other' })();
          expect((await installer!.query(`SELECT count(DISTINCT payload->>'providerChargeId')::int AS charges
            FROM public.payment_provider_attempt_evidence WHERE settlement_intent_id=$1
            AND signature_verified AND event_type='payment.succeeded'`, [intent])).rows).toEqual([{ charges: 2 }]);
          await refused(paymentEvent(capture, false, { refund: true }));
          await refused(paymentEvent(capture, false, { disputeMinor: capture.amount }));
          return;
        }
        for (const invalid of [{ account: 'acct_other' }, { live: true }, { amount: capture.amount - 1 }]) {
          await paymentEvent(capture, true, invalid)();
          expect(await state()).toEqual(waiting);
        }
        await paymentEvent(capture, false, { providerEventId: missingEvent })();
        expect(await state()).toEqual(waiting);
        expect(await paid()).toMatchObject({ status: 200 });
        expect(await state()).toEqual(expected);
      }
      const [replay, readback] = await Promise.all([paid(), browser()]);
      expect(readback).toMatchObject({ ok: true, value: { orderRef, status: 'paid' } });
      expect(replay).toMatchObject({ status: 200 });
      expect(await state()).toEqual(expected);
      expect(attempts).toHaveLength(1);
      const sub = (await installer!.query('SELECT subscription_id FROM public.subscription_activations WHERE order_id=$1', [orderRef])).rows[0].subscription_id;
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
      await installer!.query("UPDATE public.subscriptions SET next_cycle_at=now()-interval '3 minutes' WHERE id=$1", [sub]);
      expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
      expect(attempts).toHaveLength(2);
      expect(attempts[1]).toMatchObject({ off_session: true, payment_method: expected.method, customer: capture.customer, amount: 5899 });
      expect(await paymentEvent(attempts[1]!)()).toMatchObject({ status: 200 });
      expect((await installer!.query(`SELECT op.state FROM public.subscription_renewal_operations op
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id WHERE i.id=$1`, [attempts[1]!.metadata.paymentIntentId])).rows).toEqual([{ state: 'succeeded' }]);
      if (first === 'read') {
        // Check the lookup after withdrawal and supersession without changing committed payment history.
        const db = await installer!.connect();
        try {
          await db.query('BEGIN');
          const method = async () => (await db.query('SELECT public.commerce_checkout_offline_card_method($1) AS card', [intent])).rows[0].card;
          expect(await method()).toBe(expected.method);
          await db.query('SAVEPOINT original');
          // Simulate contradictory receipts on two signed success events for this attempt.
          await db.query(`SELECT public.payment_method_ref_upsert($1,
            (SELECT client_id FROM public.commerce_orders WHERE id=$2),NULL,$3,'card',$4,$5,NULL,
            'active',true,NULL,'{}','{}')`, ['provider-webhook:' + referenceCardProvider + ':' + missingEvent + ':method-ref',
            orderRef, referenceCardProvider, capture.customer, 'pm_test_conflicting']);
          expect((await db.query("SELECT count(*)::int AS n FROM public.payment_method_refs WHERE provider_customer_ref=$1 AND active", [capture.customer])).rows[0].n).toBe(2);
          expect(await method()).toBeNull();
          await db.query('ROLLBACK TO original');
          await db.query("UPDATE public.payment_method_refs SET active=false,status='revoked' WHERE provider_method_ref=$1", [expected.method]);
          expect(await method()).toBeNull();
          await db.query('ROLLBACK TO original');
          await db.query('UPDATE public.payment_provider_states SET active_attempt_id=NULL WHERE id=$1', [intent]);
          expect(await method()).toBeNull();
        } finally { await db.query('ROLLBACK'); db.release(); }
      }
      const twice = async (send: ReturnType<typeof paymentEvent>, status: number, result: object) => {
        expect(await send()).toMatchObject({ status });
        const once = await effects();
        expect(once).toMatchObject(result);
        expect(await send()).toMatchObject({ status });
        expect(await effects()).toEqual(once);
      };
      if (reversal === 'refund') {
        await twice(paymentEvent(capture, false, { refund: true, refundMinor: 1073 }), 200, {
          payment_status: 'partially_refunded', transitions: 1, notices: [1073], financial: { refundCents: 1073 },
          balance: { status: 'payment_review', remainingMinor: null },
        });
        await twice(paymentEvent(capture, false, { refund: true }), 200, {
          payment_status: 'refunded', transitions: 2, notices: [1073, capture.amount], financial: { refundCents: capture.amount },
        });
      } else {
        const partial = reversal === 'partial-dispute';
        const before = taxLifecycle.stats();
        await twice(paymentEvent(capture, false, { disputeMinor: partial ? 1073 : capture.amount }), partial ? 503 : 200, {
          payment_status: partial ? 'succeeded' : 'disputed', transitions: partial ? 0 : 1, notices: null, financial: null,
          balance: { status: 'payment_review', remainingMinor: null },
        });
        const disputed = await effects();
        if (partial) {
          // A runtime retry can apply retained evidence directly, outside the webhook amount guard.
          const evidence = await installer!.query(`SELECT id, amount_minor FROM public.payment_provider_attempt_evidence
            WHERE settlement_intent_id=$1 AND event_type='payment.disputed' AND signature_verified`, [intent]);
          expect(evidence.rows.map(row => Number(row.amount_minor))).toEqual([1073]);
          await expect(runtime!.query(`SELECT public.payment_refund_apply_result($1,$2,$3,'disputed',now(),NULL,NULL,NULL)`,
            ['partial-dispute:' + intent, intent, evidence.rows[0]!.id])).rejects.toThrow('payment_control_result_amount_mismatch');
          expect(await effects()).toEqual(disputed);
        }
        expect(await paymentEvent(capture, false, { refund: true })()).toMatchObject({ status: 503 });
        expect(await effects()).toEqual(disputed);
        expect(taxLifecycle.stats()).toEqual(before);
      }
      expect(await state()).toMatchObject({ status: reversal === 'refund' ? 'refunded' : 'paid',
        settlements: 1, activated: 1, sources: expected.sources });
      expect(attempts).toHaveLength(2);
      return;
    }
    delete config.offer.purchaseSelectionVersion;
    for (const field of ['paymentAccountRef', 'installationRef'] as const) {
      const prior = cfg[field], before = reads.length;
      cfg[field] = 'other-test-scope';
      for (const replay of [await call('checkout.create', purchase), await resume()]) {
        expect(replay).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
        expect(replay.value).not.toHaveProperty('paymentHandoff');
      }
      expect(reads).toHaveLength(before);
      cfg[field] = prior;
    }
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, paymentHandoff: made.value.paymentHandoff } });
    for (const invalid of [{ account: 'acct_other' }, { live: true }, { bank: true }, { amount: expectedTotal.amountMinor - 1 }]) {
      await paymentEvent(attempts[0]!, true, invalid)();
      expect((await installer!.query(`SELECT o.status, EXISTS(SELECT 1 FROM public.payment_method_refs m
        WHERE m.client_id=o.client_id) AS saved FROM public.commerce_orders o WHERE o.id=$1`, [orderRef])).rows)
        .toEqual([{ status: 'pending_payment', saved: false }]);
    }
    const failed = paymentEvent(attempts[0]!, false, { failed: true });
    expect(await failed()).toMatchObject({ status: 200 });
    const beforeDeclineResume = reads.length;
    checkoutDeclined = true;
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, paymentHandoff: made.value.paymentHandoff } });
    expect(reads.slice(beforeDeclineResume)).toEqual([attempts[0]!.id]);
    expect(attempts).toHaveLength(1);
    checkoutDeclined = false;
    const missing = paymentEvent(attempts[0]!);
    expect(await missing()).toMatchObject({ status: 200 });
    expect(await repairPaidActivation(runtime, config, orderRef)).toBeNull();
    expect((await listPaidActivationGaps(runtime, config)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, operation: 'activation', nextAction: 'repair-activation' }));
    const paid = paymentEvent(attempts[0]!, true);
    const blocker = await installer!.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
      expect(await paid()).toMatchObject({ status: 503 });
    } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    const foreign = structuredClone(config);
    foreign.purchase.taxExclusive!.paymentAccountRef = 'acct_other';
    expect((await listPaidActivationGaps(runtime, foreign)).gaps).toContainEqual(
      expect.objectContaining({ orderRef, nextAction: 'escalate' }));
    expect(await repairPaidActivation(runtime, foreign, orderRef)).toBeNull();
    const repaired = await repairPaidActivation(runtime, config, orderRef);
    expect(repaired).toMatchObject({ renewalAttachment: 'complete' });
    expect(await repairPaidActivation(runtime, config, orderRef)).toEqual(repaired);
    expect(await paid()).toMatchObject({ status: 200 });
    expect(await missing()).toMatchObject({ status: 200 });
    expect(await failed()).toMatchObject({ status: 200 });
    expect(await resume()).toMatchObject({ ok: true, value: { orderRef, status: 'paid' } });
    const sub = repaired.subscriptionId;
    expect((await installer!.query(`SELECT t.settlement_channel_key, a.rendered_disclosure, a.pricing_mode,
      t.authorization_ref, a.accepted_at=t.unattended_charge_authorized_at AS accepted
      FROM public.subscription_activations s JOIN public.subscription_renewal_terms t USING (subscription_id)
      JOIN public.subscription_terms_acceptances a USING (subscription_id,order_id) WHERE s.order_id=$1`, [orderRef])).rows)
      .toEqual([{ settlement_channel_key: referenceCardProvider, rendered_disclosure: renderedDisclosure, pricing_mode: 'net_fixed',
        authorization_ref: 'payment-intent:' + attempts[0]!.metadata.paymentIntentId, accepted: true }]);
    expect(attempts).toHaveLength(1);
    // Bring cycles due without moving the worker past database-clock tax expiry.
    await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
    const makeDue = (minutes: number) => installer!.query(
      "UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=$1", [sub, minutes]);
    const wrong = adapter('acct_other');
    await makeDue(3);
    expect((await run(Date.now(), wrong)).renewals).toContainEqual(
      expect.objectContaining({ subscriptionId: sub, status: 'deferred' }));
    expect(attempts).toHaveLength(1);
    for (const index of [1, 2]) {
      if (index === 2) await makeDue(2);
      const result = await run(Date.now());
      expect(result.renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
      expect(attempts).toHaveLength(index + 1);
      const request = attempts[index]!;
      expect(await storedScope(request.metadata.paymentIntentId!)).toEqual([{ scope }]);
      expect(quote.value.renewalSchedule).toMatchObject({ nextTotalMinor: 5500, nextShippingMinor: 500 });
      expect(request).toMatchObject({ off_session: true, confirm: true, payment_method: 'pm_test_mixed', customer: 'cus_test_mixed',
        payment_method_types: ['card'], capture_method: 'automatic', amount: 5899, currency: 'usd' });
      expect(request).not.toHaveProperty('setup_future_usage');
      const { rows: [op] } = await installer!.query(`SELECT op.id, op.lease_expires_at FROM public.subscription_renewal_operations op
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id WHERE i.id=$1`, [request.metadata.paymentIntentId]);
      if (index === 1) {
        const before = reads.length;
        await run(op.lease_expires_at.getTime() + 1, wrong);
        expect(reads).toHaveLength(before);
        await run(op.lease_expires_at.getTime() + 301000);
        expect(new Set(reads.slice(before))).toEqual(new Set([request.id]));
        expect(attempts).toHaveLength(2);
      }
      const settle = paymentEvent(request);
      expect(await settle()).toMatchObject({ status: 200 });
      expect(await settle()).toMatchObject({ status: 200 });
      const beforeRefund = taxLifecycle.stats();
      expect(await paymentEvent(request, false, { refund: true, account: 'acct_other' })()).toMatchObject({ status: 503 });
      expect(await paymentEvent(request, false, { refund: true })()).toMatchObject({ status: 503 });
      expect(taxLifecycle.stats()).toEqual(beforeRefund);
      const sold = (await installer!.query(`SELECT op.state, item.quantity, item.id, item.order_id FROM public.subscription_renewal_operations op
        JOIN public.commerce_orders o ON o.renewal_operation_id=op.id JOIN public.commerce_order_items item ON item.order_id=o.id
        WHERE op.id=$1`, [op.id])).rows;
      expect(sold).toEqual([{ state: 'succeeded', quantity: 1, id: expect.any(String), order_id: expect.any(String) }]);
      if (index === 2) {
        const { order_id: orderId, id: orderItemId } = sold[0]!;
        const principalRef = randomUUID();
        const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
          WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [sub, principalRef])).rows[0].id;
        const owner = { config, actor: { ...actor, principalRef, customerRef }, commandKey: randomUUID() };
        const other = { ...owner, actor: { ...owner.actor, principalRef: randomUUID() } };
        const tasks = { orderId, includeItems: true };
        const detail = { orderRef: orderId, locale: 'en' };
        const total = { currency: 'USD', amountMinor: 5899 };
        const selected = await bindings.actions['account.orders'](tasks, owner);
        expect(selected).toMatchObject({ ok: true, value: { order: {
          orderId, total, returns: [], items: [{ orderItemId, quantity: 1, sku, requestKey: 'return-item-' + orderItemId }],
        } } });
        const receipt = await bindings.actions['account.orderDetail'](detail, owner);
        expect(receipt).toMatchObject({ ok: true, value: { order: {
          refundBalance: { status: 'payment_review', remainingMinor: null },
          orderId, total, subtotal: { amountMinor: 5000 }, shipping: { amountMinor: 500 }, tax: { amountMinor: 399 },
          lines: [{ lineId: orderItemId, title: sku, quantity: 1, unitPrice: { amountMinor: 5000 }, total: { amountMinor: 5000 } }],
        } } });
        const schemas = await installed('shared/account-operation-schemas.ts');
        schemas.accountOrder.parse(selected.value);
        schemas.orderDetailResult.parse(receipt.value);
        expect(await bindings.actions['account.orders'](tasks, other)).toEqual({ ok: false, code: 'starter_order_not_found' });
        expect(await bindings.actions['account.orderDetail'](detail, other)).toEqual({ ok: false, code: 'starter_order_not_found' });
        // The same paid total cannot excuse a missing original position.
        await installer!.query('UPDATE public.commerce_order_items SET line_ordinal=2 WHERE id=$1', [orderItemId]);
        try {
          const denied = { ok: false, code: 'starter_order_lines_unavailable' };
          expect(await bindings.actions['account.orders'](tasks, owner)).toEqual(denied);
          expect(await bindings.actions['account.orderDetail'](detail, owner)).toEqual(denied);
        } finally {
          await installer!.query('UPDATE public.commerce_order_items SET line_ordinal=1 WHERE id=$1', [orderItemId]);
        }
      }
    }
    decline = true;
    await makeDue(1);
    const at = Date.now();
    expect((await run(at)).renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'refused' }));
    const manualReview = await verifyManualReview(sub);
    await run(at + 8 * 86400000);
    expect(await verifyManualReview(sub)).toEqual(manualReview);
    expect(new Set(attempts.map(row => row.key)).size).toBe(4);
    expect(attempts).toHaveLength(4);
    expect((await orderEvidence(runtime, config, orderRef)).netFixedExceptions).toMatchObject([
      { state: 'refused', nextAction: 'merchant_review' },
    ]);
    // The failure is recorded, but a net_fixed obligation is never eligible for automatic retry.
    expect((await installer!.query(`SELECT candidate.id IS NOT NULL AS queued
      FROM public.subscription_retry_obligations obligation
      LEFT JOIN public.subscription_retry_job_candidates(now()+interval '8 days',100,'native') candidate USING (id)
      WHERE obligation.subscription_id=$1`, [sub])).rows).toEqual([{ queued: false }]);
    await verifyDeclineNotices(sub);

    // Missing or contradictory dispatch evidence leaves one prepared attempt for reconciliation.
    config.offer.purchaseSelectionVersion = 2;
    decline = false;
    for (const response of ['lost', { amount: 6437 }, { currency: 'eur' }] as const) {
      createResponse = response;
      commandKey = randomUUID();
      const before = attempts.length;
      const another = { ...input, email: `interrupted-mixed-${before}@example.test` };
      const reviewed = (await call('offer.validate', another)).value;
      const interrupted = { ...another, expectedTotal: reviewed.expectedTotal, quoteAcceptance: reviewed.quoteAcceptance,
        disclosureVersion: reviewed.renewalNotice.disclosureVersion, renderedDisclosure: reviewed.renewalNotice.renderedDisclosure };
      const result = await call('checkout.create', interrupted);
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).not.toContain('synthetic_handoff');
      expect(attempts).toHaveLength(before + 1);
      const pending = attempts[before]!;
      expect(pending).toMatchObject({ amount: 6436, currency: 'usd' });
      for (const replay of [await call('checkout.create', interrupted), await resume()]) {
        expect(replay).toMatchObject({ ok: true, replayed: true, value: { orderRef: pending.metadata.orderRef, status: 'pending_payment' } });
        expect(replay.value).not.toHaveProperty('paymentHandoff');
      }
      expect(attempts).toHaveLength(before + 1);
      expect((await installer!.query(`SELECT status, provider_attempt_id, request_payload->'paymentScope' AS scope
        FROM public.payment_provider_attempts WHERE settlement_intent_id=$1`, [pending.metadata.paymentIntentId])).rows)
        .toEqual([{ status: 'created', provider_attempt_id: null, scope }]);
    }

    async function refundReaders(orderRef: string, editor: object) {
      const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
      const detail = async () => orderDetailResult.parse((await bindings.actions['account.orderDetail']({ orderRef, locale: 'en' }, editor)).value).order;
      const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
      const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
      const admin = composeAdminPortalActions({ pool: runtime, authorizeOperator: async () => true });
      const inspect = async () => {
        const { value } = await admin['operator.omsGetOrderDetail'](
          { orderId: orderRef, locale: 'en' }, { config, actor: { operatorRef: randomUUID() } });
        omsGetOrderDetailResult.parse(value);
        return value.order; // The host serializes the original object before schema validation.
      };
      return { detail, inspect };
    }

    // The card proof uses one disposable store. Keep different buyer and method
    // references for each initial capture, then assert the two children share it.
    async function purchaseGroups(box: boolean, fenceBeforeReceipt = false) {
      commandKey = randomUUID();
      const start = attempts.length;
      cardBuyer = fenceBeforeReceipt ? 'fenced_groups' : box ? 'box_groups' : 'plain_groups';
      const other = config.offer.products[1]!.sku;
      await setPrice(other, 1053); // $10 net after the ordinary recurring price adjustment.
      const base = box ? {
        bundle: { code: 'PICK', choices: [{ sku, quantity: 2 }, { sku: config.offer.products[2]!.sku, quantity: 4 }] },
      } : { sku };
      const groups = [{ cadenceDays: 28, lineKeys: ['short'] }, { cadenceDays: 56, lineKeys: ['long'] }];
      const cart = { ...input.cart, subscription: { ...input.cart.subscription, groups }, lines: [
        { ...base, quantity: 1, lineKey: 'short', mode: 'subscription' },
        { sku: other, quantity: 1, lineKey: 'long', mode: 'subscription' },
      ] };
      const request = { ...input, cart, email: cardBuyer + '@example.test' };
      config.offer.independentRenewals = false;
      expect(await call('offer.validate', request)).toMatchObject({ ok: false });
      config.offer.independentRenewals = true;
      const checkAddress = !box && !fenceBeforeReceipt;
      const previous = checkAddress ? await call('offer.validate', { ...request, line1: '2 Market Street' }) : null;
      const preview = await call('offer.validate', request);
      expect(preview, preview.code).toMatchObject({ ok: true, value: {
        expectedTotal: { amountMinor: box ? 6434 : 6436, currency: 'USD' },
        renewalSchedule: { groups: [
          { cadenceDays: 28, productMinor: 5000, shippingMinor: 500, totalMinor: 5500 },
          { cadenceDays: 56, productMinor: 1000, shippingMinor: 500, totalMinor: 1500 },
        ] },
      } });
      const { quoteAcceptance, expectedTotal, renewalNotice: { disclosureVersion, renderedDisclosure } } = preview.value;
      const submit = { ...request, quoteAcceptance, expectedTotal, disclosureVersion, renderedDisclosure };
      const changed = { ...cart, subscription: { ...cart.subscription, groups: [
        { cadenceDays: 28, lineKeys: ['long'] }, { cadenceDays: 56, lineKeys: ['short'] },
      ] } };
      expect(await call('checkout.create', { ...submit, cart: changed })).toMatchObject({ ok: false });
      expect(attempts).toHaveLength(start);
      // A fresh command must recheck the address even when both destinations cost the same.
      const checkoutState = async () => (await installer!.query(`SELECT
        (SELECT count(*)::int FROM public.commerce_orders) AS orders,
        (SELECT count(*)::int FROM public.fulfillment_inventory_reservations) AS holds`)).rows[0];
      const rejectPrevious = async () => {
        const before = await checkoutState(), calls = attempts.length;
        commandKey = randomUUID();
        expect(await call('checkout.create', { ...submit, quoteAcceptance: previous!.value.quoteAcceptance }))
          .toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
        expect(await checkoutState()).toEqual(before);
        expect(attempts).toHaveLength(calls);
      };
      if (checkAddress) {
        expect(previous).toMatchObject({ ok: true, value: { expectedTotal } });
        await rejectPrevious();
      }
      commandKey = randomUUID();
      const beforeSubmit = checkAddress ? await checkoutState() : null;
      const order = await call('checkout.create', submit);
      expect(order, order.code).toMatchObject({ ok: true, value: { paymentHandoff: { kind: 'client-confirmed' } } });
      const orderId = order.value.orderRef;
      if (beforeSubmit) {
        expect(await checkoutState()).toEqual({ orders: beforeSubmit.orders + 1, holds: beforeSubmit.holds + 2 });
        const acceptedKey = commandKey;
        const reservations = async () => (await installer!.query(`SELECT r.id, r.status, r.expires_at > now() AS current,
            l.sku, l.quantity::int AS units
          FROM public.fulfillment_inventory_reservations r
          JOIN public.fulfillment_inventory_reservation_lines l ON l.reservation_id=r.id
          WHERE r.purchase_order_id=$1 ORDER BY l.sku`, [orderId])).rows;
        const held = await reservations();
        expect(new Set(held.map(row => row.id)).size).toBe(2);
        expect(held).toHaveLength(2);
        expect(held).toEqual(expect.arrayContaining([sku, other].map(item => ({
          id: expect.any(String), status: 'held', current: true, sku: item, units: 1,
        }))));
        await rejectPrevious();
        expect(await reservations()).toEqual(held);
        expect(attempts).toHaveLength(start + 1);
        commandKey = acceptedKey;
      }
      const capture = attempts[start]!;
      expect(capture.amount).toBe(expectedTotal.amountMinor);
      const event = paymentEvent(capture, true);
      const duties = async (db = installer!) => (await db.query(`SELECT cadence_days AS days, status, subscription_id AS id,
        payment_method_ref_id AS method, acceptance_id AS consent, source_ordinals AS items
        FROM public.subscription_purchase_groups WHERE order_id=$1 ORDER BY cadence_days`, [orderId])).rows;
      if (fenceBeforeReceipt) {
        const { resolveNativePurchaseGroupRefund } =
          require('@openlup/platform/subscriptions') as typeof import('@openlup/platform/subscriptions');
        const captures = async () => (await installer!.query(`SELECT i.id FROM public.commerce_settlement_intents i
          JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
          WHERE i.order_id=$1 AND i.status='settled' AND e.state='settled' AND e.outcome='captured'`, [orderId])).rows;
        const { inspectGroupActivation } = await installed('host/group-activation.ts');
        const inspect = () => inspectGroupActivation(runtime, config, orderId, true);
        // Settlement commits before the method receipt. Fence only the long group in that gap.
        await installer!.query(`ALTER TABLE public.payment_method_ref_receipts ADD CONSTRAINT fixture_method_fault
          CHECK (idempotency_key NOT LIKE 'provider-webhook:%:method-ref') NOT VALID`);
        try {
          expect(await event()).toMatchObject({ status: 503 });
          expect(await captures()).toEqual([{ id: capture.metadata.paymentIntentId }]);
          expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'pending', method: null, consent: null })));
          expect((await inspect()).activation).toMatchObject({
            nextAction: 'escalate', blocker: 'purchase_evidence_missing',
          });
          expect(await resolveNativePurchaseGroupRefund(runtime!, orderId, 56)).toEqual({
            status: 'refund_required', lines: [{ sourceOrdinal: 2, quantity: 1 }],
          });
        } finally {
          await installer!.query('ALTER TABLE public.payment_method_ref_receipts DROP CONSTRAINT fixture_method_fault');
        }
        // Redelivery alone must activate the short group despite the unresolved refund.
        expect(await event()).toMatchObject({ status: 503 });
        const [short, long] = await duties();
        expect(short).toMatchObject({ days: 28, status: 'active', id: expect.any(String),
          method: expect.any(String), consent: expect.any(String) });
        expect(long).toMatchObject({ days: 56, status: 'refund_required', id: null, method: short.method, consent: short.consent });
        expect((await inspect()).activation.blocker).toBe('refund_required');
        expect(await event()).toMatchObject({ status: 503 });
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({
          renewalAttachment: 'pending', subscriptionId: short.id,
        });
        expect(await duties()).toEqual([short, long]);
        const principalRef = randomUUID();
        const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
          WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [short.id, principalRef])).rows[0].id;
        const readers = await refundReaders(orderId, { config, actor: { ...actor, principalRef, customerRef }, commandKey: randomUUID() });
        const verifyGroup = async (status: string, balance: object) => {
          for (const order of [await readers.detail(), await readers.inspect()]) {
            expect(order.groups).toMatchObject([{ cadenceDays: 28, status: 'active' }, { cadenceDays: 56, status }]);
            expect(order.refundBalance).toEqual(balance);
          }
        };
        await verifyGroup('refund_required', { status: 'confirmed', currency: 'USD', remainingMinor: 6436,
          groups: [{ cadenceDays: 56, remainingMinor: 1073 }] });
        const providerEventId = 'evt_' + randomUUID();
        expect(await paymentEvent(capture, false, { refund: true, refundMinor: 1073, providerEventId })()).toMatchObject({ status: 200 });
        const command = { orderId, idempotencyKey: randomUUID(), providerEventId,
          target: { kind: 'lines', lines: [{ sourceOrdinal: 2, quantity: 1 }] } };
        expect(await correct(command)).toMatchObject({ amountMinor: 1073, status: 'settled' });
        const corrected = { status: 'confirmed', currency: 'USD', remainingMinor: 5363, taxCorrectionMinor: 73,
          groups: [{ cadenceDays: 56, remainingMinor: 0 }] };
        await verifyGroup('refund_required', corrected);
        expect(await duties()).toEqual([short, long]);
        expect(await resolveNativePurchaseGroupRefund(runtime!, orderId, 56)).toEqual({ status: 'refunded', lines: [] });
        await verifyGroup('refunded', corrected);
        expect(await duties()).toEqual([short, { ...long, status: 'refunded' }]);
        expect(await captures()).toEqual([{ id: capture.metadata.paymentIntentId }]);
        expect(attempts).toHaveLength(start + 1);
        config.offer.independentRenewals = false;
        return;
      }
      const otherMethod = 'pm_test_other_' + cardBuyer;
      const rotateDefault = () => installer!.query(`SELECT public.payment_method_ref_upsert($1,
        (SELECT client_id FROM public.commerce_orders WHERE id=$2),NULL,$3,'card',$4,$5,NULL,
        'active',true,NULL,'{}','{}')`, [randomUUID(), orderId, referenceCardProvider, capture.customer, otherMethod]);
      if (box) {
        // The card is saved but the acceptance write has not committed yet.
        const lock = await installer!.connect();
        try {
          await lock.query('BEGIN');
          await lock.query('LOCK TABLE public.subscription_terms_acceptances IN SHARE MODE');
          expect(await event()).toMatchObject({ status: 503 });
        } finally { await lock.query('ROLLBACK'); lock.release(); }
        await rotateDefault();
        const { inspectGroupActivation, repairGroups } = await installed('host/group-activation.ts');
        const ready = await inspectGroupActivation(runtime, config, orderId, true);
        expect(ready.activation.nextAction).toBe('repair');
        expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'pending', consent: null })));
        await repairGroups(runtime, orderId, ready);
        expect(await duties()).toMatchObject([28, 56].map(days => ({ days, status: 'active', consent: expect.any(String) })));
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({ renewalAttachment: 'complete' });
      } else {
        // An unchanged initial amount cannot authorize a different second cadence.
        await expect(installer!.query(`SELECT public.commerce_create_order_draft_with_outbox($1,
          jsonb_set(metadata->'quoteSnapshot','{quote,context,renewalGroups,1,cadenceDays}','84'),
          jsonb_set(metadata->'orderDraftSnapshot','{context,renewalGroups,1,cadenceDays}','84'),client_id)
          FROM public.commerce_orders WHERE id=$2`, [randomUUID(), orderId]))
          .rejects.toThrow('commerce_order_draft_invalid_renewal_groups');
        await installer!.query(`ALTER TABLE public.subscription_method_state_events ADD CONSTRAINT fixture_group_fault
          CHECK (event_key NOT LIKE 'purchase:%:56') NOT VALID`);
        try {
          const read = () => call('checkout.read', { orderRef: orderId, token: order.value.token });
          expect(await read()).toMatchObject({ ok: true, value: { status: 'pending_payment' } });
          await event();
          const partial = await duties();
          expect(partial).toMatchObject([{ days: 28, status: 'active' }, { days: 56, status: 'pending', id: null }]);
          // A paid return and a redelivery cannot bypass the second group's failed attachment.
          const [redelivery, panel] = await Promise.all([event(), read()]);
          expect(redelivery).toMatchObject({ status: 503 });
          expect(panel).toMatchObject({ ok: true, value: { status: 'paid' } });
          expect(await duties()).toEqual(partial);
          expect(attempts).toHaveLength(start + 1);
        } finally {
          await installer!.query('ALTER TABLE public.subscription_method_state_events DROP CONSTRAINT fixture_group_fault');
        }
        // No payment callback or worker runs on the repair target.
        // Reuse the disposable starter cluster. Every host enforces the starter_runtime login.
        const pools: Pool[] = [];
        const hosts: (typeof bindings)[] = [];
        type Conflict = 'fenced' | 'disputed' | 'refunded';
        const connect = (name: 'recovery' | Conflict) => {
          const url = new URL(connection.href);
          url.search = ''; url.pathname = '/' + name;
          const runtime = new Pool({ connectionString: url.href });
          const runtimeUrl = url.href;
          url.username = 'starter_install';
          const owner = new Pool({ connectionString: url.href,
            options: (require('@openlup/platform/migrations') as typeof Migrations).qualifiedPostgresStartupOptions(selection) });
          pools.push(runtime, owner);
          return { owner, runtime, runtimeUrl };
        };
        try {
          const packet = await captureStoreJourney(installer!, 'partial-groups');
          const destination = connect('recovery');
          const freshTarget = await captureStoreJourney(destination.owner, 'destination');
          const restore = (owner: Pool) => restoreConnectedNativeStore({ owner, installation: selection, packet, freshTarget });
          expect(await restore(destination.owner)).toMatchObject({ replayed: false });
          expect(await restore(destination.owner)).toMatchObject({ replayed: true });
          // Snapshot the disconnected, restored database before repair changes either group.
          await Promise.all([destination.owner.end(), destination.runtime.end()]);
          for (const name of ['fenced', 'disputed', 'refunded']) {
            await bootstrap!.query(`CREATE DATABASE ${name} TEMPLATE recovery OWNER starter_install`);
          }
          const target = connect('recovery');
          const [original, pending] = await duties();
          expect(original).toMatchObject({ id: expect.any(String), method: expect.any(String), consent: expect.any(String) });
          expect(pending).toMatchObject({ method: original.method, consent: original.consent });
          expect(await duties(target.owner)).toEqual([original, pending]);
          expect((await target.owner.query('SELECT 1 FROM public.payment_capture_time_test_qualification')).rows).toEqual([]);
          const repair = () => repairPaidActivation(target.runtime, config, orderId);
          const repaired = await repair();
          expect(repaired).toMatchObject({ renewalAttachment: 'complete', subscriptionId: original.id });
          const [first, second] = await duties(target.owner);
          expect(first).toEqual(original);
          expect(second).toEqual({ ...pending, status: 'active', id: expect.any(String) });
          expect(second.id).not.toEqual(first.id);
          expect(await repair()).toEqual(repaired);
          expect(await duties(target.owner)).toEqual([first, second]);
          expect((await target.owner.query(`SELECT i.id, i.status, i.amount_minor::int AS amount,
            (SELECT count(*)::int FROM public.payment_provider_attempts a WHERE a.settlement_intent_id=i.id) AS attempts
            FROM public.commerce_settlement_intents i WHERE i.order_id=$1`, [orderId])).rows)
            .toEqual([{ id: capture.metadata.paymentIntentId, status: 'settled', amount: capture.amount, attempts: 1 }]);
          expect(await duties()).toEqual([original, pending]);
          await expect(restore(target.owner)).rejects.toMatchObject({ code: 'target_conflict' });

          // Keep the transfer witness independent. Operator notes are outside the transfer contract.
          const { composeAdminPortalActions } = await installed('host/admin-composition.ts');
          const { createSessions } = await installed('host/sessions.ts');
          const { omsGetOrderDetailResult } = await installed('shared/operator-operation-schemas.ts');
          const panels = async (copy: typeof target) => {
            const operatorRef = randomUUID(), principalRef = randomUUID();
            await copy.owner.query("INSERT INTO public.commerce_operators(id,label) VALUES($1,'Operator')", [operatorRef]);
            for (const id of [operatorRef, principalRef]) {
              await copy.owner.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES($1,$2)', [id, id + '@example.test']);
              await copy.owner.query(`INSERT INTO public.platform_human_memberships(principal_id,role,membership_state,membership_provenance,membership_accepted_at)
                VALUES($1,'admin','active','legacy',now())`, [id]);
            }
            const { rows: [client] } = await copy.owner.query(`UPDATE public.clients SET principal_id=$2
              WHERE id=(SELECT client_id FROM public.commerce_orders WHERE id=$1) RETURNING id`, [orderId, principalRef]);
            const host = copy.runtime === runtime ? bindings : await composeNativeBindings(copy.runtimeUrl, { secureCookies: false, originFor: () => null },
              config, { current: randomUUID() }, undefined, {
                taxLifecycle, paymentAdapter, paymentRailMode: 'test', captureDirectory: join(scratch, 'recovery-mail'),
              });
            if (host !== bindings) hosts.push(host);
            const actions = composeAdminPortalActions({ pool: copy.runtime, sessions: createSessions(false), authorizeOperator: async () => true });
            const context = { config, actor: { ...actor, operatorRef }, commandKey: randomUUID() };
            const admin = (name: string, input: object, ctx = context) =>
              dispatchAction({ ...host, actions }, name, { orderId, ...input }, ctx);
            const retry = { action: 'repair' };
            const hold = { action: 'hold', cadenceDays: 56, confirmed: true };
            const decide = (input: object, ctx = context) => admin('operator.omsGroupActivation', input, ctx);
            const read = async (status: string) => {
              const result = await admin('operator.omsGetOrderDetail', {});
              const groups = [{ cadenceDays: 28, status: 'active' }, { cadenceDays: 56, status }];
              expect(result).toMatchObject({ ok: true, value: { order: { activation: { groups,
                payment: { amountMinor: capture.amount, currency: 'USD', intentId: capture.metadata.paymentIntentId,
                  events: [{ outcome: 'captured' }] } } } } });
              const buyer = await host.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' },
                { config, actor: { ...actor, principalRef, customerRef: client.id }, commandKey: randomUUID() });
              expect(buyer).toMatchObject({ ok: true, value: { order: { groups } } });
              expect(JSON.stringify(buyer.value.order.groups)).toBe(JSON.stringify(groups));
              for (const panel of [buyer, result]) expect(panel.value.order).not.toHaveProperty('activationPending');
              return omsGetOrderDetailResult.parse(result.value).order;
            };
            const start = await read('pending');
            expect(start.activation.groups[1]).toMatchObject({ failureCode: '23514', canHold: true,
              positions: [{ sourceOrdinal: 2, quantity: 1 }] });
            expect(start.activation.nextAction).toBe('repair');
            expect(await decide(retry, { ...context, actor: { ...actor, operatorRef: principalRef } }))
              .toMatchObject({ ok: false, code: 'operator_required' });
            expect(await decide({ ...hold, confirmed: false })).toMatchObject({ ok: false });
            expect(await decide({ ...hold, cadenceDays: 28 })).toMatchObject({ ok: false });
            const foreign = structuredClone(config);
            foreign.purchase.taxExclusive!.paymentAccountRef = 'acct_other';
            const changed = { ...context, config: foreign };
            expect(await admin('operator.omsGetOrderDetail', {}, changed)).toMatchObject({ ok: true, value: { order: {
              activation: { nextAction: 'escalate', blocker: 'payment_scope_mismatch',
                groups: [{ canHold: false }, { status: 'pending', canHold: false }] },
            } } });
            for (const action of [retry, hold]) expect(await decide(action, changed))
              .toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
            return { host, read, decide, retry, hold };
          };
          const source = { owner: installer!, runtime: runtime!, runtimeUrl: connection.href };
          const repairPanel = await panels(source);
          // Drop the reply. The same operator request reads the resulting state.
          await repairPanel.decide(repairPanel.retry);
          const active = await duties();
          expect(active).toEqual([original, { ...pending, status: 'active', id: expect.any(String) }]);
          expect(await repairPanel.decide(repairPanel.retry)).toMatchObject({ ok: true });
          expect(await duties()).toEqual(active);
          const refreshed = await repairPanel.read('active');
          expect(refreshed.activation.nextAction).toBe('complete');
          expect(refreshed.activation.groups[0].subscriptionId).toBe(original.id);
          expect(refreshed.activation.groups[1]).toMatchObject({ canHold: false, positions: [{ sourceOrdinal: 2, quantity: 1 }] });
          expect(refreshed.operations.filter((op: { payload: { note?: string } }) =>
            op.payload.note?.includes('activation'))).toHaveLength(1);
          const conflict = async (name: Conflict) => {
            const copy = connect(name);
            const panel = await panels(copy);
            const { inspectGroupActivation, repairGroups } = await installed('host/group-activation.ts');
            const prior = await inspectGroupActivation(copy.runtime, config, orderId, true);
            // A signed dispute remains in ingress even when application fails.
            // Only a full refund changes the order status before position allocation.
            const evidence = name === 'disputed' ? { disputeMinor: 1073 }
              : name === 'fenced' ? { refund: true, refundMinor: 1073 } : { refund: true };
            expect(await paymentEvent(capture, false, evidence)(panel.host))
              .toMatchObject({ status: name === 'disputed' ? 503 : 200 });
            const detail = await panel.read('pending');
            expect(detail.activation).toMatchObject({
              nextAction: 'escalate', blocker: 'refund_reconciliation_required',
              groups: [{ canHold: false, positions: [{ sourceOrdinal: 1, quantity: 1 }] },
                { canHold: name !== 'refunded', positions: [{ sourceOrdinal: 2, quantity: 1 }] }],
            });
            expect(await panel.decide(panel.retry)).toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
            if (name === 'refunded') {
              expect(detail.status).toBe('refunded');
              expect(await panel.decide(panel.hold)).toMatchObject({ ok: false, code: 'starter_activation_repair_refused' });
              // A hold admitted before the refund must also fail at the locked write.
              await expect(repairGroups(copy.runtime, orderId, prior, 56)).rejects.toThrow('refund_reconciliation_required');
              expect((await panel.read('pending')).operations).toEqual(detail.operations);
            } else {
              expect(await event(panel.host)).toMatchObject({ status: 503 });
            }
            expect(await duties(copy.owner)).toEqual([original, pending]);
            return { copy, panel };
          };
          await conflict('disputed');
          await conflict('refunded');
          const { copy: fenced, panel: refundPanel } = await conflict('fenced');
          expect(await refundPanel.decide(refundPanel.hold)).toMatchObject({ ok: true });
          expect(await refundPanel.decide(refundPanel.hold)).toMatchObject({ ok: true });
          expect(await refundPanel.decide(refundPanel.retry)).toMatchObject({ ok: false });
          expect(await event(refundPanel.host)).toMatchObject({ status: 503 });
          const held = await refundPanel.read('refund_required');
          expect(held.activation.nextAction).toBe('escalate');
          expect(await duties(fenced.owner)).toEqual([original, { ...pending, status: 'refund_required' }]);
          expect(attempts).toHaveLength(start + 1);
          for (const copy of [source, fenced]) {
            expect((await copy.owner.query(`SELECT i.id FROM public.commerce_settlement_intents i
              JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
              WHERE i.order_id=$1 AND i.status='settled' AND e.state='settled' AND e.outcome='captured'`, [orderId])).rows)
              .toEqual([{ id: capture.metadata.paymentIntentId }]);
          }
        } finally {
          await Promise.all(hosts.map(host => host.close()));
          await Promise.all(pools.filter(db => !db.ended).map(db => db.end()));
        }
        expect(await repairPaidActivation(runtime, config, orderId)).toMatchObject({ renewalAttachment: 'complete' });
      }
      expect(await event()).toMatchObject({ status: 200 });
      const [short, long] = await duties();
      expect(short).toMatchObject({ days: 28, status: 'active', method: expect.any(String), consent: expect.any(String) });
      expect(long).toMatchObject({ days: 56, status: 'active', method: short.method, consent: short.consent });
      expect(short.id).not.toBe(long.id);
      expect(short.items).toHaveLength(box ? 4 : 1);
      expect(long.items).toEqual([short.items.length + 1]);
      expect((await installer!.query('SELECT subscription_id FROM public.payment_method_refs WHERE id=$1', [short.method])).rows)
        .toEqual([{ subscription_id: null }]);
      expect(await call('checkout.create', submit)).toMatchObject({ ok: true, replayed: true, value: { orderRef: orderId } });
      expect(await event()).toMatchObject({ status: 200 });
      expect(await duties()).toEqual([short, long]);
      expect(attempts).toHaveLength(start + 1);
      const ids = [short.id, long.id];
      expect((await installer!.query(`SELECT t.settlement_channel_key, s.cadence_days AS days, s.client_id,
        s.next_cycle_at = c.scheduled_at + s.cadence_days * interval '24 hours' AS aligned
        FROM public.subscriptions s JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
        JOIN public.subscription_cycles c ON c.subscription_id=s.id WHERE s.id=ANY($1) ORDER BY days`, [ids])).rows)
        .toMatchObject([28, 56].map(days => ({ days, aligned: true, settlement_channel_key: referenceCardProvider })));
      const principal = randomUUID();
      const customer = (await installer!.query(`UPDATE public.clients SET principal_id=$2
        WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [long.id, principal])).rows[0].id;
      if (box) {
        const owner = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const detail = await bindings.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' }, owner);
        expect(detail).toMatchObject({ ok: true, value: { order: { orderId, total: { amountMinor: 6434 },
          groups: [28, 56].map(cadenceDays => ({ cadenceDays, status: 'active' })),
          purchaseLines: expect.arrayContaining([expect.objectContaining({ mode: 'subscription', cadenceDays: 56 })]),
        } } });
        const { orderDetailResult } = await installed('shared/account-operation-schemas.ts');
        orderDetailResult.parse(detail.value);
        expect(await bindings.actions['account.orderDetail']({ orderRef: orderId, locale: 'en' },
          { ...owner, actor: { ...owner.actor, principalRef: randomUUID() } }))
          .toEqual({ ok: false, code: 'starter_order_not_found' });
        const { readAccountRenewal } = await installed('host/account-renewal.ts');
        const { subscriptions } = await readAccountRenewal(runtime, { principalId: principal, clientId: customer });
        expect(subscriptions).toEqual(expect.arrayContaining([28, 56].map(cadenceDays => expect.objectContaining({
          nextCharge: expect.objectContaining({ cadenceDays, amountMinor: cadenceDays === 28 ? 5500 : 1500,
            items: expect.arrayContaining([expect.objectContaining({ sku: expect.any(String) })]) }),
        }))));
      }
      if (!box) {
        await rotateDefault();
        expect(await paymentEvent(capture, true)()).toMatchObject({ status: 200 });
        expect((await installer!.query('SELECT active FROM public.payment_method_refs WHERE provider_method_ref=$1',
          [otherMethod])).rows).toEqual([{ active: true }]);
        await expect(runtime!.query('SELECT public.payment_method_ref_switch_active($1,$2,$3)',
          [randomUUID(), short.method, long.id])).rejects.toThrow('subscription_group_method_bound');
        expect((await runtime!.query(`SELECT public.subscription_method_health_read(id)->>'payment_method_ref_id' AS current
          FROM unnest($1::uuid[]) AS u(id)`, [ids])).rows).toEqual(ids.map(() => ({ current: short.method })));
        const { resolveSubscriptionDestinationForTax } = await installed('host/us-exclusive-tax.ts');
        const read = (id: string) => resolveSubscriptionDestinationForTax(runtime, id);
        const first = await read(short.id);
        expect(first).toMatchObject({ line1: input.line1, subdivisionCode: 'CA' });
        expect(await read(long.id)).toEqual(first);
        const customerContext = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const fresh = () => ({ ...customerContext, commandKey: randomUUID() });
        const schedules = async () => {
          const result = await dispatchAction(bindings, 'account.read', {}, fresh());
          expect(result).toMatchObject({ ok: true });
          return result.value.renewal.subscriptions;
        };
        const before = await schedules();
        const agreement = (rows: typeof before, id: string) => rows.find((row: { subscriptionId: string }) => row.subscriptionId === id);
        const original = agreement(before, long.id);
        expect(original.careRevision).toMatch(/^[a-f0-9]{64}$/);
        const accepted = async () => (await installer!.query(`SELECT o.*, (SELECT jsonb_agg(p ORDER BY p.id)
          FROM public.fulfillment_shipments p WHERE p.order_id=o.id) AS parcels
          FROM public.commerce_orders o WHERE o.id=$1`, [orderId])).rows;
        const history = await accepted();
        const address = { subscriptionRef: long.id, careRevision: original.careRevision, recipientName: 'Example Buyer',
          line1: '2 Market Street', city: input.city, postalCode: input.postalCode, phone: input.phone, countryCode: 'US', subdivisionCode: 'CA' };
        expect(await bindings.actions['subscription.savedAddress']({ subscriptionRef: long.id, careRevision: original.careRevision,
          savedAddressId: randomUUID(), savedUpdatedAt: new Date().toISOString() }, fresh()))
          .toMatchObject({ ok: false, code: 'starter_address_region_required' });
        // Commit a book edit on a second connection between review and native selection.
        const { composeAccountPreferences } = await installed('host/e4-composition.ts');
        const bookContext = () => ({ ...fresh(), config: configurations.supplements! });
        const writeBook = async (line1: string, addressId?: string) => {
          const result = await bindings.actions['account.addresses']({ action: 'upsert', kind: 'shipping',
            ...(addressId && { addressId }), line1, city: 'Example City', postalCode: '10001', country: 'ZZ' }, bookContext());
          expect(result).toMatchObject({ ok: true });
          return result.value.addresses[0];
        };
        const saved = await writeBook('Saved Street 1');
        const racing = composeAccountPreferences({ async connect() {
          const db = await runtime!.connect();
          return { release: () => db.release(), async query(sql: string, values?: unknown[]) {
            if (sql.includes('subscription_select_saved_shipping_address')) {
              await writeBook('Changed Street 2', saved.addressId);
            }
            return db.query(sql, values);
          } };
        } });
        const savedInput = { subscriptionRef: long.id, careRevision: original.careRevision,
          savedAddressId: saved.addressId, savedUpdatedAt: saved.updatedAt };
        expect(await racing['subscription.savedAddress'](savedInput, bookContext()))
          .toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        expect(agreement(await schedules(), long.id)).toEqual(original);
        const save = () => dispatchAction(bindings, 'subscription.address', address, customerContext);
        expect(await save()).toMatchObject({ ok: true, value: { appliesFrom: 'next_parcel', replayed: false } });
        expect(await save()).toMatchObject({ ok: true, value: { replayed: true } });
        expect(await bindings.actions['subscription.address'](address, fresh())).toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const skip = { subscriptionRef: long.id, careRevision: original.careRevision, action: 'skip' };
        expect(await bindings.actions['subscription.command'](skip, fresh())).toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const change = (input: object) => bindings.actions['subscription.command']({ subscriptionRef: long.id, ...input }, fresh());
        expect(await change({ action: 'pause', pausePreset: '2_weeks' })).toMatchObject({ ok: true });
        const paused = agreement(await schedules(), long.id);
        expect(await change({ action: 'set_pause_resume_date', mode: 'extend' })).toMatchObject({ ok: true });
        expect(await change({ action: 'resume', careRevision: paused.careRevision }))
          .toMatchObject({ ok: false, code: 'starter_subscription_stale' });
        const extended = agreement(await schedules(), long.id);
        expect(Date.parse(extended.pause.pauseEndsAt) - Date.parse(paused.pause.pauseEndsAt)).toBe(14 * 86400000);
        expect(await change({ action: 'resume', careRevision: extended.careRevision })).toMatchObject({ ok: true });
        const current = agreement(await schedules(), long.id);
        expect(current.effectiveAddress).toMatchObject({ appliesFrom: 'next_parcel' });
        expect(current.nextCharge).toEqual(original.nextCharge);
        const { composeSubscriptionCare } = await installed('host/native-composition.ts');
        const at = (delta: number) => composeSubscriptionCare(runtime,
          () => new Date(Date.parse(current.editCutoffAt) + delta).toISOString());
        const reviewed = { ...skip, careRevision: current.careRevision };
        expect(await at(0)(reviewed, fresh())).toMatchObject({ ok: false, code: 'subscription_edit_window_closed' });
        const key = fresh();
        expect(await at(-1)(reviewed, key)).toMatchObject({ ok: true, replayed: false });
        expect(await at(1)(reviewed, key)).toMatchObject({ ok: true, replayed: true });
        const after = await schedules();
        expect(agreement(after, short.id)).toEqual(agreement(before, short.id));
        const skipped = agreement(after, long.id);
        expect(Date.parse(skipped.nextCycleAt) - Date.parse(original.nextCycleAt)).toBe(56 * 86400000);
        await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2 WHERE subscription_id=$1 AND status='paid'",
          [long.id, skipped.nextCycleAt]);
        expect(await bindings.actions['subscription.address']({ ...address, careRevision: skipped.careRevision }, fresh()))
          .toMatchObject({ ok: false, code: 'payment_blocked' });
        expect(await bindings.actions['subscription.command']({ ...skip, careRevision: skipped.careRevision }, fresh()))
          .toMatchObject({ ok: false, code: 'subscription_lifecycle_payment_blocked' });
        expect(await accepted()).toEqual(history);
        expect(attempts).toHaveLength(start + 1);
        expect(await read(long.id)).toMatchObject({ line1: address.line1, subdivisionCode: 'CA' });
        expect(await read(short.id)).toEqual(first);
      }
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '57 days' WHERE subscription_id=ANY($1)", [ids]);
      const due = (selected: string[], minutes: number) => installer!.query(
        "UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=ANY($1)", [selected, minutes]);
      // Bring day 28, then day 56 into the current tax validity window.
      for (const [index, selected] of [[short.id], ids].entries()) {
        await due(selected, 4 - index);
        const before = attempts.length;
        const instant = Date.now();
        // On day 56 of the repaired purchase, overlap a second invocation while
        // the first charge is in flight. Lose its reply before serving the sibling.
        const overlap = !box && selected.length === 2;
        let contender: { state: string; rows: boolean; calls: number } | undefined;
        if (overlap) beforeLostReply = async () => {
          const second = await run(instant);
          contender = { state: second.diagnostics.state, rows: 'renewals' in second, calls: attempts.length - before };
        };
        const outcome = await run(instant);
        if (overlap) expect(contender).toEqual({ state: 'busy', rows: false, calls: 1 });
        for (const subscriptionId of selected) expect(outcome.renewals).toContainEqual(
          expect.objectContaining({ subscriptionId, status: 'awaiting_provider' }));
        const charges = attempts.slice(before);
        expect(charges.map(row => row.amount).sort()).toEqual((index ? [1609, box ? 5897 : 5899] : [box ? 5897 : 5899]));
        for (const charge of charges) {
          expect(charge).toMatchObject({ customer: capture.customer, payment_method: 'pm_test_' + cardBuyer, off_session: true });
          expect(await storedScope(charge.metadata.paymentIntentId!)).toEqual([{ scope }]);
          const settle = paymentEvent(charge);
          expect(await settle()).toMatchObject({ status: 200 });
          expect(await settle()).toMatchObject({ status: 200 });
        }
        // Sorted amounts alone would miss two subscriptions trading charges.
        const verifyCaptures = async () => {
          for (const charge of charges) {
            const { rows } = await installer!.query(`SELECT op.subscription_id, op.state, i.status
              FROM public.subscription_renewal_operations op
              JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
              JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
              WHERE i.id=$1 AND e.state='settled' AND e.outcome='captured'`, [charge.metadata.paymentIntentId]);
            expect(rows).toEqual([{ subscription_id: charge.amount === 1609 ? long.id : short.id,
              state: 'succeeded', status: 'settled' }]);
          }
        };
        if (overlap) await verifyCaptures();
        const repeated = await run(Date.now());
        if (overlap) {
          expect(['idle', 'completed']).toContain(repeated.diagnostics.state);
          await verifyCaptures();
        }
        expect(attempts).toHaveLength(before + selected.length);
      }
      expect(new Set(attempts.slice(start).map(row => row.key)).size).toBe(4);
      if (box) {
        const editor = { config, actor: { ...actor, principalRef: principal, customerRef: customer }, commandKey: randomUUID() };
        const read = async () => (await bindings.actions['account.read']({}, editor)).value.subscriptionEditors;
        const before = await read();
        const find = (rows: typeof before, id: string) => rows.find((row: { subscriptionId: string }) => row.subscriptionId === id);
        const boxEditor = find(before, short.id);
        expect(boxEditor).toMatchObject({ canEditUpcomingPackage: true, bundles: [{ editable: true,
          groups: [{ quantity: 2, skus: [sku, other] }, { quantity: 4, skus: [config.offer.products[2]!.sku] }] }] });
        const request = { subscriptionId: short.id, expectedTemplateVersion: boxEditor.templateVersion, action: 'edit_checkout_bundle',
          bundleLineKey: 'short', choices: [{ sku: other, quantity: 2 }, { sku: config.offer.products[2]!.sku, quantity: 4 }] };
        const review = await bindings.actions['subscription.preview']({ request }, editor);
        expect(review).toMatchObject({ ok: true, value: { effectiveCycleAt: boxEditor.nextCycleAt,
          shipping: { currentMinor: 500, proposedMinor: 500 }, taxMinor: null, newTotal: { amountMinor: 5500 } } });
        const accepted = { request: { ...request, quoteAcceptance: review.value.quoteAcceptance } };
        expect(await bindings.actions['subscription.command'](accepted, editor)).toMatchObject({ ok: true, value: { status: 'applied' } });
        expect(await bindings.actions['subscription.command'](accepted, editor)).toMatchObject({ ok: true, value: { status: 'replayed' } });
        const after = await read();
        expect(find(after, short.id)).toMatchObject({ templateVersion: boxEditor.templateVersion + 1,
          bundles: [{ choices: request.choices }] });
        expect(find(after, long.id)).toEqual(find(before, long.id));
        expect(await duties()).toEqual([short, long]);
        // Keep the original day 28 and 56 witnesses above. At day 84 the new allocation
        // changes per-line tax rounding by one cent while the net agreement is unchanged.
        await due([short.id], 2);
        expect((await run(Date.now())).renewals).toContainEqual(
          expect.objectContaining({ subscriptionId: short.id, status: 'awaiting_provider' }));
        expect(attempts).toHaveLength(start + 5);
        const third = attempts[start + 4]!;
        expect(third.amount).toBe(5898);
        expect(await bindings.actions['subscription.preview']({ request: { ...request,
          expectedTemplateVersion: boxEditor.templateVersion + 1 } }, editor)).toMatchObject({ ok: false, code: 'cycle_locked' });
        expect(await paymentEvent(third)()).toMatchObject({ status: 200 });
        expect(find(await read(), long.id)).toEqual(find(before, long.id));
      }
      if (!box) {
        const readSibling = async () => (await installer!.query(
          'SELECT * FROM public.subscriptions WHERE id=$1', [short.id])).rows;
        const sibling = await readSibling();
        expect(sibling).toHaveLength(1);
        decline = true;
        await due([long.id], 2);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: long.id, status: 'refused' }));
        await verifyManualReview(long.id);
        expect(await readSibling()).toEqual(sibling);
        decline = false;
        expect((await runtime!.query("SELECT public.subscription_command_apply($1,$2,$3,$4,'cancel','{}',now()) AS result",
          [principal, customer, randomUUID(), long.id])).rows[0].result).toMatchObject({ subscriptionStatus: 'cancelled' });
        await due([short.id], 1);
        expect((await run(Date.now())).renewals).toContainEqual(expect.objectContaining({ subscriptionId: short.id, status: 'awaiting_provider' }));
        expect(attempts).toHaveLength(start + 6);
        expect(await paymentEvent(attempts[start + 5]!)()).toMatchObject({ status: 200 });
      }
      await runtime!.query("SELECT public.payment_method_ref_deactivate($1,$2,'test')", [randomUUID(), short.method]);
      // Neither a replay nor a new event ID can grant new consent.
      expect(await event()).toMatchObject({ status: 200 });
      expect(await paymentEvent(capture, true)()).toMatchObject({ status: 200 });
      expect((await runtime!.query(`SELECT public.subscription_method_has_recorded_ref(id) AS recorded,
        public.subscription_method_chargeable_unattended(id,now()) AS chargeable,
        public.subscription_method_health_read(id)->>'payment_method_ref_id' AS current FROM unnest($1::uuid[]) AS u(id)`, [ids])).rows)
        .toEqual(ids.map(() => ({ recorded: true, chargeable: false, current: null })));
      config.offer.independentRenewals = false;
    }
    async function purchaseBox() {
      const sample = config.offer.products[2]!.sku, swapSku = config.offer.products[1]!.sku;
      const groups = [{ quantity: 2, skus: [sku, swapSku] }, { quantity: 4, skus: [sample] }];
      const card = { code: 'PICK', title: { en: 'Pick six', pl: 'Wybierz sześć' },
        permittedPurchaseModes: ['subscription'] as const, contents: { pricing: 'fixed' as const, groups } };
      config.offer.bundleOffers = [card];
      const id = randomUUID(), bundleId = randomUUID();
      await installer!.query(`INSERT INTO public.catalog_bundles(id,code,title,status,composition_constraint)
        VALUES($1,'PICK','Pick six','active',$2)`, [bundleId, { kind: 'choice', version: 1, data: { ...card.contents, editable: true } }]);
      for (const [index, code] of [sku, swapSku, sample].entries()) {
        await setPrice(code, 1500);
        await installer!.query(`INSERT INTO public.catalog_bundle_components(bundle_id,catalog_sku_id,quantity,sort_order)
          SELECT $1,id,4,$3 FROM public.catalog_skus WHERE sku=$2`, [bundleId, code, index]);
      }
      await installer!.query(`INSERT INTO public.catalog_bundle_prices(id,bundle_id,price_list_id,mode,target_price_minor,amount_kind,valid_from)
        SELECT $1,$2,id,'subscription',5000,'net',valid_from FROM public.price_lists WHERE region_code='US' AND status='active'`, [randomUUID(), bundleId]);
      await installer!.query('INSERT INTO public.commerce_promotion_definitions(promotion_id,definition,active) VALUES($1,$2,true)',
        [id, fixedPromotion(id, 500, sample)]);
      const box = { lineKey: 'box', mode: 'subscription', quantity: 1,
        bundle: { code: card.code, choices: [{ sku, quantity: 2 }, { sku: sample, quantity: 4 }] } };
      const extra = { lineKey: 'extra', sku: sample, mode: 'one_time', quantity: 1 };
      const request = { ...input, cart: { ...input.cart, lines: [box, extra] } };
      commandKey = randomUUID();
      const start = attempts.length;
      // The unselected alternative is sold separately. Its price cannot change the box allocation.
      for (const [price, saving, discount, shipping, total] of [
        [1000, 100, 0, 0, 6434], [1499, 500, 500, 500, 6968], [1501, 500, 500, 0, 6435],
      ] as const) {
        await setPrice(swapSku, price);
        await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
          [id, fixedPromotion(id, saving, swapSku)]);
        const cart = { ...input.cart, lines: [{ ...extra, sku: swapSku }, box] };
        const offer = await call('offer.validate', { ...input, cart });
        expect(offer, offer.code).toMatchObject({ ok: true, value: {
          discountMinor: discount, shippingMinor: shipping, totalMinor: total, quoteAcceptance: expect.any(String),
        } });
      }
      await setPrice(swapSku, 1500);
      await installer!.query('UPDATE public.commerce_promotion_definitions SET definition=$2 WHERE promotion_id=$1',
        [id, fixedPromotion(id, 500, sample)]);
      const review = await call('offer.validate', request);
      expect(review).toMatchObject({ ok: true, value: { subtotalMinor: 6500, discountMinor: 500,
        shippingMinor: 0, taxMinor: 434, totalMinor: 6434, renewalSchedule: { nextTotalMinor: 5500 } } });
      const { expectedTotal, quoteAcceptance, renewalNotice: { disclosureVersion, renderedDisclosure } } = review.value;
      const checkout = { ...request, expectedTotal, quoteAcceptance, disclosureVersion, renderedDisclosure };
      const create = () => call('checkout.create', checkout);
      const made = await create();
      expect(made).toMatchObject({ ok: true });
      const { orderRef } = made.value;
      expect((await installer!.query(`SELECT source_line_ordinal,quantity,unit_amount_minor::int FROM public.commerce_order_items
        WHERE order_id=$1 ORDER BY line_ordinal`, [orderRef])).rows.map(row =>
        [row.source_line_ordinal, row.quantity, row.unit_amount_minor])).toEqual([
        [1, 1, 834], [2, 1, 833], [3, 1, 834], [4, 3, 833], [5, 1, 1000],
      ]);
      expect((await installer!.query(`SELECT sum(l.quantity)::int AS units
        FROM public.fulfillment_inventory_reservation_lines l JOIN public.fulfillment_inventory_reservations r
          ON r.id=l.reservation_id WHERE r.purchase_order_id=$1`, [orderRef])).rows).toEqual([{ units: 7 }]);
      const initial = attempts[start]!;
      expect(initial.amount).toBe(6434);
      const settle = paymentEvent(initial, true);
      expect(await settle()).toMatchObject({ status: 200 });
      expect(await settle()).toMatchObject({ status: 200 });
      const { subscriptionId: sub } = await repairPaidActivation(runtime, config, orderRef);
      expect(sub).toBeTruthy();
      await installer!.query('UPDATE public.commerce_promotion_definitions SET active=false WHERE promotion_id=$1', [id]);
      expect(await create()).toMatchObject({ ok: true, replayed: true, value: { orderRef } });
      expect(attempts).toHaveLength(start + 1);
      // Before the first renewal, accept a same-price component substitution.
      const principalRef = randomUUID();
      const customerRef = (await installer!.query(`UPDATE public.clients SET principal_id=$2
        WHERE id=(SELECT client_id FROM public.subscriptions WHERE id=$1) RETURNING id`, [sub, principalRef])).rows[0].id;
      const editor = { config, actor: { principalRef, customerRef, operatorRef: null }, commandKey: randomUUID() };
      const history = await bindings.actions['account.orderDetail']({ orderRef, locale: 'en' }, editor);
      expect(history).toMatchObject({ ok: true, value: { order: { orderId: orderRef, total: { amountMinor: 6434 },
        discount: { amountMinor: 500 }, tax: { amountMinor: 434 }, groups: [],
        purchaseLines: expect.arrayContaining([expect.objectContaining({ mode: 'one_time' })]),
      } } });
      const edit = (first: string, version: number) => ({
        subscriptionId: sub, expectedTemplateVersion: version, action: 'edit_checkout_bundle', bundleLineKey: 'box',
        choices: [{ sku: first, quantity: 2 }, { sku: sample, quantity: 4 }],
      });
      const swap = async (first: string, version: number) => {
        const request = edit(first, version);
        const review = await bindings.actions['subscription.preview']({ request }, editor);
        expect(review).toMatchObject({ ok: true, value: { newTotal: { currency: 'USD', amountMinor: 5500 } } });
        const confirmed = { request: { ...request, quoteAcceptance: review.value.quoteAcceptance } };
        const save = () => bindings.actions['subscription.command'](confirmed, editor);
        if (version === 1) {
          for (const [a, b] of [[2, 3], [2, 5], [3, 3]]) {
            const invalid = { ...request, choices: [{ sku: first, quantity: a }, { sku: sample, quantity: b }] };
            expect(await bindings.actions['subscription.preview']({ request: invalid }, editor)).toMatchObject({ ok: false });
            expect(await bindings.actions['subscription.command']({ request: { ...invalid, quoteAcceptance: review.value.quoteAcceptance } },
              editor)).toMatchObject({ ok: false });
          }
          await installer!.query('UPDATE public.catalog_bundle_prices SET target_price_minor=5100 WHERE bundle_id=$1', [bundleId]);
          expect(await save()).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
          await installer!.query('UPDATE public.catalog_bundle_prices SET target_price_minor=5000 WHERE bundle_id=$1', [bundleId]);
          const fresh = await bindings.actions['subscription.preview']({ request }, editor);
          expect(fresh).toMatchObject({ ok: true });
          confirmed.request.quoteAcceptance = fresh.value.quoteAcceptance;
        }
        expect(await bindings.actions['subscription.command']({ request: { ...confirmed.request,
          quoteAcceptance: 'not-a-review' } }, editor)).toMatchObject({ ok: false, code: 'starter_quote_refresh_required' });
        expect(await save()).toMatchObject({ ok: true, value: { status: 'applied', templateVersion: version + 1 } });
        expect(await save()).toMatchObject({ ok: true, value: { status: 'replayed', templateVersion: version + 1 } });
        editor.commandKey = randomUUID();
        expect(await save()).toMatchObject({ ok: false, code: 'subscription_edit_stale_template' });
      };
      await swap(swapSku, 1);
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=now()-interval '29 days' WHERE subscription_id=$1", [sub]);
      for (const [index, chosen] of [swapSku, sku].entries()) {
        if (index) await swap(sku, 2);
        await installer!.query("UPDATE public.subscriptions SET next_cycle_at=now()-$2::int*interval '1 minute' WHERE id=$1", [sub, 3 - index]);
        if (!index) expect(await bindings.actions['subscription.preview']({ request: edit(sku, 2) }, editor))
          .toMatchObject({ ok: false, code: 'edit_window_closed' });
        if (index) {
          // A valid first-cycle seal has the same amount at every ordinal after
          // this swap. Attach it to the real, freshly built second snapshot.
          const { createNativeRenewalCodec, createPostgresRenewalStore } =
            require('@openlup/platform/subscriptions') as typeof import('@openlup/platform/subscriptions');
          const codec = createNativeRenewalCodec();
          const db = await runtime!.connect();
          try {
            await db.query('BEGIN');
            const store = createPostgresRenewalStore(db, codec, work => work(db));
            const now = new Date().toISOString();
            const due = (await store.listDue(50, now)).find(row => row.subscriptionId === sub)!;
            const current = await store.buildCycleSnapshots(due);
            const prior = (await db.query('SELECT cycle_snapshot FROM public.subscription_renewal_operations WHERE subscription_id=$1', [sub])).rows[0].cycle_snapshot;
            const replay = await store.claimDue({ snapshot: codec.decode(prior), workerId: 'replay', now: prior.pricingSnapshot.taxCalculationExpiresAt });
            expect(replay).toMatchObject({ state: 'succeeded', replayed: true, acquired: false });
            const snapshot = codec.withTax!(current, prior.pricingSnapshot);
            expect(snapshot.orderSnapshot.lines).toContainEqual(expect.objectContaining({ sku }));
            expect(snapshot.pricingSnapshot.totalAmountMinor).toBe(prior.totalAmountMinor);
            await expect(store.claimDue({ snapshot, workerId: 'stale-quote', now }))
              .rejects.toMatchObject({ code: '22023', message: 'subscription_renewal_snapshot_stale' });
          } finally {
            await db.query('ROLLBACK');
            db.release();
          }
        }
        const result = await run(Date.now());
        expect(result.renewals).toContainEqual(expect.objectContaining({ subscriptionId: sub, status: 'awaiting_provider' }));
        const charge = attempts[start + index + 1]!;
        expect(charge).toMatchObject({ off_session: true, amount: 5897 });
        expect(await paymentEvent(charge)()).toMatchObject({ status: 200 });
        expect((await installer!.query(`SELECT k.sku,sum(item.quantity)::int AS count
          FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.renewal_operation_id=i.renewal_operation_id
          JOIN public.commerce_order_items item ON item.order_id=o.id JOIN public.catalog_skus k ON k.id=item.sku_id
          WHERE i.id=$1 GROUP BY k.sku`, [charge.metadata.paymentIntentId])).rows)
          .toEqual(expect.arrayContaining([{ sku: chosen, count: 2 }, { sku: sample, count: 4 }]));
      }
      const { createPostgresOrderRefunds } = require('@openlup/platform/payments');
      const { detail, inspect } = await refundReaders(orderRef, editor);
      const renewals = async () => (await installer!.query(`SELECT s.status,s.template_version,s.next_cycle_at,
          i.id,i.status AS payment,i.amount_minor,i.settled_at,o.id AS order_id,o.status AS order_status
        FROM public.subscriptions s JOIN public.subscription_renewal_operations r ON r.subscription_id=s.id
        JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=r.id
        JOIN public.commerce_orders o ON o.renewal_operation_id=r.id WHERE s.id=$1 ORDER BY i.id`, [sub])).rows;
      const before = await renewals();
      expect(before).toHaveLength(2);
      const refunds = createPostgresOrderRefunds({ db: runtime, adapter: { capabilities: paymentAdapter.capabilities } });
      const providerEventId = 'evt_' + randomUUID();
      const refund = paymentEvent(initial, false, { refund: true, refundMinor: 894, providerEventId });
      expect(await refund()).toMatchObject({ status: 200 });
      const cmd = { orderId: orderRef, idempotencyKey: randomUUID(), providerEventId,
        target: { kind: 'lines', lines: [{ sourceOrdinal: 1, quantity: 1 }] } };
      expect(await refund()).toMatchObject({ status: 200, data: { replayed: true } });
      expect(await refunds.request(cmd)).toEqual({ status: 'unsupported' });
      expect((await detail()).refundBalance).toMatchObject({ status: 'payment_review', remainingMinor: null });
      expect(await refunds.recordExternal(cmd)).toMatchObject({ status: 'settled', correction: {
        fromMinor: 0, toMinor: 894, positions: [{ netDeltaMinor: -834, taxDeltaMinor: -60 }] } });
      expect(await refunds.recordExternal(cmd)).toMatchObject({ replayed: true });
      expect((await detail()).refundBalance).toMatchObject({ status: 'tax_review', remainingMinor: null });
      await correct(cmd);
      await correct(cmd);
      expect((await detail()).refundBalance).toEqual({ status: 'confirmed', currency: 'USD', remainingMinor: 5540, taxCorrectionMinor: 60, groups: [] });
      expect((await inspect()).refundBalance).toEqual((await detail()).refundBalance);
      const rest = { orderId: orderRef, idempotencyKey: randomUUID(), providerEventId: 'evt_' + randomUUID(), target: { kind: 'remaining' } };
      const finish = paymentEvent(initial, false, { refund: true, providerEventId: rest.providerEventId });
      expect(await finish()).toMatchObject({ status: 200 });
      await expect(correct({ ...rest, target: cmd.target })).rejects.toThrow('payment_refund_quantity_exceeded');
      await expect(correct(rest)).rejects.toThrow('lost_tax_reply');
      expect((await inspect()).refundBalance).toEqual({ status: 'tax_review', currency: 'USD', remainingMinor: null, groups: [] });
      expect(await detail()).toMatchObject({ status: 'refunded', refunds: [
        { amountMinor: 894, status: 'settled' }, { amountMinor: 5540, status: 'settled' },
      ], refundBalance: { status: 'tax_review', remainingMinor: null } });
      expect(await correct(rest)).toMatchObject({ replayed: true, amountMinor: 5540 });
      await correct(rest);
      expect((await detail()).refundBalance).toEqual({ status: 'confirmed', currency: 'USD', remainingMinor: 0, taxCorrectionMinor: 434, groups: [] });
      const rich = await inspect();
      expect(rich.refundBalance).toEqual((await detail()).refundBalance);
      const summary = await dispatchAction(bindings, 'operator.order', { orderRef },
        { config, actor: { ...actor, operatorRef: randomUUID() }, commandKey: randomUUID() });
      expect(summary.ok).toBe(true);
      expect(rich.purchaseLines?.length).toBeGreaterThan(0);
      expect(rich.bundleComponents?.length).toBeGreaterThan(0);
      expect(rich.refunds).toHaveLength(2);
      const purchaseKeys = ['purchaseLines', 'bundleComponents', 'refunds', 'refundBalance'];
      expect(Object.keys(rich).filter(key => purchaseKeys.includes(key))).toEqual(purchaseKeys);
      expect(rich).not.toHaveProperty('activationPending');
      expect(summary.value.purchaseLines).toEqual(rich.purchaseLines);
      expect(summary.value.refunds).toEqual(rich.refunds);
      expect(summary.value).not.toHaveProperty('refundBalance');
      expect(summary.value).not.toHaveProperty('bundleComponents');
      expect(corrections.size).toBe(2);
      expect(calls.map(r => [r.intent, r.fromMinor, r.toMinor])).toEqual([
        ['apply', 0, 894], ['apply', 894, 6434], ['recover', 894, 6434],
      ]);
      expect(calls[2]).toEqual({ ...calls[1], intent: 'recover' });
      expect(calls.filter(r => r.intent === 'apply').flatMap(r => r.positions)).toHaveLength(5);
      expect(await renewals()).toEqual(before);
      expect(attempts).toHaveLength(start + 3);
    }
  } finally {
    await installer!.query('UPDATE public.payment_capture_time_test_qualification SET provider_ref=$1', [providerKind]);
    await bindings.close();
  }
}

describe.sequential('keeps paid subscriptions independent of tax', () => {
  const tax = (fault: '' | 'refuse' | 'unsent' | 'slow' | 'lost' | `silent:${string}`) => writeFileSync(adapterLogPath + '.tax-fault', fault);
  const paidReadback = (on: boolean | string) => writeFileSync(adapterLogPath + '.paid-readback', on === true ? 'on' : on || 'off');
  const config = buildUsConfiguration();
  // Each purchase has its own buyer, so the attempt limit per email never applies.
  const buyer = (address: Record<string, string> = {}) => ({ locale: 'en', email: `tax-${randomUUID()}@example.test`, configuration: config.id, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY,
      country: 'US', subdivisionCode: 'NY', termsAccepted: true, termsRevision: config.legal.revision, firstName: 'Example', lastName: 'Buyer',
      phone: '2125550101', line1: '100 Broadway', city: 'New York', postalCode: '10005', ...address,
      cart: { schemaVersion: 1, configuration: config.id, mode: 'subscription', cadenceDays: config.offer.defaultCadenceDays,
        lines: [{ sku: config.offer.products[0]!.sku, quantity: 2 }] } });
  const buy = async (address?: Record<string, string>) => {
    const request = buyer(address);
    const offer = (await callAction('offer.validate', request)).body.value!;
    const disclosure = buildRoscaDisclosure({ locale: 'en', legalRevision: config.legal.revision, money: minor => `$${(minor / 100).toFixed(2)}`,
      cancelPath: '/account#subscriptions', quote: { ...(offer as unknown as OfferQuote), mode: 'subscription',
        cadenceDays: config.offer.defaultCadenceDays, taxIncluded: false } });
    const created = await callAction('checkout.create', { ...request, quoteAcceptance: offer.quoteAcceptance, expectedTotal: offer.expectedTotal,
      disclosureVersion: disclosure.disclosureVersion, renderedDisclosure: disclosure.renderedDisclosure });
    expect(created.body, JSON.stringify(created.body)).toMatchObject({ ok: true });
    return String(created.body.value!.orderRef);
  };
  const capture = async (order: string) => (await installer!.query(`SELECT i.id AS intent, i.amount_minor::int AS amount, p.provider_attempt_id AS remote
    FROM public.commerce_settlement_intents i JOIN public.payment_provider_attempts p ON p.settlement_intent_id=i.id WHERE i.order_id=$1`, [order])).rows[0];
  type Charge = { intent: string; amount: number; remote: string };
  const deliver = async (charge: Charge, id: string, createdAt = new Date().toISOString(), type = 'payment.succeeded', card = true) => {
    const webhook = signGatewayWebhook({ id, type, createdAt, providerPaymentRef: charge.remote, intentRef: charge.intent, amountMinor: charge.amount, currency: 'USD',
      ...(card ? { customerRef: 'cus_owned', paymentMethodRef: 'pm_owned_' + charge.remote, setupFutureUsage: 'off_session' } : {}) });
    return (await fetch(`${baseURL}/api/webhooks/${providerKind}`, { method: 'POST', headers: { Host: new URL(baseURL).host,
      ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature }, body: webhook.rawBody })).status;
  };
  const state = async (order: string) => (await installer!.query(`SELECT to_jsonb(q) AS row FROM (SELECT o.status AS "order", i.status AS intent, a.state AS activation,
      s.status AS subscription, t.subscription_id IS NOT NULL AS terms, op.state AS renewal, public.tax_transaction_read(o.id)->>'status' AS tax
    FROM public.commerce_orders o JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    LEFT JOIN public.subscription_activations a ON a.order_id=o.id LEFT JOIN public.subscriptions s ON s.id=a.subscription_id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
    LEFT JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE o.id=$1) q`, [order])).rows[0].row;
  const log = (op: string) => readAdapterLog().filter(row => row.op === op) as unknown as Array<{ request?: { transactionRef: string } }>;
  const sent = (from: number) => log('commit').slice(from).map(row => row.request);
  const commits = () => log('commit').length;
  const worker = () => JSON.parse(runCommand(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl,
    '--diagnostics'], app, { PGPASSWORD: 'synthetic-conformance' }).trim().split('\n').at(-1)!);
  const paidMail = async (order: string) => (await installer!.query(`SELECT status, attempts FROM public.outbox_events
      WHERE event_type='commerce.order.paid.email' AND aggregate_id=$1`, [order])).rows;
  const refusal = (orderRef: string) => ({ orderRef, reason: 'tax_transaction_commit_failed:tax_calculation_unusable' });
  const started = { order: 'paid', intent: 'settled', activation: 'active', subscription: 'active', terms: true };

  const start = async () => {
    const orderId = await buy();
    return { orderId, charge: await capture(orderId) as Charge };
  };
  const direct = async (input: { renewal?: boolean; now?: () => string } = {}) => {
    const { runScheduledRenewal } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const { createPrivateCapture } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/private-capture.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    return runScheduledRenewal(url.toString(), input.renewal === false ? { ...config, renewal: { ...config.renewal, enabled: false } } : config,
      { diagnostics: true, capture: createPrivateCapture(join(app, '.context/captured-messages')), ...(input.now ? { now: input.now } : {}) });
  };
  const nothing = { posted: 0, unposted: [] };
  const commitStarted = async (from: number) => {
    for (let i = 0; commits() === from && i < 100; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(commits()).toBe(from + 1);
  };

  it('quotes, charges and refunds other spellings of an address with the same tax, and refuses a state name', async () => {
    tax('');
    // Earlier tests in this file can change the price, so the usual spelling gives the amount.
    const { amount } = await capture(await buy()) as Charge;
    for (const address of [{ postalCode: '10005-0001' }, { subdivisionCode: 'ny' }, { subdivisionCode: 'US-NY' }] as Record<string, string>[]) {
      const orderId = await buy(address), charge = await capture(orderId) as Charge, reversed = log('reverse').length;
      expect(charge.amount).toBe(amount);
      expect(await deliver(charge, 'evt_address_' + orderId)).toBe(200);
      for (const event of ['first', 'second']) expect(await deliver(charge, `evt_address_${event}_${orderId}`, undefined, 'payment.refunded')).toBe(200);
      expect(await state(orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });
      expect(log('reverse')).toHaveLength(reversed + 1);
    }
    for (const subdivisionCode of ['New York', 'California']) {
      expect((await callAction('offer.validate', buyer({ subdivisionCode }))).body).toMatchObject({ ok: false });
    }
  }, 60_000);

  it('starts a first purchase, answers the provider and posts its sale later', async () => {
    tax('refuse');
    const { orderId, charge } = await start();
    expect(await state(orderId)).toMatchObject({ order: 'pending_payment', tax: 'pending' });
    const at = new Date().toISOString(), before = commits();
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'pending' });
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(worker().taxPosting.unposted).toContainEqual(refusal(orderId));
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'committed' });
    const requests = sent(before);
    expect(requests.length).toBeGreaterThan(2);
    for (const request of requests) expect(request).toEqual(requests[0]);
    // The same evidence reference as in earlier releases, so a sale whose reply they lost repeats unchanged.
    expect(requests[0]).toMatchObject({ captureEvidenceRef: 'capture:evt_tax_first' });
    expect(await deliver(charge, 'evt_tax_first', at)).toBe(200);
    expect(worker().taxPosting).toMatchObject(nothing);
    expect(sent(before)).toHaveLength(requests.length);
    // One paid-order email, however often the payment and the worker repeat.
    expect(await paidMail(orderId)).toEqual([{ status: 'processed', attempts: 1 }]);
  }, 120_000);

  it('posts one sale once for a webhook and two workers together, and repeats a lost reply unchanged', async () => {
    tax('refuse');
    const shared = await start();
    expect(await deliver(shared.charge, 'evt_shared', new Date().toISOString())).toBe(200);
    let before = commits();
    tax('slow');
    const runs = await Promise.all([direct({ renewal: false }), direct({ renewal: false }), deliver(shared.charge, 'evt_shared_again')]);
    // The event comes again when a worker holds the order.
    if (runs[2] !== 200) expect([runs[2], await deliver(shared.charge, 'evt_shared_after')]).toEqual([503, 200]);
    expect(commits()).toBe(before + 1);
    for (const run of [runs[0], runs[1]]) for (const row of run.taxPosting.unposted) {
      expect(row).toEqual({ orderRef: shared.orderId, reason: 'tax_posting_in_progress' });
    }
    expect(await state(shared.orderId)).toMatchObject({ ...started, tax: 'committed' });

    // A clock behind the capture proves nothing about the sale, so the event comes again.
    const early = await start();
    expect(await deliver(early.charge, 'evt_early', new Date(Date.now() + 8_000).toISOString())).toBe(503);
    expect(await state(early.orderId)).toMatchObject({ ...started, tax: 'pending' });
    await new Promise(resolve => setTimeout(resolve, 8_500));
    expect(await deliver(early.charge, 'evt_early_again')).toBe(200);
    expect(await state(early.orderId)).toMatchObject({ ...started, tax: 'committed' });

    const lost = await start();
    before = commits();
    tax('lost');
    // The subscription has started. Only the unknown sale makes the provider deliver the event again, as before.
    const at = new Date().toISOString();
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(503);
    expect(await state(lost.orderId)).toMatchObject({ ...started, tax: 'pending' });
    // An outage before the next send proves nothing about the first one.
    tax('unsent');
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(503);
    tax('lost');
    expect(worker().taxPosting).toMatchObject({ posted: 0, unposted: [{ orderRef: lost.orderId, reason: 'tax_posting_failed' }] });
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    const requests = sent(before);
    expect(requests).toHaveLength(4);
    for (const request of requests) expect(request).toEqual(requests[0]);
    expect(await deliver(lost.charge, 'evt_lost', at)).toBe(200);
    expect(sent(before)).toHaveLength(4);
  }, 180_000);

  it('finishes a purchase that an earlier release left without a subscription when its event is delivered again', async () => {
    tax('');
    const { orderId, charge } = await start(), at = new Date().toISOString();
    // An earlier release settled the payment and stopped before it saved the card.
    await installer!.query(`ALTER TABLE public.payment_method_ref_receipts ADD CONSTRAINT fixture_method_fault
      CHECK (idempotency_key NOT LIKE 'provider-webhook:%:method-ref') NOT VALID`);
    try { expect(await deliver(charge, 'evt_left', at)).toBe(503); }
    finally { await installer!.query('ALTER TABLE public.payment_method_ref_receipts DROP CONSTRAINT fixture_method_fault'); }
    expect(await state(orderId)).toMatchObject({ order: 'paid', intent: 'settled', activation: 'provisional', subscription: null });
    // That release did not record the pending sale of a first subscription either.
    await installer!.query('DELETE FROM public.tax_transactions WHERE order_id=$1', [orderId]);
    const gaps = JSON.parse(runCommand(process.execPath, ['lifecycle.mjs', 'activation-gaps', '--configuration', 'us-owned', '--database-url', runtimeUrl],
      app, { PGPASSWORD: 'synthetic-conformance' }).trim());
    expect(gaps.gaps).toContainEqual(expect.objectContaining({ orderRef: orderId, operation: 'activation', nextAction: 'escalate' }));
    const charged = log('execute').length;
    // The missing start does not hold back the sale.
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await deliver(charge, 'evt_left', at)).toBe(200);
    expect(await state(orderId)).toMatchObject({ ...started, tax: 'committed' });
    expect(log('execute')).toHaveLength(charged);
    expect(await paidMail(orderId)).toHaveLength(1);
  }, 120_000);

  it('reverses a sale that is posted while its full refund arrives, and posts none after a refund', async () => {
    const reversals = () => log('reverse').length;
    const refund = (charge: Charge, id: string, at?: string) => deliver(charge, id, at, 'payment.refunded');
    // Tax refused, or its adapter failed before it sent anything. The refund leaves nothing to post or reverse.
    for (const fault of ['refuse', 'unsent'] as const) {
      tax(fault);
      const unsent = await start();
      expect(await deliver(unsent.charge, 'evt_none_' + fault)).toBe(fault === 'refuse' ? 200 : 503);
      expect(await state(unsent.orderId)).toMatchObject({ ...started, tax: 'pending' });
      tax('');
      const counts = [commits(), reversals()];
      expect(await refund(unsent.charge, 'evt_none_refund_' + fault)).toBe(200);
      expect(worker().taxPosting).toMatchObject(nothing);
      expect([commits(), reversals()]).toEqual(counts);
      expect(await state(unsent.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    }
    // The order is cancelled after its payment and the store keeps the money, so its sale is still due until a refund.
    tax('unsent');
    const cancelled = [await start(), await start()], at = new Date().toISOString();
    for (const { orderId, charge } of cancelled) {
      expect(await deliver(charge, 'evt_cancelled_' + orderId, at)).toBe(503);
      await installer!.query("UPDATE public.commerce_orders SET status='cancelled',cancelled_at=now() WHERE id=$1", [orderId]);
    }
    tax('');
    expect(await refund(cancelled[1]!.charge, 'evt_cancelled_refund')).toBe(200);
    expect(await deliver(cancelled[0]!.charge, 'evt_cancelled_' + cancelled[0]!.orderId, at)).toBe(200);
    expect(await state(cancelled[0]!.orderId)).toMatchObject({ order: 'cancelled', tax: 'committed' });
    expect(worker().taxPosting).toMatchObject(nothing);
    expect(await state(cancelled[1]!.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    // The refund arrives while a worker is posting. It is recorded at once, and the repeated event reverses the posted sale.
    tax('refuse');
    const during = await start();
    expect(await deliver(during.charge, 'evt_during')).toBe(200);
    tax('slow');
    let posted = commits();
    const reversed = reversals(), again = new Date().toISOString();
    const posting = direct({ renewal: false });
    await commitStarted(posted);
    expect(await refund(during.charge, 'evt_during_refund', again)).toBe(503);
    expect(await state(during.orderId)).toMatchObject({ order: 'refunded', tax: 'pending' });
    expect((await posting).taxPosting).toMatchObject({ posted: 1, unposted: [],
      unreversed: expect.arrayContaining([{ orderRef: during.orderId, reason: 'tax_reversal_missing' }]) });
    for (let repeat = 0; repeat < 2; repeat += 1) expect(await refund(during.charge, 'evt_during_refund', again)).toBe(200);
    expect([commits(), reversals()]).toEqual([posted + 1, reversed + 1]);
    expect(await state(during.orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });

    // Two slow sales hold both places. The refund of a third order is still recorded at once and reversed by its next event.
    tax('');
    const [slowA, slowB, other] = [await start(), await start(), await start()];
    expect(await deliver(other.charge, 'evt_other')).toBe(200);
    tax('slow');
    posted = commits();
    const slow = [deliver(slowA.charge, 'evt_slow_a'), deliver(slowB.charge, 'evt_slow_b')];
    for (let i = 0; commits() < posted + 2 && i < 40; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
    expect(commits()).toBe(posted + 2);
    expect(await refund(other.charge, 'evt_other_refund', again)).toBe(503);
    expect(await state(other.orderId)).toMatchObject({ order: 'refunded', tax: 'committed' });
    expect(await Promise.all(slow)).toEqual([200, 200]);
    expect(await refund(other.charge, 'evt_other_refund', again)).toBe(200);
    expect(await state(other.orderId)).toMatchObject({ order: 'refunded', tax: 'reversed' });

    // The reply to the sale is lost and nobody knows whether it is posted, so the worker names the refunded order.
    tax('lost');
    const lost = await start();
    expect(await deliver(lost.charge, 'evt_refund_lost')).toBe(503);
    expect(await refund(lost.charge, 'evt_refund_lost_refund')).toBe(200);
    tax('');
    const { unposted, unreversed } = worker().taxPosting;
    expect(unposted).toEqual([]);
    expect(unreversed).toContainEqual({ orderRef: lost.orderId, reason: 'tax_sale_unconfirmed' });
    for (const orderRef of [during.orderId, other.orderId]) expect(unreversed).not.toContainEqual(expect.objectContaining({ orderRef }));
  }, 180_000);

  it('renews while tax refuses, by webhook and by status check, and posts each sale once', async () => {
    tax('');
    const { orderId, charge: initial } = await start();
    expect(await deliver(initial, 'evt_renewing')).toBe(200);
    const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [orderId])).rows[0].id;
    const nextCycle = async () => (await installer!.query('SELECT next_cycle_at FROM public.subscriptions WHERE id=$1', [subscription])).rows[0].next_cycle_at.getTime() as number;
    const charge = async () => {
      const at = new Date(Date.now() - 120_000).toISOString();
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, at]);
      await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, at]);
      worker();
      const order = (await installer!.query(`SELECT o.id FROM public.commerce_orders o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
        WHERE op.subscription_id=$1 ORDER BY op.created_at DESC LIMIT 1`, [subscription])).rows[0].id as string;
      expect(await state(order)).toMatchObject({ order: 'pending_payment', tax: 'pending' });
      return order;
    };
    const renewed = { order: 'paid', intent: 'settled', renewal: 'succeeded' };

    // Renewal by webhook: the cycle moves although tax refuses.
    tax('refuse');
    const byWebhook = await charge(), webhookCapture = await capture(byWebhook);
    expect(await deliver(webhookCapture, 'evt_tax_renewal')).toBe(200);
    expect(await state(byWebhook)).toMatchObject({ ...renewed, tax: 'pending' });
    expect(await nextCycle()).toBeGreaterThan(Date.now());
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    expect(await state(byWebhook)).toMatchObject({ ...renewed, tax: 'committed' });

    // Renewal by status check: no webhook ever arrives, so only the worker can post the sale.
    tax('refuse');
    const byReadback = await charge();
    const lease = (await installer!.query(`SELECT op.lease_expires_at FROM public.subscription_renewal_operations op
      JOIN public.commerce_orders o ON o.renewal_operation_id=op.id WHERE o.id=$1`, [byReadback])).rows[0].lease_expires_at.getTime() + 1;
    paidReadback('paid:' + (await capture(byReadback)).intent);
    // The run that settles the renewal also reports its sale.
    const settled = await direct({ now: () => new Date(lease).toISOString() });
    expect(settled.taxPosting).toMatchObject({ posted: 0, unposted: [refusal(byReadback)] });
    paidReadback(false);
    expect(await state(byReadback)).toMatchObject({ ...renewed, tax: 'pending' });
    expect(await nextCycle()).toBeGreaterThan(Date.now());
    expect(worker().taxPosting).toMatchObject({ posted: 0, unposted: [refusal(byReadback)] });
    tax('');
    // A failed run still names the unposted sale, whether the renewals or their setup fail.
    tax('refuse');
    for (const [file, fault] of [['owned/renewal-policy.ts', "export const renewalPolicy = async () => { throw new Error('fixture_policy_fault'); };\n"],
      ['owned/renewal-policy.ts', "throw new Error('fixture_policy_import_fault');\n"],
      ['owned/payment-rail.ts', "throw new Error('fixture_rail_fault');\n"]] as const) {
      const path = join(app, file), source = readFileSync(path, 'utf8');
      writeFileSync(path, fault);
      try {
        const failed = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
          { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
        expect(failed.status).not.toBe(0);
        expect(failed.stderr).toContain(JSON.stringify({ taxPosting: { posted: 0, unposted: [refusal(byReadback)] } }).slice(0, -2));
      } finally { writeFileSync(path, source); }
    }
    tax('');
    // Turning renewals off must not strand a sale that is already paid.
    const disabled = await direct({ renewal: false });
    expect(disabled).toMatchObject({ code: 'disabled', taxPosting: { posted: 1, unposted: [] } });
    expect(await state(byReadback)).toMatchObject({ ...renewed, tax: 'committed' });
    // Without a pending sale or renewals the run never loads the mount, so a mount that needs the web host's settings cannot fail it.
    const mount = join(app, 'owned/host-mount.ts'), mountSource = readFileSync(mount, 'utf8');
    writeFileSync(mount, "throw new Error('fixture_mount_fault');\n");
    try {
      for (const taxBasis of ['tax_inclusive', 'tax_exclusive'] as const) {
        const stopped = { ...config, renewal: { ...config.renewal, enabled: false }, purchase: { ...config.purchase, taxBasis } };
        const plain = spawnSync(process.execPath, ['--input-type=module', '-e', `const { runScheduledRenewal } = await import('./host/scheduled-renewal.ts');
          console.log((await runScheduledRenewal(${JSON.stringify(runtimeUrl)}, ${JSON.stringify(stopped)})).code);`],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
        expect(plain.stdout.trim(), plain.stderr).toBe('disabled');
      }
    } finally { writeFileSync(mount, mountSource); }
  }, 240_000);

  // The provider has the money and the run died before the store saved the payment's reference. The provider's signed
  // event names the store's payment intent and the payment, so it saves the reference itself and closes the case.
  const dieFile = () => adapterLogPath + '.die-after-charge';
  const readbacks = (intent: string) => (existsSync(adapterLogPath + '.readbacks') ? readFileSync(adapterLogPath + '.readbacks', 'utf8') : '')
    .split('\n').filter(line => line === intent).length;
  const waitFile = () => adapterLogPath + '.wait-after-charge';
  const dueRenewal = async () => {
    const { orderId, charge: initial } = await start();
    expect(await deliver(initial, 'evt_first_' + orderId)).toBe(200);
    const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [orderId])).rows[0].id as string;
    const due = new Date(Date.now() - 120_000).toISOString();
    await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, due]);
    await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, due]);
    return subscription;
  };
  const lostRenewal = async () => {
    const subscription = await dueRenewal();
    writeFileSync(dieFile(), '');
    try {
      const died = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(died.signal, died.stderr).toBe('SIGKILL');
    } finally { rmSync(dieFile()); }
    // The dead run also holds the lease of its job. The test ends that wait early.
    await installer!.query("UPDATE public.platform_job_controls SET lease_until=now()-interval '1 second' WHERE lease_until>now()");
    return renewalOf(subscription);
  };
  const renewalOf = async (subscription: string) => {
    const saved = (await installer!.query(`SELECT op.id AS operation, op.operation_fingerprint AS fingerprint, i.id AS intent, i.order_id AS "order",
        i.amount_minor::int AS amount, a.id AS attempt, a.request_payload AS request
      FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
      JOIN public.payment_provider_attempts a ON a.settlement_intent_id=i.id WHERE op.subscription_id=$1`, [subscription])).rows;
    expect(saved).toHaveLength(1);
    const row = saved[0] as { operation: string; fingerprint: string; intent: string; order: string; amount: number; attempt: string; request: Record<string, string> };
    const charges = () => readAdapterLog().filter(entry => entry.op === 'execute' && entry.intent === row.intent);
    expect(charges()).toHaveLength(1);
    const { readExceptions } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    return {
      ...row, charges, charge: { intent: row.intent, amount: row.amount, remote: charges()[0]!.id! } satisfies Charge,
      /** The lease of the last run ended, as after five minutes. */
      leaseEnds: () => installer!.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '10 minutes',
        attempt_prepared_at=least(attempt_prepared_at,now()-interval '10 minutes'), lease_expires_at=now()-interval '5 minutes' WHERE id=$1`, [row.operation]),
      event: async (id: string) => (await installer!.query(`SELECT payment_attempt_id AS attempt, processing_status AS status, provider_payment_id AS remote
        FROM public.payment_provider_attempt_evidence WHERE provider_event_id=$1`, [id])).rows,
      read: async () => {
        const { rows: [now] } = await installer!.query(`SELECT o.status AS "order", i.status AS intent, op.state AS renewal, op.external_attempt_ref AS reference,
            op.claim_generation::int AS runs, a.status AS attempt, a.provider_attempt_id AS remote, s.next_cycle_at>now() AS moved,
            (SELECT count(*)::int FROM public.commerce_orders r JOIN public.subscription_renewal_operations q ON q.id=r.renewal_operation_id WHERE q.subscription_id=s.id) AS orders
          FROM public.subscription_renewal_operations op JOIN public.commerce_settlement_intents i ON i.renewal_operation_id=op.id
          JOIN public.commerce_orders o ON o.id=i.order_id JOIN public.payment_provider_attempts a ON a.settlement_intent_id=i.id
          JOIN public.subscriptions s ON s.id=op.subscription_id WHERE op.id=$1`, [row.operation]);
        const items = (await readExceptions(runtime!, { scope: { kind: 'subscription', id: subscription } }, config.id, randomUUID()))!.items as Array<{ kind: string }>;
        return { ...now, cases: items.map(item => item.kind).sort(), charges: charges().length };
      },
    };
  };
  const lost = { order: 'pending_payment', intent: 'created', renewal: 'attempt_prepared', reference: null, attempt: 'created', remote: null,
    moved: false, orders: 1, cases: ['net_review', 'renewal_unconfirmed'], charges: 1 };
  // The review of a renewal with tax on top is open for every prepared payment. It says nothing about a lost reference.
  const review = ['net_review'];
  const closed = (remote: string) => ({ order: 'paid', intent: 'settled', renewal: 'succeeded', reference: remote, attempt: 'succeeded', remote,
    moved: true, orders: 1, cases: [], charges: 1 });
  const unlinked = (remote: string) => [{ attempt: null, status: 'received', remote }];
  type Lost = Awaited<ReturnType<typeof renewalOf>>;
  const send = async (renewal: Lost, id: string, change: Record<string, unknown> = {}) => {
    const webhook = signGatewayWebhook({ id, type: 'payment.succeeded', createdAt: new Date().toISOString(), providerPaymentRef: renewal.charge.remote,
      intentRef: renewal.intent, amountMinor: renewal.amount, currency: 'USD', ...change });
    return (await fetch(`${baseURL}/api/webhooks/${providerKind}`, { method: 'POST', headers: { Host: new URL(baseURL).host,
      ...ownConnection, 'Content-Type': 'application/json', 'x-card-gateway-signature': webhook.signature }, body: webhook.rawBody })).status;
  };

  it.each([false, true])('closes a renewal by the late event when its run died after the charge (status check finds payments: %s)', async found => {
    tax('');
    paidReadback(found);
    try {
      const suffix = found ? '_found' : '';
      // a. The event arrives while the lease of the dead run is live.
      const live = await lostRenewal();
      expect(await live.read()).toEqual({ ...lost, runs: 1, cases: review });
      expect(await send(live, 'evt_live' + suffix)).toBe(200);
      expect(await live.read()).toEqual({ ...closed(live.charge.remote), runs: 1 });
      expect(await live.event('evt_live' + suffix)).toMatchObject([{ attempt: live.attempt, remote: live.charge.remote }]);

      // b. The event arrives after the lease ended and before the next run.
      const ended = await lostRenewal();
      await ended.leaseEnds();
      expect(await ended.read()).toEqual({ ...lost, runs: 1 });
      expect(await send(ended, 'evt_ended' + suffix)).toBe(200);
      expect(await ended.read()).toEqual({ ...closed(ended.charge.remote), runs: 1 });

      // c. Another run took a new lease and could not confirm the payment. Then the event arrives.
      const retaken = await lostRenewal();
      await retaken.leaseEnds();
      worker();
      expect(await retaken.read()).toEqual({ ...lost, runs: 2 });
      const at = new Date().toISOString();
      // d. The same event twice, then a second event for the same payment.
      for (let repeat = 0; repeat < 2; repeat += 1) {
        expect(await send(retaken, 'evt_twice' + suffix, { createdAt: at })).toBe(200);
        expect(await retaken.read()).toEqual({ ...closed(retaken.charge.remote), runs: 2 });
      }
      expect(await send(retaken, 'evt_second' + suffix)).toBe(200);
      expect(await retaken.read()).toEqual({ ...closed(retaken.charge.remote), runs: 2 });

      // The provider refused the payment. The event alone ends nothing, and the renewal is an open case until the next run asks.
      const refused = await lostRenewal();
      const failure = { type: 'payment.failed', createdAt: at };
      await refused.leaseEnds();
      for (let repeat = 0; repeat < 2; repeat += 1) expect(await send(refused, 'evt_refused' + suffix, failure)).toBe(200);
      expect(await refused.read()).toEqual({ ...lost, runs: 1 });
      expect(await refused.event('evt_refused' + suffix)).toEqual(unlinked(refused.charge.remote));

      // No later run changes a result or charges again. The event alone was enough, without a status check.
      worker();
      for (const renewal of [live, ended, retaken]) expect(await renewal.read()).toMatchObject(closed(renewal.charge.remote));
      // The provider's answer of today decides, not the older event: the payment is still under way, or it was paid after all.
      expect(await refused.read()).toEqual(found ? { ...closed(refused.charge.remote), runs: 1 } : { ...lost, runs: 2 });
      for (const renewal of [live, ended, retaken]) expect(readbacks(renewal.intent)).toBe(0);
      expect(readbacks(refused.intent)).toBe(1);
    } finally { paidReadback(false); }
  }, 240_000);

  /** The mail that the subscription care writes until nothing waits. One pass takes a few messages, also those of earlier tests. */
  const careMail = async () => {
    const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const { runScheduledCare } = await load('host/scheduled-renewal.ts'), { createPrivateCapture } = await load('host/private-capture.ts');
    const url = new URL(runtimeUrl), inbox = mkdtempSync(join(tmpdir(), 'openlup-care-mail-'));
    url.password = 'synthetic-conformance';
    try {
      const pass = () => runScheduledCare(url.toString(), config, { publicOrigin: baseURL, capture: createPrivateCapture(inbox) });
      for (let left = 1, passes = 0; left > 0; passes++) {
        left = (await pass()).messages.sent;
        expect(passes).toBeLessThan(50);
      }
      return readdirSync(inbox, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.json')).map(file => readFileSync(join(inbox, file), 'utf8'));
    } finally { rmSync(inbox, { recursive: true, force: true }); }
  };
  it('records a refusal that it learns for a renewal with tax on top as before: no case, no other charge and one message', async () => {
    tax('');
    const refused = await lostRenewal(), later = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await refused.leaseEnds();
    expect(await send(refused, 'evt_refused_by_question', { type: 'payment.failed' })).toBe(200);
    paidReadback('refused:' + refused.intent);
    try {
      worker();
      const ended = await refused.read();
      expect(ended).toMatchObject({ order: 'pending_payment', renewal: 'refused', attempt: 'failed', remote: refused.charge.remote, moved: false, cases: review, charges: 1 });
      expect((await careMail()).filter(mail => mail.includes('renewal_declined'))).toHaveLength(1);
      expect((await installer!.query(`SELECT retry.state, retry.case_id, public.subscription_retry_decision(retry.id,$2::timestamptz)->>'route' AS route
        FROM public.subscription_retry_obligations retry WHERE retry.renewal_operation_id=$1`, [refused.operation, later])).rows).toEqual([{ state: 'waiting', case_id: null, route: 'manual' }]);
      await direct({ now: () => later });
      expect(await refused.read()).toMatchObject({ ...ended, runs: expect.any(Number) });
      expect((await careMail()).filter(mail => /renewal_declined|payment_failed/.test(mail))).toEqual([]);
    } finally { paidReadback(false); }
  }, 240_000);

  it('keeps a renewal with tax on top open while nobody can find its payment, says nothing to the customer, and books it by the late event', async () => {
    tax('');
    const load = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(app, file)).href);
    const renewal = await lostRenewal();
    // Past the 72 hours after which a renewal without tax on top ends with a message and a payment link.
    await installer!.query(`UPDATE public.subscription_renewal_operations SET claimed_at=now()-interval '74 hours', attempt_prepared_at=now()-interval '73 hours',
      lease_expires_at=now()-interval '72 hours' WHERE id=$1`, [renewal.operation]);
    const open = async () => {
      const { runs: _runs, ...now } = await renewal.read();
      expect(now).toEqual(lost);
      expect((await installer!.query(`SELECT (SELECT count(*)::int FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1) AS refusals,
          (SELECT provider_status FROM public.payment_provider_reconciliation_runs WHERE payment_intent_id=$2 AND payload->>'source'='renewal_payment_settle'
            ORDER BY checked_at DESC LIMIT 1) AS answer`, [renewal.operation, renewal.intent])).rows).toEqual([{ refusals: 0, answer: 'unconfirmed' }]);
    };
    worker();
    await open();
    expect((await careMail()).filter(mail => /renewal_declined|payment_failed/.test(mail) || mail.includes(renewal.operation))).toEqual([]);
    // The store never charges this renewal again, so it does not hold back the release of a restored store.
    const { holdStoreJobs, putBackStoreJobs, readHeldJobs } = await load('installation/held-jobs.ts'), db = await installer!.connect();
    try {
      const state = await holdStoreJobs(db, config, { reason: 'restored', backupAt: new Date(Date.now() - 3_600_000).toISOString() });
      try {
        expect(await direct()).toMatchObject({ kind: 'refused' });
        await open();
        const { paymentsWithoutResult } = await readHeldJobs(db, config);
        const subscription = (await db.query('SELECT subscription_id AS id FROM public.subscription_renewal_operations WHERE id=$1', [renewal.operation])).rows[0].id;
        expect(paymentsWithoutResult).toContainEqual(expect.objectContaining({ subscription, answer: 'unconfirmed', stopsRelease: false }));
      } finally { await putBackStoreJobs(db, state); }
    } finally { db.release(); }
    expect(await send(renewal, 'evt_after_three_days')).toBe(200);
    expect(await renewal.read()).toMatchObject(closed(renewal.charge.remote));
  }, 240_000);

  it('gives one result when the event arrives while a healthy run is between the charge and the save', async () => {
    tax('');
    const during = async (work: (renewal: Lost) => Promise<void>) => {
      const subscription = await dueRenewal(), before = readAdapterLog().filter(entry => entry.flow === 'off_session').length;
      writeFileSync(waitFile(), '');
      const run = spawn(process.execPath, ['lifecycle.mjs', 'renewal', '--configuration', 'us-owned', '--database-url', runtimeUrl],
        { cwd: app, stdio: ['ignore', 'pipe', 'pipe'], env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      let output = '';
      run.stdout!.on('data', chunk => { output += String(chunk); }); run.stderr!.on('data', chunk => { output += String(chunk); });
      const done = new Promise<number | null>(resolve => run.once('exit', resolve));
      try {
        for (let i = 0; readAdapterLog().filter(entry => entry.flow === 'off_session').length === before && i < 300; i += 1) await new Promise(resolve => setTimeout(resolve, 100));
        const renewal = await renewalOf(subscription);
        await work(renewal);
        rmSync(waitFile(), { force: true });
        expect(await done, output).toBe(0);
        return { renewal, output };
      } finally { rmSync(waitFile(), { force: true }); }
    };
    // The event wins. The run cannot save over it and reports an open result.
    const paid = await during(async renewal => {
      expect(await send(renewal, 'evt_healthy')).toBe(200);
      expect(await renewal.read()).toEqual({ ...closed(renewal.charge.remote), runs: 1 });
    });
    expect(await paid.renewal.read()).toEqual({ ...closed(paid.renewal.charge.remote), runs: 1 });
    expect(paid.output).toContain('awaiting_provider');
    // Both at the same moment. The run can still post the tax of the order: 503, and the provider sends the same event again.
    let answer: Promise<number> | undefined;
    const same = { createdAt: new Date().toISOString() };
    const race = await during(async renewal => { answer = send(renewal, 'evt_healthy_race', same); });
    if (await answer !== 200) expect(await send(race.renewal, 'evt_healthy_race', same)).toBe(200);
    expect(await race.renewal.read()).toEqual({ ...closed(race.renewal.charge.remote), runs: 1 });
  }, 240_000);

  it('finishes a half-saved reference by the event', async () => {
    tax('');
    // An event that names the store's attempt closes the case too.
    const named = await lostRenewal();
    expect(await send(named, 'evt_named', { attemptRef: named.attempt })).toBe(200);
    expect(await named.read()).toEqual({ ...closed(named.charge.remote), runs: 1 });

    // A search at the provider saves the reference on the operation only. The event completes it.
    const { runScheduledRenewal } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    const searched = await lostRenewal();
    await searched.leaseEnds();
    await runScheduledRenewal(url.toString(), config, { searchPaymentIntentsByMetadata: async ({ value }: { value: string }) =>
      ({ ids: value === searched.intent ? [searched.charge.remote] : [] }) });
    expect(await searched.read()).toEqual({ ...lost, runs: 2, reference: searched.charge.remote });
    expect(await send(searched, 'evt_searched')).toBe(200);
    expect(await searched.read()).toEqual({ ...closed(searched.charge.remote), runs: 2 });

    // A run that died between its two saves left the reference on the attempt only.
    const half = await lostRenewal(), at = new Date().toISOString();
    await runtime!.query('SELECT public.payment_provider_attempt_finalize($1,$2,$3,$4,$5,$6,$6,$7,NULL,$8,$8)',
      [`half:${half.attempt}:finalize`, half.intent, half.attempt, half.request.providerIdempotencyKey,
        half.request.providerRequestFingerprint, half.charge.remote, 'processing', '{}']);
    // A refusal gets 503, as before: the operation has no reference yet. A success is final and completes both.
    expect(await send(half, 'evt_half_refused', { type: 'payment.failed' })).toBe(503);
    expect(await send(half, 'evt_half', { createdAt: at })).toBe(200);
    expect(await half.read()).toEqual({ ...closed(half.charge.remote), runs: 1 });

  }, 240_000);

  it('saves nothing from an event with another amount, currency, attempt, provider or payment', async () => {
    tax('');
    const used = (await installer!.query("SELECT provider_attempt_id AS remote FROM public.payment_provider_attempts WHERE provider=$1 AND status='succeeded' LIMIT 1", [providerKind])).rows[0].remote as string;
    const other = await lostRenewal();
    await other.leaseEnds();
    const untouched = { ...lost, runs: 1 };
    const answers: Record<string, number> = {};
    answers.amount = await send(other, 'evt_amount', { amountMinor: other.amount + 1 });
    answers.currency = await send(other, 'evt_currency', { currency: 'XTS' });
    answers.attempt = await send(other, 'evt_attempt', { attemptRef: randomUUID() });
    answers.used = await send(other, 'evt_used', { providerPaymentRef: used });
    expect(await other.read()).toEqual(untouched);
    await installer!.query("UPDATE public.payment_provider_attempts SET provider='other_gateway' WHERE id=$1", [other.attempt]);
    answers.provider = await send(other, 'evt_provider');
    await installer!.query('UPDATE public.payment_provider_attempts SET provider=$2 WHERE id=$1', [other.attempt, providerKind]);
    expect(await other.read()).toEqual(untouched);
    // The same answers as before the store used a late event.
    expect(answers).toEqual({ amount: 200, currency: 200, attempt: 503, used: 200, provider: 200 });
  }, 240_000);

  it('assigns the case, also when an earlier release accepted its event without effect', async () => {
    tax('');
    const other = await lostRenewal(), lead = randomUUID(), at = new Date().toISOString();
    await other.leaseEnds();
    // The case has an owner, and its age is the age of the attempt.
    const { reconcileSupportAssignments } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-assignments.ts')).href);
    const { exceptionSources } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    const supervisor = randomUUID();
    for (const id of [lead, supervisor]) {
      await installer!.query('INSERT INTO public.platform_human_principals(principal_id,email) VALUES ($1,$2)', [id, id + '@example.invalid']);
      await installer!.query(`INSERT INTO public.platform_human_memberships(principal_id, role, membership_state, membership_provenance, membership_accepted_at)
        VALUES ($1,'admin','active','legacy',now())`, [id]);
    }
    await installer!.query('INSERT INTO public.support_assignment_roster(store_id,lead_id,supervisor_id) VALUES($1,$2,$3)', [config.id, lead, supervisor]);
    try {
      await reconcileSupportAssignments(runtime!, config.id);
      const { rows } = await runtime!.query(`${exceptionSources} SELECT public.support_assignment_head($1,p.reference,p.witness) AS assignment
        FROM projected p WHERE p.reference=$2`, [config.id, 'renewal_unconfirmed:' + other.operation]);
      expect(rows).toMatchObject([{ assignment: { status: 'assigned', ownerId: lead, ageUnknown: false } }]);
    } finally {
      await installer!.query('DELETE FROM public.support_assignment_roster WHERE store_id=$1', [config.id]);
    }
    // An event that an earlier release accepted and could not match stays without effect. It still names the payment to ask about.
    await installer!.query("UPDATE public.payment_provider_attempts SET provider='other_gateway' WHERE id=$1", [other.attempt]);
    expect(await send(other, 'evt_before', { createdAt: at })).toBe(200);
    await installer!.query('UPDATE public.payment_provider_attempts SET provider=$2 WHERE id=$1', [other.attempt, providerKind]);
    expect(await other.event('evt_before')).toEqual(unlinked(other.charge.remote));
    expect(await send(other, 'evt_before', { createdAt: at })).toBe(200);
    expect(await other.read()).toEqual({ ...lost, runs: 1 });
    expect(await other.event('evt_before')).toEqual(unlinked(other.charge.remote));
    paidReadback('paid:' + other.intent);
    try { worker(); } finally { paidReadback(false); }
    expect(await other.read()).toEqual({ ...closed(other.charge.remote), runs: 1 });
  }, 240_000);

  it('a later run closes a renewal whose payment was still processing when the operator recorded it', async () => {
    tax('');
    const { countUnconfirmedRenewals } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/support-exceptions.ts')).href);
    const run = (command: string, ...more: string[]) => {
      const done = spawnSync(process.execPath, ['lifecycle.mjs', command, '--configuration', 'us-owned', '--database-url', runtimeUrl, ...more],
        { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(done.stdout, done.stderr).not.toBe('');
      return JSON.parse(done.stdout.trim().split('\n').at(-1)!) as object;
    };
    try {
      const waiting = await lostRenewal();
      await waiting.leaseEnds();
      const count = await countUnconfirmedRenewals(runtime!);
      const args = ['--operation', waiting.operation, '--reference', waiting.charge.remote, '--operator', 'Example Operator', '--reason', 'Case 42'];
      paidReadback('paid:');
      expect(run('renewal-result', ...args)).toMatchObject({ kind: 'refused', code: 'provider_payment_unproven' });
      paidReadback('pending:' + waiting.intent);
      expect(run('renewal-result', ...args)).toMatchObject({ result: 'pending', code: 'provider_processing' });
      expect((await waiting.read()).cases).toEqual(['net_review', 'renewal_unconfirmed']);
      // Neither an event nor a second command: the ordinary run reads the payment again.
      paidReadback('paid:' + waiting.intent);
      const from = new Date();
      expect(run('renewal')).toMatchObject({ renewals: [], retries: [] });
      const read = await waiting.read();
      expect(read).toEqual({ ...closed(waiting.charge.remote), runs: read.runs });
      expect(await countUnconfirmedRenewals(runtime!)).toBe(count - 1);
      const times = (await installer!.query('SELECT occurred_at,outcome,state FROM public.payment_truth_events WHERE settlement_intent_id=$1', [waiting.intent])).rows;
      expect(times).toHaveLength(1); expect(times[0].occurred_at.getTime()).toBeGreaterThanOrEqual(from.getTime()); expect(times[0].occurred_at.getTime()).toBeLessThanOrEqual(Date.now());
      await run('renewal'); expect(await waiting.read()).toEqual(read);
    } finally { paidReadback(false); }
  }, 240_000);

  it('records a payment that the operator found at the provider, and changes nothing for one that the store cannot settle', async () => {
    tax('');
    const command = (renewal: Lost, reference = renewal.charge.remote) => {
      const run = spawnSync(process.execPath, ['lifecycle.mjs', 'renewal-result', '--configuration', 'us-owned', '--database-url', runtimeUrl,
        '--operation', 'renewal_unconfirmed:' + renewal.operation, '--reference', reference, '--operator', 'Example Operator', '--reason', 'Case 42'],
      { cwd: app, encoding: 'utf8', env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance' } });
      expect(run.stdout, run.stderr).not.toBe('');
      return { status: run.status, ...JSON.parse(run.stdout.trim().split('\n').at(-1)!) as object };
    };
    const refusal = (code: string) => ({ status: 1, kind: 'refused', code, fix: expect.any(String) });
    try {
      const paid = await lostRenewal();
      await paid.leaseEnds();
      paidReadback(true);
      expect(command(paid)).toEqual(refusal('provider_payment_unproven'));
      paidReadback('paid:' + randomUUID());
      expect(command(paid)).toEqual(refusal('provider_payment_mismatch'));
      expect(await paid.read()).toEqual({ ...lost, runs: 1 });
      paidReadback('paid:' + paid.intent);
      const asked = readbacks(paid.intent);
      expect(command(paid)).toEqual({ status: 0, kind: 'recorded', result: 'succeeded', replayed: false });
      expect(await paid.read()).toEqual({ ...closed(paid.charge.remote), runs: 1 });
      expect(command(paid)).toEqual({ status: 0, kind: 'recorded', result: 'succeeded', replayed: true });
      expect(readbacks(paid.intent)).toBe(asked + 1);

      const refused = await lostRenewal();
      await refused.leaseEnds();
      paidReadback('pending:' + refused.intent);
      expect(command(refused)).toEqual({ status: 0, kind: 'recorded', result: 'pending', replayed: false, code: 'provider_processing', fix: expect.any(String) });
      expect(await send(refused, 'evt_after_pending', { type: 'payment.failed' })).toBe(200);
      expect(await refused.read()).toMatchObject({ intent: 'failed', renewal: 'refused', cases: ['net_review'] });
      paidReadback('paid:' + refused.intent);
      const before = await refused.read();
      expect(command(refused, 'cg_second_payment')).toEqual(refusal('payment_not_recordable'));
      expect(await refused.read()).toEqual(before);

      // The payment of the refused attempt itself: a new event settles it.
      const late = await lostRenewal();
      await late.leaseEnds();
      paidReadback('pending:' + late.intent);
      expect(command(late)).toMatchObject({ result: 'pending' });
      expect(await send(late, 'evt_late_refusal', { type: 'payment.failed' })).toBe(200);
      paidReadback('untimed:' + late.intent);
      expect(command(late)).toEqual(refusal('payment_not_recordable'));
      expect((await late.read()).cases).toEqual(['net_review']);
      expect(await send(late, 'evt_late_success')).toBe(200);
      expect(await late.read()).toMatchObject({ order: 'paid', intent: 'settled', cases: [], charges: 1 });

      // The command also works while renewals are off, and it sends no mail and starts no run.
      const { recordRenewalPayment } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
      const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
      const off = await lostRenewal();
      await off.leaseEnds();
      paidReadback('paid:' + off.intent);
      expect(await recordRenewalPayment(url.toString(), { ...config, renewal: { ...config.renewal, enabled: false } },
        { operationId: off.operation, providerPaymentRef: off.charge.remote, operator: 'Example Operator', reason: 'Case 42' }))
        .toEqual({ kind: 'recorded', result: 'succeeded', replayed: false });
      expect(await off.read()).toEqual({ ...closed(off.charge.remote), runs: 1 });
    } finally { paidReadback(false); }
  }, 240_000);

  it('sends order mail and starts a renewal while the tax provider never answers for one sale, and still posts the next sale', async () => {
    // Renewals that an earlier case settled without a tax job are posted first, so only the two sales below are open.
    tax('');
    expect(worker().taxPosting).toMatchObject({ unposted: [] });
    tax('refuse');
    const silent = await start(), behind = await start();
    for (const { orderId, charge } of [silent, behind]) expect(await deliver(charge, 'evt_waits_' + orderId)).toBe(200);
    tax(`silent:${silent.orderId}`);
    const from = commits(), asked = () => sent(from).map(request => request!.transactionRef), sale = (order: { orderId: string }) => `sale:${order.orderId}`;
    // The jobs of the store's own worker, each in its own loop. Only the pause between two passes is shorter.
    const child = spawn(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', `
      const { runWorker, storeWorkerJobs } = await import('./host/worker.ts');
      const { selectConfiguration } = await import('./owned/store.config.ts');
      const { env } = await import('node:process');
      const config = structuredClone(selectConfiguration('us-owned'));
      config.renewal.cadenceSeconds = 1;
      await runWorker({ connectionString: env.WORKER_DATABASE, configuration: config.id, jobs: storeWorkerJobs(env.WORKER_DATABASE, config, env.WORKER_ORIGIN),
        signal: new AbortController().signal, ready() {}, print: line => console.log(line), lost: () => process.exit(1) });`],
    { cwd: app, env: { ...processEnvironment, PGPASSWORD: 'synthetic-conformance', WORKER_DATABASE: runtimeUrl, WORKER_ORIGIN: baseURL }, stdio: ['ignore', 'pipe', 'pipe'] });
    let said = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { said += String(text); });
    try {
      await vi.waitFor(() => expect(asked(), said).toEqual([sale(silent)]), { timeout: 30_000, interval: 100 });
      // Paid and due only now, so a pass that began earlier cannot have done this work.
      const next = await start();
      expect(await deliver(next.charge, 'evt_next_' + next.orderId)).toBe(200);
      const subscription = (await installer!.query('SELECT subscription_id AS id FROM public.subscription_activations WHERE order_id=$1', [next.orderId])).rows[0].id;
      const at = new Date(Date.now() - 120_000).toISOString();
      await installer!.query("UPDATE public.subscription_cycles SET scheduled_at=$2::timestamptz-interval '28 days' WHERE subscription_id=$1", [subscription, at]);
      await installer!.query('UPDATE public.subscriptions SET next_cycle_at=$2::timestamptz WHERE id=$1', [subscription, at]);
      await vi.waitFor(async () => {
        expect(await paidMail(next.orderId), said).toEqual([{ status: 'processed', attempts: 1 }]);
        const renewals = await installer!.query('SELECT o.status FROM public.commerce_orders o JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id WHERE op.subscription_id=$1', [subscription]);
        expect(renewals.rows, said).toEqual([{ status: 'pending_payment' }]);
      }, { timeout: 20_000, interval: 200 });
      // The tax job still waits for its first answer: it has not reached the second sale. The webhook posted the new one.
      expect(asked()).toEqual([sale(silent), sale(next)]);
      await vi.waitFor(async () => expect(await state(behind.orderId), said).toMatchObject({ tax: 'committed' }), { timeout: 40_000, interval: 500 });
      expect(await state(silent.orderId)).toMatchObject({ ...started, tax: 'pending' });
    } finally {
      child.kill('SIGKILL');
      if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    }
    // The command still posts tax itself, with the same request.
    tax('');
    expect(worker().taxPosting).toMatchObject({ posted: 1, unposted: [] });
    const requests = sent(from).filter(request => request!.transactionRef === sale(silent));
    expect(requests.length).toBeGreaterThan(1);
    for (const request of requests) expect(request).toEqual(requests[0]);
    expect(asked().filter(ref => ref === sale(behind))).toHaveLength(1);
  }, 180_000);

  it('posts a sale once when two tax jobs and the renewal command meet, and posts none while the jobs are held', async () => {
    const { runScheduledTaxPosting } = await import(/* @vite-ignore */ pathToFileURL(join(app, 'host/scheduled-renewal.ts')).href);
    const url = new URL(runtimeUrl); url.password = 'synthetic-conformance';
    const job = () => runScheduledTaxPosting(url.toString(), config);
    tax('refuse');
    const shared = await start();
    expect(await deliver(shared.charge, 'evt_two_jobs')).toBe(200);
    tax('slow');
    const before = commits();
    await installer!.query("INSERT INTO public.commerce_settings (key,value_text) VALUES ('starter_jobs_hold',$1)", [JSON.stringify({
      backupAt: new Date(Date.now() - 60_000).toISOString(), heldAt: new Date().toISOString(), reason: 'restored', paused: {} })]);
    try { expect(await job()).toMatchObject({ kind: 'refused', code: 'starter_jobs_held' }); }
    finally { await installer!.query("DELETE FROM public.commerce_settings WHERE key='starter_jobs_hold'"); }
    expect(commits()).toBe(before);
    const runs = await Promise.all([job(), job(), direct({ renewal: false }).then(run => run.taxPosting)]);
    expect(sent(before).map(request => request!.transactionRef)).toEqual([`sale:${shared.orderId}`]);
    expect(runs.reduce((sum, run) => sum + run.posted, 0)).toBe(1);
    expect(commits()).toBe(before + 1);
    expect(await state(shared.orderId)).toMatchObject({ ...started, tax: 'committed' });
    expect(await job()).toMatchObject(nothing);
    expect(commits()).toBe(before + 1);
  }, 120_000);
});
