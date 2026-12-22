import { readStarterRenewalEstimate } from '@openlup/platform/subscriptions';
import { renewalReview, reviewFor } from './renewal-review.ts';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { editCutoff, createPostgresAccountReadSources, createPostgresCustomerOrderHistoryReadStore } from '@openlup/platform/account-support';
import { parseShippingTerms, resolveThresholdShipping } from '@openlup/platform/shipping';

/** Bundles and independent checkout groups retain their own shipping promise. */
export function retainedTotal(value: unknown, currency: string) {
  const facts = value as { shippingAmountMinor: number; renewalTerms?: { shippingTerms?: unknown } };
  const terms = parseShippingTerms(facts.renewalTerms?.shippingTerms);
  if (terms && terms.currency !== currency) throw new Error('subscription_shipping_currency_mismatch');
  return (minor: number) => minor + (terms ? resolveThresholdShipping(terms, minor).grossMinor : facts.shippingAmountMinor);
}

interface Executor { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
export const careTransaction = (pool: pg.Pool, begin = 'BEGIN ISOLATION LEVEL READ COMMITTED') => async <T>(work: (db: PgQueryExecutor) => Promise<T>) => {
  const db = await pool.connect();
  try { await db.query(begin); const value = await work(db); await db.query('COMMIT'); return value; }
  catch (error) { await db.query('ROLLBACK'); throw error; }
  finally { db.release(); }
};

// Bind the reviewed schedule to its owner, terms and destination. Use the same
// JSON timestamps as the account projection, including PostgreSQL microseconds.
function careRevision(row: Record<string, unknown>, pause: unknown) {
  return createHash('sha256').update(JSON.stringify([row.id, row.client_id, row.status, row.updated_at,
    row.next_cycle_at, row.cadence_days, row.edit_window_hours, row.template_version, row.shipping_saved_address_id, pause])).digest('hex');
}
function careCutoff(row: Record<string, unknown>) {
  return editCutoff(typeof row.next_cycle_at === 'string' ? row.next_cycle_at : null,
    typeof row.edit_window_hours === 'number' ? row.edit_window_hours : null);
}
export class CareRefusal extends Error {}

/** Check inside the writer transaction. The native owner decides receipt replay
 * and payload conflicts even when a successful change made the old view stale. */
export async function checkCareRevision(db: Executor, review: {
  actorId: string; clientId: string; subscriptionId: string; revision: string; key: string;
  matchesSuggestion?: (() => Promise<boolean>) | undefined;
  checkCutoff: boolean; clock?: () => string; saved?: { id: string; updatedAt: string | undefined; requiresRegion: boolean };
}) {
  const { actorId, clientId, subscriptionId, key, saved } = review;
  // Same lock order as subscription_command_apply and subscription_change_shipping_destination.
  if (!saved) await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text||':'||$2::text,0))", [actorId, key]);
  const { rows: [owned] } = await db.query(`SELECT to_jsonb(s) AS agreement FROM public.subscriptions s
    JOIN public.clients c ON c.id=s.client_id WHERE s.id=$1 AND c.id=$2 AND c.principal_id=$3 FOR UPDATE OF s`,
  [subscriptionId, clientId, actorId]);
  if (!owned) throw new CareRefusal('starter_subscription_not_found');
  const prior = saved
    ? await db.query('SELECT 1 FROM public.subscription_events WHERE subscription_id=$1 AND idempotency_key=$2', [subscriptionId, key])
    : await db.query('SELECT 1 FROM public.subscription_command_receipts WHERE actor_id=$1 AND idempotency_key=$2', [actorId, key]);
  if (prior.rows.length) return;
  const row = owned.agreement as Record<string, unknown>;
  // A date-only pause extension locks the agreement without advancing updated_at.
  const pause = row.status === 'paused' ? (await accountSources(db, { principalId: actorId, clientId })
    .readPauseWindows([String(row.id)])).get(String(row.id)) : undefined;
  if (careRevision(row, pause) !== review.revision) throw new CareRefusal('starter_subscription_stale');
  if (review.checkCutoff && row.status === 'active') {
    const cutoff = careCutoff(row);
    if (!cutoff || Date.parse(cutoff) <= (review.clock ? Date.parse(review.clock()) : Date.now())) {
      throw new CareRefusal('subscription_edit_window_closed');
    }
  }
  if (review.matchesSuggestion && !await review.matchesSuggestion()) throw new CareRefusal('starter_subscription_stale');
  if (saved) {
    // A book entry carries no subdivision. The full address form collects it.
    if (saved.requiresRegion) throw new CareRefusal('starter_address_region_required');
    const verifyAddress = async () => {
      const selected = await db.query(`SELECT 1 FROM jsonb_array_elements(public.customer_saved_addresses_read($1,$2)) a
        WHERE a->>'id'=$3 AND (a->>'updated_at')::timestamptz=$4::timestamptz`, [actorId, clientId, saved.id, saved.updatedAt]);
      if (!selected.rows.length) throw new CareRefusal('starter_subscription_stale');
    };
    await verifyAddress();
    return verifyAddress;
  }
}

