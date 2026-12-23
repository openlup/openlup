import { z } from 'zod';
import { configuredLocales } from './locales.ts';

const text = z.string();
const id = text.min(1);
const guid = z.guid();
const uuid = text.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
const date = z.iso.datetime({ offset: true });
const count = z.number().int().positive();
const signedMinor = z.number().int();
const minor = signedMinor.nonnegative();
const money = z.object({ amountMinor: minor, currency: text.regex(/^[A-Z]{3}$/u) });
const record = z.record(text, z.unknown());
// These producers have always ignored locale. The request keeps that value unchanged.
const locale = z.unknown().optional();
const nullableText = text.nullable();
const trimmed = (min: number, max: number) => text.trim().min(min).max(max);
const optionalText = (max: number) => trimmed(0, max).nullish();
const digest = text.regex(/^[a-f0-9]{64}$/u);

export const accountReadInput = z.strictObject({ saveOfferFor: text.optional() });
export const nativeAccountReadInput = accountReadInput.extend({ saveOfferFor: uuid.optional() });
export const accountOrdersInput = z.object({
  includeItems: z.boolean().optional(),
  orderRef: z.unknown().optional(),
  orderId: z.unknown().optional(),
  limit: count.max(50).optional(),
  cursor: trimmed(1, 256).optional(),
  statusFilter: trimmed(1, 64).optional(),
})
  .transform((input, ctx) => {
    const reference = input.orderRef ?? input.orderId;
    const pagination = {
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      ...(input.statusFilter !== undefined ? { statusFilter: input.statusFilter } : {}),
    };
    if (reference === undefined) return { orderId: undefined, ...pagination };
    const parsed = uuid.safeParse(reference);
    if (parsed.success) return { orderId: parsed.data, ...pagination, ...(input.includeItems && { includeItems: true }) };
    ctx.addIssue({ code: 'custom', path: ['orderRef'], message: 'Expected a UUID' });
    return z.NEVER;
  });
export const purchaseLines = z.array(z.strictObject({ lineKey: id, sku: id, quantity: count,
  mode: z.enum(['one_time', 'subscription']), cadenceDays: count.optional() })).min(1).max(50);
export const orderRefunds = z.array(money.extend({
  status: z.enum(['pending', 'unknown', 'settled']),
  positions: z.array(z.object({ sourceOrdinal: minor, lineKey: id, quantity: count, amountMinor: minor,
    vatRateBps: minor.max(10_000), netDeltaMinor: signedMinor.nonpositive(), taxDeltaMinor: signedMinor.nonpositive() })).min(1),
}));
export const refundBalance = z.object({
  status: z.enum(['payment_pending', 'payment_review', 'tax_review', 'confirmed']),
  currency: money.shape.currency,
  remainingMinor: minor.nullable(),
  taxCorrectionMinor: minor.optional(),
  groups: z.array(z.object({ cadenceDays: count, remainingMinor: minor.nullable() })),
});
const orderSummary = z.object({ refunds: orderRefunds.optional(), purchaseLines: purchaseLines.optional(), orderId: guid, status: id, total: money, createdAt: date, recoverableCheckout: z.boolean() });
export const returnedLine = z.strictObject({ orderItemId: guid, quantity: count });
export const returnContents = z.strictObject({ lines: z.array(returnedLine.extend({ sku: id.nullable() })), receivedAt: date.nullable() });
export const accountOrder = z.object({ order: orderSummary.extend({
  items: z.array(z.object({ orderItemId: guid, quantity: count, sku: id.nullable(), box: id.nullable(), requestKey: id.nullable() })).optional(),
  returns: z.array(returnContents.extend({ returnRequestId: guid, status: id, reasonCode: id })).optional(),
}), orders: z.never().optional() });
export const accountOrderList = z.object({
  orders: z.array(orderSummary),
  nextCursor: nullableText.optional(),
  totalCount: minor.optional(),
  order: z.never().optional(),
});

