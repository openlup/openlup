import { hostPortFix, starterDiagnostic } from './refusals.ts';
import { configurationRefusal, storeMode } from './store-mode.ts';
export { storeMode };
import { isConfigurationId } from './route-table.ts';
export { isConfigurationId };
import type { CheckoutRecoveryReminderSchedule } from '@openlup/platform/commerce/contracts';
import type { RenewalStockProtectionPolicy } from '@openlup/platform/inventory/contracts';
import { MAX_CADENCE_DAYS } from '@openlup/core/subscription';
import type { AdminCommerceOrderHoldRequest } from '@openlup/platform/commerce/contracts';
import { estimateOffer } from './offer-estimate.ts';
import { assertQuoteConfiguration, type QuoteConfiguration } from './quote-config.ts';
import { isValidGtin } from '@openlup/platform/catalog/contracts';
import { assertRetention, assertRenewalConfig, type RenewalConfig } from './renewal-config.ts';
import { assertRecoveryConfiguration, type RecoveryConfiguration } from './recovery-config.ts';
import type { SellableCatalogItem } from '@openlup/platform/catalog/contracts';
import { assertEditorConfig, type SubscriptionEditorConfig } from './subscription-edit.ts';

import { assertSubscriptionOffer, type SubscriptionOffers } from './subscription-offer.ts';
import { assertLocaleMarket, type Locale, type Localized, type LocaleMarket } from './locales.ts';
import { assertStarterCopy } from './locale-copy.ts';
import { configuredSeedPhysical, type SeedPhysical } from './seed-physical.ts';
export type { Locale, Localized } from './locales.ts';

// Starter cart representation bound; owned offers may choose a lower maximum.
const MAX_STARTER_OFFER_UNITS = 100;

const IANA_TIME_ZONE_SYNTAX = /^(?:UTC|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+)$/u;
const ALL_CAPS_ZONE_SEGMENT = /^[A-Z]{4,}$/u;

export function isValidMarketTimeZone(timeZone: string): boolean {
  if (!IANA_TIME_ZONE_SYNTAX.test(timeZone)) return false;
  if (timeZone !== 'UTC' && timeZone.split('/').some(segment => ALL_CAPS_ZONE_SEGMENT.test(segment))) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone }).resolvedOptions().timeZone;
    if (resolved.toLowerCase() === timeZone.toLowerCase() && resolved !== timeZone) return false;
    return true;
  } catch {
    return false;
  }
}

export type PurchaseMode = 'one_time' | 'subscription';

export interface BundleCard {
  code: string;
  /** A native choice card follows the sole active member of this explicit set of codes. */
  nativeVersions?: readonly string[];
  title: Localized;
  permittedPurchaseModes: readonly PurchaseMode[];
  /** A fixed composition or groups of alternatives. Native pricing and availability always come from the server. */
  contents: readonly { sku: string; quantity: number }[] | {
    groups: readonly { quantity: number; skus: readonly string[] }[];
    pricing: 'fixed' | 'sum';
    /** Maximum per SKU in one set, supplied by the active native composition. */
    limits?: Readonly<Record<string, number>>;
  };
  /** Optional price for the scripted preview only. Ignored by native checkout. */
  fixtureTargetMinor?: number;
}

export interface Product extends SellableCatalogItem {
  physical: SeedPhysical;
  slug: string;
  name: Localized;
  description: Localized;
  details: Localized;
  media: string;
  mediaAlt: Localized;
  contents: string;
  /** Optional consumer hazard warning (for example Proposition 65 notice) rendered on PDP, checkout, and paid mail. */
  prop65Warning?: string | Localized;
}

export interface StarterExclusiveTaxConfig {
  installationRef: string;
  accountRef: string;
  mode: 'test' | 'live';
  channelKey: string;
  providerKey: string;
  paymentAccountRef: string;
  market: string;
  shipFromRef: string;
  policyRevision: string;
  classMapRevision: string;
  defaultTaxClassKey: string;
  shippingTaxClassKey: string;
  carrierRef: string;
  serviceRef: string;
  registeredSubdivisions: readonly string[];
  origin: {
    line1: string;
    line2?: string;
    city: string;
    postalCode: string;
    countryCode: string;
    subdivisionCode: string;
  };
}

