import { editCutoff } from '@openlup/platform/account-support';
import { formatCurrencyMinor } from '@openlup/platform/market-packs';
import type { Locale } from '../shared/locales.ts';
import { isPolish, resolveLocale } from '../shared/locales.ts';
import { signMail } from '../shared/store-sign.ts';
import { customerCauseForFailureClass } from '@openlup/core/payment';
import { createHash } from 'node:crypto';
import { generateCheckoutRecoveryToken } from '@openlup/platform/commerce/server';
import { createTransactionalDelivery, TransactionalDeliveryConflictError } from '@openlup/platform/communications';
import type { NativeLifecycleNotice, NativeLifecycleMessagesOptions, NativeWinbackOptions } from '@openlup/platform/subscriptions';
import type { TransactionalDeliveryCommand, TransactionalDeliveryReceiptStore } from '@openlup/platform/communications/contracts';
import { createPrivateCapture, type PrivateCapture, type CaptureValue } from './private-capture.ts';
import { createNoticeArtifacts, isNoticeKind, type NoticeArtifactV1 } from './notice-artifact.ts';
import { assertRenewalConfig, declinedRenewalAdvice, pauseOffered, retryMaxAgeHours } from '../shared/renewal-config.ts';
import type { StoreConfig } from '../shared/config.ts';
import { copy as portalCopy } from '../owned/copy.ts';
import { refusedCardAdvice, unconfirmedPaymentAdvice } from '../shared/recovery-config.ts';
import { refusedCard, unconfirmedPayment, saleReviewAvailable } from './renewal-review.ts';
import type { StoreEmailDelivery, StoreEmailMessage } from './email-delivery.ts';
import { routes } from '../shared/routes.ts';

interface Executor { query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
const fail = (): never => { throw new Error('starter_notice_identity_unavailable'); };
const sameId = (left: string | null, right: string | null) => left === null || right === null
  ? left === right : left.replace(/[{}-]/g, '').toLowerCase() === right.replace(/[{}-]/g, '').toLowerCase();
const hash = (token: string) => createHash('sha256').update(token).digest('hex');
// Binding already froze the private artifact. Test acceptance still needs a durable native receipt.
async function deliverNotice(email: StoreEmailDelivery | undefined, message: StoreEmailMessage, captured: string,
  authorize?: () => Promise<boolean>) {
  if (email) {
    const result = await email.send(message, async () => {}, undefined, authorize);
    if (result.state === 'accepted' && result.deliveryReference) return { deliveryReference: result.deliveryReference };
    if (result.state !== 'captured') throw new Error('starter_care_email_unconfirmed');
  }
  return { deliveryReference: captured };
}

type Charge = {
  amountMinor: number; currency: string; shippingMinor: number; discountMinor: number; taxPending: boolean;
  regularAmountMinor?: number; previousMinor: number | null; previousDiscount: number; cadenceDays: number; editWindowHours: number | null;
  items: { sku: string; quantity: number }[];
};

export function describeUpcoming(payload: Record<string, unknown>, locale: Locale, config: StoreConfig) {
  const copy = config.renewal.notices.copy[locale], pl = isPolish(locale);
  const charge = payload.upcomingCharge as Charge | undefined;
  if (!charge || payload.phaseFactsAllowed !== true || typeof payload.renewalAt !== 'string'
    || !Number.isFinite(Date.parse(payload.renewalAt)) || !charge.items.length
    || !Number.isSafeInteger(charge.cadenceDays) || charge.cadenceDays <= 0) throw new Error('starter_upcoming_charge_unavailable');
  const money = (minor: number) => {
    if (!Number.isSafeInteger(minor) || minor < 0) throw new Error('starter_upcoming_money_unavailable');
    return formatCurrencyMinor(minor, { currency: charge.currency, locale });
  };
  const timeZone = config.market.timezone;
  const local = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'long', timeStyle: 'short' });
  const cutoff = editCutoff(payload.renewalAt, charge.editWindowHours);
  const labels = copy.upcoming ?? (pl ? {
    shipping: 'Dostawa', cutoff: 'Termin zmian', prior: 'Poprzednia płatność', cadence: 'Odstęp w dniach',
    estimated: 'Szacunek przed podatkiem. Podatek zostanie naliczony przy odnowieniu.',
    changed: 'Kwota zmieniła się. Sprawdź pozycje i dostawę przed odnowieniem.',
    expired: 'Poprzedni rabat już nie obowiązuje.',
  } : {
    shipping: 'Shipping', cutoff: 'Change by', prior: 'Previous payment', cadence: 'Days between deliveries',
    estimated: 'Estimate before tax. Tax will be calculated at renewal.',
    changed: 'The amount changed. Review the items and shipping before renewal.',
    expired: 'The previous discount no longer applies.',
  });
  const lines = [
    `${copy.charge}: ${local.format(new Date(payload.renewalAt))} (${timeZone})`,
    `${labels.cadence}: ${charge.cadenceDays}`,
    ...charge.items.map(item => `${config.offer.products.find(product => product.sku === item.sku)?.name[locale] ?? item.sku} × ${item.quantity}`),
    `${labels.shipping}: ${money(charge.shippingMinor)}`,
  ];
  if (charge.discountMinor > 0) lines.push(`${copy.paid.discount}: ${money(charge.discountMinor)}`);
  if (charge.taxPending) lines.push(labels.estimated);
  lines.push(`${copy.amount}: ${money(charge.amountMinor)}`);
  if (charge.regularAmountMinor !== undefined) lines.push(
    (pl ? 'Szacunkowa regularna kwota' : 'Estimated regular amount') + ': ' + money(charge.regularAmountMinor));
  if (charge.previousMinor !== null) {
    lines.push(`${labels.prior}: ${money(charge.previousMinor)}`);
    if (charge.previousDiscount > 0 && !charge.discountMinor) lines.push(labels.expired);
    else if (!charge.taxPending && charge.previousMinor !== charge.amountMinor) lines.push(labels.changed);
  }
  if (cutoff) lines.push(`${labels.cutoff}: ${local.format(new Date(cutoff))} (${timeZone})`);
  return lines;
}

