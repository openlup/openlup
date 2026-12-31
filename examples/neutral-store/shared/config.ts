import { hostPortFix, starterDiagnostic } from './refusals.ts';
import { configurationRefusal, storeMode } from './store-mode.ts';
export { storeMode };
import { isConfigurationId } from './route-table.ts';
export { isConfigurationId };
import type { CheckoutRecoveryReminderSchedule } from '@openlup/platform/commerce/contracts';
import type { RenewalStockProtectionPolicy } from '@openlup/platform/inventory/contracts';
import { MAX_CADENCE_DAYS } from '@openlup/core/subscription/limits';
import type { AdminCommerceOrderHoldRequest } from '@openlup/platform/commerce/contracts';
import { estimateOffer } from './offer-estimate.ts';
import { assertQuoteConfiguration, type QuoteConfiguration } from './quote-config.ts';
import { isValidGtin } from '@openlup/platform/catalog/read-contracts';
import { assertRetention, assertRenewalConfig, type RenewalConfig } from './renewal-config.ts';
import { assertRecoveryConfiguration, type RecoveryConfiguration } from './recovery-config.ts';
import type { SellableCatalogItem } from '@openlup/platform/catalog/read-contracts';
import { assertEditorConfig, type SubscriptionEditorConfig } from './subscription-edit.ts';

import { assertSubscriptionOffer, type SubscriptionOffers } from './subscription-offer.ts';
import { assertLocaleMarket, type Locale, type Localized, type LocaleMarket } from './locales.ts';
import { assertStarterCopy } from './locale-copy.ts';
import { configuredSeedPhysical, type SeedPhysical } from './seed-physical.ts';
export type { Locale, Localized } from './locales.ts';

/** Policy authority defaults to repository configuration unless explicitly set to `'database'`. */
export function resolvePolicyAuthority(config: Pick<StoreConfig, 'policyAuthority'>): 'repo' | 'database' {
  return config.policyAuthority ?? 'repo';
}

function sha256Hex(text: string): string {
  const k = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + k[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

function canonicalPolicyValue(value: unknown, stripTopRevision = false): unknown {
  if (Array.isArray(value)) return value.map(item => canonicalPolicyValue(item, false));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key, item]) => item !== undefined && !(stripTopRevision && key === 'revision'))
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, item]) => [key, canonicalPolicyValue(item, false)]),
    );
  }
  return value;
}

/** Deterministic content-hash revision (`starter-<sha8>`) for starter-owned policy payloads, excluding `revision`. */
export function starterPolicyRevision(value: unknown): string {
  return `starter-${sha256Hex(JSON.stringify(canonicalPolicyValue(value, true))).slice(0, 8)}`;
}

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

const INVALID_US_EIN_PREFIXES = new Set([
  '00', '07', '08', '09', '17', '18', '19', '28', '29', '49', '69', '70', '78', '79', '89', '96', '97',
]);
const TAX_ID_CHECKSUM_WEIGHTS = [6, 5, 7, 2, 3, 4, 5, 6, 7] as const;
const DEFAULT_CHECKSUM_TAX_MARKET = String.fromCharCode(80, 76);

/** Market-aware tax identifier validator (US EIN, 10-digit weighted checksum, or general printable format). */
export function isValidTaxId(value: string, country = DEFAULT_CHECKSUM_TAX_MARKET): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const market = country.trim().toUpperCase();
  if (market === 'US') {
    if (!/^\d{2}-?\d{7}$/u.test(trimmed)) return false;
    const digits = trimmed.replace(/-/gu, '');
    return !INVALID_US_EIN_PREFIXES.has(digits.slice(0, 2)) && digits.slice(2) !== '0000000';
  }
  if (market === DEFAULT_CHECKSUM_TAX_MARKET || market === 'ZZ') {
    if (!/^[\d\s-]+$/u.test(trimmed)) return false;
    const digits = trimmed.replace(/[\s-]/gu, '');
    return /^\d{10}$/u.test(digits) && digits !== '0000000000'
      && TAX_ID_CHECKSUM_WEIGHTS.reduce((sum, weight, index) => sum + weight * Number(digits[index]), 0) % 11 === Number(digits[9]);
  }
  return /^[A-Za-z0-9][A-Za-z0-9\s-]{3,31}$/u.test(trimmed) && /\d/u.test(trimmed);
}

