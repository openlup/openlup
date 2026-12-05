import { z } from 'zod';
import { acquisitionTermsSchema } from '@openlup/platform/pricing/browser';
import type { ManagedOperation, StoreOperationName } from './api.ts';
import { isRecord } from './offer.ts';
import { configuredLocales } from './locales.ts';

const text = z.string();
const id = text.min(1);
const count = z.number().int().positive();
const minor = z.number().int().nonnegative();
const money = z.object({ amountMinor: minor, currency: text });
const date = z.iso.datetime({ offset: true });
const mode = z.enum(['one_time', 'subscription']);
const cadence = count.nullable();
const record = z.record(z.string(), z.unknown());
const selectionLine = z.object({ sku: id, quantity: count.max(99) });
const cart = z.object({ schemaVersion: z.literal(1), configuration: id, mode, cadenceDays: cadence,
  lines: z.array(selectionLine).min(1).max(50).refine(lines => new Set(lines.map(line => line.sku)).size === lines.length) })
  .refine(({ mode, cadenceDays }) => mode === 'one_time' ? cadenceDays === null : cadenceDays !== null && cadenceDays <= 2_147_483_647,
    { path: ['cadenceDays'] });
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
  promoCodes: z.tuple([]).optional(), locale: text.optional(),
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
const quoteEstimate = z.object({
  lines: z.array(selectionLine.extend({ baseUnitMinor: minor, unitMinor: minor, lineMinor: minor })).min(1),
  subtotalMinor: minor, discountMinor: minor, modeDiscountMinor: minor, shippingMinor: minor,
  productPayableMinor: minor.optional(), taxMinor: minor.optional(), taxIncluded: z.boolean().optional(), totalMinor: minor, currency: text,
  mode, cadenceDays: cadence, acquisitionTerms: acquisitionTermsSchema.optional(), secondTotalMinor: minor.optional(),
  observedAt: date.optional(), validUntil: date.optional(),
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

const order = z.looseObject({ orderRef: id, status: id, tax: money.optional() });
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
  z.strictObject({ orderRef: id, status: z.enum(['paid', 'cancelled', 'expired']) }),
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
    terminalStatus: z.enum(['paid', 'cancelled', 'order_changed']).optional(),
    paidOrder: z.object({ orderId: id, orderRef: id, clientId: id }).optional(), recreatedExecution: execution.optional() }),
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
  shippingSavedAddressId: id.nullable(), blocker: text.nullable(), pause: record.nullable(), winback: record.nullable(),
  chargeAt: date.nullable(), nextCharge: money.extend({ source: text, chargeAt: date.nullable() }).nullable(),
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
    offerVersion: z.enum(['classic', 'sized.v1']), canEditUpcomingPackage: z.boolean(), editBlockedReason: text.nullable(),
    lines: z.array(variant.extend({ lineId: id, qty: count, sku: text.nullable(), title: text.nullable(),
      unitPrice: money.nullable(), lineSubtotal: money.nullable() })) })),
  accountEvents: z.array(record).nullable(),
  fullProjection: z.object({ ok: z.literal(false), code: z.literal('starter_account_projection_binding_required') }),
});

/** Starter wire schemas describe client inputs. The host checks active policy, authority and retained state. */
export const operationTypes = {
  'offer.validate': { input: offerInput, result: offerQuote },
  'checkout.create': { input: checkoutInput, result: checkoutCreate },
  'checkout.read': { input: checkoutReference, result: checkoutRead },
  'checkout.payment': { input: z.union([
    z.strictObject({ action: z.literal('inspect'), ...paymentReference }),
    z.strictObject({ action: z.literal('inspect'), ...paymentReference, orderRef: fixtureOrderRef, token: recoveryToken }),
    z.strictObject({ action: z.literal('simulate'), ...paymentReference, attemptRef: uuid, outcome }),
  ]), result: payment },
  'checkout.recovery': { input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('inspect'), ...recoveryReference, orderRef: orderRef.optional() }),
    z.strictObject({ action: z.literal('pay'), ...recoveryReference }),
    z.strictObject({ action: z.literal('simulate'), ...recoveryReference, orderRef: uuid, attemptRef: uuid, outcome }),
  ]), result: recovery },
  'auth.request': { input: z.strictObject({ email: emailAddress, locale: text.optional() }), result: z.object({ accepted: z.literal(true) }) },
  'auth.verify': { input: z.strictObject({ token: challengeToken, locale: text.optional() }), result: z.object({ expiresAt: date }) },
  'auth.callback': { input: z.strictObject({ token: challengeToken, state: text.optional(), locale: text.optional() }), result: z.object({ expiresAt: date }) },
  'auth.signOut': { input: z.strictObject({ locale: text.optional() }), result: z.object({ signedOut: z.literal(true) }) },
  'account.read': { input: z.strictObject({ saveOfferFor: z.union([uuid, z.templateLiteral([id, '-subscription'])]).optional() }), result: account },
} satisfies Partial<Record<ManagedOperation, { input: z.ZodType; result: z.ZodType }>>;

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

/** Review the host's checkout total, scope and acquisition-acceptance lifetime together. */
export function checkoutQuoteReview(quote: {
  totalMinor: number; currency: string; expectedTotal?: unknown; quoteAcceptance?: unknown;
  checkoutScope?: unknown; acquisitionTerms?: unknown; validUntil?: unknown; secondTotalMinor?: unknown;
}) {
  const total = quote.expectedTotal;
  if (!isRecord(total) || total.amountMinor !== quote.totalMinor || total.currency !== quote.currency) return;
  const acceptance = quote.quoteAcceptance;
  const policy = quote.acquisitionTerms === undefined ? undefined : acquisitionTermsSchema.safeParse(quote.acquisitionTerms);
  const validUntil = policy && typeof quote.validUntil === 'string' ? Date.parse(quote.validUntil) : Infinity;
  if (policy ? !policy.success || typeof acceptance !== 'string' || !acceptance.trim()
    || !Number.isFinite(validUntil) || validUntil <= Date.now()
    || typeof quote.secondTotalMinor !== 'number' || !Number.isSafeInteger(quote.secondTotalMinor) || quote.secondTotalMinor < 0
    : acceptance !== null) return;
  return { acceptance: typeof acceptance === 'string' ? acceptance : null, validUntil,
    terms: policy?.data, total: { amountMinor: quote.totalMinor, currency: quote.currency },
    checkoutScope: typeof quote.checkoutScope === 'string' ? quote.checkoutScope : undefined };
}

export function checkoutPaymentTerms(reviewed: { total: { amountMinor: number; currency: string }; checkoutScope?: string | undefined }) {
  return { expectedTotal: reviewed.total,
    ...(reviewed.checkoutScope === undefined ? {} : { checkoutScope: reviewed.checkoutScope }) };
}

export function isOperationValue<K extends TypedOperation>(operation: K, value: unknown): value is OperationValue<K> {
  return operationTypes[operation].result.safeParse(value, { jitless: true }).success;
}
