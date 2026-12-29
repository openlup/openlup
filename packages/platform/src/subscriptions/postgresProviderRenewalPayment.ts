import { isDeepStrictEqual } from "node:util";
import { renewalRefusal } from "./renewalRefusal.js";
import { randomUUID } from "node:crypto";
import { nativeInstant } from "./nativeInstant.js";
import type { createPostgresProviderRenewalBinding, ProviderRenewalPaymentPorts } from "./postgresProviderRenewalBinding.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { renewalSaleScope, acceptsRenewalReference, closePaidRenewal, readRenewalPayment, referenceInUse, RENEWAL_REFERENCE_MAX, saveRenewalReference,
  type RenewalPaymentRow } from "./renewalPaymentReference.js";

export type ProviderRenewalRecordRefusal = "input_invalid" | "operation_unknown" | "already_settled" | "payment_not_prepared" | "payment_ambiguous"
  | "provider_mismatch" | "another_reference_saved" | "reference_in_use" | "renewal_changed" | "readback_unsupported" | "provider_payment_absent"
  | "provider_payment_unproven" | "provider_payment_mismatch" | "provider_account_mismatch" | "provider_money_mismatch" | "provider_capture_review"
  | "provider_result_unknown" | "provider_payment_unfinished"
  /** The provider refused the payment. This version does not record a refusal, so it saves nothing. */
  | "refusal_not_supported_yet"
  /** The provider was paid, but the store cannot settle this payment. It saves nothing, and an automatic retry can still charge. */
  | "payment_not_recordable";
export type ProviderRenewalRecordResult =
  /** The result that the store holds after the command. A repeated command that writes nothing has `replayed: true`. */
  | { kind: "recorded"; result: "succeeded" | "failed"; replayed: boolean }
  /** The reference is saved and the renewal stays open. `reason` says what it waits for. */
  | { kind: "recorded"; result: "pending"; replayed: false; reason: "provider_processing" | "provider_unfinished" | "provider_time_missing" }
  | { kind: "refused"; reason: ProviderRenewalRecordRefusal };
export interface ProviderRenewalPaymentRecorder {
  /**
   * Records a payment that a person found at the provider on the renewal that has no result. The provider's readback gives
   * the result, never the caller. Its record must name the renewal's payment intent, unless the store saved this reference
   * already. The reference, the audit entry and the result commit together. It starts no charge.
   */
  recordProviderPayment(input: { operationId: string; providerPaymentRef: string; operator: string; reason: string }): Promise<ProviderRenewalRecordResult>;
}

/** The input of the renewal binding, and the payment owner's reconciliation on the caller's transaction. */
export type ProviderRenewalPaymentRecorderOptions = Parameters<typeof createPostgresProviderRenewalBinding>[0]
  & { reconciliationFor(executor: SubscriptionQueryExecutor): ProviderRenewalPaymentPorts["reconciliation"] };

const refuse = (reason: ProviderRenewalRecordRefusal): ProviderRenewalRecordResult => ({ kind: "refused", reason });

/** Null when the store can use this reference. `refused` and a waiting retry stay usable, because the provider can prove a payment. */
function unusable(row: RenewalPaymentRow, provider: string, reference: string): ProviderRenewalRecordRefusal | null {
  if (row.intentStatus === "settled" || row.state === "succeeded" || row.retry === "recovered") return "already_settled";
  if (!row.attemptId) return "payment_not_prepared";
  if (row.provider !== provider) return "provider_mismatch";
  if (row.retry === "prepared") return "payment_ambiguous";
  if (row.state === "refused") return null;
  if (row.state !== "attempt_prepared") return "payment_not_prepared";
  if (row.attempts.length !== 1) return "payment_ambiguous";
  return acceptsRenewalReference(row, provider, reference) ? null
    : row.attemptRef || row.operationRef ? "another_reference_saved" : "payment_not_prepared";
}

