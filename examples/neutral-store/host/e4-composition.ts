import { customerSupport, submitRequest } from './support.ts';
import { mailedLinkRefusal, type LinkContactRefusal } from './order-mail.ts';
import { originalCheckoutEmail } from './checkout-recovery.ts';
import { createPrivateCapture } from './private-capture.ts';
import * as accountSchemas from '../shared/account-operation-schemas.ts';
import * as operatorSchemas from '../shared/operator-operation-schemas.ts';
import { createPostgresCustomerSavedAddressPort, CustomerSavedAddressRefused, createPostgresCustomerPreferencePort, createCustomerPreferenceSchemas } from '@openlup/platform/shipping';
import { accountPreferencePolicy } from '../owned/renewal.config.ts';
import * as acquisitionPolicy from '../owned/acquisition-policy.ts';
import { savedAddressValidation, billingTaxPolicy } from '../owned/acquisition-policy.ts';
import { createPostgresCommerceReturnsPort, createPostgresCommerceOmsPort, createPostgresCommerceOmsControlPlane } from '@openlup/platform/commerce/server/postgres';
import { createCommerceReturnsSchemas, CommerceOmsConflictError } from '@openlup/platform/commerce';
import { createPostgresDestinationPort } from '@openlup/platform/commerce/server/destinations';
import { createNativeQuoteService, isInclusiveQuoteSnapshot } from './quote-composition.ts';
import { installedAcquisitionPredecessors } from './acquisition-predecessors.ts';
import { quotesMatchForRecovery, readCommerceReturnReasonsPolicy } from '@openlup/platform/commerce/server';
import { resolvePolicyAuthority } from '../shared/config.ts';
import type { PromotionAcceptanceKeyring } from '@openlup/platform/promotions';
import type { CreateQuoteResponse } from '@openlup/platform/pricing';
import { createCustomerAccountMutationSchemas, createPostgresCustomerAccountMutationPort, createPostgresCustomerBillingProfilePort, createCustomerBillingProfilesHandler } from '@openlup/platform/account-support';
import { createPostgresBillingInvoiceStore } from '@openlup/platform/invoicing';
import { createAdminCheckoutPaymentLinkHandler, createPostgresOperatorCheckoutLinkStore, type OperatorCheckoutLinkOrder } from '@openlup/platform/commerce/server';
import { createPostgresFulfillmentCommerceMutationPort, createPostgresFulfillmentOperatorPort } from '@openlup/platform/fulfillment/native';
import { manualFulfillmentPort } from '../shared/fulfillment-port.ts';
import { createAdminCommerceFulfillmentRecordLabelHandler, createAdminCommerceFulfillmentHandOffHandler, createAdminCommerceFulfillmentTrackingEventHandler, CommerceFulfillmentConflictError } from '@openlup/platform/fulfillment';
import { checkoutLinkPolicy } from '../owned/acquisition-policy.ts';
import type { Pool, PoolClient } from 'pg';
import { careTransaction, checkCareRevision, CareRefusal } from './account-renewal.ts';
import { evaluateCommerceFulfillmentEligibility } from '@openlup/platform/commerce';
import { createInvoiceAccess } from '@openlup/platform/account-support';
import { createPostgresInvoiceAccountHistory, createCapturedPostgresInvoiceProvider } from '@openlup/platform/invoicing/postgres';
import { createPostgresFulfillmentShipmentCommandPort, createPostgresFulfillmentCommerceReadPort, nativeFulfillmentCommerceResponseSchemas } from '@openlup/platform/fulfillment/native';
import type { ActionBinding, ActionContext, ApplicationBindings } from './bindings.ts';
import { readOperatorInvoiceSummary } from './e4-invoice-summary.ts';

const refused = (code: string) => ({ ok: false as const, code });

// The starter records no delivery provider for these parcels, so a cancelled one cannot be replaced.
// Its subscription would then wait for a delivery that can never happen.
async function preparedForSubscription(db: Pick<PoolClient, 'query'>, shipmentRef: string) {
  const { rowCount } = await db.query(`SELECT 1 FROM public.fulfillment_shipments s JOIN public.commerce_orders o ON o.id=s.order_id
    WHERE s.id=$1 AND s.port_key=$2 AND s.status<>'cancelled' AND (o.subscription_cycle_id IS NOT NULL
      -- A paid first order gets its cycle only when its subscription starts, which can fail and be repaired later.
      OR EXISTS(SELECT FROM public.subscription_activations a WHERE a.order_id=o.id))`, [shipmentRef, manualFulfillmentPort]);
  return Boolean(rowCount);
}

// The operator can review the potential effect. Only the native cancellation
// command can read private carrier evidence and authorize that effect.
async function cancellationScope(db: PoolClient, parcel: { id: string; orderId: string; status: string }) {
  if (parcel.status === 'exception') {
    const { rowCount } = await db.query(`SELECT 1 FROM public.commerce_orders o WHERE o.id=$1
      AND o.metadata#>>'{orderDraftSnapshot,context,mode}'='one_time' AND o.status IN ('paid','fulfillment_pending')
      AND EXISTS (SELECT FROM public.commerce_settlement_intents WHERE order_id=o.id AND status='settled')
      AND NOT EXISTS (SELECT FROM public.commerce_order_holds WHERE order_id=o.id AND status='active')`, [parcel.orderId]);
    return rowCount ? 'order' : null;
  }
  if (!['created', 'packed', 'label_pending'].includes(parcel.status) || await preparedForSubscription(db, parcel.id)) return null;
  const { rowCount } = await db.query(`SELECT 1 WHERE
    EXISTS (SELECT FROM public.fulfillment_dispatch_refs WHERE shipment_id=$1 AND status NOT IN ('failed','cancelled'))
    OR EXISTS (SELECT FROM public.shipment_external_refs WHERE shipment_id=$1 AND ref_role='dispatch')
    OR EXISTS (SELECT FROM public.commerce_fulfillment_provider_commands WHERE shipment_id=$1 AND status IN ('accepted','submitting','uncertain'))`, [parcel.id]);
  return rowCount ? null : 'parcel';
}

