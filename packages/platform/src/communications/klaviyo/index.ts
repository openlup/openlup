import type { ConsentPushPort, ConsentPushRequest, ConsentPushResult, MarketingSyncProvider, ProfileProjection, SyncAudience, SyncBinding, SyncRequest, SyncResult } from "../contracts/marketingSync.js";
import type { MarketingAutomationClaim, MarketingAutomationObservation, MarketingAutomationProviderPort, MarketingAutomationScope } from "../contracts/marketingAutomation.js";
import type { NewsletterSyncProviderPort } from "../contracts/newsletter.js";
import type { EcommerceEvent, EcommerceEventExportRequest, EcommerceEventsPort } from "../contracts/ecommerceEvents.js";
import { createCircuitState } from "./circuitState.js";
import { buildEventCapabilities, createEventExporter } from "./eventExport.js";
import { createHttpTransport } from "./httpTransport.js";
import { createOperationRunner } from "./operations.js";
import { copy, equal, keyOf, positive, text, unknown, validAudience, validBinding, validRequest } from "./primitives.js";
import { REVISION, type AdapterResult } from "./types.js";

type Request = SyncRequest | ConsentPushRequest;
type Operation = Request["operation"];
type Subject = {
  binding: SyncBinding; subjectReference: string; generation: number; erased: boolean;
  id?: string; email: string; externalReference: string;
  ownedFields: readonly (keyof ProfileProjection["fields"])[]; ownedProperties: readonly string[];
};
type LocalEvidence = {
  binding: SyncBinding; subjectReference: string; audience: SyncAudience; purpose: string;
  action: "profile" | "grant" | "withdraw" | "erase"; current: boolean;
  projection?: ProfileProjection; caseReference?: string; authorityReference?: string; allPurposes?: boolean;
};
type Authorization = {
  binding: SyncBinding; subjectReference: string; audience: SyncAudience;
  operation: Operation; expiresAtMs: number;
};
type Verification = {
  binding: SyncBinding; audience: SyncAudience; evidenceReference: string; revision: string;
  operations: readonly Exclude<Operation, "erasure.read">[]; scopes: readonly string[];
  noTrigger: { profile: boolean; accountWideGrant: boolean; doi: boolean };
  safeCreate: boolean; safeListRemoval: boolean; suppressionSafeAtEffect: boolean;
  negativeSourcesComplete: boolean; listMappings: Readonly<Record<string, SyncAudience>>;
};
type Storage = {
  /** Shared plain mutable record for this account/environment, independent of CAS failure.
   * Start quarantined after host restart; only explicit host reconciliation clears it.
   * Every adapter namespace/instance uses the same record. Never reset it at construction. */
  availability: { account: string; environment: string; busy: boolean; quarantined: boolean };
  /** Shared across every adapter for the account. false proves no commit; throws may have committed. */
  get(key: string): Promise<string | null>;
  compareAndSwap(key: string, expected: string | null, value: string): Promise<boolean>;
};
type Configuration = {
  binding: SyncBinding; audience: SyncAudience;
  /** Synchronous current host registry lookup; never parses an opaque subject reference. */
  subjectMapper(subjectReference: string): Subject | undefined;
  resolveCredential(): { binding: SyncBinding; key: string } | undefined;
  authorizations: ReadonlyMap<string, Authorization>; localEvidence: ReadonlyMap<string, LocalEvidence>;
  storage: Storage; verification?: Verification;
  /** Private authenticated settlement facts from the host's existing reconciliation journal. */
  grantSettlements?: ReadonlyMap<string, { binding: SyncBinding; subjectReference: string; requestId: string;
    source: "provider-read"; evidenceReference: string; settledAtMs: number }>;
  fetch?: typeof fetch; now?: () => number;
  maxRequestBytes?: number; maxResponseBytes?: number; maxFeedbackItems?: number;
  timeoutMs?: number; rateIntervalMs?: number;
  events?: {
    /** Fixed start of this live programme; retain it on retry/restart. No historical importer. */
    liveSinceMs: number;
    /** Host checks its retained exact duty (including original currency-owner exponent/provenance)
     * and current local authority. Do not recalculate frozen money on retry; remote consent is insufficient. */
    authorize(request: EcommerceEventExportRequest): boolean;
    verification?: { binding: SyncBinding; revision: string; evidenceReference: string; scopes: readonly string[];
      sourceTypes: readonly EcommerceEvent["sourceType"][]; accountEffectsVerified: boolean; messageOwnershipVerified: boolean };
  };
  legacy?: { scope: MarketingAutomationScope; claims: ReadonlyMap<string, { claim: MarketingAutomationClaim; request: Request }> };
};

