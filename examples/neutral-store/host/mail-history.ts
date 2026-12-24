import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import type { OperationValue } from '../shared/api.ts';
import type { OperationInput } from '../shared/operation-types.ts';
import type { StoreConfig } from '../shared/config.ts';
import { isPolish } from '../shared/locales.ts';
import type { StoreEmailDelivery, StoreEmailMessage } from './email-delivery.ts';
import { linkContactRefusals, signedBody } from './order-mail.ts';
import { parcelDetails, subjects } from './post-purchase-mail.ts';
import type { PrivateCapture } from './private-capture.ts';
import { paidMailKey } from './paid-mail-artifact.ts';

export interface MailTools { delivery: StoreEmailDelivery; capture: PrivateCapture }
type Item = OperationValue<'operator.commsHistory'>['items'][number];
type Lookup = OperationInput<'operator.commsHistory'>;
type Request = OperationInput<'operator.commsCopy'>;
const delivered = 'commerce.shipment.delivered';
const paid = 'commerce.order.paid.email';
const orderKinds = [paid, 'commerce.checkout.expired', 'commerce.payment.failed', 'commerce.checkout_recovery', 'commerce.order.cancelled',
  'commerce.shipment.dispatched', delivered, 'commerce.shipment.exception', 'commerce.order.refund_processed'];
const skipped = new Set(['recipient_unresolved', 'channel_policy_unknown', 'channel_owns_buyer_comms',
  'internal_fulfillment_hold', 'parcel_unconfirmed', 'refund_unconfirmed', 'checkout_recovery_no_longer_allowed',
  'order_not_cancelled', 'method_risk_resolved', 'change_superseded', 'pause_window_resolved', 'renewal_no_longer_eligible', 'notice_capture_obsolete',
  'notice_recovery_ineligible', 'notice_source_unavailable', 'notice_payment_ineligible', 'notice_already_settled',
  'renewal_capture_obsolete', 'notice_policy_refused', 'recipient_suppressed',
  ...Object.values(linkContactRefusals)]);
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const copyId = (id: string) => 'copy:' + id;
const iso = (value: Date | null) => value?.toISOString() ?? null;

