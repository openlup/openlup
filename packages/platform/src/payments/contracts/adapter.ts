import type {
  PaymentExecutionAttemptStatus,
  PaymentFailureClass,
  PaymentFailureHint,
  PaymentProviderCapabilityDescriptor,
  PaymentRetryAdviceCode,
  StoredMandateSnapshot,
} from "@openlup/core/payment";
import type { PaymentAbsencePort, PaymentMoney, PaymentReadbackPort, PaymentVerifyNormalizePort } from "./evidence.js";

/** Canonical payment method family identifiers supported across adapters. */
export type PaymentMethodFamily = "card" | "wallet" | "bank-redirect" | "one-time-code" | "ach";

declare const transientSecret: unique symbol;

/**
 * One-time customer authorization or opaque client handoff, held only in memory.
 * Never persist, log, fingerprint, or include in request/response diagnostics.
 * The host brands a value only at the transient client/server input boundary.
 */
export type TransientSecret = string & { readonly [transientSecret]: true };

/** Hosted navigation or client confirmation; opaque payloads are transient only. */
export type PaymentMethodHandoff =
  | { kind: "redirect"; url: string }
  | { kind: "client-confirmed"; payload: TransientSecret };

/** Only core neutral taxonomy crosses the adapter boundary; no provider prose. */
export interface PaymentRefusalEnvelope {
  code: PaymentFailureClass;
  hints: readonly PaymentFailureHint[];
  adviceCode?: PaymentRetryAdviceCode;
}

/**
 * A non-terminal attempt or synchronous decline; terminal money is evidence-owned.
 * Diagnostics must exclude transient secrets, handoff payloads, raw bodies and
 * provider prose. Persist only explicitly redacted request/response diagnostics.
 */
export interface PaymentExecutionEnvelope {
  outcome:
    | { kind: "attempt"; status: PaymentExecutionAttemptStatus }
    | { kind: "decline"; refusal: PaymentRefusalEnvelope };
  dispatch:
    | { kind: "dispatched"; providerPaymentRef: string }
    | { kind: "notDispatched"; evidence: { exact: true; phase: "before-dispatch"; reason: PaymentRefusalEnvelope } }
    | { kind: "unknown" };
  handoff?: PaymentMethodHandoff;
  diagnostics: Readonly<Record<string, string | number | boolean | null>>;
  /** Redacted execution facts for the prepared-attempt owner; handoffs stay transient. */
  persistence?: {
    providerSessionId: string | null;
    /** One of `redirect`, `3ds_challenge`, `qr_code`, `blik_code_prompt` or `sca_required`.
     * Null, and any other value, is derived from the handoff. */
    nextActionKind: string | null;
    requestPayload: Record<string, unknown>;
    responsePayload: Record<string, unknown>;
    customerProviderRef?: string | null;
    paymentMethodRef?: string | null;
    declineReason?: string;
  };
}

/** Host identity/key/fingerprint and configured integer-minor money pass verbatim.
 * Missing adapter-required input must refuse before dispatch with exact
 * notDispatched evidence (phase before-dispatch), never unknown or dispatched.
 */
export interface PaymentAttemptPort {
  validateInput(input: {
    attemptRef: string;
    intentRef: string;
    fingerprint: string;
    providerIdempotencyKey: string;
    money: { amountMinor: number; currency: string };
    mode: "live" | "test";
    purpose: "initial" | "renewal-unattended" | "recovery";
    /** Purchase context; unattended renewal always uses subscription_cycle. */
    orderMode?: "one_time" | "subscription_cycle";
    orderRef?: string;
    /** Selected by the host from the accepted purchase, never from browser input. */
    paymentScope?: { installationRef: string; accountRef: string; providerKey: string; channelKey: string;
      methodKey: string; mode: "test" | "live"; currency: string };
    clientId?: string;
    customerRef?: string;
    saveForFutureUse?: boolean;
    methodSelection?: { family: PaymentMethodFamily; channelRef?: string };
    /** Transient dispatch input only; never persist, audit, log or diagnose. */
    payer?: { email: string; name?: string };
    storedMethod?: { reference: string; mandate: StoredMandateSnapshot };
    /** Client-entered, server-submitted authorization; never persisted or echoed. */
    customerAuthorization?: TransientSecret;
  }): void;
  execute(input: Parameters<PaymentAttemptPort["validateInput"]>[0] & {
    /** Prepared attempt row, set by the payment rail and new for every attempt. Copy it to
     * provider metadata under `PAYMENT_ATTEMPT_METADATA_KEY`. It never proves a payment. */
    attemptId?: string;
  }): Promise<PaymentExecutionEnvelope>;
}

