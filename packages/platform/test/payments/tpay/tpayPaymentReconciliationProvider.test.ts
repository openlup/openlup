import { describe, expect, it, vi } from "vitest";
import { reconcileTpayMandateDecline as reconcile } from "../../../src/payments/tpay/index.js";
import { readInvoicePaymentEvidence } from "@openlup/platform/invoicing";
import { createTpayHttpClient, type TpayTransactionReadback } from "../../../src/payments/tpay/tpayHttpClient.js";
import {
  createTpayPaymentReconciliationProvider,
  normalizeTpayTransaction,
} from "../../../src/payments/tpay/tpayPaymentReconciliationProvider.js";

// One composed reason per decline code; the counted-token families price each
// spelled rail prefix, so the tests compose it here exactly once. The normalizer
// is aliased for the same reason, and every block below calls it through `normalize`.
const declineReason = (code: string) => `tpay_decline_${code}`;
const normalize = normalizeTpayTransaction;

describe("normalizeTpayTransaction", () => {
  const attempt = { amountMinor: 14_900, currency: "PLN" } as never;
  it("attests capture when the configured and collected amounts agree", () => {
    expect(normalize({
      transactionId: "tr_1",
      title: "TR-1",
      status: "correct",
      amount: "12.99",
      amountMinor: 1299,
      payments: { amountPaid: "12.99" },
      currency: "pln",
    })).toMatchObject({
      status: "succeeded",
      providerStatus: "correct",
      amountMinor: 1299,
      currency: "PLN",
      capturedAmountBasis: "provider_capture_v1",
      failureReason: null,
    });
  });

  const readWire = async (fields: Record<string, unknown>) => {
    const client = createTpayHttpClient({ baseUrl: "https://example.test", clientId: "fixture", clientSecret: "fixture",
      fetchImpl: async url => ({ ok: true, status: 200, text: async () => "",
        json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 3600 }
          : { transactionId: "tr_1", status: "correct", currency: "PLN", ...fields },
      }),
    });
    return createTpayPaymentReconciliationProvider(client).readPayment({ providerPaymentId: "tr_1" });
  };
  const money = (field: string, amountMinor: number) => ({ field, amountMinor });
  const malformed = (field: string) => ({ field, malformed: true });

  it.each([
    { amount: "12.990", payments: { amountPaid: "12.99" } },
    { amount: 12.99, payments: { amountPaid: "12.99", paidAmount: null } },
    { amount: null, amountMinor: 1299, payments: { amountPaid: "12.99" } },
    { payments: { amountPaid: "12.99" } },
  ])("attests eligible wire amounts for %j", async fields => {
    await expect(readWire(fields)).resolves.toMatchObject({ status: "succeeded", failureReason: null,
      amountMinor: 1299, currency: "PLN", capturedAmountBasis: "provider_capture_v1" });
  });

  it.each([
    { label: "configured amount", fields: { amount: 13.99, payments: { amountPaid: "12.99" } },
      amountMinor: 1299, evidence: [money("amount", 1399), money("payments.amountPaid", 1299)] },
    { label: "configured aliases (4)", fields: { amount: 13.99, amountMinor: 1299, payments: { amountPaid: "12.99" } },
      amountMinor: 1299, evidence: [money("amountMinor", 1299), money("amount", 1399), money("payments.amountPaid", 1299)] },
    { label: "paid fields (2)", fields: { amount: 12.99, paidAmount: "13.99", payments: { amountPaid: "12.99" } },
      amountMinor: null, evidence: [money("amount", 1299), money("payments.amountPaid", 1299), money("paidAmount", 1399)] },
    { label: "fractional minor-unit text", fields: { amount: "12.99", payments: { amountPaid: "12.99" },
      paidAmountMinor: "1299.00000000000001" }, amountMinor: 1299,
      evidence: [money("amount", 1299), money("payments.amountPaid", 1299), malformed("paidAmountMinor")] },
    { label: "malformed leading paid field (3)", fields: { amount: 12.99, paidAmount: "13.99",
      payments: { amountPaid: "", paidAmount: "12.99" } }, amountMinor: null,
      evidence: [money("amount", 1299), malformed("payments.amountPaid"), money("payments.paidAmount", 1299), money("paidAmount", 1399)] },
    { label: "null leading paid field with disagreeing aliases", fields: { amount: 12.99, paidAmount: "13.99",
      payments: { amountPaid: null, paidAmount: "12.99" } }, amountMinor: null,
      evidence: [money("amount", 1299), money("payments.paidAmount", 1299), money("paidAmount", 1399)] },
    { label: "malformed configured alias", fields: { amount: 12.99, tr_amount: "13,99", tr_amount_minor: "1299",
      payments: { amountPaid: "12.99" } }, amountMinor: 1299,
      evidence: [money("tr_amount_minor", 1299), money("amount", 1299), malformed("tr_amount"), money("payments.amountPaid", 1299)] },
    { label: "nested object", fields: { amount: 12.99, amountPaid: "12.99", paidAmountMinor: "1299",
      tr_paid_minor: { data: "synthetic-private-value" }, tr_paid: "12.99", payments: { amountPaid: "12.99" } },
      amountMinor: 1299, evidence: [money("amount", 1299), money("payments.amountPaid", 1299), money("paidAmountMinor", 1299),
        malformed("tr_paid_minor"), money("amountPaid", 1299), money("tr_paid", 1299)] },
    { label: "free text", fields: { amount: "synthetic-private-value", amountMinor: 1299, payments: { amountPaid: "12.99" } },
      amountMinor: 1299, evidence: [money("amountMinor", 1299), malformed("amount"), money("payments.amountPaid", 1299)] },
    { label: "malformed with no valid paid (1)", fields: { amount: 12.99, payments: { amountPaid: { data: "synthetic-private-value" } } },
      amountMinor: null, evidence: [money("amount", 1299), malformed("payments.amountPaid")] },
    { label: "equal paid zero (2)", fields: { amount: 0, payments: { amountPaid: 0 }, paidAmount: "0.00" },
      amountMinor: null, evidence: [money("amount", 0), money("payments.amountPaid", 0), money("paidAmount", 0)] },
  ])("keeps bounded review evidence for $label", async ({ fields, amountMinor, evidence }) => {
    const result = await readWire(fields);
    expect(result).toMatchObject({ status: "succeeded", failureReason: "provider_amount_mismatch", amountMinor,
      rawPayload: { amountEvidence: evidence } });
    expect(result).not.toHaveProperty("capturedAmountBasis");
    expect(JSON.stringify(result.rawPayload)).not.toContain("synthetic-private-value");
  });

  it("uses official nested realization date and raw paidAmount from transaction readback", () => {
    expect(normalizeTpayTransaction({
      transactionId: "tr_1",
      status: "correct",
      amount: "12.99",
      paidAmount: "12.34",
      currency: "PLN",
      date: {
        creation: "2026-07-26T10:00:00.000Z",
        realization: "2026-07-26T10:01:00.000Z",
      },
      providerExtra: { retained: true },
    })).toMatchObject({
      amountMinor: 1234,
      occurredAt: "2026-07-26T10:01:00.000Z",
    });
  });

  it.each([undefined, null])("leaves absent paid evidence unchanged for %s", amountPaid => {
    const observed = normalizeTpayTransaction({
      transactionId: "tx_partial", status: "correct", amount: "12.99",
      amountMinor: 1299, payments: { amountPaid }, currency: "PLN",
    });
    expect(observed).toMatchObject({ status: "succeeded", amountMinor: null,
      failureReason: null, configuredAmountMinor: 1299, rawPayload: { amountMinorPresent: false } });
    expect(observed).not.toHaveProperty("capturedAmountBasis");
  });

  it.each([0, "0.00"])("refuses conflicting zero (%s) and positive paid aliases", amountPaid => {
    const observed = normalizeTpayTransaction({
      transactionId: "tx_partial", status: "correct", payments: { amountPaid }, paidAmount: "12.99",
    });
    expect(observed).toMatchObject({ status: "succeeded", failureReason: "provider_amount_mismatch", amountMinor: null,
      rawPayload: { amountEvidence: [money("payments.amountPaid", 0), money("paidAmount", 1299)] } });
    expect(observed).not.toHaveProperty("capturedAmountBasis");
  });

  it("prefers providerSessionId over TR-* display titles in readInvoicePaymentEvidence and classifies TR-* alone as unavailable", async () => {
    const calledIds: string[] = [];
    const getTransaction = async (id: string) => {
      calledIds.push(id);
      return {
        transactionId: id,
        title: "TR-7Y65-Z346CJX",
        status: "correct",
        transactionPaymentUrl: null,
        amount: 42.38,
        payments: { amountPaid: 42.38 },
        currency: "PLN",
        requestId: null,
      };
    };
    const provider = createTpayPaymentReconciliationProvider({ getTransaction });

    await expect(readInvoicePaymentEvidence({
      provider: "tpay",
      providerPaymentId: "TR-7Y65-Z346CJX",
      providerSessionId: "01KZTPM9SVY8C9C2R70FSA63AJ",
      amountCents: 4238,
    }, provider)).resolves.toMatchObject({
      providerStatus: "succeeded",
      providerAmountCents: 4238,
      providerCurrency: "PLN",
      providerEvidence: {
        providerPaymentId: "TR-7Y65-Z346CJX",
        readbackPaymentId: "01KZTPM9SVY8C9C2R70FSA63AJ",
      },
    });
    expect(calledIds).toEqual(["01KZTPM9SVY8C9C2R70FSA63AJ"]);

    await expect(readInvoicePaymentEvidence({
      provider: "tpay",
      providerPaymentId: "TR-7Y65-Z346CJX",
      providerSessionId: null,
      amountCents: 4238,
    }, provider)).resolves.toMatchObject({
      providerStatus: "unavailable",
      providerAmountCents: null,
      providerEvidence: { providerPaymentId: "TR-7Y65-Z346CJX", unavailableReason: "provider_readback_id_unavailable" },
    });

    await expect(readInvoicePaymentEvidence({
      provider: "tpay",
      providerPaymentId: "TR-7Y65-Z346CJX",
      providerSessionId: "TR-SESSION-TITLE",
      amountCents: 4238,
    }, provider)).resolves.toMatchObject({
      providerStatus: "unavailable",
      providerAmountCents: null,
      providerEvidence: { providerPaymentId: "TR-7Y65-Z346CJX", unavailableReason: "provider_readback_id_unavailable" },
    });

    await expect(readInvoicePaymentEvidence({
      provider: "tpay",
      providerPaymentId: "01KZTPM9SVY8C9C2R70FSA63AJ",
      providerSessionId: "TR-SESSION-TITLE",
      amountCents: 4238,
    }, provider)).resolves.toMatchObject({
      providerStatus: "succeeded",
      providerAmountCents: 4238,
      providerEvidence: { providerPaymentId: "01KZTPM9SVY8C9C2R70FSA63AJ" },
    });
  });

  it("refuses a successful readback for a different provider transaction", async () => {
    const provider = createTpayPaymentReconciliationProvider({ getTransaction: async () => ({
      transactionId: "tx_other", title: null, status: "correct", transactionPaymentUrl: null,
      amount: 42.38, payments: { amountPaid: 42.38 }, currency: "PLN", requestId: null,
    }) });
    const payment = { provider: "tpay", providerPaymentId: "tx_paid_3", amountCents: 4239 };
    await expect(provider.readPayment(payment))
      .rejects.toMatchObject({
        message: "tpay_readback_payment_identity_mismatch",
        code: "provider_payment_identity_mismatch",
      });
    await expect(readInvoicePaymentEvidence(payment, provider)).resolves.toEqual({
      providerStatus: "unknown",
      providerAmountCents: null,
      providerCurrency: null,
      providerEvidence: {
        source: "provider_api",
        provider: payment.provider,
        providerPaymentId: payment.providerPaymentId,
        unavailableReason: "provider_payment_identity_mismatch",
      },
    });
  });

  it("maps Tpay failed boolean-like states to failed", () => {
    expect(normalizeTpayTransaction({
      tr_id: "TR-2",
      tr_status: "false",
      tr_amount: "20,50",
      tr_currency: "PLN",
    })).toMatchObject({
      status: "failed",
      providerStatus: "false",
      amountMinor: 2050,
      currency: "PLN",
      failureReason: "tpay_false",
    });
  });

  it("keeps unfamiliar provider states unknown without inventing a terminal result", () => {
    expect(normalizeTpayTransaction({
      transactionId: "tr_3",
      status: "bank_review",
    })).toMatchObject({
      status: "unknown",
      providerStatus: "bank_review",
      failureReason: null,
    });
  });

  it("uses transactionId rather than the merchant title and resumes only a trusted pending URL", async () => {
    const getTransaction = async () => ({
      transactionId: "transaction-id",
      title: "TR-merchant-title",
      status: "pending",
      transactionPaymentUrl: "https://secure.tpay.com/transaction/abc",
      amount: 149,
      currency: "PLN",
      requestId: "req-1",
      payments: {},
    });
    const provider = createTpayPaymentReconciliationProvider({ getTransaction });
    expect(provider.resolvePaymentReference?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: "transaction-id",
      intentProviderPaymentId: null,
    })).toBe("transaction-id");
    expect(provider.resolvePaymentReference?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: null,
      intentProviderPaymentId: "TR-merchant-title",
    })).toBeNull();
    expect(provider.resolveReadbackId?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: "transaction-id",
      providerPaymentId: "other-id",
      intentProviderPaymentId: "TR-merchant-title",
    })).toBe("transaction-id");
    expect(provider.resolveReadbackId?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: null,
      providerPaymentId: "01KZTPM9SVY8C9C2R70FSA63AJ",
    })).toBe("01KZTPM9SVY8C9C2R70FSA63AJ");
    expect(provider.resolveReadbackId?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: null,
      providerPaymentId: "TR-merchant-title",
      intentProviderPaymentId: "TR-merchant-title",
    })).toBeNull();
    expect(provider.resolveReadbackId?.({
      providerAttemptId: "TR-merchant-title",
      providerSessionId: "   ",
      providerPaymentId: "tr-lowercase-title",
    })).toBeNull();
    await expect(provider.readRecoveryPayment({
      providerPaymentId: "transaction-id",
      attempt,
    })).resolves.toMatchObject({
      identityMatches: true,
      configuredMoneyMatches: true,
      clientAction: { kind: "redirect", url: "https://secure.tpay.com/transaction/abc" },
    });
  });

  it("matches pending recovery against configured amount when paidAmount is still zero", async () => {
    const provider = createTpayPaymentReconciliationProvider({
      getTransaction: async () => ({
        transactionId: "transaction-id",
        title: "TR-merchant-title",
        status: "pending",
        transactionPaymentUrl: "https://secure.tpay.com/transaction/abc",
        amount: 149,
        paidAmount: "0.00",
        currency: "PLN",
        requestId: "req-1",
        payments: { amountPaid: 0 },
      }),
    });

    await expect(provider.readRecoveryPayment({
      providerPaymentId: "transaction-id",
      attempt,
    })).resolves.toMatchObject({
      status: { status: "pending", amountMinor: 0 },
      configuredMoneyMatches: true,
      clientAction: { kind: "redirect", url: "https://secure.tpay.com/transaction/abc" },
    });
  });

  it.each([
    "http://secure.tpay.com/pay",
    "https://evil.example/pay",
    "https://secure.tpay.com:444/pay",
    "https://user:password@secure.tpay.com/pay",
  ])("does not construct or return an untrusted Tpay redirect URL: %s", async (transactionPaymentUrl) => {
    const provider = createTpayPaymentReconciliationProvider({
      getTransaction: async () => ({
        transactionId: "transaction-id",
        title: "TR-merchant-title",
        status: "pending",
        transactionPaymentUrl,
        amount: 149,
        currency: "PLN",
        requestId: "req-1",
        payments: {},
      }),
    });
    await expect(provider.readRecoveryPayment({
      providerPaymentId: "transaction-id",
      attempt,
    })).resolves.toMatchObject({
      status: { status: "pending" },
      clientAction: null,
    });
  });

  it("marks a provider object identity mismatch for the neutral manual-review lane", async () => {
    const provider = createTpayPaymentReconciliationProvider({
      getTransaction: async () => ({
        transactionId: "other",
        title: "TR-other",
        status: "correct",
        transactionPaymentUrl: null,
        amount: 1,
        currency: "PLN",
        requestId: "req-2",
        payments: {},
      }),
    });
    await expect(provider.readRecoveryPayment({
      providerPaymentId: "expected",
      attempt,
    })).resolves.toMatchObject({
      identityMatches: false,
      clientAction: null,
    });
  });

  it.each(["refunded", "chargeback"])(
    "marks Tpay money-moved status %s for manual review instead of retry",
    async (providerStatus) => {
      expect(normalizeTpayTransaction({
        transactionId: "transaction-id",
        status: providerStatus,
        amount: 149,
        currency: "PLN",
      })).toMatchObject({ status: "unknown", providerStatus });
      const provider = createTpayPaymentReconciliationProvider({
        getTransaction: async () => ({
          transactionId: "transaction-id",
          title: "TR-merchant-title",
          status: providerStatus,
          transactionPaymentUrl: null,
          amount: 149,
          currency: "PLN",
          requestId: "req-3",
          payments: {},
        }),
      });

      await expect(provider.readRecoveryPayment({
        providerPaymentId: "transaction-id",
        attempt,
      })).resolves.toMatchObject({
        identityMatches: true,
        manualReviewRequired: true,
        clientAction: null,
      });
    },
  );
});

