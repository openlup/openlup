import { recoverAmbiguousSubmit } from "../ambiguousSubmit.js";
import type { PendingAction, StatusReading, SubmitOutcomeClass } from "../bindings.js";
import { advanceAttempt, getOrCreateContinuationId } from "../continuationRecord.js";
import type { ContinuationId } from "../identity.js";
import type { applyPendingResume as applyPendingResumeFn, checkPendingResume as checkPendingResumeFn } from "../pendingResume.js";
import type { ContinuationState } from "./state.js";
import { FIRST_ATTEMPT, type Patch, type PurchaseContinuationBindings, type Snapshot } from "./types.js";

export interface MarkerResumeDeps {
  readonly applyPendingResume: typeof applyPendingResumeFn;
  readonly checkPendingResume: typeof checkPendingResumeFn;
}

export function applyAnswer<TPayload, TRequest, TResult, TOptions, C extends PendingAction>(
  bindings: PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>,
  state: ContinuationState<TResult>,
  patch: Patch<TResult>,
  result: TResult,
  outcome: SubmitOutcomeClass,
  source: Snapshot<TResult>["source"],
  continuationId: ContinuationId,
): void {
  if (state.isSettled() && outcome !== "settled") return;
  let status: Snapshot<TResult>["status"];
  const writeErrors: unknown[] = [];
  switch (outcome) {
    case "settled":
      status = bindings.activationPending(result) ? "paid_pending_activation" : "paid";
      // Paid before anything is cleared, so a failing clear cannot leave the purchase open to a new submit.
      state.setSettled(true);
      state.clearRecordOf(continuationId);
      state.clearMarkerOf(continuationId);
      break;
    case "needs_client_action":
      status = "awaiting_payment";
      break;
    case "awaiting_authority":
      status = "awaiting_authority";
      break;
    case "declined": {
      const declined = bindings.declinedAttempt(result);
      const record = state.readRecord();
      if (record && record.continuationId === continuationId && declined === (record.attempt ?? 0)) {
        advanceAttempt({ storage: state.guardedStorage(writeErrors) });
      }
      state.clearMarkerOf(continuationId);
      status = "declined";
      break;
    }
    case "refused":
      status = "refused";
      break;
    case "closed":
      state.clearRecordOf(continuationId);
      state.clearMarkerOf(continuationId);
      status = "closed";
      break;
    default:
      status = "unknown";
  }
  // Only a refusal of a command this page sent says nothing was created under the key.
  state.setRefusedSeen(outcome === "refused" && (source === "submit" || source === "replay"));
  state.setResultFor(continuationId);
  Object.assign(patch, { status, result, outcome, source, resumeDecision: null, error: writeErrors[0] });
}

/**
 * Runs the pending-action check when a marker is stored and returns whether
 * the command must stop. It reads the purchase at most once; a `settled`,
 * `declined` or `closed` answer read during the check is applied and stops
 * the command.
 */
export async function checkMarker<TPayload, TRequest, TResult, TOptions, C extends PendingAction>(
  bindings: PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>,
  state: ContinuationState<TResult>,
  patch: Patch<TResult>,
  deps: MarkerResumeDeps,
  selectedProvider?: string | null,
): Promise<boolean> {
  const { pending, transport } = bindings;
  if (!pending) return false;
  const marker = pending.storage.read();
  if (!marker) return false;
  const purchase = state.identity();
  // Assigned inside the status binding, so the type is widened for the reads after the check.
  let read = null as { answer: TResult } | { error: unknown } | null;
  const status = {
    read: async (action: C): Promise<StatusReading> => {
      // With no identity nothing can be read: the reading is not an answer.
      if (!purchase) return { kind: "checking" };
      try {
        read = { answer: await transport.read({ ...purchase, result: state.resultOf(purchase.continuationId), pending: action }) };
      } catch (error) {
        read = { error };
        return { kind: "checking" };
      }
      return pending.toStatusReading(read.answer);
    },
  };
  const decision = await deps.checkPendingResume({ status, clock: pending.clock, providerFacts: pending.providerFacts }, marker, selectedProvider);
  if (purchase && read && "answer" in read) {
    const outcome = bindings.classifyOutcome(read.answer);
    if (outcome === "settled" || outcome === "declined" || outcome === "closed") {
      applyAnswer(bindings, state, patch, read.answer, outcome, "read", purchase.continuationId);
      return true;
    }
  }
  let halted = null as Snapshot<TResult>["status"] | null;
  const halts = deps.applyPendingResume(decision, {
    // The read above awaited the server, so another instance may have started a new purchase since the marker was read.
    discardMarker: () => state.clearMarkerOf(purchase?.continuationId ?? null),
    keepMarker: () => {},
    cannotCheck: () => { halted = "unknown"; },
    waitOnStatus: () => { halted = "awaiting_authority"; },
    blockOnPriorAttempt: () => { halted = "awaiting_payment"; },
    followRedirect: () => { halted = "awaiting_payment"; },
    reopenAction: () => { halted = "awaiting_payment"; },
  });
  patch.resumeDecision = decision;
  if (halted) Object.assign(patch, { status: halted, source: null });
  if (read && "error" in read) patch.error = read.error;
  return halts;
}

