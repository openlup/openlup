import { enqueueReturnReceipt } from './post-purchase-mail.ts';
import { inspectDispatch } from './dispatch-review.ts';
import { inspectReceipt, inspectReturn } from './return-inspection.ts';
import { decideStock, returnStockOwnerRefusal, type ReturnStockBinding, type StockCountAuthority } from './return-stock.ts';
import { mailHistory, sendCopy, type MailTools } from './mail-history.ts';
import { assignException } from './support-assignments.ts';
import { readExceptions } from './support-exceptions.ts';
import type { OrderRefunds } from './order-refund.ts';
import { readRecoveryCase, readRecoveryPage, renewalReview, saleReviewAvailable, reviewFor, retryHours, type RecoveryReporting } from './renewal-review.ts';
import { operatorSupport } from './support.ts';
import type { OperatorInvitationStore } from '@openlup/platform/identity';
import type { Pool } from 'pg';
import { createPostgresFulfillmentStockSyncPort, FulfillmentStockReplayConflictError } from '@openlup/platform/fulfillment';
import { createPostgresStockAvailability, readRenewalStockProtectionPolicy } from '@openlup/platform/inventory';
import { createPostgresSubscriptionCommandStore, createPostgresStockWaitReads, stockWaitTimeline } from '@openlup/platform/subscriptions';
import { CommerceOmsConflictError } from '@openlup/platform/commerce';
import {
  OMS_CSV_EXPORT_MAX_ROWS,
  formatOmsOrdersCsv,
  OmsExportRowLimitExceededError,
  readCommerceReturnReasonsPolicy,
} from '@openlup/platform/commerce/server';
import {
  createPostgresCommerceOmsControlPlane,
  createPostgresCommerceOmsPort,
} from '@openlup/platform/commerce/server/postgres';
import { resolvePolicyAuthority } from '../shared/config.ts';
import type { OperationValue } from '../shared/api.ts';
import { admitCareCommand, retryMaxAgeHours } from '../shared/renewal-config.ts';
import { careTransaction } from './account-renewal.ts';
import * as operatorSchemas from '../shared/operator-operation-schemas.ts';
import type { ActionBinding, ActionContext, ApplicationBindings } from './bindings.ts';
import { inspectGroupActivation, repairGroups } from './group-activation.ts';
import { operatorPurchaseFacts } from './acquisition-predecessors.ts';
import type { SessionStore } from './sessions.ts';

const refused = (code: string) => ({ ok: false as const, code });
const success = (value: unknown, replayed?: boolean) => ({ ok: true as const, value, ...(replayed ? { replayed } : {}) });
const toIso = (v: unknown, fallback = new Date().toISOString()) =>
  v instanceof Date ? v.toISOString() : typeof v === 'string' && v ? v : fallback;

// A pause-date edit can leave updated_at unchanged. Include the open windows
// in the revision shown in the drawer and compare again after the writer lock.
const operatorRevision = `encode(sha256(convert_to(jsonb_build_array(
  s.id,s.client_id,s.status,s.next_cycle_at,s.updated_at,s.template_version,s.cadence_days,s.edit_window_hours,
  (SELECT jsonb_agg(jsonb_build_array(w.id,w.pause_preset,w.ends_at) ORDER BY w.id)
   FROM public.subscription_pause_windows w WHERE w.subscription_id=s.id AND w.resumed_at IS NULL)
)::text,'UTF8')),'hex')`;

const subscriptionInputs = {
  pause: operatorSchemas.adminSubscriptionPauseInput,
  resume: operatorSchemas.adminSubscriptionReasonInput,
  cancel: operatorSchemas.adminSubscriptionCancelInput,
  slide_next_cycle: operatorSchemas.adminSubscriptionNextDateInput,
};

export type StoreAdminActionDescriptor = Readonly<OperationValue<'operator.workspaceMetadata'>['storeAdminActions'][number]>;

export type { StockCountAuthority };

