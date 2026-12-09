import type {
  PaymentAttemptStatus, PaymentExecutionBaseInput, PaymentExecutionBaseResult,
  PaymentProviderCapabilityDescriptor, ProviderAttemptIdentity,
} from "@openlup/core/payment";
import type { CatalogAcceptanceV2 } from "@openlup/core/catalog";

/** Structural hosted-cycle contracts; native vocabulary is bound by the caller. */
export type SubscriptionRenewalOutcome = "charged" | "requires_action" | "failed" | "skipped";
export interface HostedRenewalDue {
  subscriptionId: string; nextCycleAt: string; providerKind: string;
  providerMethodRef: string | null;
  /**
   * The retry generation the due reader selected: `0` for a term's first
   * attempt, `N` for a selection whose rung-`N` retry is due. When present,
   * `executeRenewalCycle` and `recordRenewalPreflightBlock` compare it with the
   * cycle snapshot's `retryAttempt` before any write and return a `skipped`
   * result with reason `renewal_selection_stale` on a mismatch, so a decline
   * applied between selection and the snapshot read cannot start or fail the
   * next rung before its `next_retry_at`. When absent the mechanism performs no
   * such check, so a due reader that selects retry-lane rows should always
   * supply it. Omit it rather than passing `null`, which always refuses.
   */
  retryAttempt?: number;
}
export interface SubscriptionRenewalChargeResult {
  subscriptionId: string; outcome: SubscriptionRenewalOutcome; cycleId: string | null;
  cycleNumber: number | null; orderId: string | null; paymentIntentId: string | null;
  attemptStatus: PaymentAttemptStatus | null; replayed: boolean; dunningCaseId?: string | null;
  retryAttempt?: number | null; applyReplayed?: boolean; dunningPropagationFailed?: boolean; reason?: string;
  admissionDeferralReference?: string;
}
export interface SubscriptionCycleSnapshotResult {
  cycleNumber: number; retryAttempt: number; providerAttemptSequence: number;
  templateSnapshot: Record<string, unknown>; pricingSnapshot: Record<string, unknown>;
  orderSnapshot: Record<string, unknown>;
}
export interface SubscriptionCycleOrderInput {
  idempotencyKey: string; subscriptionId: string; cycleNumber: number; scheduledAt: string;
  templateSnapshot: Record<string, unknown>; pricingSnapshot: Record<string, unknown>;
  orderSnapshot: Record<string, unknown>;
}
export interface SubscriptionCycleOrderResult {
  cycleId: string; orderRef: string; orderUuid: string; paymentRef: string; replayed: boolean;
}
export interface SubscriptionReservationPreflightResult {
  ok: boolean; reason: string | null; itemsChecked: number; reacquired: number;
}
export interface SubscriptionRenewalPersistencePort<M extends string | null | undefined = string | null | undefined> {
  buildCycleSnapshots(input: { subscriptionId: string; scheduledAt: string }): Promise<SubscriptionCycleSnapshotResult>;
  createCycleOrder(input: SubscriptionCycleOrderInput): Promise<SubscriptionCycleOrderResult>;
  preflightReservation(input: { orderId: string; now: string }): Promise<SubscriptionReservationPreflightResult>;
  readMandateRecurringModel(providerKind: string, providerMethodRef: string | null): Promise<M>;
  noteRowOutcome(input: { subscriptionId: string; scheduledAt: string; errorKey: string | null }): Promise<void>;
}

export type FailurePropagationKind =
  | "off_session_requires_action"
  | "provider_declined"
  | "preflight_block";
export interface FailurePropagationContext {
  kind: FailurePropagationKind;
  executionIdempotencyKey: string;
  providerIdempotencyKey: string;
  providerRequestFingerprint: string;
  paymentIntentId: string;
  cycleId: string;
  subscriptionId: string;
  orderUuid: string;
  providerKind: string;
  failureReason: string;
  failureClassification?: { failureClass: string; decidedBy: string } | null;
  occurredAt: string;
  attemptAlreadyPrepared?: boolean;
}
export interface CycleRetryState {
  retryAttempt: number | null;
  nextRetryAt: string | null;
  rowPresent: boolean;
}
export type DunningCaseOpenOutcome =
  | { status: "opened"; caseId: string | null }
  | { status: "rejected"; reason: string; code?: string }
  | { status: "unavailable"; reason: string };