export function resolveProp65Warning(
  product: { prop65Warning?: string | Localized; attributes?: Record<string, unknown> } | undefined,
  locale: Locale,
): string | null {
  if (!product) return null;
  const configured = product.prop65Warning;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  if (configured && typeof configured === 'object') {
    const localized = configured[locale] ?? Object.values(configured)[0];
    if (typeof localized === 'string' && localized.trim()) return localized.trim();
  }
  const attr = product.attributes?.prop65Warning;
  if (typeof attr === 'string' && attr.trim()) return attr.trim();
  return null;
}

/** Application-owned data, shared without translation between browser and host. */
export interface StoreConfig {
  id: string;
  /** `demo` uses fictional local data; `test_store` is a separate store without real payments. `live` is reserved. Read it through `storeMode`. */
  mode?: 'demo' | 'test_store' | 'live';
  inventory: { renewalProtection: RenewalStockProtectionPolicy };
  checkoutRecoveryReminders: CheckoutRecoveryReminderSchedule;
  subscriptionCreation: { editWindowHours: number };
  subscriptionEditing: SubscriptionEditorConfig;
  subscriptionOffers: SubscriptionOffers;
  renewal: RenewalConfig;
  recovery?: RecoveryConfiguration;
  /** Optional policy source authority: `'repo'` (default) enforces static config; `'database'` seeds-if-absent and honors DB-applied updates. */
  policyAuthority?: 'repo' | 'database';
  /** Optional owned origin; absence preserves the two local HTTP authorities. */
  publicOrigin?: string;
  /** Explicit opt-in for a non-loopback HTTP origin. Prefer TLS. */
  allowInsecurePublicOrigin?: boolean;
  /** Public support contact, rendered as plain text only. */
  supportEmail?: string;
  brand: {
    name: string;
    strapline: Localized;
    description: Localized;
  };
  theme: {
    ink: string;
    paper: string;
    accent: string;
    accentInk: string;
    border: string;
  };
  copy: {
    heroTitle: Localized;
    heroBody: Localized;
    offerTitle: Localized;
    offerBody: Localized;
  };
  media: {
    hero: string;
    heroAlt: Localized;
  };
  market: LocaleMarket & {
    country: string;
    currency: string;
    timezone: string;
  };
  offer: {
    /** Select v2 only for stores with native per-line order and renewal support. */
    purchaseSelectionVersion?: 2;
    /** Zero or absent keeps carts local. Positive days require the dedicated host pool. */
    savedCartDays?: number;
    bundleOffers?: readonly BundleCard[];
    /** Close only fresh bundle sales. Existing orders and recurring contracts keep their terms. */
    bundleSales?: boolean;
    independentRenewals?: boolean;
    layout: 'cards' | 'list';
    products: readonly Product[];
    minUnits: number;
    maxUnits: number;
    shippingMinor: number;
    freeShippingFromMinor: number;
    subscriptionDiscountBps: number;
    subscriptionRoundingQuantumMinor: number;
    cadenceDays: readonly number[];
    defaultCadenceDays: number;
  };
  quote: QuoteConfiguration;
  purchase: {
    /** Require automatic delivery alignment for new recurring purchases. */
    deliveryAlignment?: 'auto_align';
    recoveryMessage: { subject: Localized; body: Localized; expiryLabel: Localized; orderLabel: Localized };
    inputLimits: { text: number; postalCode: number; email: number; name: number; phone: number };
    contact: { acquisitionSource: string; lifecycleStage: 'lead' | 'customer' | 'inactive' };
    responseFloorMs: number;
    attemptLimits: { windowMs: number; maxPerRequester: number; maxPerEmail: number; retentionMs: number; maxEntries: number };
    reservationMinutes: number;
    stock: { quantities: Record<string, number>; collectedAt: string; staleAfter: string; providerRef: string; syncRunId: string };
    tax: { vatRateBps: number; legalBasis: string; category: string };
    taxBasis?: 'tax_inclusive' | 'tax_exclusive';
    taxExclusive?: StarterExclusiveTaxConfig;
    sandbox: { dunningTemplateSlug: string; recoveryTemplateSlug: string; recoveryUrlPath: string };
  };
  documents: { sandbox: { enabled: boolean; providerRef: string } };
  returns: { reasons: readonly { code: string; label: Localized }[] };
  orderControls: { holdReasons: readonly { code: AdminCommerceOrderHoldRequest['reason']; label: Localized }[] };
  legal: {
    revision: string;
    returnsDays: number;
    /** Earlier 1.x stores only, instead of `mode`. */
    demoOnly?: true;
  };
  features: {
    reviews: boolean;
    acquisition: boolean;
    research: boolean;
    partners: boolean;
    risk: false;
    normalizedIngest: boolean;
  };
}

