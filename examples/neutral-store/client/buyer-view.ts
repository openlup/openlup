import { formatAmount, toDisplayAmount } from '@openlup/platform/storefront';
import type { PageContext } from './context.ts';
import type { Localized } from '../shared/locales.ts';
import { accountPreferencePolicy } from '../owned/renewal.config.ts';
import { safeOrder, type OrderAmount } from '../shared/checkout-flow.ts';
import { isRecord } from '../shared/offer.ts';
import { el, renderValue } from './dom.ts';

/** Raw answers, field names and named limits are for operators, the limits page and an opted-in demo store. */
export function showsDiagnostics(context: PageContext): boolean {
  return context.config?.demoDiagnostics === true || ['admin', 'limits'].includes(context.route?.key);
}

/** Managed buyer text. It lives here, not in `owned/copy.ts`, so a store that keeps an older copy file still upgrades. */
export const buyerCopy = Object.freeze({
  done: { en: 'Done.', pl: 'Gotowe.' },
  signInSent: { en: 'If this address has an account, we sent a sign-in link to it.',
    pl: 'Jeśli ten adres ma konto, wysłaliśmy na niego link logowania.' },
  formSent: { en: 'Thank you. We received your form.', pl: 'Dziękujemy. Otrzymaliśmy formularz.' },
  reviewSent: { en: 'Thank you for your review.', pl: 'Dziękujemy za opinię.' },
  returnSent: { en: 'We received your return request.', pl: 'Otrzymaliśmy zgłoszenie zwrotu.' },
  unsubscribed: { en: 'Your choice is saved.', pl: 'Twój wybór został zapisany.' },
  downloaded: { en: 'Your download has started.', pl: 'Rozpoczęto pobieranie.' },
  show: { en: 'Show saved details', pl: 'Pokaż zapisane dane' },
  nothingSaved: { en: 'Nothing is saved yet.', pl: 'Nic jeszcze nie zapisano.' },
  pausedUntil: { en: 'Paused until', pl: 'Wstrzymana do' },
  pausedOpen: { en: 'Paused until you resume it.', pl: 'Wstrzymana do czasu wznowienia.' },
  savedAddress: { en: 'This subscription uses one of your saved addresses.', pl: 'Ta subskrypcja używa zapisanego adresu.' },
} satisfies Record<string, Localized>);
export type BuyerText = keyof typeof buyerCopy;

const labels = {
  orderRef: { en: 'Order reference', pl: 'Numer zamówienia' },
  status: { en: 'Status', pl: 'Status' },
  createdAt: { en: 'Ordered', pl: 'Data zamówienia' },
  tax: { en: 'Tax', pl: 'Podatek' },
  total: { en: 'Total', pl: 'Razem' },
  returnRequestId: { en: 'Return reference', pl: 'Numer zwrotu' },
  fullName: { en: 'Name', pl: 'Imię i nazwisko' },
  recipientName: { en: 'Recipient', pl: 'Odbiorca' },
  name: { en: 'Name', pl: 'Nazwa' },
  companyName: { en: 'Company', pl: 'Firma' },
  taxId: { en: 'Tax ID', pl: 'Numer podatkowy' },
  email: { en: 'Email', pl: 'E-mail' },
  phone: { en: 'Phone', pl: 'Telefon' },
  contactPhone: { en: 'Phone', pl: 'Telefon' },
  kind: { en: 'Used for', pl: 'Przeznaczenie' },
  address: { en: 'Address', pl: 'Adres' },
  line1: { en: 'Address', pl: 'Adres' },
  line2: { en: 'Address, continued', pl: 'Adres, ciąg dalszy' },
  postalCode: { en: 'Postal code', pl: 'Kod pocztowy' },
  city: { en: 'City', pl: 'Miasto' },
  country: { en: 'Country', pl: 'Kraj' },
  deliveryNotes: { en: 'Delivery notes', pl: 'Uwagi do dostawy' },
  courierInstructions: { en: 'Courier instructions', pl: 'Wskazówki dla kuriera' },
  isDefault: { en: 'Default', pl: 'Domyślny' },
  scope: { en: 'Applies to', pl: 'Dotyczy' },
  methodKind: { en: 'Payment method', pl: 'Metoda płatności' },
  deliveryKind: { en: 'Delivery', pl: 'Dostawa' },
  providerKind: { en: 'Provider', pl: 'Dostawca' },
  pickupPoint: { en: 'Pickup point', pl: 'Punkt odbioru' },
  rating: { en: 'Rating', pl: 'Ocena' },
  comment: { en: 'Comment', pl: 'Komentarz' },
} satisfies Record<string, Localized>;