export interface CycleChargeFailurePropagationPort {
  recordBlockedPreflightAttempt(input: {
    idempotencyKey: string;
    paymentIntentId: string;
    providerKind: string;
    providerIdempotencyKey: string;
    providerRequestFingerprint: string;
    failureReason: string;
  }): Promise<void>;
  readDurableAttemptInstant(input: {
    paymentIntentId: string;
    attemptIdempotencyKey: string;
  }): Promise<string | null>;
  applyFailedResult(input: {
    idempotencyKey: string;
    paymentIntentId: string;
    occurredAt: string;
    failureReason: string;
    failureClassification: { failureClass: string; decidedBy: string };
  }): Promise<{ replayed: boolean; paymentAttemptId?: string | null }>;
  readCycleRetryState(cycleId: string): Promise<CycleRetryState>;
  openDunningCase(input: {
    failedPaymentAttemptId: string | null;
    idempotencyKey: string;
    cycleId: string;
    subscriptionId: string;
    orderUuid: string;
    paymentIntentId: string;
    retryAttempt: number;
    nextRetryAt: string | null;
    failureReason: string;
    occurredAt: string;
    failureClass: string;
  }): Promise<DunningCaseOpenOutcome>;
}
export interface FailurePropagationResult {
  dunningCaseId: string | null;
  retryAttempt: number | null;
  applyReplayed: boolean;
  dunningPropagationFailed: boolean;
}

export type RenewalPrepareInput<P extends string> =
  Parameters<RenewalPreparedAttemptPersistencePort<P, string>["prepareProviderAttempt"]>[0];
export type RenewalAttemptResult<N extends string> =
  Awaited<ReturnType<RenewalPreparedAttemptPersistencePort<string, N>["finalizeProviderAttempt"]>>;
export interface RenewalIntentResult { paymentIntentId: string; replayed: boolean }
export interface RenewalPaymentPort<CI, IR extends RenewalIntentResult, P extends string, N extends string>
  extends RenewalPreparedAttemptPersistencePort<P, N> {
  createIntent(input: CI): Promise<IR>;
}
export interface RenewalExecutionPort<I extends PaymentExecutionBaseInput, R extends PaymentExecutionBaseResult> {
  execute(input: I): Promise<R>;
}
export interface RenewalDeliveryAdmission { allowed: boolean; state: string; reason: string }
export type RenewalAllowedAdmission = RenewalDeliveryAdmission & { allowed: true };
export interface RenewalDeliveryClient {
  admitDeliveryAlignment(input: { subscriptionId: string; scheduledAt: string; asOf: string }): Promise<RenewalDeliveryAdmission>;
}
export interface RenewalFailureDeps {
  chargeFailurePropagation: CycleChargeFailurePropagationPort;
  now?: () => string;
}
export interface RenewalPreflightDeps<CI, IR extends RenewalIntentResult, M extends string | null | undefined>
  extends RenewalFailureDeps {
  persistence: SubscriptionRenewalPersistencePort<M>;
  paymentPort: { createIntent(input: CI): Promise<IR> };
}
export interface RenewalCycleDeps<CI, IR extends RenewalIntentResult, P extends string, N extends string,
  I extends PaymentExecutionBaseInput, R extends PaymentExecutionBaseResult, M extends string | null | undefined>
  extends RenewalPreflightDeps<CI, IR, M> {
  paymentPort: RenewalPaymentPort<CI, IR, P, N>;
  executionPort: RenewalExecutionPort<I, R>;
  deliveryAlignment: RenewalDeliveryClient;
  capability: PaymentProviderCapabilityDescriptor;
  deliveryAlignmentAdmission?: RenewalAllowedAdmission;
}
/** Local references, never a snapshot of the original due/ports or their getters. */
export interface RenewalExecutionContext<IR extends RenewalIntentResult, M extends string | null | undefined, F extends string> {
  snapshots: SubscriptionCycleSnapshotResult;
  cycleOrder: SubscriptionCycleOrderResult;
  intent: IR;
  totalGrossMinor: number;
  executionIdempotencyKey: string;
  attemptIdentity: ProviderAttemptIdentity;
  providerFlow: F;
  paymentMethodRecurringModel: M | undefined;
}
export interface RenewalOutcomeContext {
  executionIdempotencyKey: string;
  attemptIdentity: ProviderAttemptIdentity;
  intent: RenewalIntentResult;
  cycleOrder: Pick<SubscriptionCycleOrderResult, "cycleId" | "orderUuid" | "replayed">;
  snapshots: Pick<SubscriptionCycleSnapshotResult, "cycleNumber">;
  finalizedAttempt: { status: PaymentAttemptStatus };
}
export interface RenewalReplayContext {
  cycleId: string; cycleNumber: number; orderId: string; paymentIntentId: string;
  executionIdempotencyKey: string; providerIdempotencyKey: string;
  providerRequestFingerprint: string; providerKind: string;
}

