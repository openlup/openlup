import type { SyncAudience, SyncRequest } from "../contracts/marketingSync.js";
import {
  MAX_RETRY_AFTER_SECONDS,
  type AdapterReason,
  type AdapterRequest,
  type AdapterResult,
  type Entry,
  type Ledger,
} from "./types.js";

export function parseRetryAfterSeconds(header: string | null, nowMs: number, maxSeconds = MAX_RETRY_AFTER_SECONDS): number {
  const trimmed = header?.trim();
  if (!trimmed) return 60;
  const parsed = /^\d+(?:\.\d+)?$/.test(trimmed) ? Number(trimmed) : (Date.parse(trimmed) - nowMs) / 1000;
  if (!Number.isFinite(parsed) || parsed < 0) return 60;
  const bounded = Math.min(maxSeconds, Math.max(1, Math.ceil(parsed)));
  return Number.isFinite(nowMs + bounded * 1000) ? bounded : 60;
}

export const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
export const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 512 && ![...value].some(c => c.charCodeAt(0) < 32);
export const id = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(value);
export const positive = (value: number) => Number.isSafeInteger(value) && value > 0;
export const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") return "{" + Object.keys(value).filter(k => (value as Record<string, unknown>)[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canonical((value as Record<string, unknown>)[k])).join(",") + "}";
  return JSON.stringify(value);
}

export const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);

export function freeze<T>(value: T): T {
  if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value;
}

export const copy = <T>(value: T): T => freeze(structuredClone(value));
export const exact = (value: unknown, keys: string[]) => Object.keys(object(value)).sort().join() === [...keys].sort().join();
export const validBinding = (b: unknown) => exact(b, ["account", "environment", "namespace", "mappingVersion"]) && Object.values(object(b)).every(text);
export const validAudience = (a: unknown) => object(a).kind === "account-wide" ? exact(a, ["kind"]) : object(a).kind === "audience" && exact(a, ["kind", "reference"]) && text(object(a).reference);
export const overlaps = (a: SyncAudience, b: SyncAudience) => a.kind === "account-wide" || b.kind === "account-wide" || equal(a, b);
export const keyOf = (r: AdapterRequest) => canonical([r.binding, r.operation, r.subjectReference, r.requestId]);
export const subjectKey = (r: AdapterRequest) => canonical([r.binding, r.subjectReference]);
export const semantic = (r: AdapterRequest) => canonical([r.audience, r.payload]);
const echo = (r: Pick<AdapterRequest, "binding" | "operation" | "subjectReference" | "requestId" | "generation">) => ({ binding: r.binding, operation: r.operation, subjectReference: r.subjectReference, requestId: r.requestId, generation: r.generation });

export function result(r: Pick<AdapterRequest, "binding" | "operation" | "subjectReference" | "requestId" | "generation">, value: object): AdapterResult {
  return copy({ ...value, ...echo(r) }) as AdapterResult;
}

export const refused = (r: AdapterRequest, reason: AdapterReason) => result(r, { kind: "refused", reason });
export const retry = (r: AdapterRequest, reason: "cooling" | "host" | "provider", afterSeconds = 1) => result(r, { kind: "retryable", reason, afterSeconds });
export const unknown = (r: AdapterRequest, reason: "dispatch_unresolved" | "acceptance_ambiguous" | "record_failed", receipt?: unknown) => result(r, { kind: "unknown", reason, ...(receipt ? { receipt } : {}) });

