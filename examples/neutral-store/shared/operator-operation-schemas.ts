import { z } from 'zod';
import { adminCommerceOrderHoldResponseSchema, adminCommerceOrderMarkRefundedResponseSchema, adminCommerceOrderPaymentLinkResponseSchema,
  adminCommerceOrderRequestReplacementShipmentResponseSchema, omsControlPlaneDetailResponseSchema, omsControlPlaneListResponseSchema,
  omsFulfillmentBlockReasonSchema, omsFulfillmentStatusSchema, omsInventoryStatusSchema, omsPaymentStatusSchema,
} from '@openlup/platform/commerce';
import { customer360SearchResponseSchema, customer360SnapshotResponseSchema } from '@openlup/platform/account-support/read-contracts';
import { buyerSnapshot, invoiceDate, orderRefunds, purchaseLines, returnResult as returnLifecycleResult } from './account-operation-schemas.ts';

const text = z.string();
const locale = z.unknown().optional();
const guid = z.guid();
const uuid = text.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
const date = z.iso.datetime({ offset: true });
const count = z.int().positive();
const minor = z.int().nonnegative();
const record = z.record(text, z.unknown());
const bounded = (max: number) => text.min(1).max(max).refine(value => value.trim() === value);
const shipmentStatus = omsFulfillmentStatusSchema;
const nullableText = text.nullable();

export const operatorOrderInput = z.object({ orderRef: z.unknown().optional(), orderId: z.unknown().optional() })
  .transform(input => input.orderRef ?? input.orderId).pipe(uuid);
const page = { totalCount: minor, page: count, pageSize: count };
export const ordersResult = omsControlPlaneListResponseSchema;
export const orderResult = omsControlPlaneDetailResponseSchema.extend({ purchaseLines: purchaseLines.optional(), refunds: orderRefunds.optional() });
export const customerSearchInput = z.strictObject({ query: bounded(200), locale });
export const customerInput = z.strictObject({ customerRef: uuid, locale });
export const customerSearchResult = customer360SearchResponseSchema;
export const customerResult = customer360SnapshotResponseSchema;

const note = text.max(1000).optional();
export const holdInput = z.strictObject({ orderRef: uuid, reason: text, locale, note });
export const releaseInput = z.strictObject({ holdRef: uuid, locale, note });
export const holdResult = adminCommerceOrderHoldResponseSchema;
export const orderTransitionInput = z.strictObject({ orderRef: guid, confirmed: z.literal(true), reason: text.trim().min(1).max(2000), locale });
export const orderTransitionResult = adminCommerceOrderMarkRefundedResponseSchema;

// Native list selectors use Number with nullish defaults, including for JSON strings.
export const shipmentsInput = z.strictObject({ locale, status: shipmentStatus.optional(),
  page: z.preprocess(value => Number(value ?? 1), count),
  pageSize: z.preprocess(value => Number(value ?? 25), count.max(100)) });
const shipmentReferences = z.object({ fulfillmentOrderId: guid.optional(), orderId: guid.optional() })
  .refine(input => input.fulfillmentOrderId !== undefined || input.orderId !== undefined);
export const shipmentInput = z.strictObject({ locale,
  shipmentRef: z.unknown().optional(), fulfillmentOrderId: z.unknown().optional(),
  orderRef: z.unknown().optional(), orderId: z.unknown().optional() })
  .transform((input, context) => {
    const parsed = shipmentReferences.safeParse({
      fulfillmentOrderId: input.shipmentRef ?? input.fulfillmentOrderId, orderId: input.orderRef ?? input.orderId,
    });
    if (parsed.success) return parsed.data;
    context.addIssue({ code: 'custom', message: 'Supply at least one valid shipment or order reference.' });
    return z.NEVER;
  });
export const invoiceInput = z.object({ orderRef: guid });

const contact = z.object({ schemaVersion: z.literal(1), source: text.trim().min(1).max(80), revision: count,
  recipientName: nullableText, contactEmail: nullableText, contactPhone: nullableText, line1: nullableText, line2: nullableText,
  city: nullableText, postalCode: nullableText, country: nullableText, selectedDelivery: record.nullable(),
  deliveryInstructions: nullableText, courierInstructions: nullableText });
const deliveryContact = z.object({ baseline: contact.nullable(), effective: contact.nullable(),
  scope: z.enum(['baseline', 'order_override', 'parcel', 'legacy_inferred', 'missing']),
  source: nullableText, revision: count.nullable(), digest: text.regex(/^[0-9a-f]{32}$/u).nullable(), frozen: z.boolean(),
  providerSubmissionState: z.enum(['not_materialized', 'not_started', 'draft', 'submitting', 'created', 'uncertain', 'failed',
    'cancel_requested', 'cancelled', 'unknown']), correctionAllowed: z.boolean() });
