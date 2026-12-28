import { createPostgresRenewalStore } from "./postgresRenewalStore.js";
import type { NativeRenewalCodec, SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { createPostgresRetryLifecycleBinding } from "./postgresRetryStore.js";
import { createPostgresStockWaitStore } from "./postgresStockWaitStore.js";
import { createSubscriptionServices, NATIVE_SUBSCRIPTION_CAPABILITIES } from "./services.js";
import { correlatedLogicalCycle, isRenewalTaxDeferralCapExceeded, isRenewalTaxQuoteExpired, runOneAutomaticSubscriptionRenewal } from "./automaticRenewal.js";
import type { AutomaticRenewalRunDeps, AutomaticRenewalRunResult } from "./automaticRenewal.js";
import { automaticRenewalResult, normalizeRenewalConcurrency, refuseRenewalBeforePayment, runRenewalBatchRows } from "./automaticRenewalExecution.js";
import type { RenewalDue, RenewalDynamicTaxPort, RenewalFrozenSnapshot, RenewalSettlementPort } from "./contracts/renewal.js";
import type { SubscriptionCapabilities } from "./contracts/commands.js";
import type { ReadinessReport, RequiredSchema } from "@openlup/core/readiness";
import { withNativeDeliveryAlignmentRenewalAdmission } from "./postgresDeliveryAlignmentStore.js";
import { createNativeRetryDriver, type NativeRetryDriverOptions } from "./nativeRetryDriver.js";
import { nativeSubscriptionSchema } from "./nativeSubscriptionSchema.js";
import { unskippedPage, type SkipSubscription } from "./skippedSubscriptions.js";
import { createPostgresStockWaitScheduler } from "./postgresStockWaitScheduler.js";

/** Explicit native selection under a host-owned population lease; construction mounts nothing. */
export function createNativeSubscriptionBinding(input: {
  enabled?: boolean;
  batchLimit?: number;
  /** Include safe retry row reason codes in the job result. */
  retryDiagnostics?: boolean;
  /** Optional bounded concurrency for normal due renewals (default `1`, max `16`). Requires a pool-backed executor when `> 1`. */
  concurrency?: number;
  population: string;
  executor: SubscriptionQueryExecutor;
  withTransaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
  /** Shared durable host lease, also used by any incumbent writer for this population. */
  withRunLease<T>(population: string, work: () => Promise<T>): Promise<T | null>;
  codec: NativeRenewalCodec;
  settlement(db: SubscriptionQueryExecutor): RenewalSettlementPort;
  inventory: AutomaticRenewalRunDeps["inventory"];
  paymentRails: AutomaticRenewalRunDeps["paymentRails"];
  /** Explicit provider lifecycle selection; the default sandbox binding stays separate. */
  providerLifecycle?: { failureHandoff: AutomaticRenewalRunDeps["failureHandoff"]; settlement: RenewalSettlementPort };
  policy: AutomaticRenewalRunDeps["policy"];
  /** Optional host check for the original purchase before any fresh charge.
   * Return a safe reason code to defer. Prepared attempts still reconcile. */
  initialPurchaseIssue?: (subscriptionId: string) => Promise<string | null>;
  /** Return true to leave a subscription for another worker. No renewal, stock wait or retry of it is claimed or read back,
   * and it takes no place in the batch. Expired holds and superseded waits are closed as before. */
  skipSubscription?: SkipSubscription;
  /** Optional dynamic tax resolver for net_fixed renewals. */
  dynamicTax?: RenewalDynamicTaxPort;
  retry: Pick<NativeRetryDriverOptions, "readFrozenMandate" | "retryInput" | "payments" | "recoveredTemplate" | "retryCadence" | "freshOperationIds" | "saleRetry">;
  failureTemplate: string; recoveryPath: string | null;
  workerId: string;
  now(): string;
  catalogue: { version: string; migration: string };
  readiness(schema: RequiredSchema): Promise<ReadinessReport>;
}) {
  if (!input.population.trim()) throw new Error("subscription_population_required");
  const concurrency = normalizeRenewalConcurrency(input.concurrency);
  if (concurrency > 1 && typeof (input.executor as { release?: unknown }).release === "function") {
    throw new Error("subscription_renewal_concurrency_requires_pool");
  }
  const schema = nativeSubscriptionSchema(input.catalogue);
  const native = createPostgresRenewalStore(input.executor, input.codec, input.withTransaction);
  const aligned = withNativeDeliveryAlignmentRenewalAdmission({ ...native,
    async buildCycleSnapshots(schedule) {
      const snapshot = await native.buildCycleSnapshots(schedule);
      correlatedLogicalCycle(snapshot); // Refuse ambiguous history before prepare or provider execution.
      return snapshot;
    },
  }, input.executor, input.now);
  const checkPurchase = input.initialPurchaseIssue;
  const store: typeof aligned = !checkPurchase ? aligned : {
    ...aligned,
    async admitDeliveryAlignment(schedule) {
      const admission = await aligned.admitDeliveryAlignment(schedule);
      if (!admission.allowed) return admission;
      const reason = await checkPurchase(schedule.subscriptionId);
      return reason ? { allowed: false, state: "purchase", reason, deferred: true } : admission;
    },
  };
  const stock = createPostgresStockWaitStore({ ...input, codec: input.codec });
  const stockScheduler = createPostgresStockWaitScheduler(input);
  const lifecycle = input.providerLifecycle ?? createPostgresRetryLifecycleBinding({ ...input, retryCadence: input.retry.retryCadence,
    correlate: (wire) => input.codec.decode(wire).cycle,
  });
  const retry = createNativeRetryDriver({ ...input, ...input.retry,
    // The retry driver only reads a mandate when preparing a new attempt.
    async readFrozenMandate(snapshot) {
      const issue = await checkPurchase?.(snapshot.subscriptionId);
      if (issue) throw new Error(issue);
      return input.retry.readFrozenMandate(snapshot);
    },
    decode: input.codec.decode, validateInput: input.policy.validateInput, classifyFailure: input.policy.classifyFailure,
  });
  const capabilities: SubscriptionCapabilities = Object.freeze({ ...NATIVE_SUBSCRIPTION_CAPABILITIES, stockRecovery: "selected",
    ...(input.providerLifecycle ? { preparedAttemptStore: { supported: true as const } } : {}) });
  const deps: AutomaticRenewalRunDeps = { store, settlement: lifecycle.settlement,
    failureHandoff: lifecycle.failureHandoff, paymentRails: input.paymentRails, policy: input.policy,
    ...(input.dynamicTax ? { dynamicTax: input.dynamicTax } : {}),
    ...(input.codec.withTax ? { withTax: input.codec.withTax } : {}),
    workerId: input.workerId, now: input.now,
    inventory: { expireReservations: input.inventory.expireReservations,
      async reserve(request) {
        let snapshot = request.snapshot;
        if (!snapshot) {
          const raw = (await input.executor.query("SELECT identity_key FROM public.subscription_renewal_operations WHERE id=$1::uuid", [request.operationId])).rows[0];
          const operation = raw && await store.readRenewal(String(raw.identity_key));
          if (!operation) throw new Error("subscription_renewal_missing");
          snapshot = operation.cycleSnapshot;
        }
        const result = await stock.admit({ operationId: request.operationId, claimToken: request.claimToken, now: request.now, snapshot });
        return { reserved: !result.waiting, replayed: result.response.replayed === true,
          reservationId: result.response.reservationId == null ? null : String(result.response.reservationId),
          status: result.waiting ? "refused" : "held", reason: result.waiting ? "inventory_unavailable" : null };
      },
    },
  };
  /** The selection moves every row that it returns to the end of the queue. So undo it, and move only the rows that are kept. */
  async function selectStockWaits(skip: SkipSubscription, limit: number, now: string) {
    return input.withTransaction(async db => {
      const bound = { ...input, executor: db, codec: input.codec, withTransaction: <T>(work: (session: SubscriptionQueryExecutor) => Promise<T>) => work(db) };
      const scheduler = createPostgresStockWaitScheduler(bound), bounded = await scheduler.supported();
      await db.query("SAVEPOINT stock_wait_selection");
      const kept = await unskippedPage(limit, skip, async page => {
        const rows = await (bounded ? scheduler.listCandidates(page, now) : createPostgresStockWaitStore(bound).listCandidates({ limit: page, asOf: now }));
        await db.query("ROLLBACK TO SAVEPOINT stock_wait_selection");
        return rows;
      }, row => row.subscriptionId);
      const cases = kept.flatMap(row => row.binding.caseId ?? []);
      const operations = kept.filter(row => row.binding.caseId === null).map(row => input.codec.identity(row.frozenSnapshot));
      if (cases.length) await db.query("UPDATE public.subscription_stock_wait_cases SET last_selected_at=$2::timestamptz WHERE id=ANY($1::uuid[])", [cases, now]);
      if (operations.length) await db.query("UPDATE public.subscription_renewal_operations SET updated_at=$2::timestamptz WHERE identity_key=ANY($1::text[])", [operations, now]);
      return kept;
    });
  }
  function due(snapshot: RenewalFrozenSnapshot): RenewalDue {
    return { ...snapshot, cadenceDays: snapshot.templateSnapshot.cadenceDays, currency: snapshot.pricingSnapshot.currency,
      deliveryAdmission: "allowed", deliveryBlockReason: null };
  }
  const services = createSubscriptionServices({ enabled: input.enabled, capabilities,
    async readiness() {
      const report = await input.readiness(schema);
      return report.state === "ready" ? { kind: "ready" } : { kind: "refused", code: `schema_${report.state}` };
    },
    async run() {
      return input.withRunLease(input.population, async () => {
        const now = input.now(), limit = input.batchLimit ?? 50;
        await deps.inventory.expireReservations({ now, limit: Math.max(limit, 100) }).catch((error: unknown) => {
          // The worker of the skipped subscriptions can be expiring the same reservations just now.
          if (!input.skipSubscription || (error as { code?: unknown } | null)?.code !== "55P03") throw error;
        });
        const retries = await retry.run(now, limit, { diagnostics: input.retryDiagnostics });
        const renewals: AutomaticRenewalRunResult[] = [];
        const seen = new Set<string>();
        const boundedStockWait = await stockScheduler.supported();
        if (boundedStockWait) await stockScheduler.closeStale(limit, now);
        const stockCandidates = input.skipSubscription ? await selectStockWaits(input.skipSubscription, limit, now)
          : boundedStockWait ? await stockScheduler.listCandidates(limit, now) : await stock.listCandidates({ limit, asOf: now });
        for (const candidate of stockCandidates) {
          seen.add(candidate.subscriptionId);
          const snapshot = candidate.frozenSnapshot;
          renewals.push(...await runRenewalBatchRows([due(snapshot)], async () => {
            correlatedLogicalCycle(snapshot);
            const operation = await store.readRenewal(input.codec.identity(snapshot));
            if (!operation) throw new Error("stock_wait_operation_missing");
            if (operation.state === "succeeded" || (operation.state === "refused"
              && operation.terminalReason !== "inventory_unavailable"
              && operation.terminalReason !== "reservation_expired")) {
              return automaticRenewalResult(operation, "terminal_replay", operation.terminalReason);
            }
            // Expired net_fixed tax quotes defer (or refuse at the 72h cap) before stock
            // reacquisition so ATP holds are never acquired or re-extended while deferred.
            if (snapshot.pricingSnapshot.pricingMode === "net_fixed") {
              const expiresAt = snapshot.pricingSnapshot.taxCalculationExpiresAt;
              if (!expiresAt || isRenewalTaxQuoteExpired(expiresAt, now)) {
                if (!isRenewalTaxDeferralCapExceeded(snapshot.scheduledInstant, now)) {
                  return { subscriptionId: snapshot.subscriptionId, operationId: operation.operationId, identityKey: operation.identityKey, replayed: false, status: "deferred", reason: "tax_calculation_expired" };
                }
                let targetOperation = operation;
                if (operation.state !== "refused") {
                  const claimed = await store.claimDue({ snapshot, workerId: input.workerId, now });
                  if (claimed.state === "succeeded" || claimed.state === "refused") {
                    return automaticRenewalResult(claimed, "terminal_replay", claimed.terminalReason);
                  }
                  if (!claimed.acquired) {
                    return automaticRenewalResult(claimed, "lease_active", claimed.reason);
                  }
                  targetOperation = claimed;
                }
                return refuseRenewalBeforePayment({ store, operation: targetOperation, reason: "tax_deferral_cap_exceeded", occurredAt: now });
              }
            }
            // Static and delivery admission precede stock reacquisition too.
            const admission = await store.admitDeliveryAlignment({ ...snapshot, occurredAt: now });
            if (!admission.allowed) {
              return { subscriptionId: snapshot.subscriptionId, operationId: operation.operationId, identityKey: operation.identityKey, replayed: false, status: "deferred", reason: admission.reason };
            }
            const admissionResult = await stock.admit({ operationId: operation.operationId, claimToken: operation.claimToken,
              snapshot, recovery: candidate.binding, now });
            if (admissionResult.waiting) {
              return { subscriptionId: snapshot.subscriptionId, operationId: operation.operationId, identityKey: operation.identityKey, replayed: false, status: "deferred", reason: "inventory_unavailable" };
            }
            const claimed = input.codec.readback(admissionResult.response);
            if (!claimed.acquired) return { subscriptionId: snapshot.subscriptionId, operationId: claimed.operationId, identityKey: claimed.identityKey, replayed: claimed.replayed, status: "lease_active", reason: claimed.reason };
            // Stock admission already acquired this exact generation and secured inventory.
            // Reuse the claimed snapshot, delivery admission and reservation without re-querying.
            return runOneAutomaticSubscriptionRenewal({
              ...deps,
              store: {
                ...store,
                buildCycleSnapshots: async () => claimed.cycleSnapshot,
                claimDue: async () => claimed,
                admitDeliveryAlignment: async () => admission,
              },
              inventory: {
                ...deps.inventory,
                reserve: async () => ({
                  reserved: true,
                  replayed: admissionResult.response.replayed === true,
                  reservationId: admissionResult.response.reservationId == null ? null : String(admissionResult.response.reservationId),
                  status: "held",
                  reason: null,
                }),
              },
            }, due(snapshot), now);
          }, deps.policy));
        }
        const normalDue = (await unskippedPage(limit, input.skipSubscription,
          page => stock.listNormalDue({ limit: page, asOf: now }), row => row.subscriptionId)).filter(row => !seen.has(row.subscriptionId));
        renewals.push(...await runRenewalBatchRows(normalDue, row => runOneAutomaticSubscriptionRenewal(deps, row, now), deps.policy, { concurrency }));
        return { retries, renewals };
      });
    },
  });
  return { services, schema,
    /** Commit native shipment admission and the wait transition on one connection. */
    async admitStockWaitShipment(request: {
      caseId: string;
      orderId: string;
      portKey: string;
      /** Supply createPostgresFulfillmentShipmentSpinePort. Only local transactional work is allowed. */
      shipmentPort(db: SubscriptionQueryExecutor, options: { portKey: string }): {
        createShipment(command: { orderId: string; idempotencyKey: string; requestedAt: string }): Promise<{
          shipmentId: string; orderId: string; status: string; replayed: boolean;
        }>;
      };
    }) {
      const state = await services.readiness();
      if (state.kind !== "ready") return state;
      return input.withTransaction(async db => {
        const row = (await db.query(`SELECT c.id, o.id AS order_id FROM public.subscriptions s
          JOIN public.subscription_stock_wait_cases c ON c.subscription_id=s.id AND c.client_id=s.client_id
          JOIN public.commerce_orders o ON o.renewal_operation_id=c.renewal_operation_id
            AND o.client_id=c.client_id AND o.renewal_operation_fingerprint=c.fingerprint
          WHERE c.id=$1::uuid AND o.id=$2::uuid AND c.state IN ('stock_secured','resumed')
          FOR UPDATE OF s`, [request.caseId, request.orderId])).rows[0];
        if (!row) throw new Error("stock_wait_shipment_mismatch");
        const orderId = String(row.order_id);
        const shipment = await request.shipmentPort(db, { portKey: request.portKey })
          .createShipment({ orderId, idempotencyKey: `stock-wait:${row.id}`, requestedAt: input.now() });
        const bound = createPostgresStockWaitStore({ ...input, executor: db, withTransaction: work => work(db) });
        const resumed = await bound.markResumed(orderId);
        if (shipment.orderId !== orderId || resumed?.state !== "resumed" || resumed.caseId !== row.id || resumed.fulfillmentRef !== shipment.shipmentId) {
          throw new Error("stock_wait_shipment_mismatch");
        }
        return { ...shipment };
      });
    },
    /** Called only after the host's actual paid-realization admission, never on stock arrival alone. */
    async realizationAdmitted(orderId: string) {
      const state = await services.readiness();
      return state.kind === "ready" ? stock.markResumed(orderId) : state;
    },
  };
}
