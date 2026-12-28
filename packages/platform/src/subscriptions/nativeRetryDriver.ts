import { PAYMENT_FAILURE_CLASSES, failureClassDecision } from "@openlup/core/payment";
import type { CycleRetryCadence } from "@openlup/core/subscription";
import { nativeInstant } from "./nativeInstant.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { unskippedPage, type SkipSubscription } from "./skippedSubscriptions.js";
import { createPostgresRetryStore, retryRowUpdatedAt } from "./postgresRetryStore.js";
import type { NativeRetryFailure, NativeRetryPreparation, NativeRetryRow, NativeRetryRequest } from "./postgresRetryStore.js";
import type { RenewalExecutionRequest, RenewalFrozenSnapshot, RenewalPaymentEvidence, RenewalPaymentRail } from "./contracts/renewal.js";

const automaticClasses: readonly string[] = PAYMENT_FAILURE_CLASSES.filter(code => {
  const decision = failureClassDecision(code);
  return decision.retryAllowed && (decision.retryProfile === "standard" || decision.retryProfile === "delayed");
});
const decisionEligible = `(CASE public.subscription_retry_decision(o.id,$1::timestamptz)->>'route'
  WHEN 'retry' THEN o.failure_class IN ('soft_retryable','soft_retry_delayed') AND o.retry_attempt BETWEEN 1 AND 3
  WHEN 'authorized' THEN coalesce(o.failure_class,'') NOT IN ('sca_required','fix_and_retry_customer_action')
  ELSE false END)`;
// A predecessor cannot verify signed classifications or freeze a replacement
// against the full refusal history. Leave those obligations for the SQL upgrade.
const predecessorEligible = `o.retry_attempt<4 AND coalesce(o.failure_class,'')=ANY($3::text[])
  AND (o.failure_class<>'soft_retry_delayed' OR o.next_retry_at>=o.failed_at+(ARRAY[24,72,168])[o.retry_attempt]*interval '1 hour')
  AND o.failure_reason IS DISTINCT FROM 'provider_webhook_failed'
  AND NOT EXISTS (SELECT FROM public.subscription_retry_receipts h WHERE h.obligation_id=o.id AND h.kind='failure'
    AND (h.input->>'failureClass' IN ('hard_do_not_retry','mandate_dead') OR h.input->>'reason'='provider_webhook_failed'))
  AND (NOT public.subscription_method_uses_recorded_refs(o.subscription_id) OR
    (public.subscription_method_chargeable_unattended(o.subscription_id,$1::timestamptz)
     AND (public.payment_method_recovery_authority_read(o.method_recovery_authority_id)->>'retry_attempt')::integer
       IS DISTINCT FROM o.retry_attempt))`;

export type NativeRetryDiagnosticReason =
  | "provider_pending"
  | "provider_evidence_unavailable"
  | "provider_attempt_missing"
  | "provider_capture_manual_review"
  | "provider_money_mismatch"
  | "prepared_receipt_missing"
  | "prepared_attempt_mismatch"
  | "prepared_timeout_escalated"
  | "recovery_requires_review"
  | "retry_row_failed";

/** Emitted when a prepared retry attempt remains unresolved past `preparedTimeoutMs`. */
export interface NativeRetryPreparedEscalationAlert {
  operationId: string;
  obligationId: string;
  attemptSequence: number;
  preparedAt: string;
  escalatedAt: string;
  reason: NativeRetryDiagnosticReason;
}

