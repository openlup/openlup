import { createHash, X509Certificate } from "node:crypto";
import { beforeAll, expect, it, vi } from "vitest";
import { aliasValue, createTpayPaymentAdapter, createTpayWebhookVerifyPort, tpayPaymentCapabilities,
  type TpayPaymentAdapterConfig } from "../../../src/payments/tpay/index.js";
import * as donorExecution from "../../../src/payments/tpay/tpayPaymentExecutionAdapter.js";
import { ProviderAttemptPreDispatchError, type TrustedProviderAttemptNoChargeFailure } from "../../../src/payments/tpay/preparedProviderAttempt.js";
import { TpayTransactionDispatchError } from "../../../src/payments/tpay/tpayDispatchFailure.js";
import { createTpayJwsFixture } from "./webhookJws.testFixtures.js";
import { projectVerifiedEvidence } from "../../../src/payments/verifiedEvidenceProjection.js";
import { createVerifiedPaymentIngress, readMethodLifecycleEvent } from "../../../src/payments/index.js";
import { createNativeRenewalCodec, createPostgresProviderRenewalBinding, createPostgresRenewalSettlementPort } from "../../../src/subscriptions/index.js";
import { createPostgresProviderPaymentRail } from "../../../src/payments/postgresProviderRail.js";
import type { PaymentAdapterCapabilities, PaymentAttemptPort, TransientSecret } from "../../../src/payments/contracts/index.js";

// The factory and its verifier consume this same private descriptor seam.
const descriptorOverride = vi.hoisted(() => ({ value: undefined as Readonly<PaymentAdapterCapabilities> | undefined }));
vi.mock("../../../src/payments/tpay/capabilities.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../src/payments/tpay/capabilities.js")>();
  return { get tpayPaymentCapabilities() { return descriptorOverride.value ?? actual.tpayPaymentCapabilities; } };
});

type AttemptInput = Parameters<PaymentAttemptPort["execute"]>[0];
const payer = { email: "planted-71c3@example.test", name: "Planted Person 71c3" };
const authorization = "572913" as TransientSecret;
function attemptInput(): AttemptInput {
  return { attemptRef: "attempt-1", intentRef: "intent-1", fingerprint: "fingerprint-1", providerIdempotencyKey: "key-1",
    money: { amountMinor: 2599, currency: "PLN" }, mode: "test", purpose: "initial", payer,
    methodSelection: { family: "bank-redirect", channelRef: "42" } };
}
function dispatchConfig(declined = false) {
  const good = config();
  const fetch = vi.fn(async (url: string, _init?: Parameters<TpayPaymentAdapterConfig["http"]["fetchImpl"]>[1]) => ({
    ok: true, status: 200, text: async () => "", json: async () => url.endsWith("/oauth/auth")
      ? { access_token: "fixture", expires_in: 7200 }
      : url.endsWith("/transactions") ? { transactionId: "api-1", title: "TR-1", status: "pending",
        transactionPaymentUrl: "https://example.test/pay", payments: { errors: declined
          ? [{ errorCode: "unknown", errorMessage: `${payer.email} ${payer.name} ${authorization}` }] : [] } }
      : { payments: { attempts: [] } },
  }));
  good.http.fetchImpl = fetch;
  return { good, fetch, request: () => JSON.parse(fetch.mock.calls.find(([url]) => url.endsWith("/transactions"))![1]!.body!) };
}
function expectRedacted(result: unknown) {
  for (const value of [payer.email, payer.name, authorization]) expect(JSON.stringify(result)).not.toContain(value);
  expect(result).not.toHaveProperty("requestPayload");
  expect(result).not.toHaveProperty("responsePayload");
}

let fixture: ReturnType<typeof createTpayJwsFixture>;
let instant: number;
beforeAll(() => {
  fixture = createTpayJwsFixture(7);
  instant = Date.parse(new X509Certificate(fixture.signingCertificatePem).validFrom) / 1000 + 10;
});
const prefix = "https://secure.sandbox.tpay.com/";
function config(): TpayPaymentAdapterConfig {
  return { http: { baseUrl: "https://api.example.test", clientId: "synthetic-client", clientSecret: "synthetic-secret",
    fetchImpl: vi.fn(async () => { throw Error("unexpected dispatch"); }) },
  notification: { rootCertificatePem: fixture.rootCertificatePem, allowedCertificateUrlPrefix: prefix,
    resolveCertificate: vi.fn(async () => fixture.signingCertificatePem) },
  urls: { notificationUrl: "https://example.test/notify", successUrl: "https://example.test/ok", errorUrl: "https://example.test/error" },
  modelOActivationEnabled: true, mode: "test", clock: () => instant };
}
const body = (status = "TRUE", extra = "") => `tr_id=TR-1&tr_status=${status}&tr_amount=25.99&tr_paid=25.99&tr_currency=PLN${extra}`;
function verify(adapter: ReturnType<typeof createTpayPaymentAdapter>, rawBody = body(), iat?: number, receivedAt = new Date(instant * 1000).toISOString()) {
  return adapter.verifyPort.verifyAndNormalize({ rawBody: Buffer.from(rawBody),
    headers: { "X-JWS-Signature": fixture.signature(rawBody, undefined, iat) }, receivedAt });
}

