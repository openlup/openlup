import { formatAmount, toDisplayAmount, createCareWriteTracker as createPlatformCareWriteTracker, evaluateSubscriptionActionAvailability, storefrontAnchor, type SubscriptionActionAvailability, type SubscriptionActionPolicy, type SubscriptionFacts } from '@openlup/platform/storefront';
import type { ActionInput, ActionResult } from './api.ts';
import { purchaseLabel } from './offer.ts';
import { documentCredentials, handoffToCompletion } from './checkout-credentials.ts';
import type { StoreConfig } from './config.ts';
import { localTime, readDate, type Locale } from './locales.ts';
import { isRecord } from './offer.ts';
import type { OperationValue } from './operation-types.ts';
import { demoRecoveryConfiguration, refusedCardAdvice, unconfirmedPaymentAdvice, type RecoveryState } from './recovery-config.ts';
import { careAvailability, declinedRenewalAdvice, newOrderAdvice, type CareAction, type PortalSubscription } from './renewal-config.ts';
import { resolveRoute, routes } from './routes.ts';
import { cartSessionEvent, act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, notifyCartSessionChange, uncertainAction } from './transport.ts';

export const accountStateAnchors = Object.freeze({
  subscription_active: storefrontAnchor.state.subscription_active,
  subscription_paused: storefrontAnchor.state.subscription_paused,
  subscription_cancelled: storefrontAnchor.state.subscription_cancelled,
  subscription_payment_blocked: storefrontAnchor.state.subscription_payment_blocked,
  delivery_protected: storefrontAnchor.state.delivery_protected,
  save_offer_shown: storefrontAnchor.state.save_offer_shown,
} as const);

export type AccountReadValue = OperationValue<'account.read'>;
export type AccountOrderItem = NonNullable<OperationValue<'account.orders'>['orders']>[number];
export type CareWriteOp = 'subscription.command' | 'subscription.savedAddress' | 'subscription.address' | 'subscription.cancelDirect' | 'subscription.cancelFeedback' | 'subscription.acceptSaveOffer';
export type AccountTimelineEvent = { eventId: string; eventType: string; entityType: string; entityId: string | null; occurredAt: string };

const repairTokenRe = /^(?:rcv_)?[A-Za-z0-9_-]{43}$/u, repairStorageKey = 'neutral-store:subscription-recovery:v1';
let recoveryToken: string | null | undefined;
const pick = (pair: readonly [string, string], locale: Locale) => pair[(locale as string) === 'pl' ? 1 : 0];
export function captureRecoveryEntry(): void {
  if (resolveRoute(location.pathname).key !== 'repair') return;
  const query = new URLSearchParams(location.search), value = query.get('token');
  const selected = query.has('orderRef') || query.has('subscriptionRef');
  if (value === null && !selected) return;
  // An account selection cannot reuse a previous renewal link in this tab.
  recoveryToken = !selected && query.getAll('token').length === 1 && value && repairTokenRe.test(value) ? value : null;
  try { if (recoveryToken) sessionStorage.setItem(repairStorageKey, recoveryToken); else sessionStorage.removeItem(repairStorageKey); } catch { /* memory holds token */ }
  query.delete('token');
  history.replaceState(null, '', location.pathname + (query.size ? `?${query}` : '') + location.hash);
}
export function currentRecoveryToken(): string | null {
  if (recoveryToken !== undefined) return recoveryToken;
  try { const s = sessionStorage.getItem(repairStorageKey); return s && repairTokenRe.test(s) ? s : null; } catch { return null; }
}
export function safeAccountReturn(locale: Locale, search = ''): string {
  const q = new URLSearchParams(search), kept = new URLSearchParams();
  for (const k of ['sub', 'sekcja']) { const v = q.get(k); if (v) kept.set(k, v); }
  const order = orderTarget(q);
  if (order) kept.set('order', order);
  return `${routes.account[locale]}${kept.size ? `?${kept}` : ''}`;
}
export function resolvePostAuthDestination(locale: Locale, returnTo: string | null, token = currentRecoveryToken()): string {
  if (token) return routes.repair[locale];
  const account = routes.account[locale];
  if (!returnTo || !returnTo.startsWith('/') || returnTo.startsWith('//') || returnTo.includes('\\')) return account;
  try {
    const parsed = new URL(returnTo, 'http://localhost');
    const allowed: readonly string[] = [routes.account[locale], routes.cart[locale], routes.checkout[locale], routes.builder[locale], routes.completion[locale]];
    return parsed.origin === 'http://localhost' && allowed.includes(parsed.pathname) ? `${parsed.pathname}${parsed.search}` : account;
  } catch { return account; }
}
// The date picker supplies a calendar day. Both account views submit browser-local noon.
export const renewalDateTarget = (day: string) => new Date(`${day}T12:00:00`).toISOString();

const localDay = (at: Date) => [at.getFullYear(), at.getMonth() + 1, at.getDate()].map(part => String(part).padStart(2, '0')).join('-');
/** The first and the last day whose noon lies inside the window that the store accepts for a new renewal date. */
export function rescheduleDays(terms: { slideMinDays: number; slideMaxDays: number }, now = Date.now()) {
  const day = 86400000, noon = (at: number, shift: number) => { const date = new Date(at); date.setDate(date.getDate() + shift); date.setHours(12, 0, 0, 0); return date; };
  const lower = now + terms.slideMinDays * day, upper = now + terms.slideMaxDays * day;
  // Two minutes leave the customer time to send the form.
  const first = noon(lower, 0).getTime() < lower + 120000 ? noon(lower, 1) : noon(lower, 0);
  const last = noon(upper, 0).getTime() > upper ? noon(upper, -1) : noon(upper, 0);
  return { min: localDay(first), max: localDay(last) };
}

