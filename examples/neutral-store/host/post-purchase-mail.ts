import { buildOutboxEnqueue, type EnqueueEvent } from '@openlup/outbox';
import type { SqlExecutor } from '@openlup/core/readiness';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { platformOwnsBuyerEmail, type OutboxEventRow, type OutboxHandler, type OutboxHandlerOutcome,
  type TransactionalEmailPort, type TransactionalEmailSendOutcome } from '@openlup/platform/commerce';
import { createOutboxOrderRefundedEmailHandler, createOutboxReturnApprovedEmailHandler,
  createOutboxReturnRejectedEmailHandler, createOutboxShipmentDeliveredEmailHandler,
  createOutboxShipmentDispatchedEmailHandler, createOutboxShipmentExceptionEmailHandler,
  type CommerceEmailRuntime } from '@openlup/platform/commerce/server';
import { createPostgresInvoiceAccountHistory } from '@openlup/platform/invoicing/postgres';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import type { Locale, StoreConfig } from '../shared/config.ts';
import { isPolish, resolveLocale } from '../shared/locales.ts';
import type { StoreEmailDelivery } from './email-delivery.ts';
import { checkoutContact, contactColumns, contactOrder, signedBody, type OrderMailKind } from './order-mail.ts';
import type { PrivateCapture } from './private-capture.ts';
import { isUuid } from './recurring-fence.ts';

// Only the financial event may bind the refund handler. The order status
// event commerce.order.refunded is also possible without a money movement.
const refunded = 'commerce.order.refund_processed';
const received = 'commerce.return.received';
const available = 'accounting.document.available';
export const postPurchaseEvents = [refunded, received, available];
export const subjects = {
  'commerce.shipment.dispatched': ['Parcel dispatched', 'Przesyłka nadana'],
  'commerce.shipment.delivered': ['Parcel delivered', 'Przesyłka doręczona'],
  'commerce.shipment.exception': ['Delivery problem', 'Problem z dostawą'],
  'commerce.return.approved': ['Return approved', 'Zwrot zatwierdzony'],
  'commerce.return.rejected': ['Return declined', 'Zwrot odrzucony'],
  [received]: ['Returned items received', 'Zwrócone produkty dotarły do nas'],
  [refunded]: ['Refund confirmed', 'Zwrot płatności potwierdzony'],
  [available]: ['Document available in your account', 'Dokument dostępny na koncie'],
} as const satisfies { [K in OrderMailKind]?: readonly [string, string] };
const skip = (skipped: string): OutboxHandlerOutcome => ({ kind: 'processed', detail: { skipped } });
const invalid: OutboxHandlerOutcome = { kind: 'discard', reason: 'invalid_post_purchase_event' };

interface Dependencies {
  executor: SqlExecutor;
  config: StoreConfig;
  capture: PrivateCapture;
  delivery: StoreEmailDelivery;
  runtime: Pick<CommerceEmailRuntime<Locale>, 'parseOutboxPayload' | 'resolveLocale' | 'mapSendOutcome'>;
  emailPort: TransactionalEmailPort<Locale>;
}

// Refund summaries identify a source ordinal, not a physical item. A subset
// of a split ordinal could belong to a different paid item. Return NULL for
// the entire match in that case.
const returnQuantities = `(
  SELECT CASE WHEN bool_and(items=1 OR qty=paid) THEN jsonb_object_agg(ordinal,qty) END
  FROM (
    SELECT coalesce(i.source_line_ordinal,i.line_ordinal) AS ordinal, count(*) AS items,
      sum(i.quantity) AS paid, sum((l->>'quantity')::int) AS qty
    FROM public.commerce_order_items i
    LEFT JOIN jsonb_array_elements(contents->'lines') l ON i.id=(l->>'orderItemId')::uuid
    WHERE i.order_id=o.id GROUP BY 1 HAVING count(l)>0
  ) positions)`;

const settledRefunds = `SELECT f FROM jsonb_array_elements(coalesce(public.payment_order_refunds(o.id),'[]'::jsonb)) f WHERE f->>'status'='settled'`;

