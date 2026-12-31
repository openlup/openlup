import { z } from 'zod';
import { adminCommerceOrderDetailResponseSchema, adminCommerceOrderHoldResponseSchema, adminCommerceOrderMarkRefundedResponseSchema,
  adminCommerceOrderNoteResponseSchema, adminCommerceOrderPaymentLinkResponseSchema,
  adminCommerceOrderRequestReplacementShipmentResponseSchema, adminCommerceOrdersListRequestSchema, adminCommerceOrdersListResponseSchema,
  omsControlPlaneDetailResponseSchema, omsControlPlaneListResponseSchema,
  omsFulfillmentBlockReasonSchema, omsFulfillmentStatusSchema, omsInventoryStatusSchema, omsPaymentStatusSchema,
} from '@openlup/platform/commerce/read-contracts';
import { customer360SearchResponseSchema, customer360SnapshotResponseSchema } from '@openlup/platform/account-support/read-contracts';
import { buyerSnapshot, invoiceDate, orderRefunds, purchaseLines, refundBalance, returnContents, returnedLine, returnResult as returnLifecycleResult } from './account-operation-schemas.ts';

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
const cancellationScope = z.enum(['parcel', 'order']);
export const shipmentResult = z.object({ contractVersion: fulfillment,
  order: shipment.extend({ cancellationScope: cancellationScope.nullish() }) });
const confirmation = { shipmentRef: guid, confirmed: z.literal(true), locale };
export const handoffInput = z.strictObject({ ...confirmation, metadata: record.optional() });
export const labelInput = handoffInput.extend({ providerKind: text.trim().min(1), providerTrackingId: text.trim().min(1),
  labelUrl: text.trim().min(1).nullish(), deliveryEstimateDays: minor.nullish(), rawProviderPayload: record.optional() });
export const deliveryInput = handoffInput.extend({ status: z.enum(['in_transit', 'delivered', 'exception']),
  providerTrackingId: text.trim().min(1).optional(), rawEvent: record.optional() });
export const cancelFulfillmentInput = z.strictObject({ ...confirmation, scope: cancellationScope.default('parcel'), reason: text.trim().min(1).max(240) });
export const prepareShipmentInput = z.strictObject({ orderRef: guid, confirmed: z.literal(true), locale });
export const releaseRenewalHoldInput = prepareShipmentInput.extend({ note: text.trim().min(1).max(240) });
export const releaseRenewalHoldResult = z.object({ orderRef: guid, released: minor });
const replacementReason = z.enum(['damaged', 'lost', 'returned_undelivered', 'other']);
export const replacementInput = z.strictObject({ orderRef: guid, expectedShipmentRef: guid.optional(), confirmed: z.literal(true), locale, reason: replacementReason });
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
export const recoveryInput = z.strictObject({ customerRef: uuid, caseRef: uuid, locale: text,
  renewal: z.strictObject({ operationId: uuid, subscriptionId: uuid, orderId: uuid, expectedAttempt: count }).optional() });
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
    && value.replacement.reason === request.data.reason
    && (!request.data.expectedShipmentRef || value.replacement.replacesFulfillmentOrderId === request.data.expectedShipmentRef.toLowerCase()))
    .refine(value => value.replacement.status === 'created', { path: ['replacement', 'status'] }) : z.never();
}

export function prepareShipmentWire(input: Record<string, unknown>) {
  const request = prepareShipmentInput.safeParse(input);
  return request.success ? fulfillmentMutation.refine(value => value.orderId === request.data.orderRef.toLowerCase()) : z.never();
}

