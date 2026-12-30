import type { PaymentReadbackIdentityMismatch } from "@openlup/platform/payments/contracts";
import { createTestAccountingProvider } from "../../adapters/accounting/testAccountingProvider.js";
import { describe, expect, it, vi } from "vitest";
import {
  runAccountingInvoiceDeliveryJob,
  runAccountingInvoiceIssueJob,
  runAccountingInvoiceCorrectionJob,
  runAccountingKsefStatusJob,
} from "./accountingJobService.js";
import { createFulfillmentHandoffInvoiceHandler } from "./fulfillmentHandoffInvoiceHandler.js";
import { COMMERCE_FULFILLMENT_HANDED_OVER_EVENT_TYPE } from "../../../src/lib/fulfillmentHandoffOutboxContract.js";
import type { AccountingRuntimeConfig } from "./accountingRuntimeConfig.js";
import type { AccountingCorrectionOutboxTarget, AccountingInvoiceRuntimePort, ClaimedAccountingInvoiceIssue } from "../../../src/domains/accounting/ports.js";
import { AccountingInvoicePersistenceError } from "../../../src/domains/accounting/ports.js";

const claim: ClaimedAccountingInvoiceIssue = {
  outboxId: "outbox-1",
  attemptCount: 1,
  providerKind: "fakturownia",
  payment: {
    intentId: "intent-1",
    provider: "stripe",
    providerPaymentId: "pi_123",
    amountCents: 1080,
    currency: "PLN",
    localSettlementState: "unavailable",
  },
  invoice: {
    id: "invoice-1",
    orderId: "order-1",
    orderRef: "ORDER-1",
    invoiceRef: "ORDER-1:base",
    documentKind: "b2c_named",
    ksefRequired: false,
    currency: "PLN",
    buyerSnapshot: { name: "Client", email: "client@example.test", taxId: null },
    orderSnapshot: {},
    taxSnapshot: {},
    linesSnapshot: [{ name: "Food", quantity: 1, totalGrossMinor: 1080, vatRate: "8" }],
    totalNetCents: 1000,
    totalGrossCents: 1080,
    paymentCompletedAt: "2026-06-05T10:00:00.000Z",
    packageShippedAt: "2026-06-06T11:00:00.000Z",
    providerPaymentId: "pi_123",
    metadata: { paymentProvider: "stripe" },
  },
};

