import { randomUUID } from "node:crypto";
import { nativeInstant } from "./nativeInstant.js";
import { readAndApplyProviderOutcome } from "./paymentOutcomes.js";
import { createPostgresProviderRenewalBinding } from "./postgresProviderRenewalBinding.js";
import { subscriptionRecord } from "./postgresRenewalStore.js";
import { readRenewalPayment, referenceInUse, refuseRenewalReference, saveRenewalReference, type RenewalReferenceRefusal } from "./renewalPaymentReference.js";

export type ProviderRenewalRecordRefusal = RenewalReferenceRefusal | "input_invalid" | "payment_rail_unsupported" | "readback_unsupported"
  | "renewal_changed" | "provider_payment_absent" | "provider_payment_unproven" | "provider_payment_mismatch" | "provider_account_mismatch" | "provider_money_mismatch" | "provider_capture_review" | "provider_result_unknown";
export type ProviderRenewalRecordResult =
  /** `pending` keeps the reference. The provider's event or a later run gives the result. */
  | { kind: "recorded"; result: "succeeded" | "failed" | "pending"; replayed: boolean }
  | { kind: "refused"; reason: ProviderRenewalRecordRefusal };
export interface ProviderRenewalPaymentRecorder {
  /**
   * Saves a payment that a person found at the provider on the renewal whose run lost its reference. The provider's
   * readback gives the result, never the caller. It must name the renewal's payment intent, unless the store saved this
   * reference on the attempt already. The reference, the audit entry and the result commit together. It starts no charge.
   */
  recordProviderPayment(input: { operationId: string; providerPaymentRef: string; operator: string; reason: string }): Promise<ProviderRenewalRecordResult>;
}

/** For an operator, beside the binding of the same input. It starts no charge and no schedule. */
export function createPostgresProviderRenewalPaymentRecorder(input: Parameters<typeof createPostgresProviderRenewalBinding>[0]): ProviderRenewalPaymentRecorder {
  const { executor: db, paymentRail: payments } = input;
  return { async recordProviderPayment(request) {
    const refuse = (reason: ProviderRenewalRecordRefusal): ProviderRenewalRecordResult => ({ kind: "refused", reason });
    const reference = request.providerPaymentRef.trim(), operator = request.operator.trim(), reason = request.reason.trim();
    if (!reference || reference.length > 240 || !operator || operator.length > 200 || !reason || reason.length > 1000) return refuse("input_invalid");
    const { inTransaction } = payments;
    if (!inTransaction) return refuse("payment_rail_unsupported");
    const row = await readRenewalPayment(db, "operation", request.operationId);
    const refusal = refuseRenewalReference(row, payments.provider, reference);
    if (row && refusal === "already_settled" && row.provider === payments.provider && row.operationRef === reference && row.attemptRef === reference) {
      return { kind: "recorded", result: row.state === "succeeded" ? "succeeded" : "failed", replayed: true };
    }
    if (!row || refusal) return refuse(refusal ?? "operation_unknown");
    const intent = row.intentId!, attemptRef = row.attemptId!;
    // The only provider read, before the transaction. Reference, audit entry and result all come from this answer.
    const read = await payments.adapter.readbackPort.readPayment({ identity: { provider: payments.provider, intentRef: intent,
      attemptRef, providerPaymentRef: reference },
    expectedMoney: { amountMinor: row.amountMinor, currency: row.currency! }, purpose: "recovery", includeDiagnostic: true });
    if (read.kind === "unsupported") return refuse("readback_unsupported");
    if (read.kind === "absent") return refuse("provider_payment_absent");
    if (!("observedMoney" in read)) {
      const issue = "diagnostic" in read ? read.diagnostic : undefined;
      return refuse(issue === "money_mismatch" ? "provider_money_mismatch" : issue === "identity_mismatch" ? "provider_payment_mismatch"
        : issue === "capture_review" ? "provider_capture_review" : "provider_result_unknown");
    }
    // The amount and the payment ID do not prove the renewal: two renewals can have the same price. A reference that the
    // store saved on the attempt proves it.
    if (!read.intentRef && row.attemptRef !== reference) return refuse("provider_payment_unproven");
    if (read.intentRef && read.intentRef !== intent) return refuse("provider_payment_mismatch");
    const own = row.accountRef ?? payments.adapter.accountScope?.accountRef;
    if (own && read.providerAccountRef !== own && (row.accountRef || read.providerAccountRef)) return refuse("provider_account_mismatch");
    if (read.observedMoney.amountMinor !== row.amountMinor || read.observedMoney.currency !== row.currency) return refuse("provider_money_mismatch");
    const at = nativeInstant(input.now());
    try {
      return await input.withTransaction(async tx => {
        await tx.query("SELECT public.payment_provider_lock_aggregate($1::uuid)", [intent]);
        if (JSON.stringify(await readRenewalPayment(tx, "operation", row.operationId)) !== JSON.stringify(row)) return refuse("renewal_changed");
        await saveRenewalReference(tx, row, { reference, at, acknowledge: ack => input.settlement(tx).acknowledgeExternalAttempt(ack) });
        const bound = inTransaction(tx);
        await bound.reconciliation.recordEvidence({ idempotencyKey: `operator-renewal-payment:${attemptRef}:${randomUUID()}`, provider: payments.provider,
          providerPaymentId: reference, paymentIntentId: intent, paymentAttemptId: attemptRef, localStatus: row.attemptStatus!, providerStatus: read.kind,
          correctionStatus: "observed", checkedAt: at, payload: { source: "operator_renewal_payment", operator, reason,
            renewalOperationId: row.operationId, providerPaymentRef: reference, result: read.kind,
            providerOccurredAt: read.providerOccurredAt, providerChargedAt: read.providerChargedAt ?? null } });
        // The result path of a renewal run, on this transaction and with the answer that was read.
        const run = createPostgresProviderRenewalBinding({ ...input, executor: tx, withTransaction: work => work(tx),
          paymentRail: { ...payments, ...bound, adapter: { readbackPort: { readPayment: async () => read } } } });
        const operationNow = input.codec.readback(subscriptionRecord((await tx.query("SELECT public.subscription_read_renewal($1) AS response",
          [row.identityKey])).rows[0]?.response));
        const applied = await readAndApplyProviderOutcome({ ...run.lifecycle, policy: { classifyFailure: () => "indeterminate" } },
          operationNow, { cycleId: row.cycleId!, orderId: row.orderId!, settlementIntentId: intent }, run.rail, reference, at);
        return { kind: "recorded", replayed: false,
          result: applied.status === "succeeded" ? "succeeded" : applied.status === "refused" ? "failed" : "pending" };
      });
    } catch (error) {
      if (referenceInUse(error)) return refuse("reference_in_use");
      throw error;
    }
  } };
}
