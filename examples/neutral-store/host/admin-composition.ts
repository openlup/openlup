import type { OperatorInvitationStore } from '@openlup/platform/identity';
import type { Pool } from 'pg';
import { createPostgresStockAvailability } from '@openlup/platform/inventory';
import { CommerceOmsConflictError } from '@openlup/platform/commerce';
import {
  OMS_CSV_EXPORT_MAX_ROWS,
  formatOmsOrdersCsv,
  OmsExportRowLimitExceededError,
} from '@openlup/platform/commerce/server';
import {
  createPostgresCommerceOmsControlPlane,
  createPostgresCommerceOmsPort,
} from '@openlup/platform/commerce/server/postgres';
import type { OperationValue } from '../shared/api.ts';
import * as operatorSchemas from '../shared/operator-operation-schemas.ts';
import type { ActionBinding, ActionContext, ApplicationBindings } from './bindings.ts';
import { inspectGroupActivation, repairGroups } from './group-activation.ts';
import { operatorPurchaseFacts } from './acquisition-predecessors.ts';
import type { SessionStore } from './sessions.ts';

const refused = (code: string) => ({ ok: false as const, code });
const success = (value: unknown, replayed?: boolean) => ({ ok: true as const, value, ...(replayed ? { replayed } : {}) });
const toIso = (v: unknown, fallback = new Date().toISOString()) =>
  v instanceof Date ? v.toISOString() : typeof v === 'string' && v ? v : fallback;

// A refused original can outlive a recovered retry. Only the current unpaid
// obligation can establish a schedule. The retry owner still rechecks at dispatch.
const renewalReview = `WITH cases AS (
  SELECT op.id, op.subscription_id, sc.id AS cycle_id, c.email, r.retry_attempt,
         r.id AS obligation_id, r.attempt_sequence,
         COALESCE(r.failure_class, op.terminal_reason) AS failure_code,
         GREATEST(op.updated_at, r.updated_at) AS updated_at,
         CASE WHEN r.state = 'prepared' THEN 'retry_processing'
              WHEN r.id IS NULL THEN 'refused'
              WHEN r.next_retry_at IS NULL OR s.status <> 'active'
                OR d.status IS DISTINCT FROM 'open' OR d.retry_attempt <> r.retry_attempt
                OR op.cycle_snapshot->'pricingSnapshot'->>'pricingMode' = 'net_fixed'
                THEN 'review_required'
              ELSE 'retry_scheduled' END AS state,
         GREATEST(r.next_retry_at, r.renewal_quarantined_until) AS eligible_at
    FROM public.subscription_renewal_operations op
    JOIN public.subscriptions s ON s.id = op.subscription_id
    JOIN public.clients c ON c.id = s.client_id
    LEFT JOIN public.subscription_cycles sc ON sc.renewal_operation_id = op.id
    LEFT JOIN public.subscription_retry_obligations r ON r.renewal_operation_id = op.id
    LEFT JOIN public.subscription_dunning_cases d ON d.id = r.case_id
    LEFT JOIN public.commerce_settlement_intents i ON i.renewal_operation_id = op.id
   WHERE op.state = 'refused' AND s.status <> 'cancelled'
     AND (sc.status = 'payment_pending' OR (
       sc.id IS NULL AND s.status = 'active' AND op.scheduled_at = s.next_cycle_at
       AND op.terminal_reason NOT IN ('subscription_paused', 'subscription_resumed', 'subscription_cancelled')
       AND NOT EXISTS (SELECT 1 FROM public.subscription_stock_wait_cases w
                        WHERE w.renewal_operation_id = op.id AND w.state = 'closed'
                          AND w.block_reason = 'schedule_superseded')
     ))
     AND (i.status IS DISTINCT FROM 'settled' OR r.state = 'prepared')
     AND (r.id IS NULL OR r.state IN ('waiting','prepared'))
     AND (d.id IS NULL OR d.status IN ('open', 'expired'))
)`;

export type StoreAdminActionDescriptor = Readonly<OperationValue<'operator.workspaceMetadata'>['storeAdminActions'][number]>;

