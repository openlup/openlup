/**
 * The starter's storefront proof kit reads the owned proof file, matches the checkout commands, drives outcomes through
 * the starter's marker, binds the package observer to one database session, names the build, and judges and reports
 * each verdict.
 *
 * Storefront configuration and routes come from the proof file. Page locators come from the storefront anchors.
 * The one selector it builds is the sandbox outcome marker. It imports no browser library at run time, so a command
 * can import it.
 */
import { spawn } from 'node:child_process';
import { on, once } from 'node:events';
import { lookup } from 'node:dns/promises';
import { appendFile, lstat, mkdir, chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { env } from 'node:process';
import { createInterface } from 'node:readline';
import type { APIRequestContext, Page } from '@playwright/test';
import pg from 'pg';
import {
  createPageHandle, createPostgresStorefrontObserver, hasStorefrontPurchaseEvidence, serializeStorefrontVerdict, storefrontScenarios,
  type PageHandle, type StorefrontObserver, type StorefrontScenario,
} from '@openlup/platform/storefront/testing';
import {
  digestStorefrontFiles, parseStorefrontProofFile, parseStorefrontVerdict, storefrontSellStatus,
  type StorefrontProofFile, type StorefrontVerdict,
} from '@openlup/platform/lifecycle';
import { applicationRoot, managedRoot, parseClientUnit, proofPath, type ClientUnit } from '../client-unit.mjs';
import { assertSurfaceClients, inspectClientBuild, inspectClientBuilds, proofClientForPath, surfaceClient } from '../host/client-builds.ts';
import { fixtureObserverAddress, fixtureScenarioAddress } from '../host/fixture-states.ts';
import { installationFinding, isLocalOrPrivateTargetHost, parseTargetOriginUrl, refusal } from '../shared/refusals.ts';
import { statusWire } from '../shared/application-status.ts';
import { minimumCart, sellsMode, soldModes } from '../shared/subscription-offer.ts';
import { actionPath } from '../shared/action-path.ts';
import { buildSelectionEntryPath, isConfigurationId, isRecord, isStoreOperation, purchaseRecordKey, routes, sandboxOutcomeAttribute } from '../shared/route-table.ts';
import type { Operation } from '../shared/api.ts';
import type { StoreConfig } from '../shared/config.ts';
import { installExternalGateImportGuard } from './external-gate-guard.ts';

installExternalGateImportGuard(applicationRoot);

/** The owned proof file, relative to the application root. */
export { proofPath };
/** Where verdicts are written, relative to the application root. */
export const verdictDirectory = '.context/storefront-verdicts';
/** The served client build, relative to the application root. */
const clientRoot = 'dist';
export type ProofTier = Extract<StorefrontVerdict['tier'], 'postgres_sandbox' | 'fixture_preview'>;
const defaultTier: ProofTier = 'postgres_sandbox';
const proofRecheck = 'Run `npm run proof:postgres` again; it reads the proof file before any database or host starts.';
const fixtureProofRecheck = 'Run `npm run proof:fixture` again.';
const tierRecheck = (tier: ProofTier) => tier === 'fixture_preview' ? fixtureProofRecheck : proofRecheck;
const packageNames = ['@openlup/core', '@openlup/outbox', '@openlup/platform'] as const;
/** Non-payment outcome kinds supported by fixture pre-checkout quote scenarios. */
export const nonPaymentOutcomes = [
  'quote_expired', 'quote_price_changed', 'quote_refused', 'quote_disclosures',
  'sign_in_required', 'empty_selection', 'unsellable_line', 'mode_switch_conflict',
] as const;
const nonPaymentOutcomeSet: ReadonlySet<string> = new Set(nonPaymentOutcomes);
/** The outcome kinds the storefront runner knows; a scenario needing any other kind is never admitted. */
const runnerOutcomes: ReadonlySet<string> = new Set([
  'declined', 'pending', 'settled', 'settled_after_pending', 'activation_pending', 'settled_after_element_return',
  ...nonPaymentOutcomes,
]);

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

async function readLocalStoreConfigurations(): Promise<Record<string, StoreConfig>> {
  return ((await import('../owned/store.config.ts')) as { configurations: Record<string, StoreConfig> }).configurations;
}

function isValidTargetStoreConfig(value: unknown): value is StoreConfig {
  if (!isRecord(value) || !isConfigurationId(value.id)) return false;
  const { market, offer, brand, legal } = value;
  if (!isRecord(market) || !Array.isArray(market.locales) || market.locales.length === 0
    || market.locales.some(locale => typeof locale !== 'string' || !/^[a-z]{2}(?:-[A-Z]{2})?$/u.test(locale))
    || typeof market.defaultLocale !== 'string' || !market.locales.includes(market.defaultLocale)
    || typeof market.currency !== 'string' || !/^[A-Z]{3}$/u.test(market.currency)
    || typeof market.country !== 'string' || !/^[A-Z]{2}$/u.test(market.country)) {
    return false;
  }
  if (!isRecord(offer) || !Array.isArray(offer.products) || offer.products.length === 0
    || !Number.isSafeInteger(offer.minUnits) || (offer.minUnits as number) < 1
    || !Number.isSafeInteger(offer.maxUnits) || (offer.maxUnits as number) < (offer.minUnits as number)
    || !Array.isArray(offer.cadenceDays) || offer.cadenceDays.length === 0
    || !Number.isSafeInteger(offer.defaultCadenceDays) || !offer.cadenceDays.includes(offer.defaultCadenceDays)) {
    return false;
  }
  const productsOk = offer.products.every(product =>
    isRecord(product) && typeof product.sku === 'string' && product.sku.length > 0
    && typeof product.slug === 'string' && product.slug.length > 0
    && isRecord(product.unitPrice) && Number.isSafeInteger(product.unitPrice.amountMinor) && (product.unitPrice.amountMinor as number) > 0
    && product.unitPrice.currency === market.currency
    && Array.isArray(product.permittedPurchaseModes) && product.permittedPurchaseModes.length > 0);
  if (!productsOk) return false;
  if (!isRecord(brand) || typeof brand.name !== 'string' || !brand.name.trim()) return false;
  if (!isRecord(legal) || typeof legal.revision !== 'string' || !legal.revision.trim()) return false;
  return true;
}

async function proofTargetOrigin(targetUrl: string, allowLocal: boolean) {
  const targetRefusal = (code: string, observed: string, causeText: string, fix: string) =>
    refusal(code, targetUrl, observed, causeText, fix, 'Run the external storefront proof again.');
  const parsedOrigin = parseTargetOriginUrl(targetUrl, { allowLocal });
  if (!parsedOrigin.ok) {
    if (parsedOrigin.reason === 'local_or_private') {
      throw targetRefusal(
        'starter_proof_target_url_private',
        `The target URL ${JSON.stringify(targetUrl)} points to a local or private host.`,
        'An external storefront proof refuses loopback, link-local, or RFC1918 private target hosts by default to prevent SSRF.',
        'Use a public preview origin, or pass --allow-local-target explicitly for a local development host.',
      );
    }
    throw targetRefusal(
      'starter_proof_target_url_invalid',
      `The target URL ${JSON.stringify(targetUrl)} is not a canonical HTTP or HTTPS origin.`,
      'An external storefront proof requires a clean HTTP or HTTPS origin URL without credentials, query parameters, or path suffixes.',
      'Pass --target-url with a canonical origin such as http://127.0.0.1:4321 or https://preview.example.com.',
    );
  }
  if (!allowLocal && !parsedOrigin.isIpLiteral) {
    const resolved = await lookup(parsedOrigin.hostname, { all: true }).catch((): readonly { address: string }[] => []);
    if (resolved.some(entry => isLocalOrPrivateTargetHost(entry.address))) {
      throw targetRefusal(
        'starter_proof_target_url_private',
        `The target host ${parsedOrigin.hostname} resolved to a local or private address.`,
        'An external storefront proof refuses loopback, link-local, or RFC1918 private target hosts by default to prevent SSRF.',
        'Use a public preview origin, or pass --allow-local-target explicitly for a local development host.',
      );
    }
  }
  return parsedOrigin;
}

async function targetBytes(response: Response, maxBytes: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return undefined;
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock();
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Loads active store configurations either from a running target host (`/api/config`, importing zero merchant code)
 * or from the local store configuration when running in non-isolated starter checks.
 */
export async function loadProofConfigurations(
  _storeRoot: string,
  targetUrl: string | undefined = env.OPENLUP_STOREFRONT_TARGET_URL,
  options?: { allowLocal?: boolean; timeoutMs?: number; maxBytes?: number },
): Promise<Record<string, StoreConfig>> {
  if (targetUrl) {
    const allowLocal = options?.allowLocal ?? (env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET === '1');
    const timeoutMs = options?.timeoutMs ?? 10_000;
    const maxBytes = options?.maxBytes ?? 1024 * 1024;
    const targetRefusal = (code: string, observed: string, causeText: string, fix: string) =>
      refusal(code, targetUrl, observed, causeText, fix, 'Run the external storefront proof again.');
    const parsedOrigin = await proofTargetOrigin(targetUrl, allowLocal);
    let response: Response;
    try {
      response = await fetch(`${parsedOrigin.origin}/api/config`, {
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw targetRefusal(
        'starter_target_config_unavailable',
        `GET ${parsedOrigin.origin}/api/config failed (${error instanceof Error ? error.message : String(error)}).`,
        'Fetching /api/config from --target-url failed or returned a non-success HTTP status.',
        'Ensure the target storefront responds HTTP 200 on /api/config.',
      );
    }
    if (!response.ok) {
      throw targetRefusal(
        'starter_target_config_unavailable',
        `GET ${parsedOrigin.origin}/api/config returned HTTP ${response.status}.`,
        'Fetching /api/config from --target-url failed or returned a non-success HTTP status.',
        'Ensure the target storefront responds HTTP 200 on /api/config.',
      );
    }
    const bytes = await targetBytes(response, maxBytes).catch((error: unknown) => {
      throw targetRefusal(
        'starter_target_config_unavailable',
        `GET ${parsedOrigin.origin}/api/config stream failed (${error instanceof Error ? error.message : String(error)}).`,
        'Fetching /api/config from --target-url failed or returned a non-success HTTP status.',
        'Ensure the target storefront responds HTTP 200 on /api/config.',
      );
    });
    if (bytes === undefined) {
      throw targetRefusal(
        'starter_target_config_too_large',
        `GET ${parsedOrigin.origin}/api/config exceeded ${maxBytes} bytes.`,
        'Fetching /api/config from --target-url exceeded the maximum permitted response size (1 MiB).',
        'Ensure /api/config returns a compact configuration JSON payload under 1 MiB.',
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(bytes);
    } catch {
      throw targetRefusal(
        'starter_target_config_invalid',
        `GET ${parsedOrigin.origin}/api/config did not return valid JSON.`,
        'The /api/config response from --target-url is not valid StoreConfig JSON.',
        'Serve a valid { config } payload matching StoreConfig on /api/config.',
      );
    }
    if (!isRecord(payload) || !isValidTargetStoreConfig(payload.config)) {
      throw targetRefusal(
        'starter_target_config_invalid',
        `GET ${parsedOrigin.origin}/api/config returned a payload failing StoreConfig validation.`,
        'The /api/config response from --target-url is not valid StoreConfig JSON.',
        'Serve a valid { config } payload matching StoreConfig on /api/config.',
      );
    }
    const config = payload.config;
    return { [config.id]: config };
  }
  return await readLocalStoreConfigurations();
}

type GateTarget = { targetUrl: string; tier: ProofTier; clients: StorefrontVerdict['build']['clients'] };

async function targetOperations({ targetUrl, tier, clients }: GateTarget) {
  const { origin } = await proofTargetOrigin(targetUrl, env.OPENLUP_STOREFRONT_ALLOW_LOCAL_TARGET === '1');
  const response = await fetch(origin + actionPath('application.status'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { origin, 'content-type': 'application/json', 'x-starter-request': '1', [starterStorefrontKeyHeader]: randomUUID() },
    body: '{}',
  });
  const bytes = await targetBytes(response, 1024 * 1024);
  if (response.status !== 200 || !bytes) return;
  const payload: unknown = JSON.parse(bytes);
  if (!isRecord(payload) || !Object.hasOwn(payload, 'ok') || payload.ok !== true || !Object.hasOwn(payload, 'value')) return;
  // A replayed success cannot confirm the running host's current registrations.
  if (Object.hasOwn(payload, 'replayed') && payload.replayed !== false) return;
  const parsed = statusWire.safeParse(payload.value, { jitless: true });
  if (!parsed.success) return;
  const { dataMode, clients: observed, bindings } = parsed.data;
  if (dataMode !== (tier === 'fixture_preview' ? 'fixture' : 'database') || !clients.length
    || observed.length !== clients.length || observed.some((item, index) =>
      item.name !== clients[index]?.name || item.digest !== clients[index]?.digest)
    || new Set(bindings.map(row => row.operation)).size !== bindings.length) return;
  const bound = bindings.filter(row => row.bound).map(row => row.operation);
  return bound.includes('application.status') ? bound : undefined;
}

/** The proof declares requirements independently of the local or running host's registrations. */
export async function checkRequiredStoreOperations(required: unknown, source: GateTarget | (() => Promise<readonly string[]>)) {
  if (required === undefined) return;
  const local = typeof source === 'function';
  const recheck = local ? 'Run ./lifecycle verify --json.' : 'Rerun the same external proof against the restarted host.';
  const path = `${proofPath}#host.requiredOperations`;
  if (!Array.isArray(required) || required.some(name => typeof name !== 'string' || !isStoreOperation(name))
    || new Set(required).size !== required.length) {
    return { file: path, observed: `${path} is invalid.`, cause: 'The proof must identify the required store actions.',
      fix: 'List distinct store.* names in an array.', recheck };
  }
  if (!required.length) return;
  const file = 'owned/host-mount.ts';
  const mounted = await (local ? source() : targetOperations(source)).catch(() => undefined);
  if (!mounted) return {
    file, observed: `Could not confirm registration of ${required.join(', ')}.`,
    cause: local ? 'The local store mount could not be composed.' : 'application.status did not confirm the expected mode, client build and bindings.',
    fix: local ? `Check storeOperations and its imports in ${file}.` : 'Start the selected target with the proof build and data mode. Check application.status.',
    recheck,
  };
  const missing = required.filter(name => !mounted.includes(name));
  if (missing.length) return {
    file, observed: `Missing registration for ${missing.join(', ')} on the ${local ? 'local' : 'running'} host.`,
    cause: `${path} requires these operations.`,
    fix: `Register ${missing.join(', ')} in the storeOperations array in ${file} and restart the host.`, recheck,
  };
}

const minimalShippedProof: StorefrontProofFile = deepFreeze({
  formatVersion: 1 as const,
  configurations: ['default'],
  widths: [1280],
  changedPayloadPolicy: 'refuse_changed',
  autoProgress: [],
  recheck: 'npm run proof:postgres -- --scenario {scenario}',
});

function parseLiveStock(raw: string | undefined): Readonly<Record<string, number>> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!isRecord(parsed)) return undefined;
  const entries = Object.entries(parsed);
  if (!entries.length || entries.some(([, qty]) => typeof qty !== 'number' || !Number.isInteger(qty) || qty < 0 || qty > 2_147_483_647)) {
    return undefined;
  }
  return Object.fromEntries(entries) as Readonly<Record<string, number>>;
}

function stockOf(config: StoreConfig | undefined, liveStock?: Readonly<Record<string, number>>): Readonly<Record<string, number>> | undefined {
  const purchase = config && isRecord(config.purchase) ? config.purchase : undefined;
  const stock = purchase && isRecord(purchase.stock) ? purchase.stock : undefined;
  const quantities = stock && isRecord(stock.quantities) ? (stock.quantities as Readonly<Record<string, number>>) : undefined;
  if (!liveStock || !Object.keys(liveStock).length) return quantities;
  return quantities ? { ...quantities, ...liveStock } : liveStock;
}

const isOutOfStock = (quantities: Readonly<Record<string, number>>, sku: string) =>
  Object.hasOwn(quantities, sku) && typeof quantities[sku] === 'number' && !(quantities[sku]! > 0);

function selectionEntrySkus(entryPath: string): string[] {
  const query = entryPath.indexOf('?');
  if (query < 0) return [];
  const params = new URLSearchParams(entryPath.slice(query + 1));
  const perLine = params.get('mode') === 'per_line';
  return params.getAll('line').flatMap(value => {
    const split = value.lastIndexOf(':');
    if (split < 0) return [];
    const head = value.slice(0, split);
    if (!perLine) return [head];
    const match = /^[A-Za-z0-9_-]{1,64}:(?:one_time|subscription):(.+)$/u.exec(head);
    return match ? [match[1]!] : [];
  });
}

export async function buildShippedProofFromConfigurations(
  configurations: Record<string, StoreConfig>,
  tier: ProofTier = defaultTier,
  liveStock?: Readonly<Record<string, number>>,
): Promise<StorefrontProofFile> {
  const id = Object.keys(configurations)[0]!;
  const config = configurations[id]!;
  const locale = config.market.defaultLocale;
  // The external gate builds these links from the target's configuration, so nothing here may import an owned file.
  const { products, minUnits } = config.offer;
  // A remote target's plan is not validated; without a readable one the link keeps the first sellable product and minimum.
  const offers: unknown = config.subscriptionOffers;
  const plan = isRecord(offers) && isRecord(offers.classic) && isRecord(offers.classic.days) && isRecord(offers.classic.bySku)
    ? config.subscriptionOffers.classic : undefined;
  const stockQuantities = stockOf(config, liveStock);
  const sellableProducts = stockQuantities
    ? products.filter(product => !isOutOfStock(stockQuantities, product.sku))
    : products;
  const sellableOffer = { ...config.offer, products: sellableProducts };
  const entry = (mode: 'one_time' | 'subscription') => {
    const fallbackSku = sellableProducts.find(product => product.permittedPurchaseModes.includes(mode))?.sku;
    const cart = minimumCart(sellableOffer, plan, mode)
      ?? (fallbackSku ? { cadence: null, lines: [{ sku: fallbackSku, quantity: minUnits }] } : undefined);
    if (!cart) {
      throw refusal('starter_storefront_selection_unsellable', `${proofPath}#routes.selectionEntry.${mode}`,
        `No sellable product (stock above 0) is available for ${mode} in configuration ${JSON.stringify(id)}.`,
        'The storefront proof needs a product with positive stock for each offered purchase mode.',
        'Set stock above 0 for at least one product in each offered purchase mode, or replenish stock.',
        tierRecheck(tier));
    }
    const { cadence, lines: [first, ...others] } = cart;
    return [buildSelectionEntryPath(locale, mode, first!.sku, first!.quantity),
      ...others.map(({ sku, quantity }) => `line=${encodeURIComponent(`${sku}:${quantity}`)}`),
      ...(cadence === null || cadence === config.offer.defaultCadenceDays ? [] : [`cadence=${cadence}`])].join('&');
  };
  return deepFreeze({
    formatVersion: 1 as const,
    configurations: [id],
    widths: [1280],
    routes: {
      surfaces: { product: routes.catalog[locale], cart: routes.cart[locale], checkout: routes.checkout[locale], account: routes.account[locale] },
      selectionEntry: Object.fromEntries((['one_time', 'subscription'] as const)
        .filter(mode => sellsMode(config, mode)).map(mode => [mode, entry(mode)])),
    },
    changedPayloadPolicy: 'refuse_changed',
    autoProgress: [],
    recheck: 'npm run proof:postgres -- --scenario {scenario}',
  });
}

// The opt-in proof buys the same SKU in both modes and a second one-time SKU.
// Keep the original one-time and subscription links for all other scenarios.
export async function checkoutProofFile(file: StorefrontProofFile, config: StoreConfig): Promise<StorefrontProofFile> {
  if (config.offer.purchaseSelectionVersion !== 2) return file;
  const entries = file.routes?.selectionEntry;
  // A store that sells one mode has no mixed cart to prove, so its declared links stay.
  if (!entries?.per_line && soldModes(config).length < 2) return file;
  const stockQuantities = stockOf(config, !env.OPENLUP_STOREFRONT_TARGET_URL ? parseLiveStock(env.OPENLUP_STOREFRONT_LIVE_STOCK) : undefined);
  const sellable = stockQuantities
    ? config.offer.products.filter(product => !isOutOfStock(stockQuantities, product.sku))
    : config.offer.products;
  const a = sellable.find(product => product.permittedPurchaseModes.includes('one_time') && product.permittedPurchaseModes.includes('subscription'));
  const b = sellable.find(product => product !== a && product.permittedPurchaseModes.includes('one_time'));
  const { selectionEntryPath } = await import('../shared/selection-entry.ts');
  if (!entries?.per_line && (!a || !b)) {
    const modeEligibleA = config.offer.products.find(product => product.permittedPurchaseModes.includes('one_time') && product.permittedPurchaseModes.includes('subscription'));
    const modeEligibleB = config.offer.products.find(product => product !== modeEligibleA && product.permittedPurchaseModes.includes('one_time'));
    if (modeEligibleA && modeEligibleB) {
      throw refusal('starter_storefront_selection_unsellable', `${proofPath}#routes.selectionEntry.subscription`,
        `No sellable product combination (stock above 0) is available for the mixed checkout proof in configuration ${JSON.stringify(config.id)}.`,
        'The mixed checkout proof needs a sellable product available in both modes and a second sellable one-time product.',
        'Set stock above 0 for those products (or replenish stock), or declare routes.selectionEntry.per_line.',
        proofRecheck);
    }
    throw new Error('Declare routes.selectionEntry.per_line for a custom mixed checkout proof.');
  }
  const subscription = entries?.per_line ?? selectionEntryPath(config.market.defaultLocale, {
    schemaVersion: 2, configuration: config.id,
    subscription: { offerVersion: 'classic', cadenceDays: config.offer.defaultCadenceDays },
    lines: [
      { lineKey: 'a', mode: 'subscription', sku: a!.sku, quantity: 1 },
      { lineKey: 'b', mode: 'one_time', sku: a!.sku, quantity: 1 },
      { lineKey: 'c', mode: 'one_time', sku: b!.sku, quantity: 1 },
    ],
  });
  return { ...file, routes: { ...file.routes, selectionEntry: { ...entries, subscription } } };
}

/**
 * The managed checkout starts with an empty state field, and a store that needs a state shows its total and consent
 * only after the buyer enters one. A proof file that declares no state gets the first one where the store collects tax.
 */
export function proofFileWithState(file: StorefrontProofFile, config: StoreConfig): StorefrontProofFile {
  // The configuration of a remote target can lack parts.
  const purchase: Partial<StoreConfig['purchase']> | undefined = config.purchase;
  if (file.buyer?.address_region !== undefined || (config.market.country !== 'US' && purchase?.taxBasis !== 'tax_exclusive')) return file;
  return { ...file, buyer: { ...file.buyer, address_region: purchase?.taxExclusive?.registeredSubdivisions[0] ?? 'NY' } };
}

async function buildLocalShippedProof(): Promise<StorefrontProofFile> {
  const configurations = await readLocalStoreConfigurations();
  try {
    return await buildShippedProofFromConfigurations(configurations);
  } catch (error) {
    // Keep module import non-throwing when a local configuration is out of stock; callers get the refusal from readStorefrontProof.
    if (installationFinding(error)?.code === 'starter_storefront_selection_unsellable') {
      const id = Object.keys(configurations)[0];
      return id ? deepFreeze({ ...minimalShippedProof, configurations: [id] }) : minimalShippedProof;
    }
    throw error;
  }
}

/**
 * The proof file this starter ships, built dynamically from the starter's own sources unless external-target
 * isolation (`OPENLUP_STOREFRONT_TARGET_URL`) is active, in which case zero merchant modules are imported.
 */
export const shippedStorefrontProof: StorefrontProofFile = env.OPENLUP_STOREFRONT_TARGET_URL
  ? minimalShippedProof
  : await buildLocalShippedProof();

/** The proof this run uses: the owned file, or the shipped values when the store has no file. */
export type StorefrontProof = {
  source: 'file' | 'shipped';
  proofFile: StorefrontProofFile;
  /** The digest of the file's bytes, or `null` for the shipped values. */
  digest: string | null;
  client?: ClientUnit;
  /** The configuration of this proof run. */
  configuration: string;
  createCommand?: (request: MatchedRequest) => boolean;
  /** The store configurations the proof was read with; they decide which scenarios apply. */
  configurations?: Readonly<Record<string, StoreConfig>>;
};

/**
 * The scenario as this store can run it. A store without one-time sales runs a one-time scenario on its subscription
 * cart, where a usable quote shows `consent_required` instead of `quote_ready`. A store without subscriptions cannot
 * reach a subscription scenario, so none is returned.
 */
export function storeScenario(scenario: StorefrontScenario, config: StoreConfig | undefined): StorefrontScenario | undefined {
  if (!config || (scenario.purchaseMode !== 'one_time' && scenario.purchaseMode !== 'subscription') || sellsMode(config, scenario.purchaseMode)) return scenario;
  if (scenario.purchaseMode === 'subscription') return;
  const { control } = scenario;
  return { ...scenario, purchaseMode: 'subscription',
    steps: scenario.steps.map(step => step.kind === 'expect' && step.state === 'quote_ready' ? { ...step, state: 'consent_required' } : step),
    control: control.negates === 'quote_ready' ? { ...control, negates: 'consent_required' } : control };
}

/**
 * A cart in a mode that the store does not sell. It follows the line, quantity and interval rules of that mode, so only
 * the mode is wrong. Where those rules admit no cart at all, one line at the plan's default interval still reaches the
 * mode check, which hosts answer before the quantity and the minimum.
 */
export function unsoldModeCart(config: StoreConfig, mode: 'one_time' | 'subscription') {
  const { classic } = config.subscriptionOffers;
  const products = config.offer.products.map(product => ({ ...product, permittedPurchaseModes: [mode] }));
  const { cadence, lines } = minimumCart({ ...config.offer, products }, classic, mode)
    ?? { cadence: mode === 'subscription' ? classic.defaultDays : null, lines: [{ sku: products[0]!.sku, quantity: 1 }] };
  return { schemaVersion: 1 as const, configuration: config.id, mode, cadenceDays: cadence, lines };
}

/** The purchase modes of the configuration under proof, as its store reports them. */
export const proofPurchaseModes = ({ configurations, configuration }: Pick<StorefrontProof, 'configurations' | 'configuration'>) =>
  configurations?.[configuration] && soldModes(configurations[configuration]);

/**
 * The flows the publish gate requires at one tier: every registered scenario, or the one the run selected, without
 * the scenarios that the run's report named as not applicable to the store.
 */
export function publishGateFlows<Scenario extends { readonly id: string }, Tier extends { readonly id: string; readonly scenarios: readonly Scenario[] },
  Flow extends { readonly tiers: readonly Tier[] }>(flows: readonly Flow[], tier: string, notApplicable: readonly string[], scenarioId?: string) {
  return flows.flatMap(flow => {
    const tiers = flow.tiers.filter(entry => entry.id === tier).map(entry => ({ ...entry,
      scenarios: entry.scenarios.filter(({ id }) => (!scenarioId || id === scenarioId) && !notApplicable.includes(id)) }));
    return tiers.some(entry => entry.scenarios.length > 0) ? [{ ...flow, tiers }] : [];
  });
}

export const fixtureWidths = (widths: readonly number[]) => [...new Set([...widths, 320])];
export function storefrontProofWidths(tier: ProofTier, widths: readonly number[]) {
  return tier === 'fixture_preview' ? fixtureWidths(widths) : widths;
}

export async function storefrontProofMatrix(root: string, tier: ProofTier) {
  const { proofFile, configurations } = await readStorefrontProof(root, tier);
  const widths = storefrontProofWidths(tier, proofFile.widths);
  return proofFile.configurations.flatMap(profile => storefrontScenarios.filter(item => storeScenario(item, configurations?.[profile])).flatMap(({ id: scenario }) =>
    widths.map(width => ({ scenario, profile, width }))));
}

export const fixtureRecheck = (scenario: string, width: number) => `npm run proof:fixture -- --scenario ${scenario} --width ${width}`;

const databaseProof = 'npm run proof:postgres --';
/** The command whose outcome driver can run this scenario. The fixture is the last choice, because it proves no database. */
export function scenarioCommand(id: string, width: number | undefined = undefined): string {
  const outcomes = storefrontScenarios.find(item => item.id === id)?.requires.outcomes ?? [], runs = (d: readonly string[]) => outcomes.every(o => d.includes(o));
  if (runs(postgresProofOutcomes())) return `${databaseProof} --scenario ${id}`;
  if (runs(postgresProofOutcomes(true))) return `${databaseProof} --checkout --scenario ${id}`;
  return width === undefined ? `npm run proof:fixture -- --scenario ${id}` : fixtureRecheck(id, width);
}
/** A scenario that could not run names the missing outcomes and the command that runs it. The runner knows neither command. */
export function explainNotRun(verdict: StorefrontVerdict): StorefrontVerdict {
  const [only] = verdict.findings;
  if (verdict.findings.length !== 1 || only!.code !== 'tier_unreachable') return verdict;
  const { scenario: id, width, harness } = verdict, missing = storefrontScenarios.find(i => i.id === id)?.requires.outcomes.filter(o => !harness.declaredOutcomes.includes(o)) ?? [];
  if (!missing.length) return verdict;
  const command = scenarioCommand(id, width);
  return { ...verdict, findings: [{ ...only!, observed: `${id} did not run. This proof cannot produce ${missing.join(', ')}.`, cause: command.startsWith(databaseProof) ? 'The database proof produces this only with --checkout.' : 'Only the fixture proof can produce this. No database proof of this scenario exists in this version.', fix: `Run ${command}. Until then the evidence is missing.`, recheck: command }] };
}

export const storefrontHostAddress = String.raw`http://127\.0\.0\.1:\d+`;
export function storefrontHostArgs(configuration: string, fixture: boolean): string[] {
  const hostEntry = managedRoot === applicationRoot ? 'host/server.ts' : '_managed/host/server.ts';
  return ['--experimental-strip-types', hostEntry, '--configuration', configuration, '--port', '0', '--listen', '127.0.0.1',
    ...(fixture ? ['--data-mode', 'fixture'] : [])];
}

/** Use the same host entry point and printed address as the proof project. */
export async function startFixtureHost(root: string, configuration: string) {
  const child = spawn(process.execPath, storefrontHostArgs(configuration, true), { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const address = new RegExp(`${storefrontHostAddress}$`, 'u');
  const close = async () => { child.kill(); await closed.catch(() => undefined); };
  try {
    const announced = async () => {
      for await (const [line] of on(lines, 'line', { signal: AbortSignal.timeout(30_000), close: ['close'] })) {
        const origin = address.exec(line)?.[0];
        if (origin) return origin;
      }
    };
    const origin = await Promise.race([announced(), closed.then(() => undefined)]);
    if (!origin) throw new Error('The fixture host exited before announcing its loopback address.');
    return { origin, close };
  } catch (error) {
    await close();
    throw error;
  } finally {
    lines.close();
    child.stdout.resume();
  }
}

export function fixtureScenarioSession(page: Page, origin: string, scenario: string, configuration: string,
  handle = createPageHandle(page, { origin })) {
  const observer = createFixtureProofObserver(page.request, scenario);
  const sessionHandle = { ...handle, async clearClientState() {
    // Keep the cookie for the ledger the runner just sampled while clearing the UI.
    const cookies = await page.context().cookies(origin);
    await handle.clearClientState!();
    await page.context().addCookies(cookies);
  } };
  const fixtureCapture = async () => {
    const record = await page.evaluate(key => JSON.parse(sessionStorage.getItem(key) ?? 'null') as { orderRef: string; token: string } | null,
      purchaseRecordKey(configuration));
    if (!record) throw new Error('The active fixture checkout has no purchase record.');
    await postSandboxCapture(page.request, origin, { orderRef: record.orderRef, token: record.token });
  };
  const sandbox = createStarterOutcomeDriver(sessionHandle, { timeoutMs: 10_000, counter: page, lateAnswer: fixtureCapture });
  return { handle: sessionHandle, observer, outcomes: {
    capabilities: fixtureOutcomes,
    produce: async (outcome: string, context: { subject: string }) => {
      if (nonPaymentOutcomeSet.has(outcome)) {
        const response = await page.request.post(`${origin}/api/fixtures/outcome`, {
          data: { outcome, subject: context.subject },
          headers: { Origin: origin, 'X-Starter-Request': '1' },
        });
        if (!response.ok()) {
          throw new Error(`The fixture outcome request failed (${response.status()}).`);
        }
        await page.evaluate(name => {
          window.dispatchEvent(new CustomEvent('openlup:quote-sync', { detail: { outcome: name } }));
        }, outcome);
        return;
      }
      return outcome === 'settled_after_element_return'
        ? fixtureCapture()
        : sandbox.produce(outcome === 'activation_pending' ? 'settled' : outcome, context);
    },
  } };
}

/**
 * Reads the package proof file and the starter's host extension. Every profile
 * must be installed by the store. A managed-only proof retains its single profile.
 * The runner uses storefront anchors and never imports an adapter module.
 */
export async function readStorefrontProof(
  root: string,
  tier: ProofTier = defaultTier,
  selected?: string,
  targetUrl: string | undefined = env.OPENLUP_STOREFRONT_TARGET_URL,
  liveStock?: Readonly<Record<string, number>>,
): Promise<StorefrontProof> {
  const resolvedLiveStock = liveStock ?? (!targetUrl ? parseLiveStock(env.OPENLUP_STOREFRONT_LIVE_STOCK) : undefined);
  const path = join(root, proofPath);
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    // Only a path with no entry at all is absent; a dangling link or any other entry that cannot be read refuses.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !await lstat(path).then(() => true, () => false)) {
      const configurations = await loadProofConfigurations(root, targetUrl);
      const proofFile = await buildShippedProofFromConfigurations(configurations, tier, resolvedLiveStock);
      return { source: 'shipped', proofFile, digest: null, configuration: proofFile.configurations[0]!, configurations };
    }
    throw refusal('starter_storefront_proof_file_unreadable', proofPath, `${proofPath} exists but cannot be read as a file (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`,
      'The storefront proof reads its configuration, widths and routes from this file.',
      `Make ${proofPath} a readable regular file, or remove it to prove the shipped values.`, tierRecheck(tier));
  }
  const parsed = parseStorefrontProofFile(bytes.toString('utf8'));
  if (!parsed.ok) {
    const { code, observed, cause, fix, recheck } = parsed.refusal;
    throw refusal(code, proofPath, observed, cause, fix, tier === 'fixture_preview' ? fixtureProofRecheck : recheck);
  }
  const proofFile = parsed.proofFile;
  if (proofFile.adapterModule !== undefined) {
    throw refusal('starter_storefront_adapter_unsupported', `${proofPath}#adapterModule`, `${proofPath} names the adapter module ${JSON.stringify(proofFile.adapterModule)}.`,
      'At this tier the starter proves pages through their storefront anchors; an adapter module would run store code before any container starts, so it is never imported.',
      'Remove adapterModule from the proof file.', tierRecheck(tier));
  }
  const client = parseClientUnit(proofFile.host?.client, root);
  assertSurfaceClients(proofFile, client, tierRecheck(tier));
  const configurations = await loadProofConfigurations(root, targetUrl);
  const known = Object.keys(configurations).filter(isConfigurationId);
  if (!client && proofFile.configurations.length !== 1) {
    throw refusal('starter_storefront_proof_configuration_count', `${proofPath}#configurations`,
      `${proofPath} lists ${proofFile.configurations.length} configurations: ${proofFile.configurations.map(item => JSON.stringify(item)).join(', ')}.`,
      'This tier installs and proves one configuration, and never picks one of several for you.',
      'List exactly one configuration id in configurations.', tierRecheck(tier));
  }
  const configuration = selected ?? proofFile.configurations[0]!;
  const unknown = proofFile.configurations.find(id => !known.includes(id))
    ?? (!proofFile.configurations.includes(configuration) ? configuration : undefined);
  if (unknown !== undefined) {
    throw refusal('starter_storefront_proof_configuration_unknown', `${proofPath}#configurations`,
      `${proofPath} names the configuration ${JSON.stringify(unknown)}, which is outside the configured proof profiles.`,
      'The proof installs the configuration it names, so it must be one of the store configurations.',
      `Name one of ${known.join(', ')}.`, tierRecheck(tier));
  }
  const stockQuantities = stockOf(configurations[configuration], resolvedLiveStock);
  if (stockQuantities) {
    for (const [mode, entryPath] of Object.entries(proofFile.routes?.selectionEntry ?? {})) {
      const empty = [...new Set(selectionEntrySkus(entryPath).filter(sku => isOutOfStock(stockQuantities, sku)))];
      if (empty.length > 0) {
        throw refusal('starter_storefront_selection_unsellable', `${proofPath}#routes.selectionEntry.${mode}`,
          `The ${mode} selection entry references out-of-stock SKU${empty.length === 1 ? '' : 's'}: ${empty.join(', ')}.`,
          'The storefront proof needs products with positive stock in each selection entry.',
          'Set stock above 0 for the referenced SKU (or replenish stock), or point routes.selectionEntry to a sellable SKU.',
          tierRecheck(tier));
      }
    }
  }
  const command = proofFile.host?.commands;
  const create = isRecord(command) ? command.create : command;
  const createCommand = create === undefined ? undefined : readCreateCommand(create, tier);
  return { source: 'file', proofFile, digest: await digestStorefrontFiles([{ path: proofPath, bytes }]), configuration, configurations,
    ...(client ? { client } : {}), ...(createCommand ? { createCommand } : {}) };
}

/**
 * Refuses a page handle that cannot clear the browser's client state between the clean and the control buyer.
 * Without it the control run would meet the clean buyer's stored purchase, and every scenario with a control would
 * end `not_run`.
 */
export function assertRunnerIsolates(handle: object & { clearClientState?: unknown }, platformVersion: string): void {
  if (typeof handle.clearClientState === 'function') return;
  throw refusal('starter_storefront_runner_unisolated', 'page handle', `The page handle of the installed @openlup/platform ${platformVersion} has no clearClientState.`,
    'The clean and the control run are two buyers; the runner clears cookies and storage between them only through this member.',
    'Install an @openlup/platform release whose createPageHandle provides clearClientState, or pass a page handle that has it.', proofRecheck);
}

type MatchedRequest = { readonly method: string; readonly path: string };
const createPath = actionPath('checkout.create');

function readCreateCommand(value: unknown, tier: ProofTier) {
  const path = isRecord(value) && value.method === 'POST' && typeof value.path === 'string' ? value.path : '';
  const name = /(?:^|\/)([^/]+)$/u.exec(path)?.[1] ?? '';
  if (!isStoreOperation(name) || actionPath(name) !== path) {
    throw refusal('starter_storefront_create_matcher_invalid', `${proofPath}#host.commands.create`,
      'The proof file has an invalid create command matcher.', 'The runner matches store action requests by method and exact path.',
      'Set host.commands.create to POST and the /api/actions/store.* path that sends the create command.', tierRecheck(tier));
  }
  return (request: MatchedRequest) => request.method === 'POST' && request.path === path;
}
/**
 * Every authoritative status read the pages that show a storefront state send. Sandbox outcomes have operations of
 * their own, so blocking these never blocks an outcome. Matching is by path: blocking `checkout.recovery` also blocks
 * its `pay` action, which is a payment, not a read; no scenario sends it under a read block. `account.orders` and
 * `payment.recover` are not matched: the account and authenticated repair pages that send them need a signed-in
 * customer and show no storefront state, so they cannot report a scenario's outcome.
 */
const readPaths: ReadonlySet<string> = new Set((['checkout.read', 'checkout.continuation', 'checkout.recovery', 'checkout.payment'] satisfies Operation[]).map(actionPath));

/** Report the first failing checkout step without dumping addresses or checkout tokens. */
export function requireCommerceStep(id: string, step: 'offer.validate' | 'checkout.create', reply: unknown) {
  const value = isRecord(reply) && reply.ok === true && isRecord(reply.value) ? reply.value : undefined;
  const code = isRecord(reply) && typeof reply.code === 'string' ? reply.code : 'invalid_response';
  if (step === 'checkout.create') {
    if (!value || typeof value.orderRef !== 'string' || !value.orderRef.trim()) {
      throw new Error(`${id}: admission_mismatch checkout.create ${code}`);
    }
    return;
  }
  const total = value?.expectedTotal;
  if (!value || !isRecord(total) || !Number.isSafeInteger(total.amountMinor)
      || total.amountMinor !== value.totalMinor || typeof total.currency !== 'string' || total.currency !== value.currency) {
    throw new Error(`${id}: quote_unavailable offer.validate expectedTotal ${code}`);
  }
}

/** The starter's create and read matchers. */
export const starterStorefrontCommands = Object.freeze({
  create: (request: MatchedRequest): boolean => request.method === 'POST' && request.path === createPath,
  read: (request: MatchedRequest): boolean => request.method === 'POST' && readPaths.has(request.path),
});
export const starterStorefrontKeyHeader = 'idempotency-key';

/**
 * The outcomes the starter's sandbox produces at this tier, each with the marker value of its simulate button.
 * `settled_after_pending` clicks nothing: after the reload the page shows its settle controls only after a status
 * read, which the scenario's control blocks, so the driver settles through the late answer instead.
 */
export const starterSandboxOutcomes: Readonly<Record<string, 'captured' | 'refused' | 'expired' | 'indeterminate'>> = Object.freeze({
  declined: 'refused',
  pending: 'indeterminate',
  settled: 'captured',
  settled_after_pending: 'captured',
});
const purchaseOutcomes = ['quote_disclosures', 'quote_price_changed', 'activation_pending'] as const;
export function needsPurchaseProbe(id: string): boolean {
  const scenario = storefrontScenarios.find(item => item.id === id);
  return scenario?.requires.outcomes.some(outcome => purchaseOutcomes.some(name => name === outcome)) === true;
}

export function postgresProofOutcomes(checkout = false): string[] {
  return [...Object.keys(starterSandboxOutcomes), ...(checkout ? purchaseOutcomes : [])];
}
// The fixture runner settles between payment-form polls, captures the existing attempt after card return, and drives pre-checkout outcomes.
export const fixtureOutcomes = [...Object.keys(starterSandboxOutcomes), 'activation_pending', 'settled_after_element_return', ...nonPaymentOutcomes];
/** The outcome the driver produces through its late answer, never by a page click. */
const lateOutcome = 'settled_after_pending';

/** The one selector the kit builds: a sandbox simulate button with this outcome value. */
function sandboxOutcomeSelector(value: string): string {
  return `[${sandboxOutcomeAttribute}="${value}"]`;
}

/** Counts every element matching a selector; a Playwright page satisfies it. */
export type ElementCounter = { locator: (selector: string) => { count(): Promise<number> } };

/**
 * The outcome driver over the sandbox simulate buttons. `produce` waits up to `timeoutMs` for the button marked with
 * the outcome's value, refuses when more than one element carries that value (nothing is clicked), and clicks it
 * through the page handle. A missing, disabled or ambiguous control rejects with a four-part refusal.
 * `settled_after_pending` calls `lateAnswer` with the run's subject and makes no page call; a driver built without it
 * does not declare that outcome.
 */
export function createStarterOutcomeDriver(page: Pick<PageHandle, 'find' | 'perform'>,
  options: { readonly timeoutMs: number; readonly counter: ElementCounter; readonly lateAnswer?: (subject: string) => Promise<void>;
    readonly purchase?: (outcome: string, subject: string) => Promise<void> }) {
  const capabilities = postgresProofOutcomes(options.purchase !== undefined).filter(outcome => outcome !== lateOutcome || options.lateAnswer !== undefined);
  return {
    capabilities,
    async produce(outcome: string, context?: { readonly subject: string }): Promise<void> {
      if (!capabilities.includes(outcome)) {
        throw refusal('starter_storefront_outcome_undeclared', 'outcome driver', `The runner asked for the outcome ${JSON.stringify(outcome)}.`,
          `The starter's sandbox driver declares only ${capabilities.join(', ')}, so the runner never admits a scenario needing another outcome.`,
          'Run the scenario with an outcome driver that declares this outcome.', proofRecheck);
      }
      if (purchaseOutcomes.some(name => name === outcome) && options.purchase) {
        return options.purchase(outcome, context?.subject ?? '');
      }
      if (outcome === lateOutcome) {
        await options.lateAnswer!(context?.subject ?? '');
        return;
      }
      const value = starterSandboxOutcomes[outcome]!;
      const target = { locator: sandboxOutcomeSelector(value) };
      const missing = (detail: string) => refusal('starter_storefront_outcome_control_missing', 'outcome driver',
        `No enabled sandbox control for the outcome ${outcome} (marker value ${value}) ${detail}.`,
        `The driver clicks the sandbox simulate button whose ${sandboxOutcomeAttribute} is ${value}.`,
        `Show one enabled sandbox simulate button carrying ${sandboxOutcomeAttribute} with the value ${value} when the payment is awaited.`, proofRecheck);
      if (await page.find(target, { timeoutMs: options.timeoutMs }) === null) throw missing(`appeared within ${options.timeoutMs} ms`);
      const count = await options.counter.locator(target.locator).count();
      if (count > 1) {
        throw refusal('starter_storefront_outcome_control_ambiguous', 'outcome driver',
          `${count} elements carry ${sandboxOutcomeAttribute} with the value ${value} for the outcome ${outcome}.`,
          'The driver clicks exactly one control and never guesses between several.',
          'Render one sandbox simulate group at a time, so each marker value is on one button.', proofRecheck);
      }
      if (!await page.perform(target, { timeoutMs: options.timeoutMs })) throw missing('could be clicked');
    },
  };
}

/** A request client that posts JSON; a Playwright `APIRequestContext` satisfies it. */
export type LateAnswerRequest = {
  post(url: string, options: { data: unknown; headers: Record<string, string> }): Promise<{ status(): number; json(): Promise<unknown> }>;
};
/** A read-only query over the owner database; the default opens one session over `ownerUrl` per call. */
export type LateAnswerQuery = (text: string, values: readonly unknown[]) => Promise<{ rows: readonly Record<string, unknown>[] }>;

/**
 * Every order the subject owns, with each of its sandbox settlement intents and each of their payment attempts: an order
 * without a sandbox intent has a null intent, and an intent without an attempt a null attempt.
 */
const lateAnswerSubjectSql = `SELECT o.id::text AS order_ref, i.id::text AS intent_ref, a.id::text AS attempt_ref
  FROM public.commerce_orders o
  JOIN public.clients c ON c.id = o.client_id
  LEFT JOIN public.commerce_settlement_intents i ON i.order_id = o.id AND i.channel_key = 'sandbox'
  LEFT JOIN public.payment_simulator_attempts a ON a.settlement_intent_id = i.id
  WHERE lower(c.email) = lower($1::text)`;

function ownerQuery(ownerUrl: string): LateAnswerQuery {
  return async (text, values) => {
    const client = new pg.Client({ connectionString: ownerUrl });
    await client.connect();
    try {
      await client.query('BEGIN READ ONLY');
      const result = await client.query(text, [...values]);
      await client.query('COMMIT');
      return { rows: result.rows };
    } finally {
      await client.end();
    }
  };
}

/**
 * The driver's late answer: test harness code that settles the subject's pending attempt through the existing
 * `checkout.paymentSimulate`, exactly as a client would. It finds the subject's single order, which must have a sandbox
 * intent, and that order's single attempt through the owner database, takes the buyer's recovery token from the record the payment-status page
 * reads (`credential` returns it), and posts the capture with the configured origin, the starter request header and a
 * fresh idempotency key. Anything other than one owned order with one attempt, or a record for another order, refuses
 * before any request; a refused settle fails with the operation's code.
 */
export function createStarterLateAnswer(options: {
  readonly request: LateAnswerRequest;
  readonly baseURL: string;
  readonly ownerUrl: string;
  readonly credential: () => Promise<unknown>;
  readonly query?: LateAnswerQuery;
}): (subject: string) => Promise<void> {
  const query = options.query ?? ownerQuery(options.ownerUrl);
  const origin = new URL(options.baseURL).origin;
  return async subject => {
    const { rows } = await query(lateAnswerSubjectSql, [subject]);
    const orders = [...new Set(rows.map(row => row.order_ref))];
    const sandboxOrders = [...new Set(rows.filter(row => typeof row.intent_ref === 'string').map(row => row.order_ref))];
    const attempts = rows.filter(row => typeof row.attempt_ref === 'string');
    const stored = await options.credential();
    const record = stored !== null && typeof stored === 'object' ? stored as Record<string, unknown> : {};
    const orderRef = orders[0], attemptRef = attempts[0]?.attempt_ref;
    if (orders.length !== 1 || sandboxOrders.length !== 1 || attempts.length !== 1 || typeof orderRef !== 'string' || typeof attemptRef !== 'string'
      || record.orderRef !== orderRef || typeof record.token !== 'string' || record.token === '') {
      throw refusal('starter_storefront_late_answer_subject', 'outcome driver',
        `The subject has ${orders.length} order(s), ${sandboxOrders.length} with a sandbox intent, and ${attempts.length} payment attempt(s); the page's purchase record ${record.orderRef === orderRef && typeof record.token === 'string' ? 'names that order' : 'does not name that order with a token'}.`,
        'The late answer settles exactly one pending attempt, the one the buyer is waiting for, with the buyer\'s own token.',
        'Run the late answer only for a subject that owns one order, with one sandbox intent and one pending attempt, while the payment-status page holds that order\'s purchase record.', proofRecheck);
    }
    await postSandboxCapture(options.request, origin, { orderRef, attemptRef, token: record.token });
  };
}

/** Delivers a sandbox authority answer without updating the page directly. */
export async function postSandboxCapture(request: LateAnswerRequest, origin: string,
  credential: { orderRef: string; token: string; attemptRef?: string }): Promise<void> {
  const response = await request.post(`${origin}${actionPath('checkout.paymentSimulate')}`, {
    data: { ...credential, outcome: 'captured' },
    headers: { Origin: origin, 'X-Starter-Request': '1', 'Idempotency-Key': randomUUID() },
  });
  const answer: unknown = await response.json().catch(() => null);
  const ok = answer !== null && typeof answer === 'object' && (answer as Record<string, unknown>).ok === true;
  if (!ok) {
    const code = answer !== null && typeof answer === 'object' ? (answer as Record<string, unknown>).code : undefined;
    throw refusal('starter_storefront_late_answer_refused', 'outcome driver',
      `checkout.paymentSimulate answered ${response.status()} with ${typeof code === 'string' ? code : 'no code'} for the subject's attempt.`,
      'The late answer settles the pending attempt only through the existing operation, which refused it.',
      'Make the attempt the order\'s active, uncaptured attempt and the order payable, then settle it again.', proofRecheck);
  }
}

/** Observes the same scripted session as the page, opening a fresh one for each proof subject. */
export function createFixtureProofObserver(request: APIRequestContext, scenario: string): StorefrontObserver {
  let currentSubject: string | undefined;
  async function get(path: string, expected: number, options?: Parameters<APIRequestContext['get']>[1]) {
    const response = await request.get(path, { ...options, maxRedirects: 0, failOnStatusCode: false }).catch((cause: unknown) => {
      throw new Error(`starter_fixture_request_failed: GET ${path} failed to return an HTTP response.`, { cause });
    });
    if (response.status() !== expected) {
      throw new Error(`starter_fixture_request_failed: GET ${path} returned HTTP ${response.status()}, expected ${expected}.`);
    }
    return response;
  }
  return {
    kind: 'fixture',
    async ledger(subject) {
      if (currentSubject !== subject) {
        await get(fixtureScenarioAddress(scenario), 303);
        currentSubject = subject;
      }
      // Playwright retries only ECONNRESET. The ledger read is side-effect free, even after a withheld response.
      const response = await get(fixtureObserverAddress, 200, { params: { subject }, maxRetries: 1 });
      return (await response.json().catch((cause: unknown) => {
        throw new Error(`starter_fixture_request_failed: GET ${fixtureObserverAddress} returned invalid JSON (HTTP ${response.status()}).`, { cause });
      })).value;
    },
  };
}

/**
 * The package observer over one database session (`exclusive`: the database belongs to this proof). `close` ends
 * the session.
 */
export async function openStorefrontObserver(connectionString: string): Promise<{ observer: StorefrontObserver; close(): Promise<void> }> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return { observer: createPostgresStorefrontObserver(client, { exclusive: true }), close: async () => { await client.end(); } };
  } catch (error) {
    await client.end();
    throw error;
  }
}

type BuildIdentity = {
  build: { source: 'claimed' | 'ci'; packages: { name: string; version: string; integrity?: string }[]; clients: { name: string; digest: string }[]; proofFile: string | null };
  harness: { runnerVersion: string };
  ownedClientRoot?: string;
};

/**
 * The build this proof exercises: the installed package versions with their lock integrity when the lock has one,
 * the digest of every regular file under the static root (paths relative to it), the proof file's digest, and the installed
 * platform version as the runner version. The source is always `claimed`: the store's own harness runs the runner.
 */
export async function storefrontBuildIdentity(root: string, proof: StorefrontProof, staticRoot?: string, tier: ProofTier = defaultTier): Promise<BuildIdentity> {
  const identity = await observeStorefrontBuild(root, proof.digest, staticRoot, tier, proof.client);
  if (!identity.build.clients.length) {
    throw unavailableBuild(`The client build ${proof.client?.outputPath ?? clientRoot} is missing.`, 'Run `npm run build` in the application.', tier);
  }
  return identity;
}

function unavailableBuild(observed: string, fix: string, tier: ProofTier) {
  return refusal('starter_storefront_build_identity_unavailable', observed, observed,
    'A verdict names the exact build it proved: the installed packages and the served client.', fix, tierRecheck(tier));
}

/** An unbuilt client is an absent observation. A supplied static root must be a readable build. */
export async function observeStorefrontBuild(root: string, proofFile: string | null, staticRoot?: string, tier: ProofTier = defaultTier, unit?: ClientUnit): Promise<BuildIdentity> {
  let lock: { packages?: Record<string, { integrity?: unknown }> } = {};
  try { lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8')); } catch { /* No lock: no integrity. */ }
  const packages: BuildIdentity['build']['packages'] = [];
  const resolveFromStore = createRequire(join(root, 'package.json')).resolve;
  for (const name of packageNames) {
    let version: unknown;
    try { version = JSON.parse(await readFile(resolveFromStore(`${name}/package.json`), 'utf8')).version; } catch { version = undefined; }
    if (typeof version !== 'string' || version.length === 0) throw unavailableBuild(`${name} is not installed.`, 'Run `npm ci` in the application.', tier);
    const integrity = lock.packages?.[`node_modules/${name}`]?.integrity;
    packages.push({ name, version, ...(typeof integrity === 'string' ? { integrity } : {}) });
  }
  let builds: Awaited<ReturnType<typeof inspectClientBuilds>>;
  if (unit && staticRoot) throw refusal('starter_client_static_root_conflict', proofPath, 'The proof has both host.client and --static-root.',
    'Each proof uses one routing declaration.', 'Remove --static-root to prove the declared client.', tierRecheck(tier));
  if (unit) {
    try {
      builds = await inspectClientBuilds(join(root, clientRoot), unit);
    } catch (error) {
      if ((error as { code?: string })?.code !== 'starter_static_root_invalid') throw error;
      builds = [];
    }
  } else {
    try {
      const build = await inspectClientBuild(staticRoot ?? join(root, clientRoot), 'managed', Boolean(staticRoot));
      builds = build ? [build] : [];
    } catch (error) {
      if (staticRoot !== undefined) throw unavailableBuild('The supplied static root is not a readable client build.',
        'Pass a built client directory with an index.html entry and regular assets to --static-root.', tier);
      throw error;
    }
  }
  const clients = builds.map(({ name, digest }) => ({ name, digest }));
  const source: BuildIdentity['build']['source'] = env.OPENLUP_STOREFRONT_BUILD_SOURCE === 'ci' ? 'ci' : 'claimed';
  return {
    build: { source, packages, clients, proofFile },
    ...(unit ? { ownedClientRoot: unit.outputPath } : {}),
    harness: { runnerVersion: packages.find(item => item.name === '@openlup/platform')!.version },
  };
}

/** The result a scenario must end with, given the outcomes the driver declares. */
export type ExpectedStorefrontResult = {
  scenario: string;
  result: 'passed' | 'safety_only' | 'not_run';
  /** Required outcomes the driver does not declare or the runner does not know. */
  missing: string[];
  /** The driver's declaration, sorted. */
  declared: string[];
};

/** Admitted only when every required outcome is declared and known; then `safety_only` without a control, else `passed`. */
export function expectedStorefrontResult(scenario: StorefrontScenario, declared: readonly string[]): ExpectedStorefrontResult {
  const missing = scenario.requires.outcomes.filter(outcome => !runnerOutcomes.has(outcome) || !declared.includes(outcome));
  const result = missing.length > 0 ? 'not_run' : scenario.control.kind === 'none' ? 'safety_only' : 'passed';
  return { scenario: scenario.id, result, missing, declared: [...declared].sort() };
}

/** The run a verdict must belong to. */
export type StorefrontProofRun = { runId: string; scenario: string; width: number; proof: StorefrontProof; identity: BuildIdentity; tier?: ProofTier };
export type StorefrontJudgement =
  | { ok: true }
  | { ok: false; reason: string; detail: string; refusal?: { code: string; observed: string; cause: string; fix: string; recheck: string } };

const sameList = (a: readonly unknown[], b: readonly unknown[]) => JSON.stringify(a) === JSON.stringify(b);
const packageKey = (item: { name: string; version: string; integrity?: string | undefined }) => JSON.stringify([item.name, item.version, item.integrity ?? null]);

export type CheckoutCreate = { path: string | null; build: string | null };

export function proofOwnsCheckout(proof: StorefrontProof): boolean {
  return proof.client !== undefined && surfaceClient(proof.proofFile, proof.client, 'checkout') === 'owned';
}

type OwnershipFinding = StorefrontVerdict['findings'][number];

export function storefrontOwnershipFinding(verdict: StorefrontVerdict, proof: StorefrontProof): OwnershipFinding | undefined {
  const { client } = proof;
  const recheck = verdict.tier === 'fixture_preview' && verdict.width !== undefined
    ? fixtureRecheck(verdict.scenario, verdict.width)
    : scenarioCommand(verdict.scenario, verdict.width);
  if (client) {
    const checkout = checkoutOwnershipFinding(verdict, proof, client, recheck);
    if (checkout) return checkout;
  }
  const enforceClientBuild = Boolean(client) || Boolean(env.OPENLUP_STOREFRONT_TARGET_URL)
    || verdict.steps.some(step => Object.hasOwn(step, 'clientBuild'));
  if (!enforceClientBuild) return;
  for (const step of verdict.steps) {
    if (step.path === null) continue;
    const name = proofClientForPath(client, step.path);
    const digest = verdict.build.clients.find(build => build.name === name)?.digest;
    const actual = (step as typeof step & { clientBuild?: string | null }).clientBuild;
    if (!digest || actual !== `${name}:${digest}`) return {
      code: 'clients_mismatch', run: step.run, step: step.index,
      observed: `Step ${step.index} on ${step.path} observed ${actual ?? 'no client build'}. Expected ${name}:${digest ?? 'unavailable'}.`,
      cause: 'The browser document must be served by the build assigned to its proof path.',
      fix: 'Reload the document from the correct client build when crossing client prefixes.',
      recheck,
    };
  }
}

function checkoutOwnershipFinding(verdict: StorefrontVerdict, proof: StorefrontProof, client: ClientUnit, recheck: string): OwnershipFinding | undefined {
  if (!proofOwnsCheckout(proof)) return;
  const raw = (verdict as StorefrontVerdict & { checkoutCreates?: unknown }).checkoutCreates;
  const creates: unknown[] = Array.isArray(raw) ? raw : [];
  const count = verdict.steps.flatMap(step => step.commands).filter(command => command.operation === 'create').length;
  const positive = positiveStorefrontVerdict(verdict);
  const scenario = storefrontScenarios.find(item => item.id === verdict.scenario);
  const createsAllowed = scenario?.budget.creates ?? 1;
  if (!count && !creates.length && (!positive || createsAllowed === 0)) return;
  const route = proof.proofFile.routes?.surfaces?.checkout;
  const path = route === undefined ? undefined : new URL(route, 'http://localhost').pathname;
  const digest = verdict.build.clients.find(build => build.name === 'owned')?.digest;
  const expected = `owned:${digest ?? 'unavailable'}`;
  const incorrect = creates.findIndex(create =>
    !isRecord(create) || typeof create.path !== 'string' || proofClientForPath(client, create.path) !== 'owned'
    || new URL(create.path, 'http://localhost').pathname !== create.path || (path !== undefined && create.path !== path)
    || !digest || create.build !== expected);
  if (incorrect === -1 && (positive ? count > 0 && creates.length === count : creates.length >= count)) return;
  const first: unknown = incorrect === -1 ? undefined : creates[incorrect];
  const sourcePath = isRecord(first) && typeof first.path === 'string' ? first.path.split(/[?#]/u)[0] : undefined;
  const sourceBuild = isRecord(first) && typeof first.build === 'string' ? first.build : 'no committed build';
  const observed = sourcePath ? `${sourcePath} (${sourceBuild})` : 'no unambiguous main-frame document evidence';
  return {
    code: 'checkout_client_mismatch', run: null, step: null,
    observed: `Checkout create observed ${observed}. Expected ${path ?? 'an owned path'} (${expected}).`,
    cause: 'Each create must originate from the declared owned checkout in the same-origin main frame.',
    fix: 'Make the selection flow reach the owned checkout and issue the create from its submit handler, then collect fresh proof.',
    recheck,
  };
}

export function positiveStorefrontVerdict(verdict: StorefrontVerdict): boolean {
  return verdict.result === 'passed' || verdict.result === 'safety_only';
}

export function failedStorefrontVerdict(verdict: StorefrontVerdict, finding: OwnershipFinding): StorefrontVerdict {
  return { ...verdict, result: 'failed', findings: [...verdict.findings, finding] };
}

/**
 * Green only when the verdict belongs to this run and build, and its result is the expected one: `passed` or
 * `safety_only` as expected for an admitted scenario, or for a scenario that is not admitted a `not_run` with exactly
 * one `tier_unreachable` finding for the whole scenario, no steps, no stimulus, no control applied and the kit's
 * declaration. Every other combination is red, including a result added to the open set later. Finding prose is
 * never read.
 */
export function judgeStorefrontVerdict(expected: ExpectedStorefrontResult, verdict: StorefrontVerdict | string | null | undefined, run: StorefrontProofRun): StorefrontJudgement {
  const red = (reason: string, detail: string): StorefrontJudgement => ({ ok: false, reason, detail });
  if (verdict === undefined || verdict === null) return red('verdict_missing', `No verdict was written for ${run.scenario} at ${run.width} in run ${run.runId}.`);
  const parsed = parseStorefrontVerdict(typeof verdict === 'string' ? verdict : JSON.stringify(verdict));
  if (!parsed.ok) return { ok: false, reason: 'verdict_invalid', detail: parsed.refusal.observed, refusal: parsed.refusal };
  const found = parsed.verdict;
  const tier = run.tier ?? defaultTier;
  const observer = tier === 'fixture_preview' ? 'fixture' : 'package';
  const { build, harness } = found;
  const checks: Array<[boolean, string, string]> = [
    [found.runId === run.runId, 'run_id_mismatch', `runId ${found.runId}, expected ${run.runId}`],
    [found.scenario === run.scenario && expected.scenario === run.scenario, 'scenario_mismatch', `scenario ${found.scenario}, expected ${run.scenario}`],
    [found.tier === tier, 'tier_mismatch', `tier ${found.tier}, expected ${tier}`],
    [found.profile === run.proof.configuration, 'profile_mismatch', `profile ${found.profile}, expected ${run.proof.configuration}`],
    [found.channel === 'browser_ui', 'channel_mismatch', `channel ${found.channel}, expected browser_ui`],
    [found.width === run.width, 'width_mismatch', `width ${String(found.width)}, expected ${run.width}`],
    [build.proofFile === run.proof.digest && build.proofFile === run.identity.build.proofFile, 'proof_file_mismatch', `proof file ${String(build.proofFile)}, expected ${String(run.proof.digest)}`],
    [sameList(build.clients.map(item => [item.name, item.digest]), run.identity.build.clients.map(item => [item.name, item.digest])), 'clients_mismatch', 'the client digests differ from this build'],
    [sameList(build.packages.map(packageKey).sort(), run.identity.build.packages.map(packageKey).sort()), 'packages_mismatch', 'the package set differs from the installed packages'],
    [harness.adapter.kind === 'default' && harness.adapter.fields.length === 0 && harness.adapter.digest === null, 'adapter_mismatch', `adapter ${harness.adapter.kind}, expected default`],
    [harness.observer === observer, 'observer_mismatch', `observer ${harness.observer}, expected ${observer}`],
    [sameList(harness.declaredOutcomes, expected.declared), 'declared_outcomes_mismatch', `declared ${harness.declaredOutcomes.join(', ')}, expected ${expected.declared.join(', ')}`],
    [harness.runnerVersion === run.identity.harness.runnerVersion, 'runner_version_mismatch', `runner ${harness.runnerVersion}, expected ${run.identity.harness.runnerVersion}`],
    [sameList(harness.autoProgress, run.proof.proofFile.autoProgress ?? []), 'auto_progress_mismatch', `autoProgress ${harness.autoProgress.join(', ')}`],
    [harness.catalogueVersion === 1, 'catalogue_version_mismatch', `catalogue version ${harness.catalogueVersion}, expected 1`],
  ];
  for (const [holds, reason, detail] of checks) if (!holds) return red(reason, detail);
  if (tier === 'postgres_sandbox' && expected.declared.includes('activation_pending')
    && needsPurchaseProbe(found.scenario) && found.result === 'passed'
    && (!hasStorefrontPurchaseEvidence(found) || found.purchaseEvidence?.client !== (proofOwnsCheckout(run.proof) ? 'owned' : 'managed'))) {
    return red('purchase_evidence_mismatch', 'The recorded quote, display, payment or acceptance evidence is missing or inconsistent.');
  }
  const ownership = storefrontOwnershipFinding(found, run.proof);
  if (ownership) return { ok: false, reason: ownership.code, detail: ownership.observed, refusal: ownership };
  if (proofOwnsCheckout(run.proof) && expected.result !== 'not_run' &&
    (found.stimulus.create ?? 0) === 0 && found.findings.some(item => item.code === 'adapter_matcher_unmatched' || item.code === 'stimulus_not_create')) {
    const finding = {
      code: 'checkout_create_missing', observed: 'The owned checkout sent no request matched as a create.',
      cause: 'Proof needs the owned submit handler to send a matched checkout create.',
      fix: 'Check the owned checkout submit handler and run proof again. If it sends a different store action, update host.commands.create to match.',
      recheck: tier === 'fixture_preview' ? fixtureRecheck(run.scenario, run.width) : scenarioCommand(run.scenario, run.width),
    };
    return { ok: false, reason: finding.code, detail: finding.observed, refusal: finding };
  }
  const unexpected = red('result_unexpected', `result ${found.result}, expected ${expected.result}`);
  if (found.result !== expected.result) return unexpected;
  if (tier === 'fixture_preview' && expected.result === 'passed' && !found.control.applied) {
    const finding = {
      code: 'control_not_applied', observed: `The fixture verdict did not record the ${found.control.kind} negative control as applied.`,
      cause: 'A controlled scenario must show that its negative control was applied and caught.',
      fix: 'Check the fixture control setup and apply the scenario’s negative control during the control run.',
      recheck: fixtureRecheck(run.scenario, run.width),
    };
    return { ok: false, reason: finding.code, detail: finding.observed, refusal: finding };
  }
  if (expected.result === 'not_run') {
    const only = found.findings.length === 1 ? found.findings[0]! : null;
    const declaredOnly = only !== null && only.code === 'tier_unreachable' && only.run === null && only.step === null;
    const nothingRan = found.steps.length === 0 && Object.keys(found.stimulus).length === 0 && found.control.applied === false;
    if (!declaredOnly || !nothingRan || !sameList(harness.declaredOutcomes, expected.declared)) {
      return red('result_unexpected', 'not_run is expected only as tier_unreachable for the whole scenario, before anything ran');
    }
  }
  return { ok: true };
}

export function storefrontVerdictBasename({ scenario, width, runId }: Pick<StorefrontVerdict, 'scenario' | 'width' | 'runId'>): string {
  return `${scenario}.${String(width)}.${runId}.json`;
}

/**
 * Writes the verdict as one new file `.context/storefront-verdicts/<scenario>.<width>.<runId>.json`, through the
 * package serializer, readable by the owner only. A run's file is never overwritten. Resolves the path.
 */
export async function writeStorefrontVerdict(root: string, verdict: StorefrontVerdict): Promise<string> {
  const upgrade = env.OPENLUP_STOREFRONT_UPGRADE;
  const text = serializeStorefrontVerdict(upgrade ? { ...verdict, upgrade: JSON.parse(upgrade) } : verdict);
  const directory = join(root, verdictDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, storefrontVerdictBasename(verdict));
  await writeFile(path, text, { flag: 'wx', mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

/** Keep a rejected positive row in its original slot, replacing it atomically. */
async function replaceReportedVerdict(path: string, verdict: StorefrontVerdict): Promise<void> {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serializeStorefrontVerdict(verdict), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** The runner's default quiet window and wait per step, in ms, used for a conservative test limit in both tiers. */
const runnerQuietMs = 3_000;
const runnerTimeoutMs = 10_000;

// Let each step settle before the 250 ms embedded-payment poll can repeat while the script still owes an outcome.
// Keep postgres_sandbox bounded (500 ms) so negative lookups do not wait 3 s while preserving >250 ms settle and 4 s positive status rereads.
export function storefrontRunnerOptions(tier: ProofTier): { readonly quietMs?: number } {
  return { quietMs: tier === 'fixture_preview' ? 200 : 500 };
}

/**
 * The time limit of one storefront proof test: every step, and one more, may take a full wait and quiet window, once
 * in the clean and once in the control run, plus 30 s to open the page and write the verdict. It grows with the
 * scenario, so a long scenario never meets a fixed limit before its own waits end.
 */
export function storefrontTestTimeoutMs(scenario: Pick<StorefrontScenario, 'steps'>): number {
  return (scenario.steps.length + 1) * (runnerQuietMs + runnerTimeoutMs) * 2 + 30_000;
}

/** One run of the spec: the verdict file it wrote is `<scenario>.<width>.<runId>.json`. */
export type StorefrontRunEntry = { runId: string; scenario: string; width: number; configuration?: string; tier?: ProofTier; origin?: string; configDigest?: string };
const runTagPattern = /^[A-Za-z0-9-]{8,64}$/;
function manifestPath(root: string, tag: string, tier: ProofTier = defaultTier): string {
  if (!runTagPattern.test(tag)) {
    throw refusal('starter_storefront_run_tag_invalid', 'OPENLUP_STOREFRONT_PROOF_RUN', `The proof run tag is ${JSON.stringify(tag).slice(0, 80)}.`,
      'The tag names the run manifest file, so it is 8 to 64 letters, digits and hyphens.', 'Start the proof through its npm script to set a fresh tag.', tierRecheck(tier));
  }
  return join(root, verdictDirectory, `run-${tag}.json`);
}

/** The runs a proof run's manifest names, in the order they were recorded; an absent manifest names none. */
export async function readStorefrontRunManifest(root: string, tag: string, tier: ProofTier = defaultTier): Promise<StorefrontRunEntry[]> {
  const path = manifestPath(root, tag, tier);
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  try {
    const entries = text.split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (entries.every(entry => typeof entry?.runId === 'string' && typeof entry?.scenario === 'string' && Number.isSafeInteger(entry?.width))) return entries;
  } catch { /* The same refusal covers malformed JSON and entries. */ }
  throw refusal('starter_storefront_run_manifest_invalid', `${verdictDirectory}/run-${tag}.json`, 'The run manifest does not contain one { runId, scenario, width } per line.',
    'Only the runner spec writes the manifest; a verdict is selected by the run ids it names.', 'Delete the manifest and run the proof again.', tierRecheck(tier));
}

type StorefrontRunContext = StorefrontRunEntry & { configuration: string; tier: ProofTier };

/** Index complete manifest coordinates even when repeated entries make a verdict ineligible for credit. */
export async function readStorefrontRunContexts(root: string, filenames: readonly string[]) {
  const contexts = new Map<string, { runs: StorefrontRunContext[]; cause?: string; runFailure?: string }>();
  const filenameSet = new Set(filenames);
  for (const filename of filenames) {
    if (!filename.startsWith('run-') || !filename.endsWith('.json')) continue;
    const tag = filename.slice(4, -5);
    if (!runTagPattern.test(tag)) continue;
    let failedCause: string | undefined;
    const failedName = `run-${tag}.failed.json`;
    if (filenameSet.has(failedName)) {
      try {
        const parsed = JSON.parse(await readFile(join(root, verdictDirectory, failedName), 'utf8')) as { playwrightExit?: unknown };
        failedCause = Number.isInteger(parsed?.playwrightExit)
          ? `The proof browser run (${tag}) exited with status ${parsed.playwrightExit} (starter_storefront_browser_failed).`
          : `The proof browser run (${tag}) recorded an invalid failure marker (${failedName}).`;
      } catch {
        failedCause = `The proof browser run (${tag}) recorded an unreadable failure marker (${failedName}).`;
      }
    }
    const entries = await readStorefrontRunManifest(root, tag).catch((error: unknown) => {
      if (installationFinding(error)?.code === 'starter_storefront_run_manifest_invalid'
        || ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
      throw error;
    });
    for (const entry of entries) {
      const basename = storefrontVerdictBasename(entry);
      const { configuration, tier } = entry;
      const previous = contexts.get(basename);
      const context = previous ?? { runs: [] };
      if (!entry.runId || entry.width <= 0 || !storefrontScenarios.some(scenario => scenario.id === entry.scenario)) {
        context.cause = 'The manifest record needs a catalogue scenario, positive width and run ID.';
      } else if (isConfigurationId(configuration) && (tier === 'fixture_preview' || tier === 'postgres_sandbox')) {
        context.runs.push({ ...entry, configuration, tier });
      } else {
        context.cause = 'The manifest record needs an explicit valid configuration and tier.';
      }
      if (previous) context.cause = 'More than one manifest record names this verdict.';
      if (failedCause) context.runFailure = failedCause;
      contexts.set(basename, context);
    }
  }
  return contexts;
}

/** Appends one small record in a single write so parallel workers do not overwrite each other's runs. */
export async function recordStorefrontRun(root: string, tag: string, entry: StorefrontRunEntry): Promise<void> {
  const path = manifestPath(root, tag);
  await mkdir(join(root, verdictDirectory), { recursive: true, mode: 0o700 });
  await appendFile(path, JSON.stringify(entry) + '\n', { mode: 0o600 });
}

async function finalStorefrontBuild(root: string, proof: StorefrontProof, staticRoot: string | undefined, tier: ProofTier) {
  try { return { identity: await storefrontBuildIdentity(root, proof, staticRoot, tier) } as const; }
  catch (error) {
    return { finding: installationFinding(error) ?? {
      code: 'starter_storefront_build_identity_unavailable',
      observed: 'The current client build could not be read.',
      cause: 'A verdict names the exact build it proved: the installed packages and the served client.',
      fix: 'Make the build files readable and rebuild the client.',
      recheck: tierRecheck(tier),
    } } as const;
  }
}

type ProofFinding = { code: string; path: string; observed: string; cause: string; fix: string; recheck: string };
export type ProofMetadata = { buildDigest: string | null; configDigest: string | null; origin: string | null; mode: 'local' | 'external'; version: string | null; time: string | null; scope: string | null };
export type ProofNextAction = { type: 'configure' | 'run'; code: string; observed: string; cause: string; file?: string; field?: string; command?: string; recheck: string };
export type StorefrontProofResult = {
  formatVersion: 1; exitCode: 0 | 1; passed: boolean | null; text: string; verdictFiles: string[]; notApplicable: string[];
  proof: ProofMetadata; nextAction: ProofNextAction | null;
  scenarios: Array<{ configuration: string; scenario: string; width: number; result: StorefrontVerdict['result']; accepted: boolean; verdictFile: string; findings: Array<Omit<ProofFinding, 'path'>> }>;
  findings: ProofFinding[];
};

function emptyStockNextAction(config: StoreConfig | undefined, tier: ProofTier, occupied = false, liveStock?: Readonly<Record<string, number>>): ProofNextAction | null {
  const quantities = stockOf(config, liveStock);
  if (!config || !quantities || !config.offer.products.length || config.offer.products.some(p => !isOutOfStock(quantities, p.sku))) return null;
  const emptySkus = config.offer.products.map(p => p.sku);
  return {
    type: 'configure', code: 'OPENLUP_E_INVENTORY_EMPTY',
    file: occupied ? 'operator panel (/admin)' : config.briefProviders ? 'owned/brief.ts' : 'owned/store.config.ts',
    field: occupied ? 'operator.stockCount' : config.briefProviders ? 'products' + '[' + '].stock' : 'purchase.stock.quantities',
    observed: `All ${emptySkus.length} offered SKU(s) (${emptySkus.join(', ')}) have 0 stock in configuration ${JSON.stringify(config.id)}.`,
    cause: 'Storefront proof cannot prove a sale when every offered SKU is out of stock.', recheck: tierRecheck(tier),
  };
}

/** Resolves the configurations declared by a proof file in deterministic order for configDigest hashing. */
export function declaredProofConfigs(proof: Pick<StorefrontProof, 'configuration' | 'configurations' | 'proofFile'>, overrideMap?: Readonly<Record<string, StoreConfig>>): readonly StoreConfig[] {
  const map = overrideMap ?? proof.configurations;
  if (!map) return [];
  const declared = proof.proofFile.configurations.flatMap(id => Object.hasOwn(map, id) ? [map[id]!] : []);
  if (declared.length) return declared;
  return Object.hasOwn(map, proof.configuration) ? [map[proof.configuration]!] : [];
}

/** Canonical configuration digest shared by storefront proof reports and readiness verification. */
export function storefrontConfigDigest(configs: readonly StoreConfig[], proofDigest: string | null): string {
  return `sha256:${createHash('sha256').update(JSON.stringify({
    configs: configs.map(c => ({
      id: c.id, mode: c.mode, briefProviders: c.briefProviders, offer: c.offer,
      purchase: { taxBasis: c.purchase.taxBasis, stock: c.purchase.stock.quantities },
      renewal: { enabled: c.renewal.enabled }, publicOrigin: c.publicOrigin,
    })),
    proofFile: proofDigest,
  })).digest('hex')}`;
}

/**
 * The result of one proof run: the verdicts its manifest names (never other files in the directory), each judged
 * against the expected result of its scenario, as the summary and structured JSON report with bound proof metadata.
 */
export async function storefrontProofReport(root: string, tag: string, options: {
  proof: StorefrontProof; identity?: BuildIdentity; staticRoot?: string; scenarios: readonly StorefrontScenario[]; playwrightExit: number;
  tier?: ProofTier; widths?: readonly number[]; suppliedClient?: boolean; checkout?: boolean; origin?: string | null; liveStock?: Readonly<Record<string, number>>;
}): Promise<StorefrontProofResult> {
  const { proof, tier = defaultTier, widths = storefrontProofWidths(tier, proof.proofFile.widths) } = options;
  const manifest = await readStorefrontRunManifest(root, tag, tier);
  const declared = tier === 'fixture_preview' ? fixtureOutcomes : postgresProofOutcomes(options.checkout);
  const entries: Array<{ verdict: StorefrontVerdict; judgement: StorefrontJudgement }> = [], verdictFiles: string[] = [], problems: string[] = [], findings: ProofFinding[] = [], rows: StorefrontProofResult['scenarios'] = [];
  const problem = (text: string, path: string, item: Omit<ProofFinding, 'path'>) => { problems.push(redact(text)); findings.push(redacted({ ...item, path })); };
  const build = options.identity ? { identity: options.identity } : await finalStorefrontBuild(root, proof, options.staticRoot, tier);
  if (build.finding) problem(`${build.finding.code}: observed ${build.finding.observed} cause ${build.finding.cause} fix ${build.finding.fix} recheck ${build.finding.recheck}`, proof.client?.outputPath ?? clientRoot, build.finding);
  const occupied = await lstat(join(root, '.context/compose-project')).then(() => true, () => false);
  const activeConfig = proof.configurations?.[proof.configuration], emptyStock = emptyStockNextAction(activeConfig, tier, occupied, options.liveStock);
  if (emptyStock) problem(`storefront proof: ${emptyStock.code}: observed ${emptyStock.observed} cause ${emptyStock.cause} fix Replenish stock above 0 for at least one offered SKU. recheck ${emptyStock.recheck}`, emptyStock.file ?? proofPath, { code: emptyStock.code, observed: emptyStock.observed, cause: emptyStock.cause, fix: 'Replenish stock above 0 for at least one offered SKU.', recheck: emptyStock.recheck });
  const scenarios = options.scenarios.flatMap(item => storeScenario(item, activeConfig) ?? []);
  if (!scenarios.length) problem('storefront proof: no requested scenario applies to this store. Choose a scenario for one-time purchases, or permit subscription purchases of a product.', '--scenario', { code: 'starter_storefront_scenario_not_applicable', observed: 'No requested scenario applies to this store.', cause: 'The store sells no subscriptions, and the scenario needs one.', fix: 'Choose a scenario for one-time purchases, or permit subscription purchases of a product.', recheck: tierRecheck(tier) });
  for (const scenario of scenarios) {
    for (const width of widths) {
      const recheck = tier === 'fixture_preview' ? fixtureRecheck(scenario.id, width) : options.checkout ? 'Run npm run proof:postgres -- --checkout.' : proofRecheck;
      const run = [...manifest].reverse().find(item => item.scenario === scenario.id && item.width === width && (item.configuration ?? proof.proofFile.configurations[0]) === proof.configuration);
      const name = run === undefined ? null : storefrontVerdictBasename(run);
      const text = name === null ? null : await readFile(join(root, verdictDirectory, name), 'utf8').catch(() => null);
      if (run === undefined || name === null || text === null) {
        const missing = { code: 'starter_storefront_verdict_missing', observed: `No verdict of run ${tag} names ${scenario.id} at ${String(width)}.`, cause: 'Every expected scenario and width writes one verdict, even when it fails.', fix: `Check the browser diagnostics for the test "storefront proof ${scenario.id} at ${String(width)}".`, recheck };
        problem(`  ${scenario.id} at ${String(width)}: ${missing.code} (whole scenario): observed ${missing.observed} cause ${missing.cause} fix ${missing.fix} recheck ${recheck}`, `${proof.configuration}/${scenario.id}/${String(width)}`, missing);
        continue;
      }
      const parsed = parseStorefrontVerdict(text);
      if (!parsed.ok) {
        const { code, observed, cause, fix, recheck } = parsed.refusal, repeat = tier === 'fixture_preview' ? fixtureRecheck(scenario.id, width) : recheck;
        problem(`  ${verdictDirectory}/${name}: ${code} (whole scenario): observed ${observed} cause ${cause} fix ${fix} recheck ${repeat}`, `${verdictDirectory}/${name}`, { code, observed, cause, fix, recheck: repeat });
        continue;
      }
      let { verdict } = parsed;
      const judgement: StorefrontJudgement = build.finding
        ? { ok: false, reason: build.finding.code, detail: build.finding.observed, refusal: { ...build.finding, recheck } }
        : judgeStorefrontVerdict(expectedStorefrontResult(scenario, declared), verdict, { runId: run.runId, scenario: scenario.id, width, proof, identity: build.identity, tier });
      if (!judgement.ok && (positiveStorefrontVerdict(verdict) || judgement.reason === 'checkout_client_mismatch' && !verdict.findings.some(finding => finding.code === judgement.reason))) {
        verdict = failedStorefrontVerdict(verdict, { run: null, step: null, ...(judgement.refusal ?? { code: judgement.reason, observed: judgement.detail, cause: 'The final proof report rejected the verdict for this scenario and build.', fix: 'Keep the declared proof file and both client builds unchanged through the proof and run it again.', recheck }) });
        await replaceReportedVerdict(join(root, verdictDirectory, name), verdict);
      }
      verdictFiles.push(name);
      entries.push({ verdict, judgement });
      const found = verdict.findings.map(({ code, observed, cause, fix, recheck }) => redacted({ code, observed, cause, fix, recheck }));
      rows.push({ configuration: proof.configuration, scenario: scenario.id, width, result: verdict.result, accepted: judgement.ok, verdictFile: `${verdictDirectory}/${name}`, findings: found });
      if (!judgement.ok) findings.push(...[...found, ...(found.length && verdict.result !== 'not_run' ? [] : [redacted({ code: judgement.reason, observed: judgement.detail, cause: 'The verdict is not the expected one for this scenario.', fix: 'Check the browser diagnostics of this scenario.', recheck })])].map(({ code, ...parts }) => ({ code, path: `${verdictDirectory}/${name}`, ...parts })));
    }
  }
  const allNotRun = entries.length > 0 && entries.every(e => e.verdict.result === 'not_run');
  if (allNotRun && !emptyStock && !build.finding) {
    const rerun = tier === 'postgres_sandbox' && !options.checkout ? 'npm run proof:postgres -- --checkout' : tierRecheck(tier);
    const unexecuted = {
      code: 'OPENLUP_E_PROOF_UNVERIFIED',
      observed: `All ${entries.length} selected storefront proof scenario(s) ended as not_run, so no scenario executed.`,
      cause: 'A proof run with zero executed scenarios cannot establish storefront readiness.',
      fix: `Run an executable scenario or enable the required proof tier options: ${rerun}`,
      recheck: rerun,
    };
    problem(`storefront proof: ${unexecuted.code}: observed ${unexecuted.observed} cause ${unexecuted.cause} fix ${unexecuted.fix} recheck ${unexecuted.recheck}`, proofPath, unexecuted);
  }
  const { playwrightExit } = options, green = !emptyStock && !allNotRun && playwrightExit === 0 && problems.length === 0 && entries.every(e => e.judgement.ok);
  if (playwrightExit !== 0 || (tier === 'fixture_preview' && !green)) problems.unshift(`storefront proof: Playwright exited with status ${playwrightExit}. ${tierRecheck(tier)}`);
  const ownedRoot = build.identity?.ownedClientRoot ?? proof.client?.outputPath, notApplicable = options.scenarios.filter(({ id }) => !scenarios.some(i => i.id === id)).map(({ id }) => id);
  const summary = formatStorefrontProofSummary(entries, { configuration: proof.configuration, clientDigest: build.identity ? summaryClientDigest(build.identity) : 'none', ...(ownedRoot ? { ownedRoot } : {}), tier, suppliedClient: options.suppliedClient ?? false, notApplicable }, problems);
  const digestConfigs = declaredProofConfigs(proof);
  const proofMeta: ProofMetadata = { buildDigest: build.identity && build.identity.build.clients.length ? summaryClientDigest(build.identity) : null, configDigest: digestConfigs.length ? storefrontConfigDigest(digestConfigs, proof.digest) : proof.digest, origin: options.origin ?? env.OPENLUP_STOREFRONT_TARGET_URL ?? activeConfig?.publicOrigin ?? null, mode: env.OPENLUP_STOREFRONT_TARGET_URL ? 'external' : 'local', version: build.identity?.build.packages.find(p => p.name === '@openlup/platform')?.version ?? null, time: entries.map(e => e.verdict.completedAt).sort().at(-1) ?? null, scope: `${tier}:${proof.configuration}` };
  const incompleteProof = Boolean(emptyStock) || allNotRun || !scenarios.length || entries.length < scenarios.length * widths.length || entries.some(e => !e.judgement.ok && e.verdict.result === 'not_run');
  const witnessedFailure = entries.some(e => !e.judgement.ok && e.verdict.result !== 'not_run') || Boolean(build.finding);
  const passed: boolean | null = green ? true : witnessedFailure ? false : incompleteProof ? null : false;
  const firstFinding = findings[0], nextAction: ProofNextAction | null = green ? null : emptyStock ?? (firstFinding ? { type: 'run', code: firstFinding.code, observed: firstFinding.observed, cause: firstFinding.cause, command: firstFinding.recheck, recheck: firstFinding.recheck } : null);
  return { formatVersion: 1, exitCode: green ? 0 : 1, passed, text: summary, verdictFiles, notApplicable, proof: proofMeta, nextAction, scenarios: rows, findings };
}

/** Why the run failed. All configurations share one browser exit, so only a run without any other reason gets the general one. */
export function storefrontProofFindings(reports: readonly StorefrontProofResult[], { tier, playwrightExit, checkout = false }: { tier: ProofTier; playwrightExit: number; checkout?: boolean }): StorefrontProofResult['findings'] {
  const findings = reports.flatMap(r => r.findings);
  return playwrightExit === 0 || findings.length ? findings : [{ code: 'starter_storefront_browser_failed', path: 'browser', observed: `Playwright exited with status ${playwrightExit}, and every scenario ended as expected.`, cause: 'A browser test outside the scenarios failed, for example a price expectation or a test under owned/browser/.', fix: 'Read the failed test in the browser output on stderr and correct what it names.', recheck: checkout ? 'npm run proof:postgres -- --checkout' : tierRecheck(tier) }];
}

/** Emits one parseable JSON document summarizing one or more storefront proof reports with bound proof metadata. */
export function formatStorefrontProofJson(reports: readonly StorefrontProofResult[], options: { tier: ProofTier; playwrightExit: number; checkout?: boolean }): string {
  const findings = storefrontProofFindings(reports, options);
  const passed: boolean | null = reports.length > 0 && reports.every(r => r.passed === true) && options.playwrightExit === 0 ? true : reports.some(r => r.passed === false) || (options.playwrightExit !== 0 && !reports.some(r => r.passed === null)) ? false : null;
  const nextAction = passed === true ? null : reports.find(r => r.nextAction)?.nextAction ?? (findings[0] ? { type: 'run' as const, code: findings[0].code, observed: findings[0].observed, cause: findings[0].cause, command: findings[0].recheck, recheck: findings[0].recheck } : null);
  return JSON.stringify({ formatVersion: 1, tier: options.tier, exitCode: passed === true ? 0 : 1, passed, proof: reports[0]?.proof ?? { buildDigest: null, configDigest: null, origin: null, mode: 'local', version: null, time: null, scope: null }, scenarios: reports.flatMap(r => r.scenarios), notApplicable: [...new Set(reports.flatMap(r => r.notApplicable))], findings, nextAction });
}

/** A run subject's e-mail, which names the run; summaries print `<subject>` instead. */
const runSubject = /storefront-[A-Za-z0-9-]+@example\.test/g;
const redact = (text: string) => text.replace(runSubject, '<subject>');
const redacted = <Parts extends Record<string, string>>(parts: Parts) =>
  Object.fromEntries(Object.entries(parts).map(([name, text]) => [name, redact(text)])) as Parts;

export function summaryClientDigest(identity: BuildIdentity): string {
  return identity.build.clients.find(client => client.name === 'owned')?.digest ?? identity.build.clients[0]?.digest ?? 'none';
}

const localSellingConditions = env.OPENLUP_STOREFRONT_TARGET_URL
  ? {}
  : await import('../shared/selling-conditions.ts').then(async conditions =>
    conditions.starterSellingConditions(undefined, (await conditions.requestedProviders())?.payments));

export function storefrontProofReadiness(tier: ProofTier): { sellStatus: string; readiness: string } {
  const evidence = tier === 'fixture_preview' ? 'scripted fixture evidence' : 'sandbox evidence';
  return {
    sellStatus: storefrontSellStatus({ conditions: localSellingConditions }).summary,
    readiness: `Readiness: ${tier}; ${evidence}; whether this store can sell: see verify`,
  };
}

/**
 * One summary line, then per verdict its findings, each on one line with its code, run, step and four parts. A
 * verdict whose judgement is red first gets a line `UNEXPECTED <result>`. Run subjects are replaced by `<subject>`.
 */
export function formatStorefrontProofSummary(entries: ReadonlyArray<{ verdict: StorefrontVerdict; judgement: StorefrontJudgement }>,
  { configuration, clientDigest, tier = defaultTier, suppliedClient = false, ownedRoot, notApplicable = [] }:
    { configuration: string; clientDigest: string; tier?: ProofTier; suppliedClient?: boolean; ownedRoot?: string; notApplicable?: readonly string[] },
  problems: readonly string[] = []): string {
  const counts = { passed: 0, safety_only: 0, not_run: 0, other: 0 };
  const lines: string[] = [];
  for (const { verdict, judgement } of entries) {
    const at = `  ${verdict.scenario} at ${String(verdict.width)}:`;
    const result = verdict.result;
    if (judgement.ok && (result === 'passed' || result === 'safety_only' || result === 'not_run')) counts[result as keyof typeof counts] += 1;
    else {
      counts.other += 1;
      lines.push(redact(`${at} UNEXPECTED ${verdict.result} (${judgement.ok ? 'result_unexpected' : `${judgement.reason}: ${judgement.detail}`})`));
    }
    for (const item of verdict.findings) {
      const place = item.run === null ? 'whole scenario' : `${item.run} step ${item.step === null ? '-' : String(item.step)}`;
      lines.push(redact(`${at} ${item.code} (${place}): observed ${item.observed} cause ${item.cause} fix ${item.fix} recheck ${item.recheck}`));
    }
  }
  const digestLabel = ownedRoot && (counts.other || problems.length) ? 'configured client digest' : 'client digest';
  const head = `storefront proof: tier ${tier}; configuration ${configuration}; client root ${ownedRoot ?? (suppliedClient ? 'supplied' : clientRoot)}; ${digestLabel} ${clientDigest}; `
    + `verdicts ${verdictDirectory}; ${counts.passed} passed, ${counts.safety_only} safety_only, ${counts.not_run} not_run (declared), ${counts.other} other`;
  const { sellStatus, readiness } = storefrontProofReadiness(tier);
  if (notApplicable.length) lines.unshift(`  not applicable, ${configuration} configures no subscription products: ${notApplicable.join(', ')}`);
  return [redact(head), sellStatus, ...lines, ...problems, readiness].join('\n');
}