/** Durable preparation facts; provider admission belongs to the caller. */
export interface RenewalPreparedAttemptPrepareInput<P extends string = string> {
  idempotencyKey: string;
  paymentIntentId: string;
  provider: P;
  providerIdempotencyKey: string;
  providerRequestFingerprint: string;
  providerFlow: string;
  paymentMethodRef?: string | null;
  requestPayload: Record<string, unknown>;
}

export interface RenewalPreparedAttemptPersistenceResult<N extends string = string> {
  paymentAttemptId: string;
  status: PaymentAttemptStatus;
  replayed: boolean;
  providerAttemptId: string | null;
  providerSessionId: string | null;
  nextActionKind: N | null;
}

export interface RenewalPreparedAttemptFinalizeInput<N extends string = string> extends Pick<
  PaymentExecutionBaseResult,
  "providerAttemptId" | "providerSessionId" | "attemptStatus" | "requestPayload" | "responsePayload"
> {
  idempotencyKey: string;
  paymentIntentId: string;
  paymentAttemptId: string;
  providerIdempotencyKey: string;
  providerRequestFingerprint: string;
  nextActionKind: N | null;
}

/** Only persistence capabilities needed by interactive attempt ordering. */
export interface RenewalPreparedAttemptPersistencePort<P extends string = string, N extends string = string> {
  prepareProviderAttempt(input: RenewalPreparedAttemptPrepareInput<P>): Promise<RenewalPreparedAttemptPersistenceResult<N>>;
  finalizeProviderAttempt(input: RenewalPreparedAttemptFinalizeInput<N>): Promise<RenewalPreparedAttemptPersistenceResult<N>>;
}


/** Original text is an identity input; instant is for comparisons only. */
export interface RenewalSchedule {
  subscriptionId: string;
  scheduledAt: string;
  scheduledInstant: number;
}
export interface RenewalIdentity {
  cycleIdempotencyKey: string;
  executionIdempotencyKey: string;
  externalIdempotencyKey: string;
  requestFingerprint: string;
}
export type RenewalAdmission =
  | { allowed: true; state: string; reason: string }
  | { allowed: false; state: string; reason: string; deferred: true; caseRef?: string }
  | { allowed: false; state: string; reason: string; deferred: false };
export interface RenewalLine {
  lineOrdinal: number; sku: string; quantity: number; unitAmountMinor: number;
}
/** Logical numbering is evidence-bound, never a universal nativeCounter + 1. */
export type RenewalCycleCorrelation =
  | { status: "correlated"; logicalCycleNumber: number; nativeRenewalCounter: number | null; activationCycleId: string | null; evidenceRef: string }
  | { status: "ambiguous"; logicalCycleNumber: null; nativeRenewalCounter: number | null; activationCycleId: string | null; reason: string };
export interface RenewalTemplateSnapshot {
  templateId: string; version: number; cadenceDays: number; lines: readonly RenewalLine[];
}
/** Immutable acquisition facts, supplied by trusted checkout composition. */
export interface RenewalShippingTerms {
  version: "shipping-threshold.v1"; currency: string; flatMinor: number; freeThresholdMinor: number;
}
export interface RenewalLinePricing {
  sku: string; quantity: number; unitAmountMinor: number; isAddon: boolean; quoteLine: Record<string, unknown>;
}
export interface RenewalStarterMarker {
  schemaVersion: "1"; starterIntervalDays: number; basisTemplateVersion: number;
  delivery2: { discountBps: number; discountMinor: number; basisSubtotalMinor: number };
  graduation: { cadenceDays: number; sizeConstraint?: Record<string, unknown>;
    lines: readonly { sku: string; qty: number; sortOrder: number; isAddon: boolean; quoteLine: Record<string, unknown> }[] };
}
export interface RenewalRetainedTerms {
  version: "native.renewal-terms.v1"; shippingTerms?: RenewalShippingTerms; starterPack?: RenewalStarterMarker;
  minimumPayableMinor?: number; normalCadenceDays?: readonly number[]; linePricing?: readonly RenewalLinePricing[];
  pricingMode?: "gross_fixed" | "net_fixed";
}
/** PII-free persisted tax posting facts needed to commit or reverse a renewal tax transaction across processes.
 * @experimental
 */
