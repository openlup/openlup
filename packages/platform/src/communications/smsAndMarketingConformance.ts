import { assertNoCanaryLeak, rejectProxy as rejectProxyValue } from "../_internal/conformanceGuards.js";
import type {
  EcommerceEventExportRequest,
  EcommerceEventExportResult,
  EcommerceEventsPort,
} from "./contracts/ecommerceEvents.js";
import type {
  ConsentPushPort,
  ConsentPushRequest,
  ConsentPushResult,
} from "./contracts/marketingSync.js";
import {
  isValidE164Phone,
  type SmsSendRefusalReason,
  type SmsSendRequest,
  type SmsSendResult,
  type SmsTransport,
  type SmsTransportCapabilities,
} from "./contracts/sms.js";

const SMS_REFUSAL_REASONS: readonly SmsSendRefusalReason[] = [
  "invalid_recipient",
  "missing_consent",
  "rate_limited",
  "provider_rejected",
  "configuration_error",
];

const SMS_CAPABILITY_KEYS: readonly (keyof SmsTransportCapabilities)[] = [
  "transactional",
  "marketing",
  "otp",
  "dunning",
  "messagingServiceId",
  "idempotencyKey",
];

const ECOMMERCE_RETRYABLE_REASONS = new Set(["cooling", "host", "provider"]);
const ECOMMERCE_UNKNOWN_REASONS = new Set(["acceptance_ambiguous", "dispatch_unresolved", "record_failed"]);
const CONSENT_PUSH_RESULT_KINDS = new Set(["accepted", "acknowledged", "refused", "retryable", "unknown"]);
const CONSENT_PUSH_REFUSAL_REASONS = new Set([
  "invalid_request",
  "binding",
  "provenance",
  "stale",
  "deadline",
  "unsupported",
  "verification_pending",
  "restricted",
  "identity_conflict",
  "provider_refusal",
]);

class ContractFailure extends Error {}

function requireFact(value: unknown, code: string, fix: string, runner: string): asserts value {
  if (!value) {
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:${code}. ${fix}. Recheck with ${runner} using the corrected offline fixture.`,
    );
  }
}

function rejectProxy(value: unknown, runner: string, code = "proxy_rejected"): void {
  rejectProxyValue(value, () => {
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:${code}. Supply plain non-Proxy subjects, adapters, harnesses, and results. Recheck with ${runner} using the corrected offline fixture.`,
    );
  });
}

