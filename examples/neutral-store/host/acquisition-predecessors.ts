import type { CreateExclusiveQuoteResponse, NativeAcquisitionCheckoutPool, NativeCheckoutDraftRequest, NativeCheckoutDraftResponse, NativeCheckoutExclusiveDraftRequest, NativeCheckoutExclusiveDraftResponse, NativeCheckoutQuery } from '@openlup/platform/commerce/server/native-checkout';
import * as promotions from '@openlup/platform/promotions';
import * as checkout from '@openlup/platform/commerce/server/native-checkout';
import type { Pool } from 'pg';
import { createPostgresTransactionRunner } from '@openlup/platform/data';
import { createPostgresPaymentMethodStore, createPostgresSandboxPaymentSimulator } from '@openlup/platform/payments';
import { AcquisitionTermsError, ACQUISITION_TERMS_CAPABILITY } from '@openlup/platform/pricing';
import { demoAcquisitionPromotion } from '../shared/quote-config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { starterDiagnostic } from '../shared/refusals.ts';
import { referenceCardProvider, matchesMixedConfiguration, mixedPaymentScope } from './us-exclusive-tax.ts';
import { isInitialCheckoutOrder } from './recurring-fence.ts';
import type { AcquisitionFinancialPolicy, CommerceQuoteDiscount, CreateQuoteResponse } from '@openlup/platform/pricing';
import type { PromotionRow } from '@openlup/core/promo';
import { activateNativePurchaseGroups, activateNativePurchaseWithRenewal, createPostgresNativeCheckoutSubscriptionPort, type GovernedPricingMode, type NativeRenewalPurchaseFacts, type SubscriptionQueryExecutor } from '@openlup/platform/subscriptions';
import type { RenewalRetainedTerms } from '@openlup/platform/subscriptions/contracts';
import { parseShippingTerms, resolveThresholdShipping, type ShippingTerms } from '@openlup/platform/shipping';
import { canonicalCatalogDraftJson } from '@openlup/platform/catalog';
import { orderPurchaseLines } from '@openlup/platform/account-support';
import { isRecord, isStoredPurchaseSelection, type PurchaseSelection } from '../shared/offer.ts';
import { MAX_DISCLOSURE_BYTES, ROSCA_DISCLOSURE_VERSION_PREFIX, utf8ByteLength } from '../shared/rosca-disclosure.ts';

type AcceptedQuoteSnapshot = CreateQuoteResponse | CreateExclusiveQuoteResponse;

// Bind store ownership to original checkout evidence, including legacy reservations.
export function starterOrder(source: string) {
  return `o.metadata#>>'{quoteSnapshot,quote,context,starterRequest}' IS NOT NULL
      AND (o.metadata#>>'{catalogAdmissionSubmit,ownerNamespace}'=${source} OR
        (NOT o.metadata ? 'catalogAdmissionSubmit' AND EXISTS (SELECT 1 FROM public.fulfillment_inventory_reservations f
          WHERE f.purchase_order_id=o.id AND f.source_key=${source})))`;
}

// A settled first payment can activate a subscription before renewal terms attach.
// Grouped purchases retain their own per-cadence decisions and refund holds.
export function singleActivationPending(store: '$1' | '$2' | '$4') {
  return `(o.status IN ('paid','fulfillment_pending','fulfilled')
    AND ${starterOrder("('starter-demo:' || " + store + "::text)")}
    AND EXISTS (SELECT FROM public.subscription_activations a
      JOIN public.commerce_settlement_intents i ON i.order_id=a.order_id AND i.status='settled'
      LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=a.subscription_id
      WHERE a.order_id=o.id AND a.client_id=o.client_id AND a.state IN ('provisional','active')
        AND t.subscription_id IS NULL)
    AND NOT EXISTS (SELECT FROM public.subscription_purchase_group_links(o.id,NULL)))`;
}

// This snapshot describes requests and renewal exceptions. It grants no authority to retry or refund.
export async function orderEvidence(db: Pool, config: StoreConfig, orderRef: string) {
  const { rows } = await db.query(`WITH target AS (
    SELECT o.id,o.client_id,o.currency_code FROM public.commerce_orders o WHERE o.id=$1
      AND ${starterOrder('$2')}
    ), linked AS (
      SELECT a.subscription_id FROM target t JOIN public.subscription_activations a ON a.order_id=t.id AND a.client_id=t.client_id
      UNION SELECT g.subscription_id FROM target t CROSS JOIN LATERAL public.subscription_purchase_group_links(t.id,NULL) g
    )
    SELECT t.id AS "orderRef", t.currency_code AS currency,
      ARRAY(SELECT jsonb_build_object('orderItemId',i.id,'lineOrdinal',i.line_ordinal,'orderedQuantity',i.quantity)
        FROM public.commerce_order_items i WHERE i.order_id=t.id ORDER BY i.line_ordinal LIMIT 101) AS items,
      ARRAY(SELECT jsonb_build_object('requestRef',r.id,'decision',r.status,'refundMode',r.refund_mode,
        'decisionAmountMinor',CASE WHEN r.status='approved' AND r.refund_mode='partial' THEN r.refund_amount_minor::text END)
        FROM public.commerce_return_requests r WHERE r.order_id=t.id ORDER BY r.requested_at,r.id LIMIT 101) AS requests,
      ARRAY(SELECT jsonb_build_object('operationRef',op.id,'state',op.state,'nextAction',
        CASE WHEN op.state='refused' THEN 'merchant_review' ELSE 'reconcile_original_attempt' END)
        FROM linked JOIN public.subscription_renewal_operations op USING(subscription_id)
        WHERE op.cycle_snapshot#>>'{pricingSnapshot,pricingMode}'='net_fixed' AND op.state IN ('refused','attempt_prepared')
        ORDER BY op.scheduled_at,op.id LIMIT 101) AS exceptions
    FROM target t`, [orderRef, 'starter-demo:' + config.id]);
  const result = rows[0];
  if (!result) return null;
  return { schemaVersion: 1, orderRef: result.orderRef, nextAction: 'manual_review',
    currency: result.currency, orderItems: result.items.slice(0, 100),
    returnLines: 'unknown', returnRequests: result.requests.slice(0, 100), netFixedExceptions: result.exceptions.slice(0, 100),
    truncated: result.items.length > 100 || result.requests.length > 100 || result.exceptions.length > 100,
    receipt: 'unknown', inventory: 'unknown', payment: 'unknown', communication: 'unknown' };
}

