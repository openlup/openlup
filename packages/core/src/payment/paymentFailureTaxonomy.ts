import {
  PAYMENT_FAILURE_HINTS,
  PAYMENT_RETRY_ADVICE_CODES,
  type PaymentFailureClass,
  type PaymentFailureEvidence,
  type PaymentFailureHint,
} from "./paymentFailureTaxonomyContracts.js";

/**
 * Pure classification of a refused payment into {@link PaymentFailureClass}.
 *
 * No clock, no input/output, no acquirer code tables: everything the verdict
 * depends on arrives in {@link PaymentFailureEvidence}, so the same evidence
 * always produces the same class and a test can enumerate the whole surface.
 *
 */

/** Which rule produced the class. Published so a precedence conflict is assertable, not inferred from the class alone. */
/** @beta */
export const PAYMENT_FAILURE_CLASSIFICATION_SOURCES = [
  "advice_code",
  "neutral_hint",
  "failure_reason_key",
  "default",
] as const;
/** @beta */
export type PaymentFailureClassificationSource =
  (typeof PAYMENT_FAILURE_CLASSIFICATION_SOURCES)[number];

/** @beta */
export interface PaymentFailureClassification {
  failureClass: PaymentFailureClass;
  decidedBy: PaymentFailureClassificationSource;
}

/** @beta */
export interface PaymentFailureClassificationOptions {
  /**
   * The adapter's own translation from its opaque decline codes to neutral
   * hints. Supplied per call because the codes belong to the adapter, never to
   * this kernel. Keys are matched exactly, so the adapter owns normalization.
   */
  declineCodeHints?: Readonly<Record<string, readonly PaymentFailureHint[]>>;
}

const ADVICE_CLASSES: Readonly<Record<string, PaymentFailureClass>> = Object.freeze({
  do_not_try_again: "hard_do_not_retry",
  confirm_card_data: "fix_and_retry_customer_action",
  try_again_later: "soft_retryable",
});

const HINT_CLASSES: Readonly<Record<PaymentFailureHint, PaymentFailureClass>> = Object.freeze({
  credentialDead: "hard_do_not_retry",
  mandateUnsupported: "mandate_dead",
  authenticationRequired: "sca_required",
  dataInvalid: "fix_and_retry_customer_action",
  limitExceeded: "soft_retry_delayed",
  transient: "soft_retryable",
});

/**
 * The internal reason strings already persisted by the control plane.
 *
 * The `provider_*` four resolve to `indeterminate` on purpose: they record THAT
 * the charge failed and by which rail the news arrived, never WHY the issuer
 * refused. Mapping them to anything softer would invent a verdict that was never
 * returned. They are listed rather than left to the default so the absence of
 * information is pinned by a test instead of re-derived by each reader.
 *
 * The rest are renewal PREFLIGHT reasons: refusals reached on local evidence,
 * before any rail is asked. They belong here for the reason
 * `off_session_sca_required` does — the key IS the whole evidence, there is no
 * issuer verdict to defer to, and each states something about the stored method
 * rather than about one scheme's vocabulary.
 *
 * A key naming a specific scheme belongs to the adapter that owns it, which
 * asserts the matching neutral hint instead. Hence the vendor-prefixed preflight
 * reasons are absent: they resolve to `indeterminate` until that adapter maps
 * them, which is the honest answer rather than a kernel guess.
 */
const REASON_KEY_CLASSES: Readonly<Record<string, PaymentFailureClass>> = Object.freeze({
  off_session_sca_required: "sca_required",
  provider_declined: "indeterminate",
  provider_failed: "indeterminate",
  provider_webhook_failed: "indeterminate",
  provider_execution_indeterminate: "indeterminate",
  // Authorization withdrawn. The instrument may live on; this reference cannot
  // be charged.
  payment_method_revoked: "hard_do_not_retry",
  // Stored evidence says the payer must be present — an issuer's authentication
  // demand, reached one step earlier.
  payment_method_requires_action: "sca_required",
  // Nothing usable stored, or what is stored failed its integrity read. Both
  // need the payer to supply a method; neither is retriable as-is.
  missing_provider_method_ref: "fix_and_retry_customer_action",
  payment_method_invalid: "fix_and_retry_customer_action",
});

