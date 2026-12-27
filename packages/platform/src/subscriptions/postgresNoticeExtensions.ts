import type { NativeLifecycleMessagesOptions, NativeLifecycleNotice } from "./postgresLifecycleMessages.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";

type Policy = Required<NonNullable<NativeLifecycleMessagesOptions["notices"]>>;
type Counters = { sent: number; replayed: number; requeued: number; failed: number; skipped: number; busy: number; stale: number };

export async function noticeSuppressed(db: SubscriptionQueryExecutor, subscriptionId: string, source: string, id: string) {
  const identity = `notice-suppressed:${source}:${id}`;
  return (await db.query(`SELECT id FROM public.subscription_events
    WHERE subscription_id=$1::uuid AND event_type='subscription.notice.suppressed' AND idempotency_key=$2
    UNION ALL SELECT id FROM public.outbox_events WHERE aggregate_type='subscription_notice'
      AND aggregate_id=$1::uuid AND event_type='subscription.notice.suppressed' AND idempotency_key=$3`,
  [subscriptionId, identity, `${subscriptionId}:${identity}`])).rows.length > 0;
}

// A crash can leave a transport attempt without a native receipt. Check before
// writing the terminal marker so an unavailable evidence store leaves work pending.
export async function requiresNoticeReconciliation(options: NativeLifecycleMessagesOptions, key: string,
  prior: { state: "accepted" | "failed" } | null | undefined, reason?: string) {
  if (!options.reconcileChanges) return false;
  if (prior) return prior.state === "failed";
  return reason === "notice_capture_obsolete" || (await options.hasPriorAttempt?.(key) ?? false);
}

export const maxNoticeBatch = 100;

export const noticeKey = (row: Record<string, unknown>) =>
  typeof row.stock_key === "string" ? row.stock_key : `subscription-notice:${row.source}:${row.id}`;

/** SQL order that is new in each run. A fixed one would let a notice that always fails keep its place. */
export const newOrder = (id: string) => `md5(${id}::text||now()::text)`;

/** SQL for a notice whose attempt budget is used up: one try a day, counted from the last failure in its receipt `r`. */
export const dailyTry = (noticedAt: string) =>
  `(r.updated_at<=now()-interval '1 day' AND ${noticedAt}>now()-interval '30 days')`;

/** Fill the batch. A daily try is left out when the transport may already have the notice: it could not send it again. */
export async function takeTurns(options: NativeLifecycleMessagesOptions, limit: number,
  rows: Record<string, unknown>[], result: Counters) {
  const taken: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (taken.length >= limit) break;
    try { if (row.daily === true && await options.hasPriorAttempt?.(noticeKey(row))) continue; }
    catch (error) {
      result.failed++;
      try { options.onError?.({ source: row.source as "event" | "reminder", id: String(row.id), subscriptionId: String(row.subscription_id) }, error); }
      catch { /* An error sink never stops the batch. */ }
      continue;
    }
    taken.push(row);
  }
  return taken;
}

/** Minutes until the next warning after a number of failures: 5, doubled each time, at most 6 hours. */
const warningDelay = (failures: string) => `make_interval(mins=>least(360,5*power(2,least(${failures},8)-1))::integer)`;

/** The unsettled warning of one cause waits after a failure. An older one without an outbox row uses its receipt. */
async function warningWaits(db: SubscriptionQueryExecutor, subscriptionId: unknown, cause: string) {
  return (await db.query(`SELECT EXISTS (SELECT FROM public.outbox_events WHERE aggregate_type='subscription_notice'
      AND aggregate_id=$1::uuid AND status='pending' AND event_type='subscription.notice.at_risk'
      AND split_part(idempotency_key,':',3)=$2 AND available_at>now())
    OR EXISTS (SELECT FROM public.subscription_events e JOIN public.transactional_delivery_receipts r
      ON r.idempotency_key='subscription-notice:event:'||e.id::text
      WHERE e.subscription_id=$1::uuid AND e.event_type='subscription.notice.at_risk' AND e.payload->>'cause'=$2
        AND r.state='failed' AND r.updated_at+${warningDelay("r.attempt_count")}>now()) AS waits`,
  [subscriptionId, cause])).rows[0]?.waits === true;
}

/** Leave ten minutes before the warning window ends, so that a last try fits in. */
async function postponeWarning(db: SubscriptionQueryExecutor, subscriptionId: unknown, cause: string, renewalAt: string, minDays: number) {
  await db.query(`UPDATE public.outbox_events SET attempts=attempts+1,available_at=greatest(now(),
      least(now()+${warningDelay("attempts+1")},$3::timestamptz-make_interval(hours=>24*$4::integer,mins=>10)))
    WHERE aggregate_type='subscription_notice' AND aggregate_id=$1::uuid AND status='pending'
      AND event_type='subscription.notice.at_risk' AND split_part(idempotency_key,':',3)=$2`,
  [subscriptionId, cause, renewalAt, minDays]);
}

