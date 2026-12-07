import { describe, expect, it } from "vitest";
import { createPaymentProviderRegistry } from "@openlup/platform/payments";
import { createFixturePayAdapter } from "../server/index.js";

describe("payments/fixture-pay mount proof", () => {
  it("mounts into PaymentProviderRegistry and rejects tampered signatures", async () => {
    const adapter = createFixturePayAdapter({
      client: {
        async createSession() {
          return { sessionId: "sess_mount_1", sessionData: "mount_data" };
        },
      },
      webhookSecretHex: "aabbccdd".repeat(8),
      supportedCurrencies: ["USD"],
    });
    const registry = createPaymentProviderRegistry([adapter]);
    expect(registry.kinds()).toEqual(["fixture_pay"]);

    const tampered = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(
        JSON.stringify({
          eventId: "evt_1",
          intentRef: "intent_1",
          attemptRef: "attempt_1",
          amountMinor: 2500,
          currency: "USD",
          occurredAt: "2030-06-15T12:00:00.000Z",
          signature: "bad-sig",
        }),
      ),
      headers: { "content-type": "application/json" },
      receivedAt: "2030-06-15T12:00:01.000Z",
    });
    expect(tampered).toEqual({ kind: "refusal", reason: "signature" });
  });
});