function ownValue<T>(table: Readonly<Record<string, T>>, key: string | undefined): T | undefined {
  return key !== undefined && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function classified(
  failureClass: PaymentFailureClass,
  decidedBy: PaymentFailureClassificationSource,
): PaymentFailureClassification {
  return Object.freeze({ failureClass, decidedBy });
}

function assertedHints(
  evidence: PaymentFailureEvidence,
  options: PaymentFailureClassificationOptions,
): ReadonlySet<PaymentFailureHint> {
  const hints = new Set<PaymentFailureHint>(evidence.neutralReasonHints ?? []);
  for (const hint of ownValue(options.declineCodeHints ?? {}, evidence.declineCode) ?? []) {
    hints.add(hint);
  }
  return hints;
}

/**
 * A generic suggestion to try later cannot remove a specific restriction.
 */
/** @beta */
export function classifyPaymentFailure(
  evidence: PaymentFailureEvidence,
  options: PaymentFailureClassificationOptions = {},
): PaymentFailureClassification {
  const advised = ownValue(ADVICE_CLASSES, evidence.adviceCode);
  const byReason = ownValue(REASON_KEY_CLASSES, evidence.failureReasonKey);
  const hints = assertedHints(evidence, options);
  if (advised === "hard_do_not_retry") return classified(advised, "advice_code");
  if (evidence.failureReasonKey === "provider_execution_indeterminate") {
    return classified("indeterminate", "failure_reason_key");
  }
  for (const hint of PAYMENT_FAILURE_HINTS) {
    const code = HINT_CLASSES[hint];
    if (code === "soft_retryable") break;
    if (hints.has(hint)) return classified(code, "neutral_hint");
    if (byReason === code) return classified(code, "failure_reason_key");
    if (advised === code) return classified(code, "advice_code");
  }
  if (advised) return classified(advised, "advice_code");
  if (hints.has("transient")) return classified("soft_retryable", "neutral_hint");
  if (byReason) return classified(byReason, "failure_reason_key");

  return classified("indeterminate", "default");
}

/** True when a value is one of the advice codes this kernel acts on. */
/** @beta */
export function isPaymentRetryAdviceCode(
  value: string,
): value is (typeof PAYMENT_RETRY_ADVICE_CODES)[number] {
  return (PAYMENT_RETRY_ADVICE_CODES as readonly string[]).includes(value);
}

/**
 * Local numeric guard used by {@link withinSchemeRetryCeiling}: at most 15
 * counted attempts in the helper's 30-day window. This fixed bound is not a
 * universal rule limit, retry permission, or compliance certification; decline
 * advice and applicable rules can prohibit a retry or impose a narrower limit.
 * The host/provider must apply those constraints before retrying.
 *
 * The default subscription cadence separately has three scheduled retry rungs
 * after the initial attempt. This count guard does not configure that cadence.
 */
/** @beta */
export const SCHEME_RETRY_ATTEMPT_CEILING = 15;

/** The rolling window the ceiling is counted over. */
/** @beta */
export const SCHEME_RETRY_WINDOW_DAYS = 30;

/**
 * Whether the supplied count and span fit this helper's local numeric guard:
 * no more than 15 attempts in a window of at most 30 days.
 *
 * `attemptCount` is the ordinal of the attempt being considered — the 15th
 * attempt fits the numeric guard, the 16th does not. `windowDays` is the
 * caller-supplied span; values over {@link SCHEME_RETRY_WINDOW_DAYS} are outside
 * this guard and answer false.
 *
 * This result is neither retry permission nor compliance certification. The
 * caller must apply actual decline advice and current applicable rules, which
 * may prohibit a retry or impose a narrower limit. Fail-closed for anything
 * that is not a positive integer.
 */
/** @beta */
export function withinSchemeRetryCeiling(attemptCount: number, windowDays: number): boolean {
  if (!Number.isInteger(attemptCount) || !Number.isInteger(windowDays)) return false;
  if (attemptCount < 1 || windowDays < 1) return false;
  if (windowDays > SCHEME_RETRY_WINDOW_DAYS) return false;
  return attemptCount <= SCHEME_RETRY_ATTEMPT_CEILING;
}
