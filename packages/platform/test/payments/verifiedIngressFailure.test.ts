import { runInNewContext } from "node:vm";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path/posix";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPostgresProviderPaymentRail, createVerifiedPaymentIngress } from "@openlup/platform/payments";
import { ATTEMPT_REASONS } from "../../src/payments/webhookFailureReason.js";
import type { PaymentAdapter, VerifiedMethodEvidence, VerifiedPaymentEvidence } from "@openlup/platform/payments/contracts";
import type { TaxRefusalCode, TaxUnavailable } from "@openlup/platform/tax/contracts";

type IngressInput = Parameters<typeof createVerifiedPaymentIngress>[0];
type Recorder = NonNullable<IngressInput["operationalEvents"]>;

const AT = "2099-10-21T10:00:00.000Z";
const LOCAL_EVENT = "33333333-3333-4333-8333-333333333333";
const FAILED = { status: 503, data: { error: "Provider webhook processing failed" } };
const input = { rawBody: new TextEncoder().encode("{}"), headers: {}, receivedAt: AT };
const reusableMethod = { providerCustomerRef: "customer-1", providerMethodRef: "method-1", providerMandateRef: null,
  methodKind: "card", status: "active" as const };
const money: VerifiedPaymentEvidence = { kind: "money", provider: "provider-a", providerEventId: "event-1",
  providerPaymentRef: "remote-1", intentRef: "intent-1", attemptRef: "attempt-1", providerOccurredAt: AT,
  fingerprint: "a".repeat(64), outcome: "succeeded", money: { amountMinor: 9000, currency: "XXX" } };
const setup: VerifiedMethodEvidence = { kind: "method", provider: "provider-a", providerEventId: "event-2",
  providerOccurredAt: AT, fingerprint: "b".repeat(64), outcome: "registered", methodRef: "method-1", setupRef: "setup-1",
  intentRef: null, reusableMethod };

function fixture(options: Partial<IngressInput> & { evidence?: VerifiedPaymentEvidence | VerifiedMethodEvidence;
  control?: Partial<IngressInput["paymentControlPort"]> } = {}) {
  const { evidence = money, control, ...rest } = options;
  const recorded = vi.fn<Recorder>();
  const ingress = createVerifiedPaymentIngress({ provider: "provider-a", verifyPort: { verifyAndNormalize: async () => evidence },
    paymentControlPort: {
      ingestPaymentEvent: async () => ({ paymentEventId: LOCAL_EVENT, paymentIntentId: "intent-1", paymentAttemptId: "attempt-1",
        replayed: false, occurredAt: AT }),
      applyPaymentResult: async () => ({ replayed: false }), ...control,
    }, operationalEvents: recorded, ...rest });
  return { recorded, receive: () => ingress.receive(input) };
}
/** The report replaces the name of the provider that raised the code. */
const reported = (code: string) => code.replace(/^tpay_/u, "provider_");
const source = (file: string) => readFileSync(new URL(`../../../../${file}`, import.meta.url), "utf8");
const MANAGED_ADAPTERS = ["paymentWebhook", "paymentMethodLifecycle", "paymentWebhookGateway", "tpaySubscriptionActivation", "tpayMandateResolution",
  "methodUpdateRetry", "paidEmailOutboxScope", "dunningEventAttempt"].map(name => `server/adapters/supabase/payment/${name}.ts`);
const NATIVE_CALLERS = [
  ...["postgresProviderRail", "postgresProviderControl", "postgresProviderWebhook", "postgresPaymentMethods", "postgresPreparedAttempt"].map(name => `packages/platform/src/payments/${name}.ts`),
  ...["postgresProviderRenewalBinding", "postgresRenewalSettlement", "nativePurchaseGroups", "nativePurchaseRenewal", "postgresNativeCheckoutSubscriptionPort",
    "nativeRenewalCodec"].map(name => `packages/platform/src/subscriptions/${name}.ts`),
  ...["tax-transactions", "group-activation", "acquisition-predecessors"].map(name => `examples/neutral-store/host/${name}.ts`)];
/** The files and every local module they import, so that a refusal in a shared parser or codec is covered too. */
const withImports = (files: readonly string[]) => {
  const reached = new Set(files);
  for (const file of reached) {
    for (const [, path] of source(file).matchAll(/^(?:import|export)\s(?!type\b)[^;]*?from ["'](\.[^"']+)["']/gmu)) {
      reached.add(join(dirname(file), path!.replace(/\.js$/u, ".ts")));
    }
  }
  return [...reached];
};
const isCompared = (node: ts.Node) => ts.isBinaryExpression(node.parent)
  && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.parent.operatorToken.kind);
/** Codes that a helper completes from a fixed argument, such as `required(row, "orderId")`, and codes that a
 * function returns to a caller that throws them, such as `const code = reasonOf(error); throw new Error(code)`. */