// Resolve by durable ownership. Never return event payloads, private captures, transport IDs or errors.
async function sources(pool: Pool, lookup: Lookup | { messageId: string }) {
  if ('scope' in lookup && lookup.scope === 'agreement') {
    return (await pool.query(`WITH notices AS (
      SELECT id,subscription_id,'event' AS source,created_at,CASE WHEN event_type IN
        ('subscription.notice.at_risk','subscription.pause_reminder_due') THEN event_type ELSE 'subscription.change' END AS kind,
        0 AS attempts,'recorded' AS status
      FROM public.subscription_events WHERE subscription_id=$1
      UNION ALL SELECT id,aggregate_id,'event',created_at,event_type,attempts,status
        FROM public.outbox_events WHERE aggregate_id=$1 AND aggregate_type='subscription_notice'
        AND event_type IN ('subscription.pause_reminder_due','subscription.notice.at_risk')
      UNION ALL SELECT id,subscription_id,'event',aligned_at,'subscription.change',0,'recorded'
        FROM public.subscription_delivery_alignment_cases WHERE subscription_id=$1 AND state='aligned'
      UNION ALL SELECT id,subscription_id,'event',created_at,'subscription.change',0,'recorded'
        FROM public.subscription_retry_obligations WHERE subscription_id=$1 AND case_id IS NULL
      UNION ALL SELECT id,subscription_id,'reminder',enqueued_at,
        CASE reminder_kind WHEN 'pause_ending' THEN 'subscription.pause_reminder_due' ELSE 'subscription.renewal_upcoming' END,0,'recorded'
        FROM public.subscription_reminder_ledger WHERE subscription_id=$1
      UNION ALL SELECT id,subscription_id,'dunning',created_at,notification_kind,attempt_count,status
        FROM public.subscription_dunning_notifications WHERE subscription_id=$1 AND recipient_kind='customer'
        AND notification_kind IN ('payment_failed','payment_recovery','payment_expired','payment_recovered')
    ) SELECT n.*,r.attempt_count,r.state,r.idempotency_key,
        coalesce(f.reason,b.payload->>'reason',d.payload->>'reason',CASE WHEN n.status='skipped' THEN
          (SELECT coalesce(error,'suppressed') FROM public.subscription_dunning_notifications WHERE id=n.id) END) AS skipped
      FROM notices n LEFT JOIN public.transactional_delivery_receipts r
        ON r.idempotency_key='subscription-notice:'||n.source||':'||n.id
      LEFT JOIN public.subscription_notice_refusals f ON f.source=n.source AND f.source_id=n.id
      LEFT JOIN public.subscription_events d ON d.subscription_id=n.subscription_id AND d.event_type='subscription.notice.suppressed'
        AND d.idempotency_key='notice-suppressed:'||n.source||':'||n.id
      LEFT JOIN public.outbox_events b ON b.aggregate_id=n.subscription_id AND b.aggregate_type='subscription_notice'
        AND b.event_type='subscription.notice.suppressed'
        AND b.idempotency_key=n.subscription_id::text||':notice-suppressed:'||n.source||':'||n.id
      WHERE n.kind<>'subscription.change' OR r.state IS NOT NULL OR f.reason IS NOT NULL OR d.id IS NOT NULL OR b.id IS NOT NULL
        OR EXISTS (SELECT FROM public.transactional_delivery_receipts t WHERE t.idempotency_key=
          'store-email:'||encode(sha256(convert_to('subscription-notice:event:'||n.id,'UTF8')),'hex'))
      ORDER BY n.created_at DESC,n.id LIMIT 50`, [lookup.reference])).rows;
  }
  const exact = 'messageId' in lookup;
  return (await pool.query(`SELECT e.id,e.event_type AS kind,e.created_at,e.status,e.attempts,
      e.metadata->>'skipped' AS skipped,e.metadata->>'email' AS email_state,
      e.metadata->>'dedupe' AS dedupe,o.id AS order_id,c.email,s.id AS shipment_id,s.delivered_at,s.replaces_shipment_id,
      (e.idempotency_key='shipment_delivered:'||s.id AND e.payload->>'orderUuid'=o.id::text
        AND NOT e.payload ? 'trackingNumber' AND o.source_kind='storefront' AND o.status='paid'
        AND s.status='delivered' AND s.delivered_at IS NOT NULL
        AND NOT EXISTS (SELECT FROM public.fulfillment_shipments newer WHERE newer.replaces_shipment_id=s.id)
      ) AS current
    FROM public.outbox_events e JOIN public.commerce_orders o ON o.id=e.aggregate_id
    JOIN public.clients c ON c.id=o.client_id
    LEFT JOIN public.fulfillment_shipments s ON s.order_id=o.id AND s.id::text=e.payload->>'shipmentUuid'
    WHERE e.aggregate_type='commerce_order' AND e.event_type=ANY($1::text[])
      AND ${exact ? 'e.id=$2' : lookup.scope === 'delivery' ? 's.id=$2' : 'o.id=$2'}
    ORDER BY e.created_at DESC,e.id LIMIT 50`, [orderKinds, exact ? lookup.messageId : lookup.reference])).rows;
}

const receiptKey = (key: string) => 'store-email:' + digest(key);
function sourceKey(source: Record<string, unknown>) {
  const id = String(source.id), kind = String(source.kind);
  return source.source ? `subscription-notice:${source.source}:${id}` : kind === paid ? paidMailKey(id)
    : kind.startsWith('commerce.shipment.') || kind === 'commerce.order.refund_processed' ? 'post-purchase:' + id : 'checkout-mail:' + id;
}

async function evidenceBatch(pool: Pool, keys: string[]) {
  const rows = (await pool.query(`SELECT r.idempotency_key,r.command_fingerprint,r.delivery_reference,
    CASE WHEN r.error_code IS DISTINCT FROM 'email_delivery_deferred'
      THEN coalesce(r.failed_at,r.created_at) END AS attempted_at,s.observed_at,
    s.recipient_fingerprint,CASE WHEN r.error_code='email_delivery_refused' THEN 'refused'
      WHEN r.error_code='email_delivery_deferred' THEN 'deferred'
      WHEN r.state<>'accepted' OR s.abandoned_at IS NOT NULL OR EXISTS (
        SELECT FROM public.transactional_delivery_receipts other WHERE other.delivery_reference=r.delivery_reference
          AND other.idempotency_key LIKE 'store-email:%' AND other.idempotency_key<>r.idempotency_key)
        THEN 'unknown' ELSE coalesce(s.observed_state,'accepted') END AS result,
    EXISTS (SELECT FROM public.communication_native_sends other WHERE other.recipient_fingerprint=s.recipient_fingerprint
      AND other.observed_state IN ('bounced','complained')) AS suppressed
    FROM public.transactional_delivery_receipts r LEFT JOIN public.communication_native_sends s
      ON s.source_key=r.idempotency_key AND s.binding||':'||s.message_id=r.delivery_reference
    WHERE r.idempotency_key=ANY($1::text[])`, [keys.map(receiptKey)])).rows;
  const receipts = new Map(rows.map(row => [row.idempotency_key, row]));
  return (key: string) => {
    const row = receipts.get(receiptKey(key));
    const view: Item['evidence'] = { state: row?.result ?? 'none',
      attemptedAt: iso(row?.attempted_at), observedAt: iso(row?.observed_at) };
    return { view, row };
  };
}

