import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { canonicalCatalogDraftJson, type CheckoutBundleExpansion } from '@openlup/platform/catalog';
import {
  bindCommerceMoneyLimitsV2Reader,
  createDbBackedCommerceQuotePortV2,
  type CommerceQuoteV2Request,
  type DbBackedCommerceQuotePortV2Deps,
  type QuoteOwnerContext,
} from '@openlup/platform/commerce/server';
import {
  createPostgresDestinationPortV2,
  destinationV2Capabilities,
  type DestinationContextV2,
} from '@openlup/platform/commerce/server/destinations';
import type { CreateExclusiveQuoteResponse, NativeCheckoutQuery } from '@openlup/platform/commerce/server/native-checkout';
import type { PgQueryExecutor } from '@openlup/platform/data';
import type { PersonalDataContributorRegistry } from '@openlup/platform/identity';
import { COMMERCE_CONTRACT_VERSION, planCommerceQuoteMoneyV2, type QuoteShippingPromotionResult, type CommerceQuoteV2, type PlanCommerceQuoteMoneyV2Input } from '@openlup/platform/pricing';
import { parseShippingTerms, type ShippingTerms } from '@openlup/platform/shipping';
import { assertGovernedSubscriptionOffer } from '@openlup/platform/subscriptions';
import type { RenewalDynamicTaxPort, RenewalDynamicTaxResult } from '@openlup/platform/subscriptions/contracts';

import type { PaymentAdapter } from '@openlup/platform/payments/contracts';
import { stripePaymentCapabilities } from '@openlup/platform/payments/stripe';

export const referenceCardProvider = stripePaymentCapabilities.providerKind;
export const offlineCardProvider = 'card_gateway';
export { stripePaymentCapabilities };

export function mixedPaymentScope(config: StoreConfig) {
  const cfg = config.purchase.taxExclusive;
  if (config.purchase.taxBasis !== 'tax_exclusive' || config.market.country !== 'US' || config.market.currency !== 'USD'
    || cfg?.mode !== 'test' || cfg.channelKey !== referenceCardProvider || cfg.providerKey !== cfg.channelKey
    || !cfg.installationRef?.trim() || !cfg.paymentAccountRef?.trim()) return undefined;
  return { installationRef: cfg.installationRef, channelKey: cfg.channelKey, methodKey: 'card', providerKey: cfg.providerKey,
    accountRef: cfg.paymentAccountRef, mode: cfg.mode, currency: config.market.currency } as const;
}

/** Local checkout declarations only. Both card paths still require a matching test adapter. */
export function declaredMixedChannel(config: StoreConfig) {
  const cfg = config.purchase.taxExclusive;
  if (cfg?.mode === 'test' && cfg.channelKey === offlineCardProvider && cfg.providerKey === cfg.channelKey) return cfg.channelKey;
  return mixedPaymentScope(config)?.channelKey;
}

export function matchesMixedConfiguration(context: Record<string, unknown>, config: StoreConfig): boolean {
  const scope = mixedPaymentScope(config);
  return !!scope && context.paymentChannel === scope.channelKey && !!context.paymentScope
    && canonicalCatalogDraftJson(scope) === canonicalCatalogDraftJson(context.paymentScope);
}

export function matchesMixedPaymentScope(context: Record<string, unknown>, config: StoreConfig, adapter?: PaymentAdapter): boolean {
  return matchesMixedConfiguration(context, config) && adapter?.capabilities.providerKind === referenceCardProvider
    && adapter.accountScope?.mode === 'test' && adapter.accountScope.accountRef === config.purchase.taxExclusive?.paymentAccountRef
    && adapter.capabilities.supportedCurrencies.includes(config.market.currency)
    && adapter.capabilities.unattended === 'supported' && adapter.capabilities.readback === 'supported';
}

export class ExclusiveQuoteRefusal extends Error {
  declare readonly field: string;
  declare readonly evaluationKey: string;
  constructor(code: string, field: string, evaluationKey: string) {
    super(code);
    Object.defineProperties(this, { field: { value: field }, evaluationKey: { value: evaluationKey } });
  }
}

export type ExclusiveQuoteSnapshot = CreateExclusiveQuoteResponse & {
  quote: CreateExclusiveQuoteResponse['quote'] & {
    context: NonNullable<CreateExclusiveQuoteResponse['quote']['context']>;
  };
};
import { localRateTable, type TaxCalculationPortV1, type TaxCalculationTransactionLane, type TaxCoverageRevision } from '@openlup/platform/tax';
import {
  taxCommitRequestV1Schema,
  taxReverseRequestV1Schema,
  type TaxCommitRequestV1,
  type TaxQuoteRequestV1,
  type TaxQuoteResultV1,
  type TaxReverseRequestV1,
  type TaxScopeV1,
} from '@openlup/platform/tax/contracts';
import type { StarterExclusiveTaxConfig, StoreConfig } from '../shared/config.ts';
import type { Cart, PurchaseSelection } from '../shared/offer.ts';
import { neverFreeFromMinor, reachesNeverFree } from '../shared/offer-estimate.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';

export const SUBDIVISION_CODE_PATTERN = /^[A-Z0-9-]{1,16}$/;

const sha256 = (value: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(value), 'utf8').digest('hex');

/** Deterministic UUIDv5-shaped identifier derived from namespace and key. */
export function deterministicUuid(namespace: string, key: string): string {
  const bytes = createHash('sha256').update(`${namespace}:${key}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** Validate subdivisionCode: required for US destinations, optional otherwise. */
export function validateSubdivisionCode(country: string, value: unknown): { ok: true; value?: string } | { ok: false } {
  if (value === undefined || value === null || value === '') {
    return country === 'US' ? { ok: false } : { ok: true };
  }
  if (typeof value !== 'string') return { ok: false };
  const normalized = value.trim().toUpperCase();
  if (!SUBDIVISION_CODE_PATTERN.test(normalized)) return { ok: false };
  return { ok: true, value: normalized };
}

/** Normalize a US subdivision code (`NY` or `US-NY`) into `{ state, jurisdiction }`. */
export function normalizeUsSubdivision(subdivisionCode: string): { state: string; jurisdiction: string } {
  const clean = subdivisionCode.trim().toUpperCase();
  const state = clean.startsWith('US-') ? clean.slice(3) : clean;
  return { state, jurisdiction: `US-${state}` };
}

/**
 * Provision or read a linked guest-quote owner row in `public.clients` (`principal_id IS NOT NULL`)
 * so `commerce_snapshot_destination_v2` and `tax_calculation_begin_v1` can persist quote evidence
 * for unauthenticated shoppers without mutating or pre-linking the shopper's real contact row.
 */
export async function ensureGuestQuoteOwner(
  db: NativeCheckoutQuery,
  installationRef: string,
): Promise<{ clientId: string; principalRef: string }> {
  const principalRef = deterministicUuid('starter-guest-quote-principal', installationRef);
  const tag = createHash('sha256').update(installationRef, 'utf8').digest('hex').slice(0, 24);
  const email = `guest-quote+${tag}@guest.invalid`;
  const existing = (await db.query(
    'SELECT id, principal_id FROM public.clients WHERE principal_id = $1::uuid ORDER BY id LIMIT 1',
    [principalRef],
  )).rows[0];
  if (existing && typeof existing.id === 'string') {
    return { clientId: existing.id, principalRef };
  }
  const inserted = (await db.query(
    `INSERT INTO public.clients (email, principal_id, acquisition_source, lifecycle_stage)
     VALUES ($1, $2::uuid, 'guest-quote', 'lead')
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [email, principalRef],
  )).rows[0];
  if (inserted && typeof inserted.id === 'string') {
    return { clientId: inserted.id, principalRef };
  }
  const fallback = (await db.query(
    'SELECT id FROM public.clients WHERE principal_id = $1::uuid ORDER BY id LIMIT 1',
    [principalRef],
  )).rows[0];
  if (!fallback || typeof fallback.id !== 'string') {
    throw new Error('starter_quote_unavailable');
  }
  return { clientId: fallback.id, principalRef };
}

/** Read the latest installed tax coverage revision through the runtime-granted SQL reader. */
export async function readInstalledTaxCoverage(
  db: NativeCheckoutQuery,
  installationRef: string,
  accountRef: string,
): Promise<TaxCoverageRevision | null> {
  const { rows } = await db.query(
    `SELECT installation_ref AS "installationRef", account_ref AS "accountRef",
       revision, sequence_no AS "sequenceNo", previous_revision AS "previousRevision", coverage,
       coverage_digest AS "coverageDigest", actor_ref AS "actorRef",
       to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "recordedAt"
     FROM public.tax_coverage_read_v1($1::text,$2::text)
     ORDER BY sequence_no DESC LIMIT 1`,
    [installationRef, accountRef],
  );
  return (rows[0] as unknown as TaxCoverageRevision | undefined) ?? null;
}

const US_STATE_LABELS: Readonly<Record<string, string>> = {
  NY: 'New York',
  CA: 'California',
  OR: 'Oregon',
  DE: 'Delaware',
  NH: 'New Hampshire',
  MT: 'Montana',
  AK: 'Alaska',
};

/** True only when the store explicitly configures the built-in US local test tax table. */
export function usesExplicitLocalTestTaxTable(config: StoreConfig): boolean {
  return config.purchase.taxBasis === 'tax_exclusive'
    && Boolean(config.purchase.taxExclusive)
    && config.briefProviders?.tax === 'local-test-table';
}

/** Build a qualified market pack for US tax-exclusive quoting (NY + CA sales tax, no retail delivery fees). */
export function buildUsTaxMarketPack(config: StoreConfig) {
  const cfg = config.purchase.taxExclusive;
  if (!cfg) throw new Error('starter_exclusive_tax_config_required');
  const states = cfg.registeredSubdivisions.map(code => normalizeUsSubdivision(code));
  const subdivisions: Record<string, string> = {};
  for (const { state, jurisdiction } of states) {
    subdivisions[state] = state;
    subdivisions[jurisdiction] = state;
  }
  const originSubdivision = normalizeUsSubdivision(cfg.origin.subdivisionCode);
  subdivisions[originSubdivision.state] = originSubdivision.state;
  subdivisions[originSubdivision.jurisdiction] = originSubdivision.state;
  return {
    scope: {
      adapter: 'stripeTax' as const,
      adapterVersion: '1' as const,
      accountRef: cfg.accountRef,
      mode: cfg.mode,
    },
    market: cfg.market,
    currency: config.market.currency,
    policyRevision: cfg.policyRevision,
    classMapRevision: cfg.classMapRevision,
    taxCodes: {
      [cfg.defaultTaxClassKey]: 'txcd_99999999',
      [cfg.shippingTaxClassKey]: 'txcd_92010001',
    },
    origins: {
      [cfg.shipFromRef]: {
        line1: cfg.origin.line1,
        ...(cfg.origin.line2 ? { line2: cfg.origin.line2 } : {}),
        city: cfg.origin.city,
        postalCode: cfg.origin.postalCode,
        countryCode: cfg.origin.countryCode,
        subdivisionCode: cfg.origin.subdivisionCode,
      },
    },
    subdivisions: { US: subdivisions },
    delivery: [{
      carrierRef: cfg.carrierRef,
      serviceRef: cfg.serviceRef,
      separatelyStated: true,
      taxClass: cfg.shippingTaxClassKey,
      costIndependent: true,
      zeroAmount: true,
    }],
    jurisdictions: states.map(({ state, jurisdiction }) => ({
      jurisdiction,
      taxKind: 'sales_tax',
      level: 'state' as const,
      sourcing: 'destination' as const,
      provider: {
        country: 'US',
        state,
        level: 'state',
        display_name: US_STATE_LABELS[state] ?? state,
      },
      taxType: 'sales_tax',
    })),
    registrations: states.map(({ state, jurisdiction }) => ({
      jurisdiction,
      taxKind: 'sales_tax',
      country: 'US',
      state,
      type: 'state_sales_tax' as const,
      complete: true,
    })),
    fees: [],
  };
}

