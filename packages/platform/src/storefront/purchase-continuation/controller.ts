import type { PendingAction, StatusReading } from "../bindings.js";
import type { AttemptNumber } from "../identity.js";
import type { applyPendingResume as applyPendingResumeFn, checkPendingResume as checkPendingResumeFn } from "../pendingResume.js";
import { createContinuationState } from "./state.js";
import { applyAnswer, checkMarker, sendPurchase } from "./transitions.js";
import {
  FIRST,
  type ControllerHandle,
  type Patch,
  type PurchaseContinuationBindings,
} from "./types.js";

export interface ContinuationRuntimeDeps {
  readonly firstAttempt: AttemptNumber;
  readonly applyPendingResume: typeof applyPendingResumeFn;
  readonly checkPendingResume: typeof checkPendingResumeFn;
}

export function buildPurchaseContinuation<TPayload, TRequest, TResult, TOptions = undefined, C extends PendingAction = PendingAction>(
  bindings: PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>,
  deps: ContinuationRuntimeDeps,
): ControllerHandle<TPayload, TResult, TOptions> {
  const { storage, transport, pending } = bindings;
  const state = createContinuationState<TResult, C>(storage, pending?.storage, deps.firstAttempt);

  return {
    getSnapshot: state.getSnapshot,
    subscribe: state.subscribe,
    begin: async () => {
      const snapshot = state.getSnapshot();
      if (snapshot.busy || snapshot.status !== "idle") return state.done(false);
      const idle: Patch<TResult> = { ...state.recordFields(state.readRecord()), status: "idle", result: null, outcome: null, source: null };
      if (!pending?.storage.read()) {
        state.publish(idle);
        return state.done(true);
      }
      return await state.whileBusy(async patch => {
        await checkMarker(bindings, state, patch, deps);
        Object.assign(patch, state.recordFields(state.readRecord()));
      }, idle);
    },
    submit: async (input) => {
      if (state.getSnapshot().busy || state.isSettled()) return state.done(false);
      return await state.whileBusy(async patch => {
        if (await checkMarker(bindings, state, patch, deps, input.selectedProvider)) {
          Object.assign(patch, state.recordFields(state.readRecord()));
          return;
        }
        await sendPurchase(bindings, state, patch, input.payload, input.options);
      });
    },
    resume: async () => {
      const snapshot = state.getSnapshot();
      if (snapshot.busy) return state.done(false);
      const purchase = state.identity();
      if (!purchase) {
        state.publish({ status: snapshot.status === "idle" ? "idle" : "unknown", source: null, ...state.recordFields(null) });
        return state.done(true);
      }
      return await state.whileBusy(async patch => {
        let answer: TResult;
        try {
          answer = await transport.read({ ...purchase, result: state.resultOf(purchase.continuationId), pending: pending?.storage.read() ?? null });
        } catch (error) {
          Object.assign(patch, { error }, state.recordFields(state.readRecord()));
          return;
        }
        applyAnswer(bindings, state, patch, answer, bindings.classifyOutcome(answer), "read", purchase.continuationId);
        Object.assign(patch, state.recordFields(state.readRecord()));
      });
    },
    recordReturn: () => {
      if (state.getSnapshot().busy) return state.done(false);
      if (!state.isSettled()) state.publish({ status: "awaiting_authority", source: "return" });
      return state.done(true);
    },
    startOver: async () => {
      if (state.getSnapshot().busy) return state.done(false);
      const record = state.readRecord();
      const marker = pending?.storage.read() ?? null;
      const purchase = record || marker ? state.getLast() : null;
      if (!purchase) {
        // Nothing addresses a purchase any more: a marker without any identity cannot be read or abandoned.
        if (marker) pending?.storage.clear();
        state.resetTracking();
        state.publish(FIRST);
        return state.done(true);
      }
      return await state.whileBusy(async patch => {
        let reading: StatusReading;
        try {
          reading = await transport.abandon({ ...purchase, result: state.resultOf(purchase.continuationId), pending: marker });
        } catch (error) {
          Object.assign(patch, { error }, state.recordFields(state.readRecord()));
          return;
        }
        if (reading.kind === "terminal") {
          state.clearRecordOf(purchase.continuationId);
          state.clearMarkerOf(purchase.continuationId);
          state.resetTracking();
          Object.assign(patch, FIRST);
          return;
        }
        Object.assign(patch, state.recordFields(state.readRecord()));
      });
    },
  };
}