const parcel = z.object({
  fulfillmentOrderId: nullableText,
  status: nullableText,
  trackingNumber: nullableText,
  trackingUrl: nullableText.optional(),
  trackingTimeline: z.array(z.object({
    eventType: id,
    label: text,
    occurredAt: nullableText,
  })),
});
export const orderDetailInput = z.strictObject({ orderRef: uuid, locale });
export const orderDetailResult = z.object({
  order: z.object({
    orderId: id,
    orderRef: id,
    orderNumber: nullableText.optional(),
    status: id,
    paymentStatus: nullableText.optional(),
    fulfillmentStatus: nullableText.optional(),
    total: money,
    subtotal: money.optional(),
    discount: money.optional(),
    shipping: money.optional(),
    tax: money.optional(),
    createdAt: date,
    recoverableCheckout: z.boolean(),
    purchaseLines: purchaseLines.optional(),
    refunds: orderRefunds.optional(),
    refundBalance: refundBalance.optional(),
    shippingDiscount: money.optional(),
    groups: z.array(z.object({ cadenceDays: count, status: z.enum(['pending', 'active', 'refund_required', 'refunded']) })).optional(),
    lines: z.array(z.object({
      lineKey: id.optional(),
      lineId: id,
      skuId: nullableText,
      title: text,
      quantity: count,
      unitPrice: money,
      total: money,
    })).min(1),
    fulfillment: parcel.nullable(),
    parcels: z.array(parcel).optional(),
    activationPending: z.literal(true).optional(),
    paidActivationGaps: z.array(z.object({ orderId: id, paidAt: nullableText })).optional(),
  }),
});

export const paymentMethodsInput = z.strictObject({ locale });
export const paymentMethodsResult = z.object({
  methods: z.array(z.object({
    id,
    brand: id,
    last4: text.regex(/^\d{4}$/u).nullable(),
    expMonth: count.max(12).nullable(),
    expYear: count.nullable(),
    isDefault: z.boolean().nullable(),
  })),
  setupAvailable: z.boolean().optional(),
});

export const cardReplacementInput = z.strictObject({
  subscriptionId: uuid, methodId: uuid, requestId: uuid, phase: z.enum(['start', 'confirm']), locale,
});
export const paymentMethodSetupInput = cardReplacementInput.or(z.strictObject({
  returnUrl: trimmed(1, 320).optional(),
  locale,
}));
export const paymentMethodSetupResult = z.object({
  status: z.enum(['ready', 'unconfigured', 'pending', 'cancelled', 'replaced', 'unavailable']),
  setupUrl: nullableText.optional(),
  setupToken: nullableText.optional(),
  reasonCode: nullableText.optional(),
});

export const deliveryAlignmentConfirmInput = z.strictObject({
  subscriptionRef: uuid,
  shipmentRef: uuid,
  deliveredConfirmed: z.literal(true),
  locale,
});
export const deliveryAlignmentConfirmResult = z.object({
  outcome: z.enum(['aligned', 'refused']),
  state: z.enum(['aligned', 'protected']),
  reasonCode: nullableText.optional(),
  nextCycleAt: date.nullable(),
});

const newsletter = z.literal('marketing_newsletter');
export const consentInput = z.object({ purpose: newsletter.optional(), granted: z.literal(false).optional() });
export const consentResult = z.object({
  contractVersion: z.literal('customer.communication_preferences.v1'),
  contact: z.object({ contactId: id, email: z.email() }).nullable(),
  marketingNewsletter: z.object({ purpose: newsletter, state: z.enum(['unknown', 'granted', 'denied', 'suppressed']),
    granted: z.boolean(), source: nullableText, reason: nullableText, capturedAt: date.nullable(), updatedAt: date.nullable() }),
}).nullable();

const bookRead = z.strictObject({ action: z.literal('read'), locale });
const verification = z.enum(['registry_verified', 'provider_verified', 'manual_unverified', 'invalid']);
const ordererProfile = z.object({
  profileId: guid, label: nullableText, fullName: text, email: z.email(), phone: nullableText,
  companyName: nullableText, taxId: nullableText, companyVerificationLevel: verification.nullish(),
  companyIdentitySource: nullableText.optional(), companyIdentityEvidenceHash: nullableText.optional(),
  isDefault: z.boolean(), createdAt: date, updatedAt: date,
});
export const billingInput = z.discriminatedUnion('action', [
  bookRead, z.strictObject({ action: z.literal('delete'), locale, profileId: guid }),
  z.strictObject({ action: z.literal('upsert'), locale, profileId: guid.optional(), label: optionalText(120),
    fullName: trimmed(1, 200), email: text.trim().toLowerCase().pipe(z.email().max(320)), phone: optionalText(64),
    companyName: optionalText(200), taxId: optionalText(64), companyVerificationLevel: verification.nullish(),
    companyIdentitySource: optionalText(120), companyIdentityEvidenceHash: optionalText(160), isDefault: z.boolean().optional() }),
]);
export const billingResult = z.object({ contractVersion: z.literal('customer.billing.v1'), ordererProfiles: z.array(ordererProfile) });

