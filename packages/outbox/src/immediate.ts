import type {
  AggregateOutboxStore,
  Clock,
  ImmediateAggregateDrainResult,
  OutboxDispatchConfig,
  OutboxHandlerRegistry,
  OutboxLogger,
  OutboxObservation,
  OutboxQueueDiagnostics,
} from "./contracts.js";
import { resolveImmediateRunConfig } from "./config.js";
import { runOutboxDrainLoop } from "./drain.js";

/**
 * @experimental Dependencies for bounded aggregate-scoped immediate outbox drain without an outer job lease.
 *
 * Compose every required effect handler for a shared `event_type` into one composed registry
 * passed to both scheduled dispatch and immediate drains; incomplete registries can acknowledge
 * events before other destinations execute.
 */
export interface ImmediateAggregateDrainDeps {
  store: AggregateOutboxStore;
  registry: OutboxHandlerRegistry;
  aggregateType: string;
  aggregateId: string;
  config: OutboxDispatchConfig;
  /** @experimental Optional runtime config overrides resolved into an immutable per-run copy before the first claim. */
  runtimeConfig?: Readonly<Record<string, unknown>>;
  /** @experimental Control configuration revision stamped onto the run result when supplied. */
  configRevision?: number;
  knownEventTypes?: readonly string[];
  diagnostics?: OutboxQueueDiagnostics;
  clock?: Clock;
  logger?: OutboxLogger;
  observe?: (observation: OutboxObservation) => void;
}

/**
 * @experimental Drain pending outbox events for a single aggregate using atomic batch-level admission when bound.
 *
 * Self-fenced via per-row SQL claim tokens — never wrap in an outer `JobLeasePort` lease.
 * Preserves exact `aggregateType` and `aggregateId` strings after non-empty validation. When
 * `store.admitAndClaimAggregateBatch` is provided, admission checks and batch claiming execute
 * in one short committed transaction before handler I/O. Sharing an `event_type` across composed
 * handlers pauses all destinations on that type together (use distinct `event_type` values when
 * independent pause control is needed), and `composeHandlers` / `composeIndependentHandlers`
 * require durable per-`(event_id, effect)` receipts in each handler across retries.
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

  const aggregateType = deps.aggregateType;
  const aggregateId = deps.aggregateId;
  const runConfig = resolveImmediateRunConfig(deps.config, deps.runtimeConfig);
  const admitAndClaim = deps.store.admitAndClaimAggregateBatch;
  const admissionGuarded = typeof admitAndClaim === "function";

  const { result, admissionChecks, admissionReason } = await runOutboxDrainLoop({
    store: deps.store,
    admissionGuarded,
    configRevision: deps.configRevision,
    claimBatch: admitAndClaim
      ? (input) => admitAndClaim({ aggregateType, aggregateId, ...input })
      : async (input) => {
          const rows = await deps.store.claimAggregateBatch({
            aggregateType,
            aggregateId,
            ...input,
          });
          return rows.length === 0 ? { kind: "empty" } : { kind: "claimed", rows };
        },
    registry: deps.registry,
    config: runConfig,
    knownEventTypes: deps.knownEventTypes,
    continueOnProgress: true,
    diagnostics: deps.diagnostics,
    clock: deps.clock,
    logger: deps.logger,
    observe: deps.observe,
  });

  return {
    ...result,
    admissionChecked: admissionChecks > 0,
    admissionChecks,
    ...(admissionReason !== undefined ? { admissionReason } : {}),
  };
}
