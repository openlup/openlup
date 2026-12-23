import type { PaymentAdapterConformanceSubject } from "./contracts/conformance.js";
import type { PaymentAttemptPort, PaymentExecutionEnvelope } from "./contracts/adapter.js";
import type { ScriptedPaymentOutcome } from "./testing/index.js";
import type { PaymentMoney, PaymentVerifyNormalizePort } from "./contracts/evidence.js";

export type PaymentWebhookFixture = {
  input: Parameters<PaymentVerifyNormalizePort["verifyAndNormalize"]>[0];
  expected: Awaited<ReturnType<PaymentVerifyNormalizePort["verifyAndNormalize"]>>;
};
export type PaymentTransportScenario = "timeout-before-dispatch" | "provider-5xx-before-dispatch"
  | "timeout-after-dispatch" | "redelivery-409";

export type PaymentTransportFixture = {
  execute: () => Promise<PaymentExecutionEnvelope>;
  /** The injected scripted fake's log: the runner checks the intended fault ran. */
  calls: readonly { kind: ScriptedPaymentOutcome<unknown>["kind"] }[];
};

/** Adapter authors supply signed original bytes and bind the shared scripted fake
 * to their injected client. Each transport callback must execute the real adapter.
 * These offline probes establish no durable-store or provider qualification.
 */
export interface PaymentAdapterSafetyScenarios {
  /** Count every injected-client invocation at entry, before parsing or assertions. */
  providerRequests: () => number;
  transport: Record<PaymentTransportScenario, PaymentTransportFixture>;
  /** Successful executions demonstrate every declared currency and capture flow's handoff, plus an
   * unattended attempt (or a refused invocation when unattended is unsupported). */
  capabilityInputs: readonly Parameters<PaymentAttemptPort["execute"]>[0][];
  /** An otherwise valid request with a currency outside the declared set. */
  unsupportedCurrencyInput: Parameters<PaymentAttemptPort["execute"]>[0];
  /** Omit required payer/method context; adapters with required context must supply it. */
  missingRequiredInput?: Parameters<PaymentAttemptPort["execute"]>[0];
  webhooks: Record<"valid" | "duplicate" | "signatureMismatch" | "partialAmount" | "zeroAmount"
    | "missingAmount" | "missingCurrency" | "chargeback", PaymentWebhookFixture>;
  partialMoney: PaymentMoney;
}

/** Purchases as the starter makes them. The runner builds every payment input itself. */
export interface PaymentStarterScenario {
  /** The provider's signed success event for the payment that `execution` started, as original bytes. */
  successEvent: (execution: PaymentExecutionEnvelope) => PaymentWebhookFixture["input"] | Promise<PaymentWebhookFixture["input"]>;
  /** The attempt identifier in the last payment request to the provider, or why the provider cannot carry it. */
  attemptIdSent: (() => string | null) | { unsupported: string };
}

/** Existing baseline callers remain valid; supply safety for the complete kit. */
export type PaymentAdapterTestSubject = PaymentAdapterConformanceSubject & {
  verification: readonly PaymentWebhookFixture[];
  safety?: PaymentAdapterSafetyScenarios;
  /** Shows that the adapter can sell and renew in the starter. Without it the runner lists the subject in `withoutStarter`. */
  starter?: PaymentStarterScenario;
};
