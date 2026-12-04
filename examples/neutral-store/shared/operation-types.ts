import { z } from 'zod';
import { acquisitionTermsSchema } from '@openlup/platform/pricing/browser';
import type { ManagedOperation, StoreOperationName } from './api.ts';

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
  lines: z.array(selectionLine).min(1) });
const destination = {
  configuration: id, country: text, termsRevision: text, firstName: text, lastName: text, phone: text,
  line1: text, line2: text.optional(), city: text, postalCode: text, subdivisionCode: text.nullish(),
};
const quoteOptions = {
  cart, email: text.optional(), acquisitionCapability: z.literal('subscription-acquisition.v1').optional(),
  promoCodes: z.tuple([]).optional(), locale: text.optional(),
};
const quoteEstimate = z.object({
  lines: z.array(selectionLine.extend({ baseUnitMinor: minor, unitMinor: minor, lineMinor: minor })).min(1),
  subtotalMinor: minor, discountMinor: minor, modeDiscountMinor: minor, shippingMinor: minor,
  taxMinor: minor.optional(), taxIncluded: z.boolean().optional(), totalMinor: minor, currency: text,
  mode, cadenceDays: cadence, acquisitionTerms: acquisitionTermsSchema.optional(), secondTotalMinor: minor.optional(),
  observedAt: date.optional(), validUntil: date.optional(),
});
const offerQuote = z.union([quoteEstimate.extend({
  quote: z.union([
    z.looseObject({ contractVersion: z.literal('commerce.v0'), quote: z.looseObject({ lines: z.array(record), totalGross: money }) }),
    z.looseObject({ contractVersion: z.literal('commerce.v1'), schemaVersion: z.literal(2),
      quoteId: id, quoteDigest: id, status: text, payableMinor: minor, currency: text, lines: z.array(record) }),
  ]),
  quoteAcceptance: text.nullable(), expectedTotal: money,
}), quoteEstimate.strict()]);

const order = z.looseObject({ orderRef: id, status: id });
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
const checkoutReference = z.union([z.strictObject({ orderRef: id, token: id.optional(), locale: text.optional() }),
  z.strictObject({ token: id, locale: text.optional() })]);
const outcome = z.enum(['captured', 'refused', 'expired', 'indeterminate']);
const paymentReference = { orderRef: id, token: id.optional(), locale: text.optional() };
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
const recoveryReference = { token: id, orderRef: id.optional(), locale: text.optional() };
const lineage = z.object({ originalOrderRef: id, latestOrderRef: id });
const execution = z.object({ latestOrderRef: id, attemptRef: id, state: id });
const recovery = z.union([
  lineage.extend({ recoverable: z.literal(true), recoveryKind: z.enum(['retry_existing', 'recreate_expired']).optional(),
    order: z.object({ orderId: id, orderRef: id, orderNumber: text, clientId: id, paymentIntentId: id.nullable(),
      mode: text, cadenceDays: cadence, createdAt: date, total: money }), paymentResolution: record.optional(),
    recreatedExecution: execution.optional() }),
  lineage.extend({ recoverable: z.literal(false), fallback: z.enum(['fresh_checkout', 'customer_account']).optional(),
    terminalStatus: z.enum(['paid', 'cancelled', 'order_changed']).optional(),
    paidOrder: z.object({ orderId: id, orderRef: id, clientId: id }).optional(), recreatedExecution: execution.optional() }),
  lineage.extend(execution.shape),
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

/** Starter wire schemas follow the managed compositions. They are application contracts. */
export const operationTypes = {
  'offer.validate': { input: z.strictObject({ ...quoteOptions, ...z.object(destination).partial().shape }), result: offerQuote },
  'checkout.create': { input: z.strictObject({ ...quoteOptions, ...destination, termsAccepted: z.boolean(),
    disclosureVersion: text.optional(), renderedDisclosure: text.optional(), quoteAcceptance: text.optional(),
    expectedTotal: money }), result: checkoutCreate },
  'checkout.read': { input: checkoutReference, result: checkoutRead },
  'checkout.payment': { input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('inspect'), ...paymentReference }),
    z.strictObject({ action: z.literal('simulate'), ...paymentReference, attemptRef: id, outcome }),
  ]), result: payment },
  'checkout.recovery': { input: z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('inspect'), ...recoveryReference }),
    z.strictObject({ action: z.literal('pay'), ...recoveryReference }),
    z.strictObject({ action: z.literal('simulate'), ...recoveryReference, orderRef: id, attemptRef: id, outcome }),
  ]), result: recovery },
  'auth.request': { input: z.strictObject({ email: text, locale: text.optional() }), result: z.object({ accepted: z.literal(true) }) },
  'auth.verify': { input: z.strictObject({ token: id, locale: text.optional() }), result: z.object({ expiresAt: date }) },
  'auth.callback': { input: z.strictObject({ token: id, state: text.optional(), locale: text.optional() }), result: z.object({ expiresAt: date }) },
  'auth.signOut': { input: z.strictObject({ locale: text.optional() }), result: z.object({ signedOut: z.literal(true) }) },
  'account.read': { input: z.strictObject({ saveOfferFor: id.optional() }), result: account },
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

export function isOperationValue<K extends TypedOperation>(operation: K, value: unknown): value is OperationValue<K> {
  return operationTypes[operation].result.safeParse(value, { jitless: true }).success;
}
