import { describe, expect, it } from "vitest";
import {
  buildDunningRetryAttemptKeys,
  classifyDunningRetryPrepareTransition,
} from "../../src/subscriptions/index.js";

describe("dunningRetryAttempt helpers", () => {
  it("builds distinct execution and provider idempotency keys per retry attempt sequence", () => {
    const first = buildDunningRetryAttemptKeys({
      operationIdentityKey: "sub-1:2099-05-01T00:00:00Z",
      logicalCycleNumber: 3,
      attemptSequence: 1,
      settlementChannelKey: "sandbox",
    });
    const second = buildDunningRetryAttemptKeys({
      operationIdentityKey: "sub-1:2099-05-01T00:00:00Z",
      logicalCycleNumber: 3,
      attemptSequence: 2,
      settlementChannelKey: "sandbox",
    });

    expect(first.cycleIdempotencyKey).toBe("sub-1:2099-05-01T00:00:00Z");
    expect(first.executionIdempotencyKey).toBe("sub-1:2099-05-01T00:00:00Z:retry:1");
    expect(first.externalIdempotencyKey).toBe("sub-1:2099-05-01T00:00:00Z:sandbox:retry:1");
    expect(second.executionIdempotencyKey).toBe("sub-1:2099-05-01T00:00:00Z:retry:2");
    expect(second.externalIdempotencyKey).toBe("sub-1:2099-05-01T00:00:00Z:sandbox:retry:2");
    expect(first.executionIdempotencyKey).not.toBe(second.executionIdempotencyKey);
    expect(first.externalIdempotencyKey).not.toBe(second.externalIdempotencyKey);
  });

  it("refuses invalid identities, channels, logical cycles, and attempt sequences", () => {
    expect(() =>
      buildDunningRetryAttemptKeys({
        operationIdentityKey: "   ",
        logicalCycleNumber: 2,
        attemptSequence: 1,
        settlementChannelKey: "sandbox",
      }),
    ).toThrow("dunning_retry_identity_required");
    expect(() =>
      buildDunningRetryAttemptKeys({
        operationIdentityKey: "op-1",
        logicalCycleNumber: 0,
        attemptSequence: 1,
        settlementChannelKey: "sandbox",
      }),
    ).toThrow("dunning_retry_logical_cycle_invalid");
    expect(() =>
      buildDunningRetryAttemptKeys({
        operationIdentityKey: "op-1",
        logicalCycleNumber: 1,
        attemptSequence: 0,
        settlementChannelKey: "sandbox",
      }),
    ).toThrow("dunning_retry_attempt_sequence_invalid");
    expect(() =>
      buildDunningRetryAttemptKeys({
        operationIdentityKey: "op-1",
        logicalCycleNumber: 1,
        attemptSequence: 1,
        settlementChannelKey: "",
      }),
    ).toThrow("dunning_retry_channel_required");
  });

  it("classifies same-attempt replay vs next-attempt advance, key reuse conflict, and regression", () => {
    const attempt1 = buildDunningRetryAttemptKeys({
      operationIdentityKey: "op-1",
      logicalCycleNumber: 2,
      attemptSequence: 1,
      settlementChannelKey: "card",
    });
    const attempt2 = buildDunningRetryAttemptKeys({
      operationIdentityKey: "op-1",
      logicalCycleNumber: 2,
      attemptSequence: 2,
      settlementChannelKey: "card",
    });

    expect(
      classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1.executionIdempotencyKey,
        incomingAttemptSequence: 1,
        incomingExecutionKey: attempt1.executionIdempotencyKey,
      }),
    ).toBe("same_attempt_replay");

    expect(
      classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1.executionIdempotencyKey,
        incomingAttemptSequence: 2,
        incomingExecutionKey: attempt2.executionIdempotencyKey,
      }),
    ).toBe("next_attempt_allowed");

    expect(
      classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1.executionIdempotencyKey,
        incomingAttemptSequence: 1,
        incomingExecutionKey: attempt2.executionIdempotencyKey,
      }),
    ).toBe("key_reuse_conflict");

    expect(
      classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 1,
        recordedExecutionKey: attempt1.executionIdempotencyKey,
        incomingAttemptSequence: 2,
        incomingExecutionKey: attempt1.executionIdempotencyKey,
      }),
    ).toBe("key_reuse_conflict");

    expect(
      classifyDunningRetryPrepareTransition({
        recordedAttemptSequence: 2,
        recordedExecutionKey: attempt2.executionIdempotencyKey,
        incomingAttemptSequence: 1,
        incomingExecutionKey: attempt1.executionIdempotencyKey,
      }),
    ).toBe("attempt_regression_refused");
  });
});