function stockCountAuthorityRefusal(authority: StockCountAuthority) {
  if (authority.kind === 'manual') return undefined;
  const path = 'owned/fulfillment-adapter.ts';
  const details = authority.kind === 'unavailable'
    ? {
      reason: 'fulfillment_adapter_unavailable',
      observed: 'owned/fulfillment-adapter.ts is absent or does not export createOwnedFulfillmentRegistry().',
      cause: 'The host allows operator.stockCount to confirm counts and reopen sales only when manual stock ownership is positively declared.',
      fix: 'Restore createOwnedFulfillmentRegistry() in owned/fulfillment-adapter.ts returning { mode: "sandbox", registry: null, stockAuthority: "manual" } for manual stock, or confirm counts through your warehouse sync.',
      recheck: 'Restart the host and retry operator.stockCount.',
    }
    : authority.kind === 'provider_owned'
      ? {
        reason: 'provider_owned_stock',
        observed: 'Stock ownership is declared as provider-owned rather than manual starter counts.',
        cause: 'Confirming a manual operator count would override warehouse or fulfillment provider stock authority and reopen sales unsafely.',
        fix: 'Confirm warehouse counts through the stock sync adapter that owns this source, or return { mode: "sandbox", registry: null, stockAuthority: "manual" } from owned/fulfillment-adapter.ts only when no external sync owns stock.',
        recheck: 'Confirm stock from the authoritative stock owner and recheck availability.',
      }
      : {
        reason: 'stock_owner_unmarked',
        observed: 'Stock ownership is not explicitly declared as manual in owned/fulfillment-adapter.ts.',
        cause: 'Upgraded or customized fulfillment seams must positively declare stockAuthority: "manual" before operator.stockCount may reopen sales.',
        fix: 'Return { mode: "sandbox", registry: null, stockAuthority: "manual" } from createOwnedFulfillmentRegistry() in owned/fulfillment-adapter.ts if operators own stock counts, or return stockAuthority: "provider" and confirm counts through your warehouse sync.',
        recheck: 'Restart the host and retry operator.stockCount.',
      };
  return {
    ok: false as const,
    code: 'operator_stock_count_authority_required',
    reason: details.reason,
    path,
    fix: details.fix,
    message: `Observed: ${details.observed}\nCause: ${details.cause}\nFix: ${details.fix}\nRecheck: ${details.recheck}`,
  };
}