/** The existing native session service rechecks human membership on every call. */
export function composeE4Capabilities(pool: Pool, authorizeOperator: (context: ActionContext) => Promise<boolean>):
ApplicationBindings['actions'] {
  const shipmentRead = (detail: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
    const parsed = (detail ? operatorSchemas.shipmentInput : operatorSchemas.shipmentsInput).safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const db = await pool.connect();
    let committed = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const port = createPostgresFulfillmentCommerceReadPort({ executor: db,
        destinations: { async read(_scope, id) {
          const result = await db.query('SELECT public.commerce_view_shipment_destination($1::uuid) AS value', [id]);
          return result.rows[0].value;
        } },
        policy: { evaluateCommerceFulfillmentEligibility },
        orderMode: ({ subscriptionCycleId, capturedMode }) =>
          subscriptionCycleId || capturedMode === 'subscription' ? 'subscription_cycle' : 'one_time',
      });
      const request = parsed.data;
      const result = 'page' in request
        ? await port.listCommerceFulfillmentOrders({ page: request.page, pageSize: request.pageSize,
          ...(request.status === undefined ? {} : { status: request.status }) })
        : await port.getCommerceFulfillmentOrderDetail({
          ...(request.fulfillmentOrderId === undefined ? {} : { fulfillmentOrderId: request.fulfillmentOrderId }),
          ...(request.orderId === undefined ? {} : { orderId: request.orderId }),
        });
      const response = result === null ? null : (detail ? nativeFulfillmentCommerceResponseSchemas.detail
        : nativeFulfillmentCommerceResponseSchemas.list).parse(result);
      const value = response && 'order' in response ? { ...response, order: { ...response.order,
        cancellationScope: await cancellationScope(db, response.order) } } : response;
      await db.query('COMMIT');
      committed = true;
      return value === null ? refused('starter_shipment_not_found') : { ok: true, value };
    } finally {
      try { if (!committed) await db.query('ROLLBACK'); } finally { db.release(); }
    }
  };
  return {
    ...composeOrderHolds(pool, authorizeOperator),
    ...composeOrderTransitions(pool, authorizeOperator),
    ...composeReturnCapabilities(pool, authorizeOperator),
    ...composeShipmentCapabilities(pool, authorizeOperator),
    ...composeAccountPreferences(pool),
    'operator.shipments': shipmentRead(false),
    'operator.shipment': shipmentRead(true),
    'account.invoice': async (payload, context) => {
      const accountRef = context.actor.principalRef;
      if (!accountRef || !context.actor.customerRef) return refused('customer_session_required');
      const invoice = accountSchemas.invoiceInput.safeParse(payload);
      if (!invoice.success) return refused('starter_input_invalid');
      const { orderRef, documentRef } = invoice.data;
      const sandbox = createCapturedPostgresInvoiceProvider(pool, context.config.documents.sandbox);
      const access = createInvoiceAccess({ accountHistory: createPostgresInvoiceAccountHistory(pool), artifacts: sandbox.artifacts });
      const request = { accountRef, orderId: orderRef };
      if (documentRef === undefined) {
        const value = await access.history(request);
        return value.kind === 'found' ? { ok: true, value: { ...value,
          buyerSnapshot: await createPostgresBillingInvoiceStore(pool).readCapturedBuyer(orderRef) } } : refused(`starter_invoice_${value.kind}`);
      }
      const value = await access.download({ ...request, documentRef });
      return value.kind === 'downloaded' ? { ok: true, value: { contentType: value.contentType,
        fileName: value.fileName, base64: Buffer.from(value.content).toString('base64') } }
        : refused(`starter_invoice_${value.kind}`);
    },
    'operator.invoice': async (payload, context) => {
      // Human authorization precedes even the order-existence query. Guest
      // orders retain their null customer principal in the local summary.
      if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
      const input = operatorSchemas.invoiceInput.safeParse(payload);
      if (!input.success) return refused('starter_input_invalid');
      const db = await pool.connect();
      let committed = false;
      try {
        await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        const value = await readOperatorInvoiceSummary(db, input.data.orderRef);
        await db.query('COMMIT');
        committed = true;
        return value.kind === 'found' ? { ok: true, value: value.summary } : refused(`starter_invoice_${value.kind}`);
      } catch {
        return refused('starter_invoice_unknown');
      } finally {
        try { if (!committed) await db.query('ROLLBACK'); } finally { db.release(); }
      }
    },
  };
}

type AccountPolicy = Parameters<typeof createCustomerAccountMutationSchemas>[0];

// Upgrades preserve the merchant's owned module. Older stores export only the fixed policy.
export function accountPolicyForMarket(country: string, owned: {
  customerAccountPolicy: AccountPolicy;
  accountPolicyForMarket?: (country: string) => AccountPolicy;
} = acquisitionPolicy): AccountPolicy {
  return typeof owned.accountPolicyForMarket === 'function' ? owned.accountPolicyForMarket(country) : owned.customerAccountPolicy;
}