export interface NativeRetryDriverOptions {
  /** Trusted timing only; cannot alter terminating failure classes. */
  retryCadence?: Pick<CycleRetryCadence, "backoffHours">;
  /** Use the mounted job population when multiple scheduling scopes share a database. */
  population?: string;
  /** Canonical renewal operation UUIDs admitted by the host for fresh attempts.
   * Snapshot on each run. Restriction leaves readback and failure propagation active. */
  freshOperationIds?: ReadonlySet<string>;
  /** Trusted US test sale policy. Requires an explicit freshOperationIds set.
   * Keep the exact database lease only for this invocation of the ordinary provider rail. */
  saleRetry?: {
    digest: string;
    execute(input: RenewalExecutionRequest, deadline: string): ReturnType<RenewalPaymentRail["execute"]>;
  };
  /** Return true to leave a subscription for another worker. Its attempts are neither started nor read back. */
  skipSubscription?: SkipSubscription;
  /** Elapsed ms after prepare before an unresolved prepared attempt escalates out of polling (default: 15m). */
  preparedTimeoutMs?: number;
  /** Optional elapsed ms before an acknowledged `provider_pending` attempt escalates (unset keeps long-running async polling active). */
  pendingTimeoutMs?: number;
  /** Reports a timed-out prepared attempt after SQL confirms escalation. A driver that detected a predecessor without that function reports the timeout locally. Deduplicate deliveries by obligation and attempt sequence. */
  onPreparedEscalation?: (alert: NativeRetryPreparedEscalationAlert) => Promise<void> | void;
  executor: SubscriptionQueryExecutor;
  withTransaction<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
  decode(snapshot: Record<string, unknown>): RenewalFrozenSnapshot;
  /** Trusted host correlation and frozen mandate, not mutable future terms. */
  readFrozenMandate(snapshot: RenewalFrozenSnapshot): Promise<{ authorized: boolean; authorizationRef: string; paymentMethodRef: string; methodEvidenceRef?: string }>;
  retryInput(snapshot: RenewalFrozenSnapshot, row: NativeRetryRow): RenewalExecutionRequest;
  validateInput(input: RenewalExecutionRequest): void;
  payments: {
    execute: RenewalPaymentRail["execute"];
    /** Read the payment owner's exact prepared attempt; never settle through purchase ingress. */
    readOutcome(preparation: NativeRetryPreparation, snapshot: RenewalFrozenSnapshot): Promise<RenewalPaymentEvidence & {
      sourceEvidence?: { sourceKind: "accepted_event" | "reconciliation_read"; sourceReference: string;
        observedStatus: string; observedAt: string; payloadFingerprint: string; attemptRef: string };
    }>;
  };
  failureTemplate: string; recoveredTemplate: string; recoveryPath: string | null;
  classifyFailure(reason: string): string;
}