/** Outcome history is separate from deliverable aliases and policy refusals. */
export async function runAtRiskNotices(options: NativeLifecycleMessagesOptions, db: SubscriptionQueryExecutor,
  limit: number, policy: Policy, result: Counters): Promise<void> {
  const templateSlug = "subscription-renewal-at-risk";
  let enabled: boolean | undefined;
  // Page by key so already-warned, recipient-less or other skipped rows do not
  // use up the attempts; stop once this run made limit attempts.
  const progress = () => result.sent + result.failed + result.requeued;
  const start = progress();
  const hasRevokedScan = (await db.query(
    "SELECT EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace AND proname='dunning_lifecycle_scan_revoked_method_notices_service') AS installed",
  )).rows[0]?.installed === true;
  const passes: readonly ("window" | "revoked_event")[] = hasRevokedScan ? ["window", "revoked_event"] : ["window"];
  for (const pass of passes) {
    let after: { renewalAt: string; subscriptionId: string } | null = null;
    pages: for (;;) {
      if (progress() - start >= limit) break pages;
      const candidates: Record<string, unknown>[] = pass === "window"
        ? (await db.query(`SELECT *,to_char(next_cycle_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS renewal_at
          FROM public.dunning_lifecycle_scan_at_risk_page_service($1,$2,$3,$4::timestamptz,$5::uuid)`,
        [policy.atRiskMinDays, policy.atRiskMaxDays, limit, after?.renewalAt ?? null, after?.subscriptionId ?? null])).rows
        : (await db.query(`SELECT *,to_char(next_cycle_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS renewal_at
          FROM public.dunning_lifecycle_scan_revoked_method_notices_service($1,$2::timestamptz,$3::uuid)`,
        [limit, after?.renewalAt ?? null, after?.subscriptionId ?? null])).rows;
      for (const row of candidates) {
      if (progress() - start >= limit) break pages;
      if (await options.skipSubscription?.(String(row.subscription_id))) { result.skipped++; continue; }
      const cause = row.health_state === "method_missing" ? "missing" : row.health_state === "mandate_not_chargeable_unattended" ? "mandate" : null;
      if (!cause) { result.skipped++; continue; }
      const renewalAt = String(row.renewal_at), day = renewalAt.slice(0, 10);
      const lock = `subscription-notice:at-risk:${row.subscription_id}:${cause}`;
      if ((await db.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [lock])).rows[0]?.locked !== true) {
        result.busy++; continue;
      }
      let bindingKey: string | undefined;
      const fail = async () => {
        result.failed++;
        // Without the wait the next run tries again. That must not stop the other notices of this run.
        if (options.spreadRetries) await postponeWarning(db, row.subscription_id, cause, renewalAt, policy.atRiskMinDays).catch(() => undefined);
      };
      try {
        if (options.spreadRetries && await warningWaits(db, row.subscription_id, cause)) { result.skipped++; continue; }
        // A transport may have committed acceptance before the native write was lost.
        // Check unresolved keys across days before admitting another day for this cause.
        if (options.reconcileChanges && options.reconcileAtRiskReceipt) {
          const pending = (await db.query(`SELECT id,true AS outbox FROM public.outbox_events
            WHERE aggregate_type='subscription_notice' AND aggregate_id=$1::uuid AND status='pending'
              AND event_type='subscription.notice.at_risk' AND split_part(idempotency_key,':',3)=$2
            UNION ALL SELECT id,false FROM public.subscription_events e
            WHERE subscription_id=$1::uuid AND event_type='subscription.notice.at_risk' AND payload->>'cause'=$2
              AND NOT EXISTS (SELECT 1 FROM public.transactional_delivery_receipts r
                WHERE r.idempotency_key='subscription-notice:event:'||e.id::text AND r.state='accepted')
            LIMIT $3`, [row.subscription_id, cause, maxNoticeBatch + 1])).rows;
          if (pending.length > maxNoticeBatch) throw new Error("subscription_notice_reconciliation_required");
          for (const source of pending) {
            const id = String(source.id);
            const restored = await options.reconcileAtRiskReceipt({ id, subscriptionId: String(row.subscription_id),
              clientId: String(row.client_id), messageKey: `subscription-notice:event:${id}`, templateSlug });
            if (restored && source.outbox) await completeSystemNotice(db, id);
          }
        }
        const history = (await db.query(`WITH notices AS (${systemNoticeEvents}) SELECT DISTINCT n.payload->>'renewalDay' AS day
          FROM notices n LEFT JOIN public.transactional_delivery_receipts r
            ON r.idempotency_key='subscription-notice:event:'||n.id::text
          WHERE n.subscription_id=$1::uuid AND n.event_type='subscription.notice.at_risk'
            AND n.payload->>'cause'=$2 AND (r.state='accepted' OR EXISTS(
              SELECT 1 FROM notices o WHERE o.subscription_id=n.subscription_id
                AND o.event_type='subscription.notice.at_risk_outcome' AND o.payload->>'outcome'='disabled'
                AND o.payload->>'cause'=n.payload->>'cause'
                AND o.payload->>'renewalDay'=n.payload->>'renewalDay'))`, [row.subscription_id, cause])).rows.map(value => String(value.day));
        if (history.length >= policy.atRiskMaxDaysPerCause || history.some(value => value >= day)) { result.skipped++; continue; }
        // Recipient absence is not an attempt and consumes no recorded day.
        const recipient = (await db.query("SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient", [row.client_id])).rows[0]?.recipient as
          { email: string; firstName: string | null; country: string | null } | null;
        if (!recipient) { result.skipped++; continue; }
        const identity = `at-risk:${cause}:${day}`;
        const payload = { cause, renewalDay: day, renewalAt };
        const stored = await systemNoticeIdentity(db, String(row.subscription_id), "subscription.notice.at_risk", identity, payload);
        const key = `subscription-notice:event:${stored.id}`;
        const prior = options.reconcileChanges ? await options.delivery.readReceipt(key) : undefined;
        const replay = async () => {
          if (stored.outbox) await completeSystemNotice(db, stored.id);
          result.replayed++;
        };
        if (prior?.state === "accepted") {
          if (!prior.deliveryReference) throw new Error("subscription_notice_receipt_invalid");
          await replay(); continue;
        }
        if (options.reconcileChanges && await noticeSuppressed(db, String(row.subscription_id), "event", stored.id)) {
          if (stored.outbox) await completeSystemNotice(db, stored.id);
          result.skipped++; continue;
        }
        const suppress = async (reason: string) => {
          const reconcile = await requiresNoticeReconciliation(options, key, prior, reason);
          await systemNoticeIdentity(db, String(row.subscription_id), "subscription.notice.suppressed",
            `notice-suppressed:event:${stored.id}`, { reason, source: "event", sourceId: stored.id }, true);
          if (stored.outbox) await completeSystemNotice(db, stored.id);
          if (reconcile) throw new Error("subscription_notice_reconciliation_required");
          result.skipped++;
        };
        if (options.reconcileChanges || enabled === undefined) {
          enabled = (await db.query("SELECT public.communications_notification_control_enabled($1::text[]) AS enabled", [[templateSlug]])).rows[0]?.enabled === true;
        }
        const recordDisabled = async () => {
          const reconcile = await requiresNoticeReconciliation(options, key, prior);
          await systemNoticeIdentity(db, String(row.subscription_id), "subscription.notice.at_risk_outcome",
            `at-risk-outcome:${cause}:${day}`, { ...payload, noticeId: stored.id, outcome: "disabled" }, true);
          if (stored.outbox) await completeSystemNotice(db, stored.id);
          if (reconcile) throw new Error("subscription_notice_reconciliation_required");
          result.skipped++;
        };
        if (!enabled) { await recordDisabled(); continue; }
        // This state-scanned operational notice has the reference path's template
        // control, not a marketing/transactional consent substitution.
        const notice: NativeLifecycleNotice = { id: String(stored.id), source: "event", messageKey: key,
          subscriptionId: String(row.subscription_id), clientId: String(row.client_id), kind: "subscription.renewal_at_risk",
          templateSlug, payload, recoveryUrlPath: null };
        if (options.reconcileChanges) { notice.reconciled = true; bindingKey = key; }
        else {
          const previous = await options.delivery.readReceipt(key);
          if (previous?.state === "accepted" && previous.deliveryReference) { await replay(); continue; }
        }
        let command;
        try { command = await options.bind(notice, recipient); }
        catch (error) {
          if (!options.reconcileChanges || !options.isObsoleteCapture?.(error)) throw error;
          await suppress("notice_capture_obsolete"); continue;
        }
        if (options.reconcileChanges) {
          // Recheck this subscription, irrespective of how the scan page changed during binding.
          const current = pass === "window"
            ? (await db.query(`SELECT public.communications_notification_control_enabled($1::text[]) AS enabled,
                public.dunning_lifecycle_recipient(s.client_id)=$2::jsonb AS same_recipient,
                s.next_cycle_at=$6::timestamptz AS same_instant
              FROM public.subscriptions s
              JOIN LATERAL jsonb_to_record(CASE WHEN public.subscription_method_uses_recorded_refs(s.id)
                THEN public.subscription_method_health_read(s.id) ELSE
                  (SELECT to_jsonb(m) FROM public.subscription_method_states m WHERE m.subscription_id=s.id)
                END) method(health_state text,narrow_activation_gap boolean) ON true
              WHERE s.id=$3::uuid AND s.client_id=$4::uuid AND s.status='active'
                AND method.health_state=$5 AND NOT method.narrow_activation_gap
                AND (s.next_cycle_at AT TIME ZONE 'UTC')::date=($6::timestamptz AT TIME ZONE 'UTC')::date
                AND s.next_cycle_at BETWEEN now()+make_interval(hours=>24*$7::integer) AND now()+make_interval(hours=>24*$8::integer)
                AND NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases d WHERE d.subscription_id=s.id AND d.status='open')`,
            [[templateSlug], JSON.stringify(recipient), row.subscription_id, row.client_id, row.health_state, renewalAt,
              policy.atRiskMinDays, policy.atRiskMaxDays])).rows[0]
            : (await db.query(`SELECT public.communications_notification_control_enabled($1::text[]) AS enabled,
                public.dunning_lifecycle_recipient(s.client_id)=$2::jsonb AS same_recipient,
                s.next_cycle_at=$6::timestamptz AS same_instant
              FROM public.subscriptions s
              JOIN LATERAL jsonb_to_record(CASE WHEN public.subscription_method_uses_recorded_refs(s.id)
                THEN public.subscription_method_health_read(s.id) ELSE
                  (SELECT to_jsonb(m) FROM public.subscription_method_states m WHERE m.subscription_id=s.id)
                END) method(health_state text,narrow_activation_gap boolean) ON true
              WHERE s.id=$3::uuid AND s.client_id=$4::uuid AND s.status='active'
                AND method.health_state=$5 AND NOT method.narrow_activation_gap
                AND (s.next_cycle_at AT TIME ZONE 'UTC')::date=($6::timestamptz AT TIME ZONE 'UTC')::date
                AND s.next_cycle_at > now()
                AND NOT EXISTS (SELECT 1 FROM public.subscription_dunning_cases d WHERE d.subscription_id=s.id AND d.status='open')`,
            [[templateSlug], JSON.stringify(recipient), row.subscription_id, row.client_id, row.health_state, renewalAt])).rows[0];
          if (!current) { await suppress("method_risk_resolved"); continue; }
          if (current.enabled !== true) { await recordDisabled(); continue; }
          if (current.same_recipient !== true || current.same_instant !== true) { result.requeued++; continue; }
        }
        const receipt = await options.delivery.send({ ...command, idempotencyKey: key });
        if (receipt.state !== "accepted" || !receipt.deliveryReference) { await fail(); continue; }
        if (stored.outbox) await completeSystemNotice(db, stored.id);
        result.sent++;
      } catch { await fail(); }
      finally {
        try { if (bindingKey) options.discardBinding?.(bindingKey); }
        finally { await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [lock]); }
      }
    }
    const last = candidates.at(-1);
    if (!last || candidates.length < limit) break;
    after = { renewalAt: String(last.renewal_at), subscriptionId: String(last.subscription_id) };
    }
  }
}

