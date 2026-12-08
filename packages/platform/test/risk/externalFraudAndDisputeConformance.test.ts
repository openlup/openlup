import { describe, expect, it } from "vitest";
import {
  runDisputeAutomationPortConformance,
  runExternalFraudPortConformance,
  type DisputeAutomationCapabilities,
  type DisputeAutomationPort,
  type DisputeStatusRequest,
  type DisputeSubmissionRequest,
  type ExternalFraudCapabilities,
  type ExternalFraudDecision,
  type ExternalFraudEvaluationRequest,
  type ExternalFraudOutcomeReport,
  type ExternalFraudPort,
} from "../../src/risk/index.js";

const CANARY_CREDENTIAL = "canary-auth-marker-alpha";
const CANARY_EMAIL = "buyer.canary@example.invalid";

function makeFraudRequest(
  overrides: Partial<ExternalFraudEvaluationRequest> = {},
): ExternalFraudEvaluationRequest {
  return {
    idempotencyKey: "fraud-eval-0001",
    orderId: "ord-de-1001",
    amountMinor: 8900,
    currencyCode: "EUR",
    phase: "pre_auth",
    customerId: "cust-001",
    billingAddress: {
      countryCode: "DE",
      postalCode: "10115",
      city: "Berlin",
    },
    shippingAddress: {
      countryCode: "DE",
      postalCode: "10115",
      city: "Berlin",
    },
    paymentMethodKind: "card",
    items: [{ sku: "ITEM-A1", quantity: 1, unitAmountMinor: 8900 }],
    ...overrides,
  };
}

function makeOutcomeReport(
  overrides: Partial<ExternalFraudOutcomeReport> = {},
): ExternalFraudOutcomeReport {
  return {
    idempotencyKey: "fraud-outcome-0001",
    orderId: "ord-de-1001",
    providerReference: "fref-1001",
    outcomeKind: "fulfilled",
    occurredAtIso: "2026-06-15T10:30:00Z",
    ...overrides,
  };
}

function createSyntheticFraudAdapter(config: {
  capabilities?: Partial<ExternalFraudCapabilities>;
  decision?: ExternalFraudDecision;
  transientFailure?: boolean;
  defect?:
    | "io_on_invalid_input"
    | "retryable_invalid_input"
    | "leak_in_refusal"
    | "leak_in_throw"
    | "throw_on_transient"
    | "non_retryable_transient"
    | "undeclared_guarantee";
} = {}) {
  let ioCount = 0;
  const caps: ExternalFraudCapabilities = {
    providerKind: "synthetic_fraud_guard",
    supportsPreAuth: true,
    supportsPostAuth: true,
    supportsGuarantee: true,
    supportsAsyncWebhook: false,
    ...config.capabilities,
  };

  const adapter: ExternalFraudPort = {
    capabilities: () => caps,
    async evaluateOrder(request) {
      const invalid =
        request.orderId.trim().length === 0 ||
        request.idempotencyKey.trim().length === 0 ||
        !Number.isSafeInteger(request.amountMinor) ||
        request.amountMinor < 0 ||
        !/^[A-Z]{3}$/u.test(request.currencyCode);

      if (invalid) {
        if (config.defect === "io_on_invalid_input") {
          ioCount += 1;
        }
        return {
          outcome: "refused",
          reasonCodes: ["invalid_request"],
          retryable: config.defect === "retryable_invalid_input",
          message: "Request validation failed.",
        };
      }

      ioCount += 1;

      if (config.transientFailure) {
        if (config.defect === "leak_in_throw") {
          throw new Error(`Upstream failure with ${CANARY_CREDENTIAL}`);
        }
        if (config.defect === "throw_on_transient") {
          throw new Error("Upstream timeout");
        }
        return {
          outcome: "refused",
          reasonCodes: ["provider_unavailable"],
          retryable: config.defect !== "non_retryable_transient",
          message:
            config.defect === "leak_in_refusal"
              ? `Upstream rejected credential ${CANARY_CREDENTIAL} for ${CANARY_EMAIL}`
              : "Upstream service temporarily unavailable.",
        };
      }

      const decision = config.decision ?? "approve";
      return {
        outcome: "evaluated",
        decision,
        score: decision === "approve" ? 12 : decision === "review" ? 58 : 94,
        reasonCodes: decision === "approve" ? ["low_risk"] : [`decision_${decision}`],
        guaranteeEligible:
          config.defect === "undeclared_guarantee"
            ? true
            : caps.supportsGuarantee && decision === "approve",
        providerReference: `fref-${request.orderId}`,
        retryable: false,
      };
    },
    async reportOutcome(request) {
      if (request.orderId.trim().length === 0 || request.idempotencyKey.trim().length === 0) {
        return { outcome: "refused", retryable: false, message: "Invalid outcome report." };
      }
      ioCount += 1;
      return { outcome: "recorded" };
    },
  };

  return {
    adapter,
    readIoCount: () => ioCount,
  };
}

