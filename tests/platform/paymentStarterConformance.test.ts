import { describe, expect, it } from "vitest";
import { PAYMENT_ATTEMPT_METADATA_KEY } from "@openlup/platform/payments";
import { runPaymentAdapterConformance, type PaymentAdapterTestSubject } from "@openlup/platform/payments/testing";
import type { PaymentAdapter, PaymentExecutionEnvelope, VerifiedPaymentEvidence } from "@openlup/platform/payments/contracts";
import { createHostedPageAdapter, createHostedPageProvider } from "../helpers/recipeShapedPaymentAdapter.js";

type Input = Parameters<PaymentAdapter["attemptPort"]["execute"]>[0];
type Read = PaymentAdapter["readbackPort"]["readPayment"];
interface Break {
  capabilities?: Partial<PaymentAdapter["capabilities"]>;
  execute?: (input: Input, run: (input: Input) => Promise<PaymentExecutionEnvelope>) => Promise<PaymentExecutionEnvelope>;
  readback?: (input: Parameters<Read>[0], read: Read) => ReturnType<Read>;
  evidence?: (evidence: VerifiedPaymentEvidence) => VerifiedPaymentEvidence;
  attemptIdSent?: NonNullable<PaymentAdapterTestSubject["starter"]>["attemptIdSent"];
}

function subject(broken: Break = {}): PaymentAdapterTestSubject {
  const provider = createHostedPageProvider(), sound = createHostedPageAdapter(provider, { currency: "XTS" });
  const adapter: PaymentAdapter = { ...sound, capabilities: { ...sound.capabilities, ...broken.capabilities },
    attemptPort: { ...sound.attemptPort, async execute(input) {
      // The runner's baseline case names its payment in advance. Only the starter's own payments are under test here.
      if (input.attemptRef === "attempt") return { outcome: { kind: "attempt", status: "processing" },
        dispatch: { kind: "dispatched", providerPaymentRef: "baseline-payment" }, diagnostics: {} };
      return broken.execute ? broken.execute(input, value => sound.attemptPort.execute(value)) : sound.attemptPort.execute(input);
    } },
    readbackPort: { ...sound.readbackPort, readPayment: input => broken.readback
      ? broken.readback(input, value => sound.readbackPort.readPayment(value)) : sound.readbackPort.readPayment(input) },
    verifyPort: { async verifyAndNormalize(input) {
      const evidence = await sound.verifyPort.verifyAndNormalize(input);
      return evidence.kind === "money" && broken.evidence ? broken.evidence(evidence) : evidence;
    } } };
  const money = { amountMinor: 2500, currency: "XTS" };
  const identity = { provider: "hosted-page", providerPaymentRef: "baseline-payment", intentRef: "intent", attemptRef: "attempt" };
  return { subjectId: "hosted-page", adapter, verification: [],
    executionInput: { attemptRef: "attempt", intentRef: "intent", fingerprint: "one", providerIdempotencyKey: "one", money, mode: "test", purpose: "initial" },
    readbackInput: { identity, expectedMoney: money, purpose: "active_checkout" },
    starter: {
      attemptIdSent: broken.attemptIdSent ?? (() => [...provider.payments.values()].at(-1)?.metadata[PAYMENT_ATTEMPT_METADATA_KEY] ?? null),
      successEvent: execution => {
        if (execution.dispatch.kind !== "dispatched") throw new Error("dispatched payment required");
        const id = provider.payments.has(execution.dispatch.providerPaymentRef) ? execution.dispatch.providerPaymentRef : [...provider.payments.keys()].at(-1)!;
        const event = provider.settle(id);
        return { rawBody: new TextEncoder().encode(event.body), headers: event.headers, receivedAt: new Date().toISOString() };
      },
    } };
}
const codes = async (broken: Break) => {
  const message = await runPaymentAdapterConformance([subject(broken)]).then(() => "", (error: Error) => error.message);
  for (const line of message.split("\n").filter(Boolean)) expect(line).toMatch(/^payment_adapter_starter:[A-Z_]+: \S.{20,}$/);
  return [...message.matchAll(/^payment_adapter_starter:([A-Z_]+):/gm)].map(match => match[1]);
};
const persistence = (change: object): Break["execute"] => async (input, run) => {
  const result = await run(input);
  return { ...result, persistence: { ...result.persistence!, ...change } };
};
const refusal = { code: "indeterminate", hints: [] } as const;

