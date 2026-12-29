import { z } from 'zod';
import type { PortalSubscription } from '../shared/renewal-config.ts';
import { createNativeRenewalCodec, isRenewalTaxQuoteExpired, readStarterRenewalEstimate } from '@openlup/platform/subscriptions';
import { renewalReview, saleReviewAvailable, reviewFor } from './renewal-review.ts';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { PgQueryExecutor } from '@openlup/platform/data';
import { editCutoff, createPostgresAccountReadSources, createPostgresCustomerOrderHistoryReadStore } from '@openlup/platform/account-support';
import { parseShippingTerms, resolveThresholdShipping, shippingTermsSchema } from '@openlup/platform/shipping';

/** Evaluate the retained shipping promise on the payable product amount. */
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

type NextCharge = NonNullable<PortalSubscription['nextCharge']>;
const minor = z.number().int().nonnegative();
const retained = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  items: z.array(z.object({ sku: z.string().min(1), quantity: minor.positive(), unitAmountMinor: minor })).min(1),
  facts: z.object({ shippingAmountMinor: minor, renewalTerms: z.object({
    version: z.literal('native.renewal-terms.v1'), pricingMode: z.enum(['gross_fixed', 'net_fixed']).optional(),
    shippingTerms: shippingTermsSchema.optional(), starterPack: z.object({}).optional(),
  }).optional() }),
});

function frozenCharge(row: Record<string, unknown>, clientId: string): NextCharge | null {
  // The claim freezes the amount before an order or payment exists. Never reprice it from today's template.
  try {
    const snapshot = createNativeRenewalCodec().decode(row.snapshot as Record<string, unknown>);
    if (snapshot.subscriptionId !== row.id || snapshot.clientId !== clientId || snapshot.scheduledAt !== row.charge_at) return null;
    const price = snapshot.pricingSnapshot;
    if (price.pricingMode === 'net_fixed') {
      if (price.taxAmountMinor === undefined || !price.taxCalculationExpiresAt) return null;
      if (!row.prepared && isRenewalTaxQuoteExpired(price.taxCalculationExpiresAt, new Date().toISOString())) return null;
    }
    return { source: row.prepared ? 'frozen_obligation' : 'frozen_claim',
      chargeAt: snapshot.scheduledAt, cadenceDays: snapshot.templateSnapshot.cadenceDays,
      items: snapshot.orderSnapshot.lines.map(({ sku, quantity }) => ({ sku, quantity })),
      amountMinor: price.totalAmountMinor, currency: price.currency, shippingMinor: price.shippingAmountMinor,
      itemAmountMinor: price.productSubtotalAmountMinor ?? price.totalAmountMinor, discountMinor: price.discountAmountMinor ?? 0,
      taxMinor: price.taxAmountMinor, amountBasis: 'inclusive', taxStatus: 'fixed' };
  } catch {
    return null;
  }
}

