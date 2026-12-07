import { z } from "./validation.js";
import type {
  DisputeAutomationCapabilities,
  DisputeAutomationPort,
  DisputeStatus,
  DisputeStatusRequest,
  DisputeStatusResult,
  DisputeSubmissionRequest,
  DisputeSubmissionResult,
} from "./contracts/disputeAutomation.js";
import type {
  ExternalFraudCapabilities,
  ExternalFraudDecision,
  ExternalFraudEvaluationRequest,
  ExternalFraudEvaluationResult,
  ExternalFraudOutcomeReport,
  ExternalFraudOutcomeReportResult,
  ExternalFraudPort,
} from "./contracts/externalFraud.js";

const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const EXTERNAL_FRAUD_DECISIONS = [
  "approve",
  "review",
  "decline",
] as const satisfies readonly ExternalFraudDecision[];

const DISPUTE_STATUSES = [
  "open",
  "evidence_submitted",
  "won",
  "lost",
  "closed",
] as const satisfies readonly DisputeStatus[];

const nonBlankString = (max: number) =>
  z.string().max(max).refine((value) => value.trim().length > 0, "must be non-blank");

const isoTimestampString = z
  .string()
  .regex(ISO_8601_TIMESTAMP_PATTERN, "must be an ISO-8601 timestamp with timezone")
  .refine((value) => !Number.isNaN(Date.parse(value)), "must parse as a valid date");

const externalFraudCapabilitiesSchema = z.strictObject({
  providerKind: z.string().regex(PROVIDER_KIND_PATTERN, "must be a valid providerKind slug"),
  supportsPreAuth: z.boolean(),
  supportsPostAuth: z.boolean(),
  supportsGuarantee: z.boolean(),
  supportsAsyncWebhook: z.boolean(),
});

const finiteNonNegativeScore = z
  .number()
  .refine((value) => Number.isFinite(value) && value >= 0, "must be a finite non-negative number");

const externalFraudResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("evaluated"),
    decision: z.enum(EXTERNAL_FRAUD_DECISIONS),
    score: finiteNonNegativeScore.optional(),
    reasonCodes: z.array(nonBlankString(128)),
    guaranteeEligible: z.boolean().optional(),
    providerReference: nonBlankString(160).optional(),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    decision: z.enum(EXTERNAL_FRAUD_DECISIONS).optional(),
    score: finiteNonNegativeScore.optional(),
    reasonCodes: z.array(nonBlankString(128)),
    guaranteeEligible: z.boolean().optional(),
    providerReference: nonBlankString(160).optional(),
    retryable: z.boolean(),
    message: nonBlankString(512).optional(),
  }),
]);

const externalFraudOutcomeReportResultSchema = z.strictObject({
  outcome: z.enum(["recorded", "refused"]),
  retryable: z.boolean().optional(),
  message: nonBlankString(512).optional(),
});

const disputeAutomationCapabilitiesSchema = z.strictObject({
  providerKind: z.string().regex(PROVIDER_KIND_PATTERN, "must be a valid providerKind slug"),
  supportsEvidenceSubmission: z.boolean(),
  supportsAutoRepresentment: z.boolean(),
  supportsStatusSync: z.boolean(),
});

const disputeSubmissionResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("submitted"),
    disputeReference: nonBlankString(160),
    status: z.enum(DISPUTE_STATUSES),
    retryable: z.literal(false),
    replayed: z.boolean().optional(),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    disputeReference: nonBlankString(160).optional(),
    status: z.enum(DISPUTE_STATUSES).optional(),
    retryable: z.boolean(),
    reasonCodes: z.array(nonBlankString(128)).optional(),
    message: nonBlankString(512).optional(),
  }),
]);

const disputeStatusResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("found"),
    disputeReference: nonBlankString(160),
    status: z.enum(DISPUTE_STATUSES),
    updatedAtIso: isoTimestampString.optional(),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.enum(["not_found", "refused"]),
    disputeReference: nonBlankString(160).optional(),
    status: z.enum(DISPUTE_STATUSES).optional(),
    retryable: z.boolean(),
    message: nonBlankString(512).optional(),
  }),
]);

function containsSensitiveCanary(text: string, sensitiveValues: readonly string[]): boolean {
  const lower = text.toLowerCase();
  for (const secret of sensitiveValues) {
    if (secret.length < 4) continue;
    if (text.includes(secret)) return true;
    const encoded = encodeURIComponent(secret);
    if (text.includes(encoded) || lower.includes(encoded.toLowerCase())) return true;
  }
  return false;
}

