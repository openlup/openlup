import { z } from "zod";
import { assertNoCanaryLeak, rejectProxy as rejectProxyValue } from "../../_internal/conformanceGuards.js";
import type {
  CarrierTrackingCapabilities,
  CarrierTrackingFailureReason,
  CarrierTrackingLookupRequest,
  CarrierTrackingPort,
  CarrierTrackingRegisterRequest,
  CarrierTrackingResult,
  CarrierTrackingStatus,
} from "../contracts/carrierTracking.js";

const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;
const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const CARRIER_TRACKING_STATUSES = [
  "pre_transit",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "available_for_pickup",
  "delivery_attempted",
  "exception",
  "return_to_sender",
  "expired",
  "unknown",
] as const satisfies readonly CarrierTrackingStatus[];

const CARRIER_TRACKING_FAILURE_REASONS = [
  "not_found",
  "invalid_tracking_number",
  "rate_limited",
  "provider_rejected",
  "configuration_error",
] as const satisfies readonly CarrierTrackingFailureReason[];

const nonBlankString = (max: number) =>
  z.string().max(max).refine((value) => value.trim().length > 0, "must be non-blank");

const isoTimestampString = z
  .string()
  .regex(ISO_8601_TIMESTAMP_PATTERN, "must be an ISO-8601 timestamp with timezone")
  .refine((value) => !Number.isNaN(Date.parse(value)), "must parse as a valid date");

const capabilitiesSchema = z.strictObject({
  registerTracking: z.boolean(),
  lookupTracking: z.boolean(),
  webhookNormalization: z.boolean(),
});

const checkpointSchema = z.strictObject({
  occurredAtIso: isoTimestampString,
  status: z.enum(CARRIER_TRACKING_STATUSES),
  message: nonBlankString(512),
  city: nonBlankString(160).optional(),
  subdivision: nonBlankString(64).optional(),
  postalCode: nonBlankString(32).optional(),
  countryCode: z.string().regex(ISO_COUNTRY_PATTERN).optional(),
  rawStatusCode: nonBlankString(128).optional(),
});

const snapshotSchema = z.strictObject({
  trackingNumber: nonBlankString(128),
  carrierCode: nonBlankString(64),
  status: z.enum(CARRIER_TRACKING_STATUSES),
  deliveredAtIso: isoTimestampString.optional(),
  estimatedDeliveryAtIso: isoTimestampString.optional(),
  checkpoints: z.array(checkpointSchema),
  providerTrackingId: nonBlankString(160).optional(),
});

const trackingResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    snapshot: snapshotSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(CARRIER_TRACKING_FAILURE_REASONS),
    retryable: z.boolean(),
    message: nonBlankString(512),
  }),
]);

export interface CarrierTrackingScenarioHarness<TRequest> {
  readonly adapter: CarrierTrackingPort;
  readonly request: TRequest;
  readIoCount(): number;
}

export interface CarrierTrackingPortTestSubject {
  readonly id: string;
  readonly validLookup: () => CarrierTrackingScenarioHarness<CarrierTrackingLookupRequest>;
  readonly notFoundLookup: () => CarrierTrackingScenarioHarness<CarrierTrackingLookupRequest>;
  readonly registerTracking?: () => CarrierTrackingScenarioHarness<CarrierTrackingRegisterRequest>;
  readonly sensitiveValues?: readonly string[];
}

export interface CarrierTrackingLedgerEntry {
  readonly scenario: string;
  readonly role: "happy" | "zero-io-refusal" | "not-found" | "idempotency";
  readonly ioDelta: number;
}

export interface CarrierTrackingConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: CarrierTrackingCapabilities;
  readonly ledger: readonly CarrierTrackingLedgerEntry[];
}