const addressKind = z.enum(['shipping', 'billing', 'both']);
export const addressesInput = z.discriminatedUnion('action', [
  bookRead, z.strictObject({ action: z.literal('delete'), locale, addressId: guid }),
  z.strictObject({ action: z.literal('upsert'), locale, addressId: guid.optional(), kind: addressKind,
    label: optionalText(120), recipientName: optionalText(200), contactPhone: optionalText(64), companyName: optionalText(200),
    taxId: optionalText(64), line1: trimmed(1, 240), line2: optionalText(240), city: trimmed(1, 160), postalCode: trimmed(1, 24),
    country: trimmed(2, 80).optional(), isDefault: z.boolean().optional(),
    deliveryNotes: optionalText(500), courierInstructions: optionalText(500) }),
]);
const address = z.object({ addressId: guid, kind: addressKind, label: nullableText, recipientName: nullableText,
  contactPhone: nullableText, companyName: nullableText, taxId: nullableText, line1: text, line2: nullableText,
  city: text, postalCode: text, country: text, isDefault: z.boolean(), deliveryNotes: nullableText,
  courierInstructions: nullableText, lastUsedAt: date.nullable(), createdAt: date, updatedAt: date });
export const addressesResult = z.object({ contractVersion: z.literal('customer.addresses.v1'),
  ordererProfiles: z.array(ordererProfile), addresses: z.array(address), billingProfilesAvailable: z.literal(true) });

const preferenceScope = z.enum(['one_time', 'subscription', 'any']);
const paymentSelection = { scope: preferenceScope, methodKind: id };
const deliverySelection = { scope: preferenceScope, deliveryKind: z.enum(['courier', 'parcel-locker']),
  providerKind: id, carrierKind: trimmed(2, 40), carrierCode: trimmed(1, 80), serviceCode: trimmed(1, 120) };
const pickupAddress = z.strictObject({ line1: trimmed(1, 160), postalCode: trimmed(3, 16),
  city: trimmed(1, 120), country: trimmed(2, 2) });
const pickup = z.strictObject({ id: trimmed(1, 80), name: trimmed(1, 160), address: pickupAddress.nullish() });
const hasPickup = (value: { deliveryKind: string; pickupPoint?: unknown }) =>
  value.deliveryKind !== 'parcel-locker' || value.pickupPoint != null;
export const paymentPreferenceInput = z.discriminatedUnion('action', [
  bookRead, z.strictObject({ action: z.literal('save'), locale, ...paymentSelection }),
]);
export const deliveryPreferenceInput = z.discriminatedUnion('action', [
  bookRead, z.strictObject({ action: z.literal('save'), locale, ...deliverySelection, pickupPoint: pickup.nullish() })
    .refine(hasPickup, { path: ['pickupPoint'] }),
]);
export const paymentPreference = z.object({ ...paymentSelection, lastSelectedAt: date });
export const deliveryPreference = z.object({ ...deliverySelection, pickupPoint: pickup.extend({
  address: pickupAddress.nullable(),
}).nullable(), lastSelectedAt: date }).refine(hasPickup, { path: ['pickupPoint'] });

export const defaultsInput = z.strictObject({ checkoutKind: z.enum(['one_time', 'subscription_initial']), locale });
export const defaultsResult = z.object({ version: z.literal('commerce.customer_defaults_snapshot.v1'), clientId: guid,
  payment: z.object({ available: z.boolean(), scope: preferenceScope.nullable(), methodKind: nullableText,
    source: z.literal('customer_payment_preferences'), applied: z.literal(false) }),
  addresses: z.object({ hasDefaultShippingAddress: z.boolean(), defaultShippingAddressId: guid.nullable(),
    hasDefaultBillingAddress: z.boolean(), defaultBillingAddressId: guid.nullable(), hasDefaultOrdererProfile: z.boolean(),
    defaultOrdererProfileId: guid.nullable(), hasDeliveryNotes: z.boolean(), hasCourierInstructions: z.boolean(),
    source: z.literal('customer_address_profiles'), applied: z.literal(false) }),
  redactedFields: z.array(z.enum(['contact', 'orderer_profile', 'shipping_address', 'billing_address',
    'delivery_notes', 'courier_instructions', 'payment_provider', 'payment_secret'])),
});

