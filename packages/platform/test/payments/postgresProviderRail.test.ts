import { describe, expect, it } from "vitest";
import { createPostgresProviderPaymentRail } from "../../src/payments/postgresProviderRail.js";
import type { PaymentAdapter, TransientSecret } from "../../src/payments/contracts/index.js";

const INTENT_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
const TRANSIENT_HANDOFF = "fixture-transient-handoff-value" as TransientSecret;

function createRecordingExecutor() {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const executor = {
    async query(text: string, values: unknown[] = []) {
      calls.push({ text, values });
      if (text.includes("payment_provider_attempt_prepare")) {
        return {
          rows: [{
            response: {
              paymentAttempt: {
                id: ATTEMPT_ID,
                status: "created",
                replayed: false,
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
});

describe("createPostgresProviderPaymentRail afterProcessed webhook hook", () => {
  const EVENT_ID = "33333333-3333-4333-8333-333333333333";
  const ORDER_ID = "44444444-4444-4444-8444-444444444444";
  const PAYMENT_ID = "55555555-5555-4555-8555-555555555555";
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
        if (text.includes("payment_methods")) {
          trace.push("sql:method_delivery_read");
          return { rows: [] };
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
      resolveMethodOwner: async () => null,
      resolveSavedMethodOwner: async () => null,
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

  it("runs afterProcessed strictly after method delivery consumption with expected context on fresh and duplicate deliveries", async () => {
    for (const replayed of [false, true]) {
      const trace: string[] = [];
      const observed: Array<{ paymentIntentId: string | null; resultStatus: string | undefined; replayed: boolean; eventId: string }> = [];
      const rail = createPostgresProviderPaymentRail({
        executor: createWebhookExecutor(trace, { replayed }),
        adapter: buildWebhookAdapter("2099-01-01T12:00:00.000Z"),
        mode: "test",
        truth,
        resolveMethodOwner: async () => null,
        resolveSavedMethodOwner: async () => null,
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
      const hookIdx = trace.indexOf("hook:afterProcessed");
      expect(applyIdx).toBeGreaterThan(-1);
      expect(hookIdx).toBeGreaterThan(applyIdx);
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