/** Narrow account and operator bindings; installed ports own writes and receipts. */
export function composePortalCapabilities(pool: Pool, authorizeOperator: (context: ActionContext) => Promise<boolean>, keyring?: PromotionAcceptanceKeyring,
  capture = createPrivateCapture()): ApplicationBindings['actions'] {
  const account = (correction: boolean): ActionBinding => async (payload, context) => {
    const { principalRef, customerRef } = context.actor;
    if (!principalRef || !customerRef) return refused('customer_session_required');
    // Reject caller-supplied identity and command keys rather than silently replacing them.
    const request = correction ? accountSchemas.invoiceCorrectionInput : accountSchemas.profileInput;
    const declared = request.safeParse(payload);
    if (!declared.success) return refused('starter_input_invalid');
    const { locale: _locale, ...fields } = declared.data;
    const input = { ...fields, idempotencyKey: context.commandKey };
    const mutationSchemas = createCustomerAccountMutationSchemas(accountPolicyForMarket(context.config.market.country));
    const port = createPostgresCustomerAccountMutationPort(pool, { principalId: principalRef, clientId: customerRef }, mutationSchemas, () => new Date().toISOString());
    // Intentionally separate native calls: profile writes and account-event append are not atomic.
    let value;
    if (correction) {
      const parsed = mutationSchemas.correctionRequest.safeParse(input);
      if (!parsed.success) return refused('starter_input_invalid');
      const { invoiceId, reason, requestedFields, note } = parsed.data;
      return submitRequest(pool, context, 'invoice', invoiceId, {
        details: { reason, requestedFields: requestedFields ?? [], note: note ?? null },
        write: db => createPostgresCustomerAccountMutationPort(db, { principalId: principalRef, clientId: customerRef },
          mutationSchemas, () => new Date().toISOString()).requestInvoiceCorrection(principalRef, parsed.data),
      });
    } else {
      const parsed = mutationSchemas.profileRequest.safeParse(input);
      if (!parsed.success) return refused('starter_input_invalid');
      value = await port.updateProfile(principalRef, parsed.data);
    }
    return value ? { ok: true, value } : refused(correction ? 'starter_invoice_not_found' : 'customer_session_required');
  };
  const mutation = (replacement: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
    const parsed = (replacement ? operatorSchemas.replacementInput : operatorSchemas.cancelFulfillmentInput).safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const stock = { providerRef: context.config.purchase.stock.providerRef,
      stockSourceKey: `starter-demo:${context.config.id}` };
    const base = { actorUserId: context.actor.operatorRef, idempotencyKey: context.commandKey, metadata: { source: 'operator_ui' } };
    try {
      const input = parsed.data;
      const db = await pool.connect();
      let committed = false;
      try {
        await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
        if ('shipmentRef' in input && await preparedForSubscription(db, input.shipmentRef)) return refused('starter_fulfillment_subscription_parcel');
        const port = createPostgresFulfillmentOperatorPort(db, stock);
        // Compare the recorded effect under the native command's locks. The
        // same evidence survives a lost response and later changes to the order.
        const value = 'orderRef' in input ? await port.requestReplacementShipment({ ...base, orderId: input.orderRef, reason: input.reason })
          : await port.cancelCommerceFulfillmentOrder({ ...base, fulfillmentOrderId: input.shipmentRef, reason: input.reason });
        if ('orderRef' in input) {
          if (input.expectedShipmentRef && (!('replacement' in value)
            || value.replacement.replacesFulfillmentOrderId !== input.expectedShipmentRef.toLowerCase()))
            return refused('starter_fulfillment_stale_parcel');
        } else {
          const { rows: [effect] } = await db.query(`SELECT payload->'providerCancellationConfirmed' AS order_cancelled
            FROM public.fulfillment_shipment_operations WHERE shipment_id=$1 AND operation_type='shipment_cancelled'
            ORDER BY occurred_at DESC,id DESC LIMIT 1`, [input.shipmentRef]);
          if (effect?.order_cancelled !== (input.scope === 'order')) return refused('starter_fulfillment_stale_parcel');
        }
        await db.query('COMMIT');
        committed = true;
        return { ok: true, value, replayed: value.replayed };
      } finally {
        try { if (!committed) await db.query('ROLLBACK'); } finally { db.release(); }
      }
    } catch (error) {
      if (error instanceof CommerceFulfillmentConflictError) {
        const detail = error.details as { reason?: unknown } | undefined;
        return refused(typeof detail?.reason === 'string' ? `starter_fulfillment_${detail.reason}` : 'starter_fulfillment_conflict');
      }
      throw error;
    }
  };
  const firstParcel: ActionBinding = async (payload, context) => {
    if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
    const parsed = operatorSchemas.prepareShipmentInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const db = await pool.connect();
    let committed = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // The database copies the type of the port to the parcel, so an operator prepares one only on a manual port.
      const { rows: [manual] } = await db.query('SELECT provider_type FROM public.fulfillment_ports WHERE port_key=$1', [manualFulfillmentPort]);
      if (manual && manual.provider_type !== 'manual') return refused('starter_fulfillment_port_not_routable');
      // Lock the target order FOR UPDATE before any metadata write so fulfillment_operator_create_order
      // never upgrades a FOR NO KEY UPDATE lock, and skip writing if this commandKey already created a parcel.
      await db.query('SELECT id FROM public.commerce_orders WHERE id = $1::uuid FOR UPDATE', [parsed.data.orderRef]);
      await db.query(`UPDATE public.commerce_orders o
        SET metadata = o.metadata || jsonb_build_object('selectedDelivery', $2::jsonb)
        WHERE o.id = $1::uuid AND o.status IN ('paid', 'fulfillment_pending')
          AND NOT (o.metadata ? 'selectedDelivery')
          AND o.metadata#>'{runtimeFinalize,selectedDelivery}' IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.fulfillment_shipments s
            WHERE s.order_id = o.id OR s.create_idempotency_key = $3)`, [
        parsed.data.orderRef,
        JSON.stringify({ providerKind: context.config.purchase.stock.providerRef, carrierKind: 'manual', service: 'standard', deliveryKind: 'courier' }),
        context.commandKey,
      ]);
      const port = createPostgresFulfillmentCommerceMutationPort(db, { portKey: manualFulfillmentPort,
        providerRef: context.config.purchase.stock.providerRef, stockSourceKey: `starter-demo:${context.config.id}` });
      // An order that already has a first parcel answers with that parcel.
      const value = await port.createCommerceFulfillmentOrder({ actorUserId: context.actor.operatorRef,
        idempotencyKey: context.commandKey, orderId: parsed.data.orderRef });
      if (!('replayed' in value)) return refused('starter_fulfillment_conflict');
      // Only commit a fresh creation; rolling back a replay guarantees zero side effects on any foreign order.
      if (!value.replayed) {
        await db.query('COMMIT');
        committed = true;
      }
      return { ok: true, value, replayed: value.replayed };
    } catch (error) {
      if (error instanceof CommerceFulfillmentConflictError) {
        const detail = error.details as { reason?: unknown } | undefined;
        return refused(typeof detail?.reason === 'string' ? `starter_fulfillment_${detail.reason}` : 'starter_fulfillment_conflict');
      }
      if (error instanceof Error && /^fulfillment_port_not_(?:registered|routable)$/u.test(error.message)) return refused(`starter_${error.message}`);
      throw error;
    } finally {
      try { if (!committed) await db.query('ROLLBACK'); } finally { db.release(); }
    }
  };
  const releaseRenewalHold: ActionBinding = async (payload, context) => {
    if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
    const parsed = operatorSchemas.releaseRenewalHoldInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { orderRef, note } = parsed.data;
    const db = await pool.connect();
    let committed = false;
    try {
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      // One decision per order: preparing a parcel locks the order too, so either this call sees the parcel or the parcel
      // waits for this answer. Admission locks the first subscription of an order, then the others, then the order.
      await db.query(`SELECT s.id FROM public.subscriptions s WHERE s.id IN (SELECT subscription_id
          FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1)
        ORDER BY EXISTS(SELECT 1 FROM public.commerce_orders o JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
          WHERE o.id=$1 AND c.subscription_id=s.id) DESC, s.id FOR UPDATE OF s`, [orderRef]);
      await db.query('SELECT id FROM public.commerce_orders WHERE id=$1 FOR UPDATE', [orderRef]);
      const answer = (released: number, replayed: boolean) => ({ ok: true as const, value: { orderRef: orderRef.toLowerCase(), released }, replayed });
      // A key covers what waited when it first succeeded. A renewal that is held later needs a new decision.
      const { rows: [prior] } = await db.query(`SELECT (metadata->'releaseCommands'->$2::text->>'released')::int AS released
        FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1 AND metadata->'releaseCommands' ? $2::text LIMIT 1`,
      [orderRef, context.commandKey]);
      if (prior) return answer(prior.released, true);
      const { rows: [parcel] } = await db.query(`SELECT 1 FROM public.fulfillment_shipments s JOIN public.commerce_orders o ON o.id=s.order_id
        WHERE o.id=$1 AND o.subscription_cycle_id IS NOT NULL AND s.delivered_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM public.fulfillment_shipments r WHERE r.replaces_shipment_id=s.id) LIMIT 1`, [orderRef]);
      if (parcel) return refused('starter_renewal_hold_parcel_undelivered');
      const { rows } = await db.query(`SELECT id, state, metadata ? 'manualResolution' AS by_operator
        FROM public.subscription_delivery_alignment_cases WHERE predecessor_order_id=$1 ORDER BY subscription_id`, [orderRef]);
      const waiting = rows.filter(row => ['protected', 'manual_review'].includes(row.state));
      const ended: string[] = [];
      for (const { id } of waiting) {
        const { rows: [{ result }] } = await db.query("SELECT public.subscription_delivery_alignment_resolve_case($1,'operator_confirmed',$2) AS result",
          [id, `${note} (operator ${context.actor.operatorRef})`]);
        if (result.resolved) ended.push(id);
      }
      // Only an earlier release by an operator makes this call a repeat. A delivery or a later paid cycle also ends a wait.
      const recordOn = ended.length ? ended : rows.filter(row => row.state === 'released' && row.by_operator).map(row => row.id);
      if (!recordOn.length) return refused('starter_renewal_hold_not_found');
      // One case can hold the answers of several commands, so add this key to the others.
      const { rowCount } = await db.query(`UPDATE public.subscription_delivery_alignment_cases SET metadata=metadata || jsonb_build_object('releaseCommands',
          coalesce(metadata->'releaseCommands','{}') || jsonb_build_object($2::text, jsonb_build_object('released',$3::int))) WHERE id=ANY($1::uuid[])`,
      [recordOn, context.commandKey, ended.length]);
      if (!rowCount) throw new Error('starter_renewal_release_not_recorded');
      await db.query('COMMIT');
      committed = true;
      return answer(ended.length, !ended.length);
    } finally {
      try { if (!committed) await db.query('ROLLBACK'); } finally { db.release(); }
    }
  };
  return {
    'account.support': customerSupport(pool),
    'account.profile': account(false), 'account.invoiceCorrection': account(true),
    'operator.replacement': mutation(true), 'operator.cancelFulfillment': mutation(false),
    'operator.prepareShipment': firstParcel, 'operator.releaseRenewalHold': releaseRenewalHold,
    'operator.paymentLink': async (payload, context) => {
      if (!context.actor.operatorRef || !await authorizeOperator(context)) return refused('operator_required');
      const parsed = operatorSchemas.paymentLinkInput.safeParse(payload);
      // Keep the starter's original coercive admission and the native handler's typed delivery refusal.
      if (!parsed.success || !['copy', 'email'].includes(String(parsed.data.delivery))) return refused('starter_input_invalid');
      const response: { result: Awaited<ReturnType<ActionBinding>> } = { result: refused('starter_payment_link_unavailable') };
      const store = createPostgresOperatorCheckoutLinkStore(pool);
      let contactRefusal: LinkContactRefusal | undefined;
      const handler = createAdminCheckoutPaymentLinkHandler<typeof response>({
        authorizeAdmin: async () => ({ ok: true, userId: context.actor.operatorRef!, isMachineActor: false }),
        respond: portalResponder, orderPort: { getRecoveryOrder: ({ orderId }) => readRecoveryOrder(pool, orderId) },
        tokenStore: { ...store, async recordReceipt(receipt) {
          // The next step revokes every earlier link, so an undeliverable mail is refused before it.
          if (receipt.outcome === 'admitted' && receipt.emailRequested) {
            contactRefusal = await mailedLinkRefusal(pool, capture, receipt.orderId);
            if (contactRefusal) throw new Error(contactRefusal);
          }
          await store.recordReceipt(receipt);
        } }, policy: checkoutLinkPolicy,
        async validateRecreate(order) {
          try {
            // The buyer gets no new price without this address. The earlier links stay when the new one would lead nowhere.
            const email = await originalCheckoutEmail(pool, order.orderId, capture);
            if (!email) {
              contactRefusal = await mailedLinkRefusal(pool, capture, order.orderId);
              return false;
            }
            const frozen = order.quoteSnapshot as CreateQuoteResponse;
            const mode = order.mode === 'subscription_cycle' ? 'subscription' : 'one_time';
            const fresh = await createNativeQuoteService(pool, installedAcquisitionPredecessors(), keyring).quote({
              email, configuration: context.config.id, country: context.config.market.country,
              ...(mode === 'subscription' ? { acquisitionCapability: 'subscription-acquisition.v1' } : {}),
              cart: { schemaVersion: 1, configuration: context.config.id, mode, cadenceDays: order.cadenceDays,
                lines: frozen.quote.lines.map(line => ({ sku: line.sku, quantity: line.quantity })) },
            }, context);
            if (!isInclusiveQuoteSnapshot(fresh.snapshot)) return false;
            return quotesMatchForRecovery(orderedRecoveryQuote(frozen), orderedRecoveryQuote(fresh.snapshot));
          } catch { return false; }
        },
      });
      await handler({ method: 'POST', body: { orderId: parsed.data.orderRef, delivery: parsed.data.delivery } }, response);
      return contactRefusal ? refused(contactRefusal) : response.result;
    },
  };
}

