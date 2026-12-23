import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { createGuardedEmailTransport, type EmailEgressContext } from "@openlup/platform/communications";
import { createTestEmailSender } from "@openlup/platform/communications/resend";

const approved = "tester@example.test";
const key = ["re", "synthetic", "key"].join("_");
const settings = { OPENLUP_EMAIL_MODE: "test", OPENLUP_EMAIL_FROM: "store@example.test", OPENLUP_EMAIL_TEST_RECIPIENT: approved, OPENLUP_EMAIL_API_KEY: ["re", "configured", "elsewhere"].join("_") };
const message = { from: "store@example.test", to: approved, subject: "Order received", html: "<p>Thanks</p>", text: "Thanks", idempotencyKey: "store-email:1" };
const decision: EmailEgressContext = { mode: "sandbox_direct", environmentTag: "non_production", intendedRecipient: approved,
  recipient: approved, credential: key, reason: "store_test_recipient" };
const accepted = () => vi.fn<typeof fetch>(async () => Response.json({ id: "msg_1" }));
const refusal = (change: Record<string, string | undefined>) => {
  try { createTestEmailSender({ settings: { ...settings, ...change } }); } catch (error) { return error as Error & Record<string, unknown>; }
  throw new Error("expected a refusal");
};

describe("the ready test sender", () => {
  it("sends the approved message once with the host's credential and message key", async () => {
    const request = accepted();
    const sender = createTestEmailSender({ settings, fetch: request });
    expect(request).not.toHaveBeenCalled();
    const result = await sender.sendTest(message, decision);
    expect(result.outcome).toMatchObject({ ok: true, httpStatus: 200, egressMode: "sandbox_direct" });
    expect(request).toHaveBeenCalledOnce();
    const [, init] = request.mock.calls[0]!;
    expect(new Headers(init!.headers).get("authorization")).toBe(`Bearer ${key}`);
    expect(new Headers(init!.headers).get("idempotency-key")).toBe(message.idempotencyKey);
    expect(JSON.parse(String(init!.body))).toMatchObject({ to: [approved], from: message.from, tags: [{ name: "openlup_environment", value: "non_production" }] });
  });

  it.each([
    ["another message address", { to: "buyer@example.test" }, {}],
    ["another recipient", {}, { recipient: "buyer@example.test" }],
    ["another intended recipient", {}, { intendedRecipient: "buyer@example.test" }],
    ["every address changed together", { to: "buyer@example.test" }, { recipient: "buyer@example.test", intendedRecipient: "buyer@example.test" }],
    ["a production decision", {}, { mode: "production", environmentTag: "production" }],
    ["a sink decision", {}, { mode: "sandbox_sink" }],
    ["a production tag", {}, { environmentTag: "production" }],
    ["a decision without a reason", {}, { reason: undefined }],
    ["a decision without a credential", {}, { credential: undefined }],
    ["no decision", {}, null],
    ["two addresses in one", { to: `${approved},buyer@example.test` }, {}],
  ] as const)("makes no request for %s", async (_name, changedMessage, changedDecision) => {
    const request = accepted();
    const result = await createTestEmailSender({ settings, fetch: request })
      .sendTest({ ...message, ...changedMessage }, (changedDecision && { ...decision, ...changedDecision }) as EmailEgressContext);
    expect(result.outcome.ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([["missing", null], ["with an empty attachment", { ...message, attachments: [null] }], ["with attachments that are no list", { ...message, attachments: {} }],
  ])("refuses a message %s", async (_name, unreadable) => {
    const request = accepted();
    expect((await createTestEmailSender({ settings, fetch: request }).sendTest(unreadable as never, decision)).outcome.ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it("sends the request key of a message that computes it", async () => {
    const request = accepted();
    class Keyed { from = message.from; to = message.to; subject = message.subject; html = message.html; get idempotencyKey() { return "computed-key"; } }
    expect((await createTestEmailSender({ settings, fetch: request }).sendTest(new Keyed(), decision)).outcome.ok).toBe(true);
    expect(new Headers(request.mock.calls[0]![1]!.headers).get("idempotency-key")).toBe("computed-key");
  });

  it("sends what it checked when the caller changes both objects before the request", async () => {
    const request = accepted();
    const own = { ...message, attachments: [{ filename: "a.txt", content: "b25l" }] }, choice = { ...decision };
    const pending = createTestEmailSender({ settings, fetch: request }).sendTest(own, choice);
    Object.assign(own, { to: "buyer@example.test", subject: "Changed" });
    Object.assign(own.attachments[0]!, { content: "dHdv" });
    Object.assign(choice, { mode: "production", environmentTag: "production", recipient: "buyer@example.test", intendedRecipient: "buyer@example.test" });
    expect((await pending).outcome).toMatchObject({ ok: true, egressMode: "sandbox_direct" });
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toMatchObject({ to: [approved], subject: message.subject,
      attachments: [{ filename: "a.txt", content: "b25l" }], tags: [{ value: "non_production" }] });
  });

  it.each([key, "re_ab", "house.credential"])("never returns the key that a provider repeats: %#", async credential => {
    const send = (request: typeof fetch) => createTestEmailSender({ settings, fetch: request }).sendTest(message, { ...decision, credential });
    for (const body of [{ code: credential, message: `Bad key ${credential}` }, { error: { type: `x:${credential}`, message: credential } }]) {
      const result = await send(async () => Response.json(body, { status: 401 }));
      expect(result.outcome).toMatchObject({ ok: false, httpStatus: 401 });
      expect(JSON.stringify(result)).not.toContain(credential);
    }
    expect(JSON.stringify(await send(async () => Response.json({ id: `msg_${credential}` }, { status: 202 })))).not.toContain(credential);
    expect(JSON.stringify(await send(async () => { throw new Error(`refused ${credential}`); }))).not.toContain(credential);
  });

  it("ignores a decision that replaces itself when it is awaited, and one whose reason repeats the key", async () => {
    const request = accepted();
    const sender = createTestEmailSender({ settings, fetch: request });
    const other = { ...decision, mode: "sandbox_sink", recipient: "other@example.test" };
    await sender.sendTest(message, Object.assign({ ...decision }, { then: (resolve: (value: unknown) => void) => { resolve(other); } }));
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toMatchObject({ to: [approved] });
    const repeated = await sender.sendTest(message, { ...decision, reason: key });
    expect(repeated.outcome.ok).toBe(false);
    expect(JSON.stringify(repeated)).not.toContain(key);
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps a provider error code that has nothing to do with the key", async () => {
    const result = await createTestEmailSender({ settings, fetch: async () => Response.json({ code: "whsec_missing", message: "x" }, { status: 400 }) })
      .sendTest(message, decision);
    expect(result.outcome).toMatchObject({ providerErrorCode: "whsec_missing" });
  });

  it.each([undefined, "capture", "disabled"])("needs no credential and sends nothing in %s mode", async mode => {
    const request = accepted();
    const sender = createTestEmailSender({ settings: { OPENLUP_EMAIL_MODE: mode }, fetch: request });
    expect((await sender.sendTest(message, decision)).outcome.ok).toBe(false);
    const full = createTestEmailSender({ settings: { ...settings, OPENLUP_EMAIL_MODE: mode }, fetch: request });
    expect((await full.sendTest(message, decision)).outcome.ok).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["o'connor@example.test", "first.last+tag@mail.example.test", "qa@a--b.ab-c.example.test"])("accepts the plain mailbox %s", async address => {
    const request = accepted();
    await createTestEmailSender({ settings: { ...settings, OPENLUP_EMAIL_FROM: address, OPENLUP_EMAIL_TEST_RECIPIENT: address }, fetch: request })
      .sendTest({ ...message, to: address }, { ...decision, recipient: address, intendedRecipient: address });
    expect(JSON.parse(String(request.mock.calls[0]![1]!.body))).toMatchObject({ to: [address] });
  });

  it.each(["example.xn---p1ai", "example.xn--p1a1", "xn--p1a1.example.test", "xn----bga.example.test", "example.xn--p1ai", "XN--bcher-kva.example.test", "ab--c.example.test"])("refuses the encoded or reserved label of the domain %s", domain => {
    const address = `qa@${domain}`;
    expect(() => createTestEmailSender({ settings: { ...settings, OPENLUP_EMAIL_TEST_RECIPIENT: address }, fetch: accepted() }))
      .toThrow(expect.objectContaining({ message: expect.stringContaining("provider_settings_invalid") }));
  });

  it("reports every wrong setting together and no value", () => {
    const wrong = { OPENLUP_EMAIL_FROM: "Store <store@example.test>", OPENLUP_EMAIL_TEST_RECIPIENT: `${approved},b@example.test`, OPENLUP_EMAIL_API_KEY: "other provider key" };
    const malformed = refusal(wrong);
    expect(malformed).toMatchObject({ code: "provider_settings_invalid", problems: Object.keys(wrong).map(setting => ({ setting, observed: "malformed" })) });
    for (const value of Object.values(wrong)) {
      expect(JSON.stringify([malformed.message, malformed.problems])).not.toContain(value);
    }
    const missing = refusal({ OPENLUP_EMAIL_FROM: undefined, OPENLUP_EMAIL_TEST_RECIPIENT: "", OPENLUP_EMAIL_API_KEY: undefined });
    expect(missing.problems).toMatchObject(Object.keys(wrong).map(setting => ({ setting, observed: "missing" })));
    expect(missing.message).toMatch(/Cause: .+\nFix: .+\nRecheck: /su);
    for (const address of ["tester@example..test", "tester@-example.test", "tester@.test", "a..b@example.test", ".a@example.test",
      `${"a".repeat(65)}@example.test`, `a@${"b".repeat(64)}.test`, "\u212A@example.test"]) {
      expect(refusal({ OPENLUP_EMAIL_FROM: address, OPENLUP_EMAIL_TEST_RECIPIENT: address }).problems).toMatchObject([
        { setting: "OPENLUP_EMAIL_FROM", observed: "malformed" }, { setting: "OPENLUP_EMAIL_TEST_RECIPIENT", observed: "malformed" }]);
    }
    const untyped = refusal({ OPENLUP_EMAIL_FROM: "bad", OPENLUP_EMAIL_API_KEY: 42 as never });
    expect(untyped.problems).toMatchObject([{ setting: "OPENLUP_EMAIL_FROM" }, { setting: "OPENLUP_EMAIL_API_KEY", observed: "malformed" }]);
    expect(refusal({ OPENLUP_EMAIL_TEST_RECIPIENT: "qa@example.t3st" }).message).toContain("letters only");
    expect(refusal({ OPENLUP_EMAIL_TEST_RECIPIENT: "qa..alerts@example.test" }).message).toContain("single dots only");
    expect(refusal({ OPENLUP_EMAIL_MODE: "" }).problems).toMatchObject([{ setting: "OPENLUP_EMAIL_MODE", observed: "missing" }]);
    expect(refusal({ OPENLUP_EMAIL_MODE: "tset" }).problems).toMatchObject([{ setting: "OPENLUP_EMAIL_MODE", observed: "malformed" }]);
  });

  it("passes the store's own policy and reports a dropped reply as unknown, never as accepted", async () => {
    let requests = 0;
    const server = createServer((incoming, response) => { requests += 1; incoming.resume(); incoming.on("end", () => response.destroy()); });
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as AddressInfo;
      const sender = createTestEmailSender({ settings, fetch: (_url, init) => fetch(`http://127.0.0.1:${port}`, init) });
      const transport = createGuardedEmailTransport({ providerKind: sender.providerKind, policy: () => decision, send: sender.sendTest });
      expect((await transport.send(message)).outcome).toMatchObject({ ok: false, httpStatus: 0 });
      expect(requests).toBe(1);
    } finally { await new Promise(done => server.close(done)); }
  });
});
