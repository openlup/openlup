import { createHash } from "node:crypto";
import {
  assertNoCanaryLeak,
  rejectDeepProxy as rejectDeepProxyValue,
  rejectProxy as rejectProxyValue,
} from "../../_internal/conformanceGuards.js";
import {
  CONVERSION_EVENT_CONTRACT_VERSION,
  conversionEventBatchResultSchema,
  conversionEventCapabilitiesSchema,
  conversionEventResultSchema,
  projectConversionEventStaticCapabilities,
  type ConversionEventBatchResult,
  type ConversionEventCapabilities,
  type ConversionEventPayload,
  type ConversionEventPort,
  type ConversionEventResult,
} from "../index.js";

/** @experimental Offline conversion-event port conformance runner. */

export interface ConversionEventScenarioHarness {
  readonly adapter: ConversionEventPort;
  readonly sampleEvent: ConversionEventPayload;
  readIoCount(): number;
  readSentPayloads?(): readonly unknown[];
}

export interface ConversionEventAdapterTestSubject {
  readonly id: string;
  readonly createHarness: () => ConversionEventScenarioHarness;
  readonly sensitiveValues?: readonly string[];
}

export interface ConversionEventLedgerEntry {
  readonly scenario: string;
  readonly role: "happy" | "zero-io-consent" | "zero-io-refusal" | "idempotency" | "batch";
  readonly ioDelta: number;
}

export interface ConversionEventQualification {
  readonly subjectId: string;
  readonly providerKind: string;
  readonly capabilityDigest: string;
  readonly ledger: readonly ConversionEventLedgerEntry[];
}

export interface ConversionEventConformanceEvidence {
  readonly contractVersion: typeof CONVERSION_EVENT_CONTRACT_VERSION;
  readonly qualifications: readonly ConversionEventQualification[];
}

function fail(code: string, message: string, location: string): never {
  throw new Error(`CONVERSION_EVENT_CONFORMANCE:${code}. ${message} Location: ${location}`);
}

function rejectProxy(value: unknown, location: string): void {
  rejectProxyValue(value, () => fail("proxy_rejected", "Proxy subjects, adapters, harnesses, or results are forbidden.", location));
}

function rejectDeepProxy(value: unknown, location: string): void {
  rejectDeepProxyValue(value, () => fail("proxy_rejected", "Proxy subjects, adapters, harnesses, or results are forbidden.", location));
}

function assertNoLeak(payload: unknown, sensitive: readonly string[] | undefined, location: string): void {
  assertNoCanaryLeak(payload, sensitive, () => fail("secret_leak", "Sensitive canary or raw PII leaked into conversion event output or outbound payload.", location));
}

function snapCapabilities(
  adapter: ConversionEventPort,
  location: string,
): { readonly caps: ConversionEventCapabilities; readonly digest: string } {
  rejectProxy(adapter, location);
  rejectProxy(adapter.sendEvent, location);
  rejectDeepProxy(adapter.capabilities, location);
  const parsed = conversionEventCapabilitiesSchema.safeParse(adapter.capabilities);
  if (!parsed.success) {
    fail("invalid_capabilities", parsed.error.issues[0]?.message ?? "invalid capabilities", location);
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(projectConversionEventStaticCapabilities(parsed.data)))
    .digest("hex");
  return { caps: parsed.data, digest };
}

function readIo(harness: ConversionEventScenarioHarness, location: string): number {
  rejectProxy(harness.readIoCount, location);
  const count = harness.readIoCount();
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
    fail("invalid_io_count", "readIoCount() must return a non-negative safe integer.", location);
  }
  return count;
}

function collectRawPiiCanaries(
  payload: ConversionEventPayload,
  caps: ConversionEventCapabilities,
  extra: readonly string[] | undefined,
): readonly string[] {
  const out = new Set<string>(extra ?? []);
  const add = (value: string | undefined): void => {
    if (typeof value === "string" && value.trim().length >= 4) {
      out.add(value.trim());
    }
  };
  if (caps.requiresHashedIdentifiers && payload.user) {
    const { email, phone, firstName, lastName, postalCode } = payload.user;
    if (typeof email === "string") {
      add(email);
      add(email.trim().toLowerCase());
    }
    if (typeof phone === "string") {
      add(phone);
      add(phone.replace(/\D/gu, ""));
    }
    if (typeof firstName === "string") {
      add(firstName);
      add(firstName.trim().toLowerCase().replace(/\s+/gu, " "));
    }
    if (typeof lastName === "string") {
      add(lastName);
      add(lastName.trim().toLowerCase().replace(/\s+/gu, " "));
    }
    if (typeof postalCode === "string") {
      add(postalCode);
      add(postalCode.trim().toLowerCase().replace(/[\s-]+/gu, ""));
    }
  }
  return [...out];
}

