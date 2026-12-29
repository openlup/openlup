import { describe, expect, it } from "vitest";
import { createPostgresProviderPaymentRail } from "../../src/payments/postgresProviderRail.js";
import { PAYMENT_ATTEMPT_METADATA_KEY, selectCheckoutMethodFamily } from "../../src/payments/index.js";
import type { PaymentAdapter, PaymentAttemptPort, TransientSecret } from "../../src/payments/contracts/index.js";

const INTENT_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
const TRANSIENT_HANDOFF = "fixture-transient-handoff-value" as TransientSecret;

function createRecordingExecutor(allowed?: boolean, replayed = false, onDispatch?: () => void) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const executor = {
    async query(text: string, values: unknown[] = []) {
      calls.push({ text, values });
      if (text.includes("renewal_sale_dispatch")) {
        onDispatch?.();
        return { rows: [{ allowed }] };
      }
      if (text.includes("payment_provider_attempt_prepare")) {
        return {
          rows: [{
            response: {
              paymentAttempt: {
                id: ATTEMPT_ID,
                status: "created",
                replayed,
                providerAttemptId: null,
                providerSessionId: null,
                nextActionKind: null,
              },
            },
          }],
        };
      }
      if (text.includes("payment_provider_attempt_finalize")) {
        return {
          rows: [{
            response: {
              paymentAttempt: {
                id: ATTEMPT_ID,
                status: values[7],
                replayed: false,
                providerAttemptId: values[5],
                providerSessionId: values[6],
                nextActionKind: values[8],
              },
            },
          }],
        };
      }
      throw new Error(`unexpected query: ${text}`);
    },
  };
  return { executor, calls };
}

function buildCustomAdapter(handoff: { kind: "redirect"; url: string } | { kind: "client-confirmed"; payload: TransientSecret }): PaymentAdapter {
  return {
    capabilities: {
      providerKind: "custom_psp",
      captureFlows: [],
      requiresStoredMandateEvidence: false,
      assessMandate: () => ({ chargeable: true }),
      unattendedChargeFlow: "off_session_payment",
      payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
      methodHealth: { requiresCustomerRef: false, requiredMethodKind: null, requiresPayerContact: false },
      terminalOutcomeReporting: { kind: "status_field", silenceBecomesSuspectAfterMinutes: 60 },
      mandateUpsertIsSubscriptionScoped: false,
      supportedCurrencies: ["EUR"],
      unattended: "unsupported",
      readback: "unsupported",
      close: "unsupported",
      exactAbsence: "unsupported",
      refundObservation: "unsupported",
      refundCreate: "unsupported",
      authorizationCaptureSplit: "unsupported",
    },
    attemptPort: {
      validateInput: () => {},
      execute: async () => ({
        outcome: { kind: "attempt", status: "requires_action" },
        dispatch: { kind: "dispatched", providerPaymentRef: "remote-77" },
        handoff,
        diagnostics: { webhookExpected: true, recoveryRequired: false },
      }),
    },
    verifyPort: { verifyAndNormalize: async () => ({ kind: "refusal", reason: "unsupported-event" }) },
    readbackPort: { readPayment: async (req) => ({ kind: "unsupported", identity: req.identity, expectedMoney: req.expectedMoney, purpose: req.purpose }) },
  };
}

