import { z } from "zod";
import { assertNoCanaryLeak, rejectProxy as rejectProxyValue } from "../../_internal/conformanceGuards.js";
import type {
  AddressDeliverability,
  AddressValidationCapabilities,
  AddressValidationFailureReason,
  AddressValidationInput,
  AddressValidationPort,
  AddressValidationResult,
} from "../contracts/addressValidation.js";

const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
const ISO_COUNTRY_PATTERN = /^[A-Z]{2}$/u;

const ADDRESS_DELIVERABILITIES = [
  "deliverable",
  "deliverable_missing_secondary",
  "deliverable_incorrect_secondary",
  "undeliverable",
  "unverified",
] as const satisfies readonly AddressDeliverability[];

const ADDRESS_VALIDATION_FAILURE_REASONS = [
  "invalid_input",
  "unsupported_country",
  "rate_limited",
  "provider_rejected",
  "configuration_error",
] as const satisfies readonly AddressValidationFailureReason[];

const FALLBACK_UNSUPPORTED_COUNTRIES = ["AQ", "BV", "GS", "HM", "TF", "DE", "US", "JP", "BR"] as const;

const nonBlankString = (max: number) =>
  z.string().max(max).refine((value) => value.trim().length > 0, "must be non-blank");

const capabilitiesSchema = z.strictObject({
  supportedCountries: z.union([
    z.literal("global"),
    z.array(z.string().regex(ISO_COUNTRY_PATTERN)).min(1),
  ]),
  cassCertified: z.boolean().optional(),
  ncoaSupported: z.boolean().optional(),
  residentialClassification: z.boolean().optional(),
});

const validatedPostalAddressSchema = z.strictObject({
  line1: nonBlankString(256),
  line2: nonBlankString(256).optional(),
  city: nonBlankString(160),
  subdivision: nonBlankString(64).optional(),
  postalCode: nonBlankString(32),
  postalCodeExtension: nonBlankString(16).optional(),
  countryCode: z.string().regex(ISO_COUNTRY_PATTERN),
  residential: z.boolean().nullable().optional(),
});

const addressValidationResultSchema = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    deliverability: z.enum(ADDRESS_DELIVERABILITIES),
    normalized: validatedPostalAddressSchema,
    dpvCodes: z.array(nonBlankString(32)).optional(),
    warnings: z.array(nonBlankString(256)).optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(ADDRESS_VALIDATION_FAILURE_REASONS),
    retryable: z.boolean(),
    message: nonBlankString(512),
  }),
]);

export interface AddressValidationScenarioHarness {
  readonly adapter: AddressValidationPort;
  readonly input: AddressValidationInput;
  readIoCount(): number;
}

export interface AddressValidationPortTestSubject {
  readonly id: string;
  readonly deliverable: () => AddressValidationScenarioHarness;
  readonly internationalDeliverable?: () => AddressValidationScenarioHarness;
  readonly undeliverable: () => AddressValidationScenarioHarness;
  readonly unsupportedCountryInput?: () => AddressValidationInput;
  readonly sensitiveValues?: readonly string[];
}

export interface AddressValidationLedgerEntry {
  readonly scenario: string;
  readonly role: "happy" | "zero-io-refusal" | "undeliverable";
  readonly ioDelta: number;
}

export interface AddressValidationConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: AddressValidationCapabilities;
  readonly ledger: readonly AddressValidationLedgerEntry[];
}

function fail(code: string, message: string, location: string): never {
  throw new Error(
    `ADDRESS_VALIDATION_CONFORMANCE:${code}. ${message} Recheck with runAddressValidationPortConformance. Location: ${location}`,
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

function readValidIoCount(harness: AddressValidationScenarioHarness, location: string): number {
  const count = harness.readIoCount();
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    fail("invalid_io_count", "readIoCount() must return a non-negative safe integer.", location);
  }
  return count;
}

function validateAdapterDeclaration(
  adapter: AddressValidationPort,
  location: string,
): { readonly providerKind: string; readonly capabilities: AddressValidationCapabilities } {
  rejectProxy(adapter, location);
  rejectProxy(adapter.validateAddress, location);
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
  if (typeof adapter.validateAddress !== "function") {
    fail("missing_validate_method", "validateAddress must be a function.", location);
  }
  return { providerKind: adapter.providerKind, capabilities: parsed.data };
}

function sameCountries(
  a: readonly string[] | "global",
  b: readonly string[] | "global",
): boolean {
  if (a === "global" || b === "global") return a === b;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, idx) => value === sortedB[idx]);
}

