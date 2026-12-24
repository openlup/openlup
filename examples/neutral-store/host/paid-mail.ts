import { reminderCapabilities, reminderSuppression } from './checkout-reminders.ts';
import { postPurchaseHandlers, postPurchaseEvents } from './post-purchase-mail.ts';
import { checkoutContact, contactColumns, contactOrder, linkContactRefusals, signedBody } from './order-mail.ts';
import { isPolish, resolveLocale as configuredLocale } from '../shared/locales.ts';
import { outboxCheckoutRecoveryEmailDescriptor, hashCheckoutRecoveryToken, createPostgresBuyerCheckoutLinkPort, createPostgresCheckoutRecoveryWaves, createPostgresOperatorCheckoutLinkStore, createOutboxCheckoutRecoveryEmailHandler, createOutboxCheckoutExpiredEmailHandler, createOutboxPaymentFailedEmailHandler } from '@openlup/platform/commerce/server';
import type { OrderPaymentLifecyclePort } from '@openlup/platform/commerce';
import { createPostgresPlatformJobRunLedger } from '@openlup/platform/job-ledger';
import { createCheckoutRecoveryWaveJob } from '@openlup/platform/composition';
import { withCheckoutRecoverySendEvidence } from '@openlup/platform/communications';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import { sandboxRecoveryPolicy, checkoutRecoverySchedule, checkoutWavePolicy } from '../owned/acquisition-policy.ts';
import { copy } from '../owned/copy.ts';
import { routes } from '../shared/routes.ts';
import { PLATFORM_EVENT_VOCABULARY } from '@openlup/core/outbox';
import type { SqlExecutor } from '@openlup/core/readiness';
import { readOutboxDispatchConfig, runOutboxDispatchWorker, uniqueRegistry } from '@openlup/outbox';
import { createPostgresOutboxStore } from '@openlup/outbox/postgres';
import { admitStoreJobs, ownOrderMail, refusedJob } from './job-admission.ts';
import { createOutboxDispatchRegistry, createOutboxOrderPaidEmailHandler } from '@openlup/platform/commerce/server';
import { OUTBOX_ORDER_PAID_TEMPLATE_SLUG, uuidFromOrderRef } from '@openlup/platform/commerce';
import type { OrderPaidLinesPort,
  OrderRecipientPort, TransactionalEmailPort } from '@openlup/platform/commerce';
import type { CommerceEmailRuntime } from '@openlup/platform/commerce/server';
import { resolveProp65Warning, type StoreConfig, type Locale } from '../shared/config.ts';
import { purchaseReceipt } from './acquisition-predecessors.ts';
import { purchaseLabel } from '../shared/offer.ts';
import { assertRenewalConfig } from '../shared/renewal-config.ts';
import { composeSizedPaidEmailNote } from './editor-mail.ts';
import type { EmailAuthorization, StoreEmailDelivery } from './email-delivery.ts';
import { createPaidMailArtifacts, paidMailKey, type PaidMailArtifactV1 } from './paid-mail-artifact.ts';
import { createPrivateCapture, type PrivateCapture } from './private-capture.ts';
import { resolveOrderDestinationSubdivision } from './us-exclusive-tax.ts';

// The installed trigger spells this differently from the single-l accounting event.
const cancellation = 'commerce.order.cancelled';
const knownEventTypes = [...PLATFORM_EVENT_VOCABULARY.map(entry => entry.eventType), cancellation, ...postPurchaseEvents];

export interface RenewalReceiptFormatInput {
  locale: Locale;
  orderId: string;
  subscriptionId: string;
  cadenceDays: number;
  items: readonly { name: string; quantity: number; lineTotalLabel: string }[];
  subtotalLabel: string | null;
  discountLabel: string | null;
  shippingLabel: string | null;
  taxLabel: string | null;
  subdivisionCode: string | null;
  totalLabel: string;
  nextCycleAt: string | null;
  publicOrigin: string;
  copy: {
    order: string;
    quantity: string;
    subtotal: string;
    discount: string;
    total: string;
    tax?: string;
  };
  parcelNote?: string | null;
  warnings?: readonly string[];
}

