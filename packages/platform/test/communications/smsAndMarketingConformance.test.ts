import { describe, expect, it } from "vitest";
import {
  createConsentPushReceipt,
  createOpaqueSubjectReference,
  createSyncReceipt,
  guardSmsSendRequest,
  isValidE164Phone,
  resolveConsentPushChannel,
  withSmsSendGuards,
  type ConsentPushPort,
  type ConsentPushRequest,
  type ConsentPushResult,
  type EcommerceEventExportRequest,
  type EcommerceEventExportResult,
  type EcommerceEventsPort,
  type ProfileProjection,
  type SmsSendRequest,
  type SmsSendResult,
  type SmsTransport,
  type SmsTransportCapabilities,
  type SyncAudience,
  type SyncBinding,
  type SyncRequest,
} from "../../src/communications/index.js";
import {
  runConsentPushPortConformance,
  runEcommerceEventsPortConformance,
  runSmsTransportConformance,
  type ConsentPushConformanceSubject,
  type EcommerceEventsConformanceSubject,
  type SmsTransportConformanceSubject,
} from "../../src/communications/testing/index.js";

const CANARY_TOKEN = "sms-canary-token/alpha+99";

const TEST_BINDING: SyncBinding = {
  account: "acct:test-1",
  environment: "test",
  namespace: "ns:comms",
  mappingVersion: "v1",
};

const TEST_AUDIENCE: SyncAudience = {
  kind: "audience",
  reference: "aud:primary",
};

const SMS_CAPABILITIES: SmsTransportCapabilities = {
  transactional: true,
  marketing: true,
  otp: true,
  dunning: true,
  messagingServiceId: true,
  idempotencyKey: true,
};

function createReferenceSmsTransport(options?: {
  readonly rateLimitKeys?: ReadonlySet<string>;
}): {
  readonly adapter: SmsTransport;
  readonly readEffectCount: () => number;
  readonly readForwardedIdempotencyKey: () => string | null;
} {
  let effectCount = 0;
  let lastForwardedKey: string | null = null;
  const raw: SmsTransport = {
    providerKind: "synthetic-sms",
    capabilities: SMS_CAPABILITIES,
    async send(request: SmsSendRequest): Promise<SmsSendResult> {
      effectCount += 1;
      lastForwardedKey = request.idempotencyKey;
      if (options?.rateLimitKeys?.has(request.idempotencyKey)) {
        return {
          ok: false,
          reason: "rate_limited",
          retryable: true,
          message: "Provider rate limit exceeded.",
        };
      }
      return {
        ok: true,
        providerMessageId: `sms-msg:${request.idempotencyKey}`,
        status: "queued",
      };
    },
  };
  return {
    adapter: withSmsSendGuards(raw),
    readEffectCount: () => effectCount,
    readForwardedIdempotencyKey: () => lastForwardedKey,
  };
}