export type PurchaseMode = 'one_time' | 'subscription';
export type CommercialProfile = 'one_time_only' | 'one_time_with_subscriptions' | 'subscription_first';

export interface BriefProviders {
  readonly payments: string;
  readonly email: string;
  readonly tax: string;
  readonly shipping: string;
}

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
  /** The database holds this store only: no demo promotion, and its marker carries this digest. `./lifecycle up --brief` sets it. */
  soleStore?: string;
  /** Requested provider names from a store brief; naming a provider never binds an adapter. */
  briefProviders?: BriefProviders;
  /** Intended initial operator address from a store brief; metadata only and never grants access. */
  intendedOperatorEmail?: string;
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
  /** Show raw answers and named limits on buyer pages, for a developer of a demo store. Off unless `true`. */
  demoDiagnostics?: boolean;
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
    commercialProfile?: CommercialProfile;
    leadingMode?: PurchaseMode;
    permittedPurchaseModes?: readonly PurchaseMode[];
    layout: 'cards' | 'list';
    products: readonly Product[];
    minUnits: number;
    maxUnits: number;
    shippingMinor: number;
    freeShippingFromMinor: number;
    /** Offline estimate for a custom inclusive subscription threshold on single-mode carts. */
    fixtureSubscriptionFreeShippingFromMinor?: number;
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

type FieldRule = readonly [valid: boolean, path: string, expected: string];
const MAX_INT32 = 2147483647;
const isWhole = (value: unknown): value is number => Number.isSafeInteger(value);
/** The entries of a list in a plain array. An empty slot is skipped, which was always accepted. */
function occupied<T>(list: readonly T[]): (readonly [index: number, value: T])[] {
  const found: (readonly [number, T])[] = [];
  list.forEach((value, index) => { found.push([index, value]); });
  return found;
}
/** Keeps a value from the configuration on one printed line. */
const quoted = (value: string) => JSON.stringify(String(value)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, char => `\\u{${char.codePointAt(0)!.toString(16)}}`);
const whole = (min: number, unit = 'number') => `a whole ${unit} from ${min} to ${Number.MAX_SAFE_INTEGER}`;
const minor = (min: number) => `a whole amount in minor units from ${min} to ${MAX_INT32}`;

/** The rules run in order and stop at the first broken one, so the rule that refuses is also the one that names the field. */
function requireFields(code: string, rules: Iterable<FieldRule>): void {
  for (const [valid, path, expected] of rules) {
    if (!valid) throw starterDiagnostic(code, undefined, { path, fix: `${path} must be ${expected}.` });
  }
}

/** Both JSON commands check the ID before the rest of the configuration, because their report carries it. */
export function assertConfigurationId(id: unknown): asserts id is string {
  requireFields('starter_configuration_invalid', [[isConfigurationId(id), 'id',
    '1 to 80 characters: groups of the characters a-z and 0-9, separated by single - characters']]);
}

function* protectionRules(protection: StoreConfig['inventory']['renewalProtection']): Generator<FieldRule> {
  const at = 'inventory.renewalProtection';
  yield [Boolean(protection) && Object.keys(protection).sort().join(',') === 'renewalProtectionDays,revision', at, 'an object with only revision and renewalProtectionDays'];
  const { revision, renewalProtectionDays: days } = protection;
  yield [typeof revision === 'string' && Boolean(revision.trim()), `${at}.revision`, 'text that is not blank'];
  yield [Number.isInteger(days) && days >= 1 && days <= 3660, `${at}.renewalProtectionDays`, 'a whole number from 1 to 3660'];
}

function* marketRules({ country, currency, timezone }: StoreConfig['market']): Generator<FieldRule> {
  yield [typeof country === 'string' && /^[A-Z]{2}$/.test(country), 'market.country', 'a country code of two letters A-Z, such as US'];
  yield [typeof currency === 'string' && /^[A-Z]{3}$/.test(currency), 'market.currency', 'a currency code of three letters A-Z, such as USD'];
  yield [typeof timezone === 'string' && isValidMarketTimeZone(timezone), 'market.timezone', 'UTC or an IANA time zone name with a slash that Node.js knows, such as America/New_York. Each part must start with a capital letter, a part of four or more capital letters only is refused, and so is a name that differs only in letter case from the name that Node.js returns for it'];
}

