export type ReturnStatus =
  | "requested"
  | "approved"
  | "label_issued"
  | "in_transit"
  | "received"
  | "inspected"
  | "refunded"
  | "rejected"
  | "cancelled";

export type ReturnFailureReason =
  | "invalid_input"
  | "not_found"
  | "already_cancelled"
  | "not_cancellable"
  | "unsupported_country"
  | "rate_limited"
  | "provider_unavailable"
  | "provider_rejected"
  | "configuration_error";

export type ReturnResolution = "refund" | "exchange" | "store_credit";

export interface ReturnsPortCapabilities {
  readonly providerKind: string;
  readonly supportsRmaCreate: boolean;
  readonly supportsReturnLabel: boolean;
  readonly supportsExchange: boolean;
  readonly supportsInspectionWebhook: boolean;
  readonly supportedCountries?: readonly string[];
}

export interface ReturnLineItem {
  readonly sku: string;
  readonly quantity: number;
  readonly reason: string;
  readonly note?: string;
  readonly exchangeSku?: string;
}

export interface CreateReturnRequest {
  readonly idempotencyKey: string;
  readonly orderRef: string;
  readonly items: readonly ReturnLineItem[];
  readonly countryCode?: string;
  readonly customerEmail?: string;
  readonly resolution?: ReturnResolution;
  readonly signal?: AbortSignal;
}

export type CreateReturnResult =
  | {
      readonly outcome: "created";
      readonly rmaReference: string;
      readonly rmaNumber?: string;
      readonly status: ReturnStatus;
      readonly labelUrl?: string;
      readonly portalUrl?: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly reason: ReturnFailureReason;
      readonly message: string;
      readonly retryable: boolean;
      readonly status?: ReturnStatus;
    };

export interface GetReturnStatusRequest {
  readonly rmaReference: string;
  readonly signal?: AbortSignal;
}

export type GetReturnStatusResult =
  | {
      readonly outcome: "found";
      readonly rmaReference: string;
      readonly rmaNumber?: string;
      readonly status: ReturnStatus;
      readonly updatedAtIso?: string;
      readonly labelUrl?: string;
      readonly portalUrl?: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly reason: ReturnFailureReason;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface CancelReturnRequest {
  readonly rmaReference: string;
  readonly idempotencyKey: string;
  readonly reason?: string;
  readonly signal?: AbortSignal;
}

export type CancelReturnResult =
  | {
      readonly outcome: "cancelled";
      readonly rmaReference: string;
      readonly status: "cancelled";
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly reason: ReturnFailureReason;
      readonly message: string;
      readonly retryable: boolean;
    };

export interface ReturnsPort {
  capabilities(): ReturnsPortCapabilities;
  createReturn(request: CreateReturnRequest): Promise<CreateReturnResult>;
  getReturnStatus(request: GetReturnStatusRequest): Promise<GetReturnStatusResult>;
  cancelReturn?(request: CancelReturnRequest): Promise<CancelReturnResult>;
}
