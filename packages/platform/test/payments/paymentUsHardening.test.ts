import { describe, expect, it, vi } from "vitest";
import {
  createVerifiedPaymentIngress,
  paymentPayloadFingerprint,
  runPaymentAdapterConformance,
} from "@openlup/platform/payments";
import type {
  PaymentAdapterCapabilities,
  PaymentAuthorizationCaptureRequest,
  PaymentAuthorizationCaptureResult,
  PaymentMethodFamily,
  PaymentRefundCreateRequest,
  PaymentRefundCreateResult,
  PaymentRefundObservation,
  VerifiedPaymentEvidence,
} from "@openlup/platform/payments/contracts";
import type { PaymentAdapterTestSubject } from "@openlup/platform/payments/testing";
import { RECIPE_SCHEMA_V1, validateRecipeManifest } from "@openlup/platform/recipe-guardrails";

const USD_50 = { amountMinor: 5000, currency: "USD" };

function buildUsSubject(options?: {
  methodFamilies?: readonly PaymentMethodFamily[];
  executionFamily?: PaymentMethodFamily;
  refundCreate?: "supported" | "unsupported";
  authorizationCaptureSplit?: "supported" | "unsupported";
  createRefund?: (request: PaymentRefundCreateRequest) => Promise<PaymentRefundCreateResult>;
  captureAuthorization?: (request: PaymentAuthorizationCaptureRequest) => Promise<PaymentAuthorizationCaptureResult>;
  refundObservation?: PaymentRefundObservation;
}): PaymentAdapterTestSubject {
  const provider = "us_demo_provider";
  const identity = {
    provider,
    providerPaymentRef: "pay_us_001",
    intentRef: "intent_us_001",
    attemptRef: "attempt_us_001",
  };
  const methodFamilies: readonly PaymentMethodFamily[] = options?.methodFamilies ?? ["card", "ach"];
  const refundCreate = options?.refundCreate ?? "supported";
  const authorizationCaptureSplit = options?.authorizationCaptureSplit ?? "supported";

  const capabilities: PaymentAdapterCapabilities = {
    providerKind: provider,
    captureFlows: [
      { kind: "hosted_checkout", handoff: "redirect", methodFamilies },
    ],
    supportedCurrencies: ["USD"],
    requiresStoredMandateEvidence: false,
    assessMandate: () => ({ chargeable: false }),
    unattendedChargeFlow: "unattended",
    payerContext: { requiresPayerBlock: false, customerRefFallsBackToContactEmail: false },
    methodHealth: { requiresCustomerRef: false, requiredMethodKind: null, requiresPayerContact: false },
    terminalOutcomeReporting: { kind: "inbound_event", silenceBecomesSuspectAfterMinutes: 60 },
    mandateUpsertIsSubscriptionScoped: false,
    unattended: "unsupported",
    readback: "supported",
    close: "unsupported",
    exactAbsence: "unsupported",
    refundObservation: "supported",
    refundCreate,
    authorizationCaptureSplit,
  };

  const refundObservation: PaymentRefundObservation = options?.refundObservation ?? {
    kind: "event-delta",
    operationId: "ref_delta_001",
    originalPaymentMoney: USD_50,
    refundedMoney: { amountMinor: 1500, currency: "USD" },
  };

  const succeededInput = {
    rawBody: new TextEncoder().encode('{"event":"succeeded"}'),
    headers: { "x-signature": "sig-1" },
    receivedAt: "2026-12-07T08:00:00.000Z",
  };
  const refundInput = {
    rawBody: new TextEncoder().encode('{"event":"refunded","delta":1500}'),
    headers: { "x-signature": "sig-2" },
    receivedAt: "2026-12-07T08:05:00.000Z",
  };

  const succeededEvidence: VerifiedPaymentEvidence = {
    ...identity,
    kind: "money",
    providerEventId: "evt_us_succeeded_001",
    providerOccurredAt: "2026-12-07T08:00:00.000Z",
    fingerprint: paymentPayloadFingerprint({ event: "succeeded" }),
    outcome: "succeeded",
    money: USD_50,
  };
  const refundEvidence: VerifiedPaymentEvidence = {
    ...identity,
    kind: "money",
    providerEventId: "evt_us_refund_001",
    providerOccurredAt: "2026-12-07T08:05:00.000Z",
    fingerprint: paymentPayloadFingerprint({ event: "refunded", operationId: refundObservation.operationId }),
    outcome: "refunded",
    money: USD_50,
    refund: refundObservation,
  };

  const verification = [
    { input: succeededInput, expected: succeededEvidence },
    { input: refundInput, expected: refundEvidence },
  ];

  const defaultCreateRefund = async (request: PaymentRefundCreateRequest): Promise<PaymentRefundCreateResult> => {
    if (!request.providerIdempotencyKey.trim()) {
      return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
    }
    return {
      kind: "accepted",
      providerRefundRef: `ref_${request.providerPaymentRef}`,
      status: "pending",
      money: request.money,
    };
  };

  const defaultCaptureAuthorization = async (
    request: PaymentAuthorizationCaptureRequest,
  ): Promise<PaymentAuthorizationCaptureResult> => {
    if (!request.providerIdempotencyKey.trim()) {
      return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
    }
    if (!Number.isSafeInteger(request.money.amountMinor) || request.money.amountMinor <= 0) {
      return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
    }
    if (request.authorizedMoney && request.money.amountMinor > request.authorizedMoney.amountMinor) {
      return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
    }
    return {
      kind: "captured",
      providerCaptureRef: `cap_${request.providerAuthorizationRef}`,
      status: "succeeded",
      money: request.money,
    };
  };

  return {
    subjectId: provider,
    executionInput: {
      ...identity,
      fingerprint: "fp_us_001",
      providerIdempotencyKey: "idem_us_001",
      money: USD_50,
      mode: "test",
      purpose: "initial",
      methodSelection: { family: options?.executionFamily ?? "ach" },
    },
    readbackInput: {
      identity,
      expectedMoney: USD_50,
      purpose: "active_checkout",
    },
    ...(refundCreate === "supported"
      ? {
          refundCreateInput: {
            providerPaymentRef: identity.providerPaymentRef,
            providerIdempotencyKey: "idem_refund_001",
            money: { amountMinor: 1500, currency: "USD" },
            reason: "customer_requested",
          },
        }
      : {}),
    ...(authorizationCaptureSplit === "supported"
      ? {
          authorizationCaptureInput: {
            providerAuthorizationRef: "auth_us_001",
            providerIdempotencyKey: "idem_capture_001",
            money: USD_50,
            authorizedMoney: USD_50,
            finalCapture: true,
          },
        }
      : {}),
    verification,
    adapter: {
      capabilities,
      attemptPort: {
        validateInput: () => {},
        execute: async () => ({
          outcome: { kind: "attempt", status: "processing" },
          dispatch: { kind: "dispatched", providerPaymentRef: identity.providerPaymentRef },
          handoff: { kind: "redirect", url: "https://checkout.example.test/ach/session" },
          diagnostics: { methodFamily: options?.executionFamily ?? "ach" },
        }),
      },
      verifyPort: {
        verifyAndNormalize: async (input) => {
          const match = verification.find((row) => row.input.rawBody === input.rawBody);
          return match ? match.expected : { kind: "refusal", reason: "unsupported-event" };
        },
      },
      readbackPort: {
        readPayment: async () => ({
          kind: "pending",
          identity,
          expectedMoney: USD_50,
          observedMoney: USD_50,
          purpose: "active_checkout",
          providerOccurredAt: null,
        }),
      },
      ...(refundCreate === "supported" ? { createRefund: options?.createRefund ?? defaultCreateRefund } : {}),
      ...(authorizationCaptureSplit === "supported"
        ? { captureAuthorization: options?.captureAuthorization ?? defaultCaptureAuthorization }
        : {}),
    },
  };
}

function validRecipeManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    id: "payments/acme-us-pay",
    domain: "payments",
    providerKind: "acme_us_pay",
    displayName: "Acme US Pay (REST v1)",
    summary: "Reference US payment recipe supporting ACH, refund creation, and auth/capture split.",
    providerApiVersion: "v1",
    regions: ["US"],
    capabilityTags: ["ach", "cards", "refund-create", "auth-capture-split"],
    status: "verified",
    openlupPlatformRange: "^1.7.0",
    testedAgainstPlatformVersion: "1.7.0",
    contractImports: ["@openlup/platform/payments", "@openlup/platform/payments/contracts"],
    conformanceRunner: {
      importPath: "@openlup/platform/payments/testing",
      exportName: "runPaymentAdapterConformance",
    },
    sdkPolicy: "zero-dep-fetch",
    egressOrigins: ["https://api.acme-us-pay.example"],
    webhookAuth: "hmac-sha1",
    browserSurface: { kind: "none" },
    supportedCurrenciesPolicy: "host-configured",
    staticCapabilities: { providerKind: "acme_us_pay" },
    liveQualification: {
      status: "offline-protocol-only",
      checklist: "LIVE_QUALIFICATION.md",
    },
    files: {
      serverEntry: "server/index.ts",
      conformanceTest: "tests/conformance.test.ts",
      mountProofTest: "tests/mount-proof.test.ts",
      liveQualificationDoc: "LIVE_QUALIFICATION.md",
      allFiles: [
        "recipe.json",
        "LIVE_QUALIFICATION.md",
        "server/index.ts",
        "tests/conformance.test.ts",
        "tests/mount-proof.test.ts",
      ],
    },
    ...overrides,
  };
}