export function careTarget(row: PortalSubscription) {
  return { subscriptionRef: row.subscriptionId, ...(row.careRevision && { careRevision: row.careRevision }) };
}
function frozenRenewal(charge: PortalSubscription['nextCharge']) {
  return charge?.source === 'frozen_obligation' || charge?.source === 'frozen_claim';
}
export function addressBlocker(row: PortalSubscription, now = Date.now()) {
  if (!['active', 'paused'].includes(row.status)) return 'not_active';
  if (row.blocker === 'cycle_locked' || frozenRenewal(row.nextCharge)) return 'cycle_locked';
  if (row.status === 'active' && (!row.editCutoffAt || Date.parse(row.editCutoffAt) <= now)) return 'edit_window_closed';
  return null;
}
export async function savedShippingAddresses() {
  const result = await actWithNewKey('account.addresses', { action: 'read' });
  return result.ok ? { ok: true as const, addresses: result.value.addresses.filter(row => row.kind !== 'billing') } : result;
}

function renewalSchedule(row: PortalSubscription, now: number) {
  const next = readDate(row.nextCycleAt)?.getTime() ?? NaN;
  const cadence = (row.cadenceDays ?? 0) * 86400000;
  const scheduled = Number.isFinite(next) && cadence > 0;
  const resumeAt = scheduled ? next + Math.max(0, Math.floor((now - next) / cadence) + 1) * cadence : null;
  return { next, cadence, scheduled, resumeAt };
}

export function chargeTimingDate(row: PortalSubscription, action: CareAction, reactivateDelayDays: number, locale: Locale, now = Date.now()) {
  const target = action === 'resume' ? renewalSchedule(row, now).resumeAt : now + reactivateDelayDays * 86400000;
  return target === null ? '—' : new Date(target).toLocaleDateString(locale, { dateStyle: 'medium' });
}

/** Describe this agreement only. Retained prices are estimates until renewal. */
export function careEffect(row: PortalSubscription, action: CareAction | 'address', locale: Locale, now = Date.now()) {
  const localized = (en: string, pl: string) => pick([en, pl], locale);
  const day = (ms: number) => new Date(ms).toLocaleDateString(locale, { dateStyle: 'medium' });
  const { next, cadence, scheduled, resumeAt } = renewalSchedule(row, now);
  const due = scheduled ? day(next) : localized('the next cycle', 'kolejny cykl');
  const charge = row.nextCharge;
  const estimate = charge && !frozenRenewal(charge)
    ? (charge.taxStatus === 'pending' ? localized('Estimated renewal before tax', 'Szacowana kwota odnowienia przed podatkiem')
      : localized('Estimated renewal', 'Szacowana kwota odnowienia')) + ' ' + price(charge, locale)
    : localized('Renewal amount unavailable', 'Kwota odnowienia jest niedostępna');
  if (action === 'cancel') return localized('Cancel now to stop future renewals. Existing orders stay in place.',
    'Anuluj teraz, aby zatrzymać kolejne odnowienia. Złożone zamówienia pozostaną bez zmian.');
  if (action === 'pause') return localized('Pause starts now. Renewals stop during the pause.',
    'Pauza zaczyna się teraz. W tym czasie nie będzie odnowień.');
  if (action === 'skip' && scheduled) return localized(`Skip ${due}. Renew on ${day(next + cadence)}. `, `Pomiń ${due}. Odnowienie ${day(next + cadence)}. `) + estimate;
  if (action === 'resume' && resumeAt !== null) {
    const target = day(resumeAt);
    return localized(`Resume now. Renew on ${target}. `, `Wznów teraz. Odnowienie ${target}. `) + estimate;
  }
  if (action === 'address') return localized('Only future deliveries on this subscription change. Tax and shipping may change. ',
    'Zmiana obejmuje tylko przyszłe dostawy tej subskrypcji. Podatek i koszt dostawy mogą się zmienić. ') + estimate;
  return estimate;
}

export const requiresChargeTimingConfirmation = (sub: Pick<PortalSubscription, 'action'>, action: CareAction): boolean =>
  action === 'order_now' || action === 'reactivate' || (action === 'resume' && sub.action?.blockedReason === 'payment_expired');

export function evaluateStarterSubscriptionAction(
  sub: PortalSubscription, editor: AccountReadValue['subscriptionEditors'][number] | undefined,
  action: CareAction, config: StoreConfig, now?: string,
): SubscriptionActionAvailability {
  const care = config.renewal.subscriptionCare, blocked = sub.action?.blockedReason;
  const unavailable = careAvailability(sub, action, care, now ? Date.parse(now) : Date.now());
  const alignment = (sub as { deliveryAlignment?: { state?: unknown } | null }).deliveryAlignment?.state;
  const facts: SubscriptionFacts = {
    status: sub.status, cadenceDays: editor?.cadenceDays ?? config.offer.defaultCadenceDays,
    nextCycleAt: sub.nextCycleAt ?? null, editCutoffAt: sub.editCutoffAt ?? null, canEditUpcomingCycle: !unavailable,
    editBlockedReason: unavailable, paymentMethodChargeable: sub.payment?.healthState === 'healthy',
    paymentState: blocked === 'payment_expired' ? 'payment_expired' : blocked === 'payment_blocked' ? 'payment_blocked' : 'ok',
    ...(alignment === 'aligned' || alignment === 'protected' ? { deliveryAlignment: alignment } : {}),
  };
  const policy: SubscriptionActionPolicy = {
    actionsByStatus: { active: care.actions.active, paused: care.actions.paused, cancelled: care.actions.cancelled },
    whilePaymentBlocked: care.actions.whilePaymentBlocked, whilePaymentExpired: care.actions.whilePaymentExpired, visibleWhenInactive: ['pause', 'resume', 'cancel', 'reactivate'],
  };
  const availability = evaluateSubscriptionActionAvailability(facts, action, { policy, ...(now ? { now } : {}) });
  return unavailable ? { ...availability, enabled: false, reason: unavailable } : availability;
}
export const shouldInvalidateSaveOffer = (prevGen: string | null | undefined, nextGen: string | null | undefined, nextStatus: string) =>
  prevGen !== nextGen || !['active', 'paused'].includes(nextStatus);
