import type {
  ChangedPayloadPolicy,
  ClientEventReporter,
  ContinuationRecordStorageBinding,
  IdentifierBinding,
  PaymentProviderFacts,
  PendingAction,
  PendingActionStorageBinding,
  StatusReading,
  SubmitFailureClassifier,
  SubmitOutcomeClass,
  SubmitOutcomeClassifier,
} from "./bindings.js";
import { toAttemptNumber, type AttemptNumber, type CommandKey, type ContinuationId } from "./identity.js";
import { applyPendingResume, checkPendingResume, type PendingResumeDecision } from "./pendingResume.js";
import { buildPurchaseContinuation } from "./purchase-continuation/controller.js";

/**
 * What a store renders for one purchase. A new frozen object whenever a field
 * changes; `getSnapshot()` returns the same object until then.
 *
 * - `status`: what the buyer faces now. The union is open: a reader renders a
 *   status it does not know as `unknown`.
 * - `busy`: a command is waiting on a binding; every other command is refused.
 * - `hasContinuation` and `attempt`: read from the stored record after each
 *   command. `hasContinuation` in `idle` means a purchase may already exist
 *   under the stored key; submitting the same intent continues it. The
 *   snapshot never carries the continuation identity.
 * - `result` and `outcome`: the last answer applied and its class, computed
 *   once when the answer was applied.
 * - `source`: what produced the current status: `submit`, `replay` or `read`
 *   for an answer applied from that command, `submit` also for a submit that
 *   ended without an answer, and `return` for the buyer's return. It is `null`
 *   for a status no answer produced, for example `details_changed` or
 *   `storage_unavailable`, and after `begin` and a reset.
 * - `resumeDecision`: the last pending-action decision, `null` once an answer
 *   is applied.
 * - `error`: the error behind the current status when a binding rejected.
 *
 * @experimental
 */
export interface PurchaseContinuationSnapshot<TResult = unknown> {
  readonly status:
    | "idle" | "awaiting_payment" | "awaiting_authority" | "details_changed" | "declined" | "refused"
    | "closed" | "paid" | "paid_pending_activation" | "storage_unavailable" | "unknown";
  readonly busy: boolean;
  readonly hasContinuation: boolean;
  readonly attempt: AttemptNumber;
  readonly result: TResult | null;
  readonly outcome: SubmitOutcomeClass | null;
  readonly source: "submit" | "replay" | "read" | "return" | null;
  readonly resumeDecision: PendingResumeDecision | null;
  readonly error: unknown;
}

/**
 * One purchase as one object a store's UI renders from in any framework.
 *
 * Members use no `this`, so they can be destructured. Every command returns
 * `{ accepted, snapshot }`; `accepted` is `false` when the command was refused
 * and therefore called no binding and changed nothing: while `busy`, `begin`
 * outside `idle`, and `submit` after a settled answer until `startOver`.
 *
 * - `subscribe`: calls the listener with no argument after each new snapshot,
 *   synchronously and in subscription order. A listener removed during a
 *   notification is not called; a listener's error does not stop the others
 *   and is surfaced as an unhandled rejected promise. Returns an idempotent
 *   unsubscribe.
 * - `begin`: reads the stored record into an `idle` snapshot and runs the
 *   pending-action check when a marker exists. It sends no create request.
 * - `submit`: runs the pending-action check, applies the changed-payload
 *   policy, persists and reads back the continuation record, then sends one
 *   request under the key `commandKeyFor` gives and replays it exactly once
 *   when the server may have committed it.
 * - `resume`: one authoritative read of the purchase by its key. The
 *   controller never reads on its own.
 * - `recordReturn`: the buyer came back from a provider. It sends nothing and
 *   never settles: only a following read can.
 * - `startOver`: asks the server to give up the purchase and clears it only on
 *   a `terminal` answer.
 *
 * @experimental
 */
export interface PurchaseContinuation<TPayload, TResult, TOptions = undefined> {
  readonly getSnapshot: () => PurchaseContinuationSnapshot<TResult>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly begin: () => Promise<{ readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<TResult> }>;
  readonly submit: (input: { payload: TPayload; options?: TOptions; selectedProvider?: string | null })
    => Promise<{ readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<TResult> }>;
  readonly resume: () => Promise<{ readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<TResult> }>;
  readonly recordReturn: () => { readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<TResult> };
  readonly startOver: () => Promise<{ readonly accepted: boolean; readonly snapshot: PurchaseContinuationSnapshot<TResult> }>;
}

