import type { CreateExclusiveQuoteResponse, NativeAcquisitionCheckoutPool, NativeCheckoutAnyDraftRequest, NativeCheckoutAnyDraftResponse, NativeCheckoutDraftRequest, NativeCheckoutDraftResponse, NativeCheckoutExclusiveDraftRequest, NativeCheckoutExclusiveDraftResponse, NativeCheckoutQuery } from '@openlup/platform/commerce/server/native-checkout';
import * as promotions from '@openlup/platform/promotions';
import * as checkout from '@openlup/platform/commerce/server/native-checkout';
import type { Pool } from 'pg';
import type { AcquisitionFinancialPolicy, CommerceQuoteDiscount, CreateQuoteResponse } from '@openlup/platform/pricing';
import type { PromotionRow } from '@openlup/core/promo';
import { activateNativePurchaseWithRenewal, createPostgresNativeCheckoutSubscriptionPort, type GovernedPricingMode, type NativeRenewalPurchaseFacts } from '@openlup/platform/subscriptions';
import type { RenewalRetainedTerms } from '@openlup/platform/subscriptions/contracts';
import { parseShippingTerms, resolveThresholdShipping, type ShippingTerms } from '@openlup/platform/shipping';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';

type AcceptedQuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;

export interface StoredTermsDisclosure {
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly pricingMode: GovernedPricingMode;
  readonly acceptedAt: string;
}

export interface SubscriptionTermsAcceptanceRecord {
  readonly id: string;
  readonly clientId: string;
  readonly orderId: string | null;
  readonly subscriptionId: string | null;
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly pricingMode: GovernedPricingMode;
  readonly acceptedAt: string;
  readonly createdAt: string;
  readonly replayed?: boolean;
}

export async function recordSubscriptionTermsAcceptance(
  db: NativeCheckoutQuery,
  input: {
    clientId: string;
    orderId: string | null;
    subscriptionId: string | null;
    disclosureVersion: string;
    renderedDisclosure: string;
    pricingMode: GovernedPricingMode;
    acceptedAt: string;
  },
): Promise<SubscriptionTermsAcceptanceRecord> {
  const { rows } = await db.query(
    `SELECT public.subscription_terms_acceptance_record(
       $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::timestamptz
     ) AS row`,
    [
      input.clientId,
      input.orderId,
      input.subscriptionId,
      input.disclosureVersion,
      input.renderedDisclosure,
      input.pricingMode,
      input.acceptedAt,
    ],
  );
  return rows[0]?.row as SubscriptionTermsAcceptanceRecord;
}

export async function listSubscriptionTermsAcceptances(
  db: NativeCheckoutQuery,
  input: {
    clientId: string;
    orderId?: string | null;
    subscriptionId?: string | null;
  },
): Promise<SubscriptionTermsAcceptanceRecord[]> {
  const { rows } = await db.query(
    `SELECT public.subscription_terms_acceptance_list($1::uuid, $2::uuid, $3::uuid) AS rows`,
    [input.clientId, input.orderId ?? null, input.subscriptionId ?? null],
  );
  const value = rows[0]?.rows;
  return Array.isArray(value) ? (value as SubscriptionTermsAcceptanceRecord[]) : [];
}

function readStoredTermsDisclosure(snapshot: AcceptedQuoteSnapshot): StoredTermsDisclosure | null {
  const ctx = snapshot.quote.context as Record<string, unknown> | undefined;
  const raw = ctx?.termsDisclosure;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.disclosureVersion !== 'string'
    || typeof record.renderedDisclosure !== 'string'
    || (record.pricingMode !== 'net_fixed' && record.pricingMode !== 'gross_fixed')
    || typeof record.acceptedAt !== 'string') {
    return null;
  }
  return {
    disclosureVersion: record.disclosureVersion,
    renderedDisclosure: record.renderedDisclosure,
    pricingMode: record.pricingMode,
    acceptedAt: record.acceptedAt,
  };
}

