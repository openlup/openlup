import type { PaymentReadbackIdentityMismatch } from "../contracts/reconciliation.js";
import { stripeFailureEvidence, uncollectedInvalidRequest } from "./stripeFailureEvidence.js";
import { capturedAmountMinor } from "./intentMapper.js";
import { failureEvidencePayload } from "./paymentFailureEvidence.js";
import type {
  ProviderReconciliationStatus,
} from "./donorContracts.js";
import type {
  PaymentProviderRecoveryProvider,
  ProviderRecoveryAction,
} from "./donorContracts.js";
import { classifyDecline } from "./classifyDecline.js";
import { conflictsWithRefusal, stripeRefusalSignals } from "./declineFailureHints.js";
import { noIssuerWasAsked } from "./stripeIntentConfirmationEvidence.js";
import type { StripeIntentLike } from "./stripeSandboxPaymentExecutionAdapter.js";

export interface StripePaymentIntentReader {
  /** The host records the account bound to this client's installed credentials. */
  readonly ownAccountRef?: string;
  retrievePaymentIntent(paymentIntentId: string): Promise<StripeIntentLike>;
  cancelPaymentIntent?(paymentIntentId: string): Promise<StripeIntentLike>;
}

export interface StripePaymentIntentSearcher {
  /**
   * Search Stripe PaymentIntents by a metadata key/value pair (GET
   * /v1/payment_intents/search). Every intent the payment-control adapter
   * creates carries metadata.paymentIntentId = <local intent uuid>
   * (stripeSandboxPaymentExecutionAdapter metadataFor), so this is the
   * intent-correlated absence probe for prepared attempts that never recorded
   * a provider payment id.
   */
  searchPaymentIntentsByMetadata(input: {
    key: string;
    value: string;
    limit?: number;
  }): Promise<{ ids: string[] }>;
}

export interface StripePaymentReconciliationProviderOptions {
  /**
   * Stripe's PaymentIntent Search API (`GET /v1/payment_intents/search`) is
   * eventually consistent, so an empty search cannot prove payment absence.
   * Keep `false` (default) to leave stranded attempts in operator review; set
   * `true` only for explicit caller opt-in.
   */
  readonly allowEventuallyConsistentAbsenceSearch?: boolean;
  /** Report a verified uncollected invalid request as failed without retry advice. */
  readonly acceptUncollectedInvalidRequest?: boolean;
}

export function createStripePaymentReconciliationProvider(
  client: StripePaymentIntentReader & Partial<StripePaymentIntentSearcher>,
  options: StripePaymentReconciliationProviderOptions = {},
): PaymentProviderRecoveryProvider {
  const search = client.searchPaymentIntentsByMetadata?.bind(client);
  const cancel = client.cancelPaymentIntent?.bind(client);
  const ownAccountRef = client.ownAccountRef;
  const bindAccount = (status: ProviderReconciliationStatus): ProviderReconciliationStatus =>
    status.status === "succeeded" && typeof ownAccountRef === "string" && ownAccountRef.trim()
      ? { ...status, rawPayload: { ...status.rawPayload, providerAccountRef: ownAccountRef } }
      : status;
  return {
    resolvePaymentReference(input) {
      return input.providerAttemptId ?? input.intentProviderPaymentId ?? input.providerSessionId;
    },
    async readRecoveryPayment(input) {
      const intent = await client.retrievePaymentIntent(input.providerPaymentId);
      if (intent.id !== input.providerPaymentId) {
        return { status: normalizeStripeIntent({ id: intent.id, status: "unknown" }), identityMatches: false,
          configuredMoneyMatches: stripeConfiguredMoneyMatches(intent, input.attempt), manualReviewRequired: false, clientAction: null };
      }
      let status = bindAccount(normalizeStripeIntent(intent, options.acceptUncollectedInvalidRequest));
      let clientAction: ProviderRecoveryAction | null = null;
      if (status.status === "unknown" || intent.status === "processing" || intent.status === "requires_capture") {
        clientAction = null;
      } else if (input.purpose === "active_checkout" && noIssuerWasAsked(intent)) {
        clientAction = embeddedAction(intent.client_secret);
        // The status is lowered whether or not a form can be handed back. Our
        // inability to reopen the card panel is a fact about US; it is not an
        // issuer's refusal, and it must not be recorded as one.
        status = { ...status, status: "pending" };
      } else if (intent.status === "requires_action" || intent.status === "requires_confirmation") {
        clientAction = embeddedAction(intent.client_secret);
        // Global reconciliation treats requires_action as terminal for
        // off-session dunning. Buyer recovery is different: without a current
        // client secret it is uncertain, not permission to open a new intent.
        if (!clientAction || input.purpose === "active_checkout") {
          status = { ...status, status: "pending" };
        }
      }
      return {
        status,
        identityMatches: true,
        configuredMoneyMatches: stripeConfiguredMoneyMatches(intent, input.attempt),
        manualReviewRequired: false,
        clientAction,
      };
    },
    async readPayment(input) {
      const intent = await client.retrievePaymentIntent(input.providerPaymentId);
      return bindAccount(readStripeIntentStatus(intent, input.providerPaymentId, input.purpose, options.acceptUncollectedInvalidRequest));
    },
    ...(cancel
      ? {
        async closePayment(input): Promise<ProviderReconciliationStatus> {
          return readStripeIntentStatus(await cancel(input.providerPaymentId), input.providerPaymentId);
        },
      }
      : {}),
    ...(search && options.allowEventuallyConsistentAbsenceSearch === true
      ? {
        async findPaymentByLocalIntent(input): Promise<"found" | "absent"> {
          const result = await search({
            key: "paymentIntentId",
            value: input.attempt.paymentIntentId,
            limit: 1,
          });
          return result.ids.length > 0 ? "found" : "absent";
        },
      }
      : {}),
  };
}

