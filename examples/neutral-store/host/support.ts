import type { Pool, PoolClient } from 'pg';
import type { ActionBinding, ActionContext } from './bindings.ts';
import type { ActionResult } from '../shared/api.ts';
import { customerSupportInput, operatorSupportInput, supportResult } from '../shared/support.ts';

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

const pageSize = 100;
type Cursor = { decided: boolean; requestedAt: string; requestId: string };

// Keyset order: pending first, then newest first, with the id breaking timestamp ties.
async function receipts(db: PoolClient, customer: string | null, id?: string, after?: Cursor) {
  const rows = (await db.query(`SELECT * FROM (SELECT r.id AS "requestId", r.kind, r.entity_id AS "entityId",
    r.occurred_at, coalesce(d.kind,'pending') AS status, d.id IS NOT NULL AS decided,
    to_char(r.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position,
    CASE WHEN d.id IS NULL THEN 'customer' ELSE 'operator' END AS actor
    FROM public.customer_support_receipts() r LEFT JOIN public.customer_support_receipts() d
      ON d.client_id=r.client_id AND d.entity_id=r.id AND d.kind IN ('forwarded','declined')
    WHERE r.kind IN ('invoice','address','export','erasure')
      AND ($1::uuid IS NULL OR r.client_id=$1) AND ($2::uuid IS NULL OR r.id=$2)) q
    WHERE $3::boolean IS NULL OR q.decided > $3
      OR (q.decided = $3 AND (q.occurred_at < $4::timestamptz
        OR (q.occurred_at = $4::timestamptz AND q."requestId" < $5::uuid)))
    ORDER BY q.decided, q.occurred_at DESC, q."requestId" DESC LIMIT ${pageSize + 1}`,
  [customer, id ?? null, after?.decided ?? null, after?.requestedAt ?? null, after?.requestId ?? null])).rows;
  if (id && !rows.length) return refused('starter_support_not_found');
  const shown = rows.slice(0, pageSize), last = shown.at(-1);
  const next = rows.length > pageSize && last
    ? { decided: last.decided, requestedAt: last.position, requestId: last.requestId } : null;
  return { ok: true as const, value: supportResult.parse({ next, requests: shown.map(row => ({
    requestId: row.requestId, kind: row.kind, entityId: row.entityId, requestedAt: row.occurred_at.toISOString(),
    status: row.status, actor: row.actor })) }) };
}

// Replay against the durable receipt even after review or a later dispatch.
export function submitRequest(pool: Pool, context: ActionContext, kind: string, entity: string | null,
  invoice?: { details: unknown; write(db: PoolClient): Promise<{ eventId: string } | null> }) {
  const { customerRef, principalRef } = context.actor;
  if (!principalRef || !customerRef) return refused('customer_session_required');
  return transaction(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['starter.support:' + customerRef.toLowerCase()]);
    if (!(await db.query('SELECT 1 FROM public.clients WHERE id=$1 AND principal_id=$2', [customerRef, principalRef])).rowCount)
      return refused('customer_session_required');
    const prior = (await db.query(`SELECT id, kind=$3 AND entity_id IS NOT DISTINCT FROM $4::uuid AND
        (details_digest IS NOT DISTINCT FROM sha256(convert_to(($5::jsonb)::text,'UTF8'))) AS matches
      FROM public.customer_support_receipts() WHERE client_id=$1 AND command_digest=sha256(convert_to($2,'UTF8'))
      ORDER BY occurred_at,id LIMIT 1`, [customerRef, context.commandKey, kind, entity,
      invoice ? JSON.stringify(invoice.details) : null])).rows[0];
    if (prior && !prior.matches) return conflict();
    if (invoice) {
      const value = prior ? { contractVersion: 'customer.billing.v1', eventId: prior.id } : await invoice.write(db);
      return value ? { ok: true, value } : refused('starter_invoice_not_found');
    }
    if (prior) return receipts(db, customerRef, prior.id);
    // A repeat under a new key returns the open request; a decision allows a new one.
    const open = (await db.query(`SELECT r.id FROM public.customer_support_receipts() r
      WHERE r.client_id=$1 AND r.kind=$2 AND r.entity_id IS NOT DISTINCT FROM $3::uuid
        AND NOT EXISTS (SELECT FROM public.customer_support_receipts() d
          WHERE d.client_id=r.client_id AND d.entity_id=r.id AND d.kind IN ('forwarded','declined'))
      ORDER BY r.occurred_at DESC, r.id DESC LIMIT 1`, [customerRef, kind, entity])).rows[0];
    if (open) return receipts(db, customerRef, open.id);
    if (kind === 'address' && !(await db.query(`SELECT 1 FROM public.commerce_orders o
      WHERE o.id=$1 AND o.client_id=$2 AND o.status IN ('pending_payment','paid')
        AND NOT EXISTS (SELECT FROM public.fulfillment_shipments WHERE order_id=o.id)`,
    [entity, customerRef])).rowCount) return refused('starter_address_review_unavailable');
    const id = (await db.query(`SELECT public.customer_account_event_append($1,$2,'customer.support_requested',
      $3,$4,jsonb_build_object('idempotencyKey',$5::text),clock_timestamp()) AS id`,
    [principalRef, customerRef, kind, entity, context.commandKey])).rows[0]?.id;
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
    if (input.action !== 'list') return submitRequest(pool, context, input.action, input.action === 'address' ? input.orderRef : null);
    return transaction(pool, async db => (await db.query('SELECT 1 FROM public.clients WHERE id=$1 AND principal_id=$2',
      [customerRef, principalRef])).rowCount ? receipts(db, customerRef) : refused('customer_session_required'));
  };
}

export function operatorSupport(pool: Pool, authorize: (context: ActionContext) => Promise<string | null>): ActionBinding {
  return async (payload, context) => {
    const actor = await authorize(context);
    if (!actor) return refused('operator_required');
    const parsed = operatorSupportInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const input = parsed.data;
    if (input.action === 'list') return transaction(pool, db => receipts(db, null, input.requestId, input.after));
    const { action, requestId } = input;
    return transaction(pool, async db => {
      await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['starter.review:' + requestId.toLowerCase()]);
      const row = (await db.query(`SELECT r.client_id, c.principal_id, d.kind AS outcome
        FROM public.customer_support_receipts() r JOIN public.clients c ON c.id=r.client_id
        LEFT JOIN public.customer_support_receipts() d ON d.client_id=r.client_id AND d.entity_id=r.id AND d.kind IN ('forwarded','declined')
        WHERE r.id=$1 AND r.kind IN ('address','invoice','export','erasure')`, [requestId])).rows[0];
      if (!row?.principal_id) return refused('starter_support_not_found');
      if (row.outcome && row.outcome !== action) return conflict();
      if (!row.outcome && !(await db.query(`SELECT public.customer_account_event_append($1,$2,'operator.support_reviewed',
        $3,$4,jsonb_build_object('operatorId',$5::uuid),clock_timestamp()) AS id`,
      [row.principal_id, row.client_id, action, requestId, actor])).rows[0]?.id) return unavailable();
      return receipts(db, null, requestId);
    });
  };
}