// Without `refundedCents` the event confirms the whole order. With it, one part: its own amount and the total after it.
// The part that completes the order carries the total as its amount.
// The simulator has no provider event, so its settled refunds are the evidence.
// Name a received return only when its own refund is stored with it, settled and
// equal to the approved amount. One refund that paid two returns names neither.
// Without a receipt nothing can be stored. Such a return is named, as before,
// by exactly one matching request and settlement pair. Full refunds are cumulative.
export async function confirmedRefund(db: SqlExecutor, orderId: string, payload: OutboxEventRow['payload']) {
  const request = payload.returnRequestId, total = payload.refundedCents;
  if (payload.refundEvidenceVersion !== 'provider-refund.v2' || !Number.isSafeInteger(payload.refundCents)
    || Number(payload.refundCents) <= 0 || typeof payload.currency !== 'string'
    || (request !== undefined && !isUuid(request))
    || (total !== undefined && (!Number.isSafeInteger(total) || Number(total) < Number(payload.refundCents)))) return false;
  const { rows } = await db.query(`SELECT 1 FROM public.commerce_orders o
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    WHERE o.id=$1 AND o.currency_code=$2 AND i.currency_code=o.currency_code
      AND o.metadata->>'source' IS DISTINCT FROM 'admin_manual_refund'
      AND CASE WHEN $4::uuid IS NULL AND $5::bigint IS NULL THEN o.status='refunded' AND o.total_amount_minor=$3
        AND CASE WHEN i.channel_key='sandbox' THEN (SELECT sum((f->>'amountMinor')::bigint) FROM (${settledRefunds}) s)=$3
          ELSE public.commerce_order_provider_refund_evidence(o.id) @> jsonb_build_object(
            'currency',o.currency_code,'refundCents',$3::bigint,'refundEvidenceVersion','provider-refund.v2') END
      WHEN $4::uuid IS NULL THEN CASE WHEN i.channel_key='sandbox'
        THEN (SELECT sum((f->>'amountMinor')::bigint)>=$5 AND bool_or((f->>'amountMinor')::bigint=$3) FROM (${settledRefunds}) s)
        ELSE (SELECT r->>'currency'=o.currency_code AND (r->>'refundCents')::bigint>=$5 AND r->'providerEventIds' ? $6
          FROM public.payment_refund_readback(i.id) r) END
      ELSE EXISTS (SELECT FROM public.commerce_return_requests r
        CROSS JOIN LATERAL public.payment_return_refund(o.id,r.id) decision
        WHERE r.id=$4 AND r.requested_by=o.client_id AND r.refund_mode='partial' AND r.refund_amount_minor=$3
          AND decision->>'state'='refunded' AND (decision->>'refundedMinor')::bigint=$3)
        OR (public.commerce_return_contents($4)->>'receivedAt' IS NULL AND public.payment_order_refund_balance(o.id)->>'status'='confirmed' AND (
          SELECT array_agg(r.id)=ARRAY[$4::uuid]
          FROM public.commerce_return_requests r
          CROSS JOIN LATERAL public.commerce_return_contents(r.id) contents
          CROSS JOIN LATERAL jsonb_array_elements(public.payment_order_refunds(o.id)) f
          WHERE r.order_id=o.id AND r.requested_by=o.client_id AND r.status='approved'
            AND r.refund_mode='partial' AND r.refund_amount_minor=$3
            AND f->>'status'='settled' AND (f->>'amountMinor')::bigint=$3 AND f->>'currency'=o.currency_code
            AND (SELECT jsonb_object_agg(p->>'sourceOrdinal',p->'quantity') FROM jsonb_array_elements(f->'positions') p)
              = ${returnQuantities}
        )) END`, [orderId, payload.currency, payload.refundCents, request ?? null, total ?? null,
    typeof payload.providerEventId === 'string' ? payload.providerEventId : null]);
  return rows.length === 1;
}

