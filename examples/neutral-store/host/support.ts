import type { Pool, PoolClient } from 'pg';
import type { ActionBinding, ActionContext } from './bindings.ts';
import type { ActionResult } from '../shared/api.ts';
import { customerSupportInput, operatorSupportInput, supportResult, type SupportRequest } from '../shared/support.ts';

const refused = (code: string) => ({ ok: false as const, code });
const conflict = () => refused('starter_support_conflict');
const unavailable = () => refused('starter_support_unavailable');

async function transaction(pool: Pool, work: (db: PoolClient) => Promise<ActionResult>) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const result = await work(db);
    await db.query(result.ok ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch {
    await db.query('ROLLBACK');
    return unavailable();
  } finally { db.release(); }
}

// Keep requests in one queue and use the existing decision ledger for every kind.
const requestRows = `(SELECT r.*, NULL::text AS topic, NULL::text AS next_cycle_at, NULL::text AS suggested_at
  FROM public.customer_support_receipts() r WHERE r.kind IN ('invoice','address','export','erasure')
  UNION ALL SELECT * FROM public.customer_shipment_requests())`;
type Shipment = Pick<Extract<SupportRequest, { kind: 'shipment' }>, 'topic' | 'nextCycleAt'>;
type Target = { subscriptionId: string; nextCycleAt: string };
async function currentShipment(db: PoolClient, customer: string, id: string, cycle: string) {
  const owned = await db.query(`SELECT 1 FROM public.subscriptions s
    WHERE s.id=$1 AND s.client_id=$2 AND s.status='active'
      AND s.next_cycle_at=$3::timestamptz AND s.next_cycle_at > clock_timestamp()
    FOR SHARE OF s`, [id, customer, cycle]);
  if (!owned.rowCount) return false;
  try {
    // Includes a settled order even when its exact cycle still reads as planned.
    await db.query('SELECT public.subscription_lifecycle_assert_unlocked_cycle($1,$2)', [id, cycle]);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'subscription_lifecycle_payment_blocked') return false;
    throw error;
  }
}

// Called under the buyer command's subscription lock, after completed replay.
export async function matchesShipmentSuggestion(db: { query(sql: string, values: unknown[]): Promise<{ rows: unknown[] }> },
  customer: string, subscription: string, request: string, target: string) {
  const match = await db.query(`SELECT 1 FROM public.customer_shipment_requests() r
    JOIN public.subscriptions s ON s.id=r.entity_id AND s.client_id=r.client_id
    WHERE r.client_id=$1 AND r.entity_id=$2 AND r.id=$3 AND r.topic='date' AND r.suggested_at=$4
      AND s.status='active' AND s.next_cycle_at=r.next_cycle_at::timestamptz`, [customer, subscription, request, target]);
  return match.rows.length === 1;
}
const shipmentUnavailable = () => refused('starter_shipment_review_unavailable');

const pageSize = 100;
type Cursor = { decided: boolean; requestedAt: string; requestId: string };

// The operator reviews one agreement's current date requests. Match the stored
// cycle at full precision, including on submissions from an older drawer.
const dateRequest = `(r.kind='shipment' AND r.topic='date' AND EXISTS (
  SELECT FROM public.subscriptions s WHERE s.id=r.entity_id AND s.client_id=r.client_id
    AND s.status='active' AND s.next_cycle_at=r.next_cycle_at::timestamptz))`;

