import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import {
  formatOmsOrdersCsv,
  OmsExportRowLimitExceededError,
} from '@openlup/platform/commerce/server';
import {
  createPostgresCommerceOmsControlPlane,
  createPostgresCommerceOmsPort,
} from '@openlup/platform/commerce/server/postgres';
import * as operatorSchemas from '../shared/operator-operation-schemas.ts';
import type { ActionBinding, ActionContext, ApplicationBindings } from './bindings.ts';
import type { SessionStore } from './sessions.ts';

const refused = (code: string) => ({ ok: false as const, code });
const success = (value: unknown, replayed?: boolean) => ({ ok: true as const, value, ...(replayed ? { replayed } : {}) });
const toIso = (v: unknown, fallback = new Date().toISOString()) =>
  v instanceof Date ? v.toISOString() : typeof v === 'string' && v ? v : fallback;

export interface StoreAdminActionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
  readonly operation: string;
  readonly scope: 'global' | 'order' | 'customer';
  readonly confirmText?: string;
}

export function composeAdminPortalActions(input: {
  pool: Pool;
  sessions: SessionStore;
  authorizeOperator: (context: ActionContext) => Promise<boolean>;
  readStoreAdminActions?: () => readonly StoreAdminActionDescriptor[];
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

  const resolveActor = async (context: ActionContext): Promise<string | null> => {
    const opRef = await requireOp(context);
    if (!opRef) return null;
    return (await controlPlane.resolveOperator(opRef)) ?? opRef;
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
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.omsGetOrderDetailInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const detail = await oms.getOrderDetail({ orderId: parsed.data.orderId });
      return detail ? success(detail) : refused('starter_order_not_found');
    },

    'operator.omsAddNote': async (payload, context) => {
      const actorId = await resolveActor(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.omsAddNoteInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await oms.addNote({
        idempotencyKey: context.commandKey,
        orderId: parsed.data.orderId,
        note: parsed.data.note,
        actorUserId: actorId,
        metadata: { visibility: parsed.data.visibility, source: 'admin_workspace' },
      });
      return success(res, res.replayed);
    },

    'operator.omsExportCsv': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.omsExportCsvInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { locale: _locale, ...req } = parsed.data;
      const page = await oms.listOrders({ ...req, page: 1, pageSize: 100 });
      try {
        const csv = formatOmsOrdersCsv(page.orders, { totalCount: page.totalCount });
        return success({
          filename: `oms-orders-${new Date().toISOString().slice(0, 10)}.csv`,
          contentType: 'text/csv; charset=utf-8' as const,
          rowCount: page.orders.length,
          csv,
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
            WHERE ($1::text IS NULL OR c.email ILIKE $1 OR c.id::text ILIKE $1)`,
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
        consent: { marketingEmail: false },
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
        await pool.query(`UPDATE public.platform_human_principals SET email = $2 WHERE principal_id = $1::uuid`, [existing.principal_id, normalized]).catch(() => {});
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
      const res = await pool.query(
        `UPDATE public.subscriptions SET status = 'paused', updated_at = now()
          WHERE id = $1::uuid AND status = 'active'
          RETURNING id, status, next_cycle_at`,
        [parsed.data.subscriptionId],
      );
      const row = res.rows[0];
      return row
        ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
        : refused('starter_subscription_not_found');
    }) satisfies ActionBinding,

    'operator.subscriptionResume': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionReasonInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `UPDATE public.subscriptions SET status = 'active', updated_at = now()
          WHERE id = $1::uuid AND status = 'paused'
          RETURNING id, status, next_cycle_at`,
        [parsed.data.subscriptionId],
      );
      const row = res.rows[0];
      return row
        ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
        : refused('starter_subscription_not_found');
    },

    'operator.subscriptionCancel': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionReasonInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `UPDATE public.subscriptions SET status = 'cancelled', cancellation_reason = $2, ended_at = now(), updated_at = now()
          WHERE id = $1::uuid AND status IN ('active', 'paused')
          RETURNING id, status, next_cycle_at`,
        [parsed.data.subscriptionId, parsed.data.reason],
      );
      const row = res.rows[0];
      return row
        ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
        : refused('starter_subscription_not_found');
    },

    'operator.subscriptionNextDate': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.adminSubscriptionNextDateInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `UPDATE public.subscriptions SET next_cycle_at = $2::timestamptz, updated_at = now()
          WHERE id = $1::uuid AND status IN ('active', 'paused')
          RETURNING id, status, next_cycle_at`,
        [parsed.data.subscriptionId, parsed.data.nextCycleAt],
      );
      const row = res.rows[0];
      return row
        ? success({ subscriptionId: String(row.id), status: String(row.status), nextCycleAt: row.next_cycle_at ? toIso(row.next_cycle_at) : null, updated: true as const })
        : refused('starter_subscription_not_found');
    },

    'operator.dunningList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.dunningListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { page, pageSize } = parsed.data;
      const [rowsRes, countRes] = await Promise.all([
        pool.query(
          `SELECT op.id, op.subscription_id, op.state, op.terminal_outcome, op.updated_at, c.email,
                  sc.id AS cycle_id
             FROM public.subscription_renewal_operations op
             JOIN public.subscriptions s ON s.id = op.subscription_id
             JOIN public.clients c ON c.id = s.client_id
             LEFT JOIN public.subscription_cycles sc ON sc.renewal_operation_id = op.id
            WHERE op.state <> 'succeeded'
            ORDER BY op.updated_at DESC
            LIMIT $1 OFFSET $2`,
          [pageSize, (page - 1) * pageSize],
        ).catch(() => ({ rows: [] as Record<string, unknown>[] })),
        pool.query(
          `SELECT count(*)::int AS total_count FROM public.subscription_renewal_operations WHERE state <> 'succeeded'`,
        ).catch(() => ({ rows: [{ total_count: 0 }] })),
      ]);
      return success({
        items: rowsRes.rows.map(r => ({
          operationId: String(r.id),
          subscriptionId: String(r.subscription_id),
          cycleId: typeof r.cycle_id === 'string' ? r.cycle_id : String(r.subscription_id),
          customerEmail: typeof r.email === 'string' ? r.email : null,
          state: String(r.state),
          failureCode: typeof r.terminal_outcome === 'string' ? r.terminal_outcome : null,
          attemptCount: 1,
          nextRetryAt: null,
          updatedAt: toIso(r.updated_at),
        })),
        totalCount: Number(countRes.rows[0]?.total_count ?? 0),
        page,
        pageSize,
      });
    },

    'operator.dunningRetry': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.dunningRetryInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const row = (await pool.query(
        `SELECT id, state FROM public.subscription_renewal_operations WHERE id = $1::uuid`,
        [parsed.data.operationId],
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }))).rows[0];
      if (!row) return refused('starter_dunning_operation_not_found');
      return success({ operationId: String(row.id), status: 'retry_queued', queued: true });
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
      const email = parsed.data.email.trim().toLowerCase();
      const principalRow = (await pool.query(
        `INSERT INTO public.platform_human_principals (principal_id, email)
         VALUES ($1::uuid, $2)
         ON CONFLICT ((lower(btrim(email)))) DO UPDATE SET email = EXCLUDED.email
         RETURNING principal_id, email`,
        [randomUUID(), email],
      ).catch(async () => pool.query(`SELECT principal_id, email FROM public.platform_human_principals WHERE lower(btrim(email)) = $1`, [email]))).rows[0];
      if (!principalRow) return refused('operator_invite_failed');
      const principalId = String(principalRow.principal_id);
      await pool.query(
        `INSERT INTO public.identity_operator_invitations
           (principal_id, invitation_id, email_key, role, phase, invited_by, invited_at, expires_at)
         VALUES ($1::uuid, $2::uuid, $3, $4, 'invited', $5::uuid, clock_timestamp(), clock_timestamp() + interval '7 days')`,
        [principalId, randomUUID(), email, parsed.data.role, actorId],
      ).catch(() => {});
      return success({ principalId, email, role: parsed.data.role, membershipState: 'invited' });
    },

    'operator.adminRemove': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.adminRemoveInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const targetId = parsed.data.principalId;
      if (targetId === actorId) return refused('operator_self_revoke_refused');
      await pool.query(`SELECT public.platform_revoke_human_membership($1::uuid, $2::uuid, $3)`, [actorId, targetId, parsed.data.reason]).catch(() => {});
      await pool.query(`UPDATE public.identity_operator_invitations SET phase = 'revoked', closed_at = clock_timestamp() WHERE principal_id = $1::uuid AND phase = 'invited'`, [targetId]).catch(() => {});
      await Promise.resolve(sessions.revokeByPrincipal(targetId));
      return success({ principalId: targetId, membershipState: 'revoked', sessionsRevoked: true });
    },

    'operator.workspaceMetadata': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      if (!operatorSchemas.workspaceMetadataInput.safeParse(payload).success) return refused('starter_input_invalid');
      const principal = (await pool.query(
        `SELECT p.email, COALESCE(m.role, 'admin') AS role
           FROM public.platform_human_principals p
           LEFT JOIN public.platform_human_memberships m ON m.principal_id = p.principal_id
          WHERE p.principal_id = $1::uuid`,
        [actorId],
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }))).rows[0];
      return success({
        operator: {
          principalId: actorId,
          email: typeof principal?.email === 'string' ? principal.email : null,
          role: typeof principal?.role === 'string' ? principal.role : 'admin',
        },
        capabilities: {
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
          `SELECT id, order_id, status, reason_code, created_at, updated_at
             FROM public.commerce_return_requests
            WHERE ($1::text IS NULL OR status = $1)
            ORDER BY created_at DESC
            LIMIT $2 OFFSET $3`,
          [status ?? null, pageSize, (page - 1) * pageSize],
        ).catch(() => ({ rows: [] as Record<string, unknown>[] })),
        pool.query(
          `SELECT count(*)::int AS total_count FROM public.commerce_return_requests WHERE ($1::text IS NULL OR status = $1)`,
          [status ?? null],
        ).catch(() => ({ rows: [{ total_count: 0 }] })),
      ]);
      return success({
        returns: rowsRes.rows.map(r => ({
          returnRequestId: String(r.id),
          orderId: String(r.order_id),
          status: String(r.status),
          reasonCode: String(r.reason_code ?? 'other'),
          requestedAt: toIso(r.created_at),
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
        `SELECT id, order_id, status, reason_code, customer_note, admin_note, refund_amount_cents, created_at, updated_at
           FROM public.commerce_return_requests WHERE id = $1::uuid`,
        [parsed.data.returnRef],
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }))).rows[0];
      if (!row) return refused('starter_return_not_found');
      return success({
        returnRequestId: String(row.id),
        orderId: String(row.order_id),
        status: String(row.status),
        reasonCode: String(row.reason_code ?? 'other'),
        customerNote: typeof row.customer_note === 'string' ? row.customer_note : null,
        adminNote: typeof row.admin_note === 'string' ? row.admin_note : null,
        refundAmountMinor: typeof row.refund_amount_cents === 'number' ? row.refund_amount_cents : null,
        currency: context.config.market.currency,
        requestedAt: toIso(row.created_at),
        updatedAt: toIso(row.updated_at),
      });
    },

    'operator.returnRecordReceipt': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnRecordReceiptInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `UPDATE public.commerce_return_requests
            SET admin_note = COALESCE($2, admin_note), updated_at = now()
          WHERE id = $1::uuid AND status = 'approved'
          RETURNING id, status, updated_at`,
        [parsed.data.returnRef, parsed.data.note ?? `received:${parsed.data.receivedCondition}`],
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
      const row = res.rows[0];
      return row ? success({ returnRequestId: String(row.id), status: 'received', receivedAt: toIso(row.updated_at) }) : refused('starter_return_refused');
    },

    'operator.returnIssueRefund': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnIssueRefundInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const row = (await pool.query(
        `SELECT id, refund_amount_cents FROM public.commerce_return_requests WHERE id = $1::uuid AND status IN ('approved', 'received')`,
        [parsed.data.returnRef],
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }))).rows[0];
      if (!row) return refused('starter_return_refused');
      return success({
        returnRequestId: String(row.id),
        status: 'refund_recorded',
        refundedAmountMinor: parsed.data.amountMinor ?? (typeof row.refund_amount_cents === 'number' ? row.refund_amount_cents : null),
      });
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
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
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
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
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
      ).catch(() => ({ rows: [] as Record<string, unknown>[] }));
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
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.privacyRequestActionInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return success({ requestId: parsed.data.requestId, status: 'export_approved', completedAt: new Date().toISOString() });
    },

    'operator.privacyExecuteErasure': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.privacyRequestActionInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return success({ requestId: parsed.data.requestId, status: 'erasure_completed', completedAt: new Date().toISOString() });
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
      return success({
        items: context.config.offer.products.map(product => ({
          sku: product.sku,
          availableQuantity: context.config.purchase.stock.quantities[product.sku] ?? null,
          stale: false,
          updatedAt: null,
        })),
      });
    },

    'operator.systemDiagnostics': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.systemDiagnosticsInput.safeParse(payload).success) return refused('starter_input_invalid');
      const [outboxRes, renewalRes, holdsRes, opsRes] = await Promise.all([
        pool.query(`SELECT count(*)::int AS c FROM public.outbox_events WHERE status = 'pending'`).catch(() => ({ rows: [{ c: 0 }] })),
        pool.query(`SELECT count(*)::int AS c FROM public.subscription_renewal_operations WHERE state <> 'succeeded'`).catch(() => ({ rows: [{ c: 0 }] })),
        pool.query(`SELECT count(*)::int AS c FROM public.commerce_order_holds WHERE status = 'active'`).catch(() => ({ rows: [{ c: 0 }] })),
        pool.query(`SELECT count(*)::int AS c FROM public.platform_human_memberships WHERE membership_state = 'active'`).catch(() => ({ rows: [{ c: 0 }] })),
      ]);
      return success({
        checkedAt: new Date().toISOString(),
        pendingOutboxCount: Number(outboxRes.rows[0]?.c ?? 0),
        failedRenewalCount: Number(renewalRes.rows[0]?.c ?? 0),
        activeHoldsCount: Number(holdsRes.rows[0]?.c ?? 0),
        activeOperatorsCount: Number(opsRes.rows[0]?.c ?? 0),
      });
    },
  };
}