/** Deterministic offline/CI tax calculation and transaction transport for US NY (8.88%) and CA (7.25%) sales tax. */
export function createDeterministicUsTaxClient(
  scope: { accountRef: string; mode: 'test' | 'live' },
  ratesBps: Readonly<Record<string, number>> = { NY: 888, CA: 725 },
  now: () => Date = () => new Date(),
) {
  let sequence = 0;
  let commitCount = 0;
  let reversalCount = 0;
  type CalcLine = {
    id: string; object: string; calculation: string; livemode: boolean;
    reference: string; amount: number; quantity: number; tax_code: string;
    tax_behavior: 'exclusive'; metadata: Record<string, string>;
    amount_tax: number; tax_breakdown: ReturnType<typeof makeDetail>[];
  };
  type CalcShipping = { amount: number; tax_code: string; tax_behavior: 'exclusive'; amount_tax: number; tax_breakdown: ReturnType<typeof makeDetail>[] } | null;
  type CalcRecord = {
    id: string; object: string; livemode: boolean; currency: string; tax_date: number;
    customer_details: unknown; ship_from_details: unknown; expires_at: number;
    shipping_cost: CalcShipping; tax_amount_inclusive: number; tax_amount_exclusive: number;
    amount_total: number; tax_breakdown: unknown[];
    line_items: { object: string; url: string; data: CalcLine[]; has_more: boolean };
  };
  type TxLine = {
    id: string; object: string; type: 'transaction' | 'reversal'; livemode: boolean;
    reference: string; amount: number; amount_tax: number; quantity: number;
    tax_code: string; tax_behavior: 'exclusive';
    reversal: null | { original_line_item: string };
  };
  type TxRecord = {
    id: string; object: string; type: 'transaction' | 'reversal'; livemode: boolean;
    reference: string; metadata: Record<string, string>; currency: string;
    created: number; posted_at: number; tax_date: number;
    reversal: null | { original_transaction: string };
    shipping_cost: { amount: number; amount_tax: number; tax_code: string; tax_behavior: 'exclusive' } | null;
    line_items: { object: string; url: string; data: TxLine[]; has_more: boolean };
  };
  const calculations = new Map<string, CalcRecord>();
  const receipts = new Map<string, TxRecord>();
  const references = new Map<string, string>();
  const registeredFrom = Math.floor(Date.parse('2020-01-01T00:00:00.000Z') / 1000);
  const livemode = scope.mode === 'live';

  function rateFor(state: string | undefined): { bps: number; percent: string; displayName: string } {
    const code = (state ?? '').toUpperCase();
    const bps = Object.hasOwn(ratesBps, code) ? ratesBps[code]! : 0;
    return {
      bps,
      percent: (bps / 100).toFixed(4),
      displayName: US_STATE_LABELS[code] ?? code,
    };
  }

  function makeDetail(amount: number, basis: number, state: string, percent: string, displayName: string) {
    return {
      amount,
      taxable_amount: basis,
      jurisdiction: { country: 'US', state, level: 'state', display_name: displayName },
      sourcing: 'destination',
      tax_rate_details: { tax_type: 'sales_tax', percentage_decimal: percent },
      taxability_reason: 'standard_rated',
    };
  }

  function makeHeader(row: ReturnType<typeof makeDetail>) {
    return {
      amount: row.amount,
      taxable_amount: row.taxable_amount,
      taxability_reason: row.taxability_reason,
      inclusive: false,
      tax_rate_details: {
        country: row.jurisdiction.country,
        state: row.jurisdiction.state,
        percentage_decimal: row.tax_rate_details.percentage_decimal,
        flat_amount: null,
        rate_type: 'percentage',
        tax_type: row.tax_rate_details.tax_type,
      },
    };
  }

  return {
    scope: Object.freeze({ accountRef: scope.accountRef, mode: scope.mode }),
    stats: () => ({ commits: commitCount, reversals: reversalCount }),
    findTransactionIdByReference: (reference: string) => references.get(reference),
    calculations: {
      async create(params: {
        currency: string;
        tax_date: number;
        customer_details: { address: { state?: string; country: string; line1: string; line2?: string; city: string; postal_code: string }; address_source: 'shipping' };
        ship_from_details: { address: { state?: string; country: string; line1: string; line2?: string; city: string; postal_code: string } };
        shipping_cost?: { amount: number; tax_code: string; tax_behavior: 'exclusive' };
        line_items: Array<{ reference: string; amount: number; quantity: number; tax_code: string; tax_behavior: 'exclusive'; metadata: Record<string, string> }>;
      }) {
        const idx = sequence++;
        const id = `taxcalc_det_${idx}`;
        const state = params.customer_details.address.state ?? 'NY';
        const { bps, percent, displayName } = rateFor(state);
        const calcTax = (basis: number) => Math.round((basis * bps) / 10_000);
        const lines: CalcLine[] = params.line_items.map((line, pos) => {
          const taxAmount = calcTax(line.amount);
          const breakdown = [makeDetail(taxAmount, line.amount, state, percent, displayName)];
          return {
            ...line,
            id: `taxli_det_${idx}_${pos}`,
            object: 'tax.calculation_line_item',
            calculation: id,
            livemode,
            amount_tax: taxAmount,
            tax_breakdown: breakdown,
          };
        });
        const shipping: CalcShipping = params.shipping_cost
          ? (() => {
            const taxAmount = calcTax(params.shipping_cost.amount);
            const breakdown = [makeDetail(taxAmount, params.shipping_cost.amount, state, percent, displayName)];
            return { ...params.shipping_cost, amount_tax: taxAmount, tax_breakdown: breakdown };
          })()
          : null;
        const headers = [
          ...lines.flatMap(line => line.tax_breakdown),
          ...(shipping ? shipping.tax_breakdown : []),
        ].map(makeHeader);
        const totalTax = headers.reduce((sum, row) => sum + row.amount, 0);
        const subtotal = params.line_items.reduce((sum, line) => sum + line.amount, 0);
        const shippingMinor = shipping?.amount ?? 0;
        const result: CalcRecord = {
          id,
          object: 'tax.calculation',
          livemode,
          currency: params.currency,
          tax_date: params.tax_date,
          customer_details: structuredClone(params.customer_details),
          ship_from_details: structuredClone(params.ship_from_details),
          expires_at: params.tax_date + 3600,
          shipping_cost: shipping,
          tax_amount_inclusive: 0,
          tax_amount_exclusive: totalTax,
          amount_total: subtotal + shippingMinor + totalTax,
          tax_breakdown: headers,
          line_items: {
            object: 'list',
            url: `/v1/tax/calculations/${id}/line_items`,
            data: lines,
            has_more: false,
          },
        };
        calculations.set(id, result);
        return result;
      },
      async retrieve(id: string) {
        return calculations.get(id);
      },
      async listLineItems() {
        throw new Error('Unexpected line items pagination in deterministic client');
      },
    },
    registrations: {
      async list() {
        return {
          object: 'list',
          url: '/v1/tax/registrations',
          has_more: false,
          data: Object.keys(ratesBps).map((state) => ({
            object: 'tax.registration',
            id: `taxreg_det_${state.toLowerCase()}`,
            country: 'US',
            country_options: { us: { state, type: 'state_sales_tax' } },
            active_from: registeredFrom,
            expires_at: null,
            livemode,
          })),
        };
      },
    },
    transactions: {
      async createFromCalculation(wire: { calculation: string; reference: string; posted_at: number; metadata: Record<string, string> }) {
        commitCount += 1;
        const calculated = calculations.get(wire.calculation);
        if (!calculated) throw new Error(`calculation_not_found:${wire.calculation}`);
        const id = `tax_sale_${commitCount}_${calculated.id}`;
        const lines: TxLine[] = calculated.line_items.data.map((row, index) => ({
          id: `tax_line_${commitCount}_${index}`,
          object: 'tax.transaction_line_item',
          type: 'transaction',
          livemode,
          reference: row.reference,
          amount: row.amount,
          amount_tax: row.amount_tax,
          quantity: row.quantity,
          tax_code: row.tax_code,
          tax_behavior: 'exclusive',
          reversal: null,
        }));
        const tx: TxRecord = {
          id,
          object: 'tax.transaction',
          type: 'transaction',
          livemode,
          reference: wire.reference,
          metadata: wire.metadata,
          currency: calculated.currency,
          created: wire.posted_at,
          posted_at: wire.posted_at,
          tax_date: calculated.tax_date,
          reversal: null,
          shipping_cost: calculated.shipping_cost
            ? {
              amount: calculated.shipping_cost.amount,
              amount_tax: calculated.shipping_cost.amount_tax,
              tax_code: calculated.shipping_cost.tax_code,
              tax_behavior: 'exclusive',
            }
            : null,
          line_items: {
            object: 'list',
            url: `/v1/tax/transactions/${id}/line_items`,
            data: lines,
            has_more: false,
          },
        };
        receipts.set(id, tx);
        references.set(wire.reference, id);
        return tx;
      },
      async createReversal(wire: {
        original_transaction: string;
        reference: string;
        mode: 'full' | 'partial';
        metadata: Record<string, string>;
        line_items?: Array<{ amount: number; amount_tax: number; original_line_item: string; reference: string }>;
        shipping_cost?: { amount: number; amount_tax: number };
      }) {
        reversalCount += 1;
        const sale = receipts.get(wire.original_transaction);
        if (!sale) throw new Error(`transaction_not_found:${wire.original_transaction}`);
        const id = `tax_rev_${reversalCount}_${sale.id}`;
        const postedAt = Math.max(sale.posted_at, Math.floor(now().getTime() / 1000));
        const sourceLines = wire.mode === 'full'
          ? sale.line_items.data.map(row => ({
            reference: row.reference,
            original_line_item: row.id,
            amount: -row.amount,
            amount_tax: -row.amount_tax || 0,
          }))
          : (wire.line_items ?? []);
        const revLines: TxLine[] = sourceLines.map((row, index) => {
          const orig = sale.line_items.data.find(item => item.id === row.original_line_item)!;
          return {
            id: `${id}_li_${index}`,
            object: 'tax.transaction_line_item',
            type: 'reversal',
            livemode,
            reference: row.reference,
            amount: row.amount,
            amount_tax: row.amount_tax,
            quantity: orig.quantity,
            tax_code: orig.tax_code,
            tax_behavior: 'exclusive',
            reversal: { original_line_item: row.original_line_item },
          };
        });
        const shipping = wire.mode === 'full' && sale.shipping_cost
          ? {
            amount: -sale.shipping_cost.amount || 0,
            amount_tax: -sale.shipping_cost.amount_tax || 0,
            tax_code: sale.shipping_cost.tax_code,
            tax_behavior: 'exclusive' as const,
          }
          : wire.shipping_cost && sale.shipping_cost
            ? {
              amount: wire.shipping_cost.amount,
              amount_tax: wire.shipping_cost.amount_tax,
              tax_code: sale.shipping_cost.tax_code,
              tax_behavior: 'exclusive' as const,
            }
            : null;
        const tx: TxRecord = {
          id,
          object: 'tax.transaction',
          type: 'reversal',
          livemode,
          reference: wire.reference,
          metadata: wire.metadata,
          currency: sale.currency,
          created: postedAt,
          posted_at: postedAt,
          tax_date: sale.tax_date,
          reversal: { original_transaction: sale.id },
          shipping_cost: shipping,
          line_items: {
            object: 'list',
            url: `/v1/tax/transactions/${id}/line_items`,
            data: revLines,
            has_more: false,
          },
        };
        receipts.set(id, tx);
        references.set(wire.reference, id);
        return tx;
      },
      async retrieve(id: string) {
        return receipts.get(id);
      },
      async listLineItems() {
        throw new Error('Unexpected transaction line pagination in deterministic client');
      },
    },
  };
}

export type AcceptedUsTaxQuote = {
  request: TaxQuoteRequestV1;
  result: Extract<TaxQuoteResultV1, { kind: 'final' }>;
  closed: boolean;
};

/** PII-free tax posting evidence persisted in order metadata for cross-process commit and full-refund reversal. */
export interface PersistedTaxPostingSnapshot {
  scope: { adapter: string; adapterVersion: string; accountRef: string; mode: 'test' | 'live' };
  calculationRef: string;
  evidenceDigest: string;
  taxDate: string;
  calculatedAt: string;
  expiresAt: string;
  currency: string;
  payableMinor: number;
  reportable: boolean;
  lines: readonly {
    lineKey: string;
    originalPositionRef: string;
    taxClass: string;
    netMinor: number;
    taxMinor: number;
  }[];
  shipping: {
    originalPositionRef: string;
    taxClass: string;
    netMinor: number;
    taxMinor: number;
  } | null;
}

