import { executeHandler } from "./trace.js";
import type {
  Clock,
  OutboxBatchClaimOutcome,
  OutboxDispatchConfig,
  OutboxDispatchRunResult,
  OutboxEventRow,
  OutboxHandlerRegistry,
  OutboxLogger,
  OutboxObservation,
  OutboxQueueDiagnostics,
  OutboxStore,
} from "./contracts.js";

// Tail reserved per row: worst-case handler.timeoutMs + this mark-RPC margin.
const MARK_MARGIN_MS = 2000;
// A hung queueStats RPC must never starve finishJobRun past the host's hard
// kill — best-effort stats race a hard deadline (try/catch only covers throws).
const QUEUE_STATS_DEADLINE_MS = 3000;
const DISCARDED_EVENT_IDS_CAP = 25;
const SAFE_MESSAGE_MAX_CHARS = 300;

interface ClaimedItem {
  eventId: string;
  claimToken: string;
}

interface UnstartedItem extends ClaimedItem {
  eventType: string;
  aggregateKey: string;
}

type PerTypeCounter =
  | "processed"
  | "retried"
  | "snoozed"
  | "discarded"
  | "leaseLost"
  | "duplicateInRun";

export interface OutboxDrainLoopInput {
  store: Pick<OutboxStore, "markProcessed" | "markFailed" | "releaseUnprocessed">;
  claimBatch: (input: {
    eventTypes: readonly string[];
    knownEventTypes?: readonly string[];
    batchSize: number;
    visibilitySeconds: number;
    maxAttempts: number;
  }) => Promise<OutboxBatchClaimOutcome>;
  registry: OutboxHandlerRegistry;
  config: OutboxDispatchConfig;
  knownEventTypes?: readonly string[];
  admissionGuarded?: boolean;
  beforeBatch?: () => Promise<{ allowed: true } | { allowed: false; reason: string }>;
  configRevision?: number;
  continueOnProgress?: boolean;
  diagnostics?: OutboxQueueDiagnostics;
  clock?: Clock;
  logger?: OutboxLogger;
  observe?: (observation: OutboxObservation) => void;
}