function fail(code: string, message: string, location: string): never {
  throw new Error(
    `CARRIER_TRACKING_CONFORMANCE:${code}. ${message} Recheck with runCarrierTrackingPortConformance. Location: ${location}`,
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

function validateAdapterDeclaration(
  adapter: CarrierTrackingPort,
  location: string,
): { readonly providerKind: string; readonly capabilities: CarrierTrackingCapabilities } {
  rejectProxy(adapter, location);
  rejectProxy(adapter.lookupTracking, location);
  if (typeof adapter.providerKind !== "string" || !PROVIDER_KIND_PATTERN.test(adapter.providerKind)) {
    fail(
      "invalid_provider_kind",
      `providerKind must match ${PROVIDER_KIND_PATTERN.source}, received ${JSON.stringify(adapter.providerKind)}.`,
      location,
    );
  }
  rejectProxy(adapter.capabilities, location);
  const parsed = capabilitiesSchema.safeParse(adapter.capabilities);
  if (!parsed.success) {
    fail(
      "invalid_capabilities",
      `capabilities failed schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  if (typeof adapter.lookupTracking !== "function") {
    fail("missing_lookup_method", "lookupTracking must be a function.", location);
  }
  if (parsed.data.registerTracking) {
    if (typeof adapter.registerTracking !== "function") {
      fail(
        "missing_register_method",
        "capabilities.registerTracking is true, so adapter.registerTracking must be a function.",
        location,
      );
    }
    rejectProxy(adapter.registerTracking, location);
  }
  return { providerKind: adapter.providerKind, capabilities: parsed.data };
}

function assertSameDeclaration(
  expected: { readonly providerKind: string; readonly capabilities: CarrierTrackingCapabilities },
  actual: { readonly providerKind: string; readonly capabilities: CarrierTrackingCapabilities },
  location: string,
): void {
  if (
    expected.providerKind !== actual.providerKind ||
    expected.capabilities.registerTracking !== actual.capabilities.registerTracking ||
    expected.capabilities.lookupTracking !== actual.capabilities.lookupTracking ||
    expected.capabilities.webhookNormalization !== actual.capabilities.webhookNormalization
  ) {
    fail(
      "capability_drift",
      "Every scenario harness for a subject must expose identical providerKind and capabilities.",
      location,
    );
  }
}

function validateResultShape(result: unknown, location: string): CarrierTrackingResult {
  rejectProxy(result, location);
  const parsed = trackingResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_result_shape",
      `Result failed strict CarrierTrackingResult schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function assertMonotonicCheckpoints(
  checkpoints: readonly { readonly occurredAtIso: string }[],
  location: string,
): void {
  let prevTimestamp: number | null = null;
  for (let i = 0; i < checkpoints.length; i += 1) {
    const current = Date.parse(checkpoints[i]!.occurredAtIso);
    if (prevTimestamp !== null && current < prevTimestamp) {
      fail(
        "non_monotonic_checkpoints",
        `checkpoints[${i}].occurredAtIso (${checkpoints[i]!.occurredAtIso}) is earlier than checkpoints[${i - 1}].occurredAtIso. Checkpoints must be monotonically ordered oldest-to-newest.`,
        location,
      );
    }
    prevTimestamp = current;
  }
}

async function invokeLookup(
  harness: CarrierTrackingScenarioHarness<CarrierTrackingLookupRequest>,
  request: CarrierTrackingLookupRequest,
  expectedDecl: { readonly providerKind: string; readonly capabilities: CarrierTrackingCapabilities },
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: CarrierTrackingResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, location);
  assertSameDeclaration(expectedDecl, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.lookupTracking(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("uncaught_throw", "lookupTracking() threw an uncaught exception instead of returning CarrierTrackingResult.", location);
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateResultShape(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during lookupTracking() invocation.", location);
  }
  return { result, ioDelta };
}

/**
 * Verifies a `CarrierTrackingPort` implementation against the canonical tracking contract:
 * capability declaration, valid tracking lookup with monotonic checkpoints, zero-I/O refusal
 * on blank tracking numbers, `not_found` handling, and optional `registerTracking` idempotency.
 */
export async function runCarrierTrackingPortConformance(
  subject: CarrierTrackingPortTestSubject,
): Promise<CarrierTrackingConformanceEvidence> {
  rejectProxy(subject, "subject");
  if (typeof subject.id !== "string" || subject.id.trim().length === 0) {
    fail("invalid_subject_id", "subject.id must be a non-blank string.", "subject.id");
  }

  const ledger: CarrierTrackingLedgerEntry[] = [];
  const validHarness = subject.validLookup();
  rejectProxy(validHarness, `${subject.id}:valid-lookup`);
  const declaration = validateAdapterDeclaration(validHarness.adapter, `${subject.id}:valid-lookup`);

  // 1. Valid tracking lookup with monotonic/ordered checkpoints
  {
    const location = `${subject.id}:valid-lookup`;
    const { result, ioDelta } = await invokeLookup(
      validHarness,
      validHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (!result.ok) {
      fail("expected_ok_lookup", `Expected ok: true for validLookup, received reason "${result.reason}".`, location);
    }
    if (result.snapshot.trackingNumber !== validHarness.request.trackingNumber.trim()) {
      fail(
        "tracking_number_mismatch",
        `Expected snapshot.trackingNumber "${validHarness.request.trackingNumber.trim()}", received "${result.snapshot.trackingNumber}".`,
        location,
      );
    }
    assertMonotonicCheckpoints(result.snapshot.checkpoints, location);
    ledger.push({ scenario: "valid-lookup", role: "happy", ioDelta });
  }

  // 2. Zero-I/O refusal on blank tracking numbers
  for (const [scenario, blankTrackingNumber] of [
    ["blank-tracking-number-empty", ""],
    ["blank-tracking-number-whitespace", "   "],
  ] as const) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.validLookup();
    const { result, ioDelta } = await invokeLookup(
      harness,
      { ...harness.request, trackingNumber: blankTrackingNumber },
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail("refusal_performed_io", `Blank tracking number must be refused with zero I/O; observed ioDelta=${ioDelta}.`, location);
    }
    if (result.ok || result.reason !== "invalid_tracking_number" || result.retryable !== false) {
      fail(
        "invalid_blank_tracking_refusal",
        `Expected { ok: false, reason: "invalid_tracking_number", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 3. not_found handling
  {
    const location = `${subject.id}:not-found-lookup`;
    const notFoundHarness = subject.notFoundLookup();
    const { result, ioDelta } = await invokeLookup(
      notFoundHarness,
      notFoundHarness.request,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (result.ok || result.reason !== "not_found" || result.retryable !== false) {
      fail(
        "invalid_not_found_result",
        `Expected { ok: false, reason: "not_found", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "not-found-lookup", role: "not-found", ioDelta });
  }

  // 4. Optional registerTracking idempotency & zero-I/O refusal
  if (declaration.capabilities.registerTracking) {
    if (typeof subject.registerTracking !== "function") {
      fail(
        "missing_register_harness",
        "capabilities.registerTracking is true, so subject.registerTracking harness factory must be provided.",
        `${subject.id}:register-tracking`,
      );
    }

    // 4a. Zero-I/O refusal on blank tracking number
    {
      const location = `${subject.id}:register-blank-tracking-number`;
      const regHarness = subject.registerTracking();
      rejectProxy(regHarness, location);
      const regDecl = validateAdapterDeclaration(regHarness.adapter, location);
      assertSameDeclaration(declaration, regDecl, location);
      const ioBefore = readValidIoCount(() => regHarness.readIoCount(), location);
      let rawResult: unknown;
      try {
        rawResult = await regHarness.adapter.registerTracking!({
          ...regHarness.request,
          trackingNumber: "   ",
        });
      } catch (error) {
        assertNoSensitiveLeak(error, subject.sensitiveValues, location);
        fail("uncaught_throw", "registerTracking() threw an uncaught exception instead of returning CarrierTrackingResult.", location);
      }
      assertNoSensitiveLeak(rawResult, subject.sensitiveValues, location);
      const result = validateResultShape(rawResult, location);
      const ioDelta = readValidIoCount(() => regHarness.readIoCount(), location) - ioBefore;
      if (ioDelta !== 0) {
        fail("refusal_performed_io", `Blank tracking number in registerTracking must be refused with zero I/O; observed ioDelta=${ioDelta}.`, location);
      }
      if (result.ok || result.reason !== "invalid_tracking_number" || result.retryable !== false) {
        fail(
          "invalid_blank_tracking_refusal",
          `Expected { ok: false, reason: "invalid_tracking_number", retryable: false }, received ${JSON.stringify(result)}.`,
          location,
        );
      }
      ledger.push({ scenario: "register-blank-tracking-number", role: "zero-io-refusal", ioDelta });
    }

    // 4b. Idempotent duplicate registerTracking call
    {
      const location = `${subject.id}:register-tracking-idempotency`;
      const regHarness = subject.registerTracking();
      rejectProxy(regHarness, location);
      const regDecl = validateAdapterDeclaration(regHarness.adapter, location);
      assertSameDeclaration(declaration, regDecl, location);

      const ioBefore = readValidIoCount(() => regHarness.readIoCount(), location);
      let rawFirst: unknown;
      let rawSecond: unknown;
      try {
        rawFirst = await regHarness.adapter.registerTracking!(regHarness.request);
        rawSecond = await regHarness.adapter.registerTracking!(regHarness.request);
      } catch (error) {
        assertNoSensitiveLeak(error, subject.sensitiveValues, location);
        fail("uncaught_throw", "registerTracking() threw an uncaught exception during idempotency check.", location);
      }
      assertNoSensitiveLeak(rawFirst, subject.sensitiveValues, location);
      assertNoSensitiveLeak(rawSecond, subject.sensitiveValues, location);
      const first = validateResultShape(rawFirst, location);
      const second = validateResultShape(rawSecond, location);
      const ioDelta = readValidIoCount(() => regHarness.readIoCount(), location) - ioBefore;
      if (ioDelta < 0) {
        fail("negative_io_delta", "readIoCount() decreased during registerTracking() invocation.", location);
      }
      if (!first.ok || !second.ok) {
        fail(
          "register_idempotency_failed",
          "Both duplicate registerTracking() calls must succeed with ok: true.",
          location,
        );
      }
      assertMonotonicCheckpoints(first.snapshot.checkpoints, location);
      assertMonotonicCheckpoints(second.snapshot.checkpoints, location);
      if (
        first.snapshot.trackingNumber !== second.snapshot.trackingNumber ||
        first.snapshot.carrierCode !== second.snapshot.carrierCode
      ) {
        fail(
          "register_idempotency_mismatch",
          "Duplicate registerTracking() calls returned mismatched trackingNumber or carrierCode.",
          location,
        );
      }
      if (
        first.snapshot.providerTrackingId !== undefined &&
        second.snapshot.providerTrackingId !== undefined &&
        first.snapshot.providerTrackingId !== second.snapshot.providerTrackingId
      ) {
        fail(
          "register_idempotency_provider_id_mismatch",
          `Duplicate registerTracking() calls returned different providerTrackingId values ("${first.snapshot.providerTrackingId}" vs "${second.snapshot.providerTrackingId}").`,
          location,
        );
      }
      ledger.push({ scenario: "register-tracking-idempotency", role: "idempotency", ioDelta });
    }
  }

  return {
    subjectId: subject.id,
    providerKind: declaration.providerKind,
    capabilities: declaration.capabilities,
    ledger,
  };
}