describe("PaymentAdapter US hardening", () => {
  it("passes conformance for ACH, refundCreate, authorizationCaptureSplit, and event-delta refunds", async () => {
    const report = await runPaymentAdapterConformance([buildUsSubject()]);
    expect(report.cases.every((entry) => entry.passed)).toBe(true);
    expect(report.cases.map((entry) => entry.name)).toEqual(
      expect.arrayContaining([
        "refundCreate capability and refusals",
        "authorizationCaptureSplit capability and refusals",
        "execution, verification, capability and exact readback",
      ]),
    );
  });

  it("keeps legacy adapters omitting optional US capabilities 100% backward compatible", async () => {
    const legacy = buildUsSubject({
      methodFamilies: ["card"],
      executionFamily: "card",
      refundCreate: "unsupported",
      authorizationCaptureSplit: "unsupported",
      refundObservation: {
        kind: "cumulative-snapshot",
        operationId: "ref_snap_001",
        originalPaymentMoney: USD_50,
        refundedMoney: { amountMinor: 5000, currency: "USD" },
      },
    });
    const report = await runPaymentAdapterConformance([legacy]);
    expect(report.cases.every((entry) => entry.passed)).toBe(true);
    expect(report.cases.some((entry) => entry.name.includes("refundCreate"))).toBe(false);
    expect(report.cases.some((entry) => entry.name.includes("authorizationCaptureSplit"))).toBe(false);
  });

  it("rejects ACH execution when ach is not declared in captureFlows", async () => {
    const subject = buildUsSubject({ methodFamilies: ["card"], executionFamily: "ach" });
    await expect(runPaymentAdapterConformance([subject])).rejects.toThrow("ach capture flow declared");
  });

  it("enforces refundCreate method presence, input presence, and negative controls", async () => {
    const missingMethod = buildUsSubject();
    delete missingMethod.adapter.createRefund;
    await expect(runPaymentAdapterConformance([missingMethod])).rejects.toThrow("refundCreate method present");

    const missingInput = buildUsSubject();
    delete missingInput.refundCreateInput;
    await expect(runPaymentAdapterConformance([missingInput])).rejects.toThrow("refundCreate input present");

    const acceptsNonPositive = buildUsSubject({
      createRefund: async (req) => ({
        kind: "accepted",
        providerRefundRef: "ref_bad",
        status: "pending",
        money: req.money,
      }),
    });
    await expect(runPaymentAdapterConformance([acceptsNonPositive])).rejects.toThrow(
      "refundCreate refuses non-positive amount",
    );

    const acceptsEmptyKey = buildUsSubject({
      createRefund: async (req) => {
        if (req.money.amountMinor <= 0) {
          return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
        }
        return {
          kind: "accepted",
          providerRefundRef: "ref_no_key",
          status: "pending",
          money: req.money,
        };
      },
    });
    await expect(runPaymentAdapterConformance([acceptsEmptyKey])).rejects.toThrow(
      "refundCreate refuses empty idempotency key",
    );
  });

  it("enforces authorizationCaptureSplit method presence, input presence, and exceed-auth refusal", async () => {
    const missingMethod = buildUsSubject();
    delete missingMethod.adapter.captureAuthorization;
    await expect(runPaymentAdapterConformance([missingMethod])).rejects.toThrow(
      "authorizationCaptureSplit method present",
    );

    const missingInput = buildUsSubject();
    delete missingInput.authorizationCaptureInput;
    await expect(runPaymentAdapterConformance([missingInput])).rejects.toThrow(
      "authorizationCaptureSplit input present",
    );

    const acceptsNonPositive = buildUsSubject({
      captureAuthorization: async (req) => ({
        kind: "captured",
        providerCaptureRef: "cap_bad",
        status: "succeeded",
        money: req.money,
      }),
    });
    await expect(runPaymentAdapterConformance([acceptsNonPositive])).rejects.toThrow(
      "authorizationCaptureSplit refuses non-positive amount",
    );

    const acceptsOverCapture = buildUsSubject({
      captureAuthorization: async (req) => {
        if (!req.providerIdempotencyKey.trim() || req.money.amountMinor <= 0) {
          return { kind: "refused", refusal: { code: "invalid_request", hints: [] } };
        }
        return {
          kind: "captured",
          providerCaptureRef: "cap_over",
          status: "succeeded",
          money: req.money,
        };
      },
    });
    await expect(runPaymentAdapterConformance([acceptsOverCapture])).rejects.toThrow(
      "authorizationCaptureSplit refuses capture exceeding authorization",
    );
  });

  it("validates event-delta PaymentRefundObservation in conformance and verified ingress", async () => {
    const invalidDelta = buildUsSubject({
      refundObservation: {
        kind: "event-delta",
        operationId: "ref_overflow",
        originalPaymentMoney: USD_50,
        refundedMoney: { amountMinor: 5001, currency: "USD" },
      },
    });
    await expect(runPaymentAdapterConformance([invalidDelta])).rejects.toThrow(
      "event-delta refund observation valid",
    );

    const subject = buildUsSubject({
      refundObservation: {
        kind: "event-delta",
        operationId: "ref_delta_partial",
        originalPaymentMoney: USD_50,
        refundedMoney: { amountMinor: 2000, currency: "USD" },
      },
    });
    const ingest = vi.fn(async () => ({
      paymentEventId: "evt_local_1",
      paymentIntentId: "intent_us_001",
      paymentAttemptId: "attempt_us_001",
      replayed: false,
    }));
    const apply = vi.fn(async () => ({ replayed: false }));
    const ingress = createVerifiedPaymentIngress({
      provider: subject.adapter.capabilities.providerKind,
      verifyPort: subject.adapter.verifyPort,
      paymentControlPort: { ingestPaymentEvent: ingest, applyPaymentResult: apply },
    });
    const res = await ingress.receive(subject.verification[1].input);
    expect(res.status).toBe(200);
    expect(apply).toHaveBeenCalledWith(
      expect.objectContaining({ resultStatus: "partially_refunded" }),
    );
  });

  it("accepts hmac-sha1 webhookAuth in RECIPE_SCHEMA_V1 and rejects unknown algorithms", () => {
    const webhookAuthEnum = RECIPE_SCHEMA_V1.properties?.webhookAuth?.enum;
    expect(webhookAuthEnum).toContain("hmac-sha1");

    const accepted = validateRecipeManifest(validRecipeManifest({ webhookAuth: "hmac-sha1" }));
    expect(accepted).toEqual({ ok: true, errors: [] });

    const rejected = validateRecipeManifest(validRecipeManifest({ webhookAuth: "md5-legacy" }));
    expect(rejected.ok).toBe(false);
    expect(rejected.errors.some((error) => error.includes("$.webhookAuth"))).toBe(true);
  });
});
