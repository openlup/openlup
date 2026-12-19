import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { createAuthSendEmailHookCandidate } from "../../src/communications/authSendEmailHook.js";
import { createAuthEmailTransport, createGuardedEmailTransport } from "../../src/communications/emailEgress.js";
import { createInMemoryEmailTransport } from "../../src/communications/emailTransport.js";
import type { HttpRequest, HttpResponse } from "../../src/http/types.js";

afterEach(() => vi.restoreAllMocks());
it.each(["raw", "blocked", "capture", "disabled", "unsupported version"])("signed Auth hook keeps render/control/send/persistence order: %s", async (scenario) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const effects: string[] = [];
  const capture = createInMemoryEmailTransport();
  const send = vi.fn(async () => { effects.push("network"); throw new Error("must not send"); });
  const transport = scenario === "raw" ? { providerKind: "in-memory", send } : scenario === "blocked"
    ? createAuthEmailTransport(createGuardedEmailTransport({ providerKind: "synthetic", policy: () => {
      effects.push("policy"); return { mode: "blocked", reason: "test_block" };
    }, send })) : createAuthEmailTransport(capture);
  const recordSend = vi.fn(async () => { effects.push("persist"); });
  const handler = createAuthSendEmailHookCandidate({
    transport, hookSecret: "synthetic-auth-secret", authServiceUrl: "https://identity.example.invalid",
    defaultOrigin: "https://portal.example.invalid", fromEmail: "sender@example.invalid",
    defaultSandboxRecipient: "capture@example.invalid", productionEmailHosts: [], env: {},
    now: () => 1_930_000_010_000, emailBrandForOrigin: () => ({} as never),
    content: { buildAuthEmailContent: () => { effects.push("content"); return { locale: "en", subject: "Auth notice", preheader: "Notice", blocks: [] }; } },
    persistence: { isTemplateEnabled: async () => { effects.push("control"); return scenario !== "disabled"; }, recordSend },
  }, { renderEmail: () => { effects.push("render"); return { subject: "Auth notice", html: "<p>Notice</p>", text: "Notice" }; },
    readObservedEnvironment: () => "production", readHiddenPreviewEnabled: () => false });
  const raw = JSON.stringify({ user: { email: "reader@example.invalid" }, email_data: { email_action_type: "magiclink", token_hash: "synthetic-hash", redirect_to: "https://portal.example.invalid/account" } });
  const signature = createHmac("sha256", "synthetic-auth-secret").update(`auth-event.1930000010.${raw}`).digest("base64");
  const member = scenario === "unsupported version" ? `v2,${signature}` : signature;
  const request = { method: "POST", headers: { "webhook-id": "auth-event", "webhook-timestamp": "1930000010", "webhook-signature": member },
    async *[Symbol.asyncIterator]() { yield Buffer.from(raw); } } as unknown as HttpRequest;
  const response = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
  await handler(request, response as unknown as HttpResponse);
  if (scenario === "unsupported version") {
    expect(response.status.mock.calls).toEqual([[401]]);
    expect(effects).toEqual([]);
    expect(capture.sent).toHaveLength(0);
    expect(recordSend).not.toHaveBeenCalled();
    return;
  }
  expect(effects).toEqual(["content", "render", "control", ...(scenario === "blocked" ? ["policy"] : []), "persist"]);
  expect(send).not.toHaveBeenCalled();
  expect(capture.sent).toHaveLength(scenario === "capture" ? 1 : 0);
  expect(recordSend).toHaveBeenCalledWith(expect.objectContaining({ outcome: expect.objectContaining({
    ok: scenario === "capture" || scenario === "disabled",
    messageId: scenario === "capture" ? "in-memory-1" : null,
    skipReason: scenario === "disabled" ? "admin_disabled" : null,
  }) }));
  expect(response.setHeader).not.toHaveBeenCalledWith("Access-Control-Allow-Origin", "*");
});

it("refuses redirect_to origin mismatch, non-loopback http, and malformed paths", async () => {
  const send = vi.fn();
  for (const [defaultOrigin, redirectTo] of [
    ["https://portal.example.invalid", "https://evil.example.invalid/account"],
    ["http://portal.example.invalid", "http://portal.example.invalid/account"],
    ["https://portal.example.invalid", "https://portal.example.invalid//evil.example"],
    ["https://portal.example.invalid", "https://user:pass@portal.example.invalid/account"],
  ]) {
    const handler = createAuthSendEmailHookCandidate({
      transport: createAuthEmailTransport({ providerKind: "in-memory", send }),
      hookSecret: "synthetic-auth-secret", authServiceUrl: "https://identity.example.invalid",
      defaultOrigin, fromEmail: "sender@example.invalid", defaultSandboxRecipient: "capture@example.invalid",
      productionEmailHosts: [], env: {}, now: () => 1_930_000_010_000, emailBrandForOrigin: () => ({} as never),
      content: { buildAuthEmailContent: () => ({ locale: "en", subject: "s", preheader: "p", blocks: [] }) },
      persistence: { isTemplateEnabled: async () => true, recordSend: async () => {} },
    }, { renderEmail: () => ({ subject: "s", html: "<p>s</p>", text: "s" }), readObservedEnvironment: () => "production", readHiddenPreviewEnabled: () => false });
    const raw = JSON.stringify({ user: { email: "reader@example.invalid" }, email_data: { email_action_type: "magiclink", token_hash: "synthetic-hash", redirect_to: redirectTo } });
    const sig = createHmac("sha256", "synthetic-auth-secret").update(`auth-event.1930000010.${raw}`).digest("base64");
    const req = { method: "POST", headers: { "webhook-id": "auth-event", "webhook-timestamp": "1930000010", "webhook-signature": sig },
      async *[Symbol.asyncIterator]() { yield Buffer.from(raw); } } as unknown as HttpRequest;
    const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    await handler(req, res as unknown as HttpResponse);
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ error: { http_code: 500, message: "Email origin policy failed: invalid_email_origin" } });
  }
  expect(send).not.toHaveBeenCalled();
});