it("requires root/prefix/resolver configuration and refuses invalid prefixes before I/O", () => {
  const good = config();
  expect(() => createTpayPaymentAdapter(good)).not.toThrow();
  for (const notification of [undefined, { ...good.notification, rootCertificatePem: undefined },
    { ...good.notification, allowedCertificateUrlPrefix: undefined }, { ...good.notification, resolveCertificate: undefined },
    { ...good.notification, allowedCertificateUrlPrefix: "http://example.test/" },
    { ...good.notification, allowedCertificateUrlPrefix: "https://example.test" }]) {
    expect(() => createTpayPaymentAdapter({ ...good, notification } as TpayPaymentAdapterConfig)).toThrow();
  }
  expect(good.http.fetchImpl).not.toHaveBeenCalled();
});
it("declares only the witnessed market, Model O, observations and no exact absence or close", () => {
  const adapter = createTpayPaymentAdapter(config());
  expect(adapter.capabilities).toEqual(tpayPaymentCapabilities);
  for (const value of [tpayPaymentCapabilities, tpayPaymentCapabilities.captureFlows,
    ...tpayPaymentCapabilities.captureFlows, ...tpayPaymentCapabilities.captureFlows.map(flow => flow.methodFamilies),
    tpayPaymentCapabilities.supportedCurrencies, tpayPaymentCapabilities.payerContext,
    tpayPaymentCapabilities.methodHealth, tpayPaymentCapabilities.terminalOutcomeReporting]) expect(Object.isFrozen(value)).toBe(true);
  expect(adapter.capabilities.supportedCurrencies).toEqual(["PLN"]);
  expect(adapter.capabilities.assessMandate({ recurringModel: "O" })).toEqual({ chargeable: true });
  for (const recurringModel of ["M", undefined, "unknown"]) expect(adapter.capabilities.assessMandate({ recurringModel }).chargeable).toBe(false);
  expect(adapter.absencePort).toBeUndefined(); expect(adapter.readbackPort.close).toBeUndefined();
  expect(adapter.capabilities.refundCreate).toBe("unsupported");
  expect(adapter.capabilities.authorizationCaptureSplit).toBe("unsupported");
  expect(adapter.capabilities.captureFlows.map(flow => flow.kind)).toEqual(["bank_redirect", "one_time_code"]);
});
it("dispatches a bank redirect with the selected channel and transient payer", async () => {
  const { good, fetch, request } = dispatchConfig();
  const adapter = createTpayPaymentAdapter(good);
  adapter.attemptPort.validateInput(attemptInput());
  expect(fetch).not.toHaveBeenCalled();
  const result = await adapter.attemptPort.execute(attemptInput());
  expect(result).toMatchObject({ outcome: { kind: "attempt", status: "processing" },
    dispatch: { kind: "dispatched", providerPaymentRef: "api-1" }, handoff: { kind: "redirect", url: "https://example.test/pay" },
    persistence: { providerSessionId: "api-1", nextActionKind: "redirect", customerProviderRef: null, paymentMethodRef: null } });
  expect(JSON.stringify(result.persistence)).not.toContain("https://example.test/pay");
  expect(request()).toMatchObject({ payer, hiddenDescription: "intent-1", description: "intent-1", amount: 25.99,
    currency: "PLN", pay: { channelId: "42" } });
  expectRedacted(result); expectRedacted(result.diagnostics);
});
it.each([undefined, "", "  \t "])("dispatches a one-time code with a neutral label for payer name %s", async name => {
  const { good, request } = dispatchConfig();
  const result = await createTpayPaymentAdapter(good).attemptPort.execute({ ...attemptInput(), payer: { email: payer.email, name },
    methodSelection: { family: "one-time-code" }, customerAuthorization: authorization });
  expect(result).toMatchObject({ dispatch: { kind: "dispatched", providerPaymentRef: "api-1" } });
  expect(result.handoff).toBeUndefined();
  expect(request()).toMatchObject({ payer: { email: payer.email, name: "Customer" }, pay: { groupId: 150, blikPaymentData: { blikToken: authorization } } });
  expectRedacted(result); expectRedacted(result.diagnostics);
});
it("dispatches an unattended Model O alias with explicit transient payer", async () => {
  const { good, request } = dispatchConfig();
  const result = await createTpayPaymentAdapter(good).attemptPort.execute({ ...attemptInput(), purpose: "renewal-unattended",
    methodSelection: undefined, storedMethod: { reference: "alias-1", mandate: { recurringModel: "O" } } });
  expect(result).toMatchObject({ outcome: { kind: "attempt" }, dispatch: { kind: "dispatched", providerPaymentRef: "api-1" } });
  expect(result.handoff).toBeUndefined();
  expect(request()).toMatchObject({ payer, pay: { blikPaymentData: { type: 2,
    aliases: { value: "alias-1", type: "PAYID", noDelay: true, recommendedAuthLevel: "NOCONFREQ" } } } });
  expectRedacted(result); expectRedacted(result.diagnostics);
});
it("renewal refused after creation resolves through readback", async () => {
  const good = config();
  const fetch = vi.fn(async (url: string, _init?: Parameters<TpayPaymentAdapterConfig["http"]["fetchImpl"]>[1]) => {
    const response = url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
      : url.endsWith("/transactions") ? { transactionId: "api-1", title: "TR-1", status: "pending", payments: {} }
      : url.endsWith("/transactions/api-1") ? { transactionId: "api-1", title: "TR-1", status: "failed",
        amount: "25.99", paidAmount: "0.00", currency: "PLN", payer,
        payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "101",
          paymentErrorMessage: `${payer.email} ${payer.name} ${authorization}` }] } }
      : null;
    if (!response) throw new Error("unexpected dispatch");
    return { ok: true, status: 200, text: async () => JSON.stringify(response), json: async () => response };
  });
  good.http.fetchImpl = fetch;
  const adapter = createTpayPaymentAdapter(good);
  const input = { ...attemptInput(), purpose: "renewal-unattended" as const,
    methodSelection: undefined, storedMethod: { reference: "alias-1", mandate: { recurringModel: "O" } } };
  const created = await adapter.attemptPort.execute(input);
  expect(created).toMatchObject({ outcome: { kind: "attempt", status: "processing" },
    dispatch: { kind: "dispatched", providerPaymentRef: "api-1" } });
  expect(created.handoff).toBeUndefined();
  expectRedacted(created); expectRedacted(created.diagnostics);
  if (created.dispatch.kind !== "dispatched") throw new Error("expected dispatched renewal");
  const identity = { provider: "tpay", providerPaymentRef: created.dispatch.providerPaymentRef,
    intentRef: input.intentRef, attemptRef: input.attemptRef };
  const result = await adapter.readbackPort.readPayment({ identity, expectedMoney: input.money, purpose: "recovery" });
  expect(result).toMatchObject({ kind: "failed", purpose: "recovery", observedMoney: input.money,
    refusal: { code: "hard_do_not_retry", adviceCode: "do_not_try_again" },
    providerOccurredAt: "2026-08-12T10:00:00.000Z" });
  expect(result.identity).toBe(identity); expect(result.expectedMoney).toBe(input.money);
  expectRedacted(result);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["https://api.example.test/oauth/auth",
    "https://api.example.test/transactions", "https://api.example.test/transactions/api-1"]);
  expect(good.notification.resolveCertificate).not.toHaveBeenCalled();
});
it("refuses missing payer before any dispatch, including unattended attempts", async () => {
  const good = config(); const adapter = createTpayPaymentAdapter(good);
  for (const purpose of ["initial", "renewal-unattended"] as const) {
    const input = { ...attemptInput(), purpose, payer: undefined, storedMethod: { reference: "alias-1", mandate: { recurringModel: "O" } } };
    expect(() => adapter.attemptPort.validateInput(input)).toThrow("Invalid payment input");
    const result = await adapter.attemptPort.execute(input);
    expect(result).toMatchObject({ outcome: { kind: "decline", refusal: { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] } },
      dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason: { code: "fix_and_retry_customer_action" } } } });
    expectRedacted(result);
  }
  expect(good.http.fetchImpl).not.toHaveBeenCalled();
});
it("refuses missing channel or authorization and unsupported families before dispatch", async () => {
  const good = config(); const adapter = createTpayPaymentAdapter(good);
  for (const methodSelection of [{ family: "bank-redirect" }, { family: "one-time-code" }, { family: "card" }, { family: "wallet" }, undefined] as const) {
    const input = { ...attemptInput(), methodSelection };
    expect(() => adapter.attemptPort.validateInput(input)).toThrow();
    const reason = { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] };
    expect(await adapter.attemptPort.execute(input)).toEqual({ outcome: { kind: "decline", refusal: reason },
      dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason } }, diagnostics: {} });
  }
  for (const patch of [{ mode: "live" }, { purpose: "unsupported" }, { money: { amountMinor: 2599, currency: "EUR" } }]) {
    // Host misconfiguration still throws when customer context is also absent.
    for (const payer of [attemptInput().payer, undefined]) {
      const input = { ...attemptInput(), ...patch, payer } as AttemptInput;
      expect(() => adapter.attemptPort.validateInput(input)).toThrow("Unsupported payment input");
      await expect(adapter.attemptPort.execute(input)).rejects.toThrow("Unsupported payment input");
    }
  }
  expect(good.http.fetchImpl).not.toHaveBeenCalled();
  expect(good.notification.resolveCertificate).not.toHaveBeenCalled();
});
it.each(["M", undefined, "unknown"])("refuses mandate model %s before dispatch", async recurringModel => {
  const good = config(); const adapter = createTpayPaymentAdapter(good);
  const input = { ...attemptInput(), purpose: "renewal-unattended" as const,
    storedMethod: { reference: "alias-1", mandate: { recurringModel } } };
  expect(() => adapter.attemptPort.validateInput(input)).toThrow();
  expect(await adapter.attemptPort.execute(input)).toMatchObject({ outcome: { kind: "decline" },
    dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch" } } });
  expect(good.http.fetchImpl).not.toHaveBeenCalled();
});
it("keeps provider refusal prose and payer out of the complete returned decline envelope", async () => {
  const { good } = dispatchConfig(true);
  const result = await createTpayPaymentAdapter(good).attemptPort.execute({ ...attemptInput(),
    methodSelection: { family: "one-time-code" }, customerAuthorization: authorization });
  expect(result).toMatchObject({ outcome: { kind: "decline", refusal: { code: "indeterminate" } },
    dispatch: { kind: "dispatched", providerPaymentRef: "api-1" },
    persistence: { providerSessionId: "api-1", declineReason: "unknown", responsePayload: { providerErrorCodes: ["unknown"] } } });
  expect(result.handoff).toBeUndefined();
  expectRedacted(result); expectRedacted(result.diagnostics);
});
it("finalizes dispatched redirects, declines and pre-dispatch refusals through createPostgresProviderPaymentRail without leaking transient data", async () => {
  const intentId = "11111111-1111-4111-8111-111111111111";
  const attemptId = "22222222-2222-4222-8222-222222222222";
  for (const mode of ["redirect", "decline", "oauth-fail"] as const) {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const executor = {
      async query(text: string, values: unknown[] = []) {
        calls.push({ text, values });
        const status = text.includes("prepare") ? "created" : values[7];
        return {
          rows: [{
            response: {
              paymentAttempt: {
                id: attemptId,
                status,
                replayed: false,
                providerAttemptId: text.includes("prepare") ? null : values[5],
                providerSessionId: text.includes("prepare") ? null : values[6],
                nextActionKind: text.includes("prepare") ? null : values[8],
              },
            },
          }],
        };
      },
    };
    const { good } = dispatchConfig(mode === "decline");
    if (mode === "oauth-fail") {
      good.http.fetchImpl = vi.fn(async () => ({
        ok: false, status: 400, text: async () => JSON.stringify({ result: "failed" }), json: async () => ({ result: "failed" }),
      }));
    }
    const rail = createPostgresProviderPaymentRail({
      executor,
      adapter: createTpayPaymentAdapter(good),
      mode: "test",
      truth: { contractVersion: "payment.truth.v1", provider: "tpay", providerReference: "test-ref", environment: "test" },
      resolveMethodOwner: async () => null,
      resolveSavedMethodOwner: async () => null,
    });
    const input = mode === "redirect"
      ? { ...attemptInput(), intentRef: intentId }
      : { ...attemptInput(), intentRef: intentId, methodSelection: { family: "one-time-code" as const }, customerAuthorization: authorization };
    const { execution, attempt } = await rail.execute(input);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.text).toContain("payment_provider_attempt_prepare");
    expect(calls[1]!.text).toContain("payment_provider_attempt_finalize");
    if (mode === "redirect") {
      expect(execution.dispatch).toEqual({ kind: "dispatched", providerPaymentRef: "api-1" });
      expect(attempt).toMatchObject({ providerAttemptId: "api-1", providerSessionId: "api-1", status: "processing", nextActionKind: "redirect" });
    } else {
      expect(execution.outcome.kind).toBe("decline");
      expect(attempt.status).toBe("processing");
    }
    const serialized = JSON.stringify(calls.map(c => c.values));
    for (const sensitive of [payer.email, payer.name, authorization, "https://example.test/pay"]) {
      expect(serialized).not.toContain(sensitive);
    }
  }
});
const trustedFailures: TrustedProviderAttemptNoChargeFailure[] = [
  { phase: "oauth", code: "tpay_oauth_failed", dispatchState: "not_dispatched" },
  { phase: "oauth", code: "tpay_oauth_timeout", dispatchState: "not_dispatched" },
  { phase: "oauth", code: "tpay_oauth_invalid_response", dispatchState: "not_dispatched" },
  { phase: "transaction_dispatch", code: "tpay_request_encode_failed", dispatchState: "not_dispatched" },
  { phase: "transaction_dispatch", code: "tpay_request_deadline_exhausted", dispatchState: "not_dispatched" },
  { phase: "response_decode", code: "tpay_request_refused", dispatchState: "refused" },
];
it.each(trustedFailures)("maps trusted $code to exact no-dispatch without leaking transient input", async failure => {
  const error = new ProviderAttemptPreDispatchError(failure);
  const spy = vi.spyOn(donorExecution, "createTpayPaymentExecutionAdapter").mockReturnValueOnce({
    validateInput: () => {}, execute: async () => { throw error; },
  });
  let adapter;
  try { adapter = createTpayPaymentAdapter(config()); } finally { spy.mockRestore(); }
  const result = await adapter.attemptPort.execute({ ...attemptInput(),
    methodSelection: { family: "one-time-code" }, customerAuthorization: authorization });
  const reason = failure.dispatchState === "refused"
    ? { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] }
    : { code: "soft_retryable", hints: ["transient"] };
  expect(result).toEqual({ outcome: { kind: "decline", refusal: reason },
    dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason } }, diagnostics: {} });
  expectRedacted(result);
});
it("maps real OAuth failures and provider document refusals without returning provider prose", async () => {
  for (const failOAuth of [true, false]) {
    const good = config();
    const fetch = vi.fn(async (url: string) => {
      const oauth = url.endsWith("/oauth/auth");
      const payload = oauth && !failOAuth ? { access_token: "fixture", expires_in: 7200 }
        : { result: "failed", errors: [{ errorCode: "not_valid", fieldName: "payer.email",
          errorMessage: `${payer.email} ${payer.name} ${authorization}` }] };
      return { ok: oauth && !failOAuth, status: oauth && !failOAuth ? 200 : 400,
        text: async () => JSON.stringify(payload), json: async () => payload };
    });
    good.http.fetchImpl = fetch;
    const result = await createTpayPaymentAdapter(good).attemptPort.execute({ ...attemptInput(),
      methodSelection: { family: "one-time-code" }, customerAuthorization: authorization });
    const reason = failOAuth ? { code: "soft_retryable", hints: ["transient"] }
      : { code: "fix_and_retry_customer_action", hints: ["dataInvalid"] };
    expect(result).toEqual({ outcome: { kind: "decline", refusal: reason },
      dispatch: { kind: "notDispatched", evidence: { exact: true, phase: "before-dispatch", reason } }, diagnostics: {} });
    expect(fetch).toHaveBeenCalledTimes(failOAuth ? 1 : 2);
    expectRedacted(result);
  }
});
it("propagates ambiguous and lookalike errors unchanged", async () => {
  for (const error of [new TpayTransactionDispatchError({ phase: "transaction_dispatch",
    code: "tpay_transport_failed", dispatchState: "unknown" }),
    Object.assign(new Error("untrusted"), trustedFailures[0])]) {
    const spy = vi.spyOn(donorExecution, "createTpayPaymentExecutionAdapter").mockReturnValueOnce({
      validateInput: () => {}, execute: async () => { throw error; },
    });
    let adapter;
    try { adapter = createTpayPaymentAdapter(config()); } finally { spy.mockRestore(); }
    await expect(adapter.attemptPort.execute(attemptInput())).rejects.toBe(error);
  }
});
it("keeps an actual transaction transport loss ambiguous", async () => {
  const good = config();
  good.http.fetchImpl = vi.fn(async url => {
    if (!url.endsWith("/oauth/auth")) throw new Error("transport lost");
    return { ok: true, status: 200, text: async () => "", json: async () => ({ access_token: "fixture", expires_in: 7200 }) };
  });
  await expect(createTpayPaymentAdapter(good).attemptPort.execute(attemptInput())).rejects.toMatchObject({
    name: "TpayTransactionDispatchError", dispatchState: "unknown", code: "tpay_transport_failed",
  });
});
it("verifies exact signed bytes and retains null provider time without a signed assertion", async () => {
  const adapter = createTpayPaymentAdapter(config());
  expect(await verify(adapter)).toMatchObject({ kind: "money", outcome: "succeeded", providerEventId: "TR-1:succeeded",
    providerOccurredAt: null, money: { amountMinor: 2599, currency: "PLN" } });
  const rawBody = body();
  expect(await adapter.verifyPort.verifyAndNormalize({ rawBody: Buffer.from(rawBody + " "),
    headers: { "x-jws-signature": fixture.signature(rawBody) }, receivedAt: new Date().toISOString() })).toEqual({ kind: "refusal", reason: "signature" });
});
it.each(["expired", "not-yet-valid"])("refuses %s signing/root certificates as signature", async direction => {
  const cert = new X509Certificate(fixture.signingCertificatePem);
  const current = direction === "expired" ? Date.parse(cert.validTo) / 1000 + 1 : Date.parse(cert.validFrom) / 1000 - 1;
  const adapter = createTpayPaymentAdapter({ ...config(), clock: () => current });
  expect(await verify(adapter)).toEqual({ kind: "refusal", reason: "signature" });
});
it("checks the trust anchor validity window", async () => {
  const cert = new X509Certificate(fixture.rootCertificatePem);
  const adapter = createTpayPaymentAdapter({ ...config(), clock: () => Date.parse(cert.validTo) / 1000 + 1 });
  expect(await verify(adapter)).toEqual({ kind: "refusal", reason: "signature" });
});
it("checks signed notification age and preserves the asserted time", async () => {
  const adapter = createTpayPaymentAdapter({ ...config(), notification: { ...config().notification, maxNotificationAgeSeconds: 60 } });
  expect(await verify(adapter, body(), instant - 60)).toMatchObject({ kind: "money", providerOccurredAt: new Date((instant - 60) * 1000).toISOString() });
  expect(await verify(adapter, body(), instant - 61)).toEqual({ kind: "refusal", reason: "stale" });
  expect(await verify(adapter, body(), instant - 61, "invalid")).toEqual({ kind: "refusal", reason: "malformed" });
});
it("bounds future signed issue time at the default and configured clock skew", async () => {
  for (const skew of [undefined, 0, 60]) {
    const good = config();
    good.notification.maxClockSkewSeconds = skew;
    const adapter = createTpayPaymentAdapter(good);
    const limit = skew ?? 300;
    expect(await verify(adapter, body(), instant + limit)).toMatchObject({ kind: "money",
      providerOccurredAt: new Date((instant + limit) * 1000).toISOString() });
    expect(await verify(adapter, body(), instant + limit + 1)).toEqual({ kind: "refusal", reason: "stale" });
  }
  for (const maxClockSkewSeconds of [-1, NaN, Infinity]) {
    const good = config(); good.notification.maxClockSkewSeconds = maxClockSkewSeconds;
    expect(() => createTpayPaymentAdapter(good)).toThrow("Invalid payment configuration");
    expect(good.http.fetchImpl).not.toHaveBeenCalled();
  }
});
it("deduplicates receipt-independent fingerprints while separating transaction outcomes", async () => {
  const adapter = createTpayPaymentAdapter(config());
  const first = await verify(adapter);
  expect(first).toMatchObject({ kind: "money", capturedAmountBasis: "provider_capture_v1" });
  expect(await verify(adapter, body(), undefined, "2030-01-01T00:00:00Z")).toEqual(first);
  expect(await verify(adapter, body("FALSE"))).toMatchObject({ kind: "refusal", reason: "malformed" });
  const failed = await verify(adapter, body("FALSE").replace("tr_paid=25.99", "tr_paid=0.00"));
  expect(failed).toMatchObject({ kind: "money", outcome: "failed", providerEventId: "TR-1:failed" });
  expect(failed).not.toHaveProperty("capturedAmountBasis");
  expect(failed).not.toEqual(first);
});
it.each(["legacy", "qualified"] as const)("keeps %s transaction identity available for delayed settlement", async dialect => {
  const good = config();
  const verifyPort = createTpayWebhookVerifyPort({ ...good.notification, clock: good.clock, eventIdentityDialect: dialect });
  const ingestPaymentEvent = vi.fn(), applyPaymentResult = vi.fn();
  const ingress = createVerifiedPaymentIngress({ provider: "tpay", verifyPort,
    paymentControlPort: { ingestPaymentEvent, applyPaymentResult } });
  const signed = (rawBody: string) => ({ rawBody: Buffer.from(rawBody),
    headers: { "x-jws-signature": fixture.signature(rawBody) }, receivedAt: new Date(instant * 1000).toISOString() });
  for (const tr_status of ["PENDING", "UNRECOGNIZED", "ERROR", "DECLINED", "ERROR:DECLINED"]) {
    for (const paymentErrorCode of tr_status === "PENDING" ? ["103", "104", "106"] : ["104"]) {
      const delivery = signed(JSON.stringify({ tr_id: "TR-1", tr_status, tr_amount: "25.99", tr_paid: "0.00",
        tr_currency: "PLN", payments: { attempts: [{ paymentErrorCode }] } }));
      expect(await ingress.receive(delivery)).toMatchObject({ status: 200, data: { skipped: "unsupported_event" } });
    }
  }
  expect(ingestPaymentEvent).not.toHaveBeenCalled();
  expect(applyPaymentResult).not.toHaveBeenCalled();
  expect(await verifyPort.verifyAndNormalize(signed(body()))).toMatchObject({
    kind: "money", outcome: "succeeded", capturedAmountBasis: "provider_capture_v1",
    providerEventId: dialect === "legacy" ? "TR-1" : "TR-1:succeeded",
  });
  expect(await verifyPort.verifyAndNormalize(signed(body("FALSE")))).toMatchObject({ kind: "refusal", reason: "malformed" });
  expect(await verifyPort.verifyAndNormalize(signed(body("FALSE").replace("tr_paid=25.99", "tr_paid=0.00"))))
    .toMatchObject({ kind: "money", outcome: "failed", providerEventId: dialect === "legacy" ? "TR-1" : "TR-1:failed" });
  expect(await verifyPort.verifyAndNormalize(signed(body("CHARGEBACK"))))
    .toMatchObject({ kind: "money", outcome: "refunded", providerEventId: dialect === "legacy" ? "TR-1:chargeback" : "TR-1:refunded" });
});
it("uses a historical fingerprint only to read a completed receipt when collected money is missing", async () => {
  const adapter = createTpayPaymentAdapter(config());
  const prior = await verify(adapter);
  if (prior.kind !== "money") throw new Error("Expected verified legacy identity");
  const rawBody = body().replace("&tr_paid=25.99", "");
  expect(await verify(adapter, rawBody)).toMatchObject({ kind: "money", money: null,
    historicalCaptureFingerprint: prior.fingerprint });
  const findCompletedHistoricalCapture = vi.fn<() => Promise<string | null>>().mockResolvedValueOnce("prior-local-event").mockResolvedValueOnce(null);
  const ingestPaymentEvent = vi.fn();
  const applyPaymentResult = vi.fn();
  const ingress = createVerifiedPaymentIngress({ provider: "tpay", verifyPort: adapter.verifyPort,
    paymentControlPort: { findCompletedHistoricalCapture, ingestPaymentEvent, applyPaymentResult } });
  const delivery = { rawBody: Buffer.from(rawBody), headers: { "x-jws-signature": fixture.signature(rawBody) },
    receivedAt: new Date(instant * 1000).toISOString() };
  expect(await ingress.receive(delivery)).toMatchObject({ status: 200, data: { replayed: true, paymentEventId: "prior-local-event" } });
  expect(await ingress.receive(delivery)).toMatchObject({ status: 503 });
  expect(ingestPaymentEvent).not.toHaveBeenCalled();
  expect(applyPaymentResult).not.toHaveBeenCalled();
});
it("carries only donor-filtered audit facts outside identity and fingerprints", async () => {
  const adapter = createTpayPaymentAdapter(config());
  const planted = { payer: "audit-payer-71c3@example.test", customerAuthorization: "audit-authorization-71c3",
    client_secret: "audit-secret-71c3", handoff: "audit-handoff-71c3", certificate: fixture.signingCertificatePem,
    failureReason: "audit-unfiltered-prose-71c3", decline_code: "audit-unfiltered-decline-71c3",
    status_description: "audit-unfiltered-status-71c3", failureEvidence: { source: "unproven-input-71c3" } };
  const transaction = { tr_id: "TR-1", tr_status: "FALSE", tr_amount: "25.99", tr_paid: "0.00", tr_currency: "PLN" };
  const clean = await verify(adapter, JSON.stringify(transaction));
  const observed = await verify(adapter, JSON.stringify({ ...transaction, ...planted }));
  expect(observed).toEqual(clean);
  expect(observed).toMatchObject({ kind: "money", providerAuditPayload: {
    provider: "tpay", eventKind: "transaction", transactionTitle: "TR-1", status: "FALSE",
    transactionAmount: "25.99", paidAmount: "0.00", currency: "PLN", testMode: null, hiddenDescription: null,
  } });
  const alias = await verify(adapter, JSON.stringify({ event: "ALIAS_UPDATE", msg_value: { value: "alias-1", type: "PAYID" }, ...planted }));
  expect(alias).toMatchObject({ kind: "method", providerAuditPayload: {
    provider: "tpay", eventKind: "blik_alias", event: "ALIAS_UPDATE", aliasType: "PAYID",
    paymentIntentId: null, aliasValuePresent: true, aliasExpirationDatePresent: false,
  } });
  const changed = await verify(adapter, body("false").replace("tr_paid=25.99", "tr_paid=0.00"));
  expect(changed).toMatchObject({ kind: "money", providerAuditPayload: { status: "false" } });
  if (clean.kind === "refusal" || changed.kind === "refusal") throw new Error("expected verified money");
  expect(changed.providerEventId).toBe(clean.providerEventId);
  expect(changed.fingerprint).toBe(clean.fingerprint);
  for (const evidence of [observed, alias]) {
    for (const value of Object.values(planted)) {
      const sensitive = typeof value === "string" ? value : value.source;
      expect(JSON.stringify(evidence)).not.toContain(JSON.stringify(sensitive).slice(1, -1));
    }
    expect(evidence).not.toHaveProperty("providerAuditPayload.failureEvidence");
    expect(evidence).not.toHaveProperty("providerAuditPayload.failureReason");
    expect(evidence).not.toHaveProperty("providerAuditPayload.decline_code");
    expect(evidence).not.toHaveProperty("providerAuditPayload.status_description");
    expect(evidence).not.toHaveProperty("providerAuditPayload.msg_value[type]");
  }
});
it("observes chargeback as full reversal with stable operation identity and original money", async () => {
  const adapter = createTpayPaymentAdapter(config());
  const raw = body("CHARGEBACK");
  const observed = await verify(adapter, raw);
  expect(observed).toMatchObject({ kind: "money", outcome: "refunded", providerEventId: "TR-1:refunded",
    refund: { kind: "full-reversal", reason: "chargeback", operationId: "TR-1:chargeback",
      originalPaymentMoney: { amountMinor: 2599, currency: "PLN" } } });
  expect(await verify(adapter, raw)).toEqual(observed);
  const currencyless = await verify(adapter, raw.replace("&tr_currency=PLN", ""));
  expect(currencyless).toMatchObject({ kind: "money", outcome: "refunded",
    money: { amountMinor: 2599, currency: adapter.capabilities.supportedCurrencies[0] },
    refund: { kind: "full-reversal", reason: "chargeback",
      originalPaymentMoney: { amountMinor: 2599, currency: adapter.capabilities.supportedCurrencies[0] } } });
  if (currencyless.kind !== "money") throw new Error("expected chargeback evidence");
  expect(projectVerifiedEvidence(currencyless, { rawBody: Buffer.from(raw), headers: {},
    receivedAt: new Date(instant * 1000).toISOString() }, "require-evidence")).toMatchObject({
    eventType: "payment.disputed", amountMinor: 2599, currency: adapter.capabilities.supportedCurrencies[0], refundKind: "full" });
  expect(await verify(adapter, raw.replace("tr_amount=25.99", "tr_amount=invalid"))).toEqual({ kind: "refusal", reason: "malformed" });
});
it.each([["ALIAS_REGISTER", "registered"], ["ALIAS_UPDATE", "updated"], ["ALIAS_UNREGISTER", "revoked"], ["ALIAS_EXPIRED", "expired"]])(
  "keeps %s as method evidence with outcome-specific identity", async (event, outcome) => {
    const adapter = createTpayPaymentAdapter(config());
    const rawBody = `event=${event}&msg_value[value]=alias-1`;
    const result = await verify(adapter, rawBody, instant - 10);
    expect(result).toMatchObject({ kind: "method", outcome, providerEventId: `${event}:alias-1:${outcome}`,
      methodRef: "alias-1", providerOccurredAt: new Date((instant - 10) * 1000).toISOString(),
      methodLifecycle: { kind: `method_${outcome}`, providerKind: "tpay", providerMethodRef: "alias-1",
        providerEventId: `${event}:alias-1`, occurredAt: new Date((instant - 10) * 1000).toISOString(), replacement: null } });
    const withoutTime = await verify(adapter, rawBody);
    expect(withoutTime).toMatchObject({ kind: "method", outcome, providerOccurredAt: null });
    expect(withoutTime).not.toHaveProperty("methodLifecycle");
    expect(await verify(adapter, rawBody, undefined, "2030-01-01T00:00:00Z")).toEqual(withoutTime);
  });