export function assertConfig(config: StoreConfig): void {
  assertLocaleMarket(config.market);
  const schedule = config.checkoutRecoveryReminders;
  const scheduleCode = 'checkout_recovery_reminder_schedule_invalid';
  if (!schedule || Object.keys(schedule).sort().join(',') !== 'abandonedCart,checkoutRecovery,revision'
    || typeof schedule.revision !== 'string' || !schedule.revision.trim()) throw starterDiagnostic(scheduleCode);
  for (const key of ['abandonedCart', 'checkoutRecovery'] as const) {
    const waves = schedule[key];
    if (!Array.isArray(waves) || !waves.length) throw starterDiagnostic(scheduleCode);
    let previous = 0;
    const seen = new Set<string>();
    for (const wave of waves) {
      if (!wave || Object.keys(wave).sort().join(',') !== 'afterHours,stage'
        || !['first', 'last', ...(key === 'abandonedCart' ? ['gentle'] : [])].includes(wave.stage)
        || seen.has(wave.stage) || !Number.isInteger(wave.afterHours)
        || wave.afterHours <= previous || wave.afterHours > 2147483647) throw starterDiagnostic(scheduleCode);
      previous = wave.afterHours; seen.add(wave.stage);
    }
    if (waves.at(-1)?.stage !== 'last') throw starterDiagnostic(scheduleCode);
  }
  const protection = config.inventory?.renewalProtection;
  if (!protection || Object.keys(protection).sort().join(',') !== 'renewalProtectionDays,revision'
    || typeof protection.revision !== 'string' || !protection.revision.trim()
    || !Number.isInteger(protection.renewalProtectionDays)
    || protection.renewalProtectionDays < 1 || protection.renewalProtectionDays > 3660) {
    throw starterDiagnostic('inventory_renewal_protection_policy_invalid');
  }
  if (!Number.isInteger(config.subscriptionCreation?.editWindowHours)
    || config.subscriptionCreation.editWindowHours < 1 || config.subscriptionCreation.editWindowHours > 720) {
    throw starterDiagnostic('starter_subscription_creation_invalid');
  }
  if (config.policyAuthority !== undefined && config.policyAuthority !== 'repo' && config.policyAuthority !== 'database') {
    throw starterDiagnostic('starter_configuration_invalid');
  }
  assertRenewalConfig(config.renewal, config.market.locales);
  assertRetention(config.renewal.subscriptionCare);
  for (const offer of Object.values(config.subscriptionOffers)) assertSubscriptionOffer(offer, config.subscriptionEditing.catalogue.map(product => product.sku));
  assertEditorConfig(config.subscriptionEditing);
  assertPublicOrigin(config);
  assertRecoveryConfiguration(config.recovery, config.market.locales);
  assertSupportEmail(config);
  assertStarterCopy(config);
  const offer = config.offer;
  assertQuoteConfiguration(config.quote, config.subscriptionOffers.classic);
  if (typeof config.market.country !== 'string' || !/^[A-Z]{2}$/.test(config.market.country)
    || typeof config.market.currency !== 'string' || !/^[A-Z]{3}$/.test(config.market.currency)
    || typeof config.market.timezone !== 'string' || !isValidMarketTimeZone(config.market.timezone)) {
    throw starterDiagnostic('starter_market_invalid');
  }
  try { new Intl.DateTimeFormat(config.market.defaultLocale, { timeZone: config.market.timezone }); }
  catch { throw starterDiagnostic('starter_market_invalid'); }
  if (!isConfigurationId(config.id)) throw starterDiagnostic('starter_configuration_invalid');
  if (typeof config.legal.revision !== 'string' || config.legal.revision !== config.legal.revision.trim()
    || config.legal.revision.length < 1 || config.legal.revision.length > 64) throw starterDiagnostic('starter_configuration_invalid');
  if (!config.brand.name.trim() || config.features.risk !== false) throw starterDiagnostic('starter_configuration_invalid');
  assertStoreMode(config);
  for (const token of Object.values(config.theme)) {
    if (!/^#[0-9a-f]{6}$/i.test(token)) throw starterDiagnostic('starter_theme_invalid');
  }
  for (const amount of [offer.minUnits, offer.maxUnits, offer.shippingMinor,
    offer.freeShippingFromMinor, offer.subscriptionDiscountBps,
    offer.subscriptionRoundingQuantumMinor]) {
    if (!Number.isSafeInteger(amount) || amount < 0) throw starterDiagnostic('starter_offer_invalid');
  }
  if (offer.savedCartDays !== undefined && (!Number.isInteger(offer.savedCartDays)
    || offer.savedCartDays < 0 || offer.savedCartDays > 365)) throw starterDiagnostic('starter_offer_invalid');
  if (offer.maxUnits > MAX_STARTER_OFFER_UNITS) throw starterDiagnostic('starter_units_above_representation');
  if (offer.shippingMinor > 2147483647 || offer.freeShippingFromMinor > 2147483647
    || offer.subscriptionRoundingQuantumMinor < 1 || offer.minUnits < 1 || offer.maxUnits < offer.minUnits
    || offer.subscriptionDiscountBps > 10000 || offer.cadenceDays.length === 0
    || !offer.cadenceDays.includes(offer.defaultCadenceDays)
    || !Number.isSafeInteger(offer.defaultCadenceDays) || offer.defaultCadenceDays < 1 || offer.defaultCadenceDays > MAX_CADENCE_DAYS
    || offer.cadenceDays.some(day => !Number.isSafeInteger(day) || day < 1 || day > MAX_CADENCE_DAYS)) {
    throw starterDiagnostic('starter_offer_invalid');
  }
  const purchase = config.purchase;
  if (!purchase
    || (purchase.deliveryAlignment !== undefined && purchase.deliveryAlignment !== 'auto_align')
    || !Number.isSafeInteger(purchase.responseFloorMs) || purchase.responseFloorMs < 0
    || !purchase.contact.acquisitionSource.trim() || purchase.contact.acquisitionSource.length > 100
    || !['lead', 'customer', 'inactive'].includes(purchase.contact.lifecycleStage)
    || Object.values(purchase.attemptLimits).some(value => !Number.isSafeInteger(value) || value < 1)
    || purchase.attemptLimits.retentionMs < purchase.attemptLimits.windowMs
    || purchase.inputLimits.text > 200 || purchase.inputLimits.postalCode > 32
    || purchase.inputLimits.email > 160 || purchase.inputLimits.name > 80 || purchase.inputLimits.phone > 64
    || !Number.isSafeInteger(purchase.reservationMinutes) || purchase.reservationMinutes < 1
    || !Number.isSafeInteger(purchase.tax.vatRateBps) || purchase.tax.vatRateBps < 0 || purchase.tax.vatRateBps > 10000
    || !/^[a-z][a-z0-9_]*$/.test(purchase.tax.category)
    || !purchase.stock.providerRef.trim()
    || !purchase.stock.syncRunId.trim()
    || !purchase.tax.legalBasis.trim() || purchase.tax.legalBasis.trim().length > 200
    || Object.values(purchase.inputLimits).some(value => !Number.isSafeInteger(value) || value < 1)
    || !/^[a-z0-9-]+$/.test(purchase.sandbox.dunningTemplateSlug)
    || !/^[a-z0-9-]+$/.test(purchase.sandbox.recoveryTemplateSlug)
    || !/^\/[a-zA-Z0-9/_-]+$/.test(purchase.sandbox.recoveryUrlPath)
    || !Number.isFinite(Date.parse(purchase.stock.collectedAt)) || !Number.isFinite(Date.parse(purchase.stock.staleAfter))
    || Date.parse(purchase.stock.staleAfter) <= Date.parse(purchase.stock.collectedAt)) throw starterDiagnostic('starter_purchase_configuration_invalid');
  if (!config.documents || typeof config.documents.sandbox.enabled !== 'boolean'
    || !config.documents.sandbox.providerRef.trim() || !config.returns?.reasons.length
    || !config.orderControls?.holdReasons.length) throw starterDiagnostic('starter_order_controls_configuration_invalid');
  for (const choices of [config.returns.reasons, config.orderControls.holdReasons]) {
    if (new Set(choices.map(choice => choice.code)).size !== choices.length || choices.some(choice =>
      !choice.code.trim())) {
      throw starterDiagnostic('starter_order_controls_configuration_invalid');
    }
  }
  if (config.returns.reasons.length > 64 || config.returns.reasons.some(choice =>
    !/^[a-z][a-z0-9_]{1,63}$/.test(choice.code))) {
    throw starterDiagnostic('starter_order_controls_configuration_invalid');
  }
  const seen = new Set<string>();
  const slugs = new Set<string>();
  if (offer.products.length === 0) throw starterDiagnostic('starter_catalog_empty');
  for (const product of offer.products) {
    configuredSeedPhysical(product.physical, product.sku, isValidGtin);
    if (seen.has(product.sku) || slugs.has(product.slug)
      || !/^[A-Z0-9-]{1,80}$/.test(product.sku)
      || !/^[a-z0-9-]{1,80}$/.test(product.slug)
      || !Number.isSafeInteger(product.unitPrice.amountMinor)
      || product.unitPrice.amountMinor < 1 || product.unitPrice.amountMinor > 2147483647
      || product.unitPrice.currency !== config.market.currency
      || product.permittedPurchaseModes.length === 0
      || product.permittedPurchaseModes.some(mode => mode !== 'one_time' && mode !== 'subscription')
      || !product.media.startsWith('/media/')) {
      throw starterDiagnostic('starter_product_invalid');
    }
    if (!Number.isSafeInteger(purchase.stock.quantities[product.sku]) || purchase.stock.quantities[product.sku]! < 0 || purchase.stock.quantities[product.sku]! > 2147483647) {
      throw starterDiagnostic('starter_purchase_configuration_invalid');
    }
    for (const mode of product.permittedPurchaseModes) {
      const amount = estimateOffer(config, mode, [{ sku: product.sku, quantity: 1 }]).lines[0]!.unitMinor;
      if (amount < 1 || amount > 2147483647) throw starterDiagnostic('starter_product_invalid');
    }
    seen.add(product.sku);
    slugs.add(product.slug);
  }
  if (offer.independentRenewals !== undefined && typeof offer.independentRenewals !== 'boolean') throw starterDiagnostic('starter_configuration_invalid');
  if (offer.bundleSales !== undefined && typeof offer.bundleSales !== 'boolean') throw starterDiagnostic('starter_configuration_invalid');
  const cards = new Set<string>();
  for (const card of offer.bundleOffers ?? []) {
    const groups = 'groups' in card.contents ? card.contents.groups
      : card.contents.map(({ sku, quantity }) => ({ quantity, skus: [sku] }));
    const skus = groups.flatMap(group => group.skus);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(card.code) || cards.has(card.code)
      || !groups.length || groups.some(group => !group.skus.length || !Number.isSafeInteger(group.quantity) || group.quantity < 1)
      || groups.reduce((sum, group) => sum + group.quantity, 0) > offer.maxUnits
      || !card.permittedPurchaseModes.length || card.permittedPurchaseModes.some(mode => !['one_time', 'subscription'].includes(mode))
      || skus.length !== new Set(skus).size || skus.some(sku => !seen.has(sku))
      || (card.fixtureTargetMinor !== undefined && (!Number.isSafeInteger(card.fixtureTargetMinor) || card.fixtureTargetMinor < 1))) {
      throw starterDiagnostic('starter_product_invalid');
    }
    const versions = card.nativeVersions;
    if (versions !== undefined) {
      if (!Array.isArray(versions) || !versions.length || !('groups' in card.contents)
        || offer.purchaseSelectionVersion !== 2 || purchase.taxBasis === 'tax_exclusive'
        || config.features.acquisition || config.quote.acquisition.enabled
        || versions.some(code => typeof code !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(code) || cards.has(code))
        || new Set(versions).size !== versions.length) throw starterDiagnostic('starter_product_invalid');
      for (const code of versions) cards.add(code);
    }
    cards.add(card.code);
  }
  if (Object.keys(purchase.stock.quantities).some(sku => !seen.has(sku))) throw starterDiagnostic('starter_purchase_configuration_invalid');
}

