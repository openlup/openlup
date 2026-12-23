/**
 * Subscription cycle hardening helpers — the canonical retry ladder a renewal
 * payment failure follows.
 *
 * This module is the SINGLE authority on the ladder. It answers four questions:
 *
 *   - `nextRetryAttemptAt(failedAt, attemptNumber, cadence?, failureClass?)` —
 *     when the next charge is due, or `null` when no next charge is due.
 *   - `shouldScheduleRetry(cycleStatus, attemptNumber, cadence?, failureClass?)`
 *     — whether a failed payment may move into `retry_scheduled`.
 *   - `ladderTerminatedByClass(failureClass, cadence?)` — whether the REASON for
 *     the refusal, rather than the rung reached, ends the ladder.
 *   - `isDunningLadderExhausted(cycle, cadence?)` — whether a refused cycle has
 *     run past the last rung; exhaustion leaves the subscription active.
 *
 * TERMINATING, not capping. An attempt past the end of the ladder answers
 * `null`, which ends automatic retries without pausing the subscription; it never
 * answers "the last slot again".
 * Callers therefore never need a `attempt <= maxRetryAttempts()` guard of their
 * own — asking for the next slot IS the decision, and a second copy of the
 * budget check is exactly how two rails drift apart.
 *
 * The cadence is injectable so a deployment can publish its own ladder, and the
 * default is frozen so nobody can mutate the shipped one in place.
 *
 * All helpers are PURE — they never schedule local jobs, never touch payment
 * adapters, never persist a cycle.
 */

import {
  PAYMENT_FAILURE_CLASSES,
  failureClassDecision,
  type PaymentFailureClass,
} from "../payment/paymentFailureTaxonomyContracts.js";

/** @beta */
export interface CycleRetryCadence {
  /**
   * Hours after the failure at which each successive retry is due, in order.
   * Its length IS the retry budget: `maxRetryAttempts()` reports it and
   * `nextRetryAttemptAt` terminates past it.
   */
  readonly backoffHours: readonly number[];
  /**
   * Refusal classes for which this deployment publishes no ladder at all, named
   * as {@link PaymentFailureClass} values. Typed as strings because the same set
   * is read back out of a nullable `text` column written by an older deployment,
   * and an unrecognised value must be ignored rather than crash a schedule.
   *
   * Omitting it means "no class ends the ladder early", which is the behaviour
   * every deployment had before this field existed.
   */
  readonly terminatingFailureClasses?: readonly string[];
}

/** @beta */
export const DEFAULT_CYCLE_RETRY_CADENCE: CycleRetryCadence = Object.freeze({
  backoffHours: Object.freeze([24, 72, 168]) as readonly number[], // 1d, 3d, 7d
  // Legacy early termination setting. Absence from this list grants no permission.
  terminatingFailureClasses: Object.freeze(["hard_do_not_retry"]) as readonly string[],
});

/** @beta */
export type CycleHandlerStatus =
  | "planned"
  | "payment_pending"
  | "paid"
  | "payment_failed"
  | "retry_scheduled"
  | "skipped"
  | "cancelled";

/**
 * Whether the class of a refusal, rather than the rung it reached, ends the
 * ladder.
 *
 * This legacy configuration query does not establish automatic eligibility.
 * Use shouldScheduleRetry or nextRetryAttemptAt for that decision.
 *
 * @beta
 */
export function ladderTerminatedByClass(
  failureClass: string | null | undefined,
  cadence: CycleRetryCadence = DEFAULT_CYCLE_RETRY_CADENCE,
): boolean {
  if (failureClass === null || failureClass === undefined) return false;
  if (!(cadence.terminatingFailureClasses ?? []).includes(failureClass)) return false;
  if (!(PAYMENT_FAILURE_CLASSES as readonly string[]).includes(failureClass)) return false;
  return !failureClassDecision(failureClass as PaymentFailureClass).retryAllowed;
}

// A cadence describes timing. Only a positive unattended decision grants a rung.
function retryHours(attempt: number, cadence: CycleRetryCadence, code?: string | null): number | null {
  if (!Number.isInteger(attempt) || attempt < 1 || !code ||
      !(PAYMENT_FAILURE_CLASSES as readonly string[]).includes(code)) return null;
  const decision = failureClassDecision(code as PaymentFailureClass);
  if (!decision.retryAllowed || decision.customerActionRequired || decision.methodReplacementRequired ||
      (decision.retryProfile !== "standard" && decision.retryProfile !== "delayed")) return null;
  const hours = cadence.backoffHours[attempt - 1];
  if (hours === undefined || !Number.isFinite(hours) || hours <= 0) return null;
  return decision.retryProfile === "delayed"
    ? Math.max(hours, DEFAULT_CYCLE_RETRY_CADENCE.backoffHours[attempt - 1] ?? hours)
    : hours;
}

/** @beta */
export function nextRetryAttemptAt(
  failedAtIso: string,
  attemptNumber: number,
  cadence: CycleRetryCadence = DEFAULT_CYCLE_RETRY_CADENCE,
  failureClass?: string | null,
): string | null {
  const hours = retryHours(attemptNumber, cadence, failureClass);
  if (hours === null) return null;
  const failedAt = new Date(failedAtIso);
  if (Number.isNaN(failedAt.getTime())) return null;
  const next = new Date(failedAt.getTime() + hours * 60 * 60 * 1000);
  return Number.isFinite(next.getTime()) ? next.toISOString() : null;
}

/** @beta */
export function shouldScheduleRetry(
  cycleStatus: CycleHandlerStatus,
  attemptNumber: number,
  cadence: CycleRetryCadence = DEFAULT_CYCLE_RETRY_CADENCE,
  failureClass?: string | null,
): boolean {
  return cycleStatus === "payment_failed" && retryHours(attemptNumber, cadence, failureClass) !== null;
}

/** @beta */
export function maxRetryAttempts(
  cadence: CycleRetryCadence = DEFAULT_CYCLE_RETRY_CADENCE,
): number {
  return cadence.backoffHours.length;
}

/**
 * Whether a refused cycle has EXHAUSTED the ladder: it failed, nothing is
 * scheduled after it, and the attempt that failed sits past the last rung.
 *
 * Exhaustion stops automatic retries; it never pauses the subscription.
 * An absent schedule alone is not exhaustion: a terminating refusal class can
 * leave no retry on the first rung. Pass the same cadence here and to
 * `recordPaymentFailure`. Legacy expired-dunning recovery also uses this
 * predicate to distinguish an exhausted cycle from an early refusal.
 *
 * @beta
 */
export function isDunningLadderExhausted(
  cycle: {
    readonly status: CycleHandlerStatus;
    readonly retryAttempt: number;
    readonly nextRetryAt: string | null;
  },
  cadence: CycleRetryCadence = DEFAULT_CYCLE_RETRY_CADENCE,
): boolean {
  return (
    cycle.status === "payment_failed" &&
    cycle.nextRetryAt === null &&
    cycle.retryAttempt > maxRetryAttempts(cadence)
  );
}
