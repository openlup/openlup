import { describe, expect, it } from "vitest";
import { acceptsRenewalReference, RENEWAL_REFERENCE_MAX, type RenewalPaymentRow } from "../../src/subscriptions/renewalPaymentReference.js";

const attempts = (count: number): RenewalPaymentRow["attempts"] => Array.from({ length: count }, (_, number) => ({ id: `attempt-${number}`, own: false,
  reference: null, late: false, names: [], customerRef: null }));
const row: RenewalPaymentRow = { operationId: "operation", fingerprint: "fingerprint", state: "attempt_prepared",
  operationRef: null, retry: null, subscriptionId: "subscription", orderId: "order", paymentId: "payment", attempts: attempts(1), complete: true, payable: true, intentId: "intent", intentStatus: "created",
  amountMinor: 200, currency: "XXX", attemptId: "attempt", provider: "gateway", attemptStatus: "created", attemptRef: null,
  providerKey: "key", providerFingerprint: "print", accountRef: null, netFixed: false };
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
    [{ attempts: attempts(2) }, false],
    [{ provider: "other" }, false],
    [{ attemptRef: "pi_2" }, false],
    [{ operationRef: "pi_2" }, false],
    [{ retry: "prepared", state: "refused", operationRef: "first-attempt", attempts: attempts(2), intentStatus: "failed" }, false],
  ] as const)("%j gives %s", (change, accepted) => {
    expect(acceptsRenewalReference({ ...row, ...change }, "gateway", "pi_1")).toBe(accepted);
  });
  it("counts the length of a reference in characters, as the database does", () => {
    const longest = "😀".repeat(RENEWAL_REFERENCE_MAX);
    expect([longest, longest + "x", " "].map(reference => acceptsRenewalReference(row, "gateway", reference))).toEqual([true, false, false]);
  });
});