// Keyset order: pending first, then newest first, with the id breaking timestamp ties.
// Only a paged (operator) list returns a cursor; customer replies keep next null.
async function receipts(db: PoolClient, customer: string | null, id?: string, page?: { after?: Cursor | undefined; dateFor?: string | undefined }, target?: Target) {
  const after = page?.after;
  const rows = (await db.query(`SELECT * FROM (SELECT r.id AS "requestId", r.kind, r.entity_id AS "entityId", r.topic, r.next_cycle_at, r.suggested_at,
    CASE WHEN $1::uuid IS NULL AND r.kind='invoice' THEN (
      SELECT o.id FROM public.accounting_documents a JOIN public.commerce_orders o ON o.id=a.order_id
      WHERE a.id=r.entity_id AND o.client_id=r.client_id AND a.correction_of_document_id IS NULL
    ) END AS "invoiceOrderRef",
    r.occurred_at, coalesce(d.kind,'pending') AS status, d.id IS NOT NULL AS decided,
    to_char(r.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
    CASE WHEN d.id IS NULL THEN 'customer' ELSE 'operator' END AS actor
    FROM ${requestRows} r LEFT JOIN public.customer_support_receipts() d
      ON d.client_id=r.client_id AND d.entity_id=r.id AND d.kind IN ('forwarded','declined')
    WHERE ($1::uuid IS NULL OR r.client_id=$1) AND ($2::uuid IS NULL OR r.id=$2)
      AND ($8::uuid IS NULL OR (r.entity_id=$8 AND ${dateRequest}))
      AND ($6::uuid IS NULL OR (r.entity_id=$6 AND r.next_cycle_at::timestamptz=$7::timestamptz))) q
    WHERE $3::boolean IS NULL OR q.decided > $3
      OR (q.decided = $3 AND (q.occurred_at < $4::timestamptz
        OR (q.occurred_at = $4::timestamptz AND q."requestId" < $5::uuid)))
    ORDER BY q.decided, q.occurred_at DESC, q."requestId" DESC LIMIT ${pageSize + 1}`,
  [customer, id ?? null, after?.decided ?? null, after?.requestedAt ?? null, after?.requestId ?? null,
    target?.subscriptionId ?? null, target?.nextCycleAt ?? null, page?.dateFor ?? null])).rows;
  if (id && !rows.length) return refused('starter_support_not_found');
  const shown = rows.slice(0, pageSize), last = shown.at(-1);
  const next = page && rows.length > pageSize && last
    ? { decided: last.decided, requestedAt: last.position, requestId: last.requestId } : null;
  return { ok: true as const, value: supportResult.parse({ next, requests: shown.map(row => ({
    requestId: row.requestId, kind: row.kind, entityId: row.entityId, requestedAt: row.occurred_at.toISOString(),
    ...(row.kind === 'shipment' ? { topic: row.topic, nextCycleAt: row.next_cycle_at } : {}),
    ...(row.suggested_at ? { suggestedAt: row.suggested_at } : {}),
    ...(row.invoiceOrderRef ? { invoiceOrderRef: row.invoiceOrderRef } : {}),
    status: row.status, actor: row.actor })) }) };
}

// Replay against the durable receipt even after review or a later dispatch.
export function submitRequest(pool: Pool, context: ActionContext, kind: string, entity: string | null,
  extra?: { details: unknown; write(db: PoolClient): Promise<{ eventId: string } | null> } | { details: Shipment }) {
  const { customerRef, principalRef } = context.actor;
  if (!principalRef || !customerRef) return refused('customer_session_required');
  return transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['starter.support:' + customerRef.toLowerCase()]);
    if (!(await db.query('SELECT 1 FROM public.clients WHERE id=$1 AND principal_id=$2', [customerRef, principalRef])).rowCount)
      return refused('customer_session_required');
    const prior = (await db.query(`SELECT id, kind=$3 AND entity_id IS NOT DISTINCT FROM $4::uuid AND
        (details_digest IS NOT DISTINCT FROM sha256(convert_to(($5::jsonb)::text,'UTF8'))) AS matches
      FROM ${requestRows} r WHERE client_id=$1 AND command_digest=sha256(convert_to($2,'UTF8'))
      ORDER BY occurred_at,id LIMIT 1`, [customerRef, context.commandKey, kind, entity,
      extra ? JSON.stringify(extra.details) : null])).rows[0];
    if (prior && !prior.matches) return conflict();
    if (extra && 'write' in extra) {
      const value = prior ? { contractVersion: 'customer.billing.v1', eventId: prior.id } : await extra.write(db);
      return value ? { ok: true, value } : refused('starter_invoice_not_found');
    }
    if (prior) return receipts(db, customerRef, prior.id);
    if (kind === 'shipment' && (!entity || !extra || !await currentShipment(db, customerRef, entity, extra.details.nextCycleAt)))
      return shipmentUnavailable();
    if (kind === 'address' && !(await db.query(`SELECT 1 FROM public.commerce_orders o
      WHERE o.id=$1 AND o.client_id=$2 AND o.status IN ('pending_payment','paid')
        AND NOT EXISTS (SELECT FROM public.fulfillment_shipments WHERE order_id=o.id)`,
    [entity, customerRef])).rowCount) return refused('starter_address_review_unavailable');
    const id = (await db.query(`SELECT public.customer_account_event_append($1,$2,'customer.support_requested',
      $3,$4,jsonb_build_object('idempotencyKey',$5::text) || $6::jsonb,clock_timestamp()) AS id`,
    [principalRef, customerRef, kind, entity, context.commandKey, extra?.details ?? {}])).rows[0]?.id;
    return id ? receipts(db, customerRef, id) : refused('customer_session_required');
  });
}