/** Local integration seam until the installed predecessor's API is frozen. */
export interface AcquisitionPredecessors {
  eligibility(db: NativeCheckoutQuery): { resolve(email: string | null): Promise<{ clientId: string | null }> };
  checkout(db: NativeAcquisitionCheckoutPool, options: { regionCode: string; financialPolicy: AcquisitionFinancialPolicy<PromotionRow>;
    isAcquisitionDiscount(discount: CommerceQuoteDiscount): boolean }): {
    createOrderDraft(request: NativeCheckoutDraftRequest, identity: { clientId: string }): Promise<NativeCheckoutDraftResponse>;
    createOrderDraft(request: NativeCheckoutExclusiveDraftRequest, identity: { clientId: string }): Promise<NativeCheckoutExclusiveDraftResponse>;
    createOrderDraft(request: NativeCheckoutAnyDraftRequest, identity: { clientId: string }): Promise<NativeCheckoutAnyDraftResponse>;
  };
}

/** No lower-level draft fallback: acquisition admission must retain its transaction. */
export function installedAcquisitionPredecessors(): AcquisitionPredecessors {
  const eligibility = (promotions as unknown as { createPostgresQuoteCustomerEligibility?: AcquisitionPredecessors['eligibility'] }).createPostgresQuoteCustomerEligibility;
  const draft = (checkout as unknown as { createPostgresAcquisitionCheckoutPersistence?: AcquisitionPredecessors['checkout'] }).createPostgresAcquisitionCheckoutPersistence;
  return {
    eligibility(db) {
      if (!eligibility) throw new Error('starter_acquisition_eligibility_binding_required');
      return eligibility(db);
    },
    checkout(db, options) {
      if (!draft) throw new Error('starter_acquisition_admission_binding_required');
      return draft(db, options);
    },
  };
}

/** Accepted quote evidence is consumed through the installed retained-terms writer. */
export interface AcquisitionRenewalBinding {
  assertAvailable(acceptedQuote?: AcceptedQuoteSnapshot): void;
  activate(input: { orderId: string; acceptedQuote: AcceptedQuoteSnapshot; capturedReference: string;
    editWindowHours?: number;
    methodFacts: Pick<import('@openlup/platform/subscriptions').NativeRenewalPurchaseFacts,
      'authorizationRef' | 'unattendedChargeAuthorizedAt' | 'payerAccountRef' | 'methodRef' | 'methodEvidenceRef'>; stockSourceKey: string; templateId: string }): Promise<string>;
}
/** No allocated paid units or current configuration enter future renewal facts. */
export function createAcquisitionRenewalBinding(db: Pool): AcquisitionRenewalBinding {
  return {
    assertAvailable: retainedQuoteTerms,
    async activate(input) {
      const renewalTerms = retainedQuoteTerms(input.acceptedQuote);
      const quote = input.acceptedQuote.quote;
      const facts: NativeRenewalPurchaseFacts = { settlementChannelKey: 'sandbox', ...input.methodFacts,
        stockSourceKey: input.stockSourceKey, templateId: input.templateId, currency: quote.currency,
        cadenceDays: quote.context!.cadenceDays!, shippingAmountMinor: (quote.shippingGross?.amountMinor ?? 0) - (quote.shippingDiscountGross?.amountMinor ?? 0),
        acquisitionRef: (quote.context as NonNullable<typeof quote.context> & { acquisitionTerms: { sourcePromotionId: string } }).acquisitionTerms.sourcePromotionId,
        lines: quote.lines.map((line, index) => ({ lineOrdinal: index + 1, sku: line.sku,
          quantity: line.quantity, unitAmountMinor: line.unitPriceGross.amountMinor })), renewalTerms };
      return (await activateNativePurchaseWithRenewal(db, { orderId: input.orderId,
        idempotencyKey: `activate:${input.orderId}`, capturedReference: input.capturedReference, facts,
        ...(input.editWindowHours === undefined ? {} : { editWindowHours: input.editWindowHours }) })).renewalAttachment;
    },
  };
}

