import { z } from 'zod';
import { acquisitionTermsSchema } from '@openlup/platform/pricing/browser';
import { quoteViewSchema, type QuoteView } from '@openlup/platform/storefront';
import { statusWire } from './application-status.ts';
import type { StoreOperationName } from './api.ts';
import { isPurchaseSelection, isRecord, matchesExpectedTotal, unsupportedCartField, type PurchaseSelection } from './offer.ts';
import { configuredLocales } from './locales.ts';
import { customerSupportInput, operatorSupportInput, supportResult } from './support.ts';
import * as accountSchemas from './account-operation-schemas.ts';
import * as intakeSchemas from './intake-operation-schemas.ts';
import * as operatorSchemas from './operator-operation-schemas.ts';
import * as catalogueSchemas from './operator-catalogue-operation-schemas.ts';

const text = z.string();
const id = text.min(1);
const count = z.number().int().positive();
const minor = z.number().int().nonnegative();
const money = z.object({ amountMinor: minor, currency: text });
const date = z.iso.datetime({ offset: true });
const mode = z.enum(['one_time', 'subscription']);
const cadence = count.nullable();
const record = z.record(z.string(), z.unknown());
const emptyInput = z.object({});
const operatorListInput = z.object({ limit: count.max(100).optional() });
const trackingReadInput = z.strictObject({ shipmentRef: id.optional(), grant: text.optional(), locale: text.optional() });
const researchSubmitInput = z.strictObject({
  view: id,
  caseReference: id,
  surveyType: z.enum(['consumer', 'producer']),
  responseData: record,
  locale: text.optional(),
});
const ingestSubmitInput = z.strictObject({ order: record, locale: text.optional() });
const selectionLine = z.object({ sku: id, quantity: count.max(99) });
const cartShape = z.object({ schemaVersion: z.literal(1), configuration: id, mode, cadenceDays: cadence,
  lines: z.array(selectionLine).min(1).max(50).refine(lines => new Set(lines.map(line => line.sku)).size === lines.length) })
  .refine(({ mode, cadenceDays }) => mode === 'one_time' ? cadenceDays === null : cadenceDays !== null && cadenceDays <= 2_147_483_647,
    { path: ['cadenceDays'] });
// Typed callers may forward the parsed value. Check before Zod strips extra
// fields. Managed HTTP requests keep their separate structural replay schema.
const selectionV2 = z.custom<PurchaseSelection>(isPurchaseSelection);
const cart = z.preprocess((value: z.input<typeof cartShape>, ctx) => {
  const path = unsupportedCartField(value);
  if (path) ctx.addIssue({ code: 'custom', path: path.slice(1), message: 'Unsupported v1 purchase selection' });
  return value;
}, cartShape);
const destination = {
  configuration: id, country: text, termsRevision: text, firstName: text, lastName: text, phone: text,
  line1: text, line2: text.optional(), city: text, postalCode: text, subdivisionCode: text.nullish(),
};
const emailAddress = text.refine(value => /^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(value.trim()));
const countryCode = text.regex(/^[A-Z]{2}$/u);
const subdivisionCode = text.refine(value => value === '' || /^[A-Z0-9-]{1,16}$/u.test(value.trim().toUpperCase())).nullish();
const trimmedText = id.refine(value => value === value.trim());
const quoteOptions = {
  cart, email: text.optional(), acquisitionCapability: z.literal('subscription-acquisition.v1').optional(),
  promoCodes: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)).max(1).optional(), locale: text.optional(),
};
const hasPurchaseCapability = (input: { cart: z.input<typeof cart>; acquisitionCapability?: string | undefined }) =>
  input.cart.mode === 'one_time' || input.acquisitionCapability === 'subscription-acquisition.v1';
const capabilityIssue = { path: ['acquisitionCapability'] };
const checkoutScope = z.string().regex(/^[a-f0-9]{64}$/u);
const offerInput = z.strictObject({ ...quoteOptions, ...z.object(destination).partial().shape, subdivisionCode,
  checkoutScope: z.literal(true).optional() })
  .refine(hasPurchaseCapability, capabilityIssue);
const checkoutInput = z.strictObject({ ...quoteOptions, ...destination, country: countryCode, subdivisionCode,
  locale: z.enum(configuredLocales), email: emailAddress.optional(), termsAccepted: z.literal(true),
  firstName: trimmedText, lastName: trimmedText, phone: trimmedText, line1: trimmedText, city: trimmedText, postalCode: trimmedText,
  disclosureVersion: text.optional(), renderedDisclosure: text.optional(), quoteAcceptance: text.optional(),
  expectedTotal: z.strictObject({ amountMinor: minor, currency: text.regex(/^[A-Z]{3}$/u) }),
}).refine(hasPurchaseCapability, capabilityIssue)
  .refine(input => input.configuration === input.cart.configuration, { path: ['configuration'] })
  .refine(input => input.country !== 'US' || Boolean(input.subdivisionCode), { path: ['subdivisionCode'] });
// The opt-in wire contract leaves the typed v1 store extensions unchanged.
export const purchaseSelectionInputs = {
  offer: z.strictObject({ ...offerInput.shape, cart: selectionV2 })
    .refine(input => !input.cart.subscription || input.acquisitionCapability === 'subscription-acquisition.v1', capabilityIssue),
  checkout: z.strictObject({ ...checkoutInput.shape, cart: selectionV2, quoteAcceptance: id })
    .refine(input => !input.cart.subscription || input.acquisitionCapability === 'subscription-acquisition.v1', capabilityIssue)
    .refine(input => input.configuration === input.cart.configuration, { path: ['configuration'] })
    .refine(input => input.country !== 'US' || Boolean(input.subdivisionCode), { path: ['subdivisionCode'] }),
} as const;

// The cart gate already checks cadence and preserves historical one-time bodies
// that omit it or carry an ignored value.
const requestCart = z.union([selectionV2, z.object({ ...cartShape.shape, cadenceDays: z.unknown().optional() })]);
// Destination details may be absent in fixture requests. Producers own legal
// assent, contact admission and reviewed-total checks, including retained replay.
const checkoutRequest = z.object({
  ...z.object(destination).partial().shape, cart: requestCart,
  locale: text.optional(), email: z.unknown().optional(), termsAccepted: z.unknown().optional(),
  disclosureVersion: text.optional(), renderedDisclosure: text.optional(), quoteAcceptance: text.nullish(),
  acquisitionCapability: z.unknown().optional(), promoCodes: z.unknown().optional(), expectedTotal: z.unknown().optional(),
}).refine(value => value.configuration !== undefined || value.email !== undefined || value.termsRevision !== undefined,
  { path: ['configuration'] });
const offerRequest = z.object({ ...offerInput.shape, cart: requestCart, promoCodes: z.unknown().optional(),
  checkoutScope: z.unknown().optional(), acquisitionCapability: z.unknown().optional() });