export function releaseRenewalHoldWire(input: Record<string, unknown>) {
  const request = releaseRenewalHoldInput.safeParse(input);
  return request.success ? releaseRenewalHoldResult.refine(value => value.orderRef === request.data.orderRef.toLowerCase()) : z.never();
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

// Round 2 P0 Admin & OMS Portal schemas
export const omsListOrdersInput = adminCommerceOrdersListRequestSchema.pick({
  page: true, pageSize: true, search: true, status: true, mode: true,
  from: true, to: true, includeWithdrawn: true,
}).extend({ locale, sort: z.enum(['created_desc', 'created_asc', 'updated_desc', 'updated_asc']).default('created_desc') });
export const omsListOrdersResult = adminCommerceOrdersListResponseSchema;
export const omsGetOrderDetailInput = z.strictObject({ orderId: uuid, includeDispatch: z.boolean().optional(), locale });
export const groupActivation = z.strictObject({
  payment: z.strictObject({ intentId: uuid, amountMinor: minor, currency: text, settledAt: date,
    events: z.array(z.strictObject({ occurredAt: date, outcome: text })).max(20) }),
  nextAction: z.enum(['repair', 'escalate', 'complete']),
  blocker: z.enum(['operator_required', 'purchase_evidence_missing', 'refund_required', 'payment_method_unavailable',
    'payment_scope_mismatch', 'refund_reconciliation_required']).nullable(),
  groups: z.array(z.strictObject({
    cadenceDays: count, status: z.enum(['pending', 'active', 'refund_required', 'refunded']),
    subscriptionId: uuid.nullable(), failureCode: nullableText, canHold: z.boolean(),
    positions: z.array(z.strictObject({ sourceOrdinal: count, quantity: count })).min(1),
  })).min(2),
});
export const omsGetOrderDetailResult = adminCommerceOrderDetailResponseSchema.extend({
  order: adminCommerceOrderDetailResponseSchema.shape.order.extend({
    dispatch: z.strictObject({ route: z.enum(['refresh', 'track', 'wait', 'reconcile', 'hold', 'local', 'inspect']),
      dispatchRefId: guid.optional(), outboxEventId: guid.optional() }).optional(),
    activationPending: z.literal(true).optional(),
    activation: groupActivation.optional(),
    purchaseLines: purchaseLines.optional(),
    bundleComponents: z.array(z.strictObject({ lineKey: text, bundleLineKey: text, bundleCode: text, bundleIndex: count })).optional(),
    refunds: orderRefunds.optional(),
    paymentEvents: z.array(z.strictObject({ outcome: z.enum(['captured', 'indeterminate']), occurredAt: date })).max(2).optional(),
    groups: z.array(z.strictObject({ cadenceDays: count, status: nullableText, subscriptionStatus: nullableText, subscriptionId: guid.nullable(),
      cycleId: guid.nullable(), nextCycleAt: date.nullable() })).optional(),
    refundBalance: refundBalance.optional(),
    returns: z.array(z.strictObject({ returnRequestId: guid, status: text, requestedAt: date })).optional(),
  }),
});
export const omsGroupActivationInput = z.discriminatedUnion('action', [
  z.strictObject({ orderId: uuid, action: z.literal('repair') }),
  z.strictObject({ orderId: uuid, action: z.literal('hold'), cadenceDays: count, confirmed: z.literal(true) }),
]);
export const omsAddNoteInput = z.strictObject({
  orderId: uuid,
  note: text.trim().min(1).max(2000),
  visibility: z.enum(['internal', 'customer']).default('internal'),
  locale,
});
export const omsAddNoteResult = adminCommerceOrderNoteResponseSchema;
export const omsExportCsvInput = omsListOrdersInput;
export const omsExportCsvResult = z.strictObject({
  filename: bounded(160),
  contentType: z.literal('text/csv; charset=utf-8'),
  rowCount: minor,
  csv: text,
});

export const customersListInput = z.strictObject({
  query: text.trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  locale,
});
export const customersListResult = z.strictObject({
  customers: z.array(z.strictObject({
    customerId: uuid,
    email: text,
    firstName: nullableText,
    lastName: nullableText,
    phone: nullableText,
    lifecycleStage: nullableText,
    subscriptionCount: minor,
    orderCount: minor,
    createdAt: date,
  })),
  totalCount: minor,
  page: count,
  pageSize: count,
});
export const customerDetailInput = z.strictObject({ customerId: uuid, locale });
export const customerDetailResult = z.strictObject({
  customer: z.strictObject({
    customerId: uuid,
    principalId: uuid.nullable(),
    email: text,
    firstName: nullableText,
    lastName: nullableText,
    phone: nullableText,
    lifecycleStage: nullableText,
    createdAt: date,
  }),
  subscriptions: z.array(z.strictObject({
    subscriptionId: uuid,
    revision: text.regex(/^[a-f0-9]{64}$/u),
    status: text,
    cadenceDays: minor,
    nextCycleAt: date.nullable(),
  })),
  orders: z.array(z.strictObject({
    orderId: uuid,
    orderNumber: nullableText,
    status: text,
    totalMinor: minor,
    currency: text,
    createdAt: date,
  })),
  consent: z.strictObject({ marketingEmail: z.boolean().nullable() }),
});
export const customerCorrectEmailInput = z.strictObject({
  customerId: uuid,
  newEmail: text.trim().email().max(200),
  reason: text.trim().min(1).max(500),
  locale,
});
export const customerCorrectEmailResult = z.strictObject({
  customerId: uuid,
  previousEmail: text,
  email: text,
  sessionsRevoked: z.boolean(),
});

const subscriptionReview = {
  subscriptionId: uuid,
  revision: text.regex(/^[a-f0-9]{64}$/u),
  reason: text.trim().min(1).max(500),
  locale,
};
export const adminSubscriptionPauseInput = z.strictObject({
  ...subscriptionReview, pauseDays: z.coerce.number().int().min(1).max(365).optional(),
});
export const adminSubscriptionReasonInput = z.strictObject(subscriptionReview);
export const adminSubscriptionCancelInput = z.strictObject({ ...subscriptionReview, confirmed: z.literal(true) });
export const adminSubscriptionNextDateInput = z.strictObject({ ...subscriptionReview, nextCycleAt: date });
export const adminSubscriptionMutationResult = z.strictObject({
  subscriptionId: uuid,
  status: text,
  nextCycleAt: date.nullable(),
  updated: z.boolean(),
});

export const renewalReview = z.strictObject({
  sale: z.strictObject({
    obligationId: uuid, amountMinor: minor, currency: z.literal('USD'), observedAt: date,
    revision: text.regex(/^[0-9a-f]{64}$/u),
    collection: z.enum(['unpaid', 'unconfirmed', 'received']),
    tax: z.enum(['unverified', 'verified', 'review']),
    reason: z.enum(['unsupported', 'missing_binding', 'withdrawn', 'evidence_unverified', 'verification_failed',
      'verification_pending', 'payment_unconfirmed', 'posting_pending']),
    nextEligibleAt: date.nullable(),
    actor: z.enum(['operator', 'worker']), action: z.enum(['inspect', 'verify', 'reconcile', 'review_tax']),
  }).optional(),
  operationId: uuid,
  issue: z.enum(['stock','delivery','tax','confirmation','method','final','transient','unresolved','unclassified']),
  netFixed: z.boolean(),
  nextRetryAt: date.nullable(),
});
const amountText = text.regex(/^(0|[1-9][0-9]*)$/u);
const recoveryAmount = z.strictObject({
  cause: renewalReview.shape.issue, channel: bounded(64), currency: bounded(3),
  state: z.enum(['outstanding', 'exhausted', 'cancelled', 'paused', 'unresolved', 'operator_assisted', 'recovered']),
  amountMinor: amountText, refundedMinor: amountText.nullable(), afterRefundMinor: amountText.nullable(),
});
export const recoveryPage = z.strictObject({
  mode: z.enum(['test', 'live']), totalCount: minor,
  obligations: z.array(recoveryAmount.extend({ obligationId: uuid, operationId: uuid, orderId: uuid,
    ageSeconds: minor.nullable() })).max(100),
  pageTotals: z.array(recoveryAmount.extend({ count, oldestAgeSeconds: minor.nullable() })).max(100),
});
export const dunningListInput = z.strictObject({
  supportFor: uuid.optional(),
  includeRecovery: z.boolean().optional(),
  includePayment: z.boolean().optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  locale,
});
export const dunningListResult = z.strictObject({
  recovery: recoveryPage.optional(),
  items: z.array(renewalReview.extend({
    subscriptionId: uuid,
    cycleId: uuid.nullable(),
    customerEmail: nullableText,
    state: text,
    failureCode: nullableText,
    attemptCount: minor.nullable(),
    automaticRetryLimit: count.optional(),
    retryEligible: z.boolean(),
    support: z.strictObject({ caseRef: uuid, customerRef: uuid, link: z.enum(['eligible', 'existing', 'confirmed', 'review']) }).optional(),
    originalPayment: z.strictObject({ orderId: uuid, amountMinor: minor, currency: bounded(3) }).optional(),
    escalation: z.strictObject({ escalatedAt: date, reason: text, preparedAt: date, actor: z.literal('operator') }).optional(),
    updatedAt: date,
  })),
  totalCount: minor,
  page: count,
  pageSize: count,
});
export const dunningRetryInput = z.strictObject({
  operationId: uuid,
  expectedAttempt: count.optional(),
  reason: text.trim().min(1).max(500).optional(),
  locale,
});
export const dunningRetryResult = z.strictObject({
  operationId: uuid,
  status: text,
  queued: z.boolean(),
});

export const adminListInput = z.strictObject({ locale });
export const adminListResult = z.strictObject({
  operators: z.array(z.strictObject({
    principalId: uuid,
    email: text,
    role: text,
    membershipState: text,
    invitationPhase: nullableText,
    createdAt: date,
  })),
});
export const adminInviteInput = z.strictObject({
  email: text.trim().email().max(200),
  role: z.enum(['admin', 'distributor']).default('admin'),
  locale,
});
export const adminInviteResult = z.strictObject({
  principalId: uuid,
  email: text,
  role: text,
  membershipState: text,
});
export const adminRemoveInput = z.strictObject({
  principalId: uuid,
  reason: text.trim().min(1).max(500),
  locale,
});
export const adminRemoveResult = z.strictObject({
  principalId: uuid,
  membershipState: text,
  sessionsRevoked: z.boolean(),
});

export const workspaceMetadataInput = z.strictObject({ locale });
export const storeAdminActionSchema = z.strictObject({
  id: bounded(80),
  label: bounded(120),
  description: text.max(300).optional(),
  operation: bounded(120),
  scope: z.enum(['global', 'order', 'customer']),
  confirmText: text.max(200).optional(),
});
export const workspaceMetadataResult = z.strictObject({
  operator: z.strictObject({
    principalId: uuid,
    email: nullableText,
    role: text,
  }),
  capabilities: z.strictObject({
    returns: z.boolean(),
    communications: z.boolean(),
    privacyDsar: z.boolean(),
    dunningRetry: z.boolean(),
    returnDecideStock: z.boolean(),
    returnIssueRefund: z.boolean(),
    privacyApproveExport: z.boolean(),
    privacyExecuteErasure: z.boolean(),
    adminInvite: z.boolean(),
    adminRemove: z.boolean(),
    settings: z.boolean(),
    diagnostics: z.boolean(),
  }),
  storeAdminActions: z.array(storeAdminActionSchema),
});

// Round 2 P1 Admin schemas
export const returnsListInput = z.strictObject({
  status: text.optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  locale,
});
export const returnsListResult = z.strictObject({
  returns: z.array(returnContents.extend({
    returnRequestId: uuid,
    orderId: uuid,
    status: text,
    reasonCode: text,
    requestedAt: date,
    updatedAt: date,
  })),
  totalCount: minor,
  page: count,
  pageSize: count,
});
export const returnInspectInput = z.strictObject({ returnRef: guid, includeReceiptAndHandoff: z.boolean().optional(), locale });
const disposition = z.enum(['quarantine', 'write_off', 'restock']);
const receivedCondition = z.enum(['intact', 'opened', 'damaged']);
export const returnInspectResult = returnContents.extend({
  review: z.strictObject({
    mode: z.enum(['full', 'partial', 'none']).nullable(),
    approvedBy: guid.nullable(),
    receivedCondition: receivedCondition.nullish(),
    positions: z.array(z.strictObject({
      orderItemId: guid, sourceOrdinal: count, paidQuantity: count, lineKey: nullableText, box: nullableText,
      stock: z.strictObject({ disposition, movement: z.enum(['confirmed', 'pending', 'unknown']) }).nullable(),
    })),
    refunds: orderRefunds,
    balance: refundBalance.nullable(),
    decision: z.enum(['none', 'awaiting_receipt', 'request_remaining', 'review', 'settled']),
    finance: z.strictObject({ reference: bounded(70), ownerId: guid.nullable(), proposedId: guid.nullish(), dueAt: date.nullable() }).nullable(),
  }).optional(),
  returnRequestId: uuid,
  orderId: uuid,
  status: text,
  reasonCode: text,
  customerNote: nullableText,
  adminNote: nullableText,
  refundAmountMinor: minor.nullable(),
  currency: nullableText,
  requestedAt: date,
  updatedAt: date,
});
export const returnRecordReceiptInput = z.strictObject({
  returnRef: guid,
  receivedCondition,
  lines: z.array(returnedLine).min(1).refine(lines => new Set(lines.map(line => line.orderItemId.toLowerCase())).size === lines.length),
  locale,
});
export const returnRecordReceiptResult = z.strictObject({
  returnRequestId: uuid,
  status: z.literal('approved'),
  receivedAt: date,
});
export const returnDecideStockInput = z.strictObject({ returnRef: guid, orderItemId: guid, disposition, locale });
export const returnDecideStockResult = z.strictObject({ returnRequestId: uuid, orderItemId: uuid, quantity: count, disposition });
const refundTarget = z.union([
  z.strictObject({ kind: z.literal('remaining') }),
  z.strictObject({ kind: z.literal('lines'), lines: z.array(z.strictObject({ sourceOrdinal: count, quantity: count })).min(1).max(50) }),
]);
const refundConfirmation = { target: refundTarget, amountMinor: count, refundedMinor: minor };
/** Why the store does not send this refund itself. The panel turns each reason into the next step. */
export const refundBlocks = ['pending', 'unknown', 'refunded', 'recorded', 'unpaid', 'renewal', 'renewal_simulator',
  'tax_simulator', 'tax_items', 'tax_provider', 'observed', 'tax_items_observed', 'tax_provider_observed',
  'tax_sale', 'tax_correction', 'tax_part', 'provider', 'group', 'review', 'return_open', 'return_waiting', 'return_items', 'return_amount',
  'return_refund_found'] as const;
export const refundPreviewInput = z.strictObject({ orderRef: guid, returnRef: guid.optional(), target: refundTarget.optional(), locale });
export const refundPreviewResult = z.strictObject({
  orderId: uuid, currency: text, paidMinor: minor, refundedMinor: minor,
  lines: z.array(z.strictObject({ sourceOrdinal: count, sku: nullableText, title: nullableText, paidQuantity: count, refundableQuantity: minor })),
  blocked: z.enum(refundBlocks).nullable(), offer: z.strictObject(refundConfirmation).nullable(),
  /** The built-in simulator took this payment, so the refund moves no real money. */
  simulated: z.boolean(), subscription: z.boolean(),
  /** The tax of this order can follow only a refund of the whole order. */
  wholeOnly: z.boolean(),
  /** The amount that a partial approval of this return allows. */
  approvedMinor: minor.nullable(),
  /** Refunds that may already have paid this return. Only the operator can confirm one. */
  found: z.array(z.strictObject({ refundId: uuid, amountMinor: count, createdAt: date })),
});
export const refundOrderInput = z.strictObject({ orderRef: guid, returnRef: guid.optional(), ...refundConfirmation,
  reason: text.trim().min(1).max(500), confirmed: z.literal(true), locale });
export const refundOrderResult = z.strictObject({ orderId: uuid, status: z.enum(['pending', 'unknown', 'settled', 'refused']),
  amountMinor: count, currency: text });
export const refundCheckInput = z.strictObject({ orderRef: guid, locale });
export const refundCheckResult = z.strictObject({ orderId: uuid, status: refundOrderResult.shape.status.nullable(),
  tax: z.enum(['pending', 'done']).nullable() });
export const returnLinkRefundInput = z.strictObject({ returnRef: guid, refundRef: guid, confirmed: z.literal(true), locale });
export const returnLinkRefundResult = z.strictObject({ returnRequestId: uuid, refundId: uuid, amountMinor: count, approvedMinor: minor.nullable() });
export const returnIssueRefundInput = z.strictObject({
  returnRef: guid,
  amountMinor: minor.optional(),
  reason: text.trim().min(1).max(500),
  locale,
});
export const returnIssueRefundResult = z.strictObject({
  returnRequestId: uuid,
  status: text,
  refundedAmountMinor: minor.nullable(),
});

export const commsHistoryInput = z.strictObject({
  scope: z.enum(['order', 'agreement', 'delivery']), reference: guid, locale,
});
const evidence = z.enum(['none', 'captured', 'deferred', 'accepted', 'sent', 'delayed', 'delivered', 'bounced', 'complained', 'failed', 'refused', 'unknown']);
const auditReason = z.enum(['customer_request', 'missing_copy']);
const attempt = z.strictObject({ state: evidence, attemptedAt: date.nullable(), observedAt: date.nullable() });
export const commsHistoryResult = z.strictObject({
  items: z.array(z.strictObject({
    messageId: guid, createdAt: date, kind: bounded(100), attempts: minor, status: bounded(40),
    preview: bounded(200), suppression: bounded(80).nullable(), evidence: attempt,
    eligibility: z.enum(['eligible', 'readback', 'closed', 'requested', 'superseded']),
    copy: z.strictObject({ parent: guid, id: text.regex(/^copy:[a-f0-9-]{36}$/u), reason: auditReason, evidence: attempt }).nullable(),
  })),
});
export const commsCopyInput = z.strictObject({
  messageId: guid, reason: auditReason, confirmed: z.literal(true), locale,
});
export const commsCopyResult = z.strictObject({ messageId: guid, state: evidence });

export const commsPreviewInput = z.strictObject({ templateKey: bounded(120), locale });
export const commsPreviewResult = z.strictObject({
  templateKey: bounded(120),
  subject: text,
  textBody: text,
});
export const commsOutboxListInput = z.strictObject({
  status: text.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  locale,
});
export const commsOutboxListResult = z.strictObject({
  items: z.array(z.strictObject({
    outboxId: uuid,
    eventType: text,
    status: text,
    attempts: minor,
    lastError: nullableText,
    createdAt: date,
  })),
});
export const commsOutboxReplayInput = z.strictObject({ outboxId: uuid, locale });
export const commsOutboxReplayResult = z.strictObject({
  outboxId: uuid,
  status: text,
  replayed: z.boolean(),
});

export const privacyListRequestsInput = z.strictObject({ locale });
export const privacyListRequestsResult = z.strictObject({
  requests: z.array(z.strictObject({
    requestId: uuid,
    kind: z.enum(['export', 'erasure']),
    subjectId: uuid,
    status: text,
    requestedAt: date,
    completedAt: date.nullable(),
  })),
});
export const privacyRequestActionInput = z.strictObject({ requestId: uuid, locale });
export const privacyActionResult = z.strictObject({
  requestId: uuid,
  status: text,
  completedAt: date.nullable(),
});

export const settingsReadInput = z.strictObject({ locale });
export const settingsReadResult = z.strictObject({
  configurationId: text,
  marketCountry: text,
  currency: text,
  locales: z.array(text),
  holdReasons: z.array(z.strictObject({ code: text })),
  returnReasons: z.array(z.strictObject({ code: text })),
  defaultCadenceDays: count,
});
/** What a count starts from: the recorded count and the last units that left the stock. Both are null before the first. */
export const stockCountBasis = z.strictObject({ countKey: text.nullable(), movementId: guid.nullable() });
export const catalogStockListInput = z.strictObject({ locale, page: count.max(1_000_000).optional(),
  includeSku: text.min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/u).optional() });
