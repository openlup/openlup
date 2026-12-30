import { formatAmount, toDisplayAmount } from '@openlup/platform/storefront';
import type { PageContext } from './context.ts';
import { localTime, type Localized } from '../shared/locales.ts';
import type { CopyKey } from '../owned/copy.ts';
import { accountPreferencePolicy } from '../owned/renewal.config.ts';
import type { OrderStatus } from '@openlup/platform/commerce/contracts';
import type { ReturnStatus } from '@openlup/platform/fulfillment/contracts';
import type { AccountSubscription } from '@openlup/platform/account-support/contracts';
import { safeOrder, type OrderAmount, type SimulatedOutcome } from '../shared/checkout-flow.ts';
import type { OperationValue } from '../shared/operation-types.ts';
import { isRecord, purchaseLabel } from '../shared/offer.ts';
import { el, renderValue } from './dom.ts';

/** The operator pages and the limits page keep their own focus and editing rules. */
export const isBuyerPage = (context: PageContext) => !['admin', 'limits'].includes(context.route?.key);
/** Raw answers, field names and named limits are for those pages and an opted-in demo store. */
export const showsDiagnostics = (context: PageContext) => context.config?.demoDiagnostics === true || !isBuyerPage(context);

/** Managed buyer text. It lives here, not in `owned/copy.ts`, so a store that keeps an older copy file still upgrades. */
export const buyerCopy = Object.freeze({
  // The host accepts every address alike and does not say whether it sent a code.
  codeRequested: { en: 'Check your email for a sign-in code. If none arrives, the address may have no account, a code may have been sent a moment ago, or this store does not send email now.',
    pl: 'Sprawdź, czy w skrzynce jest kod logowania. Jeśli go nie ma, adres może nie mieć konta, kod mógł być wysłany przed chwilą albo sklep nie wysyła teraz e-maili.' },
  formSent: { en: 'Thank you. We received your form.', pl: 'Dziękujemy. Otrzymaliśmy formularz.' }, reviewSent: { en: 'Thank you for your review.', pl: 'Dziękujemy za opinię.' },
  returnSent: { en: 'We received your return request.', pl: 'Otrzymaliśmy zgłoszenie zwrotu.' }, unsubscribed: { en: 'Your choice is saved.', pl: 'Twój wybór został zapisany.' },
  downloaded: { en: 'Your download has started.', pl: 'Rozpoczęto pobieranie.' }, show: { en: 'Show saved details', pl: 'Pokaż zapisane dane' },
  nothingSaved: { en: 'Nothing is saved yet.', pl: 'Nic jeszcze nie zapisano.' }, noOrders: { en: 'You have no orders yet.', pl: 'Nie masz jeszcze zamówień.' },
  notRefreshed: { en: 'The page could not load the current details. Refresh it to see them.', pl: 'Nie udało się wczytać aktualnych danych. Odśwież stronę, aby je zobaczyć.' },
  done: { en: 'Done.', pl: 'Gotowe.' }, orderSaved: { en: 'Your order is saved.', pl: 'Zamówienie zostało zapisane.' }, noRequests: { en: 'You have no requests here yet.', pl: 'Nie masz tu jeszcze zgłoszeń.' },
  paymentFailed: { en: 'The last renewal payment did not go through.', pl: 'Ostatnia płatność za odnowienie nie powiodła się.' },
  paymentNoProblem: { en: 'No problem is known with your payment method.', pl: 'Nie ma znanych problemów z metodą płatności.' },
  frozen_obligation: { en: 'A renewal has started and its payment is pending.', pl: 'Odnowienie trwa, a jego płatność czeka na realizację.' },
  frozen_claim: { en: 'Your renewal is being prepared and its amount is fixed.', pl: 'Przygotowujemy odnowienie, a jego kwota jest ustalona.' },
  noRenewal: { en: 'No renewal payment is scheduled for this subscription.', pl: 'Ta subskrypcja nie ma zaplanowanej płatności za odnowienie.' },
  nextRetry: { en: 'Next payment attempt', pl: 'Następna próba płatności' }, pausedUntil: { en: 'Paused until', pl: 'Wstrzymana do' },
  pausedOpen: { en: 'Paused until you resume it.', pl: 'Wstrzymana do czasu wznowienia.' }, nextCharge: { en: 'Charge date', pl: 'Data obciążenia' }, otherChoice: { en: 'Another option', pl: 'Inna opcja' },
  statusUnknown: { en: 'Status unknown', pl: 'Status nieznany' }, savedAddress: { en: 'This subscription uses one of your saved addresses.', pl: 'Ta subskrypcja używa zapisanego adresu.' },
  ordered: { en: 'Ordered', pl: 'Data zamówienia' }, tax: { en: 'Tax', pl: 'Podatek' }, total: { en: 'Total', pl: 'Razem' },
} satisfies Record<string, Localized>);
export type BuyerText = keyof typeof buyerCopy;
type InvoiceDocument = Extract<OperationValue<'account.invoice'>, { kind: 'found' }>['documents'][number];

