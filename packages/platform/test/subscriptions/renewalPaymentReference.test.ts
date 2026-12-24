import { describe, expect, it } from "vitest";
import { acceptsRenewalReference, RENEWAL_REFERENCE_MAX, type RenewalPaymentRow } from "../../src/subscriptions/renewalPaymentReference.js";

const row: RenewalPaymentRow = { operationId: "operation", fingerprint: "fingerprint", state: "attempt_prepared",
  operationRef: null, retry: null, earlier: null, subscriptionId: "subscription", orderId: "order", paymentId: "payment", attempts: 1, intentId: "intent", intentStatus: "created",
  amountMinor: 200, currency: "XXX", attemptId: "attempt", provider: "gateway", attemptStatus: "created", attemptRef: null,
  providerKey: "key", providerFingerprint: "print", accountRef: null };
/** The payment of a retry after one decline in the reply. The store names the closed operation by the first attempt. */
const retry = { retry: "prepared", state: "refused", operationRef: "first-attempt", attempts: 2, intentStatus: "failed", earlier: ["pi_0"] };
const saved = { attemptStatus: "processing", attemptRef: "pi_1", operationRef: "pi_1" };

describe("acceptsRenewalReference", () => {
  it.each([
    [{}, true],
    [{ operationRef: "pi_1" }, true],
    [{ ...saved, operationRef: null }, true],
    [saved, true],
    [{ ...saved, intentStatus: "settled" }, true],
    [{ state: "succeeded" }, false],
    [{ state: "refused" }, false],
    [{ state: "claimed" }, false],
    [{ attemptId: null }, false],
    [{ attemptStatus: "failed" }, false],
    [{ intentStatus: "failed" }, false],
    [{ retry: "waiting" }, false],
    [{ attempts: 2 }, false],
    [{ provider: "other" }, false],
    [{ attemptRef: "pi_2" }, false],
    [{ operationRef: "pi_2" }, false],
    [retry, true],
    [{ ...retry, attempts: 3, earlier: ["pi_0", "pi_2"] }, true],
    [{ ...retry, earlier: null }, false],
    [{ ...retry, attempts: 1, earlier: [] }, false],
    [{ ...retry, attempts: 3 }, false],
    [{ ...retry, earlier: ["pi_1"] }, false],
    [{ ...retry, attempts: 3, earlier: ["pi_0", null] }, false],
    [{ ...retry, earlier: [""] }, false],
    [{ ...retry, attemptRef: "pi_1" }, false],
    [{ ...retry, attemptStatus: "failed" }, false],
    [{ ...retry, intentStatus: "settled" }, false],
    [{ ...retry, intentStatus: "cancelled" }, false],
    [{ ...retry, provider: "other" }, false],
  ] as const)("%j gives %s", (change, accepted) => {
    expect(acceptsRenewalReference({ ...row, ...change }, "gateway", "pi_1")).toBe(accepted);
  });
  it("counts the length of a reference in characters, as the database does", () => {
    const longest = "😀".repeat(RENEWAL_REFERENCE_MAX);
    expect([longest, longest + "x", " "].map(reference => acceptsRenewalReference(row, "gateway", reference))).toEqual([true, false, false]);
  });
});