export interface RenewalTaxPostingSnapshot {
  scope: { adapter: string; adapterVersion: string; accountRef: string; mode: "test" | "live" };
  calculationRef: string;
  evidenceDigest: string;
  taxDate: string;
  calculatedAt: string;
  expiresAt: string;
  currency: string;
  payableMinor: number;
  reportable: boolean;
  lines: readonly {
    lineKey: string;
    originalPositionRef: string;
    taxClass: string;
    netMinor: number;
    taxMinor: number;
  }[];
  shipping: {
    originalPositionRef: string;
    taxClass: string;
    netMinor: number;
    taxMinor: number;
  } | null;
}
export interface RenewalDynamicTaxQuote {
  taxAmountMinor: number;
  taxCalculationId?: string;
  taxCalculationRef: string;
  taxCalculationExpiresAt: string;
  taxEvidenceDigest: string;
  taxPostingSnapshot?: RenewalTaxPostingSnapshot;
}
export type RenewalDynamicTaxResult =
  | { kind: "quoted"; tax: RenewalDynamicTaxQuote }
  | { kind: "unavailable"; reason: string };
export interface RenewalDynamicTaxPort {
  quote(input: {
    snapshot: RenewalFrozenSnapshot;
    evaluationKey: string;
    occurredAt: string;
  }): Promise<RenewalDynamicTaxResult>;
}
export interface RenewalPricingSnapshot {
  currency: string; totalAmountMinor: number; shippingAmountMinor: number;
  agreementPolicy: "lock_until_edit"; proration: "none";
  productSubtotalAmountMinor?: number; discountAmountMinor?: number; shippingTerms?: RenewalShippingTerms;
  linePricing?: readonly RenewalLinePricing[];
  acquisition?: { reasonCode: "starter_pack_delivery_2"; discountMinor: number; basisTemplateVersion: number };
  pricingMode?: "gross_fixed" | "net_fixed";
  taxAmountMinor?: number;
  taxCalculationId?: string;
  taxCalculationRef?: string;
  taxCalculationExpiresAt?: string;
  taxEvidenceDigest?: string;
  taxPostingSnapshot?: RenewalTaxPostingSnapshot;
}
/** Kept for already-frozen operations and legacy purchases without delivery terms. */
export interface RenewalRetainedShippingMarker { kind: "retained_shipping"; shippingAmountMinor: number; terms: RenewalShippingTerms | null }
/** Explicit zero-shipping limit; this is not a quote issued by a quote authority. */
export interface RenewalZeroShippingMarker { kind: "zero_shipping"; shippingAmountMinor: 0 }
export interface RenewalOrderSnapshot {
  shippingAddressRef: string | null; shippingQuoteRef: string | RenewalZeroShippingMarker | RenewalRetainedShippingMarker | null;
  acquisitionRef: string | null; lines: readonly RenewalLine[];
}
export interface RenewalFrozenSnapshot extends RenewalSchedule {
  contractVersion: "platform.subscription.renewal.v1";
  clientId: string; frozenRevision: string; frozenFingerprint: string;
  cycle: RenewalCycleCorrelation; retryAttempt: number; externalAttemptSequence: number;
  templateSnapshot: RenewalTemplateSnapshot;
  pricingSnapshot: RenewalPricingSnapshot;
  orderSnapshot: RenewalOrderSnapshot;
  stockSourceKey: string; settlementChannelKey: string; authorizationRef: string;
  payerAccountRef: string | null; unattendedChargeAuthorizedAt: string;
}
export interface RenewalDue extends RenewalSchedule {
  clientId: string; cadenceDays: number; cycle: RenewalCycleCorrelation; currency: string;
  stockSourceKey: string; settlementChannelKey: string; authorizationRef: string;
  payerAccountRef: string | null; unattendedChargeAuthorizedAt: string;
  deliveryAdmission: "allowed" | "blocked"; deliveryBlockReason: string | null;
}
export type RenewalOperationState = "claimed" | "reserved" | "attempt_prepared" | "succeeded" | "refused";
export interface RenewalReadback extends RenewalSchedule {
  contractVersion: "platform.subscription.renewal.v1";
  acquired: boolean; replayed: boolean; reason: string;
  operationId: string; identityKey: string; operationFingerprint: string;
  cycle: RenewalCycleCorrelation; state: RenewalOperationState;
  claimToken: string; claimGeneration: number; leaseExpiresAt: string;
  cycleSnapshot: RenewalFrozenSnapshot;
  /** Catalogue evidence stored beside the frozen pricing wire, when supplied.
   * @experimental
   */
  catalogAcceptance?: CatalogAcceptanceV2;
  externalAttemptRef: string | null; externalAttemptAcknowledgedAt: string | null;
  terminalOutcome: "succeeded" | "refused" | null; terminalReason: string | null; terminalAt: string | null;
  reservationId: string | null; cycleId: string | null; orderId: string | null; settlementIntentId: string | null;
}
/** M07 verified truth. Nullable money is not positive matching evidence. */
export interface RenewalPaymentEvidence {
  status: "succeeded" | "failed" | "pending" | "unknown";
  disposition: "observed" | "ambiguous" | "late_positive";
  operationId: string; eventKey: string; requestFingerprint: string;
  verifiedEvidenceRef: string; externalAttemptRef: string | null;
  occurredAt: string | null; observedAt: string; firstRecordedAt: string;
  amountMinor: number | null; currency: string | null; reason: string | null;
}
/** Payment execution is outside all SQL transactions. */
export type RenewalTransactionUnits =
  | { graph: "native"; prepare: "cycle_order_items_settlement_reservation_attempt"; outcome: "settlement_outcome_schedule_counter_reservation"; recovery: "settlement_cycle_receipt_case_counter" }
  | { graph: "managed"; prepare: "create_cycle_order_then_prepare_attempt"; failure: "record_attempt_then_apply_result_then_open_case"; recovery: "authorize_method_then_schedule" };