/** No raw driver diagnostics or private bearer values become error messages. */
export const portalResponder = {
  sendMethodNotAllowed(res: { result: Awaited<ReturnType<ActionBinding>> }) { res.result = refused('method_not_allowed'); },
  sendBffSuccess(res: { result: Awaited<ReturnType<ActionBinding>> }, value: unknown) { res.result = { ok: true, value }; },
  sendBffError(res: { result: Awaited<ReturnType<ActionBinding>> }, code: string, _message: string, options?: { details: unknown }) {
    const details = options?.details as { reason?: unknown } | undefined;
    res.result = refused(typeof details?.reason === 'string' ? `starter_checkout_${details.reason}` : `starter_checkout_${code.toLowerCase()}`);
  },
};

async function readRecoveryOrder(pool: Pool, id: string): Promise<OperatorCheckoutLinkOrder | null> {
  const row = (await pool.query(`SELECT o.*,c.email,c.first_name,a.id AS activation_id,a.cadence_days,
    i.id AS intent_id,i.status AS intent_status FROM public.commerce_orders o JOIN public.clients c ON c.id=o.client_id
    LEFT JOIN public.subscription_activations a ON a.order_id=o.id
    LEFT JOIN LATERAL (SELECT id,status FROM public.commerce_settlement_intents WHERE order_id=o.id ORDER BY created_at DESC,id DESC LIMIT 1) i ON true
    WHERE o.id=$1::uuid`, [id])).rows[0];
  if (!row) return null;
  let destinationId: string | null = null;
  try { destinationId = (await createPostgresDestinationPort(pool).read('order', row.id)).destinationId; }
  catch (error) { if (!(error instanceof Error) || error.message !== 'commerce_destination_unavailable') throw error; }
  return { orderId: row.id, orderRef: row.id, orderNumber: row.source_order_ref ?? row.id, clientId: row.client_id,
    status: row.status, mode: row.activation_id ? 'subscription_cycle' : 'one_time_order', totalMinor: Number(row.total_amount_minor),
    currency: row.currency_code, cadenceDays: row.cadence_days ?? null, createdAt: new Date(row.created_at).toISOString(),
    customerEmail: row.email, customerName: row.first_name, paymentIntentId: row.intent_id ?? null,
    paymentIntentStatus: row.intent_status ?? null, subscriptionId: row.activation_id ?? null,
    subscriptionCycleId: row.subscription_cycle_id, shippingAddressId: destinationId,
    quoteSnapshot: row.metadata?.quoteSnapshot, technicallyExpired: row.status === 'expired' || row.metadata?.subscriptionActivation === 'abandoned' };
}