const hasAcquisitionTerms = (snapshot: AcceptedQuoteSnapshot) =>
  (snapshot.quote.context as { acquisitionTerms?: unknown })?.acquisitionTerms;

/** Shared by sandbox capture and verified provider webhook activation. Validation precedes observation; activation follows ingress. */
export function createInitialPurchaseActivation(db: Pool, renewal: AcquisitionRenewalBinding = createAcquisitionRenewalBinding(db)) {
  const subscriptionHost = createPostgresNativeCheckoutSubscriptionPort(db);
  async function activateWithResult(
    input: Parameters<AcquisitionRenewalBinding['activate']>[0] & {
      currency: string;
      settlementChannelKey?: string;
      pricingMode?: GovernedPricingMode;
      clientId?: string;
    },
  ): Promise<{ renewalAttachment: string; subscriptionId: string | null } | undefined> {
    const cadenceDays = await subscriptionHost.readActivationCadenceDays(input.orderId);
    if (cadenceDays === null) return undefined;
    if (hasAcquisitionTerms(input.acceptedQuote)) {
      const { currency: _currency, settlementChannelKey: _channel, pricingMode: _mode, clientId: _clientId, ...acquisitionInput } = input;
      const renewalAttachment = await renewal.activate(acquisitionInput);
      return { renewalAttachment, subscriptionId: null };
    }
    const quote = input.acceptedQuote.quote;
    const quoteContext = quote.context as { shippingTerms?: ShippingTerms; pricingMode?: GovernedPricingMode } | undefined;
    const shippingTerms = quoteContext?.shippingTerms;
    const explicitPricingMode: GovernedPricingMode | undefined = input.pricingMode
      ?? quoteContext?.pricingMode
      ?? ((quote as { taxIncluded?: boolean }).taxIncluded === false ? 'net_fixed' : undefined);
    const facts: NativeRenewalPurchaseFacts = {
      settlementChannelKey: input.settlementChannelKey ?? 'sandbox',
      ...input.methodFacts,
      stockSourceKey: input.stockSourceKey,
      templateId: input.templateId,
      cadenceDays,
      currency: input.currency,
      shippingAmountMinor: (quote.shippingGross?.amountMinor ?? 0) - (quote.shippingDiscountGross?.amountMinor ?? 0),
      acquisitionRef: null,
      renewalTerms: {
        version: 'native.renewal-terms.v1',
        ...(explicitPricingMode ? { pricingMode: explicitPricingMode } : {}),
        ...(shippingTerms === undefined ? {} : { shippingTerms }),
      },
      lines: quote.lines.map((line, index) => ({
        lineOrdinal: index + 1,
        sku: line.sku,
        quantity: line.quantity,
        unitAmountMinor: line.unitPriceGross.amountMinor,
      })),
    };
    const result = await activateNativePurchaseWithRenewal(db, {
      orderId: input.orderId,
      idempotencyKey: `activate:${input.orderId}`,
      capturedReference: input.capturedReference,
      facts,
      ...(input.editWindowHours === undefined ? {} : { editWindowHours: input.editWindowHours }),
    });
    const subscriptionId = typeof result.activation.subscriptionId === 'string' ? result.activation.subscriptionId : null;
    const disclosure = readStoredTermsDisclosure(input.acceptedQuote);
    if (disclosure && subscriptionId) {
      const resolvedClientId = input.clientId ?? String(
        (await db.query('SELECT client_id FROM public.commerce_orders WHERE id = $1::uuid', [input.orderId])).rows[0]?.client_id ?? '',
      );
      if (resolvedClientId) {
        await recordSubscriptionTermsAcceptance(db, {
          clientId: resolvedClientId,
          orderId: input.orderId,
          subscriptionId,
          disclosureVersion: disclosure.disclosureVersion,
          renderedDisclosure: disclosure.renderedDisclosure,
          pricingMode: explicitPricingMode ?? disclosure.pricingMode,
          acceptedAt: disclosure.acceptedAt,
        });
      }
    }
    return { renewalAttachment: result.renewalAttachment, subscriptionId };
  }
  return {
    assertCaptureAvailable(snapshot: AcceptedQuoteSnapshot) {
      if (hasAcquisitionTerms(snapshot)) renewal.assertAvailable(snapshot);
    },
    activateWithResult,
    async activate(
      input: Parameters<AcquisitionRenewalBinding['activate']>[0] & {
        currency: string;
        settlementChannelKey?: string;
        pricingMode?: GovernedPricingMode;
        clientId?: string;
      },
    ): Promise<string | undefined> {
      return (await activateWithResult(input))?.renewalAttachment;
    },
  };
}

