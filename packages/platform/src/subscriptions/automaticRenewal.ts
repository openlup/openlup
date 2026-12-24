import type { RenewalDue, RenewalDynamicTaxPort, RenewalDynamicTaxQuote, RenewalDynamicTaxResult, RenewalExecutionRequest, RenewalFrozenSnapshot, RenewalPaymentRail, RenewalPreparedSettlement, RenewalReadback, RenewalReservationResult, RenewalSettlementPort, RenewalStorePort } from "./contracts/renewal.js";
import type { RenewalFailureHandoffPort } from "./contracts/dunning.js";
import { automaticRenewalResult, handoffRefusal, recoverPreparedExternalAttempt, refuseRenewalBeforePayment, runRenewalBatchRows } from "./automaticRenewalExecution.js";
import { readAndApplyProviderOutcome } from "./paymentOutcomes.js";
export const RENEWAL_TAX_DEFERRAL_CAP_MS = 72 * 60 * 60 * 1000;
export function isRenewalTaxQuoteExpired(expiresAt: string, occurredAt: string): boolean {
  const expMs = Date.parse(expiresAt);
  const nowMs = Date.parse(occurredAt);
  return !Number.isFinite(expMs) || !Number.isFinite(nowMs) || nowMs >= expMs;
}
export function isRenewalTaxDeferralCapExceeded(
  scheduledInstant: number,
  occurredAt: string,
  capMs = RENEWAL_TAX_DEFERRAL_CAP_MS,
): boolean {
  const nowMs = Date.parse(occurredAt);
  return !Number.isFinite(scheduledInstant) || !Number.isFinite(nowMs) || !Number.isFinite(capMs) || nowMs - scheduledInstant > capMs;
}
export type AutomaticRenewalRunStatus = "succeeded" | "refused" | "deferred" | "awaiting_provider" | "error" | "lease_active" | "terminal_replay";
export interface AutomaticRenewalRunResult {
  subscriptionId: string; identityKey: string; operationId: string;
  status: AutomaticRenewalRunStatus; replayed: boolean; reason: string | null; caseRef?: string;
}
export interface AutomaticRenewalPolicy {
  executionInput(due: RenewalDue, operation: RenewalReadback, prepared: Pick<RenewalPreparedSettlement, "orderId" | "settlementIntentId">): RenewalExecutionRequest;
  validateInput(input: RenewalExecutionRequest): void;
  classifyFailure(reason: string): string;
  identityKey(due: RenewalDue): string;
}
export interface AutomaticRenewalRunDeps {
  store: RenewalStorePort;
  inventory: {
    expireReservations(input: { now: string; limit?: number }): Promise<number>;
    reserve(input: { operationId: string; claimToken: string; now: string; snapshot?: RenewalFrozenSnapshot }): Promise<RenewalReservationResult>;
  };
  settlement: RenewalSettlementPort;
  paymentRails: { resolve(channelKey: string): RenewalPaymentRail | null };
  failureHandoff: RenewalFailureHandoffPort;
  policy: AutomaticRenewalPolicy;
  dynamicTax?: RenewalDynamicTaxPort;
  withTax?: (snapshot: RenewalFrozenSnapshot, tax: RenewalDynamicTaxQuote) => RenewalFrozenSnapshot;
  /** @experimental Override the 72-hour dynamic-tax deferral ceiling in milliseconds (defaults to RENEWAL_TAX_DEFERRAL_CAP_MS). */
  taxDeferralCapMs?: number;
  workerId: string; now?: () => string;
}
export async function runAutomaticSubscriptionRenewals(deps: AutomaticRenewalRunDeps, limit = 50): Promise<AutomaticRenewalRunResult[]> {
  const now = (deps.now ?? defaultNow)();
  await deps.inventory.expireReservations({ now, limit: Math.max(limit, 100) });
  const due = await deps.store.listDue(limit, now);
  return runRenewalBatchRows(due, row => runOneAutomaticSubscriptionRenewal(deps, row, now), deps.policy);
}
export async function runOneAutomaticSubscriptionRenewal(deps: AutomaticRenewalRunDeps, due: RenewalDue, occurredAt = (deps.now ?? defaultNow)()): Promise<AutomaticRenewalRunResult> {
  const schedule = { subscriptionId: due.subscriptionId, scheduledAt: due.scheduledAt, scheduledInstant: due.scheduledInstant };
  const identityKey = deps.policy.identityKey(due);
  let snapshot = await deps.store.buildCycleSnapshots(schedule);
  if (snapshot.pricingSnapshot.pricingMode === "net_fixed" && snapshot.pricingSnapshot.taxAmountMinor === undefined) {
    const existing = await deps.store.readRenewal(identityKey);
    if (existing && (existing.state === "succeeded" || existing.state === "refused")) {
      return automaticRenewalResult(existing, "terminal_replay", existing.terminalReason);
    }
    const existingPricing = existing?.cycleSnapshot.pricingSnapshot;
    if (existing && deps.withTax
      && existingPricing?.pricingMode === "net_fixed"
      && existingPricing.taxAmountMinor !== undefined
      && existingPricing.taxCalculationRef
      && existingPricing.taxCalculationExpiresAt
      && existingPricing.taxEvidenceDigest) {
      snapshot = deps.withTax(snapshot, {
        taxAmountMinor: existingPricing.taxAmountMinor,
        ...(existingPricing.taxCalculationId !== undefined ? { taxCalculationId: existingPricing.taxCalculationId } : {}),
        taxCalculationRef: existingPricing.taxCalculationRef,
        taxCalculationExpiresAt: existingPricing.taxCalculationExpiresAt,
        taxEvidenceDigest: existingPricing.taxEvidenceDigest,
        ...(existingPricing.taxPostingSnapshot !== undefined ? { taxPostingSnapshot: existingPricing.taxPostingSnapshot } : {}),
      });
    } else {
      const preDelivery = await deps.store.admitDeliveryAlignment({ ...schedule, occurredAt });
      if (!preDelivery.allowed) {
        return {
          subscriptionId: due.subscriptionId,
          identityKey,
          operationId: "",
          status: preDelivery.deferred ? "deferred" : "refused",
          replayed: false,
          reason: preDelivery.reason,
          ...(preDelivery.deferred && preDelivery.caseRef ? { caseRef: preDelivery.caseRef } : {}),
        };
      }
      if (!deps.dynamicTax || !deps.withTax) {
        return {
          subscriptionId: due.subscriptionId,
          identityKey,
          operationId: "",
          status: "refused",
          replayed: false,
          reason: "tax_calculation_unavailable",
        };
      }
      let taxOutcome: RenewalDynamicTaxResult;
      try {
        taxOutcome = await deps.dynamicTax.quote({ snapshot, evaluationKey: identityKey, occurredAt });
      } catch {
        taxOutcome = { kind: "unavailable", reason: "tax_calculation_unavailable" };
      }
      if (taxOutcome.kind === "unavailable") {
        if (isRenewalTaxDeferralCapExceeded(schedule.scheduledInstant, occurredAt, deps.taxDeferralCapMs)) {
          return {
            subscriptionId: due.subscriptionId,
            identityKey,
            operationId: "",
            status: "refused",
            replayed: false,
            reason: "tax_deferral_cap_exceeded",
          };
        }
        return {
          subscriptionId: due.subscriptionId,
          identityKey,
          operationId: "",
          status: "deferred",
          replayed: false,
          reason: taxOutcome.reason || "tax_calculation_unavailable",
        };
      }
      if (isRenewalTaxQuoteExpired(taxOutcome.tax.taxCalculationExpiresAt, occurredAt)) {
        if (isRenewalTaxDeferralCapExceeded(schedule.scheduledInstant, occurredAt, deps.taxDeferralCapMs)) {
          return {
            subscriptionId: due.subscriptionId,
            identityKey,
            operationId: "",
            status: "refused",
            replayed: false,
            reason: "tax_deferral_cap_exceeded",
          };
        }
        return {
          subscriptionId: due.subscriptionId,
          identityKey,
          operationId: "",
          status: "deferred",
          replayed: false,
          reason: "tax_calculation_expired",
        };
      }
      snapshot = deps.withTax(snapshot, taxOutcome.tax);
    }
  }
  const claim = await deps.store.claimDue({ snapshot, workerId: deps.workerId, now: occurredAt });
  if (claim.state === "succeeded" || claim.state === "refused") return automaticRenewalResult(claim, "terminal_replay", claim.terminalReason);
  if (!claim.acquired) return automaticRenewalResult(claim, "lease_active", claim.reason);
  const rail = deps.paymentRails.resolve(claim.cycleSnapshot.settlementChannelKey);
  // The provider may already own the charge, even without a local acknowledgement.
  if (!rail && claim.state === "attempt_prepared") {
    return automaticRenewalResult(claim, "awaiting_provider", "settlement_channel_not_configured");
  }
  if (!rail) return refuseRenewalBeforePayment({ store: deps.store, operation: claim, reason: "settlement_channel_not_configured", occurredAt });
  if (claim.state === "attempt_prepared") return resumePreparedAttempt(deps, claim, rail, occurredAt);
  if (claim.cycleSnapshot.pricingSnapshot.pricingMode === "net_fixed") {
    const expiresAt = claim.cycleSnapshot.pricingSnapshot.taxCalculationExpiresAt;
    if (!expiresAt || isRenewalTaxQuoteExpired(expiresAt, occurredAt)) {
      if (isRenewalTaxDeferralCapExceeded(schedule.scheduledInstant, occurredAt, deps.taxDeferralCapMs)) {
        return refuseRenewalBeforePayment({ store: deps.store, operation: claim, reason: "tax_deferral_cap_exceeded", occurredAt });
      }
      return automaticRenewalResult(claim, "deferred", "tax_calculation_expired");
    }
  }
  const mandate = await deps.store.readMandateEvidence(schedule);
  if (!mandate.authorized || mandate.authorizationRef !== claim.cycleSnapshot.authorizationRef) return refuseRenewalBeforePayment({ store: deps.store, operation: claim, reason: "authorization_evidence_mismatch", occurredAt });
  const delivery = await deps.store.admitDeliveryAlignment({ ...schedule, occurredAt });
  if (!delivery.allowed) {
    if (delivery.deferred) return { ...automaticRenewalResult(claim, "deferred", delivery.reason), ...(delivery.caseRef ? { caseRef: delivery.caseRef } : {}) };
    return refuseRenewalBeforePayment({ store: deps.store, operation: claim, reason: delivery.reason, occurredAt });
  }
  const reservation = await deps.inventory.reserve({ operationId: claim.operationId, claimToken: claim.claimToken, now: occurredAt, snapshot: claim.cycleSnapshot });
  if (!reservation.reserved) return automaticRenewalResult(claim, "refused", reservation.reason ?? "insufficient_atp");
  const prepared = await deps.settlement.prepareRenewal({ operationId: claim.operationId, claimToken: claim.claimToken, now: occurredAt });
  if (prepared.replayed) {
    const readback = await deps.store.readRenewal(claim.identityKey);
    if (!readback) throw new Error("subscription_renewal_prepared_readback_missing");
    return resumePreparedAttempt(deps, readback, rail, occurredAt);
  }
  const executionInput = deps.policy.executionInput(due, claim, prepared);
  try { deps.policy.validateInput(executionInput); }
  catch {
    await deps.settlement.recordTerminalOutcome({ operationId: claim.operationId, eventKey: `${claim.identityKey}:provider-preflight`, operationFingerprint: claim.operationFingerprint, outcome: "refused", reason: "provider_input_invalid", occurredAt });
    return automaticRenewalResult(claim, "refused", "provider_input_invalid");
  }
  let execution: Awaited<ReturnType<RenewalPaymentRail["execute"]>>;
  try { execution = await rail.execute(executionInput); }
  catch { return automaticRenewalResult(claim, "awaiting_provider", "provider_execution_indeterminate"); }
  const externalAttemptRef = execution.externalAttemptRef?.trim() || null;
  if (externalAttemptRef) await deps.settlement.acknowledgeExternalAttempt({ operationId: claim.operationId, operationFingerprint: claim.operationFingerprint, externalAttemptRef, acknowledgedAt: occurredAt });
  if (execution.failure && (execution.status !== "failed" && execution.status !== "requires_action"
    || execution.failure.reason === "provider_execution_indeterminate")) {
    return automaticRenewalResult(claim, "awaiting_provider", "provider_execution_indeterminate");
  }
  if (execution.failure || execution.status === "requires_action") {
    const reason = execution.failure?.reason ?? (execution.status === "requires_action" ? "off_session_sca_required" : "provider_failed");
    return handoffRefusal(deps, claim, prepared, externalAttemptRef, reason, execution.status === "requires_action" ? "sca_required" : execution.failure?.failureClass ?? deps.policy.classifyFailure(reason), occurredAt);
  }
  if (!externalAttemptRef) return automaticRenewalResult(claim, "awaiting_provider", "provider_attempt_ack_missing");
  return readAndApplyProviderOutcome(deps, claim, prepared, rail, externalAttemptRef, occurredAt);
}
async function resumePreparedAttempt(deps: AutomaticRenewalRunDeps, operation: RenewalReadback, rail: RenewalPaymentRail, occurredAt: string): Promise<AutomaticRenewalRunResult> {
  if (!operation.cycleId || !operation.orderId || !operation.settlementIntentId) throw new Error("subscription_renewal_prepared_artifacts_missing");
  const externalAttemptRef = await recoverPreparedExternalAttempt({ operation, rail, settlement: deps.settlement, occurredAt });
  if (!externalAttemptRef) return automaticRenewalResult(operation, "awaiting_provider", "prepared_attempt_ack_missing");
  return readAndApplyProviderOutcome(deps, operation, { cycleId: operation.cycleId, orderId: operation.orderId, settlementIntentId: operation.settlementIntentId }, rail, externalAttemptRef, occurredAt);
}
function defaultNow(): string { return new Date().toISOString(); }
/** No implicit +1: ambiguous history must be resolved by the host before opening a repair case. */
export function correlatedLogicalCycle(snapshot: RenewalFrozenSnapshot): number {
  if (snapshot.cycle.status !== "correlated") throw new Error("subscription_renewal_cycle_correlation_required");
  return snapshot.cycle.logicalCycleNumber;
}