// Older installations can deliver a repair notice but cannot verify an automatic retry.
export const decisionProbe = "EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace AND proname='subscription_retry_decision') AS decision_installed";

// A lease protects the delivery command, not the underlying payment state.
// Older standalone cases have no retry obligation. For native renewals also
// fence the exact failed rung and its frozen schedule, including a new repair.
// A reconcile decision reaches only the operator, and only when its cause
// confirms the failure. Money may have moved under any other cause.
export async function paymentNoticeCurrent(db: SubscriptionQueryExecutor, row: Record<string, unknown>) {
  const decision = row.decision_installed === true ? "public.subscription_retry_decision(o.id,now())" : "'{\"route\":\"manual\"}'::jsonb";
  return (await db.query(`SELECT n.id, CASE WHEN o.id IS NOT NULL AND n.recipient_kind='customer' THEN
      n.notification_kind='payment_failed' AND decision.route='retry'
        AND o.next_retry_at IS NOT NULL AND o.retry_attempt BETWEEN 1 AND 3
        AND coalesce(o.failure_class IN ('soft_retryable','soft_retry_delayed'),false)
        AND coalesce(o.renewal_quarantined_until<=o.next_retry_at,true)
      END AS show_retry FROM public.subscription_dunning_notifications n
    JOIN public.subscription_dunning_cases c ON c.id=n.case_id AND c.subscription_id=n.subscription_id
    JOIN public.subscriptions s ON s.id=c.subscription_id AND s.client_id=c.client_id
    LEFT JOIN public.subscription_cycles sc ON sc.id=c.cycle_id AND sc.subscription_id=s.id
    LEFT JOIN public.subscription_retry_obligations o ON o.cycle_id=sc.id
    LEFT JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.order_id=o.order_id
    LEFT JOIN LATERAL (SELECT d->>'route' AS route,d->>'reconcileReason' AS reconcile_reason
      FROM (SELECT ${decision} AS d) verdict) decision ON o.id IS NOT NULL
    WHERE n.id=$1::uuid AND n.claim_token=$2::uuid AND n.status='sending' AND n.lease_expires_at>clock_timestamp()
      AND (n.recipient_kind='customer' AND n.recipient_ref=c.client_id
        OR n.recipient_kind='operator' AND public.subscription_dunning_operator_delivery_eligible(n.id,n.claim_token))
      AND CASE WHEN n.notification_kind='payment_recovered' THEN c.status='recovered'
        AND (o.id IS NULL OR (i.status='settled' AND sc.status='paid'))
      ELSE s.status='active' AND c.status IN ('open','expired')
        AND (c.cycle_id IS NULL OR sc.status='payment_pending')
        AND (n.notification_kind<>'payment_failed' OR n.retry_attempt=c.retry_attempt)
        AND (n.notification_kind<>'payment_expired' OR c.next_retry_at IS NULL)
        AND (o.id IS NULL OR (o.case_id=c.id AND c.status='open' AND o.state='waiting' AND i.status='failed'
          AND o.retry_attempt=c.retry_attempt AND o.next_retry_at IS NOT DISTINCT FROM c.next_retry_at
          -- Exhaustion uses one attempt-zero notice per case, even after a
          -- replacement fails. Only the first exhausted rung owns that notice.
          AND (n.notification_kind<>'payment_expired' OR o.attempt_sequence=(
            SELECT min(r.attempt_sequence) FROM public.subscription_retry_receipts r
            WHERE r.obligation_id=o.id AND r.kind='failure' AND r.result->'next_retry_at'='null'::jsonb))
          AND (n.notification_kind<>'payment_failed' OR ((o.next_retry_at IS NOT NULL OR o.failure_class IN ('sca_required','fix_and_retry_customer_action','mandate_dead','indeterminate'))
            AND (n.recipient_kind='operator' OR (n.payload->>'nextRetryAt')::timestamptz IS NOT DISTINCT FROM o.next_retry_at)))
          AND (decision.route IN ('retry','customer','manual')
            OR (n.recipient_kind='operator' AND n.notification_kind='payment_failed' AND decision.route='reconcile'
              AND decision.reconcile_reason IN ('attempt_history_gap','legacy_carrier','refused_method_unknown')))))
      END`, [row.notification_id ?? row.id, row.claim_token])).rows[0];
}