it("preserves signed alias lifecycle through M07 projection and omits it without provider time", async () => {
  const adapter = createTpayPaymentAdapter(config());
  for (const [event, kind] of [["ALIAS_REGISTER", "method_registered"], ["ALIAS_UPDATE", "method_updated"],
    ["ALIAS_UNREGISTER", "method_revoked"], ["ALIAS_EXPIRED", "method_expired"]]) {
    const rawBody = `event=${event}&msg_value[value]=alias-1`;
    for (const asserted of [instant - 10, undefined]) {
      const input = { rawBody: Buffer.from(rawBody),
        headers: { "x-jws-signature": fixture.signature(rawBody, undefined, asserted) },
        receivedAt: new Date(instant * 1000).toISOString() };
      const result = await adapter.verifyPort.verifyAndNormalize(input);
      if (result.kind !== "method") throw new Error("expected method evidence");
      const projected = projectVerifiedEvidence(result, input, "require-evidence");
      expect(projected.occurredAt).toBe(input.receivedAt);
      expect(readMethodLifecycleEvent(projected)).toEqual(asserted === undefined ? null : {
        kind, providerKind: "tpay", providerMethodRef: "alias-1", providerEventId: `${event}:alias-1`,
        occurredAt: new Date(asserted * 1000).toISOString(), replacement: null,
      });
      expect(await adapter.verifyPort.verifyAndNormalize({ ...input,
        receivedAt: new Date((instant + 30) * 1000).toISOString() })).toEqual(result);
    }
  }
});
it("refuses unsupported alias outcomes and malformed bodies without inventing money/time", async () => {
  const adapter = createTpayPaymentAdapter(config());
  expect(await verify(adapter, "event=UNRECOGNIZED&msg_value[value]=alias-1")).toEqual({ kind: "refusal", reason: "unsupported-event" });
  expect(await verify(adapter, "tr_status=TRUE")).toEqual({ kind: "refusal", reason: "malformed" });
});
it("preserves currencyless paid money through M07 ingress so the host refuses underpayment and overpayment (L-1)", async () => {
  const adapter = createTpayPaymentAdapter(config());
  for (const paid of ["10.00", "30.00"]) {
    const rawBody = `tr_id=TR-1&tr_status=TRUE&tr_amount=25.99&tr_paid=${paid}`;
    let event: Parameters<Parameters<typeof createVerifiedPaymentIngress>[0]["paymentControlPort"]["ingestPaymentEvent"]>[0] | undefined;
    let settled = false;
    const apply = vi.fn(async () => {
      // Mirrors the host apply_result positive-amount guard in the baseline schema.
      if (event?.amountMinor != null && event.amountMinor > 0 && event.amountMinor !== 2599) {
        throw new Error("payment_control_result_amount_mismatch");
      }
      settled = true;
      return { replayed: false };
    });
    const ingress = createVerifiedPaymentIngress({ provider: "tpay", verifyPort: adapter.verifyPort,
      paymentControlPort: { ingestPaymentEvent: async observed => {
        event = observed;
        return { paymentEventId: "event-1", paymentIntentId: "intent-1", paymentAttemptId: "attempt-1", replayed: false };
      }, applyPaymentResult: apply } });
    const result = await ingress.receive({ rawBody: Buffer.from(rawBody),
      headers: { "x-jws-signature": fixture.signature(rawBody) }, receivedAt: new Date(instant * 1000).toISOString() });
    expect(settled).toBe(false);
    expect(result).toMatchObject({ status: 503 });
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ resultStatus: "succeeded" }));
    expect(event).toMatchObject({ eventType: "payment.succeeded", amountMinor: Math.round(Number(paid) * 100),
      currency: adapter.capabilities.supportedCurrencies[0] });
  }
});
it("binds exact paid currencyless success to the adapter's declared currency (L-1)", async () => {
  const adapter = createTpayPaymentAdapter(config());
  expect(await verify(adapter, body().replace("&tr_currency=PLN", ""))).toMatchObject({ kind: "money", outcome: "succeeded",
    money: { amountMinor: 2599, currency: adapter.capabilities.supportedCurrencies[0] } });
});
it("refuses currencyless money when the factory descriptor declares multiple currencies (L-1)", async () => {
  descriptorOverride.value = Object.freeze({ ...tpayPaymentCapabilities, supportedCurrencies: Object.freeze(["PLN", "EUR"]) });
  try {
    const adapter = createTpayPaymentAdapter(config());
    const result = await verify(adapter, body().replace("&tr_currency=PLN", ""));
    // Assert the behavior first so swapping the old index demonstrates its unsafe success.
    expect(result).toEqual({ kind: "refusal", reason: "malformed" });
    expect(adapter.capabilities).toBe(descriptorOverride.value);
    expect(adapter.capabilities.supportedCurrencies).toEqual(["PLN", "EUR"]);
  } finally { descriptorOverride.value = undefined; }
});
it("refuses mode mismatch, missing signature and forbidden certificate resolution", async () => {
  const good = config(); const adapter = createTpayPaymentAdapter(good);
  expect(await verify(adapter, body("TRUE", "&test_mode=0"))).toEqual({ kind: "refusal", reason: "unsupported-event" });
  expect(await adapter.verifyPort.verifyAndNormalize({ rawBody: Buffer.from(body()), headers: {}, receivedAt: "invalid" })).toEqual({ kind: "refusal", reason: "signature" });
  expect(await adapter.verifyPort.verifyAndNormalize({ rawBody: Buffer.from(body()), headers: {
    "x-jws-signature": fixture.signature(body(), "https://outside.example.test/cert.pem") }, receivedAt: "invalid" })).toEqual({ kind: "refusal", reason: "signature" });
  expect(good.notification.resolveCertificate).toHaveBeenCalledTimes(1);
});