async function retainedCharge(executor: Executor, scope: { principalId: string; clientId: string }, row: Record<string, unknown>): Promise<NextCharge | null> {
  const parsed = retained.safeParse(row);
  if (!parsed.success) return null;
  const { currency, facts, items } = parsed.data;
  const terms = facts.renewalTerms;
  if (terms?.shippingTerms && terms.shippingTerms.currency !== currency) return null;
  const common = { source: 'retained_terms', chargeAt: row.charge_at as string | null,
    ...(terms?.pricingMode === 'net_fixed' ? { amountBasis: 'exclusive', taxStatus: 'pending' } as const
      : { amountBasis: 'inclusive', taxStatus: 'included' } as const) };
  if (terms?.starterPack) {
    if (row.status !== 'active' || !common.chargeAt) return null;
    // The pack owner applies the delivery discount before the shipping threshold and handles graduation.
    try {
      const estimate = await readStarterRenewalEstimate(executor, {
        ...scope, subscriptionId: String(row.id), renewalAt: common.chargeAt,
      });
      return estimate && estimate.currency === currency ? { ...common, ...estimate } : null;
    } catch (error) {
      // Only a completed catalogue lookup can establish that a graduation item is missing.
      if (error instanceof Error && !('code' in error) && error.message === 'subscription_starter_graduation_unknown_sku') return null;
      throw error;
    }
  }
  const itemAmountMinor = items.reduce((sum, item) => sum + item.quantity * item.unitAmountMinor, 0);
  if (!Number.isSafeInteger(itemAmountMinor) || (terms?.shippingTerms && itemAmountMinor > 2_147_483_647)) return null;
  const amountMinor = retainedTotal(facts, currency)(itemAmountMinor);
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) return null;
  return { ...common, currency, amountMinor, itemAmountMinor, discountMinor: 0, shippingMinor: amountMinor - itemAmountMinor,
    cadenceDays: Number(row.cadence_days), items: items.map(({ sku, quantity }) => ({ sku, quantity })) };
}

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
      const result = await executor.query(`SELECT s.id,s.cadence_days,s.status,terms.currency_code AS currency,
        op.id IS NOT NULL AS frozen,op.prepared,op.cycle_snapshot AS snapshot,
        CASE WHEN op.id IS NULL THEN public.subscription_renewal_purchase_terms(s.id) END AS facts,
        CASE WHEN op.id IS NULL THEN COALESCE(to_jsonb(terms)#>'{bundle_template,lines}',
          (SELECT jsonb_agg(jsonb_build_object('sku',l.sku,'quantity',l.quantity,'unitAmountMinor',l.unit_amount_minor)
            ORDER BY l.line_ordinal) FROM public.subscription_renewal_term_lines l WHERE l.subscription_id=s.id)) END AS items,
        to_char(COALESCE(op.scheduled_at,s.next_cycle_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS charge_at
        FROM public.subscriptions s JOIN public.clients c ON c.id=s.client_id
        LEFT JOIN public.subscription_renewal_terms terms ON terms.subscription_id=s.id
        LEFT JOIN LATERAL (
          SELECT operation.id,operation.scheduled_at,operation.cycle_snapshot,cycle.id IS NOT NULL AS prepared
          FROM public.subscription_renewal_operations operation
          LEFT JOIN public.subscription_cycles cycle ON cycle.renewal_operation_id=operation.id
          LEFT JOIN public.subscription_stock_wait_cases w ON w.renewal_operation_id=operation.id
          WHERE operation.subscription_id=s.id AND (
            (cycle.status='payment_pending' AND cycle.subscription_id=s.id AND EXISTS (
              SELECT FROM public.commerce_settlement_intents intent JOIN public.commerce_orders o ON o.id=intent.order_id
              WHERE intent.renewal_operation_id=operation.id AND o.subscription_cycle_id=cycle.id))
            OR (cycle.id IS NULL AND s.status='active' AND operation.scheduled_at=s.next_cycle_at
              AND (w.id IS NULL OR (w.state IN ('waiting','stock_secured') AND w.subscription_id=s.id AND w.client_id=s.client_id
                AND w.scheduled_at=operation.scheduled_at AND w.cycle_number=operation.cycle_number
                AND w.identity_key=operation.identity_key AND w.fingerprint=operation.operation_fingerprint
                AND w.cycle_snapshot=operation.cycle_snapshot AND w.cycle_id IS NULL AND w.order_id IS NULL AND w.fulfillment_id IS NULL))
              AND (operation.state IN ('claimed','reserved') OR (
                -- A reservation can expire before a wait exists. The lease delays recovery only.
                operation.state='refused' AND operation.terminal_reason IN ('inventory_unavailable','reservation_expired')
                AND operation.external_attempt_acknowledged_at IS NULL
                AND public.subscription_stock_wait_frozen(s.id,s.next_cycle_at)->>'operationId'=operation.id::text
                AND NOT EXISTS (SELECT FROM public.subscription_renewal_outcomes outcome
                  WHERE outcome.renewal_operation_id=operation.id AND (outcome.reason IS NULL
                    OR outcome.operation_fingerprint<>operation.operation_fingerprint
                    OR outcome.event_key NOT IN (operation.identity_key||':inventory',operation.identity_key||':reservation-expired')))))))
          ORDER BY prepared DESC,operation.created_at,operation.id LIMIT 1) op ON true
        WHERE s.id=ANY($1::uuid[]) AND c.id=$2::uuid AND c.principal_id=$3::uuid`,
      [rows.map(row => row.id), clientId, scope.principalId]);
      const charges = new Map<string, NextCharge>();
      for (const row of result.rows) {
        const charge = row.frozen ? frozenCharge(row, clientId) : await retainedCharge(executor, scope, row);
        if (charge) charges.set(String(row.id), charge);
      }
      return charges;
    } },
  });
}

/** A narrow owned projection, without synthesizing missing rich-account sections. */
export async function readAccountRenewal(executor: Executor, scope: { principalId: string; clientId: string; sandboxRetriesOnly?: boolean; retryMaxAgeHours?: number; usSaleRetry?: boolean }) {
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
    saleReviewAvailable(executor).then(installed => executor.query(
      `${renewalReview(scope.sandboxRetriesOnly, scope.retryMaxAgeHours, installed, scope.usSaleRetry)}
      SELECT DISTINCT ON (subscription_id) * FROM cases
       WHERE subscription_id=ANY($1::uuid[]) AND client_id=$2::uuid AND principal_id=$3::uuid
       ORDER BY subscription_id, (cycle_id IS NOT NULL) DESC, updated_at DESC, id`, [ids, clientId, scope.principalId])),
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