function assertStoreMode(config: StoreConfig): void {
  const { mode, legacy } = storeMode(config);
  if (!legacy && config.purchase?.taxExclusive && config.purchase.taxExclusive.mode !== 'test') {
    throw configurationRefusal('purchase.taxExclusive.mode', 'The tax connection is not in test mode.', "Set `purchase.taxExclusive.mode` to 'test'.");
  }
  if (mode !== 'test_store') return;
  if (config.features.acquisition) throw configurationRefusal('features.acquisition',
    'The acquisition form is on, and a test store has no address list for it.', 'Set `features.acquisition` to false.');
  if (config.publicOrigin === undefined) return;
  // A test store never uses the insecure-origin opt-in. The complete origin rules already passed.
  try { assertPublicOrigin({ publicOrigin: config.publicOrigin }); }
  catch { throw configurationRefusal('publicOrigin', 'A test store has a non-loopback HTTP `publicOrigin`.',
    'Use HTTPS in `publicOrigin`. `allowInsecurePublicOrigin` does not apply to a test store.', 'starter_public_origin_tls_required'); }
}

/** One validator for the optional public contact; no URL or HTML is accepted. */
export function assertSupportEmail(config: Pick<StoreConfig, 'supportEmail'>): void {
  if (config.supportEmail === undefined) return;
  if (typeof config.supportEmail !== 'string' || config.supportEmail.length > 254 || /\s/.test(config.supportEmail)
    || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(config.supportEmail)) {
    throw starterDiagnostic('starter_support_email_invalid');
  }
}