const quoteEstimate = z.object({
  stock: z.array(z.strictObject({ sku: id, wanted: count, available: minor })).optional(),
  oneTimeSubtotalMinor: minor.optional(),
  purchaseSelection: selectionV2.optional(),
  lines: z.array(selectionLine.extend({ lineKey: id.optional(), mode: mode.optional(),
    bundleLineKey: id.optional(), bundleRevision: id.optional(), bundleIndex: count.optional(), baseUnitMinor: minor, unitMinor: minor, lineMinor: minor })).min(1),
  subtotalMinor: minor, discountMinor: minor, modeDiscountMinor: minor, shippingMinor: minor,
  productPayableMinor: minor.optional(), taxMinor: minor.optional(), taxIncluded: z.boolean().optional(), totalMinor: minor, currency: text,
  mode, cadenceDays: cadence, acquisitionTerms: acquisitionTermsSchema.optional(), secondTotalMinor: minor.optional(),
  renewalNotice: z.strictObject({ disclosureVersion: id.max(128), renderedDisclosure: id.max(65536) }).optional(),
  renewalSchedule: z.strictObject({
    editWindowHours: count.max(720).optional(),
    version: z.literal(1), revision: z.string().regex(/^[a-f0-9]{64}$/u),
    changesAfterSecond: z.boolean(), nextTotalMinor: minor, nextShippingMinor: minor, regularTotalMinor: minor,
    regularShippingMinor: minor, regularCadenceDays: count,
    groups: z.array(z.strictObject({ cadenceDays: count, lineKeys: z.array(id).min(1),
      productMinor: minor, shippingMinor: minor, totalMinor: minor })).min(2).optional(),
  }).optional(),
  observedAt: date.optional(), validUntil: date.optional(),
  quoteView: z.custom<QuoteView>(value => quoteViewSchema.safeParse(value).success).optional(),
});
const checkoutReadyQuote = quoteEstimate.extend({
  quote: z.union([
    z.looseObject({ contractVersion: z.literal('commerce.v0'), quote: z.looseObject({ lines: z.array(record), totalGross: money }) }),
    z.looseObject({ contractVersion: z.literal('commerce.v1'), schemaVersion: z.literal(2),
      quoteId: id, quoteDigest: id, status: text, payableMinor: minor, currency: text, lines: z.array(record) }),
  ]),
  quoteAcceptance: text.nullable(), expectedTotal: money, checkoutScope: checkoutScope.optional(),
});
const offerQuote = z.union([checkoutReadyQuote, quoteEstimate.strict()]);

const order = z.looseObject({ orderRef: id, status: id, purchaseLines: accountSchemas.purchaseLines.optional(), tax: money.optional() });
const timedOrder = order.extend({ createdAt: date, updatedAt: date, activationPending: z.boolean().optional(),
  attemptState: text.optional() });
const handoff = z.object({ kind: z.literal('client-confirmed'), clientSecret: id, attemptRef: id });
const checkoutCreate = z.union([
  order.extend({ total: money, token: id.optional(), paymentHandoff: handoff.optional() }),
  timedOrder.extend({ token: id, paymentHandoff: handoff.optional() }),
]);
const checkoutRead = z.union([
  order.extend({ total: money, mode: z.enum(['one_time_order', 'subscription_cycle']).nullish(),
    cadenceDays: cadence.optional(), recoveryGuidance: record.optional() }),
  timedOrder.extend({ paymentHandoff: handoff.optional() }),
  z.strictObject({ orderRef: id, status: z.literal('paid'), activationPending: z.literal(true).optional(), purchaseLines: accountSchemas.purchaseLines.optional() }),
  z.strictObject({ orderRef: id, status: z.enum(['cancelled', 'expired']) }),
]);
const uuid = text.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
const recoveryToken = text.regex(/^rcv_(?:[A-Za-z0-9_-]{43}|[a-f0-9]{64})$/u);
const challengeToken = text.regex(/^[A-Za-z0-9_-]{43}$/u);
// Fixture order digests accompany a fixture token. Native order references are UUIDs.
const fixtureOrderRef = text.regex(/^[a-f0-9]{64}$/u);
const orderRef = z.union([uuid, fixtureOrderRef]);
const checkoutReference = z.union([z.strictObject({ orderRef: uuid, locale: text.optional() }),
  z.strictObject({ token: recoveryToken, orderRef: orderRef.optional(), locale: text.optional() })]);
const outcome = z.enum(['captured', 'refused', 'expired', 'indeterminate']);
const paymentReference = { orderRef: uuid, token: recoveryToken.optional(), locale: text.optional() };
// Authority and retained-attempt checks own the reference and outcome refusals.
const deferredReference = { orderRef: z.unknown().optional(), token: z.unknown().optional(), locale: text.optional() };
const deferredAttempt = { attemptRef: z.unknown().optional(), outcome: z.unknown().optional() };
const readRequest = z.strictObject(deferredReference);
const simulationRequest = z.object({ ...deferredReference, ...deferredAttempt });
const recoveryRequest = simulationRequest.extend({ action: z.enum(['inspect', 'pay', 'simulate']) });
const paymentRequest = simulationRequest.extend({ action: z.enum(['inspect', 'simulate']) });
const attempt = z.object({ orderRef: id, attemptRef: id.nullable(), state: text.nullable() });
const payment = z.union([
  attempt.extend({
    paymentBlocked: z.boolean().optional(), canTokenPay: z.boolean().optional(), continuationAvailable: z.boolean().optional(),
    readerAuthority: z.literal('customer').optional(), methodKey: text.nullable().optional(),
    canInlineRetry: z.boolean().optional(), canCardRetry: z.boolean().optional(), recoveryGuidance: record.optional(),
    action: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('redirect'), url: text }),
      z.object({ kind: z.literal('embedded'), provider: text, actionToken: id }),
    ]).optional(),
  }),
  z.strictObject({ methodKey: z.null() }),
]);
const recoveryReference = { token: recoveryToken, orderRef: uuid.optional(), locale: text.optional() };
const lineage = z.object({ originalOrderRef: id, latestOrderRef: id });
const recoveryInspection = lineage.extend({ sandboxPayment: z.literal(true).optional() });
const simulation = z.strictObject({ originalOrderRef: z.guid(), latestOrderRef: z.guid(), state: outcome });
const execution = z.object({ latestOrderRef: id, attemptRef: id, state: id });
const recovery = z.union([
  recoveryInspection.extend({ recoverable: z.literal(true), recoveryKind: z.enum(['retry_existing', 'recreate_expired']).optional(),
    order: z.object({ orderId: id, orderRef: id, orderNumber: text, clientId: id, paymentIntentId: id.nullable(),
      mode: text, cadenceDays: cadence, createdAt: date, total: money }), paymentResolution: record.optional(),
    recreatedExecution: execution.optional() }),
  recoveryInspection.extend({ recoverable: z.literal(false), fallback: z.enum(['fresh_checkout', 'customer_account']).optional(),
    terminalStatus: z.enum(['paid', 'cancelled', 'order_changed']).optional(), activationPending: z.literal(true).optional(), purchaseLines: accountSchemas.purchaseLines.optional(),
    paidOrder: z.object({ orderId: id, orderRef: id, clientId: id }).optional(), recreatedExecution: execution.optional() })
    .refine(value => (!value.activationPending && !value.purchaseLines) || value.terminalStatus === 'paid'),
  lineage.extend(execution.shape),
  simulation,
  z.strictObject({ recoverable: z.literal(false) }),
]);

const subscription = z.object({ subscriptionId: id, status: id, nextCycleAt: date.nullable() });
const subscriptionWindow = subscription.extend({ editCutoffAt: date.nullable() });
const subscriptionTerms = subscriptionWindow.extend({ cadenceDays: count, templateVersion: z.number().int(),
  recurringTotal: money.nullable() });
