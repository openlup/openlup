import { createElement as h, useEffect, useState, type FormEvent } from 'react';
import { isOperationValue, type OperationInput, type OperationValue } from '../api.ts';
import type { Locale } from '../../shared/locales.ts';
import { callAdminOp, isAbortedResult } from './api.ts';

type Page = OperationValue<'operator.exceptionsList'>;
type Command = OperationInput<'operator.exceptionsAssign'>;
const labels = {
  pending: ['Waiting for assignment. Check that ./lifecycle care runs for this store and refresh after the next pass.',
    'Sprawa czeka na przypisanie. Sprawdź, czy dla tego sklepu działa ./lifecycle care i odśwież widok po kolejnym uruchomieniu.'],
  continuity: ['Ask the supervisor to verify the case history.', 'Poproś przełożonego o sprawdzenie historii sprawy.'],
  unavailable: ['Ask the database owner to check the roster and storage.', 'Poproś administratora bazy o sprawdzenie dyżuru i dostępu do danych.'],
  open: ['Opened', 'Otwarto'],
  claim: ['Claim', 'Przejmij'],
  transfer: ['Transfer', 'Przekaż'],
  accept: ['Accept', 'Przyjmij'],
  extend: ['Extend deadline', 'Przedłuż termin'],
  escalate: ['Escalation', 'Eskalacja'],
  revoked: ['Access revoked', 'Cofnięto dostęp'],
  unattended: ['Unclaimed', 'Nie przejęto sprawy'],
  overdue: ['Overdue', 'Po terminie'],
  payment: ['Payment uncertain', 'Niepewna płatność'],
  net_review: ['Review renewal tax and payment manually', 'Sprawdź ręcznie podatek i płatność odnowienia'],
  renewal_unconfirmed: ['Renewal payment not confirmed', 'Niepotwierdzona płatność za odnowienie'],
  payment_return: ['Renewal payment to be returned', 'Płatność za odnowienie do zwrotu'],
  payment_check: ['Renewal payment to be checked', 'Płatność za odnowienie do sprawdzenia'],
  activation: ['Incomplete activation', 'Niepełna aktywacja'],
  delivery: ['Delivery failed', 'Nieudana dostawa'],
  stock: ['Waiting for stock', 'Brak towaru'],
  hold: ['Shipment on hold', 'Wstrzymana wysyłka'],
  refund: ['Refund discrepancy', 'Rozbieżność zwrotu płatności'],
  document: ['Document failure', 'Błąd dokumentu'],
  payments: ['Payments', 'Płatności'],
  subscriptions: ['Subscriptions', 'Subskrypcje'],
  fulfillment: ['Fulfillment', 'Realizacja'],
  accounting: ['Accounting', 'Księgowość'],
};

export function exceptionLink(kind: 'order' | 'customer' | 'subscription', id: string, pl: boolean) {
  return h('a', { href: '?exceptions=' + kind + '&caseId=' + encodeURIComponent(id) },
    pl ? 'Sprawdź wyjątki' : 'Review exceptions');
}

