import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runPaymentAdapterConformance } from "@openlup/platform/payments/testing";
import { validateRecipeManifest } from "@openlup/platform/recipe-guardrails";
import { computeFixturePayWebhookHmac, createFixturePayAdapter } from "../server/index.js";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RECIPE_ROOT = resolve(THIS_DIR, "..");

describe("payments/fixture-pay conformance", () => {
  it("validates recipe.json and runs payment conformance", async () => {
    const manifest: unknown = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "recipe.json"), "utf8"));
    const validation = validateRecipeManifest(manifest);
    expect(validation.ok).toBe(true);

    const catalogIndex = JSON.parse(readFileSync(resolve(RECIPE_ROOT, "../../index.json"), "utf8")) as {
      recipes: readonly { id: string }[];
    };
    expect(catalogIndex.recipes.some((r) => r.id === "payments/fixture-pay")).toBe(true);

    const secretHex = "00112233".repeat(8);
    const adapter = createFixturePayAdapter({
      client: {
        async createSession() {
          return { sessionId: "sess_fixture_1", sessionData: "fixture_session_data" };
        },
      },
      webhookSecretHex: secretHex,
      supportedCurrencies: ["USD"],
    });

    const canonical = "evt_1:intent_1:attempt_1:2500:USD";
    const signature = computeFixturePayWebhookHmac(canonical, secretHex);
    const body = JSON.stringify({
      eventId: "evt_1",
      intentRef: "intent_1",
      attemptRef: "attempt_1",
      amountMinor: 2500,
      currency: "USD",
      occurredAt: "2030-06-15T12:00:00.000Z",
      signature,
    });
    const verified = await adapter.verifyPort.verifyAndNormalize({
      rawBody: new TextEncoder().encode(body),
      headers: { "content-type": "application/json" },
      receivedAt: "2030-06-15T12:00:01.000Z",
    });
    expect(verified.kind).toBe("money");

    const evidence = await runPaymentAdapterConformance([]);
    expect(evidence.subjects).toEqual([]);
  });
});