function* identityRules({ legal, brand, features }: StoreConfig): Generator<FieldRule> {
  yield [typeof legal.revision === 'string' && legal.revision === legal.revision.trim() && legal.revision.length >= 1 && legal.revision.length <= 64,
    'legal.revision', '1 to 64 characters without whitespace at either end'];
  yield [isWhole(legal.returnsDays) && legal.returnsDays >= 0 && legal.returnsDays <= 365,
    'legal.returnsDays', 'a whole number from 0 to 365'];
  yield [Boolean(brand.name.trim()), 'brand.name', 'text that is not blank'];
  yield [features.risk === false, 'features.risk', 'false. The starter has no risk service'];
}

function* offerAmountRules(offer: StoreConfig['offer']): Generator<FieldRule> {
  for (const [key, expected] of [
    ['minUnits', `a whole number from 1 to ${MAX_STARTER_OFFER_UNITS}`], ['maxUnits', `a whole number from 1 to ${MAX_STARTER_OFFER_UNITS}`],
    ['shippingMinor', minor(0)], ['freeShippingFromMinor', minor(0)], ['subscriptionDiscountBps', 'a whole number from 0 to 10000'],
    ['subscriptionRoundingQuantumMinor', whole(1, 'number of minor units')],
  ] as const) yield [isWhole(offer[key]) && offer[key] >= 0, `offer.${key}`, expected];
  yield [offer.savedCartDays === undefined || (isWhole(offer.savedCartDays) && offer.savedCartDays >= 0 && offer.savedCartDays <= 365),
    'offer.savedCartDays', 'a whole number from 0 to 365, or omitted'];
}

function* offerRangeRules(offer: StoreConfig['offer']): Generator<FieldRule> {
  const validDay = (day: unknown) => isWhole(day) && day >= 1 && day <= MAX_CADENCE_DAYS;
  const cadence: readonly [string, string] = ['offer.cadenceDays', `a list with only whole numbers of days from 1 to ${MAX_CADENCE_DAYS}, at least one`];
  yield [offer.shippingMinor <= MAX_INT32, 'offer.shippingMinor', minor(0)];
  yield [offer.freeShippingFromMinor <= MAX_INT32, 'offer.freeShippingFromMinor', minor(0)];
  const preview = offer.fixtureSubscriptionFreeShippingFromMinor;
  yield [preview === undefined || (isWhole(preview) && preview >= 0 && preview <= MAX_INT32),
    'offer.fixtureSubscriptionFreeShippingFromMinor', minor(0)];
  yield [offer.subscriptionRoundingQuantumMinor >= 1, 'offer.subscriptionRoundingQuantumMinor', whole(1, 'number of minor units')];
  yield [offer.minUnits >= 1, 'offer.minUnits', `a whole number from 1 to ${MAX_STARTER_OFFER_UNITS}`];
  yield [offer.minUnits <= MAX_STARTER_OFFER_UNITS, 'offer.minUnits', `a whole number from 1 to ${MAX_STARTER_OFFER_UNITS}`];
  yield [offer.maxUnits >= offer.minUnits, 'offer.maxUnits', 'at least offer.minUnits'];
  yield [offer.subscriptionDiscountBps <= 10000, 'offer.subscriptionDiscountBps', 'a whole number from 0 to 10000'];
  yield [offer.cadenceDays.some(validDay), ...cadence];
  yield [offer.cadenceDays.includes(offer.defaultCadenceDays) && validDay(offer.defaultCadenceDays), 'offer.defaultCadenceDays',
    `one of the values in offer.cadenceDays, a whole number of days from 1 to ${MAX_CADENCE_DAYS}`];
  yield [offer.cadenceDays.every(validDay), ...cadence];
}

