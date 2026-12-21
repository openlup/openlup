import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import pg from 'pg';
import {
  createPostgresDeliveryReconciliationPort, runDeliveryReconciliation,
  type DeliveryStatusRead, type NativeObservationKind,
} from '@openlup/platform/communications';
import { createPostgresPlatformJobRunLedger } from '@openlup/platform/job-ledger';
import { emailBinding } from './email-delivery.ts';

type Observation = DeliveryStatusRead & { ok: true; messageId: string; state: NativeObservationKind | null };
type Failure = { ok: false; httpStatus: number };
export type ReadEmailStatus = (id: string, signal: AbortSignal) => Promise<Observation | Failure>;

const states = new Set(['sent', 'delayed', 'delivered', 'bounced', 'complained', 'failed']);
const limit = 20;
const deadlineMs = 30_000;

// A provider reference shared by two receipts cannot identify either message,
// even when the first one was registered before the collision became visible.
const accepted = `SELECT idempotency_key, delivery_reference, accepted_at,
    count(*) OVER (PARTITION BY delivery_reference) AS copies
  FROM public.transactional_delivery_receipts
  WHERE idempotency_key LIKE 'store-email:%' AND state='accepted'`;

async function report(db: pg.PoolClient, binding: string | null) {
  const { rows: paidQueue } = await db.query(`SELECT CASE
      WHEN status='pending' THEN 'queued'
      WHEN status='discarded' THEN 'discarded'
      WHEN status='failed' THEN 'retrying'
      WHEN status='processed' AND metadata->>'skipped'='recipient_unresolved' THEN 'suppressed'
      WHEN status='processed' AND metadata->>'email'='captured' THEN 'captured'
      ELSE status END AS state,
      count(*)::int AS count, min(available_at) FILTER
        (WHERE status IN ('pending','processing','failed') AND available_at<=now()) AS "oldestDueAt"
    FROM public.outbox_events WHERE event_type='commerce.order.paid.email' GROUP BY 1 ORDER BY 1`);
  // Attribute each converted order to its latest confirmed automated wave only.
  const { rows: checkoutRecovery } = await db.query(`WITH waves AS (
      SELECT CASE e.payload->>'stage' WHEN 'first' THEN 'first' WHEN 'last' THEN 'last' ELSE 'legacy' END AS stage,
        CASE WHEN r.state='accepted' AND e.metadata->>'deliveryProfile'='starter_capture' THEN 'captured'
          WHEN r.state='accepted' THEN 'accepted'
          WHEN e.metadata ? 'skipped' THEN 'suppressed'
          WHEN e.metadata->>'email' IN ('accepted','captured') THEN e.metadata->>'email' ELSE e.status END AS outcome,
        r.accepted_at, o.paid_at,
        row_number() OVER (PARTITION BY e.aggregate_id ORDER BY r.accepted_at DESC NULLS LAST,e.id) AS position
      FROM public.outbox_events e JOIN public.commerce_orders o ON o.id=e.aggregate_id
      LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key='checkout-reminder:'||e.id AND r.state='accepted'
      WHERE e.event_type='commerce.checkout_recovery' AND e.metadata->>'source'='checkout_recovery_waves')
    SELECT stage,outcome,count(*)::int AS count,
      count(*) FILTER (WHERE position=1 AND paid_at>=accepted_at)::int AS "paidAfterWave"
    FROM waves GROUP BY stage,outcome ORDER BY stage,outcome`);
  const { rows } = await db.query(`WITH receipts AS (${accepted})
    SELECT starts_with(r.delivery_reference,$1||':') IS TRUE AS selected, CASE
      WHEN r.copies>1 THEN 'ambiguous'
      WHEN s.abandoned_at IS NOT NULL AND (s.observed_state IS NULL OR s.observed_state IN ('sent','delayed'))
      THEN 'unknown' ELSE coalesce(s.observed_state,'accepted') END AS state,
    count(*)::int AS count, min(r.accepted_at) AS oldest
    FROM receipts r LEFT JOIN public.communication_native_sends s
      ON s.source_key=r.idempotency_key AND s.binding||':'||s.message_id=r.delivery_reference
    GROUP BY 1,2 ORDER BY 2`, [binding]);
  const { rows: [health] } = await db.query(`SELECT
    (SELECT last_success_at FROM public.platform_job_controls WHERE job_name=$1) AS "lastSuccessAt",
    (SELECT last_status FROM public.platform_job_controls WHERE job_name=$1) AS "lastRun",
    (SELECT count(*)::int FROM public.transactional_delivery_receipts WHERE idempotency_key LIKE 'store-email:%'
      AND error_code='email_delivery_unknown') AS "storeWideUnknownAttempts",
    (SELECT count(*)::int FROM public.transactional_delivery_receipts WHERE idempotency_key LIKE 'store-email:%'
      AND error_code='email_delivery_refused') AS "storeWideRefusals"`, [binding]);
  const pending = rows.filter(row => ['delayed','sent','accepted','unknown','ambiguous'].includes(row.state));
  const oldest = (selected: boolean) => pending.filter(row => row.selected === selected)
    .map(row => row.oldest.toISOString()).sort()[0] ?? null;
  return { ...health, paidQueue, checkoutRecovery, bindingSelected: binding !== null,
    observations: rows.filter(row => row.selected).map(({ state, count, oldest }) => ({ state, count, oldest })),
    oldestOutstandingAt: oldest(true), oldestUnmatchedAt: oldest(false),
    unmatchedOutstanding: pending.reduce((total, row) => total + (row.selected ? 0 : row.count), 0) };
}