// Only the canonical delivered notice without a tracking number can be reconstructed.
// Check the entire original transport command, including the current sender and recipient.
function reconstruct(config: StoreConfig, tools: MailTools, source: Record<string, unknown>, receipt: Record<string, unknown>) {
  if (typeof source.email !== 'string' || receipt.recipient_fingerprint !== digest(source.email.trim().toLowerCase())
    || tools.delivery.mode !== 'test') return null;
  for (const locale of config.market.locales) {
    const pl = isPolish(locale), subject = subjects[delivered][pl ? 1 : 0];
    const details = parcelDetails(locale, config.market.timezone, source.replaces_shipment_id, source.delivered_at);
    // Older accepted messages had no arrival line. Require an exact fingerprint for either format.
    for (const suffix of [details, []]) {
      const message: StoreEmailMessage = {
        recipient: source.email, subject, messageKey: copyId(String(source.id)), templateReference: `template:${delivered}:${locale}`,
        body: signedBody(config, [subject, config.renewal.notices.copy[locale].paid.order + ' order_' + source.order_id,
          (pl ? 'Przesyłka ' : 'Parcel ') + source.shipment_id, ...suffix].join('\n'), locale),
      };
      if (tools.delivery.matchesTestMessage?.(message, String(receipt.command_fingerprint), String(receipt.delivery_reference))) return message;
    }
  }
  return null;
}

// Static redaction templates, independent of both adopter copy and private artifacts.
const summaries: Record<string, [string, string]> = {
  [paid]: ['Payment confirmed · [order] · [total]', 'Płatność potwierdzona · [zamówienie] · [suma]'],
  'commerce.checkout_recovery': ['Complete checkout · [link]', 'Dokończ zamówienie · [link]'],
  'commerce.checkout.expired': ['Checkout expired · [link]', 'Sesja zakupowa wygasła · [link]'],
  'commerce.order.cancelled': ['Order cancelled · [order]', 'Zamówienie anulowane · [zamówienie]'],
  'commerce.payment.failed': ['Payment failed · [order]', 'Płatność nieudana · [zamówienie]'],
  'commerce.shipment.dispatched': ['Parcel dispatched · [parcel]', 'Przesyłka nadana · [przesyłka]'],
  [delivered]: ['Parcel delivered · [order] · [parcel]', 'Przesyłka doręczona · [zamówienie] · [przesyłka]'],
  'commerce.shipment.exception': ['Delivery problem · [parcel]', 'Problem z dostawą · [przesyłka]'],
  'commerce.order.refund_processed': ['Refund confirmed · [total]', 'Zwrot potwierdzony · [suma]'],
  'subscription.notice.at_risk': ['Check payment method · [account]', 'Sprawdź metodę płatności · [konto]'],
  'subscription.pause_reminder_due': ['Pause ending · [date]', 'Koniec przerwy · [data]'],
  'subscription.renewal_upcoming': ['Renewal due · [date] · [total]', 'Odnowienie · [data] · [suma]'],
  payment_failed: ['Payment needs attention · [link]', 'Sprawdź płatność · [link]'],
  payment_expired: ['Unpaid balance · [link]', 'Zaległa płatność · [link]'],
  payment_recovery: ['Complete payment · [link]', 'Dokończ płatność · [link]'],
  payment_recovered: ['Payment received · [total]', 'Płatność otrzymana · [suma]'],
};

