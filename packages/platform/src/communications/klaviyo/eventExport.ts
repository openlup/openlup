import type { EcommerceEventExportRequest, EcommerceEventExportResult, EcommerceEventsPort } from "../contracts/ecommerceEvents.js";
import type { SyncBinding } from "../contracts/marketingSync.js";
import { ecommerceEventExportRequestSchema } from "../ecommerceEvents.js";
import type { CircuitState } from "./circuitState.js";
import { eventBody, eventMappingVersion, eventMetrics } from "./events.js";
import { bytes, canonical, copy, equal, id, parseRetryAfterSeconds, text } from "./primitives.js";
import { ORIGIN, REVISION, type Configuration, type EventCapabilities, type Subject } from "./types.js";

export function buildEventCapabilities(binding: SyncBinding, events: Configuration["events"]): EventCapabilities {
  const eventsVerification = events?.verification ? copy(events.verification) : undefined;
  const eventsReady = !!events && Number.isFinite(events.liveSinceMs) && events.liveSinceMs >= 0 &&
    !!eventsVerification && equal(eventsVerification.binding, binding) && eventsVerification.revision === REVISION &&
    text(eventsVerification.evidenceReference) && eventsVerification.scopes.includes("events:write") &&
    eventsVerification.accountEffectsVerified && eventsVerification.messageOwnershipVerified && eventsVerification.sourceTypes.length > 0 &&
    eventsVerification.sourceTypes.every(type => Object.hasOwn(eventMetrics, type));
  return copy({
    binding,
    state: binding.mappingVersion !== eventMappingVersion ? "unsupported" as const
      : eventsReady ? "supported" as const : "verification_pending" as const,
    sourceTypes: eventsReady ? eventsVerification!.sourceTypes : [],
  });
}

export type EventExporterInput = {
  readonly binding: SyncBinding;
  readonly eventCapabilities: EventCapabilities;
  readonly input: Configuration;
  readonly circuit: CircuitState;
  readonly maxRequestBytes: number;
  readonly timeoutMs: number;
  readonly rateIntervalMs: number;
  readonly now: () => number;
};

