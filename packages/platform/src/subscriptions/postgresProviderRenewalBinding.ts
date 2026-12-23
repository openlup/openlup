import { createHash } from "node:crypto";
import type { PaymentFailureClass } from "@openlup/core/payment";
import { createPostgresRetryStore, type NativeRetryPreparation } from "./postgresRetryStore.js";
import { nativeInstant } from "./nativeInstant.js";
import { subscriptionRecord, type NativeRenewalCodec, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import type { RenewalExecutionRequest, RenewalPaymentEvidence, RenewalPaymentRail, RenewalSettlementPort } from "./contracts/renewal.js";
import type { RenewalFailureHandoffPort } from "./contracts/dunning.js";
import type { NativeRetryDriverOptions } from "./nativeRetryDriver.js";
import { readAndApplyProviderOutcome } from "./paymentOutcomes.js";
import { readRenewalPayment, referenceInUse, refuseRenewalReference, saveRenewalReference, type RenewalPaymentRow, type RenewalReferenceRefusal } from "./renewalPaymentReference.js";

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
}) => Promise<{ paymentEventId: string; paymentIntentId: string | null; paymentAttemptId: string | null; occurredAt?: string }>;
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
  controlFor(executor: SubscriptionQueryExecutor): ProviderRenewalPaymentPorts["control"];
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
  adapter: { readbackPort: { readPayment(input: { identity: { provider: string; intentRef: string; attemptRef: string; providerPaymentRef: string };
    expectedMoney: { amountMinor: number; currency: string }; purpose: "recovery"; includeDiagnostic?: true }): Promise<
      { kind: "succeeded" | "failed" | "pending"; observedMoney: { amountMinor: number; currency: string }; providerOccurredAt: string | null; capturedAmountBasis?: "provider_capture_v1"; providerAccountRef?: string; providerChargedAt?: string }
      | { kind: "unknown" | "unsupported" | "absent"; diagnostic?: "identity_mismatch" | "money_mismatch" | "capture_review" }> } };
  reconciliation: {
    recordEvidence(input: { idempotencyKey: string; provider: string; providerPaymentId: string | null; paymentIntentId: string;
      paymentAttemptId: string; localStatus: string; providerStatus: string; correctionStatus: "observed"; checkedAt: string;
      payload: Record<string, unknown> }): Promise<{ reconciliationId?: string }>;
    applyTerminalResult(input: { idempotencyKey: string; expectedOrderId: string; expectedPaymentIntentId: string;
      expectedPaymentAttemptId: string; expectedPaymentId: string; provider: string; providerPaymentId: string; localStatus: string;
      providerStatus: string; resultStatus: "succeeded" | "failed"; occurredAt: string; failureReason: string | null; checkedAt: string;
      payload: Record<string, unknown> }): Promise<unknown>;
  };
}
export type ProviderRenewalRecordRefusal = RenewalReferenceRefusal | "input_invalid" | "readback_unsupported" | "provider_payment_absent"
  | "provider_payment_mismatch" | "provider_money_mismatch" | "provider_capture_review" | "provider_result_unknown";
export type ProviderRenewalRecordResult =
  /** `pending` keeps the reference. The provider's event or a later run gives the result. */
  | { kind: "recorded"; result: "succeeded" | "failed" | "pending"; replayed: boolean }
  | { kind: "refused"; reason: ProviderRenewalRecordRefusal };