export function validRequest(r: AdapterRequest, max: number): boolean {
  if (!exact(r, ["binding", "audience", "subjectReference", "requestId", "generation", "deadlineMs", "authorizationReference", "operation", "payload"]) ||
    !validBinding(r.binding) || !validAudience(r.audience) || !text(r.subjectReference) || !text(r.requestId) || !text(r.authorizationReference) ||
    !Number.isSafeInteger(r.generation) || r.generation < 0 || !Number.isFinite(r.deadlineMs) || bytes(r) > max) return false;
  const p = r.payload;
  switch (r.operation) {
    case "profile.sync": {
      const v = p as SyncRequest<"profile.sync">["payload"];
      if (!exact(p, ["projection", "consentEvidenceReference"]) || !text(v.consentEvidenceReference) || !exact(v.projection, ["email", "externalReference", "fields", "properties"])) return false;
      const q = v.projection;
      return text(q.email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(q.email) && text(q.externalReference) && q.fields !== null && !Array.isArray(q.fields) && typeof q.fields === "object" &&
        Object.entries(q.fields).every(([k, value]) => ["givenName", "familyName", "locale"].includes(k) && text(value)) &&
        q.properties !== null && typeof q.properties === "object" && !Array.isArray(q.properties) && Object.entries(q.properties).every(([k, value]) => text(k) &&
          (typeof value === "string" && value.length <= 512 || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)));
    }
    case "consent.read": return exact(p, []);
    case "erasure.request": return exact(p, ["caseReference", "authorityReference"]) && Object.values(p).every(text);
    case "erasure.read": return exact(p, ["receipt"]) && object(object(p).receipt).operation === "erasure.request";
    case "consent.push": return exact(p, ["action", "consentEvidenceReference"]) && text(object(p).consentEvidenceReference) &&
      (r.payload.action === "grant" && r.audience.kind === "audience" || r.payload.action === "withdraw");
    default: return false;
  }
}

export function validEntry(entry: Entry): boolean {
  if (!validRequest(entry.request, Number.MAX_SAFE_INTEGER) || entry.semantic !== semantic(entry.request) ||
    !["admitted", "dispatched", "settled"].includes(entry.phase) || !equal(entry.target.binding, entry.request.binding) ||
    entry.target.subjectReference !== entry.request.subjectReference) return false;
  if (!entry.result) return entry.phase !== "settled";
  const value = entry.result;
  if (!equal(echo(value), echo(entry.request))) return false;
  const receipt = "receipt" in value ? value.receipt : undefined;
  if (receipt && (!["profile.sync", "erasure.request", "consent.push"].includes(entry.request.operation) || !equal(receipt.request, entry.request) || receipt.operation !== entry.request.operation)) return false;
  switch (value.kind) {
    case "refused": return ["invalid_request", "binding", "provenance", "stale", "deadline", "unsupported", "verification_pending", "restricted", "identity_conflict", "provider_refusal"].includes(value.reason);
    case "retryable": return ["cooling", "host", "provider"].includes(value.reason) && Number.isFinite(value.afterSeconds) && value.afterSeconds > 0;
    case "unknown": return ["dispatch_unresolved", "acceptance_ambiguous", "record_failed"].includes(value.reason);
    case "accepted": case "acknowledged": return !!receipt && ["profile.sync", "erasure.request", "consent.push"].includes(entry.request.operation) &&
      ["confirmed", "unknown"].includes(value.journal) && (entry.request.operation !== "consent.push" || "reconcileRequired" in value && typeof value.reconcileRequired === "boolean");
    case "completed": {
      if (value.operation !== "consent.read" || !["confirmed", "unknown"].includes(value.journal)) return false;
      const v = value.value;
      return equal(v.audience, entry.request.audience) && Number.isFinite(v.observedAtMs) && ["complete", "partial", "unsupported"].includes(v.coverage) &&
        ["subscribed", "unsubscribed", "pending", "never_subscribed", "unknown"].includes(v.remoteConsent) && Array.isArray(v.feedback) && v.feedback.every(f =>
          validAudience(f.audience) && text(f.sourceReference) && (f.occurredAtMs === null || Number.isFinite(f.occurredAtMs)) &&
          (["hard_bounce", "invalid_address"].includes(f.kind) ? f.outcome === "deny_delivery" : ["unsubscribe", "complaint", "manual_block"].includes(f.kind) && f.outcome === "deny_permission"));
    }
    default: return false;
  }
}

export function emptyLedger(): Ledger {
  return { version: 1, coolingUntil: 0, nextAt: 0, slot: false, quarantined: false, entries: {}, mappings: {}, tombstones: [], withdrawals: {} };
}

export function parseLedger(raw: string | null): Ledger {
  if (raw === null) return emptyLedger();
  const v = JSON.parse(raw) as Ledger;
  if (v.version !== 1 || !Number.isFinite(v.coolingUntil) || !Number.isFinite(v.nextAt) || typeof v.quarantined !== "boolean" ||
    !v.entries || Array.isArray(v.entries) || !v.mappings || !Array.isArray(v.tombstones) || !v.withdrawals || typeof v.slot !== "boolean" || !Object.values(v.entries).every(validEntry)) throw new Error("journal");
  return v;
}