function* purchaseRules(purchase: StoreConfig['purchase']): Generator<FieldRule> {
  yield [Boolean(purchase), 'purchase', 'present'];
  const { attemptLimits: limits, inputLimits: inputs, tax, stock, sandbox } = purchase, slug = /^[a-z0-9-]+$/;
  yield [purchase.deliveryAlignment === undefined || purchase.deliveryAlignment === 'auto_align', 'purchase.deliveryAlignment', 'auto_align, or omitted'];
  yield [isWhole(purchase.responseFloorMs) && purchase.responseFloorMs >= 0, 'purchase.responseFloorMs', whole(0, 'number of milliseconds')];
  yield [Boolean(purchase.contact.acquisitionSource.trim()) && purchase.contact.acquisitionSource.length <= 100, 'purchase.contact.acquisitionSource', 'at most 100 characters that are not all blank'];
  yield [['lead', 'customer', 'inactive'].includes(purchase.contact.lifecycleStage), 'purchase.contact.lifecycleStage', 'lead, customer or inactive'];
  for (const [key, value] of Object.entries(limits)) yield [isWhole(value) && value >= 1, `purchase.attemptLimits.${key}`, whole(1)];
  yield [!(limits.retentionMs < limits.windowMs), 'purchase.attemptLimits.retentionMs', 'at least purchase.attemptLimits.windowMs'];
  const inputMaximums = { text: 200, postalCode: 32, email: 160, name: 80, phone: 64 } as const;
  for (const key of ['text', 'postalCode', 'email', 'name', 'phone'] as const) {
    yield [!(inputs[key] > inputMaximums[key]), `purchase.inputLimits.${key}`, `a whole number from 1 to ${inputMaximums[key]}`];
  }
  yield [isWhole(purchase.reservationMinutes) && purchase.reservationMinutes >= 1, 'purchase.reservationMinutes', whole(1)];
  yield [isWhole(tax.vatRateBps) && tax.vatRateBps >= 0 && tax.vatRateBps <= 10000, 'purchase.tax.vatRateBps', 'a whole number from 0 to 10000'];
  yield [/^[a-z][a-z0-9_]*$/.test(tax.category), 'purchase.tax.category', 'characters from a-z, 0-9 and _, starting with a-z'];
  yield [Boolean(stock.providerRef.trim()), 'purchase.stock.providerRef', 'a reference that is not blank'];
  yield [Boolean(stock.syncRunId.trim()), 'purchase.stock.syncRunId', 'a reference that is not blank'];
  yield [Boolean(tax.legalBasis.trim()) && tax.legalBasis.trim().length <= 200, 'purchase.tax.legalBasis', '1 to 200 characters, not counting whitespace at either end'];
  for (const [key, value] of Object.entries(inputs)) {
    yield [isWhole(value) && value >= 1, `purchase.inputLimits.${key}`, Object.hasOwn(inputMaximums, key)
      ? `a whole number from 1 to ${inputMaximums[key as keyof typeof inputMaximums]}` : whole(1)];
  }
  yield [slug.test(sandbox.dunningTemplateSlug), 'purchase.sandbox.dunningTemplateSlug', 'one or more of the characters a-z, 0-9 and -'];
  yield [slug.test(sandbox.recoveryTemplateSlug), 'purchase.sandbox.recoveryTemplateSlug', 'one or more of the characters a-z, 0-9 and -'];
  yield [/^\/[a-zA-Z0-9/_-]+$/.test(sandbox.recoveryUrlPath), 'purchase.sandbox.recoveryUrlPath', 'a / followed by one or more of the characters a-z, A-Z, 0-9, -, _ and /, such as /recovery'];
  yield [Number.isFinite(Date.parse(stock.collectedAt)), 'purchase.stock.collectedAt', 'a date that Node.js can read, with or without a time, such as 2030-01-31T12:00:00.000Z'];
  yield [Number.isFinite(Date.parse(stock.staleAfter)), 'purchase.stock.staleAfter', 'a date that Node.js can read, with or without a time, such as 2030-01-31T12:00:00.000Z'];
  yield [Date.parse(stock.staleAfter) > Date.parse(stock.collectedAt), 'purchase.stock.staleAfter', 'later than purchase.stock.collectedAt'];
}

const purchaseModes = 'a list with one_time, subscription or both';

function* productRules(config: StoreConfig, at: string, product: StoreConfig['offer']['products'][number],
  seen: ReadonlySet<string>, slugs: ReadonlySet<string>): Generator<FieldRule> {
  const { sku, slug, unitPrice, permittedPurchaseModes: modes } = product;
  yield [!seen.has(sku), `${at}.sku`, 'a SKU that no earlier product uses'];
  yield [!slugs.has(slug), `${at}.slug`, 'a slug that no earlier product uses'];
  yield [/^[A-Z0-9-]{1,80}$/.test(sku), `${at}.sku`, '1 to 80 of the characters A-Z, 0-9 and -'];
  yield [/^[a-z0-9-]{1,80}$/.test(slug), `${at}.slug`, '1 to 80 of the characters a-z, 0-9 and -'];
  yield [isWhole(unitPrice.amountMinor) && unitPrice.amountMinor >= 1 && unitPrice.amountMinor <= MAX_INT32, `${at}.unitPrice.amountMinor`, minor(1)];
  yield [unitPrice.currency === config.market.currency, `${at}.unitPrice.currency`, `${config.market.currency}, the value of market.currency`];
  yield [modes.length > 0 && !modes.some(mode => mode !== 'one_time' && mode !== 'subscription'), `${at}.permittedPurchaseModes`, purchaseModes];
  yield [product.media.startsWith('/media/'), `${at}.media`, 'a path that starts with /media/'];
}