/** JSON object key order is not commercial data. Preserve all values and array ordering. */
function orderedRecoveryQuote(snapshot: CreateQuoteResponse): CreateQuoteResponse {
  const order = (value: unknown): unknown => Array.isArray(value) ? value.map(order)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, order(item)])) : value;
  return order(JSON.parse(JSON.stringify(snapshot))) as CreateQuoteResponse;
}

/** Human admission and Commerce resolution are repeated before every native invocation, including replay. */
export function composeOrderHolds(pool: Pool, authorize: (context: ActionContext) => Promise<boolean>): ApplicationBindings['actions'] {
  const action = (release: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorize(context)) return { ok: false, code: 'operator_required' };
    const parsed = (release ? operatorSchemas.releaseInput : operatorSchemas.holdInput).safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const input = parsed.data;
    if ('reason' in input && !context.config.orderControls.holdReasons.some(choice => choice.code === input.reason)) return refused('starter_input_invalid');
    const actor = await createPostgresCommerceOmsControlPlane(pool).resolveOperator(context.actor.operatorRef);
    if (!actor) return { ok: false, code: 'operator_required' };
    const common = { actorUserId: actor, idempotencyKey: context.commandKey, note: input.note };
    try {
      const port = createPostgresCommerceOmsPort(pool);
      const value = 'holdRef' in input ? await port.releaseHold({ ...common, holdId: input.holdRef.toLowerCase() })
        : await port.createHold({ ...common, orderId: input.orderRef.toLowerCase(), reason: input.reason as Parameters<typeof port.createHold>[0]['reason'] });
      return { ok: true, value, replayed: value.replayed };
    } catch (error) {
      if (error instanceof CommerceOmsConflictError) return { ok: false, code: 'starter_order_hold_conflict' };
      throw error;
    }
  };
  return { 'operator.hold': action(false), 'operator.release': action(true) };
}

