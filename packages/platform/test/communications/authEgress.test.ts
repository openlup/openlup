import { createHmac } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAuthSendEmailHookCandidate } from "../../src/communications/authSendEmailHook.js";
import { createAuthEmailTransport, createGuardedEmailTransport } from "../../src/communications/emailEgress.js";
import { createInMemoryEmailTransport } from "../../src/communications/emailTransport.js";
import { createCustomerMagicLinkHandler } from "../../src/identity/customerMagicLinkHandler.js";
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

function returnToHookFixture() {
  const capture = createInMemoryEmailTransport();
  const send = vi.spyOn(capture, "send");
  const actionLinks: string[] = [];
  const handler = createAuthSendEmailHookCandidate({
    transport: createAuthEmailTransport(capture),
    hookSecret: "synthetic-auth-secret", authServiceUrl: "https://identity.example.invalid",
    defaultOrigin: "https://portal.example.invalid", fromEmail: "sender@example.invalid", defaultSandboxRecipient: "capture@example.invalid",
    productionEmailHosts: [], env: {}, now: () => 1_930_000_010_000, emailBrandForOrigin: () => ({} as never),
    content: { buildAuthEmailContent: (input) => { actionLinks.push(input.actionLink); return { locale: "en", subject: "s", preheader: "p", blocks: [] }; } },
    persistence: { isTemplateEnabled: async () => true, recordSend: async () => {} },
  }, { renderEmail: () => ({ subject: "s", html: "<p>s</p>", text: "s" }), readObservedEnvironment: () => "production", readHiddenPreviewEnabled: () => false });
  async function deliver(redirectTo: string) {
    const raw = JSON.stringify({ user: { email: "reader@example.invalid" }, email_data: { email_action_type: "magiclink", token_hash: "synthetic-hash", redirect_to: redirectTo } });
    const sig = createHmac("sha256", "synthetic-auth-secret").update(`auth-event.1930000010.${raw}`).digest("base64");
    const req = { method: "POST", headers: { "webhook-id": "auth-event", "webhook-timestamp": "1930000010", "webhook-signature": sig },
      async *[Symbol.asyncIterator]() { yield Buffer.from(raw); } } as unknown as HttpRequest;
    const res = { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    await handler(req, res as unknown as HttpResponse);
    return res;
  }
  const deliveredRedirect = () => new URL(new URL(actionLinks.at(-1)!).searchParams.get("redirect_to")!);
  return { deliver, deliveredRedirect, send };
}

it("accepts a callback whose returnTo query value carries encoded separators and preserves it", async () => {
  const fixture = returnToHookFixture();
  const callback = new URL("/konto/auth/callback", "https://portal.example.invalid");
  callback.searchParams.set("returnTo", "/konto/zamowienia?x=1");
  const res = await fixture.deliver(callback.toString());
  expect(res.status).not.toHaveBeenCalledWith(500);
  expect(fixture.send).toHaveBeenCalledTimes(1);
  const delivered = fixture.deliveredRedirect();
  expect(delivered.origin).toBe("https://portal.example.invalid");
  expect(delivered.pathname).toBe("/konto/auth/callback");
  expect(delivered.searchParams.get("returnTo")).toBe("/konto/zamowienia?x=1");
});

it.each([
  "//evil.example", "/\\evil.example", "%2F%2Fevil.example", "/%2F%2Fevil.example", "/%252F%252Fevil.example",
  "https://evil.example/konto", "https://user:pass@portal.example.invalid/konto", "/konto\nx", "/konto\u0000x", "konto",
  "/a?returnTo=//evil.example", "/a?x=1&returnTo=/konto",
])("refuses a callback whose decoded returnTo %j is not a same-origin path", async (returnTo) => {
  const fixture = returnToHookFixture();
  const callback = new URL("/konto/auth/callback", "https://portal.example.invalid");
  callback.searchParams.set("returnTo", returnTo);
  const res = await fixture.deliver(callback.toString());
  expect(res.json).toHaveBeenCalledWith({ error: { http_code: 500, message: "Email origin policy failed: invalid_email_origin" } });
  expect(fixture.send).not.toHaveBeenCalled();
});

it("refuses a callback path with encoded separators and a duplicated returnTo", async () => {
  for (const redirectTo of [
    "https://portal.example.invalid/%2F%2Fevil.example/callback?returnTo=%2Fkonto",
    "https://portal.example.invalid/konto/auth/callback?returnTo=%2Fkonto&returnTo=%2F%2Fevil.example",
  ]) {
    const fixture = returnToHookFixture();
    const res = await fixture.deliver(redirectTo);
    expect(res.json).toHaveBeenCalledWith({ error: { http_code: 500, message: "Email origin policy failed: invalid_email_origin" } });
    expect(fixture.send).not.toHaveBeenCalled();
  }
});

it("accepts the callback produced by the customer magic-link handler for a returnTo", async () => {
  const signInWithOtp = vi.fn(async (_input: { email: string; options: { emailRedirectTo: string } }) => ({ error: null }));
  const magicLink = createCustomerMagicLinkHandler({
    enabled: () => true, env: {},
    requestSchema: z.object({ email: z.string(), locale: z.enum(["pl", "en"]).default("pl"), returnTo: z.string().optional() }),
    responseSchema: z.object({ accepted: z.literal(true) }),
    readEnvironment: () => ({ url: "https://auth.example.invalid", anonKey: "synthetic", serviceRoleKey: "synthetic" }),
    createCustomerClient: () => ({ auth: { signInWithOtp } }), createCustomerServiceClient: () => ({}),
    checkAttempt: async () => ({ allowed: true }), extractClientIp: () => "192.0.2.1", padResponseTime: async () => {},
    redirectOrigins: ["https://portal.example.invalid"], callbackPath: () => "/konto/auth/callback", resolveSession: vi.fn(),
  });
  const mlRes = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  await magicLink({ method: "POST", headers: {}, query: {}, body: { email: "reader@example.invalid", returnTo: "/konto/zamowienia?x=1" } } as unknown as HttpRequest, mlRes as unknown as HttpResponse);
  const emailRedirectTo = signInWithOtp.mock.calls[0]![0].options.emailRedirectTo;
  const fixture = returnToHookFixture();
  await fixture.deliver(emailRedirectTo);
  expect(fixture.send).toHaveBeenCalledTimes(1);
  expect(fixture.deliveredRedirect().searchParams.get("returnTo")).toBe("/konto/zamowienia?x=1");
});