const profileNames = { firstName: nullableText, lastName: nullableText, phone: nullableText };
export const profileInput = z.strictObject({ ...z.object(profileNames).partial().shape, locale });
export const profileResult = z.object({ contractVersion: z.literal('customer.self_service.v1'),
  profile: z.object({ ...profileNames, clientId: guid, email: id, lifecycleStage: z.enum(['lead', 'tester', 'customer', 'inactive']) }) });
export const invoiceCorrectionInput = z.strictObject({ invoiceId: guid, reason: text,
  requestedFields: z.array(text).optional(), note: text.nullish(), locale });
export const invoiceCorrectionResult = z.object({ contractVersion: z.literal('customer.billing.v1'), eventId: guid });
export const invoiceInput = z.object({ orderRef: guid, documentRef: guid.optional() });
export const invoiceDownload = z.object({ contentType: id, fileName: id, base64: z.base64(), documents: z.never().optional(),
  kind: z.never().optional(), buyerSnapshot: z.never().optional() });
// Native invoice history forwards timestamptz text in the session's DateStyle unchanged. Accept
// exactly PostgreSQL's four output styles (ISO, SQL, Postgres and German, either field order) with a
// real calendar date and clock, an ISO 8601 instant from fixture producers, and the infinite values.
// Each style lists its candidate [year, month, day, hour, minute, second] readings of a match.
type DateStyle = readonly [pattern: string, readings: (match: readonly string[]) => readonly (readonly (string | undefined)[])[]];
const clock = String.raw`(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?`, era = String.raw`(?: BC)?`;
const zone = String.raw`(?:[A-Za-z][A-Za-z0-9/_+-]*|[+-]\d{1,2}(?::?\d{2}){0,2}|[+-]\d{3}(?::\d{2}){0,2})`;
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const month = `(${months.join('|')})`, weekday = '(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat)';
const named = (name = '') => String(months.indexOf(name) + 1);
const dateStyles: readonly DateStyle[] = [
  [String.raw`(\d{4,6})-(\d{2})-(\d{2}) ${clock}[+-]\d{2,3}(?::\d{2}){0,2}${era}`, ([, y, mo, d, h, mi, s]) => [[y, mo, d, h, mi, s]]],
  [String.raw`(\d{2})/(\d{2})/(\d{4,6}) ${clock} ${zone}${era}`, ([, a, b, y, h, mi, s]) => [[y, a, b, h, mi, s], [y, b, a, h, mi, s]]],
  [String.raw`${weekday} ${month} (\d{2}) ${clock} (\d{4,6}) ${zone}${era}`, ([, mo, d, h, mi, s, y]) => [[y, named(mo), d, h, mi, s]]],
  [String.raw`${weekday} (\d{2}) ${month} ${clock} (\d{4,6}) ${zone}${era}`, ([, d, mo, h, mi, s, y]) => [[y, named(mo), d, h, mi, s]]],
  [String.raw`(\d{2})\.(\d{2})\.(\d{4,6}) ${clock} ${zone}${era}`, ([, d, mo, y, h, mi, s]) => [[y, mo, d, h, mi, s]]],
];
// PostgreSQL uses the proleptic Gregorian calendar with no year zero, so 1 BC is astronomical year 0.
// PostgreSQL itself enforces the timestamptz range; a zone offset can display days beyond it, so the
// check proves the shape and a real date, not the range. Its years never exceed six digits.
const monthDays = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const realInstant = (beforeCommonEra: boolean) => (reading: readonly (string | undefined)[]) => {
  const [year = NaN, month = NaN, day = NaN, hour = NaN, minute = NaN, second = NaN] = reading.map(Number);
  const astronomical = beforeCommonEra ? 1 - year : year, leap = (divisor: number) => astronomical % divisor === 0;
  const days = (monthDays[month - 1] ?? 0) + (month === 2 && leap(4) && (!leap(100) || leap(400)) ? 1 : 0);
  return year >= 1 && day >= 1 && day <= days
    && hour <= 23 && minute <= 59 && second <= 59;
};
const databaseTimestamp = (value: string) => value === 'infinity' || value === '-infinity'
  || dateStyles.some(([pattern, readings]) => {
    const match = new RegExp(`^${pattern}$`, 'u').exec(value);
    return match !== null && readings([...match]).some(realInstant(value.endsWith(' BC')));
  });
