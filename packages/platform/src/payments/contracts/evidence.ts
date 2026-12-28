import type { PaymentMethodLifecycleEvent } from "@openlup/core/payment";
import type { PaymentMethodHandoff, PaymentRefusalEnvelope } from "./adapter.js";

/** Configured integer-minor money; currency bytes pass through unchanged. */
export type PaymentMoney = { amountMinor: number; currency: string };
/** Exact attempt identity for readback, close and absence lookups. */
export type PaymentAttemptIdentity = {
  provider: string;
  /** Null permits an exact intent lookup when dispatch acknowledgement was lost. */
  providerPaymentRef: string | null;
  intentRef: string;
  attemptRef: string;
};
type VerifiedIdentity = {
  provider: string;
  /** Adapter-derived; includes outcome/status class, never transaction identity alone. */
  providerEventId: string;
  /** Provider-asserted time or null; never substitute receipt time. */
  providerOccurredAt: string | null;
  /** Stable normalized evidence fingerprint; excludes receipt time and secrets. */
  fingerprint: string;
  /** Adapter-filtered provider facts for host audit/repair readers. Never raw bodies,
   * transient secrets, handoffs or customer authorization; excluded from identity/fingerprint.
   * Typed evidence takes precedence over overlapping audit facts. */
  providerAuditPayload?: Readonly<Record<string, unknown>>;
  /** Optional provider-declared acknowledgement body (for example `"TRUE"`). */
  responseBody?: string;
  /** Optional MIME type when `responseBody` is declared (for example `"text/plain; charset=utf-8"`). */
  contentType?: string;
};

/** Original payment money and stable operation identity accompany every reversal. */
export type PaymentRefundObservation = {
  operationId: string;
  originalPaymentMoney: PaymentMoney;
} & (
  | { kind: "cumulative-snapshot"; refundedMoney: PaymentMoney }
  | { kind: "event-delta"; refundedMoney: PaymentMoney }
  | { kind: "full-reversal"; reason: "refund" | "chargeback" }
);

/** Type-only policy: require-evidence is default; legacy behavior needs explicit opt-in. */
export type RefundEvidencePolicy = "require-evidence" | "legacy-assume-full";

export type VerifiedReusableMethod = {
  providerCustomerRef?: string | null;
  providerMethodRef: string;
  providerMandateRef?: string | null;
  methodKind: string;
  status: "pending_verification" | "active" | "inactive" | "expired" | "revoked";
  consentSnapshot?: Record<string, unknown>;
  expiresAt?: string | null;
};

/** Verified money facts; authorization alone is never settled money. */
export type VerifiedPaymentEvidence = VerifiedIdentity & {
  kind: "money";
  reusableMethod?: VerifiedReusableMethod;
  providerPaymentRef: string;
  intentRef: string | null;
  /** Null unless the provider authenticated an attempt row's uuid; the exact payment id finds
   * the attempt. Another text is stored with the evidence and does not select an attempt. */
  attemptRef: string | null;
  outcome: "succeeded" | "failed" | "pending" | "refunded" | "disputed";
  money: PaymentMoney | null;
  /** Attests that a verified success used the provider’s collected-money field. Excluded from event identity. */
  capturedAmountBasis?: "provider_capture_v1";
  /** Receipt lookup only for a verified event whose prior normalization used different money. */
  historicalCaptureFingerprint?: string;
  refusal?: PaymentRefusalEnvelope;
  refund?: PaymentRefundObservation;
};

/**
 * Method lifecycle facts, separate from the money-outcome union; setup is never money success.
 * Outcomes follow the core method lifecycle kinds plus setup failure and required customer action.
 */
export type VerifiedMethodEvidence = VerifiedIdentity & {
  kind: "method";
  outcome: "registered" | "updated" | "revoked" | "expired" | "suspended" | "failed" | "requires-action";
  methodLifecycle?: PaymentMethodLifecycleEvent;
  /** Registration facts only. The host resolves client/subscription ownership. */
  reusableMethod?: VerifiedReusableMethod;
  /** Provider customer reference carried by the signed method or setup payload, when present. */
  providerCustomerRef?: string | null;
  methodRef: string;
  setupRef: string | null;
  intentRef: string | null;
};

/** Verification uses injected I/O and original bytes; never reserialize rawBody. */
export interface PaymentVerifyNormalizePort {
  verifyAndNormalize(input: {
    rawBody: Uint8Array;
    headers: Readonly<Record<string, string | readonly string[] | undefined>>;
    /** Freshness only; never part of identity or fingerprint. */
    receivedAt: string;
  }): Promise<VerifiedPaymentEvidence | VerifiedMethodEvidence | {
    kind: "refusal";
    reason: "signature" | "stale" | "malformed" | "unsupported-event";
  }>;
}