/** Host confirmation and human identity precede the package-owned order transitions. */
export function composeOrderTransitions(pool: Pool, authorize: (context: ActionContext) => Promise<boolean>): ApplicationBindings['actions'] {
  const action = (refund: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorize(context)) return refused('operator_required');
    const input = operatorSchemas.orderTransitionInput.safeParse(payload);
    if (!input.success) return refused('starter_input_invalid');
    const actor = await createPostgresCommerceOmsControlPlane(pool).resolveOperator(context.actor.operatorRef);
    if (!actor) return refused('operator_required');
    try {
      const port = createPostgresCommerceOmsPort(pool);
      const request = { idempotencyKey: context.commandKey, reason: input.data.reason, orderId: input.data.orderRef.toLowerCase(), actorUserId: actor };
      const value = refund ? await port.markRefunded(request) : await port.cancelOrder(request);
      return { ok: true, value, replayed: value.replayed };
    } catch (error) {
      if (error instanceof CommerceOmsConflictError) return refused('starter_order_transition_conflict');
      return refused('starter_order_transition_unavailable');
    }
  };
  return { 'operator.cancelUnpaid': action(false), 'operator.externalRefund': action(true) };
}

/** Native return intent only; identity and configured reasons belong to this host. */
export function composeReturnCapabilities(pool: Pool, authorize: (context: ActionContext) => Promise<boolean>): ApplicationBindings['actions'] {
  const port = createPostgresCommerceReturnsPort(pool);
  const request: ActionBinding = async (payload, context) => {
    if (!context.actor.principalRef || !context.actor.customerRef) return refused('customer_session_required');
    const envelope = accountSchemas.returnEnvelope.safeParse(payload);
    if (!envelope.success) return refused('starter_input_invalid');
    let reasons: readonly string[];
    if (resolvePolicyAuthority(context.config) === 'database') {
      try {
        reasons = (await readCommerceReturnReasonsPolicy(pool)).reasons;
      } catch {
        return refused('starter_return_unavailable');
      }
    } else {
      reasons = context.config.returns.reasons.map(choice => choice.code);
    }
    if (!reasons.length) return refused('starter_return_unavailable');
    const schema = createCommerceReturnsSchemas(reasons as [string, ...string[]]).returnRequestCreateSchema;
    const parsed = schema.safeParse({ ...envelope.data, orderId: envelope.data.orderRef, idempotencyKey: context.commandKey });
    if (!parsed.success) return refused('starter_input_invalid');
    try {
      const value = await port.createRequest({ ...parsed.data, requestedBy: context.actor.principalRef });
      return { ok: true, value, replayed: value.replayed };
    } catch { return refused('starter_return_refused'); }
  };
  const decision = (approve: boolean): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorize(context)) return refused('operator_required');
    const approval = approve ? operatorSchemas.returnApproveInput.safeParse(payload) : undefined;
    const parsed = approval ?? operatorSchemas.returnRejectInput.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const actorUserId = await createPostgresCommerceOmsControlPlane(pool).resolveOperator(context.actor.operatorRef);
    if (!actorUserId) return refused('operator_required');
    try {
      const input = parsed.data;
      const request = { returnRequestId: input.returnRef, adminNote: input.adminNote,
        idempotencyKey: context.commandKey, actorUserId };
      const value = approval?.success
        ? await port.approve({ ...request, refundMode: approval.data.refundMode, refundAmountCents: approval.data.refundAmountCents })
        : await port.reject(request);
      return { ok: true, value, replayed: value.replayed };
    } catch { return refused('starter_return_refused'); }
  };
  return { 'return.request': request, 'operator.returnApprove': decision(true), 'operator.returnReject': decision(false) };
}