export const normalizeOptionalFields = (values: Record<string, unknown>, required: readonly string[]) =>
  Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v === '' && !required.includes(k) ? null : v]));
export const needsUSAddressRegion = (config: StoreConfig) => config.market.country === 'US' || config.purchase.taxBasis === 'tax_exclusive';
export function resolveOrderRecoveryRoute(
  order: { orderId?: string; orderRef?: string; status: string; paymentStatus?: string | null; recoverableCheckout?: boolean },
  locale: Locale,
): string | null {
  const ref = order.orderRef ?? order.orderId;
  if (!ref) return null;
  const recoverable = order.recoverableCheckout === true
    || ['awaiting_payment', 'dunning_retry', 'payment_failed', 'pending_payment'].includes(order.status)
    || ['failed', 'requires_action'].includes(order.paymentStatus ?? '');
  if (!recoverable) return null;
  return `${routes.repair[locale]}?orderRef=${encodeURIComponent(ref)}`;
}

export function createCareWriteTracker(
  send: (op: CareWriteOp, input: ActionInput, key: string) => Promise<ActionResult> = act as (op: CareWriteOp, input: ActionInput, key: string) => Promise<ActionResult>,
  makeKey: () => string | undefined = createBrowserIdentifier,
  onChange?: () => void,
) {
  return createPlatformCareWriteTracker<CareWriteOp, ActionInput, ActionResult>({
    send,
    makeKey,
    isUncertain: uncertainAction,
    unavailableResult: () => ({ ok: false, code: browserIdentifierUnavailable }),
    ...(onChange ? { onChange } : {}),
  });
}
export async function startOrderRecovery(orderRef: string, configId: string, completionPath: string, assign: (path: string) => void,
  send: (op: 'checkout.recoveryStart', input: ActionInput) => Promise<ActionResult> = actWithNewKey as (op: 'checkout.recoveryStart', input: ActionInput) => Promise<ActionResult>) {
  const result = await send('checkout.recoveryStart', { orderRef });
  if (!result.ok) return { handedOff: false, errorCode: result.code };
  if (isRecord(result.value) && result.value.recoverable === true && typeof result.value.token === 'string') {
    handoffToCompletion(documentCredentials, configId, { orderRef, token: result.value.token }, completionPath, assign);
    return { handedOff: true };
  }
  return { handedOff: false, fallbackRoute: (isRecord(result.value) && result.value.fallback === 'fresh_checkout' ? 'builder' : 'account') as 'builder' | 'account' };
}
export async function submitCareCommand(sub: Pick<PortalSubscription, 'action'>, action: CareAction, input: ActionInput, confirmedTiming: boolean,
  send: (op: 'subscription.command', input: ActionInput) => Promise<ActionResult> = actWithNewKey as (op: 'subscription.command', input: ActionInput) => Promise<ActionResult>): Promise<ActionResult> {
  if (requiresChargeTimingConfirmation(sub, action) && !confirmedTiming) return { ok: false, code: 'subscription_command_charge_timing_not_confirmed' };
  return send('subscription.command', { ...input, ...(requiresChargeTimingConfirmation(sub, action) ? { confirmedChargeTiming: true } : {}) });
}
type RecoveryValue = OperationValue<'payment.recover'>;
type RecoveryRenewal = NonNullable<RecoveryValue['renewal']>;
/** `replaced`: a newer link for the same payment exists. A second final decline makes one without a new message. */
export type RecoveryView = { state: RecoveryState; renewal?: RecoveryRenewal; replaced?: true };
// A review phase may have no authorized retry behind it. Send the buyer to support.
const recoveryStateFor = (value: RecoveryValue): RecoveryState => value.renewal?.phase === 'review_required' ? 'support' : value.state;
export async function recoverSubscriptionPayment(action: 'read' | 'authorize', locale: Locale, config: StoreConfig,
  send: (op: 'payment.recover', input: ActionInput) => Promise<ActionResult> = actWithNewKey as (op: 'payment.recover', input: ActionInput) => Promise<ActionResult>): Promise<RecoveryState> {
  const token = currentRecoveryToken();
  if (!token) return 'unavailable';
  // Details carry the phase, so a reconcile obligation never reads as an authorized retry.
  const result = await send('payment.recover', { token, action, locale, includeDetails: true });
  if (!result.ok) return result.code === 'customer_session_required' ? 'login_required' : 'unavailable';
  const value = isRecord(result.value) && typeof result.value.state === 'string' ? recoveryStateFor(result.value as RecoveryValue) : null;
  return typeof value === 'string' && Object.hasOwn((config.recovery ?? demoRecoveryConfiguration).states, value) ? value : 'unavailable';
}
export async function readRecoveryView(action: 'read' | 'authorize', locale: Locale, reviewedOrder?: string, expectedAttempt?: number): Promise<RecoveryView> {
  const token = currentRecoveryToken();
  if (!token || (action === 'authorize' && !reviewedOrder)) return { state: 'unavailable' };
  const input = { token, locale, includeDetails: true, ...(expectedAttempt ? { expectedAttempt } : {}), ...(reviewedOrder ? { orderRef: reviewedOrder } : {}) };
  let result = await actWithNewKey('payment.recover', { ...input, action });
  // The host may have committed the schedule before the reply was lost.
  if (action === 'authorize' && uncertainAction(result)) {
    result = await actWithNewKey('payment.recover', { ...input, action: 'read' });
  }
  if (!result.ok && result.code === 'starter_recovery_link_replaced') return { state: 'unavailable', replaced: true };
  if (!result.ok) return { state: result.code === 'customer_session_required' ? 'login_required' : 'unavailable' };
  const value = result.value as RecoveryValue;
  if (!value?.renewal || (reviewedOrder && value.renewal.orderRef !== reviewedOrder)) return { state: 'unavailable' };
  return { state: recoveryStateFor(value), renewal: value.renewal };
}
export function recoveryDetail(view: RecoveryView, locale: Locale): string {
  const r = view.renewal;
  if (view.replaced) return pick(['There is a newer link for this payment. Open the latest message, or ask support for a new link.',
    'Do tej płatności jest nowszy link. Otwórz najnowszą wiadomość albo poproś obsługę o nowy link.'], locale);
  if (!r) return view.state === 'unavailable' ? pick(['Ask support for a fresh link for this renewal.', 'Poproś obsługę o nowy link do tego odnowienia.'], locale) : '';
  const phase = {
    scheduled: ['Retry scheduled.', 'Zaplanowano ponowienie.'],
    processing: ['Checking the payment attempt.', 'Sprawdzamy próbę płatności.'],
    dispatched: ['Sent for payment. Waiting for confirmation.', 'Wysłano do płatności. Czekamy na potwierdzenie.'],
    review_required: ['Contact support to verify the result.', 'Poproś obsługę o sprawdzenie wyniku.'],
  } as const;
  const timing = r.nextRetryAt ? localTime(r.nextRetryAt, locale) : null;
  const budget = r.automaticRetryLimit && r.failedAttempts ? pick([
    `Failed attempts so far: ${r.failedAttempts}. Up to ${r.automaticRetryLimit} automatic retries per renewal.`,
    `Nieudane próby: ${r.failedAttempts}. Liczba automatycznych ponowień na odnowienie wynosi maksymalnie ${r.automaticRetryLimit}.`,
  ], locale) : '';
  return [pick(['Order', 'Zamówienie'], locale), r.orderRef, price(r.total, locale),
    pick(['Subscription', 'Subskrypcja'], locale), r.subscriptionRef, r.phase ? pick(phase[r.phase], locale) : '',
    view.state !== 'recovered' ? budget : '',
    timing ? pick([`Next eligible attempt: ${timing}.`, `Najbliższa możliwa próba: ${timing}.`], locale) : '',
    view.state === 'awaiting_confirmation' || view.state === 'exhausted' ? pick([
      'Confirming requests one retry now. It can happen before the scheduled date.',
      'Po potwierdzeniu zlecisz jedną próbę teraz. Może nastąpić przed planowanym terminem.',
    ], locale) : '',
    r.unconfirmed ? unconfirmedPaymentAdvice(locale) : '',
    view.state === 'method_unavailable' ? refusedCardAdvice(locale) : ''].filter(Boolean).join(' ');
}
const errorPairs: Record<string, readonly [string, string]> = {
  starter_subscription_stale: ['This subscription or address changed. Refresh and review it again.', 'Subskrypcja lub adres uległy zmianie. Odśwież dane i sprawdź je ponownie.'],
  cycle_locked: ['This delivery is already locked. Check again after processing.', 'Ta dostawa jest już zablokowana. Sprawdź ponownie po zakończeniu przetwarzania.'],
  subscription_edit_window_closed: ['The edit cutoff for this delivery has passed.', 'Okno zmian dla tej dostawy zostało już zamknięte.'],
  missing_payment_method: ['Check your payment method before continuing.', 'Sprawdź metodę płatności przed kontynuowaniem.'],
  host_binding_required: ['This action requires a live store connection.', 'Ta akcja wymaga połączenia z bazą sklepu.'],
  customer_session_required: ['Sign in to manage your account and subscriptions.', 'Zaloguj się, aby zarządzać kontem i subskrypcjami.'],
  subscription_command_charge_timing_not_confirmed: ['Confirm the upcoming charge timing before continuing.', 'Potwierdź termin obciążenia przed kontynuowaniem.'],
  payment_blocked: ['Update or repair your payment method before changing this delivery.', 'Zaktualizuj metodę płatności przed zmianą tej dostawy.'],
  payment_expired: ['Renew your saved payment method before continuing.', 'Odnów zapisaną metodę płatności przed wznowieniem.'],
  edit_window_closed: ['The edit cutoff for this delivery has passed.', 'Okno zmian dla tej dostawy zostało już zamknięte.'],
  starter_auth_invalid: ['Enter the sign-in code sent to your email address.', 'Sprawdź kod logowania wysłany na Twój adres e-mail.'],
  starter_email_invalid: ['Enter a valid email address.', 'Podaj poprawny adres e-mail.'], starter_input_invalid: ['Check the entered details and try again.', 'Sprawdź wprowadzone dane i spróbuj ponownie.'],
  starter_save_offer_unavailable: ['Reload your subscription to view current options.', 'Odśwież kartę subskrypcji, aby sprawdzić dostępne opcje.'],
  starter_cancel_feedback_invalid_reason: ['Select one of the listed reasons or skip feedback.', 'Wybierz jeden z dostępnych powodów lub pomiń opinię.'],
  default: ['We could not complete this request right now. Please try again.', 'Nie udało się teraz wykonać operacji. Spróbuj ponownie.'],
};
const eventPairs: Record<string, readonly [string, string]> = {
  'customer.invoice_correction_requested': ['Invoice correction requested', 'Zgłoszono prośbę o korektę faktury'],
  'customer.support_requested': ['Request received', 'Przyjęto zgłoszenie'],
  'operator.support_reviewed': ['Request reviewed', 'Rozpatrzono zgłoszenie'],
  subscription_activated: ['Subscription activated', 'Subskrypcja aktywowana'], renewal_upcoming: ['Upcoming renewal scheduled', 'Zaplanowano kolejne odnowienie'],
  renewal_refused: ['Renewal payment declined', 'Odnowienie płatności odrzucone'], payment_repaired: ['Payment method repaired', 'Metoda płatności naprawiona'],
  delivery_late: ['Shipment delayed', 'Opóźnienie dostawy'], cycle_aligned: ['Next cycle adjusted forward', 'Kolejny cykl przesunięty do przodu'],
};
export const friendlyAccountError = (c: string | null | undefined, l: Locale) => pick((c && Object.hasOwn(errorPairs, c) ? errorPairs[c] : undefined) || errorPairs.default!, l);
export function addressRemedy(op: CareWriteOp | undefined, code: string, locale: Locale) {
  if (op !== 'subscription.address' && op !== 'subscription.savedAddress') return;
  if (code === 'payment_blocked' || code === 'starter_payment_blocked') return friendlyAccountError('cycle_locked', locale);
  if (code === 'starter_address_region_required') return pick(['Enter the full address with a state or region.',
    'Wpisz pełny adres ze stanem lub regionem.'], locale);
  if (['starter_input_invalid', 'invalid_address', 'starter_address_invalid'].includes(code)) {
    return op === 'subscription.savedAddress'
      ? pick(['Reload your saved addresses and choose a shipping address.', 'Wczytaj zapisane adresy ponownie i wybierz adres dostawy.'], locale)
      : pick(['Check the delivery address, including the state or region if required, and try again.',
        'Sprawdź adres dostawy, w tym stan lub region, jeśli jest wymagany, i spróbuj ponownie.'], locale);
  }
}
export const timelineEventLabel = (e: string, l: Locale) => Object.hasOwn(eventPairs, e) ? pick(eventPairs[e]!, l) : e.replaceAll('_', ' ');
export const recoveryStateText = (cfg: StoreConfig, s: RecoveryState, l: Locale) => (cfg.recovery ?? demoRecoveryConfiguration).states[s][l];
export const readAccountData = (saveOfferFor?: string) => actWithNewKey('account.read', saveOfferFor ? { saveOfferFor } : {});
export const readOrderHistory = (params: { limit?: number; cursor?: string; statusFilter?: string } = {}) =>
  actWithNewKey('account.orders', params);