function makeSmsSubject(): SmsTransportConformanceSubject {
  const rateLimitKeys = new Set(["sms-rate-limit-1"]);
  const transactionalReq: SmsSendRequest = {
    idempotencyKey: "sms-tx-1",
    toE164: "+14155550100",
    fromOrMessagingServiceId: "ms:default",
    body: "Your order has shipped.",
    purpose: "transactional",
  };
  const dunningReq: SmsSendRequest = {
    idempotencyKey: "sms-dun-1",
    toE164: "+14155550101",
    body: "Payment retry scheduled.",
    purpose: "dunning",
  };
  const invalidRecipientReq: SmsSendRequest = {
    idempotencyKey: "sms-bad-phone-1",
    toE164: "415-555-0100",
    body: "Order update.",
    purpose: "transactional",
  };
  const unverifiedMarketingReq: SmsSendRequest = {
    idempotencyKey: "sms-mkt-no-consent-1",
    toE164: "+14155550102",
    body: "Seasonal offer.",
    purpose: "marketing",
  };
  const verifiedMarketingReq: SmsSendRequest = {
    idempotencyKey: "sms-mkt-ok-1",
    toE164: "+14155550102",
    body: "Seasonal offer.",
    purpose: "marketing",
    consentVerified: true,
  };
  const rateLimitedReq: SmsSendRequest = {
    idempotencyKey: "sms-rate-limit-1",
    toE164: "+14155550103",
    body: "One-time code: 123456.",
    purpose: "otp",
  };

  return {
    subjectId: "reference-sms-adapter",
    sensitiveValues: [CANARY_TOKEN],
    create: () => createReferenceSmsTransport({ rateLimitKeys }),
    fixtures: [
      {
        input: transactionalReq,
        expected: { ok: true, providerMessageId: "sms-msg:sms-tx-1", status: "queued" },
        expectedEffects: 1,
      },
      {
        input: dunningReq,
        expected: { ok: true, providerMessageId: "sms-msg:sms-dun-1", status: "queued" },
        expectedEffects: 1,
      },
      {
        input: invalidRecipientReq,
        expected: {
          ok: false,
          reason: "invalid_recipient",
          retryable: false,
          message: "Recipient phone number must be a valid E.164 number.",
        },
        expectedEffects: 0,
      },
      {
        input: unverifiedMarketingReq,
        expected: {
          ok: false,
          reason: "missing_consent",
          retryable: false,
          message: "Marketing SMS requires verified opt-in consent before dispatch.",
        },
        expectedEffects: 0,
      },
      {
        input: verifiedMarketingReq,
        expected: { ok: true, providerMessageId: "sms-msg:sms-mkt-ok-1", status: "queued" },
        expectedEffects: 1,
      },
      {
        input: rateLimitedReq,
        expected: {
          ok: false,
          reason: "rate_limited",
          retryable: true,
          message: "Provider rate limit exceeded.",
        },
        expectedEffects: 1,
      },
    ],
  };
}

function makeEcommerceEventRequest(
  overrides: Partial<EcommerceEventExportRequest> = {},
): EcommerceEventExportRequest {
  return {
    binding: TEST_BINDING,
    event: {
      schemaVersion: 1,
      sourceId: "evt:order-paid-1",
      sourceType: "order.paid",
      occurredAt: "2026-12-07T08:00:00Z",
      subject: { clientId: "11111111-1111-4111-8111-111111111111" },
      data: {
        orderId: "22222222-2222-4222-8222-222222222222",
        settlementIntentId: "33333333-3333-4333-8333-333333333333",
        purchaseKind: "subscription_initial",
        amountMinor: 4999,
        currency: "USD",
        lines: [{ sku: "SKU-1", quantity: 1, amountMinor: 4999 }],
      },
    },
    subjectReference: "subject:1",
    profileId: "prof_1",
    generation: 1,
    authorityReference: "auth:1",
    classification: "live",
    currencyExponent: 2,
    currencyExponentSource: "iso-4217",
    ...overrides,
  };
}

function makeEcommerceEventsSubject(): EcommerceEventsConformanceSubject {
  const acceptedReq = makeEcommerceEventRequest();
  const historicalReq = makeEcommerceEventRequest({
    classification: "historical",
    event: {
      ...acceptedReq.event,
      sourceId: "evt:historical-1",
    },
  });
  const coolingReq = makeEcommerceEventRequest({
    profileId: "prof_cooling",
    event: {
      ...acceptedReq.event,
      sourceId: "evt:cooling-1",
    },
  });

  return {
    subjectId: "reference-ecommerce-events",
    sensitiveValues: [CANARY_TOKEN],
    create() {
      let effects = 0;
      const adapter: EcommerceEventsPort = {
        async exportEvent(request): Promise<EcommerceEventExportResult> {
          if (request.classification !== "live") {
            return { kind: "refused", reason: "historical" };
          }
          if (request.profileId === "prof_cooling") {
            return { kind: "retryable", reason: "cooling", afterSeconds: 15 };
          }
          effects += 1;
          return { kind: "accepted" };
        },
      };
      return { adapter, readEffectCount: () => effects };
    },
    fixtures: [
      { input: acceptedReq, expected: { kind: "accepted" }, expectedEffects: 1 },
      { input: historicalReq, expected: { kind: "refused", reason: "historical" }, expectedEffects: 0 },
      {
        input: coolingReq,
        expected: { kind: "retryable", reason: "cooling", afterSeconds: 15 },
        expectedEffects: 0,
      },
    ],
  };
}

