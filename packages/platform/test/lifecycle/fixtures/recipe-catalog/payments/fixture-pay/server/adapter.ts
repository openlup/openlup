import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type {
  PaymentAdapter,
  PaymentAdapterCapabilities,
  PaymentAttemptPort,
  PaymentReadbackPort,
  PaymentVerifyNormalizePort,
  TransientSecret,
} from "@openlup/platform/payments/contracts";
import type { FixturePayAdapterConfig } from "./client-contract.js";

export const FIXTURE_PAY_PROVIDER_KIND = "fixture_pay" as const;

export function computeFixturePayWebhookHmac(payload: string, secretHex: string): string {
  return createHmac("sha256", Buffer.from(secretHex, "hex")).update(payload, "utf8").digest("base64");
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function createFixturePayAdapter(config: FixturePayAdapterConfig): PaymentAdapter {
  const supportedCurrencies = config.supportedCurrencies.map((c) => c.toUpperCase());

  const capabilities: PaymentAdapterCapabilities = {
    providerKind: FIXTURE_PAY_PROVIDER_KIND,
    captureFlows: [
      {
        kind: "dropin_session",
        handoff: "client-confirmed",
        methodFamilies: ["card"],
      },
    ],
    requiresStoredMandateEvidence: false,
    unattendedChargeFlow: "off_session_payment",
    payerContext: {
      requiresPayerBlock: false,
      customerRefFallsBackToContactEmail: false,
    },
    methodHealth: {
      requiresCustomerRef: true,
      requiredMethodKind: null,
      requiresPayerContact: false,
    },
    terminalOutcomeReporting: {
      kind: "status_field",
      silenceBecomesSuspectAfterMinutes: 360,
    },
    mandateUpsertIsSubscriptionScoped: false,
    assessMandate: () => ({ chargeable: true }),
    supportedCurrencies,
    unattended: "supported",
    readback: "unsupported",
    close: "unsupported",
    exactAbsence: "unsupported",
    refundObservation: "unsupported",
    refundCreate: "unsupported",
    authorizationCaptureSplit: "unsupported",
  };

  const attemptPort: PaymentAttemptPort = {
    validateInput(input) {
      if (!supportedCurrencies.includes(input.money.currency.toUpperCase())) {
        throw new Error(`Unsupported currency: ${input.money.currency}`);
      }
    },
    async execute(input) {
      const session = await config.client.createSession({
        reference: input.intentRef,
        amountMinor: input.money.amountMinor,
        currency: input.money.currency,
      });
      return {
        outcome: {
          kind: "attempt",
          status: "requires_action",
        },
        handoff: {
          kind: "client-confirmed",
          payload: session.sessionData as TransientSecret,
        },
        dispatch: {
          kind: "dispatched",
          providerPaymentRef: session.sessionId,
        },
        diagnostics: {
          sessionId: session.sessionId,
        },
      };
    },
  };

  const readbackPort: PaymentReadbackPort = {
    async readPayment(input) {
      return {
        kind: "unsupported",
        identity: input.identity,
        expectedMoney: input.expectedMoney,
        purpose: input.purpose,
      };
    },
  };

  const verifyPort: PaymentVerifyNormalizePort = {
    async verifyAndNormalize(input) {
      const rawText = new TextDecoder().decode(input.rawBody);
      let parsed: {
        readonly eventId?: string;
        readonly intentRef?: string;
        readonly attemptRef?: string;
        readonly amountMinor?: number;
        readonly currency?: string;
        readonly occurredAt?: string;
        readonly signature?: string;
      };
      try {
        parsed = JSON.parse(rawText) as typeof parsed;
      } catch {
        return { kind: "refusal", reason: "malformed" };
      }
      if (
        typeof parsed.eventId !== "string" ||
        typeof parsed.intentRef !== "string" ||
        typeof parsed.attemptRef !== "string" ||
        typeof parsed.amountMinor !== "number" ||
        typeof parsed.currency !== "string" ||
        typeof parsed.occurredAt !== "string" ||
        typeof parsed.signature !== "string"
      ) {
        return { kind: "refusal", reason: "malformed" };
      }
      const canonical = `${parsed.eventId}:${parsed.intentRef}:${parsed.attemptRef}:${parsed.amountMinor}:${parsed.currency}`;
      const expected = computeFixturePayWebhookHmac(canonical, config.webhookSecretHex);
      const actualBuf = Buffer.from(parsed.signature, "utf8");
      const expectedBuf = Buffer.from(expected, "utf8");
      if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
        return { kind: "refusal", reason: "signature" };
      }
      return {
        kind: "money",
        provider: FIXTURE_PAY_PROVIDER_KIND,
        providerEventId: parsed.eventId,
        providerPaymentRef: parsed.eventId,
        intentRef: parsed.intentRef,
        attemptRef: parsed.attemptRef,
        outcome: "succeeded",
        money: { amountMinor: parsed.amountMinor, currency: parsed.currency },
        fingerprint: sha256Hex(`${FIXTURE_PAY_PROVIDER_KIND}:${parsed.eventId}`),
        providerOccurredAt: parsed.occurredAt,
      };
    },
  };

  return { capabilities, attemptPort, readbackPort, verifyPort };
}