/** Platform overlay; the shared core descriptor remains unchanged. */
export interface PaymentAdapterCapabilities extends Omit<PaymentProviderCapabilityDescriptor, "captureFlows"> {
  captureFlows: readonly {
    kind: string;
    handoff: PaymentMethodHandoff["kind"] | "customer-authorization";
    methodFamilies: readonly PaymentMethodFamily[];
  }[];
  supportedCurrencies: readonly string[];
  unattended: "supported" | "unsupported";
  readback: "supported" | "unsupported";
  close: "supported" | "unsupported";
  exactAbsence: "supported" | "unsupported";
  refundObservation: "supported" | "unsupported";
  refundCreate: "supported" | "unsupported";
  authorizationCaptureSplit: "supported" | "unsupported";
}

/** Request to create a provider-side refund against a settled payment. */
export interface PaymentRefundCreateRequest {
  providerPaymentRef: string;
  providerIdempotencyKey: string;
  money: PaymentMoney;
  reason?: string;
}

/** Result of creating a provider-side refund; terminal money remains evidence-owned. */
export type PaymentRefundCreateResult =
  | {
      kind: "accepted";
      providerRefundRef: string;
      status: "pending" | "succeeded";
      money: PaymentMoney;
      diagnostics?: Readonly<Record<string, string | number | boolean | null>>;
    }
  | {
      kind: "refused";
      refusal: PaymentRefusalEnvelope;
      /** The provider says that the whole payment already went back to the customer. */
      alreadyRefunded?: true;
      diagnostics?: Readonly<Record<string, string | number | boolean | null>>;
    }
  | {
      kind: "unsupported";
    };

/**
 * What the provider holds for one earlier `createRefund` call. `absent` only when it lists every refund of the payment.
 * `failed` is final: the provider sent no money, or took it back, and will not try this refund again.
 */
export type PaymentRefundLookupResult =
  | { kind: "found"; providerRefundRef: string; status: "pending" | "succeeded" | "failed"; money: PaymentMoney }
  | { kind: "absent" }
  | { kind: "unknown" };

/** Request to capture funds against an existing payment authorization. */
export interface PaymentAuthorizationCaptureRequest {
  providerAuthorizationRef: string;
  providerIdempotencyKey: string;
  money: PaymentMoney;
  /** Optional authorized ceiling known to the host; captures exceeding it must refuse. */
  authorizedMoney?: PaymentMoney;
  finalCapture?: boolean;
}

/** Result of capturing a payment authorization; terminal money remains evidence-owned. */
export type PaymentAuthorizationCaptureResult =
  | {
      kind: "captured";
      providerCaptureRef: string;
      status: "pending" | "succeeded";
      money: PaymentMoney;
      diagnostics?: Readonly<Record<string, string | number | boolean | null>>;
    }
  | {
      kind: "refused";
      refusal: PaymentRefusalEnvelope;
      diagnostics?: Readonly<Record<string, string | number | boolean | null>>;
    }
  | {
      kind: "unsupported";
    };

/** The neutral bundle an adapter factory returns; optional ports match declared capabilities. */
export interface PaymentAdapter {
  /** Non-secret identity of the configured provider connection. */
  readonly accountScope?: Readonly<{ accountRef: string; mode: "test" | "live" }>;
  capabilities: PaymentAdapterCapabilities;
  attemptPort: PaymentAttemptPort;
  verifyPort: PaymentVerifyNormalizePort;
  readbackPort: PaymentReadbackPort;
  absencePort?: PaymentAbsencePort;
  methodPort?: import("./repair.js").PaymentRepairMethodPort;
  /** Present when capabilities.refundCreate === "supported". */
  createRefund?(request: PaymentRefundCreateRequest): Promise<PaymentRefundCreateResult>;
  /** Looks up an earlier `createRefund` call by its idempotency key after a lost reply. Reads only, never sends money. */
  findRefund?(request: Pick<PaymentRefundCreateRequest, "providerPaymentRef" | "providerIdempotencyKey">): Promise<PaymentRefundLookupResult>;
  /** Present when capabilities.authorizationCaptureSplit === "supported". */
  captureAuthorization?(request: PaymentAuthorizationCaptureRequest): Promise<PaymentAuthorizationCaptureResult>;
}

export type AdapterCaptureHandoff = PaymentMethodHandoff["kind"] | "customer-authorization";

export type CoreCapabilityOverrides = Partial<
  Pick<PaymentProviderCapabilityDescriptor, "captureFlows" | "payerContext">
>;

/** Single-source registry over composed payment adapters, projecting capabilities, handoffs, method repair and readback ports. */
export interface PaymentProviderRegistry {
  get(providerKind: string): PaymentAdapter | null;
  requireAdapter(providerKind: string): PaymentAdapter;
  kinds(): readonly string[];
  asCapabilityRegistry(
    overrides?: Readonly<Record<string, CoreCapabilityOverrides>>,
  ): import("@openlup/core/payment").PaymentProviderCapabilityRegistry;
  railHandoffKinds(providerKind: string): readonly PaymentMethodHandoff["kind"][];
  methodPort(providerKind: string): import("./repair.js").PaymentRepairMethodPort | null;
  readbackPorts(): Readonly<Record<string, PaymentReadbackPort>>;
}