const variant = z.object({ variantId: id, isAddon: z.boolean(), sortOrder: z.number().int() });
const renewalSubscription = subscriptionWindow.extend({
  review: operatorSchemas.renewalReview.optional(),
  cardBinding: z.union([z.object({ kind: z.literal('individual'), methodId: uuid }),
    z.object({ kind: z.enum(['group', 'unavailable']), unusable: z.boolean().optional(), methodId: uuid.optional() })]).optional(),
  careRevision: checkoutScope.optional(), cadenceDays: count.optional(),
  shippingSavedAddressId: id.nullable(), blocker: text.nullable(), pause: record.nullable(), winback: record.nullable(),
  chargeAt: date.nullable(), nextCharge: money.extend({ source: text, regularAmountMinor: minor.optional(), cadenceDays: count.optional(),
    itemAmountMinor: minor.optional(), discountMinor: minor.optional(), shippingMinor: minor.optional(), taxMinor: minor.optional(),
    amountBasis: z.enum(['exclusive', 'inclusive']).optional(), taxStatus: z.enum(['pending', 'included', 'fixed']).optional(),
    items: z.array(z.object({ sku: id, quantity: count })).optional(), chargeAt: date.nullable() }).nullable(),
  promisedArrival: z.object({ available: z.literal(false) }), action: record.nullable(), payment: record.nullable(),
  deliveryAlignment: record.nullable(), effectiveAddress: record.nullable(), saveOfferGeneration: text.nullable(),
});
const saveOfferIdentity = { subscriptionRef: id, generation: id };
const pausePreset = z.enum(['2_weeks', '1_month', 'indefinite']);
const saveOffer = z.discriminatedUnion('kind', [
  z.object({ ...saveOfferIdentity, kind: z.literal('skip') }),
  z.object({ ...saveOfferIdentity, kind: z.literal('reschedule'), newNextCycleAt: text }),
  z.object({ ...saveOfferIdentity, kind: z.literal('pause'), preselectedPausePreset: pausePreset,
    pausePresets: z.array(z.object({ pausePreset, duration: z.union([
      z.object({ unit: z.enum(['days', 'months']), value: count }), z.object({ unit: z.literal('indefinite') }),
    ]) })) }),
]);
const account = z.object({
  profile: z.object({ clientId: id, email: id, firstName: text.nullable(), lastName: text.nullable(),
    lifecycleStage: z.enum(['lead', 'tester', 'customer', 'inactive']), phone: text.nullable().optional(),
    subscriptions: z.array(subscription.extend({ cadenceDays: count, paymentMethodKind: text.nullable() })).optional(),
    recentOrders: z.array(z.object({ orderId: id, orderRef: id, status: id,
      mode: z.enum(['one_time', 'subscription_cycle']), total: money, createdAt: date })).optional(),
  }).nullable(),
  subscriptionControl: z.object({ contractVersion: z.literal('customer.subscription_control.v1'),
    subscriptions: z.array(subscriptionTerms.extend({ lines: z.array(variant.extend({ quantity: count })) })),
  }).nullable(),
  renewal: z.object({ subscriptions: z.array(renewalSubscription) }).nullable(),
  saveOffer: saveOffer.nullish(),
  subscriptionEditors: z.array(subscriptionTerms.extend({ compositionConstraint: record.nullable(),
    bundles: z.array(z.object({ lineKey: id, code: id, quantity: count, editable: z.boolean(),
      groups: z.array(z.object({ quantity: count, skus: z.array(id) })).optional(), limits: z.record(id, count).optional(),
      choices: z.array(z.object({ sku: id, quantity: count })) })).optional(),
    offerVersion: z.enum(['classic', 'sized.v1']), canEditUpcomingPackage: z.boolean(), editBlockedReason: text.nullable(),
    lines: z.array(variant.extend({ lineId: id, qty: count, sku: text.nullable(), title: text.nullable(),
      unitPrice: money.nullable(), lineSubtotal: money.nullable() })) })),
  accountEvents: z.array(record).nullable(),
  fullProjection: z.object({ ok: z.literal(false), code: z.literal('starter_account_projection_binding_required') }),
});

// Validate the producer's public projection without requiring clients of older hosts
// to use the stronger host-side shapes.
const currency = text.regex(/^[A-Z]{3}$/u);
const payable = money.extend({ currency });
const pricingComponent = z.object({ scope: z.enum(['line', 'order']),
  componentType: z.enum(['base_unit', 'mode_discount', 'qty_tier', 'promo', 'loyalty', 'shipping', 'bundle']),
  amountMinor: z.number().int(), reasonCode: id, reasonPayload: record });
const publicQuoteV0 = z.object({
  contractVersion: z.literal('commerce.v0'),
  quote: z.object({ currency, taxIncluded: z.boolean(), lines: z.array(z.object({
    sku: id, productSlug: id, quantity: count.max(99), unitPriceGross: payable, lineSubtotalGross: payable,
    tax: z.object({ included: z.boolean(), country: id, category: id, vatRateBps: minor.max(10_000),
      legalBasis: id, netAmount: payable, vatAmount: payable, grossAmount: payable }),
    pricingComponents: z.array(pricingComponent).optional(), catalogFacts: z.never().optional(),
  })).min(1), discounts: z.array(z.object({ promotionId: id, appliesTo: z.enum(['order_total', 'line', 'shipping']),
    amountOffMinor: minor, reasonCode: id, code: text.nullish(), label: text.optional() })),
  pricingComponents: z.array(pricingComponent).optional(),
  context: z.object({ mode, cadenceDays: cadence.optional(), promoCodes: z.array(text),
    starterRenewalTerms: z.never().optional(), taxPostingSnapshot: z.never().optional() }).optional(),
  subtotalGross: payable, discountTotalGross: payable, shippingGross: payable.optional(),
  shippingDiscountGross: payable.optional(), totalGross: payable, netTotal: payable, taxTotal: payable }),
});
// The host checks Quote V2 against the platform's integrity validator.
const publicQuoteV2 = z.object({
  contractVersion: z.literal('commerce.v1'), schemaVersion: z.literal(2),
  payableMinor: minor, currency,
});
const offerWire = z.union([
  checkoutReadyQuote.extend({ quote: z.discriminatedUnion('contractVersion', [publicQuoteV0, publicQuoteV2]), expectedTotal: payable })
    .refine(({ quote, expectedTotal, totalMinor, currency }) => matchesExpectedTotal(expectedTotal, { amountMinor: totalMinor, currency })
      && matchesExpectedTotal(expectedTotal, quote.contractVersion === 'commerce.v0' ? quote.quote.totalGross
        : { amountMinor: quote.payableMinor, currency: quote.currency }), { path: ['expectedTotal'] }),
  quoteEstimate.extend({ quote: z.never().optional(), expectedTotal: z.never().optional(),
    quoteAcceptance: z.never().optional(), checkoutScope: z.never().optional() }),
]);

const guidance = z.object({ version: z.literal(1), paymentAttemptId: id, purchaseContext: id, cause: id,
  methodKind: id.nullable(), methodKey: id.nullable(),
  operation: z.enum(['one_time_payment', 'recurring_setup', 'stored_method_payment']).nullable(), restriction: z.enum(['method', 'instrument', 'operation']).nullable(),
  actions: z.array(z.enum(['change_instrument', 'change_method', 'correct_data', 'authenticate'])),
  consecutiveRefusals: minor.max(2).nullable(), emphasis: z.enum(['normal', 'recommended']) });
const nativeOrder = z.object({ orderRef: uuid, status: id, activationPending: z.literal(true).optional(), purchaseLines: accountSchemas.purchaseLines.optional(), total: payable, tax: payable.optional(), createdAt: z.never().optional(), updatedAt: z.never().optional() });
const nativeCreate = nativeOrder.extend({ token: recoveryToken.optional(), paymentHandoff: handoff.optional() });
const fixtureOrder = z.object({ ...timedOrder.shape, orderRef: fixtureOrderRef,
  status: z.enum(['pending_payment', 'paid', 'expired']), token: recoveryToken.optional(), total: payable.optional(),
  tax: payable.optional(), mode: mode.optional(), cadenceDays: cadence.optional(),
  paymentHandoff: handoff.optional(), sandboxPayment: z.literal(true).optional() });
const retainedAmounts = (value: { total?: z.output<typeof payable> | undefined; tax?: z.output<typeof payable> | undefined }) =>
  value.tax === undefined || value.tax.currency === value.total?.currency;