export function readStripeIntentStatus(
  intent: StripeIntentLike,
  providerPaymentId: string,
  purpose?: string,
  acceptUncollectedInvalidRequest?: boolean,
): ProviderReconciliationStatus {
  if (intent.id !== providerPaymentId) {
    throw Object.assign(new Error("stripe_readback_payment_identity_mismatch"), {
      code: "provider_payment_identity_mismatch",
    } satisfies PaymentReadbackIdentityMismatch);
  }
  const status = normalizeStripeIntent(intent, acceptUncollectedInvalidRequest);
  // Same rule as the recovery read above, on the rail the buyer's own
  // "check it now" travels: an intent no issuer has been asked about is
  // unsettled, not refused. Only `active_checkout` gets this reading, so
  // the reconciliation worker — which names no purpose — goes on
  // terminalizing abandonment exactly as before.
  return status.status !== "unknown" && purpose === "active_checkout" && noIssuerWasAsked(intent)
    ? { ...status, status: "pending" }
    : status;
}

export function normalizeStripeIntent(intent: StripeIntentLike, acceptUncollectedInvalidRequest?: boolean): ProviderReconciliationStatus {
  const observed = normalizeStripeStatus(intent.status);
  if (acceptUncollectedInvalidRequest === true && intent.last_payment_error?.type === "invalid_request_error"
    && intent.status !== "succeeded" && intent.status !== "canceled") {
    const verified = uncollectedInvalidRequest(intent);
    return {
      status: verified ? "failed" : "unknown", providerStatus: intent.status, occurredAt: null,
      failureReason: verified ? "stripe_invalid_request_error" : null, amountMinor: readAmountMinor(intent),
      currency: typeof intent.currency === "string" ? intent.currency.toUpperCase() : null,
      rawPayload: { provider: "stripe", paymentIntentId: intent.id, status: intent.status,
        lastPaymentErrorType: "invalid_request_error" },
    };
  }
  // Cancellation is a closure. A previous payment error is not its cause.
  // Action states supply their own authentication constraint, even if an old
  // error suggests that a background retry would be safe.
  const evidence = intent.diagnosticFailureEvidence ?? (observed === "failed"
    ? stripeFailureEvidence(intent, { source: "readback" }) : null);
  const canceled = intent.status === "canceled";
  const unverified = intent.status === "requires_payment_method" && Boolean(intent.last_payment_error)
    && !evidence?.refusalVerified;
  const status = observed === "failed" && (conflictsWithRefusal(intent.status, intent.amount_received)
    || (!canceled && evidence?.disposition === "unreadable") || unverified) ? "unknown" : observed;
  const refusal = observed === "failed" && (canceled || !evidence?.refusalVerified)
    ? { ...intent, last_payment_error: null } : intent;
  const configuredAmountMinor = intent.amount;
  const collectedAmount = intent.amount_received === 0 ? 0 : capturedAmountMinor(intent.amount_received);
  const amountMinor = status === "succeeded" ? collectedAmount : readAmountMinor(intent);
  return {
    status,
    ...(status === "succeeded" && amountMinor === null && typeof configuredAmountMinor === "number"
      && Number.isSafeInteger(configuredAmountMinor) && configuredAmountMinor >= 0 ? { configuredAmountMinor } : {}),
    ...(status === "succeeded" && amountMinor !== null && amountMinor > 0 ? { capturedAmountBasis: "provider_capture_v1" as const } : {}),
    providerStatus: intent.status,
    occurredAt: null,
    failureReason: status === "failed" ? failureReason(refusal) : null,
    amountMinor,
    currency: typeof intent.currency === "string" ? intent.currency.toUpperCase() : null,
    rawPayload: {
      provider: "stripe",
      paymentIntentId: intent.id,
      status: intent.status,
      latestChargePresent: Boolean(intent.latest_charge),
      nextActionType: intent.next_action?.type ?? null,
      lastPaymentErrorCode: refusal.last_payment_error?.code ?? null,
      lastPaymentErrorType: refusal.last_payment_error?.type ?? null,
      ...(status === "failed" && !canceled ? failureCapture(refusal) : {}),
      ...failureEvidencePayload(canceled ? undefined : intent.diagnosticFailureEvidence),
    },
  };
}

