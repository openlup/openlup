import type { PaymentRecoveryAction } from "./handoff.js";
import type { ClaimedPaymentAttempt, PaymentProviderReconciliationProvider, ProviderReconciliationStatus, PaymentVerifyReadPort } from "./reconciliation.js";
import type { ProviderReadPurpose } from "./evidence.js";

export type { PaymentRecoveryAction, PaymentRepairMethodPort } from "./handoff.js";

export type CheckoutRecoveryPaymentResolution =
  | { kind: "paid" }
  | { kind: "retry_new" }
  | { kind: "resume_existing"; clientAction: PaymentRecoveryAction }
  | { kind: "awaiting_provider" }
  | { kind: "manual_review" };

export interface ProviderPaymentReferenceInput {
  providerAttemptId: string | null;
  providerSessionId: string | null;
  intentProviderPaymentId: string | null;
}

export interface ProviderRecoveryRead {
  status: ProviderReconciliationStatus;
  identityMatches: boolean;
  configuredMoneyMatches: boolean;
  manualReviewRequired: boolean;
  clientAction: PaymentRecoveryAction | null;
}

/**
 * Recovery is an explicit capability, not an optional method on generic
 * reconciliation providers. One read returns both PSP truth and any transient
 * buyer action, so a redeem never calls the provider twice.
 */
export interface PaymentProviderRecoveryProvider extends PaymentProviderReconciliationProvider {
  resolvePaymentReference(input: ProviderPaymentReferenceInput): string | null;
  readRecoveryPayment(input: {
    providerPaymentId: string;
    attempt: ClaimedPaymentAttempt;
    purpose?: ProviderReadPurpose;
  }): Promise<ProviderRecoveryRead>;
}

export interface CheckoutRecoveryPaymentResolver {
  resolve(input: {
    orderId: string;
    paymentIntentId: string | null;
    intentStatus?: string | null;
  }): Promise<CheckoutRecoveryPaymentResolution>;
}


export interface ActivePaymentActionAuthority {
  orderId: string;
  clientId: string;
  paymentIntentId: string;
  paymentAttemptId: string;
  executionRail: string;
}

export interface CheckoutActivePaymentActionResolver {
  readActiveAction(authority: ActivePaymentActionAuthority): Promise<PaymentRecoveryAction | null>;
}

export type CheckoutActionReadProvider = Pick<
  PaymentProviderRecoveryProvider,
  "resolvePaymentReference" | "readRecoveryPayment"
>;

/** Host-selected durable truth scope. Unsupported schema never opens a store. */
export interface PaymentServicesOptions {
  schema?: { truth: "supported" | "unsupported" };
  openTruth?: () => Promise<{
    port: import("./truth.js").PaymentTruthPort;
    close(): Promise<void>;
  }>;
}

export interface PaymentServices {
  run<T>(work: (port: import("./truth.js").PaymentTruthPort) => Promise<T>): Promise<T>;
}