export function watchAccountSession(isCurrent: () => boolean) {
  function invalidate() {
    if (!isCurrent()) return stop();
    document.body.hidden = true;
    location.reload();
  }
  function restore(event: PageTransitionEvent) { if (event.persisted) invalidate(); }
  function stop() {
    window.removeEventListener(cartSessionEvent, invalidate);
    window.removeEventListener('pageshow', restore);
  }
  window.addEventListener(cartSessionEvent, invalidate);
  window.addEventListener('pageshow', restore);
  return stop;
}

export function orderTarget(query: URLSearchParams) {
  const order = query.get('order');
  return order && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu.test(order) ? order.toLowerCase() : null;
}
export async function readOrderDetail(orderRef: string, locale: Locale) {
  const result = await actWithNewKey('account.orderDetail', { orderRef, locale });
  if (!result.ok) return result;
  const order = result.value.order;
  return order?.orderRef === orderRef && order.orderId === orderRef && order.lines?.length
    ? result : { ok: false as const, code: 'starter_order_detail_unavailable' };
}

type Money = { amountMinor: number; currency: string };
const price = (value: Money, locale: Locale) => formatAmount(toDisplayAmount(value.amountMinor, value.currency), { locale });
export function refundFacts(order: Pick<OperationValue<'account.orderDetail'>['order'], 'refunds' | 'refundBalance'>, locale: Locale) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  const label = { pending: t('Refund pending', 'Zwrot w toku'), unknown: t('Refund unconfirmed', 'Zwrot niepotwierdzony'),
    settled: t('Refunded', 'Zwrócono pieniądze') };
  const rows = (order.refunds ?? []).map(refund => label[refund.status] + ' ' + price(refund, locale));
  const balance = order.refundBalance;
  if (!balance) return rows;
  if (balance.status === 'payment_review') rows.push(t('Payment requires review', 'Płatność wymaga weryfikacji'));
  if (balance.status === 'tax_review') rows.push(t('Tax correction unconfirmed', 'Korekta podatku niepotwierdzona'));
  const amount = (amountMinor: number | null) => amountMinor === null ? t('unknown', 'nieznane')
    : price({ amountMinor, currency: balance.currency }, locale);
  if (balance.status === 'confirmed' && balance.taxCorrectionMinor !== undefined) {
    rows.push(t('Confirmed tax correction', 'Potwierdzona korekta podatku') + ' · ' + amount(balance.taxCorrectionMinor));
  }
  rows.push(t('Original order balance', 'Saldo pierwotnego zamówienia') + ' · ' + amount(balance.remainingMinor));
  for (const group of balance.groups) {
    rows.push(purchaseLabel('subscription', locale, group.cadenceDays)
      + t(' · Group balance · ', ' · Saldo grupy · ') + amount(group.remainingMinor));
  }
  return rows;
}