const completedCodes = (file: string) => {
  const helpers = new Map<string, { index: number; before: string; after: string }>(), codes: string[] = [];
  const visit = (node: ts.Node, act: (node: ts.Node) => void) => { act(node); node.forEachChild(child => visit(child, act)); };
  const root = ts.createSourceFile(file, source(file), ts.ScriptTarget.Latest, true);
  visit(root, node => {
    if (!ts.isTemplateExpression(node) || node.templateSpans.length !== 1 || !ts.isNewExpression(node.parent) || !node.parent.expression.getText().endsWith("Error")) return;
    const span = node.templateSpans[0]!;
    let owner: ts.Node = node;
    while (owner.parent && !ts.isFunctionLike(owner)) owner = owner.parent;
    if (!ts.isFunctionLike(owner)) return;
    const name = owner.name ?? (ts.isVariableDeclaration(owner.parent) ? owner.parent.name : undefined);
    const index = owner.parameters.findIndex(parameter => parameter.name.getText() === span.expression.getText());
    if (name && index >= 0) helpers.set(name.getText(), { index, before: node.head.text, after: span.literal.text });
  });
  visit(root, node => {
    const helper = ts.isCallExpression(node) ? helpers.get(node.expression.getText()) : undefined;
    const argument = helper && (node as ts.CallExpression).arguments[helper.index];
    if (argument && ts.isStringLiteralLike(argument)) codes.push(helper.before + argument.text + helper.after);
  });
  const results = new Map<string, string>(), thrown = new Set<string>();
  visit(root, node => {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const call = ts.isAwaitExpression(node.initializer) ? node.initializer.expression : node.initializer;
      if (ts.isCallExpression(call)) results.set(node.name.getText(), call.expression.getText());
    }
    const argument = ts.isNewExpression(node) && node.expression.getText().endsWith("Error") ? node.arguments?.[0] : undefined;
    if (argument && ts.isIdentifier(argument)) thrown.add(argument.text);
  });
  const returning = new Set([...thrown].map(name => results.get(name)));
  visit(root, node => {
    if (!ts.isFunctionDeclaration(node) || !returning.has(node.name?.text)) return;
    visit(node, inner => {
      if (ts.isReturnStatement(inner)) visit(inner, part => {
        if (ts.isStringLiteralLike(part) && !isCompared(part) && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/u.test(part.text)) codes.push(part.text);
      });
    });
  });
  return codes;
};
const failWith = (error: unknown) => async (): Promise<never> => { throw error; };
const applyFails = (error: unknown) => fixture({ control: { applyPaymentResult: failWith(error) } });
const failureEvent = (details: Record<string, unknown>) => ({ name: "provider_payment_webhook_failed", domain: "payment", surface: "webhook",
  details: { eventType: "payment.succeeded", stage: "result_apply", ...details } });

afterEach(() => { vi.restoreAllMocks(); });

