export type ExternalFraudDecision = "approve" | "review" | "decline";

export type ExternalFraudEvaluationOutcome = "evaluated" | "refused";

export type ExternalFraudEvaluationPhase = "pre_auth" | "post_auth";

export type ExternalFraudOutcomeKind =
  | "approved"
  | "declined"
  | "cancelled"
  | "fulfilled"
  | "refunded"
  | "chargeback";

export interface ExternalFraudCapabilities {
  readonly providerKind: string;
  readonly supportsPreAuth: boolean;
  readonly supportsPostAuth: boolean;
  readonly supportsGuarantee: boolean;
  readonly supportsAsyncWebhook: boolean;
}

export interface ExternalFraudAddress {
  readonly countryCode: string;
  readonly postalCode?: string;
  readonly city?: string;
  readonly subdivision?: string;
}

export interface ExternalFraudLineItem {
  readonly sku: string;
  readonly quantity: number;
  readonly unitAmountMinor: number;
  readonly category?: string;
}

export interface ExternalFraudEvaluationRequest {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly amountMinor: number;
  readonly currencyCode: string;
  readonly phase: ExternalFraudEvaluationPhase;
  readonly customerId?: string;
  readonly customerEmailHash?: string;
  readonly ipAddressHash?: string;
  readonly billingAddress?: ExternalFraudAddress;
  readonly shippingAddress?: ExternalFraudAddress;
  readonly paymentMethodKind?: string;
  readonly items?: readonly ExternalFraudLineItem[];
  readonly metadata?: Readonly<Record<string, string | number | boolean>>;
  readonly signal?: AbortSignal;
}

export type ExternalFraudEvaluationResult =
  | {
      readonly outcome: "evaluated";
      readonly decision: ExternalFraudDecision;
      readonly score?: number;
      readonly reasonCodes: readonly string[];
      readonly guaranteeEligible?: boolean;
      readonly providerReference?: string;
      readonly retryable: false;
    }
  | {
      readonly outcome: "refused";
      readonly decision?: ExternalFraudDecision;
      readonly score?: number;
      readonly reasonCodes: readonly string[];
      readonly guaranteeEligible?: boolean;
      readonly providerReference?: string;
      readonly retryable: boolean;
      readonly message?: string;
    };

export interface ExternalFraudOutcomeReport {
  readonly idempotencyKey: string;
  readonly orderId: string;
  readonly providerReference?: string;
  readonly outcomeKind: ExternalFraudOutcomeKind;
  readonly occurredAtIso: string;
  readonly reasonCode?: string;
  readonly signal?: AbortSignal;
}

export interface ExternalFraudOutcomeReportResult {
  readonly outcome: "recorded" | "refused";
  readonly retryable?: boolean;
  readonly message?: string;
}

export interface ExternalFraudPort {
  capabilities(): ExternalFraudCapabilities;
  evaluateOrder(request: ExternalFraudEvaluationRequest): Promise<ExternalFraudEvaluationResult>;
  reportOutcome?(request: ExternalFraudOutcomeReport): Promise<ExternalFraudOutcomeReportResult>;
}