/** `status` and `when` word a known parcel status and the timestamps for the buyer. Without them they stay as the host sent them. */
export function orderFacts(order: OperationValue<'account.orderDetail'>['order'], locale: Locale,
  { status, when = value => value }: { status?: (value: string) => string | undefined; when?: (value: string) => string } = {}) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  const rows = order.lines.map(line => {
    const term = order.purchaseLines?.find(item => item.lineKey === line.lineKey);
    return [`${line.quantity} × ${line.title}`, term && purchaseLabel(term.mode, locale, term.cadenceDays),
      price(line.total, locale)].filter(Boolean).join(' — ');
  });
  const add = (label: string, amount?: Money) => { if (amount) rows.push(label + ' ' + price(amount, locale)); };
  add(t('Subtotal', 'Suma produktów'), order.subtotal);
  add(t('Discount', 'Rabat'), order.discount);
  add(t('Shipping', 'Dostawa'), order.shipping);
  add(t('Shipping discount', 'Rabat na dostawę'), order.shippingDiscount);
  add(t('Tax', 'Podatek'), order.tax);
  add(t('Total', 'Razem'), order.total);
  const activation = t('Activation pending', 'Trwa aktywacja');
  if (order.activationPending || (!order.groups?.length && order.paidActivationGaps?.length)) {
    rows.push(order.orderRef + ' · ' + activation + ' · ' + t('Already paid. Do not pay again.', 'Opłacono. Nie płać ponownie.'));
  }
  for (const group of order.groups ?? []) {
    const label = { pending: activation, active: t('Activated', 'Aktywowano'),
      refund_required: t('On hold for refund reconciliation', 'Wstrzymano do czasu rozliczenia zwrotu'),
      refunded: t('Refunded', 'Zwrócono pieniądze') };
    rows.push(purchaseLabel('subscription', locale, group.cadenceDays) + ' — ' + label[group.status]);
  }
  rows.push(...refundFacts(order, locale));
  for (const [i, parcel] of (order.parcels ?? (order.fulfillment ? [order.fulfillment] : [])).entries()) {
    rows.push([`${t('Parcel', 'Paczka')} ${i + 1}`, parcel.status && (status?.(parcel.status) ?? parcel.status.replaceAll('_', ' ')), parcel.trackingNumber].filter(Boolean).join(' — '));
    for (const event of parcel.trackingTimeline) rows.push([status?.(event.eventType) ?? event.label, event.occurredAt && when(event.occurredAt)].filter(Boolean).join(' · '));
  }
  return rows;
}

