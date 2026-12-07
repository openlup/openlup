import { z } from "zod";

function isRuntimeProxy(value: object | ((...args: never[]) => unknown)): boolean {
  const runtime = globalThis as {
    readonly process?: { readonly getBuiltinModule?: (specifier: string) => unknown };
  };
  const utilModule =
    typeof runtime.process?.getBuiltinModule === "function"
      ? (runtime.process.getBuiltinModule("node:util") as {
          readonly types?: { readonly isProxy?: (candidate: unknown) => boolean };
        } | undefined)
      : undefined;
  return typeof utilModule?.types?.isProxy === "function" && utilModule.types.isProxy(value);
}

function rejectProxyValue(value: unknown, onReject: () => never): void {
  if (((typeof value === "object" && value !== null) || typeof value === "function") && isRuntimeProxy(value)) {
    onReject();
  }
}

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

function assertNoCanaryLeak(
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

    if (value instanceof ArrayBuffer || (typeof SharedArrayBuffer === "function" && value instanceof SharedArrayBuffer)) {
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
      for (const v of value.values()) {
        walk(v);
      }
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
import type {
  CreateHelpdeskTicketRequest,
  CreateHelpdeskTicketResult,
  GetHelpdeskTicketRequest,
  GetHelpdeskTicketResult,
  HelpdeskPort,
  HelpdeskPortCapabilities,
  HelpdeskRefusalReason,
  HelpdeskTicketPriority,
  HelpdeskTicketStatus,
  SyncHelpdeskCustomerContextRequest,
  SyncHelpdeskCustomerContextResult,
} from "./contracts/helpdesk.js";

const PROVIDER_KIND_PATTERN = /^[a-z][a-z0-9_-]{1,47}$/u;
const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

const HELPDESK_TICKET_STATUSES = [
  "open",
  "pending",
  "solved",
  "closed",
] as const satisfies readonly HelpdeskTicketStatus[];

const HELPDESK_TICKET_PRIORITIES = [
  "low",
  "normal",
  "high",
  "urgent",
] as const satisfies readonly HelpdeskTicketPriority[];

const HELPDESK_REFUSAL_REASONS = [
  "invalid_request",
  "not_found",
  "rate_limited",
  "provider_unavailable",
  "provider_rejected",
  "unsupported",
  "configuration_error",
] as const satisfies readonly HelpdeskRefusalReason[];

const nonBlankString = (max: number) =>
  z.string().max(max).refine((value) => value.trim().length > 0, "must be non-blank");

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

const isoTimestampString = z
  .string()
  .regex(ISO_8601_TIMESTAMP_PATTERN, "must be an ISO-8601 timestamp with timezone")
  .refine((value) => !Number.isNaN(Date.parse(value)), "must parse as a valid date");

const capabilitiesSchema = z.strictObject({
  providerKind: z.string().regex(PROVIDER_KIND_PATTERN, "must be a canonical providerKind"),
  supportsTicketCreate: z.boolean(),
  supportsTicketReply: z.boolean(),
  supportsCustomerContextSync: z.boolean(),
  supportsOrderTimelineLink: z.boolean(),
  supportsWebhookVerification: z.boolean(),
});

const createTicketResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("created"),
    ticketReference: nonBlankString(160),
    status: z.enum(HELPDESK_TICKET_STATUSES),
    ticketUrl: httpsUrlString.optional(),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(HELPDESK_REFUSAL_REASONS),
    retryable: z.boolean(),
    message: nonBlankString(512),
  }),
]);

const ticketSnapshotSchema = z.strictObject({
  ticketReference: nonBlankString(160),
  subject: nonBlankString(512),
  status: z.enum(HELPDESK_TICKET_STATUSES),
  priority: z.enum(HELPDESK_TICKET_PRIORITIES).optional(),
  customerEmail: nonBlankString(320),
  orderRef: nonBlankString(160).optional(),
  subscriptionRef: nonBlankString(160).optional(),
  tags: z.array(nonBlankString(64)).optional(),
  ticketUrl: httpsUrlString.optional(),
  createdAtIso: isoTimestampString,
  updatedAtIso: isoTimestampString,
});

const getTicketResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("found"),
    ticket: ticketSnapshotSchema,
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("not_found"),
    retryable: z.literal(false),
    message: nonBlankString(512),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(HELPDESK_REFUSAL_REASONS),
    retryable: z.boolean(),
    message: nonBlankString(512),
  }),
]);

const syncCustomerContextResultSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("synced"),
    externalCustomerReference: nonBlankString(160),
    retryable: z.literal(false),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(HELPDESK_REFUSAL_REASONS),
    retryable: z.boolean(),
    message: nonBlankString(512),
  }),
]);

export interface HelpdeskScenarioHarness<TRequest> {
  readonly adapter: HelpdeskPort;
  readonly request: TRequest;
  readIoCount(): number;
}

export interface HelpdeskPortTestSubject {
  readonly id: string;
  readonly createTicket: () => HelpdeskScenarioHarness<CreateHelpdeskTicketRequest>;
  readonly notFoundTicket: () => HelpdeskScenarioHarness<GetHelpdeskTicketRequest>;
  readonly transientError: () => HelpdeskScenarioHarness<CreateHelpdeskTicketRequest>;
  readonly syncCustomerContext?: () => HelpdeskScenarioHarness<SyncHelpdeskCustomerContextRequest>;
  readonly sensitiveValues?: readonly string[];
}

export interface HelpdeskConformanceLedgerEntry {
  readonly scenario: string;
  readonly role:
    | "happy"
    | "idempotency"
    | "readback"
    | "not-found"
    | "zero-io-refusal"
    | "transient-error"
    | "context-sync";
  readonly ioDelta: number;
}

export interface HelpdeskConformanceEvidence {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilities: HelpdeskPortCapabilities;
  readonly ledger: readonly HelpdeskConformanceLedgerEntry[];
}