/** For an operator, beside the binding of the same input. It starts no charge and no schedule. */
export function createPostgresProviderRenewalPaymentRecorder(input: ProviderRenewalPaymentRecorderOptions): ProviderRenewalPaymentRecorder {
  const { executor: db, paymentRail: payments } = input;
  return { async recordProviderPayment(request) {
    const reference = request.providerPaymentRef.trim(), operator = request.operator.trim(), reason = request.reason.trim();
    if (!reference || [...reference].length > RENEWAL_REFERENCE_MAX || !operator || operator.length > 200 || !reason || reason.length > 1000) return refuse("input_invalid");
    const row = await readRenewalPayment(db, { operationId: request.operationId });
    if (!row) return refuse("operation_unknown");
    const issue = unusable(row, payments.provider, reference);
    const intent = row.intentId, attempt = row.attemptId!, refused = row.state === "refused", at = nativeInstant(input.now());
    const sale = !issue && row.netFixed && await renewalSaleScope(db, intent, payments);
    // Historical references and session names can identify an observation.
    // Only the current payment's canonical name can authorize a replay.
    const linked = sale ? row.attempts.filter(a => a.names.includes(reference)) : [];
    const observed = linked.length === 1 ? linked[0]!.id : attempt;
    const saved = row.attemptRef === reference || linked.some(a => a.id === attempt && a.reference === reference);
    const known = saved || linked.length > 0;
    /** Runs on one transaction, only when the renewal is still as it was when the command read it. */
    const unchanged = (work: (tx: SubscriptionQueryExecutor) => Promise<ProviderRenewalRecordResult>) => input.withTransaction(async tx => {
      await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intent]);
      const now = await readRenewalPayment(tx, { operationId: row.operationId });
      if (JSON.stringify(now) === JSON.stringify(row)) return work(tx);
      if (sale) await audit(tx, "pending", "unclear");
      return refuse("renewal_changed");
    });
    const audit = (tx: SubscriptionQueryExecutor, stored: string, result: string, facts: object = {}) => input.reconciliationFor(tx).recordEvidence({
      idempotencyKey: `operator-renewal-payment:${observed}:${randomUUID()}`, provider: payments.provider, providerPaymentId: reference,
      paymentIntentId: intent, paymentAttemptId: observed, localStatus: observed === attempt ? row.attemptStatus! : "unknown", providerStatus: result, correctionStatus: "observed", checkedAt: at,
      payload: { source: "operator_renewal_payment", operator, reason, renewalOperationId: row.operationId, providerPaymentRef: reference, result, stored, ...facts } });
    const unsettled = new Error("The store did not settle this payment");
    /** Ends the renewal of a settled payment. The store's own rows give the printed word. Neither the person nor the provider's answer does. */
    const close = async (tx: SubscriptionQueryExecutor, facts?: object): Promise<ProviderRenewalRecordResult> => {
      await closePaidRenewal(tx, intent, reference, outcome => input.settlement(tx).recordTerminalOutcome(outcome));
      const stored = await readRenewalPayment(tx, { operationId: row.operationId });
      if (stored?.intentStatus !== "settled" || (stored.state !== "succeeded" && stored.retry !== "recovered")) throw unsettled;
      await audit(tx, "succeeded", "succeeded", facts);
      return { kind: "recorded", result: "succeeded", replayed: false };
    };
    if (issue === "already_settled" && row.attemptRef === reference && row.provider === payments.provider) {
      // A run can end after it settled the payment and before it closed the renewal. The settled payment is the proof.
      return row.state === "attempt_prepared" && !row.retry ? unchanged(close) : { kind: "recorded", result: "succeeded", replayed: true };
    }
    if (issue) return refuse(issue);

    if (sale && (!sale.matches || row.accountRef !== sale.scope.accountRef || row.currency !== sale.scope.currency
      || input.channelKey !== payments.provider)) return refuse("provider_account_mismatch");
    // A conflicting operator observation is evidence, never authority to
    // charge or settle. Keep it on the attempt named before the read.
    const retain = () => input.withTransaction(async tx => {
      await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intent]);
      await audit(tx, "pending", "unclear");
    });
    if (sale && (!row.complete || linked.length > 1)) {
      await retain();
      return refuse("payment_ambiguous");
    }
    const identity = { provider: payments.provider, intentRef: intent, attemptRef: observed, providerPaymentRef: reference };
    const read = await payments.adapter.readbackPort.readPayment({ identity,
      expectedMoney: { amountMinor: row.amountMinor, currency: row.currency }, purpose: "recovery", includeDiagnostic: true })
      .catch(async (error: unknown) => { if (sale && known) await retain(); throw error; });
    const attributed = sale && (known || "intentRef" in read && read.intentRef === intent);
    const reject = async (why: ProviderRenewalRecordRefusal) => {
      if (attributed) await retain();
      return refuse(why);
    };
    if (linked.length && (observed !== attempt || !saved)) return reject("payment_ambiguous");
    if (sale && "identity" in read && !isDeepStrictEqual(read.identity, identity)) return reject("provider_payment_mismatch");
    if (read.kind === "unsupported") return reject("readback_unsupported");
    if (read.kind === "absent") return reject("provider_payment_absent");
    if (!("observedMoney" in read)) {
      const diagnostic = "diagnostic" in read ? read.diagnostic : undefined;
      return reject(diagnostic === "money_mismatch" ? "provider_money_mismatch" : diagnostic === "identity_mismatch" ? "provider_payment_mismatch"
        : diagnostic === "capture_review" ? "provider_capture_review" : "provider_result_unknown");
    }
    // Two renewals can have the same price, so the money proves nothing. The provider's record must name this renewal's
    // intent, or the store saved this reference on the attempt itself.
    if (read.intentRef && read.intentRef !== intent) return reject("provider_payment_mismatch");
    if (!read.intentRef && !saved) return reject("provider_payment_unproven");
    const account = row.accountRef ?? payments.adapter.accountScope?.accountRef;
    if (read.providerAccountRef ? read.providerAccountRef !== account : row.accountRef && read.kind === "succeeded") return reject("provider_account_mismatch");
    if (read.observedMoney.currency !== row.currency) return reject("provider_money_mismatch");
    if (read.observedMoney.amountMinor !== row.amountMinor) return reject(read.kind === "succeeded" ? "provider_capture_review" : "provider_money_mismatch");
    const paid = read.kind === "succeeded";
    if (paid && read.capturedAmountBasis !== "provider_capture_v1") return reject("provider_capture_review");
    const unfinished = read.kind === "pending" || read.unfinished === true;
    if (!paid && refused) {
      if (unfinished) return reject("provider_payment_unfinished");
      if (attributed) return unchanged(async tx => {
        const refusal = renewalRefusal(read.refusal);
        if (saved && refusal && (refusal.code === "soft_retryable" || refusal.code === "soft_retry_delayed")
          && (!refusal.adviceCode || refusal.adviceCode === "try_again_later")
          && (await tx.query(`SELECT 1 FROM public.subscription_retry_receipts r
            JOIN public.subscription_retry_obligations o ON o.id=r.obligation_id
            WHERE o.renewal_operation_id=$1 AND o.settlement_intent_id=$2 AND o.state='waiting'
              AND r.kind='failure' AND r.attempt_sequence=o.attempt_sequence
              AND r.input->>'paymentAttemptId'=$3 AND r.input->>'failureClass'=$4`,
          [row.operationId, intent, attempt, refusal.code])).rows.length === 1) {
          return { kind: "recorded", result: "failed", replayed: true };
        }
        await audit(tx, "pending", "unclear");
        return refuse("provider_result_unknown");
      });
      return row.attemptRef === reference ? { kind: "recorded", result: "failed", replayed: true }
        : refuse(row.attemptRef ? "another_reference_saved" : "refusal_not_supported_yet");
    }
    if (!paid && !unfinished) return reject("refusal_not_supported_yet");

    const occurredAt = paid && read.providerOccurredAt ? nativeInstant(read.providerOccurredAt) : null;
    const facts = { observedMoney: read.observedMoney, providerOccurredAt: occurredAt };

    // The store settles beside a refusal only the refused attempt's own payment, and only with its time.
    if (refused && (row.attemptRef !== reference || !occurredAt)) return reject("payment_not_recordable");

    try {
      return await unchanged(async tx => {
        if (!refused) await saveRenewalReference(tx, row, { reference, at, acknowledge: ack => input.settlement(tx).acknowledgeExternalAttempt(ack) });
        if (!occurredAt) {
          await audit(tx, "pending", read.kind, facts);
          return { kind: "recorded", result: "pending", replayed: false,
            reason: paid ? "provider_time_missing" : read.kind === "pending" ? "provider_processing" : "provider_unfinished" };
        }
        await input.reconciliationFor(tx).applyTerminalResult({ idempotencyKey: `operator-renewal-payment:${attempt}:${reference}:apply`,
          expectedOrderId: row.orderId, expectedPaymentIntentId: intent, expectedPaymentAttemptId: attempt, expectedPaymentId: row.paymentId!,
          provider: payments.provider, providerPaymentId: reference, localStatus: (await readRenewalPayment(tx, { operationId: row.operationId }))!.attemptStatus!,
          providerStatus: read.kind, resultStatus: "succeeded", occurredAt, failureReason: null, checkedAt: at,
          payload: { observedMoney: read.observedMoney, providerOccurredAt: occurredAt, capturedAmountBasis: "provider_capture_v1",
            ...(read.providerAccountRef ? { providerAccountRef: read.providerAccountRef } : {}) } });
        return close(tx, facts);
      });
    } catch (error) {
      if (attributed) await retain();
      if (referenceInUse(error)) return refuse("reference_in_use");
      if (error === unsettled) return refuse("payment_not_recordable");
      throw error;
    }
  } };
}
