import { operationTypes } from '../shared/operation-types.ts';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import { assertGovernedSubscriptionOffer, GovernedSubscriptionPolicyError } from '@openlup/platform/subscriptions';
import type { RenewalRetainedTerms } from '@openlup/platform/subscriptions/contracts';
import { evaluatePromotionAdjustmentsV2 } from '@openlup/core/promo';
import type { CreateExclusiveQuoteResponse, NativeCheckoutQuery } from '@openlup/platform/commerce/server/native-checkout';
import { createHash } from 'node:crypto';
import { createPostgresCommerceQuoteCatalogReadPort, canonicalCatalogDraftJson, type NeutralSkuEnvelopeV1 } from '@openlup/platform/catalog';
import { createPostgresCommercePriceAuthorityReadPort } from '@openlup/platform/commerce/server/postgres';
import { createCommercePriceAuthorityPort, createDbBackedCommerceQuotePort, AcquisitionTermsError, CommerceQuoteError,
  ACQUISITION_TERMS_CAPABILITY, projectPublicQuoteSnapshot, acquisitionProjectionFreshness, projectAcquisitionTerms,
  type AcquisitionQuoteRequest, type ResolvedAcquisitionTerms, type CreateQuoteResponse } from '@openlup/platform/pricing';
import { createPostgresCommercePromoDataPort, createQuotePromoDiscounts, createQuotePromotionV2,
  createQuoteAutomaticPromotions, createQuotePromotionCodeAdjustments,
  createPromotionQuoteAcceptance, type PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import { verifyProductDocument, type MixedProductRead } from './editor-catalogue.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import { createQuoteShipping } from '../owned/quote-shipping.ts';
import { isQuoteRefusalCode } from '../owned/quote-copy.ts';
import { checkoutOfferContext, isPurchaseSelection, isRecord, parseCheckoutCart, starterQuoteCatalogMaxItems, validateCart, validateCheckoutCart, type OfferQuote, type PurchaseSelection } from '../shared/offer.ts';
import type { ActionContext } from './bindings.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { routes } from '../shared/routes.ts';
import { projectStarterQuoteView } from './quote-view.ts';
import type { AcquisitionPredecessors } from './acquisition-predecessors.ts';
import { executeUsExclusiveQuote, type UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';

export function isInclusiveQuoteSnapshot(snapshot: CreateQuoteResponse | CreateExclusiveQuoteResponse): snapshot is CreateQuoteResponse {
  return snapshot.quote.taxIncluded === true;
}

export function quoteDocumentVerifier(schemaId: string) {
  return async (value: unknown, envelope: NeutralSkuEnvelopeV1, mixed?: MixedProductRead) =>
    verifyProductDocument(value, envelope, schemaId, mixed);
}

interface Request extends AcquisitionQuoteRequest { checkout: Record<string, unknown>; pricingPolicy: typeof pricingPolicy; pricePolicyBasis?: unknown; renewalPolicy?: unknown; purchaseSelection?: PurchaseSelection }
export const pricingPolicy = { offerPolicyVersion: 'commerce.offer-policy.v2', promotionEngineVersion: 'promotion-engine.v2' } as const;
export const governedCheckoutRefusal = {
  ok: false, code: 'catalog_admission_quote_authority_required',
  message: 'Governed checkout is unavailable for this selection. Use a supported offer or replay the original request.',
} as const;
const acceptance = createPromotionQuoteAcceptance<Request>({ projectRequest: request => request });
const selectionReview = createPromotionQuoteAcceptance<Request>({ purpose: 'offer-review', projectRequest: request => request });
const digest = (value: unknown) => createHash('sha256').update(canonicalCatalogDraftJson(value)).digest('hex');
// Preserve existing technical refusals without accepting arbitrary prefixed messages.
const quoteErrorCodes = new Set(['cart_invalid','cart_configuration_changed','cart_empty','unknown_sku','quantity_invalid','duplicate_sku','minimum_units','maximum_units',
  'purchase_mode_unavailable', 'starter_input_invalid',
  'subscription_cadence_not_permitted', 'subscription_intro_or_trial_unsupported',
  'subscription_disclosure_required', 'subscription_disclosure_too_large', 'subscription_disclosure_mismatch', 'subscription_active_reprice_forbidden',
  'starter_promotion_codes_unsupported', 'starter_command_conflict', 'starter_quote_acceptance_key_required',
  'starter_acquisition_eligibility_binding_required', 'starter_acquisition_admission_binding_required',
  'catalog_authority_unavailable', 'catalog_authority_changed', 'catalog_revision_invalid', 'catalog_document_schema_invalid',
  'catalog_document_digest_mismatch', 'catalog_primary_trade_item_invalid', 'catalog_cursor_invalid', 'catalog_cardinality_exceeded']);

export function quoteFailure(error: unknown): string {
  if (error instanceof GovernedSubscriptionPolicyError) return error.code;
  if (error instanceof AcquisitionTermsError) return error.reason;
  if (error instanceof CommerceQuoteError && error.code === 'PRICE_NOT_CONFIGURED'
    && isQuoteRefusalCode(error.details.reason)) return error.details.reason;
  if (error instanceof Error && (isQuoteRefusalCode(error.message) || quoteErrorCodes.has(error.message))) return error.message;
  return 'starter_quote_unavailable';
}

type QuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;

export function createNativeQuoteService(db: NativeCheckoutQuery, predecessors: AcquisitionPredecessors, keyring?: PromotionAcceptanceKeyring, exclusiveTax?: UsExclusiveQuoteBindings) {
  async function quote(payload: Record<string, unknown>, context: ActionContext, replay?: QuoteSnapshot, atTime = new Date().toISOString(),
    offerContext?: ReturnType<typeof checkoutOfferContext>, options?: { requireDestination?: boolean }) {
    const config = context.config;
    const selected = parseCheckoutCart(config.id, payload.cart);
    if (!selected.ok) throw new Error(selected.issues[0]!.code);
    if (!operationTypes['offer.validate'].input.shape.promoCodes.safeParse(payload.promoCodes, { jitless: true }).success) throw new Error('starter_promotion_codes_unsupported');
    const contactEmail = context.actor.customerRef
      ? (await db.query('SELECT email FROM public.clients WHERE id=$1 AND principal_id=$2', [context.actor.customerRef,context.actor.principalRef])).rows[0]?.email
      : payload.email;
    const email = typeof contactEmail === 'string'
      ? context.actor.customerRef ? contactEmail : contactEmail.trim().toLowerCase()
      : null;
    const request: Request = { mode: selected.cart.mode, cadenceDays: selected.cart.cadenceDays,
      lines: selected.selection?.lines.map(({ sku, quantity, mode }) => ({ sku, quantity, modeAtLine: mode })) ?? selected.cart.lines,
      ...(selected.selection ? { purchaseSelection: selected.selection } : {}), promoCodes: [], pricingPolicy,
      ...(payload.acquisitionCapability === ACQUISITION_TERMS_CAPABILITY ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
      checkout: Object.fromEntries(['configuration','country','termsRevision','firstName','lastName','phone','line1','line2','city','postalCode']
        .map(key => [key,payload[key] ?? null])
        .concat(payload.subdivisionCode !== undefined && payload.subdivisionCode !== null && payload.subdivisionCode !== ''
          ? [['subdivisionCode', payload.subdivisionCode]] : [])
        .concat([['email',email],['purchaser',context.actor.customerRef]])) };
    const requestIdentity = digest(request);
    if (replay) {
      if ((replay.quote.context as { starterRequest?: string } | undefined)?.starterRequest !== requestIdentity) throw new Error('starter_command_conflict');
      // The accepted request is rebuilt from the stored snapshot, so a refreshed
      // acceptance can be verified against the first order's terms.
      const locale: 'en' | 'pl' = payload.locale === 'pl' || payload.locale === 'en'
      ? payload.locale
      : (config.market.defaultLocale === 'pl' ? 'pl' : 'en');
      return { request: acceptedRequest(request, replay), snapshot: replay, token: null, terms: (replay.quote.context as { acquisitionTerms?: ResolvedAcquisitionTerms }).acquisitionTerms,
        projection: projectQuote(replay, config.quote.acquisition.minimumProductPayableMinor), termsRevision: config.legal.revision, locale };
    }
    if (selected.cart.mode === 'subscription' && payload.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY) {
      throw new AcquisitionTermsError('acquisition_terms_capability_required');
    }
    if (selected.cart.mode === 'subscription' && config.purchase.taxBasis === 'tax_exclusive') {
      assertGovernedSubscriptionOffer({
        pricingMode: 'net_fixed',
        cadenceDays: selected.cart.cadenceDays ?? 0,
        hasTrial: Boolean(payload.hasTrial || payload.trialDays),
        hasIntroOffer: Boolean(payload.hasIntroOffer || payload.introOffer),
        hasAcquisitionTerms: Boolean(config.quote.acquisition.enabled),
        delivery2DiscountBps: config.quote.acquisition.enabled ? config.quote.acquisition.delivery2DiscountBps : 0,
      });
    }
    const admitted = validateCheckoutCart(config, payload.cart, context.quoteProducts);
    if (!admitted.ok) throw new Error(admitted.issues[0]!.code);
    if (admitted.selection) {
      // Existing installations may still have the v1 writer, which prices the entire cart in one mode.
      const supported = await db.query("SELECT to_regprocedure('public.commerce_checkout_purchase_selection_v2(jsonb,jsonb)') IS NOT NULL AS installed");
      if (supported.rows[0]?.installed !== true) throw new Error('purchase_mode_unavailable');
    }
    if (config.purchase.taxBasis === 'tax_exclusive') {
      if (!exclusiveTax) throw new Error('host_binding_required');
      const snapshot: QuoteSnapshot = await executeUsExclusiveQuote({
        bindings: exclusiveTax,
        db,
        config,
        cart: selected.cart,
        products: context.quoteProducts ?? config.offer.products,
        payload,
        actor: context.actor,
        requestIdentity,
        atTime,
        offerContext,
        requireDestination: options?.requireDestination === true,
      });
      const accepted = acceptedRequest(request, snapshot);
      const locale: 'en' | 'pl' = payload.locale === 'pl' || payload.locale === 'en'
      ? payload.locale
      : (config.market.defaultLocale === 'pl' ? 'pl' : 'en');
      return {
        request: accepted,
        snapshot,
        token: null,
        terms: undefined,
        projection: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor),
        termsRevision: config.legal.revision,
        locale,
      };
    }
    const eligibility = selected.cart.mode === 'subscription' && email !== null
      ? await predecessors.eligibility(db).resolve(email) : { clientId: context.actor.customerRef };
    const financialPolicy = createAcquisitionFinancialPolicy();
    const acquisition = { financialPolicy, capability: (input: AcquisitionQuoteRequest) => input.acquisitionCapability };
    const promotionCustomerSemantic = () => undefined;
    const promo = createQuotePromoDiscounts({ acquisition, promotionCustomerSemantic });
    const v2 = createQuotePromotionV2({ ...promo, acquisition, promotionCustomerSemantic,
      minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });
    const automatic = createQuoteAutomaticPromotions<Request>({ ...promo, ...v2, acquisition, resolveEmailEligibility: () => typeof email === 'string' && email.length > 0 });
    const codes = createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });
    const shipping = createQuoteShipping<Request>(config, { ...automatic, ...codes,
      promoDataPort: createPostgresCommercePromoDataPort(db) });
    const taxProfile = { included: true as const, country: config.market.country, ...config.purchase.tax };
    const port = createDbBackedCommerceQuotePort<Request, import('@openlup/platform/pricing').CommerceQuoteCatalogItem, Record<string, never>,
      ReturnType<typeof checkoutOfferContext> & { mode: Request['mode']; cadenceDays: number | null; promoCodes: string[]; starterRequest: string; acquisitionCapability?: typeof ACQUISITION_TERMS_CAPABILITY; starterRenewalTerms?: RenewalRetainedTerms }>({
      quoteCatalogReadPort: createPostgresCommerceQuoteCatalogReadPort(db, { maxItems: starterQuoteCatalogMaxItems,
        verifyDocument: quoteDocumentVerifier(config.quote.document.schemaId) }),
      isStrictD1Quote: true, commercePriceAuthorityPort: createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db)),
      taxProfile, supportedTaxProfiles: [taxProfile], regionCode: config.market.country, currency: config.market.currency,
      now: () => atTime, hasPromotionCodePort: false, lineContext: () => ({}),
      quoteContext: input => () => ({ ...(offerContext ?? checkoutOfferContext(input.mode)),
        mode: input.mode, cadenceDays: input.cadenceDays ?? null, promoCodes: input.promoCodes, starterRequest: requestIdentity,
        ...(input.purchaseSelection ? { purchaseSelection: input.purchaseSelection } : {}),
        ...(input.acquisitionCapability ? { acquisitionCapability: input.acquisitionCapability } : {}) }),
      ...automatic, ...codes, ...shipping,
    });
    const snapshot = await port.createServerAuthoritativeQuote(request, { clientId: eligibility.clientId, pricingPolicy });
    const terms = snapshot.quote.context.acquisitionTerms;
    const mixed = selected.selection?.subscription && selected.selection.lines.some(line => line.mode === 'one_time');
    if (mixed && (terms || snapshot.quote.discounts.length || !snapshot.quote.context.shippingTerms)) {
      throw new Error('purchase_mode_unavailable');
    }
    if (terms) {
      const graduation = validateCart(config,{ ...selected.cart, cadenceDays: config.quote.acquisition.graduationCadenceDays,
        lines: selected.cart.lines.map(({ sku, quantity }) => ({ sku, quantity })) },'graduation',context.quoteProducts);
      if (!graduation.ok) throw new Error(graduation.issues[0]!.code);
      const view = projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor);
      if (view.secondTotalMinor === undefined) throw new Error('starter_quote_refresh_required');
      const linePricing = snapshot.quote.lines.map(line => ({ sku: line.sku, quantity: line.quantity,
        unitAmountMinor: line.unitPriceGross.amountMinor, isAddon: false, quoteLine: { ...line } }));
      snapshot.quote.context.starterRenewalTerms = { version: 'native.renewal-terms.v1', linePricing,
        ...(snapshot.quote.context.shippingTerms === undefined ? {} : { shippingTerms: snapshot.quote.context.shippingTerms }),
        minimumPayableMinor: config.quote.acquisition.minimumProductPayableMinor,
        normalCadenceDays: [config.quote.acquisition.graduationCadenceDays],
        starterPack: { schemaVersion: '1', starterIntervalDays: selected.cart.cadenceDays!, basisTemplateVersion: 1,
          delivery2: { discountBps: terms.delivery2DiscountBps, basisSubtotalMinor: snapshot.quote.subtotalGross.amountMinor,
            discountMinor: snapshot.quote.subtotalGross.amountMinor - secondProductTotal(snapshot, config.quote.acquisition.minimumProductPayableMinor)! },
          graduation: { cadenceDays: config.quote.acquisition.graduationCadenceDays,
            lines: linePricing.map((line, index) => ({ sku: line.sku, qty: line.quantity, sortOrder: index,
              isAddon: line.isAddon, quoteLine: line.quoteLine })) } } };
    }
    const accepted = acceptedRequest(request, snapshot);
    const signer = selected.selection ? selectionReview : acceptance;
    const token = terms || selected.selection ? signer.issuePromotionQuoteAcceptance({ request: accepted, quote: snapshot.quote,
      ...(terms ? { acquisitionTerms: terms } : {}),
      ...(snapshot.quote.context.shippingTerms ? { shippingTerms: snapshot.quote.context.shippingTerms } : {}),
      keyring: requireKeyring(keyring) }) : null;
    const locale: 'en' | 'pl' = payload.locale === 'pl' || payload.locale === 'en'
      ? payload.locale
      : (config.market.defaultLocale === 'pl' ? 'pl' : 'en');
    return { request: accepted, snapshot, token, terms, projection: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor),
      termsRevision: config.legal.revision, locale };
  }
  return { quote, verify(observed: Awaited<ReturnType<typeof quote>>, payload: Record<string, unknown>) {
    const v2 = observed.request.purchaseSelection !== undefined;
    if ((!observed.terms && !v2) || observed.snapshot.quote.taxIncluded === false) return;
    const signer = v2 ? selectionReview : acceptance;
    const shippingTerms = (observed.snapshot.quote.context as { shippingTerms?: import('@openlup/platform/shipping').ShippingTerms } | undefined)?.shippingTerms;
    if (typeof payload.quoteAcceptance !== 'string' || !isRecord(payload.expectedTotal)
      || typeof payload.expectedTotal.amountMinor !== 'number' || typeof payload.expectedTotal.currency !== 'string'
      || !signer.verifyPromotionQuoteAcceptance({ token: payload.quoteAcceptance, request: observed.request,
        quote: observed.snapshot.quote, ...(observed.terms ? { acquisitionTerms: observed.terms } : {}),
        ...(shippingTerms ? { shippingTerms } : {}),
        expectedTotal: { amountMinor: payload.expectedTotal.amountMinor, currency: payload.expectedTotal.currency }, keyring: requireKeyring(keyring) })) {
      throw new Error('starter_quote_refresh_required');
    }
  }, public(observed: Awaited<ReturnType<typeof quote>>) {
    const snap = observed.snapshot;
    const exclusiveContext = snap.quote.context as {
      taxCalculationId?: unknown;
      taxPostingSnapshot?: unknown;
      subdivisionCode?: unknown;
    } | undefined;
    const taxPendingAddress = snap.quote.taxIncluded === false
      && !exclusiveContext?.taxCalculationId
      && !exclusiveContext?.taxPostingSnapshot
      && !exclusiveContext?.subdivisionCode;
    let projected: QuoteSnapshot;
    if (!isInclusiveQuoteSnapshot(snap)) {
      const nextContext = snap.quote.context ? { ...snap.quote.context } : undefined;
      if (nextContext) {
        delete nextContext.starterRenewalTerms;
        delete nextContext.taxPostingSnapshot;
      }
      projected = {
        ...snap,
        quote: {
          ...snap.quote,
          lines: snap.quote.lines.map(({ catalogFacts: _catalogFacts, ...line }) => line),
          ...(nextContext ? { context: nextContext } : {}),
        },
      };
    } else {
      const inclusive = projectPublicQuoteSnapshot(snap);
      if (inclusive.quote.context) {
        const nextContext = { ...inclusive.quote.context } as Record<string, unknown>;
        delete nextContext.starterRenewalTerms;
        delete nextContext.taxPostingSnapshot;
        inclusive.quote.context = nextContext as unknown as typeof inclusive.quote.context;
      }
      projected = inclusive;
    }
    const freshness = observed.terms ? acquisitionProjectionFreshness(projectAcquisitionTerms(observed.terms), new Date().toISOString()) : undefined;
    const { taxMinor: rawTaxMinor, ...projectionWithoutTax } = observed.projection;
    const projectionBase = taxPendingAddress
      ? projectionWithoutTax
      : { ...projectionWithoutTax, ...(rawTaxMinor === undefined ? {} : { taxMinor: rawTaxMinor }) };
    const base = { ...projectionBase, quote: projected, quoteAcceptance: observed.token,
      ...(freshness ?? {}),
      expectedTotal: observed.snapshot.quote.totalGross };
    const locale = observed.locale ?? 'en';
    return {
      ...base,
      ...(base.mode === 'subscription' && !taxPendingAddress
        ? { renewalNotice: renewalNotice(base, locale, observed.termsRevision) } : {}),
      quoteView: projectStarterQuoteView({
        ...base,
        locale,
        termsRevision: observed.termsRevision ?? null,
        taxIncluded: observed.snapshot.quote.taxIncluded,
        validUntil: freshness?.validUntil ?? null,
        ...(taxPendingAddress ? { notAcceptableReason: 'tax_calculated_at_address' as const } : {}),
      }),
    };
  } };
}