describe("createPostgresProviderPaymentRail persistence fallback", () => {
  it.each(["ready", "missing", "withdrawn", "expired", "delayed", "mutated", "replay", "uncertain"])(
    "requires a committed dispatch for a scoped test renewal (%s)", async state => {
      const digest = "d".repeat(64), deadline = state === "delayed" || state === "mutated" ? new Date(0).toISOString() : "2040-03-01T10:00:00.123456Z", saleGeneration = "b5554ad9-7674-492c-a097-d01663bf541d";
      const lease = { digest, deadline };
      const { executor, calls } = createRecordingExecutor(state === "uncertain" ? undefined : state !== "expired", state === "replay", () => {
        if (state === "mutated") lease.deadline = "2040-03-01T10:00:00Z";
      });
      const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
      const order: string[] = [];
      const rail = createPostgresProviderPaymentRail({ executor, mode: "test",
        adapter: { ...base, accountScope: { mode: "test", accountRef: "merchant" },
          attemptPort: { ...base.attemptPort, async execute(input) {
            order.push("sent");
            expect(calls.at(-1)?.text).toContain("renewal_sale_dispatch");
            return base.attemptPort.execute(input);
          } } },
        ...(state === "missing" ? {} : { async saleRetryLease(intent: string, generation: string) {
          expect(calls.at(-1)?.text).toContain("payment_provider_attempt_prepare");
          expect([intent, generation]).toEqual([INTENT_ID, saleGeneration]);
          order.push("lease");
          return state === "withdrawn" ? null : lease;
        } }),
        truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
        resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
      const key = "sale-retry:" + saleGeneration;
      const result = rail.execute({ attemptRef: key, intentRef: INTENT_ID, fingerprint: "order",
        providerIdempotencyKey: key, money: { amountMinor: 6436, currency: "USD" }, mode: "test",
        purpose: "renewal-unattended", methodSelection: { family: "card" },
        paymentScope: { installationRef: "shop", channelKey: "custom_psp", providerKey: "custom_psp",
          mode: "test", methodKey: "card", currency: "USD", accountRef: "merchant" } });
      if (state === "ready") expect((await result).attempt.providerAttemptId).toBe("remote-77");
      else await expect(result).rejects.toThrow(state === "replay" ? "provider_attempt_in_flight" : "subscription_retry_recovery_not_authorized");
      expect(order).toEqual(state === "ready" ? ["lease", "sent"] : ["missing", "replay"].includes(state) ? [] : ["lease"]);
      expect(calls.filter(call => call.text.includes("renewal_sale_dispatch")).map(call => call.values))
        .toEqual(["ready", "expired", "delayed", "mutated", "uncertain"].includes(state) ? [[INTENT_ID, ATTEMPT_ID, saleGeneration, digest, deadline]] : []);
    });

  it.each(["scope", "purpose", "key", "downgrade", "retained"])(
    "keeps validation from changing the renewal route (%s)", async change => {
      for (const configured of [false, true]) {
        const { executor, calls } = createRecordingExecutor(true);
        const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
        const key = "sale-retry:b5554ad9-7674-492c-a097-d01663bf541d";
        const scope = { installationRef: "shop", channelKey: "custom_psp", providerKey: "custom_psp",
          mode: "test" as const, methodKey: "card", currency: "USD", accountRef: "merchant" };
        const sent: string[] = [];
        let leases = 0;
        const rail = createPostgresProviderPaymentRail({ executor, mode: "test",
          adapter: { ...base, accountScope: { mode: "test", accountRef: "merchant" },
            attemptPort: { validateInput(input) {
              if (change === "scope") input.paymentScope = scope;
              if (change === "purpose") input.purpose = "renewal-unattended";
              if (change === "key") input.attemptRef = key;
              if (change === "downgrade") delete input.paymentScope;
              if (change === "retained") {
                input.orderRef = "normalized";
                queueMicrotask(() => { input.attemptRef = key; input.money.amountMinor++; });
              }
            }, execute(input) {
              sent.push(input.attemptRef);
              expect(input.money.amountMinor).toBe(6436);
              return base.attemptPort.execute(input);
            } } },
          ...(configured ? { async saleRetryLease() {
            leases++;
            return { digest: "d".repeat(64), deadline: "2040-03-01T10:00:00Z" };
          } } : {}),
          truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
          resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
        const result = rail.execute({ attemptRef: change === "key" || change === "retained" ? "ordinary" : key,
          intentRef: INTENT_ID, fingerprint: "order", providerIdempotencyKey: change === "retained" ? "ordinary" : key,
          money: { amountMinor: 6436, currency: "USD" }, mode: "test", purpose: change === "purpose" ? "initial" : "renewal-unattended",
          methodSelection: { family: "card" }, ...(change === "scope" ? {} : { paymentScope: scope }) });
        if (change === "retained" || (configured && change === "downgrade")) {
          expect((await result).attempt.providerAttemptId).toBe("remote-77");
          expect(sent).toEqual([change === "retained" ? "ordinary" : key]);
          expect(leases).toBe(change === "retained" ? 0 : 1);
          if (change === "retained") expect(JSON.parse(String(calls.at(-1)?.values[9])))
            .toMatchObject({ amountMinor: 6436, orderRef: "normalized" });
        } else {
          await expect(result).rejects.toThrow("subscription_retry_recovery_not_authorized");
          expect(calls).toEqual([]);
          expect(leases).toBe(0);
          expect(sent).toEqual([]);
        }
      }
    });

  it.each(["lease", "adapter", "port", "account", "executor", "sent", "signed"])(
    "keeps the original sale owner across %s changes", async stage => {
      const account = { mode: "test" as const, accountRef: "merchant" };
      const sent: string[] = [];
      const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
      const other: PaymentAdapter = { ...base, accountScope: { ...account, accountRef: "other" },
        attemptPort: { ...base.attemptPort, execute(input) {
          sent.push("other");
          return base.attemptPort.execute(input);
        } } };
      const replacement = createRecordingExecutor(true);
      const { calls, executor } = createRecordingExecutor(true, false, () => {
        if (stage === "adapter") options.adapter = other;
        if (stage === "port") options.adapter.attemptPort = other.attemptPort;
        if (stage === "account") account.accountRef = "other";
        if (stage === "executor") options.executor = replacement.executor;
      });
      const options: Parameters<typeof createPostgresProviderPaymentRail>[0] = {
        mode: "test", executor: { async query(text, values) {
          if (stage === "signed" && text.includes("payment_provider_attempt_finalize")) throw new Error("already settled");
          if (text.includes("payment_provider_attempt_read")) {
            calls.push({ text, values: values ?? [] });
            return { rows: [{ response: { paymentAttempt: { id: ATTEMPT_ID, status: "succeeded", replayed: true,
              providerAttemptId: "remote-77", providerSessionId: null, nextActionKind: null } } }] };
          }
          return executor.query(text, values);
        } },
        adapter: { ...base, accountScope: account, attemptPort: { ...base.attemptPort, execute(input) {
          sent.push("original");
          if (stage === "sent" || stage === "signed") {
            account.accountRef = "changed";
            options.adapter = other;
            options.executor = replacement.executor;
          }
          return base.attemptPort.execute(input);
        } } },
        async saleRetryLease() {
          if (stage === "lease") options.adapter = other;
          return { digest: "d".repeat(64), deadline: "2040-03-01T10:00:00Z" };
        },
        truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
        resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
      };
      const key = "sale-retry:b5554ad9-7674-492c-a097-d01663bf541d";
      const result = createPostgresProviderPaymentRail(options).execute({ attemptRef: key, intentRef: INTENT_ID, fingerprint: "order",
        providerIdempotencyKey: key, money: { amountMinor: 6436, currency: "USD" }, mode: "test",
        purpose: "renewal-unattended", methodSelection: { family: "card" },
        paymentScope: { installationRef: "shop", channelKey: "custom_psp", providerKey: "custom_psp",
          mode: "test", methodKey: "card", currency: "USD", accountRef: "merchant" } });
      if (stage === "sent" || stage === "signed") {
        expect((await result).attempt.providerAttemptId).toBe("remote-77");
        expect(sent).toEqual(["original"]);
        if (stage === "signed") expect(calls.at(-1)?.text).toContain("payment_provider_attempt_read");
        else expect(JSON.parse(String(calls.at(-1)?.values[9])).providerAccount).toEqual({ mode: "test", accountRef: "merchant" });
      } else {
        await expect(result).rejects.toThrow("subscription_retry_recovery_not_authorized");
        expect(sent).toEqual([]);
      }
      expect(replacement.calls).toEqual([]);
      expect(calls.filter(call => call.text.includes("renewal_sale_dispatch"))).toHaveLength(stage === "lease" ? 0 : 1);
    });

  it("dispatches the scoped money that was prepared even when the caller reuses its request", async () => {
    const { executor } = createRecordingExecutor();
    const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
    const adapter: PaymentAdapter = { ...base, accountScope: { mode: "test", accountRef: "merchant" },
      attemptPort: { ...base.attemptPort, async execute(input) {
        expect(input.money.amountMinor).toBe(6436);
        expect(input.paymentScope?.accountRef).toBe("merchant");
        return base.attemptPort.execute(input);
      } },
    };
    const rail = createPostgresProviderPaymentRail({ executor, adapter, mode: "test",
      truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    const money = { amountMinor: 6436, currency: "USD" };
    const paymentScope = { installationRef: "shop", channelKey: "custom_psp", providerKey: "custom_psp",
      mode: "test" as const, methodKey: "card", currency: "USD", accountRef: "merchant" };
    const result = rail.execute({ attemptRef: "attempt", intentRef: INTENT_ID, fingerprint: "order",
      providerIdempotencyKey: "key", money, mode: "test", purpose: "initial", methodSelection: { family: "card" }, paymentScope });
    money.amountMinor++;
    paymentScope.accountRef = "other";
    expect((await result).attempt.providerAttemptId).toBe("remote-77");
  });

  it("preserves ordinary adapter values and persistence bytes for inherited fields", async () => {
    const { executor, calls } = createRecordingExecutor();
    const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
    const money = new class { get amountMinor() { return 1000; } get currency() { return "EUR"; } }();
    const methodSelection = new class { get family() { return "card" as const; } }();
    const storedMethod = new class {
      get reference() { return "stored"; }
      get mandate() { return new class { get recurringModel() { return "O"; } }(); }
    }();
    const payer = new class { get email() { return "buyer@example.test"; } }();
    const seen: string[] = [];
    const rail = createPostgresProviderPaymentRail({ executor, mode: "test",
      adapter: { ...base, attemptPort: {
        validateInput(input) {
          seen.push("validate");
          expect([input.money.amountMinor, input.money.currency]).toEqual([1000, "EUR"]);
          input.methodSelection = methodSelection;
          input.storedMethod = storedMethod;
        },
        execute(input) {
          seen.push("execute");
          expect([input.money.amountMinor, input.money.currency, input.payer?.email, input.methodSelection?.family,
            input.storedMethod?.reference, input.storedMethod?.mandate.recurringModel])
            .toEqual([1000, "EUR", "buyer@example.test", "card", "stored", "O"]);
          return base.attemptPort.execute(input);
        },
      } },
      truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    await rail.execute({ attemptRef: "ordinary", intentRef: INTENT_ID, fingerprint: "order",
      providerIdempotencyKey: "ordinary", money, payer, mode: "test", purpose: "initial" });
    expect(seen).toEqual(["validate", "execute"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.values[6]).toBe("stored");
    const payload = JSON.stringify({ orderRef: INTENT_ID, clientId: null, customerRef: null, saveForFutureUse: false,
      purpose: "initial", mode: "test", amountMinor: 1000, currency: "EUR", orderMode: "one_time", methodSelection, storedMethod });
    expect(calls[0]!.values[7]).toBe(payload);
    expect(calls[1]!.values[9]).toBe(payload);
  });

  it("saves the adapter's account and mode with the attempt, and nothing for an adapter without a scope", async () => {
    for (const accountScope of [{ mode: "test" as const, accountRef: "merchant" }, undefined]) {
      const { executor, calls } = createRecordingExecutor();
      const rail = createPostgresProviderPaymentRail({ executor, mode: "test",
        adapter: { ...buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF }), ...(accountScope ? { accountScope } : {}) },
        truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
        resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
      await rail.execute({ attemptRef: "attempt", intentRef: INTENT_ID, fingerprint: "order", providerIdempotencyKey: "key",
        money: { amountMinor: 1000, currency: "EUR" }, mode: "test", purpose: "initial" });
      const saved = calls.find(call => call.text.includes("payment_provider_attempt_finalize"))!.values.map(value => typeof value === "string" ? value : JSON.stringify(value)).join("\n");
      expect(saved.includes('"providerAccount":{"accountRef":"merchant","mode":"test"}')).toBe(accountScope !== undefined);
      expect(saved.includes("providerAccount")).toBe(accountScope !== undefined);
    }
  });

  it("synthesizes redacted fallback persistence when an adapter omits optional persistence", async () => {
    for (const handoff of [
      { kind: "redirect" as const, url: "https://provider.example.test/checkout/redirect-token" },
      { kind: "client-confirmed" as const, payload: TRANSIENT_HANDOFF },
    ]) {
      const { executor, calls } = createRecordingExecutor();
      const rail = createPostgresProviderPaymentRail({
        executor,
        adapter: buildCustomAdapter(handoff),
        mode: "test",
        truth: {
          contractVersion: "payment.truth.v1",
          provider: "custom_psp",
          providerReference: "test-ref",
          environment: "test",
        },
        resolveMethodOwner: async () => null,
        resolveSavedMethodOwner: async () => null,
      });

      const { attempt } = await rail.execute({
        attemptRef: "attempt-custom-1",
        intentRef: INTENT_ID,
        fingerprint: "fp-custom",
        providerIdempotencyKey: "key-custom",
        money: { amountMinor: 1000, currency: "EUR" },
        mode: "test",
        purpose: "initial",
      });

      expect(attempt).toMatchObject({
        providerAttemptId: "remote-77",
        providerSessionId: "remote-77",
        status: "requires_action",
        nextActionKind: handoff.kind === "redirect" ? "redirect" : "sca_required",
      });
      expect(calls).toHaveLength(2);
      const serialized = JSON.stringify(calls.map((c) => c.values));
      expect(serialized).not.toContain(TRANSIENT_HANDOFF);
      expect(serialized).not.toContain("https://provider.example.test/checkout/redirect-token");
    }
  });

  const handoffs = {
    redirect: { kind: "redirect", url: "https://provider.example.test/checkout/redirect-token" },
    client: { kind: "client-confirmed", payload: TRANSIENT_HANDOFF },
    none: undefined,
  } as const;
  function executeWith(port: Partial<PaymentAttemptPort>, extra: object = {}) {
    const { executor, calls } = createRecordingExecutor();
    const base = buildCustomAdapter(handoffs.client);
    const rail = createPostgresProviderPaymentRail({ executor, mode: "test",
      adapter: { ...base, attemptPort: { ...base.attemptPort, ...port } },
      truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
    const request = { attemptRef: "checkout:order:attempt", intentRef: INTENT_ID, fingerprint: "order", providerIdempotencyKey: "key",
      money: { amountMinor: 1000, currency: "EUR" }, mode: "test" as const, purpose: "initial" as const, ...extra };
    return { calls, request, result: rail.execute(request) };
  }

  it.each([
    ["redirect", "none", "redirect", false], ["3ds_challenge", "client", "3ds_challenge", false],
    ["qr_code", "none", "qr_code", false], ["blik_code_prompt", "none", "blik_code_prompt", false],
    ["sca_required", "redirect", "sca_required", false],
    [null, "client", "sca_required", false], [null, "redirect", "redirect", false], [null, "none", null, false],
    ["dropin_session", "client", "sca_required", true], ["payment_link", "redirect", "redirect", true], ["", "none", null, true],
  ] as const)("stores next action %s with handoff %s as %s", async (reported, handoff, stored, replaced) => {
    const { calls, result } = executeWith({ execute: async () => ({
      outcome: { kind: "attempt", status: "requires_action" },
      dispatch: { kind: "dispatched", providerPaymentRef: "remote-77" },
      handoff: handoffs[handoff], diagnostics: {},
      persistence: { providerSessionId: null, nextActionKind: reported, requestPayload: {}, responsePayload: { providerStatus: "open" } },
    }) });
    expect((await result).attempt.nextActionKind).toBe(stored);
    const finalized = calls.find(call => call.text.includes("payment_provider_attempt_finalize"))!;
    const recorded = JSON.stringify(finalized.values);
    expect(recorded).toContain("providerStatus");
    expect(recorded.includes("nextActionKindReplaced")).toBe(replaced);
    if (reported && replaced) expect(recorded).not.toContain(reported);
  });

  it("gives the adapter the prepared row's identifier and never a caller's value", async () => {
    const validated: object[] = [], executed: Parameters<PaymentAttemptPort["execute"]>[0][] = [];
    const { request, result } = executeWith({
      validateInput: input => { validated.push(input); },
      execute: async input => {
        executed.push(input);
        return { outcome: { kind: "attempt", status: "processing" },
          dispatch: { kind: "dispatched", providerPaymentRef: "remote-77" }, diagnostics: {} };
      },
    }, { attemptId: "99999999-9999-4999-8999-999999999999" });
    await result;
    expect(validated).toHaveLength(1);
    expect(validated[0]).not.toHaveProperty("attemptId");
    expect(executed).toEqual([{ ...request, attemptId: ATTEMPT_ID }]);
    expect(PAYMENT_ATTEMPT_METADATA_KEY).toBe("openlup_attempt_id");
  });
});

describe("selectCheckoutMethodFamily", () => {
  type Flow = PaymentAdapter["capabilities"]["captureFlows"][number];
  const flow = (handoff: Flow["handoff"], ...methodFamilies: Flow["methodFamilies"]): Flow => ({ kind: "flow", handoff, methodFamilies });
  it.each([
    ["card before the others", [flow("redirect", "bank-redirect", "wallet"), flow("client-confirmed", "card")], "card", "card"],
    ["wallet without a card", [flow("redirect", "bank-redirect", "wallet")], "wallet", "wallet"],
    ["bank redirect for one-time only", [flow("redirect", "bank-redirect")], "bank-redirect", null],
    ["no family that needs further input", [flow("redirect", "ach", "one-time-code")], null, null],
    ["no flow the page cannot show", [flow("customer-authorization", "card")], null, null],
    ["no flow at all", [], null, null],
  ] as const)("chooses %s", (_name, captureFlows, oneTime, subscription) => {
    expect(selectCheckoutMethodFamily({ captureFlows }, "one_time")).toBe(oneTime);
    expect(selectCheckoutMethodFamily({ captureFlows }, "subscription_cycle")).toBe(subscription);
  });
});

describe("createPostgresProviderPaymentRail afterProcessed webhook hook", () => {
  const EVENT_ID = "33333333-3333-4333-8333-333333333333";
  const ORDER_ID = "44444444-4444-4444-8444-444444444444";
  const PAYMENT_ID = "55555555-5555-4555-8555-555555555555";
  const CLIENT_ID = "66666666-6666-4666-8666-666666666666";
  const SUBSCRIPTION_ID = "77777777-7777-4777-8777-777777777777";
  const METHOD_ID = "88888888-8888-4888-8888-888888888888";
  const FINGERPRINT = "a".repeat(64);

  function buildWebhookAdapter(providerOccurredAt: string | null): PaymentAdapter {
    const base = buildCustomAdapter({ kind: "client-confirmed", payload: TRANSIENT_HANDOFF });
    return {
      ...base,
      verifyPort: {
        verifyAndNormalize: async () => ({
          kind: "money" as const,
          provider: "custom_psp",
          providerEventId: "evt_after_1",
          providerPaymentRef: "pi_after_1",
          intentRef: INTENT_ID,
          attemptRef: ATTEMPT_ID,
          outcome: "succeeded" as const,
          money: { amountMinor: 2500, currency: "EUR" },
          providerOccurredAt,
          fingerprint: FINGERPRINT,
          capturedAmountBasis: "provider_capture_v1" as const,
          reusableMethod: {
            providerMethodRef: "pm_after_1",
            methodKind: "card" as const,
            status: "active" as const,
            providerCustomerRef: "cus_after_1",
            providerMandateRef: null,
            expiresAt: null,
            consentSnapshot: { source: "checkout" },
          },
          providerAuditPayload: { provider: "custom_psp", eventId: "evt_after_1", eventType: "payment.succeeded" },
        }),
      },
    };
  }

  function createWebhookExecutor(trace: string[], options: { replayed?: boolean; occurredAt?: string | null } = {}) {
    return {
      async query(text: string) {
        if (text.includes("commerce_payment_control_completed_capture_receipt")) {
          trace.push("sql:completed_capture_receipt");
          return { rows: [{ event_id: null }] };
        }
        if (text.includes("payment_provider_event_ingest")) {
          trace.push("sql:event_ingest");
          return {
            rows: [{
              response: {
                paymentEvent: {
                  id: EVENT_ID,
                  paymentIntentId: INTENT_ID,
                  paymentAttemptId: ATTEMPT_ID,
                  replayed: options.replayed ?? false,
                  occurredAt: options.occurredAt === undefined ? "2099-01-01T12:00:00.000Z" : options.occurredAt,
                },
              },
            }],
          };
        }
        if (text.includes("commerce_payment_control_apply_result") || text.includes("payment_provider_result_apply")) {
          trace.push("sql:apply_result");
          return {
            rows: [{
              response: {
                paymentResult: {
                  orderId: ORDER_ID,
                  paymentIntentId: INTENT_ID,
                  paymentAttemptId: ATTEMPT_ID,
                  paymentId: PAYMENT_ID,
                  status: "succeeded",
                  kind: "applied",
                  replayed: options.replayed ?? false,
                },
              },
            }],
          };
        }
        if (text.includes("payment_method_ref_upsert")) {
          trace.push("sql:payment_method_ref_upsert");
          return {
            rows: [{
              response: {
                paymentMethodRef: { id: METHOD_ID, replayed: options.replayed ?? false },
              },
            }],
          };
        }
        if (text.includes("payment_method_ref_read")) {
          trace.push("sql:payment_method_ref_read");
          return { rows: [{ response: null }] };
        }
        throw new Error(`unexpected webhook query: ${text}`);
      },
    };
  }

  const truth = {
    contractVersion: "payment.truth.v1" as const,
    provider: "custom_psp",
    providerReference: "test-ref",
    environment: "test" as const,
  };

  it("skips afterProcessed when providerOccurredAt is missing", async () => {
    const trace: string[] = [];
    const hookCalls: unknown[] = [];
    const rail = createPostgresProviderPaymentRail({
      executor: createWebhookExecutor(trace, { occurredAt: null }),
      adapter: buildWebhookAdapter(null),
      mode: "test",
      truth,
      resolveMethodOwner: async () => ({ clientId: CLIENT_ID, subscriptionId: SUBSCRIPTION_ID }),
      resolveSavedMethodOwner: async () => ({ clientId: CLIENT_ID, subscriptionId: SUBSCRIPTION_ID }),
      afterProcessed: async (ctx) => {
        trace.push("hook:afterProcessed");
        hookCalls.push(ctx);
      },
    });

    const response = await rail.ingress.receive({
      rawBody: new TextEncoder().encode("{}"),
      headers: {},
      receivedAt: "2099-01-01T12:00:05.000Z",
    });

    expect(response.status).toBe(200);
    expect(hookCalls).toHaveLength(0);
    expect(trace).not.toContain("hook:afterProcessed");
  });

  it("runs afterProcessed strictly after method-ref upsert and method delivery consumption with expected context on fresh and duplicate deliveries", async () => {
    for (const replayed of [false, true]) {
      const trace: string[] = [];
      const observed: Array<{ paymentIntentId: string | null; resultStatus: string | undefined; replayed: boolean; eventId: string }> = [];
      const rail = createPostgresProviderPaymentRail({
        executor: createWebhookExecutor(trace, { replayed }),
        adapter: buildWebhookAdapter("2099-01-01T12:00:00.000Z"),
        mode: "test",
        truth,
        resolveMethodOwner: async () => ({ clientId: CLIENT_ID, subscriptionId: SUBSCRIPTION_ID }),
        resolveSavedMethodOwner: async () => ({ clientId: CLIENT_ID, subscriptionId: SUBSCRIPTION_ID }),
        composeWebhook: (_event, control) => ({
          ...control,
          applyPaymentResult: async () => {
            trace.push("port:applyPaymentResult");
            return { replayed };
          },
        }),
        afterProcessed: async ({ event, paymentIntentId, resultStatus, replayed: isReplay }) => {
          trace.push("hook:afterProcessed");
          observed.push({ paymentIntentId, resultStatus, replayed: isReplay, eventId: event.providerEventId });
        },
      });

      const response = await rail.ingress.receive({
        rawBody: new TextEncoder().encode("{}"),
        headers: {},
        receivedAt: "2099-01-01T12:00:05.000Z",
      });

      expect(response.status).toBe(200);
      expect(observed).toEqual([{
        paymentIntentId: INTENT_ID,
        resultStatus: "succeeded",
        replayed,
        eventId: "evt_after_1",
      }]);
      const applyIdx = trace.indexOf("port:applyPaymentResult");
      const upsertIdx = trace.indexOf("sql:payment_method_ref_upsert");
      const deliveryReadIdx = trace.indexOf("sql:payment_method_ref_read");
      const hookIdx = trace.indexOf("hook:afterProcessed");
      expect(applyIdx).toBeGreaterThan(-1);
      expect(upsertIdx).toBeGreaterThan(applyIdx);
      expect(deliveryReadIdx).toBeGreaterThan(upsertIdx);
      expect(hookIdx).toBeGreaterThan(deliveryReadIdx);
    }
  });

  it("returns HTTP 503 (never 200 ACK) when afterProcessed throws so provider redelivery can self-heal", async () => {
    const trace: string[] = [];
    const rail = createPostgresProviderPaymentRail({
      executor: createWebhookExecutor(trace),
      adapter: buildWebhookAdapter("2099-01-01T12:00:00.000Z"),
      mode: "test",
      truth,
      resolveMethodOwner: async () => null,
      resolveSavedMethodOwner: async () => null,
      composeWebhook: (_event, control) => ({
        ...control,
        applyPaymentResult: async () => ({ replayed: false }),
      }),
      afterProcessed: async () => {
        throw new Error("downstream_activation_unavailable");
      },
    });

    const response = await rail.ingress.receive({
      rawBody: new TextEncoder().encode("{}"),
      headers: {},
      receivedAt: "2099-01-01T12:00:05.000Z",
    });

    expect(response.status).toBe(503);
    expect(response.status).not.toBe(200);
  });
});