function assertNoSensitiveLeak(
  payload: unknown,
  sensitiveValues: readonly string[] | undefined,
  onLeak: () => never,
): void {
  if (!sensitiveValues || sensitiveValues.length === 0) return;
  const seen = new WeakSet<object>();
  const decoder = new TextDecoder();

  const walk = (value: unknown): void => {
    if (value === null || value === undefined) return;
    if (typeof value === "string") {
      if (containsSensitiveCanary(value, sensitiveValues)) onLeak();
      return;
    }
    if (typeof value !== "object" || seen.has(value)) return;
    seen.add(value);

    if (value instanceof ArrayBuffer) {
      walk(decoder.decode(new Uint8Array(value)));
      return;
    }
    if (ArrayBuffer.isView(value)) {
      walk(decoder.decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)));
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value instanceof URL) {
      walk(value.href);
    }
    if (typeof Headers === "function" && value instanceof Headers) {
      value.forEach((headerValue, headerName) => {
        walk(headerName);
        walk(headerValue);
      });
    }
    if (value instanceof Map) {
      for (const [k, v] of value.entries()) {
        walk(k);
        walk(v);
      }
    }
    if (value instanceof Set) {
      for (const v of value.values()) walk(v);
    }
    if (value instanceof Error) {
      walk(value.name);
      walk(value.message);
      walk(value.stack);
      if ("cause" in value) walk((value as Error & { cause?: unknown }).cause);
    }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "string") walk(key);
      let propValue: unknown;
      try {
        propValue = Reflect.get(value, key);
      } catch {
        continue;
      }
      walk(propValue);
    }
  };

  walk(payload);
}

function readValidIoCount(
  readIoCount: () => number,
  fail: (code: string, message: string, location: string) => never,
  location: string,
): number {
  const count = readIoCount();
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    fail("invalid_io_count", "readIoCount() must return a non-negative safe integer.", location);
  }
  return count;
}

// ---------------------------------------------------------------------------
// ExternalFraudPort Conformance
// ---------------------------------------------------------------------------

export interface ExternalFraudScenarioHarness<TRequest> {
  readonly adapter: ExternalFraudPort;
  readonly request: TRequest;
  readIoCount(): number;
}

export interface ExternalFraudPortConformanceOptions {
  readonly id: string;
  readonly approveEvaluate: () => ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>;
  readonly reviewEvaluate?: () => ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>;
  readonly declineEvaluate?: () => ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>;
  readonly transientFailureEvaluate: () => ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>;
  readonly reportOutcome?: () => ExternalFraudScenarioHarness<ExternalFraudOutcomeReport>;
  readonly sensitiveValues?: readonly string[];
}

export interface ExternalFraudLedgerEntry {
  readonly scenario: string;
  readonly role: "happy" | "zero-io-refusal" | "transient-failure" | "outcome-report";
  readonly ioDelta: number;
}

export interface ExternalFraudConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: ExternalFraudCapabilities;
  readonly ledger: readonly ExternalFraudLedgerEntry[];
}

function failFraud(code: string, message: string, location: string): never {
  throw new Error(
    `EXTERNAL_FRAUD_CONFORMANCE:${code}. ${message} Recheck with runExternalFraudPortConformance. Location: ${location}`,
  );
}

