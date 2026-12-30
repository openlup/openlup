import { createPostgresStockAvailability } from '@openlup/platform/inventory';
import { supportsDiscountCode } from '../shared/cart-draft.ts';
import type { StarterCatalogueItem } from '../shared/catalogue-products.ts';
import type { PaymentAttemptPort } from '@openlup/platform/payments/contracts';
import type { PurchaseMode, StoreConfig } from '../shared/config.ts';
import { operationTypes } from '../shared/operation-types.ts';
import { resolveThresholdShipping } from '@openlup/platform/shipping';
import { assertGovernedSubscriptionOffer, GovernedSubscriptionPolicyError } from '@openlup/platform/subscriptions';
import type { RenewalRetainedTerms } from '@openlup/platform/subscriptions/contracts';
import { evaluatePromotionAdjustmentsV2, type PromotionRow } from '@openlup/core/promo';
import type { CreateExclusiveQuoteResponse, NativeCheckoutQuery } from '@openlup/platform/commerce/server/native-checkout';
import { randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { resolveCheckoutBundles, type CheckoutBundleExpansion, createPostgresCommerceQuoteCatalogReadPort, canonicalCatalogDraftJson, type NeutralSkuEnvelopeV1 } from '@openlup/platform/catalog';
import { createPostgresCommercePriceAuthorityReadPort } from '@openlup/platform/commerce/server/postgres';
import { createCommercePriceAuthorityPort, createDbBackedCommerceQuotePort, AcquisitionTermsError, CommerceQuoteError,
  ACQUISITION_TERMS_CAPABILITY, projectPublicQuoteSnapshot, acquisitionProjectionFreshness, projectAcquisitionTerms,
  type AcquisitionQuoteRequest, type CreateQuoteRequest, type ResolvedAcquisitionTerms, type CreateQuoteResponse } from '@openlup/platform/pricing';
import { createPostgresCommercePromoDataPort, createQuotePromoDiscounts, createQuotePromotionV2,
  createQuoteAutomaticPromotions, createQuotePromotionCodeAdjustments,
  createPromotionQuoteAcceptance, type PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import { verifyProductDocument, type MixedProductRead } from './editor-catalogue.ts';
import { createAcquisitionFinancialPolicy } from '../owned/acquisition-policy.ts';
import * as quoteShippingComposition from '../owned/quote-shipping.ts';
import { isQuoteRefusalCode } from '../owned/quote-copy.ts';
import { bundleContents, checkoutOfferContext, grossBoxAndExtra, isPurchaseSelection, isStoredPurchaseSelection, isRecord, parseCheckoutCart, starterQuoteCatalogMaxItems, productCarts, validateCart, validateCheckoutCart, type OfferQuote, type PurchaseSelection, type RenewalGroupPrice } from '../shared/offer.ts';
import { neverFreeFromMinor, reachesNeverFree } from '../shared/offer-estimate.ts';
import type { ActionContext } from './bindings.ts';
import { buildRoscaDisclosure } from '../shared/rosca-disclosure.ts';
import { resolveLocale, type Locale } from '../shared/locales.ts';
import { routes } from '../shared/routes.ts';
import { projectStarterQuoteView } from './quote-view.ts';
import { databaseTime, matchesAdmittedBox, resolveBundleCards } from './bundle-cards.ts';
import { assertNoAcquisitionCampaign, type AcquisitionPredecessors } from './acquisition-predecessors.ts';
import { ExclusiveQuoteRefusal, executeUsExclusiveQuote, type UsExclusiveQuoteBindings } from './us-exclusive-tax.ts';

function isDefaultQuoteShipping<Request extends CreateQuoteRequest & { visitorId?: string }>(
  config: StoreConfig,
  shipping: ReturnType<typeof quoteShippingComposition.createQuoteShipping<Request>>,
): boolean {
  return 'ownsDefaultShipping' in quoteShippingComposition
    && typeof quoteShippingComposition.ownsDefaultShipping === 'function'
    && quoteShippingComposition.ownsDefaultShipping(shipping.resolveQuoteShippingPromotions, config) === true;
}

export function guardQuoteShipping<Request extends CreateQuoteRequest & { visitorId?: string }>(
  config: StoreConfig,
  shipping: ReturnType<typeof quoteShippingComposition.createQuoteShipping<Request>>,
): ReturnType<typeof quoteShippingComposition.createQuoteShipping<Request>> {
  const isDefault = isDefaultQuoteShipping(config, shipping);
  const configNeverFree = (input: { subtotalGrossMinor: number; atTime: string }) =>
    reachesNeverFree({ flatMinor: config.offer.shippingMinor, freeThresholdMinor: config.offer.freeShippingFromMinor }, input.subtotalGrossMinor)
    && Date.parse(input.atTime) >= Date.parse(config.quote.policy.effectiveFrom);
  return {
    resolveQuoteShippingPromotions: async input => {
      if (isDefault && configNeverFree(input)) {
        throw new Error('starter_quote_unavailable');
      }
      try {
        const result = await shipping.resolveQuoteShippingPromotions(input);
        if (reachesNeverFree(result.shippingTerms, input.subtotalGrossMinor)) {
          throw new Error('starter_quote_unavailable');
        }
        return result;
      } catch (error) {
        if (!isDefault && input.subtotalGrossMinor > neverFreeFromMinor && error instanceof Error && error.name === 'ZodError' && configNeverFree(input)) {
          throw new Error('starter_quote_unavailable');
        }
        throw error;
      }
    },
  };
}

export function isInclusiveQuoteSnapshot(snapshot: CreateQuoteResponse | CreateExclusiveQuoteResponse): snapshot is CreateQuoteResponse {
  return snapshot.quote.taxIncluded === true;
}

export function quoteDocumentVerifier(schemaId: string) {
  return async (value: unknown, envelope: NeutralSkuEnvelopeV1, mixed?: MixedProductRead) =>
    verifyProductDocument(value, envelope, schemaId, mixed);
}

interface RecurringReview { editWindowHours: number; compareOneTime: boolean }

interface BundleContext {
  bundleSelection: PurchaseSelection;
  bundleAllocations: CheckoutBundleExpansion['bundleAllocations'];
}

export function projectBundleAllocation(allocation: BundleContext['bundleAllocations'][number] | undefined) {
  return allocation ? { bundleLineKey: allocation.bundleLineKey, bundleIndex: allocation.bundleIndex,
    bundleRevision: digest([allocation.bundleId, allocation.revision, allocation.priceId]) } : {};
}

interface Request extends AcquisitionQuoteRequest { bundleEvidence?: unknown; checkout: Record<string, unknown>; pricingPolicy: typeof pricingPolicy; pricePolicyBasis?: unknown; renewalPolicy?: unknown; purchaseSelection?: PurchaseSelection }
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
  if (error instanceof Error && ['bundle_choice_invalid', 'bundle_selection_invalid'].includes(error.message)) return 'cart_invalid';
  if (error instanceof Error && ['bundle_unavailable', 'bundle_stock_unavailable', 'bundle_price_invalid'].includes(error.message)) return 'purchase_mode_unavailable';
  if (error instanceof GovernedSubscriptionPolicyError) return error.code;
  if (error instanceof AcquisitionTermsError) return error.reason;
  if (error instanceof CommerceQuoteError && error.code === 'PRICE_NOT_CONFIGURED'
    && isQuoteRefusalCode(error.details.reason)) return error.details.reason;
  if (error instanceof Error && (isQuoteRefusalCode(error.message) || quoteErrorCodes.has(error.message))) return error.message;
  return 'starter_quote_unavailable';
}

// Another plan or quantity of the same product can avoid these refusals.
const otherCart = new Set(['cadence_unavailable', 'quantity_invalid', 'subscription_cadence_not_permitted']);

/** The first cart of a product that the quote accepts for a new buyer at this instant, with its unit price. Without an address
 * the quote only reads. A refusal means no offer. A failure to read reaches the caller, so that it is not taken for a refusal. */
export async function quoteProduct({ quote }: Pick<ReturnType<typeof createNativeQuoteService>, 'quote'>,
  context: Pick<ActionContext, 'config' | 'quoteProducts' | 'recurringRevisions'>, product: StarterCatalogueItem, mode: PurchaseMode, atTime: string, current?: number) {
  for (const { cart } of productCarts(context.config, product, mode, current)) {
    try {
      const { projection: { lines, acquisitionTerms, subtotalMinor, totalMinor, shippingMinor } } = await quote({ cart, acquisitionCapability: ACQUISITION_TERMS_CAPABILITY },
        { ...context, commandKey: '', actor: { customerRef: null, operatorRef: null } }, undefined, atTime, undefined, { cartProductsOnly: true });
      return { cart, unitMinor: lines[0]!.unitMinor,
        ...(acquisitionTerms && { firstOrderPercent: Math.round(100 * (subtotalMinor + shippingMinor - totalMinor) / subtotalMinor) }) };
    } catch (error) {
      // The catalogue sells nothing in this mode or has no price: a refusal, also where the starter has no code for it.
      if (error instanceof CommerceQuoteError && ['UNKNOWN_SKU', 'PRICE_NOT_CONFIGURED'].includes(error.code)) return;
      const code = quoteFailure(error);
      if (code === 'starter_quote_unavailable') throw error;
      if (!otherCart.has(code)) return;
    }
  }
}

// The operator sink is scoped by the host. Never copy an adapter message, request or remedy into it.
const quoteActions = {
  cart_invalid: 'correct_input', unknown_sku: 'correct_input', starter_input_invalid: 'correct_input',
  quantity_invalid: 'correct_input', purchase_mode_unavailable: 'review_selection',
  host_binding_required: 'configure_host', starter_quote_acceptance_key_required: 'configure_host',
  tax_claim_pending: 'wait_for_original', tax_calculation_expired: 'requote',
  money_tax_evidence_mismatch: 'inspect_evidence', tax_evaluation_integrity_invalid: 'inspect_evidence',
  starter_quote_price_changed: 'requote', starter_quote_refresh_required: 'requote',
  acquisition_terms_changed: 'requote', unknown: 'escalate',
} as const;

export function quoteDiagnostic(error: unknown, stage: 'offer' | 'draft_review' | 'checkout') {
  const raw = error instanceof Error ? error.message : '';
  const reason = typeof raw === 'string' && Object.hasOwn(quoteActions, raw) ? raw as keyof typeof quoteActions : 'unknown';
  const tax = error instanceof ExclusiveQuoteRefusal ? error : undefined;
  const evaluationKey = tax?.evaluationKey;
  const rawField = tax?.field;
  const field = typeof rawField === 'string' && ['/claim', '/positions', '/verifiedMoney', '/taxEvidence'].includes(rawField) ? rawField : undefined;
  return { stage, reason, action: stage === 'checkout' ? 'reconcile_order' as const : quoteActions[reason],
    reference: typeof evaluationKey === 'string' && /^[a-f0-9]{48}$/.test(evaluationKey) ? evaluationKey : randomUUID(),
    ...(field ? { field } : {}) };
}

export type QuoteDiagnosticSink = (event: ReturnType<typeof quoteDiagnostic>) => void;

type QuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;

// Both quote projections store pre-tax amounts for exclusive prices and gross amounts otherwise.
async function retainRenewalGroups(db: NativeCheckoutQuery, snapshot: QuoteSnapshot, plan: PurchaseSelection['subscription']) {
  if (!plan?.groups) return;
  const context = snapshot.quote.context as Partial<BundleContext> & {
    acquisitionTerms?: unknown; shippingTerms?: import('@openlup/platform/shipping').ShippingTerms;
    purchaseSelection?: PurchaseSelection; renewalGroups?: RenewalGroupPrice[];
  };
  if (!context?.purchaseSelection || context.acquisitionTerms || snapshot.quote.discounts.length || !context.shippingTerms
    || snapshot.quote.shippingDiscountGross?.amountMinor) throw new Error('purchase_mode_unavailable');
  const installed = await db.query(snapshot.quote.taxIncluded === false
    ? "SELECT to_regprocedure('public.subscription_active_method_id(uuid)') IS NOT NULL AS installed"
    : "SELECT to_regclass('public.subscription_purchase_groups') IS NOT NULL AS installed");
  if (installed.rows[0]?.installed !== true) throw new Error('purchase_mode_unavailable');
  const { shippingTerms, purchaseSelection } = context;
  // Keep the v2 physical selection readable by incumbent order and credit readers.
  const { offerVersion, cadenceDays } = plan;
  context.purchaseSelection = { ...purchaseSelection, subscription: { offerVersion, cadenceDays } };
  context.renewalGroups = plan.groups.map(group => {
    const lineKeys: string[] = [];
    let productMinor = 0;
    for (const [index, item] of purchaseSelection.lines.entries()) {
      const key = context.bundleAllocations?.find(p => p.lineKey === item.lineKey)?.bundleLineKey ?? item.lineKey;
      if (!group.lineKeys.includes(key)) continue;
      lineKeys.push(item.lineKey);
      productMinor += snapshot.quote.lines[index]!.lineSubtotalGross.amountMinor;
    }
    const shippingMinor = resolveThresholdShipping(shippingTerms, productMinor).grossMinor;
    return { cadenceDays: group.cadenceDays, lineKeys, productMinor, shippingMinor, totalMinor: productMinor + shippingMinor };
  });
}

// The native claim ledger caps the promotion ID. Admit a single code per
// whole-order definition and refuse narrower targets before calculating totals.
function orderCoupon(rows: PromotionRow[], code: string): PromotionRow {
  const matches = rows.filter(row => row.trigger_type === 'coupon_code' && row.code?.trim().toUpperCase() === code);
  const [row] = matches;
  if (matches.length !== 1 || !row || row.code !== code || row.applies_to_kind !== 'order_total'
    || row.applies_to_payload.cart_mode !== 'one_time' || Object.keys(row.applies_to_payload).length !== 1
    || Object.keys(row.eligibility).length || row.stacking_rule !== 'exclusive'
    || row.discount_type !== 'percentage' || !Number.isInteger(row.discount_value) || row.discount_value < 1 || row.discount_value > 99
    || !('promotion_engine_version' in row) || row.promotion_engine_version !== 'promotion-engine.v1'
    || row.redemption_limit_per_customer !== null || !Number.isSafeInteger(row.redemption_limit_global)
    || (row.redemption_limit_global ?? 0) < 1) throw new Error('starter_promotion_codes_unsupported');
  return row;
}

/** The database time judges a fresh offer. The browser gets the time left on the application clock, which was read with it. */
function introductoryFreshness(terms: ResolvedAcquisitionTerms, { atTime, hostTime }: { atTime: string | undefined; hostTime: number }) {
  const judged = acquisitionProjectionFreshness(projectAcquisitionTerms(terms), atTime ?? new Date(hostTime).toISOString());
  return { ...judged, observedAt: new Date(hostTime).toISOString(),
    validUntil: new Date(hostTime + Date.parse(judged.validUntil) - Date.parse(judged.observedAt)).toISOString() };
}

export function createNativeQuoteService(db: NativeCheckoutQuery, predecessors: AcquisitionPredecessors, keyring?: PromotionAcceptanceKeyring, exclusiveTax?: UsExclusiveQuoteBindings,
  grossBoxScope?: (config: StoreConfig) => Parameters<PaymentAttemptPort['execute']>[0]['paymentScope']) {
  async function quote(payload: Record<string, unknown>, context: ActionContext & {
    bundleEdit?: { action: 'edit_checkout_bundle'; subscriptionId: string; expectedTemplateVersion: number; bundleLineKey: string; nextCycleAt: string | null };
  }, replay?: QuoteSnapshot, explicitTime?: string,
    offerContext?: ReturnType<typeof checkoutOfferContext>, options?: { requireDestination?: boolean; preview?: PromotionRow; cartProductsOnly?: boolean }) {
    const config = context.config;
    const selected = parseCheckoutCart(config.id, payload.cart);
    if (!selected.ok) throw new Error(selected.issues[0]!.code);
    const codesInput = operationTypes['offer.validate'].input.shape.promoCodes.safeParse(payload.promoCodes, { jitless: true });
    if (!codesInput.success) throw new Error('starter_promotion_codes_unsupported');
    const code = codesInput.data?.[0]?.toUpperCase();
    if (code && !supportsDiscountCode(selected.selection ?? selected.cart, config))
      throw new Error('starter_promotion_codes_unsupported');
    const contactEmail = context.actor.customerRef
      ? (await db.query('SELECT email FROM public.clients WHERE id=$1 AND principal_id=$2', [context.actor.customerRef,context.actor.principalRef])).rows[0]?.email
      : payload.email;
    const email = typeof contactEmail === 'string'
      ? context.actor.customerRef ? contactEmail : contactEmail.trim().toLowerCase()
      : null;
    const request: Request = { mode: selected.cart.mode, cadenceDays: selected.cart.cadenceDays,
      lines: selected.selection?.lines.flatMap(line => line.bundle ? [] : [
        { sku: line.sku, quantity: line.quantity, modeAtLine: line.mode },
      ]) ?? selected.cart.lines,
      ...(selected.selection ? { purchaseSelection: selected.selection } : {}), promoCodes: code ? [code] : [], pricingPolicy,
      ...(payload.acquisitionCapability === ACQUISITION_TERMS_CAPABILITY ? { acquisitionCapability: ACQUISITION_TERMS_CAPABILITY } : {}),
      checkout: Object.fromEntries(['configuration','country','termsRevision','firstName','lastName','phone','line1','line2','city','postalCode']
        .map(key => [key,payload[key] ?? null])
        .concat(payload.subdivisionCode !== undefined && payload.subdivisionCode !== null && payload.subdivisionCode !== ''
          ? [['subdivisionCode', payload.subdivisionCode]] : [])
        .concat([['email',email],['purchaser',context.actor.customerRef]])) };
    if (context.bundleEdit) request.checkout.bundleEdit = context.bundleEdit;
    const requestIdentity = digest(request);
    const locale = resolveLocale(payload.locale, config.market);
    if (replay) {
      if ((replay.quote.context as { starterRequest?: string } | undefined)?.starterRequest !== requestIdentity) throw new Error('starter_command_conflict');
      // The accepted request is rebuilt from the stored snapshot, so a refreshed
      // acceptance can be verified against the first order's terms.
      // A replay needs no clock. Only a caller that verifies another review gives the time that judges its expiry.
      return { atTime: explicitTime, hostTime: Date.now(), request: acceptedRequest(request, replay), snapshot: replay, token: null, terms: (replay.quote.context as { acquisitionTerms?: ResolvedAcquisitionTerms }).acquisitionTerms,
        projection: projectQuote(replay, config.quote.acquisition.minimumProductPayableMinor), termsRevision: config.legal.revision, locale };
    }
    if (selected.cart.mode === 'subscription' && payload.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY) {
      throw new AcquisitionTermsError('acquisition_terms_capability_required');
    }
    if (selected.cart.mode === 'subscription' && config.purchase.taxBasis === 'tax_exclusive') {
      const groups = selected.selection?.subscription?.groups;
      for (const { cadenceDays } of groups ?? [{ cadenceDays: selected.cart.cadenceDays ?? 0 }]) assertGovernedSubscriptionOffer({
        pricingMode: 'net_fixed',
        cadenceDays,
        hasTrial: Boolean(payload.hasTrial || payload.trialDays),
        hasIntroOffer: Boolean(payload.hasIntroOffer || payload.introOffer),
        hasAcquisitionTerms: Boolean(config.quote.acquisition.enabled),
        delivery2DiscountBps: config.quote.acquisition.enabled ? config.quote.acquisition.delivery2DiscountBps : 0,
      });
    }
    // Every part of a fresh quote uses this one time.
    const atTime = explicitTime ?? await databaseTime(db), hostTime = Date.now();
    // A replay above only depends on the accepted snapshot. Resolve fresh selections on this checkout connection.
    const current = selected.selection?.lines.some(line => line.bundle) ? await resolveBundleCards(db, config, atTime) : config;
    const admitted = validateCheckoutCart(current, payload.cart, context.quoteProducts, context.bundleEdit ? 'bundle_only' : 'checkout');
    if (!admitted.ok) throw new Error(admitted.issues[0]!.code, { cause: admitted.issues[0] });
    const card = admitted.selection && grossBoxAndExtra(config, admitted.selection) ? grossBoxScope?.(config) : undefined;
    if (admitted.selection && config.purchase.taxBasis !== 'tax_exclusive') {
      // Existing installations may still have the v1 writer, which prices the entire cart in one mode.
      const supported = await db.query(card
        ? "SELECT to_regprocedure('public.commerce_checkout_gross_box_v1(jsonb,text)') IS NOT NULL AS installed"
        : "SELECT to_regprocedure('public.commerce_checkout_purchase_selection_v2(jsonb,jsonb)') IS NOT NULL AS installed");
      if (supported.rows[0]?.installed !== true) throw new Error('purchase_mode_unavailable');
    }
    if (selected.cart.mode === 'subscription') await assertNoAcquisitionCampaign(db, config);
    const bundleSelection = admitted.selection?.lines.some(line => line.bundle) ? admitted.selection : undefined;
    async function expand<K extends 'gross' | 'net'>(amountKind: K) {
      if (!bundleSelection) return;
      const expansion = await resolveCheckoutBundles(db, { amountKind,
        lines: bundleSelection.lines, regionCode: config.market.country, currency: config.market.currency, atTime,
        readStock: createPostgresStockAvailability(db, { sourceKey: `starter-demo:${config.id}`,
          // Stock freshness keeps the application clock.
          now: () => explicitTime ?? new Date(hostTime).toISOString() }).readInstalled,
      });
      // A stale fixed card must not promise a different composition than the catalogue will ship.
      for (const line of bundleSelection.lines) {
        if (!line.bundle) continue;
        const card = current.offer.bundleOffers?.find(item => item.code === line.bundle.code);
        const contents = card && bundleContents(card, line.bundle);
        const amounts = new Map<string, number>();
        for (const part of expansion.bundleAllocations.filter(item => item.bundleLineKey === line.lineKey && item.bundleIndex === 1)) {
          const physical = expansion.lines.find(row => row.lineKey === part.lineKey)!;
          amounts.set(physical.sku, (amounts.get(physical.sku) ?? 0) + physical.quantity);
        }
        if (!contents || amounts.size !== contents.length || contents.some(item => amounts.get(item.sku) !== item.quantity)
          || !matchesAdmittedBox(card, line, expansion)) {
          throw new Error('starter_quote_refresh_required');
        }
      }
      return expansion;
    }
    const nativePromotions = createPostgresCommercePromoDataPort(db);
    const preview = options?.preview;
    const financialPolicy = createAcquisitionFinancialPolicy();
    // The evaluator clones rows. Bind the receipt to the exact definition it saw.
    const definitions = new Map<string, PromotionRow>();
    const approvals = new Map<string, unknown>();
    async function readApprovals(ids: string[], region?: string) {
      const invalid = new Set<string>();
      if (!ids.length && !region) return invalid;
      // Even an inactive or reclassified introduction still belongs to its approved market.
      const result = await db.query(`SELECT d.promotion_id,d.definition,d.active,public.commerce_promotion_schedule_managed(
        d.promotion_id,d.revision,d.definition,d.active) AS managed FROM public.commerce_promotion_definitions d
        WHERE (d.active AND d.promotion_id=ANY($1::text[]))
          OR ($2::text IS NOT NULL AND public.commerce_promotion_schedule_introduction_region(d.promotion_id)=$2)`,
      [ids, region ?? null]);
      for (const row of result.rows) {
        const id = String(row.promotion_id);
        if (id === preview?.id) continue;
        const key = canonicalCatalogDraftJson(row.definition);
        if (row.active) approvals.set(key, row.managed);
        const current = definitions.get(id);
        if (row.managed === false || (row.active && (!current || key !== canonicalCatalogDraftJson(current)))) invalid.add(id);
      }
      return invalid;
    }
    const promotions = { ...nativePromotions, async listActivePromotions() {
      const current = await nativePromotions.listActivePromotions();
      const rows = preview ? current.filter(row => row.id !== preview.id) : current;
      if (preview?.status === 'active') rows.push(preview);
      for (const row of rows) definitions.set(row.id, row);
      if (selected.cart.mode === 'subscription') {
        const tagged = rows.filter(row => row.id !== preview?.id && row.region_availability.includes(config.market.country)
          && financialPolicy.facts(row).metadataPresent);
        const invalid = await readApprovals(tagged.map(row => row.id), config.market.country);
        for (const row of tagged) if (!approvals.has(canonicalCatalogDraftJson(row))) invalid.add(row.id);
        financialPolicy.isManagedWindow = row => approvals.get(canonicalCatalogDraftJson(row)) === true;
        if (invalid.size) {
          if (!resolvedClientId || !(await nativePromotions.countPaidOrdersByMode(resolvedClientId)).subscription)
            throw new AcquisitionTermsError('acquisition_terms_not_effective');
          return rows.filter(row => !invalid.has(row.id));
        }
      }
      return rows;
    } };
    // Only the entered code or the selected introduction can use a managed receipt.
    // Automatic winners in either lane require an explicit NULL (no receipt history).
    async function checkWinners(snapshot: QuoteSnapshot, managedId?: string) {
      const winners = snapshot.quote.discounts.filter(item => item.promotionId !== preview?.id).map(item => {
        const row = definitions.get(item.promotionId);
        if (!row) throw new Error('starter_quote_unavailable');
        return row;
      });
      await readApprovals(winners.filter(row => !approvals.has(canonicalCatalogDraftJson(row))).map(row => row.id));
      for (const row of winners) {
        const approved = approvals.get(canonicalCatalogDraftJson(row));
        if (approved !== null && !(approved === true && row.id === managedId)) throw new Error('starter_promotion_codes_unsupported');
      }
    }
    const acquisition = { financialPolicy, capability: (input: AcquisitionQuoteRequest) => input.acquisitionCapability };
    const promotionCustomerSemantic = () => undefined;
    const promo = createQuotePromoDiscounts({ acquisition, promotionCustomerSemantic });
    const v2 = createQuotePromotionV2({ ...promo, acquisition, promotionCustomerSemantic,
      minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });
    const automatic = createQuoteAutomaticPromotions<Request>({ ...promo, ...v2, acquisition, resolveEmailEligibility: () => typeof email === 'string' && email.length > 0 });
    const codes = createQuotePromotionCodeAdjustments({ minimumProductPayableMinor: config.quote.acquisition.minimumProductPayableMinor });

    const resolvedClientId = preview ? null : context.actor.customerRef !== null
      ? context.actor.customerRef
      : email !== null && typeof predecessors.eligibility === 'function'
        ? (await predecessors.eligibility(db).resolve(email)).clientId
        : null;
    if (config.purchase.taxBasis === 'tax_exclusive') {
      if (!exclusiveTax) throw new Error('host_binding_required');
      const expansion = await expand('net');
      let reviewedDefinition: PromotionRow | undefined;
      const snapshot: QuoteSnapshot = await executeUsExclusiveQuote({
        bindings: exclusiveTax,
        resolvePromotions: async (subtotal, extra) => {
          // Bind review and admission to the exact rows used for evaluation. Exclude the legacy inclusive demo bundle.
          const activeDefinitions = (await promotions.listActivePromotions()).filter(row => row.id !== `demo-bundle:${config.id}`);
          // A mixed extra opts in by SKU. Ordinary one-time campaigns never become subscription incentives.
          const eligible = extra ? activeDefinitions.filter(row =>
            row.applies_to_payload.cart_mode === 'mixed_extra' && row.applies_to_payload.sku === extra.sku
            && Object.keys(row.applies_to_payload).length === 2 && Object.keys(row.eligibility).length === 0
            && row.trigger_type === 'automatic' && row.code === null && row.stacking_rule === 'exclusive'
            && row.applies_to_kind === 'order_total' && row.discount_type === 'fixed_amount'
            && 'promotion_engine_version' in row && row.promotion_engine_version === 'promotion-engine.v2'
            && 'benefit_kind' in row && row.benefit_kind === 'fixed_amount'
            && 'benefit_lane' in row && row.benefit_lane === 'product'
            && 'benefit_value_minor' in row && row.benefit_value_minor === row.discount_value
            && row.discount_value > 0 && row.discount_value < extra.amountMinor)
            .map(row => ({ ...row, applies_to_payload: { cart_mode: 'one_time' } })) : activeDefinitions;
          const promoDataPort = { ...promotions, listActivePromotions: async () => structuredClone(eligible) };
          const rawShipping = quoteShippingComposition.createQuoteShipping<Request>(config, { ...automatic, ...codes, promoDataPort });
          const customShipping = !isDefaultQuoteShipping(config, rawShipping);
          const shipping = guardQuoteShipping(config, rawShipping);
          const result = await shipping.resolveQuoteShippingPromotions({
            request: extra ? { ...request, mode: 'one_time' } : request,
            atTime, regionCode: config.market.country, currency: config.market.currency,
            referenceProductMinor: subtotal, subtotalGrossMinor: subtotal,
            options: { clientId: resolvedClientId, pricingPolicy },
          });
          const candidate = result.discounts[0];
          if (!candidate) return customShipping ? { ...result, customShipping: true } : result;
          reviewedDefinition = activeDefinitions.find(row => row.id === candidate.promotionId);
          if (!reviewedDefinition) throw new Error('starter_quote_unavailable');
          return { ...result, ...(customShipping ? { customShipping: true } : {}), definitionDigest: digest(reviewedDefinition) };
        },
        db,
        config,
        cart: admitted.cart,
        ...(expansion && bundleSelection ? {
          selection: { ...bundleSelection, lines: expansion.lines },
          bundle: { selection: bundleSelection, expansion, edit: !!context.bundleEdit },
        } : admitted.selection ? { selection: admitted.selection } : {}),
        products: context.quoteProducts ?? config.offer.products,
        payload,
        actor: context.actor,
        requestIdentity,
        atTime,
        // The adapter and the posting after payment use the application clock and refuse a later tax date.
        taxTime: explicitTime ?? new Date(Math.min(Date.parse(atTime), hostTime)).toISOString(),
        offerContext,
        requireDestination: options?.requireDestination === true,
      });
      await checkWinners(snapshot);
      await retainRenewalGroups(db, snapshot, admitted.selection?.subscription);
      const accepted = acceptedRequest(request, snapshot);
      return {
        atTime,
        hostTime,
        request: accepted,
        snapshot,
        expectedOneTimePromotion: snapshot.quote.discounts.length ? reviewedDefinition : undefined,
        token: (admitted.selection || snapshot.quote.discounts.length) && (snapshot.quote.context?.taxCalculationId || context.bundleEdit)
          ? exclusiveReview(snapshot, requireKeyring(keyring).current) : null,
        terms: undefined,
        projection: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor),
        termsRevision: config.legal.revision,
        locale,
      };
    }
    // Evaluate the reviewed definition set once. The draft locks and rechecks the winner.
    const rows = code ? await promotions.listActivePromotions() : undefined;
    const coupon = code && rows ? orderCoupon(rows, code) : undefined;
    const promoDataPort = rows ? { ...promotions, listActivePromotions: async () => rows } : promotions;
    const shipping = guardQuoteShipping(config, quoteShippingComposition.createQuoteShipping<Request>(config, { ...automatic, ...codes, promoDataPort }));
    const expansion = await expand('gross');
    const eligibility = { clientId: resolvedClientId };
    const taxProfile = { included: true as const, country: config.market.country, ...config.purchase.tax };
    const pins = request.lines.flatMap(line => {
      const revisions = context.recurringRevisions;
      if (!revisions || !Object.hasOwn(revisions, line.sku) || request.mode !== 'subscription' || line.modeAtLine === 'one_time') return [];
      return [[line.sku, revisions[line.sku]!] as const];
    });
    const recurringReview: RecurringReview | undefined = pins.length ? {
      editWindowHours: config.subscriptionCreation.editWindowHours,
      compareOneTime: !expansion && pins.length === request.lines.length,
    } : undefined;
    const port = createDbBackedCommerceQuotePort<Request, import('@openlup/platform/pricing').CommerceQuoteCatalogItem, Record<string, never>,
      ReturnType<typeof checkoutOfferContext> & { mode: Request['mode']; cadenceDays: number | null; promoCodes: string[]; starterRequest: string; acquisitionCapability?: typeof ACQUISITION_TERMS_CAPABILITY; starterRenewalTerms?: RenewalRetainedTerms }>({
      quoteCatalogReadPort: createPostgresCommerceQuoteCatalogReadPort(db, { maxItems: starterQuoteCatalogMaxItems,
        // A page must not read and verify the whole catalogue for the offers of one product.
        ...(options?.cartProductsOnly && { skuCodes: [...new Set(request.lines.map(line => line.sku))] }),
        verifyDocument: quoteDocumentVerifier(config.quote.document.schemaId) }),
      isStrictD1Quote: true, commercePriceAuthorityPort: createCommercePriceAuthorityPort(createPostgresCommercePriceAuthorityReadPort(db)),
      taxProfile, supportedTaxProfiles: [taxProfile], regionCode: config.market.country, currency: config.market.currency,
      now: () => atTime, hasPromotionCodePort: false, lineContext: () => ({}),
      quoteContext: input => () => ({ ...(offerContext ?? checkoutOfferContext(input.mode)),
        mode: input.mode, cadenceDays: input.cadenceDays ?? null, promoCodes: input.promoCodes, starterRequest: requestIdentity,
        ...(coupon ? { promotionDigest: digest(coupon) } : {}),
        ...(recurringReview ? { recurringReview, recurringBindings: digest([pins, recurringReview]) } : {}),
        ...(bundleSelection && expansion ? {
          bundleSelection, bundleAllocations: expansion.bundleAllocations,
          ...(card ? { paymentChannel: card.channelKey, paymentScope: card } : {}),
          purchaseSelection: { ...bundleSelection, lines: expansion.lines },
        } : input.purchaseSelection ? { purchaseSelection: input.purchaseSelection } : {}),
        ...(input.acquisitionCapability ? { acquisitionCapability: input.acquisitionCapability } : {}) }),
      ...automatic, ...codes, ...shipping,
    });
    const pricedRequest = expansion ? { ...request, lines: expansion.lines.map(({ lineKey, sku, quantity, mode }) =>
      ({ lineKey, sku, quantity, modeAtLine: mode })) } : request;
    const snapshot = await port.createServerAuthoritativeQuote(pricedRequest, {
      clientId: eligibility.clientId, pricingPolicy, ...(expansion ? { bundlePricing: expansion.bundlePricing } : {}),
    });
    if (reachesNeverFree(snapshot.quote.context.shippingTerms, snapshot.quote.subtotalGross.amountMinor)) throw new Error('starter_quote_unavailable');
    if (coupon && (snapshot.quote.discounts.length !== 1 || snapshot.quote.discounts[0]?.promotionId !== coupon.id
      || snapshot.quote.discounts[0].code !== coupon.code || snapshot.quote.discounts[0].appliesTo !== 'order_total'
      || snapshot.quote.discountTotalGross.amountMinor <= 0))
      throw new Error('starter_promotion_codes_unsupported');
    const terms = snapshot.quote.context.acquisitionTerms;
    await checkWinners(snapshot, coupon?.id ?? terms?.sourcePromotionId);
    const mixed = selected.selection?.subscription && selected.selection.lines.some(line => line.mode === 'one_time');
    if (expansion && terms) throw new Error('purchase_mode_unavailable');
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
    await retainRenewalGroups(db, snapshot, admitted.selection?.subscription);
    const accepted = acceptedRequest(request, snapshot);
    const signer = selected.selection || coupon || pins.length ? selectionReview : acceptance;
    const token = !preview && (terms || selected.selection || coupon || pins.length) ? signer.issuePromotionQuoteAcceptance({ request: accepted, quote: snapshot.quote,
      ...(terms ? { acquisitionTerms: terms } : {}),
      ...(snapshot.quote.context.shippingTerms ? { shippingTerms: snapshot.quote.context.shippingTerms } : {}),
      keyring: requireKeyring(keyring) }) : null;
    return { atTime, hostTime, request: accepted, snapshot, token, terms, recurringPins: pins, ...(coupon ? { expectedOneTimePromotion: coupon } : {}), projection: projectQuote(snapshot, config.quote.acquisition.minimumProductPayableMinor),
      termsRevision: config.legal.revision, locale };
  }
  /** Returns true only when this quote requires an acceptance and the presented one is valid. */
  return { quote, verify(observed: Awaited<ReturnType<typeof quote>>, payload: Record<string, unknown>): boolean {
    const v2 = observed.request.purchaseSelection !== undefined;
    if (!isInclusiveQuoteSnapshot(observed.snapshot)) {
      if (!v2 && !observed.snapshot.quote.discounts.length) {
        if (payload.quoteAcceptance != null) throw new Error('starter_quote_refresh_required');
        return false;
      }
      const keys = requireKeyring(keyring);
      const expiry = v2 && typeof payload.quoteAcceptance === 'string'
        ? /^us-mixed-v1\.(\d{13})\.[a-f0-9]{64}$/.exec(payload.quoteAcceptance)?.[1] : undefined;
      if (v2 && (!expiry || !(Number(expiry) > Date.parse(observed.atTime ?? '')))) throw new Error('starter_quote_refresh_required');
      const tokenMatches = (actual: unknown, expected: string) => {
        if (typeof actual !== 'string') return false;
        const left = Buffer.from(actual, 'utf8'), right = Buffer.from(expected, 'utf8');
        return left.length === right.length && timingSafeEqual(left, right);
      };
      const matchesCurrent = tokenMatches(payload.quoteAcceptance, exclusiveReview(observed.snapshot, keys.current, expiry));
      const matchesPrevious = keys.previous ? tokenMatches(payload.quoteAcceptance, exclusiveReview(observed.snapshot, keys.previous, expiry)) : false;
      if (!matchesCurrent && !matchesPrevious) {
        throw new Error('starter_quote_refresh_required');
      }
      return true;
    }
    const review = v2 || observed.request.promoCodes.length > 0 || !!observed.request.checkout.recurringBindings;
    if (!observed.terms && !review) return false;
    const signer = review ? selectionReview : acceptance;
    const shippingTerms = (observed.snapshot.quote.context as { shippingTerms?: import('@openlup/platform/shipping').ShippingTerms } | undefined)?.shippingTerms;
    if (typeof payload.quoteAcceptance !== 'string' || !isRecord(payload.expectedTotal)
      || typeof payload.expectedTotal.amountMinor !== 'number' || typeof payload.expectedTotal.currency !== 'string'
      || !signer.verifyPromotionQuoteAcceptance({ token: payload.quoteAcceptance, request: observed.request,
        quote: observed.snapshot.quote, ...(observed.terms ? { acquisitionTerms: observed.terms } : {}),
        ...(shippingTerms ? { shippingTerms } : {}),
        expectedTotal: { amountMinor: payload.expectedTotal.amountMinor, currency: payload.expectedTotal.currency }, keyring: requireKeyring(keyring) })) {
      throw new Error('starter_quote_refresh_required');
    }
    return true;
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
        delete nextContext.bundleAllocations;
        delete nextContext.taxPostingSnapshot;
        delete nextContext.paymentChannel;
        delete nextContext.paymentScope;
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
        delete nextContext.promotionDigest;
        delete nextContext.recurringBindings;
        delete nextContext.recurringReview;
        delete nextContext.paymentChannel;
        delete nextContext.paymentScope;
        delete nextContext.bundleAllocations;
        delete nextContext.taxPostingSnapshot;
        inclusive.quote.context = nextContext as unknown as typeof inclusive.quote.context;
      }
      projected = inclusive;
    }
    const expires = !isInclusiveQuoteSnapshot(snap) && snap.quote.context?.reviewExpiresAt;
    const freshness = observed.terms ? introductoryFreshness(observed.terms, observed)
      // Admission judges this end by the database time, so the browser gets that reading with it.
      : typeof expires === 'string' ? { ...(observed.atTime ? { observedAt: new Date(observed.atTime).toISOString() } : {}), validUntil: expires } : undefined;
    const { taxMinor: rawTaxMinor, ...projectionWithoutTax } = observed.projection;
    const projectionBase = taxPendingAddress
      ? projectionWithoutTax
      : { ...projectionWithoutTax, ...(rawTaxMinor === undefined ? {} : { taxMinor: rawTaxMinor }) };
    const base = { ...projectionBase, quote: projected, quoteAcceptance: observed.token,
      ...(observed.request.promoCodes.length ? { taxIncluded: true } : {}),
      ...(freshness ?? {}),
      expectedTotal: observed.snapshot.quote.totalGross };
    const { locale } = observed;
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
  const card = isInclusiveQuoteSnapshot(snapshot) && (snapshot.quote.context as { paymentScope?: unknown } | undefined)?.paymentScope;
  const promotionDigest = (snapshot.quote.context as { promotionDigest?: string } | undefined)?.promotionDigest;
  const retained = (snapshot.quote.context as { starterRenewalTerms?: RenewalRetainedTerms } | undefined)?.starterRenewalTerms;
  const allocations = (snapshot.quote.context as Partial<BundleContext> | undefined)?.bundleAllocations;
  const groups = (snapshot.quote.context as { renewalGroups?: RenewalGroupPrice[] } | undefined)?.renewalGroups;
  const recurringBindings = (snapshot.quote.context as { recurringBindings?: string } | undefined)?.recurringBindings;
  return { ...request, checkout: { ...request.checkout, ...(card ? { paymentScope: card } : {}), ...(promotionDigest ? { promotionDigest } : {}),
    ...(recurringBindings ? { recurringBindings } : {}) },
    ...(groups ? { renewalGroups: groups } : {}), ...(allocations ? { bundleEvidence: allocations } : {}), ...(retained ? { renewalPolicy: { minimumPayableMinor: retained.minimumPayableMinor,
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

// A fresh tax calculation can have new provider IDs while the reviewed money and policy stay equal.
function exclusiveReview({ quote }: CreateExclusiveQuoteResponse, key: string, expiry?: string): string {
  if (quote.context?.purchaseSelection) {
    const until = expiry ?? String(Date.parse(String(quote.context.reviewExpiresAt)));
    const lines = quote.lines.map(({ catalogFacts, ...line }) => {
      if (!catalogFacts) return line;
      const { atTime: _observedAt, ...facts } = catalogFacts;
      return { ...line, catalogFacts: facts };
    });
    const terms = [until, quote.context.exclusiveOffer, quote.context.purchaseSelection, quote.context.shippingTerms ?? null,
      lines, quote.shippingGross ?? null, quote.taxTotal, quote.totalGross, ...(quote.context.paymentScope ? [quote.context.paymentScope] : []),
      ...(quote.context.renewalGroups ? [quote.context.renewalGroups] : [])];
    return `us-mixed-v1.${until}.` + createHmac('sha256', key).update(canonicalCatalogDraftJson(terms)).digest('hex');
  }
  const facts = [quote.context?.exclusiveOffer, quote.context?.subdivisionCode, quote.context?.allocations,
    quote.discounts, quote.lines, quote.shippingGross ?? null, quote.taxTotal, quote.totalGross];
  return 'us-order-v1.' + createHmac('sha256', key).update(canonicalCatalogDraftJson(facts)).digest('hex');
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

export function renewalNotice(quote: OfferQuote, locale: Locale, legalRevision: string) {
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
  if (reachesNeverFree(shipping, Math.max(nextProductMinor, regular))) throw new Error('starter_quote_unavailable');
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
  const context = quote.context as (Partial<BundleContext> & {
    purchaseSelection?: PurchaseSelection; renewalGroups?: RenewalGroupPrice[]; recurringReview?: RecurringReview;
  }) | undefined;
  const review = context?.recurringReview;
  const selection = context?.purchaseSelection;
  const groups = context?.renewalGroups;
  const buyerSelection = context?.bundleSelection ?? (groups && selection?.subscription ? {
    ...selection, subscription: { ...selection.subscription, groups: groups.map(({ cadenceDays, lineKeys }) => ({ cadenceDays, lineKeys })) },
  } : selection);
  if (groups && (!buyerSelection?.subscription?.groups || !isPurchaseSelection(buyerSelection))) throw new Error('starter_quote_refresh_required');
  if (context?.bundleSelection && (!isPurchaseSelection(context.bundleSelection) || !context.bundleAllocations?.length || !selection)) {
    throw new Error('starter_quote_refresh_required');
  }
  if (selection !== undefined && (!isStoredPurchaseSelection(selection) || selection.lines.length !== quote.lines.length
    || selection.lines.some((item, index) => item.sku !== quote.lines[index]?.sku || item.quantity !== quote.lines[index]?.quantity))) {
    throw new Error('starter_quote_refresh_required');
  }
  const lines: OfferQuote['lines'] = quote.lines.map((line, index) => ({ sku: line.sku, quantity: line.quantity, unitMinor: line.unitPriceGross.amountMinor,
    ...(selection ? { lineKey: selection.lines[index]!.lineKey, mode: selection.lines[index]!.mode,
      ...projectBundleAllocation(context?.bundleAllocations?.find(item => item.lineKey === selection.lines[index]!.lineKey)) } : {}),
    lineMinor: line.lineSubtotalGross.amountMinor, baseUnitMinor: line.catalogFacts?.baseUnitAmountMinor ?? line.unitPriceGross.amountMinor }));
  const renewing = selection ? lines.filter(line => line.mode === 'subscription') : lines;
  const nextSubtotal = selection ? renewing.reduce((sum, line) => sum + line.lineMinor, 0) : quote.subtotalGross.amountMinor;
  const schedule = groups && interval ? {
    version: 1 as const, groups, changesAfterSecond: false, regularCadenceDays: interval,
    nextTotalMinor: groups[0]!.totalMinor, nextShippingMinor: groups[0]!.shippingMinor,
    regularTotalMinor: groups[0]!.totalMinor, regularShippingMinor: groups[0]!.shippingMinor,
    revision: digest([quote.currency, quote.totalGross, quote.taxTotal, shippingMinor, shipping, buyerSelection, groups, lines]),
  } : quote.context?.mode === 'subscription' && interval && regularCadenceDays
    ? makeRenewalSchedule({ lines: renewing, ...(selection ? { selection } : {}), currency: quote.currency, taxIncluded: quote.taxIncluded ?? true,
      taxMinor: quote.taxTotal?.amountMinor ?? 0, totalMinor: quote.totalGross.amountMinor, shipping, shippingMinor,
      cadenceDays: interval, regularCadenceDays, nextProductMinor: product ?? nextSubtotal })
    : undefined;
  const renewalSchedule = schedule && review ? { ...schedule, editWindowHours: review.editWindowHours,
    revision: digest([schedule.revision, review.editWindowHours]) } : schedule;
  const oneTimeSubtotalMinor = review?.compareOneTime && quote.lines.every(line => line.catalogFacts)
    ? lines.reduce((sum, line) => sum + line.quantity * line.baseUnitMinor, 0) : undefined;
  const secondTotalMinor = product === undefined ? undefined : renewalSchedule?.nextTotalMinor
    ?? product + (shipping ? resolveThresholdShipping(shipping, product).grossMinor : shippingMinor);
  return { lines, ...(buyerSelection ? { purchaseSelection: buyerSelection } : {}),
    subtotalMinor: quote.subtotalGross.amountMinor, discountMinor: quote.discountTotalGross.amountMinor,
    modeDiscountMinor: quote.lines.reduce((sum,line) => sum - (line.pricingComponents ?? [])
      .filter(component => component.componentType === 'mode_discount').reduce((total,component) => total + component.amountMinor,0),0),
    shippingMinor,
    ...(quote.taxIncluded === false ? { taxMinor: quote.taxTotal.amountMinor, taxIncluded: false } : {}),
    totalMinor: quote.totalGross.amountMinor, currency: quote.currency, mode: quote.context!.mode, cadenceDays: quote.context!.cadenceDays ?? null,
    ...(renewalSchedule ? { renewalSchedule } : {}),
    ...(Number.isSafeInteger(oneTimeSubtotalMinor) ? { oneTimeSubtotalMinor } : {}),
    ...(terms && secondTotalMinor !== undefined ? { acquisitionTerms: terms, secondTotalMinor } : {}) };
}