/**
 * The backstop that survives the read becoming unconditional: a charge with no
 * attempt records is still running, and must never be turned terminal. The two
 * sibling pins that recorded the old silence were deleted with the flag that
 * produced it - see this wave's PR body.
 */
describe("in-flight charge (no attempt records)", () => {
  it("stays pending, so a running charge is never terminalized", () => {
    expect(normalizeTpayTransaction({
      transactionId: "tr_inflight",
      status: "pending",
      payments: { attempts: [] },
    })).toMatchObject({ status: "pending", failureReason: null });
  });
});

/**
 * Reading a refusal this rail reports per attempt. Unconditional: the switch
 * that used to gate it is gone, because its off state was the incident.
 */
describe("attempt refusal read", () => {
  const refused = Object.freeze({
    transactionId: "01KZTPM9SVY8C9C2R70FSA63AJ",
    title: "TR-7Y65-Z346CJX",
    status: "failed",
    date: { creation: "2026-08-12 12:00:02", realization: null },
    payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "103" }] },
  });

  it.each([
    { paidAmount: "2.00" }, { amountPaid: 2 }, { tr_paid: "2.00" },
    { paidAmountMinor: 200 }, { tr_paid_minor: "200" },
    { payments: { amountPaid: 2 } }, { payments: { paidAmount: "2.00" } },
    { paidAmount: "0.00", payments: { amountPaid: "2.00" } },
    { paidAmountMinor: 0, tr_paid: "invalid" }, { tr_paid: "0.001" },
  ])("holds contradictory paid evidence %j on a dated refusal", async fields => {
    const payments = { ...refused.payments, ...fields.payments };
    const transaction = { ...refused, amount: 2, currency: "PLN", requestId: null, transactionPaymentUrl: null, ...fields, payments };
    const provider = createTpayPaymentReconciliationProvider({ getTransaction: async () => transaction });
    const result = await provider.readPayment({ providerPaymentId: refused.transactionId });
    expect(result).toMatchObject({ status: "unknown", failureReason: "provider_amount_mismatch", amountMinor: 200 });
    expect(result.rawPayload).not.toHaveProperty("failureClass");
    expect(result.rawPayload).not.toHaveProperty("failureEvidence.refusalVerified", true);
    await expect(provider.readPayment({ providerPaymentId: "another" })).rejects.toMatchObject({
      code: "provider_payment_identity_mismatch",
    });
  });

  it.each(["103", "104", "106"])("reconciles pending %s until a later success", async paymentErrorCode => {
    let status = "pending";
    const provider = createTpayPaymentReconciliationProvider({
      getTransaction: async () => ({ ...refused, status, payments: { attempts: [{ paymentErrorCode }] },
        transactionPaymentUrl: null, amount: 10, currency: "PLN", requestId: null }),
    });
    const read = () => provider.readPayment({ providerPaymentId: refused.transactionId });
    const pending = await read();
    expect(pending).toMatchObject({ status: "pending", failureReason: null });
    expect(pending.rawPayload).not.toHaveProperty("failureClass");
    expect(pending.rawPayload.failureEvidence).toMatchObject({
      refusalVerified: false, declineCode: paymentErrorCode, adviceCode: null,
    });
    status = "correct";
    expect(await read()).toMatchObject({ status: "succeeded", failureReason: null });
  });

  it("attributes a confirmed refusal to the dated attempt", () => {
    expect(normalize({ ...refused })).toMatchObject({
      status: "failed", providerStatus: "failed", failureReason: declineReason("103"),
    });
  });

  it("ignores a live-checkout read purpose and still reports the refusal", async () => {
    const provider = createTpayPaymentReconciliationProvider({
      getTransaction: async () => ({
        ...refused,
        transactionPaymentUrl: null,
        amount: null,
        currency: null,
        requestId: null,
      }),
    });

    await expect(provider.readPayment({
      providerPaymentId: refused.transactionId,
      purpose: "active_checkout",
    })).resolves.toMatchObject({ status: "failed", failureReason: declineReason("103") });
  });

  it("classifies through the shared seam and persists neutral evidence", () => {
    expect(normalize({ ...refused }).rawPayload).toMatchObject({
      declineCode: "103",
      neutralReasonHints: [],
      failureClass: "indeterminate",
    });
  });

  // Opaque codes cannot establish recurring permission.
  it.each([
    ["103", [], "indeterminate", "default"],
    ["104", [], "indeterminate", "default"],
    ["106", [], "indeterminate", "default"],
    ["101", [], "hard_do_not_retry", "advice_code"],
    ["107", [], "hard_do_not_retry", "advice_code"],
  ])("states its whole reading of %s, which claims nothing about the bank", (
    code, hints, failureClass, decidedBy,
  ) => {
    expect(normalize({
      ...refused,
      payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: code }] },
    }).rawPayload).toMatchObject({ declineCode: code, neutralReasonHints: hints, failureClass, failureClassDecidedBy: decidedBy });
  });

  // Same abstention on the carrier this rail prefers. The errors-array block
  // below pins it on the other one; a rule that held on only one carrier would
  // re-create the divergence one level down.
  it("abstains from the bank claim on the attempt carrier too", () => {
    expect(normalize({
      ...refused,
      payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "105" }] },
    }).rawPayload).toMatchObject({
      declineCode: "105",
      neutralReasonHints: [],
      failureClass: "indeterminate",
      failureClassDecidedBy: "default",
    });
  });

  it("dates the result from the attempt, not from transaction creation", () => {
    // 12:00 is the rail's local wall clock, so the instant is 10:00Z (CEST).
    expect(normalize({ ...refused }).occurredAt).toBe("2026-08-12T10:00:00.000Z");
  });

  it("prefers the most recent refusal when the payer retried", () => {
    expect(normalize({
      ...refused,
      payments: {
        attempts: [
          { date: "12.08.2026 12:00", paymentErrorCode: "103" },
          { date: "12.08.2026 12:30", paymentErrorCode: "101" },
        ],
      },
    })).toMatchObject({ failureReason: "tpay_decline_101" });
  });

  it("never contradicts a succeeded status field", () => {
    expect(normalize({ ...refused, status: "correct" }))
      .toMatchObject({ status: "succeeded", failureReason: null });
  });

  it("leaves a charge with no refusal code non-terminal", () => {
    expect(normalize({
      ...refused, status: "pending",
      payments: { attempts: [{ date: "12.08.2026 12:00" }] },
    })).toMatchObject({ status: "pending", failureReason: null });
  });


  // ---- audit scenario 2(a) of 2026-08-09 -----------------------------------
  //
  // A decline discovered by RECONCILIATION rather than by `execute()`. PR 2700
  // taught this normalizer to read a refusal reported per ATTEMPT (pinned above,
  // both directions). It left the other carrier untouched: the same readback also
  // reports refusals in `payments.errors[]`, whose `errorCode` the transport layer
  // already parses and types (`readPaymentErrors` in the HTTP client). Wave 3i
  // closed that carrier, so a charge refused through it alone is now read as the
  // refusal it is, under the same flag and through the same decline-hint table.
  describe("a refusal reported in the errors array instead", () => {
    // A numeric refusal alone cannot establish loss of a mandate.
    const refusedThroughErrors = Object.freeze({
      ...refused,
      payments: { errors: [{ errorCode: "105", errorMessage: "refused", fieldName: null }] },
    });

    it("reads a refused charge as terminally failed", () => {
      expect(normalize({ ...refusedThroughErrors })).toMatchObject({
        status: "failed",
        providerStatus: "failed",
        failureReason: declineReason("105"),
      });
    });

    // ⛔ The title is pinned by the dunning conformance kit
    // (`server/adapters/dunningConformanceKit.testFixtures.ts`), which names this
    // exact string as the carrier of its reconciliation scenario. It still says
    // what the test does — the class it reads AS is what this wave narrows — so
    // it stays put rather than moving a shared receipt for a rewording.
    it("keeps the code the transport parsed, and the class it reads as", () => {
      // The code is recorded in full; what this rail may CONCLUDE from it is
      // narrower. `mandateUnsupported` is a claim about the payer's bank being
      // unable to register a mandate, and only a registration can establish
      // that. This rail reads a transaction back — it cannot tell a refused
      // registration from a refused charge on a mandate the bank already
      // holds — so it abstains, and the class stays `indeterminate`.
      //
      // Until this wave it did NOT abstain, and the execution path did: the
      // same code on the same renewal read `mandate_dead` here and
      // `indeterminate` there, so the verdict depended on which rail looked
      // first. `declineCode` below is what still carries the observation
      // forward for the corpus replay that will settle the reading.
      const { rawPayload } = normalize({ ...refusedThroughErrors });
      expect(rawPayload).toMatchObject({
        declineCode: "105",
        neutralReasonHints: [],
        failureClass: "indeterminate",
        failureClassDecidedBy: "default",
      });
    });


    it("prefers the timestamped attempt carrier when both report a refusal", () => {
      // Only one carrier can date its rows, so only one can say which refusal is
      // current. A readback carrying both must not answer from the undated one.
      expect(normalize({
        ...refused,
        payments: {
          attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "103" }],
          errors: [{ errorCode: "105", errorMessage: "refused", fieldName: null }],
        },
      })).toMatchObject({
        failureReason: declineReason("103"),
        occurredAt: "2026-08-12T10:00:00.000Z",
      });
    });

    it("leaves an errors array with no code non-terminal", () => {
      // The fail-closed direction, restated for the second carrier: terminal only
      // from an explicit code, never from the array's mere presence.
      expect(normalize({
        ...refused, status: "pending",
        payments: { errors: [{ errorCode: "", errorMessage: "noise", fieldName: null }] },
      })).toMatchObject({ status: "pending", failureReason: null });
    });
  });
});

