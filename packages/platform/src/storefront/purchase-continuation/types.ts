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
} from "../bindings.js";
import { toAttemptNumber, type AttemptNumber, type CommandKey, type ContinuationId } from "../identity.js";
import type { PendingResumeDecision } from "../pendingResume.js";

export interface Snapshot<TResult = unknown> {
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

export interface ControllerHandle<TPayload, TResult, TOptions = undefined> {
  readonly getSnapshot: () => Snapshot<TResult>;
  readonly subscribe: (listener: () => void) => () => void;
  readonly begin: () => Promise<{ readonly accepted: boolean; readonly snapshot: Snapshot<TResult> }>;
  readonly submit: (input: { payload: TPayload; options?: TOptions; selectedProvider?: string | null })
    => Promise<{ readonly accepted: boolean; readonly snapshot: Snapshot<TResult> }>;
  readonly resume: () => Promise<{ readonly accepted: boolean; readonly snapshot: Snapshot<TResult> }>;
  readonly recordReturn: () => { readonly accepted: boolean; readonly snapshot: Snapshot<TResult> };
  readonly startOver: () => Promise<{ readonly accepted: boolean; readonly snapshot: Snapshot<TResult> }>;
}

export type Patch<TResult> = { -readonly [K in keyof Snapshot<TResult>]?: Snapshot<TResult>[K] };
export type Identity = { continuationId: ContinuationId; attempt: AttemptNumber };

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
  report?: ClientEventReporter;
  pending?: {
    storage: PendingActionStorageBinding<C>;
    toStatusReading: (result: TResult) => StatusReading;
    clock: { now: () => number };
    providerFacts: PaymentProviderFacts;
  };
}

export const FIRST_ATTEMPT = toAttemptNumber(0);
export const FIRST: Snapshot<never> = Object.freeze({
  status: "idle", busy: false, hasContinuation: false, attempt: FIRST_ATTEMPT, result: null, outcome: null,
  source: null, resumeDecision: null, error: undefined,
});
export const FIELDS = Object.keys(FIRST) as (keyof Snapshot<never>)[];