export interface RenewalReservationResult {
  reserved: boolean; replayed: boolean; reservationId: string | null;
  status: "held" | "committed" | "consumed" | "released" | "expired" | "refused";
  reason: string | null;
}
export interface RenewalPreparedSettlement {
  contractVersion: "platform.subscription.renewal.v1"; replayed: boolean;
  operationId: string; operationFingerprint: string; cycleId: string;
  orderId: string; settlementIntentId: string; state: "attempt_prepared";
}
export interface RenewalStorePort {
  readonly transactions: RenewalTransactionUnits;
  listDue(limit: number, asOf: string): Promise<RenewalDue[]>;
  buildCycleSnapshots(input: RenewalSchedule): Promise<RenewalFrozenSnapshot>;
  readMandateEvidence(input: RenewalSchedule): Promise<{ authorized: boolean; authorizationRef: string; authorizedAt: string | null }>;
  admitDeliveryAlignment(input: RenewalSchedule & { occurredAt: string }): Promise<RenewalAdmission>;
  claimDue(input: { snapshot: RenewalFrozenSnapshot; workerId: string; leaseSeconds?: number; now: string }): Promise<RenewalReadback>;
  readRenewal(identityKey: string): Promise<RenewalReadback | null>;
  refuseBeforePayment(input: { operationId: string; claimToken: string; reason: string; occurredAt: string }): Promise<RenewalReadback>;
}
export interface RenewalSettlementPort {
  prepareRenewal(input: { operationId: string; claimToken: string; now: string }): Promise<RenewalPreparedSettlement>;
  acknowledgeExternalAttempt(input: { operationId: string; operationFingerprint: string; externalAttemptRef: string; acknowledgedAt: string }): Promise<RenewalReadback>;
  recordTerminalOutcome(input: { operationId: string; eventKey: string; operationFingerprint: string; outcome: "succeeded" | "refused"; externalRef?: string | null; reason?: string | null; occurredAt: string }): Promise<RenewalReadback>;
}
export interface RenewalExecutionRequest extends RenewalIdentity {
  paymentIntentId: string; amountMinor: number; currency: string; mode: string;
  orderRef: string; orderId: string; flow: string; customerRef: string | null;
  paymentMethodRef: string; recurringModel: string | null; clientId: string;
  payer: { email: string | null; name: string | null } | null;
}
export interface RenewalPaymentRail {
  execute(input: RenewalExecutionRequest): Promise<{ status: "succeeded" | "failed" | "requires_action" | "pending" | "unknown"; externalAttemptRef: string | null; failure?: { reason: string; failureClass: string } }>;
  findExternalAttempt(input: { settlementIntentId: string }): Promise<string | null>;
  readOutcome(input: { externalAttemptRef: string; settlementIntentId: string; orderId: string; subscriptionId: string; amountMinor: number; currency: string }): Promise<RenewalPaymentEvidence>;
}
export type RenewalResult =
  | { outcome: "deferred"; subscriptionId: string; scheduledAt: string; reason: string; caseRef?: string }
  | { outcome: "charged" | "requires_action" | "failed" | "skipped"; subscriptionId: string; cycleId: string | null; cycleNumber: number | null; orderId: string | null; paymentIntentId: string | null; attemptStatus: string | null; replayed: boolean; dunningCaseId?: string | null; retryAttempt?: number | null; applyReplayed?: boolean; dunningPropagationFailed?: boolean; reason?: string };