describe("the starter scenario of the payment conformance runner", () => {
  it("passes an adapter that the starter can sell and renew with", async () => {
    const report = await runPaymentAdapterConformance([subject()]);
    expect(report.cases.map(row => row.name)).toContain("starter purchases and renewal");
    expect(report).not.toHaveProperty("withoutStarter");
  });

  it("names a subject without the scenario and leaves its cases alone", async () => {
    const { starter: _starter, ...plain } = subject();
    const report = await runPaymentAdapterConformance([plain]);
    expect(report.withoutStarter).toEqual(["hosted-page"]);
    expect(report.cases.map(row => row.name)).toEqual(["execution, verification, capability and exact readback"]);
  });

  it("runs only the one-time purchase for an adapter without unattended payments", async () => {
    expect(await codes({ capabilities: { unattended: "unsupported" }, execute: async (input, run) => {
      if (input.saveForFutureUse || input.purpose !== "initial") throw new Error("subscription not expected");
      return run(input);
    } })).toEqual([]);
  });

  it.each<[string, Break]>([
    ["METHOD_FAMILY_UNAVAILABLE", { capabilities: { captureFlows: [{ kind: "bank", handoff: "redirect", methodFamilies: ["ach"] }] } }],
    ["PAYMENT_REFUSED", { execute: async (input, run) => {
      if (input.orderMode === "one_time") throw new Error("CUSTOMER_REQUIRED");
      return run(input);
    } }],
    ["CUSTOMER_REFUSED", { execute: async (input, run) => input.saveForFutureUse && !input.customerRef
      ? { outcome: { kind: "decline", refusal }, dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason: refusal } }, diagnostics: {} }
      : run(input) }],
    ["CUSTOMER_NOT_REPORTED", { execute: persistence({ customerProviderRef: null }) }],
    ["CUSTOMER_NOT_REUSED", { execute: (input, run) => run(input.saveForFutureUse ? { ...input, clientId: input.intentRef } : input) }],
    ["HANDOFF_MISSING", { execute: async (input, run) => ({ ...await run(input), handoff: { kind: "redirect", url: "http://pay.example.test/1" } }) }],
    ["ATTEMPT_ID_NOT_SENT", { execute: (input, run) => run({ ...input, attemptId: undefined }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, money: { amountMinor: 1, currency: "XTS" } }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, provider: "another-provider" }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: ({ capturedAmountBasis: _basis, ...evidence }) => evidence }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, providerOccurredAt: null }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, fingerprint: "bad-fingerprint" }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, providerEventId: "" }) }],
    ["PAYMENT_NOT_VERIFIED", { evidence: evidence => ({ ...evidence, providerEventId: false as unknown as string }) }],
    ["READBACK_UNAVAILABLE", { readback: async (input, read) => {
      const { handoff: _handoff, ...open } = await read(input) as { handoff?: unknown } & Awaited<ReturnType<typeof read>>;
      return open as Awaited<ReturnType<typeof read>>;
    } }],
    ["PAYMENT_REFERENCE_CHANGED", { evidence: evidence => ({ ...evidence, providerPaymentRef: "another-id" }) }],
    ["INTENT_NOT_REPORTED", { evidence: evidence => ({ ...evidence, intentRef: null }) }],
    ["METHOD_NOT_SAVED", { evidence: ({ reusableMethod: _method, ...evidence }) => evidence }],
    ["METHOD_NOT_CHARGEABLE", { evidence: evidence => evidence.reusableMethod
      ? { ...evidence, reusableMethod: { ...evidence.reusableMethod, methodKind: "sepa_debit", consentSnapshot: { recurringModel: "O" } } } : evidence }],
    ["METHOD_NOT_CHARGEABLE", { evidence: evidence => evidence.reusableMethod
      ? { ...evidence, reusableMethod: { ...evidence.reusableMethod, consentSnapshot: { recurringModel: "C" } } } : evidence }],
    ["RENEWAL_REFUSED", { execute: async (input, run) => {
      const result = await run(input);
      return input.purpose === "renewal-unattended" ? { ...result, outcome: { kind: "attempt", status: "requires_action" } } : result;
    } }],
    ["RENEWAL_REFUSED", { execute: async (input, run) => {
      if (input.purpose === "renewal-unattended") throw new Error("PAYER_REQUIRED");
      return run(input);
    } }],
  ])("reports %s alone and says what to change", async (code, broken) => {
    expect(await codes(broken)).toEqual([code]);
  });

  it("names every missing fact also when verification throws, and keeps the error", async () => {
    const thrown = new Error("signature library missing");
    const broken: Break = { evidence: () => { throw thrown; },
      execute: async (input, run) => ({ ...await run(input), handoff: { kind: "redirect", url: "http://pay.example.test/1" } }) };
    expect(await codes(broken)).toEqual(["HANDOFF_MISSING", "PAYMENT_NOT_VERIFIED"]);
    await expect(runPaymentAdapterConformance([subject(broken)])).rejects.toMatchObject({ cause: thrown });
  });

  it("names two faults of one event together", async () => {
    expect(await codes({ evidence: evidence => evidence.reusableMethod ? { ...evidence, reusableMethod: { ...evidence.reusableMethod,
      providerCustomerRef: "another-customer", consentSnapshot: { recurringModel: "C" } } } : evidence })).toEqual(["METHOD_NOT_CHARGEABLE", "METHOD_NOT_SAVED"]);
    expect(await codes({ evidence: ({ capturedAmountBasis: _basis, ...evidence }) => ({ ...evidence, intentRef: null }) }))
      .toEqual(["PAYMENT_NOT_VERIFIED", "INTENT_NOT_REPORTED"]);
  });

  it("keeps earlier findings when the author's metadata callback throws", async () => {
    const execute: Break["execute"] = async (input, run) => ({ ...await run(input), handoff: { kind: "redirect", url: "http://pay.example.test/1" } });
    expect(await codes({ execute, attemptIdSent: () => { throw new TypeError("no metadata"); } })).toEqual(["ATTEMPT_ID_NOT_SENT", "HANDOFF_MISSING"]);
  });

  it("accepts a stated reason when the provider cannot carry the attempt identifier", async () => {
    const execute: Break["execute"] = (input, run) => run({ ...input, attemptId: undefined });
    expect(await codes({ execute, attemptIdSent: { unsupported: "The provider has no metadata field." } })).toEqual([]);
    expect(await codes({ execute, attemptIdSent: { unsupported: " " } })).toEqual(["ATTEMPT_ID_NOT_SENT"]);
  });
});
