import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createStripePaymentAdapter, createStripePaymentReconciliationProvider, createStripeWebhookVerifyPort,
  stripePaymentCapabilities, stripePaymentElementCsp, type StripePaymentAdapterConfig } from "../../../src/payments/stripe/index.js";
import { mapStripeIntent, mapSetupIntent } from "../../../src/payments/stripe/intentMapper.js";
import { projectVerifiedEvidence } from "../../../src/payments/verifiedEvidenceProjection.js";
import { createVerifiedPaymentIngress, readMethodLifecycleEvent } from "../../../src/payments/index.js";

const timestamp = 1_800_000_000;
const methodCases = [
  ["payment_method.attached", "registered", "method_registered"],
  ["payment_method.automatically_updated", "updated", "method_updated"],
  ["payment_method.detached", "revoked", "method_revoked"],
] as const;
const request = { attemptRef: "attempt-a", intentRef: "intent-a", fingerprint: "host-fingerprint",
  providerIdempotencyKey: "host-key", money: { amountMinor: 2599, currency: "EUR" }, mode: "test" as const, purpose: "initial" as const };
function subject(intent = { id: "pi_fixture", status: "requires_action", amount: 2599, currency: "eur", client_secret: "transient_fixture" }) {
  const client = { createPaymentIntent: vi.fn(async () => intent), retrievePaymentIntent: vi.fn(async () => intent) };
  const config: StripePaymentAdapterConfig = { client, mode: "test", supportedCurrencies: ["EUR"], webhookSigningSecrets: ["fixture"], clock: () => timestamp };
  return { client, config, adapter: createStripePaymentAdapter(config) };
}
function event(type: string, object: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return { id: "evt_fixture", type, created: timestamp, data: { object: { id: "pi_fixture", amount: 2599, amount_received: type === "payment_intent.payment_failed" ? 0 : 2599, currency: "eur", ...object } }, ...extra };
}
function signed(raw: unknown, at = timestamp, key = "fixture") {
  const rawBody = Buffer.from(typeof raw === "string" ? raw : JSON.stringify(raw));
  const digest = createHmac("sha256", key).update(`${at}.`).update(rawBody).digest("hex");
  return { rawBody, headers: { "Stripe-Signature": `t=${at},v1=${digest}` }, receivedAt: "2026-10-21T10:00:00Z" };
}

