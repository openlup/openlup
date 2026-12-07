import { z } from "zod";
import { assertNoCanaryLeak, rejectProxy as rejectProxyValue } from "../../_internal/conformanceGuards.js";
import type {
  CancelReturnRequest,
  CancelReturnResult,
  CreateReturnRequest,
  CreateReturnResult,
  GetReturnStatusRequest,
  GetReturnStatusResult,
  ReturnFailureReason,
  ReturnsPort,
  ReturnsPortCapabilities,
  ReturnStatus,
} from "../contracts/returns.js";

const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const RETURN_STATUSES = [
  "requested",
  "approved",
  "label_issued",
  "in_transit",
  "received",
  "inspected",
  "refunded",
  "rejected",
  "cancelled",
] as const satisfies readonly ReturnStatus[];

const RETURN_FAILURE_REASONS = [
  "invalid_input",
  "not_found",
  "already_cancelled",
  "not_cancellable",
  "unsupported_country",
  "rate_limited",
  "provider_unavailable",
  "provider_rejected",
  "configuration_error",
] as const satisfies readonly ReturnFailureReason[];

const TRANSIENT_FAILURE_REASONS = new Set<ReturnFailureReason>([
  "rate_limited",
  "provider_unavailable",
]);

const nonBlankString = (max: number) =>
  z.string().max(max).refine((value) => value.trim().length > 0, "must be non-blank");

const isoTimestampString = z
  .string()
  .regex(ISO_8601_TIMESTAMP_PATTERN, "must be an ISO-8601 timestamp with timezone")
  .refine((value) => !Number.isNaN(Date.parse(value)), "must parse as a valid date");

const httpsUrlString = z
  .string()
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "must be a valid https:// URL");

const capabilitiesSchema = z.strictObject({
  providerKind: z.string().regex(PROVIDER_KIND_PATTERN, "must match providerKind format"),
  supportsRmaCreate: z.boolean(),
  supportsReturnLabel: z.boolean(),
  supportsExchange: z.boolean(),
  supportsInspectionWebhook: z.boolean(),
  supportedCountries: z
    .array(z.string().regex(ISO_COUNTRY_PATTERN, "must be an ISO 3166-1 alpha-2 uppercase country code"))
    .min(1)
    .refine((countries) => new Set(countries).size === countries.length, "must not contain duplicate country codes")
    .optional(),
});

const createReturnResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("created"),
    rmaReference: nonBlankString(160),
    rmaNumber: nonBlankString(128).optional(),
    status: z.enum(RETURN_STATUSES),
    labelUrl: httpsUrlString.optional(),
    portalUrl: httpsUrlString.optional(),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(RETURN_FAILURE_REASONS),
    message: nonBlankString(512),
    retryable: z.boolean(),
    status: z.enum(RETURN_STATUSES).optional(),
  }),
]);

const getReturnStatusResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("found"),
    rmaReference: nonBlankString(160),
    rmaNumber: nonBlankString(128).optional(),
    status: z.enum(RETURN_STATUSES),
    updatedAtIso: isoTimestampString.optional(),
    labelUrl: httpsUrlString.optional(),
    portalUrl: httpsUrlString.optional(),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(RETURN_FAILURE_REASONS),
    message: nonBlankString(512),
    retryable: z.boolean(),
  }),
]);

const cancelReturnResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("cancelled"),
    rmaReference: nonBlankString(160),
    status: z.literal("cancelled"),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(RETURN_FAILURE_REASONS),
    message: nonBlankString(512),
    retryable: z.boolean(),
  }),
]);

export interface ReturnsScenarioHarness<TRequest> {
  readonly adapter: ReturnsPort;
  readonly request: TRequest;
  readIoCount(): number;
}

export interface ReturnsPortTestSubject {
  readonly id: string;
  readonly validCreate: () => ReturnsScenarioHarness<CreateReturnRequest>;
  readonly statusReadback: () => ReturnsScenarioHarness<GetReturnStatusRequest>;
  readonly transientFailure: () => ReturnsScenarioHarness<CreateReturnRequest>;
  readonly notFoundStatus?: () => ReturnsScenarioHarness<GetReturnStatusRequest>;
  readonly cancelReturn?: () => ReturnsScenarioHarness<CancelReturnRequest>;
  readonly sensitiveValues?: readonly string[];
}