function makeDisputeSubmitRequest(
  overrides: Partial<DisputeSubmissionRequest> = {},
): DisputeSubmissionRequest {
  return {
    idempotencyKey: "disp-submit-0001",
    orderId: "ord-us-2001",
    paymentDisputeId: "pdisp-2001",
    amountMinor: 12500,
    currencyCode: "USD",
    reasonCode: "product_not_received",
    evidence: [
      {
        kind: "delivery_confirmation",
        description: "Carrier confirmed delivery at destination address.",
        contentReference: "ev-ref-001",
      },
    ],
    dueByIso: "2026-07-01T00:00:00Z",
    ...overrides,
  };
}

function createSyntheticDisputeAdapter(config: {
  capabilities?: Partial<DisputeAutomationCapabilities>;
  transientFailure?: boolean;
  defect?:
    | "non_idempotent_reference"
    | "missing_status_readback"
    | "io_on_invalid_submit"
    | "io_on_invalid_status"
    | "leak_in_refusal"
    | "leak_in_throw"
    | "throw_on_transient"
    | "non_retryable_transient";
} = {}) {
  let ioCount = 0;
  let seq = 0;
  const byIdempotencyKey = new Map<string, string>();
  const byReference = new Map<string, { status: "evidence_submitted" | "open" }>();

  const caps: DisputeAutomationCapabilities = {
    providerKind: "synthetic_dispute_desk",
    supportsEvidenceSubmission: true,
    supportsAutoRepresentment: true,
    supportsStatusSync: true,
    ...config.capabilities,
  };

  const adapter: DisputeAutomationPort = {
    capabilities: () => caps,
    async submitDispute(request) {
      const invalid =
        request.idempotencyKey.trim().length === 0 ||
        request.orderId.trim().length === 0 ||
        request.paymentDisputeId.trim().length === 0 ||
        !Number.isSafeInteger(request.amountMinor) ||
        request.amountMinor < 0;

      if (invalid) {
        if (config.defect === "io_on_invalid_submit") {
          ioCount += 1;
        }
        return {
          outcome: "refused",
          retryable: false,
          reasonCodes: ["invalid_request"],
          message: "Dispute submission validation failed.",
        };
      }

      ioCount += 1;

      if (config.transientFailure) {
        if (config.defect === "leak_in_throw") {
          throw new Error(`Dispute upstream error: ${CANARY_CREDENTIAL}`);
        }
        if (config.defect === "throw_on_transient") {
          throw new Error("Dispute upstream timeout");
        }
        return {
          outcome: "refused",
          retryable: config.defect !== "non_retryable_transient",
          reasonCodes: ["provider_unavailable"],
          message:
            config.defect === "leak_in_refusal"
              ? `Dispute upstream rejected ${CANARY_CREDENTIAL}`
              : "Dispute automation service temporarily unavailable.",
        };
      }

      const existing = byIdempotencyKey.get(request.idempotencyKey);
      if (existing && config.defect !== "non_idempotent_reference") {
        return {
          outcome: "submitted",
          disputeReference: existing,
          status: "evidence_submitted",
          retryable: false,
          replayed: true,
        };
      }

      seq += 1;
      const disputeReference = `disp-ref-${seq}`;
      byIdempotencyKey.set(request.idempotencyKey, disputeReference);
      if (config.defect !== "missing_status_readback") {
        byReference.set(disputeReference, { status: "evidence_submitted" });
      }
      return {
        outcome: "submitted",
        disputeReference,
        status: "evidence_submitted",
        retryable: false,
        replayed: false,
      };
    },
    async getDisputeStatus(request: DisputeStatusRequest) {
      if (request.disputeReference.trim().length === 0) {
        if (config.defect === "io_on_invalid_status") {
          ioCount += 1;
        }
        return {
          outcome: "refused",
          retryable: false,
          message: "disputeReference must be non-blank.",
        };
      }
      ioCount += 1;
      const found = byReference.get(request.disputeReference);
      if (!found) {
        return {
          outcome: "not_found",
          retryable: false,
          message: "Dispute reference not found.",
        };
      }
      return {
        outcome: "found",
        disputeReference: request.disputeReference,
        status: found.status,
        updatedAtIso: "2026-06-15T11:00:00Z",
        retryable: false,
      };
    },
  };

  return {
    adapter,
    readIoCount: () => ioCount,
  };
}