const taxCurrencyIssue = { path: ['tax'] };
const fixtureRead = fixtureOrder.refine(retainedAmounts, taxCurrencyIssue);
const fixtureCreate = fixtureOrder.extend({ token: recoveryToken }).refine(retainedAmounts, taxCurrencyIssue);
const createWire = z.union([nativeCreate.refine(retainedAmounts, taxCurrencyIssue), fixtureCreate]);
const resumeWire = z.union([nativeCreate.extend({
  originalReviewAccepted: z.literal(true).optional(),
}).refine(retainedAmounts, taxCurrencyIssue), fixtureCreate]);
const terminalOrder = z.object({ orderRef: uuid, status: z.enum(['paid', 'cancelled', 'expired']),
  activationPending: z.literal(true).optional(), purchaseLines: accountSchemas.purchaseLines.optional(),
  total: z.never().optional(), tax: z.never().optional(), createdAt: z.never().optional(), updatedAt: z.never().optional(),
  mode: z.never().optional(), cadenceDays: z.never().optional(), recoveryGuidance: z.never().optional() });
const readWire = z.union([nativeOrder.extend({ mode: z.enum(['one_time_order', 'subscription_cycle']).nullish(),
  cadenceDays: cadence.optional(), recoveryGuidance: guidance.optional() }).refine(retainedAmounts, taxCurrencyIssue), fixtureRead, terminalOrder]);
const continuation = z.discriminatedUnion('action', [
  z.object({ action: z.literal('resume'), checkoutScope: checkoutScope.optional(), locale: text.optional() }),
  z.object({ action: z.literal('abandon'), checkoutScope: checkoutScope.optional(), locale: text.optional() }),
]);
const abandonment = z.union([
  z.object({ abandoned: z.literal(false), checkoutScope: checkoutScope.optional(), orderRef: z.never().optional(), status: z.never().optional() }),
  z.object({ abandoned: z.literal(false), orderRef, status: id, checkoutScope: z.never().optional() }),
  z.object({ abandoned: z.literal(true), orderRef, status: z.never().optional(), checkoutScope: z.never().optional() }),
]);

const continuationWire = (input: Record<string, unknown>) => input.action === 'resume' ? resumeWire
  : abandonment.refine(value => !('checkoutScope' in value) && 'orderRef' in value
    || ('checkoutScope' in value ? value.checkoutScope : undefined) === input.checkoutScope, { path: ['checkoutScope'] });

const fixtureAction = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('redirect'), url: id }),
  z.object({ kind: z.literal('embedded'), provider: id, actionToken: id }),
]);
const nativeAttempt = z.object({ orderRef: uuid, attemptRef: uuid, state: id });
const paymentInspection = z.object({ orderRef: uuid, attemptRef: uuid.nullable(), state: id.nullable(), paymentBlocked: z.boolean() });
const fixturePayment = z.union([
  z.object({ methodKey: z.null(), orderRef: z.never().optional(), attemptRef: z.never().optional(),
    state: z.never().optional(), action: z.never().optional(), paymentBlocked: z.never().optional(), canInlineRetry: z.never().optional(), canCardRetry: z.never().optional() }),
  z.object({ orderRef: fixtureOrderRef, attemptRef: fixtureOrderRef, state: id, methodKey: id, canInlineRetry: z.boolean(),
    canCardRetry: z.boolean().optional(), action: fixtureAction.optional() }),
]);
const inspectPaymentWire = z.union([
  paymentInspection.extend({ readerAuthority: z.literal('customer'), canTokenPay: z.never().optional(),
    continuationAvailable: z.never().optional(), methodKey: z.never().optional(), canInlineRetry: z.never().optional() }),
  paymentInspection.extend({ readerAuthority: z.never().optional(), canTokenPay: z.boolean(), continuationAvailable: z.boolean(),
    methodKey: id.nullable(), canInlineRetry: z.boolean(), recoveryGuidance: guidance.optional() }),
  fixturePayment,
]);
const simulatedAttempt = nativeAttempt.extend({ state: outcome, paymentBlocked: z.never().optional() });
const recoveryExecution = lineage.extend({ attemptRef: uuid, state: id });
const recoverySimulation = lineage.extend({ state: outcome, attemptRef: z.never().optional(), recoverable: z.never().optional() });
const recoveryResolution = z.discriminatedUnion('kind', [
  z.object({ kind: z.enum(['retry_new', 'awaiting_provider', 'manual_review']), clientAction: z.never().optional() }),
  z.object({ kind: z.literal('resume_existing'), clientAction: z.object({ kind: id }) }),
]);
const recoveryInspectionWire = z.union([
  recovery.options[0].extend({ paymentResolution: recoveryResolution.optional() }),
  recovery.options[1],
  recovery.options[4],
]);
const fixturePay = fixtureOrder.extend({ action: fixtureAction.nullable().optional(), attemptRef: fixtureOrderRef.optional(),
  state: id.optional() }).refine(retainedAmounts, taxCurrencyIssue);
const nativeRetry = nativeAttempt.extend({ clientAction: z.object({ kind: id, provider: id.optional(),
  clientSecret: id.optional(), url: id.optional() }) });
const fixtureReference = z.object({ token: recoveryToken, orderRef: fixtureOrderRef.optional() });
const accepted = z.object({ accepted: z.literal(true) });
const verified = z.object({ expiresAt: date });
const authOperatorInput = z.union([z.object({ token: challengeToken }), z.object({ token: z.never().optional(), email: emailAddress })]);
const authOperatorResult = z.union([accepted.extend({ expiresAt: z.never().optional() }), verified.extend({ accepted: z.never().optional() })]);
const recoveryStartWire = z.discriminatedUnion('recoverable', [
  z.object({ contractVersion: z.literal('commerce.checkout-recovery.v1'), recoverable: z.literal(true),
    token: id, mode: z.enum(['subscription_cycle', 'one_time_order']) }),
  z.object({ contractVersion: z.literal('commerce.checkout-recovery.v1'), recoverable: z.literal(false),
    fallback: z.enum(['fresh_checkout', 'customer_account']) }),
]);

type Admission = 'public' | 'customer' | 'operator';

const checked = <Input extends z.ZodType, Result extends z.ZodType, Wire extends z.ZodType = Result>(
  admission: Admission, schemas: { input: Input; result: Result; request?: z.ZodType | null; wire?: Wire; select?: (input: Record<string, unknown>, context?: catalogueSchemas.ReceiptContext) => z.ZodType },
) => ({ admission, ...schemas, request: schemas.request === undefined ? schemas.input : schemas.request, wire: (schemas.wire ?? schemas.result) as Wire });

// Producers with authority, replay, or policy precedence parse at their
// existing decision point. All entries use the same serialized success check.
const checkedAtBinding = <Input extends z.ZodType, Result extends z.ZodType, Wire extends z.ZodType = Result>(
  admission: Admission, schemas: { input: Input; result: Result; wire?: Wire; select?: (input: Record<string, unknown>, context?: catalogueSchemas.ReceiptContext) => z.ZodType },
) => checked(admission, { ...schemas, request: null });