/** Opt-in Node adapter; owner TEST evidence is required before any bound operation is enabled. */
export function createKlaviyoMarketingAdapter(input: Configuration): MarketingSyncProvider & MarketingAutomationProviderPort & {
  readonly consentPush: ConsentPushPort; readonly newsletter: NewsletterSyncProviderPort;
  readonly events: EcommerceEventsPort & { readonly capabilities: { readonly binding: SyncBinding;
    readonly state: "supported" | "unsupported" | "verification_pending"; readonly sourceTypes: readonly EcommerceEvent["sourceType"][] } };
} {
  const binding = copy(input.binding), audience = copy(input.audience), now = input.now ?? Date.now;
  const maxRequestBytes = input.maxRequestBytes ?? 65536, maxResponseBytes = input.maxResponseBytes ?? 1048576;
  const maxFeedbackItems = input.maxFeedbackItems ?? 64, timeoutMs = input.timeoutMs ?? 10000, rateIntervalMs = input.rateIntervalMs ?? 100;
  if (!validBinding(binding) || !validAudience(audience) || ![maxRequestBytes, maxResponseBytes, maxFeedbackItems, timeoutMs, rateIntervalMs].every(positive)) throw new Error("Invalid adapter configuration");
  const verification = input.verification ? copy(input.verification) : undefined;
  const eventCapabilities = buildEventCapabilities(binding, input.events);
  if (verification && (!equal(verification.binding, binding) || !equal(verification.audience, audience) || verification.revision !== REVISION || !text(verification.evidenceReference))) throw new Error("Invalid verification binding");
  const operationScopes: Record<Exclude<Operation, "erasure.read">, string[]> = {
    "profile.sync": ["profiles:read", "profiles:write"], "consent.read": ["profiles:read"], "erasure.request": ["data-privacy:write"],
    "consent.push": ["profiles:read", "profiles:write", "subscriptions:write", "lists:write"],
  };
  const capability = (operation: Exclude<Operation, "erasure.read">) => verification?.operations.includes(operation) && operationScopes[operation].every(s => verification.scopes.includes(s))
    ? { state: "supported" as const, evidenceReference: verification.evidenceReference, maxRequestBytes, maxFeedbackItems }
    : { state: "verification_pending" as const };
  const capabilities: ConsentPushPort["capabilities"] = copy({ binding, audience, operations: {
    "profile.sync": capability("profile.sync"), "consent.read": capability("consent.read"),
    "erasure.request": audience.kind === "account-wide" ? capability("erasure.request") : { state: "unsupported" },
    "erasure.read": { state: "unsupported" }, "consent.push": { ...capability("consent.push"), grantEffect: "account-wide" },
  } });
  const circuit = createCircuitState(binding, input.storage);
  const http = createHttpTransport({ binding, input, circuit, maxRequestBytes, maxResponseBytes, timeoutMs, rateIntervalMs, now });
  const { current, authority, run } = createOperationRunner({ binding, audience, capabilities, verification, input, circuit, http, maxRequestBytes, maxFeedbackItems, now });
  const exportEvent = createEventExporter({ binding, eventCapabilities, input, circuit, maxRequestBytes, timeoutMs, rateIntervalMs, now });

  const scope = copy(input.legacy?.scope ?? { bindingId: binding.namespace, accountReference: binding.account, audienceReference: audience.kind === "audience" ? audience.reference : "account-wide" });
  function legacyRequest(claim: MarketingAutomationClaim): Request | undefined {
    const saved = input.legacy?.claims.get(claim.effectId);
    return saved && equal(saved.claim, claim) && equal(claim.scope, scope) && claim.subjectReference === saved.request.subjectReference && claim.generation === saved.request.generation &&
      claim.deadlineMs === saved.request.deadlineMs && claim.idempotencyKey === saved.request.requestId ? saved.request : undefined;
  }
  const observation = (claim: MarketingAutomationClaim, value: AdapterResult, remoteId?: string): MarketingAutomationObservation => {
    const base = { effectId: claim.effectId, generation: claim.generation, observedAtMs: now() };
    if (value.kind === "acknowledged" && value.journal === "confirmed" && remoteId) return { ...base, status: "accepted", remoteReference: remoteId };
    if (value.kind === "retryable") return { ...base, status: "throttled", retryAfterMs: value.afterSeconds * 1000 };
    if (value.kind === "refused") return { ...base, status: "refused", reason: value.reason === "deadline" ? "deadline" : ["binding", "provenance", "stale", "identity_conflict"].includes(value.reason) ? "scope" : ["unsupported", "verification_pending"].includes(value.reason) ? "unsupported" : "restricted" };
    return { ...base, status: "ambiguous", retryAfterMs: 1000 };
  };
  return {
    capabilities,
    events: { capabilities: eventCapabilities, exportEvent },
    profiles: { sync: r => run(r, "profile.sync") as Promise<SyncResult<"profile.sync">> },
    consent: { read: r => run(r, "consent.read") as Promise<SyncResult<"consent.read">> },
    erasure: { request: r => run(r, "erasure.request") as Promise<SyncResult<"erasure.request">>, read: r => run(r, "erasure.read") as Promise<SyncResult<"erasure.read">> },
    consentPush: { capabilities, push: r => run(r, "consent.push") as Promise<ConsentPushResult> },
    newsletter: {
      providerKind: "klaviyo",
      capabilities: { subscribe: false, unsubscribe: false, suppress: false, unsuppress: false, doubleOptIn: false, emailChange: false, listMembership: false, webhookIdempotency: false, retryAfter: false },
      async sync() { return { status: "skipped", reason: "unsupported" }; },
      async reconcile() { return { status: "skipped", reason: "unsupported" }; },
    },
    scope,
    async admit(claim) {
      try {
        const r = legacyRequest(claim);
        if (!r || !validRequest(r, maxRequestBytes) || !equal(r.binding, binding)) return "refused";
        const s = current(r);
        return typeof s === "string" || authority(r, s) || capabilities.operations[r.operation].state !== "supported" ? "refused" : "admitted";
      } catch { return "refused"; }
    },
    async apply(claim) {
      const r = legacyRequest(claim);
      if (!r) return { effectId: claim.effectId, generation: claim.generation, observedAtMs: now(), status: "refused", reason: "scope" };
      const value = await run(r, r.operation), saved = await circuit.load().catch(() => null);
      return observation(claim, value, saved?.ledger.entries[keyOf(r)]?.remoteId);
    },
    async observe(claim) {
      const r = legacyRequest(claim);
      if (!r) return { effectId: claim.effectId, generation: claim.generation, observedAtMs: now(), status: "refused", reason: "scope" };
      try {
        const saved = (await circuit.load()).ledger.entries[keyOf(r)];
        return saved?.result ? observation(claim, saved.result, saved.remoteId) : null;
      } catch { return observation(claim, unknown(r, "record_failed")); }
    },
  };
}