describe("runExternalFraudPortConformance", () => {
  it("passes for a conformant synthetic ExternalFraudPort across approve, review, decline, refusals, transient failure, and reportOutcome", async () => {
    const evidence = await runExternalFraudPortConformance({
      id: "synthetic-fraud-happy",
      approveEvaluate: () => ({
        ...createSyntheticFraudAdapter({ decision: "approve" }),
        request: makeFraudRequest(),
      }),
      reviewEvaluate: () => ({
        ...createSyntheticFraudAdapter({ decision: "review" }),
        request: makeFraudRequest({ idempotencyKey: "fraud-eval-review", orderId: "ord-de-1002" }),
      }),
      declineEvaluate: () => ({
        ...createSyntheticFraudAdapter({ decision: "decline" }),
        request: makeFraudRequest({ idempotencyKey: "fraud-eval-decline", orderId: "ord-de-1003" }),
      }),
      transientFailureEvaluate: () => ({
        ...createSyntheticFraudAdapter({ transientFailure: true }),
        request: makeFraudRequest({ idempotencyKey: "fraud-eval-transient" }),
      }),
      reportOutcome: () => ({
        ...createSyntheticFraudAdapter(),
        request: makeOutcomeReport(),
      }),
      sensitiveValues: [CANARY_CREDENTIAL, CANARY_EMAIL],
    });

    expect(evidence.subjectId).toBe("synthetic-fraud-happy");
    expect(evidence.providerKind).toBe("synthetic_fraud_guard");
    expect(evidence.ledger.some((entry) => entry.scenario === "approve-evaluate")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.scenario === "review-evaluate")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.scenario === "decline-evaluate")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "transient-failure")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "outcome-report")).toBe(true);
    expect(
      evidence.ledger.filter((entry) => entry.role === "zero-io-refusal").every((entry) => entry.ioDelta === 0),
    ).toBe(true);
  });

  it("rejects invalid capabilities declaration (neither pre-auth nor post-auth supported)", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-bad-caps",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter({
            capabilities: { supportsPreAuth: false, supportsPostAuth: false },
          }),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({
            capabilities: { supportsPreAuth: false, supportsPostAuth: false },
            transientFailure: true,
          }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:unsupported_evaluation_phase/u);
  });

  it("rejects invalid input refusal that performs I/O", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-io-on-invalid",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter({ defect: "io_on_invalid_input" }),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:refusal_performed_io/u);
  });

  it("rejects invalid input refusal marked retryable", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-retryable-invalid",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter({ defect: "retryable_invalid_input" }),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:invalid_input_refusal/u);
  });

  it("rejects secret or PII canary leaks in refusal diagnostics", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-leak-refusal",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter(),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true, defect: "leak_in_refusal" }),
          request: makeFraudRequest(),
        }),
        sensitiveValues: [CANARY_CREDENTIAL, CANARY_EMAIL],
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:secret_leak/u);
  });

  it("rejects secret canary leaks in thrown errors", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-leak-throw",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter(),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true, defect: "leak_in_throw" }),
          request: makeFraudRequest(),
        }),
        sensitiveValues: [CANARY_CREDENTIAL],
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:secret_leak/u);
  });

  it("rejects uncaught exceptions on transient failure", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-uncaught-transient",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter(),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true, defect: "throw_on_transient" }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:uncaught_throw/u);
  });

  it("rejects non-retryable transient failure results", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-non-retryable-transient",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter(),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({ transientFailure: true, defect: "non_retryable_transient" }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:invalid_transient_failure/u);
  });

  it("rejects undeclared guaranteeEligible=true when supportsGuarantee is false", async () => {
    await expect(
      runExternalFraudPortConformance({
        id: "fraud-undeclared-guarantee",
        approveEvaluate: () => ({
          ...createSyntheticFraudAdapter({
            capabilities: { supportsGuarantee: false },
            defect: "undeclared_guarantee",
          }),
          request: makeFraudRequest(),
        }),
        transientFailureEvaluate: () => ({
          ...createSyntheticFraudAdapter({
            capabilities: { supportsGuarantee: false },
            transientFailure: true,
          }),
          request: makeFraudRequest(),
        }),
      }),
    ).rejects.toThrow(/EXTERNAL_FRAUD_CONFORMANCE:undeclared_guarantee/u);
  });
});