type EnrollmentCharge = { amountMinor: number; currency: string; shippingMinor: number; taxPending: boolean; cadenceDays: number;
  regularAmountMinor?: number; regularCadenceDays?: number };

/** The amounts come from the platform's estimate, which also serves the account page and the reminder. */
export function describeEnrollment(payload: Record<string, unknown>, locale: Locale, config: StoreConfig) {
  const pl = isPolish(locale), charge = payload.enrollmentCharge as EnrollmentCharge | null | undefined;
  const cadenceDays = Number(charge?.cadenceDays ?? (payload.enrollment as Record<string, unknown> | undefined)?.cadence_days ?? payload.cadenceDays);
  const lines = Number.isSafeInteger(cadenceDays) && cadenceDays > 0
    ? [pl ? `Częstotliwość odnawiania: co ${cadenceDays} dni` : `Renewal cadence: every ${cadenceDays} days`] : [];
  if (!charge || typeof payload.nextCycleAt !== 'string' || !Number.isFinite(Date.parse(payload.nextCycleAt))) {
    return [...lines, pl ? 'Kwotę i termin następnej płatności znajdziesz na swoim koncie.'
      : 'The amount and date of your next charge are in your account.'];
  }
  const money = (minor: number) => formatCurrencyMinor(minor, { currency: charge.currency, locale });
  const date = new Intl.DateTimeFormat(locale, { timeZone: config.market.timezone, dateStyle: 'long' }).format(new Date(payload.nextCycleAt));
  const plus = charge.taxPending ? (pl ? ' plus podatek' : ' plus tax') : '';
  lines.push(pl
    ? `Następna płatność: ${money(charge.amountMinor)}${plus}, planowana na ${date}. Termin może się przesunąć na później, gdy dotrze przesyłka.`
    : `Next charge: ${money(charge.amountMinor)}${plus}, planned for ${date}. The date can move later when a parcel arrives.`);
  lines.push(pl ? `W tym dostawa: ${money(charge.shippingMinor)}` : `Shipping included: ${money(charge.shippingMinor)}`);
  if (charge.regularAmountMinor !== undefined) {
    const days = charge.regularCadenceDays === charge.cadenceDays ? '' : pl ? ` co ${charge.regularCadenceDays} dni` : ` every ${charge.regularCadenceDays} days`;
    lines.push((pl ? 'Od trzeciej dostawy: ' : 'From the third delivery: ') + money(charge.regularAmountMinor) + plus + days);
  }
  lines.push(charge.taxPending
    ? (pl ? 'Należny podatek jest obliczany przy każdym odnowieniu.' : 'Applicable sales tax is calculated at each renewal.')
    : (pl ? 'Ceny zawierają ewentualny podatek.' : 'Prices include any tax.'));
  return lines;
}