const paymentPreferences = z.object({ preferences: z.array(accountSchemas.paymentPreference), preference: z.never().optional() });
const savedPaymentPreference = z.object({ preference: accountSchemas.paymentPreference, preferences: z.never().optional() });
const deliveryPreferences = z.object({ preferences: z.array(accountSchemas.deliveryPreference), preference: z.never().optional() });
const savedDeliveryPreference = z.object({ preference: accountSchemas.deliveryPreference, preferences: z.never().optional() });
const renewalWire = renewalSubscription.extend({
  pause: z.object({ pausePreset: id, pauseStartedAt: date, pauseEndsAt: date.nullable() }).nullable(),
  winback: z.object({ subscription_id: uuid, status: id, refusal: text.nullable(), delivery_reference: text.nullable() }).nullable(),
  action: z.object({ subscriptionId: uuid, orderId: uuid.nullable(),
    blockedReason: z.enum(['payment_blocked', 'payment_expired', 'payment_failed']),
    failureCause: z.enum(['needs_confirmation', 'method_cannot_recur', 'method_dead', 'method_data_invalid', 'method_missing', 'unknown']),
    recoveryEligible: z.boolean(), dueAt: date.nullable(), nextRetryAt: date.nullable() }).nullable(),
  payment: z.object({ healthState: text.nullable(), unattendedChargeAuthorizedAt: date.nullable(), stockWaitState: text.nullable() }).nullable(),
  deliveryAlignment: z.object({ state: z.enum(['protected', 'aligned']) }).nullable(),
  effectiveAddress: z.object({ action: z.literal('change_shipping_address'), payload: record,
    reason: text.nullable().optional(), futureDestinationId: uuid.optional(),
    appliesFrom: z.enum(['current_parcel', 'next_parcel']).optional(),
    outcome: z.enum(['applied', 'applied_from_next_parcel']).optional() }).nullable(),
  saveOfferGeneration: checkoutScope.nullable(),
});
const accountWire = account.extend({
  renewal: z.object({ subscriptions: z.array(renewalWire) }).nullable(),
  accountEvents: z.array(z.object({ eventId: uuid, eventType: id, entityType: id,
    entityId: text.nullable(), occurredAt: date })).nullable(),
});
const accountRead = accountWire.extend({ saveOffer: z.never().optional() });
// Strict v1 input keeps unrecognized metadata out of the host database.
// V2 already rejects extra fields at every level, including bundle choices.
const savedSelection = z.union([cartShape.strict().safeExtend({
  lines: z.array(selectionLine.strict().extend({ sku: text.regex(/^[A-Za-z0-9._:-]{1,160}$/u) }))
    .min(1).max(50).refine(lines => new Set(lines.map(line => line.sku)).size === lines.length),
}), selectionV2]);
const cartScope = text.regex(/^[a-f0-9]{64}$/u);
const accountReadWithOffer = accountWire.extend({ saveOffer: saveOffer.nullable() });