export const invoiceDate = z.union([date, text.refine(databaseTimestamp)]);
const invoiceDocument = z.object({ documentRef: id, invoiceRef: id, parentDocumentRef: nullableText,
  role: z.enum(['original', 'correction', 'replacement']), status: id, issuedAt: invoiceDate.nullable(),
  clearance: z.object({ state: z.enum(['accepted', 'not_submitted', 'pending', 'rejected', 'not_required', 'unsupported']),
    reference: nullableText }).nullable(),
  documentKind: nullableText, artifact: z.enum(['invoice', 'correction']), providerDocumentNumber: nullableText,
  totalGrossMinor: signedMinor.nullable(), currency: money.shape.currency,
  emailState: z.enum(['not_requested', 'pending', 'provider_accepted', 'failed']), isCurrent: z.boolean(),
  createdAt: invoiceDate, downloadAvailable: z.boolean() });
export const buyerSnapshot = z.object({ name: nullableText, email: nullableText, taxId: nullableText, companyName: nullableText,
  source: id, addressSource: id, ordererProfileId: guid.nullable(), billingAddressId: guid.nullable(), legacyFallback: z.boolean(),
  address: z.object({ line1: nullableText, line2: nullableText.optional(), city: nullableText, postalCode: nullableText,
    country: nullableText, addressId: nullableText.optional(), source: nullableText.optional() }).nullable() });
export const invoiceHistory = z.object({ kind: z.literal('found'), accountRef: id, orderId: guid,
  documents: z.array(invoiceDocument), buyerSnapshot: buyerSnapshot.nullable() });

export const savedAddressInput = z.strictObject({ subscriptionRef: guid, careRevision: digest.optional(), savedUpdatedAt: date.optional(), savedAddressId: text, reason: text.optional(), locale });
export const savedAddressResult = z.object({ status: z.enum(['applied', 'replayed']), subscriptionId: guid,
  shippingAddressId: guid.nullable(), subscriptionStatus: id, nextCycleAt: date.nullable(), templateVersion: count, eventId: guid });
const trimmedName = id.refine(value => value.trim() === value);
export const destinationInput = z.strictObject({ subscriptionRef: uuid, careRevision: digest.optional(), recipientName: trimmedName, phone: trimmedName,
  line1: trimmedName, line2: text.optional(), city: trimmedName, postalCode: trimmedName, countryCode: text.regex(/^[A-Z]{2}$/u),
  subdivisionCode: text.nullish(), locale });
export const destinationResult = z.object({ outcome: z.enum(['applied', 'applied_from_next_parcel']),
  appliesFrom: z.enum(['current_parcel', 'next_parcel']), futureDestinationId: guid, replayed: z.boolean(),
  currentParcel: z.object({ outcome: z.enum(['updated', 'skipped']), reason: nullableText,
    orderId: guid.nullable(), shipmentId: guid.nullable(), destinationId: guid.nullable() }), subdivisionCode: id.optional() });

const lifecycleAction = z.enum(['skip', 'slide', 'pause', 'resume', 'cancel', 'order_now', 'reactivate', 'set_pause_resume_date']);
const careReference = { subscriptionRef: uuid };
const careFields = { ...careReference, careRevision: digest.optional(), reason: text.max(2000).nullish(), locale,
  // Legacy schedule attribution and ignored fields pass to the lifecycle owner unchanged.
  survey: z.unknown().optional(), saveOffer: z.unknown().optional(), pausePreset: z.unknown().optional(),
  newNextCycleAt: z.unknown().optional(), confirmedChargeTiming: z.unknown().optional() };
export const lifecycleEnvelope = z.strictObject({ ...careFields, action: lifecycleAction, shipmentRequestId: uuid.optional(), mode: z.unknown().optional() })
  .refine(value => value.mode === undefined || value.action === 'set_pause_resume_date');