/** Pure formatter for MA/MC per-charge subscription renewal receipts. */
export function formatRenewalReceiptEmail(input: RenewalReceiptFormatInput): { subject: string; body: string } {
  const { locale, copy } = input;
  const pl = isPolish(locale);
  const subject = pl ? 'Potwierdzenie odnowienia subskrypcji' : 'Subscription renewal receipt';
  const taxCopy = copy.tax ?? (pl ? 'Podatek' : 'Sales tax');
  const taxHeading = input.subdivisionCode ? `${taxCopy} (${input.subdivisionCode})` : taxCopy;
  const cancelUrl = new URL(routes.account[locale], input.publicOrigin);
  cancelUrl.searchParams.set('sub', input.subscriptionId);
  cancelUrl.hash = 'subscriptions';
  const lines = [
    subject,
    pl
      ? `Opłata za cykliczne odnowienie subskrypcji (${input.subscriptionId}) — co ${input.cadenceDays} dni`
      : `Recurring subscription renewal charge (${input.subscriptionId}) — every ${input.cadenceDays} days`,
    `${copy.order}: ${input.orderId}`,
    ...input.items.map(item => `${item.name} — ${copy.quantity}: ${item.quantity} — ${item.lineTotalLabel}`),
  ];
  if (input.subtotalLabel != null) lines.push(`${copy.subtotal}: ${input.subtotalLabel}`);
  if (input.discountLabel != null) lines.push(`${copy.discount}: ${input.discountLabel}`);
  if (input.shippingLabel != null) {
    lines.push(`${pl ? 'Dostawa' : 'Shipping'}: ${input.shippingLabel}`);
  }
  if (input.taxLabel != null) lines.push(`${taxHeading}: ${input.taxLabel}`);
  lines.push(`${copy.total}: ${input.totalLabel}`);
  if (input.nextCycleAt) {
    lines.push(`${pl ? 'Następne zaplanowane odnowienie' : 'Next scheduled renewal'}: ${input.nextCycleAt}`);
  }
  lines.push(
    pl
      ? `Zarządzaj lub anuluj online jednym kliknięciem przed kolejnym obciążeniem: ${cancelUrl.href}`
      : `Manage or cancel online in 1 click before your next charge: ${cancelUrl.href}`,
  );
  if (input.parcelNote) lines.push(input.parcelNote);
  for (const warning of input.warnings ?? []) lines.push(warning);
  return { subject, body: lines.join('\n') };
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === 'string' && value !== '' ? value : null;
const amount = (value: unknown): number => {
  const result = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0) throw new Error('starter_paid_mail_money_unavailable');
  return result;
};
const refuse = async (): Promise<never> => { throw new Error('starter_paid_mail_method_not_selected'); };
// A renewal receipt carries the account management link; a first receipt names only the account page.
const isRenewalOrder = (metadata: Record<string, unknown>) =>
  metadata.source === 'subscription.renewal' || metadata.cycleSnapshot != null;
const receiptKind = (metadata: Record<string, unknown>) => isRenewalOrder(metadata) ? 'renewal_receipt' : 'order_paid';