function renewalGuidance(review: NonNullable<PortalSubscription['review']>, locale: Locale, sameCard: boolean) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  if (review.sale?.collection === 'received') return [
    t('Payment received, tax review pending.', 'Płatność przyjęta. Sklep sprawdza podatek.'),
    t('Do not pay again.', 'Nie płać ponownie.'), review.operationId];
  if (review.sale && !['unsupported', 'missing_binding'].includes(review.sale.reason)) return [
    t('The store is checking this renewal.', 'Sklep sprawdza to odnowienie.'),
    t('Do not pay again. Contact the store with this reference.', 'Nie płać ponownie. Podaj sklepowi ten numer sprawy.'), review.operationId];
  const issue = review.nextRetryAt && ['confirmation', 'method', 'final'].includes(review.issue)
    ? t('Payment update recorded.', 'Zapisano zmianę płatności.')
    : {
    stock: t('Waiting for stock. Check availability with the store.', 'Brakuje towaru. Sprawdź dostępność w sklepie.'),
    delivery: t('Check the previous delivery before renewing.', 'Sprawdź poprzednią dostawę przed odnowieniem.'),
    tax: t('The store needs to verify tax for this renewal.', 'Sklep musi zweryfikować podatek dla tego odnowienia.'),
    confirmation: t('Payment needs your confirmation.', 'Płatność wymaga Twojego potwierdzenia.'),
    method: t('Check or replace your saved payment method.', 'Sprawdź lub zmień zapisaną metodę płatności.'),
    final: t('Payment declined. Use a different method.', 'Płatność odrzucona. Użyj innej metody.'),
    transient: t('Payment declined for now.', 'Płatność tymczasowo odrzucona.'),
    unresolved: t('Payment outcome unknown. Wait for verification before paying again.', 'Wynik płatności jest nieznany. Poczekaj na weryfikację przed kolejną płatnością.'),
    unclassified: t('Renewal unsuccessful.', 'Nie udało się odnowić subskrypcji.'),
  }[review.issue];
  const next = review.issue === 'unresolved'
    ? t('The store asks the payment provider and writes to you if the payment failed.', 'Sklep sprawdza to u dostawcy płatności i napisze do Ciebie, jeśli płatność się nie powiodła.')
    : review.netFixed && ['confirmation', 'method', 'final', 'transient'].includes(review.issue)
      ? declinedRenewalAdvice(locale, sameCard && review.issue === 'transient').join(' ')
    : review.netFixed ? t('Contact the store for manual review. No automatic retry.', 'Skontaktuj się ze sklepem. Płatność nie zostanie ponowiona automatycznie.')
    : review.nextRetryAt ? t('Next eligible attempt', 'Najbliższa możliwa próba') + ' ' + localTime(review.nextRetryAt, locale)
    : review.issue === 'final' ? newOrderAdvice(locale)
    : review.issue === 'confirmation' ? t('Use the payment link in our message.', 'Użyj linku do płatności z naszej wiadomości.')
    : t('Contact the store with this reference.', 'Podaj sklepowi ten numer sprawy.');
  return [issue, next, t('Renewal reference', 'Numer odnowienia') + ' ' + review.operationId];
}

