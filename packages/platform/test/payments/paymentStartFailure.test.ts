import { afterEach, describe, expect, it, vi } from "vitest";
import { createPostgresProviderPaymentRail } from "@openlup/platform/payments";
import type { PaymentAdapter, PaymentAttemptPort, PaymentExecutionEnvelope } from "@openlup/platform/payments/contracts";

const INTENT = "11111111-1111-4111-8111-111111111111", ATTEMPT = "22222222-2222-4222-8222-222222222222";
const refusal = { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] } as const;
const started: PaymentExecutionEnvelope = { outcome: { kind: "attempt", status: "processing" },
  dispatch: { kind: "dispatched", providerPaymentRef: "remote-1" }, diagnostics: {} };
const refused = (diagnosticCode: string): PaymentExecutionEnvelope => ({ outcome: { kind: "decline", refusal },
  dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason: refusal } }, diagnostics: { diagnosticCode } });
const request = { attemptRef: "attempt", intentRef: INTENT, fingerprint: "order", providerIdempotencyKey: "key",
  money: { amountMinor: 1000, currency: "EUR" }, mode: "test" as const, purpose: "initial" as const };
type Recorder = NonNullable<Parameters<typeof createPostgresProviderPaymentRail>[0]["operationalEvents"]>;

function rail(options: { port?: Partial<PaymentAttemptPort>; refusalCodes?: unknown; recorder?: Recorder | null;
  prepare?: () => unknown; finalize?: () => unknown } = {}) {
  const recorded = vi.fn<Recorder>(), statements: string[] = [];
  const row = (replayed = false) => ({ paymentAttempt: { id: ATTEMPT, status: "created", replayed, providerAttemptId: null,
    providerSessionId: null, nextActionKind: null } });
  const adapter = { capabilities: { providerKind: "custom_psp" }, verifyPort: {}, readbackPort: {},
    attemptPort: { validateInput: () => {}, execute: async () => started, ...options.port } };
  if ("refusalCodes" in options) Object.defineProperty(adapter, "refusalCodes",
    typeof options.refusalCodes === "function" ? { get: options.refusalCodes as () => unknown } : { value: options.refusalCodes });
  const subject = createPostgresProviderPaymentRail({ adapter: adapter as unknown as PaymentAdapter, mode: "test",
    executor: { query: async (text: string) => {
      const step = text.includes("attempt_prepare") ? "prepare" : "finalize";
      statements.push(step);
      return { rows: [{ response: options[step] ? await options[step]!() : row() }] };
    } },
    truth: { contractVersion: "payment.truth.v1", provider: "custom_psp", providerReference: "test-ref", environment: "test" },
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null,
    ...(options.recorder === null ? {} : { operationalEvents: options.recorder ?? recorded }) });
  return { recorded, statements, row, start: (extra: object = {}) => subject.execute({ ...request, ...extra }),
    startWith: (own: object) => subject.execute(own as typeof request) };
}
const event = (details: Record<string, unknown>) => [[{ name: "provider_payment_start_failed", domain: "payment", surface: "rail",
  details: { purpose: "initial", attemptId: null, ...details } }]];
const raise = (error: unknown) => (): never => { throw error; };
const CODE = "PSP_MISSING_CUSTOMER_REF";

afterEach(() => { vi.restoreAllMocks(); });

