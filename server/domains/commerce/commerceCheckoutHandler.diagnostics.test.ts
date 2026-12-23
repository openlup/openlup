import { describe, expect, it, vi } from "vitest";
import { createCommerceCheckoutHandler } from "./commerceCheckoutHandler.js";
import {
  createPorts,
  createResponse,
  intent,
  request,
} from "./commerceCheckoutHandler.testFixtures.js";

describe("commerce checkout diagnostics", () => {
  it("includes sanitized provisioning diagnostics only for preview smoke", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = createResponse();
    const ports = createPorts();
    vi.mocked(ports.persistencePort.persistIntent).mockRejectedValue(
      new Error("duplicate client anna@example.com token=super-secret-value"),
    );

    try {
      await createCommerceCheckoutHandler(ports)(request("POST", { intent: intent() }), res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({
            details: expect.objectContaining({
              stage: "provision_identity",
              diagnostic: expect.stringContaining("[redacted-email]"),
            }),
          }),
        }),
      );
      const payload = vi.mocked(res.json).mock.calls[0]?.[0];
      expect(JSON.stringify(payload)).not.toContain("anna@example.com");
      expect(JSON.stringify(payload)).not.toContain("super-secret-value");
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("includes sanitized orchestration diagnostics only for preview smoke", async () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const res = createResponse();
    const ports = createPorts();
    vi.mocked(ports.runtimePort.startRuntime).mockRejectedValue(
      new Error("provider failed for anna@example.com token=secret-value"),
    );

    try {
      await createCommerceCheckoutHandler(ports)(request("POST", { intent: intent() }), res);

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          ok: false,
          error: expect.objectContaining({
            details: expect.objectContaining({
              stage: "orchestrate_order",
              diagnosticReason: expect.stringContaining("[redacted-email]"),
            }),
          }),
        }),
      );
      const payload = vi.mocked(res.json).mock.calls.at(-1)?.[0];
      expect(JSON.stringify(payload)).not.toContain("anna@example.com");
      expect(JSON.stringify(payload)).not.toContain("secret-value");
    } finally {
      errorSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });
});

describe("commerce checkout payer address", () => {
  it.each([
    ["the declared trusted hop", "2", undefined, "203.0.113.7"],
    ["the connection address when no hop is declared", "", "192.0.2.4", "192.0.2.4"],
    ["no address when no source is known", "", undefined, null],
  ])("sends the provider %s", async (_label, hops, peer, payerIp) => {
    vi.stubEnv("CUSTOMER_DIAGNOSTIC_TRUSTED_PROXY_HOPS", hops);
    const ports = createPorts();

    try {
      await createCommerceCheckoutHandler(ports)(
        Object.assign(request(
          "POST",
          {
            intent: { ...intent(), paymentMethodIntent: { method: "blik", saveForSubscription: false } },
            paymentProvider: "tpay",
            paymentExecution: { provider: "tpay", flow: "blik_one_time", blikToken: "123456" },
          },
          { "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
        ), { socket: { remoteAddress: peer } }),
        createResponse(),
      );

      expect(vi.mocked(ports.runtimePort.startRuntime)).toHaveBeenCalledWith(
        expect.objectContaining({ providerPayer: expect.objectContaining({ ip: payerIp }) }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