it("preserves purpose and exact identity/money checks on readback", async () => {
  const good = config();
  const response = { transactionId: "api-1", title: "TR-1", status: "correct", amount: "25.99", paidAmount: "25.99", currency: "PLN" };
  good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
    json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 } : response }));
  const adapter = createTpayPaymentAdapter(good);
  const identity = { provider: "tpay", providerPaymentRef: "api-1", intentRef: "intent", attemptRef: "attempt" };
  const expectedMoney = { amountMinor: 2599, currency: "PLN" };
  for (const purpose of ["active_checkout", "recovery"] as const) {
    const input = { identity, expectedMoney, purpose };
    const result = await adapter.readbackPort.readPayment(input);
    expect(result).toMatchObject({ kind: "succeeded", purpose, providerOccurredAt: null });
    expect(result.identity).toBe(identity); expect(result.expectedMoney).toBe(expectedMoney);
  }
  expect(await adapter.readbackPort.readPayment({ identity, expectedMoney: { ...expectedMoney, amountMinor: 1 }, purpose: "recovery" }))
    .toMatchObject({ kind: "unknown", reason: "indeterminate" });
  response.transactionId = "wrong";
  expect(await adapter.readbackPort.readPayment({ identity, expectedMoney, purpose: "recovery" })).toMatchObject({ kind: "unknown" });
  response.transactionId = "api-1"; response.amount = "invalid";
  expect(await adapter.readbackPort.readPayment({ identity, expectedMoney: { ...expectedMoney, amountMinor: 0 }, purpose: "recovery" }))
    .toMatchObject({ kind: "unknown" });
});
it("keeps a native renewal awaiting provider when collected and configured money agree but paid fields conflict", async () => {
  const good = config(), remote = "api-1", now = () => new Date(instant * 1000).toISOString();
  good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
    json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
      : { transactionId: remote, status: "correct", amount: "12.99", paidAmount: "13.99", payments: { amountPaid: "12.99" },
        currency: "PLN", date: { realization: now() } } }));
  const request = { settlementIntentId: "intent", orderId: "order", subscriptionId: "subscription",
    amountMinor: 1299, currency: "PLN", externalAttemptRef: remote };
  const executor = { query: vi.fn(async () => ({ rows: [{ id: "operation", order_id: request.orderId,
    subscription_id: request.subscriptionId, amount_minor: request.amountMinor, currency_code: request.currency, cycle_snapshot: {} }] })) };
  const truth = { dunningTemplateSlug: "dunning", recoveryUrlPath: "/recover", recoveryTemplateSlug: "recovered" };
  const paymentRail = createPostgresProviderPaymentRail({ adapter: createTpayPaymentAdapter(good), executor, truth, mode: "test",
    resolveMethodOwner: async () => null, resolveSavedMethodOwner: async () => null });
  const codec = { ...createNativeRenewalCodec(), decode: () => ({
    cycle: { status: "correlated" }, settlementChannelKey: paymentRail.provider,
  }) as ReturnType<ReturnType<typeof createNativeRenewalCodec>["decode"]> };
  const applyTerminalResult = vi.fn(), recordEvidence = vi.fn(async () => ({ reconciliationId: "recorded" }));
  const renewal = createPostgresProviderRenewalBinding({ enabled: true, channelKey: paymentRail.provider, executor, codec, now, truth,
    withTransaction: vi.fn(), settlement: db => createPostgresRenewalSettlementPort(db, codec), search: async () => [],
    paymentRail: { ...paymentRail,
      async readAttempt() {
        return { orderId: request.orderId, intentStatus: "processing", settlementStatus: applyTerminalResult.mock.calls.length ? "settled" : "created",
          amountMinor: request.amountMinor, currency: request.currency, requestPayload: {}, responsePayload: {},
          paymentAttempt: { id: "attempt", paymentIntentId: request.settlementIntentId, paymentId: "payment", provider: paymentRail.provider,
            status: "processing", providerAttemptId: remote, providerSessionId: remote, idempotencyKey: "key" } };
      },
      reconciliation: { ...paymentRail.reconciliation, applyTerminalResult, recordEvidence },
    },
  });
  expect(await renewal.rail.readOutcome(request)).toMatchObject({ status: "unknown", disposition: "ambiguous",
    reason: "provider_capture_manual_review" });
  expect(recordEvidence).not.toHaveBeenCalled();
  expect(applyTerminalResult).not.toHaveBeenCalled();
});