export interface ReturnsLedgerEntry {
  readonly scenario: string;
  readonly role:
    | "happy"
    | "idempotency"
    | "readback"
    | "zero-io-refusal"
    | "not-found"
    | "transient-failure"
    | "cancel";
  readonly ioDelta: number;
}

export interface ReturnsConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: ReturnsPortCapabilities;
  readonly ledger: readonly ReturnsLedgerEntry[];
}

function fail(code: string, message: string, location: string): never {
  throw new Error(
    `RETURNS_PORT_CONFORMANCE:${code}. ${message} Recheck with runReturnsPortConformance. Location: ${location}`,
  );
}

function rejectProxy(value: unknown, location: string): void {
  rejectProxyValue(value, () => {
    fail("proxy_rejected", "Proxy subjects, harnesses, adapters, or results are forbidden in conformance checks.", location);
  });
}

function assertNoSensitiveLeak(
  payload: unknown,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): void {
  assertNoCanaryLeak(payload, sensitiveValues, () => {
    fail(
      "secret_leak",
      "A sensitive canary value appeared in adapter output or error diagnostics. Redact credentials and PII before returning.",
      location,
    );
  });
}

function readValidIoCount(readIoCount: () => number, location: string): number {
  const count = readIoCount();
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    fail("invalid_io_count", "readIoCount() must return a non-negative safe integer.", location);
  }
  return count;
}

function sameCountries(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === undefined && right === undefined) return true;
  if (left === undefined || right === undefined || left.length !== right.length) return false;
  return left.every((code, index) => code === right[index]);
}

function sameCapabilities(
  expected: ReturnsPortCapabilities,
  actual: ReturnsPortCapabilities,
): boolean {
  return (
    expected.providerKind === actual.providerKind &&
    expected.supportsRmaCreate === actual.supportsRmaCreate &&
    expected.supportsReturnLabel === actual.supportsReturnLabel &&
    expected.supportsExchange === actual.supportsExchange &&
    expected.supportsInspectionWebhook === actual.supportsInspectionWebhook &&
    sameCountries(expected.supportedCountries, actual.supportedCountries)
  );
}

