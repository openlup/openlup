import type {
  AggregateOutboxStore,
  Clock,
  ImmediateAggregateDrainResult,
  OutboxDispatchConfig,
  OutboxDrainAdmission,
  OutboxHandlerRegistry,
  OutboxLogger,
  OutboxObservation,
  OutboxQueueDiagnostics,
} from "./contracts.js";
import { runOutboxDrainLoop } from "./drain.js";

/** @experimental Dependencies for bounded aggregate-scoped immediate outbox drain without an outer job lease. */
export interface ImmediateAggregateDrainDeps {
  store: AggregateOutboxStore;
  registry: OutboxHandlerRegistry;
  aggregateType: string;
  aggregateId: string;
  config: OutboxDispatchConfig;
  knownEventTypes?: readonly string[];
  /** Checked in a short committed operation before each claimed batch (never held across handler I/O). */
  checkBatchAdmission?: () => Promise<OutboxDrainAdmission> | OutboxDrainAdmission;
  diagnostics?: OutboxQueueDiagnostics;
  clock?: Clock;
  logger?: OutboxLogger;
  observe?: (observation: OutboxObservation) => void;
}

/**
 * @experimental Drain pending outbox events for a single aggregate using batch-level admission gating.
 *
 * Self-fenced via per-row SQL claim tokens — never wrap in an outer `JobLeasePort` lease.
 * Checks `checkBatchAdmission` before each claimed batch without holding a transaction across
 * handler I/O. Sharing an `event_type` across composed handlers pauses all destinations on that
 * type together (use distinct `event_type` values when independent pause control is needed), and
 * `composeHandlers` / `composeIndependentHandlers` require durable per-`(event_id, effect)` receipts
 * in each handler across retries.
 */
export async function runImmediateAggregateDrain(
  deps: ImmediateAggregateDrainDeps,
): Promise<ImmediateAggregateDrainResult> {
  if (typeof deps.aggregateType !== "string" || deps.aggregateType.trim().length === 0) {
    throw new Error("outbox_immediate_aggregate_scope_required");
  }
  if (typeof deps.aggregateId !== "string" || deps.aggregateId.trim().length === 0) {
    throw new Error("outbox_immediate_aggregate_scope_required");
  }

  const aggregateType = deps.aggregateType.trim();
  const aggregateId = deps.aggregateId.trim();

  const { result, admissionReason } = await runOutboxDrainLoop({
    store: deps.store,
    claimBatch: (input) =>
      deps.store.claimAggregateBatch({
        aggregateType,
        aggregateId,
        ...input,
      }),
    registry: deps.registry,
    config: deps.config,
    knownEventTypes: deps.knownEventTypes,
    beforeBatchClaim: deps.checkBatchAdmission,
    continueOnProgress: true,
    diagnostics: deps.diagnostics,
    clock: deps.clock,
    logger: deps.logger,
    observe: deps.observe,
  });

  return {
    ...result,
    admissionChecked: typeof deps.checkBatchAdmission === "function",
    ...(admissionReason !== undefined ? { admissionReason } : {}),
  };
}