/** Labels of an invoice document that the shared copy does not have. */
const documentLabels = {
  role: { en: 'Document type', pl: 'Rodzaj dokumentu' },
  correction: { en: 'Correction', pl: 'Korekta' },
  replacement: { en: 'Replacement', pl: 'Dokument zastępczy' },
  number: { en: 'Document number', pl: 'Numer dokumentu' },
  issuedAt: { en: 'Issued on', pl: 'Data wystawienia' },
  createdAt: { en: 'Created on', pl: 'Data utworzenia' },
} satisfies Record<string, Localized>;

/** The fields of a saved record. A field that a form asks for has the form's label. */
const labels = {
  returnRequestId: 'returnRef', caseRef: 'caseRef', fullName: { en: 'Name', pl: 'Imię i nazwisko' }, recipientName: { en: 'Recipient', pl: 'Odbiorca' },
  name: { en: 'Name', pl: 'Nazwa' }, companyName: { en: 'Company', pl: 'Firma' }, taxId: { en: 'Tax ID', pl: 'Numer podatkowy' }, email: 'email', phone: 'phone', contactPhone: 'phone', kind: 'addressKind',
  address: { en: 'Address', pl: 'Adres' }, line1: 'address', line2: 'address2', postalCode: 'postalCode', city: 'city', country: 'country',
  deliveryNotes: 'deliveryNotes', courierInstructions: 'courierInstructions', isDefault: { en: 'Default', pl: 'Domyślny' }, scope: 'preferenceScope', methodKind: { en: 'Payment method', pl: 'Metoda płatności' }, deliveryKind: { en: 'Delivery', pl: 'Dostawa' },
  providerKind: { en: 'Provider', pl: 'Dostawca' }, carrierKind: 'preferenceCarrierKind', carrierCode: 'preferenceCarrierCode', serviceCode: 'preferenceService',
  pickupPoint: { en: 'Pickup point', pl: 'Punkt odbioru' }, rating: { en: 'Rating', pl: 'Ocena' }, comment: 'comment', moderation: 'status',
  hasDefaultShippingAddress: { en: 'Default delivery address', pl: 'Domyślny adres dostawy' }, hasDefaultBillingAddress: { en: 'Default billing address', pl: 'Domyślny adres rozliczeniowy' },
  hasDefaultOrdererProfile: { en: 'Default billing profile', pl: 'Domyślny profil rozliczeniowy' }, hasDeliveryNotes: 'deliveryNotes', hasCourierInstructions: 'courierInstructions',
  createdAt: { en: 'Added', pl: 'Dodano' }, updatedAt: { en: 'Last changed', pl: 'Ostatnia zmiana' }, lastUsedAt: { en: 'Last used', pl: 'Ostatnie użycie' }, lastSelectedAt: { en: 'Last chosen', pl: 'Ostatni wybór' },
} satisfies Record<string, Localized | CopyKey>;