function assertNoSensitiveLeak(
  payload: unknown,
  sensitiveValues: readonly string[] | undefined,
  runner: string,
): void {
  assertNoCanaryLeak(payload, sensitiveValues, () => {
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:secret_leak. Redact credentials, tokens, and sensitive canary values before returning or throwing. Recheck with ${runner} using the corrected offline fixture.`,
    );
  });
}

function same(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (
    !left ||
    !right ||
    typeof left !== "object" ||
    typeof right !== "object" ||
    Array.isArray(left) !== Array.isArray(right)
  ) {
    return false;
  }
  const a = Object.keys(left);
  const b = Object.keys(right);
  return (
    a.length === b.length &&
    a.every(
      (key) =>
        Object.hasOwn(right, key) &&
        same((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]),
    )
  );
}

function count(read: () => number, runner: string): number {
  const value = read();
  requireFact(
    Number.isSafeInteger(value) && value >= 0,
    "effect_counter",
    "Supply a nonnegative external mutation counter covering every injected transport",
    runner,
  );
  return value;
}

function effects(read: () => number, before: number, expected: number, runner: string): number {
  const delta = count(read, runner) - before;
  requireFact(
    Number.isSafeInteger(expected) && expected >= 0 && delta === expected,
    "effect_count",
    "Match the declared mutation count and refuse before external effects",
    runner,
  );
  return delta;
}

function validateSmsCapabilities(capabilities: SmsTransportCapabilities, runner: string): void {
  rejectProxy(capabilities, runner);
  requireFact(
    capabilities !== null && typeof capabilities === "object" && !Array.isArray(capabilities),
    "sms_capabilities",
    "Declare all boolean SMS transport capability flags",
    runner,
  );
  for (const key of SMS_CAPABILITY_KEYS) {
    requireFact(
      typeof capabilities[key] === "boolean",
      "sms_capabilities",
      "Declare all boolean SMS transport capability flags",
      runner,
    );
  }
}

function validateSmsResultShape(result: SmsSendResult, runner: string): void {
  rejectProxy(result, runner);
  requireFact(
    result !== null && typeof result === "object" && typeof result.ok === "boolean",
    "sms_result",
    "Return a valid SmsSendResult union value",
    runner,
  );
  if (result.ok) {
    requireFact(
      typeof result.providerMessageId === "string" &&
        result.providerMessageId.trim().length > 0 &&
        (result.status === "queued" || result.status === "sent"),
      "sms_result",
      "Return a non-empty providerMessageId and queued or sent status on accepted SMS sends",
      runner,
    );
    return;
  }
  requireFact(
    SMS_REFUSAL_REASONS.includes(result.reason) &&
      typeof result.retryable === "boolean" &&
      typeof result.message === "string" &&
      result.message.trim().length > 0,
    "sms_result",
    "Return a declared SmsSendRefusalReason, boolean retryable flag, and non-empty message on SMS refusal",
    runner,
  );
}

export interface SmsTransportConformanceAdapter {
  readonly adapter: SmsTransport;
  readonly readEffectCount: () => number;
  /** Optional reader returning the idempotency key forwarded to the underlying transport. */
  readonly readForwardedIdempotencyKey?: () => string | null | undefined;
}

export interface SmsTransportConformanceFixture {
  readonly input: SmsSendRequest;
  readonly expected: SmsSendResult;
  /** Total external mutations performed by this one invocation. */
  readonly expectedEffects: number;
}

export interface SmsTransportConformanceSubject {
  readonly subjectId: string;
  /** Fresh offline adapter and counter for each fixture; never use live credentials. */
  readonly create: (
    input: SmsSendRequest,
  ) => SmsTransportConformanceAdapter | Promise<SmsTransportConformanceAdapter>;
  readonly fixtures: readonly SmsTransportConformanceFixture[];
  readonly sensitiveValues?: readonly string[];
}

export interface SmsTransportConformanceEvidence {
  readonly subjects: readonly {
    readonly subjectId: string;
    readonly kind: "sms";
    readonly providerKind: string;
    readonly capabilities: SmsTransportCapabilities;
    readonly cases: readonly string[];
  }[];
}

/**
 * Offline conformance proof for `SmsTransport` adapters.
 * Verifies capabilities, transactional/dunning send, zero-I/O refusal on invalid E.164
 * phone numbers, zero-I/O refusal on unverified marketing SMS, idempotency key forwarding,
 * and retryable rate-limit handling.
 */
export async function runSmsTransportConformance(
  subjects: readonly SmsTransportConformanceSubject[],
): Promise<SmsTransportConformanceEvidence> {
  const runner = "runSmsTransportConformance";
  const evidence: SmsTransportConformanceEvidence["subjects"][number][] = [];
  let location = "subject selection";
  try {
    rejectProxy(subjects, runner);
    requireFact(subjects.length > 0, "subject_required", "Supply at least one offline SMS adapter subject", runner);
    for (const [subjectIndex, subject] of subjects.entries()) {
      location = `subject ${subjectIndex + 1}`;
      rejectProxy(subject, runner);
      requireFact(subject.subjectId.trim().length > 0, "subject_id", "Supply an opaque non-sensitive subject label", runner);
      assertNoSensitiveLeak(subject.subjectId, subject.sensitiveValues, runner);

      requireFact(
        subject.fixtures.some(
          (row) =>
            (row.input.purpose === "transactional" || row.input.purpose === "dunning") &&
            isValidE164Phone(row.input.toE164) &&
            row.input.idempotencyKey.trim().length > 0 &&
            row.expected.ok === true &&
            row.expectedEffects === 1,
        ),
        "sms_transactional_fixture",
        "Supply at least one accepted transactional or dunning SMS fixture with a valid E.164 recipient and non-empty idempotencyKey",
        runner,
      );
      requireFact(
        subject.fixtures.some(
          (row) =>
            !isValidE164Phone(row.input.toE164) &&
            row.expected.ok === false &&
            row.expected.reason === "invalid_recipient" &&
            row.expected.retryable === false &&
            row.expectedEffects === 0,
        ),
        "sms_invalid_recipient_fixture",
        "Supply an invalid E.164 recipient fixture refused with invalid_recipient at zero external effects",
        runner,
      );
      requireFact(
        subject.fixtures.some(
          (row) =>
            row.input.purpose === "marketing" &&
            row.input.consentVerified !== true &&
            row.expected.ok === false &&
            row.expected.reason === "missing_consent" &&
            row.expected.retryable === false &&
            row.expectedEffects === 0,
        ),
        "sms_missing_consent_fixture",
        "Supply a marketing SMS fixture without consentVerified: true refused with missing_consent at zero external effects",
        runner,
      );
      requireFact(
        subject.fixtures.some(
          (row) =>
            row.expected.ok === false &&
            row.expected.reason === "rate_limited" &&
            row.expected.retryable === true &&
            row.expectedEffects === 1,
        ),
        "sms_rate_limited_fixture",
        "Supply a retryable rate_limited SMS fixture",
        runner,
      );

      let certifiedProviderKind: string | null = null;
      let certifiedCapabilities: SmsTransportCapabilities | null = null;
      let verifiedIdempotencyForwarding = false;
      const cases: string[] = [];

      for (const [fixtureIndex, row] of subject.fixtures.entries()) {
        location = `subject ${subjectIndex + 1}, fixture ${fixtureIndex + 1}`;
        const created = await subject.create(row.input);
        rejectProxy(created, runner);
        const { adapter, readEffectCount, readForwardedIdempotencyKey } = created;
        rejectProxy(adapter, runner);
        rejectProxy(adapter.send, runner);
        validateSmsCapabilities(adapter.capabilities, runner);
        const before = count(readEffectCount, runner);

        requireFact(
          typeof adapter.providerKind === "string" && adapter.providerKind.trim().length > 0,
          "provider_kind",
          "Declare the SMS transport provider kind",
          runner,
        );
        if (certifiedProviderKind === null) {
          certifiedProviderKind = adapter.providerKind;
          certifiedCapabilities = adapter.capabilities;
        } else {
          requireFact(
            adapter.providerKind === certifiedProviderKind,
            "provider_kind_drift",
            "Keep a consistent providerKind across all SMS fixtures for the same subject",
            runner,
          );
          requireFact(
            same(adapter.capabilities, certifiedCapabilities),
            "capability_drift",
            "Keep consistent SMS capabilities across all fixtures for the same subject",
            runner,
          );
        }

        let result: SmsSendResult;
        try {
          result = await adapter.send(row.input);
        } catch (err) {
          assertNoSensitiveLeak(err, subject.sensitiveValues, runner);
          throw err;
        }
        assertNoSensitiveLeak(result, subject.sensitiveValues, runner);
        validateSmsResultShape(result, runner);

        if (!isValidE164Phone(row.input.toE164)) {
          requireFact(
            !result.ok && result.reason === "invalid_recipient" && result.retryable === false,
            "invalid_recipient_guard",
            "Refuse invalid E.164 phone numbers with reason invalid_recipient and retryable: false before I/O",
            runner,
          );
          effects(readEffectCount, before, 0, runner);
        }
        if (row.input.purpose === "marketing" && row.input.consentVerified !== true) {
          requireFact(
            !result.ok && result.reason === "missing_consent" && result.retryable === false,
            "missing_consent_guard",
            "Refuse marketing SMS without consentVerified: true with reason missing_consent and retryable: false before I/O",
            runner,
          );
          effects(readEffectCount, before, 0, runner);
        }

        requireFact(
          same(result, row.expected),
          "sms_fixture",
          "Match the expected SMS send result in the failing fixture",
          runner,
        );
        effects(readEffectCount, before, row.expectedEffects, runner);

        if (result.ok && adapter.capabilities.idempotencyKey && readForwardedIdempotencyKey) {
          const forwarded = readForwardedIdempotencyKey();
          requireFact(
            forwarded === row.input.idempotencyKey,
            "idempotency_key_forwarding",
            "Forward the caller's exact idempotencyKey to the underlying SMS provider transport",
            runner,
          );
          verifiedIdempotencyForwarding = true;
        }

        const label = result.ok
          ? `sms:${row.input.purpose}:${result.status}`
          : `sms:${row.input.purpose}:${result.reason}`;
        cases.push(label);
      }

      if (certifiedCapabilities!.idempotencyKey) {
        requireFact(
          verifiedIdempotencyForwarding,
          "idempotency_key_forwarding",
          "Prove idempotencyKey forwarding via readForwardedIdempotencyKey on an accepted SMS fixture when capabilities.idempotencyKey is true",
          runner,
        );
      }

      evidence.push({
        subjectId: subject.subjectId,
        kind: "sms",
        providerKind: certifiedProviderKind!,
        capabilities: certifiedCapabilities!,
        cases,
      });
    }
    return { subjects: evidence };
  } catch (error) {
    if (error instanceof ContractFailure) {
      error.message += ` Location: ${location}.`;
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("COMMUNICATIONS_CONFORMANCE:")) {
      throw new ContractFailure(`${error.message}. Location: ${location}.`);
    }
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:adapter_threw. Inspect the adapter privately for an exception or malformed result. Recheck with ${runner} using the corrected offline fixture. Location: ${location}.`,
    );
  }
}

