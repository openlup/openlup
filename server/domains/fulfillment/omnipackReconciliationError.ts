import { OmnipackDeliveredWithoutTrackingWitnessError } from "./omnipackStatusVocabulary.js";
import type {
  OmnipackReconciliationFulfilment,
  OmnipackReconciliationPort,
  OmnipackReconciliationResult,
} from "./omnipackReconciliationContracts.js";

export type OmnipackReconciliationWriteOperation =
  | "provider_stock_consumed"
  | "dispatch_ref_lookup"
  | "tracking_reference"
  | "tracking_event";

export type OmnipackReconciliationDomainReason =
  | "commerce_fulfillment_not_found"
  | "commerce_fulfillment_provider_stock_consumed_requires_label"
  | "commerce_fulfillment_provider_stock_consumed_invalid_input"
  | "tracking_reference_owned_by_another_order"
  | "tracking_reference_owned_by_another_parcel"
  | "commerce_fulfillment_tracking_ref_conflict"
  | "commerce_fulfillment_tracking_after_delivered_forbidden"
  | "commerce_fulfillment_tracking_before_handoff_forbidden"
  | "omnipack_dispatch_ref_ambiguous_parcel"
  | "omnipack_delivered_without_tracking_witness"
  | "omnipack_delivered_ambiguous_tracking_witness";

const KNOWN_REASONS = new Set<OmnipackReconciliationDomainReason>([
  "commerce_fulfillment_not_found",
  "commerce_fulfillment_provider_stock_consumed_requires_label",
  "commerce_fulfillment_provider_stock_consumed_invalid_input",
  "tracking_reference_owned_by_another_order",
  "tracking_reference_owned_by_another_parcel",
  "commerce_fulfillment_tracking_ref_conflict",
  "commerce_fulfillment_tracking_after_delivered_forbidden",
  "commerce_fulfillment_tracking_before_handoff_forbidden",
  "omnipack_dispatch_ref_ambiguous_parcel",
  "omnipack_delivered_without_tracking_witness",
  "omnipack_delivered_ambiguous_tracking_witness",
]);

const MANUAL_REVIEW_REASONS = new Set<OmnipackReconciliationDomainReason>([
  "commerce_fulfillment_not_found",
  "commerce_fulfillment_provider_stock_consumed_requires_label",
  "tracking_reference_owned_by_another_order",
  "tracking_reference_owned_by_another_parcel",
  "commerce_fulfillment_tracking_ref_conflict",
  "commerce_fulfillment_tracking_after_delivered_forbidden",
  "omnipack_dispatch_ref_ambiguous_parcel",
  "omnipack_delivered_without_tracking_witness",
  "omnipack_delivered_ambiguous_tracking_witness",
]);

export class OmnipackReconciliationWriteError extends Error {
  constructor(
    readonly operation: OmnipackReconciliationWriteOperation,
    readonly code: string,
    readonly domainReason: OmnipackReconciliationDomainReason | null,
  ) {
    super(`omnipack_reconciliation_${operation}_write_failed:${code}:${domainReason ?? "unclassified"}`);
    this.name = "OmnipackReconciliationWriteError";
  }
}

export function omnipackReconciliationWriteError(
  operation: OmnipackReconciliationWriteOperation,
  error: { code?: string; message?: string },
): OmnipackReconciliationWriteError {
  return new OmnipackReconciliationWriteError(
    operation,
    error.code ?? "unknown",
    knownReason(error.message),
  );
}

export function isOmnipackReconciliationManualReviewError(
  error: unknown,
): error is OmnipackReconciliationWriteError & { domainReason: OmnipackReconciliationDomainReason } {
  return error instanceof OmnipackReconciliationWriteError &&
    error.domainReason !== null &&
    MANUAL_REVIEW_REASONS.has(error.domainReason);
}

export async function quarantineOmnipackReconciliationStateConflict(
  error: unknown,
  recordId: string,
  fulfilment: OmnipackReconciliationFulfilment,
  recordQuarantine: OmnipackReconciliationPort["recordQuarantine"],
  result: OmnipackReconciliationResult,
): Promise<unknown | null> {
  const domainReason = error instanceof OmnipackDeliveredWithoutTrackingWitnessError
    ? error.reason
    : isOmnipackReconciliationManualReviewError(error)
      ? error.domainReason
      : null;
  if (!domainReason) return error;
  try {
    const quarantine = await recordQuarantine({
      idempotencyKey: `omnipack-reconciliation:${recordId}:state-conflict:${domainReason}`,
      fulfilment,
      reason: `omnipack_reconciliation_state_conflict:${domainReason}`,
    });
    if (quarantine.replayed) result.replayed += 1;
    result.quarantined += quarantine.replayed ? 0 : 1;
    result.stateConflicts += 1;
    return null;
  } catch (quarantineError) {
    return quarantineError;
  }
}

function knownReason(message: string | undefined): OmnipackReconciliationDomainReason | null {
  const value = message?.trim();
  if (!value) return null;
  if (KNOWN_REASONS.has(value as OmnipackReconciliationDomainReason)) {
    return value as OmnipackReconciliationDomainReason;
  }
  for (const reason of KNOWN_REASONS) {
    if (value.includes(reason)) return reason;
  }
  return null;
}
