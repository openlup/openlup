import type { ConsentPushPort, ProfileProjection, SyncAudience, SyncBinding } from "../contracts/marketingSync.js";
import type { CircuitState } from "./circuitState.js";
import { consentCommand } from "./consentPush.js";
import type { HttpTransport } from "./httpTransport.js";
import {
  canonical,
  copy,
  equal,
  id,
  keyOf,
  object,
  overlaps,
  refused,
  result,
  retry,
  semantic,
  subjectKey,
  text,
  unknown,
  validRequest,
} from "./primitives.js";
import { consentValue, profileAttributes, profileData } from "./profiles.js";
import type {
  AdapterOperation,
  AdapterReason,
  AdapterRequest,
  AdapterResult,
  Configuration,
  Ledger,
  Subject,
  Verification,
} from "./types.js";

export type OperationRunnerInput = {
  readonly binding: SyncBinding;
  readonly audience: SyncAudience;
  readonly capabilities: ConsentPushPort["capabilities"];
  readonly verification: Verification | undefined;
  readonly input: Configuration;
  readonly circuit: CircuitState;
  readonly http: HttpTransport;
  readonly maxRequestBytes: number;
  readonly maxFeedbackItems: number;
  readonly now: () => number;
};

export function createOperationRunner(config: OperationRunnerInput) {
  const { binding, audience, capabilities, verification, input, circuit, http, maxRequestBytes, maxFeedbackItems, now } = config;
  const { availability, isQuarantined, availabilityQuarantined, closeAccount, load, quarantineAccount, persist, releaseSlot, getQuarantineCause } = circuit;

  function current(r: AdapterRequest, snapshot?: Subject): Subject | AdapterReason {
    const s = input.subjectMapper(r.subjectReference);
    if (!s || s.subjectReference !== r.subjectReference || !equal(s.binding, binding)) return "identity_conflict";
    if (s.generation !== r.generation) return "stale";
    if (r.deadlineMs <= now()) return "deadline";
    if (s.erased && (r.operation === "profile.sync" || r.operation === "consent.push" && r.payload.action === "grant")) return "restricted";
    if (snapshot && !equal(s, snapshot)) return "provenance";
    return copy(s);
  }

  function authority(r: AdapterRequest, target: Subject): AdapterReason | undefined {
    const auth = input.authorizations.get(r.authorizationReference);
    if (!auth || !equal(auth.binding, binding) || auth.subjectReference !== r.subjectReference || !equal(auth.audience, r.audience) || auth.operation !== r.operation) return "provenance";
    if (auth.expiresAtMs <= now()) return "deadline";
    if (r.operation === "consent.read" || r.operation === "erasure.read") return;
    const ref = r.operation === "erasure.request" ? r.payload.authorityReference : r.payload.consentEvidenceReference;
    const local = input.localEvidence.get(ref);
    if (!local || !equal(local.binding, binding) || local.subjectReference !== r.subjectReference || !equal(local.audience, r.audience) || !text(local.purpose)) return "provenance";
    const action = r.operation === "profile.sync" ? "profile" : r.operation === "erasure.request" ? "erase" : r.payload.action;
    if (!local.current || local.action !== action) return "restricted";
    if (r.operation === "profile.sync") {
      if (!equal(local.projection, r.payload.projection)) return "provenance";
      if (r.payload.projection.email !== target.email || r.payload.projection.externalReference !== target.externalReference ||
        Object.keys(r.payload.projection.fields).some(k => !target.ownedFields.includes(k as keyof ProfileProjection["fields"])) ||
        Object.keys(r.payload.projection.properties).some(k => !target.ownedProperties.includes(k))) return "identity_conflict";
      if (!verification?.noTrigger.profile) return "restricted";
    }
    if (r.operation === "erasure.request" && (local.caseReference !== r.payload.caseReference || local.authorityReference !== r.payload.authorityReference)) return "provenance";
    if (r.operation === "consent.push") {
      if (r.payload.action === "withdraw" && r.audience.kind === "account-wide" && !local.allPurposes) return "restricted";
      if (r.payload.action === "grant" && (!verification?.noTrigger.accountWideGrant || !verification.noTrigger.doi || !verification.suppressionSafeAtEffect)) return "restricted";
      if (r.payload.action === "withdraw" && r.audience.kind === "audience" && !verification?.safeListRemoval) return "restricted";
    }
  }

  async function execute(original: AdapterRequest, ownsAvailability: boolean): Promise<AdapterResult> {
    // Snapshot validation precedes every await, credential lookup and provider call.
    let r: AdapterRequest;
    try { r = copy(original); if (!validRequest(r, maxRequestBytes)) return refused(r, "invalid_request"); }
    catch { return refused(original, "invalid_request"); }
    if (!equal(r.binding, binding)) return refused(r, "binding");
    const initial = current(r);
    if (typeof initial === "string") return refused(r, initial);
    const key = keyOf(r), owner = subjectKey(r);
    let loaded: Awaited<ReturnType<typeof load>>;
    try { loaded = await load(); } catch (error) { closeAccount(); return error instanceof Error && error.message === "journal" ? unknown(r, "record_failed") : retry(r, "host"); }
    let { raw, ledger } = loaded;
    // Receipt provenance precedes capability refusal, including deserialized receipts.
    if (r.operation === "erasure.read") {
      const receipt = r.payload.receipt;
      if (!receipt?.request || !validRequest(receipt.request, maxRequestBytes)) return refused(r, "provenance");
      const prior = ledger.entries[keyOf(receipt.request)];
      if (receipt.operation !== "erasure.request" || !prior || !equal(prior.request, receipt.request) || prior.request.operation !== "erasure.request" ||
        !equal(prior.request.binding, r.binding) || prior.request.subjectReference !== r.subjectReference || !equal(prior.request.audience, r.audience) ||
        !prior.result || !("receipt" in prior.result) || !equal(prior.result.receipt, receipt)) return refused(r, "provenance");
    }
    const latest = current(r, initial);
    if (typeof latest === "string") return refused(r, latest);
    if (ledger.entries[key] && ledger.entries[key].semantic !== semantic(r)) return refused(r, "invalid_request");
    if (r.operation !== "consent.push" && !equal(r.audience, audience) || r.operation === "consent.push" && r.audience.kind === "audience" && !equal(r.audience, audience)) return refused(r, "unsupported");
    const cap = capabilities.operations[r.operation];
    if (cap.state !== "supported") return refused(r, cap.state);
    const previous = ledger.entries[key];
    if (previous) {
      if (previous.semantic !== semantic(r)) return refused(r, "invalid_request");
      if (!equal(previous.request.binding, r.binding) || previous.request.subjectReference !== r.subjectReference || previous.request.operation !== r.operation) { closeAccount(); return unknown(r, "record_failed"); }
      if (previous.result) {
        const value = { ...previous.result };
        if (r.operation === "consent.push" && (value.kind === "accepted" || value.kind === "acknowledged") && "reconcileRequired" in value) {
          value.reconcileRequired ||= Object.values(ledger.withdrawals).some(w => !w.resolved && w.owner === owner && overlaps(w.audience, r.audience) && ledger.entries[key]?.request.subjectReference === r.subjectReference);
        }
        return result(r, value);
      }
      return previous.phase === "admitted" ? result(r, { kind: "accepted", receipt: { operation: r.operation, request: previous.request }, journal: "confirmed", ...(r.operation === "consent.push" ? { reconcileRequired: true } : {}) }) : unknown(r, "dispatch_unresolved");
    }
    if (r.operation === "consent.push" && r.payload.action === "grant" && Object.values(ledger.withdrawals).some(w => !w.resolved && w.owner === owner && overlaps(w.audience, r.audience))) return refused(r, "restricted");
    // Withdrawals omit only this subject's unresolved-grant fence.
    const pending = Object.values(ledger.entries).filter(e => subjectKey(e.request) === owner && e.phase !== "settled");
    const withdrawing = r.operation === "consent.push" && r.payload.action === "withdraw";
    if (r.operation !== "consent.read" && pending.some(e => !withdrawing || e.request.operation !== "consent.push" || e.request.payload.action !== "grant")) return unknown(r, "dispatch_unresolved");
    if ((availabilityQuarantined(r) || ledger.quarantined || ledger.slot) || ledger.coolingUntil > now()) return retry(r, "cooling", Math.max(1, Math.ceil((ledger.coolingUntil - now()) / 1000)));
    const proof = authority(r, latest);
    if (proof) return refused(r, proof);
    if (!ownsAvailability) return retry(r, "cooling");
    if (ledger.tombstones.includes(owner) && (r.operation === "profile.sync" || r.operation === "consent.push" && r.payload.action === "grant")) return refused(r, "restricted");
    const localRef = r.operation === "profile.sync" || r.operation === "consent.push" ? r.payload.consentEvidenceReference : r.operation === "erasure.request" ? r.payload.authorityReference : undefined;
    const localSnapshot = localRef ? copy(input.localEvidence.get(localRef)) : undefined;
    const authSnapshot = copy(input.authorizations.get(r.authorizationReference));
    const guard = (): AdapterReason | undefined => {
      const s = current(r, initial);
      if (typeof s === "string") return s;
      if (!equal(authSnapshot, input.authorizations.get(r.authorizationReference)) || localRef && !equal(localSnapshot, input.localEvidence.get(localRef))) return "provenance";
      return authority(r, s);
    };
    const listId = r.audience.kind === "audience" ? Object.entries(verification!.listMappings).filter(([, scope]) => equal(scope, r.audience)).map(([k]) => k) : [];
    let target = copy({ ...latest, ...(ledger.mappings[owner] ? { id: ledger.mappings[owner] } : {}) });
    if (target.id && !id(target.id) || target.id && latest.id && target.id !== latest.id) return refused(r, "identity_conflict");
    const readProfile = async (selected: Subject) => http(r, "GET", `/api/profiles/${selected.id}?additional-fields[profile]=subscriptions`, undefined, guard);
    if (!target.id) {
      if (r.operation !== "profile.sync") return refused(r, "identity_conflict");
      const query = new URLSearchParams({ filter: `and(equals(email,${JSON.stringify(target.email)}),equals(external_id,${JSON.stringify(target.externalReference)}))`, "page[size]": "2" });
      const lookup = await http(r, "GET", "/api/profiles?" + query, undefined, guard);
      if (lookup.failure) return lookup.failure;
      const root = object(lookup.body), data = root.data;
      if (lookup.status !== 200 || !Array.isArray(data) || data.length > 1 || object(root.links).next !== null) return refused(r, "identity_conflict");
      if (data.length === 1) {
        const found = profileData({ data: data[0] }, target);
        if (!found) return refused(r, "identity_conflict");
        target = copy({ ...target, id: found });
      } else if (!verification!.safeCreate || !verification!.noTrigger.profile) return refused(r, "restricted");
    }
    if (target.id && (r.operation === "profile.sync" || r.operation === "consent.push")) {
      const read = await readProfile(target);
      if (read.failure) return read.failure;
      if (read.status !== 200 || !profileData(read.body, target)) return refused(r, "identity_conflict");
      if (r.operation === "consent.push" && r.payload.action === "grant") {
        const value = consentValue(read.body, target, r.audience, verification!, now(), maxFeedbackItems);
        if (!value || value.coverage !== "complete" || value.feedback.length > 0) return refused(r, "restricted");
      }
    }
    if (r.operation === "consent.read") {
      const readStartedAt = now();
      const settlements = copy(Object.fromEntries(input.grantSettlements ?? []));
      const read = await readProfile(target);
      if (read.failure) {
        if (read.slotHeld) await releaseSlot();
        const changed = guard();
        return changed ? refused(r, changed) : read.failure;
      }
      const changed = guard();
      if (changed) { if (read.slotHeld) await releaseSlot(); return refused(r, changed); }
      let value = read.status === 404 ? copy({ audience: r.audience, observedAtMs: now(), remoteConsent: "unknown" as const, coverage: "partial" as const, feedback: [] }) : consentValue(read.body, target, r.audience, verification!, now(), maxFeedbackItems);
      if (!value) { if (read.slotHeld) await releaseSlot(); const after = guard(); return after ? refused(r, after) : retry(r, "provider"); }
      const unsettled = (w: Ledger["withdrawals"][string]) => w.earlier.some(k => {
        const grant = ledger.entries[k];
        const proof = grant && settlements[grant.request.requestId];
        return !grant || !proof || proof.source !== "provider-read" || !text(proof.evidenceReference) ||
          !equal(proof.binding, r.binding) || proof.subjectReference !== r.subjectReference ||
          proof.requestId !== grant.request.requestId || !Number.isFinite(proof.settledAtMs) || proof.settledAtMs > readStartedAt;
      });
      const affected = Object.values(ledger.withdrawals).filter(w => w.owner === owner && !w.resolved && overlaps(w.audience, r.audience));
      const uncertain = affected.some(w => unsettled(w)) || affected.length > 0 && (value.coverage !== "complete" || !["subscribed", "unsubscribed"].includes(value.remoteConsent));
      if (uncertain) value = copy({ ...value, remoteConsent: "unknown" });
      let journal: "confirmed" | "unknown" = "unknown";
      try {
        const next = await load();
        if (!uncertain && value.coverage === "complete") {
          for (const [k, w] of Object.entries(next.ledger.withdrawals)) {
            if (w.owner === owner && overlaps(w.audience, r.audience) && !unsettled(w)) {
              if (value.remoteConsent === "unsubscribed") next.ledger.withdrawals[k].resolved = true;
              for (const earlier of w.earlier) { next.ledger.entries[earlier].grantSettled = true; next.ledger.entries[earlier].phase = "settled"; }
            }
          }
        }
        const alreadyQuarantined = next.ledger.quarantined;
        next.ledger.entries[key] = { request: r, semantic: semantic(r), target, result: result(r, { kind: "completed", value, journal: "unknown" }), phase: "settled" };
        next.ledger.quarantined = true;
        if (await persist(next.raw, next.ledger, key) === "saved" && !alreadyQuarantined) {
          const recorded = canonical(next.ledger);
          next.ledger.entries[key].result = result(r, { kind: "completed", value, journal: "confirmed" });
          next.ledger.quarantined = false;
          next.ledger.slot = false;
          if (await persist(recorded, next.ledger, key) === "saved") journal = "confirmed";
          else await quarantineAccount(key);
        } else await quarantineAccount(key);
      } catch { await quarantineAccount(key); }
      const afterPersistence = guard();
      if (afterPersistence) return refused(r, afterPersistence);
      return result(r, { kind: "completed", value, journal });
    }
    if (r.operation === "erasure.read") return refused(r, "unsupported");
    if (r.operation === "consent.push" && r.audience.kind === "audience" && (listId.length !== 1 || !id(listId[0]))) return refused(r, "restricted");
    const changed = guard();
    if (changed) return refused(r, changed);
    // Refresh before CAS: all namespaces/instances sharing account storage arbitrate here.
    ({ raw, ledger } = await load());
    if (ledger.entries[key]) return unknown(r, "dispatch_unresolved");
    if (Object.values(ledger.entries).some(e => subjectKey(e.request) === owner && e.phase !== "settled" && (!withdrawing || e.request.operation !== "consent.push" || e.request.payload.action !== "grant"))) return unknown(r, "dispatch_unresolved");
    if (r.operation === "consent.push" && r.payload.action === "grant" && Object.values(ledger.withdrawals).some(w => !w.resolved && w.owner === owner && overlaps(w.audience, r.audience))) return refused(r, "restricted");
    const receipt = copy({ operation: r.operation, request: r });
    ledger.entries[key] = { request: r, semantic: semantic(r), target, phase: "dispatched" };
    if (r.operation === "erasure.request" && !ledger.tombstones.includes(owner)) ledger.tombstones.push(owner);
    let reconcileRequired = false;
    if (withdrawing) {
      const earlier = Object.entries(ledger.entries).filter(([, e]) => subjectKey(e.request) === owner && e.request.operation === "consent.push" && e.request.payload.action === "grant" && !e.grantSettled).map(([k]) => k);
      const causes = getQuarantineCause();
      for (const [grant, subject] of causes?.kind === "grants" ? causes.grants : []) if (subject === owner && !earlier.includes(grant)) earlier.push(grant);
      reconcileRequired = earlier.length > 0;
      ledger.withdrawals[key] = { owner, audience: r.audience, earlier, resolved: false };
    }
    const grantCause = r.operation === "consent.push" && r.payload.action === "grant" ? r : undefined;
    const admitted = await persist(raw, ledger, undefined, grantCause);
    if (admitted !== "saved") return admitted === "conflict" ? retry(r, "host") : unknown(r, "dispatch_unresolved");
    const command = r.operation === "consent.push" ? consentCommand(r, { id: target.id!, email: target.email }, listId[0]) : r.operation === "erasure.request" ? {
      method: "POST", path: "/api/data-privacy-deletion-jobs", expected: [202], body: { data: { type: "data-privacy-deletion-job", attributes: { profile: { data: { type: "profile", id: target.id, attributes: {} } } } } },
    } : {
      method: target.id ? "PATCH" : "POST", path: target.id ? `/api/profiles/${target.id}` : "/api/profiles", expected: target.id ? [200, 202, 204] : [201, 202, 204],
      body: { data: { type: "profile", ...(target.id ? { id: target.id } : {}), attributes: profileAttributes(r.payload.projection, !target.id) } },
    };
    const wire = await http(r, command.method, command.path, command.body, guard);
    let settled: AdapterResult, remoteId: string | undefined;
    if (wire.failure) settled = wire.failure;
    else if (!command.expected.includes(wire.status)) settled = unknown(r, "acceptance_ambiguous", receipt);
    else {
      settled = result(r, { kind: "acknowledged", receipt, journal: isQuarantined() || ledger.quarantined ? "unknown" : "confirmed", ...(r.operation === "consent.push" ? { reconcileRequired } : {}) });
      if (r.operation === "profile.sync") {
        const found = wire.body === undefined ? target.id : profileData(wire.body, target, r.payload.projection);
        if (wire.body !== undefined && !found) settled = unknown(r, "acceptance_ambiguous", receipt);
        else if (!found) settled = result(r, { kind: "acknowledged", receipt, journal: "unknown" });
        else {
          const verified = await readProfile({ ...target, id: found });
          if (verified.failure || verified.status !== 200 || !profileData(verified.body, { ...target, id: found }, r.payload.projection) || guard()) settled = result(r, { kind: "acknowledged", receipt, journal: "unknown" });
          else remoteId = found;
        }
      }
    }
    try {
      const final = await load(), entry = final.ledger.entries[key];
      if (!entry || !equal(entry.request, r) || !equal(entry.target, target)) { closeAccount(); return settled.kind === "acknowledged" ? result(r, { ...settled, journal: "unknown" }) : unknown(r, "record_failed", receipt); }
      entry.result = settled;
      // Unknown acceptance retains the per-subject dispatch fence. Known acceptance with a
      // failed projection/mapping check quarantines the account; it is never retried as a write.
      entry.phase = settled.kind === "unknown" ? "dispatched" : "settled";
      if (r.operation === "consent.push" && r.payload.action === "grant" && (settled.kind === "refused" || settled.kind === "retryable")) entry.grantSettled = true;
      if (r.operation === "profile.sync" && settled.kind === "acknowledged" && settled.journal === "unknown") final.ledger.quarantined = true;
      if (remoteId) { entry.remoteId = remoteId; final.ledger.mappings[owner] = remoteId; }
      const releaseQuarantine = !final.ledger.quarantined && !availabilityQuarantined(r);
      // A grant already has its durable per-subject dispatch fence. Only other
      // operations need the non-grant quarantine bit during journal settlement.
      final.ledger.quarantined ||= !grantCause;
      if (await persist(final.raw, final.ledger, key, grantCause) !== "saved") {
        await quarantineAccount(key, grantCause);
        return settled.kind === "acknowledged" ? result(r, { ...settled, journal: "unknown" }) : settled.kind === "refused" || settled.kind === "retryable" ? settled : unknown(r, "record_failed", receipt);
      }
      if (releaseQuarantine) {
        const recorded = canonical(final.ledger);
        final.ledger.quarantined = false;
        if (await persist(recorded, final.ledger, key, grantCause) !== "saved") {
          await quarantineAccount(key, grantCause);
          return settled.kind === "acknowledged" ? result(r, { ...settled, journal: "unknown" }) : settled;
        }
      }
      return settled;
    } catch {
      await quarantineAccount(key);
      return settled.kind === "acknowledged" ? result(r, { ...settled, journal: "unknown" }) : settled.kind === "refused" || settled.kind === "retryable" ? settled : unknown(r, "record_failed", receipt);
    }
  }

  async function run(r: AdapterRequest, operation: AdapterOperation): Promise<AdapterResult> {
    const fallback = { binding, operation, subjectReference: "" as AdapterRequest["subjectReference"], requestId: "", generation: 0 };
    try {
      if (!validRequest(r, maxRequestBytes)) return result(fallback, { kind: "refused", reason: "invalid_request" });
    } catch { return result(fallback, { kind: "refused", reason: "invalid_request" }); }
    if (r.operation !== operation) return result(r, { kind: "refused", reason: "binding" });
    const ownsAvailability = !availability.busy;
    if (ownsAvailability) availability.busy = true;
    try { return await execute(r, ownsAvailability); }
    catch { closeAccount(); return result({ ...fallback, subjectReference: r.subjectReference, requestId: r.requestId, generation: r.generation }, { kind: "unknown", reason: "record_failed" }); }
    finally { if (ownsAvailability) availability.busy = false; }
  }

  return { current, authority, run };
}