const unavailable = async (): Promise<never> => { throw new Error('starter_account_section_unavailable'); };

function accountSources(executor: Executor, scope: { principalId: string; clientId: string }) {
  const { clientId } = scope;
  return createPostgresAccountReadSources(executor, { ...scope, clientId,
    now: () => new Date().toISOString(),
    orders: createPostgresCustomerOrderHistoryReadStore(executor, { ...scope, clientId, readInvoiceSummaries: unavailable }),
    orderProjection: { automaticHoldSource: 'unavailable', automaticReleaseSource: 'unavailable',
      orderReference: () => { throw new Error('starter_account_section_unavailable'); },
      fulfillmentEvidence: () => { throw new Error('starter_account_section_unavailable'); },
      presentation: { display: () => { throw new Error('starter_account_section_unavailable'); } } },
    additional: { readExtension: unavailable, async readNextCharges(rows) {
      const result = await executor.query(`SELECT s.id,s.cadence_days,
        op.id IS NULL AND s.status='active' AND s.next_cycle_at IS NOT NULL AND
          public.subscription_renewal_purchase_terms(s.id)#>'{renewalTerms,starterPack}' IS NOT NULL AS starter,
        COALESCE(op.cycle_snapshot->'lines',to_jsonb(terms)#>'{bundle_template,lines}',
          (SELECT jsonb_agg(jsonb_build_object('sku',l.sku,'quantity',l.quantity) ORDER BY l.line_ordinal)
            FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id)) AS items,
        CASE WHEN op.id IS NULL THEN 'retained_terms' ELSE 'frozen_obligation' END AS source,
        COALESCE(op.cycle_snapshot->'pricingSnapshot'->>'totalAmountMinor',
          (SELECT sum((l->>'quantity')::bigint*(l->>'unitAmountMinor')::bigint)::text
            FROM jsonb_array_elements(to_jsonb(terms)#>'{bundle_template,lines}') l),
          (SELECT sum(line.quantity::bigint*line.unit_amount_minor)::text FROM public.subscription_renewal_term_lines line
            WHERE line.subscription_id=s.id)) AS amount,
        CASE WHEN op.id IS NULL AND (jsonb_typeof(to_jsonb(terms)->'bundle_template')='object'
          OR EXISTS(SELECT FROM public.subscription_purchase_group_links(NULL,s.id) WHERE status='active'))
          THEN public.subscription_renewal_purchase_terms(s.id) END AS facts,
        COALESCE(op.cycle_snapshot->'pricingSnapshot'->>'currency',terms.currency_code) AS currency,
        to_char(COALESCE(op.scheduled_at,s.next_cycle_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS charge_at
        FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
        JOIN public.subscription_renewal_terms terms ON terms.subscription_id=s.id
        LEFT JOIN LATERAL (SELECT operation.* FROM public.subscription_renewal_operations operation
          JOIN public.commerce_settlement_intents intent ON intent.renewal_operation_id=operation.id
          JOIN public.commerce_orders o ON o.id=intent.order_id
          JOIN public.subscription_cycles cycle ON cycle.id=o.subscription_cycle_id
          WHERE operation.subscription_id=s.id AND cycle.status='payment_pending'
          ORDER BY operation.created_at,operation.id LIMIT 1) op ON true
        WHERE s.id=ANY($1::uuid[]) AND c.id=$2::uuid AND c.principal_id=$3::uuid`,
      [rows.map(row => row.id), clientId, scope.principalId]);
      const estimates = new Map<string, Awaited<ReturnType<typeof readStarterRenewalEstimate>>>();
      for (const row of result.rows) {
        if (!row.starter) continue;
        estimates.set(String(row.id), await readStarterRenewalEstimate(executor, {
          ...scope, subscriptionId: String(row.id), renewalAt: String(row.charge_at),
        }));
      }
      return new Map(result.rows.filter(row => !row.starter || estimates.get(String(row.id))).map(row => {
        const amountMinor = row.facts ? retainedTotal(row.facts, String(row.currency))(Number(row.amount)) : Number(row.amount);
        if (row.amount == null || !Number.isSafeInteger(amountMinor) || amountMinor < 0
          || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)) throw new Error('starter_account_charge_unavailable');
        const items = Array.isArray(row.items) ? row.items.map(({ sku, quantity }) => ({ sku, quantity })) : [];
        return [String(row.id), { items, cadenceDays: row.cadence_days, source: row.source, amountMinor, currency: row.currency, chargeAt: row.charge_at, ...estimates.get(String(row.id)) }];
      }));
    } },
  });
}