/**
 * Creates the controller of one purchase. It composes the entry's
 * continuation-record functions, `recoverAmbiguousSubmit` and the
 * pending-resume functions, and reaches storage, requests and server answers
 * only through these bindings. It holds no storage name, wire format,
 * provider, clock of its own or timer, and creating it calls no binding.
 *
 * A host names the full bindings type as
 * `PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>`.
 *
 * Host obligations:
 *
 * 1. `transport.submit` and `transport.replay` resolve every typed server
 *    answer, refusals included, and reject only on a transport failure or on
 *    the server's in-flight refusal, which rejects so that
 *    `classifySubmitFailure` returns `attempt_in_flight` for it.
 *    `transport.read` resolves every typed server answer and rejects only on a
 *    transport failure.
 * 2. `commandKeyFor` is deterministic across calls, reloads and instances; the
 *    key is the command's replay identity.
 * 3. `read` and `abandon` work from `{ continuationId, attempt }` alone;
 *    `result` is the last answer in this page when one exists.
 * 4. `abandon` resolves `terminal` only when the server cancelled or closed the
 *    purchase under the key, or confirmed that none exists and none can still
 *    arrive, after the host's own request timeout plus the server's
 *    late-create bound since the last unanswered create. The controller has
 *    no transport timeout, so this wait is the host's: it uses the timeout its
 *    transport actually applies.
 * 5. `request.fingerprint` covers the purchase the buyer reviewed, without the
 *    payment method, and is stable across reloads and instances.
 * 6. `declinedAttempt` returns the attempt number the answer declines, or
 *    `null`; a host whose answers name attempts by a server identifier keeps a
 *    durable map from that identifier to the attempt number.
 * 7. A host resolves the purchase or clears the record before a sign-in or
 *    sign-out changes the principal its keys are bound to.
 * 8. The continuation identity is a credential on servers that accept it as
 *    one: a host does not log or report it.
 *
 * An answer is applied once. After a `settled` answer only another `settled`
 * answer changes the status, until `startOver` or until the next command that
 * reads the stored record finds another purchase. `settled` and `closed` clear
 * the record and the pending-action marker; `declined` advances the attempt
 * only when the stored record names the declined purchase and
 * `declinedAttempt` names its stored attempt, and clears the marker. A
 * `terminal` answer to `startOver` and a `discard` decision of the
 * pending-action check clear them too. Each clear happens only while the
 * stored record names the purchase the answer is for, or, for the marker,
 * while no record is stored. A changed
 * payload is sent only under `update_in_place`, or after a `refused` answer to
 * a submit or its replay, until the next payload is sent; any other policy
 * value reads as `refuse_changed`. The controller calls
 * `getOrCreateContinuationId` with `storageFailure: "refuse"` and takes no
 * storage-failure policy of its own. Nothing is sent when that call returns
 * `null`, a record write throws, the record read back names no identity or
 * another one, or a changed fingerprint written after a `refused` answer does
 * not read back; `error` holds the write's error, if one was thrown. A class,
 * recovery, reading or decision this version does not know
 * sends nothing more and keeps the record.
 *
 * A stored identity that `identifier.accepts` rejects is never replaced and no
 * create is sent under it; reads and the pending-action check still address it.
 *
 * What an instance learned about a purchase (paid, a refusal that allows a
 * changed payload, the last answer) belongs to that purchase's identity. When
 * the stored record names another identity, for example after another tab
 * started a new purchase, the instance drops it on its next command that
 * reads the record (a refused command reads nothing), and it clears a record
 * only while the record still names the identity it read.
 *
 * A rejected `read` in `resume` and a rejected `abandon` in `startOver` keep
 * the status and set `error`; in the pending-action check a rejected read is
 * the reading `checking`. A throwing `storage.write` is a storage failure: it
 * sets `error` and, when the attempt was to advance, leaves it where it was.
 * Any other binding error rejects the command with that error after `busy` is
 * released, and the snapshot keeps its values from before the command.
 *
 * @experimental
 */
export interface PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions = undefined, C extends PendingAction = PendingAction> {
  storage: ContinuationRecordStorageBinding;
  identifier: IdentifierBinding;
  changedPayload: ChangedPayloadPolicy;
  commandKeyFor: (identity: { continuationId: ContinuationId; attempt: AttemptNumber }) => CommandKey;
  request: {
    fingerprint: (payload: TPayload) => string;
    build: (payload: TPayload, identity: { commandKey: CommandKey; attempt: AttemptNumber }) => TRequest;
  };
  transport: {
    submit: (request: TRequest, options?: TOptions) => Promise<TResult>;
    replay: (request: TRequest, options: TOptions | undefined, deadlineMs: number) => Promise<TResult>;
    read: (purchase: { continuationId: ContinuationId; attempt: AttemptNumber; result: TResult | null; pending: C | null }) => Promise<TResult>;
    abandon: (purchase: { continuationId: ContinuationId; attempt: AttemptNumber; result: TResult | null; pending: C | null }) => Promise<StatusReading>;
  };
  classifySubmitFailure: SubmitFailureClassifier;
  classifyOutcome: SubmitOutcomeClassifier<TResult>;
  activationPending: (result: TResult) => boolean;
  declinedAttempt: (result: TResult) => number | null;
  /** @experimental */
  report?: ClientEventReporter;
  pending?: {
    storage: PendingActionStorageBinding<C>;
    toStatusReading: (result: TResult) => StatusReading;
    clock: { now: () => number };
    providerFacts: PaymentProviderFacts;
  };
}

/**
 * Pure grace-window helper for unanswered creates: returns `true` while
 * `max(0, clock.now() - submittedAtMs) < requestTimeoutMs + lateCreateMs`.
 * Non-finite inputs or negative bounds return `false`.
 *
 * @experimental
 */
export function isLateCreatePending(input: {
  readonly clock: { readonly now: () => number };
  readonly submittedAtMs: number;
  readonly requestTimeoutMs: number;
  readonly lateCreateMs: number;
}): boolean {
  const nowMs = input.clock.now();
  if (
    !Number.isFinite(nowMs)
    || !Number.isFinite(input.submittedAtMs)
    || !Number.isFinite(input.requestTimeoutMs)
    || !Number.isFinite(input.lateCreateMs)
    || input.requestTimeoutMs < 0
    || input.lateCreateMs < 0
  ) {
    return false;
  }
  return Math.max(0, nowMs - input.submittedAtMs) < input.requestTimeoutMs + input.lateCreateMs;
}

/**
 * Creates the controller of one purchase from typed host bindings.
 *
 * @experimental
 */
export function createPurchaseContinuation<TPayload, TRequest, TResult, TOptions = undefined, C extends PendingAction = PendingAction>(
  bindings: PurchaseContinuationBindings<TPayload, TRequest, TResult, TOptions, C>,
): PurchaseContinuation<TPayload, TResult, TOptions> {
  return buildPurchaseContinuation(bindings, {
    firstAttempt: toAttemptNumber(0),
    applyPendingResume,
    checkPendingResume,
  });
}