const shipment = z.object({ id: guid, orderId: guid, clientId: guid.nullable(), status: shipmentStatus,
  providerKind: text.trim().min(1).nullable(), providerTrackingId: text.trim().min(1).nullable(), deliveryContact: deliveryContact.nullable(),
  shippingAddress: z.object({ addressId: guid.nullable(), clientId: guid, label: nullableText,
    line1: text.trim().min(1), line2: nullableText, city: text.trim().min(1), postalCode: text.trim().min(1), country: text.trim().min(2).max(3) }),
  lines: z.array(z.object({ id: guid.nullable(), orderItemId: guid, skuId: guid, sku: text.trim().min(1), title: text.trim().min(1).nullable(),
    quantity: count, inventoryReservationIds: z.array(guid), productSnapshot: record })).min(1),
  payment: z.object({ paymentIntentId: guid, paymentStatus: omsPaymentStatusSchema,
    providerPaymentId: nullableText }),
  inventory: z.object({ status: omsInventoryStatusSchema,
    reservationId: guid.nullable(), reservationStatus: z.enum(['reserved', 'released', 'consumed', 'expired']).nullable(),
    expiresAt: date.nullable(), locationId: guid.nullable(), locationCode: nullableText }),
  omsEligibility: z.object({ allowed: z.boolean(), reason: omsFulfillmentBlockReasonSchema.nullable() }),
  latestOperation: z.object({ id: guid, type: z.enum(['created', 'packed', 'provider_attempt_recorded', 'label_created',
    'handed_over', 'tracking_event_recorded', 'cancelled']), occurredAt: date, actorUserId: guid.nullable(), payload: record }).nullable(),
  createdAt: date, updatedAt: date });
const fulfillment = z.literal('commerce.fulfillment.v0');
export const shipmentsResult = z.object({ contractVersion: fulfillment, orders: z.array(shipment), ...page });
export const shipmentResult = z.object({ contractVersion: fulfillment, order: shipment });
const confirmation = { shipmentRef: guid, confirmed: z.literal(true), locale };
export const handoffInput = z.strictObject({ ...confirmation, metadata: record.optional() });
export const labelInput = handoffInput.extend({ providerKind: text.trim().min(1), providerTrackingId: text.trim().min(1),
  labelUrl: text.trim().min(1).nullish(), deliveryEstimateDays: minor.nullish(), rawProviderPayload: record.optional() });
export const deliveryInput = handoffInput.extend({ status: z.enum(['in_transit', 'delivered', 'exception']),
  providerTrackingId: text.trim().min(1).optional(), rawEvent: record.optional() });
export const cancelFulfillmentInput = z.strictObject({ ...confirmation, reason: text.trim().min(1).max(240) });
const replacementReason = z.enum(['damaged', 'lost', 'returned_undelivered', 'other']);
export const replacementInput = z.strictObject({ orderRef: guid, confirmed: z.literal(true), locale, reason: replacementReason });
export const fulfillmentMutation = z.object({ contractVersion: fulfillment, fulfillmentOrderId: guid, orderId: guid,
  status: shipmentStatus, replayed: z.boolean(), releasedReservationCount: minor.optional(), consumedReservationCount: minor.optional(),
  reservationDisposition: z.enum(['recorded', 'reservations_not_recorded']).optional() });
export const replacementResult = adminCommerceOrderRequestReplacementShipmentResponseSchema.extend({ releasedHoldIds: z.array(z.uuid()) });

const invoiceDocument = z.object({ documentRef: text, invoiceRef: text, parentDocumentRef: nullableText,
  role: z.enum(['original', 'correction']), status: text, correctionStatus: nullableText, createdAt: invoiceDate, issuedAt: invoiceDate.nullable(),
  totalGrossMinor: z.int(), currency: text.regex(/^[A-Z]{3}$/u), documentKind: nullableText,
  buyerKind: z.enum(['business', 'consumer']).nullable(), clearanceRequired: z.boolean().nullable(),
  clearance: z.object({ state: nullableText, reference: nullableText }), provider: nullableText,
  providerDocumentRef: nullableText, providerDocumentNumber: nullableText,
  request: z.object({ status: text, attempts: minor }).nullable(),
  deliveries: z.array(z.object({ status: text, state: nullableText })) });
const invoiceDuties = z.object({ orderId: guid,
  captureFaults: z.array(z.object({ sourceId: text, state: z.enum(['retryable', 'faulted', 'resolved']),
    attempts: minor, availableAt: invoiceDate })),
  duties: z.array(z.object({ dutyId: guid, parentDutyId: guid.nullable(), documentId: guid.nullable(),
    state: z.enum(['owed', 'blocked', 'claimed', 'unknown', 'issued', 'voided', 'unsupported', 'faulted']),
    attempts: minor, factAttempts: minor, createdAt: invoiceDate, availableAt: invoiceDate, leaseUntil: invoiceDate.nullable(),
    diagnosticCode: z.enum(['faulted', 'missing_facts', 'legacy_facts_unproved', 'retryable', 'blocked', 'unsupported', 'unknown', 'absent']).nullable() })) });
