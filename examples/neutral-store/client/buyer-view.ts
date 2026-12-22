import { formatAmount, toDisplayAmount } from '@openlup/platform/storefront';
import type { PageContext } from './context.ts';
import type { Localized } from '../shared/locales.ts';
import { accountPreferencePolicy } from '../owned/renewal.config.ts';
import type { OrderStatus } from '@openlup/platform/commerce/contracts';
import type { ReturnStatus } from '@openlup/platform/fulfillment/contracts';
import type { SubscriptionRecordStatus } from '@openlup/core/subscription';
import { safeOrder, type OrderAmount, type SimulatedOutcome } from '../shared/checkout-flow.ts';
import type { OperationValue } from '../shared/operation-types.ts';
import { isRecord, purchaseLabel } from '../shared/offer.ts';
import { el, renderValue } from './dom.ts';

/** Raw answers, field names and named limits are for operators, the limits page and an opted-in demo store. */
export function showsDiagnostics(context: PageContext): boolean {
  return context.config?.demoDiagnostics === true || ['admin', 'limits'].includes(context.route?.key);
}

/** Managed buyer text. It lives here, not in `owned/copy.ts`, so a store that keeps an older copy file still upgrades. */
export const buyerCopy = Object.freeze({
  done: { en: 'Done.', pl: 'Gotowe.' },
  // The host accepts every address alike and does not say whether it sent a code.
  codeRequested: { en: 'Check your email for a sign-in code. If none arrives, the address may have no account, a code may have been sent a moment ago, or this store does not send email now.',
    pl: 'Sprawdź, czy w skrzynce jest kod logowania. Jeśli go nie ma, adres może nie mieć konta, kod mógł być wysłany przed chwilą albo sklep nie wysyła teraz e-maili.' },
  formSent: { en: 'Thank you. We received your form.', pl: 'Dziękujemy. Otrzymaliśmy formularz.' },
  reviewSent: { en: 'Thank you for your review.', pl: 'Dziękujemy za opinię.' },
  returnSent: { en: 'We received your return request.', pl: 'Otrzymaliśmy zgłoszenie zwrotu.' },
  unsubscribed: { en: 'Your choice is saved.', pl: 'Twój wybór został zapisany.' },
  downloaded: { en: 'Your download has started.', pl: 'Rozpoczęto pobieranie.' },
  show: { en: 'Show saved details', pl: 'Pokaż zapisane dane' },
  nothingSaved: { en: 'Nothing is saved yet.', pl: 'Nic jeszcze nie zapisano.' },
  noOrders: { en: 'You have no orders yet.', pl: 'Nie masz jeszcze zamówień.' },
  notRefreshed: { en: 'The page could not load the current details. Refresh it to see them.', pl: 'Nie udało się wczytać aktualnych danych. Odśwież stronę, aby je zobaczyć.' },
  noRequests: { en: 'You have no requests here yet.', pl: 'Nie masz tu jeszcze zgłoszeń.' },
  paymentFailed: { en: 'The last renewal payment did not go through.', pl: 'Ostatnia płatność za odnowienie nie powiodła się.' },
  paymentReady: { en: 'Your payment method is ready for the next renewal.', pl: 'Metoda płatności jest gotowa do następnego odnowienia.' },
  noRenewal: { en: 'No renewal payment is scheduled for this subscription.', pl: 'Ta subskrypcja nie ma zaplanowanej płatności za odnowienie.' },
  nextRetry: { en: 'Next payment attempt', pl: 'Następna próba płatności' },
  pausedUntil: { en: 'Paused until', pl: 'Wstrzymana do' },
  pausedOpen: { en: 'Paused until you resume it.', pl: 'Wstrzymana do czasu wznowienia.' },
  nextCharge: { en: 'Charge date', pl: 'Data obciążenia' },
  statusUnknown: { en: 'Status unknown', pl: 'Status nieznany' },
  savedAddress: { en: 'This subscription uses one of your saved addresses.', pl: 'Ta subskrypcja używa zapisanego adresu.' },
} satisfies Record<string, Localized>);
export type BuyerText = keyof typeof buyerCopy;
type InvoiceDocument = Extract<OperationValue<'account.invoice'>, { kind: 'found' }>['documents'][number];