// Read only the accepted document. Resuming an order must not consult today's offer.
function acceptedPurchaseSelection(snapshot: AcceptedQuoteSnapshot): PurchaseSelection | undefined {
  const { quote } = snapshot;
  const context = quote.context as { purchaseSelection?: unknown; mode?: string; cadenceDays?: number | null } | undefined;
  if (!context || !Object.hasOwn(context, 'purchaseSelection')) return;
  const selection = context.purchaseSelection;
  if (!isStoredPurchaseSelection(selection)
    || context.mode !== (selection.subscription ? 'subscription' : 'one_time')
    || (context.cadenceDays ?? null) !== (selection.subscription?.cadenceDays ?? null)
    || selection.lines.length !== quote.lines.length
    || selection.lines.some((item, index) => item.sku !== quote.lines[index]?.sku || item.quantity !== quote.lines[index]?.quantity)) {
    throw new Error('starter_quote_refresh_required');
  }
  return selection;
}

export function isAcceptedSubscriptionPurchase(snapshot: AcceptedQuoteSnapshot): boolean {
  const selection = acceptedPurchaseSelection(snapshot);
  return selection ? Boolean(selection.subscription) : snapshot.quote.context?.mode === 'subscription';
}

function renewalLines(snapshot: AcceptedQuoteSnapshot, selection = acceptedPurchaseSelection(snapshot)) {
  return snapshot.quote.lines.flatMap((line, index) => {
    if (selection?.lines[index]?.mode === 'one_time') return [];
    return [{ lineOrdinal: index + 1, sku: line.sku, quantity: line.quantity, unitAmountMinor: line.unitPriceGross.amountMinor }];
  });
}

export interface StoredTermsDisclosure {
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly pricingMode: GovernedPricingMode;
  readonly acceptedAt: string;
}

export interface SubscriptionTermsAcceptanceRecord {
  readonly id: string;
  readonly clientId: string;
  readonly orderId: string | null;
  readonly subscriptionId: string | null;
  readonly disclosureVersion: string;
  readonly renderedDisclosure: string;
  readonly pricingMode: GovernedPricingMode;
  readonly acceptedAt: string;
  readonly createdAt: string;
  readonly replayed?: boolean;
}

export async function recordSubscriptionTermsAcceptance(
  db: NativeCheckoutQuery,
  input: {
    clientId: string;
    orderId: string | null;
    subscriptionId: string | null;
    disclosureVersion: string;
    renderedDisclosure: string;
    pricingMode: GovernedPricingMode;
    acceptedAt: string;
  },
): Promise<SubscriptionTermsAcceptanceRecord> {
  const { rows } = await db.query(
    `SELECT public.subscription_terms_acceptance_record(
       $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::text, $7::timestamptz
     ) AS row`,
    [
      input.clientId,
      input.orderId,
      input.subscriptionId,
      input.disclosureVersion,
      input.renderedDisclosure,
      input.pricingMode,
      input.acceptedAt,
    ],
  );
  return rows[0]?.row as SubscriptionTermsAcceptanceRecord;
}

export async function listSubscriptionTermsAcceptances(
  db: NativeCheckoutQuery,
  input: {
    clientId: string;
    orderId?: string | null;
    subscriptionId?: string | null;
  },
): Promise<SubscriptionTermsAcceptanceRecord[]> {
  const { rows } = await db.query(
    `SELECT public.subscription_terms_acceptance_list($1::uuid, $2::uuid, $3::uuid) AS rows`,
    [input.clientId, input.orderId ?? null, input.subscriptionId ?? null],
  );
  const value = rows[0]?.rows;
  return Array.isArray(value) ? (value as SubscriptionTermsAcceptanceRecord[]) : [];
}

function readStoredTermsDisclosure(raw: unknown): StoredTermsDisclosure | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.disclosureVersion !== 'string' || !record.disclosureVersion.trim()
    || typeof record.renderedDisclosure !== 'string' || !record.renderedDisclosure.trim()
    || (record.pricingMode !== 'net_fixed' && record.pricingMode !== 'gross_fixed')
    || typeof record.acceptedAt !== 'string' || !Number.isFinite(Date.parse(record.acceptedAt))) return null;
  return { disclosureVersion: record.disclosureVersion, renderedDisclosure: record.renderedDisclosure,
    pricingMode: record.pricingMode, acceptedAt: record.acceptedAt };
}

function disclosureIssue(disclosure: StoredTermsDisclosure | null, pricingMode: GovernedPricingMode,
  versioned: boolean, schedule: unknown, legal: unknown, hasEvidence: boolean) {
  // Gross-fixed purchases made before the schedule contract did not require a notice.
  if (!disclosure) return pricingMode === 'net_fixed' || versioned || hasEvidence ? 'subscription_disclosure_required' : null;
  if (disclosure.pricingMode !== pricingMode) return 'subscription_disclosure_mismatch';
  if (!versioned) return null;
  if (typeof schedule !== 'string' || !schedule.trim() || typeof legal !== 'string' || !legal.trim()
    || disclosure.disclosureVersion !== `${ROSCA_DISCLOSURE_VERSION_PREFIX}:${schedule}:${legal}`.slice(0, 128)) {
    return 'subscription_disclosure_mismatch';
  }
  return null;
}

// The accepted quote and its order draft share the same physical lines and context.
export function purchaseReceipt(quote: unknown) {
  if (!isRecord(quote) || !isRecord(quote.context) || !isStoredPurchaseSelection(quote.context.purchaseSelection)) return {};
  return { purchaseLines: orderPurchaseLines({ quoteSnapshot: { quote } }) };
}

/** Before payment, only the accepted draft can attest to the original review. */
export function hasOriginalCardReview(snapshot: AcceptedQuoteSnapshot): boolean {
  const quote = snapshot?.quote;
  const context = quote?.context as Record<string, unknown> | undefined;
  if (context?.mode === 'one_time') return true;
  if (context?.mode !== 'subscription') return false;
  const disclosure = readStoredTermsDisclosure(context.termsDisclosure);
  return !!disclosure && utf8ByteLength(disclosure.renderedDisclosure) <= MAX_DISCLOSURE_BYTES
    && !disclosureIssue(disclosure, quote.taxIncluded === false ? 'net_fixed' : 'gross_fixed', true,
      context.renewalScheduleRevision, context.renewalLegalRevision, true);
}

