import { classifyPaymentFailure, PAYMENT_FAILURE_CLASSES, PAYMENT_FAILURE_HINTS } from "@openlup/core/payment";

// Keep the narrow port compatible with older implementations that have no refusal.
export function renewalRefusal(value: unknown) {
  if (!value || typeof value !== "object" || !("code" in value)) return undefined;
  const code = PAYMENT_FAILURE_CLASSES.find(item => item === value.code);
  if (!code) return undefined;
  const hints = "hints" in value && Array.isArray(value.hints) ? value.hints : [];
  const adviceCode = "adviceCode" in value && typeof value.adviceCode === "string" ? value.adviceCode : undefined;
  const neutralReasonHints = PAYMENT_FAILURE_HINTS.filter(hint => hints.includes(hint));
  const derived = classifyPaymentFailure({ adviceCode, neutralReasonHints }).failureClass;
  let failureClass = code;
  if (code !== "hard_do_not_retry" && derived === "hard_do_not_retry") failureClass = derived;
  else if (code === "soft_retryable" || code === "soft_retry_delayed") {
    if (hints.length !== neutralReasonHints.length) failureClass = "indeterminate";
    else if (derived !== "soft_retryable" && (adviceCode || hints.length)) failureClass = derived;
  }
  return { code: failureClass, hints: neutralReasonHints, adviceCode };
}