const orderLabels = {
  orderRef: { en: 'Order reference', pl: 'Numer zamówienia' },
  createdAt: { en: 'Ordered', pl: 'Data zamówienia' },
  status: { en: 'Status', pl: 'Status' },
  payment: { en: 'Payment', pl: 'Płatność' },
  mode: { en: 'Purchase type', pl: 'Rodzaj zakupu' },
  tax: { en: 'Tax', pl: 'Podatek' },
  total: { en: 'Total', pl: 'Razem' },
} satisfies Record<string, Localized>;

const invoiceLabels = {
  role: { en: 'Document type', pl: 'Rodzaj dokumentu' },
  number: { en: 'Document number', pl: 'Numer dokumentu' },
  issuedAt: { en: 'Issued on', pl: 'Data wystawienia' },
  createdAt: { en: 'Created on', pl: 'Data utworzenia' },
} satisfies Record<string, Localized>;
const invoiceRoles: Readonly<Record<string, Localized>> = {
  correction: { en: 'Correction', pl: 'Korekta' },
  replacement: { en: 'Replacement', pl: 'Dokument zastępczy' },
};

/** The fields of a saved record. */
const labels = {
  returnRequestId: { en: 'Return reference', pl: 'Numer zwrotu' },
  caseRef: { en: 'Case reference', pl: 'Numer sprawy' },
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
  carrierKind: { en: 'Carrier type', pl: 'Rodzaj przewoźnika' },
  carrierCode: { en: 'Carrier code', pl: 'Kod przewoźnika' },
  serviceCode: { en: 'Service code', pl: 'Kod usługi' },
  pickupPoint: { en: 'Pickup point', pl: 'Punkt odbioru' },
  rating: { en: 'Rating', pl: 'Ocena' },
  comment: { en: 'Comment', pl: 'Komentarz' },
  moderation: { en: 'Status', pl: 'Status' },
  hasDefaultShippingAddress: { en: 'Default delivery address', pl: 'Domyślny adres dostawy' },
  hasDefaultBillingAddress: { en: 'Default billing address', pl: 'Domyślny adres rozliczeniowy' },
  hasDefaultOrdererProfile: { en: 'Default billing profile', pl: 'Domyślny profil rozliczeniowy' },
  hasDeliveryNotes: { en: 'Delivery notes', pl: 'Uwagi do dostawy' },
  hasCourierInstructions: { en: 'Courier instructions', pl: 'Wskazówki dla kuriera' },
  createdAt: { en: 'Added', pl: 'Dodano' },
  updatedAt: { en: 'Last changed', pl: 'Ostatnia zmiana' },
  lastUsedAt: { en: 'Last used', pl: 'Ostatnie użycie' },
  lastSelectedAt: { en: 'Last chosen', pl: 'Ostatni wybór' },
} satisfies Record<string, Localized>;