export function renewalFacts(sub: Pick<PortalSubscription, 'status' | 'editCutoffAt' | 'nextCharge' | 'review'> & Partial<Pick<PortalSubscription, 'payment'>>, locale: Locale, pausable = false) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  const charge = sub.nextCharge;
  const frozen = frozenRenewal(charge);
  const claimed = charge?.source === 'frozen_claim';
  if (!frozen && sub.status !== 'active' && !sub.review) return [];
  const rows: string[] = [];
  if (charge?.cadenceDays) rows.push(purchaseLabel('subscription', locale, charge.cadenceDays));
  for (const item of charge?.items ?? []) rows.push(`${item.quantity} × ${item.sku}`);
  if (charge) {
    const component = (label: string, amountMinor?: number) => {
      if (amountMinor !== undefined) rows.push(label + ' — ' + price({ currency: charge.currency, amountMinor }, locale));
    };
    component(t('Items', 'Produkty'), charge.itemAmountMinor);
    if (charge.discountMinor) component(t('Discount', 'Rabat'), charge.discountMinor);
    component(t('Shipping', 'Dostawa'), charge.shippingMinor);
    if (frozen) component(t('Tax', 'Podatek'), charge.taxMinor);
  }
  rows.push(charge ? [claimed ? t('Fixed renewal amount', 'Ustalona kwota odnowienia')
    : frozen ? t('Pending payment', 'Oczekująca płatność')
    : charge.taxStatus === 'included' ? t('Estimate including any tax', 'Szacunkowo z ewentualnym podatkiem')
    : t('Estimate before any additional tax', 'Szacunkowo przed dodatkowym podatkiem'), price(charge, locale)].join(' — ')
    : t('Next amount unknown', 'Kwota jeszcze nieznana'));
  if (!frozen && charge?.regularAmountMinor !== undefined) rows.push([
    charge.taxStatus === 'included' ? t('Regular estimate including any tax', 'Szacunkowa regularna kwota z ewentualnym podatkiem')
      : t('Regular estimate before additional tax', 'Szacunkowa regularna kwota przed dodatkowym podatkiem'),
    price({ currency: charge.currency, amountMinor: charge.regularAmountMinor }, locale),
  ].join(' — '));
  if (sub.review) return [...rows, ...renewalGuidance(sub.review, locale, pausable && sub.payment?.healthState === 'healthy')];
  if (!frozen && sub.editCutoffAt) rows.push(t('Edit deadline', 'Termin zmian') + ' ' + localTime(sub.editCutoffAt, locale));
  if (claimed) return rows;
  rows.push(frozen ? t('Check payment status before changing delivery.', 'Sprawdź płatność przed zmianą dostawy.')
    : t('Review the delivery address and available changes.', 'Sprawdź adres dostawy i dostępne zmiany.'));
  return rows;
}
export const readPaymentMethods = (locale: Locale) =>
  actWithNewKey('account.paymentMethods', { locale });
export const startPaymentMethodSetup = (locale: Locale, returnUrl?: string) =>
  actWithNewKey('account.paymentMethodSetup', { locale, ...(returnUrl !== undefined ? { returnUrl } : {}) });

export type CardChange = {
  methodId: string; requestId: string; url?: string | undefined; busy?: boolean; message?: string; uncertain?: boolean;
};

type CardSubscription = Pick<PortalSubscription, 'subscriptionId' | 'cardBinding'>;

function cardLabel(id: string, locale: Locale) {
  return pick(['Card ID ', 'Identyfikator karty '], locale) + id.slice(-8);
}

export function savedMethodUsage(id: string, subscriptions: readonly CardSubscription[], locale: Locale) {
  const sub = subscriptions.find(row => row.cardBinding?.kind !== 'group' && row.cardBinding?.methodId === id);
  return sub ? ' · ' + cardLabel(id, locale) + pick([' · Subscription ', ' · Subskrypcja '], locale) + sub.subscriptionId : '';
}