function assignmentControls(row: Page['items'][number], staff: Page['staff'], pl: boolean, send: (command: Command) => void) {
  const { assignment } = row;
  const lang = pl ? 1 : 0;
  if (!assignment && !staff) return h('p', null, pl ? 'Sprawdź właściciela w zewnętrznym zgłoszeniu według numeru sprawy.'
    : 'Check ownership in the external ticket using the case reference.');
  if (!staff || !assignment || assignment.status === 'unknown') {
    const reason = assignment?.status === 'unknown' ? assignment.reason : 'unavailable';
    return h('div', null,
      reason === 'pending' && h('p', null, pl ? 'Termin źródłowy UTC ' : 'Source target UTC ',
        h('time', { dateTime: row.dueAt }, row.dueAt)),
      h('p', { role: 'alert' }, pl ? 'Nieznany właściciel. ' : 'Ownership unknown. ', labels[reason][lang]));
  }
  const { actorId, supervisorId, members } = staff;
  const name = (id: string) => members.find(person => person.principalId === id)?.email ?? id;
  const target = { reference: row.reference, occurrenceId: assignment.occurrenceId, expectedRevision: assignment.revision };
  const button = (action: 'claim' | 'accept') => h('button', { type: 'button', onClick: () => send({ ...target, action }) }, labels[action][lang]);
  const successors = members.filter(person => person.principalId !== actorId && person.principalId !== assignment.proposedId);
  return h('div', null,
    h('p', null, pl ? 'Odpowiada ' : 'Responsible operator ', name(assignment.ownerId),
      !assignment.claimed && (pl ? ' · dyżurny do czasu przejęcia' : ' · duty lead until claimed'),
      assignment.escalated && (pl ? ' · po eskalacji' : ' · escalated')),
    h('p', null, pl ? 'Termin UTC ' : 'Due UTC ', h('time', { dateTime: assignment.dueAt }, assignment.dueAt),
      assignment.ageUnknown && (pl ? ' · nieznany czas przed wykryciem' : ' · age before detection unknown')),
    !assignment.claimed && button('claim'),
    assignment.proposedId && h('p', null, pl ? 'Właściciel odpowiada do chwili przyjęcia przez ' : 'Owner remains responsible until accepted by ',
      name(assignment.proposedId), ' ', actorId === assignment.proposedId && button('accept')),
    assignment.claimed && actorId === assignment.ownerId && successors.length > 0 && h('form', {
      onSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        send({ ...target, action: 'transfer', recipientId: String(new FormData(event.currentTarget).get('recipientId')) });
      },
    }, h('label', null, pl ? 'Następca ' : 'Next operator ', h('select', { name: 'recipientId', required: true, defaultValue: '' },
      h('option', { value: '', disabled: true }, pl ? 'Wybierz osobę' : 'Choose a person'),
      ...successors.map(person => h('option', { key: person.principalId, value: person.principalId }, person.email)))),
    h('button', { type: 'submit' }, labels.transfer[lang])),
    actorId === supervisorId && h('form', {
      onSubmit(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        send({ ...target, action: 'extend', dueAt: new Date(fields.get('dueAt') + 'Z').toISOString(), reason: String(fields.get('reason')).trim() });
      },
    }, h('label', null, pl ? 'Późniejszy termin UTC ' : 'Later deadline UTC ', h('input', {
      type: 'datetime-local', name: 'dueAt', required: true, max: '9999-12-31T23:59',
      min: new Date(Date.parse(assignment.dueAt) + 60_000).toISOString().slice(0, 16),
    })),
    h('label', null, pl ? 'Powód ' : 'Reason ', h('input', { name: 'reason', pattern: '.*\\S.*', maxLength: 200, required: true })),
    h('button', { type: 'submit' }, labels.extend[lang])),
    h('details', null,
      h('summary', null, pl ? 'Historia i pierwszy termin UTC' : 'History and original deadline UTC'),
      h('time', { dateTime: assignment.originalDueAt }, assignment.originalDueAt),
      h('ol', null, ...assignment.history.map((entry, index, history) => {
        const unknown = pl ? 'nieznany' : 'unknown';
        const prior = history[index + 1];
        // Newest first, limited to ten revisions. Never infer the prior owner across a gap.
        const change = entry.action === 'accept'
          ? [pl ? 'Poprzedni opiekun ' : 'Previous owner ', prior?.revision === entry.revision - 1 ? name(prior.ownerId) : unknown,
            pl ? ' · Przyjęcie przez ' : ' · Accepted by ', entry.actorId ? name(entry.actorId) : unknown]
          : entry.action === 'transfer'
            ? [pl ? 'Opiekun ' : 'Owner ', name(entry.ownerId), pl ? ' · Proponowany odbiorca ' : ' · Proposed recipient ',
              entry.proposedId ? name(entry.proposedId) : unknown]
            : [labels[entry.action][lang], ' · ', entry.actorId ? name(entry.actorId) : 'System', pl ? ' · Opiekun ' : ' · Owner ', name(entry.ownerId)];
        return h('li', { key: entry.revision }, '#', entry.revision, ' · ', entry.at, ' · ', ...change,
          entry.reason && ' · ', entry.action === 'escalate' && (entry.reason === 'revoked' || entry.reason === 'unattended' || entry.reason === 'overdue')
            ? labels[entry.reason][lang] : entry.reason);
      }))));
}

