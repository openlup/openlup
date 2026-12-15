/** Deterministic per-attempt dunning retry idempotency keys. @experimental */
export interface DunningRetryAttemptKeys {
  readonly cycleIdempotencyKey: string;
  readonly executionIdempotencyKey: string;
  readonly externalIdempotencyKey: string;
  readonly attemptSequence: number;
  readonly logicalCycleNumber: number;
}

/** Classification of an incoming `prepare` request against the last recorded retry attempt. @experimental */
export type DunningRetryPrepareTransition =
  | "same_attempt_replay"
  | "next_attempt_allowed"
  | "key_reuse_conflict"
  | "attempt_regression_refused";

function assertNonEmptyText(value: unknown, code: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(code);
  }
  return value.trim();
}

function assertPositiveInt(value: unknown, code: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(code);
  }
  return value;
}

/**
 * Derive distinct execution and provider idempotency keys per dunning retry attempt
 * so retrying the same failed attempt replays safely while advancing to `attemptSequence + 1`
 * issues a fresh key without colliding on `subscription_retry_receipts`.
 * @experimental
 */
export function buildDunningRetryAttemptKeys(input: {
  readonly operationIdentityKey: string;
  readonly logicalCycleNumber: number;
  readonly attemptSequence: number;
  readonly settlementChannelKey: string;
}): DunningRetryAttemptKeys {
  const cycleIdempotencyKey = assertNonEmptyText(input.operationIdentityKey, "dunning_retry_identity_required");
  const settlementChannelKey = assertNonEmptyText(input.settlementChannelKey, "dunning_retry_channel_required");
  const logicalCycleNumber = assertPositiveInt(input.logicalCycleNumber, "dunning_retry_logical_cycle_invalid");
  const attemptSequence = assertPositiveInt(input.attemptSequence, "dunning_retry_attempt_sequence_invalid");

  return Object.freeze({
    cycleIdempotencyKey,
    executionIdempotencyKey: `${cycleIdempotencyKey}:retry:${attemptSequence}`,
    externalIdempotencyKey: `${cycleIdempotencyKey}:${settlementChannelKey}:retry:${attemptSequence}`,
    attemptSequence,
    logicalCycleNumber,
  });
}

/**
 * Separate idempotent same-attempt replay from advancing to a new attempt, reusing
 * a prior attempt's execution key, or regressing to an earlier attempt sequence.
 * @experimental
 */
export function classifyDunningRetryPrepareTransition(input: {
  readonly recordedAttemptSequence: number;
  readonly recordedExecutionKey: string;
  readonly incomingAttemptSequence: number;
  readonly incomingExecutionKey: string;
}): DunningRetryPrepareTransition {
  const recordedAttemptSequence = assertPositiveInt(
    input.recordedAttemptSequence,
    "dunning_retry_transition_invalid",
  );
  const incomingAttemptSequence = assertPositiveInt(
    input.incomingAttemptSequence,
    "dunning_retry_transition_invalid",
  );
  const recordedExecutionKey = assertNonEmptyText(
    input.recordedExecutionKey,
    "dunning_retry_transition_invalid",
  );
  const incomingExecutionKey = assertNonEmptyText(
    input.incomingExecutionKey,
    "dunning_retry_transition_invalid",
  );

  if (incomingAttemptSequence === recordedAttemptSequence) {
    return incomingExecutionKey === recordedExecutionKey ? "same_attempt_replay" : "key_reuse_conflict";
  }
  if (incomingExecutionKey === recordedExecutionKey) {
    return "key_reuse_conflict";
  }
  if (incomingAttemptSequence < recordedAttemptSequence) {
    return "attempt_regression_refused";
  }
  return "next_attempt_allowed";
}