/** Only these explicit fields can reach the host's operator mail binder. */
export async function runOperatorNotices(options: NativeLifecycleMessagesOptions, db: SubscriptionQueryExecutor,
  limit: number, policy: Policy, result: Counters): Promise<void> {
  if (!options.bindOperator) return;
  const rows = (await db.query(`SELECT *,${decisionProbe} FROM public.subscription_dunning_claim_operator_batch($1,$2,$3,$4)`,
    [limit, policy.operatorLeaseSeconds, policy.operatorMaxAttempts, policy.operatorHorizonSeconds])).rows;
  for (const row of rows) {
    const key = `subscription-notice:dunning:${row.notification_id}`;
    if ((await db.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key])).rows[0]?.locked !== true) {
      result.busy++; continue;
    }
    try {
      const prior = await options.delivery.readReceipt(key);
      const settle = async (status: "sent" | "queued" | "failed" | "skipped", reason: string) => {
        if (status === "skipped" && await requiresNoticeReconciliation(options, key, prior)) {
          status = "failed";
          reason = "notice_reconciliation_required_manual_review";
        }
        const response = status === "sent"
          ? await db.query("SELECT public.subscription_dunning_mark_sent($1::uuid,$2::uuid,$3) AS ok", [row.notification_id, row.claim_token, reason])
          : await db.query(`SELECT public.subscription_dunning_mark_result($1::uuid,$2::uuid,$3,$4,
            CASE WHEN $3='queued' THEN clock_timestamp()+make_interval(secs=>$5::integer) END) AS ok`,
          [row.notification_id, row.claim_token, status, reason, policy.operatorTransientBackoffSeconds]);
        if (response.rows[0]?.ok !== true) { result.stale++; return; }
        if (status === "sent") result.sent++;
        else if (status === "queued") result.requeued++;
        else if (status === "failed") result.failed++;
        else result.skipped++;
      };
      if (prior?.state === "accepted" && prior.deliveryReference) { await settle("sent", prior.deliveryReference); continue; }
      const eligible = await paymentNoticeCurrent(db, row);
      const enabled = (await db.query("SELECT public.communications_notification_control_enabled($1::text[]) AS enabled", [[String(row.template_slug)]])).rows[0]?.enabled;
      if (!eligible || enabled !== true) { await settle("skipped", "notice_policy_refused"); continue; }
      const command = await options.bindOperator({ notificationId: String(row.notification_id), caseId: String(row.case_id),
        templateSlug: String(row.template_slug) }, { email: String(row.recipient_email) });
      if (options.reconcileChanges && !(await db.query(`SELECT 1 FROM public.subscription_dunning_notifications n
        JOIN public.notification_recipients r ON r.id=n.operator_recipient_ref AND r.email=$3
        WHERE n.id=$1::uuid AND public.subscription_dunning_operator_delivery_eligible(n.id,$2::uuid)
          AND public.communications_notification_control_enabled($4::text[])`,
      [row.notification_id, row.claim_token, row.recipient_email, [row.template_slug]])).rows.length) {
        await settle("skipped", "notice_policy_refused"); continue;
      }
      if (!await paymentNoticeCurrent(db, row)) {
        await settle("skipped", "notice_payment_ineligible"); continue;
      }
      const receipt = await options.delivery.send({ ...command, idempotencyKey: key });
      if (receipt.state === "accepted") {
        if (receipt.deliveryReference) await settle("sent", receipt.deliveryReference);
        else await settle("failed", "notice_delivery_acceptance_unknown_manual_review");
      } else if (receipt.retryable === true) await settle("queued", "notice_delivery_retryable");
      else await settle("failed", "notice_delivery_rejected");
    } catch { result.failed++; /* The fenced lease and receipt reconcile ambiguous work. */ }
    finally { await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]); }
  }
}