/** Ordered operation declarations own admission and the starter's wire schemas. */
const declarations = [
  ['checkout.tokenPay', checked('public', { input: z.union([z.object({ token: recoveryToken, methodKey: id, executionRail: text.optional() }), fixtureReference]), result: z.union([nativeAttempt, fixturePay]) })],
  ['checkout.inlineRetry', checked('public', { input: z.union([z.object({ orderRef: uuid, expectedAttemptRef: uuid, retryRequestId: uuid, methodKey: id, executionRail: text.optional() }), z.object({ orderRef: fixtureOrderRef, expectedAttemptRef: fixtureOrderRef, retryRequestId: id.refine(value => Boolean(value.trim())) })]), result: z.union([nativeRetry, fixturePay]) })],
  ['checkout.payment', checked('public', { input: z.union([
    z.strictObject({ action: z.literal('inspect'), ...paymentReference, attemptRef: z.unknown().optional(), outcome: z.unknown().optional() }),
    z.object({ action: z.literal('inspect'), token: recoveryToken, orderRef: fixtureOrderRef.optional() }),
    z.strictObject({ action: z.literal('simulate'), ...paymentReference, attemptRef: uuid, outcome }),
  ]), request: paymentRequest, result: payment, select: input => input.action === 'inspect' ? inspectPaymentWire : simulatedAttempt })],
  ['checkout.paymentSimulate', checked('public', { input: z.union([z.object({ ...paymentReference, attemptRef: uuid, outcome }), fixtureReference.extend({ attemptRef: fixtureOrderRef.optional(), outcome })]), request: simulationRequest, result: z.union([simulatedAttempt, fixtureRead]) })],
  ['checkout.paymentLink', checked('public', { input: z.strictObject({ locale: text.optional() }), result: z.object({ sent: z.literal(true) }) })],
  ['checkout.recovery', checked('public', { input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('inspect'), ...recoveryReference, orderRef: orderRef.optional(), attemptRef: z.unknown().optional(), outcome: z.unknown().optional() }),
    z.strictObject({ action: z.literal('pay'), ...recoveryReference, attemptRef: z.unknown().optional(), outcome: z.unknown().optional() }),
    z.strictObject({ action: z.literal('simulate'), ...recoveryReference, orderRef: uuid, attemptRef: uuid, outcome }),
  ]), request: recoveryRequest, result: recovery, select: input => input.action === 'inspect' ? recoveryInspectionWire : input.action === 'pay' ? recoveryExecution : recoverySimulation })],
  ['checkout.recoverySimulate', checked('public', { input: z.object({ ...recoveryReference, orderRef: uuid, attemptRef: uuid, outcome }), request: simulationRequest, result: recoverySimulation })],
  ['checkout.create', checked('public', { input: checkoutInput, request: checkoutRequest, result: checkoutCreate, wire: createWire })],
  ['checkout.continuation', checked('public', { input: continuation, request: z.object({ ...continuation.options[0].shape, action: z.enum(['resume', 'abandon']), checkoutScope: z.unknown().optional() }), result: z.union([resumeWire, abandonment]), select: continuationWire })],
  ['checkout.read', checked('public', { input: checkoutReference, request: readRequest, result: checkoutRead, wire: readWire })],
  ['payment.simulate', checked('public', { input: z.union([z.object({ ...paymentReference, orderRef: uuid.optional(), outcome }), fixtureReference.extend({ attemptRef: fixtureOrderRef.optional(), outcome })]), request: simulationRequest, result: z.union([nativeOrder.extend({ renewalAttachment: z.enum(['complete', 'pending']).optional() }).refine(retainedAmounts, taxCurrencyIssue), fixtureRead]) })],
  ['payment.recover', checked('public', { input: z.object({ token: text.regex(/^(?:rcv_)?[A-Za-z0-9_-]{43}$/u), action: z.enum(['authorize', 'read']).nullish(), orderRef: uuid.optional(), caseRef: uuid.optional(), operationRef: uuid.optional(), expectedAttempt: z.int().positive().optional(), includeDetails: z.boolean().optional(), locale: text.optional() }), result: z.object({ state: z.enum(['recovered', 'awaiting_confirmation', 'authorized_retry', 'method_unavailable', 'exhausted']),
    renewal: z.object({ orderRef: uuid, subscriptionRef: uuid, total: money,
      failedAttempts: z.int().positive().optional(), automaticRetryLimit: z.int().positive().optional(),
      nextRetryAt: z.iso.datetime().nullable().optional(),
      /** An earlier payment ended without an answer from the provider. */
      unconfirmed: z.boolean().optional(),
      phase: z.enum(['scheduled', 'processing', 'dispatched', 'review_required']).optional() }).optional() }) })],
  ['account.billing', checkedAtBinding('customer', { input: accountSchemas.billingInput, result: accountSchemas.billingResult })],
  ['account.defaults', checkedAtBinding('customer', { input: accountSchemas.defaultsInput, result: accountSchemas.defaultsResult })],
  ['account.addresses', checkedAtBinding('customer', { input: accountSchemas.addressesInput, result: accountSchemas.addressesResult })],
  ['account.paymentPreference', checkedAtBinding('customer', { input: accountSchemas.paymentPreferenceInput, result: z.union([paymentPreferences, savedPaymentPreference]), select: input => input.action === 'read' ? paymentPreferences : savedPaymentPreference })],
  ['account.deliveryPreference', checkedAtBinding('customer', { input: accountSchemas.deliveryPreferenceInput, result: z.union([deliveryPreferences, savedDeliveryPreference]), select: input => input.action === 'read' ? deliveryPreferences : savedDeliveryPreference })],
  ['subscription.savedAddress', checkedAtBinding('customer', { input: accountSchemas.savedAddressInput, result: accountSchemas.savedAddressResult })],
  ['account.profile', checkedAtBinding('customer', { input: accountSchemas.profileInput, result: accountSchemas.profileResult })],
  ['account.support', checked('customer', { input: customerSupportInput, result: supportResult })],
  ['account.invoiceCorrection', checkedAtBinding('customer', { input: accountSchemas.invoiceCorrectionInput, result: accountSchemas.invoiceCorrectionResult })],
  ['checkout.recoveryStart', checked('customer', { input: z.union([z.strictObject({ orderRef: uuid, locale: text.optional() }), z.strictObject({ subscriptionRef: uuid, locale: text.optional() })]), result: recoveryStartWire })],
  ['operator.paymentLink', checkedAtBinding('operator', { input: operatorSchemas.paymentLinkInput, result: operatorSchemas.paymentLinkResult, select: operatorSchemas.paymentLinkWire })],
  ['operator.replacement', checkedAtBinding('operator', { input: operatorSchemas.replacementInput, result: operatorSchemas.replacementResult, select: operatorSchemas.replacementWire })],
  ['operator.cancelFulfillment', checkedAtBinding('operator', { input: operatorSchemas.cancelFulfillmentInput, result: operatorSchemas.fulfillmentMutation, select: operatorSchemas.cancelFulfillmentWire })],
  ['operator.prepareShipment', checkedAtBinding('operator', { input: operatorSchemas.prepareShipmentInput, result: operatorSchemas.fulfillmentMutation, select: operatorSchemas.prepareShipmentWire })],
  ['operator.releaseRenewalHold', checkedAtBinding('operator', { input: operatorSchemas.releaseRenewalHoldInput, result: operatorSchemas.releaseRenewalHoldResult, select: operatorSchemas.releaseRenewalHoldWire })],
  ['account.read', checkedAtBinding('customer', {
    input: z.strictObject({ saveOfferFor: z.union([uuid, z.templateLiteral([id, '-subscription'])]).optional() }),
    result: account,
    select: input => input.saveOfferFor === undefined ? accountRead : accountReadWithOffer,
  })],
  ['account.orders', checkedAtBinding('customer', { input: accountSchemas.accountOrdersInput, result: z.union([accountSchemas.accountOrder, accountSchemas.accountOrderList]), select: input => (input.orderRef ?? input.orderId) === undefined ? accountSchemas.accountOrderList : accountSchemas.accountOrder })],
  ['account.orderDetail', checkedAtBinding('customer', { input: accountSchemas.orderDetailInput, result: accountSchemas.orderDetailResult })],
  ['account.paymentMethods', checkedAtBinding('customer', { input: accountSchemas.paymentMethodsInput, result: accountSchemas.paymentMethodsResult })],
  ['account.paymentMethodSetup', checked('customer', { input: accountSchemas.paymentMethodSetupInput, result: accountSchemas.paymentMethodSetupResult })],
  ['account.deliveryAlignmentConfirm', checkedAtBinding('customer', { input: accountSchemas.deliveryAlignmentConfirmInput, result: accountSchemas.deliveryAlignmentConfirmResult })],
  ['account.invoice', checkedAtBinding('customer', { input: accountSchemas.invoiceInput, result: z.union([accountSchemas.invoiceHistory, accountSchemas.invoiceDownload]), select: input => input.documentRef === undefined ? accountSchemas.invoiceHistory : accountSchemas.invoiceDownload })],
  ['account.consent', checkedAtBinding('customer', { input: accountSchemas.consentInput, result: accountSchemas.consentResult })],
  ['subscription.cancelDirect', checkedAtBinding('customer', { input: accountSchemas.cancelDirectInput, result: accountSchemas.lifecycleResult })],
  ['subscription.cancelFeedback', checkedAtBinding('customer', { input: accountSchemas.feedbackInput, result: accountSchemas.feedbackResult })],
  ['subscription.acceptSaveOffer', checkedAtBinding('customer', { input: accountSchemas.saveOfferInput, result: accountSchemas.lifecycleResult })],
  ['subscription.command', checkedAtBinding('customer', { input: accountSchemas.subscriptionCommandInput, result: z.union([accountSchemas.lifecycleResult, accountSchemas.editorApplyResult]), select: input => Object.hasOwn(input, 'request') ? accountSchemas.editorApplyResult : accountSchemas.lifecycleResult })],
  ['subscription.preview', checkedAtBinding('customer', { input: accountSchemas.previewInput, result: accountSchemas.previewResult })],
  ['subscription.catalog', checkedAtBinding('customer', { input: accountSchemas.editorCatalogueInput, result: z.union([accountSchemas.editorClassicCatalogue, accountSchemas.editorSizedCatalogue]), select: input => input.mode === 'classic' ? accountSchemas.editorClassicCatalogue : accountSchemas.editorSizedCatalogue })],
  ['subscription.address', checkedAtBinding('customer', { input: accountSchemas.destinationInput, result: accountSchemas.destinationResult })],
  ['return.request', checkedAtBinding('customer', { input: accountSchemas.returnInput, result: accountSchemas.returnResult })],
  ['auth.request', checked('public', { input: z.strictObject({ email: emailAddress, locale: text.optional() }), result: z.object({ accepted: z.literal(true) }) })],
  ['auth.verify', checked('public', { input: z.strictObject({ token: challengeToken, locale: text.optional() }), result: z.object({ expiresAt: date }) })],
  ['auth.callback', checked('public', { input: z.strictObject({ token: challengeToken, state: text.optional(), locale: text.optional() }), result: z.object({ expiresAt: date }) })],
  ['auth.signOut', checked('public', { input: z.strictObject({ locale: text.optional() }), result: z.object({ signedOut: z.literal(true) }) })],
  ['auth.operator', checked('public', { input: authOperatorInput, result: authOperatorResult, select: input => Object.hasOwn(input, 'token') ? verified : accepted })],
  ['operator.orders', checked('operator', { input: emptyInput, result: operatorSchemas.ordersResult })],
  ['operator.order', checkedAtBinding('operator', { input: operatorSchemas.operatorOrderInput, result: operatorSchemas.orderResult })],
  ['operator.hold', checkedAtBinding('operator', { input: operatorSchemas.holdInput, result: operatorSchemas.holdResult, select: operatorSchemas.holdWire })],
  ['operator.release', checkedAtBinding('operator', { input: operatorSchemas.releaseInput, result: operatorSchemas.holdResult, select: operatorSchemas.releaseWire })],
  ['operator.cancelUnpaid', checkedAtBinding('operator', { input: operatorSchemas.orderTransitionInput, result: operatorSchemas.orderTransitionResult, select: input => operatorSchemas.orderTransitionWire(input, 'cancelled') })],
  ['operator.externalRefund', checkedAtBinding('operator', { input: operatorSchemas.orderTransitionInput, result: operatorSchemas.orderTransitionResult, select: input => operatorSchemas.orderTransitionWire(input, 'refunded') })],
  ['operator.customerSearch', checkedAtBinding('operator', { input: operatorSchemas.customerSearchInput, result: operatorSchemas.customerSearchResult })],
  ['operator.customer', checkedAtBinding('operator', { input: operatorSchemas.customerInput, result: operatorSchemas.customerResult })],
  ['operator.recovery', checkedAtBinding('operator', { input: operatorSchemas.recoveryInput, result: operatorSchemas.recoveryResult })],
  ['operator.shipments', checkedAtBinding('operator', { input: operatorSchemas.shipmentsInput, result: operatorSchemas.shipmentsResult })],
  ['operator.shipment', checkedAtBinding('operator', { input: operatorSchemas.shipmentInput, result: operatorSchemas.shipmentResult })],
  ['operator.label', checkedAtBinding('operator', { input: operatorSchemas.labelInput, result: operatorSchemas.fulfillmentMutation, select: input => operatorSchemas.shipmentMutationWire(input, 'label') })],
  ['operator.handoff', checkedAtBinding('operator', { input: operatorSchemas.handoffInput, result: operatorSchemas.fulfillmentMutation, select: input => operatorSchemas.shipmentMutationWire(input, 'handoff') })],
  ['operator.delivery', checkedAtBinding('operator', { input: operatorSchemas.deliveryInput, result: operatorSchemas.fulfillmentMutation, select: input => operatorSchemas.shipmentMutationWire(input, 'tracking') })],
  ['operator.invoice', checkedAtBinding('operator', { input: operatorSchemas.invoiceInput, result: operatorSchemas.invoiceResult })],
  ['operator.returnApprove', checkedAtBinding('operator', { input: operatorSchemas.returnApproveInput, result: operatorSchemas.returnResult, select: input => operatorSchemas.returnDecisionWire(input, 'approved') })],
  ['operator.returnReject', checkedAtBinding('operator', { input: operatorSchemas.returnRejectInput, result: operatorSchemas.returnResult, select: input => operatorSchemas.returnDecisionWire(input, 'rejected') })],
  ['operator.bundles', checkedAtBinding('operator', { input: catalogueSchemas.bundlesInput, result: catalogueSchemas.bundlesResult })],
  ['operator.bundle', checkedAtBinding('operator', { input: catalogueSchemas.bundleInput, result: catalogueSchemas.bundleResult })],
  ['operator.bundleCommand', checkedAtBinding('operator', { input: catalogueSchemas.bundleCommandInput, result: catalogueSchemas.bundleCommandResult, select: catalogueSchemas.bundleCommandWire })],
  ['operator.catalogDrafts', checkedAtBinding('operator', { input: catalogueSchemas.draftInput, result: catalogueSchemas.draftResult, select: catalogueSchemas.draftWire })],
  ['operator.catalogPublication', checkedAtBinding('operator', { input: catalogueSchemas.publicationInput, result: catalogueSchemas.publicationResult, select: catalogueSchemas.publicationWire })],
  ['operator.reviews', checked('operator', { input: operatorListInput, result: intakeSchemas.reviewsResult })],
  ['operator.reviewModerate', checkedAtBinding('operator', { input: intakeSchemas.reviewModerationInput, result: intakeSchemas.reviewResult, select: intakeSchemas.reviewModerationWire })],
  ['operator.partners', checked('operator', { input: operatorListInput, result: intakeSchemas.partnersResult })],
  ['operator.partnerTransition', checkedAtBinding('operator', { input: intakeSchemas.partnerTransitionInput, result: intakeSchemas.partnerTransitionResult, select: intakeSchemas.partnerTransitionWire })],
  ['operator.exceptionsAssign', checked('operator', { input: operatorSchemas.exceptionAssignInput, result: operatorSchemas.exceptionAssignResult })],
  ['operator.exceptionsList', checked('operator', { input: operatorSchemas.exceptionsInput, result: operatorSchemas.exceptionsResult })],
  ['operator.omsListOrders', checked('operator', { input: operatorSchemas.omsListOrdersInput, result: operatorSchemas.omsListOrdersResult })],
  ['operator.omsGetOrderDetail', checked('operator', { input: operatorSchemas.omsGetOrderDetailInput, result: operatorSchemas.omsGetOrderDetailResult })],
  ['operator.omsGroupActivation', checked('operator', { input: operatorSchemas.omsGroupActivationInput, result: operatorSchemas.groupActivation })],
  ['operator.omsAddNote', checked('operator', { input: operatorSchemas.omsAddNoteInput, result: operatorSchemas.omsAddNoteResult })],
  ['operator.omsExportCsv', checked('operator', { input: operatorSchemas.omsExportCsvInput, result: operatorSchemas.omsExportCsvResult })],
  ['operator.customersList', checked('operator', { input: operatorSchemas.customersListInput, result: operatorSchemas.customersListResult })],
  ['operator.customerDetail', checked('operator', { input: operatorSchemas.customerDetailInput, result: operatorSchemas.customerDetailResult })],
  ['operator.customerCorrectEmail', checked('operator', { input: operatorSchemas.customerCorrectEmailInput, result: operatorSchemas.customerCorrectEmailResult })],
  ['operator.subscriptionPause', checked('operator', { input: operatorSchemas.adminSubscriptionPauseInput, result: operatorSchemas.adminSubscriptionMutationResult })],
  ['operator.subscriptionResume', checked('operator', { input: operatorSchemas.adminSubscriptionReasonInput, result: operatorSchemas.adminSubscriptionMutationResult })],
  ['operator.subscriptionCancel', checked('operator', { input: operatorSchemas.adminSubscriptionCancelInput, result: operatorSchemas.adminSubscriptionMutationResult })],
  ['operator.subscriptionNextDate', checked('operator', { input: operatorSchemas.adminSubscriptionNextDateInput, result: operatorSchemas.adminSubscriptionMutationResult })],
  ['operator.dunningList', checked('operator', { input: operatorSchemas.dunningListInput, result: operatorSchemas.dunningListResult })],
  ['operator.dunningRetry', checked('operator', { input: operatorSchemas.dunningRetryInput, result: operatorSchemas.dunningRetryResult })],
  ['operator.support', checked('operator', { input: operatorSupportInput, result: supportResult })],
  ['operator.adminList', checked('operator', { input: operatorSchemas.adminListInput, result: operatorSchemas.adminListResult })],
  ['operator.adminInvite', checked('operator', { input: operatorSchemas.adminInviteInput, result: operatorSchemas.adminInviteResult })],
  ['operator.adminRemove', checked('operator', { input: operatorSchemas.adminRemoveInput, result: operatorSchemas.adminRemoveResult })],
  ['operator.workspaceMetadata', checked('operator', { input: operatorSchemas.workspaceMetadataInput, result: operatorSchemas.workspaceMetadataResult })],
  ['operator.returnsList', checked('operator', { input: operatorSchemas.returnsListInput, result: operatorSchemas.returnsListResult })],
  ['operator.returnInspect', checked('operator', { input: operatorSchemas.returnInspectInput, result: operatorSchemas.returnInspectResult })],
  ['operator.returnRecordReceipt', checked('operator', { input: operatorSchemas.returnRecordReceiptInput, result: operatorSchemas.returnRecordReceiptResult })],
  ['operator.returnDecideStock', checked('operator', { input: operatorSchemas.returnDecideStockInput, result: operatorSchemas.returnDecideStockResult })],
  ['operator.refundPreview', checked('operator', { input: operatorSchemas.refundPreviewInput, result: operatorSchemas.refundPreviewResult })],
  ['operator.refundOrder', checked('operator', { input: operatorSchemas.refundOrderInput, result: operatorSchemas.refundOrderResult })],
  ['operator.refundCheck', checked('operator', { input: operatorSchemas.refundCheckInput, result: operatorSchemas.refundCheckResult })],
  ['operator.returnLinkRefund', checked('operator', { input: operatorSchemas.returnLinkRefundInput, result: operatorSchemas.returnLinkRefundResult })],
  ['operator.returnIssueRefund', checked('operator', { input: operatorSchemas.returnIssueRefundInput, result: operatorSchemas.returnIssueRefundResult })],
  ['operator.commsHistory', checked('operator', { input: operatorSchemas.commsHistoryInput, result: operatorSchemas.commsHistoryResult })],
  ['operator.commsCopy', checked('operator', { input: operatorSchemas.commsCopyInput, result: operatorSchemas.commsCopyResult })],
  ['operator.commsPreview', checked('operator', { input: operatorSchemas.commsPreviewInput, result: operatorSchemas.commsPreviewResult })],
  ['operator.commsOutboxList', checked('operator', { input: operatorSchemas.commsOutboxListInput, result: operatorSchemas.commsOutboxListResult })],
  ['operator.commsOutboxReplay', checked('operator', { input: operatorSchemas.commsOutboxReplayInput, result: operatorSchemas.commsOutboxReplayResult })],
  ['operator.privacyListRequests', checked('operator', { input: operatorSchemas.privacyListRequestsInput, result: operatorSchemas.privacyListRequestsResult })],
  ['operator.privacyApproveExport', checked('operator', { input: operatorSchemas.privacyRequestActionInput, result: operatorSchemas.privacyActionResult })],
  ['operator.privacyExecuteErasure', checked('operator', { input: operatorSchemas.privacyRequestActionInput, result: operatorSchemas.privacyActionResult })],
  ['operator.settingsRead', checked('operator', { input: operatorSchemas.settingsReadInput, result: operatorSchemas.settingsReadResult })],
  ['operator.catalogStockList', checked('operator', { input: operatorSchemas.catalogStockListInput, result: operatorSchemas.catalogStockListResult })],
  ['operator.stockCount', checked('operator', { input: operatorSchemas.stockCountInput, result: operatorSchemas.stockCountResult })],
  ['operator.systemDiagnostics', checked('operator', { input: operatorSchemas.systemDiagnosticsInput, result: operatorSchemas.systemDiagnosticsResult })],
  ['review.read', checkedAtBinding('public', { input: intakeSchemas.reviewReadInput, result: intakeSchemas.reviewReadResult })],
  ['review.submit', checkedAtBinding('public', { input: intakeSchemas.reviewSubmitInput, result: intakeSchemas.reviewResult })],
  ['unsubscribe.apply', checked('public', { input: z.object({ token: text }), result: z.json() })],
  ['tracking.read', checked('public', { input: trackingReadInput, result: z.never() })],
  ['acquisition.submit', checkedAtBinding('public', { input: intakeSchemas.acquisitionInput, result: intakeSchemas.acquisitionReceipt })],
  ['research.submit', checked('public', { input: researchSubmitInput, result: z.never() })],
  ['partners.submit', checkedAtBinding('public', { input: intakeSchemas.partnerInput, result: intakeSchemas.partnerReceipt })],
  ['ingest.submit', checked('operator', { input: ingestSubmitInput, result: z.never() })],
  ['application.status', checked('public', { input: emptyInput, result: statusWire.extend({ configuration: id.optional() }) })],
  ['offer.validate', checked('public', { input: offerInput, request: offerRequest, result: offerQuote, wire: offerWire })],
  ['storefront.catalogue', checkedAtBinding('public', { input: accountSchemas.storefrontCatalogueInput, result: accountSchemas.storefrontCatalogueResult })],
  ['catalogue.demoTarget', checkedAtBinding('public', { input: accountSchemas.demoTargetInput, result: accountSchemas.demoTargetResult })],
  ['account.cart', checked('customer', {
    input: z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('read'), scope: cartScope.optional() }),
      z.strictObject({ action: z.literal('save'), scope: cartScope, revision: uuid, cart: savedSelection }),
    ]),
    result: z.strictObject({ scope: cartScope, sessionExpiresAt: date, revision: uuid,
      saved: z.strictObject({ cart: savedSelection, expiresAt: date }).nullable() }),
  })],
] as const;

