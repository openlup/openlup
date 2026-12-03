import type {
  ContinuationRecord,
  ContinuationRecordStorageBinding,
  PendingAction,
  PendingActionStorageBinding,
} from "../bindings.js";
import { clearContinuationRecord, readContinuationRecord } from "../continuationRecord.js";
import type { AttemptNumber, ContinuationId } from "../identity.js";
import { FIELDS, FIRST, FIRST_ATTEMPT, type Identity, type Patch, type Snapshot } from "./types.js";

export interface ContinuationState<TResult> {
  readonly getSnapshot: () => Snapshot<TResult>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly done: (accepted: boolean) => { readonly accepted: boolean; readonly snapshot: Snapshot<TResult> };
  readonly publish: (patch: Patch<TResult>) => void;
  readonly isSettled: () => boolean;
  readonly setSettled: (value: boolean) => void;
  readonly isRefusedSeen: () => boolean;
  readonly setRefusedSeen: (value: boolean) => void;
  readonly getLast: () => Identity | null;
  readonly setResultFor: (continuationId: ContinuationId | null) => void;
  readonly resetTracking: () => void;
  readonly readRecord: () => ContinuationRecord | null;
  readonly recordFields: (record: ContinuationRecord | null) => Patch<TResult>;
  readonly resultOf: (continuationId: ContinuationId) => TResult | null;
  readonly clearRecordOf: (continuationId: ContinuationId) => void;
  readonly clearMarkerOf: (continuationId: ContinuationId | null) => void;
  readonly guardedStorage: (errors: unknown[]) => ContinuationRecordStorageBinding;
  readonly identity: () => Identity | null;
  readonly whileBusy: (
    work: (patch: Patch<TResult>) => Promise<void>,
    start?: Patch<TResult>,
  ) => Promise<{ readonly accepted: boolean; readonly snapshot: Snapshot<TResult> }>;
}

export function createContinuationState<TResult, C extends PendingAction>(
  storage: ContinuationRecordStorageBinding,
  pendingStorage: PendingActionStorageBinding<C> | undefined,
  firstAttempt: AttemptNumber = FIRST_ATTEMPT,
): ContinuationState<TResult> {
  let snapshot: Snapshot<TResult> = firstAttempt === FIRST_ATTEMPT ? FIRST : Object.freeze({ ...FIRST, attempt: firstAttempt });
  let settled = false;
  let refusedSeen = false;
  let last: Identity | null = null;
  /** The identity the snapshot's `result` answers for. */
  let resultFor: ContinuationId | null = null;
  const listeners: { listener: () => void; active: boolean }[] = [];

  const done = (accepted: boolean) => ({ accepted, snapshot });

  function publish(patch: Patch<TResult>): void {
    const next = { ...snapshot, ...patch };
    if (FIELDS.every(field => Object.is(next[field], snapshot[field]))) return;
    snapshot = Object.freeze(next);
    for (const entry of listeners.slice()) {
      if (!entry.active) continue;
      try {
        entry.listener();
      } catch (error) {
        void Promise.reject(error);
      }
    }
  }

  /**
   * Reads the record and remembers its identity, so a purchase can still be
   * read after its record is cleared. When the record names another identity,
   * what this instance learned about the earlier purchase no longer applies.
   */
  function readRecord(): ContinuationRecord | null {
    const record = readContinuationRecord({ storage });
    if (record) {
      if (last && last.continuationId !== record.continuationId) {
        settled = false;
        refusedSeen = false;
      }
      last = { continuationId: record.continuationId, attempt: record.attempt ?? FIRST_ATTEMPT };
    }
    return record;
  }

  /** The record's fields of the snapshot; an answer for another identity than the stored one is dropped with its status. */
  function recordFields(record: ContinuationRecord | null): Patch<TResult> {
    const fields: Patch<TResult> = { hasContinuation: record !== null, attempt: record?.attempt ?? FIRST_ATTEMPT };
    if (!record || resultFor === null || resultFor === record.continuationId) return fields;
    resultFor = null;
    return { ...fields, status: "unknown", result: null, outcome: null, source: null, resumeDecision: null };
  }

  /** The last answer, when it answers for this identity. */
  const resultOf = (continuationId: ContinuationId) => resultFor === continuationId ? snapshot.result : null;

  /** Clears the record only while it still names the identity that was read. */
  function clearRecordOf(continuationId: ContinuationId): void {
    if (storage.read()?.continuationId === continuationId) clearContinuationRecord({ storage });
  }

  /**
   * Clears the pending-action marker only while no record is stored or the
   * record still names the identity that was read; with no identity read, only
   * while no record is stored.
   */
  function clearMarkerOf(continuationId: ContinuationId | null): void {
    if (!pendingStorage) return;
    const stored = storage.read();
    if (!stored || stored.continuationId === continuationId) pendingStorage.clear();
  }

  /** The host storage with each write's error caught and kept in `errors`. */
  function guardedStorage(errors: unknown[]): ContinuationRecordStorageBinding {
    return {
      read: () => storage.read(),
      write: (record: ContinuationRecord) => {
        try {
          storage.write(record);
        } catch (error) {
          errors.push(error);
        }
      },
      clear: () => storage.clear(),
    };
  }

  function identity(): Identity | null {
    readRecord();
    return last;
  }

  /** Publishes `busy` with `start`, runs `work` on a patch and releases `busy` with the result, or with the earlier fields on an error. */
  async function whileBusy(work: (patch: Patch<TResult>) => Promise<void>, start: Patch<TResult> = {}) {
    const before = snapshot;
    publish({ ...start, busy: true, error: undefined });
    const patch: Patch<TResult> = {};
    let completed = false;
    try {
      await work(patch);
      completed = true;
    } finally {
      publish(completed ? { ...patch, busy: false } : { ...before, busy: false });
    }
    return done(true);
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      const entry = { listener, active: true };
      listeners.push(entry);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        listeners.splice(listeners.indexOf(entry), 1);
      };
    },
    done,
    publish,
    isSettled: () => settled,
    setSettled: (value) => { settled = value; },
    isRefusedSeen: () => refusedSeen,
    setRefusedSeen: (value) => { refusedSeen = value; },
    getLast: () => last,
    setResultFor: (continuationId) => { resultFor = continuationId; },
    resetTracking: () => {
      settled = false;
      refusedSeen = false;
      last = null;
      resultFor = null;
    },
    readRecord,
    recordFields,
    resultOf,
    clearRecordOf,
    clearMarkerOf,
    guardedStorage,
    identity,
    whileBusy,
  };
}
