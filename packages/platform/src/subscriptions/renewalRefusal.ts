import { nextRetryAttemptAt } from "@openlup/core/subscription";
import type { AutomaticRenewalRunDeps } from "./automaticRenewal.js";
import type { RenewalReadback } from "./contracts/renewal.js";
const HANDOFF_OPENS_AT_RETRY_ATTEMPT = 1;
/** `handoffRefusal` with only the dependencies that a result needs. */
export async function applyRefusal(deps: Pick<AutomaticRenewalRunDeps, "failureHandoff" | "settlement">, operation: RenewalReadback, prepared: { cycleId: string; orderId: string; settlementIntentId: string }, externalAttemptRef: string | null, reason: string, failureClass: string, occurredAt: string): Promise<void> {
  if (operation.cycleSnapshot.pricingSnapshot.pricingMode !== "net_fixed") {
    await deps.failureHandoff.handoffFailure({
      idempotencyKey: `${operation.identityKey}:failure-handoff`, subscriptionId: operation.subscriptionId,
      clientId: operation.cycleSnapshot.clientId, cycleId: prepared.cycleId, orderId: prepared.orderId,
      paymentIntentId: prepared.settlementIntentId, retryAttempt: HANDOFF_OPENS_AT_RETRY_ATTEMPT,
      failureClass, failureReason: reason,
      nextRetryAt: nextRetryAttemptAt(occurredAt, HANDOFF_OPENS_AT_RETRY_ATTEMPT, undefined, failureClass),
      occurredAt, amountMinor: operation.cycleSnapshot.pricingSnapshot.totalAmountMinor, currency: operation.cycleSnapshot.pricingSnapshot.currency,
    });
  }
  await deps.settlement.recordTerminalOutcome({ operationId: operation.operationId, eventKey: `${operation.identityKey}:provider-refusal`, operationFingerprint: operation.operationFingerprint, outcome: "refused", externalRef: externalAttemptRef, reason, occurredAt });
}
