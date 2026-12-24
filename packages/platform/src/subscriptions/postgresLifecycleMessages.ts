import { holdSkipped, longestPage, unskippedPage, type SkipSubscription } from "./skippedSubscriptions.js";
import { correlation, lines } from "./nativeRenewalCodec.js";
import { nativeRenewalPrice, nativeRetainedTerms, readGraduation } from "./nativeRenewalTerms.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { subscriptionLifecycleTemplate } from "./lifecycleMessages.js";
import { SNAPSHOT_SQL, subscriptionRecord, type SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { dailyTry, declinedRenewals, deliverySchedules, maxNoticeBatch, currentChange, noticeSuppressed, requiresNoticeReconciliation, stockNotices, completeSystemNotice, decisionProbe, paymentNoticeCurrent, reconcileSystemNotices, runAtRiskNotices, runOperatorNotices, systemNoticeIdentity, newOrder, noticeKey, takeTurns } from "./postgresNoticeExtensions.js";

type Recipient = { email: string; firstName: string | null; country: string | null };
async function upcomingCharge(db: SubscriptionQueryExecutor, subscriptionId: string, renewalAt: string, clientId: string) {
  const row = (await db.query(`SELECT snapshot.*, s.edit_window_hours, prior.total_amount_minor AS previous_minor,
    prior.discount AS previous_discount, public.dunning_lifecycle_recipient(s.client_id) AS recipient
    FROM (${SNAPSHOT_SQL}) snapshot
    JOIN public.subscriptions s ON s.id=$1::uuid
    LEFT JOIN LATERAL (
      SELECT o.total_amount_minor, o.metadata#>>'{cycleSnapshot,pricingSnapshot,discountAmountMinor}' AS discount
      FROM public.subscription_cycles c
      -- Checkout can include one-time items and other agreements. Only a paid renewal is comparable.
      LEFT JOIN public.commerce_orders o ON o.subscription_cycle_id=c.id AND o.currency_code=snapshot.currency_code
        AND o.status IN ('paid','fulfillment_pending','fulfilled')
      WHERE c.subscription_id=s.id AND c.id<>snapshot.activation_cycle_id AND c.status='paid' AND c.scheduled_at<s.next_cycle_at
      ORDER BY c.scheduled_at DESC,c.id DESC LIMIT 1
    ) prior ON true
    WHERE s.client_id=$3::uuid AND s.status='active' AND s.next_cycle_at>clock_timestamp() AND snapshot.delivery_admission='allowed'
      AND NOT EXISTS (SELECT FROM public.subscription_stock_wait_cases w WHERE w.subscription_id=s.id
        AND w.scheduled_at=s.next_cycle_at AND w.state IN ('waiting','stock_secured'))
      AND NOT EXISTS (SELECT FROM public.subscription_delivery_alignment_cases a
        WHERE a.subscription_id=s.id AND a.state IN ('protected','manual_review'))
      AND NOT EXISTS (SELECT FROM public.subscription_renewal_operations op
        WHERE op.subscription_id=s.id AND op.scheduled_at=s.next_cycle_at)`, [subscriptionId,renewalAt,clientId])).rows[0];
  const charge = await projectCharge(db, subscriptionId, row);
  return charge ? { charge, recipient: row!.recipient as Recipient | null } : null;
}

/** Read the estimated starter charges for a verified customer and current schedule. Frozen payments take precedence. */
export async function readStarterRenewalEstimate(db: SubscriptionQueryExecutor, input: {
  principalId: string; clientId: string; subscriptionId: string; renewalAt: string;
}) {
  const { subscriptionId, renewalAt, clientId, principalId } = input;
  const row = (await db.query(`SELECT snapshot.* FROM (${SNAPSHOT_SQL}) snapshot
    JOIN public.subscriptions s ON s.id=$1::uuid
    JOIN public.clients c ON c.id=s.client_id
    WHERE c.id=$3::uuid AND c.principal_id=$4::uuid AND s.status='active'
      AND snapshot.purchase_facts#>'{renewalTerms,starterPack}' IS NOT NULL
      AND NOT EXISTS (SELECT FROM public.subscription_renewal_operations op
        WHERE op.subscription_id=s.id AND op.scheduled_at=s.next_cycle_at)`, [subscriptionId,renewalAt,clientId,principalId])).rows[0];
  const charge = await projectCharge(db, subscriptionId, row);
  if (!charge) return null;
  const { amountMinor, currency, regularAmountMinor, cadenceDays, items } = charge;
  return { amountMinor, currency, cadenceDays, items, ...(regularAmountMinor === undefined ? {} : { regularAmountMinor }) };
}

/** The next charge of a new subscription, or null when nothing certain can be said about it. */
async function enrollmentCharge(db: SubscriptionQueryExecutor, subscriptionId: string, clientId: string, nextCycleAt: unknown) {
  if (typeof nextCycleAt !== "string") return null;
  const row = (await db.query(`SELECT snapshot.* FROM (${SNAPSHOT_SQL}) snapshot
    JOIN public.subscriptions s ON s.id=$1::uuid
    WHERE s.client_id=$3::uuid AND s.status='active' AND s.next_cycle_at>clock_timestamp()
      AND NOT EXISTS (SELECT FROM public.subscription_renewal_operations op
        WHERE op.subscription_id=s.id AND op.scheduled_at=s.next_cycle_at)`, [subscriptionId, nextCycleAt, clientId])).rows[0];
  // Terms that the estimate cannot read must not hold the confirmation back.
  const charge = await projectCharge(db, subscriptionId, row).catch(() => null);
  if (!charge || !Number.isSafeInteger(charge.amountMinor) || charge.amountMinor <= 0) return null;
  const { amountMinor, currency, shippingMinor, taxPending, cadenceDays, regularAmountMinor, regularCadenceDays } = charge;
  return { amountMinor, currency, shippingMinor, taxPending, cadenceDays,
    ...(regularAmountMinor === undefined ? {} : { regularAmountMinor, regularCadenceDays }) };
}

async function projectCharge(db: SubscriptionQueryExecutor, subscriptionId: string, row?: Record<string, unknown>) {
  if (!row || !row.purchase_facts) return null;
  const cycle = correlation(row);
  if (cycle.status !== "correlated") return null;
  const terms = nativeRetainedTerms(row), marker = terms?.starterPack;
  let items = lines(row.bundle_template == null ? row.lines : subscriptionRecord(row.bundle_template).lines);
  let cadenceDays = Number(row.cadence_days);
  let regularAmountMinor: number | undefined;
  let regularCadenceDays: number | undefined;
  if (marker && cycle.logicalCycleNumber >= 2) {
    let regularItems = items;
    let regularCadence = cadenceDays;
    if (Number(row.template_version) === marker.basisTemplateVersion) {
      const plan = await readGraduation(db, subscriptionId, marker, items, terms.linePricing ?? []);
      regularItems = plan.finalLines;
      regularCadence = marker.graduation.cadenceDays;
    } else if (cadenceDays === marker.starterIntervalDays && !terms.normalCadenceDays?.includes(cadenceDays)) {
      regularCadence = marker.graduation.cadenceDays;
    }
    if (cycle.logicalCycleNumber === 2) {
      regularAmountMinor = nativeRenewalPrice(row, regularItems, 3, terms).totalAmountMinor;
      regularCadenceDays = regularCadence;
    } else {
      items = regularItems;
      cadenceDays = regularCadence;
    }
  }
  const price = nativeRenewalPrice(row, items, cycle.logicalCycleNumber, terms ?? null);
  return { ...(regularAmountMinor === undefined ? {} : { regularAmountMinor, regularCadenceDays }), amountMinor: price.totalAmountMinor, currency: price.currency, shippingMinor: price.shippingAmountMinor,
    discountMinor: price.discountAmountMinor ?? 0, taxPending: price.pricingMode === "net_fixed",
    previousMinor: row.previous_minor == null ? null : Number(row.previous_minor),
    previousDiscount: Number(row.previous_discount ?? 0), cadenceDays, editWindowHours: row.edit_window_hours,
    items: items.map(({ sku, quantity }) => ({ sku, quantity })) };

}

export interface NativeLifecycleNotice {
  id: string; messageKey: string; source: "dunning" | "event" | "reminder";
  subscriptionId: string; clientId: string; kind: string; templateSlug: string;
  payload: Record<string, unknown>; recoveryUrlPath: string | null;
  /** Stage this rendering until dispatch has rechecked the source. */
  reconciled?: true;
}
type NoticeCommand = { idempotencyKey: string; recipientReference: string; templateReference: string; accessGrantReference?: string };
type NoticeReceipt = { state: "accepted" | "failed"; deliveryReference: string | null; retryable?: boolean };
export interface NativeLifecycleMessagesOptions {
  /** Opt in to current, correlated renewal amounts and suppress obsolete reminders. */
  requireUpcomingCharge?: boolean;
  /** With reconcileChanges, hold the confirmation of a new subscription until its renewal terms exist. A held one uses
   * no attempt and no place in the batch, and run() reports it in `waitingForTerms`. The payload gains `enrollmentCharge`:
   * the next charge from the same estimate as the reminder, or null when there is none. */
  requireEnrollmentTerms?: boolean;
  /** With reconcileChanges and hasPriorAttempt, a notice that keeps failing makes room and is not dropped early.
   * The order of event, reminder and stock notices is new in each run, so none of them keeps the first place in the batch.
   * After the last attempt of the budget, an event, reminder or stock notice is tried once a day until it is 30 days old
   * or hasPriorAttempt finds transport evidence. A warning about a missing payment method waits 5 minutes after a
   * failure, then twice as long each time, at most 6 hours. Dunning and operator messages keep their own rules. */
  spreadRetries?: boolean;
  /** Native care worker owns stock outbox messages, reactivations and current-state reconciliation. */
  reconcileChanges?: boolean;
  /** Return true to leave the customer messages of a subscription for another worker. No text, receipt, refusal or attempt is
   * written, and they take no place in the batch. `withSession` must then give a second session while the first one is in use.
   * It does not apply to the messages for operators. */
  skipSubscription?: SkipSubscription;
  /** With reconcileChanges, report the current later schedule after all active parcels arrive. */
  reconcileDeliverySchedule?: boolean;
  /** With reconcileChanges, tell the customer once about a declined renewal that is never tried again, because its tax is
   * added on top of the price. `bind` gets the kind `subscription.renewal_declined` with `operationId`, `amountMinor`,
   * `currency` and `temporary`: true only when the same card can be expected to pay the next delivery. */
  reportDeclinedRenewals?: boolean;
  /** Stop dispatch only for a proven stale capture or changed frozen recipient. Preserve prior attempts for reconciliation. */
  isObsoleteCapture?(error: unknown): boolean;
  /** With reconcileChanges, check separate durable transport evidence before suppression or refusal
   * when no native receipt exists. Return false for an unattempted notice and throw if unavailable. */
  hasPriorAttempt?(messageKey: string): Promise<boolean>;
  /** Under the cause lock, restore an accepted native receipt from durable evidence without sending.
   * Return true only after restoration. Throw if evidence is unavailable. Used only with reconcileChanges. */
  reconcileAtRiskReceipt?(notice: Pick<NativeLifecycleNotice, "id" | "subscriptionId" | "clientId" | "messageKey" | "templateSlug">): Promise<boolean>;
  /** Release in-memory renderings after an opted-in bind, including on deferral. */
  discardBinding?(messageKey: string): void;
  /** Neutral safety defaults: 60-second lease, 6 attempts, 900-second backoff. Starter hosts supply explicit configured values. */
  dispatch?: { leaseSeconds?: number; maxAttempts?: number; transientBackoffSeconds?: number };
  /** Neutral safety default: 172800-second recency. Starter hosts supply an explicit configured window. */
  recovered?: { windowSeconds?: number };
  /** Trusted host timing/cap values. Seconds are explicit; day identities remain UTC. */
  notices?: { renewalMinSeconds?: number; renewalMaxSeconds?: number; ordinaryFreshnessSeconds?: number;
    starterFreshnessSeconds?: number; pauseWindowSeconds?: number; atRiskMinDays?: number; atRiskMaxDays?: number;
    atRiskMaxDaysPerCause?: number; operatorLeaseSeconds?: number; operatorMaxAttempts?: number;
    operatorHorizonSeconds?: number; operatorTransientBackoffSeconds?: number };
  /** One exclusive, autocommit connection per callback; never a transaction or shared session. */
  withSession<T>(work: (db: SubscriptionQueryExecutor) => Promise<T>): Promise<T>;
  /** Host composes the transactional delivery engine and durable receipt reader. */
  delivery: {
    send(command: NoticeCommand): Promise<NoticeReceipt>;
    readReceipt(key: string): Promise<NoticeReceipt | null>;
  };
  /** Trusted host rendering/locale/access-link binding. Never accepts browser-supplied recipient facts. */
  bind(notice: NativeLifecycleNotice, recipient: { email: string; firstName: string | null; country: string | null }): Promise<Omit<NoticeCommand, "idempotencyKey">>;
  /** Explicit operator fields only: no customer payload, recovery path or claim token. */
  bindOperator?(notice: { notificationId: string; caseId: string; templateSlug: string }, recipient: { email: string }): Promise<Omit<NoticeCommand, "idempotencyKey">>;
  /** Optional sink notified when per-notice dispatch throws; never aborts the batch. */
  onError?(context: { source: NativeLifecycleNotice["source"]; id: string; subscriptionId: string }, error: unknown): void;
}
const recipientHash = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const aliases: Record<string, string> = {
  "subscription.customer_self_service.swap_base_line": "subscription.package_changed",
  "subscription.customer_self_service.update_base_mix": "subscription.package_changed",
  "subscription.customer_self_service.update_portion": "subscription.package_changed",
  "subscription.activated": "subscription.created",
  "subscription.customer_self_service.pause": "subscription.paused",
  "subscription.customer_self_service.resume": "subscription.resumed",
  "subscription.system.auto_resume": "subscription.resumed",
  "subscription.customer_self_service.cancel": "subscription.cancelled",
  "subscription.customer_self_service.skip_next_cycle": "subscription.cycle_skipped",
  "subscription.customer_self_service.slide_next_cycle": "subscription.delivery_rescheduled",
  "subscription.customer_self_service.change_shipping_address": "subscription.address_changed",
  "subscription.customer_self_service.update_bundle": "subscription.package_changed",
  "subscription.customer_self_service.edit_future_terms": "subscription.package_changed",
  "subscription.customer_self_service.resize_bundle": "subscription.package_changed",
  "subscription.customer_self_service.update_package_template": "subscription.package_changed",
  "subscription.customer_self_service.update_plan_length": "subscription.package_changed",
  "subscription.customer_self_service.add_addon": "subscription.package_changed",
  "subscription.customer_self_service.remove_addon": "subscription.package_changed",
  "subscription.customer_self_service.update_addon_quantity": "subscription.package_changed",
};
/** A notice `x` with its receipt `r` that nobody sent, suppressed or refused. */
const unsettled = `r.state IS DISTINCT FROM 'accepted'
    AND NOT EXISTS(SELECT 1 FROM public.subscription_events done WHERE done.subscription_id=x.subscription_id
      AND done.event_type='subscription.notice.suppressed'
      AND done.idempotency_key='notice-suppressed:'||x.source||':'||x.id::text)
    AND NOT EXISTS(SELECT 1 FROM public.outbox_events done WHERE done.aggregate_type='subscription_notice'
      AND done.aggregate_id=x.subscription_id AND done.event_type='subscription.notice.suppressed'
      AND done.idempotency_key=x.subscription_id::text||':notice-suppressed:'||x.source||':'||x.id::text)
    AND NOT EXISTS (SELECT 1 FROM public.subscription_notice_refusals refused
      WHERE refused.source=x.source AND refused.source_id=x.id)`;
/** An activation event `e` of the subscription `s` that has no renewal terms yet. A cancelled one does not wait for them. */
const withoutTerms = `e.event_type='subscription.activated' AND s.status<>'cancelled'
  AND NOT EXISTS (SELECT FROM public.subscription_renewal_terms t WHERE t.subscription_id=s.id)`;
/** Policy values use PostgreSQL integer seconds and reject implicit coercion. */
function noticePolicy<T extends Record<string, number>>(input: unknown, defaults: T): T {
  if (input === undefined) return { ...defaults };
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !Object.hasOwn(defaults, key))) {
    throw new Error("subscription_notice_options_invalid");
  }
  const result = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof T)[]) {
    const value = (input as Partial<T>)[key];
    if (value === undefined) continue;
    if (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647) {
      throw new Error("subscription_notice_options_invalid");
    }
    result[key] = value;
  }
  return result;
}
/** Scheduled trusted-host binding. Existing ledgers own facts; the transactional delivery engine owns delivery receipts.
 * Session advisory locks serialize this binding's sends without a transaction across transport.
 * A transport must preserve command idempotency on ambiguous acceptance; no live-provider claim. */