const followUp = {
  payment: ['Reconcile the original attempt before retrying.', 'Uzgodnij wynik pierwotnej próby przed ponowieniem.'],
  net_review: ['Review the tax and payment evidence with finance.', 'Zweryfikuj podatek i płatność z działem finansowym.'],
  renewal_unconfirmed: ['The payment may already have been taken, so the store does not charge again. It asks the payment provider by itself and closes this case when it knows the result: the renewal is paid, or the customer gets a message. If the case is still open after three days, look for this payment at the provider. If the customer paid, give the payment reference from the provider and this case reference to the person who operates the store. They record it with ./lifecycle renewal-result.',
    'Płatność mogła już zostać pobrana, więc sklep nie pobierze jej ponownie. Sam pyta dostawcę płatności i zamyka tę sprawę, gdy zna wynik: odnowienie jest opłacone albo klient dostaje wiadomość. Jeśli po trzech dniach sprawa jest nadal otwarta, poszukaj tej płatności u dostawcy. Jeśli klient zapłacił, przekaż numer płatności od dostawcy i numer tej sprawy osobie, która obsługuje sklep. Zapisze je poleceniem ./lifecycle renewal-result.'],
  payment_return: ['The provider collected a payment that this renewal does not need: another one paid it, or it ended unpaid. The store returns the money itself and then closes this case. The case stays open while the provider works on the refund or does not answer. A failed refund is sent again after a day. Return the payment in the panel of the provider only when your connection to it has no refunds.',
    'Dostawca pobrał płatność, której to odnowienie nie potrzebuje: opłaciła je inna płatność albo zakończyło się bez zapłaty. Sklep sam zwraca pieniądze, a potem zamyka tę sprawę. Sprawa pozostaje otwarta, gdy dostawca realizuje zwrot albo nie odpowiada. Nieudany zwrot sklep wysyła ponownie po dniu. Zwróć płatność w panelu dostawcy tylko wtedy, gdy połączenie z nim nie obsługuje zwrotów.'],
  payment_check: ['The renewal is paid. The provider also reports this payment for it, and the store cannot tell whether it is the same payment under another name. Check in the panel of the provider whether the customer paid twice. If so, return this payment there. The store does not return it.',
    'Odnowienie jest opłacone. Dostawca podaje dla niego także tę płatność, a sklep nie wie, czy to ta sama płatność pod inną nazwą. Sprawdź w panelu dostawcy, czy klient zapłacił dwa razy. Jeśli tak, zwróć tam tę płatność. Sklep jej nie zwróci.'],
  activation: ['Already paid. Check activation, renewal terms and any group refund.', 'Opłacono. Sprawdź aktywację, warunki odnowienia i ewentualny zwrot dla grupy.'],
  delivery: ['Check the latest parcel and its delivery evidence.', 'Sprawdź ostatnią przesyłkę i potwierdzenie dostawy.'],
  stock: ['Verify stock and the next cycle before promising dispatch.', 'Sprawdź stan i kolejny cykl przed obietnicą wysyłki.'],
  hold: ['Check the hold reason and shipment status before release.', 'Przed zwolnieniem sprawdź przyczynę blokady i stan przesyłki.'],
  refund: ['Compare the refund receipt with the remaining balance.', 'Porównaj potwierdzenie zwrotu z pozostałym saldem.'],
  document: [
    'Check issuance, submission and delivery separately. The source date may be approximate. Check the original transport receipt. If delivery is uncertain, keep the case assigned and do not send the document again.',
    'Sprawdź osobno wystawienie, zgłoszenie i doręczenie dokumentu. Data źródłowa może być przybliżona. Sprawdź pierwotne potwierdzenie nadania. W razie wątpliwości zachowaj przypisanie sprawy i nie wysyłaj ponownie.',
  ],
};