function validateFraudCapabilities(adapter: ExternalFraudPort, location: string): ExternalFraudCapabilities {
  if (typeof adapter?.capabilities !== "function") {
    failFraud("missing_capabilities_method", "capabilities() must be a function.", location);
  }
  if (typeof adapter.evaluateOrder !== "function") {
    failFraud("missing_evaluate_method", "evaluateOrder() must be a function.", location);
  }
  const rawCaps = adapter.capabilities();
  const parsed = externalFraudCapabilitiesSchema.safeParse(rawCaps);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    failFraud(
      "invalid_capabilities",
      `capabilities() failed schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
      location,
    );
  }
  if (!parsed.data.supportsPreAuth && !parsed.data.supportsPostAuth) {
    failFraud(
      "unsupported_evaluation_phase",
      "At least one of supportsPreAuth or supportsPostAuth must be true.",
      location,
    );
  }
  return parsed.data;
}

function assertSameFraudCapabilities(
  expected: ExternalFraudCapabilities,
  actual: ExternalFraudCapabilities,
  location: string,
): void {
  if (
    expected.providerKind !== actual.providerKind ||
    expected.supportsPreAuth !== actual.supportsPreAuth ||
    expected.supportsPostAuth !== actual.supportsPostAuth ||
    expected.supportsGuarantee !== actual.supportsGuarantee ||
    expected.supportsAsyncWebhook !== actual.supportsAsyncWebhook
  ) {
    failFraud(
      "capability_drift",
      "Every scenario harness for a subject must expose identical capabilities().",
      location,
    );
  }
}

async function invokeFraudEvaluate(
  harness: ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>,
  request: ExternalFraudEvaluationRequest,
  expectedCaps: ExternalFraudCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: ExternalFraudEvaluationResult; readonly ioDelta: number }> {
  const caps = validateFraudCapabilities(harness.adapter, location);
  assertSameFraudCapabilities(expectedCaps, caps, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), failFraud, location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.evaluateOrder(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, () => {
      failFraud(
        "secret_leak",
        "A sensitive canary value appeared in an error thrown by evaluateOrder(). Redact credentials and PII.",
        location,
      );
    });
    failFraud(
      "uncaught_throw",
      "evaluateOrder() threw an uncaught exception instead of returning ExternalFraudEvaluationResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, () => {
    failFraud(
      "secret_leak",
      "A sensitive canary value appeared in evaluateOrder() output. Redact credentials and PII.",
      location,
    );
  });
  const parsed = externalFraudResultSchema.safeParse(rawResult);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    failFraud(
      "invalid_result_shape",
      `evaluateOrder() result failed strict schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
      location,
    );
  }
  const ioAfter = readValidIoCount(() => harness.readIoCount(), failFraud, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    failFraud("negative_io_delta", "readIoCount() decreased during evaluateOrder() invocation.", location);
  }
  if (!expectedCaps.supportsGuarantee && parsed.data.guaranteeEligible === true) {
    failFraud(
      "undeclared_guarantee",
      "guaranteeEligible was true while capabilities().supportsGuarantee is false.",
      location,
    );
  }
  return { result: parsed.data, ioDelta };
}

/**
 * Verifies an `ExternalFraudPort` implementation against the canonical external fraud contract:
 * capability declaration, valid decision evaluations (`approve` / `review` / `decline`),
 * zero-I/O refusal on invalid input, secret/PII redaction on outputs and errors,
 * retryable transient failure handling, and optional `reportOutcome`.
 */