/** The only origin validator. Store the URL parser's canonical origin in the input. */
export function assertPublicOrigin(config: Pick<StoreConfig, 'publicOrigin' | 'allowInsecurePublicOrigin'>): void {
  if (config.allowInsecurePublicOrigin !== undefined && typeof config.allowInsecurePublicOrigin !== 'boolean') {
    throw starterDiagnostic('starter_public_origin_flag_invalid');
  }
  if (config.publicOrigin === undefined) return;
  const value = config.publicOrigin;
  if (typeof value !== 'string' || !value || value.length > 256 || /\s/.test(value)
    || [...value].some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)) {
    throw starterDiagnostic('starter_public_origin_invalid');
  }
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw starterDiagnostic('starter_public_origin_invalid'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
    || parsed.pathname !== '/' || parsed.search || parsed.hash || value.includes('*')
    || parsed.hostname.endsWith('.')) throw starterDiagnostic('starter_public_origin_invalid');
  // Reject parser repairs (case, IDN, escaped hosts, dot paths, backslashes, empty
  // query/fragment/userinfo). Only a root slash and the default port may normalize.
  const defaultPort = parsed.protocol === 'https:' ? '443' : '80';
  const accepted = [parsed.origin, parsed.origin + '/'];
  if (!parsed.port) {
    accepted.push(`${parsed.protocol}//${parsed.hostname}:${defaultPort}`,
      `${parsed.protocol}//${parsed.hostname}:${defaultPort}/`);
  }
  if (!accepted.includes(value)) throw starterDiagnostic('starter_public_origin_not_canonical');
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol === 'http:' && !loopback && config.allowInsecurePublicOrigin !== true) {
    throw starterDiagnostic('starter_public_origin_tls_required');
  }
  config.publicOrigin = parsed.origin;
}