type Names<Entries extends readonly (readonly [string, unknown])[]> = {
  [Index in keyof Entries]: Entries[Index][0];
};
export const operations = declarations.map(([name]) => name) as unknown as Names<typeof declarations>;
type Registry = { [Entry in (typeof declarations)[number] as Entry[0]]: Entry[1] };
export const managedOperations = Object.fromEntries(declarations) as Registry;

type ClientSchemas = { input: z.ZodType; result: z.ZodType };
type ClientRegistry = {
  [Key in keyof Registry]: Pick<Registry[Key], keyof ClientSchemas>;
};
export const operationTypes = Object.fromEntries(declarations.map(([name, { input, result }]) =>
  [name, { input, result }])) as ClientRegistry;

/** Augment from owned/operation-types.ts with input and result types for each store operation. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- The shipped store declares its own entries by module augmentation.
export interface StoreOperationTypes {}

export type TypedOperation = keyof typeof operationTypes;
export type TypedStoreOperation = Extract<keyof StoreOperationTypes, StoreOperationName>;

type ActionContracts = {
  [K in TypedOperation]: { input: z.input<(typeof operationTypes)[K]['input']>; result: z.output<(typeof operationTypes)[K]['result']> };
} & Pick<StoreOperationTypes, TypedStoreOperation>;

export type OperationInput<K extends keyof ActionContracts> = ActionContracts[K] extends { input: infer Input extends object } ? Input : never;
export type OperationValue<K extends keyof ActionContracts> = ActionContracts[K] extends { result: infer Result } ? Result : never;

/** A checkout-ready quote has passed the wire contract including host totals and acceptance. */
export function readCheckoutQuote(value: unknown) {
  const result = checkoutReadyQuote.safeParse(value, { jitless: true });
  return result.success ? result.data : null;
}