/**
 * The disposition of a failed intent nobody actually refused.
 *
 * Deliberately NOT a taxonomy class. The kernel classifies REFUSALS — it answers
 * "may this instrument be charged again, and by whom" — and an absence of
 * attempt is not a refusal, so an "abandonment" class would be a category error
 * inside a vocabulary whose every other member describes an issuer's verdict.
 */
export const ABANDONED_BEFORE_CONFIRMATION = "abandoned_before_confirmation";

/**
 * `requires_payment_method` on an intent that was never confirmed: no
 * `last_payment_error`, no charge. The buyer closed the tab; no issuer was ever
 * asked. Six of the fifteen production failure rows in the historical corpus are
 * this state.
 *
 * Both absences are required before the claim is made. Presence of either is
 * evidence an attempt happened, and mislabelling a real decline as abandonment
 * would silently drop it out of dunning — the more expensive of the two errors.
 */
function abandonedBeforeConfirmation(intent: StripeIntentLike): boolean {
  return intent.status === "requires_payment_method"
    && !intent.last_payment_error
    && !intent.latest_charge;
}

function embeddedAction(clientSecret: unknown): ProviderRecoveryAction | null {
  return typeof clientSecret === "string" && clientSecret.length > 0
    ? { kind: "provider_embedded", provider: "stripe", clientSecret }
    : null;
}

/**
 * The refusal evidence this rail can state, and the class it produces.
 *
 * Use the same evidence as synchronous execution and verified webhooks.
 * The terminal write persists the class used for dunning and retry admission.
 */
function failureCapture(intent: StripeIntentLike): Record<string, unknown> {
  if (abandonedBeforeConfirmation(intent)) {
    return { nonDeclineDisposition: ABANDONED_BEFORE_CONFIRMATION };
  }
  const declineCode = readCode(intent.last_payment_error?.decline_code);
  const adviceCode = readCode(intent.last_payment_error?.advice_code);
  const signals = stripeRefusalSignals(intent.last_payment_error?.code, declineCode, intent.status, adviceCode);
  const classification = classifyDecline({
    // Correlation handle only — the kernel never reads it. The intent's own
    // status is the provider-native fact when the refusal named no code.
    code: readCode(intent.last_payment_error?.code) ?? intent.status,
    // A read of an existing intent says nothing about whether the payer's bank
    // can hold a reusable mandate, so this rail never claims it.
    mandateUnsupported: false,
    ...(declineCode ? { declineCode } : {}),
    ...signals,
  }, { failureReasonKey: failureReason(intent) ?? undefined });
  return {
    declineCode: declineCode ?? null,
    adviceCode: adviceCode ?? null,
    neutralReasonHints: signals.neutralReasonHints,
    failureClass: classification.failureClass,
    failureClassDecidedBy: classification.decidedBy,
  };
}

function readCode(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function stripeConfiguredMoneyMatches(
  intent: StripeIntentLike,
  attempt: { amountMinor: number; currency: string },
): boolean {
  return typeof intent.amount === "number"
    && Number.isFinite(intent.amount)
    && intent.amount === attempt.amountMinor
    && typeof intent.currency === "string"
    && intent.currency.toUpperCase() === attempt.currency.toUpperCase();
}

function normalizeStripeStatus(status: string): ProviderReconciliationStatus["status"] {
  if (status === "succeeded") return "succeeded";
  if (
    status === "requires_action" ||
    status === "requires_confirmation" ||
    status === "requires_payment_method" ||
    status === "canceled"
  ) {
    return "failed";
  }
  if (status === "processing" || status === "requires_capture") return "pending";
  return "unknown";
}

function failureReason(intent: StripeIntentLike): string | null {
  const status = normalizeStripeStatus(intent.status);
  if (status !== "failed") return null;
  return intent.last_payment_error?.code
    ? `stripe_${intent.last_payment_error.code}`
    : `stripe_${intent.status}`;
}

function readAmountMinor(intent: StripeIntentLike): number | null {
  // amount_received is settlement truth only after success. For an incomplete,
  // requires-payment-method, cancelled, or requires-capture intent Stripe
  // legitimately returns 0 while `amount` still holds the configured amount.
  // Comparing that zero to the local order created a false mismatch and made
  // reconciliation 502-loop on an ordinary failed payment.
  if (typeof intent.amount === "number" && Number.isFinite(intent.amount)) {
    return intent.amount;
  }
  if (typeof intent.amount_received === "number" && Number.isFinite(intent.amount_received)) {
    return intent.amount_received;
  }
  return null;
}