/** The request an acceptance signs: the quote request plus the retained renewal and price-policy facts. */
function acceptedRequest(request: Request, snapshot: QuoteSnapshot): Request {
  const retained = (snapshot.quote.context as { starterRenewalTerms?: RenewalRetainedTerms } | undefined)?.starterRenewalTerms;
  return { ...request, ...(retained ? { renewalPolicy: { minimumPayableMinor: retained.minimumPayableMinor,
    normalCadenceDays: retained.normalCadenceDays, starterIntervalDays: retained.starterPack!.starterIntervalDays,
    graduationCadenceDays: retained.starterPack!.graduation.cadenceDays, delivery2: retained.starterPack!.delivery2 } } : {}), pricePolicyBasis: snapshot.quote.lines.map(line => {
    const facts = line.catalogFacts;
    if (request.purchaseSelection) {
      // A fresh read advances the observation clock even when the offer is identical.
      if (!facts) return { sku: line.sku, facts: null };
      const { atTime: _observedAt, ...basis } = facts;
      return { sku: line.sku, facts: basis };
    }
    return facts?.version === 'catalog_facts_v2' ? { sku: line.sku, policyRevisionId: facts.policyRevisionId, policyDigest: facts.policyDigest } : null;
  }) };
}

function requireKeyring(keyring?: PromotionAcceptanceKeyring) {
  if (!keyring || keyring.current.length < 32) throw new Error('starter_quote_acceptance_key_required');
  return keyring;
}
function secondProductTotal(snapshot: QuoteSnapshot, minimumProductPayableMinor: number): number | undefined {
  const quote = snapshot.quote;
  const terms = (quote.context as { acquisitionTerms?: ResolvedAcquisitionTerms } | undefined)?.acquisitionTerms;
  const referenceProductMinor = quote.lines.reduce((sum,line) => sum + (line.catalogFacts?.baseUnitAmountMinor ?? line.unitPriceGross.amountMinor) * line.quantity,0);
  const second = terms ? evaluatePromotionAdjustmentsV2({ purchaseScope: 'subscription_initial',referenceProductMinor,
    currentProductMinor: quote.subtotalGross.amountMinor,shippingMinor: 0,minimumProductPayableMinor }, [{
      promotionId: terms.sourcePromotionId,name: 'Second delivery',source: 'automatic',scopes: ['subscription_initial'],
      kind: 'target_percentage',lane: 'product',valueBps: terms.delivery2DiscountBps }]) : null;
  const retained = (quote.context as { starterRenewalTerms?: RenewalRetainedTerms } | undefined)?.starterRenewalTerms;
  const saved = retained?.starterPack?.delivery2;
  return saved ? saved.basisSubtotalMinor - saved.discountMinor : second ? quote.subtotalGross.amountMinor - second.adjustments.reduce((sum,item) => sum + item.amountOffMinor,0) : undefined;
}