/**
 * The rail stamps its own local wall-clock time and never labels it. Reading it as
 * UTC put every instant this adapter produced one or two hours into the future;
 * on 2026-08-15 a decline that landed 14:46Z was written as 16:46Z — later than
 * the reconciliation run that wrote it. Both carriers are pinned here, on both
 * offsets, because `occurredAt` reaches `p_occurred_at` and dates money.
 */
describe("local wall-clock timestamps become UTC instants", () => {
  const declinedAt = (date: string) => normalize({
    transactionId: "tr_wall_clock",
    status: "failed",
    payments: { attempts: [{ date, paymentErrorCode: "103" }] },
  }).occurredAt;

  const settledAt = (creation: unknown) => normalize({
    transactionId: "tr_wall_clock",
    status: "correct",
    date: { creation, realization: null },
  }).occurredAt;

  it("reproduces the production decline the skew was measured on", () => {
    // The exact inverse of the incident: the rail reported 16:46 local, the bank
    // refused at 14:46Z, and the old parser stored the label as the instant.
    expect(declinedAt("15.08.2026 16:46")).toBe("2026-08-15T14:46:00.000Z");
  });

  it("subtracts one hour rather than two outside summer time", () => {
    expect(declinedAt("12.01.2026 12:00")).toBe("2026-01-12T11:00:00.000Z");
  });

  it("resolves the hour before a spring-forward through the offset then in force", () => {
    // Warsaw jumps 02:00 -> 03:00 on 2026-03-29, i.e. at 01:00Z. Local 01:00 is
    // still CET (00:00Z), but pricing the offset at the naive reading alone sees
    // the post-transition CEST and lands an hour early on 2026-03-28T23:00Z.
    // This is the case that separates the two-pass conversion from a one-pass one.
    expect(declinedAt("29.03.2026 01:00")).toBe("2026-03-29T00:00:00.000Z");
    expect(declinedAt("29.03.2026 03:00")).toBe("2026-03-29T01:00:00.000Z");
  });

  it("reads the transaction carrier's zone-less stamp in the same zone", () => {
    // `readDate`'s own shape, verbatim from the archived production payload.
    // `Date.parse` resolved this against the HOST zone, so it read correct on a
    // Warsaw laptop and skewed on the UTC runtime — this pin holds on both.
    expect(settledAt("2026-08-12 12:00:02")).toBe("2026-08-12T10:00:02.000Z");
  });

  it("honours a stated offset as written instead of shifting it again", () => {
    // The over-application guard: a qualified instant is already an instant.
    expect(settledAt("2026-08-12T12:00:02Z")).toBe("2026-08-12T12:00:02.000Z");
    expect(settledAt("2026-08-12T12:00:02+02:00")).toBe("2026-08-12T10:00:02.000Z");
  });

  it("yields no instant for an unparseable stamp instead of inventing one", () => {
    expect(settledAt("not a date")).toBeNull();
    expect(settledAt(null)).toBeNull();
  });
});