/** A narrow owned projection, without synthesizing missing rich-account sections. */
export async function readAccountRenewal(executor: Executor, scope: { principalId: string; clientId: string; sandboxRetriesOnly?: boolean }) {
  // SQL UUID equality admits equivalent spellings; canonical database identity is
  // passed to the existing source, whose client entrance compares string identity.
  const client = (await executor.query(`SELECT id FROM public.clients
    WHERE id=$1::uuid AND principal_id=$2::uuid`, [scope.clientId, scope.principalId])).rows[0];
  if (!client) throw new Error('starter_account_owner_required');
  const clientId = String(client.id);
  const sources = accountSources(executor, { ...scope, clientId });
  const rows = await sources.readSubscriptionRows(clientId, 50);
  const ids = rows.map(row => String(row.id));
  const nextCycles = new Map(rows.map(row => [String(row.id), typeof row.next_cycle_at === 'string' ? row.next_cycle_at : null]));
  const [actions, payments, alignments, charges, addressEvents, blockers, pauses, winback, reviews] = await Promise.all([
    sources.readActionStates(ids), sources.readPaymentEvidence(ids), sources.readDeliveryAlignments(nextCycles),
    sources.readNextCharges(rows), executor.query(`SELECT DISTINCT ON(e.subscription_id) e.subscription_id,e.payload
      FROM public.subscription_events e JOIN public.subscriptions s ON s.id=e.subscription_id
      JOIN public.clients c ON c.id=s.client_id
      WHERE s.id=ANY($1::uuid[]) AND c.id=$2::uuid AND c.principal_id=$3::uuid
        AND e.event_type='subscription.customer_self_service.change_shipping_address'
      ORDER BY e.subscription_id,e.occurred_at DESC,e.id DESC`, [ids, clientId, scope.principalId]),
    sources.readSubscriptionBlockers(ids, nextCycles), sources.readPauseWindows(ids),
    executor.query(`SELECT DISTINCT ON(i.subscription_id) i.subscription_id,i.status,i.refusal,i.delivery_reference
      FROM public.subscriber_retention_intents i JOIN public.subscriptions s ON s.id=i.subscription_id
      JOIN public.clients c ON c.id=s.client_id WHERE s.id=ANY($1::uuid[]) AND c.id=$2::uuid
        AND c.principal_id=$3::uuid AND i.kind='winback' ORDER BY i.subscription_id,i.created_at DESC,i.id DESC`,
    [ids, clientId, scope.principalId]),
    executor.query(`${renewalReview(scope.sandboxRetriesOnly)}
      SELECT DISTINCT ON (subscription_id) * FROM cases
       WHERE subscription_id=ANY($1::uuid[]) AND client_id=$2::uuid AND principal_id=$3::uuid
       ORDER BY subscription_id, (cycle_id IS NOT NULL) DESC, updated_at DESC, id`, [ids, clientId, scope.principalId]),
  ]);
  const bySubscription = new Map(reviews.rows.map(item => [String(item.subscription_id), reviewFor(item)]));
  return { subscriptions: rows.map(row => {
    const review = bySubscription.get(String(row.id));
    const action = actions.get(String(row.id)) ?? null;
    return {
      subscriptionId: row.id, status: row.status, ...(review ? { review } : {}),
      careRevision: careRevision(row, row.status === 'paused' ? pauses.get(String(row.id)) : undefined), cadenceDays: row.cadence_days,
      shippingSavedAddressId: row.shipping_saved_address_id ?? null,
      nextCycleAt: nextCycles.get(String(row.id)) ?? null, editCutoffAt: careCutoff(row),
      blocker: blockers.get(String(row.id)) ?? null, pause: pauses.get(String(row.id)) ?? null,
      winback: winback.rows.find(intent => intent.subscription_id === row.id) ?? null,
      chargeAt: charges.get(String(row.id))?.chargeAt ?? null, nextCharge: charges.get(String(row.id)) ?? null,
      promisedArrival: { available: false as const },
      action: action && review ? { ...action, nextRetryAt: review.nextRetryAt,
        recoveryEligible: action.recoveryEligible && !review.netFixed && review.issue !== 'unresolved' } : action,
      payment: payments.get(String(row.id)) ?? null, deliveryAlignment: alignments.get(String(row.id)) ?? null,
      effectiveAddress: addressEvents.rows.find(event => event.subscription_id === row.id)?.payload ?? null,
    };
  }) };
}