/** Existing purpose bytes are preserved for reference reconciliation callers. */
export type ProviderReadPurpose = "active_checkout" | "recovery";

/** Absence requires a complete bounded lookup of exact identity and configured money. */
export type PaymentAbsenceEnvelope = {
  identity: PaymentAttemptIdentity;
  expectedMoney: PaymentMoney;
} & (
  | { kind: "absent"; evidence: { exact: true; complete: true; lookupReference: string } }
  | { kind: "unknown"; reason: "timeout" | "truncated" | "indeterminate" }
  | { kind: "unsupported" }
);

export type PaymentReadbackDiagnostic = "identity_mismatch" | "money_mismatch" | "capture_review";

/** Unknown is neither absence nor unsupported. Timeout/truncation stays unknown. */
export type PaymentReadbackEnvelope = {
  identity: PaymentAttemptIdentity;
  expectedMoney: PaymentMoney;
  purpose: ProviderReadPurpose;
} & (
  | { kind: "succeeded" | "failed" | "pending"; observedMoney: PaymentMoney; providerOccurredAt: string | null;
      capturedAmountBasis?: VerifiedPaymentEvidence["capturedAmountBasis"];
      providerAccountRef?: string;
      /** The local payment intent that the provider's own record names. Never copy it from the request: without it, a payment
       * that a person looked up is not proved to belong to this order. */
      intentRef?: string;
      /** The provider did not end this payment. It can still succeed, also when `kind` is `failed`. */
      unfinished?: true;
      refusal?: PaymentRefusalEnvelope; handoff?: PaymentMethodHandoff }
  | { kind: "unknown"; reason: "timeout" | "truncated" | "indeterminate"; diagnostic?: PaymentReadbackDiagnostic }
  | { kind: "absent"; evidence: Extract<PaymentAbsenceEnvelope, { kind: "absent" }>["evidence"] }
  | { kind: "unsupported" }
);

/** Exact readback of one attempt; a browser return or provider silence is never money truth. */
export interface PaymentReadbackPort {
  readPayment(input: {
    identity: PaymentAttemptIdentity;
    expectedMoney: PaymentMoney;
    purpose: ProviderReadPurpose;
    /** Opt in to allowlisted diagnostics on an inconclusive recovery read. */
    includeDiagnostic?: true;
  }): Promise<PaymentReadbackEnvelope>;
  /** Present only when capabilities declare close supported; returns the post-close readback. */
  close?(input: {
    identity: PaymentAttemptIdentity;
    expectedMoney: PaymentMoney;
    purpose: ProviderReadPurpose;
  }): Promise<PaymentReadbackEnvelope>;
  /** An independently verified closed, unpaid test renewal. Never substitute ordinary close.
   * Check the complete set of remote payment references before calling this once per refusal. */
  closeDeclinedRenewal?(input: {
    identity: PaymentAttemptIdentity;
    expectedMoney: PaymentMoney;
    accountRef: string;
    orderRef: string;
    fingerprint: string;
    customerRef: string;
    methodRef: string;
    failureClass: "soft_retryable" | "soft_retry_delayed";
    /** Recheck this claim and mandate after the read and immediately before cancellation. */
    stillAuthorized(): Promise<boolean>;
  }): Promise<"closed_zero" | "unknown">;
  /**
   * The payments that the provider holds for one local payment intent and one provider customer. Read them from a list that
   * shows a new payment at once, not from a search index that can lag. `complete` is true only when the answer covers every
   * payment of this customer: only then does a missing payment prove that the provider never took it.
   */
  findPayments?(input: { intentRef: string; customerRef: string }): Promise<{ complete: boolean; providerPaymentRefs: readonly string[] }>;
}

/** Present only when capabilities declare exact absence supported. */
export interface PaymentAbsencePort {
  proveAbsence(input: {
    identity: PaymentAttemptIdentity;
    expectedMoney: PaymentMoney;
  }): Promise<PaymentAbsenceEnvelope>;
}

/** Transport-neutral acknowledgement; hosts write their own HTTP response. */
export type PaymentIngressResult = {
  status: 200 | 400 | 409 | 503;
  data: Record<string, unknown>;
  /** Optional provider-declared acknowledgement body (e.g. `"TRUE"`). */
  responseBody?: string;
  /** Optional MIME type when `responseBody` is set (e.g. `"text/plain; charset=utf-8"`). */
  contentType?: string;
};

/** Transport-neutral acknowledgement; hosts write their own HTTP response. */
export interface PaymentIngressPort {
  receive(input: Parameters<PaymentVerifyNormalizePort["verifyAndNormalize"]>[0]): Promise<PaymentIngressResult>;
}
