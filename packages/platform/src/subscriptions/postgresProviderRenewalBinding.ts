import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import type { PaymentFailureClass } from "@openlup/core/payment";
import { renewalRefusal } from "./renewalRefusal.js";
import { createPostgresRetryStore, type NativeRetryPreparation } from "./postgresRetryStore.js";
import { nativeInstant } from "./nativeInstant.js";
import { subscriptionRecord, type NativeRenewalCodec, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import type { RenewalExecutionRequest, RenewalPaymentEvidence, RenewalPaymentRail, RenewalSettlementPort } from "./contracts/renewal.js";
import type { RenewalFailureHandoffPort } from "./contracts/dunning.js";
import type { NativeRetryDriverOptions } from "./nativeRetryDriver.js";
import { renewalSaleScope, attachRenewalPayment, closePaidRenewal, describesRenewal, readRenewalPayment, referenceInUse, RENEWAL_REFERENCE_MAX, reportSecondPayment, type RenewalPaymentRow } from "./renewalPaymentReference.js";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** The subscription owner consumes only these injected payment facts. */
export interface ProviderRenewalResultInput {
  idempotencyKey: string; paymentIntentId: string; paymentEventId: string | null;
  resultStatus: "succeeded" | "failed" | "expired" | "refunded" | "partially_refunded" | "disputed";
  occurredAt: string; failureReason: string | null; failureClass?: PaymentFailureClass | null; failureClassDecidedBy?: string | null;
}
// Structural ingress boundary: delivery and complete receipt pass through unchanged.
type ProviderRenewalWebhookIngest = (input: ProviderRenewalWebhook & {
  provider: string; occurredAt: string;
  paymentIntentId?: string | null; paymentAttemptId?: string | null; amountMinor?: number | null; currency?: string | null;
  eventType: "payment.succeeded" | "payment.failed" | "payment.refunded" | "payment.requires_action" | "payment.disputed"
    | "setup.succeeded" | "setup.failed" | "setup.requires_action";
}) => Promise<{ paymentEventId: string; paymentIntentId: string | null; paymentAttemptId: string | null; occurredAt?: string | null }>;
type ProviderRenewalWebhookControl = {
  ingestPaymentEvent?: ProviderRenewalWebhookIngest;
  applyPaymentResult?(input: ProviderRenewalResultInput): Promise<{ replayed: boolean; kind?: string }>;
};
type ProviderRenewalWebhook = { providerEventId: string; providerPaymentId: string; rawPayload: Record<string, unknown> };
type ProviderRenewalAttempt = { orderId: string; settlementStatus: string; amountMinor: number; currency: string;
  captureReviewRequired?: boolean;
  requestPayload: Record<string, unknown>; responsePayload: Record<string, unknown>;
  paymentAttempt: { id: string; paymentId: string; provider: string; status: string; providerAttemptId: string | null; idempotencyKey?: string } };
export interface ProviderRenewalPaymentPorts {
  provider: string; mode: "live" | "test";
  control: {
    createIntent(input: { idempotencyKey: string; targetKind: "subscription_cycle"; orderId: string; subscriptionId: string;
      subscriptionCycleId: string; amountMinor: number; currency: string; metadata: Record<string, unknown>; channelKey: string; at: string }): Promise<{ id: string }>;
    applyPaymentResult(input: ProviderRenewalResultInput): Promise<{ replayed: boolean; kind?: string }>;
  };
  /** With `ingestPaymentEvent`, a signed event can be stored on the caller's transaction. Without it, a late event keeps its unmatched result. */
  controlFor(executor: SubscriptionQueryExecutor): ProviderRenewalPaymentPorts["control"] & { ingestPaymentEvent?: ProviderRenewalWebhookIngest };
  readAttempt(intentId: string, attemptId?: string | null): Promise<ProviderRenewalAttempt | null>;
  execute(input: { attemptRef: string; intentRef: string; fingerprint: string; providerIdempotencyKey: string;
    money: { amountMinor: number; currency: string }; mode: "live" | "test"; purpose: "renewal-unattended";
    orderRef: string; clientId: string; customerRef?: string; storedMethod: { reference: string; mandate: { recurringModel: string | null } } }): Promise<{
      attempt: { paymentAttemptId: string }; execution: {
        outcome: { kind: "attempt"; status: string } | { kind: "decline"; refusal: { code: PaymentFailureClass } };
        dispatch: { kind: "dispatched"; providerPaymentRef: string } | { kind: "unknown" | "notDispatched" };
        persistence?: { declineReason?: string };
      };
    }>;
  adapter: {
    /** The store's own provider account. Without it, an event that names an account saves no lost reference. */
    readonly accountScope?: Readonly<{ accountRef: string; mode: "test" | "live" }>;
    readbackPort: { readPayment(input: { identity: { provider: string; intentRef: string; attemptRef: string; providerPaymentRef: string };
    expectedMoney: { amountMinor: number; currency: string }; purpose: "recovery"; includeDiagnostic?: true }): Promise<
      { kind: "succeeded" | "failed" | "pending"; observedMoney: { amountMinor: number; currency: string }; providerOccurredAt: string | null; capturedAmountBasis?: "provider_capture_v1"; providerAccountRef?: string; intentRef?: string; unfinished?: true; refusal?: { code: PaymentFailureClass } }
      | { kind: "unknown" | "unsupported" | "absent"; diagnostic?: "identity_mismatch" | "money_mismatch" | "capture_review" }>;
      /** The provider's own list of the payments of one renewal. It alone proves that the provider never took a payment. */
      findPayments?(input: { intentRef: string; customerRef: string }): Promise<{ complete: boolean; providerPaymentRefs: readonly string[] }> };
    /** With both, a second collected payment of a renewal goes back to the customer without a person. */
    createRefund?(request: { providerPaymentRef: string; providerIdempotencyKey: string; money: { amountMinor: number; currency: string }; reason?: string }): Promise<{ kind: "accepted"; status: "pending" | "succeeded" } | { kind: "refused" | "unsupported"; alreadyRefunded?: true }>;
    findRefund?(request: { providerPaymentRef: string; providerIdempotencyKey: string }): Promise<{ kind: "found"; status: "pending" | "succeeded" | "failed" } | { kind: "absent" | "unknown" }> };
  reconciliation: {
    recordEvidence(input: { idempotencyKey: string; provider: string; providerPaymentId: string | null; paymentIntentId: string;
      paymentAttemptId: string; localStatus: string; providerStatus: string; correctionStatus: "observed"; checkedAt: string;
      payload: Record<string, unknown> }): Promise<{ reconciliationId?: string }>;
    applyTerminalResult(input: { idempotencyKey: string; expectedOrderId: string; expectedPaymentIntentId: string;
      expectedPaymentAttemptId: string; expectedPaymentId: string; provider: string; providerPaymentId: string; localStatus: string;
      providerStatus: string; resultStatus: "succeeded" | "failed"; occurredAt: string; failureReason: string | null; checkedAt: string;
      failureClassification?: { failureClass: string; decidedBy: string } | null; payload: Record<string, unknown> }): Promise<unknown>;
  };
}
export interface PostgresProviderRenewalBinding {
  rail: RenewalPaymentRail;
  paymentRails: { resolve(channelKey: string): RenewalPaymentRail | null };
  lifecycle: { failureHandoff: RenewalFailureHandoffPort; settlement: RenewalSettlementPort };
  retryPayments: NativeRetryDriverOptions["payments"];
  composeWebhook<C extends ProviderRenewalWebhookControl>(event: ProviderRenewalWebhook, control: C): Omit<C, "applyPaymentResult"> & { applyPaymentResult: NonNullable<ProviderRenewalWebhookControl["applyPaymentResult"]> };
}

/** Provider selection and existing native lifecycle owners, never another scheduler. */
export function createPostgresProviderRenewalBinding(input: {
  enabled?: boolean;
  channelKey: string;
  executor: SubscriptionQueryExecutor;
  withTransaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
  paymentRail: ProviderRenewalPaymentPorts;
  codec: NativeRenewalCodec;
  settlement(db: SubscriptionQueryExecutor): RenewalSettlementPort;
  truth: { dunningTemplateSlug: string; recoveryUrlPath: string; recoveryTemplateSlug: string };
  /** Exact local-intent lookup; zero matches never proves provider absence. */
  search(input: { localIntentId: string; limit: 2 }): Promise<readonly string[]>;
  now(): string;
}): PostgresProviderRenewalBinding {
  const { executor: db, paymentRail: payments } = input;
  if (!input.channelKey.trim() || input.channelKey === "sandbox") throw new Error("subscription_provider_channel_required");
  const base = input.settlement(db);
  function isNetFixedRow(row: Record<string, unknown> | undefined | null): boolean {
    const snapshot = row?.cycle_snapshot;
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    const pricing = (snapshot as Record<string, unknown>).pricingSnapshot;
    return Boolean(pricing && typeof pricing === "object" && !Array.isArray(pricing)
      && (pricing as Record<string, unknown>).pricingMode === "net_fixed");
  }
  async function operation(intent: string) {
    const row = (await db.query(`SELECT op.*,i.order_id,i.amount_minor,i.currency_code,i.status AS settlement_status,
      o.subscription_cycle_id,s.client_id FROM public.commerce_settlement_intents i
      JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id
      JOIN public.commerce_orders o ON o.id=i.order_id JOIN public.subscriptions s ON s.id=op.subscription_id
      WHERE i.id=$1::uuid`, [intent])).rows[0];
    if (!row) throw new Error("subscription_renewal_prepared_artifacts_missing");
    const frozen = input.codec.decode(subscriptionRecord(row.cycle_snapshot));
    const cycle = frozen.cycle;
    if (cycle.status !== "correlated") throw new Error("subscription_renewal_cycle_correlation_required");
    if (frozen.settlementChannelKey !== input.channelKey) throw new Error("settlement_channel_not_configured");
    return { row, frozen, cycle };
  }
  async function handoff(intent: string, attempt: string, prefetchedFacts?: Record<string, unknown>) {
    let facts = prefetchedFacts;
    if (!facts) {
      const failure = (await db.query(`SELECT r.input FROM public.subscription_retry_receipts r
        JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id
        WHERE o.settlement_intent_id=$1::uuid AND r.kind='failure' AND r.input->>'paymentAttemptId'=$2
        ORDER BY r.id LIMIT 1`, [intent, attempt])).rows[0];
      if (!failure) throw new Error("subscription_dunning_failed_attempt_unattributed");
      facts = subscriptionRecord(failure.input);
    }
    const result = subscriptionRecord((await db.query(`SELECT public.payment_reconciliation_open_dunning_from_failed_result(
      $1,$2::uuid,NULL,$3,$4::timestamptz,$5,$6::uuid,$7,$8) AS response`,
    [`provider-attempt:${attempt}:dunning`, intent, facts.reason, facts.occurredAt, facts.failureClass, attempt,
      input.truth.dunningTemplateSlug, input.truth.recoveryUrlPath])).rows[0]?.response);
    const body = subscriptionRecord(result.subscriptionWebhookDunning);
    return { caseId: body.caseId == null ? null : String(body.caseId), replayed: body.replayed === true };
  }
  const rail: RenewalPaymentRail = {
    async execute(request: RenewalExecutionRequest) {
      if (input.enabled !== true) throw new Error("settlement_channel_not_configured");
      const { row, frozen } = await operation(request.paymentIntentId);
      if (request.orderId !== row.order_id || request.orderRef !== row.order_id || request.clientId !== row.client_id
        || request.cycleIdempotencyKey !== row.identity_key || request.requestFingerprint !== row.operation_fingerprint
        || request.amountMinor !== Number(row.amount_minor) || request.currency !== row.currency_code
        || request.mode !== "subscription" || request.flow !== "off_session") throw new Error("subscription_renewal_provider_request_mismatch");
      const authority = (await db.query(`SELECT public.subscription_method_has_recorded_ref($1::uuid) AS recorded,
        public.subscription_method_chargeable_unattended($1::uuid,now()) AS chargeable,
        public.subscription_method_health_read($1::uuid) AS current,
        public.payment_method_ref_read($2,$3) AS addressed`, [row.subscription_id, payments.provider, request.paymentMethodRef])).rows[0];
      // Original renewals with no recorded ref retain their existing authority.
      // Once any ref exists, validate the addressed ref, not merely a healthy replacement.
      if (authority?.recorded === true) {
        const method = authority.addressed == null ? null : subscriptionRecord(authority.addressed);
        const current = authority.current == null ? null : subscriptionRecord(authority.current);
        if (!method) throw new Error("missing_provider_method_ref");
        if (method.client_id !== row.client_id) throw new Error("payment_method_cross_client");
        if (method.status === "inactive" || method.status === "revoked") throw new Error("payment_method_revoked");
        if (method.status === "pending_verification") throw new Error("payment_method_requires_action");
        if (method.active !== true) throw new Error("missing_provider_method_ref");
        const groupMethod = method.subscription_id === null && typeof method.id === "string"
          && current?.groupMethod === true && current.subscription_id === row.subscription_id;
        if (method.status !== "active" || (method.subscription_id !== row.subscription_id && !groupMethod) || authority.chargeable !== true
          || current?.payment_method_ref_id !== method.id || current?.provider_kind !== payments.provider
          || method.provider_customer_ref !== (request.customerRef ?? null)) throw new Error("payment_method_invalid");
      }
      if (row.state === "refused") {
        const admittedRetry = await db.query(`SELECT o.id FROM public.subscription_retry_obligations o
          JOIN public.subscription_retry_receipts r ON r.obligation_id=o.id AND r.kind='prepare'
            AND r.attempt_sequence=o.attempt_sequence
          JOIN public.subscription_cycles c ON c.id=o.cycle_id AND c.status='payment_pending'
          JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
          JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.status='failed'
          WHERE o.renewal_operation_id=$1 AND o.state='prepared'
            AND r.input->>'idempotencyKey'=$2 AND r.input->>'providerIdempotencyKey'=$3
            AND r.input->>'paymentMethodRef'=$4 AND r.input->>'providerRequestFingerprint'=$5
            AND public.subscription_retry_decision(o.id,$6::timestamptz,$4)->>'reconcileReason'='prepared'`,
        [row.id, request.executionIdempotencyKey, request.externalIdempotencyKey, request.paymentMethodRef, request.requestFingerprint, input.now()]);
        if (admittedRetry.rows.length !== 1) throw new Error("subscription_retry_recovery_not_authorized");
      } else if (row.state !== "attempt_prepared") throw new Error("subscription_renewal_provider_result_required");
      const admitted = await payments.control.createIntent({ idempotencyKey: `${String(row.identity_key)}:provider-intent`,
        targetKind: "subscription_cycle", orderId: request.orderId, subscriptionId: String(row.subscription_id),
        subscriptionCycleId: String(row.subscription_cycle_id), amountMinor: request.amountMinor, currency: request.currency,
        metadata: {}, channelKey: input.channelKey, at: frozen.scheduledAt });
      if (admitted.id !== request.paymentIntentId) throw new Error("subscription_renewal_provider_intent_mismatch");
      const result = await payments.execute({ attemptRef: request.executionIdempotencyKey, intentRef: request.paymentIntentId,
        fingerprint: request.requestFingerprint, providerIdempotencyKey: request.externalIdempotencyKey,
        money: { amountMinor: request.amountMinor, currency: request.currency }, mode: payments.mode, purpose: "renewal-unattended",
        orderRef: request.orderRef, clientId: request.clientId, customerRef: request.customerRef ?? undefined,
        storedMethod: { reference: request.paymentMethodRef, mandate: { recurringModel: request.recurringModel } } }).catch(async (error: unknown) => {
        const other = error instanceof Error && "secondPaymentRef" in error ? error.secondPaymentRef : null;
        // The reply names another payment than the event before it. The next question to the provider tells which one it is.
        if (other) await reportSecondPayment(db, { subscriptionId: String(row.subscription_id), operationId: String(row.id) },
          { provider: payments.provider, reference: String(other), at: input.now() });
        throw error;
      });
      const { execution, attempt } = result;
      const remote = execution.dispatch.kind === "dispatched" ? execution.dispatch.providerPaymentRef : null;
      // A nullable remote decline handle stays nullable. The native attempt UUID
      // supplies local correlation, never authority to execute that remote object.
      if (row.state === "attempt_prepared") await base.acknowledgeExternalAttempt({ operationId: String(row.id), operationFingerprint: String(row.operation_fingerprint),
        externalAttemptRef: remote ?? attempt.paymentAttemptId, acknowledgedAt: input.now() });
      if (execution.dispatch.kind === "unknown" && execution.outcome.kind === "decline"
        && !(execution.persistence && "responsePayload" in execution.persistence
          && subscriptionRecord(execution.persistence.responsePayload).providerDeclined === true)) {
        return { status: "unknown", externalAttemptRef: remote };
      }
      const failure: { reason: string; failureClass: PaymentFailureClass } | null = execution.outcome.kind === "decline"
        ? { reason: execution.persistence?.declineReason ?? "provider_declined", failureClass: renewalRefusal(execution.outcome.refusal)?.code ?? "indeterminate" }
        : execution.outcome.status === "requires_action" ? { reason: "off_session_sca_required", failureClass: "sca_required" } : null;
      if (failure) {
        const result: ProviderRenewalResultInput = { idempotencyKey: `${request.executionIdempotencyKey}:result`,
          paymentIntentId: request.paymentIntentId, paymentEventId: null, resultStatus: "failed", occurredAt: input.now(),
          failureReason: failure.reason, failureClass: failure.failureClass, failureClassDecidedBy: "execution" };
        if (isNetFixedRow(row) && await renewalSaleScope(db, request.paymentIntentId, payments)) {
          if (!await applyEnrolledFailure(request.paymentIntentId, attempt.paymentAttemptId, request.executionIdempotencyKey,
            async (_, control) => { await control.applyPaymentResult(result); })) return { status: "unknown", externalAttemptRef: remote };
        } else await payments.control.applyPaymentResult(result);
        if (frozen.pricingSnapshot.pricingMode !== "net_fixed") {
          await handoff(request.paymentIntentId, attempt.paymentAttemptId);
        }
      }
      return { status: failure ? "failed" : "pending", externalAttemptRef: remote, ...(failure ? { failure } : {}) };
    },
    async findExternalAttempt({ settlementIntentId }) {
      if (input.enabled !== true) return null;
      await operation(settlementIntentId);
      const attempt = await payments.readAttempt(settlementIntentId);
      if (!attempt) return null;
      if (attempt.paymentAttempt.provider !== payments.provider) throw new Error("subscription_renewal_provider_attempt_conflict");
      if (attempt.paymentAttempt.providerAttemptId) return attempt.paymentAttempt.providerAttemptId;
      const found = await input.search({ localIntentId: settlementIntentId, limit: 2 });
      if (found.length > 1) throw new Error("subscription_renewal_provider_attempt_conflict");
      return found[0] ?? null;
    },
    async readOutcome(request) {
      const { row } = await operation(request.settlementIntentId);
      if (row.order_id !== request.orderId || row.subscription_id !== request.subscriptionId
        || Number(row.amount_minor) !== request.amountMinor || row.currency_code !== request.currency) {
        throw new Error("subscription_renewal_provider_readback_mismatch");
      }
      return observe(request.settlementIntentId, request.externalAttemptRef, false, { operationRow: row });
    },
  };
  // A null event addresses the active attempt. Never let a delayed
  // result for an earlier execution fail its successor.
  async function applyEnrolledFailure(intent: string, attemptId: string, key: string | undefined,
    work: (tx: SubscriptionQueryExecutor, control: ProviderRenewalPaymentPorts["control"]) => Promise<void>,
    expected?: ProviderRenewalAttempt, prepared?: NativeRetryPreparation) {
    if (!key) return false;
    return input.withTransaction(async tx => {
      await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intent]);
      const current = (await tx.query(`SELECT active#>>'{paymentAttempt,id}'=$2
        AND active#>>'{paymentAttempt,idempotencyKey}'=$3 AND active#>>'{paymentAttempt,provider}'=$4
        AND active->>'captureReviewRequired'='false' AND active->>'observedSuccess'='false'
        AND active->>'settlementStatus'<>'settled'
        AND ($5::jsonb IS NULL OR active @> $5)
        AND ($6::uuid IS NULL OR EXISTS (SELECT FROM public.subscription_retry_obligations o
          WHERE o.id=$6 AND o.settlement_intent_id=$1 AND o.attempt_sequence=$7 AND o.state='prepared')) AS exact
        FROM public.payment_provider_attempt_read($1::uuid,NULL::uuid) active`,
      [intent, attemptId, key, payments.provider, expected ? { paymentAttempt: {
        paymentId: expected.paymentAttempt.paymentId, status: expected.paymentAttempt.status,
        providerAttemptId: expected.paymentAttempt.providerAttemptId }, requestPayload: expected.requestPayload } : null,
        prepared?.obligationId ?? null, prepared?.attemptSequence ?? null])).rows[0];
      if (current?.exact !== true) return false;
      await work(tx, payments.controlFor(tx));
      return true;
    });
  }
  async function applyRequiresActionAttempt(
    orderId: string,
    intentId: string,
    operationId: string,
    attemptId: string,
    executionKey: string,
    netFixed: boolean,
    prepared?: NativeRetryPreparation,
    enrolled?: ProviderRenewalAttempt,
  ) {
    async function apply(executor: SubscriptionQueryExecutor, control: ProviderRenewalPaymentPorts["control"]) {
      const history = subscriptionRecord((await executor.query(
        "SELECT public.commerce_checkout_payment_guidance_snapshot($1::uuid,$2::uuid,NULL::uuid) AS response",
        [orderId, intentId],
      )).rows[0]?.response);
      const attempts = history.attempts as { id: string; createdAt: string }[] | undefined;
      const createdAt = attempts?.find(value => value.id === attemptId)?.createdAt;
      await control.applyPaymentResult({
        idempotencyKey: `${executionKey}:result`,
        paymentIntentId: intentId,
        paymentEventId: null,
        resultStatus: "failed",
        occurredAt: createdAt ? nativeInstant(createdAt) : input.now(),
        failureReason: "off_session_sca_required",
        failureClass: "sca_required",
        failureClassDecidedBy: "execution",
      });
    }
    if (enrolled) return applyEnrolledFailure(intentId, attemptId, executionKey, apply, enrolled, prepared);
    if (prepared) {
      // A null event uses the current payment attempt. Pin it again while
      // holding the same aggregate lock that guards provider state changes.
      const applied = await input.withTransaction(async executor => {
        await executor.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intentId]);
        const exact = (await executor.query(`SELECT
          active#>>'{paymentAttempt,id}'=$2::text AND active#>>'{paymentAttempt,status}'='requires_action'
          AND active#>>'{paymentAttempt,idempotencyKey}'=$3::text
          AND active#>>'{requestPayload,providerIdempotencyKey}'=$4::text
          AND active#>>'{requestPayload,providerRequestFingerprint}'=$5::text
          AND EXISTS (SELECT 1 FROM public.subscription_retry_obligations o
            WHERE o.id=$6::uuid AND o.attempt_sequence=$7::integer AND o.state='prepared') AS exact
          FROM public.payment_provider_attempt_read($1::uuid,NULL::uuid) active`,
        [intentId, attemptId, prepared.request.idempotencyKey, prepared.request.providerIdempotencyKey,
          prepared.request.providerRequestFingerprint, prepared.obligationId, prepared.attemptSequence])).rows[0];
        if (exact?.exact !== true) return false;
        await apply(executor, payments.controlFor(executor));
        return true;
      });
      if (!applied) return false;
    } else await apply(db, payments.control);
    if (!netFixed) {
      const obligation = await createPostgresRetryStore(db).read(operationId);
      if ((obligation?.retryAttempt ?? 1) >= 1) await handoff(intentId, attemptId);
    }
    return true;
  }
  async function observe(
    intent: string,
    remote: string | null,
    retry: boolean,
    prefetched?: {
      operationRow?: Record<string, unknown>;
      attempt?: ProviderRenewalAttempt | null;
      pinned?: { id: string | null; prepared: NativeRetryPreparation };
    },
  ): ReturnType<NativeRetryDriverOptions["payments"]["readOutcome"]> {
    const row = prefetched?.operationRow ?? (await operation(intent)).row;
    const netFixed = isNetFixedRow(row);
    const attempt = prefetched && "attempt" in prefetched ? prefetched.attempt : await payments.readAttempt(intent);
    const checkedAt = nativeInstant(input.now());
    const empty: RenewalPaymentEvidence = { operationId: String(row.id), requestFingerprint: String(row.operation_fingerprint),
      status: "unknown", disposition: "ambiguous", eventKey: "", verifiedEvidenceRef: "", externalAttemptRef: remote,
      occurredAt: null, observedAt: checkedAt, firstRecordedAt: checkedAt, amountMinor: null, currency: null, reason: null };
    const pinned = prefetched?.pinned;
    if (pinned && (!pinned.id || attempt?.paymentAttempt.id !== pinned.id)) {
      return { ...empty, externalAttemptRef: null, reason: "prepared_attempt_mismatch" };
    }
    if (!attempt || attempt.paymentAttempt.provider !== payments.provider) throw new Error("payment_control_result_active_attempt_not_found");
    const a = attempt.paymentAttempt;
    if (attempt.captureReviewRequired) return { ...empty, reason: "provider_capture_manual_review" };
    const sale = netFixed && a.status !== "failed" && await renewalSaleScope(db, intent, payments);
    if (a.status === "requires_action") {
      if (remote && a.providerAttemptId && a.providerAttemptId !== remote) throw new Error("subscription_renewal_provider_attempt_conflict");
      const executionKey = a.idempotencyKey, providerKey = attempt.requestPayload.providerIdempotencyKey;
      const fingerprint = attempt.requestPayload.providerRequestFingerprint;
      if (!executionKey || typeof providerKey !== "string" || typeof fingerprint !== "string") throw new Error("payment_provider_attempt_readback_invalid");
      const method = attempt.requestPayload.storedMethod;
      if (method && typeof method === "object") subscriptionRecord(method);
      const applied = await applyRequiresActionAttempt(String(row.order_id), intent, String(row.id), a.id, executionKey, netFixed, pinned?.prepared, sale ? attempt : undefined);
      if (!applied) return { ...empty, externalAttemptRef: null, reason: "prepared_attempt_mismatch" };
      return observe(intent, remote, retry, { operationRow: row, ...(pinned ? { pinned } : {}) });
    }
    if (a.status === "failed") {
      const receipt = (await db.query(`SELECT r.receipt_key,r.input FROM public.subscription_retry_receipts r
        JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id WHERE o.renewal_operation_id=$1::uuid
        AND r.kind='failure' AND r.input->>'paymentAttemptId'=$2 ORDER BY r.id LIMIT 1`, [row.id, a.id])).rows[0];
      if (!receipt) return empty;
      const facts = subscriptionRecord(receipt.input);
      if (!netFixed) await handoff(intent, a.id, facts);
      return { ...empty, status: "failed", disposition: "observed", eventKey: String(receipt.receipt_key),
        verifiedEvidenceRef: String(facts.evidenceKey), externalAttemptRef: facts.externalRef == null ? null : String(facts.externalRef),
        occurredAt: String(facts.occurredAt), firstRecordedAt: String(facts.firstRecordedAt), reason: String(facts.reason),
        amountMinor: attempt.amountMinor, currency: attempt.currency };
    }
    if (!remote || !a.providerAttemptId) return empty;
    if (a.providerAttemptId !== remote) throw new Error("subscription_renewal_provider_attempt_conflict");
    const identity = { provider: payments.provider, intentRef: intent, attemptRef: a.id, providerPaymentRef: remote };
    const pending = async () => {
      const key = `provider-read:${a.id}:${createHash("sha256").update(JSON.stringify({ checkedAt, identity, final: false })).digest("hex")}`;
      const recorded = await payments.reconciliation.recordEvidence({ idempotencyKey: key, provider: payments.provider,
        providerPaymentId: remote, paymentIntentId: intent, paymentAttemptId: a.id, localStatus: a.status,
        providerStatus: "pending", correctionStatus: "observed", checkedAt, payload: { final: false } });
      if (!recorded.reconciliationId) throw new Error("payment_reconciliation_evidence_readback_invalid");
      return { ...empty, status: "pending" as const, verifiedEvidenceRef: recorded.reconciliationId, eventKey: key };
    };
    if (sale && (!sale.matches || input.channelKey !== payments.provider || sale.scope.currency !== attempt.currency
      || attempt.requestPayload.mode !== "test" || !isDeepStrictEqual(attempt.requestPayload.paymentScope, sale.scope)
      || !isDeepStrictEqual(attempt.requestPayload.providerAccount, payments.adapter.accountScope))) return pending();
    const observed = await payments.adapter.readbackPort.readPayment({ identity,
      expectedMoney: { amountMinor: attempt.amountMinor, currency: attempt.currency }, purpose: "recovery", includeDiagnostic: true })
      .catch((error: unknown) => { if (!sale) throw error; return { kind: "unknown" as const, diagnostic: undefined }; });
    if (sale && (!("observedMoney" in observed) || observed.unfinished || observed.kind === "pending"
      || observed.observedMoney.amountMinor !== attempt.amountMinor || observed.observedMoney.currency !== attempt.currency
      || (observed.intentRef !== undefined && observed.intentRef !== intent)
      || (observed.providerAccountRef !== undefined && observed.providerAccountRef !== sale.scope.accountRef)
      || ("identity" in observed && !isDeepStrictEqual(observed.identity, identity)))) return pending();
    if (!["succeeded", "failed", "pending"].includes(observed.kind) || !("observedMoney" in observed)) {
      const issue = observed.kind === "unknown" ? observed.diagnostic : undefined;
      if (issue === "capture_review") return { ...empty, reason: "provider_capture_manual_review" };
      if (issue === "money_mismatch") return { ...empty, reason: "provider_money_mismatch" };
      if (issue === "identity_mismatch") return { ...empty, reason: "prepared_attempt_mismatch" };
      return empty;
    }
    if (observed.observedMoney.amountMinor !== attempt.amountMinor || observed.observedMoney.currency !== attempt.currency) throw new Error("subscription_renewal_provider_money_mismatch");
    // A provider time remains nullable. Neither the clock nor checkedAt repairs it.
    const occurredAt = observed.providerOccurredAt ? nativeInstant(observed.providerOccurredAt) : null;
    // Keep historical readback keys unchanged for ordinary renewals.
    const refusal = observed.kind === "failed" && "refusal" in observed ? renewalRefusal(observed.refusal) : undefined;
    const historicalPayload = { observedMoney: observed.observedMoney, providerOccurredAt: occurredAt,
      ...(refusal ? { refusal } : {}), ...(sale && observed.kind === "failed" ? { final: true } : {}) };
    const key = `provider-read:${a.id}:${createHash("sha256").update(JSON.stringify({ checkedAt, ...historicalPayload, status: observed.kind })).digest("hex")}`;
    const payload = { ...historicalPayload, ...(observed.kind === "succeeded" && observed.capturedAmountBasis
      ? { capturedAmountBasis: observed.capturedAmountBasis,
          ...(observed.providerAccountRef ? { providerAccountRef: observed.providerAccountRef } : {}) } : {}) };
    const recorded = await payments.reconciliation.recordEvidence({ idempotencyKey: key, provider: payments.provider,
      providerPaymentId: remote, paymentIntentId: intent, paymentAttemptId: a.id, localStatus: a.status,
      providerStatus: observed.kind, correctionStatus: "observed", checkedAt, payload: historicalPayload });
    if (!recorded.reconciliationId) throw new Error("payment_reconciliation_evidence_readback_invalid");
    if (!occurredAt) return { ...empty, status: observed.kind, verifiedEvidenceRef: recorded.reconciliationId,
      eventKey: key, amountMinor: observed.observedMoney.amountMinor, currency: observed.observedMoney.currency };
    if (observed.kind === "succeeded" && observed.capturedAmountBasis !== "provider_capture_v1") return empty;
    if (observed.kind !== "pending") {
      if (netFixed && observed.kind === "failed") {
        // net_fixed renewals must never open dunning cases; apply terminal refusal directly via control without webhook dunning handoff.
        const result: ProviderRenewalResultInput = {
          idempotencyKey: `${key}:apply`,
          paymentIntentId: intent,
          paymentEventId: null,
          resultStatus: "failed",
          occurredAt,
          failureReason: "provider_failed",
          failureClass: refusal?.code ?? "indeterminate",
          failureClassDecidedBy: "reconciliation",
        };
        if (sale) {
          const applied = await applyEnrolledFailure(intent, a.id, a.idempotencyKey,
            async (_, control) => { await control.applyPaymentResult(result); }, attempt, pinned?.prepared);
          if (!applied) return empty;
        } else await payments.control.applyPaymentResult(result);
      } else {
        await payments.reconciliation.applyTerminalResult({
          idempotencyKey: `${key}:apply`, expectedOrderId: String(row.order_id), expectedPaymentIntentId: intent,
          expectedPaymentAttemptId: a.id, expectedPaymentId: a.paymentId, provider: payments.provider, providerPaymentId: remote,
          localStatus: a.status, providerStatus: observed.kind, resultStatus: observed.kind, occurredAt,
          ...(refusal ? { failureClassification: { failureClass: refusal.code, decidedBy: "reconciliation" } } : {}),
          failureReason: observed.kind === "failed" ? "provider_failed" : null, checkedAt, payload,
        });
      }
      if (observed.kind === "succeeded") {
        const current = await payments.readAttempt(intent);
        if (current?.captureReviewRequired) return { ...empty, reason: "provider_capture_manual_review" };
        if (current?.settlementStatus !== "settled") return empty;
      }
    }
    if (retry && observed.kind === "failed") return observe(intent, remote, true, { operationRow: row, ...(pinned ? { pinned } : {}) });
    return { ...empty, status: observed.kind, disposition: "observed", eventKey: `${key}:recovery`,
      verifiedEvidenceRef: recorded.reconciliationId, occurredAt, amountMinor: observed.observedMoney.amountMinor,
      currency: observed.observedMoney.currency, reason: observed.kind === "failed" ? "provider_failed" : null };
  }
  const lifecycle: { failureHandoff: RenewalFailureHandoffPort; settlement: RenewalSettlementPort } = {
    failureHandoff: { async handoffFailure(request) {
      const a = await payments.readAttempt(request.paymentIntentId);
      if (!a) throw new Error("payment_control_result_active_attempt_not_found");
      const correlated = await operation(request.paymentIntentId);
      if (correlated.frozen.pricingSnapshot.pricingMode === "net_fixed") {
        return { caseId: null, replayed: false };
      }
      return handoff(request.paymentIntentId, a.paymentAttempt.id);
    } },
    settlement: { prepareRenewal: base.prepareRenewal,
      async acknowledgeExternalAttempt(request) {
        const row = (await db.query("SELECT * FROM public.subscription_renewal_operations WHERE id=$1::uuid", [request.operationId])).rows[0];
        // The payment owner may already have terminalized the operation. Only
        // the exact previously committed ACK can be projected as a replay.
        if (row && ["refused", "succeeded"].includes(String(row.state))
          && row.operation_fingerprint === request.operationFingerprint && row.external_attempt_ref === request.externalAttemptRef.trim()) {
          return input.codec.readback(subscriptionRecord((await db.query("SELECT public.subscription_read_renewal($1) AS response", [row.identity_key])).rows[0]?.response));
        }
        return base.acknowledgeExternalAttempt(request);
      },
      async recordTerminalOutcome(request) {
        const intent = (await db.query("SELECT id FROM public.commerce_settlement_intents WHERE renewal_operation_id=$1::uuid", [request.operationId])).rows[0];
        const attempt = intent && await payments.readAttempt(String(intent.id));
        if (!attempt) return base.recordTerminalOutcome(request);
        const correlated = await operation(String(intent.id));
        if (request.operationFingerprint !== correlated.row.operation_fingerprint) throw new Error("commerce_renewal_outcome_fingerprint_conflict");
        if ((request.outcome === "succeeded" && attempt.settlementStatus !== "settled")
          || (request.outcome === "refused" && attempt.paymentAttempt.status !== "failed")) throw new Error("subscription_renewal_provider_result_required");
        if (request.outcome === "succeeded") {
          const truth = (await db.query(`SELECT ingest_idempotency_key,occurred_at::text AS occurred_at FROM public.payment_truth_events
            WHERE settlement_intent_id=$1::uuid AND outcome='captured' AND state='settled'
            AND source_evidence->>'attemptRef'=$2 ORDER BY created_at,id LIMIT 1`, [intent.id, attempt.paymentAttempt.id])).rows[0];
          if (!truth) throw new Error("subscription_renewal_provider_result_required");
          // Reuse the payment owner's settlement key; only the native cycle,
          // stock and counter bookkeeping remains. No second money transition.
          return base.recordTerminalOutcome({ ...request, eventKey: String(truth.ingest_idempotency_key), occurredAt: String(truth.occurred_at) });
        }
        if (correlated.row.state !== "refused") {
          return base.recordTerminalOutcome(request);
        }
        return input.codec.readback(subscriptionRecord((await db.query("SELECT public.subscription_read_renewal($1) AS response",
          [correlated.row.identity_key])).rows[0]?.response));
      } },
  };
  const retryPayments: NativeRetryDriverOptions["payments"] = {
    execute: rail.execute,
    async readOutcome(prepared) {
      const intent = prepared.settlementIntentId, { request } = prepared;
      const a = await payments.readAttempt(intent);
      if (!a || a.paymentAttempt.provider !== payments.provider) throw new Error("payment_control_result_active_attempt_not_found");
      const matches = a.paymentAttempt.idempotencyKey === request.idempotencyKey
        && a.requestPayload.providerIdempotencyKey === request.providerIdempotencyKey
        && a.requestPayload.providerRequestFingerprint === request.providerRequestFingerprint
        && a.orderId === request.orderRef && a.amountMinor === request.amountMinor && a.currency === request.currency;
      // A fresh synchronous decline has already transitioned to waiting, and a signed
      // event can have recovered this generation before the reply. Both still return
      // the exact recorded outcome for this generation.
      const current = matches && (await db.query(`SELECT id FROM public.subscription_retry_obligations
        WHERE id=$1::uuid AND settlement_intent_id=$2::uuid AND attempt_sequence=$3::integer
          AND (state='prepared' OR ($4::boolean AND state='waiting') OR ($5::boolean AND state='recovered'))`,
      [prepared.obligationId, intent, prepared.attemptSequence, !prepared.replayed && a.paymentAttempt.status === "failed",
        !prepared.replayed && a.paymentAttempt.status === "succeeded"])).rows.length === 1;
      return observe(intent, current ? a.paymentAttempt.providerAttemptId : null, true,
        { attempt: a, pinned: { id: current ? a.paymentAttempt.id : null, prepared } });
    },
  };
  /** Applies one success and closes its renewal on the caller's transaction. */
  async function applySuccess(tx: SubscriptionQueryExecutor, request: ProviderRenewalResultInput, reference: string): Promise<{ replayed: boolean; kind?: string }> {
    // The payment owner locks the aggregate and projects retry recovery and
    // provider state from the same durable capture in this transaction.
    const applied = await payments.controlFor(tx).applyPaymentResult(request);
    if (applied.kind === "ignored_success_requiring_review") return { replayed: applied.replayed, kind: applied.kind };
    await closePaidRenewal(tx, request.paymentIntentId, reference, outcome => input.settlement(tx).recordTerminalOutcome(outcome));
    return { replayed: applied.replayed };
  }
  /**
   * The signed success of a renewal payment. A run can end too early, so the event can name a payment that is not saved yet, also
   * while the renewal already counts as refused or a retry of it is open. The event names the store's payment intent. One transaction
   * then saves its reference, admits it and applies it, or leaves nothing. A fault throws, and the provider sends the event again.
   * Null: the event passes unchanged. A collected payment that the store does not know is kept, and the renewal job decides about it.
   */
  async function ingestLateEvent(event: Parameters<ProviderRenewalWebhookIngest>[0]): Promise<Awaited<ReturnType<ProviderRenewalWebhookIngest>> | null> {
    const intent = event.paymentIntentId, reference = event.providerPaymentId, attempt = event.paymentAttemptId ?? "", { adapter } = payments;
    // A rail without this member keeps its earlier behaviour, so nothing new is read for it.
    if (event.eventType !== "payment.succeeded" || !intent || event.provider !== payments.provider || !reference?.trim()
      || [...reference].length > RENEWAL_REFERENCE_MAX || !payments.controlFor(db).ingestPaymentEvent) return null;
    // An event without an account is signed for this store's own endpoint.
    const { capturedAmountBasis, amountMinor, currency, rawPayload: { providerAccountRef } } = event as typeof event & { capturedAmountBasis?: "provider_capture_v1"; rawPayload: { providerAccountRef?: string } };
    const answer = { kind: "succeeded" as const, observedMoney: { amountMinor: amountMinor!, currency: currency! }, providerOccurredAt: event.occurredAt, capturedAmountBasis, providerAccountRef };
    const late = (row: RenewalPaymentRow | null) => row?.provider === payments.provider && describesRenewal(payments, row, answer, true) ? row : null;
    // Beside a saved reference, the payment owner books that payment.
    const open = (row: RenewalPaymentRow | null) => row?.payable && row.intentStatus !== "settled"
      && (row.attemptRef ? row.attemptRef === reference && !row.operationRef : !UUID.test(attempt) || attempt.toLowerCase() === row.attemptId) ? row : null;
    const found = late(await readRenewalPayment(db, { intentId: intent }));
    if (!found) return null;
    const unusable = new Error("The database cannot use this event");
    if (open(found)) try {
      return await input.withTransaction(async tx => {
        const control = payments.controlFor(tx);
        // The lock of a live run's finalize call, so that run and this event cannot both write.
        await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intent]);
        const row = open(late(await readRenewalPayment(tx, { intentId: intent })));
        if (!row) throw unusable;
        const paymentAttemptId = await attachRenewalPayment(tx, row, { provider: payments.provider, reference, account: adapter.accountScope,
          at: nativeInstant(input.now()), acknowledge: ack => input.settlement(tx).acknowledgeExternalAttempt(ack) });
        const ingested = await control.ingestPaymentEvent!({ ...event, paymentAttemptId });
        // An earlier release stored this event without an attempt, or the provider gave no time. It can give no result.
        if (ingested.paymentAttemptId !== paymentAttemptId || !ingested.occurredAt) throw unusable;
        // The key of the ingress. Its own call after this transaction repeats this result.
        await applySuccess(tx, { idempotencyKey: `provider-webhook:${event.provider}:${event.providerEventId}:apply`,
          paymentIntentId: intent, paymentEventId: ingested.paymentEventId, resultStatus: "succeeded",
          occurredAt: ingested.occurredAt, failureReason: null }, reference);
        return ingested;
      });
    } catch (error) {
      if (error !== unusable && !referenceInUse(error)) throw error;
    }
    // A run that still lives can save this reference after the first read, so only the row of now can show another payment.
    const current = (await readRenewalPayment(db, { intentId: intent }))!;
    const saved = current.attempts.find(({ id }) => id === current.attemptId)?.names ?? [];
    if (!saved.includes(reference) || (!current.payable && current.intentStatus !== "settled")) await reportSecondPayment(db, current, { provider: payments.provider, reference, at: nativeInstant(input.now()) });
    return null;
  }
  function composeWebhook<C extends ProviderRenewalWebhookControl>(event: ProviderRenewalWebhook, control: C): Omit<C, "applyPaymentResult"> & { applyPaymentResult: NonNullable<ProviderRenewalWebhookControl["applyPaymentResult"]> } {
    let ingested: Awaited<ReturnType<ProviderRenewalWebhookIngest>> | undefined;
    return { ...control, ...(control.ingestPaymentEvent ? { async ingestPaymentEvent(delivery: Parameters<ProviderRenewalWebhookIngest>[0]) {
      ingested = await ingestLateEvent(delivery) ?? await control.ingestPaymentEvent!(delivery);
      return ingested;
    } } : {}), async applyPaymentResult(request) {
      const op = (await db.query(`SELECT op.*,i.order_id,i.status<>'settled' AND (i.status='cancelled' OR o.status IN ('cancelled','expired')) AS ended
        FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.id=i.order_id
        JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE i.id=$1::uuid`, [request.paymentIntentId])).rows[0];
      if (op && request.resultStatus === "failed" && ingested?.paymentEventId === request.paymentEventId
        && ingested?.paymentIntentId === request.paymentIntentId && ingested.paymentAttemptId) {
        const accepted = event.rawPayload.openlupEvidence;
        if (accepted && typeof accepted === "object" && "refusal" in accepted) {
          const refusal = renewalRefusal(accepted.refusal);
          if (refusal) request = { ...request, failureClass: refusal.code, failureClassDecidedBy: "webhook" };
        }
      }
      if (op && isNetFixedRow(op) && request.resultStatus === "failed") {
        // Suffixing the apply key preserves webhook idempotency and failure truth while preventing SQL webhook dunning handoff for net_fixed renewals.
        return control.applyPaymentResult!({ ...request, idempotencyKey: `${request.idempotencyKey}:no-dunning` });
      }
      // The payment of a renewal that ended unpaid goes back. The order has no success that its refund could change.
      if (op?.ended && ["refunded", "partially_refunded", "disputed"].includes(request.resultStatus)) return { replayed: false, kind: "ignored_failure_protected_state" };
      if (request.resultStatus !== "succeeded" || !op) return control.applyPaymentResult!(request);
      if (!ingested || ingested.paymentEventId !== request.paymentEventId || ingested.paymentIntentId !== request.paymentIntentId) {
        throw new Error("payment_event_receipt_unavailable");
      }
      if (ingested.paymentAttemptId === null) return control.applyPaymentResult!(request);
      const active = await payments.readAttempt(request.paymentIntentId);
      if (ingested.paymentAttemptId !== active?.paymentAttempt.id) return control.applyPaymentResult!(request);
      return input.withTransaction(tx => applySuccess(tx, request, event.providerPaymentId));
    } };
  }
  return { rail, paymentRails: { resolve: (channel: string) => input.enabled === true && channel === input.channelKey ? rail : null }, lifecycle, retryPayments, composeWebhook };
}