describe("refusal readback without a readable cause", () => {
  it.each([
    [undefined, "absent"], [{ attempts: [] }, "absent"],
    [{ attempts: "malformed" }, "unreadable"], [{ attempts: [{ paymentErrorCode: 63 }] }, "unreadable"],
  ])("persists missing cause disposition for a provider-confirmed failure", async (payments, disposition) => {
    const provider = createTpayPaymentReconciliationProvider({ getTransaction: async () => ({
      transactionId: "tx_refused", title: "TR-readback-refused", status: "failed",
      transactionPaymentUrl: null, amount: 149, currency: null, requestId: "readback-refused", payments: payments ?? {},
    }) });
    const result = await provider.readPayment({ providerPaymentId: "tx_refused" });
    expect(result).toMatchObject({ status: "failed", failureReason: "tpay_failed",
      rawPayload: { failureEvidence: { source: "readback", providerPaymentId: "tx_refused",
        refusalVerified: true, disposition, declineCode: null, adviceCode: null, method: null } } });
    expect(result.rawPayload).not.toHaveProperty("failureClass");
  });
  it.each(["pending", "bank_review", "correct", "cancelled", "expired"])("does not manufacture refusal evidence for %s", (status) => {
    expect(normalize({ transactionId: "tx_other", status }).rawPayload).not.toHaveProperty("failureEvidence");
  });
});