export interface EcommerceEventsConformanceAdapter {
  readonly adapter: EcommerceEventsPort;
  readonly readEffectCount: () => number;
}

export interface EcommerceEventsConformanceFixture {
  readonly input: EcommerceEventExportRequest;
  readonly context?: Readonly<{ signal?: AbortSignal; deadlineMs?: number }>;
  readonly expected: EcommerceEventExportResult;
  /** Total external mutations performed by this one invocation. */
  readonly expectedEffects: number;
}

export interface EcommerceEventsConformanceSubject {
  readonly subjectId: string;
  /** Fresh offline adapter and counter for each fixture; never use live credentials. */
  readonly create: (
    input: EcommerceEventExportRequest,
  ) => EcommerceEventsConformanceAdapter | Promise<EcommerceEventsConformanceAdapter>;
  readonly fixtures: readonly EcommerceEventsConformanceFixture[];
  readonly sensitiveValues?: readonly string[];
}

export interface EcommerceEventsConformanceEvidence {
  readonly subjects: readonly {
    readonly subjectId: string;
    readonly kind: "ecommerce-events";
    readonly cases: readonly string[];
  }[];
}

function validateEcommerceEventResultShape(result: EcommerceEventExportResult, runner: string): void {
  rejectProxy(result, runner);
  requireFact(
    result !== null && typeof result === "object" && typeof result.kind === "string",
    "ecommerce_events_result",
    "Return a valid EcommerceEventExportResult union value",
    runner,
  );
  switch (result.kind) {
    case "accepted":
      return;
    case "refused":
      requireFact(
        typeof result.reason === "string" && result.reason.trim().length > 0,
        "ecommerce_events_result",
        "Return a non-empty refusal reason on refused ecommerce event exports",
        runner,
      );
      return;
    case "retryable":
      requireFact(
        ECOMMERCE_RETRYABLE_REASONS.has(result.reason) &&
          Number.isFinite(result.afterSeconds) &&
          result.afterSeconds > 0,
        "retry_delay",
        "Return a declared retryable reason and finite positive afterSeconds",
        runner,
      );
      return;
    case "unknown":
      requireFact(
        ECOMMERCE_UNKNOWN_REASONS.has(result.reason),
        "ecommerce_events_result",
        "Return a declared unknown reason for ambiguous ecommerce event exports",
        runner,
      );
      return;
    default:
      requireFact(false, "ecommerce_events_result", "Return a declared ecommerce event export result kind", runner);
  }
}