const signedOffer = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u;

/** Review the host's checkout total, scope and acquisition-acceptance lifetime together. */
export function checkoutQuoteReview(quote: {
  totalMinor: number; currency: string; expectedTotal?: unknown; quoteAcceptance?: unknown;
  mode?: unknown; taxIncluded?: unknown; discountMinor?: unknown; renewalSchedule?: unknown; renewalNotice?: unknown;
  checkoutScope?: unknown; acquisitionTerms?: unknown; validUntil?: unknown; secondTotalMinor?: unknown; purchaseSelection?: unknown;
}) {
  const total = quote.expectedTotal;
  if (!isRecord(total) || total.amountMinor !== quote.totalMinor || total.currency !== quote.currency) return;
  const acceptance = quote.quoteAcceptance;
  const policy = quote.acquisitionTerms === undefined ? undefined : acquisitionTermsSchema.safeParse(quote.acquisitionTerms);
  const validUntil = typeof quote.validUntil === 'string' && quote.validUntil.trim() !== ''
    ? Date.parse(quote.validUntil)
    : Date.now() + 15 * 60_000;
  if (!Number.isFinite(validUntil) || validUntil <= Date.now()) return;
  if (policy) {
    if (!policy.success || typeof acceptance !== 'string' || !acceptance.trim()
      || typeof quote.secondTotalMinor !== 'number' || !Number.isSafeInteger(quote.secondTotalMinor) || quote.secondTotalMinor < 0) return;
  } else if (quote.purchaseSelection !== undefined) {
    if (!isPurchaseSelection(quote.purchaseSelection) || typeof acceptance !== 'string' || !acceptance.trim()) return;
  } else if (acceptance !== null) {
    if (typeof acceptance !== 'string') return;
    if (quote.mode === 'subscription') {
      // Published classic offers retain a signed review even without an introductory discount.
      if (quote.taxIncluded === false || !isRecord(quote.renewalSchedule) || typeof quote.renewalSchedule.editWindowHours !== 'number'
        || !isRecord(quote.renewalNotice) || !signedOffer.test(acceptance)) return;
    } else {
      // Scripted discounts can omit a token. Native checkout verifies the signature.
      if (quote.mode !== 'one_time' || typeof quote.discountMinor !== 'number' || !(quote.discountMinor > 0)) return;
      if (quote.taxIncluded === true ? !signedOffer.test(acceptance)
        : quote.taxIncluded !== false || !/^us-order-v1\.[a-f0-9]{64}$/.test(acceptance)) return;
    }
  }
  return { acceptance: typeof acceptance === 'string' ? acceptance : null, validUntil,
    terms: policy?.data, total: { amountMinor: quote.totalMinor, currency: quote.currency },
    checkoutScope: typeof quote.checkoutScope === 'string' ? quote.checkoutScope : undefined };
}

export function checkoutPaymentTerms(reviewed: { total: { amountMinor: number; currency: string }; checkoutScope?: string | undefined }) {
  return { expectedTotal: reviewed.total,
    ...(reviewed.checkoutScope === undefined ? {} : { checkoutScope: reviewed.checkoutScope }) };
}

export function isOperationValue<K extends TypedOperation>(operation: K, value: unknown): value is OperationValue<K> {
  return managedOperations[operation].result.safeParse(value, { jitless: true }).success;
}