export async function runExternalFraudPortConformance(
  options: ExternalFraudPortConformanceOptions,
): Promise<ExternalFraudConformanceEvidence> {
  if (typeof options.id !== "string" || options.id.trim().length === 0) {
    failFraud("invalid_subject_id", "options.id must be a non-blank string.", "options.id");
  }

  const ledger: ExternalFraudLedgerEntry[] = [];
  const approveHarness = options.approveEvaluate();
  const capabilities = validateFraudCapabilities(approveHarness.adapter, `${options.id}:approve-evaluate`);

  // 1. Valid evaluations (approve required; review and decline when supplied)
  const decisionChecks: Array<{
    readonly scenario: string;
    readonly expectedDecision: ExternalFraudDecision;
    readonly harness: ExternalFraudScenarioHarness<ExternalFraudEvaluationRequest>;
  }> = [{ scenario: "approve-evaluate", expectedDecision: "approve", harness: approveHarness }];

  if (options.reviewEvaluate) {
    decisionChecks.push({
      scenario: "review-evaluate",
      expectedDecision: "review",
      harness: options.reviewEvaluate(),
    });
  }
  if (options.declineEvaluate) {
    decisionChecks.push({
      scenario: "decline-evaluate",
      expectedDecision: "decline",
      harness: options.declineEvaluate(),
    });
  }

  for (const check of decisionChecks) {
    const location = `${options.id}:${check.scenario}`;
    const { result, ioDelta } = await invokeFraudEvaluate(
      check.harness,
      check.harness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (result.outcome !== "evaluated") {
      failFraud(
        "expected_evaluated_outcome",
        `Expected outcome "evaluated" for ${check.scenario}, received "${result.outcome}".`,
        location,
      );
    }
    if (result.decision !== check.expectedDecision) {
      failFraud(
        "unexpected_decision",
        `Expected decision "${check.expectedDecision}" for ${check.scenario}, received "${result.decision}".`,
        location,
      );
    }
    ledger.push({ scenario: check.scenario, role: "happy", ioDelta });
  }

  // 2. Zero-I/O refusal on invalid inputs
  const invalidCases: Array<{
    readonly scenario: string;
    readonly mutate: (req: ExternalFraudEvaluationRequest) => ExternalFraudEvaluationRequest;
  }> = [
    { scenario: "invalid-empty-order-id", mutate: (req) => ({ ...req, orderId: "" }) },
    { scenario: "invalid-whitespace-order-id", mutate: (req) => ({ ...req, orderId: "   " }) },
    { scenario: "invalid-negative-amount", mutate: (req) => ({ ...req, amountMinor: -100 }) },
    { scenario: "invalid-empty-idempotency-key", mutate: (req) => ({ ...req, idempotencyKey: "" }) },
    { scenario: "invalid-whitespace-idempotency-key", mutate: (req) => ({ ...req, idempotencyKey: "   " }) },
    { scenario: "invalid-currency-code", mutate: (req) => ({ ...req, currencyCode: "us" }) },
  ];

  for (const invalidCase of invalidCases) {
    const location = `${options.id}:${invalidCase.scenario}`;
    const harness = options.approveEvaluate();
    const { result, ioDelta } = await invokeFraudEvaluate(
      harness,
      invalidCase.mutate(harness.request),
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      failFraud(
        "refusal_performed_io",
        `Invalid input (${invalidCase.scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.retryable !== false) {
      failFraud(
        "invalid_input_refusal",
        `Expected { outcome: "refused", retryable: false } for ${invalidCase.scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: invalidCase.scenario, role: "zero-io-refusal", ioDelta });
  }

  // 3. Retryable transient failure handling & secret redaction
  {
    const location = `${options.id}:transient-failure-evaluate`;
    const transientHarness = options.transientFailureEvaluate();
    const { result, ioDelta } = await invokeFraudEvaluate(
      transientHarness,
      transientHarness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (result.outcome !== "refused" || result.retryable !== true) {
      failFraud(
        "invalid_transient_failure",
        `Expected { outcome: "refused", retryable: true } for transient failure, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "transient-failure-evaluate", role: "transient-failure", ioDelta });
  }

  // 4. Optional reportOutcome check
  if (options.reportOutcome) {
    const location = `${options.id}:report-outcome`;
    const reportHarness = options.reportOutcome();
    const reportCaps = validateFraudCapabilities(reportHarness.adapter, location);
    assertSameFraudCapabilities(capabilities, reportCaps, location);
    if (typeof reportHarness.adapter.reportOutcome !== "function") {
      failFraud(
        "missing_report_outcome_method",
        "options.reportOutcome was provided, so adapter.reportOutcome must be a function.",
        location,
      );
    }

    const invokeReport = async (
      req: ExternalFraudOutcomeReport,
      loc: string,
    ): Promise<{ readonly result: ExternalFraudOutcomeReportResult; readonly ioDelta: number }> => {
      const ioBefore = readValidIoCount(() => reportHarness.readIoCount(), failFraud, loc);
      let raw: unknown;
      try {
        raw = await reportHarness.adapter.reportOutcome!(req);
      } catch (error) {
        assertNoSensitiveLeak(error, options.sensitiveValues, () => {
          failFraud(
            "secret_leak",
            "A sensitive canary value appeared in an error thrown by reportOutcome(). Redact credentials and PII.",
            loc,
          );
        });
        failFraud(
          "uncaught_throw",
          "reportOutcome() threw an uncaught exception instead of returning a structured result.",
          loc,
        );
      }
      assertNoSensitiveLeak(raw, options.sensitiveValues, () => {
        failFraud(
          "secret_leak",
          "A sensitive canary value appeared in reportOutcome() output. Redact credentials and PII.",
          loc,
        );
      });
      const parsed = externalFraudOutcomeReportResultSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        failFraud(
          "invalid_report_outcome_shape",
          `reportOutcome() failed schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
          loc,
        );
      }
      const ioDelta = readValidIoCount(() => reportHarness.readIoCount(), failFraud, loc) - ioBefore;
      if (ioDelta < 0) {
        failFraud("negative_io_delta", "readIoCount() decreased during reportOutcome() invocation.", loc);
      }
      return { result: parsed.data, ioDelta };
    };

    const happy = await invokeReport(reportHarness.request, location);
    if (happy.result.outcome !== "recorded") {
      failFraud(
        "expected_recorded_outcome",
        `Expected reportOutcome() to return outcome "recorded", received "${happy.result.outcome}".`,
        location,
      );
    }
    ledger.push({ scenario: "report-outcome", role: "outcome-report", ioDelta: happy.ioDelta });

    const invalidLoc = `${options.id}:report-outcome-empty-order-id`;
    const invalidReport = await invokeReport({ ...reportHarness.request, orderId: "   " }, invalidLoc);
    if (invalidReport.ioDelta !== 0) {
      failFraud(
        "refusal_performed_io",
        `Invalid reportOutcome input must be refused with zero I/O; observed ioDelta=${invalidReport.ioDelta}.`,
        invalidLoc,
      );
    }
    if (invalidReport.result.outcome !== "refused" || invalidReport.result.retryable === true) {
      failFraud(
        "invalid_report_outcome_refusal",
        `Expected non-retryable refusal for invalid reportOutcome input, received ${JSON.stringify(invalidReport.result)}.`,
        invalidLoc,
      );
    }
    ledger.push({
      scenario: "report-outcome-empty-order-id",
      role: "zero-io-refusal",
      ioDelta: invalidReport.ioDelta,
    });
  }

  return {
    subjectId: options.id,
    providerKind: capabilities.providerKind,
    capabilities,
    ledger,
  };
}

// ---------------------------------------------------------------------------
// DisputeAutomationPort Conformance
// ---------------------------------------------------------------------------

export interface DisputeAutomationScenarioHarness<TRequest> {
  readonly adapter: DisputeAutomationPort;
  readonly request: TRequest;
  readIoCount(): number;
}

export interface DisputeAutomationPortConformanceOptions {
  readonly id: string;
  readonly validSubmit: () => DisputeAutomationScenarioHarness<DisputeSubmissionRequest>;
  readonly notFoundStatus: () => DisputeAutomationScenarioHarness<DisputeStatusRequest>;
  readonly transientFailureSubmit: () => DisputeAutomationScenarioHarness<DisputeSubmissionRequest>;
  readonly sensitiveValues?: readonly string[];
}

export interface DisputeAutomationLedgerEntry {
  readonly scenario: string;
  readonly role: "idempotency" | "status-readback" | "not-found" | "zero-io-refusal" | "transient-failure";
  readonly ioDelta: number;
}

export interface DisputeAutomationConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: DisputeAutomationCapabilities;
  readonly ledger: readonly DisputeAutomationLedgerEntry[];
}

function failDispute(code: string, message: string, location: string): never {
  throw new Error(
    `DISPUTE_AUTOMATION_CONFORMANCE:${code}. ${message} Recheck with runDisputeAutomationPortConformance. Location: ${location}`,
  );
}

function validateDisputeCapabilities(
  adapter: DisputeAutomationPort,
  location: string,
): DisputeAutomationCapabilities {
  if (typeof adapter?.capabilities !== "function") {
    failDispute("missing_capabilities_method", "capabilities() must be a function.", location);
  }
  if (typeof adapter.submitDispute !== "function") {
    failDispute("missing_submit_method", "submitDispute() must be a function.", location);
  }
  if (typeof adapter.getDisputeStatus !== "function") {
    failDispute("missing_status_method", "getDisputeStatus() must be a function.", location);
  }
  const rawCaps = adapter.capabilities();
  const parsed = disputeAutomationCapabilitiesSchema.safeParse(rawCaps);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    failDispute(
      "invalid_capabilities",
      `capabilities() failed schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function assertSameDisputeCapabilities(
  expected: DisputeAutomationCapabilities,
  actual: DisputeAutomationCapabilities,
  location: string,
): void {
  if (
    expected.providerKind !== actual.providerKind ||
    expected.supportsEvidenceSubmission !== actual.supportsEvidenceSubmission ||
    expected.supportsAutoRepresentment !== actual.supportsAutoRepresentment ||
    expected.supportsStatusSync !== actual.supportsStatusSync
  ) {
    failDispute(
      "capability_drift",
      "Every scenario harness for a subject must expose identical capabilities().",
      location,
    );
  }
}

async function invokeDisputeSubmit(
  harness: DisputeAutomationScenarioHarness<DisputeSubmissionRequest>,
  request: DisputeSubmissionRequest,
  expectedCaps: DisputeAutomationCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: DisputeSubmissionResult; readonly ioDelta: number }> {
  const caps = validateDisputeCapabilities(harness.adapter, location);
  assertSameDisputeCapabilities(expectedCaps, caps, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), failDispute, location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.submitDispute(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, () => {
      failDispute(
        "secret_leak",
        "A sensitive canary value appeared in an error thrown by submitDispute(). Redact credentials and PII.",
        location,
      );
    });
    failDispute(
      "uncaught_throw",
      "submitDispute() threw an uncaught exception instead of returning DisputeSubmissionResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, () => {
    failDispute(
      "secret_leak",
      "A sensitive canary value appeared in submitDispute() output. Redact credentials and PII.",
      location,
    );
  });
  const parsed = disputeSubmissionResultSchema.safeParse(rawResult);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    failDispute(
      "invalid_result_shape",
      `submitDispute() result failed strict schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
      location,
    );
  }
  const ioAfter = readValidIoCount(() => harness.readIoCount(), failDispute, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    failDispute("negative_io_delta", "readIoCount() decreased during submitDispute() invocation.", location);
  }
  return { result: parsed.data, ioDelta };
}

