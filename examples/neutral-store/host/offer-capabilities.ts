import { ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { assertGovernedSubscriptionOffer, GovernedSubscriptionPolicyError } from '@openlup/platform/subscriptions';
import { z } from 'zod';
import { bundleCards, supportsDiscountCode } from '../shared/cart-draft.ts';
import type { StoreConfig } from '../shared/config.ts';
import { benefitRestriction, grossBoxAndExtra, parseCheckoutCart, selectionPaymentRestriction, selectionRestriction, validateCheckoutCart } from '../shared/offer.ts';
import { operationTypes } from '../shared/operation-types.ts';
import { declaredMixedChannel, referenceCardProvider } from './us-exclusive-tax.ts';

const proposal = z.strictObject({
  cart: z.unknown(), promoCodes: z.unknown().optional(), acquisitionCapability: z.string().optional(),
  payment: z.enum(['provider', 'sandbox', 'missing']).optional(), benefit: z.enum(['coupon', 'intro']).default('coupon'),
});

type Eligibility = 'eligible' | 'blocked' | 'unknown' | 'manual' | 'not_applicable';
function decision(eligibility: Eligibility, reason: string, next: string, verify: string, missingBinding: string | null = null) {
  return { eligibility, reason, missingBinding, next, verify, runtime: 'unknown' as const };
}

const checkCart = 'Repeat with the exact cart on the installation and compare the storefront selection.';
const checkQuote = 'Run offer.validate with current prices, stock, destination and any code. Review the returned terms.';
const checkPurchase = 'Verify the payment channel and a single matching test capture and order after buyer acceptance.';
const checkRenewal = 'Check the retained agreement, next due cycle and scheduler diagnostics.';
const checkRecovery = 'Match the failed renewal and all payment attempts before any retry.';

function cartDecisions(config: StoreConfig, input: z.infer<typeof proposal> | undefined,
  parsed: ReturnType<typeof parseCheckoutCart> | undefined) {
  if (!input || !parsed) {
    const missing = (verify: string) => decision('unknown', 'cart_required', 'Supply the cart on stdin with --proposal.', verify, 'cart');
    return { display: missing(checkCart), quote: missing(checkQuote), purchase: missing(checkPurchase) };
  }
  const admitted = validateCheckoutCart(config, input.cart);
  const selected = parsed.ok ? parsed.selection : undefined;
  if (!admitted.ok) {
    const restriction = selected && selectionRestriction(config,
      !!selected.subscription && selected.lines.some(line => line.mode === 'one_time'), !!selected.subscription?.groups);
    const dynamic = config.offer.bundleSales !== false && selected?.lines.some(line => line.bundle &&
      config.offer.bundleOffers?.some(card => card.nativeVersions?.includes(line.bundle.code)));
    const reason = restriction ?? (dynamic ? 'bundle_version_required' : admitted.issues[0]!.code);
    const unavailable = reason === 'bundle_version_required' || reason === 'unknown_sku';
    const blocked = (verify: string) => unavailable
      ? decision('unknown', reason, 'Read the published catalogue and active bundle versions before building.', verify, 'storefront.catalogue')
      : decision('blocked', reason, 'Review modes, quantities and cadence. Check a single plan or a separate one-time cart.', verify);
    return { display: blocked(checkCart), quote: blocked(checkQuote), purchase: blocked(checkPurchase) };
  }
  const hidden = selected?.lines.some(line => line.bundle && !bundleCards(config).some(card =>
    card.code === line.bundle.code && card.permittedPurchaseModes.includes(line.mode)));
  const display = hidden
    ? decision('blocked', 'bundle_card_unavailable', 'Check the offered bundle modes.', checkCart, 'offer.bundleOffers')
    : decision('eligible', 'declared_selection', 'Show the proposed selection without promising a checkout total.', checkCart);
  function cannotQuote(reason: string, next: string, binding: string | null = null) {
    return { display, quote: decision('blocked', reason, next, checkQuote, binding),
      purchase: decision('blocked', reason, next, checkPurchase, binding) };
  }
  const net = config.purchase.taxBasis === 'tax_exclusive';
  const paymentUnknown = !input.payment || input.payment === 'missing';
  const requirePayment = (verify: string) => decision(input.payment ? 'blocked' : 'unknown', 'payment_channel_required',
    'Identify the intended payment channel and verify its host binding.', verify, 'paymentChannel');
  if (selected && !net && !paymentUnknown) {
    const restriction = selectionPaymentRestriction(config, input.payment === 'sandbox', selected, true);
    if (restriction) return cannotQuote(restriction, 'Use the sandbox for this selection or evaluate a separate V1 cart.', 'providerSelection');
  }
  const codes = operationTypes['offer.validate'].input.shape.promoCodes.safeParse(input.promoCodes, { jitless: true });
  if (!codes.success || (codes.data?.length && !supportsDiscountCode(selected ?? admitted.cart, config)))
    return cannotQuote('starter_promotion_codes_unsupported', 'Check one code on a gross one-time cart without bundles.');
  if (selected && input.payment === 'provider' && grossBoxAndExtra(config, selected)) {
    const binding = (verify: string) => decision('unknown', 'host_binding_required',
      'Check the gross box test card account and installed checkout writer.', verify, 'grossBoxPayment');
    return { display, quote: binding(checkQuote), purchase: binding(checkPurchase) };
  }
  if (admitted.cart.mode === 'subscription') {
    if (input.acquisitionCapability !== ACQUISITION_TERMS_CAPABILITY)
      return cannotQuote('acquisition_terms_capability_required', 'Use a client that reviews subscription-acquisition.v1 terms.', 'acquisitionCapability');
    if (net) {
      try {
        for (const { cadenceDays } of selected?.subscription?.groups ?? [{ cadenceDays: admitted.cart.cadenceDays! }])
          assertGovernedSubscriptionOffer({ pricingMode: 'net_fixed', cadenceDays, hasAcquisitionTerms: config.quote.acquisition.enabled });
      } catch (error) {
        if (!(error instanceof GovernedSubscriptionPolicyError)) throw error;
        return cannotQuote(error.code, 'Check a supported net cadence without welcome terms.');
      }
    }
  }
  if (net && !config.purchase.taxExclusive)
    return cannotQuote('host_binding_required', 'Review the US tax configuration and quote adapter.', 'purchase.taxExclusive');
  const netSelection = net && selected;
  const channel = netSelection ? declaredMixedChannel(config) : undefined;
  if (selected && !net && paymentUnknown)
    return { display, quote: requirePayment(checkQuote), purchase: requirePayment(checkPurchase) };
  if (netSelection && (selected.subscription?.groups || config.purchase.taxExclusive?.channelKey === referenceCardProvider)) {
    if (channel !== referenceCardProvider)
      return cannotQuote('exclusive_tax', 'Check the reference card test channel, provider and account scope.', 'purchase.taxExclusive');
    if (input.payment === 'sandbox' || input.payment === 'missing')
      return cannotQuote('payment_channel_required', 'Verify the reference card test provider for this selection.', 'paymentChannel');
  }
  // An offline mixed quote can still be available without a matching checkout channel.
  const quote = netSelection && !channel
    ? decision('unknown', 'host_binding_required', 'Check offline mixed quote support with the host.', checkQuote, 'offlineMixedQuotes')
    : decision('eligible', 'requires_quote', 'Request a fresh server quote before displaying final prices.', checkQuote);
  let purchase;
  if (netSelection && (!channel || input.payment === 'sandbox')) {
    purchase = decision('blocked', 'exclusive_tax', 'Check the configured test payment and tax channels together.', checkPurchase, 'purchase.taxExclusive.channelKey');
  } else if (paymentUnknown) {
    purchase = requirePayment(checkPurchase);
  } else {
    purchase = decision('eligible', 'requires_acceptance', 'Verify the channel, accepted quote and any recurring consent before checkout.', checkPurchase);
  }
  return { display, quote, purchase };
}

/** A local prediction for fresh work. Never authorize a write or reinterpret a retained order. */
export function offerCapabilities(config: StoreConfig, value?: unknown) {
  const parsed = proposal.optional().safeParse(value);
  if (!parsed.success) throw new Error('invalid_offer_proposal');
  const input = parsed.data;
  const benefit = input?.benefit ?? 'coupon';
  const restriction = benefitRestriction(config, benefit);
  const operatorEdit = { benefit, ...decision(restriction ? 'blocked' : 'eligible', restriction ?? 'preview_required',
    restriction ? 'Leave the schedule unchanged. Check any existing code separately.' : 'Preview the benefit with a sample SKU.',
    'Inspect operator.catalogPublication benefit-preview as an authorized operator.',
    restriction === 'acquisition_disabled' ? 'quote.acquisition.enabled' : null) };
  const cart = input && parseCheckoutCart(config.id, input.cart);
  const once = cart?.ok && cart.cart.mode === 'one_time';
  function job(verify: string) {
    if (once) return decision('not_applicable', 'one_time', 'Check a recurring cart for this operation.', verify);
    if (!config.renewal.enabled)
      return decision('blocked', 'renewal_disabled', 'Review the renewal job configuration with the operator.', verify, 'renewal.enabled');
    if (input?.payment === 'missing')
      return decision('blocked', 'payment_channel_required', 'Check unattended payments on the retained channel.', verify, 'paymentChannel');
    return decision('eligible', 'verify_retained_terms', 'Inspect the agreement and the original payment channel.', verify);
  }
  const recovery = !once && config.purchase.taxBasis === 'tax_exclusive'
    ? decision('manual', 'net_fixed_excluded', 'Use merchant review in Dunning & Failed Renewals. Reconcile tax and payment separately.', checkRecovery)
    : job(checkRecovery);
  return { ...cartDecisions(config, input, cart), operatorEdit, renewal: job(checkRenewal), recovery };
}
