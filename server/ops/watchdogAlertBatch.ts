import {
  createBatchedWatchdogAlertUpsert,
  type WatchdogAlertBatchOutcome,
} from "@openlup/platform/operations/server";
import type { AlertChannel, AlertDecision } from "../../src/domains/platform/observabilityContracts.js";
import type { AlertLedgerPort } from "../../src/domains/platform/observabilityPorts.js";

export type BatchCapableAlertLedgerPort = AlertLedgerPort & {
  upsertOpenAlerts?: (
    inputs: readonly { decision: AlertDecision; now: Date }[],
  ) => Promise<readonly WatchdogAlertBatchOutcome[]>;
};

type DetachedUpsertInput = {
  decision: AlertDecision;
  now: Date;
};

/**
 * Wrap an alert ledger port so concurrent watchdog admissions within a microtask
 * are flushed in bounded batches without dropping individual alerts on failure.
 */
export function createBatchedAlertLedgerPort(
  ledgerPort: BatchCapableAlertLedgerPort,
): AlertLedgerPort {
  const upsertOpenAlert = createBatchedWatchdogAlertUpsert<DetachedUpsertInput, AlertChannel>({
    prepare(decision, now) {
      return {
        decision: {
          ...decision,
          channels: [...decision.channels],
          payload: { ...decision.payload },
        },
        now: new Date(now.getTime()),
      };
    },
    async persist(inputs) {
      if (ledgerPort.upsertOpenAlerts) {
        return ledgerPort.upsertOpenAlerts(inputs);
      }
      const settled = await Promise.allSettled(
        inputs.map(({ decision, now }) => ledgerPort.upsertOpenAlert(decision, now)),
      );
      return settled.map((result, index) => (
        result.status === "fulfilled"
          ? { index, kind: "persisted", alert: result.value }
          : { index, kind: "failed", error: result.reason }
      ));
    },
  });

  return {
    listOpenAlerts: () => ledgerPort.listOpenAlerts(),
    upsertOpenAlert,
    resolveAlert: (dedupeKey, now) => ledgerPort.resolveAlert(dedupeKey, now),
    recordNotification: (alertId, outcome, now, schedule) =>
      ledgerPort.recordNotification(alertId, outcome, now, schedule),
  };
}