it("never reports underpaid or overpaid succeeded readback with expected money (I-1/J-1)", async () => {
  for (const status of ["paid", "correct"]) {
    for (const paidAmount of ["10.00", "20.00", "30.00"]) {
      for (const purpose of ["active_checkout", "recovery"] as const) {
        const good = config();
        good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
          json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
            : { transactionId: "api-1", status, amount: "25.99", paidAmount, currency: "PLN" } }));
        const identity = { provider: "tpay", providerPaymentRef: "api-1", intentRef: "intent", attemptRef: "attempt" };
        const expectedMoney = { amountMinor: 2599, currency: "PLN" };
        const result = await createTpayPaymentAdapter(good).readbackPort.readPayment({ identity, expectedMoney, purpose });
        expect(result).toEqual({ identity, expectedMoney, purpose, kind: "unknown", reason: "indeterminate" });
        expect(result).not.toMatchObject({ kind: "succeeded", observedMoney: expectedMoney });
      }
    }
  }
});
it.each((["active_checkout", "recovery"] as const).flatMap(purpose => [
  { purpose, label: "unpaid pending", status: "pending", paidAmount: "0.00", amount: "25.99", payments: {}, kind: "pending", occurredAt: null },
  { purpose, label: "dated refusal", status: "failed", paidAmount: "0.00", amount: "25.99",
    payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "51" }] }, kind: "failed", occurredAt: "2026-08-12T10:00:00.000Z" },
  { purpose, label: "paid", status: "correct", paidAmount: "25.99", amount: "25.99", payments: {}, kind: "succeeded", occurredAt: null },
  { purpose, label: "conflicting paid fields", status: "correct", paidAmount: "26.99", amount: "25.99",
    payments: { amountPaid: "25.99" }, kind: "unknown", occurredAt: null },
  { purpose, label: "configured money mismatch", status: "pending", paidAmount: "0.00", amount: "25.98", payments: {}, kind: "unknown", occurredAt: null },
]))("reads $label using configured money for $purpose", async ({ purpose, status, paidAmount, amount, payments, kind, occurredAt }) => {
  const good = config();
  good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
    json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
      : { transactionId: "api-1", status, paidAmount, amount, currency: "PLN", payments } }));
  const identity = { provider: "tpay", providerPaymentRef: "api-1", intentRef: "intent", attemptRef: "attempt" };
  const expectedMoney = { amountMinor: 2599, currency: "PLN" };
  const result = await createTpayPaymentAdapter(good).readbackPort.readPayment({ identity, expectedMoney, purpose });
  expect(result.identity).toBe(identity);
  expect(result.expectedMoney).toBe(expectedMoney);
  expect(result).toMatchObject({ kind, purpose, ...(kind === "unknown" ? { reason: "indeterminate" }
    : { observedMoney: expectedMoney, providerOccurredAt: occurredAt }) });
  if (occurredAt !== null) {
    for (const paidAmount of ["20.00", "30.00", "25.99", "0.00", undefined]) {
      good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
        json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
          : { transactionId: "api-1", status, paidAmount, amount, currency: "PLN", payments } }));
      const reading = await createTpayPaymentAdapter(good).readbackPort.readPayment({ identity, expectedMoney, purpose });
      expect(reading).toEqual(paidAmount !== undefined && paidAmount !== "0.00"
        ? { identity, expectedMoney, purpose, kind: "unknown", reason: "indeterminate" }
        : { identity, expectedMoney, purpose, kind: "failed", observedMoney: expectedMoney, providerOccurredAt: occurredAt });
    }
  }
});
it.each(["refunded", "chargeback"].flatMap(status =>
  (["active_checkout", "recovery"] as const).flatMap(purpose => [
    { status, purpose, history: "none", payments: {} },
    { status, purpose, history: "attempt refusal", payments: { attempts: [{ paymentErrorCode: "51" }] } },
    { status, purpose, history: "error refusal", payments: { errors: [{ errorCode: "51" }] } },
  ])))("keeps $status $purpose readback with $history unknown for host manual review", async ({ status, purpose, payments }) => {
  for (const carrier of [{ status }, { status: "  ", tr_status: status.toUpperCase() }]) {
    const good = config();
    good.http.fetchImpl = vi.fn(async url => ({ ok: true, status: 200, text: async () => "",
      json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 }
        : { transactionId: "api-1", title: "TR-1", ...carrier, payments, amount: 25.99, currency: "PLN" } }));
    expect(await createTpayPaymentAdapter(good).readbackPort.readPayment({ identity: {
      provider: "tpay", providerPaymentRef: "api-1", intentRef: "intent", attemptRef: "attempt" },
    expectedMoney: { amountMinor: 2599, currency: "PLN" }, purpose })).toMatchObject({ kind: "unknown", reason: "indeterminate" });
  }
});

