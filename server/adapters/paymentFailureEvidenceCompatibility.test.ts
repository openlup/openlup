import { describe, expect, it, vi } from "vitest";
import { customerCauseForFailureClass, type PaymentFailureClass } from "@openlup/core/payment";

const { retrieve } = vi.hoisted(() => ({ retrieve: vi.fn() }));
vi.mock("stripe", () => ({ default: class { paymentIntents = { retrieve }; } }));

import { createStripeApiClient } from "../infra/stripe/stripeApiClient.js";
import { createStripePaymentReconciliationProvider, mapStripeIntent } from "@openlup/platform/payments/stripe";
const normalizeStripeIntent = (intent: ReturnType<typeof mapStripeIntent>) =>
  createStripePaymentReconciliationProvider({ retrievePaymentIntent: async () => intent }).readPayment({ providerPaymentId: intent.id });
import { createTpayPaymentReconciliationProvider } from "@openlup/platform/payments/tpay";
const normalizeTpayTransaction = (transaction: Record<string, unknown>) =>
  createTpayPaymentReconciliationProvider({ getTransaction: async () => ({ transactionId: "01HX", title: null,
    status: "pending", transactionPaymentUrl: null, amount: null, currency: null, requestId: null, payments: {}, ...transaction }) })
    .readPayment({ providerPaymentId: String(transaction.transactionId) });
import { classifyDecline } from "../shared/finalizeDeclinedAttempt.js";
import { createStripeSandboxPaymentExecutionAdapter } from "@openlup/platform/payments/stripe";
import { displayReasonFor } from "./paymentFailureDisplay.js";
import { classificationOf } from "@openlup/platform/payments";

describe("verified refusal evidence constrains shared policy", () => {
  it.each(["insufficient_funds", "expired_card", "restricted_card", "lost_card", "generic_decline", "unpublished_code"])(
    "honors issuer prohibition on readback for %s", async (declineCode) => {
      retrieve.mockResolvedValueOnce({ id: "pi_current", status: "requires_payment_method", amount: 1000,
        latest_charge: "ch_current", payment_method: "pm_current",
        last_payment_error: { type: "card_error", code: "card_declined", decline_code: declineCode,
          advice_code: "do_not_try_again", message: "private payer text" },
      });
      const mapped = await createStripeApiClient({ secretKey: "sk_test_fixture" }).retrievePaymentIntent("pi_current");
      const enriched = await normalizeStripeIntent(mapped);
      const legacy = await normalizeStripeIntent({ ...mapped, diagnosticFailureEvidence: undefined });
      const { failureEvidence, ...legacyPayload } = enriched.rawPayload;
      expect(failureEvidence).toMatchObject({ declineCode, adviceCode: "do_not_try_again" });
      expect({ ...enriched, rawPayload: legacyPayload }).toEqual(legacy);
      expect(classificationOf("failed", enriched)).toEqual({ failureClassification: { failureClass: "hard_do_not_retry", decidedBy: "advice_code" } });
      expect(customerCauseForFailureClass(enriched.rawPayload.failureClass as PaymentFailureClass)).toBe("method_dead");
      expect(displayReasonFor(enriched.failureReason)).toBeNull();
    },
  );

  it.each([
    ["insufficient_funds", "soft_retryable"], ["expired_card", "hard_do_not_retry"],
    ["restricted_card", "hard_do_not_retry"], ["generic_decline", "indeterminate"],
  ])("preserves synchronous renewal's already-classified %s", async (code, expectedClass) => {
    const facts = await createStripeSandboxPaymentExecutionAdapter({ client: {
      createPaymentIntent: async () => { throw { type: "StripeCardError", code: "card_declined", decline_code: code,
        payment_intent: { id: "pi_current", status: "requires_payment_method" } }; },
      createSetupIntent: async () => { throw new Error("unexpected setup"); },
    } }).execute({ idempotencyKey: "test", providerIdempotencyKey: "provider-test", providerRequestFingerprint: "fingerprint", paymentIntentId: "intent", amountMinor: 1000, currency: "EUR",
      mode: "subscription_cycle", orderRef: "order", providerFlow: "off_session_payment", paymentMethodRef: "method" });
    expect(classifyDecline(facts.providerDecline!).failureClass).toBe(expectedClass);
    expect(facts.providerAttemptId).toBeNull();
    expect(facts.webhookExpected).toBe(false);
    expect(facts.responsePayload).toMatchObject({ providerErrorCodes: ["card_declined", code],
      failureEvidence: { declineCode: code, refusalVerified: true } });
  });

  it.each(["100", "102", "103", "104", "105", "106", "107"])(
    "keeps pending attempt %s unverified and unclassified", async code => {
      const result = await normalizeTpayTransaction({ transactionId: "01HX", status: "pending",
        payments: { attempts: [{ paymentErrorCode: code }] } });
      expect(result).toMatchObject({ status: "pending", failureReason: null,
        rawPayload: { failureEvidence: { declineCode: code, refusalVerified: false, adviceCode: null } } });
      expect(result.rawPayload).not.toHaveProperty("failureClass");
      expect(displayReasonFor(result.failureReason)).toBeNull();
    },
  );
});