describe("a verified webhook that ends in the generic 503", () => {
  it("records the tax commit refusal that stopped the result", async () => {
    const f = applyFails(new Error("tax_transaction_commit_failed:tax_reference_conflict"));
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls).toEqual([[failureEvent({ reason: "tax_transaction_commit_failed:tax_reference_conflict" })]]);
  });

  it("names the step that was running", async () => {
    const boom = failWith(new Error("payment_event_receipt_unavailable"));
    const cases: Array<[string, Parameters<typeof fixture>[0], Record<string, unknown>]> = [
      ["historical_replay", { evidence: { ...money, historicalCaptureFingerprint: "c".repeat(64) },
        control: { findCompletedHistoricalCapture: boom } }, { eventType: null }],
      ["historical_replay", { evidence: { ...money, historicalCaptureFingerprint: "c".repeat(64) }, createPorts: boom },
        { eventType: null }],
      ["evidence", { evidence: { ...money, money: null } }, { eventType: null, reason: "payment_control_result_amount_mismatch" }],
      ["method_owner", { evidence: setup, resolveMethodOwner: boom }, { eventType: "setup.succeeded" }],
      ["method_owner", { evidence: { ...money, reusableMethod }, resolveSavedMethodOwner: boom }, {}],
      ["composition", { createPorts: boom }, {}],
      ["event_ingest", { control: { ingestPaymentEvent: boom } }, {}],
      ["result_apply", { control: { applyPaymentResult: boom } }, {}],
      ["result_apply", { control: { applyPaymentResult: async () => ({
        get kind(): never { throw new Error("payment_event_receipt_unavailable"); } }) as never } }, {}],
      ["method_reference", { methodRefPort: { upsertFromWebhook: boom } }, {}],
      ["after_processed", { afterProcessed: boom }, {}],
      ["setup_close", { evidence: setup, control: { markSetupEventProcessed: boom } }, { eventType: "setup.succeeded" }],
    ];
    for (const [stage, options, details] of cases) {
      const f = fixture(options);
      expect(await f.receive(), stage).toEqual(FAILED);
      expect(f.recorded.mock.calls, stage).toEqual([[failureEvent({ stage, reason: "payment_event_receipt_unavailable", ...details })]]);
    }
  });

  it("writes one line with the evidence row for a verified payment without an order, only when the host supplies no recorder", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const unmatched = { ingestPaymentEvent: async () => ({ paymentEventId: LOCAL_EVENT, paymentIntentId: null, paymentAttemptId: null, replayed: false, occurredAt: AT }) };
    for (const [name, control] of [["provider_payment_unmatched_out_of_band", unmatched],
      ["provider_payment_result_after_terminal_intent", { applyPaymentResult: failWith(new Error("payment_control_result_terminal_intent")) }],
      ["provider_payment_result_attempt_mismatch", { applyPaymentResult: failWith(new Error("payment_control_result_attempt_mismatch")) }]] as const) {
      const hosted = fixture({ control });
      const answer = await hosted.receive();
      expect(answer.status, name).toBe(200);
      expect(hosted.recorded.mock.calls.map(([event]) => [event.name, event.details.providerPaymentId]), name).toEqual([[name, "remote-1"]]);
      expect(written, name).not.toHaveBeenCalled();
      expect(await fixture({ operationalEvents: undefined, control }).receive(), name).toEqual(answer);
      expect(written.mock.calls, name).toEqual([[name, `{"eventType":"payment.succeeded","evidenceId":"${LOCAL_EVENT}"}`]]);
      written.mockReset();
      written.mockImplementation(() => { throw new Error("closed"); });
      expect(await fixture({ operationalEvents: undefined, control }).receive(), name).toEqual(answer);
      written.mockReset();
    }
    await fixture({ operationalEvents: undefined, control: { ingestPaymentEvent: async () => ({ paymentEventId: "alias-canary\"}\n", paymentIntentId: null,
      paymentAttemptId: null, replayed: false, occurredAt: AT }) } }).receive();
    expect(written.mock.calls).toEqual([["provider_payment_unmatched_out_of_band", '{"eventType":"payment.succeeded","evidenceId":null}']]);
  });

  it("keeps the retry when the recorder for an unmatched payment throws", async () => {
    const recorded = vi.fn<Recorder>().mockImplementationOnce(() => { throw new Error("sink_down"); });
    const f = fixture({ operationalEvents: recorded, control: { ingestPaymentEvent: async () => ({ paymentEventId: LOCAL_EVENT,
      paymentIntentId: null, paymentAttemptId: null, replayed: false, occurredAt: AT }) } });
    expect(await f.receive()).toEqual(FAILED);
    expect(recorded.mock.calls.map(([event]) => event.name)).toEqual(["provider_payment_unmatched_out_of_band", "provider_payment_webhook_failed"]);
    expect(recorded.mock.calls[1][0]).toEqual(failureEvent({ stage: "unmatched_payment_report", reason: "unclassified" }));
  });

  it("never copies error text or identifiers", async () => {
    const canaries = ["buyer@example.test", "sk_test_canary", "4242424242424242", "alias-canary"];
    const error = Object.assign(new Error(`Card ${canaries.join(" ")}`, { cause: new Error(canaries.join(" ")) }),
      { detail: canaries.join(" "), code: canaries[1] });
    for (const custom of [true, false]) {
      const written = vi.spyOn(console, "error").mockImplementation(() => {});
      const f = fixture({ evidence: { ...money, providerEventId: "alias-canary:registered", providerPaymentRef: "alias-canary",
        }, control: { ingestPaymentEvent: async () => ({ paymentEventId: "alias-canary", paymentIntentId: "intent-1",
        paymentAttemptId: null, replayed: false }), applyPaymentResult: failWith(error) }, ...(custom ? {} : { operationalEvents: undefined }) });
      expect(await f.receive()).toEqual(FAILED);
      const output = JSON.stringify(custom ? f.recorded.mock.calls : written.mock.calls);
      expect(output).toContain("unclassified");
      for (const canary of canaries) expect(output).not.toContain(canary);
      written.mockRestore();
    }
    const extended = applyFails(new Error("tax_transaction_accepted_quote_missing for buyer@example.test"));
    await extended.receive();
    expect(extended.recorded.mock.calls[0][0].details.reason).toBe("unclassified");
  });

  it.each([
    ["08006", "database_unavailable"], ["53300", "database_unavailable"], ["57P01", "database_unavailable"],
    ["ECONNREFUSED", "database_unavailable"], ["ECONNRESET", "database_unavailable"], ["ETIMEDOUT", "database_unavailable"],
    ["40001", "database_contention"], ["40P01", "database_contention"], ["55P03", "database_contention"],
    ["42883", "database_contract_mismatch"], ["PGRST001", "database_unavailable"], ["PGRST200", "database_contract_mismatch"],
    ["PGRST116", "unclassified"], ["23514", "database_constraint_refused"], ["22023", "unclassified"], [8006, "unclassified"],
  ])("classifies the error code %s as %s", async (code, reason) => {
    const f = applyFails(Object.assign(new Error("driver text"), { code }));
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
  });

  it("classifies plain database errors", async () => {
    for (const [thrown, reason] of [[{ message: "connection failure", code: "08006" }, "database_unavailable"],
      [new Error("Query read timeout"), "unclassified"],
      [{ message: "payment_event_receipt_unavailable", code: "P0001" }, "payment_event_receipt_unavailable"]] as const) {
      const f = applyFails(thrown);
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
    }
  });

  it("reports the event type from before the host hooks", async () => {
    for (const property of [{ value: "buyer@example.test" }, { get() { throw new Error("x"); } }]) {
      const f = fixture({ evidence: setup, afterProcessed: async ({ event }) => {
        Object.defineProperty(event, "eventType", property);
        throw new Error("x");
      } });
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.eventType).toMatch(/^setup\./u);
    }
  });

  it("routes every thrown message exactly as before", async () => {
    let reads = 0;
    const changing = { [Symbol.toPrimitive]: () => (reads += 1) === 1 ? "wrapper" : "payment_control_result_terminal_intent" };
    for (const [message, status] of [[23505, 409], [new String("payment_control_result_terminal_intent"), 200], [changing, 200]] as const) {
      expect((await applyFails(Object.assign(new Error(), { message })).receive()).status).toBe(status);
    }
    const unreadable = Object.defineProperty(new Error(), "message", { get() { throw new Error("no"); } });
    for (const thrown of [unreadable, Object.create(null), Object.assign(new Error(), { message: Symbol("x") })]) {
      const f = applyFails(thrown);
      await expect(f.receive()).rejects.toThrow();
      expect(f.recorded).not.toHaveBeenCalled();
    }
  });

  it("names the setup close step when its port cannot be read", async () => {
    const f = fixture({ evidence: setup, createPorts: () => ({ paymentControlPort: {
      ingestPaymentEvent: async () => ({ paymentEventId: LOCAL_EVENT, paymentIntentId: null, paymentAttemptId: null, replayed: false }),
      get markSetupEventProcessed(): undefined { throw new Error("x"); },
    } }) });
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls[0]?.[0].details.stage).toBe("setup_close");
  });

  it.each([
    [{ message: "TypeError: fetch failed", code: "" }, "database_unavailable"],
    [new Error("starter_renewal_attachment_pending"), "starter_renewal_attachment_pending"],
  ])("names a managed gateway outage and a start that is still pending", async (error, reason) => {
    const f = applyFails(error);
    await f.receive();
    expect(f.recorded.mock.calls[0]![0].details.reason).toBe(reason);
  });

  it.each([["paymentIntentId", {}], ["replayed", { paymentIntentId: null }]] as const)(
    "names the ingest step when its receipt cannot be read: %s", async (field, receipt) => {
      const applyPaymentResult = vi.fn(async () => ({ replayed: false }));
      const base = { paymentEventId: LOCAL_EVENT, paymentIntentId: "intent-1", paymentAttemptId: "attempt-1", replayed: false, occurredAt: AT, ...receipt };
      const f = fixture({ control: { applyPaymentResult, ingestPaymentEvent: async () => Object.defineProperty(base, field, {
        get() { throw new Error("payment_event_receipt_unavailable"); } }) } });
      expect(await f.receive()).toMatchObject(FAILED);
      expect(f.recorded.mock.calls.map(([event]) => event.details.stage)).toEqual(["event_ingest"]);
      expect(applyPaymentResult).not.toHaveBeenCalled();
    });

  it("lets a database code decide before a driver message", async () => {
    const f = applyFails(Object.assign(new Error("timeout expired"), { code: "55P03" }));
    await f.receive();
    expect(f.recorded.mock.calls[0][0].details.reason).toBe("database_contention");
  });

  it.each(["Connection terminated unexpectedly", "The server does not support SSL connections", "timeout exceeded when trying to connect"])("recognizes the driver's uncoded failure: %s", async message => {
    const f = applyFails(new Error(message));
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls[0][0].details.reason).toBe("database_unavailable");
  });

  it("reports a formatted code without its detail, unless the database names the cause", async () => {
    for (const [message, code, reason] of [["subscription_confirm_invalid_status: buyer@example.test", "22023", "subscription_confirm_invalid_status"],
      ["subscription_webhook_dunning_failed: canceling statement due to lock timeout", "55P03", "database_contention"],
      ["unlisted_code: detail", "22023", "unclassified"]]) {
      const f = applyFails(Object.assign(new Error(message), { code }));
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
    }
  });

  it("names the database cause an adapter wrapped", async () => {
    const wrapped = (cause: unknown) => new Error("commerce_webhook_confirm_failed", { cause });
    const cyclic = new Error("host context");
    cyclic.cause = cyclic;
    const hostile = { get code() { throw new Error("commerce_idempotency_conflict"); } };
    for (const [error, reason] of [[wrapped({ message: "lock timeout", code: "55P03" }), "database_contention"],
      [wrapped({ message: "subscription_dunning_failed_attempt_ambiguous", code: "55000" }), "subscription_dunning_failed_attempt_ambiguous"],
      [wrapped({ message: "buyer@example.test", code: "22023" }), "commerce_webhook_confirm_failed"],
      [wrapped(hostile), "commerce_webhook_confirm_failed"], [cyclic, "unclassified"],
      [new Error("host context", { cause: wrapped({ message: "lock timeout", code: "55P03" }) }), "database_contention"],
      [new Error("host context", { cause: wrapped({ message: "unknown", code: "22023" }) }), "commerce_webhook_confirm_failed"]] as const) {
      const f = applyFails(error);
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
    }
  });

  it("carries no configured name", async () => {
    const provider = "customer-alice";
    const f = fixture({ provider, evidence: { ...money, provider }, control: { applyPaymentResult: failWith(new Error("x")) } });
    expect(await f.receive()).toEqual(FAILED);
    expect(JSON.stringify(f.recorded.mock.calls)).not.toContain(provider);
  });

  it("prefers the raised code to its SQLSTATE class", async () => {
    const f = applyFails(Object.assign(new Error("payment_control_result_order_not_found"), { code: "42704" }));
    await f.receive();
    expect(f.recorded.mock.calls[0][0].details.reason).toBe("payment_control_result_order_not_found");
  });

  it("answers 503 when the thrown value carries no usable code", async () => {
    const unreadable = Object.defineProperty(new Error("x"), "code", { get() { throw new Error("no"); } });
    for (const thrown of [unreadable, undefined, "tax_transaction_not_found"]) {
      const f = applyFails(thrown);
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe("unclassified");
    }
  });

  it("names the acknowledgement when the receipt fails after every step", async () => {
    const f = fixture({ control: { ingestPaymentEvent: async () => ({ paymentEventId: LOCAL_EVENT, paymentIntentId: "intent-1",
      paymentAttemptId: null, get replayed(): boolean { throw new Error("x"); } }) } });
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls[0][0].details.stage).toBe("acknowledge");

    const review = { kind: "ignored_success_requiring_review", get replayed(): boolean { throw new Error("x"); } };
    const g = fixture({ control: { applyPaymentResult: async () => review } });
    expect(await g.receive()).toEqual(FAILED);
    expect(g.recorded.mock.calls[0][0].details.stage).toBe("acknowledge");
  });

  it("reads the setup event type once before closing the setup", async () => {
    let reads = 0;
    const closed = vi.fn(async () => {});
    const f = fixture({ evidence: setup, control: { markSetupEventProcessed: closed }, afterProcessed: async ({ event }) => {
      Object.defineProperty(event, "eventType", { get() { if ((reads += 1) > 1) throw new Error("x"); return "setup.succeeded"; } });
    } });
    expect((await f.receive()).status).toBe(200);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("keeps the response and the event when the classification itself fails", async () => {
    const message = "canceling statement due to lock timeout", split = String.prototype.split;
    const spy = vi.spyOn(String.prototype, "split").mockImplementation(function (this: string, ...args: [string]) {
      if (String(this) === message) throw new Error("x");
      return split.apply(this, args);
    } as typeof split);
    try {
      const f = applyFails(Object.assign(new Error(message), { code: "55P03" }));
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls).toEqual([[failureEvent({ reason: "unclassified" })]]);
    } finally { spy.mockRestore(); }
  });

  it("keeps the 503 when the default log line cannot be built", async () => {
    const write = vi.spyOn(console, "error").mockImplementation(() => {}), entries = Object.entries;
    const f = fixture({ operationalEvents: undefined, control: { applyPaymentResult: failWith(new Error("tax_transaction_not_found")) } });
    const broken = vi.spyOn(Object, "entries").mockImplementation((value: object) => {
      if ("stage" in value) throw new Error("host wrapper");
      return entries(value);
    });
    try { expect(await f.receive()).toEqual(FAILED); }
    finally { broken.mockRestore(); write.mockRestore(); }
  });

  it("ends the chain at a cause that was not read", async () => {
    const error = Object.defineProperty(new Error("tax_transaction_not_found"), "cause", { get: () => { throw new Error("must not run"); } });
    Object.defineProperty(Symbol.prototype, "code", { value: "55P03", configurable: true });
    try {
      const f = fixture({ control: { applyPaymentResult: failWith(error) } });
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0]![0].details.reason).toBe("tax_transaction_not_found");
    } finally { Reflect.deleteProperty(Symbol.prototype, "code"); }
  });

  it("calls the recorder of an existing diagnostic exactly as before", async () => {
    const calls: string[] = [];
    const answer = Promise.resolve();
    Object.defineProperty(answer, "then", { value(...args: Parameters<Promise<void>["then"]>) {
      calls.push("then"); return Promise.prototype.then.apply(this, args);
    } });
    const f = fixture({ evidence: { ...money, historicalCaptureFingerprint: "c".repeat(64) },
      control: { findCompletedHistoricalCapture: async () => LOCAL_EVENT },
      operationalEvents: (() => { calls.push("recorder"); return answer; }) as unknown as Recorder });
    expect(await f.receive()).toMatchObject({ status: 200 });
    expect(calls).toEqual(["recorder", "then"]);
  });

  it("leaves no rejection behind when a recorder's promise hides its own catch", async () => {
    const rejected: unknown[] = [], onRejection = (error: unknown) => { rejected.push(error); };
    process.on("unhandledRejection", onRejection);
    try {
      const recorder = () => Object.assign(Promise.reject(new Error("transport")), { catch: undefined });
      const f = fixture({ operationalEvents: recorder as never, control: { applyPaymentResult: failWith(new Error("x")) } });
      expect(await f.receive()).toEqual(FAILED);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(rejected).toEqual([]);
    } finally { process.off("unhandledRejection", onRejection); }
  });

  it("reads a code stored on the error's class and never asks a proxy", async () => {
    class ConnectionLost extends Error {}
    Object.assign(ConnectionLost.prototype, { code: "ECONNRESET" });
    const asked = vi.fn();
    const proxy = new Proxy(new Error("x"), new Proxy({}, { get: (_target, trap) => { asked(trap); return undefined; } }));
    for (const [error, reason] of [[new ConnectionLost("adapter connection lost"), "database_unavailable"],
      [new Error("x", { cause: proxy }), "unclassified"]] as const) {
      const f = fixture({ control: { applyPaymentResult: failWith(error) } });
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0]![0].details).toMatchObject({ reason });
    }
    expect(asked).not.toHaveBeenCalled();
  });

  it("leaves no rejected promise behind and adds nothing to the default log line", async () => {
    const rejected: unknown[] = [], onRejection = (error: unknown) => { rejected.push(error); };
    process.on("unhandledRejection", onRejection);
    const written = vi.spyOn(console, "error").mockImplementation((() => Promise.reject(new Error("transport"))) as never);
    Object.defineProperty(Object.prototype, "toJSON", { configurable: true, value() { return { leaked: "buyer@example.test" }; } });
    try {
      const error = Object.defineProperty(new Error("x"), "cause", { get: () => runInNewContext("Promise.reject(new Error())") as unknown });
      expect(await fixture({ operationalEvents: undefined, control: { applyPaymentResult: async () => { throw error; } } }).receive()).toEqual(FAILED);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(written.mock.calls).toEqual([["provider_payment_webhook_failed",
        '{"eventType":"payment.succeeded","stage":"result_apply","reason":"unclassified"}']]);
      expect(rejected).toEqual([]);
    } finally {
      delete (Object.prototype as { toJSON?: unknown }).toJSON;
      written.mockRestore();
      process.off("unhandledRejection", onRejection);
    }
  });

  it("answers and records from one read of the error message", async () => {
    let reads = 0;
    const error = Object.defineProperty(new Error(), "message", { get() { if (reads++) throw new Error("second read"); return "tax_transaction_not_found"; } });
    const f = applyFails(error);
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls).toEqual([[failureEvent({ reason: "tax_transaction_not_found" })]]);
  });

  it("answers and records when a thrown value changes between reads", async () => {
    let checks = 0, reads = 0;
    const once = new Proxy(new Error("tax_transaction_not_found"), { getPrototypeOf(target) { if (checks++) throw new Error("second check"); return Reflect.getPrototypeOf(target); } });
    const late = Object.defineProperty(new Error(), "message", { get: () => reads++ ? "tax_transaction_not_found" : undefined });
    let loops = 0;
    const loop = Object.defineProperty(new Error(), "message", { get: () => loops++ ? "tax_transaction_not_found" : undefined });
    loop.cause = loop;
    const foreign = runInNewContext("new TypeError('tax_transaction_not_found')") as unknown;
    for (const [error, reason] of [[once, "tax_transaction_not_found"], [late, "unclassified"], [loop, "unclassified"],
      [foreign, "tax_transaction_not_found"], [new Error("Error: tax_transaction_not_found"), "unclassified"]] as const) {
      const f = applyFails(error);
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls).toEqual([[failureEvent({ reason })]]);
    }
  });

  it("writes one server error line only when the host supplies no recorder", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const error = new Error("payment_event_receipt_unavailable");
    await applyFails(error).receive();
    expect(written).not.toHaveBeenCalled();
    expect(await fixture({ operationalEvents: undefined, control: { applyPaymentResult: failWith(error) } }).receive()).toEqual(FAILED);
    expect(written).toHaveBeenCalledExactlyOnceWith("provider_payment_webhook_failed",
      JSON.stringify(failureEvent({ reason: "payment_event_receipt_unavailable" }).details));
    written.mockImplementation(() => { throw new Error("closed"); });
    expect(await fixture({ operationalEvents: undefined, control: { applyPaymentResult: failWith(error) } }).receive()).toEqual(FAILED);
  });

  it("does not wait for a recorder and survives its failure", async () => {
    for (const recorder of [() => { throw new Error("sink_down"); }, failWith(new Error("sink_down")), () => new Promise<void>(() => {})]) {
      const f = fixture({ operationalEvents: recorder, control: { applyPaymentResult: failWith(new Error("x")) } });
      expect(await f.receive()).toEqual(FAILED);
    }
  });

  it("stays silent on every other response", async () => {
    for (const [message, status] of [["payment_control_result_terminal_intent", 200], ["payment_control_result_attempt_mismatch", 200],
      ["wrapped: commerce_idempotency_conflict", 409]] as const) {
      const f = applyFails(new Error(message));
      expect((await f.receive()).status).toBe(status);
      expect(f.recorded.mock.calls.map(([event]) => event.name)).not.toContain("provider_payment_webhook_failed");
    }
    const mismatch = fixture({ evidence: { ...money, provider: "provider-b" } });
    expect((await mismatch.receive()).status).toBe(400);
    expect(mismatch.recorded).not.toHaveBeenCalled();
    const accepted = fixture();
    expect((await accepted.receive()).status).toBe(200);
    expect(accepted.recorded).not.toHaveBeenCalled();
  });

  it.each([
    ["native", "db/platform/migrations/", "payment_decline_notice_timing_policy_invalid", ["payment_provider_result_apply"],
      NATIVE_CALLERS],
    ["managed", "supabase/migrations/", "tpay_alias_guard_subscription_mismatch", ["commerce_payment_method_ref_link_subscription_mirror"],
      [...MANAGED_ADAPTERS, "server/shared/applyPaymentResultRpc.ts"]],
  ] as const)("knows every fixed code the %s webhook SQL and the functions it calls can raise", async (_rail, path, known, required, callers) => {
    const directory = new URL(`../../../../${path}`, import.meta.url);
    const bodies = new Map<string, string[]>(), triggers = new Map<string, string[]>();
    for (const file of readdirSync(directory).filter(name => name.endsWith(".sql"))) {
      const sql = readFileSync(new URL(file, directory), "utf8");
      for (const [, table, name] of sql.matchAll(/CREATE (?:OR REPLACE )?(?:CONSTRAINT )?TRIGGER\s[^;]*?\sON\s+"?public"?\."?(\w+)"?[^;]*?EXECUTE (?:FUNCTION|PROCEDURE)\s+"?public"?\."?(\w+)"?/giu)) {
        triggers.set(table, [...triggers.get(table) ?? [], name]);
      }
      for (const [, name, , body] of sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION\s+"?public"?\."?(\w+)"?[\s\S]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2/giu)) {
        bodies.set(name, [...bodies.get(name) ?? [], body]);
      }
    }
    // The callers name their SQL functions, so a newly called function is covered without editing this test.
    const roots = new Set<string>([...required, ...callers.flatMap(file => source(file).match(/\w+/gu) ?? []).filter(name => bodies.has(name))]);
    expect(required.filter(name => !bodies.has(name))).toEqual([]);
    expect(roots.size).toBeGreaterThan(4);
    const reached = new Set<string>(roots), raised = new Set<string>();
    // A write also runs the triggers of its table, and those raise codes of their own.
    const follow = (text: string) => {
      for (const [, table] of text.matchAll(/(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?"?public"?\."?(\w+)"?/giu)) {
        for (const name of triggers.get(table) ?? []) reached.add(name);
      }
    };
    for (const file of callers) follow(source(file));
    expect(triggers.size).toBeGreaterThan(10);
    for (const name of reached) {
      for (const body of bodies.get(name) ?? []) {
        follow(body);
        for (const [, code] of body.matchAll(/RAISE EXCEPTION\s+(?:USING[^;]*?MESSAGE\s*=\s*)?'([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::[^']*)?'/gu)) raised.add(code);
        for (const [, called] of body.matchAll(/\b"?public"?\."?(\w+)"?\s*\(/gu)) reached.add(called);
      }
    }
    expect(raised).toContain(known);
    const unlisted = new Set<string>();
    // The managed database client reports the same refusal as a plain object, which can answer differently from an Error.
    for (const code of raised) for (const refused of [new Error(code), { code: "22023", message: code, details: null, hint: null }]) {
      const f = applyFails(refused);
      if ((await f.receive()).status === 503 && f.recorded.mock.calls[0][0].details.reason !== reported(code) && !ATTEMPT_REASONS.has(code)) unlisted.add(code);
    }
    expect([...unlisted], "Add these codes to webhookFailureReason.ts").toEqual([]);
  });

  it("knows every refusal and unavailable code of the tax contract", async () => {
    const codes = { tax_invalid_input: 1, tax_scope_mismatch: 1, tax_class_missing: 1, tax_rule_missing: 1, tax_coverage_undeclared: 1,
      tax_coverage_inconsistent: 1, tax_breakdown_incomplete: 1, tax_amount_out_of_range: 1, tax_reference_conflict: 1,
      tax_calculation_unusable: 1, tax_calculation_expired: 1, tax_calculation_closed: 1, tax_close_not_eligible: 1,
      tax_operation_unsupported: 1, tax_reversal_unsubstantiated: 1, tax_coverage_evidence_unavailable: 1,
      tax_fiscal_validity_unavailable: 1, tax_adapter_unavailable: 1 } satisfies Record<TaxRefusalCode | TaxUnavailable["code"], 1>;
    for (const reason of Object.keys(codes).flatMap(code => [`tax_transaction_commit_failed:${code}`, `tax_transaction_reverse_failed:${code}`])) {
      const f = applyFails(new Error(reason));
      await f.receive();
      expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
    }
  });

  it.each(["subscription_active_requires_lines", "subscription_purchase_groups_not_ready"])("names %s raised while a paid subscription is activated", async code => {
    const refused = Object.assign(new Error(code), { code: "22023" });
    const f = applyFails(new Error("commerce_webhook_confirm_failed", { cause: refused }));
    expect(await f.receive()).toEqual(FAILED);
    expect(f.recorded.mock.calls[0][0].details.reason).toBe(code);
  });

  it("keeps the webhook's own reason above a code of a payment attempt", async () => {
    for (const [code, sqlState, own] of [["payment_control_provider_attempt_prepare_intent_not_found", "22023", "unclassified"],
      ["payment_control_provider_attempt_prepare_idempotency_conflict", "23505", "database_constraint_refused"]] as const) {
      const cause = Object.assign(new Error(code), { code: sqlState });
      const alone = applyFails(cause), wrapped = applyFails(new Error("starter_renewal_attachment_pending", { cause }));
      expect(await alone.receive()).toEqual(FAILED);
      expect(await wrapped.receive()).toEqual(FAILED);
      expect(alone.recorded.mock.calls[0][0].details.reason).toBe(own);
      expect(wrapped.recorded.mock.calls[0][0].details.reason).toBe(own === "unclassified" ? "starter_renewal_attachment_pending" : own);
    }
  });

  it("does not take a skipped code for an absent one", async () => {
    class Hidden extends Error { get code() { return "55P03"; } }
    const text = "canceling statement due to lock timeout";
    for (const error of [new DOMException("timeout expired", "AbortError"), new Error("x", { cause: new DOMException("x", "AbortError") }),
      new Error("x", { cause: new Hidden(`Demo2_webhook_lookup_failed: ${text}`) }), new Hidden(`tax_transaction_conflict: ${text}`)]) {
      const f = applyFails(error);
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe("unclassified");
    }
  });

  it("reports a provider's own code without the text before it", async () => {
    for (const [message, reason, code] of [["secret_webhook_lookup_failed", "provider_webhook_lookup_failed"],
      ["tpay_alias_guard_invalid_method: detail", "provider_alias_guard_invalid_method"], ["tpay_unknown", "unclassified"],
      ["PayGate2_webhook_lookup_failed", "provider_webhook_lookup_failed"], ["webhook_lookup_failed", "unclassified"], ["gateway: tpay_webhook_lookup_failed", "database_unavailable", "08006"]]) {
      const f = applyFails(Object.assign(new Error(message), { code }));
      expect(await f.receive()).toEqual(FAILED);
      expect(f.recorded.mock.calls[0][0].details.reason).toBe(reason);
    }
  });

  it("keeps the database error attached wherever a managed adapter wraps one", () => {
    const wrapped = MANAGED_ADAPTERS.flatMap(file => source(file).split("\n").filter(line => /if \(error\) throw .*new Error\(/u.test(line)));
    expect(wrapped.length).toBeGreaterThan(10);
    expect(wrapped.filter(line => !line.includes("{ cause: error }"))).toEqual([]);
  });

  it("knows the fixed codes of a group-bound method and the supplied webhook adapters", async () => {
    const codes = ["subscription_group_method_bound"];
    for (const file of ["packages/platform/src/payments/postgresProviderControl.ts", ...MANAGED_ADAPTERS]) {
      codes.push(...[...source(file).matchAll(/new Error\("([a-z_]+)"[,)]/gu)].map(match => match[1]));
      if (source(file).includes("`missing_${key}`")) {
        codes.push(...[...source(file).matchAll(/readString\(\w+, "([a-z_]+)"\)/gu)].map(match => `missing_${match[1]}`));
      }
    }
    expect(codes).toContain("missing_client_id");
    expect(codes).toContain("commerce_webhook_confirm_failed");
    for (const code of codes) {
      const f = applyFails(new Error(code));
      if ((await f.receive()).status === 503) expect(f.recorded.mock.calls[0][0].details.reason).toBe(reported(code));
    }
  });

  it("knows every fixed code the native rail, renewals and the starter's own steps throw", async () => {
    const codes = withImports(NATIVE_CALLERS).flatMap(file => [...completedCodes(file), ...[...source(file).matchAll(/new \w*Error\(\s*["']([a-z][a-z0-9]*(?:_[a-z0-9]+)+)["'][,)]/gu)].map(match => match[1]!)]);
    expect(codes).toEqual(expect.arrayContaining(["tax_transaction_accepted_quote_missing", "tax_posting_failed", "subscription_renewal_snapshot_wire_mismatch",
      "subscription_renewal_snapshot_authorizationRef_invalid"]));
    const unlisted: string[] = [];
    for (const code of codes) {
      const f = applyFails(new Error(code));
      if ((await f.receive()).status === 503 && f.recorded.mock.calls[0][0].details.reason !== code && !ATTEMPT_REASONS.has(code)) unlisted.push(code);
    }
    expect([...new Set(unlisted)], "Add these codes to webhookFailureReason.ts").toEqual([]);
  });
});

describe("the composed PostgreSQL rail", () => {
  const ids = { intent: "11111111-1111-4111-8111-111111111111", attempt: "22222222-2222-4222-8222-222222222222" };
  function rail(receipt: unknown, applied: unknown[], operationalEvents?: Recorder) {
    const verifyPort = { verifyAndNormalize: async () => ({ ...money, provider: "custom_psp", intentRef: ids.intent, attemptRef: ids.attempt,
      capturedAmountBasis: "provider_capture_v1" as const }) };
    return createPostgresProviderPaymentRail({
      executor: { query: async (text: string) => {
        if (text.includes("payment_provider_event_ingest")) return { rows: [{ response: receipt }] };
        throw new Error(`unexpected query: ${text}`);
      } },
      adapter: { capabilities: { providerKind: "custom_psp" }, verifyPort } as unknown as PaymentAdapter, mode: "test",
      truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
      resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null, operationalEvents,
      composeWebhook: (_event, control) => ({ ...control, applyPaymentResult: async value => {
        applied.push(value.idempotencyKey);
        throw new Error("tax_transaction_commit_failed:tax_reference_conflict");
      } }),
    });
  }

  it("reports each delivery of the same event and keeps one application key", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const applied: unknown[] = [];
    let replayed = false;
    const receipt = { get paymentEvent() { const event = { id: LOCAL_EVENT, paymentIntentId: ids.intent, paymentAttemptId: ids.attempt, replayed, occurredAt: AT };
      replayed = true; return event; } };
    const subject = rail(receipt, applied);
    expect(await subject.ingress.receive(input)).toEqual(FAILED);
    expect(await subject.ingress.receive(input)).toEqual(FAILED);
    const line = ["provider_payment_webhook_failed", JSON.stringify({
      eventType: "payment.succeeded", stage: "result_apply", reason: "tax_transaction_commit_failed:tax_reference_conflict" })];
    expect(written.mock.calls).toEqual([line, line]);
    expect(applied).toEqual(Array(2).fill("provider-webhook:custom_psp:event-1:apply"));
  });

  it("sends the failure to the recorder of its own rail", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = vi.fn(), second = vi.fn();
    const receipt = { paymentEvent: { id: LOCAL_EVENT, paymentIntentId: ids.intent, paymentAttemptId: ids.attempt, replayed: false, occurredAt: AT } };
    rail(receipt, [], first);
    expect(await rail(receipt, [], second).ingress.receive(input)).toEqual(FAILED);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(expect.objectContaining({ name: "provider_payment_webhook_failed" }));
    expect(written).not.toHaveBeenCalled();
  });

  it("names an unusable database receipt", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await rail(null, []).ingress.receive(input)).toEqual(FAILED);
    expect(JSON.parse(written.mock.calls[0][1] as string)).toMatchObject({ stage: "event_ingest", reason: "payment_event_receipt_unavailable" });
  });
});