// Use the caller's transaction. A lost acknowledgement must recover the same
// event UUID because the delivery receipt is keyed by that UUID.
async function enqueue(db: PgQueryExecutor, event: EnqueueEvent): Promise<string> {
  const query = buildOutboxEnqueue(event);
  const inserted = await db.query(query.text, [...query.values]);
  if (inserted.rows[0]) return String(inserted.rows[0].id);
  const prior = await db.query(`SELECT id FROM public.outbox_events
    WHERE event_type=$1 AND idempotency_key=$2 AND aggregate_type=$3 AND aggregate_id=$4 AND payload=$5::jsonb`,
  [event.eventType, event.idempotencyKey, event.aggregateType, event.aggregateId, JSON.stringify(event.payload)]);
  if (!prior.rows[0]) throw new Error('starter_post_purchase_event_conflict');
  return String(prior.rows[0].id);
}

/**
 * Queue the confirmation of money that went back. Call it in the transaction that recorded the refund, so that
 * neither exists without the other. The refund that completes the order takes the key that the database uses for a
 * refunded order. A provider whose events carry single refunds completes the order only when the store settles its
 * request, after this call. The database then finds the event and adds no second one.
 */
export async function enqueueRefund(db: PgQueryExecutor, orderUuid: string,
  refund: { refundCents: number; refundedCents: number; providerEventId?: string }) {
  const [order] = (await db.query('SELECT status,currency_code,total_amount_minor FROM public.commerce_orders WHERE id=$1', [orderUuid])).rows;
  const whole = order?.status === 'refunded', completes = whole || refund.refundedCents === Number(order?.total_amount_minor);
  if (!order || (whole && refund.providerEventId !== undefined)) return;
  await enqueue(db, { eventType: refunded, aggregateType: 'commerce_order', aggregateId: orderUuid,
    idempotencyKey: completes ? 'order_refund_processed:' + orderUuid : 'order_refund:' + orderUuid + ':' + refund.refundedCents,
    payload: { orderId: 'order_' + orderUuid, orderUuid, currency: order.currency_code, refundEvidenceVersion: 'provider-refund.v2',
      ...(whole ? {} : refund), ...(completes ? { refundCents: refund.refundedCents } : {}),
      ...(completes && !whole ? { completesOrder: true } : {}) } });
}

export async function enqueueReturnReceipt(db: SqlExecutor, returnRef: string) {
  const [row] = (await db.query(`SELECT r.id,r.order_id FROM public.commerce_return_requests r
    JOIN public.commerce_orders o ON o.id=r.order_id AND o.client_id=r.requested_by
    CROSS JOIN LATERAL public.commerce_return_contents(r.id) contents
    WHERE r.id=$1 AND r.status='approved' AND contents->>'receivedAt' IS NOT NULL
      AND jsonb_array_length(contents->'lines')>0`, [returnRef])).rows;
  if (!row) throw new Error('starter_return_unconfirmed');
  return enqueue(db, { eventType: received, aggregateType: 'commerce_return', aggregateId: String(row.id),
    idempotencyKey: 'return_received:' + row.id, payload: { orderUuid: row.order_id, returnRequestId: row.id } });
}

// Server adapter callbacks for individual confirmed facts. Neither callback
// performs the settlement, issues a document or takes a recipient from input.
// The store confirms its refunds itself. A refund that has its event keeps it, so this call sends no second mail.
export async function enqueuePartialRefund(db: SqlExecutor, returnRef: string) {
  const [row] = (await db.query(`SELECT r.id,r.order_id,r.refund_amount_minor,o.currency_code
    FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
    WHERE r.id=$1 AND r.refund_mode='partial'`, [returnRef])).rows;
  if (!row) throw new Error('starter_refund_unconfirmed');
  const payload = { orderUuid: String(row.order_id), returnRequestId: row.id, refundEvidenceVersion: 'provider-refund.v2',
    refundCents: Number(row.refund_amount_minor), currency: row.currency_code };
  if (!await confirmedRefund(db, payload.orderUuid, payload)) throw new Error('starter_refund_unconfirmed');
  const [own] = (await db.query(`SELECT e.id FROM public.outbox_events e WHERE e.event_type=$1 AND e.aggregate_type='commerce_order'
      AND e.aggregate_id=$2 AND (e.idempotency_key='order_refund_processed:'||$2::text
        OR (e.payload ? 'refundedCents' AND (e.payload->>'refundCents')::bigint=$3))
      AND NOT EXISTS (SELECT FROM public.outbox_events p WHERE p.event_type=$1 AND p.idempotency_key=$4)
    ORDER BY (e.payload->>'refundCents')::bigint LIMIT 1`, [refunded, payload.orderUuid, payload.refundCents, 'partial_return_refund:' + row.id])).rows;
  if (own) return String(own.id);
  return enqueue(db, { eventType: refunded, aggregateType: 'commerce_order', aggregateId: payload.orderUuid,
    idempotencyKey: 'partial_return_refund:' + row.id, payload });
}