export const catalogStockListResult = z.strictObject({
  waiting: z.strictObject({
    ...page, protectionDays: count,
    cases: z.array(z.strictObject({
      id: guid, subscriptionId: guid, clientId: guid, cycleNumber: count, lastCheckedAt: date,
      reviewBlock: z.boolean(),
      deficits: z.array(z.strictObject({ sku: text, required: count, reserved: minor, missing: minor })),
    })),
  }).optional(),
  items: z.array(z.strictObject({
    sku: text,
    /** Present when the SKU is active, so its price can change. */
    variantId: guid.optional(),
    availableQuantity: minor.nullable(),
    allocation: z.strictObject({ observed: minor.nullable(), held: minor, renewalDemand: minor,
      /** The part of the count that may still be sold: units that left since are not in it. */
      sellable: minor.nullable().optional() }).optional(),
    /** Send it back with the next count. */
    basis: stockCountBasis.optional(),
    /** When units last left the stock: a parcel handover or a paid renewal. */
    movedAt: date.nullable().optional(),
    source: nullableText,
    ageSeconds: minor.nullable(),
    stale: z.boolean(),
    updatedAt: date.nullable(),
  })),
});
export const stockCountInput = z.strictObject({ sku: text.trim().min(1).max(160).regex(/^[A-Za-z0-9._:-]+$/u),
  quantity: minor.max(1_000_000), basis: stockCountBasis.optional(), locale });