/** Both account views keep handoff URLs in memory and require a separate confirmation. */
export function cardReplacement(sub: CardSubscription, locale: Locale,
  previous: CardChange | undefined, update: (next?: CardChange) => void, reload: (saved: boolean) => void) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  const binding = sub.cardBinding;
  if (!binding) return;
  const label = binding.methodId ? cardLabel(binding.methodId, locale) + '. ' : '';
  if (binding.kind !== 'individual') {
    const warning = binding.unusable
      ? t('The saved method cannot be used for automatic renewals. ', 'Zapisana metoda nie pozwala na automatyczne odnowienia. ') : '';
    return { hint: label + warning + (binding.kind === 'group'
      ? t('The accepted checkout terms bind this payment method. Changing your default cannot change it. Contact support or cancel before starting a new agreement.',
        'Metodę płatności określają zaakceptowane warunki. Zmiana domyślnej metody jej nie zmieni. Skontaktuj się z obsługą lub anuluj subskrypcję przed zawarciem nowej umowy.')
      : t('Card replacement is unavailable. Changing your default does not update this subscription. Contact support.',
        'Wymiana karty jest niedostępna. Zmiana domyślnej metody nie zmieni tej subskrypcji. Skontaktuj się z obsługą.')) };
  }
  const methodId = binding.methodId;
  // Keep the terminal notice after a successful refresh changes the method ID.
  const state = previous?.methodId === methodId || previous?.requestId === '' ? previous : undefined;
  const url = state?.url;
  const run = async () => {
    const requestId = state?.requestId || createBrowserIdentifier();
    const phase = url ? 'confirm' : 'start';
    if (!requestId) return update({ methodId, requestId: '', message: friendlyAccountError(browserIdentifierUnavailable, locale) });
    const target = { subscriptionId: sub.subscriptionId, methodId, requestId };
    update({ ...target, busy: true, url });
    const response = await act('account.paymentMethodSetup', { ...target, phase, locale }, requestId);
    if (!response.ok && !uncertainAction(response)) return update({ methodId, requestId: '', message: friendlyAccountError(response.code, locale) });
    if (!response.ok) return update({ ...target, url, uncertain: true,
      message: t('No confirmation. Retry this step to check.', 'Brak potwierdzenia. Ponów ten krok, aby sprawdzić wynik.') });
    const { status, setupUrl } = response.value;
    if (status === 'ready' && setupUrl?.startsWith('https://')) return update({ ...target, url: setupUrl });
    if (status === 'pending') return update({ ...target, url,
      message: t('Waiting for the provider. Check again after setup.', 'Czekamy na operatora. Sprawdź ponownie po zapisaniu karty.') });
    update({ methodId, requestId: '', message: status === 'replaced'
      ? t('Card replaced.', 'Karta została wymieniona.')
      : status === 'cancelled' ? t('Setup cancelled.', 'Anulowano konfigurację.')
        : t('Replacement unavailable. Review this agreement or contact support.', 'Wymiana niedostępna. Sprawdź umowę lub skontaktuj się z obsługą.') });
    if (status !== 'cancelled') reload(status === 'replaced');
  };
  return {
    hint: label + t('Only this subscription will change. No purchase now. If a renewal is unpaid, its next payment uses the new card and can come before the planned date. Your default and other agreements stay unchanged. Replacement does not revoke the old card.',
      'Zmiana obejmuje tylko tę subskrypcję. Teraz nic nie kupujesz. Jeśli odnowienie nie jest opłacone, następna płatność obciąży nową kartę i może nastąpić przed planowanym terminem. Domyślna metoda i pozostałe umowy nie zmienią się. Wymiana nie unieważnia starej karty.'),
    message: state?.message, busy: state?.busy, run,
    label: url ? t('Confirm replacement', 'Potwierdź wymianę') : t('Replace card', 'Wymień kartę'),
    link: !state?.uncertain && url && { url, text: t('Set up the card in a new tab, then return here', 'Zapisz kartę w nowej karcie przeglądarki i wróć tutaj') },
    cancel: url && !state?.busy && !state?.uncertain ? { label: t('Cancel', 'Anuluj'), run: () => update() } : undefined,
  };
}

export const confirmDeliveryAlignment = (input: { subscriptionRef: string; shipmentRef: string; locale: Locale }) =>
  actWithNewKey('account.deliveryAlignmentConfirm', { ...input, deliveredConfirmed: true as const });
export async function requestCustomerOtp(email: string): Promise<{ ok: boolean; status: number; code?: string; retryAfterSeconds?: number }> {
  const response = await fetch('/api/auth/customer/otp/request', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
    credentials: 'same-origin',
    body: JSON.stringify({ email }),
  });
  const body = await response.json().catch(() => ({})) as { ok?: boolean; code?: string; retryAfterSeconds?: number };
  return {
    ok: response.ok && body.ok === true,
    status: response.status,
    ...(typeof body.code === 'string' ? { code: body.code } : {}),
    ...(typeof body.retryAfterSeconds === 'number' ? { retryAfterSeconds: body.retryAfterSeconds } : {}),
  };
}
export async function verifyCustomerOtp(email: string, code: string): Promise<{ ok: boolean; status: number; code?: string; remainingAttempts?: number }> {
  try {
    const response = await fetch('/api/auth/customer/otp/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Starter-Request': '1' },
      credentials: 'same-origin',
      body: JSON.stringify({ email, code }),
    });
    const body = await response.json().catch(() => ({})) as { ok?: boolean; code?: string; remainingAttempts?: number };
    return {
      ok: response.ok && body.ok === true,
      status: response.status,
      ...(typeof body.code === 'string' ? { code: body.code } : {}),
      ...(typeof body.remainingAttempts === 'number' ? { remainingAttempts: body.remainingAttempts } : {}),
    };
  } finally {
    // The browser may already have applied Set-Cookie even if the response body was lost.
    notifyCartSessionChange();
  }
}
export const requestAuthCode = (email: string, locale: Locale) => actWithNewKey('auth.request', { email, locale });
export const verifyAuthCode = (token: string, locale: Locale) => actWithNewKey('auth.verify', { token, locale });
export const verifyAuthCallback = (token: string, state: string, locale: Locale) => actWithNewKey('auth.callback', { token, state, locale });
export const signOutSession = () => actWithNewKey('auth.signOut', {});
export const updateSubscriptionAddress = (subscriptionRef: string, values: Record<string, unknown>, config: StoreConfig) =>
  actWithNewKey('subscription.address', { ...normalizeOptionalFields(values, ['recipientName', 'line1', 'postalCode', 'city', 'phone']), subscriptionRef, countryCode: config.market.country });