export function composeAdminPortalActions(input: {
  pool: Pool;
  sessions: SessionStore;
  authorizeOperator: (context: ActionContext) => Promise<boolean>;
  resolveCatalogue?: ApplicationBindings['resolveCatalogue'];
  readStoreAdminActions?: () => readonly StoreAdminActionDescriptor[];
  inviteOperator?: (input: { actorPrincipalId: string; email: string; role: 'admin' | 'distributor' }) =>
    Promise<{ ok: true; principalId: string } | { ok: false; code: string }>;
  removeOperator?: OperatorInvitationStore['remove'];
  // Only enqueue after subscription_retry_prepare grants execute for this key.
  retryDunning?: (input: { operationId: string; prepareKey: string; reason?: string }) => Promise<{ ok: true; status: string; queued: boolean } | { ok: false; code: string }>;
  issueReturnRefund?: (input: { returnRef: string; reason: string; amountMinor?: number }) => Promise<{ ok: true; status: string; refundedAmountMinor: number | null } | { ok: false; code: string }>;
  approvePrivacyExport?: (input: { requestId: string; reason?: string; operatorPrincipalId: string }) => Promise<{ ok: true; status: string; completedAt: string } | { ok: false; code: string }>;
  executePrivacyErasure?: (input: { requestId: string; reason?: string; operatorPrincipalId: string }) => Promise<{ ok: true; status: string; completedAt: string } | { ok: false; code: string }>;
  capabilities?: {
    readonly returns?: boolean;
    readonly communications?: boolean;
    readonly privacyDsar?: boolean;
    readonly settings?: boolean;
    readonly diagnostics?: boolean;
  };
}): ApplicationBindings['actions'] {
  const { pool, sessions, authorizeOperator } = input;
  const oms = createPostgresCommerceOmsPort(pool);
  const controlPlane = createPostgresCommerceOmsControlPlane(pool);

  const requireOp = async (context: ActionContext): Promise<string | null> => {
    if (!context.actor.operatorRef || !(await authorizeOperator(context))) return null;
    return context.actor.operatorRef;
  };

  const resolveActor = async (context: ActionContext): Promise<{ operatorPrincipalId: string; commerceOperatorId: string | null } | null> => {
    const opRef = await requireOp(context);
    if (!opRef) return null;
    return {
      operatorPrincipalId: opRef,
      commerceOperatorId: await controlPlane.resolveOperator(opRef),
    };
  };

  const withTx = async <T>(work: (db: { query: Pool['query'] }) => Promise<T>): Promise<T> => {
    const client = await pool.connect();
    await client.query('BEGIN');
    try {
      const value = await work(client);
      await client.query('COMMIT');
      return value;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };

  return {
    'operator.omsListOrders': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.omsListOrdersInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { locale: _locale, ...req } = parsed.data;
      return success(await oms.listOrders(req));
    },

    'operator.omsGetOrderDetail': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor) return refused('operator_required');
      const parsed = operatorSchemas.omsGetOrderDetailInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { orderId } = parsed.data;
      const result = await oms.getOrderDetail({ orderId });
      if (!result) return refused('starter_order_not_found');
      const [purchase, groups, returns, events, state] = await Promise.all([
        operatorPurchaseFacts(pool, result.order),
        pool.query(`WITH linked AS (
          SELECT cadence_days, status, subscription_id, cycle_id FROM public.subscription_purchase_group_links($1,NULL)
        ), purchase AS (
          SELECT * FROM linked UNION ALL
          SELECT cadence_days, state, subscription_id, NULL FROM public.subscription_activations
           WHERE order_id=$1 AND NOT EXISTS (SELECT 1 FROM linked)
        )
        SELECT g.cadence_days AS "cadenceDays", g.status, g.subscription_id AS "subscriptionId", g.cycle_id AS "cycleId",
               s.status AS "subscriptionStatus", CASE WHEN s.status='active' THEN s.next_cycle_at END AS "nextCycleAt"
          FROM (SELECT * FROM purchase UNION ALL
                SELECT cadence_days, NULL, id, NULL FROM public.subscriptions
                 WHERE id=$2 AND client_id=$3 AND NOT EXISTS (SELECT 1 FROM purchase)) g
          LEFT JOIN public.subscriptions s ON s.id=g.subscription_id AND s.client_id=$3
         ORDER BY g.cadence_days`, [orderId, result.order.subscription.subscriptionId, result.order.clientId]),
        pool.query(`SELECT id AS "returnRequestId", status, requested_at AS "requestedAt"
                      FROM public.commerce_return_requests WHERE order_id=$1 ORDER BY requested_at DESC,id DESC`, [orderId]),
        pool.query(`SELECT outcome, max(occurred_at) AS "occurredAt" FROM public.payment_truth_events
                     WHERE settlement_intent_id=$1 AND outcome IN ('captured','indeterminate')
                     GROUP BY outcome ORDER BY outcome`, [result.order.payment.intentId]),
        inspectGroupActivation(pool, context.config, orderId, !!actor.commerceOperatorId),
      ]);
      const commitments = groups.rows.map(g => ({ ...g, nextCycleAt: g.nextCycleAt ? toIso(g.nextCycleAt) : null }));
      const { subscription } = result.order;
      const detail = { ...result, order: { ...result.order, ...purchase,
        ...(state && { activation: state.activation }),
        groups: commitments,
        subscription: { ...subscription, nextCycleAt: commitments.find(g => g.subscriptionId === subscription.subscriptionId)?.nextCycleAt ?? null },
        paymentEvents: events.rows.map(e => ({ outcome: e.outcome, occurredAt: toIso(e.occurredAt) })),
        returns: returns.rows.map(r => ({ ...r, requestedAt: toIso(r.requestedAt) })),
      } };
      if (actor.commerceOperatorId) return success(detail);
      const blocked = { allowed: false, reason: 'commerce_operator_required' };
      return success({ ...detail, order: { ...detail.order, actionEligibility: {
        ...detail.order.actionEligibility, addNote: blocked, createHold: blocked, releaseHold: blocked,
        cancelOrder: blocked, markRefunded: blocked,
      } } });
    },

    'operator.omsGroupActivation': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor?.commerceOperatorId) return refused('operator_required');
      const parsed = operatorSchemas.omsGroupActivationInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { orderId } = parsed.data;
      const inspect = () => inspectGroupActivation(pool, context.config, orderId, true);
      const before = await inspect();
      if (!before?.eligible) return refused('starter_activation_repair_refused');
      const { groups, nextAction } = before.activation;
      const days = parsed.data.action === 'hold' ? parsed.data.cadenceDays : undefined;
      const target = groups.find(group => group.cadenceDays === days);
      if (days !== undefined ? target?.status === 'refund_required' || target?.status === 'refunded' : nextAction === 'complete')
        return success(before.activation);
      if (days !== undefined ? !target?.canHold : nextAction !== 'repair') return refused('starter_activation_repair_refused');
      // Record requests, never infer success from a note. The locked group rows
      // decide the outcome, including after a lost reply or concurrent callback.
      const note = target ? `Group activation hold requested for refund · ${days}d · `
        + target.positions.map(p => `#${p.sourceOrdinal} × ${p.quantity}`).join(', ') : 'Group activation repair requested';
      try {
        const { operation } = await oms.addNote({ orderId, actorUserId: actor.commerceOperatorId, note,
          idempotencyKey: context.commandKey, metadata: { visibility: 'internal', source: 'group_activation' } });
        if (operation.actorUserId !== actor.commerceOperatorId || operation.payload.note !== note
          || operation.payload.source !== 'group_activation') return refused('starter_idempotency_conflict');
        await repairGroups(pool, orderId, before, days);
      } catch {
        return refused('starter_activation_repair_refused');
      }
      const after = await inspect();
      return after ? success(after.activation) : refused('starter_activation_repair_refused');
    },

    'operator.omsAddNote': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor?.commerceOperatorId) return refused('operator_required');
      const parsed = operatorSchemas.omsAddNoteInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      try {
        const res = await oms.addNote({
          idempotencyKey: context.commandKey,
          orderId: parsed.data.orderId,
          note: parsed.data.note,
          actorUserId: actor.commerceOperatorId,
          metadata: {
            visibility: parsed.data.visibility,
            source: 'admin_workspace',
            operatorPrincipalId: actor.operatorPrincipalId,
          },
        });
        return success(res, res.replayed);
      } catch (error) {
        if (error instanceof CommerceOmsConflictError) {
          return error.details?.code === 'order_not_found'
            ? refused('starter_order_not_found')
            : refused('starter_idempotency_conflict');
        }
        throw error;
      }
    },

    'operator.omsExportCsv': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.omsExportCsvInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { locale: _locale, ...req } = parsed.data;
      try {
        return await withTx(async db => {
          // A concurrent insert or status change must not shift later pages.
          await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
          // The port batches independent reads. This snapshot owns a single pg client.
          let pending: Promise<unknown> = Promise.resolve();
          const snapshot = createPostgresCommerceOmsPort({
            query(sql, params) {
              const query = pending.then(() => db.query(sql, params));
              pending = query;
              return query;
            },
          });
          const read = (page: number) => snapshot.listOrders({ ...req, page, pageSize: 100 });
          const { orders, totalCount } = await read(1);
          if (totalCount > OMS_CSV_EXPORT_MAX_ROWS) throw new OmsExportRowLimitExceededError(totalCount);
          const collected = [...orders];
          for (let page = 2; collected.length < totalCount; page++) {
            const next = await read(page);
            if (!next.orders.length) return refused('starter_response_invalid');
            collected.push(...next.orders);
          }
          return success({
            filename: `oms-orders-${new Date().toISOString().slice(0, 10)}.csv`,
            contentType: 'text/csv; charset=utf-8' as const,
            rowCount: collected.length,
            csv: formatOmsOrdersCsv(collected, { totalCount }),
          });
        });
      } catch (error) {
        if (error instanceof OmsExportRowLimitExceededError) return refused(error.code);
        throw error;
      }
    },

    'operator.customersList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.customersListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { query, page, pageSize } = parsed.data;
      const pattern = query ? `%${query}%` : null;
      const [rowsRes, countRes] = await Promise.all([
        pool.query(
          `SELECT c.id, c.email, c.first_name, c.last_name, c.phone, c.lifecycle_stage, c.created_at,
                  (SELECT count(*)::int FROM public.subscriptions s WHERE s.client_id = c.id) AS sub_count,
                  (SELECT count(*)::int FROM public.commerce_orders o WHERE o.client_id = c.id) AS order_count
             FROM public.clients c
            WHERE ($1::text IS NULL OR c.email ILIKE $1 OR c.id::text ILIKE $1
                   OR COALESCE(c.first_name, '') ILIKE $1 OR COALESCE(c.last_name, '') ILIKE $1)
            ORDER BY c.created_at DESC, c.id DESC
            LIMIT $2 OFFSET $3`,
          [pattern, pageSize, (page - 1) * pageSize],
        ),
        pool.query(
          `SELECT count(*)::int AS total_count FROM public.clients c
            WHERE ($1::text IS NULL OR c.email ILIKE $1 OR c.id::text ILIKE $1
                   OR COALESCE(c.first_name, '') ILIKE $1 OR COALESCE(c.last_name, '') ILIKE $1)`,
          [pattern],
        ),
      ]);
      return success({
        customers: rowsRes.rows.map(r => ({
          customerId: String(r.id),
          email: String(r.email),
          firstName: typeof r.first_name === 'string' ? r.first_name : null,
          lastName: typeof r.last_name === 'string' ? r.last_name : null,
          phone: typeof r.phone === 'string' ? r.phone : null,
          lifecycleStage: typeof r.lifecycle_stage === 'string' ? r.lifecycle_stage : null,
          subscriptionCount: Number(r.sub_count ?? 0),
          orderCount: Number(r.order_count ?? 0),
          createdAt: toIso(r.created_at),
        })),
        totalCount: Number(countRes.rows[0]?.total_count ?? 0),
        page,
        pageSize,
      });
    },

    'operator.customerDetail': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.customerDetailInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { customerId } = parsed.data;
      const clientRes = await pool.query(
        `SELECT id, principal_id, email, first_name, last_name, phone, lifecycle_stage, created_at
           FROM public.clients WHERE id = $1::uuid`,
        [customerId],
      );
      const client = clientRes.rows[0];
      if (!client) return refused('starter_customer_not_found');
      const [subsRes, ordersRes] = await Promise.all([
        pool.query(
          `SELECT id, status, cadence_days, next_cycle_at
             FROM public.subscriptions WHERE client_id = $1::uuid ORDER BY created_at DESC`,
          [customerId],
        ),
        pool.query(
          `SELECT id, status, total_amount_minor, currency_code, metadata, created_at
             FROM public.commerce_orders WHERE client_id = $1::uuid ORDER BY created_at DESC LIMIT 25`,
          [customerId],
        ),
      ]);
      return success({
        customer: {
          customerId: String(client.id),
          principalId: typeof client.principal_id === 'string' ? client.principal_id : null,
          email: String(client.email),
          firstName: typeof client.first_name === 'string' ? client.first_name : null,
          lastName: typeof client.last_name === 'string' ? client.last_name : null,
          phone: typeof client.phone === 'string' ? client.phone : null,
          lifecycleStage: typeof client.lifecycle_stage === 'string' ? client.lifecycle_stage : null,
          createdAt: toIso(client.created_at),
        },
        subscriptions: subsRes.rows.map(s => ({
          subscriptionId: String(s.id),
          status: String(s.status),
          cadenceDays: Number(s.cadence_days ?? 30),
          nextCycleAt: s.next_cycle_at ? toIso(s.next_cycle_at) : null,
        })),
        orders: ordersRes.rows.map(o => ({
          orderId: String(o.id),
          orderNumber: typeof o.metadata?.orderNumber === 'string' ? o.metadata.orderNumber : null,
          status: String(o.status),
          totalMinor: Number(o.total_amount_minor ?? 0),
          currency: String(o.currency_code ?? 'XTS'),
          createdAt: toIso(o.created_at),
        })),
        consent: { marketingEmail: null },
      });
    },

    'operator.customerCorrectEmail': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.customerCorrectEmailInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { customerId, newEmail } = parsed.data;
      const normalized = newEmail.trim().toLowerCase();
      const prevRes = await pool.query(
        `SELECT id, principal_id, email FROM public.clients WHERE id = $1::uuid`,
        [customerId],
      );
      const existing = prevRes.rows[0];
      if (!existing) return refused('starter_customer_not_found');
      const previousEmail = String(existing.email);
      await pool.query(`UPDATE public.clients SET email = $2, updated_at = now() WHERE id = $1::uuid`, [customerId, normalized]);
      let sessionsRevoked = false;
      if (typeof existing.principal_id === 'string') {
        await pool.query(`UPDATE public.platform_human_principals SET email = $2 WHERE principal_id = $1::uuid`, [existing.principal_id, normalized]);
        await Promise.resolve(sessions.revokeByPrincipal(existing.principal_id));
        sessionsRevoked = true;
      }
      await Promise.resolve(sessions.revokeByPrincipal(customerId));
      sessionsRevoked = true;
      return success({ customerId, previousEmail, email: normalized, sessionsRevoked });
    },

    'operator.subscriptionPause': (async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionPauseInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return withTx(async db => {
        const locked = (await db.query(
          `SELECT id, status, next_cycle_at FROM public.subscriptions WHERE id = $1::uuid FOR UPDATE`,
          [parsed.data.subscriptionId],
        )).rows[0];
        if (!locked || locked.status !== 'active') return refused('starter_subscription_not_found');
        if (locked.next_cycle_at) {
          try {
            await db.query(`SELECT public.subscription_lifecycle_assert_unlocked_cycle($1::uuid, $2::timestamptz)`, [locked.id, locked.next_cycle_at]);
          } catch (error) {
            if (error instanceof Error && error.message.includes('subscription_lifecycle_payment_blocked')) {
              return refused('subscription_lifecycle_payment_blocked');
            }
            throw error;
          }
        }
        const row = (await db.query(
          `UPDATE public.subscriptions SET status = 'paused', updated_at = now()
            WHERE id = $1::uuid AND status = 'active'
            RETURNING id, status, next_cycle_at`,
          [parsed.data.subscriptionId],
        )).rows[0];
        return row
          ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
          : refused('starter_subscription_not_found');
      });
    }) satisfies ActionBinding,

    'operator.subscriptionResume': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionReasonInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return withTx(async db => {
        const locked = (await db.query(
          `SELECT id, status, next_cycle_at FROM public.subscriptions WHERE id = $1::uuid FOR UPDATE`,
          [parsed.data.subscriptionId],
        )).rows[0];
        if (!locked || locked.status !== 'paused') return refused('starter_subscription_not_found');
        if (locked.next_cycle_at) {
          try {
            await db.query(`SELECT public.subscription_lifecycle_assert_unlocked_cycle($1::uuid, $2::timestamptz)`, [locked.id, locked.next_cycle_at]);
          } catch (error) {
            if (error instanceof Error && error.message.includes('subscription_lifecycle_payment_blocked')) {
              return refused('subscription_lifecycle_payment_blocked');
            }
            throw error;
          }
        }
        const row = (await db.query(
          `UPDATE public.subscriptions SET status = 'active', updated_at = now()
            WHERE id = $1::uuid AND status = 'paused'
            RETURNING id, status, next_cycle_at`,
          [parsed.data.subscriptionId],
        )).rows[0];
        return row
          ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
          : refused('starter_subscription_not_found');
      });
    },

    'operator.subscriptionCancel': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionReasonInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return withTx(async db => {
        const locked = (await db.query(
          `SELECT id, status, next_cycle_at FROM public.subscriptions WHERE id = $1::uuid FOR UPDATE`,
          [parsed.data.subscriptionId],
        )).rows[0];
        if (!locked || !['active', 'paused'].includes(String(locked.status))) return refused('starter_subscription_not_found');
        if (locked.next_cycle_at) {
          try {
            await db.query(`SELECT public.subscription_lifecycle_assert_unlocked_cycle($1::uuid, $2::timestamptz)`, [locked.id, locked.next_cycle_at]);
          } catch (error) {
            if (error instanceof Error && error.message.includes('subscription_lifecycle_payment_blocked')) {
              return refused('subscription_lifecycle_payment_blocked');
            }
            throw error;
          }
        }
        const row = (await db.query(
          `UPDATE public.subscriptions SET status = 'cancelled', cancellation_reason = $2, ended_at = now(), updated_at = now()
            WHERE id = $1::uuid AND status IN ('active', 'paused')
            RETURNING id, status, next_cycle_at`,
          [parsed.data.subscriptionId, parsed.data.reason],
        )).rows[0];
        return row
          ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
          : refused('starter_subscription_not_found');
      });
    },

    'operator.subscriptionNextDate': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionNextDateInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const requestedMs = Date.parse(parsed.data.nextCycleAt);
      if (!Number.isFinite(requestedMs)) return refused('starter_input_invalid');
      return withTx(async db => {
        const locked = (await db.query(
          `SELECT id, status, next_cycle_at FROM public.subscriptions WHERE id = $1::uuid FOR UPDATE`,
          [parsed.data.subscriptionId],
        )).rows[0];
        if (!locked || !['active', 'paused'].includes(String(locked.status))) return refused('starter_subscription_not_found');
        if (locked.next_cycle_at) {
          try {
            await db.query(`SELECT public.subscription_lifecycle_assert_unlocked_cycle($1::uuid, $2::timestamptz)`, [locked.id, locked.next_cycle_at]);
          } catch (error) {
            if (error instanceof Error && error.message.includes('subscription_lifecycle_payment_blocked')) {
              return refused('subscription_lifecycle_payment_blocked');
            }
            throw error;
          }
        }
        const alignmentFloorRes = await db.query(
          `SELECT MAX(aligned_next_cycle_at) AS min_aligned
             FROM public.subscription_delivery_alignment_cases
            WHERE subscription_id = $1::uuid
              AND state IN ('protected', 'manual_review', 'aligned')
              AND aligned_next_cycle_at IS NOT NULL`,
          [parsed.data.subscriptionId],
        );
        const candidates = [locked.next_cycle_at, alignmentFloorRes.rows[0]?.min_aligned]
          .filter(Boolean)
          .map(v => Date.parse(toIso(v)))
          .filter(Number.isFinite);
        const monotonicFloor = candidates.length > 0 ? Math.max(...candidates) : null;
        if (monotonicFloor !== null && requestedMs < monotonicFloor) {
          return refused('subscription_delivery_alignment_monotonic_violation');
        }
        const row = (await db.query(
          `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now()
            WHERE id = $1::uuid AND status IN ('active', 'paused')
            RETURNING id, status, next_cycle_at`,
          [parsed.data.subscriptionId, parsed.data.nextCycleAt],
        )).rows[0];
        return row
          ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
          : refused('starter_subscription_not_found');
      });
    },

    'operator.dunningList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.dunningListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { page, pageSize } = parsed.data;
      const result = await pool.query(
        `${renewalReview}
         SELECT page.*, page.state = 'retry_scheduled' AND page.eligible_at <= now() AS retry_eligible, totals.total_count FROM (SELECT count(*)::int AS total_count FROM cases) totals
         LEFT JOIN (SELECT * FROM cases ORDER BY updated_at DESC, id LIMIT $1 OFFSET $2) page ON true
         ORDER BY page.updated_at DESC, page.id`,
        [pageSize, (page - 1) * pageSize],
      ).catch(() => null);
      if (!result) return refused('operator_dunning_unavailable');
      return success({
        items: result.rows.filter(r => r.id).map(r => ({
          operationId: r.id, subscriptionId: r.subscription_id, cycleId: r.cycle_id,
          customerEmail: r.email, state: r.state, failureCode: r.failure_code,
          attemptCount: r.retry_attempt, retryEligible: r.retry_eligible,
          nextRetryAt: r.state === 'retry_scheduled' ? toIso(r.eligible_at) : null,
          updatedAt: toIso(r.updated_at),
        })),
        totalCount: result.rows[0].total_count,
        page,
        pageSize,
      });
    },

    'operator.dunningRetry': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.dunningRetryInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.retryDunning) return refused('dunning_retry_rail_required');
      const row = (await pool.query(
        `${renewalReview} SELECT id, obligation_id, attempt_sequence + 1 AS next_sequence
           FROM cases WHERE id = $1::uuid AND state = 'retry_scheduled' AND eligible_at <= now()`,
        [parsed.data.operationId],
      )).rows[0];
      if (!row) return refused('starter_dunning_retry_not_due');
      const prepareKey = `operator-dunning:${row.obligation_id}:${row.next_sequence}`;
      const res = await input.retryDunning({ operationId: String(row.id), prepareKey, ...(parsed.data.reason ? { reason: parsed.data.reason } : {}) });
      if (!res.ok) return refused(res.code);
      if (res.queued) {
        const claim = await pool.query(
          `SELECT 1 FROM public.subscription_retry_receipts
            WHERE receipt_key = $1 AND obligation_id = $2 AND kind = 'prepare' AND attempt_sequence = $3`,
          [prepareKey, row.obligation_id, row.next_sequence],
        );
        if (!claim.rowCount) return refused('starter_dunning_retry_unconfirmed');
      }
      return success({ operationId: String(row.id), status: res.status, queued: res.queued });
    },

    'operator.adminList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.adminListInput.safeParse(payload).success) return refused('starter_input_invalid');
      const res = await pool.query(
        `SELECT p.principal_id, p.email, COALESCE(m.role, i.role, 'admin') AS role,
                COALESCE(m.membership_state, 'invited') AS membership_state, i.phase, p.created_at
           FROM public.platform_human_principals p
           LEFT JOIN public.platform_human_memberships m ON m.principal_id = p.principal_id
           LEFT JOIN public.identity_operator_invitations i ON i.principal_id = p.principal_id AND i.phase = 'invited'
          WHERE m.principal_id IS NOT NULL OR i.principal_id IS NOT NULL
          ORDER BY p.created_at DESC`,
      );
      return success({
        operators: res.rows.map(r => ({
          principalId: String(r.principal_id),
          email: String(r.email),
          role: String(r.role),
          membershipState: String(r.membership_state),
          invitationPhase: typeof r.phase === 'string' ? r.phase : null,
          createdAt: toIso(r.created_at),
        })),
      });
    },

    'operator.adminInvite': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.adminInviteInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.inviteOperator) return refused('operator_invite_unavailable');
      const email = parsed.data.email.trim().toLowerCase();
      const result = await input.inviteOperator({ actorPrincipalId: actorId, email, role: parsed.data.role });
      return result.ok ? success({ principalId: result.principalId, email, role: parsed.data.role, membershipState: 'invited' })
        : refused(result.code);
    },

    'operator.adminRemove': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.adminRemoveInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.removeOperator) return refused('operator_revoke_unavailable');
      const targetId = parsed.data.principalId;
      if (targetId === actorId) return refused('operator_self_revoke_refused');
      await input.removeOperator({ actorPrincipalId: actorId, targetPrincipalId: targetId, reason: parsed.data.reason });
      await sessions.revokeByPrincipal(targetId);
      return success({ principalId: targetId, membershipState: 'revoked', sessionsRevoked: true });
    },

    'operator.workspaceMetadata': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      if (!operatorSchemas.workspaceMetadataInput.safeParse(payload).success) return refused('starter_input_invalid');
      const result = await pool.query(
        `SELECT p.email, m.role FROM public.platform_human_principals p
           JOIN public.platform_human_memberships m ON m.principal_id = p.principal_id
          WHERE p.principal_id = $1::uuid AND m.membership_state = 'active' AND m.role = 'admin'`,
        [actorId],
      ).catch(() => null);
      if (!result) return refused('operator_metadata_unavailable');
      const principal = result.rows[0];
      if (!principal) return refused('operator_required');
      return success({
        operator: { principalId: actorId, email: principal.email, role: principal.role },
        capabilities: {
          dunningRetry: Boolean(input.retryDunning),
          returnIssueRefund: Boolean(input.issueReturnRefund),
          privacyApproveExport: Boolean(input.approvePrivacyExport),
          privacyExecuteErasure: Boolean(input.executePrivacyErasure),
          adminInvite: Boolean(input.inviteOperator),
          adminRemove: Boolean(input.removeOperator),
          returns: input.capabilities?.returns ?? true,
          communications: input.capabilities?.communications ?? true,
          privacyDsar: input.capabilities?.privacyDsar ?? true,
          settings: input.capabilities?.settings ?? true,
          diagnostics: input.capabilities?.diagnostics ?? true,
        },
        storeAdminActions: [...(input.readStoreAdminActions?.() ?? [])],
      });
    },

    'operator.returnsList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnsListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { status, page, pageSize } = parsed.data;
      const [rowsRes, countRes] = await Promise.all([
        pool.query(
          `SELECT id, order_id, status, reason_code, requested_at, updated_at, public.commerce_return_contents(id) AS contents
             FROM public.commerce_return_requests
            WHERE ($1::text IS NULL OR status = $1)
            ORDER BY requested_at DESC, id DESC
            LIMIT $2 OFFSET $3`,
          [status ?? null, pageSize, (page - 1) * pageSize],
        ),
        pool.query(
          `SELECT count(*)::int AS total_count FROM public.commerce_return_requests WHERE ($1::text IS NULL OR status = $1)`,
          [status ?? null],
        ),
      ]);
      return success({
        returns: rowsRes.rows.map(r => ({
          ...r.contents,
          returnRequestId: String(r.id),
          orderId: String(r.order_id),
          status: String(r.status),
          reasonCode: String(r.reason_code ?? 'other'),
          requestedAt: toIso(r.requested_at),
          updatedAt: toIso(r.updated_at),
        })),
        totalCount: Number(countRes.rows[0]?.total_count ?? 0),
        page,
        pageSize,
      });
    },

    'operator.returnInspect': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnInspectInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const row = (await pool.query(
        `SELECT id, order_id, status, reason_code, customer_note, admin_note, refund_amount_minor, requested_at, updated_at, public.commerce_return_contents(id) AS contents
           FROM public.commerce_return_requests WHERE id = $1::uuid`,
        [parsed.data.returnRef],
      )).rows[0];
      if (!row) return refused('starter_return_not_found');
      return success({
        ...row.contents,
        returnRequestId: String(row.id),
        orderId: String(row.order_id),
        status: String(row.status),
        reasonCode: String(row.reason_code ?? 'other'),
        customerNote: typeof row.customer_note === 'string' ? row.customer_note : null,
        adminNote: typeof row.admin_note === 'string' ? row.admin_note : null,
        refundAmountMinor: typeof row.refund_amount_minor === 'number' || typeof row.refund_amount_minor === 'string'
          ? Number(row.refund_amount_minor)
          : null,
        currency: context.config.market.currency,
        requestedAt: toIso(row.requested_at),
        updatedAt: toIso(row.updated_at),
      });
    },

    'operator.returnRecordReceipt': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor?.commerceOperatorId) return refused('operator_required');
      const parsed = operatorSchemas.returnRecordReceiptInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { returnRef, receivedCondition, lines } = parsed.data;
      const quantities = Object.fromEntries(lines.map(line => [line.orderItemId.toLowerCase(), line.quantity]));
      try {
        const { rows: [{ receipt }] } = await pool.query(
          'SELECT public.commerce_return_receive($1,$2,$3,$4,$5) AS receipt',
          [returnRef, actor.commerceOperatorId, receivedCondition, quantities, context.commandKey]);
        const { replayed, ...result } = receipt;
        return success(result, replayed);
      } catch (error) {
        if (error instanceof Error && (error.message.startsWith('commerce_return_receive_')
          || ('code' in error && error.code === '23505'))) return refused('starter_return_refused');
        throw error;
      }
    },

    'operator.returnIssueRefund': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnIssueRefundInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.issueReturnRefund) return refused('return_refund_settlement_rail_required');
      const row = (await pool.query(
        `SELECT id, refund_amount_minor FROM public.commerce_return_requests WHERE id = $1::uuid AND status = 'approved'`,
        [parsed.data.returnRef],
      )).rows[0];
      if (!row) return refused('starter_return_refused');
      const res = await input.issueReturnRefund({
        returnRef: String(row.id),
        reason: parsed.data.reason,
        ...(parsed.data.amountMinor !== undefined ? { amountMinor: parsed.data.amountMinor } : {}),
      });
      return res.ok
        ? success({ returnRequestId: String(row.id), status: res.status, refundedAmountMinor: res.refundedAmountMinor })
        : refused(res.code);
    },

    'operator.commsPreview': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsPreviewInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const key = parsed.data.templateKey;
      return success({
        templateKey: key,
        subject: `[${context.config.id}] Notification: ${key}`,
        textBody: `Transactional message template "${key}" rendered for locale ${parsed.data.locale ?? context.config.market.defaultLocale}.`,
      });
    },

    'operator.commsOutboxList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsOutboxListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `SELECT id, event_type, status, attempts, error, created_at
           FROM public.outbox_events
          WHERE ($1::text IS NULL OR status = $1)
          ORDER BY created_at DESC LIMIT $2`,
        [parsed.data.status ?? null, parsed.data.limit],
      );
      return success({
        items: res.rows.map(r => ({
          outboxId: String(r.id),
          eventType: String(r.event_type),
          status: String(r.status),
          attempts: Number(r.attempts ?? 0),
          lastError: typeof r.error === 'string' ? r.error : null,
          createdAt: toIso(r.created_at),
        })),
      });
    },

    'operator.commsOutboxReplay': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsOutboxReplayInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `UPDATE public.outbox_events SET status = 'pending', available_at = now()
          WHERE id = $1::uuid RETURNING id, status`,
        [parsed.data.outboxId],
      );
      const row = res.rows[0];
      return row ? success({ outboxId: String(row.id), status: String(row.status), replayed: true }) : refused('starter_outbox_not_found');
    },

    'operator.privacyListRequests': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.privacyListRequestsInput.safeParse(payload).success) return refused('starter_input_invalid');
      const res = await pool.query(
        `SELECT erasure_id, COALESCE(client_id, principal_id) AS subject_id, completed_at
           FROM public.identity_privacy_erasures
          ORDER BY completed_at DESC LIMIT 50`,
      );
      return success({
        requests: res.rows.map(r => ({
          requestId: String(r.erasure_id),
          kind: 'erasure' as const,
          subjectId: String(r.subject_id),
          status: 'completed',
          requestedAt: toIso(r.completed_at),
          completedAt: toIso(r.completed_at),
        })),
      });
    },

    'operator.privacyApproveExport': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.privacyRequestActionInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.approvePrivacyExport) return refused('privacy_dsar_export_approval_unavailable');
      const res = await input.approvePrivacyExport({
        requestId: parsed.data.requestId,
        operatorPrincipalId: actorId,
      });
      return res.ok ? success({ requestId: parsed.data.requestId, status: res.status, completedAt: res.completedAt }) : refused(res.code);
    },

    'operator.privacyExecuteErasure': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.privacyRequestActionInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.executePrivacyErasure) return refused('privacy_dsar_erasure_execution_unavailable');
      const res = await input.executePrivacyErasure({
        requestId: parsed.data.requestId,
        operatorPrincipalId: actorId,
      });
      return res.ok ? success({ requestId: parsed.data.requestId, status: res.status, completedAt: res.completedAt }) : refused(res.code);
    },

    'operator.settingsRead': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.settingsReadInput.safeParse(payload).success) return refused('starter_input_invalid');
      return success({
        configurationId: context.config.id,
        marketCountry: context.config.market.country,
        currency: context.config.market.currency,
        locales: [...context.config.market.locales],
        holdReasons: context.config.orderControls.holdReasons.map(r => ({ code: r.code })),
        returnReasons: context.config.returns.reasons.map(r => ({ code: r.code })),
        defaultCadenceDays: context.config.offer.defaultCadenceDays,
      });
    },

    'operator.catalogStockList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.catalogStockListInput.safeParse(payload).success) return refused('starter_input_invalid');
      const catalogue = await input.resolveCatalogue?.(context.config);
      if (catalogue && !catalogue.ok) return refused(catalogue.code);
      const skus = (catalogue?.value.products ?? context.config.offer.products).map(product => product.sku);
      const sourceKey = `starter-demo:${context.config.id}`;
      // Keep checkout availability and the sync timestamp on the same stock revision.
      return withTx(async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const now = new Date();
        const stock = await createPostgresStockAvailability(db, { sourceKey, now: () => now.toISOString() }).readInstalled(skus);
        const sync = await db.query<{ sku: string; last_synced_at: Date }>(
          'SELECT sku, last_synced_at FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=ANY($2::text[])',
          [sourceKey, skus]);
        const times = new Map(sync.rows.map(row => [row.sku, row.last_synced_at]));
        return success({ items: skus.map(sku => {
          const row = stock.get(sku);
          if (!row || row.source === 'missing') return { sku, source: null, availableQuantity: null,
            updatedAt: null, ageSeconds: null, stale: false };
          const synced = times.get(sku);
          return { sku, source: sourceKey, availableQuantity: row.availableForNewPurchases, stale: row.stale,
            updatedAt: synced?.toISOString() ?? null,
            ageSeconds: synced ? Math.max(0, Math.floor((now.getTime() - synced.getTime()) / 1000)) : null };
        }) });
      }).catch(() => refused('operator_stock_unavailable'));
    },

    'operator.systemDiagnostics': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      if (!operatorSchemas.systemDiagnosticsInput.safeParse(payload).success) return refused('starter_input_invalid');
      const result = await pool.query(
        `${renewalReview}
         SELECT (SELECT count(*)::int FROM public.outbox_events WHERE status = 'pending') AS "pendingOutboxCount",
                (SELECT count(*)::int FROM cases) AS "failedRenewalCount",
                (SELECT count(*)::int FROM public.commerce_order_holds WHERE status = 'active') AS "activeHoldsCount",
                (SELECT count(*)::int FROM public.platform_human_memberships WHERE membership_state = 'active') AS "activeOperatorsCount",
                json_build_object('mode','postgres','customerCorrectEmail',true,
                  'omsAddNote',public.oms_control_resolve_operator($1::uuid) IS NOT NULL,
                  'notificationOperator',EXISTS(SELECT 1 FROM public.platform_communication_operators
                    WHERE principal_id=$1 AND active)) AS access`, [actorId],
      ).catch(() => null);
      if (!result?.rows[0]) return refused('operator_diagnostics_unavailable');
      return success({ checkedAt: new Date().toISOString(), ...result.rows[0] });
    },
  };
}