/** Legacy IDs survive; immutable typed keys preserve the permanent cap after payload compaction. */
export const systemNoticeEvents = `
  SELECT id,subscription_id,event_type,idempotency_key,payload FROM public.subscription_events
  WHERE event_type IN ('subscription.pause_reminder_due','subscription.notice.at_risk',
    'subscription.notice.at_risk_outcome','subscription.notice.suppressed')
  UNION ALL
  SELECT id,aggregate_id,event_type,idempotency_key,payload||CASE
    WHEN event_type IN ('subscription.notice.at_risk','subscription.notice.at_risk_outcome') THEN
      jsonb_build_object('cause',split_part(idempotency_key,':',3),'renewalDay',split_part(idempotency_key,':',4))
      ||CASE WHEN event_type='subscription.notice.at_risk_outcome' THEN '{"outcome":"disabled"}'::jsonb ELSE '{}'::jsonb END
    WHEN event_type='subscription.notice.suppressed' THEN
      jsonb_build_object('source',split_part(idempotency_key,':',3),'sourceId',split_part(idempotency_key,':',4))
    ELSE '{}'::jsonb END FROM public.outbox_events
  WHERE aggregate_type='subscription_notice' AND event_type IN ('subscription.pause_reminder_due',
    'subscription.notice.at_risk','subscription.notice.at_risk_outcome','subscription.notice.suppressed')`;