async function invokeSendEvent(
  harness: ConversionEventScenarioHarness,
  payload: ConversionEventPayload,
  caps: ConversionEventCapabilities,
  digest: string,
  sensitive: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: ConversionEventResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  const snapped = snapCapabilities(harness.adapter, location);
  if (snapped.caps.providerKind !== caps.providerKind || snapped.digest !== digest) {
    fail("capability_drift", "Scenario harness capabilities differ from certified capabilities.", location);
  }
  const ioBefore = readIo(harness, location);
  let raw: unknown;
  try {
    raw = await harness.adapter.sendEvent(payload);
  } catch (err) {
    assertNoLeak(err, sensitive, location);
    fail("uncaught_throw", "sendEvent() must return a structured ConversionEventResult instead of throwing.", location);
  }
  rejectDeepProxy(raw, location);
  const canaries = collectRawPiiCanaries(payload, caps, sensitive);
  assertNoLeak(raw, canaries, location);
  if (harness.readSentPayloads) {
    rejectProxy(harness.readSentPayloads, location);
    const sent = harness.readSentPayloads();
    rejectDeepProxy(sent, location);
    assertNoLeak(sent, canaries, location);
  }
  const parsed = conversionEventResultSchema.safeParse(raw);
  if (!parsed.success) {
    fail("invalid_result_shape", parsed.error.issues[0]?.message ?? "invalid result shape", location);
  }
  if (parsed.data.providerKind !== caps.providerKind) {
    fail("provider_kind_mismatch", `Expected providerKind "${caps.providerKind}", received "${parsed.data.providerKind}".`, location);
  }
  const ioAfter = readIo(harness, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("invalid_io_count", "readIoCount() decreased during sendEvent().", location);
  }
  return { result: parsed.data, ioDelta };
}

async function invokeSendBatch(
  harness: ConversionEventScenarioHarness,
  payloads: readonly ConversionEventPayload[],
  caps: ConversionEventCapabilities,
  digest: string,
  sensitive: readonly string[] | undefined,
  location: string,
): Promise<{ readonly result: ConversionEventBatchResult; readonly ioDelta: number }> {
  rejectProxy(harness, location);
  const snapped = snapCapabilities(harness.adapter, location);
  if (snapped.caps.providerKind !== caps.providerKind || snapped.digest !== digest) {
    fail("capability_drift", "Scenario harness capabilities differ from certified capabilities.", location);
  }
  if (typeof harness.adapter.sendBatch !== "function") {
    fail("missing_send_batch", "Adapter declares supportsBatch: true without implementing sendBatch().", location);
  }
  rejectProxy(harness.adapter.sendBatch, location);
  const ioBefore = readIo(harness, location);
  let raw: unknown;
  try {
    raw = await harness.adapter.sendBatch(payloads);
  } catch (err) {
    assertNoLeak(err, sensitive, location);
    fail("uncaught_throw", "sendBatch() must return a structured ConversionEventBatchResult instead of throwing.", location);
  }
  rejectDeepProxy(raw, location);
  const canaries = payloads.flatMap((p) => collectRawPiiCanaries(p, caps, sensitive));
  assertNoLeak(raw, canaries, location);
  if (harness.readSentPayloads) {
    rejectProxy(harness.readSentPayloads, location);
    const sent = harness.readSentPayloads();
    rejectDeepProxy(sent, location);
    assertNoLeak(sent, canaries, location);
  }
  const parsed = conversionEventBatchResultSchema.safeParse(raw);
  if (!parsed.success) {
    fail("invalid_batch_result_shape", parsed.error.issues[0]?.message ?? "invalid batch result", location);
  }
  if (parsed.data.providerKind !== caps.providerKind) {
    fail("provider_kind_mismatch", `Expected providerKind "${caps.providerKind}", received "${parsed.data.providerKind}".`, location);
  }
  const ioAfter = readIo(harness, location);
  const ioDelta = ioAfter - ioBefore;
  if (ioDelta < 0) {
    fail("invalid_io_count", "readIoCount() decreased during sendBatch().", location);
  }
  return { result: parsed.data, ioDelta };
}