export function renewalNotice(quote: OfferQuote, locale: 'en' | 'pl', legalRevision: string) {
  if (!quote.renewalSchedule) throw new Error('starter_quote_refresh_required');
  const intl = new Intl.NumberFormat(locale, { style: 'currency', currency: quote.currency });
  const scale = 10 ** (intl.resolvedOptions().maximumFractionDigits ?? 2);
  const { disclosureVersion, renderedDisclosure } = buildRoscaDisclosure({
    quote, locale, legalRevision,
    money: minor => intl.format(minor / scale), cancelPath: `${routes.account[locale]}#subscriptions`,
  });
  return { disclosureVersion, renderedDisclosure };
}

/** The introductory discount applies to cycle 2. Later charges use the retained units and shipping policy. */
export function makeRenewalSchedule(input: {
  currency: string; taxIncluded: boolean; totalMinor: number; taxMinor: number; shippingMinor: number;
  lines: readonly { sku: string; quantity: number; unitMinor: number }[];
  selection?: PurchaseSelection;
  cadenceDays: number; regularCadenceDays: number; nextProductMinor: number;
  shipping?: import('@openlup/platform/shipping').ShippingTerms | undefined;
}) {
  const { shipping, nextProductMinor, regularCadenceDays } = input;
  const delivery = (amount: number) => shipping ? resolveThresholdShipping(shipping, amount).grossMinor : input.shippingMinor;
  const regular = input.lines.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
  const nextShippingMinor = delivery(nextProductMinor), regularShippingMinor = delivery(regular);
  const amounts = {
    nextTotalMinor: nextProductMinor + nextShippingMinor, nextShippingMinor,
    regularTotalMinor: regular + regularShippingMinor, regularShippingMinor,
  };
  return { version: 1 as const, ...amounts, regularCadenceDays,
    changesAfterSecond: regular !== nextProductMinor || regularCadenceDays !== input.cadenceDays,
    revision: digest([input.currency, input.taxIncluded, input.totalMinor, input.taxMinor, input.shippingMinor, shipping ?? null,
      input.lines.map(line => [line.sku, line.quantity, line.unitMinor]), input.cadenceDays, regularCadenceDays, amounts, ...(input.selection ? [input.selection] : [])]) };
}