export async function systemNoticeIdentity(db: SubscriptionQueryExecutor, subscriptionId: string,
  eventType: string, identity: string, payload: Record<string, unknown>, terminal = false): Promise<{ id: string; outbox: boolean }> {
  const legacy = (await db.query(`SELECT id FROM public.subscription_events
    WHERE subscription_id=$1::uuid AND event_type=$2 AND idempotency_key=$3`, [subscriptionId, eventType, identity])).rows[0];
  if (legacy) return { id: String(legacy.id), outbox: false };
  const key = `${subscriptionId}:${identity}`;
  const inserted = (await db.query(`INSERT INTO public.outbox_events
    (aggregate_type,aggregate_id,event_type,idempotency_key,payload,status,processed_at)
    VALUES('subscription_notice',$1::uuid,$2,$3,$4::jsonb,CASE WHEN $5 THEN 'processed' ELSE 'pending' END,
      CASE WHEN $5 THEN now() END)
    ON CONFLICT(event_type,idempotency_key) DO NOTHING RETURNING id`,
  [subscriptionId, eventType, key, JSON.stringify(payload), terminal])).rows[0];
  const stored = inserted ?? (await db.query(`SELECT id FROM public.outbox_events
    WHERE aggregate_type='subscription_notice' AND aggregate_id=$1::uuid AND event_type=$2 AND idempotency_key=$3`,
  [subscriptionId, eventType, key])).rows[0];
  if (!stored) throw new Error("subscription_notice_source_missing");
  return { id: String(stored.id), outbox: true };
}

export async function completeSystemNotice(db: SubscriptionQueryExecutor, id: string): Promise<void> {
  await db.query(`UPDATE public.outbox_events SET status='processed',processed_at=coalesce(processed_at,now()),error=NULL
    WHERE id=$1::uuid AND aggregate_type='subscription_notice'
      AND event_type IN ('subscription.pause_reminder_due','subscription.notice.at_risk')`, [id]);
}

/** Receipt-first reconciliation also releases the shared outbox ordering barrier after a crash. */
export async function reconcileSystemNotices(db: SubscriptionQueryExecutor): Promise<void> {
  await db.query(`WITH notices AS (${systemNoticeEvents})
    UPDATE public.outbox_events n SET status='processed',processed_at=coalesce(n.processed_at,now()),error=NULL
    WHERE n.aggregate_type='subscription_notice' AND n.event_type IN ('subscription.pause_reminder_due','subscription.notice.at_risk')
      AND n.status<>'processed' AND (EXISTS(SELECT 1 FROM public.transactional_delivery_receipts r
        WHERE r.idempotency_key='subscription-notice:event:'||n.id::text AND r.state='accepted')
      OR EXISTS(SELECT 1 FROM public.subscription_notice_refusals r WHERE r.source='event' AND r.source_id=n.id)
      OR EXISTS(SELECT 1 FROM notices o WHERE o.subscription_id=n.aggregate_id
        AND ((n.event_type='subscription.notice.at_risk' AND o.event_type='subscription.notice.at_risk_outcome'
            AND o.payload->>'outcome'='disabled' AND o.payload->>'cause'=n.payload->>'cause'
            AND o.payload->>'renewalDay'=n.payload->>'renewalDay')
          OR (o.event_type='subscription.notice.suppressed' AND o.payload->>'source'='event' AND o.payload->>'sourceId'=n.id::text))))`);
}

