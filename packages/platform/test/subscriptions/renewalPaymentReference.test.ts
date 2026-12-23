import { describe, expect, it } from "vitest";
import { refuseRenewalReference, type RenewalPaymentRow } from "../../src/subscriptions/renewalPaymentReference.js";

const row: RenewalPaymentRow = { operationId: "operation", fingerprint: "fingerprint", identityKey: "identity", state: "attempt_prepared",
  operationRef: null, running: false, intentId: "intent", orderId: "order", cycleId: "cycle", amountMinor: 200, currency: "XXX",
  attemptId: "attempt", provider: "gateway", attemptStatus: "created", attemptRef: null, providerKey: "key", providerFingerprint: "print",
  retried: false, intentStatus: "created" };
const saved = { attemptStatus: "processing", attemptRef: "pi_1", operationRef: "pi_1" };

describe("refuseRenewalReference", () => {
  it.each([
    [{}, null],
    [{ operationRef: "pi_1" }, null],
    [{ ...saved, operationRef: null }, null],
    [saved, null],
    [{ state: "succeeded" }, "already_settled"],
    [{ state: "refused" }, "already_settled"],
    [{ state: "claimed" }, "payment_not_prepared"],
    [{ intentId: null }, "payment_not_prepared"],
    [{ attemptId: null }, "payment_not_prepared"],
    [{ attemptStatus: "failed" }, "payment_not_prepared"],
    [{ intentStatus: "failed" }, "payment_not_prepared"],
    [{ ...saved, intentStatus: "settled" }, null],
    [{ retried: true }, "payment_ambiguous"],
    [{ provider: "other" }, "provider_mismatch"],
    [{ attemptRef: "pi_2" }, "another_reference_saved"],
    [{ operationRef: "pi_2" }, "another_reference_saved"],
    [{ running: true }, "run_active"],
  ] as const)("%j gives %s", (change, refusal) => {
    expect(refuseRenewalReference({ ...row, ...change }, "gateway", "pi_1")).toBe(refusal);
  });
  it("names a missing renewal", () => { expect(refuseRenewalReference(null, "gateway", "pi_1")).toBe("operation_unknown"); });
});
