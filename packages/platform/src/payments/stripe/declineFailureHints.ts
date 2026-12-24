import { isPaymentRetryAdviceCode, PAYMENT_FAILURE_HINTS, type PaymentFailureHint } from "@openlup/core/payment";

/**
 * This adapter's own translation from its opaque refusal codes to the neutral
 * hints the failure taxonomy accepts.
 *
 * The table lives here, in the adapter that owns the codes, and never in the
 * neutral kernel: the kernel classifies evidence, and this file is what turns
 * one acquirer's vocabulary into that evidence.
 *
 * The class controls both customer messaging and automatic eligibility.
 * Keep specific restrictions even when the issuer also suggests trying later.
 *
 * Two deliberate silences, both from the research:
 *   - `do_not_honor` and `generic_decline` get NO entry. They are the issuer's
 *     way of declining without saying why, and they arrive on refusals that are
 *     dead and on refusals that clear on the next attempt alike. Guessing either
 *     way would invent a verdict; falling through to `indeterminate` is honest.
 *   - `restricted_card` IS mapped, to `credentialDead`, and the caveat is
 *     recorded rather than hidden: the research reads it as "this instrument may
 *     not be used for this transaction", which the payer's bank can lift, so the
 *     instrument is not necessarily finished. It is mapped anyway because every
 *     reading of it agrees that repeating the identical charge unattended cannot
 *     clear it, and that is the whole content of the class.
 *
 * The same caveat applies to `card_not_supported`, `currency_not_supported` and
 * `transaction_not_allowed`: the credential may be perfectly alive and the
 * refusal still final for the charge as submitted. `credentialDead` is chosen
 * for the CLASS it yields, not as a claim about the plastic.
 */
export const DECLINE_CODE_HINT_TABLE: Readonly<Record<string, readonly PaymentFailureHint[]>> = Object.freeze({
  approve_with_id: Object.freeze(["transient"] as const),
  authentication_required: Object.freeze(["authenticationRequired"] as const),
  card_not_supported: Object.freeze(["credentialDead"] as const),
  card_velocity_exceeded: Object.freeze(["limitExceeded"] as const),
  currency_not_supported: Object.freeze(["credentialDead"] as const),
  debit_not_authorized: Object.freeze(["credentialDead"] as const),
  expired_card: Object.freeze(["credentialDead"] as const),
  fraudulent: Object.freeze(["credentialDead"] as const),
  highest_risk_level: Object.freeze(["credentialDead"] as const),
  incorrect_address: Object.freeze(["dataInvalid"] as const),
  incorrect_cvc: Object.freeze(["dataInvalid"] as const),
  incorrect_number: Object.freeze(["dataInvalid"] as const),
  incorrect_zip: Object.freeze(["dataInvalid"] as const),
  insufficient_funds: Object.freeze(["transient"] as const),
  invalid_account: Object.freeze(["credentialDead"] as const),
  invalid_amount: Object.freeze(["dataInvalid"] as const),
  invalid_cvc: Object.freeze(["dataInvalid"] as const),
  invalid_expiry_month: Object.freeze(["dataInvalid"] as const),
  invalid_expiry_year: Object.freeze(["dataInvalid"] as const),
  invalid_number: Object.freeze(["dataInvalid"] as const),
  issuer_not_available: Object.freeze(["transient"] as const),
  lost_card: Object.freeze(["credentialDead"] as const),
  merchant_blacklist: Object.freeze(["credentialDead"] as const),
  new_account_information_available: Object.freeze(["credentialDead"] as const),
  payment_intent_action_required: Object.freeze(["authenticationRequired"] as const),
  payment_intent_authentication_failure: Object.freeze(["authenticationRequired"] as const),
  payment_intent_mandate_invalid: Object.freeze(["mandateUnsupported"] as const),
  pickup_card: Object.freeze(["credentialDead"] as const),
  pin_try_exceeded: Object.freeze(["credentialDead"] as const),
  processing_error: Object.freeze(["transient"] as const),
  reenter_transaction: Object.freeze(["transient"] as const),
  restricted_card: Object.freeze(["credentialDead"] as const),
  revocation_of_all_authorizations: Object.freeze(["credentialDead"] as const),
  revocation_of_authorization: Object.freeze(["credentialDead"] as const),
  stolen_card: Object.freeze(["credentialDead"] as const),
  stop_payment_order: Object.freeze(["credentialDead"] as const),
  transaction_not_allowed: Object.freeze(["credentialDead"] as const),
  try_again_later: Object.freeze(["transient"] as const),
  withdrawal_count_limit_exceeded: Object.freeze(["limitExceeded"] as const),
});