/** Native subscription notices run separately from the order and post-purchase outbox handlers. */
export function createLifecycleNoticeHost(input: {
  config: StoreConfig; publicOrigin: string;
  withTransaction<T>(work: (db: Executor) => Promise<T>): Promise<T>;
  capture: PrivateCapture; receipts: TransactionalDeliveryReceiptStore; email?: StoreEmailDelivery;
}) {
  const { config } = input;
  const capture = createNoticeArtifacts(input.capture);
  // A rendered reminder can still be suppressed by the final state check.
  const pending = new Map<string, { record: NoticeArtifactV1; replaces?: NoticeArtifactV1 }>();
  class ObsoleteCapture extends Error {}
  assertRenewalConfig(config.renewal, config.market.locales);
  const origin = new URL(input.publicOrigin);
  if (origin.origin !== input.publicOrigin || origin.username || origin.password) throw new Error('starter_notice_origin_invalid');

  async function authority(db: Executor, notice: NativeLifecycleNotice, missingCapture: boolean) {
    await db.query(`SELECT s.id FROM public.subscriptions s JOIN public.subscription_dunning_notifications n
      ON n.subscription_id=s.id WHERE n.id=$1::uuid FOR UPDATE OF s`, [notice.id]);
    await db.query(`SELECT obligation.id FROM public.subscription_retry_obligations obligation
      JOIN public.subscription_dunning_notifications n ON n.case_id=obligation.case_id
      WHERE n.id=$1::uuid FOR UPDATE OF obligation`, [notice.id]);
    await db.query(`SELECT c.id FROM public.subscription_dunning_cases c JOIN public.subscription_dunning_notifications n
      ON n.case_id=c.id WHERE n.id=$1::uuid FOR UPDATE OF c`, [notice.id]);
    const row = (await db.query(`SELECT n.id,n.case_id,n.subscription_id,n.recipient_ref,n.notification_kind,n.attempt_count,
      c.status AS case_status,s.status AS subscription_status,obligation.id AS obligation_id,
      obligation.renewal_operation_id AS operation_id,obligation.order_id,
      n.recovery_url_path,n.payload,obligation.state AS obligation_state,
      public.subscription_retry_decision(obligation.id,now())->>'route' AS route,
      public.subscription_retry_decision(obligation.id,now())->>'failureClass' AS failure_class,
      ${refusedCard('s.id', 'intent.id', 'public.subscription_retry_decision(obligation.id,now())')} AS card_refused, ${unconfirmedPayment('c')} AS unconfirmed,
      operation.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' AS pricing_mode,
      EXISTS (SELECT FROM public.subscription_dunning_notifications link
        WHERE link.case_id=n.case_id AND link.recipient_kind='customer' AND link.recipient_ref=n.recipient_ref
          AND link.notification_kind='payment_recovery' AND link.created_at>=n.created_at) AS superseded,
      to_char((CASE WHEN n.notification_kind='payment_expired'
        THEN n.created_at+make_interval(secs=>$4::integer)
        ELSE COALESCE((n.payload->>'nextRetryAt')::timestamptz,n.created_at)+make_interval(secs=>
          CASE WHEN operation.cycle_snapshot->>'settlementChannelKey'='sandbox' THEN $5::integer ELSE greatest($5::integer,$6::integer) END) END)
        AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
      FROM public.subscription_dunning_notifications n
      JOIN public.subscription_dunning_cases c ON c.id=n.case_id
      JOIN public.subscriptions s ON s.id=n.subscription_id AND s.client_id=n.recipient_ref AND c.client_id=s.client_id
      JOIN public.subscription_retry_obligations obligation ON obligation.case_id=c.id
        AND obligation.subscription_id=s.id AND obligation.cycle_id=c.cycle_id
      JOIN public.subscription_renewal_operations operation ON operation.id=obligation.renewal_operation_id
        AND operation.subscription_id=s.id
      JOIN public.commerce_settlement_intents intent ON intent.renewal_operation_id=operation.id
        AND intent.id=obligation.settlement_intent_id AND intent.order_id=obligation.order_id
      JOIN public.commerce_orders o ON o.id=obligation.order_id AND o.client_id=s.client_id
        AND o.subscription_cycle_id=c.cycle_id AND o.status='pending_payment'
      WHERE n.id=$1::uuid AND s.id=$2::uuid AND s.client_id=$3::uuid
        AND n.status='sending' AND n.lease_expires_at>clock_timestamp()
      FOR UPDATE OF o`, [notice.id, notice.subscriptionId, notice.clientId,
    config.renewal.recovery.exhaustedTtlSeconds, config.renewal.recovery.activeGraceSeconds,
    // The link of a provider retry lives as long as that retry can be charged.
    retryMaxAgeHours(config.renewal) * 3600])).rows[0];
    if (!row || row.subscription_status !== 'active' || !['open', 'expired'].includes(String(row.case_status))
      || row.obligation_state === 'recovered' || row.notification_kind !== notice.kind) return fail();
    // Issuing a token revokes every prior link for the order. Under the case
    // lock, defer to a later operator notice even after it has been sent.
    if (notice.kind !== 'payment_recovery' && row.superseded) throw new ObsoleteCapture('starter_notice_capture_obsolete');
    // A reclaimed reminder without a capture can be retired above, never reconstructed.
    if (missingCapture && Number(row.attempt_count) !== 1) return fail();
    if (row.route === 'manual' || row.pricing_mode === 'net_fixed') throw new ObsoleteCapture('starter_notice_capture_obsolete');
    return row;
  }
  async function readToken(db: Executor, record: NoticeArtifactV1) {
    if (!record.token || !record.orderId || !record.expiresAt) return fail();
    const rows = (await db.query(`SELECT token.id FROM public.commerce_checkout_recovery_tokens token
      JOIN public.commerce_orders o ON o.id=token.order_id AND o.client_id=token.client_id AND o.status='pending_payment'
      JOIN public.subscription_retry_obligations obligation ON obligation.order_id=o.id
        AND obligation.case_id=$5::uuid AND obligation.renewal_operation_id=$6::uuid AND obligation.state<>'recovered'
      JOIN public.subscription_renewal_operations operation ON operation.id=obligation.renewal_operation_id
        AND operation.cycle_snapshot#>>'{pricingSnapshot,pricingMode}' IS DISTINCT FROM 'net_fixed'
      JOIN public.subscriptions s ON s.id=obligation.subscription_id AND s.id=$7::uuid
        AND s.client_id=token.client_id AND s.status='active'
      JOIN public.subscription_dunning_cases c ON c.id=obligation.case_id AND c.subscription_id=s.id
        AND c.client_id=token.client_id AND c.cycle_id=o.subscription_cycle_id AND c.status IN('open','expired')
      WHERE token.token_hash=$1 AND token.order_id=$2::uuid AND token.client_id=$3::uuid
        AND token.expires_at=$4::timestamptz AND token.expires_at>clock_timestamp() AND token.revoked_at IS NULL`,
    [hash(record.token), record.orderId, record.clientId, record.expiresAt, record.caseId, record.operationId, record.subscriptionId])).rows;
    if (rows.length !== 1) return fail();
    return String(rows[0]!.id);
  }
  // Bind the worker's lease and policy choice. Re-read financial and recipient
  // facts after the email claim, without spanning transport with a transaction.
  const claims = new Map<string, { lease: string; template: string; retry: boolean }>();
  async function authorizePayment(record: NoticeArtifactV1) {
    const claim = claims.get(record.messageKey);
    if (!claim || !record.kind.startsWith('payment_') || record.messageKey !== 'subscription-notice:dunning:' + record.noticeId) return false;
    return input.withTransaction(async db => {
      const row = (await db.query(`SELECT n.recovery_url_path
        FROM public.subscription_dunning_notifications n
        JOIN public.subscription_dunning_cases c ON c.id=n.case_id AND c.subscription_id=n.subscription_id
        JOIN public.subscriptions s ON s.id=n.subscription_id AND s.client_id=c.client_id
        JOIN public.subscription_cycles sc ON sc.id=c.cycle_id AND sc.subscription_id=s.id
        JOIN public.subscription_retry_obligations o ON o.case_id=c.id AND o.cycle_id=sc.id AND o.subscription_id=s.id
        JOIN public.commerce_settlement_intents i ON i.id=o.settlement_intent_id AND i.order_id=o.order_id
        WHERE n.id=$1 AND n.notification_kind=$2 AND n.status='sending'
          AND n.claim_token=$3 AND n.lease_expires_at>clock_timestamp() AND n.recipient_kind='customer'
          AND s.id=$4 AND n.recipient_ref=$5 AND c.client_id=$5
          AND public.dunning_lifecycle_recipient(c.client_id)->>'email'=$6
          AND public.communications_notification_control_enabled(ARRAY['subscription',$7::text])
          AND public.communications_recipient_consent_state($8,ARRAY['subscription_dunning'])='unknown'
          AND CASE WHEN n.notification_kind='payment_recovered' THEN c.status='recovered'
            AND c.recovered_at>=clock_timestamp()-make_interval(secs=>$9::integer)
            AND o.state='recovered' AND sc.status='paid' AND i.status='settled'
          ELSE s.status='active' AND c.status='open' AND sc.status='payment_pending'
            AND o.id=$10 AND o.state='waiting' AND i.status='failed'
            AND o.retry_attempt=c.retry_attempt AND o.next_retry_at IS NOT DISTINCT FROM c.next_retry_at
            AND (n.notification_kind<>'payment_failed' OR (n.retry_attempt=c.retry_attempt
              AND (n.payload->>'nextRetryAt')::timestamptz=o.next_retry_at))
            AND (n.notification_kind<>'payment_expired' OR o.next_retry_at IS NULL)
            AND public.subscription_retry_decision(o.id,now())->>'route' = ANY($11::text[])
            AND (NOT $12 OR coalesce(o.renewal_quarantined_until<=o.next_retry_at,true))
          END`, [record.noticeId, record.kind, claim.lease, record.subscriptionId, record.clientId, record.recipient,
        claim.template, hash(record.recipient.trim().toLowerCase()), config.renewal.subscriptionCare.recovered.windowSeconds,
        record.obligationId, claim.retry ? ['retry'] : ['retry', 'customer'], claim.retry])).rows[0];
      if (!row) return false;
      if (record.kind === 'payment_recovered') return !record.token && !record.recoveryUrl;
      if (!record.token) return false;
      const link = new URL(routes.repair[record.locale], origin);
      link.searchParams.set('token', record.token);
      if (record.kind === 'payment_recovery') {
        const path = new URL(String(row.recovery_url_path), origin);
        const marker = path.searchParams.get('recovery');
        if (marker && /^[a-f0-9]{64}$/.test(marker)) link.searchParams.set('recovery', marker);
        if (link.href !== path.href) return false;
      }
      if (record.recoveryUrl !== link.href || !record.body.includes(link.href)) return false;
      await readToken(db, record);
      return true;
    });
  }

  // A crash between the guarded sender's receipt and native settlement does
  // not grant a second send, even if the debt has since been paid.
  async function restorePayment(key: string) {
    const receipt = await input.receipts.readReceipt('store-email:' + hash(key));
    if (!receipt) return null;
    const record = await capture.read(key);
    if (!record || receipt.state !== 'accepted' || !record.kind.startsWith('payment_')
      || key !== 'subscription-notice:dunning:' + record.noticeId || record.recipientReference !== 'client:' + record.clientId
      || !input.email?.matchesTestMessage?.(record, receipt.commandFingerprint, receipt.deliveryReference)) return fail();
    // Revocation and expiry now prevent use of the token, but do not erase an earlier acceptance.
    const token = record.token && await input.withTransaction(async db => (await db.query(
      'SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1 AND order_id=$2 AND client_id=$3',
      [hash(record.token!), record.orderId, record.clientId])).rows[0]?.id);
    if (record.token && !token) return fail();
    return createTransactionalDelivery({ store: input.receipts, delivery: { async deliver() {
      return { deliveryReference: receipt.deliveryReference };
    } } }).send({ idempotencyKey: key, recipientReference: record.recipientReference,
      templateReference: record.templateReference, ...(token ? { accessGrantReference: 'token:' + token } : {}) });
  }
  async function readEmailAttempt(key: string) {
    const evidence = await input.email?.read(key);
    if (evidence?.state === 'unavailable') return fail();
    return evidence ?? null;
  }
  async function bind(notice: NativeLifecycleNotice, recipient: { email: string; firstName: string | null; country: string | null }) {
    if (!isNoticeKind(notice.kind)) return fail();
    const kind = notice.kind;
    const reconcile = notice.reconciled === true;
    return input.withTransaction(async db => {
      const upcoming = kind === 'subscription.renewal_upcoming' && notice.payload.upcomingCharge !== undefined;
      const refreshable = reconcile || upcoming;
      const owner = (upcoming
        ? await db.query(`SELECT status, status='active' AND next_cycle_at IS NOT NULL
            AND next_cycle_at=$3::timestamptz AND next_cycle_at>clock_timestamp() AS eligible
            FROM public.subscriptions WHERE id=$1::uuid AND client_id=$2::uuid FOR UPDATE`,
          [notice.subscriptionId, notice.clientId, notice.payload.renewalAt])
        : await db.query('SELECT status FROM public.subscriptions WHERE id=$1::uuid AND client_id=$2::uuid',
          [notice.subscriptionId, notice.clientId])).rows[0];
      if (!owner) return fail();
      if (upcoming && owner.eligible === false) throw new ObsoleteCapture('starter_notice_capture_obsolete');
      if (upcoming && owner.eligible !== true) return fail();
      const existing = await capture.read(notice.messageKey);
      const needsToken = notice.source === 'dunning' && ['payment_failed', 'payment_expired', 'payment_recovery'].includes(notice.kind);
      if (existing === null) {
        // Recovery links queued by staff must retain the original buyer, locale
        // and route. Never reconstruct them for a test mailbox from a token alone.
        if (kind === 'payment_recovery' && input.email?.mode === 'test') return fail();
        if (await input.receipts.readReceipt(notice.messageKey)) return fail();
        if (notice.source === 'dunning' && !needsToken) {
          const claim = (await db.query(`SELECT attempt_count FROM public.subscription_dunning_notifications
            WHERE id=$1::uuid AND status='sending' AND lease_expires_at>clock_timestamp()`, [notice.id])).rows[0];
          if (Number(claim?.attempt_count) !== 1) return fail();
        }
      }
      let record = existing;
      const current = needsToken ? await authority(db, notice, existing === null) : null;
      if (record && (record.kind !== kind || !sameId(record.noticeId, notice.id) || !sameId(record.subscriptionId, notice.subscriptionId)
        || !sameId(record.clientId, notice.clientId) || (!refreshable && record.recipient !== recipient.email)
        || !sameId(record.caseId, current ? String(current.case_id) : null)
        || !sameId(record.operationId, current ? String(current.operation_id) : null)
        || !sameId(record.orderId, current ? String(current.order_id) : null)
        || !sameId(record.obligationId, current ? String(current.obligation_id) : null))) return fail();
      // A recorded email attempt stays bound to its original bytes and mailbox.
      // Before a first attempt, compare a fresh rendering with any frozen artifact.
      const priorEmail = existing && input.email && refreshable ? await readEmailAttempt(notice.messageKey) : null;
      if (priorEmail && record?.recipient !== recipient.email) throw new ObsoleteCapture('starter_notice_capture_obsolete');
      // A pending failure can outlive its retry permission. Re-render with
      // the frozen token and compare before reusing the captured command.
      // A confirmation without an earlier attempt never left the store, so its text can still be corrected below.
      // The same holds for the only message about a declined renewal. In capture mode the stored text is the delivery itself.
      const correctable = existing && reconcile && ['subscription.created', 'subscription.renewal_declined'].includes(kind) && input.email?.mode === 'test';
      if (!record || (refreshable && !priorEmail) || kind === 'payment_failed') {
        let token = record?.token ?? null, expiresAt = record?.expiresAt ?? null;
        if (needsToken && !record) {
          if (notice.kind === 'payment_recovery') {
            const path = new URL(String(current?.recovery_url_path), input.publicOrigin);
            token = path.searchParams.get('token');
            if (!token || !/^(?:rcv_)?[A-Za-z0-9_-]{43}$/.test(token)) return fail();
            const issued = (await db.query(`SELECT to_char(expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expires_at
              FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1 AND order_id=$2::uuid
                AND client_id=$3::uuid AND revoked_at IS NULL AND expires_at>clock_timestamp()`,
            [hash(token), current?.order_id, notice.clientId])).rows[0];
            if (!issued) return fail();
            expiresAt = String(issued.expires_at);
          } else { token = generateCheckoutRecoveryToken(); expiresAt = String(current?.expires_at); }
        }
        // The delivery receipt of the first try names the language, so a corrected text keeps it.
        const locale = resolveLocale(correctable ? existing.locale : (recipient.country ? config.renewal.notices.countryLocales?.[recipient.country.toUpperCase()] : undefined)
          ?? config.renewal.notices.locale, config.market), copy = config.renewal.notices.copy[locale];
        const pl = isPolish(locale);
        const selectedCopy = notice.kind in copy ? copy[notice.kind as keyof typeof copy] : null;
        const change = copy.changes ?? (pl ? {
          address: 'Zmiana adresu dostawy', parcel: 'Przesyłka', pack: 'Zmiana zawartości kolejnych przesyłek',
          skip: 'Pominięto cykl subskrypcji', slide: 'Zmieniono termin kolejnego cyklu',
          reactivated: 'Subskrypcja jest ponownie aktywna', pauseEnd: 'Koniec przerwy',
          paused: 'Nie ustalono terminu wznowienia.', payment: 'Wznowienie nie potwierdza płatności.',
          waiting: 'Odnowienie czeka na dostępność produktów', resumed: 'Zakończyło się oczekiwanie na produkty',
          cycle: 'Cykl', effective: 'Termin cyklu po zmianie', changed: 'Data zmiany',
        } : {
          address: 'Shipping address updated', parcel: 'Parcel', pack: 'Package updated for future deliveries',
          skip: 'Subscription cycle skipped', slide: 'Subscription cycle rescheduled',
          reactivated: 'Subscription reactivated', pauseEnd: 'Pause ends',
          paused: 'No resume date is scheduled.', payment: 'Resuming a subscription does not confirm payment.',
          waiting: 'Renewal delayed while we wait for stock', resumed: 'The stock delay has ended',
          cycle: 'Cycle', effective: 'Cycle date after this change', changed: 'Change recorded',
        });
        const subjects: Record<string, string> = {
          'subscription.created': pl ? 'Potwierdzenie subskrypcji' : 'Subscription enrollment confirmation',
          'subscription.cancelled': pl ? 'Potwierdzenie anulowania subskrypcji' : 'Subscription cancellation confirmation',
          'subscription.paused': portalCopy[locale].carePaused,
          'subscription.resumed': reconcile && notice.payload.reactivated === true ? change.reactivated : portalCopy[locale].careResumed,
          ...(reconcile ? {
            'subscription.package_changed': change.pack,
            'subscription.address_changed': change.address,
            'subscription.cycle_skipped': change.skip,
            'subscription.delivery_rescheduled': notice.payload.afterDelivery === true
              ? (pl ? 'Harmonogram po doręczeniu' : 'Schedule after delivery') : change.slide,
            'subscription.renewal_declined': pl ? 'Płatność za odnowienie nie powiodła się' : 'Your renewal payment did not go through',
            'subscription_stock_wait.started': change.waiting,
            'subscription_stock_wait.resumed': change.resumed,
          } : {}),
          'subscription.renewal_upcoming': portalCopy[locale].careUpcoming,
          'subscription.pause_reminder_due': portalCopy[locale].careReminder,
          'subscription.renewal_at_risk': portalCopy[locale].careAtRisk,
        };
        const subject = subjects[notice.kind] ?? (typeof selectedCopy === 'string' ? selectedCopy : copy.lifecycle);
        const payload = notice.payload;
        const amount = Number.isSafeInteger(payload.amountMinor) && typeof payload.currency === 'string'
          ? `${String(payload.amountMinor)} ${payload.currency} (${copy.minorUnits})` : copy.unknown;
        const url = token ? new URL(routes.repair[locale], input.publicOrigin) : null;
        if (url && token) url.searchParams.set('token', token);
        const lines = [signMail(config, subject, locale), ...(upcoming
          ? describeUpcoming(payload, locale, config)
          : reconcile ? [] : [`${copy.amount}: ${amount}`])];
        if (['payment_failed', 'payment_expired', 'payment_recovery'].includes(notice.kind)) {
          const descriptions = { needs_confirmation: copy.needsConfirmation, method_cannot_recur: copy.cannotRecur,
            method_dead: copy.methodDead, method_data_invalid: copy.methodDataInvalid, method_missing: copy.methodMissing, unknown: copy.unknown };
          const cause = (failureClass: unknown) => `${copy.cause}: ${descriptions[customerCauseForFailureClass(typeof failureClass === 'string' ? failureClass : null)]}`;
          // A signed event leaves the class out of the case. The retry decision reads it from the event.
          // A message that is already stored keeps its text, also when the customer replaced the card in between.
          const known = cause(current?.failure_class ?? payload.failureClass), advice = refusedCardAdvice(locale);
          lines.push(record && !record.body.includes(known) ? cause(payload.failureClass) : known);
          if (record ? record.body.includes(advice) : current?.card_refused === true) lines.push(advice);
          const earlier = unconfirmedPaymentAdvice(locale);
          if (record ? record.body.includes(earlier) : current?.unconfirmed === true) lines.push(earlier);
        }
        if (notice.kind.startsWith('payment_') && owner.status === 'active') lines.push(copy.active);
        else if (!reconcile || (typeof payload.status === 'string' && !['subscription.address_changed', 'subscription.package_changed'].includes(kind))) {
          lines.push(`${copy.status}: ${String(reconcile ? payload.status : owner.status)}`);
        }
        if (notice.kind === 'subscription.created') {
          const cancelUrl = new URL(routes.account[locale], input.publicOrigin);
          cancelUrl.searchParams.set('sub', notice.subscriptionId);
          cancelUrl.hash = 'subscriptions';
          lines.push(pl ? `Subskrypcja: ${notice.subscriptionId}` : `Subscription: ${notice.subscriptionId}`);
          lines.push(...describeEnrollment(notice.payload, locale, config));
          lines.push(pl
            ? `Zarządzaj lub anuluj online jednym kliknięciem przed kolejnym obciążeniem: ${cancelUrl.href}`
            : `Manage or cancel online in 1 click before your next charge: ${cancelUrl.href}`);
        }
        if (notice.kind === 'subscription.cancelled') {
          lines.push(pl ? `Subskrypcja: ${notice.subscriptionId}` : `Subscription: ${notice.subscriptionId}`);
          lines.push(pl
            ? 'Anulowanie weszło w życie — żadne kolejne opłaty cykliczne nie zostaną pobrane dla tej subskrypcji.'
            : 'Cancellation confirmed — no further recurring charges will be made for this subscription.');
        }
        if (typeof payload.nextRetryAt === 'string' && Date.parse(payload.nextRetryAt) > Date.now()) {
          const retry = `${copy.retry}: ${new Intl.DateTimeFormat(locale, { timeZone: config.market.timezone, dateStyle: 'long' }).format(new Date(payload.nextRetryAt))}`;
          // Where only the customer's confirmation charges again, no date is promised.
          if (record ? record.body.includes(retry) : current?.route !== 'customer') lines.push(retry);
        }
        const when = (label: string, value: unknown) => {
          if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return;
          const timeZone = config.market.timezone;
          const local = new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'long', timeStyle: 'short' });
          lines.push(`${label}: ${local.format(new Date(value))} (${timeZone})`);
        };
        if (notice.kind === 'subscription.address_changed') {
          if (!reconcile) lines.push(payload.outcome === 'applied' ? copy.addressApplied
            : payload.outcome === 'applied_from_next_parcel' ? copy.addressNextParcel : copy.address);
          else if (payload.appliesFrom === 'current_parcel' && payload.outcome === 'applied') {
            lines.push(copy.addressApplied);
            if (typeof payload.shipmentId === 'string') lines.push(`${change.parcel}: ${payload.shipmentId}`);
          } else if (payload.outcome === 'applied_from_next_parcel') lines.push(copy.addressNextParcel, copy.address);
          else lines.push(copy.address);
        }
        if (reconcile && (notice.kind === 'subscription.paused' || notice.kind === 'subscription.pause_reminder_due')) {
          if (payload.pauseEndsAt) when(change.pauseEnd, payload.pauseEndsAt);
          else if (payload.pauseEndsAt === null) lines.push(change.paused);
        }
        if (reconcile && (notice.kind === 'subscription.resumed' || notice.kind === 'subscription.pause_reminder_due')) lines.push(change.payment);
        if (reconcile && notice.kind === 'subscription.renewal_declined') {
          const unpaid = formatCurrencyMinor(Number(payload.amountMinor), { currency: String(payload.currency), locale });
          // A manual route is also used during verification. Never invite a
          // second payment on an enrolled renewal, even after a config change.
          const enrolled = await saleReviewAvailable(db) && (await db.query(
            `SELECT public.renewal_sale_retry(settlement_intent_id,'read','{}') IS NOT NULL AS enrolled
             FROM public.subscription_retry_obligations WHERE renewal_operation_id=$1 AND subscription_id=$2`,
            [payload.operationId, notice.subscriptionId])).rows[0]?.enrolled;
          const advice = enrolled ? [pl
            ? 'Sklep sprawdza płatność i podatek. Nie płać ponownie. W razie pytań podaj numer odnowienia.'
            : 'The store is checking payment and tax. Do not pay again. Contact the store with your renewal reference.']
            : declinedRenewalAdvice(locale, payload.temporary === true && pauseOffered(config.renewal.subscriptionCare));
          lines.push(...advice,
            `${pl ? 'Nieopłacona dostawa' : 'Unpaid delivery'}: ${unpaid}`, `${pl ? 'Numer odnowienia' : 'Renewal reference'}: ${payload.operationId}`);
          if (config.supportEmail) lines.push(`${pl ? 'Pytania' : 'Questions'}: ${config.supportEmail}`);
        }
        if (notice.kind.startsWith('subscription_stock_wait.')) {
          lines.push(`${change.cycle} #${payload.cycleNumber}`);
          when(change.cycle, payload.scheduledAt);
        }
        if (reconcile && notice.kind !== 'subscription.created') {
          when(change.changed, payload.changedAt);
          if (!notice.kind.startsWith('payment_') && notice.kind !== 'subscription.cancelled') {
            lines.push(pl ? `Subskrypcja: ${notice.subscriptionId}` : `Subscription: ${notice.subscriptionId}`);
          }
          if (payload.effectiveCycleAt && payload.effectiveCycleAt !== payload.nextCycleAt
            && ['subscription.package_changed', 'subscription.delivery_rescheduled', 'subscription.cycle_skipped', 'subscription.resumed'].includes(kind)) {
            when(change.effective, payload.effectiveCycleAt);
          }
          if (!['subscription.address_changed', 'subscription.package_changed'].includes(kind)) {
            when(portalCopy[locale].careNext, payload.nextCycleAt);
          }
        }
        if (['subscription.renewal_upcoming', 'subscription.pause_reminder_due', 'subscription.renewal_at_risk', 'subscription.renewal_declined'].includes(notice.kind)) {
          const account = new URL(routes.account[locale], input.publicOrigin);
          account.searchParams.set('sub', notice.subscriptionId);
          if (notice.kind === 'subscription.renewal_at_risk') account.searchParams.set('sekcja', 'payments');
          lines.push(`${portalCopy[locale].careAccountLink}: ${account.href}`);
          if (!upcoming && typeof payload.renewalAt === 'string') lines.push(`${copy.charge}: ${payload.renewalAt}`);
          if (!reconcile && typeof payload.resumeAt === 'string') lines.push(`${portalCopy[locale].careNext}: ${payload.resumeAt}`);
          if (reconcile && notice.kind === 'subscription.pause_reminder_due') when(portalCopy[locale].careNext, payload.nextDeliveryAt);
          if (typeof payload.cause === 'string') lines.push(`${copy.cause}: ${payload.cause === 'missing' ? copy.methodMissing : copy.cannotRecur}`);
        }
        if (url) lines.push(`${copy.repair}: ${url.href}`, `${copy.expires}: ${expiresAt}`);
        if (record && !refreshable) {
          if (record.body !== lines.join('\n')) return fail();
        } else {
          record = { schemaVersion: 1, kind, messageKey: notice.messageKey, noticeId: notice.id,
            subscriptionId: notice.subscriptionId, clientId: notice.clientId,
            caseId: current ? String(current.case_id) : null, operationId: current ? String(current.operation_id) : null,
            orderId: current ? String(current.order_id) : null,
            obligationId: current ? String(current.obligation_id) : null, token, recoveryUrl: url?.href ?? null, expiresAt, recipient: recipient.email,
            recipientReference: `client:${notice.clientId}`, templateReference: `template:${notice.templateSlug}:${locale}`,
            locale, subject, body: lines.join('\n') };
          if (existing && refreshable) {
            if (existing.recipientReference !== record.recipientReference
              || existing.templateReference !== `template:${notice.templateSlug}:${existing.locale}`) return fail();
            if (existing.recipient !== record.recipient || existing.locale !== record.locale
              || existing.subject !== record.subject || existing.body !== record.body) {
              if (!correctable || existing.locale !== record.locale) throw new ObsoleteCapture('starter_notice_capture_obsolete');
              pending.set(notice.messageKey, { record, replaces: existing });
            }
          }
          if (!existing && reconcile) pending.set(notice.messageKey, { record });
          else if (!pending.has(notice.messageKey)) {
            if (!existing) await capture.writeOnce(notice.messageKey, record);
            const committed = existing ?? await capture.read(notice.messageKey);
            if (!committed) return fail();
            if (Object.keys(record).some(key => committed[key as keyof NoticeArtifactV1] !== record![key as keyof NoticeArtifactV1])) return fail();
          }
        }
      }
      let tokenId: string | undefined;
      if (needsToken) {
        // Read first: reissuing even the SAME hash would revoke its own token.
        const prior = (await db.query(`SELECT id FROM public.commerce_checkout_recovery_tokens WHERE token_hash=$1`, [hash(record.token!)])).rows;
        if (!prior.length) {
          if (existing !== null || notice.kind === 'payment_recovery' || Number(current?.attempt_count) !== 1) return fail();
          await db.query('SELECT public.dunning_lifecycle_issue_recovery_token($1::uuid,$2,$3::timestamptz)',
            [record.caseId, hash(record.token!), record.expiresAt]);
        }
        tokenId = await readToken(db, record);
      }
      if (notice.source === 'dunning' && input.email?.mode === 'test') {
        if (record.recoveryUrl && new URL(record.recoveryUrl).origin !== origin.origin) return fail();
        const claim = (await db.query("SELECT claim_token FROM public.subscription_dunning_notifications WHERE id=$1 AND status='sending'",
          [notice.id])).rows[0];
        if (!claim?.claim_token) return fail();
        claims.set(notice.messageKey, { lease: String(claim.claim_token), template: notice.templateSlug,
          retry: kind === 'payment_failed' && typeof notice.payload.nextRetryAt === 'string' && current?.route !== 'customer' });
      }
      return { recipientReference: record.recipientReference, templateReference: record.templateReference,
        ...(tokenId ? { accessGrantReference: `token:${tokenId}` } : {}) };
    });
  }
  const engine = createTransactionalDelivery({ store: input.receipts, delivery: {
    async deliver(command: TransactionalDeliveryCommand) {
      const record = await capture.read(command.idempotencyKey);
      if (!record) return fail();
      if (record.recipientReference !== command.recipientReference || record.templateReference !== command.templateReference) return fail();
      if (record.token) {
        const tokenId = await input.withTransaction(db => readToken(db, record));
        if (command.accessGrantReference !== `token:${tokenId}`) return fail();
      } else if (command.accessGrantReference !== undefined) return fail();
      return deliverNotice(input.email, record, `captured-notice:${hash(command.idempotencyKey)}`,
        input.email?.mode === 'test' && command.idempotencyKey.startsWith('subscription-notice:dunning:')
          ? () => authorizePayment(record) : undefined);
    },
  } });
  const reconcileAtRiskReceipt: NonNullable<NativeLifecycleMessagesOptions['reconcileAtRiskReceipt']> = async notice => {
    const evidence = await readEmailAttempt(notice.messageKey);
    if (evidence?.state !== 'accepted') return false;
    const record = await capture.read(notice.messageKey);
    const deliveryReference = evidence.deliveryReference;
    if (!deliveryReference || !record || record.kind !== 'subscription.renewal_at_risk'
      || !sameId(record.noticeId, notice.id) || !sameId(record.subscriptionId, notice.subscriptionId)
      || !sameId(record.clientId, notice.clientId) || record.recipientReference !== `client:${record.clientId}`
      || record.templateReference !== `template:${notice.templateSlug}:${record.locale}`) return fail();
    // Replay the original command against committed evidence only. Never invoke the sender.
    await createTransactionalDelivery({ store: input.receipts, delivery: { async deliver() { return { deliveryReference }; } } })
      .send({ idempotencyKey: notice.messageKey, recipientReference: record.recipientReference, templateReference: record.templateReference });
    return true;
  };
  const hasPriorAttempt = async (key: string) => (await readEmailAttempt(key)) !== null;
  return { bind, ...(input.email ? { reconcileAtRiskReceipt, hasPriorAttempt } : {}), isObsoleteCapture: (error: unknown) => error instanceof ObsoleteCapture,
    discardBinding: (key: string) => pending.delete(key),
    delivery: { async send(command: TransactionalDeliveryCommand) {
    const rendered = pending.get(command.idempotencyKey);
    if (rendered) {
      pending.delete(command.idempotencyKey);
      if (!rendered.replaces) await capture.writeOnce(command.idempotencyKey, rendered.record);
      else await capture.replace(command.idempotencyKey, rendered.replaces, rendered.record);
    }
    if (!await capture.read(command.idempotencyKey)) return fail();
    try { return await engine.send(command); }
    catch (error) {
      if (error instanceof TransactionalDeliveryConflictError) return { state: 'failed' as const, deliveryReference: null, retryable: false };
      throw error;
    } finally { claims.delete(command.idempotencyKey); }
  }, async readReceipt(key: string) {
    const receipt = await input.receipts.readReceipt(key);
    if (receipt?.state === 'accepted' && !await capture.read(key)) return fail();
    if (receipt?.state !== 'accepted' && key.startsWith('subscription-notice:dunning:')) {
      const restored = await restorePayment(key);
      if (restored) return restored;
    }
    return receipt;
  } } };
}