export function customerSupport(pool: Pool): ActionBinding {
  return async (payload, context) => {
    const { customerRef, principalRef } = context.actor;
    if (!customerRef || !principalRef) return refused('customer_session_required');
    const parsed = customerSupportInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const input = parsed.data;
    if (input.action === 'shipment') return submitRequest(pool, context, input.action, input.subscriptionId,
      { details: { nextCycleAt: input.nextCycleAt, topic: input.topic } });
    if (input.action !== 'list') return submitRequest(pool, context, input.action, input.action === 'address' ? input.orderRef : null);
    return transaction(pool, async db => (await db.query('SELECT 1 FROM public.clients WHERE id=$1 AND principal_id=$2',
      [customerRef, principalRef])).rowCount ? receipts(db, customerRef, undefined, undefined, input.shipment) : refused('customer_session_required'));
  };
}

export function operatorSupport(pool: Pool, authorize: (context: ActionContext) => Promise<string | null>): ActionBinding {
  return async (payload, context) => {
    const actor = await authorize(context);
    if (!actor) return refused('operator_required');
    const parsed = operatorSupportInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const input = parsed.data;
    if (input.action === 'list') return transaction(pool, db => receipts(db, null, input.requestId, { after: input.after, dateFor: input.dateFor }));
    const { action, requestId } = input;
    const suggestedAt = action === 'forwarded' ? input.suggestedAt : undefined;
    return transaction(pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['starter.review:' + requestId.toLowerCase()]);
      const row = (await db.query(`SELECT r.client_id, c.principal_id, r.kind, r.entity_id, r.next_cycle_at, r.topic, r.suggested_at, d.kind AS outcome
        FROM ${requestRows} r JOIN public.clients c ON c.id=r.client_id
        LEFT JOIN public.customer_support_receipts() d ON d.client_id=r.client_id AND d.entity_id=r.id AND d.kind IN ('forwarded','declined')
        WHERE r.id=$1 AND ($2::uuid IS NULL OR (r.entity_id=$2 AND ${dateRequest}))`, [requestId, input.dateFor])).rows[0];
      if (!row?.principal_id) return refused('starter_support_not_found');
      if (row.outcome && (row.outcome !== action || (row.suggested_at ?? undefined) !== suggestedAt)) return conflict();
      if (suggestedAt && (row.kind !== 'shipment' || row.topic !== 'date')) return refused('starter_input_invalid');
      if (!row.outcome && suggestedAt) {
        const { actions, terms } = context.config.renewal.subscriptionCare;
        const days = (Date.parse(suggestedAt) - Date.now()) / 86400000;
        if (!actions.active.includes('slide') || days < terms.slideMinDays || days > terms.slideMaxDays)
          return refused('starter_input_invalid');
      }
      if (!row.outcome && row.kind === 'shipment' && action === 'forwarded'
        && !await currentShipment(db, row.client_id, row.entity_id, row.next_cycle_at)) return shipmentUnavailable();
      if (!row.outcome && !(await db.query(`SELECT public.customer_account_event_append($1,$2,'operator.support_reviewed',
        $3,$4,$5::jsonb,clock_timestamp()) AS id`,
      [row.principal_id, row.client_id, action, requestId, { operatorId: actor, suggestedAt }])).rows[0]?.id) return unavailable();
      return receipts(db, null, requestId);
    });
  };
}