/** Preserve the key read by native stock-wait history. A receipt can predate outbox completion. */
export async function stockNotices(db: SubscriptionQueryExecutor, limit: number, maxAttempts: number, spread: boolean) {
  return (await db.query(`SELECT e.id,'event' AS source,c.subscription_id,c.client_id,e.event_type AS kind,
    e.idempotency_key AS stock_key,e.aggregate_id AS stock_case,
    r.state IS DISTINCT FROM 'accepted' AND coalesce(r.attempt_count,0)>=$2::integer AS daily
    FROM public.outbox_events e JOIN public.subscription_stock_wait_cases c ON c.id=e.aggregate_id
    LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key=e.idempotency_key
    WHERE e.aggregate_type='subscription_stock_wait' AND e.status='pending'
      AND e.event_type IN ('subscription_stock_wait.started','subscription_stock_wait.resumed')
      AND e.idempotency_key='subscription_stock_wait:'||c.id::text||':'||split_part(e.event_type,'.',2)
      AND (r.state='accepted' OR coalesce(r.attempt_count,0)<$2::integer${spread ? ` OR ${dailyTry("e.created_at")}` : ""})
    ORDER BY ${spread ? newOrder("e.id") : "e.created_at,e.id"} LIMIT $1::integer`, [limit, maxAttempts])).rows;
}

// One receipt per agreement and aligned order, even when several parcels
// settled together. A superseded parcel no longer counts toward arrival.
export const deliverySchedules = `
  SELECT a.id,a.subscription_id,s.client_id,to_jsonb(a.aligned_at) AS "changedAt",
    to_jsonb(s.next_cycle_at) AS "nextCycleAt",true AS "afterDelivery"
  FROM public.subscription_delivery_alignment_cases a
  JOIN public.subscriptions s ON s.id=a.subscription_id
  JOIN public.commerce_orders o ON o.id=a.predecessor_order_id AND o.client_id=s.client_id
  WHERE a.state='aligned' AND a.aligned_next_cycle_at>a.observed_next_cycle_at
    AND s.status='active' AND s.next_cycle_at=a.aligned_next_cycle_at AND s.next_cycle_at>clock_timestamp()
    AND o.status IN ('paid','fulfillment_pending','fulfilled')
    AND NOT EXISTS (SELECT FROM public.subscription_delivery_alignment_cases peer
      WHERE peer.subscription_id=a.subscription_id AND (peer.state IN ('protected','manual_review')
        OR (peer.predecessor_order_id=o.id AND peer.state='aligned' AND peer.aligned_next_cycle_at=s.next_cycle_at
          AND peer.aligned_next_cycle_at>peer.observed_next_cycle_at AND (peer.aligned_at,peer.id)<(a.aligned_at,a.id))))
    AND (SELECT bool_and(f.status='delivered' AND f.delivered_at IS NOT NULL)
      FROM public.fulfillment_shipments f WHERE f.order_id=o.id
        AND NOT EXISTS (SELECT FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=f.id))`;

/** Declined renewals with tax on top have no retry and no dunning case. An older one stays silent on a first run after an upgrade.
 * `temporary` needs a class that is known to pass with time and a card that can pay the next delivery. */
export const declinedRenewals = `
  SELECT o.id,o.subscription_id,s.client_id,o.created_at,o.renewal_operation_id AS "operationId",
    to_jsonb(ord.total_amount_minor) AS "amountMinor",ord.currency_code AS currency,
    coalesce(decision->>'failureClass' IN ('soft_retryable','soft_retry_delayed')
      AND public.subscription_method_health_read(s.id)->>'health_state'='healthy',false) AS temporary
  FROM public.subscription_retry_obligations o
  JOIN public.subscriptions s ON s.id=o.subscription_id AND s.status='active'
  JOIN public.subscription_cycles c ON c.id=o.cycle_id AND c.status='payment_pending'
  JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.status='failed'
  JOIN public.commerce_orders ord ON ord.id=o.order_id AND ord.client_id=s.client_id AND ord.status='pending_payment'
  CROSS JOIN LATERAL public.subscription_retry_decision(o.id,now()) decision
  WHERE o.state='waiting' AND o.case_id IS NULL AND o.created_at>clock_timestamp()-interval '72 hours'
    AND o.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' AND decision->>'route'='manual'`;