function fail(code: string, message: string, location: string): never {
  throw new Error(
    `HELPDESK_PORT_CONFORMANCE:${code}. ${message} Recheck with runHelpdeskPortConformance. Location: ${location}`,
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
  adapter: HelpdeskPort,
  location: string,
): HelpdeskPortCapabilities {
  rejectProxy(adapter, location);
  if (typeof adapter.capabilities !== "function") {
    fail("missing_capabilities_method", "capabilities must be a function.", location);
  }
  rejectProxy(adapter.capabilities, location);
  if (typeof adapter.createTicket !== "function") {
    fail("missing_create_ticket_method", "createTicket must be a function.", location);
  }
  rejectProxy(adapter.createTicket, location);
  if (typeof adapter.getTicket !== "function") {
    fail("missing_get_ticket_method", "getTicket must be a function.", location);
  }
  rejectProxy(adapter.getTicket, location);

  const rawCapabilities: unknown = adapter.capabilities();
  rejectProxy(rawCapabilities, location);
  const parsed = capabilitiesSchema.safeParse(rawCapabilities);
  if (!parsed.success) {
    fail(
      "invalid_capabilities",
      `capabilities() failed schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  if (!parsed.data.supportsTicketCreate) {
    fail(
      "unsupported_ticket_create",
      "capabilities().supportsTicketCreate must be true for a conformant HelpdeskPort.",
      location,
    );
  }
  if (parsed.data.supportsCustomerContextSync) {
    if (typeof adapter.syncCustomerContext !== "function") {
      fail(
        "missing_sync_customer_context_method",
        "capabilities().supportsCustomerContextSync is true, so adapter.syncCustomerContext must be a function.",
        location,
      );
    }
    rejectProxy(adapter.syncCustomerContext, location);
  }
  return parsed.data;
}

function assertSameCapabilities(
  expected: HelpdeskPortCapabilities,
  actual: HelpdeskPortCapabilities,
  location: string,
): void {
  if (
    expected.providerKind !== actual.providerKind ||
    expected.supportsTicketCreate !== actual.supportsTicketCreate ||
    expected.supportsTicketReply !== actual.supportsTicketReply ||
    expected.supportsCustomerContextSync !== actual.supportsCustomerContextSync ||
    expected.supportsOrderTimelineLink !== actual.supportsOrderTimelineLink ||
    expected.supportsWebhookVerification !== actual.supportsWebhookVerification
  ) {
    fail(
      "capability_drift",
      "Every scenario harness for a subject must expose identical capabilities().",
      location,
    );
  }
}

function validateCreateResult(result: unknown, location: string): CreateHelpdeskTicketResult {
  rejectProxy(result, location);
  const parsed = createTicketResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_create_result_shape",
      `Result failed strict CreateHelpdeskTicketResult schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function validateGetResult(result: unknown, location: string): GetHelpdeskTicketResult {
  rejectProxy(result, location);
  const parsed = getTicketResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_get_result_shape",
      `Result failed strict GetHelpdeskTicketResult schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

function validateSyncResult(result: unknown, location: string): SyncHelpdeskCustomerContextResult {
  rejectProxy(result, location);
  const parsed = syncCustomerContextResultSchema.safeParse(result);
  if (!parsed.success) {
    fail(
      "invalid_sync_result_shape",
      `Result failed strict SyncHelpdeskCustomerContextResult schema validation (${parsed.error.issues[0]?.path.join(".") || "$"}: ${parsed.error.issues[0]?.message ?? "invalid"}).`,
      location,
    );
  }
  return parsed.data;
}

async function invokeCreateTicket(
  harness: HelpdeskScenarioHarness<CreateHelpdeskTicketRequest>,
  request: CreateHelpdeskTicketRequest,
  expectedCapabilities: HelpdeskPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: CreateHelpdeskTicketResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, location);
  assertSameCapabilities(expectedCapabilities, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.createTicket(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail(
      "uncaught_throw",
      "createTicket() threw an uncaught exception instead of returning CreateHelpdeskTicketResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateCreateResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during createTicket() invocation.", location);
  }
  return { result, ioDelta };
}

async function invokeGetTicket(
  harness: HelpdeskScenarioHarness<GetHelpdeskTicketRequest> | HelpdeskScenarioHarness<CreateHelpdeskTicketRequest>,
  request: GetHelpdeskTicketRequest,
  expectedCapabilities: HelpdeskPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: GetHelpdeskTicketResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, location);
  assertSameCapabilities(expectedCapabilities, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.getTicket(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail(
      "uncaught_throw",
      "getTicket() threw an uncaught exception instead of returning GetHelpdeskTicketResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateGetResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during getTicket() invocation.", location);
  }
  return { result, ioDelta };
}

async function invokeSyncCustomerContext(
  harness: HelpdeskScenarioHarness<SyncHelpdeskCustomerContextRequest>,
  request: SyncHelpdeskCustomerContextRequest,
  expectedCapabilities: HelpdeskPortCapabilities,
  sensitiveValues: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: SyncHelpdeskCustomerContextResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  rejectProxy(request, location);
  const decl = validateAdapterDeclaration(harness.adapter, location);
  assertSameCapabilities(expectedCapabilities, decl, location);
  const ioBefore = readValidIoCount(() => harness.readIoCount(), location);
  let rawResult: unknown;
  try {
    rawResult = await harness.adapter.syncCustomerContext!(request);
  } catch (error) {
    assertNoSensitiveLeak(error, sensitiveValues, location);
    fail(
      "uncaught_throw",
      "syncCustomerContext() threw an uncaught exception instead of returning SyncHelpdeskCustomerContextResult.",
      location,
    );
  }
  assertNoSensitiveLeak(rawResult, sensitiveValues, location);
  const result = validateSyncResult(rawResult, location);
  const ioAfter = readValidIoCount(() => harness.readIoCount(), location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("negative_io_delta", "readIoCount() decreased during syncCustomerContext() invocation.", location);
  }
  return { result, ioDelta };
}

/**
 * Verifies a `HelpdeskPort` implementation against the canonical helpdesk contract:
 * capabilities projection, valid ticket creation and idempotent replay, ticket readback,
 * `not_found` handling, optional `syncCustomerContext` idempotency, zero-I/O refusals on
 * invalid input, secret/PII redaction on errors, and retryable transient errors.
 */
export async function runHelpdeskPortConformance(
  subject: HelpdeskPortTestSubject,
): Promise<HelpdeskConformanceEvidence> {
  rejectProxy(subject, "subject");
  if (typeof subject.id !== "string" || subject.id.trim().length === 0) {
    fail("invalid_subject_id", "subject.id must be a non-blank string.", "subject.id");
  }

  const ledger: HelpdeskConformanceLedgerEntry[] = [];
  const createHarness = subject.createTicket();
  rejectProxy(createHarness, `${subject.id}:create-ticket`);
  const capabilities = validateAdapterDeclaration(createHarness.adapter, `${subject.id}:create-ticket`);

  // 1. Valid ticket creation + idempotent replay
  let createdReference: string;
  {
    const createLocation = `${subject.id}:create-ticket`;
    const first = await invokeCreateTicket(
      createHarness,
      createHarness.request,
      capabilities,
      subject.sensitiveValues,
      createLocation,
    );
    if (first.result.outcome !== "created") {
      fail(
        "expected_created_ticket",
        `Expected outcome: "created" for valid createTicket, received reason "${first.result.reason}".`,
        createLocation,
      );
    }
    createdReference = first.result.ticketReference;
    ledger.push({ scenario: "create-ticket", role: "happy", ioDelta: first.ioDelta });

    const replayLocation = `${subject.id}:create-ticket-idempotency`;
    const second = await invokeCreateTicket(
      createHarness,
      createHarness.request,
      capabilities,
      subject.sensitiveValues,
      replayLocation,
    );
    if (second.result.outcome !== "created") {
      fail(
        "create_idempotency_failed",
        `Duplicate createTicket() call with the same idempotencyKey must succeed with outcome: "created", received "${second.result.reason}".`,
        replayLocation,
      );
    }
    if (second.result.ticketReference !== first.result.ticketReference) {
      fail(
        "create_idempotency_reference_mismatch",
        `Duplicate createTicket() calls returned different ticketReference values ("${first.result.ticketReference}" vs "${second.result.ticketReference}").`,
        replayLocation,
      );
    }
    ledger.push({ scenario: "create-ticket-idempotency", role: "idempotency", ioDelta: second.ioDelta });
  }

  // 2. Ticket readback on the created ticket
  {
    const location = `${subject.id}:get-ticket-readback`;
    const { result, ioDelta } = await invokeGetTicket(
      createHarness,
      { ticketReference: createdReference },
      capabilities,
      subject.sensitiveValues,
      location,
    );
    if (result.outcome !== "found") {
      fail(
        "expected_found_ticket",
        `Expected outcome: "found" when reading back created ticket "${createdReference}", received "${result.outcome}".`,
        location,
      );
    }
    if (result.ticket.ticketReference !== createdReference) {
      fail(
        "readback_reference_mismatch",
        `Expected ticket.ticketReference "${createdReference}", received "${result.ticket.ticketReference}".`,
        location,
      );
    }
    if (result.ticket.subject !== createHarness.request.subject.trim()) {
      fail(
        "readback_subject_mismatch",
        `Expected ticket.subject "${createHarness.request.subject.trim()}", received "${result.ticket.subject}".`,
        location,
      );
    }
    if (result.ticket.customerEmail.toLowerCase() !== createHarness.request.customerEmail.trim().toLowerCase()) {
      fail(
        "readback_email_mismatch",
        `Expected ticket.customerEmail "${createHarness.request.customerEmail.trim()}", received "${result.ticket.customerEmail}".`,
        location,
      );
    }
    if (Date.parse(result.ticket.updatedAtIso) < Date.parse(result.ticket.createdAtIso)) {
      fail(
        "readback_non_monotonic_timestamps",
        `ticket.updatedAtIso (${result.ticket.updatedAtIso}) must not be earlier than ticket.createdAtIso (${result.ticket.createdAtIso}).`,
        location,
      );
    }
    ledger.push({ scenario: "get-ticket-readback", role: "readback", ioDelta });
  }

  // 3. Not-found ticket handling
  {
    const location = `${subject.id}:not-found-ticket`;
    const notFoundHarness = subject.notFoundTicket();
    const { result, ioDelta } = await invokeGetTicket(
      notFoundHarness,
      notFoundHarness.request,
      capabilities,
      subject.sensitiveValues,
      location,
    );
    if (result.outcome !== "not_found" || result.retryable !== false) {
      fail(
        "invalid_not_found_result",
        `Expected { outcome: "not_found", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "not-found-ticket", role: "not-found", ioDelta });
  }

  // 4. Zero-I/O refusals on invalid createTicket inputs
  const invalidCreateCases: readonly (readonly [string, Partial<CreateHelpdeskTicketRequest>])[] = [
    ["create-blank-idempotency-key-empty", { idempotencyKey: "" }],
    ["create-blank-idempotency-key-whitespace", { idempotencyKey: "   " }],
    ["create-blank-subject-empty", { subject: "" }],
    ["create-blank-subject-whitespace", { subject: "   " }],
    ["create-blank-body-empty", { body: "" }],
    ["create-blank-body-whitespace", { body: "   " }],
    ["create-invalid-email-empty", { customerEmail: "" }],
    ["create-invalid-email-malformed", { customerEmail: "not-an-email" }],
    ["create-invalid-email-no-tld", { customerEmail: "customer@invalid" }],
    ["create-invalid-email-whitespace", { customerEmail: "customer name@example.com" }],
  ];
  for (const [scenario, override] of invalidCreateCases) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.createTicket();
    const { result, ioDelta } = await invokeCreateTicket(
      harness,
      { ...harness.request, ...override },
      capabilities,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail(
        "refusal_performed_io",
        `Invalid createTicket input (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.reason !== "invalid_request" || result.retryable !== false) {
      fail(
        "invalid_create_refusal",
        `Expected { outcome: "refused", reason: "invalid_request", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 5. Zero-I/O refusals on unsafe ticketReference in getTicket
  const unsafeReferenceCases: readonly (readonly [string, string])[] = [
    ["get-unsafe-reference-empty", ""],
    ["get-unsafe-reference-whitespace", "   "],
    ["get-unsafe-reference-traversal", "../secret"],
    ["get-unsafe-reference-slash", "ticket/123"],
    ["get-unsafe-reference-query", "ticket?inject=1"],
    ["get-unsafe-reference-crlf", "ticket\r\ninject"],
  ];
  for (const [scenario, unsafeRef] of unsafeReferenceCases) {
    const location = `${subject.id}:${scenario}`;
    const harness = subject.notFoundTicket();
    const { result, ioDelta } = await invokeGetTicket(
      harness,
      { ...harness.request, ticketReference: unsafeRef },
      capabilities,
      subject.sensitiveValues,
      location,
    );
    if (ioDelta !== 0) {
      fail(
        "refusal_performed_io",
        `Unsafe ticketReference (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
        location,
      );
    }
    if (result.outcome !== "refused" || result.reason !== "invalid_request" || result.retryable !== false) {
      fail(
        "invalid_unsafe_reference_refusal",
        `Expected { outcome: "refused", reason: "invalid_request", retryable: false }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
  }

  // 6. Retryable transient errors + secret/PII redaction
  {
    const location = `${subject.id}:transient-error`;
    const transientHarness = subject.transientError();
    const { result, ioDelta } = await invokeCreateTicket(
      transientHarness,
      transientHarness.request,
      capabilities,
      subject.sensitiveValues,
      location,
    );
    if (
      result.outcome !== "refused" ||
      (result.reason !== "rate_limited" && result.reason !== "provider_unavailable") ||
      result.retryable !== true
    ) {
      fail(
        "invalid_transient_error_result",
        `Expected { outcome: "refused", reason: "rate_limited" | "provider_unavailable", retryable: true }, received ${JSON.stringify(result)}.`,
        location,
      );
    }
    ledger.push({ scenario: "transient-error", role: "transient-error", ioDelta });
  }

  // 7. Optional customer context sync
  if (capabilities.supportsCustomerContextSync) {
    if (typeof subject.syncCustomerContext !== "function") {
      fail(
        "missing_sync_harness",
        "capabilities().supportsCustomerContextSync is true, so subject.syncCustomerContext harness factory must be provided.",
        `${subject.id}:sync-customer-context`,
      );
    }

    const invalidSyncCases: readonly (readonly [string, Partial<SyncHelpdeskCustomerContextRequest>])[] = [
      ["sync-blank-idempotency-key", { idempotencyKey: "   " }],
      ["sync-invalid-email", { customerEmail: "bad-email" }],
    ];
    for (const [scenario, override] of invalidSyncCases) {
      const location = `${subject.id}:${scenario}`;
      const harness = subject.syncCustomerContext();
      const { result, ioDelta } = await invokeSyncCustomerContext(
        harness,
        { ...harness.request, ...override },
        capabilities,
        subject.sensitiveValues,
        location,
      );
      if (ioDelta !== 0) {
        fail(
          "refusal_performed_io",
          `Invalid syncCustomerContext input (${scenario}) must be refused with zero I/O; observed ioDelta=${ioDelta}.`,
          location,
        );
      }
      if (result.outcome !== "refused" || result.reason !== "invalid_request" || result.retryable !== false) {
        fail(
          "invalid_sync_refusal",
          `Expected { outcome: "refused", reason: "invalid_request", retryable: false }, received ${JSON.stringify(result)}.`,
          location,
        );
      }
      ledger.push({ scenario, role: "zero-io-refusal", ioDelta });
    }

    {
      const location = `${subject.id}:sync-customer-context-idempotency`;
      const syncHarness = subject.syncCustomerContext();
      const first = await invokeSyncCustomerContext(
        syncHarness,
        syncHarness.request,
        capabilities,
        subject.sensitiveValues,
        location,
      );
      const second = await invokeSyncCustomerContext(
        syncHarness,
        syncHarness.request,
        capabilities,
        subject.sensitiveValues,
        location,
      );
      if (first.result.outcome !== "synced" || second.result.outcome !== "synced") {
        fail(
          "sync_idempotency_failed",
          "Both duplicate syncCustomerContext() calls must succeed with outcome: \"synced\".",
          location,
        );
      }
      if (first.result.externalCustomerReference !== second.result.externalCustomerReference) {
        fail(
          "sync_idempotency_reference_mismatch",
          `Duplicate syncCustomerContext() calls returned different externalCustomerReference values ("${first.result.externalCustomerReference}" vs "${second.result.externalCustomerReference}").`,
          location,
        );
      }
      ledger.push({
        scenario: "sync-customer-context-idempotency",
        role: "context-sync",
        ioDelta: first.ioDelta + second.ioDelta,
      });
    }
  }

  return {
    subjectId: subject.id,
    providerKind: capabilities.providerKind,
    capabilities,
    ledger,
  };
}