/** The statuses the platform contracts allow, by what they describe. The types refuse a missing one. */
export const buyerStatuses = {
  order: {
    draft: { en: 'Not placed yet', pl: 'Jeszcze niezłożone' }, pending_payment: { en: 'Waiting for payment', pl: 'Oczekuje na płatność' },
    paid: { en: 'Paid', pl: 'Opłacone' }, failed: { en: 'Failed', pl: 'Nieudane' },
    expired: { en: 'Expired', pl: 'Wygasło' }, fulfillment_pending: { en: 'Being prepared', pl: 'W przygotowaniu' },
    fulfilled: { en: 'Completed', pl: 'Zrealizowane' }, cancelled: { en: 'Cancelled', pl: 'Anulowane' },
    refunded: { en: 'Refunded', pl: 'Zwrócono pieniądze' },
  } satisfies Record<OrderStatus, Localized>,
  payment: {
    dispatched: { en: 'Sent for payment', pl: 'Wysłana do realizacji' }, indeterminate: { en: 'Waiting for the outcome', pl: 'Oczekuje na wynik' },
    captured: { en: 'Received', pl: 'Otrzymana' }, refused: { en: 'Declined', pl: 'Odrzucona' },
    expired: { en: 'Expired', pl: 'Wygasła' },
  } satisfies Record<SimulatedOutcome | 'dispatched', Localized>,
  subscription: {
    pending_activation: { en: 'Being activated', pl: 'W trakcie aktywacji' }, active: { en: 'Active', pl: 'Aktywna' },
    paused: { en: 'Paused', pl: 'Wstrzymana' }, cancelled: { en: 'Cancelled', pl: 'Anulowana' },
    completed: { en: 'Completed', pl: 'Zakończona' }, activation_failed: { en: 'Activation failed', pl: 'Aktywacja nieudana' },
  } satisfies Record<AccountSubscription['status'], Localized>,
  // The invoice contract types its status as text. The database check and the order view name these.
  invoice: {
    draft: { en: 'In preparation', pl: 'W przygotowaniu' }, issue_requested: { en: 'In preparation', pl: 'W przygotowaniu' },
    blocked: { en: 'On hold', pl: 'Wstrzymana' }, issued: { en: 'Issued', pl: 'Wystawiona' },
    accepted: { en: 'Issued', pl: 'Wystawiona' }, rejected: { en: 'Rejected', pl: 'Odrzucona' },
    correction_requested: { en: 'Correction requested', pl: 'Zgłoszono korektę' }, corrected: { en: 'Corrected', pl: 'Skorygowana' },
    voided: { en: 'Voided', pl: 'Unieważniona' },
  },
  return: {
    requested: { en: 'Requested', pl: 'Zgłoszono' }, approved: { en: 'Approved', pl: 'Zatwierdzono' },
    label_issued: { en: 'Return label issued', pl: 'Wystawiono etykietę zwrotną' }, in_transit: { en: 'On its way back', pl: 'W drodze do sklepu' },
    received: { en: 'Received', pl: 'Odebrano' }, inspected: { en: 'Checked', pl: 'Sprawdzono' },
    refunded: { en: 'Refunded', pl: 'Zwrócono pieniądze' }, rejected: { en: 'Rejected', pl: 'Odrzucono' },
    cancelled: { en: 'Cancelled', pl: 'Anulowano' },
  } satisfies Record<ReturnStatus, Localized>,
  parcel: {
    created: { en: 'Being prepared', pl: 'W przygotowaniu' }, provider_received: { en: 'Being prepared', pl: 'W przygotowaniu' },
    picking: { en: 'Being prepared', pl: 'W przygotowaniu' }, packed: { en: 'Packed', pl: 'Spakowana' },
    label_pending: { en: 'Being prepared', pl: 'W przygotowaniu' }, label_created: { en: 'Ready to ship', pl: 'Gotowa do wysyłki' },
    handed_over: { en: 'Handed to the carrier', pl: 'Przekazana przewoźnikowi' }, in_transit: { en: 'On its way', pl: 'W drodze' },
    delivered: { en: 'Delivered', pl: 'Dostarczona' }, exception: { en: 'Delivery problem', pl: 'Problem z dostawą' },
    cancelled: { en: 'Cancelled', pl: 'Anulowana' },
  },
  review: {
    pending: { en: 'Waiting for approval', pl: 'Czeka na zatwierdzenie' }, visible: { en: 'Published', pl: 'Opublikowana' },
    hidden: { en: 'Not published', pl: 'Nieopublikowana' },
  },
};

/** A status in the buyer's language, or as it is in diagnostics. A status this starter does not know says so instead of leaving a gap. */
export function statusText(context: PageContext, kind: keyof typeof buyerStatuses, status: unknown): string | undefined {
  if (typeof status !== 'string' || showsDiagnostics(context)) return status as string | undefined;
  const known: Readonly<Record<string, Localized>> = buyerStatuses[kind];
  return (Object.hasOwn(known, status) ? known[status]! : buyerCopy.statusUnknown)[context.locale];
}

/** A timestamp as a date in the store's time zone. Diagnostics keep the original. */
export function dateText(context: PageContext, value: string, time = false): string {
  return showsDiagnostics(context) ? value
    : localTime(value, context.locale, { timeZone: context.config.market.timezone, dateStyle: 'long', timeStyle: time ? 'short' : undefined });
}

export const addressLine = (value: Record<string, unknown>) => [value.name, value.id, value.line1, value.line2,
  [value.postalCode, value.city].filter(Boolean).join(' '), value.country].filter(Boolean).join(', ');