/** Inspect without a provider call, or perform a single leased pass. Never dispatch mail. */
export async function reconcileStoreEmail(connectionString: string, env: Readonly<Record<string, string | undefined>>,
  options: { inspect?: boolean; read?: ReadEmailStatus }) {
  const from = env.OPENLUP_EMAIL_FROM, recipient = env.OPENLUP_EMAIL_TEST_RECIPIENT;
  const binding = from && recipient ? emailBinding(from, recipient) : null;
  const pool = new pg.Pool({ connectionString, max: 3 });
  try {
    const db = await pool.connect();
    try {
      const role = (await db.query(`SELECT session_user=current_user AND current_user='starter_runtime'
        AND NOT rolsuper AND NOT rolbypassrls AS ok FROM pg_roles WHERE rolname=current_user`)).rows[0];
      if (!role?.ok) return { kind: 'refused', code: 'starter_runtime_connection_required',
        fix: 'Connect directly as starter_runtime with NOSUPERUSER and NOBYPASSRLS.',
        recheck: 'Run ./lifecycle mail-status with the corrected runtime connection.' };
      if (options.inspect) return { kind: 'diagnostics', ...await report(db, binding) };
      if (!binding || !recipient || env.OPENLUP_EMAIL_MODE !== 'test')
        return { kind: 'refused', code: 'email_test_binding_required' };
      const read = options.read;
      if (!read) return { kind: 'refused', code: 'email_observation_binding_required' };
      const metadata = findPackageJSON('@openlup/platform/communications', import.meta.url);
      if (!metadata) throw new Error('starter_email_artifact_required');
      const ledger = createPostgresPlatformJobRunLedger(db, {
        releaseCorrelation: () => ({ artifact: JSON.parse(readFileSync(metadata, 'utf8')).version }),
        defaultFailureReason: 'email_reconciliation_failed',
      });
      const invocation = { triggerKind: 'scheduler' as const, invocationSource: 'starter-lifecycle' };
      const claim = await ledger.claimJobRun(binding, invocation, 120);
      if (!claim.acquired || !claim.runId) return { kind: 'refused', code: 'busy_or_disabled' };
      const port = createPostgresDeliveryReconciliationPort({ connectionString }, { binding, pool });
      try {
        // Rebuild pending observations from accepted receipts even after an interrupted pass.
        const { rows } = await db.query(`WITH receipts AS (${accepted})
          SELECT r.* FROM receipts r WHERE r.copies=1 AND starts_with(r.delivery_reference,$1||':')
          AND NOT EXISTS (SELECT FROM public.communication_native_sends s
            WHERE s.binding=$1 AND s.source_key=r.idempotency_key)
          ORDER BY r.accepted_at,r.idempotency_key LIMIT $2`, [binding, limit]);
        let registrationFailures = 0, mismatches = 0;
        for (const row of rows) {
          try {
            await port.registerNetworkTarget({
              evidence: 'network_accepted', sourceKey: row.idempotency_key,
              messageId: row.delivery_reference.slice(binding.length + 1), acceptedAt: row.accepted_at.toISOString(),
              recipientEmail: recipient, templateReference: 'store-email',
            });
          } catch { registrationFailures++; }
        }
        const uniqueReference = async (id: string) => {
          const { rows } = await db.query(`SELECT count(*)=1 AS unique_id
            FROM public.transactional_delivery_receipts WHERE idempotency_key LIKE 'store-email:%'
            AND state='accepted' AND delivery_reference=$1`, [binding + ':' + id]);
          return rows[0].unique_id;
        };
        // Use the receipt writer's clock for the cutoff and all observations in this pass.
        const { rows: [clock] } = await db.query('SELECT now() AS poll_at');
        const budget = AbortSignal.timeout(deadlineMs);
        const failed = (httpStatus: number) => ({ ok: false as const, httpStatus, recipientEmail: null });
        const poll = await runDeliveryReconciliation<Observation | (Failure & DeliveryStatusRead)>({
          port, now: clock.poll_at.toISOString(), graceMinutes: 0, limit,
          async readEmail(id) {
            // Previously registered IDs can also become ambiguous. Let the native
            // poller record the attempt and continue without accepting evidence.
            if (!await uniqueReference(id)) return failed(409);
            const signal = AbortSignal.any([budget, AbortSignal.timeout(deadlineMs / limit)]);
            if (signal.aborted) return failed(0);
            const timedOut = new Promise<null>(resolve =>
              signal.addEventListener('abort', () => resolve(null), { once: true }));
            let response;
            try { response = await Promise.race([read(id, signal), timedOut]); }
            catch { return failed(0); }
            if (!response || signal.aborted) return failed(0);
            if (response.ok === false) return failed(response.httpStatus);
            if (response.ok !== true || response.messageId !== id || response.recipientEmail !== recipient
              || (response.state !== null && !states.has(response.state))) {
              mismatches++;
              return failed(409);
            }
            // Another send may have reused this ID during the network read.
            return await uniqueReference(id) ? response : failed(409);
          },
          observationFor: row => row.ok && row.state
            ? { eventType: row.state, terminal: !['sent', 'delayed'].includes(row.state) } : null,
        });
        const { rows: [conflicts] } = await db.query(`WITH receipts AS (${accepted})
          SELECT count(*)::int AS ambiguous FROM receipts
          WHERE copies>1 AND starts_with(delivery_reference,$1||':')`, [binding]);
        const result = { ...poll, registrationFailures, mismatches, ambiguousReceipts: conflicts.ambiguous,
          failures: poll.failures + registrationFailures + conflicts.ambiguous };
        if (!await ledger.finishJobRun(binding, claim.runId, invocation, result.failures ? 'failed' : 'success', {
          checked: result.checked, updated: result.reconciled, failures: result.failures, skipped: false,
        }, { countsAvailable: true })) return { kind: 'refused', code: 'email_reconciliation_lease_lost' };
        return { kind: 'completed', result };
      } catch {
        await ledger.finishJobRun(binding, claim.runId, invocation, 'failed',
          { checked: 0, updated: 0, failures: 1, skipped: false, reason: 'email_reconciliation_failed' },
          { countsAvailable: false });
        return { kind: 'refused', code: 'email_reconciliation_failed' };
      } finally { await port.close(); }
    } finally { db.release(); }
  } finally { await pool.end(); }
}