const statuses: Readonly<Record<string, Localized>> = {
  pending_payment: { en: 'Waiting for payment', pl: 'Oczekuje na płatność' },
  paid: { en: 'Paid', pl: 'Opłacone' },
  fulfillment_pending: { en: 'Being prepared', pl: 'W przygotowaniu' },
  fulfilled: { en: 'Shipped', pl: 'Wysłane' },
  cancelled: { en: 'Cancelled', pl: 'Anulowane' },
  refunded: { en: 'Refunded', pl: 'Zwrócono pieniądze' },
  expired: { en: 'Expired', pl: 'Wygasło' },
  active: { en: 'Active', pl: 'Aktywna' },
  paused: { en: 'Paused', pl: 'Wstrzymana' },
  requested: { en: 'Requested', pl: 'Zgłoszono' },
  draft: { en: 'In preparation', pl: 'W przygotowaniu' },
  issue_requested: { en: 'In preparation', pl: 'W przygotowaniu' },
  issued: { en: 'Issued', pl: 'Wystawiona' },
  accepted: { en: 'Issued', pl: 'Wystawiona' },
  correction_requested: { en: 'Correction requested', pl: 'Zgłoszono korektę' },
  corrected: { en: 'Corrected', pl: 'Skorygowana' },
  voided: { en: 'Voided', pl: 'Unieważniona' },
};

/** A status in the buyer's language, or `undefined` for one this starter does not know. */
export function statusText(context: PageContext, status: unknown): string | undefined {
  return typeof status === 'string' && Object.hasOwn(statuses, status) ? statuses[status]![context.locale] : undefined;
}

const line = (value: Record<string, unknown>) => [value.name, value.line1, value.line2,
  [value.postalCode, value.city].filter(Boolean).join(' '), value.country].filter(Boolean).join(', ');

function fieldText(context: PageContext, key: string, value: unknown): string | undefined {
  if (key === 'isDefault') return value === true ? { en: 'Yes', pl: 'Tak' }[context.locale] : undefined;
  if (key === 'address' && isRecord(value)) return line(value);
  if (key === 'pickupPoint' && isRecord(value)) return line({ name: value.name, ...(isRecord(value.address) ? value.address : {}) });
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || !value) return undefined;
  const { methods, providers } = accountPreferencePolicy;
  const choices = ({
    kind: { shipping: 'addressShipping', billing: 'addressBilling', both: 'addressBoth' },
    scope: { one_time: 'preferenceOneTime', subscription: 'subscription', any: 'preferenceAny' },
    methodKind: { [methods.card]: 'preferenceCard', [methods.instant]: 'preferenceInstant', [methods.transfer]: 'preferenceTransfer' },
    deliveryKind: { courier: 'preferenceCourier', 'parcel-locker': 'preferenceLocker' },
    providerKind: { [providers.warehouse]: 'preferenceWarehouse', [providers.carrier]: 'preferenceCarrier',
      [providers.manual]: 'preferenceManual', [providers.simulator]: 'preferenceSimulator' },
  } as const satisfies Record<string, Record<string, Parameters<PageContext['t']>[0]>>);
  if (!Object.hasOwn(choices, key)) return value;
  const known: Record<string, Parameters<PageContext['t']>[0]> = choices[key as keyof typeof choices];
  return Object.hasOwn(known, value) ? context.t(known[value]!) : undefined;
}

function fields(rows: ReadonlyArray<readonly [string, string | undefined]>): HTMLElement | null {
  const shown = rows.filter(([, text]) => text);
  return shown.length ? el('dl', { class: 'response-fields' }, ...shown.flatMap(([label, text]) => [el('dt', {}, label), el('dd', {}, text)])) : null;
}

/** The known fields of one record with their labels. A field without a label is not for the buyer and is left out. */
export function recordView(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  return fields(Object.entries(labels).map(([key, label]) => [label[context.locale], fieldText(context, key, value[key])]));
}

// The checkout pages import this module, so it formats here and reaches no page or helper that sends actions.
const price = (context: PageContext, value: OrderAmount) =>
  formatAmount(toDisplayAmount(value.amountMinor, value.currency), { locale: context.locale });
const day = (context: PageContext, value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
  ? new Intl.DateTimeFormat(context.locale, { timeZone: context.config.market.timezone, dateStyle: 'long' }).format(new Date(value)) : undefined;

/** An order answer: its reference, status, amounts and date. The payment attempt stays out of the text. */
export function orderView(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  const order = safeOrder(value);
  return fields([
    [labels.orderRef[context.locale], order.orderRef],
    [labels.createdAt[context.locale], day(context, value.createdAt)],
    [labels.status[context.locale], statusText(context, order.status)],
    [labels.tax[context.locale], order.tax && price(context, order.tax)],
    [labels.total[context.locale], order.total && price(context, order.total)],
  ]);
}

/** What an answer means to the buyer: saved choices, a review, a return reference or an order. `null` when nothing. */
export function buyerAnswer(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  if (Array.isArray(value.preferences)) {
    const saved = value.preferences.map(item => recordView(context, item)).filter(item => item !== null);
    return saved.length ? el('div', {}, ...saved) : null;
  }
  const saved = [value.preference, value.review].find(isRecord);
  if (saved) return recordView(context, saved);
  if (typeof value.returnRequestId === 'string') return recordView(context, { returnRequestId: value.returnRequestId });
  return safeOrder(value).orderRef === undefined ? null : orderView(context, value);
}