function makeConsentPushRequest(
  overrides: Partial<ConsentPushRequest> = {},
): ConsentPushRequest {
  return {
    binding: TEST_BINDING,
    audience: TEST_AUDIENCE,
    subjectReference: createOpaqueSubjectReference("subject:1"),
    requestId: "push:1",
    generation: 1,
    deadlineMs: 1000,
    authorizationReference: "auth:1",
    operation: "consent.push",
    payload: {
      action: "grant",
      consentEvidenceReference: "consent-evidence:1",
      channel: "sms",
    },
    ...overrides,
  } as ConsentPushRequest;
}

function makeConsentPushSubject(): ConsentPushConformanceSubject {
  const smsGrant = makeConsentPushRequest({
    requestId: "push:sms-grant-1",
    payload: { action: "grant", consentEvidenceReference: "ev:sms-grant-1", channel: "sms" },
  });
  const emailWithdraw = makeConsentPushRequest({
    requestId: "push:email-withdraw-1",
    audience: { kind: "account-wide" },
    payload: { action: "withdraw", consentEvidenceReference: "ev:email-withdraw-1", channel: "email" },
  });
  const foreignBinding = makeConsentPushRequest({
    requestId: "push:foreign-1",
    binding: { ...TEST_BINDING, account: "acct:foreign" },
  });

  const baseCapabilities: ConsentPushPort["capabilities"] = {
    binding: TEST_BINDING,
    audience: TEST_AUDIENCE,
    operations: {
      "profile.sync": { state: "supported", evidenceReference: "ev:verified", maxRequestBytes: 4096, maxFeedbackItems: 10 },
      "consent.read": { state: "supported", evidenceReference: "ev:verified", maxRequestBytes: 4096, maxFeedbackItems: 10 },
      "erasure.request": { state: "supported", evidenceReference: "ev:verified", maxRequestBytes: 4096, maxFeedbackItems: 10 },
      "erasure.read": { state: "supported", evidenceReference: "ev:verified", maxRequestBytes: 4096, maxFeedbackItems: 10 },
      "consent.push": {
        state: "supported",
        evidenceReference: "ev:verified",
        maxRequestBytes: 4096,
        maxFeedbackItems: 10,
        grantEffect: "audience",
      },
    },
  };

  function echo(req: ConsentPushRequest) {
    return {
      binding: req.binding,
      operation: req.operation,
      subjectReference: req.subjectReference,
      requestId: req.requestId,
      generation: req.generation,
    };
  }

  return {
    subjectId: "reference-consent-push",
    sensitiveValues: [CANARY_TOKEN],
    create() {
      let effects = 0;
      const journal = new Map<string, ConsentPushResult>();
      const adapter: ConsentPushPort = {
        capabilities: baseCapabilities,
        async push(request): Promise<ConsentPushResult> {
          if (request.binding.account !== TEST_BINDING.account) {
            return { ...echo(request), kind: "refused", reason: "binding" };
          }
          if (request.payload.action === "grant" && request.audience.kind === "account-wide") {
            return { ...echo(request), kind: "refused", reason: "invalid_request" };
          }
          const key = `${request.requestId}:${request.subjectReference}`;
          const prior = journal.get(key);
          if (prior) return prior;
          effects += 1;
          const result: ConsentPushResult = {
            ...echo(request),
            kind: "acknowledged",
            receipt: createConsentPushReceipt(request),
            journal: "confirmed",
            reconcileRequired: false,
          };
          journal.set(key, result);
          return result;
        },
      };
      return { adapter, readEffectCount: () => effects };
    },
    fixtures: [
      {
        input: foreignBinding,
        expected: { ...echo(foreignBinding), kind: "refused", reason: "binding" },
        expectedEffects: 0,
      },
      {
        input: smsGrant,
        expected: {
          ...echo(smsGrant),
          kind: "acknowledged",
          receipt: createConsentPushReceipt(smsGrant),
          journal: "confirmed",
          reconcileRequired: false,
        },
        expectedEffects: 1,
        replay: true,
      },
      {
        input: emailWithdraw,
        expected: {
          ...echo(emailWithdraw),
          kind: "acknowledged",
          receipt: createConsentPushReceipt(emailWithdraw),
          journal: "confirmed",
          reconcileRequired: false,
        },
        expectedEffects: 1,
        replay: true,
      },
    ],
  };
}

