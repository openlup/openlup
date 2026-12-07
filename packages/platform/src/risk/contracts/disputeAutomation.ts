export type DisputeStatus =
  | "open"
  | "evidence_submitted"
  | "won"
  | "lost"
  | "closed";

export type DisputeSubmissionOutcome = "submitted" | "refused";

export type DisputeEvidenceKind =
  | "order_receipt"
  | "delivery_confirmation"
  | "customer_communication"
  | "refund_policy"
  | "terms_acceptance"
  | "other";

export interface DisputeAutomationCapabilities {
  readonly providerKind: string;
  readonly supportsEvidenceSubmission: boolean;
  readonly supportsAutoRepresentment: boolean;
  readonly supportsStatusSync: boolean;
}

export interface DisputeEvidenceItem {
  readonly kind: DisputeEvidenceKind;
  readonly description: string;
  readonly contentReference?: string;
}

export interface DisputeSubmissionRequest {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly paymentDisputeId: string;
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly reasonCode: string;
  readonly evidence?: readonly DisputeEvidenceItem[];
  readonly dueByIso?: string;
  readonly signal?: AbortSignal;
}

export type DisputeSubmissionResult =
  | {
      readonly outcome: "submitted";
      readonly disputeReference: string;
      readonly status: DisputeStatus;
      readonly retryable: false;
      readonly replayed?: boolean;
    }
  | {
      readonly outcome: "refused";
      readonly disputeReference?: string;
      readonly status?: DisputeStatus;
      readonly retryable: boolean;
      readonly reasonCodes?: readonly string[];
      readonly message?: string;
    };

export interface DisputeStatusRequest {
  readonly disputeReference: string;
  readonly signal?: AbortSignal;
}

export type DisputeStatusResult =
  | {
      readonly outcome: "found";
      readonly disputeReference: string;
      readonly status: DisputeStatus;
      readonly updatedAtIso?: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "not_found" | "refused";
      readonly disputeReference?: string;
      readonly status?: DisputeStatus;
      readonly retryable: boolean;
      readonly message?: string;
    };

export interface DisputeAutomationPort {
  capabilities(): DisputeAutomationCapabilities;
  submitDispute(request: DisputeSubmissionRequest): Promise<DisputeSubmissionResult>;
  getDisputeStatus(request: DisputeStatusRequest): Promise<DisputeStatusResult>;
}
