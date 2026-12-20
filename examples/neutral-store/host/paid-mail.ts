import { isPolish, resolveLocale as configuredLocale } from '../shared/locales.ts';
import { createPostgresBuyerCheckoutLinkPort, createPostgresCheckoutRecoveryWaves, createPostgresOperatorCheckoutLinkStore, createOutboxCheckoutRecoveryEmailHandler, createOutboxCheckoutExpiredEmailHandler } from '@openlup/platform/commerce/server';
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
import type { StoreEmailDelivery } from './email-delivery.ts';
import { createPaidMailArtifacts, paidMailKey, type PaidMailArtifactV1 } from './paid-mail-artifact.ts';
import { createPrivateCapture, type PrivateCapture } from './private-capture.ts';
import { resolveOrderDestinationSubdivision } from './us-exclusive-tax.ts';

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

/** Only the paid-email handler is registered; all other email methods refuse. */
export function createPaidMailHost(input: { executor: SqlExecutor; config: StoreConfig; capture?: PrivateCapture; publicOrigin?: string; delivery?: StoreEmailDelivery }) {
  const { executor, config } = input;
  assertRenewalConfig(config.renewal, config.market.locales);
  const artifacts = createPaidMailArtifacts(input.capture ?? createPrivateCapture());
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
  const linesPort: OrderPaidLinesPort = {
    async read(orderUuid) {
      const order = (await executor.query(`SELECT o.currency_code,o.total_amount_minor,COALESCE(o.tax_minor,0) AS tax_minor,o.metadata,c.country
        FROM public.commerce_orders o LEFT JOIN public.clients c ON c.id=o.client_id WHERE o.id=$1::uuid`, [orderUuid])).rows[0];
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
      const locale = resolveLocale(accepted ? text(order.country) : null);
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
        discountMinor: rows.reduce((sum, row) => sum + amount(row.promotion_discount_allocated_minor ?? 0), 0),
        ...(taxMinor > 0 ? { taxMinor } : {}),
        totalMinor: amount(order.total_amount_minor), lines };
    },
  };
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
        const order = (await executor.query('SELECT client_id,metadata FROM public.commerce_orders WHERE id=$1::uuid', [orderUuid])).rows[0];
        if (!order?.client_id) throw new Error('starter_paid_mail_identity_unavailable');
        const locale = configuredLocale(send.locale ?? notices.locale, config.market), copy = notices.copy[locale].paid;
        const metadata = record(order.metadata);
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
        const isRenewal = metadata.source === 'subscription.renewal' || metadata.cycleSnapshot != null;
        const renewalOrder = isRenewal
          ? (await executor.query(`SELECT o.currency_code,o.renewal_operation_id,
            c.subscription_id,s.cadence_days,
            to_char(s.next_cycle_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS next_cycle_at,
            COALESCE((SELECT sum(a.amount_minor) FROM public.commerce_order_adjustments a
              WHERE a.order_id=o.id AND a.kind='shipping_charge'),0) AS shipping_minor
            FROM public.commerce_orders o
            LEFT JOIN public.subscription_cycles c ON c.id=o.subscription_cycle_id
            LEFT JOIN public.subscriptions s ON s.id=c.subscription_id
            WHERE o.id=$1::uuid`, [orderUuid])).rows[0]
          : undefined;
        let subject = copy.subject;
        let bodyText: string;
        if (isRenewal && text(renewalOrder?.subscription_id)) {
          const subscriptionId = String(renewalOrder!.subscription_id);
          const shippingMinor = amount(renewalOrder!.shipping_minor ?? 0);
          const currencyCode = text(renewalOrder!.currency_code) ?? config.market.currency;
          const shippingLabel = shippingMinor > 0 ? formatCurrencyMinor(shippingMinor, { currency: currencyCode, locale }) : null;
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
            totalLabel: send.totals?.totalLabel ?? formatCurrencyMinor(0, { currency: currencyCode, locale }),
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
          if (send.totals?.taxLabel != null) body.push(`${taxCopy}: ${send.totals.taxLabel}`);
          if (send.totals) body.push(`${copy.total}: ${send.totals.totalLabel}`);
          if (send.parcelNote) body.push(send.parcelNote);
          for (const warning of warnings) body.push(warning);
          bodyText = body.join('\n');
        }
        send.signal.throwIfAborted();
        const message: PaidMailArtifactV1 = { schemaVersion: 1, kind: 'order_paid', messageKey: key,
          outboxEventId: send.outboxEventId, orderId: send.orderId, recipient: send.to,
          recipientReference: `client:${order.client_id}`, templateReference: `template:${OUTBOX_ORDER_PAID_TEMPLATE_SLUG}:${locale}`,
          locale, subject, body: bodyText };
        const capture = () => artifacts.writeOnce(key, message);
        if (!input.delivery) await capture();
        else {
          const result = await input.delivery.send(message, capture, send.signal);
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
  const runtime: Parameters<typeof createOutboxOrderPaidEmailHandler<Locale>>[0]['runtime'] = {
    resolveLocale, genericItemLabel: locale => notices.copy[locale].paid.item,
    formatMoney: (amountMinor, currency) => formatCurrencyMinor(amountMinor, { currency, locale: resolveLocale(null) }),
    presentPaidOrder: () => null,
    parseOutboxPayload: (schema, payload) => {
      const parsed = schema.safeParse(payload);
      return parsed.success ? { ok: true, data: parsed.data }
        : { ok: false, outcome: { kind: 'discard', reason: 'invalid_payload' } };
    },
    mapSendOutcome: outcome => outcome.ok
      ? { kind: 'processed', detail: { email: input.delivery?.mode === 'test' ? 'accepted' : 'captured' } }
      : { kind: 'retry', reason: outcome.providerError ?? 'starter_paid_mail_unavailable' },
  } satisfies Pick<CommerceEmailRuntime<Locale>, 'resolveLocale' | 'genericItemLabel' | 'formatMoney' | 'presentPaidOrder' | 'parseOutboxPayload' | 'mapSendOutcome'>;
  const registry = createOutboxDispatchRegistry({ uniqueRegistry, fulfillmentEnabled: false,
    extraHandlers: [createOutboxOrderPaidEmailHandler({ runtime, emailPort, recipientPort, linesPort,
      describeParcel: composeSizedPaidEmailNote(executor, config) })] });
  return { emailPort, registry, async run() {
    const mode = input.delivery?.mode;
    return runOutboxDispatchWorker({ store: createPostgresOutboxStore(executor), registry,
      beforeBatch: async () => mode === 'disabled' || mode === 'unavailable'
        ? { allowed: false, reason: 'starter_paid_mail_' + mode } : { allowed: true },
      knownEventTypes: PLATFORM_EVENT_VOCABULARY.map(entry => entry.eventType),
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
  capture?: PrivateCapture; now?: string; enabled?: boolean }) {
  const { executor, config } = input, at = input.now ?? new Date().toISOString(), schedule = checkoutRecoverySchedule;
  const policy = checkoutWavePolicy;
  const waves = createPostgresCheckoutRecoveryWaves(executor, policy);
  const capture = input.capture ?? createPrivateCapture();
  const job = createCheckoutRecoveryWaveJob({ enabled: () => input.enabled ?? schedule.enabled,
    jobName: `starter-checkout:${config.id}`, leaseSeconds: schedule.leaseSeconds, batchSize: schedule.batchSize,
    async bind() { return { ledger: createPostgresPlatformJobRunLedger(executor, {
      releaseCorrelation: () => ({ artifact: 'local-candidate' }), defaultFailureReason: 'checkout_recovery_failed' }),
      enqueue: waves.enqueue }; } });
  const enqueued = await job({ triggerKind: 'scheduler', invocationSource: 'local-demonstration' }, at);
  if ('skipped' in enqueued && enqueued.skipped || !enqueued.ok) return { enqueued };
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
  const send = async (send: { to: string; orderId: string; recoveryToken?: string | null; outboxEventId: string; locale?: Locale; signal: AbortSignal; linkSource?: string }, expired: boolean, final = false) => {
    send.signal.throwIfAborted();
    const language = configuredLocale(send.locale ?? locale(null), config.market), selected = copy[language];
    const url = new URL(routes.completion[language], input.publicOrigin);
    if (send.recoveryToken) url.searchParams.set('token', send.recoveryToken);
    if (send.linkSource) url.searchParams.set('source', send.linkSource);
    const messageKey = key(send.outboxEventId);
    if (!await capture.read(messageKey)) await capture.writeOnce(messageKey, { schemaVersion: 1,
      kind: expired ? 'checkout_expired' : 'checkout_recovery', outboxEventId: send.outboxEventId,
      orderId: send.orderId, recipient: send.to, locale: language,
      subject: expired ? selected.checkoutExpiredSubject : final ? selected.checkoutFinalSubject : selected.checkoutFirstSubject,
      body: [expired ? selected.checkoutExpiredBody : selected.checkoutMailBody, ...(send.recoveryToken ? [url.href] : [])].join('\n'),
      recoveryUrl: send.recoveryToken ? url.href : null });
    if (!await capture.read(messageKey)) throw new Error('starter_private_capture_unavailable');
    return { ok: true, messageId: messageKey, httpStatus: 200, providerError: null, aborted: false };
  };
  const email: TransactionalEmailPort<Locale> = {
    findExistingSend: async (_template, eventId) => await capture.read(key(eventId)) !== null,
    sendCheckoutRecovery: sendInput => send(sendInput, false, checkoutRecoveryIsFinal(sendInput)),
    sendCheckoutExpiredNotice: sendInput => send(sendInput, true),
    sendReturnApprovedNotice: refuse, sendReturnRejectedNotice: refuse, sendOrderConfirmation: refuse,
    sendOrderPaidConfirmation: refuse, sendPaymentFailedNotice: refuse, sendOrderCanceledNotice: refuse,
    sendOrderRefundedNotice: refuse, sendShipmentDispatchedNotice: refuse, sendShipmentDeliveredNotice: refuse,
    sendShipmentExceptionNotice: refuse,
  };
  const runtime: Pick<CommerceEmailRuntime<Locale>, 'resolveLocale' | 'formatMoney' | 'parseOutboxPayload' | 'mapSendOutcome'> = {
    resolveLocale: locale, formatMoney: (amount, currency) => `${currency} ${amount}`,
    parseOutboxPayload: (schema, payload) => { const parsed = schema.safeParse(payload); return parsed.success
      ? { ok: true, data: parsed.data } : { ok: false, outcome: { kind: 'discard', reason: 'invalid_payload' } }; },
    mapSendOutcome: outcome => outcome.ok ? { kind: 'processed' } : { kind: 'retry', reason: 'checkout_capture_failed' },
  };
  const automatic = createOutboxCheckoutRecoveryEmailHandler({ runtime,
    emailPort: withCheckoutRecoverySendEvidence(email, waves), recipientPort: recipients, lifecyclePort: lifecycle });
  const operator = createOutboxCheckoutRecoveryEmailHandler({ runtime, emailPort: email, recipientPort: recipients, lifecyclePort: lifecycle });
  const expiredHandler = createOutboxCheckoutExpiredEmailHandler({ runtime, emailPort: email, recipientPort: recipients, lifecyclePort: lifecycle });
  const registry = uniqueRegistry([
    { ...automatic, async handle(row, signal) {
      const operatorIssued = row.metadata.source === 'admin_payment_link';
      const buyerRequested = row.metadata.source === 'buyer_payment_link';
      const gate = buyerRequested ? await createPostgresBuyerCheckoutLinkPort(executor,{ lifetimeMs: sandboxRecoveryPolicy.buyerLifetimeMs, sendBucketMs: sandboxRecoveryPolicy.buyerSendBucketMs }).authorize(row.id,String(row.metadata.claimToken))
        : operatorIssued ? await createPostgresOperatorCheckoutLinkStore(executor).authorize(row.id, String(row.metadata.claimToken))
        : await waves.authorize(row.id, String(row.metadata.claimToken));
      if (!gate.authorized) return gate.reason === 'checkout_recovery_no_longer_allowed'
        ? { kind: 'retry' as const, reason: gate.reason }
        : { kind: 'processed' as const, detail: { skipped: gate.reason ?? 'not_authorized' } };
      // Reclaimed automatic mail must restore confirmed evidence even when the private send already exists.
      if (!operatorIssued && !buyerRequested && await capture.read(key(row.id))) await waves.recordConfirmedSend(row.id, key(row.id));
      return (operatorIssued || buyerRequested ? operator : automatic).handle(row, signal);
    } }, expiredHandler,
  ]);
  const delivered = await runOutboxDispatchWorker({ store: createPostgresOutboxStore(executor), registry,
    knownEventTypes: PLATFORM_EVENT_VOCABULARY.map(entry => entry.eventType),
    config: { ...readOutboxDispatchConfig({}), batchSize: schedule.batchSize, softBudgetMs: schedule.softBudgetMs }, logger: { warn: () => {}, error: () => {} } });
  return { enqueued, expired, initial, reconciled, delivered };
}