describe("requireExplicitZeroPaidOnFailure opt-in", () => {
  it("quarantines failed readbacks missing paid proof when opted in while accepting explicit zero paid", async () => {
    const missingPaid = {
      transactionId: "tx_missing_paid",
      title: "TR-missing-paid",
      status: "failed",
      transactionPaymentUrl: null,
      amount: 149,
      currency: "PLN",
      requestId: "req-missing-paid",
      payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "103" }] },
    };
    const defaultResult = normalize(missingPaid);
    expect(defaultResult).toMatchObject({ status: "failed", failureReason: "tpay_decline_103" });

    const strictResult = normalize(missingPaid, { requireExplicitZeroPaidOnFailure: true });
    expect(strictResult).toMatchObject({
      status: "unknown",
      failureReason: "provider_amount_mismatch",
      amountMinor: 14900,
    });
    expect(strictResult.rawPayload).not.toHaveProperty("failureEvidence.refusalVerified", true);

    const strictProvider = createTpayPaymentReconciliationProvider(
      { getTransaction: async () => missingPaid },
      { requireExplicitZeroPaidOnFailure: true },
    );
    await expect(strictProvider.readPayment({ providerPaymentId: "tx_missing_paid" })).resolves.toMatchObject({
      status: "unknown",
      failureReason: "provider_amount_mismatch",
    });
    await expect(strictProvider.readRecoveryPayment({
      providerPaymentId: "tx_missing_paid",
      attempt: { amountMinor: 14900, currency: "PLN" } as never,
    })).resolves.toMatchObject({
      manualReviewRequired: true,
      clientAction: null,
      status: { status: "unknown", failureReason: "provider_amount_mismatch" },
    });

    for (const zeroPaid of [
      { paidAmount: "0.00" },
      { tr_paid: "0.00" },
      { paidAmountMinor: 0 },
      { payments: { ...missingPaid.payments, amountPaid: 0 } },
    ]) {
      expect(normalize({ ...missingPaid, ...zeroPaid }, { requireExplicitZeroPaidOnFailure: true })).toMatchObject({
        status: "failed",
        failureReason: "tpay_decline_103",
      });
    }
  });
});