const defaultStarterPort = 4319;
// Entries in the starter's allowed range from https://fetch.spec.whatwg.org/#port-blocking
const fetchBlockedPorts = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export function parseStarterPort(value = String(defaultStarterPort), localFetch = false): number {
  const port = Number(value);
  if (!/^[0-9]+$/.test(value) || port < 1024 || port > 65535 || (localFetch && fetchBlockedPorts.has(port)))
    throw starterDiagnostic('starter_port_invalid');
  return port;
}

const fixtureCredentialFlags = ['--database-url', '--database-url-file', '--quote-acceptance-key-file', '--catalogue-publication-password-file'];
const hostOnlyFlags = ['--managed-cutover-file', '--public-origin', '--static-root', '--database-url-file',
  '--dev-origin', '--data-mode', '--fixture-default-state', '--allow-fixture-non-loopback', '--fixture-frame-ancestor'];
export const hostArgumentFlags = new Set([
  '--configuration', '--port', '--listen', ...fixtureCredentialFlags, ...hostOnlyFlags,
]);

export function fixtureRefusal(code: string, observed: string, cause: string, fix: string,
  recheck = 'Restart the starter host with the corrected options.') {
  return { code, observed, cause, fix, recheck };
}

export function fixtureStartupError({ code, observed, cause, fix, recheck }: ReturnType<typeof fixtureRefusal>): Error {
  return starterDiagnostic(code, new Error(`${code}\nObserved: ${observed}\nCause: ${cause}\nFix: ${fix}\nRecheck: ${recheck}`));
}

function fixtureArgumentError(...args: Parameters<typeof fixtureRefusal>): never {
  throw fixtureStartupError(fixtureRefusal(...args));
}