/** The statuses the platform contracts allow, by what they describe. The types refuse a missing one. */
export const buyerStatuses = {
  order: {
    draft: { en: 'Not placed yet', pl: 'Jeszcze niezłożone' },
    pending_payment: { en: 'Waiting for payment', pl: 'Oczekuje na płatność' },
    paid: { en: 'Paid', pl: 'Opłacone' },
    failed: { en: 'Failed', pl: 'Nieudane' },
    expired: { en: 'Expired', pl: 'Wygasło' },
    fulfillment_pending: { en: 'Being prepared', pl: 'W przygotowaniu' },
    fulfilled: { en: 'Completed', pl: 'Zrealizowane' },
    cancelled: { en: 'Cancelled', pl: 'Anulowane' },
    refunded: { en: 'Refunded', pl: 'Zwrócono pieniądze' },
  } satisfies Record<OrderStatus, Localized>,
  payment: {
    dispatched: { en: 'Sent for payment', pl: 'Wysłana do realizacji' },
    indeterminate: { en: 'Waiting for the outcome', pl: 'Oczekuje na wynik' },
    captured: { en: 'Received', pl: 'Otrzymana' },
    refused: { en: 'Declined', pl: 'Odrzucona' },
    expired: { en: 'Expired', pl: 'Wygasła' },
  } satisfies Record<SimulatedOutcome | 'dispatched', Localized>,
  subscription: {
    pending_activation: { en: 'Being activated', pl: 'W trakcie aktywacji' },
    active: { en: 'Active', pl: 'Aktywna' },
    paused: { en: 'Paused', pl: 'Wstrzymana' },
    cancelled: { en: 'Cancelled', pl: 'Anulowana' },
    completed: { en: 'Completed', pl: 'Zakończona' },
    activation_failed: { en: 'Activation failed', pl: 'Aktywacja nieudana' },
  } satisfies Record<SubscriptionRecordStatus, Localized>,
  // The invoice contract types its status as text. The database check and the order view name these.
  invoice: {
    draft: { en: 'In preparation', pl: 'W przygotowaniu' },
    issue_requested: { en: 'In preparation', pl: 'W przygotowaniu' },
    blocked: { en: 'On hold', pl: 'Wstrzymana' },
    issued: { en: 'Issued', pl: 'Wystawiona' },
    accepted: { en: 'Issued', pl: 'Wystawiona' },
    rejected: { en: 'Rejected', pl: 'Odrzucona' },
    correction_requested: { en: 'Correction requested', pl: 'Zgłoszono korektę' },
    corrected: { en: 'Corrected', pl: 'Skorygowana' },
    voided: { en: 'Voided', pl: 'Unieważniona' },
  },
  return: {
    requested: { en: 'Requested', pl: 'Zgłoszono' },
    approved: { en: 'Approved', pl: 'Zatwierdzono' },
    label_issued: { en: 'Return label issued', pl: 'Wystawiono etykietę zwrotną' },
    in_transit: { en: 'On its way back', pl: 'W drodze do sklepu' },
    received: { en: 'Received', pl: 'Odebrano' },
    inspected: { en: 'Checked', pl: 'Sprawdzono' },
    refunded: { en: 'Refunded', pl: 'Zwrócono pieniądze' },
    rejected: { en: 'Rejected', pl: 'Odrzucono' },
    cancelled: { en: 'Cancelled', pl: 'Anulowano' },
  } satisfies Record<ReturnStatus, Localized>,
  parcel: {
    created: { en: 'Being prepared', pl: 'W przygotowaniu' },
    provider_received: { en: 'Being prepared', pl: 'W przygotowaniu' },
    picking: { en: 'Being prepared', pl: 'W przygotowaniu' },
    packed: { en: 'Packed', pl: 'Spakowana' },
    label_pending: { en: 'Being prepared', pl: 'W przygotowaniu' },
    label_created: { en: 'Ready to ship', pl: 'Gotowa do wysyłki' },
    handed_over: { en: 'Handed to the carrier', pl: 'Przekazana przewoźnikowi' },
    in_transit: { en: 'On its way', pl: 'W drodze' },
    delivered: { en: 'Delivered', pl: 'Dostarczona' },
    exception: { en: 'Delivery problem', pl: 'Problem z dostawą' },
    cancelled: { en: 'Cancelled', pl: 'Anulowana' },
  },
  review: {
    pending: { en: 'Waiting for approval', pl: 'Czeka na zatwierdzenie' },
    visible: { en: 'Published', pl: 'Opublikowana' },
    hidden: { en: 'Not published', pl: 'Nieopublikowana' },
  },
};

/** A status in the buyer's language. A status this starter does not know says so instead of leaving a gap. */
export function statusText(context: PageContext, kind: keyof typeof buyerStatuses, status: unknown): string | undefined {
  if (typeof status !== 'string') return undefined;
  const known: Readonly<Record<string, Localized>> = buyerStatuses[kind];
  return (Object.hasOwn(known, status) ? known[status]! : buyerCopy.statusUnknown)[context.locale];
}

/** A timestamp as a date in the store's time zone. Diagnostics keep the original. So does a database with a
 * nondefault DateStyle, because its day and month order is ambiguous. */
