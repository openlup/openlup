import { createHash, randomUUID } from "node:crypto";
import { PAYMENT_ATTEMPT_METADATA_KEY } from "@openlup/platform/payments";
import type { PaymentAdapter, PaymentExecutionEnvelope, VerifiedPaymentEvidence } from "@openlup/platform/payments/contracts";

interface ProviderPayment {
  id: string; status: "open" | "paid" | "failed"; amountMinor: number; currency: string; key: string;
  customer: string | null; saveMethod: boolean; mandate: string | null; metadata: { intentRef: string; [key: string]: string }; paidAt: string | null;
}

/** An in-memory provider with a hosted payment page. The store knows the payment id from its own create call, and the webhook
 * carries only that id, so the adapter reads the payment with its own credentials. */
export function createHostedPageProvider() {
  const customers = new Map<string, string>(), payments = new Map<string, ProviderPayment>();
  const calls: { op: string; key?: string }[] = [];
  const state = { customerCallFails: false, address: (id: string) => `https://pay.example.test/${id}` };
  return {
    calls, payments, state,
    /** The buyer pays on the provider's page, or the provider settles an unattended charge. `at` is the provider's time. */
    settle(id: string, status: "paid" | "failed" = "paid", at = new Date()) {
      const payment = payments.get(id)!;
      payment.status = status;
      payment.paidAt = at.toISOString();
      if (status === "paid" && payment.saveMethod) payment.mandate = `mandate_${id}`;
      return { body: `id=${id}`, headers: { "content-type": "application/x-www-form-urlencoded" } };
    },
    client: {
      async customer(key: string) {
        calls.push({ op: "customer", key });
        if (state.customerCallFails) throw new Error("customer call failed");
        const known = customers.get(key) ?? `customer_${randomUUID()}`;
        customers.set(key, known);
        return known;
      },
      async create(input: Omit<ProviderPayment, "id" | "status" | "mandate" | "paidAt">) {
        calls.push({ op: "payment", key: input.key });
        const payment: ProviderPayment = { ...input, id: `payment_${randomUUID()}`, status: "open", mandate: null, paidAt: null };
        payments.set(payment.id, payment);
        return payment;
      },
      async read(id: string) { calls.push({ op: "read" }); return payments.get(id) ?? null; },
    },
  };
}

/** An adapter with the shape of a hosted-page recipe: it redirects the buyer and keeps one payment id for the whole payment. */
export function createHostedPageAdapter(provider: ReturnType<typeof createHostedPageProvider>, options: {
  currency: string; captureFlows?: PaymentAdapter["capabilities"]["captureFlows"]; seen?: Record<string, unknown>[];
}): PaymentAdapter {
  const providerKind = "hosted-page";
  const refusal = { code: "soft_retryable" as const, hints: [] };
  return {
    accountScope: { accountRef: "account-one", mode: "test" },
    refusalCodes: ["HOSTED_CUSTOMER_FAILED"],
    capabilities: {
      providerKind,
      captureFlows: options.captureFlows ?? [{ kind: "hosted_checkout", handoff: "redirect", methodFamilies: ["card", "bank-redirect"] }],
      requiresStoredMandateEvidence: false, assessMandate: () => ({ chargeable: true }), unattendedChargeFlow: "off_session_payment",
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: true, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: "status_field", silenceBecomesSuspectAfterMinutes: 60 },
      mandateUpsertIsSubscriptionScoped: false, supportedCurrencies: [options.currency], unattended: "supported", readback: "supported",
      close: "unsupported", exactAbsence: "unsupported", refundObservation: "unsupported", refundCreate: "unsupported",
      authorizationCaptureSplit: "unsupported",
    },
    attemptPort: {
      validateInput(input) {
        if (input.money.currency !== options.currency) throw new Error("HOSTED_CURRENCY_UNSUPPORTED");
      },
      async execute(input): Promise<PaymentExecutionEnvelope> {
        options.seen?.push({ purpose: input.purpose, family: input.methodSelection?.family ?? null, attemptId: input.attemptId ?? null });
        let customer = input.customerRef ?? null;
        if (input.saveForFutureUse && !customer && input.clientId) {
          try { customer = await provider.client.customer(`openlup:${providerKind}:customer:${input.clientId}`); }
          catch {
            return { outcome: { kind: "decline", refusal }, dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason: refusal } },
              diagnostics: { diagnosticCode: "HOSTED_CUSTOMER_FAILED" } };
          }
        }
        const payment = await provider.client.create({ key: input.providerIdempotencyKey, ...input.money, customer,
          saveMethod: input.saveForFutureUse === true, metadata: { intentRef: input.intentRef, ...(input.attemptId ? { [PAYMENT_ATTEMPT_METADATA_KEY]: input.attemptId } : {}) } });
        return {
          outcome: { kind: "attempt", status: "processing" }, dispatch: { kind: "dispatched", providerPaymentRef: payment.id },
          ...(input.purpose === "renewal-unattended" ? {} : { handoff: { kind: "redirect" as const, url: provider.state.address(payment.id) } }),
          diagnostics: { webhookExpected: true },
          persistence: { providerSessionId: payment.id, nextActionKind: input.purpose === "renewal-unattended" ? null : "redirect",
            requestPayload: {}, responsePayload: { status: payment.status }, customerProviderRef: customer },
        };
      },
    },
    verifyPort: {
      async verifyAndNormalize({ rawBody }) {
        const id = new URLSearchParams(Buffer.from(rawBody).toString("utf8")).get("id");
        const payment = id ? await provider.client.read(id) : null;
        if (!payment) return { kind: "refusal", reason: "signature" };
        const facts = [payment.id, payment.status, payment.amountMinor, payment.currency];
        const evidence: VerifiedPaymentEvidence = {
          kind: "money", provider: providerKind, providerEventId: `${payment.id}:${payment.status}`, providerOccurredAt: payment.paidAt,
          fingerprint: createHash("sha256").update(JSON.stringify(facts)).digest("hex"), providerPaymentRef: payment.id,
          intentRef: payment.metadata.intentRef, attemptRef: null,
          outcome: payment.status === "paid" ? "succeeded" : payment.status === "failed" ? "failed" : "pending",
          money: { amountMinor: payment.amountMinor, currency: payment.currency },
          ...(payment.status === "paid" ? { capturedAmountBasis: "provider_capture_v1" as const } : {}),
          ...(payment.status === "failed" ? { refusal: { code: "hard_do_not_retry", hints: [] } } : {}),
          ...(payment.mandate ? { reusableMethod: { providerCustomerRef: payment.customer, providerMethodRef: payment.mandate,
            methodKind: "card", status: "active" as const } } : {}),
        };
        return evidence;
      },
    },
    readbackPort: {
      async readPayment({ identity, expectedMoney, purpose }) {
        const base = { identity, expectedMoney, purpose };
        const payment = identity.providerPaymentRef ? await provider.client.read(identity.providerPaymentRef) : null;
        if (!payment) return { ...base, kind: "unknown", reason: "indeterminate" };
        const money = { observedMoney: { amountMinor: payment.amountMinor, currency: payment.currency }, providerOccurredAt: payment.paidAt };
        if (payment.status === "paid") return { ...base, ...money, kind: "succeeded", capturedAmountBasis: "provider_capture_v1" };
        if (payment.status === "failed") return { ...base, ...money, kind: "failed", refusal: { code: "hard_do_not_retry", hints: [] } };
        return { ...base, ...money, kind: "pending", handoff: { kind: "redirect", url: provider.state.address(payment.id) } };
      },
    },
  };
}