export async function sendPurchase<TPayload, TRequest, TResult, TOptions, C extends PendingAction>(
  bindings: PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>,
  state: ContinuationState<TResult>,
  patch: Patch<TResult>,
  payload: TPayload,
  options: TOptions | undefined,
): Promise<void> {
  const { identifier, transport, report } = bindings;
  const writeErrors: unknown[] = [];
  const guarded = state.guardedStorage(writeErrors);
  const record = state.readRecord();
  let rewritten: string | null = null;
  if (record && !identifier.accepts(record.continuationId)) {
    report?.("stored_continuation_rejected");
    Object.assign(patch, state.recordFields(record), { status: "unknown", source: null });
    return;
  }
  if (record && bindings.changedPayload !== "update_in_place") {
    const fingerprint = bindings.request.fingerprint(payload);
    if (fingerprint !== record.fingerprint) {
      if (!state.isRefusedSeen()) {
        Object.assign(patch, state.recordFields(record), { status: "details_changed", source: null });
        return;
      }
      rewritten = fingerprint;
      guarded.write({ ...record, fingerprint });
    }
  }
  // A minted identity that was not kept comes back as null: the function reads its own write back.
  const continuationId = getOrCreateContinuationId({ storage: guarded, identifier },
    { fingerprint: () => bindings.request.fingerprint(payload), storageFailure: "refuse" });
  // The attempt and the key come only from the record read back, which must name the identity sent, also on reuse.
  const stored = state.readRecord();
  if (continuationId === null || writeErrors.length > 0 || !stored || stored.continuationId !== continuationId
    || (rewritten !== null && stored.fingerprint !== rewritten)) {
    Object.assign(patch, state.recordFields(stored), { status: "storage_unavailable", source: null, error: writeErrors[0] });
    return;
  }
  const attempt = stored.attempt ?? FIRST_ATTEMPT;
  const commandKey = bindings.commandKeyFor({ continuationId, attempt });
  const request = bindings.request.build(payload, { commandKey, attempt });
  let answer: TResult;
  // A sent payload is the one the key now carries, whatever the answer: a further change needs a new refusal.
  state.setRefusedSeen(false);
  try {
    answer = await transport.submit(request, options);
  } catch (error) {
    const recovery = await recoverAmbiguousSubmit<TRequest, TOptions | undefined, TResult>({
      transport: { commandKey: () => commandKey, replay: (sent, sentOptions, deadlineMs) => transport.replay(sent, sentOptions, deadlineMs) },
      classifySubmitFailure: bindings.classifySubmitFailure,
      ...(report ? { report } : {}),
    }, { error, request, options });
    if (recovery?.kind === "recovered") applyAnswer(bindings, state, patch, recovery.response, bindings.classifyOutcome(recovery.response), "replay", continuationId);
    else if (recovery?.kind === "in_flight") Object.assign(patch, { status: "awaiting_authority", source: "submit" });
    else Object.assign(patch, { status: "unknown", source: "submit", error });
    Object.assign(patch, state.recordFields(state.readRecord()));
    return;
  }
  applyAnswer(bindings, state, patch, answer, bindings.classifyOutcome(answer), "submit", continuationId);
  Object.assign(patch, state.recordFields(state.readRecord()));
}