export async function enqueueAvailableDocument(db: SqlExecutor, config: StoreConfig, orderId: string, documentRef: string) {
  const sandbox = config.documents.sandbox;
  const [row] = (await db.query(`SELECT d.id,d.order_id,c.principal_id FROM public.accounting_documents d
    JOIN public.commerce_orders o ON o.id=d.order_id JOIN public.clients c ON c.id=o.client_id
    WHERE d.id=$1 AND d.order_id=$2`, [documentRef, orderId])).rows;
  if (!sandbox.enabled || !isUuid(row?.principal_id)) throw new Error('starter_document_unavailable');
  const orderUuid = String(row.order_id);
  const ticket = await createPostgresInvoiceAccountHistory(db).resolveDownload({
    accountRef: row.principal_id, orderId: orderUuid, documentRef: String(row.id) });
  if (ticket.kind === 'unknown') throw new Error('starter_document_access_unknown');
  if (ticket.kind !== 'authorized' || ticket.identity.providerRef !== sandbox.providerRef
    || ticket.identity.documentRef !== row.id) throw new Error('starter_document_unavailable');
  return enqueue(db, { eventType: available, aggregateType: 'commerce_order', aggregateId: orderUuid,
    idempotencyKey: 'document_available:' + row.id, payload: { orderUuid, documentRef: row.id } });
}

export function parcelDetails(locale: Locale, timeZone: string, replacement: unknown, arrived: unknown) {
  const pl = isPolish(locale);
  const lines = replacement ? [pl ? 'Przesyłka zastępcza' : 'Replacement parcel'] : [];
  if (arrived) {
    const local = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'long', timeStyle: 'short' });
    lines.push((pl ? 'Doręczono ' : 'Delivered on ') + local.format(new Date(String(arrived))) + ' (' + timeZone + ')');
  } else lines.push(pl ? 'Brak prognozy doręczenia.' : 'Delivery estimate unavailable.');
  return lines;
}