describe("opt-in payment factory", () => {
  it("forwards host identity/key bytes, keeps the secret only in handoff, and makes no construction calls", async () => {
    const { adapter, client } = subject();
    expect(client.createPaymentIntent).not.toHaveBeenCalled();
    const result = await adapter.attemptPort.execute(request);
    expect(client.createPaymentIntent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 2599, currency: "eur",
      metadata: { source: "openlup.payment-control", paymentIntentId: "intent-a", orderRef: "intent-a", providerRequestFingerprint: "host-fingerprint", providerFlow: "one_time_payment" } }), { idempotencyKey: "host-key" });
    expect(result).toMatchObject({ outcome: { kind: "attempt", status: "requires_action" }, dispatch: { kind: "dispatched", providerPaymentRef: "pi_fixture" },
      handoff: { kind: "client-confirmed", payload: "transient_fixture" }, diagnostics: { webhookExpected: true, recoveryRequired: false } });
    expect(JSON.stringify(result.diagnostics)).not.toContain("transient_fixture");
    expect(result.persistence).toMatchObject({ providerSessionId: "pi_fixture", nextActionKind: "sca_required",
      requestPayload: { providerIdempotencyKey: "host-key", providerRequestFingerprint: "host-fingerprint", orderRef: "intent-a" },
      responsePayload: { providerStatus: "requires_action" } });
    expect(JSON.stringify(result.persistence)).not.toContain("transient_fixture");
  });
  const paymentScope = { installationRef: "installation-a", accountRef: "acct_fixture", providerKey: "stripe",
    channelKey: "stripe", methodKey: "card", mode: request.mode, currency: request.money.currency };
  it("preserves unscoped create bytes and handoff on an account client interleaved with a scoped create", async () => {
    const { config } = subject();
    const intent = { id: "pi_fixture", status: "requires_payment_method", client_secret: "transient_fixture" };
    const createPaymentIntent = vi.fn(async () => intent);
    const client = { ...config.client, createPaymentIntent, ensureCustomer: async () => "cus_fixture" };
    const legacy = createStripePaymentAdapter({ ...config, client });
    const account = createStripePaymentAdapter({ ...config, client: { ...client, ownAccountRef: paymentScope.accountRef } });
    // All three calls await customer creation before dispatching on the same adapter.
    const input = { ...request, clientId: "client-a", saveForFutureUse: true };
    const expected = await legacy.attemptPort.execute(input);
    expect(expected.handoff).toEqual({ kind: "client-confirmed", payload: "transient_fixture" });
    const [omitted, , unset] = await Promise.all([
      account.attemptPort.execute(input),
      expect(account.attemptPort.execute({ ...input, paymentScope })).rejects.toThrow("PaymentIntent money mismatch"),
      account.attemptPort.execute({ ...input, paymentScope: undefined }),
    ]);
    expect(JSON.stringify(omitted)).toBe(JSON.stringify(expected));
    expect(JSON.stringify(unset)).toBe(JSON.stringify(expected));
    expect(createPaymentIntent).toHaveBeenCalledTimes(4);
    for (const call of createPaymentIntent.mock.calls.slice(1)) {
      expect(JSON.stringify(call)).toBe(JSON.stringify(createPaymentIntent.mock.calls[0]));
    }
  });
  it("requires the amount and currency sent at dispatch on scoped creates", async () => {
    const { config, client } = subject();
    const input = { ...request, paymentScope };
    const accountClient = { ...client, ownAccountRef: paymentScope.accountRef };
    const adapter = createStripePaymentAdapter({ ...config, client: accountClient });
    await expect(adapter.attemptPort.execute(input)).resolves.toHaveProperty("handoff.kind", "client-confirmed");
    for (const money of [{ amount: 2599 }, { currency: "eur", amount_received: 2599 },
      { amount: 2600, currency: "eur" }, { amount: 2599, currency: "usd" }]) {
      const scoped = createStripePaymentAdapter({ ...config, client: { ...accountClient,
        createPaymentIntent: async sent => {
          Object.assign(sent, money);
          return { id: "pi_fixture", status: "requires_payment_method", client_secret: "transient_fixture", ...money };
        } } });
      await expect(scoped.attemptPort.execute(input)).rejects.toThrow("PaymentIntent money mismatch");
    }
  });
  it("validates host-declared currencies and refuses unsupported input before provider dispatch", async () => {
    const { adapter, client, config } = subject();
    const supportedCurrencies = ["EUR", "USD"];
    const configured = createStripePaymentAdapter({ ...config, supportedCurrencies });
    expect(configured.capabilities.supportedCurrencies).toEqual(supportedCurrencies);
    expect(configured.capabilities.supportedCurrencies).not.toBe(supportedCurrencies);
    expect(Object.isFrozen(configured.capabilities.supportedCurrencies)).toBe(true);
    expect(stripePaymentCapabilities.supportedCurrencies).toEqual([]);
    for (const currency of supportedCurrencies) {
      expect(() => configured.attemptPort.validateInput({ ...request, money: { ...request.money, currency } })).not.toThrow();
    }
    supportedCurrencies.push("GBP");
    expect(configured.capabilities.supportedCurrencies).toEqual(["EUR", "USD"]);
    expect(() => configured.attemptPort.validateInput({ ...request, money: { ...request.money, currency: "GBP" } })).toThrow("Unsupported payment input");
    expect(Reflect.set(stripePaymentCapabilities, "supportedCurrencies", ["GBP"])).toBe(false);
    for (const value of [stripePaymentCapabilities, stripePaymentCapabilities.captureFlows,
      stripePaymentCapabilities.captureFlows[0], stripePaymentCapabilities.captureFlows[0].methodFamilies,
      stripePaymentCapabilities.supportedCurrencies]) expect(Object.isFrozen(value)).toBe(true);
    for (const currencies of [undefined, null, "EUR", [], [null], [123], Array<string>(1), ["eur"], ["EU"], ["EURO"], ["EUR\n"], ["123"], ["EUR", "usd"]]) {
      expect(() => createStripePaymentAdapter({ ...config, supportedCurrencies: currencies } as StripePaymentAdapterConfig)).toThrow("Invalid supported currencies");
    }
    for (const patch of [{ money: { amountMinor: 1.5, currency: "EUR" } }, { money: { amountMinor: 2599, currency: "USD" } },
      { mode: "live" }, { orderMode: "unsupported" }, { purpose: "unsupported" }, { purpose: "renewal-unattended" }, { customerAuthorization: "transient" }, { providerIdempotencyKey: "" }]) {
      const input = { ...request, ...patch } as typeof request;
      expect(() => adapter.attemptPort.validateInput(input)).toThrow("Unsupported payment input");
      await expect(adapter.attemptPort.execute(input)).rejects.toThrow("Unsupported payment input");
    }
    expect(client.createPaymentIntent).not.toHaveBeenCalled();
    expect(client.retrievePaymentIntent).not.toHaveBeenCalled();
  });
  it("maps issuer decline to neutral refusal without claiming not-dispatched, and preserves ambiguous errors", async () => {
    const { adapter, client } = subject();
    const input = { ...request, purpose: "renewal-unattended" as const, storedMethod: { reference: "pm_fixture", mandate: {} } };
    client.createPaymentIntent.mockRejectedValueOnce({ type: "StripeCardError", code: "card_declined", decline_code: "insufficient_funds", message: "private prose" });
    expect(await adapter.attemptPort.execute(input)).toMatchObject({ outcome: { kind: "decline", refusal: { code: "soft_retryable", hints: ["transient"] } },
      dispatch: { kind: "unknown" }, diagnostics: { webhookExpected: false, recoveryRequired: false } });
    expect(client.createPaymentIntent.mock.calls[0][0]).toMatchObject({ offSession: true, paymentMethod: "pm_fixture" });
    const network = new Error("ambiguous transport"); client.createPaymentIntent.mockRejectedValueOnce(network);
    await expect(adapter.attemptPort.execute(input)).rejects.toBe(network);
  });
  it.each([
    ["payment_intent_action_required", undefined, "requires_payment_method", "sca_required"],
    ["payment_intent_authentication_failure", "insufficient_funds", "requires_payment_method", "sca_required"],
    ["payment_intent_mandate_invalid", undefined, "requires_payment_method", "mandate_dead"],
    ["debit_not_authorized", undefined, "requires_payment_method", "hard_do_not_retry"],
    ["authentication_required", undefined, "requires_payment_method", "sca_required"],
    ["expired_card", undefined, "requires_payment_method", "hard_do_not_retry"],
    ["incorrect_cvc", undefined, "requires_payment_method", "fix_and_retry_customer_action"],
    ["expired_card", "insufficient_funds", "requires_payment_method", "hard_do_not_retry"],
    ["card_declined", "insufficient_funds", "requires_payment_method", "soft_retryable"],
    ["card_declined", "insufficient_funds", "requires_action", "sca_required"],
  ] as const)("combines Stripe %s, %s and %s before retry advice", async (code, decline_code, status, expected) => {
    const error = { type: "card_error", code, decline_code, advice_code: "try_again_later" };
    const intent = { id: "pi_fixture", status, amount: 2599, amount_received: 0, currency: "eur",
      client_secret: "transient_fixture", last_payment_error: error };
    const { client, adapter } = subject(intent);
    client.createPaymentIntent.mockRejectedValueOnce({ ...error, type: "StripeCardError", payment_intent: intent });
    const input = { ...request, purpose: "renewal-unattended" as const, storedMethod: { reference: "pm_fixture", mandate: {} } };
    const refusal = { code: expected, adviceCode: "try_again_later" };
    expect(await adapter.attemptPort.execute(input)).toMatchObject({ outcome: { kind: "decline", refusal } });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", intent))))
      .toMatchObject({ kind: "money", outcome: "failed", refusal });
    expect(await createStripePaymentReconciliationProvider({ retrievePaymentIntent: async () => mapStripeIntent(intent) })
      .readPayment({ providerPaymentId: intent.id })).toMatchObject({ status: "failed", rawPayload: { failureClass: expected } });
    if (status === "requires_payment_method") {
      expect(await adapter.readbackPort.readPayment({ identity: { provider: "stripe", providerPaymentRef: intent.id,
        intentRef: "intent-a", attemptRef: "attempt-a" }, purpose: "recovery", expectedMoney: request.money }))
        .toMatchObject({ kind: "failed", refusal });
    }
  });

  it.each([
    ["insufficient_funds", "stolen_card", "do_not_try_again", "stolen_card", "hard_do_not_retry"],
    ["stolen_card", "insufficient_funds", "try_again_later", "stolen_card", "hard_do_not_retry"],
    ["insufficient_funds", "insufficient_funds", "do_not_try_again", "insufficient_funds", "hard_do_not_retry"],
    ["insufficient_funds", "payment_intent_mandate_invalid", "try_again_later", "payment_intent_mandate_invalid", "mandate_dead"],
    ["insufficient_funds", "card_velocity_exceeded", "try_again_later", "card_velocity_exceeded", "soft_retry_delayed"],
    ["insufficient_funds", "unknown_specific", "try_again_later", "unknown_specific", "indeterminate"],
    ["insufficient_funds", "insufficient_funds", "try_again_later", "insufficient_funds", "soft_retryable"],
  ])("retains the stricter correlated refusal for %s / %s / %s", async (outer, inner, advice, retained, code) => {
    const { client, adapter } = subject();
    const common = { charge: "ch_fixture", payment_method: "pm_fixture", code: "card_declined" };
    client.createPaymentIntent.mockRejectedValueOnce({ ...common, type: "StripeCardError", decline_code: outer,
      advice_code: "try_again_later", payment_intent: { id: "pi_fixture", status: "requires_payment_method",
        latest_charge: common.charge, payment_method: common.payment_method, amount: 2599, amount_received: 0, currency: "eur",
        last_payment_error: { ...common, type: "card_error", decline_code: inner, advice_code: advice } } });
    expect(await adapter.attemptPort.execute({ ...request, purpose: "renewal-unattended",
      storedMethod: { reference: "pm_fixture", mandate: {} } })).toMatchObject({
      outcome: { kind: "decline", refusal: { code } },
      persistence: { responsePayload: { failureEvidence: { declineCode: retained, adviceCode: advice } } },
    });
    expect(client.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it.each([{ charge: "ch_old" }, { payment_method: { id: "pm_other" } }, { type: "api_error" }])(
    "requires reconciliation for conflicting embedded evidence %o", async conflict => {
      const { client, adapter } = subject();
      const error = { type: "StripeCardError", charge: "ch_fixture", payment_method: "pm_fixture",
        code: "card_declined", decline_code: "insufficient_funds", payment_intent: { id: "pi_fixture",
          status: "requires_payment_method", last_payment_error: { type: "card_error", ...conflict } } };
      client.createPaymentIntent.mockRejectedValueOnce(error);
      await expect(adapter.attemptPort.execute({ ...request, purpose: "renewal-unattended",
        storedMethod: { reference: "pm_fixture", mandate: {} } })).rejects.toBe(error);
      expect(client.createPaymentIntent).toHaveBeenCalledTimes(1);
    });

  it.each([
    { rawType: "api_error" },
    { payment_intent: { status: "requires_payment_method", last_payment_error: "unreadable" } },
    { payment_intent: { status: "requires_payment_method", payment_method: "pm_other" } },
    { payment_intent: { status: "requires_payment_method", amount: 2600 } },
  ])("holds a conflicting synchronous card error %o", async conflict => {
    const { client, adapter } = subject();
    const error = { type: "StripeCardError", code: "card_declined", decline_code: "insufficient_funds", ...conflict };
    client.createPaymentIntent.mockRejectedValueOnce(error);
    await expect(adapter.attemptPort.execute({ ...request, purpose: "renewal-unattended",
      storedMethod: { reference: "pm_fixture", mandate: {} } })).rejects.toBe(error);
  });

  it("holds an unknown specific cause despite generic advice and transient hints", async () => {
    const error = { type: "card_error", code: "unknown_specific", decline_code: "insufficient_funds", advice_code: "try_again_later" };
    const intent = { id: "pi_fixture", status: "requires_payment_method", amount: 2599, amount_received: 0, currency: "eur",
      client_secret: "transient_fixture", last_payment_error: error };
    const { client, adapter } = subject(intent);
    client.createPaymentIntent.mockRejectedValueOnce({ ...error, type: "StripeCardError", payment_intent: intent });
    const refusal = { code: "indeterminate" };
    expect(await adapter.attemptPort.execute({ ...request, purpose: "renewal-unattended",
      storedMethod: { reference: "pm_fixture", mandate: {} } })).toMatchObject({ outcome: { kind: "decline", refusal } });
    const delivery = signed(event("payment_intent.payment_failed", intent));
    const verified = await adapter.verifyPort.verifyAndNormalize(delivery);
    expect(verified).toMatchObject({ kind: "money", outcome: "failed", refusal });
    expect(await adapter.verifyPort.verifyAndNormalize(delivery)).toEqual(verified);
    expect(await createStripePaymentReconciliationProvider({ retrievePaymentIntent: async () => mapStripeIntent(intent) })
      .readPayment({ providerPaymentId: intent.id })).toMatchObject({ status: "failed",
        rawPayload: { failureClass: "indeterminate", failureEvidence: { adviceCode: "try_again_later" } } });
    expect(await adapter.readbackPort.readPayment({ identity: { provider: "stripe", providerPaymentRef: intent.id,
      intentRef: "intent-a", attemptRef: "attempt-a" }, purpose: "recovery", expectedMoney: request.money }))
      .toMatchObject({ kind: "failed", refusal });
  });

  it("does not turn a signed API error into an issuer retry", async () => {
    const { adapter } = subject();
    const intent = { status: "requires_payment_method", last_payment_error: {
      type: "api_error", code: "processing_error", advice_code: "try_again_later" } };
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", intent))))
      .toEqual({ kind: "refusal", reason: "malformed" });
  });

  it.each([1, 2599])("withholds a refusal reporting %i collected minor units", async amount_received => {
    const intent = { id: "pi_fixture", status: "requires_payment_method", amount: 2599, amount_received, currency: "eur",
      client_secret: "transient_fixture", last_payment_error: { type: "card_error", code: "card_declined", advice_code: "try_again_later" } };
    const { client, adapter } = subject(intent);
    expect(await adapter.readbackPort.readPayment({ identity: { provider: "stripe", providerPaymentRef: intent.id,
      intentRef: "intent-a", attemptRef: "attempt-a" }, purpose: "recovery", expectedMoney: request.money }))
      .toMatchObject({ kind: "unknown", reason: "indeterminate" });
    expect(mapStripeIntent(intent).diagnosticFailureEvidence).toMatchObject({ disposition: "unreadable", refusalVerified: false });
    expect(await createStripePaymentReconciliationProvider(client).readPayment({ providerPaymentId: intent.id }))
      .toMatchObject({ status: "unknown", failureReason: null });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", intent))))
      .toEqual({ kind: "refusal", reason: "malformed" });
  });

  it("verifies untouched bytes with secret rotation, rejects bad signatures and stale timestamps", async () => {
    const { config } = subject();
    const adapter = createStripePaymentAdapter({ ...config, webhookSigningSecrets: ["old", "fixture"] });
    const input = signed(event("payment_intent.succeeded"));
    expect(await adapter.verifyPort.verifyAndNormalize(input)).toMatchObject({ kind: "money", outcome: "succeeded", providerEventId: "evt_fixture" });
    for (const at of [timestamp - 301, timestamp + 301]) expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded"), at))).toEqual({ kind: "refusal", reason: "stale" });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded"), timestamp, "wrong"))).toEqual({ kind: "refusal", reason: "signature" });
    expect(await adapter.verifyPort.verifyAndNormalize({ ...input, rawBody: Buffer.concat([input.rawBody, Buffer.from(" ")]) })).toEqual({ kind: "refusal", reason: "signature" });
    expect(await createStripePaymentAdapter({ ...config, webhookSigningSecrets: [] }).verifyPort.verifyAndNormalize(input)).toEqual({ kind: "refusal", reason: "signature" });
  });
  it("applies the configured tolerance and refuses malformed payloads and unsupported events", async () => {
    const { config, adapter } = subject();
    const wider = createStripePaymentAdapter({ ...config, toleranceSeconds: 600 });
    expect(await wider.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded"), timestamp - 600))).toMatchObject({ kind: "money" });
    expect(await adapter.verifyPort.verifyAndNormalize(signed("{"))).toEqual({ kind: "refusal", reason: "malformed" });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("customer.created")))).toEqual({ kind: "refusal", reason: "unsupported-event" });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded", {}, { livemode: true })))).toEqual({ kind: "refusal", reason: "unsupported-event" });
    expect(() => createStripePaymentAdapter({ ...config, toleranceSeconds: NaN })).toThrow();
  });
  it("keeps only the successful charge reference for later refund matching", async () => {
    const { adapter } = subject();
    const verify = (latest_charge: unknown) =>
      adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded", { latest_charge })));
    const original = await verify(undefined);
    for (const reference of ["ch_capture", { id: "ch_capture", receipt_email: "private" }]) {
      const observed = await verify(reference);
      expect(observed).toMatchObject({ kind: "money", providerAuditPayload: { providerChargeId: "ch_capture" },
        fingerprint: "fingerprint" in original ? original.fingerprint : undefined });
      expect(JSON.stringify(observed)).not.toContain("private");
    }
    for (const malformed of [undefined, " ", { id: 1 }]) {
      expect(await verify(malformed)).not.toHaveProperty("providerAuditPayload.providerChargeId");
    }
  });
  it("projects capture time from a verified whole-second success event outside event identity", async () => {
    const { adapter, config } = subject();
    const success = (extra: Record<string, unknown>) => signed(event("payment_intent.succeeded", {}, extra));
    const verify = (extra: Record<string, unknown>) => adapter.verifyPort.verifyAndNormalize(success(extra));
    const instant = new Date(timestamp * 1000).toISOString();
    const verified = await verify({ livemode: false, account: "acct_capture_fixture" });
    expect(verified).toMatchObject({
      kind: "money", providerOccurredAt: instant, capturedAmountBasis: "provider_capture_v1",
      providerAuditPayload: { livemode: false, captureTimeBasis: "signed_event_v1", providerAccountRef: "acct_capture_fixture" },
    });
    expect(await verify({ livemode: "false" })).toMatchObject({
      fingerprint: "fingerprint" in verified ? verified.fingerprint : undefined,
      providerAuditPayload: { captureTimeBasis: "signed_event_v1" },
    });
    for (const account of [undefined, false, " "]) {
      expect(await verify({ livemode: false, account })).not.toMatchObject({ providerAuditPayload: { providerAccountRef: expect.anything() } });
    }
    for (const created of [timestamp + 0.0001, timestamp + 0.125, instant]) {
      expect(await verify({ livemode: false, created })).toMatchObject({
        kind: "money", capturedAmountBasis: "provider_capture_v1", providerAuditPayload: { captureTimeBasis: "invalid_event_time" },
      });
    }
    expect(await verify({ livemode: false, created: undefined })).toMatchObject({ kind: "money", providerOccurredAt: null });
    expect(await createStripePaymentAdapter({ ...config, mode: "live" }).verifyPort.verifyAndNormalize(success({ livemode: true })))
      .toMatchObject({ providerAuditPayload: { livemode: true, captureTimeBasis: "signed_event_v1" } });
  });
  it("preserves dispute outcome, payment linkage and original money", async () => {
    const { adapter } = subject();
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("charge.dispute.created", { id: "dp_fixture", payment_intent: "pi_fixture" })))).toMatchObject({
      kind: "money", outcome: "disputed", providerEventId: "evt_fixture", providerPaymentRef: "pi_fixture",
      money: { amountMinor: 2599, currency: "EUR" }, providerAuditPayload: { eventType: "charge.dispute.created" },
    });
  });

  it("carries the installed credential account through verified own-account events and both readback forms", async () => {
    const intent = { id: "pi_fixture", status: "succeeded", amount: 2599, amount_received: 2599, currency: "eur", client_secret: "transient_fixture" };
    const { config } = subject(intent);
    const client = { ...config.client, ownAccountRef: "acct_own_fixture" };
    const adapter = createStripePaymentAdapter({ ...config, client });
    for (const [account, expected] of [[null, client.ownAccountRef], [undefined, client.ownAccountRef], ["acct_connected_fixture", "acct_connected_fixture"]]) {
      const input = signed(event("payment_intent.succeeded", {}, { account, livemode: false }));
      expect(await adapter.verifyPort.verifyAndNormalize(input)).toMatchObject({ providerAuditPayload: { providerAccountRef: expected } });
    }
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded", {}, { account: " " }))))
      .not.toMatchObject({ providerAuditPayload: { providerAccountRef: expect.anything() } });
    expect(await adapter.readbackPort.readPayment({ identity: { provider: "stripe", providerPaymentRef: intent.id,
      intentRef: "intent-a", attemptRef: "attempt-a" }, purpose: "recovery", expectedMoney: request.money }))
      .toMatchObject({ kind: "succeeded", providerOccurredAt: null, providerAccountRef: client.ownAccountRef });
    expect(await createStripePaymentReconciliationProvider(client).readPayment({ providerPaymentId: intent.id }))
      .toMatchObject({ status: "succeeded", rawPayload: { providerAccountRef: client.ownAccountRef } });
  });
  it("retains only donor-filtered audit facts and excludes them from event identity", async () => {
    const { adapter } = subject();
    const object = { latest_charge: "ch_fixture", payment_method: { id: "pm_fixture", type: "card" },
      metadata: { providerFlow: "off_session_payment", customerAuthorization: "planted_authorization" },
      last_payment_error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", advice_code: "try_again_later",
        charge: "ch_fixture", message: "planted_provider_prose" },
      client_secret: "planted_secret", handoff: { payload: "planted_handoff" }, rawBody: "planted_raw_body" };
    const failed = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", object)));
    expect(failed).toMatchObject({ kind: "money", outcome: "failed" });
    if (failed.kind === "refusal") throw new Error("expected verified evidence");
    expect(failed.providerAuditPayload).toEqual({ provider: "stripe", eventId: "evt_fixture", eventType: "payment_intent.payment_failed",
      providerPaymentId: "pi_fixture", amountMinor: 2599, currency: "EUR", failureEvidence: {
        version: 1, source: "webhook", disposition: "present", refusalVerified: true, providerPaymentId: "pi_fixture",
        providerChargeId: "ch_fixture", code: "card_declined", declineCode: "insufficient_funds", adviceCode: "try_again_later",
        adviceOrigin: "provider", operation: "stored_method_payment", methodSource: "provider",
        method: { kind: "card", recoveryMethodKey: "card", interaction: "stored_instrument" },
      } });
    const revised = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", {
      ...object, latest_charge: "ch_other", last_payment_error: { ...object.last_payment_error, charge: "ch_other" },
    })));
    expect(revised).toMatchObject({ providerEventId: failed.providerEventId, fingerprint: failed.fingerprint,
      providerAuditPayload: { failureEvidence: { providerChargeId: "ch_other" } } });
    const refunded = await adapter.verifyPort.verifyAndNormalize(signed(event("charge.refunded", {
      ...object, id: "ch_fixture", payment_intent: "pi_fixture", amount_refunded: 500,
    })));
    expect(refunded).toMatchObject({ providerAuditPayload: { eventType: "charge.refunded",
      stripeRefundSnapshot: { chargeId: "ch_fixture", amountRefundedMinor: 500 } } });
    if (refunded.kind === "refusal") throw new Error("expected refund evidence");
    expect(refunded.providerAuditPayload).not.toHaveProperty("failureEvidence");
    expect(refunded.providerAuditPayload).not.toHaveProperty("failureReason");
    expect(refunded.providerAuditPayload).not.toHaveProperty("decline_code");
    for (const evidence of [failed, revised, refunded]) {
      for (const value of ["planted_authorization", "planted_provider_prose", "planted_secret", "planted_handoff", "planted_raw_body"]) {
        expect(JSON.stringify(evidence)).not.toContain(value);
        if (evidence.kind !== "refusal") expect(JSON.stringify(evidence.providerAuditPayload)).not.toContain(value);
      }
    }
  });
  it("observes explicit cumulative refunds and refuses missing evidence", async () => {
    const { adapter } = subject();
    const verify = (amount?: number) => adapter.verifyPort.verifyAndNormalize(signed(event("charge.refunded",
      { id: "ch_fixture", payment_intent: "pi_fixture", amount_refunded: amount }, { livemode: false, account: "acct_fixture" })));
    for (const amount of [500, 1200, 2599]) expect(await verify(amount)).toMatchObject({ kind: "money", outcome: "refunded", providerPaymentRef: "pi_fixture",
      providerAuditPayload: { livemode: false, providerAccountRef: "acct_fixture" },
      refund: { kind: "cumulative-snapshot", operationId: "ch_fixture", originalPaymentMoney: { amountMinor: 2599, currency: "EUR" }, refundedMoney: { amountMinor: amount, currency: "EUR" } } });
    expect(await verify()).toEqual({ kind: "refusal", reason: "malformed" });
    expect(await verify(3000)).toEqual({ kind: "refusal", reason: "malformed" });
  });
  it("maps method and setup lifecycle separately from money", async () => {
    const { adapter } = subject();
    for (const [type, outcome, kind] of methodCases) {
      for (const created of [timestamp, "2027-01-15T08:00:00.000Z"]) {
        const occurredAt = typeof created === "number" ? new Date(created * 1000).toISOString() : created;
        const result = await adapter.verifyPort.verifyAndNormalize(signed(event(type, {
          id: "pm_fixture", card: { brand: "visa", last4: "4242", exp_month: 6, exp_year: 2027 },
        }, { created })));
        expect(result).toMatchObject({ kind: "method", outcome, methodRef: "pm_fixture", providerOccurredAt: occurredAt });
        if (result.kind !== "method") throw new Error("expected method evidence");
        expect(result.methodLifecycle).toEqual({ kind, providerKind: "stripe", providerMethodRef: "pm_fixture",
          providerEventId: "evt_fixture", occurredAt,
          replacement: { schemeLabel: "visa", lastDigits: "4242", expiresAt: "2027-06-30T23:59:59.999Z" } });
      }
    }
    for (const [type, outcome] of [["setup_intent.succeeded", "registered"], ["setup_intent.setup_failed", "failed"], ["setup_intent.requires_action", "requires-action"]]) {
      expect(await adapter.verifyPort.verifyAndNormalize(signed(event(type, { id: type.startsWith("setup") ? "seti_fixture" : "pm_fixture", payment_method: "pm_fixture" })))).toMatchObject({ kind: "method", outcome, methodRef: "pm_fixture" });
    }
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("setup_intent.setup_failed")))).toEqual({ kind: "refusal", reason: "unsupported-event" });
  });
  it("omits lifecycle without provider time while retaining the method outcome", async () => {
    const { adapter } = subject();
    for (const [type, outcome] of methodCases) {
      for (const created of [undefined, null, "invalid-time"]) {
        const input = signed(event(type, { id: "pm_fixture" }, { created }));
        const result = await adapter.verifyPort.verifyAndNormalize(input);
        expect(result).toMatchObject({ kind: "method", outcome, methodRef: "pm_fixture", providerOccurredAt: null });
        expect(result).not.toHaveProperty("methodLifecycle");
        if (result.kind !== "method") throw new Error("expected method evidence");
        expect(readMethodLifecycleEvent(projectVerifiedEvidence(result, input, "require-evidence"))).toBeNull();
        expect(await adapter.verifyPort.verifyAndNormalize({ ...input, receivedAt: "2026-10-22T00:00:00Z" })).toEqual(result);
      }
    }
  });
  it("preserves method lifecycle through the M07 projection and lifecycle reader", async () => {
    const { adapter } = subject();
    for (const [type, , kind] of methodCases) {
      const input = signed(event(type, { id: "pm_fixture", card: { brand: "visa", last4: "4242", exp_month: 6, exp_year: 2027 } }));
      const result = await adapter.verifyPort.verifyAndNormalize(input);
      if (result.kind !== "method") throw new Error("expected method evidence");
      const projected = projectVerifiedEvidence(result, input, "require-evidence");
      expect(projected.occurredAt).toBe(input.receivedAt);
      expect(readMethodLifecycleEvent(projected)).toEqual({ kind, providerKind: "stripe", providerMethodRef: "pm_fixture",
        providerEventId: "evt_fixture", occurredAt: new Date(timestamp * 1000).toISOString(),
        replacement: { schemeLabel: "visa", lastDigits: "4242", expiresAt: "2027-06-30T23:59:59.999Z" } });
    }
  });
  it("makes replay fingerprints independent of receipt time and never invents provider occurrence time", async () => {
    const { adapter } = subject(); const input = signed(event("payment_intent.succeeded", {}, { created: undefined }));
    const first = await adapter.verifyPort.verifyAndNormalize(input);
    expect(first).toMatchObject({ providerOccurredAt: null, capturedAmountBasis: "provider_capture_v1" });
    if (first.kind !== "money") throw new Error("Expected verified capture");
    const { fingerprint, providerAuditPayload, capturedAmountBasis, ...priorIdentity } = first;
    expect(providerAuditPayload).toBeDefined();
    expect(capturedAmountBasis).toBe("provider_capture_v1");
    expect(fingerprint).toBe(createHash("sha256").update(JSON.stringify(priorIdentity)).digest("hex"));
    expect(projectVerifiedEvidence(first, input, "require-evidence")).toMatchObject({ capturedAmountBasis });
    const failed = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed")));
    expect(failed).not.toHaveProperty("capturedAmountBasis");
    expect(await adapter.verifyPort.verifyAndNormalize({ ...input, receivedAt: "2026-10-22T00:00:00Z" })).toEqual(first);
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", {}, { created: undefined })))).not.toEqual(first);
  });
  it("accepts rolling multi-v1 Stripe-Signature headers during secret rotation and enforces staleness", async () => {
    const { adapter } = subject();
    const base = signed(event("payment_intent.succeeded"));
    const sigHeader = base.headers["Stripe-Signature"]!;
    const rotated = {
      ...base,
      headers: { "Stripe-Signature": `${sigHeader},v1=${"0".repeat(64)}` },
    };
    expect(await adapter.verifyPort.verifyAndNormalize(rotated)).toMatchObject({
      kind: "money",
      outcome: "succeeded",
      providerPaymentRef: "pi_fixture",
    });

    const staleBase = signed(event("payment_intent.succeeded"), timestamp - 400);
    const staleRotated = {
      ...staleBase,
      headers: { "Stripe-Signature": `${staleBase.headers["Stripe-Signature"]!},v1=${"0".repeat(64)}` },
    };
    expect(await adapter.verifyPort.verifyAndNormalize(staleRotated)).toEqual({ kind: "refusal", reason: "stale" });
  });
  it.each([request.money.amountMinor, 0])("records and refuses a signed success with conflicting collected amount %s on each delivery", async paidAmountMinor => {
    const { adapter } = subject();
    const configuredAmountMinor = 2699;
    const delivery = signed(event("payment_intent.succeeded", { amount: configuredAmountMinor, amount_received: paidAmountMinor }));
    const ingestPaymentEvent = vi.fn();
    const applyPaymentResult = vi.fn();
    const findCompletedHistoricalCapture = vi.fn(async () => null);
    const operationalEvents = vi.fn();
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort, operationalEvents,
      paymentControlPort: { findCompletedHistoricalCapture, ingestPaymentEvent, applyPaymentResult } });
    const details = { reason: "provider_amount_mismatch", configuredAmountMinor, paidAmountMinor, currency: "EUR" };
    const recorded = { name: "provider_payment_amount_mismatch", domain: "payment", surface: "webhook", details: {
      ...details, provider: "stripe", providerEventId: "evt_fixture", providerPaymentId: "pi_fixture", outcome: "review_required",
    } };
    for (const deliveryNumber of [1, 2]) {
      expect(await ingress.receive(delivery)).toEqual({ status: 409, data: {
        error: "Provider payment amounts disagree. Review the payment before settling.", ...details,
      } });
      expect(operationalEvents).toHaveBeenCalledTimes(deliveryNumber);
      expect(operationalEvents).toHaveBeenLastCalledWith(recorded);
    }
    expect(ingestPaymentEvent).not.toHaveBeenCalled();
    expect(applyPaymentResult).not.toHaveBeenCalled();
    const evidence = await adapter.verifyPort.verifyAndNormalize(delivery);
    expect(evidence).toMatchObject({ kind: "money", outcome: "succeeded", money: null, providerAuditPayload: {
      configuredAmountMinor, paidAmountMinor, currency: "EUR",
    } });
    expect(evidence).not.toHaveProperty("capturedAmountBasis");
  });

  it.each([
    { label: "two valid amounts differ (a)", object: { amount: 300, amount_received: 200 },
      amounts: { configuredAmountMinor: 300, paidAmountMinor: 200 } },
    { label: "requested is malformed (b)", object: { amount: "synthetic-private-value", amount_received: 200 },
      amounts: { paidAmountMinor: 200, malformedAmounts: [{ field: "amount", malformed: true }] } },
    { label: "received is malformed (b)", object: { amount: 300, amount_received: { data: "synthetic-private-value" } },
      amounts: { configuredAmountMinor: 300, malformedAmounts: [{ field: "amount_received", malformed: true }] } },
  ])("refuses when $label even if the recorder throws", async ({ object, amounts }) => {
    const { adapter } = subject();
    const delivery = signed(event("payment_intent.succeeded", object));
    const ingestPaymentEvent = vi.fn();
    const applyPaymentResult = vi.fn();
    const operationalEvents = vi.fn(() => { throw new Error("recorder unavailable"); });
    // The managed binding does not supply a completed-receipt lookup.
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort, operationalEvents,
      paymentControlPort: { ingestPaymentEvent, applyPaymentResult } });
    const details = { reason: "provider_amount_mismatch", currency: "EUR", ...amounts };
    for (const deliveryNumber of [1, 2]) {
      expect(await ingress.receive(delivery)).toEqual({ status: 409, data: {
        error: "Provider payment amounts disagree. Review the payment before settling.", ...details,
      } });
      expect(operationalEvents).toHaveBeenCalledTimes(deliveryNumber);
      expect(operationalEvents).toHaveBeenLastCalledWith({ name: "provider_payment_amount_mismatch", domain: "payment", surface: "webhook",
        details: { provider: "stripe", providerEventId: "evt_fixture", providerPaymentId: "pi_fixture", ...details, outcome: "review_required" } });
    }
    const evidence = await adapter.verifyPort.verifyAndNormalize(delivery);
    expect(evidence).toMatchObject({ kind: "money", money: null, providerAuditPayload: amounts });
    expect(evidence).not.toHaveProperty("capturedAmountBasis");
    expect(JSON.stringify(evidence)).not.toContain("synthetic-private-value");
    expect(ingestPaymentEvent).not.toHaveBeenCalled();
    expect(applyPaymentResult).not.toHaveBeenCalled();
  });

  it("returns the conflict evidence when the recorder returns a rejected promise", async () => {
    const { adapter } = subject();
    const delivery = signed(event("payment_intent.succeeded", { amount: 300, amount_received: 200 }));
    const ingestPaymentEvent = vi.fn();
    const applyPaymentResult = vi.fn();
    let recorded = 0;
    // Use a plain callback so the test spy cannot handle the returned rejection.
    const operationalEvents = () => {
      recorded += 1;
      return Promise.reject(new Error("async recorder unavailable"));
    };
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort, operationalEvents,
      paymentControlPort: { ingestPaymentEvent, applyPaymentResult } });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      expect(await ingress.receive(delivery)).toMatchObject({ status: 409, data: {
        reason: "provider_amount_mismatch", configuredAmountMinor: 300, paidAmountMinor: 200, currency: "EUR",
      } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(recorded).toBe(1);
      expect(ingestPaymentEvent).not.toHaveBeenCalled();
      expect(applyPaymentResult).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("refuses redelivery of a released requested-amount receipt without a completed-receipt lookup", async () => {
    const { adapter } = subject();
    const completedReceipt = { paymentEventId: "historical-event", paymentIntentId: "historical-intent",
      replayed: true, amountMinor: 300 };
    const prior = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded", {
      amount: completedReceipt.amountMinor, amount_received: completedReceipt.amountMinor,
    })));
    if (prior.kind !== "money") throw new Error("Expected verified legacy identity");
    const delivery = signed(event("payment_intent.succeeded", { amount: 300, amount_received: 200 }));
    expect(await adapter.verifyPort.verifyAndNormalize(delivery)).toMatchObject({ historicalCaptureFingerprint: prior.fingerprint });
    const ingestPaymentEvent = vi.fn(async () => completedReceipt);
    const applyPaymentResult = vi.fn();
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort,
      paymentControlPort: { ingestPaymentEvent, applyPaymentResult } });
    expect(await ingress.receive(delivery)).toMatchObject({ status: 409, data: {
      reason: "provider_amount_mismatch", configuredAmountMinor: 300, paidAmountMinor: 200,
    } });
    expect(ingestPaymentEvent).not.toHaveBeenCalled();
    expect(applyPaymentResult).not.toHaveBeenCalled();
  });

  it.each([
    { object: { amount_received: 500 }, legacyAmount: request.money.amountMinor },
    { object: { amount_received: undefined }, legacyAmount: request.money.amountMinor },
    { object: { amount: "300", amount_received: 200 }, legacyAmount: 200 },
  ])("acknowledges a completed legacy receipt for $object", async ({ object, legacyAmount }) => {
    const { adapter } = subject();
    const prior = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.succeeded", {
      amount: legacyAmount, amount_received: legacyAmount,
    })));
    if (prior.kind !== "money") throw new Error("Expected verified legacy identity");
    const delivery = signed(event("payment_intent.succeeded", object));
    const current = await adapter.verifyPort.verifyAndNormalize(delivery);
    expect(current).toMatchObject({ historicalCaptureFingerprint: prior.fingerprint });
    const findCompletedHistoricalCapture = vi.fn(async () => "prior-local-event");
    const ingestPaymentEvent = vi.fn();
    const applyPaymentResult = vi.fn();
    const afterProcessed = vi.fn();
    const operationalEvents = vi.fn();
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort,
      paymentControlPort: { findCompletedHistoricalCapture, ingestPaymentEvent, applyPaymentResult }, afterProcessed, operationalEvents });
    expect(await ingress.receive(delivery)).toMatchObject({ status: 200, data: { replayed: true, paymentEventId: "prior-local-event" } });
    expect(findCompletedHistoricalCapture).toHaveBeenCalledWith({ provider: "stripe", providerEventId: "evt_fixture",
      providerPaymentId: "pi_fixture", legacyFingerprint: prior.fingerprint });
    expect(ingestPaymentEvent).not.toHaveBeenCalled();
    expect(applyPaymentResult).not.toHaveBeenCalled();
    expect(afterProcessed).not.toHaveBeenCalled();
    expect(operationalEvents).toHaveBeenCalledWith(expect.objectContaining({ name: "provider_payment_historical_capture_replay" }));
  });
  it("acknowledges an exact completed receipt when the replay recorder rejects", async () => {
    const { adapter } = subject();
    const delivery = signed(event("payment_intent.succeeded", { amount: "300", amount_received: 200 }));
    const ingestPaymentEvent = vi.fn();
    const applyPaymentResult = vi.fn();
    const findCompletedHistoricalCapture = vi.fn(async () => "prior-local-event");
    const recorded = vi.fn();
    const ingress = createVerifiedPaymentIngress({ provider: "stripe", verifyPort: adapter.verifyPort,
      paymentControlPort: { findCompletedHistoricalCapture, ingestPaymentEvent, applyPaymentResult },
      operationalEvents: event => {
        recorded(event);
        return Promise.reject(new Error("async replay recorder unavailable"));
      },
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      expect(await ingress.receive(delivery)).toMatchObject({ status: 200, data: { replayed: true, paymentEventId: "prior-local-event" } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(recorded).toHaveBeenCalledWith(expect.objectContaining({ name: "provider_payment_historical_capture_replay" }));
      expect(ingestPaymentEvent).not.toHaveBeenCalled();
      expect(applyPaymentResult).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("preserves active checkout versus recovery read semantics and exact input references", async () => {
    const { adapter } = subject({ id: "pi_fixture", status: "requires_payment_method", amount: 2599, currency: "eur", client_secret: "transient_fixture" });
    const input = { identity: { provider: "stripe", providerPaymentRef: "pi_fixture", intentRef: "intent-a", attemptRef: "attempt-a" }, expectedMoney: request.money, purpose: "active_checkout" as const };
    const result = await adapter.readbackPort.readPayment(input);
    expect(result).toMatchObject({ kind: "pending", purpose: "active_checkout", observedMoney: request.money });
    expect(result.identity).toBe(input.identity); expect(result.expectedMoney).toBe(input.expectedMoney);
    expect(await adapter.readbackPort.readPayment({ ...input, purpose: "recovery" })).toMatchObject({ kind: "failed", purpose: "recovery" });
  });
  it("keeps a provider success with zero collected money out of capture readback", async () => {
    const intent = { id: "pi_fixture", status: "succeeded", amount: request.money.amountMinor, amount_received: 0,
      currency: request.money.currency.toLowerCase(), client_secret: "transient_fixture" };
    const { adapter } = subject(intent);
    const identity = { provider: "stripe", providerPaymentRef: intent.id, intentRef: "intent-a", attemptRef: "attempt-a" };
    await expect(adapter.readbackPort.readPayment({ identity, expectedMoney: request.money, purpose: "recovery" }))
      .resolves.toEqual({ kind: "unknown", reason: "indeterminate", identity, expectedMoney: request.money, purpose: "recovery" });
  });
  it("refuses mismatched readback, keeps uncertainty, and omits incomplete exact absence", async () => {
    const { adapter, client } = subject();
    const input = { identity: { provider: "stripe", providerPaymentRef: "pi_other", intentRef: "intent-a", attemptRef: "attempt-a" }, expectedMoney: request.money, purpose: "recovery" as const };
    const wrongIdentity = await adapter.readbackPort.readPayment(input);
    expect(wrongIdentity).toEqual({ ...input, kind: "unknown", reason: "indeterminate" });
    expect(await adapter.readbackPort.readPayment({ ...input, includeDiagnostic: true })).toMatchObject({ diagnostic: "identity_mismatch" });
    const wrongMoney = await adapter.readbackPort.readPayment({ ...input,
      identity: { ...input.identity, providerPaymentRef: "pi_fixture" }, expectedMoney: { ...request.money, amountMinor: 1 }, includeDiagnostic: true });
    expect(wrongMoney.kind).toBe("unknown");
    expect(wrongMoney).toMatchObject({ diagnostic: "money_mismatch" });
    expect(await adapter.readbackPort.readPayment({ ...input, identity: { ...input.identity, providerPaymentRef: null } })).toMatchObject({ kind: "unsupported" });
    client.retrievePaymentIntent.mockRejectedValueOnce(new Error("timeout"));
    const timedOut = await adapter.readbackPort.readPayment({ ...input, includeDiagnostic: true });
    expect(timedOut.kind).toBe("unknown");
    expect(timedOut).not.toHaveProperty("diagnostic");
    expect(adapter.absencePort).toBeUndefined(); expect(adapter.capabilities.exactAbsence).toBe("unsupported");
    expect(adapter.readbackPort.close).toBeUndefined();
    expect(stripePaymentCapabilities).toMatchObject({ refundCreate: "unsupported", authorizationCaptureSplit: "unsupported", unattended: "supported" });
  });
  it("offers close only with injected cancellation and checks identity/money before it", async () => {
    const { config } = subject(); let canceled = false;
    const cancelPaymentIntent = vi.fn(async () => { canceled = true; return { id: "pi_fixture", status: "canceled", amount: 2599, currency: "eur" }; });
    const adapter = createStripePaymentAdapter({ ...config, client: { ...config.client, cancelPaymentIntent,
      retrievePaymentIntent: async () => ({ id: "pi_fixture", status: canceled ? "canceled" : "processing", amount: 2599, amount_received: 0, currency: "eur" }) } });
    const input = { identity: { provider: "stripe", providerPaymentRef: "pi_fixture", intentRef: "intent-a", attemptRef: "attempt-a" }, expectedMoney: request.money, purpose: "recovery" as const };
    expect(await adapter.readbackPort.close!({ ...input, expectedMoney: { amountMinor: 1, currency: "EUR" } })).toMatchObject({ kind: "unknown" });
    expect(cancelPaymentIntent).not.toHaveBeenCalled();
    expect(await adapter.readbackPort.close!(input)).toMatchObject({ kind: "failed", purpose: "recovery" });
    expect(cancelPaymentIntent).toHaveBeenCalledExactlyOnceWith("pi_fixture");
    expect(adapter.capabilities.close).toBe("supported");
  });
  it("closes a payment only when it reads back as cancelled with nothing collected", async () => {
    const { config } = subject();
    const declined = { status: "requires_payment_method", last_payment_error: { code: "card_declined" } };
    for (const [name, before, after, cancel, kind, calls] of [
      ["declined, then cancelled", declined, { status: "canceled" }, "ok", "failed", 1],
      ["cancelled, but the reply was lost", declined, { status: "canceled" }, "throws", "failed", 1],
      ["not cancelled", declined, declined, "throws", "unknown", 1],
      ["still running", { status: "processing" }, { status: "processing" }, "throws", "pending", 1],
      ["paid while it was cancelled", declined, { status: "succeeded", amount_received: 2599 }, "throws", "succeeded", 1],
      ["already cancelled", { status: "canceled" }, null, "ok", "failed", 0],
      ["cancelled after a part was collected", { status: "canceled", amount_received: 1 }, null, "ok", "unknown", 0],
      ["cancelled without a collected amount", { status: "canceled", amount_received: undefined }, null, "ok", "unknown", 0],
      ["already paid", { status: "succeeded", amount_received: 2599 }, null, "ok", "succeeded", 0],
    ] as const) {
      let state: object = before;
      const cancelPaymentIntent = vi.fn(async () => {
        if (after) state = after;
        if (cancel === "throws") throw new Error("synthetic");
        return { id: "pi_fixture", status: "canceled", amount: 2599, currency: "eur" };
      });
      const adapter = createStripePaymentAdapter({ ...config, client: { ...config.client, cancelPaymentIntent,
        retrievePaymentIntent: async () => ({ id: "pi_fixture", status: "processing", amount: 2599, amount_received: 0, currency: "eur", ...state }) } });
      const answer = await adapter.readbackPort.close!({ identity: { provider: "stripe", providerPaymentRef: "pi_fixture", intentRef: "intent-a", attemptRef: "attempt-a" },
        expectedMoney: request.money, purpose: "recovery" });
      expect([name, answer.kind, cancelPaymentIntent.mock.calls.length]).toEqual([name, kind, calls]);
    }
  });
  it("reports a cancelled payment without the refusal of its old decline", async () => {
    const { adapter } = subject();
    const last_payment_error = { type: "card_error", code: "card_declined", decline_code: "stolen_card" };
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", { last_payment_error }))))
      .toMatchObject({ outcome: "failed", refusal: { code: "hard_do_not_retry" } });
    const canceled = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.canceled", { status: "canceled", amount_received: 0, last_payment_error })));
    expect(canceled).toMatchObject({ outcome: "failed" });
    expect(canceled).not.toHaveProperty("refusal");
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.canceled",
      { status: "canceled", amount_received: 2599, last_payment_error })))).toEqual({ kind: "refusal", reason: "malformed" });
  });
  it("names the payments of one order from the list of its customer, and passes on whether the list is complete", async () => {
    const { config, adapter } = subject();
    expect(adapter.readbackPort.findPayments).toBeUndefined();
    const listCustomerPaymentIntents = vi.fn(async (customer: string) => ({ complete: customer === "cus_fixture",
      payments: [{ id: "pi_other", localIntentId: "intent-b" }, { id: "pi_first", localIntentId: "intent-a" }, { id: "pi_unnamed", localIntentId: null }, { id: "pi_second", localIntentId: "intent-a" }] }));
    const listed = createStripePaymentAdapter({ ...config, client: { ...config.client, listCustomerPaymentIntents } }).readbackPort.findPayments!;
    expect(await listed({ intentRef: "intent-a", customerRef: "cus_fixture" })).toEqual({ complete: true, providerPaymentRefs: ["pi_first", "pi_second"] });
    expect(await listed({ intentRef: "intent-c", customerRef: "cus_long" })).toEqual({ complete: false, providerPaymentRefs: [] });
    expect(listCustomerPaymentIntents.mock.calls).toEqual([["cus_fixture"], ["cus_long"]]);
  });
  it("gives a declined payment the same class by readback as by its signed event, and a cancelled one none", async () => {
    const { config, adapter } = subject();
    for (const facts of [{ code: "card_declined", decline_code: "insufficient_funds" }, { code: "card_declined", decline_code: "stolen_card" },
      { code: "card_declined", decline_code: "expired_card" }, { code: "authentication_required", decline_code: "authentication_required" }, { code: "synthetic_code" }]) {
      const last_payment_error = { type: "card_error", ...facts };
      const signedEvent = await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", { last_payment_error })));
      for (const status of ["requires_payment_method", "canceled"]) {
        const read = await createStripePaymentAdapter({ ...config, client: { ...config.client, retrievePaymentIntentForRecovery: async () => ({ localIntentId: "intent-a", chargedAt: null,
          intent: { id: "pi_fixture", status, amount: 2599, amount_received: 0, currency: "eur", last_payment_error } }) } })
          .readbackPort.readPayment({ identity: { provider: "stripe", providerPaymentRef: "pi_fixture", intentRef: "intent-a", attemptRef: "attempt-a" }, expectedMoney: request.money, purpose: "recovery" });
        expect(read).toMatchObject({ kind: "failed", intentRef: "intent-a" });
        // A cancellation keeps the earlier decline and states no refusal of its own.
        if (status === "canceled") expect(read).not.toHaveProperty("refusal");
        else expect(read).toMatchObject({ refusal: (signedEvent as { refusal: object }).refusal });
        expect(read).not.toHaveProperty("unfinished");
      }
    }
  });
  it("preserves pure structural mapper results without constructing an SDK", () => {
    expect(mapStripeIntent({ id: "pi_fixture", status: "succeeded", amount: 2599, currency: "eur", customer: { id: "cus_fixture" },
      payment_method: { id: "pm_fixture" }, latest_charge: { id: "ch_fixture" } })).toMatchObject({ customer: "cus_fixture", payment_method: "pm_fixture", latest_charge: "ch_fixture", amount: 2599 });
    expect(mapSetupIntent({ id: "seti_fixture", status: "requires_action", payment_method: "pm_fixture" })).toMatchObject({ id: "seti_fixture", payment_method: "pm_fixture", latest_charge: null });
  });
});