/** The receipt port handles only paid events. Each post-purchase notice has its own binding. */
export function createPaidMailHost(input: { executor: SqlExecutor;
  /** Leaves the mail of another demo in the same database alone. */
  pool?: import('pg').Pool; config: StoreConfig; capture?: PrivateCapture; publicOrigin?: string; delivery?: StoreEmailDelivery }) {
  const { executor, config } = input;
  assertRenewalConfig(config.renewal, config.market.locales);
  const capture = input.capture ?? createPrivateCapture();
  const artifacts = createPaidMailArtifacts(capture);
  const notices = config.renewal.notices;
  const publicOrigin = input.publicOrigin ?? config.publicOrigin ?? 'http://127.0.0.1:4319';
  const resolveLocale = (country: string | null | undefined): Locale =>
    configuredLocale((country ? notices.countryLocales?.[country.toUpperCase()] : undefined) ?? notices.locale, config.market);
  const recipientPort: OrderRecipientPort = {
    async resolve(orderUuid) {
      const row = (await executor.query(`SELECT c.email,c.first_name,c.country FROM public.commerce_orders o
        JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1::uuid`, [orderUuid])).rows[0];
      if (!row || !text(row.email)) return null;
      return { email: String(row.email), firstName: text(row.first_name), country: text(row.country) };
    },
  };
  const linesFor = (selectLocale: (locale: Locale) => void): OrderPaidLinesPort => ({
    async read(orderUuid) {
      const order = (await executor.query(`SELECT o.currency_code,o.total_amount_minor,COALESCE(o.tax_minor,0) AS tax_minor,o.metadata,c.country,c.email,${contactColumns}
        FROM public.commerce_orders o ${contactOrder} JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1::uuid`, [orderUuid])).rows[0];
      if (!order || !text(order.currency_code)) return null;
      const rows = (await executor.query(`SELECT quantity,line_ordinal,source_line_ordinal,line_amount_minor,catalog_line_amount_minor,
        promotion_discount_allocated_minor FROM public.commerce_order_items
        WHERE order_id=$1::uuid ORDER BY line_ordinal`, [orderUuid])).rows;
      const metadata = record(order.metadata);
      const draft = record(metadata.orderDraftSnapshot);
      const cycleSnapshot = record(metadata.cycleSnapshot);
      const renewalLines = Array.isArray(record(cycleSnapshot.orderSnapshot).lines)
        ? (record(cycleSnapshot.orderSnapshot).lines as unknown[]) : [];
      const snapshots = Array.isArray(draft.lines) ? draft.lines : [];
      const accepted = purchaseReceipt(draft).purchaseLines;
      const original = await checkoutContact(capture, order, String(order.email), receiptKind(metadata));
      const locale = configuredLocale(original.locale ?? resolveLocale(text(order.country)), config.market);
      selectLocale(locale);
      const lines = rows.map(row => {
        const index = Number(row.source_line_ordinal ?? row.line_ordinal) - 1;
        const snapshot = record(snapshots[index]);
        const renewalLine = record(renewalLines[index]);
        const sku = text(snapshot.sku) ?? text(renewalLine.sku);
        const product = sku ? config.offer.products.find(item => item.sku === sku) : undefined;
        const item = accepted?.[index];
        if (accepted && (!item || item.sku !== sku)) throw new Error('starter_paid_mail_identity_unavailable');
        const label = text(snapshot.title) ?? text(snapshot.name) ?? product?.name[locale] ?? sku;
        return { label: item ? `${label} — ${purchaseLabel(item.mode, locale, item.cadenceDays)}` : label,
          quantity: Number(row.quantity),
          lineTotalMinor: amount(row.catalog_line_amount_minor ?? row.line_amount_minor) };
      });
      const persistedTax = amount(order.tax_minor ?? 0);
      const fallbackTax = draft.taxIncluded === false
        ? amount(record(record(draft.totals).taxTotal).amountMinor ?? 0) : 0;
      const taxMinor = persistedTax > 0 ? persistedTax : fallbackTax;
      return { currency: String(order.currency_code),
        subtotalMinor: lines.reduce((sum, line) => sum + line.lineTotalMinor, 0),
        discountMinor: rows.reduce((sum, row) => sum + amount(row.promotion_discount_allocated_minor ?? 0), 0)
          + amount(record(record(draft.totals).shippingDiscountGross).amountMinor ?? 0),
        ...(taxMinor > 0 ? { taxMinor } : {}),
        totalMinor: amount(order.total_amount_minor), lines };
    },
  });
  const emailPort: TransactionalEmailPort<Locale> = {
    async findExistingSend(template, eventId) {
      if (template !== OUTBOX_ORDER_PAID_TEMPLATE_SLUG) return refuse();
      const key = paidMailKey(eventId);
      const prior = await input.delivery?.read(key);
      if (prior) {
        if (prior.state === 'accepted') return true;
        throw new Error('starter_paid_mail_' + prior.state);
      }
      return await artifacts.read(key) !== null;
    },
    async sendOrderPaidConfirmation(send) {
      send.signal.throwIfAborted();
      const key = paidMailKey(send.outboxEventId);
      if (!await artifacts.read(key)) {
        const orderUuid = uuidFromOrderRef(send.orderId);
        const order = (await executor.query(`SELECT o.client_id,o.metadata,o.currency_code,${contactColumns},
          COALESCE((SELECT sum(a.amount_minor) FROM public.commerce_order_adjustments a
            WHERE a.order_id=o.id AND a.kind='shipping_charge'),0) AS shipping_minor
          FROM public.commerce_orders o ${contactOrder} JOIN public.clients c ON c.id=o.client_id
          WHERE o.id=$1::uuid AND c.email=$2 AND o.paid_at IS NOT NULL`, [orderUuid, send.to])).rows[0];
        if (!order?.client_id) throw new Error('starter_paid_mail_identity_unavailable');
        const metadata = record(order.metadata);
        const isRenewal = isRenewalOrder(metadata);
        const original = await checkoutContact(capture, order, send.to, receiptKind(metadata));
        const locale = configuredLocale(original.locale ?? send.locale ?? notices.locale, config.market), copy = notices.copy[locale].paid;
        const shippingLabel = formatCurrencyMinor(amount(order.shipping_minor), { currency: String(order.currency_code), locale });
        const draft = record(metadata.orderDraftSnapshot);
        const cycleSnapshot = record(metadata.cycleSnapshot);
        const draftLines = Array.isArray(draft.lines)
          ? draft.lines
          : Array.isArray(record(cycleSnapshot.orderSnapshot).lines)
            ? (record(cycleSnapshot.orderSnapshot).lines as unknown[]) : [];
        const warnings = [...new Set(draftLines.map(entry => {
          const line = record(entry);
          const direct = text(line.prop65Warning);
          if (direct) return direct;
          const sku = text(line.sku);
          const product = sku ? config.offer.products.find(item => item.sku === sku) : undefined;
          return resolveProp65Warning(product, locale);
        }).filter((value): value is string => value !== null))];
        const renewalOrder = isRenewal
          ? (await executor.query(`SELECT o.currency_code,o.renewal_operation_id,
            c.subscription_id,s.cadence_days,
            to_char(s.next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_cycle_at
            FROM public.commerce_orders o
            LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
            LEFT JOIN public.subscriptions s ON s.id=c.subscription_id
            WHERE o.id=$1::uuid`, [orderUuid])).rows[0]
          : undefined;
        let subject = copy.subject;
        let bodyText: string;
        if (!send.totals || (isRenewal && !text(renewalOrder?.subscription_id))) throw new Error('starter_paid_mail_identity_unavailable');
        if (isRenewal) {
          const subscriptionId = String(renewalOrder!.subscription_id);
          const subdivisionCode = await resolveOrderDestinationSubdivision(executor, orderUuid, subscriptionId).catch(() => null);
          const formatted = formatRenewalReceiptEmail({
            locale,
            orderId: send.orderId,
            subscriptionId,
            cadenceDays: Number(renewalOrder!.cadence_days ?? record(cycleSnapshot.templateSnapshot).cadenceDays ?? 0),
            items: send.items,
            subtotalLabel: send.totals?.subtotalLabel ?? null,
            discountLabel: send.totals?.discountLabel ?? null,
            shippingLabel,
            taxLabel: send.totals?.taxLabel ?? null,
            subdivisionCode,
            totalLabel: send.totals.totalLabel,
            nextCycleAt: text(renewalOrder!.next_cycle_at),
            publicOrigin,
            copy,
            parcelNote: send.parcelNote ?? null,
            warnings,
          });
          subject = formatted.subject;
          bodyText = formatted.body;
        } else {
          const taxCopy = (copy as { tax?: string }).tax ?? (isPolish(locale) ? 'Podatek' : 'Sales tax');
          const body = [copy.subject, `${copy.order}: ${send.orderId}`,
            ...send.items.map(item => `${item.name} — ${copy.quantity}: ${item.quantity} — ${item.lineTotalLabel}`)];
          if (send.totals?.subtotalLabel != null) body.push(`${copy.subtotal}: ${send.totals.subtotalLabel}`);
          if (send.totals?.discountLabel != null) body.push(`${copy.discount}: ${send.totals.discountLabel}`);
          body.push(`${isPolish(locale) ? 'Dostawa' : 'Shipping'}: ${shippingLabel}`);
          if (send.totals?.taxLabel != null) body.push(`${taxCopy}: ${send.totals.taxLabel}`);
          if (send.totals) body.push(`${copy.total}: ${send.totals.totalLabel}`);
          if (send.parcelNote) body.push(send.parcelNote);
          // A plain address without a token or an order number, so a corrected address may still receive this notice.
          body.push(`${isPolish(locale) ? 'Twoje konto: zaloguj się tym adresem e-mail' : 'Your account: sign in with this e-mail address'}: ${new URL(routes.account[locale], publicOrigin).href}`);
          for (const warning of warnings) body.push(warning);
          bodyText = body.join('\n');
        }
        send.signal.throwIfAborted();
        const message: PaidMailArtifactV1 = { schemaVersion: 1, kind: 'order_paid', messageKey: key,
          outboxEventId: send.outboxEventId, orderId: send.orderId, recipient: send.to,
          recipientReference: `client:${order.client_id}`, templateReference: `template:${OUTBOX_ORDER_PAID_TEMPLATE_SLUG}:${locale}`,
          locale, subject, body: signedBody(config, bodyText, locale) };
        const write = () => artifacts.writeOnce(key, message);
        if (!input.delivery) await write();
        else {
          const result = await input.delivery.send(message, write, send.signal);
          if (result.state !== 'accepted' && result.state !== 'captured') {
            return { ok: false, messageId: null, httpStatus: 0,
              providerError: 'starter_paid_mail_' + result.state, aborted: send.signal.aborted };
          }
        }
      }
      return { ok: true, messageId: key, httpStatus: 200, providerError: null, aborted: false };
    },
    sendReturnApprovedNotice: refuse, sendReturnRejectedNotice: refuse, sendOrderConfirmation: refuse,
    sendCheckoutRecovery: refuse, sendPaymentFailedNotice: refuse, sendCheckoutExpiredNotice: refuse,
    sendOrderCanceledNotice: refuse, sendOrderRefundedNotice: refuse, sendShipmentDispatchedNotice: refuse,
    sendShipmentDeliveredNotice: refuse, sendShipmentExceptionNotice: refuse,
  };
  // The installed formatter takes only amount and currency. Scope its locale to one dispatch
  // so concurrent orders cannot borrow each other's language, and dedupe still precedes all reads.
  const describeParcel = composeSizedPaidEmailNote(executor, config);
  const runtime: Pick<CommerceEmailRuntime<Locale>, 'resolveLocale' | 'parseOutboxPayload' | 'mapSendOutcome'> = {
    resolveLocale,
    parseOutboxPayload: (schema, payload) => {
      const parsed = schema.safeParse(payload);
      return parsed.success ? { ok: true, data: parsed.data }
        : { ok: false, outcome: { kind: 'discard', reason: 'invalid_payload' } };
    },
    mapSendOutcome: outcome => outcome.ok
      ? { kind: 'processed', detail: { email: input.delivery?.mode === 'test' ? 'accepted' : 'captured' } }
      : { kind: 'retry', reason: outcome.providerError ?? 'starter_paid_mail_unavailable' },
  };
  const confirmation = () => {
    let locale = resolveLocale(null);
    const linesPort = linesFor(selected => { locale = selected; });
    const paidRuntime: Parameters<typeof createOutboxOrderPaidEmailHandler<Locale>>[0]['runtime'] = {
      ...runtime, resolveLocale: () => locale, genericItemLabel: language => notices.copy[language].paid.item,
      formatMoney: (amountMinor, currency) => formatCurrencyMinor(amountMinor, { currency, locale }),
      presentPaidOrder: () => null,
    };
    return createOutboxOrderPaidEmailHandler({ runtime: paidRuntime, emailPort, recipientPort, linesPort, describeParcel });
  };
  const paid: ReturnType<typeof confirmation> = { ...confirmation(), async handle(row, signal) {
    // Only the canonical per-order producer can initiate a receipt, even with a second event ID.
    if (row.aggregate_type !== 'commerce_order' || row.payload.orderUuid !== row.aggregate_id
      || row.payload.orderId !== 'order_' + row.aggregate_id || row.idempotency_key !== 'order_paid_email:' + row.aggregate_id)
      return { kind: 'discard', reason: 'invalid_paid_order_event' };
    return confirmation().handle(row, signal);
  } };
  const postPurchase = input.delivery
    ? postPurchaseHandlers({ executor, config, capture, delivery: input.delivery, runtime, emailPort }) : [];
  const registry = createOutboxDispatchRegistry({ uniqueRegistry, fulfillmentEnabled: false,
    extraHandlers: [paid, ...postPurchase] });
  return { emailPort, registry, async run() {
    const mode = input.delivery?.mode;
    const store = createPostgresOutboxStore(executor);
    return runOutboxDispatchWorker({ store: input.pool ? ownOrderMail(input.pool, store, config) : store, registry,
      beforeBatch: async () => mode === 'disabled' || mode === 'unavailable'
        ? { allowed: false, reason: 'starter_paid_mail_' + mode } : { allowed: true },
      knownEventTypes,
      config: { ...readOutboxDispatchConfig({}), batchSize: config.renewal.batchLimit, softBudgetMs: 15_000 },
      logger: { warn: () => {}, error: () => {} } });
  } };
}