/** Operator and winback use the same private capture protocol and native receipt rail. */
export function createCareCapture(input: { config: StoreConfig; publicOrigin: string;
  receipts: TransactionalDeliveryReceiptStore; capture?: PrivateCapture; email?: StoreEmailDelivery }) {
  const capture = input.capture ?? createPrivateCapture();
  const fail = (): never => { throw new Error('starter_care_capture_unavailable'); };
  async function read(key: string) {
    const value = await capture.read(key);
    if (value === null) return null;
    if (typeof value !== 'object' || Array.isArray(value) || value.messageKey !== key
      || !['operator_escalation', 'winback'].includes(String(value.kind))
      || typeof value.recipientReference !== 'string' || typeof value.templateReference !== 'string') return fail();
    return value;
  }
  async function bind(key: string, value: Record<string, CaptureValue>) {
    let prior = await read(key);
    if (!prior) {
      if (await input.receipts.readReceipt(key)) return fail();
      await capture.writeOnce(key, value); prior = await read(key);
    }
    if (!prior || prior.recipient !== value.recipient || prior.subscriptionId !== value.subscriptionId
      || prior.caseId !== value.caseId || prior.kind !== value.kind) return fail();
    return { recipientReference: String(prior.recipientReference), templateReference: String(prior.templateReference) };
  }
  const engine = createTransactionalDelivery({ store: input.receipts, delivery: {
    async deliver(command: TransactionalDeliveryCommand) {
      const message = await read(command.idempotencyKey);
      if (!message || message.recipientReference !== command.recipientReference || message.templateReference !== command.templateReference) return fail();
      if (typeof message.recipient !== 'string' || typeof message.subject !== 'string' || typeof message.body !== 'string') return fail();
      return deliverNotice(message.kind === 'operator_escalation' ? input.email : undefined, {
        messageKey: command.idempotencyKey, templateReference: command.templateReference,
        recipient: message.recipient, subject: message.subject, body: message.body,
      }, `captured-care:${hash(command.idempotencyKey)}`);
    },
  } });
  const localeFor = (country: string | null) => resolveLocale((country ? input.config.renewal.notices.countryLocales?.[country.toUpperCase()] : undefined) ?? input.config.renewal.notices.locale, input.config.market);
  const bindOperator: NonNullable<NativeLifecycleMessagesOptions['bindOperator']> = async (notice, recipient) => {
    const key = `subscription-notice:dunning:${notice.notificationId}`, locale = localeFor(null);
    const text = portalCopy[locale];
    return bind(key, { kind: 'operator_escalation', messageKey: key, notificationId: notice.notificationId,
      caseId: notice.caseId, subscriptionId: null, recipient: recipient.email, locale,
      recipientReference: `operator:${hash(recipient.email)}`, templateReference: `template:${notice.templateSlug}:${locale}`,
      subject: text.careOperatorSubject, body: signMail(input.config, `${text.careOperatorSubject}\n${text.careOperatorCase}: ${notice.caseId}`, locale) });
  };
  const bindWinback: NativeWinbackOptions['bind'] = async recipient => {
    const key = `winback:${recipient.subscriptionId}`, locale = localeFor(recipient.country), text = portalCopy[locale];
    const url = new URL(routes.account[locale], input.publicOrigin); url.searchParams.set('sub', recipient.subscriptionId);
    return bind(key, { kind: 'winback', messageKey: key, subscriptionId: recipient.subscriptionId, caseId: null,
      recipient: recipient.email, locale, recipientReference: `client:${recipient.clientId}`,
      templateReference: `template:subscriber-winback-v1:${locale}`, subject: text.careWinbackSubject,
      body: signMail(input.config, `${text.careWinbackSubject}\n${text.careAccountLink}: ${url.href}`, locale), accountUrl: url.href });
  };
  return { bindOperator, bindWinback, delivery: {
    async send(command: TransactionalDeliveryCommand) { if (!await read(command.idempotencyKey)) return fail(); return engine.send(command); },
    async readReceipt(key: string) {
      const receipt = await input.receipts.readReceipt(key);
      if (receipt?.state === 'accepted' && !await read(key)) return fail();
      return receipt;
    },
  } };
}
