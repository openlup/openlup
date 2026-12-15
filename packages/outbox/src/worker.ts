import type {
  Clock,
  OutboxDispatchConfig,
  OutboxDispatchRunResult,
  OutboxHandlerRegistry,
  OutboxLogger,
  OutboxObservation,
  OutboxQueueDiagnostics,
  OutboxStore,
} from "./contracts.js";
import { runOutboxDrainLoop } from "./drain.js";

export async function runOutboxDispatchWorker(deps: {
  store: OutboxStore;
  registry: OutboxHandlerRegistry;
  config: OutboxDispatchConfig;
  knownEventTypes?: readonly string[];
  beforeBatch?: () => Promise<{ allowed: true } | { allowed: false; reason: string }>;
  configRevision?: number;
  diagnostics?: OutboxQueueDiagnostics;
  clock?: Clock;
  logger?: OutboxLogger;
  observe?: (observation: OutboxObservation) => void;
}): Promise<OutboxDispatchRunResult> {
  const { result } = await runOutboxDrainLoop({
    store: deps.store,
    admissionGuarded: false,
    beforeBatch: deps.beforeBatch,
    configRevision: deps.configRevision,
    claimBatch: async (input) => {
      const rows = await deps.store.claimBatch(input);
      return rows.length === 0 ? { kind: "empty" } : { kind: "claimed", rows };
    },
    registry: deps.registry,
    config: deps.config,
    knownEventTypes: deps.knownEventTypes,
    diagnostics: deps.diagnostics,
    clock: deps.clock,
    logger: deps.logger,
    observe: deps.observe,
  });
  return result;
}