export async function runOutboxDrainLoop(
  deps: OutboxDrainLoopInput,
): Promise<{ result: OutboxDispatchRunResult; admissionChecks: number; admissionReason?: string }> {
  const { store, registry, config } = deps;
  const suppliedLogger = deps.logger ?? console;
  const log = (method: "warn" | "error", args: unknown[]): void => {
    try { suppliedLogger[method](...args); } catch { /* Diagnostic failures cannot interrupt dispatch. */ }
  };
  const logger = { warn: (...args: unknown[]) => log("warn", args), error: (...args: unknown[]) => log("error", args) };
  const observe = (event: "claimed" | "finished", count: number): void => {
    try { deps.observe?.({ event, count }); } catch { /* Diagnostics cannot rewrite an outcome. */ }
  };
  const clock = deps.clock ?? { now: () => Date.now() };
  const startedAt = clock.now();

  const counters = {
    claimed: 0,
    processed: 0,
    retried: 0,
    snoozed: 0,
    discarded: 0,
    released: 0,
    duplicateInRun: 0,
    leaseLost: 0,
    batches: 0,
  };
  const byEventType: Record<string, Record<string, number>> = {};
  const discardedEventIds: string[] = [];
  let markErrors = 0;

  const bump = (eventType: string, key: PerTypeCounter): void => {
    const bucket = (byEventType[eventType] ??= {});
    bucket[key] = (bucket[key] ?? 0) + 1;
  };

  const finish = async (input: {
    skipped: boolean;
    reason?: string;
    admissionChecks?: number;
    admissionReason?: string;
  }): Promise<{ result: OutboxDispatchRunResult; admissionChecks: number; admissionReason?: string }> => {
    let queue: Record<string, unknown> | undefined;
    if (!input.skipped && deps.diagnostics) {
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        queue = await Promise.race([
          deps.diagnostics.queueStats(),
          new Promise<undefined>((resolve) => {
            deadlineTimer = setTimeout(() => resolve(undefined), QUEUE_STATS_DEADLINE_MS);
          }),
        ]);
        if (queue === undefined) logger.warn("[outbox-dispatch] queue_stats_failed", "deadline_exceeded");
      } catch (error) {
        logger.warn("[outbox-dispatch] queue_stats_failed", safeMessage(error));
      } finally {
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      }
    }
    observe("finished", counters.processed);
    return {
      result: {
        ok: true,
        checked: counters.claimed,
        updated: counters.processed,
        failures: counters.retried + counters.discarded + markErrors,
        skipped: input.skipped,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...counters,
        runMs: clock.now() - startedAt,
        byEventType,
        discardedEventIds,
        ...(markErrors > 0 ? { markErrors } : {}),
        ...(deps.configRevision !== undefined ? { configRevision: deps.configRevision } : {}),
        ...(queue !== undefined ? { queue } : {}),
      },
      admissionChecks: input.admissionChecks ?? 0,
      ...(input.admissionReason !== undefined ? { admissionReason: input.admissionReason } : {}),
    };
  };

  const applyMarkFailed = async (
    row: OutboxEventRow,
    claimToken: string,
    outcome: "retry" | "discard" | "snooze",
    reason: string,
    benign = false,
  ): Promise<"failed" | "discarded" | "snoozed" | "missed" | "error"> => {
    try {
      const { status } = await store.markFailed({
        eventId: row.id,
        claimToken,
        error: reason,
        outcome,
        baseDelaySeconds: config.backoffBaseSeconds,
        maxDelaySeconds: config.backoffCapSeconds,
        maxAttempts: config.maxAttempts,
        snoozeSeconds: config.snoozeSeconds,
      });
      if (status === "failed") {
        counters.retried += 1;
        bump(row.event_type, "retried");
      } else if (status === "discarded") {
        counters.discarded += 1;
        bump(row.event_type, "discarded");
        if (discardedEventIds.length < DISCARDED_EVENT_IDS_CAP) discardedEventIds.push(row.id);
        // Benign discard = expected terminal drop (deleted aggregate): same tag, logged at warn not error so it does not read as a failure.
        const payload = { eventId: row.id, eventType: row.event_type, aggregateId: row.aggregate_id, attempts: row.attempts, reason, ...(benign ? { benign: true } : {}) };
        (benign ? logger.warn : logger.error)("[outbox-dispatch] event_discarded", JSON.stringify(payload));
      } else if (status === "missed") {
        counters.leaseLost += 1;
        bump(row.event_type, "leaseLost");
        logger.warn("[outbox-dispatch] outbox_lease_lost", row.id);
      } else {
        counters.snoozed += 1;
        bump(row.event_type, "snoozed");
      }
      return status;
    } catch (error) {
      markErrors += 1;
      logger.error("[outbox-dispatch] mark_failed_error", row.id, safeMessage(error));
      return "error";
    }
  };

  const safeReleaseUnprocessed = async (items: ClaimedItem[], delaySeconds: number): Promise<void> => {
    if (items.length === 0) return;
    try {
      counters.released += await store.releaseUnprocessed(items, delaySeconds);
    } catch (error) {
      markErrors += 1;
      logger.error("[outbox-dispatch] release_unprocessed_failed", safeMessage(error));
    }
  };

  const allowlist = [...registry.keys()];
  if (allowlist.length === 0) {
    return finish({ skipped: true, reason: "outbox_registry_empty", admissionChecks: 0 });
  }

  const snoozeScope = config.snoozeScope ?? "all";
  const snoozedEventTypes = new Set<string>();
  const seen = new Set<string>();
  let circuitBroken = false;
  let admissionChecks = 0;
  let admissionReason: string | undefined;

  drain: while (clock.now() - startedAt < config.softBudgetMs) {
    const remainingRunBudget = config.maxEventsPerRun !== undefined
      ? config.maxEventsPerRun - counters.claimed
      : undefined;
    if (remainingRunBudget !== undefined && remainingRunBudget <= 0) break;

    if (deps.beforeBatch) {
      const gate = await deps.beforeBatch();
      admissionChecks += 1;
      if (!gate.allowed) {
        admissionReason = gate.reason.trim() || "admission_refused";
        break;
      }
    }

    const effectiveBatchSize = remainingRunBudget !== undefined
      ? Math.min(config.batchSize, remainingRunBudget)
      : config.batchSize;

    const activeAllowlist = snoozedEventTypes.size === 0
      ? allowlist
      : allowlist.filter((eventType) => !snoozedEventTypes.has(eventType));
    if (activeAllowlist.length === 0) {
      circuitBroken = true;
      break;
    }

    // In event_type scope, omit snoozed types from knownEventTypes too so
    // outbox_claim_batch's per-aggregate ordering barrier never lets a newer
    // event on the same aggregate overtake an older snoozed event.
    const activeKnownEventTypes = snoozedEventTypes.size === 0 || deps.knownEventTypes === undefined
      ? deps.knownEventTypes
      : deps.knownEventTypes.filter((eventType) => !snoozedEventTypes.has(eventType));

    const outcome = await deps.claimBatch({
      eventTypes: activeAllowlist,
      knownEventTypes: activeKnownEventTypes,
      batchSize: effectiveBatchSize,
      visibilitySeconds: config.visibilitySeconds,
      maxAttempts: config.maxAttempts,
    });
    if (deps.admissionGuarded) admissionChecks += 1;

    if (outcome.kind === "refused") {
      admissionReason = outcome.reason.trim() || "admission_refused";
      break;
    }
    if (outcome.kind === "empty") break;
    const claimed: OutboxEventRow[] = outcome.rows;
    if (claimed.length === 0) break;
    counters.batches += 1;
    counters.claimed += claimed.length;
    observe("claimed", claimed.length);

    // RETURNING order is unspecified — re-establish (created_at, id) order.
    const batch = [...claimed].sort(compareByCreatedAtThenId);
    let unstarted: UnstartedItem[] = [];
    const skippedIndices = new Set<number>();
    const unstartedAggregatesInBatch = new Set<string>();
    let hitSoftBudget = false;
    let batchProgressed = 0;

    for (let index = 0; index < batch.length; index += 1) {
      if (skippedIndices.has(index)) continue;
      const row = batch[index];
      const claimToken = row.metadata?.claimToken;
      if (typeof claimToken !== "string" || claimToken.length === 0) {
        counters.leaseLost += 1;
        bump(row.event_type, "leaseLost");
        logger.error("[outbox-dispatch] missing_claim_token", row.id);
        continue;
      }

      if (seen.has(row.id)) {
        // An in-process aborted orphan may still race — never re-execute in-run.
        await safeReleaseUnprocessed(
          [{ eventId: row.id, claimToken }],
          config.backoffBaseSeconds,
        );
        counters.duplicateInRun += 1;
        bump(row.event_type, "duplicateInRun");
        continue;
      }
      seen.add(row.id);

      const handler = registry.get(row.event_type);
      if (!handler) {
        if ((await applyMarkFailed(row, claimToken, "retry", "outbox_handler_missing")) === "discarded") {
          batchProgressed += 1;
        }
        continue;
      }

      const rowAggregateKey = aggregateKeyOf(row);
      const elapsed = clock.now() - startedAt;
      if (elapsed + handler.timeoutMs + MARK_MARGIN_MS > config.softBudgetMs || unstartedAggregatesInBatch.has(rowAggregateKey)) {
        hitSoftBudget = true;
        unstartedAggregatesInBatch.add(rowAggregateKey);
        unstarted.push({ eventId: row.id, claimToken, eventType: row.event_type, aggregateKey: rowAggregateKey });
        continue;
      }

      const outcome = await executeHandler(handler, row);

      if (outcome.kind === "processed") {
        try {
          const { applied } = await store.markProcessed({
            eventId: row.id,
            claimToken,
            metadata: outcome.detail,
          });
          if (applied) {
            counters.processed += 1;
            batchProgressed += 1;
            bump(row.event_type, "processed");
          } else {
            counters.leaseLost += 1;
            bump(row.event_type, "leaseLost");
            logger.warn("[outbox-dispatch] outbox_lease_lost", row.id);
          }
        } catch (error) {
          markErrors += 1;
          logger.error("[outbox-dispatch] mark_processed_failed", row.id, safeMessage(error));
        }
        continue;
      }

      if (outcome.kind === "snooze") {
        const snoozeCount = Number(row.metadata?.snoozeCount) || 0;
        if (snoozeCount >= config.maxSnoozes) {
          // Liveness bound: a misclassified permanent error must not snooze
          // forever — consume an attempt instead. No circuit-break.
          if (
            (await applyMarkFailed(
              row,
              claimToken,
              "retry",
              `snooze_budget_exhausted:${outcome.reason}`,
            )) === "discarded"
          ) {
            batchProgressed += 1;
          }
          continue;
        }
        await applyMarkFailed(row, claimToken, "snooze", outcome.reason);
        if (snoozeScope === "event_type") {
          snoozedEventTypes.add(row.event_type);
          const blockedAggregates = new Set<string>([rowAggregateKey]);
          const hasRemainingActiveTypes = allowlist.some((eventType) => !snoozedEventTypes.has(eventType));
          if (!hasRemainingActiveTypes) {
            const remainder: ClaimedItem[] = unstarted.map(({ eventId, claimToken: token }) => ({ eventId, claimToken: token }));
            for (let rest = index + 1; rest < batch.length; rest += 1) {
              if (skippedIndices.has(rest)) continue;
              const restToken = batch[rest].metadata?.claimToken;
              if (typeof restToken === "string" && restToken.length > 0) {
                remainder.push({ eventId: batch[rest].id, claimToken: restToken });
              }
            }
            await safeReleaseUnprocessed(remainder, config.snoozeSeconds);
            circuitBroken = true;
            break drain;
          }

          // Release only tail-gated rows of the snoozed type and later rows
          // belonging to snoozed types or transitively blocked aggregates while
          // keeping earlier healthy tail-gated rows for immediate delay-0 release.
          const toRelease: ClaimedItem[] = [];
          const keptUnstarted: UnstartedItem[] = [];
          for (const item of unstarted) {
            if (snoozedEventTypes.has(item.eventType)) {
              blockedAggregates.add(item.aggregateKey);
              toRelease.push({ eventId: item.eventId, claimToken: item.claimToken });
            } else {
              keptUnstarted.push(item);
            }
          }
          unstarted = keptUnstarted;
          for (let rest = index + 1; rest < batch.length; rest += 1) {
            if (skippedIndices.has(rest)) continue;
            const candidate = batch[rest];
            const candidateAgg = aggregateKeyOf(candidate);
            if (snoozedEventTypes.has(candidate.event_type) || blockedAggregates.has(candidateAgg)) {
              blockedAggregates.add(candidateAgg);
              skippedIndices.add(rest);
              const restToken = candidate.metadata?.claimToken;
              if (typeof restToken === "string" && restToken.length > 0) {
                toRelease.push({ eventId: candidate.id, claimToken: restToken });
              }
            }
          }
          await safeReleaseUnprocessed(toRelease, config.snoozeSeconds);
          continue;
        }
        // Circuit-break: the provider is down — refund everything still
        // claimed (tail-gated rows included) and stop hammering it.
        const remainder: ClaimedItem[] = unstarted.map(({ eventId, claimToken: token }) => ({ eventId, claimToken: token }));
        for (let rest = index + 1; rest < batch.length; rest += 1) {
          const restToken = batch[rest].metadata?.claimToken;
          if (typeof restToken === "string" && restToken.length > 0) {
            remainder.push({ eventId: batch[rest].id, claimToken: restToken });
          }
        }
        await safeReleaseUnprocessed(remainder, config.snoozeSeconds);
        circuitBroken = true;
        break drain;
      }

      if ((await applyMarkFailed(row, claimToken, outcome.kind, outcome.reason, outcome.kind === "discard" && outcome.benign === true)) === "discarded") {
        batchProgressed += 1;
      }
    }

    await safeReleaseUnprocessed(
      unstarted.map(({ eventId, claimToken: token }) => ({ eventId, claimToken: token })),
      0,
    );
    if (unstarted.length > 0 || hitSoftBudget) break;
    if (claimed.length < effectiveBatchSize && !(deps.continueOnProgress && batchProgressed > 0)) break;
  }

  const skipped = admissionReason !== undefined && counters.batches === 0;
  const reason = circuitBroken ? "provider_outage" : admissionReason;
  return finish({
    skipped,
    ...(reason !== undefined ? { reason } : {}),
    admissionChecks,
    ...(admissionReason !== undefined ? { admissionReason } : {}),
  });
}

function aggregateKeyOf(row: Pick<OutboxEventRow, "aggregate_type" | "aggregate_id">): string {
  return `${row.aggregate_type}\0${row.aggregate_id}`;
}

function compareByCreatedAtThenId(a: OutboxEventRow, b: OutboxEventRow): number {
  if (a.created_at < b.created_at) return -1;
  if (a.created_at > b.created_at) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function safeMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, SAFE_MESSAGE_MAX_CHARS);
}
