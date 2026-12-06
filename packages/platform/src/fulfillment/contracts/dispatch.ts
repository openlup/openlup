type DeliveryKind = "parcel-locker" | "courier";
type PickupPoint = { id: string; provider: string; name: string; address: { line1: string; postalCode: string; city: string; country: string } };
export interface FulfillmentSelection {
  providerRef: string | null;
  carrierRef: string | null;
  serviceRef: string | null;
  deliveryKind: DeliveryKind;
  pickupPoint: PickupPoint | null;
}
export const FULFILLMENT_REFUSAL_REASONS = Object.freeze([
  "dispatch_reservations_not_recorded", "order_mode_unproven", "payment_not_succeeded", "subscription_cycle_not_paid", "not_dispatchable",
  "selection_required", "provider_mismatch", "carrier_service_required", "disabled", "not_ready", "unsupported", "withheld", "claim_conflict",
  "contact_stale", "stock_contention", "local_missing", "io_failure", "malformed", "untrusted", "unsupported_event", "stale", "missing_correlation",
  "provider_reservations_unsupported", "stock_consumption_policy_unsupported", "stock_movements_unsupported", "independent_split_unsupported",
  "pickup_point_delivery_unsupported", "label_create_unsupported", "label_void_unsupported", "provider_cancel_unsupported", "label_format_unsupported",
  "provider_proof_requires_acknowledgement", "succeeded_provider_attempt_exists", "replacement_dispatch_not_composed",
] as const);
export interface FulfillmentRefusal {
  reason: typeof FULFILLMENT_REFUSAL_REASONS[number];
  phase: "selection" | "prepare" | "claim" | "begin" | "dispatch" | "acknowledge" | "verify" | "normalize" | "apply" | "readback" | "sync";
  retryable: boolean;
}
/** Frozen domain input. Native preparation keeps a private erasable parcel contact; only allowlisted mapped items enter dispatch evidence. Credentials stay in adapter closures. */
export interface FulfillmentDispatchRequest {
  requestKey: string;
  fulfillmentRef: string;
  orderRef: string;
  orderNumber: string | null;
  parcelRef: string | null;
  /** Native parcel ordinal; adapters own any provider-facing number format. */
  parcelSequenceNo?: number;
  contactRevision: { schemaVersion: number; source: string; revision: number };
  recipient: { name: string | null; email: string | null; phone: string | null; line1: string; line2: string | null; city: string; subdivision?: string | null; postalCode: string; country: string; deliveryInstructions: string | null; courierInstructions: string | null };
  lines: readonly { skuRef: string; title: string | null; quantity: number; productRef: string | null; packRef: string | null; lotRef?: string | null; expirationDate?: string | null }[];
  selection: FulfillmentSelection;
}
/** Allowlisted durable evidence; fingerprint commits to actual adapter command bytes. */
export interface DispatchEvidence {
  redactedFieldCount?: number;
  commandFingerprint: string;
  contactRevision: FulfillmentDispatchRequest["contactRevision"];
  providerRef: string;
  carrierRef: string | null;
  serviceRef: string | null;
  transcript?: {
    itemCount: number;
    items: readonly { skuRef: string; quantity: number; lotRef: string | null; expirationDate: string | null }[];
    deliveryKind: DeliveryKind; pickupPointRef: string | null;
    /** Count of populated reference/date fields redacted by the durable projection. */
    redactedFieldCount?: number;
  };
  mapping?: { source: "dispatch_worker"; mode: "shadow" | "stage" | "live"; shadowMode: boolean };
}
export interface FulfillmentOperationError {
  redactedFieldCount?: number;
  code: string; status: number | null; retryable: boolean; mayHaveSucceeded: boolean;
  /** Whether provider submission was attempted; absent means unknown, never proven false. */
  submissionAttempted?: boolean;
  /** Whether the HTTP response body was read, including empty or malformed JSON; absent means no body-read evidence. */
  responseBodyRead?: boolean;
  /** Machine cause only; never an arbitrary exception message. */
  cause?: string;
}
export type FulfillmentDispatchResult = ({ error?: FulfillmentOperationError; redactedFieldCount?: number } & (
  | { kind: "accepted"; externalRef: string; evidence: DispatchEvidence; providerAttemptKey: string; labelKey: string; /** Neutral alias; when supplied, must equal labelKey byte-for-byte. */ receiptKey?: string; recovery?: { source: "persisted_acceptance"; proof: "persisted_external_ref"; noProviderPost: true } }
  | { kind: "not_dispatched"; effectMayHaveSucceeded: false; refusal: FulfillmentRefusal }
  | { kind: "unknown"; effectMayHaveSucceeded: true; refusal: FulfillmentRefusal }));
export type FulfillmentDispatchPrepareResult =
  | { kind: "prepared"; evidence: DispatchEvidence }
  | { kind: "refused"; refusal: FulfillmentRefusal };
export interface FulfillmentDispatchPort {
  /**
   * Without external submission, build the actual command and fingerprint its bytes
   * before store claim/begin. Return only sanitized evidence; keep the raw command
   * transient inside the adapter. Refuse not_dispatchable or the exact selection
   * refusal when preparation cannot proceed. A contact_stale remap requires a new
   * prepare of the rebuilt request/command before another claim/begin.
   */
  prepare(request: FulfillmentDispatchRequest): Promise<FulfillmentDispatchPrepareResult>;
  /**
   * Send exactly the prepared command identified by this evidence. Never silently
   * rebuild a different command; absent/mismatched preparation refuses before I/O.
   * Absent/mismatched preparation: not_dispatchable, phase dispatch, retryable false.
   * Unknown submission outcomes require readback, never blind re-submission.
   */
  dispatch(request: FulfillmentDispatchRequest, evidence: DispatchEvidence): Promise<FulfillmentDispatchResult>;
}
