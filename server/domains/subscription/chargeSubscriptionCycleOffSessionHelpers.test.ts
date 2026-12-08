import { describe, expect, it } from "vitest";
import type { DueSubscription } from "./chargeSubscriptionCycleOffSession.js";
import {
  failureResult,
  providerCustomerRef,
  readTotalGrossMinor,
  tpayPayer,
  validateProviderChargeInput,
} from "./chargeSubscriptionCycleOffSessionHelpers.js";

const stripeDue: DueSubscription = {
  subscriptionId: "sub_123",
  clientId: "client_123",
  nextCycleAt: "2026-07-20T10:00:00.000Z",
  currency: "PLN",
  providerKind: "stripe",
  providerCustomerRef: " cus_123 ",
  providerMethodRef: " pm_123 ",
  methodKind: "card",
  payerEmail: null,
  payerName: null,
  methodStatus: "active",
  methodActive: true,
  methodExpiresAt: null,
  methodClientId: "client_123",
};
// The customer reference is now chosen by what the rail expects of a payer, not
// by which provider the row names.
const providerCustomer = { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false };
const contactAsCustomer = { requiresPayerBlock: true, customerRefFallsBackToContactEmail: true };

describe("chargeSubscriptionCycleOffSessionHelpers", () => {
  it("keeps payment-method preflight fail-closed before provider execution", () => {
    expect(validateProviderChargeInput(stripeDue)).toBeNull();
    expect(validateProviderChargeInput({ ...stripeDue, providerMethodRef: null }))
      .toBe("missing_provider_method_ref");
    expect(validateProviderChargeInput({
      ...stripeDue,
      providerKind: "tpay",
      providerCustomerRef: null,
      providerMethodRef: "blik_payid_123",
      methodKind: "card",
      payerEmail: "customer@example.invalid",
    })).toBe("tpay_recurring_requires_blik_payid");
  });

  it("evaluates method expiry against the supplied now reference instead of wall time", () => {
    const methodExpiresAt = "2026-07-15T00:00:00.000Z";
    expect(validateProviderChargeInput({ ...stripeDue, methodExpiresAt }, "2026-07-14T23:59:59.000Z"))
      .toBeNull();
    expect(validateProviderChargeInput({ ...stripeDue, methodExpiresAt }, "2026-07-15T00:00:00.000Z"))
      .toBe("payment_method_invalid");
  });

  it("normalizes provider customer and Tpay payer facts", () => {
    expect(providerCustomerRef(stripeDue, providerCustomer)).toBe("cus_123");
    expect(providerCustomerRef({
      ...stripeDue,
      providerKind: "tpay",
      providerCustomerRef: null,
      payerEmail: " payer@example.invalid ",
    }, contactAsCustomer)).toBe("payer@example.invalid");
    // The same row without that capability keeps no customer reference at all:
    // the fallback is the rail's, not the provider name's.
    expect(providerCustomerRef({
      ...stripeDue,
      providerKind: "tpay",
      providerCustomerRef: null,
      payerEmail: " payer@example.invalid ",
    }, providerCustomer)).toBeUndefined();
    expect(tpayPayer({
      ...stripeDue,
      providerKind: "tpay",
      payerEmail: " payer@example.invalid ",
      payerName: " Anna ",
    })).toEqual({ email: "payer@example.invalid", name: "Anna" });
  });

  it("reads only positive integer gross totals from the locked order snapshot", () => {
    expect(readTotalGrossMinor({ totals: { totalGross: { amountMinor: 2599 } } })).toBe(2599);
    expect(readTotalGrossMinor({ totals: { totalGross: { amountMinor: 0 } } })).toBeNull();
    expect(readTotalGrossMinor({ totals: { totalGross: { amountMinor: 12.5 } } })).toBeNull();
    expect(readTotalGrossMinor({ totals: {} })).toBeNull();
  });

  it("keeps failure results explicit when preflight cannot build a payable cycle", () => {
    expect(failureResult(stripeDue, null, 4, null, null, "invalid_totals")).toEqual({
      subscriptionId: "sub_123",
      outcome: "failed",
      cycleId: null,
      cycleNumber: 4,
      orderId: null,
      paymentIntentId: null,
      attemptStatus: null,
      replayed: false,
      dunningCaseId: null,
      retryAttempt: null,
      reason: "invalid_totals",
    });
  });
});