describe("SmsTransport contracts and pure guards", () => {
  it("validates strict E.164 phone numbers", () => {
    expect(isValidE164Phone("+14155550100")).toBe(true);
    expect(isValidE164Phone("+48500100200")).toBe(true);
    expect(isValidE164Phone("+6831234")).toBe(true);
    expect(isValidE164Phone("14155550100")).toBe(false);
    expect(isValidE164Phone("+014155550100")).toBe(false);
    expect(isValidE164Phone("+1")).toBe(false);
    expect(isValidE164Phone("+1234567890123456")).toBe(false);
    expect(isValidE164Phone("+1 415 555 0100")).toBe(false);
    expect(isValidE164Phone(null)).toBe(false);
  });

  it("refuses invalid E.164 and unverified marketing SMS at zero I/O", async () => {
    let calls = 0;
    const transport = withSmsSendGuards({
      providerKind: "synthetic-sms",
      capabilities: SMS_CAPABILITIES,
      async send(req) {
        calls += 1;
        return { ok: true, providerMessageId: `id:${req.idempotencyKey}`, status: "sent" };
      },
    });

    const badPhone = await transport.send({
      idempotencyKey: "k1",
      toE164: "not-a-phone",
      body: "Hello",
      purpose: "transactional",
    });
    expect(badPhone).toMatchObject({ ok: false, reason: "invalid_recipient", retryable: false });
    expect(calls).toBe(0);

    const noConsent = await transport.send({
      idempotencyKey: "k2",
      toE164: "+14155550100",
      body: "Promo",
      purpose: "marketing",
    });
    expect(noConsent).toMatchObject({ ok: false, reason: "missing_consent", retryable: false });
    expect(calls).toBe(0);

    const okMarketing = await transport.send({
      idempotencyKey: "k3",
      toE164: "+14155550100",
      body: "Promo",
      purpose: "marketing",
      consentVerified: true,
    });
    expect(okMarketing).toEqual({ ok: true, providerMessageId: "id:k3", status: "sent" });
    expect(calls).toBe(1);

    expect(
      guardSmsSendRequest({
        idempotencyKey: "k4",
        toE164: "+14155550100",
        body: "Code 1234",
        purpose: "otp",
      }),
    ).toBeNull();
  });
});

describe("MarketingSync additive phone, SMS consent channel, and neutral helpers", () => {
  it("supports optional nullable phone on ProfileProjection", () => {
    const emailOnly: ProfileProjection = {
      email: "reader@example.invalid",
      externalReference: "cust:1",
      fields: { givenName: "Alex" },
      properties: { tier: "standard" },
    };
    const withPhone: ProfileProjection = { ...emailOnly, phone: "+14155550100" };
    const withNullPhone: ProfileProjection = { ...emailOnly, phone: null };
    expect(emailOnly.phone).toBeUndefined();
    expect(withPhone.phone).toBe("+14155550100");
    expect(withNullPhone.phone).toBeNull();
  });

  it("constructs opaque subject references, sync receipts, and resolves consent push channels", () => {
    const subject = createOpaqueSubjectReference("subject:42");
    expect(subject).toBe("subject:42");
    expect(() => createOpaqueSubjectReference("person@example.invalid")).toThrow(RangeError);
    expect(() => createOpaqueSubjectReference("   ")).toThrow(RangeError);

    const defaultChannelReq = makeConsentPushRequest({
      payload: { action: "grant", consentEvidenceReference: "ev:1" },
    });
    const smsChannelReq = makeConsentPushRequest({
      payload: { action: "grant", consentEvidenceReference: "ev:2", channel: "sms" },
    });
    expect(resolveConsentPushChannel(defaultChannelReq)).toBe("email");
    expect(resolveConsentPushChannel(smsChannelReq)).toBe("sms");

    const profileReq: SyncRequest<"profile.sync"> = {
      binding: TEST_BINDING,
      audience: TEST_AUDIENCE,
      subjectReference: subject,
      requestId: "sync:1",
      generation: 1,
      deadlineMs: 500,
      authorizationReference: "auth:1",
      operation: "profile.sync",
      payload: {
        projection: {
          email: "reader@example.invalid",
          externalReference: "cust:42",
          phone: "+14155550100",
          fields: {},
          properties: {},
        },
        consentEvidenceReference: "ev:1",
      },
    };
    const syncReceipt = createSyncReceipt(profileReq);
    expect(syncReceipt.operation).toBe("profile.sync");
    expect(syncReceipt.request).toEqual(profileReq);
    expect(Object.isFrozen(syncReceipt)).toBe(true);
  });
});

