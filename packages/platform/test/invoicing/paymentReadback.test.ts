import { expect, it, vi } from "vitest";
import type { PaymentReadbackIdentityMismatch } from "@openlup/platform/payments/contracts";
import { readInvoicePaymentEvidence } from "../../src/invoicing/index.js";

it("reads the supplied payment identity and preserves normalized, unknown and unavailable evidence", async () => {
  const payment = { provider: "money-a", providerPaymentId: "final-claimed-id" };
  const provider = { readPayment: vi.fn(async () => ({ status: "succeeded" as "succeeded" | "unknown", providerStatus: "settled", amountMinor: 999 as number | null, currency: " xts " as string | null })) };
  expect(await readInvoicePaymentEvidence(payment, provider)).toEqual({ providerStatus: "succeeded", providerAmountCents: 999, providerCurrency: "XTS", providerEvidence: { source: "provider_api", provider: "money-a", providerPaymentId: "final-claimed-id", providerStatus: "settled", amountAvailable: true, currencyAvailable: true } });
  expect(provider.readPayment).toHaveBeenCalledWith({ providerPaymentId: "final-claimed-id" });
  provider.readPayment.mockResolvedValueOnce({ status: "unknown", providerStatus: "pending_lookup", amountMinor: null, currency: null });
  expect(await readInvoicePaymentEvidence(payment, provider)).toMatchObject({ providerStatus: "unknown", providerAmountCents: null, providerCurrency: null });
  provider.readPayment.mockResolvedValueOnce({ status: "succeeded", providerStatus: "settled", amountMinor: 1.2, currency: "invalid" });
  expect(await readInvoicePaymentEvidence(payment, provider)).toMatchObject({ providerStatus: "succeeded", providerAmountCents: null, providerCurrency: null });
  provider.readPayment.mockRejectedValueOnce(new Error("unavailable"));
  expect(await readInvoicePaymentEvidence(payment, provider)).toMatchObject({ providerStatus: "unavailable", providerEvidence: { unavailableReason: "provider_read_failed" } });
  expect(await readInvoicePaymentEvidence(payment, undefined)).toMatchObject({ providerStatus: "unavailable", providerEvidence: { unavailableReason: "provider_not_configured" } });
  provider.readPayment.mockClear();
  expect(await readInvoicePaymentEvidence({ ...payment, providerPaymentId: null }, provider)).toMatchObject({ providerStatus: "unavailable", providerEvidence: { unavailableReason: "provider_payment_id_missing" } });
  expect(provider.readPayment).not.toHaveBeenCalled();
});

it.each([
  { observed: null, configured: 900, expectedStatus: "succeeded", expectedReason: undefined },
  { observed: null, configured: 700, expectedStatus: "unknown", expectedReason: "provider_configured_amount_mismatch" },
  { observed: null, configured: undefined, expectedStatus: "succeeded", expectedReason: undefined },
  { observed: 0, configured: 900, expectedStatus: "succeeded", expectedReason: undefined },
  { observed: 800, configured: 900, expectedStatus: "succeeded", expectedReason: undefined },
])("keeps payment observations ($observed) distinct from configured money ($configured)", async ({
  observed, configured, expectedStatus, expectedReason,
}) => {
  const payment = { provider: "money-a", providerPaymentId: "final-claimed-id", amountCents: 900 };
  const readPayment = vi.fn(async () => ({
    status: "succeeded" as const, providerStatus: "settled", amountMinor: observed, configuredAmountMinor: configured, currency: "XTS",
  }));
  const result = await readInvoicePaymentEvidence(payment, { readPayment });
  expect(result).toMatchObject({
    providerStatus: expectedStatus,
    providerAmountCents: observed,
    providerEvidence: { amountAvailable: observed !== null, providerStatus: "settled" },
  });
  expect(result.providerEvidence.unavailableReason).toBe(expectedReason);
  expect(result.providerEvidence.configuredComparisonAmountCents).toBe(observed === null ? configured : undefined);
});

it.each([
  { name: "a custom identity refusal", error: { code: "provider_payment_identity_mismatch" } satisfies PaymentReadbackIdentityMismatch,
    status: "unknown", reason: "provider_payment_identity_mismatch" },
  { name: "an ordinary error with the same message", error: new Error("provider_payment_identity_mismatch"),
    status: "unavailable", reason: "provider_read_failed" },
  { name: "an error with an unreadable code", error: { get code() { throw new Error("unreadable"); } },
    status: "unavailable", reason: "provider_read_failed" },
])("classifies $name by its code", async ({ error, status, reason }) => {
  const payment = { provider: "money-a", providerPaymentId: "final-claimed-id" };
  await expect(readInvoicePaymentEvidence(payment, { readPayment: async () => { throw error; } })).resolves.toMatchObject({
    providerStatus: status, providerEvidence: { unavailableReason: reason },
  });
});