it("honors default openlup_ and custom aliasPrefix across Tpay adapter, execution, and standalone verifyPort", async () => {
  const intentId = "22222222-2222-4222-8222-222222222222";
  expect(aliasValue(intentId)).toBe(`openlup_${intentId}`);
  expect(aliasValue(intentId, "adopter_")).toBe(`adopter_${intentId}`);

  // Execution adapter forwards aliasPrefix into both createTransaction alias and paymentMethodRef.
  const createTransaction = vi.fn(async () => ({
    transactionId: "api-alias", title: "TR-alias", status: "pending", transactionPaymentUrl: null, payIdEligible: true, errors: [],
  }));
  const execution = donorExecution.createTpayPaymentExecutionAdapter({
    client: { createTransaction, getTransaction: vi.fn(), listPaymentChannels: vi.fn() },
    notificationUrl: "https://example.test/notify",
    successUrl: "https://example.test/ok",
    errorUrl: "https://example.test/err",
    modelOActivationEnabled: true,
    aliasPrefix: "adopter_",
  });
  const execResult = await execution.execute({
    idempotencyKey: "k1", providerIdempotencyKey: "pk1", providerRequestFingerprint: "fp1",
    paymentIntentId: intentId, orderRef: "ORD-1", amountMinor: 2599, currency: "PLN",
    mode: "subscription_cycle", saveForFutureUse: true,
    payer: { email: "buyer@example.test", name: "Buyer" },
    transientProviderInput: { provider: "tpay", flow: "blik_recurring_activation", blikToken: "123456", recurringModel: "O" },
  });
  expect(createTransaction.mock.calls[0][0].alias).toMatchObject({ value: `adopter_${intentId}`, type: "PAYID" });
  expect(execResult.paymentMethodRef).toBe(`adopter_${intentId}`);

  // Adapter & standalone verifyPort correlate only their configured aliasPrefix.
  const defaultAdapter = createTpayPaymentAdapter(config());
  const customAdapter = createTpayPaymentAdapter({ ...config(), aliasPrefix: "adopter_" });
  const customPort = createTpayWebhookVerifyPort({
    rootCertificatePem: fixture.rootCertificatePem,
    allowedCertificateUrlPrefix: prefix,
    resolveCertificate: async () => fixture.signingCertificatePem,
    aliasPrefix: "adopter_",
    clock: () => instant,
  });
  const openlupAlias = `event=ALIAS_REGISTER&msg_value[value]=openlup_${intentId}`;
  const adopterAlias = `event=ALIAS_REGISTER&msg_value[value]=adopter_${intentId}`;

  expect(await verify(defaultAdapter, openlupAlias)).toMatchObject({ kind: "method", intentRef: intentId });
  expect(await verify(defaultAdapter, adopterAlias)).toMatchObject({ kind: "method", intentRef: null });
  expect(await verify(customAdapter, adopterAlias)).toMatchObject({ kind: "method", intentRef: intentId });
  expect(await verify(customAdapter, openlupAlias)).toMatchObject({ kind: "method", intentRef: null });
  expect(await customPort.verifyAndNormalize({
    rawBody: Buffer.from(adopterAlias),
    headers: { "x-jws-signature": fixture.signature(adopterAlias) },
    receivedAt: new Date(instant * 1000).toISOString(),
  })).toMatchObject({ kind: "method", intentRef: intentId, methodRef: `adopter_${intentId}` });
  expect(() => createTpayWebhookVerifyPort({
    rootCertificatePem: fixture.rootCertificatePem,
    allowedCertificateUrlPrefix: prefix,
    aliasPrefix: "   ",
  })).toThrow("Invalid payment configuration");
});