export function dateText(context: PageContext, value: string, time = false): string {
  return showsDiagnostics(context) || !/^\d{4}-\d{2}-\d{2}/u.test(value) || !Number.isFinite(Date.parse(value)) ? value
    : new Intl.DateTimeFormat(context.locale, { timeZone: context.config.market.timezone, dateStyle: 'long',
      ...(time ? { timeStyle: 'short' } : {}) }).format(new Date(value));
}

const line = (value: Record<string, unknown>) => [value.name, value.line1, value.line2,
  [value.postalCode, value.city].filter(Boolean).join(' '), value.country].filter(Boolean).join(', ');

function fieldText(context: PageContext, key: string, value: unknown): string | undefined {
  if (key === 'isDefault') return value === true ? { en: 'Yes', pl: 'Tak' }[context.locale] : undefined;
  if (key.startsWith('has')) return value === undefined ? undefined
    : (value === true ? { en: 'Saved', pl: 'Zapisano' } : { en: 'Not saved', pl: 'Nie zapisano' })[context.locale];
  if (key === 'address' && isRecord(value)) return line(value);
  if (key === 'pickupPoint' && isRecord(value)) return line({ name: value.name, ...(isRecord(value.address) ? value.address : {}) });
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'string' || !value) return undefined;
  if (key.endsWith('At')) return dateText(context, value);
  if (key === 'moderation') return statusText(context, 'review', value);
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

/** An order answer: its reference, statuses, terms, amounts and date. The payment attempt reference stays out of the text. */
export function orderView(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  const order = safeOrder(value);
  const { createdAt } = isRecord(value.order) ? value.order : value;
  const mode = order.mode === 'one_time' ? 'one_time' : order.mode?.startsWith('subscription') ? 'subscription' : undefined;
  return fields([
    [orderLabels.orderRef[context.locale], order.orderRef],
    [orderLabels.createdAt[context.locale], typeof createdAt === 'string' ? dateText(context, createdAt) : undefined],
    [orderLabels.status[context.locale], statusText(context, 'order', order.status)],
    [orderLabels.payment[context.locale], statusText(context, 'payment', value.state ?? value.attemptState)],
    [orderLabels.mode[context.locale], mode && purchaseLabel(mode, context.locale, order.cadenceDays)],
    [orderLabels.tax[context.locale], order.tax && price(context, order.tax)],
    [orderLabels.total[context.locale], order.total && price(context, order.total)],
  ]);
}

/** What tells one invoice document from another: its type, number, date and total. */
export function invoiceView(context: PageContext, document: InvoiceDocument): HTMLElement | null {
  const { role, invoiceRef, providerDocumentNumber: number, issuedAt, createdAt, totalGrossMinor, currency } = document;
  return fields([
    [invoiceLabels.role[context.locale], invoiceRoles[role]?.[context.locale]],
    [invoiceLabels.number[context.locale], number && number !== invoiceRef ? number : undefined],
    [invoiceLabels[issuedAt ? 'issuedAt' : 'createdAt'][context.locale], dateText(context, issuedAt ?? createdAt)],
    [orderLabels.total[context.locale], totalGrossMinor === null ? undefined : price(context, { amountMinor: totalGrossMinor, currency })],
  ]);
}

/** What an answer means to the buyer: saved choices, default hints, a review, a return or case reference, or an order. `null` when nothing. */
export function buyerAnswer(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  if (Array.isArray(value.preferences)) {
    const saved = value.preferences.map(item => recordView(context, item)).filter(item => item !== null);
    return saved.length ? el('div', {}, ...saved) : null;
  }
  const saved = [value.preference, value.review].find(isRecord);
  if (saved) return recordView(context, saved);
  // The default hints say which details exist, never what they contain.
  if (isRecord(value.payment) && isRecord(value.addresses)) return recordView(context, { ...value.payment, ...value.addresses });
  const { returnRequestId, caseRef } = value;
  if (returnRequestId || caseRef) return recordView(context, { returnRequestId, caseRef });
  return safeOrder(value).orderRef === undefined ? null : orderView(context, value);
}