function assertSameDeclaration(
  expected: { readonly providerKind: string; readonly capabilities: AddressValidationCapabilities },
  actual: { readonly providerKind: string; readonly capabilities: AddressValidationCapabilities },
  location: string,
): void {
  if (
    expected.providerKind !== actual.providerKind ||
    !sameCountries(expected.capabilities.supportedCountries, actual.capabilities.supportedCountries) ||
    expected.capabilities.cassCertified !== actual.capabilities.cassCertified ||
    expected.capabilities.ncoaSupported !== actual.capabilities.ncoaSupported ||
    expected.capabilities.residentialClassification !== actual.capabilities.residentialClassification
  ) {
    fail(
      "capability_drift",
      "Every scenario harness for a subject must expose identical providerKind and capabilities.",
      location,
    );
  }
}

function validateResultShape(result: unknown, location: string): AddressValidationResult {
  rejectProxy(result, location);
  const parsed = addressValidationResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_result_shape",
      `Result failed strict AddressValidationResult schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

async function invokeValidate(
  harness: AddressValidationScenarioHarness,
  input: AddressValidationInput,
  expectedDecl: { readonly providerKind: string; readonly capabilities: AddressValidationCapabilities },
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: AddressValidationResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(input, location);
  const decl = validateAdapterDeclaration(harness.adapter, location);
  assertSameDeclaration(expectedDecl, decl, location);
  const ioBefore = readValidIoCount(harness, location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.validateAddress(input);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail("uncaught_throw", "validateAddress() threw an uncaught exception instead of returning AddressValidationResult.", location);
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateResultShape(rawResult, location);
  const ioAfter = readValidIoCount(harness, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during validateAddress() invocation.", location);
  }
  return { result, ioDelta };
}

function assertDeliverableNormalized(
  result: AddressValidationResult,
  input: AddressValidationInput,
  location: string,
): void {
  if (!result.ok) {
    fail("expected_ok_deliverable", `Expected ok: true for deliverable input, received reason "${result.reason}".`, location);
  }
  if (result.deliverability !== "deliverable") {
    fail(
      "expected_deliverable_classification",
      `Expected deliverability "deliverable", received "${result.deliverability}".`,
      location,
    );
  }
  const expectedCountry = input.countryCode.trim().toUpperCase();
  if (result.normalized.countryCode !== expectedCountry) {
    fail(
      "country_code_mismatch",
      `Expected normalized.countryCode "${expectedCountry}", received "${result.normalized.countryCode}".`,
      location,
    );
  }
  if (input.subdivision !== undefined && input.subdivision.trim().length > 0) {
    if (result.normalized.subdivision === undefined || result.normalized.subdivision.trim().length === 0) {
      fail(
        "subdivision_not_preserved",
        "Input provided a non-blank subdivision, so normalized.subdivision must be preserved.",
        location,
      );
    }
  }
}

/**
 * Verifies an `AddressValidationPort` implementation against the canonical address-validation
 * contract: capability declaration, deliverable US/international address normalization
 * (preserving `subdivision` and `postalCode`), zero-I/O refusal on blank `line1` or invalid
 * ISO-2 `countryCode`, undeliverable classification, and `unsupported_country` refusal when
 * restricted.
 */
export async function runAddressValidationPortConformance(
  subject: AddressValidationPortTestSubject,
): Promise<AddressValidationConformanceEvidence> {
  rejectProxy(subject, "subject");
  if (typeof subject.id !== "string" || subject.id.trim().length === 0) {
    fail("invalid_subject_id", "subject.id must be a non-blank string.", "subject.id");
  }

  const ledger: AddressValidationLedgerEntry[] = [];
  const deliverableHarness = subject.deliverable();
  rejectProxy(deliverableHarness, `${subject.id}:deliverable`);
  const declaration = validateAdapterDeclaration(deliverableHarness.adapter, `${subject.id}:deliverable`);

  // 1. Deliverable address normalization
  {
    const location = `${subject.id}:deliverable-normalization`;
    const { result, ioDelta } = await invokeValidate(
      deliverableHarness,
      deliverableHarness.input,
      declaration,
      subject.sensitiveValues,
      location,
    );
    assertDeliverableNormalized(result, deliverableHarness.input, location);
    ledger.push({ scenario: "deliverable-normalization", role: "happy", ioDelta });
  }

  // 2. Optional international deliverable address normalization
  if (subject.internationalDeliverable) {
    const location = `${subject.id}:international-deliverable-normalization`;
    const intlHarness = subject.internationalDeliverable();
    const { result, ioDelta } = await invokeValidate(
      intlHarness,
      intlHarness.input,
      declaration,
      subject.sensitiveValues,
      location,
    );
    assertDeliverableNormalized(result, intlHarness.input, location);
    ledger.push({ scenario: "international-deliverable-normalization", role: "happy", ioDelta });
  }

  // 3. Zero-I/O refusal on blank line1 and invalid ISO-2 countryCode
  const invalidCases: readonly { readonly scenario: string; readonly patch: Partial<AddressValidationInput> }[] = [
    { scenario: "blank-line1-empty", patch: { line1: "" } },
    { scenario: "blank-line1-whitespace", patch: { line1: "   " } },
    { scenario: "invalid-country-code-length", patch: { countryCode: "USA" } },
    { scenario: "invalid-country-code-blank", patch: { countryCode: "  " } },
    { scenario: "invalid-country-code-digits", patch: { countryCode: "U1" } },
  ];

  for (const { scenario, patch } of invalidCases) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.deliverable();
    const { result, ioDelta } = await invokeValidate(
      harness,
      { ...harness.input, ...patch },
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail("refusal_performed_io", `Invalid input (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`, location);
    }
    if (result.ok || result.reason !== "invalid_input" || result.retryable !== false) {
      fail(
        "invalid_input_refusal",
        `Expected { ok: false, reason: "invalid_input", retryable: false } for ${scenario}, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 4. Undeliverable classification
  {
    const location = `${subject.id}:undeliverable-classification`;
    const undeliverableHarness = subject.undeliverable();
    const { result, ioDelta } = await invokeValidate(
      undeliverableHarness,
      undeliverableHarness.input,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (!result.ok || result.deliverability !== "undeliverable") {
      fail(
        "invalid_undeliverable_result",
        `Expected { ok: true, deliverability: "undeliverable" }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "undeliverable-classification", role: "undeliverable", ioDelta });
  }

  // 5. unsupported_country refusal when restricted
  if (declaration.capabilities.supportedCountries !== "global") {
    const location = `${subject.id}:unsupported-country-refusal`;
    const harness = subject.deliverable();
    let unsupportedInput: AddressValidationInput;
    if (subject.unsupportedCountryInput) {
      unsupportedInput = subject.unsupportedCountryInput();
    } else {
      const supportedSet = new Set(declaration.capabilities.supportedCountries);
      const fallbackCountry = FALLBACK_UNSUPPORTED_COUNTRIES.find((code) => !supportedSet.has(code));
      if (!fallbackCountry) {
        fail(
          "missing_unsupported_country_input",
          "Could not synthesize an unsupported ISO-2 country code; provide subject.unsupportedCountryInput().",
          location,
        );
      }
      unsupportedInput = { ...harness.input, countryCode: fallbackCountry };
    }
    const { result, ioDelta } = await invokeValidate(
      harness,
      unsupportedInput,
      declaration,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail("refusal_performed_io", `Unsupported country must be refused with zero I/O; observed ioDelta=${ioDelta}.`, location);
    }
    if (result.ok || result.reason !== "unsupported_country" || result.retryable !== false) {
      fail(
        "invalid_unsupported_country_refusal",
        `Expected { ok: false, reason: "unsupported_country", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "unsupported-country-refusal", role: "zero-io-refusal", ioDelta });
  }

  return {
    subjectId: subject.id,
    providerKind: declaration.providerKind,
    capabilities: declaration.capabilities,
    ledger,
  };
}