export interface PostgresProviderRenewalBinding {
  rail: RenewalPaymentRail;
  paymentRails: { resolve(channelKey: string): RenewalPaymentRail | null };
  lifecycle: { failureHandoff: RenewalFailureHandoffPort; settlement: RenewalSettlementPort };
  retryPayments: NativeRetryDriverOptions["payments"];
  composeWebhook<C extends ProviderRenewalWebhookControl>(event: ProviderRenewalWebhook, control: C): Omit<C, "applyPaymentResult"> & { applyPaymentResult: NonNullable<ProviderRenewalWebhookControl["applyPaymentResult"]> };
  /**
   * Saves a payment that a person found at the provider on the renewal whose run lost its reference. The provider's
   * readback gives the result, never the caller. It starts no charge. The reference and the audit entry commit together.
   */
  recordProviderPayment(input: { operationId: string; providerPaymentRef: string; operator: string; reason: string }): Promise<ProviderRenewalRecordResult>;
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
      const admitted = await payments.control.createIntent({ idempotencyKey: `${String(row.identity_key)}:provider-intent`,
        targetKind: "subscription_cycle", orderId: request.orderId, subscriptionId: String(row.subscription_id),
        subscriptionCycleId: String(row.subscription_cycle_id), amountMinor: request.amountMinor, currency: request.currency,
        metadata: {}, channelKey: input.channelKey, at: frozen.scheduledAt });
      if (admitted.id !== request.paymentIntentId) throw new Error("subscription_renewal_provider_intent_mismatch");
      const result = await payments.execute({ attemptRef: request.executionIdempotencyKey, intentRef: request.paymentIntentId,
        fingerprint: request.requestFingerprint, providerIdempotencyKey: request.externalIdempotencyKey,
        money: { amountMinor: request.amountMinor, currency: request.currency }, mode: payments.mode, purpose: "renewal-unattended",
        orderRef: request.orderRef, clientId: request.clientId, customerRef: request.customerRef ?? undefined,
        storedMethod: { reference: request.paymentMethodRef, mandate: { recurringModel: request.recurringModel } } });
      const { execution, attempt } = result;
      const remote = execution.dispatch.kind === "dispatched" ? execution.dispatch.providerPaymentRef : null;
      // A nullable remote decline handle stays nullable. The native attempt UUID
      // supplies local correlation, never authority to execute that remote object.
      if (row.state === "attempt_prepared") await base.acknowledgeExternalAttempt({ operationId: String(row.id), operationFingerprint: String(row.operation_fingerprint),
        externalAttemptRef: remote ?? attempt.paymentAttemptId, acknowledgedAt: input.now() });
      const failure: { reason: string; failureClass: PaymentFailureClass } | null = execution.outcome.kind === "decline"
        ? { reason: execution.persistence?.declineReason ?? "provider_declined", failureClass: execution.outcome.refusal.code }
        : execution.outcome.status === "requires_action" ? { reason: "off_session_sca_required", failureClass: "sca_required" } : null;
      if (failure) {
        await payments.control.applyPaymentResult({ idempotencyKey: `${request.executionIdempotencyKey}:result`,
          paymentIntentId: request.paymentIntentId, paymentEventId: null, resultStatus: "failed", occurredAt: input.now(),
          failureReason: failure.reason, failureClass: failure.failureClass, failureClassDecidedBy: "execution" });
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
  async function applyRequiresActionAttempt(
    orderId: string,
    intentId: string,
    operationId: string,
    attemptId: string,
    executionKey: string,
    netFixed: boolean,
    prepared?: NativeRetryPreparation,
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
      /** A provider time from elsewhere, for a readback that has none. */
      knownAt?: string;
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
    if (a.status === "requires_action") {
      if (remote && a.providerAttemptId && a.providerAttemptId !== remote) throw new Error("subscription_renewal_provider_attempt_conflict");
      const executionKey = a.idempotencyKey, providerKey = attempt.requestPayload.providerIdempotencyKey;
      const fingerprint = attempt.requestPayload.providerRequestFingerprint;
      if (!executionKey || typeof providerKey !== "string" || typeof fingerprint !== "string") throw new Error("payment_provider_attempt_readback_invalid");
      const method = attempt.requestPayload.storedMethod;
      if (method && typeof method === "object") subscriptionRecord(method);
      const applied = await applyRequiresActionAttempt(String(row.order_id), intent, String(row.id), a.id, executionKey, netFixed, pinned?.prepared);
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
    const observed = await payments.adapter.readbackPort.readPayment({ identity: { provider: payments.provider,
      intentRef: intent, attemptRef: a.id, providerPaymentRef: remote },
    expectedMoney: { amountMinor: attempt.amountMinor, currency: attempt.currency }, purpose: "recovery", includeDiagnostic: true });
    if (!["succeeded", "failed", "pending"].includes(observed.kind) || !("observedMoney" in observed)) {
      const issue = observed.kind === "unknown" ? observed.diagnostic : undefined;
      if (issue === "capture_review") return { ...empty, reason: "provider_capture_manual_review" };
      if (issue === "money_mismatch") return { ...empty, reason: "provider_money_mismatch" };
      if (issue === "identity_mismatch") return { ...empty, reason: "prepared_attempt_mismatch" };
      return empty;
    }
    if (observed.observedMoney.amountMinor !== attempt.amountMinor || observed.observedMoney.currency !== attempt.currency) throw new Error("subscription_renewal_provider_money_mismatch");
    // A provider time remains nullable. Neither the clock nor checkedAt repairs it.
    const providerAt = observed.providerOccurredAt ?? prefetched?.knownAt;
    const occurredAt = providerAt ? nativeInstant(providerAt) : null;
    // Retain the historical lookup key for exact completed readback replay.
    const historicalPayload = { observedMoney: observed.observedMoney, providerOccurredAt: occurredAt };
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
        await payments.control.applyPaymentResult({
          idempotencyKey: `${key}:apply`,
          paymentIntentId: intent,
          paymentEventId: null,
          resultStatus: "failed",
          occurredAt,
          failureReason: "provider_failed",
          failureClass: "indeterminate",
          failureClassDecidedBy: "reconciliation",
        });
      } else {
        await payments.reconciliation.applyTerminalResult({
          idempotencyKey: `${key}:apply`, expectedOrderId: String(row.order_id), expectedPaymentIntentId: intent,
          expectedPaymentAttemptId: a.id, expectedPaymentId: a.paymentId, provider: payments.provider, providerPaymentId: remote,
          localStatus: a.status, providerStatus: observed.kind, resultStatus: observed.kind, occurredAt,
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
      // A fresh synchronous decline has already transitioned to waiting;
      // it can still return the exact recorded outcome for this generation.
      const current = matches && (await db.query(`SELECT id FROM public.subscription_retry_obligations
        WHERE id=$1::uuid AND settlement_intent_id=$2::uuid AND attempt_sequence=$3::integer
          AND (state='prepared' OR ($4::boolean AND state='waiting'))`,
      [prepared.obligationId, intent, prepared.attemptSequence, !prepared.replayed && a.paymentAttempt.status === "failed"])).rows.length === 1;
      return observe(intent, current ? a.paymentAttempt.providerAttemptId : null, true,
        { attempt: a, pinned: { id: current ? a.paymentAttempt.id : null, prepared } });
    },
  };
  const acknowledgeIn = (tx: SubscriptionQueryExecutor) => (request: Parameters<RenewalSettlementPort["acknowledgeExternalAttempt"]>[0]) =>
    input.settlement(tx).acknowledgeExternalAttempt(request);
  const inUse = (error: unknown): { row: null; refusal: "reference_in_use" } => {
    if (referenceInUse(error)) return { row: null, refusal: "reference_in_use" };
    throw error;
  };
  /** Reads the payment at the provider, saves its reference, then takes the same result path as a renewal run. */
  async function settleByReadback(row: RenewalPaymentRow, reference: string,
    source: { operator: string; reason: string } | { signed: "succeeded" | "failed"; signedAt: string | undefined }): Promise<ProviderRenewalRecordResult> {
    const intent = row.intentId!, attemptRef = row.attemptId!;
    const observed = await payments.adapter.readbackPort.readPayment({ identity: { provider: payments.provider, intentRef: intent,
      attemptRef, providerPaymentRef: reference },
    expectedMoney: { amountMinor: row.amountMinor, currency: row.currency! }, purpose: "recovery", includeDiagnostic: true });
    if (observed.kind === "unsupported") return { kind: "refused", reason: "readback_unsupported" };
    if (observed.kind === "absent") return { kind: "refused", reason: "provider_payment_absent" };
    if (!("observedMoney" in observed)) {
      const issue = "diagnostic" in observed ? observed.diagnostic : undefined;
      return { kind: "refused", reason: issue === "money_mismatch" ? "provider_money_mismatch" : issue === "identity_mismatch" ? "provider_payment_mismatch"
        : issue === "capture_review" ? "provider_capture_review" : "provider_result_unknown" };
    }
    if (observed.observedMoney.amountMinor !== row.amountMinor || observed.observedMoney.currency !== row.currency) {
      return { kind: "refused", reason: "provider_money_mismatch" };
    }
    const at = nativeInstant(input.now());
    const saved = await input.withTransaction(async tx => {
      const written = await saveRenewalReference(tx, { intentId: intent, provider: payments.provider, reference, at, acknowledge: acknowledgeIn(tx) });
      if (written.refusal === null && "operator" in source) {
        await tx.query("SELECT public.commerce_payment_control_record_reconciliation($1,$2,$3,$4::uuid,$5::uuid,$6,$7,'observed',$8::timestamptz,$9::jsonb)",
          [`operator-renewal-payment:${attemptRef}:${observed.kind}`, payments.provider, reference, intent, attemptRef,
            written.row.attemptStatus, observed.kind, at, JSON.stringify({ source: "operator_renewal_payment", operator: source.operator,
              reason: source.reason, renewalOperationId: row.operationId, providerPaymentRef: reference, result: observed.kind })]);
      }
      return written;
    }).catch(inUse);
    if (saved.refusal !== null) return { kind: "refused", reason: saved.refusal };
    const operationNow = input.codec.readback(subscriptionRecord((await db.query("SELECT public.subscription_read_renewal($1) AS response",
      [row.identityKey])).rows[0]?.response));
    // Some providers give no result time in a readback. The signed event of the same result has one, or the charge has.
    const knownAt = observed.providerOccurredAt ?? ("signed" in source && source.signed === observed.kind ? source.signedAt : undefined)
      ?? observed.providerChargedAt;
    const reader: RenewalPaymentRail = { ...rail, readOutcome: () => observe(intent, reference, false, knownAt ? { knownAt } : undefined) };
    const applied = await readAndApplyProviderOutcome({ ...lifecycle, policy: { classifyFailure: () => "indeterminate" } }, operationNow,
      { cycleId: row.cycleId!, orderId: row.orderId!, settlementIntentId: intent }, reader, reference, at);
    return { kind: "recorded", replayed: false,
      result: applied.status === "succeeded" ? "succeeded" : applied.status === "refused" ? "failed" : "pending" };
  }
  async function recordProviderPayment(request: { operationId: string; providerPaymentRef: string; operator: string; reason: string }): Promise<ProviderRenewalRecordResult> {
    const reference = request.providerPaymentRef.trim(), operator = request.operator.trim(), reason = request.reason.trim();
    if (!reference || reference.length > 240 || !operator || operator.length > 200 || !reason || reason.length > 1000) {
      return { kind: "refused", reason: "input_invalid" };
    }
    const row = await readRenewalPayment(db, "operation", request.operationId);
    const refusal = refuseRenewalReference(row, payments.provider, reference);
    if (row && refusal === "already_settled" && row.provider === payments.provider && row.operationRef === reference && row.attemptRef === reference) {
      return { kind: "recorded", result: row.state === "succeeded" ? "succeeded" : "failed", replayed: true };
    }
    if (!row || refusal) return { kind: "refused", reason: refusal ?? "operation_unknown" };
    return settleByReadback(row, reference, { operator, reason });
  }
  /**
   * A run can end after the charge and before it saves the provider's reference. The signed event names the store's
   * payment intent and the payment, so it can save that reference itself. Every other event passes unchanged.
   * It returns the renewal when its reference is the one that the event names.
   */
  async function saveLateReference(event: Parameters<ProviderRenewalWebhookIngest>[0]): Promise<RenewalPaymentRow | null> {
    if ((event.eventType !== "payment.succeeded" && event.eventType !== "payment.failed") || !event.paymentIntentId
      || event.provider !== payments.provider || !event.providerPaymentId) return null;
    const reference = event.providerPaymentId;
    const row = await readRenewalPayment(db, "intent", event.paymentIntentId);
    const refusal = refuseRenewalReference(row, payments.provider, reference);
    if (!row || (refusal && refusal !== "run_active")
      || event.amountMinor !== row.amountMinor || event.currency !== row.currency
      || (event.paymentAttemptId && UUID.test(event.paymentAttemptId) && event.paymentAttemptId.toLowerCase() !== row.attemptId)) return null;
    if (row.attemptRef && row.operationRef) return refusal ? null : row;
    // A live run that saved the attempt still saves the operation itself. After a dead run the event does it.
    if (row.attemptRef && refusal) return null;
    // The live run knows why the provider refused and the event does not. The provider sends the event again.
    if (refusal && event.eventType === "payment.failed") throw new Error("subscription_renewal_run_active");
    const saved = await input.withTransaction(tx => saveRenewalReference(tx, { intentId: row.intentId!, provider: payments.provider, reference,
      at: nativeInstant(input.now()), whileRunning: event.eventType === "payment.succeeded", acknowledge: acknowledgeIn(tx) })).catch(inUse);
    return saved.row && !saved.row.running ? saved.row : null;
  }
  function composeWebhook<C extends ProviderRenewalWebhookControl>(event: ProviderRenewalWebhook, control: C): Omit<C, "applyPaymentResult"> & { applyPaymentResult: NonNullable<ProviderRenewalWebhookControl["applyPaymentResult"]> } {
    let ingested: Awaited<ReturnType<ProviderRenewalWebhookIngest>> | undefined;
    return { ...control, ...(control.ingestPaymentEvent ? { async ingestPaymentEvent(delivery: Parameters<ProviderRenewalWebhookIngest>[0]) {
      const late = await saveLateReference(delivery);
      ingested = await control.ingestPaymentEvent!(delivery);
      // An event that was stored earlier without an attempt keeps that and can give no result. The provider's readback can.
      if (late && ingested.paymentAttemptId === null) {
        await settleByReadback(late, delivery.providerPaymentId!, { signed: delivery.eventType === "payment.succeeded" ? "succeeded" : "failed",
          signedAt: ingested.occurredAt });
      }
      return ingested;
    } } : {}), async applyPaymentResult(request) {
      const op = (await db.query(`SELECT op.*,i.order_id FROM public.commerce_settlement_intents i
        JOIN public.subscription_renewal_operations op ON op.id=i.renewal_operation_id WHERE i.id=$1::uuid`, [request.paymentIntentId])).rows[0];
      if (op && isNetFixedRow(op) && request.resultStatus === "failed") {
        // Suffixing the apply key preserves webhook idempotency and failure truth while preventing SQL webhook dunning handoff for net_fixed renewals.
        return control.applyPaymentResult!({ ...request, idempotencyKey: `${request.idempotencyKey}:no-dunning` });
      }
      if (request.resultStatus !== "succeeded" || !op) return control.applyPaymentResult!(request);
      if (!ingested || ingested.paymentEventId !== request.paymentEventId || ingested.paymentIntentId !== request.paymentIntentId) {
        throw new Error("payment_event_receipt_unavailable");
      }
      if (ingested.paymentAttemptId === null) return control.applyPaymentResult!(request);
      const active = await payments.readAttempt(request.paymentIntentId);
      if (ingested.paymentAttemptId !== active?.paymentAttempt.id) return control.applyPaymentResult!(request);
      return input.withTransaction(async tx => {
        // The payment owner locks the aggregate and projects retry recovery and
        // provider state from the same durable capture in this transaction.
        const applied = await payments.controlFor(tx).applyPaymentResult(request);
        if (applied.kind === "ignored_success_requiring_review") return { replayed: applied.replayed, kind: applied.kind };
        const state = (await tx.query(`SELECT op.state,op.operation_fingerprint,obligation.id AS retry_id
          FROM public.subscription_renewal_operations op
          LEFT JOIN public.subscription_retry_obligations obligation ON obligation.renewal_operation_id=op.id
          WHERE op.id=$1::uuid`, [op.id])).rows[0];
        if (state?.state === "attempt_prepared" && state.retry_id == null) {
          const truth = (await tx.query(`SELECT ingest_idempotency_key,occurred_at::text AS occurred_at
            FROM public.payment_truth_events WHERE settlement_intent_id=$1::uuid AND outcome='captured'
            AND state='settled' ORDER BY created_at,id LIMIT 1`, [request.paymentIntentId])).rows[0];
          if (truth) await input.settlement(tx).recordTerminalOutcome({
            operationId: String(op.id), operationFingerprint: String(state.operation_fingerprint),
            eventKey: String(truth.ingest_idempotency_key), outcome: "succeeded",
            externalRef: event.providerPaymentId, occurredAt: String(truth.occurred_at),
          });
        }
        return { replayed: applied.replayed };
      });
    } };
  }
  return { rail, paymentRails: { resolve: (channel: string) => input.enabled === true && channel === input.channelKey ? rail : null }, lifecycle, retryPayments, composeWebhook, recordProviderPayment };
}