export async function runConversionEventPortConformance(
  subjects: readonly ConversionEventAdapterTestSubject[],
): Promise<ConversionEventConformanceEvidence> {
  rejectProxy(subjects, "subjects");
  if (!Array.isArray(subjects) || subjects.length === 0) {
    fail("empty_subjects", "Supply at least one ConversionEventAdapterTestSubject.", "subjects");
  }

  const qualifications: ConversionEventQualification[] = [];

  for (const subject of subjects) {
    rejectProxy(subject, `subject:${subject?.id ?? "unknown"}`);
    if (typeof subject.id !== "string" || subject.id.trim().length === 0) {
      fail("invalid_subject_id", "Provide a non-empty subject.id.", "subject");
    }
    assertNoLeak(subject.id, subject.sensitiveValues, `subject:${subject.id}`);
    const loc = (scenario: string) => `${subject.id}:${scenario}`;
    const ledger: ConversionEventLedgerEntry[] = [];

    // 1. Capability declaration + happy single-event send + eventId preservation
    rejectProxy(subject.createHarness, loc("harness"));
    const happyHarness = subject.createHarness();
    const { caps, digest } = snapCapabilities(happyHarness.adapter, loc("capabilities"));
    const baseEvent = happyHarness.sampleEvent;
    rejectDeepProxy(baseEvent, loc("sampleEvent"));
    const happyOut = await invokeSendEvent(
      happyHarness,
      baseEvent,
      caps,
      digest,
      subject.sensitiveValues,
      loc("happySend"),
    );
    if (
      happyOut.result.status !== "sent" ||
      happyOut.result.eventId !== baseEvent.eventId ||
      happyOut.ioDelta !== 1
    ) {
      fail(
        "happy_send_failed",
        `Expected status="sent" preserving eventId="${baseEvent.eventId}" with ioDelta=1, got status="${happyOut.result.status}", eventId="${happyOut.result.eventId}", ioDelta=${happyOut.ioDelta}.`,
        loc("happySend"),
      );
    }
    ledger.push({ scenario: "happySend", role: "happy", ioDelta: happyOut.ioDelta });

    // 2. Zero-I/O consent refusal when marketingAnalytics !== true
    const noConsentHarness = subject.createHarness();
    const noConsentEvent: ConversionEventPayload = {
      ...baseEvent,
      eventId: `${baseEvent.eventId}::no-consent`,
      consent: { marketingAnalytics: false, adUserData: false, adPersonalization: false },
    };
    const noConsentOut = await invokeSendEvent(
      noConsentHarness,
      noConsentEvent,
      caps,
      digest,
      subject.sensitiveValues,
      loc("consentDenied"),
    );
    if (
      noConsentOut.result.status !== "skipped_no_consent" ||
      noConsentOut.result.eventId !== noConsentEvent.eventId ||
      noConsentOut.ioDelta !== 0
    ) {
      fail(
        "consent_refusal_failed",
        `Expected zero-I/O status="skipped_no_consent" preserving eventId, got status="${noConsentOut.result.status}" (ioDelta=${noConsentOut.ioDelta}).`,
        loc("consentDenied"),
      );
    }
    ledger.push({ scenario: "consentDenied", role: "zero-io-consent", ioDelta: noConsentOut.ioDelta });

    // 3. Zero-I/O invalid payload refusals (blank eventId, negative valueMinor)
    const invalidProbes: readonly { readonly name: string; readonly payload: ConversionEventPayload }[] = [
      {
        name: "blank_event_id",
        payload: { ...baseEvent, eventId: "   " },
      },
      {
        name: "negative_value_minor",
        payload: { ...baseEvent, eventId: `${baseEvent.eventId}::negative-value`, valueMinor: -100 },
      },
    ];
    for (const probe of invalidProbes) {
      const h = subject.createHarness();
      const out = await invokeSendEvent(
        h,
        probe.payload,
        caps,
        digest,
        subject.sensitiveValues,
        loc(probe.name),
      );
      if (
        out.ioDelta !== 0 ||
        out.result.status !== "refused" ||
        out.result.reason !== "invalid_payload" ||
        out.result.retryable !== false
      ) {
        fail(
          "invalid_payload_refusal_failed",
          `Expected zero-I/O refused(invalid_payload, retryable=false) on ${probe.name}, got status="${out.result.status}" (ioDelta=${out.ioDelta}).`,
          loc(probe.name),
        );
      }
      ledger.push({ scenario: probe.name, role: "zero-io-refusal", ioDelta: out.ioDelta });
    }

    // 4. Idempotent replay safety with identical eventId
    const replayHarness = subject.createHarness();
    const replayEvent: ConversionEventPayload = {
      ...baseEvent,
      eventId: `${baseEvent.eventId}::replay`,
    };
    const firstReplay = await invokeSendEvent(
      replayHarness,
      replayEvent,
      caps,
      digest,
      subject.sensitiveValues,
      loc("idempotentReplay:first"),
    );
    if (firstReplay.result.status !== "sent" || firstReplay.ioDelta !== 1) {
      fail("replay_first_send_failed", "First send in idempotent replay probe must succeed with ioDelta=1.", loc("idempotentReplay:first"));
    }
    const secondReplay = await invokeSendEvent(
      replayHarness,
      replayEvent,
      caps,
      digest,
      subject.sensitiveValues,
      loc("idempotentReplay:second"),
    );
    if (secondReplay.result.eventId !== replayEvent.eventId) {
      fail("replay_event_id_mismatch", "Replayed event must preserve eventId.", loc("idempotentReplay:second"));
    }
    if (caps.supportsDeduplication) {
      if (secondReplay.result.status !== "deduplicated") {
        fail(
          "deduplication_failed",
          `Adapter declares supportsDeduplication: true, expected status="deduplicated" on replay, got "${secondReplay.result.status}".`,
          loc("idempotentReplay:second"),
        );
      }
    } else if (secondReplay.result.status !== "sent" && secondReplay.result.status !== "deduplicated") {
      fail(
        "replay_unexpected_status",
        `Expected "sent" or "deduplicated" on replay, got "${secondReplay.result.status}".`,
        loc("idempotentReplay:second"),
      );
    }
    ledger.push({ scenario: "idempotentReplay", role: "idempotency", ioDelta: secondReplay.ioDelta });

    // 5. Batch dispatch partial & all-denied outcome handling (when supportsBatch is true)
    if (caps.supportsBatch) {
      const mixedBatchHarness = subject.createHarness();
      const batchValid: ConversionEventPayload = {
        ...baseEvent,
        eventId: `${baseEvent.eventId}::batch-valid`,
      };
      const batchDenied: ConversionEventPayload = {
        ...baseEvent,
        eventId: `${baseEvent.eventId}::batch-denied`,
        consent: { marketingAnalytics: false },
      };
      const batchInvalid: ConversionEventPayload = {
        ...baseEvent,
        eventId: `${baseEvent.eventId}::batch-invalid`,
        valueMinor: -50,
      };
      const mixedOut = await invokeSendBatch(
        mixedBatchHarness,
        [batchValid, batchDenied, batchInvalid],
        caps,
        digest,
        subject.sensitiveValues,
        loc("batchMixed"),
      );
      if (
        mixedOut.result.results.length !== 3 ||
        mixedOut.result.results[0]?.status !== "sent" ||
        mixedOut.result.results[0]?.eventId !== batchValid.eventId ||
        mixedOut.result.results[1]?.status !== "skipped_no_consent" ||
        mixedOut.result.results[1]?.eventId !== batchDenied.eventId ||
        mixedOut.result.results[2]?.status !== "refused" ||
        mixedOut.result.results[2]?.reason !== "invalid_payload" ||
        mixedOut.result.results[2]?.eventId !== batchInvalid.eventId ||
        mixedOut.result.sentCount !== 1 ||
        mixedOut.result.skippedCount !== 1 ||
        mixedOut.result.refusedCount !== 1 ||
        mixedOut.result.deduplicatedCount !== 0 ||
        mixedOut.ioDelta !== 1
      ) {
        fail(
          "batch_mixed_failed",
          `Mixed batch failed partial outcome or I/O contract (sent=${mixedOut.result.sentCount}, skipped=${mixedOut.result.skippedCount}, refused=${mixedOut.result.refusedCount}, ioDelta=${mixedOut.ioDelta}).`,
          loc("batchMixed"),
        );
      }
      ledger.push({ scenario: "batchMixed", role: "batch", ioDelta: mixedOut.ioDelta });

      const allDeniedHarness = subject.createHarness();
      const allDeniedOut = await invokeSendBatch(
        allDeniedHarness,
        [batchDenied],
        caps,
        digest,
        subject.sensitiveValues,
        loc("batchAllDenied"),
      );
      if (
        allDeniedOut.ioDelta !== 0 ||
        allDeniedOut.result.results.length !== 1 ||
        allDeniedOut.result.results[0]?.status !== "skipped_no_consent" ||
        allDeniedOut.result.results[0]?.eventId !== batchDenied.eventId ||
        allDeniedOut.result.skippedCount !== 1 ||
        allDeniedOut.result.sentCount !== 0 ||
        allDeniedOut.result.deduplicatedCount !== 0 ||
        allDeniedOut.result.refusedCount !== 0
      ) {
        fail(
          "batch_all_denied_io",
          `All-denied batch must perform 0 I/O and report a single skipped_no_consent result (ioDelta=${allDeniedOut.ioDelta}).`,
          loc("batchAllDenied"),
        );
      }
      ledger.push({ scenario: "batchAllDenied", role: "zero-io-consent", ioDelta: allDeniedOut.ioDelta });
    }

    qualifications.push({
      subjectId: subject.id,
      providerKind: caps.providerKind,
      capabilityDigest: digest,
      ledger,
    });
  }

  return {
    contractVersion: CONVERSION_EVENT_CONTRACT_VERSION,
    qualifications,
  };
}