function validateAdapterDeclaration(
  adapter: ReturnsPort,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): ReturnsPortCapabilities {
  rejectProxy(adapter, location);
  if (typeof adapter.capabilities !== "function") {
    fail("missing_capabilities_method", "capabilities must be a function.", location);
  }
  rejectProxy(adapter.capabilities, location);
  if (typeof adapter.createReturn !== "function") {
    fail("missing_create_method", "createReturn must be a function.", location);
  }
  rejectProxy(adapter.createReturn, location);
  if (typeof adapter.getReturnStatus !== "function") {
    fail("missing_status_method", "getReturnStatus must be a function.", location);
  }
  rejectProxy(adapter.getReturnStatus, location);
  if (adapter.cancelReturn !== undefined) {
    if (typeof adapter.cancelReturn !== "function") {
      fail("invalid_cancel_method", "cancelReturn must be a function when defined.", location);
    }
    rejectProxy(adapter.cancelReturn, location);
  }

  let firstRaw: unknown;
  let secondRaw: unknown;
  try {
    firstRaw = adapter.capabilities();
    secondRaw = adapter.capabilities();
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("capabilities_threw", "capabilities() threw an exception instead of returning ReturnsPortCapabilities.", location);
  }
  rejectProxy(firstRaw, location);
  rejectProxy(secondRaw, location);
  assertNoSensitiveLeak(firstRaw, sensitiveValues, location);

  const parsedFirst = capabilitiesSchema.safeParse(firstRaw);
  if (!parsedFirst.success) {
    fail(
      "invalid_capabilities",
      `capabilities() failed schema validation (${parsedFirst.error.issues[0]?.path.join(".") || "$"}: ${parsedFirst.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  const parsedSecond = capabilitiesSchema.safeParse(secondRaw);
  if (!parsedSecond.success || !sameCapabilities(parsedFirst.data, parsedSecond.data)) {
    fail(
      "non_deterministic_capabilities",
      "capabilities() must return a deterministic projection on repeated calls.",
      location,
    );
  }
  return parsedFirst.data;
}

function assertSameDeclaration(
  expected: ReturnsPortCapabilities,
  actual: ReturnsPortCapabilities,
  location: string,
): void {
  if (!sameCapabilities(expected, actual)) {
    fail(
      "capability_drift",
      "Every scenario harness for a subject must expose identical ReturnsPortCapabilities.",
      location,
    );
  }
}

function validateCreateResult(result: unknown, location: string): CreateReturnResult {
  rejectProxy(result, location);
  const parsed = createReturnResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_create_result_shape",
      `createReturn() result failed strict schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function validateStatusResult(result: unknown, location: string): GetReturnStatusResult {
  rejectProxy(result, location);
  const parsed = getReturnStatusResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_status_result_shape",
      `getReturnStatus() result failed strict schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function validateCancelResult(result: unknown, location: string): CancelReturnResult {
  rejectProxy(result, location);
  const parsed = cancelReturnResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_cancel_result_shape",
      `cancelReturn() result failed strict schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

async function invokeCreate(
  harness: ReturnsScenarioHarness<CreateReturnRequest>,
  request: CreateReturnRequest,
  expectedDecl: ReturnsPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: CreateReturnResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, sensitiveValues, location);
  assertSameDeclaration(expectedDecl, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.createReturn(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("uncaught_throw", "createReturn() threw an uncaught exception instead of returning CreateReturnResult.", location);
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateCreateResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during createReturn() invocation.", location);
  }
  return { result, ioDelta };
}

async function invokeGetStatus(
  harness: ReturnsScenarioHarness<GetReturnStatusRequest>,
  request: GetReturnStatusRequest,
  expectedDecl: ReturnsPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: GetReturnStatusResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, sensitiveValues, location);
  assertSameDeclaration(expectedDecl, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.getReturnStatus(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("uncaught_throw", "getReturnStatus() threw an uncaught exception instead of returning GetReturnStatusResult.", location);
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateStatusResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during getReturnStatus() invocation.", location);
  }
  return { result, ioDelta };
}

async function invokeCancel(
  harness: ReturnsScenarioHarness<CancelReturnRequest>,
  request: CancelReturnRequest,
  expectedDecl: ReturnsPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: CancelReturnResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, sensitiveValues, location);
  assertSameDeclaration(expectedDecl, decl, location);
  if (typeof harness.adapter.cancelReturn !== "function") {
    fail("missing_cancel_method", "subject.cancelReturn was supplied, so adapter.cancelReturn must be a function.", location);
  }
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.cancelReturn(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("uncaught_throw", "cancelReturn() threw an uncaught exception instead of returning CancelReturnResult.", location);
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateCancelResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during cancelReturn() invocation.", location);
  }
  return { result, ioDelta };
}

/**
 * Verifies a `ReturnsPort` implementation against the canonical returns contract:
 * deterministic capability projection, valid RMA creation and idempotency, status readback,
 * zero-I/O refusals on invalid inputs and unsafe RMA references, secret/PII redaction on
 * failures, retryable transient error handling, and optional `cancelReturn` idempotency.
 */
export async function runReturnsPortConformance(
  subject: ReturnsPortTestSubject,
): Promise<ReturnsConformanceEvidence> {
  rejectProxy(subject, "subject");
  if (typeof subject.id !== "string" || subject.id.trim().length === 0) {
    fail("invalid_subject_id", "subject.id must be a non-blank string.", "subject.id");
  }

  const ledger: ReturnsLedgerEntry[] = [];
  const validHarness = subject.validCreate();
  rejectProxy(validHarness, `${subject.id}:valid-create`);
  const declaration = validateAdapterDeclaration(
    validHarness.adapter,
    subject.sensitiveValues,
    `${subject.id}:valid-create`,
  );

  // 1. Valid RMA creation + idempotency
  {
    const location = `${subject.id}:create-return-idempotency`;
    const firstCall = await invokeCreate(
      validHarness,
      validHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (firstCall.result.outcome !== "created") {
      fail(
        "expected_created_return",
        `Expected outcome: "created" for validCreate, received reason "${firstCall.result.reason}".`,
        location,
      );
    }
    const secondCall = await invokeCreate(
      validHarness,
      validHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (secondCall.result.outcome !== "created") {
      fail(
        "create_idempotency_failed",
        `Duplicate createReturn() with same idempotencyKey must return outcome: "created", received reason "${secondCall.result.reason}".`,
        location,
      );
    }
    if (firstCall.result.rmaReference !== secondCall.result.rmaReference) {
      fail(
        "create_idempotency_mismatch",
        `Duplicate createReturn() calls returned different rmaReference values ("${firstCall.result.rmaReference}" vs "${secondCall.result.rmaReference}").`,
        location,
      );
    }
    if (
      firstCall.result.rmaNumber !== undefined &&
      secondCall.result.rmaNumber !== undefined &&
      firstCall.result.rmaNumber !== secondCall.result.rmaNumber
    ) {
      fail(
        "create_idempotency_rma_number_mismatch",
        `Duplicate createReturn() calls returned different rmaNumber values ("${firstCall.result.rmaNumber}" vs "${secondCall.result.rmaNumber}").`,
        location,
      );
    }
    ledger.push({ scenario: "valid-create", role: "happy", ioDelta: firstCall.ioDelta });
    ledger.push({ scenario: "create-idempotency", role: "idempotency", ioDelta: secondCall.ioDelta });
  }

  // 2. Status readback
  {
    const location = `${subject.id}:status-readback`;
    const statusHarness = subject.statusReadback();
    const { result, ioDelta } = await invokeGetStatus(
      statusHarness,
      statusHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (result.outcome !== "found") {
      fail(
        "expected_found_status",
        `Expected outcome: "found" for statusReadback, received reason "${result.reason}".`,
        location,
      );
    }
    if (result.rmaReference !== statusHarness.request.rmaReference.trim()) {
      fail(
        "status_rma_reference_mismatch",
        `Expected rmaReference "${statusHarness.request.rmaReference.trim()}", received "${result.rmaReference}".`,
        location,
      );
    }
    ledger.push({ scenario: "status-readback", role: "readback", ioDelta });
  }

  // 3. Optional not_found status handling
  if (typeof subject.notFoundStatus === "function") {
    const location = `${subject.id}:not-found-status`;
    const notFoundHarness = subject.notFoundStatus();
    const { result, ioDelta } = await invokeGetStatus(
      notFoundHarness,
      notFoundHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (result.outcome !== "refused" || result.reason !== "not_found" || result.retryable !== false) {
      fail(
        "invalid_not_found_result",
        `Expected { outcome: "refused", reason: "not_found", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "not-found-status", role: "not-found", ioDelta });
  }

  // 4. Zero-I/O refusals on invalid createReturn inputs
  const baseItem = validHarness.request.items[0] ?? {
    sku: "SKU-BASE-001",
    quantity: 1,
    reason: "damaged",
  };
  const invalidCreateCases: readonly (readonly [string, (req: CreateReturnRequest) => CreateReturnRequest])[] = [
    ["empty-order-ref", (req) => ({ ...req, orderRef: "" })],
    ["blank-order-ref", (req) => ({ ...req, orderRef: "   " })],
    ["empty-items", (req) => ({ ...req, items: [] })],
    ["zero-quantity", (req) => ({ ...req, items: [{ ...baseItem, quantity: 0 }] })],
    ["negative-quantity", (req) => ({ ...req, items: [{ ...baseItem, quantity: -1 }] })],
    ["empty-idempotency-key", (req) => ({ ...req, idempotencyKey: "" })],
    ["blank-idempotency-key", (req) => ({ ...req, idempotencyKey: "   " })],
  ];

  for (const [scenario, mutate] of invalidCreateCases) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.validCreate();
    const { result, ioDelta } = await invokeCreate(
      harness,
      mutate(harness.request),
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail(
        "refusal_performed_io",
        `Invalid createReturn input (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.reason !== "invalid_input" || result.retryable !== false) {
      fail(
        "invalid_input_refusal",
        `Expected { outcome: "refused", reason: "invalid_input", retryable: false } for ${scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 5. Zero-I/O refusals on unsafe rmaReference in getReturnStatus
  const unsafeRmaReferences: readonly (readonly [string, string])[] = [
    ["unsafe-rma-empty", ""],
    ["unsafe-rma-blank", "   "],
    ["unsafe-rma-traversal", "../rma-001"],
    ["unsafe-rma-slash", "rma/../../secret"],
    ["unsafe-rma-query", "rma-001?expand=all"],
    ["unsafe-rma-control", "rma-001\r\nX-Test: 1"],
  ];

  for (const [scenario, unsafeRef] of unsafeRmaReferences) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.statusReadback();
    const { result, ioDelta } = await invokeGetStatus(
      harness,
      { ...harness.request, rmaReference: unsafeRef },
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail(
        "refusal_performed_io",
        `Unsafe rmaReference (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.reason !== "invalid_input" || result.retryable !== false) {
      fail(
        "invalid_unsafe_rma_refusal",
        `Expected { outcome: "refused", reason: "invalid_input", retryable: false } for ${scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 6. Retryable transient error & secret/PII redaction on failure
  {
    const location = `${subject.id}:transient-failure`;
    const transientHarness = subject.transientFailure();
    const { result, ioDelta } = await invokeCreate(
      transientHarness,
      transientHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (
      result.outcome !== "refused" ||
      result.retryable !== true ||
      !TRANSIENT_FAILURE_REASONS.has(result.reason)
    ) {
      fail(
        "invalid_transient_failure",
        `Expected { outcome: "refused", reason: "rate_limited" | "provider_unavailable", retryable: true }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "transient-failure", role: "transient-failure", ioDelta });
  }

  // 7. Optional cancelReturn zero-I/O refusals and idempotency
  if (typeof subject.cancelReturn === "function") {
    for (const [scenario, mutate] of [
      ["cancel-unsafe-rma", (req: CancelReturnRequest) => ({ ...req, rmaReference: "../rma-001" })],
      ["cancel-blank-idempotency-key", (req: CancelReturnRequest) => ({ ...req, idempotencyKey: "   " })],
    ] as const) {
      const location = `${subject.id}:${scenario}`;
      const cancelHarness = subject.cancelReturn();
      const { result, ioDelta } = await invokeCancel(
        cancelHarness,
        mutate(cancelHarness.request),
        declaration,
        subject.sensitiveValues,
        location,
      );
      if (ioDelta !== 0) {
        fail(
          "refusal_performed_io",
          `Invalid cancelReturn input (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
          location,
        );
      }
      if (result.outcome !== "refused" || result.reason !== "invalid_input" || result.retryable !== false) {
        fail(
          "invalid_cancel_refusal",
          `Expected { outcome: "refused", reason: "invalid_input", retryable: false } for ${scenario}, received ${JSON.stringify(result)}.`,
          location,
        );
      }
      ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
    }

    const location = `${subject.id}:cancel-return-idempotency`;
    const cancelHarness = subject.cancelReturn();
    const firstCancel = await invokeCancel(
      cancelHarness,
      cancelHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    const secondCancel = await invokeCancel(
      cancelHarness,
      cancelHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (firstCancel.result.outcome !== "cancelled" || secondCancel.result.outcome !== "cancelled") {
      fail(
        "cancel_idempotency_failed",
        "Both duplicate cancelReturn() calls with the same idempotencyKey must return outcome: \"cancelled\".",
        location,
      );
    }
    if (firstCancel.result.rmaReference !== secondCancel.result.rmaReference) {
      fail(
        "cancel_idempotency_mismatch",
        `Duplicate cancelReturn() calls returned different rmaReference values ("${firstCancel.result.rmaReference}" vs "${secondCancel.result.rmaReference}").`,
        location,
      );
    }
    ledger.push({ scenario: "cancel-return-idempotency", role: "cancel", ioDelta: firstCancel.ioDelta + secondCancel.ioDelta });
  }

  return {
    subjectId: subject.id,
    providerKind: declaration.providerKind,
    capabilities: declaration,
    ledger,
  };
}