describe("accounting job service", () => {
  it("retains the host handoff event descriptor", () => {
    const handler = createFulfillmentHandoffInvoiceHandler({
      accountingPort: { requestInvoiceIssueFromPaidOrder: vi.fn(), requestInvoiceIssueFromFulfillmentHandoff: vi.fn() },
      providerKind: "host-fiscal", issueTrigger: "handoff",
    });
    expect(handler.eventType).toBe(COMMERCE_FULFILLMENT_HANDED_OVER_EVENT_TYPE);
    expect(handler.timeoutMs).toBe(10_000);
  });

  it("does not claim work or call provider when create flag is disabled", async () => {
    const port = portStub();
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: false, b2cEmailEnabled: true, ksefPollEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: true, skipped: true, reason: "create_disabled" });

    expect(port.claimInvoiceIssues).not.toHaveBeenCalled();
    expect(provider.createInvoice).not.toHaveBeenCalled();
  });

  it("keeps provider-posture env out of issue options and does not send B2C email inline", async () => {
    const port = portStub({ claims: [claim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true, b2cEmailEnabled: true, ksefPollEnabled: false }),
      env: { FAKTUROWNIA_ENV: "production" },
    })).resolves.toMatchObject({ ok: true, checked: 1, updated: 1 });

    expect(provider.createInvoice).toHaveBeenCalledWith(expect.objectContaining({
      documentKind: "b2c_named",
      governmentClearanceRequired: false,
    }), {
      recoveryLookupRequired: false,
    });
    expect(port.preflightInvoiceIssuePayment).toHaveBeenCalledTimes(2);
    expect(port.preflightInvoiceIssuePayment.mock.invocationCallOrder[0]).toBeLessThan(port.preflightInvoiceIssuePayment.mock.invocationCallOrder[1]);
    expect(port.preflightInvoiceIssuePayment.mock.invocationCallOrder[1]).toBeLessThan(provider.createInvoice.mock.invocationCallOrder[0]);
    expect(provider.createInvoice.mock.invocationCallOrder[0]).toBeLessThan(port.markInvoiceIssueSucceeded.mock.invocationCallOrder[0]);
    expect(port.markInvoiceIssueSucceeded).toHaveBeenCalledWith({
      outboxId: "outbox-1", claimAttemptCount: 1,
      providerInvoiceId: "provider-123", providerInvoiceNumber: "FV/1/2026", providerRaw: { id: 123, number: "FV/1/2026" },
    });
    expect(port.preflightInvoiceIssuePayment).toHaveBeenNthCalledWith(1, {
      invoiceId: "invoice-1", outboxId: "outbox-1", claimAttemptCount: 1,
      providerStatus: "unavailable", providerAmountCents: null, providerCurrency: null,
      providerEvidence: { source: "local_canonical_snapshot" },
    });
    expect(port.preflightInvoiceIssuePayment).toHaveBeenNthCalledWith(2, {
      invoiceId: "invoice-1", outboxId: "outbox-1", claimAttemptCount: 1,
      providerStatus: "unavailable", providerAmountCents: null, providerCurrency: null,
      providerEvidence: { source: "provider_api", provider: claim.payment.provider, providerPaymentId: claim.payment.providerPaymentId, unavailableReason: "provider_not_configured" },
    });
  });

  it("requires provider recovery lookup after an invoice issue is re-claimed", async () => {
    const port = portStub({ claims: [{ ...claim, attemptCount: 2 }] });
    const provider = providerStub();

    await runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    });

    expect(provider.createInvoice).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      recoveryLookupRequired: true,
    }));
  });

  it("does not call the document provider when the final payment preflight blocks", async () => {
    const port = portStub({ claims: [claim] });
    port.preflightInvoiceIssuePayment.mockResolvedValueOnce({
      ok: false,
      code: "accounting_invoice_provider_settlement_amount_mismatch",
      providerReadbackState: "unavailable",
      paymentIntentId: "intent-1",
    });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(port.preflightInvoiceIssuePayment).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: "invoice-1",
      providerStatus: "unavailable",
    }));
    expect(provider.createInvoice).not.toHaveBeenCalled();
    expect(port.markInvoiceIssueFailed).not.toHaveBeenCalled();
  });

  it.each([
    { name: "an identity refusal", error: { code: "provider_payment_identity_mismatch" } satisfies PaymentReadbackIdentityMismatch,
      status: "unknown", reason: "provider_payment_identity_mismatch", updated: 0 },
    { name: "a provider outage", error: new Error("network unavailable"),
      status: "unavailable", reason: "provider_read_failed", updated: 1 },
  ])("runs managed preflight after $name", async ({ error, status, reason, updated }) => {
    const port = portStub({ claims: [claim] });
    // The managed preflight permits unavailable reads and rejects an unknown settlement status.
    port.preflightInvoiceIssuePayment.mockImplementation(async ({ providerStatus }) => {
      const ok = providerStatus === "unavailable";
      return {
        ok,
        code: ok ? null : "accounting_invoice_provider_settlement_status_mismatch",
        providerReadbackState: ok ? "unavailable" : "mismatch",
        paymentIntentId: "intent-1",
      };
    });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
      paymentProviders: { [claim.payment.provider]: { readPayment: async () => { throw error; } } },
    })).resolves.toMatchObject({ checked: 1, updated, failures: 1 - updated });

    expect(port.preflightInvoiceIssuePayment).toHaveBeenNthCalledWith(2, expect.objectContaining({
      providerStatus: status,
      providerAmountCents: null,
      providerCurrency: null,
      providerEvidence: expect.objectContaining({ unavailableReason: reason }),
    }));
    expect(provider.createInvoice).toHaveBeenCalledTimes(updated);
    expect(port.markInvoiceIssueSucceeded).toHaveBeenCalledTimes(updated);
    expect(port.markInvoiceIssueFailed).not.toHaveBeenCalled();
  });

  it("does not let a stale success handler fail the newer claim", async () => {
    const port = portStub({ claims: [claim] });
    port.markInvoiceIssueSucceeded.mockRejectedValueOnce(
      new AccountingInvoicePersistenceError(
        "Accounting invoice issue success was fenced",
        "accounting_invoice_issue_claim_generation_mismatch",
      ),
    );
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(port.markInvoiceIssueFailed).not.toHaveBeenCalled();
  });

  it("terminally blocks an independent canonical mapper delta without scheduling a retry", async () => {
    const canonicalClaim: ClaimedAccountingInvoiceIssue = {
      ...claim,
      invoice: {
        ...claim.invoice,
        linesSnapshot: [{
          positionKind: "item",
          name: "Food",
          quantity: 1,
          unitGrossMinor: 1080,
          totalGrossMinor: 1080,
          unitNetMinor: 1000,
          totalNetMinor: 1000,
          vatRate: "23",
          vatRateBps: 800,
          catalogTotalGrossMinor: 1080,
          discountAllocatedMinor: 0,
        }],
        orderMoney: null,
      },
    };
    const port = portStub({ claims: [canonicalClaim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(port.blockInvoiceIssueCanonicalMapper).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: "invoice-1",
      outboxId: "outbox-1",
      claimAttemptCount: 1,
      code: "accounting_invoice_canonical_position_vat_label_mismatch",
    }));
    expect(port.markInvoiceIssueFailed).not.toHaveBeenCalled();
    expect(provider.createInvoice).not.toHaveBeenCalled();
  });

  it("allows staging policy to claim B2B provider email before KSeF acceptance", async () => {
    const port = portStub();
    const provider = providerStub();

    await runAccountingInvoiceDeliveryJob({
      port,
      provider,
      deliveryPort: deliveryStub(),
      expectedProviderKind: "fakturownia",
      config: config({ providerEmailEnabled: true, b2bEmailRequiresKsefAcceptance: false }),
    });

    expect(port.claimInvoiceDeliveries).toHaveBeenCalledWith(25, {
      requireKsefAcceptanceForB2b: false,
      orderId: null,
    });
  });

  it("passes targeted order id to issue and delivery claims", async () => {
    const port = portStub({ claims: [claim] });
    const provider = providerStub();

    await runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
      orderId: "order-1",
    });
    await runAccountingInvoiceDeliveryJob({
      port,
      provider,
      deliveryPort: deliveryStub(),
      expectedProviderKind: "fakturownia",
      config: config({ providerEmailEnabled: true }),
      orderId: "order-1",
    });

    expect(port.claimInvoiceIssues).toHaveBeenCalledWith(10, { orderId: "order-1" });
    expect(port.claimInvoiceDeliveries).toHaveBeenCalledWith(25, {
      requireKsefAcceptanceForB2b: true,
      orderId: "order-1",
    });
  });

  it("fails the issue outbox when provider create fails before an invoice exists", async () => {
    const port = portStub({ claims: [claim] });
    const provider = providerStub();
    provider.createInvoice.mockRejectedValueOnce(new Error("provider buyer_email=client@example.test"));

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true, b2cEmailEnabled: true, ksefPollEnabled: false }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(port.markInvoiceIssueFailed).toHaveBeenCalledWith(expect.objectContaining({
      error: { message: "provider buyer_email=[redacted-email]" },
      claimAttemptCount: 1,
    }));
  });

  it("issues discounted claims with positions reconciled to the charged total", async () => {
    const discountedClaim = {
      ...claim,
      invoice: {
        ...claim.invoice,
        // Catalog lines sum 20100; the customer was charged 11175 (bundle discount).
        linesSnapshot: [3, 3, 3, 2, 2, 2].map((quantity, index) => ({
          name: `Food ${index + 1}`,
          quantity,
          unitGrossMinor: 1340,
          totalGrossMinor: 1340 * quantity,
          vatRate: "8",
        })),
        totalNetCents: 10347,
        totalGrossCents: 11175,
      },
    };
    const port = portStub({ claims: [discountedClaim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: true, checked: 1, updated: 1 });

    const snapshot = (provider.createInvoice.mock.calls as unknown as unknown[][])[0][0] as {
      chargedTotalGrossMinor?: number;
      lines: Array<{ totalGrossMinor?: number }>;
    };
    expect(snapshot.chargedTotalGrossMinor).toBe(11175);
    expect(snapshot.lines.reduce((sum: number, line) => sum + (line.totalGrossMinor ?? 0), 0)).toBe(11175);
  });

  it("issues shipping-charged claims with an explicit Dostawa position", async () => {
    const shippedClaim = {
      ...claim,
      invoice: {
        ...claim.invoice,
        // Charged above the item lines: flat shipping with no line to carry
        // it. With the order money breakdown the residual becomes a position.
        linesSnapshot: [{ name: "Food", quantity: 1, totalGrossMinor: 1490, vatRate: "8" }],
        totalGrossCents: 2990,
        orderMoney: { subtotalCents: 1490, discountCents: 0, shippingCents: 1500, shippingDiscountCents: 0, totalCents: 2990 },
      },
    };
    const port = portStub({ claims: [shippedClaim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: true, checked: 1, updated: 1 });

    const snapshot = (provider.createInvoice.mock.calls as unknown as unknown[][])[0][0] as {
      chargedTotalGrossMinor?: number;
      lines: Array<{ name: string; totalGrossMinor?: number }>;
    };
    expect(snapshot.lines.map((line) => line.name)).toEqual(["Food", "Dostawa"]);
    expect(snapshot.lines.reduce((sum: number, line) => sum + (line.totalGrossMinor ?? 0), 0)).toBe(2990);
    expect(snapshot.chargedTotalGrossMinor).toBe(2990);
  });

  it("fails the issue outbox closed when positions cannot match the charged total", async () => {
    const unreconcilableClaim = {
      ...claim,
      invoice: {
        ...claim.invoice,
        // Charged above the line totals (e.g. a shipping charge with no line).
        linesSnapshot: [{ name: "Food", quantity: 1, totalGrossMinor: 1490, vatRate: "8" }],
        totalGrossCents: 2480,
      },
    };
    const port = portStub({ claims: [unreconcilableClaim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(provider.createInvoice).not.toHaveBeenCalled();
    expect(port.markInvoiceIssueFailed).toHaveBeenCalledWith(expect.objectContaining({
      outboxId: "outbox-1",
      claimAttemptCount: 1,
      error: { message: "accounting_invoice_lines_below_charged_total lines=1490 charged=2480" },
    }));
  });

  it("blocks B2B KSeF issue before provider call when buyer NIP is invalid", async () => {
    const invalidB2bClaim = {
      ...claim,
      invoice: {
        ...claim.invoice,
        documentKind: "b2b_vat",
        ksefRequired: true,
        buyerSnapshot: {
          ...claim.invoice.buyerSnapshot,
          taxId: "123",
          companyName: "Broken Tax Id Sp. z o.o.",
        },
      },
    };
    const port = portStub({ claims: [invalidB2bClaim] });
    const provider = providerStub();

    await expect(runAccountingInvoiceIssueJob({
      port,
      provider,
      config: config({ createEnabled: true }),
      env: {},
    })).resolves.toMatchObject({ ok: false, checked: 1, updated: 0, failures: 1 });

    expect(provider.createInvoice).not.toHaveBeenCalled();
    expect(port.markInvoiceIssueFailed).toHaveBeenCalledWith(expect.objectContaining({
      outboxId: "outbox-1",
      error: { message: "fakturownia_b2b_invoice_invalid_tax_id" },
    }));
  });

  it("polls KSeF only when poll flag is enabled", async () => {
    const port = portStub({
      ksefTargets: [{ invoiceId: "invoice-1", providerInvoiceId: "provider-123", ksefStatus: "pending" }],
    });
    const provider = providerStub();

    await expect(runAccountingKsefStatusJob({
      port,
      provider,
      config: config({ createEnabled: false, b2cEmailEnabled: false, ksefPollEnabled: true }),
    })).resolves.toMatchObject({ ok: true, checked: 1, updated: 1 });

    expect(provider.getInvoiceKsefStatus).toHaveBeenCalledWith("provider-123");
    expect(port.recordKsefStatus).toHaveBeenCalledWith(expect.objectContaining({
      invoiceId: "invoice-1",
      ksefStatus: "accepted",
    }));
    expect(provider.downloadKsefAttachment).toHaveBeenCalledWith("provider-123", "gov");
    expect(provider.downloadKsefAttachment).toHaveBeenCalledWith("provider-123", "gov_upo");
    expect(port.recordProviderDocumentSync).toHaveBeenCalledWith(expect.objectContaining({
      providerPdfRef: "fakturownia:invoice:provider-123:pdf",
      providerXmlRef: "fakturownia:invoice:provider-123:gov",
      providerUpoRef: "fakturownia:invoice:provider-123:gov_upo",
    }));
  });
});

function providerStub() {
  return {
    createInvoice: vi.fn(async () => ({
      providerInvoiceId: "provider-123",
      providerInvoiceNumber: "FV/1/2026",
      raw: { id: 123, number: "FV/1/2026" },
    })),
    createFullCorrection: vi.fn(async () => ({
      providerInvoiceId: "provider-correction-123",
      providerInvoiceNumber: "KOR/1/2026",
      raw: { id: 456, number: "KOR/1/2026" },
    })),
    downloadInvoicePdf: vi.fn(async () => ({ content: Buffer.from("%PDF-1.4"), contentType: "application/pdf" })),
    downloadKsefAttachment: vi.fn(async (_providerInvoiceId: string, kind: "gov" | "gov_upo") => ({
      content: Buffer.from(`<${kind}/>`),
      contentType: "application/xml",
    })),
    getInvoiceKsefStatus: vi.fn(async () => ({
      ksefStatus: "accepted" as const,
      ksefNumber: "KSEF-1",
      raw: { gov_status: "accepted", gov_id: "KSEF-1" },
    })),
  };
}

function portStub({
  claims = [],
  ksefTargets = [],
}: {
  claims?: typeof claim[];
  ksefTargets?: Array<{ invoiceId: string; providerKind?: string; providerInvoiceId: string; providerInvoiceNumber?: string | null; ksefStatus: string }>;
} = {}) {
  return {
    claimInvoiceIssues: vi.fn(async () => claims),
    preflightInvoiceIssuePayment: vi.fn<AccountingInvoiceRuntimePort["preflightInvoiceIssuePayment"]>(async () => ({
      ok: true,
      code: null,
      providerReadbackState: "unavailable",
      paymentIntentId: "intent-1",
    })),
    blockInvoiceIssueCanonicalMapper: vi.fn(async () => undefined),
    markInvoiceIssueSucceeded: vi.fn(async () => undefined),
    markInvoiceIssueFailed: vi.fn(async () => undefined),
    claimInvoiceDeliveries: vi.fn(async () => []),
    markInvoiceDeliverySucceeded: vi.fn(async () => undefined),
    markInvoiceDeliveryFailed: vi.fn(async () => undefined),
    markInvoiceDeliveryUncertain: vi.fn(async () => undefined),
    listKsefPollTargets: vi.fn(async () => ksefTargets.map((target) => ({
      providerKind: "fakturownia",
      providerInvoiceNumber: "FV/1/2026",
      ...target,
    }))),
    recordKsefStatus: vi.fn(async () => undefined),
    recordProviderDocumentSync: vi.fn(async () => undefined),
    claimInvoiceCorrections: vi.fn(async (): Promise<AccountingCorrectionOutboxTarget[]> => []),
    markInvoiceCorrectionSucceeded: vi.fn(async () => undefined),
    markInvoiceCorrectionFailed: vi.fn(async () => undefined),
  };
}

function deliveryStub() {
  return { sendInvoiceDocument: vi.fn() };
}

function config(overrides: Partial<AccountingRuntimeConfig> = {}): AccountingRuntimeConfig {
  return {
    requestEnabled: false,
    createEnabled: false,
    b2cEmailEnabled: false,
    providerEmailEnabled: false,
    ksefPollEnabled: false,
    issueTrigger: "handoff",
    b2bEmailRequiresKsefAcceptance: true,
    ...overrides,
  };
}

it("selects only an explicit correction recovery bridge and preserves its exact request and fenced receipt", async () => {
  const port = portStub();
  const provider = providerStub();
  const input = { port, provider, config: config({ createEnabled: true }), env: {} };
  expect(await runAccountingInvoiceCorrectionJob(input)).toMatchObject({ skipped: true, reason: "correction_recovery_unsupported" });
  expect(port.claimInvoiceCorrections).not.toHaveBeenCalled();
  expect(provider.createFullCorrection).not.toHaveBeenCalled();
  const correction = { outboxId: "correction-one", attemptCount: 2, providerKind: claim.providerKind, invoiceId: claim.invoice.id, providerInvoiceId: "parent", correctionReason: "full refund", payload: { providerCreateIdentity: "accounting-correction:correction-one" }, invoice: { ...claim.invoice, providerInvoiceId: "parent", providerInvoiceNumber: null } };
  port.claimInvoiceCorrections.mockResolvedValueOnce([correction]);
  const createFullCorrection = vi.fn(async () => ({ providerInvoiceId: "correction", providerInvoiceNumber: null, raw: {} }));
  expect(await runAccountingInvoiceCorrectionJob({
    ...input, expectedProviderKind: "different", provider: { ...provider, correctionRecovery: { createFullCorrection } },
  })).toMatchObject({ failures: 1, updated: 0 });
  expect(createFullCorrection).not.toHaveBeenCalled();
  expect(port.markInvoiceCorrectionSucceeded).not.toHaveBeenCalled();
  port.claimInvoiceCorrections.mockResolvedValueOnce([correction]);
  expect(await runAccountingInvoiceCorrectionJob({ ...input, provider: { ...provider, correctionRecovery: { createFullCorrection } } })).toMatchObject({ checked: 1, updated: 1 });
  expect(createFullCorrection).toHaveBeenCalledWith(expect.objectContaining({ lines: expect.arrayContaining([expect.objectContaining({ totalGrossMinor: 1080 })]) }), {
    correctionReason: "full refund", correctedProviderInvoiceId: "parent", correctionRef: "accounting-correction:correction-one", correctionOid: expect.stringMatching(/^cor-[0-9a-f]{36}$/), recoveryLookupRequired: true,
  });
  expect(port.markInvoiceCorrectionSucceeded).toHaveBeenCalledWith({ outboxId: "correction-one", claimAttemptCount: 2, providerInvoiceId: "correction", providerInvoiceNumber: null, providerRaw: {} });
  expect(provider.createFullCorrection).not.toHaveBeenCalled();
});

it("derives deterministic short correctionOid values bounded to 40 chars across retries", async () => {
  const port = portStub();
  const outboxId = "e5000000-0000-4000-8000-000000000099";
  const correctionRef = `accounting-correction:${outboxId}`;
  const correction = {
    outboxId,
    attemptCount: 2,
    providerKind: claim.providerKind,
    invoiceId: claim.invoice.id,
    providerInvoiceId: "parent-1",
    correctionReason: "full refund",
    payload: { providerCreateIdentity: correctionRef },
    invoice: { ...claim.invoice, providerInvoiceId: "parent-1", providerInvoiceNumber: "INV/1" },
  };
  port.claimInvoiceCorrections.mockResolvedValueOnce([correction]).mockResolvedValueOnce([correction]);
  const seenOids: string[] = [];
  const createFullCorrection = vi.fn(async (_snapshot, opts: { correctionOid?: string }) => {
    if (opts.correctionOid) seenOids.push(opts.correctionOid);
    return { providerInvoiceId: "corr-1", providerInvoiceNumber: "KOR/1", raw: { id: 99 } };
  });
  const provider = { ...providerStub(), correctionRecovery: { createFullCorrection } };
  await expect(runAccountingInvoiceCorrectionJob({ port, provider, config: config({ createEnabled: true }), env: {} })).resolves.toMatchObject({ ok: true, updated: 1 });
  await expect(runAccountingInvoiceCorrectionJob({ port, provider, config: config({ createEnabled: true }), env: {} })).resolves.toMatchObject({ ok: true, updated: 1 });
  expect(seenOids).toHaveLength(2);
  expect(seenOids[0]).toBe(seenOids[1]);
  expect(seenOids[0]!.length).toBeLessThanOrEqual(40);
});

it("keeps unknown recovery and parent mismatch visible without acknowledging or calling the legacy correction method", async () => {
  for (const code of ["accounting_correction_recovery_unknown", "accounting_correction_parent_mismatch"]) {
    const port = portStub(); const provider = providerStub();
    port.claimInvoiceCorrections.mockResolvedValueOnce([{ outboxId: "saved", attemptCount: 2, providerKind: claim.providerKind, invoiceId: claim.invoice.id, providerInvoiceId: "parent", correctionReason: "full refund", payload: { providerCreateIdentity: "accounting-correction:saved" }, invoice: { ...claim.invoice, providerInvoiceId: "parent", providerInvoiceNumber: null } }]);
    const createFullCorrection = vi.fn(async () => { throw new Error(code); });
    expect(await runAccountingInvoiceCorrectionJob({ port, provider: { ...provider, correctionRecovery: { createFullCorrection } }, config: config({ createEnabled: true }), env: {} })).toMatchObject({ failures: 1, updated: 0 });
    expect(port.markInvoiceCorrectionSucceeded).not.toHaveBeenCalled();
    expect(port.markInvoiceCorrectionFailed).toHaveBeenCalledWith(expect.objectContaining({ outboxId: "saved", claimAttemptCount: 2, retrySeconds: 600, error: expect.objectContaining({ message: code }) }));
    expect(provider.createFullCorrection).not.toHaveBeenCalled();
  }
});

it("keys preview correction identities and numbers by correctionRef independently of the order", async () => {
  const provider = createTestAccountingProvider();
  const snapshot = { orderRef: "same-order", issueDate: "2026-10-22", currency: "XTS", buyer: { name: "Saved buyer", email: null, taxId: null }, lines: [] };
  const correct = provider.correctionRecovery!.createFullCorrection;
  const options = { correctedProviderInvoiceId: "parent", correctionReason: "full refund", correctionRef: "correction-one", recoveryLookupRequired: false };
  const first = await correct(snapshot, options);
  expect(await correct(snapshot, { ...options, recoveryLookupRequired: true })).toEqual(first);
  const second = await correct(snapshot, { ...options, correctionRef: "correction-two" });
  expect(second.providerInvoiceId).not.toBe(first.providerInvoiceId);
  expect(second.providerInvoiceNumber).not.toBe(first.providerInvoiceNumber);
  expect(first.providerInvoiceId).toContain(options.correctionRef);
  expect(first.providerInvoiceNumber).toContain(options.correctionRef);
});

it("parks a correction missing the original delivery amount before provider work", async () => {
  const port = portStub();
  const provider = providerStub();
  const createFullCorrection = vi.fn();
  port.claimInvoiceCorrections.mockResolvedValueOnce([{
    outboxId: "saved", attemptCount: 1, providerKind: claim.providerKind, invoiceId: claim.invoice.id,
    providerInvoiceId: "parent", correctionReason: "full refund", payload: { providerCreateIdentity: "accounting-correction:saved" },
    invoice: { ...claim.invoice, providerInvoiceId: "parent", providerInvoiceNumber: null, totalGrossCents: 2990,
      linesSnapshot: [{ name: "Item", quantity: 1, totalGrossMinor: 1490, vatRate: "8" }] },
  }]);
  expect(await runAccountingInvoiceCorrectionJob({ port, provider: { ...provider, correctionRecovery: { createFullCorrection } },
    config: config({ createEnabled: true }), env: {} })).toMatchObject({ failures: 1, updated: 0 });
  expect(createFullCorrection).not.toHaveBeenCalled();
  expect(port.markInvoiceCorrectionSucceeded).not.toHaveBeenCalled();
  expect(port.markInvoiceCorrectionFailed).toHaveBeenCalledWith(expect.objectContaining({
    error: { message: "accounting_correction_amount_mismatch", kind: "blocked" },
  }));
});
