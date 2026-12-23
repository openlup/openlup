import type { PaymentAttemptPort, PaymentExecutionEnvelope } from "./contracts/adapter.js";
import type { PaymentReadbackEnvelope, VerifiedPaymentEvidence } from "./contracts/evidence.js";
import { selectCheckoutMethodFamily } from "./checkoutMethodFamily.js";
import type { PaymentAdapterTestSubject, PaymentStarterScenario } from "./paymentTestingScenarios.js";

/** What to change for each refusal. The starter needs every one of these facts to sell and to renew. */
const REMEDIES = {
  METHOD_FAMILY_UNAVAILABLE: "declare a capture flow with a redirect or a client confirmation for card or wallet, or for bank-redirect in one-time orders",
  PAYMENT_REFUSED: "start a one-time payment without customerRef, storedMethod or payer",
  CUSTOMER_REFUSED: "create the provider's customer from clientId when saveForFutureUse is set and customerRef is absent",
  CUSTOMER_NOT_REPORTED: "return persistence.customerProviderRef",
  CUSTOMER_NOT_REUSED: "key the provider's customer on clientId, so that a second attempt finds the same customer",
  HANDOFF_MISSING: "return the https address of the payment page, or the client confirmation, as handoff",
  READBACK_UNAVAILABLE: "support readback and return the open payment as pending with its redirect address; the store never keeps that address",
  ATTEMPT_ID_NOT_SENT: "copy attemptId to the provider's metadata under PAYMENT_ATTEMPT_METADATA_KEY, or state in attemptIdSent why it cannot be carried",
  PAYMENT_NOT_VERIFIED: "verify the provider's signed success event as money evidence with your providerKind as provider, outcome succeeded, the paid amount, capturedAmountBasis \"provider_capture_v1\" the provider's time as providerOccurredAt and a SHA-256 fingerprint in lowercase hex, and with a providerEventId",
  PAYMENT_REFERENCE_CHANGED: "return at the start the payment id that the signed event names; the store finds the attempt by it",
  INTENT_NOT_REPORTED: "return the store's intentRef from the signed or authenticated provider metadata; the store finds the buyer by it",
  METHOD_NOT_SAVED: "return the active reusableMethod with its customer in the evidence of a paid first subscription payment",
  METHOD_NOT_CHARGEABLE: "report the saved method as card, or as wallet, alias or blik_payid with consentSnapshot.recurringModel \"O\"",
  RENEWAL_REFUSED: "accept the saved method with its customer for an unattended charge, without a step for the buyer",
} as const;
export type PaymentStarterFailureCode = keyof typeof REMEDIES;

type ExecutionInput = Parameters<PaymentAttemptPort["execute"]>[0];