it("collects an off-session setup with exact host keys and a transient handoff, or refuses the absent client capability", async () => {
  const { config, adapter } = subject();
  const input = { customer: "cus_setup", metadata: { source: "account.card-update", subscriptionId: "subscription" }, idempotencyKey: "setup-key" };
  expect(await adapter.methodPort!.setupMethod(input)).toEqual({ kind: "unsupported" });
  const createSetupIntent = vi.fn(async () => ({ id: "seti_setup", client_secret: "transient-setup", status: "requires_confirmation" }));
  const configured = createStripePaymentAdapter({ ...config, client: { ...config.client, createSetupIntent } });
  expect(createSetupIntent).not.toHaveBeenCalled();
  expect(await configured.methodPort!.setupMethod(input)).toEqual({ kind: "ready", setupRef: "seti_setup", handoff: { kind: "client-confirmed", payload: "transient-setup" }, replayed: false });
  expect(createSetupIntent).toHaveBeenCalledExactlyOnceWith({ customer: "cus_setup", metadata: input.metadata, usage: "off_session" }, { idempotencyKey: "setup-key" });
});

it.each(["setup_intent.succeeded", "payment_intent.succeeded"])("preserves reusable method facts from %s through verified projection", async type => {
  const { adapter } = subject();
  const evidence = await adapter.verifyPort.verifyAndNormalize(signed(event(type, { id: type.startsWith("setup") ? "seti_setup" : "pi_fixture",
    payment_method: { id: "pm_registered", type: "card", card: { brand: "visa", last4: "4242", exp_month: 12, exp_year: 2030 } },
    setup_future_usage: "off_session", customer: "cus_registered", metadata: { clientId: "untrusted-client", subscriptionId: "untrusted-subscription", recoveryCaseId: "case" } })));
  expect(evidence).toMatchObject({ reusableMethod: { providerMethodRef: "pm_registered", providerCustomerRef: "cus_registered", methodKind: "card", status: "active" } });
  if (evidence.kind !== "money" && evidence.kind !== "method") throw new Error("method evidence missing");
  const owner = { clientId: "recorded-client", subscriptionId: "recorded-subscription" };
  expect(projectVerifiedEvidence(evidence, { receivedAt: "2026-10-21T10:00:00Z" }, "require-evidence", owner)).toMatchObject({ reusableMethod: {
    ...owner, providerMethodRef: "pm_registered", consentSnapshot: expect.objectContaining({ source: expect.any(String) }),
  } });
  expect(projectVerifiedEvidence(evidence, { receivedAt: "2026-10-21T10:00:00Z" })).not.toHaveProperty("reusableMethod");
});

