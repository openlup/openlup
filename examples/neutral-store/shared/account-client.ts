import { formatAmount, toDisplayAmount, createCareWriteTracker as createPlatformCareWriteTracker, evaluateSubscriptionActionAvailability, storefrontAnchor, type SubscriptionActionAvailability, type SubscriptionActionPolicy, type SubscriptionFacts } from '@openlup/platform/storefront';
import type { ActionInput, ActionResult } from './api.ts';
import { purchaseLabel } from './offer.ts';
import { documentCredentials, handoffToCompletion } from './checkout-credentials.ts';
import type { StoreConfig } from './config.ts';
import type { Locale } from './locales.ts';
import { isRecord } from './offer.ts';
import type { OperationValue } from './operation-types.ts';
import { demoRecoveryConfiguration, type RecoveryState } from './recovery-config.ts';
import type { CareAction, PortalSubscription } from './renewal-config.ts';
import { resolveRoute, routes } from './routes.ts';
import { cartSessionEvent, act, actWithNewKey, browserIdentifierUnavailable, createBrowserIdentifier, uncertainAction } from './transport.ts';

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
export type CareWriteOp = 'subscription.cancelDirect' | 'subscription.cancelFeedback' | 'subscription.acceptSaveOffer';
export type AccountTimelineEvent = { eventId: string; eventType: string; entityType: string; entityId: string | null; occurredAt: string };

