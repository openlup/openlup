import type { PaymentFailureHint, PaymentRetryAdviceCode } from "@openlup/core/payment";

/** Numeric hypotheses alone establish neither a reusable mandate nor permission to retry. */
export interface DeclineCodeReading {
  hints?: readonly PaymentFailureHint[];
  adviceCode?: PaymentRetryAdviceCode;
}

export const DECLINE_CODE_READING_TABLE: Readonly<Record<string, DeclineCodeReading>> = Object.freeze({
  "101": Object.freeze({ adviceCode: "do_not_try_again" } as const),
  "107": Object.freeze({ adviceCode: "do_not_try_again" } as const),
});

/** Preserve opaque codes for diagnostics without claiming a cause. */
export const KNOWN_UNREADABLE_DECLINE_CODES: readonly string[] = Object.freeze(["100", "102", "103", "104", "105", "106"]);

const NO_READING: DeclineCodeReading = Object.freeze({});

/**
 * This adapter's reading of one refusal code. Own-property lookup, so an
 * inherited key (`constructor`, `toString`) is not a mapping.
 */
export function declineCodeReading(code: string | undefined): DeclineCodeReading {
  if (code === undefined) return NO_READING;
  return Object.prototype.hasOwnProperty.call(DECLINE_CODE_READING_TABLE, code)
    ? DECLINE_CODE_READING_TABLE[code]
    : NO_READING;
}