describe("standalone createStripeWebhookVerifyPort and VerifiedMethodEvidence.providerCustomerRef", () => {
  it("verifies signed webhooks without execution client credentials, supports optional mode, and refuses invalid deliveries", async () => {
    const port = createStripeWebhookVerifyPort({
      webhookSigningSecrets: ["old", "fixture"],
      ownAccountRef: "acct_standalone",
      toleranceSeconds: 120,
      clock: () => timestamp,
    });
    // Without mode, both livemode: true and livemode: false are accepted.
    expect(await port.verifyAndNormalize(signed(event("payment_intent.succeeded", {}, { livemode: true })))).toMatchObject({
      kind: "money", outcome: "succeeded", providerEventId: "evt_fixture",
      providerAuditPayload: { providerAccountRef: "acct_standalone", livemode: true },
    });
    expect(await port.verifyAndNormalize(signed(event("payment_intent.succeeded", {}, { livemode: false })))).toMatchObject({
      kind: "money", outcome: "succeeded",
    });
    // Refusals: bad signature, stale timestamp, malformed body, unsupported event.
    expect(await port.verifyAndNormalize(signed(event("payment_intent.succeeded"), timestamp, "wrong"))).toEqual({ kind: "refusal", reason: "signature" });
    expect(await port.verifyAndNormalize(signed(event("payment_intent.succeeded"), timestamp - 121))).toEqual({ kind: "refusal", reason: "stale" });
    expect(await port.verifyAndNormalize(signed("not-json"))).toEqual({ kind: "refusal", reason: "malformed" });
    expect(await port.verifyAndNormalize(signed(event("customer.created")))).toEqual({ kind: "refusal", reason: "unsupported-event" });
    // With mode pinned, disagreeing livemode is refused.
    const testOnly = createStripeWebhookVerifyPort({ webhookSigningSecrets: ["fixture"], mode: "test", clock: () => timestamp });
    expect(await testOnly.verifyAndNormalize(signed(event("payment_intent.succeeded", {}, { livemode: true })))).toEqual({ kind: "refusal", reason: "unsupported-event" });
    expect(() => createStripeWebhookVerifyPort({ webhookSigningSecrets: ["fixture"], toleranceSeconds: -1 })).toThrow("Invalid signature tolerance");
  });

  it("populates providerCustomerRef on VerifiedMethodEvidence outside fingerprint and rawPayload, and wires into createVerifiedPaymentIngress", async () => {
    const port = createStripeWebhookVerifyPort({ webhookSigningSecrets: ["fixture"], clock: () => timestamp });
    const withoutCustomer = await port.verifyAndNormalize(signed(event("payment_method.automatically_updated", {
      id: "pm_sync_1", card: { brand: "visa", last4: "4242", exp_month: 2, exp_year: 2030 },
    })));
    const withCustomer = await port.verifyAndNormalize(signed(event("payment_method.automatically_updated", {
      id: "pm_sync_1", customer: "cus_sync_1", card: { brand: "visa", last4: "4242", exp_month: 2, exp_year: 2030 },
    })));
    const withExpandedCustomer = await port.verifyAndNormalize(signed(event("setup_intent.succeeded", {
      id: "seti_sync_1", customer: { id: "cus_expanded_1" }, payment_method: "pm_sync_2",
    })));
    if (withoutCustomer.kind !== "method" || withCustomer.kind !== "method" || withExpandedCustomer.kind !== "method") {
      throw new Error("expected method evidence");
    }
    expect(withoutCustomer).not.toHaveProperty("providerCustomerRef");
    expect(withCustomer.providerCustomerRef).toBe("cus_sync_1");
    expect(withCustomer.fingerprint).toBe(withoutCustomer.fingerprint);
    expect(JSON.stringify(withCustomer.providerAuditPayload)).not.toContain("cus_sync_1");
    expect(withExpandedCustomer.providerCustomerRef).toBe("cus_expanded_1");

    const observedInMethodPort: unknown[] = [];
    const ingress = createVerifiedPaymentIngress({
      provider: "stripe",
      verifyPort: port,
      paymentControlPort: {
        ingestPaymentEvent: async () => ({ paymentEventId: "ev-sync", paymentIntentId: null, paymentAttemptId: null, replayed: false }),
      },
      methodRefPort: {
        upsertFromWebhook: async projected => {
          observedInMethodPort.push(projected);
          return { replayed: false };
        },
      },
    });
    const delivery = signed(event("payment_method.automatically_updated", {
      id: "pm_sync_1", customer: "cus_sync_1", card: { brand: "visa", last4: "4242", exp_month: 2, exp_year: 2030 },
    }));
    expect((await ingress.receive(delivery)).status).toBe(200);
    expect(observedInMethodPort[0]).toMatchObject({
      provider: "stripe",
      providerPaymentId: "pm_sync_1",
      providerCustomerRef: "cus_sync_1",
      methodLifecycle: { kind: "method_updated", providerMethodRef: "pm_sync_1" },
    });
    expect(JSON.stringify((observedInMethodPort[0] as { rawPayload: Record<string, unknown> }).rawPayload)).not.toContain("cus_sync_1");
  });
});