/** Use the accepted command for the affected parcel and cycle. Never read a requested address or requested date. */
export async function currentChange(db: SubscriptionQueryExecutor, row: Record<string, unknown>, kind: string) {
  if (row.kind === "subscription.delivery_rescheduled") {
    return (await db.query(`SELECT "changedAt","nextCycleAt","afterDelivery" FROM (${deliverySchedules}) schedule
      WHERE id=$1 AND subscription_id=$2 AND client_id=$3`, [row.id, row.subscription_id, row.client_id])).rows[0];
  }
  if (row.kind === "subscription.renewal_declined") {
    return (await db.query(`SELECT "operationId","amountMinor",currency,temporary FROM (${declinedRenewals}) declined
      WHERE id=$1 AND subscription_id=$2 AND client_id=$3`, [row.id, row.subscription_id, row.client_id])).rows[0];
  }
  if (row.stock_key) {
    return (await db.query(`SELECT c.cycle_number AS "cycleNumber",to_jsonb(c.scheduled_at) AS "scheduledAt"
      FROM public.subscription_stock_wait_cases c JOIN public.subscriptions s ON s.id=c.subscription_id AND s.client_id=c.client_id
      JOIN public.outbox_events e ON e.aggregate_id=c.id AND e.id=$1::uuid AND e.status='pending'
      WHERE c.id=$2::uuid AND c.subscription_id=$3::uuid AND c.client_id=$4::uuid AND
        CASE WHEN e.event_type='subscription_stock_wait.started' THEN c.state='waiting'
          AND (public.subscription_stock_wait_read(c.id)->>'waitingNoticeRelevant')::boolean
          AND coalesce(c.block_reason,'') NOT IN ('schedule_superseded','cancelled_or_superseded')
        ELSE c.state='resumed' AND c.resumed_at IS NOT NULL END`,
    [row.id, row.stock_case, row.subscription_id, row.client_id])).rows[0];
  }
  if (kind === "subscription.created") {
    // One snapshot for the enrollment amounts, active charge date and current terms revision.
    return (await db.query(`SELECT s.status,s.template_version AS "templateVersion",
      CASE WHEN s.status='active' THEN to_char(s.next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END AS "nextCycleAt",
      jsonb_build_object('cadence_days',s.cadence_days,'currency_code',t.currency_code,
        'shipping_amount_minor',public.subscription_renewal_purchase_terms(s.id)->>'shippingAmountMinor',
        'pricing_mode',public.subscription_renewal_purchase_terms(s.id)#>>'{renewalTerms,pricingMode}',
        'bundle_shipping',CASE WHEN to_jsonb(t)#>'{bundle_template,lines}' IS NOT NULL THEN
          public.subscription_renewal_purchase_terms(s.id)#>'{renewalTerms,shippingTerms}' END,
        'subtotal_minor',coalesce(
          (SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint)
            FROM jsonb_array_elements(to_jsonb(t)#>'{bundle_template,lines}') l),
          (SELECT sum(l.quantity::bigint*l.unit_amount_minor) FROM public.subscription_renewal_term_lines l
            WHERE l.subscription_id=s.id),0)) AS enrollment
      FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
      LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
      WHERE e.id=$1::uuid AND s.id=$2::uuid AND s.client_id=$3::uuid AND s.status<>'cancelled'`,
    [row.id, row.subscription_id, row.client_id])).rows[0];
  }
  const facts = (await db.query(`SELECT s.status,to_jsonb(e.occurred_at) AS "changedAt",
      to_jsonb(s.next_cycle_at) AS "nextCycleAt",r.result->'nextCycleAt' AS "effectiveCycleAt",
      r.result->'templateVersion' AS "templateVersion",r.result#>>'{currentParcel,shipmentId}' AS "shipmentId",
      to_jsonb(w.ends_at) AS "pauseEndsAt",w.id AS window_id,
      EXISTS (SELECT 1 FROM public.subscription_events newer
        WHERE newer.subscription_id=s.id AND (newer.occurred_at,newer.created_at)>(e.occurred_at,e.created_at)
        AND newer.event_type IN ('subscription.customer_self_service.pause','subscription.customer_self_service.cancel',
          'subscription.customer_self_service.resume','subscription.customer_self_service.reactivate','subscription.system.auto_resume')) AS superseded
    FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
    LEFT JOIN public.subscription_command_receipts r ON r.subscription_id=s.id AND r.client_id=s.client_id
      AND r.status='applied' AND r.result->>'eventId'=e.id::text
    LEFT JOIN public.subscription_pause_windows w ON w.subscription_id=s.id AND w.event_id=e.id
      AND public.subscription_pause_window_is_current(w)
    WHERE e.id=$1::uuid AND s.id=$2::uuid AND s.client_id=$3::uuid`, [row.id, row.subscription_id, row.client_id])).rows[0];
  if (!facts) return;
  if (kind === "subscription.paused" && (facts.status !== "paused" || !facts.window_id)) return;
  if (kind === "subscription.cancelled" && (facts.status !== "cancelled" || facts.superseded)) return;
  if (kind === "subscription.resumed" && (facts.status !== "active" || facts.superseded)) return;
  const { changedAt, shipmentId, templateVersion, effectiveCycleAt, status, pauseEndsAt } = facts;
  if (kind === "subscription.address_changed") return { changedAt, shipmentId };
  if (kind === "subscription.package_changed") return { changedAt, templateVersion, effectiveCycleAt };
  return { changedAt, status, pauseEndsAt, effectiveCycleAt, nextCycleAt: status === "active" ? facts.nextCycleAt : null };
}
