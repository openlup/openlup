import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { subscriptionLifecycleTemplate } from "./lifecycleMessages.js";
import type { SubscriptionQueryExecutor } from "./postgresRenewalStore.js";
import { maxNoticeBatch, currentChange, noticeSuppressed, stockNotices, completeSystemNotice, reconcileSystemNotices, runAtRiskNotices, runOperatorNotices, systemNoticeIdentity } from "./postgresNoticeExtensions.js";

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
  /** Native care worker owns stock outbox messages, reactivations and current-state reconciliation. */
  reconcileChanges?: boolean;
  /** Stop dispatch only for a proven stale capture or changed frozen recipient. Preserve prior attempts for reconciliation. */
  isObsoleteCapture?(error: unknown): boolean;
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
  const reactivate = "subscription.customer_self_service.reactivate";
  const eventKinds = [...Object.keys(aliases), "subscription.pause_reminder_due"];
  const bundle = "subscription.bundle_template_changed";
  if (options.reconcileChanges) eventKinds.push(reactivate, bundle);
  return {
    async run(limit = 25) {
      if (!Number.isInteger(limit) || limit < 1 || limit > maxNoticeBatch) throw new Error("subscription_notice_limit_invalid");
      return options.withSession(async db => {
        const result = { sent: 0, replayed: 0, requeued: 0, failed: 0, skipped: 0, busy: 0, stale: 0 };
        const enabledBySlug = new Map<string, unknown>();
        const recipientByClientId = new Map<string, { email: string; firstName: string | null; country: string | null } | null>();
        const consentByKey = new Map<string, unknown>();
        await db.query("SELECT public.dunning_lifecycle_renewal_reminder_enqueue($1::integer,$2::integer,$3::integer,$4::integer,$5::integer)",
          [limit, policy.renewalMinSeconds, policy.renewalMaxSeconds, policy.ordinaryFreshnessSeconds, policy.starterFreshnessSeconds]);
        await db.query("SELECT public.dunning_lifecycle_pause_reminder_dispatch($1::integer,$2::integer)", [limit, policy.pauseWindowSeconds]);
        await reconcileSystemNotices(db);
        await runAtRiskNotices(options, db, limit, policy, result);
        await runOperatorNotices(options, db, limit, policy, result);
        const dunning = (await db.query("SELECT * FROM public.subscription_dunning_claim_batch($1::integer,$2::integer,$3::integer)",
          [limit, dispatch.leaseSeconds, dispatch.maxAttempts])).rows;
        const sources = (await db.query(`WITH sources AS (
          SELECT e.id,'event' AS source,e.subscription_id,s.client_id,e.event_type AS kind,e.payload,false AS outbox
          FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
          WHERE e.event_type=ANY($2::text[])
          UNION ALL SELECT e.id,'event',e.aggregate_id,s.client_id,e.event_type,e.payload,true
          FROM public.outbox_events e JOIN public.subscriptions s ON s.id=e.aggregate_id
          WHERE e.aggregate_type='subscription_notice' AND e.event_type='subscription.pause_reminder_due'
          UNION ALL SELECT r.id,'reminder',r.subscription_id,s.client_id,
          CASE r.reminder_kind WHEN 'pause_ending' THEN 'subscription.pause_reminder_due' ELSE 'subscription.renewal_upcoming' END,
          jsonb_build_object('reminderDay',r.reminder_day)||CASE WHEN r.renewal_at IS NOT NULL
            THEN jsonb_build_object('renewalAt',to_char(r.renewal_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
            ELSE coalesce(f.payload,'{}'::jsonb) END,false
          FROM public.subscription_reminder_ledger r JOIN public.subscriptions s ON s.id=r.subscription_id
          LEFT JOIN public.subscription_events f ON f.subscription_id=r.subscription_id
            AND f.event_type='subscription.reminder.renewal_facts'
            AND f.idempotency_key='renewal-reminder:'||to_char(r.reminder_day,'YYYY-MM-DD') AND r.reminder_kind='renewal_due_soon'
        ) SELECT x.* FROM sources x LEFT JOIN public.transactional_delivery_receipts r
          ON r.idempotency_key='subscription-notice:'||x.source||':'||x.id::text
          WHERE r.state IS DISTINCT FROM 'accepted' AND COALESCE(r.attempt_count,0)<$3::integer
            AND NOT EXISTS(SELECT 1 FROM public.subscription_events done WHERE done.subscription_id=x.subscription_id
              AND done.event_type='subscription.notice.suppressed'
              AND done.idempotency_key='notice-suppressed:'||x.source||':'||x.id::text)
            AND NOT EXISTS(SELECT 1 FROM public.outbox_events done WHERE done.aggregate_type='subscription_notice'
              AND done.aggregate_id=x.subscription_id AND done.event_type='subscription.notice.suppressed'
              AND done.idempotency_key=x.subscription_id::text||':notice-suppressed:'||x.source||':'||x.id::text)
            AND NOT EXISTS (SELECT 1 FROM public.subscription_notice_refusals refused
              WHERE refused.source=x.source AND refused.source_id=x.id)
          ORDER BY x.id LIMIT $1::integer`, [limit, eventKinds, dispatch.maxAttempts])).rows;
        const rows: Record<string, unknown>[] = [...dunning.map(row => ({ ...row, source: "dunning", client_id: row.recipient_ref, kind: row.notification_kind })), ...sources];
        if (options.reconcileChanges) rows.push(...await stockNotices(db, limit, dispatch.maxAttempts));
        for (const row of rows) {
          const source = row.source as NativeLifecycleNotice["source"];
          const key = typeof row.stock_key === "string" ? row.stock_key : `subscription-notice:${source}:${row.id}`;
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
            // The first worker may have settled this row after the batch query.
            if (reconciled && (await refused() || await noticeSuppressed(db, String(row.subscription_id), source, String(row.id)))) {
              await settle("skipped", "notice_already_settled");
              result.skipped++; continue;
            }
            const kind = row.kind === reactivate ? "subscription.resumed" : row.kind === bundle ? "subscription.package_changed"
              : aliases[String(row.kind)] ?? String(row.kind);
            const payload = (row.payload ?? {}) as Record<string, unknown>;
            const suppress = async (reason: string) => {
              await systemNoticeIdentity(db, String(row.subscription_id), "subscription.notice.suppressed",
                `notice-suppressed:${source}:${row.id}`, { reason, source, sourceId: String(row.id) }, true);
              await settle("skipped", reason);
              // A crash can leave an email attempt without a native receipt.
              if (reconciled && (prior?.state === "failed" || reason === "notice_capture_obsolete")) {
                throw new Error("subscription_notice_reconciliation_required");
              }
              result.skipped++;
            };
            const change = options.reconcileChanges && source === "event" && kind !== "subscription.pause_reminder_due"
              ? await currentChange(db, row, kind) : null;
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
            const clientId = String(row.client_id);
            if (!recipientByClientId.has(clientId)) {
              recipientByClientId.set(
                clientId,
                ((await db.query("SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient", [row.client_id])).rows[0]?.recipient ?? null) as { email: string; firstName: string | null; country: string | null } | null,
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
                await db.query(`INSERT INTO public.subscription_notice_refusals(source,source_id,reason)
                  VALUES($1,$2::uuid,'notice_policy_refused') ON CONFLICT (source,source_id) DO NOTHING`, [source, row.id]);
                await settle("skipped", "notice_policy_refused");
                if (reconciled && prior?.state === "failed") throw new Error("subscription_notice_reconciliation_required");
              }
              result.skipped++;
            };
            if (!recipient || enabled !== true || consent !== "unknown") { await refusePolicy(); continue; }
            const notice: NativeLifecycleNotice = { id: String(row.id), messageKey: key, source,
              subscriptionId: String(row.subscription_id), clientId: String(row.client_id), kind, templateSlug,
              payload: (recoverySource?.payload ?? payload) as Record<string, unknown>, recoveryUrlPath: row.recovery_url_path == null ? null : String(row.recovery_url_path) };
            if (reconciled) { notice.reconciled = true; binding = true; }
            let command;
            try { command = await options.bind(notice, recipient); }
            catch (error) {
              if (!reconciled || !options.isObsoleteCapture?.(error)) throw error;
              await suppress("notice_capture_obsolete"); continue;
            }
            if (options.reconcileChanges && kind === "subscription.renewal_upcoming" &&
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
              const current = change && await currentChange(db, row, kind);
              if (change && !current) { await suppress("change_superseded"); continue; }
              // A real policy refusal takes precedence over refreshable rendering changes.
              const contact = (await db.query(`SELECT public.dunning_lifecycle_recipient($1::uuid) AS recipient
                WHERE public.communications_notification_control_enabled($2::text[])
                  AND public.communications_recipient_consent_state($3,$4::text[])='unknown'`,
              [clientId, ["subscription", templateSlug], emailHash, [consentPurpose]])).rows[0]?.recipient as typeof recipient | null;
              // Dunning already froze the message and grant. Only staged notices can be rendered again.
              if (!contact || (!reconciled && contact.email !== recipient.email)) { await refusePolicy(); continue; }
              const changed = reconciled && !isDeepStrictEqual(contact, recipient);
              // A new mailbox needs its own consent check and must always bind again.
              if (contact.email !== recipient.email && (await db.query(
                "SELECT public.communications_recipient_consent_state($1,$2::text[]) AS state",
                [recipientHash(contact.email), [consentPurpose]])).rows[0]?.state !== "unknown") {
                await refusePolicy(); continue;
              }
              if (changed || !isDeepStrictEqual(change, current)) { result.requeued++; continue; }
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