describe("explicit mandate decline reconciliation", () => {
  const pending = {
    transactionId: "tx", title: null, requestId: null, status: "pending", transactionPaymentUrl: null,
    amount: 10, currency: "PLN", paidAmount: 0, payments: { attempts: [{ paymentErrorCode: "103" }] },
  };
  const terminal = { ...pending, status: "cancelled" };
  function fixture(before: TpayTransactionReadback = pending, after: typeof before = terminal) {
    const calls: string[] = [];
    let state: "unclaimed" | "claimed" | "confirmed" = "unclaimed";
    const input: Parameters<typeof reconcile>[0] = {
      transactionId: "tx", paymentAttemptId: "attempt", amountMinor: 1000, currency: "PLN", budgetMs: 2000,
      client: {
        async getTransaction() { calls.push("get"); return state === "confirmed" ? after : before; },
        async cancelTransaction() { calls.push("cancel"); },
      },
      receipts: {
        async read() { return { flow: "recurring_charge", payerPresent: false, subscriptionCycleId: "cycle", state }; },
        async claim() {
          if (state !== "unclaimed") return false;
          state = "claimed";
          calls.push("claim");
          return true;
        },
        async confirm() { calls.push("confirm"); state = "confirmed"; return true; },
      },
    };
    return { input, calls };
  }

  it("only closes after the receipt and terminal GET, including replay", async () => {
    const { input, calls } = fixture();
    const closed = { status: "failed", captureZeroConfirmed: true };
    expect(await reconcile(input)).toEqual(closed);
    expect(calls).toEqual(["get", "claim", "cancel", "confirm", "get"]);
    expect(await reconcile(input)).toEqual(closed);
    expect(calls.slice(5)).toEqual(["get"]);
  });

  it("only the holder of a fresh claim can cancel, including lost responses", async () => {
    const { input, calls } = fixture();
    input.client.cancelTransaction = async () => { calls.push("cancel"); throw new Error("unknown"); };
    expect(await Promise.all([reconcile(input), reconcile(input)])).toEqual([{ status: "review" }, { status: "review" }]);
    expect(await reconcile(input)).toEqual({ status: "review" });
    expect(calls.filter(call => call === "cancel")).toHaveLength(1);
    expect(calls).not.toContain("confirm");
  });

  it.each([{ flow: "recurring_charge", payerPresent: true }, { flow: "one_time", payerPresent: false }])(
    "never acts on $flow with payerPresent=$payerPresent", async authority => {
      const { input, calls } = fixture();
      input.receipts.read = async () => ({ ...authority, subscriptionCycleId: "cycle", state: "unclaimed" });
      expect(await reconcile(input)).toEqual({ status: "review" });
      expect(calls).toEqual([]);
    });

  it.each([
    { paidAmount: undefined }, { paidAmount: 1 }, { tr_paid: "bad" }, { tr_status: "paid" }, { transactionStatus: "paid" }, { state: "correct" }, { amountMinor: 10 },
    { transactionId: "another" }, { currency: "EUR" },
  ])("rejects ambiguous money or identity before and after cancellation %j", async fields => {
    for (const [before, after, count] of [[{ ...pending, ...fields }, terminal, 0],
      [pending, { ...terminal, ...fields }, 1]] as const) {
      const { input, calls } = fixture(before, after);
      expect(await reconcile(input)).toEqual({ status: "review" });
      expect(calls.filter(call => call === "cancel")).toHaveLength(count);
    }
  });

  it.each([
    ["28.12.2026 10:02", "28.12.2026 10:01", false],
    ["28.12.2026 10:01", "28.12.2026 10:01", false],
    ["31.02.2026 10:01", "01.03.2026 10:02", false],
    ["01.03.2026 10:01", "31.02.2026 10:02", false],
    ["28.02.2026 10:01", "29.02.2026 10:02", false],
    ["28.02.2026 10:01", "28.02.2026 24:00", false],
    ["29.03.2026 01:59", "29.03.2026 02:30", false],
    ["25.10.2026 01:59", "25.10.2026 02:30", false],
    ["04.08.1915 21:00", "04.08.1915 23:48", false],
    ["28.02.2028 23:59", "29.02.2028 00:00", true],
    ["29.03.2026 01:59", "29.03.2026 03:00", true],
    [undefined, "28.12.2026 10:01", false],
    ["31.12.2026 23:59", "01.01.2027 00:01", true],
  ] as const)("checks the latest refusal against %s and %s", async (first, last, allowed) => {
    const { input, calls } = fixture({ ...pending, payments: { attempts: [
      { date: first, paymentErrorCode: "" }, { date: last, paymentErrorCode: "103" },
    ] } });
    expect((await reconcile(input)).status).toBe(allowed ? "failed" : "review");
    expect(calls).toEqual(allowed ? ["get", "claim", "cancel", "confirm", "get"] : ["get"]);
  });

  it.each(["31.02.2026 10:02", "25.10.2026 02:30", ""])("refuses a malformed singleton %s", async date => {
    const { input, calls } = fixture({ ...pending, payments: { attempts: [{ date, paymentErrorCode: "103" }] } });
    expect(await reconcile(input)).toEqual({ status: "review" });
    expect(calls).toEqual(["get"]);
  });

  it("does not search past a newer attempt or close a still-payable transaction", async () => {
    const stale = fixture({ ...pending, payments: { attempts: [
      { date: "01.03.2028 10:01", paymentErrorCode: "103" }, { date: "01.03.2028 10:02", paymentErrorCode: "" },
    ] } });
    expect(await reconcile(stale.input)).toEqual({ status: "review" });
    expect(stale.calls).toEqual(["get"]);
    expect(await reconcile(fixture(pending, pending).input)).toEqual({ status: "review" });
    expect(await reconcile(fixture(pending, { ...terminal, status: "paid" }).input)).toEqual({ status: "review" });
  });

  it("requires a cycle and a durable acknowledgement before checking terminality", async () => {
    const { input, calls } = fixture();
    const read = input.receipts.read;
    input.receipts.read = async () => ({ subscriptionCycleId: "", payerPresent: false, flow: "recurring_charge", state: "unclaimed" });
    expect(await reconcile(input)).toEqual({ status: "review" });
    expect(calls).toEqual([]);
    input.receipts.read = read;
    input.receipts.confirm = async () => false;
    expect(await reconcile(input)).toEqual({ status: "review" });
    expect(calls).toEqual(["get", "claim", "cancel"]);
  });

  it("leaves a client without cancellation capability open without claiming", async () => {
    const { input, calls } = fixture();
    delete input.client.cancelTransaction;
    expect(await reconcile(input)).toEqual({ status: "review" });
    expect(calls).toEqual([]);
  });

  it.each([false, true])("checks the decision clock after token refresh even before timers run (late %s)", async late => {
    const { input, calls } = fixture();
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    try {
      input.client = createTpayHttpClient({ baseUrl: "https://example.test", clientId: "fixture", clientSecret: "fixture",
        fetchImpl: async url => {
          const token = url.endsWith("/oauth/auth");
          const cancel = url.endsWith("/cancel");
          calls.push(token ? "auth" : cancel ? "post" : "get");
          if (late && token && calls.includes("claim")) elapsed = input.budgetMs;
          const body = token ? { access_token: "fixture", expires_in: 30 }
            : cancel ? { result: "success" } : calls.includes("confirm") ? terminal : pending;
          return { ok: true, status: 200, text: async () => "", json: async () => body };
        },
      });
      const result = await reconcile(input);
      const prefix = ["auth", "get", "claim", "auth"];
      if (late) {
        expect(result).toEqual({ status: "review" });
        expect(calls).toEqual(prefix);
        elapsed = 0;
        expect(await reconcile(input)).toEqual({ status: "review" });
        expect(calls).toEqual(prefix);
      } else {
        expect(result).toEqual({ status: "failed", captureZeroConfirmed: true });
        expect(calls).toEqual([...prefix, "post", "confirm", "auth", "get"]);
      }
    } finally { clock.mockRestore(); }
  });

  it("never claims a late refusal after the run has returned", async () => {
    const { input, calls } = fixture();
    let release!: () => void;
    input.client.getTransaction = () => new Promise(resolve => { release = () => resolve(pending); });
    expect(await reconcile({ ...input, budgetMs: 25 })).toEqual({ status: "review" });
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(calls).toEqual([]);
  });

  it("stops a late claim from dispatching after the whole-run budget", async () => {
    const { input, calls } = fixture();
    let release!: (value: boolean) => void;
    input.receipts.claim = () => new Promise(resolve => { release = resolve; });
    expect(await reconcile({ ...input, budgetMs: 25 })).toEqual({ status: "review" });
    release(true);
    await Promise.resolve();
    expect(calls).toEqual(["get"]);
  });
});
