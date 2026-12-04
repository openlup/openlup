import type { SyncBinding } from "../contracts/marketingSync.js";
import type { CircuitState } from "./circuitState.js";
import { bytes, equal, overlaps, parseRetryAfterSeconds, refused, retry, subjectKey, text, unknown } from "./primitives.js";
import { ORIGIN, REVISION, type AdapterReason, type AdapterRequest, type AdapterResult, type Configuration } from "./types.js";

export type HttpTransportInput = {
  readonly binding: SyncBinding;
  readonly input: Configuration;
  readonly circuit: CircuitState;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly timeoutMs: number;
  readonly rateIntervalMs: number;
  readonly now: () => number;
};

export type HttpResponse = { status: number; body?: unknown; failure?: AdapterResult; slotHeld?: boolean };

export function createHttpTransport(config: HttpTransportInput) {
  const { binding, input, circuit, maxRequestBytes, maxResponseBytes, timeoutMs, rateIntervalMs, now } = config;
  const { availability, availabilityQuarantined, closeAccount, load, persist, releaseSlot, recordCooling } = circuit;

  return async function http(
    r: AdapterRequest,
    method: string,
    path: string,
    body: unknown,
    guard: () => AdapterReason | undefined,
  ): Promise<HttpResponse> {
    if (body !== undefined && bytes(body) > maxRequestBytes) return { status: 0, failure: refused(r, "invalid_request") };
    const mutation = method !== "GET";
    const ambiguous = () => mutation ? unknown(r, "acceptance_ambiguous", { operation: r.operation, request: r }) : retry(r, "provider");
    let loaded: Awaited<ReturnType<typeof load>>;
    try { loaded = await load(); } catch { closeAccount(); return { status: 0, failure: retry(r, "host") }; }
    let { raw, ledger } = loaded;
    // Pace the remaining HTTP steps of this operation without retrying a mutation.
    // Provider cooldown and occupied/quarantined slots still return immediately.
    const delay = ledger.nextAt - now();
    if (!availabilityQuarantined(r) && !ledger.quarantined && !ledger.slot && ledger.coolingUntil <= now() && delay > 0 && delay < Math.min(timeoutMs, r.deadlineMs - now())) {
      await new Promise<void>(resolve => setTimeout(resolve, delay));
      try { ({ raw, ledger } = await load()); } catch { closeAccount(); return { status: 0, failure: retry(r, "host") }; }
    }
    if ((availabilityQuarantined(r) || ledger.quarantined || ledger.slot) || ledger.coolingUntil > now() || ledger.nextAt > now()) {
      return { status: 0, failure: retry(r, "cooling", Math.max(1, Math.ceil((Math.max(ledger.coolingUntil, ledger.nextAt) - now()) / 1000))) };
    }
    if (mutation && (r.operation === "profile.sync" || r.operation === "consent.push" && r.payload.action === "grant") && ledger.tombstones.includes(subjectKey(r))) {
      return { status: 0, failure: refused(r, "restricted") };
    }
    if (mutation && r.operation === "consent.push" && r.payload.action === "grant" && Object.values(ledger.withdrawals).some(w => w.owner === subjectKey(r) && !w.resolved && overlaps(w.audience, r.audience))) {
      return { status: 0, failure: refused(r, "restricted") };
    }
    const before = guard();
    if (before) return { status: 0, failure: refused(r, before) };
    ledger.nextAt = now() + rateIntervalMs;
    ledger.slot = true;
    const saved = await persist(raw, ledger);
    if (saved !== "saved") return { status: 0, failure: saved === "conflict" ? retry(r, "host") : unknown(r, "dispatch_unresolved") };

    async function transfer(): Promise<{ status: number; body?: unknown; failure?: AdapterResult }> {
      const controller = new AbortController();
      const remaining = Math.min(timeoutMs, r.deadlineMs - now());
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const abort = new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error("deadline")); }, remaining); });
      try {
        if (remaining <= 0) return { status: 0, failure: refused(r, "deadline") };
        const recheck = guard();
        if (recheck) return { status: 0, failure: refused(r, recheck) };
        if (availabilityQuarantined(r) || !availability.busy) return { status: 0, failure: retry(r, "cooling") };
        let credential: ReturnType<Configuration["resolveCredential"]>;
        try { credential = input.resolveCredential(); } catch { return { status: 0, failure: retry(r, "host") }; }
        if (!credential || !equal(credential.binding, binding) || !text(credential.key) || /\s/.test(credential.key)) return { status: 0, failure: refused(r, "binding") };
        const response = await Promise.race([(input.fetch ?? fetch)(ORIGIN + path, {
          method,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: controller.signal,
          redirect: "manual",
          headers: {
            Authorization: `Klaviyo-API-Key ${credential.key}`,
            revision: REVISION,
            Accept: "application/vnd.api+json",
            ...(body === undefined ? {} : { "Content-Type": "application/vnd.api+json" }),
          },
        }), abort]);
        if (response.status === 429) {
          const afterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"), now());
          recordCooling(now() + afterSeconds * 1000);
          try {
            const next = await load();
            next.ledger.coolingUntil = Math.max(next.ledger.coolingUntil, now() + afterSeconds * 1000);
            if (await persist(next.raw, next.ledger) !== "saved") closeAccount();
          } catch { closeAccount(); }
          await response.body?.cancel().catch(() => {});
          return { status: 429, failure: retry(r, "cooling", afterSeconds) };
        }
        if (response.status >= 400 && response.status < 500) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 404 && !mutation) return { status: 404 };
          return { status: response.status, failure: refused(r, response.status === 409 ? "identity_conflict" : "provider_refusal") };
        }
        if (response.status >= 300) { await response.body?.cancel().catch(() => {}); return { status: response.status, failure: ambiguous() }; }
        if (response.status === 202 || response.status === 204) { await response.body?.cancel().catch(() => {}); return { status: response.status }; }
        if (!/^application\/(?:vnd\.api\+json|json)(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
          await response.body?.cancel().catch(() => {});
          return { status: response.status, failure: ambiguous() };
        }
        const reader = response.body?.getReader();
        if (!reader) return { status: response.status, failure: ambiguous() };
        const chunks: Uint8Array[] = [];
        let size = 0;
        for (;;) {
          const chunk = await Promise.race([reader.read(), abort]);
          if (chunk.done) break;
          size += chunk.value.byteLength;
          if (size > maxResponseBytes) { await reader.cancel(); return { status: response.status, failure: ambiguous() }; }
          chunks.push(chunk.value);
        }
        const combined = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { combined.set(chunk, offset); offset += chunk.byteLength; }
        return { status: response.status, body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(combined)) };
      } catch { return { status: 0, failure: ambiguous() }; }
      finally {
        clearTimeout(timeout);
        if (r.operation !== "consent.read") await releaseSlot(r);
      }
    }

    const answer = await transfer();
    return { ...answer, ...(r.operation === "consent.read" ? { slotHeld: true } : {}) };
  };
}

export type HttpTransport = ReturnType<typeof createHttpTransport>;