/** Internal value matcher; not re-exported by a package entry. */
export function canonicalUuid(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;
  if (!/^[\da-f]{4}(?:-?[\da-f]{4}){7}$/i.test(raw)) return null;
  const hex = raw.replaceAll("-", "").toLowerCase();
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export function createNativeRetryDriver(options: NativeRetryDriverOptions) {
  const preparedTimeoutMs = options.preparedTimeoutMs ?? 15 * 60 * 1000;
  if (!Number.isFinite(preparedTimeoutMs) || preparedTimeoutMs <= 0) {
    throw new Error("subscription_retry_prepared_timeout_invalid");
  }
  const pendingTimeoutMs = options.pendingTimeoutMs;
  if (pendingTimeoutMs !== undefined && (!Number.isFinite(pendingTimeoutMs) || pendingTimeoutMs <= 0)) {
    throw new Error("subscription_retry_pending_timeout_invalid");
  }
  const store = createPostgresRetryStore(options.executor, options.retryCadence);
  async function propagateFailure(operationId: string, key: string, input: NativeRetryFailure) {
    return options.withTransaction(async db => {
      // Serialize with SQL's subscription -> operation order. The receipt/case
      // observation and optional propagation are one transaction.
      await db.query(`SELECT id FROM public.subscriptions WHERE id=(SELECT subscription_id
        FROM public.subscription_renewal_operations WHERE id=$1::uuid) FOR UPDATE`, [operationId]);
      const retry = createPostgresRetryStore(db, options.retryCadence);
      const recorded = (await db.query(`SELECT r.receipt_key,r.input,
        public.payment_provider_retry_failure_recorded(o.settlement_intent_id,r.receipt_key,
          r.input->>'paymentAttemptId') AS attributed
        FROM public.subscription_retry_obligations o
        JOIN public.subscription_retry_receipts r ON r.obligation_id=o.id AND r.kind='failure'
        WHERE o.renewal_operation_id=$1::uuid AND r.attempt_sequence=$2::integer
          AND r.input ? 'paymentAttemptId'`, [operationId, input.attemptSequence])).rows[0] as { receipt_key: string; input: NativeRetryFailure; attributed: boolean } | undefined;
      if (recorded && (recorded.attributed !== true
        || recorded.input.logicalCycleNumber !== input.logicalCycleNumber
        || recorded.input.evidenceKey !== input.evidenceKey || recorded.input.externalRef !== input.externalRef)) {
        throw new Error("subscription_retry_provider_failure_mismatch");
      }
      // Provider application already owns this rung and financial transition.
      // Replay its immutable input/key; attributed case handoff has another owner.
      const failureKey = recorded ? String(recorded.receipt_key) : key;
      const prior = await retry.failureProgress(operationId, failureKey);
      const obligation = await retry.applyFailure(operationId, failureKey, recorded ? recorded.input : input);
      const progress = await retry.failureProgress(operationId, failureKey);
      if (!recorded && !progress.caseAdvanced) await retry.openCase(operationId, options.failureTemplate, options.recoveryPath);
      return { obligation, replayed: prior.replayed, caseAdvanced: progress.caseAdvanced };
    });
  }
  // Reserve only the selected generation. A malformed receipt still needs a
  // deadline so another prepared row can run.
  async function claimReadback(executor: SubscriptionQueryExecutor, obligationId: string, attemptSequence: number, now: string) {
    const claimed = await executor.query(`SELECT public.subscription_retry_job_claim_readback(
      $1::uuid,$2::integer,$3::timestamptz)::text AS deadline`, [obligationId, attemptSequence, now]);
    return typeof claimed.rows[0]?.deadline === "string" ? claimed.rows[0].deadline : null;
  }
  async function ownsReadback(prepared: NativeRetryPreparation, deadline: string, saleHandoff = false) {
    // A slow dispatcher can outlive its lease. The deadline identifies its
    // claim because the next claimant must use a later as-of time.
    // A terminal transition can leave the same deadline in place.
    const live = saleHandoff ? ` AND clock_timestamp() < $3::timestamptz
      AND EXISTS (SELECT FROM public.subscription_retry_obligations
        WHERE id=$1::uuid AND attempt_sequence=$2::integer AND state='prepared')` : "";
    return (await options.executor.query(`SELECT public.subscription_retry_job_current_deadline(
      $1::uuid,$2::integer)=$3::timestamptz${live} AS owned`, [prepared.obligationId, prepared.attemptSequence, deadline])).rows[0]?.owned === true;
  }
  const configured = options.saleRetry;
  const profile = configured && options.freshOperationIds && typeof configured.execute === "function"
    && typeof configured.digest === "string" && /^[a-f0-9]{64}$/u.test(configured.digest)
    ? { digest: configured.digest, execute: configured.execute.bind(configured) } : null;
  let saleInstalled = false;
  let queueInstalled = false;
  let decisionInstalled = false;
  let escalationInstalled = false;
  async function probe() {
    // A native driver can also operate against a supported predecessor. Retain
    // a positive probe for this binding and recheck after a forward migration.
    const schema = (await options.executor.query(`SELECT
    to_regprocedure('public.subscription_retry_job_candidates(timestamp with time zone,integer,text)') IS NOT NULL
    AND to_regprocedure('public.subscription_retry_job_claim_readback(uuid,integer,timestamp with time zone)') IS NOT NULL
    AND to_regprocedure('public.subscription_retry_job_current_deadline(uuid,integer)') IS NOT NULL AS installed,
    to_regprocedure('public.subscription_retry_decision(uuid,timestamp with time zone,text)') IS NOT NULL AS decision_installed,
    to_regprocedure('public.renewal_sale_retry(uuid,text,jsonb)') IS NOT NULL
      AND to_regprocedure('public.renewal_sale_dispatch(uuid,uuid,uuid,text,timestamp with time zone)') IS NOT NULL AS sale_installed`,
    )).rows[0];
    queueInstalled = schema?.installed === true;
    decisionInstalled = schema?.decision_installed === true;
    saleInstalled = queueInstalled && decisionInstalled && schema?.sale_installed === true;
  }
  async function select(now: string, limit: number, fresh: ReadonlySet<string> | undefined): Promise<Record<string, unknown>[]> {
    // Classify before limiting. Prepared reconciliation must never consume the
    // fresh queue, even when the caller can process only one row per invocation.
    const queued = queueInstalled;
    const sale = saleInstalled && fresh ? profile : null;
    const population = sale ? `sale-retry:${sale.digest}` : options.population ?? "native";
    const selected = !queued ? [] : decisionInstalled
      ? (await options.executor.query(`SELECT * FROM public.subscription_retry_job_candidates(
      $1::timestamptz,$2::integer,$3::text)`, [now, limit, population])).rows
      : (await options.executor.query(`SELECT q.*,CASE WHEN q.state='waiting' THEN
          (SELECT ${predecessorEligible} FROM public.subscription_retry_obligations o WHERE o.id=q.id) END AS eligible
        FROM (SELECT * FROM public.subscription_retry_job_candidates($1::timestamptz,$2::integer,$4::text)) q`, [now, limit, automaticClasses, population])).rows;
    // Preserve the queue's lane turns and prepared leases. Refill slots
    // occupied by blocked waiting rows from a filtered, bounded waiting query.
    const rows = selected.filter(raw => raw.failure_propagation_pending || (raw.eligible !== false
      && (!fresh || raw.state === "prepared" || fresh.has(String(raw.renewal_operation_id)))));
    if (!queued || rows.length < selected.length) {
      // The current decision replaces the predecessor's $3 failure-class list.
      const values: unknown[] = [now, limit - rows.length, automaticClasses, queued, selected.map(row => row.id)];
      let eligible = predecessorEligible;
      if (fresh && decisionInstalled) {
        eligible = `${decisionEligible} AND o.renewal_operation_id=ANY($3::uuid[])`;
        values[2] = [...fresh];
      } else if (fresh) {
        eligible += " AND o.renewal_operation_id=ANY($6::uuid[])";
        values.push([...fresh]);
      }
      // A blocked earlier row must not hide an admitted sale at batch size one.
      const gross = "COALESCE(op.cycle_snapshot->'pricingSnapshot'->>'pricingMode','gross_fixed')<>'net_fixed'";
      const saleSlot = sale ? `OR (NOT (${gross}) AND o.state='waiting' AND o.next_retry_at<=$1::timestamptz
        AND o.renewal_operation_id=ANY($3::uuid[])
        AND public.subscription_retry_decision(o.id,$1::timestamptz)->'saleRetry'
          @> jsonb_build_object('step','bound','policy',$6::text))` : "";
      if (sale) values.push(sale.digest);
      const extra = await options.executor.query(`SELECT o.*,op.cycle_snapshot,
        latest.receipt_key AS failure_key,latest.input AS failure_input,
        (${gross} AND latest.receipt_key IS NOT NULL
          AND (c.id IS NULL OR COALESCE(c.retry_attempt<(latest.result->>'retry_attempt')::integer,true))) AS failure_propagation_pending,
        prep.receipt_key AS prepare_key,prep.result AS preparation
      FROM public.subscription_retry_obligations o
      JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
      JOIN public.subscription_renewal_operations op ON op.id=o.renewal_operation_id
      JOIN public.subscription_cycles cycle ON cycle.id=o.cycle_id AND cycle.status='payment_pending'
      JOIN public.commerce_settlement_intents intent ON intent.id=o.settlement_intent_id AND intent.status<>'settled'
      LEFT JOIN public.subscription_dunning_cases c ON c.id=o.case_id
      LEFT JOIN LATERAL (SELECT receipt_key,input,result FROM public.subscription_retry_receipts r
        WHERE r.obligation_id=o.id AND r.kind='failure' ORDER BY r.attempt_sequence DESC LIMIT 1) latest ON true
      LEFT JOIN public.subscription_retry_receipts prep ON prep.obligation_id=o.id
        AND prep.kind='prepare' AND prep.attempt_sequence=o.attempt_sequence
      WHERE (o.renewal_quarantined_until IS NULL OR o.renewal_quarantined_until<=$1::timestamptz)
        AND o.id<>ALL($5::uuid[])
        AND ((${gross}
        AND ((NOT $4::boolean AND o.state='prepared')
          OR (o.state='waiting' AND ((o.next_retry_at<=$1::timestamptz
            AND ${eligible})
            OR (latest.receipt_key IS NOT NULL AND (c.id IS NULL OR c.retry_attempt<(latest.result->>'retry_attempt')::integer)))))
        ) ${saleSlot})
      ORDER BY o.next_retry_at NULLS FIRST,o.id LIMIT $2::integer`, values);
      rows.push(...extra.rows);
    }
    return rows;
  }
  async function run(now: string, limit: number, config: { diagnostics?: boolean } = {}) {
    // No wait once it is known, so the copy below shows the operations at the moment of the call.
    if (!decisionInstalled || (profile && !saleInstalled)) await probe();
    // One copy for the whole run, so an operation that is added meanwhile waits for the next one.
    const fresh = options.freshOperationIds && new Set(options.freshOperationIds);
    const rows = await unskippedPage(limit, options.skipSubscription, page => select(now, page, fresh),
      row => (row.cycle_snapshot as { subscriptionId?: unknown }).subscriptionId);
    const queued = queueInstalled;
    const results: { operationId: string; status: string; reason?: NativeRetryDiagnosticReason }[] = [];
    function addResult(operationId: string, status: string, reason?: NativeRetryDiagnosticReason) {
      results.push({ operationId, status, ...(config.diagnostics && reason ? { reason } : {}) });
    }
    async function escalateIfTimedOut(
      operationId: string,
      obligationId: string,
      attemptSequence: number,
      preparedSince: string | null,
      reason: NativeRetryDiagnosticReason,
    ): Promise<boolean> {
      const thresholdMs = reason === "provider_pending" || reason === "provider_evidence_unavailable"
        ? pendingTimeoutMs : preparedTimeoutMs;
      if (thresholdMs === undefined || !preparedSince) return false;
      const nowMs = Date.parse(nativeInstant(now));
      const preparedMs = Date.parse(preparedSince);
      if (!Number.isFinite(nowMs) || !Number.isFinite(preparedMs) || nowMs - preparedMs < thresholdMs) return false;
      const preparedIso = new Date(preparedMs).toISOString();
      // A predecessor may gain the function while this worker is running.
      if (!escalationInstalled) {
        escalationInstalled = (await options.executor.query(
          `SELECT to_regprocedure('public.subscription_retry_job_escalate_prepared(uuid,integer,timestamp with time zone,text)') IS NOT NULL AS installed`,
        )).rows[0]?.installed === true;
      }
      let escalatedAt: string;
      if (escalationInstalled) {
        const escalated = await options.executor.query(
          `SELECT to_char(public.subscription_retry_job_escalate_prepared($1::uuid,$2::integer,$3::timestamptz,$4::text) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS escalated_at`,
          [obligationId, attemptSequence, now, reason],
        );
        // SKIP LOCKED or a stale attempt can leave the ordinary readback lease in place.
        const recordedAt = escalated.rows[0]?.escalated_at;
        if (typeof recordedAt !== "string") return false;
        escalatedAt = recordedAt;
      } else {
        // Predecessor schemas only support the local timeout notification.
        escalatedAt = nativeInstant(now);
      }
      await options.onPreparedEscalation?.({ operationId, obligationId, attemptSequence, preparedAt: preparedIso, escalatedAt, reason });
      addResult(operationId, "prepared_timeout_escalated", "prepared_timeout_escalated");
      return true;
    }
    for (const raw of rows) {
      const operationId = String(raw.renewal_operation_id);
      let inPrepared = false;
      let preparedSince: string | null = typeof raw.updated_at === "string" ? raw.updated_at : null;
      let attemptSeqForEscalation = Number(raw.attempt_sequence);
      try {
        const selectedPrepared = queued && raw.state === "prepared";
        const wire = raw.cycle_snapshot as Record<string, unknown>;
        const admittedSale = profile && saleInstalled && fresh && raw.failure_propagation_pending === false;
        // The queue uses the stored mode. Do not lease a manual net row.
        // Rotate a prepared row even when its frozen fingerprint cannot decode.
        if (!admittedSale && (wire?.pricingSnapshot as { pricingMode?: unknown } | undefined)?.pricingMode === "net_fixed") continue;
        if (selectedPrepared && !await claimReadback(options.executor, String(raw.id), Number(raw.attempt_sequence), now)) continue;
        const snapshot = options.decode(wire);
        const net = snapshot.pricingSnapshot.pricingMode === "net_fixed";
        if (net && !admittedSale) continue;
        if (raw.failure_propagation_pending !== false && raw.failure_key && raw.failure_input) {
          await propagateFailure(operationId, String(raw.failure_key), raw.failure_input as NativeRetryFailure);
        }
        const row = await store.read(operationId);
        if (!row || row.state === "recovered") continue;
        if (queued && selectedPrepared !== (row.state === "prepared")) continue;
        if (selectedPrepared && row.externalAttemptSequence !== Number(raw.attempt_sequence)) continue;
        inPrepared = row.state === "prepared";
        attemptSeqForEscalation = row.externalAttemptSequence;
        if (inPrepared && !preparedSince) preparedSince = retryRowUpdatedAt(row);
        if (snapshot.cycle.status !== "correlated" || snapshot.cycle.logicalCycleNumber !== row.logicalCycleNumber
          || snapshot.cycle.nativeRenewalCounter !== row.nativeRenewalCounter) throw new Error("subscription_renewal_cycle_correlation_required");
        let prepared: NativeRetryPreparation;
        let prepareKey: string;
        if (row.state === "prepared") {
          if (!raw.preparation || !raw.prepare_key) throw new Error("subscription_retry_prepared_receipt_missing");
          prepared = { ...raw.preparation as NativeRetryPreparation, execute: false, replayed: true };
          if (prepared.obligationId !== raw.id || prepared.attemptSequence !== row.externalAttemptSequence
            || prepared.settlementIntentId !== row.settlementIntentId) {
            if (await escalateIfTimedOut(operationId, String(raw.id), attemptSeqForEscalation, preparedSince, "prepared_attempt_mismatch")) continue;
            addResult(operationId, "awaiting_provider", "prepared_attempt_mismatch");
            continue;
          }
          prepareKey = String(raw.prepare_key);
        } else {
          if (fresh && !fresh.has(operationId)) continue;
          if (!row.nextRetryAt || nativeInstant(row.nextRetryAt) > nativeInstant(now)) continue;
          // A propagation slot is not authority for a fresh dispatch.
          if (!decisionInstalled || raw.failure_propagation_pending || !automaticClasses.includes(row.failureClass ?? "")) {
            const admitted = decisionInstalled
              ? decisionEligible
              : predecessorEligible;
            const check = await options.executor.query(`SELECT ${admitted} AS eligible FROM public.subscription_retry_obligations o
              WHERE o.renewal_operation_id=$2::uuid`, decisionInstalled ? [now, operationId] : [now, operationId, automaticClasses]);
            if (check.rows[0]?.eligible !== true) continue;
          }
          const mandate = await options.readFrozenMandate(snapshot);
          const supplied = options.retryInput(snapshot, row);
          const paymentIntentId = canonicalUuid(supplied.paymentIntentId), orderRef = canonicalUuid(supplied.orderRef);
          const input = { ...supplied, paymentIntentId: paymentIntentId ?? supplied.paymentIntentId, orderRef: orderRef ?? supplied.orderRef };
          const authorizations = (await options.executor.query(`SELECT CASE WHEN public.subscription_method_uses_recorded_refs(o.subscription_id)
            THEN COALESCE((SELECT authority.method_ref FROM jsonb_to_record(public.payment_method_recovery_authority_read(o.method_recovery_authority_id))
              authority(method_ref text,retry_attempt integer,dispatch_key text) WHERE authority.retry_attempt=o.retry_attempt AND authority.dispatch_key IS NULL),
              public.subscription_method_health_read(o.subscription_id)->>'provider_method_ref')
            ELSE a.method_ref END AS method_ref FROM public.subscription_retry_obligations o
            LEFT JOIN public.subscription_retry_recovery_authorizations a ON a.obligation_id=o.id
              AND a.retry_attempt=o.retry_attempt AND a.consumed_at IS NULL
            WHERE o.renewal_operation_id=$1::uuid`, [operationId])).rows;
          const method = authorizations[0]?.method_ref ?? mandate.paymentMethodRef;
          if (!mandate.authorized || mandate.authorizationRef !== snapshot.authorizationRef || input.paymentMethodRef !== method
            || paymentIntentId !== row.settlementIntentId || orderRef !== row.orderId
            || input.amountMinor !== snapshot.pricingSnapshot.totalAmountMinor || input.currency !== snapshot.pricingSnapshot.currency) {
            throw new Error("subscription_retry_frozen_mandate_mismatch");
          }
          if (net && (!/^sale-retry:[0-9a-f-]{36}$/u.test(input.executionIdempotencyKey)
            || input.executionIdempotencyKey !== input.externalIdempotencyKey)) continue;
          options.validateInput(input);
          const request: NativeRetryRequest = { paymentIntentId, orderRef,
            amountMinor: input.amountMinor, currency: input.currency, idempotencyKey: input.executionIdempotencyKey,
            providerIdempotencyKey: input.externalIdempotencyKey, providerRequestFingerprint: input.requestFingerprint,
            paymentMethodRef: input.paymentMethodRef,
            ...(mandate.methodEvidenceRef === undefined ? {} : { methodEvidenceRef: mandate.methodEvidenceRef }) };
          prepareKey = input.executionIdempotencyKey;
          const admission = queued ? await options.withTransaction(async db => {
            // Make the preparation and poll deadline visible together. Commit
            // both before dispatch, with no locks held during provider work.
            const preparation = await createPostgresRetryStore(db, options.retryCadence).prepare(operationId, prepareKey, request, now);
            // The run clock can already be older than a complete lease.
            const deadline = net ? (await db.query(`SELECT public.subscription_retry_job_claim_readback(
              $1::uuid,$2::integer,clock_timestamp())::text AS deadline`,
              [preparation.obligationId, preparation.attemptSequence])).rows[0]?.deadline
              : await claimReadback(db, preparation.obligationId, preparation.attemptSequence, now);
            return { preparation, deadline: typeof deadline === "string" ? deadline : null };
          }) : { preparation: await store.prepare(operationId, prepareKey, request, now), deadline: null };
          prepared = admission.preparation;
          // Preparation commits before dispatch. A superseded lease or a
          // terminal observation during that gap leaves only reconciliation.
          if (prepared.execute) {
            if (queued && (!admission.deadline || !await ownsReadback(prepared, admission.deadline))) continue;
            const current = await store.read(operationId);
            if (current?.state !== "prepared" || current.externalAttemptSequence !== prepared.attemptSequence) continue;
            const live = await options.readFrozenMandate(snapshot);
            if (!live.authorized || live.authorizationRef !== mandate.authorizationRef
              || live.paymentMethodRef !== mandate.paymentMethodRef || live.methodEvidenceRef !== mandate.methodEvidenceRef) {
              addResult(operationId, "frozen_mandate_mismatch");
              continue;
            }
            if (net) {
              if (!profile || !admission.deadline || prepared.replayed !== false) continue;
              if (!await ownsReadback(prepared, admission.deadline, true)) continue;
              await profile.execute(input, admission.deadline);
            } else await options.payments.execute(input);
          }
          if (queued && (!admission.deadline || (prepared.execute && !await ownsReadback(prepared, admission.deadline)))) continue;
        }
        const evidence = await options.payments.readOutcome(prepared, snapshot);
        const wrongMoney = (evidence.amountMinor != null && evidence.amountMinor !== snapshot.pricingSnapshot.totalAmountMinor)
          || (evidence.currency != null && evidence.currency !== snapshot.pricingSnapshot.currency);
        if (evidence.operationId !== operationId || evidence.requestFingerprint !== row.requestFingerprint
          || !evidence.verifiedEvidenceRef || !evidence.eventKey || !evidence.occurredAt || !evidence.externalAttemptRef
          || !evidence.firstRecordedAt || !evidence.observedAt || evidence.disposition === "ambiguous" || (evidence.status === "failed" && evidence.reason === "provider_execution_indeterminate")
          || wrongMoney) {
          let reason: NativeRetryDiagnosticReason = "provider_evidence_unavailable";
          if (wrongMoney) reason = "provider_money_mismatch";
          else if (evidence.reason === "provider_capture_manual_review" || evidence.reason === "prepared_attempt_mismatch"
            || evidence.reason === "provider_money_mismatch") reason = evidence.reason;
          else if (evidence.status === "pending") reason = "provider_pending";
          if (inPrepared && await escalateIfTimedOut(operationId, String(raw.id), attemptSeqForEscalation, preparedSince, reason)) continue;
          addResult(operationId, "awaiting_provider", reason);
          continue;
        }
        // The provider owns both terminal writes for a sale. Never manufacture
        // another failure or recovery from a readback or open a dunning case.
        if (net && (evidence.status === "succeeded" || evidence.status === "failed")) {
          const latest = await store.read(operationId);
          if (latest?.state === "recovered" && latest.disposition === "paid") addResult(operationId, "succeeded");
          else if (evidence.status === "failed" && latest?.state === "waiting"
            && latest.externalAttemptSequence === prepared.attemptSequence) addResult(operationId, "refused");
          else addResult(operationId, "awaiting_provider", "recovery_requires_review");
          continue;
        }
        if (evidence.status === "succeeded" && evidence.amountMinor === snapshot.pricingSnapshot.totalAmountMinor
          && evidence.currency === snapshot.pricingSnapshot.currency) {
          // Provider-owned recovery can already have committed with the
          // payment result, including when a verified webhook won the race.
          const current = await store.read(operationId);
          const recovered = current?.state === "recovered" ? current : await store.recordRecovery(operationId, evidence.eventKey, { ...evidence.sourceEvidence, ...(evidence.sourceEvidence ? { observedAt: nativeInstant(evidence.sourceEvidence.observedAt) } : {}), prepareKey, evidenceKey: evidence.verifiedEvidenceRef,
            occurredAt: nativeInstant(evidence.occurredAt), firstRecordedAt: nativeInstant(evidence.firstRecordedAt), externalRef: evidence.externalAttemptRef,
            amountMinor: evidence.amountMinor, currency: evidence.currency, template: options.recoveredTemplate });
          if (recovered.disposition === "paid") addResult(operationId, "succeeded");
          else addResult(operationId, "error", "recovery_requires_review");
        } else if (evidence.status === "failed" && evidence.disposition === "observed") {
          await propagateFailure(operationId, evidence.eventKey, { attemptSequence: prepared.attemptSequence,
            logicalCycleNumber: row.logicalCycleNumber, occurredAt: nativeInstant(evidence.occurredAt),
            failureClass: options.classifyFailure(evidence.reason ?? "provider_failed"), reason: evidence.reason ?? "provider_failed",
            externalRef: evidence.externalAttemptRef, evidenceKey: evidence.verifiedEvidenceRef, firstRecordedAt: nativeInstant(evidence.firstRecordedAt) });
          addResult(operationId, "refused");
        } else {
          if (inPrepared && await escalateIfTimedOut(operationId, String(raw.id), attemptSeqForEscalation, preparedSince, "provider_pending")) continue;
          addResult(operationId, "awaiting_provider", "provider_pending");
        }
      } catch (error) {
        // Keep each captured obligation available for reconciliation; never pause.
        const problem = error instanceof Error ? error.message : null;
        if (problem === "subscription_retry_frozen_mandate_mismatch") addResult(operationId, "frozen_mandate_mismatch");
        else {
          const reason: NativeRetryDiagnosticReason = problem === "subscription_retry_prepared_receipt_missing" ? "prepared_receipt_missing"
            : problem === "subscription_renewal_provider_money_mismatch" ? "provider_money_mismatch"
              : problem === "payment_control_result_active_attempt_not_found" ? "provider_attempt_missing" : "retry_row_failed";
          if (inPrepared && await escalateIfTimedOut(operationId, String(raw.id), attemptSeqForEscalation, preparedSince, reason)) continue;
          addResult(operationId, "error", reason);
        }
      }
    }
    return results;
  }
  return { run, propagateFailure };
}