/** One bounded local checkout-recovery pass, using the installed job and outbox owners. */
/** Explicit installed stage wins; payloads without a stage keep the historical hour rule. */
export function checkoutRecoveryIsFinal(input: { reminderHours: number; stage?: 'first' | 'last' }): boolean {
  return input.stage === undefined ? input.reminderHours > 1 : input.stage === 'last';
}

export async function runCheckoutRecovery(input: { executor: import('pg').Pool; config: StoreConfig; publicOrigin: string;
  capture?: PrivateCapture; now?: string; enabled?: boolean; delivery?: StoreEmailDelivery }) {
  const { executor, config } = input, at = input.now ?? new Date().toISOString(), schedule = checkoutRecoverySchedule;
  const mode = input.delivery?.mode;
  if (mode === 'test' && !input.delivery?.testProfile) throw new Error('starter_checkout_mail_profile_required');
  const policy = { ...checkoutWavePolicy, profile: input.delivery?.testProfile ?? checkoutWavePolicy.profile };
  const enabled = input.enabled ?? schedule.enabled;
  const emailState = { ...(mode ? { emailMode: mode } : {}), ...(input.delivery?.issue ? { emailIssue: input.delivery.issue } : {}) };
  // A disabled pass asks nothing and does nothing.
  const admission = enabled ? await admitStoreJobs(executor, 'recurring') : { admitted: true as const };
  if (!admission.admitted) return { ...refusedJob(admission), enqueued: { ok: false as const, reason: admission.code }, ...emailState };
  const reminders = enabled ? await reminderCapabilities(executor, config, policy) : undefined;
  const waves = createPostgresCheckoutRecoveryWaves(executor, policy);
  const capture = input.capture ?? createPrivateCapture();
  const job = createCheckoutRecoveryWaveJob({ enabled: () => enabled,
    jobName: `starter-checkout:${config.id}`, leaseSeconds: schedule.leaseSeconds, batchSize: schedule.batchSize,
    async bind() { return { ledger: createPostgresPlatformJobRunLedger(executor, {
      releaseCorrelation: () => ({ artifact: 'local-candidate' }), defaultFailureReason: 'checkout_recovery_failed' }),
      enqueue: mode === 'disabled' || mode === 'unavailable'
        ? async () => ({ enqueued_1h: 0, enqueued_20h: 0 }) : waves.enqueue }; } });
  const enqueued = await job({ triggerKind: 'scheduler', invocationSource: 'local-demonstration' }, at);
  if ('skipped' in enqueued && enqueued.skipped || !enqueued.ok) return { enqueued, ...emailState };
  const expired = await waves.expire(schedule.batchSize, at);
  const initial = await waves.sweepInitial(schedule.batchSize, new Date(Date.parse(at) - schedule.initialTimeoutSeconds * 1000).toISOString(), at);
  const reconciled = await waves.reconcile(schedule.batchSize, at);
  const locale = (country: string | null | undefined): Locale =>
    configuredLocale((country ? config.renewal.notices.countryLocales?.[country.toUpperCase()] : undefined) ?? config.renewal.notices.locale, config.market);
  const recipients: OrderRecipientPort = { async resolve(id) {
    const row = (await executor.query(`SELECT c.email,c.first_name,c.country FROM public.commerce_orders o
      JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1::uuid`, [id])).rows[0];
    return row?.email ? { email: row.email, firstName: row.first_name, country: row.country } : null;
  } };
  const lifecycle: OrderPaymentLifecyclePort = { async read(id) {
    const row = (await executor.query(`SELECT o.status,o.metadata,i.status AS payment_status,i.updated_at
      FROM public.commerce_orders o LEFT JOIN LATERAL (SELECT status,updated_at FROM public.commerce_settlement_intents
      WHERE order_id=o.id ORDER BY updated_at DESC,id DESC LIMIT 1) i ON true WHERE o.id=$1::uuid`, [id])).rows[0];
    return row ? { orderStatus: row.status, hasPayment: row.payment_status === 'settled',
      paymentStatus: row.payment_status === 'settled' ? 'succeeded' : row.payment_status,
      paymentUpdatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      subscriptionActivationAbandoned: row.metadata?.subscriptionActivation === 'abandoned' } : null;
  } };
  const key = (eventId: string) => `checkout-mail:${eventId}`;
  const existing = async (eventId: string) => {
    const prior = await input.delivery?.read(key(eventId));
    if (prior && prior.state !== 'accepted') throw new Error('starter_checkout_mail_' + prior.state);
    return !!prior || await capture.read(key(eventId)) !== null;
  };
  type CheckoutNotice = 'checkout_recovery' | 'checkout_expired' | 'payment_failed' | 'order_cancelled';
  const send = async (send: { to: string; orderId: string; recoveryToken?: string | null; outboxEventId: string;
    locale?: Locale; signal: AbortSignal; linkSource?: string }, kind: CheckoutNotice, final = false, authorize?: EmailAuthorization) => {
    send.signal.throwIfAborted();
    const id = uuidFromOrderRef(send.orderId);
    const order = (await executor.query(`SELECT o.currency_code,o.total_amount_minor,i.channel_key,${contactColumns},
      (SELECT channel_key FROM public.commerce_settlement_intents WHERE order_id=root.id ORDER BY created_at,id LIMIT 1) AS contact_channel
      FROM public.commerce_orders o ${contactOrder} JOIN public.clients c ON c.id=o.client_id
      LEFT JOIN LATERAL (SELECT channel_key FROM public.commerce_settlement_intents WHERE order_id=o.id
        ORDER BY updated_at DESC,id DESC LIMIT 1) i ON true WHERE o.id=$1 AND c.email=$2
        AND ($3::text IS NULL OR EXISTS (SELECT 1 FROM public.commerce_checkout_recovery_tokens t
          WHERE t.order_id=o.id AND t.client_id=o.client_id AND t.token_hash=$3 AND t.revoked_at IS NULL
          AND t.expires_at>clock_timestamp()))`, [id, send.to, send.recoveryToken ? hashCheckoutRecoveryToken(send.recoveryToken) : null])).rows[0];
    if (!order) throw new Error('starter_checkout_mail_identity_changed');
    const original = await checkoutContact(capture, order, send.to, kind);
    if (send.recoveryToken && original.linkRefusal) return { ok: false, messageId: null, httpStatus: 0,
      providerError: original.linkRefusal, aborted: false };
    const language = configuredLocale(original.locale ?? send.locale ?? locale(null), config.market), selected = copy[language];
    const labels = config.renewal.notices.copy[language];
    if (send.recoveryToken && input.delivery?.mode === 'test') {
      if (original.origin !== input.publicOrigin) throw new Error('starter_checkout_mail_origin_unavailable');
      if (typeof original.channelKey !== 'string' || !original.channelKey.trim())
        throw new Error('starter_checkout_mail_channel_unavailable');
    }
    if (send.recoveryToken && original.channelKey && order.channel_key !== original.channelKey)
      throw new Error('starter_checkout_mail_identity_changed');
    const origin = typeof original.origin === 'string' ? original.origin : input.publicOrigin;
    const url = new URL(routes.completion[language], origin);
    if (send.recoveryToken) url.searchParams.set('token', send.recoveryToken);
    if (send.linkSource) url.searchParams.set('source', send.linkSource);
    const messageKey = key(send.outboxEventId);
    const subject = kind === 'order_cancelled' ? (isPolish(language) ? 'Zamówienie anulowane' : 'Order cancelled')
      : kind === 'payment_failed' ? selected.guidanceTitle : kind === 'checkout_expired' ? selected.checkoutExpiredSubject
        : final ? selected.checkoutFinalSubject : selected.checkoutFirstSubject;
    const body = signedBody(config, [subject, `${labels.paid.order}: ${send.orderId}`,
      `${labels.amount}: ${formatCurrencyMinor(amount(order.total_amount_minor), { currency: order.currency_code, locale: language })}`,
      ...(send.recoveryToken ? [kind === 'checkout_expired' ? selected.checkoutExpiredBody : selected.checkoutMailBody, url.href] : [])].join('\n'), language);
    const message = { schemaVersion: 1, kind, messageKey, outboxEventId: send.outboxEventId,
      templateReference: `template:${kind}:${language}`, orderId: send.orderId, recipient: send.to, locale: language,
      subject, body, recoveryUrl: send.recoveryToken ? url.href : null };
    const write = () => capture.writeOnce(messageKey, message);
    if (!input.delivery) {
      if (authorize && await authorize() !== true) return { ok: false, messageId: null, httpStatus: 0,
        providerError: 'checkout_suppressed', aborted: false };
      await write();
    } else {
      const result = await input.delivery.send(message, write, send.signal, authorize);
      if (result.state !== 'accepted' && result.state !== 'captured') return { ok: false, messageId: null,
        httpStatus: 0, providerError: 'starter_checkout_mail_' + result.state, aborted: send.signal.aborted };
    }
    return { ok: true, messageId: messageKey, httpStatus: 200, providerError: null, aborted: false };
  };
  const email: TransactionalEmailPort<Locale> = {
    findExistingSend: async (_template, eventId) => existing(eventId),
    sendCheckoutRecovery: refuse,
    sendCheckoutExpiredNotice: value => send(value, 'checkout_expired'),
    sendPaymentFailedNotice: value => send(value, 'payment_failed'),
    sendReturnApprovedNotice: refuse, sendReturnRejectedNotice: refuse, sendOrderConfirmation: refuse,
    sendOrderPaidConfirmation: refuse, sendOrderCanceledNotice: refuse,
    sendOrderRefundedNotice: refuse, sendShipmentDispatchedNotice: refuse, sendShipmentDeliveredNotice: refuse,
    sendShipmentExceptionNotice: refuse,
  };
  const runtime: Pick<CommerceEmailRuntime<Locale>, 'resolveLocale' | 'formatMoney' | 'parseOutboxPayload' | 'mapSendOutcome'> = {
    resolveLocale: locale, formatMoney: (amount, currency) => `${currency} ${amount}`,
    parseOutboxPayload: (schema, payload) => { const parsed = schema.safeParse(payload); return parsed.success
      ? { ok: true, data: parsed.data } : { ok: false, outcome: { kind: 'discard', reason: 'invalid_payload' } }; },
    // Another attempt cannot bring back a lost or changed contact, so the mail history names it at once.
    mapSendOutcome: outcome => outcome.ok ? { kind: 'processed' }
      : Object.values<string | null>(linkContactRefusals).includes(outcome.providerError)
        ? { kind: 'processed', detail: { skipped: outcome.providerError } }
        : { kind: 'retry', reason: outcome.providerError ?? 'checkout_capture_failed' },
  };
  const recoveryHandler = (requested: boolean, authorize: EmailAuthorization) => {
    const port: typeof email = { ...email,
      sendCheckoutRecovery: value => send(value, 'checkout_recovery', checkoutRecoveryIsFinal(value), authorize) };
    return createOutboxCheckoutRecoveryEmailHandler({ runtime, recipientPort: recipients, lifecyclePort: lifecycle,
      emailPort: requested ? port : withCheckoutRecoverySendEvidence(port, waves) });
  };
  const expiredHandler = createOutboxCheckoutExpiredEmailHandler({ runtime, emailPort: email, recipientPort: recipients, lifecyclePort: lifecycle });
  const failedHandler = createOutboxPaymentFailedEmailHandler({ runtime, emailPort: email, recipientPort: recipients, lifecyclePort: lifecycle });
  const checked = (handler: typeof expiredHandler): typeof expiredHandler => ({ ...handler, async handle(row, signal) {
    if (row.aggregate_type !== 'commerce_order' || row.payload.orderUuid !== row.aggregate_id
      || row.payload.orderId !== 'order_' + row.aggregate_id) return { kind: 'discard', reason: 'invalid_checkout_event' };
    return handler.handle(row, signal);
  } });
  const registry = uniqueRegistry([
    { ...outboxCheckoutRecoveryEmailDescriptor, async handle(row, signal) {
      const operatorIssued = row.metadata.source === 'admin_payment_link';
      const buyerRequested = row.metadata.source === 'buyer_payment_link';
      const requested = operatorIssued || buyerRequested;
      if (row.aggregate_type !== 'commerce_order' || row.payload.orderId !== row.aggregate_id
        || operatorIssued !== (row.payload.operatorIssued === true) || buyerRequested !== (row.payload.buyerRequested === true)
        || (!requested && row.metadata.source !== 'checkout_recovery_waves'))
        return { kind: 'discard', reason: 'invalid_checkout_event' };
      if (!requested && row.metadata.deliveryProfile !== policy.profile)
        return { kind: 'processed', detail: { skipped: 'reminder_profile_changed' } };
      const port = buyerRequested ? createPostgresBuyerCheckoutLinkPort(executor, {
        lifetimeMs: sandboxRecoveryPolicy.buyerLifetimeMs, sendBucketMs: sandboxRecoveryPolicy.buyerSendBucketMs })
        : operatorIssued ? createPostgresOperatorCheckoutLinkStore(executor) : waves;
      const gate = () => port.authorize(row.id, String(row.metadata.claimToken));
      const admission = await gate();
      if (!admission.authorized) return admission.reason === 'checkout_recovery_no_longer_allowed'
        ? { kind: 'retry', reason: admission.reason }
        : { kind: 'processed', detail: { skipped: admission.reason ?? 'not_authorized' } };
      // Restore evidence after a send whose outbox acknowledgement was lost.
      if (!requested && await existing(row.id)) await waves.recordConfirmedSend(row.id, key(row.id));
      let skipped = await reminderSuppression(executor, row.aggregate_id, requested);
      if (skipped) return { kind: 'processed', detail: { skipped } };
      const handler = recoveryHandler(requested, async () => {
        skipped = await reminderSuppression(executor, row.aggregate_id, requested);
        if (!skipped) {
          const fresh = await gate();
          if (!fresh.authorized) skipped = fresh.reason ?? 'not_authorized';
        }
        return skipped === 'checkout_recovery_no_longer_allowed' ? 'defer' : !skipped;
      });
      const outcome = await handler.handle(row, signal);
      if (skipped === 'checkout_recovery_no_longer_allowed') return { kind: 'retry', reason: skipped };
      if (skipped) return { kind: 'processed', detail: { skipped } };
      if (outcome.kind === 'processed' && !outcome.detail) {
        return { kind: 'processed', detail: { email: mode === 'test' ? 'accepted' : 'captured' } };
      }
      return outcome;
    } }, checked(expiredHandler), checked(failedHandler),
    { eventType: cancellation, timeoutMs: 10_000, async handle(row, signal) {
      const id = row.aggregate_id;
      if (row.aggregate_type !== 'commerce_order' || row.payload.orderUuid !== id || row.idempotency_key !== 'order_cancelled:' + id
        || row.metadata.source !== 'commerce_order_emit_cancelled_notification') return { kind: 'discard', reason: 'invalid_cancellation' };
      if (await existing(row.id)) return { kind: 'processed', detail: { dedupe: 'email_already_sent' } };
      const fact = (await executor.query(`SELECT 1 FROM public.commerce_orders WHERE id=$1 AND status='cancelled'
        AND cancelled_at IS NOT NULL AND paid_at IS NOT NULL AND metadata->>'suppressOrderCanceledEmail' IS DISTINCT FROM 'true'`, [id])).rows[0];
      if (!fact) return { kind: 'processed', detail: { skipped: 'order_not_cancelled' } };
      const recipient = await recipients.resolve(id, signal);
      if (!recipient) return { kind: 'processed', detail: { skipped: 'recipient_unresolved' } };
      return runtime.mapSendOutcome(await send({ to: recipient.email, orderId: 'order_' + id,
        outboxEventId: row.id, signal, locale: locale(recipient.country) }, 'order_cancelled'));
    } },
  ]);
  const delivered = await runOutboxDispatchWorker({ store: ownOrderMail(executor, createPostgresOutboxStore(executor), config), registry,
    beforeBatch: async () => mode === 'disabled' || mode === 'unavailable'
      ? { allowed: false, reason: 'starter_checkout_mail_' + mode } : { allowed: true },
    knownEventTypes,
    config: { ...readOutboxDispatchConfig({}), batchSize: schedule.batchSize, softBudgetMs: schedule.softBudgetMs }, logger: { warn: () => {}, error: () => {} } });
  return { enqueued, expired, initial, reconciled, delivered, reminders, ...emailState };
}