it("supports standalone createTpayWebhookVerifyPort with lazy root cert, redirect:error, SSRF refusal, legacy dialect, and verified ingress", async () => {
  const rootUrl = "https://secure.sandbox.tpay.com/x509/test-root.pem";
  const signingUrl = "https://secure.sandbox.tpay.com/x509/test-signing.pem";
  const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.redirect !== "error") throw new Error("expected redirect:error");
    if (url === rootUrl) return new Response(fixture.rootCertificatePem);
    if (url === signingUrl) return new Response(fixture.signingCertificatePem);
    throw new Error(`unexpected url ${url}`);
  });
  vi.stubGlobal("fetch", fetchSpy);
  try {
    const port = createTpayWebhookVerifyPort({
      rootCertificateUrl: rootUrl,
      allowedCertificateUrlPrefix: prefix,
      aliasPrefix: "adopter_",
      eventIdentityDialect: "legacy",
      clock: () => instant,
    });
    const receivedAt = new Date(instant * 1000).toISOString();
    // Missing or empty signature refuses before any certificate fetch.
    expect(await port.verifyAndNormalize({ rawBody: Buffer.from(body()), headers: {}, receivedAt })).toEqual({ kind: "refusal", reason: "signature" });
    expect(await port.verifyAndNormalize({ rawBody: Buffer.from(body()), headers: { "x-jws-signature": "" }, receivedAt })).toEqual({ kind: "refusal", reason: "signature" });
    expect(fetchSpy).not.toHaveBeenCalled();

    // SSRF x5u URL refuses before fetching the untrusted certificate URL.
    const raw = body("TRUE", "&test_mode=0");
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, "https://secure.sandbox.tpay.com/x509/test.pem?next=https://evil.example") },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
    expect(fetchSpy.mock.calls).toEqual([
      [rootUrl, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) })],
    ]);

    // Valid signed notification works with default redirect:"error" fetch and legacy identity dialect (mode omitted accepts test_mode=0).
    fetchSpy.mockClear();
    const verified = await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    });
    expect(verified).toMatchObject({ kind: "money", outcome: "succeeded", providerEventId: "TR-1", providerPaymentRef: "TR-1" });
    expect(fetchSpy.mock.calls).toEqual([
      [rootUrl, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) })],
      [signingUrl, expect.objectContaining({ redirect: "error", signal: expect.any(AbortSignal) })],
    ]);

    // Legacy chargeback maps to providerEventId "TR-1:chargeback" and projects to payment.refunded even when tr_amount is omitted.
    const cbRaw = "tr_id=TR-1&tr_status=CHARGEBACK&tr_paid=25.99&tr_currency=PLN";
    const cbIngested: unknown[] = [];
    const ingress = createVerifiedPaymentIngress({
      provider: "tpay",
      verifyPort: port,
      paymentControlPort: {
        ingestPaymentEvent: async ev => {
          cbIngested.push(ev);
          return { paymentEventId: "ev-cb", paymentIntentId: "intent-1", paymentAttemptId: "attempt-1", replayed: false, occurredAt: receivedAt };
        },
        applyPaymentResult: async () => ({ replayed: false }),
      },
    });
    expect((await ingress.receive({
      rawBody: Buffer.from(cbRaw),
      headers: { "x-jws-signature": fixture.signature(cbRaw, signingUrl) },
      receivedAt,
    })).status).toBe(200);
    expect(cbIngested[0]).toMatchObject({ providerEventId: "TR-1:chargeback", eventType: "payment.refunded", refundKind: "full" });

    // Redirect error on signing certificate fetch fails closed as signature refusal.
    fetchSpy.mockImplementationOnce(async () => new Response(fixture.rootCertificatePem));
    fetchSpy.mockImplementationOnce(async () => { throw new TypeError("redirect mode is set to error"); });
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("hardens fetchTpayCertificate against non-ok body leaks, oversized Content-Length/streams, stalled streams, and stub text overflow", async () => {
  const certPrefix = "https://certs.example/x509/";
  const rootUrl = `${certPrefix}root.pem`;
  const signingUrl = `${certPrefix}signing.pem`;
  const raw = "tr_id=TR-1&tr_status=TRUE&tr_paid=25.99&tr_currency=PLN&test_mode=0";
  const receivedAt = new Date(instant * 1000).toISOString();

  const port = createTpayWebhookVerifyPort({
    rootCertificateUrl: rootUrl,
    allowedCertificateUrlPrefix: certPrefix,
    clock: () => instant,
  });

  try {
    // 1. Non-ok response (e.g., 302 stub or 502) cancels response body and fails closed.
    const cancelNonOk = vi.fn(async () => {});
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: false,
      status: 302,
      headers: new Headers(),
      body: { cancel: cancelNonOk },
    })));
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
    expect(cancelNonOk).toHaveBeenCalledTimes(1);

    // 2. Oversized Content-Length (> 64 KiB) cancels response body without reading stream.
    const cancelContentLength = vi.fn(async () => {});
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(64 * 1024 + 1) }),
      body: { cancel: cancelContentLength },
    })));
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
    expect(cancelContentLength).toHaveBeenCalledTimes(1);

    // 3. Oversized chunked stream (> 64 KiB) cancels reader early and fails closed.
    let chunkedCancelled = false;
    let chunksPulled = 0;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(32 * 1024));
      },
      cancel() {
        chunkedCancelled = true;
      },
    }), { status: 200 })));
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
    expect(chunkedCancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(4);

    // 4. Post-header stalled stream times out at 10_000 ms, cancels stream, and cleans up abort listener.
    vi.useFakeTimers();
    let stalledCancelled = false;
    let addListenerCount = 0;
    let removeListenerCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const sig = init?.signal;
      if (sig) {
        const origAdd = sig.addEventListener.bind(sig);
        const origRemove = sig.removeEventListener.bind(sig);
        vi.spyOn(sig, "addEventListener").mockImplementation((...args: Parameters<AbortSignal["addEventListener"]>) => {
          if (args[0] === "abort") addListenerCount += 1;
          return origAdd(...args);
        });
        vi.spyOn(sig, "removeEventListener").mockImplementation((...args: Parameters<AbortSignal["removeEventListener"]>) => {
          if (args[0] === "abort") removeListenerCount += 1;
          return origRemove(...args);
        });
      }
      return new Response(new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          stalledCancelled = true;
        },
      }), { status: 200 });
    }));
    const pendingVerify = port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    });
    await vi.advanceTimersByTimeAsync(10_005);
    expect(await pendingVerify).toEqual({ kind: "refusal", reason: "signature" });
    expect(stalledCancelled).toBe(true);
    expect(addListenerCount).toBe(1);
    expect(removeListenerCount).toBe(1);
    vi.useRealTimers();

    // 5. Stub response with body: undefined succeeds under 64 KiB and refuses above 64 KiB UTF-8 byte cap.
    vi.stubGlobal("fetch", vi.fn(async (url: string) => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: undefined,
      text: async () => (url === rootUrl ? fixture.rootCertificatePem : fixture.signingCertificatePem),
    })));
    expect(await port.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toMatchObject({ kind: "money", outcome: "succeeded", providerEventId: "TR-1:succeeded" });

    // Create a fresh port so lazy root cert fetch hits the oversized stub response.
    const oversizedPort = createTpayWebhookVerifyPort({
      rootCertificateUrl: rootUrl,
      allowedCertificateUrlPrefix: certPrefix,
      clock: () => instant,
    });
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: undefined,
      text: async () => "ą".repeat(33_000),
    })));
    expect(await oversizedPort.verifyAndNormalize({
      rawBody: Buffer.from(raw),
      headers: { "x-jws-signature": fixture.signature(raw, signingUrl) },
      receivedAt,
    })).toEqual({ kind: "refusal", reason: "signature" });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("enforces optional expectedMerchantId and securityCode on valid JWS webhooks and returns plain-text TRUE ack", async () => {
  const securityCode = "sec_fixture";
  const crc = "11111111-1111-4111-8111-111111111111";
  const md5sum = createHash("md5").update(`1010TR-125.99${crc}${securityCode}`).digest("hex");
  const validTx = `id=1010&tr_id=TR-1&tr_status=TRUE&tr_amount=25.99&tr_paid=25.99&tr_crc=${crc}&tr_currency=PLN&md5sum=${md5sum}&test_mode=1`;
  const otherMerchantTx = `id=9999&tr_id=TR-1&tr_status=TRUE&tr_amount=25.99&tr_paid=25.99&tr_crc=${crc}&tr_currency=PLN&md5sum=${md5sum}&test_mode=1`;
  const wrongMd5Tx = `id=1010&tr_id=TR-1&tr_status=TRUE&tr_amount=25.99&tr_paid=25.99&tr_crc=${crc}&tr_currency=PLN&md5sum=${"a".repeat(32)}&test_mode=1`;
  const validAlias = "id=1010&event=ALIAS_REGISTER&msg_value%5Bvalue%5D=openlup_11111111-1111-4111-8111-111111111111";
  const otherMerchantAlias = "id=9999&event=ALIAS_REGISTER&msg_value%5Bvalue%5D=openlup_11111111-1111-4111-8111-111111111111";

  const baseConfig = config();
  const adapter = createTpayPaymentAdapter({
    ...baseConfig,
    notification: { ...baseConfig.notification, expectedMerchantId: "1010", securityCode },
  });
  expect(await verify(adapter, validTx)).toMatchObject({
    kind: "money",
    outcome: "succeeded",
    responseBody: "TRUE",
    contentType: "text/plain; charset=utf-8",
  });
  expect(await verify(adapter, validAlias)).toMatchObject({
    kind: "method",
    outcome: "registered",
    responseBody: "TRUE",
    contentType: "text/plain; charset=utf-8",
  });
  expect(await verify(adapter, otherMerchantTx)).toEqual({ kind: "refusal", reason: "signature" });
  expect(await verify(adapter, otherMerchantAlias)).toEqual({ kind: "refusal", reason: "signature" });
  expect(await verify(adapter, wrongMd5Tx)).toEqual({ kind: "refusal", reason: "signature" });

  // Verified ingress preserves plain-text responseBody/contentType alongside JSON `data`.
  const ingress = createVerifiedPaymentIngress({
    provider: "tpay",
    verifyPort: adapter.verifyPort,
    paymentControlPort: {
      ingestPaymentEvent: async () => ({
        paymentEventId: "ev-tpay-1",
        paymentIntentId: crc,
        paymentAttemptId: "attempt-1",
        replayed: false,
      }),
      applyPaymentResult: async () => ({ replayed: false }),
    },
  });
  const ack = await ingress.receive({
    rawBody: Buffer.from(validTx),
    headers: { "x-jws-signature": fixture.signature(validTx) },
    receivedAt: new Date(instant * 1000).toISOString(),
  });
  expect(ack).toEqual({
    status: 200,
    data: { provider: "tpay", providerEventId: "TR-1:succeeded", paymentEventId: "ev-tpay-1", replayed: false },
    responseBody: "TRUE",
    contentType: "text/plain; charset=utf-8",
  });

  // Invalid empty merchant ID or security code fails configuration validation.
  expect(() => createTpayWebhookVerifyPort({
    rootCertificatePem: fixture.rootCertificatePem,
    allowedCertificateUrlPrefix: prefix,
    expectedMerchantId: "  ",
  })).toThrow("Invalid payment configuration");
  expect(() => createTpayWebhookVerifyPort({
    rootCertificatePem: fixture.rootCertificatePem,
    allowedCertificateUrlPrefix: prefix,
    securityCode: "",
  })).toThrow("Invalid payment configuration");
});