export function buildTaxPostingSnapshot(accepted: AcceptedUsTaxQuote): PersistedTaxPostingSnapshot {
  const { request, result } = accepted;
  const { vector } = result.evidence.coverage;
  const reportable = vector.some(row => row.decision === 'in_scope_taxed' || row.decision === 'in_scope_exempt')
    && result.evidence.positions.fees.length === 0
    && !vector.some(row => row.cell.target.kind === 'fee' && row.decision !== 'out_of_scope');
  const providerLineByKey = new Map(
    (result.evidence.providerLines ?? []).map(line => [line.lineKey, line.providerLineRef]),
  );
  const lines = request.input.lines.map((line) => {
    const component = result.money.components.find(
      item => item.ref.kind === 'merchandise' && item.ref.lineKey === line.lineKey,
    );
    if (!component) {
      throw new Error('tax_transaction_position_mapping_incomplete');
    }
    return {
      lineKey: line.lineKey,
      originalPositionRef: providerLineByKey.get(line.lineKey) ?? line.lineKey,
      taxClass: line.taxClass,
      netMinor: component.final.netMinor,
      taxMinor: component.final.taxMinor,
    };
  });
  const deliveryInput = request.input.delivery[0];
  const deliveryComponent = deliveryInput
    ? result.money.components.find(item => item.ref.kind === 'delivery')
    : undefined;
  const shipping = deliveryInput && deliveryComponent
    ? {
      originalPositionRef: `shipping:${result.evidence.calculationRef}`,
      taxClass: deliveryInput.taxClass,
      netMinor: deliveryComponent.final.netMinor,
      taxMinor: deliveryComponent.final.taxMinor,
    }
    : null;
  return {
    scope: {
      adapter: result.evidence.scope.adapter,
      adapterVersion: result.evidence.scope.adapterVersion,
      accountRef: result.evidence.scope.accountRef,
      mode: result.evidence.scope.mode,
    },
    calculationRef: result.evidence.calculationRef,
    evidenceDigest: result.evidenceDigest,
    taxDate: result.evidence.taxDate,
    calculatedAt: result.evidence.calculatedAt,
    expiresAt: result.evidence.expiresAt,
    currency: request.input.currency,
    payableMinor: result.money.payableMinor,
    reportable,
    lines,
    shipping,
  };
}

export interface CommittedUsTaxUnit {
  kind: 'line' | 'shipping';
  originalPositionRef: string;
  postedPositionRef: string;
  taxCode: string;
  remainingNetMinor: number;
  remainingTaxMinor: number;
}

export interface CommittedUsTaxOriginal {
  id: string;
  scope: TaxScopeV1;
  currency: string;
  taxDate: string;
  payableMinor: number;
  refundedMinor: number;
  units: readonly CommittedUsTaxUnit[];
}

export interface UsTaxLifecycleBridge {
  readonly reportingInstallationRef?: string;
  readonly offline?: boolean;
  readonly taxAdapter: TaxCalculationPortV1;
  readonly marketPack: ReturnType<typeof buildUsTaxMarketPack>;
  stats(): { commits: number; reversals: number };
  linkCalculationId(calculationId: string, evidenceDigest: string): void;
  getAcceptedByCalculationId(calculationId: string): AcceptedUsTaxQuote | undefined;
  getAcceptedByEvidenceDigest(evidenceDigest: string): AcceptedUsTaxQuote | undefined;
  hydrateAccepted?(entry: AcceptedUsTaxQuote): void;
  hydratePostingSnapshot(calculationId: string, snapshot: PersistedTaxPostingSnapshot): void;
  hydrateCommittedOriginal(orderId: string, original: CommittedUsTaxOriginal): void;
  getPostingSnapshot(calculationId: string, evidenceDigest?: string | null): PersistedTaxPostingSnapshot | undefined;
  reserveCommit(request: TaxCommitRequestV1, capture: { ref: string; currency: string; payableMinor: number; capturedAt: string }, sendBefore: string): void;
  recordCommitted(orderId: string, original: CommittedUsTaxOriginal): void;
  getCommitted(orderId: string): CommittedUsTaxOriginal | undefined;
  reserveReverse(request: TaxReverseRequestV1, original: CommittedUsTaxOriginal, sendBefore: string): void;
}

const DEFAULT_MAX_US_TAX_CACHE_ENTRIES = 1024;

function createBoundedMap<V>(maxEntries: number, isExpired?: (value: V) => boolean): Map<string, V> {
  const store = new Map<string, V>();
  const capacity = Math.max(1, maxEntries);
  const prune = () => {
    if (isExpired) {
      for (const [k, v] of store) {
        if (isExpired(v)) store.delete(k);
      }
    }
    while (store.size >= capacity) {
      const oldest = store.keys().next().value;
      if (oldest === undefined) break;
      store.delete(oldest);
    }
  };
  return {
    get size() { return store.size; },
    has(key: string) { return store.has(key); },
    get(key: string) {
      const value = store.get(key);
      if (value === undefined) return undefined;
      if (isExpired?.(value)) {
        store.delete(key);
        return undefined;
      }
      store.delete(key);
      store.set(key, value);
      return value;
    },
    set(key: string, value: V) {
      if (store.has(key)) store.delete(key);
      else if (store.size >= capacity) prune();
      store.set(key, value);
      return this;
    },
    delete(key: string) { return store.delete(key); },
    clear() { store.clear(); },
    entries() { return store.entries(); },
    keys() { return store.keys(); },
    values() { return store.values(); },
    forEach(cb: (value: V, key: string, map: Map<string, V>) => void, thisArg?: unknown) {
      store.forEach((value, key) => cb.call(thisArg, value, key, this));
    },
    [Symbol.iterator]() { return store.entries(); },
    [Symbol.toStringTag]: 'Map',
  };
}