export function createEventExporter(config: EventExporterInput) {
  const { binding, eventCapabilities, input, circuit, maxRequestBytes, timeoutMs, rateIntervalMs, now } = config;
  const { availability, isQuarantined, closeAccount, load, persist, releaseSlot, recordCooling } = circuit;

  return async function exportEvent(
    original: EcommerceEventExportRequest,
    context?: Parameters<EcommerceEventsPort["exportEvent"]>[1],
  ): Promise<EcommerceEventExportResult> {
    const deny = (reason: string): EcommerceEventExportResult => ({ kind: "refused", reason });
    const cooling = (until = now()): EcommerceEventExportResult => ({ kind: "retryable", reason: "cooling", afterSeconds: Math.max(1, Math.ceil((until - now()) / 1000)) });
    let request: EcommerceEventExportRequest;
    try {
      const snapshot = copy(original);
      if (bytes(snapshot) > maxRequestBytes || !ecommerceEventExportRequestSchema.safeParse(snapshot).success || !id(snapshot.profileId)) return deny("invalid_request");
      request = snapshot;
    } catch { return deny("invalid_request"); }
    if (!equal(request.binding, binding)) return deny("binding");
    if (eventCapabilities.state !== "supported") return deny(eventCapabilities.state);
    if (!eventCapabilities.sourceTypes.includes(request.event.sourceType)) return deny("unsupported");
    if (request.classification !== "live" || Date.parse(request.event.occurredAt) < input.events!.liveSinceMs) return deny("historical");
    if (Date.parse(request.event.occurredAt) > now()) return deny("future");
    if (request.event.sourceType === "checkout.recovery_qualified" && Date.parse(request.event.data.expiresAt) <= now()) return deny("stale");
    const deadlineMs = context?.deadlineMs ?? now() + timeoutMs;
    if (!Number.isFinite(deadlineMs) || deadlineMs <= now() || context?.signal?.aborted) return deny("deadline");
    let target: Subject | undefined;
    try { const initial = input.subjectMapper(request.subjectReference); target = initial ? copy(initial) : undefined; }
    catch { return { kind: "retryable", reason: "host", afterSeconds: 1 }; }
    const guard = (): string | undefined => {
      if (context?.signal?.aborted || deadlineMs <= now()) return "deadline";
      if (request.event.sourceType === "checkout.recovery_qualified" && Date.parse(request.event.data.expiresAt) <= now()) return "stale";
      let currentSubject: Subject | undefined;
      try { currentSubject = input.subjectMapper(request.subjectReference); } catch { return "host"; }
      if (!currentSubject || !target || !equal(currentSubject.binding, binding) || currentSubject.subjectReference !== request.subjectReference || currentSubject.id !== request.profileId) return "identity_conflict";
      if (currentSubject.generation !== request.generation) return "stale";
      if (currentSubject.erased) return "restricted";
      if (!equal(currentSubject, target)) return "provenance";
      try { if (input.events!.authorize(request) !== true) return "restricted"; } catch { return "restricted"; }
    };
    const guardedFailure = (reason: string): EcommerceEventExportResult => reason === "host" ? { kind: "retryable", reason: "host", afterSeconds: 1 } : deny(reason);
    const before = guard();
    if (before) return guardedFailure(before);
    const body = eventBody(request);
    if (!body) return deny("amount_unrepresentable");
    if (bytes(body) > maxRequestBytes) return deny("invalid_request");
    if (availability.busy) return cooling();
    availability.busy = true;
    let slotHeld = false;
    try {
      const loaded = await load(), ledger = loaded.ledger;
      if (isQuarantined() || ledger.quarantined || ledger.slot || ledger.nextAt > now() || ledger.coolingUntil > now()) return cooling(Math.max(ledger.nextAt, ledger.coolingUntil));
      const owner = canonical([binding, request.subjectReference]);
      if (ledger.tombstones.includes(owner) || Object.values(ledger.withdrawals).some(value => value.owner === owner && !value.resolved)) return deny("restricted");
      const changed = guard();
      if (changed) return guardedFailure(changed);
      ledger.nextAt = now() + rateIntervalMs;
      ledger.slot = true;
      const reserved = await persist(loaded.raw, ledger);
      if (reserved !== "saved") return reserved === "conflict" ? { kind: "retryable", reason: "host", afterSeconds: 1 } : { kind: "unknown", reason: "dispatch_unresolved" };
      slotHeld = true;
      let credential: ReturnType<Configuration["resolveCredential"]>;
      try { credential = input.resolveCredential(); } catch { return { kind: "retryable", reason: "host", afterSeconds: 1 }; }
      if (!credential || !equal(credential.binding, binding) || !text(credential.key) || /\s/.test(credential.key)) return deny("binding");
      const final = guard();
      if (final) return guardedFailure(final);
      if (isQuarantined() || !availability.busy) return cooling();
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined, abortListener: (() => void) | undefined;
      const aborted = new Promise<never>((_resolve, reject) => {
        const abort = () => { controller.abort(); reject(new Error("event_deadline")); };
        timer = setTimeout(abort, Math.min(timeoutMs, deadlineMs - now()));
        abortListener = abort;
        context?.signal?.addEventListener("abort", abort, { once: true });
      });
      try {
        const response = await Promise.race([(input.fetch ?? fetch)(ORIGIN + "/api/events", {
          method: "POST",
          body: JSON.stringify(body),
          signal: controller.signal,
          redirect: "manual",
          headers: {
            Authorization: `Klaviyo-API-Key ${credential.key}`,
            revision: REVISION,
            Accept: "application/vnd.api+json",
            "Content-Type": "application/vnd.api+json",
          },
        }), aborted]);
        // No response body is required: cancel without parsing/logging customer bytes.
        // Even malformed 202 bodies mean acceptance only, never ingestion or delivery.
        void response.body?.cancel().catch(() => {});
        if (response.status === 202) return { kind: "accepted" };
        if (response.status === 429) {
          const afterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"), now());
          recordCooling(now() + afterSeconds * 1000);
          try {
            const next = await load();
            next.ledger.coolingUntil = Math.max(next.ledger.coolingUntil, now() + afterSeconds * 1000);
            if (await persist(next.raw, next.ledger) !== "saved") closeAccount();
          } catch { closeAccount(); }
          return { kind: "retryable", reason: "cooling", afterSeconds };
        }
        if (response.status >= 400 && response.status < 500) return deny(response.status === 409 ? "identity_conflict" : "provider_refusal");
        return { kind: "unknown", reason: "acceptance_ambiguous" };
      } catch { return { kind: "unknown", reason: "acceptance_ambiguous" }; }
      finally { clearTimeout(timer); if (abortListener) context?.signal?.removeEventListener("abort", abortListener); }
    } catch { closeAccount(); return { kind: "unknown", reason: "record_failed" }; }
    finally {
      // Event uncertainty stays in its separate duty, never consent entries/outcome
      // quarantine. A genuine shared slot/storage failure still closes admission.
      if (slotHeld) await releaseSlot();
      availability.busy = false;
    }
  };
}
