import type { OutboxHandler as KernelHandler, OutboxEventRow } from "@openlup/core/outbox";
export type { OutboxEventRow, OutboxHandlerOutcome, OutboxHandlerExecutionContext, OutboxHandlerDescriptor } from "@openlup/core/outbox";
/** @beta The worker creates the host's standard AbortController. */
export type OutboxHandler = KernelHandler<AbortSignal>;
export type OutboxHandlerRegistry = ReadonlyMap<string, OutboxHandler>;

export type OutboxMarkFailedStatus = "failed" | "discarded" | "snoozed" | "missed";

export interface OutboxStore {
  /** Read-only preflight used to admit a terminal handler when active providers are unavailable. */
  hasPendingEventType?(eventType: string): Promise<boolean>;
  claimBatch(input: {
    eventTypes: readonly string[];
    knownEventTypes?: readonly string[];
    batchSize: number;
    visibilitySeconds: number;
    maxAttempts: number;
  }): Promise<OutboxEventRow[]>;
  markProcessed(input: {
    eventId: string;
    claimToken: string;
    metadata?: Record<string, unknown>;
  }): Promise<{ applied: boolean }>;
  markFailed(input: {
    eventId: string;
    claimToken: string;
    error: string;
    outcome: "retry" | "discard" | "snooze";
    baseDelaySeconds: number;
    maxDelaySeconds: number;
    maxAttempts: number;
    snoozeSeconds: number;
  }): Promise<{ status: OutboxMarkFailedStatus }>;
  releaseUnprocessed(
    items: ReadonlyArray<{ eventId: string; claimToken: string }>,
    delaySeconds: number,
  ): Promise<number>;
}

/** @experimental Atomic outcome of admitting and claiming one aggregate batch in a short transaction. */
export type OutboxBatchClaimOutcome =
  | { kind: "claimed"; rows: OutboxEventRow[] }
  | { kind: "empty" }
  | { kind: "refused"; reason: string };

/** @experimental Aggregate-scoped outbox store port; leaves `OutboxStore` untouched. */
export interface AggregateOutboxStore
  extends Pick<OutboxStore, "markProcessed" | "markFailed" | "releaseUnprocessed"> {
  claimAggregateBatch(input: {
    aggregateType: string;
    aggregateId: string;
    eventTypes: readonly string[];
    knownEventTypes?: readonly string[];
    batchSize: number;
    visibilitySeconds: number;
    maxAttempts: number;
  }): Promise<OutboxEventRow[]>;
  /**
   * Atomically checks operational admission (e.g., pause or runtime identity) and
   * claims the next aggregate batch within one committed transaction before handler I/O.
   */
  admitAndClaimAggregateBatch?(input: {
    aggregateType: string;
    aggregateId: string;
    eventTypes: readonly string[];
    knownEventTypes?: readonly string[];
    batchSize: number;
    visibilitySeconds: number;
    maxAttempts: number;
  }): Promise<OutboxBatchClaimOutcome>;
}

/** @experimental Dispatch result returned by `runImmediateAggregateDrain` with actual batch-admission telemetry. */
export interface ImmediateAggregateDrainResult extends OutboxDispatchRunResult {
  admissionChecked: boolean;
  admissionChecks: number;
  admissionReason?: string;
}

/** Optional best-effort queue observation, separate from core claim/ack policy. */
export interface OutboxQueueDiagnostics {
  queueStats(): Promise<Record<string, unknown>>;
}

export interface Clock {
  now(): number;
}

export interface OutboxDispatchRunResult {
  ok: boolean;
  checked: number;
  updated: number;
  failures: number;
  skipped: boolean;
  reason?: string;
  claimed: number;
  processed: number;
  retried: number;
  snoozed: number;
  discarded: number;
  released: number;
  duplicateInRun: number;
  leaseLost: number;
  batches: number;
  runMs: number;
  byEventType: Record<string, Record<string, number>>;
  discardedEventIds: string[];
  /** @experimental Count of per-row store mark or release errors isolated during the drain loop. */
  markErrors?: number;
  queue?: Record<string, unknown>;
  /** @experimental Control configuration revision applied to this dispatch run. */
  configRevision?: number;
}

export type OutboxSnoozeScope = "all" | "event_type";

export interface OutboxDispatchConfig {
  batchSize: number;
  /** @experimental Maximum total events to claim across all batches in one run (leaves `batchSize` strictly per-batch). */
  maxEventsPerRun?: number;
  maxAttempts: number;
  visibilitySeconds: number;
  backoffBaseSeconds: number;
  backoffCapSeconds: number;
  snoozeSeconds: number;
  maxSnoozes: number;
  softBudgetMs: number;
  /** Scope of circuit-breaking on `{ kind: "snooze" }`: `"all"` (default) halts all types; `"event_type"` isolates only the snoozed event type and affected aggregates. */
  snoozeScope?: OutboxSnoozeScope;
}


/** @beta Logging defaults retain the dispatch console transcript. */
export interface OutboxLogger { warn(...args: unknown[]): void; error(...args: unknown[]): void }
/** @beta Synchronous bounded observations; no payloads or credentials. */
export interface OutboxObservation { event: "claimed" | "finished"; count: number }