async function invokeDisputeStatus(
  adapter: DisputeAutomationPort,
  readIoCount: () => number,
  request: DisputeStatusRequest,
  expectedCaps: DisputeAutomationCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: DisputeStatusResult; readonly ioDelta: number }> {
  const caps = validateDisputeCapabilities(adapter, location);
  assertSameDisputeCapabilities(expectedCaps, caps, location);
  const ioBefore = readValidIoCount(readIoCount, failDispute, location);
  let rawResult: unknown;
  try {
    rawResult = await adapter.getDisputeStatus(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, () => {
      failDispute(
        "secret_leak",
        "A sensitive canary value appeared in an error thrown by getDisputeStatus(). Redact credentials and PII.",
        location,
      );
    });
    failDispute(
      "uncaught_throw",
      "getDisputeStatus() threw an uncaught exception instead of returning DisputeStatusResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, () => {
    failDispute(
      "secret_leak",
      "A sensitive canary value appeared in getDisputeStatus() output. Redact credentials and PII.",
      location,
    );
  });
  const parsed = disputeStatusResultSchema.safeParse(rawResult);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    failDispute(
      "invalid_status_shape",
      `getDisputeStatus() result failed strict schema validation (${issue?.path.join(".") || "$"}: ${issue?.message ?? "invalid"}).`,
      location,
    );
  }
  const ioAfter = readValidIoCount(readIoCount, failDispute, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    failDispute("negative_io_delta", "readIoCount() decreased during getDisputeStatus() invocation.", location);
  }
  return { result: parsed.data, ioDelta };
}