export const stockCountResult = z.strictObject({ sku: text, quantity: minor });
export const systemDiagnosticsInput = z.strictObject({ locale, expectedPrincipalId: uuid.optional() });
export const systemDiagnosticsResult = z.strictObject({
  checkedAt: date,
  pendingOutboxCount: minor,
  failedRenewalCount: minor,
  activeHoldsCount: minor,
  activeOperatorsCount: minor,
  access: z.strictObject({
    mode: z.enum(['fixture', 'postgres']),
    omsAddNote: z.boolean(),
    customerCorrectEmail: z.boolean(),
    notificationOperator: z.boolean(),
  }),
});

const assignmentDate = date.transform(value => new Date(value).toISOString());
const assignmentAction = z.enum(['claim', 'transfer', 'accept', 'extend']);
export const exceptionAssignResult = z.strictObject({ reference: bounded(70), occurrenceId: guid, revision: count });
export const exceptionAssignInput = z.strictObject({
  reference: bounded(70), occurrenceId: guid, expectedRevision: count, action: assignmentAction,
  recipientId: guid.optional(), dueAt: date.optional(), reason: bounded(200).optional(),
}).refine(value =>
  (value.action === 'transfer') === (value.recipientId !== undefined) &&
  (value.action === 'extend') === (value.dueAt !== undefined) &&
  (value.action === 'extend') === (value.reason !== undefined));