export const pauseResumeDate = z.union([
  z.strictObject({ ...careReference, locale, action: z.literal('set_pause_resume_date'), mode: z.literal('set'),
    pausePreset: z.enum(['2_weeks', '1_month', '2_months']) }),
  z.strictObject({ ...careReference, locale, action: z.literal('set_pause_resume_date'), mode: z.literal('extend') }),
]);
export const chargeTiming = z.literal(true);
export const slideDate = text.refine(value => Number.isFinite(Date.parse(value)));
export const lifecycleInput = z.union([pauseResumeDate,
  z.strictObject({ ...careFields, action: z.literal('slide'), newNextCycleAt: slideDate, shipmentRequestId: uuid.optional() })
    .refine(value => !value.shipmentRequestId || !!value.careRevision && value.reason == null),
  z.strictObject({ ...careFields, action: z.literal('pause'), pausePreset: id }),
  z.strictObject({ ...careFields, action: z.enum(['order_now', 'reactivate']), confirmedChargeTiming: chargeTiming }),
  z.strictObject({ ...careFields, action: z.enum(['skip', 'resume', 'cancel']) }),
]);
export const lifecycleResult = z.object({ outcome: z.enum(['applied', 'replayed', 'noop']), actorId: guid,
  idempotencyKey: id, commandFingerprint: digest, subscriptionId: guid, originalState: id, nextCycleAt: date.nullable(),
  revision: id, eventId: guid.nullable() });

export const cancelDirectInput = z.strictObject({ ...careReference, careRevision: digest.optional() });
export const feedbackInput = z.strictObject({ ...careReference,
  cancelCommandKey: text.regex(/^[a-zA-Z0-9-]{16,100}$/u), reasonCode: text.regex(/^[a-z][a-z0-9_]{0,119}$/u) });
export const feedbackEnvelope = feedbackInput.extend({ reasonCode: z.unknown() })
  .refine(value => Object.hasOwn(value, 'reasonCode'), { path: ['reasonCode'] });
export const feedbackResult = z.object({ status: z.enum(['recorded', 'replayed']) });
export const exactUtcTerm = text.refine(value => {
  if (!/^\d{4,5}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u.test(value)) return false;
  const iso = value[4] === '-' ? value : '+0' + value;
  const parsed = new Date(iso);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === iso.slice(0, -4) + 'Z';
});
const pausePreset = z.enum(['2_weeks', '1_month', 'indefinite']);
const pauseDuration = z.union([
  z.strictObject({ unit: z.literal('indefinite') }), z.strictObject({ unit: z.enum(['days', 'months']), value: count }),
]);
export const saveOfferInput = z.discriminatedUnion('kind', [
  z.strictObject({ ...careReference, generation: digest, kind: z.literal('skip') }),
  z.strictObject({ ...careReference, generation: digest, kind: z.literal('reschedule'), newNextCycleAt: exactUtcTerm }),
  z.strictObject({ ...careReference, generation: digest, kind: z.literal('pause'), pausePreset, duration: pauseDuration }),
]);

const acceptance = { subscriptionId: uuid, expectedTemplateVersion: count.optional(), acceptedQuoteHash: digest.optional() };
const editLine = z.strictObject({ variantId: uuid, qty: count });
export const bundleEditRequest = z.strictObject({ action: z.literal('edit_checkout_bundle'), subscriptionId: uuid,
  expectedTemplateVersion: count, bundleLineKey: id, choices: z.array(z.strictObject({ sku: id, quantity: count })).min(1).max(50),
  quoteAcceptance: id.optional() });
export const editorRequest = z.union([
  bundleEditRequest,
  z.strictObject({ ...acceptance, planDays: count, base: z.array(editLine).min(1), addons: z.array(editLine).optional() }),
  z.discriminatedUnion('action', [
    z.strictObject({ ...acceptance, action: z.literal('swap_base_line'), fromVariantId: uuid, toVariantId: uuid }),
    z.strictObject({ ...acceptance, action: z.enum(['add_addon', 'update_addon_quantity']), variantId: uuid, qty: count }),
    z.strictObject({ ...acceptance, action: z.literal('remove_addon'), variantId: uuid }),
    z.strictObject({ ...acceptance, action: z.literal('update_base_mix'), base: z.array(editLine).min(1) }),
    z.strictObject({ ...acceptance, action: z.literal('update_plan_length'), planDays: count }),
    z.strictObject({ ...acceptance, action: z.literal('update_portion'), portionMode: id }),
    z.strictObject({ ...acceptance, action: z.literal('update_bundle'), coreLines: z.array(editLine).min(1),
      addonLines: z.array(editLine).optional(), cadenceDays: count.optional(), compositionConstraint: record }),
    z.strictObject({ ...acceptance, action: z.literal('resize_bundle'), cadenceDays: count, compositionConstraint: record,
      resizeLever: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('subscription.sized.parcel'),
          value: z.strictObject({ coreLines: z.array(editLine).min(1), optInToSized: z.literal(true).optional() }) }),
        z.strictObject({ kind: z.literal('portionMode'), value: z.strictObject({ portionMode: id, planDays: count }) }),
      ]) }),
  ]),
]);
export const editorEnvelope = z.strictObject({ request: z.looseObject({ subscriptionId: uuid }), locale });
export const previewInput = editorEnvelope.extend({ request: editorRequest });
export const subscriptionCommandInput = z.union([previewInput, lifecycleInput]);
const editAction = z.enum(['update_package_template', 'swap_base_line', 'resize_bundle', 'update_bundle', 'update_base_mix',
  'update_plan_length', 'update_portion', 'add_addon', 'remove_addon', 'update_addon_quantity']);