it("supports opt-in requireExplicitZeroPaidOnFailure on Tpay adapter readbackPort", async () => {
  const good = config();
  let response: Record<string, unknown> = {
    transactionId: "api-1", title: "TR-1", status: "failed", amount: "25.99", currency: "PLN",
    payments: { attempts: [{ date: "12.08.2026 12:00", paymentErrorCode: "103" }] },
  };
  good.http.fetchImpl = vi.fn(async url => ({
    ok: true,
    status: 200,
    text: async () => "",
    json: async () => url.endsWith("/oauth/auth") ? { access_token: "fixture", expires_in: 7200 } : response,
  }));
  const adapter = createTpayPaymentAdapter({ ...good, requireExplicitZeroPaidOnFailure: true });
  const input = {
    identity: { provider: "tpay", providerPaymentRef: "api-1", intentRef: "intent", attemptRef: "attempt" },
    expectedMoney: { amountMinor: 2599, currency: "PLN" },
    purpose: "recovery" as const,
    includeDiagnostic: true as const,
  };
  expect(await adapter.readbackPort.readPayment(input)).toMatchObject({
    kind: "unknown",
    reason: "indeterminate",
    diagnostic: "capture_review",
  });
  response = { ...response, paidAmount: "0.00" };
  expect(await adapter.readbackPort.readPayment(input)).toMatchObject({
    kind: "failed",
    observedMoney: { amountMinor: 2599, currency: "PLN" },
  });
});

it.each(["tr_status", "tr_amount", "tr_paid", "tr_currency", "tr_id", "test_mode", "tr_crc", "id", "md5sum",
  "paidAmount", "amountPaid", "paidAmountMinor", "tr_paid_minor", "payments[amountPaid]", "payments[paidAmount]"])(
  "refuses repeated signed form field %s after decoding names", async key => {
    const raw = body("FALSE").replace("tr_paid=25.99", "tr_paid=0.00")
      + "&" + key + "=1&%" + key.charCodeAt(0).toString(16) + key.slice(1) + "=0";
    expect(await verify(createTpayPaymentAdapter(config()), raw)).toMatchObject({
      kind: "refusal", reason: "malformed", code: "tpay_webhook_ambiguous_transaction",
    });
  },
);

it("accepts only explicitly signed test transactions on a staging verifier", async () => {
  const input = config();
  input.notification.requireVerifiedTestMode = true;
  const adapter = createTpayPaymentAdapter(input);
  for (const extra of ["", "&test_mode=0", "&test_mode=2"]) {
    expect(await verify(adapter, body("TRUE", extra))).toMatchObject({ kind: "refusal" });
  }
  expect(await verify(adapter, body("TRUE", "&test_mode=1"))).toMatchObject({ kind: "money", outcome: "succeeded" });
  const productionPrefix = "https://secure.tpay.com/x509/";
  const port = createTpayWebhookVerifyPort({ ...input.notification, mode: "test", clock: input.clock,
    allowedCertificateUrlPrefix: productionPrefix });
  const raw = body("TRUE", "&test_mode=1");
  const signedInput = { rawBody: Buffer.from(raw), receivedAt: new Date(instant * 1000).toISOString(),
    headers: { "x-jws-signature": fixture.signature(raw, productionPrefix + "signer.pem") } };
  expect(await port.verifyAndNormalize(signedInput)).toMatchObject({ kind: "money" });
  expect(await port.verifyAndNormalize({ ...signedInput, rawBody: Buffer.from(body()) })).toEqual({ kind: "refusal", reason: "signature" });
  expect(() => createTpayPaymentAdapter({ ...input, mode: "live" })).toThrow("Invalid payment configuration");
});

it("binds refund truth to the verified original and gives different operations separate identities", async () => {
  const input = config();
  const originalPaymentMoney = { amountMinor: 2599, currency: "PLN" };
  const partial = { operationId: "op-1", kind: "event-delta" as const, originalPaymentMoney,
    refundedMoney: { amountMinor: 700, currency: "PLN" } };
  const resolveRefundTruth = vi.fn(async () => ({ ...partial, providerPaymentRef: "TR-1" }));
  input.notification.resolveRefundTruth = resolveRefundTruth;
  const adapter = createTpayPaymentAdapter(input);
  await verify(adapter);
  expect(resolveRefundTruth).not.toHaveBeenCalled();
  const raw = body("CHARGEBACK");
  const first = await verify(adapter, raw);
  expect(first).toMatchObject({ kind: "money", outcome: "refunded", refund: partial });
  if (first.kind !== "money") throw Error("expected verified refund");
  expect(projectVerifiedEvidence(first, { rawBody: Buffer.from(raw), headers: {},
    receivedAt: new Date(instant * 1000).toISOString() }, "require-evidence"))
    .toMatchObject({ eventType: "payment.refunded", refundKind: "partial" });
  expect(await verify(adapter, raw)).toEqual(first);
  resolveRefundTruth.mockResolvedValueOnce({ ...partial, providerPaymentRef: "TR-1", operationId: "op-2" });
  expect(await verify(adapter, raw)).toMatchObject({ kind: "money", providerEventId: expect.not.stringMatching(/^TR-1:refunded:op-1$/u) });
  for (const conflict of [{ providerPaymentRef: "other" }, { operationId: " " },
    { refundedMoney: { amountMinor: 2600, currency: "PLN" } }, { refundedMoney: { amountMinor: 700, currency: "EUR" } },
    { originalPaymentMoney: { amountMinor: 2598, currency: "PLN" } }]) {
    resolveRefundTruth.mockResolvedValueOnce({ ...partial, providerPaymentRef: "TR-1", ...conflict });
    expect(await verify(adapter, raw)).toMatchObject({ kind: "refusal", reason: "malformed" });
  }
  resolveRefundTruth.mockRejectedValueOnce(Error("offline"));
  expect(await verify(adapter, raw)).toMatchObject({ kind: "refusal" });
});


it("projects confirmed original money and distinguishes a refund from a dispute", async () => {
  const input = config();
  const originalPaymentMoney = { amountMinor: 2599, currency: "PLN" };
  input.notification.resolveRefundTruth = async ({ providerPaymentRef }) => ({
    providerPaymentRef, originalPaymentMoney, operationId: "refund-2", kind: "full-reversal", reason: "refund",
  });
  const raw = body("CHARGEBACK");
  const adapter = createTpayPaymentAdapter(input);
  const event = await verify(adapter, raw);
  if (event.kind !== "money") throw Error("expected refund");
  expect(projectVerifiedEvidence(event, { rawBody: Buffer.from(raw), headers: {},
    receivedAt: new Date(instant * 1000).toISOString() }, "require-evidence"))
    .toMatchObject({ eventType: "payment.refunded", refundKind: "full" });
  expect(await verify(adapter, raw.replace("tr_amount=25.99", "tr_amount=10.00"))).toMatchObject({ kind: "refusal" });
  expect(await verify(adapter, raw.replace("tr_amount=25.99", "tr_amount=2.599e1"))).toMatchObject({ kind: "refusal" });
});