describe("runSmsTransportConformance", () => {
  it("passes for a conforming neutral SMS adapter", async () => {
    const evidence = await runSmsTransportConformance([makeSmsSubject()]);
    expect(evidence.subjects).toHaveLength(1);
    expect(evidence.subjects[0]!.kind).toBe("sms");
    expect(evidence.subjects[0]!.providerKind).toBe("synthetic-sms");
    expect(evidence.subjects[0]!.cases).toEqual([
      "sms:transactional:queued",
      "sms:dunning:queued",
      "sms:transactional:invalid_recipient",
      "sms:marketing:missing_consent",
      "sms:marketing:queued",
      "sms:otp:rate_limited",
    ]);
  });

  it("rejects missing consent guard, invalid recipient I/O, missing idempotency forwarding, proxies, and canary leaks", async () => {
    const base = makeSmsSubject();

    // Negative control: adapter skips invalid E.164 guard
    const unguardedPhone: SmsTransportConformanceSubject = {
      ...base,
      create() {
        let effects = 0;
        let lastKey: string | null = null;
        return {
          readEffectCount: () => effects,
          readForwardedIdempotencyKey: () => lastKey,
          adapter: {
            providerKind: "synthetic-sms",
            capabilities: SMS_CAPABILITIES,
            async send(req) {
              effects += 1;
              lastKey = req.idempotencyKey;
              return { ok: true, providerMessageId: `sms-msg:${req.idempotencyKey}`, status: "queued" };
            },
          },
        };
      },
    };
    await expect(runSmsTransportConformance([unguardedPhone])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:invalid_recipient_guard/,
    );

    // Negative control: adapter validates E.164 but skips marketing consent guard
    const unguardedMarketing: SmsTransportConformanceSubject = {
      ...base,
      create() {
        let effects = 0;
        let lastKey: string | null = null;
        return {
          readEffectCount: () => effects,
          readForwardedIdempotencyKey: () => lastKey,
          adapter: {
            providerKind: "synthetic-sms",
            capabilities: SMS_CAPABILITIES,
            async send(req) {
              if (!isValidE164Phone(req.toE164)) {
                return {
                  ok: false,
                  reason: "invalid_recipient",
                  retryable: false,
                  message: "Recipient phone number must be a valid E.164 number.",
                };
              }
              effects += 1;
              lastKey = req.idempotencyKey;
              return { ok: true, providerMessageId: `sms-msg:${req.idempotencyKey}`, status: "queued" };
            },
          },
        };
      },
    };
    await expect(runSmsTransportConformance([unguardedMarketing])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:missing_consent_guard/,
    );

    // Negative control: idempotency key not forwarded
    const badIdempotency: SmsTransportConformanceSubject = {
      ...base,
      create() {
        const ref = createReferenceSmsTransport({ rateLimitKeys: new Set(["sms-rate-limit-1"]) });
        return {
          ...ref,
          readForwardedIdempotencyKey: () => "wrong-key",
        };
      },
    };
    await expect(runSmsTransportConformance([badIdempotency])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:idempotency_key_forwarding/,
    );

    // Negative control: Proxy adapter rejected
    const proxied: SmsTransportConformanceSubject = {
      ...base,
      create() {
        const ref = createReferenceSmsTransport({ rateLimitKeys: new Set(["sms-rate-limit-1"]) });
        return { ...ref, adapter: new Proxy(ref.adapter, {}) };
      },
    };
    await expect(runSmsTransportConformance([proxied])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:proxy_rejected/,
    );

    // Negative control: canary secret leak detected
    const canaryLeak: SmsTransportConformanceSubject = {
      ...base,
      create() {
        return {
          readEffectCount: () => 1,
          readForwardedIdempotencyKey: () => "sms-tx-1",
          adapter: {
            providerKind: "synthetic-sms",
            capabilities: SMS_CAPABILITIES,
            async send() {
              return {
                ok: false,
                reason: "provider_rejected",
                retryable: false,
                message: `exposed ${CANARY_TOKEN}`,
              };
            },
          },
        };
      },
    };
    await expect(runSmsTransportConformance([canaryLeak])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:secret_leak/,
    );
  });
});