it("exports frozen Stripe Payment Element CSP directives covering scripts, frames, API telemetry and images", () => {
  expect(stripePaymentElementCsp).toEqual({
    scriptSrc: ["https://js.stripe.com"],
    frameSrc: ["https://js.stripe.com", "https://hooks.stripe.com"],
    connectSrc: ["https://api.stripe.com", "https://r.stripe.com", "https://m.stripe.network"],
    imgSrc: ["https://*.stripe.com"],
  });
  for (const value of [
    stripePaymentElementCsp,
    stripePaymentElementCsp.scriptSrc,
    stripePaymentElementCsp.frameSrc,
    stripePaymentElementCsp.connectSrc,
    stripePaymentElementCsp.imgSrc,
  ]) {
    expect(Object.isFrozen(value)).toBe(true);
  }
});

describe("readbackPort.readPayment active_checkout handoff recovery", () => {
  const baseRead = (purpose: "active_checkout" | "recovery" = "active_checkout") => ({
    identity: { provider: "stripe", providerPaymentRef: "pi_fixture", intentRef: "intent-a", attemptRef: "attempt-a" },
    expectedMoney: request.money,
    purpose,
  });

  it("returns transient client-confirmed handoff for active_checkout requires_payment_method with no issuer attempt", async () => {
    const { adapter } = subject({
      id: "pi_fixture", status: "requires_payment_method", amount: 2599, currency: "eur", client_secret: "pi_fixture_secret_live",
    });
    const result = await adapter.readbackPort.readPayment(baseRead("active_checkout"));
    expect(result).toMatchObject({
      kind: "pending",
      purpose: "active_checkout",
      observedMoney: request.money,
      handoff: { kind: "client-confirmed", payload: "pi_fixture_secret_live" },
    });
  });

  it.each(["requires_action", "requires_confirmation"] as const)(
    "lowers active_checkout %s to pending and returns client-confirmed handoff",
    async status => {
      const { adapter } = subject({
        id: "pi_fixture", status, amount: 2599, currency: "eur", client_secret: "pi_fixture_secret_action",
      });
      const result = await adapter.readbackPort.readPayment(baseRead("active_checkout"));
      expect(result).toMatchObject({
        kind: "pending",
        purpose: "active_checkout",
        observedMoney: request.money,
        handoff: { kind: "client-confirmed", payload: "pi_fixture_secret_action" },
      });
    },
  );

  const readerOf = (intent: Record<string, unknown>) => createStripePaymentAdapter({
    client: { createPaymentIntent: vi.fn(), retrievePaymentIntent: vi.fn(async () => ({ id: "pi_fixture", amount: 2599, currency: "eur", ...intent })) },
    mode: "test", supportedCurrencies: ["EUR"], webhookSigningSecrets: ["fixture"], clock: () => timestamp,
  });
  const declinedIntent = {
    status: "requires_payment_method", client_secret: "pi_fixture_secret_declined", latest_charge: "ch_declined",
    last_payment_error: { code: "card_declined", decline_code: "insufficient_funds" },
  };

  it("reports a declined intent that takes another method as failed and hands the same intent back for active_checkout only", async () => {
    const declined = readerOf(declinedIntent);
    const active = await declined.readbackPort.readPayment(baseRead("active_checkout"));
    expect(active).toMatchObject({
      kind: "failed", purpose: "active_checkout", observedMoney: request.money,
      handoff: { kind: "client-confirmed", payload: "pi_fixture_secret_declined" },
    });
    const recovery = await declined.readbackPort.readPayment(baseRead("recovery"));
    expect(recovery).toMatchObject({ kind: "failed", purpose: "recovery", observedMoney: request.money });
    expect(recovery).not.toHaveProperty("handoff");
  });

  it("omits handoff for a charged intent with no decline and for a declined intent that already received money", async () => {
    for (const intent of [
      { status: "requires_payment_method", client_secret: "pi_fixture_secret_charged", latest_charge: "ch_prior_attempt" },
      { ...declinedIntent, amount_received: 2599 },
    ]) {
      const result = await readerOf(intent).readbackPort.readPayment(baseRead("active_checkout"));
      expect(result).toMatchObject({ kind: "amount_received" in intent ? "unknown" : "failed", purpose: "active_checkout" });
      expect(result).not.toHaveProperty("handoff");
    }
  });

  it("never hands back a declined intent whose money does not match the order", async () => {
    const result = await readerOf({ ...declinedIntent, amount: 2600 }).readbackPort.readPayment(baseRead("active_checkout"));
    expect(result).toEqual({ ...baseRead("active_checkout"), kind: "unknown", reason: "indeterminate" });
  });

  it("omits handoff for active_checkout processing, requires_capture, succeeded, and canceled intents", async () => {
    const cases = [
      { status: "processing", expectedKind: "pending" },
      { status: "requires_capture", expectedKind: "pending" },
      { status: "succeeded", amount_received: 2599, expectedKind: "succeeded" },
      { status: "canceled", expectedKind: "failed" },
    ] as const;
    for (const item of cases) {
      const adapter = createStripePaymentAdapter({
        client: {
          createPaymentIntent: vi.fn(),
          retrievePaymentIntent: vi.fn(async () => ({
            id: "pi_fixture", status: item.status, amount: 2599, currency: "eur",
            client_secret: "pi_fixture_secret_never_return",
            ...("amount_received" in item ? { amount_received: item.amount_received } : {}),
          })),
        },
        mode: "test", supportedCurrencies: ["EUR"], webhookSigningSecrets: ["fixture"], clock: () => timestamp,
      });
      const result = await adapter.readbackPort.readPayment(baseRead("active_checkout"));
      expect(result).toMatchObject({ kind: item.expectedKind, purpose: "active_checkout" });
      expect(result).not.toHaveProperty("handoff");
    }
  });

  it("keeps recovery purpose unchanged with no handoff for requires_payment_method and requires_action", async () => {
    for (const status of ["requires_payment_method", "requires_action"] as const) {
      const { adapter } = subject({
        id: "pi_fixture", status, amount: 2599, currency: "eur", client_secret: "pi_fixture_secret_recovery",
      });
      const result = await adapter.readbackPort.readPayment(baseRead("recovery"));
      expect(result).toMatchObject({ kind: "failed", purpose: "recovery" });
      expect(result).not.toHaveProperty("handoff");
    }
  });

  it("returns unknown without handoff on amount or currency mismatch", async () => {
    const { adapter } = subject({
      id: "pi_fixture", status: "requires_payment_method", amount: 2599, currency: "eur", client_secret: "pi_fixture_secret_mismatch",
    });
    const amountMismatch = await adapter.readbackPort.readPayment({
      ...baseRead("active_checkout"),
      expectedMoney: { amountMinor: 2600, currency: "EUR" },
    });
    expect(amountMismatch).toMatchObject({ kind: "unknown", reason: "indeterminate" });
    expect(amountMismatch).not.toHaveProperty("handoff");

    const currencyMismatch = await adapter.readbackPort.readPayment({
      ...baseRead("active_checkout"),
      expectedMoney: { amountMinor: 2599, currency: "USD" },
    });
    expect(currencyMismatch).toMatchObject({ kind: "unknown", reason: "indeterminate" });
    expect(currencyMismatch).not.toHaveProperty("handoff");
  });

  it("exposes valid HTTPS origins in stripePaymentElementCsp that compose cleanly into a CSP header", () => {
    for (const list of [stripePaymentElementCsp.scriptSrc, stripePaymentElementCsp.frameSrc, stripePaymentElementCsp.connectSrc]) {
      expect(list.length).toBeGreaterThan(0);
      for (const origin of list) {
        expect(origin).not.toContain("*");
        const parsed = new URL(origin);
        expect(parsed.protocol).toBe("https:");
        expect(parsed.origin).toBe(origin);
      }
    }
    expect(stripePaymentElementCsp.imgSrc.length).toBeGreaterThan(0);
    for (const origin of stripePaymentElementCsp.imgSrc) {
      expect(origin.startsWith("https://")).toBe(true);
    }
    const header = [
      `script-src 'self' ${stripePaymentElementCsp.scriptSrc.join(" ")}`,
      `frame-src 'self' ${stripePaymentElementCsp.frameSrc.join(" ")}`,
      `connect-src 'self' ${stripePaymentElementCsp.connectSrc.join(" ")}`,
      `img-src 'self' ${stripePaymentElementCsp.imgSrc.join(" ")}`,
    ].join("; ");
    expect(header).toContain("script-src 'self' https://js.stripe.com");
    expect(header).toContain("frame-src 'self' https://js.stripe.com https://hooks.stripe.com");
    expect(header).toContain("connect-src 'self' https://api.stripe.com https://r.stripe.com https://m.stripe.network");
    expect(header).toContain("img-src 'self' https://*.stripe.com");
  });
});