describe("a payment that could not start", () => {
  it.each([["the whole message", CODE], ["the end of the message", `Unsupported payment input: ${CODE}`]])(
    "names the adapter's declared code from %s", async (_place, message) => {
      const error = new Error(message);
      const f = rail({ refusalCodes: [CODE], port: { validateInput: raise(error) } });
      await expect(f.start()).rejects.toBe(error);
      expect(f.recorded.mock.calls).toEqual(event({ stage: "validate", reason: CODE }));
      expect(f.statements).toEqual([]);
    });

  it.each(["PSP_OTHER_CODE", `${CODE}: buyer@example.test`, "buyer@example.test", "sk_test_canary", `x ${CODE}`])(
    "never copies other text: %s", async message => {
      const written = vi.spyOn(console, "error").mockImplementation(() => {});
      for (const recorder of [undefined, null]) {
        const f = rail({ refusalCodes: [CODE], recorder, port: { validateInput: raise(new Error(message, { cause: new Error(CODE) })) } });
        await expect(f.start()).rejects.toThrow(message);
        const output = JSON.stringify(recorder === null ? written.mock.calls : f.recorded.mock.calls);
        expect(output).toContain("unclassified");
        expect(output).not.toContain(message);
      }
    });

  it("does not blame the database for a provider that cannot be reached", async () => {
    for (const error of [new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }),
      Object.assign(new Error("x"), { code: "ETIMEDOUT" }), new Error("timeout expired")]) {
      const f = rail({ port: { execute: raise(error) } });
      await expect(f.start()).rejects.toBe(error);
      expect(f.recorded.mock.calls).toEqual(event({ stage: "dispatch", reason: "unclassified", attemptId: ATTEMPT }));
    }
  });

  it("names the platform's own cause in each other stage", async () => {
    const lost = Object.assign(new Error("x"), { code: "ECONNREFUSED" });
    const cases: Array<[Parameters<typeof rail>[0], object, Record<string, unknown>]> = [
      [{}, { mode: "live" }, { stage: "scope", reason: "payment_provider_mode_mismatch" }],
      [{ prepare: raise(lost) }, { purpose: "renewal-unattended" }, { stage: "prepare", reason: "database_unavailable", purpose: "renewal-unattended" }],
      [{ prepare: () => ({ paymentAttemptAdmission: { reason: "payment_control_subscription_not_chargeable" } }) }, {},
        { stage: "prepare", reason: "payment_control_subscription_not_chargeable" }],
      [{ finalize: raise(new Error("payment_control_provider_attempt_finalize_intent_terminal")) }, {},
        { stage: "finalize", reason: "payment_control_provider_attempt_finalize_intent_terminal", attemptId: ATTEMPT }],
      [{ finalize: raise(lost), port: { execute: async () => refused(CODE) }, refusalCodes: [CODE] }, { purpose: "buyer@example.test" },
        { stage: "finalize", reason: "database_unavailable", purpose: null, attemptId: ATTEMPT }],
    ];
    for (const [options, extra, details] of cases) {
      const f = rail(options);
      await expect(f.start(extra)).rejects.toThrow();
      expect(f.recorded.mock.calls).toEqual(event(details));
    }
  });

  it("records a result that was not dispatched and returns it unchanged", async () => {
    for (const [code, reason] of [[CODE, CODE], ["PSP_OTHER_CODE", "unclassified"]] as const) {
      const execution = refused(code), f = rail({ refusalCodes: [CODE], port: { execute: async () => execution } });
      expect((await f.start()).execution).toBe(execution);
      expect(f.recorded.mock.calls).toEqual(event({ stage: "dispatch", reason, attemptId: ATTEMPT }));
      expect(f.statements).toEqual(["prepare", "finalize"]);
    }
  });

  it("reads no diagnostics that the adapter computes", async () => {
    const asked = vi.fn();
    const execution = Object.defineProperty({ ...refused(CODE), persistence: { providerSessionId: null, nextActionKind: null, requestPayload: {}, responsePayload: {} } },
      "diagnostics", { get: () => { asked(); throw new Error("diagnostics unavailable"); } });
    const f = rail({ refusalCodes: [CODE], port: { execute: async () => execution } });
    expect((await f.start()).execution).toBe(execution);
    expect(f.recorded.mock.calls).toEqual(event({ stage: "dispatch", reason: "unclassified", attemptId: ATTEMPT }));
    expect(asked).not.toHaveBeenCalled();
  });

  it("names the purpose that the payment started with", async () => {
    const own: { purpose: string } = { ...request };
    const f = rail({ prepare: () => { own.purpose = "recovery"; throw new Error("x"); } });
    await expect(f.startWith(own)).rejects.toThrow("x");
    expect(f.recorded.mock.calls).toEqual(event({ stage: "prepare", reason: "unclassified" }));
  });

  it("stays silent for a start, an answered decline and an attempt in flight", async () => {
    for (const execution of [started, { ...started, outcome: { kind: "decline" as const, refusal: { ...refusal } } }]) {
      const f = rail({ port: { execute: async () => execution } });
      await f.start();
      expect(f.recorded).not.toHaveBeenCalled();
    }
    const execute = vi.fn(async () => started);
    const busy = rail({ port: { execute }, prepare: () => rail().row(true) });
    await expect(busy.start()).rejects.toThrow("provider_attempt_in_flight");
    expect(busy.recorded).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it("writes one error line without a recorder", async () => {
    const written = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(rail({ recorder: null, refusalCodes: [CODE], port: { execute: raise(new Error(CODE)) } }).start()).rejects.toThrow(CODE);
    expect(written.mock.calls).toEqual([["provider_payment_start_failed",
      `{"stage":"dispatch","reason":"${CODE}","purpose":"initial","attemptId":"${ATTEMPT}"}`]]);
  });

  it("keeps the thrown value whatever it is and whatever the recorder does", async () => {
    const rejected: unknown[] = [], onRejection = (error: unknown) => { rejected.push(error); };
    process.on("unhandledRejection", onRejection);
    try {
      const asked = vi.fn();
      const proxy = new Proxy(new Error("x"), { get: () => { asked(); return undefined; } });
      const unreadable = Object.defineProperty(new Error(), "message", { get: () => { asked(); throw new Error("no"); } });
      for (const thrown of [undefined, "text", proxy, unreadable, new Error("x")]) {
        for (const recorder of [undefined, raise(new Error("sink_down")), async () => { throw new Error("sink_down"); }, () => new Promise<void>(() => {})]) {
          const f = rail({ recorder: recorder as Recorder | undefined, port: { execute: raise(thrown) } });
          const outcome = await f.start().then(() => ({ settled: true }), (error: unknown) => ({ error }));
          expect("error" in outcome && Object.is(outcome.error, thrown)).toBe(true);
          if (!recorder) expect(f.recorded.mock.calls).toEqual(event({ stage: "dispatch", reason: "unclassified", attemptId: ATTEMPT }));
        }
      }
      expect(asked).not.toHaveBeenCalled();
      vi.spyOn(console, "error").mockImplementation(() => { throw new Error("closed"); });
      await expect(rail({ recorder: null, port: { execute: raise(new Error("mine")) } }).start()).rejects.toThrow("mine");
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(rejected).toEqual([]);
    } finally { process.off("unhandledRejection", onRejection); }
  });

  it("uses only plain names from the declared list and survives a bad one", async () => {
    const broken = 'PSP"}\nforged';
    for (const refusalCodes of [raise(new Error("no")), "PSP_CODE", null, [broken, 7, "a b", "sk-live-canary"]]) {
      const f = rail({ refusalCodes, port: { validateInput: raise(new Error(broken)) } });
      await expect(f.start()).rejects.toThrow("PSP");
      expect(f.recorded.mock.calls).toEqual(event({ stage: "validate", reason: "unclassified" }));
    }
  });
});