describe("runEcommerceEventsPortConformance", () => {
  it("passes for a conforming EcommerceEventsPort adapter", async () => {
    const evidence = await runEcommerceEventsPortConformance([makeEcommerceEventsSubject()]);
    expect(evidence.subjects).toHaveLength(1);
    expect(evidence.subjects[0]!.cases).toEqual([
      "order.paid:accepted",
      "order.paid:refused",
      "order.paid:retryable",
    ]);
  });

  it("rejects refusal with non-zero I/O, proxies, and canary leaks", async () => {
    const base = makeEcommerceEventsSubject();

    const refusalWithIo: EcommerceEventsConformanceSubject = {
      ...base,
      create() {
        let effects = 0;
        return {
          readEffectCount: () => effects,
          adapter: {
            async exportEvent(req) {
              effects += 1;
              if (req.classification !== "live") return { kind: "refused", reason: "historical" };
              return { kind: "accepted" };
            },
          },
        };
      },
    };
    await expect(runEcommerceEventsPortConformance([refusalWithIo])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:effect_count/,
    );

    const proxied: EcommerceEventsConformanceSubject = {
      ...base,
      create: async (input) => {
        const res = await base.create(input);
        return { ...res, adapter: new Proxy(res.adapter, {}) };
      },
    };
    await expect(runEcommerceEventsPortConformance([proxied])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:proxy_rejected/,
    );

    const leaky: EcommerceEventsConformanceSubject = {
      ...base,
      create() {
        return {
          readEffectCount: () => 0,
          adapter: {
            async exportEvent() {
              throw new Error(`secret=${CANARY_TOKEN}`);
            },
          },
        };
      },
    };
    await expect(runEcommerceEventsPortConformance([leaky])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:secret_leak/,
    );
  });
});

describe("runConsentPushPortConformance", () => {
  it("passes for a conforming ConsentPushPort adapter across SMS and email channels", async () => {
    const evidence = await runConsentPushPortConformance([makeConsentPushSubject()]);
    expect(evidence.subjects).toHaveLength(1);
    expect(evidence.subjects[0]!.cases).toEqual([
      "consent.push:sms:grant:refused",
      "consent.push:sms:grant:acknowledged:replay",
      "consent.push:email:withdraw:acknowledged:replay",
    ]);
  });

  it("rejects duplicate replay effects, proxies, and canary leaks", async () => {
    const base = makeConsentPushSubject();

    const nonIdempotentReplay: ConsentPushConformanceSubject = {
      ...base,
      create: async (input) => {
        const res = await base.create(input);
        let extraEffects = 0;
        let calls = 0;
        return {
          readEffectCount: () => res.readEffectCount() + extraEffects,
          adapter: {
            capabilities: res.adapter.capabilities,
            async push(req) {
              const out = await res.adapter.push(req);
              calls += 1;
              if (calls === 2) extraEffects += 1;
              return out;
            },
          },
        };
      },
    };
    await expect(runConsentPushPortConformance([nonIdempotentReplay])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:effect_count/,
    );

    const proxied: ConsentPushConformanceSubject = {
      ...base,
      create: async (input) => {
        const res = await base.create(input);
        return { ...res, adapter: new Proxy(res.adapter, {}) };
      },
    };
    await expect(runConsentPushPortConformance([proxied])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:proxy_rejected/,
    );

    const leaky: ConsentPushConformanceSubject = {
      ...base,
      create: async (input) => {
        const res = await base.create(input);
        return {
          ...res,
          adapter: {
            capabilities: res.adapter.capabilities,
            async push() {
              throw new Error(`leaked ${CANARY_TOKEN}`);
            },
          },
        };
      },
    };
    await expect(runConsentPushPortConformance([leaky])).rejects.toThrow(
      /COMMUNICATIONS_CONFORMANCE:secret_leak/,
    );
  });
});