/**
 * Verifies a `DisputeAutomationPort` implementation against the canonical dispute automation contract:
 * capability declaration, idempotent dispute submission, status readback, not-found handling,
 * zero-I/O refusal on invalid input, secret/PII redaction on outputs and errors,
 * and retryable transient failure handling.
 */
export async function runDisputeAutomationPortConformance(
  options: DisputeAutomationPortConformanceOptions,
): Promise<DisputeAutomationConformanceEvidence> {
  if (typeof options.id !== "string" || options.id.trim().length === 0) {
    failDispute("invalid_subject_id", "options.id must be a non-blank string.", "options.id");
  }

  const ledger: DisputeAutomationLedgerEntry[] = [];
  const submitHarness = options.validSubmit();
  const capabilities = validateDisputeCapabilities(submitHarness.adapter, `${options.id}:idempotent-submit`);

  // 1. Idempotent dispute submission
  let submittedReference: string;
  {
    const location = `${options.id}:idempotent-submit`;
    const first = await invokeDisputeSubmit(
      submitHarness,
      submitHarness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    const second = await invokeDisputeSubmit(
      submitHarness,
      submitHarness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (first.result.outcome !== "submitted" || second.result.outcome !== "submitted") {
      failDispute(
        "submit_idempotency_failed",
        "Both duplicate submitDispute() calls with the same idempotencyKey must succeed with outcome \"submitted\".",
        location,
      );
    }
    if (first.result.disputeReference !== second.result.disputeReference) {
      failDispute(
        "submit_idempotency_reference_mismatch",
        `Duplicate submitDispute() calls returned different disputeReference values ("${first.result.disputeReference}" vs "${second.result.disputeReference}").`,
        location,
      );
    }
    submittedReference = first.result.disputeReference;
    ledger.push({
      scenario: "idempotent-submit",
      role: "idempotency",
      ioDelta: first.ioDelta + second.ioDelta,
    });
  }

  // 2. Status readback for the submitted dispute
  {
    const location = `${options.id}:status-readback`;
    const { result, ioDelta } = await invokeDisputeStatus(
      submitHarness.adapter,
      () => submitHarness.readIoCount(),
      { disputeReference: submittedReference },
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (result.outcome !== "found") {
      failDispute(
        "status_readback_failed",
        `Expected getDisputeStatus() to return outcome "found" for submitted reference "${submittedReference}", received "${result.outcome}".`,
        location,
      );
    }
    if (result.disputeReference !== submittedReference) {
      failDispute(
        "status_reference_mismatch",
        `Expected disputeReference "${submittedReference}", received "${result.disputeReference}".`,
        location,
      );
    }
    ledger.push({ scenario: "status-readback", role: "status-readback", ioDelta });
  }

  // 3. Unknown dispute status handling
  {
    const location = `${options.id}:status-not-found`;
    const notFoundHarness = options.notFoundStatus();
    const { result, ioDelta } = await invokeDisputeStatus(
      notFoundHarness.adapter,
      () => notFoundHarness.readIoCount(),
      notFoundHarness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (result.outcome !== "not_found" || result.retryable !== false) {
      failDispute(
        "invalid_not_found_status",
        `Expected { outcome: "not_found", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "status-not-found", role: "not-found", ioDelta });
  }

  // 4. Zero-I/O refusal on invalid submit inputs
  const invalidSubmitCases: Array<{
    readonly scenario: string;
    readonly mutate: (req: DisputeSubmissionRequest) => DisputeSubmissionRequest;
  }> = [
    { scenario: "invalid-empty-idempotency-key", mutate: (req) => ({ ...req, idempotencyKey: "" }) },
    { scenario: "invalid-whitespace-idempotency-key", mutate: (req) => ({ ...req, idempotencyKey: "   " }) },
    { scenario: "invalid-empty-order-id", mutate: (req) => ({ ...req, orderId: "" }) },
    { scenario: "invalid-empty-payment-dispute-id", mutate: (req) => ({ ...req, paymentDisputeId: "   " }) },
    { scenario: "invalid-negative-amount", mutate: (req) => ({ ...req, amountMinor: -100 }) },
  ];

  for (const invalidCase of invalidSubmitCases) {
    const location = `${options.id}:${invalidCase.scenario}`;
    const harness = options.validSubmit();
    const { result, ioDelta } = await invokeDisputeSubmit(
      harness,
      invalidCase.mutate(harness.request),
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      failDispute(
        "refusal_performed_io",
        `Invalid submitDispute input (${invalidCase.scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.retryable !== false) {
      failDispute(
        "invalid_input_refusal",
        `Expected { outcome: "refused", retryable: false } for ${invalidCase.scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: invalidCase.scenario, role: "zero-io-refusal", ioDelta });
  }

  // 5. Zero-I/O refusal on blank disputeReference in getDisputeStatus
  for (const [scenario, blankRef] of [
    ["status-blank-reference-empty", ""],
    ["status-blank-reference-whitespace", "   "],
  ] as const) {
    const location = `${options.id}:${scenario}`;
    const harness = options.validSubmit();
    const { result, ioDelta } = await invokeDisputeStatus(
      harness.adapter,
      () => harness.readIoCount(),
      { disputeReference: blankRef },
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      failDispute(
        "refusal_performed_io",
        `Blank disputeReference must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.retryable !== false) {
      failDispute(
        "invalid_status_refusal",
        `Expected { outcome: "refused", retryable: false } for ${scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 6. Retryable transient failure handling & secret redaction
  {
    const location = `${options.id}:transient-failure-submit`;
    const transientHarness = options.transientFailureSubmit();
    const { result, ioDelta } = await invokeDisputeSubmit(
      transientHarness,
      transientHarness.request,
      capabilities,
      options.sensitiveValues,
      location,
    );
    if (result.outcome !== "refused" || result.retryable !== true) {
      failDispute(
        "invalid_transient_failure",
        `Expected { outcome: "refused", retryable: true } for transient failure, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "transient-failure-submit", role: "transient-failure", ioDelta });
  }

  return {
    subjectId: options.id,
    providerKind: capabilities.providerKind,
    capabilities,
    ledger,
  };
}