/** Host arguments; the owned registry supplies the absent configuration. */
export function parseHostArguments(args: readonly string[], allowHostOnlyOptions = true, mountedDatabaseTarget = false): {
  configuration: string | undefined; port: number; listen: '127.0.0.1' | '0.0.0.0'; databaseUrl?: string; quoteAcceptanceKeyFile?: string;
  databaseUrlFile?: string; staticRoot?: string; managedCutoverFile?: string;
  cataloguePublicationPasswordFile?: string; dataMode?: 'fixture'; fixtureDefaultState?: string;
  publicOrigins?: string[]; fixtureFrameAncestor?: string; devOrigin?: string;
} {
  let configuration: string | undefined;
  let databaseUrl: string | undefined;
  let databaseUrlFile: string | undefined;
  let staticRoot: string | undefined;
  let managedCutoverFile: string | undefined;
  let devOrigin: string | undefined;
  let quoteAcceptanceKeyFile: string | undefined;
  let cataloguePublicationPasswordFile: string | undefined;
  let port = defaultStarterPort;
  let listen: '127.0.0.1' | '0.0.0.0' = '127.0.0.1';
  let fixture = false;
  let fixtureDefaultState: string | undefined;
  let fixtureFrameAncestor: string | undefined;
  const publicOrigins: string[] = [];
  const seen = new Set<string>();
  const allowed = [...hostArgumentFlags].filter(flag => allowHostOnlyOptions || !hostOnlyFlags.includes(flag));
  const portError = () => fixtureArgumentError('starter_port_invalid', 'The requested listener port is unavailable for these options.',
    'The host needs a port from 1024 to 65535. Port 0 is available for a database-less loopback listener.',
    hostPortFix);
  const duplicate = () => fixtureArgumentError('starter_argument_duplicate', 'A host option was repeated.',
    'Only --public-origin can be repeated in fixture mode.', 'Supply each other option at most once.');
  for (let index = 0; index < args.length;) {
    const flag = args[index++]!;
    if (!allowed.includes(flag)) fixtureArgumentError('starter_argument_unknown', 'An unsupported host option was supplied.',
      'This command has a fixed list of host options.', `Use one of ${allowed.join(', ')}.`);
    if (seen.has(flag) && flag !== '--public-origin') duplicate();
    seen.add(flag);
    if (flag === '--allow-fixture-non-loopback') continue;
    const value = args[index++];
    if (!value || value.startsWith('--')) fixtureArgumentError('starter_argument_value_required', `${flag} has no value.`,
      'Each listed option takes a value, except --allow-fixture-non-loopback.', `Supply the value for ${flag} or remove the flag.`);
    if (flag === '--quote-acceptance-key-file') {
      quoteAcceptanceKeyFile = value;
    } else if (flag === '--catalogue-publication-password-file') {
      cataloguePublicationPasswordFile = value;
    } else if (flag === '--database-url') {
      databaseUrl = value;
    } else if (flag === '--database-url-file') databaseUrlFile = value;
    else if (flag === '--managed-cutover-file') managedCutoverFile = value;
    else if (flag === '--static-root') staticRoot = value;
    else if (flag === '--dev-origin') devOrigin = value;
    else if (flag === '--data-mode') {
      if (value !== 'fixture') fixtureArgumentError('starter_data_mode_unknown', 'The data mode is unknown.',
        'The only explicit data mode is fixture.', 'Pass --data-mode fixture, or omit --data-mode.');
      fixture = true;
    } else if (flag === '--fixture-default-state') fixtureDefaultState = value;
    else if (flag === '--fixture-frame-ancestor') fixtureFrameAncestor = value;
    else if (flag === '--public-origin') publicOrigins.push(value);
    else if (flag === '--configuration') configuration = value;
    else if (flag === '--port') {
      if (value === '0' && allowHostOnlyOptions) port = 0;
      else try { port = parseStarterPort(value); } catch { portError(); }
    }
    else {
      if (value !== '127.0.0.1' && value !== '0.0.0.0') fixtureArgumentError('starter_listen_invalid',
        'The listener address is unsupported.', 'The starter listens on loopback or the container bridge.',
        'Use --listen 127.0.0.1 or --listen 0.0.0.0.');
      listen = value;
    }
  }
  if (managedCutoverFile && (fixture || staticRoot || devOrigin || !(databaseUrlFile || databaseUrl || mountedDatabaseTarget)))
    fixtureArgumentError('starter_cutover_database_required', 'The managed launch does not target a fixed database build.',
      'A managed launch checks the packaged clients and uses a runtime database.',
      'Supply the database target and remove fixture, static root and development overrides.');
  const allowNonLoopback = seen.has('--allow-fixture-non-loopback');
  // Every future option that supplies or points to credentials belongs in this refusal.
  const credentialFlags = fixtureCredentialFlags.filter(flag => seen.has(flag));
  if (mountedDatabaseTarget) credentialFlags.push('the mounted database target');
  if (fixture && credentialFlags.length) fixtureArgumentError('starter_fixture_credentials_forbidden',
    `Fixture mode was requested with ${credentialFlags.join(', ')}.`, 'Fixture sessions use synthetic data without credentials.',
    `Remove ${credentialFlags.join(', ')} to start a fixture host, or remove --data-mode fixture and its options.`);
  if (port === 0 && (databaseUrl !== undefined || databaseUrlFile !== undefined || mountedDatabaseTarget || listen !== '127.0.0.1'))
    portError();
  if (fixture && listen !== '127.0.0.1' && !allowNonLoopback) fixtureArgumentError('starter_fixture_non_loopback_forbidden',
    'Fixture mode was requested with --listen 0.0.0.0.', 'A non-loopback listener exposes synthetic checkout to other machines.',
    'Use --listen 127.0.0.1, or pass --allow-fixture-non-loopback to expose the preview explicitly.');
  if (databaseUrl !== undefined && databaseUrlFile !== undefined) fixtureArgumentError('starter_database_url_options_conflict',
    'Both database URL options were supplied.', 'A host connects to one runtime database.', 'Use --database-url or --database-url-file.');
  if (devOrigin !== undefined) {
    const url = URL.parse(devOrigin);
    if (listen !== '127.0.0.1' || url?.origin !== devOrigin || url.protocol !== 'http:'
      || !url.port || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || Number(url.port) === port)
      fixtureArgumentError('starter_dev_origin_invalid', 'The development origin or listener is invalid.',
        'The development server and host use distinct ports on loopback.',
        'Use --listen 127.0.0.1 and --dev-origin http://127.0.0.1:<dev-port>, http://localhost:<dev-port> or http://[::1]:<dev-port>.');
  }
  if ((databaseUrl !== undefined || databaseUrlFile !== undefined || mountedDatabaseTarget) && (publicOrigins.length || fixtureFrameAncestor !== undefined)) {
    fixtureArgumentError('starter_host_origin_options_database_forbidden',
      'A database target and a preview origin or framing option were supplied.', 'Database hosts use their configured origin and forbid framing.',
      'Remove --public-origin and --fixture-frame-ancestor from the database host command.');
  }
  if (!fixture && publicOrigins.length > 1) duplicate();
  if (!fixture && (fixtureDefaultState !== undefined || allowNonLoopback || fixtureFrameAncestor !== undefined)) fixtureArgumentError('starter_fixture_option_requires_mode',
    'A fixture-only option was supplied.', 'Fixture options apply only to synthetic sessions.',
    'Pass --data-mode fixture or remove the fixture-only options.');
  if (databaseUrl !== undefined) {
    const url = URL.parse(databaseUrl);
    if (!url || url.protocol !== 'postgresql:' || url.username !== 'starter_runtime' || url.password
      || url.search || url.hash || url.pathname !== '/neutral_store') fixtureArgumentError('starter_runtime_connection_required',
      'The supplied runtime URL has an unsupported shape.', 'The starter accepts the demonstration runtime role and database.',
      'Use postgresql://starter_runtime@<host>:<port>/neutral_store or pass a private --database-url-file.');
  }
  return { configuration, port, listen, ...(managedCutoverFile ? { managedCutoverFile } : {}),
    ...(databaseUrl === undefined ? {} : { databaseUrl }), ...(quoteAcceptanceKeyFile ? { quoteAcceptanceKeyFile } : {}),
    ...(cataloguePublicationPasswordFile ? { cataloguePublicationPasswordFile } : {}), ...(fixture ? { dataMode: 'fixture' } : {}),
    ...(fixtureDefaultState === undefined ? {} : { fixtureDefaultState }), ...(publicOrigins.length ? { publicOrigins } : {}),
    ...(fixtureFrameAncestor === undefined ? {} : { fixtureFrameAncestor }),
    ...(devOrigin === undefined ? {} : { devOrigin }), ...(staticRoot === undefined ? {} : { staticRoot }), ...(databaseUrlFile === undefined ? {} : { databaseUrlFile }) };
}
