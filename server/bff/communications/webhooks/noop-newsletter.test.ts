import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import type { VercelRequest, VercelResponse } from "../../../_lib/types/vercel.js";

const unitComposition = vi.hoisted(() => ({ enabled: true }));
vi.mock("#deployment-route-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("#deployment-route-policy")>();
  return {
    ...actual,
    enforceDeploymentRoutePolicy: (...args: Parameters<typeof actual.enforceDeploymentRoutePolicy>) =>
      unitComposition.enabled || actual.enforceDeploymentRoutePolicy(...args),
  };
});

const { mockCreateClient, mockCreateSupabasePort, port } = vi.hoisted(() => {
  const port = {
    recordProviderEvent: vi.fn(),
    recordPermission: vi.fn(),
    markProviderEvent: vi.fn(),
  };
  return {
    port,
    mockCreateClient: vi.fn(() => ({ rpc: vi.fn() })),
    mockCreateSupabasePort: vi.fn(() => port),
  };
});

vi.mock("@supabase/supabase-js", () => ({
  createClient: mockCreateClient,
}));

vi.mock("../../../adapters/supabase/communications/newsletterWebhookPort.js", () => ({
  createSupabaseNewsletterWebhookPort: mockCreateSupabasePort,
}));

const ENV_KEYS = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "COMMUNICATION_NEWSLETTER_WEBHOOKS_ENABLED",
  "COMMUNICATION_NOOP_NEWSLETTER_WEBHOOK_SECRET",
] as const;

type EnvKey = typeof ENV_KEYS[number];

describe("POST /api/bff/communications/webhooks/noop-newsletter", () => {
  const originalEnv = new Map<EnvKey, string | undefined>();

  beforeEach(() => {
    vi.resetModules();
    mockCreateClient.mockClear();
    mockCreateSupabasePort.mockClear();
    port.recordProviderEvent.mockReset();
    port.recordPermission.mockReset();
    port.markProviderEvent.mockReset();
    port.recordProviderEvent.mockResolvedValue({
      providerEventId: "provider-row-1",
      contactId: "contact-1",
      inserted: true,
    });
    port.recordPermission.mockResolvedValue(undefined);
    port.markProviderEvent.mockResolvedValue(undefined);
    for (const key of ENV_KEYS) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    originalEnv.clear();
  });

  it("rejects invalid signatures before creating a service-role client", async () => {
    setEnv();
    const { default: handler, config } = await import("./noop-newsletter.js");
    const res = createResponse();

    await handler(request(JSON.stringify(validPayload()), { signature: "bad" }), res);

    expect(config).toEqual({ api: { bodyParser: false } });
    expect(mockCreateClient).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
  });

  it("processes valid signed provider events through the shared webhook core", async () => {
    setEnv();
    const { default: handler } = await import("./noop-newsletter.js");
    const res = createResponse();

    await handler(request(JSON.stringify(validPayload())), res);

    expect(mockCreateClient).toHaveBeenCalledWith(
      "https://example.supabase.co",
      "service-role-key",
      expect.any(Object),
    );
    expect(port.recordProviderEvent).toHaveBeenCalledWith(expect.objectContaining({
      providerKind: "noop_newsletter",
      providerEventId: "evt_1",
      eventType: "unsubscribe",
      processingStatus: "received",
    }));
    expect(port.recordPermission).toHaveBeenCalledWith(expect.objectContaining({
      purpose: "marketing_newsletter",
      state: "suppressed",
    }));
    expect(res.status).toHaveBeenCalledWith(200);
  });
  it("public default refuses before privileged consent or event work", async () => {
    unitComposition.enabled = false;
    setEnv();
    try {
      const { default: handler } = await import("./noop-newsletter.js");
      const res = createResponse();
      await handler(request(JSON.stringify(validPayload())), res);
      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        ok: false, error: expect.objectContaining({ details: expect.objectContaining({ reason: "adopter_policy_required" }) }),
      }));
      for (const effect of [mockCreateClient, mockCreateSupabasePort, port.recordProviderEvent, port.recordPermission]) expect(effect).not.toHaveBeenCalled();
    } finally {
      unitComposition.enabled = true;
    }
  });

  it("returns 413 PAYLOAD_TOO_LARGE when the body exceeds the webhook size cap", async () => {
    setEnv();
    const { default: handler } = await import("./noop-newsletter.js");
    const res = createResponse();

    await handler(request("x".repeat(1_048_577)), res);

    expect(mockCreateClient).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(413);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      ok: false,
      error: expect.objectContaining({
        code: "BAD_REQUEST",
        details: { code: "PAYLOAD_TOO_LARGE" },
      }),
    }));
  });

  it("refuses missing or stale x-openlup-timestamp headers", async () => {
    setEnv();
    const { default: handler } = await import("./noop-newsletter.js");
    const now = Math.floor(Date.now() / 1000);
    for (const timestamp of [undefined, String(now - 301), String(now + 301)]) {
      const res = createResponse();
      await handler(request(JSON.stringify(validPayload()), { timestamp }), res);
      expect(res.status).toHaveBeenCalledWith(400);
    }
    expect(mockCreateClient).not.toHaveBeenCalled();
  });

});

function setEnv() {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  process.env.COMMUNICATION_NEWSLETTER_WEBHOOKS_ENABLED = "true";
  process.env.COMMUNICATION_NOOP_NEWSLETTER_WEBHOOK_SECRET = "webhook-secret";
}

function validPayload() {
  return {
    id: "evt_1",
    type: "unsubscribe",
    email: "ala@example.com",
    remoteProfileId: "remote-1",
    remoteListId: "list-1",
    purpose: "marketing_newsletter",
    occurredAt: "2026-06-14T10:00:00+00:00",
  };
}

function request(rawBody: string, overrides: { signature?: string; timestamp?: string } = {}): VercelRequest {
  const ts = "timestamp" in overrides ? overrides.timestamp : String(Math.floor(Date.now() / 1000));
  return {
    method: "POST",
    headers: {
      "x-openlup-signature": overrides.signature ?? signature(rawBody),
      ...(ts !== undefined ? { "x-openlup-timestamp": ts } : {}),
    },
    body: rawBody,
  } as unknown as VercelRequest;
}

function signature(rawBody: string): string {
  return createHmac("sha256", "webhook-secret").update(rawBody).digest("hex");
}

function createResponse(): VercelResponse {
  const res = {
    setHeader: vi.fn(),
    status: vi.fn(),
    json: vi.fn(),
  } as unknown as VercelResponse;
  vi.mocked(res.status).mockReturnValue(res);
  vi.mocked(res.json).mockReturnValue(res);
  return res;
}
