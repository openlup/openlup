// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createReferenceSubscription, loadReferenceItems } from "./subscriptionApi";

function response(data: unknown) { return new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { "content-type": "application/json" } }); }

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear(); window.history.replaceState({}, "", "/"); });

describe("subscription reference API", () => {
  it("reads the declared sellable item and posts only the strict neutral subscription command", async () => {
    const catalog = {
      contractVersion: "catalog.sellable.v1",
      profile: { id: "local", brand: "Reference", country: "PL", currency: "USD", locale: "en", timezone: "UTC" },
      items: [{ sku: "NORTHSTAR:REFILL-001", title: "Refill", unitPrice: { amountMinor: 1490, currency: "USD" }, permittedPurchaseModes: ["subscription"] }],
    };
    const checkout = { version: "commerce.reference_checkout.v1", orderId: crypto.randomUUID(), clientId: crypto.randomUUID(), paymentIntentId: crypto.randomUUID(), paymentAttemptId: crypto.randomUUID(), paymentStatus: "succeeded", paymentAttemptStatus: "succeeded", replayed: false, total: { amountMinor: 1490, currency: "USD" } };
    const fetcher = vi.fn().mockResolvedValueOnce(response(catalog)).mockImplementation(async () => response(checkout));
    vi.stubGlobal("fetch", fetcher);
    expect((await loadReferenceItems()).items[0]?.sku).toBe("NORTHSTAR:REFILL-001");
    const request = { command: {
      version: "commerce.checkout_command.v1" as const,
      idempotencyKey: "reference:fixed-key-123",
      mode: "subscription" as const,
      lines: [{ sku: "NORTHSTAR:REFILL-001", quantity: 1 }],
      customer: { firstName: "A", lastName: "Buyer", email: "a@example.com", phone: "123456789" },
      shippingAddress: { street: "Example 1", postalCode: "00-001", city: "Warsaw", country: "PL" },
      currency: "USD", cadenceDays: 28,
    } };
    expect(() => createReferenceSubscription({
      command: { ...request.command, lines: [{ sku: "invalid/sku", quantity: 1 }] },
    })).toThrow();
    expect((await createReferenceSubscription(request)).paymentStatus).toBe("succeeded");
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(["/api/bff/catalog/items", "/api/bff/commerce/checkouts"]);
    expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toEqual(request);
    expect(fetcher.mock.calls[1]?.[1]?.headers.get("content-type")).toBe("application/json");
    expect(fetcher.mock.calls[1]?.[1]?.headers.has("authorization")).toBe(false);
    await createReferenceSubscription(request, "synthetic-session");
    expect(fetcher.mock.calls[2]?.[1]?.headers.get("authorization")).toBe("Bearer synthetic-session");
    expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual(request);

    for (const invalid of [{ sku: "invalid/sku" }, { internalCost: 42 }]) {
      fetcher.mockResolvedValueOnce(response({ ...catalog, items: [{ ...catalog.items[0], ...invalid }] }));
      await expect(loadReferenceItems()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    }
  });

});