async function inspect(evidence: Awaited<ReturnType<typeof evidenceBatch>>, tools: MailTools, config: StoreConfig, source: Record<string, unknown>, pl: boolean) {
  const id = String(source.id), kind = String(source.kind);
  const key = sourceKey(source);
  const { view, row } = evidence(key);
  // A reclaimed order event can lose the original capture metadata.
  if (view.state === 'none' || view.state === 'deferred') {
    const captured = source.source ? source.state === 'accepted'
      : source.email_state === 'captured' || await tools.capture.read(key) !== null;
    if (captured) view.state = 'captured';
  }
  let reason = source.skipped;
  if (row?.suppressed) reason = 'recipient_suppressed';
  const suppression = reason == null ? null : skipped.has(String(reason)) ? String(reason) : 'suppressed';
  const item: Item = {
    messageId: id, createdAt: (source.created_at as Date).toISOString(), kind,
    attempts: Number(source.attempt_count ?? source.attempts), status: String(source.status),
    preview: 'v1 · ' + (summaries[kind]?.[pl ? 1 : 0] ?? (pl ? 'Zmiana subskrypcji · [szczegóły]' : 'Subscription change · [details]')),
    suppression, evidence: view, eligibility: ['unknown', 'accepted', 'delayed', 'sent'].includes(view.state) ? 'readback' : 'closed',
    copy: null,
  };
  let message: StoreEmailMessage | null = null;
  if (kind === delivered) {
    const child = copyId(id);
    const audit = await tools.capture.read(child);
    const copy = evidence(child);
    if (audit !== null || copy.row) {
      item.eligibility = 'requested';
      if (audit && typeof audit === 'object' && !Array.isArray(audit) && audit.parent === id
        && (audit.reason === 'customer_request' || audit.reason === 'missing_copy')) {
        item.copy = { parent: id, id: child, reason: audit.reason, evidence: copy.view };
      }
      if (!copy.row || ['unknown','accepted','sent','delayed'].includes(copy.view.state)) item.eligibility = 'readback';
    } else if (!source.current) {
      if (item.eligibility !== 'readback') item.eligibility = 'superseded';
    } else if (!suppression && source.status === 'processed' && view.state === 'delivered'
      && (source.email_state === 'accepted' || source.dedupe === 'email_already_sent')) {
      message = reconstruct(config, tools, source, row);
      if (message) item.eligibility = 'eligible';
    }
  }
  return { item, message };
}

export async function mailHistory(pool: Pool, tools: MailTools, config: StoreConfig, lookup: Lookup) {
  const rows = await sources(pool, lookup);
  const evidence = await evidenceBatch(pool, rows.flatMap(row => [sourceKey(row), copyId(row.id)]));
  const items = await Promise.all(rows.map(async source =>
    (await inspect(evidence, tools, config, source, lookup.locale === 'pl')).item));
  return { items };
}

export async function sendCopy(pool: Pool, tools: MailTools, config: StoreConfig, request: Request,
  actor: string, authorized: () => Promise<boolean>) {
  const messageId = request.messageId.toLowerCase();
  const read = async () => {
    const source = (await sources(pool, { messageId }))[0];
    return source?.kind === delivered ? source : null;
  };
  const source = await read();
  if (!source) return null;
  const evidence = await evidenceBatch(pool, [sourceKey(source), copyId(messageId)]);
  const { item, message } = await inspect(evidence, tools, config, source, false);
  if (!message) return item.copy ? { messageId, state: item.copy.evidence.state } : null;
  if (!await authorized()) return null;
  await tools.capture.writeOnce(message.messageKey, { actor, parent: messageId, reason: request.reason,
    requestedAt: new Date().toISOString(), schemaVersion: 1 });
  const result = await tools.delivery.send(message, async () => {}, AbortSignal.timeout(10_000), async () => {
    const current = await read();
    if (!current?.current || current.skipped != null || current.status !== 'processed'
      || (current.email_state !== 'accepted' && current.dedupe !== 'email_already_sent')) return false;
    const key = sourceKey(current);
    const original = (await evidenceBatch(pool, [key]))(key);
    if (original.view.state !== 'delivered' || original.row?.suppressed) return false;
    const fresh = reconstruct(config, tools, current, original.row);
    return !!fresh && JSON.stringify(fresh) === JSON.stringify(message) && await authorized();
  });
  return { messageId, state: result.state === 'accepted' || result.state === 'refused' ? result.state : 'unknown' };
}