describe("runDisputeAutomationPortConformance", () => {
  it("passes for a conformant synthetic DisputeAutomationPort", async () => {
    const evidence = await runDisputeAutomationPortConformance({
      id: "synthetic-dispute-happy",
      validSubmit: () => ({
        ...createSyntheticDisputeAdapter(),
        request: makeDisputeSubmitRequest(),
      }),
      notFoundStatus: () => ({
        ...createSyntheticDisputeAdapter(),
        request: { disputeReference: "disp-ref-unknown-999" },
      }),
      transientFailureSubmit: () => ({
        ...createSyntheticDisputeAdapter({ transientFailure: true }),
        request: makeDisputeSubmitRequest({ idempotencyKey: "disp-submit-transient" }),
      }),
      sensitiveValues: [CANARY_CREDENTIAL, CANARY_EMAIL],
    });

    expect(evidence.subjectId).toBe("synthetic-dispute-happy");
    expect(evidence.providerKind).toBe("synthetic_dispute_desk");
    expect(evidence.ledger.some((entry) => entry.role === "idempotency")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "status-readback")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "not-found")).toBe(true);
    expect(evidence.ledger.some((entry) => entry.role === "transient-failure")).toBe(true);
    expect(
      evidence.ledger.filter((entry) => entry.role === "zero-io-refusal").every((entry) => entry.ioDelta === 0),
    ).toBe(true);
  });

  it("rejects invalid providerKind in capabilities", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-bad-caps",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter({ capabilities: { providerKind: "INVALID SLUG" } }),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter({ capabilities: { providerKind: "INVALID SLUG" } }),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({
            capabilities: { providerKind: "INVALID SLUG" },
            transientFailure: true,
          }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:invalid_capabilities/u);
  });

  it("rejects non-idempotent submitDispute returning different disputeReference", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-non-idempotent",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter({ defect: "non_idempotent_reference" }),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:submit_idempotency_reference_mismatch/u);
  });

  it("rejects failed status readback after submission", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-missing-readback",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter({ defect: "missing_status_readback" }),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:status_readback_failed/u);
  });

  it("rejects I/O performed during invalid submitDispute refusal", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-io-on-invalid-submit",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter({ defect: "io_on_invalid_submit" }),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:refusal_performed_io/u);
  });

  it("rejects I/O performed during invalid getDisputeStatus refusal", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-io-on-invalid-status",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter({ defect: "io_on_invalid_status" }),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:refusal_performed_io/u);
  });

  it("rejects secret canary leaks in refusal diagnostics", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-leak-refusal",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter(),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true, defect: "leak_in_refusal" }),
          request: makeDisputeSubmitRequest(),
        }),
        sensitiveValues: [CANARY_CREDENTIAL],
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:secret_leak/u);
  });

  it("rejects uncaught exceptions on transient failure", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-uncaught-transient",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter(),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true, defect: "throw_on_transient" }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:uncaught_throw/u);
  });

  it("rejects non-retryable transient failure results", async () => {
    await expect(
      runDisputeAutomationPortConformance({
        id: "dispute-non-retryable-transient",
        validSubmit: () => ({
          ...createSyntheticDisputeAdapter(),
          request: makeDisputeSubmitRequest(),
        }),
        notFoundStatus: () => ({
          ...createSyntheticDisputeAdapter(),
          request: { disputeReference: "disp-ref-unknown" },
        }),
        transientFailureSubmit: () => ({
          ...createSyntheticDisputeAdapter({ transientFailure: true, defect: "non_retryable_transient" }),
          request: makeDisputeSubmitRequest(),
        }),
      }),
    ).rejects.toThrow(/DISPUTE_AUTOMATION_CONFORMANCE:invalid_transient_failure/u);
  });
});