const repairTokenRe = /^(?:rcv_)?[A-Za-z0-9_-]{43}$/u, repairStorageKey = 'neutral-store:subscription-recovery:v1';
let recoveryToken: string | null = null;
const pick = (pair: readonly [string, string], locale: Locale) => pair[(locale as string) === 'pl' ? 1 : 0];
export function captureRecoveryEntry(): void {
  if (resolveRoute(location.pathname).key !== 'repair') return;
  const query = new URLSearchParams(location.search), value = query.get('token');
  if (value === null) return;
  recoveryToken = repairTokenRe.test(value) ? value : null;
  try { if (recoveryToken) sessionStorage.setItem(repairStorageKey, recoveryToken); else sessionStorage.removeItem(repairStorageKey); } catch { /* memory holds token */ }
  query.delete('token');
  history.replaceState(null, '', location.pathname + (query.size ? `?${query}` : '') + location.hash);
}
export function currentRecoveryToken(): string | null {
  if (recoveryToken) return recoveryToken;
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
export const requiresChargeTimingConfirmation = (sub: Pick<PortalSubscription, 'action'>, action: CareAction): boolean =>
  action === 'order_now' || action === 'reactivate' || (action === 'resume' && sub.action?.blockedReason === 'payment_expired');

export function evaluateStarterSubscriptionAction(
  sub: PortalSubscription, editor: AccountReadValue['subscriptionEditors'][number] | undefined,
  action: CareAction, config: StoreConfig, now?: string,
): SubscriptionActionAvailability {
  const care = config.renewal.subscriptionCare, blocked = sub.action?.blockedReason;
  const alignment = (sub as { deliveryAlignment?: { state?: unknown } | null }).deliveryAlignment?.state;
  const facts: SubscriptionFacts = {
    status: sub.status, cadenceDays: editor?.cadenceDays ?? config.offer.defaultCadenceDays,
    nextCycleAt: sub.nextCycleAt ?? null, editCutoffAt: sub.editCutoffAt ?? null, canEditUpcomingCycle: editor?.canEditUpcomingPackage ?? false,
    editBlockedReason: editor?.editBlockedReason ?? sub.blocker ?? null, paymentMethodChargeable: sub.payment?.healthState === 'healthy',
    paymentState: blocked === 'payment_expired' ? 'payment_expired' : blocked === 'payment_blocked' ? 'payment_blocked' : 'ok',
    ...(alignment === 'aligned' || alignment === 'protected' ? { deliveryAlignment: alignment } : {}),
  };
  const policy: SubscriptionActionPolicy = {
    actionsByStatus: { active: care.actions.active, paused: care.actions.paused, cancelled: care.actions.cancelled },
    whilePaymentBlocked: care.actions.whilePaymentBlocked, whilePaymentExpired: care.actions.whilePaymentExpired, visibleWhenInactive: ['pause', 'resume', 'cancel', 'reactivate'],
  };
  return evaluateSubscriptionActionAvailability(facts, action, { policy, ...(now ? { now } : {}) });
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
export async function recoverSubscriptionPayment(action: 'read' | 'authorize', locale: Locale, config: StoreConfig): Promise<RecoveryState> {
  const token = currentRecoveryToken();
  if (!token) return 'unavailable';
  const result = await actWithNewKey('payment.recover', { token, action, locale });
  if (!result.ok) return result.code === 'customer_session_required' ? 'login_required' : 'unavailable';
  const value = isRecord(result.value) ? result.value.state : null;
  return typeof value === 'string' && Object.hasOwn((config.recovery ?? demoRecoveryConfiguration).states, value) ? (value as RecoveryState) : 'unavailable';
}
const errorPairs: Record<string, readonly [string, string]> = {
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
  subscription_activated: ['Subscription activated', 'Subskrypcja aktywowana'], renewal_upcoming: ['Upcoming renewal scheduled', 'Zaplanowano kolejne odnowienie'],
  renewal_refused: ['Renewal payment declined', 'Odnowienie płatności odrzucone'], payment_repaired: ['Payment method repaired', 'Metoda płatności naprawiona'],
  delivery_late: ['Shipment delayed', 'Opóźnienie dostawy'], cycle_aligned: ['Next cycle adjusted forward', 'Kolejny cykl przesunięty do przodu'],
};
export const friendlyAccountError = (c: string | null | undefined, l: Locale) => pick((c && Object.hasOwn(errorPairs, c) ? errorPairs[c] : undefined) || errorPairs.default!, l);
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
  rows.push(t('Original order balance', 'Saldo pierwotnego zamówienia') + ' · ' + amount(balance.remainingMinor));
  for (const group of balance.groups) {
    rows.push(purchaseLabel('subscription', locale, group.cadenceDays)
      + t(' · Group balance · ', ' · Saldo grupy · ') + amount(group.remainingMinor));
  }
  return rows;
}

export function orderFacts(order: OperationValue<'account.orderDetail'>['order'], locale: Locale) {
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
  if (!order.groups?.length && order.paidActivationGaps?.length) rows.push(activation);
  for (const group of order.groups ?? []) {
    const label = { pending: activation, active: t('Activated', 'Aktywowano'),
      refund_required: t('Awaiting refund', 'Oczekuje na zwrot pieniędzy'), refunded: t('Refunded', 'Zwrócono pieniądze') };
    rows.push(purchaseLabel('subscription', locale, group.cadenceDays) + ' — ' + label[group.status]);
  }
  rows.push(...refundFacts(order, locale));
  for (const [i, parcel] of (order.parcels ?? (order.fulfillment ? [order.fulfillment] : [])).entries()) {
    rows.push([`${t('Parcel', 'Paczka')} ${i + 1}`, parcel.status?.replaceAll('_', ' '), parcel.trackingNumber].filter(Boolean).join(' — '));
    for (const event of parcel.trackingTimeline) rows.push([event.label, event.occurredAt].filter(Boolean).join(' · '));
  }
  return rows;
}

type Renewal = NonNullable<AccountReadValue['renewal']>['subscriptions'][number];
export function renewalFacts(sub: Pick<Renewal, 'status' | 'editCutoffAt'> & { nextCharge?: Renewal['nextCharge'] }, locale: Locale) {
  const t = (en: string, pl: string) => pick([en, pl], locale);
  const charge = sub.nextCharge;
  const frozen = charge?.source === 'frozen_obligation';
  if (!frozen && sub.status !== 'active') return [];
  const rows: string[] = [];
  if (charge?.cadenceDays) rows.push(purchaseLabel('subscription', locale, charge.cadenceDays));
  for (const item of charge?.items ?? []) rows.push(`${item.quantity} × ${item.sku}`);
  rows.push(charge ? [frozen ? t('Pending payment', 'Oczekująca płatność')
    : t('Estimate before any additional tax', 'Szacunkowo przed dodatkowym podatkiem'), price(charge, locale)].join(' — ')
    : t('Next amount unknown', 'Kwota jeszcze nieznana'));
  if (!frozen && sub.editCutoffAt) rows.push(t('Edit deadline', 'Termin zmian') + ' ' + new Date(sub.editCutoffAt).toLocaleString(locale, { timeZoneName: 'short' }));
  rows.push(frozen ? t('Check payment status before changing delivery.', 'Sprawdź płatność przed zmianą dostawy.')
    : t('Review the delivery address and available changes.', 'Sprawdź adres dostawy i dostępne zmiany.'));
  return rows;
}
export const readPaymentMethods = (locale: Locale) =>
  actWithNewKey('account.paymentMethods', { locale });
export const startPaymentMethodSetup = (locale: Locale, returnUrl?: string) =>
  actWithNewKey('account.paymentMethodSetup', { locale, ...(returnUrl !== undefined ? { returnUrl } : {}) });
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
}
export const requestAuthCode = (email: string, locale: Locale) => actWithNewKey('auth.request', { email, locale });
export const verifyAuthCode = (token: string, locale: Locale) => actWithNewKey('auth.verify', { token, locale });
export const verifyAuthCallback = (token: string, state: string, locale: Locale) => actWithNewKey('auth.callback', { token, state, locale });
export const signOutSession = () => actWithNewKey('auth.signOut', {});
export const updateSubscriptionAddress = (subscriptionRef: string, values: Record<string, unknown>, config: StoreConfig) =>
  actWithNewKey('subscription.address', { ...normalizeOptionalFields(values, ['recipientName', 'line1', 'postalCode', 'city', 'phone']), subscriptionRef, countryCode: config.market.country });
