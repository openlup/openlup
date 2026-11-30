import type { DispatchRecord, FulfillmentDispatchPort, FulfillmentDispatchRequest, FulfillmentDispatchResult, FulfillmentStorePort } from "./contracts/index.js";
import { durableStrings, acceptedProviderProof, dispatchEvidence, dispatchResult, localFailureReason, shadowDispatchEvidence } from "./dispatchProjection.js";
import { acknowledgeAcceptedDispatch, recoverDispatchAcceptanceWrite, recoveryIdentity } from "./providerDispatchAcceptance.js";
import { unknownDispatchFailure } from "./providerDispatchError.js";

export async function runFulfillmentDispatchWorker(input: {
  store: FulfillmentStorePort;
  provider: FulfillmentDispatchPort | null;
  listCandidates(limit: number): Promise<readonly FulfillmentDispatchRequest[]>;
  /** Return the original host key bytes, without a new package prefix. */
  keys: {
    request(candidate: FulfillmentDispatchRequest): string;
    mappedAttempt(requestKey: string, mappedAttemptIndex: number): string;
    acceptance(fulfillmentRef: string): { providerAttemptKey: string; labelKey: string };
  };
  config: { mode: DispatchRecord["mode"]; batchLimit: number };
  /** Pure local shadow fingerprint: a lowercase 64-hex SHA-256 digest of the adopter's canonical command bytes. Invalid output or a throw refuses before evidence writes. Never return raw command/PII. Used across shadow claim/readback/attempt; shadow never begins, and live preparation must produce the same identity. */
  shadowCommandFingerprint?: (request: FulfillmentDispatchRequest) => string;
  now?: () => Date;
}) {
  const privacy = durableStrings();
  const failure = (stage: string, error: unknown) => localFailureReason(stage, error, privacy);
  const diagnostics = () => privacy.redactedFieldCount ? { redactedFieldCount: privacy.redactedFieldCount } : {};
  const result = { ok: true, skipped: false, checked: 0, updated: 0, failures: 0,
    mode: input.config.mode, replayed: 0, providerCalls: 0, readBacks: 0, reason: undefined as string | undefined };
  if (input.config.mode !== "shadow") {
    try { await input.store.markStaleSubmissionsUncertain(new Date((input.now?.() ?? new Date()).getTime() - 5 * 60_000).toISOString()); }
    catch (error) { return { ...result, ok: false, failures: 1, reason: failure("dispatch_stale_submission_sweep_failed", error), ...diagnostics() }; }
  }
  const candidates = await input.listCandidates(input.config.batchLimit);
  result.checked = candidates.length;
  candidateLoop: for (const candidate of candidates) {
    const requestKey = input.keys.request(candidate);
    let stage = "dispatch_read_failed";
    try {
      let readBack = await input.store.read(requestKey);
      if (readBack) result.readBacks += 1;
      if (acceptedProviderProof(readBack)) {
        const ack = await acknowledgeAcceptedDispatch({ store: input.store, record: readBack, candidate, requestKey, keys: input.keys.acceptance(candidate.fulfillmentRef) });
        if (ack.replayed) result.replayed += 1;
        result.updated += ack.replayed ? 0 : 1;
        continue;
      }
      if (recoveryIdentity.has(candidate)) throw new Error("fulfillment_dispatch_ack_key_conflict");
      let preparedCandidate: FulfillmentDispatchRequest | null;
      if (input.store.prepareCandidate) {
        stage = "dispatch_prepare_failed";
        const prepared = await input.store.prepareCandidate(candidate.fulfillmentRef);
        if (prepared.disposition === "withheld") continue;
        stage = "dispatch_candidate_read_failed";
        preparedCandidate = prepared.candidate;
      } else {
        stage = "dispatch_prepare_failed";
        const preparation = await input.store.prepare(candidate.fulfillmentRef);
        if (preparation.disposition === "withheld") continue;
        stage = "dispatch_candidate_read_failed";
        preparedCandidate = await input.store.readCandidate(candidate.fulfillmentRef);
      }
      if (!preparedCandidate) throw new Error("dispatch_prepared_candidate_missing");
      if (input.config.mode !== "shadow" && !input.provider) {
        result.ok = false; result.failures += 1; result.reason ??= "provider_not_configured"; continue;
      }
      let mappedCandidate = preparedCandidate;
      let dispatchRef: DispatchRecord;
      let evidence: DispatchRecord["evidence"];
      let providerEvidence: DispatchRecord["evidence"];
      let mappedAttemptCount = 0;
      for (let remapCount = 0; ; remapCount += 1) {
        const request = { ...mappedCandidate, requestKey };
        stage = "dispatch_command_prepare_failed";
        let shadowFingerprint: string | undefined;
        if (input.config.mode === "shadow" && input.shadowCommandFingerprint) {
          let value: unknown;
          let cause: "adopter_fingerprint_invalid" | "adopter_fingerprint_failed" | undefined;
          try { value = input.shadowCommandFingerprint(request); }
          catch { cause = "adopter_fingerprint_failed"; }
          if (!cause && typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) shadowFingerprint = value;
          else cause ??= "adopter_fingerprint_invalid";
          if (cause) return { ...result, ok: false, failures: result.failures + 1, reason: cause,
            refusal: { reason: "malformed" as const, phase: "prepare" as const, retryable: false as const, cause }, ...diagnostics() };
        }
        const prepared = input.config.mode === "shadow"
          ? { kind: "prepared" as const, evidence: shadowDispatchEvidence(request, shadowFingerprint) }
          : await input.provider!.prepare(request);
        if (prepared.kind === "refused") {
          result.ok = false; result.failures += 1; result.reason ??= privacy.token(prepared.refusal.reason) ?? "redacted"; continue candidateLoop;
        }
        providerEvidence = dispatchEvidence(prepared.evidence);
        evidence = { ...providerEvidence, mapping: { source: "dispatch_worker", mode: input.config.mode, shadowMode: input.config.mode === "shadow" } };
        // Native claims count any JSON change as a remap; attempts compare
        // the whole JSON. Enrichment must not rewrite an existing identity.
        if (readBack && sameCommandIdentity(readBack.evidence, evidence)) evidence = dispatchEvidence(readBack.evidence);
        stage = "dispatch_claim_failed";
        const claim = await input.store.claim({ requestKey, fulfillmentRef: mappedCandidate.fulfillmentRef,
          orderRef: mappedCandidate.orderRef, parcelRef: mappedCandidate.parcelRef, mode: input.config.mode, evidence });
        if (claim.kind === "refused") {
          if (remapCount === 0 && claim.refusal.reason === "contact_stale") {
            const refreshed = await input.store.readCandidate(candidate.fulfillmentRef);
            if (!refreshed) throw new Error("dispatch_contact_remap_candidate_missing");
            mappedCandidate = refreshed; continue;
          }
          result.ok = false; result.failures += 1; result.reason ??= privacy.token(claim.refusal.reason) ?? "redacted"; continue candidateLoop;
        }
        dispatchRef = claim.record;
        if (dispatchRef.replayed) result.replayed += 1;
        // Re-claim may refresh a correctable draft atomically; readback is authoritative.
        stage = "dispatch_readback_failed";
        readBack = await input.store.read(requestKey);
        if (readBack) result.readBacks += 1;
        if (!readBack || readBack.fulfillmentRef !== mappedCandidate.fulfillmentRef) throw new Error("dispatch_readback_failed");
        stage = "dispatch_attempt_write_failed";
        await input.store.recordProviderAttempt(input.keys.mappedAttempt(requestKey, mappedAttemptCount),
          mappedCandidate.fulfillmentRef, evidence, input.config.mode, "recorded");
        mappedAttemptCount += 1;
        if (input.config.mode === "shadow") {
          result.updated += dispatchRef.replayed ? 0 : 1; continue candidateLoop;
        }
        if (readBack.status !== "draft") {
          result.ok = false; result.failures += 1; result.reason ??= `dispatch_not_safe_to_submit:${readBack.status}`; continue candidateLoop;
        }
        stage = "dispatch_begin_failed";
        const submission = await input.store.begin({ dispatchRef: dispatchRef.dispatchRef, commandFingerprint: evidence.commandFingerprint });
        if (submission.kind === "refused") {
          if (remapCount === 0 && submission.refusal.reason === "contact_stale") {
            const refreshed = await input.store.readCandidate(candidate.fulfillmentRef);
            if (!refreshed) throw new Error("dispatch_contact_remap_candidate_missing");
            mappedCandidate = refreshed; continue;
          }
          result.ok = false; result.failures += 1; result.reason ??= privacy.token(submission.refusal.reason) ?? "redacted"; continue candidateLoop;
        }
        if (!submission.begun) {
          stage = "dispatch_concurrent_read_failed";
          const concurrent = await input.store.read(requestKey);
          if (concurrent) result.readBacks += 1;
          if (acceptedProviderProof(concurrent)) {
            const ack = await acknowledgeAcceptedDispatch({ store: input.store, record: concurrent, candidate: mappedCandidate, requestKey,
              expected: submission.record, keys: input.keys.acceptance(mappedCandidate.fulfillmentRef) });
            if (ack.replayed) result.replayed += 1;
            result.updated += ack.replayed ? 0 : 1;
          } else { result.replayed += 1; }
          continue candidateLoop;
        }
        if (submission.record.status !== "submitting") throw new Error("dispatch_submission_state_invalid");
        break;
      }
      result.providerCalls += 1;
      let response: FulfillmentDispatchResult;
      try { response = dispatchResult(await input.provider!.dispatch({ ...mappedCandidate, requestKey }, providerEvidence)); }
      catch { response = unknownDispatchFailure(); }
      if (response.kind === "accepted" && JSON.stringify(response.evidence) !== JSON.stringify(providerEvidence)) {
        response = { kind: "unknown", effectMayHaveSucceeded: true, refusal: { reason: "malformed", phase: "acknowledge", retryable: false },
          error: { code: "dispatch_acceptance_evidence_mismatch", status: null, retryable: false, mayHaveSucceeded: true } };
      }
      if (response.kind !== "accepted") {
        stage = "dispatch_finalize_failed";
        await input.store.finalize({ dispatchRef: dispatchRef.dispatchRef, result: response });
        result.ok = false; result.failures += 1; result.reason ??= response.error?.code ?? response.refusal.reason; continue;
      }
      // All ACK paths use the original host keys, ignoring adapter key fields.
      const keys = input.keys.acceptance(mappedCandidate.fulfillmentRef);
      const acceptance = { ...response, evidence, ...keys, ...(response.receiptKey !== undefined ? { receiptKey: keys.labelKey } : {}) };
      try {
        const ack = await input.store.acknowledge({ dispatchRef: dispatchRef.dispatchRef, acceptance });
        if (ack.replayed) result.replayed += 1;
      } catch (error) {
        const recovery = await recoverDispatchAcceptanceWrite({ store: input.store, dispatch: dispatchRef, acceptance, error });
        result.readBacks += recovery.readBacks;
        if (recovery.committed) { result.updated += 1; continue; }
        result.ok = false; result.failures += 1; result.reason ??= "dispatch_proof_write_failed_after_provider_acceptance"; break;
      }
      result.updated += 1;
    } catch (error) {
      const diagnostic = error as { code?: string; message?: string } | null;
      if (diagnostic?.code === "55P03" && diagnostic.message === "destination_busy") {
        result.ok = false; result.failures += 1; result.reason ??= "destination_busy";
        return { ...result, ...diagnostics(), refusal: { reason: "destination_busy" as const,
          phase: stage === "dispatch_begin_failed" ? "begin" as const : stage === "dispatch_claim_failed" ? "claim" as const : "prepare" as const, retryable: true as const } };
      }
      result.ok = false; result.failures += 1; result.reason ??= failure(stage, error);
    }
  }
  return { ...result, ...diagnostics() };
}

function sameCommandIdentity(a: DispatchRecord["evidence"], b: DispatchRecord["evidence"]): boolean {
  return a.commandFingerprint === b.commandFingerprint && a.providerRef === b.providerRef
    && a.carrierRef === b.carrierRef && a.serviceRef === b.serviceRef
    && a.contactRevision.schemaVersion === b.contactRevision.schemaVersion
    && a.contactRevision.source === b.contactRevision.source && a.contactRevision.revision === b.contactRevision.revision;
}