// The caller has already authorized the paid order. Keep the token response
// minimal and never return quote metadata, customer details or payment data.
export async function paidOrderState(db: NativeCheckoutQuery, orderRef: string, projection: 'receipt' | 'order' | 'oms' = 'receipt', storeId?: string) {
  const operatorDetail = projection !== 'receipt';
  const full = projection === 'oms';
  const pending = storeId ? singleActivationPending('$2') + ' AS single_pending' : `(
      SELECT a.id FROM public.subscription_activations a
      LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=a.subscription_id
      WHERE a.order_id=o.id AND a.state IN ('provisional','active') AND t.subscription_id IS NULL
    ) AS id, EXISTS (SELECT 1 FROM public.subscription_purchase_group_links(o.id,NULL) g WHERE g.order_id=o.id
        AND g.status IN ('pending','refund_required')) AS group_pending`;
  const { rows: [order] } = await db.query(`SELECT ${pending}, o.metadata#>'{quoteSnapshot,quote}' AS quote
      ${operatorDetail ? ', public.payment_order_refunds(o.id) AS refunds' : ''}
      ${full ? ', public.payment_order_refund_balance(o.id) AS balance' : ''}
    FROM public.commerce_orders o WHERE o.id=$1::uuid`, storeId ? [orderRef, storeId] : [orderRef]);
  const quote = order?.quote;
  const allocations = full && isRecord(quote) && isRecord(quote.context) && quote.context.bundleAllocations;
  const { purchaseLines } = purchaseReceipt(quote);
  const bundleComponents = purchaseLines && Array.isArray(allocations) ? allocations.flatMap(part =>
    isRecord(part) && purchaseLines.some(line => line.lineKey === part.lineKey)
      ? [{ lineKey: part.lineKey, bundleLineKey: part.bundleLineKey, bundleIndex: part.bundleIndex, bundleCode: part.bundleCode }]
      : []) : [];
  return {
    ...(order?.single_pending || order?.id || order?.group_pending ? { activationPending: true as const } : {}),
    ...(full && order?.balance ? { refundBalance: order.balance } : {}),
    ...(operatorDetail && Array.isArray(order?.refunds) ? { refunds: order.refunds } : {}),
    ...(purchaseLines ? { purchaseLines } : {}),
    ...(bundleComponents.length ? { bundleComponents } : {}),
  };
}

// Both operator reads describe the same accepted purchase. No token, quote or provider payload crosses this boundary.
export async function operatorPurchaseFacts(
  db: NativeCheckoutQuery, order: { orderId: string; status: string }, projection: 'order' | 'oms' = 'oms', storeId?: string,
) {
  if (!['paid', 'fulfillment_pending', 'fulfilled', 'refunded'].includes(order.status)) return {};
  const { purchaseLines, bundleComponents, refunds, refundBalance, activationPending } =
    await paidOrderState(db, order.orderId, projection, storeId);
  return {
    ...(purchaseLines ? { purchaseLines } : {}),
    ...(bundleComponents ? { bundleComponents } : {}),
    ...(refunds ? { refunds } : {}),
    ...(refundBalance ? { refundBalance } : {}),
    ...(activationPending ? { activationPending } : {}),
  };
}

type GapRow = {
  orderRef: string;
  ageSeconds: number | null;
  operation: 'activation' | 'renewal_attachment' | 'purchase_group';
  nextAction: 'repair-activation' | 'escalate';
  groups: { cadenceDays: number; status: 'pending' | 'refund_required' }[] | null;
  position: string;
  sandbox: boolean;
};

// Local runtime operators only. Mirror paidOrderState, including a partially
// attached renewal after activation. Never return customer or payment details.
export async function listPaidActivationGaps(db: Pool, config: StoreConfig, cursor?: string) {
  const page = await paidActivationGaps(db, config, cursor);
  return { ...page, gaps: page.gaps.map(({ sandbox: _sandbox, ...gap }) => gap) };
}

/** The current configuration may finish order `o` paid by intent `i`. Another store or payment account may not. */
export const repairableHere = (scope: string) => `(i.channel_key='sandbox'
        OR NOT coalesce(o.metadata#>'{quoteSnapshot,quote,context}' ? 'purchaseSelection',false) OR (i.channel_key='card_gateway'
        AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card')
        OR (i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
          AND i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'
          AND o.metadata#>'{quoteSnapshot,quote,context,paymentScope}'=${scope}::jsonb))`;