export const invoiceResult = z.object({ orderId: guid, purchaseLines: purchaseLines.optional(),
  customerPrincipalRef: guid.nullable(), status: text, invoice: invoiceDocument.nullable(),
  documents: z.array(invoiceDocument.extend({ isCurrent: z.boolean() })),
  recoveryGuidance: z.enum(['review_and_retry', 'wait_for_retry', 'none', 'not_requested']),
  duties: invoiceDuties, buyerSnapshot: buyerSnapshot.nullable() });

export const returnRejectInput = z.strictObject({ returnRef: guid, locale, adminNote: text.trim().max(2000).optional() });
export const returnApproveInput = returnRejectInput.extend({ refundMode: z.enum(['full', 'partial', 'none']).default('full'),
  refundAmountCents: minor.optional() }).refine(input => input.refundMode !== 'partial' || input.refundAmountCents !== undefined);
export const returnResult = returnLifecycleResult.extend({ status: z.enum(['requested', 'approved', 'rejected']) });
export const paymentLinkInput = z.strictObject({ orderRef: guid, delivery: z.unknown(), locale });
export const paymentLinkResult = adminCommerceOrderPaymentLinkResponseSchema.extend({ orderRef: guid });
export const recoveryInput = z.strictObject({ customerRef: uuid, caseRef: uuid, locale: text });
export const recoveryResult = z.object({ state: z.literal('queued') });

export function paymentLinkWire(input: Record<string, unknown>) {
  const request = paymentLinkInput.safeParse(input);
  return request.success ? paymentLinkResult.refine(value => value.orderRef === request.data.orderRef.toLowerCase()
    && (request.data.delivery === 'copy' || request.data.delivery === 'email')
    && value.emailQueued === (request.data.delivery === 'email')) : z.never();
}

export function replacementWire(input: Record<string, unknown>) {
  const request = replacementInput.safeParse(input);
  return request.success ? replacementResult.refine(value => value.replacement.orderId === request.data.orderRef.toLowerCase()
    && value.replacement.reason === request.data.reason)
    .refine(value => value.replacement.status === 'created', { path: ['replacement', 'status'] }) : z.never();
}

export function cancelFulfillmentWire(input: Record<string, unknown>) {
  const request = cancelFulfillmentInput.safeParse(input);
  return request.success ? fulfillmentMutation.refine(value => value.fulfillmentOrderId === request.data.shipmentRef.toLowerCase()
    && value.status === 'cancelled') : z.never();
}

export function returnDecisionWire(input: Record<string, unknown>, freshStatus: 'approved' | 'rejected') {
  const target = guid.safeParse(input.returnRef);
  return target.success ? returnResult.refine(value => value.returnRequestId === target.data.toLowerCase())
    .refine(value => value.replayed || value.status === freshStatus, { path: ['status'] }) : z.never();
}

export function holdWire(input: Record<string, unknown>) {
  const request = holdInput.safeParse(input);
  return request.success ? holdResult.refine(({ hold }) => hold.orderId === request.data.orderRef.toLowerCase()
    && hold.reason === request.data.reason, { path: ['hold'] })
    .refine(value => value.replayed || value.hold.status === 'active', { path: ['hold', 'status'] }) : z.never();
}

export function releaseWire(input: Record<string, unknown>) {
  const request = releaseInput.safeParse(input);
  return request.success ? holdResult.refine(({ hold }) => hold.id === request.data.holdRef.toLowerCase(), { path: ['hold'] })
    .refine(value => value.replayed || value.hold.status === 'released', { path: ['hold', 'status'] }) : z.never();
}

export function orderTransitionWire(input: Record<string, unknown>, freshStatus: 'cancelled' | 'refunded') {
  const request = orderTransitionInput.safeParse(input);
  return request.success ? orderTransitionResult.refine(value => value.orderId === request.data.orderRef.toLowerCase(), { path: ['orderId'] })
    .refine(value => value.replayed || value.status === freshStatus, { path: ['status'] }) : z.never();
}

export function shipmentMutationWire(input: Record<string, unknown>, kind: 'label' | 'handoff' | 'tracking') {
  const target = guid.safeParse(input.shipmentRef);
  const freshStatus = kind === 'label' ? 'label_created' : kind === 'handoff' ? 'handed_over' : input.status;
  // Evidence replays can return the original parcel even on a changed selector.
  return target.success ? fulfillmentMutation.refine(value => value.replayed || value.fulfillmentOrderId === target.data.toLowerCase(),
    { path: ['fulfillmentOrderId'] })
    .refine(value => value.replayed || value.status === freshStatus, { path: ['status'] }) : z.never();
}