/**
 * The hints this adapter asserts for one refusal code. Own-property lookup, so
 * an inherited key (`constructor`, `toString`) is not a mapping.
 *
 * The table itself is exported too, for a reader that holds a stored code and
 * has no adapter in the loop: the historical-corpus replay hands it straight to
 * the kernel's `declineCodeHints` option.
 */
export function declineCodeHints(declineCode: string | undefined): readonly PaymentFailureHint[] {
  if (declineCode === undefined) return [];
  return Object.prototype.hasOwnProperty.call(DECLINE_CODE_HINT_TABLE, declineCode)
    ? DECLINE_CODE_HINT_TABLE[declineCode]
    : [];
}

const generic = new Set(["card_declined", "provider_declined", "do_not_honor", "generic_decline"]);
const UNKNOWN_PRIORITY = 4;

/** A specific unknown reason vetoes permission, but never overrides a restriction. */
function priority(code: string | null): number {
  if (!code) return 0;
  if (generic.has(code)) return 1;
  const hint = declineCodeHints(code)[0];
  if (!hint) return UNKNOWN_PRIORITY;
  if (hint === "transient") return 2;
  if (hint === "limitExceeded") return 3;
  return UNKNOWN_PRIORITY + PAYMENT_FAILURE_HINTS.length - PAYMENT_FAILURE_HINTS.indexOf(hint);
}

/** Keep the strongest observation for each field of a single charge. */
export function strongerCode(outer: string | null, inner: string | null): string | null {
  return priority(inner) > priority(outer) ? inner : outer;
}

export function strongerAdvice(outer: string | null, inner: string | null): string | null {
  const values = [outer, inner];
  return values.find(value => value === "do_not_try_again")
    ?? values.find(value => value === "confirm_card_data")
    ?? values.find(value => value && value !== "try_again_later")
    ?? outer ?? inner;
}

/** Do not promote encouragement to authority on an unknown specific cause.
 * The diagnostic record retains the provider's original advice. */
export function stripeRefusalSignals(code: string | null | undefined, declineCode: string | null | undefined,
  status: unknown, advice: string | null | undefined) {
  const hints = new Set([...declineCodeHints(declineCode ?? undefined), ...declineCodeHints(code ?? undefined)]);
  if (status === "requires_action" || status === "requires_confirmation") hints.add("authenticationRequired");
  const unknown = priority(code ?? null) === UNKNOWN_PRIORITY || priority(declineCode ?? null) === UNKNOWN_PRIORITY
    || Boolean(advice && !isPaymentRetryAdviceCode(advice));
  if (unknown) {
    hints.delete("transient");
    hints.delete("limitExceeded");
  }
  return { neutralReasonHints: [...hints], adviceCode: unknown && advice === "try_again_later" ? undefined : advice ?? undefined };
}

/** A refusal cannot settle a charge that may still collect or already collected money. */
export function conflictsWithRefusal(status: unknown, received: unknown): boolean {
  return (received != null && received !== 0) || (status != null && status !== "requires_payment_method"
    && status !== "requires_action" && status !== "requires_confirmation" && status !== "canceled" && status !== "failed");
}