export function retainedQuoteTerms(snapshot?: AcceptedQuoteSnapshot): RenewalRetainedTerms {
  const quote = snapshot?.quote;
  const context = quote?.context as { mode?: string; cadenceDays?: number;
    shippingTerms?: unknown; acquisitionTerms?: { sourcePromotionId?: unknown; delivery2DiscountBps: number }; starterRenewalTerms?: RenewalRetainedTerms } | undefined;
  const terms = context?.starterRenewalTerms, marker = terms?.starterPack;
  let shipping;
  try { shipping = parseShippingTerms(context?.shippingTerms); } catch { throw new Error('starter_quote_refresh_required'); }
  if (!quote || context?.mode !== 'subscription' || !context.acquisitionTerms
    || typeof context.acquisitionTerms.sourcePromotionId !== 'string' || !context.acquisitionTerms.sourcePromotionId
    || terms?.version !== 'native.renewal-terms.v1'
    || canonicalCatalogDraftJson(terms.shippingTerms ?? null) !== canonicalCatalogDraftJson(shipping ?? null)
    || !marker || marker.starterIntervalDays !== context.cadenceDays
    || !terms.minimumPayableMinor || !terms.normalCadenceDays?.includes(marker.graduation.cadenceDays)
    || marker.delivery2.discountBps !== context.acquisitionTerms.delivery2DiscountBps
    || marker.delivery2.basisSubtotalMinor !== quote.subtotalGross.amountMinor
    || !Number.isSafeInteger(marker.delivery2.discountMinor) || marker.delivery2.discountMinor < 0
    || marker.delivery2.basisSubtotalMinor - marker.delivery2.discountMinor < terms.minimumPayableMinor
    || (shipping && shipping.currency !== quote.currency)
    || (quote.shippingGross?.amountMinor ?? 0) !== (shipping ? resolveThresholdShipping(shipping, quote.subtotalGross.amountMinor - quote.discountTotalGross.amountMinor).grossMinor : 0)
    || (quote.shippingDiscountGross?.amountMinor ?? 0) !== 0
    || terms.linePricing?.length !== quote.lines.length || marker.graduation.lines.length !== quote.lines.length
    || quote.lines.some((line, index) => {
      const price = terms.linePricing![index], graduation = marker.graduation.lines[index];
      if (!price?.quoteLine || !graduation?.quoteLine) return true;
      const evidence = { ...price.quoteLine }, visible = { ...line };
      const catalog = evidence.catalogFacts as { version?: string } | undefined;
      delete evidence.catalogFacts;
      delete visible.catalogFacts;
      return price.sku !== line.sku || price.quantity !== line.quantity
        || price.unitAmountMinor !== line.unitPriceGross.amountMinor || price.isAddon !== false
        || graduation.sku !== line.sku || graduation.qty !== line.quantity || graduation.isAddon !== false
        || graduation.sortOrder !== index || catalog?.version !== 'catalog_facts_v2'
        || (line.catalogFacts !== undefined && canonicalCatalogDraftJson(price.quoteLine.catalogFacts) !== canonicalCatalogDraftJson(line.catalogFacts))
        || canonicalCatalogDraftJson(evidence) !== canonicalCatalogDraftJson(visible)
        || canonicalCatalogDraftJson(graduation.quoteLine) !== canonicalCatalogDraftJson(price.quoteLine);
    })) throw new Error('starter_quote_refresh_required');
  return terms;
}