function* bundleRules(config: StoreConfig, at: string, card: NonNullable<StoreConfig['offer']['bundleOffers']>[number],
  seen: ReadonlySet<string>, cards: ReadonlySet<string>): Generator<FieldRule> {
  const { offer } = config, grouped = 'groups' in card.contents, contents = grouped ? `${at}.contents.groups` : `${at}.contents`;
  const groups = 'groups' in card.contents ? card.contents.groups
    : card.contents.map(({ sku, quantity }) => ({ quantity, skus: [sku] }));
  const skus = occupied(groups).flatMap(([index, group]) => occupied(group.skus).map(([place, sku]) =>
    ({ sku, path: `${contents}[${index}].${grouped ? `skus[${place}]` : 'sku'}` })));
  yield [/^[A-Za-z0-9._:-]{1,128}$/.test(card.code), `${at}.code`, '1 to 128 of the characters a-z, A-Z, 0-9, ., _, : and -'];
  yield [!cards.has(card.code), `${at}.code`, 'a code that no earlier offer or version uses'];
  yield [groups.length > 0, contents, 'a list with at least one entry'];
  yield* occupied(groups).flatMap(([index, group]): FieldRule[] => [
    [group.skus.length > 0, `${contents}[${index}].skus`, 'a list with at least one SKU'],
    [isWhole(group.quantity) && group.quantity >= 1, `${contents}[${index}].quantity`, whole(1)],
  ]);
  yield [!(groups.reduce((sum, group) => sum + group.quantity, 0) > offer.maxUnits), contents, `entries with a total quantity up to ${offer.maxUnits}, the value of offer.maxUnits`];
  yield [card.permittedPurchaseModes.length > 0 && !card.permittedPurchaseModes.some(mode => !['one_time', 'subscription'].includes(mode)),
    `${at}.permittedPurchaseModes`, purchaseModes];
  const named = new Set<string>();
  for (const { sku, path } of skus) {
    yield [!named.has(sku), path, 'a SKU that no earlier entry of this bundle names'];
    yield [seen.has(sku), path, `a SKU from offer.products. ${quoted(sku)} is not one of them`];
    named.add(sku);
  }
  yield [card.fixtureTargetMinor === undefined || (isWhole(card.fixtureTargetMinor) && card.fixtureTargetMinor >= 1), `${at}.fixtureTargetMinor`,
    `${whole(1, 'amount in minor units')}, or omitted`];
  const versions = card.nativeVersions;
  if (versions === undefined) return;
  const withVersions = ` because ${at}.nativeVersions is set`;
  yield [Array.isArray(versions) && versions.length > 0, `${at}.nativeVersions`, 'a list with at least one version code, or omitted'];
  yield [grouped, `${at}.contents`, `an object with groups${withVersions}`];
  yield [offer.purchaseSelectionVersion === 2, 'offer.purchaseSelectionVersion', `2${withVersions}`];
  yield [config.purchase.taxBasis !== 'tax_exclusive', 'purchase.taxBasis', `tax_inclusive or omitted${withVersions}`];
  yield [!config.features.acquisition, 'features.acquisition', `false${withVersions}`];
  yield [!config.quote.acquisition.enabled, 'quote.acquisition.enabled', `false${withVersions}`];
  yield* occupied(versions).flatMap(([index, code]): FieldRule[] => [
    [typeof code === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(code), `${at}.nativeVersions[${index}]`, '1 to 120 of the characters a-z, A-Z, 0-9, ., _, : and -'],
    [!cards.has(code), `${at}.nativeVersions[${index}]`, 'a code that no earlier offer or version uses'],
    [versions.indexOf(code) === index, `${at}.nativeVersions[${index}]`, 'a version code that this list has not named yet'],
  ]);
  // An empty slot counts as a missing code in this check, as before.
  yield [new Set(versions).size === versions.length, `${at}.nativeVersions`, 'version codes without duplicates and without more than one empty slot'];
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
  requireFields('inventory_renewal_protection_policy_invalid', protectionRules(protection));
  const editWindowHours = config.subscriptionCreation?.editWindowHours;
  requireFields('starter_subscription_creation_invalid', [[Number.isInteger(editWindowHours) && editWindowHours >= 1 && editWindowHours <= 720,
    'subscriptionCreation.editWindowHours', 'a whole number from 1 to 720']]);
  requireFields('starter_configuration_invalid', [[config.policyAuthority === undefined || config.policyAuthority === 'repo' || config.policyAuthority === 'database',
    'policyAuthority', 'repo or database, or omitted']]);
  requireFields('starter_configuration_invalid', [['undefined', 'boolean'].includes(typeof config.demoDiagnostics) ? [true, 'demoDiagnostics', 'true or false, or omitted'] : [false, 'demoDiagnostics', 'true or false, or omitted'],
    [config.soleStore === undefined || /^[a-f0-9]{16}$/u.test(config.soleStore), 'soleStore', '16 hexadecimal digits, or omitted'],
    [config.intendedOperatorEmail === undefined || (typeof config.intendedOperatorEmail === 'string' && config.intendedOperatorEmail.length <= 254
      && !/\s/u.test(config.intendedOperatorEmail) && /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/u.test(config.intendedOperatorEmail)),
    'intendedOperatorEmail', 'a plain e-mail address, or omitted'],
    ...(config.briefProviders === undefined ? [] : (['payments', 'email', 'tax', 'shipping'] as const).map((slot): FieldRule => [
      typeof config.briefProviders?.[slot] === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(config.briefProviders[slot]),
      `briefProviders.${slot}`, 'a lower-case provider name',
    ]))]);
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
  requireFields('starter_market_invalid', marketRules(config.market));
  try { new Intl.DateTimeFormat(config.market.defaultLocale, { timeZone: config.market.timezone }); }
  catch { requireFields('starter_market_invalid', [[false, 'market.defaultLocale', 'a locale that this Node.js supports, such as en']]); }
  assertConfigurationId(config.id);
  requireFields('starter_configuration_invalid', identityRules(config));
  assertStoreMode(config);
  requireFields('starter_theme_invalid', Object.entries(config.theme).map(([name, token]): FieldRule =>
    [/^#[0-9a-f]{6}$/i.test(token), `theme.${name}`, '# followed by six of the characters 0-9, a-f and A-F, such as #1a2b3c']));
  requireFields('starter_offer_invalid', offerAmountRules(offer));
  requireFields('starter_units_above_representation', [[offer.maxUnits <= MAX_STARTER_OFFER_UNITS, 'offer.maxUnits', `a whole number from 1 to ${MAX_STARTER_OFFER_UNITS}`]]);
  requireFields('starter_offer_invalid', offerRangeRules(offer));
  const purchase = config.purchase;
  requireFields('starter_purchase_configuration_invalid', purchaseRules(purchase));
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
  requireFields('starter_catalog_empty', [[offer.products.length > 0, 'offer.products', 'a list with at least one product']]);
  for (const [index, product] of offer.products.entries()) {
    const at = `offer.products[${index}]`;
    configuredSeedPhysical(product.physical, product.sku, isValidGtin);
    requireFields('starter_product_invalid', productRules(config, at, product, seen, slugs));
    const quantity = purchase.stock.quantities[product.sku];
    requireFields('starter_purchase_configuration_invalid', [[isWhole(quantity) && quantity >= 0 && quantity <= MAX_INT32,
      `purchase.stock.quantities.${product.sku}`, `a whole number from 0 to ${MAX_INT32}`]]);
    for (const mode of product.permittedPurchaseModes) {
      const amount = estimateOffer(config, mode, [{ sku: product.sku, quantity: 1 }]).lines[0]!.unitMinor;
      if (amount < 1 || amount > MAX_INT32) throw starterDiagnostic('starter_product_invalid', undefined, { path: `${at}.unitPrice.amountMinor`,
        fix: `The price of ${product.sku} must be ${minor(1)} after offer.subscriptionDiscountBps and offer.subscriptionRoundingQuantumMinor. It is ${amount}.` });
    }
    seen.add(product.sku);
    slugs.add(product.slug);
  }
  const { independentRenewals, bundleSales, commercialProfile, leadingMode, permittedPurchaseModes: offerModes } = offer;
  requireFields('starter_configuration_invalid', [
    [independentRenewals === undefined || typeof independentRenewals === 'boolean', 'offer.independentRenewals', 'true or false, or omitted'],
    [bundleSales === undefined || typeof bundleSales === 'boolean', 'offer.bundleSales', 'true or false, or omitted'],
    [commercialProfile === undefined || ['one_time_only', 'one_time_with_subscriptions', 'subscription_first'].includes(commercialProfile),
      'offer.commercialProfile', 'one_time_only, one_time_with_subscriptions, subscription_first, or omitted'],
    [leadingMode === undefined || leadingMode === 'one_time' || leadingMode === 'subscription',
      'offer.leadingMode', 'one_time or subscription, or omitted'],
    [offerModes === undefined || (Array.isArray(offerModes) && offerModes.length > 0
      && offerModes.every(mode => mode === 'one_time' || mode === 'subscription')
      && new Set(offerModes).size === offerModes.length),
    'offer.permittedPurchaseModes', 'a distinct non-empty list of one_time and/or subscription, or omitted'],
  ]);
  const cards = new Set<string>();
  for (const [index, card] of (offer.bundleOffers ?? []).entries()) {
    requireFields('starter_product_invalid', bundleRules(config, `offer.bundleOffers[${index}]`, card, seen, cards));
    for (const code of card.nativeVersions ?? []) cards.add(code);
    cards.add(card.code);
  }
  requireFields('starter_purchase_configuration_invalid', Object.keys(purchase.stock.quantities).map((sku): FieldRule =>
    [seen.has(sku), 'purchase.stock.quantities', `an object with only the SKUs from offer.products as its keys. ${quoted(sku)} is not one of them`]));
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
const hostOnlyFlags = ['--managed-cutover-file', '--trusted-proxy', '--public-origin', '--static-root', '--database-url-file',
  '--dev-origin', '--data-mode', '--fixture-default-state', '--allow-fixture-non-loopback', '--fixture-frame-ancestor', '--worker'];
const switchFlags = ['--allow-fixture-non-loopback', '--worker'];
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
  publicOrigins?: string[]; fixtureFrameAncestor?: string; devOrigin?: string; trustedProxy?: string; worker?: true;
} {
  let configuration: string | undefined;
  let databaseUrl: string | undefined;
  let databaseUrlFile: string | undefined;
  let staticRoot: string | undefined;
  let managedCutoverFile: string | undefined;
  let devOrigin: string | undefined;
  let trustedProxy: string | undefined;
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
    if (switchFlags.includes(flag)) continue;
    const value = args[index++];
    if (!value || value.startsWith('--')) fixtureArgumentError('starter_argument_value_required', `${flag} has no value.`,
      `Each listed option takes a value, except ${switchFlags.join(' and ')}.`, `Supply the value for ${flag} or remove the flag.`);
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
    else if (flag === '--trusted-proxy') trustedProxy = value;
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
  if (trustedProxy !== undefined && databaseUrl === undefined && databaseUrlFile === undefined && !mountedDatabaseTarget)
    fixtureArgumentError('starter_trusted_proxy_invalid', 'A trusted proxy was named for a host without a database.',
      'The option counts the attempts of real buyers, which a database host keeps.', 'Supply the database target, or remove --trusted-proxy.');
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
  return { configuration, port, listen, ...(seen.has('--worker') ? { worker: true as const } : {}), ...(managedCutoverFile ? { managedCutoverFile } : {}),
    ...(databaseUrl === undefined ? {} : { databaseUrl }), ...(quoteAcceptanceKeyFile ? { quoteAcceptanceKeyFile } : {}),
    ...(cataloguePublicationPasswordFile ? { cataloguePublicationPasswordFile } : {}), ...(fixture ? { dataMode: 'fixture' } : {}),
    ...(fixtureDefaultState === undefined ? {} : { fixtureDefaultState }), ...(publicOrigins.length ? { publicOrigins } : {}),
    ...(fixtureFrameAncestor === undefined ? {} : { fixtureFrameAncestor }),
    ...(devOrigin === undefined ? {} : { devOrigin }), ...(trustedProxy === undefined ? {} : { trustedProxy }), ...(staticRoot === undefined ? {} : { staticRoot }), ...(databaseUrlFile === undefined ? {} : { databaseUrlFile }) };
}
