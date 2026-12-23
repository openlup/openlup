import { describe, expect, it } from "vitest";
import { acceptsRenewalReference, type RenewalPaymentRow } from "../../src/subscriptions/renewalPaymentReference.js";

const row: RenewalPaymentRow = { operationId: "operation", fingerprint: "fingerprint", state: "attempt_prepared",
  operationRef: null, running: false, retried: false, attempts: 1, successStored: false, intentId: "intent", intentStatus: "created",
  amountMinor: 200, currency: "XXX", attemptId: "attempt", provider: "gateway", attemptStatus: "created", attemptRef: null,
  providerKey: "key", providerFingerprint: "print", accountRef: null };
const saved = { attemptStatus: "processing", attemptRef: "pi_1", operationRef: "pi_1" };

describe("acceptsRenewalReference", () => {
  it.each([
    [{}, true],
    [{ operationRef: "pi_1" }, true],
    [{ ...saved, operationRef: null }, true],
    [saved, true],
    [{ ...saved, intentStatus: "settled" }, true],
    [{ running: true }, true],
    [{ state: "succeeded" }, false],
    [{ state: "refused" }, false],
    [{ state: "claimed" }, false],
    [{ attemptId: null }, false],
    [{ attemptStatus: "failed" }, false],
    [{ intentStatus: "failed" }, false],
    [{ retried: true }, false],
    [{ attempts: 2 }, false],
    [{ provider: "other" }, false],
    [{ attemptRef: "pi_2" }, false],
    [{ operationRef: "pi_2" }, false],
  ] as const)("%j gives %s", (change, accepted) => {
    expect(acceptsRenewalReference({ ...row, ...change }, "gateway", "pi_1")).toBe(accepted);
  });
});