export function postPurchaseHandlers(input: Dependencies): OutboxHandler[] {
  const { executor, config, capture, delivery } = input;
  return (Object.keys(subjects) as (keyof typeof subjects)[]).map(eventType => ({
    eventType, timeoutMs: 10_000,
    async handle(row, signal) {
      const p = row.payload, orderUuid = p.orderUuid, request = p.returnRequestId;
      const isReturn = eventType.startsWith('commerce.return.');
      if (row.event_type !== eventType || !isUuid(row.id) || !isUuid(orderUuid)
        || (p.orderId !== undefined && p.orderId !== 'order_' + orderUuid)
        || (isReturn ? row.aggregate_type !== 'commerce_return' || row.aggregate_id !== request || !isUuid(request)
          : row.aggregate_type !== 'commerce_order' || row.aggregate_id !== orderUuid)) return invalid;
      const order = (await executor.query(`SELECT o.source_kind,c.email,c.country,c.principal_id,s.buyer_comms_owner,${contactColumns}
        FROM public.commerce_orders o ${contactOrder} JOIN public.clients c ON c.id=o.client_id
        LEFT JOIN public.sales_channels s ON s.id=o.source_channel_id WHERE o.id=$1`, [orderUuid])).rows[0];
      if (!order || typeof order.email !== 'string' || !order.email.trim()) return skip('recipient_unresolved');
      if (order.source_kind !== 'storefront' && order.buyer_comms_owner !== 'platform'
        && order.buyer_comms_owner !== 'channel') return skip('channel_policy_unknown');
      if (!platformOwnsBuyerEmail({ sourceKind: String(order.source_kind), buyerCommsOwner: String(order.buyer_comms_owner) }))
        return skip('channel_owns_buyer_comms');

      const recipient = { email: order.email, firstName: null };
      const original = await checkoutContact(capture, order, recipient.email, eventType);
      const locale = resolveLocale(original.locale ?? input.runtime.resolveLocale(
        typeof order.country === 'string' ? order.country : null), config.market);
      const pl = isPolish(locale), subject = subjects[eventType][pl ? 1 : 0];
      const orderId = 'order_' + orderUuid;
      const lines = [subject, config.renewal.notices.copy[locale].paid.order + ' ' + orderId];
      if (eventType.startsWith('commerce.shipment.')) {
        if (eventType === 'commerce.shipment.exception' && p.customerNotification !== 'shipment_exception')
          return skip('internal_fulfillment_hold');
        if (!isUuid(p.shipmentUuid) || (p.trackingNumber !== undefined &&
          (typeof p.trackingNumber !== 'string' || !/^[^\r\n]{1,160}$/u.test(p.trackingNumber)))) return invalid;
        // A shipment can have several tracking numbers. Its arrival alone
        // cannot establish which tracking number was delivered.
        const trackingStatus = eventType === 'commerce.shipment.dispatched' ? null
          : eventType === 'commerce.shipment.delivered' ? 'delivered' : 'exception';
        const parcel = (await executor.query(`SELECT status,handed_over_at,delivered_at,replaces_shipment_id
          FROM public.fulfillment_shipments s WHERE id=$1 AND order_id=$2
          AND NOT EXISTS (SELECT FROM public.fulfillment_shipments successor WHERE successor.replaces_shipment_id=s.id)
          AND ($3::text IS NULL OR EXISTS (
            SELECT FROM public.shipment_external_refs t WHERE t.shipment_id=s.id AND t.ref_role='tracking' AND t.external_id=$3
              AND ($4::text IS NULL OR EXISTS (
                SELECT FROM public.fulfillment_shipment_operations op WHERE op.order_id=s.order_id AND op.shipment_id=s.id
                  AND op.operation_type='shipment_advanced' AND op.payload->>'status'=$4 AND op.payload->>'providerTrackingId'=$3))))`,
        [p.shipmentUuid, orderUuid, p.trackingNumber ?? null, trackingStatus])).rows[0];
        if (!parcel || (eventType === 'commerce.shipment.dispatched' && (!parcel.handed_over_at
            || !['handed_over', 'in_transit'].includes(String(parcel.status))))
          || (eventType === 'commerce.shipment.delivered' && (parcel.status !== 'delivered' || !parcel.delivered_at))
          || (eventType === 'commerce.shipment.exception' && parcel.status !== 'exception')) return skip('parcel_unconfirmed');
        lines.push((pl ? 'Przesyłka ' : 'Parcel ') + (p.trackingNumber ?? p.shipmentUuid));
        lines.push(...parcelDetails(locale, config.market.timezone, parcel.replaces_shipment_id,
          eventType === 'commerce.shipment.delivered' ? parcel.delivered_at : null));
      } else if (isReturn) {
        const ret = (await executor.query(`SELECT r.status,public.commerce_return_contents(r.id) AS contents
          FROM public.commerce_return_requests r JOIN public.commerce_orders o ON o.id=r.order_id
          WHERE r.id=$1 AND r.order_id=$2 AND r.requested_by=o.client_id`, [request, orderUuid])).rows[0];
        const facts = ret?.contents as { receivedAt: string | null; lines: { sku: string | null; quantity: number }[] } | undefined;
        if (!facts?.lines.length || (eventType === received ? !facts.receivedAt : eventType !== 'commerce.return.' + ret?.status))
          return skip('return_unconfirmed');
        lines.push((pl ? 'Zgłoszenie ' : 'Request ') + request,
          ...facts.lines.map(line => (line.sku ?? config.renewal.notices.copy[locale].paid.item) + ' × ' + line.quantity));
      } else if (eventType === refunded) {
        if (!await confirmedRefund(executor, orderUuid, p)) return skip('refund_unconfirmed');
        if (request) lines.push((pl ? 'Zgłoszenie ' : 'Request ') + request);
      } else {
        const sandbox = config.documents.sandbox;
        if (!isUuid(p.documentRef) || !isUuid(order.principal_id) || !sandbox.enabled) return skip('document_unavailable');
        const ticket = await createPostgresInvoiceAccountHistory(executor).resolveDownload({
          accountRef: order.principal_id, orderId: orderUuid, documentRef: p.documentRef });
        if (ticket.kind === 'unknown') return { kind: 'retry', reason: 'starter_document_access_unknown' };
        if (ticket.kind !== 'authorized' || ticket.identity.providerRef !== sandbox.providerRef) return skip('document_unavailable');
        lines.push((pl ? 'Dokument ' : 'Document ') + p.documentRef);
      }

      // Each closure belongs to one outbox invocation. The installed ports
      // carry the order but omit the parcel and request from their send inputs.
      const messageKey = 'post-purchase:' + row.id;
      const prior = await delivery.read(messageKey);
      if (prior && prior.state !== 'accepted') return { kind: 'retry', reason: 'starter_post_purchase_' + prior.state };
      if (prior || await capture.read(messageKey) !== null)
        return { kind: 'processed', detail: { dedupe: 'email_already_sent' } };
      async function send(amount?: string | null): Promise<TransactionalEmailSendOutcome> {
        const message = { messageKey, subject, body: signedBody(config, [...lines, ...(amount ? [amount] : [])].join('\n'), locale),
          templateReference: `template:${eventType}:${locale}`, recipient: recipient.email };
        const result = await delivery.send(message, () => capture.writeOnce(messageKey, message), signal);
        const ok = result.state === 'accepted' || result.state === 'captured';
        return { ok, messageId: ok ? messageKey : null, httpStatus: ok ? 200 : 0, aborted: signal.aborted,
          providerError: ok ? null : 'starter_post_purchase_' + result.state };
      }
      const runtime: CommerceEmailRuntime<Locale> = {
        ...input.runtime, resolveLocale: () => locale, genericItemLabel: () => config.renewal.notices.copy[locale].paid.item,
        formatMoney: (value, currency) => formatCurrencyMinor(value, { currency, locale }),
        providerOwnsDeliveredNotification: () => false, presentPaidOrder: () => null,
        normalizeCarrierKind: () => null, carrierTrackingUrl: () => null, legacyTrackingUrl: () => null,
        createTransactionalEmailHandler: spec => ({ eventType: spec.eventType, timeoutMs: spec.timeoutMs,
          async handle(event, abort) {
            const parsed = runtime.parseOutboxPayload(spec.schema, event.payload);
            if (!parsed.ok) return parsed.outcome;
            const to = await spec.recipientPort.resolve(spec.resolveKey(parsed.data), abort);
            if (!to) return skip('recipient_unresolved');
            return runtime.mapSendOutcome(await spec.send({ row: event, payload: parsed.data, recipient: to, signal: abort }));
          } }),
      };
      if (eventType === received || eventType === available) return runtime.mapSendOutcome(await send());
      const deps = { runtime, recipientPort: { resolve: async () => recipient },
        emailPort: { ...input.emailPort, findExistingSend: async () => false,
          sendOrderRefundedNotice: ({ amountLabel }) => send(request || (p.refundedCents !== undefined && p.completesOrder !== true) ? amountLabel
            : (pl ? 'Łączna kwota zwrotów ' : 'Total refunded ') + amountLabel),
          sendShipmentDispatchedNotice: () => send(), sendShipmentDeliveredNotice: () => send(),
          sendShipmentExceptionNotice: () => send(), sendReturnApprovedNotice: () => send(), sendReturnRejectedNotice: () => send(),
        } satisfies TransactionalEmailPort<Locale> };
      const handler = {
        'commerce.shipment.dispatched': createOutboxShipmentDispatchedEmailHandler,
        'commerce.shipment.delivered': createOutboxShipmentDeliveredEmailHandler,
        'commerce.shipment.exception': createOutboxShipmentExceptionEmailHandler,
        'commerce.return.approved': createOutboxReturnApprovedEmailHandler,
        'commerce.return.rejected': createOutboxReturnRejectedEmailHandler,
        [refunded]: createOutboxOrderRefundedEmailHandler,
      }[eventType](deps);
      return handler.handle({ ...row, payload: { ...p, orderId } }, signal);
    },
  }));
}