function createBoundedSet(maxEntries: number): Set<string> {
  const store = new Set<string>();
  const capacity = Math.max(1, maxEntries);
  return {
    get size() { return store.size; },
    has(value: string) {
      if (!store.has(value)) return false;
      store.delete(value);
      store.add(value);
      return true;
    },
    add(value: string) {
      if (store.has(value)) store.delete(value);
      else if (store.size >= capacity) {
        const oldest = store.values().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      store.add(value);
      return this;
    },
    delete(value: string) { return store.delete(value); },
    clear() { store.clear(); },
    entries() { return store.entries(); },
    keys() { return store.keys(); },
    values() { return store.values(); },
    forEach(cb: (value: string, value2: string, set: Set<string>) => void, thisArg?: unknown) {
      store.forEach((value, value2) => cb.call(thisArg, value, value2, this));
    },
    [Symbol.iterator]() { return store.values(); },
    [Symbol.toStringTag]: 'Set',
  };
}

/** Compose a US tax adapter with in-memory reporting reservations for commit and full-refund reversal. */
export function createUsTaxLifecycleBridge(input: {
  config: StoreConfig;
  ratesBps?: Readonly<Record<string, number>>;
  adapter?: TaxCalculationPortV1 & { readonly reportingInstallationRef?: string };
  now?: () => Date;
  maxCacheEntries?: number;
}): UsTaxLifecycleBridge {
  const { config, ratesBps = { NY: 888, CA: 725 }, adapter, now = () => new Date(), maxCacheEntries = DEFAULT_MAX_US_TAX_CACHE_ENTRIES } = input;
  const cfg = config.purchase.taxExclusive;
  if (!cfg) throw new Error('starter_exclusive_tax_config_required');
  const marketPack = buildUsTaxMarketPack(config);
  const isAcceptedExpired = (entry: AcceptedUsTaxQuote) => {
    const expiresMs = Date.parse(entry.result.evidence.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= now().getTime();
  };
  const isSnapshotExpired = (snapshot: PersistedTaxPostingSnapshot) => {
    const expiresMs = Date.parse(snapshot.expiresAt);
    return Number.isFinite(expiresMs) && expiresMs <= now().getTime();
  };

  let commitCount = 0;
  let reversalCount = 0;
  const acceptedByProviderRef = createBoundedMap<AcceptedUsTaxQuote>(maxCacheEntries, isAcceptedExpired);
  const acceptedByEvidenceDigest = createBoundedMap<AcceptedUsTaxQuote>(maxCacheEntries, isAcceptedExpired);
  const acceptedByEvaluationKey = createBoundedMap<AcceptedUsTaxQuote>(maxCacheEntries, isAcceptedExpired);
  const acceptedByCalculationId = createBoundedMap<AcceptedUsTaxQuote>(maxCacheEntries, isAcceptedExpired);
  const hydratedByProviderRef = createBoundedMap<PersistedTaxPostingSnapshot>(maxCacheEntries, isSnapshotExpired);
  const hydratedByCalculationId = createBoundedMap<PersistedTaxPostingSnapshot>(maxCacheEntries, isSnapshotExpired);
  const hydratedByEvidenceDigest = createBoundedMap<PersistedTaxPostingSnapshot>(maxCacheEntries, isSnapshotExpired);
  const saleReservations = createBoundedMap<{
    requestDigest: string;
    send: { kind: 'ready'; before: string };
    capture: { ref: string; currency: string; payableMinor: number; capturedAt: string };
  }>(maxCacheEntries);
  const refundReservations = createBoundedMap<{
    requestDigest: string;
    send: { kind: 'ready'; before: string };
    refundEvidenceRef: string;
    original: CommittedUsTaxOriginal;
  }>(maxCacheEntries);
  const committedByOrder = createBoundedMap<CommittedUsTaxOriginal>(maxCacheEntries);
  const committedTransactionIds = createBoundedSet(maxCacheEntries);
  const hydratedCommittedRefs = createBoundedSet(maxCacheEntries);

  const registeredStates = cfg.registeredSubdivisions.map(code => normalizeUsSubdivision(code));
  const effective = { from: '2020-01-01T00:00:00.000Z' } as const;
  const localTable = adapter ?? localRateTable({
    scope: marketPack.scope,
    market: marketPack.market,
    currency: marketPack.currency,
    rounding: 'half_up_largest_remainder',
    now: () => now().toISOString(),
    calculationLifetimeMs: 3_600_000,
    validityWindowMs: 3_600_000,
    registrations: registeredStates.map(({ state, jurisdiction }) => ({
      jurisdiction,
      taxKind: 'sales_tax',
      state: 'active' as const,
      effective,
      evidenceRef: `taxreg_det_${state.toLowerCase()}`,
    })),
    rules: registeredStates.flatMap(({ state, jurisdiction }) => {
      const bps = Object.hasOwn(ratesBps, state) ? ratesBps[state]! : 0;
      const ratePercent = (bps / 100).toFixed(2);
      return [cfg.defaultTaxClassKey, cfg.shippingTaxClassKey].map(taxClass => ({
        jurisdiction,
        taxKind: 'sales_tax',
        taxClass,
        effective,
        ruleRef: `us-${state.toLowerCase()}-sales-tax-${taxClass}`,
        legalBasisRef: `us-${state.toLowerCase()}-sales-tax-v1`,
        kind: 'rate' as const,
        ratePercent,
      }));
    }),
  });

  const taxAdapter: TaxCalculationPortV1 = {
    contractVersion: localTable.contractVersion,
    capabilities: () => adapter ? adapter.capabilities() : ({
      ...localTable.capabilities(),
      posting: 'provider',
      reversals: ['full'],
      recovery: ['commit', 'reverse'],
    }),
    async quote(request) {
      const result = await localTable.quote(request);
      if (result.kind === 'final') {
        const entry: AcceptedUsTaxQuote = { request, result, closed: false };
        acceptedByProviderRef.set(result.evidence.calculationRef, entry);
        acceptedByEvidenceDigest.set(result.evidenceDigest, entry);
        acceptedByEvaluationKey.set(request.key, entry);
      }
      return result;
    },
    readFiscalValidity: request => localTable.readFiscalValidity(request),
    closeCalculation: (ref, reason, key) => localTable.closeCalculation(ref, reason, key),
    async commit(request) {
      if (adapter) {
        const res = await adapter.commit(request);
        if (res.kind === 'committed') commitCount += 1;
        return res;
      }
      const parsed = taxCommitRequestV1Schema.safeParse(request);
      if (!parsed.success) {
        return { kind: 'refused', code: parsed.error.code, field: parsed.error.field, remedy: parsed.error.message };
      }
      const data = parsed.data;
      const reservation = saleReservations.get(data.transactionRef);
      const accepted = acceptedByProviderRef.get(data.calculationRef.ref);
      const snapshot = accepted ? buildTaxPostingSnapshot(accepted) : hydratedByProviderRef.get(data.calculationRef.ref);
      if (!reservation || !snapshot || snapshot.evidenceDigest !== data.calculationRef.evidenceDigest) {
        return { kind: 'refused', code: 'tax_reference_conflict', field: '/calculationRef', remedy: 'Reserve and supply an accepted calculation reference.' };
      }
      if (data.postedAt < data.capturedAt || data.capturedAt < snapshot.calculatedAt || data.postedAt >= snapshot.expiresAt) {
        return { kind: 'refused', code: 'tax_invalid_input', field: '/postedAt', remedy: 'Supply a posting instant between capture and calculation expiry.' };
      }
      commitCount += 1;
      const providerTransactionRef = `tax_sale_${commitCount}_${sha256(data.transactionRef).slice(0, 12)}`;
      const positions: Array<{ originalPositionRef: string; postedPositionRef: string }> = [
        ...snapshot.lines.map((line, index) => ({
          originalPositionRef: line.originalPositionRef,
          postedPositionRef: `tax_line_${commitCount}_${index}`,
        })),
        ...(snapshot.shipping
          ? [{
            originalPositionRef: snapshot.shipping.originalPositionRef,
            postedPositionRef: `tax_ship_${commitCount}`,
          }]
          : []),
      ];
      committedTransactionIds.add(providerTransactionRef);
      return { kind: 'committed', providerTransactionRef, positions };
    },
    async reverse(request) {
      if (adapter) {
        const res = await adapter.reverse(request);
        if (res.kind === 'reversed') reversalCount += 1;
        return res;
      }
      const parsed = taxReverseRequestV1Schema.safeParse(request);
      if (!parsed.success) {
        return { kind: 'refused', code: parsed.error.code, field: parsed.error.field, remedy: parsed.error.message };
      }
      const data = parsed.data;
      const reservation = refundReservations.get(data.reversalRef);
      if (!reservation || (!committedTransactionIds.has(data.originalRef) && !hydratedCommittedRefs.has(data.originalRef))) {
        return { kind: 'refused', code: 'tax_reference_conflict', field: '/originalRef', remedy: 'Reserve and supply a committed original transaction reference.' };
      }
      reversalCount += 1;
      const providerReversalRef = `tax_rev_${reversalCount}_${data.originalRef}`;
      return { kind: 'reversed', providerReversalRef, positions: data.positions };
    },
  };

  return {
    ...(adapter?.reportingInstallationRef ? { reportingInstallationRef: adapter.reportingInstallationRef } : {}),
    offline: !adapter && cfg.mode === 'test',
    taxAdapter,
    marketPack,
    stats: () => ({ commits: commitCount, reversals: reversalCount }),
    linkCalculationId(calculationId, evaluationKeyOrDigest) {
      const accepted = acceptedByEvaluationKey.get(evaluationKeyOrDigest)
        ?? acceptedByEvidenceDigest.get(evaluationKeyOrDigest);
      if (accepted) acceptedByCalculationId.set(calculationId, accepted);
    },
    getAcceptedByCalculationId: calculationId => acceptedByCalculationId.get(calculationId),
    getAcceptedByEvidenceDigest: digest => acceptedByEvidenceDigest.get(digest),
    hydrateAccepted(entry) {
      acceptedByEvidenceDigest.set(entry.result.evidenceDigest, entry);
    },
    hydratePostingSnapshot(calculationId, snapshot) {
      hydratedByCalculationId.set(calculationId, snapshot);
      hydratedByProviderRef.set(snapshot.calculationRef, snapshot);
      hydratedByEvidenceDigest.set(snapshot.evidenceDigest, snapshot);
    },
    hydrateCommittedOriginal(orderId, original) {
      committedByOrder.set(orderId, original);
      hydratedCommittedRefs.add(original.id);
    },
    getPostingSnapshot(calculationId, evidenceDigest) {
      const accepted = acceptedByCalculationId.get(calculationId)
        ?? (evidenceDigest ? acceptedByEvidenceDigest.get(evidenceDigest) : undefined);
      if (accepted) return buildTaxPostingSnapshot(accepted);
      return hydratedByCalculationId.get(calculationId)
        ?? (evidenceDigest ? hydratedByEvidenceDigest.get(evidenceDigest) : undefined);
    },
    reserveCommit(request, capture, sendBefore) {
      const requestDigest = sha256({ operation: 'commit', request, capture });
      saleReservations.set(request.transactionRef, {
        requestDigest,
        send: { kind: 'ready', before: sendBefore },
        capture,
      });
    },
    recordCommitted(orderId, original) {
      committedByOrder.set(orderId, original);
    },
    getCommitted(orderId) {
      return committedByOrder.get(orderId);
    },
    reserveReverse(request, original, sendBefore) {
      const requestDigest = sha256({
        operation: 'reverse',
        request,
        refundEvidenceRef: request.refundEvidenceRef,
        original,
      });
      refundReservations.set(request.reversalRef, {
        requestDigest,
        send: { kind: 'ready', before: sendBefore },
        refundEvidenceRef: request.refundEvidenceRef,
        original,
      });
    },
  };
}

export interface DerivedSubscriptionCatalogFacts {
  readonly skuId: string;
  readonly documentRevisionId: string;
  readonly documentDigest: string;
  readonly basePriceEntryId: string;
  readonly baseUnitAmountMinor: number;
  readonly policyRevisionId: string;
  readonly policyDigest: string;
  readonly unitPriceMinor: number;
  readonly priceListId: string;
}

/** Project a verified `CommerceQuoteV2` into the `commerce.v0` exclusive quote envelope consumed by SQL draft creation. */
export function projectCommerceQuoteV2ToV0(input: {
  v2: CommerceQuoteV2;
  config: StoreConfig;
  products: readonly StarterCatalogueItem[];
  mode: Cart['mode'];
  cadenceDays: number | null;
  starterRequest: string;
  country: string;
  subdivisionCode: string;
  atTime?: string;
  derivedFactsByLine?: ReadonlyMap<string, DerivedSubscriptionCatalogFacts>;
  componentFacts?: (key: string) => Pick<CreateExclusiveQuoteResponse['quote']['lines'][number], 'catalogFacts'>;
  offerContext?: Record<string, unknown> | undefined;
  taxPostingSnapshot?: PersistedTaxPostingSnapshot;
  discounts?: QuoteShippingPromotionResult['discounts'];
  shippingTerms?: ShippingTerms | undefined;
}): ExclusiveQuoteSnapshot {
  const { v2, config, products, mode, cadenceDays, starterRequest, country, subdivisionCode, atTime, derivedFactsByLine, offerContext, taxPostingSnapshot } = input;
  const currency = v2.currency;
  const money = (amountMinor: number) => ({ amountMinor, currency });
  const shippingParts = v2.deliveryBuckets.flatMap(bucket => bucket.parts);
  const shippingMinor = shippingParts.reduce((sum, part) => sum + part.preDiscountMinor, 0);
  const shippingNetMinor = shippingParts.reduce((sum, part) => sum + part.netMinor, 0);
  const shippingDiscountMinor = Math.max(0, shippingMinor - shippingNetMinor);
  const lines = v2.lines.map((line) => {
    const product = products.find(item => item.sku === line.sku)
      ?? config.offer.products.find(item => item.sku === line.sku);
    const productSlug = product?.slug ?? line.sku.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
    const unitNetMinor = Math.trunc(line.preDiscountMinor / line.quantity);
    const lineTaxMinor = line.taxMinor;
    const rateBps = line.netMinor > 0 ? Math.min(10_000, Math.round((lineTaxMinor * 10_000) / line.netMinor)) : 0;
    const derived = line.mode === 'subscription' ? derivedFactsByLine?.get(line.lineKey) : undefined;
    return {
      sku: line.sku,
      productSlug,
      quantity: line.quantity,
      unitPriceGross: money(unitNetMinor),
      lineSubtotalGross: money(line.preDiscountMinor),
      tax: {
        included: false as const,
        country,
        category: config.purchase.tax.category,
        vatRateBps: rateBps,
        legalBasis: config.purchase.tax.legalBasis,
        netAmount: money(line.netMinor),
        vatAmount: money(lineTaxMinor),
        grossAmount: money(line.netMinor + lineTaxMinor),
      },
      ...input.componentFacts?.(line.lineKey),
      ...(derived
        ? {
          catalogFacts: {
            version: 'catalog_facts_v2' as const,
            policyRevisionId: derived.policyRevisionId,
            policyDigest: derived.policyDigest,
            mode: 'subscription' as const,
            skuId: derived.skuId,
            documentRevisionId: derived.documentRevisionId,
            documentDigest: derived.documentDigest,
            basePriceEntryId: derived.basePriceEntryId,
            atTime: atTime ?? new Date().toISOString(),
            currency,
            resolvedUnitAmountMinor: unitNetMinor,
            resolvedLineAmountMinor: line.preDiscountMinor,
            baseUnitAmountMinor: derived.baseUnitAmountMinor,
          },
        }
        : {}),
    };
  });
  const subtotalMinor = lines.reduce((sum, line) => sum + line.lineSubtotalGross.amountMinor, 0);
  const discounts = input.discounts ?? [];
  const discountMinor = discounts.reduce((sum, item) => sum + item.amountOffMinor, 0);
  const allocations = v2.lines.flatMap(line => (line.discountAllocations ?? []).map(share => ({
    lineKey: line.lineKey, adjustmentRef: share.adjustmentRef, evidenceRef: share.evidenceRef,
    basisReductionMinor: share.basisReductionMinor,
  })));
  if (discounts.length > 1 || allocations.some(share => share.evidenceRef !== sha256(discounts[0])
    || share.adjustmentRef !== discounts[0]?.promotionId)
    || allocations.reduce((sum, share) => sum + share.basisReductionMinor, 0) !== discountMinor) {
    throw new Error('starter_quote_unavailable');
  }
  const netTotalMinor = subtotalMinor - discountMinor + shippingMinor - shippingDiscountMinor;
  const taxTotalMinor = v2.taxTotal;
  const totalMinor = v2.payableMinor;
  if (netTotalMinor + taxTotalMinor !== totalMinor) {
    throw new Error('starter_quote_unavailable');
  }
  const shippingTerms = 'shippingTerms' in input
    ? input.shippingTerms
    : mode === 'subscription' || discounts.length > 0
      ? {
        version: 'shipping-threshold.v1' as const,
        currency,
        flatMinor: config.offer.shippingMinor,
        freeThresholdMinor: config.offer.freeShippingFromMinor,
      }
      : undefined;
  return {
    contractVersion: COMMERCE_CONTRACT_VERSION,
    quote: {
      currency,
      taxIncluded: false,
      lines,
      discounts,
      context: {
        ...(offerContext ?? {}),
        mode,
        cadenceDays,
        promoCodes: [],
        starterRequest,
        subdivisionCode,
        amountBasis: v2.amountBasis,
        ...(mode === 'subscription' ? { pricingMode: 'net_fixed' as const } : {}),
        ...(shippingTerms ? { shippingTerms } : {}),
        ...(discounts.length ? { allocations } : {}),
        taxCalculationId: v2.taxEvidence.calculationId,
        taxEvidenceDigest: v2.taxEvidence.evidenceDigest,
        ...(taxPostingSnapshot ? { taxPostingSnapshot } : {}),
        quoteDigest: v2.quoteDigest,
        moneyDigest: v2.moneyDigest,
        destination: v2.destination,
      },
      subtotalGross: money(subtotalMinor),
      discountTotalGross: money(discountMinor),
      ...(shippingMinor > 0 ? { shippingGross: money(shippingMinor) } : {}),
      ...(shippingDiscountMinor > 0 ? { shippingDiscountGross: money(shippingDiscountMinor) } : {}),
      netTotal: money(netTotalMinor),
      taxTotal: money(taxTotalMinor),
      totalGross: money(totalMinor),
    },
  };
}

type PostingEvidence = Omit<PersistedTaxPostingSnapshot, 'currency' | 'payableMinor' | 'lines' | 'shipping'> & {
  providerLines: { lineKey: string; providerLineRef: string }[];
};

/** A sealed replay skips the adapter. Recover only the posting references bound to that quote. */
export async function readTaxPostingSnapshot(pool: Pool, quote: CommerceQuoteV2): Promise<PersistedTaxPostingSnapshot | undefined> {
  const { rows } = await pool.query<{ posting: PostingEvidence | null }>(
    'SELECT public.tax_calculation_read_posting_v1($1::uuid, $2::text) AS posting',
    [quote.taxEvidence.calculationId, quote.quoteDigest],
  );
  const posting = rows[0]?.posting;
  const [delivery] = quote.deliveryBuckets;
  if (!posting || quote.deliveryBuckets.length > 1
    || (delivery && (delivery.kind !== 'shipping' || delivery.parts.length !== 1))) return undefined;

  const { providerLines, ...evidence } = posting;
  const refs = new Map(providerLines.map(line => [line.lineKey, line.providerLineRef]));
  return {
    ...evidence,
    currency: quote.currency,
    payableMinor: quote.payableMinor,
    lines: quote.lines.map(line => ({
      lineKey: line.lineKey,
      originalPositionRef: refs.get(line.lineKey) ?? line.lineKey,
      taxClass: line.taxClassKey,
      netMinor: line.netMinor,
      taxMinor: line.taxMinor,
    })),
    shipping: delivery ? {
      originalPositionRef: `shipping:${posting.calculationRef}`,
      taxClass: delivery.taxClassKey,
      netMinor: delivery.parts[0]!.netMinor,
      taxMinor: delivery.parts[0]!.taxMinor,
    } : null,
  };
}

// An external adapter can witness a rule for one millisecond at calculation time. Keep its source and
// amounts stable across observations. Local tables bind the complete published interval.
export function exclusiveOfferDigest(requestIdentity: string, priceContextDigest: string, quote: CommerceQuoteV2) {
  const rules = ({ taxPositions }: Pick<CommerceQuoteV2['lines'][number], 'taxPositions'>) =>
    taxPositions.map(({ providerLineRef: _line, resolutionDigest: _digest, resolution, ...facts }) => {
      const { effective, ...source } = resolution;
      const observation = !source.sourceDigest && effective.until
        && Date.parse(effective.until) - Date.parse(effective.from) === 1;
      return { ...facts, resolution: observation ? source : resolution };
    });
  return sha256({ requestIdentity, priceContextDigest, coverage: quote.coverageDigest,
    taxRules: quote.lines.map(rules), shippingRules: quote.deliveryBuckets.map(bucket => bucket.parts.map(rules)) });
}

export interface UsExclusiveQuoteBindings {
  offline?: boolean;
  pool: Pool;
  lane: TaxCalculationTransactionLane;
  privacyRegistry: PersonalDataContributorRegistry<PgQueryExecutor>;
  taxAdapter: TaxCalculationPortV1;
  linkCalculationId?: (calculationId: string, evidenceDigest: string) => void;
  getPostingSnapshot?: (calculationId: string, evidenceDigest?: string | null) => PersistedTaxPostingSnapshot | undefined;
}

const addressPart = (value: unknown) => typeof value === 'string' ? value.trim() : '';
/** Tax is calculated for the buyer's own address only. A part that is missing is never replaced by a default. Without a
 * complete address a quote is an estimate and never reaches the tax adapter; the limit of price requests relies on that. */
export const namesTaxAddress = ({ subdivisionCode, line1, city, postalCode }: Record<string, unknown>) =>
  [subdivisionCode, line1, city, postalCode].every(part => addressPart(part) !== '');

/** Execute a real Quote V2 + Destination V2 + Tax Adapter quote for a US tax-exclusive store configuration. */
export async function executeUsExclusiveQuote(input: {
  bindings: UsExclusiveQuoteBindings;
  db: NativeCheckoutQuery;
  config: StoreConfig;
  cart: Cart;
  selection?: PurchaseSelection;
  bundle?: { selection: PurchaseSelection; expansion: CheckoutBundleExpansion<'net'>; edit: boolean };
  products: readonly StarterCatalogueItem[];
  payload: Record<string, unknown>;
  actor: { customerRef: string | null; principalRef?: string };
  requestIdentity: string;
  atTime: string;
  /** Tax instant, when it differs from the quote time. */
  taxTime?: string;
  offerContext?: Record<string, unknown> | undefined;
  requireDestination?: boolean;
  resolvePromotions?: (subtotal: number, extra?: { sku: string; amountMinor: number }) =>
    Promise<QuoteShippingPromotionResult & { definitionDigest?: string; customShipping?: boolean }>;
}): Promise<ExclusiveQuoteSnapshot> {
  const { bindings, db, config, cart, products, payload, actor, requestIdentity, atTime, taxTime = atTime, offerContext, requireDestination = false } = input;
  const cfg: StarterExclusiveTaxConfig | undefined = config.purchase.taxExclusive;
  if (!cfg) throw new Error('starter_quote_unavailable');
  if (cart.mode !== 'one_time' && cart.mode !== 'subscription') throw new Error('purchase_mode_unavailable');
  if (cart.mode === 'subscription') {
    assertGovernedSubscriptionOffer({
      pricingMode: 'net_fixed',
      cadenceDays: cart.cadenceDays ?? 0,
      hasTrial: Boolean(payload.hasTrial || payload.trialDays),
      hasIntroOffer: Boolean(payload.hasIntroOffer || payload.introOffer),
      hasAcquisitionTerms: Boolean(config.quote.acquisition.enabled),
      delivery2DiscountBps: config.quote.acquisition.enabled ? config.quote.acquisition.delivery2DiscountBps : 0,
    });
  }

  const country = typeof payload.country === 'string' && /^[A-Z]{2}$/.test(payload.country)
    ? payload.country : config.market.country;
  const rawSubdivision = payload.subdivisionCode;
  if (rawSubdivision !== undefined && rawSubdivision !== null && typeof rawSubdivision !== 'string') {
    throw new Error('starter_input_invalid');
  }
  const hasSubdivision = typeof rawSubdivision === 'string' && rawSubdivision.trim() !== '';
  if (requireDestination || hasSubdivision) {
    const subCheck = validateSubdivisionCode(country, rawSubdivision);
    if (!subCheck.ok || !subCheck.value) throw new Error('starter_input_invalid');
  }
  const line1 = addressPart(payload.line1), city = addressPart(payload.city), postalCode = addressPart(payload.postalCode);
  const hasDestination = namesTaxAddress(payload);
  if (requireDestination && !hasDestination) throw new Error('starter_input_invalid');

  // Read authoritative net prices from active tax_exclusive price list in PostgreSQL.
  const { selection, bundle } = input;
  const items = (bundle?.expansion.lines ?? cart.lines).map(({ sku, quantity }, index) => {
    const selected = selection?.lines[index];
    return { sku, quantity, mode: selected?.mode ?? cart.mode, lineKey: selected?.lineKey ?? `line-${index + 1}` };
  });
  const bundleContext = bundle ? { bundleSelection: bundle.selection, bundleAllocations: bundle.expansion.bundleAllocations } : {};
  const components = new Map(bundle?.expansion.bundlePricing.map(part => [part.lineKey, part]));
  const recurring = items.filter(line => line.mode === 'subscription' && !components.has(line.lineKey));
  const once = items.filter(line => line.mode === 'one_time');
  const groups = selection?.subscription?.groups;
  if (groups && (once.length || !mixedPaymentScope(config))) throw new Error('purchase_mode_unavailable');
  // Seal the cadence in physical source order, including all parts of each box.
  const groupCadences = groups && items.map(({ lineKey }) => {
    const key = bundle?.expansion.bundleAllocations.find(part => part.lineKey === lineKey)?.bundleLineKey ?? lineKey;
    const group = groups.find(item => item.lineKeys.includes(key));
    if (!group) throw new Error('purchase_mode_unavailable');
    return group.cadenceDays;
  });
  const priceByLine = new Map<string, { priceEntryId: string; unitPriceMinor: number; priceListId: string }>();
  const derivedFactsByLine = new Map<string, DerivedSubscriptionCatalogFacts>();
  // A virtual box has one authored target. Never apply the loose subscription policy again.
  for (const part of components.values()) {
    priceByLine.set(part.lineKey, { priceEntryId: part.basePriceEntryId, priceListId: part.priceListId, unitPriceMinor: part.unitNetMinor });
  }
  if (recurring.length) {
    const { rows: derivedRows } = await db.query(
      `SELECT req.line_key, sku.id AS sku_id,
              doc.id AS document_revision_id, doc.digest AS document_digest,
              list.id AS price_list_id,
              derived.base_price_entry_id, derived.base_unit_minor,
              derived.policy_revision_id, derived.policy_digest,
              derived.unit_price_minor
       FROM unnest($3::text[], $5::integer[], $6::text[]) AS req(sku_code, qty, line_key)
       JOIN public.catalog_skus sku ON sku.sku = req.sku_code AND sku.status = 'active' AND sku.sellable_in_subscription = true
       JOIN public.catalog_products product ON product.id = sku.product_id AND product.status = 'active'
       JOIN public.catalog_product_document_revisions doc ON doc.id = product.current_document_revision_id
       JOIN public.price_lists list
         ON list.status = 'active' AND list.currency = $1 AND list.region_code = $2
        AND list.amount_basis = 'tax_exclusive'
        AND list.valid_from <= $4::timestamptz AND (list.valid_to IS NULL OR list.valid_to > $4::timestamptz)
       CROSS JOIN LATERAL public.catalog_admission_derived_subscription_prices(
         list.id, $1, sku.id, GREATEST(1, req.qty), $4::timestamptz
       ) derived`,
      [config.market.currency, config.market.country, recurring.map(line => line.sku), atTime, recurring.map(line => line.quantity),
        recurring.map(line => line.lineKey)],
    );
    for (const row of derivedRows) {
      const key = String(row.line_key);
      if (!priceByLine.has(key)) {
        const fact: DerivedSubscriptionCatalogFacts = {
          skuId: String(row.sku_id),
          documentRevisionId: String(row.document_revision_id),
          documentDigest: String(row.document_digest),
          basePriceEntryId: String(row.base_price_entry_id),
          baseUnitAmountMinor: Number(row.base_unit_minor),
          policyRevisionId: String(row.policy_revision_id),
          policyDigest: String(row.policy_digest),
          unitPriceMinor: Number(row.unit_price_minor),
          priceListId: String(row.price_list_id),
        };
        derivedFactsByLine.set(key, fact);
        priceByLine.set(key, {
          priceEntryId: fact.basePriceEntryId,
          unitPriceMinor: fact.unitPriceMinor,
          priceListId: fact.priceListId,
        });
      }
    }
  }
  if (once.length) {
    const { rows: priceRows } = await db.query(
      `SELECT req.line_key, price.id AS price_entry_id, price.unit_price_minor, list.id AS price_list_id
       FROM unnest($3::text[], $4::integer[], $5::text[]) AS req(sku_code, qty, line_key)
       JOIN public.catalog_skus sku ON sku.sku = req.sku_code
       JOIN public.catalog_products product ON product.id = sku.product_id AND product.status = 'active'
       JOIN public.price_entries price
         ON price.variant_id = sku.id AND price.active AND price.mode IN ('one_time', 'any')
        AND price.min_qty <= req.qty AND price.amount_kind = 'net'
        AND price.valid_from <= $6::timestamptz AND (price.valid_to IS NULL OR price.valid_to > $6::timestamptz)
       JOIN public.price_lists list
         ON list.id = price.price_list_id AND list.status = 'active'
        AND list.currency = $1 AND list.region_code = $2 AND list.amount_basis = 'tax_exclusive'
        AND list.valid_from <= $6::timestamptz AND (list.valid_to IS NULL OR list.valid_to > $6::timestamptz)
       WHERE sku.status = 'active'
         AND sku.sellable_standalone = true
       ORDER BY (price.mode = 'one_time') DESC, price.min_qty DESC, price.id`,
      // The v1 storefront always uses the base tier.
      [config.market.currency, config.market.country, once.map(line => line.sku), once.map(line => selection ? line.quantity : 1),
        once.map(line => line.lineKey), atTime],
    );
    for (const row of priceRows) {
      const key = String(row.line_key);
      if (!priceByLine.has(key)) {
        priceByLine.set(key, {
          priceEntryId: String(row.price_entry_id),
          unitPriceMinor: Number(row.unit_price_minor),
          priceListId: String(row.price_list_id),
        });
      }
    }
  }
  if (items.some(line => !priceByLine.has(line.lineKey))) {
    throw new Error('base_price_not_found');
  }
  const priceListId = priceByLine.get(items[0]!.lineKey)!.priceListId;
  if (selection && items.some(line => priceByLine.get(line.lineKey)!.priceListId !== priceListId)) throw new Error('base_price_not_found');

  const subtotalMinor = items.reduce(
    (sum, line) => sum + priceByLine.get(line.lineKey)!.unitPriceMinor * line.quantity,
    0,
  );
  const defaultThreshold = { flatMinor: config.offer.shippingMinor, freeThresholdMinor: config.offer.freeShippingFromMinor };
  const extra = cart.mode === 'subscription' && once.length === 1 && once[0]!.quantity === 1 ? once[0] : undefined;
  const resolved = bundle?.edit ? undefined : await input.resolvePromotions?.(subtotalMinor, extra
    ? { sku: extra.sku, amountMinor: priceByLine.get(extra.lineKey)!.unitPriceMinor } : undefined);
  const candidate = resolved?.discounts[0];
  if (resolved?.acquisitionTerms || (candidate && ((cart.mode !== 'one_time' && !extra) || resolved!.discounts.length !== 1
    || !resolved?.definitionDigest || candidate.appliesTo !== 'order_total' || candidate.reasonCode !== 'promotion_v2:fixed_amount' || candidate.code))) {
    throw new Error('purchase_mode_unavailable');
  }
  if (resolved) {
    if (typeof resolved.hasShipping !== 'boolean'
      || !Number.isSafeInteger(resolved.shippingGrossMinor)
      || resolved.shippingGrossMinor < 0
      || resolved.shippingGrossMinor > neverFreeFromMinor
      || (!resolved.hasShipping && (resolved.shippingGrossMinor !== 0 || resolved.shippingTerms !== undefined))) {
      throw new Error('starter_quote_unavailable');
    }
  }
  let resolvedShippingTerms: ShippingTerms | undefined;
  if (resolved?.shippingTerms !== undefined) {
    try {
      resolvedShippingTerms = parseShippingTerms(resolved.shippingTerms);
    } catch {
      throw new Error('starter_quote_unavailable');
    }
    if (resolvedShippingTerms && resolvedShippingTerms.currency !== config.market.currency) {
      throw new Error('starter_quote_unavailable');
    }
  }
  const preEffectiveDefault = Boolean(resolved && !resolved.customShipping && !resolvedShippingTerms
    && Number.isFinite(Date.parse(atTime)) && Number.isFinite(Date.parse(config.quote.policy.effectiveFrom))
    && Date.parse(atTime) < Date.parse(config.quote.policy.effectiveFrom));
  const threshold = resolvedShippingTerms
    ? { flatMinor: resolvedShippingTerms.flatMinor, freeThresholdMinor: resolvedShippingTerms.freeThresholdMinor }
    : resolved?.customShipping || resolved?.hasShipping === false || preEffectiveDefault
      ? undefined
      : defaultThreshold;
  if (reachesNeverFree(threshold, subtotalMinor)) throw new Error('starter_quote_unavailable');
  const effectiveShippingTerms: ShippingTerms | undefined = resolvedShippingTerms
    ?? (threshold ? { version: 'shipping-threshold.v1' as const, currency: config.market.currency, ...threshold } : undefined);
  const thresholdShipping = (merchandiseMinor: number) =>
    merchandiseMinor >= threshold!.freeThresholdMinor ? 0 : threshold!.flatMinor;
  const baselineMinor = !resolved
    ? thresholdShipping(subtotalMinor)
    : threshold && candidate
      ? thresholdShipping(subtotalMinor)
      : resolved.shippingGrossMinor;
  if (!Number.isSafeInteger(baselineMinor) || baselineMinor < 0 || baselineMinor > neverFreeFromMinor) {
    throw new Error('starter_quote_unavailable');
  }
  const deliverySelectionRef = `starter-delivery:${cfg.carrierRef}:${cfg.serviceRef}`;
  const priceContextDigest = sha256({
    ...bundleContext, priceListId, threshold: threshold ?? null, shippingMinor: baselineMinor,
    ...(candidate ? { selectedShippingMinor: resolved!.shippingGrossMinor } : {}),
    deliverySelectionRef, promotion: candidate ?? null,
    ...(groupCadences ? { groupCadences } : {}),
    ...(candidate ? { definitionDigest: resolved!.definitionDigest } : {}),
    policyRevision: cfg.policyRevision, classMapRevision: cfg.classMapRevision,
    taxClasses: [cfg.defaultTaxClassKey, cfg.shippingTaxClassKey],
    lines: items.map(line => ({ sku: line.sku, entryId: priceByLine.get(line.lineKey)!.priceEntryId, unitMinor: priceByLine.get(line.lineKey)!.unitPriceMinor })),
  });
  const planLines: PlanCommerceQuoteMoneyV2Input['lines'] = items.map((line, index) => ({
    lineKey: line.lineKey,
    sourceOrdinal: index + 1,
    sku: line.sku,
    mode: line.mode,
    quantity: line.quantity,
    unitBasisMinor: priceByLine.get(line.lineKey)!.unitPriceMinor,
    amountKind: 'net',
    taxClassKey: cfg.defaultTaxClassKey,
    assignmentRef: `assign:sku:${line.sku}`,
  }));
  const delivery = (amountMinor: number): PlanCommerceQuoteMoneyV2Input['baseline']['delivery'] => [{
    bucketKey: 'shipping-1',
    kind: 'shipping',
    taxClassKey: cfg.shippingTaxClassKey,
    assignmentRef: `assign:shipping:${cfg.serviceRef}`,
    carrierRef: cfg.carrierRef,
    serviceRef: cfg.serviceRef,
    cost: { ref: `cost:${cfg.serviceRef}`, currency: config.market.currency, amountMinor },
    separatelyStated: true,
    amountMinor, ...(threshold ? { threshold } : {}),
  }];
  const planInput: PlanCommerceQuoteMoneyV2Input = {
    currency: config.market.currency,
    listBasis: 'exclusive',
    engine: 'promotion-engine.v2',
    price: {
      priceListRef: priceListId,
      // SQL rechecks these entry IDs in source order, even when a replacement has the same price.
      priceEvidenceRef: groupCadences ? `group-cadences:${sha256(groupCadences)}`
        : cart.mode === 'subscription' && once.length && (bundle || candidate)
          ? `extra-prices:${sha256(once.map(line => priceByLine.get(line.lineKey)!.priceEntryId))}`
          : `price-list:${priceListId}`,
      priceContextDigest,
      classMapRevision: cfg.classMapRevision,
    },
    lines: planLines,
    baseline: {
      amountBasis: 'exclusive',
      deliverySelectionRef,
      feeLines: [],
      delivery: delivery(baselineMinor),
    },
    ...(candidate ? { selected: {
      amountBasis: 'exclusive' as const, deliverySelectionRef, feeLines: [],
      delivery: delivery(resolved!.shippingGrossMinor),
      adjustments: [{ amountOffMinor: candidate.amountOffMinor, adjustmentRef: candidate.promotionId,
        evidenceRef: sha256(candidate), appliesTo: candidate.appliesTo, target: { lineKeys: once.map(line => line.lineKey) } }],
    } } : {}),
  };
  const planned = planCommerceQuoteMoneyV2(planInput);
  if (planned.kind !== 'planned') throw new Error('starter_quote_unavailable');
  const shippingMinor = planned.winner.delivery[0]!.amountMinor;
  const discounts = planned.winner.adjustments.length && candidate ? [candidate] : [];
  const discountMinor = discounts[0]?.amountOffMinor ?? 0;

  function componentFacts(key: string) {
    const part = components.get(key);
    if (!part) return {};
    return { catalogFacts: {
      version: 'catalog_facts_v1' as const, mode: 'subscription' as const,
      skuId: part.skuId, documentRevisionId: part.documentRevisionId, documentDigest: part.documentDigest,
      resolvedPriceEntryId: part.basePriceEntryId, basePriceEntryId: part.basePriceEntryId,
      atTime, currency: config.market.currency, baseUnitAmountMinor: part.baseUnitAmountMinor,
      resolvedUnitAmountMinor: part.unitNetMinor, resolvedLineAmountMinor: part.unitNetMinor * part.quantity,
    } };
  }
  // Net estimate until the request names the street, city, state and postal code. Tax follows the address.
  if (!hasDestination) {
    const currency = config.market.currency;
    const money = (amountMinor: number) => ({ amountMinor, currency });
    const lines = items.map((line) => {
      const unitMinor = priceByLine.get(line.lineKey)!.unitPriceMinor;
      const lineMinor = unitMinor * line.quantity;
      const product = products.find(item => item.sku === line.sku)
        ?? config.offer.products.find(item => item.sku === line.sku);
      return {
        sku: line.sku,
        productSlug: product?.slug ?? line.sku.toLowerCase().replace(/[^a-z0-9-]+/g, '-'),
        quantity: line.quantity,
        ...componentFacts(line.lineKey),
        unitPriceGross: money(unitMinor),
        lineSubtotalGross: money(lineMinor),
        tax: {
          included: false as const,
          country,
          category: config.purchase.tax.category,
          vatRateBps: 0,
          legalBasis: config.purchase.tax.legalBasis,
          netAmount: money(lineMinor),
          vatAmount: money(0),
          grossAmount: money(lineMinor),
        },
      };
    });
    const netTotalMinor = subtotalMinor - discountMinor + shippingMinor;
    if (!Number.isSafeInteger(subtotalMinor) || !Number.isSafeInteger(netTotalMinor) || netTotalMinor < 0) {
      throw new Error('starter_quote_unavailable');
    }
    return {
      contractVersion: COMMERCE_CONTRACT_VERSION,
      quote: {
        currency,
        taxIncluded: false,
        lines,
        discounts,
        context: {
          ...(offerContext ?? {}),
          ...bundleContext,
          ...(bundle?.edit ? {
            pricingMode: 'net_fixed', exclusiveOffer: sha256({ requestIdentity, priceContextDigest }),
            reviewExpiresAt: new Date(Date.parse(atTime) + 20 * 60_000).toISOString(),
            ...(cfg.channelKey === referenceCardProvider ? { paymentChannel: cfg.channelKey, paymentScope: mixedPaymentScope(config) }
              : bindings.offline ? { paymentChannel: 'offline_card' } : {}),
          } : {}),
          ...(selection ? { purchaseSelection: selection } : {}),
          ...(effectiveShippingTerms ? { shippingTerms: effectiveShippingTerms } : {}),
          mode: cart.mode,
          cadenceDays: cart.cadenceDays,
          promoCodes: [],
          starterRequest: requestIdentity,
          amountBasis: 'exclusive',
        },
        subtotalGross: money(subtotalMinor),
        discountTotalGross: money(discountMinor),
        ...(shippingMinor > 0 ? { shippingGross: money(shippingMinor) } : {}),
        netTotal: money(netTotalMinor),
        taxTotal: money(0),
        totalGross: money(netTotalMinor),
      },
    };
  }

  const subCheck = validateSubdivisionCode(country, payload.subdivisionCode);
  if (!subCheck.ok || !subCheck.value) throw new Error('starter_input_invalid');
  const { state, jurisdiction } = normalizeUsSubdivision(subCheck.value);

  const capabilities = destinationV2Capabilities({
    rail: 'native',
    installed: true,
    issuanceEnabled: true,
    privacyRegistry: bindings.privacyRegistry,
  });
  if (!capabilities.destinationAddressV2.available) {
    throw new Error('starter_quote_unavailable');
  }

  // Resolve owner: authenticated customer uses their own client/principal; guest uses installation guest-quote owner.
  const ownerIds = actor.customerRef && actor.principalRef
    ? { clientId: actor.customerRef, principalRef: actor.principalRef }
    : await ensureGuestQuoteOwner(bindings.pool, cfg.installationRef);

  const scopeRef = deterministicUuid('starter-quote-v2-scope', `${cfg.installationRef}:${requestIdentity}`);
  const owner: QuoteOwnerContext = {
    installationRef: cfg.installationRef,
    clientId: ownerIds.clientId,
    principalRef: ownerIds.principalRef,
    scopeRef,
  };
  const destinationCtx: DestinationContextV2 = {
    clientId: owner.clientId,
    scopeRef: owner.scopeRef,
    owner: {
      installationRef: owner.installationRef,
      principalKind: 'customer',
      principalRef: owner.principalRef,
      customerOrSessionRef: owner.clientId,
    },
  };

  // Whole-second UTC instants required by the tax adapter. PostgreSQL judges the cutoff.
  const wholeSecond = (at: string) => Math.floor(Date.parse(at) / 1000) * 1000;
  const taxDate = new Date(wholeSecond(taxTime)).toISOString();
  const quoteCutoff = new Date(wholeSecond(atTime) + 20 * 60_000).toISOString();

  const recipientName = `${String(payload.firstName ?? 'Guest').trim() || 'Guest'} ${String(payload.lastName ?? 'Customer').trim() || 'Customer'}`.trim();
  const contactPhone = String(payload.phone ?? '+12125550100').trim() || '+12125550100';
  const line2 = typeof payload.line2 === 'string' && payload.line2.trim() ? payload.line2.trim() : undefined;
  const contactEmail = typeof payload.email === 'string' && payload.email.trim() ? payload.email.trim().toLowerCase() : undefined;

  const evaluationKey = sha256({
    requestIdentity,
    priceContextDigest,
    shippingMinor,
    state,
    taxDate,
  }).slice(0, 48);

  const rail = {
    installationRef: cfg.installationRef,
    channelKey: cfg.channelKey,
    methodKey: 'card',
    providerKey: cfg.providerKey,
    accountRef: cfg.paymentAccountRef,
    mode: cfg.mode,
    currency: config.market.currency,
  };
  const range = { minMinor: 50, maxMinor: 99_999_999 };
  const scope = {
    adapter: 'stripeTax' as const,
    adapterVersion: '1' as const,
    accountRef: cfg.accountRef,
    mode: cfg.mode,
  };

  const destinationPort = createPostgresDestinationPortV2(bindings.pool);
  const deps: DbBackedCommerceQuotePortV2Deps = {
    lane: bindings.lane,
    privacyRegistry: bindings.privacyRegistry,
    destination: destinationPort,
    clockToleranceMs: 5000,
    readLimits: bindCommerceMoneyLimitsV2Reader(bindings.pool, rail),
    async snapshotCommand(_owner, req) {
      const requestKey = `dst-${req.key}`.slice(0, 120);
      const addr = {
        line1,
        ...(line2 ? { line2 } : {}),
        city,
        postalCode,
        countryCode: country,
        subdivisionCode: state,
      };
      const contact = {
        recipientName,
        contactPhone,
        ...(contactEmail ? { contactEmail } : {}),
      };
      const original = { address: addr, contact };
      const validated = {
        policyRef: 'starter-us-address-policy',
        policyRevision: cfg.policyRevision,
        address: addr,
        contact,
        classificationKeys: ['residential'],
      };
      const requestDigest = sha256([
        'commerce.destination.request.v2',
        {
          dialect: 'commerce.destination.snapshot.v2',
          owner: destinationCtx.owner,
          requestKey,
          purpose: 'checkout',
          scopeRef: owner.scopeRef,
          original,
        },
      ]);
      return {
        dialect: 'commerce.destination.snapshot.v2',
        requestKey,
        requestDigest,
        purpose: 'checkout',
        scopeRef: owner.scopeRef,
        original,
        validated,
      };
    },
    async readPlan() {
      return {
        planInput,
        catalogueEvidenceRef: `starter-catalogue:${config.id}`,
        service: {
          deliverySelectionRef,
          providerRef: cfg.providerKey,
          carrierRef: cfg.carrierRef,
          serviceRef: cfg.serviceRef,
          servicePolicyRevision: cfg.policyRevision,
          adapterRevision: '1',
        },
        rail,
        bounds: { rail: range, wire: range, order: range, intent: range, attempt: range, capture: range },
        taxDate,
        quoteCutoff,
      };
    },
    exclusive: {
      adapter: bindings.taxAdapter,
      scope,
      recovery: null,
      isDefinitive: () => true,
      readCoverage: (installationRef, accountRef) =>
        readInstalledTaxCoverage(bindings.pool, installationRef, accountRef),
      async readTaxFacts(_owner, plan) {
        const required = [
          ...plan.lines.map(line => ({
            target: { kind: 'line' as const, key: line.lineKey },
            jurisdiction,
            taxKind: 'sales_tax',
            level: 'state' as const,
            sourcing: 'destination' as const,
          })),
          ...plan.winner.delivery.map(bucket => ({
            target: { kind: 'delivery' as const, key: bucket.bucketKey },
            jurisdiction,
            taxKind: 'sales_tax',
            level: 'state' as const,
            sourcing: 'destination' as const,
          })),
        ];
        return {
          market: cfg.market,
          shipFromRef: cfg.shipFromRef,
          policyRevision: cfg.policyRevision,
          required,
        };
      },
    },
  };

  const port = createDbBackedCommerceQuotePortV2(deps);
  const v2Request: CommerceQuoteV2Request = {
    key: evaluationKey,
    purpose: 'final',
    mode: cart.mode,
    ...(cart.mode === 'subscription' ? { cadence: { schemaVersion: 1, kind: 'fixed_days' as const, days: cart.cadenceDays! } } : {}),
    lines: selection ? items : cart.lines.map(line => ({ sku: line.sku, quantity: line.quantity })),
    deliverySelector: deliverySelectionRef,
    paymentSelector: `${cfg.channelKey}:card`,
  };
  const outcome = await port.createQuote(owner, v2Request);
  if (outcome.kind !== 'quoted') {
    throw new ExclusiveQuoteRefusal(outcome.code || 'starter_quote_unavailable', outcome.field, evaluationKey);
  }
  bindings.linkCalculationId?.(outcome.quote.taxEvidence.calculationId, evaluationKey);
  const taxPostingSnapshot = bindings.getPostingSnapshot?.(
    outcome.quote.taxEvidence.calculationId,
    outcome.quote.taxEvidence.evidenceDigest,
  ) ?? (bindings.getPostingSnapshot ? await readTaxPostingSnapshot(bindings.pool, outcome.quote) : undefined);
  if (bindings.getPostingSnapshot && !taxPostingSnapshot) throw new Error('starter_quote_unavailable');
  return projectCommerceQuoteV2ToV0({
    componentFacts,
    v2: outcome.quote,
    discounts,
    shippingTerms: effectiveShippingTerms,
    config,
    products,
    mode: cart.mode,
    cadenceDays: cart.cadenceDays,
    starterRequest: requestIdentity,
    country,
    subdivisionCode: state,
    atTime,
    ...(derivedFactsByLine.size > 0 ? { derivedFactsByLine } : {}),
    offerContext: discounts.length || selection ? {
      ...offerContext, ...bundleContext, exclusiveOffer: exclusiveOfferDigest(requestIdentity, priceContextDigest, outcome.quote),
      ...(selection ? { purchaseSelection: selection, reviewExpiresAt: outcome.quote.taxEvidence.expiresAt,
        ...(cfg.channelKey === referenceCardProvider ? { paymentChannel: cfg.channelKey, paymentScope: rail }
          : bindings.offline ? { paymentChannel: 'offline_card' } : {}) } : {}),
    } : offerContext,
    ...(taxPostingSnapshot ? { taxPostingSnapshot } : {}),
  });
}

export interface SubscriptionTaxDestination {
  readonly destinationId: string;
  readonly recipientName: string;
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  readonly postalCode: string;
  readonly countryCode: string;
  readonly subdivisionCode: string;
  readonly contactPhone: string;
}

// Both the live subscription and a frozen renewal order resolve the state
// for their exact destination. Only the initial order is shared by siblings.
async function destinationSubdivision(db: NativeCheckoutQuery, subscriptionId: string, destinationId: string) {
  const matchedEvent = (await db.query(
    `SELECT payload->>'subdivisionCode' AS subdivision_code
       FROM public.subscription_events
      WHERE subscription_id = $1::uuid
        AND event_type = 'subscription.destination_subdivision_updated'
        AND payload->>'futureDestinationId' = $2
      ORDER BY occurred_at DESC, id DESC
      LIMIT 1`,
    [subscriptionId, destinationId],
  )).rows[0];
  let subdivisionCode: string | null = null;
  if (matchedEvent && typeof matchedEvent.subdivision_code === 'string' && matchedEvent.subdivision_code.trim()) {
    subdivisionCode = matchedEvent.subdivision_code.trim().toUpperCase();
  }
  if (!subdivisionCode) {
    const initialRow = (await db.query(
      `SELECT o.metadata#>>'{quoteSnapshot,quote,context,subdivisionCode}' AS subdivision_code
         FROM public.subscription_activations a
         JOIN public.commerce_orders o ON o.id = a.order_id
        WHERE (a.subscription_id = $1::uuid
          OR a.order_id = (public.subscription_renewal_purchase_terms($1::uuid)#>>'{purchaseGroup,orderId}')::uuid)
          AND a.state = 'active'
          AND public.commerce_read_destination('order', a.order_id)->>'destinationId' = $2
        ORDER BY a.activated_at DESC NULLS LAST, a.declared_at DESC
        LIMIT 1`,
      [subscriptionId, destinationId],
    )).rows[0];
    if (typeof initialRow?.subdivision_code === 'string' && initialRow.subdivision_code.trim()) {
      subdivisionCode = initialRow.subdivision_code.trim().toUpperCase();
    }
  }
  return subdivisionCode;
}

/** Resolve a subscription's current shipping destination and US subdivisionCode for dynamic renewal tax. */
export async function resolveSubscriptionDestinationForTax(
  db: NativeCheckoutQuery,
  subscriptionId: string,
  frozenOrderId?: string,
): Promise<SubscriptionTaxDestination | null> {
  const destRow = (await db.query(
    frozenOrderId ? "SELECT public.commerce_read_destination('order', $1::uuid) AS destination"
      : "SELECT public.commerce_read_destination('subscription', $1::uuid) AS destination",
    [frozenOrderId ?? subscriptionId],
  )).rows[0];
  const dest = destRow?.destination;
  if (!dest || typeof dest !== 'object' || Array.isArray(dest)) return null;
  const doc = dest as { destinationId?: unknown; address?: Record<string, unknown> };
  const destinationId = typeof doc.destinationId === 'string' ? doc.destinationId : null;
  const addr = doc.address;
  if (!destinationId || !addr || typeof addr !== 'object') return null;

  const subdivisionCode = await destinationSubdivision(db, subscriptionId, destinationId);
  if (!subdivisionCode) return null;

  const countryCode = typeof addr.country === 'string' ? addr.country.trim().toUpperCase() : 'US';
  const subCheck = validateSubdivisionCode(countryCode, subdivisionCode);
  if (!subCheck.ok || !subCheck.value) return null;

  return {
    destinationId,
    recipientName: typeof addr.recipientName === 'string' && addr.recipientName.trim() ? addr.recipientName.trim() : 'Subscriber',
    line1: typeof addr.line1 === 'string' ? addr.line1.trim() : '',
    ...(typeof addr.line2 === 'string' && addr.line2.trim() ? { line2: addr.line2.trim() } : {}),
    city: typeof addr.city === 'string' ? addr.city.trim() : '',
    postalCode: typeof addr.postalCode === 'string' ? addr.postalCode.trim() : '',
    countryCode,
    subdivisionCode: normalizeUsSubdivision(subCheck.value).state,
    contactPhone: typeof addr.contactPhone === 'string' && addr.contactPhone.trim() ? addr.contactPhone.trim() : '+12125550100',
  };
}

/** Resolve the frozen subdivisionCode for a renewal order's destination without locking the mutable subscription row. */
export async function resolveOrderDestinationSubdivision(
  db: NativeCheckoutQuery,
  orderId: string,
  subscriptionId: string,
): Promise<string | null> {
  const destRow = (await db.query(
    "SELECT public.commerce_read_destination('order', $1::uuid) AS destination",
    [orderId],
  )).rows[0];
  const dest = destRow?.destination;
  if (!dest || typeof dest !== 'object' || Array.isArray(dest)) return null;
  const doc = dest as { destinationId?: unknown; address?: Record<string, unknown> };
  const destinationId = typeof doc.destinationId === 'string' ? doc.destinationId : null;
  const addr = doc.address;
  if (!destinationId || !addr || typeof addr !== 'object') return null;

  const subdivisionCode = await destinationSubdivision(db, subscriptionId, destinationId);
  if (!subdivisionCode) return null;
  const countryCode = typeof addr.country === 'string' ? addr.country.trim().toUpperCase() : 'US';
  const subCheck = validateSubdivisionCode(countryCode, subdivisionCode);
  if (!subCheck.ok || !subCheck.value) return null;
  return normalizeUsSubdivision(subCheck.value).state;
}

/** Compose a dynamic tax port for US net_fixed subscription renewals using agreed locked unit prices and current destination. */
export function createUsRenewalDynamicTaxPort(input: {
  pool: Pool;
  lane: TaxCalculationTransactionLane;
  privacyRegistry: PersonalDataContributorRegistry<PgQueryExecutor>;
  config: StoreConfig;
  taxLifecycle: UsTaxLifecycleBridge;
  now?: () => Date;
}): RenewalDynamicTaxPort {
  const { pool, lane, privacyRegistry, config, taxLifecycle } = input;
  const cfg = config.purchase.taxExclusive;
  if (!cfg) throw new Error('starter_exclusive_tax_config_required');

  return {
    async quote({ snapshot, evaluationKey, occurredAt }): Promise<RenewalDynamicTaxResult> {
      try {
        const destination = await resolveSubscriptionDestinationForTax(pool, snapshot.subscriptionId);
        if (!destination) {
          return { kind: 'unavailable', reason: 'tax_destination_unavailable' };
        }
        const { state, jurisdiction } = normalizeUsSubdivision(destination.subdivisionCode);

        const clientRow = (await pool.query<{ id: string; principal_id: string | null; email: string | null }>(
          'SELECT id, principal_id, email FROM public.clients WHERE id = $1::uuid LIMIT 1',
          [snapshot.clientId],
        )).rows[0];
        const ownerIds = clientRow?.principal_id
          ? { clientId: snapshot.clientId, principalRef: clientRow.principal_id }
          : await ensureGuestQuoteOwner(pool, cfg.installationRef);

        const occurredMs = typeof occurredAt === 'string' ? Date.parse(occurredAt) : Number.NaN;
        const baseNowMs = Number.isFinite(occurredMs) ? occurredMs : (input.now ? input.now().getTime() : Date.now());
        const nowMs = Math.floor(baseNowMs / 1000) * 1000;
        const taxDate = new Date(nowMs).toISOString();
        const quoteCutoff = new Date(nowMs + 20 * 60_000).toISOString();
        // Replaying the same occurrence must find its seal. A later retry has its own occurrence time.
        const attemptKey = sha256({
          evaluationKey,
          destinationId: destination.destinationId,
          state,
          taxDate,
          occurredAt: occurredAt ?? taxDate,
        }).slice(0, 48);

        const scopeRef = deterministicUuid('starter-renewal-tax-scope', `${cfg.installationRef}:${attemptKey}`);
        const owner: QuoteOwnerContext = {
          installationRef: cfg.installationRef,
          clientId: ownerIds.clientId,
          principalRef: ownerIds.principalRef,
          scopeRef,
        };
        const destinationCtx: DestinationContextV2 = {
          clientId: owner.clientId,
          scopeRef: owner.scopeRef,
          owner: {
            installationRef: owner.installationRef,
            principalKind: 'customer',
            principalRef: owner.principalRef,
            customerOrSessionRef: owner.clientId,
          },
        };

        const priceListRow = (await pool.query<{ price_list_id: string; grouped: boolean }>(
          `SELECT COALESCE(
              (SELECT price_list_id FROM public.subscriptions WHERE id = $1::uuid),
              (SELECT id FROM public.price_lists WHERE status = 'active' AND currency = $2 AND region_code = $3 AND amount_basis = 'tax_exclusive' ORDER BY valid_from DESC LIMIT 1)
            ) AS price_list_id, public.subscription_renewal_purchase_terms($1::uuid) ? 'purchaseGroup' AS grouped`,
          [snapshot.subscriptionId, snapshot.pricingSnapshot.currency, destination.countryCode],
        )).rows[0];
        const priceListId = priceListRow?.price_list_id ?? deterministicUuid('starter-renewal-price-list', snapshot.subscriptionId);

        const shippingMinor = snapshot.pricingSnapshot.shippingAmountMinor;
        const deliverySelectionRef = `starter-delivery:${cfg.carrierRef}:${cfg.serviceRef}`;
        const priceContextDigest = sha256({
          renewalIdentityKey: evaluationKey,
          priceListId,
          lines: snapshot.orderSnapshot.lines.map(line => ({
            sku: line.sku,
            quantity: line.quantity,
            unitMinor: line.unitAmountMinor,
          })),
        });

        const rail = {
          installationRef: cfg.installationRef,
          channelKey: cfg.channelKey,
          methodKey: 'card',
          providerKey: cfg.providerKey,
          accountRef: cfg.paymentAccountRef,
          mode: cfg.mode,
          currency: snapshot.pricingSnapshot.currency,
        };
        const range = { minMinor: 50, maxMinor: 99_999_999 };
        const scope = {
          adapter: 'stripeTax' as const,
          adapterVersion: '1' as const,
          accountRef: cfg.accountRef,
          mode: cfg.mode,
        };
        const destinationPort = createPostgresDestinationPortV2(pool);
        const deps: DbBackedCommerceQuotePortV2Deps = {
          lane,
          privacyRegistry,
          destination: destinationPort,
          clockToleranceMs: 5000,
          readLimits: bindCommerceMoneyLimitsV2Reader(pool, rail),
          async snapshotCommand(_owner, req) {
            const requestKey = `rdst-${sha256(req.key).slice(0, 48)}`;
            const addr = {
              line1: destination.line1,
              ...(destination.line2 ? { line2: destination.line2 } : {}),
              city: destination.city,
              postalCode: destination.postalCode,
              countryCode: destination.countryCode,
              subdivisionCode: state,
            };
            const contact = {
              recipientName: destination.recipientName,
              contactPhone: destination.contactPhone,
              ...(clientRow?.email ? { contactEmail: clientRow.email.trim().toLowerCase() } : {}),
            };
            const original = { address: addr, contact };
            const validated = {
              policyRef: 'starter-us-address-policy',
              policyRevision: cfg.policyRevision,
              address: addr,
              contact,
              classificationKeys: ['residential'],
            };
            const requestDigest = sha256([
              'commerce.destination.request.v2',
              {
                dialect: 'commerce.destination.snapshot.v2',
                owner: destinationCtx.owner,
                requestKey,
                purpose: 'checkout',
                scopeRef: owner.scopeRef,
                original,
              },
            ]);
            return {
              dialect: 'commerce.destination.snapshot.v2',
              requestKey,
              requestDigest,
              purpose: 'checkout',
              scopeRef: owner.scopeRef,
              original,
              validated,
            };
          },
          async readPlan() {
            // Preserve the subscription's agreed net_fixed unit prices even if catalogue SKUs were repriced!
            const planLines: PlanCommerceQuoteMoneyV2Input['lines'] = snapshot.orderSnapshot.lines.map((line, index) => ({
              lineKey: `line-${index + 1}`,
              sourceOrdinal: line.lineOrdinal,
              sku: line.sku,
              mode: 'subscription',
              quantity: line.quantity,
              unitBasisMinor: line.unitAmountMinor,
              amountKind: 'net',
              taxClassKey: cfg.defaultTaxClassKey,
              assignmentRef: `assign:sku:${line.sku}`,
            }));
            const delivery: PlanCommerceQuoteMoneyV2Input['baseline']['delivery'] = [{
              bucketKey: 'shipping-1',
              kind: 'shipping',
              taxClassKey: cfg.shippingTaxClassKey,
              assignmentRef: `assign:shipping:${cfg.serviceRef}`,
              carrierRef: cfg.carrierRef,
              serviceRef: cfg.serviceRef,
              cost: { ref: `cost:${cfg.serviceRef}`, currency: snapshot.pricingSnapshot.currency, amountMinor: shippingMinor },
              separatelyStated: true,
              amountMinor: shippingMinor,
            }];
            const planInput: PlanCommerceQuoteMoneyV2Input = {
              currency: snapshot.pricingSnapshot.currency,
              listBasis: 'exclusive',
              engine: 'promotion-engine.v2',
              price: {
                priceListRef: priceListId,
                // The claim checks this sealed reference under the subscription lock.
                priceEvidenceRef: priceListRow?.grouped || snapshot.pricingSnapshot.linePricing?.some(line => line.quoteLine.bundleAllocation)
                  ? `${evaluationKey}:v${snapshot.templateSnapshot.version}:${destination.destinationId}`
                  : `subscription-locked:${snapshot.subscriptionId}:v${snapshot.templateSnapshot.version}`,
                priceContextDigest,
                classMapRevision: cfg.classMapRevision,
              },
              lines: planLines,
              baseline: {
                amountBasis: 'exclusive',
                deliverySelectionRef,
                feeLines: [],
                delivery,
              },
            };
            return {
              planInput,
              catalogueEvidenceRef: `starter-catalogue:${config.id}`,
              service: {
                deliverySelectionRef,
                providerRef: cfg.providerKey,
                carrierRef: cfg.carrierRef,
                serviceRef: cfg.serviceRef,
                servicePolicyRevision: cfg.policyRevision,
                adapterRevision: '1',
              },
              rail,
              bounds: { rail: range, wire: range, order: range, intent: range, attempt: range, capture: range },
              taxDate,
              quoteCutoff,
            };
          },
          exclusive: {
            adapter: taxLifecycle.taxAdapter,
            scope,
            recovery: null,
            isDefinitive: () => true,
            readCoverage: (installationRef, accountRef) =>
              readInstalledTaxCoverage(pool, installationRef, accountRef),
            async readTaxFacts(_owner, plan) {
              const required = [
                ...plan.lines.map(line => ({
                  target: { kind: 'line' as const, key: line.lineKey },
                  jurisdiction,
                  taxKind: 'sales_tax',
                  level: 'state' as const,
                  sourcing: 'destination' as const,
                })),
                ...plan.winner.delivery.map(bucket => ({
                  target: { kind: 'delivery' as const, key: bucket.bucketKey },
                  jurisdiction,
                  taxKind: 'sales_tax',
                  level: 'state' as const,
                  sourcing: 'destination' as const,
                })),
              ];
              return {
                market: cfg.market,
                shipFromRef: cfg.shipFromRef,
                policyRevision: cfg.policyRevision,
                required,
              };
            },
          },
        };

        const port = createDbBackedCommerceQuotePortV2(deps);
        const v2Request: CommerceQuoteV2Request = {
          key: attemptKey,
          purpose: 'final',
          mode: 'subscription',
          cadence: { schemaVersion: 1, kind: 'fixed_days', days: snapshot.templateSnapshot.cadenceDays },
          lines: snapshot.orderSnapshot.lines.map(line => ({ sku: line.sku, quantity: line.quantity })),
          deliverySelector: deliverySelectionRef,
          paymentSelector: `${cfg.channelKey}:card`,
        };
        const outcome = await port.createQuote(owner, v2Request);
        if (outcome.kind !== 'quoted') {
          return { kind: 'unavailable', reason: outcome.code || 'tax_calculation_unavailable' };
        }
        const calculationId = outcome.quote.taxEvidence.calculationId;
        taxLifecycle.linkCalculationId(calculationId, attemptKey);
        const accepted = taxLifecycle.getAcceptedByCalculationId(calculationId)
          ?? taxLifecycle.getAcceptedByEvidenceDigest(outcome.quote.taxEvidence.evidenceDigest);
        const taxPostingSnapshot = accepted
          ? buildTaxPostingSnapshot(accepted)
          : await readTaxPostingSnapshot(pool, outcome.quote);
        if (!taxPostingSnapshot) {
          return { kind: 'unavailable', reason: 'tax_calculation_evidence_missing' };
        }
        return {
          kind: 'quoted',
          tax: {
            taxAmountMinor: outcome.quote.taxTotal,
            taxCalculationId: calculationId,
            taxCalculationRef: taxPostingSnapshot.calculationRef,
            taxCalculationExpiresAt: taxPostingSnapshot.expiresAt,
            taxEvidenceDigest: taxPostingSnapshot.evidenceDigest,
            taxPostingSnapshot,
          },
        };
      } catch {
        return { kind: 'unavailable', reason: 'tax_calculation_unavailable' };
      }
    },
  };
}