export function ExceptionsView({ locale, onUnauthorized, canViewReturns }: {
  locale: Locale; onUnauthorized: () => void; canViewReturns: boolean;
}) {
  const pl = (locale as string) === 'pl';
  const lang = pl ? 1 : 0;
  const [request, setRequest] = useState<{ after: Page['next']; dueThrough?: string }>({ after: null });
  const [page, setPage] = useState<Page | 'loading' | 'error' | 'unconfirmed'>('loading');
  const params = new URLSearchParams(location.search);
  const kind = params.get('exceptions') || null, id = params.get('caseId');
  const reference = params.get('reference') ?? undefined;
  useEffect(() => {
    const controller = new AbortController(); const { signal } = controller;
    const scope = kind === null ? undefined : { kind, id };
    void callAdminOp('operator.exceptionsList', { scope, reference, after: request.after ?? undefined, dueThrough: request.dueThrough }, { signal }).then(res => {
      if (isAbortedResult(res, signal)) return;
      if (!res.ok && res.code === 'operator_required') return onUnauthorized();
      setPage(res.ok && isOperationValue('operator.exceptionsList', res.value) ? res.value : 'error');
    }).catch(() => { if (!signal.aborted) setPage('error'); });
    return () => controller.abort();
  }, [request, kind, id, reference, onUnauthorized]);

  function load(after: Page['next'], overdue = !!request.dueThrough) {
    setPage('loading');
    setRequest({ after, ...(overdue && { dueThrough: after && request.dueThrough ? request.dueThrough : new Date().toISOString() }) });
  }
  async function assign(command: Command) {
    setPage('loading');
    const result = await callAdminOp('operator.exceptionsAssign', command);
    if (!result.ok && result.code === 'operator_required') return onUnauthorized();
    if (result.ok && isOperationValue('operator.exceptionsAssign', result.value)) load(null);
    else setPage('unconfirmed');
  }
  return h('section', { className: 'panel' },
    h('h2', null, pl ? 'Wyjątki do sprawdzenia' : 'Support exceptions'),
    kind && h('p', null, id, ' · ', reference && kind === 'order' && id && h('span', null, exceptionLink('order', id, pl), ' · '),
      h('a', { href: '?exceptions' }, pl ? 'Wszystkie wyjątki' : 'All exceptions')),
    h('button', { type: 'button', disabled: page === 'loading', onClick: () => load(null) }, pl ? 'Odśwież od początku' : 'Refresh from start'),
    !reference && h('label', null, h('input', { type: 'checkbox', checked: !!request.dueThrough, disabled: page === 'loading',
      onChange: () => load(null, !request.dueThrough) }), pl ? 'Tylko po terminie' : 'Overdue only'),
    page === 'loading' ? h('p', { role: 'status' }, pl ? 'Ładowanie…' : 'Loading…')
      : page === 'unconfirmed' ? h('p', { role: 'alert' }, pl
        ? 'Nie potwierdzono zmiany. Odśwież i sprawdź właściciela oraz historię przed kolejną próbą.'
        : 'Change unconfirmed. Refresh and check ownership and history before trying again.')
      : page === 'error' ? h('p', { role: 'alert' }, pl ? 'Kolejka jest niedostępna. Nieznany właściciel. Odśwież po przywróceniu dostępu.'
        : 'Exception queue unavailable. Ownership unknown. Refresh after access is restored.')
      : h('div', null,
        page.staff && h('p', null, pl ? 'Przełożony na dyżurze ' : 'Supervisor on duty ',
          page.staff.members.find(person => person.principalId === page.staff?.supervisorId)?.email ?? page.staff.supervisorId),
        !page.items.length && h('div', null,
          h('p', null, reference ? (pl ? 'Brak otwartej sprawy dla tego zwrotu i zamówienia.' : 'No open case matches this refund and order.')
            : (pl ? 'Brak wyjątków na tej stronie.' : 'No exceptions on this page.')),
          h('p', null, pl ? 'Sprawdź wysyłkę, zwrot towaru i płatności w źródłach.'
            : 'Verify shipment, return and payment outcomes in their own records.'),
          h('a', { href: kind === 'order' && id ? '?order=' + encodeURIComponent(id) : '?orders=1' },
            pl ? 'Sprawdź wysyłkę w zamówieniach' : 'Check shipment in Orders'),
          canViewReturns && h('a', { href: '?returns=1' }, pl ? 'Sprawdź zgłoszenia zwrotów' : 'Check return requests')),
        ...page.items.map(row => h('article', { key: row.reference },
          h('h3', null, row.priority, ' · ', labels[row.kind][lang]),
          h('p', null, labels[row.team][lang], !row.assignment && !page.staff && h('span', null,
            pl ? ' · Termin ' : ' · Due ', h('time', { dateTime: row.dueAt }, new Date(row.dueAt).toLocaleString(locale)))),
          h('p', null, h('code', null, row.reference)),
          reference && h('p', null, pl ? 'Przekazanie sprawy do finansów nie zleca ani nie potwierdza wypłaty.'
            : 'A handoff to finance does not initiate or confirm a refund.',
            canViewReturns && row.reference !== 'refund:' + row.orderId && h('a', { href: '?return=' + row.reference.slice('refund:'.length) + '#returns' },
              pl ? ' Sprawdź zatwierdzoną kwotę' : ' Check approved amount')),
          reference && row.assignment?.status === 'assigned' && !row.assignment.claimed && h('p', null, pl
            ? 'Aby przekazać sprawę, najpierw ją przejmij. Następnie wybierz osobę z finansów po adresie e-mail.'
            : 'Claim the case first, then select your finance colleague by email to transfer it.'),
          assignmentControls(row, page.staff, pl, assign),
          reference && !row.assignment && !page.staff && h('p', null, pl
            ? 'Aby przekazywać sprawy w tym panelu, poproś administratora bazy o wskazanie dyżurnego i drugiej osoby do eskalacji. Zaplanuj zadanie ./lifecycle care dla tego sklepu.'
            : 'To hand off cases here, ask the database owner to configure a duty lead and a different supervisor. Schedule ./lifecycle care for this store.'),
          row.payment && h('p', null, pl ? 'Płatność u dostawcy ' : 'Payment at the provider ', h('code', null, row.payment)),
          h('p', null, followUp[row.kind][lang]),
          h('p', null, pl ? 'Dane źródłowe z ' : 'Source evidence from ',
            h('time', { dateTime: row.evidenceAt }, new Date(row.evidenceAt).toLocaleString(locale)), ' · ',
            Math.max(0, Math.floor((Date.now() - Date.parse(row.evidenceAt)) / 60000)), pl ? ' min temu przy odczycie' : ' min ago at read'),
          row.subscriptionId && h('p', null, labels.subscriptions[lang], ' · ', row.subscriptionId),
          row.action === 'inspect_order'
            ? h('a', { href: '?order=' + row.orderId }, pl ? 'Zobacz zamówienie' : 'Inspect order')
            : h('a', { href: '?customer=' + row.customerId }, pl ? 'Zobacz klienta' : 'Inspect customer'))),
        page.next && h('button', { type: 'button', onClick: () => load(page.next) }, pl ? 'Dalej' : 'Next page')));
}