/** Human-admin evidence only. Native commands own the READ COMMITTED transaction's effects. */
export function composeShipmentCapabilities(pool: Pool, authorize: (context: ActionContext) => Promise<boolean>): ApplicationBindings['actions'] {
  const command = (kind: 'label' | 'handoff' | 'tracking'): ActionBinding => async (payload, context) => {
    if (!context.actor.operatorRef || !await authorize(context)) return refused('operator_required');
    const schema = kind === 'label' ? operatorSchemas.labelInput : kind === 'handoff' ? operatorSchemas.handoffInput : operatorSchemas.deliveryInput;
    const parsed = schema.safeParse(payload);
    if (!parsed.success) return refused('starter_input_invalid');
    const { locale: _locale, shipmentRef, confirmed: _confirmed, ...input } = parsed.data;
    type Response = { result: Awaited<ReturnType<ActionBinding>> };
    const response: Response = { result: refused('starter_shipment_unavailable') };
    const respond = {
      sendMethodNotAllowed(res: Response) { res.result = refused('method_not_allowed'); },
      sendBffSuccess(res: Response, value: unknown) { res.result = { ok: true, value,
        ...(value && typeof value === 'object' && 'replayed' in value && typeof value.replayed === 'boolean' ? { replayed: value.replayed } : {}) }; },
      sendBffError(res: Response, code: string, _message: string, options?: { details: unknown }) {
        const detail = options?.details as { reason?: unknown } | undefined;
        const reason = typeof detail?.reason === 'string' && /^[a-z_]+$/.test(detail.reason) ? detail.reason : 'conflict';
        res.result = refused(code === 'BAD_REQUEST' ? 'starter_input_invalid'
          : code === 'CONFLICT' ? `starter_shipment_${reason}` : 'starter_shipment_unavailable');
      },
    };
    // Public handlers validate before the lazy port opens a connection. The host
    // admission above is fresh for this invocation, including native receipt replay.
    let db: import('pg').PoolClient | undefined;
    const port = async () => {
      db = await pool.connect();
      await db.query('BEGIN ISOLATION LEVEL READ COMMITTED');
      return createPostgresFulfillmentShipmentCommandPort(db);
    };
    // Handler ports are synchronous factories; validate in the public handler,
    // and acquire the transaction only inside the selected mutation method.
    const fulfillmentPort = {
      async recordCommerceFulfillmentLabel(request: Parameters<ReturnType<typeof createPostgresFulfillmentShipmentCommandPort>['recordCommerceFulfillmentLabel']>[0]) {
        return (await port()).recordCommerceFulfillmentLabel(request);
      },
      async handOffCommerceFulfillmentOrder(request: Parameters<ReturnType<typeof createPostgresFulfillmentShipmentCommandPort>['handOffCommerceFulfillmentOrder']>[0]) {
        return (await port()).handOffCommerceFulfillmentOrder(request);
      },
      async recordCommerceFulfillmentTrackingEvent(request: Parameters<ReturnType<typeof createPostgresFulfillmentShipmentCommandPort>['recordCommerceFulfillmentTrackingEvent']>[0]) {
        return (await port()).recordCommerceFulfillmentTrackingEvent(request);
      },
    };
    const deps = { respond, fulfillmentPort, authorizeAdmin: async () => ({ ok: true as const, userId: context.actor.operatorRef! }) };
    const handler = kind === 'label' ? createAdminCommerceFulfillmentRecordLabelHandler(deps)
      : kind === 'handoff' ? createAdminCommerceFulfillmentHandOffHandler(deps) : createAdminCommerceFulfillmentTrackingEventHandler(deps);
    try {
      await handler({ method: 'POST', query: {}, body: { ...input, fulfillmentOrderId: shipmentRef, idempotencyKey: context.commandKey } }, response);
      if (db && kind !== 'tracking' && response.result.ok && !response.result.replayed) {
        // The native command already holds the parcel. Lock its order next,
        // like replacement, then read the holds after any waiting writer commits.
        await db.query(`SELECT o.id FROM public.commerce_orders o JOIN public.fulfillment_shipments s ON o.id=s.order_id
          WHERE s.id=$1 FOR UPDATE OF o`, [shipmentRef]);
        const blocked = await db.query(`SELECT 1 FROM public.commerce_order_holds h
          JOIN public.fulfillment_shipments s ON s.order_id=h.order_id
          WHERE s.id=$1 AND h.status='active' LIMIT 1`, [shipmentRef]);
        if (blocked.rows.length) return refused('starter_fulfillment_active_hold');
      }
      if (db) await db.query(response.result.ok ? 'COMMIT' : 'ROLLBACK');
      return response.result;
    } finally {
      if (db) { try { await db.query('ROLLBACK'); } finally { db.release(); } }
    }
  };
  return { 'operator.label': command('label'), 'operator.handoff': command('handoff'), 'operator.delivery': command('tracking') };
}


function billingTaxPolicyForCountry(country?: string) {
  const normalizedCountry = country?.trim().toUpperCase();
  if (normalizedCountry === 'US') {
    return {
      normalizeTaxId: (value: string) => value.replace(/\D/g, '') || null,
      isValidTaxId: (value: string) => /^\d{9}$/.test(value),
    };
  }
  return billingTaxPolicy;
}