/**
 * Offline conformance proof for `EcommerceEventsPort` adapters.
 * Verifies accepted live event export, zero-I/O refusal semantics, and retryable
 * backpressure with finite positive retry delays.
 */
export async function runEcommerceEventsPortConformance(
  subjects: readonly EcommerceEventsConformanceSubject[],
): Promise<EcommerceEventsConformanceEvidence> {
  const runner = "runEcommerceEventsPortConformance";
  const evidence: EcommerceEventsConformanceEvidence["subjects"][number][] = [];
  let location = "subject selection";
  try {
    rejectProxy(subjects, runner);
    requireFact(
      subjects.length > 0,
      "subject_required",
      "Supply at least one offline ecommerce events adapter subject",
      runner,
    );
    for (const [subjectIndex, subject] of subjects.entries()) {
      location = `subject ${subjectIndex + 1}`;
      rejectProxy(subject, runner);
      requireFact(subject.subjectId.trim().length > 0, "subject_id", "Supply an opaque non-sensitive subject label", runner);
      assertNoSensitiveLeak(subject.subjectId, subject.sensitiveValues, runner);

      requireFact(
        subject.fixtures.some((row) => row.expected.kind === "accepted" && row.expectedEffects === 1),
        "ecommerce_events_accepted_fixture",
        "Supply at least one accepted ecommerce event export fixture with one external effect",
        runner,
      );
      requireFact(
        subject.fixtures.some((row) => row.expected.kind === "refused" && row.expectedEffects === 0),
        "ecommerce_events_refusal_fixture",
        "Supply at least one refused ecommerce event export fixture with zero external effects",
        runner,
      );
      requireFact(
        subject.fixtures.some(
          (row) =>
            row.expected.kind === "retryable" &&
            Number.isFinite(row.expected.afterSeconds) &&
            row.expected.afterSeconds > 0,
        ),
        "ecommerce_events_retryable_fixture",
        "Supply at least one retryable ecommerce event export fixture with a finite positive retry delay",
        runner,
      );

      const cases: string[] = [];
      for (const [fixtureIndex, row] of subject.fixtures.entries()) {
        location = `subject ${subjectIndex + 1}, fixture ${fixtureIndex + 1}`;
        const created = await subject.create(row.input);
        rejectProxy(created, runner);
        const { adapter, readEffectCount } = created;
        rejectProxy(adapter, runner);
        rejectProxy(adapter.exportEvent, runner);
        const before = count(readEffectCount, runner);

        let result: EcommerceEventExportResult;
        try {
          result = await adapter.exportEvent(row.input, row.context);
        } catch (err) {
          assertNoSensitiveLeak(err, subject.sensitiveValues, runner);
          throw err;
        }
        assertNoSensitiveLeak(result, subject.sensitiveValues, runner);
        validateEcommerceEventResultShape(result, runner);

        if (result.kind === "refused") {
          effects(readEffectCount, before, 0, runner);
        }
        requireFact(
          same(result, row.expected),
          "ecommerce_events_fixture",
          "Match the expected ecommerce event export result in the failing fixture",
          runner,
        );
        effects(readEffectCount, before, row.expectedEffects, runner);

        cases.push(`${row.input.event.sourceType}:${result.kind}`);
      }

      evidence.push({
        subjectId: subject.subjectId,
        kind: "ecommerce-events",
        cases,
      });
    }
    return { subjects: evidence };
  } catch (error) {
    if (error instanceof ContractFailure) {
      error.message += ` Location: ${location}.`;
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("COMMUNICATIONS_CONFORMANCE:")) {
      throw new ContractFailure(`${error.message}. Location: ${location}.`);
    }
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:adapter_threw. Inspect the adapter privately for an exception or malformed result. Recheck with ${runner} using the corrected offline fixture. Location: ${location}.`,
    );
  }
}

export interface ConsentPushConformanceAdapter {
  readonly adapter: ConsentPushPort;
  readonly readEffectCount: () => number;
}

export interface ConsentPushConformanceFixture {
  readonly input: ConsentPushRequest;
  readonly expected: ConsentPushResult;
  /** Total external mutations performed by this one invocation. */
  readonly expectedEffects: number;
  /** Reinvoke this exact mutation and prove no second external effect. */
  readonly replay?: boolean;
}

export interface ConsentPushConformanceSubject {
  readonly subjectId: string;
  /** Fresh offline adapter and counter for each fixture; never use live credentials. */
  readonly create: (
    input: ConsentPushRequest,
  ) => ConsentPushConformanceAdapter | Promise<ConsentPushConformanceAdapter>;
  readonly fixtures: readonly ConsentPushConformanceFixture[];
  readonly sensitiveValues?: readonly string[];
}

export interface ConsentPushConformanceEvidence {
  readonly subjects: readonly {
    readonly subjectId: string;
    readonly kind: "consent-push";
    readonly cases: readonly string[];
  }[];
}

function validateConsentPushResult(
  input: ConsentPushRequest,
  result: ConsentPushResult,
  runner: string,
): void {
  rejectProxy(result, runner);
  for (const key of ["binding", "operation", "subjectReference", "requestId", "generation"] as const) {
    requireFact(
      same(result[key], input[key]),
      "result_identity",
      "Echo the exact request binding, operation, subject, request ID and generation",
      runner,
    );
  }
  requireFact(
    CONSENT_PUSH_RESULT_KINDS.has(result.kind),
    "acceptance_not_completion",
    "Return accepted, acknowledged, refused, retryable, or unknown for consent.push; push never completes synchronously",
    runner,
  );
  if (result.kind === "accepted" || result.kind === "acknowledged") {
    requireFact(
      result.journal === "confirmed" || result.journal === "unknown",
      "journal",
      "Retain journal uncertainty separately from provider acceptance",
      runner,
    );
    requireFact(
      typeof result.reconcileRequired === "boolean",
      "reconcile_required",
      "Return a boolean reconcileRequired signal on admitted consent.push mutations",
      runner,
    );
    requireFact(
      result.receipt !== null &&
        typeof result.receipt === "object" &&
        result.receipt.operation === "consent.push",
      "receipt_required",
      "Return the original admitted consent.push receipt on accepted or acknowledged results",
      runner,
    );
    const sameMutation = (["binding", "operation", "subjectReference", "requestId", "audience", "payload"] as const).every(
      (key) => same(result.receipt.request[key], input[key]),
    );
    requireFact(sameMutation, "receipt_identity", "Retain the original admitted mutation in the receipt", runner);
  }
  if (result.kind === "refused") {
    requireFact(
      CONSENT_PUSH_REFUSAL_REASONS.has(result.reason),
      "refusal_reason",
      "Return a declared marketing-sync refusal reason",
      runner,
    );
  }
  if (result.kind === "retryable") {
    requireFact(
      Number.isFinite(result.afterSeconds) && result.afterSeconds > 0,
      "retry_delay",
      "Return a finite positive retry delay",
      runner,
    );
  }
}

/**
 * Offline conformance proof for `ConsentPushPort` adapters (email and SMS channels).
 * Verifies capability scope, grant/withdraw handling, zero-I/O refusals, receipt identity,
 * and idempotent mutation replay without duplicate external effects.
 */
export async function runConsentPushPortConformance(
  subjects: readonly ConsentPushConformanceSubject[],
): Promise<ConsentPushConformanceEvidence> {
  const runner = "runConsentPushPortConformance";
  const evidence: ConsentPushConformanceEvidence["subjects"][number][] = [];
  let location = "subject selection";
  try {
    rejectProxy(subjects, runner);
    requireFact(
      subjects.length > 0,
      "subject_required",
      "Supply at least one offline consent-push adapter subject",
      runner,
    );
    for (const [subjectIndex, subject] of subjects.entries()) {
      location = `subject ${subjectIndex + 1}`;
      rejectProxy(subject, runner);
      requireFact(subject.subjectId.trim().length > 0, "subject_id", "Supply an opaque non-sensitive subject label", runner);
      assertNoSensitiveLeak(subject.subjectId, subject.sensitiveValues, runner);

      requireFact(
        subject.fixtures.some((row) => row.input.payload.action === "grant") &&
          subject.fixtures.some((row) => row.input.payload.action === "withdraw"),
        "consent_push_fixtures",
        "Supply fixtures covering both grant and withdraw consent.push actions",
        runner,
      );
      requireFact(
        subject.fixtures.some((row) => row.expected.kind === "refused" && row.expectedEffects === 0),
        "refusal_fixture",
        "Supply a refused consent.push fixture with zero external effects",
        runner,
      );

      let certifiedCapabilities: ConsentPushPort["capabilities"] | null = null;
      const cases: string[] = [];

      for (const [fixtureIndex, row] of subject.fixtures.entries()) {
        location = `subject ${subjectIndex + 1}, fixture ${fixtureIndex + 1}`;
        const created = await subject.create(row.input);
        rejectProxy(created, runner);
        const { adapter, readEffectCount } = created;
        rejectProxy(adapter, runner);
        rejectProxy(adapter.capabilities, runner);
        rejectProxy(adapter.push, runner);
        const before = count(readEffectCount, runner);

        const pushCap = adapter.capabilities.operations["consent.push"];
        requireFact(
          pushCap !== undefined &&
            (pushCap.grantEffect === "audience" || pushCap.grantEffect === "account-wide"),
          "consent_push_capabilities",
          "Declare consent.push capability with grantEffect set to audience or account-wide",
          runner,
        );
        if (certifiedCapabilities === null) {
          certifiedCapabilities = adapter.capabilities;
        } else {
          requireFact(
            same(adapter.capabilities, certifiedCapabilities),
            "capability_drift",
            "Keep consistent consent.push capabilities across all fixtures for the same subject",
            runner,
          );
        }

        let result: ConsentPushResult;
        try {
          result = await adapter.push(row.input);
        } catch (err) {
          assertNoSensitiveLeak(err, subject.sensitiveValues, runner);
          throw err;
        }
        assertNoSensitiveLeak(result, subject.sensitiveValues, runner);
        validateConsentPushResult(row.input, result, runner);

        const bindingMatches = same(row.input.binding, adapter.capabilities.binding);
        const audienceMatches =
          row.input.audience.kind === "account-wide" || same(row.input.audience, adapter.capabilities.audience);
        requireFact(
          (bindingMatches && audienceMatches) || result.kind === "refused",
          "capability_scope",
          "Refuse consent.push requests outside the adapter's declared binding or audience before effects",
          runner,
        );
        if (row.input.payload.action === "grant" && row.input.audience.kind === "account-wide") {
          requireFact(
            result.kind === "refused",
            "account_wide_grant_forbidden",
            "Refuse account-wide grant requests before effects",
            runner,
          );
        }
        requireFact(
          pushCap.state === "supported" || result.kind === "refused",
          "declared_capability",
          "Refuse consent.push when capabilities.operations['consent.push'].state is not supported",
          runner,
        );
        requireFact(
          same(result, row.expected),
          "consent_push_fixture",
          "Match the expected consent.push result in the failing fixture",
          runner,
        );
        if (result.kind === "refused") {
          effects(readEffectCount, before, 0, runner);
        }
        effects(readEffectCount, before, row.expectedEffects, runner);

        if (row.replay) {
          requireFact(
            result.kind === "accepted" || result.kind === "acknowledged",
            "replay_fixture",
            "Replay an accepted or acknowledged consent.push mutation fixture",
            runner,
          );
          const replayBefore = count(readEffectCount, runner);
          let replay: ConsentPushResult;
          try {
            replay = await adapter.push(row.input);
          } catch (err) {
            assertNoSensitiveLeak(err, subject.sensitiveValues, runner);
            throw err;
          }
          rejectProxy(replay, runner);
          assertNoSensitiveLeak(replay, subject.sensitiveValues, runner);
          requireFact(
            same(replay, result),
            "replay_result",
            "Return the original receipt and result for the same consent.push request",
            runner,
          );
          effects(readEffectCount, replayBefore, 0, runner);
        }

        const channel = row.input.payload.channel ?? "email";
        cases.push(`consent.push:${channel}:${row.input.payload.action}:${result.kind}${row.replay ? ":replay" : ""}`);
      }

      if (certifiedCapabilities!.operations["consent.push"].state === "supported") {
        requireFact(
          subject.fixtures.some((row) => row.replay),
          "replay_required",
          "Supply a successful replay fixture when consent.push is supported",
          runner,
        );
      }

      evidence.push({
        subjectId: subject.subjectId,
        kind: "consent-push",
        cases,
      });
    }
    return { subjects: evidence };
  } catch (error) {
    if (error instanceof ContractFailure) {
      error.message += ` Location: ${location}.`;
      throw error;
    }
    if (error instanceof Error && error.message.startsWith("COMMUNICATIONS_CONFORMANCE:")) {
      throw new ContractFailure(`${error.message}. Location: ${location}.`);
    }
    throw new ContractFailure(
      `COMMUNICATIONS_CONFORMANCE:adapter_threw. Inspect the adapter privately for an exception or malformed result. Recheck with ${runner} using the corrected offline fixture. Location: ${location}.`,
    );
  }
}