/** Runs the purchases that the starter makes and names every fact it would miss. Offline: it qualifies no provider. */
export async function runPaymentStarterScenario(subject: PaymentAdapterTestSubject, starter: PaymentStarterScenario): Promise<void> {
  const { adapter, executionInput: { money, mode } } = subject;
  const failures = new Set<PaymentStarterFailureCode>();
  const requireFact = (value: boolean, code: PaymentStarterFailureCode) => { if (!value) failures.add(code); return value; };
  let attempts = 0;
  let cause: unknown;
  // The inputs come from here and not from the fixture, so a fixture cannot supply what the starter does not have.
  const start = async (input: Partial<ExecutionInput>, refused: PaymentStarterFailureCode) => {
    const number = ++attempts;
    const intentRef = starterId(100 + number), attemptId = starterId(200 + number);
    const request: ExecutionInput = { attemptRef: `checkout:starter-${number}:attempt`, intentRef, fingerprint: `starter-${number}`,
      providerIdempotencyKey: `checkout:starter-${number}:attempt`, money, mode, purpose: "initial", orderRef: starterId(300 + number),
      clientId: starterId(1), ...input };
    let execution: PaymentExecutionEnvelope | undefined;
    try {
      adapter.attemptPort.validateInput(request);
      execution = await adapter.attemptPort.execute({ ...request, attemptId });
    } catch (error) { cause ??= error; }
    if (!execution || !requireFact(execution.outcome.kind === "attempt" && execution.dispatch.kind === "dispatched", refused)) {
      failures.add(refused);
      return null;
    }
    if (typeof starter.attemptIdSent === "function") {
      let sent: string | null = null;
      try { sent = starter.attemptIdSent(); } catch (error) { cause ??= error; }
      requireFact(sent === attemptId, "ATTEMPT_ID_NOT_SENT");
    } else requireFact(starter.attemptIdSent.unsupported.trim().length > 0, "ATTEMPT_ID_NOT_SENT");
    return { execution, intentRef };
  };
  const paid = async ({ execution, intentRef }: { execution: PaymentExecutionEnvelope; intentRef: string }): Promise<VerifiedPaymentEvidence | null> => {
    let evidence: Awaited<ReturnType<typeof adapter.verifyPort.verifyAndNormalize>> | undefined;
    try { evidence = await adapter.verifyPort.verifyAndNormalize(await starter.successEvent(execution)); }
    catch (error) { cause ??= error; }
    if (evidence?.kind !== "money" || evidence.provider !== adapter.capabilities.providerKind || evidence.outcome !== "succeeded" || evidence.money?.amountMinor !== money.amountMinor
      || evidence.money.currency !== money.currency || evidence.capturedAmountBasis !== "provider_capture_v1"
      || !Number.isFinite(Date.parse(evidence.providerOccurredAt ?? "")) || !/^[0-9a-f]{64}$/u.test(evidence.fingerprint)
      || typeof evidence.providerEventId !== "string" || !evidence.providerEventId.trim()) {
      failures.add("PAYMENT_NOT_VERIFIED");
    }
    if (evidence?.kind !== "money") return null;
    requireFact(execution.dispatch.kind === "dispatched" && evidence.providerPaymentRef === execution.dispatch.providerPaymentRef, "PAYMENT_REFERENCE_CHANGED");
    requireFact(evidence.intentRef === intentRef, "INTENT_NOT_REPORTED");
    return evidence;
  };
  const interactive = async ({ execution, intentRef }: { execution: PaymentExecutionEnvelope; intentRef: string }) => {
    const redirect = execution.handoff?.kind === "redirect";
    requireFact(execution.handoff?.kind === "client-confirmed" || isRedirect(execution.handoff), "HANDOFF_MISSING");
    if (!redirect || execution.dispatch.kind !== "dispatched") return;
    let read: PaymentReadbackEnvelope | undefined;
    try {
      read = await adapter.readbackPort?.readPayment({ expectedMoney: money, purpose: "active_checkout", identity: { provider: adapter.capabilities.providerKind,
        providerPaymentRef: execution.dispatch.providerPaymentRef, intentRef, attemptRef: starterId(200 + attempts) } });
    } catch (error) { cause ??= error; }
    requireFact(adapter.capabilities.readback === "supported" && read?.kind === "pending" && isRedirect(read.handoff)
      && read.observedMoney.amountMinor === money.amountMinor && read.observedMoney.currency === money.currency, "READBACK_UNAVAILABLE");
  };

  const oneTimeFamily = selectCheckoutMethodFamily(adapter.capabilities, "one_time");
  if (requireFact(oneTimeFamily !== null, "METHOD_FAMILY_UNAVAILABLE")) {
    const started = await start({ orderMode: "one_time", methodSelection: { family: oneTimeFamily! } }, "PAYMENT_REFUSED");
    if (started) { await interactive(started); await paid(started); }
  }
  const family = selectCheckoutMethodFamily(adapter.capabilities, "subscription_cycle");
  if (adapter.capabilities.unattended === "supported" && requireFact(family !== null, "METHOD_FAMILY_UNAVAILABLE")) {
    const first = { orderMode: "subscription_cycle", saveForFutureUse: true, methodSelection: { family: family! } } as const;
    const started = await start(first, "CUSTOMER_REFUSED");
    if (started) await interactive(started);
    const repeated = started && await start(first, "CUSTOMER_REFUSED");
    if (started) {
      const customer = started.execution.persistence?.customerProviderRef;
      if (requireFact(Boolean(customer), "CUSTOMER_NOT_REPORTED") && repeated) {
        requireFact(repeated.execution.persistence?.customerProviderRef === customer, "CUSTOMER_NOT_REUSED");
      }
      const evidence = await paid(started);
      const method = evidence?.reusableMethod;
      if (method) {
        const recurringModel = method.consentSnapshot?.recurringModel ?? null;
        requireFact(["card", "wallet", "alias", "blik_payid"].includes(method.methodKind)
          && (recurringModel === "O" || (recurringModel === null && method.methodKind === "card")), "METHOD_NOT_CHARGEABLE");
      }
      if (evidence && requireFact(Boolean(method?.providerMethodRef) && method?.status === "active"
        && (!customer || method.providerCustomerRef === customer), "METHOD_NOT_SAVED")) {
        const renewed = await start({ purpose: "renewal-unattended", ...(method!.providerCustomerRef ? { customerRef: method!.providerCustomerRef } : {}),
          storedMethod: { reference: method!.providerMethodRef, mandate: { recurringModel: "unscheduled" } } }, "RENEWAL_REFUSED");
        if (renewed) {
          const { outcome } = renewed.execution;
          requireFact(outcome.kind === "attempt" && outcome.status !== "requires_action", "RENEWAL_REFUSED");
          await paid(renewed);
        }
      }
    }
  }
  if (failures.size) throw new Error([...failures].map(code => `payment_adapter_starter:${code}: ${REMEDIES[code]}`).join("\n"),
    cause === undefined ? {} : { cause });
}

/** Shaped like the identifiers of a starter database. */
function starterId(number: number): string {
  return `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
}
function isRedirect(handoff: PaymentExecutionEnvelope["handoff"]): boolean {
  return handoff?.kind === "redirect" && isBuyerAddress(handoff.url);
}
function isBuyerAddress(value: string): boolean {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
}