/** The native port rechecks the session principal/client pair on every billing read. */
function scopedBilling(pool: Pool, scope: { principalId: string; clientId: string }, country?: string) {
  const tax = billingTaxPolicyForCountry(country);
  const port = createPostgresCustomerBillingProfilePort(pool, scope, { tax, now: () => new Date().toISOString() });
  const profiles = async (clientId: string) => {
    if (clientId !== scope.clientId) throw new Error('starter_account_owner_required');
    const book = await port.listBillingProfiles(scope.principalId);
    if (!book) throw new Error('starter_account_owner_required');
    return book.ordererProfiles;
  };
  return { port, tax,
    rows: async (id: string) => (await profiles(id)).map(row => ({ id: row.profileId, label: row.label, full_name: row.fullName,
      email: row.email, phone: row.phone, company_name: row.companyName, tax_id: row.taxId,
      company_verification_level: row.companyVerificationLevel, company_identity_source: row.companyIdentitySource,
      company_identity_evidence_hash: row.companyIdentityEvidenceHash, is_default: row.isDefault, created_at: row.createdAt, updated_at: row.updatedAt })),
    hints: async (id: string) => (await profiles(id)).map(row => ({ id: row.profileId, isDefault: row.isDefault })),
  };
}
export function composeAccountPreferences(pool: Pool): ApplicationBindings['actions'] {
  const action = (kind: 'billing' | 'defaults' | 'addresses' | 'payment' | 'delivery' | 'selection'): ActionBinding => async (payload, context) => {
    const { principalRef, customerRef } = context.actor;
    if (!principalRef || !customerRef) return refused('customer_session_required');
    const scope = { principalId: principalRef, clientId: customerRef };
    const billing = () => scopedBilling(pool, scope, context.config.market.country);
    try {
      if (kind === 'billing') {
        const parsed = accountSchemas.billingInput.safeParse(payload);
        if (!parsed.success) return refused('starter_input_invalid');
        const { locale: _locale, action: verb, ...input } = parsed.data;
        const response = { result: refused('starter_account_data_unavailable') as Awaited<ReturnType<ActionBinding>> };
        const scoped = billing();
        const handler = createCustomerBillingProfilesHandler({ port: scoped.port, tax: scoped.tax,
          authenticate: async () => ({ ok: true as const, userId: principalRef }), messages: { authentication: 'starter_account_data_unavailable',
            invalid: 'starter_input_invalid', unlinked: 'customer_session_required', failed: 'starter_account_data_unavailable', invalidResponse: 'starter_account_data_unavailable' } }, {
          ...portalResponder, sendBffError(res, code) { res.result = refused(code === 'BAD_REQUEST' ? 'starter_input_invalid'
            : code === 'FORBIDDEN' ? 'starter_billing_forbidden' : code === 'UNAUTHORIZED' ? 'customer_session_required' : 'starter_account_data_unavailable'); },
        });
        await handler({ method: verb === 'read' ? 'GET' : verb === 'delete' ? 'DELETE' : 'POST',
          body: { ...input, idempotencyKey: context.commandKey } }, response);
        return response.result;
      }
      if (kind === 'defaults') {
        const parsed = accountSchemas.defaultsInput.safeParse(payload);
        if (!parsed.success) return refused('starter_input_invalid');
        return { ok: true, value: await createPostgresCustomerPreferencePort(pool, scope, accountPreferencePolicy,
          { now: () => new Date().toISOString(), readOrdererHints: billing().hints }).getCustomerDefaultsSnapshot({ clientId: customerRef, checkoutKind: parsed.data.checkoutKind }) };
      }
      if (kind === 'selection') {
        // Do not parse the saved ID here: native admitted-key replay precedes that parsing.
        const parsed = accountSchemas.savedAddressInput.safeParse(payload);
        if (!parsed.success) return refused('starter_input_invalid');
        const { subscriptionRef, savedAddressId, reason, careRevision, savedUpdatedAt } = parsed.data;
        const selection = { actorId: principalRef, clientId: customerRef, subscriptionId: subscriptionRef,
          savedAddressId, idempotencyKey: context.commandKey, ...(reason === undefined ? {} : { reason }), now: new Date().toISOString() };
        const value = careRevision ? await careTransaction(pool)(async db => {
          const verifyAddress = await checkCareRevision(db, { ...selection, revision: careRevision, key: context.commandKey, checkCutoff: true,
            saved: { id: savedAddressId, updatedAt: savedUpdatedAt,
              requiresRegion: context.config.market.country === 'US' || context.config.purchase.taxBasis === 'tax_exclusive' } });
          const result = await createPostgresDestinationPort(db).selectSavedShippingAddress(selection);
          // The book can change independently of the subscription lock. A fresh
          // READ COMMITTED snapshot catches intervening edits before we commit.
          await verifyAddress?.();
          return result;
        }) : await createPostgresDestinationPort(pool).selectSavedShippingAddress(selection);
        return { ok: true, value, replayed: value.status === 'replayed' };
      }
      if (kind === 'addresses') {
        const declared = accountSchemas.addressesInput.safeParse(payload);
        if (!declared.success) return refused('starter_input_invalid');
        const { locale: _locale, action: verb, ...input } = declared.data;
        const validation = savedAddressValidation(context.config.market.country);
        const port = createPostgresCustomerSavedAddressPort(pool, scope, { validation, now: () => new Date().toISOString(),
          readOrdererProfiles: billing().rows, inUseMessage: 'Saved address is used by an active subscription' });
        const request = { ...input, idempotencyKey: context.commandKey };
        const book = verb === 'read' ? await port.getAddressBook(principalRef)
          : declared.data.action === 'delete' ? await port.deleteAddress(principalRef, { addressId: declared.data.addressId, idempotencyKey: context.commandKey })
            : await port.upsertAddress(principalRef, request as Parameters<typeof port.upsertAddress>[1]);
        return book ? { ok: true, value: { ...book, billingProfilesAvailable: true } } : refused('customer_session_required');
      }
      const request = kind === 'payment' ? accountSchemas.paymentPreferenceInput : accountSchemas.deliveryPreferenceInput;
      const declared = request.safeParse(payload);
      if (!declared.success) return refused('starter_input_invalid');
      const { locale: _locale, action: verb, ...input } = declared.data;
      const schemas = createCustomerPreferenceSchemas(accountPreferencePolicy);
      const port = createPostgresCustomerPreferencePort(pool, scope, accountPreferencePolicy,
        { now: () => new Date().toISOString(), readOrdererHints: billing().hints });
      let value;
      if (verb === 'read') value = kind === 'payment' ? await port.listPaymentPreferences(principalRef) : await port.listDeliveryPreferences(principalRef);
      else if (kind === 'payment') {
        const parsed = schemas.payment.safeParse(input);
        if (!parsed.success) return refused('starter_input_invalid');
        value = await port.upsertPaymentPreference(principalRef, parsed.data);
      } else {
        const parsed = schemas.delivery.safeParse(input);
        if (!parsed.success) return refused('starter_input_invalid');
        value = await port.upsertDeliveryPreference(principalRef, parsed.data);
      }
      return value === null ? refused('customer_session_required') : { ok: true, value: verb === 'read' ? { preferences: value } : { preference: value } };
    } catch (error) {
      if (error instanceof CareRefusal) return refused(error.message);
      if (error instanceof CustomerSavedAddressRefused) {
        return refused(error.code === 'address_invalid_input' ? 'starter_input_invalid' : `starter_${error.code}`);
      }
      const message = error instanceof Error ? error.message : '';
      if (error && typeof error === 'object' && 'code' in error && error.code === '22P02') return refused('starter_address_invalid');
      const reasons: Record<string, string> = { customer_self_service_invalid_address: 'address_invalid', customer_self_service_forbidden: 'subscription_forbidden',
        customer_self_service_not_found: 'subscription_not_found', customer_self_service_payment_blocked: 'payment_blocked',
        customer_self_service_invalid_idempotency_key: 'input_invalid' };
      return refused(reasons[message] ? `starter_${reasons[message]}` : 'starter_account_data_unavailable');
    }
  };
  return { 'account.billing': action('billing'), 'account.defaults': action('defaults'), 'account.addresses': action('addresses'), 'account.paymentPreference': action('payment'),
    'account.deliveryPreference': action('delivery'), 'subscription.savedAddress': action('selection') };
}