const assignment = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unknown'), reason: z.enum(['unavailable', 'pending', 'continuity']) }),
  z.strictObject({
    status: z.literal('assigned'), occurrenceId: guid, revision: count, ownerId: guid, proposedId: guid.nullable(),
    claimed: z.boolean(), originalDueAt: assignmentDate, dueAt: assignmentDate, ageUnknown: z.boolean(), escalated: z.boolean(),
    history: z.array(z.strictObject({
      revision: count, action: z.enum(['open', ...assignmentAction.options, 'escalate']), at: assignmentDate,
      actorId: guid.nullable(), ownerId: guid, proposedId: guid.nullable(), reason: text.nullable(),
    })).max(10),
  }),
]);
const exceptionPosition = z.strictObject({ dueAt: date, reference: bounded(70) });
// Without readable ownership the queue sorts by the source target. Such a cursor says so.
const exceptionCursor = exceptionPosition.extend({ order: z.literal('source').optional() });
export const exceptionsInput = z.strictObject({
  scope: z.strictObject({ kind: z.enum(['order', 'customer', 'subscription']), id: guid }).optional(),
  reference: z.templateLiteral(['refund:', guid]).optional(),
  after: exceptionCursor.optional(),
  dueThrough: date.optional(),
  limit: count.max(50).optional(),
}).refine(value => value.reference === undefined || value.scope?.kind === 'order');
export const exceptionsResult = z.strictObject({
  staff: z.strictObject({
    actorId: guid, leadId: guid, supervisorId: guid,
    members: z.array(z.strictObject({ principalId: guid, email: text })).max(200),
  }).optional(),
  items: z.array(exceptionPosition.extend({
    evidenceAt: date,
    kind: z.enum(['payment', 'net_review', 'renewal_unconfirmed', 'payment_return', 'payment_check', 'activation', 'delivery', 'stock', 'hold', 'refund', 'document']),
    orderId: guid.nullable(), customerId: guid.nullable(), subscriptionId: guid.nullable(),
    team: z.enum(['payments', 'subscriptions', 'fulfillment', 'accounting']),
    priority: z.enum(['P1', 'P2']),
    action: z.enum(['inspect_order', 'inspect_customer']),
    /** The provider's reference of a payment that goes back to the customer, or that a person checks. */
    payment: bounded(240).optional(),
    assignment: assignment.optional(),
  })).max(50),
  next: exceptionCursor.nullable(),
});
