import { stripeFailureEvidence } from "./stripeFailureEvidence.js";
import { evidenceRecord, failureEvidencePayload, type PaymentFailureEvidence } from "./paymentFailureEvidence.js";
import type { PaymentExecutionResult } from "./donorContracts.js";
import { stripeRefusalSignals } from "./declineFailureHints.js";

/**
 * Normalization of a refusal the provider throws instead of returning.
 *
 * Split from the execution adapter because it is a different job: the adapter
 * creates intents and reports what came back, this reads an exception and
 * decides whether it is evidence of a refusal at all — the decision that keeps a
 * possibly-paid charge out of the terminal `failed` path.
 */

/**
 * The provider's error type for an issuer refusal, spelled exactly as the SDK
 * sets it. Exported so the decline branch and its proofs cannot drift apart.
 */
export const PROVIDER_DECLINE_ERROR_TYPE = "StripeCardError";

/** Used when the provider refuses without naming a code of its own. */
const UNSPECIFIED_DECLINE_CODE = "provider_declined";

/** What the adapter learned from a refusal: the fact itself plus its correlation handle. */
export interface ExecutionDecline {
  diagnosticFailureEvidence?: PaymentFailureEvidence;
  decline: NonNullable<PaymentExecutionResult["providerDecline"]>;
  /** The intent the provider had already created, when the refusal names one. */
  providerAttemptId: string | null;
  providerStatus: string | null;
}

/** The half of an execution result a refusal determines; the adapter owns the rest. */
type DeclinedExecutionFacts = Omit<PaymentExecutionResult, "provider" | "requestPayload">;

/**
 * Reads an issuer refusal out of a thrown provider error, or returns null.
 *
 * Deliberately narrow: only the provider's own refusal type qualifies. Codes
 * alone would not — an infrastructure error can also carry a `code`, and
 * treating one as a decline would apply a terminal `failed` result to a charge
 * that may have gone through.
 */
export function declineFromError(error: unknown, request?: { paymentMethodRef?: string | null; amountMinor: number; currency: string }): ExecutionDecline | null {
  if (!error || typeof error !== "object") return null;
  const raw = error as Record<string, unknown>;
  if (raw.type !== PROVIDER_DECLINE_ERROR_TYPE) return null;
  const intent = raw.payment_intent && typeof raw.payment_intent === "object"
    ? raw.payment_intent as Record<string, unknown>
    : null;
  const evidence = stripeFailureEvidence(raw, { source: "execution" });
  if (!evidence?.refusalVerified || intent?.status === "canceled") return null;
  if (request) {
    if ((intent?.amount != null && intent.amount !== request.amountMinor)
      || (intent?.currency != null && String(intent.currency).toUpperCase() !== request.currency.toUpperCase())) return null;
    for (const method of [raw.payment_method, intent?.payment_method, evidenceRecord(intent?.last_payment_error).payment_method]) {
      const id = typeof method === "string" ? method : evidenceRecord(method).id;
      if (id && request.paymentMethodRef && id !== request.paymentMethodRef) return null;
    }
  }
  const code = evidence.code ?? UNSPECIFIED_DECLINE_CODE;
  const declineCode = evidence.declineCode;
  const { neutralReasonHints, adviceCode } = stripeRefusalSignals(code, declineCode, intent?.status, evidence.adviceCode);
  return {
    diagnosticFailureEvidence: evidence,
    decline: {
      code,
      // Reserved for a payer bank that cannot hold a reusable mandate at all.
      // A refused charge on an already-registered method proves the opposite,
      // so this rail never claims it.
      mandateUnsupported: false,
      ...(declineCode ? { declineCode } : {}),
      ...(adviceCode ? { adviceCode } : {}),
      ...(neutralReasonHints.length > 0 ? { neutralReasonHints } : {}),
    },
    providerAttemptId: intent ? readOptionalString(intent, "id") ?? null : null,
    providerStatus: intent ? readOptionalString(intent, "status") ?? null : null,
  };
}

/**
 * Turns a refusal into attempt facts, DELIBERATELY without a correlation handle.
 *
 * `attemptStatus` stays non-terminal by contract — only the control plane makes
 * terminal transitions, and it does so from `providerDecline`.
 *
 * The refused intent's id is reported ONLY inside `responsePayload`, never as
 * `providerAttemptId`. That is not an oversight: event ingest matches a callback
 * to an attempt by `provider_attempt_id`, and the control plane's failed branch
 * has no guard against applying `failed` to an already-failed intent. So a
 * correlation handle would let the provider's later failure callback re-apply the
 * same refusal under its own idempotency key — advancing the retry ladder a
 * second rung, rewriting the failure reason, and sending the customer a second
 * dunning email minutes after the first. Until that branch is idempotent
 * (planned PR-0c), a refusal this rail already reported must stay uncorrelated,
 * and the callback must stay inert. A retry reads the stored id to close the
 * refused intent before it charges again.
 */
export function declinedExecutionFacts(declined: ExecutionDecline): DeclinedExecutionFacts {
  const { decline, providerAttemptId, providerStatus } = declined;
  return {
    providerAttemptId: null,
    providerSessionId: null,
    attemptStatus: "processing",
    nextActionKind: null,
    providerDecline: decline,
    clientSecret: null,
    customerProviderRef: null,
    paymentMethodRef: null,
    // This rail already reported the refusal synchronously; the callback that
    // repeats it must not be waited for, and must not be able to land twice.
    webhookExpected: false,
    recoveryRequired: false,
    responsePayload: {
      // Stored on the attempt, and no ingest matcher joins on it. A retry closes
      // the refused intent by this id, and an operator can trace it by hand.
      providerStatus,
      providerAttemptId,
      providerDeclined: true,
      ...failureEvidencePayload(declined.diagnosticFailureEvidence),
      // Codes only, never the provider's message: that text is free-form and can
      // carry payer-identifying detail, and this payload is persisted and logged.
      providerErrorCodes: [decline.code, decline.declineCode, decline.adviceCode].filter(
        (code): code is string => Boolean(code),
      ),
    },
  };
}

function readOptionalString(value: Record<string, unknown>, key: string): string | undefined {
  const raw = value[key];
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}