const change = money.extend({ amountMinor: signedMinor });
const editShipping = z.object({ currentMinor: minor, proposedMinor: minor });
const pricedPreview = { currentTotal: money, newTotal: money, delta: change, packageEdit: z.object({
  currentRecurringPrice: money, newRecurringPrice: money, delta: change, quoteHash: digest,
  effectiveCycleAt: date.nullable(), priceAgreementPolicy: z.literal('lock_until_edit'), shipping: editShipping.optional(),
}) };
const previewHeader = z.object({ subscriptionId: uuid, action: editAction, nextCycleAt: date.nullable(),
  editCutoffAt: date.nullable(), templateVersion: count });
const previewBase = z.object({
  lockedCycle: z.object({ locked: z.boolean(), status: z.enum(['blocked_preflight', 'dunning']).nullable() }),
  futureTemplate: z.object({ templateVersion: count, effectiveCycleAt: date.nullable(), priceAgreementPolicy: z.literal('lock_until_edit') }),
});
const quotedPreview = previewBase.extend({ preview: previewHeader.extend({ canApply: z.literal(true), blockedReason: z.null() }),
  quoteHash: digest, quoteExpiresAt: date });
const absentPreviewPrices = { currentTotal: z.never().optional(), newTotal: z.never().optional(),
  delta: z.never().optional(), packageEdit: z.never().optional() };
const sameMoney = (left: z.infer<typeof money>, right: z.infer<typeof money>) =>
  left.amountMinor === right.amountMinor && left.currency === right.currency;
export const previewResult = z.union([
  z.strictObject({ action: z.literal('edit_checkout_bundle'), quoteAcceptance: id, newTotal: money,
    subscriptionId: uuid.optional(), templateVersion: count.optional(), effectiveCycleAt: date.nullish(),
    currentTotal: money.optional(), shipping: editShipping.optional(), taxMinor: minor.nullish() }),
  quotedPreview.extend(pricedPreview).refine(({ currentTotal, newTotal, delta, packageEdit }) =>
    sameMoney(currentTotal, packageEdit.currentRecurringPrice) && sameMoney(newTotal, packageEdit.newRecurringPrice)
    && sameMoney(delta, packageEdit.delta) && delta.currency === newTotal.currency
    && delta.amountMinor === newTotal.amountMinor - currentTotal.amountMinor,
  { path: ['packageEdit'] }),
  quotedPreview.extend({ ...absentPreviewPrices, preview: quotedPreview.shape.preview.extend({
    action: editAction.exclude(['update_package_template', 'resize_bundle', 'update_bundle']),
  }) }),
  previewBase.extend({ ...absentPreviewPrices, quoteHash: z.never().optional(), quoteExpiresAt: z.never().optional(),
    preview: previewHeader.extend({ canApply: z.literal(false),
      blockedReason: z.enum(['not_active', 'payment_blocked', 'cycle_locked', 'missing_payment_method', 'edit_window_closed']) }),
  }),
]);
export const editorApplyResult = z.object({ status: z.enum(['applied', 'replayed', 'noop']), subscriptionId: uuid,
  action: editAction, subscriptionStatus: id, nextCycleAt: date.nullable(), templateVersion: count,
  eventId: guid.nullable(), originalStatus: z.enum(['applied', 'noop']).optional(), outcome: z.never().optional() })
  .or(z.strictObject({ status: z.enum(['applied', 'replayed']), subscriptionId: uuid,
    action: z.literal('edit_checkout_bundle'), templateVersion: count }));

const localized = z.object(Object.fromEntries(configuredLocales.map(key => [key, text]))).catchall(text);
const candidate = z.object({ variantId: guid, minQuantity: count.max(99).optional(), sku: id, groupId: id, name: localized, isAddon: z.boolean(),
  sellable: z.boolean(), selectable: z.boolean(), physicalSize: z.number().nonnegative(), demandPerUnit: minor, sellableNow: minor.nullable() });