describe("closure of a refused USD test renewal", () => {
  const identity = { provider: "stripe", intentRef: "intent-a", attemptRef: "attempt-a", providerPaymentRef: "pi_prior" };
  const expected = { identity, accountRef: "acct_test", orderRef: "order-a", customerRef: "cus_a", methodRef: "pm_a",
    fingerprint: "request-a", failureClass: "soft_retryable" as const, expectedMoney: { amountMinor: 2599, currency: "USD" },
    stillAuthorized: async () => true };
  const declined = { id: "pi_prior", status: "requires_payment_method", amount: 2599, currency: "usd", customer: "cus_a",
    amount_received: 0, latest_charge: "ch_a", payment_method: null, next_action: null,
    last_payment_error: { type: "card_error", code: "card_declined", decline_code: "insufficient_funds" } };
  const canceled = { ...declined, status: "canceled", last_payment_error: null };
  const charge = { id: "ch_a", intent: "pi_prior", method: "pm_a", methodType: "card", customer: "cus_a", amount: 2599, currency: "usd",
    status: "failed", livemode: false, paid: false, captured: false, refunded: false, amountCaptured: 0, amountRefunded: 0 };
  const renewal = { livemode: false, amountCapturable: 0, source: "openlup.payment-control", providerFlow: "off_session_payment",
    mode: "subscription_cycle", orderRef: "order-a", providerRequestFingerprint: "request-a", charge, errorCharge: "ch_a", errorMethod: "pm_a" };
  const before = { intent: declined, localIntentId: "intent-a", chargedAt: null, renewal };
  const after = { ...before, intent: canceled, renewal: { ...renewal, errorMethod: null, errorCharge: null } };
  function setup() {
    const { config } = subject();
    const retrieve = vi.fn<NonNullable<StripePaymentAdapterConfig["client"]["retrievePaymentIntentForRecovery"]>>().mockResolvedValue(after);
    const cancel = vi.fn<NonNullable<StripePaymentAdapterConfig["client"]["cancelPaymentIntent"]>>().mockResolvedValue(canceled);
    const client = { ...config.client, ownAccountRef: "acct_test", retrievePaymentIntentForRecovery: retrieve, cancelPaymentIntent: cancel };
    const options = { ...config, supportedCurrencies: ["USD"], client };
    const close = createStripePaymentAdapter(options).readbackPort.closeDeclinedRenewal!;
    return { close, options, retrieve, cancel };
  }
  it("offers no operation without an exact test rail", () => {
    const { options } = setup();
    for (const change of [{ mode: "live" as const }, { supportedCurrencies: ["EUR"] },
      { client: subject().client }, { client: { ...options.client, ownAccountRef: "" } }])
      expect(createStripePaymentAdapter({ ...options, ...change }).readbackPort.closeDeclinedRenewal).toBeUndefined();
  });
  it("checks the live claim last, cancels once and reads again even on a lost reply", async () => {
    for (const lost of [false, true]) {
      const { retrieve, cancel, close } = setup();
      retrieve.mockResolvedValueOnce(before);
      if (lost) cancel.mockRejectedValueOnce(new Error("lost"));
      const stillAuthorized = vi.fn(async () => true);
      expect(await close({ ...expected, stillAuthorized })).toBe("closed_zero");
      expect(retrieve.mock.invocationCallOrder[0]).toBeLessThan(stillAuthorized.mock.invocationCallOrder[0]!);
      expect(stillAuthorized.mock.invocationCallOrder[0]).toBeLessThan(cancel.mock.invocationCallOrder[0]!);
      expect(await close(expected)).toBe("closed_zero");
      expect(cancel).toHaveBeenCalledExactlyOnceWith("pi_prior");
      expect(retrieve).toHaveBeenCalledTimes(3);
    }
  });
  it("rejects withdrawal, hard stops, missing and contradictory facts before cancellation", async () => {
    const { retrieve, cancel, close } = setup();
    expect(await close({ ...expected, accountRef: "acct_other" })).toBe("unknown");
    expect(await close({ ...expected, identity: { ...identity, providerPaymentRef: "" } })).toBe("unknown");
    expect(retrieve).not.toHaveBeenCalled();
    retrieve.mockResolvedValueOnce(before);
    expect(await close({ ...expected, stillAuthorized: async () => false })).toBe("unknown");
    for (const facts of [
      { intent: declined, localIntentId: "intent-a", chargedAt: null }, { ...before, localIntentId: null },
      ...[{ status: "processing" }, { status: "requires_capture" }, { status: "succeeded" }, { status: "requires_action" },
        { amount: 2500 }, { currency: "eur" }, { amount_received: 1 }, { id: "pi_other" }, { customer: "cus_other" },
        { payment_method: "pm_other" }, { next_action: { type: "authenticate" } }, { last_payment_error: null },
        { last_payment_error: { ...declined.last_payment_error, decline_code: "stolen_card" } },
        { last_payment_error: { ...declined.last_payment_error, decline_code: "unknown_reason" } },
      ].map(change => ({ ...before, intent: { ...declined, ...change } })),
      ...[{ amountCapturable: 1 }, { livemode: true }, { errorMethod: null }, { errorCharge: "ch_other" },
        { providerRequestFingerprint: "different" }, { orderRef: "other" }, { mode: "one_time" }, { providerFlow: "setup" },
        ...[{ paid: true }, { captured: true }, { amountRefunded: 1 }, { method: "pm_other" }, { status: "pending" },
          { intent: "pi_other" }].map(change => ({ charge: { ...charge, ...change } })),
      ].map(change => ({ ...before, renewal: { ...renewal, ...change } })),
    ]) {
      retrieve.mockResolvedValueOnce(facts);
      expect(await close(expected)).toBe("unknown");
    }
    expect(cancel).not.toHaveBeenCalled();
  });
  it("checks any supplied cancellation identity against the original renewal before accepting a clean reread", async () => {
    const metadata = { paymentIntentId: identity.intentRef, orderRef: expected.orderRef,
      providerRequestFingerprint: expected.fingerprint, providerFlow: renewal.providerFlow, source: renewal.source, mode: renewal.mode };
    for (const value of [metadata, ...Object.keys(metadata).map(key => ({ ...metadata, [key]: "other" })),
      undefined, null, [], "bad", { orderRef: expected.orderRef }]) {
      const { retrieve, cancel, close } = setup();
      retrieve.mockResolvedValueOnce(before);
      const reply = { ...canceled, metadata: value };
      cancel.mockResolvedValueOnce(reply);
      expect(await close(expected)).toBe(value === metadata ? "closed_zero" : "unknown");
      expect(cancel).toHaveBeenCalledExactlyOnceWith("pi_prior");
      expect(retrieve).toHaveBeenCalledTimes(2);
    }
  });

  it("rejects contradictory identity on either retrieval and distinguishes an empty reply from a lost reply", async () => {
    const { retrieve, cancel, close } = setup();
    const conflict = { ...declined, metadata: { paymentIntentId: "other" } };
    retrieve.mockResolvedValueOnce({ ...before, intent: conflict });
    expect(await close(expected)).toBe("unknown");
    expect(cancel).not.toHaveBeenCalled();
    const changed = { ...canceled, metadata: { orderRef: "other" } };
    retrieve.mockResolvedValueOnce(before).mockResolvedValueOnce({ ...after, intent: changed });
    expect(await close(expected)).toBe("unknown");
    retrieve.mockResolvedValueOnce(before);
    cancel.mockResolvedValueOnce(undefined as unknown as typeof canceled);
    expect(await close(expected)).toBe("unknown");
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it("preserves mapper conflicts on refusals, cancellations and recovered replies", async () => {
    const { retrieve, cancel, close } = setup();
    const mapped = (status: string, advice_code: string) => {
      const raw = { ...declined, status, last_payment_error: {
        type: "card_error", code: "processing_error", advice_code, charge: charge.id, payment_method: charge.method,
      } };
      return mapStripeIntent(raw, true);
    };
    for (const intent of [mapped("requires_payment_method", "bad advice"), mapped("canceled", "do_not_try_again")]) {
      retrieve.mockResolvedValueOnce({ ...before, intent });
      expect(await close(expected)).toBe("unknown");
    }
    expect(cancel).not.toHaveBeenCalled();
    retrieve.mockResolvedValueOnce(before);
    cancel.mockResolvedValueOnce({ ...canceled, last_payment_error: {
      type: "card_error", code: "card_declined", decline_code: "lost_card",
    } });
    expect(await close(expected)).toBe("unknown");
    expect(cancel).toHaveBeenCalledTimes(1);
    retrieve.mockResolvedValueOnce({ ...before, intent: mapStripeIntent(declined, true) });
    expect(await close(expected)).toBe("closed_zero");
  });
  it("keeps the delayed issuer class distinct and rejects a conflicting cancellation reply", async () => {
    const { retrieve, cancel, close } = setup();
    const delayed = { ...before, intent: { ...declined, last_payment_error: { ...declined.last_payment_error, decline_code: "card_velocity_exceeded" } } };
    retrieve.mockResolvedValueOnce(delayed).mockResolvedValueOnce(delayed);
    expect(await close(expected)).toBe("unknown");
    expect(cancel).not.toHaveBeenCalled();
    expect(await close({ ...expected, failureClass: "soft_retry_delayed" })).toBe("closed_zero");
    retrieve.mockResolvedValueOnce(before);
    cancel.mockResolvedValueOnce({ ...canceled, id: "pi_other" });
    expect(await close(expected)).toBe("unknown");
    retrieve.mockRejectedValueOnce(new Error("lost"));
    expect(await close(expected)).toBe("unknown");
    expect(cancel).toHaveBeenCalledTimes(2);
  });
  it("requires the same failed charge and a conclusive final result", async () => {
    for (const final of [before, { ...after, intent: { ...canceled, amount_received: null } },
      { ...after, intent: { ...canceled, latest_charge: "ch_other" }, renewal: { ...after.renewal, charge: { ...charge, id: "ch_other" } } },
      { ...after, localIntentId: "other" }, { ...after, renewal, intent: { ...canceled, last_payment_error: { ...declined.last_payment_error, decline_code: "lost_card" } } }]) {
      const { retrieve, cancel, close } = setup();
      retrieve.mockResolvedValueOnce(before).mockResolvedValueOnce(final);
      expect(await close(expected)).toBe("unknown");
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });
});

describe("uncollected invalid requests", () => {
  const options = { acceptUncollectedInvalidRequest: true };
  const failed = { id: "pi_fixture", status: "requires_payment_method", amount: 2599, amount_received: 0,
    currency: "eur", client_secret: "transient_fixture", payment_method: null,
    last_payment_error: { type: "invalid_request_error", code: "payment_intent_authentication_failure" } };
  const read = { identity: { provider: "stripe", providerPaymentRef: failed.id, intentRef: "intent-a", attemptRef: "attempt-a" },
    purpose: "recovery" as const, expectedMoney: request.money };

  it("requires opt-in and signature, then reports a failure without issuer refusal or retry advice", async () => {
    const { config, client, adapter } = subject(failed);
    const input = signed(event("payment_intent.payment_failed", failed));
    expect(await adapter.verifyPort.verifyAndNormalize(input)).toEqual({ kind: "refusal", reason: "malformed" });
    expect(await adapter.readbackPort.readPayment(read)).toMatchObject({ kind: "unknown" });
    const enabled = createStripePaymentAdapter({ ...config, ...options });
    expect(await enabled.verifyPort.verifyAndNormalize({ ...input, headers: {} })).toEqual({ kind: "refusal", reason: "signature" });
    const result = await enabled.verifyPort.verifyAndNormalize(input);
    if (result.kind !== "money") throw new Error("expected money evidence");
    expect(result).toMatchObject({ outcome: "failed", money: request.money });
    expect(result).not.toHaveProperty("refusal");
    const projected = projectVerifiedEvidence(result, input, "require-evidence");
    expect(projected).toMatchObject({ eventType: "payment.failed", rawPayload: { failureEvidence: { disposition: "present", refusalVerified: false } } });
    expect(projected.rawPayload).not.toHaveProperty("failureClass");
    const observed = await enabled.readbackPort.readPayment(read);
    expect(observed).toMatchObject({ kind: "failed", observedMoney: request.money });
    expect(observed).not.toHaveProperty("refusal");
    const active = await enabled.readbackPort.readPayment({ ...read, purpose: "active_checkout" });
    expect(active).toMatchObject({ kind: "failed" });
    expect(active).not.toHaveProperty("handoff");
    expect(await createStripeWebhookVerifyPort({ ...config, ...options }).verifyAndNormalize(input)).toEqual(result);
    expect(await enabled.readbackPort.readPayment({ ...read, expectedMoney: { ...request.money, amountMinor: 3 } }))
      .toMatchObject({ kind: "unknown" });
    expect(client.createPaymentIntent).not.toHaveBeenCalled();
  });

  it.each([undefined, "payment_method_provider_timeout", "processing_error"])(
    "accepts uncollected non-issuer evidence with code %s", async code => {
      const intent = { ...failed, last_payment_error: { ...failed.last_payment_error, code } };
      const { config } = subject(intent);
      const adapter = createStripePaymentAdapter({ ...config, ...options });
      expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", intent))))
        .toMatchObject({ kind: "money", outcome: "failed" });
      expect(await adapter.readbackPort.readPayment(read)).toMatchObject({ kind: "failed" });
    });

  it.each([
    { amount_received: 1 }, { amount_received: undefined }, { amount_capturable: 1 }, { status: "processing" },
    { status: "requires_action" }, { payment_method: "pm_attached" }, { payment_method: undefined },
    { processing: { type: "card" } }, { charges: { data: [{ captured: true, amount: 2599 }] } },
    { latest_charge: "ch_unresolved" }, { next_action: { type: "redirect" } },
    { last_payment_error: { ...failed.last_payment_error, payment_intent: "pi_conflict" } },
    { last_payment_error: { ...failed.last_payment_error, network_decline_code: "05" } },
    { last_payment_error: { ...failed.last_payment_error, network_advice_code: "03" } },
    { last_payment_error: { ...failed.last_payment_error, code: "card_declined" } },
    { last_payment_error: { ...failed.last_payment_error, code: "payment_method_provider_decline" } },
    { last_payment_error: { ...failed.last_payment_error, code: "other_unrecognized" } },
    { last_payment_error: { ...failed.last_payment_error, charge: "ch_conflict" } },
    { last_payment_error: { ...failed.last_payment_error, decline_code: "insufficient_funds" } },
    { last_payment_error: { ...failed.last_payment_error, advice_code: "try_again_later" } },
  ])("holds conflicting or incomplete evidence %j", async override => {
    const intent = { ...failed, ...override };
    const { config } = subject(intent);
    const adapter = createStripePaymentAdapter({ ...config, ...options });
    expect(await adapter.verifyPort.verifyAndNormalize(signed(event("payment_intent.payment_failed", intent))))
      .toEqual({ kind: "refusal", reason: "malformed" });
    expect(await adapter.readbackPort.readPayment(read)).toMatchObject({ kind: "unknown" });
    const mapped = mapStripeIntent(intent, false, "readback", options);
    expect(await createStripePaymentAdapter({ ...config, ...options,
      client: { ...config.client, retrievePaymentIntent: async () => mapped } }).readbackPort.readPayment(read))
      .toMatchObject({ kind: "unknown" });
  });
});