export function composeAdminPortalActions(input: {
  pool: Pool;
  mail?: MailTools;
  sessions: SessionStore;
  authorizeOperator: (context: ActionContext) => Promise<boolean>;
  stockCountAuthority?: StockCountAuthority;
  resolveCatalogue?: ApplicationBindings['resolveCatalogue'];
  readStoreAdminActions?: () => readonly StoreAdminActionDescriptor[];
  inviteOperator?: (input: { actorPrincipalId: string; email: string; role: 'admin' | 'distributor' }) =>
    Promise<{ ok: true; principalId: string } | { ok: false; code: string }>;
  removeOperator?: OperatorInvitationStore['remove'];
  sandboxRetriesOnly?: boolean;
  recoveryReporting?: RecoveryReporting;
  // Only enqueue after subscription_retry_prepare grants execute for this key.
  retryDunning?: (input: { operationId: string; prepareKey: string; expectedAttempt?: number; reason?: string }) => Promise<{ ok: true; status: string; queued: boolean } | { ok: false; code: string }>;
  decideReturnStock?: ReturnStockBinding;
  // Only a binding that verifies the canonical return key may recover a lost reply.
  supportsReturnRefundReplay?: true;
  issueReturnRefund?: (input: { returnRef: string; reason: string; amountMinor?: number }) => Promise<{ ok: true; status: string; replayed?: boolean; refundedAmountMinor: number | null } | { ok: false; code: string }>;
  orderRefunds?: OrderRefunds;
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
  const stockCountAuthority: StockCountAuthority = input.stockCountAuthority ?? { kind: 'unmarked' };
  const oms = createPostgresCommerceOmsPort(pool);
  const controlPlane = createPostgresCommerceOmsControlPlane(pool);

  const requireOp = async (context: ActionContext): Promise<string | null> => {
    if (!context.actor.operatorRef || !(await authorizeOperator(context))) return null;
    return context.actor.operatorRef;
  };

  const subscriptionCommand = (action: keyof typeof subscriptionInputs): ActionBinding => async (payload, context) => {
    const actorId = await requireOp(context);
    if (!actorId) return refused('operator_required');
    const parsed = subscriptionInputs[action].safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { subscriptionId, revision, reason } = parsed.data;
    const pauseDays = 'pauseDays' in parsed.data ? parsed.data.pauseDays : undefined;
    const newNextCycleAt = 'nextCycleAt' in parsed.data && typeof parsed.data.nextCycleAt === 'string' ? parsed.data.nextCycleAt : null;
    const care = context.config.renewal.subscriptionCare;
    // The colon cannot occur in a buyer's wire key. Keep the principal as the
    // actor, even if the same person also holds a customer session.
    const idempotencyKey = `operator:${context.commandKey}`;
    try {
      return await careTransaction(pool)(async db => {
        // Match the native owner's lock order. Re-read related rows in a new
        // statement after any concurrent buyer change has committed.
        await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::text,0))", [actorId, idempotencyKey]);
        const { rows: [locked] } = await db.query('SELECT client_id FROM public.subscriptions WHERE id=$1 FOR UPDATE', [subscriptionId]);
        if (!locked) return refused('starter_subscription_not_found');
        // PostgreSQL now() predates the lock wait. Use one post-lock instant for eligibility and application.
        const { rows: [command] } = await db.query(`SELECT to_json(statement_timestamp()) AS at, EXISTS(
          SELECT 1 FROM public.subscription_command_receipts WHERE actor_id=$1 AND idempotency_key=$2
        ) AS recorded`, [actorId, idempotencyKey]);
        const now = String(command!.at);
        // Only the command owner can decide replay versus fingerprint conflict.
        if (!command!.recorded) {
          const { rows: [facts] } = await db.query(`SELECT ${operatorRevision} AS revision,
            public.subscription_lifecycle_assert_unlocked_cycle(s.id,s.next_cycle_at),
            $2::timestamptz < greatest(s.next_cycle_at,
              (SELECT max(aligned_next_cycle_at) FROM public.subscription_delivery_alignment_cases
               WHERE subscription_id=s.id AND state IN ('protected','manual_review','aligned'))) AS earlier,
            CASE WHEN $3 <> 'resume' THEN true
              WHEN public.subscription_method_uses_recorded_refs(s.id)
                THEN public.subscription_method_chargeable_unattended(s.id,$4::timestamptz)
              ELSE EXISTS(SELECT 1 FROM public.subscription_method_states WHERE subscription_id=s.id AND health_state='healthy')
            END AS chargeable
            FROM public.subscriptions s WHERE s.id=$1`, [subscriptionId, newNextCycleAt, action, now]);
          if (facts?.revision !== revision) return refused('starter_subscription_stale');
          if (facts.earlier) return refused('subscription_delivery_alignment_monotonic_violation');
          if (!facts.chargeable) return refused('subscription_command_payment_blocked');
          if (pauseDays !== undefined && pauseDays !== care.terms.pauseDays) return refused('starter_pause_preset_not_admitted');
        }
        const commands = createPostgresSubscriptionCommandStore({
          lifecycleTerms: care.terms,
          withTransaction: work => work(db),
          // Like direct buyer cancellation, cancellation remains available without a retention path.
          admitSubscriptionCommand: facts => { if (action !== 'cancel') admitCareCommand(care, facts); },
        });
        const result = await commands.apply({ actorId, clientId: String(locked.client_id), idempotencyKey, subscriptionId,
          now, action, payload: { actorKind: 'operator', operatorId: actorId, revision, reason,
            ...(action === 'pause' && { pausePreset: pauseDays === undefined ? 'indefinite' : '2_weeks', pauseDays }),
            ...(action === 'cancel' && { confirmed: true }),
            ...(newNextCycleAt && { newNextCycleAt }),
          } });
        if (result.status === 'refused') return refused(String(result.reason));
        return success({ subscriptionId, status: result.subscriptionStatus, nextCycleAt: result.nextCycleAt,
          updated: result.eventId !== null }, result.status === 'replayed');
      });
    } catch (error) {
      if (error instanceof Error && ['subscription_lifecycle_payment_blocked', 'starter_subscription_action_not_admitted',
        'starter_pause_preset_not_admitted'].includes(error.message)) return refused(error.message);
      throw error;
    }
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
    'operator.exceptionsAssign': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.exceptionAssignInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      try {
        const value = await assignException(pool, context.config.id, actorId, context.commandKey, parsed.data);
        return 'error' in value ? refused('support_assignment_' + value.error) : success(value);
      } catch {
        return refused('support_assignment_unavailable');
      }
    },
    'operator.exceptionsList': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.exceptionsInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      try {
        const page = await readExceptions(pool, parsed.data, context.config.id, actorId);
        return page ? success(page) : refused('operator_required');
      } catch {
        return refused('support_queue_unavailable');
      }
    },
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
        operatorPurchaseFacts(pool, result.order, 'oms', context.config.id),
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
      const dispatch = parsed.data.includeDispatch && ['paid', 'fulfillment_pending'].includes(result.order.status)
        ? await withTx(db => inspectDispatch(db, result.order)).catch(() => ({ route: 'refresh' })) : undefined;
      const detail = { ...result, order: { ...result.order, ...purchase,
        ...(dispatch && { dispatch }),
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
          `SELECT id, status, cadence_days, next_cycle_at, ${operatorRevision} AS revision
             FROM public.subscriptions s WHERE client_id = $1::uuid ORDER BY created_at DESC`,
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
          revision: s.revision,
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

    'operator.subscriptionPause': subscriptionCommand('pause'),
    'operator.subscriptionResume': subscriptionCommand('resume'),
    'operator.subscriptionCancel': subscriptionCommand('cancel'),
    'operator.subscriptionNextDate': subscriptionCommand('slide_next_cycle'),

    'operator.dunningList': async (payload, context) => {
      const actor = await requireOp(context);
      if (!actor) return refused('operator_required');
      const parsed = operatorSchemas.dunningListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const { page, pageSize, includeRecovery, includePayment, supportFor } = parsed.data;
      if (supportFor && (page !== 1 || includeRecovery)) return refused('starter_input_invalid');
      if (includeRecovery && !input.recoveryReporting) return refused('starter_recovery_reporting_required');
      const recovery = includeRecovery && input.recoveryReporting
        ? await readRecoveryPage(input.recoveryReporting, page, pageSize).catch(() => null) : undefined;
      if (recovery === null) return refused('starter_recovery_report_unavailable');
      const result = supportFor
        ? await readRecoveryCase(pool, actor, supportFor, input.sandboxRetriesOnly, retryMaxAgeHours(context.config.renewal))
          .then(row => ({ rows: row ? [row] : [] })).catch(() => null)
        : await saleReviewAvailable(pool).then(installed => pool.query(
        `${renewalReview(input.sandboxRetriesOnly, retryMaxAgeHours(context.config.renewal), installed,
          context.config.renewal.enabled && context.config.renewal.usSaleRetry === true)}
         SELECT page.*, page.state = 'retry_scheduled' AND page.eligible_at <= now() AS retry_eligible, totals.total_count FROM (SELECT count(*)::int AS total_count FROM cases) totals
         LEFT JOIN (SELECT * FROM cases ORDER BY updated_at DESC, id LIMIT $1 OFFSET $2) page ON true
         ORDER BY page.updated_at DESC, page.id`,
        [pageSize, (page - 1) * pageSize],
      )).catch(() => null);
      const hours = await retryHours(pool, context.config).catch(() => null);
      if (!result || !hours) return refused('operator_dunning_unavailable');
      return success({
        ...(recovery ? { recovery } : {}),
        items: result.rows.filter(r => r.id).map(r => ({
          ...reviewFor(r), subscriptionId: r.subscription_id, cycleId: r.cycle_id,
          customerEmail: r.email, state: r.state, failureCode: r.failure_code,
          ...(supportFor && { support: { customerRef: r.client_id, caseRef: r.case_id, link: r.link } }),
          ...((includePayment || supportFor) && r.order_id && { originalPayment: {
            orderId: r.order_id, amountMinor: Number(r.amount_minor), currency: r.currency_code,
          } }),
          ...(r.escalated_at && r.escalation_reason && r.prepared_at && {
            escalation: {
              escalatedAt: toIso(new Date(String(r.escalated_at))),
              reason: String(r.escalation_reason),
              preparedAt: toIso(new Date(String(r.prepared_at))),
              actor: 'operator' as const,
            },
          }),
          attemptCount: r.retry_attempt, automaticRetryLimit: hours.length, retryEligible: r.retry_eligible,
          updatedAt: toIso(r.updated_at),
        })),
        totalCount: result.rows[0]?.total_count ?? 0,
        page,
        pageSize,
      });
    },

    'operator.dunningRetry': async (payload, context) => {
      const actor = await requireOp(context);
      if (!actor) return refused('operator_required');
      const parsed = operatorSchemas.dunningRetryInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.retryDunning) return refused('dunning_retry_rail_required');
      const row = (await pool.query(
        `${renewalReview(input.sandboxRetriesOnly, retryMaxAgeHours(context.config.renewal))} SELECT id, obligation_id, retry_attempt, attempt_sequence + 1 AS next_sequence
           FROM cases WHERE id = $1::uuid AND state = 'retry_scheduled' AND eligible_at <= now()`,
        [parsed.data.operationId],
      )).rows[0];
      const { expectedAttempt } = parsed.data;
      if (!row || (expectedAttempt !== undefined && expectedAttempt !== row.retry_attempt)) return refused('starter_dunning_retry_not_due');
      // Preserve custom handlers' historical keys across upgrades.
      const prefix = input.sandboxRetriesOnly ? `operator-dunning:${actor}` : 'operator-dunning';
      const prepareKey = `${prefix}:${row.obligation_id}:${row.next_sequence}`;
      const res = await input.retryDunning({ operationId: String(row.id), prepareKey, ...(expectedAttempt ? { expectedAttempt } : {}), ...(parsed.data.reason ? { reason: parsed.data.reason } : {}) });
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

    'operator.support': operatorSupport(pool, requireOp),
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
          returnDecideStock: Boolean(input.decideReturnStock && (!input.decideReturnStock.manualOnly || stockCountAuthority.kind === 'manual')),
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
          lines: r.contents.lines,
          receivedAt: r.contents.receivedAt,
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
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.returnInspectInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const inspection = await inspectReturn(pool, parsed.data.returnRef, Boolean(input.issueReturnRefund));
      if (!inspection) return refused('starter_return_not_found');
      const { row, approved, decision } = inspection;
      const { includeReceiptAndHandoff = false } = parsed.data;
      let finance: NonNullable<OperationValue<'operator.returnInspect'>['review']>['finance'] = null;
      if (decision === 'review' || decision === 'request_remaining') {
        const reference = `refund:${row.id}` as const;
        const page = await readExceptions(pool, { scope: { kind: 'order', id: row.order_id }, reference, limit: 1 },
          context.config.id, actorId).catch(() => null);
        const item = page?.items.find(i => i.reference === reference);
        const assignment = item?.assignment?.status === 'assigned' ? item.assignment : null;
        finance = { reference, dueAt: item?.dueAt ?? null,
          ownerId: assignment?.ownerId ?? null,
          ...(includeReceiptAndHandoff && { proposedId: assignment?.proposedId ?? null }) };
      }
      return success({
        review: {
          mode: approved ? row.refund_mode : null, approvedBy: approved ? row.decided_by : null,
          ...await inspectReceipt(input.decideReturnStock, row.id, row.contents, row.positions, includeReceiptAndHandoff),
          decision, finance, refunds: row.refunds ?? [], balance: row.balance ?? null,
        },
        lines: row.contents.lines,
        receivedAt: row.contents.receivedAt,
        returnRequestId: String(row.id),
        orderId: String(row.order_id),
        status: String(row.status),
        reasonCode: String(row.reason_code ?? 'other'),
        customerNote: typeof row.customer_note === 'string' ? row.customer_note : null,
        adminNote: typeof row.admin_note === 'string' ? row.admin_note : null,
        refundAmountMinor: typeof row.refund_amount_minor === 'number' || typeof row.refund_amount_minor === 'string'
          ? Number(row.refund_amount_minor)
          : null,
        currency: row.currency_code,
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
        return await withTx(async db => {
          const { rows: [{ receipt }] } = await db.query(
            'SELECT public.commerce_return_receive($1,$2,$3,$4,$5) AS receipt',
            [returnRef, actor.commerceOperatorId, receivedCondition, quantities, context.commandKey]);
          const { replayed, ...result } = receipt;
          if (!replayed) await enqueueReturnReceipt(db, returnRef);
          return success(result, replayed);
        });
      } catch (error) {
        if (error instanceof Error && (error.message.startsWith('commerce_return_receive_')
          || ('code' in error && error.code === '23505'))) return refused('starter_return_refused');
        throw error;
      }
    },

    'operator.returnDecideStock': async (payload, context) => {
      const actor = await requireOp(context);
      if (!actor) return refused('operator_required');
      const parsed = operatorSchemas.returnDecideStockInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.decideReturnStock) {
        return (input.stockCountAuthority && returnStockOwnerRefusal(input.stockCountAuthority))
          ?? refused('return_stock_owner_required');
      }
      if (input.decideReturnStock.manualOnly) {
        const authorityRefusal = returnStockOwnerRefusal(stockCountAuthority);
        if (authorityRefusal) return authorityRefusal;
      }
      return decideStock(pool, input.decideReturnStock, actor, parsed.data);
    },

    'operator.refundPreview': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.refundPreviewInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.orderRefunds) return refused('return_refund_settlement_rail_required');
      const { orderRef, returnRef, target } = parsed.data;
      return input.orderRefunds.preview({ orderId: orderRef.toLowerCase(), ...(returnRef ? { returnRef: returnRef.toLowerCase() } : {}),
        ...(target ? { target } : {}) });
    },

    'operator.refundOrder': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor?.commerceOperatorId) return refused('operator_required');
      const parsed = operatorSchemas.refundOrderInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.orderRefunds) return refused('return_refund_settlement_rail_required');
      const { orderRef, returnRef, target, amountMinor, refundedMinor, reason } = parsed.data;
      const result = await input.orderRefunds.refund({ orderId: orderRef.toLowerCase(), target,
        ...(returnRef ? { returnRef: returnRef.toLowerCase() } : {}),
        confirmed: { amountMinor, refundedMinor }, commandKey: context.commandKey });
      if (!result.ok) return refused(result.code);
      const { value, replayed, receiptId } = result;
      // The refund stands without its note. A repeat writes a missing note once.
      if (value.status !== 'refused') await oms.addNote({ orderId: value.orderId, actorUserId: actor.commerceOperatorId, idempotencyKey: 'refund-note:' + receiptId,
        note: `Refund requested ${value.amountMinor} ${value.currency} minor units · ${reason}`,
        metadata: { visibility: 'internal', source: 'order_refund' } }).catch(() => undefined);
      return success(value, replayed);
    },

    'operator.refundCheck': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.refundCheckInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.orderRefunds) return refused('return_refund_settlement_rail_required');
      return input.orderRefunds.check(parsed.data.orderRef.toLowerCase());
    },

    'operator.returnLinkRefund': async (payload, context) => {
      const actor = await resolveActor(context);
      if (!actor?.commerceOperatorId) return refused('operator_required');
      const parsed = operatorSchemas.returnLinkRefundInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.orderRefunds) return refused('return_refund_settlement_rail_required');
      const [returnRef, refundRef] = [parsed.data.returnRef.toLowerCase(), parsed.data.refundRef.toLowerCase()];
      const result = await input.orderRefunds.linkReturn({ returnRef, refundRef });
      if (!result.ok) return refused(result.code);
      const { value: { amountMinor, approvedMinor }, orderId } = result;
      const differs = approvedMinor !== null && approvedMinor !== amountMinor;
      await oms.addNote({ orderId, actorUserId: actor.commerceOperatorId, idempotencyKey: `return-refund-note:${returnRef}:${refundRef}`,
        note: `Refund ${refundRef} of ${amountMinor} minor units confirmed as the payment for return ${returnRef}`
          + (differs ? ` · approved ${approvedMinor} minor units` : ''),
        metadata: { visibility: 'internal', source: 'return_refund_link' } }).catch(() => undefined);
      return success(result.value, result.replayed);
    },

    'operator.returnIssueRefund': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.returnIssueRefundInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.issueReturnRefund) return refused('return_refund_settlement_rail_required');
      const inspection = await inspectReturn(pool, parsed.data.returnRef, true);
      if (!inspection?.approved) return refused('starter_return_refused');
      if (parsed.data.amountMinor !== undefined) return refused('return_refund_review_required');
      if (inspection.decision !== 'request_remaining' && !(inspection.checkReplay && input.supportsReturnRefundReplay))
        return refused('return_refund_review_required');
      const { row } = inspection;
      const res = await input.issueReturnRefund({ returnRef: String(row.id), reason: parsed.data.reason });
      if (!res.ok) return refused(res.code);
      if (inspection.checkReplay && !res.replayed) return refused('return_refund_review_required');
      return success({ returnRequestId: String(row.id), status: res.status, refundedAmountMinor: res.refundedAmountMinor },
        res.replayed);
    },

    'operator.commsHistory': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsHistoryInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.mail || input.capabilities?.communications === false) return refused('starter_outbox_read_only');
      return success(await mailHistory(pool, input.mail, context.config, parsed.data));
    },

    'operator.commsCopy': async (payload, context) => {
      const actor = await requireOp(context);
      if (!actor) return refused('operator_required');
      const parsed = operatorSchemas.commsCopyInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      if (!input.mail || input.capabilities?.communications === false) return refused('starter_outbox_read_only');
      const result = await sendCopy(pool, input.mail, context.config, parsed.data, actor, async () => await requireOp(context) === actor);
      return result ? success(result) : refused('starter_outbox_read_only');
    },

    'operator.commsPreview': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsPreviewInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return refused('starter_template_preview_unavailable');
    },

    'operator.commsOutboxList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsOutboxListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const res = await pool.query(
        `SELECT id, event_type, status, attempts, created_at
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
          lastError: null,
          createdAt: toIso(r.created_at),
        })),
      });
    },

    'operator.commsOutboxReplay': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.commsOutboxReplayInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      return refused('starter_outbox_read_only');
    },

    'operator.privacyListRequests': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      if (!operatorSchemas.privacyListRequestsInput.safeParse(payload).success) return refused('starter_input_invalid');
      const res = await pool.query(
        `SELECT r.id AS erasure_id, r.client_id AS subject_id, r.kind, r.occurred_at AS requested_at, NULL::timestamptz AS completed_at
           FROM public.customer_support_receipts() r
          WHERE r.kind IN ('export','erasure')
            AND NOT EXISTS (SELECT FROM public.customer_support_receipts() d WHERE d.entity_id=r.id AND d.client_id=r.client_id AND d.kind='declined')
            AND NOT EXISTS (SELECT FROM public.identity_privacy_erasures e WHERE e.client_id=r.client_id AND e.completed_at>=r.occurred_at)
          UNION ALL
          (SELECT erasure_id, COALESCE(client_id, principal_id), 'erasure', completed_at, completed_at
           FROM public.identity_privacy_erasures ORDER BY completed_at DESC LIMIT 50)
          ORDER BY completed_at NULLS FIRST, requested_at DESC`,
      );
      return success({
        requests: res.rows.map(r => ({
          requestId: String(r.erasure_id),
          kind: r.kind,
          subjectId: String(r.subject_id),
          status: r.completed_at ? 'completed' : 'pending',
          requestedAt: toIso(r.requested_at),
          completedAt: r.completed_at ? toIso(r.completed_at) : null,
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
      let returnReasonCodes: readonly string[];
      if (resolvePolicyAuthority(context.config) === 'database') {
        try {
          returnReasonCodes = (await readCommerceReturnReasonsPolicy(pool)).reasons;
        } catch {
          return refused('starter_return_unavailable');
        }
        if (!returnReasonCodes.length) return refused('starter_return_unavailable');
      } else {
        returnReasonCodes = context.config.returns.reasons.map(r => r.code);
      }
      return success({
        configurationId: context.config.id,
        marketCountry: context.config.market.country,
        currency: context.config.market.currency,
        locales: [...context.config.market.locales],
        holdReasons: context.config.orderControls.holdReasons.map(r => ({ code: r.code })),
        returnReasons: returnReasonCodes.map(code => ({ code })),
        defaultCadenceDays: context.config.offer.defaultCadenceDays,
      });
    },

    'operator.catalogStockList': async (payload, context) => {
      if (!(await requireOp(context))) return refused('operator_required');
      const parsed = operatorSchemas.catalogStockListInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const catalogue = await input.resolveCatalogue?.(context.config);
      if (catalogue && !catalogue.ok) return refused(catalogue.code);
      const products = catalogue?.value.products ?? context.config.offer.products;
      const sourceKey = `starter-demo:${context.config.id}`;
      // Keep checkout availability and the sync timestamp on the same stock revision.
      return withTx(async db => {
        await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
        const now = new Date();
        const waiting = await createPostgresStockWaitReads({
          graph: 'native', withReadSnapshot: work => work(db),
          authorizeOperator: async () => Boolean(context.actor.operatorRef), // requireOp checked membership above
          authorizeEvidence: async () => false, readOwnedAccount: async () => null,
        }).listAdmin({ state: 'waiting', page: parsed.data.page ?? 1, pageSize: 25 });
        const skus = [...new Set([...products.map(product => product.sku),
          ...waiting.cases.flatMap(row => row.deficits.map(line => line.sku)),
          ...(parsed.data.includeSku ? [parsed.data.includeSku] : [])])];
        const policy = await readRenewalStockProtectionPolicy(db);
        const stock = await createPostgresStockAvailability(db, { sourceKey, now: () => now.toISOString() }).readInstalled(skus);
        const sync = await db.query<{ sku: string; last_synced_at: Date; count_key: string; movement_id: string | null; moved_at: Date | null; sellable: number }>(
          `SELECT stock.sku, stock.last_synced_at, stock.idempotency_key AS count_key, stock.last_consumed_reservation_id AS movement_id,
                  moved.updated_at AS moved_at, LEAST(stock.for_sale_quantity, stock.sale_ceiling)::int AS sellable
             FROM public.fulfillment_stock_current stock
             LEFT JOIN public.fulfillment_inventory_reservations moved ON moved.id=stock.last_consumed_reservation_id
            WHERE stock.source_key=$1 AND stock.sku=ANY($2::text[])`,
          [sourceKey, skus]);
        const active = await db.query<{ sku: string; id: string }>(
          "SELECT sku, id FROM public.catalog_skus WHERE status='active' AND sku=ANY($1::text[])", [skus]);
        const variants = new Map(active.rows.map(row => [row.sku, row.id]));
        const counts = new Map(sync.rows.map(row => [row.sku, row]));
        return success({ waiting: {
          protectionDays: policy.renewalProtectionDays, page: waiting.page, pageSize: waiting.pageSize, totalCount: waiting.totalCount,
          cases: waiting.cases.map(row => ({
            id: row.id, subscriptionId: row.subscriptionId, clientId: row.clientId, cycleNumber: row.cycleNumber,
            lastCheckedAt: row.lastCheckedAt, reviewBlock: stockWaitTimeline(row).next === 'review_block',
            deficits: row.deficits.map(({ sku, required, reserved, missing }) => ({ sku, required, reserved, missing })),
          })),
        }, items: skus.map(sku => {
          const row = stock.get(sku);
          if (!row) throw new Error('operator_stock_unavailable');
          const count = counts.get(sku), synced = count?.last_synced_at;
          const allocation = { observed: row.providerForSale, held: row.activeHolds, renewalDemand: row.renewalDemand, sellable: count?.sellable ?? null };
          const variantId = variants.get(sku), known = { sku, ...(variantId && { variantId }), allocation,
            basis: { countKey: count?.count_key ?? null, movementId: count?.movement_id ?? null }, movedAt: count?.moved_at?.toISOString() ?? null };
          if (row.source === 'missing') return { ...known, source: null, availableQuantity: null,
            updatedAt: null, ageSeconds: null, stale: false };
          return { ...known, source: sourceKey, availableQuantity: row.availableForNewPurchases, stale: row.stale,
            updatedAt: synced?.toISOString() ?? null,
            ageSeconds: synced ? Math.max(0, Math.floor((now.getTime() - synced.getTime()) / 1000)) : null };
        }) });
      }).catch(() => refused('operator_stock_unavailable'));
    },

    'operator.stockCount': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      const parsed = operatorSchemas.stockCountInput.safeParse(payload);
      if (!parsed.success) return refused('starter_input_invalid');
      const authorityRefusal = stockCountAuthorityRefusal(stockCountAuthority);
      if (authorityRefusal) return authorityRefusal;
      const { sku, quantity, basis } = parsed.data, value = { sku, quantity };
      const requestKey = `operator-stock:${actorId}:${context.commandKey}`, sourceKey = `starter-demo:${context.config.id}`;
      const { providerRef, staleAfter } = context.config.purchase.stock;
      try {
        // One transaction holds the stock row from the check of the count's basis until the count is valid for sales.
        return await withTx(async db => {
          type Row = { count_key: string; movement_id: string | null; quantity: number };
          const read = async (): Promise<Row | undefined> => (await db.query<Row>(`SELECT idempotency_key AS count_key, last_consumed_reservation_id AS movement_id,
            for_sale_quantity::int AS quantity FROM public.fulfillment_stock_current WHERE source_key=$1 AND sku=$2 FOR UPDATE`, [sourceKey, sku])).rows[0];
          let row = await read();
          if (!row) {
            // No row to lock yet. Under this lock a second first count and the installer find the row that the first one wrote.
            await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`starter-stock:${sku}`]);
            row = await read();
          }
          // A repeat is the same count while that count still stands. It confirms nothing that moved later.
          if (row?.count_key === requestKey) return row.quantity === quantity ? success(value, true) : refused('operator_stock_count_superseded');
          const countedAt = new Date().toISOString();
          if (Date.parse(staleAfter) <= Date.parse(countedAt)) return refused('operator_stock_policy_expired');
          const port = createPostgresFulfillmentStockSyncPort(db, { sourceKey, readLocalInventoryStock: async () => [] });
          const inventoryClass = (await port.readSkuInventoryClasses([sku])).get(sku) ?? null;
          if (!inventoryClass) return refused('operator_stock_sku_unknown');
          const movementId = row?.movement_id ?? null;
          const { rows: [earlier] } = await db.query('SELECT 1 FROM public.fulfillment_stock_operations WHERE idempotency_key=$1', [requestKey]);
          if (earlier) return refused('operator_stock_count_superseded');
          // Without a basis nobody can tell whether the count includes the units that left.
          if (basis ? basis.countKey !== (row?.count_key ?? null) || basis.movementId !== movementId : movementId) return refused('operator_stock_count_outdated');
          await port.recordProviderStockCurrent({ requestKey, snapshot: { providerRef, collectedAt: countedAt, sourceRevision: null,
            revisionSource: 'collection', quantityKind: 'snapshot', skuRef: sku, totalQuantity: quantity, forSaleQuantity: quantity,
            reservedOrUnavailableQuantity: 0, syncRunId: `operator:${actorId}` }, inventoryClass, lastSyncedAt: countedAt, staleAfter });
          if (movementId && stockCountAuthority.kind === 'manual') {
            await db.query('SELECT public.inventory_confirm_stock_count($1,$2,$3,$4)', [sourceKey, sku, requestKey, movementId]);
          }
          return success(value);
        });
      } catch (error) {
        if (error instanceof FulfillmentStockReplayConflictError) return refused('operator_stock_count_superseded');
        throw error;
      }
    },

    'operator.systemDiagnostics': async (payload, context) => {
      const actorId = await requireOp(context);
      if (!actorId) return refused('operator_required');
      if (!operatorSchemas.systemDiagnosticsInput.safeParse(payload).success) return refused('starter_input_invalid');
      const result = await pool.query(
        `${renewalReview(input.sandboxRetriesOnly, retryMaxAgeHours(context.config.renewal))}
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