function fieldText(context: PageContext, key: string, value: unknown): string | undefined {
  if (key === 'isDefault') return value === true ? { en: 'Yes', pl: 'Tak' }[context.locale] : undefined;
  if (key.startsWith('has')) return value === undefined ? undefined
    : (value === true ? { en: 'Saved', pl: 'Zapisano' } : { en: 'Not saved', pl: 'Nie zapisano' })[context.locale];
  // An address, or a pickup point with its reference and, when the store has one, its address.
  if (isRecord(value)) return addressLine({ ...value, ...(isRecord(value.address) ? value.address : {}) });
  if (typeof value !== 'string' || !value) return typeof value === 'number' ? String(value) : undefined;
  if (key.endsWith('At')) return dateText(context, value);
  if (key === 'moderation') return statusText(context, 'review', value);
  const { methods, providers } = accountPreferencePolicy;
  const choices: Record<string, Record<string, CopyKey>> = {
    kind: { shipping: 'addressShipping', billing: 'addressBilling', both: 'addressBoth' },
    scope: { one_time: 'preferenceOneTime', subscription: 'subscription', any: 'preferenceAny' },
    methodKind: { [methods.card]: 'preferenceCard', [methods.instant]: 'preferenceInstant', [methods.transfer]: 'preferenceTransfer' },
    deliveryKind: { courier: 'preferenceCourier', 'parcel-locker': 'preferenceLocker' },
    providerKind: { [providers.warehouse]: 'preferenceWarehouse', [providers.carrier]: 'preferenceCarrier',
      [providers.manual]: 'preferenceManual', [providers.simulator]: 'preferenceSimulator' },
  };
  const known = choices[key];
  return !known ? value : Object.hasOwn(known, value) ? context.t(known[value]!) : buyerCopy.otherChoice[context.locale];
}

function fields(rows: ReadonlyArray<readonly [string, string | undefined]>): HTMLElement | null {
  const shown = rows.filter(([, text]) => text);
  return shown.length ? el('dl', { class: 'response-fields' }, ...shown.flatMap(([label, text]) => [el('dt', {}, label), el('dd', {}, text)])) : null;
}

/** The known fields of one record with their labels. A field without a label is left out: `omittedFields` in the test names each one. */
export function recordView(context: PageContext, value: Record<string, unknown>): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  return fields(Object.entries(labels).map(([key, label]) => [typeof label === 'string' ? context.t(label) : label[context.locale], fieldText(context, key, value[key])]));
}

// The checkout pages import this module, so it formats here and reaches no page or helper that sends actions.
export const price = (context: Pick<PageContext, 'locale'>, value: OrderAmount) =>
  formatAmount(toDisplayAmount(value.amountMinor, value.currency), { locale: context.locale });

/** An order answer: its reference, statuses, terms, amounts and date. The payment attempt reference stays out of the text. */
export function orderView(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  const order = safeOrder(value);
  const { createdAt } = isRecord(value.order) ? value.order : value;
  const mode = order.mode?.startsWith('one_time') ? 'one_time' : order.mode?.startsWith('subscription') ? 'subscription' : undefined;
  return fields([
    [context.t('orderRef'), order.orderRef],
    [buyerCopy.ordered[context.locale], typeof createdAt === 'string' ? dateText(context, createdAt) : undefined],
    [context.t('status'), statusText(context, 'order', order.status)],
    [context.t('payment'), statusText(context, 'payment', value.state ?? value.attemptState)],
    [context.t('purchaseMode'), mode && purchaseLabel(mode, context.locale, order.cadenceDays)],
    [buyerCopy.tax[context.locale], order.tax && price(context, order.tax)],
    [buyerCopy.total[context.locale], order.total && price(context, order.total)],
  ]);
}

/** What tells one invoice document from another: its type, number, date and total. */
export function invoiceView(context: PageContext, document: InvoiceDocument): HTMLElement | null {
  const { role, invoiceRef, issuedAt, createdAt, totalGrossMinor, currency } = document;
  const number = document.providerDocumentNumber?.trim();
  return fields([
    [documentLabels.role[context.locale], role === 'correction' || role === 'replacement' ? documentLabels[role][context.locale] : undefined],
    [documentLabels.number[context.locale], number && number !== invoiceRef.trim() ? number : undefined],
    [documentLabels[issuedAt ? 'issuedAt' : 'createdAt'][context.locale], dateText(context, issuedAt ?? createdAt)],
    [buyerCopy.total[context.locale], totalGrossMinor === null ? undefined : price(context, { amountMinor: totalGrossMinor, currency })],
  ]);
}

/** What an answer means to the buyer: saved choices, default hints, a review, a return or case reference, or an order. `null` when nothing. */
export function buyerAnswer(context: PageContext, value: unknown): HTMLElement | null {
  if (showsDiagnostics(context)) return renderValue(value);
  if (!isRecord(value)) return null;
  const { preferences, returnRequestId, caseRef } = value;
  if (Array.isArray(preferences)) return preferences.length ? el('div', {}, ...preferences.filter(isRecord).map(item => recordView(context, item))) : null;
  // A read answers with the saved record inside, and a review that was just sent is the answer itself.
  const saved = value.reviewRef ? value : [value.preference, value.review].find(isRecord);
  if (saved) return recordView(context, saved);
  if (isRecord(value.payment) && isRecord(value.addresses)) return recordView(context, { ...value.payment, ...value.addresses });
  return safeOrder(value).orderRef === undefined ? recordView(context, { returnRequestId, caseRef }) : orderView(context, value);
}