it("consults provider.resolveReadbackId before reading and avoids querying display-only ids", async () => {
  const readPayment = vi.fn(async () => ({
    status: "succeeded" as const, providerStatus: "correct", amountMinor: 1200, currency: "XTS",
  }));
  const resolveReadbackId = vi.fn((snapshot: { providerSessionId?: string | null; providerPaymentId?: string | null }) =>
    snapshot.providerSessionId ?? (snapshot.providerPaymentId && !/^TR-/i.test(snapshot.providerPaymentId) ? snapshot.providerPaymentId : null));

  await expect(readInvoicePaymentEvidence(
    { provider: "rail-a", providerPaymentId: "TR-123", providerSessionId: "tx-api-1" },
    { readPayment, resolveReadbackId },
  )).resolves.toMatchObject({
    providerStatus: "succeeded",
    providerAmountCents: 1200,
    providerEvidence: { providerPaymentId: "TR-123", readbackPaymentId: "tx-api-1" },
  });
  expect(readPayment).toHaveBeenCalledWith({ providerPaymentId: "tx-api-1" });

  readPayment.mockRejectedValueOnce(new Error("unavailable"));
  await expect(readInvoicePaymentEvidence(
    { provider: "rail-a", providerPaymentId: "TR-123", providerSessionId: "tx-api-1" },
    { readPayment, resolveReadbackId },
  )).resolves.toMatchObject({
    providerStatus: "unavailable",
    providerEvidence: { providerPaymentId: "TR-123", readbackPaymentId: "tx-api-1", unavailableReason: "provider_read_failed" },
  });

  readPayment.mockRejectedValueOnce({ code: "provider_payment_identity_mismatch" } satisfies PaymentReadbackIdentityMismatch);
  await expect(readInvoicePaymentEvidence(
    { provider: "rail-a", providerPaymentId: "TR-123", providerSessionId: "tx-api-1" },
    { readPayment, resolveReadbackId },
  )).resolves.toMatchObject({
    providerStatus: "unknown",
    providerEvidence: { providerPaymentId: "TR-123", readbackPaymentId: "tx-api-1", unavailableReason: "provider_payment_identity_mismatch" },
  });

  readPayment.mockClear();
  await expect(readInvoicePaymentEvidence(
    { provider: "rail-a", providerPaymentId: "TR-123", providerSessionId: null },
    { readPayment, resolveReadbackId },
  )).resolves.toMatchObject({
    providerStatus: "unavailable",
    providerAmountCents: null,
    providerEvidence: { providerPaymentId: "TR-123", unavailableReason: "provider_readback_id_unavailable" },
  });
  expect(readPayment).not.toHaveBeenCalled();
});

it("requires a bound readback and verifies the returned provider reference when selected", async () => {
  const payment = { provider: "money-a", providerPaymentId: "expected", providerSessionId: "session" };
  const readPayment = vi.fn(async () => ({ status: "succeeded" as const, providerStatus: "paid",
    amountMinor: 120, currency: "XXX", title: "expected" }));
  const strict = { requireReadbackId: true, verifyReference: (e: { title: string | null; expected: string }) => e.title === e.expected };
  const resolveReadbackId = () => "bound";
  expect(await readInvoicePaymentEvidence(payment, { readPayment, resolveReadbackId: () => null }, strict))
    .toMatchObject({ providerStatus: "unknown", providerAmountCents: null });
  expect(await readInvoicePaymentEvidence({ ...payment, providerPaymentId: null }, { readPayment }, strict))
    .toMatchObject({ providerStatus: "unknown" });
  expect(readPayment).not.toHaveBeenCalled();
  expect(await readInvoicePaymentEvidence(payment, { readPayment, resolveReadbackId }, strict))
    .toMatchObject({ providerStatus: "succeeded", providerAmountCents: 120 });
  for (const title of ["other", ""]) {
    readPayment.mockResolvedValueOnce({ title, status: "succeeded", providerStatus: "paid", amountMinor: 120, currency: "XXX" });
    const answer = await readInvoicePaymentEvidence(payment, { readPayment, resolveReadbackId }, strict);
    expect(answer).toMatchObject({ providerStatus: "unknown", providerAmountCents: null,
      providerEvidence: { unavailableReason: "provider_payment_identity_mismatch" } });
  }
  expect(await readInvoicePaymentEvidence(payment, { readPayment }, {
    verifyReference: () => { throw Error("offline"); },
  })).toMatchObject({ providerStatus: "unknown" });
});