const sizedQuoteLine = z.object({ sku: id, productSlug: id, quantity: count, unitPriceGross: money, lineSubtotalGross: money,
  pricingComponents: z.array(z.unknown()).optional(), tax: z.object({ included: z.literal(true), country: id, category: id,
    vatRateBps: minor, legalBasis: id, netAmount: money, vatAmount: money, grossAmount: money }) });
const agreedLine = z.object({ lineId: guid.nullable(), variantId: guid, sku: id, groupId: id,
  qty: count, isAddon: z.boolean(), quoteLine: sizedQuoteLine });
const sizedContext = z.object({ subscriptionId: guid, clientId: guid, binding: z.enum(['classic', 'sized.v1']), templateVersion: count,
  cadenceDays: count, compositionConstraint: record.nullable(), nextCycleAt: date.nullable(), paidCycleCount: minor,
  marker: z.object({ basisTemplateVersion: count, graduation: z.object({ cadenceDays: count,
    sizeConstraint: record.optional(), lines: z.array(z.unknown()) }) }).nullable(),
  lines: z.array(agreedLine), graduationLines: z.array(agreedLine) });
export const editorCatalogueInput = z.strictObject({ ...careReference, mode: z.enum(['classic', 'sized']), optIn: z.boolean().optional(), locale });
export const editorClassicCatalogue = z.object({ candidates: z.array(candidate), context: z.never().optional() });
export const editorSizedCatalogue = z.object({ context: sizedContext, candidates: z.array(candidate) });

const returnLine = returnedLine.extend({ sku: trimmed(1, 120).optional(),
  restockDisposition: z.enum(['restock', 'quarantine', 'scrap']).optional() });
export const returnInput = z.strictObject({ orderRef: guid, reasonCode: id,
  lines: z.array(returnLine).min(1).refine(lines =>
    new Set(lines.map(line => line.orderItemId.toLowerCase())).size === lines.length),
  customerNote: trimmed(0, 2000).optional(), locale });
const deferredFields = <Keys extends string>(keys: readonly Keys[]) =>
  Object.fromEntries(keys.map(key => [key, z.unknown().optional()])) as Record<Keys, z.ZodOptional<z.ZodUnknown>>;
// The native schema checks line values and the configured reason after the availability refusal.
export const returnEnvelope = z.strictObject({
  ...deferredFields(returnInput.omit({ lines: true }).keyof().options),
  lines: z.array(z.strictObject(deferredFields(returnLine.keyof().options))),
});
export const returnResult = z.object({ returnRequestId: guid, status: id, replayed: z.boolean() });

const quantity = z.object({ dimension: z.enum(['mass', 'volume', 'count']), unscaled: text.regex(/^[1-9][0-9]{0,39}$/u),
  scale: minor.max(12), unit: text.regex(/^[a-z][a-z0-9.-]*:[a-z][a-z0-9._-]*$/u).max(120) });
// Published attributes can carry definition-specific localized text and references
// as string maps. The wire exposes their values without the definitions.
const attribute = z.union([text, z.boolean(), quantity, z.record(text, text)]);
const product = z.object({ sku: id, slug: id, title: text, name: localized, description: localized, details: localized, media: text,
  mediaAlt: localized, contents: text, prop65Warning: z.union([text, localized]).optional(), unitPrice: money,
  permittedPurchaseModes: z.array(z.enum(['one_time', 'subscription'])),
  physical: z.object({ netContent: quantity,
    primaryUnitIdentifier: z.object({ scheme: id, issuer: id, value: id, internal: z.boolean().optional() }).nullable() }),
  recurring: z.strictObject({ unitPrice: money, cadenceDays: z.array(count).min(1), minQuantity: count.max(99), maxQuantity: count.max(99) }).optional(),
  variantTitle: text.optional(), minQuantity: count.max(2_147_483_647).optional(),
  attributes: z.record(text, z.union([attribute, z.array(attribute)])).optional(),
});
export const storefrontCatalogueInput = z.strictObject({ locale });
export const storefrontCatalogueResult = z.object({ products: z.array(product) });
export const demoTargetInput = z.strictObject({});
export const demoTargetResult = z.object({ marked: z.boolean(), configurationId: id });