export async function paidActivationGaps(db: Pool, config: StoreConfig, cursor?: string) {
  // A position never grants authority. Reapply the namespace on every live page.
  const prefix = 'v1:' + config.id + ':';
  const position = cursor?.startsWith(prefix) && cursor.length <= 256
    ? /^(-?[0-9]{1,14}(?:[.][0-9]{1,6})?|-?Infinity):([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u.exec(cursor.slice(prefix.length))
    : null;
  if (cursor !== undefined && !position) throw starterDiagnostic('starter_activation_repair_refused');
  const { rows } = await db.query<GapRow>(`SELECT o.id AS "orderRef", i.channel_key='sandbox' AS sandbox,
      coalesce(extract(epoch FROM i.settled_at),'Infinity'::numeric)::text AS position, pending.groups,
      CASE WHEN i.settled_at IS NOT NULL THEN greatest(0, floor(extract(epoch FROM statement_timestamp()-i.settled_at)))::int END AS "ageSeconds",
      CASE WHEN a.state='provisional' THEN 'activation'
           WHEN t.subscription_id IS NULL THEN 'renewal_attachment' ELSE 'purchase_group' END AS operation,
      CASE WHEN (pending.groups IS NULL OR (a.state='provisional' AND i.channel_key<>'sandbox')) AND ${repairableHere('$4')}
        THEN 'repair-activation' ELSE 'escalate' END AS "nextAction"
    FROM public.commerce_orders o
    JOIN public.subscription_activations a ON a.order_id=o.id AND a.client_id=o.client_id
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id AND i.status='settled'
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=a.subscription_id
    CROSS JOIN LATERAL (SELECT jsonb_agg(jsonb_build_object('cadenceDays',g.cadence_days,'status',g.status)
      ORDER BY g.cadence_days) AS groups FROM public.subscription_purchase_group_links(o.id,NULL) g
      WHERE g.order_id=o.id AND g.status IN ('pending','refund_required')) pending
    WHERE o.status IN ('paid','fulfillment_pending','fulfilled') AND a.state IN ('provisional','active')
      AND (t.subscription_id IS NULL OR pending.groups IS NOT NULL)
      AND ($2::numeric IS NULL OR (coalesce(extract(epoch FROM i.settled_at),'Infinity'::numeric),o.id) > ($2::numeric,$3::uuid))
      AND ${starterOrder('$1')}
    ORDER BY coalesce(extract(epoch FROM i.settled_at),'Infinity'::numeric),o.id LIMIT 101`,
  [`starter-demo:${config.id}`, position?.[1] ?? null, position?.[2] ?? null, mixedPaymentScope(config) ?? null]);
  const last = rows.length > 100 ? rows[99] : undefined;
  const gaps = rows.slice(0, 100).map(({ orderRef, ageSeconds, operation, nextAction, groups, sandbox }) =>
    ({ orderRef, ageSeconds, operation, nextAction, sandbox, ...(groups ? { groups } : {}) }));
  return { gaps, truncated: !!last, nextCursor: last ? prefix + last.position + ':' + last.orderRef : null };
}

// Signed reversals can precede application. A provider refund can also precede
// allocation to positions. Never infer either from the original capture alone.
export async function groupPaymentReconciled(db: SubscriptionQueryExecutor, orderId: string, intentId: string) {
  const { rows } = await db.query(`SELECT
      history->'historyComplete'='true'::jsonb
      AND history#>>'{snapshot,intentStatus}' = CASE WHEN refund IS NULL THEN 'succeeded' ELSE 'partially_refunded' END
      AND coalesce((refund->>'refundCents')::bigint,0) = (
        SELECT coalesce(sum((r->>'amountMinor')::bigint),0)
        FROM jsonb_array_elements(public.payment_order_refunds($1)) r WHERE r->>'status'='settled')
      AND NOT EXISTS (
        SELECT FROM jsonb_array_elements(history->'attempts') attempt,
          jsonb_array_elements(attempt->'evidence') e
        WHERE e#>>'{openlupEvidence,outcome}'='disputed'
          OR (e#>>'{openlupEvidence,outcome}'='refunded'
            AND (refund->'providerEventIds' ? (e#>>'{openlupEvidence,providerEventId}')) IS NOT TRUE)
      ) AS reconciled
    FROM public.commerce_checkout_payment_guidance_snapshot($1,$2,NULL) history,
      public.payment_refund_readback($2) refund`, [orderId, intentId]);
  return rows[0]?.reconciled === true;
}

/** The first renewal is due one cadence after payment. An activation can finish days later. Keep the paid date
 * while the buyer still has the whole change window before it. Otherwise give one full cadence from now, so the
 * buyer is never charged early or without that window. A window as long as the cadence can never fit, so there a
 * start within an hour of the payment keeps the paid date.
 * Run it in the transaction that publishes the renewal terms, so no charge can see the old date and a
 * finished start never moves again.
 * A date that an interrupted repair or the buyer already moved can only move later. */
async function deferLateFirstRenewal(db: SubscriptionQueryExecutor, scope: string, ref: string) {
  await db.query(`UPDATE public.subscriptions s SET next_cycle_at=greatest(s.next_cycle_at,clock_timestamp()+make_interval(days=>s.cadence_days)), updated_at=now()
    WHERE ${scope} AND s.status='active' AND (s.next_cycle_at NOT IN (s.started_at+make_interval(days=>s.cadence_days),s.started_at+make_interval(hours=>s.cadence_days*24))
      OR s.next_cycle_at<clock_timestamp()+least(make_interval(hours=>s.edit_window_hours),make_interval(hours=>s.cadence_days*24-1)))`, [ref]);
}

// Keep the native registration and resume commits independent. Serialize each
// with provider results and allocations, including on a redelivered capture.
export function groupActivationExecutor(pool: Pool, orderId: string, intentId: string): SubscriptionQueryExecutor {
  const runner = createPostgresTransactionRunner(pool);
  return {
    query: (sql, values) => {
      // The native template writer probes for an enclosing transaction. This
      // pool has none. Let PostgreSQL answer the probe on the pool itself.
      if (sql.startsWith('SAVEPOINT ')) return pool.query(sql, values);
      return runner.withTransaction(async db => {
        await db.query('SELECT public.payment_provider_lock_aggregate($1)', [intentId]);
        if (!await groupPaymentReconciled(db, orderId, intentId)) throw new Error('refund_reconciliation_required');
        const result = await db.query(sql, values);
        await deferLateFirstRenewal(db, `s.created_at=now() AND s.id IN (SELECT g.subscription_id
          FROM public.subscription_purchase_group_links($1::uuid,NULL) g)`, orderId);
        return result;
      });
    },
  };
}

type RecoveredCapture = { eventId: string; occurredAt: string; methodRef: string };

/** Facts of a purchase without a selection. The webhook and the repair must register identical facts.
 * Distinct verified events can report the same successful payment. The new checkout records consent once,
 * independently of provider delivery time. Older purchases keep their original event-bound registration. */
export async function singlePurchaseMethodFacts(db: Pool, input: { provider: string; methodRef: string | undefined; clientId: string;
  intentId: string; eventId: string; occurredAt: string; context: Record<string, unknown> }) {
  const method = input.methodRef ? await createPostgresPaymentMethodStore(db).read(input.provider, input.methodRef) : null;
  if (!method?.active || method.status !== 'active' || method.client_id !== input.clientId) return null;
  const { termsDisclosure, renewalScheduleRevision } = input.context;
  const acceptedAt = isRecord(termsDisclosure) ? termsDisclosure.acceptedAt : undefined;
  const consent = typeof renewalScheduleRevision === 'string' && typeof acceptedAt === 'string' && Number.isFinite(Date.parse(acceptedAt));
  return {
    authorizationRef: consent ? `payment-intent:${input.intentId}` : `provider-event:${input.eventId}`,
    unattendedChargeAuthorizedAt: consent ? acceptedAt : input.occurredAt,
    payerAccountRef: method.provider_customer_ref, methodRef: method.provider_method_ref, methodEvidenceRef: method.id,
  };
}

/** Operator retry for one initial order. Resolve both the accepted receipt and
 * the captured method on the server. No quote, payment or dispatch is started. */
export async function repairPaidActivation(db: Pool, config: StoreConfig, orderRef: string, recovered?: RecoveredCapture) {
  const activate = await preparePaidActivation(db, config, orderRef, recovered);
  return activate ? activate() : null;
}

// Inspect the original purchase without registering it on a detail read.
export async function preparePaidActivation(db: Pool, config: StoreConfig, orderRef: string, recovered?: RecoveredCapture) {
  if (!await isInitialCheckoutOrder(db, orderRef)) return null;
  const stockSourceKey = `starter-demo:${config.id}`;
  const { rows } = await db.query(`SELECT DISTINCT o.id, o.client_id, o.currency_code, i.id AS intent, i.channel_key,
      coalesce(i.external_ref,i.id::text) AS reference, e.source_evidence->>'attemptRef' AS attempt,
      public.catalog_admission_replay_order_draft(r.idempotency_key,o.client_id,'starter-checkout',
        coalesce(o.metadata#>>'{catalogAdmissionSubmit,submitDigest}',r.request_fingerprint))#>'{orderDraft,quoteSnapshot}' AS quote,
      o.metadata->'quoteSnapshot' AS stored, coalesce(o.metadata#>'{quoteSnapshot,quote,context}' ? 'purchaseSelection',false) AS selected
    FROM public.commerce_orders o
    JOIN public.subscription_activations a ON a.order_id=o.id AND a.client_id=o.client_id
    JOIN public.commerce_order_draft_receipts r ON r.order_id=o.id
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    JOIN public.payment_truth_events e ON e.settlement_intent_id=i.id
    WHERE o.id=$1 AND o.status IN ('paid','fulfillment_pending','fulfilled') AND a.state IN ('provisional','active')
      AND i.status='settled' AND e.state='settled' AND e.outcome='captured'
      AND (i.channel_key='sandbox' OR NOT coalesce(o.metadata#>'{quoteSnapshot,quote,context}' ? 'purchaseSelection',false)
        OR (i.channel_key='card_gateway' AND o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'='offline_card')
        OR (i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentScope,channelKey}'
          AND i.channel_key=o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}'))
      AND ${starterOrder('$2')}`, [orderRef, stockSourceKey]);
  const order = rows[0];
  if (rows.length !== 1 || !order) return null;
  if (!order.selected && order.channel_key !== 'sandbox') order.quote = order.stored;
  if (!order.quote || !isAcceptedSubscriptionPurchase(order.quote)) return null;
  const accepted = {
    orderId: order.id, clientId: order.client_id, currency: order.currency_code, acceptedQuote: order.quote,
    capturedReference: order.reference, settlementChannelKey: order.channel_key,
    editWindowHours: config.subscriptionCreation.editWindowHours, stockSourceKey, templateId: `starter:${config.id}`,
  };
  if (!order.selected && order.channel_key !== 'sandbox') {
    const methodFacts = recovered && await singlePurchaseMethodFacts(db, { ...recovered, provider: order.channel_key,
      clientId: order.client_id, intentId: order.intent, context: order.quote.quote.context });
    return methodFacts ? () => createInitialPurchaseActivation(db).activateWithResult({ ...accepted, methodFacts }) : null;
  }
  if (order.channel_key === referenceCardProvider || order.channel_key === 'card_gateway') {
    // Operator repair uses only the accepted scope and durable payment evidence.
    // It neither constructs a provider client nor asks for a replacement card.
    if (order.channel_key === referenceCardProvider && !matchesMixedConfiguration(order.quote.quote.context, config)) return null;
    const disclosure = readStoredTermsDisclosure(order.quote.quote.context?.termsDisclosure);
    if (!disclosure || !hasOriginalCardReview(order.quote)) return null;
    const { rows: [saved] } = await db.query('SELECT public.commerce_checkout_offline_card_method($1) AS ref', [order.intent]);
    if (!saved?.ref) return null;
    const method = await createPostgresPaymentMethodStore(db).read(order.channel_key, saved.ref);
    if (!method?.active || method.status !== 'active' || method.client_id !== order.client_id) return null;
    return () => createInitialPurchaseActivation(db).activateWithResult({ ...accepted, methodFacts: {
      authorizationRef: `payment-intent:${order.intent}`, unattendedChargeAuthorizedAt: disclosure.acceptedAt,
      payerAccountRef: method.provider_customer_ref, methodRef: method.provider_method_ref, methodEvidenceRef: method.id,
    } });
  }
  const attempt = await createPostgresSandboxPaymentSimulator(db, config.purchase.sandbox)
    .readAttempt({ settlementIntentId: order.intent });
  if (attempt?.state !== 'captured' || attempt.id !== order.attempt || attempt.orderId !== order.id) return null;
  return () => createInitialPurchaseActivation(db).activateWithResult({ ...accepted, methodFacts: attempt.methodFacts });
}

// Before renewal schedules, a paid starter promotion kept the accepted notice
// on the draft but skipped the separate acceptance when attaching the plan.
// Only project that receipt if the immutable draft and completed purchase agree.
async function hasLegacyAcquisitionReceipt(db: NativeCheckoutQuery, subscriptionId: string,
  orderId: string, original: StoredTermsDisclosure) {
  const prefix = `${ROSCA_DISCLOSURE_VERSION_PREFIX}:`;
  if (!original.disclosureVersion.startsWith(prefix) || !original.disclosureVersion.slice(prefix.length).trim()
    || original.disclosureVersion !== original.disclosureVersion.trim() || original.disclosureVersion.length > 128
    || utf8ByteLength(original.renderedDisclosure) > MAX_DISCLOSURE_BYTES
    || new Date(original.acceptedAt).toISOString() !== original.acceptedAt) return false;
  const { rows } = await db.query(`SELECT 1 FROM public.commerce_orders o
    JOIN public.subscription_activations a ON a.order_id=o.id AND a.client_id=o.client_id
    JOIN public.commerce_settlement_intents i ON i.order_id=o.id
    JOIN public.commerce_order_draft_receipts r ON r.order_id=o.id
    CROSS JOIN LATERAL (SELECT o.metadata#>'{quoteSnapshot,quote,context}' AS context,
      public.subscription_renewal_purchase_terms(a.subscription_id) AS retained) purchase
    WHERE a.subscription_id=$1::uuid AND o.id=$2::uuid AND a.state='active'
      AND o.status IN ('paid','fulfillment_pending','fulfilled') AND i.status='settled' AND i.channel_key='sandbox'
      AND r.invalidated_at IS NULL AND r.response_payload#>>'{orderDraft,orderId}'='order_'||o.id::text
      AND r.response_payload#>>'{orderDraft,idempotencyKey}'=r.idempotency_key
      AND r.response_payload#>'{orderDraft,quoteSnapshot}'=o.metadata->'quoteSnapshot'
      AND r.request_fingerprint=md5((o.metadata->'quoteSnapshot')::text||'|'||(o.metadata->'orderDraftSnapshot')::text||'|'||o.client_id::text)
      AND context=o.metadata#>'{orderDraftSnapshot,context}' AND context->>'mode'='subscription'
      AND NOT (context ? 'purchaseSelection') AND context->'termsDisclosure'=$3::jsonb
      AND retained->>'acquisitionRef'=context#>>'{acquisitionTerms,sourcePromotionId}'
      AND retained->'renewalTerms'=context->'starterRenewalTerms'
      AND jsonb_typeof(retained#>'{renewalTerms,starterPack}')='object'`, [subscriptionId, orderId, JSON.stringify(original)]);
  return rows.length === 1;
}

/** Defer a charge when purchase evidence conflicts. Repair a missing legacy receipt only from the accepted draft.
 * The catalogue also contains imported subscriptions with no starter checkout contract. */
export async function ensureStarterRenewalEvidence(db: NativeCheckoutQuery, subscriptionId: string, offlineMixedCard = false,
  acceptsStripe?: (context: Record<string, unknown>) => boolean) {
  const { rows: [purchase] } = await db.query(`SELECT a.order_id, s.client_id, s.id AS subscription_id, i.channel_key, t.settlement_channel_key,
      g.order_id IS NOT NULL AS grouped,
      o.metadata#>>'{quoteSnapshot,quote,context,paymentChannel}' AS payment_channel,
      o.metadata#>'{quoteSnapshot,quote,context,paymentScope}' AS payment_scope,
      o.metadata#>'{quoteSnapshot,quote,context,termsDisclosure}' AS disclosure,
      o.metadata#>'{quoteSnapshot,quote,context,renewalScheduleRevision}' AS schedule,
      o.metadata#>'{quoteSnapshot,quote,context,renewalLegalRevision}' AS legal,
      (o.metadata#>'{quoteSnapshot,quote,context}') ?| ARRAY['renewalScheduleRevision','renewalLegalRevision'] AS versioned,
      ((o.metadata#>'{quoteSnapshot,quote,context}') ? 'termsDisclosure'
        OR (o.metadata#>'{orderDraftSnapshot,context}') ? 'termsDisclosure') AS has_evidence,
      o.metadata#>'{quoteSnapshot,quote,taxIncluded}' AS tax_included
    FROM public.subscriptions s
    LEFT JOIN public.subscription_purchase_group_links(NULL,s.id) g ON g.status='active'
    JOIN public.subscription_activations a ON a.client_id=s.client_id
      AND (a.order_id=g.order_id OR (g.order_id IS NULL AND a.subscription_id=s.id))
    JOIN public.commerce_orders o ON o.id=a.order_id
    LEFT JOIN public.commerce_settlement_intents i ON i.order_id=a.order_id
    LEFT JOIN public.subscription_renewal_terms t ON t.subscription_id=s.id
    WHERE s.id=$1::uuid AND o.metadata#>>'{quoteSnapshot,quote,context,starterRequest}' IS NOT NULL`, [subscriptionId]);
  if (!purchase) return null;
  if (!purchase.channel_key || purchase.channel_key !== purchase.settlement_channel_key) return 'starter_subscription_settlement_mismatch';
  if (purchase.payment_channel === 'offline_card' && (!offlineMixedCard || purchase.channel_key !== 'card_gateway')) {
    return 'starter_offline_renewal_rail_required';
  }
  if (purchase.payment_channel === referenceCardProvider && (purchase.channel_key !== referenceCardProvider
    || !acceptsStripe?.({ paymentChannel: purchase.payment_channel, paymentScope: purchase.payment_scope }))) {
    return 'starter_subscription_settlement_mismatch';
  }
  const original = readStoredTermsDisclosure(purchase.disclosure);
  const issue = disclosureIssue(original, purchase.tax_included === false ? 'net_fixed' : 'gross_fixed',
    purchase.versioned === true, purchase.schedule, purchase.legal, purchase.has_evidence === true);
  if (issue || !original) return issue;
  const identity = { clientId: String(purchase.client_id), orderId: String(purchase.order_id) };
  let [saved] = await listSubscriptionTermsAcceptances(db, identity);
  if (!saved && purchase.versioned === false && purchase.tax_included === true
    && await hasLegacyAcquisitionReceipt(db, subscriptionId, identity.orderId, original)) {
    saved = await recordSubscriptionTermsAcceptance(db, { ...identity, subscriptionId, ...original });
  }
  if (!saved) return 'subscription_disclosure_required';
  return saved.subscriptionId === (purchase.grouped ? null : purchase.subscription_id)
    && original.disclosureVersion === saved.disclosureVersion && original.renderedDisclosure === saved.renderedDisclosure
    && original.pricingMode === saved.pricingMode && Date.parse(original.acceptedAt) === Date.parse(saved.acceptedAt)
    ? null : 'subscription_disclosure_mismatch';
}

// A paused campaign and a disabled historical demonstration can have identical definitions.
// Bind a server-side retirement decision to this database row and invalidate it on any write.
export async function assertNoAcquisitionCampaign(db: NativeCheckoutQuery, config: StoreConfig) {
  const offer = config.quote.acquisition;
  if (offer.enabled) return;
  const expected = demoAcquisitionPromotion(config.id, config.market.country, offer, ACQUISITION_TERMS_CAPABILITY);
  const { rows } = await db.query(`SELECT d.definition,d.active,
    encode(sha256(convert_to(jsonb_build_array(current_database(),d.promotion_id,d.definition_fingerprint,
      extract(epoch from d.created_at),d.revision,d.xmin::text)::text,'UTF8')),'hex') AS row_version
    FROM public.commerce_promotion_definitions d WHERE d.promotion_id=$1
    OR (d.definition->'region_availability' ? $2 AND d.definition->'applies_to_payload' ? 'acquisitionTerms')`,
  [expected.id, config.market.country]);
  if (rows.length === 0 && offer.retiredVersion === undefined) return;
  if (rows.length === 1 && rows[0]!.active === false && offer.retiredVersion !== undefined
    && rows[0]!.row_version === offer.retiredVersion
    && canonicalCatalogDraftJson(rows[0]!.definition) === canonicalCatalogDraftJson(expected)) return;
  throw new AcquisitionTermsError('acquisition_terms_not_effective');
}

/** Local integration seam until the installed predecessor's API is frozen. */
export interface AcquisitionPredecessors {
  eligibility(db: NativeCheckoutQuery): { resolve(email: string | null): Promise<{ clientId: string | null }> };
  checkout(db: NativeAcquisitionCheckoutPool, options: { regionCode: string; financialPolicy: AcquisitionFinancialPolicy<PromotionRow>;
    expectedOneTimePromotion?: PromotionRow;
    requireNoAcquisition?: { promotionId: string; retiredVersion?: string };
    isAcquisitionDiscount(discount: CommerceQuoteDiscount): boolean }): {
    createOrderDraft(request: NativeCheckoutDraftRequest, identity: { clientId: string }): Promise<NativeCheckoutDraftResponse>;
    createExclusiveOrderDraft?(request: NativeCheckoutExclusiveDraftRequest, identity: { clientId: string }): Promise<NativeCheckoutExclusiveDraftResponse>;
  };
}

/** No lower-level draft fallback: acquisition admission must retain its transaction. */
export function installedAcquisitionPredecessors(): AcquisitionPredecessors {
  const eligibility = (promotions as unknown as { createPostgresQuoteCustomerEligibility?: AcquisitionPredecessors['eligibility'] }).createPostgresQuoteCustomerEligibility;
  const draft = (checkout as unknown as { createPostgresAcquisitionCheckoutPersistence?: AcquisitionPredecessors['checkout'] }).createPostgresAcquisitionCheckoutPersistence;
  return {
    eligibility(db) {
      if (!eligibility) throw new Error('starter_acquisition_eligibility_binding_required');
      return eligibility(db);
    },
    checkout(db, options) {
      if (!draft) throw new Error('starter_acquisition_admission_binding_required');
      return draft(db, options);
    },
  };
}

/** Accepted quote evidence is consumed through the installed retained-terms writer. */
export interface AcquisitionRenewalBinding {
  assertAvailable(acceptedQuote?: AcceptedQuoteSnapshot): void;
  activate(input: { orderId: string; acceptedQuote: AcceptedQuoteSnapshot; capturedReference: string;
    editWindowHours?: number;
    settlementChannelKey?: string;
    beforeRenewalCompletion?: (subscriptionId: string) => Promise<void>;
    methodFacts: Pick<import('@openlup/platform/subscriptions').NativeRenewalPurchaseFacts,
      'authorizationRef' | 'unattendedChargeAuthorizedAt' | 'payerAccountRef' | 'methodRef' | 'methodEvidenceRef'>; stockSourceKey: string; templateId: string }): Promise<string>;
}
/** No allocated paid units or current configuration enter future renewal facts. */
export function createAcquisitionRenewalBinding(db: Pool): AcquisitionRenewalBinding {
  return {
    assertAvailable: retainedQuoteTerms,
    async activate(input) {
      const renewalTerms = retainedQuoteTerms(input.acceptedQuote);
      const quote = input.acceptedQuote.quote;
      if (!input.settlementChannelKey) throw new Error('starter_subscription_channel_required');
      const facts: NativeRenewalPurchaseFacts = { ...input.methodFacts, settlementChannelKey: input.settlementChannelKey,
        stockSourceKey: input.stockSourceKey, templateId: input.templateId, currency: quote.currency,
        cadenceDays: quote.context!.cadenceDays!, shippingAmountMinor: (quote.shippingGross?.amountMinor ?? 0) - (quote.shippingDiscountGross?.amountMinor ?? 0),
        acquisitionRef: (quote.context as NonNullable<typeof quote.context> & { acquisitionTerms: { sourcePromotionId: string } }).acquisitionTerms.sourcePromotionId,
        lines: renewalLines(input.acceptedQuote), renewalTerms };
      return (await activateNativePurchaseWithRenewal(db, { orderId: input.orderId,
        idempotencyKey: `activate:${input.orderId}`, capturedReference: input.capturedReference, facts,
        ...(input.beforeRenewalCompletion ? { beforeRenewalCompletion: input.beforeRenewalCompletion } : {}),
        ...(input.editWindowHours === undefined ? {} : { editWindowHours: input.editWindowHours }) })).renewalAttachment;
    },
  };
}

const hasAcquisitionTerms = (snapshot: AcceptedQuoteSnapshot) =>
  (snapshot.quote.context as { acquisitionTerms?: unknown })?.acquisitionTerms;

/** Shared by sandbox capture and verified provider webhook activation. Validation precedes observation; activation follows ingress. */
export function createInitialPurchaseActivation(db: Pool, renewal: AcquisitionRenewalBinding = createAcquisitionRenewalBinding(db)) {
  const subscriptionHost = createPostgresNativeCheckoutSubscriptionPort(db);
  async function activateWithResult(
    input: Parameters<AcquisitionRenewalBinding['activate']>[0] & {
      currency: string;
      settlementChannelKey?: string;
      pricingMode?: GovernedPricingMode;
      clientId?: string;
    },
  ): Promise<{ renewalAttachment: string; subscriptionId: string | null } | undefined> {
    const selection = acceptedPurchaseSelection(input.acceptedQuote);
    const cadenceDays = await subscriptionHost.readActivationCadenceDays(input.orderId);
    if (selection && (selection.subscription?.cadenceDays ?? null) !== cadenceDays) throw new Error('starter_quote_refresh_required');
    if (cadenceDays === null) return undefined;
    const payment = (await db.query(`SELECT i.channel_key, o.client_id, i.id
      FROM public.commerce_settlement_intents i JOIN public.commerce_orders o ON o.id=i.order_id
      WHERE i.order_id=$1::uuid AND i.status='settled' AND coalesce(i.external_ref,i.id::text)=$2`,
    [input.orderId, input.capturedReference])).rows[0];
    if (!payment?.channel_key || (input.settlementChannelKey !== undefined && input.settlementChannelKey !== payment.channel_key)
      || (input.clientId !== undefined && input.clientId !== payment.client_id)) throw new Error('starter_subscription_settlement_mismatch');
    const quote = input.acceptedQuote.quote;
    const quoteContext = quote.context as { shippingTerms?: ShippingTerms; pricingMode?: GovernedPricingMode; paymentChannel?: string; bundleAllocations?: unknown } | undefined;
    // A delayed capture must honor the window the buyer reviewed, even if the store has since changed it.
    const review = (quote.context as { recurringReview?: { editWindowHours?: number } } | undefined)?.recurringReview;
    const hours = review === undefined ? input.editWindowHours : review?.editWindowHours;
    if (review !== undefined && (hours === undefined || !Number.isInteger(hours) || hours < 1 || hours > 720)) {
      throw new Error('starter_quote_refresh_required');
    }
    const editWindow = hours === undefined ? {} : { editWindowHours: hours };
    const cardChannel = quoteContext?.paymentChannel === 'offline_card' ? 'card_gateway'
      : quoteContext?.paymentChannel === referenceCardProvider ? referenceCardProvider : null;
    if (selection && cardChannel && (payment.channel_key !== cardChannel || quote.taxIncluded !== false)) {
      throw new Error('starter_subscription_settlement_mismatch');
    }
    const shippingTerms = selection ? parseShippingTerms(quoteContext?.shippingTerms) : quoteContext?.shippingTerms;
    if (selection && (input.currency !== quote.currency || (shippingTerms && shippingTerms.currency !== quote.currency))) {
      throw new Error('starter_quote_refresh_required');
    }
    const explicitPricingMode: GovernedPricingMode | undefined = input.pricingMode
      ?? quoteContext?.pricingMode
      ?? ((quote as { taxIncluded?: boolean }).taxIncluded === false ? 'net_fixed' : undefined);
    let subscriptionId: string | null = null;
    // The durable paid attachment stays pending if the accepted evidence cannot be saved.
    // Replaying the same order retries the immutable record, including after an acknowledgement loss.
    const beforeRenewalCompletion = async (id: string | null) => {
      subscriptionId = id;
      const context = quote.context as Record<string, unknown> | undefined;
      const disclosure = readStoredTermsDisclosure(context?.termsDisclosure);
      const issue = disclosureIssue(disclosure, explicitPricingMode ?? 'gross_fixed',
        !!context && ('renewalScheduleRevision' in context || 'renewalLegalRevision' in context),
        context?.renewalScheduleRevision, context?.renewalLegalRevision, !!context && 'termsDisclosure' in context);
      if (issue) throw new Error(issue);
      const saved = disclosure && await recordSubscriptionTermsAcceptance(db, {
        ...disclosure, clientId: payment.client_id, orderId: input.orderId, subscriptionId: id,
      });
      if (disclosure && (!saved || Date.parse(saved.acceptedAt) !== Date.parse(disclosure.acceptedAt))) throw new Error('subscription_disclosure_mismatch');
      // Publish the terms and the first renewal date together. The platform's own completion then replays.
      // The completion locks the subscription, so of two overlapping repairs only one publishes and dates it.
      if (id && payment.channel_key !== 'sandbox') await createPostgresTransactionRunner(db).withTransaction(async locked => {
        const { rows } = await locked.query('SELECT public.subscription_complete_renewal_attachment($1::uuid) AS done', [input.orderId]);
        if ((rows[0]?.done as { replayed?: boolean } | undefined)?.replayed === false) await deferLateFirstRenewal(locked, 's.id=$1::uuid', id);
      });
    };
    if (hasAcquisitionTerms(input.acceptedQuote)) {
      const renewalAttachment = await renewal.activate({ ...input, ...editWindow, settlementChannelKey: payment.channel_key, beforeRenewalCompletion });
      return { renewalAttachment, subscriptionId };
    }
    const lines = renewalLines(input.acceptedQuote, selection);
    const shippingAmountMinor = selection && shippingTerms
      ? resolveThresholdShipping(shippingTerms, lines.reduce((sum, line) => sum + line.quantity * line.unitAmountMinor, 0)).grossMinor
      : (quote.shippingGross?.amountMinor ?? 0) - (quote.shippingDiscountGross?.amountMinor ?? 0);
    const facts: NativeRenewalPurchaseFacts = {
      ...input.methodFacts,
      settlementChannelKey: payment.channel_key,
      stockSourceKey: input.stockSourceKey,
      templateId: input.templateId,
      cadenceDays,
      currency: input.currency,
      shippingAmountMinor,
      acquisitionRef: null,
      renewalTerms: {
        version: 'native.renewal-terms.v1',
        ...(explicitPricingMode ? { pricingMode: explicitPricingMode } : {}),
        // Bundles retain split unit prices by line in the package template.
        ...(selection && cardChannel && !quoteContext?.bundleAllocations ? { linePricing: lines.map(({ lineOrdinal, ...line }) => ({
          ...line, isAddon: false, quoteLine: { ...quote.lines[lineOrdinal - 1]! },
        })) } : {}),
        ...(shippingTerms === undefined ? {} : { shippingTerms }),
      },
      lines,
    };
    if ((quote.context as { renewalGroups?: unknown } | undefined)?.renewalGroups) {
      await beforeRenewalCompletion(null);
      const executor = payment.channel_key === 'sandbox' ? db : groupActivationExecutor(db, input.orderId, payment.id);
      const result = await activateNativePurchaseGroups(executor, {
        orderId: input.orderId, idempotencyKey: `activate:${input.orderId}`, capturedReference: input.capturedReference, facts,
        ...editWindow,
      });
      return { renewalAttachment: result.renewalAttachment, subscriptionId: result.groups.find(group => group.subscriptionId)?.subscriptionId ?? null };
    }
    const result = await activateNativePurchaseWithRenewal(db, {
      orderId: input.orderId,
      idempotencyKey: `activate:${input.orderId}`,
      capturedReference: input.capturedReference,
      facts, beforeRenewalCompletion,
      ...editWindow,
    });
    subscriptionId = typeof result.activation.subscriptionId === 'string' ? result.activation.subscriptionId : null;
    return { renewalAttachment: result.renewalAttachment, subscriptionId };
  }
  return {
    assertCaptureAvailable(snapshot: AcceptedQuoteSnapshot) {
      if (hasAcquisitionTerms(snapshot)) renewal.assertAvailable(snapshot);
    },
    activateWithResult,
    async activate(
      input: Parameters<AcquisitionRenewalBinding['activate']>[0] & {
        currency: string;
        settlementChannelKey?: string;
        pricingMode?: GovernedPricingMode;
        clientId?: string;
      },
    ): Promise<string | undefined> {
      return (await activateWithResult(input))?.renewalAttachment;
    },
  };
}

export function retainedQuoteTerms(snapshot?: AcceptedQuoteSnapshot): RenewalRetainedTerms {
  const quote = snapshot?.quote;
  const context = quote?.context as { mode?: string; cadenceDays?: number;
    shippingTerms?: unknown; acquisitionTerms?: { sourcePromotionId?: unknown; delivery2DiscountBps: number }; starterRenewalTerms?: RenewalRetainedTerms } | undefined;
  const terms = context?.starterRenewalTerms, marker = terms?.starterPack;
  let shipping;
  try { shipping = parseShippingTerms(context?.shippingTerms); } catch { throw new Error('starter_quote_refresh_required'); }
  if (!snapshot || !quote || context?.mode !== 'subscription' || !context.acquisitionTerms
    || acceptedPurchaseSelection(snapshot)?.lines.some(line => line.mode === 'one_time')
    || typeof context.acquisitionTerms.sourcePromotionId !== 'string' || !context.acquisitionTerms.sourcePromotionId
    || terms?.version !== 'native.renewal-terms.v1'
    || canonicalCatalogDraftJson(terms.shippingTerms ?? null) !== canonicalCatalogDraftJson(shipping ?? null)
    || !marker || marker.starterIntervalDays !== context.cadenceDays
    || !terms.minimumPayableMinor || !terms.normalCadenceDays?.includes(marker.graduation.cadenceDays)
    || marker.delivery2.discountBps !== context.acquisitionTerms.delivery2DiscountBps
    || marker.delivery2.basisSubtotalMinor !== quote.subtotalGross.amountMinor
    || !Number.isSafeInteger(marker.delivery2.discountMinor) || marker.delivery2.discountMinor < 0
    || marker.delivery2.basisSubtotalMinor - marker.delivery2.discountMinor < terms.minimumPayableMinor
    || (shipping && shipping.currency !== quote.currency)
    || (quote.shippingGross?.amountMinor ?? 0) !== (shipping ? resolveThresholdShipping(shipping, quote.subtotalGross.amountMinor - quote.discountTotalGross.amountMinor).grossMinor : 0)
    || (quote.shippingDiscountGross?.amountMinor ?? 0) !== 0
    || terms.linePricing?.length !== quote.lines.length || marker.graduation.lines.length !== quote.lines.length
    || quote.lines.some((line, index) => {
      const price = terms.linePricing![index], graduation = marker.graduation.lines[index];
      if (!price?.quoteLine || !graduation?.quoteLine) return true;
      const evidence = { ...price.quoteLine }, visible = { ...line };
      const catalog = evidence.catalogFacts as { version?: string } | undefined;
      delete evidence.catalogFacts;
      delete visible.catalogFacts;
      return price.sku !== line.sku || price.quantity !== line.quantity
        || price.unitAmountMinor !== line.unitPriceGross.amountMinor || price.isAddon !== false
        || graduation.sku !== line.sku || graduation.qty !== line.quantity || graduation.isAddon !== false
        || graduation.sortOrder !== index || catalog?.version !== 'catalog_facts_v2'
        || (line.catalogFacts !== undefined && canonicalCatalogDraftJson(price.quoteLine.catalogFacts) !== canonicalCatalogDraftJson(line.catalogFacts))
        || canonicalCatalogDraftJson(evidence) !== canonicalCatalogDraftJson(visible)
        || canonicalCatalogDraftJson(graduation.quoteLine) !== canonicalCatalogDraftJson(price.quoteLine);
    })) throw new Error('starter_quote_refresh_required');
  return terms;
}