export function createPostgresLifecycleMessages(options: NativeLifecycleMessagesOptions) {
  const delivery = options.delivery;
  const dispatch = noticePolicy(options.dispatch, { leaseSeconds: 60, maxAttempts: 6, transientBackoffSeconds: 900 });
  const recovered = noticePolicy(options.recovered, { windowSeconds: 172800 });
  const policy = noticePolicy(options.notices, { renewalMinSeconds: 259200, renewalMaxSeconds: 432000,
    ordinaryFreshnessSeconds: 432000, starterFreshnessSeconds: 86400, pauseWindowSeconds: 259200,
    atRiskMinDays: 2, atRiskMaxDays: 5, atRiskMaxDaysPerCause: 2, operatorLeaseSeconds: 300,
    operatorMaxAttempts: 6, operatorHorizonSeconds: 82800, operatorTransientBackoffSeconds: 600 });
  if (policy.renewalMinSeconds > policy.renewalMaxSeconds || policy.atRiskMinDays > policy.atRiskMaxDays) {
    throw new Error("subscription_notice_options_invalid");
  }
  if ((options.requireEnrollmentTerms && !options.reconcileChanges)
    || (options.spreadRetries && !(options.reconcileChanges && options.hasPriorAttempt))) throw new Error("subscription_notice_options_invalid");
  const readChange = async (db: SubscriptionQueryExecutor, row: Record<string, unknown>, kind: string) => {
    const change = await currentChange(db, row, kind);
    return change && kind === "subscription.created" && options.requireEnrollmentTerms ? { ...change, enrollmentCharge:
      await enrollmentCharge(db, String(row.subscription_id), String(row.client_id), change.nextCycleAt) } : change;
  };
  const reactivate = "subscription.customer_self_service.reactivate";
  const eventKinds = [...Object.keys(aliases), "subscription.pause_reminder_due"];
  const bundle = "subscription.bundle_template_changed";
  if (options.reconcileChanges) eventKinds.push(reactivate, bundle);
  return {
    async run(limit = 25) {
      if (!Number.isInteger(limit) || limit < 1 || limit > maxNoticeBatch) throw new Error("subscription_notice_limit_invalid");
      return options.withSession(async db => {
        const result: { sent: number; replayed: number; requeued: number; failed: number; skipped: number; busy: number; stale: number;
          waitingForTerms?: { count: number; oldestAt: string | null } }
          = { sent: 0, replayed: 0, requeued: 0, failed: 0, skipped: 0, busy: 0, stale: 0 };
        const spread = options.spreadRetries === true;
        const enabledBySlug = new Map<string, unknown>();
        const recipientByClientId = new Map<string, Recipient | null>();
        const consentByKey = new Map<string, unknown>();
        // Any worker can record that a reminder is due. Leave room for the skipped ones.
        const reminders = options.skipSubscription ? longestPage : limit;
        await db.query("SELECT public.dunning_lifecycle_renewal_reminder_enqueue($1::integer,$2::integer,$3::integer,$4::integer,$5::integer)",
          [reminders, policy.renewalMinSeconds, policy.renewalMaxSeconds, policy.ordinaryFreshnessSeconds, policy.starterFreshnessSeconds]);
        await db.query("SELECT public.dunning_lifecycle_pause_reminder_dispatch($1::integer,$2::integer)", [reminders, policy.pauseWindowSeconds]);
        await reconcileSystemNotices(db);
        await runAtRiskNotices(options, db, limit, policy, result);
        await runOperatorNotices(options, db, limit, policy, result);
        const dunning = (await holdSkipped(options, `SELECT id,subscription_id FROM public.subscription_dunning_notifications
          WHERE recipient_kind='customer' AND attempt_count<${Number(dispatch.maxAttempts)} AND (status='queued' OR status='sending' AND lease_expires_at<=now()+interval '1 minute') AND scheduled_at<=now()+interval '1 minute'
          ORDER BY status='sending' AND lease_expires_at>now() OR scheduled_at>now(),scheduled_at,created_at`, "SELECT id FROM public.subscription_dunning_notifications WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", limit,
        places => db.query(`SELECT *,${decisionProbe} FROM public.subscription_dunning_claim_batch($1::integer,$2::integer,$3::integer)`,
          [places, dispatch.leaseSeconds, dispatch.maxAttempts])))?.rows ?? [];
        const declines = options.reconcileChanges && options.reportDeclinedRenewals
          && (await db.query(`SELECT ${decisionProbe}`)).rows[0]?.decision_installed === true;
        const sources = await unskippedPage(spread ? limit + maxNoticeBatch : limit, options.skipSubscription, async page => (await db.query(`WITH sources AS (
          SELECT e.id,'event' AS source,e.subscription_id,s.client_id,e.event_type AS kind,e.payload,false AS outbox,e.occurred_at AS noticed_at
          FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
          WHERE e.event_type=ANY($2::text[])${options.requireEnrollmentTerms ? ` AND NOT (${withoutTerms})` : ""}
          UNION ALL SELECT e.id,'event',e.aggregate_id,s.client_id,e.event_type,e.payload,true,e.created_at
          FROM public.outbox_events e JOIN public.subscriptions s ON s.id=e.aggregate_id
          WHERE e.aggregate_type='subscription_notice' AND e.event_type='subscription.pause_reminder_due'
          ${options.reconcileChanges && options.reconcileDeliverySchedule ? `
          UNION ALL SELECT id,'event',subscription_id,client_id,'subscription.delivery_rescheduled','{}'::jsonb,false,("changedAt"#>>'{}')::timestamptz
          FROM (${deliverySchedules}) schedule` : ""}
          ${declines ? `
          UNION ALL SELECT id,'event',subscription_id,client_id,'subscription.renewal_declined','{}'::jsonb,false,created_at
          FROM (${declinedRenewals}) declined` : ""}
          UNION ALL SELECT r.id,'reminder',r.subscription_id,s.client_id,
          CASE r.reminder_kind WHEN 'pause_ending' THEN 'subscription.pause_reminder_due' ELSE 'subscription.renewal_upcoming' END,
          jsonb_build_object('reminderDay',r.reminder_day)||CASE WHEN r.renewal_at IS NOT NULL
            THEN jsonb_build_object('renewalAt',to_char(r.renewal_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
            ELSE coalesce(f.payload,'{}'::jsonb) END,false,r.enqueued_at
          FROM public.subscription_reminder_ledger r JOIN public.subscriptions s ON s.id=r.subscription_id
          LEFT JOIN public.subscription_events f ON f.subscription_id=r.subscription_id
            AND f.event_type='subscription.reminder.renewal_facts'
            AND f.idempotency_key='renewal-reminder:'||to_char(r.reminder_day,'YYYY-MM-DD') AND r.reminder_kind='renewal_due_soon'
        ) SELECT x.*,COALESCE(r.attempt_count,0)>=$3::integer AS daily FROM sources x LEFT JOIN public.transactional_delivery_receipts r
          ON r.idempotency_key='subscription-notice:'||x.source||':'||x.id::text
          WHERE (COALESCE(r.attempt_count,0)<$3::integer${spread ? ` OR ${dailyTry("x.noticed_at")}` : ""}) AND ${unsettled}
          ORDER BY ${spread ? newOrder("x.id") : "x.id"} LIMIT $1::integer`,
        [page, eventKinds, dispatch.maxAttempts])).rows, row => row.subscription_id);
        if (options.requireEnrollmentTerms) {
          const waiting: Record<string, unknown>[] = [];
          const held = (await db.query(`SELECT x.subscription_id,to_jsonb(x.occurred_at)#>>'{}' AS at
            FROM (SELECT e.id,'event' AS source,e.subscription_id,e.occurred_at FROM public.subscription_events e
              JOIN public.subscriptions s ON s.id=e.subscription_id WHERE ${withoutTerms}) x
            LEFT JOIN public.transactional_delivery_receipts r ON r.idempotency_key='subscription-notice:event:'||x.id::text
            WHERE ${unsettled} ORDER BY x.occurred_at`)).rows;
          for (const row of held) if (!await options.skipSubscription?.(String(row.subscription_id))) waiting.push(row);
          result.waitingForTerms = { count: waiting.length, oldestAt: waiting.length ? String(waiting[0].at) : null };
        }
        const rows: Record<string, unknown>[] = [...dunning.map(row => ({ ...row, source: "dunning", client_id: row.recipient_ref, kind: row.notification_kind })),
          ...await takeTurns(options, limit, sources, result)];
        if (options.reconcileChanges) {
          rows.push(...await takeTurns(options, limit, await unskippedPage(spread ? limit + maxNoticeBatch : limit, options.skipSubscription,
            page => stockNotices(db, page, dispatch.maxAttempts, spread), row => row.subscription_id), result));
        }
        for (const row of rows) {
          // A payment message can be written between the list of the skipped ones and the claim. Give it back with its attempt.
          if (row.source === "dunning" && await options.skipSubscription?.(String(row.subscription_id))) {
            await db.query(`UPDATE public.subscription_dunning_notifications SET status='queued',attempt_count=attempt_count-1,
              claim_token=NULL,lease_expires_at=NULL,payload=payload-'claimToken' WHERE id=$1::uuid AND claim_token=$2::uuid AND status='sending'`, [row.id, row.claim_token]);
            result.skipped++; continue;
          }
          const source = row.source as NativeLifecycleNotice["source"];
          const key = noticeKey(row);
          const locked = (await db.query("SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS locked", [key])).rows[0]?.locked;
          if (locked !== true) { result.busy++; continue; }
          const settle = async (status: "sent" | "queued" | "failed" | "skipped", reference: string) => {
            if (source !== "dunning") {
              if (row.stock_key && (status === "sent" || status === "skipped")) {
                await db.query(`UPDATE public.outbox_events SET status='processed',processed_at=now(),error=NULL
                  WHERE id=$1::uuid AND idempotency_key=$2 AND aggregate_type='subscription_stock_wait' AND status='pending'`,
                [row.id, key]);
              }
              if (row.outbox === true && (status === "sent" || status === "skipped")) await completeSystemNotice(db, String(row.id));
              return true;
            }
            if (status === "sent") return (await db.query(
              "SELECT public.subscription_dunning_mark_sent($1::uuid,$2::uuid,$3) AS ok",
              [row.id, row.claim_token, reference])).rows[0]?.ok === true;
            return (await db.query(`SELECT public.subscription_dunning_mark_result($1::uuid,$2::uuid,$3,$4,
              CASE WHEN $3='queued' THEN clock_timestamp()+make_interval(secs=>$5::integer) END) AS ok`,
            [row.id, row.claim_token, status, reference, dispatch.transientBackoffSeconds])).rows[0]?.ok === true;
          };
          const reconciled = options.reconcileChanges && source !== "dunning";
          const refused = async () => (await db.query(`SELECT source_id FROM public.subscription_notice_refusals
            WHERE source=$1 AND source_id=$2::uuid`, [source, row.id])).rows.length > 0;
          let binding = false;
          try {
            if (!reconciled && source !== "dunning" && await refused()) {
              result.skipped++; continue;
            }
            if (source === "dunning" && row.recipient_kind !== "customer") throw new Error("subscription_notice_recipient_unsupported");
            if (source === "dunning" && !(await db.query(`SELECT id FROM public.subscription_dunning_notifications
              WHERE id=$1::uuid AND claim_token=$2::uuid AND status='sending' AND lease_expires_at>clock_timestamp()`, [row.id, row.claim_token])).rows.length) {
              result.stale++; continue;
            }
            const prior = await delivery.readReceipt(key);
            if (prior?.state === "accepted") {
              if (!prior.deliveryReference) throw new Error("subscription_notice_receipt_invalid");
              if (await settle("sent", prior.deliveryReference)) result.replayed++; else result.stale++;
              continue;
            }
            const kind = row.kind === reactivate ? "subscription.resumed" : row.kind === bundle ? "subscription.package_changed"
              : aliases[String(row.kind)] ?? String(row.kind);
            const upcoming = source === "reminder" && kind === "subscription.renewal_upcoming" && options.requireUpcomingCharge;
            // The first worker may have settled this row after the batch query.
            if ((reconciled && await refused()) || ((reconciled || upcoming) && await noticeSuppressed(db, String(row.subscription_id), source, String(row.id)))) {
              await settle("skipped", "notice_already_settled");
              result.skipped++; continue;
            }
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const suppress = async (reason: string) => {
              const reconcile = reconciled ? await requiresNoticeReconciliation(options, key, prior, reason)
                : upcoming && prior?.state === "failed";
              await systemNoticeIdentity(db, String(row.subscription_id), "subscription.notice.suppressed",
                `notice-suppressed:${source}:${row.id}`, { reason, source, sourceId: String(row.id) }, true);
              await settle("skipped", reason);
              if (reconcile) throw new Error("subscription_notice_reconciliation_required");
              result.skipped++;
            };
            const change = options.reconcileChanges && source === "event" && kind !== "subscription.pause_reminder_due"
              ? await readChange(db, row, kind) : null;
            if (change === undefined) { await suppress("change_superseded"); continue; }
            if (change) Object.assign(payload, change, { reactivated: row.kind === reactivate });
            if (kind === "subscription.pause_reminder_due") {
              const window = (await db.query(`SELECT w.id,public.subscription_pause_reminder_facts(w.id) AS facts,w.ends_at>clock_timestamp() AS future
                FROM public.subscription_pause_windows w
                JOIN public.subscriptions s ON s.id=w.subscription_id
                WHERE w.subscription_id=$1::uuid AND s.status='paused'
                  AND public.subscription_pause_window_is_current(w)
                  AND (($2::uuid IS NOT NULL AND w.id=$2::uuid)
                    OR ($2::uuid IS NULL AND (w.ends_at AT TIME ZONE 'UTC')::date=$3::date))
                  AND CASE WHEN $4::text IS NULL THEN NOT EXISTS (
                    SELECT 1 FROM public.subscription_events edit WHERE edit.subscription_id=w.subscription_id
                      AND edit.event_type='subscription.customer_self_service.set_pause_resume_date'
                      AND edit.payload->>'pauseWindowId'=w.id::text
                  ) WHEN pg_catalog.pg_input_is_valid($4::text,'timestamptz') THEN w.ends_at=$4::timestamptz
                    ELSE false END
                ORDER BY w.starts_at DESC,w.id LIMIT 1`, [row.subscription_id, payload.pauseWindowId ?? null,
                source === "reminder" ? payload.reminderDay ?? null : null, payload.pauseEndsAt ?? null])).rows[0];
              if (!window || (options.reconcileChanges && !window.future)) {
                await suppress("pause_window_resolved"); continue;
              }
              if (options.reconcileChanges || source === "reminder") Object.assign(payload, window.facts);
            }
            if (kind === "subscription.renewal_upcoming" && typeof payload.renewalAt === "string") {
              const facts = (await db.query(`SELECT next_cycle_at=$2::timestamptz AS matching,
                status='active' AND next_cycle_at>clock_timestamp() AS current_renewal,
                public.subscription_renewal_purchase_terms(id) AS facts FROM public.subscriptions WHERE id=$1::uuid`,
              [row.subscription_id, payload.renewalAt])).rows[0];
              if (options.reconcileChanges && (!facts?.matching || !facts.current_renewal)) {
                await suppress("renewal_no_longer_eligible"); continue;
              }
              payload.phaseFactsAllowed = facts?.matching === true;
              payload.phaseFacts = facts?.matching === true ? facts.facts ?? null : null;
            }
            const clientId = String(row.client_id);
            const renewalAt = payload.renewalAt;
            if (upcoming) {
              const projected = payload.phaseFactsAllowed && typeof renewalAt === "string"
                ? await upcomingCharge(db, String(row.subscription_id), renewalAt, clientId) : null;
              if (!projected) {
                await suppress("renewal_no_longer_eligible");
                continue;
              }
              payload.upcomingCharge = projected.charge;
              recipientByClientId.set(clientId, projected.recipient);
            }
            if (source === "dunning" && kind === "payment_recovered" && !(await db.query(`SELECT id
              FROM public.subscription_dunning_cases WHERE id=$1::uuid AND subscription_id=$2::uuid
                AND client_id=$3::uuid AND status='recovered'
                AND recovered_at>=clock_timestamp()-make_interval(secs=>$4::integer)`,
            [row.case_id, row.subscription_id, row.client_id, recovered.windowSeconds])).rows.length) {
              if (await settle("skipped", "notice_recovery_ineligible")) result.skipped++; else result.stale++;
              continue;
            }
            const recoverySource = source === "dunning" && kind === "payment_recovery"
              ? (await db.query(`SELECT template_slug,payload FROM public.subscription_dunning_notifications
                WHERE case_id=$1::uuid AND recipient_kind='customer' AND notification_kind='payment_failed'
                ORDER BY created_at DESC,id DESC LIMIT 1`, [row.case_id])).rows[0] : undefined;
            if (kind === "payment_recovery" && !recoverySource) {
              if (await settle("skipped", "notice_source_unavailable")) result.skipped++; else result.stale++;
              continue;
            }
            const templateSlug = recoverySource ? String(recoverySource.template_slug)
              : subscriptionLifecycleTemplate(kind, Number(row.retry_attempt ?? 0));
            if (!templateSlug) throw new Error("subscription_notice_kind_unsupported");
            if (!recipientByClientId.has(clientId)) {
              recipientByClientId.set(
                clientId,
                ((await db.query("SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient", [row.client_id])).rows[0]?.recipient ?? null) as Recipient | null,
              );
            }
            const recipient = recipientByClientId.get(clientId) ?? null;
            if (!enabledBySlug.has(templateSlug)) {
              enabledBySlug.set(
                templateSlug,
                (await db.query("SELECT public.communications_notification_control_enabled($1::text[]) AS enabled", [["subscription", templateSlug]])).rows[0]?.enabled,
              );
            }
            const enabled = enabledBySlug.get(templateSlug);
            const emailHash = recipient && recipientHash(recipient.email);
            const consentPurpose = source === "dunning" ? "subscription_dunning" : "transactional";
            let consent: unknown;
            if (recipient) {
              const consentKey = `${emailHash}:${consentPurpose}`;
              if (!consentByKey.has(consentKey)) {
                consentByKey.set(
                  consentKey,
                  (await db.query("SELECT public.communications_recipient_consent_state($1,$2::text[]) AS state",
                    [emailHash, [consentPurpose]])).rows[0]?.state,
                );
              }
              consent = consentByKey.get(consentKey);
            }
            const refusePolicy = async () => {
              if (source === "dunning") {
                const skipped = (await db.query("SELECT public.subscription_dunning_mark_result($1::uuid,$2::uuid,'skipped','notice_policy_refused',NULL) AS ok", [row.id, row.claim_token])).rows[0]?.ok;
                if (skipped !== true) { result.stale++; return; }
              } else {
                const reconcile = await requiresNoticeReconciliation(options, key, prior);
                await db.query(`INSERT INTO public.subscription_notice_refusals(source,source_id,reason)
                  VALUES($1,$2::uuid,'notice_policy_refused') ON CONFLICT (source,source_id) DO NOTHING`, [source, row.id]);
                await settle("skipped", "notice_policy_refused");
                if (reconcile) throw new Error("subscription_notice_reconciliation_required");
              }
              result.skipped++;
            };
            if (!recipient || enabled !== true || consent !== "unknown") { await refusePolicy(); continue; }
            const notice: NativeLifecycleNotice = { id: String(row.id), messageKey: key, source,
              subscriptionId: String(row.subscription_id), clientId: String(row.client_id), kind, templateSlug,
              payload: (recoverySource?.payload ?? payload) as Record<string, unknown>, recoveryUrlPath: row.recovery_url_path == null ? null : String(row.recovery_url_path) };
            const skipPayment = async () => {
              if (await settle("skipped", "notice_payment_ineligible")) result.skipped++; else result.stale++;
            };
            // Binding can issue a repair link. A callback can also settle the
            // cycle while the host is rendering, before transport acceptance.
            if (source === "dunning") {
              const current = await paymentNoticeCurrent(db, row);
              if (!current) { await skipPayment(); continue; }
              if (current.show_retry === false) delete notice.payload.nextRetryAt;
            }
            if (reconciled) { notice.reconciled = true; binding = true; }
            let command;
            try { command = await options.bind(notice, recipient); }
            catch (error) {
              if (source === "dunning") {
                if (!options.isObsoleteCapture?.(error)) throw error;
                await skipPayment(); continue;
              }
              if ((!reconciled && !upcoming) || !options.isObsoleteCapture?.(error)) throw error;
              await suppress(reconciled ? "notice_capture_obsolete" : "renewal_capture_obsolete"); continue;
            }
            if (!upcoming && options.reconcileChanges && kind === "subscription.renewal_upcoming" &&
              !(await db.query(`SELECT id FROM public.subscriptions WHERE id=$1::uuid AND client_id=$2::uuid
                AND status='active' AND next_cycle_at=$3::timestamptz AND next_cycle_at>clock_timestamp()`,
              [row.subscription_id, row.client_id, payload.renewalAt ?? null])).rows.length) {
              await suppress("renewal_no_longer_eligible"); continue;
            }
            if (options.reconcileChanges && kind === "subscription.pause_reminder_due" &&
              !(await db.query(`SELECT w.id FROM public.subscription_pause_windows w
                JOIN public.subscriptions s ON s.id=w.subscription_id AND s.client_id=$2::uuid
                WHERE s.id=$1::uuid AND s.status='paused' AND w.id=$3::uuid AND w.ends_at=$4::timestamptz
                  AND w.ends_at>clock_timestamp() AND public.subscription_pause_window_is_current(w)`,
              [row.subscription_id, row.client_id, payload.pauseWindowId, payload.pauseEndsAt])).rows.length) {
              await suppress("pause_window_resolved"); continue;
            }
            if (options.reconcileChanges) {
              const current = change && await readChange(db, row, kind);
              if (change && !current) { await suppress("change_superseded"); continue; }
              // A real policy refusal takes precedence over refreshable rendering changes.
              const contact = (await db.query(`SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient
                WHERE public.communications_notification_control_enabled($2::text[])
                  AND public.communications_recipient_consent_state($3,$4::text[])='unknown'`,
              [clientId, ["subscription", templateSlug], emailHash, [consentPurpose]])).rows[0]?.recipient as typeof recipient | null;
              // Dunning already froze the message and grant. Only staged notices can be rendered again.
              if (!contact || (!reconciled && contact.email !== recipient.email)) { await refusePolicy(); continue; }
              const changed = reconciled && !isDeepStrictEqual(contact, recipient);
              // A projected reminder cannot refresh its recipient, even if the original details return.
              if (changed && upcoming) { await suppress("renewal_capture_obsolete"); continue; }
              // A new mailbox needs its own consent check and must always bind again.
              if (contact.email !== recipient.email && (await db.query(
                "SELECT public.communications_recipient_consent_state($1,$2::text[]) AS state",
                [recipientHash(contact.email), [consentPurpose]])).rows[0]?.state !== "unknown") {
                await refusePolicy(); continue;
              }
              if (changed || !isDeepStrictEqual(change, current)) { result.requeued++; continue; }
            }
            // Binding can outlive a same-date edit or recipient change. Bypass the batch cache
            // under the source advisory lock. No database transaction spans transport.
            if (upcoming && typeof renewalAt === "string") {
              const current = await upcomingCharge(db, notice.subscriptionId, renewalAt, clientId);
              if (!current || !isDeepStrictEqual(current.charge, payload.upcomingCharge)
                || !isDeepStrictEqual(current.recipient, recipient)) {
                await suppress("renewal_capture_obsolete");
                continue;
              }
            }
            if (source === "dunning") {
              const current = await paymentNoticeCurrent(db, row);
              if (!current || (current.show_retry === false && notice.payload.nextRetryAt)) { await skipPayment(); continue; }
            }
            const receipt = await delivery.send({ ...command, idempotencyKey: key });
            if (receipt.state === "failed") {
              if (receipt.retryable !== undefined && typeof receipt.retryable !== "boolean") {
                throw new Error("subscription_notice_receipt_invalid");
              }
              const status = source === "dunning" && receipt.retryable !== false ? "queued" : "failed";
              const reason = status === "queued" ? "notice_delivery_unavailable" : "notice_delivery_rejected";
              if (!await settle(status, reason)) result.stale++;
              else if (status === "queued") result.requeued++;
              else result.failed++;
            } else {
              if (receipt.state !== "accepted" || !receipt.deliveryReference) throw new Error("subscription_notice_receipt_invalid");
              if (await settle("sent", receipt.deliveryReference)) result.sent++; else result.stale++;
            }
          } catch (error) {
            // Acceptance may be unknown. The existing receipt and lease own recovery.
            result.failed++;
            if (options.onError) {
              try {
                options.onError({ source, id: String(row.id), subscriptionId: String(row.subscription_id) }, error);
              } catch {
                // Never allow an error sink to abort the remaining batch or skip advisory unlock.
              }
            }
          } finally {
            try { if (binding) options.discardBinding?.(key); }
            finally { await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [key]); }
          }
        }
        return result;
      });
    },
  };
}