export function projectQuote(snapshot: QuoteSnapshot, minimumProductPayableMinor: number, graduationDays?: number): OfferQuote & { acquisitionTerms?: ResolvedAcquisitionTerms; secondTotalMinor?: number } {
  const quote = snapshot.quote;
  const terms = (quote.context as { acquisitionTerms?: ResolvedAcquisitionTerms } | undefined)?.acquisitionTerms;
  const product = secondProductTotal(snapshot, minimumProductPayableMinor);
  const shipping = (quote.context as { shippingTerms?: import('@openlup/platform/shipping').ShippingTerms } | undefined)?.shippingTerms;
  const retained = (quote.context as { starterRenewalTerms?: RenewalRetainedTerms } | undefined)?.starterRenewalTerms;
  const shippingMinor = (quote.shippingGross?.amountMinor ?? 0) - (quote.shippingDiscountGross?.amountMinor ?? 0);
  const interval = quote.context?.cadenceDays;
  const regularCadenceDays = retained?.starterPack?.graduation.cadenceDays ?? (terms ? graduationDays : interval);
  const selection = (quote.context as { purchaseSelection?: PurchaseSelection } | undefined)?.purchaseSelection;
  if (selection !== undefined && (!isPurchaseSelection(selection) || selection.lines.length !== quote.lines.length
    || selection.lines.some((item, index) => item.sku !== quote.lines[index]?.sku || item.quantity !== quote.lines[index]?.quantity))) {
    throw new Error('starter_quote_refresh_required');
  }
  const lines = quote.lines.map((line, index) => ({ sku: line.sku, quantity: line.quantity, unitMinor: line.unitPriceGross.amountMinor,
    ...(selection ? { lineKey: selection.lines[index]!.lineKey, mode: selection.lines[index]!.mode } : {}),
    lineMinor: line.lineSubtotalGross.amountMinor, baseUnitMinor: line.catalogFacts?.baseUnitAmountMinor ?? line.unitPriceGross.amountMinor }));
  const renewing = selection ? lines.filter(line => line.mode === 'subscription') : lines;
  const nextSubtotal = selection ? renewing.reduce((sum, line) => sum + line.lineMinor, 0) : quote.subtotalGross.amountMinor;
  const renewalSchedule = quote.context?.mode === 'subscription' && interval && regularCadenceDays
    ? makeRenewalSchedule({ lines: renewing, ...(selection ? { selection } : {}), currency: quote.currency, taxIncluded: quote.taxIncluded ?? true,
      taxMinor: quote.taxTotal?.amountMinor ?? 0, totalMinor: quote.totalGross.amountMinor, shipping, shippingMinor,
      cadenceDays: interval, regularCadenceDays, nextProductMinor: product ?? nextSubtotal })
    : undefined;
  const secondTotalMinor = product === undefined ? undefined : renewalSchedule?.nextTotalMinor
    ?? product + (shipping ? resolveThresholdShipping(shipping, product).grossMinor : shippingMinor);
  return { lines, ...(selection ? { purchaseSelection: selection } : {}),
    subtotalMinor: quote.subtotalGross.amountMinor, discountMinor: quote.discountTotalGross.amountMinor,
    modeDiscountMinor: quote.lines.reduce((sum,line) => sum - (line.pricingComponents ?? [])
      .filter(component => component.componentType === 'mode_discount').reduce((total,component) => total + component.amountMinor,0),0),
    shippingMinor,
    ...(quote.taxIncluded === false ? { taxMinor: quote.taxTotal.amountMinor, taxIncluded: false } : {}),
    totalMinor: quote.totalGross.amountMinor, currency: quote.currency, mode: quote.context!.mode, cadenceDays: quote.context!.cadenceDays ?? null,
    ...(renewalSchedule ? { renewalSchedule } : {}),
    ...(terms && secondTotalMinor !== undefined ? { acquisitionTerms: terms, secondTotalMinor } : {}) };
}
